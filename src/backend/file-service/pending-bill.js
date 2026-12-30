'use strict';

// v3.2.35：个性化映射设置「存在Pending账单」的设置与逐行判定
//   （spec：changes/v3.2.35/feat/statement-pending-bill/spec.md §3.1）。纯函数，不读写文件与数据库；处理计划见 pending-bill-plan.js。
//
// 设置：{ identityFields: [引用…], rules: { pending, clear, reverse } }
//   - 引用是源表头字段名，或特征值（与逻辑取值的特征值候补同一写法，见 logic-value.js）；identityFields 多于一项即需要拼接字段；
//   - rules 每组与「过滤账单」同一结构（row-filter-rules.js）：组内条件全部满足、任一组满足即命中。
// 识别字段（认定同一笔）与 Pending字段（判定规则里所选的字段，判断状态）不能重叠：状态变了识别值就跟着变，会认不出同一笔。
const { FIXED_FIELD_VALUE_PREFIX, FileValidationError, isUnverifiedLongNumber, normalizeCell } = require('./common');
const { extractFeatureValue, normalizeFeatureFilterRule, parseFeatureFilterToken } = require('./feature-filter');
const { buildLogicValueFeatureCandidate, parseLogicValueFeatureFilterRef, parseLogicValueToken } = require('./logic-value');
const {
  collectRowFilterRuleFields,
  compileRowFilterRules,
  matchesRowFilterRules,
  normalizeRowFilterRules,
  validateRowFilterRules
} = require('./row-filter-rules');

const PENDING_BILL_LABEL = '存在Pending账单';
const PENDING_BILL_STATES = Object.freeze({ pending: 'pending', clear: 'clear', reverse: 'reverse' });
const PENDING_BILL_RULE_GROUPS = Object.freeze([
  Object.freeze({ key: 'pending', label: '过渡态' }),
  Object.freeze({ key: 'clear', label: '终态（仅消除）' }),
  Object.freeze({ key: 'reverse', label: '终态（生成反向账单）' })
]);
// 由账户、金额与日期决定的列：不受 Pending字段影响
const FIXED_OUTPUT_FIELDS = new Set([
  'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'BillDate', 'ValueDate', 'Balance', 'Channel'
]);

function fail(message) {
  throw new FileValidationError('PENDING_BILL_CONFIG_INVALID', message);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// 规范化引用：特征值统一写法；去空、去重，保持顺序（拼接顺序即用户所选顺序）
function normalizeIdentityFields(fields) {
  const result = [];
  (Array.isArray(fields) ? fields : [fields]).forEach((value) => {
    if (typeof value !== 'string') return;
    const featureId = parseLogicValueFeatureFilterRef(value);
    const ref = featureId === null ? normalizeCell(value) : (featureId ? buildLogicValueFeatureCandidate(featureId) : '');
    if (ref && !result.includes(ref)) result.push(ref);
  });
  return result;
}

// 接受对象或 JSON 字符串；没有任何设置时返回 null
function normalizePendingBillConfig(raw) {
  let source = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
    try {
      source = JSON.parse(raw);
    } catch (_error) {
      return null;
    }
  }
  if (!isPlainObject(source)) return null;
  const rules = isPlainObject(source.rules) ? source.rules : {};
  const config = {
    identityFields: normalizeIdentityFields(source.identityFields),
    rules: Object.fromEntries(PENDING_BILL_RULE_GROUPS.map(({ key }) => [key, normalizeRowFilterRules(rules[key])]))
  };
  const empty = !config.identityFields.length && PENDING_BILL_RULE_GROUPS.every(({ key }) => !config.rules[key].length);
  return empty ? null : config;
}

// 判定规则用到的字段（含字段运算的比较字段），即 Pending字段
function collectPendingBillRuleRefs(config) {
  const refs = [];
  PENDING_BILL_RULE_GROUPS.forEach(({ key }) => {
    collectRowFilterRuleFields(config && config.rules ? config.rules[key] : []).forEach((ref) => {
      if (!refs.includes(ref)) refs.push(ref);
    });
  });
  return refs;
}

function collectPendingBillRefs(raw) {
  const config = normalizePendingBillConfig(raw);
  if (!config) return [];
  return Array.from(new Set([...config.identityFields, ...collectPendingBillRuleRefs(config)]));
}

// 用到的特征值 id（生成时启用、删除特征值前检查占用）
function collectPendingBillFeatureIds(raw) {
  return collectPendingBillRefs(raw).map(parseLogicValueFeatureFilterRef).filter((id) => id !== null && id !== '');
}

