'use strict';

const { isCarryForwardSeedRecord, isOriginalValueSeedMethod } = require('../backend/balance-seed-store');
const { readRowDigest } = require('../backend/file-service/source-row-digests');

// 当天余额由哪些文件算出，再次生成时这次的文件有没有包含它们（v3.2.38，
//   spec：changes/v3.2.38/fix/statement-same-day-balance/spec.md §2、§5）⚠️ 资金口径
//   - 文件信息 { name, sha256, rowDigests } 由 buildMappedRows（trackSourceFile）给出；合并后每行的 rowMetas 带 sourceFile
//     （指向其中一个）与 sourceRowNumber（statement-session.js mergeMappedDetailRows）。
//   - 余额记录里存 [{ name, sha256, rowCount, rowsDigest }]：rowCount、rowsDigest 是该文件里计入当天余额的源行数与各行指纹之和
//     （对 2^64 取模），重启后没有原文件也能在这次的文件里找回这几行。
const SHA256_PREFIX_LENGTH = 32;

function sumDigests(digests) {
  return digests.reduce((sum, digest) => BigInt.asUintN(64, sum + digest), 0n);
}

// items：[{ sourceFile, sourceRowNumber }]，同一源行可以出现几次（拆分行）。返回 Map（文件 → 升序的源行号）
function groupRowsByFile(items) {
  const rowsByFile = new Map();
  items.forEach(({ sourceFile, sourceRowNumber }) => {
    if (!rowsByFile.has(sourceFile)) rowsByFile.set(sourceFile, new Set());
    rowsByFile.get(sourceFile).add(sourceRowNumber);
  });
  return new Map(Array.from(rowsByFile, ([file, rowNumbers]) => [file, Array.from(rowNumbers).sort((left, right) => left - right)]));
}

function describeSourceFiles(rowsByFile) {
  return Array.from(rowsByFile, ([file, rowNumbers]) => ({
    name: file.name,
    sha256: file.sha256.slice(0, SHA256_PREFIX_LENGTH),
    rowCount: rowNumbers.length,
    rowsDigest: sumDigests(rowNumbers.map((rowNumber) => readRowDigest(file.rowDigests, rowNumber))).toString(16).padStart(16, '0')
  }));
}

// rowNumbers 里连在一起、与 source 行数和指纹之和都相同的各段，返回起始位置。指纹之和与先后无关，整段倒过来也能认出；
//   首尾相接着找，中间插进一段新交易、原来的行分在两头时也能认出
function findRowRuns(file, rowNumbers, source) {
  const size = rowNumbers.length;
  if (source.rowCount > size) return [];
  const digests = rowNumbers.map((rowNumber) => readRowDigest(file.rowDigests, rowNumber));
  const target = BigInt(`0x${source.rowsDigest}`);
  let sum = sumDigests(digests.slice(0, source.rowCount));
  // 正好是全部的行时，从哪里开始都是同一段
  if (source.rowCount === size) return sum === target ? [0] : [];
  const starts = [];
  for (let start = 0; start < size; start += 1) {
    if (sum === target) starts.push(start);
    sum = BigInt.asUintN(64, sum - digests[start] + digests[(start + source.rowCount) % size]);
  }
  return starts;
}

// 给每个来源各找一段、互不占用同一行，返回找不到的来源。spots：[{ rowNumbers, taken, findRuns(source) }]，taken 为已归给别的来源的行。
//   前一个来源占了后一个的行时（几笔内容相同的手续费），退回去给前一个换一段；换来换去白费的行数到上限为止，仍放不下就按找不到
//   处理：宁可多提示一次
const REASSIGN_ROW_LIMIT = 2000000;

function assignRowRuns(sources, spots) {
  // 行数多的先放：它能落的位置少
  const pending = sources.slice().sort((left, right) => right.rowCount - left.rowCount);
  const runsOf = new Map(pending.map((source) => [
    source, spots.flatMap((spot) => spot.findRuns(source).map((start) => ({ ...spot, start, count: source.rowCount })))
  ]));
  const rowAt = ({ rowNumbers, start }, offset) => rowNumbers[(start + offset) % rowNumbers.length];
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
  const placeFrom = (index) => index === pending.length || runsOf.get(pending[index]).some((run) => {
    if (!occupy(run)) return false;
    if (placeFrom(index + 1)) return true;
    release(run);
    return false;
  });
  if (pending.every((source) => runsOf.get(source).length) && placeFrom(0)) return [];
  // 放不下全部：逐个放，放不下的就是缺的
  budget = REASSIGN_ROW_LIMIT;
  return pending.filter((source) => !runsOf.get(source).some(occupy));
}

