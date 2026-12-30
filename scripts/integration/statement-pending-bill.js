// 网银账单：个性化映射设置「存在Pending账单」（v3.2.35）e2e 集成验证
//   spec：changes/v3.2.35/feat/statement-pending-bill/spec.md
//   在真实应用（Main + Preload + Renderer）里验证：父进程预置模板、余额与账单文件，子进程启动应用、经渲染层 IPC 逐次导入，
//   每次导入后记下明细、余额与记录。
//   ① 需求的三天例子：过渡态照常出账并记录 → 旧日期去掉 → 变成取消类终态时生成反向明细并计入当天余额；连续导入结果不变
//   ② 冲销日不固定：n+2、n+3 才变，隔几天一次补做；冲销日没有其他交易
//   ③ 变成「仅消除」的终态；首次出现就是取消类终态；拆不出的情形（金额变了、识别值为空或重复、命中多类规则）
//   ④ 反向明细里来源用到 Pending字段的列取终态的值（直接映射、拼接、特征值），重做冲销日、原账单日后仍对得上；
//     「取筛选字段的部分值作为特征值」作识别字段与判定条件
//   ⑤ 导入路径：按文件名映射（多模板）、选大账号后、补录余额后重新生成；与重复账单过滤一起用
//   ⑥ 生成失败、记录写不进日志：记录撤回，余额不变
//   ⑦ 保存映射的校验、改识别字段后重算、模板包往返、记录页的查询 / 查看 / 导出 / 标记已处理
//   ⑧ Billflow：warning / ok / 重复投递 / 换内容重投 / 任务失败
//   ⑨ 日志不写文件名、识别值与金额，账号只留末 4 位
//   规则与计划的边界由 tests/unit/backend/file-service/pending-bill*.test.js 覆盖。
//
// 用法：node scripts/integration/statement-pending-bill.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..');
const PREFIX = 'PENDING_BILL_RESULT=';
const STORAGE_DIR_NAME = '网银账单生成小助手';
const FILENAME_MAPPING = '__FILENAME_MAPPING__';
const ACCOUNT = '6222020000001234';
const OTHER = '6222020000005678';
const [D0, D1, D2, D3, D4, D5] = ['2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22'];
const rule = (field, ...values) => values.map((value, index) => ({ seq: index + 1, conditions: [{ field, op: '等于', value }] }));
const CONFIG = {
  identityFields: ['流水号'],
  rules: { pending: rule('状态', 'pending'), clear: rule('状态', 'paid'), reverse: rule('状态', 'cancel', 'reversal') }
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
  const { upsertBalanceSeedRecord } = require('../../src/backend/balance-seed-store');
  const { buildLogicValueFeatureCandidate } = require('../../src/backend/file-service/logic-value');

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-pending-bill-'));
  const userData = path.join(temp, 'userData');
  const documents = path.join(temp, 'documents');
  const exchange = path.join(temp, 'exchange');
  const sources = path.join(temp, 'sources');
  const exported = path.join(temp, 'exported');
  const storageRoot = path.join(documents, STORAGE_DIR_NAME);
  for (const directory of [userData, storageRoot, sources, exported, path.join(exchange, 'inbox'), path.join(exchange, 'outbox')]) {
    fs.mkdirSync(directory, { recursive: true });
  }

  // 每个模板一套表头（按文件名映射按表头认模板）、一家银行（余额与记录互不影响）
  const headersOf = (key) => ['交易日期', '起息日', '账号', '币种', '收入', '支出', '流水号', '状态', '摘要', `备注${key}`];
  const row = (date, id, credit, debit, status, { account = ACCOUNT, note = `摘要${id}`, extra = '' } = {}) => (
    [date, date, account, 'USD', credit, debit, id, status, note, extra]
  );
  let fileSeq = 0;
  function writeSource(key, rows, name = '') {
    fileSeq += 1;
    const directory = path.join(sources, String(fileSeq));
    fs.mkdirSync(directory, { recursive: true });
    const filePath = path.join(directory, name || `${key}-${fileSeq}.xlsx`);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([headersOf(key), ...rows]), 'Sheet1');
    XLSX.writeFile(workbook, filePath);
    return filePath;
  }
  const map = (templateField, mappedField, mappedFields = mappedField ? [mappedField] : []) => ({ templateField, mappedField, mappedFields });
  function mappingsOf({ pending = '是', balance = '通过发生额计算', merchant = '账号', duplicate = '', extra = [] } = {}) {
    return [
      map('BillDate', '交易日期'), map('ValueDate', '起息日'), map('MerchantId', merchant), map('Currency', '币种'),
      map('Credit Amount', '收入'), map('Debit Amount', '支出'), map('ChannelOrderNo', '流水号'),
      map('Extra Information', '状态'), map('Transaction Description', '需要拼接字段', ['摘要', '状态']),
      map('Balance', balance), map('重复账单过滤', duplicate), map('存在Pending账单', pending), ...extra
    ];
  }

  let database = null;
  const templates = {};
  function define(key, { config = CONFIG, bigAccounts = [], channel = false, featureFilters = null, singleDate = false, ...mappingOptions } = {}) {
    const name = `${key}行-GB`;
    const template = database.upsertTemplate({ name, sourceFileName: `${name}.xlsx`, headers: headersOf(key) });
    if (featureFilters) database.saveTemplateFeatureFilters(template.id, featureFilters);
    const saved = database.saveMappings(template.id, mappingsOf(mappingOptions), bigAccounts, [], undefined, null, {
      pendingBillConfig: config,
      ...(singleDate ? { preprocessSingleDateFilter: true } : {}),
      // channel：true 新建渠道，编号为加入已有渠道
      ...(channel ? { channelAssignment: channel === true ? { mode: 'create' } : { mode: 'join', channelId: channel } } : {})
    });
    templates[key] = { id: template.id, name, bankName: `${key}行`, channelId: channel ? saved.channelAssignment.channelId : null };
  }
  function seed(key, billDate = D0, endBalance = 1000, account = ACCOUNT, currency = 'USD') {
    upsertBalanceSeedRecord(storageRoot, {
      templateName: `${key}行-GB`, merchantId: account, currency, billDate, endBalance, generationMethod: '人工录入', overwrite: true
    });
  }
  const steps = [];
  const step = (id, keys, files, extra = {}) => {
    const list = [].concat(keys);
    steps.push({
      id,
      templateId: list.length > 1 ? FILENAME_MAPPING : templates[list[0]].id,
      watch: list.map((key) => templates[key]),
      files,
      ...extra
    });
  };

  // 需求例子：n-1 日 5 条（4 条 paid、1 条 pending）；之后每天下载都带上前面的日期
  const day1 = (status) => [
    row(D1, 'A1', 100, '', 'paid'), row(D1, 'A2', 50, '', 'paid'), row(D1, 'A3', '', 20, 'paid'),
    row(D1, 'A4', 30, '', 'paid'), row(D1, 'A5', 7, '', status)
  ];
  const day2 = [row(D2, 'B1', 40, '', 'paid')];
  const day3 = [row(D3, 'C1', 60, '', 'paid'), row(D3, 'C2', '', 5, 'paid')];
  const day4 = [row(D4, 'E1', 11, '', 'paid')];
  const day5 = [row(D5, 'F1', 13, '', 'paid')];

  try {
    database = new AppDatabase(path.join(userData, 'tool-data.sqlite'));
    database.init();

    // ① 三天例子
    define('甲');
    seed('甲');
    step('a1', '甲', [writeSource('甲', day1('pending'))]);
    step('a2', '甲', [writeSource('甲', [...day1('pending'), ...day2])]);
    const dayThree = writeSource('甲', [...day1('cancel'), ...day2, ...day3], `账单-${ACCOUNT}.xlsx`);
    step('a3', '甲', [dayThree]);
    step('a3again', '甲', [dayThree]);
    step('a3third', '甲', [dayThree]);
    step('a4', '甲', [writeSource('甲', [...day1('cancel'), ...day2, ...day3, ...day4])]);

    // ② n+3 才变；一次补做 n+1～n+3；冲销日没有其他交易
    define('乙');
    seed('乙');
    step('b1', '乙', [writeSource('乙', day1('pending'))]);
    step('b2', '乙', [writeSource('乙', [...day1('pending'), ...day2])]);
    step('b3', '乙', [writeSource('乙', [...day1('pending'), ...day2, ...day3])]);
    step('b4', '乙', [writeSource('乙', [...day1('pending'), ...day2, ...day3, ...day4])]);
    step('b5', '乙', [writeSource('乙', [...day1('reversal'), ...day2, ...day3, ...day4, ...day5])]);
    define('丙');
    seed('丙');
    step('c1', '丙', [writeSource('丙', day1('pending'))]);
    step('c2', '丙', [writeSource('丙', [...day1('pending'), ...day2])]);
    step('c5', '丙', [writeSource('丙', [...day1('cancel'), ...day2, ...day3, ...day4, ...day5])]);

    // ③ 变 paid；首次即取消；金额变了
    define('丁');
    seed('丁');
    step('d1', '丁', [writeSource('丁', day1('pending'))]);
    step('d2', '丁', [writeSource('丁', [...day1('paid'), ...day2])]);
    define('戊');
    seed('戊');
    step('e1', '戊', [writeSource('戊', day1('cancel'))]);
    step('e2', '戊', [writeSource('戊', [...day1('cancel'), ...day2])]);
    define('己');
    seed('己');
    step('f1', '己', [writeSource('己', day1('pending'))]);
    step('f2', '己', [writeSource('己', [...day1('pending').slice(0, 4), row(D1, 'A5', 8, '', 'cancel'), ...day2])]);
    define('庚');
    seed('庚');
    step('g1', '庚', [writeSource('庚', [row(D1, 'A1', 1, '', 'pending'), row(D1, 'A1', 2, '', 'pending'), row(D1, '', 3, '', 'pending')])]);
    // 不在规则里的状态按普通账单处理并提示
    step('g2', '庚', [writeSource('庚', [row(D1, 'A1', 1, '', 'hold'), row(D1, 'A2', 2, '', 'paid')])]);
    // 识别字段是公式：存的结果不一定是当前的值，不据此认定是哪一笔
    step('f3', '己', [writeSource('己', [row(D1, { t: 's', v: 'A5', f: 'I2' }, 7, '', 'cancel'), ...day2])]);
    // 同一会话里换了文件重做同一天、这一笔已取消：【导出全部】不再带出之前导入的那一行
    define('亥');
    seed('亥');
    step('t1', '亥', [writeSource('亥', [row(D1, 'A5', 7, '', 'pending')])]);
    step('t2', '亥', [writeSource('亥', [row(D1, 'A5', 7, '', 'cancel'), row(D1, 'A6', 5, '', 'paid')])], { exportAll: true });
    // 金额更正后，写着更正金额的文件被同名的新文件覆盖，随后冲销：【导出全部】里原账单仍是更正后的金额
    define('柳');
    seed('柳');
    const correctedFile = writeSource('柳', [row(D1, 'A5', 120, '', 'pending')]);
    step('s1', '柳', [writeSource('柳', [row(D1, 'A5', 100, '', 'pending')])]);
    // 金额更正的账单与当天已有余额的来源对不上，覆盖前先确认（v3.2.38）
    step('s2', '柳', [correctedFile], { balance: 'cover' });
    step('s3', '柳', [correctedFile], { overwriteWith: writeSource('柳', day2) });
    step('s4', '柳', [writeSource('柳', [row(D1, 'A5', 120, '', 'cancel'), ...day3])], { exportAll: true });

    // 拆分账单（美元本金 + 欧元手续费）：本金归零后重做当天，之后被取消
    define('房', { extra: [map('是否拆分/合并明细账单', '是')] });
    database.saveBillSplitRowCount(templates['房'].id, 2);
    [['币种', '收入', ''], ['备注房', '', '支出']].forEach(([currencySourceField, creditSourceField, debitSourceField], index) => {
      database.saveBillSplitRow(templates['房'].id, { seqNo: index + 1, currencySourceField, creditSourceField, debitSourceField, amountSourceField: '', rowStatus: 'completed' });
    });
    seed('房');
    upsertBalanceSeedRecord(storageRoot, {
      templateName: '房行-GB', merchantId: ACCOUNT, currency: 'EUR', billDate: D0, endBalance: 500, generationMethod: '人工录入', overwrite: true
    });
    const splitDay = (credit, status) => [row(D1, 'A5', credit, 2, status, { extra: 'EUR' }), row(D1, 'A6', 10, '', 'paid')];
    step('v1', '房', [writeSource('房', splitDay(100, 'pending'))]);
    step('v2', '房', [writeSource('房', splitDay(0, 'pending'))], { dropSeeds: [D1] });
    step('v3', '房', [writeSource('房', [...splitDay(0, 'cancel'), ...day2])]);

    // ④ 特征值：状态列是「ST PEND」这类文本，Pending字段与输出列都用特征值；识别字段用拼接
    define('辛', {
      featureFilters: [{ id: '1', name: '状态码', sourceField: '状态', separator: 'space', length: 4, letterPrefixCount: 4 }],
      config: {
        identityFields: ['流水号', '摘要'],
        rules: {
          pending: rule(buildLogicValueFeatureCandidate('1'), 'PEND'),
          clear: rule(buildLogicValueFeatureCandidate('1'), 'PAID'),
          reverse: rule(buildLogicValueFeatureCandidate('1'), 'CNCL')
        }
      },
      extra: [map('Payment Detail', '字段筛选特征值', ['1']), map('CustomerRef', '摘要')]
    });
    seed('辛');
    const h1 = (status) => [row(D1, 'A1', 100, '', 'ST PAID'), row(D1, 'A5', '', 7, status)];
    step('h1', '辛', [writeSource('辛', h1('ST PEND'))]);
    step('h2', '辛', [writeSource('辛', [...h1('ST CNCL'), row(D2, 'B1', 40, '', 'ST PAID')])]);
    // 撤掉两天的余额后整体重做：原账单日照旧输出原账单，冲销日仍带反向明细
    step('h3', '辛', [writeSource('辛', [...h1('ST CNCL'), row(D2, 'B1', 40, '', 'ST PAID')])], { dropSeeds: [D1, D2] });
    // 部分值特征值：摘要前缀随状态变（PND- → CXL-），从第 5 位截取后是同一笔；状态从第 4 位截取作判定条件
    define('心', {
      featureFilters: [
        { id: '1', name: '状态尾段', sourceField: '状态', separator: 'partial', partialStart: 4 },
        { id: '2', name: '摘要尾段', sourceField: '摘要', separator: 'partial', partialStart: 5 }
      ],
      config: {
        identityFields: [buildLogicValueFeatureCandidate('2')],
        rules: {
          pending: rule(buildLogicValueFeatureCandidate('1'), 'PEND'),
          clear: rule(buildLogicValueFeatureCandidate('1'), 'PAID'),
          reverse: rule(buildLogicValueFeatureCandidate('1'), 'CNCL')
        }
      },
      extra: [map('Payment Detail', '字段筛选特征值', ['1']), map('CustomerRef', '摘要')]
    });
    seed('心');
    const partialDay1 = (status, note) => [row(D1, 'A1', 100, '', 'ST PAID', { note: 'FIN-T1' }), row(D1, 'A5', '', 7, status, { note })];
    const partialDay2 = [...partialDay1('ST CNCL', 'CXL-T5'), row(D2, 'B1', 40, '', 'ST PAID', { note: 'FIN-T9' })];
    step('w1', '心', [writeSource('心', partialDay1('ST PEND', 'PND-T5'))]);
    step('w2', '心', [writeSource('心', partialDay2)]);
    step('w2again', '心', [writeSource('心', partialDay2)]);
    // 不足起始位：识别值为空，不生成
    step('w3', '心', [writeSource('心', [...partialDay2, row(D3, 'C1', 5, '', 'ST PEND', { note: 'PND' })])]);
    // 冲销日该账户没有其他交易（另一个账户有）：只用这笔反向明细算出余额
    define('壬');
    seed('壬');
    seed('壬', D1, 500, OTHER);
    step('i1', '壬', [writeSource('壬', day1('pending'))]);
    step('i2', '壬', [writeSource('壬', [...day1('cancel'), row(D2, 'Z1', 8, '', 'paid', { account: OTHER })])]);

    // ⑤ 导入路径
    define('癸');
    seed('癸');
    define('子', { duplicate: '是' });
    seed('子');
    step('j1', ['癸', '子'], [writeSource('癸', day1('pending')), writeSource('子', [...day1('pending'), row(D1, 'A1', 100, '', 'paid')])]);
    step('j2', ['癸', '子'], [writeSource('癸', [...day1('cancel'), ...day2]), writeSource('子', [...day1('paid'), ...day2])]);
    define('丑', {
      merchant: '__FIXED__:__MULTI_BIG_ACCOUNT__',
      bigAccounts: [{ merchantId: ACCOUNT, currency: 'USD' }, { merchantId: OTHER, currency: 'USD' }]
    });
    syncStatementBankAccountsFromTemplates(database);
    seed('丑');
    const blank = (rows) => rows.map((cells) => cells.map((cell, index) => (index === 2 ? '' : cell)));
    const pick = { merchantId: ACCOUNT, currency: 'USD' };
    step('k1', '丑', [writeSource('丑', blank(day1('pending')))], { pick });
    step('k2', '丑', [writeSource('丑', blank([...day1('cancel'), ...day2]))], { pick });
    // 另一个账号缺上一日余额：补录后重新生成，记录与反向明细不变
    define('寅');
    seed('寅');
    step('l1', '寅', [writeSource('寅', day1('pending'))]);
    step('l2', '寅', [writeSource('寅', [...day1('cancel'), ...day2, row(D2, 'Z1', 8, '', 'pending', { account: OTHER })])],
      { balance: { merchantId: OTHER, currency: 'USD', billDate: D1, endBalance: 200 } });

    // 那天的余额是人工录入的、与本次不同：返回核查（不确认替换）后继续导入；确认替换后继续导入
    ['危', '室'].forEach((key, index) => {
      define(key);
      seed(key);
      seed(key, D1);
      const id = ['keep', 'swap'][index];
      step(`${id}1`, key, [writeSource(key, [row(D1, 'A5', 100, '', 'pending')])], { balance: index ? 'replace' : 'dismiss' });
      step(`${id}2`, key, [writeSource(key, [row(D1, 'A5', 100, '', 'cancel'), row(D2, 'B1', 20, '', 'paid')])]);
    });

    // 返回核查后换一个文件名重做同一天并确认替换：仍是同一笔，【导出全部】不重复
    define('宿');
    seed('宿');
    seed('宿', D1);
    step('redo1', '宿', [writeSource('宿', [row(D1, 'A5', 100, '', 'pending')])], { balance: 'dismiss' });
    step('redo2', '宿', [writeSource('宿', [row(D1, 'A5', 100, '', 'pending')])], { balance: 'replace', exportAll: true });

    // ⑥ 失败撤回
    define('卯');
    seed('卯');
    step('m1', '卯', [writeSource('卯', day1('pending'))]);
    const failing = writeSource('卯', [...day1('cancel'), ...day2]);
    step('mFailExport', '卯', [failing], { failExport: true });
    step('mFailLog', '卯', [failing], { failLog: true });
    // 明细已生成、余额没写进：明细里已有反向明细，记录保留；再导入时那天仍没有余额，照样重做
    step('mFailSeed', '卯', [failing], { failSeed: '卯行' });
    step('m2', '卯', [failing]);

    // ⑦ 保存与模板包
    define('辰', { pending: '', config: null });
    define('巳');
    seed('巳');
    step('n1', '巳', [writeSource('巳', day1('pending'))]);

    // ⑧ Billflow
    define('午', { channel: true });
    seed('午');
    define('未', { channel: true });
    seed('未');
    // 一个渠道两个子模板、共用一个账号；余额按渠道名（新建渠道的那个模板）记
    define('酉', { channel: true });
    seed('酉');
    define('戌', { channel: templates['酉'].channelId });
    // 一个任务带两个渠道，其中一个只有首次就取消的账单
    define('角', { channel: true });
    seed('角');
    define('氐', { channel: true });
    seed('氐');
    define('亢', { channel: true });
    seed('亢', D0, 1000, OTHER);
    // 同时勾选「单一日期文件过滤原始账单」「重复账单过滤」
    define('箕', { channel: true, singleDate: true, duplicate: '是', extra: [map('过滤账单', '是')] });
    seed('箕');
    seed('箕', D0, 500, ACCOUNT, 'EUR');
    database.replaceAutomationInstitutionBindings([
      { institutionCode: 'THREE', ownerKind: 'channel', ownerId: templates['酉'].channelId },
      { institutionCode: 'FIVE', ownerKind: 'channel', ownerId: templates['氐'].channelId },
      { institutionCode: 'SIX', ownerKind: 'channel', ownerId: templates['箕'].channelId },
      { institutionCode: 'FOUR', ownerKind: 'channel', ownerId: templates['角'].channelId },
      { institutionCode: 'FOUR', ownerKind: 'channel', ownerId: templates['亢'].channelId },
      { institutionCode: 'ONE', ownerKind: 'channel', ownerId: templates['午'].channelId },
      { institutionCode: 'TWO', ownerKind: 'channel', ownerId: templates['未'].channelId }
    ]);
    database.close();
    database = null;

    const deliveries = [];
    // source：[文件, 行数] 的数组，或一个文件加行数
    function deliver(id, folder, institutionCode, startDate, endDate, source, rowCount, extra = {}) {
      const directory = path.join(temp, 'deliveries', id);
      fs.mkdirSync(directory, { recursive: true });
      const files = (Array.isArray(source) ? source : [[source, rowCount]]).map(([filePath, rows], index) => {
        const name = index ? `statement-${index + 1}.xlsx` : 'statement.xlsx';
        fs.copyFileSync(filePath, path.join(directory, name));
        return { name, billType: 'TRANSACTION', bytes: fs.statSync(filePath).size, sha256: sha256File(filePath), rows };
      });
      fs.writeFileSync(path.join(directory, 'request.json'), JSON.stringify({
        version: 1, taskId: `${folder.split('_')[2]}-37cb-49e1-bc66-6f3f94316aae`, folder, institutionCode,
        institutionName: institutionCode, billType: 'B', branch: 'B', operations: ['CONVERT_TRANSACTION', 'GENERATE_BALANCE'],
        expectedFiles: 2, startDate, endDate, createdAt: '2026-12-23T01:00:00.000Z',
        files
      }, null, 2));
      deliveries.push({ id, folder, directory, watch: templates[{ ONE: '午', TWO: '未', THREE: '酉', FOUR: '角', FIVE: '氐', SIX: '箕' }[institutionCode]], ...extra });
    }
    const folderOf = (date, code, seq) => `${date}_${code}_cccccc${seq}_090000`;
    const F1 = folderOf(D1, 'ONE', '01');
    const F2 = folderOf(D2, 'ONE', '02');
    const F3 = folderOf(D3, 'ONE', '03');
    deliver('p1', F1, 'ONE', D1, D1, writeSource('午', day1('pending')), 5);
    // 同一内容再投一次：不重新制作，回执仍是 warning
    deliveries.push({ ...deliveries[0], id: 'p1again' });
    // 这一天文件夹带前一天；仍为过渡态
    deliver('p2', F2, 'ONE', D2, D2, writeSource('午', [...day1('pending'), ...day2]), 6);
    deliver('p3', F3, 'ONE', D3, D3, writeSource('午', [...day1('cancel'), ...day2, ...day3]), 8);
    // 换内容重投冲销日：先撤回上次的余额，反向明细照样带上
    deliver('p3changed', F3, 'ONE', D3, D3, writeSource('午', [...day1('cancel'), ...day2, ...day3, row(D3, 'C3', 1, '', 'paid')]), 9);
    // 失败：另一个账号缺上一日余额。记录撤回
    const F4 = folderOf(D1, 'TWO', '04');
    deliver('q1', F4, 'TWO', D1, D1, writeSource('未', [...day1('pending'), row(D1, 'Z1', 8, '', 'pending', { account: OTHER })]), 6);
    // 只生成反向账单、没有未消除的：ok，在 message 说明（p3 已覆盖）；首次即取消：ok，在 message 说明
    const F5 = folderOf(D1, 'TWO', '05');
    deliver('q2', F5, 'TWO', D1, D1, writeSource('未', day1('cancel')), 5);

    // 渠道重做冲销日时没有带上出过反向明细的那个子模板：反向明细仍在，余额不会多出这一笔
    const F6 = folderOf(D1, 'THREE', '06');
    const F7 = folderOf(D2, 'THREE', '07');
    const other = (date, id, credit) => [writeSource('戌', [row(date, id, credit, '', 'paid')]), 1];
    deliver('r1', F6, 'THREE', D1, D1, [[writeSource('酉', day1('pending')), 5], other(D1, 'G1', 9)]);
    deliver('r2', F7, 'THREE', D2, D2, [[writeSource('酉', [...day1('cancel'), ...day2]), 6], other(D2, 'H1', 3)]);
    deliver('r2changed', F7, 'THREE', D2, D2, [other(D2, 'H2', 4)]);
    // 更正重投：任务首日的过渡态账单改到了次日、变成 paid。首日余额已撤回，这一笔要在次日计入
    const F10 = folderOf(D2, 'FIVE', '10');
    deliver('u1', F10, 'FIVE', D1, D2, writeSource('氐', [row(D1, 'A5', 100, '', 'pending'), row(D2, 'B1', 5, '', 'paid')]), 2);
    deliver('u2', F10, 'FIVE', D1, D2, writeSource('氐', [row(D2, 'A5', 100, '', 'paid'), row(D2, 'B1', 5, '', 'paid')]), 2);
    // 做过的日期里新冒出一笔过渡态，之后变成 paid：一直提示，不自动消除
    const late = (status) => row(D2, 'N5', 9, '', status);
    deliver('w1', folderOf(D3, 'FIVE', '14'), 'FIVE', D3, D3, writeSource('氐', [late('pending'), row(D3, 'B2', 3, '', 'paid')]), 2);
    deliver('w2', folderOf(D4, 'FIVE', '15'), 'FIVE', D4, D4, writeSource('氐', [late('paid'), row(D4, 'B3', 4, '', 'paid')]), 2);
    // 三个开关同时勾选、同一账户先后下载两次（第二次多一笔欧元）：生成前的过滤只做一次，查重时不再按旧日期去掉明细
    const euro = (id, credit) => row(D2, id, credit, '', 'paid').map((value, index) => (index === 3 ? 'EUR' : value));
    const earlier = [row(D1, 'A5', 100, '', 'pending'), row(D1, 'Y1', 20, '', 'paid'), row(D2, 'S5', 30, '', 'pending'), euro('R1', 5)];
    deliver('v1', folderOf(D2, 'SIX', '11'), 'SIX', D1, D2, [[writeSource('箕', earlier), 4], [writeSource('箕', [...earlier, euro('T1', 7)]), 5]]);
    deliver('v2', folderOf(D3, 'SIX', '12'), 'SIX', D3, D3, writeSource('箕', [row(D1, 'A5', 100, '', 'cancel'), ...earlier.slice(1), ...day3]), 6);
    // 合并交付、分渠道交付各一次：取消的那个渠道不拦下另一个渠道
    const twoChannels = (date, id) => [
      [writeSource('角', [row(date, `${id}X`, 22, '', 'cancel')]), 1],
      [writeSource('亢', [row(date, `${id}Y`, 5, '', 'paid', { account: OTHER })]), 1]
    ];
    deliver('s1', folderOf(D1, 'FOUR', '08'), 'FOUR', D1, D1, twoChannels(D1, 'S1'));
    deliver('s2', folderOf(D2, 'FOUR', '09'), 'FOUR', D2, D2, twoChannels(D2, 'S2'), 0, { splitByChannel: true });
    // 取消的那个渠道还剩一行没有日期、没有发生额的期初余额说明
    const [[, cancelledCount], normalChannel] = twoChannels(D3, 'S3');
    deliver('s3', folderOf(D3, 'FOUR', '13'), 'FOUR', D3, D3, [
      [writeSource('角', [row('', '', 0, '', '', { note: '期初余额' }), row(D3, 'S3X', 22, '', 'cancel')]), cancelledCount + 1], normalChannel
    ], 0, { splitByChannel: true });

    const bundlePath = path.join(temp, 'bundle.json');
    const recordsPath = path.join(temp, 'records.xlsx');
    const child = spawnSync(require('electron'), [__filename], {
      cwd: root, encoding: 'utf8', timeout: 240000, killSignal: 'SIGKILL',
      env: {
        ...process.env,
        PENDING_BILL_CHILD: '1',
        PENDING_BILL_PLAN: JSON.stringify({
          steps, exported, exchange, deliveries, bundlePath, recordsPath, config: CONFIG,
          saveTemplateId: templates['辰'].id, saveMappings: mappingsOf(), balanceColumnMappings: mappingsOf({ balance: '摘要' }),
          offMappings: mappingsOf({ pending: '' }), featureTemplate: templates['辛'], changeTemplate: templates['巳'], recordsTemplate: templates['甲'], openTemplate: templates['己']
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

    // 明细行：[日期, 收入, 支出, 流水号, 状态, 摘要拼接]
    function detailRows(filePath) {
      if (!fs.existsSync(filePath)) return null;
      const workbook = XLSX.readFile(filePath, { raw: true });
      const rows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, raw: true, defval: '' });
      const at = (cells, name) => cells[rows[0].indexOf(name)];
      const dateText = (value) => (typeof value === 'number' ? new Date(Date.UTC(1899, 11, 30) + value * 86400000).toISOString().slice(0, 10) : value);
      return rows.slice(1).map((cells) => ({
        date: dateText(at(cells, 'BillDate')), valueDate: dateText(at(cells, 'ValueDate')), credit: Number(at(cells, 'Credit Amount') || 0), debit: Number(at(cells, 'Debit Amount') || 0),
        currency: at(cells, 'Currency'), id: at(cells, 'ChannelOrderNo'), state: at(cells, 'Extra Information'), text: at(cells, 'Transaction Description'),
        feature: at(cells, 'Payment Detail'), ref: at(cells, 'CustomerRef')
      }));
    }
    const of = (id) => result.imports[id];
    const detail = (id) => detailRows(path.join(exported, `${id}.xlsx`));
    const amounts = (id) => (detail(id) || []).map((item) => [item.id, item.credit, item.debit]).sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1]);
    const seeds = (id, key) => of(id).state[`${key}行`].seeds;
    const records = (id, key) => of(id).state[`${key}行`].records;
    const DAY1_BALANCE = 1167;
    const REVERSAL = ['A5', 0, 7];

    // ①
    equal([of('a1').result.status, amounts('a1').length, seeds('a1', '甲')], ['success', 5, [[D0, 1000], [D1, DAY1_BALANCE]]], '① 第一日：5 条都出账并计入余额');
    check(/Pending账单：记录过渡态 1 笔/.test(of('a1').result.message), '① 第一日：提示记录过渡态', of('a1').result.message);
    equal(records('a1', '甲').map((item) => [item.identity_label, item.status, item.bill_date, item.pending_state_text]), [['A5', 'open', D1, 'pending']], '① 第一日：过渡态的账单被记录');
    equal([amounts('a2'), seeds('a2', '甲')], [[['B1', 40, 0]], [[D0, 1000], [D1, DAY1_BALANCE], [D2, 1207]]], '① 第二日：只出当天的明细，前一天的不重复出账');
    equal(records('a2', '甲').map((item) => item.status), ['open'], '① 第二日：记录保持未消除');
    equal(amounts('a3'), [REVERSAL, ['C1', 60, 0], ['C2', 0, 5]], '① 第三日：当天明细加一笔方向相反、同金额的反向明细');
    equal(seeds('a3', '甲'), [[D0, 1000], [D1, DAY1_BALANCE], [D2, 1207], [D3, 1255]], '① 第三日：反向明细计入当天余额，前两天余额不变');
    equal(records('a3', '甲').map((item) => [item.status, item.resolution, item.reversal_date, item.pending_state_text, item.final_state_text]),
      [['resolved', 'reversed', D3, 'pending', 'cancel']], '① 第三日：记录消除并留底');
    const reversal = detail('a3').find((item) => item.id === 'A5');
    equal([reversal.date, reversal.valueDate, reversal.state, reversal.text], [D3, D3, 'cancel', '摘要A5cancel'], '④ 反向明细：日期为冲销日，状态与拼接列取终态的值');
    check((of('a3').result.pendingBillLines || []).some((text) => text.includes('识别值：A5') && text.includes(`计入 ${D3}`)), '① 第三日：弹窗逐笔列出', of('a3').result.pendingBillLines);
    for (const id of ['a3again', 'a3third']) {
      equal([of(id).result.status, amounts(id), seeds(id, '甲'), records(id, '甲').length], ['success', amounts('a3'), seeds('a3', '甲'), 1], `① 同一文件连续导入（${id}）：明细、余额、记录数不变`);
    }
    equal([amounts('a4'), seeds('a4', '甲').slice(-1), records('a4', '甲').length], [[['E1', 11, 0]], [[D4, 1266]], 1], '① 第四日：不再生成反向明细');

    // ②
    equal(['b2', 'b3', 'b4'].map((id) => amounts(id).map((item) => item[0]).join()), ['B1', 'C1,C2', 'E1'], '② 一直是过渡态：每天只出当天明细');
    equal(amounts('b5'), [REVERSAL, ['F1', 13, 0]], '② n+4 日才变：计入发现那天');
    equal([seeds('b5', '乙').slice(-2), records('b5', '乙').map((item) => item.reversal_date)], [[[D4, 1273], [D5, 1279]], [D5]], '② n+4 日才变：余额与冲销日');
    equal(detail('c5').map((item) => [item.date, item.id]).sort().map((item) => item.join(' ')),
      [`${D3} C1`, `${D3} C2`, `${D4} E1`, `${D5} A5`, `${D5} F1`], '② 一次补做三天：中间各天照常，反向明细计入最晚一天');
    equal(seeds('c5', '丙').slice(-3), [[D3, 1262], [D4, 1273], [D5, 1279]], '② 一次补做三天：各天余额');

    // ③
    equal([amounts('d2'), seeds('d2', '丁').slice(-1), records('d2', '丁').map((item) => [item.status, item.resolution, item.final_state_text])],
      [[['B1', 40, 0]], [[D2, 1207]], [['resolved', 'cleared', 'paid']]], '③ 变成 paid：只消除记录，不生成反向明细');
    equal([amounts('e1').map((item) => item[0]).join(), seeds('e1', '戊').slice(-1), records('e1', '戊').map((item) => [item.status, item.resolution])],
      ['A1,A2,A3,A4', [[D1, 1160]], [['resolved', 'excluded']]], '③ 首次就是取消：不计入明细与余额，只留底');
    equal([amounts('e2'), seeds('e2', '戊').slice(-1), records('e2', '戊').length], [[['B1', 40, 0]], [[D2, 1200]], 1], '③ 首次就是取消：之后也不生成反向明细');
    equal([amounts('f2'), records('f2', '己').map((item) => [item.status, item.review_reason])], [[['B1', 40, 0]], [['open', 'amount-mismatch']]], '③ 金额与记录不一致：不自动冲销，等人工核对');
    equal([of('g1').result.status, of('g1').result.errorCode, seeds('g1', '庚'), records('g1', '庚')], ['error', 'PENDING_BILL_ROWS_INVALID', [[D0, 1000]], []], '③ 识别值为空或重复：不生成，也不留记录');
    check(/第 2、3 行/.test(JSON.stringify(of('g1').result.detailLines)) && /第 4 行/.test(JSON.stringify(of('g1').result.detailLines)), '③ 拒绝生成时给出行号', of('g1').result.detailLines);
    equal([of('g2').result.status, amounts('g2').length], ['success', 2], '③ 状态不在规则里：按普通账单处理');
    check((of('g2').result.pendingBillLines || []).some((text) => /1 行的状态不在判定规则里/.test(text)), '③ 状态不在规则里：提示行数', of('g2').result.pendingBillLines);

    equal([of('f3').result.status, of('f3').result.errorCode, records('f3', '己')], ['error', 'PENDING_BILL_ROWS_INVALID', records('f2', '己')], '③ 识别字段是公式：不生成，记录不动');
    check(/第 2 行：识别字段的值是公式/.test(JSON.stringify(of('f3').result.detailLines)), '③ 识别字段是公式：给出行号', of('f3').result.detailLines);
    equal([of('t2').exportAll, detail('t2-all').map((item) => [item.id, item.credit]), seeds('t2', '亥').slice(-1)], ['success', [['A6', 5]], [[D1, 1005]]], '③ 重做同一天时已取消：【导出全部】与余额都不含这一笔');
    equal([of('s4').exportAll, detail('s4-all').map((item) => [item.id, item.credit, item.debit]), seeds('s4', '柳').slice(-1)],
      ['success', [['A5', 120, 0], ['B1', 40, 0], ['C1', 60, 0], ['C2', 0, 5], ['A5', 0, 120]], [[D3, 1095]]], '③ 更正金额的文件被覆盖后再冲销：【导出全部】的原账单与反向明细金额相同');

    const splitRows = (id) => (detail(id) || []).map((item) => [item.id, item.currency, item.credit, item.debit].join(' ')).sort();
    equal([splitRows('v1'), records('v1', '房').length], [['A5 EUR 0 2', 'A5 USD 100 0', 'A6 USD 10 0'], 1], '③ 拆分账单：两行都出账，只记一条记录');
    equal([splitRows('v2'), records('v2', '房').map((item) => [item.identity_label, item.status]), seeds('v2', '房').filter(([date]) => date === D1).sort((a, b) => a[1] - b[1])],
      [['A5 EUR 0 2', 'A6 USD 10 0'], [['A5', 'open']], [[D1, 498], [D1, 1010]]], '③ 拆分账单本金归零后重做当天：仍是同一条记录，明细里没有归零的那一行');
    equal([splitRows('v3'), records('v3', '房').map((item) => [item.status, item.resolution, item.reversal_date]), seeds('v3', '房').filter(([date]) => date === D2).sort((a, b) => a[1] - b[1])],
      [['A5 EUR 2 0', 'B1 USD 40 0'], [['resolved', 'reversed', D2]], [[D2, 500], [D2, 1050]]], '③ 拆分账单之后取消：只冲销还在账里的手续费');

    // ④
    const featureReversal = detail('h2').find((item) => item.id === 'A5');
    equal([featureReversal.credit, featureReversal.debit, featureReversal.state, featureReversal.text, featureReversal.feature, featureReversal.ref],
      [7, 0, 'ST CNCL', '摘要A5ST CNCL', 'CNCL', '摘要A5'], '④ 特征值映射的列同样取终态的值，其他列沿用原账单');
    equal(detail('h3').map((item) => [item.date, item.id, item.credit, item.debit, item.state].join(' ')).sort(),
      [`${D1} A1 100 0 ST PAID`, `${D1} A5 0 7 ST PEND`, `${D2} A5 7 0 ST CNCL`, `${D2} B1 40 0 ST PAID`], '④ 两天一起重做：原账单与反向明细都在，状态各是当时的值');
    equal([seeds('h3', '辛'), records('h3', '辛').length], [[[D0, 1000], [D1, 1093], [D2, 1140]], 1], '④ 两天一起重做：余额不变');

    equal([amounts('w1'), records('w1', '心').map((item) => [item.identity_label, item.status])], [[['A1', 100, 0], ['A5', 0, 7]], [['T5', 'open']]],
      '④ 部分值特征值：过渡态照常出账，识别值从起始位截取');
    const partialReversal = detail('w2').find((item) => item.id === 'A5');
    equal([amounts('w2'), partialReversal.feature, partialReversal.ref], [[['A5', 7, 0], ['B1', 40, 0]], 'CNCL', 'PND-T5'],
      '④ 部分值特征值：摘要前缀变了仍认定为同一笔，生成反向明细');
    const partialAfter = [[[D0, 1000], [D1, 1093], [D2, 1140]], [['T5', 'resolved', 'reversed', D2]]];
    const partialState = (id) => [seeds(id, '心'), records(id, '心').map((item) => [item.identity_label, item.status, item.resolution, item.reversal_date])];
    equal(partialState('w2'), partialAfter, '④ 部分值特征值：余额与记录');
    equal([amounts('w2again'), ...partialState('w2again')], [amounts('w2'), ...partialAfter], '④ 部分值特征值：重复导入不再冲销');
    equal([of('w3').result.status, of('w3').result.errorCode, ...partialState('w3')], ['error', 'PENDING_BILL_ROWS_INVALID', ...partialAfter],
      '④ 部分值特征值：不足起始位时不生成，余额与记录不变');
    check(/第 5 行：识别字段的值为空/.test(JSON.stringify(of('w3').result.detailLines)), '④ 部分值特征值：给出行号与原因', of('w3').result.detailLines);

    equal([amounts('i2'), seeds('i2', '壬').slice(-1)], [[REVERSAL, ['Z1', 8, 0]], [[D2, 1160]]], '② 冲销日该账户没有其他交易：只有反向明细也算出余额');

    // ⑤
    equal([of('j1').first.status, of('j2').result.status], ['duplicate-review', 'success'], '⑤ 按文件名映射（多模板）');
    equal([seeds('j2', '癸'), seeds('j2', '子')], [[[D0, 1000], [D1, 1167], [D2, 1200]], [[D0, 1000], [D1, 1167], [D2, 1207]]], '⑤ 多模板：各自冲销或消除');
    equal([records('j2', '癸')[0].resolution, records('j2', '子')[0].resolution], ['reversed', 'cleared'], '⑤ 多模板：各自的记录');
    equal([of('k1').first.status, amounts('k2'), seeds('k2', '丑')], ['select-big-account', [REVERSAL, ['B1', 40, 0]], [[D0, 1000], [D1, 1167], [D2, 1200]]], '⑤ 选大账号后');
    equal([of('l2').first.status, of('l2').result.status, amounts('l2')], ['manual-balance-required', 'success', [REVERSAL, ['B1', 40, 0], ['Z1', 8, 0]]], '⑤ 补录余额后重新生成');
    equal(records('l2', '寅').map((item) => [item.identity_label, item.status]).sort(), [['A5', 'resolved'], ['Z1', 'open']], '⑤ 补录余额后重新生成：记录');
    equal([of('keep1').result.status, of('keep1').result.manualBalancePrompt.reason, seeds('keep1', '危'), records('keep1', '危')],
      ['manual-balance-required', 'seed-replace', [[D0, 1000], [D1, 1000]], []], '⑤ 余额等着确认替换：原余额不变，记录先不保存');
    equal([amounts('keep2'), seeds('keep2', '危').slice(-1), records('keep2', '危').map((item) => [item.status, item.review_reason])],
      [[['B1', 20, 0]], [[D2, 1020]], [['open', 'not-recorded']]], '⑤ 没有确认替换就继续导入：不冲销没有计入过的一笔，提示核对');
    equal([of('swap1').first.status, of('swap1').result.status, seeds('swap1', '室').slice(-1), records('swap1', '室').map((item) => [item.status, item.review_reason])],
      ['manual-balance-required', 'warning', [[D1, 1100]], [['open', '']]], '⑤ 确认替换：余额写入后保存记录');
    equal([amounts('swap2'), seeds('swap2', '室').slice(-1), records('swap2', '室').map((item) => [item.status, item.resolution])],
      [[['A5', 0, 100], ['B1', 20, 0]], [[D2, 1020]], [['resolved', 'reversed']]], '⑤ 确认替换后继续导入：照常冲销');

    equal([records('redo1', '宿'), detail('redo2-all').map((item) => [item.id, item.credit]), seeds('redo2', '宿').slice(-1), records('redo2', '宿').map((item) => [item.identity_label, item.status])],
      [[], [['A5', 100]], [[D1, 1100]], [['A5', 'open']]], '⑤ 返回核查后换文件名重做：【导出全部】只有一笔');

    // ⑥
    const before = [seeds('m1', '卯'), records('m1', '卯')];
    equal([of('mFailExport').result.status, seeds('mFailExport', '卯'), records('mFailExport', '卯')], ['error', ...before], '⑥ 生成失败：余额与记录都还原');
    equal([of('mFailLog').result.status, of('mFailLog').result.errorCode, seeds('mFailLog', '卯'), records('mFailLog', '卯')], ['error', 'PENDING_BILL_LOG_FAILED', ...before], '⑥ 写不进日志：不生成');
    equal([of('mFailSeed').result.status, seeds('mFailSeed', '卯'), records('mFailSeed', '卯').map((item) => item.resolution)], ['warning', before[0], ['reversed']], '⑥ 明细已生成、余额没写进：记录保留');
    equal([of('m2').result.status, amounts('m2'), seeds('m2', '卯').slice(-1), records('m2', '卯').map((item) => item.resolution)],
      ['success', [REVERSAL, ['B1', 40, 0]], [[D2, 1200]], ['reversed']], '⑥ 失败后再导入：反向明细只有一笔，余额补上');

    // ⑦
    const { save } = result;
    equal([save.noConfig.status, save.wrongBalance.status, save.overlap.status, save.good.status], ['error', 'error', 'error', 'success'], '⑦ 保存：没有设置、余额方式不对、识别字段与 Pending字段重叠都拦下');
    check(/通过发生额计算/.test(save.wrongBalance.message) && /同一个源字段「状态」/.test(save.overlap.message), '⑦ 拦下的原因', save);
    equal([save.savedConfig.identityFields, save.savedConfig.rules.reverse.length, save.draftKept], [['流水号'], 2, true], '⑦ 设置读回；取消勾选后设置仍保留');
    equal([save.identityConflict.status, save.identityChanged.status, save.identityKeys], ['error', 'success', [JSON.stringify(['A5', '摘要A5'])]], '⑦ 改识别字段：取不到识别值时拦下，能取到时重算已有记录');
    const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
    equal([bundle.bundleVersion, bundle.templates.find((item) => item.name === templates['巳'].name).pendingBillConfig.identityFields], [18, ['流水号', '摘要']], '⑦ 模板包写 v18 并带设置');
    equal(result.bundle, { exported: 'success', cleared: false, imported: 'success', restored: true, identityFields: ['流水号', '摘要'] }, '⑦ 模板包往返');
    const { before: untouched, ...badBundles } = result.badBundle;
    equal([untouched.config.identityFields, untouched.identityKeys], [['流水号', '摘要'], [JSON.stringify(['A5', '摘要A5'])]], '⑦ 坏模板包导入前的模板');
    Object.entries({
      identity: '识别字段算不出已有记录', overlap: '识别字段与 Pending字段重叠', missing: '没有「存在Pending账单」的设置', balance: 'Balance 没有选「通过发生额计算」'
    }).forEach(([key, reason]) => equal(badBundles[key], untouched, `⑦ 模板包里${reason}：跳过这条模板，原映射、设置与记录都不动`));
    equal([result.feature.overlap.status, result.feature.sourceField, result.feature.renamed.status], ['error', '状态', 'success'], '⑦ 特征值即时保存：改成与识别字段同一个源字段时拦下，其他改动照常');
    check(/同一个源字段「流水号」/.test(result.feature.overlap.message), '⑦ 特征值拦下的原因', result.feature.overlap.message);
    equal([result.records.resolved.total, result.records.resolved.rows[0].resolution, result.records.open.total], [1, 'reversed', 0], '⑦ 记录页：已消除一栏');
    equal([result.records.detail.pendingRow['状态'], result.records.detail.finalRow['状态'], result.records.detail.pendingRow['流水号']], ['pending', 'cancel', 'A5'], '⑦ 记录页：查看过渡态与终态两份明细');
    equal([result.records.filtered.total, result.records.exported.status], [0, 'success'], '⑦ 记录页：按日期查询、导出');
    check(fs.existsSync(recordsPath) && detailRowsOfRecords(XLSX, recordsPath).length === 1, '⑦ 记录页：导出一行', recordsPath);
    equal(result.records.staleHandled, ['PENDING_BILL_RECORD_CHANGED', 'open'], '⑦ 记录页：列表打开之后记录有更新，不标记');
    equal([result.records.handled.status, result.records.afterHandled], ['success', ['resolved', 'handled']], '⑦ 记录页：标记已处理');

    // ⑧
    const task = (id) => result.tasks[id];
    equal([task('p1').result.status, task('p1').result.files.map((file) => [file.billType, file.rows])], ['warning', [['TRANSACTION', 5], ['BALANCE', 1]]], '⑧ 有过渡态：照常交付，回执 warning');
    check(/^存在 pending 记录：1 笔仍为过渡态/.test(task('p1').result.message) && task('p1').result.message.includes(D1), '⑧ 说明写笔数、日期与原因', task('p1').result.message);
    equal([task('p1').done, Object.keys(task('p1').result).sort()], [true, ['files', 'message', 'ruleVersion', 'status']], '⑧ 回执字段不变，照常写 DONE');
    equal(task('p1again').result, task('p1').result, '⑧ 同一内容再投：回执相同，仍是 warning');
    equal([task('p2').result.status, task('p2').result.files[0].rows], ['warning', 1], '⑧ 仍为过渡态：继续 warning');
    equal([task('p3').result.status, task('p3').result.files[0].rows], ['ok', 3], '⑧ 变成取消类终态并冲销：ok，明细含反向账单');
    check(/已生成 1 笔反向明细/.test(task('p3').result.message), '⑧ 冲销在 message 里说明', task('p3').result.message);
    equal([task('p3changed').result.status, task('p3changed').result.files[0].rows, task('p3changed').state.seeds.slice(-1)], ['ok', 4, [[D3, 1256]]], '⑧ 换内容重投：反向明细仍在，余额重算');
    equal([task('p3changed').state.records.length, task('p3changed').state.records[0].reversal_date], [1, D3], '⑧ 换内容重投：仍是同一条记录');
    equal([task('q1').result.status, Object.keys(task('q1').result).sort(), task('q1').state.records, task('q1').state.seeds], ['error', ['message', 'status'], [], [[D0, 1000]]], '⑧ 任务失败：仍是 error，记录与余额撤回');
    equal([task('q2').result.status, task('q2').result.files[0].rows], ['ok', 4], '⑧ 首次就是取消：ok，不计入账单');
    check(/1 笔取消类账单未计入账单/.test(task('q2').result.message), '⑧ 首次就是取消：在 message 里说明', task('q2').result.message);
    equal([task('r2').result.status, task('r2').result.files[0].rows, task('r2').state.seeds.slice(-2)], ['ok', 3, [[D1, 1176], [D2, 1212]]], '⑧ 渠道：两个子模板一起生成，反向明细计入余额');
    equal([task('r2changed').result.status, task('r2changed').result.files[0].rows, task('r2changed').state.seeds.slice(-1)], ['ok', 2, [[D2, 1173]]],
      '⑧ 渠道：重做时缺出过反向明细的子模板，反向明细照样带上');
    equal([task('u1').result.status, task('u2').result.status, task('u2').result.files[0].rows, task('u2').state.seeds.slice(-1), task('u2').state.records.map((item) => item.resolution)],
      ['warning', 'ok', 2, [[D2, 1105]], ['cleared']], '⑧ 更正重投、首日的一笔改到次日：次日计入，余额不少记');
    equal(['w1', 'w2'].map((id) => [task(id).result.status, task(id).result.files[0].rows, task(id).state.seeds.slice(-1)[0], task(id).state.records.slice(-1).map((item) => [item.status, item.review_reason])[0]]),
      [['warning', 1, [D3, 1108], ['open', 'not-recorded']], ['warning', 1, [D4, 1112], ['open', 'not-recorded']]], '⑧ 无法确认是否已计入的一笔变成 paid：不出账、不自动消除，回执仍是 warning');
    check(/对得上的标记已处理，对不上的重做那天的账单/.test(task('w2').result.message) && task('w2').result.message.includes(D2), '⑧ 无法确认是否已计入：回执写明日期与处理办法', task('w2').result.message);
    equal(['s1', 's2'].map((id) => [task(id).result.status, (task(id).result.files || []).filter((file) => file.billType === 'TRANSACTION').map((file) => file.rows)]), [['ok', [1]], ['ok', [1]]],
      `⑧ 两个渠道、其中一个只有首次取消的账单：合并交付与分渠道交付都照常成功：${JSON.stringify([task('s1').result, task('s2').result])}`);
    check(/1 笔取消类账单未计入账单/.test(task('s1').result.message) && task('s2').state.records.length === 2, '⑧ 两个渠道：取消的一笔留底并在 message 里说明', [task('s1').result.message, task('s2').state.records]);
    equal([task('s3').result.status, (task('s3').result.files || []).filter((file) => file.billType === 'TRANSACTION').map((file) => file.rows), task('s3').state.records.length], ['ok', [1], 3],
      `⑧ 分渠道交付：取消的渠道只剩期初余额说明行，同样按没有交易处理：${JSON.stringify(task('s3').result)}`);
    equal([task('v1').result.status, task('v1').result.files[0].rows, task('v1').state.seeds.map(String).sort(), task('v1').state.records.map((item) => [item.status, item.bill_date])],
      ['warning', 5, [`${D0},1000`, `${D0},500`, `${D1},1120`, `${D1},500`, `${D2},1150`, `${D2},512`].sort(), [['open', D1], ['open', D2]]],
      '⑧ 三个开关同时勾选、两份账单重叠：每笔只计入一次，首日的过渡态账单不会在查重时被当成旧日期去掉');
    equal([task('v2').result.status, task('v2').state.seeds.filter(([date]) => date === D3).map(String).sort(), task('v2').state.records.map((item) => [item.resolution, item.reversal_date])],
      ['warning', [`${D3},1105`, `${D3},512`], [['reversed', D3], ['', '']]], '⑧ 三个开关同时勾选：次日取消时反向明细与首日计入的金额相抵');
    const messages = Object.values(result.tasks).filter((item) => item.result.status !== 'error').map((item) => item.result.message);
    equal(messages.filter((text) => /1234|5678|A5/.test(text)), [], '⑧ 回执说明不写账号与识别值');

    // ⑨
    const taskLog = fs.readFileSync(path.join(storageRoot, 'automation', 'automation_activity_log.txt'), 'utf8').split('\n').filter((item) => item.includes('存在Pending账单'));
    const activityLogs = listFiles(path.join(storageRoot, 'logs')).flatMap((file) => fs.readFileSync(file, 'utf8').split('\n')).filter((item) => item.includes('存在Pending账单'));
    check(taskLog.length > 0 && activityLogs.length > 10, '⑨ 活动日志与任务记录都有', [taskLog.length, activityLogs.length]);
    equal([...taskLog, ...activityLogs].filter((item) => item.includes(ACCOUNT) || item.includes('识别值：') || item.includes('.xlsx')), [], '⑨ 不写完整账号、识别值与文件名');

    console.log(`==== ${passed}/${passed} PASS ====`);
  } finally {
    if (database) database.close();
    if (process.env.KEEP_PENDING_BILL_TEMP !== '1') fs.rmSync(temp, { recursive: true, force: true });
    else console.log(`临时目录：${temp}`);
  }
}

