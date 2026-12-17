'use strict';

// v3.2.29 首月之后新出现主体的期初：判定、录入、计算、归档门禁与删除重录。
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  calculateMonth, initializeOpeningBalances, preflightCalculation
} = require('../../../../src/backend/vcc-financial-op/calculator');
const {
  listActiveMonthsSnapshot, listDeleteTargetsSnapshot, getRunResultSnapshot, previewUnarchiveSnapshot
} = require('../../../../src/backend/vcc-financial-op/read-snapshot');
const { VCC_MUTATION_OPERATIONS } = require('../../../../src/backend/vcc-financial-op/mutation-policy');
const { executeDestructiveMutationWithSafeAudit } = require('../../../../src/backend/vcc-financial-op/destructive-write');
const { executeResultMutationWithSafeAudit } = require('../../../../src/backend/vcc-financial-op/result-write');
const {
  MONTH, T, channelRow, companionSheets, createEnvironment, disputeRow, importSheets, seedArchive, zeroBalances
} = require('../../../helpers/vcc-dispute-import');

// 5 月只归档过 PPHK；6 月通道明细按拒付明细分出新主体 PPUK。
async function environment(t, { archive = { PPHK: { USD: '100' } }, month = MONTH, subjects = ['PPHK', 'PPUK'] } = {}) {
  const env = createEnvironment({ dbPath: 'tool-data.sqlite' });
  t.after(() => env.close());
  env.month = month;
  if (archive) seedArchive(env, '2026-05', archive);
  const day = (value) => `${month}-${value}`;
  const result = await importSheets(env, [
    ...companionSheets({ month, subjects }),
    { name: '拒付', type: T.DISPUTE, rows: [disputeRow({ 主对账ID: `R-${month}`, BillDate: day('12') })] },
    { name: '通道', type: T.CHANNEL, rows: [
      channelRow({ 主对账id: `R-${month}`, 账单日期: day('10'), billdate: day('12') }),
      channelRow({ 渠道订单号: 'CH-2', 主对账id: '', 账单日期: day('10'), billdate: day('12'), 实际到账金额: '4' })
    ] }
  ]);
  assert.equal(result.status, 'success');
  env.initialize = (entries, note = '期初核对') => initializeOpeningBalances({
    db: env.db, targetMonth: month, entries, note, appVersion: '3.2.29', buildSha: 'opening-test'
  });
  env.calculate = () => calculateMonth({
    db: env.db, targetMonth: month, expectedInputFingerprint: preflightCalculation(env.db, month).inputFingerprint
  });
  env.remove = (targetType) => {
    const target = listDeleteTargetsSnapshot(env.db, { targetMonth: month, taskGeneration: 0 })
      .targets.find((item) => item.targetType === targetType);
    return executeDestructiveMutationWithSafeAudit({
      dbPath: env.dbPath, action: VCC_MUTATION_OPERATIONS.DELETE_DATA_TARGET, taskGeneration: 0,
      payload: { targetMonth: month, targetType, expectedPreviewToken: target.previewToken, taskGeneration: 0, reason: '测试删除' }
    });
  };
  return env;
}

test('补录新主体期初不提供核对说明：存空说明，照常可删除', async (t) => {
  const env = await environment(t);
  env.initialize([{ subject: 'PPUK', balances: zeroBalances() }], null);
  assert.equal(env.db.prepare('SELECT initialization_note FROM vcc_fin_op_subject_openings').get().initialization_note, '');
  assert.equal(env.remove('subject_opening').status, 'deleted');
});

