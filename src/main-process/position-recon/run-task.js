'use strict';

// 平盘对账·运行、回导调整与结果确认（在后台线程运行；口径见 backend/position-recon/{pairing,adjustments,result-tables}.js）。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { openRichWorkbook } = require('../../backend/xlsx/rich-workbook');
const { W, S, WRITEOFF_HEADERS, PENDING_SHEETS, PENDING_AUX_HEADERS, INPUT_KINDS } = require('../../backend/position-recon/definitions');
const { rawText, encodeCell, textOf } = require('../../backend/position-recon/cells');
const { normalizeConfig } = require('../../backend/position-recon/match-rules');
const { buildRowView, pairRows } = require('../../backend/position-recon/pairing');
const { parseAdjustments, checkWriteoffTypes, summarizeAdjustments } = require('../../backend/position-recon/adjustments');
const { rebuildResultTables } = require('../../backend/position-recon/result-tables');
const { describeReadFailure, cellProblem, hasContent, mergedCellsProblem } = require('./import-task');
const {
  DDL, createFile, openReadonly, openWritable, writeMeta, assertMeta, createResultTables, fsyncFile
} = require('../../backend/position-recon/files');

const MIB = 1024 * 1024;
const READER_BUDGETS = Object.freeze({ memoryBudgetBytes: 32 * MIB, directReadCacheBytes: 16 * MIB, lruMaxEntries: 8192,
  rejectUppercaseXstringEscape: true });

// 运行：筛出所选渠道的全量表行 → 按订单号从对账单带出备注、扩展信息 → 配对 → 写结果文件（staging 内）。
// 内存只放所选渠道的全量表行；对账单逐行流过，只为这些行用到的订单号留下备注、扩展信息与匹配行数。
function runPairing({ sourcePath, statementPath, channels, config: rawConfig, resultPath }, { checkCancel }) {
  const config = normalizeConfig(rawConfig);
  const selected = new Set(channels);
  const db = createFile(resultPath);
  let stats;
  const found = new Set();
  // 待销账的行里账单日期认不出来的行数：模糊命中按日期就近取候选、日期差额边界，对这些行都不起作用，要让人知道。
  let undated = 0;
  try {
    createResultTables(db);
    db.exec('BEGIN');
    const source = openReadonly(sourcePath);
    try {
      assertMeta(source, { kind: INPUT_KINDS.SOURCE });
      // 第一遍：所选渠道用到的订单号。
      const lookup = new Map();
      let scanned = 0;
      for (const row of source.prepare('SELECT k1, k2 FROM rows').iterate()) {
        if (++scanned % 8192 === 0) checkCancel();
        if (row.k2 && selected.has(row.k1 || '') && !lookup.has(row.k2)) lookup.set(row.k2, null);
      }
      // 对账单：所选渠道的行进匹配表；同一业务订单号多行时取表内最前一行的备注、扩展信息，并记行数（spec I6）。
      const statement = openReadonly(statementPath);
      try {
        assertMeta(statement, { kind: INPUT_KINDS.STATEMENT });
        const insertStatement = db.prepare('INSERT INTO statement_rows (seq, channel, order_no, cells) VALUES (?, ?, ?, ?)');
        scanned = 0;
        for (const row of statement.prepare('SELECT seq, k1, k2, cells FROM rows ORDER BY seq').iterate()) {
          if (++scanned % 4096 === 0) checkCancel();
          const orderNo = row.k2 || '';
          if (orderNo && lookup.has(orderNo)) {
            const known = lookup.get(orderNo);
            if (known) known.count += 1;
            else {
              const cells = JSON.parse(row.cells);
              lookup.set(orderNo, { remark: textOf(cells[S.remark]), extension: textOf(cells[S.extension]), count: 1 });
            }
          }
          if (selected.has(row.k1 || '')) insertStatement.run(row.seq, row.k1, orderNo, row.cells);
        }
      } finally {
        statement.close();
      }
      // 第二遍：所选渠道的行 → 配对。
      // 所选行先原样写进结果文件（整行内容不留在内存里），配对完只回写命中行的结果列。
      const insertRow = db.prepare(`INSERT INTO writeoff_rows (seq, channel, biz_key, order_no, participated, hit, rule, pair_no, partner_seq,
        writeoff_type, link_id, remark, extension, statement_matches, cells) VALUES (?, ?, ?, ?, ?, '', '', NULL, NULL, '', '', ?, ?, ?, ?)`);
      const views = [];
      scanned = 0;
      for (const row of source.prepare('SELECT seq, k1, k2, cells FROM rows ORDER BY seq').iterate()) {
        if (++scanned % 4096 === 0) checkCancel();
        if (!selected.has(row.k1 || '')) continue;
        const matched = (row.k2 && lookup.get(row.k2)) || null;
        const remark = matched ? matched.remark : '';
        const extension = matched ? matched.extension : '';
        const view = buildRowView({ seq: row.seq, cells: JSON.parse(row.cells), remark, extension });
        views.push(view);
        found.add(view.channel);
        if (view.participated && view.day === null) undated += 1;
        insertRow.run(view.seq, view.channel, view.fields[W.bizKey], view.fields[W.orderNo], view.participated ? 1 : 0,
          remark, extension, matched ? matched.count : 0, row.cells);
      }
      checkCancel();
      const { outcomes } = pairRows(views, { config });
      checkCancel();
      const setOutcome = db.prepare(`UPDATE writeoff_rows SET hit = ?, rule = ?, pair_no = ?, partner_seq = ?, writeoff_type = ?, link_id = ?
        WHERE seq = ?`);
      for (const [seq, outcome] of outcomes) {
        setOutcome.run(outcome.hit, outcome.rule, outcome.pairNo, outcome.partnerSeq, outcome.writeoffType, outcome.linkId, seq);
      }
    } finally {
      source.close();
    }
    stats = rebuildResultTables(db, { confirmed: false });
    writeMeta(db, { kind: 'run' });
    db.exec('COMMIT');
    db.exec(DDL.indexes);
  } finally {
    db.close();
  }
  fsyncFile(resultPath);
  return { ...stats, emptyChannels: channels.filter((channel) => !found.has(channel)), undated };
}

