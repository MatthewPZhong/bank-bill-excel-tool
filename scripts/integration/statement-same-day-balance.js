// 网银账单：同一天的账单分次导入时，余额不再被静默覆盖（v3.2.38）e2e 集成验证
//   spec：changes/v3.2.38/fix/statement-same-day-balance/spec.md
//   在真实应用（Main + Preload + Renderer）里验证：父进程预置模板、余额与账单文件，子进程启动应用、经渲染层 IPC 逐次导入，
//   每步之后记下余额文件；最后重启应用再导入一轮。
//   ① 分两次导入：提示、余额不变 → 返回后几份一起选得到正确余额 → 确认覆盖才按这次的账单写入；导出所有批次余额不受影响；
//     确认只管当前这次操作，之后换回来换过去再导入仍要重新确认
//   ② 重新导入同一份：上一日余额改过、模板改过都不提示；人工修改过的余额走原有的替换确认
//   ③ 后一份已包含前一份（带上前一天、倒序、序号变了）不提示；内容更正过、同名但内容不同会提示
//   ④ 没有来源信息的旧余额：金额不同提示一次、相同不提示并补上来源；自动结转的余额不提示
//   ⑤ 「账单里的余额」先问来源、再问余额不一致
//   ⑥ 导入路径：渠道（两个子模板）、按文件名映射（多模板）、选大账号、重复账单过滤、存在Pending账单
//   ⑦ Billflow：同一天分在两个任务里时第二个失败、余额不变；放进一个任务照常；换内容重投撤回后放回的原记录仍带来源
//   ⑧ 重启后照样判断；活动日志、回执与自动化日志只写账号末 4 位，不写金额与文件名，模板名里的账号也不写
//   ⑨ 不把另一笔当成同一笔：模板表头以外的流水号、网页表格里写法不同的编号、另一个子模板收支列先后相反；被设置去掉的没有计入
//     （单一日期过滤、Pending 的旧日期与作废），照提示处理后算对；导入时还不出余额的账单也记来源；按文件名映射连续确认几处时，
//     前面写入的覆盖留到最后提示
//   判断规则的边界由 tests/unit/main-process/statement-balance-sources.test.js 覆盖。
//
// 用法：node scripts/integration/statement-same-day-balance.js

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');

const root = path.join(__dirname, '..', '..');
const PREFIX = 'SAME_DAY_BALANCE_RESULT=';
const STORAGE_DIR_NAME = '网银账单生成小助手';
const FILENAME_MAPPING = '__FILENAME_MAPPING__';
const ACCOUNT = '6222020000001234';
const OTHER = '6222020000005678';
const [D0, D1, D2, D4] = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-04'];
const rule = (field, value) => [{ seq: 1, conditions: [{ field, op: '等于', value }] }];
const PENDING_CONFIG = {
  identityFields: ['流水号'],
  rules: { pending: rule('状态', 'pending'), clear: rule('状态', 'paid'), reverse: rule('状态', 'cancel') }
};

