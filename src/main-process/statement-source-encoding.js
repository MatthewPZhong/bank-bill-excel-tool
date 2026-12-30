'use strict';

// v3.2.38「原始账单为CP932 编码」：模板按哪种编码读 csv、列名是不是还是乱码、按列位置对出正确的列名。
//   纯函数，不读写数据库与文件。spec：changes/v3.2.38/feat/statement-cp932-source/spec.md

const { SOURCE_CP932_MAPPING_FIELD } = require('../backend/database/utils');
const { FileValidationError, buildExpectedHeaderCandidates, normalizeCell } = require('../backend/file-service/common');
const { TEXT_ENCODING_CP932, TEXT_ENCODING_UTF8, hasReplacementCharacter } = require('../backend/file-service/csv-encoding');
const { findHeaderMatchPosition } = require('../backend/file-service/readers');
const { buildExpectedSourceHeaders } = require('../backend/file-service/variable-headers');

function sourceTextEncodingOf(template) {
  return template && template.sourceCp932Enabled === true ? TEXT_ENCODING_CP932 : TEXT_ENCODING_UTF8;
}

function hasGarbledHeaders(headers) {
  return (Array.isArray(headers) ? headers : []).some(hasReplacementCharacter);
}

// 已勾选、列名还是乱码：勾选前按 UTF-8 读出来的列名，与按 CP932 读出的账单对不上，要先改正列名
function needsHeaderEncodingFix(template) {
  return sourceTextEncodingOf(template) === TEXT_ENCODING_CP932 && hasGarbledHeaders(template.headers);
}

function createHeadersEncodingStaleError(template) {
  const message = `模板「${template.name}」的列名还是乱码，不能导入账单。请到模板管理点【更新】，选一份该银行的原始 csv 账单改正列名`;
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

// 【导入模板】【导入子模板】成功提示的后半句：列名按 UTF-8 读出来有读不出的文字时，写明去哪里勾选；没有时为 ''
function describeGarbledHeadersHint(headers) {
  return hasGarbledHeaders(headers)
    ? `。列名里有读不出的文字，日文账单请先在映射关系管理的「个性化映射设置」里勾选「${SOURCE_CP932_MAPPING_FIELD}」并保存，再按提示改正列名`
    : '';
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

function hasTemplateHeaders(rows, template) {
  return locateTemplateHeaders(rows, template) !== null;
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
  const decodedRow = decodedRows[located.rowIndex] || [];
  located.headerIndexes.forEach((headerIndex, offset) => {
    // 纯英文数字的列名不受编码影响：「模板表头字段不固定」的变动列在这份文件里可能是别的文字，保留模板原来的列名
    if (!isAsciiText(headers[headerIndex])) headers[headerIndex] = normalizeCell(decodedRow[located.columnIndex + offset]);
  });
  return headers;
}

// 乱码列名 → 正确列名，按位置对应。写入前由主进程按新旧两组列名重算，界面传来的对照不作数：列数要相同，纯英文数字的列名不变，
//   改正后的列名里不能还有读不出的字；不满足时返回 null。
//   renames：[{ from, to, column }]，column 从 1 起；几列的乱码相同时只列最左一列（生成账单按列名取最左一列）；正确的列名是空白
//     （原来只有全角空格）的不列，引用它的映射留作失效引用，由用户改选。
//   duplicates：[{ to, columns, names }]，乱码相同、正确列名却不同的各列，引用都改到最左一列的 to，请用户核对
function buildHeaderRenames(expectedHeaders, headers) {
  const previous = (Array.isArray(expectedHeaders) ? expectedHeaders : []).map((header) => normalizeCell(header));
  const next = (Array.isArray(headers) ? headers : []).map((header) => normalizeCell(header));
  while (next.length < previous.length) next.push('');
  if (!previous.length || previous.length !== next.length || hasGarbledHeaders(next)) return null;
  if (previous.some((from, index) => isAsciiText(from) && from !== next[index])) return null;
  const columnsByName = new Map();
  previous.forEach((from, index) => {
    if (isAsciiText(from)) return;
    if (!columnsByName.has(from)) columnsByName.set(from, []);
    columnsByName.get(from).push(index);
  });
  const renames = [];
  const duplicates = [];
  columnsByName.forEach((indexes, from) => {
    const to = next[indexes[0]];
    if (to !== '' && from !== to) renames.push({ from, to, column: indexes[0] + 1 });
    const names = indexes.map((index) => next[index]);
    if (to !== '' && new Set(names).size > 1) duplicates.push({ to, columns: indexes.map((index) => index + 1), names });
  });
  return renames.length ? { renames, duplicates } : null;
}

module.exports = {
  buildHeaderRenames,
  createEncodingHintError,
  createHeadersEncodingStaleError,
  describeGarbledHeadersHint,
  hasGarbledHeaders,
  hasTemplateHeaders,
  needsHeaderEncodingFix,
  resolveDecodedHeaders,
  sourceTextEncodingOf
};
