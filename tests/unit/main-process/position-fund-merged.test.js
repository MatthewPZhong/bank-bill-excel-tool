'use strict';

// 平盘资金性质校验·合并账单（资金性质 spec I43、I44）：银行对账单「合并状态」是已合并的子账单，ReconciliationId、渠道、方向、币种都相同的合起来算一笔。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CHANNELS, UBS, bankRow, transferRow, repairRow } = require('../../helpers/position-fund-nature');
const { runTables, writeAdjustments, adjustRun, confirmRun } = require('../../helpers/position-fund-files');
const { randomTables, denseTables, pooledTables, paidTables, randomizer, splitIntoBills } = require('../../helpers/position-fund-random');
const { createFile, writeMeta } = require('../../../src/backend/position-recon/files');
const { FORMAT, DDL } = require('../../../src/backend/position-recon/fund-nature/files');

const MERGED = { 合并状态: '已合并' };
const receipt = (biz, amount, more = {}) => bankRow({ biz, type: 'FundTransfer-in', credit: amount, currency: 'HKD', recon: 'M1', ...UBS, ...more });
const payment = (biz, amount, more = {}) => bankRow({ biz, type: 'FundTransfer-out', debit: amount, recon: 'M1', ...more });

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-fund-merged-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let count = 0;
  return {
    dir,
    run: (tables) => runTables(dir, { ...CHANNELS, config: undefined, skipMissingBuyers: true, ...tables }),
    adjust: async (run, rows) => { const outcome = await adjustRun(run, await writeAdjustments(path.join(dir, `adjust-${count += 1}.xlsx`), rows)); assert.equal(outcome.outcome.status, 'success', JSON.stringify(outcome.outcome.errors)); return outcome; }
  };
}
const outcomesOf = ({ query }) => Object.fromEntries(query('SELECT biz_id, outcome, reason, new_fx FROM results ORDER BY biz_id').map((row) => [row.biz_id, [row.outcome, row.reason, row.new_fx]]));
const missingOf = ({ query }) => query('SELECT order_no, status, amount, filled FROM missing_buyers ORDER BY order_no, id').map((row) => [row.order_no, row.status, row.amount, row.filled]);
const claimsOf = ({ query }) => query("SELECT biz_id || '>' || order_no AS k FROM claims ORDER BY k").map((row) => row.k);

test('同一笔的已合并子账单合起来等于调拨单：每一行都对上，算同一笔', async (t) => {
  const { run } = setup(t);
  const result = await run({ transfer: [transferRow({ no: 'T1', main: 'M1' })], bank: [payment('P1', 400, MERGED), payment('P2', 600, MERGED), receipt('R1', 7000, MERGED), receipt('R2', 800, MERGED)] });
  assert.deepEqual(outcomesOf(result), { P1: ['changed', '', 'FX-HSBC'], P2: ['changed', '', 'FX-HSBC'], R1: ['changed', '', 'FX-HSBC'], R2: ['changed', '', 'FX-HSBC'] });
  assert.deepEqual([missingOf(result), claimsOf(result)], [[], ['P1>T1', 'P2>T1', 'R1>T1', 'R2>T1']]);
  assert.match(result.rows[0].basis, /主对账Id M1，方向、币种相同，金额 1000 与流水 2 行（已合并）合计相等/, '写明是几行合起来的，不然与这一行自己的金额对不上');
  const less = await run({ transfer: [transferRow({ no: 'T1', main: 'M1' })], bank: [payment('P1', 400, MERGED), payment('P2', 500, MERGED)] });
  assert.match(less.rows[0].basis, /方向、币种或金额不符：流水 2 行（已合并）合计是出 900 USD，调拨单 T1 付 1000 USD/);
  // 没有标已合并的，仍是一行一行地比。
  const plain = await run({ transfer: [transferRow({ no: 'T1', main: 'M1' })], bank: [payment('P1', 400), payment('P2', 600)] });
  assert.deepEqual(outcomesOf(plain), { P1: ['pending', 'transfer-mismatch', ''], P2: ['pending', 'transfer-mismatch', ''] });
});

test('子账单碰巧等于另一张单的金额：不会单独算给那张单', async (t) => {
  const { run } = setup(t);
  // T1 收 500、T2 收 1000，主对账Id 相同；到账的是 T2 拆成的 500 + 500。
  const orders = [transferRow({ no: 'T1', main: 'M1', into: ['HKD', 500] }), transferRow({ no: 'T2', main: 'M1', into: ['HKD', 1000] })];
  const result = await run({ transfer: orders, bank: [payment('P1', 1000), payment('P2', 1000), receipt('R1', 500, MERGED), receipt('R2', 500, MERGED)] });
  const outcomes = outcomesOf(result);
  assert.deepEqual([outcomes.R1, outcomes.R2], [['changed', '', 'FX-HSBC'], ['changed', '', 'FX-HSBC']]);
  assert.deepEqual([missingOf(result), claimsOf(result).filter((item) => item.startsWith('R'))], [[['T1', 'row-absent', '500', 0]], ['R1>T2', 'R2>T2']]);
});

