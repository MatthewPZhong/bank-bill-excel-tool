// 网银账单「原始账单为CP932 编码」e2e 集成验证（v3.2.38，spec：changes/v3.2.38/feat/statement-cp932-source/spec.md）
//   在真实应用（Main + Preload + Renderer）里，用虚构的两份 CP932 csv（800 笔入账明细；3 笔交易明细，其中 2 笔是入账合计）验证：
//     - 从 csv 导入模板：列名是乱码，提示去勾选；没有勾选时照常生成 803 笔并提示，规则里的正常日文对不上，合计没有过滤；
//     - 勾选并保存：提示改正列名；改正以前导入账单被拦下，改正后映射、过滤规则不用重新配置；
//     - 改正后同样两份文件得 801 笔，过滤 2 笔合计，余额相符，摘要是正常日文，前导零与长数字不变；
//     - 条件值是乱码时拒绝生成（没有读不出的字的，对着账单核对）；一个字读不出时整份拒绝，写明第几行；银行改用 UTF-8 后不用取消勾选；
//       其他银行的 csv 不受影响；这几种拒绝都不会改用另一个只取前几列的模板；
//     - 正则里混有正常日文的乱码也拦下，改正后收入、支出各归各的；正常的 ± 条件值不受别的列影响；
//     - 没有勾选的旧模板与已勾选的模板对上同一份账单时不自动选旧的（界面、Billflow 都拒绝并列出两个模板）；
//     - 两列改正后同名：取右边那一列的映射须改选，不换成左边那一列；
//     - 同一家银行的 csv 不能再导入成新的乱码模板；模板包写 v20，删除模板后导入仍是勾选、列名正常；覆盖同名模板须先确认；
//     - Billflow：过滤生效；没有勾选的模板照常交付，日志写明；读不出时任务失败、没有产物，回执写明原因。
//
// 用法：node scripts/integration/statement-cp932-source.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..');
const PREFIX = 'STATEMENT_CP932_RESULT=';
const STORAGE_DIR_NAME = '网银账单生成小助手';
const FIELD = '原始账单为CP932 编码';
const A = {
  JP: '7001000000000001', OLD: '7101000000000001', US: '7201000000000001', TYPE: '7301000000000001', MONTH: '7401000000000001',
  OLD_MONTH: '7402000000000001', SAME: '7501000000000001'
};
// 「相手先」乱码后与「取引日」相同
const HEADERS = ['取引日', '入金(円)', '出金(円)', '残高(円)', '入出金先内容', '照会番号', '相手先'];
const OLD_HEADERS = ['日付', '入金', '出金', '摘要'];
const US_HEADERS = ['Booking Date', 'Credit', 'Debit', 'Reference'];
// 收入、支出按「種別」区分；有一列列名每月不同；两列只差末尾的全角空格
const TYPE_HEADERS = ['取引日', '種別', '金額', '備考'];
const MONTH_HEADERS = ['取引日', '202612', '振込金額', '摘要'];
const SAME_HEADERS = ['取引日', 'Amount　', 'Amount', '摘要'];
const TOTAL_TEXT = '振込入金専用口座分入金明細合計';
const DAYS = ['20261201', '20261202'];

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
  const { decodeCsvBytes } = require('../../src/backend/file-service/csv-encoding');
  const { SOURCE_DEFINITIONS, SOURCE_TYPES } = require('../../src/main-process/template-resources/position-structures');
  const { encodeCp932, encodeCp932Csv, toCsvText } = require('../../tests/helpers/cp932-encoder');
  const garble = (text) => decodeCsvBytes(encodeCp932(text)).text;

  console.log('==== 网银账单 · 原始账单为CP932 编码 e2e 集成验证 ====');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-cp932-'));
  const [userData, documents, exchange, sources] = ['userData', 'documents', 'exchange', 'sources'].map((name) => path.join(temp, name));
  const storageRoot = path.join(documents, STORAGE_DIR_NAME);
  [userData, storageRoot, sources, path.join(exchange, 'inbox'), path.join(exchange, 'outbox')]
    .forEach((directory) => fs.mkdirSync(directory, { recursive: true }));
  const write = (name, bytes) => {
    const filePath = path.join(sources, name);
    fs.writeFileSync(filePath, bytes);
    return filePath;
  };
  const detailRows = (filePath) => {
    const workbook = XLSX.readFile(filePath, { raw: true });
    const [header, ...rows] = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, raw: true, defval: '' });
    return rows.map((row) => Object.fromEntries(header.map((name, index) => [name, row[index]])));
  };
  const sum = (rows, column) => rows.reduce((total, row) => total + Number(row[column] || 0), 0);

  try {
    // ===== 账单：800 笔入账分在两天；交易明细 3 笔 = 1 笔手续费 + 两天的入账合计（按支出映射，会把余额抵掉） =====
    const income = Array.from({ length: 800 }, (_unused, index) => [
      DAYS[index < 400 ? 0 : 1], 100 + index, '', 1, `振込 ﾃｽﾄｼｮｳｼﾞ${String(index).padStart(4, '0')}`, `00${1234567890123456n + BigInt(index)}`, '㈱髙橋商事'
    ]);
    const totalOf = (day) => income.filter((row) => row[0] === day).reduce((total, row) => total + row[1], 0);
    const activity = [
      [DAYS[0], '', 5000, 1, '振込手数料', '000001', ''],
      ...DAYS.map((day, index) => [day, '', totalOf(day), 1, TOTAL_TEXT, `00000${index + 2}`, ''])
    ];
    const incomeTotal = totalOf(DAYS[0]) + totalOf(DAYS[1]);
    // 账号写在表头上方，由软件识别（模板包不带固定的账号）
    const sheet = (rows, headers = HEADERS, account = A.JP) => [['口座番号', account], headers, ...rows];
    const later = (day) => sheet([[day, 7, '', 1, '振込', '0000009', ''], [day, '', 7, 1, TOTAL_TEXT, '0000010', '']]);
    // 半角片假名 ﾅｼ 按 UTF-8 恰好是一个正常的字（ż），没有读不出的字
    const KANA = 'ﾅｼ';
    const broken = Buffer.concat([
      encodeCp932(toCsvText(sheet(activity))), encodeCp932('20261205,1,,1,'), Buffer.from([0x81, 0x39]), encodeCp932(',9,\r\n')
    ]);
    const files = {
      // 建模板用：第一行就是表头
      template: write('template.csv', encodeCp932Csv([HEADERS, ...activity])),
      income: write('1-SCB-income.csv', encodeCp932Csv(sheet(income))),
      activity: write('2-SCB-activity.csv', encodeCp932Csv(sheet(activity))),
      broken: write('broken.csv', broken),
      kana: write('kana.csv', encodeCp932Csv(sheet([['20261203', '', 9, 1, KANA, '0000011', '']]))),
      utf8: write('utf8.csv', Buffer.from(toCsvText(later('20261203')))),
      afterBundle: write('after-bundle.csv', encodeCp932Csv(later('20261204'))),
      other: write('other.csv', Buffer.from('A,B\r\n1,2\r\n')),
      us: write('us.csv', Buffer.from(toCsvText(sheet([['2026-12-01', 3, '', 'r1']], US_HEADERS, A.US)))),
      type: write('type.csv', encodeCp932Csv(sheet([
        ['20261201', '±', 1, '繰越'], ['20261201', 'ﾃｽｳﾘｮｳ', 1200, '手数料'], ['20261201', '入金', 4500, 'ﾂｱｰ代金'], ['20261201', '出金', 400, '振込']
      ], TYPE_HEADERS, A.TYPE))),
      month: write('month.csv', encodeCp932Csv(sheet([['20261201', '', 500, 'OK'], ['20261201', '', 500, KANA]], MONTH_HEADERS, A.MONTH))),
      same: write('same.csv', encodeCp932Csv(sheet([['20261201', 900, 100, '振込']], SAME_HEADERS, A.SAME)))
    };

    // ===== 主库：另两家银行的模板直接写入；日本这家的模板走界面同一接口导入 =====
    const database = new AppDatabase(path.join(userData, 'tool-data.sqlite'));
    database.init();
    const map = (templateField, mappedField) => ({ templateField, mappedField, mappedFields: [] });
    const mappingsOf = ([date, credit, debit, text], currency, extra = []) => [
      map('BillDate', date), map('MerchantId', '__FIXED__:__MULTI_BIG_ACCOUNT__'), map('Currency', `__FIXED__:${currency}`),
      map('Credit Amount', credit), map('Debit Amount', debit), map('Balance', '通过发生额计算'), map('Transaction Description', text), ...extra
    ];
    const addTemplate = (name, headers, mappings, { amountSplitRules = null, ...options } = {}) => {
      const id = database.upsertTemplate({ name, sourceFileName: `${name}.csv`, headers }).id;
      database.saveMappings(id, mappings, [], [], undefined, amountSplitRules, options);
      return id;
    };
    const ruleOf = (field, op, value) => [{ seq: 1, conditions: [{ field, op, value }] }];
    // 以前建的乱码模板，没有勾选
    const oldHeaders = OLD_HEADERS.map(garble);
    const oldId = addTemplate('DB-JP', oldHeaders, mappingsOf(oldHeaders, 'JPY'));
    addTemplate('HSBC-US', US_HEADERS, mappingsOf(US_HEADERS, 'USD'));
    // 只取同一份账单前几列的乱码模板，收入、支出两列对调：日文模板用不了时，不能改用它生成
    const shortHeaders = HEADERS.slice(0, 4).map(garble);
    addTemplate('MUFG-JP', shortHeaders, mappingsOf([0, 2, 1, 3].map((index) => shortHeaders[index]), 'JPY'));
    // 支出的正则里「出金」已改成正常日文，「ﾃｽ」还是照着乱码填的 ý；过滤规则的 ± 是账单里真有的字（備考列的 ﾂｱｰ 按 UTF-8 也读成 ±）
    const typeRules = (debitValue) => [['Credit Amount', '入金'], ['Debit Amount', debitValue]].map(([targetField, conditionValue]) => (
      { targetField, conditionField: '種別', conditionValue, mappedField: '金額' }));
    const typeMappings = mappingsOf(['取引日', '', '', '備考'], 'JPY', [map('按字段区分发生额', '是'), map('过滤账单', '是'), map(FIELD, '是')]);
    const typeId = addTemplate('UBS-JP', TYPE_HEADERS, typeMappings, {
      amountSplitRules: typeRules(`/出金|^${garble('ﾃｽ')}/`), preprocessRowFilterRules: ruleOf('種別', '不等于', '±')
    });
    // 同一家银行：以前建的乱码模板（列都是固定的）与已勾选、有变动列的模板，过滤规则都填正常的 ﾅｼ
    const monthOptions = (header) => ({ preprocessRowFilterRules: ruleOf(header, '不包含', KANA) });
    const oldMonth = MONTH_HEADERS.map(garble);
    const oldMonthId = addTemplate('BNP-JP', oldMonth, mappingsOf([oldMonth[0], oldMonth[2], '', oldMonth[3]], 'JPY', [map('过滤账单', '是')]), monthOptions(oldMonth[3]));
    const monthId = addTemplate('BNP-SG', MONTH_HEADERS, mappingsOf(['取引日', '振込金額', '', '摘要'], 'JPY', [map('过滤账单', '是'), map(FIELD, '是')]), {
      ...monthOptions('摘要'), variableHeaderConfig: { enabled: true, fields: [{ header: '202612', slot: 1 }] }
    });
    // 支出取右边的「Amount」，左边的「Amount　」改正后与它同名
    const same = SAME_HEADERS.map(garble);
    const sameId = addTemplate('HSBC-JP', same, mappingsOf([same[0], '', same[2], same[3]], 'JPY', [map(FIELD, '是')]));
    database.replaceAutomationInstitutionBindings([
      { institutionCode: 'DB', ownerKind: 'template', ownerId: oldId }, { institutionCode: 'BNP', ownerKind: 'template', ownerId: oldMonthId }
    ]);
    database.close();

    const accountHeaders = [...SOURCE_DEFINITIONS[SOURCE_TYPES.BANK_ACCOUNT].headers];
    const accountBook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(accountBook, XLSX.utils.aoa_to_sheet([accountHeaders, ...[
      ['SCB', 'JP', A.JP, 'JPY'], ['DB', 'JP', A.OLD, 'JPY'], ['HSBC', 'US', A.US, 'USD'],
      ['UBS', 'JP', A.TYPE, 'JPY'], ['BNP', 'SG', A.MONTH, 'JPY'], ['BNP', 'JP', A.OLD_MONTH, 'JPY'], ['HSBC', 'JP', A.SAME, 'JPY']
    ].map(([bankName, location, account, currency]) => accountHeaders.map((header) => ({
      '银行/通道简称': bankName, 开户地: location, 银行账号: account, 币种: currency, 账户性质: '客资', 账户状态: '正常', 是否参与对账: '是'
    })[header] ?? ''))]), 'Sheet1');
    const accountFile = path.join(sources, '银行账户信息.xlsx');
    XLSX.writeFile(accountBook, accountFile);
    [
      ['SCB-JP', A.JP, 'JPY'], ['DB-JP', A.OLD, 'JPY'], ['HSBC-US', A.US, 'USD'], ['UBS-JP', A.TYPE, 'JPY'], ['BNP-SG', A.MONTH, 'JPY'], ['HSBC-JP', A.SAME, 'JPY']
    ].forEach(([templateName, merchantId, currency]) => upsertBalanceSeedRecord(storageRoot, {
      templateName, merchantId, currency, billDate: '2026-11-30', endBalance: 10000, generationMethod: '人工录入', overwrite: true
    }));

    // ===== Billflow 任务 =====
    const stageTask = (folder, institutionCode, date, name, bytes) => {
      const directory = path.join(exchange, 'inbox', folder);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, name), bytes);
      const day = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`;
      fs.writeFileSync(path.join(directory, 'request.json'), JSON.stringify({
        version: 1, taskId: `task-${folder}`, folder, institutionCode, institutionName: institutionCode, billType: 'B',
        startDate: day, endDate: day, createdAt: '2026-12-08T07:15:00.000Z',
        files: [{ name, billType: 'TRANSACTION', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), rows: 1 }]
      }));
      return folder;
    };
    const tasks = {
      ticked: stageTask('2026-12-05_SCB_ok', 'SCB', '20261205', 'bill.csv', encodeCp932Csv(later('20261205'))),
      broken: stageTask('2026-12-06_SCB_broken', 'SCB', '20261206', 'bill.csv', broken),
      unticked: stageTask('2026-12-01_DB_old', 'DB', '20261201', 'old.csv', encodeCp932Csv(sheet([['20261201', 5, '', '振込']], OLD_HEADERS, A.OLD))),
      ambiguous: stageTask('2026-12-01_BNP_month', 'BNP', '20261201', 'month.csv', fs.readFileSync(files.month))
    };

    const run = (id, file, templateId) => [{ op: 'import', id, files: [].concat(file), templateId }, { op: 'tree', id: `${id}Tree` }];
    const jpId = { $ref: 'created.template.id' };
    // 界面从模板列名里选字段：乱码列名直接取自主进程返回的模板
    const column = (index) => ({ $ref: `before.template.headers.${index}` });
    const saveJp = (id, columns, rules, ticked) => ({ op: 'call', id, api: 'templates.saveMappings', args: [{
      templateId: jpId, bigAccounts: [], fixedAssignments: [], dateFormat: 'auto', preprocessRowFilterRules: rules,
      mappings: mappingsOf([columns(0), columns(1), columns(2), columns(4)], 'JPY', [
        map('ChannelOrderNo', columns(5)), map('过滤账单', '是'), ...(ticked ? [map(FIELD, '是')] : [])
      ])
    }] });
    const cleanColumn = (index) => HEADERS[index];
    const cleanRule = ruleOf(HEADERS[4], '不包含', TOTAL_TEXT);
    const ops = [
      { op: 'files', files: [accountFile] },
      { op: 'call', id: 'pick', api: 'bankAccounts.pickImportFile', args: [] },
      { op: 'call', id: 'prepare', api: 'bankAccounts.prepareImport', args: [{ filePath: accountFile }] },
      { op: 'call', id: 'commit', api: 'bankAccounts.commitImport', args: [{ importToken: { $ref: 'prepare.importToken' } }] },
      // 导入模板 → 没有勾选时制作账单
      { op: 'files', files: [files.template] },
      { op: 'call', id: 'prepared', api: 'templates.prepareImport', args: [] },
      { op: 'call', id: 'created', api: 'templates.importTemplate', args: [{ importToken: { $ref: 'prepared.importToken' }, bankName: 'SCB', region: 'JP' }] },
      { op: 'call', id: 'before', api: 'templates.getMappings', args: [jpId] },
      saveJp('savedPlain', column, ruleOf(column(4), '不包含', TOTAL_TEXT), false),
      ...run('unticked', [files.income, files.activity], jpId),
      // 勾选：改正列名以前拦下
      saveJp('savedTicked', column, ruleOf(column(4), '不包含', TOTAL_TEXT), true),
      ...run('stale', files.activity, jpId), ...run('staleByName', files.activity, '__FILENAME_MAPPING__'),
      // 改正列名：选错文件时说明，选对时给出对照
      { op: 'files', files: [files.other] },
      { op: 'call', id: 'wrongFile', api: 'templates.previewHeaderUpdate', args: [jpId] },
      { op: 'files', files: [files.income] },
      { op: 'call', id: 'preview', api: 'templates.previewHeaderUpdate', args: [jpId] },
      { op: 'call', id: 'fixed', api: 'templates.updateHeaders', args: [{
        templateId: jpId, expectedHeaders: { $ref: 'preview.expectedHeaders' }, headers: { $ref: 'preview.headers' },
        sourceFileName: { $ref: 'preview.sourceFileName' }, encodingFix: true
      }] },
      { op: 'call', id: 'after', api: 'templates.getMappings', args: [jpId] },
      // 同样两份文件重新制作：不用先删掉按乱码模板算出的余额
      ...run('ticked', [files.income, files.activity], jpId),
      // 条件值是乱码：拒绝生成
      saveJp('savedGarbledRule', cleanColumn, ruleOf(HEADERS[4], '不包含', garble(TOTAL_TEXT)), true),
      ...run('garbledRule', files.activity, jpId),
      saveJp('savedKanaRule', cleanColumn, ruleOf(HEADERS[4], '不包含', garble(KANA)), true),
      ...run('kanaRule', files.kana, jpId),
      saveJp('savedAgain', cleanColumn, cleanRule, true),
      // 一个字读不出、改用 UTF-8、其他银行的 csv
      ...run('broken', files.broken, jpId), ...run('brokenByName', files.broken, '__FILENAME_MAPPING__'),
      ...run('utf8', files.utf8, '__FILENAME_MAPPING__'), ...run('us', files.us, '__FILENAME_MAPPING__'),
      // 正则里混有正常日文的乱码；改正后重新制作
      ...run('mixedRegex', files.type, typeId),
      { op: 'call', id: 'savedRegex', api: 'templates.saveAmountSplitRules', args: [{ templateId: typeId, rules: typeRules('/出金|^ﾃｽ/') }] },
      ...run('fixedRegex', files.type, typeId),
      // 旧的乱码模板与已勾选的模板对上同一份账单：不自动选；手动选模板可以制作
      ...run('ambiguous', files.month, '__FILENAME_MAPPING__'), ...run('chosen', files.month, monthId),
      // 两列改正后同名
      { op: 'files', files: [files.same] },
      { op: 'call', id: 'samePreview', api: 'templates.previewHeaderUpdate', args: [sameId] },
      { op: 'call', id: 'sameFixed', api: 'templates.updateHeaders', args: [{
        templateId: sameId, expectedHeaders: { $ref: 'samePreview.expectedHeaders' }, headers: { $ref: 'samePreview.headers' },
        sourceFileName: { $ref: 'samePreview.sourceFileName' }, encodingFix: true
      }] },
      ...run('sameColumns', files.same, sameId),
      // 同一家银行的 csv 再导入成新模板
      { op: 'files', files: [files.template] },
      { op: 'call', id: 'duplicate', api: 'templates.prepareImport', args: [] },
      // 模板包：导出 → 删除模板 → 导入
      { op: 'call', id: 'bundle', api: 'templates.exportBundle', args: [null] },
      { op: 'call', id: 'deleted', api: 'templates.deleteTemplate', args: [jpId] },
      { op: 'files', files: [path.join(documents, 'templates-bundle.json')] },
      { op: 'call', id: 'restored', api: 'templates.importBundle', args: [] },
      ...run('afterBundle', files.afterBundle, '__FILENAME_MAPPING__'),
      // 另一台电脑自己建的同名模板（这里用删掉以后重新导入来代替）：覆盖它须先确认
      { op: 'find', id: 'bundled', templateName: 'SCB-JP' },
      { op: 'call', id: 'deletedAgain', api: 'templates.deleteTemplate', args: [{ $ref: 'bundled.id' }] },
      { op: 'files', files: [files.template] },
      { op: 'call', id: 'preparedAgain', api: 'templates.prepareImport', args: [] },
      { op: 'call', id: 'recreated', api: 'templates.importTemplate', args: [{ importToken: { $ref: 'preparedAgain.importToken' }, bankName: 'SCB', region: 'JP' }] },
      { op: 'files', files: [path.join(documents, 'templates-bundle.json')] },
      { op: 'answer', refuse: true },
      { op: 'call', id: 'refused', api: 'templates.importBundle', args: [] },
      { op: 'dialogs', id: 'overwriteDialogs' },
      { op: 'find', id: 'afterRefused', templateName: 'SCB-JP' },
      { op: 'answer', refuse: false },
      { op: 'call', id: 'overwritten', api: 'templates.importBundle', args: [] },
      { op: 'find', id: 'afterOverwritten', templateName: 'SCB-JP' },
      // 本机改过名的：确认框列的是本机的名称
      { op: 'call', id: 'renamed', api: 'templates.rename', args: [{ templateId: { $ref: 'afterOverwritten.id' }, name: 'SCB-SG' }] },
      { op: 'answer', refuse: true },
      { op: 'call', id: 'refusedRenamed', api: 'templates.importBundle', args: [] },
      { op: 'dialogs', id: 'renamedDialogs' },
      { op: 'call', id: 'renamedBack', api: 'templates.rename', args: [{ templateId: { $ref: 'afterOverwritten.id' }, name: 'SCB-JP' }] },
      { op: 'answer', refuse: false },
      // Billflow
      { op: 'bind', institutionCode: 'SCB', templateName: 'SCB-JP' },
      { op: 'call', id: 'enable', api: 'automation.setEnabled', args: [true] },
      ...Object.values(tasks).map((folder) => ({ op: 'deliver', folder })),
      { op: 'tree', id: 'final' }
    ];

    const child = spawnSync(require('electron'), [__filename], {
      cwd: root, encoding: 'utf8', timeout: 240000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env, STATEMENT_CP932_CHILD: '1', STATEMENT_CP932_OPS: JSON.stringify(ops),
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
    if (process.env.STATEMENT_CP932_DEBUG) console.log(JSON.stringify(state, null, 1));
    const newDetails = (id) => state[`${id}Tree`].details;
    const detailsOf = (id) => newDetails(id).flatMap(detailRows);
    const balanceOf = (tree, merchantId, billDate) => (state[tree].seeds.find((item) => item[0] === merchantId && item[1] === billDate) || [])[2];
    const failure = (id) => [state[id].status, state[id].errorCode, newDetails(id)];

    // ===== 从 csv 导入模板，没有勾选 =====
    equal([state.prepared.status, state.created.status], ['ready', 'success'], `导入模板 ${state.prepared.message || ''}${state.created.message || ''}`);
    check(state.created.message.includes(`勾选「${FIELD}」并保存`), '导入成功后提示去勾选', state.created.message);
    equal(state.before.template.headers, HEADERS.map(garble), '列名按 UTF-8 读成乱码');
    equal([state.savedPlain.status, Boolean(state.savedPlain.headerEncodingFixNeeded)], ['success', false], `没有勾选时照常保存 ${state.savedPlain.message || ''}`);
    const untickedRows = detailsOf('unticked');
    equal([state.unticked.status, untickedRows.length], ['warning', 803], `没有勾选：照常生成，合计没有过滤 ${state.unticked.message || ''}`);
    check(/2份文件有读不出的文字/.test(state.unticked.message), '没有勾选：状态栏有提示', state.unticked.message);
    equal(balanceOf('untickedTree', A.JP, '2026-12-02'), 10000 - 5000, '没有勾选：两笔合计按支出算，余额少了全部入账');

    // ===== 勾选以后、改正列名以前 =====
    equal([state.savedTicked.status, state.savedTicked.headerEncodingFixNeeded], ['success', true], `勾选后保存，界面据此提示改正列名 ${state.savedTicked.message || ''}`);
    ['stale', 'staleByName'].forEach((id) => {
      equal(failure(id), ['error', 'TEMPLATE_HEADERS_ENCODING_STALE', []], `${id}：列名还是乱码时不生成`);
      check(/点【更新】.*改正列名/.test(state[id].message), '写明到哪里改正', state[id].message);
    });

    // ===== 改正列名 =====
    check(state.wrongFile.status === 'success' && !state.wrongFile.encodingFix && /不能自动改正/.test(state.wrongFile.encodingFixMissingNote), '选了别的文件：说明不能自动改正', state.wrongFile);
    equal([state.preview.status, state.preview.headers, state.preview.affectedMappings, state.preview.activeStaleCount], ['success', HEADERS, [], 0], '预览：列名正确，没有失效的映射');
    equal(state.preview.encodingFix.renames.map(({ to, column: position }) => [position, to]), HEADERS.slice(0, 6).map((name, index) => [index + 1, name]), '预览：乱码与正确列名的对照');
    check(state.preview.encodingFix.notes.some((note) => /第 1、7 列的乱码相同.*「取引日」「相手先」/.test(note)), '预览：两列乱码相同，请用户核对', state.preview.encodingFix.notes);
    equal([state.fixed.status, state.fixed.activeStaleCount], ['success', 0], `改正列名 ${state.fixed.message || ''}`);
    check(/6 个乱码列名已改正，映射关系已保留/.test(state.fixed.message), '改正结果', state.fixed.message);
    equal(state.after.template.headers, HEADERS, '模板列名已改正');
    const mappingOf = (field) => state.after.mappings.find((item) => item.templateField === field)?.mappedField;
    equal(['BillDate', 'Credit Amount', 'Debit Amount', 'Transaction Description', 'ChannelOrderNo', FIELD].map(mappingOf), [HEADERS[0], HEADERS[1], HEADERS[2], HEADERS[4], HEADERS[5], '是'], '映射跟着改正，不用重新配置');
    equal(state.after.template.preprocessRowFilterRules, cleanRule, '过滤规则的字段跟着改正');

    // ===== 同样两份文件重新制作 =====
    const tickedRows = detailsOf('ticked');
    equal([state.ticked.status, tickedRows.length], ['success', 801], `勾选后：过滤 2 笔合计 ${state.ticked.message || ''}`);
    check(!/读不出/.test(state.ticked.message), '勾选后没有读不出的文字', state.ticked.message);
    equal([sum(tickedRows, 'Credit Amount'), sum(tickedRows, 'Debit Amount')], [incomeTotal, 5000], '收入、支出合计');
    equal([balanceOf('tickedTree', A.JP, '2026-12-01'), balanceOf('tickedTree', A.JP, '2026-12-02')], [10000 + totalOf(DAYS[0]) - 5000, 10000 + incomeTotal - 5000], '余额相符，以前算错的两天已改正');
    equal(tickedRows.filter((row) => row['Transaction Description'] === TOTAL_TEXT).length, 0, '合计不在明细里');
    // 逐笔与原始账单核对：金额、摘要、带前导零的长数字
    const keyOf = (credit, text, orderNo) => JSON.stringify([Number(credit || 0), text, orderNo]);
    equal(tickedRows.filter((row) => row['Credit Amount']).map((row) => keyOf(row['Credit Amount'], row['Transaction Description'], row.ChannelOrderNo)).sort(),
      income.map((row) => keyOf(row[1], row[4], row[5])).sort(), '800 笔入账逐笔相符，日文、前导零与长数字不变');

    // ===== 拦截与兼容 =====
    equal([state.savedGarbledRule.status, state.savedAgain.status], ['success', 'success'], `保存规则 ${state.savedGarbledRule.message || ''}`);
    equal(failure('garbledRule'), ['error', 'TEMPLATE_RULE_VALUE_GARBLED', []], '条件值是乱码：拒绝生成');
    equal([garble(KANA), state.savedKanaRule.status], ['ż', 'success'], `条件值是乱码、但没有读不出的字：照常保存 ${state.savedKanaRule.message || ''}`);
    equal(failure('kanaRule'), ['error', 'TEMPLATE_RULE_VALUE_GARBLED', []], `条件值是乱码、但没有读不出的字：对着账单看出来，拒绝生成 ${state.kanaRule.message || ''}`);
    check((state.kanaRule.detailLines || []).some((detail) => detail.includes(`账单里是「${KANA}」，见第 3 行`)), '写明是哪条规则、正确的文字和位置', state.kanaRule);
    ['broken', 'brokenByName'].forEach((id) => {
      equal(failure(id), ['error', 'SOURCE_TEXT_UNDECODABLE', []], `${id}：有一个字读不出，整份拒绝`);
      check(state[id].message.includes('「broken.csv」第 6 行有按 CP932 读不出的文字'), '写明第几行', state[id].message);
    });
    equal([state.utf8.status, detailsOf('utf8').map((row) => [row['Credit Amount'], row['Transaction Description']])], ['success', [[7, '振込']]], `银行改用 UTF-8：不用取消勾选，过滤照常 ${state.utf8.message || ''}`);
    equal([state.us.status, detailsOf('us').map((row) => [row['Credit Amount'], row['Transaction Description']])], ['success', [[3, 'r1']]], `其他银行的 csv 不受影响 ${state.us.message || ''}`);
    check(!/读不出/.test(state.us.message), '其他银行的 csv 没有多余的提示', state.us.message);
    // ===== 条件值看不出是乱码 =====
    equal([garble('ﾃｽ'), garble('ﾂｱ'), ...failure('mixedRegex')], ['ý', '±', 'error', 'TEMPLATE_RULE_VALUE_GARBLED', []], `正则里混有正常日文的乱码：拒绝生成 ${state.mixedRegex.message || ''}`);
    equal((state.mixedRegex.detailLines || []).slice(1), ['按字段区分发生额 · Debit Amount 判断字段值 ← /出金|^ý/（账单里是「ﾃｽ」，见第 4 行）'],
      '只列出确实是乱码的一处：± 是账单里真有的字');
    const amountsOf = (id) => detailsOf(id).map((row) => [Number(row['Credit Amount'] || 0), Number(row['Debit Amount'] || 0), row['Transaction Description']]);
    equal([state.savedRegex.status, state.fixedRegex.status, amountsOf('fixedRegex')],
      ['success', 'success', [[0, 1200, '手数料'], [4500, 0, 'ﾂｱｰ代金'], [0, 400, '振込']]], `改正后收入、支出各归各的，± 那一行照规则过滤 ${state.fixedRegex.message || ''}`);

    // ===== 旧的乱码模板与已勾选的模板 =====
    equal(failure('ambiguous'), ['error', 'FILENAME_MAPPING_AMBIGUOUS', []], `不自动选旧的乱码模板 ${state.ambiguous.message || ''}`);
    const listsBoth = (message) => ['BNP-JP', 'BNP-SG'].every((name) => message.includes(name));
    check(listsBoth(state.ambiguous.message), '列出两个模板，由用户选', state.ambiguous.message);
    equal([state.chosen.status, amountsOf('chosen')], ['success', [[500, 0, 'OK']]], `手动选已勾选的模板：过滤照常 ${state.chosen.message || ''}`);

    // ===== 两列改正后同名 =====
    equal([state.samePreview.headers, state.samePreview.activeStaleCount, state.samePreview.affectedMappings.some((line) => line.includes('Amount（第 3 列）'))],
      [['取引日', 'Amount', 'Amount', '摘要'], 1, true], `预览：取右边那一列的映射要改选 ${JSON.stringify(state.samePreview.affectedMappings)}`);
    equal([state.sameFixed.status, state.sameFixed.activeStaleCount], ['success', 1], `改正列名 ${state.sameFixed.message || ''}`);
    equal(failure('sameColumns'), ['error', 'TEMPLATE_MAPPING_FIELD_MISSING', []], `改选以前不生成，不会悄悄取左边那一列 ${state.sameColumns.message || ''}`);

    check(state.duplicate.status === 'error' && state.duplicate.message.includes('与已有模板「SCB-JP」完全相同'), '同一家银行的 csv 不再导入成新的乱码模板', state.duplicate);

    // ===== 模板包 =====
    equal(state.bundle.status, 'success', `导出模板文件 ${state.bundle.message || ''}`);
    const bundle = JSON.parse(fs.readFileSync(path.join(documents, 'templates-bundle.json'), 'utf8'));
    equal([bundle.bundleVersion, bundle.templates.find((item) => item.name === 'SCB-JP').headers], [20, HEADERS], '模板包写 v20，列名正常');
    equal([state.deleted.status, state.restored.status], ['success', 'success'], `删除后重新导入 ${state.deleted.message || ''}${state.restored.message || ''}`);
    equal([state.afterBundle.status, detailsOf('afterBundle').map((row) => [row['Credit Amount'], row['Transaction Description']])], ['success', [[7, '振込']]],
      `重新导入的模板带着勾选与规则 ${state.afterBundle.message || ''}`);
    const shape = (id) => [state[id].headers, Boolean(state[id].sourceCp932Enabled)];
    equal([state.deletedAgain.status, state.recreated.status, state.refused.status], ['success', 'success', 'cancelled'], `重新建出同名模板、覆盖时选取消 ${state.recreated.message || ''}`);
    check(state.overwriteDialogs.length === 1 && state.overwriteDialogs[0].includes('• SCB-JP'), '导入模板包：确认框列出要覆盖的同名模板', state.overwriteDialogs);
    equal(shape('afterRefused'), [HEADERS.map(garble), false], '选取消：同名模板不变');
    // HSBC-JP 的映射还没有改选，与其他有失效映射的模板一样跳过
    equal([state.overwritten.status, state.overwritten.message.includes(`新增0，更新${bundle.templates.length - 1}，跳过1`), ...shape('afterOverwritten')], ['success', true, HEADERS, true], `确认后覆盖，计为更新 ${state.overwritten.message}`);

    equal([state.renamed.status, state.refusedRenamed.status, state.renamedBack.status], ['success', 'cancelled', 'success'], `本机改名后再导入、选取消 ${state.renamed.message || ''}${state.renamedBack.message || ''}`);
    check(state.renamedDialogs.length === 1 && state.renamedDialogs[0].includes('• SCB-SG（导入后改名为 SCB-JP）'), '确认框列的是本机的名称', state.renamedDialogs);

    // ===== Billflow =====
    const outbox = (folder, name = '') => path.join(exchange, 'outbox', folder, name);
    const readResult = (folder) => JSON.parse(fs.readFileSync(outbox(folder, 'result.json'), 'utf8'));
    const delivered = (folder) => readResult(folder).files.filter((file) => file.billType === 'TRANSACTION').flatMap((file) => detailRows(outbox(folder, file.name)));
    const ok = readResult(tasks.ticked);
    equal([ok.status, ok.status === 'ok' && delivered(tasks.ticked).map((row) => [row['Credit Amount'], row['Transaction Description']])], ['ok', [[7, '振込']]], `Billflow：过滤生效 ${ok.message || ''}`);
    const old = readResult(tasks.unticked);
    equal([old.status, old.status === 'ok' && delivered(tasks.unticked).map((row) => row['Transaction Description'])], ['ok', [garble('振込')]], `Billflow：没有勾选的模板照常交付 ${old.message || ''}`);
    const failed = readResult(tasks.broken);
    equal([failed.status, fs.readdirSync(outbox(tasks.broken))], ['error', ['result.json']], 'Billflow：有一个字读不出，任务失败且没有产物');
    check(/第 6 行有按 CP932 读不出的文字/.test(failed.message), 'Billflow：回执写明原因', failed.message);
    const unsure = readResult(tasks.ambiguous);
    equal([unsure.status, fs.readdirSync(outbox(tasks.ambiguous)), listsBoth(unsure.message)], ['error', ['result.json'], true], `Billflow：不自动选旧的乱码模板 ${unsure.message || ''}`);
    const logText = (directory) => listFiles(path.join(storageRoot, directory)).filter((file) => /\.(log|txt)$/.test(file)).map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    check(/有读不出的文字的文件.*1 条/.test(logText('automation')), 'Billflow：没有勾选的模板，任务日志写明有读不出的文字');
    check(/列名改正（原始账单为CP932 编码）/.test(logText('logs')), '活动日志记下列名改正');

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
  const seedFiles = () => listFiles(path.join(storageRoot, 'balance-seeds')).filter((file) => file.endsWith('.json'));
  const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const seenExports = new Map();
  let openPaths = [];
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: openPaths });
  // 重复导入同一份文件、导入模板文件的确认框：记下内容，选继续，refuse 时选取消（各框的按钮顺序不同）
  let refuse = false;
  const dialogs = [];
  dialog.showMessageBox = async (...args) => {
    const { message, detail = '', buttons } = args.at(-1);
    dialogs.push(`${message}\n${detail}`);
    return { response: buttons.findIndex((label) => /取消/.test(label) === refuse) };
  };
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
      const call = (api, args) => web.executeJavaScript(`(async () => window.desktopApi.${api}(...${JSON.stringify(resolveRefs(args))}))()`);
      const resultFile = (folder) => path.join(exchange, 'outbox', folder, 'result.json');
      const handlers = {
        files: async ({ files }) => { openPaths = files; },
        answer: async ({ refuse: next }) => { refuse = next; dialogs.length = 0; },
        dialogs: async ({ id }) => { state[id] = dialogs.splice(0); },
        find: async ({ id, templateName }) => { state[id] = (await call('templates.list', [])).find((item) => item.name === templateName); },
        call: async ({ id, api, args }) => { state[id] = await call(api, args); },
        import: async ({ id, files, templateId }) => {
          openPaths = files;
          state[id] = await call('files.importFile', [templateId]);
        },
        // 这一步新写出的明细（合并前）：重新制作会覆盖同名文件，当场复制一份
        tree: async ({ id }) => {
          const details = listFiles(path.join(storageRoot, 'exports')).filter((file) => {
            const content = fs.readFileSync(file).toString('base64');
            const changed = seenExports.get(file) !== content;
            seenExports.set(file, content);
            return changed && /COMMON/.test(path.basename(file));
          }).map((file, index) => {
            const copied = path.join(process.env.APP_DOCUMENTS_DIR, `${id}-${index}${path.extname(file)}`);
            fs.copyFileSync(file, copied);
            return copied;
          });
          state[id] = { details, seeds: seedFiles().flatMap(readJson).map((record) => [record.merchantId, record.billDate, record.endBalance]) };
        },
        // 模板包导入的模板编号是新的，按名称找到再设置 Billflow 的银行对照
        bind: async ({ institutionCode, templateName }) => {
          const { bindings } = await call('automation.listBindings', []);
          await handlers.find({ id: 'owner', templateName });
          state.bound = await call('automation.saveBindings', [{ bindings: [
            ...bindings.map((item) => ({ institutionCode: item.institutionCode, ownerKind: item.ownerKind, ownerId: item.ownerId })),
            { institutionCode, ownerKind: 'template', ownerId: state.owner.id }
          ] }]);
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
        for (const step of JSON.parse(process.env.STATEMENT_CP932_OPS)) await handlers[step.op](step);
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

if (process.env.STATEMENT_CP932_CHILD === '1') child();
else {
  try {
    parent();
  } catch (error) {
    console.error('FAILURES', error.stack || error);
    process.exitCode = 1;
  }
}
