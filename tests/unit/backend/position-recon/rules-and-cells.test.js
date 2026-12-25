'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const XLSX = require('xlsx');
const definitions = require('../../../../src/backend/position-recon/definitions');
const { encodeCell, textOf, amountOf, dayOf, outputOf } = require('../../../../src/backend/position-recon/cells');
const { normalizeConfig, defaultConfig, compileProfile, extractFeature, ConfigError, parseStoredConfig } = require('../../../../src/backend/position-recon/match-rules');
const { parseAdjustments, checkWriteoffTypes, applyAdjustments, summarizeAdjustments } = require('../../../../src/backend/position-recon/adjustments');

const { WRITEOFF_HEADERS, HIT } = definitions;
const ASSET_DIR = path.join(__dirname, '../../../../assets/平盘对账数据处理');
function templateHeaders(name) {
  const workbook = XLSX.readFile(path.join(ASSET_DIR, `${name}.xlsx`));
  return XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, defval: '' })[0];
}

test('内置表头与随包模板逐列一致', () => {
  assert.deepEqual(templateHeaders('平盘订单销账表'), [...definitions.WRITEOFF_HEADERS]);
  assert.deepEqual(templateHeaders('差错中心(平盘交易资金流)导出全量表'), [...definitions.WRITEOFF_HEADERS]);
  assert.deepEqual(templateHeaders('平盘交易对账单'), [...definitions.STATEMENT_HEADERS]);
  assert.deepEqual(templateHeaders('账单修复表'), [...definitions.REPAIR_HEADERS]);
  assert.deepEqual(templateHeaders('平盘渠道分工表'), [...definitions.ASSIGNMENT_TEMPLATE_HEADERS]);
  assert.equal(definitions.MATCH_FIELDS.length, 26);
  assert.equal(definitions.batchNo('2026-12', 3), '2026-12v3');
});

const cell = (cellType, values = {}) => ({ columnIndex: 0, cellType, rawLexicalValue: null, decodedSemanticValue: null,
  sourceFormat: 'General', sourceDateSystem: 1900, hasFormula: false, ...values });

test('单元格存取：文本原样，数值保留十进制写法与格式，日期格式数值转成日期文本', () => {
  assert.equal(encodeCell(cell('blank')), null);
  assert.equal(encodeCell(cell('text', { decodedSemanticValue: ' 00123 ' })), ' 00123 ');
  assert.deepEqual(outputOf(' 00123 '), { value: ' 00123 ', numFmt: '@' });
  const amount = encodeCell(cell('number', { rawLexicalValue: '1234.50', sourceFormat: '#,##0.00' }));
  assert.deepEqual(amount, { v: 1234.5, f: '#,##0.00', t: '1234.5' });
  assert.equal(amountOf(amount), '1234.5');
  const plain = encodeCell(cell('number', { rawLexicalValue: '7' }));
  assert.deepEqual(outputOf(plain), { value: 7, numFmt: '0' });
  const date = encodeCell(cell('number', { rawLexicalValue: '46357', sourceFormat: 'yyyy-mm-dd' }));
  assert.equal(textOf(date), '2026-12-01');
  assert.equal(outputOf(date).value, 46357);
  const dateTime = encodeCell(cell('number', { rawLexicalValue: '46357.5', sourceFormat: 'yyyy/m/d h:mm' }));
  assert.equal(textOf(dateTime), '2026-12-01 12:00:00');
  assert.equal(dayOf(dateTime), dayOf('2026-12-01'));
});

test('Excel 存盘的 17 位小数：默认照文件里的写法按文本写出；打开 excelDecimals 后仍是数值、比较用最短写法。长编号与真有这么多位的小数两种都不动', () => {
  const read = (lexical, options, sourceFormat = 'General') => encodeCell(cell('number', { rawLexicalValue: lexical, sourceFormat }), options);
  const on = { excelDecimals: true };
  assert.deepEqual(read('8.1999999999999993'), { v: '8.1999999999999993', f: '@', t: '8.1999999999999993' });
  assert.deepEqual(read('8.1999999999999993', on), { v: 8.2, f: null, t: '8.2' });
  assert.deepEqual(read('1234.5699999999999', on, '#,##0.00'), { v: 1234.57, f: '#,##0.00', t: '1234.57' });
  // 最短写法本来就有 16 位的（0.1 + 0.7）：程序导出的写法与 Excel 存盘的写法是同一个值。
  for (const lexical of ['0.7999999999999999', '0.79999999999999993']) assert.deepEqual(read(lexical, on), { v: 0.1 + 0.7, f: null, t: '0.7999999999999999' }, lexical);
  assert.equal(read('0.7999999999999999').f, '@');
  for (const lexical of ['2026122400000000001', '12345678901234567890', '8.2000000000000001', '12345678901234.567']) {
    const stored = read(lexical, on);
    assert.deepEqual([stored, stored.f, stored.t], [read(lexical), '@', lexical], lexical);
  }
  for (const lexical of ['8.2', '1234.50', '7']) assert.deepEqual(read(lexical, on), read(lexical), lexical);
});

