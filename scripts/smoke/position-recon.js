// v3.2.34：平盘订单销账处理 smoke
//   资金口径（轧平、层序、同订单类型内配对、只有未处理的行参与、关联ID 取值）与批次序号，数据全部合成。
//   细分用例见 tests/unit/backend/position-recon/ 与 tests/unit/main-process/position-recon-service.test.js；
//   真实 xlsx 的导入 → 运行 → 调整 → 确认 → 导出见 scripts/integration/position-recon-pipeline.js。

'use strict';

const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');

const {
  WRITEOFF_HEADERS, STATEMENT_HEADERS, REPAIR_HEADERS, MATCHING_EXTRA_HEADERS, PENDING_AUX_HEADERS, HIT, batchNo
} = require('../../src/backend/position-recon/definitions');
const { buildRowView, pairRows } = require('../../src/backend/position-recon/pairing');
const { normalizeConfig } = require('../../src/backend/position-recon/match-rules');
const { ensurePositionReconSupport } = require('../../src/backend/database/migrations');
const { createPositionReconRepository } = require('../../src/backend/database/position-recon-repository');

function runPositionReconSmokeTests() {
  let count = 0;
  const check = (label, actual, expected) => {
    count += 1;
    assert.deepStrictEqual(actual, expected, `[position-recon] ${label}`);
  };
  let seq = 0;
  // 默认：JPM-US 的未处理平盘交易单，卖 USD 100 买 EUR 92。
  const row = (values = {}) => {
    seq += 1;
    const cells = { 业务主键: `K${seq}`, 账单日期: '2026-12-01', 订单类型: '平盘交易单', 处理结果: '未处理', 订单号: `O${seq}`,
      换汇渠道: 'JPM-US', 卖出币种: 'USD', 卖出金额: '100', 买入币种: 'EUR', 买入金额: '92', ...values };
    return buildRowView({ seq, cells: WRITEOFF_HEADERS.map((header) => cells[header] ?? null) });
  };
  const reverse = (values = {}) => row({ 卖出币种: 'EUR', 卖出金额: '92', 买入币种: 'USD', 买入金额: '100', ...values });
  const pair = (rows, config) => { seq = 0; return pairRows(rows, { config: normalizeConfig(config) }); };
  const hits = (result) => [...result.outcomes.entries()].sort((a, b) => a[0] - b[0]).map(([key, value]) => [key, value.hit, value.rule, value.linkId]);

  // P1：各表列数与关键列。
  check('P1.1 销账表 24 列', [WRITEOFF_HEADERS.length, WRITEOFF_HEADERS[0], WRITEOFF_HEADERS[6], WRITEOFF_HEADERS[10]], [24, '业务主键', '销账类型', '关联ID']);
  check('P1.2 对账单 31 列、修复表 27 列', [STATEMENT_HEADERS.length, REPAIR_HEADERS.length], [31, 27]);
  check('P1.3 匹配表新增 8 列', [...MATCHING_EXTRA_HEADERS],
    ['对账批次', '销账处理状态', '销账命中类型', '结果确认状态', '修复状态', '修复后主对账ID', '匹配命中类型', '匹配主对账ID']);
  check('P1.4 待确认表辅助列', [...PENDING_AUX_HEADERS], ['命中类型', '命中规则', '配对序号', '备注', '扩展信息', '对账单匹配行数']);
  check('P1.5 批次号', batchNo('2026-12', 3), '2026-12v3');

  // P2：轧平 = 买卖方向相反互抵；同方向、金额差一分都不算。
  seq = 0;
  check('P2.1 相反互抵 → 模糊命中，关联ID 取靠前一行的业务主键', hits(pair([row(), reverse()])),
    [[1, HIT.FUZZY, 'fuzzy', 'K1'], [2, HIT.FUZZY, 'fuzzy', 'K1']]);
  check('P2.2 同方向不算', pair([row(), row()]).outcomes.size, 0);
  check('P2.3 差一分不算', pair([row(), reverse({ 买入金额: '100.01' })]).outcomes.size, 0);
  check('P2.4 金额写法不同按数值相等', pair([row({ 卖出金额: '1,000.50' }), reverse({ 买入金额: '1000.5' })]).outcomes.size, 2);

  // P3：精准先于模糊；同订单类型内配对；只有未处理的行参与；一行只命中一次。
  check('P3.1 关联原单号指向的那一行优先于行序更靠前的候选', hits(pair([row(), reverse(), reverse({ 关联原单号: 'O1' })])),
    [[1, HIT.PRECISE, 'origin', 'K1'], [3, HIT.PRECISE, 'origin', 'K1']]);
  check('P3.2 订单类型不同不配对', pair([row(), reverse({ 订单类型: '渠道账单' })]).outcomes.size, 0);
  check('P3.3 换汇渠道不同不配对', pair([row(), reverse({ 换汇渠道: 'CITI-SG' })]).outcomes.size, 0);
  const processed = pair([row(), reverse({ 处理结果: '已处理' })]);
  check('P3.4 已处理的行不参与', [processed.outcomes.size, processed.stats.participated, processed.stats.missed], [0, 1, 1]);
  check('P3.5 一行只命中一次', hits(pair([row(), reverse(), reverse()])).map((item) => item[0]), [1, 2]);

  // P4：日期差额边界只约束模糊命中；关联ID 可改取订单号。
  const far = () => [row(), reverse({ 账单日期: '2026-12-05' })];
  const general = (extra) => ({ general: { fuzzy: { dateTolerance: 3 }, ...extra } });
  check('P4.1 相差 4 天超出边界 3', pair(far(), general()).outcomes.size, 0);
  check('P4.2 留空不限', pair(far()).outcomes.size, 2);
  check('P4.3 关联ID 取订单号', hits(pair([row(), reverse()], { general: { backfill: { 平盘交易单: { linkIdField: '订单号' } } } })).map((item) => item[3]),
    ['O1', 'O1']);

  // P5：迁移可重复执行；批次序号须正好是下一个。
  const db = new DatabaseSync(':memory:');
  try {
    ensurePositionReconSupport(db);
    ensurePositionReconSupport(db);
    const catalog = createPositionReconRepository(db);
    const entry = (version) => ({ period: '2026-12', version, batchNo: batchNo('2026-12', version), channels: ['JPM-US'], stats: {}, inputFingerprint: 'f',
      inputs: [], fileRelPath: `batches/${version}.sqlite` });
    check('P5.1 首个批次', catalog.confirmBatch(entry(1), '2026-12-21T00:00:00.000Z').batch.batchNo, '2026-12v1');
    assert.throws(() => catalog.confirmBatch(entry(1), '2026-12-21T00:00:01.000Z'), /批次序号已变化/);
    count += 1;
    check('P5.2 序号递增', [catalog.nextVersion('2026-12'), catalog.listBatches().length], [2, 1]);
  } finally {
    db.close();
  }

  console.log(`[position-recon] ${count}/${count} smoke tests passed`);
}

module.exports = { runPositionReconSmokeTests };
