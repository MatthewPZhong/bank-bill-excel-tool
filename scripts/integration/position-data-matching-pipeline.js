// 平盘对账数据匹配 集成验证（真实 AppDatabase 完整启动迁移 + 三个功能的服务 + 真实 xlsx 读写 + 真实后台线程）
//   覆盖：从「平盘订单销账处理」「平盘资金性质校验」各自导入、运行、确认起，到本功能运行 → 待确认表 → 回导调整 → 确认 → 导出四个文件 → 重启，全程用随包模板的表头；
//         四个值来自三种网关单（调拨、入账、出账），含多对1、1对多、已合并的子账单、加手续费才相等、只有发生额相等（不算对上）、买入方流水；
//         已销账、以前已处理、买卖同币种、只核对付款的渠道、不核对的渠道各归各的去处；
//         渠道专属的字段规则改变配对；导出的四个文件与独立写定的期望逐格相同，没写到的格子与原表相同；
//         前两步的批次删掉后照样能导出；再次运行沿用以前批次的结果，人工归组与取消都不丢；自己渠道的对账方式变了才要重新运行；
//         重启后批次仍在、未登记的数据文件被清理；主库只有目录行、不含订单与流水数据；活动日志不含单号、账号与金额。
//
// 目录表在主库 position_match_*，数据在 {userData}/run-data/position-data-matching/。全部数据为临时合成数据。
// 用法：node scripts/integration/position-data-matching-pipeline.js

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const XLSX = require('xlsx');

const { AppDatabase } = require('../../src/backend/database');
const { loadFundTypeEnum } = require('../../src/constants/fund-type-enum');
const { createPositionReconFeatures } = require('../../src/main-process/position-recon');

const ROOT = path.join(__dirname, '..', '..');
const TEMPLATE_DIR = path.join(ROOT, 'assets', '平盘对账数据处理');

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

// 换汇渠道：Alex 负责前四个，Blake 负责 FX-UBS。FX-DOWN 只核对付款；FX-NET 汇总轧差，本期不核对。渠道、单号、账号、金额均为虚构。
const BOTH_SIDES = '银行账单类-逐笔核对';
const PAY_ONLY = '换汇下发类-逐笔核对';
const ASSIGNMENT_ROWS = [['FX-HSBC', BOTH_SIDES, 'Alex'], ['FX-SCB', BOTH_SIDES, 'Alex'], ['FX-DOWN', PAY_ONLY, 'Alex'], ['FX-NET', '平盘账单类-汇总轧差核对', 'Alex'], ['FX-UBS', BOTH_SIDES, 'Blake']]
  .map(([channel, method, owner], index) => ({ 序号: index + 1, 换汇渠道: channel, 平盘对账方式: method, 现有分工: owner }));
const CHANNELS = ['FX-HSBC', 'FX-SCB', 'FX-DOWN', 'FX-NET'];
const MAPPING_ROWS = [['HSBC', 'SG', 'FX-HSBC'], ['SCB', 'GB', 'FX-SCB'], ['DBS', 'AU', 'FX-DOWN'], ['UBS', 'LU', 'FX-UBS']]
  .map(([bank, region, channel]) => ({ 主体: 'SUB', 映射换汇渠道: channel, 状态: '启用', 清结算渠道名: bank, 开户地: region, 映射类型: '清结算渠道映射' }));

// 平盘单 P01…P14 的业务订单号是 SO-01…SO-14。
const deal = (n, channel, [sellCurrency, sell], [buyCurrency, buy], extra = {}) => ({ 账单日期: '2026-12-01', 交割日期: '2026-12-01', 业务部门: `部门${n}`, 换汇渠道: channel, 业务订单号: `SO-${n}`, BizId: `P${n}`, OriginBillBizId: `O${n}`,
  卖出币种: sellCurrency, 卖出金额: sell, 买入币种: buyCurrency, 买入金额: buy, ...extra });