test('数值单元格按规范十进制文本比较：同一个数的不同写法读成同一个值，与写出后再读回的一致', () => {
  // 单号、业务主键存成数值时，文件里可以写成 123、123.0、1.23E2：都得是同一个标识，否则去重、关联原单号、回导调整会认错行。
  for (const lexical of ['123', '123.0', '123.000', '1.23E2']) {
    const stored = encodeCell(cell('number', { rawLexicalValue: lexical }));
    assert.equal(textOf(stored), '123', lexical);
    assert.equal(outputOf(stored).value, 123);
  }
  const long = encodeCell(cell('number', { rawLexicalValue: '1.2345678901234567E+17' }));
  assert.equal(textOf(long), '123456789012345670');
  assert.equal(String(outputOf(long).value), '123456789012345670', '写出的值与比较用的文本一致');
  // 文本不动：前导零是标识的一部分。
  assert.equal(textOf(encodeCell(cell('text', { decodedSemanticValue: '0123' }))), '0123');
  // 八位数值日期写成 20261201.0 也认。
  assert.equal(dayOf(encodeCell(cell('number', { rawLexicalValue: '20261201.0' }))), dayOf('2026-12-01'));
});

test('日期类型单元格：取所写的年月日（去掉时区后缀、不换算），写出沿用原日期格式', () => {
  for (const lexical of ['2026-12-01T09:30:00', '2026-12-01T09:30:00Z', '2026-12-01T09:30:00+08:00', '2026-12-01T23:30:00.250-08:00']) {
    const stored = encodeCell(cell('date', { rawLexicalValue: lexical, decodedSemanticValue: lexical, sourceFormat: 'yyyy-mm-dd hh:mm:ss' }));
    assert.equal(dayOf(stored), dayOf('2026-12-01'), lexical);
    assert.equal(outputOf(stored).numFmt, 'yyyy-mm-dd hh:mm:ss', '有日期格式的不能写成裸序号');
    assert.equal(typeof outputOf(stored).value, 'number');
  }
  const general = encodeCell(cell('date', { rawLexicalValue: '2026-12-01', decodedSemanticValue: '2026-12-01' }));
  assert.deepEqual([dayOf(general) === dayOf('2026-12-01'), outputOf(general).numFmt], [true, 'yyyy-mm-dd']);
});

// 把写出的值当成导出文件里的单元格再读一遍（导出写 1900 日期系统；数值写成 JS 数字的十进制写法）。
function reread(stored) {
  const out = outputOf(stored);
  if (out.value === null) return null;
  if (typeof out.value === 'string') return encodeCell(cell('text', { decodedSemanticValue: out.value }));
  if (typeof out.value === 'boolean') return encodeCell(cell('boolean', { decodedSemanticValue: out.value }));
  return encodeCell(cell('number', { rawLexicalValue: String(out.value), sourceFormat: out.numFmt || 'General' }));
}

