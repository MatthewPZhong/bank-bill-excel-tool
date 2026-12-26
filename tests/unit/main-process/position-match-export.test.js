'use strict';

// 平盘对账数据匹配·导出（spec §4.12、§4.14）：待确认表、不平表、银行流水、平盘对账单匹配表、平盘订单修复表。渠道、单号、金额均为虚构。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const D = require('../../../src/backend/position-recon/data-matching/definitions');
const { MATCHING_EXTRA_HEADERS } = require('../../../src/backend/position-recon/definitions');
const { openMatch, SECTIONS } = require('../../../src/backend/position-recon/data-matching/result-rows');
const { textOf } = require('../../../src/backend/position-recon/cells');
const { REASON_LABELS: PENDING_LABELS } = require('../../../src/backend/position-recon/fund-nature/decide');
const { BOTH, order, writeoff, gateway, flow, runMatching, adjustMatching, confirmMatching, exportMatching, matchedRows } = require('../../helpers/position-match-files');
const { valuesOf, writeSheets } = require('../../helpers/position-fund-files');
const { runMatchAdjust } = require('../../../src/main-process/position-recon/data-matching/adjust-task');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-match-export-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const PAYOUT = '换汇下发类-逐笔核对';
const [SELL, BUY] = [['USD', 100], ['HKD', 780]];
const { F } = D;
const WHOLE = { 业务部门: 'BU1', OriginBillBizId: '0007', 备注: '首行\n次行 <a&b>', 汇率: { v: 7.8, f: '0.0000', t: '7.8' }, 扩展信息: '=1+1' };
// FX-A：P1 两边都有；P2 只有卖出一边、晚 3 天、手续费凑齐；P3 没有流水。FX-B 只核对付款。FX-Z 不核对。
const WORLD = () => ({
  channels: [{ channel: 'FX-A', method: BOTH }, { channel: 'FX-B', method: PAYOUT }, { channel: 'FX-Z', method: '平盘账单类-汇总轧差核对' }],
  writeoffs: [writeoff({ no: 'N-off', hit: true }), writeoff({ no: 'N-old', done: true })],
  orders: [order({ biz: 'P1', no: 'N1', main: 'OLD-1', ...WHOLE }), order({ biz: 'P2', no: 'N2', sell: ['USD', 200], buy: ['EUR', 180.5] }), order({ biz: 'P3', no: 'N3', sell: ['USD', 300], buy: ['CNH', 2100] }),
    order({ biz: 'P-same', no: 'N-same', sell: ['CNY', 5], buy: ['CNH', 5] }), order({ biz: 'P4', no: 'N4', channel: 'FX-B', sell: ['USD', 40], buy: ['HKD', 312] }), order({ biz: 'P5', no: 'N5', channel: 'FX-Z' }),
    order({ biz: 'P-off', no: 'N-off' }), order({ biz: 'P-old', no: 'N-old' }), order({ biz: 'P1', no: 'N1', main: 'OLD-1', ...WHOLE })],
  flows: [flow({ biz: 'F1-out', sell: SELL, link: gateway('T1', SELL, BUY), main: 'OLD-9', recon: 'R1', 'Recon Amount': { v: -1234.5, f: '#,##0.00', t: '-1234.5' }, 'Payee CardNo': '000123' }),
    flow({ biz: 'F1-in', buy: BUY, link: gateway('T1', SELL, BUY), main: 'N1', FundType: 'FundTransfer-in' }),
    flow({ biz: 'F2', sell: ['USD', 199], fee: 1, link: gateway('T2', ['USD', 200], ['EUR', 180.5]), bill: '12-13' }), flow({ biz: 'F9', sell: ['USD', 300.5], link: [gateway('T7', ['USD', 150], ['CNH', 1]), gateway('T8', ['USD', 150], ['CNH', 2])], fxChannel: 'FX-OLD' }),
    flow({ biz: 'F4-out', fx: 'FX-B', sell: ['USD', 40] }), flow({ biz: 'F4-in', fx: 'FX-B', buy: ['HKD', 312], recon: 'R4' }), flow({ biz: 'F-wait', buy: ['HKD', 9], pending: true, reason: 'no-transfer', fx: 'FX-A', recon: 'R-w', fxChannel: 'FX-NEW' }),
    flow({ biz: 'F-z', fx: 'FX-Z', buy: ['HKD', 9] })]
});
// 一张工作表：首行是表头，其余按列名取值。
function tableOf(sheet) {
  const [headers, ...rows] = sheet;
  const names = headers.map((cell) => cell.value);
  return { headers: names, rows: rows.map((row) => Object.fromEntries(row.map((cell, index) => [names[index], cell.value]))), cells: rows.map((row) => Object.fromEntries(row.map((cell, index) => [names[index], cell]))) };
}
const only = (row, names) => names.map((name) => row[name]);
// 原表的一行与导出的逐格比：文本照原文字，数值连同数字格式；changed 里的列另外核对。
function assertSame(cells, headers, original, changed = []) {
  headers.forEach((header, index) => {
    if (changed.includes(header)) return;
    const stored = original[index];
    const cell = cells[header];
    if (stored && typeof stored === 'object') assert.deepEqual([cell.value, cell.numFmt], [stored.v, stored.f || null], header);
    else assert.equal(cell.value, stored || null, header);
    assert.equal(cell.yellow, false, header);
  });
}

