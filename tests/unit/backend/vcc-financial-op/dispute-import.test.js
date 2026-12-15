'use strict';

// v3.2.29 拒付明细导入、通道门禁、匹配与回填入库（真实 XLSX → 预检 → 存档交接 → importFiles）。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const repository = require('../../../../src/backend/vcc-financial-op-db/repository');
const { normalizeDate } = require('../../../../src/backend/vcc-financial-op/row-mapper');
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
    // 匹配上的 CH-2 主体取拒付的 PPUS，空值与没匹配上的行一样从本行补，不取拒付的 EUR 33.5
    { idempotency_key: 'CH-2', subject: 'PPUS', stat_currency: 'GBP', signed_amount: '8' },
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
    ['CH-2', 'billdate', '', '2026-06-10', 'auto', '本行·账单日期', '3.2.29'],
    ['CH-2', '结算币种', '', 'GBP', 'auto', '本行·清算币种', '3.2.29'],
    ['CH-2', '实际到账金额', '', '8', 'auto', '本行·清算金额', '3.2.29'],
    ['CH-3', '结算币种', '', 'GBP', 'auto', '本行·清算币种', '3.2.29'],
    ['CH-3', '实际到账金额', '', '8', 'auto', '本行·清算金额', '3.2.29']
  ], '被过滤的 CH-4 不留回填记录');
  const audit = [...repository.iterateExportableImportAnomalies(env.db, result.byType[T.CHANNEL].recordId)];
  assert.deepEqual(audit.map((row) => [row.category, row.idempotency_key, row.description]).slice(0, 2), [
    ['format_error', 'CH-4', '实际到账金额为空，且本行清算币种或金额为空或不合规，无法自动回填'],
    ['channel_backfill', 'CH-2', '原值 （空） → 新值 2026-06-10；取值来源：本行·账单日期']
  ]);
  assert.equal(repository.countExportableImportAnomalies(env.db, result.byType[T.CHANNEL].recordId), audit.length);
  assert.deepEqual(env.rows("SELECT name FROM temp.sqlite_master WHERE type = 'table'"), [], '导入结束后中转表与预处理临时表都已丢弃');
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
    env.count('vcc_fin_op_dispute_rows'), env.count('vcc_fin_op_effective_rows')], [1, 2, 1, 1]);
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
  // 本批拒付一行都没给 7 月带来：可能选错文件，先不导通道（结果带 heldByDispute 供完成提示归因）；确认后单独导入通道即可。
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

test('通道主对账id 为数值单元格时不用来匹配：拒付里有数字相同的编号、超过 15 位、错误值都过滤，不认错主体也不填 PPHK', async (t) => {
  const env = environment(t);
  // 数值 123 按 000000 格式显示成 000123：拒付明细里 000123 与 123 是两个主体的两条；456 按 "R-"0000 显示成 R-0456
  const numeric = (v, z) => ({ t: 'n', v, ...(z ? { z } : {}) });
  const result = await importSheets(env, [
    dispute([disputeRow({ 主对账ID: '000123' }), disputeRow({ 主对账ID: '123', 公司主体: 'PPUS', 实际到账金额: '80' }),
      disputeRow({ 主对账ID: 'R-0456' }), disputeRow({ 主对账ID: '1234567890123456789' }), disputeRow({ 主对账ID: 'R-０３２１' }), disputeRow({ 主对账ID: 'R-６54' })]),
    channel([
      channelRow({ 渠道订单号: 'CH-1', 主对账id: numeric(123, '000000'), ...EMPTY_AMOUNT }),
      channelRow({ 渠道订单号: 'CH-2', 主对账id: numeric(1234567890123456789) }),
      channelRow({ 渠道订单号: 'CH-3', 主对账id: { t: 'e', v: 42, w: '#N/A' } }),
      channelRow({ 渠道订单号: 'CH-4', 主对账id: '' }),
      channelRow({ 渠道订单号: 'CH-5', 主对账id: numeric(456, '"R-"0000') }),
      channelRow({ 渠道订单号: 'CH-6', 主对账id: numeric(789) }),
      channelRow({ 渠道订单号: 'CH-7', 主对账id: '000123', ...EMPTY_AMOUNT }),
      // 拒付编号里的全角数字同样算数字：R-０３２１ 是 321，R-６54 是 654，不是 54
      channelRow({ 渠道订单号: 'CH-8', 主对账id: numeric(321) }), channelRow({ 渠道订单号: 'CH-9', 主对账id: numeric(54) })
    ])
  ]);
  assert.deepEqual(counts(result.byType[T.CHANNEL]), ['success_with_skips', 9, 4, 0, 5, 0]);
  assert.deepEqual(env.rows('SELECT idempotency_key, subject, signed_amount FROM vcc_fin_op_effective_rows ORDER BY 1'), [
    { idempotency_key: 'CH-4', subject: 'PPHK', signed_amount: '10' }, { idempotency_key: 'CH-6', subject: 'PPHK', signed_amount: '10' },
    { idempotency_key: 'CH-7', subject: 'PPUK', signed_amount: '8' }, { idempotency_key: 'CH-9', subject: 'PPHK', signed_amount: '10' }
  ]);
  const anomalies = env.rows('SELECT idempotency_key, abnormal_fields_json, description FROM vcc_fin_op_import_anomalies ORDER BY id');
  assert.deepEqual(anomalies.map((row) => [row.idempotency_key, JSON.parse(row.abnormal_fields_json)]),
    ['CH-1', 'CH-2', 'CH-3', 'CH-5', 'CH-8'].map((key) => [key, ['主对账id']]));
  for (const index of [0, 3, 4]) assert.match(anomalies[index].description, /存成了数值，拒付明细里有数字相同的编号.*从源系统重新导出/);
  assert.match(anomalies[1].description, /存成了数值，末尾位数可能已丢失.*从源系统重新导出/);
  assert.match(anomalies[2].description, /是错误值/);
});

