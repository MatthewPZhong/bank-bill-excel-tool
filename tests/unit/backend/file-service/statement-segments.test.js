'use strict';

// v3.2.38（B386、B388 ⚠️ 资金口径）：账单分几段、其中一段读不准时整份拒绝；现在能读对的照常读全
//   （spec：changes/v3.2.38/fix/statement-multi-segment-misread/spec.md §3）。都用真实的 xlsx / csv 经 buildMappedRows 读取
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');

const { buildMappedRows } = require('../../../../src/backend/file-service');
const { buildLogicValueToken } = require('../../../../src/backend/file-service/logic-value');
const { buildExpectedSourceHeaders } = require('../../../../src/backend/file-service/variable-headers');
const { encodeCp932Csv } = require('../../../helpers/cp932-encoder');

const D1 = '2026-12-01';
const D2 = '2026-12-02';
const map = (date, credit, debit, extra = {}) => ({ BillDate: date, 'Credit Amount': credit, 'Debit Amount': debit, ...extra });
const BASIC = { headers: ['日期', '流水号', '币种', '收入', '支出'], mappingByField: map('日期', '收入', '支出', { Description: '流水号', Currency: '币种' }) };
const WITH_BALANCE = { headers: ['日期', '摘要', '币种', '收入', '支出', '余额'], mappingByField: map('日期', '收入', '支出', { Description: '摘要' }) };
const WITH_ACCOUNT = { headers: ['账号', '币种', '日期', '流水号', '收入', '支出'], mappingByField: map('日期', '收入', '支出', { Description: '流水号' }) };
const BLANK_COLUMN = { headers: ['日期', '摘要', '', '收入', '支出'], mappingByField: map('日期', '收入', '支出') };
const WITH_CURRENCY_NAMES = { headers: ['日期', '摘要', '收入(USD)', '支出(USD)', '余额(USD)'], mappingByField: map('日期', '收入(USD)', '支出(USD)') };
const SIGNED = {
  headers: ['日期', '摘要', '金额', '余额'], mappingByField: map('日期', '金额', '金额'), amountMappingRules: { mode: 'signed', signedAmountSourceField: '金额' }
};
const ruleOf = (conditionValue, targetField) => ({ conditionField: '借贷', conditionValue, mappedField: '金额', targetField });
const BY_FIELD = {
  headers: ['日期', '借贷', '金额', '摘要', '余额'],
  mappingByField: map('日期', '金额', '金额'),
  amountSplitByField: { enabled: true, rules: [ruleOf('贷', 'Credit Amount'), ruleOf('借', 'Debit Amount')] }
};

const H = BASIC.headers;
const FIRST = [[D1, 'T1', 'USD', 100, ''], [D1, 'T2', 'USD', '', 30]];
const SECOND = [[D2, 'T3', 'USD', 200, ''], [D2, 'T4', 'USD', '', 40]];
const without = (name, rows, headers = H) => rows.map((row) => row.filter((_cell, index) => headers[index] !== name));
const right = (rows) => rows.map((row) => ['', ...row]);

function writeFile(t, name, rows, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-segments-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, name);
  if (name.endsWith('.csv')) {
    fs.writeFileSync(filePath, rows.map((row) => row.join(',')).join('\n'));
  } else {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows, options), 'Sheet1');
    XLSX.writeFile(workbook, filePath);
  }
  return filePath;
}

function read(filePath, { headers, ...template }, options = {}) {
  const targets = Object.keys(template.mappingByField);
  return buildMappedRows({ inputFilePath: filePath, orderedTargetFields: targets, expectedSourceHeaders: headers, ...template, ...options });
}

// 每笔交易写成「收100」「支30」；日期一并核对
function transactions(mapped, template) {
  const targets = Object.keys(template.mappingByField);
  const at = (row, name) => row[targets.indexOf(name)];
  return mapped.slice(1).flatMap((row) => [['Credit Amount', '收'], ['Debit Amount', '支']]
    .filter(([name]) => Number(at(row, name) || 0) !== 0)
    .map(([name, side]) => `${at(row, 'BillDate')} ${side}${Number(at(row, name))}`));
}

function rejects(run, ...patterns) {
  assert.throws(run, (error) => {
    assert.equal(error.code, 'STATEMENT_SEGMENT_MISREAD', String(error.stack || error));
    patterns.forEach((pattern) => assert.match(error.message, pattern));
    return true;
  });
}

const FIRST_AND_SECOND = [`${D1} 收100`, `${D1} 支30`, `${D2} 收200`, `${D2} 支40`];
const SUMMARY = [['总收入笔数', 1], ['总收入金额', 100], ['总支出笔数', 1], ['总支出金额', 30]];

