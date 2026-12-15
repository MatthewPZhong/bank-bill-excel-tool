'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { detectHeader, createRowReader } = require('../../../../src/backend/biz-op-check/row-rules');
const { OP_HEADERS, FLOW_HEADERS } = require('../../../../src/backend/biz-op-check/definitions');

// 按扫描器的单元格模型造行：字符串为文本格；{ n, f } 为数值格（f 为数字格式）；其余写法见各用例。
function cellOf(value, columnIndex) {
  if (value === undefined || value === null) return null;
  const base = { columnIndex, hasFormula: false, sourceFormat: 'General', sourceDateSystem: 1900 };
  if (typeof value === 'string') return { ...base, cellType: 'text', rawLexicalValue: value, decodedSemanticValue: value };
  if (typeof value === 'number') return { ...base, cellType: 'number', rawLexicalValue: String(value), decodedSemanticValue: value };
  if (value.n !== undefined) {
    return { ...base, cellType: 'number', rawLexicalValue: String(value.n), decodedSemanticValue: Number(value.n),
      sourceFormat: value.f || 'General', sourceDateSystem: value.system || 1900 };
  }
  return { ...base, ...value };
}
const rowOf = (values, rowIndex = 2) => ({ rowIndex, cells: values.map(cellOf).filter(Boolean) });
const opValues = (patch = {}) => {
  const values = ['2026-08-08', 'BU-A', 'C001', '主体A', '000123', '客资', 'usd', '100', '50', '80', '30', '150', '', '', '',
    '通道', '', '', '', '', '', '', ''];
  for (const [index, value] of Object.entries(patch)) values[index] = value;
  return values;
};
const flowValues = (patch = {}) => {
  const values = Array(28).fill('');
  Object.assign(values, { 1: '20260809', 6: 'BU-A', 8: '入', 11: '000123', 13: '1,234.50', 14: 'USD' });
  for (const [index, value] of Object.entries(patch)) values[index] = value;
  return values;
};

test('表头：OP 23 列与流水（内置或模板用户版本）全等识别；不符时指出差异，表头须在第一行', () => {
  assert.equal(detectHeader(rowOf(OP_HEADERS, 1)), 'OP');
  assert.equal(detectHeader(rowOf(FLOW_HEADERS, 1)), 'FLOW');
  const userVersion = [...FLOW_HEADERS.slice(0, 27), '修改时间'];
  assert.equal(detectHeader(rowOf(userVersion, 1), { flowHeaders: userVersion }), 'FLOW');
  assert.throws(() => detectHeader(rowOf(userVersion, 1)), /表头须与业务 OP 账单 23 列或流水对账单 28 列完全一致/);
  assert.throws(() => detectHeader(rowOf([...OP_HEADERS, '多余列'], 1)), /完全一致/);
  assert.throws(() => detectHeader(rowOf(OP_HEADERS, 2)), /表头必须位于第一行/);
});

test('OP 合格行：账户保留前导零、币种转大写、BU 键不分大小写、金额规范化、描述空值为 null', () => {
  const reader = createRowReader('OP');
  const first = reader.read(rowOf(opValues({ 3: '  ' })));
  assert.deepEqual(first, { errors: [], date: '2026-08-08', buKey: 'bu-a', buDisplay: 'BU-A', account: '000123', currency: 'USD',
    endBalance: '150', entity: null, customerNo: 'C001', accountType: '客资' });
  assert.deepEqual(reader.read(rowOf(opValues({ 1: ' bu-a ', 11: '150.00' }))).errors, []);
  assert.equal(reader.read(rowOf(Array(23).fill(''))), null);
});

