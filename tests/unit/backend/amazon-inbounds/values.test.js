'use strict';

// Amazon Inbounds单管理：换算与取值规整。USD 舍入、汇率格式、Approved_On 解析、当天序号取号、Batch # 列的显示与核对、Ref 与 payment_id、行指纹。
const assert = require('node:assert/strict');
const test = require('node:test');

const { gregorianTupleToExcelSerial } = require('../../../../src/backend/xlsx/number-date');
const values = require('../../../../src/backend/amazon-inbounds/values');

test('USD 按 INR ÷ 汇率四舍五入到分，恰好半分时远离 0，不受浮点误差影响', () => {
  assert.equal(values.usdFromInr('100', '3'), '33.33');
  assert.equal(values.usdFromInr('200', '3'), '66.67');
  // 1.005 的浮点表示略小于 1.005，toFixed(2) 会得到 1.00
  assert.equal(values.usdFromInr('1.005', '1'), '1.01');
  assert.equal(values.usdFromInr('1', '8'), '0.13');
  assert.equal(values.usdFromInr('-1', '8'), '-0.13');
  assert.equal(values.usdFromInr('-0.004', '1'), '0');
  assert.equal(values.usdFromInr('80408.57965', '94.598329'), '850');
  assert.equal(values.usdFromInr(17089.1, '94.598329'), '180.65');
  assert.equal(values.usdFromInr('123456789012345678.91', '0.00000001'), '12345678901234567891000000');
  assert.equal(values.usdFromInr('0', '94.5'), '0');
});

test('金额或汇率不是合法数字、汇率不为正时不给出 USD', () => {
  assert.equal(values.usdFromInr('1,234.50', '94.5'), '');
  assert.equal(values.usdFromInr('abc', '94.5'), '');
  assert.equal(values.usdFromInr('100', '0'), '');
  assert.equal(values.usdFromInr('100', '-2'), '');
  assert.equal(values.usdFromInr('100', ''), '');
});

test('汇率只接受正的十进制数，最多 8 位小数，并去掉多余的零', () => {
  assert.deepEqual(values.validateFxRate('94.598329'), { ok: true, fxRate: '94.598329' });
  assert.deepEqual(values.validateFxRate('  094.50 '), { ok: true, fxRate: '94.5' });
  assert.deepEqual(values.validateFxRate('0.00000001'), { ok: true, fxRate: '0.00000001' });
  for (const bad of ['', '   ', '0', '0.000', '-1', '+1', '1e2', '1,000', '94.', '.5', '0.000000001', '1234567890', 'abc', null, undefined]) {
    assert.equal(values.validateFxRate(bad).ok, false, `应拒绝：${bad}`);
  }
});

test('十进制规整：去前导零和末尾零，数值的指数写法展开，带千分位的不认', () => {
  assert.equal(values.canonicalDecimal('017089.10'), '17089.1');
  assert.equal(values.canonicalDecimal(164065.77), '164065.77');
  assert.equal(values.canonicalDecimal('-0.00'), '0');
  assert.equal(values.canonicalDecimal(1e-7), '0.0000001');
  assert.equal(values.canonicalDecimal(1.5e21), '1500000000000000000000');
  assert.equal(values.canonicalDecimal('1,234'), '');
  assert.equal(values.canonicalDecimal(''), '');
  assert.equal(values.decimalsEqual('17089.1', 17089.10), true);
  assert.equal(values.decimalsEqual('', ''), false);
});

test('Approved_On 的三种文本写法都解析成同一个墙上时间', () => {
  assert.equal(values.parseApprovedOnText('Sep  5 2026  5:32AM'), '2026-09-05T05:32:00');
  assert.equal(values.parseApprovedOnText('Sep  3 2026  6:33PM'), '2026-09-03T18:33:00');
  assert.equal(values.parseApprovedOnText('2026/9/5 5:32 AM'), '2026-09-05T05:32:00');
  assert.equal(values.parseApprovedOnText('2026-09-05 05:32:00'), '2026-09-05T05:32:00');
  assert.equal(values.parseApprovedOnText('Jan  1 2027 12:05AM'), '2027-01-01T00:05:00');
  assert.equal(values.parseApprovedOnText('Jan  1 2027 12:05PM'), '2027-01-01T12:05:00');
});

