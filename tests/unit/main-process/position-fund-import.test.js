'use strict';

// 平盘资金性质校验·七类输入表的导入（真实 xlsx → 数据文件）。渠道、单号、金额均为虚构。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const D = require('../../../src/backend/position-recon/fund-nature/definitions');
const { SEQ_FILE_STRIDE, openReadonly, readMeta } = require('../../../src/backend/position-recon/files');
const { FORMAT } = require('../../../src/backend/position-recon/fund-nature/files');
const { bankRow, transferRow, repairRow, mappingRow, inboundRow, outboundRow, payoutRow } = require('../../helpers/position-fund-nature');
const { writeSheets, resaveLikeExcel, writeTable, importTable } = require('../../helpers/position-fund-files');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-fund-import-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let serial = 0;
  return {
    file: (name) => path.join(dir, name),
    // 写出 xlsx 并导入，返回导入结果。
    async load(kind, rows, { headers, payload, name = `${kind}-${++serial}.xlsx` } = {}) {
      return importTable(path.join(dir, 'staging'), kind, await writeTable(path.join(dir, name), kind, rows, headers), payload);
    },
    staging: path.join(dir, 'staging')
  };
}
function query(filePath, sql, ...params) {
  const db = openReadonly(filePath);
  try { return db.prepare(sql).all(...params).map((row) => ({ ...row })); } finally { db.close(); }
}
const day = (text) => Date.parse(`${text}T00:00:00Z`) / 86400000;
const messages = (outcome) => (outcome.errors || []).map((item) => `${item.row ?? ''}|${item.message}`);

test('银行对账单：检索列、46 列原值、字典与各渠道各 FundType 的行数', async (t) => {
  const { load } = setup(t);
  const outcome = await load('bank', [
    bankRow({ biz: 'B1', type: 'FundTransfer-out', debit: 1000, fee: 5, recon: 'REF1' }),
    bankRow({ biz: 'B2', type: 'Inbound', credit: 7.5, currency: 'CNH', channel: 'UBS', region: 'LU', fx: 'FX-UBS', ChannelOrderNo: 'CO2', CustomerRef: 'CR2', ValueDate: '2026/12/3 09:30', 合并状态: '已合并' }),
    bankRow({ biz: 'B3', type: 'Inbound', credit: 10, debit: 10, channel: 'UBS', region: 'LU', BillDate: '下周', 合并状态: '未合并' })
  ]);
  assert.deepEqual([outcome.status, ...messages(outcome)], ['success']);
  assert.deepEqual([outcome.rowCount, outcome.channelCount], [3, 2]);
  const db = openReadonly(outcome.filePath);
  try {
    const meta = readMeta(db);
    assert.deepEqual([meta.format, meta.kind, JSON.parse(meta.files).length], [FORMAT, 'bank', 1]);
  } finally { db.close(); }
  const rows = query(outcome.filePath, `SELECT b.seq, c.name || '-' || c.region AS channel, t.name AS type, b.dir, b.cur, b.amt, b.amt_fee AS amtFee, b.recon_id AS recon, b.order_no AS orderNo,
    b.customer_ref AS customerRef, b.biz_id AS biz, b.fx FROM bank b JOIN bank_channels c ON c.id = b.ch JOIN bank_types t ON t.id = b.ft ORDER BY b.seq`);
  assert.deepEqual(rows, [
    { seq: 2, channel: 'HSBC-SG', type: 'FundTransfer-out', dir: 2, cur: 'USD', amt: '1000', amtFee: '1005', recon: 'REF1', orderNo: '', customerRef: '', biz: 'B1', fx: '' },
    { seq: 3, channel: 'UBS-LU', type: 'Inbound', dir: 1, cur: 'CNH', amt: '7.5', amtFee: null, recon: '', orderNo: 'CO2', customerRef: 'CR2', biz: 'B2', fx: 'FX-UBS' },
    // 借贷两列都有金额：方向判不出，也没有可比的发生额。
    { seq: 4, channel: 'UBS-LU', type: 'Inbound', dir: 3, cur: 'USD', amt: null, amtFee: null, recon: '', orderNo: '', customerRef: '', biz: 'B3', fx: '' }
  ]);
  assert.deepEqual(query(outcome.filePath, 'SELECT ch, ft, fx, n FROM bank_counts ORDER BY ch, ft, fx'), [{ ch: 1, ft: 1, fx: '', n: 1 }, { ch: 2, ft: 2, fx: '', n: 1 }, { ch: 2, ft: 2, fx: 'FX-UBS', n: 1 }]);
  // 日期存成日序号，认不出的为空；合并状态含「已合并」的记下来。
  assert.deepEqual(query(outcome.filePath, 'SELECT bill_date AS bill, value_date AS value, merged FROM bank ORDER BY seq').map((row) => [row.bill, row.value, row.merged]), [[day('2026-12-01'), null, 0], [day('2026-12-01'), day('2026-12-03'), 1], [null, null, 0]]);
  const [cells] = query(outcome.filePath, 'SELECT cells FROM bank_cells WHERE seq = 2').map((row) => JSON.parse(row.cells));
  assert.deepEqual([cells.length, cells[D.B.debit].v, cells[D.B.debit].t, cells[D.B.bizId]], [46, 1000, '1000', 'B1']);
});