let passed = 0;
const failures = [];
// 失败的先记下，全部核对完一起列出
function check(condition, label, detail) {
  if (condition) passed += 1;
  else failures.push(`${label}${detail === undefined ? '' : `：${JSON.stringify(detail)}`}`);
}
function equal(actual, expected, label) {
  check(isDeepStrictEqual(actual, expected), label, { actual, expected });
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
  const { upsertBalanceSeedRecord, writeBalanceSeedRecords } = require('../../src/backend/balance-seed-store');

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-same-day-balance-'));
  const userData = path.join(temp, 'userData');
  const documents = path.join(temp, 'documents');
  const exchange = path.join(temp, 'exchange');
  const sources = path.join(temp, 'sources');
  const exported = path.join(temp, 'exported');
  const storageRoot = path.join(documents, STORAGE_DIR_NAME);
  for (const directory of [userData, storageRoot, sources, exported, path.join(exchange, 'inbox'), path.join(exchange, 'outbox')]) {
    fs.mkdirSync(directory, { recursive: true });
  }

  // 每个模板一套表头（按文件名映射按表头认模板）、一家银行（余额互不影响）
  const headersOf = (key) => {
    const headers = ['序号', '交易日期', '账号', '币种', '收入', '支出', '余额', '流水号', '状态', `备注${key}`];
    // 亥：收入列与支出列先后相反
    if (key === '亥') [headers[4], headers[5]] = [headers[5], headers[4]];
    return headers;
  };
  // 甲行的模板名里带账号，用来核对日志
  const bankOf = (key) => (key === '甲' ? `甲行${ACCOUNT}` : `${key}行`);
  const row = (id, credit, debit, { date = D1, account = ACCOUNT, balance = '', status = 'paid', note = '' } = {}) => (
    [date, account, 'USD', credit, debit, balance, id, status, note]
  );
  // 序号从 1 起按文件里的先后重新编，与银行每次下载重新编号一致
  let fileSeq = 0;
  // outside：各行在模板表头以外的一列（银行后来在末尾加的「渠道流水号」）
  function bill(key, name, rows, { outside = null } = {}) {
    fileSeq += 1;
    const filePath = path.join(sources, String(fileSeq), name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const cells = [headersOf(key), ...rows.map((item, index) => [index + 1, ...item])]
      .map((item, index) => (outside ? [...item, index ? outside[index - 1] : '渠道流水号'] : item));
    if (name.endsWith('.csv')) {
      fs.writeFileSync(filePath, `${cells.map((item) => item.join(',')).join('\r\n')}\r\n`);
    } else if (name.endsWith('.xls')) {
      // 银行网页直接另存的“Excel”
      fs.writeFileSync(filePath, `<html><body><table>${cells.map((item) => `<tr>${item.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</table></body></html>`);
    } else {
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(cells), 'Sheet1');
      XLSX.writeFile(workbook, filePath);
    }
    return filePath;
  }
  // 同一天分成两份的账单：收入 3,000、支出 500，上一日余额 10,000，正确余额 12,500
  const income = row('A1', 3000, '', { balance: 13000 });
  const expense = row('A2', '', 500, { balance: 12500 });
  const morning = (key, name = '上午.csv') => bill(key, name, [income]);
  const afternoon = (key, name = '下午.csv') => bill(key, name, [expense]);

  const map = (templateField, mappedField) => ({ templateField, mappedField, mappedFields: mappedField ? [mappedField] : [] });
  const mappingsOf = ({ balance = '通过发生额计算', merchant = '账号', credit = '收入', duplicate = '', pending = '', singleDate = false } = {}) => [
    map('BillDate', '交易日期'), map('MerchantId', merchant), map('Currency', '币种'),
    map('Credit Amount', credit), map('Debit Amount', '支出'), map('ChannelOrderNo', '流水号'),
    map('Balance', balance), map('过滤账单', singleDate ? '是' : ''), map('重复账单过滤', duplicate), map('存在Pending账单', pending)
  ];

  let database = null;
  const templates = {};
  function seed(key, billDate, endBalance, { account = ACCOUNT, generationMethod = '人工录入' } = {}) {
    upsertBalanceSeedRecord(storageRoot, {
      templateName: `${bankOf(key)}-GB`, merchantId: account, currency: 'USD', billDate, endBalance, generationMethod, overwrite: true
    });
  }
  function define(key, { bigAccounts = [], channel = false, seeded = true, ...mappingOptions } = {}) {
    const name = `${bankOf(key)}-GB`;
    const template = database.upsertTemplate({ name, sourceFileName: `${name}.xlsx`, headers: headersOf(key) });
    const saved = database.saveMappings(template.id, mappingsOf(mappingOptions), bigAccounts, [], undefined, null, {
      ...(mappingOptions.pending ? { pendingBillConfig: PENDING_CONFIG } : {}),
      ...(mappingOptions.singleDate ? { preprocessRowFilterRules: [], preprocessSingleDateFilter: true } : {}),
      // channel：true 新建渠道，编号为加入已有渠道
      ...(channel ? { channelAssignment: channel === true ? { mode: 'create' } : { mode: 'join', channelId: channel } } : {})
    });
    templates[key] = { id: template.id, name, bankName: bankOf(key), channelId: channel ? saved.channelAssignment.channelId : null };
    if (seeded) seed(key, D0, 10000);
  }
  const firstRun = [];
  const secondRun = [];
  const add = (list, id, keys, kind, extra = {}) => {
    const watch = [].concat(keys);
    list.push({ id, kind, templateId: watch.length > 1 ? FILENAME_MAPPING : templates[watch[0]].id, watch: watch.map((key) => templates[key]), ...extra });
  };
  const step = (id, keys, files, extra = {}) => add(firstRun, id, keys, 'import', { files, ...extra });

  try {
    database = new AppDatabase(path.join(userData, 'tool-data.sqlite'));
    database.init();

    // ① 文件名、模板名带账号，用来核对日志脱敏
    define('甲');
    const [am, pm] = [morning('甲', `上午-${ACCOUNT}.csv`), afternoon('甲', `下午-${ACCOUNT}.csv`)];
    step('a1', '甲', [am]);
    step('a2', '甲', [pm]);
    add(firstRun, 'a2detail', '甲', 'export', { api: 'files.exportDetail', scope: 'current' });
    add(firstRun, 'a2current', '甲', 'export', { api: 'files.exportBalance', scope: 'current' });
    add(firstRun, 'a3', '甲', 'export', { api: 'files.exportBalance', scope: 'all' });
    step('a4', '甲', [am]);
    step('a5', '甲', [am, pm]);
    step('a6', '甲', [pm], { wrongKeys: true, confirm: true, exportError: true });
    step('a7', '甲', [pm]);
    // 确认按第 2 份覆盖、再确认按第 1 份覆盖，回到第 2 份第一次提示时的情形
    define('日');
    const turns = [morning('日'), afternoon('日')];
    step('o1', '日', [turns[0]]);
    step('o2', '日', [turns[1]], { confirm: true });
    step('o3', '日', [turns[0]], { confirm: true });
    step('o4', '日', [turns[1]]);

    // ②
    define('乙');
    const same = bill('乙', '账单.csv', [row('A1', 3000, '', { note: 2000 })]);
    step('b1', '乙', [same]);
    step('b2', '乙', [same], { edit: [D0, 11000] });
    step('b3', '乙', [same], { mappings: mappingsOf({ credit: '备注乙' }) });
    step('b4', '乙', [same], { edit: [D1, 1], confirm: true });

    // ③
    define('丙');
    const dayOne = [row('A1', 100, ''), row('A2', '', 20)];
    step('c1', '丙', [bill('丙', '1日.xlsx', dayOne)]);
    step('c2', '丙', [bill('丙', '2日.xlsx', [...dayOne, row('B1', 30, '', { date: D2 })])]);
    step('c3', '丙', [bill('丙', '2日-倒序.xlsx', [row('B2', '', 10, { date: D2 }), row('B1', 30, '', { date: D2 }), ...dayOne.slice().reverse()])]);
    step('c4', '丙', [bill('丙', '更正.xlsx', [row('A1', 120, ''), row('A2', '', 20), row('B1', 30, '', { date: D2 }), row('B2', '', 10, { date: D2 })])]);
    define('丁');
    step('d1', '丁', [morning('丁', '明细.csv')]);
    step('d2', '丁', [afternoon('丁', '明细.csv')]);

    // ④ 升级前生成的余额；自动结转
    define('戊');
    seed('戊', D1, 13000, { generationMethod: '通过发生额计算' });
    const legacy = afternoon('戊');
    step('e1', '戊', [legacy], { confirm: true });
    step('e2', '戊', [legacy]);
    define('己');
    seed('己', D1, 13000, { generationMethod: '通过发生额计算' });
    step('f1', '己', [morning('己')]);
    define('午', { seeded: false });
    writeBalanceSeedRecords(storageRoot, '午行', [[D0, {}], [D1, { carryForward: true }]].map(([billDate, extra]) => ({
      merchantId: ACCOUNT, currency: 'USD', billDate, endBalance: 10000, templateName: '午行-GB', generationMethod: '通过发生额计算',
      updatedAt: '2026-12-01T00:00:00.000Z', ...extra
    })));
    step('f2', '午', [morning('午')]);

    // ⑤
    define('庚', { balance: '余额' });
    step('g1', '庚', [morning('庚')]);
    step('g2', '庚', [afternoon('庚')], { confirm: true });

    // ⑥ 一个渠道两个子模板，余额按渠道名（新建渠道的那个模板）记
    define('癸', { channel: true });
    define('子', { channel: templates['癸'].channelId });
    const channelFiles = [morning('癸'), afternoon('子')];
    step('h1', ['癸', '子'], [channelFiles[0]]);
    step('h2', ['癸', '子'], [channelFiles[1]]);
    add(firstRun, 'h3', ['癸', '子'], 'export', { api: 'files.exportBalance', scope: 'all' });
    step('h4', ['癸', '子'], channelFiles);
    // 两个普通模板一起导入，只有一个分了次
    define('辛');
    define('壬');
    step('i1', ['辛', '壬'], [morning('辛'), morning('壬', '上午-壬.csv')]);
    step('i2', ['辛', '壬'], [afternoon('辛'), bill('壬', '全天.csv', [income, expense])]);
    step('i3', ['辛', '壬'], [afternoon('辛', '下午-2.csv'), bill('壬', '全天-2.csv', [income, expense])], { confirm: true });
    define('丑', { merchant: '__FIXED__:__MULTI_BIG_ACCOUNT__', bigAccounts: [ACCOUNT, OTHER].map((merchantId) => ({ merchantId, currency: 'USD' })) });
    syncStatementBankAccountsFromTemplates(database);
    const pick = { merchantId: ACCOUNT, currency: 'USD' };
    step('j1', '丑', [bill('丑', '上午.csv', [row('A1', 3000, '', { account: '' })])], { pick });
    step('j2', '丑', [bill('丑', '下午.csv', [row('A2', '', 500, { account: '' })])], { pick });
    // 两份账单有一笔相同（整行相同才算重复），去重后只计一次。只重选其中一份：同一次运行里由原有的跨文件去重保护拒绝，重启后会提示
    define('巳', { duplicate: '是' });
    const overlapped = [
      bill('巳', '第1份.xlsx', [row('A2', '', 500), row('A1', 3000, '')]),
      bill('巳', '第2份.xlsx', [row('A2', '', 500), row('A3', 40, '')])
    ];
    step('k1', '巳', overlapped);
    step('k2', '巳', [overlapped[1]]);
    step('k3', '巳', overlapped);

    // 存在Pending账单：同一天重新下载只是状态变了，不算换了交易
    define('寅', { pending: '是' });
    const pendingDay = (status) => [row('P1', 7, '', { status }), row('A1', 100, '')];
    step('l1', '寅', [bill('寅', '1日.xlsx', pendingDay('pending'))]);
    step('l2', '寅', [bill('寅', '1日-再次下载.xlsx', pendingDay('cancel'))]);
    // 12-02 只有一笔取消（反向明细按记录计入），再单独导入当天的另一份：不提示，反向明细照样计入
    define('卯', { pending: '是' });
    seed('卯', D1, 500, { account: OTHER });
    step('m1', '卯', [bill('卯', '1日.xlsx', pendingDay('pending'))]);
    const reversedDay = bill('卯', '2日-1.xlsx', [...pendingDay('cancel'), row('Z1', 8, '', { date: D2, account: OTHER })]);
    step('m2', '卯', [reversedDay]);
    step('m3', '卯', [bill('卯', '2日-2.xlsx', [row('B1', 50, '', { date: D2 })])]);
    step('m4', '卯', [reversedDay]);
    // 过渡态的那笔在第一份里：单独导第二份时提示，两份一起重选后仍记着这一笔
    define('辰', { pending: '是' });
    const splitPending = [bill('辰', '上午.xlsx', [row('P1', 7, '', { status: 'pending' })]), bill('辰', '下午.xlsx', [row('A1', 100, '')])];
    step('n1', '辰', [splitPending[0]]);
    step('n2', '辰', [splitPending[1]]);
    step('n3', '辰', splitPending);

    // ⑨ 一个渠道两个子模板，收支列先后相反：甲份收入 100，乙份支出 100，两行按位置看一模一样
    define('戌', { channel: true });
    define('亥', { channel: templates['戌'].channelId });
    const reversedColumns = [bill('戌', '收入在前.csv', [row('A1', 100, '')]), bill('亥', '支出在前.csv', [row('A1', 100, '')])];
    step('t1', ['戌', '亥'], [reversedColumns[0]]);
    step('t2', ['戌', '亥'], [reversedColumns[1]]);
    step('t3', ['戌', '亥'], reversedColumns);
    // 两笔只有模板表头以外的流水号不同
    define('金');
    const outsideIds = ['T100', 'T200'].map((id) => bill('金', `${id}.csv`, [row('', 100, '')], { outside: [id] }));
    step('u1', '金', [outsideIds[0]]);
    step('u2', '金', [outsideIds[1]]);
    step('u3', '金', outsideIds);
    // 网页表格：读取库把流水号 1E05 与 100000 读成同一个数
    define('银');
    const webFiles = ['1E05', '100000'].map((id) => bill('银', `${id}.xls`, [row(id, 100, '', { date: '20261201' })]));
    step('u4', '银', [webFiles[0]]);
    step('u5', '银', [webFiles[1]]);
    step('u6', '银', webFiles);
    // 单一日期过滤：两天的那份再与 12-01 的另一份一起选时，它的 12-01 两笔被当成夹带的旧明细去掉；取消过滤后再一起导入
    define('木', { singleDate: true });
    const filteredFiles = [bill('木', '两天.csv', [row('A1', 100, ''), row('A2', 200, ''), row('B1', 5, '', { date: D2 })]), bill('木', '另一份.csv', [row('A3', 7, '')])];
    step('v1', '木', [filteredFiles[0]]);
    step('v2', '木', filteredFiles);
    step('v3', '木', filteredFiles, { mappings: mappingsOf() });
    // Pending 旧日期：第一份再导入一次时 12-01 已经做过、去掉；另一份返回重选后导出所有批次，12-01 只剩另一份的一笔。
    //   照提示删除 12-01 的余额，再两份一起导入
    define('月', { pending: '是' });
    const oldDay = [bill('月', '第一份.xlsx', [income, row('B1', 10, '', { date: D2 })]), bill('月', '另一份.xlsx', [expense])];
    step('y1', '月', [oldDay[0]]);
    step('y2', '月', [oldDay[0]]);
    step('y3', '月', [oldDay[1]]);
    add(firstRun, 'y4', '月', 'export', { api: 'files.exportBalance', scope: 'all' });
    step('y5', '月', oldDay, { edit: [D1, null] });
    // Pending 作废：单独导入的另一份里没有过渡态的那一笔，被当成作废；导出所有批次时没有计入。两份一起选则照样计入
    define('星', { pending: '是' });
    const voidedDay = [bill('星', '早.xlsx', [row('P1', 3000, '', { status: 'pending' }), row('A1', 10, '')]), bill('星', '晚.xlsx', [expense])];
    step('z1', '星', [voidedDay[0]]);
    step('z2', '星', [voidedDay[1]]);
    add(firstRun, 'z3', '星', 'export', { api: 'files.exportBalance', scope: 'all' });
    // 仍确认覆盖：之后再导出所有批次不再询问，给出确认时生成的那一份（带原来的“已覆盖”提示）
    add(firstRun, 'z3confirm', '星', 'export', { api: 'files.exportBalance', scope: 'all', confirm: true });
    add(firstRun, 'z3again', '星', 'export', { api: 'files.exportBalance', scope: 'all' });
    step('z4', '星', voidedDay);
    // 第 1 份导入时模板还不出余额，之后改为出余额：导出所有批次时两份都认得出来源
    define('水', { balance: '' });
    step('w1', '水', [morning('水')]);
    step('w2', '水', [afternoon('水')], { mappings: mappingsOf() });
    add(firstRun, 'w3', '水', 'export', { api: 'files.exportBalance', scope: 'all' });
    step('w4', '水', [afternoon('水')]);
    // 两个模板一起导入：火行要确认覆盖，土行 12-04 与 12-01 之间断档
    define('火');
    define('土');
    step('x1', ['火', '土'], [morning('火'), morning('土', '上午-土.csv')]);
    step('x2', ['火', '土'], [afternoon('火'), bill('土', '4日.csv', [row('D1', 1, '', { date: D4 })])], { confirm: true, exportError: true });

    // ⑦ 酉行先在界面导入一份，之后由任务覆盖
    define('申', { channel: true });
    define('酉', { channel: true });
    step('q0', '酉', [morning('酉')]);
    database.replaceAutomationInstitutionBindings([
      { institutionCode: 'ONE', ownerKind: 'channel', ownerId: templates['申'].channelId },
      { institutionCode: 'TWO', ownerKind: 'channel', ownerId: templates['酉'].channelId }
    ]);

    // ⑧ 重启前导入一份，重启后再导入另一份
    define('未');
    const restarted = [morning('未'), afternoon('未')];
    step('r1', '未', [restarted[0]]);
    [['r2', [restarted[1]]], ['r3', restarted], ['r4', [restarted[0]]]].forEach(([id, files]) => add(secondRun, id, '未', 'import', { files }));
    [['s1', [overlapped[1]]], ['s2', overlapped]].forEach(([id, files]) => add(secondRun, id, '巳', 'import', { files }));
    database.close();
    database = null;

    const deliveries = [];
    function deliver(id, folder, key, files) {
      const directory = path.join(temp, 'deliveries', id);
      fs.mkdirSync(directory, { recursive: true });
      const listed = files.map((filePath, index) => {
        const name = `statement-${index + 1}.csv`;
        fs.copyFileSync(filePath, path.join(directory, name));
        const rows = fs.readFileSync(filePath, 'utf8').trim().split('\r\n').length - 1;
        return { name, billType: 'TRANSACTION', bytes: fs.statSync(filePath).size, sha256: sha256File(filePath), rows };
      });
      const institutionCode = folder.split('_')[1];
      fs.writeFileSync(path.join(directory, 'request.json'), JSON.stringify({
        version: 1, taskId: `${folder.split('_')[2]}-37cb-49e1-bc66-6f3f94316aae`, folder, institutionCode, institutionName: institutionCode,
        billType: 'B', branch: 'B', operations: ['CONVERT_TRANSACTION', 'GENERATE_BALANCE'], expectedFiles: 2,
        startDate: D1, endDate: D1, createdAt: '2026-12-02T01:00:00.000Z', files: listed
      }, null, 2));
      deliveries.push({ id, folder, directory, watch: [templates[key]] });
    }
    const [T1, T2, T3] = ['ONE_dddddd01', 'ONE_dddddd02', 'TWO_dddddd03'].map((suffix) => `${D1}_${suffix}_090000`);
    const taskFiles = [morning('申'), afternoon('申')];
    deliver('p1', T1, '申', [taskFiles[0]]);
    deliver('p2', T2, '申', [taskFiles[1]]);
    deliver('p1again', T1, '申', [taskFiles[0]]);
    deliver('p2both', T2, '申', taskFiles);
    deliver('q1', T3, '酉', [bill('酉', '全天.csv', [income, expense])]);
    deliver('q2', T3, '酉', [bill('酉', '全天-多一笔.csv', [income, expense, row('A3', '', 100)])]);
    deliver('q3', T3, '酉', [afternoon('酉')]);

    const run = (steps, tasks) => {
      const child = spawnSync(require('electron'), [__filename], {
        cwd: root, encoding: 'utf8', timeout: 240000, killSignal: 'SIGKILL',
        env: {
          ...process.env,
          SAME_DAY_BALANCE_CHILD: '1',
          SAME_DAY_BALANCE_PLAN: JSON.stringify({ steps, exported, exchange, deliveries: tasks }),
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
      return result;
    };
    const first = run(firstRun, deliveries);
    const second = run(secondRun, []);
    check(true, '真实应用启动两次，全部步骤跑完且无未处理异常');

    const imports = { ...first.steps, ...second.steps };
    const of = (id) => imports[id] || first.tasks[id];
    // 某天的余额与来源：[余额, 来源文件（名称×行数）]，没有来源信息时为 null
    const dayOf = (id, key, billDate = D1, account = ACCOUNT) => {
      const record = of(id).seeds[bankOf(key)].find((item) => item.merchantId === account && item.billDate === billDate);
      return record && [record.endBalance, record.sourceFiles ? record.sourceFiles.map((item) => `${item.name}×${item.rowCount}`) : null];
    };
    const outcome = (id) => [of(id).status, of(id).chain];
    const detailOf = (id) => String(of(id).conflicts[0]?.detail);
    const conflictsOf = (id) => of(id).conflicts.map((item) => [item.merchantId, item.billDate, item.existingBalance, item.balance, item.missingFileNames]);
    const DONE = ['success', []];
    // 确认之后带报错文件，结果是 warning
    const confirmed = (...chain) => ['warning', chain];
    const ASKED = ['manual-balance-required', ['source']];

    // ①
    equal([outcome('a1'), dayOf('a1', '甲')], [DONE, [13000, [`上午-${ACCOUNT}.csv×1`]]], '① 第 1 份：照常生成，记录写明来自哪个文件');
    equal([outcome('a2'), dayOf('a2', '甲')], [ASKED, dayOf('a1', '甲')], '① 单独导入第 2 份：提示，余额不变');
    equal([of('a2').message, of('a2').detailReady, of('a2').balanceReady, of('a2').allBalanceReady],
      ['当天已有余额，这次的账单可能没有包含当天的全部交易（1 处），请返回重选或确认覆盖', true, false, true],
      '① 提示文字；明细可以导出，当前批次的余额没有生成，所有批次的余额仍可导出');
    equal(of('e1').allBalanceReady, false, '① 只导入过一批时没有别的批次可以一起算');
    equal([conflictsOf('a2'), detailOf('a2')], [
      [[ACCOUNT, D1, 13000, 9500, [`上午-${ACCOUNT}.csv`]]],
      `已有余额 13,000.00（来自 上午-${ACCOUNT}.csv），本次余额 9,500.00（来自 下午-${ACCOUNT}.csv）`
    ], '① 列出账户、日期、已有余额与来源文件、本次余额');
    equal(of('a2detail').status, 'success', '① 等待确认时明细照常导出');
    equal([of('a2current').status, of('a2current').message, dayOf('a2current', '甲')], ['error', '暂无可导出的余额账单', dayOf('a1', '甲')], '① 等待确认时当前批次没有余额可导出，不写余额');
    const both = [`上午-${ACCOUNT}.csv×1`, `下午-${ACCOUNT}.csv×1`];
    equal([outcome('a3'), dayOf('a3', '甲')], [DONE, [12500, both]], '① 导出所有批次余额：两份一起计算，不提示');
    const allSheet = XLSX.readFile(path.join(exported, 'a3.xlsx'));
    equal(XLSX.utils.sheet_to_json(allSheet.Sheets[allSheet.SheetNames[0]]).map((item) => Number(item['期末余额'])), [12500], '① 导出的余额文件是两份合计的余额');
    equal([outcome('a4'), conflictsOf('a4'), dayOf('a4', '甲')], [ASKED, [[ACCOUNT, D1, 12500, 13000, [`下午-${ACCOUNT}.csv`]]], [12500, both]],
      '① 两份一起算过，再只重导第 1 份：提示缺的是第 2 份，余额不变');
    equal([outcome('a5'), dayOf('a5', '甲')], [DONE, [12500, both]], '① 返回后两份一起选：余额正确，不提示');
    equal(of('a6').wrongKeys, ['error', 12500], '① 确认的内容与提示对不上：拒绝，余额不变');
    equal([outcome('a6'), dayOf('a6', '甲')], [confirmed('source'), [9500, [`下午-${ACCOUNT}.csv×1`]]], '① 确认覆盖：只按这次的账单计算并写入，来源改为这次的文件');
    check(/1处当天已有的余额已按本次账单覆盖/.test(of('a6').message) && of('a6').errorReportReady, '① 确认覆盖后的结果说明覆盖了几处', of('a6').message);
    const reportOf = (id) => listFiles(exported).filter((file) => path.basename(file).startsWith(`${id}-report`)).map((file) => fs.readFileSync(file, 'utf8')).join('');
    const reportText = reportOf('a6');
    check(reportText.includes('已确认只按本次账单计算并覆盖') && reportText.includes('已有余额 12,500.00') && reportText.includes('本次余额 9,500.00'),
      '① 报错文件写明被覆盖的余额与来源', reportText.slice(0, 400));
    equal([outcome('a7'), dayOf('a7', '甲')], [DONE, [9500, [`下午-${ACCOUNT}.csv×1`]]], '① 确认过之后重新导入同一份：不再提示');
    equal([outcome('o2'), dayOf('o2', '日'), outcome('o3'), dayOf('o3', '日')],
      [confirmed('source'), [9500, ['下午.csv×1']], confirmed('source'), [13000, ['上午.csv×1']]], '① 先后确认按另一份覆盖');
    equal([outcome('o4'), conflictsOf('o4'), dayOf('o4', '日')], [ASKED, [[ACCOUNT, D1, 13000, 9500, ['上午.csv']]], [13000, ['上午.csv×1']]],
      '① 再导入确认过的那一份：重新询问，余额不变');

    // ②
    equal([outcome('b1'), dayOf('b1', '乙')], [DONE, [13000, ['账单.csv×1']]], '② 第一次导入');
    equal([outcome('b2'), dayOf('b2', '乙')], [DONE, [14000, ['账单.csv×1']]], '② 上一日余额改过后重新导入同一份：不提示，余额随之更新');
    equal([outcome('b3'), dayOf('b3', '乙')], [DONE, [13000, ['账单.csv×1']]], '② 模板的收入列改过后重新导入同一份：不提示');
    equal([outcome('b4'), dayOf('b4', '乙')], [confirmed('seed-replace'), [13000, ['账单.csv×1']]], '② 人工修改过的当天余额：走原有的替换确认，不重复问来源');

    // ③
    equal([dayOf('c1', '丙'), outcome('c2'), dayOf('c2', '丙'), dayOf('c2', '丙', D2)],
      [[10080, ['1日.xlsx×2']], DONE, [10080, ['2日.xlsx×2']], [10110, ['2日.xlsx×1']]], '③ 次日的账单带上前一天：不提示');
    equal([outcome('c3'), dayOf('c3', '丙'), dayOf('c3', '丙', D2)], [DONE, [10080, ['2日-倒序.xlsx×2']], [10100, ['2日-倒序.xlsx×2']]],
      '③ 重新下载的账单改成倒序、序号重排、多了一笔：不提示');
    equal([outcome('c4'), conflictsOf('c4'), dayOf('c4', '丙')], [ASKED, [[ACCOUNT, D1, 10080, 10100, ['2日-倒序.xlsx']]], [10080, ['2日-倒序.xlsx×2']]],
      '③ 前一天的一笔金额被更正：只提示前一天，次日的交易都还在');
    equal([outcome('d2'), dayOf('d2', '丁')], [ASKED, [13000, ['明细.csv×1']]], '③ 同名但内容不同：选了覆盖旧记录仍会提示，余额不变');
    check(detailOf('d2').endsWith('；没有包含 明细.csv 的交易（文件名相同，内容不同）'), '③ 提示写明同名但内容不同', detailOf('d2'));

    // ④
    equal([outcome('e1'), dayOf('e1', '戊')], [confirmed('source'), [9500, ['下午.csv×1']]], '④ 没有来源信息、金额不同：提示一次，确认后记上来源');
    check(/已有余额 13,000\.00（没有记录来自哪些文件，可能是升级前生成的），本次余额 9,500\.00/.test(detailOf('e1')), '④ 说明无法确认来自哪些文件', detailOf('e1'));
    equal(outcome('e2'), DONE, '④ 之后重新导入同一份不再提示');
    equal([outcome('f1'), dayOf('f1', '己')], [DONE, [13000, ['上午.csv×1']]], '④ 没有来源信息、金额相同：不提示，补上来源');
    equal([outcome('f2'), dayOf('f2', '午')], [DONE, [13000, ['上午.csv×1']]], '④ 当天只有自动结转的余额：不提示');

    // ⑤
    equal([dayOf('g1', '庚'), outcome('g2'), dayOf('g2', '庚')], [[13000, ['上午.csv×1']], confirmed('source', 'mismatch'), [12500, ['下午.csv×1']]],
      '⑤ 账单里的余额：先问来源，确认后仍要确认余额不一致');

    // ⑥
    equal([dayOf('h1', '癸'), outcome('h2'), dayOf('h2', '癸')], [[13000, ['上午.csv×1']], ASKED, [13000, ['上午.csv×1']]], '⑥ 渠道：另一个子模板的账单单独导入时提示');
    equal([outcome('h3'), dayOf('h3', '癸')], [DONE, [12500, ['上午.csv×1', '下午.csv×1']]], '⑥ 渠道：导出所有批次余额，两个子模板一起计算');
    equal([outcome('h4'), dayOf('h4', '癸')], [DONE, [12500, ['上午.csv×1', '下午.csv×1']]], '⑥ 渠道：两份一起导入不提示');
    equal([outcome('i1'), dayOf('i1', '辛'), dayOf('i1', '壬')], [DONE, [13000, ['上午.csv×1']], [13000, ['上午-壬.csv×1']]], '⑥ 按文件名映射：两个模板各自生成');
    equal([outcome('i2'), of('i2').conflicts.map((item) => item.templateName), dayOf('i2', '辛'), dayOf('i2', '壬')],
      [ASKED, ['辛行-GB'], [13000, ['上午.csv×1']], [12500, ['全天.csv×2']]], '⑥ 按文件名映射：只提示分了次的那个模板，另一个照常写入');
    equal([outcome('i3'), dayOf('i3', '辛'), dayOf('i3', '壬')], [confirmed('source'), [9500, ['下午-2.csv×1']], [12500, ['全天-2.csv×2']]],
      '⑥ 按文件名映射：确认后全部模板重算');
    equal([outcome('j1'), dayOf('j1', '丑'), outcome('j2'), dayOf('j2', '丑')], [DONE, [13000, ['上午.csv×1']], ASKED, [13000, ['上午.csv×1']]],
      '⑥ 选大账号之后生成的余额同样记来源、同样提示');
    equal([outcome('k1'), dayOf('k1', '巳')], [DONE, [12540, ['第1份.xlsx×2', '第2份.xlsx×1']]], '⑥ 重复账单过滤：去掉的行不计入余额与来源');
    equal([outcome('k2'), dayOf('k2', '巳'), outcome('k3'), dayOf('k3', '巳')], [['error', []], dayOf('k1', '巳'), DONE, dayOf('k1', '巳')],
      '⑥ 重复账单过滤：只重选其中一份时不导入（原有保护），余额不变；两份都选不提示');
    equal([dayOf('l1', '寅'), outcome('l2'), dayOf('l2', '寅')], [[10107, ['1日.xlsx×2']], DONE, [10100, ['1日-再次下载.xlsx×1']]],
      '⑥ Pending：同一天重新下载、只是状态变成取消：不提示，已取消的不计入');
    equal([dayOf('m1', '卯'), outcome('m2'), dayOf('m2', '卯', D2)], [[10107, ['1日.xlsx×2']], DONE, [10100, []]], '⑥ Pending：当天只有反向明细，来源为空');
    equal([outcome('m3'), dayOf('m3', '卯', D2)], [DONE, [10150, ['2日-2.xlsx×1']]], '⑥ Pending：再单独导入当天的另一份，反向明细照样计入，不提示');
    equal([outcome('m4'), dayOf('m4', '卯', D2)], [DONE, dayOf('m3', '卯', D2)], '⑥ Pending：再重导该账户当天没有交易的那一份：当天余额不重算，保持不变');
    equal([outcome('n2'), dayOf('n2', '辰')], [ASKED, [10007, ['上午.xlsx×1']]], '⑥ Pending：过渡态的账单在第一份里，单独导第二份时提示，余额不变');
    equal([outcome('n3'), dayOf('n3', '辰'), of('n3').pending], [DONE, [10107, ['上午.xlsx×1', '下午.xlsx×1']], ['P1 open']], '⑥ Pending：两份一起重选，过渡态的账单只记一笔');

    // ⑦
    equal([of('p1').result.status, dayOf('p1', '申')], ['ok', [13000, ['statement-1.csv×1']]], '⑦ 第一个任务照常完成');
    equal([of('p2').result.status, of('p2').outbox, dayOf('p2', '申')], ['error', ['result.json'], [13000, ['statement-1.csv×1']]],
      '⑦ 同一天的另一份在另一个任务里：失败、不交付，余额不变');
    equal(of('p2').result.message, '当天已有余额，这次的账单可能没有包含当天的全部交易（****1234（USD））：请把同一天的账单放进同一个任务重新投递；'
      + '这次的账单已是当天的全部交易时，先在「设置 → 余额管理」删除这些账号当天的余额再投递', '⑦ 回执写明怎么处理，只写账号末 4 位');
    equal([of('p1again').result.status, dayOf('p1again', '申')], ['ok', dayOf('p1', '申')], '⑦ 同一内容重新投递照旧');
    equal([of('p2both').result.status, dayOf('p2both', '申')], ['ok', [12500, ['statement-1.csv×1', 'statement-2.csv×1']]], '⑦ 把两份放进同一个任务：余额正确');
    equal([dayOf('q0', '酉'), of('q1').result.status, dayOf('q1', '酉')], [[13000, ['上午.csv×1']], 'ok', [12500, ['statement-1.csv×2']]],
      '⑦ 任务的账单已包含界面上导入过的那一份：照常覆盖');
    equal([of('q2').result.status, dayOf('q2', '酉')], ['ok', [12400, ['statement-1.csv×3']]], '⑦ 换内容重投：放回的原记录仍带来源，能认出已包含');
    equal([of('q3').result.status, dayOf('q3', '酉')], ['error', dayOf('q2', '酉')], '⑦ 换内容重投、缺了界面上导入过的那一份：失败，余额还原为这次投递之前');
    const taskReports = listFiles(path.join(storageRoot, 'error-reports')).map((file) => fs.readFileSync(file, 'utf8')).filter((text) => text.includes('当天已有余额'));
    check(taskReports.some((text) => text.includes(`账号 ${ACCOUNT}（USD），${D1}，已有 13000（来自 上午.csv），本次 9500（来自 statement-1.csv）`)),
      '⑦ 本机报错文件写明已有余额来自哪个文件', taskReports);

    // ⑧
    equal([outcome('r2'), dayOf('r2', '未')], [ASKED, [13000, ['上午.csv×1']]], '⑧ 重启后单独导入第 2 份：仍然提示，余额不变');
    equal([outcome('r3'), dayOf('r3', '未')], [DONE, [12500, ['上午.csv×1', '下午.csv×1']]], '⑧ 重启后两份一起导入：不提示，余额正确');
    equal([outcome('r4'), dayOf('r4', '未')], [ASKED, [12500, ['上午.csv×1', '下午.csv×1']]], '⑧ 重启后只重导第 1 份：提示');
    equal([outcome('s1'), conflictsOf('s1').map((item) => item[4]), dayOf('s1', '巳'), outcome('s2'), dayOf('s2', '巳')],
      [ASKED, [['第1份.xlsx']], dayOf('k1', '巳'), DONE, dayOf('k1', '巳')], '⑧ 重启后只重选去重过的其中一份：提示，余额不变；两份都选不提示');
    const activityLogs = listFiles(path.join(storageRoot, 'logs')).flatMap((file) => fs.readFileSync(file, 'utf8').split('\n'));
    const [waitingLogs, confirmedLogs] = ['等待重选或确认覆盖', '已确认只按本次账单计算并覆盖'].map((text) => activityLogs.filter((line) => line.includes(text)));
    check(waitingLogs.length >= 10 && confirmedLogs.length >= 4, '⑧ 活动日志记下提示与确认', [waitingLogs.length, confirmedLogs.length]);
    const conflictLogLines = [...waitingLogs, ...confirmedLogs].flatMap((line) => JSON.parse(line).details).filter((text) => text.includes('已有余额'));
    check(conflictLogLines.includes(`账户号：****1234（USD），账单日期：${D1}，已有余额来自 1 份文件，本次余额来自 1 份文件，没有包含 1 份文件的交易`),
      '⑧ 日志写账户末 4 位、日期与份数', conflictLogLines.slice(0, 5));
    equal(conflictLogLines.filter((text) => text.includes(ACCOUNT) || /\.csv|\.xlsx?|[上下]午|\d,\d{3}|\d\.\d{2}|\d{5}/.test(text)), [], '⑧ 日志里没有完整账号、文件名与金额');
    // 整条日志：模板名（甲行）里的账号也不写。同一条告警里余额校验不一致、断档的明细行是原有写法，带完整账号（B117），不在此列
    equal([...waitingLogs, ...confirmedLogs].map((line) => JSON.parse(line))
      .map((entry) => ({ ...entry, details: entry.details.filter((text) => !/^银行账号：.*(?:预期余额：|，缺 )/.test(text)) }))
      .filter((entry) => JSON.stringify(entry).includes(ACCOUNT)), [], '⑧ 提示、确认、告警的整条日志里都没有完整账号');
    equal([waitingLogs, confirmedLogs].map((lines) => lines.filter((line) => line.includes('模板名：甲行（')).length > 0), [true, true], '⑧ 核对过模板名带账号的日志');
    const automationLog = fs.readFileSync(path.join(storageRoot, 'automation', 'automation_activity_log.txt'), 'utf8');
    check(automationLog.includes('当天已有余额：****1234（USD），2026-12-01') && !automationLog.includes(ACCOUNT), '⑧ 自动化日志只写账号末 4 位与日期');

    // ⑨
    equal([outcome('t1'), dayOf('t1', '戌'), outcome('t2'), conflictsOf('t2'), dayOf('t2', '戌')],
      [DONE, [10100, ['收入在前.csv×1']], ASKED, [[ACCOUNT, D1, 10100, 9900, ['收入在前.csv']]], [10100, ['收入在前.csv×1']]],
      '⑨ 两个子模板收支列先后相反：收入 100 与支出 100 不会认成同一笔');
    equal([outcome('t3'), dayOf('t3', '戌')], [DONE, [10000, ['收入在前.csv×1', '支出在前.csv×1']]], '⑨ 两份一起导入：收支相抵');
    equal([dayOf('u1', '金'), outcome('u2'), dayOf('u2', '金'), outcome('u3'), dayOf('u3', '金')],
      [[10100, ['T100.csv×1']], ASKED, [10100, ['T100.csv×1']], DONE, [10200, ['T100.csv×1', 'T200.csv×1']]],
      '⑨ 两笔只有模板表头以外的流水号不同：提示；两份一起导入算两笔');
    equal([dayOf('u4', '银'), outcome('u5'), dayOf('u5', '银'), outcome('u6'), dayOf('u6', '银')],
      [[10100, ['1E05.xls×1']], ASKED, [10100, ['1E05.xls×1']], DONE, [10200, ['1E05.xls×1', '100000.xls×1']]],
      '⑨ 网页表格里的流水号 1E05 与 100000 不是同一笔：提示；两份一起导入算两笔');
    equal([dayOf('v1', '木'), dayOf('v1', '木', D2)], [[10300, ['两天.csv×2']], [10305, ['两天.csv×1']]], '⑨ 单一日期过滤：第一次导入，两天都留下');
    equal([outcome('v2'), conflictsOf('v2'), dayOf('v2', '木')], [ASKED, [[ACCOUNT, D1, 10300, 10007, ['两天.csv']]], [10300, ['两天.csv×2']]],
      '⑨ 单一日期过滤去掉的两笔没有计入：提示，余额不变');
    check(detailOf('v2').endsWith('；两天.csv 当天有明细被「单一日期文件过滤原始账单」去掉，没有计入，要计入请先在模板里取消勾选，再一起导入'),
      '⑨ 提示写明是过滤去掉的、怎样才能计入', detailOf('v2'));
    equal([outcome('v3'), dayOf('v3', '木'), dayOf('v3', '木', D2)], [DONE, [10307, ['两天.csv×2', '另一份.csv×1']], [10312, ['两天.csv×1']]],
      '⑨ 取消过滤后两份再一起导入：三笔都计入，不提示');
    const oldDayBalances = [[13000, ['第一份.xlsx×1']], [13010, ['第一份.xlsx×1']]];
    equal(['y1', 'y2', 'y3'].map((id) => [outcome(id), dayOf(id, '月'), dayOf(id, '月', D2)]), [DONE, DONE, ASKED].map((result) => [result, ...oldDayBalances]),
      '⑨ Pending 旧日期：再导入一次不重做 12-01；单独导入另一份提示，余额不变');
    equal([outcome('y4'), conflictsOf('y4'), dayOf('y4', '月')], [ASKED, [[ACCOUNT, D1, 13000, 9500, ['第一份.xlsx']]], oldDayBalances[0]],
      '⑨ Pending 旧日期：导出所有批次余额时 12-01 去掉的那笔没有计入，再提示，余额不变');
    const pendingNote = (name) => `；${name} 当天有明细被「存在Pending账单」去掉，没有计入，要计入请先在「设置 → 余额管理」删除当天的余额，再一起导入`;
    check(detailOf('y4').endsWith(pendingNote('第一份.xlsx')), '⑨ Pending 旧日期：提示写明怎样才能计入', detailOf('y4'));
    equal([outcome('y5'), dayOf('y5', '月'), dayOf('y5', '月', D2)],
      [DONE, [12500, ['第一份.xlsx×1', '另一份.xlsx×1']], [12510, ['第一份.xlsx×1']]], '⑨ Pending 旧日期：照提示删除当天的余额再一起导入，余额正确');
    equal([dayOf('z1', '星'), outcome('z2'), outcome('z3'), conflictsOf('z3'), dayOf('z3', '星')],
      [[13010, ['早.xlsx×2']], ASKED, ASKED, [[ACCOUNT, D1, 13010, 9510, ['早.xlsx']]], [13010, ['早.xlsx×2']]],
      '⑨ Pending 作废：导出所有批次余额时作废的那笔没有计入，再提示，余额不变');
    check(detailOf('z3').endsWith(pendingNote('早.xlsx')), '⑨ Pending 作废：提示写明哪份账单有明细没有计入', detailOf('z3'));
    equal([outcome('z3confirm'), dayOf('z3confirm', '星'), outcome('z3again'), dayOf('z3again', '星')],
      [confirmed('source'), [9510, ['早.xlsx×1', '晚.xlsx×1']], confirmed(), [9510, ['早.xlsx×1', '晚.xlsx×1']]],
      '⑨ Pending 作废：导出所有批次时仍确认覆盖，按计入的几笔写入；再导出一次不反复询问');
    equal([outcome('z4'), dayOf('z4', '星')], [DONE, [12510, ['早.xlsx×2', '晚.xlsx×1']]], '⑨ Pending 作废：两份一起选，过渡态的那笔照样计入');
    equal([dayOf('w1', '水'), outcome('w2'), dayOf('w2', '水')], [undefined, DONE, [9500, ['下午.csv×1']]], '⑨ 导入时还不出余额的不写余额；改为出余额后导入另一份');
    equal([outcome('w3'), dayOf('w3', '水'), outcome('w4')], [DONE, [12500, ['上午.csv×1', '下午.csv×1']], ASKED],
      '⑨ 导出所有批次余额：先前导入的那份也认得出来源；之后只重导一份会提示');
    equal([outcome('x2'), dayOf('x2', '火'), dayOf('x2', '土', D4)], [confirmed('source', 'gap'), [9500, ['下午.csv×1']], [13001, ['4日.csv×1']]],
      '⑨ 按文件名映射：先确认覆盖、再选断档不补录');
    check(/1处账单日期不连续未补录/.test(of('x2').message) && /1处当天已有的余额已按本次账单覆盖/.test(of('x2').message),
      '⑨ 连续确认后的提示两处都写到', of('x2').message);
    check(reportOf('x2').includes('已有余额 13,000.00（来自 上午.csv），本次余额 9,500.00（来自 下午.csv）'), '⑨ 连续确认后的报错文件写明先前的覆盖', reportOf('x2').slice(0, 400));

    if (failures.length) {
      console.error(`FAILURES\n${failures.join('\n')}`);
      process.exitCode = 1;
    }
    console.log(`==== ${passed}/${passed + failures.length} PASS ====`);
  } finally {
    if (database) database.close();
    if (process.env.KEEP_SAME_DAY_BALANCE_TEMP !== '1') fs.rmSync(temp, { recursive: true, force: true });
    else console.log(`临时目录：${temp}`);
  }
}

function child() {
  const { app, dialog } = require('electron');
  const { DatabaseSync } = require('node:sqlite');
  const packageInfo = require('../../package.json');
  app.setAppPath(root);
  app.name = packageInfo.productName || packageInfo.name;
  app.setVersion(packageInfo.version);
  const plan = JSON.parse(process.env.SAME_DAY_BALANCE_PLAN);
  const storageRoot = path.join(process.env.APP_DOCUMENTS_DIR, STORAGE_DIR_NAME);
  const outboxPath = (folder, name = '') => path.join(plan.exchange, 'outbox', folder, name);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const seedsOf = (watch) => Object.fromEntries(watch.map(({ bankName }) => {
    const filePath = path.join(storageRoot, 'balance-seeds', `${bankName}.json`);
    return [bankName, fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : []];
  }));
  function pendingOf(templateId) {
    const db = new DatabaseSync(path.join(process.env.APP_USER_DATA_DIR, 'tool-data.sqlite'), { readOnly: true });
    try {
      return db.prepare('SELECT identity_label, status FROM statement_pending_bills WHERE template_id = ? ORDER BY id').all(templateId)
        .map((item) => `${item.identity_label} ${item.status}`);
    } finally {
      db.close();
    }
  }
  let openPaths = [];
  let savePath = '';
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: openPaths });
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: savePath });
  // “检测到重复文件”的第一个按钮是【覆盖旧记录】
  dialog.showMessageBox = async () => ({ response: 0 });

  let handled = false;
  const timeout = setTimeout(() => { console.error('真实应用验证超时'); app.exit(1); }, 220000);
  app.on('browser-window-created', (_event, window) => {
    if (handled) return;
    handled = true;
    const web = window.webContents;
    const rendererErrors = [];
    web.on('console-message', (_consoleEvent, level, message) => { if (level >= 3) rendererErrors.push(message); });
    const call = (api, ...args) => web.executeJavaScript(`(async () => window.desktopApi.${api}(...${JSON.stringify(args)}))()`);
    // 每类待确认的提交内容
    const CONFIRM_PAYLOADS = {
      source: (prompt) => ({ confirmBalanceSourceKeys: prompt.sourceConflicts.map((item) => item.key) }),
      gap: (prompt) => ({ skipBalanceGapKeys: prompt.gaps.map((item) => item.key) }),
      mismatch: (prompt) => ({ confirmBalanceMismatchKeys: prompt.mismatches.map((item) => item.key) }),
      'seed-replace': (prompt) => ({ confirmBalanceSeedReplaceKeys: prompt.replacements.map((item) => item.key) })
    };
    // endBalance 为 null 表示删除
    async function editBalance({ id, bankName }, [billDate, endBalance]) {
      const owner = { kind: 'template', id };
      const record = (await call('balanceSeeds.list', owner)).records.find((item) => item.billDate === billDate && item.merchantId === ACCOUNT);
      const target = { owner, key: record, expected: record };
      const result = endBalance === null ? await call('balanceSeeds.delete', target) : await call('balanceSeeds.update', { ...target, endBalance });
      if (result.status !== 'success') throw new Error(`修改余额失败：${bankName} ${JSON.stringify(result)}`);
    }
    async function importStep(step) {
      if (step.edit) await editBalance(step.watch[0], step.edit);
      if (step.mappings) {
        const saved = await call('templates.saveMappings', { templateId: step.templateId, mappings: step.mappings, bigAccounts: [] });
        if (saved.status !== 'success') throw new Error(`保存映射失败：${JSON.stringify(saved)}`);
      }
      openPaths = step.files;
      let result = await call('files.importFile', step.templateId);
      if (result.status === 'select-big-account') {
        result = await call('files.completeBigAccountSelection', {
          contextId: result.contextId, assignments: result.rows.map((item) => ({ index: item.index, ...step.pick }))
        });
      }
      if (result.status === 'duplicate-review') result = await call('files.importFile', { duplicateReviewContextId: result.contextId });
      return result;
    }
    web.once('did-finish-load', async () => {
      const state = { steps: {}, tasks: {} };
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
          savePath = path.join(plan.exported, `${step.id}.xlsx`);
          let result = step.kind === 'import' ? await importStep(step) : await call(step.api, step.scope);
          const chain = [];
          const { allBalanceReady } = result;
          let conflicts = [];
          let wrongKeys = null;
          const notePrompt = () => {
            const prompt = result.manualBalancePrompt;
            chain.push(prompt.reason || 'seed-required');
            if (prompt.reason === 'source') conflicts = prompt.sourceConflicts;
          };
          if (result.status === 'manual-balance-required') notePrompt();
          if (step.wrongKeys) {
            const rejected = await call('files.saveBalanceSeed', { confirmBalanceSourceKeys: ['source|旧的确认'] });
            wrongKeys = [rejected.status, seedsOf(step.watch)[step.watch[0].bankName].find((item) => item.billDate === '2026-12-01').endBalance];
          }
          while (step.confirm && result.status === 'manual-balance-required' && chain.length < 5) {
            const { manualBalancePrompt: prompt } = result;
            result = await call('files.saveBalanceSeed', CONFIRM_PAYLOADS[prompt.reason](prompt));
            if (result.status === 'manual-balance-required') notePrompt();
          }
          if (step.exportError) {
            savePath = path.join(plan.exported, `${step.id}-report.txt`);
            await call('errors.exportLast');
          }
          state.steps[step.id] = {
            status: result.status, message: result.message, detailReady: result.detailReady, balanceReady: result.balanceReady, allBalanceReady,
            errorReportReady: result.errorReportReady, chain, conflicts, wrongKeys, seeds: seedsOf(step.watch), pending: pendingOf(step.templateId)
          };
        }
        if (plan.deliveries.length) await call('automation.setEnabled', true);
        for (const delivery of plan.deliveries) {
          const inbox = path.join(plan.exchange, 'inbox', delivery.folder);
          const resultPath = outboxPath(delivery.folder, 'result.json');
          const previous = fs.existsSync(resultPath) ? fs.statSync(resultPath).mtimeMs : 0;
          fs.rmSync(inbox, { recursive: true, force: true });
          fs.cpSync(delivery.directory, inbox, { recursive: true });
          fs.writeFileSync(path.join(inbox, 'READY'), '');
          const deadline = Date.now() + 30000;
          while (!fs.existsSync(resultPath) || fs.statSync(resultPath).mtimeMs === previous) {
            if (Date.now() > deadline) throw new Error(`等待超时：${delivery.id} 写出 result.json`);
            await sleep(100);
          }
          await sleep(400);
          state.tasks[delivery.id] = {
            result: JSON.parse(fs.readFileSync(resultPath, 'utf8')), outbox: fs.readdirSync(outboxPath(delivery.folder)), seeds: seedsOf(delivery.watch)
          };
        }
        if (plan.deliveries.length) await call('automation.setEnabled', false);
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

if (process.env.SAME_DAY_BALANCE_CHILD === '1') child();
else {
  try {
    parent();
  } catch (error) {
    console.error('FAILURES', error.stack || error);
    process.exitCode = 1;
  }
}