test('待确认表：六张工作表；匹配明细同一渠道里按相差天数从大到小，写明命中依据、比较范围、日期明细与网关单', async () => {
  const run = runMatching(dir, WORLD());
  const { rows, orderGaps, flowGaps, sheets: [sheets], files } = await exportMatching(run, 'pending');
  assert.deepEqual([rows, orderGaps, flowGaps, files.length], [4, 3, 1, 1]);
  assert.deepEqual(Object.keys(sheets), ['渠道汇总', '匹配明细', '平盘单不平', '银行流水不平', '单独列示', '调整匹配结果']);

  const pairs = tableOf(sheets.匹配明细);
  assert.deepEqual(pairs.headers, [...D.PAIR_HEADERS]);
  assert.deepEqual(pairs.rows.map((row) => only(row, ['换汇渠道', '平盘单BizId', '边', '银行流水BizId', '相差天数', '命中类型'])), [
    ['FX-A', 'P2', '卖出', 'F2', 3, '模糊命中'], ['FX-A', 'P1', '卖出', 'F1-out', 0, '精准命中'], ['FX-A', 'P1', '买入', 'F1-in', 0, '精准命中'], ['FX-B', 'P4', '卖出', 'F4-out', 0, '精准命中']]);
  assert.deepEqual(pairs.rows[0], { 换汇渠道: 'FX-A', 业务订单号: 'N2', 平盘单BizId: 'P2', 边: '卖出', 币种: 'USD', 平盘单金额: 200, 银行流水BizId: 'F2', ReconciliationId: null, 发生额: 199, 含手续费金额: 200, 命中类型: '模糊命中',
    命中依据: '币种金额与日期', 比较范围: '买卖四个值', 相差天数: 3, 日期明细: 'BillDate 2026-12-13 对 交割日期 2026-12-10，晚 3 天；ValueDate 2026-12-13 对 账单日期 2026-12-10，晚 3 天', 网关单: '调拨单 T2', 同金额多候选: null,
    平盘单原主对账ID: null, 银行流水原主对账ID: null, 匹配主对账ID: 'N2', 说明: null });
  assert.deepEqual(only(pairs.rows[1], ['平盘单原主对账ID', '银行流水原主对账ID', '匹配主对账ID']), ['OLD-1', 'OLD-9', 'N1']);
  assert.deepEqual(only(pairs.rows[3], ['比较范围', '网关单']), ['只比卖出', '没有找到网关单']);

  const channels = tableOf(sheets.渠道汇总);
  assert.deepEqual(channels.rows.map((row) => only(row, ['换汇渠道', '是否核对', '边', '币种', '平盘单命中笔数', '平盘单命中金额', '平盘单不平笔数', '平盘单不平金额', '银行流水命中行数', '银行流水命中发生额', '银行流水不平行数', '银行流水不平发生额'])), [
    ['FX-A', '核对', '卖出', 'USD', 2, 300, 1, 300, 2, 299, 1, 300.5], ['FX-A', '核对', '买入', 'CNY', 0, 0, 1, 2100, 0, 0, 0, 0], ['FX-A', '核对', '买入', 'EUR', 0, 0, 1, 180.5, 0, 0, 0, 0],
    ['FX-A', '核对', '买入', 'HKD', 1, 780, 0, 0, 1, 780, 0, 0], ['FX-B', '核对', '卖出', 'USD', 1, 40, 0, 0, 1, 40, 0, 0], ['FX-Z', '不核对', ...Array(10).fill(null)]]);
  assert.equal(channels.rows[0].说明, '平盘单：参与匹配 3、已销账 1、以前已处理 1、买卖同币种 1、重复的行 1；银行流水：参与匹配 4、资金性质待确认 1');
  assert.equal(channels.rows[5].说明, '汇总轧差核对，本期不做；平盘单：渠道不核对 1；银行流水：渠道不核对 1');

  const listed = tableOf(sheets.单独列示);
  assert.deepEqual(listed.rows.map((row) => only(row, ['类别', '换汇渠道', '数据类型', 'BizId', '单号', '日期', '边', '币种', '金额'])), [
    ['买卖同币种', 'FX-A', '平盘单', 'P-same', 'N-same', '2026-12-10', '卖出', 'CNY', 5], ['换汇下发渠道的收款', 'FX-B', '银行流水', 'F4-in', 'R4', '2026-12-10', '买入', 'HKD', 312],
    ['资金性质待确认', 'FX-NEW', '银行流水', 'F-wait', 'R-w', '2026-12-10', '买入', 'HKD', 9]]);
  assert.match(listed.rows[0].说明, /买入 CNH 5/);
  assert.equal(listed.rows[2].说明, `第②步还没有确认资金性质：${PENDING_LABELS['no-transfer']}`);
});

