'use strict';

// v3.2.38 账单源行的内容指纹（spec：changes/v3.2.38/fix/statement-same-day-balance/spec.md §2、§5）：
//   - 指纹只看交易内容：首尾空白、行尾空单元格、所在行号、序号列、「存在Pending账单」的状态列都不影响；模板没有取的列、计入当天的
//     收支一律算进去；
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
const ordinalColumnsOf = (values, options) => findOrdinalColumns([HEADER, ...values.map((value) => [value, '2026-12-01', '货款'])], options);

test('序号列：从 1 起逐行加一、或倒着数到 1；前导零与空格不影响；表头重复出现时，每段可以各自从 1 起', () => {
  assert.deepEqual(ordinalColumnsOf(['1', '2', '3']), [0]);
  assert.deepEqual(ordinalColumnsOf(['3', '2', '1']), [0]);
  assert.deepEqual(ordinalColumnsOf(['001', '002', '003']), [0]);
  assert.deepEqual(ordinalColumnsOf(['', '1', '', '2', '3']), [0], '空格略过');
  assert.deepEqual(ordinalColumnsOf([1, 2, 3]), [0], '单元格为数字');
  for (const values of [['1', '2', '1', '2', '3'], ['2', '1', '3', '2', '1']]) {
    assert.deepEqual(ordinalColumnsOf(values, { segments: [0, 0, 0, 1, 1, 1] }), [0], `${values}：第 3 笔起是另一段表头`);
    assert.deepEqual(ordinalColumnsOf(values), [], `${values}：同一段里又从头数，不是序号`);
  }
});

test('序号列：不从 1 起、不连续、含别的内容、不到一半的行有序号时都不算；发生额与余额的列不当序号', () => {
  for (const values of [['5', '6', '7'], ['1', '3', '4'], ['3', '2'], ['1', '2', '2'], ['A1', 'A2'], ['1.00', '2.00'], ['0', '1', '2'], ['', '', '']]) {
    assert.deepEqual(ordinalColumnsOf(values), [], JSON.stringify(values));
  }
  assert.deepEqual(ordinalColumnsOf(['1', '', '', '']), [], '四行里只有一行有序号');
  assert.deepEqual(ordinalColumnsOf(['1', '', '合计']), [], '三行里只有一行有序号');
  assert.deepEqual(ordinalColumnsOf(['1'], { keepColumns: new Set([0]) }), [], '只有一笔 1 元的账单，收入列看起来也像序号');
  assert.deepEqual(findOrdinalColumns([]), []);
});

test('序号列：有收支的行里是别的内容（方向 0、流水号 T100）就不是序号；没有收支的合计行里可以有', () => {
  for (const values of [['1', '0'], ['1', 'T100'], ['1', '2', 'T3']]) {
    assert.deepEqual(ordinalColumnsOf(values, { isTransaction: () => true }), [], JSON.stringify(values));
  }
  assert.deepEqual(ordinalColumnsOf(['1', '2', '合计'], { isTransaction: (index) => index < 3 }), [0]);
  assert.deepEqual(ordinalColumnsOf(['合计', '1', '2'], { isTransaction: (index) => index > 1 }), [], '第一个有内容的格不是序号');
});

test('序号列：模板列后面没有列名的列也看，宽度按最宽的一行', () => {
  assert.deepEqual(findOrdinalColumns([['日期'], ['2026-12-01', '1', 'T1'], ['2026-12-01', '2'], ['2026-12-01', '3', 'T3']]), [1]);
});

