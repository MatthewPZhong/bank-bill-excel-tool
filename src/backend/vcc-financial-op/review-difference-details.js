'use strict';

// 待确认表「附带差异明细」（v3.2.32）：列出有差异的主体×币种当月参与计算的全部明细行，以及计入生效余额的人工调整。
// 只读已入库的明细，不读存档原件（v3.2.30 去掉旧附页就是因为重读原件太慢）；准备、写出和回读校验都从同一份
// 只读快照逐行取数，写出和校验各取一遍，不另存副本。每组「计入本币种金额」合计必须等于确认页的生效发生额
// （当月计算余额 − 期初），对不上就不导出。
const { SOURCE_TYPES, SOURCE_LABELS } = require('./definitions');
const { DecimalAccumulator } = require('./decimal-accumulator');
const { projectionCell, textCell, reviewError } = require('./review-export-contract');

const DETAIL_SHEET_BASE_NAME = '差异明细';
// Excel 单表最多 1,048,576 行，第一行是表头。
const DETAIL_MAX_DATA_ROWS = 1048575;
const DETAIL_HEADERS = Object.freeze([
  '主体', '差异币种', '来源表', '业务键', '业务子类型', '对手部门', '通道名称', 'MID', '对账类型',
  '计入本币种金额', '发生额', 'Pending币种', 'Pending金额', '流水币种', '流水金额', '是否错币',
  '原表文件名', 'Sheet', '行号', '调整原因'
]);
const ADJUSTMENT_SOURCE_LABEL = '人工调整';
const CONTRIBUTION_COLUMN = DETAIL_HEADERS.indexOf('计入本币种金额');
const detailMismatch = (group, reason) => reviewError(
  'vcc-review-detail-mismatch',
  `${group.subject} ${group.currency} ${reason}，无法附带差异明细；可取消勾选「附带差异明细」后导出`
);
// 与确认页「大类」顺序一致：充值清退、费用及换汇、通道，最后 Pending。
const DETAIL_SOURCE_TYPES = Object.freeze([
  SOURCE_TYPES.RECHARGE, SOURCE_TYPES.FEE_FX, SOURCE_TYPES.CHANNEL, SOURCE_TYPES.PENDING
]);
const NULL_CELL = Object.freeze({ t: 'null', v: null, f: 'General' });

// 旧数据的人民币存为 CNH，计算时按 CNY 计入（normalizeLegacyStoredCurrency）。
function storedCurrencyTokens(currency) {
  return currency === 'CNY' ? ['CNY', 'CNH'] : [currency];
}

// 确认页里生效差异不为 0 的主体×币种，按确认页主体顺序、币种列顺序。
function differenceGroups(projection) {
  const groups = [];
  for (const block of projection.blocks) {
    projection.currencies.forEach((currency, index) => {
      if (!block.balanced[index]) groups.push({ subject: block.subject, currency });
    });
  }
  return groups;
}

// 原表文件名取导入来源；重建前的旧库明细自带文件名列；都没有时，导入记录只有一个文件就用它，否则留空。
function selectColumns(db) {
  const legacyFile = db.prepare('PRAGMA table_info(vcc_fin_op_effective_rows)').all().some((column) => column.name === 'source_file')
    ? 'e.source_file' : 'NULL';
  return `
    e.id, e.source_type, e.idempotency_key, e.subject, e.stat_currency, e.signed_amount,
    e.business_sub_type, e.counterparty_department, e.channel_name, e.mid, e.recon_type,
    e.pending_currency, e.pending_amount, e.flow_currency, e.flow_amount, e.currency_mismatch,
    e.import_record_id, COALESCE(source.source_file_name, ${legacyFile}) AS source_file_name, e.sheet_name, e.source_row
  `;
}

function singleFileByRecord(db, targetMonth) {
  const names = new Map();
  for (const record of db.prepare(`
    SELECT id, source_files_json FROM vcc_fin_op_import_records WHERE target_month = ?
  `).iterate(targetMonth)) {
    let files = null;
    try { files = JSON.parse(record.source_files_json || 'null'); } catch (_error) { files = null; }
    if (Array.isArray(files) && files.length === 1 && typeof files[0] === 'string') names.set(Number(record.id), files[0]);
  }
  return names;
}

