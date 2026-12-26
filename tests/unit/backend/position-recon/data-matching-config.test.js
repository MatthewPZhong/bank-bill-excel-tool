'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const BASE = '../../../../src/backend/position-recon';
const { STATEMENT_HEADERS, BANK_HEADERS } = require(`${BASE}/data-matching/definitions`);
const { defaultProfile, defaultConfig, normalizeConfig, parseStoredConfig, profileFor, compileRules, flowValue, orderValue } = require(`${BASE}/data-matching/config`);
const { ConfigError, normalizeFeatureValue } = require(`${BASE}/match-rules`);

const GENERAL = '通用配置：';
const general = (profile) => ({ general: profile });
const invalid = (raw, message) => assert.throws(() => normalizeConfig(raw), (error) => {
  assert.equal(error.message, message);
  return error instanceof ConfigError && error.code === 'POSITION_RECON_CONFIG_INVALID';
});
const LINE = { enabled: true, orderDate: 'settle', relation: 'either', lateDays: 14, earlyDays: 14 };
const withLine = (line, { side = 'sell', level = 'fuzzy', key = 'bill' } = {}) => general({ dates: { [side]: { [level]: { [key]: line } } } });
const lineOf = (line) => normalizeConfig(withLine(line)).general.dates.sell.fuzzy.bill;
const FEATURE = { id: 'fv-1', name: '参考号', sourceField: 'Payment Detail', separator: 'space', length: 8, letterPrefixCount: 2, digitsOnly: true };
const CONDITION = { featureValueId: '', field: 'ReconciliationId', operator: '等于', orderField: '业务订单号' };
const RULE = { side: 'sell', enabled: true, conditions: [CONDITION], lateDays: 14, earlyDays: 14 };
const withRule = (rule, featureValues = [FEATURE]) => general({ featureValues, rules: [rule] });

// 存下来的格式：键的先后也算在内（读回时逐字比较），改了它就要迁移用户已保存的配置。
const LINES_TEXT = '{"exact":{"bill":{"enabled":true,"orderDate":"settle","relation":"same","lateDays":null,"earlyDays":null},'
  + '"value":{"enabled":false,"orderDate":"bill","relation":"same","lateDays":null,"earlyDays":null}},'
  + '"fuzzy":{"bill":{"enabled":true,"orderDate":"settle","relation":"either","lateDays":14,"earlyDays":14},'
  + '"value":{"enabled":true,"orderDate":"bill","relation":"either","lateDays":14,"earlyDays":14}}}';
const PROFILE_HEAD = '{"mainId":{"source":"order","field":"业务订单号"},"direction":"late","nearDays":7,';
const DEFAULT_TEXT = `{"general":${PROFILE_HEAD}"dates":{"sell":${LINES_TEXT},"buy":${LINES_TEXT}},"featureValues":[],"rules":[]},"channels":{}}`;

test('默认值：晚于等于优先、先配 7 天；精准只启用 BillDate 对交割日期，模糊两行前后各 14 天；卖出、买入相同，没有规则', () => {
  assert.equal(JSON.stringify(defaultConfig()), DEFAULT_TEXT);
  for (const raw of [undefined, null, {}, { general: null, channels: null }, { general: {} }, { general: { dates: { sell: {}, buy: { exact: {}, fuzzy: { value: null } } }, featureValues: null, rules: null } }]) {
    assert.deepEqual(normalizeConfig(raw), defaultConfig());
  }
  // 每次给的都是新的一份：改了其中一份，别的渠道、下一次取到的默认值不跟着变。
  const config = normalizeConfig({ channels: { 'FX-SCB': {}, 'FX-HSBC': {} } });
  config.channels['FX-SCB'].dates.sell.fuzzy.bill.lateDays = 1;
  config.channels['FX-SCB'].rules.push(RULE);
  assert.deepEqual([config.general, config.channels['FX-HSBC'], defaultProfile()], [JSON.parse(DEFAULT_TEXT).general, JSON.parse(DEFAULT_TEXT).general, JSON.parse(DEFAULT_TEXT).general]);
});