test('上月已归档而某主体从未归档：预检放行、运行提示补期初；录入后按期初计算，旧主体仍取上月归档', async (t) => {
  const env = await environment(t);
  const before = preflightCalculation(env.db, MONTH);
  assert.equal(before.ok, true);
  assert.deepEqual([before.openingState.status, before.openingState.missingOpeningSubjects], ['subject-opening-required', ['PPUK']]);
  const blocked = env.calculate();
  assert.deepEqual([blocked.status, blocked.code, blocked.canInitializeOpening, blocked.missingOpeningSubjects],
    ['blocked', 'missing-opening-balance', true, ['PPUK']]);

  const saved = env.initialize([{ subject: 'PPUK', balances: zeroBalances({ USD: '50', EUR: '-3' }) }]);
  assert.deepEqual(saved, { status: 'initialized', targetMonth: MONTH, firstMonth: '2026-05', initializedSubjects: ['PPUK'], skippedSubjects: [] });
  assert.deepEqual({ ...env.db.prepare('SELECT subject, initialization_note, created_app_version FROM vcc_fin_op_subject_openings').get() },
    { subject: 'PPUK', initialization_note: '期初核对', created_app_version: '3.2.29' });
  assert.equal(env.db.prepare('SELECT COUNT(*) AS n FROM vcc_fin_op_opening_balances').get().n, 0, '不写首月期初表');
  assert.notEqual(preflightCalculation(env.db, MONTH).inputFingerprint, before.inputFingerprint);

  const result = env.calculate();
  assert.equal(result.status, 'calculated');
  const usd = Object.fromEntries(result.balances.filter((row) => row.currency === 'USD').map((row) => [row.subject, row]));
  assert.deepEqual([usd.PPHK.openingBalance, usd.PPUK.openingBalance, usd.PPUK.periodAmount, usd.PPUK.calculatedBalance],
    ['100', '50', '10', '60']);
});

test('期初录入：同内容重复提交跳过，改写、漏填、夹带旧主体均拒绝', async (t) => {
  const env = await environment(t);
  assert.throws(() => env.initialize([{ subject: 'PPHK', balances: zeroBalances() }]), /仍缺少期初财务OP：PPUK/);
  assert.throws(() => env.initialize([
    { subject: 'PPUK', balances: zeroBalances() }, { subject: 'PPHK', balances: zeroBalances() }
  ]), /PPHK 不是 2026-06 新出现的主体/);
  assert.equal(env.db.prepare('SELECT COUNT(*) AS n FROM vcc_fin_op_subject_openings').get().n, 0, '整次回滚');
  env.initialize([{ subject: 'PPUK', balances: zeroBalances({ USD: '1' }) }]);
  assert.equal(env.initialize([{ subject: 'PPUK', balances: zeroBalances({ USD: '1' }) }]).status, 'all_skipped');
  assert.throws(() => env.initialize([{ subject: 'PPUK', balances: zeroBalances({ USD: '2' }) }]), /已经录入，禁止改写/);
});

test('上月整体没有归档、或主体以前归档过而上月缺失时仍不能运行，也不能录期初', async (t) => {
  const missingMonth = await environment(t, { month: '2026-07' });
  let preflight = preflightCalculation(missingMonth.db, '2026-07');
  assert.deepEqual([preflight.ok, preflight.code], [false, 'missing-previous-archive']);
  assert.throws(() => missingMonth.initialize([{ subject: 'PPUK', balances: zeroBalances() }]), { code: 'missing-previous-archive' });

  const reappeared = await environment(t, { month: '2026-07' });
  const run = reappeared.db.prepare("INSERT INTO vcc_fin_op_runs (target_month, status, input_revisions_json) VALUES ('2026-06', 'archived', '{}')").run();
  const insert = reappeared.db.prepare('INSERT INTO vcc_fin_op_archives (target_month, subject, balances_json, run_id) VALUES (?, ?, ?, ?)');
  insert.run('2026-06', 'PPHK', JSON.stringify(zeroBalances()), run.lastInsertRowid);
  assert.equal(preflightCalculation(reappeared.db, '2026-07').openingState.status, 'subject-opening-required');
  insert.run('2026-05', 'PPUK', JSON.stringify(zeroBalances()), reappeared.db.prepare("SELECT id FROM vcc_fin_op_runs WHERE target_month = '2026-05'").get().id);
  preflight = preflightCalculation(reappeared.db, '2026-07');
  assert.deepEqual([preflight.ok, preflight.code, preflight.openingState.missingArchiveSubjects], [false, 'missing-previous-archive', ['PPUK']]);
});

test('没有新主体时指纹与计算不受影响', async (t) => {
  const env = await environment(t, { archive: { PPHK: {}, PPUK: { USD: '7' } } });
  const preflight = preflightCalculation(env.db, MONTH);
  assert.deepEqual(preflight.openingState, {
    status: 'ready', source: 'previous_archive', firstMonth: '2026-05', previousMonth: '2026-05', subjects: ['PPHK', 'PPUK']
  });
  assert.throws(() => env.initialize([{ subject: 'PPUK', balances: zeroBalances() }]), { code: 'not-first-month' });
  assert.equal(env.calculate().status, 'calculated');
});

