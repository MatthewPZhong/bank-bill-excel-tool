// 网银账单「需要币种映射」与日期顺序「年月日时分秒」e2e 集成验证（v3.2.38，
//   spec：changes/v3.2.38/feat/statement-date-account-currency/spec.md §3、§5、§6）
//   在真实应用（Main + Preload + Renderer）里验证，账单的币种列写 US / MX，日期写 20261202181230：
//   账号取自账单列：US → USD、MX → MXN，明细、余额与币种代码、完整名称的写法一致；混入 CA 时整份不生成并列出行号，收支为 0 的行不拦；
//     不勾选时照原样处理，14 位日期不选新顺序时仍被拒绝。
//   MerchantId「原始账单仅有币种无账户号」：先换币种再找大账号，普通明细、拆分明细、明细+余额账单、余额校验都一样；没有配置的写法
//     提示去【映射设置】，没有维护大账号的币种提示去【映射管理】，两份文件的问题一次列出。
//   MerchantId「取清结算系统银行账户信息表」：币种由所选大账号决定时不受影响；勾选「币种取自账单内容」、共用地区时按换后的币种找账号。
//   Billflow：US / MX 的任务成功；含 CA 的任务失败且没有产物。
//   没有勾选的合并明细账单（B403、B413）：要合并的两行实际输出的币种写法不同时整份不生成（一边由「缺币种时填」或所选大账号补成 MXN、
//     另一边写的是 USD 或 US），界面与 Billflow 都一样；写法相同的照常求净额。勾选并配置 US 后，与 MXN 的仍拒绝，与 USD 的照常合并。
//   模板包：v20 往返一致；包里没有设置的覆盖导入后清空；高于支持版本的整包拒绝。
//
// 用法：node scripts/integration/statement-currency-value-mapping.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..');
const PREFIX = 'STATEMENT_CURRENCY_VALUE_MAPPING_RESULT=';
const STORAGE_DIR_NAME = '网银账单生成小助手';
const FILENAME_MAPPING = '__FILENAME_MAPPING__';
const CURRENCY_ONLY = '原始账单仅有币种无账户号';
const ACCOUNT_TABLE = '取清结算系统银行账户信息表';
const HEADERS = {
  CUR: ['交易时间', '账号', '国家', '收入', '支出'],
  ONL: ['Booking Time', 'Country', 'Credit', 'Debit'],
  SPL: ['Value Time', 'Ctry', 'In', 'Out'],
  DUA: ['记账时间', '国别', '收入', '支出', '备注'],
  DUB: ['记账时间', '国别', '收入', '支出', '余额', '类型'],
  DUC: ['余额日期', '国别', '日终余额'],
  ONE: ['Txn Time', 'Region', 'Paid In', 'Paid Out'],
  ROW: ['Post Time', 'Region Code', 'Money In', 'Money Out'],
  SHR: ['Entry Time', 'Area', 'Inflow', 'Outflow'],
  MRG: ['Settle Time', 'Acct No', 'Ccy', 'Amount In', 'Fee Ccy', 'Fee'],
  MRA: ['Booked At', 'Ccy', 'Amount In', 'Fee Ccy', 'Fee'],
  MRB: ['Posted At', 'Ccy', 'Amount In', 'Fee Ccy', 'Fee']
};
// 每个用途一家银行，余额互不影响；同一银行的美元、比索账户分开
const ACCOUNTS = {
  CUR: '6301000000000001',
  ONL_USD: '6302000000000001', ONL_MXN: '6302000000000002',
  SPL_USD: '6303000000000001', SPL_MXN: '6303000000000002',
  DUA_USD: '6304000000000001', DUA_MXN: '6304000000000002',
  ONE: '6305000000000001',
  ROW: '6306000000000001',
  SHR_USD: '6307000000000001', SHR_MXN: '6307000000000002',
  // 账户映射「缺币种时填」分别是 MXN、USD
  MRG_MXN: '6308000000000001', MRG_USD: '6308000000000002',
  MRA: '6309000000000001',
  // 两个账户、币种不同：账单里没有写账号时进确认页
  MRB_MXN: '6310000000000001', MRB_USD: '6310000000000002'
};
const SHARED_ID = '88004321';
const PAIRS = [{ source: 'US', currency: 'USD' }, { source: 'MX', currency: 'MXN' }];
const CONFIG = { enabled: true, pairs: PAIRS };
// 币种列选错时读到的写法：不能进活动日志与 Billflow 回执
const PAYEE_NAME = '测试贸易有限公司';

let passed = 0;
function check(condition, label, detail) {
  assert.ok(condition, `${label}${detail === undefined ? '' : `：${JSON.stringify(detail)}`}`);
  passed += 1;
}
function equal(actual, expected, label) {
  assert.deepEqual(actual, expected, label);
  passed += 1;
}
const listFiles = (directory) => (fs.existsSync(directory)
  ? fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(directory, entry.name);
    return entry.isDirectory() ? listFiles(target) : [target];
  }).sort()
  : []);