test('读回：从未保存用默认值；写死的已存文本读回来一字不变；读不出来、少一项、多一项、写法不同都报错', () => {
  assert.deepEqual(parseStoredConfig(null), defaultConfig());
  assert.deepEqual(parseStoredConfig(undefined), defaultConfig());
  const stored = `{"general":{"mainId":{"source":"flow","field":"ReconciliationId"},"direction":"early","nearDays":0,"dates":{"sell":${LINES_TEXT},"buy":${LINES_TEXT}},`
    + '"featureValues":[{"id":"fv-1","name":"参考号","sourceField":"Payment Detail","separator":"space","length":8,"letterPrefixCount":2,"digitsOnly":true,"sample":"","partialStart":null},'
    + '{"id":"fv-2","name":"尾号","sourceField":"CustomerRef","separator":"partial","partialStart":5,"length":null,"letterPrefixCount":null,"digitsOnly":false,"sample":""}],'
    + '"rules":[{"side":"sell","enabled":true,"conditions":[{"featureValueId":"fv-1","field":"","operator":"包含于","orderField":"备注"},'
    + '{"featureValueId":"","field":"Currency","operator":"等于","orderField":"卖出币种"}],"lateDays":14,"earlyDays":0},'
    + '{"side":"buy","enabled":false,"conditions":[{"featureValueId":"fv-2","field":"","operator":"包含","orderField":"BankRef(BUY)"}],"lateDays":30,"earlyDays":30}]},'
    + `"channels":{"FX-SCB":${PROFILE_HEAD}"dates":{"sell":${LINES_TEXT},"buy":${LINES_TEXT}},"featureValues":[],"rules":[]}}}`;
  for (const text of [DEFAULT_TEXT, stored]) {
    assert.equal(JSON.stringify(parseStoredConfig(text)), text);
    assert.equal(JSON.stringify(normalizeConfig(JSON.parse(text))), text, '再保存一次也不变');
  }
  const broken = (text) => assert.throws(() => parseStoredConfig(text), (error) => error instanceof ConfigError && /^已保存的配置内容(不完整|无法读取)，请重新保存一次配置$/.test(error.message), text);
  ['', '{"general":', 'null', '[]', '{}', '"x"', '{"general":{},"channels":{}}', ` ${DEFAULT_TEXT}`].forEach(broken);
  for (const [from, to] of [['"nearDays":0', '"nearDays":0,"nearDays":7'], ['"nearDays":0', '"nearDays":"0"'], ['"nearDays":0', '"nearDays":0.0'], ['"nearDays":0,', ''], ['"direction":"early"', '"direction":"early","extra":1'],
    ['"lateDays":14,"earlyDays":0', '"earlyDays":0,"lateDays":14'], ['"enabled":false,"conditions"', '"conditions"'], ['"featureValueId":"","field":"Currency"', '"field":"Currency"'], ['"FX-SCB":', '" FX-SCB":'],
    ['{"enabled":true,"orderDate":"settle","relation":"same","lateDays":null,"earlyDays":null}', '{"enabled":true,"orderDate":"settle","relation":"same","lateDays":0,"earlyDays":0}'],
    ['"id":"fv-2"', '"id":"fv-1"']]) {
    assert.ok(stored.includes(from), from);
    broken(stored.replace(from, to));
  }
});

