'use strict';

// 平盘对账·运行、回导调整与结果确认（在后台线程运行；口径见 backend/position-recon/{pairing,adjustments,result-tables}.js）。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { openRichWorkbook } = require('../../backend/xlsx/rich-workbook');
const { W, S, WRITEOFF_HEADERS, PENDING_SHEETS, PENDING_AUX_HEADERS, RUN_MARK_PREFIX, INPUT_KINDS } = require('../../backend/position-recon/definitions');
const { rawText, encodeCell, textOf } = require('../../backend/position-recon/cells');
const { normalizeConfig, compileProfile } = require('../../backend/position-recon/match-rules');
const {
  MAX_SIDE_ROWS, CORE_FIELDS, buildRowView, pairable, describePart, matchFieldIndexes, pairBucket, tooLargeError
} = require('../../backend/position-recon/pairing');
const { parseAdjustments, checkWriteoffTypes, summarizeAdjustments } = require('../../backend/position-recon/adjustments');
const { rebuildResultTables } = require('../../backend/position-recon/result-tables');
const { describeReadFailure, cellProblem, hasContent, mergedCellsProblem } = require('./import-task');
const { sha256File, stageOriginal } = require('./originals');
const {
  DDL, attach, attachScratch, createFile, copyForRewrite, openReadonly, writeMeta, assertMeta, createResultTables, fsyncFile
} = require('../../backend/position-recon/files');

const MIB = 1024 * 1024;
const READER_BUDGETS = Object.freeze({ memoryBudgetBytes: 32 * MIB, directReadCacheBytes: 16 * MIB, lruMaxEntries: 8192,
  rejectUppercaseXstringEscape: true });

// 两个按 seq 升序的数组并成一个。
function mergeBySeq(left, right) {
  const merged = [];
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    if (j >= right.length || (i < left.length && left[i].seq < right[j].seq)) merged.push(left[i++]); else merged.push(right[j++]);
  }
  return merged;
}

