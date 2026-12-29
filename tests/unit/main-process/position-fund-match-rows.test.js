'use strict';

// 平盘资金性质校验·带给第③步的流水（资金性质 spec I45）：结果确认时写进批次的 match_flows、match_links。渠道、单号、金额均为虚构。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const D = require('../../../src/backend/position-recon/fund-nature/definitions');
const { REPAIR_HEADERS } = require('../../../src/backend/position-recon/definitions');
const { CHANNELS, UBS, num, bankRow, transferRow, repairRow, inboundRow, outboundRow, payoutRow } = require('../../helpers/position-fund-nature');
const { runTables, writeAdjustments, adjustRun, confirmRun } = require('../../helpers/position-fund-files');
const { randomTables, denseTables, pooledTables, randomizer, splitIntoBills } = require('../../helpers/position-fund-random');

const MERGED = { 合并状态: '已合并' };
const money = (cur, amt) => `${cur || '-'} ${amt ?? '-'}`;
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-fund-match-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let count = 0;
  const adjust = async (run, rows) => { const outcome = await adjustRun(run, await writeAdjustments(path.join(dir, `adjust-${count += 1}.xlsx`), rows)); assert.equal(outcome.outcome.status, 'success', JSON.stringify(outcome.outcome.errors)); return outcome; };
  const run = (tables) => runTables(dir, { ...CHANNELS, config: undefined, skipMissingBuyers: true, ...tables });
  return { dir, run, adjust, confirm: async (tables, rows = []) => { const first = await run(tables); return confirmRun(rows.length ? await adjust(first, rows) : first); } };
}
// 批次里带出的流水：BizId → { row, links: ['种类 单号 卖出 / 买入'], note }
function flowsOf({ query }) {
  const links = Map.groupBy(query('SELECT * FROM match_links ORDER BY link, n'), (row) => row.link);
  return Object.fromEntries(query('SELECT * FROM match_flows ORDER BY src, seq').map((row) => [row.biz_id, { ...row,
    links: (links.get(row.link) || []).map((item) => `${item.kind} ${item.order_no} ${money(item.sell_cur, item.sell_amt)} / ${money(item.buy_cur, item.buy_amt)}`) }]));
}
const countsOf = ({ query }) => Object.fromEntries(query("SELECT key, value FROM meta WHERE key IN ('matchFlows', 'matchPending') ORDER BY key").map(({ key, value }) => [key, JSON.parse(value)]));
const brief = (flows) => Object.fromEntries(Object.entries(flows).map(([bizId, { links, note }]) => [bizId, links.length ? links : note]));

test('四种网关单各取哪两边：流水自己这一边与它同币种，另一边是判定换汇时用的那一组；金额为空、0、认不出的没有金额', async (t) => {
  const { confirm } = setup(t);
  const batch = await confirm({
    transfer: [transferRow({ no: 'T1', main: 'M1' })],
    inbound: [inboundRow({ recon: 'I1', currency: 'USD', origin: 'EUR', amount: 5, originAmount: 4.5 }), inboundRow({ recon: 'I2', type: 'WireReturn', currency: 'USD', origin: 'EUR', amount: 6, originAmount: 0 }),
      inboundRow({ recon: 'I3', currency: 'USD', origin: 'EUR', amount: 7, originAmount: 'N/A' })],
    outbound: [outboundRow({ recon: 'O1', currency: 'EUR', origin: 'EUR', amount: 90, originAmount: 91 }), outboundRow({ recon: 'O2', currency: 'USD', origin: 'EUR', amount: 100, originAmount: 92 }),
      outboundRow({ recon: 'O3', currency: 'EUR', origin: 'USD', amount: 90, originAmount: 100, debit: 'USD', debitAmount: 101 }), outboundRow({ recon: 'O4', currency: 'EUR', origin: 'USD', amount: 90, originAmount: 100, debit: 'USD' }),
      outboundRow({ recon: 'O5', type: 'AchReturn', currency: 'EUR', origin: 'EUR', amount: 80, originAmount: 81 }), outboundRow({ recon: 'I1', no: 'SAME-NO', currency: 'USD', origin: 'EUR', amount: 5, originAmount: 3 })], // 与入账的 I1 单号相同
    payout: [payoutRow({ recon: 'P1', source: 'USD', target: 'HKD', sourceAmount: 10, targetAmount: '78.00' })],
    bank: [bankRow({ biz: 'OUT', type: 'FundTransfer-out', debit: 1000, recon: 'M1' }), bankRow({ biz: 'IN', type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon: 'M1', ...UBS }),
      bankRow({ biz: 'I1', type: 'Inbound', credit: 5, recon: 'I1' }), bankRow({ biz: 'I2', type: 'Wire Return', credit: 6, recon: 'I2' }), bankRow({ biz: 'I3', type: 'Inbound', credit: 7, recon: 'I3' }),
      ...['O1', 'O2', 'O3', 'O4'].map((no) => bankRow({ biz: no, type: 'outbound', debit: 100, recon: no })), bankRow({ biz: 'O5', type: 'Ach Return', debit: 80, recon: 'O5' }),
      bankRow({ biz: 'P1', type: 'Test', debit: 10, recon: 'P1' })]
  });
  assert.deepEqual(brief(flowsOf(batch)), {
    OUT: ['transfer T1 USD 1000 / HKD 7800'], IN: ['transfer T1 USD 1000 / HKD 7800'],
    I1: ['inbound IN-I1 EUR 4.5 / USD 5'], I2: ['inbound IN-I2 EUR - / USD 6'], I3: ['inbound IN-I3 EUR - / USD 7'],
    O1: ['outbound OUT-O1 - - / EUR 90'], O2: ['outbound OUT-O2 USD 100 / EUR 92'], O3: ['outbound OUT-O3 USD 101 / EUR 90'], O4: ['outbound OUT-O4 USD 100 / EUR 90'],
    O5: ['outbound OUT-O5 - - / EUR 80'], P1: ['payout PAY-P1 USD 10 / HKD 78']
  });
  const { OUT, IN } = flowsOf(batch);
  assert.equal(OUT.link, IN.link, '同一张单只存一份');
  const day = Date.parse('2026-12-01T00:00:00Z') / 86400000;
  assert.deepEqual([OUT.type, OUT.old_type, OUT.fx, OUT.dir, OUT.cur, OUT.amt, OUT.amt_fee, OUT.recon_id, OUT.bill_date, OUT.value_date, OUT.channel, OUT.pending],
    ['Fundtransfer-out&FX', 'FundTransfer-out', 'FX-HSBC', 2, 'USD', '1000', null, 'M1', day, null, 'HSBC-SG', 0]);
  assert.equal(batch.query('SELECT COUNT(*) AS n FROM final_cells')[0].n, 11, '46 列原值也存进批次');
});

test('没有网关单的写明原因：账户类、不校验的、没找到的、别人渠道的、人工改过种类的、两边同币种的；不是我的换汇渠道的不带', async (t) => {
  const { confirm } = setup(t);
  const fx = 'FX-HSBC';
  const config = { skipCheck: { enabled: true, types: ['AchReturn&FX'] }, customRules: [] };
  const batch = await confirm({ config, outbound: [outboundRow({ recon: 'S1', type: 'AchReturn', currency: 'USD', origin: 'EUR', amount: 5, originAmount: 4 })],
    inbound: [inboundRow({ recon: 'I1', origin: 'EUR', amount: 5, originAmount: 4 }), inboundRow({ recon: 'I2' })],
    bank: [bankRow({ biz: 'SELL', type: 'FX-sell', debit: 5 }), bankRow({ biz: 'REV', type: 'Reversal&FX', debit: 5, fx }), bankRow({ biz: 'SKIP', type: 'AchReturn&FX', debit: 5, recon: 'S1', fx }),
      bankRow({ biz: 'LOST', type: 'Inbound&FX', credit: 5, recon: 'I9', fx }), bankRow({ biz: 'THEIRS', type: 'Inbound&FX', credit: 5, recon: 'I1', fx, ...UBS }), bankRow({ biz: 'TIN', type: 'Fundtransfer-in&FX', credit: 5, recon: 'X', fx, ...UBS }),
      bankRow({ biz: 'RETYPED', type: 'Inbound', credit: 5, recon: 'I1' }), bankRow({ biz: 'PLAIN', type: 'Inbound', credit: 5, recon: 'I2' }), bankRow({ biz: 'KEPTFX', type: 'Inbound', credit: 5, recon: 'I1', CustomerRef: 'I2' }),
      bankRow({ biz: 'NOTFX', type: 'Inbound', credit: 5, recon: 'I2' }), bankRow({ biz: 'OTHERFX', type: 'Inbound&FX', credit: 5, fx: 'FX-UBS', ...UBS })]
  }, [{ biz: 'RETYPED', type: 'Others&FX', fx }, { biz: 'PLAIN', type: 'Inbound&FX', fx }, { biz: 'KEPTFX', type: 'Inbound&FX', fx: 'FX-SCB' }]);
  assert.deepEqual(brief(flowsOf(batch)), { SELL: 'account', REV: 'account', SKIP: 'skipped', LOST: 'not-found', THEIRS: 'outside', TIN: 'outside', RETYPED: 'retyped', PLAIN: 'plain',
    KEPTFX: ['inbound IN-I1 EUR 4 / USD 5'] });
  assert.deepEqual([flowsOf(batch).KEPTFX.fx, flowsOf(batch).KEPTFX.type], ['FX-SCB', 'Inbound&FX'], '人工只改换汇渠道的，沿用对上的网关单，按新的渠道算');
});