test('导出后再读回，比较用的文本不变（回导调整按业务主键认行靠它）', () => {
  const samples = [
    cell('number', { rawLexicalValue: '123.0' }),
    cell('number', { rawLexicalValue: '1.5E3', sourceFormat: '#,##0.00' }),
    // 位数太多只能按文本写出：写出的须是规范写法，不能是带着尾零的原写法。
    cell('number', { rawLexicalValue: '123456789012345.0' }),
    cell('number', { rawLexicalValue: '12345678901234567890' }),
    cell('number', { rawLexicalValue: '46357', sourceFormat: 'yyyy-mm-dd' }),
    cell('number', { rawLexicalValue: '46357.395833333336', sourceFormat: 'yyyy-mm-dd hh:mm:ss' }),
    cell('number', { rawLexicalValue: '44895', sourceFormat: 'yyyy-mm-dd', sourceDateSystem: 1904 }),
    // 日期类型：午夜写出的是整数序号，读回来没有时间部分。
    cell('date', { rawLexicalValue: '2026-12-01T00:00:00', decodedSemanticValue: '2026-12-01T00:00:00' }),
    cell('date', { rawLexicalValue: '2026-12-01T09:30:00.750+08:00', decodedSemanticValue: '2026-12-01T09:30:00.750+08:00', sourceFormat: 'yyyy-mm-dd hh:mm:ss' }),
    cell('date', { rawLexicalValue: '2026-12-01T23:30:00-0800', decodedSemanticValue: '2026-12-01T23:30:00-0800' }),
    // 位数超出浮点精度、格式里又带时间段（零值一段）：仍须按文本保住每一位。
    cell('number', { rawLexicalValue: '123456789012345.68', sourceFormat: '0.00;[Red]0.00;h:mm' }),
    cell('number', { rawLexicalValue: '12345678901234567', sourceFormat: '0;[Red]0;h:mm' }),
    // 1904 工作簿：换算后的序号落到带条件格式的另一段，读回来仍须是日期。
    cell('number', { rawLexicalValue: '44895', sourceFormat: '[<45000]yyyy-mm-dd;0.00', sourceDateSystem: 1904 }),
    cell('number', { rawLexicalValue: '44895.5', sourceFormat: '[<45000]yyyy-mm-dd;0.00', sourceDateSystem: 1904 }),
    // 套了日期格式、但不在日期范围内的数（金额、八位数值日期）：不是日期，原数值不动。
    cell('number', { rawLexicalValue: '5000000', sourceFormat: 'yyyy-mm-dd', sourceDateSystem: 1904 }),
    cell('number', { rawLexicalValue: '20261201', sourceFormat: 'yyyy-mm-dd', sourceDateSystem: 1904 }),
    cell('number', { rawLexicalValue: '-3', sourceFormat: 'yyyy-mm-dd' }),
    cell('boolean', { decodedSemanticValue: true }),
    cell('text', { decodedSemanticValue: '123456789012345.0' })
  ];
  for (const sample of samples) {
    const stored = encodeCell(sample);
    assert.equal(textOf(reread(stored)), textOf(stored), JSON.stringify([sample.cellType, sample.rawLexicalValue ?? sample.decodedSemanticValue]));
  }
  // 日期类型套了只显示时间的格式：照原格式写出的话读回来是 46357.5，与另一个文本业务主键「46357.5」认成同一行。
  const timeOnly = encodeCell(cell('date', { rawLexicalValue: '2026-12-01T12:00:00', decodedSemanticValue: '2026-12-01T12:00:00', sourceFormat: 'hh:mm:ss' }));
  assert.deepEqual(timeOnly, { v: 46357.5, f: 'yyyy-mm-dd hh:mm:ss', t: '2026-12-01 12:00:00' });
  assert.equal(textOf(reread(timeOnly)), '2026-12-01 12:00:00');
  // 1904 工作簿里超出日期范围的数（不换算）：写到 1900 的文件里却落在日期范围内，照原格式写出读回来是 9995-12-31。
  for (const lexical of ['2957004', '2958000', '2958465']) {
    const stored = encodeCell(cell('number', { rawLexicalValue: lexical, sourceFormat: 'yyyy-mm-dd', sourceDateSystem: 1904 }));
    assert.deepEqual([stored, textOf(reread(stored))], [{ v: lexical, f: '@', t: lexical }, lexical]);
  }
  assert.equal(encodeCell(cell('number', { rawLexicalValue: '2958466', sourceFormat: 'yyyy-mm-dd', sourceDateSystem: 1904 })).v, 2958466);
  // 离午夜不到一个浮点刻度的时间：转成序号会进到第二天，按文本写出所写的那一天。
  const lateNumber = encodeCell(cell('number', { rawLexicalValue: '46357.999999999998', sourceFormat: 'yyyy-mm-dd hh:mm:ss' }));
  assert.deepEqual([lateNumber, dayOf(lateNumber) === dayOf('2026-12-01')], [{ v: '2026-12-01 23:59:59', f: '@', t: '2026-12-01 23:59:59' }, true]);
  const lateDate = encodeCell(cell('date', { rawLexicalValue: '2026-12-01T23:59:59.9999999Z', decodedSemanticValue: '2026-12-01T23:59:59.9999999Z',
    sourceFormat: 'yyyy-mm-dd hh:mm:ss' }));
  assert.deepEqual([lateDate, textOf(reread(lateDate))], [{ v: '2026-12-01 23:59:59', f: '@', t: '2026-12-01 23:59:59' }, '2026-12-01 23:59:59']);
  assert.equal(encodeCell(cell('date', { rawLexicalValue: '2026-12-01T23:59:59.999Z', decodedSemanticValue: '2026-12-01T23:59:59.999Z',
    sourceFormat: 'yyyy-mm-dd hh:mm:ss' })).t.slice(0, 10), '2026-12-01');
  const long = encodeCell(samples[2]);
  assert.deepEqual([long.v, long.t, outputOf(long).numFmt], ['123456789012345', '123456789012345', '@']);
  // 数值 123456789012345.0 与文本 "123456789012345.0" 是两个不同的标识，导出再读回后仍然不同。
  assert.notEqual(textOf(reread(long)), textOf(reread(encodeCell(samples.at(-1)))));
  assert.equal(textOf(encodeCell(samples[7])), '2026-12-01');
  assert.equal(textOf(encodeCell(samples[6])), '2026-12-01');
  assert.equal(outputOf(encodeCell(samples[6])).value, 46357, '1904 工作簿的日历日期换成 1900 的序号');
  assert.deepEqual(encodeCell(samples[10]), { v: '123456789012345.68', f: '@', t: '123456789012345.68' });
  assert.equal(encodeCell(samples[11]).v, '12345678901234567', '不经浮点（否则变成 …68，与另一个业务主键撞上）');
  assert.deepEqual(encodeCell(samples[12]), { v: 46357, f: 'yyyy-mm-dd', t: '2026-12-01' });
  assert.deepEqual(encodeCell(samples[13]), { v: 46357.5, f: 'yyyy-mm-dd hh:mm:ss', t: '2026-12-01 12:00:00' });
  // 5,000,000 套了日期格式：按 5000000 配对，写出的也是 5000000（不是加了 1462 的 5001462）。
  assert.deepEqual(encodeCell(samples[14]), { v: 5000000, f: 'yyyy-mm-dd', t: '5000000' });
  assert.equal(amountOf(encodeCell(samples[14])), '5000000');
  assert.deepEqual([encodeCell(samples[15]).v, dayOf(encodeCell(samples[15]))], [20261201, dayOf('2026-12-01')]);
});

