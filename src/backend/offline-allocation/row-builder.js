'use strict';

// 线下调拨单制作：一份账单 → 调拨单行。读账单、过滤、逐列取值都在这里，不落库、不写文件。
//   problems：任何一条都让整批不生成（spec §5）；notices：照常生成，由界面汇总提示。
//   两者里的单元格原值只给界面看，写日志的一方只取数量与位置。

const path = require('node:path');
const XLSX = require('xlsx');

const { FileValidationError, isWorksheetWritableText, normalizeCell } = require('../file-service/common');
const { extractFeatureValue } = require('../file-service/feature-filter');
const { parseLogicValueFeatureFilterRef, resolveLogicValue } = require('../file-service/logic-value');
const { resolveCurrencyValue } = require('../file-service/normalizers');
const { readRowsWithMetadata } = require('../file-service/readers');
const { collectRowFilterRuleFields, compileRowFilterRules, matchesRowFilterRules } = require('../file-service/row-filter-rules');
const { EXCEL_CELL_TEXT_MAX_UTF16_UNITS } = require('../xlsx/excel-text');
const { FIELDS, FIELD_BY_KEY, FIELD_INDEX, KIND, MODE, MODE_LABELS } = require('./definitions');
const { inspectCsvColumns, inspectHeaderLayout, isCommaSeparatedText, textRowKindOf } = require('./header-layout');
const { compactAccount, validateTemplateSettings } = require('./mappings');
const { resolveSourceCell } = require('./source-cell');
const { listUnreadSheets } = require('./source-preview');
const {
  AMOUNT_PROBLEM, currencyCodesOf, dateCellText, dateOrderOf, expandExponent, isAmbiguousEightDigitDate, isTimeOfDay, parseAmount, parseDateText
} = require('./values');

const MAX_PROBLEM_DETAILS = 50;
const NOTICE_SAMPLE_LIMIT = 5;
const HEADER_ROW_SAMPLE_LIMIT = 10;
const MISSING_ACCOUNT_ROW_LIMIT = 20;
const TEXT_ROW_SAMPLE_LENGTH = 40;
const DASHES = /^[-–—]+$/;

// 按「种类 + 列」汇总提示；同一行的同一件事（同一个单元格被几列用到）只算一行。逐行从上到下调用。
function createNotices() {
  const groups = new Map();
  return {
    add(kind, label, rowNumber, sample = '') {
      const key = `${kind}\u0000${label}`;
      if (!groups.has(key)) groups.set(key, { kind, label, count: 0, lastRow: null, rowNumbers: [], samples: [] });
      const group = groups.get(key);
      if (sample && group.samples.length < NOTICE_SAMPLE_LIMIT && !group.samples.includes(sample)) group.samples.push(sample);
      if (group.lastRow === rowNumber) return;
      group.lastRow = rowNumber;
      group.count += 1;
      if (group.rowNumbers.length < NOTICE_SAMPLE_LIMIT) group.rowNumbers.push(rowNumber);
    },
    list: () => [...groups.values()].map(({ lastRow: _lastRow, ...group }) => group)
  };
}

// 账单里还有一段列名、顺序或位置与模板不同的表头：按模板的列位置会取错列（付款、收款账户可能对调），整份不读。
function assertSingleLayout(headerRows) {
  const rows = [...new Set(headerRows)].sort((left, right) => left - right);
  if (!rows.length) return;
  const shown = rows.slice(0, HEADER_ROW_SAMPLE_LIMIT).join('、');
  throw new FileValidationError('FILE_READ', `第 ${shown}${rows.length > HEADER_ROW_SAMPLE_LIMIT ? ' …' : ''} 行像是另一段表头（日期、金额列写的是文字），`
    + '列名、顺序或位置与模板不同，按模板的列位置读取会取错列。请把各段拆成单独的文件，或删掉这些行后重新导入');
}

