'use strict';

const { isCarryForwardSeedRecord, isOriginalValueSeedMethod } = require('../backend/balance-seed-store');
const { PENDING_BILL_LABEL } = require('../backend/file-service/pending-bill');
const { SINGLE_DATE_FILTER_LABEL } = require('../backend/file-service/single-date-filter');
const { readRowDigest } = require('../backend/file-service/source-row-digests');

// 当天余额由哪些文件算出，再次生成时这次的文件有没有包含它们（v3.2.38，
//   spec：changes/v3.2.38/fix/statement-same-day-balance/spec.md §2、§5）⚠️ 资金口径
//   - 文件信息 { name, sha256, rowDigests } 由 buildMappedRows（trackSourceFile）给出；合并后每行的 rowMetas 带 sourceFile
//     （指向其中一个）与 sourceRowNumber（statement-session.js mergeMappedDetailRows）。
//   - 余额记录里存 [{ name, sha256, rowCount, rowsDigest }]：rowCount、rowsDigest 是该文件里计入当天余额的源行数与各行指纹之和
//     （对 2^64 取模），重启后没有原文件也能在这次的文件里找回这几行。
const SHA256_PREFIX_LENGTH = 32;

// 当天有明细被某个设置去掉、没有计入时，怎样才能计入（弹窗与 Billflow 回执共用）
const UNCOUNTED_ROWS_REMEDIES = Object.freeze({
  [SINGLE_DATE_FILTER_LABEL]: '先在模板里取消勾选',
  [PENDING_BILL_LABEL]: '先在「设置 → 余额管理」删除当天的余额'
});

function sumDigests(digests) {
  return digests.reduce((sum, digest) => BigInt.asUintN(64, sum + digest), 0n);
}

// items：某个账户某一天的明细 [{ sourceFile, sourceRowNumber, creditAmount, debitAmount }]，同一源行可以出现几次（拆分行）；
//   收支都为 0 的不影响余额，不算。返回 Map（文件 → 按行号升序的 [{ rowNumber, digest }]）
function groupRowsByFile(items) {
  const amountsByFile = new Map();
  items.forEach(({ sourceFile, sourceRowNumber, creditAmount, debitAmount }) => {
    if (!creditAmount && !debitAmount) return;
    if (!amountsByFile.has(sourceFile)) amountsByFile.set(sourceFile, new Map());
    const amountsByRow = amountsByFile.get(sourceFile);
    if (!amountsByRow.has(sourceRowNumber)) amountsByRow.set(sourceRowNumber, []);
    amountsByRow.get(sourceRowNumber).push([creditAmount, debitAmount]);
  });
  return new Map(Array.from(amountsByFile, ([file, amountsByRow]) => [
    file,
    Array.from(amountsByRow, ([rowNumber, amounts]) => ({ rowNumber, digest: readRowDigest(file.rowDigests, rowNumber, amounts) }))
      .sort((left, right) => left.rowNumber - right.rowNumber)
  ]));
}

function describeSourceFiles(rowsByFile) {
  return Array.from(rowsByFile, ([file, rows]) => ({
    name: file.name,
    sha256: file.sha256.slice(0, SHA256_PREFIX_LENGTH),
    rowCount: rows.length,
    rowsDigest: sumDigests(rows.map((row) => row.digest)).toString(16).padStart(16, '0')
  }));
}

// rows 里连在一起、与 source 行数和指纹之和都相同的各段，返回起始位置。指纹之和与先后无关，整段倒过来也能认出；
//   首尾相接着找，中间插进一段新交易、原来的行分在两头时也能认出
function findRowRuns(rows, source) {
  const size = rows.length;
  if (source.rowCount > size) return [];
  const target = BigInt(`0x${source.rowsDigest}`);
  let sum = sumDigests(rows.slice(0, source.rowCount).map((row) => row.digest));
  // 正好是全部的行时，从哪里开始都是同一段
  if (source.rowCount === size) return sum === target ? [0] : [];
  const starts = [];
  for (let start = 0; start < size; start += 1) {
    if (sum === target) starts.push(start);
    sum = BigInt.asUintN(64, sum - rows[start].digest + rows[(start + source.rowCount) % size].digest);
  }
  return starts;
}