test('1904 工作簿：只有日历日期才换算，金额、时刻与时长保持原数值', () => {
  const in1904 = (values) => encodeCell(cell('number', { sourceDateSystem: 1904, ...values }));
  // 零值一段写成时间的金额格式：100 仍是 100（换算会写成 1562，与对方行不再轧平）。
  const amount = in1904({ rawLexicalValue: '100', sourceFormat: '0.00;[Red]0.00;h:mm' });
  assert.deepEqual([amount.v, amount.t, amountOf(amount)], [100, '100', '100']);
  assert.equal(in1904({ rawLexicalValue: '0.5', sourceFormat: 'h:mm' }).v, 0.5);
  assert.equal(in1904({ rawLexicalValue: '0.5', sourceFormat: 'h:mm AM/PM' }).v, 0.5);
  assert.equal(in1904({ rawLexicalValue: '30.25', sourceFormat: '[h]:mm:ss' }).v, 30.25);
  assert.equal(in1904({ rawLexicalValue: '100', sourceFormat: '#,##0.00' }).v, 100);
  const date = in1904({ rawLexicalValue: '44895.5', sourceFormat: 'yyyy/m/d h:mm' });
  assert.deepEqual([date.v, date.t], [46357.5, '2026-12-01 12:00:00']);
});