const STATEMENT_ROWS = [
  deal('01', 'FX-HSBC', ['USD', 1000], ['HKD', 7800], { 备注: '首行\n次行', 汇率: 7.8 }),               // T1：付款在我的对账单，收款在买入方的对账单
  deal('02', 'FX-HSBC', ['USD', 500], ['EUR', 450]), deal('03', 'FX-HSBC', ['USD', 700.5], ['EUR', 630]), // T3、T4：付款合成银行一行 1200.5；T4 的收款加手续费才是 630
  deal('04', 'FX-SCB', ['EUR', 90], ['USD', 100], { 账单日期: '2026-12-02', 交割日期: '2026-12-03' }),       // T6：付款拆成两行，都晚于交割日期
  deal('05', 'FX-HSBC', ['USD', 300], ['SGD', 402]),                                                      // T7：付款是两行已合并的子账单
  deal('06', 'FX-HSBC', ['USD', 60], ['EUR', 55]),                                                        // 没有流水：不平
  deal('07', 'FX-HSBC', ['USD', 40], ['EUR', 37]), deal('08', 'FX-HSBC', ['EUR', 37], ['USD', 40]),       // 第①步互相销账
  deal('09', 'FX-HSBC', ['USD', 1000], ['HKD', 7800]),                                                    // 全量表里早已处理：同金额也不能抢 T1 的流水
  deal('10', 'FX-HSBC', ['CNY', 100], ['CNH', 100]), deal('11', 'FX-NET', ['USD', 1], ['EUR', 1]),        // 买卖同币种；不核对的渠道
  deal('12', 'FX-HSBC', ['EUR', 10], ['USD', 11]),                                                        // 入账订单：只有买入这一边的流水
  deal('13', 'FX-DOWN', ['USD', 250], ['PHP', 14000], { 'BankRef(SELL)': 'BR-13' }),                       // 两张同金额，日期上与对方的流水更近
  deal('14', 'FX-DOWN', ['USD', 250], ['PHP', 14000], { 账单日期: '2026-12-02', 交割日期: '2026-12-02', 'BankRef(SELL)': 'BR-14' }),
  deal('15', 'FX-HSBC', ['USD', 820], ['EUR', 750]),                                                      // 出账订单对两行付款：发生额合计相等，加上手续费就不等
  deal('99', 'FX-UBS', ['USD', 5], ['EUR', 5])                                                            // 别人的渠道
];
const SOURCE_ROWS = STATEMENT_ROWS.map((row) => ({ 业务主键: row.BizId, 账单日期: row.账单日期, 订单类型: '平盘交易单', 处理结果: row.BizId === 'P09' ? '已处理' : '未处理', 订单号: row.业务订单号, 换汇渠道: row.换汇渠道,
  卖出币种: row.卖出币种, 卖出金额: row.卖出金额, 买入币种: row.买入币种, 买入金额: row.买入金额, ...(row.BizId === 'P08' ? { 关联原单号: 'SO-07' } : {}) }));

const HSBC = { Channel: 'HSBC', 地区: 'SG' };
const SCB = { Channel: 'SCB', 地区: 'GB' };
const DBS = { Channel: 'DBS', 地区: 'AU' };
const transfer = (no, [payBank, payRegion, outCurrency, out], [recvBank, recvRegion, inCurrency, into]) => ({ 账期日期: '2026-12-01', 付款银行: payBank, 付款账户名: `主体-${payRegion}-${payBank}-1001-${outCurrency}`,
  收款银行: recvBank, 收款账户名: `主体-${recvRegion}-${recvBank}-2002-${inCurrency}`, 订单号: no, 付款币种: outCurrency, 付款金额: out, 收款币种: inCurrency, 收款金额: into });
const TRANSFER_ROWS = [transfer('T1', ['HSBC', 'SG', 'USD', 1000], ['UBS', 'LU', 'HKD', 7800]), transfer('T3', ['HSBC', 'SG', 'USD', 500], ['SCB', 'GB', 'EUR', 450]), transfer('T4', ['HSBC', 'SG', 'USD', 700.5], ['SCB', 'GB', 'EUR', 630]),
  transfer('T6', ['SCB', 'GB', 'EUR', 90], ['HSBC', 'SG', 'USD', 100]), transfer('T7', ['HSBC', 'SG', 'USD', 300], ['SCB', 'GB', 'SGD', 402])];
const repair = (no, side, type, reference, currency, amount, id = `${no}-${side}`) => ({ 本地订单号: no, OriginBillSource: `gateway_fundTransfer-${side}`, Type: type, Reference: reference, Currency: currency, Amount: amount,
  处理结果: '修复成功', OriginBillBizId: `O-${no}-${side}`, ReconBillBizId: `R-${id}` });
const REPAIR_ROWS = [repair('T1', 'out', '1对1', 'REF-1O', 'USD', 1000), repair('T1', 'in', '1对1', 'REF-1I', 'HKD', 7800), repair('T3', 'out', '多对1', 'REF-34', 'USD', 500, 'M34'), repair('T4', 'out', '多对1', 'REF-34', 'USD', 700.5, 'M34'),
  repair('T3', 'in', '1对1', 'REF-3I', 'EUR', 450), repair('T4', 'in', '1对1', 'REF-4I', 'EUR', 630), repair('T6', 'out', '1对多', 'REF-6A', 'EUR', 40, 'M6A'), repair('T6', 'out', '1对多', 'REF-6B', 'EUR', 50, 'M6B'),
  repair('T6', 'in', '1对1', 'REF-6I', 'USD', 100), repair('T7', 'out', '1对1', 'REF-7O', 'USD', 300), repair('T7', 'in', '1对1', 'REF-7I', 'SGD', 402)];
const INBOUND_ROWS = [{ orderNo: 'IN-1', tradeType: 'Inbound-VA', merchantId: 'NET001', reconId: 'IN-FX', currency: 'USD', amount: 11, originOutboundCurrency: 'EUR', originOutboundAmount: 10 }];
const OUTBOUND_ROWS = [['OUT-A', 'PAY-A'], ['OUT-B', 'PAY-B']].map(([recon, no]) => ({ 主对账id: recon, 业务单号: no, 交易类型: 'Outbound', 账户号: 'NET001', 币种: 'PHP', 金额: 14000, 原始币种: 'USD', 原始金额: 250 }))
  .concat({ 主对账id: 'OUT-C', 业务单号: 'PAY-C', 交易类型: 'Outbound', 账户号: 'NET001', 币种: 'EUR', 金额: 750, 原始币种: 'USD', 原始金额: 820 });