// 直接用到的源表头字段（模板【更新】后检查失效引用；特征值自己的筛选源字段另由特征值检查）
function collectPendingBillSourceFields(raw) {
  return collectPendingBillRefs(raw).filter((ref) => parseLogicValueFeatureFilterRef(ref) === null);
}

function featureFilterLookup(featureFilters) {
  if (featureFilters instanceof Map) return featureFilters;
  const items = Array.isArray(featureFilters) ? featureFilters : Object.values(featureFilters || {});
  return new Map(items.filter(isPlainObject).map((item) => [normalizeCell(item.id), item]));
}

// 引用最终读取的源字段；特征值不存在时返回 ''
function sourceFieldOfRef(ref, featuresById) {
  const featureId = parseLogicValueFeatureFilterRef(ref);
  if (featureId === null) return normalizeCell(ref);
  const feature = featuresById.get(featureId);
  return feature ? normalizeCell(feature.sourceField) : '';
}

function describeRef(ref, featuresById) {
  const featureId = parseLogicValueFeatureFilterRef(ref);
  if (featureId === null) return `「${ref}」`;
  const feature = featuresById.get(featureId);
  return `特征值「${normalizeCell(feature && feature.name) || featureId}」`;
}

// 校验并返回规范化后的设置。headers 为数组时核对字段在模板表头中；featureFilters 为模板的特征值列表。
function validatePendingBillConfig(raw, { headers = null, featureFilters = [], label = PENDING_BILL_LABEL } = {}) {
  const prefix = `「${label}」`;
  const config = normalizePendingBillConfig(raw);
  if (!config) fail(`${prefix}：请先在【设置】中选择识别字段并设置判定规则`);
  const featuresById = featureFilterLookup(featureFilters);
  const headerSet = Array.isArray(headers) ? new Set(headers.map((header) => normalizeCell(header)).filter(Boolean)) : null;
  const assertRef = (ref, place) => {
    const featureId = parseLogicValueFeatureFilterRef(ref);
    if (featureId !== null) {
      const feature = featuresById.get(featureId);
      if (!feature) fail(`${prefix}：${place}选择的特征值不存在，请重新选择`);
      if (headerSet && !headerSet.has(normalizeCell(feature.sourceField))) {
        fail(`映射字段不存在：${normalizeCell(feature.sourceField)}`);
      }
      return;
    }
    if (headerSet && !headerSet.has(ref)) fail(`映射字段不存在：${ref}`);
  };
  if (!config.identityFields.length) fail(`${prefix}：请选择识别字段`);
  config.identityFields.forEach((ref) => assertRef(ref, '识别字段'));
  PENDING_BILL_RULE_GROUPS.forEach(({ key, label: groupLabel }) => {
    if (!config.rules[key].length) return;
    collectRowFilterRuleFields(config.rules[key]).forEach((ref) => assertRef(ref, `判定规则「${groupLabel}」`));
    validateRowFilterRules(config.rules[key], null, { ruleLabel: `${prefix}${groupLabel}` });
  });
  if (!config.rules.pending.length) fail(`${prefix}：请设置「过渡态」的判定规则`);
  if (!config.rules.clear.length && !config.rules.reverse.length) fail(`${prefix}：请至少设置一种终态的判定规则`);
  const ruleRefs = collectPendingBillRuleRefs(config);
  config.identityFields.forEach((identityRef) => {
    const field = sourceFieldOfRef(identityRef, featuresById);
    const overlapped = ruleRefs.find((ruleRef) => sourceFieldOfRef(ruleRef, featuresById) === field);
    if (overlapped !== undefined) {
      fail(`${prefix}：识别字段${describeRef(identityRef, featuresById)}与判定规则里的${describeRef(overlapped, featuresById)}`
        + `用到同一个源字段「${field}」；识别字段用来认定同一笔账单，状态变化时它的值不能变，请改选其他字段`);
    }
  });
  return config;
}