test('两张不平清单：前面写缺哪一边、原因与说明，后面是 31 列、46 列原值；FundType、fxChannel 用第②步确认后的值', async () => {
  const world = WORLD();
  const run = runMatching(dir, world);
  const { rows, flowGaps, sheets: [sheets] } = await exportMatching(run, 'gaps');
  assert.deepEqual([rows, flowGaps, Object.keys(sheets)], [3, 1, ['平盘单不平', '银行流水不平', '渠道汇总', '单独列示']]);
  const orders = tableOf(sheets.平盘单不平);
  assert.deepEqual(orders.headers, [...D.ORDER_GAP_HEADERS]);
  assert.deepEqual(orders.rows.map((row) => only(row, ['行标识', '缺哪一边', '原因', '匹配主对账ID', 'BizId'])), [['平盘单#1', '买入', '没有对应的', 'N2', 'P2'], ['平盘单#2', '卖出', '没有对应的', null, 'P3'], ['平盘单#2', '买入', '没有对应的', null, 'P3']]);
  assertSame(orders.cells[0], D.STATEMENT_HEADERS, world.orders[1].cells);
  const flows = tableOf(sheets.银行流水不平);
  assert.deepEqual(flows.headers, [...D.FLOW_GAP_HEADERS]);
  assert.deepEqual(only(flows.rows[0], ['原因', '网关单', '含手续费金额', 'BizId', 'FundType', 'fxChannel']), ['与网关单对不上', '调拨单 T7、T8', 300.5, 'F9', 'Fundtransfer-out&FX', 'FX-A']);
  assertSame(flows.cells[0], D.BANK_HEADERS, world.flows[3].cells, ['fxChannel']);
});

