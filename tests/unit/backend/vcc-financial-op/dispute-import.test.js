'use strict';

// v3.2.29 拒付明细导入、通道门禁、匹配与回填入库（真实 XLSX → 预检 → 存档交接 → importFiles）。
const test = require('node:test');
const assert = require('node:assert/strict');
const repository = require('../../../../src/backend/vcc-financial-op-db/repository');
const { inspectWorkbookImportPlan, resolveImportPlan } = require('../../../../src/backend/vcc-financial-op/workbook-import-plan');
const {
  MONTH, T, channelRow, createEnvironment, disputeRow, importPaths, importSheets, writeSheets
} = require('../../../helpers/vcc-dispute-import');

function environment(t) {
  const env = createEnvironment();
  t.after(() => env.close());
  env.rows = (sql, ...params) => env.db.prepare(sql).all(...params).map((row) => ({ ...row }));
  env.count = (table) => Number(env.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  return env;
}
const dispute = (rows, name = '拒付') => ({ name, type: T.DISPUTE, rows });
const channel = (rows, name = '通道') => ({ name, type: T.CHANNEL, rows });
const counts = (record) => [record.status, record.rawCount, record.insertedCount, record.skippedCount,
  record.formatErrorCount, record.conflictCount];

test('同批固定先拒付后通道；主体、发生额、匹配关系、回填记录与摘要同时入库', async (t) => {
  const env = environment(t);
  const result = await importSheets(env, [
    channel([
      channelRow({ 渠道订单号: 'CH-1' }),
      channelRow({ 渠道订单号: 'CH-2', 主对账id: 'R-2', billdate: '', 结算币种: '', 结算金额: '', 实际到账金额: '' }),
      channelRow({ 渠道订单号: 'CH-3', 主对账id: '', 借贷方向: 'out', 结算币种: '', 实际到账金额: '' }),
      channelRow({ 渠道订单号: 'CH-4', 主对账id: 'NO', 清算金额: '', 实际到账金额: '' })
    ]),
    dispute([disputeRow(), disputeRow({ 主对账ID: 'R-2', 公司主体: 'PPUS', 结算币种: 'EUR', 实际到账金额: '33.5', 结算金额: '35' }),
      disputeRow({ 主对账ID: 'R-3' })])
  ]);
  assert.deepEqual(result.records.map((record) => record.sourceType), [T.DISPUTE, T.CHANNEL]);
  assert.deepEqual(counts(result.byType[T.DISPUTE]), ['success', 3, 3, 0, 0, 0]);
  assert.deepEqual(counts(result.byType[T.CHANNEL]), ['success_with_skips', 4, 3, 0, 1, 0]);
  assert.deepEqual(result.byType[T.CHANNEL].preprocess, {
    version: 1, noDisputeDeclared: false, matchedRowCount: 2, fallbackRowCount: 1, backfilledRowCount: 2, unmatchedDisputeCount: 1
  });
  assert.deepEqual(env.rows(`SELECT idempotency_key, subject, stat_currency, signed_amount
    FROM vcc_fin_op_effective_rows ORDER BY idempotency_key`), [
    { idempotency_key: 'CH-1', subject: 'PPUK', stat_currency: 'USD', signed_amount: '10' },
    { idempotency_key: 'CH-2', subject: 'PPUS', stat_currency: 'EUR', signed_amount: '33.5' },
    { idempotency_key: 'CH-3', subject: 'PPHK', stat_currency: 'GBP', signed_amount: '-8' }
  ], '拒付明细不进入有效行，不计入发生额');
  assert.deepEqual(env.rows('SELECT dataset_type FROM vcc_fin_op_datasets'), [{ dataset_type: T.CHANNEL }], '拒付明细不写数据集');
  assert.deepEqual(env.rows(`SELECT channel_order_no, main_recon_id, target_month, sheet_name, source_row
    FROM vcc_fin_op_channel_dispute_matches ORDER BY id`), [
    { channel_order_no: 'CH-1', main_recon_id: 'R-1', target_month: MONTH, sheet_name: '通道', source_row: 2 },
    { channel_order_no: 'CH-2', main_recon_id: 'R-2', target_month: MONTH, sheet_name: '通道', source_row: 3 }
  ]);
  assert.deepEqual(env.rows(`SELECT idempotency_key, field_name, original_value, corrected_value, origin, value_source, created_app_version
    FROM vcc_fin_op_channel_corrections ORDER BY id`).map((row) => Object.values(row)), [
    ['CH-2', 'billdate', '', '2026-06-12', 'auto', '拒付明细·BillDate', '3.2.29'],
    ['CH-2', '结算币种', '', 'EUR', 'auto', '拒付明细·结算币种', '3.2.29'],
    ['CH-2', '实际到账金额', '', '33.5', 'auto', '拒付明细·实际到账金额', '3.2.29'],
    ['CH-2', '结算金额', '', '35', 'auto', '拒付明细·结算金额', '3.2.29'],
    ['CH-3', '结算币种', '', 'GBP', 'auto', '本行·清算币种', '3.2.29'],
    ['CH-3', '实际到账金额', '', '8', 'auto', '本行·清算金额', '3.2.29']
  ], '被过滤的 CH-4 不留回填记录');
  const audit = [...repository.iterateExportableImportAnomalies(env.db, result.byType[T.CHANNEL].recordId)];
  assert.deepEqual(audit.map((row) => [row.category, row.idempotency_key, row.description]).slice(0, 2), [
    ['format_error', 'CH-4', '实际到账金额为空，且本行清算币种或金额为空或不合规，无法自动回填'],
    ['channel_backfill', 'CH-2', '原值 （空） → 新值 2026-06-12；取值来源：拒付明细·BillDate']
  ]);
  assert.equal(repository.countExportableImportAnomalies(env.db, result.byType[T.CHANNEL].recordId), audit.length);
  assert.equal(env.db.prepare("SELECT COUNT(*) AS n FROM temp.vcc_preprocess_backfills").get().n, 0, '导入结束清空预处理暂存');
});

test('重导幂等：拒付与通道都全部跳过，不重复写匹配与回填', async (t) => {
  const env = environment(t);
  const file = writeSheets(env, [
    dispute([disputeRow()]),
    channel([channelRow({ 结算币种: '', 实际到账金额: '', 结算金额: '' })])
  ]);
  await importPaths(env, [file]);
  const again = await importPaths(env, [file]);
  assert.equal(again.byType[T.DISPUTE].status, 'all_skipped');
  assert.equal(again.byType[T.CHANNEL].status, 'all_skipped');
  assert.deepEqual([env.count('vcc_fin_op_channel_dispute_matches'), env.count('vcc_fin_op_channel_corrections'),
    env.count('vcc_fin_op_dispute_rows'), env.count('vcc_fin_op_effective_rows')], [1, 3, 1, 1]);
});

test('没有拒付明细且未声明时通道不导入，其余原表照常；声明后全部填 PPHK', async (t) => {
  const env = environment(t);
  const recharge = { name: '充值', type: T.RECHARGE, rows: [{ 订单号: 'O-1', BillDate: '2026-06-01', 公司主体: '甲', 业务部门: 'VCC',
    对手部门: 'OPS', 业务子类型: '充值', 出入方向: 'in', 我方币种: 'USD', 我方到账金额: '1' }] };
  const blocked = await importSheets(env, [channel([channelRow()]), recharge]);
  assert.equal(blocked.status, 'completed_with_errors');
  assert.deepEqual(counts(blocked.byType[T.CHANNEL]), ['failed_validation', 0, 0, 0, 0, 0]);
  assert.match(blocked.byType[T.CHANNEL].errorMessage, /还没有 VCC拒付明细/);
  assert.equal(blocked.byType[T.RECHARGE].status, 'success');

  const declared = await importSheets(env, [channel([channelRow()])], { noDisputeDeclared: true });
  assert.equal(declared.byType[T.CHANNEL].preprocess.noDisputeDeclared, true);
  assert.deepEqual(env.rows("SELECT subject FROM vcc_fin_op_effective_rows WHERE source_type = 'channel'"), [{ subject: 'PPHK' }]);
});

test('声明「本月无拒付明细」与实际拒付数据矛盾时整批拒绝，不留批次', async (t) => {
  const env = environment(t);
  await importSheets(env, [dispute([disputeRow()])]);
  const batches = env.count('vcc_fin_op_import_batches');
  await assert.rejects(importSheets(env, [channel([channelRow()])], { noDisputeDeclared: true }),
    { code: 'vcc-no-dispute-declaration-conflict' });
  assert.equal(env.count('vcc_fin_op_import_batches'), batches);
  const later = await importSheets(env, [channel([channelRow()])]);
  assert.equal(later.byType[T.CHANNEL].status, 'success', '此前已导入拒付时可单独导入通道');
});

test('已有通道明细时不能新增拒付，同批通道也不导入；全部重复的重导放行', async (t) => {
  const env = environment(t);
  await importSheets(env, [dispute([disputeRow()]), channel([channelRow()])]);
  const blocked = await importSheets(env, [
    dispute([disputeRow(), disputeRow({ 主对账ID: 'R-2' })]), channel([channelRow({ 渠道订单号: 'CH-2', 主对账id: 'R-2' })])
  ]);
  assert.deepEqual(counts(blocked.byType[T.DISPUTE]), ['failed_validation', 2, 0, 1, 0, 0]);
  assert.match(blocked.byType[T.DISPUTE].errorMessage, /已有通道明细，不能再新增VCC拒付明细/);
  assert.match(blocked.byType[T.CHANNEL].errorMessage, /本批 VCC拒付明细未导入成功.*拒付明细的原因：2026-06 已有通道明细/);
  assert.equal(env.count('vcc_fin_op_dispute_rows'), 1);
  const append = await importSheets(env, [dispute([disputeRow()]), channel([channelRow({ 渠道订单号: 'CH-2', 主对账id: 'R-9' })])]);
  assert.equal(append.byType[T.DISPUTE].status, 'all_skipped');
  assert.equal(append.byType[T.CHANNEL].insertedCount, 1);
});

test('已归档账期不能新增拒付：提示先解归档，而不是先删通道', async (t) => {
  const env = environment(t);
  await importSheets(env, [dispute([disputeRow()])]);
  env.db.prepare(`INSERT INTO vcc_fin_op_datasets (target_month, dataset_type, data_status)
    VALUES (?, 'channel', 'archived')`).run(MONTH);
  const blocked = await importSheets(env, [dispute([disputeRow({ 主对账ID: 'R-2' })])]);
  assert.match(blocked.byType[T.DISPUTE].errorMessage, /2026-06 已归档，不能再新增VCC拒付明细；需要补录时请先解归档/);
  assert.equal(env.count('vcc_fin_op_dispute_rows'), 1);
});

test('同键不同内容为冲突：整组不入库、保留旧行并写明所在账期；其余列变化不算', async (t) => {
  const env = environment(t);
  await importSheets(env, [dispute([disputeRow()])]);
  const same = await importSheets(env, [dispute([disputeRow({ 系统更新时间: '2026-07-01', 结算金额: '12.00', 渠道手续费: '-9' })])]);
  assert.equal(same.byType[T.DISPUTE].status, 'all_skipped');
  const conflict = await importSheets(env, [dispute([disputeRow({ 公司主体: 'PPUS' }), disputeRow({ 主对账ID: 'R-2' })])]);
  const record = conflict.byType[T.DISPUTE];
  assert.deepEqual([...counts(record), record.rolledBackCount, record.anomalyCount], ['failed_conflict', 2, 0, 0, 0, 1, 1, 1]);
  assert.match(record.errorMessage, /第 2 行：主对账ID 已随 2026-06 账期导入/);
  assert.deepEqual(env.rows('SELECT main_recon_id, subject FROM vcc_fin_op_dispute_rows'), [{ main_recon_id: 'R-1', subject: 'PPUK' }]);
});

test('跨账期：次月文件里的重复拒付跳过并登记归属账期，当月仍视为已有拒付且能参与匹配', async (t) => {
  const env = environment(t);
  await importSheets(env, [dispute([disputeRow()])]);
  const july = await importSheets(env, [
    dispute([disputeRow()]),
    channel([channelRow({ 账单日期: '2026-07-01', billdate: '2026-07-02' })])
  ], { month: '2026-07' });
  assert.deepEqual(july.byType[T.DISPUTE].preprocess, { version: 1, crossMonthSkips: { '2026-06': 1 } });
  // 本批拒付一行都没给 7 月带来：可能选错文件，先不导通道；确认后单独导入通道即可。
  assert.equal(july.byType[T.CHANNEL].status, 'failed_validation');
  assert.match(july.byType[T.CHANNEL].errorMessage, /全部已随 2026-06 导入，2026-07 没有新增拒付行.*单独重新导入通道明细/);
  const alone = await importSheets(env, [
    channel([channelRow({ 账单日期: '2026-07-01', billdate: '2026-07-02' })])
  ], { month: '2026-07' });
  assert.equal(alone.byType[T.CHANNEL].status, 'success');
  assert.deepEqual(env.rows("SELECT subject, target_month FROM vcc_fin_op_effective_rows"), [{ subject: 'PPUK', target_month: '2026-07' }]);
  assert.equal(alone.byType[T.CHANNEL].preprocess.unmatchedDisputeCount, 0);
});

test('拒付更正后重导通道：同键换主体记为冲突，写明新旧主体并保留旧行', async (t) => {
  const env = environment(t);
  await importSheets(env, [dispute([disputeRow(), disputeRow({ 主对账ID: 'R-2', 公司主体: 'PPUS' })]), channel([channelRow()])]);
  const changed = await importSheets(env, [channel([channelRow({ 主对账id: 'R-2' })])]);
  assert.equal(changed.byType[T.CHANNEL].conflictCount, 1);
  const [anomaly] = env.rows("SELECT diff_fields_json, description FROM vcc_fin_op_import_anomalies WHERE category = 'idempotent_conflict'");
  assert.deepEqual(JSON.parse(anomaly.diff_fields_json), ['公司主体', '业务内容'], '通道行的主对账id 也换了');
  assert.match(anomaly.description, /主体由“PPUK”变为“PPUS”.*删除该月通道明细后与拒付明细一起重新导入/);
  assert.deepEqual(env.rows('SELECT subject FROM vcc_fin_op_effective_rows'), [{ subject: 'PPUK' }]);
});

test('重导时主体与金额同时变化：差异字段和说明都写出业务内容也变了', async (t) => {
  const env = environment(t);
  await importSheets(env, [dispute([disputeRow({ 主对账ID: 'R-2' })]), channel([channelRow({ 结算币种: 'CNH' })])]);
  await importSheets(env, [dispute([disputeRow()])], { month: '2026-07' });
  const diff = async (row) => {
    const result = await importSheets(env, [channel([channelRow(row)])]);
    assert.equal(result.byType[T.CHANNEL].conflictCount, 1);
    const anomaly = env.rows("SELECT diff_fields_json, description FROM vcc_fin_op_import_anomalies WHERE category = 'idempotent_conflict' ORDER BY id DESC LIMIT 1")[0];
    assert.match(anomaly.description, /主体由“PPHK”变为“PPUK”/);
    return [JSON.parse(anomaly.diff_fields_json), /其他业务内容（含自动回填的值）也有变化/.test(anomaly.description)];
  };
  assert.deepEqual(await diff({ 结算币种: 'CNH' }), [['公司主体'], false]);
  assert.deepEqual(await diff({ 结算币种: 'CNY' }), [['公司主体'], false], 'CNH 与 CNY 是同一币种');
  assert.deepEqual(await diff({ 结算币种: 'CNH', 实际到账金额: '99' }), [['公司主体', '业务内容'], true]);
});

test('通道主对账id 为数值单元格：15 位内整数照常匹配，更长、科学计数法、错误值按异常过滤，不填 PPHK', async (t) => {
  const env = environment(t);
  const result = await importSheets(env, [
    dispute([disputeRow({ 主对账ID: '123456789012345' }), disputeRow({ 主对账ID: '1234567890123456789' })]),
    channel([
      channelRow({ 渠道订单号: 'CH-1', 主对账id: { t: 'n', v: 123456789012345 } }),
      channelRow({ 渠道订单号: 'CH-2', 主对账id: { t: 'n', v: 1234567890123456789 } }),
      channelRow({ 渠道订单号: 'CH-3', 主对账id: { t: 'e', v: 42, w: '#N/A' } }),
      channelRow({ 渠道订单号: 'CH-4', 主对账id: '' })
    ])
  ]);
  assert.deepEqual(counts(result.byType[T.CHANNEL]), ['success_with_skips', 4, 2, 0, 2, 0]);
  assert.deepEqual(env.rows('SELECT idempotency_key, subject FROM vcc_fin_op_effective_rows ORDER BY 1'), [
    { idempotency_key: 'CH-1', subject: 'PPUK' }, { idempotency_key: 'CH-4', subject: 'PPHK' }
  ]);
  const anomalies = env.rows('SELECT idempotency_key, abnormal_fields_json, description FROM vcc_fin_op_import_anomalies ORDER BY id');
  assert.deepEqual(anomalies.map((row) => [row.idempotency_key, JSON.parse(row.abnormal_fields_json)]),
    [['CH-2', ['主对账id']], ['CH-3', ['主对账id']]]);
  assert.match(anomalies[0].description, /存成了数值，末尾位数可能已丢失.*从源系统重新导出/);
  assert.match(anomalies[1].description, /是错误值/);
});

test('拒付金额经 Excel 另存带上浮点尾数：预检通过且重导全部跳过；真正超精度仍拒绝', async (t) => {
  const env = environment(t);
  await importSheets(env, [dispute([disputeRow({ 结算金额: '4.35', 实际到账金额: '1234567.89' })])]);
  const resaved = { 结算金额: '4.3499999999999996', 实际到账金额: '1234567.8899999999' };
  const again = await importSheets(env, [dispute([disputeRow(resaved)])]);
  assert.equal(again.byType[T.DISPUTE].status, 'all_skipped');
  const plan = await inspectWorkbookImportPlan([writeSheets(env, [dispute([disputeRow({ 结算金额: '4.3512345678901234' })])])], { targetMonth: MONTH });
  assert.equal(plan.sources[0].status, 'invalid');
});

test('一条拒付只对应一条通道行：同批第二条、后续批次均过滤，自带金额的也不重复计入', async (t) => {
  const env = environment(t);
  const blank = (orderNo) => channelRow({ 渠道订单号: orderNo, 结算金额: '', 实际到账金额: '' });
  const first = await importSheets(env, [dispute([disputeRow()]), channel([
    channelRow({ 渠道订单号: 'CH-0', 借贷方向: '' }), channelRow(), blank('CH-2')
  ])]);
  assert.deepEqual(counts(first.byType[T.CHANNEL]), ['success_with_skips', 3, 1, 0, 2, 0]);
  const second = await importSheets(env, [channel([channelRow(), channelRow({ 渠道订单号: 'CH-3' })])]);
  assert.deepEqual(counts(second.byType[T.CHANNEL]), ['failed_validation', 2, 0, 1, 1, 0]);
  const messages = env.rows("SELECT idempotency_key, description FROM vcc_fin_op_import_anomalies WHERE category = 'format_error' ORDER BY id");
  assert.deepEqual(messages.map((row) => row.idempotency_key), ['CH-0', 'CH-2', 'CH-3']);
  assert.match(messages[1].description, /拒付明细“R-1”已匹配同批渠道订单号“CH-1”/);
  assert.match(messages[2].description, /拒付明细“R-1”已匹配已导入的渠道订单号“CH-1”/);
  assert.deepEqual(env.rows("SELECT idempotency_key, signed_amount FROM vcc_fin_op_effective_rows WHERE source_type = 'channel'"),
    [{ idempotency_key: 'CH-1', signed_amount: '10' }]);
});

test('模板的主对账ID 写法（带 # 的文本）照常匹配', async (t) => {
  const env = environment(t);
  const key = '20260612#A#00000000000001';
  const result = await importSheets(env, [dispute([disputeRow({ 主对账ID: key })]), channel([channelRow({ 主对账id: key })])]);
  assert.deepEqual([result.byType[T.CHANNEL].status, result.byType[T.CHANNEL].preprocess.matchedRowCount], ['success', 1]);
  assert.deepEqual(env.rows("SELECT subject FROM vcc_fin_op_effective_rows WHERE source_type = 'channel'"), [{ subject: 'PPUK' }]);
});

test('拒付预检：逐行列出不合规与同批冲突，整个计划不能提交', async (t) => {
  const env = environment(t);
  const first = writeSheets(env, [dispute([
    disputeRow(), disputeRow({ 主对账ID: '', BillDate: '2026/6/1' }), disputeRow({ 主对账ID: 'R-3', 公司主体: ' ', BillDate: '无' }),
    disputeRow({ 主对账ID: { t: 'n', v: 12345 }, 公司主体: '#N/A' }), disputeRow({ 主对账ID: 'R-5', 结算币种: 'XXX', 结算金额: '1.234', 实际到账金额: '' })
  ]), channel([channelRow()])], 'bad.xlsx');
  const second = writeSheets(env, [dispute([disputeRow({ 公司主体: 'PPUS' }), disputeRow()])], 'mixed.xlsx');
  const plan = await inspectWorkbookImportPlan([first, second], { targetMonth: MONTH });
  assert.deepEqual(plan.sources.map((source) => source.status), ['invalid', 'ready', 'invalid']);
  const lines = plan.sources[0].diagnostics[0].detailLines;
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^第 3 行：主对账ID不能为空/);
  assert.match(lines[1], /^第 4 行：公司主体不能为空；BillDate“无”无法解析/);
  assert.match(lines[2], /^第 5 行：主对账ID必须在 Excel 中存为文本.*公司主体“#N\/A”是 Excel 错误值/);
  assert.match(lines[3], /^第 6 行：结算币种“XXX”.*；结算金额最多支持 2 位小数.*；实际到账金额不能为空/);
  assert.match(plan.sources[2].diagnostics[0].detailLines[0], /^第 2 行：主对账ID“R-1”与 bad\.xlsx \/ 拒付 第 2 行 相同/);
  assert.throws(() => resolveImportPlan(plan, { planId: plan.planId, targetMonth: MONTH, excludedSheetIds: [] }),
    (error) => error.code === 'vcc-dispute-rows-invalid' && /拒付明细有不合规的行/.test(error.message)
      && error.detailLines.some((line) => /第 4 行/.test(line)));
});

test('拒付明细只有表头时预检拒绝；本批选了拒付又声明无拒付时拒绝提交', async (t) => {
  const env = environment(t);
  const empty = await inspectWorkbookImportPlan([writeSheets(env, [dispute([])])], { targetMonth: MONTH });
  assert.equal(empty.sources[0].status, 'invalid');
  assert.match(empty.sources[0].diagnostics[0].detailLines[0], /没有数据行；当月确实没有拒付时，请不要选择该文件/);
  const plan = await inspectWorkbookImportPlan([writeSheets(env, [dispute([disputeRow()])])], { targetMonth: MONTH });
  assert.equal(plan.sources[0].disputeRowCount, 1);
  assert.throws(() => resolveImportPlan(plan, {
    planId: plan.planId, targetMonth: MONTH, excludedSheetIds: [], noDisputeDeclared: true
  }), { code: 'vcc-no-dispute-declaration-conflict' });
  assert.throws(() => resolveImportPlan(plan, { planId: plan.planId, targetMonth: '2026-07', excludedSheetIds: [] }),
    { code: 'vcc-import-plan-stale' });
});

test('读取拒付时取消：不入库、通道不执行、批次记为失败', async (t) => {
  const env = environment(t);
  const file = writeSheets(env, [dispute([disputeRow()]), channel([channelRow()])]);
  let cancelled = false;
  await assert.rejects(importPaths(env, [file], {
    shouldCancel: () => cancelled,
    onProgress: (progress) => { if (progress.sourceType === T.DISPUTE) cancelled = true; }
  }), { code: 'vcc-import-cancelled' });
  assert.deepEqual([env.count('vcc_fin_op_dispute_rows'), env.count('vcc_fin_op_effective_rows')], [0, 0]);
  assert.deepEqual(env.rows('SELECT source_type, status FROM vcc_fin_op_import_records ORDER BY id'), [
    { source_type: T.DISPUTE, status: 'failed_validation' }, { source_type: T.CHANNEL, status: 'failed_validation' }
  ]);
});