test('通道主对账id 为数值时，拒付编号只按其中的十进制数字比对：㎡ 这类符号不添数字，其他文字的十进制数字也算', async (t) => {
  const env = environment(t);
  const numeric = (v) => ({ t: 'n', v });
  // R-12㎡ 的数字是 12（㎡ 兼容展开成 m2 也不算）；R-６٥４ 中间是阿拉伯文数字 5，数字是 654；
  //   R-𝟠𝟡 是数学双线体数字（几套数字连在一起编码），数字是 89
  const result = await importSheets(env, [dispute([disputeRow({ 主对账ID: 'R-12㎡' }), disputeRow({ 主对账ID: 'R-６\u0665４' }),
    disputeRow({ 主对账ID: 'R-\u{1D7E0}\u{1D7E1}' })]), channel([
    channelRow({ 渠道订单号: 'CH-1', 主对账id: numeric(12) }), channelRow({ 渠道订单号: 'CH-2', 主对账id: numeric(122) }),
    channelRow({ 渠道订单号: 'CH-3', 主对账id: numeric(654) }), channelRow({ 渠道订单号: 'CH-4', 主对账id: numeric(64) }),
    channelRow({ 渠道订单号: 'CH-5', 主对账id: numeric(89) })
  ])]);
  assert.deepEqual(counts(result.byType[T.CHANNEL]), ['success_with_skips', 5, 2, 0, 3, 0]);
  assert.deepEqual(env.rows('SELECT idempotency_key, subject FROM vcc_fin_op_effective_rows ORDER BY 1').map((row) => `${row.idempotency_key}/${row.subject}`),
    ['CH-2/PPHK', 'CH-4/PPHK']);
  assert.deepEqual(env.rows('SELECT idempotency_key FROM vcc_fin_op_import_anomalies ORDER BY id').map((row) => row.idempotency_key), ['CH-1', 'CH-3', 'CH-5']);
});

test('通道名称是 CITI 夹着换行一类字符的行过滤，不占用拒付：同一拒付的另一行照常按 CITI 计算', async (t) => {
  const citi = (渠道订单号, 通道名称) => channelRow({ 渠道订单号, 通道名称, 交易币种: 'USD', 交易金额: '71', billdate: '', 结算币种: '', 实际到账金额: '' });
  for (const name of ['CITI \u0085', 'CI\u2028TI']) {
    const env = environment(t);
    const { byType } = await importSheets(env, [dispute([disputeRow()]), channel([citi('CH-A', name), citi('CH-B', 'CITI')])]);
    assert.deepEqual(counts(byType[T.CHANNEL]).slice(2), [1, 0, 1, 0], JSON.stringify(name));
    assert.deepEqual(effectiveChannels(env), ['CH-B/PPUK/71/R-1'], JSON.stringify(name));
    assert.deepEqual(env.rows('SELECT idempotency_key FROM vcc_fin_op_import_anomalies').map((row) => row.idempotency_key), ['CH-A']);
    assert.equal(env.count('vcc_fin_op_channel_corrections'), 0, 'CITI 不补值');
  }
});

test('结算金额不参与计算：没有计算结果的公式、算出空文本的都照常计入，不补也不留回填记录', async (t) => {
  const env = environment(t);
  const { byType } = await importSheets(env, [dispute([disputeRow(), disputeRow({ 主对账ID: 'R-2' })]), channel([
    channelRow({ 渠道订单号: 'CH-1', 主对账id: 'R-1', 结算金额: { t: 'n', f: '1+2' } }),
    channelRow({ 渠道订单号: 'CH-2', 主对账id: 'R-2', 结算金额: { t: 's', f: '""', v: '' } })
  ])]);
  assert.deepEqual([...counts(byType[T.CHANNEL]).slice(2), byType[T.CHANNEL].preprocess.backfilledRowCount], [2, 0, 0, 0, 0]);
  assert.equal(env.count('vcc_fin_op_channel_corrections'), 0);
});