// [说明, 模板, 行, 提示里要写明的]
const MISREAD = [
  // B386：换了起始列
  ['后一段右移一列', BASIC, [H, ...FIRST, ...right([H, ...SECOND])], /第 4 行像另一段表头、下面还有交易，与第 1 行的表头比，不从同一列开始/],
  ['后一段右移一列，交易仍有值落在第一段的列上', WITH_ACCOUNT,
    [WITH_ACCOUNT.headers, ['7001', 'USD', D1, 'T1', 100, ''], ...right([WITH_ACCOUNT.headers, ['7002', 'USD', D2, 'T3', 200, '']])], /第 3 行像另一段表头.*不从同一列开始/],
  // B386：少列、多列
  ['后一段少一列', BASIC, [H, ...FIRST, ...without('币种', [H, ...SECOND])], /第 4 行像另一段表头.*没有「币种」/],
  ['前一段少一列', BASIC, [...without('币种', [H, ...FIRST]), H, ...SECOND], /第 1 行像另一段表头、下面还有交易，与第 4 行的表头比，没有「币种」/],
  ['后一段少两列', BASIC, [H, ...FIRST, ['日期', '收入', '支出'], [D2, 200, ''], [D2, '', 40]], /第 4 行像另一段表头.*没有「流水号」「币种」/],
  ['后一段多一列', BASIC, [H, ...FIRST, ['日期', '流水号', '柜台', '币种', '收入', '支出'], [D2, 'T3', 'A', 'USD', 200, '']], /第 4 行像另一段表头.*多了「柜台」/],
  ['后一段的表头行末尾带页码', BASIC, [H, ...FIRST, ['日期', '流水号', '收入', '支出', '2/3'], [D2, 'T3', 200, '']], /第 4 行像另一段表头/],
  ['模板有空白列，前一段没有这一列', BLANK_COLUMN, [['日期', '摘要', '收入', '支出'], [D1, 'T1', 100, ''], BLANK_COLUMN.headers, [D2, 'T3', '', 200, '']],
    /第 1 行像另一段表头.*列的顺序或位置不同/],
  ['少一列，又是双行表头', BASIC, [...without('币种', [H, ['Date', 'Ref', 'CCY', 'In', 'Out'], ...FIRST]), H, ...SECOND], /第 1 行像另一段表头/],
  ['少一列，表头与交易之间有账户信息', BASIC, [['日期', '流水号', '收入', '支出'], ['账户名称', 'ABC LTD'], [D1, 'T1', 100, ''], H, ...SECOND], /第 1 行像另一段表头/],
  ['少一列的一段里，有一行收支同时有数', BASIC, [['日期', '流水号', '收入', '支出'], [D1, 'T1', 100, ''], [D1, 'T2', '', 30], [D1, 'T5', 5, 5], [D1, 'T6', 6, ''], H, ...SECOND],
    /第 1 行像另一段表头/],
  ['第一段没有交易，第二段少一列', BASIC, [H, ['账号', '7001000003'], ...without('币种', [H, ...SECOND])], /第 3 行像另一段表头/],
  ['后一段的表头行里夹着账号，提示只留末四位', BASIC, [H, ...FIRST, ['日期', 'AB12CDEF7001000002', '币种', '收入', '支出'], [D2, 'T3', 'USD', 200, '']], /没有「流水号」，多了「AB12CDEF\*{6}0002」/],
  // B386：改了列名
  ['前一段改了发生额的列名', BASIC, [['日期', '流水号', '币种', '入账金额', '支出'], ...FIRST, H, ...SECOND], /第 1 行像另一段表头.*没有「收入」，多了「入账金额」/],
  ['前一段改了日期的列名', BASIC, [['交易日期', '流水号', '币种', '收入', '支出'], ...FIRST, H, ...SECOND], /第 1 行像另一段表头.*没有「日期」，多了「交易日期」/],
  ['前一段有一个列名是空白', BASIC, [['日期', '流水号', '币种', '', '支出'], ...FIRST, H, ...SECOND], /第 1 行像另一段表头.*没有「收入」/],
  ['后一段的列名带另一种币种', WITH_CURRENCY_NAMES,
    [WITH_CURRENCY_NAMES.headers, [D1, 'T1', 100, '', 100], ['日期', '摘要', '收入(EUR)', '支出(EUR)', '余额(EUR)'], [D2, 'T3', 200, '', 200]], /第 3 行像另一段表头.*多了「收入\(EUR\)」/],
  // B386：换了位置，支出会读成收入
  ['后一段收支互换', BASIC, [H, ...FIRST, ['日期', '流水号', '币种', '支出', '收入'], [D2, 'T3', 'USD', '', 200]], /第 4 行像另一段表头.*列的顺序或位置不同/],
  ['后一段收支互换，又改了列名', BASIC, [H, ...FIRST, ['日期', '流水号', '币种', '借方', '贷方'], [D2, 'T3', 'USD', '', 200]], /第 4 行像另一段表头/],
  ['后一段整段换成英文', BASIC, [H, ...FIRST, ['Date', 'Ref', 'CCY', 'Debit', 'Credit'], [D2, 'T3', 'USD', '', 200]], /第 4 行像另一段表头.*没有「日期」「流水号」「币种」等 5 列/],
  ['按正负号区分收支，后一段金额与余额互换', SIGNED, [SIGNED.headers, [D1, 'T1', 100, 100], ['日期', '摘要', '余额', '金额'], [D2, 'T3', 300, 200]], /第 3 行像另一段表头/],
  ['按字段区分收支，后一段少一列', BY_FIELD, [BY_FIELD.headers, [D1, '贷', 100, '货款', 100], ['日期', '借贷', '摘要', '金额', '余额'], [D2, '借', '货款', 40, 60]], /第 3 行像另一段表头/],
  // 段间、表尾的小表恰好落在模板列上：照旧会读成交易
  ['小汇总表按位置落在收支列', BASIC, [H, ...FIRST, ['日期', '笔数', '币种', '收入合计', '支出合计'], [D1, 2, 'USD', 100, 30]], /第 4 行像另一段表头.*那里如果是汇总表，请删去/],
  ['没有交易的一段后面紧跟每日余额表，余额落在金额列上', SIGNED, [SIGNED.headers, [D1, 'T1', 100, 100], SIGNED.headers, ['日期', '币种', '余额'], [D2, 'USD', 1000]], /第 4 行像另一段表头/],
  ['同上，小表的表头是英文', SIGNED, [SIGNED.headers, [D1, 'T1', 100, 100], SIGNED.headers, ['Booking Date', 'CCY', 'Balance'], [D2, 'USD', 1000]], /第 4 行像另一段表头/],
  ['小汇总表的日期没有落在日期列上，金额会不带日期进明细', WITH_ACCOUNT,
    [WITH_ACCOUNT.headers, ['7001', 'USD', D1, 'T1', 100, ''], ['日期', '币种', '流水号', '笔数', '收入合计', '支出合计'], [D1, 'USD', '', 2, 100, '']], /第 3 行像另一段表头/],
  // B388：汇总行以后还有交易
  ['两段之间有汇总行', BASIC, [H, ...FIRST, SUMMARY[0], H, ...SECOND], /第 4 行是汇总行「总收入笔数」，软件读到这里就停止，其下第 5 行还有表头和交易。请把汇总行以后的内容拆成另一份文件/],
  ['汇总行以后有改过的表头', BASIC, [H, ...FIRST, SUMMARY[0], ...without('币种', [H, ...SECOND])], /第 4 行是汇总行.*其下第 5 行还有表头和交易/],
  ['汇总行以后有没有表头的交易', BASIC, [H, ...FIRST, SUMMARY[0], ['账户名称', 'ABC LTD'], ...SECOND], /第 4 行是汇总行.*其下第 6 行还有交易/],
  ['汇总行以后的金额带币种', BASIC, [H, ...FIRST, SUMMARY[0], [D2, 'T3', 'USD', 'USD 200.00', '']], /第 4 行是汇总行.*其下第 5 行还有交易/],
  ['第一列只是带汇总字样，这一行自己是交易', WITH_ACCOUNT, [WITH_ACCOUNT.headers, ['7001', 'USD', D1, 'T1', 100, ''], ['总收入金额调整', 'USD', D2, 'T3', 200, '']],
    /第 3 行第一列「总收入金额调整」带有汇总行的字样，软件读到这里就停止，这一行和后面的交易都没有读/]
];