const AMOUNTS = [[100, 0]];
const digestsOf = (rows, options) => {
  const digests = digestSourceRows({ rows, ...options });
  return rows.slice(1).map((_row, index) => readRowDigest(digests, (options && options.rowNumbers ? options.rowNumbers[index + 1] : index + 2), AMOUNTS));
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

test('指纹：不参与比较的列有没有内容都一样；序号列只看有没有，不看是几；同一行在哪个行号都一样，按源行号存取', () => {
  const lines = [HEADER, ['1', '2026-12-01', '货款'], ['7', '2026-12-01', '货款'], ['', '2026-12-01', '货款']];
  assert.equal(new Set(digestsOf(lines, { ignoredColumns: [0] })).size, 1);
  const [first, second, blank] = digestsOf(lines, { ordinalColumns: [0] });
  assert.equal(first, second);
  assert.notEqual(blank, first);
  const rows = [HEADER, ['1', '2026-12-01', '货款'], ['2', '2026-12-01', '运费']];
  assert.deepEqual(digestsOf(rows, { rowNumbers: [4, 5, 9] }), digestsOf(rows));
});

test('指纹：计入的收支不同就不同，哪怕各列内容都一样；拆分成几行的按各行依次比', () => {
  const digests = digestSourceRows({ rows: [HEADER, ['', '2026-12-01', '货款'], ['', '2026-12-01', '货款']] });
  assert.equal(readRowDigest(digests, 2, [[100, 0]]), readRowDigest(digests, 3, [[100, 0]]));
  const lists = [[[100, 0]], [[0, 100]], [[100, 0], [0, 5]], [[0, 5], [100, 0]], [[100, 0], [100, 0]], [[1001, 0]], [[100, 10]]];
  assert.equal(new Set(lists.map((amounts) => readRowDigest(digests, 2, amounts))).size, lists.length);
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
  const [first, second] = tracked.rowMetas.map((meta) => rowDigests.readBigUInt64BE(meta.sourceRowNumber * 8));
  assert.notEqual(first, second);
  assert.ok(first !== 0n && second !== 0n);
});

// 某个源行各输出行的 [收入, 支出]，与推导余额同口径
const amountsOf = (mapped, rowNumber) => mapped.slice(1)
  .filter((_row, index) => mapped.rowMetas[index].sourceRowNumber === rowNumber).map((row) => [Number(row[3]) || 0, Number(row[4]) || 0]);
const digestAt = (mapped, rowNumber) => readRowDigest(mapped.sourceFiles[0].rowDigests, rowNumber, amountsOf(mapped, rowNumber));
// 各源行（第 2 行起）的指纹
const rowDigestsOf = (mapped, count) => Array.from({ length: count }, (_item, index) => digestAt(mapped, index + 2));

test('buildMappedRows：重新下载的账单序号变了、或「存在Pending账单」的状态变了，同一笔的指纹不变；金额变了就不同', (t) => {
  const directory = tempDirectory(t);
  const rule = (value) => [{ seq: 1, conditions: [{ field: '状态', op: '等于', value }] }];
  const pendingBillConfig = { identityFields: ['流水号'], rules: { pending: rule('pending'), clear: rule('paid'), reverse: rule('cancel') } };
  const digestOf = (name, rows, transactionId, options) => {
    const mapped = mapRows(writeWorkbook(directory, name, [SOURCE_HEADER, ...rows]), { trackSourceFile: true, ...options });
    return digestAt(mapped, rows.findIndex((row) => row[7] === transactionId) + 2);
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

test('buildMappedRows：模板没有取的列也算交易内容——只有模板表头以外的流水号不同，不是同一笔；模板表头以外的序号照样略过', (t) => {
  const directory = tempDirectory(t);
  const inside = ['日期', '账号', '币种', '收入', '支出', '余额'];
  const line = (no, id, { credit = 100 } = {}) => [no, '2026-12-01', 'ACC1', 'USD', credit, '', '', '', id];
  const map = (name, lines) => mapRows(
    writeWorkbook(directory, name, [['No.', ...inside, '备注', '流水号'], ...lines]), { expectedSourceHeaders: inside, trackSourceFile: true }
  );
  const early = map('早.xlsx', [line(1, 'T1'), line(2, 'T2')]);
  const later = map('晚.xlsx', [line(1, 'T0'), line(2, 'T1'), line(3, 'T2'), line(4, 'T2', { credit: 120 })]);
  assert.deepEqual(Array.from(early, (row) => row.length), [5, 5, 5], '映射结果只有模板要的列');
  const [t1, t2] = rowDigestsOf(early, 2);
  assert.notEqual(t1, t2, '只有流水号不同');
  const [t0, ...rest] = rowDigestsOf(later, 4);
  assert.deepEqual(rest.slice(0, 2), [t1, t2], '序号变了仍是同一笔');
  assert.equal(new Set([t0, t1, t2, rest[2]]).size, 4);
});

test('buildMappedRows：表头重复出现、每段序号各自从 1 起时，序号照样略过', (t) => {
  const directory = tempDirectory(t);
  const line = (no, id) => [no, '2026-12-01', 'ACC1', 'USD', 100, '', '', id, 'paid'];
  const map = (name, lines) => mapRows(writeWorkbook(directory, name, lines), { expectedSourceHeaders: SOURCE_HEADER, trackSourceFile: true });
  const [t3] = rowDigestsOf(map('一段.xlsx', [SOURCE_HEADER, line(1, 'T3')]), 1);
  const twoPages = map('两段.xlsx', [SOURCE_HEADER, line(1, 'T1'), line(2, 'T2'), SOURCE_HEADER, line(1, 'T4'), line(2, 'T3')]);
  assert.deepEqual(twoPages.rowMetas.map((meta) => meta.sourceRowNumber), [2, 3, 5, 6]);
  assert.equal(digestAt(twoPages, 6), t3);
});

test('buildMappedRows：网页表格与分隔符文本的 .xls 按单元格原文比较——写法不同的编号读出来是同一个数，也不是同一笔；模板第一列前面的列同样', (t) => {
  const directory = tempDirectory(t);
  const inside = ['日期', '账号', '币种', '收入', '支出'];
  const formats = {
    网页: (rows) => `<html><body><table>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</table></body></html>`,
    文本: (rows) => `\ufeff${rows.map((row) => row.join('\t')).join('\r\n')}`
  };
  Object.entries(formats).forEach(([format, render]) => {
    const map = (name, lines) => {
      const filePath = path.join(directory, `${format}-${name}.xls`);
      fs.writeFileSync(filePath, render([['备注', ...inside, '编号'], ...lines]));
      return mapRows(filePath, { expectedSourceHeaders: inside, trackSourceFile: true });
    };
    const line = (id, note = '') => [note, 20261201, 'ACC1', 'USD', 100, '', id];
    const ids = ['1E05', '100000', '00012345', '12345', '12345.0', 'X9'];
    const mapped = map('编号', ids.map((id) => line(id)));
    assert.deepEqual(Array.from(mapped.slice(1), (row) => row.slice(1)), ids.map(() => ['ACC1', 'USD', '100', '']), format);
    const digests = rowDigestsOf(mapped, ids.length);
    assert.equal(new Set(digests).size, ids.length, `${format}：编号在模板最后一列后面`);
    const [reordered] = rowDigestsOf(map('重新下载', [line('00012345')]), 1);
    assert.equal(reordered, digests[2], `${format}：同一笔仍认得出`);
    const notes = rowDigestsOf(map('前面的列', [line('X9', '1E05'), line('X9', '100000')]), 2);
    assert.equal(new Set(notes).size, 2, `${format}：编号在模板第一列前面`);
  });
});

test('buildMappedRows：收支方向算进指纹——借贷方向 1 / 0、1 / 2 看起来像序号时、两个子模板收支列先后相反时，收入与支出都不会认成同一笔', (t) => {
  const directory = tempDirectory(t);
  const map = (name, header, lines, options) => buildMappedRows({
    inputFilePath: writeWorkbook(directory, name, [header, ...lines]),
    orderedTargetFields: TARGET_FIELDS,
    mappingByField: { BillDate: '日期', MerchantId: '账号', Currency: '币种', 'Credit Amount': '收入', 'Debit Amount': '支出' },
    trackSourceFile: true,
    ...options
  });
  // 方向 1 收入、0 支出：另一个账户的收入在前，方向列是 1、0
  for (const [income, expense] of [['1', '0'], ['2', '1'], ['1', '2']]) {
    const direction = (targetField, conditionValue) => ({ targetField, conditionField: '方向', conditionValue, mappedField: '发生额' });
    const mapDirection = (name, lines) => map(name, ['日期', '账号', '币种', '发生额', '方向'], lines, {
      mappingByField: { BillDate: '日期', MerchantId: '账号', Currency: '币种' },
      amountSplitByField: { enabled: true, rules: [direction('Credit Amount', income), direction('Debit Amount', expense)] }
    });
    const line = (account, amount, value) => ['2026-12-01', account, 'USD', amount, value];
    const first = mapDirection(`先-${income}${expense}.xlsx`, [line('ACC2', 50, income), line('ACC1', 100, expense)]);
    const second = mapDirection(`后-${income}${expense}.xlsx`, [line('ACC1', 100, income)]);
    assert.deepEqual([first[2].slice(3), second[1].slice(3)], [['', '100'], ['100', '']]);
    assert.notEqual(rowDigestsOf(first, 2)[1], rowDigestsOf(second, 1)[0], `方向 ${income} / ${expense}`);
  }
  const line = ['2026-12-01', 'ACC1', 'USD', 100, ''];
  const creditFirst = map('收入在前.xlsx', ['日期', '账号', '币种', '收入', '支出'], [line]);
  const debitFirst = map('支出在前.xlsx', ['日期', '账号', '币种', '支出', '收入'], [line]);
  assert.deepEqual([creditFirst[1].slice(3), debitFirst[1].slice(3)], [['100', ''], ['', '100']]);
  assert.notEqual(rowDigestsOf(creditFirst, 1)[0], rowDigestsOf(debitFirst, 1)[0]);
});

test('buildMappedRows：「存在Pending账单」判定规则用到的列同时是金额列时，金额变了指纹就变；识别字段不当成序号，也不当成状态略过', (t) => {
  const directory = tempDirectory(t);
  const condition = (field, value) => ({ field, op: '等于', value });
  const rule = (...conditions) => [{ seq: 1, conditions }];
  const digestsFor = (name, lines, { identityFields = ['流水号'], reverse = rule(condition('状态', 'cancel')) } = {}) => rowDigestsOf(mapRows(
    writeWorkbook(directory, name, [SOURCE_HEADER, ...lines]), {
      trackSourceFile: true,
      pendingBillConfig: { identityFields, rules: { pending: rule(condition('状态', 'pending')), clear: rule(condition('状态', 'paid')), reverse } }
    }
  ), lines.length);
  const line = (id, credit, status = 'pending') => ['', '2026-12-01', 'ACC1', 'USD', credit, '', '', id, status];
  // 冲销终态另要求收入为 0
  const byAmount = { reverse: rule(condition('状态', 'cancel'), condition('收入', '0')) };
  assert.notDeepEqual(digestsFor('更正前.xlsx', [line('T1', 100)], byAmount), digestsFor('更正后.xlsx', [line('T1', 120)], byAmount));
  assert.deepEqual(digestsFor('过渡.xlsx', [line('T1', 100)], byAmount), digestsFor('已付.xlsx', [line('T1', 100, 'paid')], byAmount), '只是状态变了仍是同一笔');

  const [first, second] = digestsFor('流水号像序号.xlsx', [line('1', 100, 'paid'), line('2', 100, 'paid')]);
  assert.notEqual(first, second);
  // 识别字段同时用在冲销终态的条件里
  const byIdentity = { reverse: rule(condition('状态', 'cancel'), condition('流水号', 'T1')) };
  const [t1, t2] = digestsFor('识别字段用作条件.xlsx', [line('T1', 100), line('T2', 100)], byIdentity);
  assert.notEqual(t1, t2);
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
  assert.deepEqual(dropSourceRows(once, new Set([4]), { uncounted: '某设置' }).droppedSourceRows.map((item) => item.uncounted), [undefined, '某设置']);
});

test('「重复账单过滤」去掉的行同样留下', (t) => {
  const line = ['', '2026-12-01', 'ACC1', 'USD', 100, '', 1100, 'T1', 'paid'];
  const filePath = writeWorkbook(tempDirectory(t), 'a.xlsx', [SOURCE_HEADER, line, line]);
  const entries = [{ filePath, detailRows: mapRows(filePath, { trackSourceFile: true, duplicateRowKeys: true }) }];
  const [{ detailRows }] = dropDuplicateSourceRows(entries, scanDuplicateSourceRows(entries));
  assert.deepEqual([detailRows.length, detailRows.droppedSourceRows.map((item) => item.sourceRowNumber)], [2, [3]]);
});
