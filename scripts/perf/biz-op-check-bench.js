'use strict';

// 业务OP校验性能基准（本地运行，不进入 release-check）。
// 用法：node scripts/perf/biz-op-check-bench.js [--days=30] [--op-rows=167000] [--flow-rows=55000]
// 合成数据缓存在系统临时目录（按参数区分），只在首次运行时生成。数据全部虚构。
// 测量：导入 OP 一天、导入流水一天、运行相邻两天、运行整月、导出 10 万行差异与完整结果；
// 同时按 100 ms 采样进程 RSS，报告各环节相对起点的峰值增量（含主线程与后台线程）。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const ExcelJS = require('exceljs');
const { ensureBizOpCheckSupport } = require('../../src/backend/database/migrations');
const { createBizOpCheckRepository } = require('../../src/backend/database/biz-op-check-repository');
const { createBizOpCheckService } = require('../../src/main-process/biz-op-check/service');
const { OP_HEADERS, FLOW_HEADERS } = require('../../src/backend/biz-op-check/definitions');

const args = Object.fromEntries(process.argv.slice(2).map((arg) => arg.replace(/^--/, '').split('=')));
const DAYS = Number(args.days || 30);
const OP_ROWS = Number(args['op-rows'] || 167000);
const FLOW_ROWS = Number(args['flow-rows'] || 55000);
const START = '2026-08-01';
const cacheDir = path.join(os.tmpdir(), `biz-op-check-bench-v2-${OP_ROWS}-${FLOW_ROWS}`);

function addDays(date, days) { return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10); }
const account = (index) => `62${String(index).padStart(12, '0')}`;
const money = (value) => (value / 100).toFixed(2);

async function writeXlsx(filePath, headers, rowCount, makeRow) {
  if (fs.existsSync(filePath)) return filePath;
  const temp = `${filePath}.tmp`;
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: temp, useSharedStrings: true, useStyles: false });
  const sheet = workbook.addWorksheet('Sheet1');
  sheet.addRow(headers).commit();
  for (let index = 0; index < rowCount; index += 1) sheet.addRow(makeRow(index)).commit();
  sheet.commit();
  await workbook.commit();
  fs.renameSync(temp, filePath);
  return filePath;
}
// 每天的 OP：同一批账户，余额 = 上一天余额 + 当日流水净额（约三分之二的账户故意差 5 分以产生差异）。
function opFile(dayIndex) {
  const date = addDays(START, dayIndex);
  return writeXlsx(path.join(cacheDir, `op-${date}.xlsx`), OP_HEADERS, OP_ROWS, (index) => {
    const balance = 100000 + index * 7 + dayIndex * (index % FLOW_ROWS === index ? 3 : 0) + (dayIndex && index % 3 ? 5 : 0);
    return [date, 'BU-BENCH', `C${index % 997}`, `主体${index % 13}`, account(index), '客资', index % 5 ? 'USD' : 'EUR',
      money(balance), '0', '0', '0', money(balance), money(balance), '0', `${date} 23:59:59`, '通道A', '', '', '', '正常', `B${index}`, '', ''];
  });
}
function flowFile(dayIndex) {
  const date = addDays(START, dayIndex);
  return writeXlsx(path.join(cacheDir, `flow-${date}.xlsx`), FLOW_HEADERS, FLOW_ROWS, (index) => {
    const row = Array(28).fill('');
    Object.assign(row, { 0: `F${dayIndex}-${index}`, 1: date, 4: `主体${index % 13}`, 6: 'BU-BENCH', 8: '入', 9: `N${index}`,
      11: account(index), 13: '0.03', 14: index % 5 ? 'USD' : 'EUR', 16: `${date} 10:00:00` });
    return row;
  });
}

function sampleRss() {
  const base = process.memoryUsage().rss;
  let peak = base;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 100);
  return () => { clearInterval(timer); return Math.round((Math.max(peak, process.memoryUsage().rss) - base) / 1048576); };
}
async function measure(label, work) {
  const stop = sampleRss();
  const started = Date.now();
  const result = await work();
  const seconds = ((Date.now() - started) / 1000).toFixed(2);
  const rss = stop();
  console.log(`${label.padEnd(28)} ${seconds.padStart(7)} 秒   RSS 增量峰值 ${String(rss).padStart(4)} MB   ${result && result.status !== 'success' ? `${result.status} ${result.message || ''}` : ''}`);
  return result;
}

(async () => {
  fs.mkdirSync(cacheDir, { recursive: true });
  console.log(`合成数据：OP ${OP_ROWS} 行/天 ×2，流水 ${FLOW_ROWS} 行/天 ×${DAYS}（缓存：${cacheDir}）`);
  const opStart = await opFile(0);
  const opNext = await opFile(1);
  const opEnd = await opFile(DAYS);
  const flows = [];
  for (let day = 1; day <= DAYS; day += 1) flows.push(await flowFile(day));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-op-check-bench-run-'));
  try {
    const db = new DatabaseSync(path.join(work, 'main.sqlite'));
    ensureBizOpCheckSupport(db);
    const service = createBizOpCheckService({ catalog: createBizOpCheckRepository(db), userDataDir: work, storageRoot: () => work });
    await measure(`导入 OP ${OP_ROWS} 行`, () => service.importFiles({ filePaths: [opStart] }));
    await measure(`导入流水 ${FLOW_ROWS} 行`, () => service.importFiles({ filePaths: [flows[0]] }));
    await measure('导入其余 OP 与流水', () => service.importFiles({ filePaths: [opNext, opEnd, ...flows.slice(1)] }));
    const adjacent = await measure('运行相邻两天', () => service.run({ startDate: START, endDate: addDays(START, 1) }));
    const month = await measure(`运行 ${DAYS} 天区间`, () => service.run({ startDate: START, endDate: addDays(START, DAYS) }));
    console.log(`  相邻两天：全部 ${adjacent.result.fullRows} 行，差异 ${adjacent.result.diffRows} 行；区间：全部 ${month.result.fullRows} 行，差异 ${month.result.diffRows} 行`);
    await measure(`导出差异 ${month.result.diffRows} 行`, () => service.exportResult({ resultId: month.result.id, mode: 'diff', targetPath: path.join(work, 'diff.xlsx') }));
    await measure(`导出完整 ${month.result.fullRows} 行`, () => service.exportResult({ resultId: month.result.id, mode: 'full', targetPath: path.join(work, 'full.xlsx') }));
    db.close();
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
