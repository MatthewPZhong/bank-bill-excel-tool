'use strict';

// 线下调拨单制作：模板设置（映射、特征值、过滤规则、日期格式、账户映射、调拨策略表）的规整与校验。
//   保存、导入模板配置、生成前共用同一套；模板【更新】后留下的失效引用也由这里拦下。

const { isDeepStrictEqual } = require('node:util');
const { FileValidationError, normalizeCell } = require('../file-service/common');
const { normalizeFeatureFilterList, resolveUsedFeatureFilters } = require('../file-service/feature-filter');
const { LOGIC_VALUE_MIN_FIELDS, normalizeLogicValueFields, parseLogicValueFeatureFilterRef } = require('../file-service/logic-value');
const { collectRowFilterRuleFields, normalizeRowFilterRules, validateRowFilterRules } = require('../file-service/row-filter-rules');
const {
  DATE_FORMATS, FIELDS, FIELD_BY_KEY, FIXED_VALUE_MAX_LENGTH, KIND, MODE, MODE_LABELS, STRATEGY_SIDES, TEMPLATE_NAME_MAX_LENGTH, defaultMappingOf
} = require('./definitions');
const { parseAmount, parseDateText } = require('./values');

const ROW_FILTER_MISSING_MESSAGE = '已勾选「过滤账单」，请在【规则设置】中至少设置一条过滤规则';

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const fail = (message) => { throw new FileValidationError('FILE_READ', message); };
const compactAccount = (value) => String(value ?? '').replace(/\s+/g, '');
// 编码读坏了的文字（替换字符 �、落单的代理项）：原文已经丢了。
const isBrokenText = (text) => text.includes('\uFFFD') || !text.isWellFormed();
// 空字符（NUL）：Electron 自带的 SQLite 读文字列时遇到它就截断，也不报错，账号读回来会变成另一个（资金红线）。
const hasNul = (text) => text.includes('\u0000');
const assertReadable = (label, text) => { if (isBrokenText(text) || hasNul(text)) fail(`${label}里有无法识别的字符，请重新填写`); };

function normalizeTemplateName(rawName) {
  const name = normalizeCell(rawName);
  if (!name) fail('请输入模板名称');
  if (Array.from(name).length > TEMPLATE_NAME_MAX_LENGTH) fail(`模板名称不能超过 ${TEMPLATE_NAME_MAX_LENGTH} 个字`);
  if (/[\p{Cc}]/u.test(name)) fail('模板名称不能包含换行等控制字符');
  return name;
}

// 表头保留中间空列（合并单元格占位），只裁掉末尾空列。
function normalizeHeaders(rawHeaders) {
  const headers = (Array.isArray(rawHeaders) ? rawHeaders : []).map(normalizeCell);
  while (headers.length && headers[headers.length - 1] === '') headers.pop();
  if (!headers.length) fail('模板文件第一行没有表头，请核对后重新选择');
  if (headers.some(isBrokenText)) fail('表头里有无法识别的字符，文件的编码可能不对，请用 Excel 打开核对后另存为 xlsx 再选择');
  return headers;
}

// 定位表头时首尾空列不参与，比较时同样去掉：只差首尾空列的两份表头导入时分不开。
function headersIdentity(headers) {
  const start = headers.findIndex((header) => header !== '');
  return JSON.stringify(headers.slice(start < 0 ? 0 : start));
}

function normalizeMapping(raw, field) {
  if (!isPlainObject(raw)) return defaultMappingOf(field);
  const mode = normalizeCell(raw.mode);
  const sources = Array.isArray(raw.sources) ? raw.sources : [];
  const base = { field: field.key, mode, sources: [], value: '' };
  if (field.options) {
    const value = normalizeCell(raw.value);
    if (mode !== MODE.OPTION || !field.options.includes(value)) {
      fail(`「${field.label}」只能选择${field.options.map((option) => `「${option}」`).join('或')}`);
    }
    return { ...base, value };
  }
  switch (mode) {
    case MODE.NONE:
      return base;
    case MODE.COLUMN:
    case MODE.FEATURE:
      return { ...base, sources: [normalizeCell(sources[0])] };
    case MODE.CONCAT:
      return { ...base, sources: sources.map(normalizeCell).filter(Boolean) };
    case MODE.LOGIC: {
      const trimmed = sources.map((source) => normalizeCell(source)).filter(Boolean);
      if (new Set(trimmed).size !== trimmed.length) fail(`「${field.label}」的逻辑取值候补字段不能重复`);
      return { ...base, sources: normalizeLogicValueFields(trimmed) };
    }
    case MODE.FIXED:
      return { ...base, value: normalizeCell(raw.value) };
    case MODE.STRATEGY:
      return field.kind === KIND.ACCOUNT ? base : fail(`「${field.label}」不能选择「${MODE_LABELS.strategy}」`);
    default:
      return fail(`「${field.label}」的取值方式无效`);
  }
}

