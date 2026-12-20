'use strict';

// v3.2.33：表格文件数据处理的流程配置——规整与保存前校验（纯函数，不碰文件与数据库）。
//   运行时的取值匹配与这里的重叠判定用同一个 matchKey：去首尾空格后按原文比较，区分大小写。

const CHAINS = Object.freeze({ MERGE: 'merge', SPLIT: 'split', MERGE_SPLIT: 'merge-split' });
const CHAIN_LABELS = Object.freeze({ merge: '合并', split: '拆分', 'merge-split': '合并 → 拆分' });
const SPLIT_MODES = Object.freeze({ FIELD: 'field', ROWS: 'rows' });
const OUTPUT_FORMATS = Object.freeze(['xlsx', 'csv']);
const FIELD_TYPES = Object.freeze(['text', 'number']);
const AGGREGATIONS = Object.freeze(['sum', 'count']);
const FILTER_OPERATORS = Object.freeze(['eq', 'ne', 'in', 'empty', 'notEmpty']);
const DETAIL_SHEET_BASE_NAME = 'COMMON';
// 运行中的输出先写在带这个后缀的文件夹里，全部写完并核对一致后去掉后缀。
const PENDING_DIR_SUFFIX = '.处理中';
const LIMITS = Object.freeze({
  nameLength: 60,
  fileNameLength: 120,
  valueLength: 500,
  headers: 2000,
  groups: 30,
  conditionsPerGroup: 5,
  valuesPerList: 2000,
  minRowsPerFile: 100,
  maxRowsPerFile: 100000000,
  fieldFormats: 200,
  pivots: 10,
  pivotRowFields: 5,
  pivotValueFields: 10,
  pivotFilters: 10
});

