// 网银账单：原始账单预处理「单一日期文件过滤原始账单」（v3.2.26）e2e 集成验证
//   spec：changes/v3.2.26/feat/single-date-statement-filter/spec.md
//   在真实应用（Main + Preload + Renderer）里验证：父进程预置模板、余额与账单文件，子进程启动应用、经渲染层 IPC 导入。
//   ① 三种出错情形（账单里的余额、按发生额计算且旧余额为人工录入 / 工具生成）勾选后都只做最晚一天，旧余额不变
//   ② 未勾选、旧日期没做过、旧余额是自动结转：明细不去掉；旧日期已有余额而金额不同时，覆盖前先确认（v3.2.38）
//   ③ 导入路径：单模板、按文件名映射（单 / 多模板）、选大账号后、重复账单过滤一起用（每笔交易只留一次）
//   ④ 保存：可以没有过滤规则；没勾仍至少一条；「过滤账单」没勾时不生效
//   ⑤ 重启、重复迁移、模板包导出再导入后勾选还在；包写 v13
//   ⑥ Billflow：夹带的旧明细去掉并写进任务记录；换内容重投先撤回上次的余额再判断，不误删
//   ⑦ 日志不写文件名，账号只留末 4 位
//   ⑧ 中间一天已做过时后一天的余额；不出余额的模板不查余额管理；按同批文件去掉后不能只覆盖一个文件；记录写不进日志时不生成
//   规则本身的边界由 tests/unit/backend/file-service/single-date-filter.test.js 覆盖。
//
// 用法：node scripts/integration/statement-single-date-filter.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..');
const PREFIX = 'SINGLE_DATE_FILTER_RESULT=';
const STORAGE_DIR_NAME = '网银账单生成小助手';
const FILENAME_MAPPING = '__FILENAME_MAPPING__';
const ACCOUNT = '6222020000001234';
const D30 = '2026-11-30';
const D01 = '2026-12-01';
const D02 = '2026-12-02';
const KEEP_REAL = [{ seq: 1, conditions: [{ field: '类型', op: '等于', value: '交易' }] }];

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
const { syncStatementBankAccountsFromTemplates } = require('../../tests/helpers/statement-bank-accounts');
  const { appendMissingBalanceSeedRecords, readBalanceSeedRecords, upsertBalanceSeedRecord } = require('../../src/backend/balance-seed-store');

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'single-date-filter-'));
  const userData = path.join(temp, 'userData');
  const documents = path.join(temp, 'documents');
  const exchange = path.join(temp, 'exchange');
  const sources = path.join(temp, 'sources');
  const exported = path.join(temp, 'exported');
  const storageRoot = path.join(documents, STORAGE_DIR_NAME);
  for (const directory of [userData, storageRoot, sources, exported, path.join(exchange, 'inbox'), path.join(exchange, 'outbox')]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  const databasePath = path.join(userData, 'tool-data.sqlite');

  // 每个模板一套表头（按文件名映射按表头认模板）、一家银行（余额互不影响）
  const headersOf = (key) => ['交易日期', '账号', '币种', '收入', '支出', '余额', '类型', `备注${key}`];
  const row = (date, credit, debit = '', { account = ACCOUNT, balance = '', type = '交易', note = '' } = {}) => (
    [date, account, 'USD', credit, debit, balance, type, note]
  );
  function writeSource(key, name, rows) {
    const directory = path.join(sources, key);
    fs.mkdirSync(directory, { recursive: true });
    const filePath = path.join(directory, name);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([headersOf(key), ...rows]), 'Sheet1');
    XLSX.writeFile(workbook, filePath);
    return filePath;
  }
  function mappingsOf({ balance = '通过发生额计算', merchant = '账号', preprocess = '是', duplicate = '' } = {}) {
    const map = (templateField, mappedField) => ({ templateField, mappedField, mappedFields: mappedField ? [mappedField] : [] });
    return [
      map('BillDate', '交易日期'), map('MerchantId', merchant), map('Currency', '币种'),
      map('Credit Amount', '收入'), map('Debit Amount', '支出'), map('Balance', balance),
      map('过滤账单', preprocess), map('重复账单过滤', duplicate)
    ];
  }
  let database = null;
  const templates = {};
  function define(key, { single = true, rules = [], bigAccounts = [], channel = false, ...mappingOptions } = {}) {
    const name = `${key}行-GB`;
    const template = database.upsertTemplate({ name, sourceFileName: `${name}.xlsx`, headers: headersOf(key) });
    const saved = database.saveMappings(template.id, mappingsOf(mappingOptions), bigAccounts, [], undefined, null, {
      preprocessRowFilterRules: rules,
      preprocessSingleDateFilter: single,
      ...(channel ? { channelAssignment: { mode: 'create' } } : {})
    });
    templates[key] = { id: template.id, name, channelId: channel ? saved.channelAssignment.channelId : null };
  }
  function seed(key, billDate, endBalance, { account = ACCOUNT, generationMethod = '人工录入' } = {}) {
    upsertBalanceSeedRecord(storageRoot, {
      templateName: `${key}行-GB`, merchantId: account, currency: 'USD', billDate, endBalance, generationMethod, overwrite: true
    });
  }
  const seedsOf = (key) => readBalanceSeedRecords(storageRoot, `${key}行`)
    .map((record) => [record.billDate, record.endBalance, record.generationMethod])
    .sort((left, right) => left[0].localeCompare(right[0]));
  // 去重、重导用：导出的明细里的收支
  function detailOf(id) {
    const filePath = path.join(exported, `${id}.xlsx`);
    if (!fs.existsSync(filePath)) return null;
    const workbook = XLSX.readFile(filePath, { raw: true });
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, raw: true, defval: '' });
    const index = (name) => rows[0].indexOf(name);
    return rows.slice(1).map((cells) => [Number(cells[index('Credit Amount')] || 0), Number(cells[index('Debit Amount')] || 0)])
      .sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  }

  // 例子：1130 余额 1000，1201 余额 1500；文件夹带 2 条 1201（+10、+5），1202 是 +100、-30
  const MIXED = [row(D01, 10), row(D01, 5), row(D02, 100), row(D02, '', 30)];
  const ONLY_02 = [[0, 30], [100, 0]];
  const steps = [];
  const step = (id, templateKey, files, extra = {}) => steps.push({
    id, templateId: templateKey === FILENAME_MAPPING ? FILENAME_MAPPING : templates[templateKey].id, bankName: `${templateKey}行`, files, ...extra
  });

  try {
    database = new AppDatabase(databasePath);
    database.init();

    // ① 三种出错情形
    const seedDone = (key, method) => { seed(key, D30, 1000); seed(key, D01, 1500, { generationMethod: method }); };
    define('甲');
    seedDone('甲', '通过发生额计算');
    step('tool', '甲', [writeSource('甲', `账单-${ACCOUNT}-1202.xlsx`, MIXED)]);
    define('乙');
    seedDone('乙', '人工录入');
    step('manual', '乙', [writeSource('乙', '乙-1202.xlsx', MIXED)]);
    define('丙', { balance: '余额' });
    seedDone('丙', '账单里的余额');
    step('statement', '丙', [writeSource('丙', '丙-1202.xlsx', [
      row(D01, 10, '', { balance: 1495 }), row(D01, 5, '', { balance: 1500 }),
      row(D02, 100, '', { balance: 1600 }), row(D02, '', 30, { balance: 1570 })
    ])]);

    // ② 不该去掉的情形
    define('丁', { single: false, rules: KEEP_REAL });
    seedDone('丁', '通过发生额计算');
    step('off', '丁', [writeSource('丁', '丁-1202.xlsx', MIXED)], { confirmSource: true });
    define('戊');
    seed('戊', D30, 1000);
    step('notDone', '戊', [writeSource('戊', '戊-1202.xlsx', MIXED)]);
    define('己');
    seed('己', D30, 1000);
    appendMissingBalanceSeedRecords(storageRoot, '己行', [{
      merchantId: ACCOUNT, currency: 'USD', billDate: D01, endBalance: 1000, templateName: '己行-GB', carryForward: true
    }], { generationMethod: '通过发生额计算' });
    step('carried', '己', [writeSource('己', '己-1202.xlsx', MIXED)]);
    define('庚', { preprocess: '' });
    seedDone('庚', '通过发生额计算');
    step('filterOff', '庚', [writeSource('庚', '庚-1202.xlsx', MIXED)], { confirmSource: true });

    // ③ 导入路径与顺序
    define('辛', { rules: KEEP_REAL });
    seedDone('辛', '通过发生额计算');
    // 「过滤账单」先去掉 1203 的冻结行，否则最晚一天会变成 1203
    step('rulesFirst', '辛', [writeSource('辛', '辛-1202.xlsx', MIXED.concat([row('2026-12-03', 9, '', { type: '冻结' })]))]);
    define('壬');
    seedDone('壬', '通过发生额计算');
    step('mappingSingle', FILENAME_MAPPING, [writeSource('壬', '壬-1202.xlsx', MIXED)]);
    define('癸');
    seedDone('癸', '通过发生额计算');
    define('子');
    seedDone('子', '通过发生额计算');
    step('mappingMulti', FILENAME_MAPPING, [writeSource('癸', '癸-1202.xlsx', MIXED), writeSource('子', '子-1202.xlsx', MIXED)]);
    define('丑', {
      merchant: '__FIXED__:__MULTI_BIG_ACCOUNT__',
      bigAccounts: [{ merchantId: ACCOUNT, currency: 'USD' }, { merchantId: '6222020000005678', currency: 'USD' }]
    });
    syncStatementBankAccountsFromTemplates(database);
    seedDone('丑', '通过发生额计算');
    step('bigAccount', '丑', [writeSource('丑', '丑-1202.xlsx', MIXED.map((cells) => cells.map((cell, index) => (index === 1 ? '' : cell))))],
      { pick: { merchantId: ACCOUNT, currency: 'USD' } });
    // 1201、1202 两个文件同批；1202 文件里夹带 1201 文件的同一笔
    define('寅', { duplicate: '是' });
    seed('寅', D30, 1000);
    const day1 = [row(D01, 10, '', { note: '同一笔' }), row(D01, 20, '', { note: '一' }), row(D01, 20, '', { note: '一' })];
    const day2 = [row(D01, 10, '', { note: '同一笔' }), row(D02, 70, '', { note: '二' })];
    step('duplicate', '寅', [writeSource('寅', '寅-1202.xlsx', day2), writeSource('寅', '寅-1201.xlsx', day1)]);
    // 同一个文件再导一次：最晚一天照常重做，余额不变
    step('toolAgain', '甲', [path.join(sources, '甲', `账单-${ACCOUNT}-1202.xlsx`)]);

    // 另一个账号缺上一日余额：补录后重新生成，去掉的明细不能回来
    define('午');
    seedDone('午', '通过发生额计算');
    const OTHER = '6222020000005678';
    step('manualBalance', '午', [writeSource('午', '午-1202.xlsx', MIXED.concat([row(D02, 8, '', { account: OTHER })]))],
      { balance: { merchantId: OTHER, currency: 'USD', billDate: D01, endBalance: 200 } });

    // ⑧ 1201 没做过、1202 做过（1060），文件有 1201、1202、1203：去掉 1202，1203 从 1060 接着算
    const D03 = '2026-12-03';
    const seedMiddle = (key, method) => { seed(key, D30, 1000); seed(key, D02, 1060, { generationMethod: method }); };
    define('未');
    seedMiddle('未', '通过发生额计算');
    step('middle', '未', [writeSource('未', '未-1203.xlsx', [row(D01, 10), row(D02, 50), row(D03, 20)])]);
    define('申', { balance: '余额' });
    seedMiddle('申', '账单里的余额');
    step('middleStatement', '申', [writeSource('申', '申-1203.xlsx', [
      row(D01, 10, '', { balance: 1010 }), row(D02, 50, '', { balance: 1060 }), row(D03, 20, '', { balance: 1080 })
    ])]);
    // 等补录另一个账号的余额：补录后重新生成，1203 仍从 1060 接着算
    define('酉');
    seedMiddle('酉', '通过发生额计算');
    step('middleManual', '酉', [writeSource('酉', '酉-1203.xlsx', [row(D01, 10), row(D02, 50), row(D03, 20), row(D03, 8, '', { account: OTHER })])],
      { balance: { merchantId: OTHER, currency: 'USD', billDate: D02, endBalance: 200 } });
    define('戌', { balance: '无' });
    seedDone('戌', '通过发生额计算');
    step('noBalance', '戌', [writeSource('戌', '戌-1202.xlsx', MIXED)]);
    define('亥', { balance: '无' });
    const dayOne = writeSource('亥', '亥-1201.xlsx', [row(D01, 10)]);
    const dayTwo = writeSource('亥', '亥-1202.xlsx', [row(D01, 10), row(D02, 70)]);
    step('batch', '亥', [dayOne, dayTwo]);
    step('batchOnlyOne', '亥', [dayTwo]);
    step('batchTogether', '亥', [dayOne, dayTwo]);
    define('亢');
    step('waiting', '亢', [writeSource('亢', '亢-1202.xlsx', [row(D02, 8)])], {
      leaveWaiting: true
    });
    define('角');
    seedDone('角', '通过发生额计算');
    step('logFailed', '角', [writeSource('角', '角-1202.xlsx', MIXED)], {
      failLog: true, thenBalance: { merchantId: ACCOUNT, currency: 'USD', billDate: D01, endBalance: 200 }
    });
    // Billflow：明细里另一个账号缺上一日余额，任务失败；去掉了什么仍写进任务记录
    define('氐', { channel: true });
    seed('氐', D30, 1000);
    seed('氐', D01, 1500);
    // Billflow：活动日志写不进，任务失败；任务记录里仍有去掉了什么
    define('房', { channel: true });
    seed('房', D30, 1000);
    seed('房', D01, 1500);

    // ④ 保存
    define('卯', { single: false });

    // ⑥ Billflow：渠道模板；首个任务 1202（夹带 1201），第二个任务 1201～1202 换内容重投
    define('辰', { channel: true });
    seed('辰', D30, 1000);
    seed('辰', D01, 1500);
    define('巳', { channel: true, duplicate: '是' });
    seed('巳', D30, 1000);
    database.replaceAutomationInstitutionBindings([
      { institutionCode: 'ONE', ownerKind: 'channel', ownerId: templates['辰'].channelId },
      { institutionCode: 'TWO', ownerKind: 'channel', ownerId: templates['巳'].channelId },
      { institutionCode: 'THREE', ownerKind: 'channel', ownerId: templates['氐'].channelId },
      { institutionCode: 'FOUR', ownerKind: 'channel', ownerId: templates['房'].channelId }
    ]);
    database.close();
    database = null;

    function requestOf(folder, institutionCode, startDate, endDate, filePath, rows) {
      return JSON.stringify({
        version: 1, taskId: `${folder.split('_')[2]}-37cb-49e1-bc66-6f3f94316aae`, folder, institutionCode,
        institutionName: institutionCode, billType: 'B', branch: 'B', operations: ['CONVERT_TRANSACTION', 'GENERATE_BALANCE'],
        expectedFiles: 2, startDate, endDate, createdAt: '2026-12-03T01:00:00.000Z',
        files: [{ name: path.basename(filePath), billType: 'TRANSACTION', bytes: fs.statSync(filePath).size, sha256: sha256File(filePath), rows }]
      }, null, 2);
    }
    function stage(directory, folder, institutionCode, startDate, endDate, filePath, rows, ready) {
      fs.mkdirSync(directory, { recursive: true });
      fs.copyFileSync(filePath, path.join(directory, path.basename(filePath)));
      fs.writeFileSync(path.join(directory, 'request.json'), requestOf(folder, institutionCode, startDate, endDate, filePath, rows));
      if (ready) fs.writeFileSync(path.join(directory, 'READY'), '');
    }
    const T1 = `${D02}_ONE_bbbbbb01_090000`;
    const T2 = `${D02}_TWO_bbbbbb02_090000`;
    stage(path.join(exchange, 'inbox', T1), T1, 'ONE', D02, D02, writeSource('辰', 'ch1.xlsx', MIXED), 4, true);
    const T3 = `${D02}_THREE_bbbbbb03_090000`;
    stage(path.join(exchange, 'inbox', T3), T3, 'THREE', D02, D02, writeSource('氐', 'ch3.xlsx', MIXED.concat([row(D02, 8, '', { account: OTHER })])), 5, true);
    const T4 = `${D02}_FOUR_bbbbbb04_090000`;
    stage(path.join(exchange, 'inbox', T4), T4, 'FOUR', D02, D02, writeSource('房', 'ch4.xlsx', MIXED), 4, true);
    const firstRows = [row(D01, 10, '', { note: '一' }), row(D01, 5, '', { note: '二' }), row(D02, 70, '', { note: '三' })];
    stage(path.join(exchange, 'inbox', T2), T2, 'TWO', D01, D02, writeSource('巳', 'ch2.xlsx', firstRows), 3, true);
    // 换内容：1201 多一笔，且这一笔重复一行。重投时 1201 已有上次写的余额，先撤回才看得出这一行重复
    const changed = path.join(temp, 'changed');
    stage(changed, T2, 'TWO', D01, D02, writeSource('巳', 'ch2-corrected.xlsx', [
      ...firstRows, row(D01, 3, '', { note: '四' }), row(D01, 3, '', { note: '四' })
    ]), 5, false);

    const bundlePath = path.join(temp, 'bundle.json');
    const child = spawnSync(require('electron'), [__filename], {
      cwd: root, encoding: 'utf8', timeout: 240000, killSignal: 'SIGKILL',
      env: {
        ...process.env,
        SINGLE_DATE_FILTER_CHILD: '1',
        SINGLE_DATE_FILTER_PLAN: JSON.stringify({
          steps, exported, exchange, tasks: [T1, T2, T3, T4], failLogTemplateId: templates['房'].id, changedTask: T2, changed, bundlePath,
          saveTemplateId: templates['卯'].id, saveMappings: mappingsOf(), rules: KEEP_REAL,
          bundleTemplateName: templates['甲'].name, bundleTemplateId: templates['甲'].id, bundleMappings: mappingsOf()
        }),
        BILLFLOW_EXCHANGE_ROOT: exchange,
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
    check(true, '真实应用启动，全部步骤跑完且无未处理异常');
    const of = (id) => result.imports[id].result;
    const expectFiltered = (id, key, method, label) => {
      equal([of(id).status, of(id).singleDateDroppedRowCount, of(id).singleDateDroppedLines && of(id).singleDateDroppedLines.length],
        ['success', 2, 2], `${label}：导入成功，去掉 2 行并逐条列出`);
      check(/已去除旧日期明细 2 行/.test(of(id).message), `${label}：提示行数`, of(id).message);
      equal(detailOf(id), ONLY_02, `${label}：明细只有 1202`);
      equal(seedsOf(key).map((item) => item.slice(0, 2)), [[D30, 1000], [D01, 1500], [D02, 1570]], `${label}：1201 仍是 1500，1202 为 1570`);
      equal(seedsOf(key)[1][2], method, `${label}：1201 的生成方式不变`);
    };
    expectFiltered('tool', '甲', '通过发生额计算', '① 按发生额计算，旧余额为工具生成');
    equal(of('tool').singleDateDroppedLines, [
      `账单-${ACCOUNT}-1202.xlsx 第 2 行，账户：${ACCOUNT}（USD），日期：${D01}，收入 10`,
      `账单-${ACCOUNT}-1202.xlsx 第 3 行，账户：${ACCOUNT}（USD），日期：${D01}，收入 5`
    ], '① 弹窗内容：文件、行号、账户、日期、金额');
    expectFiltered('manual', '乙', '人工录入', '① 按发生额计算，旧余额为人工录入');
    expectFiltered('statement', '丙', '账单里的余额', '① 账单里的余额');

    const ALL = [[0, 30], [5, 0], [10, 0], [100, 0]];
    const expectKept = (id, key, expectedSeeds, label, status = 'success') => {
      equal([of(id).status, of(id).singleDateDroppedRowCount, of(id).singleDateDroppedLines], [status, undefined, undefined], `${label}：没有去掉`);
      equal(detailOf(id), ALL, `${label}：明细全部保留`);
      equal(seedsOf(key).map((item) => item.slice(0, 2)), expectedSeeds, `${label}：余额`);
    };
    const UNFILTERED = [[D30, 1000], [D01, 1015], [D02, 1085]];
    // v3.2.38（B220）：夹带的 1201 只有 1015，已有的 1500 不会被静默覆盖，确认后才写入
    ['off', 'filterOff'].forEach((id) => {
      const { status, reason, conflicts, seeds } = result.imports[id].asked;
      equal([status, reason, conflicts, seeds], ['manual-balance-required', 'source', [[D01, 1500, 1015]], [[D30, 1000], [D01, 1500]]],
        `② ${id}：夹带的旧日期与已有余额不同，先确认再覆盖`);
    });
    expectKept('off', '丁', UNFILTERED, '② 未勾选，确认覆盖后', 'warning');
    expectKept('notDone', '戊', UNFILTERED, '② 1201 没做过');
    expectKept('carried', '己', UNFILTERED, '② 1201 是自动结转');
    expectKept('filterOff', '庚', UNFILTERED, '② 「过滤账单」没勾，确认覆盖后', 'warning');

    expectFiltered('rulesFirst', '辛', '通过发生额计算', '③ 先按规则过滤，再判断最晚一天');
    expectFiltered('mappingSingle', '壬', '通过发生额计算', '③ 按文件名映射（单模板）');
    equal([of('mappingMulti').status, of('mappingMulti').singleDateDroppedRowCount, of('mappingMulti').singleDateDroppedLines.length],
      ['success', 4, 4], '③ 按文件名映射（多模板）：两组都去掉并列出');
    for (const key of ['癸', '子']) {
      equal(seedsOf(key).map((item) => item.slice(0, 2)), [[D30, 1000], [D01, 1500], [D02, 1570]], `③ 按文件名映射（多模板）：${key}行余额`);
    }
    equal(result.imports.bigAccount.first.status, 'select-big-account', '③ 选大账号：导入后先选大账号');
    expectFiltered('bigAccount', '丑', '通过发生额计算', '③ 选大账号后');
    equal([result.imports.duplicate.first.status, result.imports.duplicate.first.droppedRowCount], ['duplicate-review', 1],
      '③ 与重复账单过滤一起用：只有 1201 文件里的重复行需要确认');
    equal([of('duplicate').status, of('duplicate').singleDateDroppedRowCount], ['success', 1], '③ 与重复账单过滤一起用：去掉 1202 文件夹带的 1 行');
    equal(detailOf('duplicate'), [[10, 0], [20, 0], [70, 0]], '③ 与重复账单过滤一起用：每笔交易只留一次');
    equal(seedsOf('寅').map((item) => item.slice(0, 2)), [[D30, 1000], [D01, 1030], [D02, 1100]], '③ 与重复账单过滤一起用：余额');
    equal([of('toolAgain').status, of('toolAgain').singleDateDroppedRowCount, detailOf('toolAgain')], ['success', 2, ONLY_02], '③ 同一文件再导一次结果相同');

    const pending = result.imports.manualBalance.first;
    equal([pending.status, pending.singleDateDroppedRowCount, pending.lineCount], ['manual-balance-required', 2, 2], '③ 等待补录余额时也列出去掉的明细');
    equal([of('manualBalance').status, of('manualBalance').singleDateDroppedRowCount, of('manualBalance').singleDateDroppedLines],
      ['success', 2, undefined], '③ 补录后重新生成：提示行数，不再重复弹出明细');
    equal(detailOf('manualBalance'), [[0, 30], [8, 0], [100, 0]], '③ 补录后重新生成：去掉的明细没有回来');
    equal(readBalanceSeedRecords(storageRoot, '午行').map((record) => [record.merchantId.slice(-4), record.billDate, record.endBalance]).sort(), [
      ['1234', D30, 1000], ['1234', D01, 1500], ['1234', D02, 1570], ['5678', D01, 200], ['5678', D02, 208]
    ].sort(), '③ 补录后重新生成：余额');

    // ⑧
    for (const [id, key] of [['middle', '未'], ['middleStatement', '申']]) {
      equal([of(id).status, of(id).singleDateDroppedRowCount, detailOf(id)], ['success', 1, [[10, 0], [20, 0]]], `⑧ 中间一天已做过：${id} 只去掉 1202`);
      equal(seedsOf(key).map((item) => item.slice(0, 2)), [[D30, 1000], [D01, 1010], [D02, 1060], [D03, 1080]], `⑧ 中间一天已做过：${id} 的 1203 从 1060 接着算`);
    }
    equal([result.imports.middleManual.first.status, of('middleManual').status], ['manual-balance-required', 'success'], '⑧ 中间一天已做过：补录后重新生成');
    equal(readBalanceSeedRecords(storageRoot, '酉行').map((record) => [record.merchantId.slice(-4), record.billDate, record.endBalance]).sort(), [
      ['1234', D30, 1000], ['1234', D01, 1010], ['1234', D02, 1060], ['1234', D03, 1080], ['5678', D02, 200], ['5678', D03, 208]
    ].sort(), '⑧ 中间一天已做过：补录后重新生成的余额');
    equal([of('noBalance').status, of('noBalance').singleDateDroppedRowCount, detailOf('noBalance')], ['success', undefined, ALL], '⑧ 不出余额的模板：余额管理里有当天余额也不去掉');
    equal([of('batch').status, of('batch').singleDateDroppedRowCount, detailOf('batch')], ['success', 1, [[10, 0], [70, 0]]], '⑧ 不出余额的模板：按同批文件去掉');
    equal([of('batchOnlyOne').status, of('batchOnlyOne').errorCode, of('batchOnlyOne').preservesSession], ['error', 'DUPLICATE_KEEPER_REPLACEMENT', true], '⑧ 只重新导入其中一个文件：拦下');
    check(/旧日期明细.*一起重新导入/.test(of('batchOnlyOne').message), '⑧ 拦下的原因', of('batchOnlyOne').message);
    equal([of('batchTogether').status, detailOf('batchTogether')], ['success', [[10, 0], [70, 0]]], '⑧ 两个文件一起重新导入：照常');
    equal([of('logFailed').status, of('logFailed').errorCode, of('logFailed').preservesSession], ['error', 'SINGLE_DATE_LOG_FAILED', true], '⑧ 记录写不进日志：不生成');
    equal([result.imports.logFailed.thenBalance.status, readBalanceSeedRecords(storageRoot, '亢行').map((record) => [record.billDate, record.endBalance]).sort()],
      ['success', [[D01, 200], [D02, 208]]], '⑧ 记录写不进日志：上一批仍能继续补录余额');
    equal(seedsOf('角').map((item) => item.slice(0, 2)), [[D30, 1000], [D01, 1500]], '⑧ 记录写不进日志：余额没有变');

    // ④ 保存
    equal(result.save.withoutBoth.status, 'error', '④ 没勾也没有规则：拒绝保存');
    check(/至少设置一条过滤规则/.test(result.save.withoutBoth.message), '④ 拒绝的原因', result.save.withoutBoth.message);
    equal([result.save.singleOnly.status, result.save.afterSingleOnly], ['success', true], '④ 勾选后可以没有规则，读回仍勾选');
    equal([result.save.omitted.status, result.save.afterOmitted], ['success', true], '④ 保存时没带这一项：保持原值');
    equal([result.save.off.status, result.save.afterOff], ['success', false], '④ 取消勾选');

    // ⑤ 模板包
    const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
    equal(bundle.bundleVersion, 13, '⑤ 有模板勾选时写 v13');
    equal(bundle.templates.filter((item) => item.preprocessSingleDateFilter === true).map((item) => item.name).includes(templates['甲'].name), true, '⑤ 包内带勾选');
    equal(bundle.templates.some((item) => item.name === templates['丁'].name && 'preprocessSingleDateFilter' in item), false, '⑤ 未勾选的模板不带这一项');
    equal(result.bundle, { exported: 'success', cleared: false, imported: 'success', restored: true }, '⑤ 取消勾选后导入包，勾选恢复');

    // ⑤ 重启与重复迁移
    for (let round = 0; round < 2; round += 1) {
      database = new AppDatabase(databasePath);
      database.init();
      equal([database.getTemplate(templates['乙'].id).preprocessSingleDateFilter, database.getTemplate(templates['丁'].id).preprocessSingleDateFilter],
        [true, false], `⑤ 第 ${round + 1} 次重新打开主库：勾选还在`);
      database.close();
      database = null;
    }

    // ⑥ Billflow
    const readResult = (folder) => JSON.parse(fs.readFileSync(path.join(exchange, 'outbox', folder, 'result.json'), 'utf8'));
    equal([readResult(T1).status, readResult(T1).files.map((file) => [file.billType, file.rows])], ['ok', [['TRANSACTION', 2], ['BALANCE', 1]]],
      '⑥ Billflow：夹带的 1201 明细去掉，1202 照常交付');
    equal(seedsOf('辰').map((item) => item.slice(0, 2)), [[D30, 1000], [D01, 1500], [D02, 1570]], '⑥ Billflow：1201 余额不变');
    equal(result.firstDelivery.seeds, [[D30, 1000], [D01, 1015], [D02, 1085]], '⑥ Billflow：首次投递 1201～1202，两天都没做过，全部保留');
    equal([readResult(T2).status, readResult(T2).files.map((file) => [file.billType, file.rows])], ['ok', [['TRANSACTION', 4], ['BALANCE', 2]]],
      '⑥ Billflow：换内容重投，1201 的 3 笔都在，重复的 1 行去掉');
    equal(seedsOf('巳').map((item) => item.slice(0, 2)), [[D30, 1000], [D01, 1018], [D02, 1088]], '⑥ Billflow：换内容重投后的余额');
    const taskLog = fs.readFileSync(path.join(storageRoot, 'automation', 'automation_activity_log.txt'), 'utf8');
    check(new RegExp(`旧日期明细已自动去除：2 行，模板编号：${templates['辰'].id}`).test(taskLog), '⑥ Billflow：任务记录写去掉的行数', taskLog.split('\n').slice(-30));
    check(taskLog.includes(`去除旧日期明细 · 第 1 个明细文件（模板编号 ${templates['辰'].id}） 第 2 行，账户号：****1234（USD），日期：${D01}`), '⑥ Billflow：任务记录写去掉的明细（脱敏）');
    equal(readResult(T3).status, 'error', '⑥ Billflow：另一个账号缺上一日余额，任务失败');
    equal(seedsOf('氐').map((item) => item.slice(0, 2)), [[D30, 1000], [D01, 1500]], '⑥ Billflow：任务失败，余额没有变');
    check(taskLog.split('\n').some((item) => item.includes(T3) && /去除旧日期明细（没有交付） · 第 1 个明细文件（模板编号 \d+） 第 2 行/.test(item)), '⑥ Billflow：任务失败也记下去掉了什么',
      taskLog.split('\n').filter((item) => item.includes(T3)));
    equal(readResult(T4).status, 'error', '⑥ Billflow：活动日志写不进，不生成');
    check(taskLog.split('\n').some((item) => item.includes(T4) && item.includes(`模板编号：${templates['房'].id}，任务失败，没有交付`)), '⑥ Billflow：失败的任务记录也写模板编号');
    equal(seedsOf('房').map((item) => item.slice(0, 2)), [[D30, 1000], [D01, 1500]], '⑥ Billflow：活动日志写不进，余额没有变');
    check(taskLog.split('\n').some((item) => item.includes(T4) && item.includes(`去除旧日期明细（没有交付） · 第 1 个明细文件（模板编号 ${templates['房'].id}） 第 2 行`)), '⑥ Billflow：活动日志写不进，任务记录仍有去掉了什么',
      taskLog.split('\n').filter((item) => item.includes(T4)));
    check(/重复账单已自动去重：1 组，去除 1 行/.test(taskLog), '⑥ Billflow：重投时重新查重');

    // ⑦ 日志
    const activityLogs = listFiles(path.join(storageRoot, 'logs')).flatMap((file) => fs.readFileSync(file, 'utf8').split('\n'))
      .filter((item) => item.includes('生成账单前去除旧日期明细（单一日期文件过滤原始账单）'));
    check(activityLogs.length >= 8, '⑦ 每次去掉都有日志', activityLogs.length);
    check(activityLogs.every((item) => /模板编号：\d+/.test(item) && !item.includes('模板名')), '⑦ 日志记模板编号，不写模板名', activityLogs.find((item) => !/模板编号：\d+/.test(item) || item.includes('模板名')));
    equal([...activityLogs, taskLog].filter((item) => item.includes(ACCOUNT)), [], '⑦ 日志不含完整账号（文件名里的账号也不写）');

    console.log(`==== ${passed}/${passed} PASS ====`);
  } finally {
    if (database) database.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function child() {
  const electron = require('electron');
  const { app, dialog } = electron;
  const packageInfo = require('../../package.json');
  app.setAppPath(root);
  app.name = packageInfo.productName || packageInfo.name;
  app.setVersion(packageInfo.version);
  const plan = JSON.parse(process.env.SINGLE_DATE_FILTER_PLAN);
  const storageRoot = path.join(process.env.APP_DOCUMENTS_DIR, STORAGE_DIR_NAME);
  const outboxPath = (folder, name = '') => path.join(plan.exchange, 'outbox', folder, name);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function waitUntil(condition, label, timeoutMs = 60000) {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
      await sleep(200);
    }
  }
  let openPaths = [];
  let savePath = '';
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: openPaths });
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: savePath });
  let messageResponse = 0;
  dialog.showMessageBox = async () => ({ response: messageResponse });

  // 模拟去除记录写不进日志（主进程与本脚本同进程，日志用 fs.appendFileSync 写）
  let failLog = false;
  const appendFileSync = fs.appendFileSync;
  fs.appendFileSync = (target, content, ...rest) => {
    if (String(content).includes('生成账单前去除旧日期明细')
      && (failLog || String(content).includes(`模板编号：${plan.failLogTemplateId}"`))) throw new Error('模拟日志写入失败');
    return appendFileSync(target, content, ...rest);
  };

  let handled = false;
  const timeout = setTimeout(() => { console.error('真实应用验证超时'); app.exit(1); }, 220000);
  app.on('browser-window-created', (_event, window) => {
    if (handled) return;
    handled = true;
    const web = window.webContents;
    const rendererErrors = [];
    web.on('console-message', (_consoleEvent, level, message) => { if (level >= 3) rendererErrors.push(message); });
    const call = (api, ...args) => web.executeJavaScript(`(async () => window.desktopApi.${api}(...${JSON.stringify(args)}))()`);
    web.once('did-finish-load', async () => {
      const state = { imports: {} };
      try {
        await web.executeJavaScript(`(async () => {
          const deadline = performance.now() + 60000;
          while (typeof getRendererStartupValue !== 'function'
            || getRendererStartupValue('renderer-init-complete') === undefined) {
            if (performance.now() >= deadline) throw new Error('等待 Renderer 初始化完成超过 60 秒');
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        })()`);
        for (const step of plan.steps) {
          openPaths = step.files;
          failLog = step.failLog === true;
          const first = await call('files.importFile', step.templateId);
          let result = first;
          if (result.status === 'select-big-account') {
            result = await call('files.completeBigAccountSelection', {
              contextId: result.contextId, assignments: result.rows.map((item) => ({ index: item.index, ...step.pick }))
            });
          }
          if (result.status === 'duplicate-review') {
            result = await call('files.importFile', { duplicateReviewContextId: result.contextId });
          }
          let asked = null;
          if (step.confirmSource) {
            const { reason, sourceConflicts } = result.manualBalancePrompt;
            asked = {
              status: result.status, reason, conflicts: sourceConflicts.map((item) => [item.billDate, item.existingBalance, item.balance]),
              seeds: JSON.parse(fs.readFileSync(path.join(storageRoot, 'balance-seeds', `${step.bankName}.json`), 'utf8')).map((item) => [item.billDate, item.endBalance])
            };
            result = await call('files.saveBalanceSeed', { confirmBalanceSourceKeys: sourceConflicts.map((item) => item.key) });
          } else if (result.status === 'manual-balance-required' && !step.leaveWaiting) result = await call('files.saveBalanceSeed', step.balance);
          failLog = false;
          const thenBalance = step.thenBalance ? await call('files.saveBalanceSeed', step.thenBalance) : null;
          state.imports[step.id] = {
            asked,
            thenBalance,
            first: {
              status: first.status, droppedRowCount: first.droppedRowCount,
              singleDateDroppedRowCount: first.singleDateDroppedRowCount, lineCount: (first.singleDateDroppedLines || []).length
            },
            result
          };
          savePath = path.join(plan.exported, `${step.id}.xlsx`);
          if (['success', 'warning'].includes(result.status)) await call('files.exportDetail', 'current');
        }

        const checkedOf = async (templateId) => (await call('templates.getMappings', templateId)).template.preprocessSingleDateFilter;
        const save = (templateId, mappings, extra) => call('templates.saveMappings', { templateId, mappings, bigAccounts: [], ...extra });
        state.save = {};
        state.save.withoutBoth = await save(plan.saveTemplateId, plan.saveMappings, { preprocessRowFilterRules: [], preprocessSingleDateFilter: false });
        state.save.singleOnly = await save(plan.saveTemplateId, plan.saveMappings, { preprocessRowFilterRules: [], preprocessSingleDateFilter: true });
        state.save.afterSingleOnly = await checkedOf(plan.saveTemplateId);
        state.save.omitted = await save(plan.saveTemplateId, plan.saveMappings, {});
        state.save.afterOmitted = await checkedOf(plan.saveTemplateId);
        state.save.off = await save(plan.saveTemplateId, plan.saveMappings, { preprocessRowFilterRules: plan.rules, preprocessSingleDateFilter: false });
        state.save.afterOff = await checkedOf(plan.saveTemplateId);

        state.bundle = {};
        savePath = plan.bundlePath;
        state.bundle.exported = (await call('templates.exportBundle')).status;
        await save(plan.bundleTemplateId, plan.bundleMappings, { preprocessRowFilterRules: plan.rules, preprocessSingleDateFilter: false });
        state.bundle.cleared = await checkedOf(plan.bundleTemplateId);
        openPaths = [plan.bundlePath];
        // 覆盖已有模板的确认框：第二个按钮是【确认覆盖】
        messageResponse = 1;
        state.bundle.imported = (await call('templates.importBundle')).status;
        messageResponse = 0;
        const restored = (await call('templates.list')).find((item) => item.name === plan.bundleTemplateName);
        state.bundle.restored = await checkedOf(restored.id);

        await call('automation.setEnabled', true);
        await waitUntil(() => plan.tasks.every((folder) => fs.existsSync(outboxPath(folder, 'result.json'))), '任务写出 result.json');
        await sleep(1000);
        state.firstDelivery = {
          result: JSON.parse(fs.readFileSync(outboxPath(plan.changedTask, 'result.json'), 'utf8')),
          seeds: JSON.parse(fs.readFileSync(path.join(storageRoot, 'balance-seeds', '巳行.json'), 'utf8')).map((item) => [item.billDate, item.endBalance])
        };
        const inbox = path.join(plan.exchange, 'inbox', plan.changedTask);
        for (const name of fs.readdirSync(inbox)) fs.rmSync(path.join(inbox, name));
        for (const name of fs.readdirSync(plan.changed)) fs.copyFileSync(path.join(plan.changed, name), path.join(inbox, name));
        const previous = fs.statSync(outboxPath(plan.changedTask, 'result.json')).mtimeMs;
        fs.writeFileSync(path.join(inbox, 'READY'), '');
        await waitUntil(() => fs.existsSync(outboxPath(plan.changedTask, 'result.json'))
          && fs.statSync(outboxPath(plan.changedTask, 'result.json')).mtimeMs !== previous, '换内容重投写出新回执', 30000);
        await sleep(1000);
        await call('automation.setEnabled', false);
        console.log(PREFIX + JSON.stringify({ ok: rendererErrors.length === 0, rendererErrors, ...state }));
      } catch (error) {
        console.log(PREFIX + JSON.stringify({ ok: false, failures: [String(error.stack || error)], rendererErrors, ...state }));
      } finally {
        clearTimeout(timeout);
        app.quit();
      }
    });
  });
  require('../../src/main');
}

if (process.env.SINGLE_DATE_FILTER_CHILD === '1') child();
else {
  try {
    parent();
  } catch (error) {
    console.error('FAILURES', error.stack || error);
    process.exitCode = 1;
  }
}
