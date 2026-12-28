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

// 按运行时的做法把几张表凑到一起找流水。skip：设为不校验的 BizId。返回 { of(bizId) → 结论, missing, claims, orders, counted, links(单号) }；
// counted：没有对上、但已经算到某一笔收款上的流水。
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
  // 填这个换汇渠道，说的是单号对得上的哪几张单（allotFilled 的 named、isPooled）；合用一行的只算币种与流水相同的。
  const namedBy = (no, fxChannel, currency) => {
    const links = T.namedOrders(outcome.linksOf(no).filter((link) => link.direction === DIRECTION.CREDIT).map((link) => ({ ...link, shared: link.shared && link.currency === currency, fx: outcome.fills.get(link.orderNo) })), fxChannel);
    return { named: [...new Set(links.map((link) => link.orderNo))], isPooled: links.some(({ shared }) => shared) };
  };
  return { orders, missing: outcome.missing, idle: outcome.idle, linksOf: outcome.linksOf, namedBy, links: (no) => [...new Set(outcome.linksOf(no).map((item) => `${item.orderNo}|${item.direction}`))].sort(), counted: outcome.arrived.flatMap((item) => item.flows).filter((flow) => !byBiz.get(flow.bizId).matched).map((flow) => flow.bizId).sort(), arrived: outcome.arrived, claims: outcome.claims.map(({ flow, orderNo, direction }) => `${flow.bizId}|${orderNo}|${direction}`).sort(), of: (bizId) => byBiz.get(bizId),
    brief: (bizId) => { const verdict = byBiz.get(bizId); return verdict ? [verdict.matched, verdict.kind, verdict.reason, verdict.fxChannel] : null; } };
}
const out = (biz, recon, debit = 1000, extra = {}) => bankRow({ biz, recon, debit, ...extra });
const into = (biz, recon, credit = 7800, extra = {}) => bankRow({ biz, recon, credit, channel: 'UBS', region: 'LU', currency: 'HKD', type: 'FundTransfer-in', ...extra });
const FX = (fxChannel = 'FX-HSBC') => [true, 'fx', '', fxChannel];
const oneToOne = [repairRow({ no: 'T1', side: 'out', ref: 'RO' }), repairRow({ no: 'T1', side: 'in', ref: 'RI' })];
const splitIn = (no, parts) => parts.map(([ref, amount]) => repairRow({ no, side: 'in', ref, type: '1对多', amount }));
const amountsLeft = (result) => result.missing.map((item) => [item.orderNo, item.status, item.amount]);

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

test('比金额：一律加上手续费，没有手续费的就是发生额；只有发生额相等的不算对上，写明差的是手续费；都不等的列出差额', () => {
  const read = (debit, fee) => match({ transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank: [out('A', 'RO', debit, { fee })] }).of('A');
  assert.deepEqual([read(995, 5).kind, read(1005, -5).kind], ['fx', 'fx']);
  assert.match(read(995, 5).basis, /金额 1000 与流水相等（已加手续费）/);
  for (const fee of [undefined, 0]) { assert.equal(read(1000, fee).kind, 'fx'); assert.doesNotMatch(read(1000, fee).basis, /手续费/); }
  const gross = read(1000, 5);
  assert.deepEqual([gross.matched, gross.kind, gross.reason, gross.fxChannel], [false, 'pending', 'transfer-fee', '']);
  assert.match(gross.basis, /^Reference RO：调拨单 T1 合计 1000，流水 1 行合计 1005（已加手续费，发生额 1000），差 5，差的是手续费$/);
  const off = read(990, 5);
  assert.deepEqual([off.matched, off.reason], [false, 'transfer-mismatch']);
  assert.match(off.basis, /^Reference RO：调拨单 T1 合计 1000，流水 1 行合计 995（已加手续费，发生额 990），差 5$/);
});

test('差的是手续费：单号是主对账Id 的，渠道也相同、是整笔的才算；收款照样给建议值，列为金额不符，人工填好就抵掉', () => {
  const transfer = transferRow({ no: 'T1', main: 'M1' });
  const run = (tables) => match({ transfers: [transfer], ...tables });
  const rows = [into('B', 'M1', 7800, { fee: 3 })];
  const one = run({ bank: [out('A', 'M1', 1000, { fee: 5 }), ...rows] });
  assert.deepEqual([one.brief('A'), one.brief('B'), one.claims], [[false, 'pending', 'transfer-fee', ''], [false, 'pending', 'transfer-fee', ''], []]);
  assert.match(one.of('A').basis, /^单号 M1 是调拨单 T1 的主对账Id，渠道、方向、币种都相同，差的是手续费：流水是出 1005 USD（已加手续费，发生额 1000），调拨单 T1 付 1000 USD$/);
  assert.deepEqual([one.of('B').owed, amountsLeft(one), leftAfter(one, ['B'], rows)], [{ text: '调拨单 T1 的收款由你作为发起方回填', fxChannel: 'FX-HSBC' }, [['T1', 'mismatch', '7800']], []]);
  assert.match(one.missing[0].note, /单号相同的流水：B（7803 HKD，已加手续费，发生额 7800）/);
  // 手续费认不出、加上后为负的也算；渠道、币种不同的不是。
  for (const fee of ['abc', -2000]) assert.match(run({ bank: [out('A', 'M1', 1000, { fee })] }).of('A').basis, /差的是手续费：流水是出 1000 USD（Extra Fee 认不出，或加上后为负），调拨单 T1 付 1000 USD$/);
  for (const extra of [{ channel: 'DB', region: 'US' }, { currency: 'EUR' }]) assert.equal(run({ bank: [out('A', 'M1', 1000, { fee: 5, ...extra })] }).of('A').reason, 'transfer-mismatch');
  // 已经有两行正好相等、分不清是哪一行的，第三行没对上不是手续费的事；已经对上一行的，是重复。
  const third = run({ bank: [out('A', 'M1'), out('A2', 'M1'), out('A3', 'M1', 1000, { fee: 5 })] });
  assert.deepEqual(['A', 'A2', 'A3'].map((biz) => third.of(biz).reason), ['main-id-multiple', 'main-id-multiple', 'transfer-mismatch']);
  const second = run({ bank: [out('A', 'M1'), out('A3', 'M1', 1000, { fee: 5 })] }).of('A3');
  assert.deepEqual([second.reason, second.basis], ['already-matched', '调拨单 T1 的付款 1000 USD 已经对上流水 A，这一行多出来，请核对是否重复']);
  // 两张单共用主对账Id，一行对上了，另一行多半是另一张的。
  const pair = match({ transfers: [transfer, transferRow({ no: 'T2', main: 'M1' })], bank: [out('A', 'M1'), out('A3', 'M1', 1000, { fee: 5 })] });
  assert.deepEqual(['A', 'A3'].map((biz) => pair.of(biz).reason), ['', 'transfer-fee']);
  // 另一张已经用自己的 Reference 对上、金额又相同：可能是它的重复，也可能是没对上的这一张差手续费，两种都写出来。
  const either = match({ transfers: [transfer, transferRow({ no: 'T2', main: 'M1' })], repairs: [repairRow({ no: 'T2', side: 'out', ref: 'RO2' })], bank: [out('A', 'RO2'), out('A3', 'M1', 1000, { fee: 5 })] });
  assert.equal(either.of('A3').reason, 'already-matched');
  assert.match(either.of('A3').basis, /^调拨单 T2 的付款 1000 USD 已经对上流水 A，这一行多出来，请核对是否重复；也可能是另一张单的：单号 M1 是调拨单 T1 的主对账Id，渠道、方向、币种都相同，差的是手续费：流水是出 1005 USD（已加手续费，发生额 1000），调拨单 T1 付 1000 USD$/);
  // 1对多 只对上一部分的，其余几笔写主对账Id 到账，本来就不自动算：原因不变，依据里写出两种金额。
  const partly = run({ repairs: [oneToOne[0], ...splitIn('T1', [['R8', 3000], ['R9', 4800]])], bank: [out('A', 'RO')], buyers: [into('B', 'R8', 3000), into('C', 'M1', 4800, { fee: 5 })] });
  assert.deepEqual([partly.of('C').reason, amountsLeft(partly)], ['transfer-mismatch', [['T1', 'mismatch', '4800']]]);
  assert.match(partly.of('C').basis, /还差 4800 HKD；这一行 4805 HKD（已加手续费，发生额 4800），没有自动算上$/);
  const due = run({ repairs: [oneToOne[0], ...splitIn('T1', [['R8', 3000], ['R9', 4800]])], bank: [out('A', 'RO')], buyers: [into('B', 'R8', 3000), into('C', 'M1', 7800, { fee: -3000 })] });
  assert.deepEqual([due.of('C').reason, due.missing], ['transfer-mismatch', []], '加上手续费正好是还差的那一笔');
});

test('差的是手续费：用 Reference 的看一组的合计；没有算进合计的行不是这个原因', () => {
  // 两张单合成一行付款，手续费另记。
  const joined = [['T1', 1000], ['T2', 500]].map(([no, amount]) => [transferRow({ no, out: ['USD', amount] }), repairRow({ no, side: 'out', ref: 'G1', type: '多对1', amount })]);
  const rows = (...bank) => match({ transfers: joined.map(([row]) => row), repairs: joined.map(([, row]) => row), bank });
  const many = rows(out('A', 'G1', 900, { fee: 1 }), out('B', 'G1', 600));
  assert.deepEqual(['A', 'B'].map((biz) => many.of(biz).reason), ['transfer-fee', 'transfer-fee']);
  assert.match(many.of('B').basis, /^Reference G1：调拨单 T1、T2 合计 1500，流水 2 行合计 1501（已加手续费，发生额 1500），差 1，差的是手续费$/);
  // C 在别的渠道、又不是调拨的，不进合计，差的不是手续费。它的单号也是 T3 的主对账Id，才列出来。
  const apart = { channel: 'DB', region: 'US', type: 'outbound' };
  const other = match({ transfers: [...joined.map(([row]) => row), transferRow({ no: 'T3', main: 'G1', pay: 'DB-US', out: ['USD', 1400] })], repairs: joined.map(([, row]) => row), bank: [out('A', 'G1', 1500, { fee: 1 }), out('C', 'G1', 1500, apart)] });
  assert.deepEqual([other.of('A').reason, other.of('C').reason], ['transfer-fee', 'transfer-mismatch']);
});

test('用 Reference 的几行只差手续费，那张单却已经用主对账Id 对上别的流水：可能重复，不给建议值；说的是同一张单的，不写成也可能是另一张', () => {
  const T1 = transferRow({ no: 'T1', main: 'M1' });
  const paid = match({ transfers: [T1], repairs: oneToOne, bank: [out('A', 'M1'), out('C', 'RO', 600, { fee: 5 }), out('D', 'RO', 400)] });
  assert.deepEqual(['A', 'C', 'D'].map((biz) => paid.brief(biz)), [FX(), [false, 'pending', 'already-matched', ''], [false, 'pending', 'already-matched', '']]);
  assert.equal(paid.of('C').basis, 'Reference RO：调拨单 T1 合计 1000，流水 2 行合计 1005（已加手续费，发生额 1000），差 5，差的是手续费；调拨单 T1 的付款 1000 USD 已经对上流水 A，请核对是否重复');
  // 多对1 的收款：T1 的已经到了，两张单合起来的一行又来。
  const both = ['T1', 'T2'].map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` }));
  const joined = [['T1', 7800], ['T2', 5000]].map(([no, amount]) => repairRow({ no, side: 'in', ref: 'G1', type: '多对1', amount }));
  const received = match({ transfers: [T1, transferRow({ no: 'T2', main: 'M2', into: ['HKD', 5000] })], repairs: [...both, ...joined], bank: [out('P1', 'RO-T1'), out('P2', 'RO-T2')], buyers: [into('A', 'M1'), into('X', 'G1', 12800, { fee: 5 })] });
  assert.deepEqual([received.of('X').reason, received.of('X').owed.fxChannel, amountsLeft(received)], ['already-matched', '', [['T2', 'mismatch', '5000']]]);
  assert.match(received.of('X').basis, /差的是手续费；调拨单 T1 的收款 7800 HKD 已经对上流水 A，请核对是否重复$/);
  // 只来了一行、只有发生额等于其中一张的：是那一张的，差的是手续费；另一张一行都没有，不写成两张合用这一行。
  const alone = match({ transfers: [T1, transferRow({ no: 'T2', main: 'M2', into: ['HKD', 5000] })], repairs: [...both, ...joined], bank: [out('P1', 'RO-T1'), out('P2', 'RO-T2')], buyers: [into('X', 'G1', 5000, { fee: 5 })] });
  assert.deepEqual(amountsLeft(alone), [['T1', 'row-absent', '7800'], ['T2', 'mismatch', '5000']]);
  // 只有一张单：是它的重复，没有另一张。真有另一张没对上、只差手续费的才写。
  const [again, twice] = [[out('A', 'M1'), out('X', 'RO', 1000, { fee: 5 })], [out('P', 'RO'), into('A', 'M1'), into('X', 'RI', 7800, { fee: 5 })]].map((bank) => match({ transfers: [T1], repairs: oneToOne, bank }).of('X'));
  assert.deepEqual([again, twice].map(({ reason, basis }) => [reason, basis]), [['already-matched', '调拨单 T1 的付款 1000 USD 已经对上流水 A，这一行多出来，请核对是否重复'],
    ['already-matched', '调拨单 T1 的收款 7800 HKD 已经对上流水 A，这一行多出来，请核对是否重复']]);
  const other = match({ transfers: [transferRow({ no: 'T1', main: 'R1' }), transferRow({ no: 'T2', main: 'M2' })], repairs: [repairRow({ no: 'T2', side: 'out', ref: 'R1' })], bank: [out('A', 'M2'), out('X', 'R1', 1000, { fee: 5 })] }).of('X');
  assert.match(other.basis, /^调拨单 T2 的付款 1000 USD 已经对上流水 A，这一行多出来，请核对是否重复；也可能是另一张单的：单号 R1 是调拨单 T1 的主对账Id，.*差的是手续费：/);
});

test('1对多 还没到的那一笔写主对账Id 到账、又带手续费：写明还差多少，不说成重复，也不说成另一张单差手续费；两种都可能的都写出来', () => {
  const splitOut = (no, parts) => parts.map(([ref, amount]) => repairRow({ no, side: 'out', ref, type: '1对多', amount }));
  const T1 = transferRow({ no: 'T1', main: 'M1' });
  // 与已经到了的那一笔同额，只差手续费。
  const paid = match({ transfers: [T1], repairs: splitOut('T1', [['O1', 500], ['O2', 500]]), bank: [out('A', 'O1', 500), out('X', 'M1', 500, { fee: 5 })] }).of('X');
  assert.deepEqual([paid.reason, paid.basis], ['transfer-mismatch', '单号 M1 是调拨单 T1 的主对账Id。这张单的付款是 1对多，已经用 Reference 对上一部分，还差 500 USD；这一行 505 USD（已加手续费，发生额 500），没有自动算上']);
  const rows = [into('B', 'R8', 3900), into('X', 'M1', 3900, { fee: 5 })];
  const received = match({ transfers: [T1], repairs: [oneToOne[0], ...splitIn('T1', [['R8', 3900], ['R9', 3900]])], bank: [out('A', 'RO')], buyers: rows });
  assert.deepEqual([received.of('X').reason, received.of('X').owed.fxChannel, amountsLeft(received), leftAfter(received, ['X'], rows)], ['transfer-mismatch', 'FX-HSBC', [['T1', 'mismatch', '3900']], []]);
  // 加上手续费正好是 T3 还差的那一笔，发生额碰巧等于 T2：先看加上手续费的。收款算 T3 的，缺的是 T2。
  const due = match({ transfers: [transferRow({ no: 'T2', main: 'M1', out: ['USD', 995] }), transferRow({ no: 'T3', main: 'M1', out: ['USD', 1800] })], repairs: splitOut('T3', [['O1', 800], ['O2', 1000]]), bank: [out('A', 'O1', 800), out('X', 'M1', 995, { fee: 5 })] }).of('X');
  assert.equal(due.reason, 'transfer-mismatch');
  assert.match(due.basis, /^单号 M1 是调拨单 T3 的主对账Id。.*还差 1000 USD；这一行 1000 USD（已加手续费，发生额 995），没有自动算上；也可能是另一张单的：单号 M1 是调拨单 T2 的主对账Id，.*差的是手续费：/);
  const into3 = match({ transfers: [transferRow({ no: 'T2', main: 'M1', into: ['HKD', 4795] }), transferRow({ no: 'T3', main: 'M1' })], repairs: [...['T2', 'T3'].map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` })), ...splitIn('T3', [['R8', 3000], ['R9', 4800]])],
    bank: [out('P2', 'RO-T2'), out('P3', 'RO-T3')], buyers: [into('B', 'R8', 3000), into('X', 'M1', 4795, { fee: 5 })] });
  assert.deepEqual([into3.of('X').reason, into3.counted, amountsLeft(into3)], ['transfer-mismatch', ['X'], [['T2', 'row-absent', '4795']]]);
  // 没有手续费：是 T1 的重复，还是 T2 还没到的那一笔，两种都写。
  const plain = match({ transfers: [T1, transferRow({ no: 'T2', main: 'M1', out: ['USD', 1500] })], repairs: [oneToOne[0], ...splitOut('T2', [['O2', 500], ['O3', 1000]])], bank: [out('A', 'RO'), out('B', 'O2', 500), out('X', 'M1', 1000)] }).of('X');
  assert.deepEqual([plain.reason, plain.basis], ['already-matched', '调拨单 T1 的付款 1000 USD 已经对上流水 A，这一行多出来，请核对是否重复；也可能是还没到的那一笔：单号 M1 是调拨单 T2 的主对账Id。这张单的付款是 1对多，已经用 Reference 对上一部分，还差 1000 USD；这一行 1000 USD，没有自动算上']);
});

test('没对上的一行点名哪张单、归哪个原因：先看加上手续费的金额，再看发生额；手续费不是唯一原因的不归到手续费一类', () => {
  const splitOut = (no, parts) => parts.map(([ref, amount]) => repairRow({ no, side: 'out', ref, type: '1对多', amount }));
  const paying = (no, main, amount, extra) => transferRow({ no, main, out: ['USD', amount], ...extra });
  const lastOf = (transfers, repairs, ...bank) => { const { reason, basis } = match({ transfers, repairs, bank }).of('X'); return [reason, basis]; };
  const T3 = [paying('T3', 'M1', 1500), splitOut('T3', [['O3', 500], ['O4', 1000]]), out('B', 'O3', 500)];
  const due = (text) => `单号 M1 是调拨单 T3 的主对账Id。这张单的付款是 1对多，已经用 Reference 对上一部分，还差 1000 USD；这一行 ${text}，没有自动算上`;
  // 两张 1对多 各像一种金额：写加上手续费相等的那一张。
  assert.deepEqual(lastOf([paying('T2', 'M1', 1495), T3[0]], [...splitOut('T2', [['O1', 500], ['O2', 995]]), ...T3[1]], out('A', 'O1', 500), T3[2], out('X', 'M1', 995, { fee: 5 })), ['transfer-mismatch', due('1000 USD（已加手续费，发生额 995）')]);
  // 另一张是整笔：没有手续费的写金额都相同，有手续费的写差的是手续费，都不归到手续费一类。
  const whole = (text) => `；也可能是另一张单的：单号 M1 是调拨单 T2 的主对账Id，渠道、方向、币种${text}，调拨单 T2 付 1000 USD`;
  const both = [[paying('T2', 'M1', 1000), T3[0]], T3[1], T3[2]];
  assert.deepEqual(lastOf(...both, out('X', 'M1', 1000)), ['transfer-mismatch', `${due('1000 USD')}${whole('、金额都相同：流水是出 1000 USD')}`]);
  assert.deepEqual(lastOf(...both, out('X', 'M1', 1000, { fee: 5 })), ['transfer-mismatch', `${due('1005 USD（已加手续费，发生额 1000）')}${whole('都相同，差的是手续费：流水是出 1005 USD（已加手续费，发生额 1000）')}`]);
  // 1对多 在别的渠道付款的，不是它的；说的是同一张单的，不写成另一张。
  const away = { channel: 'SCB', region: 'GB' };
  assert.equal(lastOf([paying('T2', 'M1', 1000), paying('T3', 'M1', 1500, { pay: 'SCB-GB' })], T3[1], out('B', 'O3', 500, away), out('X', 'M1', 1000, { fee: 5 }))[0], 'transfer-fee');
  assert.deepEqual(lastOf([T3[0]], T3[1], T3[2], out('X', 'M1', 1500, { fee: -500 })), ['transfer-mismatch', due('1000 USD（已加手续费，发生额 1500）')]);
  // 用 Reference 的一组只差手续费，但其中一行归了别的单，或一张单已经对上其中一行：不只是手续费的事，也不是重复。
  const given = lastOf([transferRow({ no: 'T1' }), paying('T3', 'RO', 400)], [oneToOne[0]], out('A', 'RO', 400), out('X', 'RO', 600, { fee: 5 }));
  assert.deepEqual([given[0], /差的是手续费；其中流水 A 已经算给调拨单 T3$/.test(given[1])], ['transfer-mismatch', true]);
  const joined = [['T1', 'G1', 1000], ['T2', 'M2', 500]];
  const placed = lastOf(joined.map((args) => paying(...args)), joined.map(([no, , amount]) => repairRow({ no, side: 'out', ref: 'G1', type: '多对1', amount })), out('A', 'G1', 1000), out('X', 'G1', 500, { fee: 5 }));
  assert.deepEqual([placed[0], /差的是手续费；调拨单 T1 的付款 1000 USD 已经对上流水 A$/.test(placed[1])], ['transfer-mismatch', true]);
  // 两张单共用主对账Id、只先对上一行的，写出是哪一行；已经有两行分不清的，写出那两行。
  assert.match(lastOf(['T1', 'T2'].map((no) => paying(no, 'M1', 1000)), [], out('A', 'M1'), out('X', 'M1', 1000, { fee: 5 }))[1], /调拨单 T1、T2 的主对账Id，.*差的是手续费：.*；流水 A 已经先对上其中一张$/);
  assert.equal(lastOf([paying('T1', 'M1', 1000)], [], out('A', 'M1'), out('A2', 'M1'), out('X', 'M1', 1000, { fee: 5 }))[1],
    '调拨单 T1 的付款 1000 USD 已经对上不止一行、分不清是哪一行：A、A2；这一行 1005 USD（已加手续费，发生额 1000），单号也相同，差的是手续费');
});

