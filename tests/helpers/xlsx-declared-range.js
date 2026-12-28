'use strict';

// 改写 xlsx 里每张工作表声明的范围（<dimension>），其余内容不动：模拟导出程序追加行后没有更新它的文件（B161 / B382）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const XLSX = require('xlsx');

const DIMENSION = /<dimension ref="([^"]+)"\/>/;

// dimensionOf(原声明范围) 返回新的声明范围；缺省只留首行与第 1 行数据
function rewriteDeclaredRange(filePath, dimensionOf = (declared) => {
  const range = XLSX.utils.decode_range(declared);
  return XLSX.utils.encode_range({ s: range.s, e: { r: range.s.r + 1, c: range.e.c } });
}) {
  const cfb = XLSX.CFB.read(fs.readFileSync(filePath), { type: 'buffer' });
  const entries = cfb.FileIndex.filter((_entry, index) => /xl\/worksheets\/sheet\d+\.xml$/.test(cfb.FullPaths[index]));
  assert.ok(entries.length > 0, '夹具里没有工作表');
  for (const entry of entries) {
    const xml = Buffer.from(entry.content).toString('utf8');
    assert.match(xml, DIMENSION);
    entry.content = Buffer.from(xml.replace(DIMENSION, (_match, declared) => `<dimension ref="${dimensionOf(declared)}"/>`), 'utf8');
    entry.size = entry.content.length;
  }
  fs.writeFileSync(filePath, XLSX.CFB.write(cfb, { type: 'buffer', fileType: 'zip' }));
  return filePath;
}

module.exports = { rewriteDeclaredRange };