test('同一主体既有归档又有新主体期初时阻断，删除期初后恢复', async (t) => {
  const env = await environment(t);
  env.initialize([{ subject: 'PPUK', balances: zeroBalances() }]);
  const runId = env.db.prepare("SELECT id FROM vcc_fin_op_runs WHERE target_month = '2026-05'").get().id;
  env.db.prepare("INSERT INTO vcc_fin_op_archives (target_month, subject, balances_json, run_id) VALUES ('2026-05', 'PPUK', ?, ?)")
    .run(JSON.stringify(zeroBalances()), runId);
  const preflight = preflightCalculation(env.db, MONTH);
  assert.deepEqual([preflight.ok, preflight.code], [false, 'subject-opening-conflict']);
  assert.match(preflight.message, /请先在【删除】删除本月新主体期初/);
  assert.equal(env.remove('subject_opening').deletedOpeningCount, 1);
  assert.equal(preflightCalculation(env.db, MONTH).ok, true);
});

test('删除新主体期初：连同未归档结果一起删除并留审计，之后可重录', async (t) => {
  const env = await environment(t);
  const listed = () => listDeleteTargetsSnapshot(env.db, { targetMonth: MONTH }).targets.map((item) => item.targetType);
  assert.equal(listed().includes('subject_opening'), false, '没有录入时不出现该目标');
  env.initialize([{ subject: 'PPUK', balances: zeroBalances({ USD: '1' }) }]);
  assert.equal(env.calculate().status, 'calculated');
  assert.ok(listed().includes('subject_opening'));
  assert.ok(listActiveMonthsSnapshot(env.db).months.includes(MONTH));
  const removed = env.remove('subject_opening');
  assert.deepEqual([removed.status, removed.targetLabel, removed.deletedOpeningCount, removed.deletedRunCount],
    ['deleted', '新主体期初数据', 1, 1]);
  assert.equal(env.db.prepare("SELECT COUNT(*) AS n FROM vcc_fin_op_runs WHERE target_month = ?").get(MONTH).n, 0);
  const audit = env.db.prepare("SELECT status, evidence_json FROM vcc_fin_op_operation_audit WHERE operation_type = 'delete_subject_opening'").get();
  assert.equal(audit.status, 'success');
  const [{ initializedAt, ...deleted }] = JSON.parse(audit.evidence_json).deletedOpenings;
  assert.deepEqual(deleted, { subject: 'PPUK', balances: zeroBalances({ USD: '1' }), note: '期初核对',
    createdAppVersion: '3.2.29', createdBuildSha: 'opening-test' }, '被删的期初金额与说明留在审计里');
  assert.match(initializedAt, /^\d{4}-\d{2}-\d{2} /);
  assert.equal(env.initialize([{ subject: 'PPUK', balances: zeroBalances({ USD: '2' }) }]).status, 'initialized');
});

test('归档：下月已录新主体期初且主体重合时阻断，不重合时放行；归档后不能删除期初', async (t) => {
  const env = await environment(t);
  env.initialize([{ subject: 'PPUK', balances: zeroBalances() }]);
  const { runId } = env.calculate();
  const nextOpening = env.db.prepare("INSERT INTO vcc_fin_op_subject_openings (target_month, subject, balances_json, content_hash, initialization_note) VALUES ('2026-07', ?, ?, 'h', '说明')");
  const archive = () => {
    const snapshot = getRunResultSnapshot(env.db, { runId });
    return executeResultMutationWithSafeAudit({
      dbPath: env.dbPath, action: VCC_MUTATION_OPERATIONS.ARCHIVE_RESULT, taskGeneration: 0,
      payload: { runId, expectedResultRevision: snapshot.effective.run.resultRevision, expectedPreviewToken: snapshot.previewTokens.archive }
    });
  };
  nextOpening.run('PPUK', JSON.stringify(zeroBalances()));
  assert.throws(archive, (error) => error.code === 'next-subject-opening-exists' && /PPUK/.test(error.message));
  env.db.exec("DELETE FROM vcc_fin_op_subject_openings WHERE target_month = '2026-07'");
  nextOpening.run('PPUS', JSON.stringify(zeroBalances()));
  assert.equal(archive().status, 'archived');
  const target = listDeleteTargetsSnapshot(env.db, { targetMonth: MONTH }).targets.find((item) => item.targetType === 'subject_opening');
  assert.deepEqual([target.deletable, target.code], [false, 'opening-archived']);
});