test('用 Reference 找到、渠道与订单不同又差手续费的：写明渠道不符，不归到手续费一类；由我发起的，在哪个渠道、哪一份对账单里都列出来，填好能抵掉', () => {
  const T1 = transferRow({ no: 'T1' });
  const away = { channel: 'DB', region: 'US' };
  const rows = [into('X', 'RI', 7800, { fee: 5, ...away })];
  const received = match({ transfers: [T1], repairs: oneToOne, bank: [out('P', 'RO')], buyers: rows });
  assert.deepEqual([received.of('X').reason, received.of('X').mine, received.of('X').owed.fxChannel, amountsLeft(received), leftAfter(received, ['X'], rows)], ['transfer-mismatch', true, '', [['T1', 'mismatch', '7800']], []]);
  assert.match(received.of('X').basis, /差 5，差的是手续费；渠道不符：流水的渠道是「DB-US」，调拨单 T1 的清结算收款银行是「UBS-LU」$/);
  // 主对账Id 的收款也一样；补导的里照样列出来。
  const main = match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], repairs: [oneToOne[0]], bank: [out('P', 'RO')], buyers: [into('X', 'M1', 7800, { fee: 5, ...away })] });
  assert.deepEqual([main.of('X')?.reason, main.of('X')?.mine, amountsLeft(main)], ['transfer-mismatch', true, [['T1', 'mismatch', '7800']]]);
  // 那个渠道另有别人的单：照样列出来。那一行正好是另一张单的，不算 T1 的。
  const [paidT1, paidT2] = ['T1', 'T2'].map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` }));
  const T1M = transferRow({ no: 'T1', main: 'M1' });
  const theirs = match({ transfers: [T1M, transferRow({ no: 'T9', main: 'M1', pay: 'UBS-LU', recv: 'DB-US', into: ['HKD', 5000] })], repairs: [paidT1], bank: [out('P', 'RO-T1')], buyers: [into('X', 'M1', 7800, { fee: 5, ...away })] });
  assert.deepEqual([theirs.of('X')?.reason, theirs.of('X')?.mine, amountsLeft(theirs)], ['transfer-mismatch', true, [['T1', 'mismatch', '7800']]]);
  const taken = match({ transfers: [T1M, transferRow({ no: 'T2', main: 'M1', recv: 'DB-US', into: ['HKD', 7805] })], repairs: [paidT1, paidT2, repairRow({ no: 'T2', side: 'in', ref: 'RI2', amount: 7805 })], bank: [out('P1', 'RO-T1'), out('P2', 'RO-T2')],
    buyers: [into('Z', 'RI2', 7805, away), into('X', 'M1', 7800, { fee: 5, ...away })] });
  assert.deepEqual([taken.of('X').reason, amountsLeft(taken)], ['already-matched', [['T1', 'channel-absent', '7800']]]);
  // 付款从别人的渠道付出，收款已经到了：不列缺，付款那一行也要列出来。
  const paid = match({ transfers: [T1], repairs: oneToOne, bank: [out('P', 'RO', 1000, { fee: 5, channel: 'UBS', region: 'LU' }), into('X', 'RI')] });
  assert.deepEqual([paid.of('P').reason, paid.of('P').mine, paid.missing], ['transfer-mismatch', true, []]);
  assert.match(paid.of('P').basis, /差的是手续费；渠道不符：流水的渠道是「UBS-LU」，调拨单 T1 的清结算付款银行是「HSBC-SG」$/);
  // 收款账户名取不出开户地的，核对不了渠道。
  const unnamed = match({ transfers: [transferRow({ no: 'T1', 收款账户名: '主体' })], repairs: oneToOne, bank: [out('P', 'RO'), into('X', 'RI', 7800, { fee: 5 })] }).of('X');
  assert.deepEqual([unnamed.reason, /差的是手续费；调拨单 T1 的收款账户名取不出开户地，核对不了渠道$/.test(unnamed.basis)], ['transfer-mismatch', true]);
});

test('没有算进一组合计的那一行，写它自己的单号与金额，不照抄那一组的；本次与补导的里样样相同的收款一起算分不清', () => {
  const joined = [['T1', 900], ['T2', 300]].map(([no, amount]) => [transferRow({ no, out: ['USD', amount] }), repairRow({ no, side: 'out', ref: 'G8', type: '多对1', amount })]);
  const T3 = transferRow({ no: 'T3', main: 'G8', pay: 'SCB-GB', out: ['USD', 1100] });
  for (const bank of [[], [out('A', 'G8', 1200)], [out('A', 'G8', 1200, { fee: 2 })]]) {
    const { basis } = match({ transfers: [...joined.map(([row]) => row), T3], repairs: joined.map(([, row]) => row), bank: [...bank, out('C', 'G8', 1200, { channel: 'SCB', region: 'GB', type: 'outbound' })] }).of('C');
    assert.equal(basis, '单号 G8 对得上调拨单 T1、T2、T3，方向、币种或金额不符：流水是出 1200 USD，调拨单 T3 付 1100 USD、收 7800 HKD');
  }
  const unclear = match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], repairs: [oneToOne[0]], bank: [out('P', 'RO'), into('A1', 'M1'), into('A2', 'M1')], buyers: [into('X1', 'M1', 7795, { fee: 5 })] });
  assert.deepEqual(['A1', 'A2', 'X1'].map((biz) => [unclear.of(biz).reason, /对上 3 行/.test(unclear.of(biz).basis)]), Array(3).fill(['main-id-multiple', true]));
});

test('付款那一行算给哪张单：别人发起的、普通单也占着金额相等的那一行；1对多 写主对账Id 的几行是它自己的；两种金额都不等的才问由我发起的', () => {
  // 我的 T1 这次没有付款。F 是 T9 的付款，只差手续费。
  const T1 = transferRow({ no: 'T1', main: 'M9' });
  const UBSP = { channel: 'UBS', region: 'LU' };
  const theirs = [transferRow({ no: 'T9', main: 'M9', pay: 'UBS-LU', recv: 'DB-US', out: ['USD', 300], into: ['HKD', 2340] }), UBSP];
  const plain = [transferRow({ no: 'T9', main: 'M9', recv: 'DB-US', out: ['USD', 300], into: ['USD', 300] }), {}];
  const lacking = ([row, place], amount, extra) => amountsLeft(match({ transfers: [T1, row], bank: [out('F', 'M9', amount, { ...place, ...extra })] })).map(([no]) => no);
  for (const other of [theirs, plain]) {
    for (const [amount, extra] of [[300, {}], [298, { fee: 2 }], [300, { fee: 2 }], [300, { fee: 'N/A' }]]) assert.deepEqual(lacking(other, amount, extra), [], JSON.stringify([amount, extra]));
    assert.deepEqual(lacking(other, 290, {}), ['T1']);
  }
  // TA 的付款是 1对多，单号写主对账Id 的几行是它的，与它共用主对账Id 的 TB 没有付款。
  const TA = transferRow({ no: 'TA', main: 'M5' });
  const TB = transferRow({ no: 'TB', main: 'M5', pay: 'SCB-GB', out: ['USD', 5000], recv: 'DB-US', into: ['HKD', 43000] });
  const run = (parts, bank) => match({ transfers: [TA, TB], repairs: parts.map(([ref, amount]) => repairRow({ no: 'TA', side: 'out', ref, type: '1对多', amount })), bank, buyers: [into('IN', 'M5')] });
  const two = [['Q1', 700], ['Q2', 300]];
  const three = [['Q1', 400], ['Q2', 350], ['Q3', 250]];
  for (const [name, parts, bank] of [['一笔用 Reference', two, [out('A', 'Q1', 700), out('B', 'M5', 300)]], ['都写主对账Id', two, [out('A', 'M5', 700), out('B', 'M5', 300)]], ['一笔差手续费', two, [out('A', 'M5', 700, { fee: 4 }), out('B', 'M5', 300)]],
    ['余下的合成一行', three, [out('A', 'Q1', 400), out('B', 'M5', 600)]], ['余下的合成一行、差手续费', three, [out('A', 'Q1', 400), out('B', 'M5', 600, { fee: 4 })]]]) assert.deepEqual(run(parts, bank).missing, [], name);
  // 整笔到了的，不再按拆分占别的行：与其中一笔同额的 B 说不准是谁的，写在 TB 上。
  for (const extra of [{}, { fee: 5 }]) assert.deepEqual(run(two, [out('A', 'M5', 1000, extra), out('B', 'M5', 700)]).missing.map(({ orderNo, note }) => [orderNo, note]), [['TB', '付款流水 B 的单号对得上，还没有完全对上']], JSON.stringify(extra));
  // 多出来的一行说不准，照样问 TB。
  const more = run(two, [out('A', 'M5', 700), out('B', 'M5', 300), out('C', 'M5', 4990, { channel: 'SCB', region: 'GB' })]);
  assert.deepEqual([amountsLeft(more), more.missing[0].note.startsWith('付款流水 C 的单号对得上，还没有完全对上')], [[['TB', 'channel-absent', '43000']], true]);
});

test('同一张单还缺几笔的，只有发生额相等的那一行算它自己那一笔，不占走别的；几笔合成一行的也一样', () => {
  const run = (parts, buyers, more = {}) => match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], repairs: [oneToOne[0], ...splitIn('T1', parts)], bank: [out('A', 'RO')], buyers, ...more });
  const parts = [['R8', 4800], ['R9', 3000]];
  const one = [into('X', 'M1', 3000, { fee: 5 })];
  const found = run(parts, one);
  assert.deepEqual([amountsLeft(found), leftAfter(found, ['X'], one)], [[['T1', 'row-absent', '4800'], ['T1', 'mismatch', '3000']], [['T1', '4800']]]);
  // 发生额等于 4800、加上手续费等于 3000 的那一行，就是 3000 那一笔的，不缺。
  assert.deepEqual(amountsLeft(run(parts, [into('X', 'M1', 4800, { fee: -1800 })])), [['T1', 'row-absent', '4800']]);
  // 整笔 7800 合成一行：按各笔拆分列，两笔都写上这一行；填好就都抵掉。设为不校验的不这样算。
  const whole = [into('X', 'M1', 7800, { fee: 5 })];
  assert.deepEqual([amountsLeft(run(parts, whole)), leftAfter(run(parts, whole), ['X'], whole)], [[['T1', 'mismatch', '4800'], ['T1', 'mismatch', '3000']], []]);
  assert.deepEqual(run(parts, whole).missing.map((item) => /X（7805 HKD，已加手续费，发生额 7800）/.test(item.note)), [true, true]);
  assert.deepEqual(amountsLeft(run(parts, whole, { skip: ['X'] })), [['T1', 'skipped', '4800'], ['T1', 'row-absent', '3000']]);
  // 单号只是其中一笔的 Reference 的，说不准别的几笔到没到。
  const own = into('X', 'R8', 7800, { fee: 5 });
  assert.deepEqual(amountsLeft(run(parts, [own])), [['T1', 'mismatch', '4800'], ['T1', 'row-absent', '3000']]);
  assert.match(run(parts, [own, into('Y', 'R9', 100)]).missing[1].note, /单号相同的流水：Y（100 HKD）$/);
});

test('人工填好的行抵缺口：加上手续费就等于已经到了的那一笔的，只有发生额相等的缺口不抵；加上后正好等于缺口的可以抵', () => {
  // T1 收 7805，已经到了；T2 收 7800，还缺。
  const transfers = [transferRow({ no: 'T1', main: 'M1', into: ['HKD', 7805] }), transferRow({ no: 'T2', main: 'M1' })];
  const repairs = ['T1', 'T2'].map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` }));
  const result = match({ transfers, repairs, bank: ['T1', 'T2'].map((no) => out(no, `RO-${no}`)), buyers: [into('B', 'M1', 7805)] });
  assert.deepEqual(amountsLeft(result), [['T2', 'row-absent', '7800']]);
  const arrived = result.arrived.flatMap(({ receipts }) => receipts);
  assert.deepEqual(arrived.map(({ orderNo, amount }) => [orderNo, amount]), [['T1', '7805']]);
  const isFilled = (amount, fee) => {
    const columns = bankColumns(into('X', 'M1', amount, { fee }));
    const row = { reconId: 'M1', channelKey: identityKey('UBS', 'LU'), currency: 'HKD', currencyFits: true, amount: columns.amount, amountWithFee: columns.amountWithFee, fxChannel: 'FX-HSBC', ...result.namedBy('M1', 'FX-HSBC') };
    return T.allotFilled(result.missing, [row], arrived).size === 1;
  };
  assert.deepEqual([[7800], [7800, 3], [7790], [7805, -5]].map(([amount, fee]) => isFilled(amount, fee)), [true, true, true, true]);
  assert.deepEqual([[7805], [7800, 5], [7805, 3]].map(([amount, fee]) => isFilled(amount, fee)), [false, false, false], '重复到账');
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
  const status = (extra) => match({ ...base, bank: [out('A', 'RO')], ...extra }).missing.map((item) => [item.status, item.channelLabel, item.currency, item.amount, item.rule.references.join('/')]);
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
        // 轧差合并的是几张单的净额，按哪张填说不准；对上两行的，其中一行是多出来的。都标出来，不给建议值。
        assert.deepEqual([found.matched, found.reason, found.owed], [false, reason, ['netting', 'main-id-multiple'].includes(reason) ? { ...owed, fxChannel: '' } : owed], `${reason} ${JSON.stringify(Object.keys(rows))} ${paid.length}`);
      }
    }
  }
  // 出账那一行、已经对上的收款、发起方不是我的，都不标；补导的对账单里与我无关的行没有结论。
  const done = match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], repairs: oneToOne, bank: [out('A', 'RO', 990), into('B', 'RI'), into('C', 'M1', 5)] });
  assert.deepEqual(['A', 'C'].map((biz) => done.of(biz).owed), [null, null]);
  assert.equal(done.of('B').matched, true);
  const others = match({ transfers: [transferRow({ no: 'T1', pay: 'UBS-LU', recv: 'SCB-GB' })], repairs: oneToOne, bank: [into('B', 'RI', 5)], buyers: [into('C', 'RI', 6)] });
  assert.deepEqual([others.of('B').owed, others.of('C')], [null, undefined]);
  // 1对多还差一笔的，单号是那一笔的 Reference 或主对账Id 都算；两张单都由我发起、换汇渠道不同的，不给建议值。
  const split = [oneToOne[0], repairRow({ no: 'T1', side: 'in', ref: 'R1', type: '1对多', amount: 3000 }), repairRow({ no: 'T1', side: 'in', ref: 'R2', type: '1对多', amount: 4800 })];
  const part = match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], repairs: split, bank: [out('A', 'RO'), into('B', 'R1', 3000), into('C', 'R2', 4000), into('D', 'M1', 5)] });
  assert.deepEqual([part.of('C').owed, part.of('D').owed], [owed, owed]);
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
  assert.deepEqual(part.missing.map((item) => [item.amount, item.rule.references, item.note]), [['4800', ['R2'], '1对多 2 笔里的一笔']]);
  const both = match({ transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank: [out('A', 'RO'), into('B', 'RI', 7000)], buyers: [into('C', 'RI', 800)] });
  assert.deepEqual([both.brief('B'), both.brief('C')], [FX(), FX()]);
});

const missingOf = (result) => result.missing.map((item) => [item.orderNo, item.status, item.channelLabel, item.amount]);

test('付款那一行还在待确认的，照样查买入方流水', () => {
  const absent = [['T1', 'channel-absent', 'UBS-LU', '7800']];
  // 金额差 5；主对账Id 对上两行；轧差合并。
  const off = match({ transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank: [out('A', 'RO', 1005)] });
  assert.deepEqual([off.of('A').reason, missingOf(off)], ['transfer-mismatch', absent]);
  assert.match(off.missing[0].note, /付款流水 A 的单号对得上，还没有完全对上/);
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

// 人工填好 bizIds 这几行（FundType 填了，换汇渠道填 fxChannel）之后，还缺的单与金额。
const leftAfter = (result, bizIds, rows, fxChannel = 'FX-HSBC') => {
  const filled = rows.filter((cells) => bizIds.includes(bankColumns(cells).bizId)).map((cells) => {
    const { reconId, channel, region, currency, amount, amountWithFee } = bankColumns(cells);
    const currencyFits = result.linksOf(reconId).some((link) => link.direction === DIRECTION.CREDIT && link.currency === currency);
    return { reconId, channelKey: identityKey(channel, region), currency, currencyFits, amount, amountWithFee, fxChannel, ...result.namedBy(reconId, fxChannel, currency) };
  });
  const found = T.allotFilled([...result.missing, ...result.idle], filled); // 不问缺不缺的几笔也占着算给它的那一行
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
  // 几张单的付款渠道不同也一样：那一行只能填一个换汇渠道，到了就是都到了。
  const mixed = match({ transfers: [transfer, transferRow({ no: 'T2', main: 'M1', pay: 'SCB-GB' })], repairs: [...paid, ...merged], bank: [out('A', 'RO'), out('A2', 'RO2', 1000, { channel: 'SCB', region: 'GB' })], buyers: [into('B', 'RI', 15590)] });
  assert.deepEqual([mixed.missing.map((item) => item.rule.fxChannel), leftAfter(mixed, ['B'], [into('B', 'RI', 15590)])], [['FX-HSBC', 'FX-SCB'], []]);
  // 两张单共用主对账Id，T1 自己的 Reference 还有一行在待确认里：填好共用的那一行，抵的是 T2；两行都填好，两张都不缺。
  const waiting = [into('OWN', 'RI1', 7790), into('B', 'M1', 7780)];
  const turn = match({ transfers: shared, repairs: [...paid, repairRow({ no: 'T1', side: 'in', ref: 'RI1' })], bank: [out('A', 'RO'), out('A2', 'RO2')], buyers: waiting });
  assert.deepEqual([leftAfter(turn, [], waiting), leftAfter(turn, ['B'], waiting), leftAfter(turn, ['OWN', 'B'], waiting)], [[['T1', '7800'], ['T2', '7800']], [['T1', '7800']], []]);
  // 币种不同、听人工的那一行，金额正好与 T1 相等，也要让给币种、金额都相同的：它去抵 T2，两张都不缺。
  const filled = [into('X', 'M1', 7800, { currency: 'USD' }), into('Y', 'RI', 7800)];
  const two = match({ transfers: [transfer, transferRow({ no: 'T2', main: 'M1', into: ['HKD', 900] })], repairs: [...oneToOne, paid[1]], bank: [out('A', 'RO'), out('A2', 'RO2')] });
  assert.deepEqual([leftAfter(two, ['X'], filled), leftAfter(two, ['X', 'Y'], filled)], [[['T2', '900']], []]);
  // 不在收款渠道里的（付款退回、记成 FundTransfer-in 的）抵不了。
  const back = into('R', 'M1', 1000, { channel: 'HSBC', region: 'SG', currency: 'USD' });
  const returned = match({ transfers: [transfer], repairs: oneToOne, bank: [out('A', 'RO'), back] });
  assert.deepEqual([returned.missing[0].status, leftAfter(returned, ['R'], [back])], ['channel-absent', [['T1', '7800']]]);
});

test('填好的流水抵哪一笔：换汇渠道、金额、几笔合成一行、重复到账，与没否掉的流水先抵自己那一组', () => {
  // gap：缺的或到了的一笔收款；row：填好的一行。单号默认是主对账Id，渠道、币种默认相同。
  const gap = (orderNo, amount, rule = {}) => ({ orderNo, amount: String(amount), rule: { references: [], mainIds: ['M1'], channels: ['UBS'], currency: 'HKD', fxChannel: 'FX-HSBC', merged: false, own: false, asked: true, ...rule } });
  const row = (bizId, amount, extra = {}) => ({ bizId, reconId: 'M1', channelKey: 'UBS', currency: 'HKD', currencyFits: true, amount: String(amount), amountWithFee: null, fxChannel: 'FX-HSBC', ...extra });
  const show = (found) => Object.fromEntries([...found].map(([{ orderNo, amount }, { bizId }]) => [`${orderNo} ${amount}`, bizId]));
  // 填的说的是哪几张单，照各笔自己的规则认；others 是另外还有、不在缺口和已到的里面的单。
  const said = (row, needs) => {
    const links = T.namedOrders(needs.filter(({ rule }) => [...rule.references, ...rule.mainIds].includes(row.reconId)).map(({ orderNo, rule }) => ({ orderNo, fx: rule.fxChannel, shared: rule.merged && rule.references.includes(row.reconId) && rule.currency === row.currency })), row.fxChannel);
    return { named: links.map(({ orderNo }) => orderNo), isPooled: links.some(({ shared }) => shared) };
  };
  const filled = (needs, rows, arrived = [], others = []) => show(T.allotFilled(needs, rows.map((item) => ({ ...said(item, [...needs, ...arrived, ...others]), ...item })), arrived));
  // 同等时先给要问缺不缺的，再给没有自己流水的。
  assert.deepEqual(filled([gap('T1', 7800, { asked: false }), gap('T2', 7800, { own: true })], [row('X', 7800)]), { 'T2 7800': 'X' });
  assert.deepEqual(filled([gap('T1', 7800, { own: true }), gap('T2', 7800)], [row('X', 7800)]), { 'T2 7800': 'X' });
  // 付款渠道的换汇渠道定不下来的，填哪个都算。
  assert.deepEqual(filled([gap('T1', 7800, { fxChannel: 'FX-SCB' }), gap('T2', 7800, { fxChannel: '' })], [row('X', 7800)]), { 'T2 7800': 'X' });
  // 多对1 合用一行的几张单当一张看，填的是其中哪一张的都算：金额与哪张都不等的，几张一起抵；正好等于其中一张的（加手续费之后，或只有发生额），填的是哪一张的，都只抵那一张；
  // 两张的金额一样，先给填的那一张。加手续费之后相等的在前，填的是谁的在后。
  const merged = { references: ['G'], merged: true };
  const pool = [gap('T1', 1000, merged), gap('T2', 2000, { ...merged, fxChannel: 'FX-SCB' })];
  const onG = (amount, extra = {}) => row('X', amount, { reconId: 'G', ...extra });
  for (const fxChannel of ['FX-HSBC', 'FX-SCB', 'FX-UBS']) {
    assert.deepEqual([filled(pool, [onG(2990, { fxChannel })]), filled(pool, [onG(2000, { fxChannel })]), filled(pool, [onG(990, { fxChannel, amountWithFee: '1000' })]), filled(pool, [onG(2000, { fxChannel, amountWithFee: '2005' })])],
      [{ 'T1 1000': 'X', 'T2 2000': 'X' }, { 'T2 2000': 'X' }, { 'T1 1000': 'X' }, { 'T2 2000': 'X' }], fxChannel);
    assert.deepEqual(filled(pool, [onG(1000, { fxChannel, amountWithFee: '2000' })]), { 'T2 2000': 'X' }, `${fxChannel}：发生额等于 T1，加手续费等于 T2`);
  }
  const twins = [gap('T1', 2000, merged), pool[1]];
  for (const list of [twins, twins.toReversed()]) for (const extra of [{}, { amountWithFee: '2001' }]) {
    assert.deepEqual(['FX-HSBC', 'FX-SCB'].map((fxChannel) => filled(list, [onG(2000, { ...extra, fxChannel })])), [{ 'T1 2000': 'X' }, { 'T2 2000': 'X' }]);
  }
  // 主对账Id 也是 G 的 T3，填的是它的换汇渠道：说的是它，它缺不缺都不去抵合用的那几张；填的是哪张的都不是的不论。
  const third = gap('T3', 5000, { mainIds: ['G'], fxChannel: 'FX-DB' });
  assert.deepEqual([filled([...pool, third], [onG(2990, { fxChannel: 'FX-DB' })]), filled(pool, [onG(2990, { fxChannel: 'FX-DB' })], [], [third]), filled(pool, [onG(2000, { fxChannel: 'FX-DB' })], [], [third])], [{ 'T3 5000': 'X' }, {}, {}]);
  assert.deepEqual(filled([...pool, third], [onG(2990)]), { 'T1 1000': 'X', 'T2 2000': 'X' });
  // T3 自己也是多对1、合用的是另一个 Reference：填的是 T1 的，金额与 T3 相等也不是它的。
  assert.deepEqual(filled([...pool, gap('T3', 5000, { references: ['G9'], mainIds: ['G'], merged: true, fxChannel: 'FX-DB' })], [onG(5000)]), { 'T1 1000': 'X', 'T2 2000': 'X' });
  // 1对多 几笔合成一行：单号要对得上其中每一笔；已经单独抵掉的那一笔不算进合计。
  const parts = [gap('T1', 3000, { references: ['R8'] }), gap('T1', 4800, { references: ['R9'] })];
  assert.deepEqual([filled(parts, [row('X', 7800)]), filled(parts, [row('X', 7800, { reconId: 'R8' })])], [{ 'T1 3000': 'X', 'T1 4800': 'X' }, { 'T1 3000': 'X' }]);
  assert.deepEqual(filled([gap('T1', 1000, { references: ['R7'] }), ...parts], [row('X', 7800), row('Y', 1000, { reconId: 'R7' })]), { 'T1 1000': 'Y', 'T1 3000': 'X', 'T1 4800': 'X' });
  // 正好等于已经到了的那一笔，是重复到账，不抵金额不同的，多对1 合用的、填的是哪张单的换汇渠道的都一样；渠道、币种不同的不是重复。
  const lack = [gap('T1', 7900)];
  const T1 = { 'T1 7900': 'X' };
  assert.deepEqual([filled(lack, [row('X', 7800)], [gap('T2', 7800)]), filled(lack, [row('X', 7800)], [gap('T2', 7700)])], [{}, T1]);
  for (const fxChannel of ['FX-HSBC', 'FX-SCB']) assert.deepEqual(filled([gap('T1', 1000, merged)], [onG(3000)], [gap('T2', 3000, { ...merged, fxChannel })]), {}, `多对1 里的一张已经到了，付款渠道 ${fxChannel}`);
  // 到了的两张单币种、渠道、换汇渠道、金额都相同，一张是合用 G 的、一张的主对账Id 恰好是 G：填的是合用的另一张的，也是那一张的重复到账，与两张的先后无关。
  const came = [gap('T1', 3000, merged), gap('T3', 3000, { mainIds: ['G'] })];
  for (const list of [came, came.toReversed()]) {
    assert.deepEqual(filled([pool[1]], [onG(3000, { fxChannel: 'FX-SCB' })], list), {});
    assert.deepEqual(filled([gap('T2', 2990, { ...merged, fxChannel: 'FX-SCB' })], [onG(2990, { fxChannel: 'FX-SCB', amountWithFee: '3000' })], list), {}, '发生额等于缺口、加手续费等于到了的');
  }
  assert.deepEqual(filled([gap('T1', 7900, { channels: ['DB'] })], [row('X', 7800, { channelKey: 'DB' })], [gap('T2', 7800)]), T1);
  assert.deepEqual(filled(lack, [row('X', 7800, { currency: 'JPY', currencyFits: false })], [gap('T2', 7800)]), T1);
  for (const fxChannel of ['FX-HSBC', 'FX-SCB']) assert.deepEqual(filled(lack, [row('X', 7800, { fxChannel })], [gap('T2', 7800, { fxChannel: 'FX-SCB' })]), {}, `填的是 ${fxChannel}`);
  // 重复到账还要比算作那一笔的流水自己的两种金额；币种为空的当作相同。
  const paidIn = [{ ...gap('T2', 5000), flows: [{ amount: '4992', amountWithFee: '5000' }] }];
  assert.deepEqual([[4992], [4992, { amountWithFee: '5001' }], [4992, { currency: '' }], [4991]].map(([amount, extra]) => filled(lack, [row('X', amount, extra)], paidIn)), [{}, {}, {}, T1]);
  // 这一次刚抵上的也算到了：两行一样、都差手续费的，第二行不去抵金额不同的那一笔。
  const fee = (bizId, amount, withFee) => row(bizId, amount, { amountWithFee: String(withFee) });
  assert.deepEqual(filled([gap('T1', 2200, { references: ['R8'] }), gap('T1', 6800, { references: ['R9'] })], [fee('Y', 2200, 2204), fee('Z', 2200, 2204)]), { 'T1 2200': 'Y' });
  // 只有发生额与到了的那一笔相等、加上手续费不等的，照样抵发生额相等的缺口。
  assert.deepEqual(filled([gap('T1', 7800)], [fee('X', 7800, 7805)], [gap('T2', 7800)]), { 'T1 7800': 'X' });
  // 加上手续费就等于到了的那一笔（T2）的，连发生额相等的缺口也不抵；填的说的是缺着的那张、不是 T2 的，听人工的。
  const bySCB = gap('T2', 7805, { fxChannel: 'FX-SCB' });
  assert.deepEqual([filled([gap('T1', 7800)], [fee('X', 7800, 7805)], [gap('T2', 7805)]), filled([gap('T1', 7800)], [fee('X', 7800, 7805)], [bySCB]), filled([gap('T1', 7790)], [fee('X', 7800, 7805)], [bySCB])], [{}, { 'T1 7800': 'X' }, {}]);
  // 一笔差手续费、其余两笔合成一行：差手续费的抵掉以后，剩下的正好是合计。
  assert.deepEqual(filled([['R7', 600], ['R8', 1500], ['R9', 2900]].map(([ref, amount]) => gap('T1', amount, { references: [ref] })), [fee('Y', 600, 602), row('X', 4400)]), { 'T1 600': 'Y', 'T1 1500': 'X', 'T1 2900': 'X' });
  // 填的换汇渠道是 T3 的（T3 不缺，不在缺口里）：不去抵 T1。哪张的都不是的不论。
  assert.deepEqual([['T3'], []].map((named) => filled(lack, [row('X', 7700, { named, fxChannel: 'FX-SCB' })])), [{}, T1]);
  // 没否掉的：同一组的、没有算到收款上的才行；照原样又填了一遍的先抵自己，填成别的换汇渠道的不算。
  const kept = (...rows) => show(T.allotKept([{ unit: 1, ...gap('T1', 7800) }], rows));
  const K = { 'T1 7800': 'X' };
  assert.deepEqual([1, 0, 2].map((unit) => kept(row('X', 7800, { unit }))), [K, K, {}]);
  assert.deepEqual(kept(row('Y', 7800, { unit: 0 }), row('X', 7800, { unit: 1, isFilled: true })), K);
  assert.deepEqual(kept(row('X', 7800, { unit: 1, isFilled: true, fxChannel: 'FX-UBS' })), {});
  assert.deepEqual(['', 'USD'].map((currency) => kept(row('X', 7800, { currency, unit: 0 }))), [{}, {}], '币种认不出、不同的不是它的');
  assert.deepEqual([kept(row('X', 7790, { unit: 1, amountWithFee: '7800' })), kept(row('X', 7800, { unit: 1, amountWithFee: '7805' }))], [K, {}], '是不是它，看加上手续费之后的');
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
    assert.deepEqual([twice.of('X').reason, twice.of('Y').reason, twice.of('X').owed.fxChannel, twice.missing], ['main-id-multiple', 'main-id-multiple', '', []], type);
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
  assert.deepEqual([result.of('X'), result.missing[0].rule.references, result.missing[0].status], [undefined, ['RI'], 'row-absent']);
  assert.deepEqual(result.orders[0].in.shown, ['RI']);
});

test('主对账Id 对上不止一行、分不清的，不再算给收在别处的单', () => {
  const order = (no, extra) => transferRow({ no, main: 'M1', ...extra });
  const paid = [repairRow({ no: 'T1', side: 'out', ref: 'RO1' }), repairRow({ no: 'T2', side: 'out', ref: 'RO2' })];
  const result = match({ transfers: [order('T1'), order('T2', { recv: 'SCB-GB' })], repairs: paid, bank: [out('A', 'RO1'), out('B', 'RO2'), into('X', 'M1'), into('Y', 'M1')] });
  assert.deepEqual([result.of('X').matched, result.of('Y').matched, result.claims], [false, false, ['A|T1|2', 'B|T2|2']]);
  // 付款分不清是哪一行的，不说成收款。
  const paying = match({ transfers: [order('T1')], bank: [out('P', 'M1'), out('Q', 'M1')] });
  assert.deepEqual([paying.of('P').reason, paying.of('P').owed], ['main-id-multiple', null]);
  // P 加上手续费等于 T2 的，发生额等于 T1 的：只算 T2 的。T2 对上两行；T1 的没有到，Q 与它只差金额。
  const fee = match({ transfers: [order('T1'), order('T2', { into: ['HKD', 7805] })], repairs: paid, bank: [out('A', 'RO1'), out('B', 'RO2')], buyers: [into('P', 'M1', 7800, { fee: 5 }), into('Q', 'M1', 7805)] });
  assert.match(fee.of('P').basis, /调拨单 T2 的主对账Id M1 对上 2 行方向、币种、金额都相同的流水/);
  assert.deepEqual(amountsLeft(fee), [['T1', 'mismatch', '7800']]);
});

test('有一行手续费不能用，整组就不能比：不能有的加、有的不加，也不用发生额顶上', () => {
  const many = (rows) => match({ transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank: rows });
  const reasons = (result) => ['A', 'B'].map((biz) => [result.of(biz).matched, result.of(biz).reason]);
  // 990 加手续费 5，再来一行 5、手续费认不出：995 不能与发生额 5 混着凑成 1000。
  const bad = many([out('A', 'RO', 990, { fee: 5 }), out('B', 'RO', 5, { fee: 'abc' })]);
  assert.deepEqual(reasons(bad), Array(2).fill([false, 'transfer-mismatch']));
  assert.match(bad.of('A').basis, /，流水 2 行发生额合计 995，其中 1 行的 Extra Fee 认不出，或加上后为负，合计不了$/);
  // 发生额合计正好相等的也不算对上，写明差的是手续费。
  const plain = many([out('A', 'RO', 995, { fee: 5 }), out('B', 'RO', 5, { fee: 'abc' })]);
  assert.deepEqual(reasons(plain), Array(2).fill([false, 'transfer-fee']));
  assert.match(plain.of('A').basis, /，流水 2 行发生额合计 1000，其中 1 行的 Extra Fee 认不出，或加上后为负，合计不了，差的是手续费$/);
  for (const fee of ['abc', -2000]) assert.deepEqual(many([out('A', 'RO', 1000, { fee })]).brief('A'), [false, 'pending', 'transfer-fee', ''], String(fee));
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
  // 单号写的是主对账Id、方向与渠道都像，金额不是这一笔的：同样可能是净额。
  const byMain = match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], repairs: [oneToOne[0], repairRow({ no: 'T1', side: 'in', ref: 'N', type: '多对1（轧差合并）' })], bank: [out('A', 'RO')], buyers: [into('N2', 'M1', 2200)] });
  assert.deepEqual([byMain.of('N2').mine, byMain.of('N2').owed.fxChannel, byMain.missing], [true, '', []]);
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
  // 就是样样相同，只在补导的里也不算付了款，那一行也不处理。
  for (const recon of ['RO', 'M1']) {
    const late = match({ transfers: plain, repairs: oneToOne, buyers: [out('A', recon)] });
    assert.deepEqual([late.of('A'), late.missing], [undefined, []], recon);
  }
  const odd = bankRow({ biz: 'X', recon: 'M1', debit: 7800, channel: 'UBS', region: 'LU', currency: 'HKD', type: 'FundTransfer-in' });
  assert.deepEqual(match({ transfers: plain, bank: [odd] }).missing, []);
  // 渠道与收款银行不一致：要待确认，但这一笔到了。
  const elsewhere = match({ transfers: plain, repairs: [oneToOne[0]], bank: [out('A', 'RO')], buyers: [into('B', 'M1', 7800, { channel: 'DB', region: 'US' })] });
  assert.deepEqual([elsewhere.of('B').reason, elsewhere.missing], ['bank-mismatch', []]);
  // 1对多：整笔用主对账Id 对上，不再逐笔要；已经用 Reference 对上一笔的，另一笔写主对账Id 到账：没有自动算上，要待确认，但这一笔到了。
  const split = [oneToOne[0], repairRow({ no: 'T1', side: 'in', ref: 'R8', type: '1对多', amount: 3000 }), repairRow({ no: 'T1', side: 'in', ref: 'R9', type: '1对多', amount: 4800 })];
  const whole = match({ transfers: plain, repairs: split, bank: [out('A', 'RO')], buyers: [into('B', 'M1')] });
  assert.deepEqual([whole.brief('B'), whole.missing], [FX(), []]);
  const rest = match({ transfers: plain, repairs: split, bank: [out('A', 'RO')], buyers: [into('B', 'R8', 3000), into('C', 'M1', 4800)] });
  assert.deepEqual([rest.brief('C'), rest.missing, rest.counted], [[false, 'pending', 'transfer-mismatch', ''], [], ['C']]);
  // T2 的付款不在本次对账单里，共用的那一行仍可能是它的；T1 自己的收款差 10，照样要核对。
  const shared = match({ transfers: [...plain, transferRow({ no: 'T2', main: 'M1' })], repairs: oneToOne, bank: [out('A', 'RO'), into('IN1', 'M1'), into('IN2', 'RI', 7790)] });
  assert.deepEqual(missingOf(shared), [['T1', 'mismatch', 'UBS-LU', '7800']]);
  // 到了的收款：由我发起的才记，付款不在的不问缺不缺、只占着那一行；1对多 整笔用主对账Id 对上的、几笔用同一个 Reference 的，都写成各笔拆分。
  const arrivedOf = (result) => result.arrived.map(({ flows, receipts }) => [flows.map((flow) => flow.bizId).join(), receipts.map((item) => `${item.orderNo} ${item.amount}${item.rule.asked ? '' : ' 不问'}`)]);
  assert.deepEqual([arrivedOf(whole), arrivedOf(rest)], [[['B', ['T1 3000', 'T1 4800']]], [['B', ['T1 3000']], ['C', ['T1 4800']]]]);
  const joined = splitIn('T1', [['R9', 3000], ['R9', 4800]]);
  assert.deepEqual(arrivedOf(match({ transfers: plain, repairs: [oneToOne[0], ...joined], bank: [out('A', 'RO')], buyers: [into('B', 'R9', 3000), into('C', 'R9', 4800)] })), [['B,C', ['T1 3000', 'T1 4800']]]);
  for (const recon of ['RI', 'M1']) assert.deepEqual(arrivedOf(match({ transfers: plain, repairs: oneToOne, buyers: [into('B', recon)] })), [['B', ['T1 7800 不问']]], `${recon} 付款不在`);
  const theirs = match({ transfers: [transferRow({ no: 'T1', pay: 'UBS-LU', recv: 'SCB-GB' })], repairs: oneToOne, bank: [out('A', 'RO', 1000, { channel: 'UBS', region: 'LU' }), into('B', 'RI', 7800, { channel: 'SCB', region: 'GB' })] });
  assert.deepEqual([theirs.of('B').kind, arrivedOf(theirs)], ['initiator', [['B', []]]]);
  // 设为不校验、单号相同，但渠道、币种都是付款的（付款退回）：不是这一笔。
  const back = into('S', 'M1', 1000, { channel: 'HSBC', region: 'SG', currency: 'USD', type: 'Inbound' });
  assert.deepEqual(missingOf(match({ transfers: plain, repairs: oneToOne, bank: [out('A', 'RO'), back], skip: ['S'] })), [['T1', 'channel-absent', 'UBS-LU', '7800']]);
});

