'use strict';

// 平盘订单销账处理的配置：校验、规范化与按换汇渠道解析（纯函数，🔴 资金口径）。
// 存放结构（主库 settings，键 position_recon_writeoff_config_v1）：
//   { general: Profile, channels: { [换汇渠道]: Profile } }      渠道没有专属配置时用 general（界面显示为“通用”）
//   Profile = {
//     backfill: { 平盘交易单: { writeoffType, linkIdField }, 渠道账单: { writeoffType, linkIdField } },
//     precise: { featureValueMatchEnabled, featureValues: [...], featureValueMatchRule: { targetField, operator, featureValueId } | null,
//                customRules: [{ conditions: [{ field, operator, otherField }] }] },
//     fuzzy: { dateTolerance: null | 非负整数 }
//   }
// 特征值：从本行 sourceField 取特征值（取法同网银账单「字段筛选特征值」，另有“取部分值”），对方行 targetField 等于 / 包含它。
// 自定义规则：本行 field 等于 / 包含 对方行 otherField；一组内全部满足才算，多组任一组满足即可。
// 两类规则都还要求两行币种金额可轧平（在 pairing.js 判定）。渲染端保存前调用同一校验（经 IPC）。
const { extractFeatureValue, normalizeFeatureFilterRule } = require('../file-service/feature-filter');
const {
  ORDER_TYPES, PAIRABLE_ORDER_TYPES, WRITEOFF_TYPE_OPTIONS, LINK_ID_FIELDS, RULE_OPERATORS, MATCH_FIELDS
} = require('./definitions');

const PARTIAL_SEPARATOR = 'partial';
const PARTIAL_START_MAX = 200;
const MAX_FEATURE_VALUES = 50;
const MAX_RULE_GROUPS = 20;
const MAX_CONDITIONS = 10;
const MAX_TOLERANCE_DAYS = 3660;
const NAME_MAX = 30;

