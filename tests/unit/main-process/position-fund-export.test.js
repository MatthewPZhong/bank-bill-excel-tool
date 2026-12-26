'use strict';

// 平盘资金性质校验·导出（待确认表、校验结果、未处理清单、调拨平盘对账单）。渠道、单号、金额均为虚构。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const D = require('../../../src/backend/position-recon/fund-nature/definitions');
const { encodeExcelStXstring } = require('../../../src/backend/xlsx/excel-text');
const { openRichWorkbook } = require('../../../src/backend/xlsx/rich-workbook');
const { CHANNELS, UBS, fxTransfer, num, bankRow, transferRow, repairRow, inboundRow } = require('../../helpers/position-fund-nature');
const { importTable, runTables, writeSheets, resaveLikeExcel, writeTable, writeAdjustments, adjustRun, confirmRun, exportRun, readSheets, valuesOf } = require('../../helpers/position-fund-files');

const T1 = fxTransfer();
const LEAD = D.DETAIL_LEAD_HEADERS.length;
const [TYPE, FX] = [D.B.fundType, D.B.fxChannel];
// OUT：各种写法的格子都有，核对导出时不改写。
const OUT = bankRow({ biz: 'OUT', type: 'FundTransfer-out', debit: 1000, recon: 'RO', BillDate: { v: 46357, f: 'yyyy-mm-dd', t: '2026-12-01' }, 'Extra Fee': { v: 0, f: '#,##0.00', t: '0' }, 'Payee CardNo': '000123',
  'Payment Detail': '首行\n次行 <a&b>', 'Recon Amount': { v: -1234.5, f: '#,##0.00;[Red]-#,##0.00', t: '-1234.5' }, 'Remark-BU': '=1+1', 'Account Reference': '12345678901234567890' });
const BANK = [
  bankRow({ biz: 'BACK', type: 'Inbound&FX', credit: 5, recon: 'I2', fx: 'FX-HSBC' }), OUT, bankRow({ biz: 'IN', type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon: 'RI', ...UBS }),
  bankRow({ biz: 'MISS', type: 'Inbound', credit: 5, recon: 'I9' }), bankRow({ biz: 'NOFX', type: 'Fundtransfer-in&FX', credit: 9, recon: 'R9' }),
  bankRow({ biz: 'DIFF', type: 'Inbound&FX', credit: 5, recon: 'I1', fx: 'FX-OLD' }), bankRow({ biz: 'WAIT', type: 'FundTransfer-in', credit: 70, currency: 'EUR', recon: 'RI2' }),
  bankRow({ biz: 'OUT3', type: 'FundTransfer-out', debit: 5, recon: 'RO3' })
];
// T2 由 UBS-LU 付、HSBC-SG 收：我是买入方。T3 我是发起方，收款渠道 JPM-US 一行都没有。
const TABLES = { ...CHANNELS, bank: BANK, inbound: [inboundRow({ recon: 'I1', origin: 'EUR' }), inboundRow({ recon: 'I2' })], skipMissingBuyers: true,
  transfer: [...T1.transfer, transferRow({ no: 'T2', pay: 'UBS-LU', recv: 'HSBC-SG', out: ['USD', 80], into: ['EUR', 70] }), transferRow({ no: 'T3', recv: 'JPM-US', main: 'M3', out: ['USD', 5], into: ['EUR', 4.5] })],
  repair: [...T1.repair, repairRow({ no: 'T2', side: 'out', ref: 'RO2', amount: 80 }), repairRow({ no: 'T2', side: 'in', ref: 'RI2', currency: 'EUR', amount: 70 }),
    repairRow({ no: 'T3', side: 'out', ref: 'RO3', amount: 5 }), repairRow({ no: 'T3', side: 'in', ref: 'RI3', currency: 'EUR', amount: 4.5 })] };
async function setup(t, tables = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-fund-export-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = await runTables(dir, { ...TABLES, ...tables });
  assert.equal(run.outcome.status, 'success');
  return { dir, run, file: (name) => path.join(dir, name) };
}
const bizOf = (rows, offset) => rows.slice(1).map((row) => row[offset + D.B.bizId].value);
// 46 列与原表逐格比：文本照原文字，数值连同数字格式（原来是常规格式的整数写成 0，免得长数字显示成科学计数）；changed 里的列另外核对。
function assertSame(cells, original, changed = {}) {
  cells.forEach((cell, index) => {
    const header = D.BANK_HEADERS[index];
    const stored = original[index];
    if (Object.hasOwn(changed, header)) { assert.deepEqual([cell.value, cell.yellow], [changed[header] || null, true], header); return; }
    assert.equal(cell.yellow, false, header);
    if (stored && typeof stored === 'object') {
      assert.deepEqual([cell.value instanceof Date ? cell.value.toISOString().slice(0, 10) : cell.value, cell.numFmt], [cell.value instanceof Date ? stored.t : stored.v,
        stored.f || (Number.isInteger(stored.v) ? '0' : null)], header);
    } else assert.equal(cell.value, stored || null, header);
  });
}

