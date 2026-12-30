'use strict';

// v3.2.35「存在Pending账单」的设置校验与逐行判定（spec：changes/v3.2.35/feat/statement-pending-bill/spec.md §3.1、§3.6）

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const XLSX = require('xlsx');

const { buildMappedRows } = require('../../../../src/backend/file-service');
const { planPendingBills } = require('../../../../src/backend/file-service/pending-bill-plan');
const { buildFeatureFilterToken } = require('../../../../src/backend/file-service/feature-filter');
const { buildLogicValueFeatureCandidate, buildLogicValueToken } = require('../../../../src/backend/file-service/logic-value');
const {
  buildPendingBillIdentityKey,
  buildPendingBillIdentityLabel,
  collectPendingBillFeatureIds,
  collectPendingBillSourceFields,
  collectPendingBillTargets,
  compilePendingBillConfig,
  normalizePendingBillConfig,
  resolveIdentityPartsFromSource,
  validatePendingBillConfig
} = require('../../../../src/backend/file-service/pending-bill');

const HEADERS = ['日期', '账号', '币种', '收入', '支出', '流水号', '状态', '摘要'];
const feature = (id, name, sourceField, overrides = {}) => ({
  id, name, sourceField, separator: '', length: 3, letterPrefixCount: null, digitsOnly: false, sample: '', ...overrides
});
const NUMBER_FEATURE = feature('f-no', '流水编号', '流水号');
const STATUS_FEATURE = feature('f-st', '状态值', '状态');
const numberRef = buildLogicValueFeatureCandidate('f-no');
const statusRef = buildLogicValueFeatureCandidate('f-st');

const rule = (field, ...values) => values.map((value, index) => ({ seq: index + 1, conditions: [{ field, op: '等于', value }] }));
const config = (overrides = {}) => ({
  identityFields: ['流水号'],
  rules: { pending: rule('状态', 'pending'), clear: rule('状态', 'paid'), reverse: rule('状态', 'cancel', 'reversal') },
  ...overrides
});
const invalid = (raw, pattern, options = { headers: HEADERS }) => assert.throws(
  () => validatePendingBillConfig(raw, options),
  (error) => error.code === 'PENDING_BILL_CONFIG_INVALID' && pattern.test(error.message)
);
const indexOf = (headers = HEADERS) => new Map(headers.map((header, index) => [header, index]));
const rowOf = (values) => HEADERS.map((header) => values[header] ?? '');

test('设置规范化：接受对象与 JSON 字符串，去空去重并保持拼接顺序；没有内容时为 null', () => {
  const normalized = normalizePendingBillConfig(JSON.stringify(config({ identityFields: [' 流水号 ', '', '摘要', '流水号'] })));
  assert.deepEqual(normalized.identityFields, ['流水号', '摘要']);
  assert.deepEqual(normalizePendingBillConfig(normalized), normalized);
  ['', '  ', '不是 JSON', null, [], {}, { identityFields: [], rules: {} }].forEach((raw) => assert.equal(normalizePendingBillConfig(raw), null));
});

test('校验：识别字段、过渡态规则与至少一种终态规则都要有；字段须在模板表头中', () => {
  assert.deepEqual(validatePendingBillConfig(config(), { headers: HEADERS }).identityFields, ['流水号']);
  invalid(null, /请先在【设置】中选择识别字段/);
  invalid(config({ identityFields: [] }), /请选择识别字段/);
  invalid(config({ rules: { clear: rule('状态', 'paid') } }), /请设置「过渡态」的判定规则/);
  invalid(config({ rules: { pending: rule('状态', 'pending') } }), /至少设置一种终态/);
  invalid(config({ identityFields: ['不存在'] }), /映射字段不存在：不存在/);
  invalid(config({ rules: { ...config().rules, reverse: rule('没有这一列', 'cancel') } }), /映射字段不存在：没有这一列/);
  // 只设一种终态即可
  assert.ok(validatePendingBillConfig(config({ rules: { pending: rule('状态', 'pending'), reverse: rule('状态', 'cancel') } }), { headers: HEADERS }));
});

