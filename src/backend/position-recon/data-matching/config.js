'use strict';

// 平盘对账数据匹配的配置：校验、默认值、读回与字段规则的编译（纯函数，🔴 资金口径，spec §4.5、§4.8、§4.9）。
// 存放结构（主库 settings）：
//   { general: Profile, channels: { [换汇渠道]: Profile } }      渠道没有专属配置时用 general
//   Profile = {
//     mainId: { source: 'order' | 'flow', field },              主对账ID 取平盘单还是银行流水的哪一列
//     direction: 'late' | 'early' | 'either', nearDays,         先配哪个方向、先配几天以内的
//     dates: { sell: SideDates, buy: SideDates },
//     featureValues: [...],                                     写法同销账的特征值，取值字段是银行对账单 46 列
//     rules: [{ side: 'sell' | 'buy', enabled, conditions: [{ featureValueId, field, operator, orderField }], lateDays, earlyDays }]
//   }
//   SideDates = { exact: { bill: Line, value: Line }, fuzzy: { bill: Line, value: Line } }      bill / value：流水的 BillDate / ValueDate
//   Line = { enabled, orderDate, relation, lateDays, earlyDays }      先后关系用不到的天数为 null，停用的行可以留空（null）
// 条件的 featureValueId 与 field 只填一个，另一个为空文本。
// 整段没有给的取默认值；给了的须合格。天数清空了（null、空文本）不当成没给：不能悄悄变回默认的天数。渲染端保存前调用同一校验（经 IPC）。
const { ConfigError, MAX_TOLERANCE_DAYS, normalizeFeatureValue, extractFeature } = require('../match-rules');
const { textOf, dayOf } = require('../cells');
const { currencyKey, comparableAmount } = require('../fund-nature/values');
const { dayText } = require('./dates');
const {
  STATEMENT_HEADERS, BANK_HEADERS, SIDES, SIDE_LABELS, ORDER_DATES, FLOW_DATES, RELATIONS, DIRECTIONS, RULE_OPERATORS, HIT, HIT_LABELS, DATA_TYPES
} = require('./definitions');

const MAX_FEATURE_VALUES = 50;
const MAX_RULE_GROUPS = 20;
const MAX_CONDITIONS = 10;
const DEFAULT_NEAR_DAYS = 7;
const DEFAULT_LIMIT_DAYS = 14;
const LEVELS = Object.freeze([HIT.EXACT, HIT.FUZZY]);
const MAIN_ID_SOURCES = Object.freeze({ order: { label: DATA_TYPES.ORDER, headers: STATEMENT_HEADERS }, flow: { label: DATA_TYPES.FLOW, headers: BANK_HEADERS } });

const defaultLine = (enabled, orderDate, relation, days = null) => ({ enabled, orderDate, relation, lateDays: days, earlyDays: days });
const defaultSideDates = () => ({
  exact: { bill: defaultLine(true, 'settle', 'same'), value: defaultLine(false, 'bill', 'same') },
  fuzzy: { bill: defaultLine(true, 'settle', 'either', DEFAULT_LIMIT_DAYS), value: defaultLine(true, 'bill', 'either', DEFAULT_LIMIT_DAYS) }
});
function defaultProfile() {
  return { mainId: { source: 'order', field: '业务订单号' }, direction: 'late', nearDays: DEFAULT_NEAR_DAYS,
    dates: { sell: defaultSideDates(), buy: defaultSideDates() }, featureValues: [], rules: [] };
}
function defaultConfig() { return { general: defaultProfile(), channels: {} }; }