// 现在就能读对的：[说明, 模板, 行]，读出来的交易都是 FIRST_AND_SECOND
const READABLE = [
  ['两段表头相同，各带账户信息', BASIC, [['账号', '7001000002', '币种', 'USD'], H, ...FIRST, ['账号', '币种'], ['7001000003', 'USD'], ['期初余额', 1000], H, ...SECOND]],
  ['表头上方有账户信息、查询条件、账户余额表', BASIC,
    [['交易明细'], ['查询日期', D1, D2], ['日期', D2, '币种', 'USD'], ['账号', '币种', '起始日期', '期初余额', '期末余额'], ['7001000002', 'USD', D1, 1000, 1070], H, ...FIRST, ...SECOND]],
  ['表头上方有每日合计，有的日期只有一侧', BASIC, [['日期', '收入', '支出'], [D1, 100, 30], [D2, 200, ''], ['2026-12-03', '', 5], H, ...FIRST, ...SECOND]],
  ['表头上方有分币种的每日合计', BASIC, [['日期', '币种', '收入', '支出'], [D1, 'USD', 100, 30], [D1, 'EUR', 10, ''], [D2, 'USD', 200, 40], H, ...FIRST, ...SECOND]],
  ['表头上方有每日余额', BASIC, [['日期', '币种', '余额'], [D1, 'USD', 1000], [D2, 'USD', 1100], H, ...FIRST, ...SECOND]],
  ['表尾有每日合计，不落在模板列上', BASIC, [H, ...FIRST, ...SECOND, ['日期', '收入', '支出'], [D1, 100, 30], [D2, '', 40]]],
  ['没有交易的一段后面紧跟每日余额表，不落在金额列上', BASIC, [H, ...FIRST, H, ['日期', '币种', '余额'], [D2, 'USD', 1000], H, ...SECOND]],
  ['每页小计后重复表头，小计金额写成 -', BASIC, [H, ...FIRST, ['本页小计', '', '', '-', '-'], H, ...SECOND, ['合计', '', '', '-', '-']]],
  ['中英双行表头，每页重复', BASIC, [H, ['Date', 'Ref', 'CCY', 'Credit', 'Debit'], ...FIRST, H, ['Date', 'Ref', 'CCY', 'Credit', 'Debit'], ...SECOND]],
  ['双行表头的英文在上、分组名在上', BASIC, [['', '', '', '发生额', '发生额'], ['Date', 'Ref', 'CCY', 'Credit', 'Debit'], H, ...FIRST, ...SECOND]],
  ['交易之间夹着落款、过页、金额写成「无」的小计', BASIC,
    [H, ...FIRST, ['制表人', '张三', '复核人', '李四', '王五'], ['转下页'], ['承前页', '', '', ''], ['本页小计', '', '无', '无', '无'], ['Prepared by', 'Zhang San', 'Checked by', 'Li Si', 'x'], ...SECOND]],
  ['交易之间夹着账号与币种，后面不重复表头', BASIC, [H, ...FIRST, ['账号', '币种'], ['7001000003', 'EUR'], ['账户名称', 'ABC LTD', '开户行', 'SCB', '收款人'], ...SECOND]],
  ['摘要里写着列名，续行只有文字', WITH_BALANCE,
    [WITH_BALANCE.headers, [D1, '收入', 'USD', 100, '', 100], ['', '余额调整', '说明'], [D1, '余额', 'USD', '', 30, 70], [D2, '支出', 'USD', 200, '', 270], ['', '收入', '', '', '', ''], [D2, 'x', 'USD', '', 40, 230]]],
  ['汇总行以后有打印说明、页码、期末余额', BASIC,
    [H, ...FIRST, ...SECOND, ...SUMMARY, ['打印时间', '2026-12-28 10:00:00'], [D2, '第 1 页', '', '', '共 1 页'], ['期末余额', 1070, '', D2], ['截止日期', D2, '期末余额', 1070]]],
  ['汇总行以后有带日期的期末余额', WITH_BALANCE,
    [WITH_BALANCE.headers, [D1, 'a', 'USD', 100, '', 100], [D1, 'b', 'USD', '', 30, 70], [D2, 'c', 'USD', 200, '', 270], [D2, 'd', 'USD', '', 40, 230], SUMMARY[0], [D2, '期末余额', 'USD', 230, '', 230]]],
  ['汇总行以后有别的小表、每日合计、没有交易的表头', BASIC,
    [H, ...FIRST, ...SECOND, SUMMARY[0], ['记账日', '币种', '类型', '期初余额', '期末余额'], [D1, 'USD', '活期', 1000, 1070], [D1, '两侧都有数', 'USD', 100, 30], H]]
];

