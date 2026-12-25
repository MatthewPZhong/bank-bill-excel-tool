'use strict';

// 平盘资金性质校验·测试用的 xlsx 与数据文件：把 position-fund-nature.js 造的行（存放格式）写成 xlsx，或直接按导入的方式写成数据文件。
const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const D = require('../../src/backend/position-recon/fund-nature/definitions');
const { REPAIR_HEADERS, RUN_MARK_PREFIX } = require('../../src/backend/position-recon/definitions');
const { runImport } = require('../../src/main-process/position-recon/import-task');
const { runFundNature } = require('../../src/main-process/position-recon/fund-nature/run-task');
const { runFundAdjust, runFundConfirm } = require('../../src/main-process/position-recon/fund-nature/adjust-task');
const { runFundExport } = require('../../src/main-process/position-recon/fund-nature/export-task');
const { openReadonly } = require('../../src/backend/position-recon/files');
const { rowOf } = require('./position-fund-nature');

const HEADERS = Object.freeze({ ...D.INPUT_HEADERS, repair: REPAIR_HEADERS });
const plain = (stored) => (stored && typeof stored === 'object' ? stored.v : stored);

// sheets：[[名称, 表头, 行（存放格式或普通值）]]
async function writeSheets(filePath, sheets) {
  const workbook = new ExcelJS.Workbook();
  for (const [name, headers, rows] of sheets) {
    const sheet = workbook.addWorksheet(name);
    sheet.addRow([...headers]);
    for (const row of rows) {
      const added = sheet.addRow(row.map(plain));
      row.forEach((stored, index) => { if (stored && typeof stored === 'object' && stored.f) added.getCell(index + 1).numFmt = stored.f; });
    }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  await workbook.xlsx.writeFile(filePath);
  return filePath;
}
// 像 Excel 存盘那样，把带小数的数值按 17 位有效数字写（8.2 → 8.1999999999999993）。改原文件，返回它的路径。
async function resaveLikeExcel(filePath) {
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  for (const name of Object.keys(zip.files).filter((item) => /^xl\/worksheets\/sheet\d+\.xml$/.test(item))) {
    const xml = await zip.file(name).async('string');
    zip.file(name, xml.replace(/<v>(-?\d+\.\d+)<\/v>/g, (_match, value) => `<v>${Number(value).toPrecision(17).replace(/\.?0+$/, '')}</v>`));
  }
  fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  return filePath;
}
const writeTable = (filePath, kind, rows, headers = HEADERS[kind]) => writeSheets(filePath, [['Sheet1', headers, rows]]);

// 直接调用导入任务（不经后台线程）。返回它的结果；成功时另给 filePath（数据文件）。
async function importTable(stagingDir, kind, filePaths, payload = {}) {
  fs.mkdirSync(stagingDir, { recursive: true });
  const outcome = await runImport({ kind, filePaths: [filePaths].flat(), stagingDir, ...payload }, { checkCancel() {} });
  return { ...outcome, ...(outcome.fileName ? { filePath: path.join(stagingDir, outcome.fileName) } : {}) };
}

const queryFile = (filePath) => (sql, ...params) => { const db = openReadonly(filePath); try { return db.prepare(sql).all(...params).map((row) => ({ ...row })); } finally { db.close(); } };
const idle = { checkCancel() {} };

// 直接调用运行任务。tables：各输入表的行（存放格式），mapping 是 [{ bank, region, fxChannel }]；其余参数同 runFundNature。
// 返回 { outcome, rows（results 各行）, query(sql), dir, files, context（回导、确认、导出要的参数） }；缺买入方流水而结束时没有 rows。
async function runTables(dir, { bank, buyer = null, transfer = [], repair = [], inbound = null, outbound = null, payout = null, ...payload }) {
  const staging = path.join(dir, `run-${fs.readdirSync(dir).length}`);
  const files = {};
  for (const [kind, rows] of Object.entries({ bank, buyer, transfer, repair, inbound, outbound, payout })) {
    if (!rows || (kind === 'buyer' && !rows.length)) continue;
    const imported = await importTable(path.join(staging, kind), kind, await writeTable(path.join(staging, `${kind}.xlsx`), kind, rows));
    if (imported.status !== 'success') throw new Error(`${kind} 没有导入：${JSON.stringify(imported.errors)}`);
    files[kind] = imported.filePath;
  }
  const resultPath = path.join(staging, 'result.sqlite');
  const { mapping = [], assigned = [], mine = [], config } = payload;
  const context = { bankPath: files.bank, buyerPath: files.buyer || null, mapping, assigned, mine, config };
  const outcome = runFundNature({ transferPath: files.transfer, repairPath: files.repair, orderPaths: { inbound: files.inbound, outbound: files.outbound, payout: files.payout },
    ...payload, ...context, resultPath }, idle);
  const query = queryFile(resultPath);
  return { outcome, dir: staging, resultPath, files, context, query, ...(outcome.status === 'success' ? { rows: query('SELECT * FROM results ORDER BY src, seq') } : {}) };
}

// 填好的待确认表，只有「调整资金性质」一页。rows：[{ action, biz, type, fx }]；runId 写成运行标识，不给就不写。
const writeAdjustments = (filePath, rows, { runId = '' } = {}) => writeSheets(filePath, [[D.PENDING_SHEETS.ADJUST, [...D.DETAIL_HEADERS, ...(runId ? [`${RUN_MARK_PREFIX}${runId}`] : [])],
  rows.map(({ action = null, biz = null, type = null, fx = null }) => [action, null, null, null, null, ...rowOf(D.BANK_HEADERS, { BizId: biz, FundType: type, fxChannel: fx })])]]);
const ENUM_VALUES = Object.freeze(['Inbound', 'Inbound&FX', 'FundTransfer-in', 'FundTransfer-out', 'Fundtransfer-in&FX', 'Fundtransfer-out&FX', 'HX-in']);
let serial = 0;
// 在一次运行（runTables 的返回值）上接着做，直接调用任务。都返回 { outcome, resultPath, context, query }，可以再接着做。
async function adjustRun(run, filePath, payload = {}) {
  const stagingDir = path.join(run.dir, `adjust-${++serial}`);
  fs.mkdirSync(stagingDir);
  const resultPath = path.join(stagingDir, 'result.sqlite');
  const outcome = await runFundAdjust({ ...run.context, runPath: run.resultPath, filePath, stagingDir, resultPath, enumValues: ENUM_VALUES, ...payload }, idle);
  return { ...run, outcome, stagingDir, resultPath, query: queryFile(resultPath) };
}
async function confirmRun(run, payload = {}) {
  const stagingDir = path.join(run.dir, `confirm-${++serial}`);
  fs.mkdirSync(stagingDir);
  const resultPath = path.join(stagingDir, 'batch.sqlite');
  const outcome = await runFundConfirm({ ...run.context, runPath: run.resultPath, batchPath: resultPath, stagingDir, batchNo: '2026-12v1', period: '2026-12', version: 1, ...payload }, idle);
  return { ...run, context: { bankPath: null, buyerPath: null }, outcome, stagingDir, resultPath, query: queryFile(resultPath) };
}
// 导出并读回：{ rows, files, sheets: [各文件的 { 工作表名: 单元格二维数组 }] }，单元格是 { value, numFmt, yellow }。
async function exportRun(run, mode, payload = {}) {
  const targetPath = path.join(run.dir, `export-${++serial}.xlsx`);
  const outcome = await runFundExport({ dbPath: run.resultPath, bankPath: run.context.bankPath, buyerPath: run.context.buyerPath, targetPath, mode, ...payload }, idle);
  return { ...outcome, targetPath, sheets: await Promise.all(outcome.files.map(readSheets)) };
}
async function readSheets(filePath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  return Object.fromEntries(workbook.worksheets.map((sheet) => [sheet.name, Array.from({ length: sheet.rowCount }, (_row, row) => Array.from({ length: sheet.columnCount }, (_cell, column) => {
    const cell = sheet.getRow(row + 1).getCell(column + 1);
    return { value: cell.value ?? null, numFmt: cell.numFmt || null, yellow: cell.fill?.fgColor?.argb === 'FFFFFF00' };
  }))]));
}
const valuesOf = (rows) => rows.map((row) => row.map((cell) => cell.value));

module.exports = { HEADERS, ENUM_VALUES, queryFile, writeSheets, resaveLikeExcel, writeTable, importTable, runTables, writeAdjustments, adjustRun, confirmRun, exportRun, readSheets, valuesOf };