// 每个查询都命中现有索引：普通明细 (target_month, source_type, subject, stat_currency)，
// Pending (target_month, source_type, subject, pending_currency, flow_currency)。
function groupQueries(db) {
  const SELECT_COLUMNS = selectColumns(db);
  return {
    countMovement: db.prepare(`
      SELECT COUNT(*) AS row_count FROM vcc_fin_op_effective_rows
      WHERE target_month = ? AND source_type = ? AND subject = ? AND stat_currency = ?
    `),
    countPending: db.prepare(`
      SELECT COUNT(*) AS row_count FROM vcc_fin_op_effective_rows
      WHERE target_month = ? AND source_type = ? AND subject = ?
        AND (pending_currency IN (?, ?) OR flow_currency IN (?, ?))
    `),
    movement: db.prepare(`
      SELECT ${SELECT_COLUMNS}
      FROM vcc_fin_op_effective_rows AS e
      LEFT JOIN vcc_fin_op_import_sources AS source ON source.id = e.import_source_id
      WHERE e.target_month = ? AND e.source_type = ? AND e.subject = ? AND e.stat_currency = ?
      ORDER BY e.id
    `),
    // 人民币要把新 CNY 和旧 CNH 两路按 id 归并；同一条语句不能同时开两个迭代器，所以另备一条。
    movementAlt: db.prepare(`
      SELECT ${SELECT_COLUMNS}
      FROM vcc_fin_op_effective_rows AS e
      LEFT JOIN vcc_fin_op_import_sources AS source ON source.id = e.import_source_id
      WHERE e.target_month = ? AND e.source_type = ? AND e.subject = ? AND e.stat_currency = ?
      ORDER BY e.id
    `),
    pending: db.prepare(`
      SELECT ${SELECT_COLUMNS}
      FROM vcc_fin_op_effective_rows AS e
      LEFT JOIN vcc_fin_op_import_sources AS source ON source.id = e.import_source_id
      WHERE e.target_month = ? AND e.source_type = ? AND e.subject = ?
        AND (e.pending_currency IN (?, ?) OR e.flow_currency IN (?, ?))
      ORDER BY e.id
    `),
    countAdjustments: db.prepare(`
      SELECT COUNT(*) AS row_count FROM vcc_fin_op_run_adjustments
      WHERE run_id = ? AND subject = ? AND currency = ?
    `),
    adjustments: db.prepare(`
      SELECT id, source_type, category_major, category_minor, adjustment_amount, reason
      FROM vcc_fin_op_run_adjustments
      WHERE run_id = ? AND subject = ? AND currency = ?
      ORDER BY sequence, id
    `)
  };
}

function pendingTokenBindings(currency) {
  const [first, second = first] = storedCurrencyTokens(currency);
  return [first, second, first, second];
}

// 准备阶段：在全量检查的同一只读快照里数出每组行数、记下确认页的生效发生额，写进清单；写出和校验按这两项核对。
function planDifferenceDetails(db, effective, projection) {
  const queries = groupQueries(db);
  const targetMonth = effective.run.targetMonth;
  const runId = Number(effective.run.runId);
  const periodAmounts = new Map(effective.balances.map((balance) => [
    JSON.stringify([balance.subject, balance.currency]), balance.effectivePeriodAmount
  ]));
  const groups = differenceGroups(projection).map(({ subject, currency }) => {
    const expectedAmount = periodAmounts.get(JSON.stringify([subject, currency]));
    if (expectedAmount === undefined) {
      throw reviewError('state-changed', `${subject} ${currency} 缺少生效发生额，请重新计算或核对后导出`);
    }
    let rowCount = Number(queries.countAdjustments.get(runId, subject, currency).row_count) || 0;
    for (const sourceType of DETAIL_SOURCE_TYPES) {
      if (sourceType === SOURCE_TYPES.PENDING) {
        rowCount += Number(queries.countPending.get(targetMonth, sourceType, subject, ...pendingTokenBindings(currency)).row_count) || 0;
      } else {
        for (const token of storedCurrencyTokens(currency)) {
          rowCount += Number(queries.countMovement.get(targetMonth, sourceType, subject, token).row_count) || 0;
        }
      }
    }
    const group = { subject, currency, rowCount, expectedAmount: String(expectedAmount) };
    // 一行明细都没有时，只有发生额为 0（差异全来自期初或系统余额）才说得通。
    if (rowCount === 0 && new DecimalAccumulator(group.expectedAmount).value() !== '0') {
      throw detailMismatch(group, `没有明细，但确认页当月发生额为 ${group.expectedAmount}`);
    }
    return group;
  });
  const totalRows = groups.reduce((sum, group) => sum + group.rowCount, 0);
  return { targetMonth, runId, groups, totalRows, maxDataRowsPerSheet: DETAIL_MAX_DATA_ROWS };
}