// 以下各函数的 where 是报错的开头：通用还是哪个渠道、哪一边、哪一行。
function fail(message) { throw new ConfigError(message); }
const missing = (value) => value === undefined || value === null;
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
function objectOf(value, where) {
  if (missing(value)) return {};
  return isPlainObject(value) ? value : fail(`${where}格式不正确`);
}
function listOf(value, where) {
  if (missing(value)) return [];
  return Array.isArray(value) ? value : fail(`${where}格式不正确`);
}
function text(value, where) {
  if (missing(value)) return '';
  return typeof value === 'string' ? value.trim() : fail(`${where}格式不正确`);
}
function switchOf(value, fallback, where) {
  if (missing(value)) return fallback;
  return typeof value === 'boolean' ? value : fail(`${where}是否启用的取值无效`);
}
// 几选一。没有给的取 fallback；fallback 为 null 表示必选。
function choiceOf(value, options, fallback, where, name) {
  const key = missing(value) ? fallback : text(value, where);
  if (!key) fail(`${where}请选择${name}`);
  return Object.hasOwn(options, key) ? key : fail(`${where}${name}无效：${key}`);
}
const blank = (value) => missing(value) || (typeof value === 'string' && value.trim() === '');
function daysOf(value, where, name) {
  if (blank(value)) fail(`${where}请填写${name}`);
  const number = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 0 || number > MAX_TOLERANCE_DAYS) fail(`${where}${name}须为 0–${MAX_TOLERANCE_DAYS} 的整数`);
  return number;
}

function normalizeMainId(raw, label) {
  if (missing(raw)) return defaultProfile().mainId;
  const where = `${label}主对账ID 的取值字段：`;
  if (!isPlainObject(raw)) fail(`${where}格式不正确`);
  const source = choiceOf(raw.source, MAIN_ID_SOURCES, null, where, '取哪种数据');
  const field = text(raw.field, where);
  if (!field) fail(`${where}请选择取哪一列`);
  if (!MAIN_ID_SOURCES[source].headers.includes(field)) fail(`${where}${MAIN_ID_SOURCES[source].label}没有「${field}」这一列`);
  return { source, field };
}

function normalizeLine(raw, fallback, where) {
  if (missing(raw)) return fallback;
  if (!isPlainObject(raw)) fail(`${where}格式不正确`);
  const enabled = switchOf(raw.enabled, fallback.enabled, where);
  const orderDate = choiceOf(raw.orderDate, ORDER_DATES, fallback.orderDate, where, '平盘单日期');
  const relation = choiceOf(raw.relation, RELATIONS, fallback.relation, where, '先后关系');
  const limit = (used, value, name) => (!used || (!enabled && blank(value)) ? null : daysOf(value, where, name));
  return { enabled, orderDate, relation, lateDays: limit(relation === 'late' || relation === 'either', raw.lateDays, '晚最多差几天'),
    earlyDays: limit(relation === 'early' || relation === 'either', raw.earlyDays, '早最多差几天') };
}
function normalizeDates(raw, label) {
  const source = objectOf(raw, `${label}日期设置`);
  const dates = {};
  for (const side of SIDES) {
    const where = `${label}${SIDE_LABELS[side]}`;
    const given = objectOf(source[side], `${where}的日期设置`);
    dates[side] = defaultSideDates();
    for (const level of LEVELS) {
      const levelLabel = `${where}的${HIT_LABELS[level]}`;
      const lines = objectOf(given[level], levelLabel);
      for (const [key, name] of Object.entries(FLOW_DATES)) dates[side][level][key] = normalizeLine(lines[key], dates[side][level][key], `${levelLabel}「${name}」：`);
    }
    // 精准的可以都停用（没有按日期算的精准命中），模糊的可以都停用（只配精准的）；全都停用就没有日期可以比（spec I13）。
    if (!LEVELS.some((level) => Object.values(dates[side][level]).some((line) => line.enabled))) fail(`${where}的精准命中、模糊命中不能全都停用，请至少启用一行日期`);
  }
  return dates;
}

function normalizeFeatureValues(raw, label) {
  const list = listOf(raw, `${label}特征值列表`);
  if (list.length > MAX_FEATURE_VALUES) fail(`${label}特征值最多 ${MAX_FEATURE_VALUES} 个`);
  const featureValues = list.map((item) => normalizeFeatureValue(item, label, BANK_HEADERS));
  const ids = new Set(); const names = new Set();
  for (const item of featureValues) {
    if (ids.has(item.id)) fail(`${label}特征值编号重复：${item.id}`);
    if (names.has(item.name)) fail(`${label}特征值名重复：${item.name}`);
    ids.add(item.id); names.add(item.name);
  }
  return featureValues;
}