// 给每个来源各找一段、互不占用同一行，返回找不到的来源。spots：[{ rows, taken }]，taken 为该文件里已归给别的来源的行号。
//   能落的位置少的先放，再按行数从多到少；前一个占了后一个的行时（几笔内容相同的手续费），退回去给前一个换一段。内容相同的几个
//   来源谁在前都一样，只按位置先后放，不逐一试。换来换去白费的行数到上限为止，仍放不下就按找不到处理：宁可多提示一次
const REASSIGN_ROW_LIMIT = 2000000;

function assignRowRuns(sources, spots) {
  const runsOf = new Map(sources.map((source) => [
    source, spots.flatMap((spot) => findRowRuns(spot.rows, source).map((start) => ({ ...spot, start, count: source.rowCount })))
  ]));
  const contentOf = (source) => `${source.rowCount}:${source.rowsDigest}`;
  const pending = sources.filter((source) => runsOf.get(source).length).sort((left, right) => (
    runsOf.get(left).length - runsOf.get(right).length || right.rowCount - left.rowCount || left.rowsDigest.localeCompare(right.rowsDigest)));
  const rowAt = ({ rows, start }, offset) => rows[(start + offset) % rows.length].rowNumber;
  let budget = REASSIGN_ROW_LIMIT;
  const occupy = (run) => {
    if (budget <= 0) return false;
    for (let offset = 0; offset < run.count; offset += 1) {
      if (run.taken.has(rowAt(run, offset))) {
        budget -= offset + 1;
        return false;
      }
    }
    for (let offset = 0; offset < run.count; offset += 1) run.taken.add(rowAt(run, offset));
    return true;
  };
  const release = (run) => {
    for (let offset = 0; offset < run.count; offset += 1) run.taken.delete(rowAt(run, offset));
    budget -= run.count;
  };
  const canPlaceAll = (list) => {
    spots.forEach((spot) => spot.taken.clear());
    const placeFrom = (index, previousRun) => {
      if (index === list.length) return true;
      const runs = runsOf.get(list[index]);
      const isRepeat = index > 0 && contentOf(list[index]) === contentOf(list[index - 1]);
      for (let at = isRepeat ? previousRun + 1 : 0; at < runs.length; at += 1) {
        if (!occupy(runs[at])) continue;
        if (placeFrom(index + 1, at)) return true;
        release(runs[at]);
      }
      return false;
    };
    return placeFrom(0, -1);
  };
  let placed = pending;
  if (!canPlaceAll(pending)) {
    // 放不下全部：逐个加进去，加不进去的才是缺的
    budget = REASSIGN_ROW_LIMIT;
    placed = pending.reduce((list, source) => (canPlaceAll([...list, source]) ? [...list, source] : list), []);
  }
  return sources.filter((source) => !placed.includes(source));
}

// 已有余额的来源里，这次没有包含的那些。importFiles：这次导入的全部文件；usedRows / droppedRows：该账户当天计入余额的、
//   处理时去掉但仍算文件里有的（重复账单过滤、已取消的 Pending 账单）源行，见 groupRowsByFile；uncountedFiles：当天有明细去掉后
//   没有计入的文件，选了这个文件也不算包含。
//   先按文件内容认，再在其余文件当天的行里找；同一个文件、同一行只归给一个来源（两份内容相同的账单各算了一笔时，只给一份不算包含）
function findMissingSources(sources, { importFiles, usedRows, droppedRows, uncountedFiles }) {
  const matchedFiles = new Set();
  const unmatched = sources.filter((source) => {
    const file = importFiles.find((item) => !matchedFiles.has(item) && !uncountedFiles.has(item) && item.sha256.startsWith(source.sha256));
    if (file) matchedFiles.add(file);
    return !file;
  });
  if (!unmatched.length) return [];
  return assignRowRuns(unmatched, importFiles.filter((file) => !matchedFiles.has(file)).flatMap((file) => {
    const taken = new Set();
    const used = usedRows.get(file) || [];
    const dropped = droppedRows.get(file) || [];
    // 先在计入余额的行里找，再连同去掉的一起找
    return [used, ...(dropped.length ? [used.concat(dropped).sort((left, right) => left.rowNumber - right.rowNumber)] : [])]
      .map((rows) => ({ rows, taken }));
  }));
}

