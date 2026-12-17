// 网银账单打通账户管理 e2e 集成验证（v3.2.31，spec：changes/v3.2.31/feat/statement-account-table/spec.md）
//   在真实应用（Main + Preload + Renderer）里验证一份账单混有多个地区渠道账户的制作：文件名只带一个 ID，账单里只有币种。
//   夹具：模板 ZXC-US（MerchantId 取清结算系统银行账户信息表、与 EU / AU 共用），账户映射按 ID + 币种维护 USD / EUR / AUD / CAD；
//     账户表里 USD 账户属 ZXC-US、EUR 属 ZXC-EU、AUD 属 ZXC-AU，CAD 属未勾选的 ZXC-CA，GBP 没有维护。
//   界面：账户表没有导入 → 拦下；导入账户表后各地区各出明细与余额、另出合并文件；文件名识别不出时在确认页选一次 ID；
//     ID + 币种没有维护、账户属于没有勾选的地区 → 整批不生成、余额不变，并列出行号。
//   Billflow：默认明细 1 份、余额 1 份（所在地按账户），D 类只有余额；勾选「单批次多渠道分开导出明细/余额账单」后每个渠道各一份并带
//     channel；改勾选后重新投递相同内容重新生成；失败时不留下任何渠道的产物。
//
// 用法：node scripts/integration/statement-account-table.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..');
const PREFIX = 'STATEMENT_ACCOUNT_TABLE_RESULT=';
const STORAGE_DIR_NAME = '网银账单生成小助手';
const BANK_ID = '88001234';
const OTHER_ID = '88005678';
const ACCOUNTS = { US: '7001000000000001', EU: '7002000000000002', AU: '7003000000000003', CA: '7004000000000004', US2: '7001000000000005', Q_US: '8001000000000001', Q_HK: '8002000000000002',
  R_A: '9001000000000001', R_B: '9001000000000002', R_C: '9001000000000003', R_OWN: '9001000000000004', P_US: '6001000000000001', P_EU: '6002000000000002', P_GB: '6003000000000003' };