test('银行流水：只有命中的，46 列照原值；fxReconId 写新值并标黄，原来就是这个值的不标', async () => {
  const world = WORLD();
  const { rows, sheets: [sheets] } = await exportMatching(runMatching(dir, world), 'flows');
  const { headers, cells } = tableOf(sheets.渠道对账单);
  assert.deepEqual([rows, Object.keys(sheets), headers], [4, ['渠道对账单'], [...D.BANK_HEADERS]]);
  assert.deepEqual(cells.map((row) => [row.BizId.value, row.fxReconId.value, row.fxReconId.yellow]), [['F1-out', 'N1', true], ['F1-in', 'N1', false], ['F2', 'N2', true], ['F4-out', 'N4', true]]);
  [0, 1, 2, 4].forEach((index, at) => assertSame(cells[at], D.BANK_HEADERS, world.flows[index].cells, ['FundType', 'fxReconId']));
  // 第②步把它改成了换汇值，原表里还是调拨入。
  assert.equal(textOf(world.flows[1].cells[F.fundType]), 'FundTransfer-in');
  assert.equal(cells[1].FundType.value, 'Fundtransfer-in&FX');
});

test('平盘对账单匹配表：所选渠道的全部平盘单 31 列加 8 列，只更新匹配命中类型与匹配主对账ID；重复的行与它相同的那行一致', async () => {
  const world = WORLD();
  const { rows, sheets: [sheets] } = await exportMatching(runMatching(dir, world), 'matching');
  const { headers, rows: table, cells } = tableOf(sheets.平盘对账单匹配表);
  assert.deepEqual([rows, headers], [9, [...D.STATEMENT_HEADERS, ...MATCHING_EXTRA_HEADERS]]);
  assert.deepEqual(table.map((row) => [row.BizId, row.销账处理状态, row.匹配命中类型, row.匹配主对账ID]), [['P1', '未处理', '精准命中', 'N1'], ['P2', '未处理', '模糊命中', 'N2'], ['P3', '未处理', '未命中', null],
    ['P-same', '未处理', '未命中', null], ['P4', '未处理', '精准命中', 'N4'], ['P5', '未处理', '未命中', null], ['P-off', '已销账', '未命中', null], ['P-old', '以前已处理', '未命中', null], ['P1', '未处理', '精准命中', 'N1']]);
  assert.ok(table.every((row) => row.对账批次 === '2026-12v1' && row.结果确认状态 === '已确认' && row.修复状态 === '未修复' && row.修复后主对账ID === '/'));
  world.orders.forEach((item, index) => assertSame(cells[index], D.STATEMENT_HEADERS, item.cells));
});

test('平盘对账单匹配表：销账处理状态与销账命中类型照第①步写；以前已处理的是哪几行这里重新认，它们的命中类型留空', async () => {
  // 同一个订单号里 P-old 对着以前已处理的那一行、P-new 对着这次销账的那一行；已发布的版本按订单号记，两行都是已销账、精准命中。
  const run = runMatching(dir, { orders: [order({ biz: 'P-old', no: 'N-mix' }), order({ biz: 'P-new', no: 'N-mix' }), order({ biz: 'P1', no: 'N1' })],
    writeoffs: [writeoff({ no: 'N-mix', key: 'P-old', done: true }), writeoff({ no: 'N-mix', key: 'P-new', hit: true })] });
  const { sheets: [sheets] } = await exportMatching(run, 'matching');
  assert.deepEqual(tableOf(sheets.平盘对账单匹配表).rows.map((row) => only(row, ['BizId', '销账处理状态', '销账命中类型'])), [['P-old', '以前已处理', null], ['P-new', '已销账', '精准命中'], ['P1', '未处理', null]]);
});

test('平盘订单修复表：写了主对账ID 的平盘单各一行，15 列按约定取值；重复的行只写一次', async () => {
  const { rows, sheets: [sheets] } = await exportMatching(runMatching(dir, WORLD()), 'repair');
  const { headers, rows: table, cells } = tableOf(sheets.订单修复);
  assert.deepEqual([rows, headers], [3, ['账单日期', '交割日期', '业务部门', '换汇渠道', '对账方式', '换汇主对账ID', 'BillType', '业务订单号', 'sellCurrency', 'sellAmount', 'buyCurrency', 'buyAmount', 'OriginBillBizId', 'ReconBillBizId', 'diffCurrency']]);
  assert.deepEqual(table[0], { 账单日期: '2026-12-10', 交割日期: '2026-12-10', 业务部门: 'BU1', 换汇渠道: 'FX-A', 对账方式: BOTH, 换汇主对账ID: 'N1', BillType: '平盘交易单', 业务订单号: 'N1', sellCurrency: 'USD', sellAmount: 100, buyCurrency: 'HKD', buyAmount: 780,
    OriginBillBizId: '0007', ReconBillBizId: 'P1', diffCurrency: null });
  assert.equal(cells[0].OriginBillBizId.numFmt, '@');
  assert.deepEqual(table.map((row) => [row.ReconBillBizId, row.对账方式, row.换汇主对账ID]), [['P1', BOTH, 'N1'], ['P2', BOTH, 'N2'], ['P4', PAYOUT, 'N4']]);
});

