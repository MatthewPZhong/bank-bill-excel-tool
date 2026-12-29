// 平盘资金性质校验 集成验证（真实 AppDatabase 完整启动迁移 + 真实账户管理服务 + 真实 xlsx 读写 + 真实后台线程）
//   覆盖：只有销账目录表的旧库升级后补建 position_fund_* 五张表、原有数据不变，重启可重复迁移；随包模板的表头可直接作为导入表头；
//         共用的分工表、账单修复表在销账里导入后这边直接可用；缺订单表、缺账户表、缺买入方流水依次说明，补导两次后运行；
//         待确认表八张工作表用另一套读取器回读；调拨只有发生额相等、加上手续费就不等的列入待确认，写明差的是手续费；回导调整后还有待确认的行，提醒后仍然确认；
//         结果只含最后有改动的行，46 列除 FundType、换汇渠道外与原表逐格相同，命中明细与实际改动逐行一致；调拨平盘对账单与独立写定的期望一致；
//         重启后批次仍在、未登记的数据文件被清理；换掉共用的表后两个功能未确认的结果一起作废，旧批次仍能逐字节导出那张表的原始文件；
//         上一批次登记过归属的流水，这次归到另一张调拨单时列入待确认；主库只有目录行、不含流水数据；活动日志不含单号、账号与金额。
//
// 目录表在主库 position_fund_*，数据在 {userData}/run-data/position-fund-nature/；共用的两张表在 run-data/position-recon/。全部数据为临时合成数据。
// 用法：node scripts/integration/position-fund-nature-pipeline.js

'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const XLSX = require('xlsx');

const { AppDatabase } = require('../../src/backend/database');
const { loadFundTypeEnum } = require('../../src/constants/fund-type-enum');
const { STRUCTURE_RESOURCE_ID, createBankAccountService } = require('../../src/main-process/bank-accounts/service');
const { createTemplateResourceService } = require('../../src/main-process/template-resources/service');
const { createPositionReconFeatures } = require('../../src/main-process/position-recon');

const ROOT = path.join(__dirname, '..', '..');
const TEMPLATE_DIR = path.join(ROOT, 'assets', '平盘对账数据处理');
const TABLES = ['position_fund_batches', 'position_fund_inputs', 'position_fund_original_refs', 'position_fund_runs', 'position_fund_versions'];

// 用 SheetJS 回读（与写出所用的 ExcelJS 不是同一套实现）。
function readBack(filePath) {
  const workbook = XLSX.readFile(filePath, { cellNF: true });
  return Object.fromEntries(workbook.SheetNames.map((name) => [name, XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, defval: null, raw: true })]));
}
const headerOf = (filePath) => Object.values(readBack(filePath))[0][0];
const templateHeader = (name) => headerOf(path.join(TEMPLATE_DIR, `${name}.xlsx`));
async function writeSheet(filePath, sheetName, headers, rows) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName);
  sheet.addRow(headers);
  for (const row of rows) sheet.addRow(headers.map((header) => row[header] ?? null));
  await workbook.xlsx.writeFile(filePath);
  return filePath;
}
const pick = (rows, ...headers) => rows.slice(1).map((row) => headers.map((header) => row[rows[0].indexOf(header)]));
const sha = (filePath) => createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');