// 映射来源用到 Pending字段的输出列（含经拼接、逻辑取值、特征值间接用到的）。
//   lookups：目标字段 → 映射值或其数组（主映射、拆分映射）；extraSources：[{ targetField, sourceField }]，如费用账单的字段映射特殊处理
function collectPendingBillTargets({ config, lookups = [], extraSources = [], featureFilters = [] }) {
  const featuresById = featureFilterLookup(featureFilters);
  const pendingSources = new Set(collectPendingBillRuleRefs(config).map((ref) => sourceFieldOfRef(ref, featuresById)).filter(Boolean));
  const targets = new Set();
  const usesPending = (value) => {
    if (typeof value !== 'string' || value.startsWith(FIXED_FIELD_VALUE_PREFIX)) return false;
    const featureId = parseFeatureFilterToken(value);
    if (featureId !== null) return pendingSources.has(sourceFieldOfRef(buildLogicValueFeatureCandidate(featureId), featuresById));
    const candidates = parseLogicValueToken(value);
    if (candidates) return candidates.some((candidate) => pendingSources.has(sourceFieldOfRef(candidate, featuresById)));
    return pendingSources.has(normalizeCell(value));
  };
  lookups.forEach((lookup) => Object.entries(lookup || {}).forEach(([targetField, value]) => {
    if ([].concat(value).some(usesPending)) targets.add(targetField);
  }));
  extraSources.forEach(({ targetField, sourceField }) => {
    if (usesPending(sourceField)) targets.add(targetField);
  });
  return Array.from(targets).map((field) => normalizeCell(field)).filter((field) => field && !FIXED_OUTPUT_FIELDS.has(field));
}

// 生成前编译一次。sourceIndexByField：源表头 → 列下标；featureFilters 为本次启用的特征值。字段不在源文件表头中时拒绝生成。
//   返回 { classify(row, featureValues, { originals, isUnreadable }), stateColumns }，stateColumns 为判定规则读取的源列下标；
//   classify 的结果 { state, matched, parts, unverified, stateText }：
//   matched 多于一项即命中多类规则（由处理计划拒绝）；parts 为识别字段各部分的原文；unverified 为识别值无法核对原值；
//   identityMissed 为识别字段里有内容、却一部分都没取到（如不足部分值的起始位）。
//   判定规则与「过滤账单」一样按读到的值比较；识别值取单元格原文 originals（文本型工作簿的 00123 会被读成数字 123），
//   isUnreadable(列下标) 为原文无法核对的列
function compilePendingBillConfig(rawConfig, { sourceIndexByField, featureFilters = [] }) {
  const config = normalizePendingBillConfig(rawConfig);
  const featuresById = featureFilterLookup(featureFilters);
  const featureIds = collectPendingBillFeatureIds(config);
  const width = Array.from(sourceIndexByField.values()).reduce((max, index) => Math.max(max, index + 1), 0);
  // 特征值接在源列之后，过滤规则按同一套下标取值
  const indexByRef = new Map(sourceIndexByField);
  const featureColumns = featureIds.map((id, position) => {
    const feature = featuresById.get(id);
    if (!feature) fail(`「${PENDING_BILL_LABEL}」选择的特征值不存在，请在【设置】中重新选择`);
    const sourceIndex = sourceIndexByField.get(normalizeCell(feature.sourceField));
    if (sourceIndex === undefined) fail(`映射字段不存在：${normalizeCell(feature.sourceField)}`);
    indexByRef.set(buildLogicValueFeatureCandidate(id), width + position);
    return { id, sourceIndex, rule: normalizeFeatureFilterRule(feature, { name: normalizeCell(feature.name) }) };
  });
  const sourceIndexByRef = new Map(featureColumns.map((column) => [buildLogicValueFeatureCandidate(column.id), column.sourceIndex]));
  const indexOfRef = (ref) => {
    const index = indexByRef.get(ref);
    if (index === undefined) fail(`映射字段不存在：${ref}`);
    return index;
  };
  const identity = config.identityFields.map((ref) => ({
    sourceIndex: sourceIndexByRef.has(ref) ? sourceIndexByRef.get(ref) : indexOfRef(ref),
    column: featureColumns.find((column) => buildLogicValueFeatureCandidate(column.id) === ref) || null
  }));
  const groups = PENDING_BILL_RULE_GROUPS
    .filter(({ key }) => config.rules[key].length > 0)
    .map(({ key }) => ({ key, rules: compileRowFilterRules(config.rules[key], indexByRef) }));
  const stateIndexes = collectPendingBillRuleRefs(config).map(indexOfRef);

  function classify(row, featureValues = new Map(), { originals = row, isUnreadable = () => false } = {}) {
    const cells = featureColumns.length ? Array.from({ length: width }, (_item, index) => (row ? row[index] : undefined)) : row;
    featureColumns.forEach((column) => cells.push(featureValues.has(column.id)
      ? featureValues.get(column.id)
      : extractFeatureValue(row[column.sourceIndex], column.rule)));
    const matched = groups.filter((group) => matchesRowFilterRules(cells, group.rules)).map((group) => group.key);
    const parts = identity.map(({ sourceIndex, column }) => (
      normalizeCell(column ? extractFeatureValue(originals[sourceIndex], column.rule) : originals[sourceIndex])
    ));
    const identityMissed = parts.every((part) => part === '') && identity.some(({ sourceIndex }) => normalizeCell(originals[sourceIndex]) !== '');
    return {
      state: matched.length === 1 ? matched[0] : '',
      matched,
      parts,
      ...(identityMissed ? { identityMissed } : {}),
      unverified: identity.some(({ sourceIndex }) => isUnreadable(sourceIndex) || isUnverifiedLongNumber(originals[sourceIndex])),
      stateText: Array.from(new Set(stateIndexes.map((index) => normalizeCell(cells[index])).filter(Boolean))).join(' / ')
    };
  }
  // 判定规则用到的源列；同时用作识别字段的不算：那是交易本身的内容
  const identityColumns = identity.map(({ sourceIndex }) => sourceIndex);
  const stateColumns = collectPendingBillRuleRefs(config)
    .map((ref) => (sourceIndexByRef.has(ref) ? sourceIndexByRef.get(ref) : indexOfRef(ref)))
    .filter((column) => !identityColumns.includes(column));
  return { classify, identityColumns, stateColumns };
}