test('确认成批次以后不再依赖前两步的批次文件，五栏的内容与确认前一样', async () => {
  const run = runMatching(dir, WORLD());
  const modes = ['gaps', 'flows', 'matching', 'repair'];
  const before = [];
  for (const mode of modes) before.push((await exportMatching(run, mode)).sheets);
  const batch = confirmMatching(run, '2026-12v1');
  fs.rmSync(run.orderBatch.path);
  fs.rmSync(run.flowBatch.path);
  for (const [index, mode] of modes.entries()) assert.deepEqual((await exportMatching(batch, mode)).sheets, before[index], mode);
  await assert.rejects(exportMatching(run, 'flows'), /「平盘订单销账处理」批次 2026-12v1 的数据文件已丢失/);
});

test('「调整匹配结果」只有表头，后一格是运行标识，四列预设为文本；填好就能导回，待确认表再导出时明细跟着变', async () => {
  const run = runMatching(dir, WORLD());
  const { targetPath, sheets: [sheets] } = await exportMatching(run, 'pending');
  const [{ value: runId }] = run.query("SELECT value FROM meta WHERE key = 'runId'");
  const [headers] = valuesOf(sheets.调整匹配结果);
  assert.deepEqual([sheets.调整匹配结果.length, headers], [1, [...D.ADJUST_HEADERS, `运行标识：${runId}`]]);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(targetPath);
  for (const column of [1, 2, 3, 4]) assert.equal(workbook.getWorksheet('调整匹配结果').getColumn(column).numFmt, '@');

  // P2、P3 用不平表里给的行标识认行，取消 P2，把 P3 与 F9 归成一组（差 0.5）。
  const marks = Object.fromEntries(tableOf(sheets.平盘单不平).rows.map((row) => [row.BizId, row.行标识]));
  const filePath = await writeSheets(path.join(dir, 'filled.xlsx'), [['调整匹配结果', headers, [['平盘单', 'P2', null, marks.P2], ['银行流水', 'F2', null, null], ['平盘单', 'P3', 'N3', marks.P3], ['银行流水', 'F9', 'N3', null]]]]);
  const resultPath = path.join(run.dir, 'adjusted.sqlite');
  const outcome = await runMatchAdjust({ runPath: run.resultPath, filePath, stagingDir: run.dir, resultPath }, { checkCancel() {} });
  assert.deepEqual([outcome.status, outcome.summary.source], ['success', 'same'], JSON.stringify(outcome.errors));
  const adjusted = { ...run, resultPath };
  const again = (await exportMatching(adjusted, 'pending')).sheets[0];
  assert.deepEqual(tableOf(again.匹配明细).rows.filter((row) => row.换汇渠道 === 'FX-A').map((row) => only(row, ['平盘单BizId', '银行流水BizId', '命中类型', '命中依据', '比较范围', '匹配主对账ID'])), [
    ['P1', 'F1-out', '精准命中', '币种金额与日期', '买卖四个值', 'N1'], ['P1', 'F1-in', '精准命中', '币种金额与日期', '买卖四个值', 'N1'], ['P3', 'F9', '人工调整', '人工调整', '人工归组', 'N3']]);
  const gaps = tableOf(again.平盘单不平).rows.map((row) => only(row, ['BizId', '缺哪一边', '原因', '匹配主对账ID']));
  assert.deepEqual(gaps, [['P2', '卖出', '人工取消匹配', null], ['P2', '买入', '没有对应的', null], ['P3', '卖出', '人工归组仍有差额', 'N3'], ['P3', '买入', '没有对应的', 'N3']]);
  assert.equal(again.调整匹配结果.length, 1);
  // P1 与它的两笔流水改写成别的主对账ID：明细里还是这两行，原来自动配的不再列出来。
  const same = path.join(run.dir, 'same.sqlite');
  assert.equal((await runMatchAdjust({ runPath: run.resultPath, filePath: await writeSheets(path.join(dir, 'same.xlsx'), [['调整匹配结果', headers, [['平盘单', 'P1', 'Z', null], ['银行流水', 'F1-out', 'Z', null], ['银行流水', 'F1-in', 'Z', null], ['银行流水', 'F9', 'Y', null]]]]), stagingDir: run.dir, resultPath: same }, { checkCancel() {} })).status, 'success');
  const third = (await exportMatching({ ...run, resultPath: same }, 'pending')).sheets[0];
  assert.deepEqual(tableOf(third.匹配明细).rows.map((row) => row.银行流水BizId), ['F2', 'F1-out', 'F1-in', 'F4-out']);
  assert.deepEqual(tableOf(third.银行流水不平).rows.map((row) => only(row, ['BizId', '原因'])), [['F9', '人工调整后只剩一种数据']]);
});

