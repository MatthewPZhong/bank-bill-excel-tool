'use strict';

// v3.2.37：个性化映射设置「模板表头字段不固定」（spec：changes/v3.2.37/feat/statement-variable-header-filename-only/spec.md §3）。
//   有的渠道每次下载的账单，个别列的表头文字会变，列位置与总列数不变。纯函数，不读写文件与数据库。
//
// 设置：{ enabled, fields: [{ header, slot }] }，header 为模板表头里的列名，slot 为「变动N」的编号（1~9）。映射、筛选规则等处
//   仍存模板列名：读取时先把命中的表头行里变动列的文字换回模板列名，再按列名取值，改这项设置不会让已有映射失效。
//
// 期望表头：buildExpectedSourceHeaders 把变动列换成 token（NUL 开头，真实表头不会含 NUL，见 common.js 同类前缀），读取与各处
//   表头定位都传它的结果，不再直接传 template.headers。没有生效的设置时原样返回模板表头，行为不变。
const { FileValidationError, VARIABLE_HEADER_TOKEN_PREFIX, isVariableHeaderToken, normalizeCell } = require('./common');
const { parseDateValue } = require('./normalizers');

const VARIABLE_HEADER_LABEL = '模板表头字段不固定';
const VARIABLE_HEADER_SLOT_COUNT = 9;
// 固定列太少时，别的账单、甚至数据行也可能对得上
const VARIABLE_HEADER_MIN_FIXED_COUNT = 2;
// xlsx 的日期单元格读出来是序列号：2000 年至 2049 年之间的数值可能是日期，也可能是金额
const DATE_SERIAL_FROM = 36526;
const DATE_SERIAL_UNTIL = 54789;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function fail(message) {
  throw new FileValidationError('VARIABLE_HEADER_CONFIG_INVALID', message);
}

// 接受对象或 JSON 字符串；没有勾选、也没有任何变动字段时返回 null。只整理形状（按编号排序、去掉没有列名的项），不做校验
function normalizeVariableHeaderConfig(raw) {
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
  const fields = (Array.isArray(source.fields) ? source.fields : [])
    .filter(isPlainObject)
    .map((field) => ({ header: normalizeCell(field.header), slot: Number(field.slot) }))
    .filter((field) => field.header !== '')
    .sort((left, right) => left.slot - right.slot);
  const enabled = source.enabled === true;
  return enabled || fields.length ? { enabled, fields } : null;
}

// 能设为变动的列名：非空且在模板表头里只出现一次（重名列按列名取值时只取最左一列，换回列名后分不清是哪一列）
function isVariableHeaderCandidate(header, headers) {
  const name = normalizeCell(header);
  return name !== '' && (Array.isArray(headers) ? headers : []).filter((item) => normalizeCell(item) === name).length === 1;
}

// 勾选时的校验，返回规范化后的设置；不合规抛 VARIABLE_HEADER_CONFIG_INVALID
function validateVariableHeaderConfig(raw, headers) {
  const config = normalizeVariableHeaderConfig(raw);
  const prefix = `「${VARIABLE_HEADER_LABEL}」：`;
  if (!config || !config.fields.length) fail(`${prefix}请点击【字段配置】，至少把一个模板字段设为「变动」`);
  const names = new Set();
  const slots = new Set();
  config.fields.forEach(({ header, slot }) => {
    if (!isVariableHeaderCandidate(header, headers)) {
      fail(`${prefix}模板表头里没有「${header}」，或有多列同名，不能设为「变动」，请重新配置`);
    }
    if (!Number.isInteger(slot) || slot < 1 || slot > VARIABLE_HEADER_SLOT_COUNT) {
      fail(`${prefix}「${header}」的变动编号须为 1~${VARIABLE_HEADER_SLOT_COUNT}`);
    }
    if (names.has(header) || slots.has(slot)) fail(`${prefix}变动编号 ${slot} 或字段「${header}」重复，请重新配置`);
    names.add(header);
    slots.add(slot);
  });
  const fixedCount = new Set(headers.map((header) => normalizeCell(header)).filter((name) => name !== '' && !names.has(name))).size;
  if (fixedCount < VARIABLE_HEADER_MIN_FIXED_COUNT) {
    fail(`${prefix}至少要保留 ${VARIABLE_HEADER_MIN_FIXED_COUNT} 个「固定」字段，才能确认导入的是这个模板的账单`);
  }
  return { enabled: true, fields: config.fields };
}