test('校验：识别字段与判定规则用到同一个源字段时拦截，拼接与特征值按源字段检查', () => {
  const options = { headers: HEADERS, featureFilters: [NUMBER_FEATURE, STATUS_FEATURE] };
  invalid(config({ identityFields: ['状态'] }), /识别字段「状态」.*同一个源字段「状态」/, options);
  invalid(config({ identityFields: ['流水号', '状态'] }), /识别字段「状态」/, options);
  invalid(config({ identityFields: [statusRef] }), /特征值「状态值」.*「状态」/, options);
  invalid(config({ rules: { ...config().rules, clear: rule(numberRef, 'x') } }), /特征值「流水编号」用到同一个源字段「流水号」/, options);
  assert.ok(validatePendingBillConfig(config({ identityFields: [numberRef, '摘要'] }), options));
  invalid(config({ identityFields: [numberRef] }), /特征值不存在/, { headers: HEADERS, featureFilters: [] });
});

test('引用收集：特征值与源表头字段分开', () => {
  const raw = config({ identityFields: ['流水号', numberRef], rules: { ...config().rules, reverse: rule(statusRef, 'cancel') } });
  assert.deepEqual(collectPendingBillFeatureIds(raw).sort(), ['f-no', 'f-st']);
  assert.deepEqual(collectPendingBillSourceFields(raw).sort(), ['流水号', '状态'].sort());
  assert.deepEqual(collectPendingBillFeatureIds(null), []);
});

test('逐行判定：三类状态、不匹配、命中多类规则', () => {
  const { classify } = compilePendingBillConfig(config({
    rules: { ...config().rules, clear: [...rule('状态', 'paid'), { seq: 2, conditions: [{ field: '摘要', op: '等于', value: '结清' }] }] }
  }), { sourceIndexByField: indexOf() });
  const state = (values) => { const { state: value, matched } = classify(rowOf(values)); return [value, matched]; };
  assert.deepEqual(state({ 状态: 'pending' }), ['pending', ['pending']]);
  assert.deepEqual(state({ 状态: 'paid' }), ['clear', ['clear']]);
  assert.deepEqual(state({ 状态: 'reversal' }), ['reverse', ['reverse']]);
  assert.deepEqual(state({ 状态: 'review' }), ['', []]);
  assert.deepEqual(state({ 状态: 'cancel', 摘要: '结清' }), ['', ['clear', 'reverse']]);
});

test('判定规则读取的源列：三类规则都算，特征值按它的源字段；不含识别字段（v3.2.38 比较账单内容时不看这些列）', () => {
  const columnsOf = (rules) => {
    const { stateColumns } = compilePendingBillConfig(config({ rules }), {
      sourceIndexByField: indexOf(), featureFilters: [STATUS_FEATURE], hasFeatureValues: true
    });
    return Array.from(new Set(stateColumns)).sort((left, right) => left - right).map((index) => HEADERS[index]);
  };
  assert.deepEqual(columnsOf(config().rules), ['状态']);
  assert.deepEqual(columnsOf({ pending: rule(statusRef, 'pen'), clear: rule('摘要', '入账'), reverse: rule('状态', 'cancel') }), ['状态', '摘要']);
});

test('识别值：取源字段原文、只去首尾空白，按顺序拼接；特征值取筛选后的值', () => {
  const { classify } = compilePendingBillConfig(config({ identityFields: ['流水号', '摘要'] }), { sourceIndexByField: indexOf() });
  assert.deepEqual(classify(rowOf({ 流水号: ' 0012 ', 摘要: 'A' })).parts, ['0012', 'A']);
  const byFeature = compilePendingBillConfig(config({ identityFields: [numberRef] }), {
    sourceIndexByField: indexOf(), featureFilters: [feature('f-no', '流水编号', '摘要', { separator: 'space', length: 4, digitsOnly: true })]
  });
  assert.deepEqual(byFeature.classify(rowOf({ 摘要: '货款 1234 尾款' })).parts, ['1234']);
});

test('识别值读不准（超出可精确读取位数的数值单元格）时标出', () => {
  const { classify } = compilePendingBillConfig(config(), { sourceIndexByField: indexOf() });
  assert.equal(classify(rowOf({ 流水号: 'TX1' })).unverified, false);
  assert.equal(classify(rowOf({ 流水号: 12345678901234567890 })).unverified, true);
});

