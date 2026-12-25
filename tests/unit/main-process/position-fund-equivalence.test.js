'use strict';

// 平盘资金性质校验·随机数据与独立对照实现逐行比对（tests/helpers/position-fund-reference.js，只照 spec §4 写，不引用规则文件）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runTables } = require('../../helpers/position-fund-files');
const { randomTables } = require('../../helpers/position-fund-random');
const { referenceRun } = require('../../helpers/position-fund-reference');
const { createFile, writeMeta } = require('../../../src/backend/position-recon/files');
const { FORMAT, DDL } = require('../../../src/backend/position-recon/fund-nature/files');

const SEEDS = Number(process.env.POSITION_FUND_SEEDS || 40);
const START = Number(process.env.POSITION_FUND_SEED_START || 1);

function writeBatch(dir, prior) {
  const batchPath = path.join(dir, `batch-${fs.readdirSync(dir).length}.sqlite`);
  const db = createFile(batchPath);
  db.exec(DDL.RESULTS);
  writeMeta(db, { format: FORMAT, kind: 'batch', batchNo: '2026-11v1' });
  const insert = db.prepare('INSERT OR IGNORE INTO claims (biz_id, order_no, dir) VALUES (?, ?, 1)');
  for (const item of prior) insert.run(item.bizId, item.orderNo);
  db.close();
  return { batchPath, batchNo: '2026-11v1' };
}

test(`随机数据 ${SEEDS} 组：每行的去向、建议值、归属与缺买入方清单都与对照实现一致`, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-fund-random-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = new Map();
  for (let seed = START; seed < START + SEEDS; seed += 1) {
    const tables = randomTables(seed);
    const { prior, ...payload } = tables;
    const { outcome, rows, query } = await runTables(dir, { ...payload, skipMissingBuyers: true, batches: [writeBatch(dir, prior)] });
    const expected = referenceRun(tables);
    const actual = new Map(rows.map((row) => [row.biz_id, row]));
    assert.equal(actual.size, rows.length, `种子 ${seed}：同一笔流水不能列两次`);
    const counts = { verified: 0, changed: 0, initiator: 0, pending: 0, missed: 0, none: 0, kept: 0 };
    for (const [bizId, want] of expected.flows) {
      if (want.scope === 0) counts[want.outcome] += 1;
      const got = actual.get(bizId);
      if (want.scope === 0 && ['verified', 'none'].includes(want.outcome)) { assert.equal(got, undefined, `种子 ${seed} ${bizId}：应为 ${want.outcome}，得到 ${JSON.stringify(got)}`); continue; }
      const brief = got && [got.scope, got.outcome, got.new_type, got.new_fx];
      const wanted = [want.scope, want.outcome, ...(want.outcome === 'verified' ? [got && got.new_type, got && got.new_fx] : [want.newType, want.newFx])];
      assert.deepEqual(brief, wanted, `种子 ${seed} ${bizId}：${JSON.stringify(want)} ≠ ${JSON.stringify(got)}`);
      assert.ok(want.reasons.length ? want.reasons.includes(got.reason) : got.reason === '', `种子 ${seed} ${bizId}：原因应为 ${want.reasons}，得到 ${got.reason}`);
      for (const reason of want.reasons.length ? [got.reason] : [`${want.outcome}${want.scope}`]) seen.set(reason, (seen.get(reason) || 0) + 1);
      actual.delete(bizId);
    }
    assert.deepEqual([...actual.keys()], [], `种子 ${seed}：结果里多出来的行`);
    assert.deepEqual(outcome.stats.counts, counts, `种子 ${seed}：行数`);
    assert.deepEqual(query('SELECT order_no, status, amount FROM missing_buyers').map((row) => [row.order_no, row.status, Math.round(Number(row.amount) * 100)]).sort(), [...expected.missing].sort(), `种子 ${seed}：缺买入方流水`);
    assert.deepEqual(query("SELECT biz_id || '|' || order_no || '|' || CASE dir WHEN 1 THEN 'C' ELSE 'D' END AS k FROM claims").map((row) => row.k).sort(), expected.claims.sort(), `种子 ${seed}：归属`);
  }
  // 造的数据要真的走到各种情形，不然比了也白比。
  if (SEEDS >= 40 && START === 1) {
    const { REASON_LABELS } = require('../../../src/backend/position-recon/fund-nature/decide');
    assert.deepEqual([...Object.keys(REASON_LABELS), 'changed0', 'changed1', 'initiator0', 'missed0', 'verified1'].filter((name) => !seen.has(name)), [], '没有走到的情形');
  }
});