// 是否按变动列匹配：余额账单模板不提供这项设置，由明细账单改成余额账单后已存的设置不生效
function isVariableHeaderActive(template) {
  const config = normalizeVariableHeaderConfig(template && template.variableHeaderConfig);
  return Boolean(config && config.enabled) && normalizeCell(template.templateType) !== 'balance';
}

function buildExpectedSourceHeaders(template) {
  const headers = template && Array.isArray(template.headers) ? template.headers : [];
  if (!isVariableHeaderActive(template)) return headers;
  const names = new Set(validateVariableHeaderConfig(template.variableHeaderConfig, headers).fields.map((field) => field.header));
  return headers.map((header) => (names.has(normalizeCell(header)) ? `${VARIABLE_HEADER_TOKEN_PREFIX}${normalizeCell(header)}` : header));
}

function hasVariableHeaderToken(expectedHeaders) {
  return expectedHeaders.some(isVariableHeaderToken);
}

function templateHeaderNameOf(expected) {
  return isVariableHeaderToken(expected) ? expected.slice(VARIABLE_HEADER_TOKEN_PREFIX.length) : expected;
}

// 一行从 startIndex 起是不是这组期望表头：普通列逐格全等；变动列只要求有文字。
//   有变动列时，这一段以外不能再有内容（列数须与模板一致）：银行插入或删除一列后，后面的列整体错位，变动列又不核对文字，
//   会把收入读成支出（⚠️ 资金口径）
function matchesExpectedHeadersAt(cells, startIndex, expectedHeaders) {
  const row = Array.isArray(cells) ? cells : [];
  let variable = false;
  for (let index = 0; index < expectedHeaders.length; index += 1) {
    const expected = expectedHeaders[index];
    const cell = normalizeCell(row[startIndex + index]);
    if (isVariableHeaderToken(expected)) {
      if (cell === '') return false;
      variable = true;
    } else if (cell !== expected) return false;
  }
  return !variable || !row.some((cell, index) => (
    (index < startIndex || index >= startIndex + expectedHeaders.length) && normalizeCell(cell) !== ''
  ));
}

function filledCount(cells) {
  return cells.filter((cell) => normalizeCell(cell) !== '').length;
}

// 固定列名缺了几个、又有 Excel 错误值的行，是不是表头：错误值的格可能是任何文字。逐格比对时其余各格都对得上（至少一个固定列名）；
//   或位置对不上，但固定列名至少有两个、缺的不多于错误值的格数
function isHeaderWithErrorCells(row, expectedHeaders, fixed, errorColumns) {
  const present = fixed.filter((name) => row.some((cell) => normalizeCell(cell) === name)).length;
  if (present >= VARIABLE_HEADER_MIN_FIXED_COUNT && fixed.length - present <= errorColumns.size) return true;
  // 行尾的错误值读成空白后被裁掉，右边界计入最右边的错误值
  const lastStart = Math.max(row.length, ...Array.from(errorColumns, (column) => column + 1)) - expectedHeaders.length;
  for (let start = 0; start <= lastStart; start += 1) {
    let hasFixedName = false;
    const isAligned = expectedHeaders.every((expected, offset) => {
      if (errorColumns.has(start + offset)) return true;
      const cell = normalizeCell(row[start + offset]);
      if (isVariableHeaderToken(expected)) return cell !== '';
      if (cell === expected && expected !== '') hasFixedName = true;
      return cell === expected;
    });
    if (isAligned && hasFixedName) return true;
  }
  return false;
}

