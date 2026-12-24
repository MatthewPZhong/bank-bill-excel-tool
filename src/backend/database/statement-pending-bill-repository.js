'use strict';

// v3.2.35：「存在Pending账单」的记录（建表见 migrations.ensureStatementPendingBillSupport；
//   spec：changes/v3.2.35/feat/statement-pending-bill/spec.md §3、§6）。
//   同一笔账单一条记录：模板 + 识别值 + 账户 + 币种唯一，状态变化是更新这条记录。不设到模板表的外键：删除模板不删记录。

const COLUMNS = Object.freeze([
  // 固定编号：改识别字段后识别值会变，会话里已导入的行仍按它对应到同一条记录（见 pending-bill-plan.js）
  ['uid', 'record_uid'],
  ['templateId', 'template_id'],
  ['templateName', 'template_name'],
  ['identityKey', 'identity_key'],
  ['identityLabel', 'identity_label'],
  ['merchantId', 'merchant_id'],
  ['currency', 'currency'],
  ['billDate', 'bill_date'],
  ['creditAmount', 'credit_amount'],
  ['debitAmount', 'debit_amount'],
  ['status', 'status'],
  ['resolution', 'resolution'],
  ['reviewReason', 'review_reason'],
  ['billed', 'billed'],
  ['pendingStateText', 'pending_state_text'],
  ['finalStateText', 'final_state_text'],
  ['pendingSource', 'pending_source_json'],
  ['finalSource', 'final_source_json'],
  ['finalBatchDate', 'final_batch_date'],
  ['outputRows', 'output_rows_json'],
  ['reversalDate', 'reversal_date'],
  ['reversalRows', 'reversal_rows_json'],
  // 冲销日只有反向明细、没有别的明细的账户（重新导入时据此再带上，见 pending-bill-plan.js）
  ['reversalAlone', 'reversal_alone_json'],
  ['batchId', 'batch_id'],
  ['recordedAt', 'recorded_at'],
  ['resolvedAt', 'resolved_at'],
  ['updatedAt', 'updated_at']
]);
const JSON_COLUMNS = new Set(['pendingSource', 'finalSource', 'outputRows', 'reversalRows', 'reversalAlone']);
const SELECT_ALL = `SELECT id, ${COLUMNS.map(([name, column]) => `${column} AS ${name}`).join(', ')} FROM statement_pending_bills`;
// 列表不带明细快照
const LIST_COLUMNS = COLUMNS.filter(([name]) => !JSON_COLUMNS.has(name) && !['uid', 'identityKey', 'batchId'].includes(name));
const SELECT_LIST = `SELECT id, ${LIST_COLUMNS.map(([name, column]) => `${column} AS ${name}`).join(', ')} FROM statement_pending_bills`;
const MAX_PAGE_SIZE = 500;

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = work();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_rollbackError) { /* 保留原错误 */ }
    throw error;
  }
}

function parseRecord(row) {
  if (!row) return null;
  return {
    ...row,
    templateId: Number(row.templateId),
    billed: Number(row.billed) === 1,
    pendingSource: row.pendingSource ? JSON.parse(row.pendingSource) : null,
    finalSource: row.finalSource ? JSON.parse(row.finalSource) : null,
    outputRows: row.outputRows ? JSON.parse(row.outputRows) : [],
    reversalRows: row.reversalRows ? JSON.parse(row.reversalRows) : [],
    reversalAlone: row.reversalAlone ? JSON.parse(row.reversalAlone) : []
  };
}

function columnValue(record, name) {
  const value = record[name];
  if (name === 'templateId') return Number(value || 0);
  if (name === 'billed') return value ? 1 : 0;
  if (JSON_COLUMNS.has(name)) {
    return value === null || value === undefined || (Array.isArray(value) && !value.length) ? '' : JSON.stringify(value);
  }
  return value === null || value === undefined ? '' : String(value);
}