test('拒付明细读完后写入失败：整组回滚，导入记录写明读取与回滚的行数；排除原因后可以重新导入', async (t) => {
  const env = environment(t);
  const sheets = [dispute([disputeRow(), disputeRow({ 主对账ID: 'R-2' })]), channel([channelRow()])];
  env.db.exec(`CREATE TRIGGER fail_second_dispute BEFORE INSERT ON vcc_fin_op_dispute_rows
    WHEN NEW.main_recon_id = 'R-2' BEGIN SELECT RAISE(ABORT, '模拟写入失败'); END`);
  await assert.rejects(importSheets(env, sheets), /模拟写入失败/);
  assert.equal(env.count('vcc_fin_op_dispute_rows'), 0);
  assert.deepEqual(env.rows('SELECT source_type, status, raw_count, inserted_count, rolled_back_count FROM vcc_fin_op_import_records ORDER BY id'), [
    { source_type: T.DISPUTE, status: 'failed_validation', raw_count: 2, inserted_count: 0, rolled_back_count: 2 },
    { source_type: T.CHANNEL, status: 'failed_validation', raw_count: 0, inserted_count: 0, rolled_back_count: 0 }
  ]);
  env.db.exec('DROP TRIGGER fail_second_dispute');
  const { byType } = await importSheets(env, sheets);
  assert.deepEqual([counts(byType[T.DISPUTE]).slice(0, 3), counts(byType[T.CHANNEL]).slice(0, 3)], [['success', 2, 2], ['success', 1, 1]]);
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
  const blank = (orderNo) => channelRow({ 渠道订单号: orderNo, 结算币种: '', 结算金额: '', 实际到账金额: '' });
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

// 各行只给渠道订单号、主对账id 与差异列；返回本次通道记录与按订单号列出的异常说明。
async function importChannel(env, rows, options) {
  const record = (await importSheets(env, [channel(rows)], options)).byType[T.CHANNEL];
  const anomalies = env.rows(`SELECT category, idempotency_key, description FROM vcc_fin_op_import_anomalies
    WHERE import_record_id = ? AND category IN ('format_error', 'idempotent_conflict') ORDER BY idempotency_key, id`, record.recordId);
  return { record, counts: counts(record).slice(2), of: (key) => anomalies.filter((row) => row.idempotency_key === key) };
}
const effectiveChannels = (env) => env.rows(`SELECT effective.idempotency_key AS order_no, effective.subject, effective.signed_amount AS amount,
    matched.main_recon_id AS dispute
  FROM vcc_fin_op_effective_rows AS effective
  LEFT JOIN vcc_fin_op_channel_dispute_matches AS matched ON matched.channel_order_no = effective.idempotency_key
  WHERE effective.source_type = 'channel' ORDER BY effective.idempotency_key`)
  .map((row) => [row.order_no, row.subject, row.amount, row.dispute].join('/'));
const order = (渠道订单号, 主对账id, overrides = {}) => channelRow({ 渠道订单号, 主对账id, ...overrides });
const EMPTY_AMOUNT = Object.freeze({ 结算币种: '', 结算金额: '', 实际到账金额: '' });

test('拒付明细只用来定主体：日期、币种、金额（含负数、次月日期）都不用于补值，缺的从本行补', async (t) => {
  const env = environment(t);
  const { byType } = await importSheets(env, [
    dispute([disputeRow({ BillDate: '2026-07-02', 结算币种: 'EUR', 结算金额: '-12', 实际到账金额: '-10' }), disputeRow({ 主对账ID: 'R-2', 公司主体: 'PPUS' })]),
    channel([order('CH-1', 'R-1', { billdate: '' }), order('CH-2', 'R-2', EMPTY_AMOUNT)])]);
  assert.deepEqual(counts(byType[T.CHANNEL]), ['success', 2, 2, 0, 0, 0]);
  assert.deepEqual(effectiveChannels(env), ['CH-1/PPUK/10/R-1', 'CH-2/PPUS/8/R-2']);
  assert.deepEqual(env.rows('SELECT idempotency_key, field_name, corrected_value, value_source FROM vcc_fin_op_channel_corrections ORDER BY id')
    .map((row) => Object.values(row)), [
    ['CH-1', 'billdate', '2026-06-10', '本行·账单日期'], ['CH-2', '结算币种', 'GBP', '本行·清算币种'], ['CH-2', '实际到账金额', '8', '本行·清算金额']
  ]);
});

test('重复的通道行只写一份匹配与回填：同批、跨表、再次导入都按实际写入的行计', async (t) => {
  const env = environment(t);
  const written = () => [
    env.rows('SELECT channel_order_no, main_recon_id, sheet_name, source_row FROM vcc_fin_op_channel_dispute_matches ORDER BY id').map((row) => Object.values(row).join('/')),
    env.rows('SELECT idempotency_key, field_name, sheet_name, source_row FROM vcc_fin_op_channel_corrections ORDER BY id').map((row) => Object.values(row).join('/'))
  ];
  const summary = (record) => [...counts(record), record.preprocess.matchedRowCount, record.preprocess.fallbackRowCount, record.preprocess.backfilledRowCount];
  const matched = order('CH-1', 'R-1', EMPTY_AMOUNT);
  const first = await importSheets(env, [
    dispute([disputeRow()]), channel([matched, matched, order('CH-2', 'X', EMPTY_AMOUNT)]), channel([matched], '通道二')
  ]);
  const expected = [['CH-1/R-1/通道/2'],
    ['CH-1/结算币种/通道/2', 'CH-1/实际到账金额/通道/2', 'CH-2/结算币种/通道/4', 'CH-2/实际到账金额/通道/4']];
  assert.deepEqual(summary(first.byType[T.CHANNEL]), ['success_with_skips', 4, 2, 2, 0, 0, 1, 1, 2]);
  assert.deepEqual(written(), expected);

  const again = await importSheets(env, [channel([matched, order('CH-3', 'X', EMPTY_AMOUNT), order('CH-4', 'X', { 借贷方向: '', ...EMPTY_AMOUNT })])]);
  assert.deepEqual(summary(again.byType[T.CHANNEL]), ['success_with_skips', 3, 1, 1, 1, 0, 0, 1, 1], '跳过与过滤的行算好了回填，但不计入摘要');
  assert.deepEqual(written(), [expected[0], [...expected[1], 'CH-3/结算币种/通道/3', 'CH-3/实际到账金额/通道/3']]);
});

test('读取途中内存不足停止整次导入：读拒付时两类都不写入，读通道时保留已入库的拒付；临时表都已丢弃，可以重新导入', async (t) => {
  const sheets = [dispute([disputeRow(), disputeRow({ 主对账ID: 'R-2' })]), channel([channelRow(EMPTY_AMOUNT)])];
  let total = 0;
  const probe = environment(t);
  await importSheets(probe, sheets, { checkMemory: () => { total += 1; } });
  const stoppedWhile = { [T.DISPUTE]: 0, [T.CHANNEL]: 0 };
  const disputeRowsRead = new Set();
  for (let at = 1; at <= total; at += 1) {
    const env = environment(t);
    const pressure = Object.assign(new Error('系统可用内存已降至安全余量以下'), { code: 'EXECUTION_SYSTEM_MEMORY_PRESSURE' });
    let calls = 0;
    await assert.rejects(importSheets(env, sheets, { checkMemory: () => { calls += 1; if (calls === at) throw pressure; } }),
      { code: 'EXECUTION_SYSTEM_MEMORY_PRESSURE' }, `第 ${at} 次检查`);
    assert.equal(calls, at, '停止后不再读取其他原表');
    const disputes = env.count('vcc_fin_op_dispute_rows');
    stoppedWhile[disputes ? T.CHANNEL : T.DISPUTE] += 1;
    assert.ok([0, 2].includes(disputes), '拒付明细整组写入或整组不写入');
    const [{ raw, inserted, rolledBack }] = env.rows(`SELECT raw_count AS raw, inserted_count AS inserted, rolled_back_count AS rolledBack
      FROM vcc_fin_op_import_records WHERE source_type = '${T.DISPUTE}'`);
    assert.deepEqual([inserted, rolledBack], disputes ? [2, 0] : [0, raw], '已读取的行全部计为写入或回滚');
    disputeRowsRead.add(raw);
    assert.deepEqual(['vcc_fin_op_effective_rows', 'vcc_fin_op_channel_dispute_matches', 'vcc_fin_op_channel_corrections'].map(env.count), [0, 0, 0]);
    assert.deepEqual(env.rows("SELECT name FROM temp.sqlite_master WHERE type = 'table'"), []);
    const retried = await importSheets(env, sheets);
    assert.deepEqual([retried.byType[T.DISPUTE].status, retried.byType[T.CHANNEL].insertedCount], [disputes ? 'all_skipped' : 'success', 1]);
  }
  assert.ok(stoppedWhile[T.DISPUTE] > 2 && stoppedWhile[T.CHANNEL] > 1, JSON.stringify(stoppedWhile));
  assert.deepEqual([...disputeRowsRead].sort(), [0, 1, 2], '停在第几行就记录读取了几行');
});

test('幂等冲突的行不占用拒付：同批真正对应的通道行照常入库，与行序无关', async (t) => {
  for (const reversed of [false, true]) {
    const env = environment(t);
    await importSheets(env, [dispute([disputeRow(), disputeRow({ 主对账ID: 'R-2', 公司主体: 'PPUS' }), disputeRow({ 主对账ID: 'R-3', 公司主体: 'PPUS' })]),
      channel([order('CH-1', 'R-1')])]);
    const rows = [order('CH-1', 'R-2'), order('CH-2', 'R-2', EMPTY_AMOUNT), order('CH-3', 'R-3')];
    const first = await importChannel(env, reversed ? [...rows].reverse() : rows);
    assert.deepEqual(first.counts, [2, 0, 0, 1], `reversed=${reversed}`);
    assert.match(first.of('CH-1')[0].description, /主体由“PPUK”变为“PPUS”/);
    assert.deepEqual(effectiveChannels(env), ['CH-1/PPUK/10/R-1', 'CH-2/PPUS/8/R-2', 'CH-3/PPUS/10/R-3']);
    assert.equal(env.rows("SELECT * FROM vcc_fin_op_channel_corrections WHERE idempotency_key = 'CH-2'").length, 2);
    assert.deepEqual((await importChannel(env, rows)).counts, [0, 2, 0, 1], '重导结果稳定');
  }
});

test('同批同键不同内容互相冲突时都不占用拒付', async (t) => {
  const cases = [
    { name: '都指向同一条拒付', rows: [order('CH-1', 'R-1'), order('CH-1', 'R-1', { MID: '9' }), order('CH-2', 'R-1')], expected: ['CH-2/PPUK/10/R-1'], counts: [1, 0, 0, 2] },
    { name: '分别指向两条拒付', rows: [order('CH-1', 'R-1'), order('CH-1', 'R-2'), order('CH-2', 'R-1'), order('CH-3', 'R-2')],
      expected: ['CH-2/PPUK/10/R-1', 'CH-3/PPUS/10/R-2'], counts: [2, 0, 0, 2] }
  ];
  for (const item of cases) {
    for (const reversed of [false, true]) {
      const env = environment(t);
      await importSheets(env, [dispute([disputeRow(), disputeRow({ 主对账ID: 'R-2', 公司主体: 'PPUS' })])]);
      const result = await importChannel(env, reversed ? [...item.rows].reverse() : item.rows);
      assert.deepEqual([result.counts, effectiveChannels(env)], [item.counts, item.expected], `${item.name} reversed=${reversed}`);
    }
  }
});

test('同一条拒付：重复行只跳过，另一渠道订单号的每一行都过滤且不留回填；重导时已入库的行不受影响', async (t) => {
  const env = environment(t);
  await importSheets(env, [dispute([disputeRow()])]);
  const first = await importChannel(env, [order('CH-1', 'R-1', EMPTY_AMOUNT), order('CH-1', 'R-1', EMPTY_AMOUNT),
    order('CH-2', 'R-1', EMPTY_AMOUNT), order('CH-2', 'R-1', EMPTY_AMOUNT)]);
  assert.deepEqual(first.counts, [1, 1, 2, 0]);
  assert.match(first.of('CH-2')[0].description, /拒付明细“R-1”已匹配同批渠道订单号“CH-1”/);
  assert.deepEqual(env.rows('SELECT DISTINCT idempotency_key FROM vcc_fin_op_channel_corrections'), [{ idempotency_key: 'CH-1' }]);
  // 另一渠道订单号排在前面：已入库的 CH-1 仍是幂等跳过，不会被写成“未导入”。
  const again = await importChannel(env, [order('CH-2', 'R-1'), order('CH-1', 'R-1', EMPTY_AMOUNT)]);
  assert.deepEqual(again.counts, [0, 1, 1, 0]);
  assert.match(again.of('CH-2')[0].description, /拒付明细“R-1”已匹配已导入的渠道订单号“CH-1”/);
  assert.deepEqual(effectiveChannels(env), ['CH-1/PPUK/8/R-1']);
});

test('库中旧行没有匹配记录、本批又指向该拒付：另一渠道订单号不入库，避免与旧行重复计入', async (t) => {
  for (const reversed of [false, true]) {
    const env = environment(t);
    await importSheets(env, [channel([order('CH-1', 'R-1')])], { noDisputeDeclared: true });
    await importSheets(env, [dispute([disputeRow()])], { month: '2026-07' });
    const rows = [order('CH-1', 'R-1'), order('CH-2', 'R-1')];
    const result = await importChannel(env, reversed ? [...rows].reverse() : rows, { noDisputeDeclared: true });
    assert.deepEqual(result.counts, [0, 0, 1, 1], `reversed=${reversed}`);
    assert.match(result.of('CH-2')[0].description, /拒付明细“R-1”在本批还对应此前已导入的渠道订单号“CH-1”，本行未导入，请核对是否重复/);
    assert.deepEqual(effectiveChannels(env), ['CH-1/PPHK/10/']);
  }
});

test('通道明细里没有计算结果的公式：逐行过滤，不填 PPHK 也不改取其他金额；有结果的照常', async (t) => {
  const env = environment(t);
  await importSheets(env, [dispute([disputeRow(), disputeRow({ 主对账ID: 'R-2' })])]);
  const formula = (f) => ({ t: 'n', f });
  const result = await importChannel(env, [
    order('CH-1', { t: 's', f: '"R-1"', v: 'R-1' }, EMPTY_AMOUNT),
    order('CH-2', formula('"R-2"'), EMPTY_AMOUNT),
    order('CH-3', formula('"R-2"'), { 通道名称: 'CITI', 交易币种: 'USD', 交易金额: '7' }),
    order('CH-4', 'X', { billdate: formula('DATE(2026,7,2)') }),
    order('CH-5', 'X', { 实际到账金额: formula('30+10') }),
    order('CH-6', 'X', { 结算币种: formula('"USD"') }),
    order('CH-7', 'X', { 主对账id: { t: 's', f: 'IF(1,"","")', v: '' } })
  ]);
  assert.deepEqual(result.counts, [2, 0, 5, 0]);
  for (const [key, field] of [['CH-2', '主对账id'], ['CH-3', '主对账id'], ['CH-4', 'billdate'], ['CH-5', '实际到账金额'], ['CH-6', '结算币种']]) {
    assert.match(result.of(key)[0].description, new RegExp(`^${field}是没有计算结果的公式`), key);
  }
  assert.deepEqual(effectiveChannels(env), ['CH-1/PPUK/8/R-1', 'CH-7/PPHK/10/']);
});

test('拒付预检：逻辑值、错误值、没有结果的公式、超精度金额都判不合规并给出行号', async (t) => {
  const env = environment(t);
  const detailOf = async (overrides) => {
    const plan = await inspectWorkbookImportPlan([writeSheets(env, [dispute([disputeRow(), disputeRow({ 主对账ID: 'R-2', ...overrides })])])]);
    const [source] = plan.sources;
    return [source.status, (source.diagnostics[0]?.detailLines || []).join('|')];
  };
  const bool = (v, f) => ({ t: 'b', v, ...(f ? { f } : {}) });
  for (const [overrides, message] of [
    [{ 实际到账金额: bool(false) }, /^第 3 行：实际到账金额是逻辑值/],
    [{ 实际到账金额: bool(true, '1=1') }, /^第 3 行：实际到账金额是逻辑值/],
    [{ 结算金额: bool(true) }, /结算金额是逻辑值/],
    [{ 公司主体: bool(true) }, /公司主体是逻辑值/],
    [{ BillDate: bool(true) }, /BillDate是逻辑值/],
    [{ 公司主体: { t: 'e', v: 43, w: '#GETTING_DATA' } }, /公司主体.*是 Excel 错误值/],
    [{ 公司主体: '#GETTING_DATA' }, /公司主体“#GETTING_DATA”是 Excel 错误值/],
    [{ 主对账ID: { t: 'n', f: '"R-2"' } }, /主对账ID是没有计算结果的公式/],
    [{ 公司主体: { t: 'n', f: '"PPUK"' } }, /公司主体是没有计算结果的公式/],
    [{ 实际到账金额: { t: 'n', f: '5+5' } }, /实际到账金额是没有计算结果的公式/],
    [{ 主对账ID: '#N/A' }, /主对账ID“#N\/A”是 Excel 错误值/],
    [{ 主对账ID: { t: 'e', v: 23, w: '#REF!' } }, /主对账ID“#REF!”是 Excel 错误值/],
    [{ BillDate: '06/31/2026' }, /BillDate“06\/31\/2026”无法解析为有效日期/],
    [{ BillDate: '2026年6月31日' }, /BillDate“2026年6月31日”无法解析为有效日期/],
    [{ 实际到账金额: '900000000000000.01' }, /实际到账金额超过 Excel 15 位有效数字限制/],
    [{ 实际到账金额: '4.350000000000000001' }, /实际到账金额最多支持 2 位小数/]
  ]) {
    const [status, detail] = await detailOf(overrides);
    assert.equal(status, 'invalid', JSON.stringify(overrides));
    assert.match(detail, message);
  }
  assert.deepEqual(await detailOf({ 实际到账金额: { t: 'n', f: '5+5', v: 10 } }), ['ready', ''], '有计算结果的公式照常');

  for (const BillDate of ['2026-06-12 00:00:00.0', '2026/6/12 8:00', '20260612', '2026年6月12日', { t: 'n', v: 46185.5 }, '2026-06-12T08:00:00+08:00']) {
    assert.deepEqual(await detailOf({ BillDate }), ['ready', ''], `合法写法 ${JSON.stringify(BillDate)}`);
  }

  // 整行都是没有结果的公式：不能当空行略过（否则对应通道行会静默填 PPHK）。
  const headers = ['主对账ID', '公司主体', 'BillDate', '结算币种', '结算金额', '实际到账金额', '渠道手续费'];
  const [status, detail] = await detailOf(Object.fromEntries(headers.map((header) => [header, { t: 'n', f: '"x"' }])));
  assert.equal(status, 'invalid');
  assert.match(detail, /^第 3 行：/);
  // 公式在非必填列也一样；算出空文本的公式仍按空行略过
  const onlyFee = (渠道手续费) => detailOf({ ...Object.fromEntries(headers.map((header) => [header, ''])), 渠道手续费 });
  assert.match((await onlyFee({ t: 'n', f: '5+5' }))[1], /^第 3 行：主对账ID不能为空/);
  assert.deepEqual(await onlyFee({ t: 's', f: 'IF(1,"","")', v: '' }), ['ready', '']);
});

test('主对账ID 末尾带回车换行时仍是同一个编号：不能绕过一对一，也不能重复导入拒付', async (t) => {
  const ID = '20260612#A#00000000000001';
  const env = environment(t);
  const result = await importSheets(env, [dispute([disputeRow({ 主对账ID: ID })]),
    channel([order('CH-1', ID, EMPTY_AMOUNT), order('CH-2', `${ID}\r\n`, EMPTY_AMOUNT)])]);
  assert.deepEqual(counts(result.byType[T.CHANNEL]).slice(2), [1, 0, 1, 0]);
  assert.deepEqual(effectiveChannels(env), [`CH-1/PPUK/8/${ID}`]);
  const again = await importSheets(env, [dispute([disputeRow({ 主对账ID: `${ID}\r\n`, 公司主体: 'PPUK\r\n', 结算币种: 'USD\r\n' })])]);
  assert.equal(again.byType[T.DISPUTE].status, 'all_skipped');
  const plan = await inspectWorkbookImportPlan([writeSheets(env, [dispute([disputeRow({ 主对账ID: ID }), disputeRow({ 主对账ID: `${ID}\r\n`, 公司主体: 'PPUS' })])])]);
  assert.equal(plan.sources[0].status, 'invalid', '同批同键不同内容');
});

test('内联分段文本：拒付预检拒绝，通道主对账id 过滤；不把其中一段当成金额或编号', async (t) => {
  const ExcelJS = require('exceljs');
  const env = environment(t);
  const { SOURCE_TYPES, getSourceDefinition } = require('../../../../src/backend/vcc-financial-op/definitions');
  const rich = (...parts) => ({ richText: parts.map((text, index) => ({ text, font: { bold: index === 0 } })) });
  const write = async (name, type, row) => {
    const filePath = path.join(env.dir, name);
    const book = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: filePath, useSharedStrings: false });
    const sheet = book.addWorksheet('Sheet1');
    const { headers } = getSourceDefinition(type);
    sheet.addRow([...headers]).commit();
    sheet.addRow(headers.map((header) => row[header] ?? '')).commit();
    await book.commit();
    return filePath;
  };
  const plan = await inspectWorkbookImportPlan([await write('拒付分段.xlsx', SOURCE_TYPES.DISPUTE, disputeRow({ 实际到账金额: rich('12', '3.45') }))]);
  assert.equal(plan.sources[0].status, 'invalid');
  assert.match(plan.sources[0].diagnostics[0].detailLines[0], /实际到账金额的文字分段设置了格式/);
  await importSheets(env, [dispute([disputeRow()])]);
  const channelFile = await write('通道分段.xlsx', SOURCE_TYPES.CHANNEL, channelRow({ 主对账id: rich('R', '-1') }));
  const record = (await importPaths(env, [channelFile])).byType[T.CHANNEL];
  assert.deepEqual(counts(record).slice(2), [0, 0, 1, 0]);
  // 回填来源只读到一段：123.45 不能按 3.45 计入
  const sourceFile = await write('清算分段.xlsx', SOURCE_TYPES.CHANNEL,
    channelRow({ 渠道订单号: 'CH-2', 主对账id: 'X', ...EMPTY_AMOUNT, 清算金额: rich('12', '3.45') }));
  assert.deepEqual(counts((await importPaths(env, [sourceFile])).byType[T.CHANNEL]).slice(2), [0, 0, 1, 0]);
  assert.deepEqual(effectiveChannels(env), []);
  // 字体里的 <family> 不是公式：空的富文本单元格按空值回填
  const emptyRich = { richText: [{ text: '', font: { name: 'Calibri', family: 2 } }] };
  const emptyFile = await write('空富文本.xlsx', SOURCE_TYPES.CHANNEL, channelRow({ 渠道订单号: 'CH-3', ...EMPTY_AMOUNT, 实际到账金额: emptyRich }));
  assert.deepEqual(counts((await importPaths(env, [emptyFile])).byType[T.CHANNEL]).slice(2), [1, 0, 0, 0]);
  assert.deepEqual(effectiveChannels(env), ['CH-3/PPUK/8/R-1']);

  // 结算金额只读到末段的空格：不参与计算，照常计入，不补也不留回填记录
  const kept = environment(t);
  await importSheets(kept, [dispute([disputeRow()])]);
  const settlementFile = await write('结算分段.xlsx', SOURCE_TYPES.CHANNEL, channelRow({ 结算金额: rich('900', ' ') }));
  assert.deepEqual(counts((await importPaths(kept, [settlementFile])).byType[T.CHANNEL]).slice(2), [1, 0, 0, 0]);
  assert.equal(kept.count('vcc_fin_op_channel_corrections'), 0);

  // 账单日期只读到后半段：12 月的行不能混进 2 月
  const december = await write('账单日期分段.xlsx', SOURCE_TYPES.CHANNEL,
    channelRow({ 渠道订单号: 'CH-4', 主对账id: '', 账单日期: rich('1', '2/25/2026'), billdate: '2026-12-25' }));
  const february = environment(t);
  assert.deepEqual(counts((await importPaths(february, [december], { targetMonth: '2026-02', noDisputeDeclared: true })).byType[T.CHANNEL]).slice(2), [0, 0, 1, 0]);
});

test('整行都是末段为空的分段文字：拒付预检列出该行，不当空行略过；各段都空的行仍是空行', async (t) => {
  const ExcelJS = require('exceljs');
  const env = environment(t);
  const { getSourceDefinition } = require('../../../../src/backend/vcc-financial-op/definitions');
  const { headers } = getSourceDefinition(T.DISPUTE);
  const inspect = async (name, wrap) => {
    const filePath = path.join(env.dir, name);
    const book = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: filePath, useSharedStrings: false });
    const sheet = book.addWorksheet('Sheet1');
    sheet.addRow([...headers]).commit();
    sheet.addRow(headers.map((header) => disputeRow()[header] ?? '')).commit();
    const second = disputeRow({ 主对账ID: 'R-2', 公司主体: 'PPUS' });
    sheet.addRow(headers.map((header) => (second[header] ? { richText: wrap(second[header]).map((text, index) => ({ text, font: { bold: index === 0 } })) } : null))).commit();
    await book.commit();
    return (await inspectWorkbookImportPlan([filePath])).sources[0];
  };
  const hidden = await inspect('末段为空.xlsx', (text) => [text, '']);
  assert.equal(hidden.status, 'invalid');
  assert.match(hidden.diagnostics[0].detailLines[0], /^第 3 行：主对账ID的文字分段设置了格式/);
  const blank = await inspect('各段都空.xlsx', () => ['', '']);
  assert.deepEqual([blank.status, blank.disputeRowCount], ['ready', 1]);
});

test('主对账ID：中间换行时拒付不能提交、通道过滤；共享字符串里字面的 _x000D_ 是另一个编号', async (t) => {
  const XLSX = require('xlsx');
  const { getSourceDefinition } = require('../../../../src/backend/vcc-financial-op/definitions');
  const env = environment(t);
  const ID = '20260612#A#00000000000001';
  const broken = ID.replace('#A#', '#A#\n');
  const plan = await inspectWorkbookImportPlan([writeSheets(env, [dispute([disputeRow({ 主对账ID: ID }), disputeRow({ 主对账ID: broken })])])]);
  assert.match(plan.sources[0].diagnostics[0].detailLines[0], /^第 3 行：主对账ID中间带有换行等看不见的字符/);
  const result = await importSheets(env, [dispute([disputeRow({ 主对账ID: ID })]),
    channel([order('CH-1', ID, EMPTY_AMOUNT), order('CH-2', broken, EMPTY_AMOUNT), order('CH-3', ID.replace('#A#', '#A#\r'), EMPTY_AMOUNT)])]);
  assert.deepEqual(counts(result.byType[T.CHANNEL]).slice(2), [1, 0, 2, 0]);
  assert.deepEqual(effectiveChannels(env), [`CH-1/PPUK/8/${ID}`]);

  // 共享字符串里字面的 _x000D_ 按 Excel 的写法存成 _x005F_x000D_（SheetJS 写出时不转义下划线，直接写转义后的文字）
  const { headers } = getSourceDefinition(T.CHANNEL);
  const row = order('CH-4', `${ID}_x005F_x000D_`);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([headers, headers.map((header) => row[header] ?? '')]), '通道');
  const shared = path.join(env.dir, '共享字符串.xlsx');
  XLSX.writeFile(book, shared, { bookSST: true });
  const record = (await importPaths(env, [shared])).byType[T.CHANNEL];
  assert.deepEqual([record.insertedCount, record.preprocess.matchedRowCount, record.preprocess.fallbackRowCount], [1, 0, 1], record.errorMessage);
});

