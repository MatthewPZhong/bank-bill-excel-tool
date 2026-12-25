'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const BASE = '../../../../src/backend/position-recon/fund-nature';
const { B } = require(`${BASE}/definitions`);
const { DIRECTION, classifyType, transferDirection } = require(`${BASE}/fund-types`);
const { bankColumns, currencyKey } = require(`${BASE}/values`);
const { buildChannelIndex, channelLabel, OWNER } = require(`${BASE}/channels`);
const T = require(`${BASE}/transfers`);
const { textOf } = require('../../../../src/backend/position-recon/cells');
const { identityKey } = require('../../../../src/backend/database/statement-account-source');
const { bankRow, transferRow, repairRow } = require('../../../helpers/position-fund-nature');

// 分工：我负责 FX-HSBC、FX-SCB；FX-UBS 是别人的；FX-DB 不在分工表里；BNP-AU 对应两个换汇渠道；JPM-US 没有映射。
const CHANNELS = buildChannelIndex({ mine: ['FX-HSBC', 'FX-SCB'], assigned: ['FX-HSBC', 'FX-SCB', 'FX-UBS'], mapping: [
  { bank: 'HSBC', region: 'SG', fxChannel: 'FX-HSBC' }, { bank: 'SCB', region: 'GB', fxChannel: 'FX-SCB' }, { bank: 'UBS', region: 'LU', fxChannel: 'FX-UBS' },
  { bank: 'DB', region: 'US', fxChannel: 'FX-DB' }, { bank: 'BNP', region: 'AU', fxChannel: 'FX-HSBC' }, { bank: 'BNP', region: 'AU', fxChannel: 'FX-UBS' }] });

// 按运行时的做法把几张表凑到一起找流水。skip：设为不校验的 BizId。返回 { of(bizId) → 结论, missing, claims, orders, counted }。
function match({ transfers, repairs = [], bank = [], buyers = [], prior = {}, absent = {}, skip = [] }) {
  const grouped = new Map();
  for (const cells of transfers) { const row = T.transferColumns(cells); if (!grouped.has(row.orderNo)) grouped.set(row.orderNo, []); const list = grouped.get(row.orderNo); if (!list.some((item) => item.content === row.content)) list.push(row); }
  const repairRows = repairs.map(T.repairColumns).filter(Boolean);
  const orders = [...grouped].map(([orderNo, variants], id) => T.buildOrder({ id, variants, repairs: repairRows.filter((item) => item.orderNo === orderNo) }));
  const present = new Set();
  const flows = [[0, bank], [1, buyers]].flatMap(([src, rows]) => rows.map((cells, index) => {
    const columns = bankColumns(cells);
    const channelKey = identityKey(columns.channel, columns.region);
    present.add(channelKey);
    return { src, seq: index + 2, bizId: columns.bizId, reconId: columns.reconId, direction: columns.direction, currency: columns.currency, currencyText: String(cells[8] ?? ''), amount: columns.amount,
      amountWithFee: columns.amountWithFee, channelKey, channelLabel: channelLabel(columns.channel, columns.region), typeDirection: transferDirection(classifyType(textOf(cells[B.fundType])).family),
      skip: skip.includes(columns.bizId), prior: prior[columns.bizId] || [] };
  }));
  const outcome = T.matchTransfers({ orders, flows, resolveOwner: CHANNELS.resolve, channelPresent: (key) => present.has(key), absentOf: (reference) => absent[reference] || [] });
  const byBiz = new Map([...outcome.verdicts].map(([flow, verdict]) => [flow.bizId, verdict]));
  return { orders, missing: outcome.missing, counted: [...outcome.counted].map((flow) => flow.bizId).sort(), claims: outcome.claims.map(({ flow, orderNo, direction }) => `${flow.bizId}|${orderNo}|${direction}`).sort(), of: (bizId) => byBiz.get(bizId),
    brief: (bizId) => { const verdict = byBiz.get(bizId); return verdict ? [verdict.matched, verdict.kind, verdict.reason, verdict.fxChannel] : null; } };
}
const out = (biz, recon, debit = 1000, extra = {}) => bankRow({ biz, recon, debit, ...extra });
const into = (biz, recon, credit = 7800, extra = {}) => bankRow({ biz, recon, credit, channel: 'UBS', region: 'LU', currency: 'HKD', type: 'FundTransfer-in', ...extra });
const FX = (fxChannel = 'FX-HSBC') => [true, 'fx', '', fxChannel];
const oneToOne = [repairRow({ no: 'T1', side: 'out', ref: 'RO' }), repairRow({ no: 'T1', side: 'in', ref: 'RI' })];

test('账户名取第 1 与第 2 个“-”之间的部分；取不出为空', () => {
  assert.equal(T.regionOfAccountName('主体-SG-HSBC-1001-USD'), 'SG');
  assert.equal(T.regionOfAccountName('主体- SG -HSBC'), 'SG');
  for (const name of ['', '主体', '主体-SG', '主体--HSBC', '主体- -HSBC']) assert.equal(T.regionOfAccountName(name), null, name);
});

test('账单修复表的 Type：中文（全半角括号）与数字 0–3 都认，其余认不出', () => {
  const read = (value) => T.repairTypeOf(value);
  assert.deepEqual(['1对1', '0', '1对多', '1', '多对1', '2', '多对1（轧差合并）', '多对1(轧差合并)', ' 多对1 （轧差合并） ', '3'].map(read),
    ['one-one', 'one-one', 'one-many', 'one-many', 'many-one', 'many-one', 'netting', 'netting', 'netting', 'netting']);
  for (const value of ['', '4', '多对多', '1:1']) assert.equal(read(value), '');
});

test('1对1：发起方是我，出、入两行都填付款渠道的换汇渠道', () => {
  const result = match({ transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank: [out('A', 'RO'), into('B', 'RI')] });
  assert.deepEqual(result.brief('A'), FX());
  assert.deepEqual(result.brief('B'), FX());
  assert.equal(result.of('B').mine, true);
  assert.match(result.of('A').basis, /调拨平盘对账单：调拨单 T1，Reference RO，金额 1000 与流水相等；付 USD 收 HKD，换汇，发起方是「HSBC-SG」，换汇渠道「FX-HSBC」/);
  assert.deepEqual(result.claims, ['A|T1|2', 'B|T1|1']);
  assert.deepEqual(result.missing, []);
});

test('发起方是别人：入账由发起方回填；付款渠道没有映射、不在分工表、有冲突的列入待确认', () => {
  const run = (pay) => match({ transfers: [transferRow({ no: 'T1', pay, recv: 'SCB-GB' })], repairs: oneToOne, bank: [into('B', 'RI', 7800, { channel: 'SCB', region: 'GB' })] }).brief('B');
  assert.deepEqual(run('UBS-LU'), [true, 'initiator', '', 'FX-UBS']);
  assert.deepEqual(run('DB-US'), [true, 'pending', 'no-initiator', '']);
  assert.deepEqual(run('JPM-US'), [true, 'pending', 'no-initiator', '']);
  assert.deepEqual(run('BNP-AU'), [true, 'pending', 'mapping-conflict', '']);
});

test('付款、收款币种相同的是普通调拨；CNY 与 CNH 算相同', () => {
  const plain = [true, 'plain', '', ''];
  const same = match({ transfers: [transferRow({ no: 'T1', into: ['USD', 1000] })], repairs: [repairRow({ no: 'T1', side: 'out', ref: 'RO' }), repairRow({ no: 'T1', side: 'in', ref: 'RI', currency: 'USD', amount: 1000 })],
    bank: [out('A', 'RO'), into('B', 'RI', 1000, { currency: 'USD' })] });
  assert.deepEqual([same.brief('A'), same.brief('B')], [plain, plain]);
  assert.match(same.of('A').basis, /付款、收款币种相同（USD），不换汇/);
  const yuan = match({ transfers: [transferRow({ no: 'T1', out: ['CNY', 1000], into: ['CNH', 1000] })], bank: [out('A', 'M1', 1000, { currency: 'CNH' })], repairs: [repairRow({ no: 'T1', side: 'out', ref: 'M1', currency: 'CNY' })] });
  assert.deepEqual(yuan.brief('A'), plain);
  assert.equal(yuan.orders[0].fx, false);
});