class ConfigError extends Error {
  constructor(message) { super(message); this.code = 'POSITION_RECON_CONFIG_INVALID'; }
}
function fail(message) { throw new ConfigError(message); }
function isPlainObject(value) { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
function text(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') fail('配置格式不正确');
  return value.trim();
}

function defaultProfile() {
  return {
    backfill: {
      [ORDER_TYPES.TRADE]: { writeoffType: WRITEOFF_TYPE_OPTIONS[ORDER_TYPES.TRADE][0], linkIdField: LINK_ID_FIELDS[0] },
      [ORDER_TYPES.CHANNEL_BILL]: { writeoffType: WRITEOFF_TYPE_OPTIONS[ORDER_TYPES.CHANNEL_BILL][0], linkIdField: LINK_ID_FIELDS[0] }
    },
    precise: { featureValueMatchEnabled: false, featureValues: [], featureValueMatchRule: null, customRules: [] },
    fuzzy: { dateTolerance: null }
  };
}
function defaultConfig() { return { general: defaultProfile(), channels: {} }; }

function normalizeBackfill(raw, label) {
  const source = isPlainObject(raw) ? raw : {};
  const result = {};
  for (const orderType of PAIRABLE_ORDER_TYPES) {
    const item = isPlainObject(source[orderType]) ? source[orderType] : {};
    const writeoffType = text(item.writeoffType) || WRITEOFF_TYPE_OPTIONS[orderType][0];
    const linkIdField = text(item.linkIdField) || LINK_ID_FIELDS[0];
    if (!WRITEOFF_TYPE_OPTIONS[orderType].includes(writeoffType)) fail(`${label}「${orderType}」的销账类型无效：${writeoffType}`);
    if (!LINK_ID_FIELDS.includes(linkIdField)) fail(`${label}「${orderType}」的关联ID 取值无效：${linkIdField}`);
    result[orderType] = { writeoffType, linkIdField };
  }
  return result;
}

// fields：可以选作取值字段的列。默认是销账这边的；平盘对账数据匹配给的是银行对账单 46 列。
function normalizeFeatureValue(raw, label, fields = MATCH_FIELDS) {
  if (!isPlainObject(raw)) fail(`${label}特征值设置格式不正确`);
  const id = text(raw.id);
  const name = text(raw.name);
  if (!id) fail(`${label}特征值缺少编号`);
  if (!name) fail(`${label}请输入特征值名`);
  if (Array.from(name).length > NAME_MAX) fail(`${label}特征值名「${name}」超过 ${NAME_MAX} 个字`);
  const prefix = `${label}特征值「${name}」：`;
  const sourceField = text(raw.sourceField);
  const separator = text(raw.separator);
  const sample = text(raw.sample);
  if (!sourceField) fail(`${prefix}请选择取值字段`);
  if (!fields.includes(sourceField)) fail(`${prefix}取值字段不存在：${sourceField}`);
  if (separator === PARTIAL_SEPARATOR) {
    const start = raw.partialStart;
    if (typeof start !== 'number' || !Number.isInteger(start) || start < 1 || start > PARTIAL_START_MAX) {
      fail(`${prefix}起始位须为 1–${PARTIAL_START_MAX} 的整数`);
    }
    if (sample && Array.from(sample).length < start) fail(`${prefix}输入特征值「${sample}」不足 ${start} 位，取不到特征值`);
    return { id, name, sourceField, separator, partialStart: start, length: null, letterPrefixCount: null, digitsOnly: false, sample };
  }
  try {
    const rule = normalizeFeatureFilterRule({ ...raw, sourceField, separator, sample }, { headers: fields, name });
    return { id, name, ...rule, partialStart: null };
  } catch (error) {
    // 共享校验的文案已带「特征值「名」：」前缀，这里只补上配置所属的渠道。
    return fail(`${label}${(error && error.message) || `特征值「${name}」设置无效`}`);
  }
}

function normalizePrecise(raw, label) {
  const source = isPlainObject(raw) ? raw : {};
  const list = source.featureValues === undefined || source.featureValues === null ? [] : source.featureValues;
  if (!Array.isArray(list)) fail(`${label}特征值列表格式不正确`);
  if (list.length > MAX_FEATURE_VALUES) fail(`${label}特征值最多 ${MAX_FEATURE_VALUES} 个`);
  const featureValues = list.map((item) => normalizeFeatureValue(item, label));
  const ids = new Set(); const names = new Set();
  for (const item of featureValues) {
    if (ids.has(item.id)) fail(`${label}特征值编号重复：${item.id}`);
    if (names.has(item.name)) fail(`${label}特征值名重复：${item.name}`);
    ids.add(item.id); names.add(item.name);
  }
  const enabled = source.featureValueMatchEnabled === true;
  let rule = null;
  if (source.featureValueMatchRule !== undefined && source.featureValueMatchRule !== null) {
    if (!isPlainObject(source.featureValueMatchRule)) fail(`${label}特征值匹配规则格式不正确`);
    const targetField = text(source.featureValueMatchRule.targetField);
    const operator = text(source.featureValueMatchRule.operator);
    const featureValueId = text(source.featureValueMatchRule.featureValueId);
    if (targetField || operator || featureValueId) {
      if (!targetField || !operator || !featureValueId) fail(`${label}特征值匹配规则不完整`);
      if (!MATCH_FIELDS.includes(targetField)) fail(`${label}特征值匹配规则的对方行字段不存在：${targetField}`);
      if (!RULE_OPERATORS.includes(operator)) fail(`${label}特征值匹配规则的比较方式无效：${operator}`);
      if (!ids.has(featureValueId)) fail(`${label}特征值匹配规则选用的特征值不存在`);
      rule = { targetField, operator, featureValueId };
    }
  }
  if (enabled && !rule) fail(`${label}已勾选「根据特征值匹配」，请先设置匹配规则`);
  const groupsRaw = source.customRules === undefined || source.customRules === null ? [] : source.customRules;
  if (!Array.isArray(groupsRaw)) fail(`${label}自定义匹配规则格式不正确`);
  if (groupsRaw.length > MAX_RULE_GROUPS) fail(`${label}自定义匹配规则最多 ${MAX_RULE_GROUPS} 组`);
  const customRules = groupsRaw.map((group, groupIndex) => {
    const conditions = isPlainObject(group) && Array.isArray(group.conditions) ? group.conditions : null;
    if (!conditions || !conditions.length) fail(`${label}自定义匹配规则第 ${groupIndex + 1} 组没有条件`);
    if (conditions.length > MAX_CONDITIONS) fail(`${label}自定义匹配规则第 ${groupIndex + 1} 组最多 ${MAX_CONDITIONS} 条条件`);
    return { conditions: conditions.map((condition, index) => {
      const where = `${label}自定义匹配规则第 ${groupIndex + 1} 组第 ${index + 1} 条：`;
      if (!isPlainObject(condition)) fail(`${where}格式不正确`);
      const field = text(condition.field); const operator = text(condition.operator); const otherField = text(condition.otherField);
      if (!field || !operator || !otherField) fail(`${where}请选择本行字段、比较方式与对方行字段`);
      if (!MATCH_FIELDS.includes(field)) fail(`${where}本行字段不存在：${field}`);
      if (!MATCH_FIELDS.includes(otherField)) fail(`${where}对方行字段不存在：${otherField}`);
      if (!RULE_OPERATORS.includes(operator)) fail(`${where}比较方式无效：${operator}`);
      return { field, operator, otherField };
    }) };
  });
  return { featureValueMatchEnabled: enabled, featureValues, featureValueMatchRule: rule, customRules };
}

function normalizeFuzzy(raw, label) {
  const value = isPlainObject(raw) ? raw.dateTolerance : null;
  if (value === undefined || value === null || value === '') return { dateTolerance: null };
  const number = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 0 || number > MAX_TOLERANCE_DAYS) {
    fail(`${label}日期差额边界须为 0–${MAX_TOLERANCE_DAYS} 的整数天数，或留空表示不限`);
  }
  return { dateTolerance: number };
}