test('待确认表：八张工作表，明细只取自动判定的结果，46 列除改动的两格外逐格照原表', async (t) => {
  const { run, file } = await setup(t);
  assert.deepEqual(run.rows.map((row) => [row.biz_id, row.outcome]), [['BACK', 'changed'], ['OUT', 'changed'], ['IN', 'changed'], ['MISS', 'missed'], ['NOFX', 'pending'], ['DIFF', 'pending'], ['WAIT', 'initiator'], ['OUT3', 'changed']]);
  const { rows, sheets: [sheets], files } = await exportRun(run, 'pending');
  assert.deepEqual([rows, files.length, Object.keys(sheets)], [8, 1, ['待确认', '改动明细', '未命中', '由发起方回填', '缺买入方流水', '调拨平盘对账单', '渠道映射', '调整资金性质']]);
  for (const name of ['待确认', '改动明细', '未命中', '由发起方回填']) assert.deepEqual(valuesOf(sheets[name])[0], [...D.DETAIL_HEADERS], name);
  assert.deepEqual([bizOf(sheets.待确认, LEAD), bizOf(sheets.改动明细, LEAD), bizOf(sheets.未命中, LEAD), bizOf(sheets.由发起方回填, LEAD)], [['NOFX', 'DIFF'], ['BACK', 'OUT', 'IN', 'OUT3'], ['MISS'], ['WAIT']]);

  const [, back, out, into] = sheets.改动明细;
  assert.deepEqual(back.slice(0, LEAD).map((cell) => cell.value), [null, 'FundType:<Inbound&FX>→<Inbound>; fxChannel:<FX-HSBC>→<>', back[2].value, null, null]);
  assert.match(back[2].value, /IN-I2/);
  assertSame(back.slice(LEAD), BANK[0], { FundType: 'Inbound', fxChannel: '' });
  assert.equal(out[1].value, 'FundType:<FundTransfer-out>→<Fundtransfer-out&FX>; fxChannel:<>→<FX-HSBC>');
  assertSame(out.slice(LEAD), OUT, { FundType: 'Fundtransfer-out&FX', fxChannel: 'FX-HSBC' });
  assert.match(into[2].value, /^不在我的渠道里，由我作为发起方回填。.*T1/);
  const [, nofx, diff] = sheets.待确认;
  assert.deepEqual([nofx[1].value, nofx[3].value, nofx[4].value], ['没找到调拨单，不知道发起方', 'Fundtransfer-in&FX', null]);
  assert.deepEqual([diff[1].value, diff[3].value, diff[4].value], ['已有的换汇渠道与应填的不同', 'Inbound&FX', 'FX-HSBC']);
  assertSame(diff.slice(LEAD), BANK[5]);
  const wait = sheets.由发起方回填[1];
  assert.deepEqual([wait[1].value, wait[3].value, wait[4].value], [null, 'Fundtransfer-in&FX', 'FX-UBS']);
  assertSame(wait.slice(LEAD), BANK[6]);

  assert.deepEqual(valuesOf(sheets.缺买入方流水), [[...D.MISSING_HEADERS], ['JPM-US', '对账单里没有这个渠道', 'T3', 'EUR', 4.5, 'RI3', 'M3', 'HSBC-SG', sheets.缺买入方流水[1][8].value]]);
  assert.deepEqual(valuesOf(sheets.调拨平盘对账单)[0], [...D.TRANSFER_HEADERS, ...D.TRANSFER_EXTRA_HEADERS]);
  assert.deepEqual(valuesOf(sheets.调拨平盘对账单).slice(1).map((row) => row.slice(21, 25)), [['RO', 'RI', 'HSBC-SG', 'UBS-LU'], ['RO2', 'RI2', 'UBS-LU', 'HSBC-SG'], ['RO3', 'RI3', 'HSBC-SG', 'JPM-US']]);
  assert.deepEqual(valuesOf(sheets.渠道映射).slice(1), [['HSBC-SG', 'FX-HSBC', '我的分工', 7, null], ['SCB-GB', 'FX-SCB', '我的分工', 0, '银行对账单里没有这个渠道的流水'], ['UBS-LU', 'FX-UBS', '其他分工', 1, null]]);

  // 「调整资金性质」只有表头，后面一格是运行标识；把要改的行整行贴过去就能导回。
  const adjust = sheets.调整资金性质;
  const { value: runId } = run.query("SELECT value FROM meta WHERE key = 'runId'")[0];
  assert.deepEqual(valuesOf(adjust), [[...D.DETAIL_HEADERS, `运行标识：${runId}`]]);
  const pasted = out.map((cell) => cell.value);
  pasted[LEAD + FX] = 'FX-SCB';
  const back2 = await adjustRun(run, await writeSheets(file('filled.xlsx'), [['调整资金性质', valuesOf(adjust)[0], [pasted]]]));
  assert.deepEqual([back2.outcome.status, back2.outcome.summary], ['success', { rows: 1, changed: 1, kept: 0, initiator: 0, source: 'same' }]);
  // 调整以后再导出待确认表，内容不变（始终是自动判定的结果，不预填调整）。
  const again = await exportRun(back2, 'pending');
  assert.deepEqual(valuesOf(again.sheets[0].改动明细), valuesOf(sheets.改动明细));
  assert.equal(again.sheets[0].调整资金性质.length, 1);
});

