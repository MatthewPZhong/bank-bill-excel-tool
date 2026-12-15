'use strict';

// v3.2.29 拒付明细与通道匹配关系的读写。拒付明细不进 effective_rows（会被计入发生额），也不进 datasets（归档合同要求恰好五类）。

const DISPUTE_SOURCE_TYPE = 'dispute';
const CHANNEL_SOURCE_TYPE = 'channel';
const ACTIVE_DISPUTE_IMPORT_SQL = `record.source_type = '${DISPUTE_SOURCE_TYPE}'
      AND record.status IN ('success', 'success_with_skips', 'all_skipped') AND record.dataset_deleted_at IS NULL`;

// 匹配与回填先写连接级 TEMP 表，提升事务内只把成为有效数据的行写入正式表：回填行数不受内存限制。
//   按中转行 id 关联，随中转区一起丢弃，见 repository.js 的 discardImportStaging。
const PREPROCESS_SCRATCH_TABLES = Object.freeze(['vcc_preprocess_matches', 'vcc_preprocess_backfills']);
const PREPROCESS_SCRATCH_SQL = `
  CREATE TEMP TABLE IF NOT EXISTS vcc_preprocess_matches (
    staging_row_id INTEGER PRIMARY KEY,
    import_record_id INTEGER NOT NULL,
    main_recon_id TEXT NOT NULL,
    dispute_row_id INTEGER NOT NULL
  );
  CREATE TEMP TABLE IF NOT EXISTS vcc_preprocess_backfills (
    id INTEGER PRIMARY KEY,
    staging_row_id INTEGER NOT NULL,
    import_record_id INTEGER NOT NULL,
    field_name TEXT NOT NULL,
    original_value TEXT NOT NULL,
    corrected_value TEXT NOT NULL,
    value_source TEXT NOT NULL
  );
`;

function ensurePreprocessScratch(db) {
  if (db.isTransaction) throw new Error('VCC 通道预处理暂存区必须在事务外创建');
  db.exec(PREPROCESS_SCRATCH_SQL);
}

function createPreprocessScratchWriter(db, recordId) {
  const insertMatch = db.prepare(`
    INSERT INTO temp.vcc_preprocess_matches (
      staging_row_id, import_record_id, main_recon_id, dispute_row_id
    ) VALUES (?, ?, ?, ?)
  `);
  const insertBackfill = db.prepare(`
    INSERT INTO temp.vcc_preprocess_backfills (
      staging_row_id, import_record_id, field_name, original_value, corrected_value, value_source
    ) VALUES (?, ?, ?, ?, ?, ?)
  `);
  return (stagingRowId, processed) => {
    if (processed.dispute) {
      insertMatch.run(stagingRowId, recordId, processed.dispute.mainReconId, processed.dispute.id);
    }
    for (const backfill of processed.backfills) {
      insertBackfill.run(stagingRowId, recordId, backfill.field, backfill.original, backfill.corrected, backfill.source);
    }
  };
}