test('几张单共用主对账Id，没分到那一行的是 1对多：按各笔拆分列；填好其中一笔只抵那一笔', () => {
  const transfers = ['T1', 'T2'].map((no) => transferRow({ no, main: 'M1' }));
  const repairs = [repairRow({ no: 'T1', side: 'out', ref: 'RO1' }), repairRow({ no: 'T2', side: 'out', ref: 'RO2' }), ...splitIn('T2', [['R1', 3000], ['R2', 4800]])];
  const bank = [out('A', 'RO1'), out('B', 'RO2'), into('X', 'M1')];
  const buyers = [into('Y', 'R1', 2990)];
  const one = match({ transfers, repairs, bank, buyers });
  assert.deepEqual([one.brief('X'), amountsLeft(one)], [FX(), [['T2', 'mismatch', '3000'], ['T2', 'row-absent', '4800']]]);
  assert.match(one.missing[1].note, /1对多 2 笔里的一笔；单号相同的流水 X 已经算到别的收款上/);
  assert.deepEqual(leftAfter(one, ['Y'], buyers), [['T2', '4800']]);
  // 两张都没有自己的流水：先后按订单号，1对多 的那张在后面，两笔都要。
  assert.deepEqual(amountsLeft(match({ transfers, repairs, bank })), [['T2', 'row-absent', '3000'], ['T2', 'row-absent', '4800']]);
  // 1对多 的那张分到了这一行，就是整笔到了，不再逐笔要；没分到的 1对1 报整笔。
  const ahead = [repairs[0], repairs[1], ...splitIn('T1', [['R1', 3000], ['R2', 4800]])];
  assert.deepEqual(amountsLeft(match({ transfers, repairs: ahead, bank })), [['T2', 'row-absent', '7800']]);
});

test('两张 1对1 共用一个 Reference 不是合成一行：一行只算一张的；多对1 合用一行时币种也要相同', () => {
  const transfers = ['T1', 'T2'].map((no) => transferRow({ no }));
  const paid = [repairRow({ no: 'T1', side: 'out', ref: 'RO1' }), repairRow({ no: 'T2', side: 'out', ref: 'RO2' })];
  const bank = [out('A', 'RO1'), out('B', 'RO2')];
  const run = (type, buyers) => match({ transfers, repairs: [...paid, ...['T1', 'T2'].map((no) => repairRow({ no, side: 'in', ref: 'RI', type }))], bank, buyers });
  const received = [into('X', 'RI')];
  const single = run('1对1', received);
  assert.deepEqual([single.of('X').reason, amountsLeft(single), single.counted], ['transfer-mismatch', [['T2', 'row-absent', '7800']], ['X']]);
  const near = [into('X', 'RI', 7790)];
  assert.deepEqual(leftAfter(run('1对1', near), ['X'], near), [['T2', '7800']]);
  assert.deepEqual(leftAfter(run('多对1', near), ['X'], near), []);
  const foreign = [into('X', 'RI', 15600, { currency: 'EUR' })];
  assert.deepEqual([amountsLeft(run('多对1', foreign)), leftAfter(run('多对1', foreign), ['X'], foreign)], [[['T1', 'mismatch', '7800'], ['T2', 'row-absent', '7800']], [['T2', '7800']]]);
});