test('由我作为发起方回填的行，说明写它从哪来：本次对账单里别人的渠道，或补导的对账单（可能就在我的渠道里）', async (t) => {
  const near = (biz, place) => bankRow({ biz, type: 'FundTransfer-in', credit: 7790, currency: 'HKD', recon: `RI-${biz}`, ...place });
  const nos = ['MAIN', 'BUYER', 'MINE'];
  const { run } = await setup(t, { inbound: null, transfer: nos.map((no) => transferRow({ no, ...(no === 'MINE' ? { recv: 'SCB-GB' } : {}) })), repair: nos.flatMap((no) => [repairRow({ no, side: 'out', ref: `RO-${no}` }), repairRow({ no, side: 'in', ref: `RI-${no}` })]),
    bank: [...nos.map((no) => bankRow({ biz: `OUT-${no}`, type: 'FundTransfer-out', debit: 1000, recon: `RO-${no}` })), near('MAIN', UBS)], buyer: [near('BUYER', UBS), near('MINE', { channel: 'SCB', region: 'GB' })] });
  const { sheets: [sheets] } = await exportRun(run, 'pending');
  const bases = Object.fromEntries(sheets.待确认.slice(1).map((row) => [row[LEAD + D.B.bizId].value, row[2].value.split('。')[0]]));
  assert.deepEqual(bases, { MAIN: '不在我的渠道里，由我作为发起方回填', BUYER: '在补导的买入方对账单里，由我作为发起方回填', MINE: '在补导的买入方对账单里，由我作为发起方回填' });
});

test('「调整资金性质」的处理方式、BizId、FundType、fxChannel 几列预设为文本：空白格里手工填的单号不会变成数字', async (t) => {
  const { run } = await setup(t);
  const { targetPath } = await exportRun(run, 'pending');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(targetPath);
  const sheet = workbook.getWorksheet('调整资金性质');
  for (const column of [1, LEAD + D.B.bizId + 1, LEAD + TYPE + 1, LEAD + FX + 1]) assert.equal(sheet.getColumn(column).numFmt, '@');
});

test('结果只含最后有改动的行，前两列说明改了什么、依据是什么；没处理的在未处理清单里', async (t) => {
  const { run, file } = await setup(t);
  const adjusted = await adjustRun(run, await writeAdjustments(file('adjust.xlsx'), [{ biz: 'MISS', type: 'Inbound&FX', fx: 'FX-SCB' }, { action: '保持原值', biz: 'BACK' }, { action: '由发起方回填', biz: 'NOFX' }]));
  assert.equal(adjusted.outcome.status, 'success', JSON.stringify(adjusted.outcome.errors));
  const batch = await confirmRun(adjusted);
  // 批次不再依赖输入文件。
  fs.rmSync(run.files.bank);
  const result = await exportRun(batch, 'result');
  const [{ 渠道对账单: rows }] = result.sheets;
  assert.deepEqual([result.rows, Object.keys(result.sheets[0]), valuesOf(rows)[0]], [4, ['渠道对账单'], ['命中明细', '判定依据', ...D.BANK_HEADERS]]);
  assert.deepEqual(bizOf(rows, 2), ['OUT', 'IN', 'MISS', 'OUT3']);
  assertSame(rows[1].slice(2), OUT, { FundType: 'Fundtransfer-out&FX', fxChannel: 'FX-HSBC' });
  assert.deepEqual([rows[3][0].value, rows[3][1].value.slice(0, 13)], ['FundType:<Inbound>→<Inbound&FX>; fxChannel:<>→<FX-SCB>', '人工调整。原判定：未命中。']);
  assertSame(rows[3].slice(2), BANK[3], { FundType: 'Inbound&FX', fxChannel: 'FX-SCB' });

  const unresolved = await exportRun(batch, 'unresolved');
  assert.deepEqual([unresolved.rows, Object.keys(unresolved.sheets[0]), bizOf(unresolved.sheets[0].未处理清单, LEAD)], [1, ['未处理清单', '缺买入方流水'], ['DIFF']]);
  assertSame(unresolved.sheets[0].未处理清单[1].slice(LEAD), BANK[5]);
  const transfers = await exportRun(batch, 'transfers');
  assert.deepEqual([transfers.rows, Object.keys(transfers.sheets[0]), transfers.sheets[0].调拨平盘对账单.length], [3, ['调拨平盘对账单'], 4]);
  await assert.rejects(exportRun(batch, 'nothing'), /导出类型无效/);
});