test('天数：按先后关系取用得到的，用不到的与停用而留空的都是 null；数字文本也认', () => {
  const read = (values) => { const { lateDays, earlyDays } = lineOf({ ...LINE, ...values }); return [lateDays, earlyDays]; };
  assert.deepEqual(read({ relation: 'same' }), [null, null]);
  assert.deepEqual(read({ relation: 'late', lateDays: 3 }), [3, null]);
  assert.deepEqual(read({ relation: 'early', earlyDays: 3 }), [null, 3]);
  assert.deepEqual(read({ lateDays: ' 3 ', earlyDays: '0' }), [3, 0]);
  assert.deepEqual(read({ lateDays: 3660, earlyDays: 0 }), [3660, 0]);
  // 用不到的不看填的是什么。
  assert.deepEqual(read({ relation: 'late', earlyDays: 'x' }), [14, null]);
  assert.deepEqual(read({ relation: 'same', lateDays: -1, earlyDays: '' }), [null, null]);
  // 停用的行：留空可以，填了就照存，下次启用时还在。
  assert.deepEqual(read({ enabled: false, lateDays: '', earlyDays: null }), [null, null]);
  assert.deepEqual(read({ enabled: false, lateDays: '5', earlyDays: undefined }), [5, null]);
  // 这一行没有给的其他项取默认值。
  assert.deepEqual(lineOf({ enabled: false }), { enabled: false, orderDate: 'settle', relation: 'either', lateDays: null, earlyDays: null });

  const where = `${GENERAL}卖出的模糊命中「BillDate」：`;
  for (const value of [null, undefined, '', '  ']) {
    invalid(withLine({ ...LINE, lateDays: value }), `${where}请填写晚最多差几天`);
    invalid(withLine({ ...LINE, relation: 'early', earlyDays: value }), `${where}请填写早最多差几天`);
  }
  for (const value of [-1, 1.5, 3661, '3661', '1.5', '+3', '３', 'x', NaN, true, [3]]) {
    invalid(withLine({ ...LINE, lateDays: value }), `${where}晚最多差几天须为 0–3660 的整数`);
    invalid(withLine({ ...LINE, enabled: false, earlyDays: value }), `${where}早最多差几天须为 0–3660 的整数`);
  }
});

test('先配几天以内的、先配哪个方向：0 天可以；清空了要求填写，不悄悄变回 7 天', () => {
  for (const [value, expected] of [[0, 0], ['7', 7], [3660, 3660], [undefined, 7]]) assert.equal(normalizeConfig(general({ nearDays: value })).general.nearDays, expected);
  for (const value of [null, '', ' ']) invalid(general({ nearDays: value }), `${GENERAL}请填写先配几天以内的`);
  for (const value of [-1, 0.5, 3661, 'x', false]) invalid(general({ nearDays: value }), `${GENERAL}先配几天以内的须为 0–3660 的整数`);
  for (const value of ['late', 'early', 'either']) assert.equal(normalizeConfig(general({ direction: value })).general.direction, value);
  invalid(general({ direction: '' }), `${GENERAL}请选择先配哪个方向`);
  invalid(general({ direction: 'constructor' }), `${GENERAL}先配哪个方向无效：constructor`);
});

test('日期行：报错写明通用还是哪个渠道、哪一边、哪一行；同一边的精准、模糊不能全都停用', () => {
  invalid(withLine({ ...LINE, orderDate: 'finish' }, { side: 'buy', level: 'exact', key: 'value' }), `${GENERAL}买入的精准命中「ValueDate」：平盘单日期无效：finish`);
  invalid({ channels: { 'FX-SCB': withLine({ ...LINE, relation: 'before' }).general } }, '换汇渠道「FX-SCB」：卖出的模糊命中「BillDate」：先后关系无效：before');
  invalid(withLine({ ...LINE, orderDate: ' ' }), `${GENERAL}卖出的模糊命中「BillDate」：请选择平盘单日期`);
  invalid(withLine({ ...LINE, relation: '' }), `${GENERAL}卖出的模糊命中「BillDate」：请选择先后关系`);
  invalid(withLine({ ...LINE, enabled: 'true' }), `${GENERAL}卖出的模糊命中「BillDate」：是否启用的取值无效`);
  invalid(withLine('x'), `${GENERAL}卖出的模糊命中「BillDate」：格式不正确`);
  invalid(general({ dates: { buy: { exact: [] } } }), `${GENERAL}买入的精准命中格式不正确`);
  invalid(general({ dates: { buy: 1 } }), `${GENERAL}买入的日期设置格式不正确`);
  for (const orderDate of ['settle', 'bill', 'trade', 'create', 'value']) assert.equal(lineOf({ ...LINE, orderDate }).orderDate, orderDate);

  const off = { bill: { enabled: false }, value: { enabled: false } };
  const dates = (side, levels) => general({ dates: { [side]: levels } });
  for (const [side, name] of [['sell', '卖出'], ['buy', '买入']]) {
    invalid(dates(side, { exact: off, fuzzy: off }), `${GENERAL}${name}的精准命中、模糊命中不能全都停用，请至少启用一行日期`);
    invalid({ channels: { 'FX-HSBC': dates(side, { exact: off, fuzzy: off }).general } }, `换汇渠道「FX-HSBC」：${name}的精准命中、模糊命中不能全都停用，请至少启用一行日期`);
    // 只停用其中一套可以。
    for (const levels of [{ exact: off }, { fuzzy: off }]) assert.ok(normalizeConfig(dates(side, levels)));
  }
});