test('金额与日期取值：无法确认的值返回 null', () => {
  assert.equal(amountOf('1,000.50'), '1000.5');
  assert.equal(amountOf('-0.00'), '0');
  for (const value of ['', null, 'abc', '1,00', '１００']) assert.equal(amountOf(value), null);
  assert.equal(dayOf('2026/12/1') - dayOf('20261130'), 1);
  assert.equal(dayOf('2026-12-01 23:59:59'), dayOf('2026-12-01'));
  for (const value of ['', '2026-02-30', '12/01/2026', '1899-12-31', '2026-13-01']) assert.equal(dayOf(value), null);
  // 文本里的时间戳（系统导出常见）：取所写的年月日，不做时区换算；时间不成立的不认。
  for (const value of ['2026-12-01T00:00:00Z', '2026-12-01T23:59:59+08:00', '2026-12-01 09:30:00.123+0800', '2026-12-01T09:30', '2026/12/1 9:05:00 Z']) {
    assert.equal(dayOf(value), dayOf('2026-12-01'), value);
  }
  for (const value of ['2026-12-01 29:72:88', '2026-12-01T24:00:00', '2026-12-01Z', '2026-12-01T09:30:00+8']) assert.equal(dayOf(value), null, value);
  // 八位年月日后面接着时间的写法同样认；八位后面不是空格或 T 的不认。
  for (const value of ['20261201 09:30:00', '20261201T09:30:00Z', '20261201 09:30']) assert.equal(dayOf(value), dayOf('2026-12-01'), value);
  for (const value of ['20261301 09:30:00', '20261201T25:00:00', '202612011', '20261201x', '20261201T09:30:00+15:00']) assert.equal(dayOf(value), null, value);
  // 时区偏移须成立（至多 ±14:00、分钟不过 59）；成立的照取所写的年月日，不换算。
  for (const value of ['2026-12-01T08:00:00+99:90', '2026-12-01T08:00:00+0861', '2026-12-01T08:00:00+2400', '2026-12-01T08:00:00+14:01',
    '2026-12-01T08:00:00-08:60']) assert.equal(dayOf(value), null, value);
  for (const value of ['2026-12-01T08:00:00+14:00', '2026-12-01T08:00:00-1200', '2026-12-01T08:00:00+05:45']) assert.equal(dayOf(value), dayOf('2026-12-01'), value);
});

test('调整摘要：一对里只有一行实际变了就提醒，整对粘回只改一行也算', () => {
  const outcomes = new Map([
    [1, { hit: HIT.PRECISE, pairNo: 1, partnerSeq: 2, writeoffType: '交易对冲', linkId: 'K1' }],
    [2, { hit: HIT.PRECISE, pairNo: 1, partnerSeq: 1, writeoffType: '交易对冲', linkId: 'K1' }]]);
  const keep = (seq) => ({ seq, action: 'set', writeoffType: '交易对冲', linkId: 'K1' });
  const cancel = (seq) => ({ seq, action: 'cancel', writeoffType: '', linkId: '' });
  // 整对粘回、只取消第一行：第二行没变，仍要提醒。
  assert.deepEqual(summarizeAdjustments(outcomes, [cancel(1), keep(2)]), { rows: 2, added: 0, changed: 0, cancelled: 1, unchanged: 1, halfPairs: 1 });
  assert.equal(summarizeAdjustments(outcomes, [{ ...keep(1), linkId: 'X' }, keep(2)]).halfPairs, 1);
  assert.equal(summarizeAdjustments(outcomes, [cancel(1)]).halfPairs, 1);
  // 两行都动了、或都原样粘回：不提醒。
  assert.equal(summarizeAdjustments(outcomes, [cancel(1), cancel(2)]).halfPairs, 0);
  assert.equal(summarizeAdjustments(outcomes, [keep(1), keep(2)]).halfPairs, 0);
});