// 运行：筛出所选渠道的全量表行 → 配对 → 按订单号从对账单带出备注、扩展信息 → 写结果文件（staging 内）。
// 所选渠道可以有上千万行，内存里不放整表：
//   1 对账单里所选渠道的行整段抄进匹配表（SQL）
//   2 全量表里所选渠道的待销账行逐行过一遍，能配对的把配对用得到的几个字段写进中间库（cand），带上分区标识
//   3 中间库按分区排序后逐个分区配对（pairing.js pairBucket），配成的对写进中间库（pairs）
//   4 各对按靠前那行的行序编号，展开成每行一条结果（outcomes）
//   5 全量表所选渠道的行连同配对结果、对账单带出的备注等整段写进结果文件（SQL，按行号顺序）
// 中间库在 staging 里，用完即删。
// maxSideRows：一个分区里一边的行数上限，只给测试用。
function runPairing({ sourcePath, statementPath, channels, config: rawConfig, resultPath, maxSideRows = MAX_SIDE_ROWS }, { checkCancel }) {
  const config = normalizeConfig(rawConfig);
  const scratchPath = path.join(path.dirname(resultPath), `${randomUUID()}.scratch`);
  const db = createFile(resultPath);
  let stats;
  const counts = new Map();
  // 待销账的行里账单日期认不出来的行数：模糊命中按日期就近取候选、日期差额边界，对这些行都不起作用，要让人知道。
  let undated = 0;
  try {
    attach(db, 'src', sourcePath);
    attach(db, 'st', statementPath);
    attachScratch(db, 'scratch', scratchPath);
    const sourceMeta = assertMeta(db, { kind: INPUT_KINDS.SOURCE }, 'src');
    const statementMeta = assertMeta(db, { kind: INPUT_KINDS.STATEMENT }, 'st');
    createResultTables(db);
    db.exec(`CREATE TEMP TABLE selected (channel TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE scratch.cand (part TEXT NOT NULL, side INTEGER NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE scratch.pairs (first_seq INTEGER NOT NULL, second_seq INTEGER NOT NULL, hit TEXT NOT NULL, rule TEXT NOT NULL,
        writeoff_type TEXT NOT NULL, link_id TEXT NOT NULL);
      CREATE TABLE scratch.numbered (pair_no INTEGER PRIMARY KEY, first_seq INTEGER NOT NULL, second_seq INTEGER NOT NULL, hit TEXT NOT NULL,
        rule TEXT NOT NULL, writeoff_type TEXT NOT NULL, link_id TEXT NOT NULL);
      CREATE TABLE scratch.outcomes (seq INTEGER PRIMARY KEY, hit TEXT NOT NULL, rule TEXT NOT NULL, pair_no INTEGER NOT NULL,
        partner_seq INTEGER NOT NULL, writeoff_type TEXT NOT NULL, link_id TEXT NOT NULL);
      BEGIN`);
    const select = db.prepare('INSERT OR IGNORE INTO temp.selected (channel) VALUES (?)');
    for (const channel of channels) select.run(channel);

    // 1 对账单：所选渠道的行进匹配表。
    db.exec(`INSERT INTO statement_rows (seq, channel, order_no, cells)
      SELECT seq, k1, COALESCE(k2, ''), cells FROM st.rows WHERE k1 IN (SELECT channel FROM temp.selected) ORDER BY seq`);
    checkCancel();

    // 2 全量表：所选渠道的行逐行过一遍。不待销账的行只计数、不取内容。
    const profiles = new Map(channels.map((channel) => [channel, compileProfile(config, channel)]));
    const payloadFields = matchFieldIndexes([...profiles.values()]);
    const only = [...new Set([...CORE_FIELDS, ...payloadFields])];
    // 规则用到「备注」「扩展信息」时才需要在这一遍就从对账单带出来（同一业务订单号取表内最前一行，spec I6）。
    const usesStatement = payloadFields.some((index) => index >= WRITEOFF_HEADERS.length);
    const insertCandidate = db.prepare('INSERT INTO scratch.cand (part, side, seq, payload) VALUES (?, ?, ?, ?)');
    let scanned = 0;
    for (const row of db.prepare(`SELECT s.seq, s.k1, s.flag, CASE WHEN s.flag = 1 THEN s.cells END AS cells${usesStatement ? ', o.remark, o.extension' : ''}
      FROM src.rows s ${usesStatement ? 'LEFT JOIN st.orders o ON s.flag = 1 AND o.order_no = s.k2' : ''}
      WHERE s.k1 IN (SELECT channel FROM temp.selected) ORDER BY s.seq`).iterate()) {
      if (++scanned % 4096 === 0) checkCancel();
      let count = counts.get(row.k1);
      if (!count) { count = { rows: 0, participated: 0 }; counts.set(row.k1, count); }
      count.rows += 1;
      if (row.flag !== 1) continue;
      count.participated += 1;
      const view = buildRowView({ seq: row.seq, cells: JSON.parse(row.cells), remark: row.remark, extension: row.extension, only });
      if (view.day === null) undated += 1;
      if (pairable(view)) insertCandidate.run(view.part, view.side, view.seq, JSON.stringify([view.day, ...payloadFields.map((index) => view.fields[index])]));
    }

    // 3 逐个分区配对。同一分区的行排在一起，先 side 0 后 side 1，各自按行序。
    const insertPair = db.prepare('INSERT INTO scratch.pairs (first_seq, second_seq, hit, rule, writeoff_type, link_id) VALUES (?, ?, ?, ?, ?, ?)');
    const toRow = (info) => (item) => {
      const payload = JSON.parse(item.payload);
      const fields = [];
      payloadFields.forEach((index, position) => { fields[index] = payload[position + 1]; });
      return { seq: item.seq, side: item.side, day: payload[0], fields, amounts: info.amountsOf(item.side) };
    };
    let bucket = null;
    const closeBucket = () => {
      if (!bucket) return;
      const info = describePart(bucket.part);
      const [left, right] = bucket.sides;
      // 只有一边的行（或总共一行）配不成对，不用展开。
      if (info.symmetric ? bucket.counts[0] < 2 : !bucket.counts[0] || !bucket.counts[1]) return;
      if (bucket.counts[0] > maxSideRows || bucket.counts[1] > maxSideRows) throw tooLargeError(bucket.part, maxSideRows);
      // 就地展开，不同时留着 JSON 文本与展开后的行（一边可以有二十万行）。
      const expand = toRow(info);
      for (const side of [left, right]) for (let index = 0; index < side.length; index += 1) side[index] = expand(side[index]);
      const members = info.symmetric ? left : mergeBySeq(left, right);
      pairBucket(members, { profile: profiles.get(info.channel), orderType: info.orderType, symmetric: info.symmetric },
        (pair) => insertPair.run(pair.first.seq, pair.second.seq, pair.hit, pair.rule, pair.writeoffType, pair.linkId));
    };
    scanned = 0;
    for (const row of db.prepare('SELECT part, side, seq, payload FROM scratch.cand ORDER BY part, side, seq').iterate()) {
      if (++scanned % 4096 === 0) checkCancel();
      if (!bucket || bucket.part !== row.part) { closeBucket(); bucket = { part: row.part, sides: [[], []], counts: [0, 0] }; }
      bucket.counts[row.side] += 1;
      // 一边的行数超出上限时先不再存：另一边要是没有行，这个分区本来也配不成对；有的话在收尾时报出来。
      if (bucket.counts[row.side] <= maxSideRows) bucket.sides[row.side].push({ seq: row.seq, side: row.side, payload: row.payload });
    }
    closeBucket();
    bucket = null;
    checkCancel();

    // 4 配对序号按每对靠前那行的行序编（rowid 随插入顺序从 1 递增）；再展开成每行一条。
    db.exec(`INSERT INTO scratch.numbered (first_seq, second_seq, hit, rule, writeoff_type, link_id)
        SELECT first_seq, second_seq, hit, rule, writeoff_type, link_id FROM scratch.pairs ORDER BY first_seq;
      INSERT INTO scratch.outcomes (seq, hit, rule, pair_no, partner_seq, writeoff_type, link_id)
        SELECT seq, hit, rule, pair_no, partner_seq, writeoff_type, link_id FROM (
          SELECT first_seq AS seq, second_seq AS partner_seq, pair_no, hit, rule, writeoff_type, link_id FROM scratch.numbered
          UNION ALL
          SELECT second_seq, first_seq, pair_no, hit, rule, writeoff_type, link_id FROM scratch.numbered)
        ORDER BY seq`);
    checkCancel();

    // 5 所选渠道的全量表行（含不参与配对的）写进结果文件；备注、扩展信息、匹配行数按订单号从对账单带出。
    db.exec(`INSERT INTO writeoff_rows (seq, channel, biz_key, order_no, participated, hit, rule, pair_no, partner_seq, writeoff_type, link_id,
        remark, extension, statement_matches, cells)
      SELECT s.seq, s.k1, s.k3, COALESCE(s.k2, ''), s.flag, COALESCE(o.hit, ''), COALESCE(o.rule, ''), o.pair_no, o.partner_seq,
        COALESCE(o.writeoff_type, ''), COALESCE(o.link_id, ''), COALESCE(r.remark, ''), COALESCE(r.extension, ''), COALESCE(r.n, 0), s.cells
      FROM src.rows s LEFT JOIN scratch.outcomes o ON o.seq = s.seq LEFT JOIN st.orders r ON r.order_no = s.k2
      WHERE s.k1 IN (SELECT channel FROM temp.selected) ORDER BY s.seq`);
    checkCancel();

    // runId：这一次运行的标识，回导调整、结果确认复制文件时原样带着（同一次运行里多次回导不变，重新运行才变）。
    // sourceFiles / statementFiles：各输入文件的名称、摘要与行数，换了输入以后仍能由行号查到出自哪个文件。
    writeMeta(db, { kind: 'run', runId: randomUUID(), sourceFiles: sourceMeta.files || '[]', statementFiles: statementMeta.files || '[]', channelCounts: JSON.stringify([...counts].map(([channel, count]) => [channel, count.rows, count.participated])) });
    stats = rebuildResultTables(db, { confirmed: false });
    db.exec('COMMIT');
    db.exec(DDL.indexes);
    db.exec('DETACH DATABASE scratch; DETACH DATABASE src; DETACH DATABASE st');
  } finally {
    db.close();
    fs.rmSync(scratchPath, { force: true });
  }
  fsyncFile(resultPath);
  return { ...stats, emptyChannels: channels.filter((channel) => !counts.has(channel)), undated };
}