test('主对账ID 的取值字段：平盘单、银行流水的任一列', () => {
  for (const [source, headers] of [['order', STATEMENT_HEADERS], ['flow', BANK_HEADERS]]) {
    for (const field of headers) assert.deepEqual(normalizeConfig(general({ mainId: { source, field } })).general.mainId, { source, field });
  }
  const where = `${GENERAL}主对账ID 的取值字段：`;
  invalid(general({ mainId: { source: 'order', field: 'ReconciliationId' } }), `${where}平盘单没有「ReconciliationId」这一列`);
  invalid(general({ mainId: { source: 'flow', field: '业务订单号' } }), `${where}银行流水没有「业务订单号」这一列`);
  invalid(general({ mainId: { source: 'flow' } }), `${where}请选择取哪一列`);
  invalid(general({ mainId: { field: '业务订单号' } }), `${where}请选择取哪种数据`);
  invalid(general({ mainId: { source: 'bank', field: 'BizId' } }), `${where}取哪种数据无效：bank`);
  invalid(general({ mainId: 'BizId' }), `${where}格式不正确`);
});

test('特征值：取值字段是银行对账单的列；不给清单时仍是销账那 26 列', () => {
  const [feature] = normalizeConfig(general({ featureValues: [FEATURE] })).general.featureValues;
  assert.deepEqual(feature, { ...FEATURE, sample: '', partialStart: null });
  assert.deepEqual(normalizeFeatureValue({ ...FEATURE, sourceField: '备注' }, ''), { ...FEATURE, sourceField: '备注', sample: '', partialStart: null });
  assert.throws(() => normalizeFeatureValue(FEATURE, ''), /取值字段不存在：Payment Detail/);
  invalid(general({ featureValues: [{ ...FEATURE, sourceField: '备注' }] }), `${GENERAL}特征值「参考号」：取值字段不存在：备注`);
  invalid({ channels: { 'FX-SCB': { featureValues: [{ ...FEATURE, separator: 'partial', partialStart: 0 }] } } }, '换汇渠道「FX-SCB」：特征值「参考号」：起始位须为 1–200 的整数');
  invalid(general({ featureValues: [{ ...FEATURE, length: null, letterPrefixCount: null, digitsOnly: false }] }), `${GENERAL}特征值「参考号」：特征长度、前几位英文、纯数字至少设置一项`);
  invalid(general({ featureValues: [FEATURE, { ...FEATURE, name: '尾号' }] }), `${GENERAL}特征值编号重复：fv-1`);
  invalid(general({ featureValues: [FEATURE, { ...FEATURE, id: 'fv-2' }] }), `${GENERAL}特征值名重复：参考号`);
  invalid(general({ featureValues: {} }), `${GENERAL}特征值列表格式不正确`);
  const many = (count) => general({ featureValues: Array.from({ length: count }, (_item, index) => ({ ...FEATURE, id: `fv-${index}`, name: `特征${index}` })) });
  assert.equal(normalizeConfig(many(50)).general.featureValues.length, 50);
  invalid(many(51), `${GENERAL}特征值最多 50 个`);
});