function createStatementPendingBillRepository(db) {
  const insertSql = `INSERT INTO statement_pending_bills (${COLUMNS.map(([, column]) => column).join(', ')})
    VALUES (${COLUMNS.map(() => '?').join(', ')})`;
  const updateSql = `UPDATE statement_pending_bills SET ${COLUMNS.map(([, column]) => `${column} = ?`).join(', ')} WHERE id = ?`;
  const getRecord = (id) => parseRecord(db.prepare(`${SELECT_ALL} WHERE id = ?`).get(Number(id)));

  // query：账户号或识别值包含的文字
  function statusClause({ templateId = 0, status = '', date = '', query = '' }) {
    const where = [];
    const params = [];
    if (templateId) { where.push('template_id = ?'); params.push(Number(templateId)); }
    if (status) { where.push('status = ?'); params.push(status); }
    if (date) { where.push('bill_date = ?'); params.push(date); }
    if (query) {
      const pattern = `%${String(query).replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
      where.push("(merchant_id LIKE ? ESCAPE '\\' OR identity_label LIKE ? ESCAPE '\\')");
      params.push(pattern, pattern);
    }
    return { where: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
  }

  return Object.freeze({
    get: getRecord,
    listByTemplates(templateIds) {
      const ids = [...new Set((Array.isArray(templateIds) ? templateIds : []).map(Number).filter(Number.isSafeInteger))];
      return ids.flatMap((id) => db.prepare(`${SELECT_ALL} WHERE template_id = ? ORDER BY id`).all(id).map(parseRecord));
    },
    listOpen(templateIds) {
      const ids = [...new Set((Array.isArray(templateIds) ? templateIds : []).map(Number).filter(Number.isSafeInteger))];
      return ids.flatMap((id) => db.prepare(`${SELECT_LIST} WHERE template_id = ? AND status = 'open' ORDER BY bill_date, id`).all(id));
    },
    // 一次导入的全部变更在一个事务里写入；返回写入前的内容，本次生成失败时交给 restore 撤回
    saveBatch(records, { batchId = '', now = new Date().toISOString() } = {}) {
      return transaction(db, () => {
        const before = [];
        records.forEach((record) => {
          const previous = record.id ? getRecord(record.id) : null;
          const next = {
            ...record,
            batchId,
            recordedAt: (previous && previous.recordedAt) || now,
            resolvedAt: record.status === 'resolved'
              ? (previous && previous.status === 'resolved' && previous.resolution === record.resolution && previous.resolvedAt) || now
              : '',
            updatedAt: now
          };
          const values = COLUMNS.map(([name]) => columnValue(next, name));
          if (previous) {
            db.prepare(updateSql).run(...values, previous.id);
            before.push({ id: previous.id, record: previous, writtenAt: now, batchId });
          } else {
            const info = db.prepare(insertSql).run(...values);
            before.push({ id: Number(info.lastInsertRowid), record: null, writtenAt: now, batchId });
          }
        });
        return before;
      });
    },
    // 撤回：只还原仍是这一批写入的记录（期间被人工改过的保留）
    restore(before) {
      transaction(db, () => (Array.isArray(before) ? before : []).slice().reverse().forEach((item) => {
        const current = getRecord(item.id);
        if (!current || current.batchId !== item.batchId || current.updatedAt !== item.writtenAt) return;
        if (!item.record) db.prepare('DELETE FROM statement_pending_bills WHERE id = ?').run(item.id);
        else db.prepare(updateSql).run(...COLUMNS.map(([name]) => columnValue(item.record, name)), item.id);
      }));
    },
    listPage({ templateId = 0, status = '', date = '', query = '', offset = 0, limit = 200 } = {}) {
      const { where, params } = statusClause({ templateId, status, date, query });
      const size = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(Number(limit)) || 200));
      const start = Math.max(0, Math.trunc(Number(offset)) || 0);
      const order = status === 'resolved' ? 'resolved_at DESC, id DESC' : 'bill_date DESC, id DESC';
      return {
        total: Number(db.prepare(`SELECT COUNT(1) AS total FROM statement_pending_bills ${where}`).get(...params).total),
        rows: db.prepare(`${SELECT_LIST} ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...params, size, start)
      };
    },
    listAll({ templateId = 0, status = '', date = '', query = '' } = {}) {
      const { where, params } = statusClause({ templateId, status, date, query });
      return db.prepare(`${SELECT_ALL} ${where} ORDER BY bill_date, id`).all(...params).map(parseRecord);
    },
    countByStatus(templateId) {
      const counts = { open: 0, resolved: 0 };
      db.prepare('SELECT status, COUNT(1) AS total FROM statement_pending_bills WHERE template_id = ? GROUP BY status')
        .all(Number(templateId || 0)).forEach((row) => { counts[row.status] = Number(row.total); });
      return counts;
    },
    // 【标记已处理】：只改未消除的记录，其余内容留底不动。已冲销过的保留反向明细，重做时仍会带上
    markHandled(id, now = new Date().toISOString()) {
      return Number(db.prepare(`UPDATE statement_pending_bills SET status = 'resolved', resolution = 'handled', resolved_at = ?, updated_at = ?
        WHERE id = ? AND status = 'open'`).run(now, now, Number(id)).changes) === 1;
    }
  });
}

// 改识别字段后更新各记录的识别值；调用方须在事务内调用。先换成不会与任何识别值相同的临时值，避免两条记录互换时撞唯一索引
function writePendingBillIdentities(db, updates) {
  const list = Array.isArray(updates) ? updates : [];
  list.forEach(({ id }) => db.prepare('UPDATE statement_pending_bills SET identity_key = ? WHERE id = ?').run(`#${id}`, id));
  list.forEach(({ id, identityKey, identityLabel }) => db.prepare(
    'UPDATE statement_pending_bills SET identity_key = ?, identity_label = ? WHERE id = ?'
  ).run(identityKey, identityLabel, id));
}

module.exports = { createStatementPendingBillRepository, writePendingBillIdentities };