test('单上另一边取到的币种与流水相同的不留：凭应结算币种、汇兑损益算换汇的，判不出换没换汇而保持原值的，目标币种就是流水币种的', async (t) => {
  const { confirm } = setup(t);
  const same = { currency: 'USD', origin: 'USD', amount: 100, originAmount: 100 };
  const out = (biz, more = {}) => bankRow({ biz, type: 'outbound', debit: 100, recon: biz, ...more });
  const batch = await confirm({ outbound: [outboundRow({ recon: 'SETTLE', ...same, settle: 'HKD' }), outboundRow({ recon: 'DIFF', ...same, diff: 1.5 }), outboundRow({ recon: 'KEEP', ...same, merchant: 'NET001' }), outboundRow({ recon: 'TRUE', currency: 'USD', origin: 'EUR', amount: 100, originAmount: 92 })],
    payout: [payoutRow({ recon: 'PAY', source: 'HKD', target: 'USD', sourceAmount: 780, targetAmount: 100 })],
    bank: [out('SETTLE'), out('DIFF'), out('KEEP', { type: 'Outbound&FX', fx: 'FX-HSBC', merchant: '' }), out('TRUE'), out('PAY', { type: 'Test' })] },
  [{ action: '保持原值', biz: 'KEEP' }, { biz: 'PAY', type: 'Test&FX', fx: 'FX-HSBC' }]);
  assert.deepEqual(brief(flowsOf(batch)), { SETTLE: 'plain', DIFF: 'plain', KEEP: 'plain', TRUE: ['outbound OUT-TRUE USD 100 / EUR 92'], PAY: 'plain' });
});

test('一行对上几张单、几行对上一张单：都连上；内容相同的订单行只算一张', async (t) => {
  const { confirm } = setup(t);
  const same = inboundRow({ recon: 'I1', no: 'X1', origin: 'EUR', amount: 5, originAmount: 4 });
  const batch = await confirm({
    inbound: [same, same, inboundRow({ recon: 'I1', no: 'X2', origin: 'EUR', amount: 6, originAmount: 5 }), inboundRow({ recon: 'I3', no: 'X3', origin: 'EUR', amount: 7, originAmount: 6 })],
    bank: [bankRow({ biz: 'A', type: 'Inbound', credit: 11, recon: 'I1' }), bankRow({ biz: 'B', type: 'Inbound', credit: 3, recon: 'I3' }), bankRow({ biz: 'C', type: 'Inbound', credit: 4, ChannelOrderNo: 'I3' }),
      bankRow({ biz: 'D', type: 'Inbound', credit: 11, CustomerRef: 'I1' })]
  });
  const flows = flowsOf(batch);
  const both = ['inbound X1 EUR 4 / USD 5', 'inbound X2 EUR 5 / USD 6'];
  assert.deepEqual(brief(flows), { A: both, B: ['inbound X3 EUR 6 / USD 7'], C: ['inbound X3 EUR 6 / USD 7'], D: both });
  assert.deepEqual([flows.A.link === flows.D.link, flows.B.link === flows.C.link, batch.query('SELECT COUNT(*) AS n FROM match_links')[0].n], [true, true, 3], '同样的几张单只存一份');
  // 几行各对着的单有相同的，也有不同的：各是各的一份，不会带成别的行的。
  const order = (recon, no, amount) => inboundRow({ recon, no, origin: 'EUR', amount, originAmount: amount - 1 });
  const row = (biz, ...numbers) => bankRow({ biz, type: 'Inbound', credit: 5, recon: numbers[0], CustomerRef: numbers[1] || '' });
  const mixed = await confirm({ inbound: [order('I1', 'X1', 5), order('I2', 'X2', 6), order('I3', 'X3', 7)], bank: [row('A', 'I1', 'I2'), row('B', 'I1', 'I3'), row('C', 'I1'), row('D', 'I3', 'I1'), row('E', 'I2')] });
  const [X1, X2, X3] = ['inbound X1 EUR 4 / USD 5', 'inbound X2 EUR 5 / USD 6', 'inbound X3 EUR 6 / USD 7'];
  assert.deepEqual(brief(flowsOf(mixed)), { A: [X1, X2], B: [X1, X3], C: [X1], D: [X1, X3], E: [X2] });
});

test('待确认的另外标出：写建议值，照样连上网关单；人工定为保持原值的按原值算，沿用本次对上的单', async (t) => {
  const { run, adjust } = setup(t);
  const tables = { transfer: [transferRow({ no: 'T1', main: 'M1' })], inbound: [inboundRow({ recon: 'I1', origin: 'EUR', amount: 5, originAmount: 4 })],
    bank: [bankRow({ biz: 'OUT', type: 'FundTransfer-out', debit: 1000, recon: 'M1' }), bankRow({ biz: 'IN', type: 'Inbound', credit: 7800, currency: 'HKD', recon: 'M1', ...UBS }),
      bankRow({ biz: 'DIFF', type: 'Inbound&FX', credit: 5, recon: 'I1', fx: 'FX-SCB' })] };
  const first = await run(tables);
  assert.deepEqual(first.rows.map((row) => [row.biz_id, row.outcome, row.reason]), [['OUT', 'changed', ''], ['IN', 'pending', 'not-transfer-type'], ['DIFF', 'pending', 'fx-channel-differs']]);
  const waiting = await confirmRun(first);
  const flows = flowsOf(waiting);
  assert.deepEqual(Object.values(flows).map((row) => [row.biz_id, row.pending, row.reason, row.type, row.fx, ...row.links]), [['OUT', 0, '', 'Fundtransfer-out&FX', 'FX-HSBC', 'transfer T1 USD 1000 / HKD 7800'],
    ['IN', 1, 'not-transfer-type', 'Fundtransfer-in&FX', 'FX-HSBC', 'transfer T1 USD 1000 / HKD 7800'], ['DIFF', 1, 'fx-channel-differs', 'Inbound&FX', 'FX-HSBC', 'inbound IN-I1 EUR 4 / USD 5']]);
  assert.deepEqual(countsOf(waiting), { matchFlows: 3, matchPending: 2 }, '留给第③步几行、其中待确认几行，写进批次');
  // 保持原值：DIFF 原来就是我的换汇渠道，仍参加，订单照样是它的；IN 原来不是换汇，不带。
  const kept = flowsOf(await confirmRun(await adjust(first, [{ action: '保持原值', biz: 'DIFF' }, { action: '保持原值', biz: 'IN' }])));
  assert.deepEqual(Object.values(kept).map((row) => [row.biz_id, row.pending, row.fx, ...row.links]), [['OUT', 0, 'FX-HSBC', 'transfer T1 USD 1000 / HKD 7800'], ['DIFF', 0, 'FX-SCB', 'inbound IN-I1 EUR 4 / USD 5']]);
  // 调拨待确认、原来就是换汇值的保持原值：归属不登记（下个批次还可以归别的单），带给第③步的单照样是对上的那张。
  const wrong = await run({ ...tables, bank: [bankRow({ biz: 'X', type: 'Fundtransfer-out&FX', debit: 1000, recon: 'M1', fx: 'FX-SCB' })] });
  const same = await confirmRun(await adjust(wrong, [{ action: '保持原值', biz: 'X' }]));
  assert.deepEqual([brief(flowsOf(same)), same.query('SELECT * FROM claims')], [{ X: ['transfer T1 USD 1000 / HKD 7800'] }, []]);
  // 同金额的两行都保持原值：各连各的单，不会因为没有网关单而在第③步里按金额互换。
  const two = await run({ transfer: [transferRow({ no: 'T1', main: 'M1' }), transferRow({ no: 'T2', main: 'M2', into: ['EUR', 900] })],
    bank: [['X', 'M2'], ['Y', 'M1']].map(([biz, recon]) => bankRow({ biz, type: 'Fundtransfer-out&FX', debit: 1000, recon, fx: 'FX-SCB', ...MERGED })) });
  assert.deepEqual(brief(flowsOf(await confirmRun(await adjust(two, ['X', 'Y'].map((biz) => ({ action: '保持原值', biz })))))), { X: ['transfer T2 USD 1000 / EUR 900'], Y: ['transfer T1 USD 1000 / HKD 7800'] });
});

