'use strict';

// v3.2.38「原始账单为CP932 编码」：模板按哪种编码读 csv、列名是不是还是乱码、按列位置对出正确的列名。
//   纯函数，不读写数据库与文件。spec：changes/v3.2.38/feat/statement-cp932-source/spec.md

const path = require('node:path');
const { SOURCE_CP932_MAPPING_FIELD } = require('../backend/database/utils');
const { FileValidationError, buildExpectedHeaderCandidates, normalizeCell } = require('../backend/file-service/common');
const {
  TEXT_ENCODING_CP932, TEXT_ENCODING_UTF8, decodeCsvBytes, hasReplacementCharacter, mayBeMisread
} = require('../backend/file-service/csv-encoding');
const { isRegexLiteral } = require('../backend/file-service/normalizers');
const { findHeaderMatchPosition } = require('../backend/file-service/readers');
const { buildExpectedSourceHeaders } = require('../backend/file-service/variable-headers');

function sourceTextEncodingOf(template) {
  return template && template.sourceCp932Enabled === true ? TEXT_ENCODING_CP932 : TEXT_ENCODING_UTF8;
}

function hasGarbledHeaders(headers) {
  return (Array.isArray(headers) ? headers : []).some(hasReplacementCharacter);
}

// 列名可能是读错的（含没有替换字符的，见 mayBeMisread）
function mayHaveMisreadHeaders(headers) {
  return (Array.isArray(headers) ? headers : []).some(mayBeMisread);
}

// 已勾选、列名可能还是乱码：勾选前按 UTF-8 读出来的列名，与按 CP932 读出的账单对不上，要先改正列名
function needsHeaderEncodingFix(template) {
  return sourceTextEncodingOf(template) === TEXT_ENCODING_CP932 && mayHaveMisreadHeaders(template.headers);
}

function createHeadersEncodingStaleError(template) {
  const message = `模板「${template.name}」的列名还是乱码，不能导入账单。请到模板管理点【更新】，选一份该银行的原始 csv 账单改正列名`
    // 没有读不出的字：也可能列名本来就是这样、不该勾选
    + (hasGarbledHeaders(template.headers) ? '' : `；列名本来就没有乱码的，请取消勾选「${SOURCE_CP932_MAPPING_FIELD}」`);
  return new FileValidationError('TEMPLATE_HEADERS_ENCODING_STALE', message, {
    detailLines: [message], context: { templateName: template.name }
  });
}

function createEncodingHintError(template, fileName) {
  const message = `文件「${fileName}」按 CP932 编码读取时，与模板「${template.name}」的表头一致。`
    + `请在映射关系管理的「个性化映射设置」里勾选「${SOURCE_CP932_MAPPING_FIELD}」，再重新导入`;
  return new FileValidationError('SOURCE_TEXT_ENCODING_HINT', message, {
    detailLines: [message], context: { fileName, templateName: template.name }
  });
}

// 没有读不出的字、按 CP932 读却是成段的半角片假名（ﾒｲ 读成 Ҳ）。挨着英文字母的（Libellé 按 CP932 读成 Libellﾃｩ）、读出标点的
//   （£ 读成 ﾂ｣）是别的文字，不算
function looksLikeMisreadKana(header) {
  if (!mayBeMisread(header) || hasReplacementCharacter(header)) return false;
  const { text } = decodeCsvBytes(Buffer.from(header), TEXT_ENCODING_CP932);
  return /^[\x00-\x7F\uFF66-\uFF9F]+$/.test(text) && !/[A-Za-z][\uFF66-\uFF9F]|[\uFF66-\uFF9F][A-Za-z]/.test(text);
}

// 【导入模板】【导入子模板】成功提示的后半句：csv 的列名按 UTF-8 读出来是乱码、或可能是乱码时，写明去哪里勾选；都不是时为 ''
function describeGarbledHeadersHint(headers, filePath) {
  if (path.extname(filePath).toLowerCase() !== '.csv') return '';
  if (!hasGarbledHeaders(headers) && !(Array.isArray(headers) ? headers : []).some(looksLikeMisreadKana)) return '';
  return `。列名里有${hasGarbledHeaders(headers) ? '读不出的' : '可能是乱码的'}文字，日文账单请先在映射关系管理的「个性化映射设置」里勾选`
    + `「${SOURCE_CP932_MAPPING_FIELD}」并保存，再按提示改正列名`;
}