test('多对1：几张单合计等于银行一行；1对多：按拆分后的金额逐个 Reference 找', () => {
  const many = match({ transfers: [transferRow({ no: 'T1', out: ['USD', 500], into: ['HKD', 3900] }), transferRow({ no: 'T2', out: ['USD', 700], into: ['HKD', 5460] })],
    repairs: [repairRow({ no: 'T1', side: 'out', ref: 'RO', type: '多对1', amount: 500 }), repairRow({ no: 'T2', side: 'out', ref: 'RO', type: '多对1', amount: 700 })], bank: [out('A', 'RO', 1200)] });
  assert.deepEqual(many.brief('A'), FX());
  assert.match(many.of('A').basis, /调拨单 T1、T2，Reference RO，2 张单合计 1200 与 1 行流水合计相等/);
  const split = [repairRow({ no: 'T1', side: 'in', ref: 'R1', type: '1对多', amount: 3000 }), repairRow({ no: 'T1', side: 'in', ref: 'R2', type: '1对多', amount: 4800 })];
  const one = match({ transfers: [transferRow({ no: 'T1' })], repairs: [oneToOne[0], ...split], bank: [out('A', 'RO'), into('B', 'R1', 3000), into('C', 'R2', 4800)] });
  assert.deepEqual([one.brief('B'), one.brief('C')], [FX(), FX()]);
  assert.deepEqual(one.missing, []);
  // 同一个 Reference 拆成两行：合计比。重复导出的同一行修复记录只算一次。
  const sameRef = split.map((cells) => { const copy = [...cells]; copy[cells.indexOf('R2') >= 0 ? cells.indexOf('R2') : cells.indexOf('R1')] = 'R9'; return copy; });
  const merged = match({ transfers: [transferRow({ no: 'T1' })], repairs: [oneToOne[0], ...sameRef, sameRef[0]], bank: [out('A', 'RO'), into('B', 'R9', 3000), into('C', 'R9', 4800)] });
  assert.deepEqual([merged.brief('B'), merged.brief('C')], [FX(), FX()]);
});

test('1对多：拆分合计不等于订单金额、币种不同、金额认不出时不用 Reference', () => {
  const read = (extra) => {
    const result = match({ transfers: [transferRow({ no: 'T1' })], bank: [out('A', 'RO'), into('B', 'R1', 3000)],
      repairs: [oneToOne[0], repairRow({ no: 'T1', side: 'in', ref: 'R1', type: '1对多', amount: 3000 }), repairRow({ no: 'T1', side: 'in', ref: 'R2', type: '1对多', amount: 4800, ...extra })] });
    return [...result.brief('B'), result.of('B').basis];
  };
  assert.match(read({ amount: 4700 })[4], /拆分合计 7700 不等于订单金额 7800/);
  assert.match(read({ currency: 'USD' })[4], /拆分的币种与订单不同/);
  assert.match(read({ ref: '' })[4], /Reference 为空/);
  assert.deepEqual(read({ amount: 4700 }).slice(0, 3), [false, 'pending', 'repair-issue']);
});

test('比金额：先都加手续费，再都用原金额，写明用的哪种；都不等列出差额', () => {
  const read = (values) => { const result = match({ transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank: [out('A', 'RO', values.debit, { fee: values.fee })] }); return result.of('A'); };
  assert.match(read({ debit: 995, fee: 5 }).basis, /相等（已加手续费）/);
  assert.match(read({ debit: 1000, fee: 5 }).basis, /相等（按原金额，未加手续费）/);
  assert.doesNotMatch(read({ debit: 1000, fee: 0 }).basis, /手续费/);
  const off = read({ debit: 990, fee: 5 });
  assert.deepEqual([off.matched, off.reason], [false, 'transfer-mismatch']);
  assert.match(off.basis, /Reference RO：调拨单 T1 合计 1000，流水 1 行合计 990，差 10/);
});

test('单号对得上而方向、币种不符的不算对上，写明两边各是多少；修复表里没有的订单点名', () => {
  const wrong = match({ transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank: [out('A', 'RO', 1000, { currency: 'EUR' })] });
  assert.deepEqual(wrong.brief('A'), [false, 'pending', 'transfer-mismatch', '']);
  assert.match(wrong.of('A').basis, /流水是出 1000 EUR，调拨单 T1 付 1000 USD、收 7800 HKD/);
  const absent = match({ transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank: [out('A', 'RO', 1200)], absent: { RO: ['T8', 'T9'] } });
  assert.match(absent.of('A').basis, /账单修复表里还有 T8、T9 用这个 Reference，调拨单里没有/);
});

test('主对账Id：Reference 没对上的才用，方向、币种、金额相等且正好一行；已被 Reference 认走的不算', () => {
  const transfer = transferRow({ no: 'T1', main: 'M1' });
  const one = match({ transfers: [transfer], bank: [out('A', 'M1'), into('B', 'M1')] });
  assert.deepEqual([one.brief('A'), one.brief('B')], [FX(), FX()]);
  assert.match(one.of('A').basis, /网关原始调拨订单：调拨单 T1，主对账Id M1/);
  const two = match({ transfers: [transfer], bank: [out('A', 'M1'), out('A2', 'M1'), out('A3', 'M1', 999)] });
  assert.deepEqual(two.brief('A'), [false, 'pending', 'main-id-multiple', '']);
  assert.deepEqual(two.brief('A2'), [false, 'pending', 'main-id-multiple', '']);
  assert.deepEqual(two.brief('A3'), [false, 'pending', 'transfer-mismatch', '']);
  // T2 的 Reference 正好是 T1 的主对账Id：先归 T2。
  const taken = match({ transfers: [transfer, transferRow({ no: 'T2', out: ['USD', 1000], into: ['EUR', 900] })], repairs: [repairRow({ no: 'T2', side: 'out', ref: 'M1' })], bank: [out('A', 'M1')] });
  assert.deepEqual(taken.claims, ['A|T2|2']);
});

test('轧差合并：不用 Reference，对应的流水待确认，也不算缺买入方流水', () => {
  // 甲付 1000 USD 收 7800 HKD；乙付 5000 HKD 收 640 USD；两单的 HKD 轧差成一行到账 2800。
  const result = match({
    transfers: [transferRow({ no: 'T1', pay: 'HSBC-SG', recv: 'SCB-GB' }), transferRow({ no: 'T2', pay: 'SCB-GB', recv: 'HSBC-SG', out: ['HKD', 5000], into: ['USD', 640] })],
    repairs: [repairRow({ no: 'T1', side: 'out', ref: 'R1' }), repairRow({ no: 'T1', side: 'in', ref: 'NET', type: '多对1（轧差合并）' }),
      repairRow({ no: 'T2', side: 'out', ref: 'NET', type: '多对1（轧差合并）', currency: 'HKD', amount: 5000 }), repairRow({ no: 'T2', side: 'in', ref: 'R2', currency: 'USD', amount: 640 })],
    bank: [out('A', 'R1'), into('N', 'NET', 2800, { channel: 'SCB', region: 'GB' }), into('B', 'R2', 640, { channel: 'HSBC', region: 'SG', currency: 'USD' })]
  });
  assert.deepEqual(result.brief('A'), FX());
  assert.deepEqual(result.brief('B'), FX('FX-SCB'));
  assert.deepEqual(result.brief('N'), [false, 'pending', 'netting', '']);
  assert.match(result.of('N').basis, /轧差合并，未自动处理：调拨单 T1、T2/);
  assert.deepEqual(result.missing, []);
  const notes = result.orders.map((order) => T.orderNote(order, CHANNELS.resolve(order.out.bank, order.out.region)));
  assert.deepEqual(notes, ['入：轧差合并，已过滤', '出：轧差合并，已过滤']);
  assert.deepEqual([result.orders[0].out.shown, result.orders[0].in.shown], [['R1'], []]);
});