test('待确认、本次没有归到哪张单的调拨，原值就是换汇值而定为保持原值：与人工填成同样的值一样认；原值不是调拨、方向相反的不连', async (t) => {
  const { run, adjust } = setup(t);
  const fx = 'FX-HSBC';
  const T1 = transferRow({ no: 'T1', main: 'M1' });
  const text = 'transfer T1 USD 1000 / HKD 7800';
  const paid = (biz, amount, more = {}) => bankRow({ biz, debit: amount, recon: 'M1', ...more });
  const got = (biz, amount, more = {}) => bankRow({ biz, type: 'FundTransfer-in', credit: amount, currency: 'HKD', recon: 'M1', ...UBS, ...more });
  // 原来就填好、定为保持原值的，与原来没有填、人工填成同样的值的，连上的单要相同；归属只有后一种登记（spec I16）。
  const both = async (tables, biz, reason, type, others = []) => {
    const answers = [];
    for (const [before, action] of [[{ type, fx }, { action: '保持原值', biz }], [{}, { biz, type, fx }]]) {
      const first = await run(tables(before));
      assert.deepEqual(first.rows.filter((row) => row.biz_id === biz).map((row) => [row.outcome, row.reason]), [['pending', reason]]);
      const batch = await confirmRun(await adjust(first, [action, ...others]));
      answers.push(brief(flowsOf(batch))[biz]);
      assert.equal(batch.query('SELECT COUNT(*) AS n FROM claims WHERE biz_id = ?', biz)[0].n > 0, !action.action, `${reason}：归属`);
    }
    assert.deepEqual(answers[0], answers[1], reason);
    return answers[0];
  };
  const IN = 'Fundtransfer-in&FX';
  const OUT = 'Fundtransfer-out&FX';
  assert.deepEqual(await both((more) => ({ transfer: [T1], bank: [paid('P', 1000), got('X', 7800, more), got('Y', 7800, more)] }), 'X', 'main-id-multiple', IN, [{ biz: 'Y', type: 'HX-in' }]), [text], '主对账Id 对上不止一行');
  assert.deepEqual(await both((more) => ({ transfer: [T1, transferRow({ no: 'T2', main: 'M2', out: ['USD', 700], into: ['HKD', 5460] })], repair: [repairRow({ no: 'T2', side: 'out', type: '多对1（轧差合并）', ref: 'M1', amount: 700 })],
    bank: [paid('X', 1000, more), got('R', 7800)] }), 'X', 'netting', OUT), [text], '单号也是别的单轧差合并的 Reference：金额正好等于 T1');
  assert.deepEqual(await both((more) => ({ transfer: [T1], repair: [repairRow({ no: 'T1', side: 'in', ref: 'RI-1' })], bank: [paid('P', 1000), got('R', 7800, { recon: 'RI-1' }), got('X', 7800, more)] }), 'X', 'already-matched', IN), [text], '可能重复');
  assert.deepEqual(await both((more) => ({ transfer: [T1], bank: [paid('X', 990, more)] }), 'X', 'transfer-mismatch', OUT), [text], '金额不符，单号只对得上一张');
  const orders = [600, 400].map((amount, index) => transferRow({ no: `T${index + 1}`, main: 'M1', out: ['USD', amount], into: ['HKD', amount * 8] }));
  assert.deepEqual(await both((more) => ({ transfer: orders, bank: [paid('X', 1000, more)] }), 'X', 'transfer-mismatch', OUT), ['transfer T1 USD 600 / HKD 4800', 'transfer T2 USD 400 / HKD 3200'], '几张的看合计');
  assert.equal(await both((more) => ({ transfer: orders, bank: [paid('X', 500, more)] }), 'X', 'transfer-mismatch', OUT), 'unsure', '几张的合计、单张都不等');
  // 原值不是调拨、对上了调拨单的：保持原值就是认定不是那张单的（spec I42），缺口重新列出，也不连到那张单。
  const other = await adjust(await run({ inbound: [], transfer: [transferRow({ no: 'T1', main: 'M1', recv: 'SCB-GB' })], bank: [paid('P', 1000), got('X', 7800, { type: 'Inbound&FX', fx, channel: 'SCB', region: 'GB' })] }), [{ action: '保持原值', biz: 'X' }]);
  assert.deepEqual([other.query('SELECT order_no, status FROM missing_buyers').map((row) => Object.values(row)), brief(flowsOf(await confirmRun(other))).X], [[['T1', 'rejected']], 'not-found']);
  // FundType 说的方向与流水相反：人工填成这样的值也归不到这个方向的单，保持原值的一样。
  const wrong = await run({ transfer: [T1], bank: [paid('P', 1000, { type: IN, fx })] });
  assert.deepEqual([wrong.rows.map((row) => row.outcome), brief(flowsOf(await confirmRun(await adjust(wrong, [{ action: '保持原值', biz: 'P' }]))))], [['pending'], { P: [text] }], '本次已经对上的照旧沿用');
  const against = await run({ transfer: [T1], bank: [paid('P', 990, { type: IN, fx })] });
  assert.deepEqual([against.rows.map((row) => row.reason), brief(flowsOf(await confirmRun(await adjust(against, [{ action: '保持原值', biz: 'P' }]))))], [['transfer-mismatch'], { P: 'not-found' }]);
});

test('人工填成调拨的：单号只对得上一张的认那张；几张的看合计、再看恰好一张相等，其余说不准；已合并的按整笔看', async (t) => {
  const { run, adjust } = setup(t);
  const orders = (...amounts) => amounts.map((amount, index) => transferRow({ no: `T${index + 1}`, main: 'M1', out: ['USD', amount], into: ['HKD', amount * 8] }));
  const linksOf = async (transfer, bank, fills = bank.map((row) => row[D.B.bizId])) => {
    const first = await run({ transfer, bank, outbound: [] });
    assert.ok(first.rows.every((row) => row.outcome === 'pending'), JSON.stringify(first.rows.map((row) => [row.biz_id, row.outcome, row.reason])));
    return brief(flowsOf(await confirmRun(await adjust(first, fills.map((biz) => ({ biz, type: 'Fundtransfer-out&FX', fx: 'FX-HSBC' }))))));
  };
  const pay = (biz, amount, more = {}) => bankRow({ biz, type: 'outbound', debit: amount, recon: 'M1', ...more });
  assert.deepEqual(await linksOf(orders(1000), [pay('A', 999)]), { A: ['transfer T1 USD 1000 / HKD 8000'] }, '只对得上一张的，金额不同也认');
  assert.deepEqual(await linksOf(orders(600, 400), [pay('A', 990, { fee: 10 })]), { A: ['transfer T1 USD 600 / HKD 4800', 'transfer T2 USD 400 / HKD 3200'] }, '合计相等，手续费也加上');
  assert.deepEqual(await linksOf(orders(600, 400), [pay('A', 600, { fee: -200 })]), { A: ['transfer T2 USD 400 / HKD 3200'] }, '发生额等于 T1，加上手续费等于 T2');
  for (const fee of [5, 'N/A']) assert.deepEqual(await linksOf(orders(600, 400), [pay('A', 1000, { 'Extra Fee': typeof fee === 'number' ? num(fee) : fee }), pay('B', 600, { 'Extra Fee': typeof fee === 'number' ? num(fee) : fee })]), { A: 'unsure', B: 'unsure' }, `只有发生额相等的说不准：${fee}`);
  assert.deepEqual(await linksOf(orders(600, 400), [pay('A', 600)]), { A: ['transfer T1 USD 600 / HKD 4800'] });
  assert.deepEqual(await linksOf(orders(600, 600), [pay('A', 600)]), { A: ['transfer T1 USD 600 / HKD 4800', 'transfer T2 USD 600 / HKD 4800'] }, '运行时就登记了两张的照登记的带，第③步再分');
  assert.deepEqual(await linksOf(orders(600, 400), [pay('A', 500)]), { A: 'unsure' });
  assert.deepEqual(await linksOf(orders(600, 400), [pay('A', 700, MERGED), pay('B', 300, MERGED)]), Object.fromEntries(['A', 'B'].map((biz) => [biz, ['transfer T1 USD 600 / HKD 4800', 'transfer T2 USD 400 / HKD 3200']])));
});

