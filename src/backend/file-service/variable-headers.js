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

const VARIABLE_HEADER_LABEL = '模板表头字段不固定';
const VARIABLE_HEADER_SLOT_COUNT = 9;
// 固定列太少时，别的账单、甚至数据行也可能对得上
const VARIABLE_HEADER_MIN_FIXED_COUNT = 2;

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

// 读到汇总行（总收入笔数等，见 readers.js collectMatchedRows）就停止，后面的内容不读。汇总行以下还有表头时整份拒绝：普通模板向来
//   只读到这里；变动表头的各段已经逐段认出来了，不能只读前几段，按文件名识别账号时也看不出文件不止一段（⚠️ 资金口径）
function assertNoHeaderAfterSummary(segments, summaryBreak) {
  const unread = summaryBreak ? segments.filter(({ rowNumber }) => rowNumber > summaryBreak.rowNumber) : [];
  if (!unread.length) return;
  const message = `账单第 ${summaryBreak.rowNumber} 行是汇总行「${summaryBreak.labelText}」，其下第 ${unread.map(({ rowNumber }) => rowNumber).slice(0, 5).join('、')} 行还有表头：`
    + '软件读到汇总行就停止，后面的交易会漏掉。请把各段分成几份文件，或删去中间的汇总行后再导入';
  throw new FileValidationError('VARIABLE_HEADER_LAYOUT_MISMATCH', message, { detailLines: [message] });
}

// 逐行检查（rows：[{ rowNumber, cells, legacyCells?, errorCells? }]），有对不上的表头行时整份拒绝
function assertVariableHeaderLayout(rows, expectedHeaders, { firstHeader = null } = {}) {
  const problems = [];
  rows.forEach((row) => {
    // 表头含原生日期时有两种表示（见 readers.js legacyCells），任一种对得上即可
    const reasons = [row.cells, row.legacyCells].filter(Boolean)
      .map((cells) => describeVariableHeaderMismatch(cells, expectedHeaders, { errorCells: row.errorCells, firstHeader }));
    if (reasons.every(Boolean)) problems.push(`第 ${row.rowNumber} 行${reasons[0]}`);
  });
  if (!problems.length) return;
  throw new FileValidationError(
    'VARIABLE_HEADER_LAYOUT_MISMATCH',
    `账单表头与模板「${VARIABLE_HEADER_LABEL}」的设置对不上：${problems.slice(0, 5).join('；')}${problems.length > 5 ? ` 等 ${problems.length} 处` : ''}。`
      + '变动列只能表头文字不同，列数和列位置须与模板一致；请核对原始账单，列有增减时请更新模板',
    { detailLines: problems }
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

// 同一份文件命中多个模板时的精确度：先比覆盖的列数，再比其中固定列数（列数相同时，表头完全一致的专用模板优先）
function compareExpectedHeaderPrecision(leftHeaders, rightHeaders) {
  const count = (headers) => filledCount(headers.map((header) => (isVariableHeaderToken(header) ? '变动' : header)));
  const fixedCount = (headers) => filledCount(headers.filter((header) => !isVariableHeaderToken(header)));
  return count(leftHeaders) - count(rightHeaders) || fixedCount(leftHeaders) - fixedCount(rightHeaders);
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
  compareExpectedHeaderPrecision,
  hasVariableHeaderToken,
  matchesExpectedHeadersAt,
  normalizeVariableHeaderConfig,
  reconcileVariableHeaderConfig,
  restoreTemplateHeaderNames,
  templateHeaderNameOf,
  validateVariableHeaderConfig
};