test('识别值不会把不同的拼接认成相同；全空时没有识别值，说明文字略去空的部分', () => {
  assert.notEqual(buildPendingBillIdentityKey(['A', 'BC']), buildPendingBillIdentityKey(['AB', 'C']));
  assert.notEqual(buildPendingBillIdentityKey(['A', '']), buildPendingBillIdentityKey(['', 'A']));
  assert.equal(buildPendingBillIdentityKey(['', ' ']), '');
  assert.equal(buildPendingBillIdentityLabel(['A', '', 'B']), 'A + B');
});

test('改识别字段后用保存的原始明细重算；缺字段或特征值不存在时为 null', () => {
  const source = { 流水号: 'TX1', 摘要: '货款' };
  assert.deepEqual(resolveIdentityPartsFromSource(source, { identityFields: ['摘要', '流水号'] }), ['货款', 'TX1']);
  assert.equal(resolveIdentityPartsFromSource(source, { identityFields: ['参考号'] }), null);
  assert.equal(resolveIdentityPartsFromSource(source, { identityFields: [numberRef] }, []), null);
  assert.deepEqual(resolveIdentityPartsFromSource(source, { identityFields: [numberRef] }, [NUMBER_FEATURE]), ['TX1']);
});

// backlog B355：按位置截取的特征值没有长度等三项条件，只有起始位
const partialFeature = (id, name, sourceField, partialStart) => feature(id, name, sourceField, { separator: 'partial', length: null, partialStart });

test('「取筛选字段的部分值作为特征值」作识别字段与判定条件：前缀随状态变时仍认定为同一笔，不足起始位时没有识别值', () => {
  const featureFilters = [partialFeature('f-no', '流水编号', '摘要', 5), partialFeature('f-st', '状态值', '状态', 4)];
  const byPartial = validatePendingBillConfig(config({
    identityFields: [numberRef],
    rules: { pending: rule(statusRef, 'PEND'), clear: rule(statusRef, 'PAID'), reverse: rule(statusRef, 'CNCL') }
  }), { headers: HEADERS, featureFilters });
  const { classify } = compilePendingBillConfig(byPartial, { sourceIndexByField: indexOf(), featureFilters });
  const result = (values) => { const { state, parts, stateText } = classify(rowOf(values)); return [state, parts, stateText]; };
  assert.deepEqual(result({ 摘要: 'PND-TX5', 状态: 'ST PEND' }), ['pending', ['TX5'], 'PEND']);
  assert.deepEqual(result({ 摘要: 'CXL-TX5', 状态: 'ST CNCL' }), ['reverse', ['TX5'], 'CNCL']);
  assert.deepEqual(result({ 摘要: ' FIN-TX5 ', 状态: 'ST PAID' }), ['clear', ['TX5'], 'PAID']);
  assert.equal(buildPendingBillIdentityKey(result({ 摘要: 'PND-', 状态: 'ST PEND' })[1]), '');
  // 有内容却没取到，与整格为空分开标出
  assert.deepEqual(['PND-', '', 'PND-TX5'].map((text) => classify(rowOf({ 摘要: text, 状态: 'ST PEND' })).identityMissed), [true, undefined, undefined]);
  assert.deepEqual(resolveIdentityPartsFromSource({ 摘要: 'PND-TX5' }, byPartial, featureFilters), ['TX5']);
  // 截取的位置不同也算同一个源字段，仍不能同时作识别字段与判定条件
  invalid({ ...byPartial, identityFields: [numberRef] }, /用到同一个源字段「状态」/, {
    headers: HEADERS, featureFilters: [partialFeature('f-no', '流水编号', '状态', 1), featureFilters[1]]
  });
});

test('来源用到 Pending字段的输出列：直接映射、拼接、逻辑取值、特征值；账户、金额、日期列除外', () => {
  const targets = collectPendingBillTargets({
    config: config(),
    featureFilters: [NUMBER_FEATURE, STATUS_FEATURE],
    lookups: [{
      BillDate: '日期', MerchantId: '状态', 'Credit Amount': '收入',
      TransactionId: '流水号',
      Remark: '状态',
      Channel: '状态',
      Purpose: ['摘要', '状态'],
      PayerName: buildLogicValueToken(['摘要', '状态']),
      PayeeName: buildFeatureFilterToken('f-st'),
      PayerCardNo: buildFeatureFilterToken('f-no'),
      ExtraInformation: '__FIXED__:状态'
    }],
    extraSources: [{ targetField: 'ChequeNo', sourceField: '状态' }, { targetField: 'Balance', sourceField: '状态' }]
  });
  assert.deepEqual(targets.sort(), ['ChequeNo', 'PayeeName', 'PayerName', 'Purpose', 'Remark'].sort());
});