test('人工填成调拨、单号对得上几张单的：抵掉哪一张的缺口就带哪一张；几张单各自都对得上的，填谁的换汇渠道就只带谁', async (t) => {
  const { confirm } = setup(t);
  // T1 由 SCB-GB 付、收款 4000 没到；T2 由 HSBC-SG 付，收款 4006 已经用 Reference 对上。X 加上手续费是 4006，填的是 T1 的换汇渠道。
  const at = { type: 'FundTransfer-in', currency: 'HKD', ...UBS };
  const orders = [transferRow({ no: 'T1', main: 'M1', pay: 'SCB-GB', out: ['USD', 500], into: ['HKD', 4000] }), transferRow({ no: 'T2', main: 'M1', out: ['USD', 510], into: ['HKD', 4006] })];
  const paid = [bankRow({ biz: 'P1', type: 'FundTransfer-out', debit: 500, recon: 'RO1', channel: 'SCB', region: 'GB' }), bankRow({ biz: 'P2', type: 'FundTransfer-out', debit: 510, recon: 'RO2' })];
  const repair = [repairRow({ no: 'T1', side: 'out', ref: 'RO1', amount: 500 }), repairRow({ no: 'T2', side: 'out', ref: 'RO2', amount: 510 }), repairRow({ no: 'T2', side: 'in', ref: 'RI2', amount: 4006 })];
  const fill = (fx) => [{ biz: 'X', type: 'Fundtransfer-in&FX', fx }];
  const batch = await confirm({ transfer: orders, repair, bank: [...paid, bankRow({ biz: 'IN2', credit: 4006, recon: 'RI2', ...at }), bankRow({ biz: 'X', credit: 4000, fee: 6, recon: 'M1', ...at })] }, fill('FX-SCB'));
  assert.deepEqual([flowsOf(batch).X.links, batch.query('SELECT COUNT(*) AS n FROM missing_buyers WHERE filled = 0')[0].n], [['transfer T1 USD 500 / HKD 4000'], 0]);
  // 一行付款正好是两张单的合计：付款渠道不同，填的是其中一张的换汇渠道，两张也都带。
  const joint = [transferRow({ no: 'T1', main: 'M1', pay: 'SCB-GB', out: ['USD', 600], into: ['HKD', 4800] }), transferRow({ no: 'T2', main: 'M1', out: ['USD', 400], into: ['HKD', 3200] })];
  const total = await confirm({ transfer: joint, bank: [bankRow({ biz: 'X', type: 'FundTransfer-out', debit: 995, fee: 5, recon: 'M1' })] }, [{ biz: 'X', type: 'Fundtransfer-out&FX', fx: 'FX-SCB' }]);
  assert.deepEqual(flowsOf(total).X.links, ['transfer T1 USD 600 / HKD 4800', 'transfer T2 USD 400 / HKD 3200']);
  // 两张单收款相同、都对得上 X 这一行。
  const same = [transferRow({ no: 'T1', main: 'M1', pay: 'SCB-GB', out: ['USD', 500], into: ['HKD', 4000] }), transferRow({ no: 'T2', main: 'M1', out: ['USD', 510], into: ['HKD', 4000] })];
  const linked = async (fx) => flowsOf(await confirm({ transfer: same, repair: repair.slice(0, 2), bank: [...paid, bankRow({ biz: 'X', credit: 4000, recon: 'M1', ...at })] }, fill(fx))).X.links;
  assert.deepEqual([await linked('FX-SCB'), await linked('FX-HSBC')], [['transfer T1 USD 500 / HKD 4000'], ['transfer T2 USD 510 / HKD 4000']]);
});

test('多对1 几张单合用一行收款、合计却不等：几张都带；正好等于其中一张的只带那张，填的是谁的换汇渠道不论', async (t) => {
  const { confirm } = setup(t);
  // T1 由 HSBC-SG 付、收 7800，T2 由 SCB-GB 付、收 2000，收款合成 UBS-LU 的一行，Reference 是 G。
  const transfer = [transferRow({ no: 'T1' }), transferRow({ no: 'T2', pay: 'SCB-GB', out: ['USD', 256], into: ['HKD', 2000] })];
  const repair = [repairRow({ no: 'T1', side: 'out', ref: 'RO1' }), repairRow({ no: 'T2', side: 'out', ref: 'RO2', amount: 256 }), ...[['T1', 7800], ['T2', 2000]].map(([no, amount]) => repairRow({ no, side: 'in', ref: 'G', type: '多对1', amount }))];
  const paid = [bankRow({ biz: 'P1', debit: 1000, recon: 'RO1' }), bankRow({ biz: 'P2', debit: 256, recon: 'RO2', channel: 'SCB', region: 'GB' })];
  const other = { mapping: [...CHANNELS.mapping, { bank: 'DB', region: 'US', fxChannel: 'FX-DB' }], assigned: [...CHANNELS.assigned, 'FX-DB'], mine: [...CHANNELS.mine, 'FX-DB'] }; // FX-DB 也归我，T1、T2 都不是它的
  const linked = async (credit, fx, more = {}, extra = {}) => flowsOf(await confirm({ ...other, transfer, repair, ...extra, bank: [...paid, bankRow({ biz: 'X', type: 'FundTransfer-in', credit, currency: 'HKD', recon: 'G', ...UBS, ...more })] }, [{ biz: 'X', type: 'Fundtransfer-in&FX', fx }])).X.links.map((text) => text.split(' ')[1]);
  for (const fx of ['FX-HSBC', 'FX-SCB', 'FX-DB']) {
    for (const [credit, more] of [[9790], [9800, { fee: 5 }], [7800, { fee: 5 }], [9000, { 'Extra Fee': 'N/A' }]]) assert.deepEqual(await linked(credit, fx, more), ['T1', 'T2'], `${fx} ${credit}`);
    assert.deepEqual([await linked(2000, fx), await linked(7795, fx, { fee: 5 })], [['T2'], ['T1']], fx);
  }
  // T3 的主对账Id 也是 G：填的是它的换汇渠道，说的是它；填 T1、T2 里哪一张的，都是它们两张。
  const third = { transfer: [...transfer, transferRow({ no: 'T3', main: 'G', pay: 'DB-US', out: ['USD', 700], into: ['HKD', 5000] })], mapping: [...other.mapping, { bank: 'JPM', region: 'GB', fxChannel: 'FX-JPM' }], assigned: [...other.assigned, 'FX-JPM'], mine: [...other.mine, 'FX-JPM'] };
  assert.deepEqual([await linked(9790, 'FX-DB', {}, third), await linked(9790, 'FX-SCB', {}, third), await linked(9790, 'FX-HSBC', {}, third)], [['T3'], ['T1', 'T2'], ['T1', 'T2']]);
  // 哪张的都不是的：三张都看，两份（T1、T2 一份，T3 一份）里正好相等的一份才认。
  assert.deepEqual([await linked(9790, 'FX-JPM', {}, third), await linked(5000, 'FX-JPM', {}, third)], [[], ['T3']]);
});

test('多对1 的几张单收款币种不同：合不成一行，填的是哪一张的换汇渠道就只带、只登记、只抵那一张', async (t) => {
  const { confirm } = setup(t);
  // T1 由 HSBC-SG 付、收 900 EUR，T2 由 SCB-GB 付、收 15600 HKD，两张的收款修复记录都写多对1、Reference G。
  const transfer = [transferRow({ no: 'T1', main: 'M1', into: ['EUR', 900] }), transferRow({ no: 'T2', main: 'M1', pay: 'SCB-GB', out: ['USD', 2000], into: ['HKD', 15600] })];
  const repair = [['T1', 'EUR', 900], ['T2', 'HKD', 15600]].map(([no, currency, amount]) => repairRow({ no, side: 'in', ref: 'G', type: '多对1', currency, amount }));
  const paid = [bankRow({ biz: 'P1', type: 'FundTransfer-out', debit: 1000, recon: 'M1' }), bankRow({ biz: 'P2', type: 'FundTransfer-out', debit: 2000, recon: 'M1', channel: 'SCB', region: 'GB' })];
  const settled = async (credit, currency, fx, more = {}) => {
    const batch = await confirm({ transfer, repair, bank: [...paid, bankRow({ biz: 'X', type: 'FundTransfer-in', credit, currency, recon: 'G', ...UBS, ...more })] }, [{ biz: 'X', type: 'Fundtransfer-in&FX', fx }]);
    const flows = flowsOf(batch);
    assert.deepEqual(['P1', 'P2'].map((biz) => flows[biz].links.length), [1, 1]);
    return [flows.X.links.map((text) => text.split(' ')[1]), batch.query("SELECT order_no FROM claims WHERE biz_id = 'X' ORDER BY order_no").map((row) => row.order_no), batch.query('SELECT order_no FROM missing_buyers WHERE filled = 0 ORDER BY id').map((row) => row.order_no)];
  };
  assert.deepEqual(await settled(899, 'EUR', 'FX-HSBC'), [['T1'], ['T1'], ['T2']]);
  assert.deepEqual(await settled(900, 'EUR', 'FX-HSBC', { fee: 1 }), [['T1'], ['T1'], ['T2']], '只有发生额相等');
  assert.deepEqual(await settled(15590, 'HKD', 'FX-SCB'), [['T2'], ['T2'], ['T1']]);
  // 填的是另一张的换汇渠道：说的是另一张，那一张要的是别的币种，抵不了。
  assert.deepEqual(await settled(899, 'EUR', 'FX-SCB'), [['T2'], ['T2'], ['T1', 'T2']]);
});