for (const kind of ['csv', 'xlsx']) {
  test(`${kind}：有一段读不准、或汇总行以后还有交易时整份拒绝，写明行号与差在哪里`, (t) => {
    MISREAD.forEach(([label, template, rows, pattern]) => {
      const filePath = writeFile(t, `a.${kind}`, rows);
      try {
        rejects(() => read(filePath, template), pattern, new RegExp(`^账单「a\\.${kind}」有一段读不准，整份没有导入：`));
      } catch (error) {
        error.message = `${label}：${error.message}`;
        throw error;
      }
    });
  });

  test(`${kind}：账户信息、小表、小计、双行表头、落款与汇总行以后的说明都不误拦，交易读全`, (t) => {
    READABLE.forEach(([label, template, rows]) => {
      const mapped = read(writeFile(t, `a.${kind}`, rows), template);
      const got = transactions(mapped, template);
      // 小计、期初余额这类没有日期的行照旧读法，不在这里核对
      assert.deepEqual(got.filter((item) => item.startsWith('2026') && !/undefined/.test(item)), FIRST_AND_SECOND, label);
    });
  });
}

test('每天只有一侧有数的合计表：每一行都等于读到的交易之和时照常导入，对不上的照旧拒绝', (t) => {
  const header = WITH_BALANCE.headers;
  const totals = ['日期', '币种', '收入', '支出', '余额'];
  const [first, second, third] = [[D1, 'a', 'USD', 60, '', 1060], [D1, 'b', 'USD', 40, '', 1100], [D2, 'c', 'USD', '', 30, 1070]];
  const detail = [header, first, second, third];
  const all = [`${D1} 收60`, `${D1} 收40`, `${D2} 支30`];
  const noBalance = (rows) => rows.map((row) => row.slice(0, -1));
  const NO_BALANCE = { ...WITH_BALANCE, headers: header.slice(0, -1) };
  const passes = [
    ['一天两笔、一天一笔', WITH_BALANCE, [totals, [D1, 'USD', 100, '', 1100], [D2, 'USD', '', 30, 1070], ...detail], all],
    ['只有一笔，余额也相同', WITH_BALANCE, [totals, [D1, 'USD', 60, '', 1060], header, first], all.slice(0, 1)],
    ['没有余额列，有一天是两笔相加', NO_BALANCE, noBalance([totals, [D1, 'USD', 100, '', 1100], [D2, 'USD', '', 30, 1070], ...detail]), all],
    ['日期、金额的写法不同，另有笔数列', WITH_BALANCE, [[...totals, '笔数'], ['2026/12/01', 'USD', 'USD 100.00', '0.00', '1100.00', 2], ['20261202', 'USD', '-', '30.00', '1070.00', 1], ...detail], all],
    ['明细分两段，表头重复', WITH_BALANCE, [totals, [D1, 'USD', 100, '', 1100], [D2, 'USD', '', 30, 1070], header, first, second, header, third], all],
    ['在汇总行以后', WITH_BALANCE, [...detail, SUMMARY[0], totals, [D1, 'USD', 100, '', 1100], [D2, 'USD', '', 30, 1070]], all]
  ];
  passes.forEach(([label, template, rows, expected]) => {
    ['csv', 'xlsx'].forEach((kind) => assert.deepEqual(transactions(read(writeFile(t, `a.${kind}`, rows), template), template), expected, `${label}（${kind}）`));
  });

  const refused = [
    ['金额不等于当天之和', WITH_BALANCE, [totals, [D1, 'USD', 70, '', 1100], [D2, 'USD', '', 30, 1070], ...detail]],
    ['收入相等、支出对不上', WITH_BALANCE, [totals, [D1, 'USD', 100, '', 1100], header, first, second, [D1, 'c', 'USD', '', 30, 1070]]],
    ['少一天', WITH_BALANCE, [totals, [D1, 'USD', 100, '', 1100], ...detail]],
    ['多一天', WITH_BALANCE, [totals, [D1, 'USD', 100, '', 1100], [D2, 'USD', 5, '', 1105], header, first, second]],
    ['币种不同', WITH_BALANCE, [totals, [D1, 'EUR', 60, '', 1060], header, first]],
    // 两个账户同一天扣同样的费用
    ['一行对一笔，没有余额列', NO_BALANCE, noBalance([totals, [D1, 'USD', '', 10, 90], header, [D1, 'a', 'USD', '', 10, 90]])],
    ['一行对一笔，余额不同', WITH_BALANCE, [totals, [D1, 'USD', '', 10, 90], header, [D1, 'a', 'USD', '', 10, 490]]],
    ['一行对一笔，余额都是 0', WITH_BALANCE, [totals, [D1, 'USD', '', 10, 0], header, [D1, 'a', 'USD', '', 10, 0]]],
    // 合计表一定比模板少列：两个同额的账户，利息、余额都相同
    ['汇总行以后是另一个账户，表头完整、交易与余额都相同', WITH_BALANCE, [header, first, SUMMARY[0], ['账号', '7001000003'], header, first]]
  ];
  refused.forEach(([label, template, rows]) => {
    assert.throws(() => read(writeFile(t, 'a.csv', rows), template), (error) => error.code === 'STATEMENT_SEGMENT_MISREAD', label);
  });
});

