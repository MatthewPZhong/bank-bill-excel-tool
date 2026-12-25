'use strict';

// 平盘资金性质校验·回导调整与结果确认（在后台线程运行；口径见 backend/position-recon/fund-nature/adjustments.js 与 spec §4.9、§4.10）。
// 都在运行结果的副本上改（staging 内），由服务在主库事务里切换过去；中途失败时原结果与原调整不变。
const fs = require('node:fs');
const path = require('node:path');
const { B, INPUT_KINDS, PENDING_SHEETS, DETAIL_LEAD_HEADERS, DETAIL_HEADERS, OUTCOME, OUTCOME_LABELS } = require('../../../backend/position-recon/fund-nature/definitions');
const { FORMAT, COLUMNS, DDL } = require('../../../backend/position-recon/fund-nature/files');
const { typeKey, classifyType } = require('../../../backend/position-recon/fund-nature/fund-types');
const { buildChannelIndex } = require('../../../backend/position-recon/fund-nature/channels');
const { normalizeConfig, compileConfig } = require('../../../backend/position-recon/fund-nature/config');
const { REASON_LABELS, isUnjudged } = require('../../../backend/position-recon/fund-nature/decide');
const { KEPT, parseAdjustments } = require('../../../backend/position-recon/fund-nature/adjustments');
const { markFilled, summarizeResults } = require('../../../backend/position-recon/fund-nature/result-tables');
const { attachInputs, openResult } = require('../../../backend/position-recon/fund-nature/result-rows');
const { textOf } = require('../../../backend/position-recon/cells');
const { copyForRewrite, assertMeta, writeMeta, fsyncFile } = require('../../../backend/position-recon/files');
const { readAdjustSheet, markSource } = require('../adjust-sheet');
const { sha256File, stageOriginal, batchFailure } = require('../originals');

const at = (index) => DETAIL_LEAD_HEADERS.length + index;
const ADJUSTED_TEXT = Object.freeze({ [OUTCOME.CHANGED]: '人工调整', [KEPT]: '人工定为保持原值', [OUTCOME.INITIATOR]: '人工标为由发起方回填' });

// 按 BizId 认行：我的范围内的在本次对账单里（多数不在结果里，要逐行查），由我回填的范围外流水在结果里。返回 Map(BizId → 这一行)。
function findFlows(db, bizIds, index) {
  db.exec('CREATE TEMP TABLE adjust_keys (biz_id TEXT PRIMARY KEY) WITHOUT ROWID');
  const addKey = db.prepare('INSERT OR IGNORE INTO temp.adjust_keys (biz_id) VALUES (?)');
  for (const bizId of bizIds) if (bizId) addKey.run(bizId);
  const flows = new Map();
  for (const row of db.prepare(`SELECT b.seq, b.biz_id AS bizId, b.fx, t.name AS fundType, c.name, c.region FROM temp.adjust_keys k CROSS JOIN bank.bank b ON b.biz_id = k.biz_id
    JOIN bank.bank_types t ON t.id = b.ft JOIN bank.bank_channels c ON c.id = b.ch`).iterate()) {
    if (index.resolve(row.name, row.region).inScope) flows.set(row.bizId, { src: 0, seq: row.seq, scope: 0, fundType: row.fundType, fxChannel: row.fx });
  }
  for (const row of db.prepare(`SELECT src, seq, biz_id AS bizId, old_type AS fundType, old_fx AS fxChannel FROM results
    WHERE scope = 1 AND biz_id IN (SELECT biz_id FROM temp.adjust_keys)`).iterate()) {
    if (!flows.has(row.bizId)) flows.set(row.bizId, { src: row.src, seq: row.seq, scope: 1, fundType: row.fundType, fxChannel: row.fxChannel });
  }
  return flows;
}