// 换汇渠道：Alex 负责 FX-HSBC、FX-SCB，Blake 负责 FX-UBS。渠道、单号、账号、金额均为虚构。
const ASSIGNMENT_ROWS = [{ 序号: 1, 换汇渠道: 'FX-HSBC', 现有分工: 'Alex' }, { 序号: 2, 换汇渠道: 'FX-SCB', 现有分工: 'Alex' }, { 序号: 3, 换汇渠道: 'FX-UBS', 现有分工: 'Blake' }];
const mapping = (bank, region, fx, extra = {}) => ({ 主体: 'SUB', 映射换汇渠道: fx, 状态: '启用', 清结算渠道名: bank, 开户地: region, 映射类型: '清结算渠道映射', ...extra });
const MAPPING_ROWS = [mapping('HSBC', 'SG', 'FX-HSBC'), mapping('SCB', 'GB', 'FX-SCB'), mapping('UBS', 'LU', 'FX-UBS'), mapping('UBS', 'LU', 'FX-SCB', { 状态: '停用' }), mapping('UBS', 'LU', 'FX-SCB', { 映射类型: '业务侧渠道映射' })];
const HSBC = { Channel: 'HSBC', 地区: 'SG' };
const UBS = { Channel: 'UBS', 地区: 'LU' };
const bank = (biz, type, values) => ({ BizId: biz, BillDate: '2026-12-01', MerchantId: 'NET001', Currency: 'USD', FundType: type, ...HSBC, ...values });
// T1：HSBC-SG 付 1000 USD、UBS-LU 收 7800 HKD（我是发起方）。T2：UBS-LU 付 50 EUR、HSBC-SG 收 55 USD（我是买入方）。
// T3、T4：两张单合成银行一行付款 1200 USD（多对1），各自在 SCB-GB 收 EUR。T5：币种相同的普通调拨。T6：1对多，付款拆成两行。T8：付款只有发生额等于调拨单。
const transfer = (no, [pay, payRegion, outCurrency, out], [recv, recvRegion, inCurrency, into], main = '') => ({ 账期日期: '2026-12-01', 付款银行: pay, 付款账户名: `主体-${payRegion}-${pay}-1001-${outCurrency}`,
  收款银行: recv, 收款账户名: `主体-${recvRegion}-${recv}-2002-${inCurrency}`, 主对账Id: main, 订单号: no, 付款币种: outCurrency, 付款金额: out, 收款币种: inCurrency, 收款金额: into });
const TRANSFER_ROWS = [
  transfer('ORD-T1', ['HSBC', 'SG', 'USD', 1000], ['UBS', 'LU', 'HKD', 7800]), transfer('ORD-T2', ['UBS', 'LU', 'EUR', 50], ['HSBC', 'SG', 'USD', 55]),
  transfer('ORD-T3', ['HSBC', 'SG', 'USD', 500], ['SCB', 'GB', 'EUR', 450]), transfer('ORD-T4', ['HSBC', 'SG', 'USD', 700.5], ['SCB', 'GB', 'EUR', 630]),
  transfer('ORD-T5', ['HSBC', 'SG', 'USD', 20], ['SCB', 'GB', 'USD', 20], 'MAIN-T5'), transfer('ORD-T6', ['SCB', 'GB', 'EUR', 90], ['HSBC', 'SG', 'USD', 100]),
  transfer('ORD-T8', ['HSBC', 'SG', 'USD', 300], ['SCB', 'GB', 'SGD', 402])
];
const repair = (no, side, type, reference, currency, amount, id = `${no}-${side}`) => ({ 本地订单号: no, OriginBillSource: `gateway_fundTransfer-${side}`, Type: type, Reference: reference, Currency: currency, Amount: amount,
  处理结果: '修复成功', OriginBillBizId: `O-${no}-${side}`, ReconBillBizId: `R-${id}` });
