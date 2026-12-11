'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'renderer', 'dialogs', 'scenarios.js'), 'utf8');
const start = source.indexOf('function createBuiltinFixedChannelManageDialog(scenarioId)');
const end = source.indexOf('function createCopyScenarioDialog(', start);
assert.ok(start >= 0 && end > start, '应能定位自带场景管理弹窗');
const dialogBody = source.slice(start, end);

describe('退款流水号模糊匹配场景配置', () => {
  test('仅退款场景显示左下角勾选框，老配置默认不勾选', () => {
    assert.ok(dialogBody.includes('银行打款流水号模糊匹配'));
    assert.ok(dialogBody.includes('data-field="bank-payment-serial-fuzzy-enabled"'));
    assert.match(
      dialogBody,
      /isRefundScenario\s*=\s*cachedConfig\.subCategory\s*===\s*'refund-order-backfill'/
    );
    assert.match(
      dialogBody,
      /refundFuzzyCheck\.checked\s*=\s*cachedConfig\.bankPaymentSerialFuzzyMatchEnabled\s*===\s*true/
    );
  });

  test('保存时基于完整 config 浅合并，仅覆盖退款开关', () => {
    assert.match(
      dialogBody,
      /bankPaymentSerialFuzzyMatchEnabled\s*=\s*refundFuzzyCheck\.checked\s*===\s*true/
    );
    assert.match(
      dialogBody,
      /if\s*\(isRefundScenario\s*&&\s*bankPaymentSerialFuzzyMatchEnabled\s*!==\s*null\)[\s\S]*?updateFields\.config\s*=\s*\{\s*\.\.\.\(cachedConfig\s*\|\|\s*\{\}\)\s*\}/
    );
    assert.ok(
      dialogBody.includes('updateFields.config.bankPaymentSerialFuzzyMatchEnabled = bankPaymentSerialFuzzyMatchEnabled')
    );
  });

  test('非退款场景不写该配置，Payment 既有浅合并分支保留', () => {
    assert.ok(dialogBody.includes('if (isPaymentScenario && (reconSourceMid !== null || paymentOfflineBackfill))'));
    assert.ok(dialogBody.includes('if (isRefundScenario && bankPaymentSerialFuzzyMatchEnabled !== null)'));
  });
});

// v3.2.27：退款订单回填设置——标题 + S4 日期差额边界（0–999 整数，默认 21，点保存才落库）。
//   标题、同一行布局、校验先于保存请求与浅合并写入，由 scripts/renderer-lifecycle/fixtures/refund-backfill-settings.js
//   在真实 DOM / 生产样式下点击断言；这里只守渲染端与主进程两份常量不漂移。
describe('退款订单回填设置：日期差额边界', () => {
  test('渲染端默认值与范围和主进程常量一致', () => {
    const { REFUND_BACKFILL_FIELD_MAP } = require('../../src/constants/refund-backfill-fields');
    const read = (name) => Number(source.match(new RegExp(`const ${name} = (\\d+);`))[1]);
    assert.equal(read('REFUND_S4_TOLERANCE_DEFAULT_DAYS'), REFUND_BACKFILL_FIELD_MAP.s4.toleranceDays);
    assert.equal(read('REFUND_S4_TOLERANCE_MIN_DAYS'), REFUND_BACKFILL_FIELD_MAP.s4.minToleranceDays);
    assert.equal(read('REFUND_S4_TOLERANCE_MAX_DAYS'), REFUND_BACKFILL_FIELD_MAP.s4.maxToleranceDays);
  });
});