test('拒付 BillDate：同一张表里有只能读成月/日/年的日期时，月日分不清的行列出行号并拒绝', async (t) => {
  const env = environment(t);
  const inspect = async (...dates) => (await inspectWorkbookImportPlan([writeSheets(env, [dispute(
    dates.map((BillDate, index) => disputeRow({ 主对账ID: `R-${index}`, BillDate })))])])).sources[0];
  const mixed = await inspect('06/12/2026', '2026-06-01', '06/13/2026', '06/06/2026', '7/1/2026');
  assert.equal(mixed.status, 'invalid');
  assert.deepEqual(mixed.diagnostics[0].detailLines.map((line) => line.slice(0, 31)),
    ['第 2 行：BillDate“06/12/2026”分不清月和日', '第 6 行：BillDate“7/1/2026”分不清月和日（'].map((line) => line.slice(0, 31)));
  assert.match(mixed.diagnostics[0].detailLines[0], /第 4 行“06\/13\/2026”是月\/日\/年/);
  // 分不清月日的行内容也不可靠：不再与同编号的行比对，同一行只算一次；其余行照常比对
  const repeated = async (...rows) => (await inspectWorkbookImportPlan([writeSheets(env, [dispute(rows.map(([主对账ID, BillDate]) => disputeRow({ 主对账ID, BillDate })))])])).sources[0].diagnostics[0];
  // 不带分隔符的八位写法（06122026）按年份在前读不通时同样先按日/月/年读，一样分不清
  for (const ambiguous of ['06/12/2026', '06.12.26', '06122026', '06122026 08:00:00']) {
    for (const rows of [[['R-1', '06/13/2026'], ['R-1', ambiguous], ['R-1', '2026-06-13']], [['R-2', '06/13/2026'], ['R-1', ambiguous], ['R-1', '2026-06-01']]]) {
      const { message, detailLines } = await repeated(...rows);
      assert.match(message, /拒付明细有 1 行不合规/, ambiguous);
      assert.deepEqual(detailLines.map((line) => line.split('（')[0]), [`第 3 行：BillDate“${ambiguous}”分不清月和日`]);
    }
  }
  // 八位日期存成数值会丢掉前导零（1122026 按 00000000 显示成 01122026），按日期序号读成 4971 年：不是 2000～2099 年的日期都不合规
  const padded = { t: 'n', v: 1122026, z: '00000000' };
  for (const [date, shown] of [[padded, '1122026'], ['1122026', '1122026'], ['06122100', '06122100'], ['2100-01-01', '2100-01-01'], [{ t: 'n', v: 1226 }, '1226'], ['1999-12-31', '1999-12-31']]) {
    const { message, detailLines } = await repeated(['R-1', date], ['R-2', '2026-01-13']);
    assert.match(message, /拒付明细有 1 行不合规/, shown);
    assert.deepEqual(detailLines, [`第 2 行：BillDate“${shown}”无法解析为有效日期（须是 2000～2099 年的日期）`]);
  }
  // 写了年、月、日的只认「2026年6月12日」：06月12日-2026 不能按日/月/年读成 12 月 6 日，13月06日-2026 也不能换成 6 月 13 日
  for (const date of ['06月12日-2026', '13月06日-2026', '6月12日', '2026年6月12号', '12日06月2026年', '2026 年 6 月 12 日']) {
    const { message, detailLines } = await repeated(['R-1', date], ['R-2', '06/13/2026']);
    assert.match(message, /拒付明细有 1 行不合规/, date);
    assert.deepEqual(detailLines, [`第 2 行：BillDate“${date}”无法解析为有效日期（写了年、月、日的只认 2026年6月12日 这种写法，请改为 2026-06-12）`]);
  }
  const compact = await repeated(['R-1', '06/12/2026'], ['R-2', '06132026'], ['R-3', '20260612']);
  assert.match(compact.message, /拒付明细有 2 行不合规/, '只能读成月/日/年的八位日期也说明这张表是月在前；年份在前的不受影响');
  assert.deepEqual(compact.detailLines.map((line) => line.split('（')[0]), ['第 3 行：BillDate“06132026”无法解析为有效日期', '第 2 行：BillDate“06/12/2026”分不清月和日']);
  const conflicting = await repeated(['R-1', '06/13/2026'], ['R-1', '06/12/2026'], ['R-1', '06/14/2026']);
  assert.match(conflicting.message, /拒付明细有 2 行不合规/);
  assert.match(conflicting.detailLines[0], /^第 4 行：主对账ID“R-1”与 .* 第 2 行 相同，但主体、日期、币种或金额不一致/);
  // 整张表都能按日/月/年读时没有分不清的行：同编号、日期不同仍然报冲突
  const dayFirst = await repeated(['R-1', '12/06/2026'], ['R-1', '11/06/2026'], ['R-2', '10/06/2026']);
  assert.match(dayFirst.message, /拒付明细有 1 行不合规/);
  assert.match(dayFirst.detailLines[0], /^第 3 行：主对账ID“R-1”与 .* 第 2 行 相同，但主体、日期、币种或金额不一致/);
  for (const dates of [['12/06/2026', '13/06/2026'], [{ t: 'n', v: 46034 }, { t: 'n', v: 46035.5 }], ['2000-01-01', '2099-12-31'], ['06/13/2026', '06/30/2026'], ['06/12/2026', '2026-06-13'], ['12062026', '13062026'], ['06/13/2026', '20260612'],
    ['2026-06-12 08:05:09 +0800', '2026-06-12 08:05:09 UTC'], ['2026年6月12日', '2026年06月13日']]) {
    assert.equal((await inspect(...dates)).status, 'ready', dates.join('、'));
  }
});