// 回导调整：读待确认表的「调整销账订单」sheet，全部合格才生成一份新的运行结果文件（resultPath，staging 内）：
// 复制当前结果、整体替换上一次回导的调整，并按调整重算最终销账行与匹配表状态（仍为未确认）。
// 已登记的运行结果文件不改动：由服务在主库事务里切换到新文件后再删旧文件，中途失败时原结果与原调整原样保留。
// writeoff_rows 的自动结果不动，待确认表照旧导出。
async function runAdjust({ runPath, filePath, stagingDir, resultPath }, { checkCancel }) {
  const cancelToken = { get cancelled() { try { checkCancel(); return false; } catch (_error) { return true; } } };
  const rows = [];
  const structural = [];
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
        // 表头行 24 列之后只能是从精准 / 模糊页一起复制过来的那 6 个辅助表头；别的内容多半是把数据行错贴到了第一行的右边，
        // 当成没看见的话整页会被读成“没有调整”。
        const stray = row.cells.find((cell) => cell.columnIndex >= width && hasContent(cell)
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
      rows.push({ rowNumber: row.rowIndex, cells: cells.map((cell) => encodeCell(cell)) });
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
  let outcomes;
  const source = openReadonly(runPath);
  try {
    assertMeta(source, { kind: 'run' });
    const participants = new Map(source.prepare('SELECT biz_key AS bizKey, seq FROM writeoff_rows WHERE participated = 1').all()
      .map((row) => [row.bizKey, row.seq]));
    parsed = parseAdjustments(rows, participants);
    if (!parsed.ok) return { status: 'rejected', errorCount: parsed.errorCount, errors: parsed.errors };
    const cellsOf = source.prepare('SELECT cells FROM writeoff_rows WHERE seq = ?');
    const typeErrors = checkWriteoffTypes(parsed.adjustments, (seq) => textOf(JSON.parse(cellsOf.get(seq).cells)[W.orderType]));
    if (typeErrors.length) return { status: 'rejected', errorCount: typeErrors.length, errors: typeErrors.slice(0, 200) };
    outcomes = new Map(source.prepare(`SELECT seq, hit, pair_no AS pairNo, partner_seq AS partnerSeq, writeoff_type AS writeoffType,
      link_id AS linkId FROM writeoff_rows WHERE hit <> ''`).all().map((row) => [row.seq, row]));
  } finally {
    source.close();
  }
  checkCancel();
  fs.copyFileSync(runPath, resultPath, fs.constants.COPYFILE_EXCL);
  const db = openWritable(resultPath);
  let stats;
  try {
    db.exec('BEGIN');
    try {
      db.exec('DELETE FROM adjustments');
      const insert = db.prepare('INSERT INTO adjustments (seq, biz_key, action, writeoff_type, link_id) VALUES (?, ?, ?, ?, ?)');
      for (const item of parsed.adjustments) insert.run(item.seq, item.bizKey, item.action, item.writeoffType, item.linkId);
      stats = rebuildResultTables(db, { confirmed: false });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
  fsyncFile(resultPath);
  checkCancel();
  return { status: 'success', summary: summarizeAdjustments(outcomes, parsed.adjustments), stats };
}

// 结果确认：复制运行结果为批次文件（staging 内），按调整重算最终销账行与匹配表状态，写入批次号。
// 运行结果文件自生成后不再原地改写（回导调整是另起一份），复制到的总是一份完整提交过的文件。
function runConfirm({ runPath, batchPath, batchNo, period, version }, { checkCancel }) {
  fs.copyFileSync(runPath, batchPath, fs.constants.COPYFILE_EXCL);
  checkCancel();
  const db = openWritable(batchPath);
  let stats;
  try {
    assertMeta(db, { kind: 'run' });
    db.exec('BEGIN');
    try {
      stats = rebuildResultTables(db, { confirmed: true });
      writeMeta(db, { kind: 'batch', batchNo, period, version });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
  fsyncFile(batchPath);
  checkCancel();
  return stats;
}

module.exports = { runPairing, runAdjust, runConfirm };
