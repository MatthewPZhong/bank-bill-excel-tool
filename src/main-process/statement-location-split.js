'use strict';

// v3.2.31「不同地区共用该模板」：生成前把一组文件条目按各行账号所属地区拆开，每个地区各自成组输出（明细、余额各一份，
//   余额归该地区）。纯函数，账号属于哪个地区由调用方的 locate 给出。
//   - 只有会进入明细的行（收入或支出不为 0）决定有哪些地区；收支都为空或 0 的行跟随同一文件里前一笔交易，不单独成组。
//   - 查不到地区的交易留在原地区，由生成前核对（assertRowCurrenciesFromContent）整批拦下，不会记到原地区名下。
//   - 会话里始终保存拆分前的条目：拆出的条目带 splitSource 指回原条目，重新生成时按当时的账户表与勾选重新拆。

const { isZeroOrBlankAmount } = require('../backend/file-service/normalizers');
const { cloneRowsWithMetadata, dropSupersededPendingBillRows, listDroppedSourceRows } = require('./statement-session');

function normalizeText(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

const locationKey = (location) => normalizeText(location).normalize('NFC').toLowerCase();

// v3.2.35「存在Pending账单」：拆分账单第一行没有金额时的占位行（file-service.js buildPendingBillLeadRow），只用来认定是哪一笔
function isPendingBillPlaceholder(detailRows, index) {
  const meta = Array.isArray(detailRows.rowMetas) ? detailRows.rowMetas[index] : null;
  return Boolean(meta && meta.pendingBill && meta.pendingBill.placeholder);
}

// 返回各数据行的地区（与 detailRows.slice(1) 同序）；没有交易的文件全部为 ''。null 为不带上的占位行：它的账户属于这份文件里
//   没有交易的另一个地区，跟着别的行走会认错是哪一笔
function resolveRowLocations(detailRows, { homeLocation, locate }) {
  const header = Array.isArray(detailRows[0]) ? detailRows[0] : [];
  const indexOf = (field) => header.findIndex((name) => normalizeText(name) === field);
  const merchantIdIndex = indexOf('MerchantId');
  const currencyIndex = indexOf('Currency');
  const creditIndex = indexOf('Credit Amount');
  const debitIndex = indexOf('Debit Amount');
  let previous = '';
  const isPlaceholder = (index) => isPendingBillPlaceholder(detailRows, index);
  const ownLocation = (cells) => locate(
    merchantIdIndex < 0 ? '' : normalizeText(cells[merchantIdIndex]),
    currencyIndex < 0 ? '' : normalizeText(cells[currencyIndex])
  );
  const locations = detailRows.slice(1).map((row, index) => {
    const cells = Array.isArray(row) ? row : [];
    if (isPlaceholder(index)) return ownLocation(cells);
    const skipped = creditIndex >= 0 && debitIndex >= 0
      && isZeroOrBlankAmount(cells[creditIndex]) && isZeroOrBlankAmount(cells[debitIndex]);
    if (skipped) return previous;
    previous = ownLocation(cells) || homeLocation;
    return previous;
  });
  const present = new Set(locations.filter((location, index) => location !== '' && !isPlaceholder(index)));
  const first = locations.find((location, index) => location !== '' && !isPlaceholder(index)) || '';
  return locations.map((location, index) => {
    if (!isPlaceholder(index) || !present.size || present.has(location)) return location || first;
    // 占位行紧跟着同一源行的其他行：查不到自己的地区时随它们走
    return location === '' ? (locations[index + 1] || first) : null;
  });
}

// 源行号 → 提示归哪个地区：「拆分/合并明细账单」一行可以拆到几个地区，按行号的提示只留在其中第一个，不重复也不丢
function resolveIssueLocations(detailRows, rowLocations, present) {
  const result = new Map();
  detailRows.slice(1).forEach((_row, index) => {
    const meta = Array.isArray(detailRows.rowMetas) ? detailRows.rowMetas[index] : null;
    if (!meta || meta.sourceRowNumber === undefined || rowLocations[index] === null) return;
    const known = result.get(meta.sourceRowNumber);
    if (known === undefined || present.indexOf(rowLocations[index]) < present.indexOf(known)) result.set(meta.sourceRowNumber, rowLocations[index]);
  });
  return result;
}

// 取条目里的部分行。文件级的提示与统计只留在第一份（primary），避免同一提示按地区重复；按行号的提示随行走
function pickEntryRows(entry, locations, location, { primary, issueLocations, locate, homeLocation }) {
  const source = entry.detailRows;
  const rows = [source[0]];
  const rowMetas = [];
  source.slice(1).forEach((row, index) => {
    const meta = Array.isArray(source.rowMetas) ? source.rowMetas[index] : null;
    if (locations[index] !== location) return;
    rows.push(row);
    rowMetas.push(meta);
  });
  Object.keys(source).forEach((key) => {
    if (/^\d+$/.test(key) || key === 'rowMetas' || key === 'issues' || key === 'singleDateFilter') return;
    const fileLevel = /Stats$|^crossSheetBackfill|^skippedRows$|^simultaneousRows$/.test(key);
    if (!fileLevel || primary) rows[key] = source[key];
  });
  if (Array.isArray(source.rowMetas)) rows.rowMetas = rowMetas;
  if (Array.isArray(source.issues)) {
    rows.issues = source.issues.filter((issue) => (
      issue && issueLocations.has(issue.rowNumber) ? issueLocations.get(issue.rowNumber) === location : primary
    ));
  }
  if (Number.isInteger(source.sourceDataRowCount)) {
    Object.defineProperty(rows, 'sourceDataRowCount', {
      value: source.sourceDataRowCount, enumerable: false, writable: true, configurable: true
    });
  }
  // 去掉的旧日期明细按账号归到各自地区
  if (source.singleDateFilter) {
    rows.singleDateFilter = {
      ...source.singleDateFilter,
      droppedRows: (source.singleDateFilter.droppedRows || []).filter((row) => {
        const located = locate(normalizeText(row.merchantId), normalizeText(row.currency)) || homeLocation;
        return locationKey(located) === locationKey(location) || (primary && !locations.includes(located));
      })
    };
  }
  return { ...entry, detailRows: rows };
}

// entries：同一归属（普通模板或渠道）的条目；locations：[原地区, ...共用地区]；locate(merchantId, currency) → 地区（locations 之一）
//   或 ''。返回 [{ location, entries }]，按 locations 的顺序，只含有行的地区；没有任何交易时全部归原地区
function splitEntriesByLocation({ entries: sourceEntries, locations, locate }) {
  const homeLocation = locations[0];
  const entries = dropSupersededPendingBillRows(sourceEntries);
  const cache = new Map();
  const cachedLocate = (merchantId, currency) => {
    const key = JSON.stringify([merchantId, currency]);
    if (!cache.has(key)) cache.set(key, locate(merchantId, currency) || '');
    return cache.get(key);
  };
  const groupFilePaths = new Set(entries.map((entry) => entry && entry.filePath));
  const rowLocations = entries.map((entry) => (
    entry && Array.isArray(entry.detailRows) ? resolveRowLocations(entry.detailRows, { homeLocation, locate: cachedLocate }) : []
  ));
  const fallback = rowLocations.flatMap((items) => items.slice(0, 1)).find(Boolean) || homeLocation;
  const byLocation = new Map(locations.map((location) => [location, []]));
  const piecesByLocation = new Map(locations.map((location) => [location, new Map()])); // 各地区分到的：原条目 → 拆出的条目
  const addPiece = (location, entry, piece) => {
    byLocation.get(location).push(piece);
    piecesByLocation.get(location).set(entry, piece);
  };
  entries.forEach((entry, index) => {
    const present = locations.filter((location) => rowLocations[index].includes(location));
    if (!present.length) {
      addPiece(fallback, entry, { ...entry, splitSource: sourceEntries[index] });
      return;
    }
    const issueLocations = resolveIssueLocations(entry.detailRows, rowLocations[index], present);
    present.forEach((location, order) => {
      const piece = pickEntryRows(entry, rowLocations[index], location, { primary: order === 0, issueLocations, locate: cachedLocate, homeLocation });
      // 旧日期明细所依据的另一个文件：在拆分前的整组里核对，都在时不再按地区核对（那个文件可能没有本地区的行）
      piece.splitSource = sourceEntries[index];
      const info = piece.detailRows.singleDateFilter;
      if (info && Array.isArray(info.keptInFilePaths) && info.keptInFilePaths.every((filePath) => groupFilePaths.has(filePath))) {
        piece.detailRows.singleDateFilter = { ...info, keptInFilePaths: [] };
      }
      addPiece(location, entry, piece);
    });
  });
  // v3.2.38 ⚠️ 资金口径：处理时去掉的明细（droppedSourceRows）不参与上面的分地区。某份文件在一个地区只有去掉的明细时，那个地区分不到
  //   这份文件，核对当天余额的来源就不知道它有明细没有计入。补给那个地区分到的第一份，同一行在一个地区只留
  //   一次；核对时再按账户、日期取用
  piecesByLocation.forEach((pieces) => {
    const [first] = pieces.values();
    if (!first) return;
    const others = entries.filter((entry) => !pieces.has(entry)).flatMap((entry) => listDroppedSourceRows(entry && entry.detailRows));
    if (!others.length) return;
    // 没有拆开的条目与会话共用明细行，复制一份再补
    if (first.detailRows === (first.splitSource && first.splitSource.detailRows)) first.detailRows = cloneRowsWithMetadata(first.detailRows);
    first.detailRows.droppedSourceRows = listDroppedSourceRows(first.detailRows).concat(others);
  });
  return Array.from(byLocation, ([location, items]) => ({ location, entries: items })).filter((group) => group.entries.length > 0);
}

// 拆分后的条目换回会话要保存的原条目，同一原条目只留一份；没有拆分的条目原样
function restoreSplitEntries(entries) {
  return Array.from(new Set((Array.isArray(entries) ? entries : []).map((entry) => (entry && entry.splitSource) || entry)));
}

module.exports = { resolveRowLocations, restoreSplitEntries, splitEntriesByLocation };