test('Approved_On 写法不对或日期不存在时不解析', () => {
  for (const bad of ['', 'Sept 5 2026 5:32AM', 'Feb 30 2026 1:00AM', 'Feb 29 2027 1:00AM', 'Sep 5 2026 13:00PM', 'Sep 5 2026 0:10AM', '2026/13/1 1:00 AM', '5/9/2026', 'yesterday']) {
    assert.equal(values.parseApprovedOnText(bad), '', `应拒绝：${bad}`);
  }
  assert.equal(values.parseApprovedOnText('Feb 29 2028  1:00AM'), '2028-02-29T01:00:00');
});

test('Excel 日期序号与墙上时间互转，和公共日期工具的结果一致', () => {
  assert.equal(values.excelSerialToIso(46270.2305555556), '2026-09-05T05:32:00');
  assert.equal(values.excelSerialToIso(46268.7729166667), '2026-09-03T18:33:00');
  assert.equal(values.excelSerialToIso(59), '1900-02-28T00:00:00');
  assert.equal(values.excelSerialToIso(60), '');
  assert.equal(values.excelSerialToIso(61), '1900-03-01T00:00:00');
  assert.equal(values.excelSerialToIso(46270.9999999), '2026-09-06T00:00:00');
  assert.equal(values.excelSerialToIso(0), '');
  assert.equal(values.excelSerialToIso(Number.NaN), '');
  assert.equal(values.parseApprovedOn(46270.2305555556), '2026-09-05T05:32:00');

  for (const iso of ['2026-09-05T05:32:00', '2026-09-03T18:33:00', '2028-02-29T23:59:59', '1900-03-01T00:00:00']) {
    const serial = values.isoToExcelSerial(iso);
    assert.equal(serial, Number(gregorianTupleToExcelSerial(iso)));
    assert.equal(values.excelSerialToIso(serial), iso);
  }
  assert.equal(values.isoToExcelSerial('2026-02-30T00:00:00'), null);
});

test('Approved_On 按关联表模板的格式显示', () => {
  assert.equal(values.formatApprovedOnDisplay('2026-09-05T05:32:00'), '2026/9/5 5:32 AM');
  assert.equal(values.formatApprovedOnDisplay('2026-09-03T18:33:00'), '2026/9/3 6:33 PM');
  assert.equal(values.formatApprovedOnDisplay('2026-12-31T00:05:00'), '2026/12/31 12:05 AM');
  assert.equal(values.formatApprovedOnDisplay('2026-12-31T12:00:00'), '2026/12/31 12:00 PM');
  assert.equal(values.formatApprovedOnDisplay('bad'), '');
});

test('当天序号从当天现有最大号往后取，当天还没有时从 0001 起，超过 9999 不取号', () => {
  assert.deepEqual(values.allocateBatchNumbers(0, 2), ['0001', '0002']);
  assert.deepEqual(values.allocateBatchNumbers(417, 3), ['0418', '0419', '0420']);
  assert.deepEqual(values.allocateBatchNumbers(9998, 1), ['9999']);
  assert.equal(values.allocateBatchNumbers(9998, 2), null);
  assert.deepEqual(values.allocateBatchNumbers(9999, 0), []);
  assert.equal(values.allocateBatchNumbers(9999, 1), null);
  // 一天最多 9999 个：从 0 起正好取满可以，多一个就不取（不进位到 5 位，也不从头复用）。
  const full = values.allocateBatchNumbers(0, 9999);
  assert.deepEqual([full.length, full[0], full[9998]], [9999, '0001', '9999']);
  assert.equal(values.allocateBatchNumbers(0, 10000), null);
});