test('账单修复表认不出、处理结果不成功、Reference 不止一个：Reference 不成立，主对账Id 仍可用', () => {
  const read = (repairs, main = '') => { const result = match({ transfers: [transferRow({ no: 'T1', main })], repairs, bank: [out('A', main || 'RO')] }); return result.brief('A').slice(0, 3); };
  assert.deepEqual(read([repairRow({ no: 'T1', side: 'out', ref: 'RO', type: '多对多' })]), [false, 'pending', 'repair-issue']);
  assert.deepEqual(read([repairRow({ no: 'T1', side: 'out', ref: 'RO', result: '修复失败' })]), [false, 'pending', 'repair-issue']);
  assert.deepEqual(read([repairRow({ no: 'T1', side: 'out', ref: 'RO', result: '修复失败' }), repairRow({ no: 'T1', side: 'out', ref: 'RO' })]), [true, 'fx', ''], '有成功的只用成功的');
  assert.deepEqual(read([repairRow({ no: 'T1', side: 'out', ref: 'RO' }), repairRow({ no: 'T1', side: 'out', ref: 'RX' })]), [false, 'pending', 'repair-issue']);
  assert.deepEqual(read([repairRow({ no: 'T1', side: 'out', ref: 'RO' }), repairRow({ no: 'T1', side: 'out', ref: 'RO', type: '3' })]), [false, 'pending', 'repair-issue']);
  assert.deepEqual(read([repairRow({ no: 'T1', side: 'out', ref: 'RO', type: '多对多' })], 'M1'), [true, 'fx', '']);
});

test('渠道与付款 / 收款银行不一致、账户名取不出开户地：待确认', () => {
  const bank = match({ transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank: [out('A', 'RO', 1000, { region: 'GB' })] });
  assert.deepEqual(bank.brief('A'), [true, 'pending', 'bank-mismatch', '']);
  assert.match(bank.of('A').basis, /流水的渠道是「HSBC-GB」，调拨单 T1 的清结算付款银行是「HSBC-SG」/);
  const name = match({ transfers: [transferRow({ no: 'T1', 付款账户名: '主体' })], repairs: oneToOne, bank: [out('A', 'RO')] });
  assert.deepEqual(name.brief('A').slice(0, 3), [true, 'pending', 'account-name']);
  assert.equal(T.orderNote(name.orders[0], null), '付款账户名取不出开户地');
});

test('同一订单号重复导出只算一张单；内容不同、币种或金额不对的不自动处理', () => {
  const again = match({ transfers: [transferRow({ no: 'T1' }), transferRow({ no: 'T1', 账单文件ID: 'F2', 清结算系统创建时间: '2026-12-02', 付款金额: '1,000.00' })], repairs: oneToOne, bank: [out('A', 'RO')] });
  assert.equal(again.orders.length, 1);
  assert.deepEqual(again.brief('A'), FX());
  const differs = match({ transfers: [transferRow({ no: 'T1' }), transferRow({ no: 'T1', into: ['HKD', 7801] })], repairs: oneToOne, bank: [out('A', 'RO')] });
  assert.deepEqual(differs.brief('A').slice(0, 3), [false, 'pending', 'order-problem']);
  const zero = match({ transfers: [transferRow({ no: 'T1', 收款金额: 'abc' })], repairs: oneToOne, bank: [out('A', 'RO')] });
  assert.match(zero.of('A').basis, /收款金额不是有效的非 0 金额/);
});

test('几张单共用一行流水：结论一致才采用', () => {
  const run = (second) => match({ transfers: [transferRow({ no: 'T1', out: ['USD', 500], into: ['HKD', 3900] }), transferRow({ no: 'T2', out: ['USD', 700], ...second })],
    repairs: [repairRow({ no: 'T1', side: 'out', ref: 'RO', type: '多对1', amount: 500 }), repairRow({ no: 'T2', side: 'out', ref: 'RO', type: '多对1', amount: 700 })], bank: [out('A', 'RO', 1200)] }).brief('A').slice(0, 3);
  assert.deepEqual(run({ into: ['HKD', 5460] }), [true, 'fx', '']);
  assert.deepEqual(run({ into: ['USD', 700] }), [true, 'pending', 'mixed-orders']);
});

test('跨批次：流水以前归了别的单，这张单的两边都待确认；归的就是这张单的不受影响', () => {
  const run = (orderNo) => { const result = match({ transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank: [out('A', 'RO'), into('B', 'RI')], prior: { A: [{ orderNo, batchNo: '2026-11v1' }] } }); return [result.brief('A'), result.brief('B')]; };
  assert.deepEqual(run('T1'), [FX(), FX()]);
  assert.deepEqual(run('T7'), [[true, 'pending', 'prior-batch', ''], [true, 'pending', 'prior-batch', '']]);
});

test('买入方流水：先在本次对账单里找，没有再到补导的里找；缺的区分三种情况', () => {
  const base = { transfers: [transferRow({ no: 'T1' })], repairs: oneToOne };
  const found = match({ ...base, bank: [out('A', 'RO')], buyers: [into('B', 'RI')] });
  assert.deepEqual(found.brief('B'), FX());
  assert.deepEqual(found.missing, []);
  const status = (extra) => match({ ...base, bank: [out('A', 'RO')], ...extra }).missing.map((item) => [item.status, item.channelLabel, item.currency, item.amount, item.references.join('/')]);
  assert.deepEqual(status({}), [['channel-absent', 'UBS-LU', 'HKD', '7800', 'RI']]);
  assert.deepEqual(status({ buyers: [into('X', 'ZZ')] }), [['row-absent', 'UBS-LU', 'HKD', '7800', 'RI']]);
  const mismatch = match({ ...base, bank: [out('A', 'RO')], buyers: [into('B', 'RI', 7000), into('X', 'ZZ', 7000)] });
  assert.equal(mismatch.missing[0].status, 'mismatch');
  assert.match(mismatch.missing[0].note, /单号相同的流水：B（7000 HKD）/);
  // 付款流水不在本次对账单里的（别的月份）、发起方不是我的，不算缺。
  assert.deepEqual(match({ ...base, bank: [] }).missing, []);
  assert.deepEqual(match({ transfers: [transferRow({ no: 'T1', pay: 'UBS-LU', recv: 'HSBC-SG' })], repairs: oneToOne, bank: [out('A', 'RO', 1000, { channel: 'UBS', region: 'LU' })] }).missing, []);
});

