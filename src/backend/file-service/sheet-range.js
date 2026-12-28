'use strict';

const XLSX = require('xlsx');

// v3.2.37（B161）⚠️ 资金口径：xlsx 工作表声明的范围（<dimension>）可能小于实际数据——有的导出程序追加行后不更新它。读取库照样
//   解析范围外的单元格，sheet_to_json 却只按声明的范围取行，范围外的交易会漏掉且不报错；Excel 不看声明的范围，照常显示。

// 有内容的单元格：占位单元格（只有格式、没有缓存结果的公式）与空白文本不算
function hasSheetCellContent(cell) {
  return Boolean(cell) && cell.t !== 'z' && !(cell.t === 's' && String(cell.v ?? '').trim() === '');
}

// 把工作表的有效范围（!ref）扩到包含全部有内容的单元格，直接改写 sheet。返回 { declared, actual }；没有扩展时返回 null。
//   兼容 dense（两种存放方式）与普通工作表结构
function expandSheetRangeToContent(sheet) {
  if (!sheet || !sheet['!ref']) return null;
  const declared = sheet['!ref'];
  const range = XLSX.utils.decode_range(declared);
  let expanded = false;
  const visit = (r, c, cell) => {
    if (r >= range.s.r && r <= range.e.r && c >= range.s.c && c <= range.e.c) return;
    if (!hasSheetCellContent(cell)) return;
    range.s.r = Math.min(range.s.r, r);
    range.e.r = Math.max(range.e.r, r);
    range.s.c = Math.min(range.s.c, c);
    range.e.c = Math.max(range.e.c, c);
    expanded = true;
  };
  const denseRows = Array.isArray(sheet) ? sheet : (Array.isArray(sheet['!data']) ? sheet['!data'] : null);
  if (denseRows) {
    denseRows.forEach((row, r) => {
      if (Array.isArray(row)) row.forEach((cell, c) => visit(r, c, cell));
    });
  } else {
    Object.keys(sheet).forEach((address) => {
      if (address[0] === '!') return;
      const { r, c } = XLSX.utils.decode_cell(address);
      visit(r, c, sheet[address]);
    });
  }
  if (!expanded) return null;
  sheet['!ref'] = XLSX.utils.encode_range(range);
  return { declared, actual: sheet['!ref'] };
}

// 自己读工作表的入口用：读取库打开工作簿后，逐张表扩到实际内容，返回同一个工作簿
function expandWorkbookRanges(workbook) {
  Object.values(workbook.Sheets).forEach((sheet) => expandSheetRangeToContent(sheet));
  return workbook;
}

module.exports = { expandSheetRangeToContent, expandWorkbookRanges, hasSheetCellContent };
