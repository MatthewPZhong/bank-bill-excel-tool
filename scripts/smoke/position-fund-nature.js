// 平盘资金性质校验 smoke
//   资金口径：渠道归属、调拨单两种找法、合计比金额、轧差与缺买入方、订单与账户判换汇、去向与要写的值；目录表迁移与批次序号。数据全部合成。
//   细分用例见 tests/unit/backend/position-recon/fund-nature-*.test.js 与 tests/unit/main-process/position-fund-*.test.js；
//   真实 xlsx 的导入 → 补导 → 运行 → 调整 → 确认 → 导出见 scripts/integration/position-fund-nature-pipeline.js。

'use strict';

const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');

const D = require('../../src/backend/position-recon/fund-nature/definitions');
const { classifyType, transferDirection, skipOptions } = require('../../src/backend/position-recon/fund-nature/fund-types');
const { bankColumns } = require('../../src/backend/position-recon/fund-nature/values');
const { buildChannelIndex, channelLabel, OWNER } = require('../../src/backend/position-recon/fund-nature/channels');
const { transferColumns, repairColumns, buildOrder, matchTransfers } = require('../../src/backend/position-recon/fund-nature/transfers');
const { orderColumns, combineOrders } = require('../../src/backend/position-recon/fund-nature/orders');
const { buildAccountIndex, judgeAccounts } = require('../../src/backend/position-recon/fund-nature/accounts');
const { normalizeConfig } = require('../../src/backend/position-recon/fund-nature/config');
const { decideFlow, REASON } = require('../../src/backend/position-recon/fund-nature/decide');
const { identityKey } = require('../../src/backend/database/statement-account-source');
const { ensurePositionFundSupport, ensurePositionReconSupport } = require('../../src/backend/database/migrations');
const { createPositionReconRepository } = require('../../src/backend/database/position-recon-repository');
const { CHANNELS, bankRow, transferRow, repairRow, inboundRow, outboundRow, payoutRow } = require('../../tests/helpers/position-fund-nature');

// 我负责 FX-HSBC（HSBC-SG）、FX-SCB（SCB-GB）；FX-UBS（UBS-LU）是别人的。
const channels = buildChannelIndex(CHANNELS);

// 一批流水跑完调拨核对与去向：返回 { 流水 BizId: [去向, 原因, 新 FundType, 新换汇渠道] }，以及缺买入方的笔数。
function judge({ transfers, repairs = [], bank, evidence = { kind: 'none', reason: '', text: '没找到' } }) {
  const repairRows = repairs.map(repairColumns).filter(Boolean);
  const orders = transfers.map((cells, id) => { const row = transferColumns(cells); return buildOrder({ id, variants: [row], repairs: repairRows.filter((item) => item.orderNo === row.orderNo) }); });
  const flows = bank.map((cells, index) => {
    const columns = bankColumns(cells);
    return { src: 0, seq: index + 2, bizId: columns.bizId, reconId: columns.reconId, direction: columns.direction, currency: columns.currency, currencyText: String(cells[D.B.currency] ?? ''),
      amount: columns.amount, amountWithFee: columns.amountWithFee, channelKey: identityKey(columns.channel, columns.region), channelLabel: channelLabel(columns.channel, columns.region),
      prior: [], owner: channels.resolve(columns.channel, columns.region), fundType: String(cells[D.B.fundType] ?? ''), fxChannel: String(cells[D.B.fxChannel] ?? ''),
      typeDirection: transferDirection(classifyType(String(cells[D.B.fundType] ?? '')).family), skip: false };
  });
  const present = new Set(flows.map((flow) => flow.channelKey));
  const { verdicts, missing } = matchTransfers({ orders, flows, resolveOwner: channels.resolve, channelPresent: (key) => present.has(key), absentOf: () => [] });
  const outcomes = Object.fromEntries(flows.map((flow) => {
    const decided = decideFlow({ flow: { type: classifyType(flow.fundType), fundType: flow.fundType, direction: flow.direction, fxChannel: flow.fxChannel, skip: false }, owner: flow.owner,
      transfer: verdicts.get(flow), outside: !flow.owner.inScope, evidence: () => evidence, rules: () => null });
    return [flow.bizId, [decided.outcome, decided.reason, decided.newType, decided.newFx]];
  }));
  return { outcomes, missing: missing.length };
}