test('由我作为发起方回填的收款没对上：不管哪种原因、付款在不在本期、在哪一份对账单里，都标出来', () => {
  const owed = { text: '调拨单 T1 的收款由你作为发起方回填', fxChannel: 'FX-HSBC' };
  const net = [oneToOne[0], repairRow({ no: 'T1', side: 'in', ref: 'RI', type: '多对1（轧差合并）' })];
  const failed = [oneToOne[0], repairRow({ no: 'T1', side: 'in', ref: 'RI', result: '修复失败' })];
  const cases = [
    ['transfer-mismatch', [transferRow({ no: 'T1' })], oneToOne, [into('B', 'RI', 7000)]],
    ['main-id-multiple', [transferRow({ no: 'T1', main: 'M1' })], [oneToOne[0]], [into('B', 'M1'), into('B2', 'M1')]],
    ['netting', [transferRow({ no: 'T1' })], net, [into('B', 'RI', 2800)]],
    ['repair-issue', [transferRow({ no: 'T1' })], failed, [into('B', 'RI')]],
    ['order-problem', [transferRow({ no: 'T1' }), transferRow({ no: 'T1', into: ['HKD', 7801] })], oneToOne, [into('B', 'RI')]]
  ];
  for (const [reason, transfers, repairs, received] of cases) {
    for (const paid of [[out('A', 'RO')], []]) {
      for (const rows of [{ bank: [...paid, ...received] }, { bank: paid, buyers: received }]) {
        const found = match({ transfers, repairs, ...rows }).of('B');
        // 轧差合并的是几张单的净额，按哪张填说不准：标出来，不给建议值。
        assert.deepEqual([found.matched, found.reason, found.owed], [false, reason, reason === 'netting' ? { ...owed, fxChannel: '' } : owed], `${reason} ${JSON.stringify(Object.keys(rows))} ${paid.length}`);
      }
    }
  }
  // 出账那一行、已经对上的收款、发起方不是我的，都不标；补导的对账单里与我无关的行没有结论。
  const done = match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], repairs: oneToOne, bank: [out('A', 'RO', 990), into('B', 'RI'), into('C', 'M1', 5)] });
  assert.deepEqual(['A', 'C'].map((biz) => done.of(biz).owed), [null, null]);
  assert.equal(done.of('B').matched, true);
  const others = match({ transfers: [transferRow({ no: 'T1', pay: 'UBS-LU', recv: 'SCB-GB' })], repairs: oneToOne, bank: [into('B', 'RI', 5)], buyers: [into('C', 'RI', 6)] });
  assert.deepEqual([others.of('B').owed, others.of('C')], [null, undefined]);
  // 1对多只剩没找到的那几个单号；两张单都由我发起、换汇渠道不同的，不给建议值。
  const split = [oneToOne[0], repairRow({ no: 'T1', side: 'in', ref: 'R1', type: '1对多', amount: 3000 }), repairRow({ no: 'T1', side: 'in', ref: 'R2', type: '1对多', amount: 4800 })];
  const part = match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], repairs: split, bank: [out('A', 'RO'), into('B', 'R1', 3000), into('C', 'R2', 4000), into('D', 'M1', 5)] });
  assert.deepEqual([part.of('C').owed, part.of('D').owed], [owed, null]);
  const both = match({ transfers: [transferRow({ no: 'T1', main: 'M1' }), transferRow({ no: 'T2', main: 'M1', pay: 'SCB-GB' })], bank: [into('B', 'M1', 5)] });
  assert.deepEqual(both.of('B').owed, { text: '调拨单 T1、T2 的收款由你作为发起方回填', fxChannel: '' });
});

test('同一个 Reference 被许多行流水共用时，合计与差额只算一次', () => {
  let asked = 0;
  const order = T.buildOrder({ id: 0, variants: [T.transferColumns(transferRow({ no: 'T1' }))], repairs: oneToOne.map(T.repairColumns) });
  const flows = Array.from({ length: 500 }, (_, index) => ({ src: 0, seq: index + 2, bizId: `F${index}`, reconId: 'RO', direction: DIRECTION.DEBIT, currency: 'USD', currencyText: 'USD', amount: '1', amountWithFee: '1',
    channelKey: identityKey('HSBC', 'SG'), channelLabel: 'HSBC-SG', typeDirection: DIRECTION.DEBIT, skip: false, prior: [] }));
  const { verdicts } = T.matchTransfers({ orders: [order], flows, resolveOwner: CHANNELS.resolve, channelPresent: () => true, absentOf: () => { asked += 1; return []; } });
  assert.equal(verdicts.size, 500);
  assert.match(verdicts.get(flows[499]).basis, /合计 1000，流水 500 行合计 500，差 500/);
  assert.equal(asked, 1);
});

test('买入方流水：1对多只找到一部分的，按没找到的那几笔报；分在两份对账单里的一起算合计', () => {
  const split = [oneToOne[0], repairRow({ no: 'T1', side: 'in', ref: 'R1', type: '1对多', amount: 3000 }), repairRow({ no: 'T1', side: 'in', ref: 'R2', type: '1对多', amount: 4800 })];
  const part = match({ transfers: [transferRow({ no: 'T1' })], repairs: split, bank: [out('A', 'RO'), into('B', 'R1', 3000)] });
  assert.deepEqual(part.brief('B'), FX());
  assert.deepEqual(part.missing.map((item) => [item.amount, item.references, item.note]), [['4800', ['R2'], '1对多 2 笔里的一笔']]);
  const both = match({ transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank: [out('A', 'RO'), into('B', 'RI', 7000)], buyers: [into('C', 'RI', 800)] });
  assert.deepEqual([both.brief('B'), both.brief('C')], [FX(), FX()]);
});

const missingOf = (result) => result.missing.map((item) => [item.orderNo, item.status, item.channelLabel, item.amount]);

test('付款那一行还在待确认的，照样查买入方流水', () => {
  const absent = [['T1', 'channel-absent', 'UBS-LU', '7800']];
  // 金额差 5；主对账Id 对上两行；轧差合并。
  const off = match({ transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank: [out('A', 'RO', 1005)] });
  assert.deepEqual([off.of('A').reason, missingOf(off)], ['transfer-mismatch', absent]);
  assert.match(off.missing[0].note, /付款流水的单号对得上，还没有完全对上/);
  assert.deepEqual(missingOf(match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], bank: [out('A', 'M1'), out('A2', 'M1')] })), absent);
  const netted = [repairRow({ no: 'T1', side: 'out', ref: 'NET', type: '多对1（轧差合并）' }), oneToOne[1]];
  assert.deepEqual(missingOf(match({ transfers: [transferRow({ no: 'T1' })], repairs: netted, bank: [out('A', 'NET', 700)] })), absent);
  // 轧差之后是反方向的净额：付款也在这一行里。
  const credit = { channel: 'HSBC', region: 'SG', currency: 'USD' };
  assert.deepEqual(missingOf(match({ transfers: [transferRow({ no: 'T1' })], repairs: netted, bank: [into('A', 'NET', 300, credit)] })), absent);
  // FundType 不是调拨的，渠道、方向、币种都与付款相同也算：这一行同样在待确认里。
  const typed = match({ transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank: [out('A', 'RO', 300, { type: 'outbound' })] });
  assert.deepEqual([typed.of('A').reason, missingOf(typed)], ['transfer-mismatch', absent]);
  // 同一单号的是入账，不是付款；付款不在本次对账单里。别的渠道、别的币种的出账也不是。
  assert.deepEqual(match({ transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank: [into('A', 'RO', 300, credit)] }).missing, []);
  for (const extra of [{ region: 'GB' }, { currency: 'EUR' }]) {
    const other = match({ transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank: [out('A', 'RO', 300, { type: 'outbound', ...extra })] });
    assert.deepEqual([other.of('A'), other.missing], [undefined, []], JSON.stringify(extra));
  }
});

test('补导的对账单里，别的单的入账不能算到我的单上', () => {
  const same = { recv: 'UBS-LU', main: 'M1' };
  const [mine, plain, theirs] = [transferRow({ no: 'T1', into: ['USD', 1000], out: ['HKD', 7800], ...same }), transferRow({ no: 'T2', into: ['USD', 1000], ...same }),
    transferRow({ no: 'T3', pay: 'UBS-LU', into: ['USD', 1000], out: ['HKD', 7800], ...same })];
  const received = [into('IN', 'M1', 1000, { currency: 'USD' })];
  const paid = [out('A', 'RO', 7800, { currency: 'HKD' })];
  const repairs = [repairRow({ no: 'T1', side: 'out', ref: 'RO', currency: 'HKD', amount: 7800 })];
  for (const other of [plain, theirs]) {
    for (const rows of [{ bank: [...paid, ...received] }, { bank: paid, buyers: received }]) {
      const result = match({ transfers: [mine, other], repairs, ...rows });
      assert.deepEqual([result.brief('IN'), result.of('IN').mine], [[true, 'pending', 'mixed-orders', ''], true]);
    }
  }
  // 修复表写明 M1 是 T2 的 Reference：归 T2，我的这一笔算缺，两份对账单里结论一样。
  const named = [...repairs, repairRow({ no: 'T2', side: 'in', ref: 'M1', currency: 'USD', amount: 1000 })];
  for (const rows of [{ bank: [...paid, ...received] }, { bank: paid, buyers: received }]) {
    const result = match({ transfers: [mine, plain], repairs: named, ...rows });
    assert.deepEqual([result.brief('IN'), missingOf(result)], [[true, 'plain', '', ''], [['T1', 'row-absent', 'UBS-LU', '1000']]]);
  }
});