const REPAIR_ROWS = [
  repair('ORD-T1', 'out', '1对1', 'REF-1O', 'USD', 1000), repair('ORD-T1', 'in', '1对1', 'REF-1I', 'HKD', 7800), repair('ORD-T2', 'out', '1对1', 'REF-2O', 'EUR', 50), repair('ORD-T2', 'in', '1对1', 'REF-2I', 'USD', 55),
  repair('ORD-T3', 'out', '多对1', 'REF-34', 'USD', 500, 'M34'), repair('ORD-T4', 'out', '多对1', 'REF-34', 'USD', 700.5, 'M34'), repair('ORD-T3', 'in', '1对1', 'REF-3I', 'EUR', 450), repair('ORD-T4', 'in', '1对1', 'REF-4I', 'EUR', 630),
  repair('ORD-T6', 'out', '1对多', 'REF-6A', 'EUR', 40, 'M6A'), repair('ORD-T6', 'out', '1对多', 'REF-6B', 'EUR', 50, 'M6B'), repair('ORD-T6', 'in', '1对1', 'REF-6I', 'USD', 100),
  repair('ORD-T8', 'out', '1对1', 'REF-8O', 'USD', 300), repair('ORD-T8', 'in', '1对1', 'REF-8I', 'SGD', 402)
];
const BANK_ROWS = [
  bank('B01', 'FundTransfer-out', { 'Debit Amount': 1000, ReconciliationId: 'REF-1O', 'Payee CardNo': '000123', 'Payment Detail': '首行\n次行' }),
  bank('B02', 'FundTransfer-in', { 'Credit Amount': 55, ReconciliationId: 'REF-2I' }),                                                       // 我是买入方：由发起方回填
  bank('B03', 'FundTransfer-out', { 'Debit Amount': 1200.5, ReconciliationId: 'REF-34' }),
  bank('B04', 'FundTransfer-in', { 'Credit Amount': 450, Currency: 'EUR', ReconciliationId: 'REF-3I', Channel: 'SCB', 地区: 'GB' }),
  bank('B05', 'FundTransfer-in', { 'Credit Amount': 629, 'Extra Fee': 1, Currency: 'EUR', ReconciliationId: 'REF-4I', Channel: 'scb', 地区: 'gb' }), // 加 Extra Fee 才相等；大小写不同
  bank('B06', 'Fundtransfer-out&FX', { 'Debit Amount': 20, ReconciliationId: 'MAIN-T5', fxChannel: 'FX-HSBC' }),                               // 普通调拨标成了换汇：改回
  bank('B07', 'FundTransfer-out', { 'Debit Amount': 40, Currency: 'EUR', ReconciliationId: 'REF-6A', Channel: 'SCB', 地区: 'GB' }),
  bank('B08', 'FundTransfer-out', { 'Debit Amount': 50, Currency: 'EUR', ReconciliationId: 'REF-6B', Channel: 'SCB', 地区: 'GB' }),
  bank('B09', 'FundTransfer-in', { 'Credit Amount': 100, ReconciliationId: 'REF-6I' }),
  bank('B10', 'Inbound', { 'Credit Amount': 5, ReconciliationId: 'IN-FX' }), bank('B11', 'Inbound', { 'Credit Amount': 6, ReconciliationId: 'IN-NONE' }),
  bank('B12', 'Others', { 'Credit Amount': 7, 'Payee CardNo': '900100200', 'Drawee CardNo': 'X900300400X' }),
  bank('B13', 'Fundtransfer-in&FX', { 'Credit Amount': 8, ReconciliationId: 'NOWHERE' }), bank('B14', 'HX-in', { 'Credit Amount': 9 }), bank('B15', 'FX-sell', { 'Debit Amount': 10, Channel: 'SCB', 地区: 'GB' }),
  bank('B16', 'Inbound', { 'Credit Amount': 11, ReconciliationId: 'IN-FX', ...UBS }),                                                         // 别人的渠道
  bank('B17', 'FundTransfer-out', { 'Debit Amount': 300, 'Extra Fee': 2, ReconciliationId: 'REF-8O' }),                                       // 只有发生额相等：不算对上
  bank('B18', 'FundTransfer-in', { 'Credit Amount': 402, Currency: 'SGD', ReconciliationId: 'REF-8I', Channel: 'SCB', 地区: 'GB' })
];
const BUYER_ROW = bank('U01', 'FundTransfer-in', { 'Credit Amount': 7800, Currency: 'HKD', ReconciliationId: 'REF-1I', 'Account Reference': '00012', ...UBS });
// 最后有改动的行：[BizId, FundType, 换汇渠道]，B11 由人工调整。
const EXPECTED = [['B01', 'Fundtransfer-out&FX', 'FX-HSBC'], ['B03', 'Fundtransfer-out&FX', 'FX-HSBC'], ['B04', 'Fundtransfer-in&FX', 'FX-HSBC'], ['B05', 'Fundtransfer-in&FX', 'FX-HSBC'], ['B06', 'FundTransfer-out', null],
  ['B07', 'Fundtransfer-out&FX', 'FX-SCB'], ['B08', 'Fundtransfer-out&FX', 'FX-SCB'], ['B09', 'Fundtransfer-in&FX', 'FX-SCB'], ['B10', 'Inbound&FX', 'FX-HSBC'], ['B11', 'Inbound&FX', 'FX-HSBC'], ['B12', 'Others&FX', 'FX-HSBC'],
  ['B15', 'FX-sell', 'FX-SCB'], ['B18', 'Fundtransfer-in&FX', 'FX-HSBC'], ['U01', 'Fundtransfer-in&FX', 'FX-HSBC']];