test('用 Reference 合在一起对上的几张单，填的是哪一张的换汇渠道都带全部；与我的单共用单号也一样', async (t) => {
  const { confirm } = setup(t);
  // T8、T9 的收款多对1 合成 X；只有 T8 的主对账Id 与我的 T1 相同。JPM-US 对着两个换汇渠道，或没有映射，都要人工填。
  const transfer = [transferRow({ no: 'T1', main: 'K' }), transferRow({ no: 'T8', main: 'K', pay: 'JPM-US', recv: 'SCB-GB', out: ['USD', 380], into: ['HKD', 3000] }), transferRow({ no: 'T9', main: 'M9', pay: 'UBS-LU', recv: 'SCB-GB', out: ['USD', 610], into: ['HKD', 4800] })];
  const repair = [repairRow({ no: 'T1', side: 'out', ref: 'RO1' }), ...[['T8', 3000], ['T9', 4800]].map(([no, amount]) => repairRow({ no, side: 'in', ref: 'G', type: '多对1', amount }))];
  const bank = [bankRow({ biz: 'P1', debit: 1000, recon: 'RO1' }), bankRow({ biz: 'X', type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon: 'G', channel: 'SCB', region: 'GB' }), bankRow({ biz: 'Y', type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon: 'K', ...UBS })];
  for (const more of [['FX-HSBC', 'FX-UBS'].map((fxChannel) => ({ bank: 'JPM', region: 'US', fxChannel })), []]) {
    const batch = await confirm({ transfer, repair, bank, mapping: [...CHANNELS.mapping, ...more] }, [{ biz: 'X', type: 'Fundtransfer-in&FX', fx: 'FX-HSBC' }]);
    assert.deepEqual([flowsOf(batch).X.links, batch.query("SELECT order_no FROM claims WHERE biz_id = 'X' ORDER BY order_no").map((row) => row.order_no)], [['transfer T8 USD 380 / HKD 3000', 'transfer T9 USD 610 / HKD 4800'], ['T8', 'T9']], `${more.length} 个换汇渠道`);
  }
});

test('认定了是其中哪几张、换到了哪几张的，登记几张就带几张，由第③步再分；不因为另外还有别的单就只剩一张或一张不带', async (t) => {
  const { confirm } = setup(t);
  const at = { type: 'FundTransfer-in', currency: 'HKD', ...UBS };
  const made = (orders, rows, refs = []) => ({ transfer: orders.map(([no, pay, usd]) => transferRow({ no, main: 'M1', pay, out: ['USD', usd] })), repair: [...orders.map(([no, , usd]) => repairRow({ no, side: 'out', ref: `RO-${no}`, amount: usd })), ...refs.map(([no, ref]) => repairRow({ no, side: 'in', ref }))],
    bank: [...orders.map(([no, pay, usd]) => { const [channel, region] = pay.split('-'); return bankRow({ biz: `P-${no}`, debit: usd, recon: `RO-${no}`, channel, region }); }), ...rows.map(([biz, recon]) => bankRow({ biz, credit: 7800, recon, ...at }))] });
  const nosOf = (batch) => flowsOf(batch).X.links.map((text) => text.split(' ')[1]);
  // 三张单都对得上 X：填的是 T1、T2 的换汇渠道，带它们两张。
  const three = made([['T1', 'HSBC-SG', 1000], ['T2', 'HSBC-SG', 1000], ['T3', 'SCB-GB', 1001]], [['X', 'M1']]);
  const some = await confirm(three, [{ biz: 'X', type: 'Fundtransfer-in&FX', fx: 'FX-HSBC' }]);
  assert.deepEqual([nosOf(some), some.query("SELECT order_no FROM claims WHERE biz_id = 'X' ORDER BY order_no").map((row) => row.order_no)], [['T1', 'T2'], ['T1', 'T2']]);
  // X 自动算给 T1，T2、T3 各有自己的收款；填的是 T2、T3 的换汇渠道：换到它们两张。
  const moved = await confirm(made([['T1', 'HSBC-SG', 1000], ['T2', 'SCB-GB', 1001], ['T3', 'SCB-GB', 1001]], [['X', 'M1'], ['Y2', 'RI2'], ['Y3', 'RI3']], [['T2', 'RI2'], ['T3', 'RI3']]), [{ biz: 'X', type: 'Fundtransfer-in&FX', fx: 'FX-SCB' }]);
  assert.deepEqual([nosOf(moved), moved.query('SELECT order_no, status FROM missing_buyers').map((row) => Object.values(row))], [['T2', 'T3'], [['T1', 'rejected']]]);
});

test('已合并的子账单：同一笔的行没有都带上的标出来；补导的里 BizId 相同的不重复带', async (t) => {
  const { confirm } = setup(t);
  const fx = 'FX-HSBC';
  const row = (biz, recon, more = {}) => bankRow({ biz, type: 'Outbound&FX', debit: 5, recon, fx, ...MERGED, ...more });
  const whole = [row('A1', 'R1'), row('A2', 'R1')];
  const tables = { bank: [...whole, row('B1', 'R2'), row('B2', 'R2', { type: 'outbound' }), row('C1', 'R3'), row('C2', 'R3', { fxChannel: 'FX-SCB' }), row('D1', 'R4'), row('D2', 'R4', { 'Credit Amount': num(5) }),
    row('E1', 'R5'), row('E2', 'R5', { currency: 'EUR' }), row('I1', 'R8'), row('I2', 'R8', { currency: 'EUR' }), ...['I3', 'I4'].map((biz) => row(biz, 'R8', { 'Credit Amount': num(5) })), row('J1', 'R9'), bankRow({ biz: 'J2', type: 'Inbound&FX', credit: 5, recon: 'R9', fx, ...MERGED }), row('F1', 'R6'), row('F2', 'R6', { type: 'outbound', 合并状态: null }), row('G1', 'R7'), row('H1', '')],
  buyer: [row('A1', 'R1'), row('G2', 'R7', { type: 'Inbound' }), row('G1', 'R7')], inbound: [], outbound: [] };
  // C2 人工定为保持原值，不再是待确认，只差在换汇渠道与 C1 不同。
  const batch = await confirm(tables, [{ action: '保持原值', biz: 'C2' }]);
  const flows = batch.query('SELECT src, biz_id, pending, fx, partial FROM match_flows ORDER BY src, seq');
  assert.deepEqual(flows.filter((item) => /^C/.test(item.biz_id)).map((item) => [item.pending, item.fx]), [[0, 'FX-HSBC'], [0, 'FX-SCB']]);
  assert.deepEqual(Object.fromEntries(flows.map((item) => [item.biz_id, item.partial])), { A1: 0, A2: 0, B1: 2, C1: 1, C2: 1, D1: 2, D2: 2, E1: 0, E2: 0, F1: 0, G1: 2, H1: 0, I1: 2, I2: 2, I3: 2, I4: 2, J1: 0, J2: 0 },
    '差的行不是换汇、在别的换汇渠道、金额认不出的都算不齐，同单号有借贷两列都填的，各币种都算不齐；币种、方向不同、没有标已合并的不是同一笔。只是在别的换汇渠道的（1），各行都带来了');
  assert.ok(flows.every((item) => item.src === 0), '补导的里 A1、G1 与本次的是同一笔');
});

test('带出的行数与导入时的计数对不上：不确认，点名差几行', async (t) => {
  const { run } = setup(t);
  const first = await run({ bank: [bankRow({ biz: 'A', type: 'FX-sell', debit: 5, fx: 'FX-HSBC' }), bankRow({ biz: 'B', type: 'FX-sell', debit: 5 })] });
  const db = new DatabaseSync(first.context.bankPath);
  db.exec("UPDATE bank_counts SET n = n + 1 WHERE fx = 'FX-HSBC'");
  db.close();
  await assert.rejects(confirmRun(first), /应有 3 行、待确认 0 行，实际取到 2 行、0 行，结果没有确认/);
});

// —— 随机数据：与只看各表原文、最后的去向独立写的一份核对 ——