test('读回已保存的配置：从未保存用默认值；读不出来、缺了哪一层都报错，不补默认值', () => {
  assert.deepEqual(parseStoredConfig(null), defaultConfig());
  const saved = normalizeConfig({ general: { fuzzy: { dateTolerance: 0 } }, channels: { 'JPM-US': { fuzzy: { dateTolerance: 3 } } } });
  assert.deepEqual(parseStoredConfig(JSON.stringify(saved)), saved);
  for (const broken of ['', '{"general":', 'null', '[]', '{}', '{"general":{"fuzzy":0},"channels":{}}',
    JSON.stringify({ ...saved, channels: { 'JPM-US': null } }), JSON.stringify({ general: saved.general }),
    JSON.stringify({ ...saved, general: { ...saved.general, fuzzy: {} } })]) {
    assert.throws(() => parseStoredConfig(broken), ConfigError, broken);
  }
  // 与存下的文本逐字比较：重复的键（后一个把日期边界从 0 天改成不限）、0.0 这样的写法解析后看不出来，同样不接受。
  const text = JSON.stringify(saved);
  assert.equal(text.split('"dateTolerance":0').length, 2);
  for (const replaced of ['"dateTolerance":0,"dateTolerance":null', '"dateTolerance":null,"dateTolerance":0', '"dateTolerance":0.0', '"dateTolerance":1e-999',
    ' "dateTolerance":0']) {
    assert.throws(() => parseStoredConfig(text.replace('"dateTolerance":0', replaced)), /不完整/, replaced);
  }
  // 普通对象上给 __proto__ 赋值留不下这一项：这个渠道名不接受。
  assert.throws(() => normalizeConfig(JSON.parse('{"channels":{"__proto__":{}}}')), /__proto__/);
  // 各层都在、里面的字段缺了（规范化会补成默认值）：同样不接受。带特征值与自定义规则的完整配置原样读回。
  const rich = normalizeConfig({ general: { backfill: { 渠道账单: { linkIdField: '订单号' } }, precise: { featureValueMatchEnabled: true,
    featureValues: [{ id: '1', name: '尾号', sourceField: '备注', separator: 'space', length: 6, letterPrefixCount: 2, digitsOnly: true }],
    featureValueMatchRule: { targetField: '扩展信息', operator: '包含', featureValueId: '1' },
    customRules: [{ conditions: [{ field: '备注', operator: '包含', otherField: '订单号' }] }] }, fuzzy: { dateTolerance: 2 } } });
  assert.deepEqual(parseStoredConfig(JSON.stringify(rich)), rich);
  const without = (mutate) => { const copy = JSON.parse(JSON.stringify(rich)); mutate(copy); return JSON.stringify(copy); };
  for (const broken of [without((c) => { c.general.backfill = {}; }), without((c) => { delete c.general.backfill['渠道账单'].linkIdField; }),
    without((c) => { c.general.precise = {}; }), without((c) => { delete c.general.precise.customRules; }),
    without((c) => { c.general.fuzzy.dateTolerance = '2'; })]) {
    assert.throws(() => parseStoredConfig(broken), /不完整/, broken);
  }
});

test('已存下的销账配置读回来一字不变：两种取法的特征值、特征值匹配、自定义规则、渠道专属配置', () => {
  // 照抄 v3.2.34 存下的文本，不由 normalizeConfig 现生成：键的先后、补的默认值变了，用户存过的配置就会在读回时被判为不完整。
  const stored = ['{"general":{"backfill":{"平盘交易单":{"writeoffType":"交易对冲","linkIdField":"业务主键"},"渠道账单":{"writeoffType":"其他","linkIdField":"订单号"}},',
    '"precise":{"featureValueMatchEnabled":true,"featureValues":[',
    '{"id":"fv-1","name":"参考号","sourceField":"备注","separator":"space","length":8,"letterPrefixCount":2,"digitsOnly":true,"sample":"FX123456","partialStart":null},',
    '{"id":"fv-2","name":"尾号","sourceField":"关联原单号","separator":"partial","partialStart":5,"length":null,"letterPrefixCount":null,"digitsOnly":false,"sample":""}],',
    '"featureValueMatchRule":{"targetField":"扩展信息","operator":"包含","featureValueId":"fv-1"},',
    '"customRules":[{"conditions":[{"field":"备注","operator":"包含","otherField":"订单号"},{"field":"卖出金额","operator":"等于","otherField":"买入金额"}]}]},',
    '"fuzzy":{"dateTolerance":2}},',
    '"channels":{"FX-SCB":{"backfill":{"平盘交易单":{"writeoffType":"交易对冲","linkIdField":"业务主键"},"渠道账单":{"writeoffType":"资金关联销账","linkIdField":"业务主键"}},',
    '"precise":{"featureValueMatchEnabled":false,"featureValues":[',
    '{"id":"fv-3","name":"批次","sourceField":"扩展信息","separator":"","length":null,"letterPrefixCount":null,"digitsOnly":true,"sample":"","partialStart":null}],',
    '"featureValueMatchRule":null,"customRules":[]},"fuzzy":{"dateTolerance":null}}}}'].join('');
  assert.equal(JSON.stringify(parseStoredConfig(stored)), stored);
});

test('配置：缺省值与规范化', () => {
  const config = normalizeConfig(undefined);
  assert.deepEqual(config, defaultConfig());
  assert.deepEqual(config.general.backfill, { 平盘交易单: { writeoffType: '交易对冲', linkIdField: '业务主键' },
    渠道账单: { writeoffType: '资金关联销账', linkIdField: '业务主键' } });
  assert.equal(config.general.fuzzy.dateTolerance, null);
  assert.equal(normalizeConfig({ general: { fuzzy: { dateTolerance: ' 3 ' } } }).general.fuzzy.dateTolerance, 3);
  assert.equal(compileProfile(normalizeConfig({ channels: { 'JPM-US': {} } }), 'JPM-US').usesChannelProfile, true);
  assert.equal(compileProfile(config, 'JPM-US').usesChannelProfile, false);
});