async function run() {
  console.log('==== 平盘资金性质校验 导入、运行、调整、确认与导出 集成验证 ====');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'position-fund-nature-pipeline-'));
  const userData = path.join(temporary, 'userData');
  const files = path.join(temporary, 'files');
  for (const directory of [userData, files]) fs.mkdirSync(directory, { recursive: true });
  const dbPath = path.join(userData, 'tool-data.sqlite');
  const dataRoot = path.join(userData, 'run-data', 'position-fund-nature');
  const file = (name) => path.join(files, name);
  const list = (name) => fs.readdirSync(path.join(dataRoot, name)).sort();

  const logs = [];
  let tick = 0;
  let database;
  let accounts;
  let fund;
  let writeoff;
  // 与 main.js 相同的接法：账户管理用真实服务，FundType 枚举与识别结构取随包的。
  const start = () => {
    database = new AppDatabase(dbPath);
    database.init();
    const templates = createTemplateResourceService({ appRoot: ROOT, appVersion: 'integration', userDataRoot: userData, store: database });
    accounts = createBankAccountService({ userDataRoot: userData, store: database, appVersion: 'integration', resolveStructure: () => templates.currentInputStructure(STRUCTURE_RESOURCE_ID) });
    const features = createPositionReconFeatures({ catalogs: database.positionReconCatalogs(), settings: { get: (key) => database.getSetting(key), set: (key, value) => database.setSetting(key, value) },
      userDataDir: userData, log: (entry) => logs.push(entry), now: () => new Date(2026, 11, 24, 9, 30, tick++),
      sources: { fundTypes: async () => loadFundTypeEnum(path.join(ROOT, 'assets', 'FundType枚举值.xlsx')), bankHeaders: async () => null,
        accountMeta: () => accounts.getSnapshotMeta(), accountRows: () => accounts.listAccounts() } });
    fund = features.of('fund-nature');
    writeoff = features.of();
  };
  const restart = () => { database.close(); start(); };
  start();
  const ok = (result) => { assert.equal(result.status, 'success', JSON.stringify(result)); return result; };
  const inputOf = (kind) => fund.getState().inputs.find((item) => item.kind === kind);
  const importAccounts = async (name, currency) => {
    const headers = headerOf(path.join(ROOT, 'assets', '清结算银行账户表.xlsx'));
    const filePath = await writeSheet(file(name), '账户', headers, [{ 银行账号: '900100200', 账户性质: '自有', 币种: 'USD', 账户状态: '正常', '银行/通道简称': 'HSBC' },
      { 银行账号: '900300400', 账户性质: '客资', 币种: currency, 账户状态: '正常', '银行/通道简称': 'HSBC' }]);
    accounts.rememberPickedFile(filePath);
    ok(await accounts.commitImport({ importToken: ok(await accounts.prepareImport({ filePath })).importToken }));
  };
  const results = [];
  const headers = {};
  const inputs = {};
  let firstBatch = null;

  const cases = [
    ['旧库（只有销账的目录表）升级：补建五张表，原有设置与目录行不变；重启时迁移可重复执行', async () => {
      const names = () => database.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'position_fund_%' ORDER BY name").all().map((row) => row.name);
      assert.deepEqual(names(), TABLES);
      inputs.assignment = await writeSheet(file('分工.xlsx'), 'Sheet1', ['序号', '换汇渠道', '现有分工'], ASSIGNMENT_ROWS);
      ok(await writeoff.importFile({ kind: 'assignment', filePath: inputs.assignment }));
      for (const table of TABLES) database.db.exec(`DROP TABLE ${table}`);
      restart();
      assert.deepEqual(names(), TABLES);
      assert.equal(inputOf('assignment').rowCount, 3);
      restart();
      assert.deepEqual([names(), inputOf('assignment').rowCount], [TABLES, 3]);
    }],
    ['随包模板的表头就是导入要求的表头；账单修复表在销账里导入，这边直接可用', async () => {
      Object.assign(headers, { repair: templateHeader('账单修复表'), mapping: templateHeader('换汇渠道映射配置'), transfer: templateHeader('网关原始调拨订单'), inbound: templateHeader('网关原始入账订单'),
        outbound: templateHeader('网关原始出账订单'), payout: templateHeader('中台出金全量信息表'), bank: headerOf(path.join(ROOT, 'assets', '银行对账单.xlsx')) });
      assert.deepEqual([headers.bank.length, headers.transfer.length, headers.mapping.length, headers.inbound.length, headers.outbound.length, headers.payout.length], [46, 21, 14, 41, 37, 32]);
      for (const [kind, name, rows] of [['repair', '修复', REPAIR_ROWS], ['mapping', '映射', MAPPING_ROWS], ['transfer', '调拨', TRANSFER_ROWS], ['bank', '对账单', BANK_ROWS]]) {
        inputs[kind] = await writeSheet(file(`${name}.xlsx`), 'Sheet1', headers[kind], rows);
        ok(await (kind === 'repair' ? writeoff : fund).importFile({ kind, filePath: inputs[kind] }));
      }
      ok(await writeoff.saveAssignment({ column: '现有分工', value: 'Alex' }));
      ok(await fund.savePeriod({ period: '2026-12' }));
      const state = fund.getState();
      assert.deepEqual([state.stage, state.channels, state.period, writeoff.getState().period], ['ready', ['FX-HSBC', 'FX-SCB'], '2026-12', '2026-12']);
      assert.deepEqual(state.inputs.filter((item) => item.imported).map((item) => [item.kind, item.rowCount]), [['assignment', 3], ['repair', 13], ['mapping', 5], ['bank', 18], ['transfer', 7]]);
      // 只有表头的订单表也能导入（当期没有这类订单）。
      ok(await fund.importFile({ kind: 'payout', filePath: await writeSheet(file('中台.xlsx'), 'Sheet1', headers.payout, []) }));
    }],
    ['缺订单表、账户表、买入方流水依次说明；补导两次后运行，各去向的行数相加等于我的渠道的总行数', async () => {
      const lacking = await fund.run();
      assert.deepEqual([lacking.status, lacking.missing.map((item) => [item.kind, item.rows])], ['missing-orders', [['inbound', 2], ['account', 1]]]);
      const inbound = { orderNo: 'IN-1', tradeType: 'Inbound-VA', merchantId: 'NET001', reconId: 'IN-FX', currency: 'USD', originOutboundCurrency: 'EUR' };
      ok(await fund.importFile({ kind: 'inbound', filePath: await writeSheet(file('入账.xlsx'), 'Sheet1', headers.inbound, [inbound]) }));
      await importAccounts('账户.xlsx', 'HKD');
      const missing = await fund.run();
      assert.deepEqual([missing.status, missing.missing], ['missing-buyers', { count: 1, groups: [{ channel: 'UBS-LU', currency: 'HKD', count: 1, amount: '7800', situation: '有这个渠道，但没有这一笔', mismatch: false, skipped: false }] }]);
      ok(await fund.importFile({ kind: 'buyer', filePath: await writeSheet(file('买入方A.xlsx'), 'Sheet1', headers.bank, [bank('U02', 'FundTransfer-in', { 'Credit Amount': 1, Currency: 'HKD', ReconciliationId: 'ELSE', ...UBS })]) }));
      assert.equal((await fund.run()).status, 'missing-buyers');
      ok(await fund.importFile({ kind: 'buyer', filePath: await writeSheet(file('买入方B.xlsx'), 'Sheet1', headers.bank, [BUYER_ROW]) }));
      const { run: { stats } } = ok(await fund.run());
      assert.deepEqual(stats.counts, { verified: 0, changed: 12, initiator: 1, pending: 2, missed: 1, none: 1, kept: 0 });
      assert.deepEqual([stats.total, Object.values(stats.counts).reduce((sum, n) => sum + n, 0), stats.outside.changed, stats.missing.count], [17, 17, 1, 0]);
    }],
    ['待确认表八张工作表：去向、原因与建议值，调拨平盘对账单与渠道映射', async () => {
      const target = fund.resolveExport();
      assert.equal(target.mode, 'pending');
      ok(await fund.exportFile({ targetPath: file('待确认表.xlsx'), mode: 'pending' }));
      const book = readBack(file('待确认表.xlsx'));
      assert.deepEqual(Object.keys(book), ['待确认', '改动明细', '未命中', '由发起方回填', '缺买入方流水', '调拨平盘对账单', '渠道映射', '调整资金性质']);
      assert.deepEqual(pick(book.待确认, 'BizId', '原因', '建议FundType', '建议换汇渠道'), [['B13', '没找到调拨单，不知道发起方', 'Fundtransfer-in&FX', null], ['B17', '调拨单号对得上，差的是手续费', null, null]]);
      assert.match(pick(book.待确认, 'BizId', '判定依据')[1][1], /^Reference REF-8O：调拨单 ORD-T8 合计 300，流水 1 行合计 302（已加手续费，发生额 300），差 2，差的是手续费$/);
      assert.deepEqual(pick(book.由发起方回填, 'BizId', '建议FundType', '建议换汇渠道'), [['B02', 'Fundtransfer-in&FX', 'FX-UBS']]);
      assert.deepEqual(pick(book.未命中, 'BizId', 'FundType'), [['B11', 'Inbound']]);
      assert.equal(book.缺买入方流水.length, 1);
      assert.deepEqual(book.调拨平盘对账单[0], [...headers.transfer, '出-Reference', '入-Reference', '清结算付款银行', '清结算收款银行', '说明']);
      // T5 币种相同，不进这张表；T6 的出订单 1对多，两个 Reference 用“/”隔开。
      assert.deepEqual(pick(book.调拨平盘对账单, '订单号', '出-Reference', '入-Reference', '清结算付款银行', '清结算收款银行'), [['ORD-T1', 'REF-1O', 'REF-1I', 'HSBC-SG', 'UBS-LU'], ['ORD-T2', 'REF-2O', 'REF-2I', 'UBS-LU', 'HSBC-SG'],
        ['ORD-T3', 'REF-34', 'REF-3I', 'HSBC-SG', 'SCB-GB'], ['ORD-T4', 'REF-34', 'REF-4I', 'HSBC-SG', 'SCB-GB'], ['ORD-T6', 'REF-6A/REF-6B', 'REF-6I', 'SCB-GB', 'HSBC-SG'],
        ['ORD-T8', 'REF-8O', 'REF-8I', 'HSBC-SG', 'SCB-GB']]);
      assert.deepEqual(pick(book.渠道映射, '清结算渠道', '换汇渠道', '归属', '银行对账单行数'), [['HSBC-SG', 'FX-HSBC', '我的分工', 11], ['SCB-GB', 'FX-SCB', '我的分工', 6], ['UBS-LU', 'FX-UBS', '其他分工', 1]]);
      assert.equal(book.调整资金性质.length, 1);
    }],
    ['回导调整后还有待确认的行：先提醒，仍然确认后生成批次；结果 46 列只改两格，命中明细与实际改动一致', async () => {
      const lead = ['处理方式', '原因', '判定依据', '建议FundType', '建议换汇渠道'];
      const adjusted = ok(await fund.importAdjustments({ filePath: await writeSheet(file('调整.xlsx'), '调整资金性质', [...lead, ...headers.bank], [{ BizId: 'B11', FundType: 'inbound&fx', fxChannel: 'FX-HSBC' }]) }));
      assert.match(adjusted.message, /改值 1 行.*还有 2 行待确认；文件里没有运行标识/);
      const { revision } = fund.getState().run;
      assert.deepEqual([(await fund.confirm({ revision })).status, fund.getState().stage], ['unresolved', 'pending-confirm']);
      firstBatch = ok(await fund.confirm({ revision, force: true })).batch;
      assert.deepEqual([firstBatch.batchNo, fund.getState().stage, list('runs'), list('batches').length], ['2026-12v1', 'confirmed', [], 1]);
      const target = fund.resolveExport();
      assert.deepEqual([target.mode, target.defaultFileName], ['result', '平盘资金性质校验结果_2026-12v1.xlsx']);
      ok(await fund.exportFile({ targetPath: file('结果.xlsx'), mode: 'result', source: 'batch', batchId: target.batchId }));
      const rows = readBack(file('结果.xlsx')).渠道对账单;
      assert.deepEqual(rows[0], ['命中明细', '判定依据', ...headers.bank]);
      assert.deepEqual(pick(rows, 'BizId', 'FundType', 'fxChannel'), EXPECTED);
      const originals = new Map([...BANK_ROWS, BUYER_ROW].map((row) => [row.BizId, row]));
      for (const row of rows.slice(1)) {
        const original = originals.get(row[rows[0].indexOf('BizId')]);
        const changed = [];
        headers.bank.forEach((header, index) => {
          const [before, after] = [original[header] ?? null, row[index + 2]];
          if (before === after) return;
          assert.ok(['FundType', 'fxChannel'].includes(header), `${original.BizId} 的 ${header} 不应改动`);
          changed.push(`${header}:<${before ?? ''}>→<${after ?? ''}>`);
        });
        assert.equal(row[0], changed.join('; '), original.BizId);
        assert.ok(row[1], '判定依据不能为空');
      }
      const unresolved = fund.listRows({ source: 'batch', batchId: firstBatch.id, section: 'unresolved' });
      assert.deepEqual(pick([unresolved.headers, ...unresolved.rows], 'BizId'), [['B13'], ['B17']]);
    }],
    ['重启后批次与阶段仍在；未登记的数据文件被清理，不是本模块生成的文件保留', async () => {
      const orphan = path.join(dataRoot, 'runs', '11111111-1111-4111-8111-111111111111.sqlite');
      fs.writeFileSync(orphan, 'x');
      fs.writeFileSync(path.join(dataRoot, 'batches', 'note.txt'), 'keep');
      restart();
      const state = fund.getState();
      assert.deepEqual([state.stage, state.latestBatch.batchNo, fs.existsSync(orphan), list('batches').includes('note.txt')], ['confirmed', '2026-12v1', false, true]);
      assert.equal(fund.listRows({ source: 'batch', batchId: firstBatch.id, section: 'result' }).total, EXPECTED.length);
    }],
    ['换账户表后未确认的结果不能确认；换掉账单修复表后旧批次仍能逐字节导出原来那份', async () => {
      ok(await fund.run());
      const { revision } = fund.getState().run;
      await importAccounts('账户-新.xlsx', 'USD');
      assert.deepEqual([fund.getState().stage, fund.getState().staleRun, (await fund.confirm({ revision, force: true })).status], ['ready', true, 'error']);
      assert.equal(ok(await fund.run()).run.stats.counts.verified, 1, '两个账户的币种相同了：不换汇');
      inputs.repaired = await writeSheet(file('修复-新.xlsx'), 'Sheet1', headers.repair, REPAIR_ROWS.map((row) => (row.本地订单号 === 'ORD-T1' ? { ...row, 本地订单号: 'ORD-T7' } : row)));
      assert.match(ok(await writeoff.importFile({ kind: 'repair', filePath: inputs.repaired })).message, /「平盘资金性质校验」未确认的运行结果已作废/);
      assert.deepEqual([fund.getState().run, list('runs')], [null, []]);
      const old = fund.listOriginals().files.find((item) => item.fileName === '修复.xlsx');
      assert.deepEqual([old.current, old.batches], [false, ['2026-12v1']]);
      ok(await fund.exportOriginal({ id: old.id, targetPath: file('取回的修复表.xlsx') }));
      assert.equal(sha(file('取回的修复表.xlsx')), sha(inputs.repair));
    }],
    ['上一批次归给 ORD-T1 的两行流水，这次的修复表归给了 ORD-T7：两边都列入待确认', async () => {
      ok(await fund.importFile({ kind: 'transfer', filePath: await writeSheet(file('调拨-新.xlsx'), 'Sheet1', headers.transfer, TRANSFER_ROWS.map((row) => (row.订单号 === 'ORD-T1' ? { ...row, 订单号: 'ORD-T7' } : row))) }));
      const { run: { stats } } = ok(await fund.run());
      assert.deepEqual([stats.counts.pending, stats.outside.pending, stats.reasons.find((item) => /以前的批次/.test(item.label)).count], [3, 1, 2]);
      const page = fund.listRows({ source: 'run', section: 'unresolved' });
      assert.deepEqual(page.rows.filter((row) => /以前的批次/.test(row[0])).map((row) => row[page.headers.indexOf('BizId')]), ['B01', 'U01']);
      ok(await fund.deleteData({ target: 'run', revision: fund.getState().run.revision }));
      assert.deepEqual([fund.getState().stage, list('runs')], ['ready', []]);
    }],
    ['主库只有目录行、不含流水数据；活动日志不含单号、账号与金额', async () => {
      const count = (table) => database.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get().total;
      assert.deepEqual([count('position_fund_inputs'), count('position_fund_runs'), count('position_fund_batches')], [6, 0, 1]);
      database.close();
      const bytes = Buffer.concat(fs.readdirSync(userData).filter((name) => name.startsWith('tool-data.sqlite')).map((name) => fs.readFileSync(path.join(userData, name))));
      for (const text of ['ORD-T1', 'REF-34', 'IN-FX', '1200.5', 'U01']) assert.equal(bytes.includes(text), false, `主库不应含 ${text}`);
      start();
      const logged = JSON.stringify(logs);
      for (const text of ['ORD-T', 'REF-', 'IN-FX', '900100200', '1200.5', '7800', 'B13']) assert.equal(logged.includes(text), false, `日志不应含 ${text}`);
      assert.ok(logs.some((entry) => /平盘资金性质校验：结果已确认/.test(entry.message)));
    }]
  ];

  try {
    for (const [label, body] of cases) {
      try {
        await body();
        results.push({ label, ok: true });
        console.log(`PASS ${label}`);
      } catch (error) {
        results.push({ label, ok: false, error });
        console.log(`FAIL ${label}\n  ${error && error.stack ? error.stack : error}`);
      }
    }
  } finally {
    try { database.close(); } catch (_error) { /* 已关闭 */ }
    fs.rmSync(temporary, { recursive: true, force: true });
  }

  const passed = results.filter((item) => item.ok).length;
  console.log(`\n==== ${passed}/${results.length} PASS ====`);
  if (passed !== results.length) {
    console.error('FAILURES:');
    results.filter((item) => !item.ok).forEach((item) => console.error(`  - ${item.label}: ${item.error && item.error.message}`));
    process.exit(1);
  }
}

run().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