const TRANSFER_TYPES = ['fundtransfer-in', 'fundtransfer-out'];
const ORDER_TYPES = { inbound: ['inbound', 'Inbound-VA'], 'wirereturn': ['inbound', 'WireReturn'], outbound: ['outbound', ''], achreturn: ['outbound', 'AchReturn'], test: ['payout', ''] };
const squash = (value) => String(value ?? '').replace(/\s/g, '').toLowerCase();
const isFxType = (type) => /&fx|^fx-(buy|sell)$/.test(squash(type));
const familyOf = (type) => squash(type).replace(/&fx(-split)?$/, '');
const code = (value) => { const text = String(value ?? '').toUpperCase(); return text === 'CNH' ? 'CNY' : text; };
const cents = (cell) => { const text = String(cell && typeof cell === 'object' ? cell.t : cell ?? '').trim(); return /^-?\d+(\.\d+)?$/.test(text) && Number(text) ? Math.abs(Math.round(Number(text) * 100)) : null; };
const read = (headers, cells) => Object.fromEntries(headers.map((header, index) => [header, cells[index] && typeof cells[index] === 'object' ? cells[index].t : cells[index] ?? '']));

// 这一行流水的订单：三个单号任一等于订单单号，类型、大账号都是它的，两边不是同一币种。返回 [单号 → 两边] 或原因。
function expectedOrders(flow, tables, family) {
  const [kind, wanted] = ORDER_TYPES[family];
  const numbers = new Set([flow.ReconciliationId, flow.ChannelOrderNo, flow.CustomerRef].filter(Boolean));
  const found = new Set();
  let plain = false;
  // 两边同一币种的单不留：对上换汇的凭据另有别的列（应结算币种、汇兑损益）时也一样。
  const add = (no, own, other, isPlain) => { if (isPlain || (other[0] && other[0] === code(flow.Currency))) plain = true; else found.add(JSON.stringify([kind, no, own, other])); };
  const merchant = (value) => !value || !flow.MerchantId || value === flow.MerchantId;
  const side = (currency, amount) => (currency ? [code(currency), amount] : ['', null]);
  if (kind === 'inbound') for (const cells of tables.inbound || []) {
    const order = read(D.INBOUND_HEADERS, cells);
    if (!numbers.has(order.reconId) || squash(order.tradeType) !== squash(wanted) || !merchant(order.merchantId)) continue;
    const known = flow.Currency && order.currency && order.originOutboundCurrency && code(order.currency) === code(flow.Currency) && order.merchantId && flow.MerchantId;
    const own = code(order.currency) === code(flow.Currency) ? side(order.currency, cents(order.amount)) : ['', null];
    add(order.orderNo, own, side(order.originOutboundCurrency, cents(order.originOutboundAmount)), known && code(order.originOutboundCurrency) === code(order.currency));
  }
  if (kind === 'outbound') for (const cells of tables.outbound || []) {
    const order = read(D.OUTBOUND_HEADERS, cells);
    const isAch = squash(order.交易类型) === 'achreturn';
    if (!numbers.has(order.主对账id) || (wanted ? !isAch : isAch || !order.交易类型) || !merchant(order.账户号)) continue;
    const bank = code(flow.Currency);
    const groups = [...(cents(order.银行扣款金额) ? [[order.银行扣款币种, order.银行扣款金额]] : []), [order.币种, order.金额], [order.原始币种, order.原始金额]];
    const own = groups.find(([currency]) => currency && code(currency) === bank);
    const other = code(order.币种) === bank ? [order.原始币种, order.原始金额] : [order.币种, order.金额];
    const same = (value) => !value || code(value) === bank;
    const isPlain = bank && order.账户号 && flow.MerchantId && order.币种 && order.原始币种 && code(order.币种) === bank && code(order.原始币种) === bank && same(order.银行扣款币种) && same(order.应结算币种)
      && ['', '0'].includes(String(order.汇兑损益).trim());
    add(order.业务单号, own ? side(own[0], cents(own[1])) : ['', null], side(other[0], cents(other[1])), isPlain);
  }
  if (kind === 'payout') for (const cells of tables.payout || []) {
    const order = read(D.PAYOUT_HEADERS, cells);
    if (!numbers.has(order.渠道流水号)) continue;
    const known = order.付款状态 === '付款成功' && flow.Currency && order.源币种 && order.目标币种 && code(order.源币种) === code(flow.Currency);
    const own = code(order.源币种) === code(flow.Currency) ? side(order.源币种, cents(order.源金额)) : ['', null];
    add(order.付款单号, own, side(order.目标币种, cents(order.目标金额)), known && code(order.目标币种) === code(order.源币种));
  }
  return found.size ? [...found].sort() : plain ? 'plain' : 'not-found';
}
// 人工认定的调拨，单号对得上几张单（spec §4.10）：合计正好的全认；再看填的换汇渠道是哪几张付款渠道的，只剩一张的认那张；还有几张的看合计、恰好一张相等。金额是整笔加上手续费之后的。
// 多对1 的 Reference 是几张单合用一行（币种也要与流水相同），当作一张看：有一张的换汇渠道相同就是它们几张；正好等于其中一张的只认那张，只剩它们的，合计不等也都认。
// sides：各单两边的币种与金额，本身有问题的没有。返回哪几张，说不准为空。
function pickOrders(nos, { flow, fx, direction, tables, sides }) {
  const amount = (text) => (/^-?\d+(\.\d+)?$/.test(String(text).trim()) ? Math.round(Number(text) * 100) : null);
  const keyOf = (row) => JSON.stringify([row.ReconciliationId, row.Channel.toUpperCase(), row.地区.toUpperCase(), Boolean(Number(row['Credit Amount'])), Boolean(Number(row['Debit Amount'])), code(row.Currency)]);
  const isMerged = (row) => /^已合并(状态)?$/.test(row.合并状态) && row.ReconciliationId;
  const rows = [];
  if (isMerged(flow)) {
    const seen = new Set();
    for (const list of [tables.bank, tables.buyer || []]) for (const row of list.map((cells) => read(D.BANK_HEADERS, cells))) if (isMerged(row) && keyOf(row) === keyOf(flow) && !seen.has(row.BizId)) { seen.add(row.BizId); rows.push(row); }
  } else rows.push(flow);
  const values = rows.map((row) => { const fee = String(row['Extra Fee']).trim() === '' ? 0 : amount(row['Extra Fee']); const value = fee === null ? null : cents(row['Credit Amount']) + cents(row['Debit Amount']) + fee; return value === null || value < 0 ? null : value; });
  const total = values.includes(null) ? null : values.reduce((sum, value) => sum + value, 0);
  const [cur, amt] = direction === 2 ? ['out_cur', 'out_amt'] : ['in_cur', 'in_amt'];
  const is = (list) => total !== null && list.every((row) => row.out_cur !== null && row[cur] === code(flow.Currency)) && list.reduce((sum, row) => sum + cents(row[amt]), 0) === total;
  const channelOf = (no) => {
    const faces = tables.transfer.map((cells) => read(D.TRANSFER_HEADERS, cells)).filter((row) => row.订单号 === no && !(row.付款币种 && row.收款币种 && code(row.付款币种) === code(row.收款币种)));
    const found = new Set(faces.map((row) => {
      const region = (row.付款账户名.split('-')[1] || '').trim();
      const fits = new Set(region ? tables.mapping.filter((item) => item.bank.toUpperCase() === row.付款银行.toUpperCase() && item.region.toUpperCase() === region.toUpperCase()).map((item) => item.fxChannel) : []);
      return fits.size === 1 ? [...fits][0] : '';
    }));
    return found.size > 1 ? '' : found.size ? [...found][0] : null;
  };
  // 修复成功的行（没有就看全部的）都是多对1，Reference 只有这一个；这张单这一边的币种（内容有几份的，有一份是就算）与流水相同。
  const isSameCurrency = (no) => tables.transfer.map((cells) => read(D.TRANSFER_HEADERS, cells)).some((row) => row.订单号 === no && code(direction === 2 ? row.付款币种 : row.收款币种) === code(flow.Currency));
  const isTogether = (no) => {
    const own = (tables.repair || []).map((cells) => read(REPAIR_HEADERS, cells)).filter((row) => row.本地订单号 === no && row.OriginBillSource.toLowerCase() === `gateway_fundtransfer-${direction === 2 ? 'out' : 'in'}` && row.处理结果 === '修复成功');
    return isSameCurrency(no) && own.length > 0 && own.every((row) => ['多对1', '2'].includes(String(row.Type).trim()) && row.Reference === flow.ReconciliationId);
  };
  const all = nos.map((no) => sides.get(no));
  if (all.length === 1 || is(all)) return all;
  const together = all.filter((row) => isTogether(row.order_no));
  const units = [...(together.length ? [together] : []), ...all.filter((row) => !together.includes(row)).map((row) => [row])];
  const named = units.filter((unit) => unit.some((row) => ['', fx].includes(channelOf(row.order_no))));
  const near = named.length ? named : units;
  if (is(near.flat())) return near.flat();
  const equal = [...near.filter((unit) => unit.length > 1), ...near.flat().map((row) => [row])].filter(is);
  return equal.length === 1 ? equal[0] : near.length === 1 ? near[0] : [];
}
function expectedFlows(tables, batch, run) {
  const finals = new Map(batch.query('SELECT * FROM final_rows').map((row) => [row.biz_id, row]));
  const claims = Map.groupBy(batch.query('SELECT * FROM claims'), (row) => row.biz_id);
  const before = Map.groupBy(run.query('SELECT * FROM claims'), (row) => row.biz_id);
  const sides = new Map(run.query('SELECT * FROM order_sides').map((row) => [row.order_no, row]));
  const waiting = new Set(run.query("SELECT biz_id FROM results WHERE outcome = 'pending'").map((row) => row.biz_id));
  const kept = new Set(run.query("SELECT biz_id FROM adjustments WHERE outcome = 'kept'").map((row) => row.biz_id));
  const numbers = run.query('SELECT DISTINCT no, dir, order_no FROM open_numbers ORDER BY order_no');
  const movedTo = Map.groupBy(run.query('SELECT biz_id, order_no FROM moved_claims ORDER BY order_no'), (row) => row.biz_id);
  const skipped = new Set((tables.config.skipCheck?.enabled ? tables.config.skipCheck.types : []).map(squash));
  const channelOf = ({ Channel, 地区 }) => new Set(tables.mapping.filter((row) => row.bank.toLowerCase() === Channel.toLowerCase() && row.region.toLowerCase() === 地区.toLowerCase()).map((row) => row.fxChannel));
  const seen = new Set();
  const manual = new Set(); // 几张单里人工认定的
  const expected = {};
  for (const [src, rows] of [tables.bank, tables.buyer || []].entries()) for (const cells of rows) {
    const flow = read(D.BANK_HEADERS, cells);
    if (src === 1 && seen.has(flow.BizId)) continue;
    if (src === 0) seen.add(flow.BizId);
    const final = finals.get(flow.BizId);
    const pending = final?.outcome === 'pending';
    if (final?.outcome === 'initiator') continue;
    const [type, fx] = pending ? [final.new_type || flow.FundType, final.new_fx || flow.fxChannel] : final?.outcome === 'changed' ? [final.new_type, final.new_fx] : [flow.FundType, flow.fxChannel];
    if (!pending && !(isFxType(type) && tables.mine.includes(fx))) continue;
    const direction = Number(flow['Debit Amount']) ? (Number(flow['Credit Amount']) ? 3 : 2) : 1; // 两列都有金额的判不出方向，不归哪张调拨单
    const auto = (before.get(flow.BizId) || []).filter((row) => row.dir === direction).map((row) => row.order_no).sort();
    const [was, now] = [familyOf(flow.FundType), familyOf(pending ? flow.FundType : type)];
    // 待确认、本次没有归到哪张单，原值就是这个方向的调拨而保持原值的：与人工填成同样的值一样，按单号认。
    // 从一张单换到另一张的、认定了是其中哪几张的：用登记的那几张，都带。本次没有归到哪张单、人工填成这个方向的调拨的，看单号对得上的全部几张，归属登记了其中哪几张不论。
    const isMoved = !pending && movedTo.has(flow.BizId);
    const isSet = final?.outcome === 'changed' ? Boolean(final.adjusted) : kept.has(flow.BizId) && waiting.has(flow.BizId);
    const isByNumber = !pending && !isMoved && !auto.length && isSet && now === (direction === 1 ? 'fundtransfer-in' : 'fundtransfer-out');
    const mine = isMoved ? movedTo.get(flow.BizId).map((row) => row.order_no) : isByNumber ? numbers.filter((row) => row.no === flow.ReconciliationId && row.dir === direction).map((row) => row.order_no)
      : pending || final?.outcome === 'kept' ? auto : (claims.get(flow.BizId) || []).filter((row) => row.dir === direction).map((row) => row.order_no).sort();
    let answer = null;
    if (pending || TRANSFER_TYPES.includes(now)) {
      if (mine.length) {
        if (mine.length > 1 && (isByNumber || isMoved)) manual.add(flow.BizId);
        const known = (isByNumber ? pickOrders(mine, { flow, fx, direction, tables, sides }) : mine.map((no) => sides.get(no))).filter((row) => row.out_cur !== null);
        const list = known.filter((row) => row.out_cur !== row.in_cur).map((row) => JSON.stringify(['transfer', row.order_no, [row.out_cur, cents(row.out_amt)], [row.in_cur, cents(row.in_amt)]]));
        answer = list.length ? list.sort() : known.length ? 'plain' : 'unsure'; // 单本身有问题的，没有两边的金额
      } else if (auto.length) answer = 'unsure';
    }
    if (!answer) {
      const own = src === 0 && [...channelOf(flow)].some((item) => tables.mine.includes(item));
      answer = was !== now ? 'retyped' : !TRANSFER_TYPES.includes(now) && !ORDER_TYPES[now] ? 'account' : !own ? 'outside' : skipped.has(squash(flow.FundType)) ? 'skipped'
        : TRANSFER_TYPES.includes(now) ? 'not-found' : expectedOrders(flow, tables, now);
    }
    expected[flow.BizId] = { pending, type, fx, answer, direction, isManual: manual.has(flow.BizId) };
  }
  return expected;
}