const AMOUNT_PROBLEM_TEXT = Object.freeze({
  [AMOUNT_PROBLEM.INVALID]: '不是有效金额',
  [AMOUNT_PROBLEM.PRECISION]: '超出 Excel 能精确保存的 15 位有效数字'
});

function buildAllocationRows({ filePath, template, currencyMappings = [], readGuard }) {
  const knownCurrencies = currencyCodesOf(currencyMappings);
  const { settings, activeFeatureFilters, strategyLookup } = validateTemplateSettings(template, { currencyCodes: knownCurrencies });
  if (strategyLookup && !strategyLookup.accounts.size) {
    throw new FileValidationError('FILE_READ', `模板的「${FIELD_BY_KEY.get(strategyLookup.target.field).label}」选择了「${MODE_LABELS.strategy}」，`
      + '但调拨策略表还没有内容，请先在【模板管理】→【调拨策略表】里填写');
  }
  const isCsv = path.extname(filePath).toLowerCase() === '.csv';
  // 工作表的全部行（含表头之前的）与表头行号：核对有没有另一段表头、csv 有没有多出来的列。
  let sheetRows = [];
  let headerRowNumbers = [];
  const source = readRowsWithMetadata(filePath, template.headers, {
    readGuard,
    onlyTargetSheet: true,
    exactIsoDates: true,
    exactSourceText: true,
    includeCellMarks: true,
    includeTextSourceMarks: true,
    rejectAmbiguousCsvQuotes: true,
    // 只有错误值的行不当成空行；同时让读取器找出有单元格读不出的表头。
    keepCellMarkedRows: true,
    includeHeaderRows: true,
    onWorkbookRows: (allRows, located) => {
      sheetRows = allRows;
      headerRowNumbers = located.headerRowNumbers;
    }
  });
  const { rows: rawRows, rowNumbers, cellMarks, columnOffset = 0, excelDateSystem = '1900', textInferredValues = false } = source;
  if (!isCsv && textInferredValues && isCommaSeparatedText(filePath)) {
    throw new FileValidationError('FILE_READ', '文件内容是逗号分隔的文本，不是 Excel 工作簿，看不出各行原来有几列，没加引号的千分位金额会被拆开；'
      + '请把扩展名改成 .csv 后重新导入');
  }
  const headerRow = rawRows[0].map(normalizeCell);
  const columnByName = new Map();
  headerRow.forEach((name, index) => { if (name && !columnByName.has(name)) columnByName.set(name, index); });
  const firstRowNumber = Number(sheetRows.firstRowNumber) > 0 ? Number(sheetRows.firstRowNumber) : 1;
  // 重名按账单的整行表头看：模板保存后银行在范围外加了同名列，同样要提示取的是哪一列。
  const isRepeatedColumn = (name) => source.headerRows.some((cells) => cells.filter((cell) => normalizeCell(cell) === name).length > 1);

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
  // 其中按特征值取的，用的是哪几条特征值。
  const featureRulesOf = ({ mode, sources }) => {
    const refs = mode === MODE.FEATURE ? sources : sources.map(parseLogicValueFeatureFilterRef).filter((ref) => ref !== null);
    return [MODE.FEATURE, MODE.LOGIC].includes(mode) ? refs.map((ref) => features.get(ref)) : [];
  };
  const mappedColumns = new Set(activeMappings.flatMap(usedColumnsOf));
  // 直接取值的日期列、金额列（行数组里的列下标）；经特征值筛选的列本来就是说明文字，不在内。
  const firstColumn = columnOffset - (Number(sheetRows.firstColumnIndex) > 0 ? Number(sheetRows.firstColumnIndex) : 0);
  // 原生日期格（t="d"，存的是 2026-12-18 这样的原文）：读取层已按原文换算成日期序号，不是没核对过的数值，但也只能当日期用。
  const isNativeDate = (rowNumber, column) => Number.isFinite(sheetRows.isoDateCells?.get(rowNumber - firstRowNumber)?.get(firstColumn + column)?.serial);
  const directColumns = (kind) => [...new Set(activeMappings
    .filter(({ field, mode }) => FIELD_BY_KEY.get(field).kind === kind && [MODE.COLUMN, MODE.CONCAT, MODE.LOGIC].includes(mode))
    .flatMap(({ sources }) => sources.filter((item) => parseLogicValueFeatureFilterRef(item) === null)))].map((name) => firstColumn + columnByName.get(name));
  const amountColumnIndexes = directColumns(KIND.AMOUNT);
  const isAmountText = (text) => {
    const parsed = parseAmount(text, { currencyCodes: knownCurrencies });
    return parsed.ok ? parsed.value !== '' : parsed.problem === AMOUNT_PROBLEM.PRECISION;
  };
  const isDate = (cell) => parseDateText(dateCellText(cell, { textInferredValues }), { dateFormat: settings.dateFormat, excelDateSystem }) !== '';
  // 只有数字和标点的（31/02/2026、001-234）也算数据：列名里总有文字。
  const isData = (cell) => ['number', 'boolean'].includes(typeof cell) || cell instanceof Date || /^[^\p{L}]*\d[^\p{L}]*$/u.test(normalizeCell(cell))
    || isAmountText(cell) || isDate(cell);
  // csv 的 ="…" 写法按 Excel 显示的内容看，与取值一致。
  const displayTexts = Array.isArray(sheetRows.displayText) ? sheetRows.displayText : [];
  const shownRows = sheetRows.map((row, index) => (
    displayTexts[index] instanceof Map ? row.map((cell, column) => displayTexts[index].get(column) ?? cell) : row
  ));
  const hasHiddenContent = (mark) => Boolean(mark) && (mark.excelError !== undefined || mark.unknownFormula !== undefined);
  const markedRowNumbers = new Set(cellMarks instanceof Map
    ? [...cellMarks].filter(([, marks]) => [...marks.values()].some(hasHiddenContent)).map(([rowNumber]) => rowNumber) : []);
  const endRowNumber = source.summaryBreak ? source.summaryBreak.rowNumber : Infinity;
  const layout = inspectHeaderLayout({
    rows: shownRows,
    firstRowNumber,
    headerRowNumbers,
    readRowNumbers: rowNumbers,
    markedRowNumbers,
    endRowNumber,
    templateHeaders: headerRow,
    firstColumn,
    dateColumns: directColumns(KIND.DATE),
    amountColumns: amountColumnIndexes,
    isData,
    isDate
  });
  // 有单元格读不出的表头：只管读取范围内的，汇总行之后的只提示没有读取。
  const suspectHeaderRows = (source.suspectHeaderRowNumbers || []).filter((rowNumber) => rowNumber > headerRowNumbers[0] && rowNumber < endRowNumber);
  assertSingleLayout([...layout.foreignHeaderRows, ...suspectHeaderRows]);
  const accountColumns = new Set(activeMappings.filter(({ field }) => FIELD_BY_KEY.get(field).kind === KIND.ACCOUNT).flatMap(usedColumnsOf));
  const filterColumns = settings.rowFilter.enabled ? collectRowFilterRuleFields(settings.rowFilter.rules) : [];
  const compiledFilter = settings.rowFilter.enabled ? compileRowFilterRules(settings.rowFilter.rules, columnByName) : null;
  const repeatedColumns = [...new Set([...mappedColumns, ...filterColumns])].filter(isRepeatedColumn)
    .map((name) => ({ name, column: XLSX.utils.encode_col(columnOffset + columnByName.get(name)) }));

  const headerRows = new Set(headerRowNumbers);
  const cellStatesOf = (index) => {
    const rowNumber = rowNumbers[index];
    const marks = cellMarks instanceof Map ? cellMarks.get(rowNumber) : null;
    const rowMark = marks ? marks.get(-1) : null;
    return rawRows[index].map((value, column) => {
      const mark = marks ? marks.get(columnOffset + column) : null;
      const facts = isNativeDate(rowNumber, column) ? { ...mark, numberLiteralUnverified: false, nativeDate: true } : mark;
      return resolveSourceCell(value, facts, rowMark, textInferredValues);
    });
  };
  // 只有文字的行不生成调拨单，只提示（v3.2.37，spec §4）。要先看过没有另一段表头：换了列序的表头不能当成说明行放过去。
  //   没有一个金额取自账单列时不判断：看不出这一行有没有金额。有读不出的单元格、没有计算结果的公式的也不算。
  //   文字填满半行以上的（headerLikeRows）可能是日期、金额列没写列名的表头：没有被「过滤账单」去掉时整批不生成。
  const sourcesOfKind = (kind, sourcesOf) => activeMappings.filter(({ field }) => FIELD_BY_KEY.get(field).kind === kind).flatMap(sourcesOf);
  const sheetColumnOf = (name) => firstColumn + columnByName.get(name);
  const amountSources = sourcesOfKind(KIND.AMOUNT, usedColumnsOf);
  const dateRules = sourcesOfKind(KIND.DATE, featureRulesOf);
  const amountAndDateRules = [...sourcesOfKind(KIND.AMOUNT, featureRulesOf), ...dateRules];
  const textRowOptions = {
    names: new Set(headerRow.filter(Boolean)),
    blankColumns: [...amountSources, ...dateRules.map((rule) => rule.sourceField)].map(sheetColumnOf),
    isData,
    hasFeatureValue: (cells) => amountAndDateRules.some((rule) => extractFeatureValue(cellText(cells[sheetColumnOf(rule.sourceField)]), rule) !== '')
  };
  const textOnlyRows = new Map();
  const headerLikeRows = new Set();
  for (let index = 1; amountSources.length && index < rawRows.length; index += 1) {
    const rowNumber = rowNumbers[index];
    const cells = shownRows[rowNumber - firstRowNumber] || [];
    if (headerRows.has(rowNumber) || markedRowNumbers.has(rowNumber)) continue;
    const kind = textRowKindOf(cells, textRowOptions);
    if (!kind) continue;
    const states = cellStatesOf(index);
    if (states.some((cell) => cell.unreadable || cell.blankFormula) || states.every((cell) => normalizeCell(cell.value) === '')) continue;
    if (kind === 'header') {
      headerLikeRows.add(rowNumber);
      continue;
    }
    const text = cells.map(normalizeCell).filter(Boolean).join(' ');
    textOnlyRows.set(rowNumber, text.length > TEXT_ROW_SAMPLE_LENGTH ? `${text.slice(0, TEXT_ROW_SAMPLE_LENGTH)}…` : text);
  }

  // 同一列里有的日期只能按与设置相反的先后读，其余两种都读得通的仍按设置读：设置很可能反了，日期会差几个月。
  const assumedDates = createNotices();
  const reversedDateLabels = new Set();
  const trackDateOrder = (field, text, rowNumber) => {
    if (settings.dateFormat === 'MDY' && isAmbiguousEightDigitDate(text)) notices.add('date-eight-digits', field.label, rowNumber, text);
    const order = dateOrderOf(text);
    if (order === 'either') assumedDates.add('date-order', field.label, rowNumber, text);
    else if (order && order !== (settings.dateFormat === 'MDY' ? 'MDY' : 'DMY')) reversedDateLabels.add(field.label);
  };

  // 策略表里查不到的账户，各带自己的行号，补表时照着填。忽略空格后相同的算同一个，与查表一致。
  const missingAccounts = new Map();
  const noteMissingAccount = (account, rowNumber) => {
    const key = compactAccount(account);
    if (!missingAccounts.has(key)) missingAccounts.set(key, { account, count: 0, rowNumbers: [] });
    const missing = missingAccounts.get(key);
    missing.count += 1;
    if (missing.rowNumbers.length < MISSING_ACCOUNT_ROW_LIMIT) missing.rowNumbers.push(rowNumber);
  };

  const officeAccountByBill = new Map(template.accountMappings.map((item) => [compactAccount(item.billAccount), item.officeAccount]));

  // 这一列里有没有金额：有，单独的「-」就是没有金额的占位；一个都没有，它可能是专门放正负号的列。
  const amountColumns = new Map();
  const isAmountColumn = (name) => {
    if (!amountColumns.has(name)) {
      const index = columnByName.get(name);
      amountColumns.set(name, rawRows.slice(1).some((row) => {
        const parsed = parseAmount(row[index], { currencyCodes: knownCurrencies });
        return parsed.ok && parsed.value !== '';
      }));
    }
    return amountColumns.get(name);
  };

  const buildRow = (row, rowNumber, cellStates) => {
    // 同一个读不出的单元格被几列用到时，逐列报出来，用户知道影响了哪几列。
    const takeCell = (name, { kind, label }) => {
      const state = cellStates[columnByName.get(name)] || { value: '' };
      const problem = state.unreadable || (kind === KIND.ACCOUNT && state.accountProblem) || (kind === KIND.AMOUNT && state.amountProblem);
      if (problem) {
        addProblem(rowNumber, label, `账单列「${name}」${problem}`);
        return '';
      }
      if (state.blankFormula) notices.add('blank-formula', name, rowNumber);
      if (kind === KIND.ACCOUNT && state.accountUncertain) notices.add('account-format', label, rowNumber, cellText(state.text ?? state.value));
      // 日期按存的值（日期序号）认，与显示格式无关：补零显示的 040312 不能当成六位数字日期（spec §5）。
      if (kind === KIND.DATE) return state.value ?? '';
      return (kind === KIND.AMOUNT ? state.amount ?? state.value : state.text ?? state.value) ?? '';
    };
    const takeFeature = (id, field) => {
      const rule = features.get(id);
      return extractFeatureValue(cellText(takeCell(rule.sourceField, field)), rule);
    };
    const partsOf = (mapping, field) => {
      switch (mapping.mode) {
        case MODE.COLUMN:
          return [takeCell(mapping.sources[0], field)];
        case MODE.CONCAT:
          return mapping.sources.map((name) => takeCell(name, field));
        case MODE.LOGIC:
          return [resolveLogicValue(mapping.sources, (item) => {
            const ref = parseLogicValueFeatureFilterRef(item);
            const value = ref === null ? takeCell(item, field) : takeFeature(ref, field);
            // 金额列里单独的「-」是没有金额的占位，接着看下一个候补。
            return field.kind === KIND.AMOUNT && DASHES.test(normalizeCell(value)) ? '' : value;
          })];
        case MODE.FEATURE: {
          const value = takeFeature(mapping.sources[0], field);
          if (!value) notices.add('feature-missing', field.label, rowNumber);
          return [value];
        }
        default:
          return [mapping.value];
      }
    };
    const assertWritable = (field, value) => {
      if (value.length > EXCEL_CELL_TEXT_MAX_UTF16_UNITS || !isWorksheetWritableText(value)) {
        addProblem(rowNumber, field.label, '文字过长或含有 Excel 存不了的字符');
      }
    };
    const values = FIELDS.map((field, index) => {
      const mapping = settings.mappings[index];
      if (mapping.mode === MODE.NONE || mapping.mode === MODE.STRATEGY) return '';
      const problemsBefore = problemCount;
      const parts = partsOf(mapping, field);
      if (problemCount > problemsBefore) return '';
      const value = resolveFieldValue(field, mapping, parts, rowNumber);
      if (value === '' && field.required && problemCount === problemsBefore) notices.add('blank', field.label, rowNumber);
      assertWritable(field, value);
      return value;
    });
    // 用对方账户最终写出的号（账户映射换算之后）查，查到的原样写出，不再换算。
    if (strategyLookup) {
      const { source, target, accounts } = strategyLookup;
      const field = FIELD_BY_KEY.get(target.field);
      const known = values[FIELD_INDEX.get(source.field)];
      const account = accounts.get(compactAccount(known)) || '';
      if (!known) notices.add('blank', field.label, rowNumber);
      else if (!account) {
        notices.add('strategy-missing', field.label, rowNumber);
        noteMissingAccount(known, rowNumber);
      }
      assertWritable(field, account);
      values[FIELD_INDEX.get(target.field)] = account;
    }
    return values;
  };

  function resolveFieldValue(field, mapping, allParts, rowNumber) {
    if (field.kind === KIND.AMOUNT) return resolveAmount(field, mapping, allParts, rowNumber);
    const parts = allParts.filter((part) => normalizeCell(part) !== '');
    if (field.kind === KIND.DATE) {
      // 日期、时间各一列时，Excel 的时间单元格只是时分秒，不参与认日期。
      const dateParts = parts.filter((part) => !isTimeOfDay(part, { textInferredValues }));
      const text = (dateParts.length ? dateParts : parts).map((part) => dateCellText(part, { textInferredValues })).join(' ');
      if (!text) return '';
      // 固定值不是从账单里读的：填的是日期序号时，始终按保存模板时核对用的 1900 日期系统，不随账单变。
      const date = parseDateText(text, { dateFormat: settings.dateFormat, excelDateSystem: mapping.mode === MODE.FIXED ? '1900' : excelDateSystem });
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
      // 固定值就是要写出去的账号，不再查映射。
      if (mapping.mode === MODE.FIXED || !officeAccountByBill.size) return text;
      const officeAccount = officeAccountByBill.get(compactAccount(text));
      if (officeAccount !== undefined) return officeAccount;
      notices.add('account-unmapped', field.label, rowNumber, text);
    }
    return text;
  }

  // 拼接两列金额（借方、贷方各一列）时只能有一列不为 0，不把两个数字连在一起当成一个金额。
  function resolveAmount(field, mapping, parts, rowNumber) {
    const amounts = [];
    const signColumns = [];
    for (const [index, part] of parts.entries()) {
      if (DASHES.test(normalizeCell(part))) {
        if (mapping.mode === MODE.CONCAT && !isAmountColumn(mapping.sources[index])) signColumns.push(mapping.sources[index]);
        continue;
      }
      const parsed = parseAmount(part, { currencyCodes: knownCurrencies });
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
    if (signColumns.length) {
      addProblem(rowNumber, field.label, `拼接的列「${signColumns[0]}」只有「-」，分不清是负号还是没有金额：是负号请在账单里和金额合成一列，`
        + '没有金额请改用「逻辑取值」');
      return '';
    }
    const amount = effective[0] || (amounts.length ? '0' : '');
    if (amount === '0') notices.add('zero', field.label, rowNumber);
    else if (amount.startsWith('-')) notices.add('negative', field.label, rowNumber);
    return amount;
  }

  const isCurrency = (text) => {
    const resolved = resolveCurrencyValue(normalizeCell(text), currencyMappings, { allowFuzzy: false, knownCodeCase: true });
    return !resolved.issue && knownCurrencies.has(normalizeCell(resolved.value));
  };
  const csvColumns = isCsv ? inspectCsvColumns({
    rows: sheetRows,
    quotedColumns: sheetRows.quotedColumns,
    firstRowNumber,
    headerRowNumbers,
    readRowNumbers: rowNumbers.filter((rowNumber) => !headerRows.has(rowNumber) && !textOnlyRows.has(rowNumber)),
    amountColumns: amountColumnIndexes,
    accountColumns: [...accountColumns].map((name) => firstColumn + columnByName.get(name)),
    currencyColumns: directColumns(KIND.CURRENCY),
    isAmountText,
    isCurrency
  }) : { brokenRows: new Map(), splitRows: new Set(), trailingColumns: 0 };

  const rows = [];
  let sourceRowCount = 0;
  for (let index = 1; index < rawRows.length; index += 1) {
    const rowNumber = rowNumbers[index];
    const cellStates = cellStatesOf(index);
    // 过滤条件与账号一样，按单元格显示的补零写法比较。
    const row = cellStates.map((cell) => cell.text ?? cell.value);
    if (cellStates.every((cell) => !cell.unreadable && normalizeCell(cell.value) === '')) {
      notices.add('blank-formula-row', '', rowNumber);
      continue;
    }
    sourceRowCount += 1;
    if (textOnlyRows.has(rowNumber)) {
      notices.add('text-only', '', rowNumber, textOnlyRows.get(rowNumber));
      continue;
    }
    if (csvColumns.brokenRows.has(rowNumber)) {
      addProblem(rowNumber, '列数', `比表头多 ${csvColumns.brokenRows.get(rowNumber)} 列，可能是金额或说明里的逗号没有加引号，后面的列会错位；请更正，或用 Excel 打开核对后另存为 xlsx`);
      continue;
    }
    // 在过滤之前提示：金额被拆开后，后面的列错了位，这一行可能正因此被过滤掉。
    if (csvColumns.splitRows.has(rowNumber)) notices.add('amount-split', '', rowNumber);
    if (compiledFilter) {
      // 过滤条件用到的单元格读不出时，不能判断这一行该留还是该去掉。
      const used = filterColumns.map((name) => ({ name, cell: cellStates[columnByName.get(name)] || {} }));
      const unclear = used.map(({ name, cell }) => ({
        name, problem: cell.unreadable || cell.displayProblem || (accountColumns.has(name) && cell.accountProblem)
      })).filter(({ problem }) => problem);
      if (unclear.length) {
        unclear.forEach(({ name, problem }) => addProblem(rowNumber, '过滤账单', `账单列「${name}」${problem}`));
        continue;
      }
      used.forEach(({ name, cell }) => {
        if (cell.blankFormula) notices.add('blank-formula', name, rowNumber);
        if (accountColumns.has(name) && cell.accountUncertain) notices.add('account-format', name, rowNumber, cellText(cell.value));
      });
      if (!matchesRowFilterRules(row, compiledFilter)) continue;
    }
    if (headerLikeRows.has(rowNumber)) {
      addProblem(rowNumber, '表头', '整行只有文字，又填满半行以上，像是另一段表头，按模板的列位置读取会取错列。请把各段拆成单独的文件；确认只是说明文字的，删掉这一行，或用模板的「过滤账单」去掉');
      continue;
    }
    rows.push({ sourceRowNumber: rowNumber, values: buildRow(row, rowNumber, cellStates) });
  }

  return {
    rows: problemCount ? [] : rows,
    sourceRowCount,
    keptRowCount: rows.length,
    problems,
    problemCount,
    missingAccounts: [...missingAccounts.values()],
    notices: [...notices.list(), ...assumedDates.list().filter((notice) => reversedDateLabels.has(notice.label))],
    unmappedRequiredFields: settings.mappings.filter((mapping) => mapping.mode === MODE.NONE)
      .map((mapping) => FIELD_BY_KEY.get(mapping.field)).filter((field) => field.required).map((field) => field.label),
    repeatedColumns,
    unreadSheets: listUnreadSheets(filePath, source.sheetNames),
    trailingColumns: csvColumns.trailingColumns,
    unreadRowNumbers: unreadRowNumbersOf(source, layout.unreadRows)
  };
}

// 有内容但没有读取的行：layoutRows 按整行内容找出（表头之前的另一段、汇总行之后、只写在模板列范围以外的）；另加汇总行之后只有
//   错误值或公式的行，以及有内容的行之后只有无结果公式的行。
function unreadRowNumbersOf({ summaryBreak, beyondRangeRowNumbers = [] }, layoutRows) {
  const rows = [...layoutRows, ...(summaryBreak ? summaryBreak.trailingRowNumbers : []), ...beyondRangeRowNumbers];
  return [...new Set(rows)].sort((left, right) => left - right);
}

// 数值按不带指数的写法转成文字（账号、流水号存成数值时）。
function cellText(value) {
  return typeof value === 'number' && Number.isFinite(value) ? expandExponent(String(value)) : normalizeCell(value);
}

module.exports = { buildAllocationRows };