function parent() {
  const XLSX = require('xlsx');
  const { AppDatabase } = require('../../src/backend/database');
  const { readBalanceSeedRecords, upsertBalanceSeedRecord } = require('../../src/backend/balance-seed-store');
  const { SOURCE_DEFINITIONS, SOURCE_TYPES } = require('../../src/main-process/template-resources/position-structures');

  console.log('==== 需要币种映射 / 年月日时分秒 e2e 集成验证 ====');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-currency-value-mapping-'));
  const userData = path.join(temp, 'userData');
  const documents = path.join(temp, 'documents');
  const exchange = path.join(temp, 'exchange');
  const sources = path.join(temp, 'sources');
  const storageRoot = path.join(documents, STORAGE_DIR_NAME);
  [userData, storageRoot, sources, path.join(exchange, 'inbox'), path.join(exchange, 'outbox')]
    .forEach((directory) => fs.mkdirSync(directory, { recursive: true }));

  const writeSource = (name, rows, directory = sources) => {
    const filePath = path.join(directory, name);
    if (name.endsWith('.csv')) {
      fs.writeFileSync(filePath, rows.map((row) => row.join(',')).join('\n'));
      return filePath;
    }
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
    XLSX.writeFile(workbook, filePath);
    return filePath;
  };
  const readSheet = (filePath) => {
    const workbook = XLSX.readFile(filePath, { raw: true });
    const [header, ...rows] = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, raw: true, defval: '' });
    return rows.map((row) => Object.fromEntries(header.map((name, index) => [name, row[index]])));
  };
  const isoDate = (value) => (typeof value === 'number'
    ? new Date(Date.UTC(1899, 11, 30) + value * 86400000).toISOString().slice(0, 10)
    : String(value));
  const detailRows = (filePath) => readSheet(filePath)
    .map((row) => [isoDate(row.BillDate), String(row.MerchantId), row.Currency, row['Credit Amount'] || 0, row['Debit Amount'] || 0]);
  const balanceRows = (filePath) => readSheet(filePath)
    .map((row) => [String(row['银行账号']), row['币种'], row['期末余额']]).sort((left, right) => String(left).localeCompare(String(right)));

  try {
    // ===== 主库：模板、渠道与拆分行先建好，映射与设置经真实应用的保存入口写入 =====
    const database = new AppDatabase(path.join(userData, 'tool-data.sqlite'));
    database.init();
    const map = (templateField, mappedField) => ({ templateField, mappedField, mappedFields: mappedField ? [mappedField] : [] });
    const create = (key, name) => database.upsertTemplate({ name, sourceFileName: `${name}.xlsx`, headers: HEADERS[key] }).id;
    const ids = {
      CUR: create('CUR', 'CUR-US'), ONL: create('ONL', 'ONL-US'), SPL: create('SPL', 'SPL-US'), ONE: create('ONE', 'ONE-US'),
      ROW: create('ROW', 'ROW-US'), SHR: create('SHR', 'SHR-US'), DUA: create('DUA', 'DUA-US'), DUB: create('DUB', 'DUA-US-全量'), DUC: create('DUC', 'DUA-US-余额'),
      MRG: create('MRG', 'MRG-US'), MRA: create('MRA', 'MRA-US'), MRB: create('MRB', 'MRB-US')
    };
    const channelId = database.saveMappings(ids.DUA, [map('BillDate', '记账时间')], [], [], undefined, null, {
      channelAssignment: { mode: 'create' }
    }).channelAssignment.channelId;
    database.saveBillSplitRowCount(ids.SPL, 2);
    // 拆分行 1 取账单里的币种列；拆分行 2 的币种写死，不是账单里的写法
    database.saveBillSplitRow(ids.SPL, { seqNo: 1, currencySourceField: 'Ctry', creditSourceField: 'In', debitSourceField: '', amountSourceField: '', rowStatus: 'completed' });
    database.saveBillSplitRow(ids.SPL, { seqNo: 2, currencySourceField: 'Ctry', creditSourceField: '', debitSourceField: 'Out', amountSourceField: '', rowStatus: 'completed' });
    // 收入与手续费合并成一笔，各自取币种列；手续费的币种列为空时用账户映射的「缺币种时填」
    //   MRA、MRB 的账号取银行账户信息表：为空的币种要等选定大账号以后才补上
    [ids.MRG, ids.MRA, ids.MRB].forEach((id) => {
      database.saveBillSplitRowCount(id, 2);
      database.saveBillSplitRow(id, { seqNo: 1, currencySourceField: 'Ccy', creditSourceField: 'Amount In', debitSourceField: '', amountSourceField: '', rowStatus: 'completed' });
      database.saveBillSplitRow(id, { seqNo: 2, currencySourceField: 'Fee Ccy', creditSourceField: '', debitSourceField: 'Fee', amountSourceField: '', rowStatus: 'completed' });
      database.saveBillSplitMergeGroup(id, [1, 2]);
    });
    database.saveAccountMappings(ids.MRG, ['MXN', 'USD'].map((currency) => (
      { bankAccountId: ACCOUNTS[`MRG_${currency}`], clearingAccountId: ACCOUNTS[`MRG_${currency}`], noCurrency: true, currency }
    )));
    // 共用地区：同一个网银账单账户号按币种对应两个清结算账号
    database.saveAccountMappings(ids.SHR, [
      { bankAccountId: SHARED_ID, billCurrency: 'USD', clearingAccountId: ACCOUNTS.SHR_USD },
      { bankAccountId: SHARED_ID, billCurrency: 'MXN', clearingAccountId: ACCOUNTS.SHR_MXN }
    ]);
    database.replaceAutomationInstitutionBindings(['CUR', 'MRG', 'MRB'].map((key) => ({ institutionCode: key, ownerKind: 'template', ownerId: ids[key] })));
    database.close();

    const mappingsOf = (key, merchantId, extra = []) => {
      const [date, ...rest] = HEADERS[key];
      const [currency, credit, debit] = key === 'CUR' ? rest.slice(1) : rest;
      return [
        map('BillDate', date), map('MerchantId', merchantId), map('Currency', currency), map('Credit Amount', credit), map('Debit Amount', debit),
        map('Balance', '通过发生额计算'), ...extra
      ];
    };
    const curMappings = mappingsOf('CUR', '账号');
    const splitMappings = [
      map('BillDate', 'Value Time'), map('MerchantId', CURRENCY_ONLY), map('Balance', '通过发生额计算'), map('是否拆分/合并明细账单', '是')
    ];
    const mergeMappings = (date, merchantId) => [
      map('BillDate', date), map('MerchantId', merchantId), map('Balance', '通过发生额计算'), map('是否拆分/合并明细账单', '是')
    ];
    const pairOf = (usd, mxn) => [{ currency: 'USD', merchantId: usd }, { currency: 'MXN', merchantId: mxn }];
    const save = (id, templateId, mappings, extra = {}) => ({ op: 'call', id, api: 'templates.saveMappings', args: [{
      templateId, mappings, bigAccounts: [], fixedAssignments: [], dateFormat: 'YMDHMS', currencyValueMappingConfig: CONFIG, ...extra
    }] });
    const channel = { mode: 'join', channelId };
    const dualAccounts = { currencyBigAccounts: pairOf(ACCOUNTS.DUA_USD, ACCOUNTS.DUA_MXN) };

    const accountHeaders = [...SOURCE_DEFINITIONS[SOURCE_TYPES.BANK_ACCOUNT].headers];
    const accountFile = writeSource('银行账户信息.xlsx', [accountHeaders, ...[
      ['CUR', 'US', ACCOUNTS.CUR, 'USD'], ['CUR', 'US', ACCOUNTS.CUR, 'MXN'],
      ['ONL', 'US', ACCOUNTS.ONL_USD, 'USD'], ['ONL', 'US', ACCOUNTS.ONL_MXN, 'MXN'],
      ['SPL', 'US', ACCOUNTS.SPL_USD, 'USD'], ['SPL', 'US', ACCOUNTS.SPL_MXN, 'MXN'],
      ['DUA', 'US', ACCOUNTS.DUA_USD, 'USD'], ['DUA', 'US', ACCOUNTS.DUA_MXN, 'MXN'],
      ['ONE', 'US', ACCOUNTS.ONE, 'USD'], ['ROW', 'US', ACCOUNTS.ROW, 'USD'], ['ROW', 'US', ACCOUNTS.ROW, 'MXN'],
      ['SHR', 'US', ACCOUNTS.SHR_USD, 'USD'], ['SHR', 'MX', ACCOUNTS.SHR_MXN, 'MXN'],
      ['MRG', 'US', ACCOUNTS.MRG_MXN, 'USD'], ['MRG', 'US', ACCOUNTS.MRG_MXN, 'MXN'], ['MRG', 'US', ACCOUNTS.MRG_USD, 'USD'],
      ['MRA', 'US', ACCOUNTS.MRA, 'MXN'], ['MRB', 'US', ACCOUNTS.MRB_MXN, 'MXN'], ['MRB', 'US', ACCOUNTS.MRB_USD, 'USD']
    ].map(([bankName, location, account, currency]) => accountHeaders.map((header) => ({
      '银行/通道简称': bankName, 开户地: location, 银行账号: account, 币种: currency, 账户性质: '客资', 账户状态: '正常', 是否参与对账: '是'
    })[header] ?? ''))]);

    const seed = (templateName, merchantId, currency, endBalance) => upsertBalanceSeedRecord(storageRoot, {
      templateName, merchantId, currency, billDate: '2026-12-01', endBalance, generationMethod: '人工录入', overwrite: true
    });
    [['CUR-US', ACCOUNTS.CUR, ACCOUNTS.CUR], ['ONL-US', ACCOUNTS.ONL_USD, ACCOUNTS.ONL_MXN], ['SPL-US', ACCOUNTS.SPL_USD, ACCOUNTS.SPL_MXN],
      ['DUA-US', ACCOUNTS.DUA_USD, ACCOUNTS.DUA_MXN], ['ROW-US', ACCOUNTS.ROW, ACCOUNTS.ROW]].forEach(([name, usd, mxn]) => {
      seed(name, usd, 'USD', 1000);
      seed(name, mxn, 'MXN', 2000);
    });
    seed('ONE-US', ACCOUNTS.ONE, 'USD', 1000);
    seed('MRG-US', ACCOUNTS.MRG_MXN, 'USD', 1000);
    seed('MRG-US', ACCOUNTS.MRG_USD, 'USD', 1000);
    seed('MRA-US', ACCOUNTS.MRA, 'MXN', 1000);
    seed('MRB-US', ACCOUNTS.MRB_USD, 'USD', 1000);
    seed('SHR-US', ACCOUNTS.SHR_USD, 'USD', 1000);
    seed('SHR-MX', ACCOUNTS.SHR_MXN, 'MXN', 2000);

    // ===== 账单：日期都是 14 位数字的文本 =====
    const at = (day, time = '181230') => `202612${day}${time}`;
    const curRows = (day) => [
      [at(day), ACCOUNTS.CUR, 'US', 100.5, ''], [at(day), ACCOUNTS.CUR, ' mx ', '', 30], [at(day), ACCOUNTS.CUR, 'usd', 2, ''],
      [at(day), ACCOUNTS.CUR, '美元', '', 1], [at(day), ACCOUNTS.CUR, 'MXN', 5, '']
    ];
    const curExpected = (date) => [
      [date, ACCOUNTS.CUR, 'USD', 100.5, 0], [date, ACCOUNTS.CUR, 'MXN', 0, 30], [date, ACCOUNTS.CUR, 'USD', 2, 0],
      [date, ACCOUNTS.CUR, 'USD', 0, 1], [date, ACCOUNTS.CUR, 'MXN', 5, 0]
    ];
    const files = {
      cur: writeSource('CUR-daily.xlsx', [HEADERS.CUR, ...curRows('03')]),
      curCsv: writeSource('CUR-daily.csv', [HEADERS.CUR, ...curRows('04')]),
      // 第 7 行 CA 没有配置；第 8 行 CA 收支为 0，不进明细，不拦
      curUnmapped: writeSource('CUR-ca.xlsx', [HEADERS.CUR, ...curRows('05'), [at('05'), ACCOUNTS.CUR, 'CA', 7, ''], [at('05'), ACCOUNTS.CUR, 'CA', 0, 0]]),
      curZero: writeSource('CUR-zero.xlsx', [HEADERS.CUR, ...curRows('05'), [at('05'), ACCOUNTS.CUR, 'CA', 0, '']]),
      curBadTime: writeSource('CUR-time.xlsx', [HEADERS.CUR, [at('07'), ACCOUNTS.CUR, 'US', 1, ''], [at('07', '251230'), ACCOUNTS.CUR, 'US', 1, '']]),
      curPlain: writeSource('CUR-plain.xlsx', [HEADERS.CUR, ['2026-12-06', ACCOUNTS.CUR, 'US', 1, '']]),
      onl: writeSource('ONL-daily.xlsx', [HEADERS.ONL, [at('02'), 'US', 10, ''], [at('02'), 'MX', '', 4], [at('02'), 'USD', 1, '']]),
      // CA 没有配置（第 2 行）；EUR 是币种代码，但没有维护大账号（第 3 行）
      onlUnmapped: writeSource('ONL-ca.xlsx', [HEADERS.ONL, [at('03'), 'CA', 10, ''], [at('03'), 'EUR', '', 4], [at('03'), 'US', 1, '']]),
      spl: writeSource('SPL-daily.xlsx', [HEADERS.SPL, [at('02'), 'US', 10, 3], [at('02'), 'MX', 20, 4]]),
      splUnmapped: writeSource('SPL-ca.xlsx', [HEADERS.SPL, [at('03'), 'US', 10, 3], [at('03'), 'CA', 20, 4]]),
      dua: writeSource('DUA-daily.xlsx', [HEADERS.DUA, [at('02'), 'US', 100, '', 'a'], [at('02'), 'MX', 200, '', 'b']]),
      // 银行文件：只有换汇进明细；被过滤掉的行里另有没有配置的 CA
      dub: writeSource('DUA-full.xlsx', [HEADERS.DUB,
        [at('02'), 'US', 100, '', 1100, '入账'], [at('02'), 'MX', 200, '', 2200, '入账'],
        [at('02'), 'US', 50, '', 1150, '换汇'], [at('02'), 'MX', '', 20, 2180, '换汇'], [at('02'), 'CA', 9, '', 9, '入账']]),
      duc: writeSource('DUA-balance.xlsx', [HEADERS.DUC, [at('02', '235959'), 'US', 1150], [at('02', '235959'), 'MX', 2181], [at('02', '235959'), 'CA', 9]]),
      // 只有一个可用账户：账号写在表头上方，按账单内容识别
      one: writeSource('ONE-daily.xlsx', [['Account Number', ACCOUNTS.ONE], HEADERS.ONE, [at('02'), 'CA', 10, ''], [at('02'), 'US', '', 4]]),
      row: writeSource(`ROW_${ACCOUNTS.ROW}.xlsx`, [HEADERS.ROW, [at('02'), 'US', 10, ''], [at('02'), 'MX', '', 4]]),
      rowUnmapped: writeSource(`ROW_${ACCOUNTS.ROW}_ca.xlsx`, [HEADERS.ROW, [at('03'), 'US', 10, ''], [at('03'), 'CA', '', 4]]),
      shr: writeSource(`SHR_${SHARED_ID}.xlsx`, [HEADERS.SHR, [at('02'), 'US', 10, ''], [at('02'), 'MX', '', 4]]),
      // 手续费写了币种、或补上的币种与收入相同：照常合并；第 3 行手续费的币种补成 MXN，与收入不同
      mrg: writeSource('MRG-daily.xlsx', [HEADERS.MRG, [at('02'), ACCOUNTS.MRG_MXN, 'USD', 100, 'USD', 5], [at('02'), ACCOUNTS.MRG_USD, 'USD', 100, '', 5]]),
      mrgMismatch: writeSource('MRG-mix.xlsx', [HEADERS.MRG, [at('08'), ACCOUNTS.MRG_USD, 'USD', 10, '', 1], [at('08'), ACCOUNTS.MRG_MXN, 'USD', 100, '', 5]]),
      // 收入的币种为空、手续费写 US：第 3 行收入补成 MXN；另一份补成 USD，软件不知道 US 就是 USD
      mrgWriting: writeSource('MRG-us.xlsx', [HEADERS.MRG, [at('08'), ACCOUNTS.MRG_USD, '', 10, 'USD', 1], [at('08'), ACCOUNTS.MRG_MXN, '', 100, 'US', 5]]),
      mrgSameCurrency: writeSource('MRG-usd.xlsx', [HEADERS.MRG, [at('03'), ACCOUNTS.MRG_USD, '', 100, 'US', 5]]),
      mrgName: writeSource('MRG-name.xlsx', [HEADERS.MRG, [at('08'), ACCOUNTS.MRG_MXN, '', 100, PAYEE_NAME, 5]]),
      mra: writeSource('MRA-daily.xlsx', [['Account Number', ACCOUNTS.MRA], HEADERS.MRA, [at('02'), '', 100, 'MXN', 5]]),
      mraWriting: writeSource('MRA-us.xlsx', [['Account Number', ACCOUNTS.MRA], HEADERS.MRA, [at('08'), '', 100, 'US', 5]]),
      // 一次导入两份：第二份的第 3 行手续费写 US；文件名里写着账号的那份不进确认页
      mrb: [writeSource('MRB-a.xlsx', [HEADERS.MRB, [at('02'), '', 100, 'USD', 5]]), writeSource('MRB-b.xlsx', [HEADERS.MRB, [at('02'), '', 10, 'USD', 1], [at('02'), 'usd', 20, '', 2]])],
      mrbWriting: [writeSource('MRB-c.xlsx', [HEADERS.MRB, [at('08'), '', 100, 'USD', 5]]), writeSource('MRB-us.xlsx', [HEADERS.MRB, [at('08'), '', 10, 'USD', 1], [at('08'), '', 100, 'US', 5]])],
      mrbNamed: writeSource(`MRB_${ACCOUNTS.MRB_MXN}.xlsx`, [HEADERS.MRB, [at('08'), '', 5, 'US', 5]]),
      mrbOn: writeSource('MRB-on.xlsx', [HEADERS.MRB, [at('03'), '', 100, 'US', 5]])
    };

    // ===== Billflow 任务（都是 12-02；失败的先投递） =====
    const stageTask = (suffix, name, rows, bank = 'CUR') => {
      const folder = `2026-12-02_${bank}_${suffix}`;
      const directory = path.join(exchange, 'inbox', folder);
      fs.mkdirSync(directory, { recursive: true });
      const bytes = fs.readFileSync(writeSource(name, rows, directory));
      fs.writeFileSync(path.join(directory, 'request.json'), JSON.stringify({
        version: 1, taskId: `task-${folder}`, folder, institutionCode: bank, institutionName: bank, billType: 'B',
        startDate: '2026-12-02', endDate: '2026-12-02', createdAt: '2026-12-05T07:15:00.000Z',
        files: [{ name, billType: 'TRANSACTION', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), rows: rows.length - 1 }]
      }));
      return folder;
    };
    const tasks = {
      unmapped: stageTask('unmapped', 'Daily-ca.xlsx', [HEADERS.CUR, ...curRows('02'), [at('02'), ACCOUNTS.CUR, 'CA', 7, '']]),
      merged: stageTask('merged', 'Daily-mrg.xlsx', [HEADERS.MRG, [at('02'), ACCOUNTS.MRG_MXN, 'USD', 100, '', 5]], 'MRG'),
      mergedWriting: stageTask('mergedWriting', 'Daily-mrg-us.xlsx', [HEADERS.MRG, [at('02'), ACCOUNTS.MRG_MXN, '', 100, 'US', 5]], 'MRG'),
      mergedName: stageTask('mergedName', 'Daily-mrg-name.xlsx', [HEADERS.MRG, [at('02'), ACCOUNTS.MRG_MXN, '', 100, PAYEE_NAME, 5]], 'MRG'),
      mergedNamed: stageTask('mergedNamed', `MRB_${ACCOUNTS.MRB_MXN}.xlsx`, [HEADERS.MRB, [at('02'), '', 100, 'US', 5]], 'MRB'),
      mapped: stageTask('mapped', 'Daily.xlsx', [HEADERS.CUR, ...curRows('02')])
    };

    const bundlePath = path.join(temp, 'bundle.json');
    const futureBundlePath = path.join(temp, 'future.json');
    const strippedBundlePath = path.join(temp, 'stripped.json');
    const balanceCheckPath = path.join(temp, 'balance-check.xlsx');
    // pick：进了确认页时，每份文件都选这个账户
    const importOf = (id, file, templateId, pick = null) => ({ op: 'import', id, files: [file].flat(), templateId, pick });
    const pickOf = (currency) => ({ merchantId: ACCOUNTS[`MRB_${currency}`], currency });
    const mrbMappings = [...mergeMappings('Posted At', ACCOUNT_TABLE), map('优先识读文件名/sheet名', '是')];
    const ops = [
      { op: 'files', files: [accountFile] },
      { op: 'call', id: 'pick', api: 'bankAccounts.pickImportFile', args: [] },
      { op: 'call', id: 'prepare', api: 'bankAccounts.prepareImport', args: [{ filePath: accountFile }] },
      { op: 'call', id: 'commit', api: 'bankAccounts.commitImport', args: [{ importToken: { $ref: 'prepare.importToken' } }] },
      // 保存：不合规的设置拒绝；不带这项的保存不会清掉
      save('saveEmpty', ids.CUR, curMappings, { currencyValueMappingConfig: { enabled: true, pairs: [] } }),
      save('saveUnknown', ids.CUR, curMappings, { currencyValueMappingConfig: { enabled: true, pairs: [{ source: 'US', currency: 'USX' }] } }),
      save('saveDuplicate', ids.CUR, curMappings, { currencyValueMappingConfig: { enabled: true, pairs: [...PAIRS, { source: 'us', currency: 'MXN' }] } }),
      { op: 'call', id: 'rejected', api: 'templates.getMappings', args: [ids.CUR] },
      // 没有勾选（只填写了映射）、日期顺序为自动
      save('saveOff', ids.CUR, curMappings, { dateFormat: 'auto', currencyValueMappingConfig: { enabled: false, pairs: PAIRS } }),
      importOf('dateOff', files.cur, ids.CUR),
      importOf('currencyOff', files.curPlain, ids.CUR),
      save('saveCur', ids.CUR, curMappings),
      save('saveCurAgain', ids.CUR, curMappings, { currencyValueMappingConfig: undefined, dateFormat: undefined }),
      { op: 'call', id: 'curMappings', api: 'templates.getMappings', args: [ids.CUR] },
      save('saveOnl', ids.ONL, mappingsOf('ONL', CURRENCY_ONLY), { currencyBigAccounts: pairOf(ACCOUNTS.ONL_USD, ACCOUNTS.ONL_MXN) }),
      save('saveSpl', ids.SPL, splitMappings, { currencyBigAccounts: pairOf(ACCOUNTS.SPL_USD, ACCOUNTS.SPL_MXN) }),
      save('saveDua', ids.DUA, mappingsOf('DUA', CURRENCY_ONLY), dualAccounts),
      save('saveDub', ids.DUB, mappingsOf('DUB', CURRENCY_ONLY, [map('过滤账单', '是')]), {
        ...dualAccounts, channel, templateType: 'detail-balance', balanceCheckField: '余额',
        preprocessRowFilterRules: [{ seq: 1, conditions: [{ field: '类型', op: '等于', value: '换汇' }] }]
      }),
      save('saveDuc', ids.DUC, [map('BillDate', '余额日期'), map('MerchantId', CURRENCY_ONLY), map('Currency', '国别'), map('Balance', '日终余额')], {
        ...dualAccounts, channel, templateType: 'balance'
      }),
      save('saveOne', ids.ONE, mappingsOf('ONE', ACCOUNT_TABLE)),
      save('saveRow', ids.ROW, mappingsOf('ROW', ACCOUNT_TABLE, [map('优先识读文件名/sheet名', '是'), map('币种取自账单内容', '是')])),
      save('saveShr', ids.SHR, mappingsOf('SHR', ACCOUNT_TABLE, [map('优先识读文件名/sheet名', '是'), map('币种取自账单内容', '是')]), { sharedLocations: ['MX'] }),
      save('saveMrg', ids.MRG, mergeMappings('Settle Time', 'Acct No'), { currencyValueMappingConfig: null }),
      save('saveMra', ids.MRA, mergeMappings('Booked At', ACCOUNT_TABLE), { currencyValueMappingConfig: null }),
      save('saveMrb', ids.MRB, mrbMappings, { currencyValueMappingConfig: null }),
      // Billflow
      { op: 'call', id: 'enable', api: 'automation.setEnabled', args: [true] },
      ...Object.values(tasks).map((folder) => ({ op: 'deliver', folder })),
      { op: 'call', id: 'disable', api: 'automation.setEnabled', args: [false] },
      // 账号取自账单列
      importOf('cur', files.cur, ids.CUR),
      importOf('curCsv', files.curCsv, FILENAME_MAPPING),
      importOf('curUnmapped', files.curUnmapped, ids.CUR),
      importOf('curBadTime', files.curBadTime, ids.CUR),
      importOf('curZero', files.curZero, ids.CUR),
      // 仅有币种无账户号：普通、拆分；两份文件都有问题时一次列出
      importOf('onl', files.onl, ids.ONL),
      importOf('spl', files.spl, ids.SPL),
      importOf('splUnmapped', files.splUnmapped, ids.SPL),
      importOf('bothUnmapped', [files.onlUnmapped, files.curUnmapped], FILENAME_MAPPING),
      // 明细+余额账单的自动核对、余额校验
      importOf('dual', [files.dua, files.dub], FILENAME_MAPPING),
      { op: 'files', files: [files.duc] },
      { op: 'call', id: 'balanceImport', api: 'balanceCheck.importFile', args: [] },
      { op: 'call', id: 'balanceRun', api: 'balanceCheck.run', args: [] },
      { op: 'savePath', filePath: balanceCheckPath },
      { op: 'call', id: 'balanceExport', api: 'balanceCheck.exportResult', args: [] },
      // 取银行账户信息表
      importOf('one', files.one, ids.ONE),
      importOf('row', files.row, ids.ROW),
      importOf('rowUnmapped', files.rowUnmapped, ids.ROW),
      importOf('shr', files.shr, ids.SHR),
      // 没有勾选「需要币种映射」的合并明细账单
      importOf('mrg', files.mrg, ids.MRG),
      ...['mrgMismatch', 'mrgWriting', 'mrgSameCurrency', 'mrgName'].map((id) => importOf(id, files[id], ids.MRG)),
      importOf('mra', files.mra, ids.MRA),
      importOf('mraWriting', files.mraWriting, ids.MRA),
      // 在确认页选大账号、按文件名识别大账号：选定以后不重新读取账单。被拒绝的不算导入过，同样两份可以再导入
      importOf('mrbOther', files.mrb, ids.MRB, pickOf('MXN')),
      importOf('mrb', files.mrb, ids.MRB, pickOf('USD')),
      importOf('mrbWriting', files.mrbWriting, ids.MRB, pickOf('USD')),
      importOf('mrbNamed', files.mrbNamed, ids.MRB),
      // 勾选并配置 US 后，同样两份账单重新导入
      save('saveMrgOn', ids.MRG, mergeMappings('Settle Time', 'Acct No')),
      importOf('mrgWritingOn', files.mrgWriting, ids.MRG),
      importOf('mrgSameCurrencyOn', files.mrgSameCurrency, ids.MRG),
      // 开了「重复账单过滤」时，写入所选账户与核对在开始生成之前
      save('saveMrbOn', ids.MRB, [...mrbMappings, map('重复账单过滤', '是')]),
      importOf('mrbOnOther', files.mrbOn, ids.MRB, pickOf('MXN')),
      importOf('mrbOn', files.mrbOn, ids.MRB, pickOf('USD')),
      { op: 'exports', id: 'exports' },
      // 模板包：导出后改掉设置，再导入恢复；去掉设置的包覆盖导入后清空
      { op: 'savePath', filePath: bundlePath },
      { op: 'call', id: 'exportBundle', api: 'templates.exportBundle', args: [{ channelIds: [], templateIds: [ids.CUR, ids.ONL] }] },
      { op: 'rewriteBundle', from: bundlePath, to: futureBundlePath, future: true },
      { op: 'rewriteBundle', from: bundlePath, to: strippedBundlePath, strip: true },
      save('changeCur', ids.CUR, curMappings, { dateFormat: 'auto', currencyValueMappingConfig: { enabled: true, pairs: [{ source: 'US', currency: 'MXN' }] } }),
      { op: 'files', files: [futureBundlePath] },
      { op: 'call', id: 'importFuture', api: 'templates.importBundle', args: [] },
      { op: 'files', files: [bundlePath] },
      { op: 'call', id: 'importBundle', api: 'templates.importBundle', args: [] },
      { op: 'call', id: 'templates', api: 'templates.list', args: [] },
      { op: 'files', files: [strippedBundlePath] },
      { op: 'call', id: 'importStripped', api: 'templates.importBundle', args: [] },
      { op: 'call', id: 'strippedTemplates', api: 'templates.list', args: [] }
    ];

    const child = spawnSync(require('electron'), [__filename], {
      cwd: root, encoding: 'utf8', timeout: 240000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env, STATEMENT_CURRENCY_VALUE_MAPPING_CHILD: '1', STATEMENT_CURRENCY_VALUE_MAPPING_OPS: JSON.stringify(ops),
        BILLFLOW_EXCHANGE_ROOT: exchange, APP_USER_DATA_DIR: userData, APP_DOCUMENTS_DIR: documents, ELECTRON_DISABLE_SECURITY_WARNINGS: 'true'
      }
    });
    const line = String(child.stdout || '').split(/\r?\n/).find((item) => item.startsWith(PREFIX));
    const result = line ? JSON.parse(line.slice(PREFIX.length)) : null;
    if (child.error || child.status !== 0 || !result || !result.ok) {
      throw new Error([child.error?.message, `真实应用退出码 ${child.status}，信号 ${child.signal || '无'}`,
        JSON.stringify(result, null, 2), child.stdout, child.stderr].filter(Boolean).join('\n').slice(0, 20000));
    }
    const { state } = result;
    if (process.env.STATEMENT_CURRENCY_VALUE_MAPPING_DUMP) fs.writeFileSync(process.env.STATEMENT_CURRENCY_VALUE_MAPPING_DUMP, JSON.stringify(state, null, 2));
    const outbox = (folder, name = '') => path.join(exchange, 'outbox', folder, name);
    const readResult = (folder) => JSON.parse(fs.readFileSync(outbox(folder, 'result.json'), 'utf8'));
    const exportOf = (bank, kind, date) => {
      const found = state.exports.filter((file) => path.basename(file).startsWith(`${bank}-US`) && path.basename(file).endsWith(`${kind}-${date}.xlsx`));
      assert.equal(found.length, 1, `${bank} ${kind} ${date}：${JSON.stringify(state.exports.map((file) => path.basename(file)))}`);
      return path.join(storageRoot, found[0]);
    };

    // ===== 保存 =====
    equal(state.commit.status, 'success', '导入银行账户信息');
    equal(['saveEmpty', 'saveUnknown', 'saveDuplicate'].map((id) => state[id].status), ['error', 'error', 'error'], '不合规的币种映射不保存');
    check(/请点击【映射设置】，至少填写 1 行/.test(state.saveEmpty.message), '没有填写', state.saveEmpty);
    check(/映射币种「USX」不在币种映射表中/.test(state.saveUnknown.message), '映射币种不在币种映射表里', state.saveUnknown);
    check(/账单币种「us」重复（第 1、3 行）/.test(state.saveDuplicate.message), '同一写法重复（不分大小写）', state.saveDuplicate);
    equal([state.rejected.template.currencyValueMappingConfig, state.rejected.dateFormat], [null, 'auto'], '被拒绝的保存没有写入任何设置');
    ['saveOff', 'saveCur', 'saveCurAgain', 'saveOnl', 'saveSpl', 'saveDua', 'saveDub', 'saveDuc', 'saveOne', 'saveRow', 'saveShr', 'saveMrg', 'saveMra', 'saveMrb', 'saveMrgOn', 'saveMrbOn', 'changeCur']
      .forEach((id) => equal(state[id].status, 'success', `${id} ${state[id].message || ''}`));
    equal([state.curMappings.template.currencyValueMappingConfig, state.curMappings.dateFormat], [CONFIG, 'YMDHMS'], '设置随映射保存，之后不带这两项的保存不会清掉');

    // ===== 不勾选 =====
    check(state.dateOff.status === 'error' && /账单日期存在无效值/.test(state.dateOff.message), '日期顺序为自动：14 位数字仍是无效日期', state.dateOff);
    equal(state.currencyOff.status, 'manual-balance-required', `没有勾选「需要币种映射」：US 照原样当作币种，没有这个币种的余额 ${state.currencyOff.message || ''}`);
    equal(detailRows(exportOf('CUR', 'COMMON', '2026-12-06')), [['2026-12-06', ACCOUNTS.CUR, 'US', 1, 0]], '没有勾选「需要币种映射」：明细照原样输出 US');

    // ===== 账号取自账单列 =====
    [['cur', '2026-12-03'], ['curCsv', '2026-12-04']].forEach(([id, date], index) => {
      equal(state[id].status, 'success', `${id} 导入成功 ${state[id].message || ''}`);
      equal(detailRows(exportOf('CUR', 'COMMON', date)), curExpected(date), `${id}：US / MX、代码与完整名称都换成币种代码，日期只取年月日`);
      // 美元每天 +101.5、比索每天 -25；Billflow 12-02 已计一天
      equal(balanceRows(exportOf('CUR', 'BALANCE', date)), [[ACCOUNTS.CUR, 'MXN', 2000 - 25 * (index + 2)], [ACCOUNTS.CUR, 'USD', 1000 + 101.5 * (index + 2)]], `${id}：两个币种的余额分开`);
    });
    const valueLine = (template, file, value, line) => `模板「${template}」文件「${file}」币种「${value}」：第 ${line} 行，请在「需要币种映射」的【映射设置】里补充`;
    const unmappedOf = (id) => [state[id].status, state[id].errorCode, state[id].detailLines];
    equal(unmappedOf('curUnmapped'), ['error', 'CURRENCY_VALUE_UNMAPPED', [valueLine('CUR-US', 'CUR-ca.xlsx', 'CA', 7)]], '混入 CA：整份不生成，列出写法与行号；收支为 0 的那一行不列');
    check(/^有 1 行明细的币种写法没有在「需要币种映射」的【映射设置】中配置，也不是币种代码/.test(state.curUnmapped.message), '混入 CA：说明原因', state.curUnmapped);
    check(state.curBadTime.status === 'error' && /账单日期存在无效值：第 3 行「20261207251230」/.test(state.curBadTime.message), '时分秒不合理：按无效日期拒绝', state.curBadTime);
    check(state.curZero.status === 'warning' && /已过滤1条收支均为0或空值的明细/.test(state.curZero.message), '没有配置的写法只出现在收支为 0 的行：照常生成', state.curZero);
    equal(detailRows(exportOf('CUR', 'COMMON', '2026-12-05')), curExpected('2026-12-05'), '收支为 0 的行不进明细');

    // ===== 仅有币种无账户号 =====
    equal(state.onl.status, 'success', `仅有币种无账户号 ${state.onl.message || ''}`);
    equal(detailRows(exportOf('ONL', 'COMMON', '2026-12-02')), [
      ['2026-12-02', ACCOUNTS.ONL_USD, 'USD', 10, 0], ['2026-12-02', ACCOUNTS.ONL_MXN, 'MXN', 0, 4], ['2026-12-02', ACCOUNTS.ONL_USD, 'USD', 1, 0]
    ], '先换币种，再按换后的币种找大账号');
    equal(balanceRows(exportOf('ONL', 'BALANCE', '2026-12-02')), [[ACCOUNTS.ONL_USD, 'USD', 1011], [ACCOUNTS.ONL_MXN, 'MXN', 1996]], '仅有币种无账户号：余额');
    equal(state.spl.status, 'success', `拆分明细 ${state.spl.message || ''}`);
    equal(detailRows(exportOf('SPL', 'COMMON', '2026-12-02')).sort((left, right) => String(left).localeCompare(String(right))), [
      ['2026-12-02', ACCOUNTS.SPL_USD, 'USD', 0, 3], ['2026-12-02', ACCOUNTS.SPL_USD, 'USD', 10, 0],
      ['2026-12-02', ACCOUNTS.SPL_MXN, 'MXN', 0, 4], ['2026-12-02', ACCOUNTS.SPL_MXN, 'MXN', 20, 0]
    ], '拆分明细：两条拆分行都按换后的币种找大账号');
    equal(balanceRows(exportOf('SPL', 'BALANCE', '2026-12-02')), [[ACCOUNTS.SPL_USD, 'USD', 1007], [ACCOUNTS.SPL_MXN, 'MXN', 2016]], '拆分明细：余额');
    equal(unmappedOf('splUnmapped'), ['error', 'CURRENCY_VALUE_UNMAPPED', [valueLine('SPL-US', 'SPL-ca.xlsx', 'CA', 3)]],
      '拆分明细混入 CA：两条拆分行只算一行，提示去【映射设置】，不说没有维护大账号');
    equal(unmappedOf('bothUnmapped'), ['error', 'CURRENCY_VALUE_UNMAPPED', [
      valueLine('ONL-US', 'ONL-ca.xlsx', 'CA', 2),
      '模板「ONL-US」文件「ONL-ca.xlsx」币种「EUR」：第 3 行，请在 MerchantId 的【映射管理】里补充',
      valueLine('CUR-US', 'CUR-ca.xlsx', 'CA', 7)
    ]], '两份文件的问题一次列出：CA 去【映射设置】补，EUR 去【映射管理】补');

    // ===== 明细+余额账单、余额校验 =====
    equal(state.dual.status, 'warning', `明细+余额账单：有一种写法没有配置，状态为有提示 ${state.dual.message || ''}`);
    check(/余额校验：2 个账户、2 天发生额与余额一致；银行文件有 1 种币种写法没有在【映射设置】中配置（1 行），未核对/.test(state.dual.message),
      '自动核对：两个币种都按换后的币种归到账户，CA 单独列出', state.dual.message);
    equal(balanceRows(exportOf('DUA', 'BALANCE', '2026-12-02')), [[ACCOUNTS.DUA_USD, 'USD', 1150], [ACCOUNTS.DUA_MXN, 'MXN', 2180]], '明细+余额账单：余额');
    equal([state.balanceImport.status, state.balanceImport.rowCount, state.balanceImport.invalidRowCount], ['success', 3, 1], `余额校验读入 ${state.balanceImport.message || ''}`);
    equal(state.balanceRun.status, 'success', `余额校验 ${state.balanceRun.message || ''}`);
    const checked = readSheet(balanceCheckPath).map((row) => Object.values(row).map(String).join('｜'));
    equal(checked.length, 3, '余额校验结果三行');
    const checkedLine = (pattern) => checked.find((item) => pattern.test(item)) || '';
    check(/USD/.test(checkedLine(new RegExp(ACCOUNTS.DUA_USD))) && /一致/.test(checkedLine(new RegExp(ACCOUNTS.DUA_USD))) && !/不一致/.test(checkedLine(new RegExp(ACCOUNTS.DUA_USD))),
      '余额校验：US 按 USD 的账户比对，一致', checked);
    check(/MXN/.test(checkedLine(new RegExp(ACCOUNTS.DUA_MXN))) && /不一致/.test(checkedLine(new RegExp(ACCOUNTS.DUA_MXN))), '余额校验：MX 按 MXN 的账户比对，差 1 判不一致', checked);
    check(/CA/.test(checkedLine(/无法校验/)) && /【映射设置】/.test(checkedLine(/无法校验/)) && !/大账号/.test(checkedLine(/无法校验/)), '余额校验：CA 记无法校验，原因指向【映射设置】', checked);

    // ===== 取银行账户信息表 =====
    equal(state.one.status, 'success', `币种由大账号决定 ${state.one.message || ''}`);
    equal(detailRows(exportOf('ONE', 'COMMON', '2026-12-02')), [['2026-12-02', ACCOUNTS.ONE, 'USD', 10, 0], ['2026-12-02', ACCOUNTS.ONE, 'USD', 0, 4]],
      '币种由所选大账号决定：不看账单里的写法，CA 不拦');
    equal(state.row.status, 'success', `币种取自账单内容 ${state.row.message || ''}`);
    equal(detailRows(exportOf('ROW', 'COMMON', '2026-12-02')), [['2026-12-02', ACCOUNTS.ROW, 'USD', 10, 0], ['2026-12-02', ACCOUNTS.ROW, 'MXN', 0, 4]], '币种取自账单内容：按换后的币种');
    equal(balanceRows(exportOf('ROW', 'BALANCE', '2026-12-02')), [[ACCOUNTS.ROW, 'MXN', 1996], [ACCOUNTS.ROW, 'USD', 1010]], '币种取自账单内容：余额分币种');
    equal(unmappedOf('rowUnmapped'), ['error', 'CURRENCY_VALUE_UNMAPPED', [valueLine('ROW-US', path.basename(files.rowUnmapped), 'CA', 3)]], '币种取自账单内容混入 CA：提示去【映射设置】');
    equal(state.shr.status, 'success', `共用地区 ${state.shr.message || ''}`);
    const shared = state.exports.filter((file) => /^SHR/.test(path.basename(file)) && /COMMON-2026-12-02\.xlsx$/.test(file))
      .flatMap((file) => detailRows(path.join(storageRoot, file)));
    check(shared.some((row) => row[1] === ACCOUNTS.SHR_USD && row[2] === 'USD') && shared.some((row) => row[1] === ACCOUNTS.SHR_MXN && row[2] === 'MXN')
      && shared.every((row) => ['USD', 'MXN'].includes(row[2])), '共用地区：账户号 + 换后的币种对应各地区的账号', shared);

    // ===== 没有勾选「需要币种映射」的合并明细账单（B403、B413） =====
    equal(state.mrg.status, 'success', `合并明细账单：币种相同时照常合并 ${state.mrg.message || ''}`);
    equal(detailRows(exportOf('MRG', 'COMMON', '2026-12-02')), [['2026-12-02', ACCOUNTS.MRG_MXN, 'USD', 95, 0], ['2026-12-02', ACCOUNTS.MRG_USD, 'USD', 95, 0]],
      '合并明细账单：手续费写了币种、或「缺币种时填」与收入相同，求净额');
    equal(balanceRows(exportOf('MRG', 'BALANCE', '2026-12-02')), [[ACCOUNTS.MRG_MXN, 'USD', 1095], [ACCOUNTS.MRG_USD, 'USD', 1095]], '合并明细账单：余额');
    check(state.mrgMismatch.status === 'error' && /第 3 行的币种有 USD、MXN/.test(state.mrgMismatch.message) && /缺币种时填/.test(state.mrgMismatch.message),
      '合并明细账单：手续费的币种补成另一种时整份不生成，写明行号、币种与去哪里核对', state.mrgMismatch);
    const mergeDetail = (id) => [state[id].status, state[id].errorCode, state[id].detailLines];
    const mergeLine = (file, line, base, fee) => `文件「${file}」第 ${line} 行：账单序号 1 没有读到币种，用的是 ${base}；账单序号 2 的币种为 ${fee}`;
    equal(mergeDetail('mrgWriting'), ['error', 'BILL_MERGE_CURRENCY_MISMATCH', [mergeLine('MRG-us.xlsx', 3, 'MXN', 'US')]],
      '收入的币种补成 MXN、手续费写 US：整份不生成，明细写明哪一行的币种是补上的');
    check(/第 3 行的币种有 MXN、US/.test(state.mrgWriting.message) && /勾选「需要币种映射」/.test(state.mrgWriting.message), '同上：提示去勾选「需要币种映射」', state.mrgWriting.message);
    equal(mergeDetail('mrgSameCurrency'), ['error', 'BILL_MERGE_CURRENCY_MISMATCH', [mergeLine('MRG-usd.xlsx', 2, 'USD', 'US')]], '收入的币种补成 USD、手续费写 US：没有配置之前同样不生成');
    equal(mergeDetail('mrgName'), ['error', 'BILL_MERGE_CURRENCY_MISMATCH', [mergeLine('MRG-name.xlsx', 2, 'MXN', PAYEE_NAME)]], '币种列读到户名：不生成，弹窗的明细照原文列出');
    check(!state.mrgName.message.includes(PAYEE_NAME), '币种列读到户名：摘要不含户名', state.mrgName.message);
    equal(state.mra.status, 'success', `合并明细账单，账号取银行账户信息表 ${state.mra.message || ''}`);
    equal(detailRows(exportOf('MRA', 'COMMON', '2026-12-02')), [['2026-12-02', ACCOUNTS.MRA, 'MXN', 95, 0]], '为空的币种用所选大账号的，与手续费相同时求净额');
    equal(mergeDetail('mraWriting'), ['error', 'BILL_MERGE_CURRENCY_MISMATCH', [mergeLine('MRA-us.xlsx', 3, 'MXN', 'US')]], '选定大账号后才补上的币种与手续费的写法不同：同样不生成');
    check(state.mrgWritingOn.status === 'error' && /第 3 行的币种有 MXN、USD/.test(state.mrgWritingOn.message) && !/勾选「需要币种映射」/.test(state.mrgWritingOn.message),
      '勾选并配置 US 后：MXN 与 USD 仍不生成，不再提示去勾选', state.mrgWritingOn);
    equal(state.mrgSameCurrencyOn.status, 'success', `勾选并配置 US 后：US 就是 USD，照常合并 ${state.mrgSameCurrencyOn.message || ''}`);
    equal(detailRows(exportOf('MRG', 'COMMON', '2026-12-03')), [['2026-12-03', ACCOUNTS.MRG_USD, 'USD', 95, 0]], '勾选并配置 US 后：明细为 USD 净额');

    // 选定大账号以后不重新读取的几条路：确认页手动选、按文件名识别；一次导入的两份都要核对
    equal([state.mrb.status, state.mrb.picked], ['success', true], `在确认页选美元账户：手续费写 USD 的照常合并 ${state.mrb.message || ''}`);
    equal(detailRows(exportOf('MRB', 'COMMON', '2026-12-02')), [95, 9, 18].map((amount) => ['2026-12-02', ACCOUNTS.MRB_USD, 'USD', amount, 0]), '在确认页选美元账户：明细');
    equal(balanceRows(exportOf('MRB', 'BALANCE', '2026-12-02')), [[ACCOUNTS.MRB_USD, 'USD', 1122]], '在确认页选美元账户：余额');
    equal([state.mrbOther.picked, ...mergeDetail('mrbOther')], [true, 'error', 'BILL_MERGE_CURRENCY_MISMATCH', [mergeLine('MRB-a.xlsx', 2, 'MXN', 'USD')]],
      '同样两份在确认页选比索账户：收入补成 MXN、手续费是 USD，整批不生成');
    equal([state.mrbWriting.picked, ...mergeDetail('mrbWriting')], [true, 'error', 'BILL_MERGE_CURRENCY_MISMATCH', [mergeLine('MRB-us.xlsx', 3, 'USD', 'US')]],
      '在确认页选美元账户、第二份手续费写 US：没有配置之前整批不生成');
    check(/勾选「需要币种映射」/.test(state.mrbWriting.message), '同上：提示去勾选「需要币种映射」', state.mrbWriting.message);
    equal([state.mrbNamed.picked, ...mergeDetail('mrbNamed')], [false, 'error', 'BILL_MERGE_CURRENCY_MISMATCH', [mergeLine(path.basename(files.mrbNamed), 2, 'MXN', 'US')]],
      '按文件名识别出比索账户、手续费写 US、净额为 0：同样不生成');
    equal([state.mrbOnOther.picked, state.mrbOnOther.preservesSession, ...mergeDetail('mrbOnOther')], [true, true, 'error', 'BILL_MERGE_CURRENCY_MISMATCH', [mergeLine('MRB-on.xlsx', 2, 'MXN', 'USD')]],
      '勾选并配置 US 后选比索账户：没有开始生成就拒绝，明细照样带回');
    equal([state.mrbOn.status, state.mrbOn.picked], ['success', true], `勾选并配置 US 后选美元账户：照常合并 ${state.mrbOn.message || ''}`);
    equal(detailRows(exportOf('MRB', 'COMMON', '2026-12-03')), [['2026-12-03', ACCOUNTS.MRB_USD, 'USD', 95, 0]], '勾选并配置 US 后选美元账户：明细');

    // ===== Billflow =====
    const mergedTask = readResult(tasks.merged);
    equal([mergedTask.status, fs.readdirSync(outbox(tasks.merged))], ['error', ['result.json']], 'Billflow 合并明细账单币种不同：判失败，没有产物');
    check(/第 2 行的币种有 USD、MXN/.test(mergedTask.message), 'Billflow 合并明细账单币种不同：写明行号与币种', mergedTask.message);
    const [mergedWriting, mergedName, mergedNamed] = [tasks.mergedWriting, tasks.mergedName, tasks.mergedNamed].map((folder) => {
      const taskResult = readResult(folder);
      equal([taskResult.status, fs.readdirSync(outbox(folder))], ['error', ['result.json']], `Billflow 合并明细账单 ${folder}：判失败，没有产物`);
      return taskResult.message;
    });
    check(/第 2 行的币种有 MXN、US/.test(mergedWriting), 'Billflow 收入的币种补成 MXN、手续费写 US：写明行号与币种', mergedWriting);
    check(/第 2 行的币种写法不同/.test(mergedName) && !mergedName.includes(PAYEE_NAME), 'Billflow 币种列读到户名：回执不含户名', mergedName);
    check(/第 2 行的币种有 MXN、US/.test(mergedNamed) && !mergedNamed.includes(ACCOUNTS.MRB_MXN), 'Billflow 按文件名识别出大账号的同样核对，回执不含完整账号', mergedNamed);
    const failed = readResult(tasks.unmapped);
    equal([failed.status, fs.readdirSync(outbox(tasks.unmapped))], ['error', ['result.json']], 'Billflow 含 CA：判失败，没有产物');
    // 对接文档写明：回执只说有几行，写法与行号在本机的报错文件里
    check(/有 1 行明细的币种写法没有在.*【映射设置】/.test(failed.message) && !/CA|第 \d+ 行/.test(failed.message) && !failed.message.includes(ACCOUNTS.CUR),
      'Billflow 含 CA：原因指向【映射设置】，写明有几行，不含完整账号', failed.message);
    const mapped = readResult(tasks.mapped);
    equal([mapped.status, mapped.files.map((file) => [file.billType, file.rows])], ['ok', [['TRANSACTION', 5], ['BALANCE', 2]]], `Billflow US / MX ${mapped.message || ''}`);
    equal(detailRows(outbox(tasks.mapped, mapped.files[0].name)), curExpected('2026-12-02'), 'Billflow：明细');
    equal(balanceRows(outbox(tasks.mapped, mapped.files[1].name)), [[ACCOUNTS.CUR, 'MXN', 1975], [ACCOUNTS.CUR, 'USD', 1101.5]], 'Billflow：余额');

    // ===== 模板包 =====
    equal(state.exportBundle.status, 'success', `导出模板包 ${state.exportBundle.message || ''}`);
    const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
    equal([bundle.bundleVersion, bundle.templates.map((item) => [item.name, item.dateFormat, item.currencyValueMappingConfig || null]).sort()], [20, [
      ['CUR-US', 'YMDHMS', CONFIG], ['ONL-US', 'YMDHMS', CONFIG]
    ]], '模板包 v20，带日期顺序与币种映射');
    check(state.importFuture.status === 'error' && /请升级应用后再导入/.test(state.importFuture.message), '高于支持版本：整包拒绝', state.importFuture);
    check(['success', 'warning'].includes(state.importBundle.status), '导入模板包', state.importBundle);
    const settingsOf = (templates) => {
      const template = templates.find((item) => item.id === ids.CUR);
      return [template.dateFormat, template.currencyValueMappingConfig ?? null];
    };
    equal(settingsOf(state.templates), ['YMDHMS', CONFIG], '覆盖导入后以包内的设置为准');
    check(['success', 'warning'].includes(state.importStripped.status), '导入去掉设置的模板包', state.importStripped);
    equal(settingsOf(state.strippedTemplates), ['auto', null], '包里没有设置：覆盖导入后清空，不留旧的币种映射');

    // ===== 没有生成的账单、日志 =====
    equal(state.exports.filter((file) => /-2026-12-0[78]\.xlsx$/.test(file) || /(ONL|SPL|ROW)-US.*-2026-12-03\.xlsx$/.test(file)), [], '被拒绝的账单没有生成');
    equal(['CUR', 'ONL', 'SPL', 'ROW', 'MRG', 'MRA', 'MRB'].flatMap((bank) => readBalanceSeedRecords(storageRoot, bank)).filter((record) => !['USD', 'MXN'].includes(record.currency)), [],
      '余额管理里没有以 US、MX、CA 记的余额');
    const logs = listFiles(path.join(storageRoot, 'logs')).map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    check(/模板币种映射已修改/.test(logs) && /US→USD、MX→MXN/.test(logs), '日志写出币种映射的变化');
    equal(Object.values(ACCOUNTS).filter((account) => logs.split('\n').some((entry) => /币种写法|映射设置/.test(entry) && entry.includes(account))), [], '币种写法的日志不含完整账号');
    check(!logs.includes(PAYEE_NAME) && /账单序号 2 的币种为（8 个字）/.test(logs), '币种列读到户名：活动日志只写字数');

    console.log(`==== ${passed}/${passed} PASS ====`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function child() {
  const { app, dialog } = require('electron');
  const packageInfo = require('../../package.json');
  app.setAppPath(root);
  app.name = packageInfo.productName || packageInfo.name;
  app.setVersion(packageInfo.version);
  const exchange = process.env.BILLFLOW_EXCHANGE_ROOT;
  const storageRoot = path.join(process.env.APP_DOCUMENTS_DIR, STORAGE_DIR_NAME);
  let openPaths = [];
  let savePath = '';
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: openPaths });
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: savePath });
  // 模板包覆盖确认：0 为取消、1 为确认覆盖
  dialog.showMessageBox = async () => ({ response: 1 });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitUntil = async (condition, label, timeoutMs = 60000) => {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
      await sleep(100);
    }
  };
  const timeout = setTimeout(() => { console.error('真实应用验证超时'); app.exit(1); }, 220000);
  let handled = false;
  app.on('browser-window-created', (_event, window) => {
    if (handled) return;
    handled = true;
    const web = window.webContents;
    const rendererErrors = [];
    web.on('console-message', (_consoleEvent, level, message) => { if (level >= 3) rendererErrors.push(message); });
    web.once('did-finish-load', async () => {
      const state = {};
      const call = (api, args) => web.executeJavaScript(`(async () => window.desktopApi.${api}(...${JSON.stringify(args)}))()`);
      const resolveRefs = (value) => {
        if (Array.isArray(value)) return value.map(resolveRefs);
        if (!value || typeof value !== 'object') return value;
        if (value.$ref) return value.$ref.split('.').reduce((current, key) => current && current[key], state);
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveRefs(item)]));
      };
      const resultFile = (folder) => path.join(exchange, 'outbox', folder, 'result.json');
      const handlers = {
        files: async ({ files }) => { openPaths = files; },
        savePath: async ({ filePath }) => { savePath = filePath; },
        call: async ({ id, api, args }) => { state[id] = await call(api, resolveRefs(args)); },
        // 同界面：重复账单提醒按提示继续；按文件名识别出大账号（autoAssign）时不进确认页，直接按识别结果完成；
        //   否则按 pick 在确认页选账户（picked 记下是否真的进了确认页）
        import: async ({ id, files, templateId, pick }) => {
          openPaths = files;
          let current = await call('files.importFile', [templateId]);
          if (current.status === 'duplicate-review') current = await call('files.importFile', [{ duplicateReviewContextId: current.contextId }]);
          if (current.status !== 'select-big-account') {
            state[id] = current;
            return;
          }
          const picked = Boolean(pick) && !current.autoAssign;
          state[id] = {
            ...await call('files.completeBigAccountSelection', [{
              contextId: current.contextId,
              ...(picked ? { assignments: current.rows.map(({ index }) => ({ index, ...pick })) } : { useRecognizedAssignments: true })
            }]),
            picked
          };
        },
        exports: async ({ id }) => {
          state[id] = listFiles(path.join(storageRoot, 'exports')).map((file) => path.relative(storageRoot, file));
        },
        rewriteBundle: async ({ from, to, future = false, strip = false }) => {
          const bundle = JSON.parse(fs.readFileSync(from, 'utf8'));
          const templates = strip
            ? bundle.templates.map(({ currencyValueMappingConfig: _config, ...template }) => ({ ...template, dateFormat: 'auto' }))
            : bundle.templates;
          fs.writeFileSync(to, JSON.stringify({ ...bundle, templates, bundleVersion: future ? 999 : bundle.bundleVersion }));
        },
        deliver: async ({ folder }) => {
          fs.writeFileSync(path.join(exchange, 'inbox', folder, 'READY'), '');
          await waitUntil(() => fs.existsSync(resultFile(folder)), `${folder} 写出 result.json`);
          await sleep(300);
        }
      };
      try {
        await web.executeJavaScript(`(async () => {
          const deadline = performance.now() + 60000;
          while (typeof getRendererStartupValue !== 'function' || getRendererStartupValue('renderer-init-complete') === undefined) {
            if (performance.now() >= deadline) throw new Error('等待 Renderer 初始化完成超过 60 秒');
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        })()`);
        for (const step of JSON.parse(process.env.STATEMENT_CURRENCY_VALUE_MAPPING_OPS)) await handlers[step.op](step);
        console.log(PREFIX + JSON.stringify({ ok: rendererErrors.length === 0, rendererErrors, state }));
      } catch (error) {
        console.log(PREFIX + JSON.stringify({ ok: false, failures: [String(error.stack || error)], rendererErrors, state }));
      } finally {
        clearTimeout(timeout);
        app.quit();
      }
    });
  });
  require('../../src/main');
}

if (process.env.STATEMENT_CURRENCY_VALUE_MAPPING_CHILD === '1') child();
else {
  try {
    parent();
  } catch (error) {
    console.error('FAILURES', error.stack || error);
    process.exitCode = 1;
  }
}