function detailSheetNames(detail) {
  if (!detail || detail.totalRows === 0) return [];
  const pages = Math.ceil(detail.totalRows / detail.maxDataRowsPerSheet);
  return Array.from({ length: pages }, (_unused, index) => (
    index === 0 ? DETAIL_SHEET_BASE_NAME : `${DETAIL_SHEET_BASE_NAME}-${index + 1}`
  ));
}

function detailPageRowCount(detail, pageIndex) {
  return Math.max(0, Math.min(detail.maxDataRowsPerSheet, detail.totalRows - pageIndex * detail.maxDataRowsPerSheet));
}

// 筛选范围覆盖表头和本页全部明细行。
function detailAutoFilterRef(detail, pageIndex) {
  return `A1:${String.fromCharCode(64 + DETAIL_HEADERS.length)}${detailPageRowCount(detail, pageIndex) + 1}`;
}

const optionalText = (value) => (value === null || value === undefined || String(value) === '' ? NULL_CELL : textCell(value));
function amountCell(value) {
  if (value === null || value === undefined || String(value) === '') return NULL_CELL;
  const text = String(value);
  return projectionCell({ kind: 'amount', value: text, display: text });
}
const integerCell = (value) => (Number.isSafeInteger(Number(value)) && value !== null
  ? { t: 'number', v: String(Number(value)), f: 'General' } : NULL_CELL);

// 一行明细计入该币种的金额：普通明细是发生额；Pending 两侧都按币种分别计入，与计算口径一致。
function contribution(row, tokens) {
  if (row.source_type !== SOURCE_TYPES.PENDING) return String(row.signed_amount);
  const total = new DecimalAccumulator();
  if (tokens.has(row.flow_currency)) total.add(row.flow_amount);
  if (tokens.has(row.pending_currency)) total.add(row.pending_amount);
  return total.value();
}

function detailRowCells(row, group, fallbackFileNames = new Map()) {
  const pending = row.source_type === SOURCE_TYPES.PENDING;
  const fileName = row.source_file_name || fallbackFileNames.get(Number(row.import_record_id)) || '';
  const tokens = new Set(storedCurrencyTokens(group.currency));
  return [
    textCell(group.subject),
    textCell(group.currency),
    textCell(SOURCE_LABELS[row.source_type] || row.source_type),
    optionalText(row.idempotency_key),
    optionalText(row.business_sub_type),
    optionalText(row.counterparty_department),
    optionalText(row.channel_name),
    optionalText(row.mid),
    optionalText(row.recon_type),
    amountCell(contribution(row, tokens)),
    pending ? NULL_CELL : amountCell(row.signed_amount),
    pending ? optionalText(row.pending_currency) : NULL_CELL,
    pending ? amountCell(row.pending_amount) : NULL_CELL,
    pending ? optionalText(row.flow_currency) : NULL_CELL,
    pending ? amountCell(row.flow_amount) : NULL_CELL,
    pending ? textCell(Number(row.currency_mismatch) === 1 ? '是' : '否') : NULL_CELL,
    optionalText(fileName),
    optionalText(row.sheet_name),
    integerCell(row.source_row),
    NULL_CELL
  ];
}

// 人工调整挂在确认页的汇总行上，按被调整那一行的维度填：充值清退是业务子类型+对手部门，费用及换汇是业务子类型，
// 通道是 MID+通道名称；Pending 按币种汇总，没有维度。
function adjustmentRowCells(adjustment, group) {
  const major = adjustment.category_major;
  const minor = adjustment.category_minor;
  const recharge = adjustment.source_type === SOURCE_TYPES.RECHARGE;
  const feeFx = adjustment.source_type === SOURCE_TYPES.FEE_FX;
  const channel = adjustment.source_type === SOURCE_TYPES.CHANNEL;
  const sourceLabel = SOURCE_LABELS[adjustment.source_type] || adjustment.source_type;
  return [
    textCell(group.subject),
    textCell(group.currency),
    textCell(`${ADJUSTMENT_SOURCE_LABEL}：${sourceLabel}`),
    NULL_CELL,
    recharge || feeFx ? optionalText(major) : NULL_CELL,
    recharge ? optionalText(minor) : NULL_CELL,
    channel ? optionalText(minor) : NULL_CELL,
    channel ? optionalText(major) : NULL_CELL,
    NULL_CELL,
    amountCell(adjustment.adjustment_amount),
    NULL_CELL, NULL_CELL, NULL_CELL, NULL_CELL, NULL_CELL, NULL_CELL,
    NULL_CELL, NULL_CELL, NULL_CELL,
    optionalText(adjustment.reason)
  ];
}

