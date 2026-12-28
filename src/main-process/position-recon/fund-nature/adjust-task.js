'use strict';

// 平盘资金性质校验·回导调整与结果确认（在后台线程运行；口径见 backend/position-recon/fund-nature/adjustments.js 与 spec §4.9、§4.10）。
// 都在运行结果的副本上改（staging 内），由服务在主库事务里切换过去；中途失败时原结果与原调整不变。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { B, INPUT_KINDS, INPUT_LABELS, PENDING_SHEETS, DETAIL_LEAD_HEADERS, DETAIL_HEADERS, OUTCOME, OUTCOME_LABELS } = require('../../../backend/position-recon/fund-nature/definitions');
const { FORMAT, COLUMNS, DDL, assertInput } = require('../../../backend/position-recon/fund-nature/files');
const { sumAmounts } = require('../../../backend/position-recon/fund-nature/values');
const { DIRECTION, typeKey, classifyType, transferDirection } = require('../../../backend/position-recon/fund-nature/fund-types');
const { buildChannelIndex } = require('../../../backend/position-recon/fund-nature/channels');
const { normalizeConfig, compileConfig } = require('../../../backend/position-recon/fund-nature/config');
const { REASON_LABELS, isUnjudged } = require('../../../backend/position-recon/fund-nature/decide');
const { KEPT, parseAdjustments } = require('../../../backend/position-recon/fund-nature/adjustments');
const { namedOrders } = require('../../../backend/position-recon/fund-nature/transfers');
const { prepareLinks, settleReceipts, summarizeResults } = require('../../../backend/position-recon/fund-nature/result-tables');
const { attachInputs, openResult } = require('../../../backend/position-recon/fund-nature/result-rows');
const { textOf } = require('../../../backend/position-recon/cells');
const { LOST_RUN, lostInput, attach, attachScratch, copyForRewrite, assertMeta, writeMeta, fsyncFile } = require('../../../backend/position-recon/files');
const { readAdjustSheet, markSource } = require('../adjust-sheet');
const { sha256File, stageOriginal, stageShared } = require('../originals');
const { ORDER_KINDS, SCRATCH_DDL, keepAutoClaims, writeMatchRows } = require('./match-rows');

const at = (index) => DETAIL_LEAD_HEADERS.length + index;
const ADJUSTED_TEXT = Object.freeze({ [OUTCOME.CHANGED]: '人工调整', [KEPT]: '人工定为保持原值', [OUTCOME.INITIATOR]: '人工标为由发起方回填' });