function normalizeProfile(raw, label = '') {
  const source = isPlainObject(raw) ? raw : {};
  return { backfill: normalizeBackfill(source.backfill, label), precise: normalizePrecise(source.precise, label),
    fuzzy: normalizeFuzzy(source.fuzzy, label) };
}

// 校验并规范整份配置；不合格抛 ConfigError（中文原因）。
function normalizeConfig(raw) {
  if (raw === undefined || raw === null) return defaultConfig();
  if (!isPlainObject(raw)) fail('配置格式不正确');
  const channelsRaw = raw.channels === undefined || raw.channels === null ? {} : raw.channels;
  if (!isPlainObject(channelsRaw)) fail('按渠道配置的格式不正确');
  const channels = {};
  for (const [name, profile] of Object.entries(channelsRaw)) {
    const channel = String(name).trim();
    if (!channel) fail('按渠道配置缺少换汇渠道名');
    // 普通对象上给 __proto__ 赋值不会留下这一项，这个渠道的配置会悄悄丢掉。
    if (channel === '__proto__') fail('换汇渠道名称不能是「__proto__」');
    if (Object.hasOwn(channels, channel)) fail(`换汇渠道「${channel}」的配置重复`);
    channels[channel] = normalizeProfile(profile, `换汇渠道「${channel}」：`);
  }
  return { general: normalizeProfile(raw.general, '通用配置：'), channels };
}