// 一条拒付只对应一条通道行。每条拒付按以下次序定归属，其余仍可入库的行改判格式异常：
//   0 库中已有的匹配关系；
//   1 本批行对应的库中旧行（幂等跳过或冲突）：旧行没有匹配记录，无法证明不是这条拒付，宁可提示核对也不重复计入；
//     旧行已匹配另一条拒付的除外；
//   2 本批幂等判定后仍可入库的行，按读取顺序取第一条。
// 只从本批匹配行（每月约 2 万）出发按 id 取暂存行；CROSS JOIN 固定连接顺序，避免规划器改扫全部暂存行。
const DUPLICATE_CLAIMS_SQL = `
  SELECT staging_row_id, main_recon_id, holder_order_no, holder_rank
  FROM (
    SELECT staging_row_id, main_recon_id, order_no, claim_rank,
           FIRST_VALUE(order_no) OVER claims AS holder_order_no,
           FIRST_VALUE(claim_rank) OVER claims AS holder_rank
    FROM (
      SELECT matched.staging_row_id, matched.main_recon_id, matched.dispute_row_id,
             staging.idempotency_key AS order_no,
             CASE WHEN staging.disposition IS NULL THEN 2 ELSE 1 END AS claim_rank
      FROM temp.vcc_preprocess_matches AS matched
      CROSS JOIN vcc_fin_op_import_staging_rows AS staging ON staging.id = matched.staging_row_id
      WHERE matched.import_record_id = ?
        AND (staging.disposition IS NULL OR (
          staging.existing_effective_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM vcc_fin_op_channel_dispute_matches AS own
            WHERE own.channel_order_no = staging.idempotency_key AND own.dispute_row_id <> matched.dispute_row_id
          )
        ))
      UNION ALL
      SELECT 0, existing.main_recon_id, existing.dispute_row_id, existing.channel_order_no, 0
      FROM (SELECT DISTINCT dispute_row_id FROM temp.vcc_preprocess_matches WHERE import_record_id = ?) AS batch
      CROSS JOIN vcc_fin_op_channel_dispute_matches AS existing ON existing.dispute_row_id = batch.dispute_row_id
    )
    WINDOW claims AS (PARTITION BY dispute_row_id ORDER BY claim_rank, staging_row_id)
  )
  WHERE claim_rank = 2 AND order_no <> holder_order_no
`;

function rejectDuplicateDisputeClaims(db, recordId) {
  const reject = db.prepare(`
    UPDATE vcc_fin_op_import_staging_rows
    SET disposition = 'format_error', validation_field = '主对账id', validation_message = ? WHERE id = ?
  `);
  for (const row of db.prepare(DUPLICATE_CLAIMS_SQL).all(recordId, recordId)) {
    const holder = `渠道订单号“${row.holder_order_no}”`;
    const reason = [`已匹配已导入的${holder}`, `在本批还对应此前已导入的${holder}`, `已匹配同批${holder}`][Number(row.holder_rank)];
    reject.run(`一条拒付明细只能对应一条通道明细：拒付明细“${row.main_recon_id}”${reason}，本行未导入，请核对是否重复`, row.staging_row_id);
  }
}

// 在导入提升事务内、暂存行的处置结果全部判定之后调用：没有处置结果的暂存行（disposition IS NULL）就是写入有效数据的行，
// 批内重复行也必须已标记，否则会多写匹配与回填。CROSS JOIN 固定连接顺序，只从本批匹配与回填出发按 id 取暂存行。
// 返回写入导入记录的预处理摘要。
function promoteChannelPreprocess(db, { recordId, targetMonth, insertedCount, noDisputeDeclared, provenance }) {
  const matchedRowCount = Number(db.prepare(`
    INSERT INTO vcc_fin_op_channel_dispute_matches (
      target_month, channel_order_no, main_recon_id, dispute_row_id,
      import_record_id, import_source_id, sheet_name, source_row
    )
    SELECT staging.target_month, staging.idempotency_key, matched.main_recon_id, matched.dispute_row_id,
           staging.import_record_id, staging.import_source_id,
           staging.sheet_name, staging.source_row
    FROM temp.vcc_preprocess_matches AS matched
    CROSS JOIN vcc_fin_op_import_staging_rows AS staging ON staging.id = matched.staging_row_id
    WHERE matched.import_record_id = ? AND staging.disposition IS NULL
    ORDER BY matched.staging_row_id
  `).run(recordId).changes) || 0;
  db.prepare(`
    INSERT INTO vcc_fin_op_channel_corrections (
      import_record_id, import_source_id, target_month, sheet_name, source_row,
      idempotency_key, field_name, original_value, corrected_value,
      created_app_version, created_build_sha, origin, value_source
    )
    SELECT staging.import_record_id, staging.import_source_id, staging.target_month,
           staging.sheet_name, staging.source_row, staging.idempotency_key,
           backfill.field_name, backfill.original_value, backfill.corrected_value,
           ?, ?, 'auto', backfill.value_source
    FROM temp.vcc_preprocess_backfills AS backfill
    CROSS JOIN vcc_fin_op_import_staging_rows AS staging ON staging.id = backfill.staging_row_id
    WHERE backfill.import_record_id = ? AND staging.disposition IS NULL
    ORDER BY backfill.id
  `).run(
    provenance && provenance.appVersion != null ? String(provenance.appVersion) : null,
    provenance && provenance.buildSha != null ? String(provenance.buildSha) : null,
    recordId
  );
  const backfilledRowCount = Number(db.prepare(`
    SELECT COUNT(DISTINCT backfill.staging_row_id) AS count
    FROM temp.vcc_preprocess_backfills AS backfill
    CROSS JOIN vcc_fin_op_import_staging_rows AS staging ON staging.id = backfill.staging_row_id
    WHERE backfill.import_record_id = ? AND staging.disposition IS NULL
  `).get(recordId).count) || 0;
  const preprocess = {
    version: 1,
    noDisputeDeclared: noDisputeDeclared === true,
    matchedRowCount,
    fallbackRowCount: insertedCount - matchedRowCount,
    backfilledRowCount,
    unmatchedDisputeCount: countUnmatchedDisputes(db, targetMonth)
  };
  saveImportRecordPreprocess(db, recordId, preprocess);
  return preprocess;
}