// v3.2.28：精准命中设置 · 根据特征值匹配。弹窗交互（显隐、对齐、校验零写入、落库形状、删除保护、写失败重读）
//   由 scripts/renderer-lifecycle/fixtures/refund-backfill-settings.js 在真实 DOM / 生产样式下点击断言；
//   这里守渲染端常量与主进程 / 网银账单特征值两份口径不漂移，以及父弹窗保存时的浅合并写入。
describe('退款订单回填设置：根据特征值匹配', () => {
  // 数组 / 对象常量截取源码求值；分隔符选项引用了部分值键常量，求值时按源码里的值传入。
  //   Windows 检出可能是 CRLF 行尾（core.autocrlf），两种行尾都要能定位。
  const literal = (name, text = source) => {
    const match = text.match(new RegExp(`const ${name} = (Object\\.freeze\\([\\s\\S]*?\\));\\r?\\n`));
    assert.ok(match, `应能定位 ${name}`);
    return new Function('REFUND_FEATURE_PARTIAL_SEPARATOR', `return ${match[1]};`)(scalar('REFUND_FEATURE_PARTIAL_SEPARATOR'));
  };
  const scalar = (name) => {
    const match = source.match(new RegExp(`const ${name} = ('[^']*'|\\d+);`));
    assert.ok(match, `应能定位 ${name}`);
    return new Function(`return ${match[1]};`)();
  };

  test('入金字段、比较方式、部分值键与起始位上限和主进程常量一致', () => {
    const { REFUND_BACKFILL_FIELD_MAP } = require('../../src/constants/refund-backfill-fields');
    const fv = REFUND_BACKFILL_FIELD_MAP.featureValue;
    assert.deepEqual(literal('REFUND_FEATURE_DEPOSIT_FIELDS'), [...fv.depositFields]);
    assert.deepEqual(literal('REFUND_FEATURE_OPERATORS'), [...fv.operators]);
    assert.equal(scalar('REFUND_FEATURE_PARTIAL_SEPARATOR'), fv.partialSeparator);
    assert.equal(scalar('REFUND_FEATURE_PARTIAL_START_MAX'), fv.partialStartMax);
  });

  test('源码为 CRLF 行尾（Windows 检出）时同样能定位常量', () => {
    const crlf = source.replace(/\r?\n/g, '\r\n');
    for (const name of ['REFUND_FEATURE_DEPOSIT_FIELDS', 'REFUND_FEATURE_OPERATORS', 'REFUND_FEATURE_SPLITTERS', 'REFUND_FEATURE_SEPARATOR_OPTIONS']) {
      assert.deepEqual(literal(name, crlf), literal(name), name);
    }
  });

  test('拆分分隔符、条件上限、名称上限和网银账单特征值一致；部分值选项排在最后', () => {
    const {
      FEATURE_FILTER_SEPARATOR_LABELS,
      FEATURE_FILTER_MAX_LENGTH,
      FEATURE_FILTER_NAME_MAX_LENGTH
    } = require('../../src/backend/file-service/feature-filter');
    const backendKeys = Object.keys(FEATURE_FILTER_SEPARATOR_LABELS);
    assert.deepEqual(Object.keys(literal('REFUND_FEATURE_SPLITTERS')), backendKeys);
    const options = literal('REFUND_FEATURE_SEPARATOR_OPTIONS');
    assert.deepEqual(options.map((option) => option.value), [...backendKeys, 'partial']);
    for (const option of options.slice(1, -1)) {
      assert.equal(option.label, FEATURE_FILTER_SEPARATOR_LABELS[option.value], option.value);
    }
    assert.equal(options.at(-1).label, '取筛选字段的部分值作为特征值');
    assert.equal(scalar('REFUND_FEATURE_COUNT_MAX'), FEATURE_FILTER_MAX_LENGTH);
    assert.equal(scalar('REFUND_FEATURE_NAME_MAX_LENGTH'), FEATURE_FILTER_NAME_MAX_LENGTH);
  });

  test('父弹窗保存：勾选状态在退款浅合并分支内写入，老配置默认不勾选', () => {
    assert.ok(dialogBody.includes('data-field="refund-feature-match-enabled"'));
    assert.match(dialogBody, /\.checked\s*=\s*cachedConfig\.featureValueMatchEnabled\s*===\s*true/);
    const branchStart = dialogBody.indexOf('if (isRefundScenario && bankPaymentSerialFuzzyMatchEnabled !== null) {');
    const branchEnd = dialogBody.indexOf('const priorityResult = await scenarioCommands.scenarios.update(scenarioId, updateFields);', branchStart);
    assert.ok(branchStart >= 0 && branchEnd > branchStart, '应能定位退款浅合并分支');
    const branch = dialogBody.slice(branchStart, branchEnd);
    assert.match(branch, /updateFields\.config\s*=\s*\{\s*\.\.\.\(cachedConfig\s*\|\|\s*\{\}\)\s*\}/);
    assert.ok(branch.includes('updateFields.config.featureValueMatchEnabled = refundFeatureMatchEnabled'));
  });
});