test('手续费按整笔加；有一行的手续费不能用，整笔就不能比；渠道、方向、币种不同的不是同一笔', async (t) => {
  const { run } = setup(t);
  const transfer = [transferRow({ no: 'T1', main: 'M1' })];
  const outs = async (...bank) => { const { P1, P2 } = outcomesOf(await run({ transfer, bank })); assert.deepEqual(P1, P2); return P1.slice(0, 2); };
  assert.deepEqual(await outs(payment('P1', 395, { ...MERGED, fee: 5 }), payment('P2', 600, MERGED)), ['changed', '']);
  assert.deepEqual(await outs(payment('P1', 400, MERGED), payment('P2', 600, { ...MERGED, fee: 5 })), ['pending', 'transfer-fee'], '只有发生额相等的不算对上');
  assert.deepEqual(await outs(payment('P1', 400, { ...MERGED, 'Extra Fee': 'N/A' }), payment('P2', 600, { ...MERGED, fee: 5 })), ['pending', 'transfer-fee']);
  assert.deepEqual(await outs(payment('P1', 395, { ...MERGED, 'Extra Fee': 'N/A' }), payment('P2', 600, { ...MERGED, fee: 5 })), ['pending', 'transfer-mismatch']);
  const { P1, P2 } = outcomesOf(await run({ transfer, bank: [payment('P1', 400, MERGED), payment('P2', 600, { ...MERGED, channel: 'SCB', region: 'GB' })] }));
  assert.deepEqual([P1.slice(0, 2), P2.slice(0, 2)], [['pending', 'transfer-mismatch'], ['pending', 'transfer-mismatch']]);
  // CNY 与 CNH 是同一币种。
  const mixed = outcomesOf(await run({ transfer: [transferRow({ no: 'T1', main: 'M1', out: ['CNY', 1000] })], bank: [payment('P1', 400, { ...MERGED, currency: 'CNY' }), payment('P2', 600, { ...MERGED, currency: 'CNH' })] }));
  assert.deepEqual([mixed.P1[0], mixed.P2[0]], ['changed', 'changed']);
});

test('同一笔里 FundType 不一致、有的设为不校验：收款不算缺，但各行都待确认', async (t) => {
  const { run } = setup(t);
  const transfer = [transferRow({ no: 'T1', main: 'M1' })];
  const types = await run({ transfer, bank: [payment('P1', 1000), receipt('R1', 7000, MERGED), receipt('R2', 800, { ...MERGED, type: 'Inbound' })] });
  assert.deepEqual([outcomesOf(types).R1, outcomesOf(types).R2.slice(0, 2), missingOf(types)], [['pending', 'merged-types', ''], ['pending', 'not-transfer-type'], []]);
  assert.match(types.rows.find((row) => row.biz_id === 'R1').basis, /R1 等 2 行（已合并） 的 FundType 不一致/);
  const skipped = await run({ transfer, config: { skipCheck: { enabled: true, types: ['Inbound'] }, customRules: [] },
    bank: [payment('P1', 1000), receipt('R1', 7000, { ...MERGED, channel: 'SCB', region: 'GB' }), receipt('R2', 800, { ...MERGED, type: 'Inbound', channel: 'SCB', region: 'GB' })] });
  assert.deepEqual([outcomesOf(skipped).R1.slice(0, 2), outcomesOf(skipped).R2], [['pending', 'bank-mismatch'], undefined]);
});

test('一笔的子账单分在本次与补导的两份对账单里：付款只算本次的，照样待确认、列出缺的收款；收款两份合着看，对不上的本次那一行待确认', async (t) => {
  const { run } = setup(t);
  const transfer = [transferRow({ no: 'T1', main: 'M1' })];
  const brief = (result) => [outcomesOf(result), missingOf(result).map(([no]) => no)];
  // 付款 600 在本次、400 只在补导：不能靠补导的那一行凑齐，也不能当作与我无关跳过去。
  assert.deepEqual(brief(await run({ transfer, bank: [payment('P1', 600, MERGED)], buyer: [payment('P2', 400, MERGED)] })), [{ P1: ['pending', 'transfer-mismatch', ''] }, ['T1']]);
  // 本次的自己就等于这张单，补导里又有同号的一行：与补导里没有它时一样。
  for (const buyer of [undefined, [payment('P3', 50, MERGED)]]) {
    assert.deepEqual(brief(await run({ transfer, bank: [payment('P1', 600, MERGED), payment('P2', 400, MERGED)], buyer })), [{ P1: ['changed', '', 'FX-HSBC'], P2: ['changed', '', 'FX-HSBC'] }, ['T1']]);
  }
  // 别人发起、我收款：7000 在本次、另一行只在补导。合计相等的对上；不等的，本次那一行要待确认，补导的不列。
  const theirs = [transferRow({ no: 'T5', main: 'M1', pay: 'UBS-LU', recv: 'HSBC-SG' })];
  const got = (biz, amount) => bankRow({ biz, type: 'FundTransfer-in', credit: amount, currency: 'HKD', recon: 'M1', ...MERGED });
  const resultOf = async (amount) => outcomesOf(await run({ transfer: theirs, bank: [got('R1', 7000)], buyer: [got('R2', amount)] }));
  assert.deepEqual((await resultOf(800)).R1, ['initiator', '', 'FX-UBS']);
  assert.deepEqual((await resultOf(700)).R1.slice(0, 2), ['pending', 'transfer-mismatch']);
});