// 读回已保存的配置。保存时写下的总是 normalizeConfig 的输出（完整结构）；读回来再规范化一遍须一字不差——
// 哪一层缺了、类型不对（内容损坏、被改写）都不能当成“没设置过”去补默认值：日期边界、关联ID 取值、按渠道的规则会悄悄变掉。
// rawText 为 null / undefined 表示从未保存。⚠️ 以后给配置加字段时，须同时迁移已保存的内容，否则旧配置会在这里被判为不完整。
function parseStoredConfig(rawText) {
  if (rawText === null || rawText === undefined) return defaultConfig();
  let raw;
  try { raw = JSON.parse(rawText); } catch (_error) { return fail('已保存的配置内容无法读取，请重新保存一次配置'); }
  let normalized = null;
  try { normalized = normalizeConfig(isPlainObject(raw) ? raw : undefined); } catch (_error) { /* 下面统一报不完整 */ }
  // 与存下来的文本逐字比较（不是与解析结果比）：重复的键、0.0 这样的写法解析时就被吃掉了。
  if (!isPlainObject(raw) || !normalized || JSON.stringify(normalized) !== rawText) fail('已保存的配置内容不完整，请重新保存一次配置');
  return normalized;
}

function extractFeature(value, featureValue) {
  const source = String(value ?? '').trim();
  if (!source) return '';
  if (featureValue.separator === PARTIAL_SEPARATOR) return Array.from(source).slice(featureValue.partialStart - 1).join('').trim();
  return String(extractFeatureValue(source, featureValue) ?? '').trim();
}

// 两个已去首尾空格的文本按比较方式比对；任一为空不成立（fail-closed）。区分大小写。
function compareText(left, operator, right) {
  if (left === '' || right === '') return false;
  if (operator === '等于') return left === right;
  if (operator === '包含') return left.includes(right);
  return false;
}

// 把一个渠道的配置编译成配对时直接使用的形式（字段名换成下标）。config 须是 normalizeConfig 的输出。
// 自定义规则的条件按字段定比较口径：两边都是币种字段、或两边都是金额字段的「等于」，与轧平同一口径（币种不分大小写，
// 金额按规范十进制，98 与 98.00 相等，spec I13）；其余字段、「包含」按文本比。
const CURRENCY_FIELDS = Object.freeze(['卖出币种', '买入币种', '核对币种']);
const AMOUNT_FIELDS = Object.freeze(['卖出金额', '买入金额']);
function conditionMode(condition) {
  if (condition.operator !== '等于') return 'text';
  if (CURRENCY_FIELDS.includes(condition.field) && CURRENCY_FIELDS.includes(condition.otherField)) return 'currency';
  if (AMOUNT_FIELDS.includes(condition.field) && AMOUNT_FIELDS.includes(condition.otherField)) return 'amount';
  return 'text';
}

function compileProfile(config, channel) {
  const profile = Object.hasOwn(config.channels, channel) ? config.channels[channel] : config.general;
  const indexOf = (field) => MATCH_FIELDS.indexOf(field);
  let feature = null;
  if (profile.precise.featureValueMatchEnabled) {
    const rule = profile.precise.featureValueMatchRule;
    const featureValue = profile.precise.featureValues.find((item) => item.id === rule.featureValueId);
    feature = { featureValue, sourceIndex: indexOf(featureValue.sourceField), targetIndex: indexOf(rule.targetField), operator: rule.operator };
  }
  return {
    usesChannelProfile: Object.hasOwn(config.channels, channel),
    backfill: profile.backfill,
    feature,
    customGroups: profile.precise.customRules.map((group) => group.conditions
      .map((condition) => ({ fieldIndex: indexOf(condition.field), operator: condition.operator, otherIndex: indexOf(condition.otherField),
        mode: conditionMode(condition) }))),
    dateTolerance: profile.fuzzy.dateTolerance
  };
}

module.exports = {
  ConfigError, PARTIAL_SEPARATOR, PARTIAL_START_MAX, MAX_TOLERANCE_DAYS,
  defaultProfile, defaultConfig, normalizeFeatureValue, normalizeProfile, normalizeConfig, compileProfile, extractFeature, compareText, parseStoredConfig };
