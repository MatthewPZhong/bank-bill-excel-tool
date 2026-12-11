'use strict';

// v3.2.28 中台退款订单回填「根据特征值匹配」：取特征值、比较与配置解析（纯函数）。
//   接入引擎后的命中、层序、多笔报错见 r5-refund-order-backfill-feature-value.test.js。

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  resolveFeatureValueMatchConfig,
  extractRefundFeatureValue,
  matchesFeatureValueRule,
  normalizeRefundFeatureValue,
  isUnverifiableValue
} = require('../../../../src/main-process/scenario-engines/refund-feature-value');

const PARTIAL = {
  id: '1', name: '参考号', sourceField: 'Payment Detail', separator: 'partial',
  length: null, letterPrefixCount: null, digitsOnly: false, sample: 'XXXXABC123', partialStart: 5
};
const SPLIT = {
  id: '2', name: '流水号', sourceField: 'Extra Information', separator: 'space',
  length: 10, letterPrefixCount: 2, digitsOnly: true, sample: 'FT24123456', partialStart: null
};
const RULE = { depositField: 'CustomerRef', operator: '包含', featureValueId: '1' };
const SPLIT_ANY = { separator: 'space', length: 1, letterPrefixCount: null, digitsOnly: false };

function resolve(overrides = {}) {
  return resolveFeatureValueMatchConfig({ enabled: true, featureValues: [PARTIAL, SPLIT], rule: RULE, ...overrides });
}

describe('取特征值：取筛选字段的部分值（从左往右第 N 位开始到末尾，含第 N 位）', () => {
  const at = (partialStart) => ({ separator: 'partial', partialStart });

  test('ABCDEF：N=3 → CDEF，N=1 取整段，N=6 只取最后一位', () => {
    assert.equal(extractRefundFeatureValue('ABCDEF', at(3)), 'CDEF');
    assert.equal(extractRefundFeatureValue('ABCDEF', at(1)), 'ABCDEF');
    assert.equal(extractRefundFeatureValue('ABCDEF', at(6)), 'F');
  });

  test('先去首尾空格再数位，取到的值再去首尾空格', () => {
    assert.equal(extractRefundFeatureValue('  ABC DEF  ', at(4)), 'DEF');
    assert.equal(extractRefundFeatureValue('  ABCDEF', at(3)), 'CDEF');
  });

  test('按字符计位：中文与扩展区汉字（代理对）各算一位', () => {
    assert.equal(extractRefundFeatureValue('退款𠮷ABC', at(3)), '𠮷ABC');
    assert.equal(extractRefundFeatureValue('退款𠮷ABC', at(4)), 'ABC');
  });

  test('N 超过长度、空单元格：取不到（空），该银行行不参与本层', () => {
    assert.equal(extractRefundFeatureValue('ABC', at(4)), '');
    assert.equal(extractRefundFeatureValue('', at(1)), '');
    assert.equal(extractRefundFeatureValue(null, at(1)), '');
    assert.equal(extractRefundFeatureValue(undefined, at(1)), '');
  });

  test('数值单元格按文本数位；可能已丢精度的长数字、非有限数不取', () => {
    assert.equal(extractRefundFeatureValue(123456, at(3)), '3456');
    assert.equal(extractRefundFeatureValue(12345678901234567890, at(1)), '');
    assert.equal(extractRefundFeatureValue(1234567890123450, at(1)), '', 'Excel 只存 15 位有效数字，第 16 位起为 0');
    assert.equal(extractRefundFeatureValue(Infinity, at(1)), '');
    assert.equal(extractRefundFeatureValue(NaN, at(1)), '');
  });

  test('先看整个单元格能否确认原文，再截取（截掉之后看不出来）', () => {
    // 被前序场景按链接表改写过的字段可能是数值的标准写法文本：按数值存放的长流水号已被舍入
    assert.equal(extractRefundFeatureValue('9007199254740992', at(5)), '');
    // 不是标准写法的长数字只能来自文本单元格，原文可信
    assert.equal(extractRefundFeatureValue('9007199254740993', at(5)), '199254740993');
    // 含 _xHHHH_ 写法：截取后片段里已没有完整写法，同样不取
    assert.equal(extractRefundFeatureValue('REF-_x0031_', at(6)), '');
    assert.equal(extractRefundFeatureValue('REF-_x0031_ X', { ...SPLIT_ANY, separator: 'space' }), '');
  });
});

describe('取特征值：拆分模式与网银账单「字段筛选特征值」同口径', () => {
  test('按分隔符拆段，取第一个满足条件的片段；都不满足时为空', () => {
    assert.equal(extractRefundFeatureValue('REF FT24123456 FT99', SPLIT), 'FT24123456');
    assert.equal(extractRefundFeatureValue('REF FT2412345X', SPLIT), '');
  });
});