function normalizeCondition(raw, featureIds, where) {
  if (!isPlainObject(raw)) fail(`${where}格式不正确`);
  const featureValueId = text(raw.featureValueId, where); const field = text(raw.field, where);
  const operator = text(raw.operator, where); const orderField = text(raw.orderField, where);
  if (featureValueId && field) fail(`${where}银行单字段与特征值只能选一个`);
  if (!featureValueId && !field) fail(`${where}请选择银行单字段或特征值`);
  if (!operator || !orderField) fail(`${where}请选择比较方式与平盘单字段`);
  if (featureValueId && !featureIds.has(featureValueId)) fail(`${where}选用的特征值不存在`);
  if (field && !BANK_HEADERS.includes(field)) fail(`${where}银行单字段不存在：${field}`);
  if (!RULE_OPERATORS.includes(operator)) fail(`${where}比较方式无效：${operator}`);
  if (!STATEMENT_HEADERS.includes(orderField)) fail(`${where}平盘单字段不存在：${orderField}`);
  return { featureValueId, field, operator, orderField };
}
function normalizeRules(raw, featureIds, label) {
  const groups = listOf(raw, `${label}字段规则`);
  if (groups.length > MAX_RULE_GROUPS) fail(`${label}字段规则最多 ${MAX_RULE_GROUPS} 组`);
  return groups.map((group, groupIndex) => {
    const position = `${label}字段规则第 ${groupIndex + 1} 组`;
    if (!isPlainObject(group)) fail(`${position}格式不正确`);
    const side = choiceOf(group.side, SIDE_LABELS, null, `${position}：`, '管卖出流水还是买入流水');
    const named = `${position}（${SIDE_LABELS[side]}）`;
    const enabled = switchOf(group.enabled, true, `${named}：`);
    const conditions = listOf(group.conditions, `${named}的条件`);
    if (!conditions.length) fail(`${named}没有条件`);
    if (conditions.length > MAX_CONDITIONS) fail(`${named}最多 ${MAX_CONDITIONS} 条条件`);
    const limit = (value, name) => (value === undefined ? DEFAULT_LIMIT_DAYS : daysOf(value, `${named}：`, name));
    return { side, enabled, conditions: conditions.map((condition, index) => normalizeCondition(condition, featureIds, `${named}第 ${index + 1} 条：`)),
      lateDays: limit(group.lateDays, '晚最多差几天'), earlyDays: limit(group.earlyDays, '早最多差几天') };
  });
}

function normalizeProfile(raw, label = '') {
  const source = objectOf(raw, label);
  const featureValues = normalizeFeatureValues(source.featureValues, label);
  return {
    mainId: normalizeMainId(source.mainId, label),
    direction: choiceOf(source.direction, DIRECTIONS, 'late', label, '先配哪个方向'),
    nearDays: source.nearDays === undefined ? DEFAULT_NEAR_DAYS : daysOf(source.nearDays, label, '先配几天以内的'),
    dates: normalizeDates(source.dates, label),
    featureValues,
    rules: normalizeRules(source.rules, new Set(featureValues.map((item) => item.id)), label)
  };
}

// 校验并规范整份配置；不合格抛 ConfigError（中文原因）。
function normalizeConfig(raw) {
  if (missing(raw)) return defaultConfig();
  if (!isPlainObject(raw)) fail('配置格式不正确');
  const channels = {};
  for (const [name, profile] of Object.entries(objectOf(raw.channels, '按渠道配置的'))) {
    const channel = name.trim();
    if (!channel) fail('按渠道配置缺少换汇渠道名');
    // 普通对象上给 __proto__ 赋值不会留下这一项，这个渠道的配置会悄悄丢掉。
    if (channel === '__proto__') fail('换汇渠道名称不能是「__proto__」');
    if (Object.hasOwn(channels, channel)) fail(`换汇渠道「${channel}」的配置重复`);
    channels[channel] = normalizeProfile(profile, `换汇渠道「${channel}」：`);
  }
  return { general: normalizeProfile(raw.general, '通用配置：'), channels };
}
// 读回已保存的配置：再规范化一遍须与存下来的文本一字不差（同销账配置，见 match-rules.js parseStoredConfig）。
// ⚠️ 以后给配置加字段时，须同时迁移已保存的内容，否则旧配置会在这里被判为不完整。
function parseStoredConfig(rawText) {
  if (missing(rawText)) return defaultConfig();
  let raw;
  try { raw = JSON.parse(rawText); } catch (_error) { return fail('已保存的配置内容无法读取，请重新保存一次配置'); }
  let normalized = null;
  try { normalized = normalizeConfig(isPlainObject(raw) ? raw : undefined); } catch (_error) { /* 下面统一报不完整 */ }
  if (!isPlainObject(raw) || !normalized || JSON.stringify(normalized) !== rawText) fail('已保存的配置内容不完整，请重新保存一次配置');
  return normalized;
}