test('单元格里的序号按位数补前导零：默认 4 位（按天编号），旧数据 6 位；非数字、超长、全 0 不认', () => {
  assert.equal(values.normalizeBatchNumber('0417'), '0417');
  assert.equal(values.normalizeBatchNumber(417), '0417');
  assert.equal(values.normalizeBatchNumber(' 7 '), '0007');
  assert.equal(values.normalizeBatchNumber(9999), '9999');
  // 6 位的旧号码不能当成 4 位读（000001 不是 0001）。
  for (const bad of ['', '0', '0000', '12345', '000001', 'A001', '417.5', -1]) {
    assert.equal(values.normalizeBatchNumber(bad), '', `应拒绝：${bad}`);
  }
  assert.equal(values.normalizeBatchNumber('041799', 6), '041799');
  assert.equal(values.normalizeBatchNumber(41799, 6), '041799');
  assert.equal(values.normalizeBatchNumber('0001', 6), '000001');
  for (const bad of ['000000', '1234567', 'A00001']) {
    assert.equal(values.normalizeBatchNumber(bad, 6), '', `6 位应拒绝：${bad}`);
  }
  assert.equal(values.isBatchNumberText('0001'), true);
  assert.equal(values.isBatchNumberText('000001'), false);
  assert.equal(values.isBatchNumberText('000001', 6), true);
  assert.equal(values.formatBatchNumber(10000), '');
});

test('制单日期取本机日期；日期框的 YYYY-MM-DD 转成 YYYYMMDD，不存在的日期不认', () => {
  assert.equal(values.batchDateFromDate(new Date(2026, 8, 10, 23, 59)), '20260910');
  assert.equal(values.batchDateFromDate(new Date(2027, 0, 5, 0, 0)), '20270105');
  assert.equal(values.compactDateFromIso('2026-12-17'), '20261217');
  assert.equal(values.compactDateFromIso('2028-02-29'), '20280229');
  for (const bad of ['2026-02-30', '2027-02-29', '2026-13-01', '2026-12-1', '20261217', '2026/12/17', '', null, undefined]) {
    assert.equal(values.compactDateFromIso(bad), '', `应拒绝：${bad}`);
  }
});

test('Ref 的文件名后 6 位：去掉扩展名后取最后 6 个字符，须全是数字；改过名的副本、不足 6 位的不认', () => {
  assert.equal(values.fileNameRefSuffix('PS-123456.csv'), '123456');
  assert.equal(values.fileNameRefSuffix('PS-123456.xlsx'), '123456');
  assert.equal(values.fileNameRefSuffix('20261217123456.csv'), '123456');
  assert.equal(values.fileNameRefSuffix('123456.csv'), '123456');
  // 没有扩展名时就看整个文件名；只去掉最后一个扩展名。
  assert.equal(values.fileNameRefSuffix('PS-123456'), '123456');
  assert.equal(values.fileNameRefSuffix('PS.654321.csv'), '654321');
  for (const bad of ['PS-123456 (1).csv', 'PS-123456-副本.csv', 'PS-12345.csv', '12345.csv', 'PS-12345a.xlsx', 'PS-123456.csv.bak',
    'PS-１２３４５６.csv', 'PS.csv', '', null, undefined]) {
    assert.equal(values.fileNameRefSuffix(bad), '', `应拒绝：${bad}`);
  }
});

test('Ref = 制单日期 + 4 位当天序号 + "-" + 文件名后 6 位；日期、号码、文件名任一不合规时不给出 Ref', () => {
  assert.equal(values.buildRef('20261217', '0001', 'PS-123456.csv'), '202612170001-123456');
  assert.equal(values.buildRef('20261217', '9999', 'Inbound 20261217-654321.xlsx'), '202612179999-654321');
  assert.equal(values.buildRef('20261217', '0001', 'PS-123456 (1).csv'), '');
  assert.equal(values.buildRef('20260230', '0001', 'PS-123456.csv'), '');
  // 6 位的旧号码不能拼进新写法的 Ref。
  assert.equal(values.buildRef('20261217', '000001', 'PS-123456.csv'), '');
  assert.equal(values.buildRef('20261217', '1', 'PS-123456.csv'), '');
  // 拼出来的 Ref 能原样解析回制单日期、当天序号与文件后 6 位。
  assert.deepEqual(values.parseLinkRef(values.buildRef('20261217', '0042', 'PS-123456.csv')), {
    ref: '202612170042-123456', batchDate: '20261217', batchNo: '0042', fileSuffix: '123456', legacy: false
  });
});