const rowCases = [
  ['OP 发生额与入减出差 0.01 仍合格', 'OP', opValues({ 8: '50.01' , 11: '150.01' }), []],
  ['OP 发生额与入减出差 0.0101 不合格', 'OP', opValues({ 8: '50.0101', 11: '150.0101' }), ['发生额不等于入减出，差额 0.0101']],
  ['OP 期末与期初加发生额差 0.02 不合格', 'OP', opValues({ 11: '150.02' }), ['期末不等于期初加发生额，差额 0.02']],
  ['金额不是数字', 'OP', opValues({ 7: '一百' }), [/^期初余额：/]],
  ['可选金额列有值时也校验', 'OP', opValues({ 12: 'abc' }), [/^期末可用余额：/]],
  ['币种必须是文本', 'OP', opValues({ 6: 840 }), ['币种：必须是非空文本']],
  ['业务方为空', 'OP', opValues({ 1: '' }), ['业务方：不能为空且须为文本或编号']],
  ['数值账户按纯零格式补位', 'OP', opValues({ 4: { n: 123, f: '000000' } }), [], { account: '000123' }],
  ['数值账户超过 15 位', 'OP', opValues({ 4: { n: '1234567890123456' } }), [/^账户号：数值账户只接受/]],
  ['数值账户带复杂格式', 'OP', opValues({ 4: { n: 123, f: '#,##0' } }), [/^账户号：数值账户包含复杂显示格式/]],
  ['账户为空', 'OP', opValues({ 4: '' }), ['账户号：账户不能为空']],
  ['带日期格式的 1900 序号', 'OP', opValues({ 0: { n: 46242, f: 'yyyy-mm-dd' } }), [], { date: '2026-08-08' }],
  ['带日期格式的 1904 序号', 'OP', opValues({ 0: { n: 44780, f: 'yyyy-mm-dd', system: 1904 } }), [], { date: '2026-08-08' }],
  ['不带日期格式的数字不当日期', 'OP', opValues({ 0: 46242 }), [/^Billdate：数值日期必须有明确日期格式/]],
  ['只有时间的格式不当日期', 'OP', opValues({ 0: { n: 46242.5, f: 'hh:mm' } }), [/^Billdate：数值日期必须有明确日期格式/]],
  ['累计时长格式不当日期', 'OP', opValues({ 0: { n: 1.5, f: '[h]:mm:ss' } }), [/^Billdate：数值日期必须有明确日期格式/]],
  ['Excel 内置的 h:mm:ss AM/PM 不当日期', 'OP', opValues({ 0: { n: 46242.5, f: 'h:mm:ss AM/PM' } }), [/^Billdate：数值日期必须有明确日期格式/]],
  ['日期加 AM/PM 时间仍是日期', 'OP', opValues({ 0: { n: 46242.5, f: 'yyyy-mm-dd h:mm AM/PM' } }), [], { date: '2026-08-08' }],
  ['含空字符的账户整行不合格', 'OP', opValues({ 4: '000\u0000123' }), [/^第 5 列含空字符（U\+0000）/]],
  ['虚构的 1900-02-29', 'OP', opValues({ 0: { n: 60, f: 'yyyy-mm-dd' } }), [/^Billdate：Excel 日期越界/]],
  ['月日在前的歧义日期', 'OP', opValues({ 0: '08/08/2026' }), [/^Billdate：日期须为年在前/]],
  ['不存在的日期', 'OP', opValues({ 0: '2026-02-30' }), [/^Billdate：日期不存在/]],
  ['可选日期列有值时也校验', 'OP', opValues({ 14: '昨天' }), [/^最近更新时间：/]],
  ['公式、错误值与模板外内容', 'OP', [...opValues({ 15: { cellType: 'text', rawLexicalValue: 'x', decodedSemanticValue: 'x', hasFormula: true },
    16: { cellType: 'error', rawLexicalValue: '#N/A', decodedSemanticValue: '#N/A' } }), '多余'],
  ['第 16 列含公式，请提供原始值', '第 17 列含 Excel 错误值', '第 24 列超出原表模板']],
  ['流水合格行：8 位日期、千分位金额', 'FLOW', flowValues(), [], { date: '2026-08-09', amount: '1234.5', direction: '入' }],
  ['流水出入方向只能是入或出', 'FLOW', flowValues({ 8: '转入' }), ['出入方向：只接受“入”或“出”']],
  ['流水对账金额不是数字', 'FLOW', flowValues({ 13: '' }), [/^对账金额：/]],
  ['流水账户编号为空', 'FLOW', flowValues({ 11: '' }), ['账户编号：账户不能为空']]
];
for (const [title, kind, values, expectedErrors, expectedFields = {}] of rowCases) {
  test(`逐行校验：${title}`, () => {
    const result = createRowReader(kind).read(rowOf(values));
    assert.equal(result.errors.length, expectedErrors.length, result.errors.join(' / '));
    expectedErrors.forEach((expected, index) => assert.match(result.errors[index], expected instanceof RegExp ? expected : new RegExp(`^${expected}$`)));
    for (const [field, value] of Object.entries(expectedFields)) assert.equal(result[field], value);
  });
}

test('同一文件：第二个 BU、OP 的第二个日期各自记错；流水可以跨日期', () => {
  const op = createRowReader('OP');
  op.read(rowOf(opValues()));
  assert.deepEqual(op.read(rowOf(opValues({ 1: 'BU-B' }))).errors, ['一个文件只能包含一个 BU']);
  assert.deepEqual(op.read(rowOf(opValues({ 0: '2026-08-09' }))).errors, ['一个 OP 文件只能包含一个日期']);
  const flow = createRowReader('FLOW');
  flow.read(rowOf(flowValues()));
  assert.deepEqual(flow.read(rowOf(flowValues({ 1: '2026-08-10' }))).errors, []);
});

test('流水按模板用户版本读取：改名、换序的列对应回内置 28 列', () => {
  const userVersion = [...FLOW_HEADERS];
  [userVersion[13], userVersion[14]] = [userVersion[14], userVersion[13]];
  userVersion[27] = '修改时间';
  const values = flowValues();
  [values[13], values[14]] = [values[14], values[13]];
  const result = createRowReader('FLOW', { sourceHeaders: userVersion }).read(rowOf(values));
  assert.deepEqual(result.errors, []);
  assert.equal(result.amount, '1234.5');
  assert.equal(result.currency, 'USD');
});