// 某个换汇渠道生效的配置：{ profile, usesChannelProfile }。config 须是 normalizeConfig 的输出。
function profileFor(config, channel) {
  const usesChannelProfile = Object.hasOwn(config.channels, channel);
  return { profile: usesChannelProfile ? config.channels[channel] : config.general, usesChannelProfile };
}

// —— 字段规则的编译与取值 ——

// 按日历日、数值、币种比的列（spec §4.8）。只有「等于」、两边是同一类列、又没有取特征值时才这样比，其余按文字比。
const TYPED_FIELDS = Object.freeze({
  date: { flow: ['BillDate', 'ValueDate', '最近修改时间'], order: ['账单日期', '交割日期', '交易时间', '创建时间', 'Valuedate(SELL)', 'Valuedate(BUY)'] },
  amount: { flow: ['Credit Amount', 'Debit Amount', 'Extra Fee', 'Recon Amount', 'buyAmount', 'sellAmount'], order: ['卖出金额', '买入金额'] },
  currency: { flow: ['Currency', 'buyCurrency', 'sellCurrency'], order: ['卖出币种', '买入币种', '核对币种'] }
});
function modeOf({ featureValueId, field, operator, orderField }) {
  if (featureValueId || operator !== '等于') return 'text';
  return Object.keys(TYPED_FIELDS).find((mode) => TYPED_FIELDS[mode].flow.includes(field) && TYPED_FIELDS[mode].order.includes(orderField)) || 'text';
}
// 启用的规则，按配置里的先后：index 是它在 profile.rules 里的下标（从 0 起，停用的也占位），fieldIndex 是银行对账单 46 列、
// orderIndex 是平盘交易对账单 31 列的下标；feature 不为空时先从 fieldIndex 那一列取出特征值再比。
function compileRules(profile) {
  const features = new Map(profile.featureValues.map((item) => [item.id, item]));
  return profile.rules.flatMap((rule, index) => (!rule.enabled ? [] : [{ index, side: rule.side, lateDays: rule.lateDays, earlyDays: rule.earlyDays,
    conditions: rule.conditions.map((condition) => {
      const feature = condition.featureValueId ? features.get(condition.featureValueId) : null;
      return { feature, fieldIndex: BANK_HEADERS.indexOf(feature ? feature.sourceField : condition.field), operator: condition.operator,
        orderIndex: STATEMENT_HEADERS.indexOf(condition.orderField), mode: modeOf(condition) };
    }) }]));
}

// 一格按这一条的比法归一后的文本，两边相同就算「等于」；空、「/」、认不出的为空文本，不算对上。日期归一成 YYYY-MM-DD。
function comparableText(stored, mode, feature) {
  if (mode === 'date') return dayText(dayOf(stored));
  if (mode === 'amount') return comparableAmount(stored) ?? '';
  const written = feature ? extractFeature(textOf(stored), feature) : textOf(stored);
  if (written === '/') return '';
  return mode === 'currency' ? currencyKey(written) : written;
}
const flowValue = (cells, condition) => comparableText(cells[condition.fieldIndex], condition.mode, condition.feature);
const orderValue = (cells, condition) => comparableText(cells[condition.orderIndex], condition.mode, null);

module.exports = {
  MAX_FEATURE_VALUES, MAX_RULE_GROUPS, MAX_CONDITIONS, DEFAULT_LIMIT_DAYS,
  defaultProfile, defaultConfig, normalizeProfile, normalizeConfig, parseStoredConfig, profileFor, compileRules, flowValue, orderValue
};