test('关联表里的 Ref：新写法取出制单日期、当天序号与文件后 6 位，日期须真实；旧写法 8 位数字照旧认，制单日期就是它', () => {
  assert.deepEqual(values.parseLinkRef(' 202612170001-123456 '), { ref: '202612170001-123456', batchDate: '20261217', batchNo: '0001', fileSuffix: '123456', legacy: false });
  assert.deepEqual(values.parseLinkRef(20261210), { ref: '20261210', batchDate: '20261210', batchNo: '', fileSuffix: '', legacy: true });
  assert.deepEqual(values.parseLinkRef('20261210'), { ref: '20261210', batchDate: '20261210', batchNo: '', fileSuffix: '', legacy: true });
  // 旧写法当时只校验 8 位数字，导回时不加严。
  assert.equal(values.parseLinkRef('02010910').legacy, true);
  for (const bad of ['202602300001-123456', '202613010001-123456', '20261217001-123456', '2026121700001-123456', '202612170001-12345',
    '202612170001123456', '202612170001-123456.csv', '2026-12-17', '2026121', '', null, 'abc', 20261217.5]) {
    assert.equal(values.parseLinkRef(bad), null, `应拒绝：${bad}`);
  }
});

test('Ref 里的当天序号从 0001 起：0000 不认；文件后 6 位可以全是 0', () => {
  assert.equal(values.parseLinkRef('202612180000-123456'), null);
  assert.deepEqual(values.parseLinkRef('202612180001-000000'), {
    ref: '202612180001-000000', batchDate: '20261218', batchNo: '0001', fileSuffix: '000000', legacy: false
  });
});

test('Batch # 列显示文件后 6 位（取自 Ref，同一个文件的行都相同）；v3.2.32 之前制单的行仍显示 6 位流水', () => {
  const rows = ['0001', '0002'].map((batchNo) => ({ batchNo, ref: values.buildRef('20261218', batchNo, 'PS-123456.csv') }));
  assert.deepEqual(rows.map(values.displayBatchNumber), ['123456', '123456']);
  // 前导零、全 0 的文件后 6 位照原样显示；手工更正过 Ref 后 6 位的行跟着 Ref 走。
  assert.equal(values.displayBatchNumber({ batchNo: '0003', ref: '202612180003-000012' }), '000012');
  assert.equal(values.displayBatchNumber({ batchNo: '0003', ref: '202612180003-000000' }), '000000');
  assert.equal(values.displayBatchNumber({ batchNo: '041800', ref: '20260910' }), '041800');
});

test('回导时 Batch # 与 Ref 的核对：等于 Ref 的后 6 位，或等于 Ref 里的当天序号（v3.2.32 导出的文件）；丢掉的前导零先补上', () => {
  const matches = (value, ref) => values.batchCellMatchesRef(value, values.parseLinkRef(ref));
  for (const value of ['123456', 123456, ' 123456 ', '0001', '1', 1]) assert.equal(matches(value, '202612180001-123456'), true, String(value));
  for (const value of ['123457', '0002', '2', '00001', '0123456', '12345', '', null, 'B001', '1.5', '-1']) {
    assert.equal(matches(value, '202612180001-123456'), false, String(value));
  }
  // 后 6 位带前导零或全 0：Excel 存成数值后只剩 12、0，仍对得上。
  for (const value of ['000012', '12', 12]) assert.equal(matches(value, '202612180001-000012'), true, String(value));
  for (const value of ['000000', '0', 0]) assert.equal(matches(value, '202612180001-000000'), true, String(value));
});

test('payment_id = 制单日期 + "-" + 当天序号；旧行的制单日期就是它的 8 位 Ref，payment_id 与之前相同', () => {
  assert.equal(values.buildPaymentId('20261217', '0001'), '20261217-0001');
  assert.equal(values.buildPaymentId('20260910', '041799'), '20260910-041799');
});

test('行指纹只看 7 个业务列，任一列不同即不同', () => {
  const row = {
    storeName: '测试店铺', amazonSellerId: 'SELLER001', statementNumber: 'ST001', shipmentNumber: 'SH001',
    payableInr: '100.5', approvedBy: 'Tester', approvedOn: '2026-09-05T05:32:00'
  };
  const same = values.rawRowFingerprint({ ...row, seqText: '9', rowNumber: 7 });
  assert.equal(values.rawRowFingerprint(row), same);
  for (const field of Object.keys(row)) {
    assert.notEqual(values.rawRowFingerprint({ ...row, [field]: `${row[field]}x` }), same, field);
  }
  // 相邻两列拼起来相同的内容不能撞指纹
  assert.notEqual(
    values.rawRowFingerprint({ ...row, storeName: 'ab', amazonSellerId: 'c' }),
    values.rawRowFingerprint({ ...row, storeName: 'a', amazonSellerId: 'bc' })
  );
});