test('人工填写按整笔抵缺口：填齐了抵一笔，只填一部分不抵，有一行认定不是的整笔都不算', async (t) => {
  const { run, adjust } = setup(t);
  const fill = (biz) => ({ biz, type: 'Fundtransfer-in&FX', fx: 'FX-HSBC' });
  // 三张单各缺 7800，主对账Id 相同；到账一笔 7700（少了 100，自动对不上），拆成三行。
  const nos = ['T1', 'T2', 'T3'];
  const first = await run({ transfer: nos.map((no) => transferRow({ no, main: 'M1' })), repair: nos.map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` })),
    bank: [...nos.map((no) => bankRow({ biz: `P-${no}`, debit: 1000, recon: `RO-${no}` })), ...[2000, 3000, 2700].map((amount, index) => receipt(`R${index}`, amount, MERGED))] });
  assert.deepEqual(Object.values(outcomesOf(first)).filter(([outcome]) => outcome === 'pending').length, 3);
  const filledOf = (result) => missingOf(result).map((row) => row[3]);
  assert.deepEqual(filledOf(first), [0, 0, 0]);
  assert.deepEqual(filledOf(await adjust(first, ['R0', 'R1'].map(fill))), [0, 0, 0], '只填了其中两行');
  const all = await adjust(first, ['R0', 'R1', 'R2'].map(fill));
  assert.deepEqual(filledOf(all).sort(), [0, 0, 1], '一笔到账只抵一笔');
  // 三行填的换汇渠道不同，说不准是哪一笔的，也不抵。
  assert.deepEqual(filledOf(await adjust(first, [fill('R0'), fill('R1'), { ...fill('R2'), fx: 'FX-SCB' }])), [0, 0, 0]);

  // 自动对上的一笔，人工认定其中一行不是：这笔收款重新算缺，说明里写的是那一行。
  const matched = await run({ transfer: [transferRow({ no: 'T9', main: 'M1' })], bank: [payment('P1', 1000), receipt('R1', 7000, MERGED), receipt('R2', 800, MERGED)] });
  assert.deepEqual(missingOf(matched), []);
  const denied = await adjust(matched, [{ biz: 'R2', type: 'Inbound&FX', fx: 'FX-HSBC' }]);
  assert.deepEqual(missingOf(denied), [['T9', 'rejected', '7800', 0]]);
  assert.match(denied.query('SELECT note FROM missing_buyers')[0].note, /原来算作这一笔的流水 R2，人工认定不是/);
  // 照原样再填一遍，与没动过一样；只重填其中一行也一样。
  for (const rows of [['R1', 'R2'], ['R1']]) assert.deepEqual(missingOf(await adjust(matched, rows.map(fill))), []);
  assert.deepEqual(claimsOf(await confirmRun(denied)), ['P1>T9', 'R1>T9']);
});

test('重复到账按已合并的整笔比：与加手续费前的合计相同的一行，填好了也不抵金额不同的缺口', async (t) => {
  const { run, adjust } = setup(t);
  // T1 收 100：到账 58 + 40，手续费合计 2，自动对上；Y 98 与它的发生额合计相同。T2 收 250，还没到。
  const first = await run({ transfer: [['T1', 100], ['T2', 250]].map(([no, amount]) => transferRow({ no, main: 'M1', into: ['HKD', amount] })), repair: ['T1', 'T2'].map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` })),
    bank: [...['T1', 'T2'].map((no) => bankRow({ biz: `P-${no}`, debit: 1000, recon: `RO-${no}` })), receipt('R1', 58, MERGED), receipt('R2', 40, { ...MERGED, fee: 2 }), receipt('Y', 98), receipt('Z', 97)] });
  const still = (filled) => [['T2', 'mismatch', '250', filled]];
  assert.deepEqual([outcomesOf(first).Y.slice(0, 2), missingOf(first)], [['pending', 'already-matched'], still(0)]);
  for (const [biz, filled] of [['Y', 0], ['Z', 1]]) assert.deepEqual(missingOf(await adjust(first, [fillIn('FX-HSBC')(biz)])), still(filled), biz);
});