test('匹配明细同一渠道里认不出日期的排最前、再按相差天数从大到小，单独导出时也一样；认不出的写明', async () => {
  const amounts = [['P1', '12-10'], ['P2', '12-05'], ['P3', null], ['P4', '12-18']];
  const run = runMatching(dir, { orders: amounts.map(([biz], index) => order({ biz, no: `N-${biz}`, sell: ['USD', index + 1], buy: ['HKD', (index + 1) * 8], main: `M-${biz}`, bill: null })),
    flows: amounts.map(([biz, bill], index) => flow({ biz: `F-${biz}`, sell: ['USD', index + 1], link: gateway(`T-${biz}`, ['USD', index + 1], ['HKD', (index + 1) * 8]), bill, value: null, main: `M-${biz}` })), config: { general: { mainId: { source: 'order', field: 'BizId' } } } });
  for (const mode of ['pairs', 'pending']) {
    const { rows } = tableOf((await exportMatching(run, mode)).sheets[0].匹配明细);
    assert.deepEqual(rows.map((row) => only(row, ['平盘单BizId', '相差天数'])), [['P3', '日期认不出'], ['P4', 8], ['P2', -5], ['P1', 0]], mode);
    assert.equal(rows[0].日期明细, 'BillDate 认不出 对 交割日期 2026-12-10；ValueDate 认不出 对 账单日期 认不出');
  }
});

test('金额超过数值能表示的位数时照写文本，不丢位', async () => {
  const [long, plain] = ['12345678901234567.89', '100.1'];
  const run = runMatching(dir, { orders: [order({ biz: 'P1', sell: ['USD', long], buy: ['HKD', plain] })], flows: [flow({ biz: 'F1', sell: ['USD', long], link: gateway('T1', ['USD', long], ['HKD', plain]) })] });
  const [row] = tableOf((await exportMatching(run, 'pairs')).sheets[0].匹配明细).rows;
  assert.deepEqual(only(row, ['平盘单金额', '发生额', '含手续费金额']), [long, long, long]);
  const { rows } = tableOf((await exportMatching(run, 'gaps')).sheets[0].渠道汇总);
  assert.deepEqual(rows.map((item) => only(item, ['币种', '平盘单命中金额', '平盘单不平金额'])), [['USD', long, 0], ['HKD', 0, 100.1]]);
});