test('界面显示：小数位不足时补零，超出的不截断，千分位只加在整数部分', () => {
  assert.equal(values.formatDecimalDisplay('1000', 2, { grouping: true }), '1,000.00');
  assert.equal(values.formatDecimalDisplay('1234567.5', 2, { grouping: true }), '1,234,567.50');
  assert.equal(values.formatDecimalDisplay('-1234.5678', 2, { grouping: true }), '-1,234.5678');
  assert.equal(values.formatDecimalDisplay('94.598329', 8), '94.59832900');
  assert.equal(values.formatDecimalDisplay('12.5', 2), '12.50');
  assert.equal(values.formatDecimalDisplay('0', 2), '0.00');
  assert.equal(values.formatDecimalDisplay('850'), '850');
  // 不是数字的原样显示，不吞内容
  assert.equal(values.formatDecimalDisplay('abc', 2), 'abc');
});

test('15 位有效数字以内才算 Excel 存得准：前导零、末尾零不占位数', () => {
  for (const ok of ['0', '123456789012345', '1234567890123.45', '0.00000123456789', '-99999999999.9999', '000123.4500']) {
    assert.equal(values.isExcelExactDecimal(ok), true, `应通过：${ok}`);
  }
  for (const bad of ['1234567890123456', '90071992547409.93', '0.1234567890123456', 'abc', '']) {
    assert.equal(values.isExcelExactDecimal(bad), false, `应拒绝：${bad}`);
  }
  assert.equal(values.validateFxRate('1234567.12345678').ok, true);
  assert.deepEqual(values.validateFxRate('12345678.12345678'), { ok: false, message: '汇率最多 15 位有效数字' });
});

test('数值范围：整数、小数部分各不超过 15 位，范围内的数写成 Excel 数值再读回来不变；过长的写法不做大数运算就拒绝', () => {
  const inRange = ['999999999999999', '0.000000000000001', '-123456789.123456', '0.00000123456789', '123456.789012345'];
  for (const text of inRange) {
    assert.equal(values.excelDecimalProblem(text), '', `应通过：${text}`);
    // 写出去的是 JS 数值的写法（可能带指数），读回来按数值单元格的口径取。
    assert.equal(values.numericLexicalToDecimal(String(Number(text))), values.canonicalDecimal(text), `往返：${text}`);
  }
  const outOfRange = ['1000000000000000', '123456789012345000', '0.0000000000000001', '0.000000123456789012345',
    `1${'0'.repeat(64)}`, `1${'0'.repeat(309)}`, `0.${'0'.repeat(80)}1`, '9'.repeat(1000000)];
  for (const text of outOfRange) assert.equal(values.excelDecimalProblem(text), 'range', `应超出范围：${text.slice(0, 24)}`);
  assert.equal(values.excelDecimalProblem('1234567890123456'), 'precision');
  for (const text of ['1,000', '1e5', 'abc', '']) assert.equal(values.excelDecimalProblem(text), 'invalid');
  assert.deepEqual(values.validateFxRate(`${'0'.repeat(70)}1`), { ok: false, message: '汇率的写法过长' });
  assert.deepEqual(values.validateFxRate('1234567890123456'), { ok: false, message: '汇率数值过大' });
});

test('数值单元格的原文：标识按原文展开成不带指数的写法；金额按 15 位有效数字去掉浮点尾差', () => {
  assert.equal(values.decimalLexicalToText('123456789012'), '123456789012');
  assert.equal(values.decimalLexicalToText('1.23456789012E+11'), '123456789012');
  assert.equal(values.decimalLexicalToText(' 42 '), '42');
  for (const bad of ['', 'abc', '1e', '9'.repeat(65), '1E+400', null, undefined]) {
    assert.equal(values.decimalLexicalToText(bad), '', `应不认：${bad}`);
  }
  assert.equal(values.numericLexicalToDecimal('668.30000000000007'), '668.3');
  assert.equal(values.numericLexicalToDecimal('0.30000000000000004'), '0.3');
  assert.equal(values.numericLexicalToDecimal('1.70891E4'), '17089.1');
  assert.equal(values.numericLexicalToDecimal('-250.50'), '-250.5');
  assert.equal(values.numericLexicalToDecimal('x'), '');
});

