'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FlowConfigError,
  LIMITS,
  describeHeaderDifference,
  groupsOverlap,
  headersMatch,
  normalizeFlow,
  normalizeValueList
} = require('../../../../src/backend/table-file-processing/flow-config');

const HEADERS = ['Currency', 'Region', 'Amount', 'Date'];
const group = (fileName, conditions) => ({ fileName, conditions: Object.entries(conditions).map(([field, values]) => ({ field, values })) });
const flow = (overrides = {}, config = {}) => ({
  name: '月度拆分',
  chain: 'merge-split',
  ...overrides,
  config: {
    expectedHeaders: HEADERS,
    split: { mode: 'field', groups: [group('USD', { Currency: 'USD' }), group('HKD', { Currency: 'HKD' })] },
    output: { format: 'xlsx', fieldFormats: [] },
    pivots: [],
    ...config
  }
});
const rejects = (input, pattern, options) => assert.throws(() => normalizeFlow(input, options), (error) => {
  assert.ok(error instanceof FlowConfigError, `应为 FlowConfigError：${error && error.stack}`);
  assert.match(error.message, pattern);
  return true;
});

test('值清单：按行拆开，去首尾空格、空行与重复，保持填写顺序', () => {
  assert.deepEqual(normalizeValueList(' USD \r\n\nHKD\nUSD\n  ', '值清单'), ['USD', 'HKD']);
  assert.deepEqual(normalizeValueList(['a', ' a', 'A'], '值清单'), ['a', 'A']);
  assert.throws(() => normalizeValueList('x'.repeat(LIMITS.valueLength + 1), '值清单'), /超过 500 个字的值/);
});

test('分组不重叠才能保存：两个分组须至少在一个共同字段上值清单互不相交', () => {
  const g = (conditions) => ({ conditions: Object.entries(conditions).map(([field, values]) => ({ field, values })) });
  assert.equal(groupsOverlap(g({ Currency: ['USD'] }), g({ Currency: ['HKD'] })), false);
  assert.equal(groupsOverlap(g({ Currency: ['USD', 'HKD'] }), g({ Currency: ['HKD'] })), true, '同一字段有相同的值');
  assert.equal(groupsOverlap(g({ Currency: ['USD'] }), g({ Region: ['HK'] })), true, '没有共同字段，无法断定不重叠');
  assert.equal(groupsOverlap(g({ Currency: ['USD'], Region: ['HK'] }), g({ Currency: ['USD'], Region: ['US'] })), false, '共同字段里有一个不相交即可');
  assert.equal(groupsOverlap(g({ Currency: ['USD'], Region: ['HK'] }), g({ Currency: ['USD'] })), true, '一组是另一组的子集');

  rejects(flow({}, { split: { mode: 'field', groups: [group('A', { Currency: 'USD' }), group('B', { Region: 'HK' })] } }),
    /分组 1「A」与分组 2「B」可能同时命中同一行，不能保存/);
  const saved = normalizeFlow(flow({}, { split: { mode: 'field', groups: [
    group('USD-HK', { Currency: 'USD', Region: 'HK' }), group('USD-US', { Currency: 'USD', Region: 'US\nCA' }), group('其他币种', { Currency: 'HKD\nJPY' })
  ] } }));
  assert.deepEqual(saved.config.split.groups[1], { fileName: 'USD-US', conditions: [{ field: 'Currency', values: ['USD'] }, { field: 'Region', values: ['US', 'CA'] }] });
});

test('取值按原文比较、区分大小写：usd 与 USD 视为不同的值', () => {
  const saved = normalizeFlow(flow({}, { split: { mode: 'field', groups: [group('大写', { Currency: 'USD' }), group('小写', { Currency: 'usd' })] } }));
  assert.equal(saved.config.split.groups.length, 2);
});