test('buildMappedRows：勾选时给每个源行带上判定与源行引用，不改映射结果；未勾选时没有任何标记', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-bill-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const inputFilePath = path.join(directory, 'a.csv');
  fs.writeFileSync(inputFilePath, [HEADERS,
    ['2026-12-18', 'A1', 'USD', '10', '', 'TX1', 'pending', '货款'],
    ['2026-12-18', 'A1', 'USD', '', '4', 'TX2', 'paid', '退款']
  ].map((row) => row.join(',')).join('\n'), 'utf8');
  const map = (pendingBillConfig) => buildMappedRows({
    inputFilePath,
    orderedTargetFields: ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'Remark'],
    mappingByField: { BillDate: '日期', MerchantId: '账号', Currency: '币种', 'Credit Amount': '收入', 'Debit Amount': '支出', Remark: '状态' },
    expectedSourceHeaders: HEADERS,
    pendingBillConfig
  });
  const mapped = map({ ...normalizePendingBillConfig(config()), templateId: 7 });
  const plain = map(null);
  assert.deepEqual(mapped.map((row) => Array.from(row)), plain.map((row) => Array.from(row)));
  assert.equal(plain.pendingBill, undefined);
  assert.ok(plain.rowMetas.every((meta) => !Object.hasOwn(meta, 'pendingBill')));
  assert.deepEqual([mapped.pendingBill.templateId, mapped.rowMetas.map((meta) => meta.pendingBill.targets)], [7, [['Remark'], ['Remark']]]);
  assert.deepEqual(mapped.rowMetas.map((meta) => [meta.pendingBill.state, meta.pendingBill.parts, meta.pendingBill.stateText]),
    [['pending', ['TX1'], 'pending'], ['clear', ['TX2'], 'paid']]);
});

// 按文件原文写一份账单并映射；rows 为原文，extension 为 .xls 时即制表符分隔的文本型工作簿
function mapFile(t, rows, { extension = '.csv', separator = ',', ...options } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-bill-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const inputFilePath = path.join(directory, `a${extension}`);
  fs.writeFileSync(inputFilePath, `\uFEFF${[HEADERS, ...rows].map((row) => row.join(separator)).join('\n')}\n`, 'utf8');
  return buildMappedRows({
    inputFilePath,
    orderedTargetFields: ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'Transaction Description'],
    mappingByField: { BillDate: '日期', MerchantId: '账号', Currency: '币种', 'Credit Amount': '收入', 'Debit Amount': '支出', 'Transaction Description': '摘要' },
    expectedSourceHeaders: HEADERS,
    singleDateFilter: () => true,
    pendingBillConfig: normalizePendingBillConfig(options.config || config()),
    ...options.overrides
  });
}

test('文本型 .xls：识别值与存下的明细取单元格原文，00123 与 123 是两笔；金额与日期映射不变', (t) => {
  const mapped = mapFile(t, [
    ['20261218', 'A1', 'USD', '100', '', '00123', 'pending', '货款'], ['20261218', 'A1', 'USD', '100', '', '123', 'cancel', '货款']
  ], { extension: '.xls', separator: '\t' });
  const marks = mapped.rowMetas.map((meta) => meta.pendingBill);
  assert.deepEqual(marks.map((mark) => [mark.parts, mark.unverified, mark.source[5]]), [[['00123'], false, '00123'], [['123'], false, '123']]);
  assert.deepEqual(mapped.slice(1).map((row) => String(row[3])), ['100', '100']);
  // 特征值同样按原文截取
  const byFeature = mapFile(t, [['20261218', 'A1', 'USD', '100', '', '00123', 'pending', '货款']], {
    extension: '.xls', separator: '\t', config: config({ identityFields: [numberRef] }), overrides: { featureFilters: [feature('f-no', '流水编号', '流水号', { length: 5 })] }
  });
  assert.deepEqual(byFeature.rowMetas[0].pendingBill.parts, ['00123']);
  const byPartial = mapFile(t, [['20261218', 'A1', 'USD', '100', '', '00123', 'pending', '货款']], {
    extension: '.xls', separator: '\t', config: config({ identityFields: [numberRef] }), overrides: { featureFilters: [partialFeature('f-no', '流水编号', '流水号', 2)] }
  });
  assert.deepEqual(byPartial.rowMetas[0].pendingBill.parts, ['0123']);
});