test('数值单元格里的数是不是 15 位有效数字以内的十进制数：同一个浮点数的长写法算，带计算尾差或确实更长的不算', () => {
  // Excel 存文件时把 1.1 写成 17 位的样子，还是同一个浮点数。
  for (const same of ['1.1000000000000001', '668.29999999999995', '17089.099999999999', '0.10000000000000001', '100', '1234567890123.45', '1E-7', '123456789012345']) {
    assert.equal(values.numericLexicalLosesPrecision(same), false, `应照常读：${same}`);
  }
  assert.deepEqual(['1.1000000000000001', '668.29999999999995', '1E-7'].map(values.numericLexicalToDecimal), ['1.1', '668.3', '0.0000001']);
  // 计算带出来的尾差：与取整后的数不是同一个浮点数。和“确实写着第 16 位以后的数字”分不开，都不收。
  for (const noise of ['668.30000000000007', '0.30000000000000004', '17089.100000000002', '0.7999999999999999', String(0.1 + 0.2), String(1.1 * 3)]) {
    assert.equal(values.numericLexicalLosesPrecision(noise), true, `应拒绝：${noise}`);
  }
  // 金额大到相邻两个浮点数的间隔超过一分：只差一个间隔，取整却会改掉整分。
  for (const real of ['99999999999999.99', '99999999999999.98', '12345678901234.56', '1234567890123.451', '1.234567890123456', '12345678901234567', '0.12345678901234567']) {
    assert.equal(values.numericLexicalLosesPrecision(real), true, `应拒绝：${real}`);
  }
  assert.equal(values.numericLexicalLosesPrecision('abc'), false);
  assert.equal(values.numericLexicalLosesPrecision('0'), false);
});

test('数值原文比浮点数能表示的还长时算取不准；同一个浮点数的 15 / 16 / 17 位写法、最短写法、指数写法都读成同一个数', () => {
  // 转成数值时后面的数字已经丢了，剩下的浮点数看起来是个整齐的数，只比较浮点数看不出来。
  for (const longer of ['500000000000000.01', '1.100000000000000044', '100.00000000000000001', '0.1000000000000000055511151231257827', '-2.20000000000000017']) {
    assert.equal(values.numericLexicalLosesPrecision(longer), true, `应拒绝：${longer}`);
  }
  for (const same of ['500000000000000', '5E+14', '1.100000000000000', '100.10', '-2.2000000000000002', '0.000', '-0']) {
    assert.equal(values.numericLexicalLosesPrecision(same), false, `应照常读：${same}`);
  }

  // 随机抽 15 位以内的十进制数（固定种子）：它对应的浮点数不管按哪种常见写法存进文件，读出来都是原来那个数。
  let seed = 20261208;
  const next = (bound) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * bound);
  };
  for (let round = 0; round < 4000; round += 1) {
    let mantissa = String(1 + next(9));
    for (let length = next(15); length > 0; length -= 1) mantissa += String(next(10));
    const text = `${next(2) ? '-' : ''}${mantissa}E${next(26) - 20}`;
    const expected = values.canonicalDecimal(values.decimalLexicalToText(text));
    const number = Number(text);
    for (const written of [text, number.toPrecision(15), number.toPrecision(16), number.toPrecision(17), String(number), number.toExponential()]) {
      assert.equal(values.numericLexicalLosesPrecision(written), false, `${text} 写成 ${written}`);
      assert.equal(values.numericLexicalToDecimal(written), expected, `${text} 写成 ${written}`);
    }
  }
});

