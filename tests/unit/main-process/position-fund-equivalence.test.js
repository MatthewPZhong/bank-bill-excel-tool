'use strict';

// 平盘资金性质校验·随机数据与独立对照实现逐行比对（tests/helpers/position-fund-reference.js，只照 spec §4 写，不引用规则文件）；
// 另有几条不靠对照实现的核对（tests/helpers/position-fund-properties.js），与真相已知的数据（position-fund-truth.js）：两边照同一份 spec 写，可能错在同一处。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { queryFile, runTables, writeAdjustments, adjustRun, confirmRun } = require('../../helpers/position-fund-files');
const { randomTables, denseTables, pooledTables, paidTables, randomizer } = require('../../helpers/position-fund-random');
const { referenceRun } = require('../../helpers/position-fund-reference');
const { checkProperties, checkSettled } = require('../../helpers/position-fund-properties');
const { chainedTransfers, groupedTransfers } = require('../../helpers/position-fund-truth');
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
const claimsOf = (query) => query("SELECT biz_id || '|' || order_no || '|' || CASE dir WHEN 1 THEN 'C' ELSE 'D' END AS k FROM claims").map((row) => row.k).sort();
// 能人工处理的行：结果里的，和补导的对账单里、我的渠道设为不校验的（不在结果里）。
function adjustable({ rows, files, query }) {
  if (!files.buyer) return rows;
  const listed = new Set(rows.map((row) => row.biz_id));
  const open = new Set(query('SELECT seq FROM open_flows WHERE src = 1').map((row) => row.seq));
  return [...rows, ...queryFile(files.buyer)('SELECT b.seq, b.biz_id, t.name AS old_type, b.fx AS old_fx FROM bank b JOIN bank_types t ON t.id = b.ft ORDER BY b.seq')
    .filter((row) => open.has(row.seq) && !listed.has(row.biz_id)).map((row) => ({ ...row, outcome: 'unlisted' }))];
}

// 每个种子造四组：一组什么情形都有一点，一组密集（几张单抢几行流水），一组是几张单合用一行收款的，一组是几张单合着付的；后三组改过的行也多。
const KINDS = { random: { make: randomTables, share: 0.1 }, dense: { make: denseTables, share: 0.35 }, pooled: { make: pooledTables, share: 0.35 }, paid: { make: paidTables, share: 0.35 } };
const kinds = (process.env.POSITION_FUND_KINDS || Object.keys(KINDS).join()).split(',');