describe('比较：入金字段值「等于」/「包含」特征值', () => {
  test('等于：去首尾空格后相同，区分大小写', () => {
    assert.equal(matchesFeatureValueRule(' ZQ7781 ', '等于', 'ZQ7781'), true);
    assert.equal(matchesFeatureValueRule('zq7781', '等于', 'ZQ7781'), false);
    assert.equal(matchesFeatureValueRule('ZQ77810', '等于', 'ZQ7781'), false);
  });

  test('包含：入金值包含特征值（不设最短长度，D5）', () => {
    assert.equal(matchesFeatureValueRule('CUST ZQ7781 X', '包含', 'ZQ7781'), true);
    assert.equal(matchesFeatureValueRule('CUST ZQ7781 X', '包含', '7'), true);
    assert.equal(matchesFeatureValueRule('ZQ77', '包含', 'ZQ7781'), false, '方向固定：入金值包含特征值');
  });

  test('任一方为空不算命中', () => {
    assert.equal(matchesFeatureValueRule('', '包含', 'A'), false);
    assert.equal(matchesFeatureValueRule(null, '等于', 'A'), false);
    assert.equal(matchesFeatureValueRule('ABC', '包含', ''), false);
    assert.equal(matchesFeatureValueRule('ABC', '包含', '   '), false);
  });

  test('fail-closed：任一方含 Excel _xHHHH_ 转义写法不算命中', () => {
    assert.equal(matchesFeatureValueRule('AB_x000D_CD', '包含', 'AB'), false);
    assert.equal(matchesFeatureValueRule('ABCD', '包含', 'A_x0042_'), false);
  });

  test('fail-closed：入金值为超出安全整数或非有限的数值不算命中；安全数值按文本比较', () => {
    assert.equal(matchesFeatureValueRule(12345678901234567890, '包含', '1234'), false);
    assert.equal(matchesFeatureValueRule(Infinity, '等于', 'Infinity'), false);
    assert.equal(matchesFeatureValueRule(123456, '包含', '3456'), true);
    assert.equal(matchesFeatureValueRule(123, '等于', '123'), true);
  });

  test('fail-closed：入金值是可能已丢精度的长数字写法（链接表按数值存放的单元格落库即为标准写法文本）不算命中', () => {
    // <v>9007199254740993</v> 导入后落库为 '9007199254740992'，与银行文本里另一个流水号的同名写法对得上
    assert.equal(matchesFeatureValueRule('9007199254740992', '等于', '9007199254740992'), false);
    assert.equal(matchesFeatureValueRule('9007199254740992', '包含', '740992'), false);
    assert.equal(matchesFeatureValueRule('1234567890123450', '等于', '1234567890123450'), false, '可能是 Excel 截断');
    // 文本单元格原文：不是标准写法的长数字、精确范围内第 16 位起有非 0 数字
    assert.equal(matchesFeatureValueRule('9007199254740993', '等于', '9007199254740993'), true);
    assert.equal(matchesFeatureValueRule('1234567890123456', '等于', '1234567890123456'), true);
  });

  test('不认识的比较方式（含已去掉的「不等于」）一律不命中', () => {
    assert.equal(matchesFeatureValueRule('ABC', '不等于', 'X'), false);
    assert.equal(matchesFeatureValueRule('ABC', '开头为', 'A'), false);
  });
});

