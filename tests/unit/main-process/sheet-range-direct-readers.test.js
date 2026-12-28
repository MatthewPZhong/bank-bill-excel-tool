'use strict';

// v3.2.37（B382）⚠️ 资金口径：自己读工作表的入口，在工作表声明的范围（<dimension>）小于实际数据时也按实际内容读取。
//   每个入口都用同一份内容写两个文件：声明正确的与声明只到第 1 行数据的，两者读出的结果必须完全相同。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const XLSX = require('xlsx');

const { SUPPORTED_CURRENCIES, SYSTEM_OP_HEADERS } = require('../../../src/backend/vcc-financial-op/definitions');
const { readSystemOpSheetCandidates, readSystemOpSnapshots } = require('../../../src/backend/vcc-financial-op/system-op-importer');
const { openRichWorkbook } = require('../../../src/backend/xlsx/rich-workbook');
const { BANK_STATEMENT_FIELDS } = require('../../../src/constants/bank-statement-fields');
const { parseFundTypeEnumWorkbook } = require('../../../src/constants/fund-type-enum');
const gatewayFix = require('../../../src/constants/gateway-bill-recon-fields');
const { GATEWAY_RECON_FIELDS } = require('../../../src/constants/gateway-recon-fields');
const { parseGatewayReconHeadersWorkbook } = require('../../../src/constants/gateway-recon-headers-loader');
const businessFix = require('../../../src/constants/recon-id-fix-fields');
const { parseBankAccountWorkbook } = require('../../../src/main-process/bank-accounts/workbook');
const { readBankStatement, readBankStatementHeaderRow, readGatewayRecon } = require('../../../src/main-process/bank-statement-io');
const reconIdFix = require('../../../src/main-process/recon-id-fix-io');
const { mergeToolboxFilesToXlsx } = require('../../../src/main-process/toolbox-merge-io');
const { rewriteDeclaredRange } = require('../../helpers/xlsx-declared-range');

const DATA_ROWS = 5;
const table = (headers) => [[...headers], ...Array.from({ length: DATA_ROWS }, (_unused, row) => headers.map((header) => `${header}-${row + 1}`))];

// 返回 [声明正确的文件, 声明偏小的文件]，两者同名、内容相同
function writePair(t, sheets, dimensionOf) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-range-direct-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return ['normal', 'stale'].map((kind) => {
    const workbook = XLSX.utils.book_new();
    sheets.forEach(([name, rows]) => XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), name));
    const filePath = path.join(root, kind, 'input.xlsx');
    fs.mkdirSync(path.dirname(filePath));
    XLSX.writeFile(workbook, filePath);
    return kind === 'stale' ? rewriteDeclaredRange(filePath, dimensionOf) : filePath;
  });
}

test('资金对账：银行对账单、网关账单读全 5 行，内容与声明正确的文件一致', (t) => {
  const [bank, staleBank] = writePair(t, [['渠道对账单', table(BANK_STATEMENT_FIELDS)]]);
  assert.equal(readBankStatement(staleBank).rowCount, DATA_ROWS);
  assert.deepEqual(readBankStatement(staleBank).rows, readBankStatement(bank).rows);
  const [gateway, staleGateway] = writePair(t, [['网关账单', table(GATEWAY_RECON_FIELDS)]]);
  assert.equal(readGatewayRecon(staleGateway).rowCount, DATA_ROWS);
  assert.deepEqual(readGatewayRecon(staleGateway).rows, readGatewayRecon(gateway).rows);
});

test('银行对账单：声明范围以外的多余列按表头列数不符拒绝，与声明正确时相同；用户版本结构照常识别', (t) => {
  const narrow = () => `A1:${XLSX.utils.encode_col(BANK_STATEMENT_FIELDS.length - 1)}2`;
  const files = writePair(t, [['渠道对账单', table([...BANK_STATEMENT_FIELDS, '多余列'])]], narrow);
  for (const filePath of files) {
    assert.throws(() => readBankStatement(filePath), {
      code: 'invalid-column-count', message: `表头列数不符：期望 ${BANK_STATEMENT_FIELDS.length} 列，实际 ${BANK_STATEMENT_FIELDS.length + 1} 列`
    });
    assert.equal(readBankStatementHeaderRow(filePath).at(-1), '多余列', '模板文件预检看到的表头相同');
    const current = readBankStatement(filePath, { sourceHeaders: [...BANK_STATEMENT_FIELDS, '多余列'] });
    assert.deepEqual([current.structure, current.rowCount], ['current', DATA_ROWS]);
  }
});