// 补齐为 20 行并按列序排列；不认识的字段、重复的字段直接拒绝（模板配置来自更新的版本等）。
function normalizeMappings(rawMappings) {
  const byField = new Map();
  (Array.isArray(rawMappings) ? rawMappings : []).forEach((raw) => {
    const key = isPlainObject(raw) ? normalizeCell(raw.field) : '';
    if (!FIELD_BY_KEY.has(key)) fail(`不认识的模板字段：${key || '（空）'}`);
    if (byField.has(key)) fail(`模板字段重复：${FIELD_BY_KEY.get(key).label}`);
    byField.set(key, raw);
  });
  return FIELDS.map((field) => normalizeMapping(byField.get(field.key), field));
}

function validateFixedValue(field, value, { dateFormat, currencyCodes }) {
  const label = `「${field.label}」的固定值`;
  if (!value) fail(`${label}为空，请输入或改选其他取值方式`);
  assertReadable(label, value);
  if (value.length > FIXED_VALUE_MAX_LENGTH) fail(`${label}不能超过 ${FIXED_VALUE_MAX_LENGTH} 个字`);
  if (field.kind === KIND.DATE && !parseDateText(value, { dateFormat })) fail(`${label}不是有效日期：${value}`);
  if (field.kind === KIND.AMOUNT && !parseAmount(value, { currencyCodes }).ok) fail(`${label}不是有效金额：${value}`);
}

// 按模板表头核对每一行映射；返回生效的特征值 { id: 规则 }。
function validateMappings(mappings, { headers, featureFilters, dateFormat, currencyCodes }) {
  const headerSet = new Set(headers.filter(Boolean));
  const featureRefs = [];
  const assertColumn = (field, source) => {
    if (!source) fail(`「${field.label}」没有选择账单的列`);
    if (!headerSet.has(source)) fail(`「${field.label}」映射的列「${source}」不在模板表头里，请重新选择`);
  };
  mappings.forEach((mapping) => {
    const field = FIELD_BY_KEY.get(mapping.field);
    if (mapping.mode === MODE.COLUMN) assertColumn(field, mapping.sources[0]);
    else if (mapping.mode === MODE.CONCAT) {
      if (!mapping.sources.length) fail(`「${field.label}」选择了「${MODE_LABELS.concat}」，请至少选择 1 个字段`);
      if (new Set(mapping.sources).size !== mapping.sources.length) fail(`「${field.label}」的拼接字段不能重复`);
      mapping.sources.forEach((source) => assertColumn(field, source));
    } else if (mapping.mode === MODE.LOGIC) {
      if (mapping.sources.length < LOGIC_VALUE_MIN_FIELDS) {
        fail(`「${field.label}」选择了「${MODE_LABELS.logic}」，请点击【设置】选择至少 ${LOGIC_VALUE_MIN_FIELDS} 个候补字段`);
      }
      mapping.sources.forEach((source) => {
        const ref = parseLogicValueFeatureFilterRef(source);
        if (ref === null) assertColumn(field, source);
        else featureRefs.push({ templateField: `「${field.label}」`, ref });
      });
    } else if (mapping.mode === MODE.FEATURE) {
      featureRefs.push({ templateField: `「${field.label}」`, ref: mapping.sources[0] });
    } else if (mapping.mode === MODE.FIXED) validateFixedValue(field, mapping.value, { dateFormat, currencyCodes });
  });
  return resolveUsedFeatureFilters(featureFilters, featureRefs, { headers });
}

function collectFeatureIds(mappings) {
  const ids = new Set();
  mappings.forEach((mapping) => {
    if (mapping.mode === MODE.FEATURE && mapping.sources[0]) ids.add(mapping.sources[0]);
    if (mapping.mode === MODE.LOGIC) {
      mapping.sources.forEach((source) => {
        const ref = parseLogicValueFeatureFilterRef(source);
        if (ref) ids.add(ref);
      });
    }
  });
  return ids;
}

function normalizeRowFilter(raw) {
  const value = isPlainObject(raw) ? raw : {};
  return { enabled: value.enabled === true, rules: normalizeRowFilterRules(value.rules) };
}