test('银行对账单：BizId 为空或重复、没有数据行都不导入，重复的指出最靠前的那一行', async (t) => {
  const { load, file, staging } = setup(t);
  assert.deepEqual(messages(await load('bank', [])), ['|文件没有数据行']);
  assert.deepEqual(messages(await load('bank', [bankRow({ biz: 'X' }), bankRow({ biz: '' }), bankRow({ biz: 'X' })])), ['3|BizId 不能为空', '4|BizId「X」与第 2 行重复']);
  const paths = [await writeTable(file('流水_1.xlsx'), 'bank', [bankRow({ biz: 'A' })]), await writeTable(file('流水_2.xlsx'), 'bank', [bankRow({ biz: 'A', credit: 1 })])];
  const crossed = await importTable(staging, 'bank', paths);
  assert.deepEqual(crossed.errors, [{ row: 2, file: '流水_2.xlsx', message: 'BizId「A」与「流水_1.xlsx」第 2 行重复' }]);
});

test('银行对账单：认模板文件当前版本的列序；少了要用到的列时说明是哪一列、不导入', async (t) => {
  const { load } = setup(t);
  const headers = [...D.BANK_HEADERS];
  // 两列对调、末尾加一列。
  [headers[0], headers[1]] = [headers[1], headers[0]];
  headers.push('新增列');
  const row = bankRow({ biz: 'B1', type: 'Inbound', credit: 8 });
  const shuffled = [row[1], row[0], ...row.slice(2), '多出来的'];
  const outcome = await load('bank', [shuffled], { headers, payload: { bankHeaders: headers } });
  assert.deepEqual([outcome.status, ...messages(outcome)], ['success']);
  assert.deepEqual(JSON.parse(query(outcome.filePath, 'SELECT cells FROM bank_cells')[0].cells).map((cell) => cell && (cell.t ?? cell)), row.map((cell) => cell && (cell.t ?? cell)), '按内置列序存放');
  // 多出来的列不存，也一样校验：含公式、错误值的说明是哪一列。
  for (const [value, message] of [[{ formula: 'A1', result: 'x' }, '2|新增列含公式，请提供原始值'], [{ error: '#N/A' }, '2|新增列含 Excel 错误值']]) {
    assert.deepEqual(messages(await load('bank', [[...shuffled.slice(0, -1), { v: value }]], { headers, payload: { bankHeaders: headers } })), [message]);
  }
  // 内置 46 列仍然接受。
  assert.equal((await load('bank', [bankRow({ biz: 'B2' })], { payload: { bankHeaders: headers } })).status, 'success');
  const missing = D.BANK_HEADERS.filter((header) => header !== 'fxChannel');
  const rejected = await load('bank', [bankRow({ biz: 'B3' }).slice(0, -1)], { headers: missing, payload: { bankHeaders: missing } });
  assert.match(messages(rejected)[0], /当前版本，但它没有「fxChannel」列/);
  // 没有启用用户版本时，别的列序一律不认。
  assert.match(messages(await load('bank', [shuffled], { headers }))[0], /表头须与「银行对账单」模板的 46 列完全一致/);
});