// 没有勾选、csv 又不是 UTF-8 的文件数（buildMappedRows 每份文件一条提示）；没有时为 ''
function describeUndecodableTextFiles(warnings) {
  const count = (Array.isArray(warnings) ? warnings : []).filter((warning) => warning && warning.type === 'source-text-undecodable').length;
  return count ? `${count}份文件有读不出的文字（日文账单请勾选「${SOURCE_CP932_MAPPING_FIELD}」后重新导入）` : '';
}

// 模板列名在这些行里的位置，与读取账单时定位表头同一口径；找不到为 null。
//   headerIndexes：参与比较的模板列（账单没有模板里的空白列时，不含空白列），依次对应从 columnIndex 起的各列
function locateTemplateHeaders(rows, template) {
  const headers = (Array.isArray(template.headers) ? template.headers : []).map((header) => normalizeCell(header));
  const namedIndexes = headers.flatMap((header, index) => (header === '' ? [] : [index]));
  // 候选依次是保留中间空白列、去掉空白列（见 buildExpectedHeaderCandidates）
  for (const [order, expected] of buildExpectedHeaderCandidates(buildExpectedSourceHeaders(template)).entries()) {
    const { matchedRowIndex, matchedColumnIndex } = findHeaderMatchPosition(rows, expected);
    if (matchedRowIndex < 0) continue;
    return {
      rowIndex: matchedRowIndex,
      columnIndex: matchedColumnIndex,
      headerIndexes: order === 0 ? expected.map((_header, offset) => namedIndexes[0] + offset) : namedIndexes
    };
  }
  return null;
}

// 「模板表头字段不固定」的设置已失效的模板按对不上处理，与 main.js matchFileToTemplate 一致：不能拿它的设置错误当成别的银行账单的错误
function hasTemplateHeaders(rows, template) {
  try {
    return locateTemplateHeaders(rows, template) !== null;
  } catch (error) {
    if (error instanceof FileValidationError) return false;
    throw error;
  }
}

// 没有勾选、按乱码列名对上的模板（unticked），与已勾选的模板（ticked）对上的是不是同一段表头：同一行，列数也不比它少。
//   两个参数是 main.js matchFileToTemplate 的命中；readsRowDifferently(行号)：这一行按两种编码读出的文字是不是不同，相同的（xlsx、带
//   BOM 的 csv）列名就是原文（Libellé），不是乱码。全角空格的列名按 UTF-8 读成「\uFFFD@」，按 CP932 是空白列，不计入列数
function isSameHeaderInOtherEncoding(unticked, ticked, readsRowDifferently) {
  const namedCount = (headers) => headers.filter((header) => !/^(?:\uFFFD@)*$/.test(header)).length;
  return sourceTextEncodingOf(unticked.template) === TEXT_ENCODING_UTF8 && mayHaveMisreadHeaders(unticked.template.headers)
    && sourceTextEncodingOf(ticked.template) === TEXT_ENCODING_CP932
    && namedCount(ticked.expectedHeaders) >= namedCount(unticked.expectedHeaders)
    && ticked.headerRows.some((rowNumber) => unticked.headerRows.includes(rowNumber) && readsRowDifferently(rowNumber));
}

function isAsciiText(value) {
  return /^[\x00-\x7F]*$/.test(value);
}