test('一笔里有的行不由我处理，或设为不校验、不在待确认表里：重新算缺、填没填齐、带给第③步时连哪张单，都按整笔的合计比', async (t) => {
  const { run, adjust } = setup(t);
  // 收款在我分工里的另一个银行渠道，行都在待确认表里，才能由人工填。
  const mine = { channel: 'SCB', region: 'GB' };
  const T = (no, out, into) => transferRow({ no, main: 'M1', recv: 'SCB-GB', out: ['USD', out], into: ['HKD', into] });
  const [deny, fill] = [{ biz: 'F1', type: 'HX-in' }, { biz: 'R1', type: 'Fundtransfer-in&FX', fx: 'FX-HSBC' }];
  // 到账 F1 本来已经对上，人工认定不是；另有一笔已合并的 400 + 600。R2 是调拨入、设为不校验的 Inbound、在补导的对账单里，结论都一样。
  const config = { skipCheck: { enabled: true, types: ['Inbound'] }, customRules: [] };
  const [one, two] = [receipt('R1', 400, { ...MERGED, ...mine }), (more) => receipt('R2', 600, { ...MERGED, ...mine, ...more })];
  const worlds = { '都是调拨入': { bank: [one, two()] }, '有一行设为不校验': { bank: [one, two({ type: 'Inbound' })] }, '有一行在补导的对账单里': { bank: [one], buyer: [two()] } };
  for (const [name, { bank, buyer = [] }] of Object.entries(worlds)) {
    const first = (amount) => run({ config, transfer: [T('T1', 50, amount)], bank: [payment('P1', 50), receipt('F1', amount, mine), ...bank], buyer });
    const lost = [['T1', 'rejected', '400', 0]];
    assert.deepEqual(missingOf(await adjust(await first(400), [deny])), lost, `${name}：缺 400，整笔是 1000，不是它的收款`);
    assert.deepEqual(missingOf(await adjust(await first(1000), [deny])), [], `${name}：缺 1000，整笔正好是 1000`);
    // 只填了其中一行：没有填齐；而且整笔是 1000，抵不了 400。
    assert.deepEqual(missingOf(await adjust(await first(400), [deny, fill])), lost, `${name}：只填了一行`);
    // 缺的正好是 1000：没有填齐的当作没有动过，与上面没有填的一样，不算已经填好了一笔。
    assert.deepEqual(missingOf(await adjust(await first(1000), [deny, fill])), [], `${name}：缺 1000，只填了一行`);
    // 两张单 400、700 的收款都已经对上，R1 由人工填成换汇：整笔 1000 与哪张都不等，说不准是哪张的。
    const batch = await confirmRun(await adjust(await run({ config, transfer: [T('T1', 50, 400), T('T2', 90, 700)], bank: [payment('P1', 50), payment('P2', 90), receipt('F1', 400, mine), receipt('F2', 700, mine), ...bank], buyer }), [{ ...fill, fx: 'FX-SCB' }]));
    assert.deepEqual(batch.query("SELECT biz_id AS biz, link, note FROM match_flows WHERE biz_id IN ('F1', 'R1') ORDER BY biz_id"), [{ biz: 'F1', link: 'transfer:T1', note: '' }, { biz: 'R1', link: '', note: 'unsure' }], `${name}：连哪张单`);
  }
});

const SKIP_INBOUND = { skipCheck: { enabled: true, types: ['Inbound'] }, customRules: [] };
const AT_SCB = { channel: 'SCB', region: 'GB' };
const fillIn = (fx) => (biz) => ({ biz, type: 'Fundtransfer-in&FX', fx });