const HEADERS = ['Booking Date', 'Currency', 'Credit', 'Debit', 'Reference'];
const RTY_HEADERS = ['Txn Date', 'Txn Ccy', 'Paid In', 'Paid Out'];
const RTY_COLUMN_HEADERS = ['Txn Date', 'Txn Account', 'Txn Ccy', 'Paid In', 'Paid Out'];
const QWE_HEADERS = ['Value Date', 'Account No', 'Ccy', 'In', 'Out', 'Closing'];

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

  console.log('==== 网银账单打通账户管理 e2e 集成验证 ====');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-account-table-'));
  const userData = path.join(temp, 'userData');
  const documents = path.join(temp, 'documents');
  const exchange = path.join(temp, 'exchange');
  const sources = path.join(temp, 'sources');
  const storageRoot = path.join(documents, STORAGE_DIR_NAME);
  [userData, storageRoot, sources, path.join(exchange, 'inbox'), path.join(exchange, 'outbox')]
    .forEach((directory) => fs.mkdirSync(directory, { recursive: true }));

  const writeXlsx = (filePath, rows) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
    XLSX.writeFile(workbook, filePath);
    return filePath;
  };
  const statement = (name, rows) => writeXlsx(path.join(sources, name), [HEADERS, ...rows]);
  const poiHeaders = (location) => ['Day', 'Acct', 'Cur', 'Cr', 'Dr', `Memo ${location}`];
  const readSheet = (filePath) => {
    const workbook = XLSX.readFile(filePath, { raw: true });
    const [header, ...rows] = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, raw: true, defval: '' });
    return rows.map((row) => Object.fromEntries(header.map((name, index) => [name, row[index]])));
  };
  const detailRows = (filePath) => readSheet(filePath)
    .map((row) => [row.Channel, String(row.MerchantId), row.Currency, row['Credit Amount'] || 0, row['Debit Amount'] || 0]);
  const balanceRows = (filePath) => readSheet(filePath)
    .map((row) => [row['银行名称'], row['所在地'], String(row['银行账号']), row['币种'], row['期末余额']]);

  try {
    // ===== 主库 =====
    const database = new AppDatabase(path.join(userData, 'tool-data.sqlite'));
    database.init();
    const map = (templateField, mappedField) => ({ templateField, mappedField, mappedFields: [mappedField] });
    const templateId = database.upsertTemplate({ name: 'ZXC-US', sourceFileName: 'ZXC.xlsx', headers: HEADERS }).id;
    // 新模板的映射经界面同一接口保存（见 ops 的 saveMappings）：选「取清结算系统银行账户信息表」时不要求维护过大账号
    const zxcMappings = [
      map('BillDate', 'Booking Date'), map('MerchantId', '取清结算系统银行账户信息表'), map('Currency', 'Currency'),
      map('Credit Amount', 'Credit'), map('Debit Amount', 'Debit'), map('Balance', '通过发生额计算'),
      map('优先识读文件名/sheet名', '是'), map('币种取自账单内容', '是')
    ];
    database.saveAccountMappings(templateId, [
      { bankAccountId: BANK_ID, billCurrency: 'USD', clearingAccountId: ACCOUNTS.US },
      { bankAccountId: BANK_ID, billCurrency: 'EUR', clearingAccountId: ACCOUNTS.EU },
      { bankAccountId: BANK_ID, billCurrency: 'AUD', clearingAccountId: ACCOUNTS.AU },
      { bankAccountId: BANK_ID, billCurrency: 'CAD', clearingAccountId: ACCOUNTS.CA },
      { bankAccountId: OTHER_ID, billCurrency: 'USD', clearingAccountId: ACCOUNTS.US2 }
    ]);
    // 账号取自账单内容的共用模板：只命中这一个模板时同样按账户的地区分开。明细+余额账单模板、名称带第三段，归渠道
    const columnTemplateId = database.upsertTemplate({
      name: 'QWE-US-2', sourceFileName: 'QWE.xlsx', headers: QWE_HEADERS, templateType: 'detail-balance', balanceCheckField: 'Closing'
    }).id;
    database.saveMappings(columnTemplateId, [
      map('BillDate', 'Value Date'), map('MerchantId', 'Account No'), map('Currency', 'Ccy'),
      map('Credit Amount', 'In'), map('Debit Amount', 'Out'), map('Balance', '通过发生额计算')
    ], [], [], undefined, null, {
      channelAssignment: { mode: 'create', name: 'QWE-US-2' }, templateType: 'detail-balance', balanceCheckField: 'Closing', sharedLocations: ['HK']
    });
    database.saveAccountMappings({ channelId: database.getTemplate(columnTemplateId).channelId }, [
      { bankAccountId: ACCOUNTS.Q_US, clearingAccountId: ACCOUNTS.Q_US, noCurrency: true, currency: 'USD' }
    ]);
    // 同一渠道的两个子模板：一个取账户表（要在确认页选），一个账号取自账单列
    const rtyTemplateId = database.upsertTemplate({ name: 'RTY-US', sourceFileName: 'RTY.xlsx', headers: RTY_HEADERS }).id;
    const rtyMappings = (merchantId) => [
      map('BillDate', 'Txn Date'), map('MerchantId', merchantId), map('Currency', 'Txn Ccy'),
      map('Credit Amount', 'Paid In'), map('Debit Amount', 'Paid Out'), map('Balance', '通过发生额计算')
    ];
    database.saveMappings(rtyTemplateId, rtyMappings('__FIXED__:__MULTI_BIG_ACCOUNT__'), [], [], undefined, null, { channelAssignment: { mode: 'create' } });
    const rtyChannelId = database.getTemplate(rtyTemplateId).channelId;
    const rtyColumnTemplateId = database.upsertTemplate({ name: 'RTY-US-column', sourceFileName: 'RTY2.xlsx', headers: RTY_COLUMN_HEADERS }).id;
    database.saveMappings(rtyColumnTemplateId, rtyMappings('Txn Account'), [], [], undefined, null, { channelAssignment: { mode: 'join', channelId: rtyChannelId } });
    database.saveAccountMappings({ channelId: rtyChannelId }, [{ bankAccountId: 'R-PORTAL', clearingAccountId: ACCOUNTS.R_C }]);
    // 两个各自独立的模板，账号取自账单列（分渠道交付时一个有交易、一个只有收支为 0 的行）
    //   POI-GB 启用拆分账单：收支为 0 的拆分行不产出明细，文件只剩表头
    const poiTemplateIds = ['US', 'EU', 'GB'].map((location) => {
      const id = database.upsertTemplate({ name: `POI-${location}`, sourceFileName: 'POI.xlsx', headers: poiHeaders(location) }).id;
      database.saveMappings(id, [
        map('BillDate', 'Day'), map('MerchantId', 'Acct'), map('Currency', 'Cur'), map('Credit Amount', 'Cr'), map('Debit Amount', 'Dr'), map('Balance', '通过发生额计算'),
        ...(location === 'GB' ? [map('是否拆分/合并明细账单', '是')] : [])
      ], [], [], undefined, null, {});
      if (location === 'GB') {
        database.saveBillSplitRowCount(id, 1);
        database.saveBillSplitRow(id, { seqNo: 1, currencySourceField: 'Cur', creditSourceField: 'Cr', debitSourceField: 'Dr', amountSourceField: '', rowStatus: 'completed' });
      }
      return id;
    });
    database.replaceAutomationInstitutionBindings([
      { institutionCode: 'ZXC', ownerKind: 'template', ownerId: templateId },
      ...poiTemplateIds.map((ownerId) => ({ institutionCode: 'POI', ownerKind: 'template', ownerId }))
    ]);
    database.close();

    const accountHeaders = [...SOURCE_DEFINITIONS[SOURCE_TYPES.BANK_ACCOUNT].headers];
    const accountFile = writeXlsx(path.join(sources, '银行账户信息.xlsx'), [accountHeaders, ...[
      ['ZXC', 'US', ACCOUNTS.US, 'USD'], ['ZXC', 'EU', ACCOUNTS.EU, 'EUR'], ['ZXC', 'AU', ACCOUNTS.AU, 'AUD'], ['ZXC', 'CA', ACCOUNTS.CA, 'CAD'],
      ['ZXC', 'US', ACCOUNTS.US2, 'USD'], ['QWE', 'US', ACCOUNTS.Q_US, 'USD'], ['QWE', 'HK', ACCOUNTS.Q_HK, 'HKD'],
      ['RTY', 'US', ACCOUNTS.R_A, 'USD'], ['RTY', 'US', ACCOUNTS.R_B, 'USD'], ['RTY', 'US', ACCOUNTS.R_C, 'USD'], ['RTY', 'US', ACCOUNTS.R_OWN, 'USD', '自有']
    ].map(([bankName, location, account, currency, nature = '客资']) => accountHeaders.map((header) => ({
      '银行/通道简称': bankName, 开户地: location, 银行账号: account, 币种: currency, 账户性质: nature, 账户状态: '正常', 是否参与对账: '是'
    })[header] ?? ''))]);

    // ===== 余额：各账户补到 12-01 =====
    const seed = (templateName, merchantId, currency, endBalance, billDate = '2026-12-01') => upsertBalanceSeedRecord(storageRoot, {
      templateName, merchantId, currency, billDate, endBalance, generationMethod: '人工录入', overwrite: true
    });
    seed('ZXC-US', ACCOUNTS.US, 'USD', 100);
    seed('ZXC-EU', ACCOUNTS.EU, 'EUR', 200);
    seed('ZXC-AU', ACCOUNTS.AU, 'AUD', 300);
    seed('ZXC-US', ACCOUNTS.US2, 'USD', 500, '2026-12-03');
    seed('QWE-US-2', ACCOUNTS.Q_US, 'USD', 10);
    seed('QWE-HK', ACCOUNTS.Q_HK, 'HKD', 20);
    seed('POI-US', ACCOUNTS.P_US, 'USD', 30, '2026-12-07');
    seed('POI-EU', ACCOUNTS.P_EU, 'EUR', 40, '2026-12-07');
    seed('POI-GB', ACCOUNTS.P_GB, 'GBP', 50, '2026-12-07');
    seed('RTY-US', ACCOUNTS.R_A, 'USD', 10);
    seed('RTY-US', ACCOUNTS.R_C, 'USD', 10);

    // ===== 账单 =====
    const mixed = statement(`Statement-${BANK_ID}.xlsx`, [
      ['2026-12-02', 'USD', 10, '', 'u1'], ['2026-12-02', 'EUR', '', 20, 'e1'],
      ['2026-12-02', 'AUD', 30, '', 'a1'], ['2026-12-02', 'USD', '', 5, 'u2'], ['2026-12-02', 'GBP', 0, 0, '零金额行不核对']
    ]);
    const unknownName = statement('Portal-export.xlsx', [['2026-12-03', 'EUR', 1, '', 'e2'], ['2026-12-03', 'AUD', 2, '', 'a2'], ['2026-12-03', 'USD', 1, '', 'u3']]);
    const unmaintained = statement(`Unmaintained-${BANK_ID}.xlsx`, [['2026-12-04', 'USD', 1, '', 'u'], ['2026-12-04', 'GBP', 1, '', 'g']]);
    const outOfScope = statement(`OutOfScope-${BANK_ID}.xlsx`, [['2026-12-04', 'USD', 1, '', 'u'], ['2026-12-04', 'CAD', 1, '', 'c']]);

    const columnAccounts = writeXlsx(path.join(sources, 'QWE-daily.xlsx'), [QWE_HEADERS,
      ['2026-12-02', ACCOUNTS.Q_US, 'USD', 1, '', 11], ['2026-12-02', ACCOUNTS.Q_HK, 'HKD', '', 2, 18]]);
    const blankCurrency = writeXlsx(path.join(sources, 'QWE-blank.xlsx'), [QWE_HEADERS, ['2026-12-03', ACCOUNTS.Q_US, '', 1, '', 12]]);

    const rtyPlain = writeXlsx(path.join(sources, 'RTY-plain.xlsx'), [RTY_HEADERS, ['2026-12-02', 'USD', 7, '']]);
    const rtyColumn = writeXlsx(path.join(sources, 'RTY-column.xlsx'), [RTY_COLUMN_HEADERS, ['2026-12-02', 'R-PORTAL', 'USD', 9, '']]);

    const rtyColumnBlank = writeXlsx(path.join(sources, 'RTY-column-blank.xlsx'), [RTY_COLUMN_HEADERS, ['2026-12-03', 'R-PORTAL', 'USD', 9, ''], ['2026-12-03', '', 'USD', 8, '']]);

    // ===== Billflow 任务 =====
    const stageTask = (folder, { billType, date, institutionCode = 'ZXC', file = null, files: inputs = file ? [file] : [] }) => {
      const directory = path.join(exchange, 'inbox', folder);
      fs.mkdirSync(directory, { recursive: true });
      const files = inputs.map(([name, rows, headers = HEADERS]) => {
        const bytes = fs.readFileSync(writeXlsx(path.join(directory, name), [headers, ...rows]));
        return { name, billType: 'TRANSACTION', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), rows: rows.length };
      });
      fs.writeFileSync(path.join(directory, 'request.json'), JSON.stringify({
        version: 1, taskId: `task-${folder}`, folder, institutionCode, institutionName: institutionCode, billType,
        startDate: date, endDate: date, createdAt: '2026-12-05T07:15:00.000Z', files
      }));
      return folder;
    };
    const tasks = {
      noTable: stageTask('2026-12-02_ZXC_no-table', { billType: 'B', date: '2026-12-02', file: [`N-${BANK_ID}.xlsx`, [['2026-12-02', 'USD', 1, '', 'n']]] }),
      mergedB: stageTask('2026-12-04_ZXC_merged-b', { billType: 'B', date: '2026-12-04', file: [`A-${BANK_ID}.xlsx`, [
        ['2026-12-04', 'USD', 1, '', 'u'], ['2026-12-04', 'EUR', 2, '', 'e'], ['2026-12-04', 'AUD', 3, '', 'a']
      ]] }),
      mergedD: stageTask('2026-12-05_ZXC_merged-d', { billType: 'D', date: '2026-12-05' }),
      splitB: stageTask('2026-12-06_ZXC_split-b', { billType: 'B', date: '2026-12-06', file: [`B-${BANK_ID}.xlsx`, [
        ['2026-12-06', 'USD', 4, '', 'u'], ['2026-12-06', 'AUD', 6, '', 'a'], ['2026-12-06', 'AUD', 7, '', 'a']
      ]] }),
      splitD: stageTask('2026-12-07_ZXC_split-d', { billType: 'D', date: '2026-12-07' }),
      splitZero: stageTask('2026-12-08_POI_split-zero', { billType: 'B', date: '2026-12-08', institutionCode: 'POI', files: [
        ['POI-us.xlsx', [['2026-12-08', ACCOUNTS.P_US, 'USD', 4, '', 'u']], poiHeaders('US')],
        ['POI-eu.xlsx', [['2026-12-08', ACCOUNTS.P_EU, 'EUR', 0, 0, 'e']], poiHeaders('EU')],
        ['POI-gb.xlsx', [['2026-12-08', ACCOUNTS.P_GB, 'GBP', 0, 0, 'g']], poiHeaders('GB')]
      ] }),
      splitFail: stageTask('2026-12-08_ZXC_split-fail', { billType: 'B', date: '2026-12-08', file: [`C-${BANK_ID}.xlsx`, [
        ['2026-12-08', 'USD', 4, '', 'u'], ['2026-12-08', 'GBP', 6, '', 'g']
      ]] }),
      noTableD: stageTask('2026-12-02_ZXC_no-table-d', { billType: 'D', date: '2026-12-02' }),
      unshared: stageTask('2026-12-08_ZXC_unshared', { billType: 'D', date: '2026-12-08' })
    };
    const ready = (folder) => ({ op: 'deliver', folder });

    const ops = [
      { op: 'call', id: 'saveMappings', api: 'templates.saveMappings', args: [{
        templateId, mappings: zxcMappings, bigAccounts: [], fixedAssignments: [], dateFormat: 'auto', sharedLocations: ['EU', 'AU']
      }] },
      // 账户表没有导入：拦下
      { op: 'import', id: 'withoutTable', file: mixed, templateId: '__FILENAME_MAPPING__' },
      { op: 'call', id: 'templates', api: 'templates.list', args: [] },
      { op: 'call', id: 'enableFirst', api: 'automation.setEnabled', args: [true] },
      ready(tasks.noTable), ready(tasks.noTableD),
      { op: 'tree', id: 'afterNoTable' },
      { op: 'call', id: 'disableFirst', api: 'automation.setEnabled', args: [false] },
      // 导入账户表
      { op: 'files', files: [accountFile] },
      { op: 'call', id: 'pick', api: 'bankAccounts.pickImportFile', args: [] },
      { op: 'call', id: 'prepare', api: 'bankAccounts.prepareImport', args: [{ filePath: accountFile }] },
      { op: 'call', id: 'commit', api: 'bankAccounts.commitImport', args: [{ importToken: { $ref: 'prepare.importToken' } }] },
      // 没有维护的币种、没有勾选的地区：整批不生成
      { op: 'import', id: 'unmaintained', file: unmaintained, templateId: '__FILENAME_MAPPING__' },
      { op: 'import', id: 'outOfScope', file: outOfScope, templateId: templateId },
      { op: 'tree', id: 'afterBlocked' },
      // 一份账单三个地区
      { op: 'import', id: 'mixed', file: mixed, templateId: '__FILENAME_MAPPING__' },
      { op: 'tree', id: 'afterMixed' },
      // 文件名识别不出：确认页选一次网银账单账户号
      { op: 'import', id: 'unknown', file: unknownName, templateId: templateId },
      { op: 'call', id: 'unknownDone', api: 'files.completeBigAccountSelection', args: [{
        contextId: { $ref: 'unknown.contextId' }, assignments: [{ rowIndex: 0, merchantId: BANK_ID, currency: '' }]
      }] },
      { op: 'tree', id: 'afterUnknown' },
      // 账号取自账单内容的共用模板
      { op: 'import', id: 'column', file: columnAccounts, templateId: columnTemplateId },
      { op: 'tree', id: 'afterColumn' },
      { op: 'import', id: 'blankCurrency', file: blankCurrency, templateId: columnTemplateId },
      // 要选大账号的文件与账号取自账单列的文件同批导入：只有前者进确认页；后者单独导入时不进确认页
      { op: 'import', id: 'mixedSources', files: [rtyColumn, rtyPlain], templateId: '__FILENAME_MAPPING__' },
      { op: 'call', id: 'mixedSourcesDone', api: 'files.completeBigAccountSelection', args: [{
        contextId: { $ref: 'mixedSources.contextId' }, assignments: [{ rowIndex: 0, merchantId: ACCOUNTS.R_A, currency: 'USD' }]
      }] },
      { op: 'tree', id: 'afterMixedSources' },
      { op: 'import', id: 'columnOnly', file: rtyColumn, templateId: '__FILENAME_MAPPING__' },
      // 账号取自账单列的文件有交易没有账号：不进确认页，没有地方再补，拦下
      { op: 'import', id: 'columnBlank', files: [rtyColumnBlank, rtyPlain], templateId: '__FILENAME_MAPPING__' },
      { op: 'call', id: 'qweMappings', api: 'templates.getMappings', args: [columnTemplateId] },
      { op: 'call', id: 'zxcMappings', api: 'templates.getMappings', args: [templateId] },
      { op: 'call', id: 'rtyMappings', api: 'templates.getMappings', args: [rtyTemplateId] },
      // Billflow：默认合并交付
      { op: 'call', id: 'enable', api: 'automation.setEnabled', args: [true] },
      ready(tasks.mergedB), ready(tasks.mergedD),
      // 分渠道交付
      { op: 'call', id: 'split', api: 'automation.setSplitByChannel', args: [true] },
      { op: 'call', id: 'splitSettings', api: 'automation.getSettings', args: [] },
      ready(tasks.splitB), ready(tasks.splitD), ready(tasks.splitZero), ready(tasks.splitFail),
      { op: 'copy', from: path.join(exchange, 'outbox', tasks.mergedD), to: path.join(temp, 'merged-d-first') },
      // 改了勾选后重新投递相同内容：重新生成
      { op: 'redeliver', folder: tasks.mergedD },
      // 取消勾选 AU，AU 的账户与历史余额都还在
      { op: 'call', id: 'unshare', api: 'templates.saveMappings', args: [{
        templateId, mappings: zxcMappings, bigAccounts: [], fixedAssignments: [], dateFormat: 'auto', sharedLocations: ['EU']
      }] },
      ready(tasks.unshared)
    ];

    const child = spawnSync(require('electron'), [__filename], {
      cwd: root, encoding: 'utf8', timeout: 240000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env, STATEMENT_ACCOUNT_TABLE_CHILD: '1', STATEMENT_ACCOUNT_TABLE_OPS: JSON.stringify(ops),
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
    const outbox = (folder, name = '') => path.join(exchange, 'outbox', folder, name);
    const readResult = (directory) => JSON.parse(fs.readFileSync(path.join(directory, 'result.json'), 'utf8'));

    // ===== 拦下的情况 =====
    equal(state.saveMappings.status, 'success', `新模板选「取清结算系统银行账户信息表」可以保存 ${state.saveMappings.message || ''}`);
    equal([state.withoutTable.status, state.withoutTable.errorCode], ['error', 'STATEMENT_ACCOUNT_TABLE_UNAVAILABLE'], '账户表没有导入：拦下');
    check(/账户管理.*【导入银行账户信息】/.test(JSON.stringify(state.withoutTable)), '提示去「设置 → 账户管理」导入', state.withoutTable);
    const noTable = readResult(outbox(tasks.noTable));
    equal([noTable.status, /账户管理/.test(noTable.message)], ['error', true], `Billflow 同样判失败：${noTable.message}`);
    equal(state.templates.filter((item) => item.name === 'ZXC-US').map((item) => item.displayName), ['ZXC-US/EU/AU'], '模板列表带共用地区的显示名（模板管理、银行对照、账户映射共用），库里的名称仍是 ZXC-US');
    equal(state.commit.status, 'success', '导入银行账户信息');
    equal([state.unmaintained.status, state.unmaintained.errorCode], ['error', 'ROW_CURRENCY_NOT_MAINTAINED'], '没有维护的 ID + 币种：整批不生成');
    check(new RegExp(`网银账单账户号「${BANK_ID}」的币种「GBP」没有在账户映射里维护：第 3 行`).test(JSON.stringify(state.unmaintained.detailLines)),
      '列出文件、ID、币种与行号', state.unmaintained);
    equal([state.outOfScope.status, state.outOfScope.errorCode], ['error', 'ROW_CURRENCY_NOT_MAINTAINED'], '账户属于没有勾选的地区：整批不生成');
    check(/属于 ZXC-CA，不属于本模板或已勾选的共用地区/.test(JSON.stringify(state.outOfScope.detailLines)), '说明属于哪个渠道', state.outOfScope);
    equal(state.afterBlocked.exports, [], '拦下时没有写出任何文件');
    equal(state.afterBlocked.seeds.length, 4, '拦下时余额管理不变');

    // ===== 界面：一份账单三个地区 =====
    equal(state.mixed.status, 'warning', `一份账单三个地区：导入成功（零金额行只提示） ${state.mixed.message || ''}`);
    // 只有一个账号的明细、余额沿用现有命名：输出名称后带账号；这里只看渠道与日期
    const exportName = (file) => path.basename(file).replace(/^(ZXC-[A-Z]{2})-\d+-/, '$1-');
    const exportNames = state.afterMixed.exports.map(exportName).sort();
    const exportOf = (name) => state.afterMixed.exports.find((file) => exportName(file) === name);
    equal(exportNames, [
      '3-BALANCE-2026-12-02.xlsx', '3-COMMON-2026-12-02.xlsx',
      'ZXC-AU-BALANCE-2026-12-02.xlsx', 'ZXC-AU-COMMON-2026-12-02.xlsx',
      'ZXC-EU-BALANCE-2026-12-02.xlsx', 'ZXC-EU-COMMON-2026-12-02.xlsx',
      'ZXC-US-BALANCE-2026-12-02.xlsx', 'ZXC-US-COMMON-2026-12-02.xlsx'
    ].sort(), '每个地区各出明细、余额，另出合并文件');
    const snapshotOf = (name) => path.join(storageRoot, exportOf(name));
    equal(detailRows(snapshotOf('ZXC-US-COMMON-2026-12-02.xlsx')), [['ZXC', ACCOUNTS.US, 'USD', 10, 0], ['ZXC', ACCOUNTS.US, 'USD', 0, 5]], 'US 明细');
    equal(detailRows(snapshotOf('ZXC-EU-COMMON-2026-12-02.xlsx')), [['ZXC', ACCOUNTS.EU, 'EUR', 0, 20]], 'EU 明细：Channel 为 ZXC，MerchantId 为清结算账号');
    equal(detailRows(snapshotOf('3-COMMON-2026-12-02.xlsx')).length, 4, '合并明细行数守恒（零金额行不写）');
    equal(balanceRows(snapshotOf('3-BALANCE-2026-12-02.xlsx')).sort(), [
      ['ZXC', 'US', ACCOUNTS.US, 'USD', 105], ['ZXC', 'EU', ACCOUNTS.EU, 'EUR', 180], ['ZXC', 'AU', ACCOUNTS.AU, 'AUD', 330]
    ].sort(), '合并余额账单：所在地按账户');
    const seedWriter = (seeds, merchantId, billDate) => (seeds.find((item) => item[0] === merchantId && item[1] === billDate) || [])[3];
    equal([ACCOUNTS.US, ACCOUNTS.EU, ACCOUNTS.AU].map((account) => seedWriter(state.afterMixed.seeds, account, '2026-12-02')),
      ['ZXC-US', 'ZXC-EU', 'ZXC-AU'], '余额管理按账户的地区归属');

    // ===== 文件名识别不出 =====
    equal(state.unknown.status, 'select-big-account', '文件名识别不出：进入确认页');
    equal(state.unknownDone.status, 'success', `选定网银账单账户号后按币种分到各账号 ${state.unknownDone.message || ''}`);
    check(['3-COMMON-2026-12-03.xlsx', 'ZXC-US-COMMON-2026-12-03.xlsx', 'ZXC-EU-COMMON-2026-12-03.xlsx', 'ZXC-AU-COMMON-2026-12-03.xlsx'].every((name) => (
      state.afterUnknown.exports.some((file) => exportName(file) === name)
    )), '选一次 ID，三个地区各出一份', state.afterUnknown.exports.map((file) => path.basename(file)));

    equal(state.column.status, 'success', `账号取自账单内容的共用模板 ${state.column.message || ''}`);
    check(['2-COMMON-2026-12-02.xlsx', '2-BALANCE-2026-12-02.xlsx'].every((name) => state.afterColumn.exports.some((file) => path.basename(file) === name))
      && ['QWE-US-2', 'QWE-HK'].every((name) => state.afterColumn.exports.some((file) => path.basename(file).startsWith(`${name}-`))),
    '只命中一个共用模板时同样按账户的地区分开', state.afterColumn.exports.map((file) => path.basename(file)));

    equal((state.column.message.match(/1 个账户、1 天发生额与余额一致/g) || []).length, 2, '明细+余额账单模板：各地区只核对自己的账户，不误报');
    equal([state.blankCurrency.status, state.blankCurrency.errorCode], ['error', 'ROW_CURRENCY_NOT_MAINTAINED'], '共用地区的模板：币种为空的交易行不用「缺币种时填」补，整批不生成');

    // ===== 同批里账号取自账单列的文件 =====
    equal([state.mixedSources.status, state.mixedSources.rows.map((row) => row.fileName)], ['select-big-account', ['RTY-plain.xlsx']],
      '只有需要选大账号的文件进确认页');
    equal(state.mixedSourcesDone.status, 'success', `选定大账号后生成 ${state.mixedSourcesDone.message || ''}`);
    equal(detailRows(path.join(storageRoot, state.afterMixedSources.exports.find((file) => /^RTY-US.*COMMON/.test(path.basename(file))))).sort(), [
      ['RTY', ACCOUNTS.R_A, 'USD', 7, 0], ['RTY', ACCOUNTS.R_C, 'USD', 9, 0]
    ], '账号取自账单列的文件保留账单（经账户映射）的账号，不被所选账号覆盖');
    check(state.columnOnly.status !== 'select-big-account', '全部文件的账号都取自账单列：不进确认页', state.columnOnly);

    equal([state.columnBlank.status, state.columnBlank.errorCode], ['error', 'ROW_CURRENCY_NOT_MAINTAINED'], '账号取自账单列的文件有交易没有账号：整批不生成');
    check(/RTY-column-blank\.xlsx」账单里没有账户号.*第 3 行/.test(JSON.stringify(state.columnBlank.detailLines)), '列出文件与行号', state.columnBlank);

    // ===== 余额附加值的账号候选 =====
    equal(state.qweMappings.balanceAccounts.map((item) => item.merchantId).sort(), [ACCOUNTS.Q_US, ACCOUNTS.Q_HK].sort(),
      '账号取自账单列的共用模板：余额附加值按账户表列出各地区的账号');
    equal([state.zxcMappings.bigAccounts.some((item) => item.merchantId === BANK_ID), state.zxcMappings.balanceAccounts.map((item) => item.merchantId).sort()],
      [true, [ACCOUNTS.US, ACCOUNTS.US2, ACCOUNTS.EU, ACCOUNTS.AU].sort()], '余额附加值只列清结算账号，不含网银账单账户号');
    check(state.rtyMappings.balanceAccounts.some((item) => item.merchantId === ACCOUNTS.R_OWN)
      && !state.rtyMappings.bigAccounts.some((item) => item.merchantId === ACCOUNTS.R_OWN), '余额附加值含自有账户，大账号候选不含', state.rtyMappings);

    // ===== Billflow =====
    const mergedB = readResult(outbox(tasks.mergedB));
    equal([mergedB.status, mergedB.files], ['ok', [
      { name: '3-COMMON-2026-12-04.xlsx', billType: 'TRANSACTION', rows: 3 },
      { name: '3-BALANCE-2026-12-04.xlsx', billType: 'BALANCE', rows: 4 }
    ]], `默认合并交付：明细 1 份、余额 1 份 ${mergedB.message || ''}`);
    // 12-02、12-03、12-04 的收支逐日累计
    const expectedB = [['AU', ACCOUNTS.AU, 'AUD', 335], ['EU', ACCOUNTS.EU, 'EUR', 183], ['US', ACCOUNTS.US, 'USD', 107], ['US', ACCOUNTS.US2, 'USD', 500]];
    equal(balanceRows(outbox(tasks.mergedB, '3-BALANCE-2026-12-04.xlsx')), expectedB.map((row) => ['ZXC', ...row]), '余额账单所在地按账户，无交易账号结转');
    const mergedD = readResult(path.join(temp, 'merged-d-first'));
    equal(mergedD.files, [{ name: '3-BALANCE-2026-12-05.xlsx', billType: 'BALANCE', rows: 4 }], 'D 类：只有余额 1 份');

    equal(state.splitSettings, { status: 'success', enabled: true, splitByChannel: true }, '勾选已保存');
    const splitB = readResult(outbox(tasks.splitB));
    equal([splitB.status, splitB.files], ['ok', [
      { name: 'ZXC-US-0001-COMMON-2026-12-06.xlsx', billType: 'TRANSACTION', rows: 1, channel: 'ZXC-US' },
      { name: 'ZXC-AU-0003-COMMON-2026-12-06.xlsx', billType: 'TRANSACTION', rows: 2, channel: 'ZXC-AU' },
      { name: 'ZXC-AU-BALANCE-2026-12-06.xlsx', billType: 'BALANCE', rows: 1, channel: 'ZXC-AU' },
      { name: 'ZXC-EU-BALANCE-2026-12-06.xlsx', billType: 'BALANCE', rows: 1, channel: 'ZXC-EU' },
      { name: 'ZXC-US-BALANCE-2026-12-06.xlsx', billType: 'BALANCE', rows: 2, channel: 'ZXC-US' }
    ]], `分渠道交付：有交易的渠道各一份明细，各渠道各一份余额 ${splitB.message || ''}`);
    equal(fs.readdirSync(outbox(tasks.splitB)).sort(), [...splitB.files.map((file) => file.name), 'DONE', 'result.json'].sort(), 'outbox 与回执一致');
    equal(detailRows(outbox(tasks.splitB, 'ZXC-AU-0003-COMMON-2026-12-06.xlsx')).map((row) => row[1]), [ACCOUNTS.AU, ACCOUNTS.AU], '每份明细只含本渠道账户');
    equal(balanceRows(outbox(tasks.splitB, 'ZXC-EU-BALANCE-2026-12-06.xlsx')), [['ZXC', 'EU', ACCOUNTS.EU, 'EUR', 183]], '没有交易的渠道只有余额（结转）');
    equal(readResult(outbox(tasks.splitD)).files.map((file) => [file.billType, file.channel]),
      [['BALANCE', 'ZXC-AU'], ['BALANCE', 'ZXC-EU'], ['BALANCE', 'ZXC-US']], 'D 类分渠道：每个渠道一份余额');
    const failed = readResult(outbox(tasks.splitFail));
    equal([failed.status, fs.readdirSync(outbox(tasks.splitFail))], ['error', ['result.json']], '任一渠道有问题：整个任务失败，没有产物');
    check(!failed.message.includes(BANK_ID), '失败原因不含完整账号', failed.message);
    const seeds = readBalanceSeedRecords(storageRoot, 'ZXC');
    check(!seeds.some((record) => record.billDate === '2026-12-08'), '失败的任务没有留下余额');
    const splitZero = readResult(outbox(tasks.splitZero));
    equal([splitZero.status, splitZero.files && splitZero.files.map((file) => [file.billType, file.channel, file.rows])], ['ok', [
      ['TRANSACTION', 'POI-US', 1], ['BALANCE', 'POI-US', 1], ['BALANCE', 'POI-EU', 1], ['BALANCE', 'POI-GB', 1]
    ]], `某个渠道只有收支为 0 的行（含拆分账单）：只交付它的余额，其他渠道照常 ${splitZero.message || ''}`);
    equal(state.unshare.status, 'success', `取消勾选 AU ${state.unshare.message || ''}`);
    const unshared = readResult(outbox(tasks.unshared));
    check(unshared.status === 'error' && /没有勾选的地区/.test(unshared.message), '取消勾选后，该地区的历史余额不改记到模板自己的地区：任务失败', unshared);
    const noTableD = readResult(outbox(tasks.noTableD));
    check(noTableD.status === 'error' && /账户管理/.test(noTableD.message), '账户表没有导入：没有明细的任务同样失败', noTableD);
    check(!state.afterNoTable.seeds.some(([, billDate]) => billDate === '2026-12-02'), '账户表没有导入：没有补入结转余额', state.afterNoTable.seeds);
    equal(readResult(outbox(tasks.mergedD)).files.map((file) => file.name),
      ['ZXC-AU-BALANCE-2026-12-05.xlsx', 'ZXC-EU-BALANCE-2026-12-05.xlsx', 'ZXC-US-BALANCE-2026-12-05.xlsx'],
      '改了勾选后重新投递相同内容：按新的交付方式重新生成');
    check(!fs.existsSync(outbox(tasks.mergedD, '3-BALANCE-2026-12-05.xlsx')), '旧的合并产物已清掉');
    const logs = [...listFiles(path.join(storageRoot, 'logs')), ...listFiles(path.join(storageRoot, 'automation')).filter((file) => file.endsWith('.txt'))]
      .map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    equal(Object.values(ACCOUNTS).filter((account) => logs.includes(account)), [], '日志没有完整账号');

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
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: openPaths });
  dialog.showMessageBox = async () => ({ response: 0 });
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
      const resolveRefs = (value) => {
        if (Array.isArray(value)) return value.map(resolveRefs);
        if (!value || typeof value !== 'object') return value;
        if (value.$ref) return value.$ref.split('.').reduce((current, key) => current && current[key], state);
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveRefs(item)]));
      };
      const resultFile = (folder) => path.join(exchange, 'outbox', folder, 'result.json');
      const handlers = {
        files: async ({ files }) => { openPaths = files; },
        call: async ({ id, api, args }) => {
          state[id] = await web.executeJavaScript(`(async () => window.desktopApi.${api}(...${JSON.stringify(resolveRefs(args))}))()`);
        },
        // 同界面：按文件名识别出大账号（autoAssign）时不进确认页，直接按识别结果完成
        import: async ({ id, file, files = [file], templateId }) => {
          openPaths = files;
          const call = (api, args) => web.executeJavaScript(`(async () => window.desktopApi.${api}(...${JSON.stringify(args)}))()`);
          const first = await call('files.importFile', [templateId]);
          state[id] = first.status === 'select-big-account' && first.autoAssign
            ? { ...await call('files.completeBigAccountSelection', [{ contextId: first.contextId, useRecognizedAssignments: true }]), recognized: true }
            : first;
        },
        tree: async ({ id }) => {
          const seedFile = path.join(storageRoot, 'balance-seeds', 'ZXC.json');
          state[id] = {
            exports: listFiles(path.join(storageRoot, 'exports')).map((file) => path.relative(storageRoot, file)),
            seeds: JSON.parse(fs.readFileSync(seedFile, 'utf8')).map((record) => [record.merchantId, record.billDate, record.endBalance, record.templateName])
          };
        },
        deliver: async ({ folder }) => {
          fs.writeFileSync(path.join(exchange, 'inbox', folder, 'READY'), '');
          await waitUntil(() => fs.existsSync(resultFile(folder)), `${folder} 写出 result.json`);
          await sleep(300);
        },
        redeliver: async ({ folder }) => {
          const before = fs.statSync(resultFile(folder)).mtimeMs;
          const later = new Date(Date.now() + 60000);
          fs.utimesSync(path.join(exchange, 'inbox', folder, 'READY'), later, later);
          await waitUntil(() => fs.existsSync(resultFile(folder)) && fs.statSync(resultFile(folder)).mtimeMs !== before, `${folder} 重新投递`);
          await sleep(300);
        },
        copy: async ({ from, to }) => { fs.cpSync(from, to, { recursive: true }); }
      };
      try {
        await web.executeJavaScript(`(async () => {
          const deadline = performance.now() + 60000;
          while (typeof getRendererStartupValue !== 'function' || getRendererStartupValue('renderer-init-complete') === undefined) {
            if (performance.now() >= deadline) throw new Error('等待 Renderer 初始化完成超过 60 秒');
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        })()`);
        for (const step of JSON.parse(process.env.STATEMENT_ACCOUNT_TABLE_OPS)) await handlers[step.op](step);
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

if (process.env.STATEMENT_ACCOUNT_TABLE_CHILD === '1') child();
else {
  try {
    parent();
  } catch (error) {
    console.error('FAILURES', error.stack || error);
    process.exitCode = 1;
  }
}