const bank = (biz, type, values) => ({ BizId: biz, BillDate: '2026-12-01', MerchantId: 'NET001', Currency: 'USD', FundType: type, ...HSBC, ...values });
const BANK_ROWS = [
  bank('B01', 'FundTransfer-out', { 'Debit Amount': 1000, ReconciliationId: 'REF-1O', 'Payee CardNo': '000123', 'Payment Detail': '首行\n次行' }),
  bank('B02', 'FundTransfer-out', { 'Debit Amount': 1200.5, ReconciliationId: 'REF-34' }),
  bank('B03', 'FundTransfer-in', { 'Credit Amount': 450, Currency: 'EUR', ReconciliationId: 'REF-3I', ...SCB }),
  bank('B04', 'FundTransfer-in', { 'Credit Amount': 629, 'Extra Fee': 1, Currency: 'EUR', ReconciliationId: 'REF-4I', ...SCB }),
  bank('B05', 'FundTransfer-out', { 'Debit Amount': 100, ReconciliationId: 'REF-7O', 合并状态: '已合并' }),
  bank('B06', 'FundTransfer-out', { 'Debit Amount': 200, ReconciliationId: 'REF-7O', 合并状态: '已合并' }),
  bank('B07', 'FundTransfer-in', { 'Credit Amount': 402, Currency: 'SGD', ReconciliationId: 'REF-7I', ...SCB }),
  bank('B08', 'FundTransfer-out', { 'Debit Amount': 40, Currency: 'EUR', ReconciliationId: 'REF-6A', BillDate: '2026-12-05', ...SCB }),
  bank('B09', 'FundTransfer-out', { 'Debit Amount': 50, Currency: 'EUR', ReconciliationId: 'REF-6B', BillDate: '2026-12-05', ...SCB }),
  bank('B10', 'FundTransfer-in', { 'Credit Amount': 100, ReconciliationId: 'REF-6I', BillDate: '2026-12-04' }),
  bank('B11', 'Inbound', { 'Credit Amount': 11, ReconciliationId: 'IN-FX' }),
  bank('B12', 'Fundtransfer-in&FX', { 'Credit Amount': 8, ReconciliationId: 'NOWHERE' }),                         // 找不到调拨单、换汇渠道空着：第②步待确认
  bank('B13', 'FX-sell', { 'Debit Amount': 77, fxChannel: 'FX-HSBC' }),                                           // 没有网关单、也没有对应的平盘单
  bank('B14', 'outbound', { 'Debit Amount': 250, ReconciliationId: 'OUT-A', BillDate: '2026-12-02', CustomerRef: 'BR-13', fxReconId: '旧值', ...DBS }),
  bank('B15', 'outbound', { 'Debit Amount': 250, ReconciliationId: 'OUT-B', BillDate: '2026-12-01', CustomerRef: 'BR-14', ...DBS }),
  bank('B16', 'FX-buy', { 'Credit Amount': 14000, Currency: 'PHP', fxChannel: 'FX-DOWN', ...DBS }),               // 只核对付款的渠道的收款
  bank('B17', 'Inbound', { 'Credit Amount': 12, ReconciliationId: 'IN-NONE' }),                                   // 不是换汇：不进这一步
  bank('B18', 'outbound', { 'Debit Amount': 320, ReconciliationId: 'OUT-C' }), bank('B19', 'outbound', { 'Debit Amount': 500, 'Extra Fee': 2, ReconciliationId: 'OUT-C' })
];
const BUYER_ROW = bank('U01', 'FundTransfer-in', { 'Credit Amount': 7800, Currency: 'HKD', ReconciliationId: 'REF-1I', 'Account Reference': '00012', Channel: 'UBS', 地区: 'LU' });

// —— 独立写定的期望 ——
// 配对：平盘单、边、流水、命中类型、相差天数。先按日期配：SO-13 与 B15 同一天、SO-14 与 B14 同一天。
const BY_DATE = [['P01', '卖出', 'B01', '精准命中', 0], ['P01', '买入', 'U01', '精准命中', 0], ['P02', '卖出', 'B02', '精准命中', 0], ['P02', '买入', 'B03', '精准命中', 0], ['P03', '卖出', 'B02', '精准命中', 0], ['P03', '买入', 'B04', '精准命中', 0],
  ['P04', '卖出', 'B08', '模糊命中', 2], ['P04', '卖出', 'B09', '模糊命中', 2], ['P04', '买入', 'B10', '模糊命中', 1], ['P05', '卖出', 'B05', '精准命中', 0], ['P05', '卖出', 'B06', '精准命中', 0], ['P05', '买入', 'B07', '精准命中', 0],
  ['P12', '买入', 'B11', '精准命中', 0], ['P13', '卖出', 'B15', '精准命中', 0], ['P14', '卖出', 'B14', '精准命中', 0]];