test('字段规则：缺省值、条数上限与每种报错', () => {
  const [rule] = normalizeConfig(withRule({ side: 'buy', conditions: [{ field: ' BizId ', operator: '包含', orderField: '备注' }] })).general.rules;
  assert.deepEqual(rule, { side: 'buy', enabled: true, conditions: [{ featureValueId: '', field: 'BizId', operator: '包含', orderField: '备注' }], lateDays: 14, earlyDays: 14 });
  assert.deepEqual(normalizeConfig(withRule({ ...RULE, enabled: false, lateDays: '0', earlyDays: 3660 })).general.rules[0], { ...RULE, enabled: false, lateDays: 0, earlyDays: 3660 });
  for (const operator of ['等于', '包含', '包含于']) assert.equal(normalizeConfig(withRule({ ...RULE, conditions: [{ ...CONDITION, operator }] })).general.rules[0].conditions[0].operator, operator);

  const group = `${GENERAL}字段规则第 1 组`;
  invalid(withRule('x'), `${group}格式不正确`);
  invalid(withRule({ ...RULE, side: '' }), `${group}：请选择管卖出流水还是买入流水`);
  invalid(withRule({ ...RULE, side: 'both' }), `${group}：管卖出流水还是买入流水无效：both`);
  invalid(withRule({ ...RULE, enabled: 1 }), `${group}（卖出）：是否启用的取值无效`);
  invalid(withRule({ ...RULE, conditions: [] }), `${group}（卖出）没有条件`);
  invalid(withRule({ ...RULE, conditions: {} }), `${group}（卖出）的条件格式不正确`);
  for (const value of [null, '']) invalid(withRule({ ...RULE, lateDays: value }), `${group}（卖出）：请填写晚最多差几天`);
  invalid(withRule({ ...RULE, side: 'buy', earlyDays: 3661 }), `${group}（买入）：早最多差几天须为 0–3660 的整数`);
  // 第几组、第几条、哪个渠道。
  invalid({ channels: { 'FX-SCB': { rules: [RULE, { ...RULE, side: 'buy', conditions: [CONDITION, { ...CONDITION, field: '备注' }] }] } } },
    '换汇渠道「FX-SCB」：字段规则第 2 组（买入）第 2 条：银行单字段不存在：备注');
  for (const [values, message] of [[{ featureValueId: 'fv-1' }, '银行单字段与特征值只能选一个'], [{ field: '' }, '请选择银行单字段或特征值'], [{ field: '', featureValueId: 'fv-9' }, '选用的特征值不存在'],
    [{ operator: '' }, '请选择比较方式与平盘单字段'], [{ orderField: '' }, '请选择比较方式与平盘单字段'], [{ operator: '不等于' }, '比较方式无效：不等于'], [{ orderField: 'BizKey' }, '平盘单字段不存在：BizKey'],
    [{ field: 3 }, '格式不正确']]) {
    invalid(withRule({ ...RULE, conditions: [{ ...CONDITION, ...values }] }), `${group}（卖出）第 1 条：${message}`);
  }
  // 特征值按各自的配置算：渠道专属配置里的规则不能用通用配置的特征值。
  invalid({ general: { featureValues: [FEATURE] }, channels: { 'FX-SCB': { rules: [{ ...RULE, conditions: [{ ...CONDITION, field: '', featureValueId: 'fv-1' }] }] } } },
    '换汇渠道「FX-SCB」：字段规则第 1 组（卖出）第 1 条：选用的特征值不存在');

  const rules = (groups, conditions) => general({ rules: Array.from({ length: groups }, () => ({ ...RULE, conditions: Array(conditions).fill(CONDITION) })) });
  assert.equal(normalizeConfig(rules(20, 10)).general.rules.length, 20);
  invalid(rules(21, 1), `${GENERAL}字段规则最多 20 组`);
  invalid(rules(1, 11), `${group}（卖出）最多 10 条条件`);
});