test('流程名称与输出文件名：不可重名（不分大小写）、不可用系统不允许的字符与保留名', () => {
  rejects(flow({ name: '  ' }), /请填写流程名称/);
  rejects(flow({ name: 'a/b' }), /包含系统不允许的字符/);
  rejects(flow({ name: 'CON' }), /是系统保留名称/);
  rejects(flow({ name: 'Abc' }), /已经有名为「Abc」的流程/, { existingNames: ['abc'] });
  assert.equal(normalizeFlow(flow({ name: ' 月度拆分 ' })).name, '月度拆分');
  rejects(flow({}, { split: { mode: 'field', groups: [group('USD', { Currency: 'USD' }), group('usd', { Currency: 'HKD' })] } }), /分组 2与分组 1 的输出文件名重复/);
  rejects(flow({}, { split: { mode: 'field', groups: [group('a.', { Currency: 'USD' })] } }), /不能以点或空格结尾/);
  rejects(flow({}, { alsoOutputMerged: true, split: { mode: 'field', groups: [group('月度拆分', { Currency: 'USD' })] } }), /分组 1 的输出文件名与合并文件（月度拆分）同名/);
  assert.equal(normalizeFlow(flow({}, { split: { mode: 'field', groups: [group('USD.xlsx', { Currency: 'USD' })] } })).config.split.groups[0].fileName, 'USD', '填了扩展名时去掉');
});

test('字段必须在样例表头里且唯一；分组条件不能缺字段、缺值或重复字段', () => {
  rejects(flow({}, { expectedHeaders: [] }), /请先读取样例文件/);
  rejects(flow({}, { split: { mode: 'field', groups: [group('A', { Channel: 'x' })] } }), /字段「Channel」不在样例文件的表头里/);
  rejects(flow({}, { expectedHeaders: ['Currency', 'Amount', 'Currency'] }), /字段「Currency」在表头里出现了 2 次/);
  rejects(flow({}, { split: { mode: 'field', groups: [{ fileName: 'A', conditions: [{ field: '', values: 'x' }] }] } }), /分组 1第 1 个条件没有选字段/);
  rejects(flow({}, { split: { mode: 'field', groups: [group('A', { Currency: ' \n ' })] } }), /没有填值/);
  rejects(flow({}, { split: { mode: 'field', groups: [{ fileName: 'A', conditions: [{ field: 'Currency', values: 'USD' }, { field: 'Currency', values: 'HKD' }] }] } }), /字段「Currency」出现了两次/);
  rejects(flow({}, { split: { mode: 'field', groups: [] } }), /请至少配置一个分组/);
  // 没被用到的重复列名不影响保存
  assert.equal(normalizeFlow(flow({}, { expectedHeaders: ['Currency', 'Memo', 'Memo'] })).config.expectedHeaders.length, 3);
});

test('处理链路：「合并」不带拆分设置；「同时输出合并文件」只在「合并 → 拆分」生效；按行数每份至少 100 行', () => {
  const merge = normalizeFlow(flow({ chain: 'merge' }, { alsoOutputMerged: true, split: { mode: 'field', groups: [] } }));
  assert.equal(merge.config.split, null);
  assert.equal(merge.config.alsoOutputMerged, false);
  assert.equal(normalizeFlow(flow({ chain: 'split' }, { alsoOutputMerged: true })).config.alsoOutputMerged, false);
  assert.equal(normalizeFlow(flow({}, { alsoOutputMerged: true })).config.alsoOutputMerged, true);
  rejects(flow({ chain: 'other' }), /请选择处理链路/);
  rejects(flow({}, { split: { mode: 'rows', rowsPerFile: 99 } }), /每份行数请填 100 以上的整数/);
  rejects(flow({}, { split: { mode: 'rows', rowsPerFile: 100.5 } }), /每份行数请填 100 以上的整数/);
  assert.deepEqual(normalizeFlow(flow({}, { split: { mode: 'rows', rowsPerFile: '500000' } })).config.split, { mode: 'rows', rowsPerFile: 500000, groups: [] });
});