test('几张单共用主对账Id：一行只算到齐一张，其余的照样算缺；Reference、渠道一致的优先', () => {
  const [first, second] = [transferRow({ no: 'T1', main: 'M1' }), transferRow({ no: 'T2', main: 'M1' })];
  const paid = [repairRow({ no: 'T1', side: 'out', ref: 'RO1' }), repairRow({ no: 'T2', side: 'out', ref: 'RO2' })];
  const one = match({ transfers: [first, second], repairs: paid, bank: [out('A', 'RO1'), out('B', 'RO2'), into('IN', 'M1')] });
  assert.deepEqual([one.brief('IN'), missingOf(one)], [FX(), [['T2', 'row-absent', 'UBS-LU', '7800']]]);
  assert.match(one.missing[0].note, /单号相同的流水 IN 已经算到别的收款上/);
  // 只有 T2 付了款：这一行算 T2 的，不缺。付款也只有共用的一行时，只当付了一张。
  assert.deepEqual(match({ transfers: [first, second], repairs: paid, bank: [out('B', 'RO2'), into('IN', 'M1')] }).missing, []);
  assert.deepEqual(match({ transfers: [first, second], bank: [out('A', 'M1'), into('IN', 'M1')] }).missing, []);
  assert.deepEqual(missingOf(match({ transfers: [first, second], bank: [out('A', 'M1')] })), [['T1', 'channel-absent', 'UBS-LU', '7800']]);
  const received = match({ transfers: [first, second], repairs: [repairRow({ no: 'T2', side: 'in', ref: 'RI2' })], bank: [out('A', 'M1'), into('IN', 'RI2')] });
  assert.deepEqual(received.missing, [], '付款那一行算给收款已找到的 T2');
  // T1 的 Reference 在补导的对账单里：不能先被本次对账单里 T2 的那一行（主对账Id 相同）占掉。
  const precise = match({ transfers: [first, second], repairs: [...paid, repairRow({ no: 'T1', side: 'in', ref: 'RI1' })], bank: [out('A', 'RO1'), out('B', 'RO2'), into('IN2', 'M1')], buyers: [into('IN1', 'RI1')] });
  assert.deepEqual([precise.claims.filter((item) => item.startsWith('IN')), precise.missing], [['IN1|T1|1', 'IN2|T2|1'], []]);
  // 两张单收在不同的渠道：渠道一致的才是它的。
  const elsewhere = match({ transfers: [first, transferRow({ no: 'T2', main: 'M1', recv: 'SCB-GB' })], repairs: paid, bank: [out('A', 'RO1'), out('B', 'RO2'), into('IN2', 'M1', 7800, { channel: 'SCB', region: 'GB' })] });
  assert.deepEqual([elsewhere.brief('IN2'), missingOf(elsewhere)], [FX(), [['T1', 'channel-absent', 'UBS-LU', '7800']]]);
  // 分不清的两行不会再算到收在别处的单上。
  const unclear = match({ transfers: [first, transferRow({ no: 'T2', main: 'M1', recv: 'SCB-GB' })], repairs: paid, bank: [out('A', 'RO1'), out('B', 'RO2'), into('X', 'M1'), into('Y', 'M1')] });
  assert.deepEqual([unclear.of('X').reason, unclear.of('Y').reason, missingOf(unclear)], ['main-id-multiple', 'main-id-multiple', [['T2', 'channel-absent', 'SCB-GB', '7800']]]);
});

test('调拨退回的 Wire Return：单号、币种、金额都相同也不算这张单的流水，照自己的资金性质核对', () => {
  const plain = [transferRow({ no: 'T1', main: 'M1', into: ['USD', 1000] })];
  const back = into('BACK', 'M1', 1000, { channel: 'HSBC', region: 'SG', currency: 'USD', type: 'Wire Return' });
  const only = match({ transfers: plain, bank: [out('A', 'M1'), back] });
  assert.deepEqual([only.claims, only.of('BACK')], [['A|T1|2'], undefined]);
  const both = match({ transfers: plain, bank: [out('A', 'M1'), into('IN', 'M1', 1000, { currency: 'USD' }), back] });
  assert.deepEqual([both.brief('IN'), both.of('BACK')], [[true, 'plain', '', ''], undefined]);
  // 用 Reference 核对时也不把退回的那一行加进合计。
  const refs = [repairRow({ no: 'T1', side: 'in', ref: 'RI', currency: 'USD', amount: 1000 })];
  const byRef = match({ transfers: plain, repairs: refs, bank: [into('IN', 'RI', 1000, { currency: 'USD' }), into('BACK', 'RI', 1000, { channel: 'HSBC', region: 'SG', currency: 'USD', type: 'Wire Return' })] });
  assert.deepEqual([byRef.brief('IN'), byRef.of('BACK')], [[true, 'plain', '', ''], undefined]);
  // 换汇单的退回款不能当成“有这一笔，但金额不符”。
  const missing = match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], bank: [out('A', 'M1'), back] });
  assert.deepEqual(missingOf(missing), [['T1', 'channel-absent', 'UBS-LU', '7800']]);
  // FundType 是调拨而渠道不对的仍列出来。
  const wrong = match({ transfers: plain, bank: [into('IN', 'M1', 1000, { channel: 'SCB', region: 'GB', currency: 'USD' })] });
  assert.deepEqual(wrong.brief('IN'), [true, 'pending', 'bank-mismatch', '']);
});

test('同一笔付款出现两行：对上的那行照常处理，多出来的一行写明已经对上哪一行', () => {
  const result = match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], repairs: oneToOne, bank: [out('A', 'RO'), out('A2', 'M1'), out('A3', 'M1', 30), into('B', 'RI')] });
  assert.deepEqual([result.brief('A'), result.brief('A2'), result.of('A3').reason], [FX(), [false, 'pending', 'already-matched', ''], 'transfer-mismatch']);
  assert.match(result.of('A2').basis, /调拨单 T1 的付款 1000 USD 已经对上流水 A，这一行多出来，请核对是否重复/);
});

// 人工填好 bizIds 这几行（FundType、换汇渠道都填了）之后，还缺的单与金额。
const leftAfter = (result, bizIds, rows) => {
  const filled = rows.filter((cells) => bizIds.includes(bankColumns(cells).bizId)).map((cells) => {
    const { reconId, channel, region, amount, amountWithFee } = bankColumns(cells);
    return { reconId, channelKey: identityKey(channel, region), amount, amountWithFee };
  });
  const found = T.allotFilled(result.missing, filled);
  return result.missing.filter((need) => !found.has(need)).map((need) => [need.orderNo, need.amount]);
};