test('混用 FundType 的一笔对上别人发起的单：设为不校验的那一行排在哪里都一样，不再抵别的缺口；人工整笔换单的，每一行的归属与带给第③步的单都换', async (t) => {
  const { run, adjust } = setup(t);
  // TX 由别人发起、收 3000，正好是这一笔；TY 由我发起，付款到了、收款 624 没到。主对账Id 相同，看人工填的是谁的换汇渠道。
  const transfer = [transferRow({ no: 'TX', main: 'M1', pay: 'UBS-LU', recv: 'SCB-GB', out: ['USD', 385], into: ['HKD', 3000] }), transferRow({ no: 'TY', main: 'M1', recv: 'SCB-GB', out: ['USD', 80], into: ['HKD', 624] })];
  const at = { ...MERGED, ...AT_SCB };
  const rows = { A: receipt('A', 1200, { ...at, type: 'Inbound' }), B: receipt('B', 1500, at), C: receipt('C', 300, at) };
  for (const order of ['ABC', 'BAC', 'BCA']) {
    const first = await run({ config: SKIP_INBOUND, transfer, bank: [payment('PAY', 80), ...[...order].map((biz) => rows[biz])] });
    assert.deepEqual([outcomesOf(first).A, outcomesOf(first).B.slice(0, 2), missingOf(first)], [undefined, ['pending', 'merged-types'], [['TY', 'row-absent', '624', 0]]], order);
    const filled = async (fx) => {
      const adjusted = await adjust(first, ['A', 'B', 'C'].map(fillIn(fx)));
      const batch = await confirmRun(adjusted);
      return [missingOf(adjusted).map((row) => row[3]), claimsOf(batch).slice(0, 3), batch.query("SELECT link FROM match_flows WHERE biz_id IN ('A', 'B', 'C')").map((row) => row.link)];
    };
    assert.deepEqual(await filled('FX-UBS'), [[0], ['A>TX', 'B>TX', 'C>TX'], []], `${order}：还是 TX 的收款，TY 照样缺`);
    assert.deepEqual(await filled('FX-HSBC'), [[1], ['A>TY', 'B>TY', 'C>TY'], ['transfer:TY', 'transfer:TY', 'transfer:TY']], `${order}：换到 TY`);
  }
});

test('混用 FundType 的一笔对上几张单里的两张：人工填好以后，设为不校验的那一行与其他行带着同样的两张单', async (t) => {
  const { run, adjust } = setup(t);
  // T1、T2 都收 3000，分不出这一笔是哪张的，两张都登记；T3 只是主对账Id 相同，金额不同。
  const transfer = [['T1', 385, 3000], ['T2', 400, 3000], ['T3', 80, 624]].map(([no, out, into]) => transferRow({ no, main: 'M1', recv: 'SCB-GB', out: ['USD', out], into: ['HKD', into] }));
  const at = { ...MERGED, ...AT_SCB };
  const first = await run({ config: SKIP_INBOUND, transfer, bank: [receipt('A', 1200, { ...at, type: 'Inbound' }), receipt('B', 1800, at)] });
  assert.deepEqual(claimsOf(first), ['B>T1', 'B>T2']);
  const batch = await confirmRun(await adjust(first, ['A', 'B'].map(fillIn('FX-HSBC'))));
  assert.deepEqual(claimsOf(batch), ['A>T1', 'A>T2', 'B>T1', 'B>T2']);
  const links = batch.query('SELECT biz_id AS biz, link, note FROM match_flows ORDER BY biz_id');
  assert.deepEqual([links.map((row) => row.note), links[0].link === links[1].link, batch.query('SELECT order_no AS no FROM match_links ORDER BY n').map((row) => row.no)], [['', ''], true, ['T1', 'T2']]);
  // 人工没有动设为不校验的那一行：它的归属不登记（spec I22）。
  assert.deepEqual(claimsOf(await confirmRun(await adjust(first, [fillIn('FX-HSBC')('B')]))), ['B>T1', 'B>T2']);
});