// 首月 → 新主体陆续出现 → 级联解归档 → 上月改出新主体后逐月重归档。
test('跨账期链路：新主体期初逐月结转；级联解归档后上月补出同一主体时，须先删后月期初再重归档', async (t) => {
  const env = createEnvironment({ dbPath: 'tool-data.sqlite' });
  t.after(() => env.close());
  const importMonth = async (month, subjects, disputeSubject) => {
    const day = `${month}-10`;
    const result = await importSheets(env, [
      ...companionSheets({ month, subjects }),
      ...(disputeSubject ? [{ name: '拒付', type: T.DISPUTE, rows: [
        disputeRow({ 主对账ID: `R-${month}`, BillDate: day, 公司主体: disputeSubject })] }] : []),
      { name: '通道', type: T.CHANNEL, rows: [
        channelRow({ 渠道订单号: `X-${month}`, 主对账id: disputeSubject ? `R-${month}` : '', 账单日期: day, billdate: day }),
        channelRow({ 渠道订单号: `Y-${month}`, 主对账id: '', 账单日期: day, billdate: day, 实际到账金额: '4' })
      ] }
    ], { month, noDisputeDeclared: !disputeSubject });
    assert.equal(result.status, 'success', month);
  };
  const initialize = (month, subject, usd) => initializeOpeningBalances({
    db: env.db, targetMonth: month, entries: [{ subject, balances: zeroBalances({ USD: usd }) }]
  });
  const status = (month) => {
    const { ok, code, openingState } = preflightCalculation(env.db, month);
    return [ok, code || openingState.status];
  };
  const calculate = (month) => {
    const result = calculateMonth({
      db: env.db, targetMonth: month, expectedInputFingerprint: preflightCalculation(env.db, month).inputFingerprint
    });
    assert.equal(result.status, 'calculated', `${month} ${result.message || result.code}`);
    return Object.fromEntries(result.balances.filter((row) => row.currency === 'USD')
      .map((row) => [row.subject, `${row.openingBalance} → ${row.calculatedBalance}`]));
  };
  const archive = (month) => {
    const runId = Number(env.db.prepare('SELECT id FROM vcc_fin_op_runs WHERE target_month = ?').get(month).id);
    const snapshot = getRunResultSnapshot(env.db, { runId });
    return executeResultMutationWithSafeAudit({
      dbPath: env.dbPath, action: VCC_MUTATION_OPERATIONS.ARCHIVE_RESULT, taskGeneration: 0,
      payload: { runId, expectedResultRevision: snapshot.effective.run.resultRevision, expectedPreviewToken: snapshot.previewTokens.archive }
    }).status;
  };
  const destructive = (action, payload) => executeDestructiveMutationWithSafeAudit({
    dbPath: env.dbPath, action, taskGeneration: 0, payload
  });
  const unarchive = (month) => destructive(VCC_MUTATION_OPERATIONS.UNARCHIVE_MONTH, {
    targetMonth: month, confirmCascade: true,
    expectedPreviewToken: previewUnarchiveSnapshot(env.db, { targetMonth: month }).previewToken
  });
  const remove = (month, targetType) => destructive(VCC_MUTATION_OPERATIONS.DELETE_DATA_TARGET, {
    targetMonth: month, targetType, reason: '测试删除',
    expectedPreviewToken: listDeleteTargetsSnapshot(env.db, { targetMonth: month }).targets
      .find((item) => item.targetType === targetType).previewToken
  });

  await importMonth('2026-05', ['PPHK'], null);
  initialize('2026-05', 'PPHK', '100');
  assert.deepEqual([calculate('2026-05'), archive('2026-05')], [{ PPHK: '100 → 117' }, 'archived']);
  await importMonth('2026-06', ['PPHK', 'PPUK'], 'PPUK');
  initialize('2026-06', 'PPUK', '50');
  assert.deepEqual([calculate('2026-06'), archive('2026-06')], [{ PPHK: '117 → 124', PPUK: '50 → 60' }, 'archived']);
  await importMonth('2026-07', ['PPHK', 'PPUK', 'PPUS'], 'PPUS');
  initialize('2026-07', 'PPUS', '7');
  assert.deepEqual([calculate('2026-07'), archive('2026-07')],
    [{ PPHK: '124 → 131', PPUK: '60 → 60', PPUS: '7 → 17' }, 'archived']);

  // 5 月解归档连带 6、7 月；5 月重导后也出现 PPUK。
  assert.equal(unarchive('2026-05').status, 'unarchived');
  remove('2026-05', T.CHANNEL);
  remove('2026-05', T.SYSTEM_OP);
  const day = '2026-05-10';
  const companions = companionSheets({ month: '2026-05', subjects: ['PPHK', 'PPUK'] });
  const again = await importSheets(env, [
    companions.find((sheet) => sheet.type === T.SYSTEM_OP),
    { name: '拒付', type: T.DISPUTE, rows: [disputeRow({ 主对账ID: 'R-2026-05', BillDate: day })] },
    { name: '通道', type: T.CHANNEL, rows: [channelRow({ 渠道订单号: 'X-2026-05', 主对账id: 'R-2026-05', 账单日期: day, billdate: day })] }
  ], { month: '2026-05' });
  assert.equal(again.status, 'success');
  initialize('2026-05', 'PPUK', '30');
  assert.deepEqual(calculate('2026-05'), { PPHK: '100 → 103', PPUK: '30 → 40' });
  assert.throws(() => archive('2026-05'), { code: 'next-subject-opening-exists' });
  remove('2026-06', 'subject_opening');
  assert.equal(archive('2026-05'), 'archived');
  assert.deepEqual(status('2026-06'), [true, 'ready'], 'PPUK 改由 5 月归档结转');
  assert.deepEqual([calculate('2026-06'), archive('2026-06')], [{ PPHK: '103 → 110', PPUK: '40 → 50' }, 'archived']);
  assert.deepEqual([calculate('2026-07'), archive('2026-07')],
    [{ PPHK: '110 → 117', PPUK: '50 → 50', PPUS: '7 → 17' }, 'archived']);
  assert.equal(env.db.prepare('PRAGMA foreign_key_check').all().length, 0);
});