test('人工填好一行只抵一笔缺的收款：1对多、共用主对账Id、不在收款渠道的', () => {
  const transfer = transferRow({ no: 'T1', main: 'M1' });
  const run = (transfers, repairs, buyers) => { const result = match({ transfers, repairs, bank: [out('A', 'RO')], buyers }); return { result, after: (...bizIds) => leftAfter(result, bizIds, buyers) }; };
  // 1对多两笔用同一个 Reference，只到一笔：另一笔仍缺。
  const same = run([transfer], [oneToOne[0], repairRow({ no: 'T1', side: 'in', ref: 'R9', type: '1对多', amount: 3000 }), repairRow({ no: 'T1', side: 'in', ref: 'R9', type: '1对多', amount: 4800 })], [into('B', 'R9', 2990)]);
  assert.deepEqual(same.result.missing.map((item) => [item.status, item.amount]), [['mismatch', '3000'], ['row-absent', '4800']]);
  assert.deepEqual(same.after('B'), [['T1', '4800']]);
  // 两笔的 Reference 不同，只有一行单号是主对账Id 的：同样只抵一笔。
  const split = [oneToOne[0], repairRow({ no: 'T1', side: 'in', ref: 'R1', type: '1对多', amount: 3000 }), repairRow({ no: 'T1', side: 'in', ref: 'R2', type: '1对多', amount: 4800 })];
  assert.deepEqual(run([transfer], split, [into('B', 'M1', 9)]).after('B').length, 1);
  assert.deepEqual(run([transfer], split, [into('B', 'M1', 9), into('C', 'R2', 9)]).after('B', 'C'), []);
  // 两张单共用主对账Id，只到一行。
  const shared = [transfer, transferRow({ no: 'T2', main: 'M1' })];
  const paid = [oneToOne[0], repairRow({ no: 'T2', side: 'out', ref: 'RO2' })];
  const received = [into('B', 'M1', 7790)];
  const both = match({ transfers: shared, repairs: paid, bank: [out('A', 'RO'), out('A2', 'RO2')], buyers: received });
  assert.deepEqual(both.missing.map((item) => [item.orderNo, item.status]), [['T1', 'mismatch'], ['T2', 'row-absent']]);
  assert.deepEqual(leftAfter(both, ['B'], received), [['T2', '7800']]);
  // 多对1 是几张单合成一行：填好那一行，几张单都抵掉。
  const merged = ['T1', 'T2'].map((no) => repairRow({ no, side: 'in', ref: 'RI', type: '多对1', amount: 7800 }));
  const joined = match({ transfers: shared, repairs: [...paid, ...merged], bank: [out('A', 'RO'), out('A2', 'RO2')], buyers: [into('B', 'RI', 15590)] });
  assert.deepEqual([joined.missing.length, leftAfter(joined, ['B'], [into('B', 'RI', 15590)])], [2, []]);
  // 不在收款渠道里的（付款退回、记成 FundTransfer-in 的）抵不了。
  const back = into('R', 'M1', 1000, { channel: 'HSBC', region: 'SG', currency: 'USD' });
  const returned = match({ transfers: [transfer], repairs: oneToOne, bank: [out('A', 'RO'), back] });
  assert.deepEqual([returned.missing[0].status, leftAfter(returned, ['R'], [back])], ['channel-absent', [['T1', '7800']]]);
});

test('只对出账找到、入账用主对账Id 在补导的里找到', () => {
  const result = match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], repairs: [oneToOne[0]], bank: [out('A', 'RO')], buyers: [into('B', 'M1')] });
  assert.deepEqual(result.brief('B'), FX());
  assert.deepEqual(result.missing, []);
});

test('方向判不出、金额认不出的流水不参与', () => {
  const result = match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], bank: [bankRow({ biz: 'A', recon: 'M1', debit: 1000, credit: 5 })] });
  assert.equal(result.brief('A')[0], false);
  assert.equal(classifyType('FundTransfer-out').family.directions[0], DIRECTION.DEBIT);
  assert.equal(currencyKey('CNH'), 'CNY');
  assert.equal(CHANNELS.resolve('HSBC', 'SG').owner, OWNER.MINE);
});

test('设为不校验的流水不参与找流水、不进合计，只说明有单号相同的', () => {
  const base = { transfers: [transferRow({ no: 'T1', main: 'M1' })], repairs: oneToOne, bank: [out('A', 'RO'), into('B', 'RI', 7800, { type: 'Inbound', channel: 'SCB', region: 'GB' })] };
  const at = { ...base, transfers: [transferRow({ no: 'T1', main: 'M1', recv: 'SCB-GB' })] };
  const checked = match(at);
  assert.deepEqual([checked.brief('B'), checked.missing], [FX(), []]);
  const skipped = match({ ...at, skip: ['B'] });
  assert.deepEqual([skipped.of('B'), skipped.claims, skipped.missing.map((item) => item.status)], [undefined, ['A|T1|2'], ['skipped']]);
  assert.match(skipped.missing[0].note, /B（7800 HKD，FundType 设为不校验）/);
  // 同一单号还有一行调拨：合计只算这一行。
  const mixed = match({ ...at, bank: [...at.bank, into('C', 'RI', 7800, { channel: 'SCB', region: 'GB' })], skip: ['B'] });
  assert.deepEqual([mixed.brief('C'), mixed.of('B'), mixed.missing], [FX(), undefined, []]);
  // 1对多四笔、单号都相同，只有一笔不校验：说明里先写算到这一笔上的那一行，不会被“等 4 行”盖住。
  const amounts = [3000, 2000, 1800, 1000];
  const split = match({ transfers: at.transfers, repairs: [oneToOne[0], ...amounts.map((amount) => repairRow({ no: 'T1', side: 'in', ref: 'R9', type: '1对多', amount }))], skip: ['B3'],
    bank: [out('A', 'RO'), ...amounts.map((amount, index) => into(`B${index}`, 'R9', amount, { channel: 'SCB', region: 'GB', type: index === 3 ? 'Inbound' : 'FundTransfer-in' }))] });
  assert.deepEqual(split.missing.map((item) => [item.status, item.amount]), [['skipped', '1000']]);
  assert.match(split.missing[0].note, /1对多 4 笔里的一笔；单号相同的流水：B3（1000 HKD，FundType 设为不校验）、B0（3000 HKD）、B1（2000 HKD） 等 4 行$/);
});

test('FundType 不是调拨、渠道方向币种都与调拨单相同的：没对上也列入待确认，不照自己的资金性质填', () => {
  const mine = { channel: 'SCB', region: 'GB' };
  const order = [transferRow({ no: 'T1', main: 'M1', recv: 'SCB-GB' })];
  for (const type of ['Inbound', 'Inbound&FX', 'HX-in', 'FX-buy']) {
    // 金额差 10；主对账Id 对上两行；已经对上 B，又多一行。
    const off = match({ transfers: order, repairs: oneToOne, bank: [out('A', 'RO'), into('X', 'RI', 7790, { ...mine, type })] });
    assert.deepEqual([off.of('X').reason, off.of('X').owed.fxChannel, off.missing.map((item) => item.status)], ['transfer-mismatch', 'FX-HSBC', ['mismatch']], type);
    const twice = match({ transfers: order, repairs: [oneToOne[0]], bank: [out('A', 'RO'), into('X', 'M1', 7800, { ...mine, type }), into('Y', 'M1', 7800, { ...mine, type })] });
    assert.deepEqual([twice.of('X').reason, twice.of('Y').reason, twice.of('X').owed.fxChannel, twice.missing], ['main-id-multiple', 'main-id-multiple', 'FX-HSBC', []], type);
    const extra = match({ transfers: order, repairs: oneToOne, bank: [out('A', 'RO'), into('B', 'RI', 7800, mine), into('X', 'M1', 7800, { ...mine, type })] });
    assert.deepEqual([extra.brief('B'), extra.of('X').reason, extra.of('X').owed], [FX(), 'already-matched', null], type);
    // 收款渠道是别人的也一样列出来。
    const theirs = match({ transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank: [out('A', 'RO')], buyers: [into('X', 'RI', 7790, { type })] });
    assert.deepEqual([theirs.of('X').mine, theirs.of('X').owed.fxChannel, theirs.missing[0].status], [true, 'FX-HSBC', 'mismatch'], type);
  }
  // 普通调拨多出来的一行同理，不能按原来的 Inbound&FX 填本渠道。
  const plain = match({ transfers: [transferRow({ no: 'T1', main: 'M1', recv: 'SCB-GB', into: ['USD', 1000] })], bank: [into('X', 'M1', 1000, { ...mine, currency: 'USD', type: 'Inbound&FX' }), into('Y', 'M1', 1000, { ...mine, currency: 'USD', type: 'Inbound&FX' })] });
  assert.deepEqual(['X', 'Y'].map((biz) => plain.of(biz).reason), ['main-id-multiple', 'main-id-multiple']);
  // 这一笔已经找到、金额又不同的，不是它的：照自己的资金性质核对。
  const other = match({ transfers: order, repairs: oneToOne, bank: [out('A', 'RO'), into('B', 'RI', 7800, mine), into('X', 'M1', 5, { ...mine, type: 'Inbound' })] });
  assert.equal(other.of('X'), undefined);
});