test('原来就填好、人工定为保持原值，收款从一张单换到另一张：归属、带给第③步的单都换过去，与人工填成同样的值一样；待确认的归属仍不登记', async (t) => {
  const { run, adjust } = setup(t);
  // TX 别人发起，收款用 Reference G1 认；TY 由我发起，主对账Id 也是 G1、付款到了、收款没到。两张都收 3000。A 原来就填着 TY 的换汇渠道。
  const orders = (paid) => [transferRow({ no: 'TX', pay: 'UBS-LU', recv: 'SCB-GB', out: paid, into: ['HKD', 3000] }), transferRow({ no: 'TY', main: 'G1', recv: 'SCB-GB', out: ['USD', 384], into: ['HKD', 3000] })];
  const repair = [repairRow({ no: 'TX', side: 'in', ref: 'G1', amount: 3000 })];
  const got = (biz, amount, more = {}) => receipt(biz, amount, { recon: 'G1', ...AT_SCB, ...more });
  const pay = (more = {}) => payment('PAY', 384, { recon: 'G1', ...more });
  const [FILLED, keep, fill] = [{ type: 'Fundtransfer-in&FX', fx: 'FX-HSBC' }, (biz) => ({ action: '保持原值', biz }), fillIn('FX-HSBC')];
  const settle = async (tables, human, outcome) => {
    const first = await run({ transfer: orders(['USD', 385]), repair, ...tables });
    assert.deepEqual([outcomesOf(first).A?.slice(0, 2), missingOf(first)], [outcome, [['TY', 'row-absent', '3000', 0]]]);
    const adjusted = await adjust(first, human);
    const batch = await confirmRun(adjusted);
    return { batch, answer: [missingOf(adjusted)[0][3], claimsOf(batch).filter((text) => text[0] !== 'P'), batch.query("SELECT biz_id || '>' || link AS k FROM match_flows WHERE biz_id <> 'PAY' ORDER BY k").map(({ k }) => k)] };
  };
  // 待确认的：下个批次还可以归别的单，归属不登记。
  const byHand = await settle({ bank: [pay(), got('A', 3000)] }, [fill('A')], ['initiator', '']);
  assert.deepEqual(byHand.answer, [1, ['A>TY'], ['A>transfer:TY']]);
  assert.deepEqual((await settle({ bank: [pay(), got('A', 3000, FILLED)] }, [keep('A')], ['pending', 'fx-channel-differs'])).answer, [1, [], ['A>transfer:TY']]);
  // 自动结论不是待确认的（TX 两边同币种，要改成普通调拨）：归属也登记到 TY。
  const plain = { transfer: orders(['HKD', 3000]) };
  assert.deepEqual((await settle({ ...plain, bank: [pay(), got('A', 3000, FILLED)] }, [keep('A')], ['changed', ''])).answer, [1, ['A>TY'], ['A>transfer:TY']]);
  assert.deepEqual((await settle({ ...plain, bank: [pay(), got('A', 3000)] }, [fill('A')])).answer, [1, ['A>TY'], ['A>transfer:TY']], '本来就是普通调拨，运行时没有结论');
  // 合并账单一行人工填好、一行保持原值：两行带着同一张单。
  const parts = [got('A', 1800, { ...MERGED, ...FILLED }), got('B', 1200, { ...MERGED, type: 'Inbound' })];
  assert.deepEqual((await settle({ config: SKIP_INBOUND, bank: [pay(), ...parts] }, [keep('A'), fill('B')], ['pending', 'merged-types'])).answer, [1, ['B>TY'], ['A>transfer:TY', 'B>transfer:TY']]);
  // 第一次人工填好并确认，对账单按结果更新后带着那个批次再跑：只能保持原值，单还是 TY。
  const again = { bank: [pay({ type: 'Fundtransfer-out&FX', fx: 'FX-HSBC' }), got('A', 3000, FILLED)], batches: [{ batchPath: byHand.batch.resultPath, batchNo: '2026-12v1' }] };
  assert.deepEqual((await settle(again, [keep('A')], ['pending', 'prior-batch'])).answer, [1, [], ['A>transfer:TY']]);
});

test('合并账单的判定依据按整笔写：主对账Id 对上几笔、可能重复、以前归过别的单的是哪一行', async (t) => {
  const { run } = setup(t);
  const TX = transferRow({ no: 'TX', main: 'M1', recv: 'SCB-GB', out: ['USD', 385], into: ['HKD', 3000] });
  const at = (biz, amount, more = {}) => receipt(biz, amount, { ...AT_SCB, ...more });
  const bill = (parts) => Object.entries(parts).map(([biz, amount]) => at(biz, amount, MERGED));
  const basisOf = async (tables, names) => { const { query } = await run({ transfer: [TX], repair: [], ...tables }); return names.map((biz) => query('SELECT basis FROM results WHERE biz_id = ?', biz)[0].basis); };
  const alike = await basisOf({ bank: [payment('PAY', 385), ...bill({ A: 1200, B: 1800 }), at('C', 3000)] }, ['A', 'B', 'C']);
  for (const text of alike) assert.match(text, /^调拨单 TX 的主对账Id M1 对上 2 笔方向、币种、金额都相同的流水（A 等 2 行（已合并）合计 3000、C），分不出是哪一笔。/);
  assert.match((await basisOf({ bank: [payment('PAY', 385), at('A', 3000), at('C', 3000)] }, ['A']))[0], /对上 2 行方向、币种、金额都相同的流水，分不出是哪一行。/, '都是单独一行的照旧');
  const repeated = await basisOf({ repair: [repairRow({ no: 'TX', side: 'in', ref: 'R1', amount: 3000 })], bank: [payment('PAY', 385), at('P', 3000, { recon: 'R1' }), ...bill({ A: 1200, B: 1800 })] }, ['A', 'B']);
  for (const text of repeated) assert.equal(text, '调拨单 TX 的收款 3000 HKD 已经对上流水 P，这一笔（流水 2 行（已合并）合计 3000）多出来，请核对是否重复');
  // 只有 A 在以前的批次里归过 TOLD：两行都点名是 A。
  const old = await confirmRun(await run({ transfer: [transferRow({ no: 'TOLD', main: 'G0', recv: 'SCB-GB', out: ['USD', 150], into: ['HKD', 1200] })], repair: [], bank: [payment('P0', 150, { recon: 'G0' }), at('A', 1200, { recon: 'G0' })] }));
  const moved = await basisOf({ batches: [{ batchPath: old.resultPath, batchNo: '2026-12v1' }], bank: [payment('PAY', 385), ...bill({ A: 1200, B: 1700 })] }, ['A', 'B']);
  for (const text of moved) assert.match(text, /。流水 A 在批次 2026-12v1 里归了调拨单 TOLD。/);
});