test('输出设置与数透表的校验', () => {
  const pivot = (overrides = {}) => ({ sheetName: '汇总', rowFields: ['Currency'], columnField: 'Region', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], ...overrides });
  const saved = normalizeFlow(flow({}, {
    output: { format: 'csv', fieldFormats: [{ field: 'Amount', type: 'number' }] },
    pivots: [pivot({ filters: [{ field: 'Currency', op: 'in', values: 'USD\nHKD' }, { field: 'Region', op: 'notEmpty', values: '忽略' }] })]
  }));
  assert.equal(saved.config.output.format, 'csv');
  assert.deepEqual(saved.config.pivots[0].filters, [{ field: 'Currency', op: 'in', values: ['USD', 'HKD'] }, { field: 'Region', op: 'notEmpty', values: [] }]);
  assert.equal(saved.config.pivots[0].totalRow, true);

  rejects(flow({}, { output: { format: 'xlsx', fieldFormats: [{ field: 'Amount', type: 'number' }, { field: 'Amount', type: 'text' }] } }), /字段格式里「Amount」配置了两次/);
  rejects(flow({}, { output: { format: 'xlsx', fieldFormats: [{ field: 'Amount', type: 'date' }] } }), /没有选数据格式/);
  rejects(flow({}, { pivots: [pivot({ sheetName: 'common(2)' })] }), /与明细 sheet 重名/);
  rejects(flow({}, { pivots: [pivot({ sheetName: 'a/b' })] }), /不能包含/);
  rejects(flow({}, { pivots: [pivot({ sheetName: 'History' })] }), /Excel 的保留名称/);
  // 输出 csv 时字段格式不生效、界面上也改不了：没填完或对不上表头的行直接丢掉，不拦着保存；填好的保留。
  const csvOutput = normalizeFlow(flow({}, { output: { format: 'csv', fieldFormats: [
    { field: '', type: 'number' }, { field: 'Amount', type: 'number' }, { field: 'Gone', type: 'text' }, { field: 'Amount', type: 'text' }, { field: 'Date', type: '' }
  ] } }));
  assert.deepEqual(csvOutput.config.output, { format: 'csv', fieldFormats: [{ field: 'Amount', type: 'number' }] });
  rejects(flow({}, { output: { format: 'xlsx', fieldFormats: [{ field: '', type: 'number' }] } }), /字段格式第 1 行/);
  // 数量上限按丢掉无效行之后算：200 个填好的加 1 个空行可以保存，201 个填好的不行。
  const wide = Array.from({ length: 201 }, (_item, index) => `F${index + 1}`);
  const wideFormats = wide.map((field) => ({ field, type: 'text' }));
  const wideFlow = (fieldFormats, format = 'csv') => ({ name: '宽表', chain: 'merge', config: { expectedHeaders: wide, output: { format, fieldFormats }, pivots: [] } });
  assert.equal(normalizeFlow(wideFlow([...wideFormats.slice(0, 200), { field: '', type: 'number' }])).config.output.fieldFormats.length, 200);
  rejects(wideFlow(wideFormats), /字段格式最多配置 200 个/);
  rejects(wideFlow(wideFormats, 'xlsx'), /字段格式最多配置 200 个/);
  rejects(flow({}, { pivots: [pivot(), pivot({ sheetName: ' 汇总 ' })] }), /与前面的数透表重复/);
  rejects(flow({}, { pivots: [pivot({ rowFields: [] })] }), /至少要选一个行字段/);
  rejects(flow({}, { pivots: [pivot({ columnField: 'Currency' })] }), /列字段「Currency」已经是行字段/);
  rejects(flow({}, { pivots: [pivot({ valueFields: [] })] }), /至少要选一个值字段/);
  rejects(flow({}, { pivots: [pivot({ valueFields: [{ field: 'Amount', agg: 'sum' }, { field: 'Amount', agg: 'sum' }] })] }), /同一种汇总方式配置了两次/);
  rejects(flow({}, { pivots: [pivot({ filters: [{ field: 'Currency', op: 'eq', values: 'USD\nHKD' }] })] }), /只能填一个值；要填多个请用「属于清单」/);
  rejects(flow({}, { pivots: [pivot({ filters: [{ field: 'Currency', op: 'ne', values: '' }] })] }), /没有填值/);
});

test('表头核对：列名、列序、大小写都要一致；末尾的空列不算；不一致时指出是哪一列', () => {
  assert.equal(headersMatch(HEADERS, [...HEADERS, '', '']), true);
  assert.equal(headersMatch(HEADERS, ['Currency', 'Region', 'amount', 'Date']), false);
  assert.equal(headersMatch(HEADERS, ['Region', 'Currency', 'Amount', 'Date']), false);
  assert.deepEqual(describeHeaderDifference(HEADERS, ['Currency', 'Region', 'Amt']), [
    '列数不同：流程要求 4 列，文件有 3 列',
    '第 3 列：流程要求「Amount」，文件是「Amt」',
    '第 4 列：流程要求「Date」，文件是「（无）」'
  ]);
});