describe('配置解析 resolveFeatureValueMatchConfig', () => {
  test('未勾选（含缺键、非 true）：不启用，也不校验其余两键', () => {
    for (const enabled of [undefined, false, 'true', 1]) {
      assert.deepEqual(resolveFeatureValueMatchConfig({ enabled, featureValues: 'junk', rule: 'junk' }), { enabled: false });
    }
    assert.deepEqual(resolveFeatureValueMatchConfig(), { enabled: false });
  });

  test('部分值特征值有效：返回入金字段、比较方式与规范后的特征值', () => {
    assert.deepEqual(resolve(), {
      enabled: true,
      depositField: 'CustomerRef',
      operator: '包含',
      featureValue: { id: '1', name: '参考号', sourceField: 'Payment Detail', separator: 'partial', partialStart: 5, sample: 'XXXXABC123' }
    });
  });

  test('拆分特征值有效：条件按网银账单规范化，起始位为 null', () => {
    assert.deepEqual(resolve({ rule: { depositField: 'ChannelOrderNo', operator: '等于', featureValueId: '2' } }).featureValue, {
      id: '2', name: '流水号', sourceField: 'Extra Information', separator: 'space',
      length: 10, letterPrefixCount: 2, digitsOnly: true, sample: 'FT24123456', partialStart: null
    });
  });

  test('id 按文本比较（去首尾空格）；数字 id 不强转成文本，选不中', () => {
    const trimmed = resolveFeatureValueMatchConfig({ enabled: true, featureValues: [{ ...PARTIAL, id: ' 7 ' }], rule: { ...RULE, featureValueId: '7' } });
    assert.equal(trimmed.featureValue.id, '7');
    assert.equal(trimmed.invalidReason, undefined);
    const numeric = resolveFeatureValueMatchConfig({ enabled: true, featureValues: [{ ...PARTIAL, id: 7 }], rule: { ...RULE, featureValueId: '7' } });
    assert.deepEqual(numeric, { enabled: true, invalidReason: '匹配规则选用的特征值不存在' });
  });

  test('类型不对的配置值按格式不正确处理，不强转、不抛错（手改数据库）', () => {
    const badToString = { toString: 1 };
    const cases = [
      [{ rule: { ...RULE, operator: ['包含'] } }, '特征值匹配规则格式不正确'],
      [{ rule: { ...RULE, depositField: badToString } }, '特征值匹配规则格式不正确'],
      [{ rule: { ...RULE, featureValueId: 1 } }, '特征值匹配规则格式不正确'],
      [{ featureValues: [{ ...PARTIAL, separator: ['partial'] }] }, '特征值「参考号」：设置格式不正确'],
      [{ featureValues: [{ ...PARTIAL, sourceField: ['Payment Detail'] }] }, '特征值「参考号」：设置格式不正确'],
      [{ featureValues: [{ ...PARTIAL, sample: Infinity }] }, '特征值「参考号」：设置格式不正确'],
      [{ featureValues: [{ ...PARTIAL, name: badToString }] }, '特征值「1」：设置格式不正确'],
      [{ featureValues: [{ ...SPLIT, id: '1', length: ['10'] }] }, '特征值「流水号」：设置格式不正确'],
      [{ featureValues: [{ ...SPLIT, id: '1', letterPrefixCount: badToString }] }, '特征值「流水号」：设置格式不正确']
    ];
    for (const [overrides, reason] of cases) {
      assert.deepEqual(resolve(overrides), { enabled: true, invalidReason: reason }, JSON.stringify(overrides));
    }
    const throwing = { get depositField() { throw new Error('boom'); }, operator: '包含', featureValueId: '1' };
    assert.deepEqual(resolve({ rule: throwing }), { enabled: true, invalidReason: '特征值匹配设置格式不正确' });
  });

  test('文本含 Excel 写不进的字符（未配对代理项、U+FFFE / U+FFFF）按格式不正确处理，原因里不带这些字符（手改数据库）', () => {
    const cases = [
      [{ featureValues: [{ ...PARTIAL, name: '参考\uFFFE号' }] }, '特征值「1」：设置格式不正确'],
      [{ featureValues: [{ ...PARTIAL, sample: 'ABC\uD800DEF' }] }, '特征值「参考号」：设置格式不正确'],
      [{ featureValues: [{ ...PARTIAL, sourceField: 'Payment Detail\uFFFF' }] }, '特征值「参考号」：设置格式不正确'],
      [{ featureValues: [{ ...SPLIT, id: '1', sample: 'FT\uDC0012' }] }, '特征值「流水号」：设置格式不正确'],
      [{ rule: { ...RULE, depositField: 'CustomerRef\uFFFE' } }, '特征值匹配规则格式不正确'],
      [{ rule: { ...RULE, featureValueId: '\uD800' } }, '特征值匹配规则格式不正确']
    ];
    for (const [overrides, reason] of cases) {
      assert.deepEqual(resolve(overrides), { enabled: true, invalidReason: reason }, JSON.stringify(overrides));
    }
    // 编号含这类字符的特征值选不中（规则编号本身合法时按「不存在」）
    assert.deepEqual(resolve({ featureValues: [{ ...PARTIAL, id: '1\uFFFE' }] }), { enabled: true, invalidReason: '匹配规则选用的特征值不存在' });
  });

  test('选用的编号对应多项特征值：按配置无效处理（不按数组顺序取第一项）', () => {
    assert.deepEqual(resolve({ featureValues: [PARTIAL, { ...SPLIT, id: ' 1 ' }] }), {
      enabled: true,
      invalidReason: '匹配规则选用的特征值编号「1」对应 2 项特征值，无法确定用哪一项'
    });
  });

  test('配置不可用时返回原因（调用方告警并跳过本层）', () => {
    const cases = [
      [{ rule: undefined }, '尚未设置特征值匹配规则'],
      [{ rule: null }, '尚未设置特征值匹配规则'],
      [{ rule: ['CustomerRef'] }, '特征值匹配规则格式不正确'],
      [{ rule: 'CustomerRef' }, '特征值匹配规则格式不正确'],
      [{ rule: { ...RULE, operator: '' } }, '特征值匹配规则不完整'],
      [{ rule: { depositField: 'CustomerRef', operator: '等于' } }, '特征值匹配规则不完整'],
      [{ rule: { ...RULE, depositField: 'Extra Information' } }, '匹配规则的入金字段「Extra Information」不在入金银行对账单字段中'],
      [{ rule: { ...RULE, operator: '不等于' } }, '匹配规则的比较方式「不等于」不受支持（仅支持等于、包含）'],
      [{ rule: { ...RULE, featureValueId: '9' } }, '匹配规则选用的特征值不存在'],
      [{ featureValues: null }, '匹配规则选用的特征值不存在'],
      [{ featureValues: [null, 'x', [PARTIAL]] }, '匹配规则选用的特征值不存在'],
      [{ featureValues: [{ ...PARTIAL, partialStart: 0 }] }, '特征值「参考号」：起始位须为 1–200 的整数'],
      [{ featureValues: [{ ...PARTIAL, partialStart: 201 }] }, '特征值「参考号」：起始位须为 1–200 的整数'],
      [{ featureValues: [{ ...PARTIAL, partialStart: 2.5 }] }, '特征值「参考号」：起始位须为 1–200 的整数'],
      [{ featureValues: [{ ...PARTIAL, partialStart: '5' }] }, '特征值「参考号」：起始位须为 1–200 的整数'],
      [{ featureValues: [{ ...PARTIAL, partialStart: null }] }, '特征值「参考号」：起始位须为 1–200 的整数'],
      [{ featureValues: [{ ...PARTIAL, sample: 'ABC' }] }, '特征值「参考号」：输入特征值「ABC」不足 5 位，取不到特征值'],
      [{ featureValues: [{ ...PARTIAL, sourceField: '' }] }, '特征值「参考号」：请选择筛选字段'],
      [{ featureValues: [{ ...PARTIAL, sourceField: 'Foo' }] }, '特征值「参考号」：筛选字段不存在：Foo'],
      [{ featureValues: [{ ...SPLIT, id: '1', separator: 'tab' }] }, '特征值「流水号」：不支持的分隔符：tab'],
      [{ featureValues: [{ ...SPLIT, id: '1', length: null, letterPrefixCount: null, digitsOnly: false, sample: '' }] },
        '特征值「流水号」：特征长度、前几位英文、纯数字至少设置一项'],
      [{ featureValues: [{ ...SPLIT, id: '1', sample: 'FT2412345X' }] }, '特征值「流水号」：输入特征值「FT2412345X」不符合当前筛选条件']
    ];
    for (const [overrides, reason] of cases) {
      assert.deepEqual(resolve(overrides), { enabled: true, invalidReason: reason }, JSON.stringify(overrides));
    }
  });

  test('normalizeRefundFeatureValue：非对象直接无效', () => {
    assert.deepEqual(normalizeRefundFeatureValue(null), { reason: '特征值设置格式不正确' });
    assert.deepEqual(normalizeRefundFeatureValue([PARTIAL]), { reason: '特征值设置格式不正确' });
  });
});

describe('isUnverifiableValue：无法确认原文的值', () => {
  test('数值：非有限、超出安全整数、16 位及以上且第 16 位起全为 0', () => {
    for (const value of [Infinity, -Infinity, NaN, 9007199254740992, 12345678901234567890, 1234567890123450]) {
      assert.equal(isUnverifiableValue(value), true, String(value));
    }
    for (const value of [0, 123, 123456789012345, 1234567890123456, 1.5]) {
      assert.equal(isUnverifiableValue(value), false, String(value));
    }
  });

  test('文本：数值的标准写法且可能已丢精度、含 _xHHHH_ 写法', () => {
    for (const value of ['9007199254740992', ' 9007199254740992 ', '1234567890123450', '1.2345678901234568e+21', 'A_x0041_', 'x_X000d_y']) {
      assert.equal(isUnverifiableValue(value), true, value);
    }
    for (const value of ['', null, undefined, 'ABC', '9007199254740993', '1234567890123456', '00123', '_x41_', 'REF-1']) {
      assert.equal(isUnverifiableValue(value), false, String(value));
    }
  });
});
