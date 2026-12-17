// Billflow 自动化对接 e2e 集成验证（v3.2.25，spec：changes/v3.2.25/feat/billflow-automation/spec.md）
//   在真实应用（Main + Preload + Renderer）里验证：父进程用真实主库预置渠道、模板、银行对照、余额与余额附加值，
//   把任务投到临时交换目录的 inbox；子进程启动应用，经渲染层 IPC 勾选「启用」，等自动化把结果写到 outbox。
//   覆盖：
//     - 未勾选时不处理；勾选后按任务文件夹名顺序串行处理；取消后停止；
//     - B 类（明细 + 余额）、D 类（只出余额，逐日结转）、A 类（银行余额账单校验：一致、新账号补入、不一致整体回滚）；
//     - 一个银行对两个渠道、只有一个渠道有文件：另一个渠道照样结转，余额合并为一份；
//     - 余额附加值口径：结转记录扣回附加值后与银行原值一致；
//     - 重复账单自动去重；缺上一日余额、断档、日期超出任务区间、C 类、未配置的银行、范围外的文件、SHA-256 不符 → error 且无写入；
//     - 重新投递：内容相同只重写回执；内容不同先撤回上一次写入的余额再重新生成（上次有交易、这次没有的账号改为结转）；
//     - 界面状态不变：自动化前界面导入的会话，在自动化之后仍可导出同一份明细，exports/ 没有新增文件；
//     - 日志与回执不含完整账号。
//   协议解析、幂等判定、结转计算、任务执行器等的边界由 tests/unit/main-process/billflow-automation/ 覆盖。
//
// 用法：node scripts/integration/billflow-automation.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..');
const PREFIX = 'BILLFLOW_AUTOMATION_RESULT=';
const STORAGE_DIR_NAME = '网银账单生成小助手';
const CH1 = '自动行-甲';
const CH2 = '自动行-乙';
const CH3 = '他行-丙';
const BANK = '自动行';
const D1_HEADERS = ['交易日期', '账号', '币种', '收入', '支出', '余额'];
const D2_HEADERS = ['记账日', '账户号', '货币', '贷方', '借方', '摘要'];
const D3_HEADERS = ['发生日', '户口', '币', '入账', '出账'];
const BALANCE_HEADERS = ['日期', '账户', '币别', '日终余额'];
// 账号用长数字串：用来确认日志与回执里不出现完整账号
const A1 = '6222020000000001';
const A2 = '6222020000000002';
const A3 = '6222020000000003';
const A9 = '6222020000000009';
const B1 = '6333030000000001';
const C1 = '6444040000000001';
const ACCOUNTS = [A1, A2, A3, A9, B1, C1];

const T = {
  b1121: '2026-11-21_AUTO_aaaaaa01_090000',
  d1122: '2026-11-22_AUTO_aaaaaa02_090000',
  b1123: '2026-11-23_AUTO_aaaaaa03_090000',
  a1124: '2026-11-24_AUTO_aaaaaa04_090000',
  a1125Mismatch: '2026-11-25_AUTO_aaaaaa05_090000',
  b1125: '2026-11-25_AUTO_aaaaaa06_100000',
  c1125: '2026-11-25_AUTO_aaaaaa07_110000',
  unbound: '2026-11-25_NOBIND_aaaaaa08_120000',
  outOfScope: '2026-11-25_AUTO_aaaaaa09_130000',
  shaMismatch: '2026-11-25_AUTO_aaaaaa10_140000',
  b1126Duplicate: '2026-11-26_AUTO_aaaaaa11_090000',
  b1126NoSeed: '2026-11-26_AUTO_aaaaaa12_100000',
  b1126WrongDate: '2026-11-26_AUTO_aaaaaa15_110000',
  d1128Gap: '2026-11-28_AUTO_aaaaaa13_090000',
  lateAfterDisable: '2026-11-27_AUTO_aaaaaa14_090000',
  noBalance: '2026-11-25_NOBAL_aaaaaa16_150000'
};
const PHASE_ONE = Object.values(T).filter((folder) => folder !== T.lateAfterDisable);

let passed = 0;
function check(condition, label, detail) {
  assert.ok(condition, `${label}${detail === undefined ? '' : `：${JSON.stringify(detail)}`}`);
  passed += 1;
}
function equal(actual, expected, label) {
  assert.deepEqual(actual, expected, label);
  passed += 1;
}

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function listFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(directory, entry.name);
    return entry.isDirectory() ? listFiles(target) : [target];
  }).sort();
}