// 按 BizId 认行：我的范围内的在本次对账单里（多数不在结果里，要逐行查），由我回填的范围外流水在结果里；补导的对账单里、我的渠道设为不校验的没有结论，
// 单号对得上调拨单的也能填（spec I22）。返回 Map(BizId → 这一行)。
// byMe：由我作为发起方回填的。范围内的，看可能是它的调拨单是不是全都由我发起（open_flows.by_me），不看有没有建议值；范围外的本来就是因此才列出来。
function findFlows(db, bizIds, index, hasBuyer) {
  db.exec('CREATE TEMP TABLE adjust_keys (biz_id TEXT PRIMARY KEY) WITHOUT ROWID');
  const addKey = db.prepare('INSERT OR IGNORE INTO temp.adjust_keys (biz_id) VALUES (?)');
  for (const bizId of bizIds) if (bizId) addKey.run(bizId);
  const flows = new Map();
  for (const row of db.prepare(`SELECT b.seq, b.biz_id AS bizId, b.fx, t.name AS fundType, c.name, c.region, o.by_me AS byMe
    FROM temp.adjust_keys k CROSS JOIN bank.bank b ON b.biz_id = k.biz_id JOIN bank.bank_types t ON t.id = b.ft JOIN bank.bank_channels c ON c.id = b.ch
    LEFT JOIN open_flows o ON o.src = 0 AND o.seq = b.seq`).iterate()) {
    if (index.resolve(row.name, row.region).inScope) flows.set(row.bizId, { src: 0, seq: row.seq, scope: 0, fundType: row.fundType, fxChannel: row.fx, byMe: Boolean(row.byMe) });
  }
  for (const row of db.prepare(`SELECT src, seq, biz_id AS bizId, old_type AS fundType, old_fx AS fxChannel FROM results
    WHERE scope = 1 AND biz_id IN (SELECT biz_id FROM temp.adjust_keys)`).iterate()) {
    if (!flows.has(row.bizId)) flows.set(row.bizId, { src: row.src, seq: row.seq, scope: 1, fundType: row.fundType, fxChannel: row.fxChannel, byMe: true });
  }
  if (!hasBuyer) return flows;
  for (const row of db.prepare(`SELECT b.seq, b.biz_id AS bizId, t.name AS fundType, b.fx AS fxChannel FROM temp.adjust_keys k CROSS JOIN buyer.bank b ON b.biz_id = k.biz_id
    JOIN buyer.bank_types t ON t.id = b.ft JOIN open_flows o ON o.src = 1 AND o.seq = b.seq`).iterate()) {
    if (!flows.has(row.bizId)) flows.set(row.bizId, { src: 1, seq: row.seq, scope: 1, fundType: row.fundType, fxChannel: row.fxChannel, byMe: true });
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
  const { db: current, meta } = openResult({ dbPath: runPath, lostMessage: LOST_RUN, bankPath, buyerPath });
  try {
    assertMeta(current, { kind: 'run' }, 'main', FORMAT);
    source = markSource(sheet.runMark, meta.runId);
    const flows = findFlows(current, rows.map((row) => row.bizId), index, Boolean(buyerPath));
    parsed = parseAdjustments(rows, { flowOf: (bizId) => flows.get(bizId) || null, enumValues, channels: new Set([...assigned, ...mapping.map((row) => row.fxChannel)]) });
    if (!parsed.ok) return { status: 'rejected', errorCount: parsed.errorCount, errors: parsed.errors };
    // 每条调整的依据写明原来判成什么；动到的行原来不在结果里（已核对、不判定只计数）的，记下从哪一项里减。补导进来、不在结果里的没有计过数。
    const autoOf = current.prepare('SELECT outcome, reason, basis FROM results WHERE src = ? AND seq = ?');
    const cellsOf = current.prepare('SELECT cells FROM bank.bank_cells WHERE seq = ?');
    for (const item of parsed.adjustments) {
      const auto = autoOf.get(item.src, item.seq);
      let original = auto || { outcome: OUTCOME.NONE, reason: '', basis: '' };
      if (!auto && item.src === 0) {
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
  const db = copyForRewrite(runPath, resultPath, LOST_RUN);
  let stats;
  try {
    db.exec('BEGIN; DELETE FROM adjustments');
    const insert = db.prepare(`INSERT INTO adjustments (${COLUMNS}) VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)`);
    for (const item of parsed.adjustments.sort((left, right) => left.src - right.src || left.seq - right.seq)) {
      insert.run(item.src, item.seq, item.bizId, item.scope, item.outcome, item.oldType, item.oldFx, item.newType, item.newFx, item.basis);
    }
    settleReceipts(db);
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

// 一笔合并账单里设为不校验的那一行，运行时不登记归属（spec I22）。人工改了它的，先照这一笔归的单补上（spec I16），下面才会与同一笔的其他行一样按最后的去向改、跟着整笔换单。
function shareBillClaims(db) {
  db.prepare(`INSERT INTO claims (biz_id, order_no, dir) SELECT a.biz_id, b.order_no, b.dir FROM adjustments a CROSS JOIN open_flows o ON o.src = a.src AND o.seq = a.seq CROSS JOIN bill_claims b ON b.grp = o.grp
    WHERE a.outcome = ? AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.biz_id = a.biz_id)`).run(OUTCOME.CHANGED);
}

// 流水归属（claims）供以后的批次核对（spec I16）。自动对上调拨单的，运行时已经登记，这里按最后的去向改：
//   没处理的待确认流水、待确认而人工定为保持原值的，都不算归过属；人工改成别的资金性质的，不再归那张单；
//   人工改成调拨的，原来就对上这个方向的不变；原来没有对上、或对上的是另一个方向的，登记这个方向上单号对得上的调拨单：几张合计正好等于这一笔的全部登记（带给第③步的也是这几张，见 match-rows.js pick）；
//   不等的，填的换汇渠道说得清是其中哪几张的，只登记那几张，说不清的全部登记；
//   收款从一张单换到另一张单的、几张单各自都对得上而填的换汇渠道是其中哪几张的（moved_claims，spec I42），登记那几张；原来就填好、定为保持原值的一样（待确认的除外，上面已经去掉）
function settleClaims(db) {
  db.prepare(`DELETE FROM claims WHERE biz_id IN (SELECT biz_id FROM final_rows WHERE outcome = ?
    UNION SELECT a.biz_id FROM adjustments a JOIN results r ON r.src = a.src AND r.seq = a.seq WHERE a.outcome = ? AND r.outcome = ?)`).run(OUTCOME.PENDING, KEPT, OUTCOME.PENDING);
  const removeOthers = db.prepare('DELETE FROM claims WHERE biz_id = ? AND dir <> ?');
  const isClaimed = db.prepare('SELECT 1 FROM claims WHERE biz_id = ? LIMIT 1');
  const insert = db.prepare('INSERT INTO claims (biz_id, order_no, dir) VALUES (?, ?, ?)');
  const linksOf = prepareLinks(db);
  const sidesOf = db.prepare('SELECT out_cur AS outCur, out_amt AS outAmt, in_cur AS inCur, in_amt AS inAmt FROM order_sides WHERE order_no = ?');
  // 几张单这一边合计多少；币种不同，或有的单本身有问题、没有金额的，没有合计。
  const totalOf = (links, direction) => {
    const sides = links.map(({ orderNo }) => { const { outCur, outAmt, inCur, inAmt } = sidesOf.get(orderNo); return direction === DIRECTION.DEBIT ? { cur: outCur, amt: outAmt } : { cur: inCur, amt: inAmt }; });
    return sides.every(({ cur, amt }) => amt !== null && cur === sides[0].cur) ? { cur: sides[0].cur, amt: sumAmounts(sides.map(({ amt }) => amt)) } : null;
  };
  const known = new Map(); // 单号、方向、币种 → { links 对得上的各张, total, named: 填的换汇渠道 → 登记哪几张 }
  const ordersOf = ({ no, newFx, cur, amt }, direction) => {
    const key = JSON.stringify([no, direction, cur]);
    if (!known.has(key)) { const links = linksOf(no, direction, cur); known.set(key, { links, total: links.length > 1 ? totalOf(links, direction) : null, named: new Map() }); }
    const { links, total, named } = known.get(key);
    if (total && total.cur === cur && total.amt === amt) return links;
    if (!named.has(newFx)) { const list = newFx ? namedOrders(links, newFx) : []; named.set(newFx, list.length ? list : links); }
    return named.get(newFx);
  };
  const isMoved = db.prepare('SELECT 1 FROM moved_claims WHERE biz_id = ? LIMIT 1');
  const clear = db.prepare('DELETE FROM claims WHERE biz_id = ?');
  const insertMoved = db.prepare('INSERT INTO claims (biz_id, order_no, dir) SELECT biz_id, order_no, ? FROM moved_claims WHERE biz_id = ?');
  const move = (bizId, direction) => { clear.run(bizId); insertMoved.run(direction, bizId); };
  // amt：这一笔加上手续费之后的金额，已合并的按整笔；手续费不能用的为空文本，与哪个合计都不等。
  for (const row of db.prepare(`SELECT a.biz_id AS bizId, a.new_type AS newType, a.new_fx AS newFx, o.no, o.cur, CASE WHEN b.grp IS NULL THEN COALESCE(o.amt_fee, o.amt) ELSE COALESCE(b.amt_fee, b.amt) END AS amt
    FROM adjustments a LEFT JOIN open_flows o ON o.src = a.src AND o.seq = a.seq LEFT JOIN open_bills b ON b.grp = o.grp WHERE a.outcome = ? ORDER BY a.src, a.seq`).all(OUTCOME.CHANGED)) {
    const { bizId, no } = row;
    const direction = transferDirection(classifyType(row.newType).family); // 不是调拨的为 0：原来的归属全部去掉
    removeOthers.run(bizId, direction);
    if (!direction || no === null) continue;
    if (isMoved.get(bizId)) move(bizId, direction);
    else if (!isClaimed.get(bizId)) for (const { orderNo } of ordersOf(row, direction)) insert.run(bizId, orderNo, direction);
  }
  for (const { bizId } of db.prepare('SELECT a.biz_id AS bizId FROM adjustments a WHERE a.outcome = ? AND EXISTS (SELECT 1 FROM moved_claims m WHERE m.biz_id = a.biz_id) ORDER BY a.biz_id').all(KEPT)) {
    if (isClaimed.get(bizId)) move(bizId, DIRECTION.CREDIT);
  }
}

// 结果确认：把运行结果复制成批次文件，写下留给第③步的流水（match-rows.js），另存这些流水、改动行与未处理行的 46 列（以后不再依赖输入文件），写入批次号。
// payload：{ runPath, bankPath, buyerPath, orderPaths, mapping, assigned, mine, config（以上同运行时用的）, batchPath, stagingDir, batchNo, period, version,
//   sharedOriginals: [{ sourcePath, sha256 }] }。返回 { stats, originals, lost }，后两项见 stageShared。
async function runFundConfirm(payload, { checkCancel }) {
  const { runPath, bankPath, buyerPath = null, orderPaths = {}, mapping, assigned, mine, config, batchPath, stagingDir, batchNo, period, version, sharedOriginals = [] } = payload;
  const { originals, lost } = await stageShared(sharedOriginals, { stagingDir, checkCancel });
  const kinds = ORDER_KINDS.filter((kind) => orderPaths[kind]);
  const scratchPath = path.join(stagingDir, `${randomUUID()}.scratch`);
  const db = copyForRewrite(runPath, batchPath, LOST_RUN);
  let stats;
  try {
    assertMeta(db, { kind: 'run' }, 'main', FORMAT);
    attachInputs(db, { bankPath, buyerPath });
    for (const kind of kinds) { attach(db, kind, orderPaths[kind], lostInput(INPUT_LABELS[kind])); assertInput(db, kind, kind); }
    attachScratch(db, 'scratch', scratchPath);
    db.exec(`${DDL.FINAL_CELLS}; ${DDL.MATCH}; ${SCRATCH_DDL}; BEGIN`);
    shareBillClaims(db);
    keepAutoClaims(db);
    settleClaims(db);
    const taken = writeMatchRows(db, { mapping, assigned, mine, config, kinds, hasBuyer: Boolean(buyerPath), checkCancel });
    [INPUT_KINDS.BANK, ...(buyerPath ? [INPUT_KINDS.BUYER] : [])].forEach((schema, src) => {
      db.prepare(`INSERT INTO final_cells (src, seq, cells) SELECT ?, r.seq, c.cells FROM (SELECT seq FROM final_rows WHERE src = ? AND outcome IN (?, ?) UNION SELECT seq FROM match_flows WHERE src = ? ORDER BY seq) r
        CROSS JOIN ${schema}.bank_cells c ON c.seq = r.seq`).run(src, src, OUTCOME.CHANGED, OUTCOME.PENDING, src);
      checkCancel();
    });
    // matchFlows、matchPending：留给第③步的流水有几行、其中待确认几行，那一步读的时候要核对。
    writeMeta(db, { format: FORMAT, kind: 'batch', batchNo, period, version, matchFlows: taken.flows + taken.pending, matchPending: taken.pending });
    stats = summarizeResults(db);
    // 改动的、待确认的，加上留给第③步、而两者都不是的。
    const others = db.prepare('SELECT COUNT(*) AS n FROM match_flows m WHERE NOT EXISTS (SELECT 1 FROM scratch.overlay o WHERE o.src = m.src AND o.seq = m.seq)').get().n;
    const wanted = [stats.counts, stats.outside].reduce((sum, counts) => sum + counts[OUTCOME.CHANGED] + counts[OUTCOME.PENDING], others);
    const saved = db.prepare('SELECT COUNT(*) AS n FROM final_cells').get().n;
    if (saved !== wanted) throw new Error(`改动、未处理与留给下一步的流水共 ${wanted} 行，只取到 ${saved} 行原值，结果没有确认，请重新运行`);
    const pending = stats.counts[OUTCOME.PENDING] + stats.outside[OUTCOME.PENDING];
    if (taken.pending !== pending) throw new Error(`待确认的流水有 ${pending} 行，只留给下一步 ${taken.pending} 行，结果没有确认，请重新运行`);
    db.exec('COMMIT');
  } finally {
    db.close();
    fs.rmSync(scratchPath, { force: true });
  }
  fsyncFile(batchPath);
  return { stats, originals, lost };
}

module.exports = { runFundAdjust, runFundConfirm };
