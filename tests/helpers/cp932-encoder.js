'use strict';

// 生成 CP932（Shift-JIS）字节的测试夹具。Node 只有解码器、没有编码器，这里用 TextDecoder 反查出「文字 → 字节」。
//   表里没有的字直接报错，不悄悄换成问号。

let encodeTable = null;

function buildEncodeTable() {
  const decoder = new TextDecoder('shift_jis', { fatal: true });
  const table = new Map();
  const add = (bytes) => {
    let text;
    try {
      text = decoder.decode(Buffer.from(bytes));
    } catch (_error) {
      return;
    }
    // 同一个字有几种编码时取先遇到的（NEC、IBM 扩展里的重复字）
    if (Array.from(text).length === 1 && !table.has(text)) table.set(text, bytes);
  };
  for (let byte = 0; byte <= 0xFF; byte += 1) add([byte]);
  for (let lead = 0x81; lead <= 0xFC; lead += 1) {
    if (lead > 0x9F && lead < 0xE0) continue;
    for (let trail = 0x40; trail <= 0xFC; trail += 1) if (trail !== 0x7F) add([lead, trail]);
  }
  return table;
}

function encodeCp932(text) {
  if (!encodeTable) encodeTable = buildEncodeTable();
  const bytes = [];
  for (const char of String(text)) {
    const encoded = encodeTable.get(char);
    if (!encoded) throw new Error(`CP932 没有这个字：${char}`);
    bytes.push(...encoded);
  }
  return Buffer.from(bytes);
}

// rows：二维数组；含逗号、引号、换行的格加引号。行尾用 CRLF，与银行导出的 csv 一致
function toCsvText(rows) {
  const quote = (value) => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
  return `${rows.map((row) => row.map((cell) => quote(String(cell ?? ''))).join(',')).join('\r\n')}\r\n`;
}

function encodeCp932Csv(rows) {
  return encodeCp932(toCsvText(rows));
}

module.exports = { encodeCp932, encodeCp932Csv, toCsvText };
