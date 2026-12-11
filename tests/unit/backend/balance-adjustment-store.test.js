const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  getBalanceAdjustmentFilePath,
  readBalanceAdjustments,
  readBalanceAdjustmentsStrict,
  isStorableAdjustmentValue,
  writeBalanceAdjustments,
  resolveBalanceAdjustment
} = require('../../../src/backend/balance-adjustment-store');

let tmpRoot;

test.beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'balance-adj-test-'));
});

test.afterEach(() => {
  if (tmpRoot) { fs.rmSync(tmpRoot, { recursive: true, force: true }); tmpRoot = null; }
});

// ========================================================================
// readBalanceAdjustments
// ========================================================================

test.describe('readBalanceAdjustments', () => {
  test('文件不存在 → 空数组', () => {
    assert.deepEqual(readBalanceAdjustments(tmpRoot, 'DB'), []);
  });

  test('合法 JSON → 反序列化', () => {
    writeBalanceAdjustments(tmpRoot, 'DB', [
      { merchantId: 'M001', currency: 'CNY', effectiveDate: '2026-05-22', adjustmentValue: 100.5 }
    ]);
    const r = readBalanceAdjustments(tmpRoot, 'DB');
    assert.equal(r.length, 1);
    assert.equal(r[0].merchantId, 'M001');
    assert.equal(r[0].adjustmentValue, 100.5);
  });

  test('过滤无效行（缺 merchantId / effectiveDate / adjustmentValue）', () => {
    writeBalanceAdjustments(tmpRoot, 'DB', [
      { merchantId: 'M001', currency: 'CNY', effectiveDate: '2026-05-22', adjustmentValue: 100 },
      // 写后被 normalize；下面手动写入非法行
    ]);
    // 直接写入非法 JSON 测试 read 过滤
    const filePath = path.join(tmpRoot, 'balance-adjustments', 'DB.json');
    fs.writeFileSync(filePath, JSON.stringify([
      { merchantId: '', currency: '', effectiveDate: '2026-05-22', adjustmentValue: 100 },
      { merchantId: 'M002', currency: '', effectiveDate: '', adjustmentValue: 100 },
      { merchantId: 'M003', currency: '', effectiveDate: '2026-05-22', adjustmentValue: null },
      { merchantId: 'M004', currency: '', effectiveDate: '2026-05-22', adjustmentValue: 50 }
    ]));
    const r = readBalanceAdjustments(tmpRoot, 'DB');
    assert.equal(r.length, 1);
    assert.equal(r[0].merchantId, 'M004');
  });

  test('文件损坏 → 空数组（不抛错）', () => {
    const filePath = path.join(tmpRoot, 'balance-adjustments', 'DB.json');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{bad json');
    assert.deepEqual(readBalanceAdjustments(tmpRoot, 'DB'), []);
  });

  test('非数组 → 空数组', () => {
    const filePath = path.join(tmpRoot, 'balance-adjustments', 'DB.json');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{}');
    assert.deepEqual(readBalanceAdjustments(tmpRoot, 'DB'), []);
  });
});

// ========================================================================
// writeBalanceAdjustments
// ========================================================================

test.describe('writeBalanceAdjustments', () => {
  test('正常写入 + 自动创建目录', () => {
    writeBalanceAdjustments(tmpRoot, 'HSBC', [
      { merchantId: 'M001', currency: 'CNY', effectiveDate: '2026-05-22', adjustmentValue: 100 }
    ]);
    const r = readBalanceAdjustments(tmpRoot, 'HSBC');
    assert.equal(r.length, 1);
  });

  test('日期格式归一：2026/5/22 → 2026-05-22', () => {
    writeBalanceAdjustments(tmpRoot, 'HSBC', [
      { merchantId: 'M001', currency: 'CNY', effectiveDate: '2026/5/22', adjustmentValue: 100 }
    ]);
    const r = readBalanceAdjustments(tmpRoot, 'HSBC');
    assert.equal(r[0].effectiveDate, '2026-05-22');
  });

  test('updatedAt 自动写入当前时间', () => {
    writeBalanceAdjustments(tmpRoot, 'HSBC', [
      { merchantId: 'M001', currency: 'CNY', effectiveDate: '2026-05-22', adjustmentValue: 100 }
    ]);
    const r = readBalanceAdjustments(tmpRoot, 'HSBC');
    assert.ok(r[0].updatedAt.length > 0);
  });

  test('文件名 sanitize：剥非法字符（/）', () => {
    writeBalanceAdjustments(tmpRoot, 'DB/LU', [
      { merchantId: 'M001', currency: 'CNY', effectiveDate: '2026-05-22', adjustmentValue: 100 }
    ]);
    // 用 sanitize 后名读出
    const r = readBalanceAdjustments(tmpRoot, 'DB/LU');
    assert.equal(r.length, 1);
  });

  test('空 bankName → unknown-bank', () => {
    writeBalanceAdjustments(tmpRoot, '', [
      { merchantId: 'M001', currency: 'CNY', effectiveDate: '2026-05-22', adjustmentValue: 100 }
    ]);
    assert.ok(fs.existsSync(path.join(tmpRoot, 'balance-adjustments', 'unknown-bank.json')));
  });
});

// ========================================================================
// resolveBalanceAdjustment
// ========================================================================

test.describe('resolveBalanceAdjustment', () => {
  test('累加所有 ≤ dateLabel 的同 merchant+currency 调整', () => {
    const adjustments = [
      { merchantId: 'M001', currency: 'CNY', effectiveDate: '2026-03-01', adjustmentValue: 100 },
      { merchantId: 'M001', currency: 'CNY', effectiveDate: '2026-04-01', adjustmentValue: 200 },
      { merchantId: 'M001', currency: 'CNY', effectiveDate: '2026-06-01', adjustmentValue: 999 } // 在 dateLabel 之后
    ];
    const sum = resolveBalanceAdjustment(adjustments, {
      merchantId: 'M001', currency: 'CNY', dateLabel: '2026-05-01'
    });
    assert.equal(sum, 300);
  });

  test('无匹配 → 0', () => {
    const adjustments = [
      { merchantId: 'M001', currency: 'CNY', effectiveDate: '2026-03-01', adjustmentValue: 100 }
    ];
    const sum = resolveBalanceAdjustment(adjustments, {
      merchantId: 'M002', currency: 'CNY', dateLabel: '2026-05-01'
    });
    assert.equal(sum, 0);
  });

  test('过滤 currency 不匹配', () => {
    const adjustments = [
      { merchantId: 'M001', currency: 'CNY', effectiveDate: '2026-03-01', adjustmentValue: 100 },
      { merchantId: 'M001', currency: 'USD', effectiveDate: '2026-03-01', adjustmentValue: 50 }
    ];
    const sum = resolveBalanceAdjustment(adjustments, {
      merchantId: 'M001', currency: 'CNY', dateLabel: '2026-05-01'
    });
    assert.equal(sum, 100);
  });

  test('effectiveDate 严格 ≤ dateLabel（边界包含）', () => {
    const adjustments = [
      { merchantId: 'M', currency: 'CNY', effectiveDate: '2026-05-01', adjustmentValue: 50 }
    ];
    const sum = resolveBalanceAdjustment(adjustments, {
      merchantId: 'M', currency: 'CNY', dateLabel: '2026-05-01'
    });
    assert.equal(sum, 50);
  });

  test('adjustmentValue null → 兜底 0（不累加）', () => {
    const adjustments = [
      { merchantId: 'M', currency: 'CNY', effectiveDate: '2026-03-01', adjustmentValue: null },
      { merchantId: 'M', currency: 'CNY', effectiveDate: '2026-04-01', adjustmentValue: 100 }
    ];
    const sum = resolveBalanceAdjustment(adjustments, {
      merchantId: 'M', currency: 'CNY', dateLabel: '2026-05-01'
    });
    assert.equal(sum, 100);
  });

  test('多条附加值累计不带浮点尾差（v3.2.17 D2）', () => {
    const adjustments = [
      { merchantId: 'M', currency: 'CNY', effectiveDate: '2026-03-01', adjustmentValue: 0.1 },
      { merchantId: 'M', currency: 'CNY', effectiveDate: '2026-04-01', adjustmentValue: 0.2 }
    ];
    assert.equal(resolveBalanceAdjustment(adjustments, {
      merchantId: 'M', currency: 'CNY', dateLabel: '2026-05-01'
    }), 0.3);
  });
});

// v3.2.24（Codex 审查第 7 轮）：余额校验读取附加值时核对原文，位数存不下的不按读出的数值扣回
test('无损读取：附加值原文的位数超出可精确保存的范围时报错（文本与 JSON 数字都核对），普通写法照常读出', () => {
  const filePath = getBalanceAdjustmentFilePath(tmpRoot, 'DB');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const record = (adjustmentValue) => `{"merchantId":"6222","currency":"USD","effectiveDate":"2026-11-01","adjustmentValue":${adjustmentValue}}`;
  fs.writeFileSync(filePath, `[${record('"1,000.50"')},${record('-20')},${record('20.00')}]`, 'utf8');
  assert.deepEqual(readBalanceAdjustmentsStrict(tmpRoot, 'DB').map((item) => item.adjustmentValue), [1000.5, -20, 20]);
  for (const imprecise of ['"100.004999999999999999"', '100.004999999999999999']) {
    fs.writeFileSync(filePath, `[${record(imprecise)}]`, 'utf8');
    assert.throws(() => readBalanceAdjustmentsStrict(tmpRoot, 'DB'),
      (error) => error.code === 'BALANCE_ADJUSTMENT_FILE_UNSAFE' && /位数超出/.test(error.message));
    // 【余额附加值】页面的读取（valueChecks: false）不受影响，可以打开改正
    assert.equal(readBalanceAdjustmentsStrict(tmpRoot, 'DB', { valueChecks: false }).length, 1);
  }
});

// v3.2.24（Codex 审查第 9 轮）：带 UTF-8 BOM 的文件制作网银账单时按没有附加值读取，余额校验不扣回；账号写成按原样读出会变的
//   JSON 数字时页面与余额校验都报错
test('无损读取：文件开头有 BOM 时余额校验报错（页面照常打开）；账号写成存不下的 JSON 数字时都报错', () => {
  const filePath = getBalanceAdjustmentFilePath(tmpRoot, 'DB');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = '[{"merchantId":"6222","currency":"USD","effectiveDate":"2026-11-01","adjustmentValue":10}]';
  fs.writeFileSync(filePath, `﻿${body}`, 'utf8');
  assert.deepEqual(readBalanceAdjustments(tmpRoot, 'DB'), [], '制作网银账单的读取按没有附加值');
  assert.throws(() => readBalanceAdjustmentsStrict(tmpRoot, 'DB'),
    (error) => error.code === 'BALANCE_ADJUSTMENT_FILE_UNSAFE' && /BOM/.test(error.message));
  assert.equal(readBalanceAdjustmentsStrict(tmpRoot, 'DB', { valueChecks: false }).length, 1);
  fs.writeFileSync(filePath, '[{"merchantId":123456789012345678,"currency":"USD","effectiveDate":"2026-11-01","adjustmentValue":10}]', 'utf8');
  for (const valueChecks of [true, false]) {
    assert.throws(() => readBalanceAdjustmentsStrict(tmpRoot, 'DB', { valueChecks }),
      (error) => error.code === 'BALANCE_ADJUSTMENT_FILE_UNSAFE' && error.detailLines.some((line) => line.includes('写成数字')));
  }
  fs.writeFileSync(filePath, '[{"merchantId":6222,"currency":"USD","effectiveDate":"2026-11-01","adjustmentValue":10}]', 'utf8');
  assert.deepEqual(readBalanceAdjustmentsStrict(tmpRoot, 'DB').map((item) => item.merchantId), ['6222']);
});

// release/v3.2.24（Codex 审查第 1 轮 P1）：【余额附加值】保存一个渠道时整份重写文件，其他渠道附加值的原文不能被改写
test('保留原文读取：位数超出的附加值按原文返回、写回后不变；保存的附加值须能被精确保存', () => {
  const filePath = getBalanceAdjustmentFilePath(tmpRoot, 'DB');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const record = (templateName, adjustmentValue) => `{"merchantId":"6222","currency":"USD","effectiveDate":"2026-11-01","adjustmentValue":${adjustmentValue},"templateName":"${templateName}"}`;
  fs.writeFileSync(filePath, `[${record('DB-GB', '100.004999999999999999')},${record('DB-GB', '"1,000.50"')},${record('DB-GB', '20.00')},${record('DB-LU', '5')}]`, 'utf8');
  const kept = readBalanceAdjustmentsStrict(tmpRoot, 'DB', { valueChecks: false, keepSourceValues: true });
  // 只有不能被数值精确保存的附加值返回原文（页面据此显示原文、保存时拒绝），其余照常是数值
  assert.deepEqual(kept.map((item) => item.adjustmentValue), ['100.004999999999999999', 1000.5, 20, 5]);
  // 模拟保存「DB-LU」：其他渠道按保留原文读出的记录写回
  writeBalanceAdjustments(tmpRoot, 'DB', [...kept.filter((item) => item.templateName !== 'DB-LU'), { ...kept[3], adjustmentValue: 6 }]);
  // 修复前读出的是 100.005，写回后余额校验不再报「位数超出」，按改写后的值扣回
  assert.throws(() => readBalanceAdjustmentsStrict(tmpRoot, 'DB'),
    (error) => error.code === 'BALANCE_ADJUSTMENT_FILE_UNSAFE' && /位数超出/.test(error.message));
  assert.deepEqual(readBalanceAdjustments(tmpRoot, 'DB').map((item) => item.adjustmentValue), [100.005, 1000.5, 20, 6]);

  for (const value of [10, '10', '-1,000.50', '0.1']) assert.equal(isStorableAdjustmentValue(value), true, String(value));
  for (const value of ['100.004999999999999999', '', 'abc', null, undefined, Infinity, NaN]) {
    assert.equal(isStorableAdjustmentValue(value), false, String(value));
  }
});