test('按渠道取配置：有专属的用专属的，没有的用通用的；渠道名去首尾空格、不能重复', () => {
  const config = normalizeConfig({ general: { nearDays: 3 }, channels: { ' FX-SCB ': { direction: 'either' }, constructor: { nearDays: 1 } } });
  assert.deepEqual(profileFor(config, 'FX-SCB'), { profile: { ...defaultProfile(), direction: 'either' }, usesChannelProfile: true });
  assert.deepEqual(profileFor(config, 'FX-HSBC'), { profile: config.general, usesChannelProfile: false });
  // 渠道名正好是对象的继承属性名：填了的取得到，没填的不会误取。
  assert.equal(profileFor(config, 'constructor').profile.nearDays, 1);
  assert.equal(profileFor(config, 'toString').usesChannelProfile, false);
  invalid({ channels: { 'FX-SCB': {}, 'FX-SCB ': {} } }, '换汇渠道「FX-SCB」的配置重复');
  invalid({ channels: { ' ': {} } }, '按渠道配置缺少换汇渠道名');
  invalid(JSON.parse('{"channels":{"__proto__":{}}}'), '换汇渠道名称不能是「__proto__」');
  invalid({ channels: [] }, '按渠道配置的格式不正确');
  invalid({ channels: { 'FX-SCB': 'x' } }, '换汇渠道「FX-SCB」：格式不正确');
  invalid([], '配置格式不正确');
});

test('编译规则：只留启用的、保留原来的下标，字段换成列号；取特征值的用它的取值字段', () => {
  const tail = { id: 'fv-2', name: '尾号', sourceField: 'CustomerRef', separator: 'partial', partialStart: 5 };
  const second = { ...RULE, side: 'buy', lateDays: 3, earlyDays: 0, conditions: [CONDITION, { featureValueId: 'fv-2', field: '', operator: '包含于', orderField: 'BankRef(BUY)' }] };
  const profile = normalizeConfig(general({ featureValues: [FEATURE, tail], rules: [{ ...RULE, enabled: false }, second, RULE] })).general;
  const compiled = compileRules(profile);
  assert.deepEqual(compiled.map((rule) => rule.index), [1, 2]);
  assert.deepEqual(compiled[0], { index: 1, side: 'buy', lateDays: 3, earlyDays: 0, conditions: [
    { feature: null, fieldIndex: BANK_HEADERS.indexOf('ReconciliationId'), operator: '等于', orderIndex: STATEMENT_HEADERS.indexOf('业务订单号'), mode: 'text' },
    { feature: profile.featureValues[1], fieldIndex: BANK_HEADERS.indexOf('CustomerRef'), operator: '包含于', orderIndex: STATEMENT_HEADERS.indexOf('BankRef(BUY)'), mode: 'text' }] });
  assert.deepEqual(compileRules(defaultProfile()), []);
});

const compileOne = (condition, featureValues = [FEATURE]) => compileRules(normalizeConfig(withRule({ ...RULE, conditions: [{ ...CONDITION, ...condition }] }, featureValues)).general)[0].conditions[0];