// 同一份 csv 按两种编码读出的行（都保留空行）：在按 UTF-8 读出的行里找到模板的乱码列名，取按 CP932 读出的同一行、同一段列。
//   换编码不改变分行与分列，所以位置能对上。返回改正后的整组列名；这份文件里没有模板的乱码列名时为 null
function resolveDecodedHeaders(template, { garbledRows, decodedRows }) {
  const located = locateTemplateHeaders(garbledRows, template);
  if (!located) return null;
  const headers = template.headers.map((header) => normalizeCell(header));
  const garbledRow = garbledRows[located.rowIndex];
  const decodedRow = decodedRows[located.rowIndex] || [];
  located.headerIndexes.forEach((headerIndex, offset) => {
    const columnIndex = located.columnIndex + offset;
    // 「模板表头字段不固定」的变动列在这份文件里可能是别的文字：列名本来就正常的保留，是乱码的才换成这份文件里的。没有读不出的字、
    //   只是可能读错的（±），这份文件的这一格按两种编码读出来不同才算
    const header = headers[headerIndex];
    const [garbled, decoded] = [garbledRow, decodedRow].map((row) => normalizeCell(row[columnIndex]));
    if (garbled === header || hasReplacementCharacter(header) || (mayBeMisread(header) && garbled !== decoded)) headers[headerIndex] = decoded;
  });
  return headers;
}

// 乱码列名 → 正确列名，按位置对应。写入前由主进程按新旧两组列名重算，界面传来的对照不作数：列数要相同，纯英文数字的列名不变，
//   改正后的列名里不能还有读不出的字；不满足、或没有要改的列名时返回 null。
//   renames：[{ from, to, column }]，改了的列名，column 从 1 起；几列的乱码相同时只列最左一列（生成账单按列名取最左一列）；正确的列名是
//     空白（原来只有全角空格）的不列，引用它的映射留作失效引用，由用户改选。
//   references：[{ from, to }]，引用这些列名的映射、规则怎样跟着改。⚠️ 资金口径：改正后与左边某一列同名的（「金額」与末尾带全角空格的
//     「金額　」），按列名只能取到左边那一列，所以引用改成「金額（第 3 列）」：新列名里没有它，留作失效引用拦住生成，由用户改选，不能悄悄
//     换成左边那一列。列名本来就正常、没有改动的那一列也是这样。
//   duplicates：[{ to, columns, names }]，乱码相同、正确列名却不同的各列，引用都改到最左一列的 to，请用户核对。
//   merged：[{ to, columns }]，原来的列名不同、改正后相同的各列。
function buildHeaderRenames(expectedHeaders, headers) {
  const previous = (Array.isArray(expectedHeaders) ? expectedHeaders : []).map((header) => normalizeCell(header));
  const next = (Array.isArray(headers) ? headers : []).map((header) => normalizeCell(header));
  while (next.length < previous.length) next.push('');
  if (!previous.length || previous.length !== next.length || hasGarbledHeaders(next)) return null;
  if (previous.some((from, index) => isAsciiText(from) && from !== next[index])) return null;
  const columnsByName = new Map();
  previous.forEach((from, index) => {
    if (from === '') return;
    if (!columnsByName.has(from)) columnsByName.set(from, []);
    columnsByName.get(from).push(index);
  });
  const renames = [];
  const references = [];
  const duplicates = [];
  columnsByName.forEach((indexes, from) => {
    const to = next[indexes[0]];
    if (to === '') return;
    const column = indexes[0] + 1;
    const isLeftmost = next.indexOf(to) === indexes[0];
    if (from !== to) renames.push({ from, to, column });
    if (from !== to || !isLeftmost) references.push({ from, to: isLeftmost ? to : `${to}（第 ${column} 列）` });
    const names = indexes.map((index) => next[index]);
    if (new Set(names).size > 1) duplicates.push({ to, columns: indexes.map((index) => index + 1), names });
  });
  const merged = [...new Set(next)].filter((name) => name !== '').flatMap((to) => {
    const indexes = next.flatMap((name, index) => (name === to ? [index] : []));
    return new Set(indexes.map((index) => previous[index])).size > 1 ? [{ to, columns: indexes.map((index) => index + 1) }] : [];
  });
  return renames.length ? { renames, references, duplicates, merged } : null;
}