// 识别值：各部分按顺序序列化，不会把「A|B」与「A」「B」认成相同；各部分都为空时返回 ''
function buildPendingBillIdentityKey(parts) {
  const list = (Array.isArray(parts) ? parts : []).map((part) => normalizeCell(part));
  return list.some((part) => part !== '') ? JSON.stringify(list) : '';
}

function buildPendingBillIdentityLabel(parts) {
  return (Array.isArray(parts) ? parts : []).map((part) => normalizeCell(part)).filter(Boolean).join(' + ');
}

// 用记录里保存的原始明细（源字段 → 原文）按新设置重算识别值；缺字段（含当时原文无法核对而没有存下的）、或值超出可精确读取
//   位数时返回 null
function resolveIdentityPartsFromSource(source, config, featureFilters = []) {
  const featuresById = featureFilterLookup(featureFilters);
  const cells = isPlainObject(source) ? source : {};
  const read = (field) => (Object.prototype.hasOwnProperty.call(cells, field) && !isUnverifiedLongNumber(cells[field]) ? cells[field] : null);
  const parts = (config && config.identityFields || []).map((ref) => {
    const featureId = parseLogicValueFeatureFilterRef(ref);
    if (featureId === null) return read(ref);
    const feature = featuresById.get(featureId);
    const value = feature ? read(normalizeCell(feature.sourceField)) : null;
    return value === null ? null : extractFeatureValue(value, normalizeFeatureFilterRule(feature, { name: normalizeCell(feature.name) }));
  });
  return parts.some((part) => part === null) ? null : parts.map((part) => normalizeCell(part));
}

// 识别值的取法：识别字段及其中特征值的条件（不含名称、输入示例）。两次相同即识别值不会变；没有识别字段、特征值不存在或条件不合法时返回 ''
function describePendingBillIdentityRule(config, featureFilters = []) {
  const featuresById = featureFilterLookup(featureFilters);
  const fields = (config && config.identityFields) || [];
  try {
    const rules = fields.map((ref) => {
      const featureId = parseLogicValueFeatureFilterRef(ref);
      if (featureId === null) return ref;
      const { sample: _sample, ...rule } = normalizeFeatureFilterRule(featuresById.get(featureId));
      return rule;
    });
    return rules.length ? JSON.stringify(rules) : '';
  } catch (error) {
    if (!(error instanceof FileValidationError)) throw error;
    return '';
  }
}

module.exports = {
  PENDING_BILL_LABEL,
  PENDING_BILL_RULE_GROUPS,
  PENDING_BILL_STATES,
  buildPendingBillIdentityKey,
  buildPendingBillIdentityLabel,
  collectPendingBillFeatureIds,
  collectPendingBillSourceFields,
  collectPendingBillTargets,
  compilePendingBillConfig,
  describePendingBillIdentityRule,
  normalizePendingBillConfig,
  resolveIdentityPartsFromSource,
  validatePendingBillConfig
};
