'use strict';

// 直接拼出工作表一行的 XML，文字与 ExcelJS 4.4.0 流式写出（RowXform、CellXform）逐字符相同，省去逐格建对象。
//   只支持写出器会给出的几种值：文本、数字、布尔、{ error }、空值；其余类型 cellBodyXml 返回 null，由调用方改走 ExcelJS。

// 同 ExcelJS 的 xmlEncode：五个标记字符写成实体，XML 不允许的控制字符与 DEL 去掉，制表符、换行、回车照写。
//   本目录不依赖 ExcelJS，所以在这里另写一份，由单测与它逐字符对照。绝大多数文字不需要转义，先判断再替换。
// eslint-disable-next-line no-control-regex
const ENCODED_CHARACTERS = /[<>&'"\x7f\x00-\x08\x0b\x0c\x0e-\x1f]/g;
const NEEDS_ENCODING = new RegExp(ENCODED_CHARACTERS.source);
const XML_ENTITIES = Object.freeze({ '"': '&quot;', '&': '&amp;', "'": '&apos;', '<': '&lt;', '>': '&gt;' });
const encodeCharacter = (character) => XML_ENTITIES[character] || '';

function xmlEncode(text) {
  return NEEDS_ENCODING.test(text) ? text.replace(ENCODED_CHARACTERS, encodeCharacter) : text;
}

// ExcelJS 对空值只在有样式时写出一个自闭合单元格；用空串代表它。
const EMPTY_CELL_BODY = '';
const cachedColumnLetters = [''];

function columnLetters(columnNumber) {
  const cached = cachedColumnLetters[columnNumber];
  if (cached !== undefined) return cached;
  let value = columnNumber;
  let letters = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    value = Math.floor((value - 1) / 26);
  }
  cachedColumnLetters[columnNumber] = letters;
  return letters;
}

// 一格里与行号、样式编号都无关的部分：从样式属性的结束引号写到 </c>。同一行写进多个输出文件时只算一次。
function cellBodyXml(value) {
  if (value === null || value === undefined) return EMPTY_CELL_BODY;
  switch (typeof value) {
    case 'string':
      return `" t="str"><v>${xmlEncode(value)}</v></c>`;
    case 'number':
      return `"><v>${value}</v></c>`;
    case 'boolean':
      return `" t="b"><v>${value ? '1' : '0'}</v></c>`;
    default:
      return typeof value.error === 'string' && value.error !== '' && Object.keys(value).length === 1
        ? `" t="e"><v>${xmlEncode(value.error)}</v></c>`
        : null;
  }
}

/**
 * 拼出一行。
 * row：{ columns（从 1 起、严格递增）, bodies（cellBodyXml 的结果）, hasValues, height, hidden, outlineLevel }；
 * styleIds：各格的样式编号（0 表示没有）；rowStyleId：行样式编号。
 * 既没有内容、也没有行高的行（hasValues 与 height 都为假），ExcelJS 不写出、也不登记样式，行号照样占用；由调用方跳过。
 */
function renderRowXml(row, rowNumber, rowStyleId, styleIds) {
  const { columns, bodies } = row;
  const count = columns.length;
  let xml = `<row r="${rowNumber}"`;
  if (row.height) xml += ` ht="${row.height}" customHeight="1"`;
  if (row.hidden) xml += ' hidden="1"';
  if (count > 0) xml += ` spans="${columns[0]}:${columns[count - 1]}"`;
  if (rowStyleId) xml += ` s="${rowStyleId}" customFormat="1"`;
  xml += ' x14ac:dyDescent="0.25"';
  // 工作表的 outlineLevelRow 恒为 0，ExcelJS 因此把每个有分级的行都标成折叠。
  if (row.outlineLevel) xml += ` outlineLevel="${row.outlineLevel}" collapsed="1"`;
  let cells = '';
  for (let index = 0; index < count; index += 1) {
    const body = bodies[index];
    const styleId = styleIds[index];
    if (body !== EMPTY_CELL_BODY) {
      cells += styleId
        ? `<c r="${columnLetters(columns[index])}${rowNumber}" s="${styleId}${body}`
        : `<c r="${columnLetters(columns[index])}${rowNumber}${body}`;
    } else if (styleId) {
      cells += `<c r="${columnLetters(columns[index])}${rowNumber}" s="${styleId}"/>`;
    }
  }
  return cells === '' ? `${xml}/>` : `${xml}>${cells}</row>`;
}

module.exports = { EMPTY_CELL_BODY, cellBodyXml, columnLetters, renderRowXml, xmlEncode };