// 条件读的那一列、表头以下的各格：{ rowNumber, garbled, decoded }。garbledRows、decodedRows 是同一份账单按 UTF-8、CP932 读出的行，
//   不受编码影响的（xlsx、改用 UTF-8 的 csv）两者相同。与生成时一样：同名列取最左一列，csv 的 ="…" 取其中的文字。
//   找不到表头或这一列时为空数组，随后的读取会报出原因
function collectRuleColumnCells(template, column, { garbledRows, decodedRows }) {
  const located = locateTemplateHeaders(decodedRows, template);
  const offset = located ? located.headerIndexes.findIndex((headerIndex) => normalizeCell(template.headers[headerIndex]) === column) : -1;
  if (offset < 0) return [];
  const columnIndex = located.columnIndex + offset;
  const textAt = (rows, rowIndex) => {
    const displayText = rows.displayText && rows.displayText[rowIndex];
    return normalizeCell(displayText && displayText.has(columnIndex) ? displayText.get(columnIndex) : (rows[rowIndex] || [])[columnIndex]);
  };
  const cells = [];
  for (let rowIndex = located.rowIndex + 1; rowIndex < decodedRows.length; rowIndex += 1) {
    cells.push({ rowNumber: rowIndex + 1, garbled: textAt(garbledRows, rowIndex), decoded: textAt(decodedRows, rowIndex) });
  }
  return cells;
}

// 文字里乱码的部分换成按 CP932 应有的文字（ż → ﾅｼ）；三字节以上的字（中日文）不会是乱码，原样保留
function restoreMisreadText(text) {
  return text.replace(/[\u0000-\u07FF]+/g, (part) => decodeCsvBytes(Buffer.from(part), TEXT_ENCODING_CP932).text);
}

// 条件值与一格的比较，与 row-filter-rules.js、normalizers.js matchAmountSplitConditionValue 口径相同；「不包含」「不等于」看它否定的那一半
const isEqualText = (cell, text) => cell === text;
const includesText = (cell, text) => cell.includes(text);
const RULE_VALUE_COMPARERS = new Map([
  ['包含', includesText], ['不包含', includesText], ['开头为', (cell, text) => cell.startsWith(text)]
]);

// 条件值是不是照着乱码填的：这一列按 UTF-8 读对得上、按 CP932 读就没有对得上的，或账单里有的是它按 CP932 应有的文字；勾选后规则不起作用。
//   ⚠️ 资金口径：只看条件实际读的那一列；正确的读法里本来就有对得上的（±），是正常文字，不能拦。
//   rule：{ field（条件值）, column, op }，op 为空的是发生额规则（全等或正则），见 template-header-update.js collectRuleValues。
//   返回第一处 { rowNumber, text }，text 是正确的文字（条件值只截到半个字时，为那一格的全部文字）；不是乱码时为 null
function findMisreadRuleValue({ field: value, column, op }, template, rows) {
  // 正则写法（/…/）整条不会出现在账单里，逐个核对其中可能是乱码的字
  const isRegex = op === '' && isRegexLiteral(value);
  const texts = isRegex ? [...new Set(value.match(/[\u0080-\u07FF]/g))] : [value];
  const matches = isRegex ? includesText : RULE_VALUE_COMPARERS.get(op) || isEqualText;
  const cells = collectRuleColumnCells(template, column, rows);
  for (const text of texts) {
    if (cells.some(({ decoded }) => matches(decoded, text))) continue;
    const restored = restoreMisreadText(text);
    const found = cells.find(({ garbled, decoded }) => matches(garbled, text) || matches(decoded, restored));
    if (found) return { rowNumber: found.rowNumber, text: found.decoded.includes(restored) ? restored : found.decoded };
  }
  return null;
}

module.exports = {
  buildHeaderRenames,
  createEncodingHintError,
  createHeadersEncodingStaleError,
  describeGarbledHeadersHint,
  describeUndecodableTextFiles,
  findMisreadRuleValue,
  hasGarbledHeaders,
  hasTemplateHeaders,
  isSameHeaderInOtherEncoding,
  mayHaveMisreadHeaders,
  needsHeaderEncodingFix,
  resolveDecodedHeaders,
  sourceTextEncodingOf
};