// v3.2.32：首月归档后想从后面某个月重新开始——倒序解归档到首月，删除首月期初（首月随之清空），直接运行后面的月份。
test('删除首月期初后首月清空：可直接运行之后的月份并重新做首月初始化；留有新主体期初的月份先提示删除', async (t) => {
  const env = createEnvironment({ dbPath: 'tool-data.sqlite' });
  t.after(() => env.close());
  const importMonth = async (month, subjects, disputeSubject) => {
    const day = `${month}-10`;
    const result = await importSheets(env, [
      ...companionSheets({ month, subjects }),
      { name: '拒付', type: T.DISPUTE, rows: [disputeRow({ 主对账ID: `R-${month}`, BillDate: day, 公司主体: disputeSubject })] },
      { name: '通道', type: T.CHANNEL, rows: [
        channelRow({ 渠道订单号: `X-${month}`, 主对账id: `R-${month}`, 账单日期: day, billdate: day }),
        channelRow({ 渠道订单号: `Y-${month}`, 主对账id: '', 账单日期: day, billdate: day, 实际到账金额: '4' })
      ] }
    ], { month });
    assert.equal(result.status, 'success', month);
  };
  const openingState = (month) => preflightCalculation(env.db, month).openingState;
  const calculate = (month) => {
    const result = calculateMonth({
      db: env.db, targetMonth: month, expectedInputFingerprint: preflightCalculation(env.db, month).inputFingerprint
    });
    assert.equal(result.status, 'calculated', `${month} ${result.message || result.code}`);
    return Object.fromEntries(result.balances.filter((row) => row.currency === 'USD')
      .map((row) => [row.subject, `${row.openingBalance} → ${row.calculatedBalance}`]));
  };
  const archive = (month) => {
    const runId = Number(env.db.prepare('SELECT id FROM vcc_fin_op_runs WHERE target_month = ?').get(month).id);
    const snapshot = getRunResultSnapshot(env.db, { runId });
    return executeResultMutationWithSafeAudit({
      dbPath: env.dbPath, action: VCC_MUTATION_OPERATIONS.ARCHIVE_RESULT, taskGeneration: 0,
      payload: { runId, expectedResultRevision: snapshot.effective.run.resultRevision, expectedPreviewToken: snapshot.previewTokens.archive }
    }).status;
  };
  const destructive = (action, payload) => executeDestructiveMutationWithSafeAudit({ dbPath: env.dbPath, action, taskGeneration: 0, payload });
  const target = (month, targetType) => listDeleteTargetsSnapshot(env.db, { targetMonth: month }).targets
    .find((item) => item.targetType === targetType);
  const remove = (month, targetType) => destructive(VCC_MUTATION_OPERATIONS.DELETE_DATA_TARGET, {
    targetMonth: month, targetType, reason: '测试删除', expectedPreviewToken: target(month, targetType).previewToken
  });
  const firstMonth = () => env.db.prepare('SELECT first_month FROM vcc_fin_op_module_state').get().first_month;

  await importMonth('2026-05', ['PPHK'], 'PPHK');
  initializeOpeningBalances({ db: env.db, targetMonth: '2026-05', entries: [{ subject: 'PPHK', balances: zeroBalances({ USD: '100' }) }] });
  calculate('2026-05'); assert.equal(archive('2026-05'), 'archived');
  await importMonth('2026-06', ['PPHK', 'PPUK'], 'PPUK');
  initializeOpeningBalances({ db: env.db, targetMonth: '2026-06', entries: [{ subject: 'PPUK', balances: zeroBalances({ USD: '50' }) }] });
  calculate('2026-06'); assert.equal(archive('2026-06'), 'archived');
  await importMonth('2026-07', ['PPHK', 'PPUS'], 'PPUS');

  // 归档中不能删首月期初；倒序解归档（5 月连带 6 月）后可以，且全模块已无归档，首月一并清空。
  assert.deepEqual([target('2026-05', 'opening_initialization').deletable, target('2026-05', 'opening_initialization').code], [false, 'opening-archived']);
  assert.equal(destructive(VCC_MUTATION_OPERATIONS.UNARCHIVE_MONTH, { targetMonth: '2026-05', confirmCascade: true,
    expectedPreviewToken: previewUnarchiveSnapshot(env.db, { targetMonth: '2026-05' }).previewToken }).status, 'unarchived');
  assert.equal(target('2026-05', 'opening_initialization').resetsFirstMonth, true);
  const removed = remove('2026-05', 'opening_initialization');
  assert.deepEqual([removed.status, removed.firstMonth, removed.firstMonthReset], ['deleted', null, true]);
  assert.equal(firstMonth(), null);

  // 7 月直接运行：要求首月期初初始化，列出本月全部主体；6 月留着以前录的新主体期初，先提示删除。
  assert.deepEqual([openingState('2026-07').status, openingState('2026-07').missingOpeningSubjects],
    ['first-month-initialization-required', ['PPHK', 'PPUS']]);
  assert.deepEqual([openingState('2026-06').status, openingState('2026-06').code, openingState('2026-06').conflictingSubjects],
    ['blocked', 'subject-opening-conflict', ['PPUK']]);

  initializeOpeningBalances({ db: env.db, targetMonth: '2026-07', entries: [
    { subject: 'PPHK', balances: zeroBalances({ USD: '1' }) },
    { subject: 'PPUS', balances: zeroBalances({ USD: '3' }) }
  ] });
  assert.equal(firstMonth(), '2026-07');
  const balances = calculate('2026-07');
  assert.deepEqual(Object.keys(balances), ['PPHK', 'PPUS']);
  assert.deepEqual(Object.values(balances).map((text) => text.split(' → ')[0]), ['1', '3'], '期初取 7 月首月录入，不取旧归档');
  assert.equal(archive('2026-07'), 'archived');
  for (const month of ['2026-05', '2026-06']) {
    assert.deepEqual([openingState(month).status, openingState(month).code], ['blocked', 'target-before-first-month'], month);
  }
  // 已有归档后再删 7 月首月期初不会清空首月（须先解归档）。
  assert.deepEqual([target('2026-07', 'opening_initialization').deletable, target('2026-07', 'opening_initialization').resetsFirstMonth], [false, false]);
  assert.equal(env.db.prepare('PRAGMA foreign_key_check').all().length, 0);
});
