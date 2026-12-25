'use strict';

// 平盘资金性质校验·随机数据与独立对照实现逐行比对（tests/helpers/position-fund-reference.js，只照 spec §4 写，不引用规则文件）；
// 另有几条不靠对照实现的核对（tests/helpers/position-fund-properties.js）：两边照同一份 spec 写，可能错在同一处。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runTables, writeAdjustments, adjustRun } = require('../../helpers/position-fund-files');
const { randomTables, randomizer } = require('../../helpers/position-fund-random');
const { referenceRun } = require('../../helpers/position-fund-reference');
const { checkProperties } = require('../../helpers/position-fund-properties');
const { createFile, writeMeta } = require('../../../src/backend/position-recon/files');
const { FORMAT, DDL } = require('../../../src/backend/position-recon/fund-nature/files');

const SEEDS = Number(process.env.POSITION_FUND_SEEDS || 40);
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
const cents = (amount) => Math.round(Number(amount) * 100);

test(`随机数据 ${SEEDS} 组：每行的去向、建议值、归属、缺买入方清单与填好的都和对照实现一致`, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-fund-random-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = new Map();
  const note = (name) => seen.set(name, (seen.get(name) || 0) + 1);
  for (let seed = START; seed < START + SEEDS; seed += 1) {
    const tables = randomTables(seed);
    const { prior, ...payload } = tables;
    const batches = prior.map((claims, index) => writeBatch(dir, claims, `2026-11v${prior.length - index}`));
    const run = await runTables(dir, { ...payload, skipMissingBuyers: true, batches });
    const { outcome, rows, query } = run;
    const expected = referenceRun(tables);
    const { unsure } = expected;
    if (unsure.orders.size) note('unsure');
    const actual = new Map(rows.map((row) => [row.biz_id, row]));
    assert.equal(actual.size, rows.length, `种子 ${seed}：同一笔流水不能列两次`);
    const counts = { verified: 0, changed: 0, initiator: 0, pending: 0, missed: 0, none: 0, kept: 0 };
    let against = 0;
    for (const [bizId, want] of expected.flows) {
      const got = actual.get(bizId);
      actual.delete(bizId);
      if (unsure.flow(bizId)) continue;
      if (want.scope === 0) counts[want.outcome] += 1;
      if (want.scope === 0 && want.outcome === 'verified' && want.against) against += 1;
      if (want.scope === 0 && ['verified', 'none'].includes(want.outcome)) { assert.equal(got, undefined, `种子 ${seed} ${bizId}：应为 ${want.outcome}，得到 ${JSON.stringify(got)}`); continue; }
      const brief = got && [got.scope, got.outcome, got.new_type, got.new_fx];
      const wanted = [want.scope, want.outcome, ...(want.outcome === 'verified' ? [got && got.new_type, got && got.new_fx] : [want.newType, want.newFx])];
      assert.deepEqual(brief, wanted, `种子 ${seed} ${bizId}：${JSON.stringify(want)} ≠ ${JSON.stringify(got)}`);
      assert.ok(want.reasons.length ? want.reasons.includes(got.reason) : got.reason === '', `种子 ${seed} ${bizId}：原因应为 ${want.reasons}，得到 ${got.reason}`);
      assert.equal(got.basis.includes('组的结论相反，以这里为准'), want.against, `种子 ${seed} ${bizId}：自定义规则相反的要标出 ${got.basis}`);
      note(want.reasons.length ? got.reason : `${want.outcome}${want.scope}`);
    }
    for (const bizId of actual.keys()) assert.ok(unsure.flow(bizId), `种子 ${seed} ${bizId}：结果里多出来的行`);
    if (!unsure.orders.size) assert.deepEqual([outcome.stats.counts, outcome.stats.ruleConflicts.count], [counts, against], `种子 ${seed}：行数`);
    const missing = query('SELECT * FROM missing_buyers ORDER BY order_no, id');
    const sure = (orderNo) => !unsure.orders.has(orderNo);
    const listed = missing.filter((row) => sure(row.order_no)).map((row) => [row.order_no, row.status, cents(row.amount), row.refs]);
    assert.deepEqual(listed, expected.missing.filter(([orderNo]) => sure(orderNo)), `种子 ${seed}：缺买入方流水`);
    for (const [, status] of listed) note(status);
    const claims = query("SELECT biz_id || '|' || order_no || '|' || CASE dir WHEN 1 THEN 'C' ELSE 'D' END AS k FROM claims").map((row) => row.k).sort();
    assert.deepEqual(claims, expected.claims.sort(), `种子 ${seed}：归属`);
    checkProperties(tables, { rows, claims, missing }, (message) => assert.fail(`种子 ${seed}：${message}`), note);

    // 随便挑几行收款，人工改成换汇或定为保持原值，再看缺的哪几笔算填好。
    const { chance, pick } = randomizer(seed);
    const incoming = rows.filter((row) => row.outcome === 'pending' && !unsure.flow(row.biz_id) && chance(0.7));
    const adjusted = incoming.map((row) => (/&fx/i.test(row.old_type) && row.old_fx && chance(0.5) ? { action: '保持原值', biz: row.biz_id, type: row.old_type, fx: row.old_fx }
      : { biz: row.biz_id, type: 'Fundtransfer-in&FX', fx: pick(['FX-A', 'FX-B'].filter((fx) => fx !== row.old_fx)) }));
    if (!adjusted.length || !missing.length) continue;
    const after = await adjustRun(run, await writeAdjustments(path.join(run.dir, 'adjust.xlsx'), adjusted));
    assert.equal(after.outcome.status, 'success', `种子 ${seed}：${JSON.stringify(after.outcome.errors)}`);
    const want = expected.filled(adjusted.map((item) => ({ bizId: item.biz, fundType: item.type, fxChannel: item.fx })));
    const filled = after.query('SELECT order_no, filled FROM missing_buyers ORDER BY order_no, id').filter((row) => sure(row.order_no));
    const wanted = expected.missing.map(([orderNo], index) => [orderNo, want[index]]).filter(([orderNo]) => sure(orderNo));
    filled.forEach((row, index) => {
      if (wanted[index][1] === null) return;
      assert.deepEqual([row.order_no, Boolean(row.filled)], wanted[index], `种子 ${seed}：第 ${index + 1} 笔缺的算不算填好`);
      note(row.filled ? 'filled' : 'still-open');
    });
  }
  if (process.env.POSITION_FUND_SHOW) console.log(JSON.stringify(Object.fromEntries([...seen].sort((left, right) => right[1] - left[1]))));
  // 造的数据要真的走到各种情形，不然比了也白比；说不准、没有比的不能多。
  if (SEEDS >= 40 && START === 1) {
    const { REASON_LABELS } = require('../../../src/backend/position-recon/fund-nature/decide');
    assert.deepEqual([...Object.keys(REASON_LABELS), 'changed0', 'changed1', 'initiator0', 'missed0', 'verified1', 'channel-absent', 'row-absent', 'mismatch', 'skipped', 'filled', 'still-open'].filter((name) => !seen.has(name)), [], '没有走到的情形');
  }
  assert.ok((seen.get('unsure') || 0) <= SEEDS / 4, `分法说不准的有 ${seen.get('unsure')} 组，太多了`);
});
