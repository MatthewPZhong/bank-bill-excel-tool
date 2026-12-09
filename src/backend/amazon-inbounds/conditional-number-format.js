'use strict';

// Amazon Inbounds单管理：xlsx 的条件格式可以给满足条件的数值换数字格式（如 123 显示成 000123），公共读取器只给出单元格自身的格式。
//   标识列出现数值单元格时，按工作表的条件格式再核对这些单元格：落在会改数字格式的条件格式里、或条件格式核对不了的，Excel 里看到的
//   不一定是读到的值，由调用方拒绝（release/v3.2.26 集成审查第 3 轮）。判定口径与网银账单查重、余额校验相同
//   （file-service/readers.js 的 conditionalNumberFormatAreas），这里只负责取出它要的两份 XML：
//   - 工作表 XML 只留 sheetData 之外的部分（条件格式在 sheetData 之后），行数据不进内存；
//   - 样式表按 workbook 关系找到后整份读取（受公共读取器的元数据上限约束）。

const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { conditionalNumberFormatAreas } = require('../file-service/readers');
const { openZipEntryReadStream, openZipWithEntries, WORKBOOK_RELS_ENTRY_NAME } = require('../xlsx/zip-reader');
const {
  TOOLBOX_XLSX_METADATA_LIMITS,
  findRelationshipEntry,
  parseWorkbookRelationships,
  readToolboxMetadataEntryAsString
} = require('../xlsx/workbook-parts');

// sheetData 前后两部分各自的上限（字符数）。超出时不再读，按条件格式无法确认处理。
const MAX_KEPT_SHEET_TEXT = 16 * 1024 * 1024;
// 找 sheetData 结束标签时跨分片保留的长度
const CLOSING_TAG_CARRY = 256;
// sheetData 开始标签的最大长度：在前面已找过的部分里只回退这么多再找，不必每来一个分片都从头找
const OPENING_TAG_CARRY = 4096;
const SHEET_DATA_OPEN = /<(?:[\w.-]+:)?sheetData\b(?:[^>"']|"[^"]*"|'[^']*')*?(\/)?>/g;
const SHEET_DATA_CLOSE = /<\/(?:[\w.-]+:)?sheetData\s*>/;

function closeZip(zip) {
  if (zip.reader.closed) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => { zip.off('close', done); zip.off('error', failed); };
    const done = () => { cleanup(); resolve(); };
    const failed = (error) => { cleanup(); reject(error); };
    zip.once('close', done);
    zip.once('error', failed);
    try { zip.close(); } catch (error) { failed(error); }
  });
}

// 工作表 XML 去掉行数据：sheetData 之前的部分 + <sheetData/> + sheetData 之后的部分。找不到 sheetData、或保留的部分超出上限时返回 null。
function readSheetXmlWithoutRows(zip, entry) {
  return new Promise((resolve, reject) => {
    openZipEntryReadStream(zip, entry, (openError, stream) => {
      if (openError) {
        reject(openError);
        return;
      }
      const decoder = new StringDecoder('utf8');
      let phase = 'head';
      let pending = '';
      let searchedHead = 0;
      let head = '';
      let tail = '';
      let settled = false;
      const settle = (error, value) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve(value);
      };
      const stop = () => {
        settle(null, null);
        stream.destroy();
      };
      const feed = (text) => {
        pending += text;
        if (phase === 'head') {
          SHEET_DATA_OPEN.lastIndex = Math.max(0, searchedHead - OPENING_TAG_CARRY);
          const open = SHEET_DATA_OPEN.exec(pending);
          if (!open) {
            searchedHead = pending.length;
            if (pending.length > MAX_KEPT_SHEET_TEXT) stop();
            return;
          }
          head = pending.slice(0, open.index);
          pending = pending.slice(open.index + open[0].length);
          phase = open[1] ? 'tail' : 'rows';
        }
        if (phase === 'rows') {
          const close = SHEET_DATA_CLOSE.exec(pending);
          if (!close) {
            pending = pending.slice(-CLOSING_TAG_CARRY);
            return;
          }
          pending = pending.slice(close.index + close[0].length);
          phase = 'tail';
        }
        tail += pending;
        pending = '';
        if (tail.length > MAX_KEPT_SHEET_TEXT) stop();
      };
      stream.on('data', (chunk) => {
        if (!settled) feed(decoder.write(chunk));
      });
      stream.on('end', () => {
        if (settled) return;
        feed(decoder.end());
        if (settled) return;
        settle(null, phase === 'tail' ? `${head}<sheetData/>${tail}` : null);
      });
      stream.on('error', (error) => settle(error));
    });
  });
}

// 返回 cells（[{ rowNumber（从 1 起）, column（从 0 起） }]）中显示内容无法确认的那些；条件格式整体核对不了时 uncertain 为 true、全部返回。
async function findConditionalNumberFormatCells(filePath, sheetEntryPath, cells) {
  if (!cells.length) return { cells: [], uncertain: false };
  const sourceFile = path.basename(filePath);
  let opened = null;
  let areas = null;
  try {
    opened = await openZipWithEntries(sourceFile, filePath, { rejectDuplicateEntries: true });
    const { zip, entries } = opened;
    const sheetEntry = entries.get(sheetEntryPath);
    const relsEntry = entries.get(WORKBOOK_RELS_ENTRY_NAME);
    if (sheetEntry && relsEntry) {
      const relationships = parseWorkbookRelationships(await readToolboxMetadataEntryAsString(zip, relsEntry, {
        sourceFile, partName: 'workbook.xml.rels', limitBytes: TOOLBOX_XLSX_METADATA_LIMITS.relationships
      }));
      const stylesEntry = findRelationshipEntry(entries, relationships, 'styles', 'xl/styles.xml', { sourceFile, relationshipLabel: 'styles' });
      const stylesText = stylesEntry
        ? await readToolboxMetadataEntryAsString(zip, stylesEntry, { sourceFile, partName: 'styles.xml', limitBytes: TOOLBOX_XLSX_METADATA_LIMITS.styles })
        : '';
      const sheetText = await readSheetXmlWithoutRows(zip, sheetEntry);
      if (sheetText !== null) {
        // 判定函数按读取库的工作簿结构取样式表：只给它样式表这一份
        const stylesPath = stylesEntry ? stylesEntry.fileName : '';
        const workbook = stylesPath
          ? { files: { [stylesPath]: { content: Buffer.from(stylesText, 'utf8') } }, Directory: { style: stylesPath } }
          : { files: {}, Directory: {} };
        areas = conditionalNumberFormatAreas(workbook, sheetText);
      }
    }
  } catch (_error) {
    // 读不出来就按核对不了处理：调用方只拒绝这些数值标识，不影响其余判断
    areas = null;
  } finally {
    if (opened) {
      try { await closeZip(opened.zip); } catch (_error) { /* 只读，句柄由进程收回 */ }
    }
  }
  if (areas === null) return { cells: cells.slice(), uncertain: true };
  const covered = cells.filter(({ rowNumber, column }) => areas.some((area) => !area || (
    area.s.r <= rowNumber - 1 && rowNumber - 1 <= area.e.r && area.s.c <= column && column <= area.e.c
  )));
  return { cells: covered, uncertain: false };
}

module.exports = {
  findConditionalNumberFormatCells
};