test('渠道汇总：金额无效的不算进合计，在说明里写有几笔；一格里全都无效的留空，不写 0', async () => {
  const bad = (biz) => order({ biz, 卖出金额: '待查' });
  const rowsOf = async (input) => tableOf((await exportMatching(runMatching(dir, input), 'gaps')).sheets[0].渠道汇总).rows.map((row) => only(row, ['边', '平盘单命中金额', '平盘单不平笔数', '平盘单不平金额', '银行流水不平行数', '银行流水不平发生额', '说明']));
  assert.deepEqual((await rowsOf({ orders: [bad('P1')], flows: [] }))[0], ['卖出', 0, 1, null, 0, 0, '平盘单：参与匹配 1；银行流水：没有；卖出 USD 的平盘单有 1 笔金额无效，没有算进金额']);
  // 发生额认不出的流水也判不出方向，另列一行。
  const flows = [flow({ biz: 'F1', sell: ['USD', null] }), flow({ biz: 'F2', sell: ['USD', 3] }), flow({ biz: 'F3', sell: ['USD', null] })];
  const [sell, , unknown] = await rowsOf({ orders: [bad('P1'), order({ biz: 'P2', sell: ['USD', 7] })], flows });
  const counts = '平盘单：参与匹配 2；银行流水：参与匹配 3；';
  assert.deepEqual([sell, unknown], [['卖出', 0, 2, 7, 1, 3, `${counts}卖出 USD 的平盘单有 1 笔金额无效，没有算进金额`], ['（方向认不出）', 0, 0, 0, 2, null, `${counts}（方向认不出） USD 的银行流水有 2 行金额无效，没有算进金额`]]);
});

test('行数超过上限时拆成几个文件，待确认表每个文件都带齐各工作表，合起来不多不少', async () => {
  const run = runMatching(dir, WORLD());
  const { rows, orderGaps, files, sheets } = await exportMatching(run, 'pending', { partRows: 2 });
  assert.deepEqual([rows, orderGaps, files.length, files.map((file) => path.basename(file).slice(-8))], [4, 3, 3, ['_01.xlsx', '_02.xlsx', '_03.xlsx']]);
  assert.ok(sheets.every((item) => Object.keys(item).length === 6 && item.调整匹配结果.length === 1));
  const bizIds = (name, column) => sheets.flatMap((item) => tableOf(item[name]).rows.map((row) => row[column]));
  assert.deepEqual([bizIds('匹配明细', '银行流水BizId'), bizIds('平盘单不平', 'BizId'), bizIds('单独列示', 'BizId'), bizIds('渠道汇总', '换汇渠道')], [['F2', 'F1-out', 'F1-in', 'F4-out'], ['P2', 'P3', 'P3'], ['P-same', 'F4-in', 'F-wait'], ['FX-A', 'FX-A', 'FX-A', 'FX-A', 'FX-B', 'FX-Z']]);
});

test('各栏都能分页取，接起来与整份相同；导出类型无效、依据的批次换了都不出文件', async () => {
  const run = await adjustMatching(runMatching(dir, WORLD()), [['平盘单', 'P3', 'N3', ''], ['银行流水', 'F9', 'N3', '']]);
  const opened = openMatch({ dbPath: run.resultPath, orderBatch: run.orderBatch, flowBatch: run.flowBatch });
  try {
    for (const key of ['pairs', 'order-gaps', 'flow-gaps', 'matching', 'repair', 'flows', 'channels']) {
      const section = SECTIONS[key](opened);
      const read = (limit, offset) => [...section.read(limit, offset)].map((row) => section.cellsOf(row).map(textOf));
      const whole = read(-1, 0);
      assert.equal(whole.length, section.total(), key);
      assert.deepEqual(Array.from({ length: whole.length }, (_unused, offset) => read(1, offset)[0]), whole, key);
      assert.ok(whole.every((row) => row.length === section.headers.length), key);
    }
  } finally {
    opened.db.close();
  }
  // 人工归组的 P3 只在卖出边留差额。
  assert.deepEqual(matchedRows(run).filter((row) => row.order === 'P3').map((row) => [row.side, row.hit]), [['sell', 'manual']]);
  await assert.rejects(exportMatching(run, 'nothing'), /导出类型无效/);
  await assert.rejects(exportMatching({ ...run, orderBatch: { ...run.orderBatch, batchNo: '2026-12v2' } }, 'matching'), /依据的批次已经换了/);
});