// 固定列名都在、却不是完整表头的行：说明原因；其他行返回 ''。这样的行不能当数据行略过，否则会漏读一段，或把一段的交易算到
//   上一段的账户（⚠️ 资金口径）
//   errorCells：这一行的 Excel 错误值（#N/A 等）[{ column, address }]，column 与 cells 同下标。读取库读成空白，看不出是不是多出来
//     的一列；固定列名本身是错误值时，这一段表头就认不出来，见 isHeaderWithErrorCells
//   firstHeader：第一段表头 { rowNumber, columnIndex }。各段都按它的列取数，后面的表头换了起始列时整段会漏读
function describeVariableHeaderMismatch(cells, expectedHeaders, { errorCells = [], firstHeader = null } = {}) {
  const row = Array.isArray(cells) ? cells : [];
  const fixed = expectedHeaders.filter((expected) => expected !== '' && !isVariableHeaderToken(expected));
  const hasAllFixed = fixed.every((name) => row.some((cell) => normalizeCell(cell) === name));
  if (errorCells.length && (hasAllFixed || isHeaderWithErrorCells(row, expectedHeaders, fixed, new Set(errorCells.map(({ column }) => column))))) {
    return `的 ${errorCells.map(({ address }) => address).join('、')} 是 Excel 错误值（如 #N/A），无法核对这一行表头`;
  }
  if (!hasAllFixed) return '';
  for (let start = 0; start < row.length; start += 1) {
    if (matchesExpectedHeadersAt(row, start, expectedHeaders)) {
      return firstHeader && start !== firstHeader.columnIndex ? `的表头与第 ${firstHeader.rowNumber} 行的表头不从同一列开始` : '';
    }
  }
  const alignedStart = row.findIndex((_cell, start) => expectedHeaders.every((expected, index) => (
    isVariableHeaderToken(expected) || expected === '' || normalizeCell(row[start + index]) === expected
  )));
  if (alignedStart >= 0) {
    const blank = expectedHeaders.filter((expected, index) => (
      isVariableHeaderToken(expected) && normalizeCell(row[alignedStart + index]) === ''
    ));
    if (blank.length) return `变动列「${blank.map(templateHeaderNameOf).join('」「')}」的位置没有表头文字`;
  }
  const expectedCount = filledCount(expectedHeaders);
  const actualCount = filledCount(row);
  return expectedCount === actualCount
    ? '列的顺序或位置与模板不同'
    : `有 ${actualCount} 列表头，模板是 ${expectedCount} 列`;
}

// 纯数字的 6 位、8 位（120101、20120101）读得成日期，也可能是金额；其余写法（2026-12-28、年月日时分秒）只会是日期
const isDateOrAmount = (text) => /^(?:\d{6}|\d{8})$/.test(text);
// 起止日期那一行，写在日期前一格的标签：查询日期、账单周期（UTC）、起始日、自、Statement Period、Date from、Fecha inicial
const DATE_LABEL = new RegExp('^(?:date|period|fecha|per[ií]odo|desde|data|datum|zeitraum)\\b'
  + '|(?:日|日期|期间|期間|周期|週期|区间|區間|时间|時間|起止|账期|帳期|日付|开始|開始|起始|自|从|從|由|\\b(?:date|period|range|from|start|between))'
  + '\\s*(?:[(（][^)）]*[)）])?\\s*[:：]?$', 'i');

// 账单日期的写法。选了「年月日时分秒」时，时、月超出范围的 14 位数字也算：正式取数会按无效日期拒绝，这里不认，少了固定列的一段
//   就会因为日期写错而整段略过，正式取数看不到它
function isDateText(text, dateParseOrder) {
  return Boolean(parseDateValue(text, { excelDateSystem: 'unknown', dateParseOrder }))
    || (dateParseOrder === 'YMDHMS' && /^(?:19|20)\d{12}$/.test(text));
}

// 像一笔交易的行：有一格是日期（dateParseOrder 与正式映射一致），另有一格带数字。带数字的格全都读得成日期时，有 6 位或 8 位
//   纯数字的，它是金额，算一笔交易（「20261228,USD,20120101」）；第一个日期的前一格写着日期、期间的是起止日期，不算
//   （「查询日期,20261201,20261231」）。⚠️ 资金口径：认不出时，少了固定列的一段会漏读而不报错。
//   isHeaderLike：带着固定列名的行，日期写法都算日期——变动列的列名本身可以是日期
function isTransactionLike(cells, dateParseOrder, isHeaderLike) {
  let dates = 0;
  let numbers = 0;
  let either = 0; // 数值单元格：日期、金额都说得通
  let hasAmountLikeDate = false;
  let isDateRange = false;
  let previousText = '';
  cells.forEach((cell) => {
    const text = normalizeCell(cell);
    if (/\d/.test(text)) {
      const isDate = isDateText(text, dateParseOrder);
      if (typeof cell === 'number' && (isDate || (cell >= DATE_SERIAL_FROM && cell < DATE_SERIAL_UNTIL))) either += 1;
      else if (isDate) {
        if (!dates) isDateRange = DATE_LABEL.test(previousText);
        dates += 1;
        hasAmountLikeDate = hasAmountLikeDate || isDateOrAmount(text);
      } else numbers += 1;
    }
    previousText = text || previousText;
  });
  if (dates + either === 0 || dates + numbers + either < 2) return false;
  return numbers + either > 0 || (hasAmountLikeDate && !isDateRange && !isHeaderLike);
}