test('同一个 Reference 的合计相等，就是几笔都到齐了，不论 Type 是不是多对1：一行只算一笔的规则只用在没有这样对上的', () => {
  const paid = ['T1', 'T2'].map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` }));
  const both = match({ transfers: ['T1', 'T2'].map((no) => transferRow({ no })), repairs: [...paid, ...['T1', 'T2'].map((no) => repairRow({ no, side: 'in', ref: 'RI', type: '1对1' }))],
    bank: ['T1', 'T2'].map((no) => out(`OUT-${no}`, `RO-${no}`)), buyers: [into('X', 'RI', 15600)] });
  assert.deepEqual([both.brief('X'), both.claims.filter((item) => item.startsWith('X')), both.missing], [FX(), ['X|T1|1', 'X|T2|1'], []]);
  const split = match({ transfers: [transferRow({ no: 'T1' })], repairs: [oneToOne[0], ...splitIn('T1', [['RI', 3000], ['RI', 4800]])], bank: [out('A', 'RO')], buyers: [into('X', 'RI')] });
  assert.deepEqual([split.brief('X'), split.missing], [FX(), []]);
});

test('主对账Id 上方向、币种、金额都相等的就是这一笔，FundType、渠道像付款也一样，列入待确认；差一点的才看像哪一笔', () => {
  const run = (amount) => match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], bank: [bankRow({ biz: 'X', recon: 'M1', credit: amount, currency: 'HKD', type: 'FundTransfer-out' })] });
  const equal = run(7800);
  assert.deepEqual([equal.brief('X'), equal.claims, equal.missing], [[true, 'pending', 'bank-mismatch', ''], ['X|T1|1'], []]);
  assert.match(equal.of('X').basis, /流水的渠道是「HSBC-SG」，调拨单 T1 的清结算收款银行是「UBS-LU」/);
  // 差 1：渠道是付款的，币种是收款的，两笔都像；付款算在，收款照样报缺。
  const off = run(7799);
  assert.deepEqual([off.of('X').reason, amountsLeft(off)], ['transfer-mismatch', [['T1', 'channel-absent', '7800']]]);
});

test('一行收款算给渠道、币种相同的那张单；人工填好的，这个单号另有同币种的收款时不抵别的币种的，没有的听人工的', () => {
  const transfers = [transferRow({ no: 'T1', main: 'M1' }), transferRow({ no: 'T2', main: 'M1', into: ['EUR', 7800] })];
  const repairs = [repairRow({ no: 'T1', side: 'out', ref: 'RO1' }), repairRow({ no: 'T2', side: 'out', ref: 'RO2' })];
  // T2 的收款记在 Debit，自动没有对上；T1 排在前面，但它收的是 HKD，这一行是 T2 的。
  const buyers = [bankRow({ biz: 'X', recon: 'M1', debit: 7800, channel: 'UBS', region: 'LU', currency: 'EUR', type: 'FundTransfer-in' })];
  const result = match({ transfers, repairs, bank: [out('A', 'RO1'), out('B', 'RO2')], buyers });
  assert.deepEqual(amountsLeft(result), [['T1', 'row-absent', '7800'], ['T2', 'mismatch', '7800']]);
  assert.match(result.of('X').basis, /流水是出 7800 EUR，调拨单 T2 付 1000 USD、收 7800 EUR/);
  assert.deepEqual(leftAfter(result, ['X'], buyers), [['T1', '7800']]);
  // 金额差一点的一样。T2 的 EUR 已经到了、又来一行 EUR：填好了也不抵 T1 的 HKD。
  const near = [into('X', 'M1', 7790, { currency: 'EUR' })];
  const off = match({ transfers, repairs, bank: [out('A', 'RO1'), out('B', 'RO2')], buyers: near });
  assert.match(off.of('X').basis, /流水是入 7790 EUR，调拨单 T2 付 1000 USD、收 7800 EUR/);
  assert.deepEqual([amountsLeft(off).map((item) => item[1]), leftAfter(off, ['X'], near)], [['row-absent', 'mismatch'], [['T1', '7800']]]);
  const extra = [into('Y', 'M1', 7800, { currency: 'EUR' }), ...near];
  const again = match({ transfers, repairs, bank: [out('A', 'RO1'), out('B', 'RO2')], buyers: extra });
  assert.deepEqual([again.brief('Y')[1], amountsLeft(again), leftAfter(again, ['X'], extra)], ['fx', [['T1', 'mismatch', '7800']], [['T1', '7800']]]);
  // 这个单号只有 T1 一张单、收款是 HKD：记成 EUR 的、币种没写的，人工认定是它就抵掉。
  for (const currency of ['EUR', '']) {
    const only = [into('X', 'M1', 7790, { currency })];
    const single = match({ transfers: [transfers[0]], repairs: [repairs[0]], bank: [out('A', 'RO1')], buyers: only });
    assert.deepEqual([amountsLeft(single), leftAfter(single, ['X'], only)], [[['T1', 'mismatch', '7800']], []], currency);
  }
});

test('同一订单号内容不同：流水与其中任一份说得通就待确认，与各行的先后无关；应填的渠道各份不同的不给建议值', () => {
  const at = { channel: 'SCB', region: 'GB' };
  const variants = (first, second) => [[first, second], [second, first]].map((rows) => rows.map((extra) => transferRow({ no: 'T1', main: 'M1', ...extra })));
  // 收款渠道、币种各写一种：Inbound 与其中一份样样相同。
  for (const extra of [{ recv: 'UBS-LU' }, { recv: 'SCB-GB', into: ['EUR', 900] }, { recv: 'DB-US', into: ['EUR', 900] }]) {
    for (const transfers of variants({ recv: 'SCB-GB' }, extra)) assert.deepEqual(match({ transfers, bank: [into('X', 'M1', 7800, { ...at, type: 'Inbound' })] }).brief('X'), [false, 'pending', 'order-problem', ''], JSON.stringify(extra));
  }
  // 两份都对不上的，照自己的资金性质核对。
  for (const transfers of variants({ recv: 'SCB-GB' }, { recv: 'UBS-LU' })) assert.equal(match({ transfers, bank: [into('X', 'M1', 7800, { channel: 'DB', region: 'US', type: 'Inbound' })] }).of('X'), undefined);
  // 付款渠道一份是我的、一份是别人的：仍算由我回填的，但不给建议值。
  for (const transfers of variants({ pay: 'HSBC-SG' }, { pay: 'DB-US' })) {
    const { owed, mine } = match({ transfers, buyers: [into('X', 'M1')] }).of('X');
    assert.deepEqual([mine, owed.fxChannel], [true, '']);
  }
  for (const transfers of variants({ pay: 'HSBC-SG' }, { pay: 'SCB-GB' })) assert.equal(match({ transfers, buyers: [into('X', 'M1')] }).of('X').owed.fxChannel, '');
  // 只有金额写法不同的，渠道是同一个：给建议值。
  for (const transfers of variants({}, { into: ['HKD', 7801] })) assert.equal(match({ transfers, buyers: [into('X', 'M1')] }).of('X').owed.fxChannel, 'FX-HSBC');
  // 收款币种各份不同的，与其中一份样样相同也不给。
  for (const transfers of variants({}, { into: ['EUR', 900] })) assert.equal(match({ transfers, buyers: [into('X', 'M1')] }).of('X').owed.fxChannel, '');
  // 借贷方向与 FundType 各说各的：付款、收款拿同一份的来比。照第二份是收款；第一份的付款与这一行样样相同，不能拿来盖过它。
  const mixed = into('X', 'M1', 7800, { type: 'FundTransfer-out' });
  for (const transfers of [...variants({ pay: 'UBS-LU', out: ['HKD', 7800], recv: 'HSBC-SG', into: ['USD', 1000] }, { into: ['EUR', 900] }), [transferRow({ no: 'T1', main: 'M1', into: ['EUR', 900] })]]) {
    const { mine, owed } = match({ transfers, bank: [out('A', 'M1'), mixed] }).of('X');
    assert.deepEqual([mine, owed], [true, { text: '调拨单 T1 的收款由你作为发起方回填', fxChannel: '' }]);
  }
});

test('同一订单号几份内容的收款币种不同：这个单号的收款两种币种都算有', () => {
  const twice = match({ transfers: ['HKD', 'EUR'].map((currency) => transferRow({ no: 'T1', into: [currency, 7800] })), repairs: oneToOne });
  assert.deepEqual(twice.linksOf('RI'), ['HKD', 'EUR'].map((currency) => ({ orderNo: 'T1', direction: DIRECTION.CREDIT, currency, shared: false })));
  assert.deepEqual(twice.linksOf('RO'), [{ orderNo: 'T1', direction: DIRECTION.DEBIT, currency: 'USD', shared: false }]);
});

test('单号也是别的单还没着落的轧差 Reference：可能是合并后的净额，对上了也待确认，不登记归属，那张单的收款不算缺', () => {
  const net = repairRow({ no: 'T1', side: 'in', ref: 'N', type: '多对1（轧差合并）' });
  const paid = [oneToOne[0], repairRow({ no: 'T2', side: 'out', ref: 'RO2' })];
  const second = (extra = {}) => transferRow({ no: 'T2', into: ['HKD', 2800], ...extra });
  const bank = [out('A', 'RO'), out('B', 'RO2')];
  const run = ({ first = {}, other = second(), repairs = [repairRow({ no: 'T2', side: 'in', ref: 'N', amount: 2800 })], amount = 2800, buyers = [] } = {}) => match({ transfers: [transferRow({ no: 'T1', ...first }), other],
    repairs: [...paid, net, ...repairs], bank: [...bank, into('X', 'N', amount)], buyers });
  for (const result of [run(), run({ other: second({ main: 'N' }), repairs: [] })]) {
    assert.deepEqual([result.brief('X'), result.of('X').mine, result.of('X').owed, result.claims, result.missing], [[true, 'pending', 'netting', ''], true, undefined, ['A|T1|2', 'B|T2|2'], []]);
    assert.match(result.of('X').basis, /。这个单号也是调拨单 T1 轧差合并的 Reference，可能是合并后的净额，没有自动处理$/);
  }
  assert.deepEqual(run().links('N'), ['T1|1', 'T1|2', 'T2|1'], '人工填好之后，净额的方向可能相反，两个方向都算 T1 的');
  // 没有对上的也写明，并且不给建议值：照 T2 填就可能填错。
  const off = run({ amount: 2790 });
  assert.deepEqual([off.of('X').reason, off.of('X').owed.fxChannel], ['transfer-mismatch', '']);
  assert.match(off.of('X').basis, /轧差合并的 Reference，可能是合并后的净额$/);
  // 轧差的那一笔已经用主对账Id 找到自己的，或收在别的渠道、币种不同：与它无关，照常处理。
  assert.deepEqual(run({ first: { main: 'M1' }, buyers: [into('Y', 'M1')] }).brief('X'), FX());
  assert.deepEqual(run({ first: { recv: 'DB-US' } }).brief('X'), FX());
  // 收款账户名取不出开户地的，说不准，仍待确认。
  assert.deepEqual(run({ first: { 收款账户名: '主体' } }).brief('X'), [true, 'pending', 'netting', '']);
  // 对上的单是别人发起的，轧差的收款由我发起：也由我处理。
  const theirs = run({ other: second({ pay: 'DB-US' }) });
  assert.deepEqual([theirs.brief('X'), theirs.of('X').mine], [[true, 'pending', 'netting', ''], true]);
  // 轧差的那一笔自己也用主对账Id 对上了这一行，金额就是订单的，不是净额：照常处理。
  assert.deepEqual(run({ first: { main: 'N' }, other: second({ main: 'N', into: ['HKD', 7800] }), repairs: [], amount: 7800 }).brief('X'), FX());
  // 轧差的几笔里只有一笔这样对上，别的还没有着落：金额碰巧相等，仍可能是净额。
  const one = run({ first: { main: 'N', into: ['HKD', 2800] }, other: second({ into: ['HKD', 7800] }), repairs: [repairRow({ no: 'T2', side: 'in', ref: 'N', type: '多对1（轧差合并）' })] });
  assert.deepEqual([one.brief('X'), one.of('X').mine, one.claims, one.missing], [[true, 'pending', 'netting', ''], true, ['A|T1|2', 'B|T2|2'], []]);
  assert.match(one.of('X').basis, /。这个单号也是调拨单 T2 轧差合并的 Reference/);
});

test('轧差合并没有修复成功的不算；净额可能是反方向的，FundType 不是调拨的也待确认', () => {
  const net = (extra) => repairRow({ no: 'T1', side: 'in', ref: 'N', type: '多对1（轧差合并）', ...extra });
  const second = [repairRow({ no: 'T2', side: 'out', ref: 'RO2' }), repairRow({ no: 'T2', side: 'in', ref: 'N', amount: 2800 })];
  const transfers = [transferRow({ no: 'T1' }), transferRow({ no: 'T2', into: ['HKD', 2800] })];
  const run = (extra) => match({ transfers, repairs: [oneToOne[0], net(extra), ...second], bank: [out('A', 'RO'), out('B', 'RO2'), into('X', 'N', 2800)] }).brief('X');
  assert.deepEqual([run({}), run({ result: '修复失败' })], [[true, 'pending', 'netting', ''], FX()]);
  const paid = bankRow({ biz: 'X', recon: 'N', debit: 2800, channel: 'UBS', region: 'LU', currency: 'HKD', type: 'Others' });
  // FundType 不是调拨的反方向净额，收款渠道又不是我的：同样由我处理，本次对账单、补导的都一样；渠道、币种不同的不算。
  for (const rows of [{ bank: [out('A', 'RO'), paid] }, { bank: [out('A', 'RO')], buyers: [paid] }]) {
    const found = match({ transfers: [transfers[0]], repairs: [oneToOne[0], net()], ...rows });
    assert.deepEqual([found.brief('X'), found.of('X').mine, found.of('X').owed, found.missing], [[false, 'pending', 'netting', ''], true, { text: '调拨单 T1 的收款由你作为发起方回填', fxChannel: '' }, []]);
  }
  for (const extra of [{ channel: 'DB', region: 'US' }, { currency: 'EUR' }]) {
    const other = bankRow({ biz: 'X', recon: 'N', debit: 2800, channel: 'UBS', region: 'LU', currency: 'HKD', type: 'Others', ...extra });
    assert.equal(match({ transfers: [transfers[0]], repairs: [oneToOne[0], net()], bank: [out('A', 'RO'), other] }).of('X'), undefined);
  }
  // 轧差的是另一张单的付款，方向与这一行相反：同样说不准，不给建议值。
  const opposite = match({ transfers: [transferRow({ no: 'T1', pay: 'UBS-LU', out: ['HKD', 5000], recv: 'HSBC-SG', into: ['USD', 640] }), transfers[1]],
    repairs: [repairRow({ no: 'T1', side: 'out', ref: 'N', type: '多对1（轧差合并）', currency: 'HKD', amount: 5000 }), ...second], bank: [out('B', 'RO2'), into('X', 'N', 2790)] });
  assert.deepEqual([opposite.of('X').reason, opposite.of('X').owed], ['transfer-mismatch', { text: '调拨单 T2 的收款由你作为发起方回填', fxChannel: '' }]);
});

test('单号还对得上一张取不出收款渠道的别人的单：说不准是哪一张的，不给建议值', () => {
  const result = match({ transfers: [transferRow({ no: 'T1', main: 'M1' }), transferRow({ no: 'T2', main: 'M1', pay: 'DB-US', 收款账户名: '主体' })], repairs: [oneToOne[0]], bank: [out('A', 'RO')], buyers: [into('X', 'M1', 7790)] });
  assert.deepEqual(result.of('X').owed, { text: '调拨单 T1 的收款由你作为发起方回填；这个单号还对得上不由你回填的调拨单 T2，请先核对是哪一张的', fxChannel: '' });
});

test('别人发起的单在别的渠道里找到这几行、只是分不清是哪一行的：也算这个单号还对得上它，不给建议值；别的行照给', () => {
  // T2 由 JPM-US 付、收在 UBS-LU 2000，主对账Id 是 G；G 上的几行都在 DB-US。T1 由我付，收款用 Reference G、收在 DB-US 3000。
  const at = { channel: 'DB', region: 'US' };
  const orders = [transferRow({ no: 'T1', recv: 'DB-US', into: ['HKD', 3000] }), transferRow({ no: 'T2', main: 'G', pay: 'JPM-US', into: ['HKD', 2000] })];
  const mine = { text: '调拨单 T1 的收款由你作为发起方回填', fxChannel: 'FX-HSBC' };
  const theirs = { text: `${mine.text}；这个单号还对得上不由你回填的调拨单 T2，请先核对是哪一张的`, fxChannel: '' };
  for (const transfers of [orders, [...orders].reverse()]) {
    const result = match({ transfers, repairs: [oneToOne[0], repairRow({ no: 'T1', side: 'in', ref: 'G', amount: 3000 })], bank: [out('A', 'RO')], buyers: [into('X', 'G', 2000, at), into('Y', 'G', 2000, at), into('Z', 'G', 2990, at)] });
    assert.deepEqual(['X', 'Y', 'Z'].map((biz) => [result.of(biz).reason, result.of(biz).owed]), [['main-id-multiple', theirs], ['main-id-multiple', theirs], ['transfer-mismatch', mine]]);
    assert.deepEqual(amountsLeft(result), [['T1', 'mismatch', '3000']]);
  }
});

test('多对1 只有单号就是共同的 Reference 才能合用一行：单号是主对账Id 的一行只算一张的', () => {
  const nos = ['T1', 'T2'];
  const buyers = [into('X', 'M1', 7790)];
  const result = match({ transfers: nos.map((no) => transferRow({ no, main: 'M1' })), repairs: nos.flatMap((no) => [repairRow({ no, side: 'out', ref: `RO-${no}` }), repairRow({ no, side: 'in', ref: 'RI', type: '多对1' })]),
    bank: nos.map((no) => out(`OUT-${no}`, `RO-${no}`)), buyers });
  assert.deepEqual([amountsLeft(result), leftAfter(result, ['X'], buyers)], [[['T1', 'mismatch', '7800'], ['T2', 'row-absent', '7800']], [['T2', '7800']]]);
});

test('归属按方向：Reference 只算它自己那一笔，主对账Id 两个方向都算', () => {
  const result = match({ transfers: [transferRow({ no: 'T1', main: 'M1' }), transferRow({ no: 'T2', main: 'M1' })], repairs: oneToOne, bank: [out('A', 'RO')] });
  assert.deepEqual([result.links('RO'), result.links('RI'), result.links('M1'), result.links('ZZ')], [['T1|2'], ['T1|1'], ['T1|1', 'T1|2', 'T2|1', 'T2|2'], []]);
});

test('既像重复到账、又是别的单还没找到的收款：不给建议值', () => {
  const transfers = [transferRow({ no: 'T1', main: 'M1' }), transferRow({ no: 'T2', main: 'M1' })];
  const result = match({ transfers, repairs: [...oneToOne, repairRow({ no: 'T2', side: 'out', ref: 'RO2' })], bank: [out('A', 'RO'), out('B', 'RO2'), into('IN', 'RI')], buyers: [into('X', 'M1'), into('Y', 'M1')] });
  for (const biz of ['X', 'Y']) assert.deepEqual([result.of(biz).owed.text, result.of(biz).owed.fxChannel], ['调拨单 T2 的收款由你作为发起方回填', ''], biz);
});

test('重复到账：靠手续费对上的，与拆分金额、加手续费前后的金额相同都算；补导的对账单里也列出来', () => {
  const run = (amount, extra) => match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], repairs: [oneToOne[0], ...splitIn('T1', [['R8', 3000], ['R9', 4800]])], bank: [out('A', 'RO')],
    buyers: [into('B', 'R8', 2990, { fee: 10 }), into('X', 'M1', amount, extra)] });
  // 最后一种：发生额等于还差的那一笔，加上手续费等于已经到了的那一笔。
  for (const [amount, extra] of [[3000], [2990], [2980, { fee: 10 }], [2985, { fee: 15 }], [4800, { fee: -1800 }]]) {
    const result = run(amount, extra);
    assert.deepEqual([result.brief('B'), result.of('X').reason, result.of('X').mine], [FX(), 'already-matched', true], String(amount));
    assert.match(result.of('X').basis, /已经对上流水 B，这一行多出来，请核对是否重复/);
  }
  // 依据写已经对上的那几笔的合计，不写整笔。
  assert.match(run(3000).of('X').basis, /调拨单 T1 的收款 3000 HKD 已经对上流水 B，/);
  const all = match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], repairs: [oneToOne[0], ...splitIn('T1', [['R8', 3000], ['R9', 4800]])], bank: [out('A', 'RO')], buyers: [into('B', 'R8', 3000), into('C', 'R9', 4800), into('X', 'M1', 7800)] });
  assert.match(all.of('X').basis, /调拨单 T1 的收款 7800 HKD 已经对上流水 B、C，/);
  // 与哪一笔都不同的：不是重复，是还差的那一笔（4800）没有对上。
  assert.deepEqual([run(2900).of('X').reason, amountsLeft(run(2900))], ['transfer-mismatch', [['T1', 'mismatch', '4800']]]);
  // 两笔拆分用同一个 Reference：各笔的金额、合计都算；一笔分成几行到的，每一行（加手续费前后）也算。
  const reasonOf = (repairs, received, amount) => match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], repairs: [oneToOne[0], ...repairs], bank: [out('A', 'RO')], buyers: [...received, into('X', 'M1', amount)] }).of('X')?.reason;
  const shared = splitIn('T1', [['R8', 3000], ['R8', 1000], ['R9', 3800]]);
  const received = [into('B', 'R8', 2500), into('C', 'R8', 1500), into('D', 'R9', 3800)];
  assert.deepEqual([3000, 1000, 4000, 2500, 3800, 7800, 2600].map((amount) => reasonOf(shared, received, amount)), [...Array(6).fill('already-matched'), undefined], '整笔 7800 也算');
  const rows = [into('B', 'RI', 3000, { fee: 10 }), into('C', 'RI', 4790)];
  assert.deepEqual([3000, 3010, 4790, 3020].map((amount) => reasonOf([oneToOne[1]], rows, amount)), [...Array(3).fill('already-matched'), undefined]);
  // 收款账户名取不出开户地、FundType 又不是调拨的：核对不了渠道，当作可能重复。
  const unnamed = match({ transfers: [transferRow({ no: 'T1', main: 'M1', 收款账户名: '主体' })], repairs: oneToOne, bank: [out('A', 'RO'), into('B', 'RI'), into('X', 'M1', 7800, { type: 'Wire Return' })] });
  assert.deepEqual(unnamed.brief('X'), [false, 'pending', 'already-matched', '']);
});

test('可能是重复、轧差合并、修复表用不上的一行，又与别的渠道里另一张单只差手续费：后面写明也可能是那一张的，渠道不符', () => {
  // T1 由 HSBC-SG 付，T2 由 SCB-GB 付，共用主对账Id，金额都是 1000；X 记在 DB-US，发生额 1000、手续费 5。
  const transfers = [transferRow({ no: 'T1', main: 'M1' }), transferRow({ no: 'T2', main: 'M1', pay: 'SCB-GB' })];
  const X = out('X', 'M1', 1000, { channel: 'DB', region: 'US', fee: 5 });
  const other = /；也可能是另一张单的：单号 M1 是调拨单 T2 的主对账Id，方向、币种都相同，差的是手续费：流水是出 1005 USD（已加手续费，发生额 1000），调拨单 T2 付 1000 USD；渠道不符：流水的渠道是「DB-US」，调拨单 T2 的清结算付款银行是「SCB-GB」$/;
  const repeated = match({ transfers, repairs: [oneToOne[0]], bank: [out('A', 'RO'), X] }).of('X');
  assert.deepEqual([repeated.reason, repeated.matched], ['already-matched', false]);
  assert.match(repeated.basis, /已经对上流水 A，这一行多出来，请核对是否重复；也可能是另一张单的/);
  assert.match(repeated.basis, other);
  // T1 的这一笔在修复表里的 Reference 就是 M1，却是轧差合并的，或没有修复成功的。
  for (const [reason, extra] of [['netting', { type: '多对1（轧差合并）' }], ['repair-issue', { result: '处理失败' }]]) {
    const verdict = match({ transfers: [transferRow({ no: 'T1' }), transfers[1]], repairs: [repairRow({ no: 'T1', side: 'out', ref: 'M1', ...extra })], bank: [X] }).of('X');
    assert.deepEqual([verdict.reason, other.test(verdict.basis)], [reason, true], verdict.basis);
  }
});

test('付款记在别的渠道、用主对账Id 对上两行：先算给金额相等的那张单，再给金额最接近的', () => {
  // 三张单共用主对账Id，付款 500、700、1000；只来了两行 1000：T3 肯定付了，另一行说不准，算给差得最少的 T2，T1 的付款不在。
  const nos = ['T1', 'T2', 'T3'];
  const result = match({ transfers: [500, 700, 1000].map((amount, index) => transferRow({ no: nos[index], main: 'M1', out: ['USD', amount] })), bank: ['F1', 'F2'].map((biz) => out(biz, 'M1', 1000, { channel: 'DB', region: 'US' })) });
  assert.deepEqual([result.of('F1').reason, amountsLeft(result).map(([no]) => no)], ['main-id-multiple', ['T2', 'T3']]);
});

test('借贷方向与 FundType 各说各的：看渠道、币种与哪一笔对得上的多；一样多的，付款算在，收款照样报缺', () => {
  const run = (row) => match({ transfers: [transferRow({ no: 'T1', main: 'M1' })], repairs: oneToOne, bank: [bankRow({ biz: 'X', recon: 'M1', ...row })] });
  // UBS-LU 是收款渠道，1000 USD 是付款的币种、金额。
  const mixed = run({ credit: 1000, type: 'FundTransfer-out', channel: 'UBS', region: 'LU' });
  assert.deepEqual([mixed.of('X').reason, amountsLeft(mixed)], ['transfer-mismatch', [['T1', 'mismatch', '7800']]]);
  // 渠道、币种都是收款的：就是收款，FundType 写错了。
  const received = run({ credit: 7800, type: 'FundTransfer-out', channel: 'UBS', region: 'LU', currency: 'HKD' });
  assert.deepEqual([received.of('X').matched, received.claims, received.missing], [true, ['X|T1|1'], []]);
  // 渠道、币种都是付款的：是付款，方向记反了。
  const paid = run({ credit: 1000, type: 'FundTransfer-out' });
  assert.deepEqual([paid.of('X').reason, amountsLeft(paid)], ['transfer-mismatch', [['T1', 'channel-absent', '7800']]]);
});

test('FundType 不是调拨的，单子或流水有一样认不出：说不准，列入待确认，不照自己的资金性质填', () => {
  const at = { channel: 'SCB', region: 'GB', type: 'Inbound' };
  const order = (extra = {}) => [transferRow({ no: 'T1', recv: 'SCB-GB', ...extra })];
  const run = (transfers, row) => match({ transfers, repairs: oneToOne, bank: [out('A', 'RO'), row] });
  // 收款账户名取不出开户地：渠道核对不了。金额相同的写明原因，金额不同的照不符写。
  const unnamed = run(order({ 收款账户名: '主体' }), into('X', 'RI', 7800, at));
  assert.deepEqual([unnamed.of('X').matched, unnamed.of('X').kind, unnamed.of('X').reason], [true, 'pending', 'account-name']);
  const byMain = match({ transfers: order({ main: 'M1', 收款账户名: '主体' }), repairs: [oneToOne[0]], bank: [out('A', 'RO'), into('X', 'M1', 7800, at)] });
  assert.deepEqual([byMain.brief('X'), byMain.of('X').basis], [[false, 'pending', 'account-name', ''], '单号 M1 对得上，调拨单 T1 的收款账户名取不出开户地，核对不了渠道']);
  assert.equal(match({ transfers: order({ main: 'M1', 收款账户名: '主体' }), repairs: [oneToOne[0]], bank: [out('A', 'RO'), into('X', 'M1', 7790, at)] }).of('X').reason, 'transfer-mismatch');
  // 借贷两列都有金额，或币种为空。
  assert.equal(run(order(), into('X', 'RI', 7800, { ...at, debit: 1 })).of('X').reason, 'transfer-mismatch');
  assert.equal(run(order(), into('X', 'RI', 7800, { ...at, currency: '' })).of('X').reason, 'transfer-mismatch');
  assert.match(run(order(), into('X', 'RI', 7800, { ...at, currency: '' })).of('X').basis, /流水是入 7800 （币种为空）/);
});

test('没有对上、以前的批次里归了别的单的收款：写明归了哪张，不给建议值；以前归的就是这几张单之一的照给', () => {
  const run = (orderNo) => match({ transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank: [out('A', 'RO')], buyers: [into('X', 'RI', 7790)], prior: { X: [{ orderNo, batchNo: '2026-11v1' }] } }).of('X');
  assert.deepEqual([run('T9').reason, run('T9').owed], ['transfer-mismatch', { text: '调拨单 T1 的收款由你作为发起方回填', fxChannel: '' }]);
  assert.match(run('T9').basis, /。这一行在批次 2026-11v1 里归了调拨单 T9$/);
  assert.equal(run('T1').owed.fxChannel, 'FX-HSBC');
  assert.doesNotMatch(run('T1').basis, /2026-11v1/);
  // 以前归的 T2 只有付款用这个单号，说的不是这一行：同样算归了别的单。T2 的收款也用它的，才是这几张单之一。
  const both = (side) => match({ transfers: ['T1', 'T2'].map((no) => transferRow({ no })), repairs: [...oneToOne, repairRow({ no: 'T2', side, ref: 'RI' })], bank: [out('A', 'RO')], buyers: [into('X', 'RI', 7790)],
    prior: { X: [{ orderNo: 'T2', batchNo: '2026-11v1' }] } }).of('X');
  assert.deepEqual([both('out').owed, both('in').owed.fxChannel], [{ text: '调拨单 T1 的收款由你作为发起方回填', fxChannel: '' }, 'FX-HSBC']);
  assert.match(both('out').basis, /。这一行在批次 2026-11v1 里归了调拨单 T2$/);
  assert.doesNotMatch(both('in').basis, /2026-11v1/);
});

test('单号、渠道、方向、币种、金额都相同的流水比等着的收款多：有一行是多出来的，都不给建议值；不多的照给', () => {
  const hints = ({ nos = ['T1'], main = '', repairs = [], rows }) => {
    const result = match({ transfers: nos.map((no) => transferRow({ no, main })), repairs: [...nos.map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` })), ...repairs], bank: nos.map((no) => out(`OUT-${no}`, `RO-${no}`)),
      buyers: rows.map(([amount, extra], index) => into(`X${index}`, main || 'RI', amount, extra)) });
    return rows.map((_row, index) => { const { matched, owed } = result.of(`X${index}`); return matched ? 'matched' : owed.fxChannel; });
  };
  const single = (no) => repairRow({ no, side: 'in', ref: 'RI' });
  const merged = (no) => repairRow({ no, side: 'in', ref: 'RI', type: '多对1' });
  const same = [7800];
  // 两张单共用主对账Id：第二行是另一张的；再多一行就分不出来了。
  assert.deepEqual(hints({ nos: ['T1', 'T2'], main: 'M1', rows: [same, same] }), ['FX-HSBC', 'FX-HSBC']);
  assert.deepEqual(hints({ nos: ['T1', 'T2'], main: 'M1', rows: [same, same, same] }), ['', '', '']);
  // 1对1 来了两行；手续费写法不同、加上之后一样多的也算；金额、渠道不同的不算同样的。
  assert.deepEqual(hints({ repairs: [single('T1')], rows: [same, same] }), ['', '']);
  assert.deepEqual(hints({ repairs: [single('T1')], rows: [same, [7790, { fee: 10 }]] }), ['', '']);
  assert.deepEqual(hints({ repairs: [single('T1')], rows: [same, [7790]] }), ['FX-HSBC', 'FX-HSBC']);
  assert.deepEqual(hints({ repairs: [single('T1')], rows: [same, [7800, { channel: 'DB', region: 'US' }]] }), ['FX-HSBC', '']);
  assert.deepEqual(hints({ repairs: [single('T1')], rows: [[7790], [7790]] }), ['FX-HSBC', 'FX-HSBC'], '金额与等着的不同，差在哪里写在依据里');
  assert.deepEqual([hints({ repairs: [single('T1')], rows: [[7800, { fee: 5 }], [7800, { fee: 3 }]] }), hints({ repairs: [single('T1')], rows: [[7800, { fee: 5 }]] })], [['', ''], ['FX-HSBC']], '只有发生额相等的两行也是多出来一行');
  // 币种、方向不同的也不算同样的；各行的建议值各看各的，与先后无关。
  for (const extra of [{ currency: 'EUR' }, { credit: null, debit: 7800 }]) {
    assert.deepEqual(hints({ nos: ['T1', 'T2'], main: 'M1', rows: [same, same, [7800, extra]] }), ['FX-HSBC', 'FX-HSBC', ''], JSON.stringify(extra));
    assert.deepEqual(hints({ nos: ['T1', 'T2'], main: 'M1', rows: [[7800, extra], same, same] }), ['', 'FX-HSBC', 'FX-HSBC'], JSON.stringify(extra));
  }
  // 多对1 等的是合计那一行；1对多 几笔同一个 Reference 的，各笔、合计都算。
  assert.deepEqual(hints({ nos: ['T1', 'T2'], repairs: [merged('T1'), merged('T2')], rows: [[15600], [15600]] }), ['', '']);
  assert.deepEqual(hints({ repairs: splitIn('T1', [['RI', 3000], ['RI', 3000], ['RI', 1800]]), rows: [[3000], [3000]] }), ['FX-HSBC', 'FX-HSBC']);
  assert.deepEqual(hints({ repairs: splitIn('T1', [['RI', 3000], ['RI', 3000], ['RI', 1800]]), rows: [[3000], [3000], [3000]] }), ['', '', '']);
  // Reference 就是主对账Id 的 1对多：等的可能是那一笔，也可能是整笔。
  assert.deepEqual(hints({ main: 'M1', repairs: splitIn('T1', [['M1', 3000], ['R9', 4800]]), rows: [same, same] }), ['', '']);
  // 1对多 一笔都没对上、各笔写主对账Id 到账的：等着几笔同样金额的，就只有几行不算多。
  const halves = splitIn('T1', [['R8', 3900], ['R9', 3900]]);
  assert.deepEqual([2, 3].map((count) => hints({ main: 'M1', repairs: halves, rows: Array(count).fill([3900]) })), [['FX-HSBC', 'FX-HSBC'], ['', '', '']]);
  assert.deepEqual(hints({ main: 'M1', repairs: splitIn('T1', [['R8', 3000], ['R9', 4800]]), rows: [[3000], [3000], [4800]] }), ['', '', 'FX-HSBC']);
  // 两笔金额相同，其中一笔的 Reference 就是主对账Id：来两行，两笔各一行；单号只是其中一笔的 Reference 的，只等那一笔。
  assert.deepEqual(hints({ main: 'M1', repairs: splitIn('T1', [['M1', 3900], ['R9', 3900]]), rows: [[3900], [3900]] }), ['FX-HSBC', 'FX-HSBC']);
  assert.deepEqual(hints({ main: 'M1', repairs: halves, rows: [[3900, { recon: 'R8' }], [3900, { recon: 'R8' }]] }), ['', '']);
  // 同样的流水分在 Reference 和主对账Id 上的，合起来数。
  const by = (recon) => [7800, { recon }];
  assert.deepEqual(hints({ nos: ['T1', 'T2'], main: 'M1', repairs: [single('T1'), single('T2')], rows: [by('RI'), by('M1')] }), ['FX-HSBC', 'matched']);
  assert.deepEqual(hints({ nos: ['T1', 'T2'], main: 'M1', repairs: [single('T1'), single('T2')], rows: [by('RI'), by('M1'), by('M1')] }), ['', '', '']);
  // 同一订单号有两份内容，只等一笔，Reference、主对账Id 各来一行。
  const twice = match({ transfers: ['1', '2'].map((account) => transferRow({ no: 'T1', main: 'M1', 收款账号: account })), repairs: oneToOne, bank: [out('A', 'RO')], buyers: [into('X', 'RI'), into('Y', 'M1')] });
  assert.deepEqual(['X', 'Y'].map((biz) => [twice.of(biz).reason, twice.of(biz).owed.fxChannel]), Array(2).fill(['order-problem', '']));
  // 别的单也在等的单号上，那一行可能是别人的，不算进来：RI 上是 T1 的，M1 上的那一行是 T9（付款渠道不同）的。
  const apart = match({ transfers: [transferRow({ no: 'T1', main: 'M1' }), transferRow({ no: 'T9', main: 'M1', pay: 'SCB-GB' })], repairs: [oneToOne[0], repairRow({ no: 'T1', side: 'in', ref: 'RI', result: '修复失败' }), repairRow({ no: 'T9', side: 'out', ref: 'RO9' })],
    bank: [out('A', 'RO'), out('A9', 'RO9', 1000, { channel: 'SCB', region: 'GB' })], buyers: [into('X', 'RI'), into('Y', 'M1', 7790)] });
  assert.equal(apart.of('X').owed.fxChannel, 'FX-HSBC');
  // 金额相同、付款渠道也相同的 T2 在等 M1：M1 上的那一行可能是它的，不算进 T1 的。
  const near = match({ transfers: ['T1', 'T2'].map((no) => transferRow({ no, main: 'M1' })), repairs: [oneToOne[0], repairRow({ no: 'T1', side: 'in', ref: 'RI', result: '修复失败' }), repairRow({ no: 'T2', side: 'out', ref: 'RO2' })],
    bank: [out('A', 'RO'), out('A2', 'RO2')], buyers: [into('X', 'RI'), into('Y', 'M1')] });
  assert.equal(near.of('X').owed.fxChannel, 'FX-HSBC');
});

test('可能是它的单全都由我发起的记下来：不能标成由别人回填；有一张不是、或说不准的不算', () => {
  const byMe = (options, biz = 'X') => Boolean(match(options).of(biz).byMe);
  const buyers = [into('X', 'RI')];
  const bank = [out('A', 'RO')];
  const one = { transfers: [transferRow({ no: 'T1' })], repairs: oneToOne, bank };
  // 对上了的：照常处理的，与以前归了别的单、渠道不一致这些列入待确认的都算。
  assert.equal(byMe({ ...one, buyers }), true);
  assert.equal(byMe({ ...one, buyers, prior: { A: [{ orderNo: 'T9', batchNo: '2026-11v1' }] } }), true);
  assert.equal(byMe({ ...one, buyers: [into('X', 'RI', 7800, { channel: 'DB', region: 'US' })] }), true);
  // 没有对上的：还没找到的收款、多出来的到账，没有建议值也算。
  assert.equal(byMe({ ...one, buyers: [into('X', 'RI'), into('Y', 'RI')] }), true);
  assert.equal(byMe({ transfers: [transferRow({ no: 'T1', main: 'M1' })], repairs: oneToOne, bank, buyers: [into('B', 'RI'), into('X', 'M1')] }), true);
  // 普通调拨、别人发起的、一份是我的一份不是的、单号还对得上别人的单的，都不算。
  assert.equal(byMe({ ...one, transfers: [transferRow({ no: 'T1', pay: 'DB-US', recv: 'SCB-GB' })], bank: [into('X', 'RI', 7800, { channel: 'SCB', region: 'GB' })] }), false);
  assert.equal(byMe({ transfers: [transferRow({ no: 'T1', recv: 'SCB-GB', into: ['USD', 1000] })], repairs: oneToOne, bank: [into('X', 'RI', 1000, { channel: 'SCB', region: 'GB', currency: 'USD' })] }), false);
  assert.equal(byMe({ ...one, transfers: ['HSBC-SG', 'DB-US'].map((pay) => transferRow({ no: 'T1', pay })), buyers }), false);
  const shared = (amount) => ({ transfers: [transferRow({ no: 'T1' }), transferRow({ no: 'T2', pay: 'DB-US' })], repairs: [...oneToOne, repairRow({ no: 'T2', side: 'in', ref: 'RI' })], bank, buyers: [into('X', 'RI', amount)] });
  assert.deepEqual([byMe(shared(15600)), byMe(shared(15590))], [false, false]);
  // 对上的单由我发起，但也可能是别人发起的单的轧差净额。
  const net = (pay) => ({ transfers: [transferRow({ no: 'T1' }), transferRow({ no: 'T2', pay })], repairs: [...oneToOne, repairRow({ no: 'T2', side: 'in', ref: 'RI', type: '多对1（轧差合并）' })], bank, buyers });
  assert.deepEqual([byMe(net('DB-US')), byMe(net('SCB-GB'))], [false, true]);
  // 单号只对得上付款那一笔的入账：像不像都说不准。
  assert.equal(byMe({ ...one, bank: [into('X', 'RO', 5, { channel: 'HSBC', region: 'SG', currency: 'USD' })] }), false);
});

test('付款是几张单合成一行（多对1、轧差合并）的，或修复记录用不上的：这一行在，几张单就都算付了款，没到的收款逐张报', () => {
  const transfers = [transferRow({ no: 'T1' }), transferRow({ no: 'T4', out: ['USD', 500], recv: 'SCB-GB', into: ['EUR', 450] })];
  const run = (extra, debit, buyers = []) => amountsLeft(match({ transfers, repairs: ['T1', 'T4'].flatMap((no) => [repairRow({ no, side: 'out', ref: 'N', ...extra }), repairRow({ no, side: 'in', ref: `RI-${no}` })]), bank: [out('X', 'N', debit)], buyers }));
  const [first, second] = [['T1', 'channel-absent', '7800'], ['T4', 'channel-absent', '450']];
  for (const extra of [{ type: '多对1（轧差合并）' }, { type: '多对1', result: '修复失败' }, { type: '多对多' }, { type: '多对1' }]) {
    for (const debit of [1500, 1200, 1000]) assert.deepEqual(run(extra, debit), [first, second], `${JSON.stringify(extra)} ${debit}`);
    assert.deepEqual(run(extra, 1500, [into('B', 'RI-T1')]), [second]);
    assert.deepEqual(run(extra, 1500, [into('B', 'RI-T4', 450, { channel: 'SCB', region: 'GB', currency: 'EUR' })]), [first]);
  }
  // 1对1 的不是合成一行：合计相等是都付了；不相等的只算一张，先给金额相同的，再给差得最少的（750 离两张一样远，按订单号）。
  assert.deepEqual([1500, 1000, 500, 700, 800, 750].map((debit) => run({}, debit).map(([no]) => no)), [['T1', 'T4'], ['T1'], ['T4'], ['T4'], ['T1'], ['T1']]);
  // 币种不同的流水不是合成的那一行，只能算一张单的付款；合成的那一行不能再算作币种不同的另一张单的付款。
  const merged = (extra) => ['T1', 'T4'].map((no) => repairRow({ no, side: 'out', ref: 'N', ...extra }));
  const nosOf = (result) => result.missing.map((item) => item.orderNo);
  const euro = transferRow({ no: 'T5', main: 'N', out: ['EUR', 900], into: ['HKD', 7020] });
  for (const type of ['多对1', '多对1（轧差合并）']) {
    assert.deepEqual(nosOf(match({ transfers, repairs: merged({ type }), bank: [out('X', 'N', 1500, { currency: 'EUR' })] })), ['T1'], type);
    assert.deepEqual(nosOf(match({ transfers: [...transfers, euro], repairs: merged({ type }), bank: [out('X', 'N', 1200)] })), ['T1', 'T4'], type);
  }
  // 那一行已经用主对账Id 对上了别的单：不是多对1 合成的；轧差的净额说不准，还是都算付了款。
  const taken = (type) => nosOf(match({ transfers: [...transfers, transferRow({ no: 'T5', main: 'N', out: ['USD', 1200], into: ['HKD', 9360] })], repairs: merged({ type }), bank: [out('X', 'N', 1200)] }));
  assert.deepEqual([taken('多对1'), taken('多对1（轧差合并）')], [['T5'], ['T1', 'T4', 'T5']]);
  // 单号的流水不在本次对账单里，或只在补导的里，不算付了款。
  assert.deepEqual(amountsLeft(match({ transfers, repairs: ['T1', 'T4'].map((no) => repairRow({ no, side: 'out', ref: 'N', type: '多对1（轧差合并）' })), bank: [], buyers: [out('X', 'N', 1500)] })), []);
});