test('比法：两边同是日期、金额、币种列的「等于」才按日历日、数值、币种比，其余都按文字', () => {
  const kinds = {
    date: [['BillDate', 'ValueDate', '最近修改时间'], ['账单日期', '交割日期', '交易时间', '创建时间', 'Valuedate(SELL)', 'Valuedate(BUY)']],
    amount: [['Credit Amount', 'Debit Amount', 'Extra Fee', 'Recon Amount', 'buyAmount', 'sellAmount'], ['卖出金额', '买入金额']],
    currency: [['Currency', 'buyCurrency', 'sellCurrency'], ['卖出币种', '买入币种', '核对币种']]
  };
  const counts = { date: 0, amount: 0, currency: 0, text: 0 };
  for (const field of BANK_HEADERS) for (const orderField of STATEMENT_HEADERS) {
    const expected = Object.keys(kinds).find((kind) => kinds[kind][0].includes(field) && kinds[kind][1].includes(orderField)) || 'text';
    assert.equal(compileOne({ field, orderField }).mode, expected, `${field} 对 ${orderField}`);
    counts[expected] += 1;
    if (expected === 'text') continue;
    for (const operator of ['包含', '包含于']) assert.equal(compileOne({ field, orderField, operator }).mode, 'text');
    assert.equal(compileOne({ field: '', featureValueId: 'fv-1', orderField }, [{ ...FEATURE, sourceField: field }]).mode, 'text');
  }
  assert.deepEqual(counts, { date: 18, amount: 12, currency: 9, text: 46 * 31 - 39 });
});

test('取值：两边归一后逐字相同才算对上；空、「/」、认不出的都取不到值', () => {
  const number = (value, format = null) => ({ v: Number(value), f: format, t: value });
  const read = (condition, bank, order, featureValues) => {
    const compiled = compileOne(condition, featureValues);
    const cells = (headers, index, value) => headers.map((_header, at) => (at === index ? value : 'x'));
    return [flowValue(cells(BANK_HEADERS, compiled.fieldIndex, bank), compiled), orderValue(cells(STATEMENT_HEADERS, compiled.orderIndex, order), compiled)];
  };
  const date = { field: 'BillDate', orderField: '交割日期' };
  assert.deepEqual(read(date, { v: 46357.5, f: 'yyyy/m/d h:mm', t: '2026-12-01 12:00:00' }, '2026/12/1'), ['2026-12-01', '2026-12-01']);
  assert.deepEqual(read(date, '20261201', '2026-12-01T23:30:00-08:00'), ['2026-12-01', '2026-12-01'], '取所写的年月日，不换时区');
  assert.deepEqual(read(date, '2026-02-29', '01/12/2026'), ['', '']);
  const amount = { field: 'Debit Amount', orderField: '卖出金额' };
  assert.deepEqual(read(amount, number('1234.5', '#,##0.00'), '1,234.50'), ['1234.5', '1234.5']);
  assert.deepEqual(read(amount, number('1.1000000000000001'), number('1.1')), ['1.1', '1.1'], '同第②步的口径：数值单元格取 15 位有效数字');
  assert.deepEqual(read(amount, 'abc', null), ['', '']);
  const currency = { field: 'Currency', orderField: '卖出币种' };
  assert.deepEqual(read(currency, ' cnh ', 'CNY'), ['CNY', 'CNY']);
  // 按文字比的：首尾空白不计，大小写、金额写法不归一。
  assert.deepEqual(read({}, ' po-1 ', number('123.50')), ['po-1', '123.50']);
  assert.deepEqual(read({ ...currency, operator: '包含' }, 'cnh', 'CNY'), ['cnh', 'CNY']);
  for (const condition of [date, amount, currency, {}]) {
    for (const value of [null, '', '  ', '/', ' / ']) assert.deepEqual(read(condition, value, value), ['', ''], JSON.stringify([condition, value]));
  }
  // 特征值只取银行单这一边；取不出符合条件的一段、取出来是「/」的都不算。
  const feature = { field: '', featureValueId: 'fv-1', orderField: '备注' };
  assert.deepEqual(read(feature, 'pay FX123456 ok', 'pay FX123456 ok'), ['FX123456', 'pay FX123456 ok']);
  assert.deepEqual(read(feature, 'pay 123456 ok', '/'), ['', '']);
  assert.equal(read(feature, 'REF-/', 'x', [{ ...FEATURE, separator: 'partial', partialStart: 5 }])[0], '');
});
