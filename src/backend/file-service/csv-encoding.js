'use strict';

// v3.2.38「原始账单为CP932 编码」：把 csv 的字节解成文字，纯函数，不读文件。
//   spec：changes/v3.2.38/feat/statement-cp932-source/spec.md §3.1

const { isUtf8 } = require('node:buffer');

const TEXT_ENCODING_UTF8 = 'utf-8';
const TEXT_ENCODING_CP932 = 'cp932';
// WHATWG 的 shift_jis 就是 Windows-31J（CP932）；运行环境不认 cp932 这个标签
const CP932_DECODER_LABEL = 'shift_jis';
// 解码时读不出的字节换成的字符。严格按 CP932 解出的文字不会有它
const REPLACEMENT_CHARACTER = '\uFFFD';

function hasReplacementCharacter(value) {
  return typeof value === 'string' && value.includes(REPLACEMENT_CHARACTER);
}

// 可能是按 UTF-8 读错的文字：有读不出的字；或者英文数字以外的字都只有二字节，两个半角片假名连在一起可能恰好是合法的 UTF-8，
//   没有替换字符（ﾅｼ 读成 ż）。后一种也可能就是原文（±、é），要对着账单才能确定
function mayBeMisread(value) {
  return hasReplacementCharacter(value) || (/[\u0080-\u07FF]/.test(value) && !/[\u0800-\uFFFF]/.test(value));
}

// 整份是合法的 UTF-8，且含三字节以上的字符（中日文等）。只有二字节字符时不算：CP932 的两个半角片假名连在一起
//   可能恰好是合法的二字节 UTF-8（0xC2 0xB1，CP932 是 ﾂｱ，UTF-8 是 ±）
function isUtf8WithWideCharacters(body) {
  if (!isUtf8(body)) return false;
  for (let index = 0; index < body.length; index += 1) {
    if (body[index] >= 0xE0) return true;
  }
  return false;
}

function decodeCp932(body) {
  try {
    return { text: new TextDecoder(CP932_DECODER_LABEL, { fatal: true }).decode(body), encoding: TEXT_ENCODING_CP932, lossy: false };
  } catch (error) {
    // 内存、长度类错误照旧上抛，不当成编码不对
    if (!error || error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw error;
    return { text: new TextDecoder(CP932_DECODER_LABEL).decode(body), encoding: TEXT_ENCODING_CP932, lossy: true };
  }
}

// 返回 { text, encoding, lossy }；encoding：实际用的编码；lossy：有读不出的字节，text 里对应的位置是替换字符。
//   textEncoding 不是 cp932 时一律按 UTF-8，文字与 v3.2.37 相同；是 cp932 时先认 UTF-8，其余按 CP932
function decodeCsvBytes(raw, textEncoding = TEXT_ENCODING_UTF8) {
  const hasBom = raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF;
  const body = hasBom ? raw.subarray(3) : raw;
  if (textEncoding === TEXT_ENCODING_CP932 && !hasBom && !isUtf8WithWideCharacters(body)) return decodeCp932(body);
  return { text: body.toString('utf-8'), encoding: TEXT_ENCODING_UTF8, lossy: !isUtf8(body) };
}

// 有读不出的文字的行号（从 1 起）；rows 须保留空行，才与 Excel 的行号一致
function findUndecodableRowNumbers(rows) {
  const rowNumbers = [];
  (Array.isArray(rows) ? rows : []).forEach((row, index) => {
    if (Array.isArray(row) && row.some(hasReplacementCharacter)) rowNumbers.push(index + 1);
  });
  return rowNumbers;
}

module.exports = {
  REPLACEMENT_CHARACTER,
  TEXT_ENCODING_CP932,
  TEXT_ENCODING_UTF8,
  decodeCsvBytes,
  findUndecodableRowNumbers,
  hasReplacementCharacter,
  mayBeMisread
};