// 两路按 id 升序的结果归并成一路；提前结束时两个迭代器都要关掉。
function* mergeById(left, right) {
  try {
    let a = left.next();
    let b = right.next();
    while (!a.done || !b.done) {
      if (b.done || (!a.done && Number(a.value.id) < Number(b.value.id))) { yield a.value; a = left.next(); } else { yield b.value; b = right.next(); }
    }
  } finally {
    left.return?.();
    right.return?.();
  }
}

function sourceRowsFor(queries, targetMonth, sourceType, group) {
  if (sourceType === SOURCE_TYPES.PENDING) {
    return queries.pending.iterate(targetMonth, sourceType, group.subject, ...pendingTokenBindings(group.currency));
  }
  const [first, second] = storedCurrencyTokens(group.currency);
  const primary = queries.movement.iterate(targetMonth, sourceType, group.subject, first);
  return second === undefined ? primary : mergeById(primary, queries.movementAlt.iterate(targetMonth, sourceType, group.subject, second));
}

const headerCells = () => DETAIL_HEADERS.map((header) => textCell(header));

// 按组逐行给出明细单元格：四类明细按来源表、入库顺序，最后是人工调整。每组行数必须与准备阶段一致，
// 否则说明数据在导出途中变了；每组「计入本币种金额」合计必须等于确认页的生效发生额，否则明细不完整，不导出。
function* iterateDifferenceDetailCells(db, detail) {
  const { targetMonth, runId } = detail;
  const queries = groupQueries(db);
  const fallbackFileNames = singleFileByRecord(db, targetMonth);
  for (const group of detail.groups) {
    let rowCount = 0;
    const total = new DecimalAccumulator();
    const tokens = new Set(storedCurrencyTokens(group.currency));
    // 计入金额必须写成数值，Excel 求和才不会漏掉：同币种 Pending 两侧相加后可能超过 15 位有效数字，只能写成文本。
    const summable = (cells, amount) => {
      if (cells[CONTRIBUTION_COLUMN].t !== 'number') {
        throw detailMismatch(group, `有一行计入金额 ${amount} 超过 Excel 15 位有效数字，写入后无法求和`);
      }
      return cells;
    };
    for (const sourceType of DETAIL_SOURCE_TYPES) {
      for (const row of sourceRowsFor(queries, targetMonth, sourceType, group)) {
        rowCount += 1;
        const amount = contribution(row, tokens);
        total.add(amount);
        yield summable(detailRowCells(row, group, fallbackFileNames), amount);
      }
    }
    for (const adjustment of queries.adjustments.iterate(runId, group.subject, group.currency)) {
      rowCount += 1;
      total.add(adjustment.adjustment_amount);
      yield summable(adjustmentRowCells(adjustment, group), adjustment.adjustment_amount);
    }
    if (rowCount !== group.rowCount) {
      throw reviewError('state-changed', `${group.subject} ${group.currency} 的差异明细行数已变化，请重新计算或核对后导出`);
    }
    const expected = new DecimalAccumulator(group.expectedAmount).value();
    if (total.value() !== expected) {
      throw detailMismatch(group, `的差异明细合计 ${total.value()} 与确认页当月发生额 ${expected} 不一致`);
    }
  }
}

module.exports = {
  DETAIL_HEADERS,
  DETAIL_MAX_DATA_ROWS,
  DETAIL_SHEET_BASE_NAME,
  differenceGroups,
  planDifferenceDetails,
  detailSheetNames,
  detailPageRowCount,
  detailAutoFilterRef,
  detailRowCells,
  adjustmentRowCells,
  headerCells,
  iterateDifferenceDetailCells
};
