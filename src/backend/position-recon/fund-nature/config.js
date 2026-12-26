'use strict';

// 平盘资金性质校验的配置：校验、规范化与自定义规则的比对（纯函数，🔴 资金口径，spec §4.8）。
// 存放结构（主库 settings，键 position_fund_config_v1）：
//   { skipCheck: { enabled, types: [FundType, …] }, customRules: [{ conditions: [{ field, operator, value }], conclusion: 'fx' | 'no-fx' }] }
// 渲染端保存前调用同一校验（经 IPC）。
const { RULE_OPERATORS } = require('../definitions');
const { ConfigError, compareText } = require('../match-rules');
const { textOf, amountOf } = require('../cells');
const { BANK_HEADERS, AMOUNT_HEADERS } = require('./definitions');
const { typeKey, classifyType, isTransfer } = require('./fund-types');
const { comparableAmount } = require('./values');

const CONCLUSION = Object.freeze({ FX: 'fx', NO_FX: 'no-fx' });
const CONCLUSION_LABELS = Object.freeze({ [CONCLUSION.FX]: '换汇', [CONCLUSION.NO_FX]: '不换汇' });
const MAX_RULE_GROUPS = 20;
const MAX_CONDITIONS = 10;
const MAX_TYPES = 200;
const VALUE_MAX = 200;
const CURRENCY_FIELDS = Object.freeze(BANK_HEADERS.filter((header) => /currency$/i.test(header)));

function fail(message) { throw new ConfigError(message); }
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
function text(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') fail('配置格式不正确');
  return value.trim();
}
const listOf = (value, label) => { if (value === undefined || value === null) return []; if (!Array.isArray(value)) fail(`${label}格式不正确`); return value; };
const defaultConfig = () => ({ skipCheck: { enabled: false, types: [] }, customRules: [] });

function normalizeSkipCheck(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const types = new Map();
  for (const item of listOf(source.types, '不校验的 FundType ')) {
    const value = text(item);
    if (!value) fail('不校验的 FundType 不能为空');
    if (isTransfer(classifyType(value).family)) fail(`调拨类始终校验，不能设为不校验：${value}`);
    if (!types.has(typeKey(value))) types.set(typeKey(value), value);
  }
  if (types.size > MAX_TYPES) fail(`不校验的 FundType 最多 ${MAX_TYPES} 个`);
  const enabled = source.enabled === true;
  if (enabled && !types.size) fail('已勾选「不开启换汇资金性质校验」，请选择 FundType');
  return { enabled, types: [...types.values()] };
}
function normalizeRules(raw) {
  const groups = listOf(raw, '自定义命中规则');
  if (groups.length > MAX_RULE_GROUPS) fail(`自定义命中规则最多 ${MAX_RULE_GROUPS} 组`);
  return groups.map((group, groupIndex) => {
    const label = `自定义命中规则第 ${groupIndex + 1} 组`;
    const conditions = isPlainObject(group) && Array.isArray(group.conditions) ? group.conditions : [];
    if (!conditions.length) fail(`${label}没有条件`);
    if (conditions.length > MAX_CONDITIONS) fail(`${label}最多 ${MAX_CONDITIONS} 条条件`);
    const conclusion = text(group.conclusion);
    if (!Object.hasOwn(CONCLUSION_LABELS, conclusion)) fail(`${label}请选择结论：换汇或不换汇`);
    return { conditions: conditions.map((condition, index) => {
      const where = `${label}第 ${index + 1} 条：`;
      if (!isPlainObject(condition)) fail(`${where}格式不正确`);
      const field = text(condition.field); const operator = text(condition.operator); const value = text(condition.value);
      if (!field || !operator || !value) fail(`${where}请选择对账单字段、比较方式并填写内容`);
      if (!BANK_HEADERS.includes(field)) fail(`${where}对账单字段不存在：${field}`);
      if (!RULE_OPERATORS.includes(operator)) fail(`${where}比较方式无效：${operator}`);
      if (Array.from(value).length > VALUE_MAX) fail(`${where}内容超过 ${VALUE_MAX} 个字`);
      return { field, operator, value };
    }), conclusion };
  });
}
// 校验并规范整份配置；不合格抛 ConfigError（中文原因）。
function normalizeConfig(raw) {
  if (raw === undefined || raw === null) return defaultConfig();
  if (!isPlainObject(raw)) fail('配置格式不正确');
  return { skipCheck: normalizeSkipCheck(raw.skipCheck), customRules: normalizeRules(raw.customRules) };
}
// 读回已保存的配置：再规范化一遍须与存下来的文本一字不差（同销账配置，见 match-rules.js parseStoredConfig）。
function parseStoredConfig(rawText) {
  if (rawText === null || rawText === undefined) return defaultConfig();
  let raw;
  try { raw = JSON.parse(rawText); } catch (_error) { return fail('已保存的配置内容无法读取，请重新保存一次配置'); }
  let normalized = null;
  try { normalized = normalizeConfig(isPlainObject(raw) ? raw : undefined); } catch (_error) { /* 下面统一报不完整 */ }
  if (!isPlainObject(raw) || !normalized || JSON.stringify(normalized) !== rawText) fail('已保存的配置内容不完整，请重新保存一次配置');
  return normalized;
}

// 编译成判定时直接使用的形式。金额列填的是数时按数值比，币种列不分大小写，其余按文字比（区分大小写）；填的值按字面，CNH 不含 CNY。
function compileConfig(config) {
  const skip = new Set(config.skipCheck.enabled ? config.skipCheck.types.map(typeKey) : []);
  const rules = config.customRules.map((group) => ({ conclusion: group.conclusion, conditions: group.conditions.map(({ field, operator, value }) => {
    const index = BANK_HEADERS.indexOf(field);
    const amount = operator === '等于' && AMOUNT_HEADERS.includes(field) ? amountOf(value) : null;
    if (amount !== null) return (cells) => comparableAmount(cells[index]) === amount;
    if (CURRENCY_FIELDS.includes(field)) { const code = value.toUpperCase(); return (cells) => compareText(textOf(cells[index]).toUpperCase(), operator, code); }
    return (cells) => compareText(textOf(cells[index]), operator, value);
  }) }));
  return Object.freeze({ skip, hasRules: rules.length > 0,
    // 命中的规则：{ conclusion: 'fx' | 'no-fx' | 'conflict', groups: [第几组] }；一组都没命中为 null。
    match(cells) {
      const groups = [];
      rules.forEach((rule, index) => { if (rule.conditions.every((test) => test(cells))) groups.push(index); });
      if (!groups.length) return null;
      const conclusions = new Set(groups.map((index) => rules[index].conclusion));
      return { conclusion: conclusions.size > 1 ? 'conflict' : rules[groups[0]].conclusion, groups: groups.map((index) => index + 1) };
    } });
}

module.exports = { CONCLUSION, CONCLUSION_LABELS, MAX_RULE_GROUPS, MAX_CONDITIONS, VALUE_MAX, RULE_OPERATORS, defaultConfig, normalizeConfig, parseStoredConfig, compileConfig };