test('各行都设为不校验的一笔：没有动过时不算那笔收款，人工只动其中几行、或填的换汇渠道不同，也当作没有动过，缺的照样列出', async (t) => {
  const { run, adjust } = setup(t);
  // Z1、Z2 是另一笔合并账单，还在待确认里，与 S1–S3 无关。
  const bank = (type) => [payment('PAY', 90), receipt('GOT', 702, AT_SCB), ...[200, 302, 200].map((amount, index) => receipt(`S${index + 1}`, amount, { ...MERGED, ...AT_SCB, type })),
    ...[30, 40].map((amount, index) => receipt(`Z${index + 1}`, amount, { ...MERGED, ...AT_SCB, recon: 'M9' }))];
  const transfer = [transferRow({ no: 'T1', main: 'M1', recv: 'SCB-GB', out: ['USD', 90], into: ['HKD', 702] }), transferRow({ no: 'T9', main: 'M9', pay: 'UBS-LU', recv: 'SCB-GB', out: ['USD', 13], into: ['HKD', 100] })];
  const fill = fillIn('FX-HSBC');
  const plain = (biz) => ({ biz, type: 'FundTransfer-in' });
  const deny = { biz: 'GOT', type: 'HX-in' };
  const first = await run({ config: SKIP_INBOUND, transfer, bank: bank('Inbound') });
  assert.deepEqual([missingOf(first), claimsOf(first)], [[], ['GOT>T1', 'PAY>T1']]);
  const lost = [['T1', 'rejected', '702', 0]];
  const all = ['S1', 'S2', 'S3'];
  for (const [name, rows, expected] of [['都没有动', [], lost], ['只填一行', [fill('S1')], lost], ['只填两行', [fill('S1'), fill('S2')], lost], ['一行保持原值', [{ action: '保持原值', biz: 'S1' }], lost], ['一行改成普通调拨入', [plain('S1')], lost],
    ['三行填的换汇渠道不同', [fill('S1'), fill('S2'), fillIn('FX-SCB')('S3')], lost], ['两行填好、一行普通调拨入', [fill('S1'), fill('S2'), plain('S3')], lost],
    ['三行都填好', all.map(fill), []], ['三行都改成普通调拨入', all.map(plain), []]]) {
    assert.deepEqual(missingOf(await adjust(first, [deny, ...rows])), expected, name);
  }
  // 其中有行在待确认里的：没有动过时就可能是它，只填一部分也一样。
  const waiting = await run({ transfer, bank: bank('FundTransfer-in') });
  assert.deepEqual(outcomesOf(waiting).S1.slice(0, 2), ['pending', 'main-id-multiple']);
  for (const rows of [[], [fill('S1')], [fill('S1'), fill('S2')]]) assert.deepEqual(missingOf(await adjust(waiting, [deny, ...rows])), [], `在待确认里，填 ${rows.length} 行`);
  // 两张单合用一个 Reference，到账一笔合并的 7000 + 800 与单独一行 5460：否掉单独那一行，合并的那一笔不论动没动过、动了几行，照样是 T1 的。
  const shared = await run({ transfer: [transferRow({ no: 'T1' }), transferRow({ no: 'T2', out: ['USD', 700], into: ['HKD', 5460] })],
    repair: [['T1', 1000, 7800], ['T2', 700, 5460]].flatMap(([no, out, into]) => [repairRow({ no, side: 'out', ref: `O-${no}`, amount: out }), repairRow({ no, side: 'in', ref: 'G', amount: into })]),
    bank: [payment('P1', 1000, { recon: 'O-T1' }), payment('P2', 700, { recon: 'O-T2' }), receipt('R1', 7000, { ...MERGED, recon: 'G' }), receipt('R2', 800, { ...MERGED, recon: 'G' }), receipt('F', 5460, { recon: 'G' })] });
  assert.deepEqual([Object.values(outcomesOf(shared)).map(([outcome]) => outcome), missingOf(shared)], [Array(5).fill('changed'), []]);
  for (const rows of [[], [fill('R1')], [fill('R1'), fill('R2')], [{ action: '保持原值', biz: 'R1' }]]) {
    assert.deepEqual(missingOf(await adjust(shared, [{ biz: 'F', type: 'HX-in' }, ...rows])), [['T2', 'rejected', '5460', 0]], `合用一个 Reference，动 ${rows.length} 行`);
  }
});

// —— 随机数据：一行拆成几行已合并的，结论不变（没有拆的那一份另与独立对照实现比过，见 position-fund-equivalence.test.js） ——