function validateRowFilter(rowFilter, headers) {
  if (!rowFilter.enabled) return;
  validateRowFilterRules(rowFilter.rules, headers, { missingMessage: ROW_FILTER_MISSING_MESSAGE });
}

function normalizeDateFormat(raw) {
  const value = normalizeCell(raw) || 'auto';
  if (!DATE_FORMATS.includes(value)) fail('日期格式无效');
  return value;
}

// 账户映射：两列都必填；账单账户号忽略中间空格后不能重复（账单里的账号查映射时同样忽略空格）。
function normalizeAccountMappings(rawList) {
  const seen = new Map();
  const list = [];
  (Array.isArray(rawList) ? rawList : []).forEach((raw, index) => {
    const billAccount = normalizeCell(raw && raw.billAccount);
    const officeAccount = normalizeCell(raw && raw.officeAccount);
    if (!billAccount && !officeAccount) return;
    const position = `第 ${index + 1} 行`;
    if (!billAccount) fail(`${position}：请填写网银账单账户号`);
    if (!officeAccount) fail(`${position}：请填写中台账户号`);
    assertReadable(`${position}的网银账单账户号`, billAccount);
    assertReadable(`${position}的中台账户号`, officeAccount);
    const key = compactAccount(billAccount);
    if (seen.has(key)) fail(`${position}与第 ${seen.get(key)} 行的网银账单账户号重复（忽略空格）：${billAccount}`);
    seen.set(key, index + 1);
    list.push({ billAccount, officeAccount });
  });
  return list;
}

// 映射里选了「取调拨策略表」的一侧（target）与用来查的另一侧（source）；两侧都没选时为 null。
//   两侧都选、另一侧没有映射时没有已知的账户可查，拒绝。
function strategyLookupOf(mappings) {
  const modeOf = ({ field }) => mappings.find((mapping) => mapping.field === field).mode;
  const targets = STRATEGY_SIDES.filter((side) => modeOf(side) === MODE.STRATEGY);
  if (!targets.length) return null;
  const [target] = targets;
  const source = STRATEGY_SIDES.find((side) => side !== target);
  const label = (side) => `「${FIELD_BY_KEY.get(side.field).label}」`;
  if (targets.length > 1) fail(`${label(target)}和${label(source)}不能都选择「${MODE_LABELS.strategy}」：至少一侧要从账单取值或填固定值，才能查出另一侧`);
  if (modeOf(source) === MODE.NONE) fail(`${label(target)}选择了「${MODE_LABELS.strategy}」，请先给${label(source)}设置映射，要用它去查`);
  return { target, source };
}

// 调拨策略表：付款账户、收款账户两列都必填，两列都相同的行（忽略空格）拒绝。lookup 为模板当前的查法（strategyLookupOf）：
//   给出时，用来查的一列也不能重复——同一个账户对应两个对方账户，分不清该写哪一个。
function normalizeAllocationStrategies(rawList, { lookup = null } = {}) {
  const seenRows = new Map();
  const seenSources = new Map();
  const list = [];
  (Array.isArray(rawList) ? rawList : []).forEach((raw, index) => {
    const row = Object.fromEntries(STRATEGY_SIDES.map(({ accountKey }) => [accountKey, normalizeCell(raw && raw[accountKey])]));
    if (STRATEGY_SIDES.every(({ accountKey }) => !row[accountKey])) return;
    const position = `【调拨策略表】第 ${index + 1} 行`;
    STRATEGY_SIDES.forEach(({ accountKey, name }) => { if (!row[accountKey]) fail(`${position}：请填写${name}`); });
    STRATEGY_SIDES.forEach(({ accountKey, name }) => assertReadable(`${position}的${name}`, row[accountKey]));
    const rowKey = JSON.stringify(STRATEGY_SIDES.map(({ accountKey }) => compactAccount(row[accountKey])));
    if (seenRows.has(rowKey)) fail(`${position}与第 ${seenRows.get(rowKey)} 行完全相同（忽略空格）`);
    seenRows.set(rowKey, index + 1);
    if (lookup) {
      const { source, target } = lookup;
      const sourceKey = compactAccount(row[source.accountKey]);
      if (seenSources.has(sourceKey)) {
        fail(`${position}与第 ${seenSources.get(sourceKey)} 行的${source.name}相同（忽略空格）：${row[source.accountKey]}。`
          + `这个模板按${source.name}查${target.name}，同一个${source.name}只能对应一个${target.name}`);
      }
      seenSources.set(sourceKey, index + 1);
    }
    list.push(row);
  });
  return list;
}