test(`随机数据 ${SEEDS} 组：每行的去向、建议值、归属、缺买入方清单，与人工填好之后的都和对照实现一致`, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-fund-random-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = new Map();
  const note = (name) => seen.set(name, (seen.get(name) || 0) + 1);
  for (const [kind, seed] of Array.from({ length: SEEDS }, (_value, index) => START + index).flatMap((value) => kinds.map((name) => [name, value]))) {
    const { make, share } = KINDS[kind];
    const tables = make(seed);
    const { prior, ...payload } = tables;
    const batches = prior.map((claims, index) => writeBatch(dir, claims, `2026-11v${prior.length - index}`));
    const run = await runTables(dir, { ...payload, skipMissingBuyers: true, batches });
    const { outcome, rows, query } = run;
    const expected = referenceRun(tables);
    const { unsure } = expected;
    if (unsure.orders.size) note(`unsure-${kind}`);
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
    const claims = claimsOf(query);
    assert.deepEqual(claims, expected.claims.sort(), `种子 ${seed}：归属`);
    checkProperties(tables, { rows, claims, missing }, (message) => assert.fail(`种子 ${seed}：${message}`), note);

    // 随便挑几行，多数人工改成调拨入的换汇，其余改成别的或定为保持原值；再看缺的哪几笔算填好、确认之后各归哪张单。
    const { chance, pick } = randomizer(seed);
    const fxFor = (row) => pick(['FX-A', 'FX-B'].filter((fx) => fx !== row.old_fx));
    const adjusted = adjustable(run).filter((row) => chance({ pending: 0.7, unlisted: 0.7 }[row.outcome] || share)).map((row) => {
      if (!(/&fx|^fx-/i.test(row.old_type) && !row.old_fx) && chance(0.15)) return { action: '保持原值', biz: row.biz_id, type: row.old_type, fx: row.old_fx };
      const type = chance(0.75) ? 'Fundtransfer-in&FX' : pick(['Fundtransfer-out&FX', 'Fundtransfer-out&FX', 'Inbound&FX', 'HX-in', 'FundTransfer-in'].filter((item) => item.toLowerCase() !== row.old_type.toLowerCase()));
      return { biz: row.biz_id, type, fx: /&FX$/.test(type) ? fxFor(row) : null };
    });
    if (!adjusted.length) continue;
    const after = await adjustRun(run, await writeAdjustments(path.join(run.dir, 'adjust.xlsx'), adjusted));
    assert.equal(after.outcome.status, 'success', `种子 ${seed}：${JSON.stringify(after.outcome.errors)}`);
    const changes = adjusted.map((item) => ({ bizId: item.biz, action: item.action || '', fundType: item.type, fxChannel: item.fx || '' }));
    const batch = await confirmRun(after);
    const settled = claimsOf(batch.query);
    const wantedAfter = expected.after(changes);
    const isClear = (item) => !wantedAfter.vague.has(item.split('|')[0]);
    assert.deepEqual(settled.filter(isClear), wantedAfter.settled.filter(isClear).sort(), `种子 ${seed}：确认之后的归属`);
    if (settled.filter(isClear).some((item) => !claims.includes(item) && claims.some((other) => other.split('|')[0] === item.split('|')[0] && other.endsWith(item.slice(-1))))) note('moved');
    checkSettled(tables, { finals: batch.query('SELECT biz_id, outcome, new_type, adjusted FROM final_rows'), claims: settled }, (message) => assert.fail(`种子 ${seed}：${message}`), note);
    // 人工改过之后还要找的收款：缺的、被改成别的而重新算缺的，各填好了没有。几笔样样相同的，只看填好了几笔。
    const keyed = (rows) => { const map = new Map(); for (const [orderNo, status, amount, refs, filled] of rows) { const key = [orderNo, status, amount, refs].join('|'); map.set(key, [...(map.get(key) || []), filled]); } return map; };
    const got = keyed(after.query('SELECT order_no, status, amount, refs, filled FROM missing_buyers ORDER BY id').filter((row) => sure(row.order_no)).map((row) => [row.order_no, row.status, cents(row.amount), row.refs, Boolean(row.filled)]));
    const wanted = keyed(wantedAfter.receipts.filter(([orderNo]) => sure(orderNo)));
    assert.deepEqual([...got.keys()].filter((key) => !wanted.has(key)), [], `种子 ${seed}：调整之后要找的收款`);
    for (const [key, list] of wanted) {
      const found = got.get(key) || [];
      // 人工认定不是、重新算缺的，又有别的流水填好的就不列了。
      const reopened = key.split('|')[1] === 'rejected';
      const shown = reopened ? list.filter((item) => item !== true) : list;
      if (list.includes(null)) { assert.ok(found.length <= shown.length && (reopened || found.length === shown.length), `种子 ${seed} ${key}：调整之后要找的笔数`); continue; }
      assert.deepEqual(found.sort(), shown.sort(), `种子 ${seed} ${key}：缺的算不算填好`);
      if (reopened) note(shown.length ? 'rejected' : 'refilled');
      if (!shown.length) continue;
      note(list.includes(true) ? 'filled' : 'still-open');
    }
  }
  if (process.env.POSITION_FUND_SHOW) console.log(JSON.stringify(Object.fromEntries([...seen].sort((left, right) => right[1] - left[1]))));
  // 造的数据要真的走到各种情形，不然比了也白比；说不准、没有比的不能多。
  if (SEEDS >= 40 && START === 1) {
    const { REASON, REASON_LABELS } = require('../../../src/backend/position-recon/fund-nature/decide');
    // 合并账单另有用例（position-fund-merged.test.js）。
    assert.deepEqual([...Object.keys(REASON_LABELS).filter((name) => name !== REASON.MERGED), 'changed0', 'changed1', 'initiator0', 'missed0', 'verified1', 'channel-absent', 'row-absent', 'mismatch', 'skipped', 'filled', 'still-open', 'rejected'].filter((name) => !seen.has(name)), [], '没有走到的情形');
  }
  assert.ok((seen.get('unsure-random') || 0) <= SEEDS / 4, `分法说不准的有 ${seen.get('unsure-random')} 组，太多了`);
});