// 账号那样的长数字（7 位以上，可以带空格、星号，不是日期）。带着它的行多半是「账号,1234567,币种,USD」这种标签和值，不是表头。
//   14 位的年月日时分秒在这种行里同样是值，不按 dateParseOrder 当成日期
function isAccountNumber(cell) {
  const text = normalizeCell(cell);
  return /^\*?\d[\d\s*]{6,}$/.test(text) && !parseDateValue(text, { excelDateSystem: 'unknown' });
}

// 命中的表头以外，哪几行是少了固定列、或固定列改了名的另一段表头（⚠️ 资金口径）：在命中的表头之前时整段漏读，在之后时按上一段的
//   列位置取数，支出会读成收入。固定列名对得上至少两个；模板只有两个固定列时对上一个，其余各列也要都在原位。
//   它与下一段表头之间还要有像交易的行：小汇总表、表尾的合计同样带着列名，下面没有交易，不算。
//   返回 [{ rowNumber, missing }]，missing 为对不上的固定列名
function findHeadersWithoutFixedColumns(rows, expectedHeaders, dateParseOrder) {
  const fixed = Array.from(new Set(expectedHeaders.filter((expected) => expected !== '' && !isVariableHeaderToken(expected))));
  const fixedIndexes = expectedHeaders.map((expected, index) => (fixed.includes(expected) ? index : -1)).filter((index) => index >= 0);
  const hasFewFixed = fixed.length <= VARIABLE_HEADER_MIN_FIXED_COUNT;
  // 只有两个固定列时，只差一个固定列的三种写法：少了这一列，这一列换了名字，这一列的列名是空白
  const nearHeaders = !hasFewFixed ? [] : fixedIndexes.flatMap((index) => (
    [expectedHeaders.toSpliced(index, 1), expectedHeaders.with(index, VARIABLE_HEADER_TOKEN_PREFIX), expectedHeaders.with(index, '')]
  ));
  const isAt = (cells, headers) => cells.some((_cell, start) => matchesExpectedHeadersAt(cells, start, headers));
  // 一定是表头的行：两个固定列名紧挨着，或只有一个固定列换了名字、其余各列都在原位。变动列的列名可以是长数字、日期，不按下面的规则
  //   当成标签和值、当成交易。「账号,7001000002,币种,USD」这种标签和值相间的行，列名不会挨着，换了名字的那一格会是数字、日期
  const renamedHeaders = hasFewFixed ? [] : fixedIndexes.map((index) => ({ index, headers: expectedHeaders.with(index, VARIABLE_HEADER_TOKEN_PREFIX) }));
  const isColumnName = (text) => /\p{L}/u.test(text) && !isDateText(text, dateParseOrder);
  const isCertainHeader = (cells) => cells.some((cell, start) => (
    (fixed.includes(normalizeCell(cell)) && fixed.includes(normalizeCell(cells[start + 1])))
      || renamedHeaders.some(({ index, headers }) => matchesExpectedHeadersAt(cells, start, headers) && isColumnName(normalizeCell(cells[start + index])))
  ));
  // 数据按正式取数时的写法看（见 readers.js displayCells）：CSV 里 ="20261228" 读出来是带引号的公式，看不出是日期。表头仍按读取值比
  const valuesOf = (row) => row.displayCells || row.cells;
  const missingIn = (cells, values) => {
    const names = new Set(cells.map((cell) => normalizeCell(cell)));
    const missing = fixed.filter((name) => !names.has(name));
    if (!missing.length || missing.length === fixed.length) return null;
    const isCertain = isCertainHeader(cells);
    if (!isCertain && values.some(isAccountNumber)) return null;
    return fixed.length - missing.length >= VARIABLE_HEADER_MIN_FIXED_COUNT || nearHeaders.some((headers) => isAt(cells, headers)) ? { missing, isCertain } : null;
  };
  // 表头含原生日期时有两种表示（见 readers.js legacyCells）
  const versionsOf = (row) => [row.cells, row.legacyCells].filter(Boolean);
  const suspects = new Map(); // 行 → { missing, isCertain }
  rows.forEach((row) => {
    const suspect = versionsOf(row).map((cells) => missingIn(cells, valuesOf(row))).find(Boolean);
    if (suspect) suspects.set(row, suspect);
  });
  if (!suspects.size) return [];
  const found = [];
  let hasTransaction = false; // 从后往前：这一行与下一段表头（或文件末尾）之间有没有像交易的行
  rows.toReversed().forEach((row) => {
    const suspect = suspects.get(row);
    if (versionsOf(row).some((cells) => isAt(cells, expectedHeaders))) hasTransaction = false;
    else if (!suspect?.isCertain && isTransactionLike(valuesOf(row), dateParseOrder, Boolean(suspect))) hasTransaction = true;
    else if (hasTransaction && suspect) found.push({ rowNumber: row.rowNumber, missing: suspect.missing });
  });
  return found.reverse();
}