test('Excel 日期单元格、日期序号与写成文本的日期一样判断', (t) => {
  const date = (text) => new Date(`${text}T00:00:00`);
  const dated = (rows) => rows.map((row) => row.map((cell) => (/^2026-/.test(String(cell)) ? date(cell) : cell)));
  const missing = writeFile(t, 'missing.xlsx', dated([...without('币种', [H, ...FIRST]), H, ...SECOND]), { cellDates: true });
  rejects(() => read(missing, BASIC), /第 1 行像另一段表头/);
  const afterSummary = writeFile(t, 'after.xlsx', [H, ...FIRST, SUMMARY[0], [46358, 'T3', 'USD', 200, '']]);
  rejects(() => read(afterSummary, BASIC), /其下第 5 行还有交易/);
  // 序号范围以外的整数不当成日期：编号、笔数
  assert.equal(read(writeFile(t, 'count.xlsx', [H, ...FIRST, SUMMARY[0], [12, '笔', 'USD', 200, '']]), BASIC).length, 3);
});

// ⚠️ 资金口径（B395）：分段核对与正式读取要用同一个日期顺序，否则认不出那一段下面有交易，整段漏读、不提示
test('日期顺序选「年月日时分秒」：14 位日期的多段账单同样判断，写成文本、数值都一样', (t) => {
  const compact = { dateParseOrder: 'YMDHMS' };
  const at = (rows, time, type = String) => rows.map((row) => [type(`${row[0].replaceAll('-', '')}${time}`), ...row.slice(1)]);
  const shorter = (rows) => without('币种', [H, ...rows]);
  for (const [name, type] of [['a.csv', String], ['text.xlsx', String], ['number.xlsx', Number]]) {
    const [first, second] = [at(FIRST, '181230', type), at(SECOND, '000000', type)];
    const run = (rows) => read(writeFile(t, name, rows), BASIC, compact);
    assert.deepEqual(transactions(run([H, ...first, H, ...second]), BASIC), FIRST_AND_SECOND, name);
    rejects(() => run([...shorter(first), H, ...second]), /第 1 行像另一段表头.*没有「币种」/);
    rejects(() => run([H, ...first, ...shorter(second)]), /第 4 行像另一段表头.*没有「币种」/);
    // 日期的列名也改了：从没有列名可依据的列里找
    rejects(() => run([['交易时间', ...H.slice(1)], ...first, H, ...second]), /第 1 行像另一段表头.*多了「交易时间」/);
    rejects(() => run([H, ...first, SUMMARY[0], ...second]), /其下第 5 行还有交易/);
    // 时、月超出范围的，读到时按无效日期拒绝；那一段读不到时也要拦下
    rejects(() => run([...shorter(at(FIRST, '996000', type)), H, ...second]), /第 1 行像另一段表头/);
  }
});

