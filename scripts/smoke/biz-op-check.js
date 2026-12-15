// v3.2.30：业务OP校验 smoke
//   资金口径（容差边界、区间端点、金额不经浮点）与目录表的替换粒度，数据全部合成。
//   细分用例见 tests/unit/backend/biz-op-check/ 与 tests/unit/main-process/biz-op-check-service.test.js；
//   真实 xlsx 的导入 → 运行 → 导出见 scripts/integration/biz-op-check-pipeline.js。

'use strict';

const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');

const { OP_HEADERS, FLOW_HEADERS, RESULT_HEADERS } = require('../../src/backend/biz-op-check/definitions');
const { computeKey, intervalDates, reasonCodes } = require('../../src/backend/biz-op-check/compute');
const { ensureBizOpCheckSupport } = require('../../src/backend/database/migrations');
const { createBizOpCheckRepository } = require('../../src/backend/database/biz-op-check-repository');

const op = (balance) => ({ bu_display: 'BU-A', end_balance: balance, entity: '主体A', customer_no: 'C1', account_type: '客资' });
const flow = (incoming, outgoing) => ({ bu_display: 'BU-A', incoming, outgoing });
const range = { startDate: '2026-08-08', endDate: '2026-08-10' };
const compute = (start, end, flows = []) => computeKey({ account: '001', currency: 'USD', start: [op(start)], end: [op(end)], flows }, range);

function runBizOpCheckSmokeTests() {
  let count = 0;
  const check = (label, actual, expected) => {
    count += 1;
    assert.deepStrictEqual(actual, expected, `[biz-op-check] ${label}`);
  };

  // B1：三张表的列数与关键列。
  check('B1.1 OP 23 列', [OP_HEADERS.length, OP_HEADERS[0], OP_HEADERS[11]], [23, 'Billdate', '期末余额']);
  check('B1.2 流水 28 列', FLOW_HEADERS.length, 28);
  check('B1.3 结果 19 列', [RESULT_HEADERS.length, RESULT_HEADERS[18]], [19, '异常说明']);

  // B2：区间 (S,E]：不含起始日的流水，含终止日的流水。
  check('B2.1 区间日期', intervalDates('2026-08-08', '2026-08-10'), ['2026-08-09', '2026-08-10']);
  check('B2.2 跨月', intervalDates('2026-08-31', '2026-09-01'), ['2026-09-01']);
  assert.throws(() => intervalDates('2026-08-10', '2026-08-10'), (error) => error.code === 'BIZOP_INTERVAL_INVALID');
  count += 1;

  // B3：差额绝对值 > 0.01 才算金额不平；容差边界上不算。
  check('B3.1 差 0.01 不算', reasonCodes(compute('1000', '1000.01').reasonBits), []);
  check('B3.2 差 0.011 算', reasonCodes(compute('1000', '1000.011').reasonBits), ['AMOUNT_MISMATCH']);
  check('B3.3 差 -0.01 不算', reasonCodes(compute('1000', '999.99').reasonBits), []);
  const balanced = compute('1000', '1100', [flow('150', '50')]);
  check('B3.4 入 − 出 与余额变动相等', [balanced.values.slice(10, 15), balanced.values[17], balanced.values[18]],
    [['150', '50', '100', '1000', '0'], '金额相等', null]);
  // 浮点下 0.1 + 0.2 ≠ 0.3：这里必须精确相等。
  check('B3.5 不经浮点', compute('0', '0.3', [flow('0.1', '0'), flow('0.2', '0')]).values.slice(10, 15),
    ['0.3', '0', '0.3', '0', '0']);

  // B4：迁移可重复执行；同一（类型，日期，BU）整体替换，其他 BU 保留。
  const db = new DatabaseSync(':memory:');
  try {
    ensureBizOpCheckSupport(db);
    ensureBizOpCheckSupport(db);
    const catalog = createBizOpCheckRepository(db);
    const entry = (bu, file) => ({ kind: 'OP', dataDate: '2026-08-08', buKey: bu.toLowerCase(), buDisplay: bu, rowCount: 1, keyCount: 1,
      sources: [{ name: `${file}.xlsx`, sha256: file }], sourceDigest: file, fileRelPath: `datasets/${file}.sqlite` });
    catalog.replaceDatasets([entry('BU-A', 'a1'), entry('BU-B', 'b1')], '2026-08-11T00:00:00.000Z');
    const replaced = catalog.replaceDatasets([entry('BU-A', 'a2')], '2026-08-12T00:00:00.000Z');
    check('B4.1 被替换的文件交给调用方删除', replaced.replacedFiles, ['datasets/a1.sqlite']);
    check('B4.2 其他 BU 保留', catalog.listDatasets().map((item) => [item.buDisplay, item.sourceDigest]), [['BU-A', 'a2'], ['BU-B', 'b1']]);
  } finally {
    db.close();
  }

  console.log(`[biz-op-check] ${count}/${count} smoke tests passed`);
}

module.exports = { runBizOpCheckSmokeTests };
