'use strict';

// v3.2.29 拒付明细的删除门禁、匹配关系随通道明细删除，以及删除后重导。
const test = require('node:test');
const assert = require('node:assert/strict');
const { listDeleteTargetsSnapshot } = require('../../../../src/backend/vcc-financial-op/read-snapshot');
const { VCC_MUTATION_OPERATIONS } = require('../../../../src/backend/vcc-financial-op/mutation-policy');
const { executeDestructiveMutationWithSafeAudit } = require('../../../../src/backend/vcc-financial-op/destructive-write');
const { getDisputeStatus } = require('../../../../src/backend/vcc-financial-op-db/dispute-repository');
const { listKnownInputs } = require('../../../../src/backend/vcc-financial-op/review-export-plan');
const { MONTH, T, channelRow, createEnvironment, disputeRow, importSheets } = require('../../../helpers/vcc-dispute-import');

const dispute = (rows) => ({ name: '拒付', type: T.DISPUTE, rows });
const channel = (rows) => ({ name: '通道', type: T.CHANNEL, rows });

function environment(t) {
  const env = createEnvironment({ dbPath: 'tool-data.sqlite' });
  t.after(() => env.close());
  env.count = (table) => Number(env.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  env.target = (targetType, month = MONTH) => listDeleteTargetsSnapshot(env.db, { targetMonth: month })
    .targets.find((item) => item.targetType === targetType);
  env.remove = (targetType, month = MONTH) => executeDestructiveMutationWithSafeAudit({
    dbPath: env.dbPath, action: VCC_MUTATION_OPERATIONS.DELETE_DATA_TARGET, taskGeneration: 0,
    payload: { targetMonth: month, targetType, expectedPreviewToken: env.target(targetType, month).previewToken, reason: '测试删除' }
  });
  return env;
}

test('先删通道再删拒付：匹配关系随通道删除，之后可更正拒付并一起重导', async (t) => {
  const env = environment(t);
  const blank = { 结算币种: '', 结算金额: '', 实际到账金额: '' };
  await importSheets(env, [dispute([disputeRow(), disputeRow({ 主对账ID: 'R-2' })]), channel([channelRow(blank), channelRow({ 渠道订单号: 'CH-2', 主对账id: '' })])]);
  const blocked = env.target(T.DISPUTE);
  assert.deepEqual([blocked.dataCount, blocked.deletable, blocked.code], [2, false, 'dispute-channel-exists']);
  assert.match(blocked.message, /导入时已按VCC拒付明细确定主体；请先删除该月VCC通道明细/);
  assert.throws(() => env.remove(T.DISPUTE), { code: 'dispute-channel-exists' });

  assert.equal(env.target(T.CHANNEL).dataCount, 2);
  const removedChannel = env.remove(T.CHANNEL);
  assert.deepEqual([removedChannel.status, removedChannel.deletedDataCount], ['deleted', 2]);
  assert.deepEqual([env.count('vcc_fin_op_channel_dispute_matches'), env.count('vcc_fin_op_dispute_rows')], [0, 2]);
  assert.equal(env.count('vcc_fin_op_channel_corrections'), 2, '回填记录是审计，保留');

  const removedDispute = env.remove(T.DISPUTE);
  assert.deepEqual([removedDispute.deletedDataCount, removedDispute.sourceLabel, removedDispute.deletedImportRecordCount], [2, 'VCC拒付明细', 1]);
  assert.deepEqual([env.count('vcc_fin_op_dispute_rows'), getDisputeStatus(env.db, MONTH).state], [0, 'none']);
  const audit = env.db.prepare("SELECT evidence_json FROM vcc_fin_op_operation_audit WHERE status = 'success' ORDER BY id DESC").get();
  assert.deepEqual([JSON.parse(audit.evidence_json).orphanDataset, JSON.parse(audit.evidence_json).symbols.P], [false, 2]);

  const again = await importSheets(env, [dispute([disputeRow({ 公司主体: 'PPUS' })]), channel([channelRow(blank)])]);
  assert.equal(again.status, 'success');
  assert.deepEqual({ ...env.db.prepare('SELECT subject, signed_amount FROM vcc_fin_op_effective_rows').get() }, { subject: 'PPUS', signed_amount: '8' });
});

test('被其他账期通道明细匹配的拒付不能删，删掉对方通道后可删', async (t) => {
  const env = environment(t);
  await importSheets(env, [dispute([disputeRow()])]);
  await importSheets(env, [dispute([disputeRow({ 主对账ID: 'R-7' })]), channel([channelRow({ 账单日期: '2026-07-01' })])], { month: '2026-07' });
  const blocked = env.target(T.DISPUTE);
  assert.deepEqual([blocked.code, /2026-07/.test(blocked.message)], ['dispute-matched-by-other-month', true]);
  env.remove(T.CHANNEL, '2026-07');
  assert.equal(env.target(T.DISPUTE).deletable, true);
  assert.equal(env.remove(T.DISPUTE).deletedDataCount, 1);
});

test('通道匹配到其他账期的拒付时，那份拒付原件也在待确认表的防覆盖名单里', async (t) => {
  const env = environment(t);
  await importSheets(env, [dispute([disputeRow()])]);
  const june = listKnownInputs(env.db, MONTH);
  assert.deepEqual([june.knownInputPaths.length, june.knownInputHashes.length], [1, 1]);
  await importSheets(env, [dispute([disputeRow({ 主对账ID: 'R-7' })]), channel([channelRow({ 账单日期: '2026-07-01' })])], { month: '2026-07' });
  const july = listKnownInputs(env.db, '2026-07');
  assert.ok(july.knownInputPaths.includes(june.knownInputPaths[0]) && july.knownInputHashes.includes(june.knownInputHashes[0]));
  assert.equal(july.knownInputHashes.length, 2);
  env.db.prepare('UPDATE vcc_fin_op_import_sources SET archive_artifact_id=NULL,bound_at=NULL').run();
  const unbound = listKnownInputs(env.db, '2026-07');
  assert.deepEqual([...unbound.knownInputHashes].sort(), [...july.knownInputHashes].sort(), '存档关系丢失仍有指纹');
  assert.deepEqual(listKnownInputs(env.db, MONTH).knownInputHashes, june.knownInputHashes, '6 月不受 7 月影响');
});

test('旧版升级后没有来源记录的导入，从存档批次找回全部候选原件用于防覆盖', async (t) => {
  for (const link of ['task', 'anchor']) {
    const env = environment(t);
    await importSheets(env, [dispute([disputeRow()]), channel([channelRow()])]);
    const before = listKnownInputs(env.db, MONTH);
    assert.deepEqual([before.knownInputPaths.length, before.knownInputHashes.length], [1, 1]);
    // 与存储升级时“同名多份、无法唯一绑定”的结果一致：来源记录为零，事实行的来源为空。
    env.db.exec('PRAGMA foreign_keys=OFF; UPDATE vcc_fin_op_effective_rows SET import_source_id=NULL; DELETE FROM vcc_fin_op_import_sources');
    if (link === 'anchor') {
      const batchId = env.db.prepare('SELECT id FROM archive_batches').get().id;
      env.db.prepare("UPDATE archive_batches SET task_run_id='历史任务'").run();
      assert.deepEqual(listKnownInputs(env.db, MONTH), { knownInputPaths: [], knownInputHashes: [] });
      const insert = env.db.prepare(`INSERT OR REPLACE INTO archive_flow_anchors
        (module_id,identity_type,identity_value,parent_run_id,source_batch_id,created_at,updated_at)
        VALUES ('vcc-financial-op','vcc-financial-op-import-record',?,'历史任务',?,'','')`);
      for (const { id } of env.db.prepare('SELECT id FROM vcc_fin_op_import_records').all()) insert.run(String(id), batchId);
    }
    assert.deepEqual(listKnownInputs(env.db, MONTH), before, link);
    assert.deepEqual(listKnownInputs(env.db, '2026-08'), { knownInputPaths: [], knownInputHashes: [] });
  }
});

test('全部重复的账期没有自有行，也能单独删除其导入登记', async (t) => {
  const env = environment(t);
  await importSheets(env, [dispute([disputeRow()])]);
  await importSheets(env, [dispute([disputeRow()])], { month: '2026-07' });
  const july = env.target(T.DISPUTE, '2026-07');
  assert.deepEqual([july.dataCount, july.deletable, july.reimportMonths], [0, true, []]);
  assert.deepEqual([env.remove(T.DISPUTE, '2026-07').deletedDataCount, getDisputeStatus(env.db, '2026-07').state], [0, 'none']);
  assert.equal(env.remove(T.DISPUTE).deletedDataCount, 1);
  assert.equal(env.target(T.DISPUTE).code, 'no-data');
});

const rowsOf = (...keys) => dispute(keys.map((key) => disputeRow({ 主对账ID: key })));
const state = (env, month) => {
  const { state: value, lostMonths } = getDisputeStatus(env.db, month);
  return [value, ...lostMonths];
};

test('删除被其他账期跳过的拒付：预览点名须重导的账期，该账期重导前不能导通道，重导后恢复', async (t) => {
  const env = environment(t);
  await importSheets(env, [rowsOf('A', 'B')]);
  await importSheets(env, [rowsOf('B', 'C')], { month: '2026-07' });
  assert.deepEqual(env.target(T.DISPUTE).reimportMonths, ['2026-07']);
  env.remove(T.DISPUTE);
  assert.deepEqual(state(env, '2026-07'), ['stale', MONTH]);

  const july = channel([channelRow({ 主对账id: 'B', 账单日期: '2026-07-01', billdate: '2026-07-02' })]);
  const blocked = await importSheets(env, [july], { month: '2026-07' });
  assert.equal(blocked.byType[T.CHANNEL].status, 'failed_validation');
  assert.match(blocked.byType[T.CHANNEL].errorMessage, /已随 2026-06 的 VCC拒付明细一起删除.*请重新导入 2026-07 的拒付明细/);
  await assert.rejects(importSheets(env, [july], { month: '2026-07', noDisputeDeclared: true }),
    { code: 'vcc-no-dispute-declaration-conflict' }, '不能用「本月无拒付明细」绕过');

  await importSheets(env, [rowsOf('D')], { month: '2026-07' });
  assert.deepEqual(state(env, '2026-07'), ['stale', MONTH], '导入别的拒付文件不算补回');
  const fixed = await importSheets(env, [rowsOf('B', 'C'), july], { month: '2026-07' });
  assert.deepEqual([fixed.byType[T.DISPUTE].insertedCount, fixed.byType[T.CHANNEL].status, state(env, '2026-07')], [1, 'success', ['ready']]);
  assert.equal(env.db.prepare('SELECT subject FROM vcc_fin_op_effective_rows').get().subject, 'PPUK');
});

test('两个账期互相跳过对方的行时仍可逐个删除重导，不会互相锁死', async (t) => {
  const env = environment(t);
  await importSheets(env, [rowsOf('A', 'B')]);
  await importSheets(env, [rowsOf('B', 'C')], { month: '2026-07' });
  await importSheets(env, [rowsOf('A', 'B', 'C')]);
  assert.deepEqual([env.target(T.DISPUTE).deletable, env.target(T.DISPUTE, '2026-07').deletable], [true, true]);
  env.remove(T.DISPUTE);
  env.remove(T.DISPUTE, '2026-07');
  assert.equal(env.count('vcc_fin_op_dispute_rows'), 0);
  await importSheets(env, [rowsOf('A', 'B', 'C')]);
  await importSheets(env, [rowsOf('B', 'C')], { month: '2026-07' });
  assert.deepEqual([state(env, MONTH), state(env, '2026-07')], [['ready'], ['ready']]);
});

test('状态按跳过的拒付是否还在库中判断：对方重导后恢复，归属换到本账期后不再受对方影响', async (t) => {
  const env = environment(t);
  await importSheets(env, [rowsOf('A', 'B')]);
  await importSheets(env, [rowsOf('B', 'C')], { month: '2026-07' });
  env.remove(T.DISPUTE);
  await importSheets(env, [rowsOf('A', 'B')]);
  assert.deepEqual(state(env, '2026-07'), ['ready'], '6 月重导后 B 又在库中，7 月不用重导');
  env.remove(T.DISPUTE);
  await importSheets(env, [rowsOf('B', 'C')], { month: '2026-07' });
  // 7 月已自己持有 B；6 月此后导入再删除，与 7 月无关。
  await importSheets(env, [rowsOf('A', 'B')]);
  assert.deepEqual(env.target(T.DISPUTE).reimportMonths, []);
  env.remove(T.DISPUTE);
  assert.deepEqual(state(env, '2026-07'), ['ready']);
  // 6 月跳过的 B 归 7 月：删 7 月后 6 月须重导。
  await importSheets(env, [rowsOf('A', 'B')]);
  assert.deepEqual(env.target(T.DISPUTE, '2026-07').reimportMonths, [MONTH]);
  env.remove(T.DISPUTE, '2026-07');
  assert.deepEqual([state(env, MONTH), state(env, '2026-07')], [['stale', '2026-07'], ['none']]);
});

test('误把已归档账期的拒付导进别的账期：只留导入登记，可以删除，不影响已归档账期', async (t) => {
  const env = environment(t);
  await importSheets(env, [rowsOf('A')]);
  env.db.prepare("INSERT INTO vcc_fin_op_runs (target_month, status, input_revisions_json) VALUES (?, 'archived', '{}')").run(MONTH);
  assert.equal(env.target(T.DISPUTE).code, 'archived-month');
  await importSheets(env, [rowsOf('A')], { month: '2026-07' });
  assert.deepEqual([env.target(T.DISPUTE, '2026-07').deletable, env.target(T.DISPUTE, '2026-07').dataCount], [true, 0]);
  env.remove(T.DISPUTE, '2026-07');
  assert.deepEqual([state(env, MONTH), state(env, '2026-07'), env.count('vcc_fin_op_dispute_rows')], [['ready'], ['none'], 1]);
});