test('后一段表头的左边写着页码：照样认得出收支互换、少一列；与第一段相同的照常导入', (t) => {
  const paged = (page, rows) => rows.map((row, index) => [index === 0 ? page : '', ...row]);
  const run = (second, options) => read(writeFile(t, 'paged.csv', [...paged('1/2', [H, ...FIRST]), ...paged('2/2', second)]), BASIC, options);
  assert.deepEqual(transactions(run([H, ...SECOND]), BASIC), FIRST_AND_SECOND);
  const swapped = [['日期', '流水号', '币种', '支出', '收入'], [D2, 'T3', 'USD', 5, '']];
  rejects(() => run(swapped), /第 4 行像另一段表头.*列的顺序或位置不同/);
  // 换过位置的那一行表头已经被「过滤账单」去掉，也要拦下
  rejects(() => run(swapped, { preprocessRowFilterRules: [{ seq: 1, conditions: [{ field: '币种', op: '等于', value: 'USD' }] }] }), /第 4 行像另一段表头/);
  rejects(() => run(without('流水号', [H, ...SECOND])), /第 4 行像另一段表头.*没有「流水号」/);
  // 一行数据里碰巧有一格与列名相同，不是表头
  assert.equal(run([H, [D2, '收入', 'USD', 200, '']]).length, 4);
});

// spec D3：表头认得出、只在模板的列以外多一列，也不导入；多出来的列下面没有内容时不影响读取，照常导入
test('后一段只在末尾、左边多出一列：下面的交易写着内容时不导入，写明多了哪一列；页码、旁注与空列照常导入', (t) => {
  const build = (second, first = [H, ...FIRST]) => writeFile(t, 'wide.xlsx', [...first, ...second]);
  const widen = (name, values) => [[...H, name], ...SECOND.map((row, index) => [...row, values[index]])];
  rejects(() => read(build(widen('手续费', [3, ''])), BASIC), /第 4 行的表头比第 1 行的多了「手续费」，下面还有交易/);
  rejects(() => read(build([['手续费', ...H], ...SECOND.map((row) => [3, ...row])], [['', ...H], ...right(FIRST)]), BASIC), /第 4 行的表头比第 1 行的多了「手续费」/);
  rejects(() => read(build(widen('账号6222020000001234', ['甲', '乙'])), BASIC), /多了「账号\*{12}1234」/);
  [widen('手续费', ['', '']), widen('（续）', ['', '']), widen('2/3', ['', '']), widen('2/3', [1, 2])].forEach((second) => {
    assert.deepEqual(transactions(read(build(second), BASIC), BASIC), FIRST_AND_SECOND, String(second[0]));
  });
  // 第一段就有模板不取的列：模板只取其中一段连续的列，后一段的这些列相同、不同、没有都照常导入
  const first = [[...H, '备注'], ...FIRST.map((row) => [...row, '甲'])];
  assert.deepEqual(transactions(read(build(widen('备注', ['乙', '丙']), first), BASIC), BASIC), FIRST_AND_SECOND);
  assert.deepEqual(transactions(read(build(widen('手续费', [3, 4]), first), BASIC), BASIC), FIRST_AND_SECOND);
  assert.deepEqual(transactions(read(build([H, ...SECOND], first), BASIC), BASIC), FIRST_AND_SECOND);
  // 多出来的那一列只在没有发生额的行里有字
  assert.equal(read(build([[...H, '手续费'], ...SECOND.map((row) => [...row, '']), ['小计', '', '', '', '', '另计']]), BASIC).length > 4, true);
});

test('汇总行以后没有表头的交易：省略整数部分的小数、金额后带货币名称、时间超出范围的 14 位日期都算', (t) => {
  const run = (date, amount, options) => read(writeFile(t, 'tail.csv', [H, ...FIRST, SUMMARY[0], [date, 'T3', 'USD', '', amount]]), BASIC, options);
  ['0.50', '.50', '-.50', '5.00円', '5円', '5.00圆', '￥5', '5.00€'].forEach((amount) => rejects(() => run(D2, amount), /其下第 5 行还有交易/));
  ['20261202131313', '20261202240000', '20261302000000'].forEach((date) => rejects(() => run(date, 5, { dateParseOrder: 'YMDHMS' }), /其下第 5 行还有交易/));
  // 没有选「年月日时分秒」时 14 位数字是编号；页数、笔数不是金额
  assert.equal(run('20261202240000', 5).length, 3);
  ['共 1 页', '5笔', '.'].forEach((text) => assert.equal(run(D2, text).length, 3, text));
});