test('买入方对账单：分次补导合并，内容相同的跳过、同 BizId 内容不同的整次不导入', async (t) => {
  const { load } = setup(t);
  const first = await load('buyer', [bankRow({ biz: 'Y1', credit: 5, channel: 'UBS', region: 'LU' })]);
  assert.deepEqual([first.status, first.rowCount, first.added, first.skipped], ['success', 1, 1, 0]);
  // 数值 5 与文本 5.00 是同一个值（查重口径），算同一笔。
  const again = [bankRow({ biz: 'Y1', credit: 5, channel: 'UBS', region: 'LU', 'Credit Amount': '5.00' }), bankRow({ biz: 'Y2', credit: 6, channel: 'DB', region: 'US' })];
  const second = await load('buyer', again, { payload: { existing: first.filePath, slots: 1 } });
  assert.deepEqual([second.status, second.rowCount, second.added, second.skipped, second.channelCount], ['success', 2, 1, 1, 2]);
  assert.deepEqual(query(second.filePath, 'SELECT seq, biz_id AS biz FROM bank ORDER BY seq'), [{ seq: 2, biz: 'Y1' }, { seq: SEQ_FILE_STRIDE + 3, biz: 'Y2' }]);
  assert.deepEqual(query(second.filePath, 'SELECT SUM(n) AS n FROM bank_counts'), [{ n: 2 }]);
  assert.deepEqual(query(first.filePath, 'SELECT COUNT(*) AS n FROM bank'), [{ n: 1 }], '合并在副本上做，原来的文件不动');
  const clash = await load('buyer', [bankRow({ biz: 'Y2', credit: 7, channel: 'DB', region: 'US' })], { payload: { existing: second.filePath, slots: 2 } });
  assert.deepEqual(messages(clash), ['2|BizId「Y2」与之前导入的同一笔流水内容不同（Credit Amount）']);
  const nothing = await load('buyer', [bankRow({ biz: 'Y2', credit: 6, channel: 'DB', region: 'US' })], { payload: { existing: second.filePath, slots: 2 } });
  assert.deepEqual(messages(nothing), ['|这 1 行流水之前都已经导入过，没有新的']);
});

test('Excel 另存过的对账单：金额仍按数值存，买入方再补导同一份时认得是同一笔', async (t) => {
  const { file, staging } = setup(t);
  const amounts = [8.2, 1234.57, 0.1, 7, 0.1 + 0.7];
  const rows = amounts.map((credit, index) => bankRow({ biz: `Y${index}`, credit, fee: 0.3, 'Credit Amount': { v: credit, f: '#,##0.00', t: String(credit) } }));
  const original = await writeTable(file('原件.xlsx'), 'buyer', rows);
  const resaved = await resaveLikeExcel(await writeTable(file('另存.xlsx'), 'buyer', [...rows, bankRow({ biz: 'NEW', credit: 5.55 })]));
  const cellsOf = (outcome) => query(outcome.filePath, 'SELECT cells FROM bank_cells ORDER BY seq').map((row) => JSON.parse(row.cells)[D.B.credit]);
  const direct = await importTable(staging, 'bank', resaved);
  assert.deepEqual(cellsOf(direct).slice(0, 5), amounts.map((credit) => ({ v: credit, f: '#,##0.00', t: String(credit) })), '不会变成带尾差的文本');
  for (const [first, second, added] of [[original, resaved, 1], [resaved, original, 0]]) {
    const before = await importTable(staging, 'buyer', first);
    const again = await importTable(staging, 'buyer', second, { existing: before.filePath, slots: 1 });
    if (added) assert.deepEqual([again.status, again.added, again.skipped], ['success', 1, 5]);
    else assert.deepEqual(messages(again), ['|这 5 行流水之前都已经导入过，没有新的']);
  }
});