test('对账ID回改：单据、网关旧结果、网关新结果三种输入都读全各表', (t) => {
  const gatewayBills = [
    [gatewayFix.GATEWAY_BILL_SHEET_NAME, table(gatewayFix.GATEWAY_BILL_FIELDS)],
    [gatewayFix.CHANNEL_BILL_SHEET_NAME, table(gatewayFix.CHANNEL_BILL_FIELDS)],
    [gatewayFix.ORDER_REPAIR_SHEET_NAME_GATEWAY, table(gatewayFix.ORDER_REPAIR_FIELDS_GATEWAY)]
  ];
  const inputs = [
    ['business', [
      [businessFix.RECON_RESULT_SHEET_NAME, table(businessFix.RECON_RESULT_FIELDS)],
      [businessFix.BUSINESS_BILL_SHEET_NAME, table(businessFix.BUSINESS_BILL_FIELDS)],
      [businessFix.OPPONENT_BILL_SHEET_NAME, table(businessFix.OPPONENT_BILL_FIELDS)],
      [businessFix.ORDER_REPAIR_SHEET_NAME, table(businessFix.ORDER_REPAIR_FIELDS)]
    ]],
    ['gateway', [[gatewayFix.RECON_RESULT_SHEET_NAME_GATEWAY, table(gatewayFix.RECON_RESULT_FIELDS_GATEWAY)], ...gatewayBills]],
    ['gateway', [
      [reconIdFix.PRE_FUND_UNBALANCED_SHEET_NAME, table(reconIdFix.PRE_FUND_UNBALANCED_FIELDS)],
      [reconIdFix.PRE_FUND_BALANCED_SHEET_NAME, table(reconIdFix.PRE_FUND_BALANCED_FIELDS)],
      [reconIdFix.PRE_FUND_DUPLICATE_GATEWAY_SHEET_NAME, table(reconIdFix.DUPLICATE_GATEWAY_HEADERS)],
      ...gatewayBills
    ]]
  ];
  for (const [mode, sheets] of inputs) {
    const [normal, stale] = writePair(t, sheets);
    const result = reconIdFix.readReconIdFixFile(stale, mode).sheets;
    assert.deepEqual([result.reconResult.length, result.businessBills.length, result.opponentBills.length], [DATA_ROWS, DATA_ROWS, DATA_ROWS]);
    assert.deepEqual(result, reconIdFix.readReconIdFixFile(normal, mode).sheets);
  }
});

test('对账ID回改：声明的列数偏少时，表头仍按整行读取', (t) => {
  const sheets = [[businessFix.BUSINESS_BILL_SHEET_NAME, table(businessFix.BUSINESS_BILL_FIELDS)]];
  const [, stale] = writePair(t, sheets, () => 'A1:B2');
  assert.deepEqual(reconIdFix.readReconIdFixSheetHeaders(stale, [businessFix.BUSINESS_BILL_SHEET_NAME]), [[...businessFix.BUSINESS_BILL_FIELDS]]);
});

test('账户管理：银行账户表的账户行与 Excel 行号读全', (t) => {
  const headers = ['银行/通道简称', '银行账号', '账户状态', '开户日期'];
  const parse = (filePath) => parseBankAccountWorkbook(fs.readFileSync(filePath), {
    fileName: 'input.xlsx', expectedHeaders: headers, structureName: '清结算银行账户表', channelHeader: headers[0]
  });
  const [normal, stale] = writePair(t, [['账户', table(headers)]]);
  assert.deepEqual(parse(stale).rows.map((row) => row.excelRowNumber), [2, 3, 4, 5, 6]);
  assert.deepEqual(parse(stale), parse(normal));
});

test('模板文件：FundType 枚举的取值、网关账单的表头字段读全', (t) => {
  const [normal, stale] = writePair(t, [['Sheet1', [['FundType'], ['Inbound'], ['Outbound'], ['Fee']]]]);
  assert.deepEqual(parseFundTypeEnumWorkbook(XLSX.readFile(stale)), ['Inbound', 'Outbound', 'Fee']);
  assert.deepEqual(parseFundTypeEnumWorkbook(XLSX.readFile(normal)), ['Inbound', 'Outbound', 'Fee']);
  const [, staleHeaders] = writePair(t, [['网关账单', [[...GATEWAY_RECON_FIELDS]]]], () => 'A1:B1');
  assert.deepEqual(parseGatewayReconHeadersWorkbook(XLSX.readFile(staleHeaders)), [...GATEWAY_RECON_FIELDS]);
});

test('VCC 系统财务OP：正式导入的逐行读取与整表读取都读全九个币种', async (t) => {
  const values = { 账单日期: '2026-05-31', 主体: 'PPHK', 业务部门: 'VCC', 创建时间: '2026-07-03 09:37:43' };
  const rows = SUPPORTED_CURRENCIES.map((currency, index) => SYSTEM_OP_HEADERS.map((header) => {
    if (header === '币种') return currency;
    if (header === '财务余额' || header === '财务主体余额') return index + 1.25;
    return values[header] ?? 0;
  }));
  const [normal, stale] = writePair(t, [['System', [[...SYSTEM_OP_HEADERS], ...rows]]]);
  const expected = Object.fromEntries(SUPPORTED_CURRENCIES.map((currency, index) => [currency, String(index + 1.25)]));
  for (const filePath of [normal, stale]) {
    const workbook = await openRichWorkbook(filePath, { memoryBudgetBytes: 64 * 1024 * 1024, lruMaxEntries: 8192 });
    try {
      const streamed = await readSystemOpSheetCandidates({ filePath, fileName: 'input.xlsx' },
        { sheetIndex: 0, sheetName: 'System', headerRow: 1 }, '2026-05', workbook);
      assert.deepEqual(streamed.validationErrors, []);
      assert.deepEqual({ ...streamed.snapshots[0].balances }, expected);
    } finally {
      await workbook.close();
    }
    assert.deepEqual({ ...readSystemOpSnapshots(filePath, '2026-05', 'System')[0].balances }, expected);
  }
});

test('工具箱合并：xlsx 的各工作表逐行读取，不受声明范围影响', async (t) => {
  const [, stale] = writePair(t, [['A', table(['日期', '金额'])], ['B', table(['日期', '金额'])]]);
  const savePath = path.join(path.dirname(stale), 'merged.xlsx');
  await mergeToolboxFilesToXlsx({ filePaths: [stale], savePath });
  const workbook = XLSX.readFile(savePath);
  assert.equal(XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1 }).length, 1 + DATA_ROWS * 2);
});