test('原生 .xlsx：识别字段是公式或错误值时标为无法核对，这些列不存进明细；="…" 写死的文本照常；映射结果不变', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-bill-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const inputFilePath = path.join(directory, 'a.xlsx');
  const row = (id, note = '货款') => ['2026-12-18', 'A1', 'USD', 100, '', id, 'pending', note];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([HEADERS, row('TX1', { t: 's', v: '货款', f: 'A2' }),
    row({ t: 's', v: 'TX2', f: 'H2' }), row({ t: 's', v: 'TX3', f: '"TX3"' }), row({ t: 'e', v: 42 }), row({ t: 's', v: 'TX1', f: '"TX5"' })]), 'Sheet1');
  XLSX.writeFile(workbook, inputFilePath);
  const map = (pendingBillConfig) => buildMappedRows({
    inputFilePath,
    orderedTargetFields: ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Transaction Description'],
    mappingByField: { BillDate: '日期', MerchantId: '账号', Currency: '币种', 'Credit Amount': '收入', 'Transaction Description': '摘要' },
    expectedSourceHeaders: HEADERS, singleDateFilter: () => true, pendingBillConfig
  });
  const mapped = map(normalizePendingBillConfig(config()));
  assert.deepEqual(mapped.rowMetas.map(({ pendingBill }) => [pendingBill.parts[0], pendingBill.unverified, pendingBill.unreadable]).slice(0, 3),
    [['TX1', false, [7]], ['TX2', true, [5]], ['TX3', false, []]]);
  // 错误值无法核对；写死的文本与存的结果不同（结果没有随公式更新）时以公式里写的为准，存下的明细也是
  assert.deepEqual([3, 4].map((index) => mapped.rowMetas[index].pendingBill.unverified), [true, false]);
  assert.deepEqual([mapped.rowMetas[4].pendingBill.parts, mapped.rowMetas[4].pendingBill.source[5]], [['TX5'], 'TX5']);
  assert.deepEqual(mapped.map((item) => Array.from(item)), map(null).map((item) => Array.from(item)));
});

test('重算识别值：存下的明细里超出可精确读取位数的数字、当时原文无法核对而没有存下的列都算不出', () => {
  assert.equal(resolveIdentityPartsFromSource({ 编号: 9007199254740992 }, { identityFields: ['编号'] }), null);
  assert.deepEqual(resolveIdentityPartsFromSource({ 编号: 9007199254740991 }, { identityFields: ['编号'] }), ['9007199254740991']);
});

const SPLIT = {
  enabled: true,
  billSplitRows: [
    { seqNo: 1, rowStatus: 'completed', mergedGroupSeq: null, currencySourceField: '币种', creditSourceField: '收入', debitSourceField: '' },
    { seqNo: 2, rowStatus: 'completed', mergedGroupSeq: null, currencySourceField: '币种', creditSourceField: '', debitSourceField: '支出', isFeeBill: true }
  ],
  reuseModuleMapping: true,
  feeFieldMappings: [{ templateField: 'Transaction Description', valueType: 'field', value: '状态' }]
};

test('拆分账单：各输出行分别记自己取自 Pending字段的列；取消后金额全部归零时仍留下状态，不进明细', (t) => {
  const mapped = mapFile(t, [
    ['2026-12-18', 'A1', 'USD', '100', '2', 'TX1', 'pending', '货款'], ['2026-12-18', 'A1', 'USD', '0', '0', 'TX2', 'cancel', '货款']
  ], { overrides: { billSplitMerge: SPLIT } });
  assert.deepEqual(mapped.rowMetas.map((meta) => [meta.sourceRowNumber, meta.pendingBill.state, meta.pendingBill.targets]),
    [[2, 'pending', []], [2, 'pending', ['Transaction Description']], [3, 'reverse', []]]);
  assert.deepEqual(mapped[3].slice(1, 5), ['A1', 'USD', '', '']);
});