// 读到汇总行（总收入笔数等，见 readers.js collectMatchedRows）就停止，后面的内容不读。汇总行以下还有表头时整份拒绝：普通模板向来
//   只读到这里；变动表头的各段已经逐段认出来了，不能只读前几段，按文件名识别账号时也看不出文件不止一段（⚠️ 资金口径）
function assertNoHeaderAfterSummary(segments, summaryBreak) {
  const unread = summaryBreak ? segments.filter(({ rowNumber }) => rowNumber > summaryBreak.rowNumber) : [];
  if (!unread.length) return;
  const message = `账单第 ${summaryBreak.rowNumber} 行是汇总行「${summaryBreak.labelText}」，其下第 ${unread.map(({ rowNumber }) => rowNumber).slice(0, 5).join('、')} 行还有表头：`
    + '软件读到汇总行就停止，后面的交易会漏掉。请把各段分成几份文件，或删去中间的汇总行后再导入';
  throw new FileValidationError('VARIABLE_HEADER_LAYOUT_MISMATCH', message, {
    detailLines: [message], context: { headerRowNumbers: segments.map(({ rowNumber }) => rowNumber) }
  });
}

// 逐行检查（rows：[{ rowNumber, cells, legacyCells?, displayCells?, errorCells? }]），有对不上的表头行时整份拒绝。没有命中任何一段
//   表头（firstHeader 为空）时不找少了固定列的表头：那多半是别的渠道的账单，照旧报没有匹配到表头。
//   dateParseOrder：模板的日期顺序。选了「年月日时分秒」的账单要按它认日期，不然看不出那一段下面有交易（v3.2.38）
function assertVariableHeaderLayout(rows, expectedHeaders, { firstHeader = null, dateParseOrder = 'auto' } = {}) {
  const found = new Map((firstHeader ? findHeadersWithoutFixedColumns(rows, expectedHeaders, dateParseOrder) : [])
    .map(({ rowNumber, missing }) => [rowNumber, `像另一段表头、下面还有交易，但没有固定列「${missing.join('」「')}」（这里如果是汇总表，请删去后再导入）`]));
  const problems = [];
  rows.forEach((row) => {
    // 表头含原生日期时有两种表示（见 readers.js legacyCells），任一种对得上即可
    const reasons = [row.cells, row.legacyCells].filter(Boolean)
      .map((cells) => describeVariableHeaderMismatch(cells, expectedHeaders, { errorCells: row.errorCells, firstHeader }));
    const problem = reasons.every(Boolean) ? reasons[0] : found.get(row.rowNumber);
    if (problem) problems.push(`第 ${row.rowNumber} 行${problem}`);
  });
  if (!problems.length) return;
  // 完整对得上的各段表头，供按表头自动选模板时比较（见 main.js matchFileToTemplate）
  const headerRowNumbers = !firstHeader ? [] : rows.filter((row) => (
    [row.cells, row.legacyCells].filter(Boolean).some((cells) => matchesExpectedHeadersAt(cells, firstHeader.columnIndex, expectedHeaders))
  )).map(({ rowNumber }) => rowNumber);
  throw new FileValidationError(
    'VARIABLE_HEADER_LAYOUT_MISMATCH',
    `账单表头与模板「${VARIABLE_HEADER_LABEL}」的设置对不上：${problems.slice(0, 5).join('；')}${problems.length > 5 ? ` 等 ${problems.length} 处` : ''}。`
      + '变动列只能表头文字不同，列数和列位置须与模板一致；请核对原始账单，列有增减时请更新模板',
    { detailLines: problems, context: { headerRowNumbers } }
  );
}