test('付款那一行算给渠道、币种、金额都相同的单，收款找没找到的先后只在同等时用', () => {
  const transfers = [transferRow({ no: 'T1', main: 'M1' }), transferRow({ no: 'T2', main: 'M1', out: ['USD', 700], into: ['HKD', 5460] })];
  const received = [into('B1', 'RI-T1')];
  const lack = [['T2', 'row-absent', '5460']];
  // 700 是 T2 的付款，T1 的收款却已经到了。主对账Id 还与一张本身有问题的单共用，不能自动找；或两张 1对1 共用付款的 Reference。
  const broken = ['10', '11'].map((amount) => transferRow({ no: 'T3', main: 'M1', pay: 'DB-US', recv: 'SCB-GB', out: ['EUR', Number(amount)] }));
  const ins = ['T1', 'T2'].map((no) => repairRow({ no, side: 'in', ref: `RI-${no}`, amount: no === 'T1' ? 7800 : 5460 }));
  assert.deepEqual(amountsLeft(match({ transfers: [...transfers, ...broken], repairs: ins, bank: [out('X', 'M1', 700)], buyers: received })), lack);
  const together = ['T1', 'T2'].map((no) => repairRow({ no, side: 'out', ref: 'RO', amount: no === 'T1' ? 1000 : 700 }));
  assert.deepEqual(amountsLeft(match({ transfers, repairs: [...together, ...ins], bank: [out('X', 'RO', 700)], buyers: received })), lack);
  // 只有发生额等于 T2 的，也算 T2 的；加上手续费等于 T9 的，先算 T9 的（400 又是 T8 还差的那一笔，没有自动算上）。
  assert.deepEqual(amountsLeft(match({ transfers, repairs: ins, bank: [out('X', 'M1', 700, { fee: 5 })], buyers: received })), lack);
  const paying = [transferRow({ no: 'T2', main: 'M1', out: ['USD', 405], into: ['HKD', 3159] }), transferRow({ no: 'T8', main: 'M1', into: ['USD', 1000] }), transferRow({ no: 'T9', main: 'M1', out: ['USD', 400], into: ['HKD', 3120] })];
  const halves = [['P8', 600], ['P9', 400]].map(([ref, amount]) => repairRow({ no: 'T8', side: 'out', ref, type: '1对多', amount }));
  assert.deepEqual(amountsLeft(match({ transfers: paying, repairs: halves, bank: [out('A', 'P8', 600), out('X', 'M1', 405, { fee: -5 })] })), [['T9', 'channel-absent', '3120']]);
  // 金额都不同的，给渠道、币种相同的那张。
  const apart = [transfers[0], transferRow({ no: 'T2', main: 'M1', pay: 'SCB-GB', out: ['EUR', 5000], recv: 'DB-US', into: ['GBP', 4300] })];
  assert.deepEqual(amountsLeft(match({ transfers: apart, bank: [out('X', 'M1', 4990, { channel: 'SCB', region: 'GB', currency: 'EUR' })] })), [['T2', 'channel-absent', '4300']]);
});

// 共用主对账Id M1、付款渠道 HSBC-SG、收款渠道 UBS-LU 的几张单：[单号, 付 USD, 收 HKD]。
const sharing = (...orders) => orders.map(([no, usd, hkd, extra = {}]) => transferRow({ no, main: 'M1', out: ['USD', usd], into: ['HKD', hkd], ...extra }));
const AT_SCB = { channel: 'SCB', region: 'GB' };

test('付款只差手续费、又记在与订单不同的渠道里：也算这张单付了款，依据写明是哪张单；正好是另一张单在它自己渠道里的一笔的不算', () => {
  const transfers = sharing(['T1', 700, 5460], ['T2', 1000, 7800]);
  const received = into('R1', 'M1', 5460);
  // T1 的付款不在本期、收款到了；T2 的付款记在 SCB-GB。手续费多了、认不出的都一样，与没有手续费的结果相同。
  for (const extra of [{ fee: 2 }, { 'Extra Fee': 'N/A' }, {}]) {
    const paid = out('P2', 'M1', 1000, { ...AT_SCB, ...extra });
    assert.deepEqual(amountsLeft(match({ transfers, bank: [paid, received] })), [['T2', 'row-absent', '7800']], JSON.stringify(extra));
    assert.deepEqual(amountsLeft(match({ transfers, bank: [paid] })), [['T2', 'channel-absent', '7800']], `${JSON.stringify(extra)}，T1 的收款没有到`);
  }
  const result = match({ transfers, bank: [out('P2', 'M1', 1000, { ...AT_SCB, fee: 2 }), received] });
  assert.equal(result.of('P2').reason, 'transfer-mismatch');
  assert.equal(result.of('P2').basis, '单号 M1 是调拨单 T2 的主对账Id，方向、币种都相同，差的是手续费：流水是出 1002 USD（已加手续费，发生额 1000），调拨单 T2 付 1000 USD；渠道不符：流水的渠道是「SCB-GB」，调拨单 T2 的清结算付款银行是「HSBC-SG」');
  assert.match(result.missing[0].note, /付款流水 P2 的单号对得上，还没有完全对上/);
  // 收款也一样：记在 DB-US、只有发生额等于 T2 的。T2 的缺口说得出是哪一行。
  const away = match({ transfers, bank: [out('P1', 'M1', 700), out('P2', 'M1', 1000)], buyers: [into('R2', 'M1', 7800, { channel: 'DB', region: 'US', fee: 3 })] });
  assert.match(away.of('R2').basis, /^单号 M1 是调拨单 T2 的主对账Id，方向、币种都相同，差的是手续费：流水是入 7803 HKD（已加手续费，发生额 7800），调拨单 T2 收 7800 HKD；渠道不符：流水的渠道是「DB-US」，调拨单 T2 的清结算收款银行是「UBS-LU」$/);
  assert.deepEqual(away.missing.map((item) => [item.orderNo, item.status, /R2（7803 HKD/.test(item.note)]), [['T1', 'channel-absent', false], ['T2', 'mismatch', true]]);
  // T3 由 SCB-GB 付同样的钱，这一行在它自己的渠道里：是 T3 的，T2 没有付款，不问。
  const own = [...transfers, ...sharing(['T3', 1000, 9000, { pay: 'SCB-GB' }])];
  const ours = match({ transfers: own, bank: [out('P3', 'M1', 1000, { ...AT_SCB, fee: 2 }), received] });
  assert.deepEqual([ours.of('P3').reason, amountsLeft(ours)], ['transfer-fee', [['T3', 'row-absent', '9000']]]);
  // 收款同理：在 T3 自己渠道里、发生额与 T3 相等的一行，不是 T2 找到过的那一行，T2 缺的说不到它。
  const mixed = match({ transfers: sharing(['T2', 1000, 7800], ['T3', 1200, 7800, { recv: 'DB-US' }]), bank: [out('P2', 'M1', 1000), out('P3', 'M1', 1200)], buyers: [into('R3', 'M1', 7800, { channel: 'DB', region: 'US', fee: 5 })] });
  assert.deepEqual(mixed.missing.map((item) => [item.orderNo, item.status]), [['T2', 'channel-absent'], ['T3', 'mismatch']]);
});

test('1对多 的付款已经用 Reference 对上一部分：只看余下的几笔，不拿整笔金额去占别的单的付款', () => {
  const split = [['RO-1', 400], ['RO-2', 600]].map(([ref, amount]) => repairRow({ no: 'T1', side: 'out', ref, type: '1对多', amount }));
  const part = out('P1', 'RO-1', 400);
  // 来的 1000 等于 T1 整笔，但 T1 已经对上 400、只差 600：这一行是 T2 的付款（少付了 5），T2 的收款没有到。
  const cover = match({ transfers: sharing(['T1', 1000, 8000], ['T2', 1005, 8040]), repairs: split, bank: [part, out('P2', 'M1', 1000), into('R1', 'M1', 8000)] });
  assert.deepEqual(amountsLeft(cover), [['T2', 'row-absent', '8040']]);
  // T1 余下的 600 也付了，T2 的付款只差手续费，两张的收款都到了：T3 没有付款，不该问它。
  const ins = ['T1', 'T2'].map((no) => repairRow({ no, side: 'in', ref: `RI-${no}`, amount: 8000 }));
  const over = match({ transfers: sharing(['T1', 1000, 8000], ['T2', 1000, 8000], ['T3', 900, 7200]), repairs: [...split, ...ins],
    bank: [part, out('P1b', 'M1', 600), out('P2', 'M1', 1000, { fee: 2 }), into('R1', 'RI-T1', 8000), into('R2', 'RI-T2', 8000)] });
  assert.deepEqual(amountsLeft(over), []);
});

test('1对多 付款的一笔拆分记在别的渠道：也算这张单付了款；渠道与订单相同的先配', () => {
  const split = [['RO-1', 400], ['RO-2', 600]].map(([ref, amount]) => repairRow({ no: 'T2', side: 'out', ref, type: '1对多', amount }));
  const run = (bank, orders = [['T1', 700, 5600], ['T2', 1000, 8000]]) => amountsLeft(match({ transfers: sharing(...orders), repairs: split, bank }));
  const received = into('R1', 'M1', 5600);
  for (const debits of [[600], [400], [400, 600]]) {
    assert.deepEqual(run([...debits.map((debit, index) => out(`P${index}`, 'M1', debit, AT_SCB)), received]), [['T2', 'row-absent', '8000']], `${debits}`);
  }
  assert.deepEqual(run([out('P', 'M1', 600, AT_SCB)]), [['T2', 'channel-absent', '8000']], '两张的收款都没有到，也只问付了款的那张');
  // 整笔 1000 记在别的渠道、已经用主对账Id 找到：T2 只占这一行，自己渠道里的 400 给 T1，两张都问。
  assert.deepEqual(run([out('P0', 'M1', 1000, AT_SCB), out('P1', 'M1', 400)]), [['T1', 'channel-absent', '5600'], ['T2', 'channel-absent', '8000']]);
  // 600 又是 T3 在自己渠道 SCB-GB 里的整笔：先算 T3 的，T2 没有付款。
  assert.deepEqual(run([out('P', 'M1', 600, AT_SCB), received], [['T1', 700, 5600], ['T2', 1000, 8000], ['T3', 600, 4800, { pay: 'SCB-GB' }]]), [['T3', 'row-absent', '4800']]);
});

test('几张单的付款合着付、单号写主对账Id：正好是其中几张合计的，这几张都算付了款，收款逐张查', () => {
  const three = [['T1', 1000, 7800], ['T2', 1200, 9360], ['T3', 1500, 11700]];
  const nosOf = (orders, bank) => match({ transfers: sharing(...orders), bank }).missing.map((item) => item.orderNo);
  const two = three.slice(0, 2);
  const received = into('R1', 'M1', 7800);
  assert.deepEqual([nosOf(two, [out('P', 'M1', 2200)]), nosOf(two, [out('P', 'M1', 2200), received])], [['T1', 'T2'], ['T2']]);
  // 已合并的四行、分成两行到的、加上手续费才等于的、只有发生额等于的，记在别的渠道的，都一样。
  for (const [name, bank] of [
    ['已合并', [400, 600, 500, 700].map((debit, index) => out(`P${index}`, 'M1', debit, { 合并状态: '已合并' }))], ['分成两行', [out('P1', 'M1', 1500), out('P2', 'M1', 700)]],
    ['加手续费', [out('P', 'M1', 2195, { fee: 5 })]], ['只有发生额相等', [out('P', 'M1', 2200, { fee: 5 })]], ['手续费认不出', [out('P', 'M1', 2200, { 'Extra Fee': 'N/A' })]], ['别的渠道', [out('P', 'M1', 2200, AT_SCB)]]
  ]) assert.deepEqual(nosOf(two, bank), ['T1', 'T2'], name);
  // 三张里只付了两张的：没有付款的 T3 不问；三张一起付的都问。加手续费之后的、发生额各凑得出哪几张的都算，说不准是哪几张付的；手续费认不出的只有发生额可看。
  for (const extra of [{ fee: 5 }, { 'Extra Fee': 'N/A' }]) assert.deepEqual(nosOf(three, [out('P', 'M1', 2200, extra)]), ['T1', 'T2'], JSON.stringify(extra));
  assert.deepEqual(nosOf([['T1', 30, 234], ['T2', 70, 546], ['T3', 45, 351], ['T4', 45, 352]], [out('P', 'M1', 90, { fee: 10 })]), ['T1', 'T2', 'T3', 'T4'], '含手续费 100 是 T1、T2，发生额 90 是 T3、T4');
  assert.deepEqual(nosOf([['T1', 1200, 9360], ['T2', 1000, 7800], ['T3', 1201, 9367.8]], [out('P', 'M1', 2200, { fee: 1 })]), ['T1', 'T2', 'T3'], '发生额 2200 是 T1、T2，含手续费 2201 是 T2、T3');
  assert.deepEqual([nosOf(three, [out('P', 'M1', 2200), received]), nosOf(three, [out('P', 'M1', 3700)])], [['T2'], ['T1', 'T2', 'T3']]);
  assert.deepEqual(nosOf(three, [out('P1', 'M1', 3000, { fee: 5 }), out('P2', 'M1', 700)]), ['T1', 'T2', 'T3'], '分成两行，只有发生额的合计等于三张合计的');
  // 一行 1200 是 T2 自己的，另一行 2500 是 T1、T3 合着付的；反过来 T2 已经付过，2200 就不是 T1、T2 的，只给差得最少的 T3。
  assert.deepEqual(nosOf(three, [out('P1', 'M1', 1200), out('P2', 'M1', 2500)]), ['T1', 'T2', 'T3']);
  assert.deepEqual(nosOf(three, [out('P1', 'M1', 1200), out('P2', 'M1', 2200)]), ['T2', 'T3']);
  // 别人发起的单也可能合在里面：2500 是我的 T1 与别人的 T3 的，不是 T2 的。
  assert.deepEqual(nosOf([...two, ['T3', 1500, 11700, { pay: 'UBS-LU', recv: 'DB-US' }]], [out('P', 'M1', 2500)]), ['T1']);
  // 凑法不止一种的，凑得上的都算：1000 + 1200 = 1500 + 700。
  assert.deepEqual(nosOf([...three, ['T4', 700, 5460], ['T5', 90, 702]], [out('P', 'M1', 2200)]), ['T1', 'T2', 'T3', 'T4']);
  // 币种不同的、收款方向的不算合着付；同币种只有一张没有付款的也不是。
  assert.deepEqual(nosOf([two[0], ['T2', 1200, 9360, { out: ['EUR', 1200] }]], [out('P', 'M1', 2200)]), ['T1']);
  assert.deepEqual(nosOf(two, [bankRow({ biz: 'P', recon: 'M1', credit: 2200, type: 'FundTransfer-in' })]), []);
  // FundType 不是调拨的，与单张付款一样认：渠道、币种与其中哪一张相同就算（它列在待确认里），在别的渠道的不是这几张单的。
  assert.deepEqual([{ type: 'Outbound' }, { type: 'FundTransfer-in' }, { type: 'Outbound', ...AT_SCB }].map((extra) => nosOf(two, [out('P', 'M1', 2200, extra)])), [['T1', 'T2'], ['T1', 'T2'], []]);
  // 这样的一行记在 T1 的渠道，金额正好是另一个渠道的 T2 的，或两张的合计：T2 的渠道不同，不是它的付款，只算给 T1。FundType 是调拨出的，渠道记错了也算。
  const apart = [two[0], ['T2', 1200, 9360, { pay: 'SCB-GB' }]];
  assert.deepEqual([[1200, 'Outbound'], [2200, 'Outbound'], [2200, 'FundTransfer-out']].map(([debit, type]) => nosOf(apart, [out('P', 'M1', debit, { type })])), [['T1'], ['T1'], ['T1', 'T2']]);
  assert.deepEqual(nosOf([...apart, ['T3', 300, 2340, { pay: 'SCB-GB' }]], [out('Q', 'M1', 99, { type: 'Outbound' }), out('P', 'M1', 2500)]), ['T1', 'T2', 'T3'], '同一渠道里 FundType 不同的，各看各的');
  // 两个渠道各有两张单合着付，各看各的渠道。
  const four = [...two, ['T3', 300, 2340, { pay: 'SCB-GB' }], ['T4', 400, 3120, { pay: 'SCB-GB' }]];
  assert.deepEqual(nosOf(four, [out('P', 'M1', 2200, { type: 'Outbound' }), out('Q', 'M1', 700, { type: 'Outbound', ...AT_SCB })]), ['T1', 'T2', 'T3', 'T4']);
  // 单子太多，凑法就太多，超过 12 张的只看全部的合计：金额是 100、200、400……，300 只有头两张凑得出来，全部的合计减去 100 也一样。
  const many = (count) => Array.from({ length: count }, (_item, index) => [`T${String(index).padStart(2, '0')}`, 100 * 2 ** index, 1000 + index]);
  const whole = (count) => 100 * (2 ** count - 1);
  assert.deepEqual([nosOf(many(12), [out('P', 'M1', 300)]), nosOf(many(13), [out('P', 'M1', 300)])], [['T00', 'T01'], ['T01']]);
  assert.deepEqual([nosOf(many(12), [out('P', 'M1', whole(12))]).length, nosOf(many(13), [out('P', 'M1', whole(13))]).length, nosOf(many(13), [out('P', 'M1', whole(13) - 100)])], [12, 13, ['T12']]);
});

test('金额与哪张单都不等的付款：先算给收款还缺着的单，再是差得最少的；说不准，可能多问一笔，不能漏', () => {
  const [near, far] = [['T1', 1000, 7800], ['T2', 1200, 9360]];
  const run = (orders, bank) => amountsLeft(match({ transfers: sharing(...orders), bank }));
  const nosOf = (...args) => run(...args).map(([no]) => no);
  const received = into('R1', 'M1', 7800);
  // 付款 1195 是 T2 的（少付 5），T1 的付款不在本期、收款到了。订单号对调结果一样。
  assert.deepEqual(run([near, far], [out('P', 'M1', 1195), received]), [['T2', 'row-absent', '9360']]);
  assert.deepEqual(run([['T1', 1200, 9360], ['T2', 1000, 7800]], [out('P', 'M1', 1195), received]), [['T1', 'row-absent', '9360']]);
  // 收款都没有到的，看哪张差得最少，不看订单号的先后；手续费前后看近的那个，差几分钱也分得出。
  assert.deepEqual([1195, 1005, 1100.01, 1099.99].map((debit) => nosOf([near, far], [out('P', 'M1', debit)])), [['T2'], ['T1'], ['T2'], ['T1']]);
  assert.deepEqual(nosOf([near, far], [out('P', 'M1', 1500, { fee: -495 })]), ['T1'], '加上手续费是 1005');
  assert.deepEqual([[1190, 9000], [1010, 100]].map(([debit, fee]) => nosOf([near, far], [out('P', 'M1', debit, { fee })])), [['T2'], ['T1']], '发生额是 1190、1010');
  // 收款还缺着的在先，哪怕金额离另一张更近：995 其实是 T1 的，T2 还没有付款，也问一笔（多问，填跳过即可）。
  assert.deepEqual(nosOf([near, far], [out('P', 'M1', 995), received]), ['T2']);
  // 两行都在的，各归各的，只问收款没有到的 T2。
  for (const debits of [[1000, 1195], [995, 1200], [995, 1195]]) assert.deepEqual(nosOf([near, far], [...debits.map((debit, index) => out(`P${index}`, 'M1', debit)), received]), ['T2'], `${debits}`);
  // 收款轧差合并的不问，不算还缺着；1对多 到了一笔、还差几笔的算：1005 离 T1 近，也先给收款还缺着的 T2。
  const netted = repairRow({ no: 'T1', side: 'in', ref: 'N1', type: '多对1（轧差合并）' });
  const parted = splitIn('T2', [['R1', 3000], ['R2', 6360]]);
  assert.deepEqual([match({ transfers: sharing(near, far), repairs: [netted], bank: [out('P', 'M1', 1005)] }), match({ transfers: sharing(near, far), repairs: parted, bank: [out('P', 'M1', 1005), received, into('R2', 'R1', 3000)] })].map((result) => result.missing.map(({ orderNo, amount }) => [orderNo, amount])),
    [[['T2', '9360']], [['T2', '6360']]]);
  // 两张都有一行时，各是离它最近的那一行：缺口说明里点的就是那一行。
  const notes = match({ transfers: sharing(near, far), bank: [out('P1', 'M1', 1205), out('P2', 'M1', 1001)] }).missing.map(({ orderNo, note }) => [orderNo, /付款流水 (\S+) 的单号对得上/.exec(note)?.[1]]);
  assert.deepEqual(notes, [['T1', 'P2'], ['T2', 'P1']]);
  // 币种不同的不比远近，排在比得出的后面；渠道、币种相同的先拿。
  for (const extra of [{}, AT_SCB]) assert.deepEqual(nosOf([['T1', 1190, 7800, { out: ['EUR', 1190] }], far], [out('P', 'M1', 1190, extra)]), ['T2']);
  assert.deepEqual(nosOf([['T1', 1190, 7800, { pay: 'SCB-GB' }], ['T2', 9000, 9360]], [out('P', 'M1', 1195)]), ['T2']);
});

test('金额与哪张单都不等的付款：哪张的收款还缺着，照“它也付了款，会不会多缺一笔”来看；渠道相同的在收款还缺着的里面才先拿', () => {
  const run = (orders, bank, repairs = []) => match({ transfers: sharing(...orders), repairs, bank }).missing.map(({ orderNo, amount }) => [orderNo, amount]);
  const received = (biz, amount) => into(biz, 'M1', amount);
  const [first, second, far] = [['T1', 1000, 7800], ['T2', 1500, 7800], ['T3', 3000, 23400]];
  // T1、T2 的收款都是 7800，只来了一行，T1 已经付了款：来的那一行算 T1 的，1495 是 T2 的，T2 还缺。付款同是 1000 的也一样。
  for (const [usd, debit] of [[1500, 1495], [1000, 995]]) assert.deepEqual(run([first, ['T2', usd, 7800], far], [out('P1', 'M1', 1000), out('P2', 'M1', debit), received('R1', 7800)]), [['T2', '7800']], `${usd}`);
  // 收款已经到了的 T3 离得更近，也先给还缺着的 T2。同额的三张来了两行，缺的是还没有付款的那一张。
  assert.deepEqual(run([first, second, ['T3', 1450, 5000]], [out('P1', 'M1', 1000), out('P2', 'M1', 1460), received('R1', 7800), received('R3', 5000)]), [['T2', '7800']]);
  assert.deepEqual(run([first, second, ['T3', 2000, 7800], ['T4', 2100, 5000]], [out('P1', 'M1', 1000), out('P2', 'M1', 1500), out('P3', 'M1', 2090), received('R1', 7800), received('R2', 7800), received('R4', 5000)]), [['T3', '7800']]);
  // 1对多 的收款都到了的（一笔用 Reference，一笔写主对账Id、待确认里按到账算），不算还缺着。
  assert.deepEqual(run([['T1', 1505, 7800], ['T2', 1480, 9000]], [out('P', 'M1', 1495), into('R1', 'RA', 3000), received('R2', 4800)], splitIn('T1', [['RA', 3000], ['RB', 4800]])), [['T2', '9000']]);
  // 1对多 的两笔金额相同、只来了一行：一笔一笔看都有得配，合起来还差一笔，算还缺着。两行都来了的不算，付款给差得少的 T2。
  const halves = splitIn('T1', [['RA', 3900], ['RB', 3900]]);
  const twoWays = [['T1', 1000, 7800], ['T2', 1200, 9360]];
  const paidNear = [out('P', 'M1', 1190), received('R2', 9360)];
  assert.deepEqual([[received('H1', 3900)], [received('H1', 3900), received('H2', 3900)]].map((rows) => run(twoWays, [...paidNear, ...rows], halves)), [[['T1', '3900']], []]);
  // P1 写 T1 自己的 Reference、渠道记错，P2 写主对账Id：两张都有自己的一行，渠道相同的先拿也不能让另一张落空。
  assert.deepEqual(run([['T1', 3500, 21000], ['T2', 1600, 29000]], [out('P1', 'RO1', 3490, AT_SCB), out('P2', 'M1', 1585)], [repairRow({ no: 'T1', side: 'out', ref: 'RO1', amount: 3500 })]), [['T1', '21000'], ['T2', '29000']]);
  // 这一行记在 T2 的渠道 SCB-GB，T2 的收款却已经到了：给收款还缺着的 T1。
  assert.deepEqual(run([['T1', 7600, 35000], ['T2', 5900, 44000, { pay: 'SCB-GB' }]], [out('P', 'M1', 7590, AT_SCB), received('R2', 44000)]), [['T1', '35000']]);
});

test('缺的那一笔写明是哪一行付款：共用主对账Id 的另一行已经对上，也写自己还没对上的那一行', () => {
  const notes = (...debits) => match({ transfers: sharing(['T1', 1000, 7800], ['T2', 1000, 7900]), bank: debits.map((debit, index) => out(`P${index + 1}`, 'M1', debit)) }).missing.map(({ orderNo, note }) => [orderNo, note]);
  const pending = (biz) => `付款流水 ${biz} 的单号对得上，还没有完全对上`;
  assert.deepEqual([notes(1000), notes(1000, 995), notes(1000, 1100), notes(995)], [[['T1', '']], [['T1', ''], ['T2', pending('P2')]], [['T1', ''], ['T2', pending('P2')]], [['T1', pending('P1')]]]);
});