test('拒付 BillDate 的严格解析不影响原有日期列：不存在的日期、其他年份照旧读出，已导入数据的重导判重不变', () => {
  for (const [value, loose] of [['06/31/2026', '2026-07-01'], ['2100-01-01', '2100-01-01'], ['1122026', '4971-12-31'], ['06月12日-2026', '2026-12-06']]) {
    assert.deepEqual([normalizeDate(value), normalizeDate(value, { strict: true })], [loose, null], value);
  }
  assert.equal(normalizeDate('2026年6月12日', { strict: true }), '2026-06-12');
});

test('拒付明细里带零宽字符的编号、主体、币种与金额按看得见的文字入库', async (t) => {
  const env = environment(t);
  const zw = '\u200b';
  const result = await importSheets(env, [
    dispute([disputeRow({ 主对账ID: `R-1${zw}`, 公司主体: `PPUK${zw}`, 结算币种: `USD${zw}`, 实际到账金额: `10${zw}` })]),
    channel([order('CH-1', `${zw}R-1`, EMPTY_AMOUNT)])
  ]);
  assert.equal(result.byType[T.CHANNEL].preprocess.matchedRowCount, 1);
  assert.deepEqual(effectiveChannels(env), [`CH-1/PPUK/8/R-1`]);
  assert.deepEqual(env.rows('SELECT main_recon_id, subject, settlement_currency, received_amount FROM vcc_fin_op_dispute_rows'),
    [{ main_recon_id: 'R-1', subject: 'PPUK', settlement_currency: 'USD', received_amount: '10' }]);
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
  assert.deepEqual(env.rows('SELECT source_type, status, raw_count, rolled_back_count FROM vcc_fin_op_import_records ORDER BY id'), [
    { source_type: T.DISPUTE, status: 'failed_validation', raw_count: 1, rolled_back_count: 1 },
    { source_type: T.CHANNEL, status: 'failed_validation', raw_count: 0, rolled_back_count: 0 }
  ]);
});