// 命中的各段表头行里，变动列的文字换回模板列名；keepFullCells 时先留下整行原文（查重按原文比较，见 spec §3.3）。
//   返回 { rows, segments }：segments 为各段实际的表头文字 [{ rowNumber, columns: [{ header, actual }] }]，供写日志
function restoreTemplateHeaderNames(rows, { matchedRowIndex, matchedColumnIndex, expectedHeaders, keepFullCells = false }) {
  const segments = [];
  const restored = rows.map((row, index) => {
    if (index < matchedRowIndex || !matchesExpectedHeadersAt(row.cells, matchedColumnIndex, expectedHeaders)) return row;
    const cells = row.cells.slice();
    const columns = [];
    expectedHeaders.forEach((expected, offset) => {
      if (!isVariableHeaderToken(expected)) return;
      const header = templateHeaderNameOf(expected);
      columns.push({ header, actual: normalizeCell(cells[matchedColumnIndex + offset]) });
      cells[matchedColumnIndex + offset] = header;
    });
    segments.push({ rowNumber: row.rowNumber, columns });
    return { ...row, cells, ...(keepFullCells ? { fullCells: row.fullCells || row.cells } : {}) };
  });
  return { rows: restored, segments };
}

// 同一份文件命中多个模板时留下哪几个。matches：[{ template, expectedHeaders, headerRows }]，headerRows 为命中的各段表头的行号。
//   先比覆盖的列数，多的优先；列数相同再比固定列数，表头完全一致的专用模板胜过按变动列匹配的模板。专用模板没有对上对方认出的
//   每一段表头时，选它会漏掉其余各段（⚠️ 资金口径），两个都留下，由调用方按命中多个模板处理
function pickMostPreciseTemplates(matches) {
  const topOf = (list, countOf) => { const most = Math.max(...list.map(countOf)); return list.filter((match) => countOf(match) === most); };
  const widest = topOf(matches, ({ expectedHeaders }) => filledCount(expectedHeaders));
  const exact = topOf(widest, ({ expectedHeaders }) => filledCount(expectedHeaders.filter((header) => !isVariableHeaderToken(header))));
  const isCovered = ({ headerRows }) => exact.some((other) => headerRows.every((rowNumber) => other.headerRows.includes(rowNumber)));
  return widest.filter((match) => exact.includes(match) || !isCovered(match)).map(({ template }) => template);
}

// 模板【更新】：新文件只有变动列的文字不同时，把这些列换回模板列名（即表头没有变化）；其余情况原样返回
function alignVariableHeadersToTemplate(template, headers) {
  if (!isVariableHeaderActive(template)) return headers;
  const expected = buildExpectedSourceHeaders(template).map((header) => (isVariableHeaderToken(header) ? header : normalizeCell(header)));
  return expected.length === headers.length && matchesExpectedHeadersAt(headers, 0, expected) ? template.headers : headers;
}

// 模板表头更新后：列名仍在且只出现一次的变动字段保留，其余去掉；剩下的不再合规时取消勾选。
//   返回 { config, removed, disabled }，config 为 null 表示没有设置
function reconcileVariableHeaderConfig(raw, headers) {
  const config = normalizeVariableHeaderConfig(raw);
  if (!config) return { config: null, removed: [], disabled: false };
  const kept = config.fields.filter((field) => isVariableHeaderCandidate(field.header, headers));
  const removed = config.fields.filter((field) => !kept.includes(field)).map((field) => field.header);
  let enabled = config.enabled;
  if (enabled) {
    try {
      validateVariableHeaderConfig({ enabled, fields: kept }, headers);
    } catch (error) {
      if (!(error instanceof FileValidationError)) throw error;
      enabled = false;
    }
  }
  return { config: normalizeVariableHeaderConfig({ enabled, fields: kept }), removed, disabled: config.enabled && !enabled };
}

module.exports = {
  VARIABLE_HEADER_LABEL,
  VARIABLE_HEADER_SLOT_COUNT,
  alignVariableHeadersToTemplate,
  assertNoHeaderAfterSummary,
  assertVariableHeaderLayout,
  buildExpectedSourceHeaders,
  hasVariableHeaderToken,
  isDateText,
  matchesExpectedHeadersAt,
  normalizeVariableHeaderConfig,
  pickMostPreciseTemplates,
  reconcileVariableHeaderConfig,
  restoreTemplateHeaderNames,
  templateHeaderNameOf,
  validateVariableHeaderConfig
};