// 几张单共用单号、收款容易从一张换到另一张的小数据：X 的收款用 Reference 认，Y 由我发起、主对账Id 与它相同、付款多半到了；另有几张随便的。human 是人工动的收款 [BizId, 换汇渠道]。
function crowdedTables(seed) {
  const { chance, pick, int } = randomizer(Math.imul(seed, 0x9e3779b1));
  const [PAYERS, AT_SCB] = [[['HSBC-SG', 'FX-HSBC', {}], ['SCB-GB', 'FX-SCB', { channel: 'SCB', region: 'GB' }], ['UBS-LU', 'FX-UBS', null]], { channel: 'SCB', region: 'GB' }];
  const [transfer, repair, bank, wanted] = [[], [], [], []];
  const amounts = [3000, pick([3000, 5000])];
  const add = (no, payer, { amount = pick(amounts), usd = 380 + transfer.length, main = 'G1', isPlain = false, paid = 0.8 }) => {
    const out = isPlain ? ['HKD', amount] : ['USD', usd];
    transfer.push(transferRow({ no, ...(main ? { main } : {}), pay: payer[0], recv: 'SCB-GB', out, into: ['HKD', amount] }));
    if (payer[2] && main && chance(paid)) bank.push(bankRow({ biz: `P-${no}`, type: 'FundTransfer-out', debit: out[1], currency: out[0], recon: main, ...payer[2] }));
  };
  const [amount] = amounts;
  add('X', pick(PAYERS), { amount, main: pick(['', '', 'G3']), isPlain: chance(0.5) });
  repair.push(repairRow({ no: 'X', side: 'in', ref: 'G1', amount }));
  for (let index = 0, count = 1 + int(2); index < count; index += 1) { const payer = pick(PAYERS.slice(0, 2)); add(`Y${index}`, payer, { amount: chance(0.85) ? amount : pick(amounts), paid: 0.9 }); wanted.push(payer[1]); }
  for (let index = 0, count = int(3); index < count; index += 1) {
    add(`T${index}`, pick(PAYERS), { main: pick(['G1', 'G1', 'G2', '']), isPlain: chance(0.25) });
    if (chance(0.4)) repair.push(repairRow({ no: `T${index}`, side: 'in', ref: pick(['G1', 'G2']), amount: pick(amounts) }));
  }
  const receipts = Array.from({ length: 1 + int(3) }, (_value, index) => {
    const [recon, total, fx] = [pick(['G1', 'G1', 'G1', 'G2']), index ? pick(amounts) : amount, index && chance(0.2) ? null : pick([...wanted, ...wanted, 'FX-UBS'])];
    return (chance(0.35) ? [[`B${index}a`, total - 1200, MERGED], [`B${index}b`, 1200, MERGED]] : [[`B${index}`, total, {}]]).map(([biz, value, more]) => ({ biz, value, fx, more: { recon, ...AT_SCB, ...more } }));
  }).flat();
  const rowOf = ({ biz, value, fx, more }, isFilled) => bankRow({ biz, type: 'FundTransfer-in', credit: value, currency: 'HKD', ...more, ...(fx && isFilled ? { type: 'Fundtransfer-in&FX', fx } : {}) });
  return { human: receipts.filter(({ fx }) => fx).map(({ biz, fx }) => [biz, fx]), build: (isFilled) => ({ transfer, repair, bank: [...bank, ...receipts.map((item) => rowOf(item, isFilled))] }) };
}