const SEEDS = Number(process.env.POSITION_FUND_SEEDS || 20);
const START = Number(process.env.POSITION_FUND_SEED_START || 1);
function writeBatch(dir, claims, batchNo) {
  const batchPath = path.join(dir, `batch-${fs.readdirSync(dir).length}.sqlite`);
  const db = createFile(batchPath);
  db.exec(DDL.RESULTS);
  writeMeta(db, { format: FORMAT, kind: 'batch', batchNo });
  const insert = db.prepare('INSERT OR IGNORE INTO claims (biz_id, order_no, dir) VALUES (?, ?, 1)');
  for (const item of claims) insert.run(item.bizId, item.orderNo);
  db.close();
  return { batchPath, batchNo };
}

test(`随机数据 ${SEEDS} 组：一行拆成几行已合并的，去向、归属、缺的收款与人工填好之后的都不变`, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-fund-merged-random-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let compared = 0;
  let matchedBills = 0;
  for (const [make, seed] of Array.from({ length: SEEDS }, (_value, index) => START + index).flatMap((value) => [randomTables, denseTables, pooledTables, paidTables].map((kind) => [kind, value]))) {
    const whole = make(seed);
    const { tables: parts, partsOf } = splitIntoBills(whole, seed);
    const label = `${make.name} 种子 ${seed}`;
    const run = async ({ prior, ...tables }) => runTables(dir, { ...tables, skipMissingBuyers: true, batches: prior.map((claims, index) => writeBatch(dir, claims, `2026-11v${prior.length - index}`)) });
    const [before, after] = [await run(whole), await run(parts)];
    const idsOf = (bizId) => partsOf.get(bizId) || [bizId];
    const originOf = new Map([...partsOf].flatMap(([bizId, ids]) => ids.map((id) => [id, bizId])));
    const origin = (bizId) => originOf.get(bizId) || bizId;
    const brief = (row) => (row ? [row.scope, row.outcome, row.reason, row.new_type, row.new_fx] : null);
    const compare = (left, right, step) => {
      const rowsOf = ({ query }) => new Map(query('SELECT biz_id, scope, outcome, reason, new_type, new_fx FROM final_rows').map((row) => [row.biz_id, brief(row)]));
      const [was, now] = [rowsOf(left), rowsOf(right)];
      for (const [bizId, row] of was) for (const id of idsOf(bizId)) { assert.deepEqual(now.get(id), row, `${label} ${step} ${id}`); compared += 1; }
      for (const id of now.keys()) assert.ok(was.has(origin(id)), `${label} ${step} ${id}：多出来的行`);
      assert.deepEqual(missingOf(right), missingOf(left), `${label} ${step}：缺的收款`);
      const spread = claimsOf(left).flatMap((item) => { const [bizId, orderNo] = item.split('>'); return idsOf(bizId).map((id) => `${id}>${orderNo}`); });
      assert.deepEqual(claimsOf(right), spread.sort(), `${label} ${step}：归属`);
    };
    compare(before, after, '运行');
    matchedBills += claimsOf(after).filter((item) => originOf.has(item.split('>')[0])).length;
    // 人工调整：同一笔的各行填一样的值。
    const { chance, pick } = randomizer(seed);
    const rows = before.rows.filter((row) => chance(row.outcome === 'pending' ? 0.7 : 0.25)).map((row) => {
      if (!(/&fx|^fx-/i.test(row.old_type) && !row.old_fx) && chance(0.15)) return { action: '保持原值', biz: row.biz_id, type: row.old_type, fx: row.old_fx };
      const type = chance(0.75) ? 'Fundtransfer-in&FX' : pick(['Fundtransfer-out&FX', 'Inbound&FX', 'HX-in', 'FundTransfer-in'].filter((item) => item.toLowerCase() !== row.old_type.toLowerCase()));
      return { biz: row.biz_id, type, fx: /&FX$/.test(type) ? pick(['FX-A', 'FX-B'].filter((fx) => fx !== row.old_fx)) : null };
    });
    if (!rows.length) continue;
    const adjust = async (result, list) => { const outcome = await adjustRun(result, await writeAdjustments(path.join(result.dir, 'adjust.xlsx'), list)); assert.equal(outcome.outcome.status, 'success', `${label}：${JSON.stringify(outcome.outcome.errors)}`); return outcome; };
    const [left, right] = [await adjust(before, rows), await adjust(after, rows.flatMap((row) => idsOf(row.biz).map((id) => ({ ...row, biz: id }))))];
    compare(left, right, '调整');
    compare(await confirmRun(left), await confirmRun(right), '确认');
  }
  assert.ok(compared > SEEDS * 40 && matchedBills > SEEDS * 10, `比过 ${compared} 行，拆开后对上调拨单的 ${matchedBills} 行`);
});
