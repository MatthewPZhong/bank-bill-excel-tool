'use strict';

// 线下调拨单制作：一份账单 → 调拨单行。读账单、过滤、逐列取值都在这里，不落库、不写文件。
//   problems：任何一条都让整批不生成（spec §5）；notices：照常生成，由界面汇总提示。
//   两者里的单元格原值只给界面看，写日志的一方只取数量与位置。

const { normalizeCell, isUnverifiedLongNumber, isWorksheetWritableText } = require('../file-service/common');
const { extractFeatureValue } = require('../file-service/feature-filter');
const { parseLogicValueFeatureFilterRef, resolveLogicValue } = require('../file-service/logic-value');
const { resolveCurrencyValue } = require('../file-service/normalizers');
const { readRowsWithMetadata } = require('../file-service/readers');
const { collectRowFilterRuleFields, compileRowFilterRules, matchesRowFilterRules } = require('../file-service/row-filter-rules');
const { EXCEL_CELL_TEXT_MAX_UTF16_UNITS } = require('../xlsx/excel-text');
const { FIELDS, FIELD_BY_KEY, KIND, MODE } = require('./definitions');
const { compactAccount, validateTemplateSettings } = require('./mappings');
const { listUnreadSheets } = require('./source-preview');
const { AMOUNT_PROBLEM, dateCellText, dateOrderOf, expandExponent, parseAmount, parseDateText } = require('./values');

const MAX_PROBLEM_DETAILS = 50;
const NOTICE_SAMPLE_LIMIT = 5;

// 文本型账单（网页表格等）的数值由读取库从显示文本推断（00123 读成 123），一律换回单元格原文；拿不到原文的标成读不出。
// 数值单元格按 000000 这类补零格式显示时取显示文本，账号不丢前导零。
function resolveSourceCell(value, mark, rowMark, textInferredValues) {
  const hasMark = Boolean(mark && typeof mark === 'object');
  if (hasMark && mark.excelError !== undefined) return { value: '', unreadable: `Excel 错误值 ${mark.excelError}` };
  if (textInferredValues) {
    if (rowMark && rowMark.unknownValue !== undefined) return { value, unreadable: '读不出单元格原文' };
    if (hasMark && typeof mark.sourceText === 'string') return { value: mark.sourceText };
    if (hasMark && mark.unknownValue !== undefined && !mark.excelTextConstant) return { value, unreadable: '读不出单元格原文' };
    if (typeof value === 'number' || typeof value === 'boolean' || value instanceof Date) return { value, unreadable: '读不出单元格原文' };
    return { value };
  }
  if (hasMark && mark.unknownFormula !== undefined && normalizeCell(value) === '') return { value: '', blankFormula: true };
  if (typeof value === 'number' && hasMark && typeof mark.numberFormatText === 'string') {
    const shown = mark.numberFormatText.trim();
    if (/^0\d+$/.test(shown) && Number(shown) === value) return { value: shown };
  }
  return { value };
}

function createNotices() {
  const groups = new Map();
  return {
    add(kind, label, rowNumber, sample = '') {
      const key = `${kind}\u0000${label}`;
      if (!groups.has(key)) groups.set(key, { kind, label, count: 0, rowNumbers: [], samples: [] });
      const group = groups.get(key);
      group.count += 1;
      if (group.rowNumbers.length < NOTICE_SAMPLE_LIMIT) group.rowNumbers.push(rowNumber);
      if (sample && group.samples.length < NOTICE_SAMPLE_LIMIT && !group.samples.includes(sample)) group.samples.push(sample);
    },
    list: () => [...groups.values()]
  };
}

const AMOUNT_PROBLEM_TEXT = Object.freeze({
  [AMOUNT_PROBLEM.INVALID]: '不是有效金额',
  [AMOUNT_PROBLEM.PRECISION]: '超出 Excel 能精确保存的 15 位有效数字'
});