test('由我回填的收款重复到账：在补导的对账单里、不在我的渠道里也列出来，不给建议值', () => {
  for (const rows of [{ bank: [out('A', 'RO'), into('B', 'RI'), into('X', 'M1')] }, { bank: [out('A', 'RO')], buyers: [into('B', 'RI'), into('X', 'M1')] }]) {
    const result = match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], repairs: oneToOne, ...rows });
    assert.deepEqual([result.brief('B'), result.brief('X'), result.of('X').mine, result.of('X').owed], [FX(), [false, 'pending', 'already-matched', ''], true, null]);
  }
});

test('账单修复表有修复成功的记录时，没成功的那几行连 Reference 也不看', () => {
  const result = match({ transfers: [transferRow({ no: 'T1' })], repairs: [...oneToOne, repairRow({ no: 'T1', side: 'in', ref: 'OLD', result: '修复失败' })], bank: [out('A', 'RO'), into('X', 'OLD', 7800)] });
  assert.deepEqual([result.of('X'), result.missing[0].references, result.missing[0].status], [undefined, ['RI'], 'row-absent']);
  assert.deepEqual(result.orders[0].in.shown, ['RI']);
});

test('主对账Id 对上不止一行、分不清的，不再算给收在别处的单', () => {
  const order = (no, extra) => transferRow({ no, main: 'M1', ...extra });
  const paid = [repairRow({ no: 'T1', side: 'out', ref: 'RO1' }), repairRow({ no: 'T2', side: 'out', ref: 'RO2' })];
  const result = match({ transfers: [order('T1'), order('T2', { recv: 'SCB-GB' })], repairs: paid, bank: [out('A', 'RO1'), out('B', 'RO2'), into('X', 'M1'), into('Y', 'M1')] });
  assert.deepEqual([result.of('X').matched, result.of('Y').matched, result.claims], [false, false, ['A|T1|2', 'B|T2|2']]);
});

test('有一行手续费不能用：整组只比原金额，不能有的加、有的不加', () => {
  const many = (rows) => match({ transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank: rows });
  // 995 + 5 手续费，再加一行 5、手续费认不出：加了手续费的那行 1000 不能与原金额 5 混着凑。
  const bad = many([out('A', 'RO', 990, { fee: 5 }), out('B', 'RO', 5, { fee: 'abc' })]);
  assert.deepEqual([bad.of('A').matched, bad.of('B').matched], [false, false]);
  const plain = many([out('A', 'RO', 995, { fee: 5 }), out('B', 'RO', 5, { fee: 'abc' })]);
  assert.deepEqual([plain.brief('A'), plain.brief('B')], [FX(), FX()]);
  assert.match(plain.of('A').basis, /按原金额，手续费认不出，或加上后为负/);
  // 单行：手续费为负、加上后为负的，按原金额对得上。
  assert.deepEqual(many([out('A', 'RO', 1000, { fee: 'abc' })]).brief('A'), FX());
});

test('方向异常的调拨流水按 FundType 认是付款还是收款', () => {
  const order = [transferRow({ no: 'T1', main: 'M1' })];
  // 收款记在 Debit：是由我回填的收款，列入待确认；不报“没有这一笔”。
  const debit = bankRow({ biz: 'B', recon: 'RI', debit: 7800, channel: 'UBS', region: 'LU', currency: 'HKD', type: 'FundTransfer-in' });
  const wrong = match({ transfers: order, repairs: oneToOne, bank: [out('A', 'RO')], buyers: [debit] });
  assert.deepEqual([wrong.of('B').reason, wrong.of('B').owed.text, wrong.of('B').owed.fxChannel, wrong.missing[0].status], ['transfer-mismatch', '调拨单 T1 的收款由你作为发起方回填', '', 'mismatch']);
  // 付款记在 Credit：付款在，照样查买入方流水。
  const credit = bankRow({ biz: 'A', recon: 'RO', credit: 1000, type: 'FundTransfer-out' });
  const paid = match({ transfers: order, repairs: oneToOne, bank: [credit] });
  assert.deepEqual([paid.of('A').reason, paid.missing.map((item) => item.status)], ['transfer-mismatch', ['channel-absent']]);
});

test('几张单共用主对账Id，没分到那一行的单：自己的收款照样列出来，自己待确认的付款也算付了款', () => {
  const [first, second] = [transferRow({ no: 'T1', main: 'M1' }), transferRow({ no: 'T2', main: 'M1' })];
  const paid = [repairRow({ no: 'T1', side: 'out', ref: 'RO1' }), repairRow({ no: 'T2', side: 'out', ref: 'RO2' })];
  // T2 自己的收款差 10；或者第二行同一单号的在补导的对账单里。
  const own = match({ transfers: [first, second], repairs: [...paid, repairRow({ no: 'T2', side: 'in', ref: 'RI2' })], bank: [out('A', 'RO1'), out('B', 'RO2'), into('IN1', 'M1'), into('IN2', 'RI2', 7790)] });
  assert.deepEqual([own.brief('IN1'), own.of('IN2').reason, own.of('IN2').owed.fxChannel, missingOf(own)], [FX(), 'transfer-mismatch', 'FX-HSBC', [['T2', 'mismatch', 'UBS-LU', '7800']]]);
  // 有自己那一行的是订单号在前的 T1 时也一样：共用的那一行算给 T2。
  const first1 = match({ transfers: [first, second], repairs: [...paid, repairRow({ no: 'T1', side: 'in', ref: 'RI1' })], bank: [out('A', 'RO1'), out('B', 'RO2'), into('IN1', 'M1')], buyers: [into('IN2', 'RI1', 7790)] });
  assert.deepEqual([first1.brief('IN1'), first1.of('IN2').mine, first1.of('IN2').owed.fxChannel, missingOf(first1)], [FX(), true, 'FX-HSBC', [['T1', 'mismatch', 'UBS-LU', '7800']]]);
  const later = match({ transfers: [first, second], repairs: paid, bank: [out('A', 'RO1'), out('B', 'RO2'), into('IN1', 'M1')], buyers: [into('IN2', 'M1')] });
  assert.deepEqual([later.of('IN2').reason, later.of('IN2').mine, later.missing, later.counted], ['main-id-multiple', true, [], ['IN2']]);
  // T1 自己的付款差 5，主对账Id 找到的那一行付款是 T2 的：T1 也付了款，收款没到要报。
  const off = match({ transfers: [first, second], repairs: [paid[0]], bank: [out('A', 'RO1', 1005), out('B', 'M1'), into('IN', 'M1')] });
  assert.deepEqual([off.of('A').reason, missingOf(off)], ['transfer-mismatch', [['T2', 'row-absent', 'UBS-LU', '7800']]]);
});

test('只在收款渠道里有单号相同的流水时才说对不上；1对多逐笔看，还没到的那一笔仍引导补导', () => {
  // 付款退回、记成 FundTransfer-in，收款渠道还没导入。
  const back = into('R', 'M1', 1000, { channel: 'HSBC', region: 'SG', currency: 'USD' });
  const returned = match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], bank: [out('A', 'M1'), back, out('A2', 'M1')] });
  assert.deepEqual(missingOf(returned), [['T1', 'channel-absent', 'UBS-LU', '7800']]);
  assert.equal(returned.of('R').owed.fxChannel, '', '退回款在付款渠道、币种也是付款的，不给建议值');
  // 1对多：R8 到了 2990，R9 还没到。
  const split = [oneToOne[0], repairRow({ no: 'T1', side: 'in', ref: 'R8', type: '1对多', amount: 3000 }), repairRow({ no: 'T1', side: 'in', ref: 'R9', type: '1对多', amount: 4800 })];
  assert.deepEqual(missingOf(match({ transfers: [transferRow({ no: 'T1' })], repairs: split, bank: [out('A', 'RO')], buyers: [into('B', 'R8', 2990)] })), [['T1', 'mismatch', 'UBS-LU', '3000'], ['T1', 'row-absent', 'UBS-LU', '4800']]);
  // 同一个 Reference 的两笔只到一笔，金额正好是其中一笔：那一笔不算缺。
  const same = [oneToOne[0], repairRow({ no: 'T1', side: 'in', ref: 'R9', type: '1对多', amount: 3000 }), repairRow({ no: 'T1', side: 'in', ref: 'R9', type: '1对多', amount: 4800 })];
  const half = match({ transfers: [transferRow({ no: 'T1' })], repairs: same, bank: [out('A', 'RO')], buyers: [into('B', 'R9', 3000)] });
  assert.deepEqual([half.of('B').reason, missingOf(half), half.counted], ['transfer-mismatch', [['T1', 'row-absent', 'UBS-LU', '4800']], ['B']]);
});

