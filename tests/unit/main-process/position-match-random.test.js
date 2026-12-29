'use strict';

// 平盘对账数据匹配·随机数据核对（🔴 资金口径）：运行结果与独立写的期望逐条比；回导随机的调整，与照 spec §4.12 直接算出来的比；
// 确认以后带着这个批次再跑一遍，配上的都还在一起、写同一个主对账ID，取消过的不再配成一对；连续几个批次，配给过谁的不改给别人。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { P, F, order, flow, runMatching, adjustMatching, confirmMatching, matchedRows, orderGaps, flowGaps } = require('../../helpers/position-match-files');
const { randomRun, inputOf, expectedOf, compareRun, randomAdjustments, expectedAfter, compareAdjusted, randomSequence } = require('../../helpers/position-match-runs');
const { randomizer } = require('../../helpers/position-match-random');
const { crowdedRun } = require('../../helpers/position-match-crowd');
const { NOTE_KINDS, checkNotes } = require('../../helpers/position-match-notes');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-match-random-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const keysOf = (run) => matchedRows(run).map((row) => `${row.order} ${row.side} ${row.flow} ${row.id} ${row.hit}`);

test('随机数据：配对、主对账ID、不平与期望逐条相同，行序打乱、分批再小也一样；不平说明里点到的事都是真的', () => {
  let pairs = 0;
  const kinds = new Set();
  for (let seed = 1; seed <= 24; seed += 1) {
    const world = randomRun(seed);
    const expected = expectedOf(world);
    for (const [shuffle, limits] of [[undefined, undefined], [randomizer(seed + 7).shuffle, { batchRows: 1 }]]) {
      const result = runMatching(dir, { ...inputOf(world, shuffle), limits });
      assert.equal(compareRun(expected, result), '', `种子 ${seed}`);
      assert.deepEqual(checkNotes(result, kinds), [], `种子 ${seed}`);
      fs.rmSync(result.dir, { recursive: true, force: true });
    }
    pairs += expected.pairs.length;
  }
  assert.ok(pairs > 100, `配上 ${pairs} 条`);
  assert.deepEqual(NOTE_KINDS.filter((kind) => !kinds.has(kind)), ['待确认的：网关单的', '另一边币种不同', '另一边是几张的合计', '共用流水：另一边币种不同', '网关单没有金额', '网关单没有金额：其中一笔只差手续费', '与网关单差多少：有手续费', '币种金额相同：还有别的', '待确认的：还有别的'], '其余的说法都要核对到；这几种由下一条和 position-match-notes 核');
});

test('几张网关单、几行流水、几张平盘单挤在一起的随机数据：多数配不上，不平说明里点到的事都是真的', () => {
  const kinds = new Set();
  let notes = 0;
  for (let seed = 1; seed <= 40; seed += 1) {
    const result = runMatching(dir, crowdedRun(seed));
    assert.deepEqual(checkNotes(result, kinds), [], `种子 ${seed}`);
    notes += orderGaps(result).length + flowGaps(result).length;
    fs.rmSync(result.dir, { recursive: true, force: true });
  }
  assert.ok(notes > 2500, `说明 ${notes} 条`);
  assert.deepEqual(NOTE_KINDS.filter((kind) => !kinds.has(kind)), ['平盘单配给了别的', '候选的几张平盘单', '币种金额相同：还有别的', '待确认的：还有别的'], '其余的说法都要核对到；前两种由上一条核，后两种由 position-match-notes 核');
});

test('随机调整：每行的去向、缺的一边、合计差额与独立算的相同；确认后带着批次重跑，配上的不变', async () => {
  const seen = { 归组: 0, 合计不等: 0, 取消过: 0, 沿用: 0 };
  for (let seed = 101; seed <= 120; seed += 1) {
    const world = randomRun(seed);
    const auto = runMatching(dir, inputOf(world));
    const rows = randomAdjustments(seed, auto);
    const expected = expectedAfter(auto, rows);
    const adjusted = await adjustMatching(auto, rows);
    assert.equal(adjusted.outcome.status, 'success', `种子 ${seed}：${JSON.stringify(adjusted.outcome.errors)}`);
    assert.equal(compareAdjusted(expected, adjusted), '', `种子 ${seed}`);
    for (const [base, batchNo] of [[auto, '2026-12v1'], [adjusted, '2026-12v2']]) {
      const again = runMatching(dir, { ...inputOf(world, randomizer(seed + 9).shuffle), batches: [confirmMatching(base, batchNo)] });
      const [before, after] = [keysOf(base), new Set(keysOf(again))];
      assert.deepEqual(before.filter((key) => !after.has(key)), [], `种子 ${seed}：带着批次 ${batchNo} 重跑，少了这些`);
      if (base === adjusted) assert.deepEqual(matchedRows(again).filter((pair) => expected.cancelled.includes(`${pair.order} ${pair.flow}`)), [], `种子 ${seed}：取消过的又配上了`);
      seen.沿用 += before.length;
    }
    seen.归组 += expected.groups.length; seen.合计不等 += expected.diff.length; seen.取消过 += expected.cancelled.length;
    fs.rmSync(auto.dir, { recursive: true, force: true });
  }
  assert.ok(Object.values(seen).every((count) => count >= 15), JSON.stringify(seen));
});