// 回导调整：读待确认表的「调整销账订单」sheet，全部合格才生成一份新的运行结果文件（resultPath，staging 内）：
// 复制当前结果、整体替换上一次回导的调整，并按调整重算最终销账行与匹配表状态（仍为未确认）。
// 已登记的运行结果文件不改动：由服务在主库事务里切换到新文件后再删旧文件，中途失败时原结果与原调整原样保留。
// writeoff_rows 的自动结果不动，待确认表照旧导出。
// keepOriginals：把这份文件原样存进 staging（见 originals.js），返回的 originals 是 [{ name, sha256, sizeBytes, rows }]；不存时为空数组。
async function runAdjust({ runPath, filePath, stagingDir, resultPath, keepOriginals = false }, { checkCancel }) {
  const cancelToken = { get cancelled() { try { checkCancel(); return false; } catch (_error) { return true; } } };
  const sha256 = keepOriginals ? await sha256File(filePath, checkCancel) : '';
  const rows = [];
  const structural = [];
  let runMark = '';
  let workbook = null;
  try {
    workbook = await openRichWorkbook(filePath, { ...READER_BUDGETS, cancelToken, sstTempRoot: path.join(stagingDir, `sst-${randomUUID()}`) });
    // 只认名称正好是「调整销账订单」的工作表；名称去掉首尾空格后相同的不止一个时无从判断读哪个，整份不采用。
    const candidates = workbook.sheets.map((sheet, index) => ({ index, name: String(sheet.name || '') }))
      .filter((sheet) => sheet.name.trim() === PENDING_SHEETS.ADJUST);
    if (!candidates.length) return { status: 'rejected', errorCount: 1, errors: [{ row: null, message: `文件里没有「${PENDING_SHEETS.ADJUST}」工作表，请导入本工具导出的待确认表` }] };
    if (candidates.length > 1) return { status: 'rejected', errorCount: 1, errors: [{ row: null, message: `文件里有 ${candidates.length} 个名为「${PENDING_SHEETS.ADJUST}」的工作表（名称前后的空格不算），请只保留一个` }] };
    const sheetIndex = candidates[0].index;
    const width = WRITEOFF_HEADERS.length;
    let headerSeen = false;
    // 只留认行与销账用得到的三列（回导的调整可以有几十万行）。
    const kept = [W.bizKey, W.writeoffType, W.linkId];
    const scanned = await workbook.scanSheet(sheetIndex, (row) => {
      const cells = new Array(width).fill(undefined);
      for (const cell of row.cells) if (cell.columnIndex < width) cells[cell.columnIndex] = cell;
      if (!headerSeen) {
        headerSeen = true;
        const formula = cells.findIndex((cell) => cellProblem(cell));
        const bad = WRITEOFF_HEADERS.findIndex((header, index) => rawText(cells[index]) !== header);
        if (row.rowIndex !== 1 || bad >= 0 || formula >= 0) {
          structural.push({ row: row.rowIndex, message: formula >= 0 ? `表头第 ${formula + 1} 列${cellProblem(cells[formula])}`
            : `「${PENDING_SHEETS.ADJUST}」的表头须与平盘订单销账表 24 列一致${bad >= 0 ? `（第 ${bad + 1} 列应为「${WRITEOFF_HEADERS[bad]}」）` : ''}` });
          return;
        }
        const markCell = row.cells.find((cell) => cell.columnIndex === width + PENDING_AUX_HEADERS.length && !cell.hasFormula);
        if (markCell && rawText(markCell).startsWith(RUN_MARK_PREFIX)) runMark = rawText(markCell).slice(RUN_MARK_PREFIX.length).trim();
        // 表头行 24 列之后只能是从精准 / 模糊页一起复制过来的那 6 个辅助表头，和导出时写的运行标识；别的内容多半是把数据行错贴到了第一行的右边，
        // 当成没看见的话整页会被读成“没有调整”。
        const stray = row.cells.find((cell) => cell.columnIndex >= width && hasContent(cell) && !(runMark && cell === markCell)
          && (cell.hasFormula || rawText(cell) !== PENDING_AUX_HEADERS[cell.columnIndex - width]));
        if (stray) structural.push({ row: 1, message: `表头行第 ${stray.columnIndex + 1} 列有内容，请确认数据是从 A 列、第 2 行起粘贴的` });
        return;
      }
      // 先查公式与错误值，再判断是否空行：没有保存计算结果的公式读出来是空的，不能当成空行略过。
      if (structural.length) return;
      if (!cells.some(hasContent)) {
        // 前 24 列是空的、后面却有内容：多半是粘贴时起始列选错了。当成空行的话，整页会被读成“没有调整”而清空此前读入的调整。
        if (row.cells.some((cell) => cell.columnIndex >= width && hasContent(cell))) {
          structural.push({ row: row.rowIndex, message: `这一行的内容都在第 ${width} 列之后、前 ${width} 列是空的，请从 A 列开始粘贴整行` });
        }
        return;
      }
      const formula = cells.findIndex((cell) => cellProblem(cell));
      if (formula >= 0) { structural.push({ row: row.rowIndex, message: `${WRITEOFF_HEADERS[formula]}${cellProblem(cells[formula])}` }); return; }
      // 空字符：SQLite 文本在它那里被截断，两个不同的关联ID 会存成同一个（导入三张表时同样不接受）。
      const nul = cells.findIndex((cell) => cell && rawText(cell).includes('\u0000'));
      if (nul >= 0) { structural.push({ row: row.rowIndex, message: `${WRITEOFF_HEADERS[nul]}含空字符（U+0000）` }); return; }
      const values = [];
      for (const index of kept) values[index] = encodeCell(cells[index]);
      rows.push({ rowNumber: row.rowIndex, cells: values });
    });
    if (!headerSeen) structural.push({ row: null, message: `「${PENDING_SHEETS.ADJUST}」是空的，缺少表头` });
    // 合并单元格：被盖住的销账类型、关联ID 读出来是空的，会被当成取消销账。
    else if (!structural.length && mergedCellsProblem(scanned)) structural.push({ row: null, message: `「${PENDING_SHEETS.ADJUST}」${mergedCellsProblem(scanned)}` });
  } catch (error) {
    if (error && error.code === 'POSITION_RECON_CANCELLED') throw error;
    checkCancel();
    return { status: 'rejected', errorCount: 1, errors: [describeReadFailure(error)] };
  } finally {
    if (workbook) await workbook.close();
  }
  if (structural.length) return { status: 'rejected', errorCount: structural.length, errors: structural.slice(0, 200) };

  let parsed;
  let source = 'unknown';
  const outcomes = new Map();
  const current = openReadonly(runPath);
  try {
    const { runId } = assertMeta(current, { kind: 'run' });
    // 这份文件是不是当前这次运行导出的：same 是｜other 是另一次运行的｜unknown 文件里没有标识，看不出来。只说明、不拦截（spec I29）。
    if (runMark && runId) source = runMark === runId ? 'same' : 'other';
    // 调整里出现的业务主键各是哪一行：只找这些键（待销账的行可以有上千万，不整表放进内存）。
    current.exec('CREATE TEMP TABLE adjust_keys (biz_key TEXT PRIMARY KEY) WITHOUT ROWID');
    const addKey = current.prepare('INSERT OR IGNORE INTO temp.adjust_keys (biz_key) VALUES (?)');
    for (const row of rows) { const bizKey = textOf(row.cells[W.bizKey]); if (bizKey) addKey.run(bizKey); }
    const participants = new Map(current.prepare(`SELECT biz_key AS bizKey, seq FROM writeoff_rows
      WHERE participated = 1 AND biz_key IN (SELECT biz_key FROM temp.adjust_keys)`).all().map((row) => [row.bizKey, row.seq]));
    parsed = parseAdjustments(rows, participants);
    if (!parsed.ok) return { status: 'rejected', errorCount: parsed.errorCount, errors: parsed.errors };
    const cellsOf = current.prepare('SELECT cells FROM writeoff_rows WHERE seq = ?');
    const typeErrors = checkWriteoffTypes(parsed.adjustments, (seq) => textOf(JSON.parse(cellsOf.get(seq).cells)[W.orderType]));
    if (typeErrors.length) return { status: 'rejected', errorCount: typeErrors.length, errors: typeErrors.slice(0, 200) };
    // 调整摘要只用得到被调整的这些行原来的自动结果。
    const autoOf = current.prepare(`SELECT seq, hit, pair_no AS pairNo, partner_seq AS partnerSeq, writeoff_type AS writeoffType,
      link_id AS linkId FROM writeoff_rows WHERE seq = ? AND hit <> ''`);
    for (const item of parsed.adjustments) { const auto = autoOf.get(item.seq); if (auto) outcomes.set(item.seq, auto); }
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
  // 在副本上改（staging 内）：中途失败整个副本丢弃，原结果不受影响。
  const db = copyForRewrite(runPath, resultPath);
  let stats;
  try {
    db.exec('BEGIN; DELETE FROM adjustments');
    const insert = db.prepare('INSERT INTO adjustments (seq, biz_key, action, writeoff_type, link_id) VALUES (?, ?, ?, ?, ?)');
    for (const item of [...parsed.adjustments].sort((left, right) => left.seq - right.seq)) insert.run(item.seq, item.bizKey, item.action, item.writeoffType, item.linkId);
    stats = rebuildResultTables(db, { confirmed: false });
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  fsyncFile(resultPath);
  checkCancel();
  return { status: 'success', summary: { ...summarizeAdjustments(outcomes, parsed.adjustments), source }, stats, originals };
}

// 结果确认：复制运行结果为批次文件（staging 内），按调整重算最终销账行与匹配表状态，写入批次号。
// 运行结果文件自生成后不再原地改写（回导调整是另起一份），复制到的总是一份完整提交过的文件。
function runConfirm({ runPath, batchPath, batchNo, period, version }, { checkCancel }) {
  const db = copyForRewrite(runPath, batchPath);
  let stats;
  try {
    assertMeta(db, { kind: 'run' });
    checkCancel();
    db.exec('BEGIN');
    stats = rebuildResultTables(db, { confirmed: true });
    writeMeta(db, { kind: 'batch', batchNo, period, version });
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  fsyncFile(batchPath);
  checkCancel();
  return stats;
}

module.exports = { runPairing, runAdjust, runConfirm };