function parent() {
  const XLSX = require('xlsx');
  const { AppDatabase } = require('../../src/backend/database');
  const { readBalanceSeedRecords, upsertBalanceSeedRecord } = require('../../src/backend/balance-seed-store');
  const { writeBalanceAdjustments } = require('../../src/backend/balance-adjustment-store');

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'billflow-automation-'));
  const userData = path.join(temp, 'userData');
  const documents = path.join(temp, 'documents');
  const exchange = path.join(temp, 'exchange');
  const storageRoot = path.join(documents, STORAGE_DIR_NAME);
  const sources = path.join(temp, 'sources');
  for (const directory of [userData, storageRoot, path.join(exchange, 'inbox'), path.join(exchange, 'outbox'), sources]) {
    fs.mkdirSync(directory, { recursive: true });
  }

  function writeXlsx(filePath, rows) {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
    XLSX.writeFile(workbook, filePath);
  }

  // 按契约投递：账单文件 → request.json → 最后 READY
  function stageTask(folder, { institutionCode = 'AUTO', billType, startDate, endDate = startDate, files = {}, corruptSha = false, ready = true }) {
    const directory = path.join(exchange, 'inbox', folder);
    fs.mkdirSync(directory, { recursive: true });
    const listed = Object.entries(files).map(([name, rows]) => {
      const filePath = path.join(directory, name);
      writeXlsx(filePath, rows);
      return {
        name,
        billType: 'TRANSACTION',
        bytes: fs.statSync(filePath).size,
        sha256: corruptSha ? 'f'.repeat(64) : sha256File(filePath),
        rows: rows.length - 1
      };
    });
    fs.writeFileSync(path.join(directory, 'request.json'), JSON.stringify({
      version: 1,
      taskId: `${folder.split('_')[2]}-37cb-49e1-bc66-6f3f94316aae`,
      folder,
      institutionCode,
      institutionName: institutionCode,
      billType,
      branch: billType,
      operations: ['CONVERT_TRANSACTION', 'GENERATE_BALANCE'],
      expectedFiles: billType === 'D' || billType === 'C' ? 1 : 2,
      startDate,
      endDate,
      createdAt: '2026-11-25T07:15:00.000Z',
      files: listed
    }, null, 2));
    if (ready) fs.writeFileSync(path.join(directory, 'READY'), '');
  }

  function readResult(folder) {
    return JSON.parse(fs.readFileSync(path.join(exchange, 'outbox', folder, 'result.json'), 'utf8'));
  }

  function outboxNames(folder) {
    const directory = path.join(exchange, 'outbox', folder);
    return fs.existsSync(directory) ? fs.readdirSync(directory).sort() : [];
  }

  function readSheet(filePath) {
    const workbook = XLSX.readFile(filePath, { raw: true });
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, raw: true, defval: '' });
    return { header: rows[0], rows: rows.slice(1) };
  }

  function readBalanceRows(folder, fileName) {
    const { header, rows } = readSheet(path.join(exchange, 'outbox', folder, fileName));
    const index = (name) => header.indexOf(name);
    return rows.map((row) => {
      const { y, m, d } = XLSX.SSF.parse_date_code(row[index('账单日期')]);
      return [row[index('银行名称')], row[index('所在地')], String(row[index('银行账号')]), row[index('币种')],
        `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, row[index('期末余额')]];
    });
  }

  function seedRows() {
    return readBalanceSeedRecords(storageRoot, BANK)
      .map((record) => [record.merchantId, record.billDate, record.endBalance, record.generationMethod,
        record.carryForward === true ? '结转' : '', record.templateName])
      .sort((left, right) => `${left[0]}|${left[1]}`.localeCompare(`${right[0]}|${right[1]}`));
  }

  try {
    // ===== 主库：渠道、模板、银行对照 =====
    let database = new AppDatabase(path.join(userData, 'tool-data.sqlite'));
    database.init();
    const define = (name, headers) => database.upsertTemplate({ name, sourceFileName: `${name}.xlsx`, headers });
    const map = (templateField, mappedField) => ({ templateField, mappedField, mappedFields: [mappedField] });
    const createChannel = (name, headers, mappings) => database.saveMappings(
      define(name, headers).id, mappings, [], [], undefined, null, { channelAssignment: { mode: 'create' } }
    ).channelAssignment.channelId;
    // 渠道甲：余额取账单余额列；另有余额账单模板
    const channel1 = createChannel(CH1, D1_HEADERS, [
      map('BillDate', '交易日期'), map('MerchantId', '账号'), map('Currency', '币种'),
      map('Credit Amount', '收入'), map('Debit Amount', '支出'), map('Balance', '余额')
    ]);
    database.saveMappings(define(`${CH1}-余额账单`, BALANCE_HEADERS).id, [
      map('Balance', '日终余额'), map('BillDate', '日期'), map('MerchantId', '账户'), map('Currency', '币别')
    ], [], [], undefined, null, { channelAssignment: { mode: 'join', channelId: channel1 }, templateType: 'balance' });
    // 渠道乙：余额通过发生额计算；启用重复账单过滤
    const channel2 = createChannel(CH2, D2_HEADERS, [
      map('BillDate', '记账日'), map('MerchantId', '账户号'), map('Currency', '货币'),
      map('Credit Amount', '贷方'), map('Debit Amount', '借方'), map('Balance', '通过发生额计算'),
      { templateField: '重复账单过滤', mappedField: '是', mappedFields: [] }
    ]);
    // 渠道丙：不在 AUTO 的对照范围内，不出余额；用于界面导入、“范围外的文件”，以及“不出余额的模板有交易”（银行代码 NOBAL）
    const channel3 = createChannel(CH3, D3_HEADERS, [
      map('BillDate', '发生日'), map('MerchantId', '户口'), map('Currency', '币'),
      map('Credit Amount', '入账'), map('Debit Amount', '出账')
    ]);
    equal(database.listStatementChannels().map((channel) => channel.name).sort(), [CH3, CH1, CH2].sort(), '夹具：三个渠道');
    equal(database.listAutomationInstitutionBindings(), [], '存量库升级后银行对照表为空');
    equal(database.getSetting('automation_enabled'), null, '存量库升级后「启用」没有设置值（视为未勾选）');
    database.replaceAutomationInstitutionBindings([
      { institutionCode: 'AUTO', ownerKind: 'channel', ownerId: channel1 },
      { institutionCode: 'auto', ownerKind: 'channel', ownerId: channel2 },
      { institutionCode: 'NOBAL', ownerKind: 'channel', ownerId: channel3 }
    ]);
    database.close();
    database = null;

    // ===== 余额管理：各账号补到首个任务日的前一天；A2 有余额附加值 =====
    const seed = (templateName, merchantId, currency, endBalance) => upsertBalanceSeedRecord(storageRoot, {
      templateName, merchantId, currency, billDate: '2026-11-20', endBalance, generationMethod: '人工录入', overwrite: true
    });
    seed(CH1, A1, 'USD', 1000);
    seed(CH1, A2, 'USD', 500);
    seed(CH2, B1, 'HKD', 2000);
    // 渠道丙的账号在余额管理里有余额，但模板不出余额
    upsertBalanceSeedRecord(storageRoot, {
      templateName: CH3, merchantId: C1, currency: 'USD', billDate: '2026-11-24', endBalance: 300, generationMethod: '人工录入', overwrite: true
    });
    const ch3SeedsBefore = readBalanceSeedRecords(storageRoot, CH3.split('-')[0]);
    writeBalanceAdjustments(storageRoot, BANK, [
      { merchantId: A2, currency: 'USD', effectiveDate: '2026-11-01', adjustmentValue: 10, remark: '集成验证', templateName: CH1 },
      // A3 是之后由银行余额账单补入的新账号：补入的是银行原值，余额账单按“原值 + 附加值”输出
      { merchantId: A3, currency: 'USD', effectiveDate: '2026-11-01', adjustmentValue: 7, remark: '集成验证', templateName: CH1 }
    ]);

    // ===== 投递任务 =====
    stageTask(T.b1121, { billType: 'B', startDate: '2026-11-21', files: {
      [`1-${A1}-1121.xlsx`]: [D1_HEADERS, ['2026-11-21', A1, 'USD', 100, '', 1100]]
    } });
    stageTask(T.d1122, { billType: 'D', startDate: '2026-11-22' });
    stageTask(T.b1123, { billType: 'B', startDate: '2026-11-23', files: {
      'ch2-1123.xlsx': [D2_HEADERS, ['2026-11-23', B1, 'HKD', 50, '', '货款']]
    } });
    stageTask(T.a1124, { billType: 'A', startDate: '2026-11-24', files: {
      'ch1-1124.xlsx': [D1_HEADERS, ['2026-11-24', A1, 'USD', '', 100, 1000]],
      'ch1-balance-1124.xlsx': [BALANCE_HEADERS,
        ['2026-11-24', A1, 'USD', 1000],
        ['2026-11-24', A2, 'USD', 500],     // 结转记录 510 扣回附加值 10 后一致
        ['2026-11-24', A3, 'USD', 777],     // 余额管理没有的新账号 → 补入
        ['2026-11-19', A1, 'USD', 1],       // 不在任务区间内 → 不校验、不补入
        ['2026-11-24', '', 'USD', 5]]       // 缺账号 → 无法校验，不阻断
    } });
    stageTask(T.a1125Mismatch, { billType: 'A', startDate: '2026-11-25', files: {
      'ch1-1125.xlsx': [D1_HEADERS, ['2026-11-25', A1, 'USD', 5, '', 1005]],
      'ch1-balance-1125.xlsx': [BALANCE_HEADERS, ['2026-11-25', A1, 'USD', 1005], ['2026-11-25', A2, 'USD', 499]]
    } });
    stageTask(T.b1125, { billType: 'B', startDate: '2026-11-25', files: {
      'ch1-1125-retry.xlsx': [D1_HEADERS, ['2026-11-25', A1, 'USD', 5, '', 1005], ['2026-11-25', A1, 'USD', 0, 0, 1005]]
    } });
    stageTask(T.c1125, { billType: 'C', startDate: '2026-11-25' });
    stageTask(T.unbound, { institutionCode: 'NOBIND', billType: 'B', startDate: '2026-11-25', files: {
      'x.xlsx': [D1_HEADERS, ['2026-11-25', A1, 'USD', 1, '', 1006]]
    } });
    stageTask(T.outOfScope, { billType: 'B', startDate: '2026-11-25', files: {
      'ch3.xlsx': [D3_HEADERS, ['2026-11-25', C1, 'USD', 1, '']]
    } });
    stageTask(T.shaMismatch, { billType: 'B', startDate: '2026-11-25', corruptSha: true, files: {
      'ch1-sha.xlsx': [D1_HEADERS, ['2026-11-25', A1, 'USD', 1, '', 1006]]
    } });
    stageTask(T.b1126Duplicate, { billType: 'B', startDate: '2026-11-26', files: {
      'ch2-1126.xlsx': [D2_HEADERS,
        ['2026-11-26', B1, 'HKD', 30, '', '工资'],
        ['2026-11-26', B1, 'HKD', 30, '', '工资'],
        ['2026-11-26', B1, 'HKD', '', 10, '手续费']]
    } });
    stageTask(T.b1126NoSeed, { billType: 'B', startDate: '2026-11-26', files: {
      'ch1-new-account.xlsx': [D1_HEADERS, ['2026-11-26', A9, 'USD', 1, '', 1]]
    } });
    stageTask(T.b1126WrongDate, { billType: 'B', startDate: '2026-11-26', files: {
      'ch1-wrong-date.xlsx': [D1_HEADERS, ['2026-11-30', A1, 'USD', 1, '', 1006]]
    } });
    stageTask(T.d1128Gap, { billType: 'D', startDate: '2026-11-28' });
    // 不出余额的模板、账号当天有交易：不能把上一日余额当成当天的余额交付
    stageTask(T.noBalance, { institutionCode: 'NOBAL', billType: 'B', startDate: '2026-11-25', files: {
      'ch3-1125.xlsx': [D3_HEADERS, ['2026-11-25', C1, 'USD', 10, '']]
    } });
    stageTask(T.lateAfterDisable, { billType: 'D', startDate: '2026-11-27', ready: false });

    // 内容不同的重新投递（11-26 的 B 类任务）：这次只有渠道甲的文件，渠道乙的账号没有交易
    const changedDirectory = path.join(sources, 'changed');
    fs.mkdirSync(changedDirectory, { recursive: true });
    const changedFileName = 'ch1-1126-corrected.xlsx';
    writeXlsx(path.join(changedDirectory, changedFileName), [D1_HEADERS, ['2026-11-26', A1, 'USD', 1, '', 1006]]);
    fs.writeFileSync(path.join(changedDirectory, 'request.json'), JSON.stringify({
      version: 1,
      taskId: `${T.b1126Duplicate.split('_')[2]}-37cb-49e1-bc66-6f3f94316aae`,
      folder: T.b1126Duplicate,
      institutionCode: 'AUTO',
      billType: 'B',
      startDate: '2026-11-26',
      endDate: '2026-11-26',
      files: [{
        name: changedFileName,
        billType: 'TRANSACTION',
        bytes: fs.statSync(path.join(changedDirectory, changedFileName)).size,
        sha256: sha256File(path.join(changedDirectory, changedFileName)),
        rows: 1
      }]
    }, null, 2));
    const firstRunSnapshot = path.join(temp, 'first-run-1126');

    // 界面导入用的账单（渠道丙，不出余额）与导出目标
    const uiImportFile = path.join(sources, 'ui-ch3.xlsx');
    writeXlsx(uiImportFile, [D3_HEADERS, ['2026-11-21', C1, 'USD', 88, ''], ['2026-11-21', C1, 'USD', '', 8]]);
    const uiExportTarget = path.join(temp, 'ui-export-detail.xlsx');
    const untouchedInbox = () => listFiles(path.join(exchange, 'inbox'))
      .filter((file) => !file.includes(`${path.sep}${T.b1126Duplicate}${path.sep}`))
      .map((file) => [path.relative(exchange, file), sha256File(file)]);
    const inboxBefore = untouchedInbox();

    // ===== 真实应用 =====
    const child = spawnSync(require('electron'), [__filename], {
      cwd: root, encoding: 'utf8', timeout: 240000, killSignal: 'SIGKILL',
      env: {
        ...process.env,
        BILLFLOW_AUTOMATION_CHILD: '1',
        BILLFLOW_EXCHANGE_ROOT: exchange,
        BILLFLOW_PHASE_ONE: JSON.stringify(PHASE_ONE),
        BILLFLOW_REDELIVER: T.d1122,
        BILLFLOW_CHANGED_FOLDER: T.b1126Duplicate,
        BILLFLOW_CHANGED_SOURCE: changedDirectory,
        BILLFLOW_CHANGED_SNAPSHOT: firstRunSnapshot,
        BILLFLOW_LATE: T.lateAfterDisable,
        BILLFLOW_UI_IMPORT_FILE: uiImportFile,
        BILLFLOW_UI_EXPORT_TARGET: uiExportTarget,
        APP_USER_DATA_DIR: userData,
        APP_DOCUMENTS_DIR: documents,
        ELECTRON_DISABLE_SECURITY_WARNINGS: 'true'
      }
    });
    const line = String(child.stdout || '').split(/\r?\n/).find((item) => item.startsWith(PREFIX));
    const result = line ? JSON.parse(line.slice(PREFIX.length)) : null;
    if (child.error || child.status !== 0 || !result || !result.ok) {
      throw new Error([child.error?.message, `真实应用退出码 ${child.status}，信号 ${child.signal || '无'}`,
        JSON.stringify(result, null, 2), child.stdout, child.stderr].filter(Boolean).join('\n'));
    }
    check(true, '真实 Main 启动、Renderer 初始化完成，全部阶段跑完且无未处理异常');

    // ===== 启用开关 =====
    equal(result.settingsAtStart, { status: 'success', enabled: false, splitByChannel: false }, '首次启动「启用」未勾选');
    equal(result.processedWhileDisabled, [], '未勾选期间投递的任务不被处理，outbox 不变');
    equal(result.enableResult, { status: 'success', enabled: true }, '勾选后返回已启用');
    equal(result.bindings.bindings.map((row) => [row.institutionCode, row.ownerKind, row.ownerName]), [
      ['AUTO', 'channel', CH1], ['auto', 'channel', CH2], ['NOBAL', 'channel', CH3]
    ], '银行对照经 IPC 读出');
    equal(result.disableResult, { status: 'success', enabled: false }, '取消后返回未启用');
    equal(result.lateProcessed, false, '取消勾选后新投递的任务不被处理');
    equal(result.openLog.status, 'success', '【打开日志】成功');
    equal(path.relative(storageRoot, result.openLog.filePath), path.join('automation', 'automation_activity_log.txt'), '日志文件位置');

    // ===== B 类：明细 + 余额，无交易账号自动结转 =====
    equal(outboxNames(T.b1121).filter((name) => !name.endsWith('.xlsx')), ['DONE', 'result.json'], 'B：outbox 有 result.json 与 DONE');
    const b1121 = readResult(T.b1121);
    equal([b1121.status, b1121.message, b1121.ruleVersion, b1121.files.map((file) => [file.billType, file.rows])],
      ['ok', '', require('../../package.json').version, [['TRANSACTION', 1], ['BALANCE', 3]]], 'B：回执 ok，明细 1 行、余额 3 行');
    equal(outboxNames(T.b1121).filter((name) => name.endsWith('.xlsx')).sort(), b1121.files.map((file) => file.name).sort(), 'B：回执列出的产物都在 outbox');
    check(b1121.files.every((file) => !ACCOUNTS.some((account) => file.name.includes(account))), 'B：产物文件名不含完整账号', b1121.files);
    equal(readBalanceRows(T.b1121, b1121.files[1].name), [
      [BANK, '甲', A1, 'USD', '2026-11-21', 1100],
      [BANK, '甲', A2, 'USD', '2026-11-21', 510],     // 人工录入 500 + 余额附加值 10
      [BANK, '乙', B1, 'HKD', '2026-11-21', 2000]     // 另一个渠道没有文件，照样结转
    ], 'B：余额账单 = 有交易的账号 + 两个渠道里没有交易的账号');
    const detail1121 = readSheet(path.join(exchange, 'outbox', T.b1121, b1121.files[0].name));
    equal(detail1121.rows.map((row) => String(row[detail1121.header.indexOf('MerchantId')])), [A1], 'B：明细账单内容');

    // ===== D 类：只出余额 =====
    const d1122 = readResult(T.d1122);
    equal([d1122.status, d1122.files.map((file) => [file.billType, file.rows])], ['ok', [['BALANCE', 3]]], 'D：只有余额一份');
    equal(readBalanceRows(T.d1122, d1122.files[0].name).map((row) => [row[2], row[4], row[5]]), [
      [A1, '2026-11-22', 1100], [A2, '2026-11-22', 510], [B1, '2026-11-22', 2000]
    ], 'D：全部由结转得到；有附加值的账号不逐日重复叠加');

    // ===== 一个银行两个渠道，只有渠道乙有文件 =====
    const b1123 = readResult(T.b1123);
    equal([b1123.status, b1123.files.map((file) => [file.billType, file.rows])], ['ok', [['TRANSACTION', 1], ['BALANCE', 3]]], '两个渠道：明细、余额各合并为一份');
    equal(readBalanceRows(T.b1123, b1123.files[1].name).map((row) => [row[2], row[5]]), [[A1, 1100], [A2, 510], [B1, 2050]],
      '两个渠道：渠道乙按发生额计算（结转记录作上一日余额），渠道甲照样结转');

    // ===== A 类：银行余额账单校验 =====
    const a1124 = readResult(T.a1124);
    equal(a1124.message, '银行余额账单有部分行未参与校验（无法校验 1 行，日期不在任务区间内 1 行）；其余按账号、币种、日期归并后：'
      + '与余额管理的余额一致（差额小于 0.005）2 条，新账号首次补入 1 条（未比对）',
      'A 类：有行未参与校验时成功回执里说明，一致与首次补入分开计数（不含账号与余额）');
    equal([a1124.status, a1124.files.map((file) => [file.billType, file.rows])], ['ok', [['TRANSACTION', 1], ['BALANCE', 4]]], 'A：校验一致，照常交付');
    equal(readBalanceRows(T.a1124, a1124.files[1].name).map((row) => [row[2], row[4], row[5]]), [
      [A1, '2026-11-24', 1000], [A2, '2026-11-24', 510], [A3, '2026-11-24', 784], [B1, '2026-11-24', 2050]
    ], 'A：银行余额账单里的新账号补入并写进余额账单（补入银行原值 777，余额账单按原值 + 附加值 7 输出）');

    const mismatch = readResult(T.a1125Mismatch);
    equal(mismatch.status, 'error', 'A 不一致：回执 error');
    check(/银行余额账单与生成的余额不一致，共 1 条/.test(mismatch.message), 'A 不一致：回执写明原因', mismatch.message);
    equal(outboxNames(T.a1125Mismatch), ['result.json'], 'A 不一致：outbox 没有产物与 DONE');

    // 不一致回滚后同一天重新投递 B 类：正常生成（零金额行被跳过，明细仍是 1 行）
    const b1125 = readResult(T.b1125);
    equal([b1125.status, b1125.files.map((file) => [file.billType, file.rows])], ['ok', [['TRANSACTION', 1], ['BALANCE', 4]]], '回滚后重新投递：正常交付');
    equal(readBalanceRows(T.b1125, b1125.files[1].name).map((row) => [row[2], row[5]]), [[A1, 1005], [A2, 510], [A3, 784], [B1, 2050]],
      '回滚后重新投递：余额与没有失败过一样；补入的新账号之后正常结转，与补入当天的输出值一致');

    // ===== 判失败的任务：error，outbox 只有 result.json =====
    const expectError = (folder, pattern, label) => {
      const failure = readResult(folder);
      equal([failure.status, outboxNames(folder)], ['error', ['result.json']], `${label}：error 且没有产物`);
      check(pattern.test(failure.message), `${label}：原因`, failure.message);
      equal(Object.keys(failure).sort(), ['message', 'status'], `${label}：失败回执只有 status 与 message`);
    };
    expectError(T.c1125, /暂不支持 C 类任务/, 'C 类');
    expectError(T.unbound, /银行代码「NOBIND」还没有在「设置 → AI设置 → 自动化 → 银行对照」中配置/, '未配置的银行');
    expectError(T.outOfScope, new RegExp(`命中的是「${CH3}」，不在银行代码「AUTO」的对照范围内`), '范围外的文件');
    expectError(T.shaMismatch, /大小或 SHA-256 与 request\.json 不一致/, 'SHA-256 不符');
    expectError(T.b1126NoSeed, /缺上一日余额，无法生成余额/, '首次导入缺上一日余额');
    expectError(T.b1126WrongDate, /明细账单的日期（2026-11-30）不在任务区间 2026-11-26 内/, '明细日期超出任务区间');
    expectError(T.d1128Gap, /余额断档.*可能漏跑了某天的任务/, '断档');
    expectError(T.noBalance, /有交易的账号没有生成当天的余额（\*\*\*\*0001（USD））.*不出余额的模板不能用于自动化/, '不出余额的模板有交易');
    equal(readBalanceSeedRecords(storageRoot, CH3.split('-')[0]), ch3SeedsBefore, '不出余额的模板有交易：余额管理没有留下结转记录');

    // ===== 重复账单自动去重 =====
    const duplicate = JSON.parse(fs.readFileSync(path.join(firstRunSnapshot, 'result.json'), 'utf8'));
    equal([duplicate.status, duplicate.files.map((file) => [file.billType, file.rows])], ['ok', [['TRANSACTION', 2], ['BALANCE', 4]]],
      '重复账单：自动去重后交付，明细 2 行');
    const snapshotBalance = readSheet(path.join(firstRunSnapshot, duplicate.files[1].name));
    equal(snapshotBalance.rows.map((row) => [String(row[snapshotBalance.header.indexOf('银行账号')]), row[snapshotBalance.header.indexOf('期末余额')]]),
      [[A1, 1005], [A2, 510], [A3, 784], [B1, 2070]], '重复账单：余额只计一次重复行（2050 + 30 − 10）');
    equal(result.seedsAfterPhaseOne.filter((record) => record[1] === '2026-11-26'), [
      [A1, '2026-11-26', 1005, '通过发生额计算', true],
      [A2, '2026-11-26', 510, '通过发生额计算', true],
      [A3, '2026-11-26', 784, '通过发生额计算', true],
      [B1, '2026-11-26', 2070, '通过发生额计算', false]
    ], '第一次投递后 11-26 的余额记录');

    // ===== 内容不同的重新投递：撤回上一次写入的余额，按新内容重新生成 =====
    const corrected = readResult(T.b1126Duplicate);
    equal([corrected.status, corrected.files.map((file) => [file.billType, file.rows])], ['ok', [['TRANSACTION', 1], ['BALANCE', 4]]],
      '内容不同的重新投递：按新内容交付');
    equal(readBalanceRows(T.b1126Duplicate, corrected.files[1].name).map((row) => [row[2], row[5]]), [[A1, 1006], [A2, 510], [A3, 784], [B1, 2050]],
      '内容不同的重新投递：上次有交易、这次没有的账号（渠道乙）改为沿用上一日余额，不留上一次生成的 2070');
    equal(outboxNames(T.b1126Duplicate).filter((name) => name.endsWith('.xlsx')).sort(), corrected.files.map((file) => file.name).sort(),
      '内容不同的重新投递：outbox 里只有这一次的产物');

    // ===== 余额管理：只有成功的任务留下记录，失败的任务没有任何写入 =====
    equal(seedRows(), [
      [A1, '2026-11-20', 1000, '人工录入', '', CH1],
      [A1, '2026-11-21', 1100, '账单里的余额', '', CH1],
      [A1, '2026-11-22', 1100, '通过发生额计算', '结转', CH1],
      [A1, '2026-11-23', 1100, '通过发生额计算', '结转', CH1],
      [A1, '2026-11-24', 1000, '账单里的余额', '', CH1],
      [A1, '2026-11-25', 1005, '账单里的余额', '', CH1],
      [A1, '2026-11-26', 1006, '账单里的余额', '', CH1],
      [A2, '2026-11-20', 500, '人工录入', '', CH1],
      [A2, '2026-11-21', 510, '通过发生额计算', '结转', CH1],
      [A2, '2026-11-22', 510, '通过发生额计算', '结转', CH1],
      [A2, '2026-11-23', 510, '通过发生额计算', '结转', CH1],
      [A2, '2026-11-24', 510, '通过发生额计算', '结转', CH1],
      [A2, '2026-11-25', 510, '通过发生额计算', '结转', CH1],
      [A2, '2026-11-26', 510, '通过发生额计算', '结转', CH1],
      [A3, '2026-11-24', 777, '余额账单', '', CH1],
      [A3, '2026-11-25', 784, '通过发生额计算', '结转', CH1],
      [A3, '2026-11-26', 784, '通过发生额计算', '结转', CH1],
      [B1, '2026-11-20', 2000, '人工录入', '', CH2],
      [B1, '2026-11-21', 2000, '通过发生额计算', '结转', CH2],
      [B1, '2026-11-22', 2000, '通过发生额计算', '结转', CH2],
      [B1, '2026-11-23', 2050, '通过发生额计算', '', CH2],
      [B1, '2026-11-24', 2050, '通过发生额计算', '结转', CH2],
      [B1, '2026-11-25', 2050, '通过发生额计算', '结转', CH2],
      [B1, '2026-11-26', 2050, '通过发生额计算', '结转', CH2]
    ], '余额管理：成功任务的生成、结转、补入记录齐全；A 不一致、缺余额、日期超区间、断档的任务没有留下任何记录；'
      + '11-26 为内容不同的重新投递之后的结果');

    // ===== 重新投递幂等 =====
    equal(result.redelivery.restored, true, '重新投递（内容相同、产物仍在）：重写了 result.json 与 DONE');
    equal(result.redelivery.outputsUnchanged, true, '重新投递：产物没有重新生成');
    equal(readResult(T.d1122), d1122, '重新投递：回执内容与上次相同');

    // ===== inbox 只读 =====
    equal(untouchedInbox().filter(([name]) => !name.endsWith(`${T.lateAfterDisable}${path.sep}READY`)), inboxBefore,
      'inbox 的文件内容与数量不变（只多了子进程补投的 READY；重新投递的那个文件夹由子进程替换内容，不计）');

    // ===== 界面状态不变 =====
    equal(result.uiImport.status, 'success', '界面导入（自动化之前）成功');
    equal(result.uiExport.status, 'success', '自动化之后，界面仍可导出之前导入的明细');
    const uiExport = readSheet(uiExportTarget);
    equal(uiExport.rows.map((row) => String(row[uiExport.header.indexOf('MerchantId')])), [C1, C1], '界面导出的仍是界面导入的那一份明细');
    equal(result.exportsAfterAutomation, result.exportsBeforeAutomation, 'exports/ 在自动化前后没有变化（产物不写 exports/）');
    check(result.exportsBeforeAutomation.length > 0, '夹具：界面导入已在 exports/ 生成明细');
    equal(listFiles(path.join(storageRoot, 'automation', 'staging')), [], '任务暂存目录已清理');

    // ===== 日志与账本 =====
    const logText = fs.readFileSync(path.join(storageRoot, 'automation', 'automation_activity_log.txt'), 'utf8');
    for (const [pattern, label] of [
      [/\| 启用自动化 \|/, '启用'],
      [/\| 交换目录就绪 \|/, '交换目录就绪'],
      [new RegExp(`\\| ${T.b1121} \\| AUTO \\| B \\| 发现任务 \\|`), '发现任务'],
      [new RegExp(`\\| ${T.b1121} \\| AUTO \\| B \\| 交付 \\| TRANSACTION 1 行；BALANCE 3 行`), '交付'],
      [/无交易结转：补入 2 条余额/, '结转条数'],
      [/余额校验：一致 2，缺失已补入 1，无法校验 1，日期不在任务区间内 1 行（未校验）/, '校验结论'],
      [/无法校验：.*第 6 行，缺账号/, '无法校验的行'],
      [/重复账单已自动去重：1 组，去除 1 行/, '去重'],
      [/去除行号 · 第 1 个文件：第 3 行（1 行）/, '去重的行号'],
      [/明细账单 1 行，request\.json 声明的明细文件共 2 行/, '明细行数与声明不同的说明'],
      [/重新投递：已撤回上一次投递写入的 4 条余额记录，按新内容重新生成/, '内容不同的重新投递撤回记录'],
      [new RegExp(`\\| ${T.a1125Mismatch} \\| AUTO \\| A \\| 任务失败 \\| 银行余额账单与生成的余额不一致`), '失败原因'],
      [/不一致：\*\*\*\*0002（USD），2026-11-25，差额 -1/, '不一致的账号（脱敏）与差额'],
      [/完整明细见报错文件：/, '报错文件'],
      [new RegExp(`\\| ${T.d1122} \\| AUTO \\| D \\| 重复投递 \\|`), '重复投递'],
      [/\| 停用自动化 \|/, '停用']
    ]) check(pattern.test(logText), `自动化日志：${label}`, logText.split('\n').slice(-40));
    const everything = [logText, ...PHASE_ONE.map((folder) => JSON.stringify(readResult(folder)))].join('\n');
    equal(ACCOUNTS.filter((account) => everything.includes(account)), [], '自动化日志与回执里没有完整账号');
    check(!logText.includes(T.lateAfterDisable), '停用后投递的任务没有出现在日志里');
    const structuredLogs = listFiles(path.join(storageRoot, 'logs')).map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    check(structuredLogs.includes('"domain":"automation"'), '现有活动日志里有自动化记录（domain automation）');
    equal(ACCOUNTS.filter((account) => structuredLogs.includes(account)), [], '现有活动日志里没有完整账号');
    const reports = listFiles(path.join(storageRoot, 'error-reports')).map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    check(reports.includes(A2) && reports.includes('差额 -1'), '完整明细（账号、差额）在本机报错文件里');
    const ledger = JSON.parse(fs.readFileSync(path.join(storageRoot, 'automation', 'ledger.json'), 'utf8'));
    equal(Object.values(ledger.tasks).map((entry) => entry.status).sort(),
      PHASE_ONE.map((folder) => readResult(folder).status).sort(), '账本记下每个任务的结论');
    check(!ACCOUNTS.some((account) => JSON.stringify(ledger).includes(account)), '账本不含完整账号');

    console.log(`==== ${passed}/${passed} PASS ====`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function child() {
  const electron = require('electron');
  const { app, dialog, shell } = electron;
  const packageInfo = require('../../package.json');
  app.setAppPath(root);
  app.name = packageInfo.productName || packageInfo.name;
  app.setVersion(packageInfo.version);
  const exchange = process.env.BILLFLOW_EXCHANGE_ROOT;
  const phaseOne = JSON.parse(process.env.BILLFLOW_PHASE_ONE);
  const redeliverFolder = process.env.BILLFLOW_REDELIVER;
  const changedFolder = process.env.BILLFLOW_CHANGED_FOLDER;
  const lateFolder = process.env.BILLFLOW_LATE;
  const storageRoot = path.join(process.env.APP_DOCUMENTS_DIR, STORAGE_DIR_NAME);
  const outboxPath = (folder, name = '') => path.join(exchange, 'outbox', folder, name);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function waitUntil(condition, label, timeoutMs = 90000) {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
      await sleep(200);
    }
  }
  // 不弹系统对话框、不用系统程序打开日志
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [process.env.BILLFLOW_UI_IMPORT_FILE] });
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: process.env.BILLFLOW_UI_EXPORT_TARGET });
  dialog.showMessageBox = async () => ({ response: 0 });
  const opened = [];
  shell.openPath = async (filePath) => { opened.push(filePath); return ''; };

  let handled = false;
  const timeout = setTimeout(() => { console.error('真实应用验证超时'); app.exit(1); }, 220000);
  app.on('browser-window-created', (_event, window) => {
    if (handled) return;
    handled = true;
    const web = window.webContents;
    const rendererErrors = [];
    web.on('console-message', (_event, level, message) => { if (level >= 3) rendererErrors.push(message); });
    const invoke = (expression) => web.executeJavaScript(`(async () => (${expression}))()`);
    web.once('did-finish-load', async () => {
      try {
        await web.executeJavaScript(`(async () => {
          const deadline = performance.now() + 60000;
          while (typeof getRendererStartupValue !== 'function'
            || getRendererStartupValue('renderer-init-complete') === undefined) {
            if (performance.now() >= deadline) throw new Error('等待 Renderer 初始化完成超过 60 秒');
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        })()`);
        const state = {};
        state.settingsAtStart = await invoke('window.desktopApi.automation.getSettings()');
        // 未勾选：等几轮扫描周期，任务不被处理
        await sleep(5000);
        state.processedWhileDisabled = phaseOne.filter((folder) => fs.existsSync(outboxPath(folder)));
        // 界面先导入一份账单（渠道丙），留下可导出的会话
        state.uiImport = await invoke(`window.desktopApi.files.importFile('__FILENAME_MAPPING__')`);
        state.exportsBeforeAutomation = listFiles(path.join(storageRoot, 'exports')).map((file) => path.relative(storageRoot, file));

        state.bindings = await invoke('window.desktopApi.automation.listBindings()');
        state.enableResult = await invoke('window.desktopApi.automation.setEnabled(true)');
        await waitUntil(() => phaseOne.every((folder) => fs.existsSync(outboxPath(folder, 'result.json'))), '全部任务写出 result.json', 150000);
        await sleep(2500);

        state.exportsAfterAutomation = listFiles(path.join(storageRoot, 'exports')).map((file) => path.relative(storageRoot, file));
        state.uiExport = await invoke(`window.desktopApi.files.exportDetail('current')`);

        // 重新投递：内容相同、产物仍在 → 只重写回执
        const outputsBefore = fs.readdirSync(outboxPath(redeliverFolder)).filter((name) => name.endsWith('.xlsx'))
          .map((name) => [name, fs.statSync(outboxPath(redeliverFolder, name)).mtimeMs]);
        fs.rmSync(outboxPath(redeliverFolder, 'DONE'));
        fs.rmSync(outboxPath(redeliverFolder, 'result.json'));
        const later = new Date(Date.now() + 60000);
        fs.utimesSync(path.join(exchange, 'inbox', redeliverFolder, 'READY'), later, later);
        await waitUntil(() => fs.existsSync(outboxPath(redeliverFolder, 'DONE')), '重新投递后重写 DONE', 20000);
        const outputsAfter = fs.readdirSync(outboxPath(redeliverFolder)).filter((name) => name.endsWith('.xlsx'))
          .map((name) => [name, fs.statSync(outboxPath(redeliverFolder, name)).mtimeMs]);
        state.redelivery = {
          restored: fs.existsSync(outboxPath(redeliverFolder, 'result.json')),
          outputsUnchanged: JSON.stringify(outputsBefore) === JSON.stringify(outputsAfter)
        };

        // 内容不同的重新投递：先留下第一次投递的结果与余额记录，再按契约换内容（READY 最后创建）
        fs.cpSync(outboxPath(changedFolder), process.env.BILLFLOW_CHANGED_SNAPSHOT, { recursive: true });
        const seedFile = path.join(storageRoot, 'balance-seeds', '自动行.json');
        state.seedsAfterPhaseOne = JSON.parse(fs.readFileSync(seedFile, 'utf8'))
          .map((record) => [record.merchantId, record.billDate, record.endBalance, record['生成方式'], record.carryForward === true]);
        const changedInbox = path.join(exchange, 'inbox', changedFolder);
        for (const name of fs.readdirSync(changedInbox)) fs.rmSync(path.join(changedInbox, name));
        for (const name of fs.readdirSync(process.env.BILLFLOW_CHANGED_SOURCE)) {
          fs.copyFileSync(path.join(process.env.BILLFLOW_CHANGED_SOURCE, name), path.join(changedInbox, name));
        }
        const previousResultMtime = fs.statSync(outboxPath(changedFolder, 'result.json')).mtimeMs;
        fs.writeFileSync(path.join(changedInbox, 'READY'), '');
        await waitUntil(() => fs.existsSync(outboxPath(changedFolder, 'DONE'))
          && fs.existsSync(outboxPath(changedFolder, 'result.json'))
          && fs.statSync(outboxPath(changedFolder, 'result.json')).mtimeMs !== previousResultMtime,
        '内容不同的重新投递写出新回执', 30000);
        await sleep(500);

        state.openLog = await invoke('window.desktopApi.automation.openLog()');
        state.openedPaths = opened.slice();

        // 取消勾选后再投递：不处理
        state.disableResult = await invoke('window.desktopApi.automation.setEnabled(false)');
        fs.writeFileSync(path.join(exchange, 'inbox', lateFolder, 'READY'), '');
        await sleep(5000);
        state.lateProcessed = fs.existsSync(outboxPath(lateFolder));

        const ok = rendererErrors.length === 0 && state.openedPaths.length === 1;
        console.log(PREFIX + JSON.stringify({ ok, rendererErrors, ...state }));
      } catch (error) {
        console.log(PREFIX + JSON.stringify({ ok: false, failures: [String(error.stack || error)], rendererErrors }));
      } finally {
        clearTimeout(timeout);
        app.quit();
      }
    });
  });
  require('../../src/main');
}

if (process.env.BILLFLOW_AUTOMATION_CHILD === '1') child();
else {
  try {
    parent();
  } catch (error) {
    console.error('FAILURES', error.stack || error);
    process.exitCode = 1;
  }
}
