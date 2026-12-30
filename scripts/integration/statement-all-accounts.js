// 网银账单「需要生成自有及其他账户账单」与声明范围偏小的账单 e2e 集成验证（v3.2.37，
//   spec：changes/v3.2.37/feat/statement-range-all-accounts/spec.md）
//   在真实应用（Main + Preload + Renderer）里验证：
//     - 没有勾选：自有、不参与对账的账户仍不能用，提示可以勾选；同渠道没有勾选的子模板不受勾选的子模板影响；
//     - 勾选后：账单表头上方写着账号的直接生成；没有写账号、或写着两个候选账号的进大账号确认页（抬头很长、另一个账号写在第 1 行的，
//       账号是数值、靠数字格式补零、候选里带零与不带零的都有的也一样）；
//     - 账号取自账单列、勾选共用地区的模板：自有账户按账户表的地区分开；
//     - Billflow：账单写着账号、或由文件名确定账号与币种的成功，不能唯一确定的失败且没有产物；没有交易的任务照样结转自有账户；
//     - 另勾选「只识读文件名」时，界面与 Billflow 都以文件名为准：账单里写着别的账号也不按内容采用；
//     - 模板包带着勾选导出；
//     - 银行内部户不用勾选就能制作（v3.2.38，spec：changes/v3.2.38/feat/statement-date-account-currency/spec.md）：账单写着它的账号
//       直接生成，没有写账号的进确认页，Billflow 相应成功、失败；不参与对账的仍要勾选；
//     - 工作表声明 A1:E3、实际 123 笔的账单全部生成（B161）。
//
// 用法：node scripts/integration/statement-all-accounts.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..');
const PREFIX = 'STATEMENT_ALL_ACCOUNTS_RESULT=';
const STORAGE_DIR_NAME = '网银账单生成小助手';
const FIELD = '需要生成自有及其他账户账单';
const MULTI = '__FIXED__:__MULTI_BIG_ACCOUNT__';
// Z：ZXC-US（勾选）；Q：QAZ-US（不勾选）；R：渠道 RTY-US（一个子模板勾选）；W：QWE-US 与 HK 共用（账号取自账单列）；S：WSX-US（勾选，按文件名识别）；
//   E：EDC-US（勾选，另勾选「只识读文件名」）；T：渠道 TGB-US（只有自有账户，一个子模板勾选）；Y：YHN-US（勾选，两个账号只差前导零）；
//   U：UJM-US（不勾选，一个客资、一个银行内部户，另一个内部户不参与对账）；I：IKO-US（不勾选，只有一个银行内部户）
const A = {
  Z_CLIENT: '7001000000000001', Z_OWN: '7001000000000002', Z_IDLE: '7001000000000003', Z_CLOSED: '7001000000000004',
  Q_CLIENT: '7101000000000001', Q_OWN: '7101000000000002', R_CLIENT: '7201000000000001', R_OWN: '7201000000000002',
  W_US: '7301000000000001', W_HK: '7302000000000002', S_CLIENT: '7401000000000001', S_OWN: '7401000000000002',
  E_CLIENT: '7501000000000001', E_OWN: '7501000000000002', T_OWN: '7601000000000001', Y_CLIENT: '9900123456789000', Y_OWN: '09900123456789000',
  U_CLIENT: '7801000000000001', U_INTERNAL: '7801000000000002', U_IDLE: '7801000000000003', I_INTERNAL: '7901000000000001'
};
const HEADERS = {
  ZXC: ['Booking Date', 'Currency', 'Credit', 'Debit', 'Reference'],
  QAZ: ['Posting Day', 'Ccy Code', 'Money In', 'Money Out', 'Narrative'],
  RTY_PLAIN: ['Txn Date', 'Txn Ccy', 'Paid In', 'Paid Out'],
  RTY_OPEN: ['Value Day', 'Value Ccy', 'Value In', 'Value Out'],
  QWE: ['Day', 'Account No', 'Ccy', 'In', 'Out'],
  WSX: ['Entry Date', 'Entry Ccy', 'Entry In', 'Entry Out'],
  EDC: ['Log Date', 'Log Ccy', 'Log In', 'Log Out'],
  TGB_PLAIN: ['Plain Date', 'Plain Ccy', 'Plain In', 'Plain Out'],
  TGB_OPEN: ['Open Date', 'Open Ccy', 'Open In', 'Open Out'],
  YHN: ['Long Date', 'Long Ccy', 'Long In', 'Long Out'],
  UJM: ['Ledger Date', 'Ledger Ccy', 'Ledger In', 'Ledger Out'],
  IKO: ['Vault Date', 'Vault Ccy', 'Vault In', 'Vault Out']
};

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
  const { upsertBalanceSeedRecord } = require('../../src/backend/balance-seed-store');
  const { SOURCE_DEFINITIONS, SOURCE_TYPES } = require('../../src/main-process/template-resources/position-structures');

  console.log('==== 网银账单 · 需要生成自有及其他账户账单 e2e 集成验证 ====');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-all-accounts-'));
  const [userData, documents, exchange, sources] = ['userData', 'documents', 'exchange', 'sources'].map((name) => path.join(temp, name));
  const storageRoot = path.join(documents, STORAGE_DIR_NAME);
  [userData, storageRoot, sources, path.join(exchange, 'inbox'), path.join(exchange, 'outbox')]
    .forEach((directory) => fs.mkdirSync(directory, { recursive: true }));

  // dimension：把工作表声明的范围改小，内容不动
  const writeXlsx = (filePath, rows, { dimension = '' } = {}) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
    let bytes = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    if (dimension) {
      const cfb = XLSX.CFB.read(bytes, { type: 'buffer' });
      const entry = cfb.FileIndex[cfb.FullPaths.findIndex((name) => name.endsWith('xl/worksheets/sheet1.xml'))];
      const xml = Buffer.from(entry.content).toString('utf8');
      assert.match(xml, /<dimension ref="[^"]+"\/>/);
      entry.content = Buffer.from(xml.replace(/<dimension ref="[^"]+"\/>/, `<dimension ref="${dimension}"/>`), 'utf8');
      entry.size = entry.content.length;
      bytes = XLSX.CFB.write(cfb, { type: 'buffer', fileType: 'zip' });
    }
    fs.writeFileSync(filePath, bytes);
    return filePath;
  };
  // account：写在表头上方的账号
  const bill = (name, headers, rows, account = '', options = {}) => writeXlsx(
    path.join(sources, name), [...(account ? [['Account No.', ...[].concat(account)]] : []), headers, ...rows], options
  );
  const detailRows = (filePath) => {
    const workbook = XLSX.readFile(filePath, { raw: true });
    const [header, ...rows] = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, raw: true, defval: '' });
    return rows.map((row) => Object.fromEntries(header.map((name, index) => [name, row[index]])))
      .map((row) => [String(row.MerchantId), row.Currency, row['Credit Amount'] || 0, row['Debit Amount'] || 0]);
  };

  try {
    // ===== 主库 =====
    const database = new AppDatabase(path.join(userData, 'tool-data.sqlite'));
    database.init();
    const map = (templateField, mappedField) => ({ templateField, mappedField, mappedFields: [mappedField] });
    const mappingsOf = ([date, currency, credit, debit], merchantId, extra = []) => [
      map('BillDate', date), map('MerchantId', merchantId), map('Currency', currency),
      map('Credit Amount', credit), map('Debit Amount', debit), map('Balance', '通过发生额计算'), ...extra
    ];
    const addTemplate = (name, headers, mappings, options = {}) => {
      const id = database.upsertTemplate({ name, sourceFileName: `${name}.xlsx`, headers }).id;
      database.saveMappings(id, mappings, [], [], undefined, null, options);
      return id;
    };
    const zxcId = addTemplate('ZXC-US', HEADERS.ZXC, mappingsOf(HEADERS.ZXC, MULTI));
    const qazId = addTemplate('QAZ-US', HEADERS.QAZ, mappingsOf(HEADERS.QAZ, MULTI));
    const rtyPlainId = addTemplate('RTY-US', HEADERS.RTY_PLAIN, mappingsOf(HEADERS.RTY_PLAIN, MULTI), { channelAssignment: { mode: 'create' } });
    addTemplate('RTY-US-open', HEADERS.RTY_OPEN, mappingsOf(HEADERS.RTY_OPEN, MULTI, [map(FIELD, '是')]), {
      channelAssignment: { mode: 'join', channelId: database.getTemplate(rtyPlainId).channelId }
    });
    const tgbPlainId = addTemplate('TGB-US', HEADERS.TGB_PLAIN, mappingsOf(HEADERS.TGB_PLAIN, MULTI), { channelAssignment: { mode: 'create' } });
    const tgbChannelId = database.getTemplate(tgbPlainId).channelId;
    addTemplate('TGB-US-open', HEADERS.TGB_OPEN, mappingsOf(HEADERS.TGB_OPEN, MULTI, [map(FIELD, '是')]), { channelAssignment: { mode: 'join', channelId: tgbChannelId } });
    const [qweDay, , qweCcy, qweIn, qweOut] = HEADERS.QWE;
    const qweMappings = (extra) => mappingsOf([qweDay, qweCcy, qweIn, qweOut], 'Account No', extra);
    const qweId = addTemplate('QWE-US', HEADERS.QWE, qweMappings(), { sharedLocations: ['HK'] });
    const wsxId = addTemplate('WSX-US', HEADERS.WSX, mappingsOf(HEADERS.WSX, MULTI, [map(FIELD, '是'), map('优先识读文件名/sheet名', '是')]));
    const edcId = addTemplate('EDC-US', HEADERS.EDC, mappingsOf(HEADERS.EDC, MULTI, [map(FIELD, '是'), map('只识读文件名', '是')]));
    addTemplate('YHN-US', HEADERS.YHN, mappingsOf(HEADERS.YHN, MULTI, [map(FIELD, '是')]));
    const ujmId = addTemplate('UJM-US', HEADERS.UJM, mappingsOf(HEADERS.UJM, MULTI));
    addTemplate('IKO-US', HEADERS.IKO, mappingsOf(HEADERS.IKO, MULTI));
    database.replaceAutomationInstitutionBindings([
      { institutionCode: 'ZXC', ownerKind: 'template', ownerId: zxcId }, { institutionCode: 'WSX', ownerKind: 'template', ownerId: wsxId },
      { institutionCode: 'EDC', ownerKind: 'template', ownerId: edcId }, { institutionCode: 'TGB', ownerKind: 'channel', ownerId: tgbChannelId },
      { institutionCode: 'UJM', ownerKind: 'template', ownerId: ujmId }
    ]);
    database.close();

    const accountHeaders = [...SOURCE_DEFINITIONS[SOURCE_TYPES.BANK_ACCOUNT].headers];
    const accountFile = writeXlsx(path.join(sources, '银行账户信息.xlsx'), [accountHeaders, ...[
      ['ZXC', 'US', A.Z_CLIENT, 'USD', '客资', '是'], ['ZXC', 'US', A.Z_OWN, 'USD', '自有', '否'], ['ZXC', 'US', A.Z_IDLE, 'USD', '客资', '否'],
      ['ZXC', 'US', A.Z_CLOSED, 'USD', '客资', '是', '销户'], ['QAZ', 'US', A.Q_CLIENT, 'USD', '客资', '是'], ['QAZ', 'US', A.Q_OWN, 'USD', '自有', '是'],
      ['RTY', 'US', A.R_CLIENT, 'USD', '客资', '是'], ['RTY', 'US', A.R_OWN, 'USD', '自有', '否'],
      ['QWE', 'US', A.W_US, 'USD', '自有', '否'], ['QWE', 'HK', A.W_HK, 'HKD', '自有', '否'],
      ['WSX', 'US', A.S_CLIENT, 'USD', '客资', '是'], ['WSX', 'US', A.S_OWN, 'USD', '自有', '否'], ['WSX', 'US', A.S_OWN, 'EUR', '自有', '否'],
      ['EDC', 'US', A.E_CLIENT, 'USD', '客资', '是'], ['EDC', 'US', A.E_OWN, 'USD', '自有', '否'],
      ['TGB', 'US', A.T_OWN, 'USD', '自有', '否'], ['YHN', 'US', A.Y_CLIENT, 'USD', '客资', '否'], ['YHN', 'US', A.Y_OWN, 'USD', '自有', '否'],
      ['UJM', 'US', A.U_INTERNAL, 'USD', '银行内部户', '是'], ['UJM', 'US', A.U_CLIENT, 'USD', '客资', '是'], ['UJM', 'US', A.U_IDLE, 'USD', '银行内部户', '否'],
      ['IKO', 'US', A.I_INTERNAL, 'USD', '银行内部户', '是']
    ].map(([bankName, location, account, currency, nature, recon, status = '正常']) => accountHeaders.map((header) => ({
      '银行/通道简称': bankName, 开户地: location, 银行账号: account, 币种: currency, 账户性质: nature, 账户状态: status, 是否参与对账: recon
    })[header] ?? ''))]);

    [['ZXC-US', A.Z_CLIENT], ['ZXC-US', A.Z_OWN], ['ZXC-US', A.Z_IDLE], ['QAZ-US', A.Q_CLIENT], ['RTY-US', A.R_CLIENT], ['RTY-US', A.R_OWN],
      ['QWE-US', A.W_US], ['QWE-HK', A.W_HK, 'HKD'], ['WSX-US', A.S_CLIENT], ['WSX-US', A.S_OWN], ['WSX-US', A.S_OWN, 'EUR'], ['EDC-US', A.E_CLIENT, 'USD', '2026-12-02'], ['EDC-US', A.E_OWN], ['TGB-US', A.T_OWN], ['YHN-US', A.Y_OWN],
      ['UJM-US', A.U_CLIENT], ['UJM-US', A.U_INTERNAL], ['IKO-US', A.I_INTERNAL]]
      .forEach(([templateName, merchantId, currency = 'USD', billDate = '2026-12-01']) => upsertBalanceSeedRecord(storageRoot, {
        templateName, merchantId, currency, billDate, endBalance: 100, generationMethod: '人工录入', overwrite: true
      }));

    // ===== 账单 =====
    const one = (date, amount = 1, currency = 'USD') => [[date, currency, amount, '']];
    const zxc = (name, date, account, amount) => bill(name, HEADERS.ZXC, one(date, amount), account);
    // 123 笔：收入 64 笔、支出 59 笔；工作表声明的范围只到第 1 笔
    const manyRows = Array.from({ length: 123 }, (_unused, index) => ['2026-12-03', 'USD', index < 64 ? 2 : '', index < 64 ? '' : 1, `r${index}`]);
    // 第 1 行写着客资账户，隔很多行、紧挨着表头的一行写着自有账户
    const longHead = [['Statement of account', A.Z_CLIENT], ...Array.from({ length: 8 }, (_unused, index) => [`Note ${index + 1}`]), [`Settlement account ${A.Z_OWN}`]];
    const files = {
      unticked: zxc('z-unticked.xlsx', '2026-12-02', A.Z_OWN),
      own: zxc('z-own.xlsx', '2026-12-02', A.Z_OWN, 11),
      designated: bill('z-idle.xlsx', HEADERS.ZXC, [...one('2026-12-02', 12), ...one('2026-12-03', 1)], A.Z_IDLE),
      client: zxc('z-client.xlsx', '2026-12-02', A.Z_CLIENT, 13),
      blank: zxc('z-blank.xlsx', '2026-12-03', '', 14),
      two: zxc('z-two.xlsx', '2026-12-04', [A.Z_CLIENT, A.Z_OWN]),
      longHead: writeXlsx(path.join(sources, 'z-long-head.xlsx'), [...longHead, HEADERS.ZXC, ...one('2026-12-04')]),
      pairOwn: zxc('z-pair-own.xlsx', '2026-12-04', A.Z_OWN),
      pairIdle: zxc('z-pair-idle.xlsx', '2026-12-04', A.Z_IDLE),
      closed: zxc('z-closed.xlsx', '2026-12-04', A.Z_CLOSED),
      // 数值 9900123456789000 按 17 个 0 的格式显示成带零的那个账号；写成文本的就是原样
      padded: bill('y-padded.xlsx', HEADERS.YHN, one('2026-12-02'), { t: 'n', v: Number(A.Y_CLIENT), z: '0'.repeat(17) }),
      paddedText: bill('y-text.xlsx', HEADERS.YHN, one('2026-12-02', 23), A.Y_OWN),
      range: bill('z-range.xlsx', HEADERS.ZXC, manyRows, A.Z_CLIENT, { dimension: 'A1:E3' }),
      qazOwn: bill('q-own.xlsx', HEADERS.QAZ, one('2026-12-02'), A.Q_OWN),
      qazClient: bill('q-client.xlsx', HEADERS.QAZ, one('2026-12-02'), A.Q_CLIENT),
      rtyOpen: bill('r-open.xlsx', HEADERS.RTY_OPEN, one('2026-12-02'), A.R_OWN),
      rtyPlain: bill('r-plain.xlsx', HEADERS.RTY_PLAIN, one('2026-12-03'), A.R_OWN),
      rtyPlainBlank: bill('r-plain-blank.xlsx', HEADERS.RTY_PLAIN, one('2026-12-04')),
      rtyOpenBlank: bill('r-open-blank.xlsx', HEADERS.RTY_OPEN, one('2026-12-04')),
      // 文件名与账单内容写着不同的账号；文件名没有账号、内容写着唯一的账号
      nameOnly: bill(`${A.E_OWN}.xlsx`, HEADERS.EDC, one('2026-12-02', 21), A.E_CLIENT),
      nameOnlyUnknown: bill('e-content.xlsx', HEADERS.EDC, one('2026-12-03', 22), A.E_CLIENT),
      ujmInternal: bill('u-internal.xlsx', HEADERS.UJM, one('2026-12-02', 31), A.U_INTERNAL),
      ujmClient: bill('u-client.xlsx', HEADERS.UJM, [...one('2026-12-02', 32), ...one('2026-12-03')], A.U_CLIENT),
      ujmBlank: bill('u-blank.xlsx', HEADERS.UJM, one('2026-12-03', 33)),
      ujmBoth: bill('u-both.xlsx', HEADERS.UJM, one('2026-12-04'), [A.U_CLIENT, A.U_INTERNAL]),
      ujmIdle: bill('u-idle.xlsx', HEADERS.UJM, one('2026-12-04'), A.U_IDLE),
      ikoInternal: bill('i-internal.xlsx', HEADERS.IKO, one('2026-12-02', 34), A.I_INTERNAL),
      qwe: bill('w-shared.xlsx', HEADERS.QWE, [['2026-12-02', A.W_US, 'USD', 5, ''], ['2026-12-02', A.W_HK, 'HKD', '', 6]])
    };

    // ===== Billflow 任务 =====
    const stageTask = (folder, { billType, date, institutionCode = 'ZXC', name = '', headers = HEADERS.ZXC, account = '', above = account ? [['Account No.', account]] : [], currency = 'USD' }) => {
      const directory = path.join(exchange, 'inbox', folder);
      fs.mkdirSync(directory, { recursive: true });
      const inputs = [];
      if (name) {
        const bytes = fs.readFileSync(writeXlsx(path.join(directory, name), [...above, headers, ...one(date, 3, currency)]));
        inputs.push({ name, billType: 'TRANSACTION', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), rows: 1 });
      }
      fs.writeFileSync(path.join(directory, 'request.json'), JSON.stringify({
        version: 1, taskId: `task-${folder}`, folder, institutionCode, institutionName: institutionCode, billType,
        startDate: date, endDate: date, createdAt: '2026-12-05T07:15:00.000Z', files: inputs
      }));
      return folder;
    };
    const tasks = {
      own: stageTask('2026-12-04_ZXC_own', { billType: 'B', date: '2026-12-04', name: 'own.xlsx', account: A.Z_OWN }),
      carry: stageTask('2026-12-05_ZXC_carry', { billType: 'D', date: '2026-12-05' }),
      unresolved: stageTask('2026-12-06_ZXC_unresolved', { billType: 'B', date: '2026-12-06', name: 'blank.xlsx' }),
      longHead: stageTask('2026-12-06_ZXC_long_head', { billType: 'B', date: '2026-12-06', name: 'long-head.xlsx', above: longHead }),
      byName: stageTask('2026-12-02_WSX_name', { billType: 'B', date: '2026-12-02', institutionCode: 'WSX', headers: HEADERS.WSX, name: `${A.S_OWN}_EUR.xlsx`, currency: 'EUR' }),
      multiCurrency: stageTask('2026-12-03_WSX_multi', { billType: 'B', date: '2026-12-03', institutionCode: 'WSX', headers: HEADERS.WSX, name: 'content.xlsx', account: A.S_OWN }),
      nameOnly: stageTask('2026-12-03_EDC_name', { billType: 'B', date: '2026-12-03', institutionCode: 'EDC', headers: HEADERS.EDC, name: `${A.E_OWN}.xlsx`, account: A.E_CLIENT }),
      nameOnlyUnknown: stageTask('2026-12-04_EDC_content', { billType: 'B', date: '2026-12-04', institutionCode: 'EDC', headers: HEADERS.EDC, name: 'content.xlsx', account: A.E_CLIENT }),
      onlyOwn: stageTask('2026-12-02_TGB_open', { billType: 'B', date: '2026-12-02', institutionCode: 'TGB', headers: HEADERS.TGB_OPEN, name: 'open.xlsx', account: A.T_OWN }),
      onlyOwnCarry: stageTask('2026-12-03_TGB_carry', { billType: 'D', date: '2026-12-03', institutionCode: 'TGB' }),
      internal: stageTask('2026-12-04_UJM_internal', { billType: 'B', date: '2026-12-04', institutionCode: 'UJM', headers: HEADERS.UJM, name: 'internal.xlsx', account: A.U_INTERNAL }),
      internalBlank: stageTask('2026-12-05_UJM_blank', { billType: 'B', date: '2026-12-05', institutionCode: 'UJM', headers: HEADERS.UJM, name: 'blank.xlsx' }),
      onlyOwnPlain: stageTask('2026-12-04_TGB_plain', { billType: 'B', date: '2026-12-04', institutionCode: 'TGB', headers: HEADERS.TGB_PLAIN, name: 'plain.xlsx', account: A.T_OWN })
    };

    const byName = '__FILENAME_MAPPING__';
    const run = (id, file, templateId = byName) => [{ op: 'import', id, ...(Array.isArray(file) ? { files: file } : { file }), templateId }, { op: 'tree', id: `${id}Tree` }];
    const choose = (id, contextOf, merchantIds) => [{ op: 'call', id, api: 'files.completeBigAccountSelection', args: [{
      contextId: { $ref: `${contextOf}.contextId` }, assignments: merchantIds.map((merchantId, rowIndex) => ({ rowIndex, merchantId, currency: 'USD' }))
    }] }, { op: 'tree', id: `${id}Tree` }];
    const saveTemplate = (id, templateId, mappings, extra = {}) => ({ op: 'call', id, api: 'templates.saveMappings', args: [{
      templateId, mappings, bigAccounts: { $ref: `${id}Before.bigAccounts` }, fixedAssignments: [], dateFormat: 'auto', ...extra
    }] });
    const ops = [
      { op: 'files', files: [accountFile] },
      { op: 'call', id: 'pick', api: 'bankAccounts.pickImportFile', args: [] },
      { op: 'call', id: 'prepare', api: 'bankAccounts.prepareImport', args: [{ filePath: accountFile }] },
      { op: 'call', id: 'commit', api: 'bankAccounts.commitImport', args: [{ importToken: { $ref: 'prepare.importToken' } }] },
      // 没有勾选
      ...run('unticked', files.unticked),
      ...run('qweUnticked', files.qwe, qweId),
      // 勾选：经界面同一接口保存，再读回
      { op: 'call', id: 'zxcSaveBefore', api: 'templates.getMappings', args: [zxcId] },
      saveTemplate('zxcSave', zxcId, mappingsOf(HEADERS.ZXC, '取清结算系统银行账户信息表', [map(FIELD, '是')])),
      { op: 'call', id: 'zxcAfter', api: 'templates.getMappings', args: [zxcId] },
      { op: 'call', id: 'qweSaveBefore', api: 'templates.getMappings', args: [qweId] },
      saveTemplate('qweSave', qweId, qweMappings([map(FIELD, '是')]), { sharedLocations: ['HK'] }),
      // 勾选后
      ...run('own', files.own),
      ...run('designated', files.designated, zxcId),
      ...run('client', files.client),
      ...run('blank', files.blank),
      ...choose('blankDone', 'blank', [A.Z_OWN]),
      ...run('two', files.two),
      ...run('longHead', files.longHead, zxcId),
      ...run('pair', [files.pairOwn, files.pairIdle]),
      ...run('closed', files.closed, zxcId),
      ...run('padded', files.padded), ...run('paddedText', files.paddedText),
      ...run('range', files.range),
      ...run('qwe', files.qwe, qweId),
      // 没有勾选的独立模板、同渠道没有勾选的子模板
      ...run('qazOwn', files.qazOwn), ...run('qazClient', files.qazClient, qazId),
      ...run('rtyOpen', files.rtyOpen), ...run('rtyPlain', files.rtyPlain),
      ...run('rtyBoth', [files.rtyPlainBlank, files.rtyOpenBlank]),
      ...choose('rtyBothDone', 'rtyBoth', [A.R_OWN, A.R_OWN]),
      // 另勾选「只识读文件名」：按文件名映射、指定模板两种导入
      ...run('nameOnly', files.nameOnly), ...run('nameOnlyUnknown', files.nameOnlyUnknown), ...run('nameOnlyUnknownById', files.nameOnlyUnknown, edcId),
      // 没有勾选、有银行内部户
      ...run('ujmInternal', files.ujmInternal), ...run('ujmClient', files.ujmClient, ujmId), ...run('ujmBlank', files.ujmBlank),
      ...choose('ujmBlankDone', 'ujmBlank', [A.U_INTERNAL]),
      ...run('ujmBlankById', files.ujmBlank, ujmId), ...run('ujmBoth', files.ujmBoth), ...run('ujmIdle', files.ujmIdle), ...run('ikoInternal', files.ikoInternal),
      { op: 'call', id: 'bundle', api: 'templates.exportBundle', args: [null] },
      // Billflow
      { op: 'call', id: 'enable', api: 'automation.setEnabled', args: [true] },
      ...Object.values(tasks).map((folder) => ({ op: 'deliver', folder })),
      { op: 'tree', id: 'final' }
    ];

    const child = spawnSync(require('electron'), [__filename], {
      cwd: root, encoding: 'utf8', timeout: 240000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env, STATEMENT_ALL_ACCOUNTS_CHILD: '1', STATEMENT_ALL_ACCOUNTS_OPS: JSON.stringify(ops),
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
    if (process.env.STATEMENT_ALL_ACCOUNTS_DEBUG) console.log(JSON.stringify(state, null, 1));
    // 一次操作之后新增的明细（合并前）
    const steps = Object.keys(state).filter((key) => key.endsWith('Tree'));
    const newDetails = (id) => {
      const position = steps.indexOf(`${id}Tree`);
      const before = new Set(position > 0 ? state[steps[position - 1]].exports : []);
      return state[`${id}Tree`].exports.filter((file) => !before.has(file) && /COMMON/.test(path.basename(file)));
    };
    const detailsOf = (id) => newDetails(id).flatMap((file) => detailRows(path.join(storageRoot, file)));
    const seedOf = (tree, merchantId, billDate) => (state[tree].seeds.find((item) => item[0] === merchantId && item[1] === billDate) || []).slice(2);
    const failure = (id) => [state[id].status, state[id].errorCode, newDetails(id)];

    // ===== 没有勾选 =====
    equal(state.commit.status, 'success', '导入银行账户信息');
    equal(failure('unticked'), ['error', 'BIG_ACCOUNT_NOT_RECOGNIZED', []], '没有勾选：账单里的自有账户认不出来，与 v3.2.36 相同');
    equal(failure('qweUnticked'), ['error', 'STATEMENT_ACCOUNT_TABLE_UNAVAILABLE', []], '没有勾选：范围内只有自有、不参与对账的账户时拦下');
    check(JSON.stringify(state.qweUnticked).includes(`勾选「${FIELD}」`), '提示可以勾选', state.qweUnticked);

    // ===== 保存与读回 =====
    equal([state.zxcSave.status, state.qweSave.status], ['success', 'success'], `保存勾选 ${state.zxcSave.message || ''}${state.qweSave.message || ''}`);
    const saved = state.zxcAfter.mappings.find((item) => item.templateField === FIELD);
    equal(saved && saved.mappedField, '是', '读回仍是勾选');
    equal([state.zxcSaveBefore, state.zxcAfter].map((payload) => payload.bigAccounts.map((item) => item.merchantId)),
      [[A.Z_CLIENT], [A.Z_CLIENT, A.Z_OWN, A.Z_IDLE]], '候选大账号：原来可用的客资在前，另加自有、不参与对账的；销户的不在内');
    const reopened = new AppDatabase(path.join(userData, 'tool-data.sqlite'));
    reopened.init();
    try {
      equal(reopened.getStoredTemplateBigAccounts(zxcId), [], '放开的账户不写进模板维护的大账号');
    } finally {
      reopened.close();
    }

    // ===== 勾选后：账单写着账号的直接生成 =====
    [['own', A.Z_OWN, 11], ['designated', A.Z_IDLE, 12, 1], ['client', A.Z_CLIENT, 13]].forEach(([id, account, amount, ...rest]) => {
      equal([state[id].status, detailsOf(id)], ['success', [amount, ...rest].map((value) => [account, 'USD', value, 0])], `${id}：按账单里的账号直接生成 ${state[id].message || ''}`);
      equal(seedOf(`${id}Tree`, account, '2026-12-02'), [100 + amount, 'ZXC-US'], `${id}：余额记到自己的账户`);
    });
    // 定不出唯一账号：确认页
    equal([state.blank.status, state.blank.bigAccounts.map((item) => item.merchantId), newDetails('blank')],
      ['select-big-account', [A.Z_CLIENT, A.Z_OWN, A.Z_IDLE], []], '账单没有写账号：进确认页，不默认取客资账户');
    equal([state.blankDone.status, detailsOf('blankDone')], ['success', [[A.Z_OWN, 'USD', 14, 0]]], `选定后生成 ${state.blankDone.message || ''}`);
    equal([state.two.status, newDetails('two')], ['select-big-account', []], '账单写着两个候选账号：进确认页');
    equal([state.longHead.status, newDetails('longHead')], ['select-big-account', []], '抬头很长，两个候选账号隔了很多行：同样进确认页，不只看紧挨着表头的几行');
    equal([state.pair.status, newDetails('pair')], ['select-big-account', []], '同批两份文件写着不同的账号：进确认页，不全部归到其中一个');
    equal([state.closed.status, newDetails('closed')], ['select-big-account', []], '账单写着销户账户：不能用，进确认页');

    equal([state.padded.status, newDetails('padded')], ['select-big-account', []], '账号是数值、靠格式补零：分不清是带零还是不带零的账户，进确认页');
    equal([state.paddedText.status, detailsOf('paddedText')], ['success', [[A.Y_OWN, 'USD', 23, 0]]], `写成文本的带零账号：直接生成 ${state.paddedText.message || ''}`);

    // ===== 声明范围偏小（B161） =====
    const ranged = detailsOf('range');
    equal([state.range.status, ranged.length, ranged.filter((row) => row[2]).length, ranged.filter((row) => row[3]).length], ['success', 123, 64, 59],
      `声明 A1:E3、实际 123 笔：全部生成 ${state.range.message || ''}`);
    equal(seedOf('rangeTree', A.Z_CLIENT, '2026-12-03')[0], 113 + 64 * 2 - 59, '余额按 123 笔计算');

    // ===== 账号取自账单列、共用地区 =====
    equal(state.qwe.status, 'success', `自有账户按地区分开 ${state.qwe.message || ''}`);
    equal([seedOf('qweTree', A.W_US, '2026-12-02'), seedOf('qweTree', A.W_HK, '2026-12-02')], [[105, 'QWE-US'], [94, 'QWE-HK']], '余额各归自己的地区');

    // ===== 没有勾选的模板不受影响 =====
    equal(failure('qazOwn'), ['error', 'BIG_ACCOUNT_NOT_RECOGNIZED', []], '没有勾选的模板：自有账户照旧认不出来');
    equal([state.qazClient.status, detailsOf('qazClient')], ['success', [[A.Q_CLIENT, 'USD', 1, 0]]], '没有勾选的模板：客资账户照旧直接生成');
    equal([state.rtyOpen.status, detailsOf('rtyOpen')], ['success', [[A.R_OWN, 'USD', 1, 0]]], `同渠道勾选的子模板可以用自有账户 ${state.rtyOpen.message || ''}`);
    equal(failure('rtyPlain'), ['error', 'BIG_ACCOUNT_NOT_RECOGNIZED', []], '同渠道没有勾选的子模板照旧认不出来');
    equal(state.rtyBoth.status, 'select-big-account', '两个子模板同批导入：进确认页');
    equal([state.rtyBothDone.status, state.rtyBothDone.errorCode, newDetails('rtyBothDone')], ['error', 'ROW_CURRENCY_NOT_MAINTAINED', []],
      '没有勾选的子模板选了自有账户：整批不生成');
    const blocked = JSON.stringify(state.rtyBothDone.detailLines);
    check(blocked.includes('r-plain-blank.xlsx') && !blocked.includes('r-open-blank.xlsx') && blocked.includes(`勾选「${FIELD}」`), '只列出没有勾选的子模板，并提示可以勾选', blocked);

    // ===== 另勾选「只识读文件名」：以文件名为准 =====
    equal([state.nameOnly.status, state.nameOnly.recognized, detailsOf('nameOnly')], ['success', true, [[A.E_OWN, 'USD', 21, 0]]],
      `账单里写着客资账户，仍记到文件名的自有账户 ${state.nameOnly.message || ''}`);
    equal(seedOf('nameOnlyTree', A.E_OWN, '2026-12-02'), [121, 'EDC-US'], '余额记到文件名的账户');
    ['nameOnlyUnknown', 'nameOnlyUnknownById'].forEach((id) => {
      equal([state[id].status, Boolean(state[id].autoAssign), newDetails(id)], ['select-big-account', false, []], `${id}：文件名没有账号，不按账单内容采用，进确认页`);
    });

    // ===== 银行内部户：不用勾选（v3.2.38） =====
    [['ujmInternal', A.U_INTERNAL, 'UJM-US', 31], ['ujmClient', A.U_CLIENT, 'UJM-US', 32, 1], ['ikoInternal', A.I_INTERNAL, 'IKO-US', 34]].forEach(([id, account, name, ...amounts]) => {
      equal([state[id].status, detailsOf(id), seedOf(`${id}Tree`, account, '2026-12-02')], ['success', amounts.map((amount) => [account, 'USD', amount, 0]), [100 + amounts[0], name]],
        `${id}：按账单里的账号直接生成，余额记到自己的账户 ${state[id].message || ''}`);
    });
    ['ujmBlank', 'ujmBlankById'].forEach((id) => {
      equal([state[id].status, state[id].bigAccounts.map((item) => item.merchantId), newDetails(id)], ['select-big-account', [A.U_CLIENT, A.U_INTERNAL], []],
        `${id}：没有写账号，客资与内部户分不清，进确认页；不参与对账的内部户不在候选里`);
    });
    equal([state.ujmBlankDone.status, detailsOf('ujmBlankDone')], ['success', [[A.U_INTERNAL, 'USD', 33, 0]]], `选定内部户后生成 ${state.ujmBlankDone.message || ''}`);
    equal([state.ujmBoth.status, newDetails('ujmBoth')], ['select-big-account', []], '账单同时写着客资与内部户的账号：进确认页');
    equal([state.ujmIdle.status, newDetails('ujmIdle')], ['select-big-account', []], '账单写着不参与对账的内部户：认不出，进确认页，不记到别的账户');

    // ===== 模板包 =====
    equal(state.bundle.status, 'success', `导出模板文件 ${state.bundle.message || ''}`);
    const bundle = JSON.parse(fs.readFileSync(path.join(documents, 'templates-bundle.json'), 'utf8'));
    const ticked = bundle.templates.filter((item) => item.mappings.some((mapping) => mapping.templateField === FIELD && mapping.mappedField === '是'));
    equal([bundle.bundleVersion, ticked.length], [19, 7], '模板包写 v19 并带着七个模板的勾选');

    // ===== Billflow =====
    const outbox = (folder, name = '') => path.join(exchange, 'outbox', folder, name);
    const readResult = (folder) => JSON.parse(fs.readFileSync(outbox(folder, 'result.json'), 'utf8'));
    const deliveredDetails = (folder) => readResult(folder).files.filter((file) => file.billType === 'TRANSACTION').flatMap((file) => detailRows(outbox(folder, file.name)));
    const own = readResult(tasks.own);
    equal([own.status, own.status === 'ok' && deliveredDetails(tasks.own)], ['ok', [[A.Z_OWN, 'USD', 3, 0]]], `账单写着自有账户的账号：成功 ${own.message || ''}`);
    const carried = readResult(tasks.carry);
    equal([carried.status, (carried.files || []).map((file) => [file.billType, file.rows])], ['ok', [['BALANCE', 3]]], `没有交易的任务：客资、自有、不参与对账的账户都结转 ${carried.message || ''}`);
    const named = readResult(tasks.byName);
    equal([named.status, named.status === 'ok' && deliveredDetails(tasks.byName)], ['ok', [[A.S_OWN, 'EUR', 3, 0]]], `多币种的自有账户由文件名确定账号与币种：成功 ${named.message || ''}`);
    const nameOnly = readResult(tasks.nameOnly);
    equal([nameOnly.status, nameOnly.status === 'ok' && deliveredDetails(tasks.nameOnly)], ['ok', [[A.E_OWN, 'USD', 3, 0]]],
      `另勾选「只识读文件名」：记到文件名的账户 ${nameOnly.message || ''}`);
    const internal = readResult(tasks.internal);
    equal([internal.status, internal.status === 'ok' && deliveredDetails(tasks.internal)], ['ok', [[A.U_INTERNAL, 'USD', 3, 0]]], `账单写着银行内部户的账号：成功 ${internal.message || ''}`);
    [tasks.unresolved, tasks.longHead, tasks.multiCurrency, tasks.nameOnlyUnknown, tasks.internalBlank].forEach((folder) => {
      const failed = readResult(folder);
      equal([failed.status, fs.readdirSync(outbox(folder))], ['error', ['result.json']], `${folder}：不能唯一确定，任务失败且没有产物`);
      check(/需要手动选择大账号.*优先识读文件名\/sheet名/.test(failed.message), '写明原因与处理办法', failed.message);
    });
    check(!state.final.seeds.some(([merchantId, billDate]) => (billDate === '2026-12-06' && merchantId.startsWith('7001')) || (billDate === '2026-12-05' && merchantId.startsWith('7801'))),
      '失败的任务没有留下余额');
    // 渠道只有自有账户、两个子模板勾选不同：识别文件之前不拦，命中哪个子模板就按哪个的账户核对
    const onlyOwn = readResult(tasks.onlyOwn);
    equal([onlyOwn.status, onlyOwn.status === 'ok' && deliveredDetails(tasks.onlyOwn)], ['ok', [[A.T_OWN, 'USD', 3, 0]]], `命中勾选的子模板：成功 ${onlyOwn.message || ''}`);
    const onlyOwnCarry = readResult(tasks.onlyOwnCarry);
    equal([onlyOwnCarry.status, (onlyOwnCarry.files || []).map((file) => [file.billType, file.rows])], ['ok', [['BALANCE', 1]]], `没有交易的任务照样结转 ${onlyOwnCarry.message || ''}`);
    const onlyOwnPlain = readResult(tasks.onlyOwnPlain);
    equal([onlyOwnPlain.status, fs.readdirSync(outbox(tasks.onlyOwnPlain))], ['error', ['result.json']], '命中没有勾选的子模板：没有可用的账户，任务失败且没有产物');
    check(onlyOwnPlain.message.includes('没有可用账户') && onlyOwnPlain.message.includes(`勾选「${FIELD}」`), '写明没有可用账户，并提示可以勾选', onlyOwnPlain.message);

    const logs = [...listFiles(path.join(storageRoot, 'logs')), ...listFiles(path.join(storageRoot, 'automation')).filter((file) => file.endsWith('.txt'))]
      .flatMap((file) => fs.readFileSync(file, 'utf8').split('\n'))
      // 按文件名识别大账号的记录写完整账号，是 v3.2.25 经用户确认的例外（main.js logRecognizedBigAccountAssignments）
      .filter((text) => !text.includes('按文件名 / Sheet 名识别大账号')).join('\n')
      // 导入成功的记录照旧写源文件路径，这份文件的名称就是账号
      .replaceAll(JSON.stringify(files.nameOnly).slice(1, -1), '');
    equal(Object.values(A).filter((account) => logs.includes(account)), [], '日志没有完整账号');
    check(/A1:E3/.test(logs), '日志记下声明范围偏小的账单');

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
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: path.join(process.env.APP_DOCUMENTS_DIR, 'templates-bundle.json') });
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
          state[id] = {
            exports: listFiles(path.join(storageRoot, 'exports')).map((file) => path.relative(storageRoot, file)),
            seeds: listFiles(path.join(storageRoot, 'balance-seeds')).filter((file) => file.endsWith('.json'))
              .flatMap((file) => JSON.parse(fs.readFileSync(file, 'utf8')))
              .map((record) => [record.merchantId, record.billDate, record.endBalance, record.templateName])
          };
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
        for (const step of JSON.parse(process.env.STATEMENT_ALL_ACCOUNTS_OPS)) await handlers[step.op](step);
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

if (process.env.STATEMENT_ALL_ACCOUNTS_CHILD === '1') child();
else {
  try {
    parent();
  } catch (error) {
    console.error('FAILURES', error.stack || error);
    process.exitCode = 1;
  }
}