function detailRowsOfRecords(XLSX, filePath) {
  const workbook = XLSX.readFile(filePath, { raw: true });
  return XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { defval: '' });
}

function child() {
  const electron = require('electron');
  const { DatabaseSync } = require('node:sqlite');
  const { app, dialog } = electron;
  const packageInfo = require('../../package.json');
  app.setAppPath(root);
  app.name = packageInfo.productName || packageInfo.name;
  app.setVersion(packageInfo.version);
  const plan = JSON.parse(process.env.PENDING_BILL_PLAN);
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
  // 某家银行此刻的余额与记录（另开只读连接，读到的是已提交的内容）
  function snapshot({ id, bankName }) {
    const seedPath = path.join(storageRoot, 'balance-seeds', `${bankName}.json`);
    const seeds = fs.existsSync(seedPath) ? JSON.parse(fs.readFileSync(seedPath, 'utf8')) : [];
    const db = new DatabaseSync(path.join(process.env.APP_USER_DATA_DIR, 'tool-data.sqlite'), { readOnly: true });
    try {
      return {
        seeds: seeds.filter((item) => item.merchantId === ACCOUNT).map((item) => [item.billDate, item.endBalance]).sort((a, b) => a[0].localeCompare(b[0])),
        records: db.prepare(`SELECT id, identity_key, identity_label, status, resolution, review_reason, bill_date, reversal_date, pending_state_text, final_state_text
          FROM statement_pending_bills WHERE template_id = ? ORDER BY id`).all(id)
      };
    } finally {
      db.close();
    }
  }
  let openPaths = [];
  let savePath = '';
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: openPaths });
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: savePath });
  let messageResponse = 0;
  dialog.showMessageBox = async () => ({ response: messageResponse });

  // 模拟写不进日志、余额文件写不进（主进程与本脚本同进程）
  let failLog = false;
  let failSeed = '';
  let failExport = false;
  const { appendFileSync, writeFileSync } = fs;
  fs.appendFileSync = (target, content, ...rest) => {
    if (failLog && String(content).includes('生成账单前处理「存在Pending账单」')) throw new Error('模拟日志写入失败');
    return appendFileSync(target, content, ...rest);
  };
  fs.writeFileSync = (target, ...rest) => {
    if (failExport && String(target).includes(`${path.sep}exports${path.sep}`)) throw new Error('模拟明细写入失败');
    if (failSeed && path.basename(String(target)) === `${failSeed}.json`) throw new Error('模拟余额文件写入失败');
    return writeFileSync(target, ...rest);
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
      const state = { imports: {}, tasks: {} };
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
          // 下载时沿用同一个文件名：内容换掉，路径不变（重复文件的确认框默认选【覆盖旧记录】）
          if (step.overwriteWith) fs.copyFileSync(step.overwriteWith, step.files[0]);
          if (step.dropSeeds && step.dropSeeds.length) {
            const seedPath = path.join(storageRoot, 'balance-seeds', `${step.watch[0].bankName}.json`);
            writeFileSync(seedPath, JSON.stringify(JSON.parse(fs.readFileSync(seedPath, 'utf8')).filter((item) => !step.dropSeeds.includes(item.billDate))));
          }
          failLog = step.failLog === true;
          failSeed = step.failSeed || '';
          failExport = step.failExport === true;
          const first = await call('files.importFile', step.templateId);
          let result = first;
          if (result.status === 'select-big-account') {
            result = await call('files.completeBigAccountSelection', {
              contextId: result.contextId, assignments: result.rows.map((item) => ({ index: item.index, ...step.pick }))
            });
          }
          if (result.status === 'duplicate-review') result = await call('files.importFile', { duplicateReviewContextId: result.contextId });
          if (result.status === 'manual-balance-required' && step.balance !== 'dismiss') {
            const confirmPayloads = {
              replace: (prompt) => ({ confirmBalanceSeedReplaceKeys: prompt.replacements.map((item) => item.key) }),
              cover: (prompt) => ({ confirmBalanceSourceKeys: prompt.sourceConflicts.map((item) => item.key) })
            };
            const confirmPayload = confirmPayloads[step.balance];
            result = await call('files.saveBalanceSeed', confirmPayload ? confirmPayload(result.manualBalancePrompt) : step.balance);
          }
          failLog = false;
          failSeed = '';
          failExport = false;
          state.imports[step.id] = {
            first: { status: first.status },
            result,
            state: Object.fromEntries(step.watch.map((template) => [template.bankName, snapshot(template)]))
          };
          savePath = path.join(plan.exported, `${step.id}.xlsx`);
          if (result.status === 'success') await call('files.exportDetail', 'current');
          if (step.exportAll) {
            savePath = path.join(plan.exported, `${step.id}-all.xlsx`);
            state.imports[step.id].exportAll = (await call('files.exportDetail', 'all')).status;
          }
        }

        const save = (templateId, mappings, extra) => call('templates.saveMappings', { templateId, mappings, bigAccounts: [], ...extra });
        const configOf = async (templateId) => (await call('templates.getMappings', templateId)).template.pendingBillConfig;
        const enabledOf = async (templateId) => (await call('templates.getMappings', templateId)).mappings
          .some((item) => item.templateField === '存在Pending账单' && item.mappedField === '是');
        state.save = {};
        state.save.noConfig = await save(plan.saveTemplateId, plan.saveMappings, {});
        state.save.wrongBalance = await save(plan.saveTemplateId, plan.balanceColumnMappings, { pendingBillConfig: plan.config });
        state.save.overlap = await save(plan.saveTemplateId, plan.saveMappings, { pendingBillConfig: { ...plan.config, identityFields: ['流水号', '状态'] } });
        state.save.good = await save(plan.saveTemplateId, plan.saveMappings, { pendingBillConfig: plan.config });
        state.save.savedConfig = await configOf(plan.saveTemplateId);
        await save(plan.saveTemplateId, plan.offMappings, {});
        state.save.draftKept = !(await enabledOf(plan.saveTemplateId)) && Boolean(await configOf(plan.saveTemplateId));
        const change = plan.changeTemplate;
        const changeTo = (identityFields) => save(change.id, plan.saveMappings, { pendingBillConfig: { ...plan.config, identityFields } });
        // 过渡态那行的「支出」为空：取不到识别值
        state.save.identityConflict = await changeTo(['支出']);
        state.save.identityChanged = await changeTo(['流水号', '摘要']);
        state.save.identityKeys = snapshot(change).records.map((item) => item.identity_key);

        state.bundle = {};
        savePath = plan.bundlePath;
        state.bundle.exported = (await call('templates.exportBundle')).status;
        await save(change.id, plan.offMappings, { pendingBillConfig: {} });
        state.bundle.cleared = await enabledOf(change.id);
        openPaths = [plan.bundlePath];
        // 覆盖已有模板的确认框：第二个按钮是【确认覆盖】
        messageResponse = 1;
        state.bundle.imported = (await call('templates.importBundle')).status;
        messageResponse = 0;
        const restored = (await call('templates.list')).find((item) => item.name === change.name);
        state.bundle.restored = await enabledOf(restored.id);
        state.bundle.identityFields = ((await configOf(restored.id)) || {}).identityFields;

        // 改坏包里这条模板再导入，返回导入后模板的样子
        const importBadBundle = async (mutate) => {
          const badBundlePath = `${plan.bundlePath}.bad.json`;
          const bundleData = JSON.parse(fs.readFileSync(plan.bundlePath, 'utf8'));
          mutate(bundleData.templates.find((item) => item.name === change.name));
          writeFileSync(badBundlePath, JSON.stringify(bundleData));
          openPaths = [badBundlePath];
          messageResponse = 1;
          await call('templates.importBundle');
          messageResponse = 0;
          const { template, mappings } = await call('templates.getMappings', restored.id);
          return {
            enabled: await enabledOf(restored.id), config: template.pendingBillConfig, mappings,
            identityKeys: snapshot(change).records.map((item) => item.identity_key)
          };
        };
        const { template: goodTemplate, mappings: goodMappings } = await call('templates.getMappings', restored.id);
        state.badBundle = {
          before: { enabled: true, config: goodTemplate.pendingBillConfig, mappings: goodMappings, identityKeys: snapshot(change).records.map((item) => item.identity_key) },
          // 过渡态那行没有值的「支出」：算不出已有记录的识别值
          identity: await importBadBundle((entry) => { entry.pendingBillConfig.identityFields = ['支出']; }),
          // 与保存映射同一规则：识别字段与 Pending字段重叠、没有设置、余额方式不对
          overlap: await importBadBundle((entry) => { entry.pendingBillConfig.identityFields = ['流水号', '状态']; }),
          missing: await importBadBundle((entry) => { delete entry.pendingBillConfig; }),
          balance: await importBadBundle((entry) => { entry.mappings.find((item) => item.templateField === 'Balance').mappedField = '余额'; })
        };

        const featureId = plan.featureTemplate.id;
        const filters = (await call('templates.getMappings', featureId)).template.featureFilters;
        const saveFilters = (change) => call('templates.saveFeatureFilters', { templateId: featureId, featureFilters: filters.map((item) => ({ ...item, ...change })) });
        state.feature = { overlap: await saveFilters({ sourceField: '流水号' }) };
        state.feature.sourceField = (await call('templates.getMappings', featureId)).template.featureFilters[0].sourceField;
        state.feature.renamed = await saveFilters({ name: '状态代码' });

        const list = (template, extra) => call('statementPendingBills.list', { templateId: template.id, ...extra });
        state.records = { resolved: await list(plan.recordsTemplate, { status: 'resolved' }), open: await list(plan.recordsTemplate, { status: 'open' }) };
        state.records.detail = await call('statementPendingBills.get', { id: state.records.resolved.rows[0].id });
        state.records.filtered = await list(plan.recordsTemplate, { status: 'resolved', date: '2026-01-01' });
        savePath = plan.recordsPath;
        state.records.exported = await call('statementPendingBills.exportRecords', { templateId: plan.recordsTemplate.id, status: 'resolved' });
        const open = await list(plan.openTemplate, { status: 'open' });
        const stale = await call('statementPendingBills.markHandled', { id: open.rows[0].id, updatedAt: '2020-01-01T00:00:00.000Z' });
        state.records.staleHandled = [stale.errorCode, ...snapshot(plan.openTemplate).records.map((item) => item.status)];
        state.records.handled = await call('statementPendingBills.markHandled', { id: open.rows[0].id, updatedAt: open.rows[0].updatedAt });
        state.records.afterHandled = snapshot(plan.openTemplate).records.map((item) => [item.status, item.resolution])[0];

        await call('automation.setEnabled', true);
        for (const delivery of plan.deliveries) {
          if (delivery.splitByChannel) await call('automation.setSplitByChannel', true);
          const inbox = path.join(plan.exchange, 'inbox', delivery.folder);
          const resultPath = outboxPath(delivery.folder, 'result.json');
          const previous = fs.existsSync(resultPath) ? fs.statSync(resultPath).mtimeMs : 0;
          fs.rmSync(inbox, { recursive: true, force: true });
          fs.cpSync(delivery.directory, inbox, { recursive: true });
          fs.writeFileSync(path.join(inbox, 'READY'), '');
          await waitUntil(() => fs.existsSync(resultPath) && fs.statSync(resultPath).mtimeMs !== previous, `${delivery.id} 写出 result.json`, 30000);
          await sleep(500);
          state.tasks[delivery.id] = {
            result: JSON.parse(fs.readFileSync(resultPath, 'utf8')), done: fs.existsSync(outboxPath(delivery.folder, 'DONE')), state: snapshot(delivery.watch)
          };
        }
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

if (process.env.PENDING_BILL_CHILD === '1') child();
else {
  try {
    parent();
  } catch (error) {
    console.error('FAILURES', error.stack || error);
    process.exitCode = 1;
  }
}
