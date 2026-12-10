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
//   真实 DOM / 生产样式下的同一行布局、校验与写入另由 scripts/renderer-lifecycle/fixtures/refund-backfill-settings.js 覆盖。
describe('退款订单回填设置：日期差额边界', () => {
  test('仅退款场景改标题为「退款订单回填设置」，默认标题保持「请选择适用的银行渠道」', () => {
    assert.ok(dialogBody.includes('data-role="manager-title">请选择适用的银行渠道</div>'));
    assert.match(
      dialogBody,
      /if\s*\(isRefundScenario\s*&&\s*refundFuzzyRow\)\s*\{\s*if\s*\(managerTitle\)\s*managerTitle\.textContent\s*=\s*'退款订单回填设置'/
    );
  });

  test('输入框与模糊匹配勾选框同在退款行内，默认 21、范围 0–999', () => {
    const row = dialogBody.slice(
      dialogBody.indexOf('data-role="refund-fuzzy-row"'),
      dialogBody.indexOf('data-role="refund-s4-tolerance-error"')
    );
    assert.ok(row.includes('银行 BillDate 比退款 valueDate日期差额边界'));
    assert.ok(row.includes('data-field="refund-s4-tolerance-days" value="21"'));
    assert.ok(row.includes('min="0" max="999" step="1"'));
    assert.ok(row.indexOf('refund-s4-tolerance-days') < row.indexOf('bank-payment-serial-fuzzy-enabled'), '天数在左、勾选框在右');
    assert.match(source, /const REFUND_S4_TOLERANCE_DEFAULT_DAYS = 21;/);
    assert.match(source, /const REFUND_S4_TOLERANCE_MIN_DAYS = 0;/);
    assert.match(source, /const REFUND_S4_TOLERANCE_MAX_DAYS = 999;/);
  });

  test('保存时先校验天数再发任何保存请求，并与模糊匹配开关同次浅合并写入', () => {
    const saveBody = dialogBody.slice(dialogBody.indexOf('[data-action="save"]\').addEventListener'));
    const validateAt = saveBody.indexOf("'日期差额边界必须是 0–999 的整数'");
    assert.ok(validateAt > 0, '应有天数校验提示');
    assert.ok(validateAt < saveBody.indexOf('scenarioCommands.scenarios.setApplicableChannels('), '校验在写适用渠道之前');
    assert.ok(validateAt < saveBody.indexOf('scenarioCommands.scenarios.update('), '校验在写场景之前');
    assert.match(
      saveBody,
      /if\s*\(isRefundScenario\s*&&\s*bankPaymentSerialFuzzyMatchEnabled\s*!==\s*null\)\s*\{\s*updateFields\.config\s*=\s*\{\s*\.\.\.\(cachedConfig\s*\|\|\s*\{\}\)\s*\};\s*updateFields\.config\.bankPaymentSerialFuzzyMatchEnabled\s*=\s*bankPaymentSerialFuzzyMatchEnabled;\s*if\s*\(refundS4ToleranceDays\s*!==\s*null\)\s*updateFields\.config\.s4ToleranceDays\s*=\s*refundS4ToleranceDays;/
    );
  });

  test('渲染端默认值与范围和主进程常量一致', () => {
    const { REFUND_BACKFILL_FIELD_MAP } = require('../../src/constants/refund-backfill-fields');
    const read = (name) => Number(source.match(new RegExp(`const ${name} = (\\d+);`))[1]);
    assert.equal(read('REFUND_S4_TOLERANCE_DEFAULT_DAYS'), REFUND_BACKFILL_FIELD_MAP.s4.toleranceDays);
    assert.equal(read('REFUND_S4_TOLERANCE_MIN_DAYS'), REFUND_BACKFILL_FIELD_MAP.s4.minToleranceDays);
    assert.equal(read('REFUND_S4_TOLERANCE_MAX_DAYS'), REFUND_BACKFILL_FIELD_MAP.s4.maxToleranceDays);
  });
});