// 设了 FX-DOWN 的字段规则（CustomerRef 等于 BankRef(SELL)）：各配自己的，一笔晚 1 天、一笔早 1 天。
const BY_RULE = [...BY_DATE.slice(0, -2), ['P13', '卖出', 'B14', '精准命中', 1], ['P14', '卖出', 'B15', '精准命中', -1]];
// 确认后：每张平盘单的命中类型与主对账ID；SO-02、SO-03 共用一行付款，写同一个值。SO-06 与 B13 人工归成一组，SO-12 与 B11 人工取消。
const FINAL = { P01: ['精准命中', 'SO-01'], P02: ['精准命中', 'SO-02'], P03: ['精准命中', 'SO-02'], P04: ['模糊命中', 'SO-04'], P05: ['精准命中', 'SO-05'], P06: ['人工调整', 'M-6'], P13: ['精准命中', 'SO-13'], P14: ['精准命中', 'SO-14'] };
// 命中的流水：第②步确认后的资金性质、换汇渠道，与写进 fxReconId 的值。
const OUT = 'Fundtransfer-out&FX';
const IN = 'Fundtransfer-in&FX';
const FINAL_FLOWS = [['B01', OUT, 'FX-HSBC', 'SO-01'], ['B02', OUT, 'FX-HSBC', 'SO-02'], ['B03', IN, 'FX-HSBC', 'SO-02'], ['B04', IN, 'FX-HSBC', 'SO-02'], ['B05', OUT, 'FX-HSBC', 'SO-05'], ['B06', OUT, 'FX-HSBC', 'SO-05'], ['B07', IN, 'FX-HSBC', 'SO-05'],
  ['B08', OUT, 'FX-SCB', 'SO-04'], ['B09', OUT, 'FX-SCB', 'SO-04'], ['B10', IN, 'FX-SCB', 'SO-04'], ['B13', 'FX-sell', 'FX-HSBC', 'M-6'], ['B14', 'Outbound&FX', 'FX-DOWN', 'SO-13'], ['B15', 'Outbound&FX', 'FX-DOWN', 'SO-14'], ['U01', IN, 'FX-HSBC', 'SO-01']];
const MATCHING_EXTRA = ['对账批次', '销账处理状态', '销账命中类型', '结果确认状态', '修复状态', '修复后主对账ID', '匹配命中类型', '匹配主对账ID'];
const REPAIR_COLUMNS = ['账单日期', '交割日期', '业务部门', '换汇渠道', '对账方式', '换汇主对账ID', 'BillType', '业务订单号', 'sellCurrency', 'sellAmount', 'buyCurrency', 'buyAmount', 'OriginBillBizId', 'ReconBillBizId', 'diffCurrency'];

const orderOf = (biz) => STATEMENT_ROWS.find((row) => row.BizId === biz);
const mine = STATEMENT_ROWS.filter((row) => CHANNELS.includes(row.换汇渠道));
const flowOf = (biz) => [...BANK_ROWS, BUYER_ROW].find((row) => row.BizId === biz);
const byKey = (rows) => [...rows].map((row) => JSON.stringify(row)).sort();