test('随机数据 40 组：原来就填好而保持原值的，与原来没有填、人工填成同样的值的，缺口、换到哪张单、带给第③步的单都相同；归属只差待确认的不登记', async (t) => {
  const { run, adjust } = setup(t);
  const reached = new Map();
  const on = (name) => reached.set(name, (reached.get(name) || 0) + 1);
  for (let seed = 1; seed <= 40; seed += 1) {
    const { human, build } = crowdedTables(seed);
    const [kept, filled] = await Promise.all([true, false].map(async (isFilled) => {
      const first = await run(build(isFilled));
      const after = await adjust(first, human.map(([biz, fx]) => (isFilled ? { action: '保持原值', biz } : { biz, type: 'Fundtransfer-in&FX', fx })));
      const batch = await confirmRun(after);
      const idsOf = (text) => new Set(first.query(text).map((row) => row.biz_id));
      return { waiting: idsOf("SELECT biz_id FROM results WHERE outcome = 'pending'"), claimed: idsOf('SELECT biz_id FROM claims'), moved: after.query("SELECT biz_id || '>' || order_no AS k FROM moved_claims ORDER BY k").map(({ k }) => k),
        claims: batch.query("SELECT biz_id || '>' || order_no AS k FROM claims ORDER BY k").map(({ k }) => k), missing: after.query('SELECT order_no, status, amount, filled FROM missing_buyers ORDER BY order_no, id').map((row) => Object.values(row).join()), links: brief(flowsOf(batch)) };
    }));
    const label = `种子 ${seed}`;
    for (const name of ['missing', 'moved', 'links']) assert.deepEqual(kept[name], filled[name], `${label}：${name}`);
    // 人工填的都登记归属；保持原值的，待确认的、本来没有归属的不登记。
    const ids = new Set(human.map(([biz]) => biz));
    const isLeft = (text) => { const [biz] = text.split('>'); return ids.has(biz) && (kept.waiting.has(biz) || !kept.claimed.has(biz)); };
    assert.deepEqual(kept.claims, filled.claims.filter((text) => !isLeft(text)), `${label}：归属`);
    for (const text of kept.moved) on(kept.waiting.has(text.split('>')[0]) ? '换单：待确认的' : '换单：自动结论不是待确认的');
    if (kept.moved.some((text) => /[ab]>/.test(text))) on('换单：合并账单');
  }
  for (const [name, least] of [['换单：待确认的', 10], ['换单：自动结论不是待确认的', 3], ['换单：合并账单', 3]]) assert.ok((reached.get(name) || 0) >= least, `${name}：走到 ${reached.get(name) || 0} 次`);
});

const START = Number(process.env.POSITION_FUND_SEED_START || 1);
const SEEDS = Number(process.env.POSITION_FUND_SEEDS || 25);
// 给订单补上金额，让两边都有得比（随机表本来只管币种）；另一边的币种多换成别的，多出几行换汇的。
function withAmounts(tables, seed) {
  const { chance, pick } = randomizer(seed ^ 0x2c1b3c6d);
  const fill = (headers, names, other) => (cells) => cells.map((cell, index) => (names.includes(headers[index]) ? pick([num(100), num(60.5), '40', null, num(0), 'N/A'])
    : headers[index] === other && chance(0.6) ? pick(['EUR', 'JPY']) : cell));
  return { ...tables, inbound: tables.inbound?.map(fill(D.INBOUND_HEADERS, ['amount', 'originOutboundAmount'], 'originOutboundCurrency')),
    outbound: tables.outbound?.map(fill(D.OUTBOUND_HEADERS, ['金额', '银行扣款金额'], '币种')), payout: tables.payout?.map(fill(D.PAYOUT_HEADERS, ['源金额', '目标金额'], '目标币种')) };
}

test(`随机数据 ${SEEDS} 组：带哪几行、连上哪几张单、两边各多少，与独立写的一份逐行相同`, async (t) => {
  const { dir, adjust } = setup(t);
  const reached = new Map();
  for (const [make, seed] of Array.from({ length: SEEDS }, (_value, index) => START + index).flatMap((value) => [[randomTables, value], [denseTables, value], [pooledTables, value]])) {
    const { prior: _prior, ...tables } = withAmounts(seed % 3 ? make(seed) : splitIntoBills(make(seed), seed).tables, seed);
    const label = `${make.name} 种子 ${seed}`;
    const run = await runTables(dir, { ...tables, skipMissingBuyers: true });
    const { chance, pick } = randomizer(seed);
    const isPooled = make === pooledTables; // 几张单合用一个单号的，多数填成调拨入
    const rows = run.rows.filter((row) => chance(row.outcome === 'pending' ? (isPooled ? 0.9 : 0.6) : 0.2)).map((row) => {
      if (!(isFxType(row.old_type) && !row.old_fx) && chance(0.25)) return { action: '保持原值', biz: row.biz_id };
      const type = isPooled && chance(0.8) ? 'Fundtransfer-in&FX' : pick(['Fundtransfer-in&FX', 'Fundtransfer-out&FX', 'Inbound&FX', 'Inbound', 'HX-in']);
      return { biz: row.biz_id, type, fx: /&FX$/.test(type) ? pick(['FX-A', 'FX-B', tables.mine[0]].filter((fx) => fx !== row.old_fx && [...tables.assigned, ...tables.mapping.map((item) => item.fxChannel)].includes(fx))) : null };
    }).filter((row) => row.action || (row.type.toLowerCase() !== run.rows.find((item) => item.biz_id === row.biz).old_type.toLowerCase() && (!/&FX$/.test(row.type) || row.fx)));
    const last = rows.length ? await adjust(run, rows) : run;
    const batch = await confirmRun(last);
    const actual = flowsOf(batch);
    const expected = expectedFlows(tables, batch, last);
    assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), `${label}：带哪几行`);
    for (const [bizId, want] of Object.entries(expected)) {
      const got = actual[bizId];
      assert.deepEqual([Boolean(got.pending), got.type, got.fx], [want.pending, want.type, want.fx], `${label} ${bizId}`);
      const links = batch.query('SELECT * FROM match_links WHERE link = ?', got.link).map((row) => {
        const [sell, buy] = [[row.sell_cur, cents(row.sell_amt)], [row.buy_cur, cents(row.buy_amt)]];
        return JSON.stringify([row.kind, row.order_no, ...(row.kind === 'transfer' || want.direction !== 1 ? [sell, buy] : [buy, sell])]);
      }).sort();
      const answer = links.length ? links : got.note;
      assert.deepEqual(answer, want.answer, `${label} ${bizId}`);
      const name = typeof answer === 'string' ? answer : got.link.split(':')[0];
      const nos = links.map((text) => JSON.parse(text)[1]);
      const isJoint = (no) => tables.repair?.some((cells) => cells[REPAIR_HEADERS.indexOf('本地订单号')] === no && /in$/i.test(cells[REPAIR_HEADERS.indexOf('OriginBillSource')]) && /^多对1/.test(cells[REPAIR_HEADERS.indexOf('Type')]));
      const jointly = isPooled && want.isManual && nos.length ? [`${nos.length > 1 ? '几张' : '一张'}，${nos.every(isJoint) ? '都是合用一行的' : nos.some(isJoint) ? '有合用一行的' : '没有合用一行的'}`] : [];
      for (const key of [`${want.pending ? '待确认 ' : ''}${name}`, ...(want.isManual ? [`几张单 ${name}`] : []), ...jointly]) reached.set(key, (reached.get(key) || 0) + 1);
    }
    assert.equal(batch.query('SELECT COUNT(*) AS n FROM match_flows m WHERE NOT EXISTS (SELECT 1 FROM final_cells c WHERE c.src = m.src AND c.seq = m.seq)')[0].n, 0, `${label}：原值`);
  }
  if (process.env.POSITION_FUND_SEED_START) return; // 覆盖面只看默认的那几组种子
  assert.deepEqual(['transfer', 'inbound', 'outbound', 'list', 'plain', 'not-found', 'outside', 'account', 'retyped', 'unsure', '几张单 transfer', '几张单 unsure', '几张，都是合用一行的', '几张，有合用一行的', '一张，都是合用一行的', '一张，没有合用一行的', '待确认 transfer', '待确认 inbound', '待确认 payout', '待确认 not-found'].filter((name) => !reached.has(name)), [],
    `没有走到：${JSON.stringify(Object.fromEntries(reached))}`);
});