function saveImportRecordPreprocess(db, recordId, preprocess) {
  db.prepare('UPDATE vcc_fin_op_import_records SET preprocess_json = ? WHERE id = ?')
    .run(JSON.stringify(preprocess), recordId);
}

// 拒付记录里逐条存了跳过的主对账ID（crossMonthIds），只供下面的状态查询使用，对外只给各账期的行数。
function parseImportRecordPreprocess(record) {
  if (!record || !record.preprocess_json) return null;
  try {
    const parsed = JSON.parse(record.preprocess_json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const { crossMonthIds, ...preprocess } = parsed;
    if (!crossMonthIds) return preprocess;
    return { ...preprocess, crossMonthSkips: Object.fromEntries(
      Object.entries(crossMonthIds).map(([month, ids]) => [month, ids.length])
    ) };
  } catch (_error) { return null; }
}

function countUnmatchedDisputes(db, targetMonth) {
  return Number(db.prepare(`
    SELECT COUNT(*) AS count FROM vcc_fin_op_dispute_rows AS dispute
    WHERE dispute.target_month = ? AND NOT EXISTS (
      SELECT 1 FROM vcc_fin_op_channel_dispute_matches AS matched WHERE matched.dispute_row_id = dispute.id
    )
  `).get(targetMonth).count) || 0;
}

function countDisputeRows(db, targetMonth) {
  return Number(db.prepare('SELECT COUNT(*) AS count FROM vcc_fin_op_dispute_rows WHERE target_month = ?')
    .get(targetMonth).count) || 0;
}

// 某账期拒付明细的导入状态：
//   none   没有成功且未删除的导入；
//   stale  导入时因其他账期已有而跳过的行，现在库里已经没有了（随那个账期的拒付一起删除，账期见 lostMonths）；
//   ready  可以给通道明细定主体。全部重复也算：那些行已随其他账期入库，能参与匹配。
// 状态按跳过的主对账ID 是否还在库中判断，删除某账期不必改写其他账期（可能已归档）的导入记录。
function getDisputeImportState(db, targetMonth) {
  const imported = db.prepare(`
    SELECT 1 FROM vcc_fin_op_import_records AS record WHERE record.target_month = ? AND ${ACTIVE_DISPUTE_IMPORT_SQL} LIMIT 1
  `).get(targetMonth);
  if (!imported) return { state: 'none', lostMonths: [], skippedMonths: [] };
  const rows = db.prepare(`
    SELECT month.key AS owner_month,
           SUM(NOT EXISTS (SELECT 1 FROM vcc_fin_op_dispute_rows WHERE main_recon_id = item.value)) AS lost_count
    FROM vcc_fin_op_import_records AS record,
         json_each(record.preprocess_json, '$.crossMonthIds') AS month,
         json_each(month.value) AS item
    WHERE record.target_month = ? AND ${ACTIVE_DISPUTE_IMPORT_SQL}
    GROUP BY month.key ORDER BY month.key
  `).all(targetMonth);
  const lostMonths = rows.filter((row) => Number(row.lost_count) > 0).map((row) => String(row.owner_month));
  return {
    state: lostMonths.length > 0 ? 'stale' : 'ready',
    lostMonths,
    skippedMonths: rows.map((row) => String(row.owner_month))
  };
}

// 通道明细导入前的拒付门禁说明（预检提交与导入 worker 共用）；可以导入时返回空串。
function disputeGapMessage({ targetMonth, state, lostMonths }) {
  if (state === 'none') {
    return `${targetMonth} 还没有 VCC拒付明细，不能导入通道明细；请一起选择拒付明细文件，确实没有时勾选「本月无拒付明细」`;
  }
  if (state === 'stale') {
    return `${targetMonth} 导入拒付明细时跳过的部分行，已随 ${lostMonths.join('、')} 的 VCC拒付明细一起删除，不能导入通道明细；请重新导入 ${targetMonth} 的拒付明细，新文件里不再有这些行时，先删除该月拒付明细（已有通道明细的，先删通道明细）再导入`;
  }
  return '';
}

function monthIsArchived(db, targetMonth) {
  return Boolean(db.prepare(`
    SELECT 1 FROM vcc_fin_op_archives WHERE target_month = ?
    UNION ALL
    SELECT 1 FROM vcc_fin_op_datasets WHERE target_month = ? AND data_status = 'archived'
    LIMIT 1
  `).get(targetMonth, targetMonth));
}

function monthHasChannelRows(db, targetMonth) {
  return Boolean(db.prepare(`
    SELECT 1 FROM vcc_fin_op_effective_rows
    WHERE target_month = ? AND source_type = '${CHANNEL_SOURCE_TYPE}'
    LIMIT 1
  `).get(targetMonth));
}

function getDisputeStatus(db, targetMonth) {
  return {
    targetMonth,
    ...getDisputeImportState(db, targetMonth),
    disputeRowCount: countDisputeRows(db, targetMonth),
    hasChannelRows: monthHasChannelRows(db, targetMonth),
    archived: monthIsArchived(db, targetMonth)
  };
}

// 删除某月拒付明细的依据：行数、未删除的导入记录数，以及受影响的其他账期。
//   matchedMonths：其他账期的通道明细匹配到了该月拒付行，须先删那边的通道明细；
//   reimportMonths：其他账期导入时因“该月已有同一条拒付”而跳过，删除后那边须重新导入拒付（状态变为 stale）。
function getDisputeDeleteEvidence(db, targetMonth) {
  const months = (rows) => rows.map((row) => String(row.target_month));
  const matchedMonths = months(db.prepare(`
    SELECT DISTINCT matched.target_month
    FROM vcc_fin_op_dispute_rows AS dispute
    JOIN vcc_fin_op_channel_dispute_matches AS matched ON matched.dispute_row_id = dispute.id
    WHERE dispute.target_month = ? AND matched.target_month <> ?
    ORDER BY matched.target_month
  `).all(targetMonth, targetMonth));
  // CROSS JOIN 固定连接顺序：首次导入拒付后还没有统计信息，规划器会改为按本月每条拒付各扫一遍 JSON（2 万行约 14 秒）。
  const reimportMonths = months(db.prepare(`
    SELECT DISTINCT record.target_month
    FROM vcc_fin_op_import_records AS record
    CROSS JOIN json_each(record.preprocess_json, '$.crossMonthIds') AS month
    CROSS JOIN json_each(month.value) AS item
    CROSS JOIN vcc_fin_op_dispute_rows AS dispute ON dispute.main_recon_id = item.value
    WHERE record.target_month <> ? AND ${ACTIVE_DISPUTE_IMPORT_SQL} AND dispute.target_month = ?
    ORDER BY record.target_month
  `).all(targetMonth, targetMonth));
  return {
    rowCount: countDisputeRows(db, targetMonth),
    importRecordCount: Number(db.prepare(`
      SELECT COUNT(*) AS count FROM vcc_fin_op_import_records AS record
      WHERE record.target_month = ? AND ${ACTIVE_DISPUTE_IMPORT_SQL}
    `).get(targetMonth).count) || 0,
    matchedMonths,
    reimportMonths
  };
}

// 匹配范围是库中全部拒付明细：内存里只放 主对账ID → 行 id，命中后再按 id 取内容。
// 十进制数字的数值：Unicode 把每种文字的 0～9 连续编码，几套数字相邻时也按 10 个一组，从这一段的开头数起即可。
function digitValue(char) {
  const code = char.codePointAt(0);
  if (code <= 0x39) return code - 0x30;
  let start = code;
  while (/\p{Nd}/u.test(String.fromCodePoint(start - 1))) start -= 1;
  return (code - start) % 10;
}

// 编号里的十进制数字（含全角和其他文字的数字）依次取出；㎡ 这类符号不经兼容展开，不会多出数字。
function decimalDigitsOf(text) {
  return Array.from(text, (char) => (/\p{Nd}/u.test(char) ? String(digitValue(char)) : '')).join('');
}

function createDisputeLookup(db) {
  const ids = new Map();
  for (const row of db.prepare('SELECT id, main_recon_id FROM vcc_fin_op_dispute_rows').iterate()) {
    ids.set(row.main_recon_id, Number(row.id));
  }
  const selectRow = db.prepare(`
    SELECT id, main_recon_id, subject, bill_date, settlement_currency, settlement_amount, received_amount
    FROM vcc_fin_op_dispute_rows WHERE id = ?
  `);
  let numbers = null;
  return Object.freeze({
    size: ids.size,
    // 通道「主对账id」存成数值时用：有没有编号只看数字部分时与它相同（000123、R-0123 都算 123，全角数字和其他文字的
    //   十进制数字也算，㎡ 这类符号不算）。
    //   极少用到，第一次用到才整理；超过 15 位的数值已由调用方拒绝，这样的编号不放进来。
    hasDisputeNumber(number) {
      if (!numbers) {
        numbers = new Set();
        for (const mainReconId of ids.keys()) {
          const digits = decimalDigitsOf(mainReconId);
          if (digits && Number(digits) < 1e15) numbers.add(Number(digits));
        }
      }
      return numbers.has(number);
    },
    findDispute(mainReconId) {
      const id = mainReconId ? ids.get(mainReconId) : undefined;
      if (id === undefined) return null;
      const row = selectRow.get(id);
      return {
        id,
        mainReconId: row.main_recon_id,
        subject: row.subject,
        billDate: row.bill_date,
        settlementCurrency: row.settlement_currency,
        settlementAmount: row.settlement_amount,
        receivedAmount: row.received_amount
      };
    }
  });
}

module.exports = {
  PREPROCESS_SCRATCH_TABLES,
  countDisputeRows,
  countUnmatchedDisputes,
  createDisputeLookup,
  createPreprocessScratchWriter,
  disputeGapMessage,
  ensurePreprocessScratch,
  getDisputeDeleteEvidence,
  getDisputeImportState,
  getDisputeStatus,
  monthHasChannelRows,
  monthIsArchived,
  parseImportRecordPreprocess,
  promoteChannelPreprocess,
  rejectDuplicateDisputeClaims,
  saveImportRecordPreprocess
};