const WINDOWS_RESERVED_BASENAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const INVALID_FILE_NAME_CHAR = /[<>:"/\\|?*\u0000-\u001f]/;
const INVALID_SHEET_NAME_CHAR = /[/\\*?[\]:]/;

class FlowConfigError extends Error {
  constructor(message, detailLines = []) {
    super(message);
    this.name = 'FlowConfigError';
    this.code = 'TABLE_FILE_FLOW_INVALID';
    this.detailLines = Array.isArray(detailLines) ? detailLines.slice() : [];
  }
}

function matchKey(value) {
  return String(value == null ? '' : value).trim();
}

function nameKey(value) {
  return matchKey(value).normalize('NFC').toLowerCase();
}

function fail(message, detailLines) {
  throw new FlowConfigError(message, detailLines);
}

// 值清单：文本按行拆开，或直接给数组；去首尾空格、去空行、去重，保持填写顺序。
function normalizeValueList(input, label) {
  const raw = Array.isArray(input) ? input : String(input == null ? '' : input).split(/\r?\n/);
  const seen = new Set();
  const values = [];
  for (const item of raw) {
    const value = matchKey(item);
    if (value === '' || seen.has(value)) continue;
    if (value.length > LIMITS.valueLength) fail(`${label}里有超过 ${LIMITS.valueLength} 个字的值，请检查是否粘贴有误`);
    seen.add(value);
    values.push(value);
  }
  if (values.length > LIMITS.valuesPerList) fail(`${label}最多填 ${LIMITS.valuesPerList} 个值，现在有 ${values.length} 个`);
  return values;
}

// 文件名（不带扩展名）：用于输出文件与输出子文件夹，按 Windows 的规则把关。
function normalizeFileBaseName(input, label) {
  const raw = String(input == null ? '' : input);
  if (raw.trim() === '') fail(`${label}不能为空`);
  if (raw !== raw.trim()) fail(`${label}「${raw}」不能以空格开头或结尾`);
  let base = raw.replace(/\.(xlsx|csv)$/i, '');
  if (INVALID_FILE_NAME_CHAR.test(base)) fail(`${label}「${raw}」包含系统不允许的字符（< > : " / \\ | ? *）`);
  if (base === '' || /[.\s]$/.test(base)) fail(`${label}「${raw}」不能以点或空格结尾`);
  if (base === '.' || base === '..' || WINDOWS_RESERVED_BASENAME.test(base)) fail(`${label}「${raw}」是系统保留名称`);
  base = base.normalize('NFC');
  if (base.length > LIMITS.fileNameLength) fail(`${label}最多 ${LIMITS.fileNameLength} 个字`);
  return base;
}

function normalizeHeaders(input) {
  if (!Array.isArray(input)) return [];
  const headers = input.map((header) => matchKey(header));
  while (headers.length > 0 && headers[headers.length - 1] === '') headers.pop();
  return headers;
}

function createFieldResolver(headers) {
  const counts = new Map();
  for (const header of headers) counts.set(header, (counts.get(header) || 0) + 1);
  return function resolveField(input, label) {
    const field = matchKey(input);
    if (field === '') fail(`${label}没有选字段`);
    if (!counts.has(field)) fail(`${label}的字段「${field}」不在样例文件的表头里`);
    if (counts.get(field) > 1) fail(`${label}的字段「${field}」在表头里出现了 ${counts.get(field)} 次，无法确定用哪一列`);
    return field;
  };
}

function intersects(left, right) {
  const set = new Set(left);
  return right.some((value) => set.has(value));
}

// 两组是否可能同时命中同一行：存在共同字段、且在其中至少一个上值清单不相交，才能断定不会。
function groupsOverlap(left, right) {
  const rightByField = new Map(right.conditions.map((condition) => [condition.field, condition.values]));
  for (const condition of left.conditions) {
    const other = rightByField.get(condition.field);
    if (other && !intersects(condition.values, other)) return false;
  }
  return true;
}

function findOverlappingGroups(groups) {
  for (let i = 0; i < groups.length; i += 1) {
    for (let j = i + 1; j < groups.length; j += 1) {
      if (groupsOverlap(groups[i], groups[j])) return [i, j];
    }
  }
  return null;
}

function normalizeGroups(input, resolveField) {
  const list = Array.isArray(input) ? input : [];
  if (list.length === 0) fail('请至少配置一个分组');
  if (list.length > LIMITS.groups) fail(`最多配置 ${LIMITS.groups} 个分组，现在有 ${list.length} 个`);
  const names = new Map();
  const groups = list.map((group, index) => {
    const label = `分组 ${index + 1}`;
    const fileName = normalizeFileBaseName(group && group.fileName, `${label}的输出文件名`);
    const key = nameKey(fileName);
    if (names.has(key)) fail(`${label}与分组 ${names.get(key)} 的输出文件名重复`);
    names.set(key, index + 1);
    const rawConditions = Array.isArray(group && group.conditions) ? group.conditions : [];
    if (rawConditions.length === 0) fail(`${label}至少要有一个字段条件`);
    if (rawConditions.length > LIMITS.conditionsPerGroup) fail(`${label}最多 ${LIMITS.conditionsPerGroup} 个字段条件`);
    const fields = new Set();
    const conditions = rawConditions.map((condition, conditionIndex) => {
      const conditionLabel = `${label}第 ${conditionIndex + 1} 个条件`;
      const field = resolveField(condition && condition.field, conditionLabel);
      if (fields.has(field)) fail(`${label}里字段「${field}」出现了两次，请合并成一个条件`);
      fields.add(field);
      const values = normalizeValueList(condition && condition.values, `${conditionLabel}（${field}）的值清单`);
      if (values.length === 0) fail(`${conditionLabel}（${field}）没有填值`);
      return { field, values };
    });
    return { fileName, conditions };
  });
  const overlap = findOverlappingGroups(groups);
  if (overlap) {
    const [i, j] = overlap;
    fail(
      `分组 ${i + 1}「${groups[i].fileName}」与分组 ${j + 1}「${groups[j].fileName}」可能同时命中同一行，不能保存`,
      ['两个分组必须至少在一个共同的字段上，值清单互不相同。', '例如都按「币种」分，一个填 USD、另一个填 HKD。']
    );
  }
  return groups;
}

function normalizeSplit(input, resolveField) {
  const mode = input && input.mode === SPLIT_MODES.ROWS ? SPLIT_MODES.ROWS : SPLIT_MODES.FIELD;
  if (mode === SPLIT_MODES.ROWS) {
    const rowsPerFile = Number(input && input.rowsPerFile);
    if (!Number.isSafeInteger(rowsPerFile) || rowsPerFile < LIMITS.minRowsPerFile || rowsPerFile > LIMITS.maxRowsPerFile) {
      fail(`每份行数请填 ${LIMITS.minRowsPerFile} 以上的整数`);
    }
    return { mode, rowsPerFile, groups: [] };
  }
  return { mode, rowsPerFile: null, groups: normalizeGroups(input && input.groups, resolveField) };
}

function normalizeOutput(input, resolveField) {
  const format = OUTPUT_FORMATS.includes(input && input.format) ? input.format : 'xlsx';
  const list = Array.isArray(input && input.fieldFormats) ? input.fieldFormats : [];
  const seen = new Set();
  // csv 没有数据格式，界面上这一块是置灰的、改不了：没填完或已对不上表头的行直接丢掉，不拦着保存；填好的照常保留。
  const usable = format !== 'csv' ? list : list.filter((item) => {
    const field = matchKey(item && item.field);
    if (field === '' || !FIELD_TYPES.includes(item && item.type) || seen.has(field)) return false;
    try { resolveField(item.field, ''); } catch (_error) { return false; }
    seen.add(field);
    return true;
  });
  seen.clear();
  if (usable.length > LIMITS.fieldFormats) fail(`字段格式最多配置 ${LIMITS.fieldFormats} 个`);
  const fieldFormats = usable.map((item, index) => {
    const label = `字段格式第 ${index + 1} 行`;
    const field = resolveField(item && item.field, label);
    if (seen.has(field)) fail(`字段格式里「${field}」配置了两次`);
    seen.add(field);
    if (!FIELD_TYPES.includes(item && item.type)) fail(`${label}（${field}）没有选数据格式`);
    return { field, type: item.type };
  });
  return { format, fieldFormats };
}

function normalizeSheetName(input, label) {
  const name = matchKey(input);
  if (name === '') fail(`${label}的 sheet 名称不能为空`);
  if (name.length > 31) fail(`${label}的 sheet 名称「${name}」超过 31 个字`);
  if (INVALID_SHEET_NAME_CHAR.test(name)) fail(`${label}的 sheet 名称「${name}」不能包含 / \\ * ? [ ] :`);
  if (/^'|'$/.test(name)) fail(`${label}的 sheet 名称「${name}」不能以单引号开头或结尾`);
  if (/^history$/i.test(name)) fail(`${label}的 sheet 名称不能叫「${name}」（Excel 的保留名称），请换一个`);
  if (new RegExp(`^${DETAIL_SHEET_BASE_NAME}(\\(\\d+\\))?$`, 'i').test(name)) {
    fail(`${label}的 sheet 名称「${name}」与明细 sheet 重名，请换一个`);
  }
  return name;
}

function normalizePivots(input, resolveField) {
  const list = Array.isArray(input) ? input : [];
  if (list.length > LIMITS.pivots) fail(`数透表最多配置 ${LIMITS.pivots} 个`);
  const names = new Set();
  return list.map((pivot, index) => {
    const label = `数透表 ${index + 1}`;
    const sheetName = normalizeSheetName(pivot && pivot.sheetName, label);
    if (names.has(nameKey(sheetName))) fail(`${label}的 sheet 名称「${sheetName}」与前面的数透表重复`);
    names.add(nameKey(sheetName));

    const rawRows = Array.isArray(pivot && pivot.rowFields) ? pivot.rowFields : [];
    if (rawRows.length === 0) fail(`${label}至少要选一个行字段`);
    if (rawRows.length > LIMITS.pivotRowFields) fail(`${label}的行字段最多 ${LIMITS.pivotRowFields} 个`);
    const rowFields = rawRows.map((field, fieldIndex) => resolveField(field, `${label}第 ${fieldIndex + 1} 个行字段`));
    if (new Set(rowFields).size !== rowFields.length) fail(`${label}的行字段有重复`);

    const columnField = matchKey(pivot && pivot.columnField) === '' ? '' : resolveField(pivot.columnField, `${label}的列字段`);
    if (columnField && rowFields.includes(columnField)) fail(`${label}的列字段「${columnField}」已经是行字段`);

    const rawValues = Array.isArray(pivot && pivot.valueFields) ? pivot.valueFields : [];
    if (rawValues.length === 0) fail(`${label}至少要选一个值字段`);
    if (rawValues.length > LIMITS.pivotValueFields) fail(`${label}的值字段最多 ${LIMITS.pivotValueFields} 个`);
    const valueKeys = new Set();
    const valueFields = rawValues.map((item, valueIndex) => {
      const valueLabel = `${label}第 ${valueIndex + 1} 个值字段`;
      const field = resolveField(item && item.field, valueLabel);
      if (!AGGREGATIONS.includes(item && item.agg)) fail(`${valueLabel}（${field}）没有选汇总方式`);
      const key = `${item.agg}\u0000${field}`;
      if (valueKeys.has(key)) fail(`${label}里「${field}」的同一种汇总方式配置了两次`);
      valueKeys.add(key);
      return { field, agg: item.agg };
    });

    const rawFilters = Array.isArray(pivot && pivot.filters) ? pivot.filters : [];
    if (rawFilters.length > LIMITS.pivotFilters) fail(`${label}的筛选条件最多 ${LIMITS.pivotFilters} 个`);
    const filters = rawFilters.map((filter, filterIndex) => {
      const filterLabel = `${label}第 ${filterIndex + 1} 个筛选条件`;
      const field = resolveField(filter && filter.field, filterLabel);
      const op = filter && filter.op;
      if (!FILTER_OPERATORS.includes(op)) fail(`${filterLabel}（${field}）没有选比较方式`);
      if (op === 'empty' || op === 'notEmpty') return { field, op, values: [] };
      const values = normalizeValueList(filter.values, `${filterLabel}（${field}）的值`);
      if (values.length === 0) fail(`${filterLabel}（${field}）没有填值`);
      if (op !== 'in' && values.length > 1) fail(`${filterLabel}（${field}）只能填一个值；要填多个请用「属于清单」`);
      return { field, op, values };
    });

    return { sheetName, rowFields, columnField, valueFields, filters, totalRow: !(pivot && pivot.totalRow === false) };
  });
}

/**
 * 规整并校验一个流程。existingNames：其他流程的名称（不含正在修改的这一个）。
 * 通过返回 { name, chain, config }，不通过抛 FlowConfigError。
 */
function normalizeFlow(input, { existingNames = [] } = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const rawName = String(source.name == null ? '' : source.name);
  if (rawName.trim() === '') fail('请填写流程名称');
  const name = normalizeFileBaseName(rawName.trim(), '流程名称');
  if (name.length > LIMITS.nameLength) fail(`流程名称最多 ${LIMITS.nameLength} 个字`);
  if (existingNames.some((other) => nameKey(other) === nameKey(name))) fail(`已经有名为「${name}」的流程，请换一个名称`);

  const chain = Object.values(CHAINS).includes(source.chain) ? source.chain : null;
  if (!chain) fail('请选择处理链路');

  const config = source.config && typeof source.config === 'object' ? source.config : {};
  const expectedHeaders = normalizeHeaders(config.expectedHeaders);
  if (expectedHeaders.length === 0) fail('请先读取样例文件，确定这个流程的表头');
  if (expectedHeaders.length > LIMITS.headers) fail(`样例文件的表头有 ${expectedHeaders.length} 列，超过上限 ${LIMITS.headers}`);
  const resolveField = createFieldResolver(expectedHeaders);

  const split = chain === CHAINS.MERGE ? null : normalizeSplit(config.split, resolveField);
  const alsoOutputMerged = chain === CHAINS.MERGE_SPLIT && config.alsoOutputMerged === true;
  if (alsoOutputMerged && split.mode === SPLIT_MODES.FIELD) {
    const clash = split.groups.findIndex((group) => nameKey(group.fileName) === nameKey(name));
    if (clash >= 0) fail(`分组 ${clash + 1} 的输出文件名与合并文件（${name}）同名，请换一个`);
  }
  const output = normalizeOutput(config.output, resolveField);
  const pivots = normalizePivots(config.pivots, resolveField);

  return {
    name,
    chain,
    config: {
      chain,
      expectedHeaders,
      sampleFileName: matchKey(config.sampleFileName).slice(0, 260),
      alsoOutputMerged,
      split,
      output,
      pivots
    }
  };
}

// 实际表头与预期表头是否完全一致（列名、列序、大小写）。
function headersMatch(expectedHeaders, actualHeaders) {
  const expected = normalizeHeaders(expectedHeaders);
  const actual = normalizeHeaders(actualHeaders);
  return expected.length === actual.length && expected.every((header, index) => header === actual[index]);
}

function describeHeaderDifference(expectedHeaders, actualHeaders) {
  const expected = normalizeHeaders(expectedHeaders);
  const actual = normalizeHeaders(actualHeaders);
  const lines = [];
  if (expected.length !== actual.length) lines.push(`列数不同：流程要求 ${expected.length} 列，文件有 ${actual.length} 列`);
  const length = Math.max(expected.length, actual.length);
  for (let index = 0; index < length && lines.length < 6; index += 1) {
    if (expected[index] === actual[index]) continue;
    lines.push(`第 ${index + 1} 列：流程要求「${expected[index] === undefined ? '（无）' : expected[index]}」，文件是「${actual[index] === undefined ? '（无）' : actual[index]}」`);
  }
  return lines;
}

module.exports = {
  AGGREGATIONS,
  CHAINS,
  CHAIN_LABELS,
  DETAIL_SHEET_BASE_NAME,
  PENDING_DIR_SUFFIX,
  FIELD_TYPES,
  FILTER_OPERATORS,
  FlowConfigError,
  LIMITS,
  OUTPUT_FORMATS,
  SPLIT_MODES,
  describeHeaderDifference,
  findOverlappingGroups,
  groupsOverlap,
  headersMatch,
  matchKey,
  nameKey,
  normalizeFileBaseName,
  normalizeFlow,
  normalizeHeaders,
  normalizeValueList
};