test('拆分账单：金额全部归零、仍为过渡态的同样留下参与比对；状态命中多类规则的由处理计划拒绝', (t) => {
  const zero = mapFile(t, [['2026-12-18', 'A1', 'USD', '0', '0', 'TX2', 'pending', '货款']], { overrides: { billSplitMerge: SPLIT } });
  assert.deepEqual(zero.rowMetas.map((meta) => meta.pendingBill.state), ['pending']);
  const rules = config().rules;
  const both = config({ rules: { ...rules, clear: rules.reverse } });
  const mapped = mapFile(t, [
    ['2026-12-18', 'A1', 'USD', '0', '0', 'TX2', 'cancel', '货款'], ['2026-12-18', 'A1', 'USD', '5', '0', 'TX3', 'paid', '货款']
  ], { config: both, overrides: { billSplitMerge: SPLIT } });
  assert.deepEqual(mapped.rowMetas.map((meta) => [meta.sourceRowNumber, meta.pendingBill.matched]), [[2, ['clear', 'reverse']], [3, []]]);
  assert.throws(() => planPendingBills({ entries: [{ filePath: '/a.csv', detailRows: Object.assign(mapped, {
    singleDateFilter: { bankName: 'B', usesBalance: true, batchOnly: true, droppedRows: [] }
  }) }], hasBalance: () => false }), (error) => /第 2 行：同时命中/.test(error.detailLines.join()));
});

// v3.2.38「需要币种映射」⚠️ 资金口径：渠道取消后把金额改成 0，它的币种写法认不出时按原文另成一笔，与同批的 paid 对不上，不再报终态冲突
test('需要币种映射：没有发生额、但命中判定规则的行，币种写法没有配置时同样整份不生成；其他没有发生额的行不看', (t) => {
  const map = (rows, currencyValueMapping = { templateName: 'T', pairs: [{ source: '美元（现汇）', currency: 'USD' }] }) => mapFile(t, rows, {
    overrides: { currencyMappings: [{ simpleChinese: '美元', englishCode: 'USD' }], currencyValueMapping }
  });
  const row = (currency, amount, status) => ['2026-12-28', 'A1', currency, amount, '0', 'R1', status, '货款'];
  const entry = (name, detailRows) => ({ filePath: `/${name}`, detailRows: Object.assign(detailRows, {
    singleDateFilter: { bankName: 'B', usesBalance: true, batchOnly: true, droppedRows: [] }
  }) });
  assert.throws(() => map([row('USD', '1', 'paid'), row('美元现汇', '0', 'cancel'), row('CA', '0', 'other'), row('CA', '0', 'pending')]), (error) => (
    error.code === 'CURRENCY_VALUE_UNMAPPED' && error.detailLines.length === 2
      && /「美元现汇」：第 3 行/.test(error.detailLines[0]) && /「CA」：第 5 行/.test(error.detailLines[1])
  ));
  assert.deepEqual(map([row('USD', '1', 'paid'), row('CA', '0', 'other')]).slice(1).map((mapped) => mapped[2]), ['USD', 'CA']);
  // 配置后换成同一个币种，两份文件的终态冲突照常报出
  assert.throws(() => planPendingBills({
    entries: [entry('1.csv', map([row('USD', '100', 'paid')])), entry('2.csv', map([row('美元（现汇）', '0', 'cancel')]))], hasBalance: () => false
  }), (error) => error.code === 'PENDING_BILL_ROWS_INVALID' && /终态不同/.test(error.detailLines.join()));
});