test('配置：不合格时给出原因', () => {
  const invalid = (raw, pattern) => assert.throws(() => normalizeConfig(raw), (error) => error instanceof ConfigError && pattern.test(error.message));
  invalid({ general: { backfill: { 平盘交易单: { writeoffType: '资金关联销账' } } } }, /平盘交易单」的销账类型无效/);
  invalid({ general: { backfill: { 渠道账单: { linkIdField: '主对账单号' } } } }, /关联ID 取值无效/);
  invalid({ general: { fuzzy: { dateTolerance: -1 } } }, /日期差额边界/);
  invalid({ general: { fuzzy: { dateTolerance: 1.5 } } }, /日期差额边界/);
  invalid({ general: { precise: { featureValueMatchEnabled: true } } }, /请先设置匹配规则/);
  invalid({ general: { precise: { featureValues: [{ id: '1', name: 'A', sourceField: '不存在', separator: '', length: 3 }] } } }, /取值字段不存在/);
  invalid({ general: { precise: { featureValues: [{ id: '1', name: 'A', sourceField: '备注', separator: 'partial', partialStart: 0 }] } } }, /起始位/);
  invalid({ general: { precise: { featureValues: [{ id: '1', name: 'A', sourceField: '备注', separator: '', length: 3 }],
    featureValueMatchRule: { targetField: '订单号', operator: '不等于', featureValueId: '1' } } } }, /比较方式无效/);
  invalid({ general: { precise: { customRules: [{ conditions: [] }] } } }, /没有条件/);
  invalid({ general: { precise: { customRules: [{ conditions: [{ field: '订单号', operator: '等于', otherField: '' }] }] } } }, /请选择/);
  invalid({ channels: { 'CITI-SG': { fuzzy: { dateTolerance: 'x' } } } }, /换汇渠道「CITI-SG」：日期差额边界/);
});

test('特征值取值：拆分取符合条件的一段，或从第 N 位取到末尾', () => {
  assert.equal(extractFeature('pay REF-AB12345 ok', { separator: 'space', length: null, letterPrefixCount: null, digitsOnly: false, sample: '' }), 'pay');
  assert.equal(extractFeature('x/AB12345/y', { separator: 'slash', length: 7, letterPrefixCount: 2, digitsOnly: true }), 'AB12345');
  assert.equal(extractFeature(' HEDGE-0099 ', { separator: 'partial', partialStart: 7 }), '0099');
  assert.equal(extractFeature('', { separator: 'partial', partialStart: 1 }), '');
});

const adjustRow = (rowNumber, values) => ({ rowNumber, cells: WRITEOFF_HEADERS.map((header) => values[header] ?? null) });
const participants = new Map([['K1', 1], ['K2', 2], ['K3', 3], ['K4', 4]]);

test('调整：按业务主键认行，都填为销账、都空为取消', () => {
  const parsed = parseAdjustments([adjustRow(2, { 业务主键: 'K3', 销账类型: '其他', 关联ID: 'X-1' }), adjustRow(3, { 业务主键: ' K1 ' })], participants);
  assert.deepEqual(parsed, { ok: true, adjustments: [
    { seq: 3, bizKey: 'K3', action: 'set', writeoffType: '其他', linkId: 'X-1', rowNumber: 2 },
    { seq: 1, bizKey: 'K1', action: 'cancel', writeoffType: '', linkId: '' , rowNumber: 3 }] });
});

