// 网银账单「模板表头字段不固定」「只识读文件名」e2e 集成验证（v3.2.37，
//   spec：changes/v3.2.37/feat/statement-variable-header-filename-only/spec.md）
//   在真实应用（Main + Preload + Renderer）里验证：
//   变动列：原表头、换了表头的 xlsx / csv 各导入一份，明细行数、金额、币种与余额一致；按表头自动识别模板；多一列、变动列没有
//     表头文字、有一段少了固定列时拒绝；专用模板只对上其中一段时不自动选它；最匹配的模板因有一段少了
//     固定列而不能用时，不改用列数更少的模板（v3.2.38）；取消勾选后换了表头的文件仍对不上；模板【更新】只有变动列不同时视为没有变化；日志写出实际列名。
//   只识读文件名：账单里是别的账号、别的币种时仍按文件名入账；文件名识别不出、一份文件多段时进确认页；只有一个大账号的渠道
//     同样按文件名识别；「优先识读文件名/sheet名」遇到同样的内容仍进确认页；两项同时提交时以「只识读」为准。
//   Billflow：换了表头、按文件名识别的任务成功，账单行里映射不了的币种不影响结果；识别不出、多段、专用模板只对上一段、最匹配的
//     模板不能用的任务失败且没有产物。
//   模板包：v19 往返一致，高于支持版本的整包拒绝。
//
// 用法：node scripts/integration/statement-variable-header.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..');
const PREFIX = 'STATEMENT_VARIABLE_HEADER_RESULT=';
const STORAGE_DIR_NAME = '网银账单生成小助手';
const VAR_HEADERS = ['交易日期', '账号', '币种', '收入', '支出'];
const CHANGED = ['交易日期', '账号', '币种', '12月入账(Dec)', 'Withdrawal 2026/12'];
// 同一银行另有一个表头写死的专用模板
const DEDICATED = ['交易日期', '账号', '币种', '11月入账(Nov)', 'Withdrawal 2026/11'];
// 列数更多的变动表头模板，与一个只对得上它前 5 列的模板
const WIDE = [...VAR_HEADERS, '余额'];
const WIDE_CHANGED = ['交易日期', '账号', '币种', 'In', 'Out', '余额'];
const NARROW = WIDE_CHANGED.slice(0, 5);
const NAME_HEADERS = {
  FNO: ['Booking Date', 'Currency', 'Credit', 'Debit', 'Reference'],
  ONE: ['Value Date', 'Ccy', 'In', 'Out'],
  FPR: ['Txn Date', 'Txn Ccy', 'Paid In', 'Paid Out']
};
const ACCOUNTS = {
  VAR: '6001000000000001', FNO_A: '7001000000000001', FNO_B: '7001000000000002', ONE: '7101000000000001', FPR_A: '7201000000000001', FPR_B: '7201000000000002',
  NAR: '7301000000000001'
};
const VARIABLE_CONFIG = { enabled: true, fields: [{ header: '收入', slot: 1 }, { header: '支出', slot: 2 }] };
const ONLY = '只识读文件名';
const PRIORITY = '优先识读文件名/sheet名';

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

  console.log('==== 模板表头字段不固定 / 只识读文件名 e2e 集成验证 ====');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-variable-header-'));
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
  const detailRows = (filePath) => readSheet(filePath)
    .map((row) => [String(row.MerchantId), row.Currency, row['Credit Amount'] || 0, row['Debit Amount'] || 0]);
  const balanceRows = (filePath) => readSheet(filePath).map((row) => [String(row['银行账号']), row['币种'], row['期末余额']]);

  try {
    // ===== 主库 =====
    const database = new AppDatabase(path.join(userData, 'tool-data.sqlite'));
    database.init();
    const map = (templateField, mappedField) => ({ templateField, mappedField, mappedFields: [mappedField] });
    const create = (name, headers) => database.upsertTemplate({ name, sourceFileName: `${name}.xlsx`, headers }).id;
    const varId = create('VAR-US', VAR_HEADERS);
    create('VAR-US-NOV', DEDICATED);
    const wideId = create('WID-US', WIDE);
    const narrowId = create('NAR-US', NARROW);
    const nameIds = Object.fromEntries(Object.entries(NAME_HEADERS).map(([key, headers]) => [key, create(`${key}-US`, headers)]));
    // 同一个银行账号在两个渠道里映射到不同的清结算账号：选错模板就记错账号
    database.saveAccountMappings({ templateId: narrowId }, [{ bankAccountId: ACCOUNTS.VAR, clearingAccountId: ACCOUNTS.NAR }]);
    database.replaceAutomationInstitutionBindings([
      { institutionCode: 'VAR', ownerKind: 'template', ownerId: varId },
      { institutionCode: 'FNO', ownerKind: 'template', ownerId: nameIds.FNO },
      { institutionCode: 'NAR', ownerKind: 'template', ownerId: narrowId }
    ]);
    database.close();

    const varMappings = [
      map('BillDate', '交易日期'), map('MerchantId', '账号'), map('Currency', '币种'), map('Credit Amount', '收入'), map('Debit Amount', '支出'),
      map('Balance', '通过发生额计算')
    ];
    const narrowMappings = [
      map('BillDate', '交易日期'), map('MerchantId', '账号'), map('Currency', '币种'), map('Credit Amount', 'In'), map('Debit Amount', 'Out'),
      map('Balance', '通过发生额计算')
    ];
    const nameMappings = (key, toggles) => {
      const [date, currency, credit, debit] = NAME_HEADERS[key];
      return [
        map('BillDate', date), map('MerchantId', '取清结算系统银行账户信息表'), map('Currency', currency), map('Credit Amount', credit), map('Debit Amount', debit),
        map('Balance', '通过发生额计算'), ...toggles.map((toggle) => map(toggle, '是'))
      ];
    };
    const save = (id, templateId, mappings, extra = {}) => ({ op: 'call', id, api: 'templates.saveMappings', args: [{
      templateId, mappings, bigAccounts: [], fixedAssignments: [], dateFormat: 'auto', ...extra
    }] });

    const accountHeaders = [...SOURCE_DEFINITIONS[SOURCE_TYPES.BANK_ACCOUNT].headers];
    const accountFile = writeSource('银行账户信息.xlsx', [accountHeaders, ...[
      ['VAR', ACCOUNTS.VAR, 'USD'], ['FNO', ACCOUNTS.FNO_A, 'USD'], ['FNO', ACCOUNTS.FNO_B, 'EUR'], ['ONE', ACCOUNTS.ONE, 'USD'],
      ['FPR', ACCOUNTS.FPR_A, 'USD'], ['FPR', ACCOUNTS.FPR_B, 'EUR']
    ].map(([bankName, account, currency]) => accountHeaders.map((header) => ({
      '银行/通道简称': bankName, 开户地: 'US', 银行账号: account, 币种: currency, 账户性质: '客资', 账户状态: '正常', 是否参与对账: '是'
    })[header] ?? ''))]);

    const seed = (templateName, merchantId, currency, endBalance) => upsertBalanceSeedRecord(storageRoot, {
      templateName, merchantId, currency, billDate: '2026-12-01', endBalance, generationMethod: '人工录入', overwrite: true
    });
    seed('VAR-US', ACCOUNTS.VAR, 'USD', 1000);
    seed('FNO-US', ACCOUNTS.FNO_A, 'USD', 100);
    seed('FNO-US', ACCOUNTS.FNO_B, 'EUR', 200);
    seed('ONE-US', ACCOUNTS.ONE, 'USD', 300);
    seed('FPR-US', ACCOUNTS.FPR_A, 'USD', 400);
    seed('FPR-US', ACCOUNTS.FPR_B, 'EUR', 500);
    seed('WID-US', ACCOUNTS.VAR, 'USD', 1000);
    seed('NAR-US', ACCOUNTS.NAR, 'USD', 600);

    // ===== 账单 =====
    // 同一组交易，只有日期与表头不同
    const varRows = (date) => [[date, ACCOUNTS.VAR, 'USD', 100.5, ''], [date, ACCOUNTS.VAR, 'USD', '', 30], [date, ACCOUNTS.VAR, 'USD', 2, '']];
    const varExpected = [[ACCOUNTS.VAR, 'USD', 100.5, 0], [ACCOUNTS.VAR, 'USD', 0, 30], [ACCOUNTS.VAR, 'USD', 2, 0]];
    // 表头上方只有余额小表与起止日期；前面另有一段少了「账号」
    const wideRows = (date) => [WIDE_CHANGED, ...varRows(date).map((row) => [...row, ''])];
    const blockedRows = (date) => [WIDE_CHANGED.filter((name) => name !== '账号'), [date, 'USD', 9, '', ''], ...wideRows(date)];
    const varFiles = {
      original: writeSource('VAR-original.xlsx', [VAR_HEADERS, ...varRows('2026-12-03')]),
      changed: writeSource('VAR-changed.xlsx', [CHANGED, ...varRows('2026-12-04')]),
      csv: writeSource('VAR-changed.csv', [CHANGED, ...varRows('2026-12-05')]),
      extraColumn: writeSource('VAR-extra.xlsx', [['交易日期', '账号', '币种', '手续费', 'A', 'B'], ['2026-12-06', ACCOUNTS.VAR, 'USD', 1, 2, '']]),
      blankHeader: writeSource('VAR-blank.xlsx', [['交易日期', '账号', '币种', 'A', ''], ...varRows('2026-12-06')]),
      // 后一段少了「币种」：按前一段的列位置取数，支出 30 会读成收入
      missingColumn: writeSource('VAR-missing.csv', [CHANGED, ...varRows('2026-12-06'), CHANGED.filter((name) => name !== '币种'), ['2026-12-06', ACCOUNTS.VAR, '', 30]]),
      split: writeSource('VAR-split.xlsx', [DEDICATED, ...varRows('2026-11-28'), CHANGED, ...varRows('2026-12-06')]),
      disabled: writeSource('VAR-disabled.xlsx', [CHANGED, ...varRows('2026-12-06')]),
      wide: writeSource('WID-range.xlsx', [['交易日期', '币种', '期初余额'], ['查询日期', '2026-12-01', '20261231'], ...wideRows('2026-12-02')]),
      blocked: writeSource('WID-blocked.xlsx', blockedRows('2026-12-06'))
    };
    // 表头上方写着另一个大账号、行里也是另一个币种
    const other = (key, account, date, currency = 'USD') => [[`Account: ${account}`], [account], NAME_HEADERS[key], [date, currency, 10, ''], [date, currency, '', 4]];
    const nameFiles = {
      conflict: writeSource(`Stmt_${ACCOUNTS.FNO_B}_EUR.xlsx`, other('FNO', ACCOUNTS.FNO_A, '2026-12-03')),
      unknown: writeSource('Stmt-unknown.xlsx', other('FNO', ACCOUNTS.FNO_A, '2026-12-04')),
      segments: writeSource(`Segments_${ACCOUNTS.FNO_A}_USD.xlsx`, [
        NAME_HEADERS.FNO, ['2026-12-04', 'USD', 1, '', 'a'], [ACCOUNTS.FNO_B], NAME_HEADERS.FNO, ['2026-12-04', 'EUR', 2, '', 'b']
      ]),
      one: writeSource(`One_${ACCOUNTS.ONE}.xlsx`, [NAME_HEADERS.ONE, ['2026-12-02', 'USD', 7, '']]),
      oneUnknown: writeSource('One-unknown.xlsx', other('ONE', ACCOUNTS.ONE, '2026-12-03')),
      priority: writeSource(`Stmt_${ACCOUNTS.FPR_B}_EUR.xlsx`, other('FPR', ACCOUNTS.FPR_A, '2026-12-02'))
    };

    // ===== Billflow 任务（都是 12-02；失败的先投递） =====
    const stageTask = (institutionCode, suffix, name, rows) => {
      const folder = `2026-12-02_${institutionCode}_${suffix}`;
      const directory = path.join(exchange, 'inbox', folder);
      fs.mkdirSync(directory, { recursive: true });
      const bytes = fs.readFileSync(writeSource(name, rows, directory));
      fs.writeFileSync(path.join(directory, 'request.json'), JSON.stringify({
        version: 1, taskId: `task-${folder}`, folder, institutionCode, institutionName: institutionCode, billType: 'B',
        startDate: '2026-12-02', endDate: '2026-12-02', createdAt: '2026-12-05T07:15:00.000Z',
        files: [{ name, billType: 'TRANSACTION', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), rows: rows.length - 1 }]
      }));
      return folder;
    };
    const tasks = {
      unknown: stageTask('FNO', 'unknown', 'Daily-unknown.xlsx', other('FNO', ACCOUNTS.FNO_A, '2026-12-02')),
      segments: stageTask('FNO', 'segments', `Daily_${ACCOUNTS.FNO_A}_USD.xlsx`, [
        NAME_HEADERS.FNO, ['2026-12-02', 'USD', 1, '', 'a'], NAME_HEADERS.FNO, ['2026-12-02', 'USD', 2, '', 'b']
      ]),
      // 行里的币种写法在币种映射表里查不到：按文件名覆盖后不影响交付
      named: stageTask('FNO', 'named', `Daily_${ACCOUNTS.FNO_B}_EUR.xlsx`, other('FNO', ACCOUNTS.FNO_A, '2026-12-02', '查不到的币种')),
      extraColumn: stageTask('VAR', 'extra', 'Var-extra.xlsx', [['交易日期', '账号', '币种', '手续费', 'A', 'B'], ['2026-12-02', ACCOUNTS.VAR, 'USD', 1, 2, '']]),
      split: stageTask('VAR', 'split', 'Var-split.xlsx', [DEDICATED, ...varRows('2026-12-02'), CHANGED, ...varRows('2026-12-02')]),
      blocked: stageTask('NAR', 'blocked', 'Nar-blocked.xlsx', blockedRows('2026-12-02')),
      variable: stageTask('VAR', 'variable', 'Var-daily.xlsx', [CHANGED, ...varRows('2026-12-02')])
    };
    const deliver = (folder) => ({ op: 'deliver', folder });

    const bundlePath = path.join(temp, 'bundle.json');
    const futureBundlePath = path.join(temp, 'future.json');
    const ops = [
      { op: 'files', files: [accountFile] },
      { op: 'call', id: 'pick', api: 'bankAccounts.pickImportFile', args: [] },
      { op: 'call', id: 'prepare', api: 'bankAccounts.prepareImport', args: [{ filePath: accountFile }] },
      { op: 'call', id: 'commit', api: 'bankAccounts.commitImport', args: [{ importToken: { $ref: 'prepare.importToken' } }] },
      // 保存：设置不合规时拒绝；两个文件名勾选同时提交时以「只识读」为准
      save('invalidConfig', varId, varMappings, { variableHeaderConfig: { enabled: true, fields: [] } }),
      save('saveVar', varId, varMappings, { variableHeaderConfig: VARIABLE_CONFIG }),
      save('saveVarAgain', varId, varMappings),
      save('saveWide', wideId, varMappings, { variableHeaderConfig: VARIABLE_CONFIG }),
      save('saveNarrow', narrowId, narrowMappings),
      save('saveFno', nameIds.FNO, nameMappings('FNO', [PRIORITY, ONLY])),
      save('saveOne', nameIds.ONE, nameMappings('ONE', [ONLY])),
      save('saveFpr', nameIds.FPR, nameMappings('FPR', [PRIORITY])),
      { op: 'call', id: 'varMappings', api: 'templates.getMappings', args: [varId] },
      { op: 'call', id: 'fnoMappings', api: 'templates.getMappings', args: [nameIds.FNO] },
      // Billflow
      { op: 'call', id: 'enable', api: 'automation.setEnabled', args: [true] },
      ...Object.values(tasks).map(deliver),
      { op: 'call', id: 'disable', api: 'automation.setEnabled', args: [false] },
      // 变动列：指定模板与自动识别模板两个入口
      { op: 'import', id: 'original', file: varFiles.original, templateId: varId },
      { op: 'import', id: 'changed', file: varFiles.changed, templateId: '__FILENAME_MAPPING__' },
      { op: 'import', id: 'csv', file: varFiles.csv, templateId: varId },
      { op: 'import', id: 'extraColumn', file: varFiles.extraColumn, templateId: varId },
      { op: 'import', id: 'extraColumnAuto', file: varFiles.extraColumn, templateId: '__FILENAME_MAPPING__' },
      { op: 'import', id: 'blankHeader', file: varFiles.blankHeader, templateId: varId },
      { op: 'import', id: 'missingColumn', file: varFiles.missingColumn, templateId: varId },
      { op: 'import', id: 'split', file: varFiles.split, templateId: '__FILENAME_MAPPING__' },
      { op: 'import', id: 'wide', file: varFiles.wide, templateId: '__FILENAME_MAPPING__' },
      { op: 'import', id: 'blocked', file: varFiles.blocked, templateId: '__FILENAME_MAPPING__' },
      { op: 'files', files: [varFiles.changed] },
      { op: 'call', id: 'headerUpdate', api: 'templates.previewHeaderUpdate', args: [varId] },
      // 只识读文件名
      { op: 'import', id: 'conflict', file: nameFiles.conflict, templateId: nameIds.FNO },
      { op: 'import', id: 'unknown', file: nameFiles.unknown, templateId: '__FILENAME_MAPPING__' },
      { op: 'import', id: 'segments', file: nameFiles.segments, templateId: nameIds.FNO },
      { op: 'import', id: 'one', file: nameFiles.one, templateId: nameIds.ONE },
      { op: 'import', id: 'oneUnknown', file: nameFiles.oneUnknown, templateId: nameIds.ONE },
      { op: 'import', id: 'priority', file: nameFiles.priority, templateId: nameIds.FPR },
      { op: 'exports', id: 'exports' },
      // 模板包：导出后改掉设置，再导入恢复
      { op: 'savePath', filePath: bundlePath },
      { op: 'call', id: 'exportBundle', api: 'templates.exportBundle', args: [{ channelIds: [], templateIds: [varId, nameIds.FNO] }] },
      { op: 'futureBundle', from: bundlePath, to: futureBundlePath },
      save('disableVar', varId, varMappings, { variableHeaderConfig: { ...VARIABLE_CONFIG, enabled: false } }),
      { op: 'call', id: 'disabledMappings', api: 'templates.getMappings', args: [varId] },
      { op: 'import', id: 'disabled', file: varFiles.disabled, templateId: varId },
      { op: 'files', files: [futureBundlePath] },
      { op: 'call', id: 'importFuture', api: 'templates.importBundle', args: [] },
      { op: 'files', files: [bundlePath] },
      { op: 'call', id: 'importBundle', api: 'templates.importBundle', args: [] },
      { op: 'call', id: 'templates', api: 'templates.list', args: [] }
    ];

    const child = spawnSync(require('electron'), [__filename], {
      cwd: root, encoding: 'utf8', timeout: 240000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env, STATEMENT_VARIABLE_HEADER_CHILD: '1', STATEMENT_VARIABLE_HEADER_OPS: JSON.stringify(ops),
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
    const readResult = (folder) => JSON.parse(fs.readFileSync(outbox(folder, 'result.json'), 'utf8'));
    const exportOf = (bank, kind, date) => {
      const found = state.exports.filter((file) => path.basename(file).startsWith(`${bank}-US`) && path.basename(file).endsWith(`${kind}-${date}.xlsx`));
      assert.equal(found.length, 1, `${bank} ${kind} ${date}：${JSON.stringify(state.exports.map((file) => path.basename(file)))}`);
      return path.join(storageRoot, found[0]);
    };

    // ===== 保存 =====
    equal(state.commit.status, 'success', '导入银行账户信息');
    equal(state.invalidConfig.status, 'error', '勾选了却没有变动字段：不保存');
    check(/请点击【字段配置】/.test(state.invalidConfig.message), '提示去【字段配置】', state.invalidConfig);
    ['saveVar', 'saveVarAgain', 'saveWide', 'saveNarrow', 'saveFno', 'saveOne', 'saveFpr', 'disableVar'].forEach((id) => equal(state[id].status, 'success', `${id} ${state[id].message || ''}`));
    equal(state.varMappings.template.variableHeaderConfig, VARIABLE_CONFIG, '变动字段随映射保存，之后不带这项的保存不会清掉');
    const toggleOf = (mappings, field) => (mappings.find((item) => item.templateField === field) || {}).mappedField || '';
    equal([ONLY, PRIORITY].map((field) => toggleOf(state.fnoMappings.mappings, field)), ['是', ''], '两个文件名勾选互斥，以「只识读文件名」为准');

    // ===== 变动列 =====
    [['original', '2026-12-03'], ['changed', '2026-12-04'], ['csv', '2026-12-05']].forEach(([id, date], index) => {
      equal(state[id].status, 'success', `${id} 导入成功 ${state[id].message || ''}`);
      equal(detailRows(exportOf('VAR', 'COMMON', date)), varExpected, `${id}：明细行数、币种、收支与原表头一致`);
      // 每天净额 72.5；Billflow 12-02 已计一天
      equal(balanceRows(exportOf('VAR', 'BALANCE', date)), [[ACCOUNTS.VAR, 'USD', 1000 + 72.5 * (index + 2)]], `${id}：余额`);
    });
    equal([state.extraColumn.status, state.extraColumn.errorReportReady], ['error', true], '多一列：拒绝，并有报错文件');
    check(/第 1 行有 6 列表头，模板是 5 列/.test(state.extraColumn.message), '说明差在哪里', state.extraColumn);
    equal([state.extraColumnAuto.status, /「VAR-US」/.test(state.extraColumnAuto.message)], ['error', true], `按表头识别模板时说明差在哪个模板 ${state.extraColumnAuto.message}`);
    check(state.blankHeader.status === 'error' && /「支出」的位置没有表头文字/.test(state.blankHeader.message), '变动列没有表头文字：拒绝', state.blankHeader);
    check(state.missingColumn.status === 'error' && /第 5 行像另一段表头.*「币种」/.test(state.missingColumn.message), '后一段少了固定列：拒绝，指出行号与列名', state.missingColumn);
    check(state.split.status === 'error' && /同时匹配到多个模板：.*「?VAR-US、VAR-US-NOV|同时匹配到多个模板：VAR-US-NOV、VAR-US/.test(state.split.message), '专用模板只对上其中一段：不自动选它，请手动选择', state.split);
    equal(state.wide.status, 'success', `表头上方有起止日期：照常自动选用列数最多的模板 ${state.wide.message || ''}`);
    equal(detailRows(exportOf('WID', 'COMMON', '2026-12-02')), varExpected, '表头上方有起止日期：明细');
    check(state.blocked.status === 'error'
      && /最匹配的是模板「WID-US」，但.*第 1 行像另一段表头、下面还有交易，但没有固定列「账号」.*模板「NAR-US」只对得上其中几列，没有自动改用/.test(state.blocked.message),
    '最匹配的模板因有一段少了固定列而不能用：整份拒绝，不改用列数更少的模板', state.blocked);
    equal(state.exports.filter((file) => /-2026-12-06\.xlsx$/.test(file)), [], '拒绝的账单没有生成');
    equal([state.headerUpdate.status, state.headerUpdate.diff && state.headerUpdate.diff.identical], ['success', true], '模板【更新】：只有变动列不同时没有变化');
    equal(state.disabledMappings.template.variableHeaderConfig, { ...VARIABLE_CONFIG, enabled: false }, '取消勾选保留变动字段');
    check(state.disabled.status === 'error' && /未匹配到所选模板的表头/.test(state.disabled.message), '取消勾选：换了表头的账单仍对不上模板', state.disabled);

    // ===== 只识读文件名 =====
    equal([state.conflict.status, state.conflict.recognized], ['success', true], `内容是别的账号与币种：仍按文件名 ${state.conflict.message || ''}`);
    equal(detailRows(exportOf('FNO', 'COMMON', '2026-12-03')), [[ACCOUNTS.FNO_B, 'EUR', 10, 0], [ACCOUNTS.FNO_B, 'EUR', 0, 4]], '账号与币种都取文件名');
    equal([state.unknown.status, state.unknown.autoAssign === true], ['select-big-account', false], '文件名没有账号：进确认页，不按内容采用');
    equal([state.segments.status, state.segments.autoAssign === true, state.segments.rows.length], ['select-big-account', false, 2], '一份文件两段：进确认页');
    equal([state.one.status, state.one.recognized], ['success', true], `只有一个大账号：按文件名识别 ${state.one.message || ''}`);
    equal(detailRows(exportOf('ONE', 'COMMON', '2026-12-02')), [[ACCOUNTS.ONE, 'USD', 7, 0]], '只有一个大账号：明细');
    equal([state.oneUnknown.status, state.oneUnknown.autoAssign === true], ['select-big-account', false], '只有一个大账号、文件名没有写：进确认页，不套用');
    equal([state.priority.status, state.priority.autoAssign === true], ['select-big-account', false], '「优先识读文件名/sheet名」遇到同样的内容：仍进确认页');

    // ===== Billflow =====
    const failure = (folder, pattern, label) => {
      const failed = readResult(folder);
      equal([failed.status, fs.readdirSync(outbox(folder))], ['error', ['result.json']], `${label}：判失败，没有产物`);
      check(pattern.test(failed.message), `${label}：原因`, failed.message);
      check(!Object.values(ACCOUNTS).some((account) => failed.message.includes(account)), `${label}：原因不含完整账号`);
    };
    failure(tasks.unknown, /大账号/, 'Billflow 文件名识别不出');
    failure(tasks.segments, /大账号/, 'Billflow 一份文件两段');
    failure(tasks.extraColumn, /6 列表头，模板是 5 列/, 'Billflow 多一列');
    failure(tasks.split, /同时匹配到多个模板/, 'Billflow 专用模板只对上其中一段');
    failure(tasks.blocked, /最匹配的是模板「WID-US」.*没有自动改用/, 'Billflow 最匹配的模板不能用');
    const named = readResult(tasks.named);
    equal([named.status, named.files.map((file) => [file.billType, file.rows])], ['ok', [['TRANSACTION', 2], ['BALANCE', 2]]], `Billflow 按文件名 ${named.message || ''}`);
    equal(detailRows(outbox(tasks.named, named.files[0].name)), [[ACCOUNTS.FNO_B, 'EUR', 10, 0], [ACCOUNTS.FNO_B, 'EUR', 0, 4]], 'Billflow：账号与币种都取文件名');
    equal(balanceRows(outbox(tasks.named, named.files[1].name)).sort(), [[ACCOUNTS.FNO_A, 'USD', 100], [ACCOUNTS.FNO_B, 'EUR', 206]], 'Billflow：余额记在文件名的账号上');
    const variable = readResult(tasks.variable);
    equal([variable.status, variable.files.map((file) => [file.billType, file.rows])], ['ok', [['TRANSACTION', 3], ['BALANCE', 1]]], `Billflow 换了表头 ${variable.message || ''}`);
    equal(detailRows(outbox(tasks.variable, variable.files[0].name)), varExpected, 'Billflow：换了表头的明细');

    // ===== 模板包 =====
    equal(state.exportBundle.status, 'success', `导出模板包 ${state.exportBundle.message || ''}`);
    const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
    equal([bundle.bundleVersion, bundle.templates.map((item) => [item.name, item.variableHeaderConfig || null]).sort()], [19, [
      ['FNO-US', null], ['VAR-US', VARIABLE_CONFIG]
    ]], '模板包 v19，只有设置过的模板带变动字段');
    check(state.importFuture.status === 'error' && /请升级应用后再导入/.test(state.importFuture.message), '高于支持版本：整包拒绝', state.importFuture);
    check(['success', 'warning'].includes(state.importBundle.status), '导入模板包', state.importBundle);
    equal(state.templates.find((item) => item.id === varId).variableHeaderConfig, VARIABLE_CONFIG, '覆盖导入后以包内的设置为准');

    // ===== 日志 =====
    const logs = listFiles(path.join(storageRoot, 'logs')).map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    // 4 位以上的数字按日志的统一口径脱敏
    check(/变动1（收入）= 12月入账\(Dec\)；变动2（支出）= Withdrawal （4位数字）\/12/.test(logs), '日志写出变动列的实际表头');
    check(/注意：[^"]*已按「只识读文件名」采用文件名/.test(logs), '日志注明内容与文件名不一致');
    const headerLogs = logs.split('\n').filter((entry) => entry.includes('本次读到的变动列表头'));
    equal([headerLogs.length > 0, headerLogs.filter((entry) => Object.values(ACCOUNTS).some((account) => entry.includes(account)))], [true, []], '变动列日志不含完整账号');
    equal(readBalanceSeedRecords(storageRoot, 'FNO').filter((record) => record.merchantId === ACCOUNTS.FNO_A).map((record) => record.endBalance), [100, 100],
      '账单内容里的账号没有记进任何交易');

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
        // 同界面：按文件名识别出大账号（autoAssign）时不进确认页，直接按识别结果完成
        import: async ({ id, file, templateId }) => {
          openPaths = [file];
          const first = await call('files.importFile', [templateId]);
          state[id] = first.status === 'select-big-account' && first.autoAssign
            ? { ...await call('files.completeBigAccountSelection', [{ contextId: first.contextId, useRecognizedAssignments: true }]), recognized: true }
            : first;
        },
        exports: async ({ id }) => {
          state[id] = listFiles(path.join(storageRoot, 'exports')).map((file) => path.relative(storageRoot, file));
        },
        futureBundle: async ({ from, to }) => {
          const bundle = JSON.parse(fs.readFileSync(from, 'utf8'));
          fs.writeFileSync(to, JSON.stringify({ ...bundle, bundleVersion: 999 }));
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
        for (const step of JSON.parse(process.env.STATEMENT_VARIABLE_HEADER_OPS)) await handlers[step.op](step);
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

if (process.env.STATEMENT_VARIABLE_HEADER_CHILD === '1') child();
else {
  try {
    parent();
  } catch (error) {
    console.error('FAILURES', error.stack || error);
    process.exitCode = 1;
  }
}