// 整份模板设置的校验：保存映射、生成前都走这里。返回规整后的设置、生效的特征值，以及用到调拨策略表时的查法
//   { target, source, accounts：去掉空格的已知账户 → 对应账户 }。currencyCodes：固定金额里认得的币种代码。
function validateTemplateSettings({ headers, mappings, featureFilters, rowFilter, dateFormat, allocationStrategies }, { currencyCodes } = {}) {
  const settings = {
    mappings: normalizeMappings(mappings),
    rowFilter: normalizeRowFilter(rowFilter),
    dateFormat: normalizeDateFormat(dateFormat)
  };
  const activeFeatureFilters = validateMappings(settings.mappings, { headers, featureFilters, dateFormat: settings.dateFormat, currencyCodes });
  validateRowFilter(settings.rowFilter, headers);
  const lookup = strategyLookupOf(settings.mappings);
  const strategyLookup = lookup && {
    ...lookup,
    accounts: new Map(normalizeAllocationStrategies(allocationStrategies, { lookup })
      .map((row) => [compactAccount(row[lookup.source.accountKey]), row[lookup.target.accountKey]]))
  };
  return { settings, activeFeatureFilters, strategyLookup };
}

// 设置里用到、但不在给定表头里的列：[{ label, missing }]。模板【更新】后用来列出要重新设置的地方。
function collectStaleReferences(template, headers) {
  const headerSet = new Set(headers.filter(Boolean));
  const featureSource = new Map(template.featureFilters.map((item) => [String(item.id), normalizeCell(item.sourceField)]));
  const stale = [];
  const check = (label, columns) => {
    const missing = [...new Set(columns.filter((column) => column && !headerSet.has(column)))];
    if (missing.length) stale.push({ label, missing });
  };
  template.mappings.forEach((mapping) => {
    const columns = mapping.mode === MODE.FEATURE
      ? [featureSource.get(mapping.sources[0])]
      : mapping.sources.map((source) => {
        const ref = parseLogicValueFeatureFilterRef(source);
        return ref === null ? source : featureSource.get(ref);
      });
    check(FIELD_BY_KEY.get(mapping.field).label, columns);
  });
  if (template.rowFilter.enabled) check('过滤账单', collectRowFilterRuleFields(template.rowFilter.rules));
  return stale;
}

// 导出的模板配置里，文字都写成字符串。被别的软件改过、把账号写成了数字的，读进来时已经丢了前导零或末几位，也看不出原来是什么；
//   编码坏过的同样看不出原文；列表里夹着别的内容的，规整时会被丢掉一条。都不能拿来覆盖现有模板。
function assertIntactText(raw) {
  const listOf = (value) => (Array.isArray(value) ? value : [undefined]);
  const accounts = raw.accountMappings.flatMap((item) => [item?.billAccount, item?.officeAccount]);
  const strategies = (raw.allocationStrategies || []).flatMap((item) => [item?.payerAccount, item?.payeeAccount]);
  const sections = [
    ['模板名称', [raw.name]],
    ['表头', listOf(raw.headers)],
    ['映射关系', raw.mappings.flatMap((item) => [item?.field, item?.mode, item?.value, ...listOf(item?.sources)])],
    ['特征值', raw.featureFilters.flatMap((item) => [item?.id, item?.name, item?.sourceField, item?.separator, item?.sample])],
    ['过滤账单', raw.rowFilter.rules.flatMap((group) => listOf(group?.conditions).flatMap((item) => [item?.field, item?.op, item?.value]))],
    ['账户映射', accounts],
    ['调拨策略表', strategies]
  ];
  const again = '请重新【导出模板配置】';
  sections.forEach(([label, values]) => {
    if (values.some((value) => typeof value === 'number')) fail(`「${label}」里有写成数字的内容，可能已经丢了前导零或末几位，${again}`);
    if (values.some((value) => typeof value !== 'string')) fail(`「${label}」的内容不完整，${again}`);
    if (values.some(isBrokenText)) fail(`「${label}」里有无法识别的字符，${again}`);
  });
  // 只核对按文字存库的：表头、特征值与引用存成 JSON，不会被截断，引用特征值的写法本身就带空字符。
  [['映射关系', raw.mappings.map((item) => item.value)], ['账户映射', accounts], ['调拨策略表', strategies]].forEach(([label, values]) => {
    if (values.some(hasNul)) fail(`「${label}」里有无法识别的字符，${again}`);
  });
}