// ⚠️ 资金口径（B399）：两项设置一起用，提示里的日文是正常的文字
test('「原始账单为CP932 编码」的 csv 分几段：都读得准的照常导入，有一段读不准的整份拒绝', (t) => {
  const japanese = { headers: ['取引日', '摘要', '入金額', '出金額'], mappingByField: map('取引日', '入金額', '出金額', { Description: '摘要' }) };
  const cp932 = { readOptions: { textEncoding: 'cp932' } };
  const [first, second] = [[D1, '振込', 100, ''], [D2, '手数料', '', 40]];
  const write = (rows) => {
    const filePath = writeFile(t, 'jp.csv', []);
    fs.writeFileSync(filePath, encodeCp932Csv(rows));
    return filePath;
  };
  const both = write([japanese.headers, first, japanese.headers, second]);
  assert.deepEqual(transactions(read(both, japanese, cp932), japanese), [`${D1} 收100`, `${D2} 支40`]);
  const swapped = ['取引日', '摘要', '出金額', '入金額'];
  rejects(() => read(write([japanese.headers, first, swapped, second]), japanese, cp932), /第 3 行像另一段表头.*列的顺序或位置不同/);
  rejects(() => read(write([japanese.headers, first, ...without('摘要', [japanese.headers, second], japanese.headers)]), japanese, cp932), /第 3 行像另一段表头.*没有「摘要」/);
});

test('只有日期、发生额以外的列改名：同样拒绝，另提示可以勾选「模板表头字段不固定」；日期、发生额改名的不提示', (t) => {
  const hint = /只是这几列的名称常变的，可以在模板里勾选「模板表头字段不固定」/;
  const renamed = writeFile(t, 'renamed.csv', [H, ...FIRST, ['日期', '参考号', '币种', '收入', '支出'], ...SECOND]);
  rejects(() => read(renamed, BASIC), /没有「流水号」，多了「参考号」/, hint);
  const amount = writeFile(t, 'amount.csv', [H, ...FIRST, ['日期', '流水号', '币种', '贷方', '支出'], ...SECOND]);
  assert.throws(() => read(amount, BASIC), (error) => error.code === 'STATEMENT_SEGMENT_MISREAD' && !hint.test(error.message));
});

test('有好几处时提示列出前 5 处与总数，报错文件里全部列出', (t) => {
  const part = without('币种', [H, SECOND[0]]);
  const rows = [H, ...FIRST, ...Array.from({ length: 6 }, () => part).flat(), SUMMARY[0], H, ...SECOND];
  assert.throws(() => read(writeFile(t, 'many.csv', rows), BASIC), (error) => {
    assert.equal(error.code, 'STATEMENT_SEGMENT_MISREAD');
    assert.match(error.message, /第 4 行像.*第 12 行像.*；另有 2 处。按同一套列读.*。请把汇总行以后的内容拆成另一份文件/);
    assert.deepEqual(error.detailLines.map((line) => line.match(/第 \d+ 行/)[0]), ['第 4 行', '第 6 行', '第 8 行', '第 10 行', '第 12 行', '第 14 行', '第 16 行']);
    return true;
  });
});

test('被「过滤账单」排除的、不符合「按字段区分发生额」条件的行本来就不生成明细，不因此拒绝', (t) => {
  // 表尾小表的日期、数字都落在模板列上
  const tail = [['日期', '项目', '笔数', '收入合计', '支出合计'], [D2, '活期', 3, 300, '']];
  const filePath = writeFile(t, 'filter.csv', [H, ...FIRST, ...tail]);
  rejects(() => read(filePath, BASIC), /第 4 行像另一段表头/);
  const kept = read(filePath, BASIC, { preprocessRowFilterRules: [{ seq: 1, conditions: [{ field: '币种', op: '等于', value: 'USD' }] }] });
  assert.deepEqual(transactions(kept, BASIC), FIRST_AND_SECOND.slice(0, 2));

  const byField = (value) => writeFile(t, 'field.csv', [BY_FIELD.headers, [D1, '贷', 100, '货款', 100], [D1, '借', 30, '运费', 70], ['日期', '币种', '金额'], [D2, value, 170]]);
  assert.deepEqual(transactions(read(byField('USD'), BY_FIELD), BY_FIELD), FIRST_AND_SECOND.slice(0, 2));
  rejects(() => read(byField('借'), BY_FIELD), /第 4 行像另一段表头/);
});