test('ISO 日期原文按写的年月日时分秒读，秒以下先取到毫秒再四舍五入，带时区后缀或写法不对的不认', () => {
  assert.equal(values.isoLexicalToIso('2026-12-08T09:13:42'), '2026-12-08T09:13:42');
  assert.equal(values.isoLexicalToIso('2026-12-08'), '2026-12-08T00:00:00');
  assert.equal(values.isoLexicalToIso('2026-12-08T09:13:42.600'), '2026-12-08T09:13:43');
  assert.equal(values.isoLexicalToIso('2026-12-31T23:59:59.900'), '2027-01-01T00:00:00');
  // 恰好半秒：看原文的小数位进位。时区后缀不参与。
  assert.equal(values.isoLexicalToIso('2026-09-05T05:32:00.500Z'), '2026-09-05T05:32:01');
  assert.equal(values.isoLexicalToIso('2026-09-05T05:32:00.5'), '2026-09-05T05:32:01');
  assert.equal(values.isoLexicalToIso('2026-09-05T05:59:59.5+05:30'), '2026-09-05T06:00:00');
  assert.equal(values.isoLexicalToIso('2028-02-28T23:59:59.5'), '2028-02-29T00:00:00');
  assert.equal(values.isoLexicalToIso('9999-12-31T23:59:59.5'), '');
  // 毫秒以下的位数只决定毫秒的进位：0.4994 秒是 499 毫秒，不进位；0.4995 秒起算 500 毫秒，进到下一秒。
  assert.equal(values.isoLexicalToIso('2026-09-05T05:32:00.4994999999'), '2026-09-05T05:32:00');
  assert.equal(values.isoLexicalToIso('2026-09-05T05:32:00.4995'), '2026-09-05T05:32:01');
  assert.equal(values.isoLexicalToIso('2026-09-05T05:32:00.9996'), '2026-09-05T05:32:01');
  for (let second = 0; second < 60; second += 1) {
    const base = `2026-09-05T05:32:${String(second).padStart(2, '0')}`;
    assert.equal(values.isoLexicalToIso(`${base}.499`), base, base);
  }
  for (const bad of ['', '2026-02-30T00:00:00', '08/12/2026', 'someday', null]) {
    assert.equal(values.isoLexicalToIso(bad), '', `应不认：${bad}`);
  }
});

test('同一时刻写成日期序号和 ISO 日期读出来是同一秒：半秒的时刻存成序号后不是正好一半，也要进到下一秒', () => {
  // 审查里的例子：46270.00015625 是 2026-09-05 00:00:13.5。
  assert.equal(values.excelSerialToIso(Number('46270.00015625')), '2026-09-05T00:00:14');
  assert.equal(values.isoLexicalToIso('2026-09-05T00:00:13.500'), '2026-09-05T00:00:14');
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  const both = (milliseconds) => {
    const seconds = Math.floor(milliseconds / 1000);
    const iso = `2026-09-05T${pad(Math.floor(seconds / 3600))}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}.${pad(milliseconds % 1000, 3)}`;
    return [values.excelSerialToIso(46270 + milliseconds / 86400000), values.isoLexicalToIso(iso), iso];
  };
  // 一天里每个半秒的时刻，加上毫秒级的抽样。
  for (let half = 1; half < 172800; half += 2) {
    const [serial, iso, written] = both(half * 500);
    assert.equal(serial, iso, written);
  }
  for (let milliseconds = 0; milliseconds < 86400000; milliseconds += 9973) {
    const [serial, iso, written] = both(milliseconds);
    assert.equal(serial, iso, written);
  }
  assert.deepEqual(both(86399500).slice(0, 2), ['2026-09-06T00:00:00', '2026-09-06T00:00:00']);
  assert.deepEqual(both(499).slice(0, 2), ['2026-09-05T00:00:00', '2026-09-05T00:00:00']);
});

test('存进库里的时间文本：秒不为 0 时带上秒，读回来是同一个时间；界面显示仍只到分钟', () => {
  for (const iso of ['2026-09-05T05:32:00', '2026-09-05T09:13:42', '2026-12-31T00:00:07', '2026-12-31T12:00:59', '2026-01-01T23:59:01']) {
    assert.equal(values.parseApprovedOnText(values.formatApprovedOnText(iso)), iso);
  }
  assert.equal(values.formatApprovedOnText('2026-09-05T09:13:42'), '2026/9/5 9:13:42 AM');
  assert.equal(values.formatApprovedOnText('2026-09-05T05:32:00'), '2026/9/5 5:32 AM');
  assert.equal(values.formatApprovedOnDisplay('2026-09-05T09:13:42'), '2026/9/5 9:13 AM');
  assert.equal(values.formatApprovedOnText('bad'), '');
});