// 回导调整：读待确认表的「调整资金性质」，全部合格才生成一份新的运行结果文件（resultPath），整份替换上一次的调整。results 里的自动结果不动，
// 待确认表照旧导出。
// payload：{ runPath, bankPath, buyerPath, filePath, stagingDir, resultPath, mapping, assigned, mine, config, enumValues, keepOriginals }，
//   前几项同运行时用的；enumValues 是 FundType 枚举模板的值。
// 返回 { status: 'success', summary: { rows, changed, kept, initiator, source }, stats, originals } 或 { status: 'rejected', errorCount, errors }。
async function runFundAdjust(payload, { checkCancel }) {
  const { runPath, bankPath, buyerPath = null, filePath, stagingDir, resultPath, mapping, assigned, mine, config, enumValues, keepOriginals = false } = payload;
  const sha256 = keepOriginals ? await sha256File(filePath, checkCancel) : '';
  const columns = { action: 0, bizId: at(B.bizId), fundType: at(B.fundType), fxChannel: at(B.fxChannel) };
  const sheet = await readAdjustSheet({ filePath, stagingDir, sheetName: PENDING_SHEETS.ADJUST, headers: DETAIL_HEADERS, tableName: '待确认表', kept: Object.values(columns) }, { checkCancel });
  if (sheet.status === 'rejected') return sheet;
  const rows = sheet.rows.map(({ rowNumber, cells }) => ({ rowNumber, ...Object.fromEntries(Object.entries(columns).map(([key, index]) => [key, textOf(cells[index])])) }));

  const index = buildChannelIndex({ mapping, assigned, mine });
  const compiled = compileConfig(normalizeConfig(config));
  const touched = { verified: 0, none: 0 };
  let parsed;
  let source;
  const { db: current, meta } = openResult({ dbPath: runPath, bankPath, buyerPath });
  try {
    assertMeta(current, { kind: 'run' }, 'main', FORMAT);
    source = markSource(sheet.runMark, meta.runId);
    const flows = findFlows(current, rows.map((row) => row.bizId), index);
    parsed = parseAdjustments(rows, { flowOf: (bizId) => flows.get(bizId) || null, enumValues, channels: new Set([...assigned, ...mapping.map((row) => row.fxChannel)]) });
    if (!parsed.ok) return { status: 'rejected', errorCount: parsed.errorCount, errors: parsed.errors };
    // 每条调整的依据写明原来判成什么；动到的行原来不在结果里（已核对、不判定只计数）的，记下从哪一项里减。
    const autoOf = current.prepare('SELECT outcome, reason, basis FROM results WHERE src = ? AND seq = ?');
    const cellsOf = current.prepare('SELECT cells FROM bank.bank_cells WHERE seq = ?');
    for (const item of parsed.adjustments) {
      const auto = autoOf.get(item.src, item.seq);
      let original = auto;
      if (!auto) {
        const flow = { type: classifyType(item.oldType), skip: compiled.skip.has(typeKey(item.oldType)) };
        const rules = () => (compiled.hasRules ? compiled.match(JSON.parse(cellsOf.get(item.seq).cells)) : null);
        original = { outcome: isUnjudged(flow, rules) ? OUTCOME.NONE : OUTCOME.VERIFIED, reason: '', basis: '' };
        touched[original.outcome] += 1;
      }
      item.basis = `${ADJUSTED_TEXT[item.outcome]}。原判定：${OUTCOME_LABELS[original.outcome]}${original.reason ? `（${REASON_LABELS[original.reason]}）` : ''}${original.basis ? `。${original.basis}` : ''}`;
    }
  } finally {
    current.close();
  }
  const originals = [];
  if (keepOriginals) {
    const staged = await stageOriginal(filePath, { stagingDir, expected: sha256, checkCancel });
    if (!staged) return { status: 'rejected', errorCount: 1, errors: [{ row: null, message: '文件在导入过程中被修改，请确认后重新导入' }] };
    originals.push({ name: path.basename(filePath), ...staged, rows: parsed.adjustments.length });
  }
  checkCancel();
  const db = copyForRewrite(runPath, resultPath);
  let stats;
  try {
    db.exec('BEGIN; DELETE FROM adjustments');
    const insert = db.prepare(`INSERT INTO adjustments (${COLUMNS}) VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)`);
    for (const item of parsed.adjustments.sort((left, right) => left.src - right.src || left.seq - right.seq)) {
      insert.run(item.src, item.seq, item.bizId, item.scope, item.outcome, item.oldType, item.oldFx, item.newType, item.newFx, item.basis);
    }
    markFilled(db);
    writeMeta(db, { format: FORMAT, touched: JSON.stringify(touched) });
    stats = summarizeResults(db);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  fsyncFile(resultPath);
  const count = (outcome) => parsed.adjustments.filter((item) => item.outcome === outcome).length;
  return { status: 'success', stats, originals,
    summary: { rows: parsed.adjustments.length, changed: count(OUTCOME.CHANGED), kept: count(KEPT), initiator: count(OUTCOME.INITIATOR), source } };
}

// 登记在销账那边的两张共用表：原始文件复制一份进这个批次，以后换了表仍能导出。存放的文件已经丢失或被改动过的跳过（本来也导不出来）。
// 返回复制到 staging 的 [{ sha256 }]。
async function stageShared(sharedOriginals, { stagingDir, checkCancel }) {
  const staged = [];
  for (const { sourcePath, sha256 } of sharedOriginals) {
    if (staged.some((item) => item.sha256 === sha256)) continue;
    if (!fs.existsSync(sourcePath)) continue;
    if (await stageOriginal(sourcePath, { stagingDir, expected: sha256, checkCancel, writeFailure: batchFailure })) staged.push({ sha256 });
  }
  return staged;
}

// 结果确认：把运行结果复制成批次文件，另存改动行与未处理行的 46 列（以后不再依赖输入文件），写入批次号。
// 流水归属（claims）供以后的批次核对：没处理的待确认流水、待确认而人工定为保持原值的，都不算归过属（spec I16）。
// payload：{ runPath, bankPath, buyerPath, batchPath, stagingDir, batchNo, period, version, sharedOriginals: [{ sourcePath, sha256 }] }。
// 返回 { stats, originals: [{ sha256 }] }。
async function runFundConfirm(payload, { checkCancel }) {
  const { runPath, bankPath, buyerPath = null, batchPath, stagingDir, batchNo, period, version, sharedOriginals = [] } = payload;
  const originals = await stageShared(sharedOriginals, { stagingDir, checkCancel });
  const db = copyForRewrite(runPath, batchPath);
  let stats;
  try {
    assertMeta(db, { kind: 'run' }, 'main', FORMAT);
    attachInputs(db, { bankPath, buyerPath });
    db.exec(`${DDL.FINAL_CELLS}; BEGIN`);
    [INPUT_KINDS.BANK, ...(buyerPath ? [INPUT_KINDS.BUYER] : [])].forEach((schema, src) => {
      db.prepare(`INSERT INTO final_cells (src, seq, cells) SELECT r.src, r.seq, c.cells FROM final_rows r CROSS JOIN ${schema}.bank_cells c ON c.seq = r.seq
        WHERE r.src = ? AND r.outcome IN (?, ?) ORDER BY r.seq`).run(src, OUTCOME.CHANGED, OUTCOME.PENDING);
      checkCancel();
    });
    db.prepare(`DELETE FROM claims WHERE biz_id IN (SELECT biz_id FROM final_rows WHERE outcome = ?
      UNION SELECT a.biz_id FROM adjustments a JOIN results r ON r.src = a.src AND r.seq = a.seq WHERE a.outcome = ? AND r.outcome = ?)`).run(OUTCOME.PENDING, KEPT, OUTCOME.PENDING);
    writeMeta(db, { format: FORMAT, kind: 'batch', batchNo, period, version });
    stats = summarizeResults(db);
    const wanted = [stats.counts, stats.outside].reduce((sum, counts) => sum + counts[OUTCOME.CHANGED] + counts[OUTCOME.PENDING], 0);
    const saved = db.prepare('SELECT COUNT(*) AS n FROM final_cells').get().n;
    if (saved !== wanted) throw new Error(`改动与未处理的流水共 ${wanted} 行，只取到 ${saved} 行原值，结果没有确认，请重新运行`);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  fsyncFile(batchPath);
  return { stats, originals };
}

module.exports = { runFundAdjust, runFundConfirm };