test('取消记录连着几次调整：几张平盘单多半写着同一个主对账ID，只动别的行，取消过的不解除；没有再归到一起的，以后都不自动配上', async () => {
  const seen = { 取消过: 0, 碰巧同组: 0, 又归到一起: 0 };
  for (let seed = 1; seed <= 60; seed += 1) {
    const { chance, int, pick } = randomizer(seed * 97 + 3);
    const make = (type) => Array.from({ length: 3 }, (_item, at) => ({ biz: `${type}${at}`, no: chance(0.9) ? 'N' : `N${at}`, amount: 100, day: pick(['12-10', '12-11', '12-12']), first: int(2) }));
    const [orders, flows, batches] = [make('P'), make('F'), []];
    let refused = [];
    for (let round = 0; round < 4; round += 1) {
      const where = `种子 ${seed} 第 ${round + 1} 次`;
      if (round && chance(0.5)) { const item = pick([...orders, ...flows]); item.amount = item.amount === 100 ? 110 : 100; }
      const [mine, theirs] = [orders, flows].map((list) => list.filter(({ first }) => first <= round));
      let result = runMatching(dir, { channels: [{ channel: 'FX-A', method: '换汇下发类-逐笔核对' }], batches: [...batches], orders: mine.map(({ biz, no, amount, day }) => order({ biz, no, sell: ['USD', amount], settle: day })), flows: theirs.map(({ biz, amount, day }) => flow({ biz, sell: ['USD', amount], bill: day })) });
      const pairs = matchedRows(result);
      assert.deepEqual(pairs.filter(({ order: one, flow: other, source }) => source === 'date' && refused.includes(`${one} ${other}`)), [], `${where}：取消过的又自动配上了`);
      if (pairs.length && chance(0.8)) {
        // 多半整对取消；有时只动一行，或改成别的组的值，或把取消过的一对又归到一起。
        const back = refused.map((text) => text.split(' ')).filter(([one, other]) => mine.some(({ biz }) => biz === one) && theirs.some(({ biz }) => biz === other));
        const isBack = back.length > 0 && chance(0.25);
        const [one, other] = pick(isBack ? back : pairs.map(({ order: biz, flow: row }) => [biz, row]));
        const value = isBack || chance(0.3) ? pick([...pairs.map(({ id }) => id), 'X']) : '';
        const rows = pick([[P(one, value), F(other, value)], [P(one, value), F(other, value)], [F(other, value)], [P(one, value)]]);
        const next = await adjustMatching(result, rows);
        if (next.outcome.status === 'success') {
          const expected = expectedAfter(result, rows);
          assert.equal(compareAdjusted(expected, next), '', where);
          const together = new Set(next.query("SELECT o.biz_id || ' ' || f.biz_id AS text FROM orders o JOIN flows f ON f.final_id = o.final_id AND f.ch = o.ch WHERE o.final_id <> ''").map(({ text }) => text));
          seen.碰巧同组 += expected.cancelled.filter((text) => together.has(text)).length; seen.又归到一起 += refused.filter((text) => !expected.cancelled.includes(text)).length;
          refused = expected.cancelled; seen.取消过 += refused.length; result = next;
        }
      }
      batches.unshift(confirmMatching(result, `2026-12v${round + 1}`));
    }
    for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
  assert.ok(Object.values(seen).every((count) => count >= 10), JSON.stringify(seen));
});

test('连续几个批次，有的行临时不在或不能自动配、收款晚到：第一次配给哪张平盘单，以后都不改给别的；说明里写「这次不在」的真的不在', () => {
  const seen = { 沿用: 0, 配过而不能沿用: 0, 收款晚到: 0, 写了不在: 0 };
  for (let seed = 1; seed <= 30; seed += 1) {
    const [flowOwners, ticketOwners, batches] = [new Map(), new Map(), []];
    for (const [index, input] of randomSequence(seed).entries()) {
      const where = `种子 ${seed} 第 ${index + 1} 次`;
      const run = runMatching(dir, { ...input, batches: [...batches] });
      assert.deepEqual(checkNotes(run), [], where);
      const present = new Set([...input.orders.map(({ no }) => `平盘单 ${no}`), ...input.flows.filter(({ pending }) => !pending).map(({ biz }) => `银行流水 ${biz}`)]);
      const notes = [...orderGaps(run), ...flowGaps(run)].map(({ note }) => note);
      const absent = notes.flatMap((note) => [...note.matchAll(/(平盘单|银行流水) ([^，；。]*?) 这次不在/g)].flatMap(([, type, names]) => names.split('、').map((name) => `${type} ${name}`)));
      assert.deepEqual(absent.filter((name) => present.has(name)), [], `${where}：写了「这次不在」，其实在`);
      const pairs = matchedRows(run);
      for (const [flow, list] of Map.groupBy(pairs, (pair) => pair.flow)) {
        const orders = list.map(({ order }) => order);
        if (!flowOwners.has(flow)) flowOwners.set(flow, orders);
        assert.ok(orders.every((order) => flowOwners.get(flow).includes(order)), `${where}：流水 ${flow} 以前配给 ${flowOwners.get(flow)}，这次配给 ${orders}`);
      }
      for (const { order, identity } of pairs) {
        if (!ticketOwners.has(identity)) ticketOwners.set(identity, order);
        assert.equal(order, ticketOwners.get(identity), `${where}：${identity} 的两边、几次都该是同一张平盘单`);
      }
      seen.沿用 += pairs.filter(({ source }) => source === 'prior').length;
      seen.配过而不能沿用 += notes.filter((note) => /里已经配给/.test(note)).length;
      seen.收款晚到 += pairs.filter(({ flow }) => /^(G|B-in)/.test(flow)).length;
      seen.写了不在 += absent.length;
      batches.unshift(confirmMatching(run, `2026-12v${index + 1}`));
    }
  }
  assert.ok(Object.values(seen).every((count) => count >= 20), JSON.stringify(seen));
});