test('拆分账单第一行没有金额：留占位行，币种照拆分设置第一行取；合并后净额为 0 的一组同样；第一行有金额时只标出它', (t) => {
  const headers = HEADERS.concat('手续费', '手续费币种');
  const [main, fee] = SPLIT.billSplitRows;
  const split = (rows) => ({ ...SPLIT, feeFieldMappings: [], billSplitRows: rows });
  const map = (rows, billSplitMerge, overrides = {}) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-bill-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const inputFilePath = path.join(directory, 'a.csv');
    fs.writeFileSync(inputFilePath, `\uFEFF${[headers, ...rows].map((row) => row.join(',')).join('\n')}\n`, 'utf8');
    const mapped = buildMappedRows({
      inputFilePath, orderedTargetFields: ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount'],
      mappingByField: { BillDate: '日期', MerchantId: '账号', Currency: '币种', 'Credit Amount': '收入', 'Debit Amount': '支出' },
      expectedSourceHeaders: headers, singleDateFilter: () => true, pendingBillConfig: normalizePendingBillConfig(config()), billSplitMerge, ...overrides
    });
    return mapped.slice(1).map((row, index) => {
      const { lead = false, placeholder = false } = mapped.rowMetas[index].pendingBill;
      return [row[2], row[3], row[4], lead, placeholder];
    });
  };
  const two = split([main, { ...fee, currencySourceField: '手续费币种', debitSourceField: '手续费' }]);
  const row = (credit, feeAmount, currency = 'USD') => ['2026-12-18', 'A1', currency, credit, '', 'TX1', 'pending', '货款', feeAmount, 'EUR'];
  assert.deepEqual(map([row('100', '2')], two), [['USD', '100', '', true, false], ['EUR', '', '2', false, false]]);
  assert.deepEqual(map([row('0', '2')], two), [['USD', '0', '', true, true], ['EUR', '', '2', false, false]]);
  assert.deepEqual(map([row('100', '0')], two), [['USD', '100', '', true, false]]);
  assert.deepEqual(map([row('0', '0')], two), [['USD', '', '', true, true]]);
  // 状态不在判定规则里的：还有其他行输出时同样留，要按第一行认定是不是已有记录的那一笔；一行都不输出的不留
  const failed = (credit, feeAmount) => row(credit, feeAmount).map((value) => (value === 'pending' ? 'failed' : value));
  assert.deepEqual(map([failed('0', '2')], two), [['USD', '0', '', true, true], ['EUR', '', '2', false, false]]);
  assert.deepEqual(map([failed('0', '0')], two), []);
  // 第 1、3 行合并，净额为 0 时整组不输出；只剩第 2 行
  const merged = split([
    { ...main, mergedGroupSeq: 1 }, { ...fee, currencySourceField: '手续费币种', debitSourceField: '手续费' },
    { ...main, seqNo: 3, mergedGroupSeq: 1, creditSourceField: '', debitSourceField: '收入' }
  ]);
  assert.deepEqual(map([row('100', '2')], merged), [['USD', '0', '', true, true], ['EUR', '', '2', false, false]]);
  // 合并后有净额：合并出的那一行就是第一行
  const netted = split([{ ...main, mergedGroupSeq: 1 }, { ...fee, mergedGroupSeq: 1, debitSourceField: '手续费' }]);
  assert.deepEqual(map([row('100', '2')], netted).map(([currency, , , ...flags]) => [currency, ...flags]), [['USD', true, false]]);
  // v3.2.38「需要币种映射」⚠️ 资金口径：占位行按换后的币种认定是哪一笔。写法没有配置时同样整份不生成，否则记录的币种是 CA，
  //   以后补上配置就认不出是同一笔，取消时不冲销；一行都不输出的，命中判定规则时才要认得出
  const currencyMappings = [{ englishCode: 'USD', chineseName: '美元' }, { englishCode: 'EUR', chineseName: '欧元' }];
  const mapped = { currencyMappings, currencyValueMapping: { templateName: 'T', pairs: [{ source: 'US', currency: 'USD' }] } };
  assert.deepEqual(map([row('0', '2', 'US')], two, mapped), [['USD', '0', '', true, true], ['EUR', '', '2', false, false]]);
  assert.throws(() => map([row('0', '2', 'US'), row('0', '2', 'CA')], two, mapped),
    (error) => /「CA」：第 3 行/.test(error.detailLines.join()) && error.detailLines.length === 1);
  assert.throws(() => map([row('0', '0', 'CA')], two, mapped), (error) => /「CA」：第 2 行/.test(error.detailLines.join()));
  assert.deepEqual(map([row('0', '0', 'CA').map((value) => (value === 'pending' ? 'failed' : value))], two, mapped), []);
  assert.deepEqual(map([row('0', '0', 'US')], two, mapped), [['USD', '', '', true, true]]);
  assert.deepEqual(map([row('0', '2', 'CA')], two, { currencyMappings }), [['CA', '0', '', true, true], ['EUR', '', '2', false, false]]);
});