test('真相已知的随机数据：几张单共用主对账Id，缺买入方流水的恰好是付了款、收款没到或对不上的那几张；待确认的收款都照各自那张单填好以后，只剩真正没到的', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-fund-truth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = { 单: 0, 缺: 0, 填好: 0, 仍缺: 0 };
  for (let seed = 1; seed <= 12; seed += 1) {
    const { tables, legs } = chainedTransfers(seed);
    const run = await runTables(dir, { ...tables, skipMissingBuyers: true });
    const owed = legs.filter(({ isMine, paid }) => isMine && paid);
    const missingOf = ({ query }) => query('SELECT order_no AS no FROM missing_buyers WHERE filled = 0 ORDER BY order_no').map(({ no }) => no);
    const lacking = (states) => owed.filter(({ got }) => states.includes(got)).map(({ no }) => no).sort();
    assert.deepEqual(missingOf(run), lacking(['absent', 'gross', 'bad']), `种子 ${seed}：缺买入方流水的单`);
    const legOf = new Map(legs.map((leg) => [leg.biz, leg]));
    const fills = run.rows.filter((row) => row.outcome === 'pending' && legOf.get(row.biz_id)?.isMine).map(({ biz_id: biz, old_fx: old }) => { const { fx } = legOf.get(biz); assert.notEqual(old, fx); return { biz, type: 'Fundtransfer-in&FX', fx }; });
    const adjusted = await adjustRun(run, await writeAdjustments(path.join(run.dir, 'adjust.xlsx'), fills));
    assert.equal(adjusted.outcome.status, 'success', `种子 ${seed}：${JSON.stringify(adjusted.outcome.errors)}`);
    assert.deepEqual(missingOf(adjusted), lacking(['absent']), `种子 ${seed}：填好以后还缺的单`);
    seen.单 += legs.length; seen.缺 += lacking(['absent', 'gross', 'bad']).length; seen.填好 += fills.length; seen.仍缺 += lacking(['absent']).length;
  }
  assert.ok(Object.values(seen).every((count) => count >= 50), JSON.stringify(seen));
});

test('真相已知的随机数据：几张单合着付、付款记错渠道、差几块、拆成几笔，收款有的合成一行：真正缺的一笔不少地列出来，填好以后也不盖住别的单；多问的不超过二十分之一', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-fund-truth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = { 真缺: 0, 多问: 0, 填好: 0, 仍缺: 0, 填的是同组另一张的: 0 };
  for (let seed = 1; seed <= 10; seed += 1) {
    const { tables, legs } = groupedTransfers(seed);
    const run = await runTables(dir, { ...tables, skipMissingBuyers: true });
    const check = ({ query }, states) => {
      const listed = query('SELECT order_no AS no FROM missing_buyers WHERE filled = 0 ORDER BY order_no').map(({ no }) => no);
      const wanted = legs.filter(({ isMine, paid, got }) => isMine && paid && states.includes(got)).map(({ no }) => no);
      assert.deepEqual(wanted.filter((no) => !listed.includes(no)), [], `种子 ${seed}：没有列出来的`);
      seen.多问 += listed.length - wanted.length;
      return wanted.length;
    };
    seen.真缺 += check(run, ['absent', 'gross', 'bad', 'short']);
    // 待确认的收款照自己那张单填好；合成一行的，填的可能是同组哪一张的。
    const groupOf = ({ no }) => no.split('-')[0];
    const fills = run.rows.filter(({ outcome }) => outcome === 'pending').flatMap(({ biz_id: biz }, index) => {
      const own = legs.filter((leg) => leg.biz === biz && leg.got !== 'absent');
      const choices = legs.filter((leg) => leg.isMine && (own.includes(leg) || own.some((item) => item.isPooled && groupOf(item) === groupOf(leg))));
      if (!choices.length) return [];
      const { fx } = choices[index % choices.length];
      if (!own.some((leg) => leg.fx === fx)) seen.填的是同组另一张的 += 1;
      return [{ biz, type: 'Fundtransfer-in&FX', fx }];
    });
    const adjusted = await adjustRun(run, await writeAdjustments(path.join(run.dir, 'adjust.xlsx'), fills));
    assert.equal(adjusted.outcome.status, 'success', `种子 ${seed}：${JSON.stringify(adjusted.outcome.errors)}`);
    seen.填好 += fills.length;
    seen.仍缺 += check(adjusted, ['absent']);
  }
  assert.ok(seen.多问 <= (seen.真缺 + seen.仍缺) / 20 && [seen.真缺, seen.填好, seen.仍缺].every((count) => count >= 100) && seen.填的是同组另一张的 >= 10, JSON.stringify(seen));
});