test('调整的销账类型须是这一行订单类型可用的：错字、别的订单类型的类型都不接受，订单类型取原表的', () => {
  const orderTypes = new Map([[1, '平盘交易单'], [2, '渠道账单'], [3, '手工单'], [4, '平盘交易单']]);
  const item = (seq, writeoffType, rowNumber) => ({ seq, bizKey: `K${seq}`, action: writeoffType ? 'set' : 'cancel', writeoffType, linkId: writeoffType ? 'REF' : '', rowNumber });
  const check = (items) => checkWriteoffTypes(items, (seq) => orderTypes.get(seq));
  assert.deepEqual(check([item(1, '交易对冲', 2), item(1, '其他', 3), item(2, '资金关联销账', 4), item(3, '资金关联销账', 5), item(4, '', 6)]), []);
  const errors = check([item(1, '资金关联销账', 2), item(2, '交易对冲', 3), item(4, '交易冲对', 4), item(3, '交易冲对', 5)]);
  assert.deepEqual(errors.map((error) => error.row), [2, 3, 4, 5]);
  assert.equal(errors[0].message, '业务主键「K1」：销账类型「资金关联销账」不是「平盘交易单」可用的销账类型（可用：交易对冲、其他）');
  assert.equal(errors[3].message, '业务主键「K3」：销账类型「交易冲对」不是可用的销账类型（可用：交易对冲、其他、资金关联销账）');
  // 订单类型正好是对象的继承属性名：照样按“其他订单类型”处理，不报程序错误。
  for (const orderType of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.deepEqual(checkWriteoffTypes([item(1, '其他', 2)], () => orderType), [], orderType);
    assert.equal(checkWriteoffTypes([item(1, '交易冲对', 2)], () => orderType).length, 1, orderType);
  }
});

test('调整：任一行不合格整份不接受', () => {
  const parsed = parseAdjustments([adjustRow(2, { 销账类型: '其他', 关联ID: 'X' }), adjustRow(3, { 业务主键: 'K9', 销账类型: '其他', 关联ID: 'X' }),
    adjustRow(4, { 业务主键: 'K1', 销账类型: '其他' }), adjustRow(5, { 业务主键: 'K2', 销账类型: '其他', 关联ID: 'X' }),
    adjustRow(6, { 业务主键: 'K2' })], participants);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.errorCount, 4);
  assert.deepEqual(parsed.errors.map((item) => item.row), [2, 3, 4, 6]);
  assert.match(parsed.errors[3].message, /与第 5 行重复/);
});

test('调整合并：原样粘回的行不算已调整，改了销账类型或关联ID、新增的才算', () => {
  const outcomes = new Map([[1, { hit: HIT.FUZZY, pairNo: 1, partnerSeq: 2, writeoffType: '交易对冲', linkId: 'K1' }],
    [2, { hit: HIT.FUZZY, pairNo: 1, partnerSeq: 1, writeoffType: '交易对冲', linkId: 'K1' }]]);
  const final = applyAdjustments(outcomes, [{ seq: 1, action: 'set', writeoffType: '交易对冲', linkId: 'K1' },
    { seq: 2, action: 'set', writeoffType: '交易对冲', linkId: 'K9' }, { seq: 3, action: 'set', writeoffType: '其他', linkId: 'K9' }]);
  assert.deepEqual([1, 2, 3].map((seq) => [final.get(seq).hit, final.get(seq).adjusted]), [[HIT.FUZZY, false], [HIT.FUZZY, true], [HIT.MANUAL, true]]);
});

test('调整合并：覆盖保留原命中类型，新增为人工调整，取消后不再销账', () => {
  const outcomes = new Map([
    [1, { hit: HIT.PRECISE, pairNo: 1, partnerSeq: 2, writeoffType: '交易对冲', linkId: 'K1' }],
    [2, { hit: HIT.PRECISE, pairNo: 1, partnerSeq: 1, writeoffType: '交易对冲', linkId: 'K1' }]]);
  const adjustments = [{ seq: 1, bizKey: 'K1', action: 'cancel', writeoffType: '', linkId: '' },
    { seq: 2, bizKey: 'K2', action: 'set', writeoffType: '其他', linkId: 'K3' },
    { seq: 3, bizKey: 'K3', action: 'set', writeoffType: '其他', linkId: 'K3' }];
  const final = applyAdjustments(outcomes, adjustments);
  assert.equal(final.has(1), false);
  assert.deepEqual(final.get(2), { hit: HIT.PRECISE, pairNo: 1, writeoffType: '其他', linkId: 'K3', adjusted: true });
  assert.deepEqual(final.get(3), { hit: HIT.MANUAL, pairNo: null, writeoffType: '其他', linkId: 'K3', adjusted: true });
  assert.deepEqual(summarizeAdjustments(outcomes, adjustments), { rows: 3, added: 1, changed: 1, cancelled: 1, unchanged: 0, halfPairs: 0 });
  assert.equal(summarizeAdjustments(outcomes, adjustments.slice(0, 1)).halfPairs, 1);
  assert.deepEqual(applyAdjustments(outcomes, []).get(1), { hit: HIT.PRECISE, pairNo: 1, writeoffType: '交易对冲', linkId: 'K1', adjusted: false });
});
