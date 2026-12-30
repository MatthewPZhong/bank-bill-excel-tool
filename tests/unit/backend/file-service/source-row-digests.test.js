'use strict';

// v3.2.38 账单源行的内容指纹（spec：changes/v3.2.38/fix/statement-same-day-balance/spec.md §2、§5）：
//   - 指纹只看交易内容：首尾空白、行尾空单元格、所在行号、序号列、「存在Pending账单」的状态列都不影响；
//   - buildMappedRows 只在 trackSourceFile 时记下来源文件，不改映射结果；处理时去掉的行另存下来。

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const XLSX = require('xlsx');

const { digestSourceRows, findOrdinalColumns, readRowDigest } = require('../../../../src/backend/file-service/source-row-digests');
const { dropDuplicateSourceRows, dropSourceRows, scanDuplicateSourceRows } = require('../../../../src/backend/file-service/duplicate-source-rows');
const { buildMappedRows } = require('../../../../src/backend/file-service');

const HEADER = ['序号', '日期', '摘要'];
const ordinalColumnsOf = (values, keepColumns) => findOrdinalColumns([HEADER, ...values.map((value) => [value, '2026-12-01', '货款'])], keepColumns);

test('序号列：从 1 起逐行加一、或倒着数到 1；每段可以各自从 1 起；前导零与空格不影响', () => {
  assert.deepEqual(ordinalColumnsOf(['1', '2', '3']), [0]);
  assert.deepEqual(ordinalColumnsOf(['3', '2', '1']), [0]);
  assert.deepEqual(ordinalColumnsOf(['1', '2', '1', '2', '3']), [0], '两段各自从 1 起');
  assert.deepEqual(ordinalColumnsOf(['2', '1', '3', '2', '1']), [0], '两段各自倒着数到 1');
  assert.deepEqual(ordinalColumnsOf(['001', '002', '003']), [0]);
  assert.deepEqual(ordinalColumnsOf(['', '1', '', '2', '3']), [0], '空格略过');
  assert.deepEqual(ordinalColumnsOf([1, 2, 3]), [0], '单元格为数字');
});

test('序号列：不从 1 起、不连续、含别的内容、不到一半的行有序号时都不算；发生额与余额的列不当序号', () => {
  for (const values of [['5', '6', '7'], ['1', '3', '4'], ['3', '2'], ['1', '2', '2'], ['A1', 'A2'], ['1.00', '2.00'], ['0', '1', '2'], ['', '', '']]) {
    assert.deepEqual(ordinalColumnsOf(values), [], JSON.stringify(values));
  }
  assert.deepEqual(ordinalColumnsOf(['1', '', '', '']), [], '四行里只有一行有序号');
  assert.deepEqual(ordinalColumnsOf(['1', '', '合计']), [], '三行里只有一行有序号');
  assert.deepEqual(ordinalColumnsOf(['1', '2', '合计']), [0], '后面夹着合计行仍算');
  assert.deepEqual(ordinalColumnsOf(['1'], new Set([0])), [], '只有一笔 1 元的账单，收入列看起来也像序号');
  assert.deepEqual(findOrdinalColumns([]), []);
});

const digestsOf = (rows, options) => {
  const digests = digestSourceRows({ rows, ...options });
  return rows.slice(1).map((_row, index) => readRowDigest(digests, (options && options.rowNumbers ? options.rowNumbers[index + 1] : index + 2)));
};

test('指纹：首尾空白、行尾空单元格不影响；任一单元格不同即不同；前面的空单元格算位置', () => {
  const [plain, spaced, trailing, other, shifted] = digestsOf([
    HEADER, ['1', '2026-12-01', '货款'], [' 1', '2026-12-01 ', '货款'], ['1', '2026-12-01', '货款', '', ' '], ['1', '2026-12-01', '货款 2'], ['', '1', '2026-12-01', '货款']
  ]);
  assert.equal(spaced, plain);
  assert.equal(trailing, plain);
  assert.notEqual(other, plain);
  assert.notEqual(shifted, plain);
});