test('这一行是另一张单的，只是记在别的渠道里：差手续费的、1对多 还没到的一笔，也算这个单号还对得上那张单，不给建议值', () => {
  // T1 收在 DB-US 3000；T2 收在 UBS-LU 2000。X 记在 DB-US，单号是两张单共用的主对账Id。
  const at = { channel: 'DB', region: 'US' };
  const both = '调拨单 T1、T2 的收款由你作为发起方回填';
  const mine = '调拨单 T1 的收款由你作为发起方回填';
  const parts = splitIn('T2', [['RA', 800], ['RB', 1200]]);
  for (const [pay, paid, hint] of [['JPM-US', [], `${mine}；这个单号还对得上不由你回填的调拨单 T2，请先核对是哪一张的`], ['SCB-GB', [out('P2', 'M1', 500, AT_SCB)], both]]) {
    const run = (amount, { fee, repairs = [], first = [] } = {}) => { const result = match({ transfers: sharing(['T1', 1000, 3000, { recv: 'DB-US' }], ['T2', 500, 2000, { pay }]), repairs, bank: [out('P1', 'M1', 1000), ...paid, ...first, into('X', 'M1', amount, { ...at, ...(fee && { fee }) })] });
      return [result.of('X').owed.text, result.of('X').owed.fxChannel, result.missing.filter(({ orderNo }) => orderNo === 'T1').map(({ status }) => status).join(), result]; };
    // 整笔差手续费；1对多 的一笔，另一笔有没有用 Reference 对上都一样。T1 的那一笔照样列为没有到。
    for (const [amount, extra] of [[2000, { fee: 9 }], [1200, { repairs: parts, first: [into('R1', 'RA', 800)] }], [1200, { repairs: parts }], [2000, { repairs: parts, fee: 9 }]]) assert.deepEqual(run(amount, extra).slice(0, 3), [hint, '', 'row-absent'], `${pay} ${amount}`);
    // 金额不是 T2 的哪一笔：像是 T1 的，照给。
    for (const [amount, extra] of [[2990, {}], [1300, { repairs: parts }]]) assert.deepEqual(run(amount, extra).slice(0, 3), [mine, 'FX-HSBC', 'mismatch'], `${pay} ${amount}`);
    // 1对多 一笔都没有用 Reference 对上的，依据里也写是 T2 的、还差多少。
    assert.match(run(1200, { repairs: parts })[3].of('X').basis, /单号 M1 是调拨单 T2 的主对账Id。这张单的收款是 1对多，还差 2000 HKD；这一行 1200 HKD，没有自动算上；渠道不符：流水的渠道是「DB-US」，调拨单 T2 的清结算收款银行是「UBS-LU」/);
    // 由我发起的 T2：列为金额不符的一笔，人工填好就抵掉，T1 仍缺。
    if (pay === 'SCB-GB') { const [,,, result] = run(1200, { repairs: parts }); assert.deepEqual([amountsLeft(result), leftAfter(result, ['X'], [into('X', 'M1', 1200, at)], 'FX-SCB')], [[['T1', 'row-absent', '3000'], ['T2', 'channel-absent', '800'], ['T2', 'mismatch', '1200']], [['T1', '3000'], ['T2', '800']]]); }
  }
});

test('同一订单号几份内容的收款金额不同：同样的收款不止一行就不给建议值，与各份的先后无关', () => {
  for (const contents of [[7800, 7000], [7000, 7800]]) {
    const hints = (...rows) => { const result = match({ transfers: contents.map((hkd) => transferRow({ no: 'T1', main: 'M1', into: ['HKD', hkd] })), bank: [out('P', 'M1', 1000), ...rows.map((amount, index) => into(`X${index}`, 'M1', amount))] }); return rows.map((_amount, index) => result.of(`X${index}`).owed.fxChannel); };
    assert.deepEqual([hints(7800, 7800), hints(7000, 7000), hints(7800, 7000), hints(7800), hints(6900)], [['', ''], ['', ''], ['', ''], ['FX-HSBC'], ['FX-HSBC']], `${contents}`);
  }
});

test('收款先被另一张单认走、付款又不在本期的那张：人工填成它的，抵的是它自己的，别的单缺着的照旧', () => {
  // X 9500 用 T1 的 Reference 对上 T1，其实是 T2 的（付款不在本期，收款金额与 T1 相同）；T3 与 T2 同一个换汇渠道，收款真的没到。
  const at = { pay: 'SCB-GB' };
  const plain = (bank, repairs = [repairRow({ no: 'T1', side: 'in', ref: 'M1', amount: 9500 })]) => match({ transfers: sharing(['T1', 1000, 9500], ['T2', 1200, 9500, at], ['T3', 700, 6800, at]), repairs, bank });
  const rows = [into('X', 'M1', 9500)];
  const both = plain([out('P1', 'M1', 1000), out('P3', 'M1', 700, AT_SCB), ...rows]);
  assert.deepEqual([both.of('X').matched, amountsLeft(both), leftAfter(both, ['X'], rows, 'FX-SCB')], [true, [['T3', 'row-absent', '6800']], [['T3', '6800']]]);
  // 多对1 合用 G 的 T1、T2、T4；T5 的主对账Id 恰好也是 G、金额与 T2 相同，X 先被它认走。T2 由别人发起，填的是别人的。
  const pooled = ['T1', 'T2', 'T4'].map((no, index) => repairRow({ no, side: 'in', ref: 'G', type: '多对1', amount: [6800, 9500, 23000][index] }));
  const from = (pay, hkd, main, extra) => ({ pay, recv: 'HSBC-SG', into: ['HKD', hkd], main, ...extra });
  const orders = (pay) => [transferRow({ no: 'T1', ...from('SCB-GB', 6800, 'M1') }), transferRow({ no: 'T2', ...from(pay, 9500, 'M2') }), transferRow({ no: 'T4', ...from('SCB-GB', 23000, 'M4') }), transferRow({ no: 'T5', main: 'G', into: ['HKD', 9500] })];
  const X = [into('X', 'G', 9500, { channel: 'HSBC', region: 'SG' })];
  for (const [pay, fx] of [['UBS-LU', 'FX-UBS'], ['BNP-AU', 'FX-HSBC']]) {
    const result = match({ transfers: orders(pay), repairs: pooled, bank: [out('P1', 'M1', 1000, AT_SCB), out('P4', 'M4', 1000, AT_SCB), out('P5', 'G', 1000), ...X] });
    const lacking = [['T1', '6800'], ['T4', '23000']];
    assert.deepEqual([result.missing.map(({ orderNo, amount }) => [orderNo, amount]), leftAfter(result, ['X'], X, fx)], [lacking, lacking], pay);
  }
});

test('金额与哪一笔都不等的收款：先算给差得最少的那一笔，说明里点的、填好抵掉的都是它；差得一样的照原来的先后，能抵的笔数不少', () => {
  const orders = [['T1', 1000, 3000], ['T2', 1200, 5000], ['T3', 1400, 7800]];
  const [one, two] = orders;
  // 返回 [运行时哪几张是金额不符, 这几行都填好以后还缺的]。
  const run = (list, rows, repairs = []) => {
    const result = match({ transfers: sharing(...list), repairs, bank: list.map(([no, usd]) => out(`P-${no}`, 'M1', usd)), buyers: rows });
    return [result.missing.filter(({ status }) => status === 'mismatch').map(({ orderNo }) => orderNo), leftAfter(result, rows.map((cells) => bankColumns(cells).bizId), rows).map(([no, amount]) => `${no} ${amount}`), result];
  };
  const some = (...args) => run(...args).slice(0, 2);
  const x = (amount, extra) => into('X', 'M1', amount, extra);
  assert.deepEqual(some(orders, [x(7790)]), [['T3'], ['T1 3000', 'T2 5000']]);
  assert.deepEqual(some(orders, [x(4990), into('Y', 'M1', 7790)]), [['T2', 'T3'], ['T1 3000']]);
  const notes = Object.fromEntries(run(orders, [x(7790)])[2].missing.map(({ orderNo, note }) => [orderNo, note]));
  assert.match(notes.T3, /单号相同的流水：X（7790 HKD）/);
  assert.match(notes.T1, /单号相同的流水 X 已经算到别的收款上/);
  // 加不加手续费看近的；差得一样的按订单号。
  const near = [one, ['T2', 1200, 3100]];
  assert.deepEqual([x(3095, { fee: -85 }), x(3200, { fee: -195 }), x(3050)].map((row) => some(near, [row])), [[['T2'], ['T1 3000']], [['T1'], ['T2 3100']], [['T1'], ['T2 3100']]]);
  // 1对多 按各笔的金额比。
  const parted = [two, ['T3', 1400, 7800]];
  assert.deepEqual(some(parted, [x(6790)], splitIn('T3', [['R8', 1000], ['R9', 6800]])), [['T3'], ['T2 5000', 'T3 1000']]);
  // Y 只能是 T2 的，X 两张都可以：X 离 T2 近，也让给 T1，两张都抵掉。
  assert.deepEqual(some([one, two], [x(4990), into('Y', 'R2', 4000)], [repairRow({ no: 'T2', side: 'in', ref: 'R2' })]), [['T1', 'T2'], []]);
});

test('1对多 只对上一部分，另一笔写主对账Id 到账：列入待确认、按到账算，不照自己的资金性质填，也不当成重复到账', () => {
  const place = { channel: 'SCB', region: 'GB' };
  const transfer = transferRow({ no: 'T1', main: 'M1', recv: 'SCB-GB' });
  const run = (amount, { extra = {}, parts = [['R8', 3000], ['R9', 4800]], others = {} } = {}) => match({ transfers: [transfer, ...(others.transfers || [])], repairs: [oneToOne[0], ...splitIn('T1', parts), ...(others.repairs || [])],
    bank: [out('A', 'RO'), into('B', 'R8', parts[0][1], place), ...[].concat(amount).map((value, index) => into(`C${index || ''}`, 'M1', value, { ...place, ...extra })), ...(others.bank || [])] });
  const owed = { text: '调拨单 T1 的收款由你作为发起方回填', fxChannel: 'FX-HSBC' };
  for (const type of ['FundTransfer-in', 'Inbound&FX', 'FX-buy', 'Inbound']) {
    const result = run(4800, { extra: { type } });
    assert.deepEqual([result.brief('B'), result.of('C').reason, result.of('C').owed, result.missing, result.counted], [FX(), 'transfer-mismatch', owed, [], ['C']], type);
    assert.match(result.of('C').basis, /单号 M1 是调拨单 T1 的主对账Id。这张单的收款是 1对多，已经用 Reference 对上一部分，还差 4800 HKD；这一行 4800 HKD，没有自动算上/);
  }
  // 金额差 10：仍算缺，人工填好就抵掉。
  const near = run(4790);
  assert.deepEqual([near.of('C').owed, amountsLeft(near), leftAfter(near, ['C'], [into('C', 'M1', 4790, place)])], [owed, [['T1', 'mismatch', '4800']], []]);
  // 两笔金额相同：第二笔不是重复；再多来一行，两行都分不出是哪一行，不给建议值。金额是已对上的那一笔、不是还差的那一笔的，才像重复。
  const halves = [['R8', 3900], ['R9', 3900]];
  assert.deepEqual([run(3900, { parts: halves }).of('C').reason, run(3900, { parts: halves }).missing], ['transfer-mismatch', []]);
  const more = run([3900, 3900], { parts: halves });
  assert.deepEqual([more.of('C').owed.fxChannel, more.of('C1').owed.fxChannel, more.missing], ['', '', []]);
  assert.deepEqual([run(3000).of('C').reason, run(3000).of('C').owed.fxChannel, amountsLeft(run(3000))], ['already-matched', '', [['T1', 'mismatch', '4800']]]);
  // 还差两笔的，合成一行到账也算；各笔分开到账的各给各的，同一笔来了两行的都不给。
  const three = { parts: [['R8', 3000], ['R9', 2000], ['R7', 2800]] };
  assert.deepEqual(run(4800, three).of('C').owed, owed);
  const hintsOf = (amounts) => { const result = run(amounts, three); return amounts.map((_amount, index) => result.of(`C${index || ''}`).owed.fxChannel); };
  assert.deepEqual([hintsOf([2000, 2800]), hintsOf([2000, 2000]), hintsOf([4800, 4800])], [['FX-HSBC', 'FX-HSBC'], ['', ''], ['', '']]);
  // 另一张单共用主对账Id、收款没到：这一行的金额是 T1 差的那一笔，缺的是 T2；两张的换汇渠道不同，不给建议值。
  const others = { transfers: [transferRow({ no: 'T2', main: 'M1', pay: 'SCB-GB', out: ['EUR', 500], recv: 'SCB-GB', into: ['HKD', 4300] })], repairs: [repairRow({ no: 'T2', side: 'out', ref: 'RO2', currency: 'EUR', amount: 500 })],
    bank: [out('P2', 'RO2', 500, { ...place, currency: 'EUR' })] };
  const both = run(4800, { others });
  assert.deepEqual([both.of('C').owed.fxChannel, amountsLeft(both)], ['', [['T2', 'row-absent', '4300']]]);
  // 金额差一点的，填的是哪张单付款渠道的换汇渠道，就抵哪一张；与两张都不同的按先后。
  const close = run(4790, { others });
  const rows = [into('C', 'M1', 4790, place)];
  assert.deepEqual(['FX-HSBC', 'FX-SCB', 'FX-UBS'].map((fx) => leftAfter(close, ['C'], rows, fx)), [[['T2', '4300']], [['T1', '4800']], [['T2', '4300']]]);
  // 付款是 1对多 的一样说明。
  const paid = match({ transfers: [transfer], repairs: [repairRow({ no: 'T1', side: 'out', ref: 'P8', type: '1对多', amount: 600 }), repairRow({ no: 'T1', side: 'out', ref: 'P9', type: '1对多', amount: 400 })], bank: [out('A', 'P8', 600), out('B', 'M1', 400)] });
  assert.match(paid.of('B').basis, /这张单的付款是 1对多，已经用 Reference 对上一部分，还差 400 USD/);
});

test('1对多 对上一部分的，还在等的那一行不自动算给别的单：分不出是哪一张的，收款、付款都一样', () => {
  const transfer = transferRow({ no: 'T1', main: 'M1' });
  const repairs = [oneToOne[0], ...splitIn('T1', [['R8', 3000], ['R9', 4800]]), repairRow({ no: 'T2', side: 'out', ref: 'RO2', currency: 'EUR', amount: 500 })];
  // T2 的整笔收款正好是 T1 还差的 4800，渠道、主对账Id 都相同。
  const run = (extra, rows, paid = {}) => match({ transfers: [transfer, transferRow({ no: 'T2', main: 'M1', out: ['EUR', 500], into: ['HKD', 4800], ...extra })], repairs, bank: [out('A', 'RO'), ...(paid ? [out('A2', 'RO2', 500, { currency: 'EUR', ...paid })] : [])],
    buyers: [into('B', 'R8', 3000), ...rows.map((biz) => into(biz, 'M1', 4800))] });
  const scb = { channel: 'SCB', region: 'GB' };
  // 两张应填的换汇渠道不同，不给建议值；相同的照给。这一行算在 T1 上，缺的是 T2。
  for (const [extra, paid, hint] of [[{ pay: 'SCB-GB' }, scb, ''], [{}, {}, 'FX-HSBC']]) {
    const result = run(extra, ['C'], paid);
    assert.deepEqual([result.brief('B'), result.of('C').reason, result.of('C').owed.fxChannel, result.counted, amountsLeft(result)], [FX(), 'transfer-mismatch', hint, ['C'], [['T2', 'row-absent', '4800']]], hint);
    assert.match(result.of('C').basis, /单号 M1 是调拨单 T1 的主对账Id。这张单的收款是 1对多，已经用 Reference 对上一部分，还差 4800 HKD；这一行 4800 HKD，没有自动算上/);
    // 两行都到了：各算一张的，都待确认，不缺；行数不比等着的多。
    const full = run(extra, ['C', 'D'], paid);
    assert.deepEqual([['C', 'D'].map((biz) => [full.of(biz).matched, full.of(biz).kind, full.of(biz).owed.fxChannel]), full.missing], [Array(2).fill([false, 'pending', hint]), []]);
  }
  // T2 的付款不在本次对账单里、T2 由别人发起的，同样说不准。
  for (const [extra, paid] of [[{ pay: 'SCB-GB' }, null], [{ pay: 'DB-US' }, { channel: 'DB', region: 'US' }]]) {
    const result = run(extra, ['C'], paid);
    assert.deepEqual([result.of('C').matched, result.of('C').reason, result.of('C').owed.fxChannel, result.missing], [false, 'transfer-mismatch', '', []]);
  }
  // T1 的几笔都用 Reference 对上了，不再等：那一行就是 T2 的。
  const settled = match({ transfers: [transfer, transferRow({ no: 'T2', main: 'M1', out: ['EUR', 500], into: ['HKD', 4800] })], repairs, bank: [out('A', 'RO'), out('A2', 'RO2', 500, { currency: 'EUR' })], buyers: [into('B', 'R8', 3000), into('B9', 'R9', 4800), into('C', 'M1', 4800)] });
  assert.deepEqual([settled.brief('C'), settled.missing], [FX(), []]);
  // 是不是还在等的那一行，看加上手续费之后的：4795 + 5 分不出是哪一张的；4800 + 5 就是收 4805 的 T2 的。
  const withFee = (due, amount) => match({ transfers: [transfer, transferRow({ no: 'T2', main: 'M1', out: ['EUR', 500], into: ['HKD', due] })], repairs, bank: [out('A', 'RO'), out('A2', 'RO2', 500, { currency: 'EUR' })], buyers: [into('B', 'R8', 3000), into('C', 'M1', amount, { fee: 5 })] });
  assert.deepEqual([withFee(4800, 4795).brief('C'), withFee(4805, 4800).brief('C')], [[false, 'pending', 'transfer-mismatch', ''], FX()]);
  // 付款一侧：T1 换汇，付 400；T2 不换汇，付款是 1对多 600 + 400，只对上 600。单号 M1 的 400 可能是 T2 的，不照 T1 填。
  const paying = match({ transfers: [transferRow({ no: 'T1', main: 'M1', out: ['USD', 400] }), transferRow({ no: 'T2', main: 'M1', into: ['USD', 1000] })], repairs: [['P8', 600], ['P9', 400]].map(([ref, amount]) => repairRow({ no: 'T2', side: 'out', ref, type: '1对多', amount })),
    bank: [out('A', 'P8', 600), out('C', 'M1', 400)] });
  assert.deepEqual([paying.of('C').matched, paying.of('C').reason], [false, 'transfer-mismatch']);
});

test('不在自己渠道里的，正好是别的单在它自己渠道里的那一行就不去认：到了的不报缺，没到的照报', () => {
  // T1 的收款在 UBS-LU，1对多 对上一部分；T2 的主对账Id 相同，收款在 SCB-GB，金额正好是 T1 还差的 4800，没有到。
  const T1 = transferRow({ no: 'T1', main: 'M1' });
  const paid = repairRow({ no: 'T2', side: 'out', ref: 'RO2', amount: 615 });
  const T2 = { mine: [transferRow({ no: 'T2', main: 'M1', out: ['USD', 615], recv: 'SCB-GB', into: ['HKD', 4800] }), out('A2', 'RO2', 615)],
    theirs: [transferRow({ no: 'T2', main: 'M1', pay: 'UBS-LU', out: ['USD', 615], recv: 'SCB-GB', into: ['HKD', 4800] }), out('A2', 'RO2', 615, { channel: 'UBS', region: 'LU' })] };
  for (const [name, lacking] of [['mine', [['T2', 'channel-absent', '4800']]], ['theirs', []]]) {
    const [transfer, payment] = T2[name];
    const rows = [into('B', 'R8', 3000), into('C', 'M1', 4800)];
    const result = match({ transfers: [T1, transfer], repairs: [oneToOne[0], ...splitIn('T1', [['R8', 3000], ['R9', 4800]]), paid], bank: [out('A', 'RO'), payment], buyers: rows });
    assert.deepEqual([result.of('C').matched, result.of('C').reason, result.of('C').owed.fxChannel, amountsLeft(result), leftAfter(result, ['C'], rows)], [false, 'transfer-mismatch', 'FX-HSBC', lacking, lacking.map(([no, , amount]) => [no, amount])], name);
    // 1对1 的重复到账也不被别的渠道的单认走，照样列为重复。
    const again = match({ transfers: [T1, transferRow({ no: 'T3', main: 'M1', pay: name === 'mine' ? 'HSBC-SG' : 'UBS-LU', recv: 'SCB-GB' })], repairs: oneToOne, bank: [out('A', 'RO')], buyers: [into('X', 'RI'), into('X2', 'M1')] });
    assert.deepEqual([again.brief('X'), again.of('X2')?.reason], [FX(), 'already-matched'], name);
    // 别的单就是它自己渠道里没有、只在别处来了一行的，仍照“渠道不一致”列出来。
    const away = match({ transfers: [T1, transfer], repairs: [...oneToOne, paid], bank: [out('A', 'RO'), payment, into('B', 'RI')], buyers: [into('C', 'M1', 4800, { channel: 'DB', region: 'US' })] });
    assert.deepEqual([away.of('C').reason, away.missing], ['bank-mismatch', []], name);
  }
  // T1、T2 收到 UBS-LU，T3 收到 DB-US，金额相同：到了两行 UBS-LU，不论在哪份对账单里，缺的都只是 T3。
  const nos = ['T1', 'T2', 'T3'];
  const go = (bank, buyers) => match({ transfers: nos.map((no) => transferRow({ no, main: 'M1', recv: no === 'T3' ? 'DB-US' : 'UBS-LU' })), repairs: nos.map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` })), bank: [...nos.map((no) => out(`OUT-${no}`, `RO-${no}`)), ...bank], buyers });
  const [X, Y] = [into('X', 'M1'), into('Y', 'M1')];
  for (const [bank, buyers] of [[[X], [Y]], [[X, Y], []], [[], [X, Y]]]) assert.deepEqual(amountsLeft(go(bank, buyers)), [['T3', 'channel-absent', '7800']]);
  assert.deepEqual(amountsLeft(go([X], [Y, into('Z', 'M1', 7800, { channel: 'DB', region: 'US' })])), []);
  // 方向或币种不同的，不是那张单的：T1 该在 UBS-LU 收 1000 USD，这一行在 DB-US；T2 是从 DB-US 付 1000 USD，或在 DB-US 收 1000 EUR。
  for (const other of [{ pay: 'DB-US' }, { pay: 'UBS-LU', recv: 'DB-US', into: ['EUR', 1000] }]) {
    const apart = match({ transfers: [transferRow({ no: 'T1', main: 'M1', out: ['EUR', 900], into: ['USD', 1000] }), transferRow({ no: 'T2', main: 'M1', ...other })], bank: [into('X', 'M1', 1000, { channel: 'DB', region: 'US', currency: 'USD' })] });
    assert.deepEqual([apart.brief('X'), apart.claims], [[true, 'pending', 'bank-mismatch', ''], ['X|T1|1']], JSON.stringify(other));
  }
});

test('收款在别的渠道里来了样样相同的两行，那个渠道另有别人发起的单也用这个单号：不算缺，两行都由我处理、列入待确认', () => {
  // T1（我发起）该在 UBS-LU 收 7800，两行都在 DB-US；T9（UBS-LU 发起）在 DB-US 收 3000，共用 M1。
  const at = { channel: 'DB', region: 'US' };
  const run = (...rows) => match({ transfers: [transferRow({ no: 'T1', main: 'M1' }), transferRow({ no: 'T9', main: 'M1', pay: 'UBS-LU', recv: 'DB-US', out: ['USD', 385], into: ['HKD', 3000] })], repairs: [oneToOne[0]], bank: [out('A', 'RO'), ...rows] });
  const two = run(into('P', 'M1', 7800, at), into('Q', 'M1', 7800, at));
  for (const biz of ['P', 'Q']) {
    const { reason, mine, byMe, owed, basis } = two.of(biz);
    assert.deepEqual([reason, mine, byMe, owed], ['main-id-multiple', true, false,
      { text: '调拨单 T1 的收款由你作为发起方回填；这个单号还对得上不由你回填的调拨单 T9，请先核对是哪一张的', fxChannel: '' }], biz);
    assert.match(basis, /调拨单 T1 的主对账Id M1 对上 2 行方向、币种、金额都相同的流水，分不出是哪一行/);
  }
  assert.deepEqual(two.missing, []);
  // 别人发起、收在另一处的 T0 也等着同样的金额，排在 T1 前面：照样归我处理。
  const three = match({ transfers: [transferRow({ no: 'T0', main: 'M1', pay: 'UBS-LU', recv: 'JPM-US' }), transferRow({ no: 'T1', main: 'M1' }), transferRow({ no: 'T9', main: 'M1', pay: 'UBS-LU', recv: 'DB-US', out: ['USD', 385], into: ['HKD', 3000] })],
    repairs: [oneToOne[0]], bank: [out('A', 'RO'), into('P', 'M1', 7800, at), into('Q', 'M1', 7800, at)] });
  assert.deepEqual([three.of('P').mine, /^调拨单 T1 的收款由你作为发起方回填/.test(three.of('P').owed?.text)], [true, true]);
  // 只有一行的，用主对账Id 对上，渠道不符待确认；金额不是 T1 的那一行是 T9 的，不归我。
  const one = run(into('P', 'M1', 7800, at), into('R', 'M1', 2990, at));
  assert.deepEqual([one.brief('P'), one.of('P').mine, one.of('R').mine, one.missing], [[true, 'pending', 'bank-mismatch', ''], true, false, []]);
});

test('没对上的依据：两边都对上的单不说还差；先举还没找到流水的单；只有渠道不同的写出两边的渠道', () => {
  const transfer = transferRow({ no: 'T1', main: 'M1' });
  const received = [into('B', 'RI')];
  // 1对1、1对多 都对上了，又来一行写主对账Id 的零头。
  for (const [repairs, rows] of [[oneToOne, received], [[oneToOne[0], ...splitIn('T1', [['R8', 3000], ['R9', 4800]])], [into('B', 'R8', 3000), into('C', 'R9', 4800)]]]) {
    const result = match({ transfers: [transfer], repairs, bank: [out('A', 'RO'), out('FEE', 'M1', 25)], buyers: rows });
    assert.equal(result.of('FEE').reason, 'transfer-mismatch');
    assert.match(result.of('FEE').basis, /方向、币种或金额不符：流水是出 25 USD，调拨单 T1 付 1000 USD、收 7800 HKD$/);
  }
  // T1 对齐了，T2 差 200：说的是 T2。
  const T2 = transferRow({ no: 'T2', main: 'M1', out: ['USD', 700], into: ['HKD', 5460] });
  const parts = [['P8', 500], ['P9', 200]].map(([ref, amount]) => repairRow({ no: 'T2', side: 'out', ref, type: '1对多', amount }));
  const two = match({ transfers: [transfer, T2], repairs: [...oneToOne, ...parts], bank: [out('A', 'RO'), out('A2', 'P8', 500), out('X', 'M1', 30)], buyers: received });
  assert.match(two.of('X').basis, /单号 M1 是调拨单 T2 的主对账Id。这张单的付款是 1对多，已经用 Reference 对上一部分，还差 200 USD/);
  // 还没找到流水的 T2 排在后面，也先举它。
  const plain = match({ transfers: [transfer, T2], repairs: oneToOne, bank: [out('A', 'RO'), out('X', 'M1', 690)], buyers: received });
  assert.match(plain.of('X').basis, /流水是出 690 USD，调拨单 T2 付 700 USD、收 5460 HKD$/);
  // 又来一行在 DB-US 的：方向、币种、金额都相同，差的是渠道；方向不同的不提渠道。
  const away = { channel: 'DB', region: 'US' };
  const nos = ['T1', 'T2'];
  const shared = match({ transfers: nos.map((no) => transferRow({ no, main: 'M1' })), repairs: nos.map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` })), bank: [...nos.map((no) => out(`OUT-${no}`, `RO-${no}`)), into('X', 'M1')], buyers: [into('Y', 'M1', 7790, away)] });
  assert.match(shared.of('Y').basis, /流水是入 7790 HKD，调拨单 T1 付 1000 USD、收 7800 HKD；渠道不符：流水的渠道是「DB-US」，调拨单 T1 的清结算收款银行是「UBS-LU」$/);
  const partly = match({ transfers: [transfer], repairs: [oneToOne[0], ...splitIn('T1', [['R8', 3000], ['R9', 4800]])], bank: [out('A', 'RO')], buyers: [into('B', 'R8', 3000), into('C', 'M1', 4800, away)] });
  assert.match(partly.of('C').basis, /还差 4800 HKD；这一行 4800 HKD，没有自动算上；渠道不符：流水的渠道是「DB-US」，调拨单 T1 的清结算收款银行是「UBS-LU」$/);
  const paid = match({ transfers: [transfer], repairs: oneToOne, bank: [out('A', 'RO'), out('X', 'M1', 900, away)], buyers: received });
  assert.match(paid.of('X').basis, /；渠道不符：流水的渠道是「DB-US」，调拨单 T1 的清结算付款银行是「HSBC-SG」$/);
  const euro = match({ transfers: [transfer], repairs: oneToOne, bank: [out('A', 'RO'), out('X', 'M1', 900, { ...away, currency: 'EUR' })], buyers: received });
  assert.doesNotMatch(euro.of('X').basis, /渠道不符/);
  // 收款账户名取不出开户地的，没有渠道可写。
  const unnamed = match({ transfers: [transferRow({ no: 'T1', main: 'M1', 收款账户名: '主体' })], repairs: [oneToOne[0]], bank: [out('A', 'RO')], buyers: [into('X', 'M1', 7790)] });
  assert.match(unnamed.of('X').basis, /流水是入 7790 HKD，调拨单 T1 付 1000 USD、收 7800 HKD$/);
  // 两张 1对多 都还差：先说收款就在这个渠道的那张。
  const T3 = transferRow({ no: 'T3', main: 'M1', out: ['USD', 700], recv: 'DB-US', into: ['HKD', 5460] });
  const pair = match({ transfers: [transfer, T3], repairs: [oneToOne[0], ...splitIn('T1', [['R8', 3000], ['R9', 4800]]), repairRow({ no: 'T3', side: 'out', ref: 'RO3', amount: 700 }), ...splitIn('T3', [['P8', 960], ['P9', 4500]])],
    bank: [out('A', 'RO'), out('A3', 'RO3', 700)], buyers: [into('B', 'R8', 3000), into('C', 'P8', 960, away), into('X', 'M1', 4400, away)] });
  assert.match(pair.of('X').basis, /调拨单 T3 的主对账Id。这张单的收款是 1对多，已经用 Reference 对上一部分，还差 4500 HKD；这一行 4400 HKD，没有自动算上$/);
  // 哪一张都不像的，也先举还没找到流水的 T2。
  const none = match({ transfers: [transfer, T2], repairs: oneToOne, bank: [out('A', 'RO')], buyers: [...received, into('X', 'M1', 5, { ...away, currency: 'JPY' })] });
  assert.match(none.of('X').basis, /流水是入 5 JPY，调拨单 T2 付 700 USD、收 5460 HKD$/);
});