test('拆分、特征值、逻辑取值的模板同样检查：按实际生效的取值看是不是交易', (t) => {
  const billSplit = {
    headers: ['日期', '类型', '币种', '交易金额', '手续费'],
    mappingByField: { BillDate: '日期', Currency: '币种', 'Credit Amount': '', 'Debit Amount': '' }
  };
  const splitRow = (seqNo, overrides) => ({
    seqNo, rowStatus: 'completed', currencySourceField: '币种', amountSourceField: '', creditSourceField: '', debitSourceField: '', mergedGroupSeq: null, isFeeBill: false, ...overrides
  });
  const options = {
    billSplitMerge: {
      enabled: true, reuseModuleMapping: true, billSplitMappingByTargetField: {},
      billSplitRows: [splitRow(1, { creditSourceField: '交易金额' }), splitRow(2, { debitSourceField: '手续费' })],
      billSplitAmountRules: [], signedAmountSourceField: '', signedAmountTargetSeqNos: [], byFieldAmountTargetSeqNos: [], feeAmountFormula: null, rowFilterRules: null
    }
  };
  const rows = [[D1, '货款', 'USD', 100, 1], [D2, '货款', 'USD', 200, 2]];
  assert.equal(read(writeFile(t, 'split.csv', [billSplit.headers, ...rows]), billSplit, options).length, 5);
  rejects(() => read(writeFile(t, 'split.csv', [billSplit.headers, rows[0], ...without('类型', [billSplit.headers, rows[1]], billSplit.headers)]), billSplit, options), /没有「类型」/);
  rejects(() => read(writeFile(t, 'split.csv', [billSplit.headers, rows[0], SUMMARY[0], rows[1]]), billSplit, options), /其下第 4 行还有交易/);

  // 日期写在摘要里（特征值）
  const feature = { headers: ['摘要', '流水号', '收入', '支出'], mappingByField: map('__FEATURE_FILTER__:f1', '收入', '支出') };
  const featureFilters = { f1: { id: 'f1', name: '日期', sourceField: '摘要', separator: 'space', digitsOnly: true, length: 8 } };
  const memo = (date) => `货款 ${date}`;
  const featureRows = [[memo('20261201'), 'T1', 100, ''], [memo('20261202'), 'T2', '', 40]];
  assert.deepEqual(transactions(read(writeFile(t, 'feature.csv', [feature.headers, ...featureRows]), feature, { featureFilters }), feature), ['20261201 收100', '20261202 支40']);
  rejects(() => read(writeFile(t, 'feature.csv', [feature.headers, featureRows[0], ['摘要', '流水号', '支出', '收入'], featureRows[1]]), feature, { featureFilters }), /第 3 行像另一段表头/);

  // 日期、收入各有两个候补列，按顺序取第一个有值的
  const logic = {
    headers: ['记账日', '交易日', '流水号', '收入', '退回', '支出'],
    mappingByField: map(buildLogicValueToken(['记账日', '交易日']), buildLogicValueToken(['收入', '退回']), '支出')
  };
  const logicRows = [[D1, '', 'T1', '', 100, ''], ['', D1, 'T2', '', '', 30], ['', D2, 'T3', '', 200, ''], [D2, '', 'T4', '', '', 40]];
  assert.deepEqual(transactions(read(writeFile(t, 'logic.csv', [logic.headers, ...logicRows]), logic), logic), FIRST_AND_SECOND);
  const shorter = without('流水号', [logic.headers, logicRows[2]], logic.headers);
  rejects(() => read(writeFile(t, 'logic.csv', [...shorter, logic.headers, ...logicRows.slice(0, 2)]), logic), /第 1 行像另一段表头.*没有「流水号」/);
  rejects(() => read(writeFile(t, 'logic.csv', [logic.headers, logicRows[0], SUMMARY[0], logicRows[1]]), logic), /其下第 4 行还有交易/);
});

test('勾选「模板表头字段不固定」的模板用同一套判断：汇总行以后没有表头的交易也拒绝；原有的检查照旧先报', (t) => {
  const headers = buildExpectedSourceHeaders({ headers: H, variableHeaderConfig: { enabled: true, fields: [{ header: '收入', slot: 1 }, { header: '支出', slot: 2 }] } });
  const variable = { ...BASIC, headers };
  const named = ['日期', '流水号', '币种', 'Dec In', 'Dec Out'];
  assert.deepEqual(transactions(read(writeFile(t, 'v.csv', [H, ...FIRST, named, ...SECOND]), variable), variable), FIRST_AND_SECOND);
  rejects(() => read(writeFile(t, 'v.csv', [named, ...FIRST, SUMMARY[0], ...SECOND]), variable), /其下第 5 行还有交易/);
  assert.throws(() => read(writeFile(t, 'v.csv', [named, ...FIRST, SUMMARY[0], H, ...SECOND]), variable), (error) => error.code === 'VARIABLE_HEADER_LAYOUT_MISMATCH');
});

test('余额账单与生成后的自动核对不做这项检查，照旧读取', (t) => {
  const filePath = writeFile(t, 'a.csv', [H, ...FIRST, SUMMARY[0], H, ...SECOND]);
  assert.equal(read(filePath, BASIC, { keepInvalidBillDateRows: true }).length, 3);
  const balance = { headers: ['日期', '账号', '余额'], mappingByField: { BillDate: '日期', MerchantId: '账号', Balance: '余额' } };
  const balanceFile = writeFile(t, 'b.csv', [balance.headers, [D1, '7001', 100], SUMMARY[0], balance.headers, [D2, '7001', 200]]);
  assert.equal(read(balanceFile, balance, { balanceStatement: true }).length, 2);
});