test('Excel 另存过的对账单：导出的金额仍是数值，带原来的数字格式；超过 15 位的长编号仍是文本，一位不差', async (t) => {
  const { run, dir, file } = await setup(t, { transfer: [], repair: [], bank: [bankRow({ biz: 'BUY', type: 'FX-buy', credit: 1 })] });
  const amount = (value) => ({ v: value, f: '#,##0.00', t: String(value) });
  const values = { 'Credit Amount': amount(1234.57), 'Extra Fee': amount(0.1), 'Recon Amount': { v: 8.2, f: null, t: '8.2' }, 'Account Reference': '2026122400000000001' };
  const filePath = await resaveLikeExcel(await writeTable(file('另存.xlsx'), 'bank', [bankRow({ biz: 'BUY', type: 'FX-buy', ...values })]));
  const imported = await importTable(path.join(dir, 'resaved'), 'bank', filePath);
  const { sheets: [{ 渠道对账单: rows }] } = await exportRun({ ...run, context: { ...run.context, bankPath: imported.filePath } }, 'result');
  const cellOf = (header) => { const { value, numFmt } = rows[1][2 + D.BANK_HEADERS.indexOf(header)]; return [value, numFmt]; };
  assert.deepEqual([cellOf('Credit Amount'), cellOf('Extra Fee'), cellOf('Recon Amount')[0], cellOf('Account Reference')[0]], [[1234.57, '#,##0.00'], [0.1, '#,##0.00'], 8.2, '2026122400000000001']);
});

test('命中明细与说明只按写盘要求编码一次；取值里的特殊写法读回来不变', async (t) => {
  const mapping = [{ bank: 'HSBC', region: 'SG', fxChannel: 'FX_x0041_<&>' }];
  const { run } = await setup(t, { mapping, assigned: ['FX_x0041_<&>'], mine: ['FX_x0041_<&>'], transfer: [], repair: [], bank: [bankRow({ biz: encodeExcelStXstring('BUY_x0042_'), type: 'FX-buy', credit: 5 })], inbound: null });
  // 用本工具自己的读取库读回：Excel 会把 _xHHHH_ 当转义，写出时转义过一次，读回来就是原文。
  const result = await exportRun(run, 'result');
  const workbook = await openRichWorkbook(result.targetPath, {});
  const read = [];
  try { await workbook.scanSheet(0, (row) => { read.push(row.cells.filter((cell) => cell.cellType === 'text').map((cell) => [cell.columnIndex, cell.decodedSemanticValue])); }); } finally { await workbook.close(); }
  const cells = Object.fromEntries(read[1]);
  assert.equal(cells[0], 'fxChannel:<>→“FX_x0041_<&>”');
  assert.deepEqual([cells[2 + D.B.bizId], cells[2 + FX]], ['BUY_x0042_', 'FX_x0041_<&>']);
});

test('行数超过一个文件的上限时拆成几个，各工作表接着写，不重不漏', async (t) => {
  const bank = [...Array.from({ length: 5 }, (_value, index) => bankRow({ biz: `M${index}`, type: 'Inbound', credit: 5, recon: `N${index}` })), ...Array.from({ length: 3 }, (_value, index) => bankRow({ biz: `F${index}`, type: 'FX-buy', credit: num(1).v })),
    bankRow({ biz: 'P0', type: 'Fundtransfer-in&FX', credit: 9, recon: 'R9' })];
  const { run } = await setup(t, { bank, transfer: [], repair: [], inbound: [] });
  const { files, sheets, rows } = await exportRun(run, 'pending', { partRows: 2 });
  assert.deepEqual([files.length, rows, files.map((item) => path.basename(item).slice(-8))], [3, 9, ['_01.xlsx', '_02.xlsx', '_03.xlsx']]);
  assert.deepEqual(sheets.map((item) => bizOf(item.未命中, LEAD)), [['M0', 'M1'], ['M2', 'M3'], ['M4']]);
  assert.deepEqual(sheets.map((item) => bizOf(item.改动明细, LEAD)), [['F0', 'F1'], ['F2'], []]);
  assert.deepEqual(sheets.map((item) => bizOf(item.待确认, LEAD)), [['P0'], [], []]);
  assert.deepEqual(sheets.map((item) => item.渠道映射.length), [3, 2, 1]);
  assert.deepEqual(Object.keys(await readSheets(files[2])).length, 8);
});