// 已有余额的来源里，这次没有包含的那些。importFiles：这次导入的全部文件；usedRows / droppedRows：该账户当天计入余额的、
//   处理时去掉但仍算文件里有的（重复账单过滤、已取消的 Pending 账单）源行，Map（文件 → 升序的源行号）；filteredFiles：当天有明细
//   被「单一日期文件过滤原始账单」去掉的文件，那些交易没有计入，选了这个文件也不算包含。
//   先按文件内容认，再在其余文件当天的行里找；同一个文件、同一行只归给一个来源（两份内容相同的账单各算了一笔时，只给一份不算包含）
function findMissingSources(sources, { importFiles, usedRows, droppedRows, filteredFiles }) {
  const matchedFiles = new Set();
  const unmatched = sources.filter((source) => {
    const file = importFiles.find((item) => !matchedFiles.has(item) && !filteredFiles.has(item) && item.sha256.startsWith(source.sha256));
    if (file) matchedFiles.add(file);
    return !file;
  });
  if (!unmatched.length) return [];
  const spots = importFiles.filter((file) => !matchedFiles.has(file)).flatMap((file) => {
    const taken = new Set();
    const used = usedRows.get(file) || [];
    const dropped = droppedRows.get(file) || [];
    // 先在计入余额的行里找，再连同去掉的一起找
    return [used, ...(dropped.length ? [Array.from(new Set([...used, ...dropped])).sort((left, right) => left - right)] : [])]
      .map((rowNumbers) => ({ rowNumbers, taken, findRuns: (source) => findRowRuns(file, rowNumbers, source) }));
  });
  const missing = new Set(assignRowRuns(unmatched, spots));
  return sources.filter((source) => missing.has(source));
}

// 逐个 账户 + 日期 核对。existingSeeds：余额管理里该银行的记录；seedKeyOf(record) 为 账户 + 日期的键；
//   listDroppedRows()：处理时去掉的行 [{ key, sourceFile, sourceRowNumber, uncounted }]，用到时才取。
//   返回 inspect(key, metas)，metas 为当天各行的 rowMetas：
//   - sourceFiles：写进余额记录的来源；有行说不清来自哪个文件时为 null；
//   - existing：当天已有的工具生成余额（人工录入、余额账单补入的走替换确认，自动结转的那天没有交易，都不看），没有时为 null；
//   - missing：existing 的来源里这次没有包含的；任一边说不清来源时为 null，由调用方比较金额
//   - filteredFiles：当天的明细被「单一日期文件过滤原始账单」去掉的文件（没有 existing 时不看，为空）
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
  return (key, metas) => {
    // 「存在Pending账单」按记录补进来的行（反向明细等）不来自文件
    const items = metas.filter((meta) => !(meta && meta.pendingBillRecord));
    const traceable = items.every((meta) => meta && meta.sourceFile && Number.isInteger(meta.sourceRowNumber));
    const usedRows = traceable ? groupRowsByFile(items) : null;
    const existing = existingByKey.get(key) || null;
    const dropped = existing ? droppedRowsOf(key).filter((item) => item.sourceFile) : [];
    const filteredFiles = new Set(dropped.filter((item) => item.uncounted).map((item) => item.sourceFile));
    return {
      sourceFiles: usedRows ? describeSourceFiles(usedRows) : null,
      existing,
      missing: existing && existing.sourceFiles && usedRows
        ? findMissingSources(existing.sourceFiles, {
          importFiles, usedRows, droppedRows: groupRowsByFile(dropped.filter((item) => !item.uncounted)), filteredFiles
        })
        : null,
      filteredFiles: Array.from(filteredFiles)
    };
  };
}

module.exports = { createBalanceSourceCheck };