test('指纹：不参与比较的列有没有内容都一样；同一行在哪个行号都一样，按源行号存取', () => {
  const [first, second] = digestsOf([HEADER, ['1', '2026-12-01', '货款'], ['7', '2026-12-01', '货款']], { ignoredColumns: [0] });
  assert.equal(first, second);
  const rows = [HEADER, ['1', '2026-12-01', '货款'], ['2', '2026-12-01', '运费']];
  assert.deepEqual(digestsOf(rows, { rowNumbers: [4, 5, 9] }), digestsOf(rows));
});

function tempDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'source-row-digests-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeWorkbook(directory, name, rows) {
  const filePath = path.join(directory, name);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
  XLSX.writeFile(workbook, filePath);
  return filePath;
}

const SOURCE_HEADER = ['序号', '日期', '账号', '币种', '收入', '支出', '余额', '流水号', '状态'];
const TARGET_FIELDS = ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount'];
const mapRows = (inputFilePath, options = {}) => buildMappedRows({
  inputFilePath,
  orderedTargetFields: TARGET_FIELDS,
  mappingByField: { BillDate: '日期', MerchantId: '账号', Currency: '币种', 'Credit Amount': '收入', 'Debit Amount': '支出', Balance: '余额' },
  ...options
});
const plainOf = (mappedRows) => ({
  rows: Array.from(mappedRows, (row) => row.slice()), rowMetas: mappedRows.rowMetas, issues: mappedRows.issues, keys: Object.keys(mappedRows).sort()
});

test('buildMappedRows：只在要求时记下来源文件（文件名、文件指纹、各源行指纹），映射结果不变', (t) => {
  const filePath = writeWorkbook(tempDirectory(t), '甲行 明细.xlsx', [
    SOURCE_HEADER,
    ['1', '2026-12-01', 'ACC1', 'USD', 100, '', 1100, 'T1', 'paid'],
    ['2', '2026-12-01', 'ACC1', 'USD', '', 20, 1080, 'T2', 'paid']
  ]);
  const plain = plainOf(mapRows(filePath));
  const tracked = mapRows(filePath, { trackSourceFile: true });
  const { keys, ...trackedPlain } = plainOf(tracked);
  assert.deepEqual(trackedPlain, { rows: plain.rows, rowMetas: plain.rowMetas, issues: plain.issues });
  assert.deepEqual(keys, [...plain.keys, 'sourceFiles'].sort());

  assert.equal(tracked.sourceFiles.length, 1);
  const [{ name, sha256, rowDigests }] = tracked.sourceFiles;
  assert.equal(name, '甲行 明细.xlsx');
  assert.equal(sha256, createHash('sha256').update(fs.readFileSync(filePath)).digest('hex'));
  const [first, second] = tracked.rowMetas.map((meta) => readRowDigest(rowDigests, meta.sourceRowNumber));
  assert.notEqual(first, second);
  assert.ok(first !== 0n && second !== 0n);
});

test('buildMappedRows：重新下载的账单序号变了、或「存在Pending账单」的状态变了，同一笔的指纹不变；金额变了就不同', (t) => {
  const directory = tempDirectory(t);
  const rule = (value) => [{ seq: 1, conditions: [{ field: '状态', op: '等于', value }] }];
  const pendingBillConfig = { identityFields: ['流水号'], rules: { pending: rule('pending'), clear: rule('paid'), reverse: rule('cancel') } };
  const digestOf = (name, rows, transactionId, options) => {
    const mapped = mapRows(writeWorkbook(directory, name, [SOURCE_HEADER, ...rows]), { trackSourceFile: true, ...options });
    const index = rows.findIndex((row) => row[7] === transactionId);
    return readRowDigest(mapped.sourceFiles[0].rowDigests, mapped.rowMetas[index].sourceRowNumber);
  };
  const early = [['1', '2026-12-01', 'ACC1', 'USD', 100, '', 1100, 'T1', 'pending']];
  const later = [['1', '2026-11-30', 'ACC1', 'USD', 5, '', 1000, 'T0', 'paid'], ['2', '2026-12-01', 'ACC1', 'USD', 100, '', 1100, 'T1', 'pending']];
  assert.equal(digestOf('序号变了.xlsx', later, 'T1'), digestOf('原来.xlsx', early, 'T1'));

  const paid = [[...early[0].slice(0, 8), 'paid']];
  assert.notEqual(digestOf('状态-1.xlsx', paid, 'T1'), digestOf('原来-2.xlsx', early, 'T1'), '没有勾选「存在Pending账单」时，状态也是交易内容');
  assert.equal(digestOf('状态-2.xlsx', paid, 'T1', { pendingBillConfig }), digestOf('原来-3.xlsx', early, 'T1', { pendingBillConfig }));
  const corrected = [['1', '2026-12-01', 'ACC1', 'USD', 120, '', 1100, 'T1', 'pending']];
  assert.notEqual(digestOf('更正.xlsx', corrected, 'T1', { pendingBillConfig }), digestOf('原来-4.xlsx', early, 'T1', { pendingBillConfig }));
});