test('买入方对账单：与之前导入的有几处不同就一次列全，另有不合格的行时也一样，并给出要更正的行数', async (t) => {
  const { load } = setup(t);
  const first = await load('buyer', ['A', 'B', 'C'].map((biz) => bankRow({ biz, credit: 5 })));
  const rows = [bankRow({ biz: 'A', credit: 6 }), bankRow({ biz: '', credit: 1 }), bankRow({ biz: 'B', credit: 5, recon: 'X' }), bankRow({ biz: 'C', credit: 5 }), bankRow({ biz: 'N', credit: 1 }), bankRow({ biz: 'N', credit: 2 })];
  const clash = await load('buyer', rows, { payload: { existing: first.filePath, slots: 1 } });
  assert.deepEqual(messages(clash), ['2|BizId「A」与之前导入的同一笔流水内容不同（Credit Amount）', '3|BizId 不能为空',
    '4|BizId「B」与之前导入的同一笔流水内容不同（ReconciliationId）', '7|BizId「N」与第 6 行的同一笔流水内容不同（Credit Amount）']);
  assert.deepEqual([clash.status, clash.changedRows], ['rejected', 2], '同一次导入里自己重复的不算');
  assert.equal(Object.hasOwn(await load('buyer', [bankRow({ biz: '' })]), 'changedRows'), false);
});

test('买入方对账单：同一次选的几个文件之间也按 BizId 合并', async (t) => {
  const { file, staging } = setup(t);
  const make = async (name, credit) => writeTable(file(name), 'buyer', [bankRow({ biz: 'Y1', credit }), bankRow({ biz: `Y-${name}`, credit: 1 })]);
  const merged = await importTable(staging, 'buyer', [await make('a.xlsx', 5), await make('b.xlsx', 5)]);
  assert.deepEqual([merged.status, merged.rowCount, merged.added, merged.skipped], ['success', 3, 3, 1]);
  const clash = await importTable(staging, 'buyer', [await make('c.xlsx', 5), await make('d.xlsx', 6)]);
  assert.deepEqual(clash.errors, [{ row: 2, file: 'd.xlsx', message: 'BizId「Y1」与「c.xlsx」第 2 行的同一笔流水内容不同（Credit Amount）' }]);
});

test('网关原始调拨订单：每行一条，除三列外都相同的摘要相同；订单号不能为空；可以只有表头', async (t) => {
  const { load } = setup(t);
  const outcome = await load('transfer', [transferRow({ no: 'T1' }), transferRow({ no: 'T1', 账单文件ID: 'F2', 清结算系统创建时间: '2026-12-02' }), transferRow({ no: 'T1', out: ['USD', 1001] })]);
  assert.deepEqual([outcome.status, ...messages(outcome)], ['success']);
  const contents = query(outcome.filePath, 'SELECT order_no AS no, content FROM transfers ORDER BY seq');
  assert.deepEqual([contents[0].content === contents[1].content, contents[0].content === contents[2].content, contents.map((row) => row.no)], [true, false, ['T1', 'T1', 'T1']]);
  assert.deepEqual(messages(await load('transfer', [transferRow({ no: '' })])), ['2|订单号不能为空']);
  assert.deepEqual([(await load('transfer', [])).status, (await load('inbound', [])).status, (await load('outbound', [])).status, (await load('payout', [])).status], ['success', 'success', 'success', 'success']);
});

test('网关入账、出账、中台出金：按单号聚簇存判定用的列，单号为空的只计数', async (t) => {
  const { load } = setup(t);
  const inbound = await load('inbound', [inboundRow({ recon: 'R2', origin: 'EUR', amount: 500, originAmount: '460.50' }), inboundRow({ recon: '' }), inboundRow({ recon: 'R1' })]);
  assert.deepEqual([inbound.status, inbound.withoutNo, inbound.noField], ['success', 1, 'reconId']);
  assert.deepEqual(query(inbound.filePath, 'SELECT no, seq, fields FROM order_rows'), [
    { no: 'R1', seq: 4, fields: '["IN-R1","Inbound-VA","NET001","USD","USD","",""]' }, { no: 'R2', seq: 2, fields: '["IN-R2","Inbound-VA","NET001","USD","EUR","500","460.5"]' }]);
  const outbound = await load('outbound', [outboundRow({ recon: 'R3', origin: 'EUR', originAmount: 0, diff: 1.5, amount: -20, debitAmount: 21 })]);
  assert.deepEqual(query(outbound.filePath, 'SELECT fields FROM order_rows'), [{ fields: '["OUT-R3","Outbound","NET001","USD","EUR","zero","","","nonzero","20","","21"]' }]);
  const payout = await load('payout', [payoutRow({ recon: 'R4', target: 'EUR', sourceAmount: 10, targetAmount: 9 })]);
  assert.deepEqual(query(payout.filePath, 'SELECT fields FROM order_rows'), [{ fields: '["PAY-R4","付款成功","USD","EUR","10","9"]' }]);
});