function buildAllocationRows({ filePath, template, currencyMappings = [], readGuard }) {
  const { settings, activeFeatureFilters } = validateTemplateSettings(template);
  const source = readRowsWithMetadata(filePath, template.headers, {
    readGuard,
    onlyTargetSheet: true,
    exactIsoDates: true,
    exactSourceText: true,
    includeCellMarks: true,
    includeTextSourceMarks: true
  });
  const { rows: rawRows, rowNumbers, cellMarks, columnOffset = 0, excelDateSystem = '1900', textInferredValues = false } = source;
  const headerRow = rawRows[0].map(normalizeCell);
  const columnByName = new Map();
  const repeatedColumns = new Set();
  headerRow.forEach((name, index) => {
    if (!name) return;
    if (columnByName.has(name)) repeatedColumns.add(name);
    else columnByName.set(name, index);
  });

  const problems = [];
  let problemCount = 0;
  const addProblem = (rowNumber, label, reason) => {
    problemCount += 1;
    if (problems.length < MAX_PROBLEM_DETAILS) problems.push({ rowNumber, label, reason });
  };
  const notices = createNotices();

  const features = new Map(Object.values(activeFeatureFilters).map((rule) => [rule.id, rule]));
  const activeMappings = settings.mappings.filter((mapping) => mapping.mode !== MODE.NONE);
  const usedColumnsOf = (mapping) => {
    if (mapping.mode === MODE.FEATURE) return [features.get(mapping.sources[0]).sourceField];
    if (mapping.mode === MODE.FIXED || mapping.mode === MODE.OPTION) return [];
    return mapping.sources.map((item) => {
      const ref = parseLogicValueFeatureFilterRef(item);
      return ref === null ? item : features.get(ref).sourceField;
    });
  };
  const mappedColumns = new Set(activeMappings.flatMap(usedColumnsOf));
  const filterColumns = settings.rowFilter.enabled ? collectRowFilterRuleFields(settings.rowFilter.rules) : [];
  const compiledFilter = settings.rowFilter.enabled ? compileRowFilterRules(settings.rowFilter.rules, columnByName) : null;
  const usedRepeatedColumns = [...repeatedColumns].filter((name) => mappedColumns.has(name) || filterColumns.includes(name));

  // 同一列里有的日期只能按与设置相反的先后读，其余两种都读得通的仍按设置读：设置很可能反了，日期会差几个月。
  const assumedDates = createNotices();
  const reversedDateLabels = new Set();
  const trackDateOrder = (field, text, rowNumber) => {
    const order = dateOrderOf(text);
    if (order === 'either') assumedDates.add('date-order', field.label, rowNumber, text);
    else if (order && order !== (settings.dateFormat === 'MDY' ? 'MDY' : 'DMY')) reversedDateLabels.add(field.label);
  };

  const officeAccountByBill = new Map(template.accountMappings.map((item) => [compactAccount(item.billAccount), item.officeAccount]));
  const knownCurrencies = new Set(currencyMappings.map((item) => normalizeCell(item.englishCode).toUpperCase()).filter(Boolean));

  const buildRow = (row, rowNumber, cellStates) => {
    // 同一个读不出的单元格被几列用到时，逐列报出来，用户知道影响了哪几列。
    const takeCell = (name, label) => {
      const index = columnByName.get(name);
      const state = cellStates[index] || {};
      if (state.unreadable) {
        addProblem(rowNumber, label, `账单列「${name}」${state.unreadable}`);
        return '';
      }
      const value = row[index] ?? '';
      if (isUnverifiedLongNumber(value)) {
        addProblem(rowNumber, label, `账单列「${name}」是超长数字，文件里没有可核对的原值，请让该列以文本格式导出`);
        return '';
      }
      if (state.blankFormula) notices.add('blank-formula', name, rowNumber);
      return value;
    };
    const takeFeature = (id, label) => {
      const rule = features.get(id);
      return extractFeatureValue(cellText(takeCell(rule.sourceField, label)), rule);
    };
    const partsOf = (mapping, label) => {
      switch (mapping.mode) {
        case MODE.COLUMN:
          return [takeCell(mapping.sources[0], label)];
        case MODE.CONCAT:
          return mapping.sources.map((name) => takeCell(name, label));
        case MODE.LOGIC:
          return [resolveLogicValue(mapping.sources, (item) => {
            const ref = parseLogicValueFeatureFilterRef(item);
            return ref === null ? takeCell(item, label) : takeFeature(ref, label);
          })];
        case MODE.FEATURE: {
          const value = takeFeature(mapping.sources[0], label);
          if (!value) notices.add('feature-missing', label, rowNumber);
          return [value];
        }
        default:
          return [mapping.value];
      }
    };
    return FIELDS.map((field, index) => {
      const mapping = settings.mappings[index];
      if (mapping.mode === MODE.NONE) return '';
      const problemsBefore = problemCount;
      const parts = partsOf(mapping, field.label).filter((part) => normalizeCell(part) !== '');
      if (problemCount > problemsBefore) return '';
      const value = resolveFieldValue(field, mapping, parts, rowNumber);
      if (value === '' && field.required && problemCount === problemsBefore) notices.add('blank', field.label, rowNumber);
      if (value.length > EXCEL_CELL_TEXT_MAX_UTF16_UNITS || !isWorksheetWritableText(value)) {
        addProblem(rowNumber, field.label, '文字过长或含有 Excel 存不了的字符');
      }
      return value;
    });
  };

  function resolveFieldValue(field, mapping, parts, rowNumber) {
    if (field.kind === KIND.AMOUNT) return resolveAmount(field, parts, rowNumber);
    if (field.kind === KIND.DATE) {
      const text = parts.map((part) => dateCellText(part, { textInferredValues })).join(' ');
      if (!text) return '';
      const date = parseDateText(text, { dateFormat: settings.dateFormat, excelDateSystem });
      if (!date) addProblem(rowNumber, field.label, `认不出日期：${text === 'NaN' ? '单元格里的日期无效' : text}`);
      else trackDateOrder(field, text, rowNumber);
      return date;
    }
    const text = parts.map(cellText).join('');
    if (!text) return '';
    if (field.kind === KIND.CURRENCY) {
      const resolved = resolveCurrencyValue(text, currencyMappings, { allowFuzzy: false, knownCodeCase: true });
      const currency = normalizeCell(resolved.value);
      if (resolved.issue || !knownCurrencies.has(currency)) notices.add('currency-unknown', field.label, rowNumber, currency);
      return currency;
    }
    if (field.kind === KIND.ACCOUNT) {
      if (text.includes('\uFFFD')) {
        addProblem(rowNumber, field.label, '账号里有无法识别的字符');
        return '';
      }
      // 固定值就是要写出去的账号，不再查映射。
      if (mapping.mode === MODE.FIXED || !officeAccountByBill.size) return text;
      const officeAccount = officeAccountByBill.get(compactAccount(text));
      if (officeAccount !== undefined) return officeAccount;
      notices.add('account-unmapped', field.label, rowNumber, text);
    }
    return text;
  }

  // 拼接两列金额（借方、贷方各一列）时只能有一列不为 0，不把两个数字连在一起当成一个金额。
  function resolveAmount(field, parts, rowNumber) {
    const amounts = [];
    for (const part of parts) {
      if (/^[-–—]+$/.test(normalizeCell(part))) continue;
      const parsed = parseAmount(part);
      if (!parsed.ok) {
        addProblem(rowNumber, field.label, `${AMOUNT_PROBLEM_TEXT[parsed.problem]}：${normalizeCell(part)}`);
        return '';
      }
      if (parsed.value !== '') amounts.push(parsed.value);
    }
    const effective = amounts.filter((amount) => amount !== '0');
    if (effective.length > 1) {
      addProblem(rowNumber, field.label, `拼接的列里有 ${effective.length} 个金额：${effective.join('、')}`);
      return '';
    }
    const amount = effective[0] || (amounts.length ? '0' : '');
    if (amount === '0') notices.add('zero', field.label, rowNumber);
    else if (amount.startsWith('-')) notices.add('negative', field.label, rowNumber);
    return amount;
  }

  const rows = [];
  let sourceRowCount = 0;
  for (let index = 1; index < rawRows.length; index += 1) {
    const rowNumber = rowNumbers[index];
    const marks = cellMarks instanceof Map ? cellMarks.get(rowNumber) : null;
    const rowMark = marks ? marks.get(-1) : null;
    const cellStates = [];
    const row = rawRows[index].map((value, column) => {
      const cell = resolveSourceCell(value, marks ? marks.get(columnOffset + column) : null, rowMark, textInferredValues);
      cellStates[column] = cell;
      return cell.value;
    });
    sourceRowCount += 1;
    if (compiledFilter) {
      // 过滤条件用到的单元格读不出时，不能判断这一行该留还是该去掉。
      const unreadable = filterColumns.filter((name) => cellStates[columnByName.get(name)]?.unreadable);
      if (unreadable.length) {
        unreadable.forEach((name) => addProblem(rowNumber, '过滤账单', `账单列「${name}」${cellStates[columnByName.get(name)].unreadable}`));
        continue;
      }
      if (!matchesRowFilterRules(row, compiledFilter)) continue;
    }
    rows.push({ sourceRowNumber: rowNumber, values: buildRow(row, rowNumber, cellStates) });
  }

  const summaryBreak = source.summaryBreak;
  return {
    rows: problemCount ? [] : rows,
    sourceRowCount,
    keptRowCount: rows.length,
    problems,
    problemCount,
    notices: [...notices.list(), ...assumedDates.list().filter((notice) => reversedDateLabels.has(notice.label))],
    unmappedRequiredFields: settings.mappings.filter((mapping) => mapping.mode === MODE.NONE)
      .map((mapping) => FIELD_BY_KEY.get(mapping.field)).filter((field) => field.required).map((field) => field.label),
    repeatedColumns: usedRepeatedColumns,
    unreadSheets: listUnreadSheets(filePath, source.sheetNames),
    // 汇总行（总收入笔数等）之后、或表格声明范围之外还有内容：读取库没有读这些行。
    unreadRowCount: (summaryBreak ? summaryBreak.trailingRowNumbers.length : 0) + (source.beyondRangeRowNumbers || []).length
  };
}

// 数值按不带指数的写法转成文字（账号、流水号存成数值时）。
function cellText(value) {
  return typeof value === 'number' && Number.isFinite(value) ? expandExponent(String(value)) : normalizeCell(value);
}

module.exports = { buildAllocationRows };