test('与已经对上的那一行重复，币种为空或借贷两列都有金额的：说不准的当作相同，列入待确认，不照自己的资金性质填', () => {
  const place = { channel: 'SCB', region: 'GB' };
  for (const recon of ['RI', 'M1']) for (const type of ['Inbound&FX', 'FX-buy', 'Inbound', 'FundTransfer-in']) for (const extra of [{ currency: '' }, { debit: 0.01 }]) {
    const result = match({ transfers: [transferRow({ no: 'T1', main: 'M1', recv: 'SCB-GB' })], repairs: oneToOne, bank: [out('A', 'RO'), into('B', 'RI', 7800, place), into('C', recon, 7800, { ...place, type, ...extra })] });
    assert.deepEqual([result.brief('B'), result.brief('C'), result.missing], [FX(), [false, 'pending', 'already-matched', ''], []], `${recon} ${type} ${JSON.stringify(extra)}`);
    assert.match(result.of('C').basis, /调拨单 T1 的收款 7800 HKD 已经对上流水 B，这一行多出来，请核对是否重复/);
  }
  // FundType 说是付款的，不是收款的重复。
  const paid = match({ transfers: [transferRow({ no: 'T1', main: 'M1', recv: 'SCB-GB' })], repairs: oneToOne, bank: [out('A', 'RO'), into('B', 'RI', 7800, place), into('C', 'RI', 7800, { ...place, type: 'FundTransfer-out', debit: 0.01 })] });
  assert.equal(paid.of('C').reason, 'transfer-mismatch');
});

test('几张单共用主对账Id、收款都到了：1对多 的那张不再拆开报缺', () => {
  const transfers = ['T1', 'T2'].map((no) => transferRow({ no, main: 'M1' }));
  const repairs = [repairRow({ no: 'T1', side: 'out', ref: 'RO1' }), repairRow({ no: 'T2', side: 'out', ref: 'RO2' }), ...splitIn('T2', [['R1', 3000], ['R2', 4800]])];
  const bank = [out('A', 'RO1'), out('B', 'RO2'), into('X', 'M1')];
  const both = match({ transfers, repairs, bank, buyers: [into('Y', 'M1')] });
  assert.deepEqual([both.brief('X'), both.of('Y').reason, both.missing, both.counted], [FX(), 'main-id-multiple', [], ['Y']]);
  // 另一行按设置不校验：缺的是整笔一条，填好就抵掉。
  const skipped = [into('S', 'M1', 7800, { type: 'Inbound' })];
  const left = match({ transfers, repairs, bank: [...bank, ...skipped], skip: ['S'] });
  assert.deepEqual([amountsLeft(left), leftAfter(left, ['S'], skipped)], [[['T2', 'skipped', '7800']], []]);
  // T2 自己的 Reference 又有一行在待确认里：按各笔拆分列，不然填好那一行，整张单就都算填好了。
  const own = [into('Y', 'R1', 2990)];
  const apart = match({ transfers, repairs, bank: [...bank, ...skipped], buyers: own, skip: ['S'] });
  assert.deepEqual([amountsLeft(apart), leftAfter(apart, ['Y'], own)], [[['T2', 'mismatch', '3000'], ['T2', 'skipped', '4800']], [['T2', '4800']]]);
});

test('1对多 整笔写主对账Id 到账、因别的原因待确认的：按整笔看，不拆成各笔报缺；单号只是其中一笔的 Reference 的不算整笔', () => {
  const split = splitIn('T1', [['R8', 3000], ['R9', 4800]]);
  const apart = [['T1', 'mismatch', '3000'], ['T1', 'row-absent', '4800']];
  const twice = ['2026-12-01 10:00:00', '2026-12-02 10:00:00'].map((time) => transferRow({ no: 'T1', main: 'M1', 完成时间: time }));
  const unnamed = [transferRow({ no: 'T1', main: 'M1', 收款账户名: '主体' })];
  // 同一订单号两份内容；主对账Id 还被一张付款金额为 0 的单共用；收款账户名取不出开户地、FundType 又不是调拨的。
  for (const [transfers, extra, reason] of [[twice, {}, 'order-problem'], [[transferRow({ no: 'T1', main: 'M1' }), transferRow({ no: 'T2', main: 'M1', out: ['USD', 0] })], {}, 'order-problem'], [unnamed, { type: 'Inbound' }, 'account-name']]) {
    const run = (amount, recon = 'M1') => { const rows = [into('X', recon, amount, extra)]; const result = match({ transfers, repairs: [oneToOne[0], ...split], bank: [out('A', 'RO')], buyers: amount ? rows : [] }); return [result, rows]; };
    const [whole, rows] = run(7800);
    const own = (result) => amountsLeft(result).filter(([no]) => no === 'T1');
    assert.deepEqual([whole.of('X').reason, own(whole), leftAfter(whole, ['X'], rows).filter(([no]) => no === 'T1')], [reason, [], []], reason);
    assert.deepEqual(whole.arrived.map(({ flows, receipts }) => [flows.map(({ bizId }) => bizId), receipts.map(({ amount }) => amount)]), [[['X'], ['3000', '4800']]]);
    // 差 10 的、写成其中一笔的 Reference 的，说不准别的几笔到没到，按各笔列；一行都没有的也一样。
    assert.deepEqual([own(run(7790)[0]).map(([, , amount]) => amount), own(run(7800, 'R8')[0])], [['3000', '4800'], apart], reason);
    assert.deepEqual(own(run(0)[0]).map(([, , amount]) => amount), ['3000', '4800'], reason);
  }
  // 两张单共用主对账Id，整笔的一行算给了 T1；T2 的一笔 Reference 上来了一行、金额是整笔的：T2 两笔都列。
  const transfers = ['T1', 'T2'].map((no) => transferRow({ no, main: 'M1' }));
  const result = match({ transfers, repairs: [oneToOne[0], repairRow({ no: 'T2', side: 'out', ref: 'RO2' }), ...splitIn('T2', [['R1', 3000], ['R2', 4800]])], bank: [out('A', 'RO'), out('A2', 'RO2')], buyers: [into('X', 'M1'), into('Y', 'R1')] });
  assert.deepEqual([result.brief('X'), amountsLeft(result)], [FX(), [['T2', 'mismatch', '3000'], ['T2', 'row-absent', '4800']]]);
  // 几笔写的是同一个 Reference，那一行就是整笔。
  const joined = match({ transfers, repairs: [oneToOne[0], repairRow({ no: 'T2', side: 'out', ref: 'RO2' }), ...splitIn('T2', [['R1', 3000], ['R1', 4800]])], bank: [out('A', 'RO'), out('A2', 'RO2')], buyers: [into('X', 'M1'), into('Y', 'R1', 7800, { type: 'Inbound' })] });
  assert.deepEqual([joined.brief('X'), joined.missing], [FX(), []]);
});

test('单号是一张单自己的 Reference 时，写它没有对上的真正原因，不说成几张单共用的主对账Id', () => {
  for (const [extra, reason, text] of [[{ result: '修复失败' }, 'repair-issue', /处理结果不是“修复成功”/], [{ type: '多对多' }, 'repair-issue', /Type「多对多」认不出/], [{ type: '多对1（轧差合并）' }, 'netting', /轧差合并，未自动处理：调拨单 T2/]]) {
    const result = match({ transfers: ['T1', 'T2'].map((no) => transferRow({ no, main: 'M1' })), repairs: [repairRow({ no: 'T2', side: 'out', ref: 'X2', ...extra })], bank: [out('F2', 'M1'), out('F1', 'X2')] });
    assert.equal(result.of('F1').reason, reason);
    assert.match(result.of('F1').basis, text);
    assert.doesNotMatch(result.of('F1').basis, /共用主对账Id/);
  }
  // 出、入写了同一个 Reference，用不上的是出那一笔：入账没对上的原因是金额不符。
  const sided = match({ transfers: [transferRow({ no: 'T1' })], repairs: [repairRow({ no: 'T1', side: 'out', ref: 'R', result: '修复失败' }), repairRow({ no: 'T1', side: 'in', ref: 'R' })], bank: [out('A', 'R'), into('B', 'R', 7790)] });
  assert.deepEqual([sided.of('A').reason, sided.of('B').reason], ['repair-issue', 'transfer-mismatch']);
});

test('调拨单本身有问题、收款却说得准的：到没到照样查；收款说不准的，在付款那一行提醒没有核对', () => {
  const twice = (extra, first = {}) => [transferRow({ no: 'T1', ...first }), transferRow({ no: 'T1', ...first, ...extra })];
  const run = (transfers, buyers = []) => match({ transfers, repairs: oneToOne, bank: [out('A', 'RO')], buyers });
  const absent = [['T1', 'channel-absent', 'UBS-LU', '7800']];
  // 两份只差完成时间、付款金额，或付款金额为 0：等的收款是同一笔。
  for (const transfers of [twice({ 完成时间: '2026-12-02 10:00:00' }), twice({ out: ['USD', 1001] }), twice({ pay: 'SCB-GB' }), [transferRow({ no: 'T1', out: ['USD', 0] })]]) {
    const result = run(transfers);
    assert.deepEqual([result.of('A').reason, missingOf(result)], ['order-problem', absent]);
    assert.doesNotMatch(result.of('A').basis, /没有核对/);
    assert.match(result.missing[0].note, /^这张单.+，付款、收款都没有自动核对$/);
    const arrived = run(transfers, [into('B', 'RI')]);
    assert.deepEqual([arrived.of('B').reason, arrived.of('B').owed.text, arrived.missing], ['order-problem', '调拨单 T1 的收款由你作为发起方回填', []]);
    const near = [into('B', 'RI', 7790)];
    assert.deepEqual([amountsLeft(run(transfers, near)), leftAfter(run(transfers, near), ['B'], near)], [[['T1', 'mismatch', '7800']], []]);
  }
  // 收款的渠道、币种、金额各份不同，或金额为 0：不知道等哪一笔。
  for (const transfers of [twice({ recv: 'SCB-GB' }), twice({ into: ['EUR', 7800] }), twice({ into: ['HKD', 7801] }), [transferRow({ no: 'T1', into: ['HKD', 0] })]]) {
    const result = run(transfers);
    assert.deepEqual(result.missing, []);
    assert.match(result.of('A').basis, /它的收款也由你作为发起方回填，到没到这次没有核对：请更正这张单后重新运行，或自己核对$/);
    // 收款那一行自己已经写明由谁回填，不重复提醒。
    assert.doesNotMatch(run(transfers, [into('B', 'RI')]).of('B').basis, /没有核对/);
  }
  // 币种为空也是单子本身有问题：付款币种为空的，收款照样查；收款币种为空的不知道等哪一笔，付款那一行提醒。
  const blank = (extra) => match({ transfers: [transferRow({ no: 'T1', main: 'M1', ...extra })], bank: [out('A', 'M1')] });
  const [payless, into2] = [blank({ out: ['', 1000] }), blank({ into: ['', 7800] })];
  assert.deepEqual([payless.of('A').reason, missingOf(payless), /没有核对/.test(payless.of('A').basis)], ['order-problem', absent, false]);
  assert.deepEqual([into2.of('A').reason, into2.missing, /没有核对/.test(into2.of('A').basis)], ['order-problem', [], true]);
  // 别人发起的不提醒，也不查。
  const others = match({ transfers: twice({ into: ['HKD', 7801] }, { pay: 'UBS-LU', recv: 'SCB-GB' }), repairs: oneToOne, bank: [out('A', 'RO', 1000, { channel: 'UBS', region: 'LU' })] });
  assert.deepEqual([others.missing, /没有核对/.test(others.of('A').basis)], [[], false]);
});

test('收款账户名取不出开户地：其余都相同的那一行就是它，不论单号写哪一种、FundType 是什么，都不算缺', () => {
  const run = (recon, type, amount = 7800, fee = undefined) => match({ transfers: [transferRow({ no: 'T1', main: 'M1', 收款账户名: '主体' })], repairs: oneToOne, bank: [out('A', 'RO'), into('X', recon, amount, { type, fee })] });
  for (const recon of ['RI', 'M1']) for (const type of ['FundTransfer-in', 'Inbound', 'Wire Return']) {
    const result = run(recon, type);
    assert.deepEqual([result.of('X').reason, result.missing], ['account-name', []], `${recon} ${type}`);
  }
  const near = run('M1', 'Inbound', 7790);
  assert.deepEqual([near.of('X').reason, amountsLeft(near), leftAfter(near, ['X'], [into('X', 'M1', 7790)])], ['transfer-mismatch', [['T1', 'mismatch', '7800']], []]);
  // 金额也要加上手续费再比；只有发生额相等的，渠道核对不了，不说差的是手续费。
  assert.deepEqual([run('M1', 'Inbound', 7795, 5), run('M1', 'Inbound', 7800, 5)].map((result) => [result.of('X').reason, amountsLeft(result)]), [['account-name', []], ['transfer-mismatch', [['T1', 'mismatch', '7800']]]]);
  // 币种或方向不同的不是它；一行都没有的，渠道都认不出，不能说对账单里没有这个渠道。
  const left = (...rows) => amountsLeft(match({ transfers: [transferRow({ no: 'T1', main: 'M1', 收款账户名: '主体' })], repairs: oneToOne, bank: [out('A', 'RO'), ...rows] })).map(([, status]) => status);
  assert.deepEqual([left(into('X', 'M1', 7800, { currency: 'EUR' })), left(into('X', 'M1', null, { debit: 7800 })), left()], [['mismatch'], ['mismatch'], ['row-absent']]);
});

// 几张单共用主对账Id K：orders [单号, 付款渠道, 收款渠道, 付款金额, 收款金额, 付款币种]，repairs [单号, 种类, Reference, 金额]（都是付款那一边的），flows [BizId, 渠道, 单号, 金额, 手续费]（都是付款）。
// 返回 [缺收款的单, 说明里写的付款流水]：说明里没有写付款流水的只有单号。
function unpaidOf({ orders, repairs = [], flows, more = [] }) {
  const place = (text) => { const [channel, region] = text.split('-'); return { channel, region }; };
  const { missing } = match({ transfers: orders.map(([no, pay, recv, usd, hkd, currency = 'USD']) => transferRow({ no, main: 'K', pay, recv, out: [currency, usd], into: ['HKD', hkd] })),
    repairs: repairs.map(([no, type, ref, amount]) => repairRow({ no, side: 'out', type, ref, amount })), bank: [...flows.map(([biz, pay, recon, debit, fee = null]) => out(biz, recon, debit, { ...place(pay), fee })), ...more] });
  return missing.map(({ orderNo, note }) => [orderNo, ...(note.match(/^付款流水 (.+?) 的单号/)?.[1].split('、') || [])].join(' ')).sort();
}
const [HSBC, SCB, UBS, DB, JPM] = ['HSBC-SG', 'SCB-GB', 'UBS-LU', 'DB-US', 'JPM-US'];

test('付款先让每一张单各拿一行，再配 1对多 余下的各笔：同额的几行不会被一张单占完，另一张照样查收款', () => {
  const halves = (no) => [[no, '1对多', 'RA1', 700], [no, '1对多', 'RA2', 700]];
  const [many, one] = [(no) => [no, SCB, UBS, 1400, 2500], (no) => [no, SCB, UBS, 700, 900]];
  // 1对多 700+700 与 700 的单，来了两行 700：单号谁在前都一样，记错渠道的也一样。
  for (const [first, second] of [['A', 'B'], ['B', 'A']]) for (const at of [SCB, JPM]) {
    assert.deepEqual(unpaidOf({ orders: [many(first), one(second)], repairs: halves(first), flows: [['X1', at, 'K', 700], ['X2', at, 'K', 700]] }).map((text) => text[0]), ['A', 'B'], `${first} 是 1对多，记在 ${at}`);
  }
  // 三笔同额，另有两张同额的单，来了三行：各拿一行。
  const thirds = ['RA1', 'RA2', 'RA3'].map((ref) => ['A', '1对多', ref, 500]);
  assert.deepEqual(unpaidOf({ orders: [['A', SCB, UBS, 1500, 2500], ['B', SCB, UBS, 500, 700], ['C', SCB, UBS, 500, 800]], repairs: thirds, flows: ['X1', 'X2', 'X3'].map((biz) => [biz, SCB, 'K', 500]) }), ['A X1', 'B X2', 'C X3']);
  // B 的 300 差手续费，A 的 300 也只对得上这一行：A 已经拿到 900，这一行给 B。
  for (const [first, second] of [['A', 'B'], ['B', 'A']]) {
    assert.deepEqual(unpaidOf({ orders: [[first, SCB, UBS, 1200, 2500], [second, SCB, UBS, 300, 700]], repairs: [[first, '1对多', 'RA1', 300], [first, '1对多', 'RA2', 900]], flows: [['X1', SCB, 'K', 300, 2], ['X2', SCB, 'K', 900]] }), [`${first} X2`, `${second} X1`].sort());
  }
  // 只有 A 的：两行都是它的，缺口只有它一张。
  assert.deepEqual(unpaidOf({ orders: [many('A'), ['B', SCB, UBS, 5000, 900]], repairs: halves('A'), flows: [['X1', SCB, 'K', 700], ['X2', SCB, 'K', 700]] }), ['A X1 X2']);
  // A 的三笔合成一行、差手续费，与 B 的一笔同额：B 自己的一行来了，这一行是 A 的。单号谁在前都一样。
  for (const [first, second] of [['A', 'B'], ['B', 'A']]) for (const fee of [null, -2]) {
    assert.deepEqual(unpaidOf({ orders: [[first, HSBC, SCB, 1000, 1500], [second, SCB, HSBC, 2000, 1700]], repairs: [...['RA1', 'RA2', 'RA3'].map((ref, index) => [first, '1对多', ref, 333 + (index === 2)]), [second, '1对多', 'RB1', 1000], [second, '1对多', 'RB2', 1000]],
      flows: [['X1', JPM, 'K', 1000, fee], ['X2', SCB, 'RB2', 1000]] }), [fee ? `${first} X1` : first, second].sort(), `${first} 三笔合成一行，手续费 ${fee}`);
  }
});

test('1对多 付款的各笔只认自己的 Reference 或主对账Id：另一张单用同一个 Reference 的付款，金额碰巧等于它的别的一笔也不算它的', () => {
  // A 付 1000 = X 700 + Y 300；B 付 300，Reference 也是 X。单号谁在前都一样。
  for (const [A, B] of [['A', 'B'], ['B', 'A']]) {
    const run = (flows, { paid = 300, parts = [['X', 700], ['Y', 300]] } = {}) => unpaidOf({ orders: [[A, HSBC, UBS, 1000, 7800], [B, HSBC, UBS, paid, 2301]],
      repairs: [...parts.map(([ref, amount]) => [A, '1对多', ref, amount]), [B, '1对1', 'X', paid]], flows: flows.map(([number, ...money], index) => [`P${index}`, HSBC, number, ...money]) });
    // 来了一行 X 300：等于 A 的另一笔，单号却是 X，是 B 的。差手续费的一样；Y 300、X 700 才是 A 的，主对账Id 的哪一笔都行。
    assert.deepEqual([null, 2].map((fee) => run([['X', 300, fee]])), [[`${B} P0`], [`${B} P0`]], `${A} 是 1对多`);
    // （Y 300 与下面的 K 1000 自动对上了，说明里不再写它。）
    assert.deepEqual([['Y', 300], ['X', 700], ['K', 700]].map((flow) => run([flow])), [[A], [`${A} P0`], [`${A} P0`]]);
    assert.deepEqual(run([['X', 300], ['Y', 300]]), [A, `${B} P0`].sort());
    // 整笔合成一行的，单号要对得上其中每一笔：X 1000 是付 1000 的 B 的；两笔的 Reference 都是 X，或写主对账Id 的，才是 A 的。
    assert.deepEqual(run([['X', 1000, 2]], { paid: 1000 }), [`${B} P0`]);
    assert.deepEqual([run([['X', 1000, 2]], { paid: 5000, parts: [['X', 700], ['X', 300]] }), run([['K', 1000]], { paid: 5000 })], [[`${A} P0`], [A]]);
    // 合着付的，A 在 X 上只有 700：X 1000 正好是 A 的 700 与 B 的 300。主对账Id 上才是整笔的 1000。
    assert.deepEqual([run([['X', 1000, 2]]), run([['K', 1300]])], [[`${A} P0`, `${B} P0`].sort(), [`${A} P0`, `${B} P0`].sort()]);
    // 金额与谁都不等的，也只拿 X 上的那一笔来比远近：X 105 离 A 的 100 最近，不拿 A 的整笔 1000 去比。
    assert.deepEqual(run([['X', 105]], { parts: [['X', 100], ['Y', 900]] }), [`${A} P0`]);
  }
});

test('一张单的每个单号要拿去找几笔：1对多 的主对账Id 按各笔算，同一个 Reference 的几笔各算一笔，收付两边取多的', () => {
  const repairs = [...[['RO-1', 400], ['RO-2', 600]].map(([ref, amount]) => repairRow({ no: 'T1', side: 'out', ref, type: '1对多', amount })), ...splitIn('T1', [['RI-1', 800], ['RI-2', 3000], ['RI-2', 4000]])];
  const sizes = (main, rows) => { const { orders: [order] } = match({ transfers: [transferRow({ no: 'T1', main })], repairs: rows }); assert.deepEqual([...T.numberSizes(order).keys()].sort(), T.numbersOf(order).sort()); return Object.fromEntries(T.numberSizes(order)); };
  assert.deepEqual(sizes('M1', repairs), { 'RO-1': 1, 'RO-2': 1, 'RI-1': 1, 'RI-2': 2, M1: 3 });
  assert.deepEqual(sizes('RI-2', repairs), { 'RO-1': 1, 'RO-2': 1, 'RI-1': 1, 'RI-2': 3 }, '主对账Id 就是其中一笔的 Reference');
  assert.deepEqual([sizes('M1', oneToOne), sizes('M1', splitIn('T1', [['RI-1', 800], ['RI-2', 9]]))], [{ RO: 1, RI: 1, M1: 1 }, { 'RI-1': 1, 'RI-2': 1, M1: 1 }], '1对1，与拆分合计不等、用不上的');
});

test('付款的先后：Reference 就是主对账Id 的，那一行不算它自己的，排在没有修复记录的单后面、另有自己流水的单前面', () => {
  // A 自己的那一行（RA）已经来了，K 的一行是 B 的：B 的 Reference 就是 K，或没有修复记录，或写着别的，都一样。
  for (const [first, second] of [['A', 'B'], ['B', 'A']]) for (const own of [[[second, '1对1', 'K', 1200]], [], [[second, '1对1', 'RB', 1200]]]) {
    const orders = [[first, HSBC, UBS, 1200, 2500], [second, HSBC, UBS, 1200, 1900]];
    const expected = [`${first} X1`, `${second} X2`].sort();
    assert.deepEqual(unpaidOf({ orders, repairs: [[first, '1对1', 'RA', 1200], ...own], flows: [['X1', HSBC, 'RA', 1190], ['X2', HSBC, 'K', 1200, 5]] }), expected, `${first} 差 10，${JSON.stringify(own)}`);
    assert.deepEqual(unpaidOf({ orders, repairs: [[first, '1对多', 'RA', 300], [first, '1对多', 'RA', 900], ...own], flows: [['X1', HSBC, 'RA', 900], ['X2', HSBC, 'K', 1200, 5]] }), expected, `${first} 1对多 只到一笔，${JSON.stringify(own)}`);
  }
  // 同额的两张只来了一行：先给收款已找到的，对上不止一行、分不清是哪一行的也算找到。
  for (const [first, second] of [['A', 'B'], ['B', 'A']]) for (const count of [1, 2]) {
    const more = Array.from({ length: count }, (_value, index) => into(`Y${index}`, 'K', 2500, { channel: 'UBS', region: 'LU' }));
    assert.deepEqual(unpaidOf({ orders: [[first, HSBC, UBS, 1200, 1900], [second, HSBC, UBS, 1200, 2500]], flows: [['X1', HSBC, 'K', 1200, 5]], more }), [], `${second} 的收款来了 ${count} 行`);
  }
  // 只来了 K 的一行、同额的两张：先给没有修复记录的那一张。
  for (const [first, second] of [['A', 'B'], ['B', 'A']]) assert.deepEqual(unpaidOf({ orders: [[first, HSBC, UBS, 1200, 2500], [second, HSBC, UBS, 1200, 1900]], repairs: [[first, '1对1', 'K', 1200]], flows: [['X2', HSBC, 'K', 1200, 5]] }), [`${second} X2`]);
});