function runPositionFundNatureSmokeTests() {
  let count = 0;
  const check = (label, actual, expected) => {
    count += 1;
    assert.deepStrictEqual(actual, expected, `[position-fund-nature] ${label}`);
  };
  const pay = (biz, recon, debit, extra = {}) => bankRow({ biz, recon, debit, ...extra });
  const receive = (biz, recon, credit, extra = {}) => bankRow({ biz, recon, credit, type: 'FundTransfer-in', channel: 'UBS', region: 'LU', currency: 'HKD', ...extra });
  const pair = (no, refOut, refIn) => [repairRow({ no, side: 'out', ref: refOut }), repairRow({ no, side: 'in', ref: refIn })];

  // P1：表头列数、FundType 两套写法、不校验下拉不含调拨类。
  check('P1.1 各表列数', [D.BANK_HEADERS, D.TRANSFER_HEADERS, D.MAPPING_HEADERS, D.INBOUND_HEADERS, D.OUTBOUND_HEADERS, D.PAYOUT_HEADERS].map((headers) => headers.length), [46, 21, 14, 41, 37, 32]);
  check('P1.2 两套写法是同一个换汇值', ['Fundtransfer-in&FX', 'FundTransfer-in&FX'].map((value) => { const { family, state } = classifyType(value); return [family.key, state]; }),
    [['transfer-in', 'fx'], ['transfer-in', 'fx']]);
  check('P1.3 调拨类始终校验', skipOptions(['FundTransfer-in', 'HX-in']).filter((item) => /transfer/i.test(item)), []);
  assert.throws(() => normalizeConfig({ skipCheck: { enabled: true, types: [] } }), /请选择 FundType/);
  count += 1;

  // P2：渠道归属。两段分别比、不分大小写；对应两个换汇渠道算冲突。
  const owned = (name, region) => { const { owner, fxChannel } = channels.resolve(name, region); return [owner, fxChannel]; };
  check('P2.1 我的、别人的、没有映射', [owned(' hsbc ', 'sg'), owned('UBS', 'LU'), owned('JPM', 'US')], [[OWNER.MINE, 'FX-HSBC'], [OWNER.OTHER, 'FX-UBS'], [OWNER.UNMAPPED, '']]);
  const conflicted = buildChannelIndex({ mine: ['FX-HSBC'], assigned: ['FX-HSBC', 'FX-UBS'], mapping: [{ bank: 'BNP', region: 'AU', fxChannel: 'FX-HSBC' }, { bank: 'BNP', region: 'AU', fxChannel: 'FX-UBS' }] });
  check('P2.2 映射冲突不自动选', [conflicted.resolve('BNP', 'AU').owner, conflicted.resolve('BNP', 'AU').fxChannel], [OWNER.CONFLICT, '']);

  // P3：调拨。发起方是我：出、入两行都填付款渠道的；发起方是别人：入账由发起方回填；币种相同的是普通调拨。
  const mine = judge({ transfers: [transferRow({ no: 'T1' })], repairs: pair('T1', 'RO', 'RI'), bank: [pay('A', 'RO', 1000), receive('B', 'RI', 7800)] });
  check('P3.1 发起方回填两边', mine, { outcomes: { A: ['changed', '', 'Fundtransfer-out&FX', 'FX-HSBC'], B: ['changed', '', 'Fundtransfer-in&FX', 'FX-HSBC'] }, missing: 0 });
  const theirs = judge({ transfers: [transferRow({ no: 'T1', pay: 'UBS-LU', recv: 'HSBC-SG', out: ['HKD', 7800], into: ['USD', 1000] })],
    repairs: [repairRow({ no: 'T1', side: 'out', ref: 'RO', currency: 'HKD', amount: 7800 }), repairRow({ no: 'T1', side: 'in', ref: 'RI', currency: 'USD', amount: 1000 })],
    bank: [bankRow({ biz: 'B', recon: 'RI', credit: 1000, type: 'FundTransfer-in' })] });
  check('P3.2 我是买入方', theirs, { outcomes: { B: ['initiator', '', 'Fundtransfer-in&FX', 'FX-UBS'] }, missing: 0 });
  const yuan = judge({ transfers: [transferRow({ no: 'T1', main: 'M1', out: ['CNY', 1000], into: ['CNH', 1000] })],
    bank: [pay('A', 'M1', 1000, { currency: 'CNY', type: 'Fundtransfer-out&FX', fx: 'FX-HSBC' })] });
  check('P3.3 付 CNY 收 CNH 不算换汇，改回普通值并清空渠道', yuan.outcomes, { A: ['changed', '', 'FundTransfer-out', ''] });
  const byMain = judge({ transfers: [transferRow({ no: 'T1', main: 'M1' })], bank: [pay('A', 'M1', 1000), pay('B', 'M1', 1000)] });
  check('P3.4 主对账Id 对上两行 → 待确认', Object.values(byMain.outcomes).map((item) => item.slice(0, 2)), [['pending', REASON.MULTIPLE], ['pending', REASON.MULTIPLE]]);

  // P4：金额比两边合计，流水一律加上手续费；只有发生额相等的列待确认，写明差的是手续费；差一分列待确认；付了款而买入方不在对账单里的算缺。
  const merged = (amount) => judge({ transfers: [transferRow({ no: 'T1', out: ['USD', 500], into: ['HKD', 3900] }), transferRow({ no: 'T2', out: ['USD', 700], into: ['HKD', 5460] })],
    repairs: ['T1', 'T2'].map((no, index) => repairRow({ no, side: 'out', type: '多对1', ref: 'RO', amount: [500, 700][index] })), bank: [pay('A', 'RO', amount, { fee: 5 })] }).outcomes.A;
  check('P4.1 多对1 比合计、含手续费；只有发生额相等的不算', [merged(1195), merged(1200).slice(0, 2)], [['changed', '', 'Fundtransfer-out&FX', 'FX-HSBC'], ['pending', REASON.FEE]]);
  const off = judge({ transfers: [transferRow({ no: 'T1' })], repairs: pair('T1', 'RO', 'RI'), bank: [pay('A', 'RO', 1000.01)] });
  check('P4.2 差一分 → 待确认；付款还在待确认的，照样查买入方流水', [off.outcomes.A.slice(0, 2), off.missing], [['pending', REASON.MISMATCH], 1]);
  const lonely = judge({ transfers: [transferRow({ no: 'T1' })], repairs: pair('T1', 'RO', 'RI'), bank: [pay('A', 'RO', 1000)] });
  check('P4.3 付款在、入账不在 → 缺买入方 1 笔', lonely.missing, 1);
  const netted = judge({ transfers: [transferRow({ no: 'T1' })], repairs: [repairRow({ no: 'T1', side: 'out', ref: 'RO' }), repairRow({ no: 'T1', side: 'in', ref: 'RN', type: '多对1（轧差合并）' })], bank: [pay('A', 'RO', 1000)] });
  check('P4.4 轧差合并的一边不算缺买入方', [netted.outcomes.A[0], netted.missing], ['changed', 0]);
  const shared = judge({ transfers: ['T1', 'T2'].map((no) => transferRow({ no, main: 'M1' })), repairs: ['T1', 'T2'].map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` })),
    bank: [pay('A', 'RO-T1', 1000), pay('B', 'RO-T2', 1000), receive('C', 'M1', 7800)] });
  check('P4.5 两张单共用主对账Id、只到一行 → 只算一张单的，另一张仍算缺', [shared.outcomes.C[0], shared.missing], ['changed', 1]);
  const extra = judge({ transfers: [transferRow({ no: 'T1' })], repairs: pair('T1', 'RO', 'RI'), bank: [pay('A', 'RO', 1000), receive('B', 'RI', 7800), receive('C', 'RI', 7800)] });
  check('P4.6 同一笔到账来了两行：合计对不上，都待确认，不算缺', [extra.outcomes.B[0], extra.outcomes.C[0], extra.missing], ['pending', 'pending', 0]);

  // P5：订单与账户。判不出的不填；没有订单而原来就是换汇值的填本渠道。
  const order = (kind, familyKey, cells) => combineOrders(kind, { familyKey, currencyText: 'USD', merchantId: 'NET001' }, [{ ...orderColumns(kind, cells), flows: 1, mixed: false }]).kind;
  check('P5.1 网关入账', [order('inbound', 'inbound', inboundRow({ recon: 'R' })), order('inbound', 'inbound', inboundRow({ recon: 'R', origin: 'HKD' })), order('inbound', 'inbound', inboundRow({ recon: 'R', origin: '' }))], ['plain', 'fx', 'pending']);
  check('P5.2 网关出账', [order('outbound', 'outbound', outboundRow({ recon: 'R' })), order('outbound', 'outbound', outboundRow({ recon: 'R', currency: 'HKD' })), order('outbound', 'outbound', outboundRow({ recon: 'R', diff: 0.01 }))], ['plain', 'fx', 'pending']);
  check('P5.3 中台出金', [order('payout', 'test', payoutRow({ recon: 'R' })), order('payout', 'test', payoutRow({ recon: 'R', target: 'HKD' })), order('payout', 'test', payoutRow({ recon: 'R', status: '付款失败' }))], ['plain', 'fx', 'pending']);
  const accounts = buildAccountIndex([['100200300', '自有', 'USD'], ['555666777', '客资', 'HKD'], ['555666888', '客资', 'USD']].map(([bankNo, nature, currency]) => ({ bankNo, systemNo: '', status: '正常', nature, currency })));
  check('P5.4 账户类', [['100200300', '555666777', ''], ['100200300', '555666888', ''], ['100200300', '', ''], ['100200300', '555666777', '555666888']].map((fields) => judgeAccounts(accounts, fields).kind), ['fx', 'plain', 'none', 'pending']);
  const alone = (type, extra = {}) => judge({ transfers: [], bank: [bankRow({ biz: 'X', recon: 'R', credit: 5, type, ...extra })] }).outcomes.X;
  check('P5.5 没找到订单', [alone('Inbound'), alone('Inbound&FX'), alone('Inbound&FX', { fx: 'FX-UBS' }).slice(0, 2), alone('Fundtransfer-in&FX').slice(0, 2)],
    [['missed', '', '', ''], ['changed', '', 'Inbound&FX', 'FX-HSBC'], ['pending', REASON.DIFFERS], ['pending', REASON.NO_TRANSFER]]);
  check('P5.6 FX-buy / FX-sell 填本渠道，不认识的 &FX 待确认', [alone('FX-buy'), alone('FX-sell', { fx: 'FX-HSBC' })[0], alone('Payment&FX').slice(0, 2)],
    [['changed', '', 'FX-buy', 'FX-HSBC'], 'verified', ['pending', REASON.UNKNOWN_TYPE]]);

  // P6：两个功能的目录表各建各的，可重复迁移；批次序号各编各的。
  const db = new DatabaseSync(':memory:');
  try {
    for (let time = 0; time < 2; time += 1) { ensurePositionReconSupport(db); ensurePositionFundSupport(db); }
    const catalogs = ['position_recon', 'position_fund'].map((prefix) => createPositionReconRepository(db, { prefix }));
    const entry = (version) => ({ period: '2026-12', version, batchNo: `2026-12v${version}`, channels: ['FX-HSBC'], stats: {}, inputFingerprint: 'f', inputs: [], fileRelPath: `batches/${version}.sqlite` });
    catalogs[1].confirmBatch(entry(1), '2026-12-24T00:00:00.000Z');
    check('P6.1 批次序号各编各的', catalogs.map((catalog) => [catalog.nextVersion('2026-12'), catalog.listBatches().length]), [[1, 0], [2, 1]]);
  } finally {
    db.close();
  }

  console.log(`[position-fund-nature] ${count}/${count} smoke tests passed`);
}

module.exports = { runPositionFundNatureSmokeTests };