// 逐个 账户 + 日期 核对。existingSeeds：余额管理里该银行的记录；seedKeyOf(record) 为 账户 + 日期的键；
//   listDroppedRows()：处理时去掉的行 [{ key, sourceFile, sourceRowNumber, creditAmount, debitAmount, uncounted }]，用到时才取。
//   返回 inspect(key, entries)，entries 为当天各行的 { creditAmount, debitAmount, meta（rowMetas） }：
//   - sourceFiles：写进余额记录的来源；有行说不清来自哪个文件时为 null；
//   - existing：当天已有的工具生成余额（人工录入、余额账单补入的走替换确认，自动结转的那天没有交易，都不看），没有时为 null；
//   - missing：existing 的来源里这次没有包含的；任一边说不清来源时为 null，由调用方比较金额
//   - uncountedFiles：当天有明细去掉后没有计入的文件，按去掉它的设置归拢 [{ setting, fileNames }]（没有 existing 时不看，为空）
function createBalanceSourceCheck({ importFiles, existingSeeds, seedKeyOf, listDroppedRows }) {
  const existingByKey = new Map();
  existingSeeds.forEach((record) => {
    if (isOriginalValueSeedMethod(record.generationMethod) || isCarryForwardSeedRecord(record)) return;
    if (!existingByKey.has(seedKeyOf(record))) existingByKey.set(seedKeyOf(record), record);
  });
  let droppedByKey = null;
  const droppedRowsOf = (key) => {
    if (!droppedByKey) {
      droppedByKey = new Map();
      listDroppedRows().forEach((item) => {
        if (!droppedByKey.has(item.key)) droppedByKey.set(item.key, []);
        droppedByKey.get(item.key).push(item);
      });
    }
    return droppedByKey.get(key) || [];
  };
  return (key, entries) => {
    // 「存在Pending账单」按记录补进来的行（反向明细等）不来自文件
    const fromFiles = entries.filter(({ meta }) => !(meta && meta.pendingBillRecord));
    const traceable = fromFiles.every(({ meta }) => meta && meta.sourceFile && Number.isInteger(meta.sourceRowNumber));
    const usedRows = traceable ? groupRowsByFile(fromFiles.map(({ meta, creditAmount, debitAmount }) => ({
      sourceFile: meta.sourceFile, sourceRowNumber: meta.sourceRowNumber, creditAmount, debitAmount
    }))) : null;
    const existing = existingByKey.get(key) || null;
    const dropped = existing ? droppedRowsOf(key).filter((item) => item.sourceFile) : [];
    const uncountedFiles = new Map(dropped.filter((item) => item.uncounted).map((item) => [item.sourceFile, item.uncounted]));
    const settings = Array.from(new Set(uncountedFiles.values()));
    return {
      sourceFiles: usedRows ? describeSourceFiles(usedRows) : null,
      existing,
      missing: existing && existing.sourceFiles && usedRows
        ? findMissingSources(existing.sourceFiles, {
          importFiles, usedRows, droppedRows: groupRowsByFile(dropped.filter((item) => !item.uncounted)), uncountedFiles
        })
        : null,
      uncountedFiles: settings.map((setting) => ({
        setting, fileNames: Array.from(uncountedFiles).filter(([, item]) => item === setting).map(([file]) => file.name)
      }))
    };
  };
}

module.exports = { UNCOUNTED_ROWS_REMEDIES, createBalanceSourceCheck };