test('单号还对得上别人发起的单、收款轧差成反方向的净额：列出来，不给建议值', () => {
  const merged = (amount) => match({ transfers: [transferRow({ no: 'T1' }), transferRow({ no: 'T2', pay: 'DB-US' })], repairs: ['T1', 'T2'].map((no) => repairRow({ no, side: 'in', ref: 'RI', type: '多对1' })), bank: [into('B', 'RI', amount)] }).of('B');
  assert.equal(merged(15600).reason, 'no-initiator');
  assert.deepEqual([merged(15590).reason, merged(15590).owed.fxChannel], ['transfer-mismatch', '']);
  assert.match(merged(15590).owed.text, /调拨单 T1 的收款由你作为发起方回填；这个单号还对得上不由你回填的调拨单 T2/);
  // 收款是轧差合并，UBS-LU 那一行是反方向的净额。
  const net = match({ transfers: [transferRow({ no: 'T1' })], repairs: [oneToOne[0], repairRow({ no: 'T1', side: 'in', ref: 'N', type: '多对1（轧差合并）' })], bank: [out('A', 'RO')],
    buyers: [bankRow({ biz: 'N1', recon: 'N', debit: 2200, channel: 'UBS', region: 'LU', currency: 'HKD', type: 'FundTransfer-out' })] });
  assert.deepEqual([net.of('N1').reason, net.of('N1').mine, net.of('N1').owed.fxChannel, net.missing], ['netting', true, '', []]);
});

test('单号也是某张本身有问题的单的：Reference、主对账Id 都不用来找流水，单号对得上的列入待确认', () => {
  // T2 同一订单号有两份不同的内容，它的单号与 T1 相同，说不准流水是哪一张的。
  const bad = (main = '') => [transferRow({ no: 'T2', main }), transferRow({ no: 'T2', main, out: ['USD', 999] })];
  const unsure = [false, 'pending', 'order-problem', ''];
  const byReference = match({ transfers: [transferRow({ no: 'T1' }), ...bad()], repairs: [...oneToOne, repairRow({ no: 'T2', side: 'out', ref: 'RO' })], bank: [out('A', 'RO'), into('B', 'RI')] });
  assert.deepEqual([byReference.brief('A'), byReference.brief('B')], [unsure, FX()]);
  const byMainId = match({ transfers: [transferRow({ no: 'T1', main: 'M1' }), ...bad('M1')], repairs: [oneToOne[0]], bank: [out('A', 'RO'), into('B', 'M1')] });
  assert.deepEqual([byMainId.brief('A'), byMainId.brief('B')], [FX(), unsure]);
});

test('没对上的收款：渠道对得上的单优先，建议值按它给', () => {
  const result = match({ transfers: [transferRow({ no: 'T1', main: 'M1' }), transferRow({ no: 'T2', main: 'M1', pay: 'SCB-GB', recv: 'HSBC-SG' })], bank: [into('B', 'M1', 7790)] });
  assert.deepEqual(result.of('B').owed, { text: '调拨单 T1 的收款由你作为发起方回填', fxChannel: 'FX-HSBC' });
});

test('重复到账：只有这个单号已经对上了才算；金额与已对上的那一行相同也算', () => {
  // 1对多：R8 的 3000 已对上，R9 又来一行 3000。R9 还没找到，不是重复。
  const split = [oneToOne[0], repairRow({ no: 'T1', side: 'in', ref: 'R8', type: '1对多', amount: 3000 }), repairRow({ no: 'T1', side: 'in', ref: 'R9', type: '1对多', amount: 4800 })];
  const half = match({ transfers: [transferRow({ no: 'T1' })], repairs: split, bank: [out('A', 'RO')], buyers: [into('B', 'R8', 3000), into('C', 'R9', 3000)] });
  assert.deepEqual([half.brief('B'), half.of('C').reason, half.of('C').owed.fxChannel], [FX(), 'transfer-mismatch', 'FX-HSBC']);
  // 多对1：两张单合成的一行 15600 已由主对账Id 不同的 Reference 对上，同一行又来一次，与哪张单的金额都不同。
  const nos = ['T1', 'T2'];
  const merged = match({ transfers: nos.map((no) => transferRow({ no, main: 'M1' })), repairs: nos.map((no) => repairRow({ no, side: 'in', ref: 'RI', type: '多对1' })), bank: [into('B', 'RI', 15600), into('C', 'M1', 15600)] });
  assert.deepEqual([merged.brief('B'), merged.of('C').reason], [FX(), 'already-matched']);
});

test('买入方检查：付款不在本次对账单里的不查；用主对账Id 对上的不算缺；付款不在的单也占着它对上的那一行', () => {
  const plain = [transferRow({ no: 'T1', main: 'M1' })];
  // 付款那一行（金额差 10）只在补导的对账单里；收款渠道里记在 Debit 的 FundTransfer-in 不是付款。
  assert.deepEqual(match({ transfers: plain, repairs: oneToOne, buyers: [out('A', 'RO', 990)] }).missing, []);
  const odd = bankRow({ biz: 'X', recon: 'M1', debit: 7800, channel: 'UBS', region: 'LU', currency: 'HKD', type: 'FundTransfer-in' });
  assert.deepEqual(match({ transfers: plain, bank: [odd] }).missing, []);
  // 渠道与收款银行不一致：要待确认，但这一笔到了。
  const elsewhere = match({ transfers: plain, repairs: [oneToOne[0]], bank: [out('A', 'RO')], buyers: [into('B', 'M1', 7800, { channel: 'DB', region: 'US' })] });
  assert.deepEqual([elsewhere.of('B').reason, elsewhere.missing], ['bank-mismatch', []]);
  // 1对多：整笔用主对账Id 对上，不再逐笔要；已经用 Reference 对上一笔的，其余的只认自己的 Reference。
  const split = [oneToOne[0], repairRow({ no: 'T1', side: 'in', ref: 'R8', type: '1对多', amount: 3000 }), repairRow({ no: 'T1', side: 'in', ref: 'R9', type: '1对多', amount: 4800 })];
  const whole = match({ transfers: plain, repairs: split, bank: [out('A', 'RO')], buyers: [into('B', 'M1')] });
  assert.deepEqual([whole.brief('B'), whole.missing], [FX(), []]);
  const rest = match({ transfers: plain, repairs: split, bank: [out('A', 'RO')], buyers: [into('B', 'R8', 3000), into('C', 'M1', 4800)] });
  assert.deepEqual([missingOf(rest), rest.missing[0].rule.mainIds, rest.counted], [[['T1', 'row-absent', 'UBS-LU', '4800']], [], []]);
  // T2 的付款不在本次对账单里，共用的那一行仍可能是它的；T1 自己的收款差 10，照样要核对。
  const shared = match({ transfers: [...plain, transferRow({ no: 'T2', main: 'M1' })], repairs: oneToOne, bank: [out('A', 'RO'), into('IN1', 'M1'), into('IN2', 'RI', 7790)] });
  assert.deepEqual(missingOf(shared), [['T1', 'mismatch', 'UBS-LU', '7800']]);
  // 设为不校验、单号相同，但渠道、币种都是付款的（付款退回）：不是这一笔。
  const back = into('S', 'M1', 1000, { channel: 'HSBC', region: 'SG', currency: 'USD', type: 'Inbound' });
  assert.deepEqual(missingOf(match({ transfers: plain, repairs: oneToOne, bank: [out('A', 'RO'), back], skip: ['S'] })), [['T1', 'channel-absent', 'UBS-LU', '7800']]);
});