// 模板配置里的一份模板：只核对结构与取值方式，引用的列是否还在表头里、策略表能不能查留到保存映射、生成时核对（导出时可能就有待改的引用）。
//   缺一整项设置时拒绝：补成空的再覆盖，会把现有模板的过滤条件、账户映射清掉。
//   版本 1（v3.2.33）还没有调拨策略表：allocationStrategies 为 null，由调用方决定沿用现有的还是留空。
//   版本 1 却选了「取调拨策略表」的（新版设好后退回旧版导出）拒绝：导进来会按这台电脑上的另一份策略表取账户。
function normalizeImportedTemplate(raw, { version }) {
  if (!isPlainObject(raw)) fail('模板内容不完整');
  const missing = [
    ['表头', Array.isArray(raw.headers) && raw.headers.some((header) => normalizeCell(header) !== '')],
    ['映射关系', Array.isArray(raw.mappings) && FIELDS.every((field) => raw.mappings.some((mapping) => isPlainObject(mapping) && mapping.field === field.key))],
    ['特征值', Array.isArray(raw.featureFilters)],
    ['账户映射', Array.isArray(raw.accountMappings)],
    ['调拨策略表', version < 2 || Array.isArray(raw.allocationStrategies)],
    ['过滤账单', isPlainObject(raw.rowFilter) && Array.isArray(raw.rowFilter.rules)],
    ['日期格式', DATE_FORMATS.includes(raw.dateFormat)]
  ].filter(([, complete]) => !complete).map(([label]) => `「${label}」`);
  if (missing.length) fail(`缺少${missing.join('')}设置或内容不完整，请重新【导出模板配置】`);
  if (version < 2 && raw.allocationStrategies !== undefined) fail('「调拨策略表」与文件的版本对不上，请重新【导出模板配置】');
  assertIntactText(raw);
  const orphan = version < 2 && raw.mappings.find((mapping) => normalizeCell(mapping.mode) === MODE.STRATEGY);
  if (orphan) {
    fail(`「${FIELD_BY_KEY.get(orphan.field)?.label || orphan.field}」选了「${MODE_LABELS.strategy}」，但文件由旧版本导出、没有带上调拨策略表，`
      + '请升级到新版本后重新【导出模板配置】');
  }
  const headers = normalizeHeaders(raw.headers);
  const template = {
    name: normalizeTemplateName(raw.name),
    headers,
    headersKey: headersIdentity(headers),
    featureFilters: normalizeFeatureFilterList(raw.featureFilters),
    rowFilter: normalizeRowFilter(raw.rowFilter),
    dateFormat: normalizeDateFormat(raw.dateFormat),
    mappings: normalizeMappings(raw.mappings),
    accountMappings: normalizeAccountMappings(raw.accountMappings),
    allocationStrategies: version < 2 ? null : normalizeAllocationStrategies(raw.allocationStrategies)
  };
  // 导出的都是规整过的设置，再规整一遍应当原样不变。有变化说明文件被改过，规整时悄悄补空或丢掉了一条：比如少了特征长度，
  //   「12 001234」里要取的账号 001234 会变成 12（release/v3.2.33 审查第 3 轮）。
  const altered = [
    ['模板名称', 'name'], ['表头', 'headers'], ['映射关系', 'mappings'], ['特征值', 'featureFilters'], ['过滤账单', 'rowFilter'], ['账户映射', 'accountMappings'],
    ...(version < 2 ? [] : [['调拨策略表', 'allocationStrategies']])
  ].filter(([, key]) => !isDeepStrictEqual(raw[key], template[key])).map(([label]) => `「${label}」`);
  if (altered.length) fail(`${altered.join('')}的内容不完整或被改过，请重新【导出模板配置】`);
  return template;
}

// 特征值整表保存：仍被已保存映射选用的不能删。
function normalizeFeatureFilters(rawList, { headers, saved = [], mappings = [] }) {
  const next = normalizeFeatureFilterList(rawList, {
    headers, knownIds: new Set(saved.map((item) => String(item.id))), preserved: saved, reservedIds: [...collectFeatureIds(mappings)]
  });
  const kept = new Set(next.map((item) => item.id));
  const used = collectFeatureIds(mappings);
  const removed = saved.find((item) => used.has(String(item.id)) && !kept.has(String(item.id)));
  if (removed) fail(`特征值「${removed.name}」正被已保存的映射使用，请先改选其他特征值并保存映射，再删除`);
  return next;
}

module.exports = {
  collectStaleReferences,
  compactAccount,
  headersIdentity,
  normalizeAccountMappings,
  normalizeAllocationStrategies,
  normalizeFeatureFilters,
  normalizeHeaders,
  normalizeImportedTemplate,
  normalizeTemplateName,
  strategyLookupOf,
  validateTemplateSettings
};