test('换汇渠道映射配置：只留清结算渠道映射 + 启用的行，缺渠道名或换汇渠道的跳过并计数，同一渠道两个换汇渠道的计为冲突', async (t) => {
  const { load } = setup(t);
  const outcome = await load('mapping', [mappingRow({ bank: 'HSBC', region: 'SG', fx: 'FX-HSBC' }), mappingRow({ bank: 'HSBC', region: 'SG', fx: 'FX-HSBC' }),
    mappingRow({ bank: 'hsbc', region: 'sg', fx: 'FX-OTHER' }), mappingRow({ bank: 'UBS', region: 'LU', fx: 'FX-UBS', status: '停用' }),
    mappingRow({ bank: 'DB', region: 'US', fx: 'FX-DB', type: '业务侧渠道映射' }), mappingRow({ bank: '', region: 'US', fx: 'FX-DB' }), mappingRow({ bank: 'DB', region: 'US', fx: '' })]);
  assert.deepEqual([outcome.status, ...messages(outcome)], ['success']);
  assert.equal(outcome.fileName, undefined, '很小，不另存数据文件');
  assert.deepEqual(outcome.data.rows, [{ bank: 'HSBC', region: 'SG', fxChannel: 'FX-HSBC' }, { bank: 'hsbc', region: 'sg', fxChannel: 'FX-OTHER' }]);
  assert.deepEqual([outcome.rowCount, outcome.channelCount, outcome.ignored, outcome.conflicts], [7, 1, 2, 1]);
  assert.match(messages(await load('mapping', [mappingRow({ bank: 'UBS', region: 'LU', fx: 'FX-UBS', status: '停用' })]))[0], /没有可用的行/);
});

test('新表与原有三张表同样的底线：表头不一致、公式、其余工作表有内容都不导入', async (t) => {
  const { load, file, staging } = setup(t);
  const headers = [...D.PAYOUT_HEADERS];
  headers[4] = '状态';
  assert.match(messages(await load('payout', [payoutRow({ recon: 'R' })], { headers }))[0], /表头须与「中台出金全量信息表」模板的 32 列完全一致：第 5 列应为「付款状态」，实际为「状态」/);
  const row = inboundRow({ recon: 'R1' });
  row[D.IN.currency] = { formula: 'A1', v: { formula: 'A1', result: 'USD' } };
  assert.match(messages(await load('inbound', [row]))[0], /currency含公式/);
  const extra = await writeSheets(file('两张.xlsx'), [['Sheet1', D.TRANSFER_HEADERS, [transferRow({ no: 'T1' })]], ['其他', ['备注'], [['内容']]]]);
  assert.match(messages(await importTable(staging, 'transfer', extra))[0], /只读取第一个工作表/);
});

test('账单修复表两个功能共用一份，数据文件里能取到调拨用的列', async (t) => {
  const { load } = setup(t);
  const outcome = await load('repair', [repairRow({ no: 'T1', side: 'out', ref: 'REF1' })]);
  assert.deepEqual([outcome.status, ...messages(outcome)], ['success']);
  const cells = JSON.parse(query(outcome.filePath, 'SELECT cells FROM rows')[0].cells);
  assert.deepEqual([cells[D.R.orderNo], cells[D.R.source], cells[D.R.reference], cells[D.R.amount].t], ['T1', 'gateway_fundTransfer-out', 'REF1', '1000']);
});