test('buildMappedRows：来源文件的指纹在读取守卫内计算，导入后文件有变化时一样拒绝', (t) => {
  const filePath = writeWorkbook(tempDirectory(t), 'a.xlsx', [SOURCE_HEADER, ['1', '2026-12-01', 'ACC1', 'USD', 100, '', 1100, 'T1', 'paid']]);
  let reads = 0;
  const readGuard = (failOnLast) => ({
    beforeRead: () => { reads += 1; return reads; },
    afterRead: (token) => { if (failOnLast !== undefined && token === failOnLast) throw new Error('文件在读取期间有变化'); }
  });
  mapRows(filePath, { readOptions: { readGuard: readGuard() } });
  const plainReads = reads;
  reads = 0;
  mapRows(filePath, { trackSourceFile: true, readOptions: { readGuard: readGuard() } });
  assert.equal(reads, plainReads + 1);
  reads = 0;
  assert.throws(() => mapRows(filePath, { trackSourceFile: true, readOptions: { readGuard: readGuard(plainReads + 1) } }), /文件在读取期间有变化/);
});

test('处理时去掉的行：记有来源文件时留下输出行与源行号，几次去掉的累加；没有来源文件时不记', (t) => {
  const filePath = writeWorkbook(tempDirectory(t), 'a.xlsx', [
    SOURCE_HEADER,
    ...['T1', 'T2', 'T3'].map((id, index) => [String(index + 1), '2026-12-01', 'ACC1', 'USD', 100 + index, '', 1100, id, 'paid'])
  ]);
  const tracked = mapRows(filePath, { trackSourceFile: true });
  const once = dropSourceRows(tracked, new Set([3]));
  const twice = dropSourceRows(once, new Set([4]));
  assert.deepEqual(once.droppedSourceRows.map(({ row, sourceRowNumber }) => [sourceRowNumber, row[3]]), [[3, '101']]);
  assert.deepEqual(twice.droppedSourceRows.map((item) => item.sourceRowNumber), [3, 4]);
  assert.equal(twice.sourceFiles, tracked.sourceFiles);
  assert.equal(tracked.droppedSourceRows, undefined, '不改原数组');
  assert.equal(dropSourceRows(tracked, new Set([99])).droppedSourceRows, undefined);
  assert.equal(dropSourceRows(mapRows(filePath), new Set([3])).droppedSourceRows, undefined);
});

test('「重复账单过滤」去掉的行同样留下', (t) => {
  const line = ['', '2026-12-01', 'ACC1', 'USD', 100, '', 1100, 'T1', 'paid'];
  const filePath = writeWorkbook(tempDirectory(t), 'a.xlsx', [SOURCE_HEADER, line, line]);
  const entries = [{ filePath, detailRows: mapRows(filePath, { trackSourceFile: true, duplicateRowKeys: true }) }];
  const [{ detailRows }] = dropDuplicateSourceRows(entries, scanDuplicateSourceRows(entries));
  assert.deepEqual([detailRows.length, detailRows.droppedSourceRows.map((item) => item.sourceRowNumber)], [2, [3]]);
});