async function run() {
  console.log('==== 平盘对账数据匹配 从导入、前两步确认到运行、调整、确认与导出 集成验证 ====');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'position-data-matching-pipeline-'));
  const userData = path.join(temporary, 'userData');
  const files = path.join(temporary, 'files');
  for (const directory of [userData, files]) fs.mkdirSync(directory, { recursive: true });
  const dbPath = path.join(userData, 'tool-data.sqlite');
  const dataRoot = path.join(userData, 'run-data', 'position-data-matching');
  const file = (name) => path.join(files, name);
  const list = (name) => fs.readdirSync(path.join(dataRoot, name)).sort();

  const logs = [];
  let tick = 0;
  let database;
  let writeoff;
  let fund;
  let match;
  // 与 main.js 相同的接法。没有按账户判定的流水，账户表用不到。
  const start = () => {
    database = new AppDatabase(dbPath);
    database.init();
    const features = createPositionReconFeatures({ catalogs: database.positionReconCatalogs(), settings: { get: (key) => database.getSetting(key), set: (key, value) => database.setSetting(key, value) },
      userDataDir: userData, log: (entry) => logs.push(entry), now: () => new Date(2026, 11, 25, 9, 30, tick++),
      sources: { fundTypes: async () => loadFundTypeEnum(path.join(ROOT, 'assets', 'FundType枚举值.xlsx')), bankHeaders: async () => null, accountMeta: () => null, accountRows: () => [] } });
    writeoff = features.of();
    fund = features.of('fund-nature');
    match = features.of('data-matching');
  };
  const restart = () => { database.close(); start(); };
  start();
  const ok = (result) => { assert.equal(result.status, 'success', JSON.stringify(result)); return result; };
  const results = [];
  const headers = {};
  const importInto = async (service, kind, name, rows) => ok(await service.importFile({ kind, filePath: await writeSheet(file(name), 'Sheet1', headers[kind], rows) }));
  const pairsNow = () => { const page = ok(match.listRows({ source: 'run', section: 'pairs' })); return pick([page.headers, ...page.rows], '平盘单BizId', '边', '银行流水BizId', '命中类型', '相差天数'); };
  const showPairs = (pairs) => byKey(pairs.map((row) => row.map(String)));
  const exportPending = async (name) => { ok(await match.exportFile({ targetPath: file(name), mode: 'pending' })); return readBack(file(name)); };
  let batch = null;

  const cases = [
    ['随包模板的表头可直接导入；分工表带「平盘对账方式」；前两步没有确认过时说明缺哪一个批次', async () => {
      Object.assign(headers, { assignment: templateHeader('平盘渠道分工表'), repair: templateHeader('账单修复表'), statement: templateHeader('平盘交易对账单'), source: templateHeader('差错中心(平盘交易资金流)导出全量表'),
        mapping: templateHeader('换汇渠道映射配置'), transfer: templateHeader('网关原始调拨订单'), inbound: templateHeader('网关原始入账订单'), outbound: templateHeader('网关原始出账订单'),
        bank: headerOf(path.join(ROOT, 'assets', '银行对账单.xlsx')) });
      headers.buyer = headers.bank;
      assert.deepEqual(templateHeader('平盘订单修复表'), REPAIR_COLUMNS, '随包的修复表模板就是导出的表头');
      await importInto(match, 'assignment', '分工.xlsx', ASSIGNMENT_ROWS);
      ok(await match.saveAssignment({ column: '现有分工', value: 'Alex' }));
      ok(await match.savePeriod({ period: '2026-12' }));
      assert.deepEqual([writeoff.getState().channels, fund.getState().channels, match.getState().channels], [CHANNELS, CHANNELS, CHANNELS]);
      assert.match(match.getState().blocked, /「平盘订单销账处理」没有可用的批次/);
    }],
    ['前两步各自导入、运行、确认：两个批次都可用', async () => {
      await importInto(writeoff, 'repair', '修复.xlsx', REPAIR_ROWS);
      await importInto(writeoff, 'statement', '对账单.xlsx', STATEMENT_ROWS);
      await importInto(writeoff, 'source', '全量表.xlsx', SOURCE_ROWS);
      assert.equal(ok(await writeoff.run()).run.stats.writtenOff, 2);
      ok(await writeoff.confirm({ revision: writeoff.getState().run.revision }));
      assert.match(match.getState().blocked, /「平盘资金性质校验」没有可用的批次/);
      for (const [kind, name, rows] of [['mapping', '映射', MAPPING_ROWS], ['transfer', '调拨', TRANSFER_ROWS], ['inbound', '入账', INBOUND_ROWS], ['outbound', '出账', OUTBOUND_ROWS], ['bank', '银行', BANK_ROWS], ['buyer', '买入方', [BUYER_ROW]]]) await importInto(fund, kind, `${name}.xlsx`, rows);
      const { run: { stats, revision } } = ok(await fund.run());
      assert.deepEqual([stats.counts.pending, stats.counts.missed, stats.missing.count], [1, 1, 0]);
      ok(await fund.confirm({ revision, force: true }));
      const state = match.getState();
      assert.deepEqual([state.stage, state.blocked, state.basis.order.batchNo, state.basis.flow.batchNo, state.basis.flow.pending, state.basis.flow.missed], ['ready', '', '2026-12v1', '2026-12v1', 1, 1]);
    }],
    ['按默认配置运行：三种网关单、多对1、1对多、合并账单、手续费都配上；每一行各归一类', async () => {
      const { run: { stats } } = ok(await match.run());
      assert.deepEqual(stats.orders, { total: 15, kinds: { matching: 10, 'written-off': 2, processed: 1, 'same-currency': 1, channel: 1 } });
      assert.deepEqual(stats.flows, { total: 19, kinds: { matching: 17, pending: 1, receipt: 1 } });
      assert.deepEqual([stats.matched, stats.flowRows], [{ full: 7, half: 1, none: 2 }, { hits: 14, gaps: 3 }]);
      assert.deepEqual(showPairs(pairsNow()), showPairs(BY_DATE));
    }],
    ['给 FX-DOWN 单独设一条字段规则：原来的结果作废，重新运行后两张同金额的平盘单各配自己的流水', async () => {
      const { config, options } = match.getConfig();
      assert.ok(options.fields.includes('CustomerRef') && options.orderFields.includes('BankRef(SELL)'));
      const rule = { side: 'sell', enabled: true, conditions: [{ featureValueId: '', field: 'CustomerRef', operator: '等于', orderField: 'BankRef(SELL)' }], lateDays: 14, earlyDays: 14 };
      const saved = ok(await match.saveConfig({ config: { ...config, channels: { 'FX-DOWN': { ...config.general, rules: [rule] } } } }));
      assert.deepEqual([saved.runDiscarded, match.getState().stage, list('runs')], [true, 'ready', []]);
      const { run: { stats } } = ok(await match.run());
      assert.deepEqual([stats.source.rule, stats.matched], [2, { full: 7, half: 1, none: 2 }]);
      assert.deepEqual(showPairs(pairsNow()), showPairs(BY_RULE));
    }],
    ['待确认表六张工作表：四个值、手续费、网关单、日期差，不平的原因，单独列示与不核对的渠道', async () => {
      assert.equal(match.resolveExport().mode, 'pending');
      const book = await exportPending('待确认.xlsx');
      assert.deepEqual(Object.keys(book), ['渠道汇总', '匹配明细', '平盘单不平', '银行流水不平', '单独列示', '调整匹配结果']);
      const columns = ['平盘单BizId', '银行流水BizId', '平盘单金额', '发生额', '含手续费金额', '命中依据', '比较范围', '网关单', '银行流水原主对账ID', '匹配主对账ID'];
      const detail = new Map(pick(book.匹配明细, ...columns).map((row) => [`${row[0]} ${row[1]}`, row.slice(2)]));
      assert.deepEqual(detail.get('P03 B02'), [700.5, 1200.5, 1200.5, '币种金额与日期', '买卖四个值', '调拨单 T3、T4', null, 'SO-02']);
      assert.deepEqual(detail.get('P03 B04'), [630, 629, 630, '币种金额与日期', '买卖四个值', '调拨单 T4', null, 'SO-02']);
      assert.deepEqual(detail.get('P05 B05'), [300, 100, 100, '币种金额与日期', '买卖四个值', '调拨单 T7', null, 'SO-05']);
      assert.deepEqual(detail.get('P12 B11'), [11, 11, 11, '币种金额与日期', '买卖四个值', '入账订单 IN-1', null, 'SO-12']);
      assert.deepEqual(detail.get('P13 B14'), [250, 250, 250, '字段规则（第 1 组）', '买卖四个值', '出账订单 PAY-A', '旧值', 'SO-13']);
      // 同一渠道里相差天数多的排在前面。
      assert.deepEqual(pick(book.匹配明细, '换汇渠道', '银行流水BizId', '相差天数').filter(([channel]) => channel === 'FX-SCB').map((row) => row.slice(1)), [['B08', 2], ['B09', 2], ['B10', 1]]);
      assert.deepEqual(pick(book.平盘单不平, 'BizId', '缺哪一边', '原因', '匹配主对账ID'), [['P06', '卖出', '没有对应的', null], ['P06', '买入', '没有对应的', null], ['P12', '卖出', '没有对应的', 'SO-12'], ['P15', '卖出', '没有对应的', null], ['P15', '买入', '没有对应的', null]]);
      // 两行付款的发生额合计等于出账订单，加上手续费就不等：不算对上，两头都写明差在哪里。
      assert.deepEqual(pick(book.平盘单不平, 'BizId', '说明').filter(([biz]) => biz === 'P15').map((row) => row[1]), ['币种金额相同的有网关单 PAY-C，它的流水 B18、B19，不能自动配：与网关单对不上', '没有买入 EUR 750（卖出 USD 820）的流水']);
      assert.deepEqual(pick(book.银行流水不平, 'BizId', '原因', '含手续费金额', 'fxChannel'), [['B13', '没有对应的', 77, 'FX-HSBC'], ['B18', '与网关单对不上', 320, 'FX-HSBC'], ['B19', '与网关单对不上', 502, 'FX-HSBC']]);
      assert.deepEqual([...new Set(pick(book.银行流水不平, 'BizId', '说明').filter(([biz]) => biz !== 'B13').map((row) => row[1]))], ['网关单 PAY-C USD 820，2 行流水合计 USD 822（已加手续费，发生额 820），差 -2，差的是手续费']);
      assert.deepEqual(pick(book.单独列示, '类别', '换汇渠道', 'BizId', '币种', '金额'), [['买卖同币种', 'FX-HSBC', 'P10', 'CNY', 100], ['换汇下发渠道的收款', 'FX-DOWN', 'B16', 'PHP', 14000], ['资金性质待确认', null, 'B12', 'USD', 8]]);
      const totals = pick(book.渠道汇总, '换汇渠道', '是否核对', '边', '币种', '平盘单命中笔数', '平盘单命中金额', '平盘单不平笔数', '平盘单不平金额', '银行流水命中行数', '银行流水命中发生额', '银行流水不平行数', '银行流水不平发生额');
      assert.deepEqual(byKey(totals), byKey([
        ['FX-HSBC', '核对', '卖出', 'USD', 4, 2500.5, 2, 880, 4, 2500.5, 3, 897], ['FX-HSBC', '核对', '卖出', 'EUR', 0, 0, 1, 10, 0, 0, 0, 0],
        ['FX-HSBC', '核对', '买入', 'HKD', 1, 7800, 0, 0, 1, 7800, 0, 0], ['FX-HSBC', '核对', '买入', 'EUR', 2, 1080, 2, 805, 2, 1079, 0, 0], ['FX-HSBC', '核对', '买入', 'SGD', 1, 402, 0, 0, 1, 402, 0, 0], ['FX-HSBC', '核对', '买入', 'USD', 1, 11, 0, 0, 1, 11, 0, 0],
        ['FX-SCB', '核对', '卖出', 'EUR', 1, 90, 0, 0, 2, 90, 0, 0], ['FX-SCB', '核对', '买入', 'USD', 1, 100, 0, 0, 1, 100, 0, 0], ['FX-DOWN', '核对', '卖出', 'USD', 2, 500, 0, 0, 2, 500, 0, 0],
        ['FX-NET', '不核对', null, null, null, null, null, null, null, null, null, null]]));
      assert.match(pick(book.渠道汇总, '换汇渠道', '说明').find(([channel]) => channel === 'FX-NET')[1], /汇总轧差核对，本期不做/);
      assert.deepEqual([book.调整匹配结果.length, book.调整匹配结果[0].slice(0, 4), /^运行标识：/.test(book.调整匹配结果[0][4])], [1, ['数据类型', 'BizId', '匹配主对账ID', '行标识'], true]);
    }],
    ['回导调整：归成一组而合计不等的，差额留在不平表；取消的退回不平表；填错的整份不采用', async () => {
      const adjustment = async (name, rows) => match.importAdjustments({ filePath: await writeSheet(file(name), '调整匹配结果', readBack(file('待确认.xlsx')).调整匹配结果[0], rows) });
      const before = match.getState().run.revision;
      const rejected = await adjustment('调整-不合格.xlsx', [{ 数据类型: '平盘单', BizId: 'P06', 匹配主对账ID: 'M-6' }, { 数据类型: '银行流水', BizId: 'B12', 匹配主对账ID: 'M-6' }]);
      assert.deepEqual([rejected.status, rejected.errorCount, match.getState().run.revision], ['rejected', 1, before]);
      const adjusted = ok(await adjustment('调整.xlsx', [{ 数据类型: '平盘单', BizId: 'P06', 匹配主对账ID: 'M-6' }, { 数据类型: '银行流水', BizId: 'B13', 匹配主对账ID: 'M-6' }, { 数据类型: '平盘单', BizId: 'P12' }, { 数据类型: '银行流水', BizId: 'B11' }]));
      assert.match(adjusted.message, /^已读取 4 行调整：归组 2 行，取消匹配 2 行；1 组合计不等，差额留在不平表$/);
      assert.deepEqual([adjusted.run.stats.matched, adjusted.run.stats.flowRows, adjusted.run.stats.differences], [{ full: 7, half: 1, none: 2 }, { hits: 14, gaps: 3 }, 1]);
      const book = await exportPending('待确认-调整后.xlsx');
      const gaps = pick(book.平盘单不平, 'BizId', '缺哪一边', '原因', '匹配主对账ID', '说明');
      assert.deepEqual(gaps.map((row) => row.slice(0, 4)), [['P06', '卖出', '人工归组仍有差额', 'M-6'], ['P06', '买入', '没有对应的', 'M-6'], ['P12', '卖出', '没有对应的', null], ['P12', '买入', '人工取消匹配', null], ['P15', '卖出', '没有对应的', null], ['P15', '买入', '没有对应的', null]]);
      assert.match(gaps[0][4], /卖出：平盘单合计 USD 60，银行流水含手续费合计 77，差 -17$/);
      assert.deepEqual(pick(book.银行流水不平, 'BizId', '原因'), [['B11', '人工取消匹配'], ['B18', '与网关单对不上'], ['B19', '与网关单对不上']]);
    }],
    ['确认后导出四个文件：前两步的批次删掉也照样能导；没写到的格子与原表逐格相同', async () => {
      batch = ok(await match.confirm({ revision: match.getState().run.revision })).batch;
      assert.deepEqual([batch.batchNo, match.getState().stage, list('runs'), list('batches').length], ['2026-12v1', 'confirmed', [], 1]);
      const choice = match.resolveExport();
      assert.deepEqual([choice.status, choice.choices.map(({ section }) => section)], ['choose', ['gaps', 'flows', 'matching', 'repair']]);
      ok(await writeoff.deleteData({ target: 'batch', batchId: writeoff.listData().batches[0].id }));
      ok(await fund.deleteData({ target: 'batch', batchId: fund.listData().batches[0].id }));
      const saved = {};
      for (const { section } of choice.choices) {
        const request = { source: 'batch', batchId: batch.id, section };
        const target = ok(match.resolveExport(request));
        ok(await match.exportFile({ targetPath: file(target.defaultFileName), mode: target.mode, ...request }));
        saved[section] = readBack(file(target.defaultFileName));
      }
      // 银行流水：46 列，只改 FundType、fxChannel、fxReconId 三格。
      const [flowHeader, ...flowRows] = saved.flows.渠道对账单;
      assert.deepEqual(flowHeader, headers.bank);
      assert.deepEqual(flowRows, FINAL_FLOWS.map(([biz, type, channel, id]) => { const row = { ...flowOf(biz), FundType: type, fxChannel: channel, fxReconId: id }; return headers.bank.map((header) => row[header] ?? null); }));
      // 平盘对账单匹配表：所选渠道的全部平盘单，31 列照原表，加 8 列。
      const [matchingHeader, ...matchingRows] = Object.values(saved.matching)[0];
      assert.deepEqual(matchingHeader, [...headers.statement, ...MATCHING_EXTRA]);
      const processed = { P07: ['已销账', '精准命中'], P08: ['已销账', '精准命中'], P09: ['以前已处理', null] };
      assert.deepEqual(matchingRows, mine.map((row) => [...headers.statement.map((header) => row[header] ?? null), '2026-12v1', ...(processed[row.BizId] || ['未处理', null]), '已确认', '未修复', '/', ...(FINAL[row.BizId] || ['未命中', null])]));
      // 平盘订单修复表：写了主对账ID 的平盘单，15 列。
      const [repairHeader, ...repairRows] = Object.values(saved.repair)[0];
      assert.deepEqual(repairHeader, REPAIR_COLUMNS);
      assert.deepEqual(repairRows, Object.entries(FINAL).map(([biz, [, id]]) => {
        const row = orderOf(biz);
        return [row.账单日期, row.交割日期, row.业务部门, row.换汇渠道, row.换汇渠道 === 'FX-DOWN' ? PAY_ONLY : BOTH_SIDES, id, '平盘交易单', row.业务订单号, row.卖出币种, row.卖出金额, row.买入币种, row.买入金额, row.OriginBillBizId, row.BizId, null];
      }));
      // 不平表：与待确认表里的一致，后面是原表的 31 列、46 列。
      const pending = readBack(file('待确认-调整后.xlsx'));
      assert.deepEqual(Object.keys(saved.gaps), ['平盘单不平', '银行流水不平', '渠道汇总', '单独列示']);
      for (const name of Object.keys(saved.gaps)) assert.deepEqual(saved.gaps[name], pending[name], name);
      assert.deepEqual(saved.gaps.平盘单不平.slice(1).map((row) => row.slice(5)), ['P06', 'P06', 'P12', 'P12', 'P15', 'P15'].map((biz) => headers.statement.map((header) => orderOf(biz)[header] ?? null)));
    }],
    ['重启后批次仍在；未登记的数据文件被清理，不是本模块生成的文件保留；依据的批次没了，不再说已确认', async () => {
      const orphan = path.join(dataRoot, 'runs', '11111111-1111-4111-8111-111111111111.sqlite');
      fs.writeFileSync(orphan, 'x');
      fs.writeFileSync(path.join(dataRoot, 'batches', 'note.txt'), 'keep');
      restart();
      const state = match.getState();
      assert.deepEqual([state.stage, state.latestBatch.batchNo, fs.existsSync(orphan), list('batches').includes('note.txt')], ['ready', '2026-12v1', false, true]);
      assert.match(state.blocked, /「平盘订单销账处理」没有可用的批次/);
      assert.equal(ok(match.listRows({ source: 'batch', batchId: batch.id, section: 'matching' })).total, mine.length);
    }],
    ['前两步重新确认后再运行：沿用以前批次的配对，人工归组照旧，取消过的不再配上', async () => {
      ok(await writeoff.run());
      ok(await writeoff.confirm({ revision: writeoff.getState().run.revision }));
      ok(await fund.run());
      ok(await fund.confirm({ revision: fund.getState().run.revision, force: true }));
      const { run: { stats, revision } } = ok(await match.run());
      assert.deepEqual([stats.priorBatches, stats.basis, stats.matched, stats.differences], [['2026-12v1'], { order: '2026-12v2', flow: '2026-12v2' }, { full: 7, half: 1, none: 2 }, 1]);
      const page = ok(match.listRows({ source: 'run', section: 'matching' }));
      const again = Object.fromEntries(pick([page.headers, ...page.rows], 'BizId', '匹配命中类型', '匹配主对账ID').filter(([, , id]) => id).map(([biz, hit, id]) => [biz, [hit, id]]));
      assert.deepEqual(again, FINAL);
      assert.equal(ok(await match.confirm({ revision })).batch.batchNo, '2026-12v2');
    }],
    ['换共用的表：账单修复表、别人的渠道变了，这一步的结果照样能用；自己渠道的对账方式变了才过期，重新运行后换掉旧的', async () => {
      ok(await fund.run());
      ok(await match.run());
      const [kept] = list('runs');
      await importInto(writeoff, 'repair', '修复-新.xlsx', REPAIR_ROWS.slice(0, -1));
      await importInto(match, 'assignment', '分工-加别人的.xlsx', [...ASSIGNMENT_ROWS, { 序号: 6, 换汇渠道: 'FX-NEW', 平盘对账方式: BOTH_SIDES, 现有分工: 'Blake' }]);
      assert.deepEqual([fund.getState().run, match.getState().stage, list('runs')], [null, 'pending-confirm', [kept]]);
      await importInto(writeoff, 'assignment', '分工-改方式.xlsx', ASSIGNMENT_ROWS.map((row) => (row.换汇渠道 === 'FX-NET' ? { ...row, 平盘对账方式: BOTH_SIDES } : row)));
      const { revision } = match.getState().run || {};
      assert.deepEqual([match.getState().run, match.getState().staleRun, match.getState().stage, revision], [null, true, 'ready', undefined]);
      assert.match((await match.confirm({ revision: 'x' })).message, /依据的批次、分工、账期或配置变过/);
      const { run: { stats } } = ok(await match.run());
      // 这个渠道现在也要核对了：那张平盘单两边都没有流水。
      assert.deepEqual([stats.orders.kinds.channel, stats.matched, stats.notices.filter((text) => text.includes('没有核对'))], [undefined, { full: 7, half: 1, none: 3 }, []]);
      assert.deepEqual([list('runs').length, list('runs')[0] === kept], [1, false]);
      ok(await match.deleteData({ target: 'run', revision: match.getState().run.revision }));
      assert.deepEqual(list('runs'), []);
    }],
    ['主库只有目录行、不含订单与流水数据；活动日志不含单号、账号与金额', async () => {
      const count = (table) => database.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get().total;
      assert.deepEqual([count('position_match_inputs'), count('position_match_runs'), count('position_match_batches')], [0, 0, 2]);
      database.close();
      const bytes = Buffer.concat(fs.readdirSync(userData).filter((name) => name.startsWith('tool-data.sqlite')).map((name) => fs.readFileSync(path.join(userData, name))));
      for (const text of ['SO-01', 'REF-34', 'BR-13', '1200.5', 'U01', 'PAY-A']) assert.equal(bytes.includes(text), false, `主库不应含 ${text}`);
      start();
      const logged = JSON.stringify(logs);
      for (const text of ['SO-0', 'REF-', 'BR-1', '000123', '1200.5', '7800', 'M-6', 'PAY-']) assert.equal(logged.includes(text), false, `日志不应含 ${text}`);
      assert.ok(logs.some((entry) => /平盘对账数据匹配：结果已确认/.test(entry.message)));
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