test('几张单合着付，其中有一张的 Reference 就是主对账Id（多对1）：带上它一起凑，凑不出还没有付款的单就不算', () => {
  const orders = [['A', SCB, UBS, 900, 1100], ['B', SCB, UBS, 1600, 2700], ['C', SCB, UBS, 2900, 6100]];
  const pooled = (no, ref = 'K') => [[no, '多对1', ref, 1600]];
  for (const repairs of [pooled('B'), [], pooled('B', 'P')]) assert.deepEqual(unpaidOf({ orders, repairs, flows: [['X1', SCB, 'K', 2500]] }), ['A X1', 'B X1'], JSON.stringify(repairs));
  assert.deepEqual(unpaidOf({ orders: [['B', SCB, UBS, 900, 1100], ['C', SCB, UBS, 1600, 2700], ['A', SCB, UBS, 2900, 6100]], repairs: pooled('C'), flows: [['X1', SCB, 'K', 2500]] }), ['B X1', 'C X1'], '单号换了先后也一样');
  // 先不带 B 凑：A、C 的合计 3800 由两行合着付，B 已经因为多对1 算付了款。
  assert.deepEqual(unpaidOf({ orders, repairs: pooled('B'), flows: [['X1', SCB, 'K', 1510], ['X2', SCB, 'K', 2290]] }), ['A X1 X2', 'B X1 X2', 'C X1 X2']);
  // 凑得出的只有已经算付了款的 A、B：那一行仍是还没有付款的 C 的。
  assert.deepEqual(unpaidOf({ orders, repairs: [...pooled('A'), ...pooled('B')], flows: [['X1', SCB, 'K', 2500, 5]] }), ['A X1', 'B X1', 'C X1']);
});

test('付款币种为空的单：流水是什么币种都当作相同，单张付款、合着付都算；不会把付款算给金额差得远的另一张', () => {
  const blank = (no, usd, hkd, pay = HSBC) => [no, pay, UBS, usd, hkd, ''];
  for (const at of [SCB, HSBC]) for (const [first, second] of [['A', 'B'], ['B', 'A']]) {
    assert.deepEqual(unpaidOf({ orders: [blank(first, 700, 900), [second, at, UBS, 5000, 9900]], flows: [['X1', HSBC, 'K', 700]] }), [first], `${first} 付款币种为空，另一张在 ${at}`);
  }
  assert.deepEqual(unpaidOf({ orders: [blank('A', 700, 900), ['B', SCB, UBS, 5000, 9900]], flows: [['X1', HSBC, 'K', 690]] }), ['A'], '金额不等的也先给离得最近的');
  assert.deepEqual(unpaidOf({ orders: [blank('A', 900, 1100, SCB), ['B', SCB, UBS, 1600, 2700], ['C', SCB, UBS, 2900, 6100]], flows: [['X1', SCB, 'K', 2500]] }), ['A', 'B X1']);
  // 渠道、币种都相同的有两张，付款币种为空的那一张金额正好相等，或差得最少。
  for (const [usd, amount] of [[1000, 1000], [4200, 4197]]) assert.deepEqual(unpaidOf({ orders: [['A', SCB, UBS, 1200, 1400], blank('B', usd, 7400, SCB)], flows: [['X1', SCB, 'K', amount]] }), ['B'], `B 付 ${usd}`);
  assert.deepEqual(unpaidOf({ orders: [blank('A', 1200, 1400, SCB), ['B', SCB, UBS, 13800, 26600]], flows: [['X1', UBS, 'K', 1792]] }), ['A'], '记在别的渠道的，也先给差得最少的');
  // 同额的两张，付款币种为空的那一张在前：渠道相同的那一行是它的。
  assert.deepEqual(unpaidOf({ orders: [blank('A', 1000, 1100), ['B', HSBC, DB, 3000, 2000]], repairs: ['RB1', 'RB2', 'RB3'].map((ref) => ['B', '1对多', ref, 1000]), flows: [['X1', HSBC, 'K', 1000]] }), ['A']);
  // 那一张是别人发起的，也占着自己的那一行；本身有别的问题的不占。
  assert.deepEqual(unpaidOf({ orders: [['A', SCB, UBS, 900, 1100], blank('B', 700, 1300, DB)], flows: [['X1', DB, 'K', 700]] }), []);
  assert.deepEqual(unpaidOf({ orders: [['A', SCB, UBS, 900, 1100], blank('B', 0, 1300, DB)], flows: [['X1', DB, 'K', 700]] }), ['A X1']);
  assert.deepEqual(unpaidOf({ orders: [['A', SCB, UBS, 900, 1100], blank('B', 700, 1300, DB), blank('B', 700, 1300, UBS)], flows: [['X1', DB, 'K', 700]] }), ['A X1']);
  assert.deepEqual(unpaidOf({ orders: [['A', SCB, UBS, 300, 1100], ['B', SCB, UBS, 900, 2100], blank('C', 0, 1300, DB)], flows: [['X1', SCB, 'K', 500], ['X2', SCB, 'K', 700]] }), ['A X1 X2', 'B X1 X2'], '没有金额的不妨碍另外几张凑合计');
  // 记在别的渠道、金额相等：由我发起的这一张先要，不会算成别人发起的那张付的。
  assert.deepEqual(unpaidOf({ orders: [['A', HSBC, DB, 2000, 1000, ''], ['B', UBS, DB, 2000, 3000]], flows: [['X1', JPM, 'K', 2000]] }), ['A']);
});

test('合着付的一行正好等于别人发起、渠道不同的一张单：说不准，仍归那张单，这几张也查收款；那张单渠道相同的就是它的，不多问', () => {
  const pair = [['A', SCB, DB, 300, 500], ['B', SCB, DB, 900, 1700]];
  const paid = [['X1', SCB, 'K', 1200]];
  assert.deepEqual(unpaidOf({ orders: [...pair, ['C', UBS, SCB, 1200, 2900]], flows: paid }), ['A X1', 'B X1']);
  assert.deepEqual(unpaidOf({ orders: [['A', SCB, DB, 600, 500], ['B', SCB, DB, 600, 1700], ['C', UBS, SCB, 1200, 2900]], repairs: [['C', '1对1', 'RC', 1200]], flows: [...paid, ['X2', UBS, 'RC', 1200, 4]] }), ['A X1', 'B X1']);
  // C 的付款渠道就是这一行的渠道：是它的，A、B 没有付款。
  assert.deepEqual(unpaidOf({ orders: [...pair, ['C', SCB, HSBC, 1200, 2900]], flows: paid }), ['C']);
  // 这一行的渠道与 A、B 的也不同：不算它们的。
  assert.deepEqual(unpaidOf({ orders: [...pair, ['C', UBS, SCB, 1200, 2900]], flows: [['X1', HSBC, 'K', 1200]] }), []);
  // 归属仍只登记 C。
  assert.deepEqual(match({ transfers: [...pair, ['C', UBS, SCB, 1200, 2900]].map(([no, pay, recv, usd, hkd]) => transferRow({ no, main: 'K', pay, recv, out: ['USD', usd], into: ['HKD', hkd] })), bank: [out('X1', 'K', 1200, { channel: 'SCB', region: 'GB' })] }).claims, ['X1|C|2']);
});

test('一行付款的发生额等于同渠道的一张单、加上手续费正好等于别的渠道的另一张单：说不准，仍归那张单，这一张也查收款', () => {
  const [A, B] = [['A', HSBC, UBS, 200, 1000], ['B', SCB, UBS, 300, 1010]]; // B 由我发起
  const others = ['B', UBS, DB, 300, 1010];
  const paid = [['X1', HSBC, 'K', 200, 100]];
  assert.deepEqual([unpaidOf({ orders: [A, B], flows: paid }), unpaidOf({ orders: [A, others], flows: paid })], [['A X1', 'B'], ['A X1']]);
  // 那张单渠道相同的就是它的；与 A 的渠道不同、币种不同、金额两种都不等的，也不算 A 的。
  assert.deepEqual(unpaidOf({ orders: [A, ['B', HSBC, DB, 300, 1010]], flows: paid }), ['B']);
  assert.deepEqual([[['A', DB, UBS, 200, 1000]], [['A', HSBC, UBS, 200, 1000, 'EUR']], [['A', HSBC, UBS, 201, 1000]]].map(([own]) => unpaidOf({ orders: [own, others], flows: paid })), [[], [], []]);
  // 1对多 等于其中一笔、整笔的都算；付款币种为空的一样；同额的两张都算。
  const parts = (one, two) => [['A', '1对多', 'RA1', one], ['A', '1对多', 'RA2', two]];
  for (const [usd, one, two] of [[900, 200, 700], [200, 50, 150]]) assert.deepEqual(unpaidOf({ orders: [['A', HSBC, UBS, usd, 1000], others], repairs: parts(one, two), flows: paid }), ['A X1'], `${one}、${two}`);
  assert.deepEqual([paid, [['X1', HSBC, 'K', 300]]].map((flows) => unpaidOf({ orders: [[...A.slice(0, 3), flows === paid ? 200 : 300, 1000, ''], others], flows })), [['A'], ['A']]);
  assert.deepEqual(unpaidOf({ orders: [A, others, ['C', HSBC, UBS, 200, 1030]], flows: paid }), ['A X1', 'C X1']);
  // A 自己的一行另外来了：付的是那一行，不写这一行。
  assert.deepEqual(unpaidOf({ orders: [A, others], repairs: [['A', '1对1', 'RA', 200]], flows: [...paid, ['X2', HSBC, 'RA', 200, 5]] }), ['A X2']);
  // 归属仍只登记 B。
  assert.deepEqual(match({ transfers: [A, B].map(([no, pay, recv, usd, hkd]) => transferRow({ no, main: 'K', pay, recv, out: ['USD', usd], into: ['HKD', hkd] })), bank: [out('X1', 'K', 200, { fee: 100 })] }).claims, ['X1|B|2']);
});

test('一行付款用主对账Id 认给了一张单，写着那张单自己 Reference 的付款也来了、还在待确认里：说不准，同额的另一张也查收款，记在别的渠道的也算', () => {
  // B 自己的一行（RB）差手续费；K 的一行 700 与 B 渠道、金额都相同，自动认给 B，其实可能是 A 的、记错了渠道。
  const [A, B] = [['A', SCB, UBS, 700, 1000], ['B', HSBC, UBS, 700, 1010]];
  const others = ['B', DB, HSBC, 700, 1010];
  const ref = [['B', '1对1', 'RB', 700]];
  const [near, own] = [['X1', HSBC, 'K', 700], ['X2', HSBC, 'RB', 700, 9]];
  const at = (place, [biz, , ...rest]) => [biz, place, ...rest];
  assert.deepEqual(unpaidOf({ orders: [A, B], repairs: ref, flows: [near, own] }), ['A X1', 'B']);
  assert.deepEqual(unpaidOf({ orders: [A, others], repairs: ref, flows: [at(DB, near), at(DB, own)] }), ['A X1']);
  // 另一张只有发生额相等的也算；1对多 等于其中一笔的也算；金额两种都不等、币种不同的不算。
  assert.deepEqual(unpaidOf({ orders: [['A', SCB, UBS, 695, 1000], others], repairs: ref, flows: [['X1', DB, 'K', 695, 5], at(DB, own)] }), ['A X1']);
  assert.deepEqual(unpaidOf({ orders: [['A', SCB, UBS, 900, 1000], others], repairs: [...ref, ['A', '1对多', 'RA1', 200], ['A', '1对多', 'RA2', 700]], flows: [at(DB, near), at(DB, own)] }), ['A X1']);
  for (const other of [['A', SCB, UBS, 701, 1000], ['A', SCB, UBS, 700, 1000, 'EUR']]) assert.deepEqual(unpaidOf({ orders: [other, others], repairs: ref, flows: [at(DB, near), at(DB, own)] }), [], other.join(' '));
  // B 自己的那一行没有来、单号就是主对账Id、币种不同，或不是调拨又记在别的渠道的（算不上它的付款）：那一行就是 B 的。
  assert.deepEqual(unpaidOf({ orders: [A, others], repairs: ref, flows: [at(DB, near)] }), []);
  assert.deepEqual(unpaidOf({ orders: [A, others], repairs: [['B', '1对1', 'K', 701]], flows: [at(DB, near), ['X2', DB, 'K', 701, 9]] }), ['A X2']);
  for (const wrong of [{ currency: 'EUR' }, { channel: 'JPM', region: 'US', type: 'Outbound' }]) assert.deepEqual(unpaidOf({ orders: [A, others], repairs: ref, flows: [at(DB, near)], more: [out('X2', 'RB', 700, { channel: 'DB', region: 'US', fee: 9, ...wrong })] }), [], JSON.stringify(wrong));
  // 那一行同时认给了 B 和没有别的付款的 C：可以是 C 的，不再问 A。
  assert.deepEqual(unpaidOf({ orders: [A, B, ['C', HSBC, UBS, 700, 1020]], repairs: ref, flows: [near, own] }), ['B X2', 'C']);
  // 用 Reference 认到的那一行就是 B 的：A 的主对账Id 碰巧是同一个单号、金额也相同，不算 A 的。
  const { missing, claims } = match({ transfers: [transferRow({ no: 'A', main: 'RB', pay: SCB, recv: UBS, out: ['USD', 300], into: ['HKD', 1000] }), transferRow({ no: 'B', main: 'K', pay: DB, recv: HSBC, out: ['USD', 700], into: ['HKD', 1010] })],
    repairs: [['RB', 300], ['RC', 400]].map(([name, amount]) => repairRow({ no: 'B', side: 'out', type: '1对多', ref: name, amount })), bank: [out('X1', 'RB', 300, { channel: 'DB', region: 'US' }), out('X2', 'RC', 400, { channel: 'DB', region: 'US', fee: 9 })] });
  assert.deepEqual([missing, claims], [[], ['X1|B|2']]);
});

test('剩下的付款给渠道、币种都相同的单时，先拿到的不会被挤到别人的那一行上', () => {
  // A、C 从 SCB 付，B 从 HSBC 付、那一行记在 JPM。X1 离 A 最近，X2 离 B 最近，C 没有付款。
  const orders = (b = HSBC) => [['A', SCB, DB, 1500, 1900], ['B', b, UBS, 2300, 3100], ['C', SCB, DB, 5000, 8800]];
  for (const at of [JPM, HSBC]) assert.deepEqual(unpaidOf({ orders: orders(), flows: [['X1', SCB, 'K', 1497], ['X2', at, 'K', 2297]] }), ['A X1', 'B X2'], at);
  // 自己另有一行渠道相同的，照样让出来。
  assert.deepEqual(unpaidOf({ orders: orders(), flows: [['X1', SCB, 'K', 1497], ['X2', SCB, 'K', 4990]] }), ['A X1', 'C X2']);
  // X1 离 T3 最近、却记在别的渠道；X2 与 T1、T3 的渠道相同：T3 拿离自己最近的 X1，X2 给 T1。
  assert.deepEqual(unpaidOf({ orders: [['T1', HSBC, DB, 1200, 3000], ['T2', SCB, UBS, 1400, 1000], ['T3', HSBC, DB, 1800, 2000]], flows: [['X1', UBS, 'K', 1792], ['X2', HSBC, 'K', 2592]] }), ['T1 X2', 'T3 X1']);
});

test('剩下的付款换行时，腾出来的那一行给原来差得最少的单：它们能比的行都给别人占着，也照离得多近排先后', () => {
  // X 先给渠道相同、差得最少的 C；C 另有一行记在别的渠道的 Y，换过去以后 X 空出来：给币种相同、只差 2 的 B，不给付欧元的 A。订单号怎么排都一样。
  for (const [far, near, moving] of [['A', 'B', 'C'], ['B', 'A', 'C'], ['C', 'B', 'A']]) {
    const { missing } = match({ transfers: sharing([far, 500, 3900, { out: ['EUR', 500] }], [near, 103, 803.4], [moving, 100, 780]), repairs: [repairRow({ no: moving, side: 'out', ref: 'R', amount: 100 })],
      bank: [out('X', 'M1', 101), out('Y', 'R', 98, AT_SCB)] });
    assert.deepEqual(missing.map(({ orderNo, amount }) => [orderNo, amount]).sort(), [[near, '803.4'], [moving, '780']].sort(), `${far}${near}${moving}`);
  }
});

test('缺的那一笔写明付款流水：已经自动对上的不写成别的单的；1对多 只对上一部分、对上不止一行的写还没有对上的那几行', () => {
  const pool = { orders: [['A', HSBC, UBS, 800, 1000], ['B', HSBC, UBS, 1900, 3300]], repairs: [['A', '多对1', 'P', 800], ['B', '多对1', 'P', 1900]] };
  assert.deepEqual(unpaidOf({ ...pool, flows: [['X1', HSBC, 'P', 800], ['X2', HSBC, 'K', 1900]] }), ['A X1', 'B']);
  assert.deepEqual(unpaidOf({ ...pool, flows: [['X1', HSBC, 'P', 800]] }), ['A X1', 'B X1']);
  const parts = [['A', '1对多', 'KO1', 700], ['A', '1对多', 'KO2', 300]];
  assert.deepEqual(unpaidOf({ orders: [['A', HSBC, UBS, 1000, 5000]], repairs: parts, flows: [['O1', HSBC, 'KO1', 700], ['O2', HSBC, 'K', 300]] }), ['A O2']);
  assert.deepEqual(unpaidOf({ orders: [['A', HSBC, UBS, 1000, 5000]], flows: [['O1', HSBC, 'K', 1000], ['O2', HSBC, 'K', 1000]] }), ['A O1 O2']);
  // P 的一行与 A 的 700、与两张的合计都不等，没有算作 A 的付款，不写进 A 的说明；B 是多对1，P 的一行就算它付了款。
  assert.deepEqual(unpaidOf({ orders: pool.orders.map(([no, pay, recv]) => [no, pay, recv, no === 'A' ? 1000 : 1900, 3300]), repairs: [['A', '1对多', 'P', 700], ['A', '1对多', 'P2', 300], ['B', '多对1', 'P', 1900]], flows: [['X2', HSBC, 'P2', 300], ['X1', HSBC, 'P', 800]] }), ['A', 'B X1']);
});

test('收款还缺着：不校验的一行、别的单占着的一行都不算它的；1对多 有几笔合成一行到了的，算到了', () => {
  const [near, other] = [['B1', 5000, 640], ['B2', 1100, 880]];
  const run = (orders, bank, repairs = [], skip = []) => match({ transfers: sharing(...orders), repairs, bank, skip }).missing.map(({ orderNo, amount }) => [orderNo, amount]);
  const received = (biz, amount, recon = 'M1') => into(biz, recon, amount);
  const paid = out('P1', 'M1', 1050);
  const own = [repairRow({ no: 'B1', side: 'in', ref: 'BR1', amount: 640 })];
  assert.deepEqual(run([near, other], [received('R1', 640), received('R2', 880), paid], [], ['R1']), [['B1', '640']], '那一行设为不校验');
  const taken = [received('R1', 640), received('X', 411, 'BR1'), received('R2', 880), paid];
  assert.deepEqual(run([near, other, ['B9', 7000, 640, { pay: 'UBS-LU' }]], taken, own), [['B1', '640']], '别人发起的单占着');
  assert.deepEqual(run([near, other, ['B3', 7000, 640]], [...taken, out('P3', 'M1', 7000)], own), [['B1', '640']], '我的、付了款的单占着');
  // 1对多 250+350+400：250 一行，其余两笔合成一行 750，都到了；没到的是另一张。单号谁在前都一样。
  for (const [full, short] of [['A1', 'A2'], ['A2', 'A1']]) {
    const parts = [250, 350, 400].map((amount, index) => [`Q${index}`, amount]);
    const pair = [[full, 1000, 1000], [short, 1000, 4000]];
    const rows = (...amounts) => amounts.map((amount, index) => received(`R${index}`, amount));
    for (const list of [[250, 750], [250, 350, 400], [1000]]) assert.deepEqual(run(pair, [out('P1', 'M1', 990), ...rows(...list)], splitIn(full, parts)), [[short, '4000']], `${full} 收齐：${list}`);
  }
  // 那一行只是 B1 其中两笔的合计：B1 的另一笔 500 真的没到，仍是还缺着的。
  assert.deepEqual(run([['B1', 5000, 800], other], [received('R1', 300), received('R2', 880), paid], splitIn('B1', [['Q1', 500], ['Q2', 200], ['Q3', 100]])).map(([no]) => no), ['B1', 'B1', 'B1']);
  // 500 与另外两笔的 Reference 不同，那一行只写另外两笔的：同一张单的几笔一起看，500 没到就是还缺着。
  const apart = [...splitIn('B1', [['Q1', 500], ['Q2', 200], ['Q2', 100]]), repairRow({ no: 'B3', side: 'in', ref: 'Q2', amount: 50 })];
  assert.deepEqual(run([['B1', 5000, 800], other, ['B3', 7000, 50]], [received('R1', 300, 'Q2'), received('R2', 880), paid], apart).map(([no]) => no), ['B1', 'B1', 'B1']);
  // 三笔里来了两笔的合计，同一个单号下另有付款币种为空的一张：三笔都算缺，不因为那一行挪给了另一张就当作齐了。
  const thirds = [237, 274, 2089].map((amount) => ['Q', amount]);
  assert.deepEqual(run([['B0', 1200, 1400, { out: ['', 1200] }], ['B1', 1800, 2600]], [out('P1', 'M1', 1792), received('R1', 511)], splitIn('B1', thirds)).map(([no]) => no), ['B1', 'B1', 'B1']);
});

test('单号还对得上另一张单、只是在别的渠道里找到的：不给建议值；以前的批次归给的就是那一张，不写提醒', () => {
  const orders = (last = {}) => sharing(['S0', 900, 640, { recv: 'SCB-GB' }], ['S1', 800, 150], ['S2', 700, 150, last]);
  const row = (biz, fee) => into(biz, 'M1', 150, { channel: 'SCB', region: 'GB', fee });
  const suggested = (transfers, repairs = []) => match({ transfers, repairs, bank: [row('R', 35)] }).of('R').owed?.fxChannel;
  assert.equal(suggested(orders()), 'FX-HSBC', '几张应填的相同，照给');
  assert.equal(suggested(orders({ pay: 'SCB-GB' })), '', '应填的渠道不同');
  assert.equal(suggested(orders(), [repairRow({ no: 'S2', side: 'in', ref: 'NN', type: '多对1（轧差合并）', amount: 150 })]), '', '有一张是轧差合并');
  for (const bank of [[row('R', 35)], [row('R', null), row('R9', null)]]) {
    const at = (orderNo) => match({ transfers: orders(), bank, prior: { R: [{ orderNo, batchNo: '2026-11v1' }] } }).of('R').basis;
    assert.doesNotMatch(at('S2'), /归了调拨单/);
    assert.match(at('S9'), /归了调拨单 S9/);
  }
});

test('金额与谁都不等的付款：币种不同的单不算“渠道、币种都相同”，先给币种相同的', () => {
  assert.deepEqual(unpaidOf({ orders: [['C1', HSBC, UBS, 1000, 500, 'EUR'], ['C2', HSBC, UBS, 3000, 900]], flows: [['P', HSBC, 'K', 1010]] }), ['C2 P']);
});

test('1对多 已经对上一部分的：整笔差手续费的那一行、渠道不同的那一行不算它的；还差的按余下几笔的合计看；用主对账Id 对上过的不再说成差手续费', () => {
  // orders、flows 同 unpaidOf，单号用 M1；repairs 前面多一列付款还是收款；金额为负的流水是付款。
  const run = ({ orders, repairs, flows }) => match({ transfers: orders.map(([no, pay, recv, usd, hkd]) => transferRow({ no, main: 'M1', pay, recv, out: ['USD', usd], into: ['HKD', hkd] })),
    repairs: repairs.map(([side, no, type, ref, amount]) => repairRow({ no, side, type, ref, amount })),
    bank: flows.map(([biz, at, no, amount, fee = null]) => (amount < 0 ? out : into)(biz, no, Math.abs(amount), { channel: at.split('-')[0], region: at.split('-')[1], fee })) });
  const part = (no, ...list) => list.map(([ref, amount]) => ['in', no, '1对多', ref, amount]);
  const whole = run({ orders: [['T1', HSBC, UBS, 1000, 1000], ['T2', DB, HSBC, 2000, 3000], ['T3', SCB, DB, 2000, 3000]], repairs: part('T3', ['R1', 237], ['R2', 2763]), flows: [['X', UBS, 'M1', 3000, -2], ['R', DB, 'R1', 237]] });
  assert.match(whole.of('X').owed.text, /^调拨单 T1 的收款由你作为发起方回填；/);
  const away = run({ orders: [['T2', HSBC, UBS, 3000, 1000], ['T3', HSBC, SCB, 3000, 1000]], repairs: part('T2', ['R1', 237], ['R2', 224], ['R3', 539]), flows: [['X', SCB, 'M1', 1000, 2]] });
  assert.deepEqual([away.of('X').reason, away.of('X').owed], ['transfer-fee', { text: '调拨单 T3 的收款由你作为发起方回填', fxChannel: 'FX-HSBC' }]);
  const left = run({ orders: [['T2', SCB, UBS, 1000, 3000], ['T4', SCB, HSBC, 1000, 3000]], repairs: [...part('T2', ['R1', 137], ['R2', 2863]), ...part('T4', ['Q1', 1000], ['Q2', 1000], ['Q3', 1000])],
    flows: [['A', UBS, 'R2', 2863], ['X', DB, 'M1', 2000], ['B', HSBC, 'Q3', 1000]] });
  assert.match(left.of('X').basis, /^单号 M1 是调拨单 T4 的主对账Id。这张单的收款是 1对多，已经用 Reference 对上一部分，还差 2000 HKD；/);
  const matched = run({ orders: [['T1', SCB, HSBC, 1000, 1000], ['T2', HSBC, SCB, 1000, 1000], ['T3', SCB, HSBC, 2000, 1000]], repairs: [['out', 'T1', '多对1', 'M1', 1000], ['out', 'T2', '1对1', 'M1', 1000], ['in', 'T1', '多对1', 'M1', 1000]],
    flows: [['P', SCB, 'M1', -2000], ['X', UBS, 'M1', 1000, 2], ['B', JPM, 'M1', 1000]] });
  assert.doesNotMatch(matched.of('X').basis, /也可能是另一张单的/);
  assert.match(matched.of('X').basis, /调拨单 T1 的收款 1000 HKD 已经对上流水 B；/);
});
