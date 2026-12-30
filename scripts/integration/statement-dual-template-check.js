// 网银账单：渠道子模板「明细+余额账单」与制作账单时的自动核对（v3.2.27）e2e 集成验证
//   spec：changes/v3.2.27/feat/statement-dual-template-check/spec.md
//   在真实应用（Main + Preload + Renderer）里验证：父进程预置模板、余额与账单文件，子进程启动应用、经渲染层 IPC 保存与导入。
//   每组一个渠道、三个子模板、同一个账户：一个只有支出、一个只有收入、一个是带余额的全量文件但只取换汇交易（过滤账单）。
//   ① 三份文件同批导入、发生额与余额一致：照常成功，提示里写明一致
//   ② 收入文件少一笔：照常生成并写入余额，提示发生额不一致并列出差额
//   ③ 发生额一致、算出的余额不在银行文件当天的余额里：提示余额不一致
//   ④ 只导入前两个模板的文件：提示本次不含银行文件、未核对
//   ⑤ 渠道里没有明细+余额账单模板：结果与提示里没有核对内容
//   ⑥ 全量文件里被过滤掉的行出现未维护大账号的币种：生成照常，核对提示该币种未核对
//   ⑦ 保存：未选「Balance（余额校验）」、启用拆分/合并、不属于渠道时不能保存；改回明细账单后该列清空
//   ⑧ 余额校验模式不读入这类模板的文件；模板包写 v14，导出再导入后类型与校验余额列还在
//   ⑨ 活动日志里的核对结论不写账号、金额、文件名与模板名
//   ⑩ Billflow 自动化：三份文件一个任务，发生额不一致时照常交付，核对结论写进任务记录
//   ⑪ 缺上一日余额：先要求补录（这一次不核对），补录后重新生成时核对；同批另一渠道不出余额时，补录后照常给出它的结论
//   比对规则本身的边界由 tests/unit/main-process/dual-template-check.test.js 覆盖。
//
// 用法：node scripts/integration/statement-dual-template-check.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..');
const PREFIX = 'DUAL_TEMPLATE_CHECK_RESULT=';
const STORAGE_DIR_NAME = '网银账单生成小助手';
const FILENAME_MAPPING = '__FILENAME_MAPPING__';
// 映射弹窗里 MerchantId 的选项：按每行币种取【映射管理】里维护的大账号
const CURRENCY_ONLY = '原始账单仅有币种无账户号';
const ACCOUNT = '6222020000005678';
const D30 = '2026-11-30';
const D01 = '2026-12-01';
const ONLY_FX = [{ seq: 1, conditions: [{ field: '类型', op: '等于', value: '换汇' }] }];

let passed = 0;
function check(condition, label, detail) {
  assert.ok(condition, `${label}${detail === undefined ? '' : `：${JSON.stringify(detail)}`}`);
  passed += 1;
}
function equal(actual, expected, label) {
  assert.deepEqual(actual, expected, label);
  passed += 1;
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

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dual-template-check-'));
  const userData = path.join(temp, 'userData');
  const documents = path.join(temp, 'documents');
  const sources = path.join(temp, 'sources');
  const exported = path.join(temp, 'exported');
  const exchange = path.join(temp, 'exchange');
  const storageRoot = path.join(documents, STORAGE_DIR_NAME);
  for (const directory of [userData, storageRoot, sources, exported, path.join(exchange, 'inbox'), path.join(exchange, 'outbox')]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  const databasePath = path.join(userData, 'tool-data.sqlite');

  // 每组、每个子模板一套表头（按文件名映射按表头认模板）、一家银行（余额互不影响）
  const headersOf = (key, kind) => (kind === '全'
    ? ['交易日期', '币种', '收入', '支出', '余额', '类型', `备注${key}全`]
    : ['交易日期', '账号', '币种', '收入', '支出', `备注${key}${kind}`]);
  const plain = (date, credit, debit = '', currency = 'USD') => [date, ACCOUNT, currency, credit, debit, ''];
  const full = (date, credit, debit, balance, type, currency = 'USD') => [date, currency, credit, debit, balance, type, ''];
  function writeSource(key, kind, rows, name = `${key}${kind}.xlsx`) {
    const directory = path.join(sources, key);
    fs.mkdirSync(directory, { recursive: true });
    const filePath = path.join(directory, name);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([headersOf(key, kind), ...rows]), 'Sheet1');
    XLSX.writeFile(workbook, filePath);
    return filePath;
  }
  const map = (templateField, mappedField) => ({ templateField, mappedField, mappedFields: mappedField ? [mappedField] : [] });
  const plainMappings = (balance = '通过发生额计算') => [
    map('BillDate', '交易日期'), map('MerchantId', '账号'), map('Currency', '币种'),
    map('Credit Amount', '收入'), map('Debit Amount', '支出'), map('Balance', balance)
  ];
  const fullMappings = (extra = []) => [
    map('BillDate', '交易日期'), map('MerchantId', CURRENCY_ONLY), map('Currency', '币种'),
    map('Credit Amount', '收入'), map('Debit Amount', '支出'), map('Balance', '通过发生额计算'), map('过滤账单', '是'), ...extra
  ];

  let database = null;
  const groups = {};
  // 支出、收入两个子模板在父进程里建好；全量子模板只建模板，映射与类型由真实应用的保存入口写入（走保存校验）
  function defineGroup(key, { dual = true, balance } = {}) {
    const name = `${key}行-GB`;
    const create = (kind, suffix) => database.upsertTemplate({
      name: `${name}${suffix}`, sourceFileName: `${name}${suffix}.xlsx`, headers: headersOf(key, kind)
    });
    const out = create('出', '');
    const channelId = database.saveMappings(out.id, plainMappings(balance), [], [], undefined, null, {
      channelAssignment: { mode: 'create' }
    }).channelAssignment.channelId;
    const income = create('入', '-收入');
    database.saveMappings(income.id, plainMappings(balance), [], [], undefined, null, { channelAssignment: { mode: 'join', channelId } });
    const all = dual ? create('全', '-全量') : null;
    groups[key] = { name, channelId, outId: out.id, incomeId: income.id, fullId: all ? all.id : null, fullName: all ? all.name : '' };
    return groups[key];
  }
  function seed(key, billDate, endBalance) {
    upsertBalanceSeedRecord(storageRoot, {
      templateName: `${key}行-GB`, merchantId: ACCOUNT, currency: 'USD', billDate, endBalance, generationMethod: '人工录入', overwrite: true
    });
  }
  const seedsOf = (key) => readBalanceSeedRecords(storageRoot, `${key}行`)
    .map((record) => [record.billDate, record.endBalance, record.generationMethod])
    .sort((left, right) => left[0].localeCompare(right[0]));
  function balanceFileOf(id) {
    const filePath = path.join(exported, `${id}.balance.xlsx`);
    if (!fs.existsSync(filePath)) return null;
    const workbook = XLSX.readFile(filePath, { raw: true });
    return XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, raw: true, defval: '' });
  }
  function detailOf(id) {
    const filePath = path.join(exported, `${id}.xlsx`);
    if (!fs.existsSync(filePath)) return null;
    const workbook = XLSX.readFile(filePath, { raw: true });
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, raw: true, defval: '' });
    const index = (name) => rows[0].indexOf(name);
    return rows.slice(1).map((cells) => [String(cells[index('MerchantId')]), Number(cells[index('Credit Amount')] || 0),
      Number(cells[index('Debit Amount')] || 0)]).sort((left, right) => left[1] - right[1] || left[2] - right[2]);
  }

  // 全量文件：1201 当天四笔，余额依次 1100 / 1070 / 1120 / 1100；只有两笔换汇会进明细
  const FULL = [
    full(D01, 100, '', 1100, '入账'), full(D01, '', 30, 1070, '出账'), full(D01, 50, '', 1120, '换汇'), full(D01, '', 20, 1100, '换汇')
  ];
  const OUT = [plain(D01, '', 30)];
  const INCOME = [plain(D01, 100)];
  const ALL_DETAIL = [[ACCOUNT, 0, 20], [ACCOUNT, 0, 30], [ACCOUNT, 50, 0], [ACCOUNT, 100, 0]];
  const steps = [];
  const fullTemplates = [];

  try {
    database = new AppDatabase(databasePath);
    database.init();

    const three = (key, { fullRows = FULL, incomeRows = INCOME } = {}) => [
      writeSource(key, '出', OUT), writeSource(key, '入', incomeRows), writeSource(key, '全', fullRows)
    ];
    const dualGroup = (key, seedBalance = 1000) => {
      const group = defineGroup(key);
      if (seedBalance !== null) seed(key, D30, seedBalance);
      fullTemplates.push({ key, templateId: group.fullId, channelId: group.channelId });
      return group;
    };

    dualGroup('甲');
    steps.push({ id: 'matched', files: three('甲'), exportBalance: true });
    dualGroup('乙');
    // 银行文件比收入文件多一笔 7 的入账
    steps.push({ id: 'amount', files: three('乙', { fullRows: FULL.concat([full(D01, 7, '', 1107, '入账')]) }), exportBalance: true });
    dualGroup('丙', 900);
    steps.push({ id: 'balance', files: three('丙') });
    dualGroup('丁');
    steps.push({ id: 'withoutBank', files: three('丁').slice(0, 2) });
    defineGroup('戊', { dual: false });
    seed('戊', D30, 1000);
    steps.push({ id: 'noDual', files: [writeSource('戊', '出', OUT), writeSource('戊', '入', INCOME)] });
    dualGroup('己');
    steps.push({ id: 'unmapped', files: three('己', { fullRows: FULL.concat([full(D01, 9, '', 9, '入账', 'EUR')]) }) });

    // ⑫ 银行余额是会计写法的负数：(1,100.00) 是 -1100，不能读成 1100 后与算出的 1100 报一致
    dualGroup('子');
    steps.push({ id: 'bracketBalance', files: three('子', {
      fullRows: [full(D01, 100, '', 2100, '入账'), full(D01, '', 30, 2070, '出账'), full(D01, 50, '', 2120, '换汇'), full(D01, '', 20, '(1,100.00)', '换汇')]
    }) });
    // ⑬ 银行文件中间有汇总行：读取在汇总行停止，其后的交易没有读到
    dualGroup('丑');
    steps.push({ id: 'summaryRow', files: three('丑', {
      fullRows: FULL.concat([['总收入金额', '', 150, '', '', '', ''], full(D01, 7, '', 1107, '入账')])
    }) });
    // ⑭ 被过滤掉的行里有无效的账单日期：不让整次核对失败
    dualGroup('寅');
    steps.push({ id: 'invalidDate', files: three('寅', { fullRows: FULL.concat([full('待入账', 5, '', 1105, '入账')]) }) });

    // ⑮ 模板保存后银行在文件末尾又加了一列「余额」：按列名取不到确定的一列，不核对
    dualGroup('卯');
    {
      const files = three('卯');
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(
        [headersOf('卯', '全').concat('余额'), ...FULL.map((cells) => cells.concat(9999))]), 'Sheet1');
      XLSX.writeFile(workbook, files[2]);
      steps.push({ id: 'duplicateHeader', files });
    }
    // ⑯ 网页表格（.xls）里的余额写成 1.1e3：读取库会推断成 1100，须按单元格原文判断为无法确认，不报一致
    dualGroup('辰');
    {
      const files = three('辰');
      const htmlPath = path.join(path.dirname(files[2]), '辰全.xls');
      // 网页表格里的日期用八位数字写（2026-12-01 这类写法读取库会按本机时区推断成带小数的序号）
      const H01 = D01.replaceAll('-', '');
      const cell = (value) => `<td>${String(value)}</td>`;
      const htmlRows = [headersOf('辰', '全'),
        full(H01, 100, '', '1.1e3', '入账'), full(H01, '', 30, 1070, '出账'), full(H01, 50, '', 1120, '换汇'), full(H01, '', 20, '1.1e3', '换汇')];
      fs.writeFileSync(htmlPath, `<html><head><meta charset="utf-8"></head><body><table>${
        htmlRows.map((cells) => `<tr>${cells.map(cell).join('')}</tr>`).join('')}</table></body></html>`);
      fs.rmSync(files[2]);
      steps.push({ id: 'htmlBalance', files: [files[0], files[1], htmlPath] });
    }

    // ⑰ 后一段表头多了一列「手续费」：v3.2.38 起制作时整份不导入（此前照常生成，只是不核对余额）
    dualGroup('巳');
    {
      const files = three('巳');
      const headers = headersOf('巳', '全');
      const secondHeader = headers.slice(0, 4).concat('手续费', headers.slice(4));
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([headers, FULL[0], FULL[1], secondHeader,
        [D01, 'USD', 50, '', 1100, 1120, '换汇', ''], [D01, 'USD', '', 20, 1100, 9999, '换汇', '']]), 'Sheet1');
      XLSX.writeFile(workbook, files[2]);
      steps.push({ id: 'headerLayout', files });
      // 两段表头相同、段间有写着两个模板列名的说明行：照常生成；核对时分不清它是不是另一段表头，不核对
      steps.push({ id: 'labelRow', files: [files[0], files[1],
        writeSource('巳', '全', [FULL[0], FULL[1], ['币种', 'USD', '类型', '对公'], headers, FULL[2], FULL[3]], '巳全-说明.xlsx')] });
    }
    // ⑱ 当天最后一笔的余额是 Excel 错误值：有内容但读不出，不当成没有余额去判不一致
    dualGroup('午');
    {
      const files = three('午');
      const sheet = XLSX.utils.aoa_to_sheet([headersOf('午', '全'),
        full(D01, 100, '', 2100, '入账'), full(D01, '', 30, 1070, '出账'), full(D01, 50, '', 1120, '换汇'), full(D01, '', 20, '', '换汇')]);
      sheet.E5 = { t: 'e', v: 0x2A, w: '#N/A' };
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
      XLSX.writeFile(workbook, files[2]);
      steps.push({ id: 'errorBalance', files });
    }
    // ⑲ 标准的四行汇总表尾：其后没有交易，不算没读到的内容
    dualGroup('未');
    steps.push({ id: 'summaryTail', files: three('未', {
      fullRows: FULL.concat([['总收入笔数：2', '', '', '', '', '', ''], ['总收入金额：150', '', '', '', '', '', ''],
        ['总支出笔数：2', '', '', '', '', '', ''], ['总支出金额：50', '', '', '', '', '', '']])
    }) });

    // ⑳ 一笔入账的收入格是 Excel 错误值：读出来是空白，这一行不会算进银行侧的发生额
    dualGroup('申');
    {
      const files = three('申');
      const sheet = XLSX.utils.aoa_to_sheet([headersOf('申', '全'), ...FULL, full(D01, '', '', 1105, '入账')]);
      sheet.C6 = { t: 'e', v: 0x2A, w: '#N/A' };
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
      XLSX.writeFile(workbook, files[2]);
      steps.push({ id: 'errorAmount', files });
    }
    // ㉑ 两笔入账共用纵向合并的币种格：第二行的币种读出来是空白，无法确认归哪个币种（release/v3.2.27 集成审查第 4 轮 P1）
    dualGroup('亥');
    {
      const files = three('亥');
      const sheet = XLSX.utils.aoa_to_sheet([headersOf('亥', '全'), ...FULL, full(D01, 5, '', 1105, '入账'), full(D01, 5, '', 1110, '入账', '')]);
      sheet['!merges'] = [{ s: { r: 5, c: 1 }, e: { r: 6, c: 1 } }];
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
      XLSX.writeFile(workbook, files[2]);
      steps.push({ id: 'mergedCurrency', files });
    }
    // ㉒ 网页表格里一笔入账的备注格带 Excel 的公式属性（x:fmla）：整行原文无法逐格核对，按读取层的原因说明，不说成文字编码
    //   （release/v3.2.27 集成审查第 5 轮 P2）
    dualGroup('天');
    {
      const files = three('天');
      const htmlPath = path.join(path.dirname(files[2]), '天全.xls');
      const H01 = D01.replaceAll('-', '');
      const htmlRows = [headersOf('天', '全'), ...FULL.map((cells) => [H01, ...cells.slice(1)]), [H01, 'USD', 5, '', 1105, '入账', '']];
      const body = htmlRows.map((cells, rowIndex) => `<tr>${cells.map((value, columnIndex) => (
        rowIndex === htmlRows.length - 1 && columnIndex === cells.length - 1 ? '<td x:fmla="=1+1">2</td>' : `<td>${String(value)}</td>`
      )).join('')}</tr>`).join('');
      fs.writeFileSync(htmlPath, `<html><head><meta charset="utf-8"></head><body><table>${body}</table></body></html>`);
      fs.rmSync(files[2]);
      steps.push({ id: 'htmlFormula', files: [files[0], files[1], htmlPath] });
    }
    // ㉓ 全量模板按字段区分发生额（交易类型决定收支）：出账那一行的类型是按 00 显示为 01 的数值 1，按显示的 01 配的规则不命中、
    //   这笔支出读出来没有——按显示的文字与读到的值判断结果不同，这一天记无法核对（release/v3.2.27 集成审查第 6 轮 P1）
    {
      const group = dualGroup('地');
      const item = fullTemplates.find((entry) => entry.templateId === group.fullId);
      item.mappings = fullMappings([map('按字段区分发生额', '是')])
        .map((entry) => (entry.templateField === 'Credit Amount' || entry.templateField === 'Debit Amount' ? map(entry.templateField, '') : entry));
      const rule = (targetField, conditionValue, mappedField, rowIndex) => ({ targetField, conditionField: '类型', conditionValue, mappedField, rowIndex });
      // 收支规则在「发生额映射关系管理」里先保存（映射【保存】时校验库里已有完整的规则）
      database.saveAmountSplitRules(group.fullId, [rule('Credit Amount', '入账', '收入', 1), rule('Debit Amount', '01', '支出', 2),
        rule('Credit Amount', '换汇', '收入', 3), rule('Debit Amount', '换汇', '支出', 4)]);
      const files = three('地');
      const sheet = XLSX.utils.aoa_to_sheet([headersOf('地', '全'), ...FULL]);
      sheet.F3 = { t: 'n', v: 1, z: '00' };
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
      XLSX.writeFile(workbook, files[2]);
      steps.push({ id: 'conditionDisplay', files });
    }

    // ⑪ 余额管理里没有上一日余额：导入后先补录
    dualGroup('癸', null);
    steps.push({ id: 'manualSeed', files: three('癸'), balance: { merchantId: ACCOUNT, currency: 'USD', billDate: D30, endBalance: 1000 } });
    // ⑪ 同批另一渠道（酉）有明细+余额账单模板、本次只导入两个不出余额的子模板：补录戌的余额后只重算余额，酉的结论不能丢
    //   （release/v3.2.27 集成审查第 1 轮 P2）
    const noBalanceGroup = defineGroup('酉', { balance: '无' });
    fullTemplates.push({ key: '酉', templateId: noBalanceGroup.fullId, channelId: noBalanceGroup.channelId });
    dualGroup('戌', null);
    steps.push({
      id: 'manualSeedOther',
      files: three('戌').concat([writeSource('酉', '出', OUT), writeSource('酉', '入', INCOME)]),
      balance: { merchantId: ACCOUNT, currency: 'USD', billDate: D30, endBalance: 1000 }
    });

    // ⑩ Billflow：一个任务三份明细文件，银行文件比收入文件多一笔 7 的入账
    const automationGroup = dualGroup('壬');
    const automationFiles = three('壬', { fullRows: FULL.concat([full(D01, 7, '', 1107, '入账')]) });
    database.replaceAutomationInstitutionBindings([{ institutionCode: 'DUAL', ownerKind: 'channel', ownerId: automationGroup.channelId }]);
    const TASK = `${D01}_DUAL_cccccc01_090000`;
    const taskDirectory = path.join(exchange, 'inbox', TASK);
    fs.mkdirSync(taskDirectory, { recursive: true });
    const rowCounts = [1, 1, 5];
    automationFiles.forEach((filePath) => fs.copyFileSync(filePath, path.join(taskDirectory, path.basename(filePath))));
    fs.writeFileSync(path.join(taskDirectory, 'request.json'), JSON.stringify({
      version: 1, taskId: 'cccccc01-37cb-49e1-bc66-6f3f94316aae', folder: TASK, institutionCode: 'DUAL', institutionName: 'DUAL',
      billType: 'B', branch: 'B', operations: ['CONVERT_TRANSACTION', 'GENERATE_BALANCE'], expectedFiles: 2, startDate: D01, endDate: D01,
      createdAt: '2026-12-02T01:00:00.000Z',
      files: automationFiles.map((filePath, index) => ({
        name: path.basename(filePath), billType: 'TRANSACTION', bytes: fs.statSync(filePath).size,
        sha256: createHash('sha256').update(fs.readFileSync(filePath)).digest('hex'), rows: rowCounts[index]
      }))
    }, null, 2));
    fs.writeFileSync(path.join(taskDirectory, 'READY'), '');

    // ⑦ 保存校验用：一个渠道里的全量子模板、一个不属于渠道的模板
    const saveGroup = defineGroup('庚');
    const standalone = database.upsertTemplate({ name: '辛行-GB', sourceFileName: '辛行-GB.xlsx', headers: headersOf('辛', '全') });
    database.close();
    database = null;

    const bundlePath = path.join(temp, 'bundle.json');
    const child = spawnSync(require('electron'), [__filename], {
      cwd: root, encoding: 'utf8', timeout: 240000, killSignal: 'SIGKILL',
      env: {
        ...process.env,
        DUAL_TEMPLATE_CHECK_CHILD: '1',
        DUAL_TEMPLATE_CHECK_PLAN: JSON.stringify({
          steps, exported, bundlePath, fullTemplates, exchange, task: TASK, fullMappings: fullMappings(), rules: ONLY_FX,
          currencyBigAccounts: [{ currency: 'USD', merchantId: ACCOUNT }],
          // 拆分/合并与 Credit Amount / Debit Amount 直接映射只能启用一种
          splitMappings: fullMappings([map('是否拆分/合并明细账单', '是')])
            .filter((item) => !['Credit Amount', 'Debit Amount'].includes(item.templateField)),
          plainMappings: plainMappings(),
          save: { templateId: saveGroup.fullId, channelId: saveGroup.channelId, standaloneId: standalone.id },
          balanceCheckFile: steps[0].files[2], bundleTemplateName: groups['甲'].fullName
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

    // 保存入口：六个全量子模板都经真实应用保存为明细+余额账单
    equal(result.setup.map((item) => [item.status, item.templateType, item.balanceCheckField]),
      fullTemplates.map(() => ['success', 'detail-balance', '余额']), '全量子模板保存为明细+余额账单，校验余额列为「余额」');

    const of = (id) => result.imports[id];
    // 点击状态框导出的报错文件（提示明细写在里面）
    const reportOf = (id) => {
      const filePath = path.join(exported, `${id}.txt`);
      return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
    };

    // ① 一致
    equal(of('matched').status, 'success', '① 三份文件同批导入：成功');
    check(/余额校验：1 个账户、1 天发生额与余额一致/.test(of('matched').message), '① 提示写明发生额与余额一致', of('matched').message);
    check(!/请点击状态框导出报错文件/.test(of('matched').message), '① 全部一致时不提示导出报错文件', of('matched').message);
    equal(detailOf('matched'), ALL_DETAIL, '① 明细为支出 30、收入 100 与两笔换汇，账号相同');
    equal(seedsOf('甲'), [[D30, 1000, '人工录入'], [D01, 1100, '通过发生额计算']], '① 余额照常按发生额算出并写入余额管理');

    // ② 发生额不一致：照常生成
    equal(of('amount').status, 'warning', '② 发生额不一致不阻断：文件照常生成，状态为有提示');
    check(/余额校验：1 天发生额不一致/.test(of('amount').message), '② 提示发生额不一致', of('amount').message);
    check(new RegExp(`银行账号：${ACCOUNT}，币种：USD，账单日期：${D01}：发生额不一致，银行文件 收入 157 / 支出 50（5 笔），`
      + '明细 收入 150 / 支出 50（4 笔），差额 收入 7 / 支出 0').test(reportOf('amount')), '② 明细列出两边合计、笔数与差额', reportOf('amount'));
    equal(detailOf('amount'), ALL_DETAIL, '② 明细不受核对影响');
    equal(seedsOf('乙'), [[D30, 1000, '人工录入'], [D01, 1100, '通过发生额计算']], '② 余额照常写入，核对不改余额管理');

    // ③ 余额不一致
    equal(of('balance').status, 'warning', '③ 余额不一致不阻断：文件照常生成，状态为有提示');
    check(/余额校验：1 天余额不一致/.test(of('balance').message), '③ 提示余额不一致', of('balance').message);
    check(/发生额一致，余额不一致，余额管理 1000（通过发生额计算），银行文件当天余额 首笔 1100 \/ 末笔 1100（共 4 个）/
      .test(reportOf('balance')), '③ 明细列出余额管理的值与银行文件当天的余额', reportOf('balance'));
    check(!/分开导入/.test(reportOf('balance')) && /分开导入时，银行文件所在的那一次会报不一致/.test(reportOf('amount')),
      '②③ 分开导入的说明只在发生额不一致时出现');
    equal(seedsOf('丙'), [[D30, 900, '人工录入'], [D01, 1000, '通过发生额计算']], '③ 余额管理仍是算出的值，不被银行文件的余额替换');

    // ④ 本次不含银行文件
    equal(of('withoutBank').status, 'success', '④ 只导入前两个模板的文件：成功');
    check(of('withoutBank').message.includes('余额校验：本次导入不含明细+余额账单模板的文件，未核对'),
      '④ 提示本次不含银行文件、未核对（摘要不写模板名）', of('withoutBank').message);
    check(!/请点击状态框导出报错文件/.test(of('withoutBank').message), '④ 只是说明，不提示导出报错文件', of('withoutBank').message);

    // ⑤ 没有明细+余额账单模板的渠道
    equal(of('noDual').status, 'success', '⑤ 渠道没有明细+余额账单模板：成功');
    check(!/余额校验/.test(of('noDual').message + reportOf('noDual')), '⑤ 结果里没有核对内容', of('noDual').message);
    equal(seedsOf('戊'), [[D30, 1000, '人工录入'], [D01, 1070, '通过发生额计算']], '⑤ 余额与以前一样');

    // ⑥ 被过滤掉的行里有未维护大账号的币种
    equal(of('unmapped').status, 'warning', '⑥ 被过滤掉的行里有未维护大账号的币种：生成照常，状态为有提示');
    equal(detailOf('unmapped'), ALL_DETAIL, '⑥ 明细不含该币种的行');
    check(/余额校验：1 个账户、1 天发生额与余额一致；银行文件有 1 个币种未维护大账号（1 行），未核对/.test(of('unmapped').message),
      '⑥ 其余账户照常核对，该币种提示未核对', of('unmapped').message);
    check(/银行文件里以下币种未维护大账号，未核对：EUR（1 行）/.test(reportOf('unmapped')), '⑥ 明细写明币种与行数', reportOf('unmapped'));

    // ⑫ 会计写法的负余额
    equal(of('bracketBalance').status, 'warning', '⑫ 银行余额 (1,100.00)：状态为有提示');
    check(/余额校验：1 天余额不一致/.test(of('bracketBalance').message), '⑫ 按 -1100 比，与算出的 1100 不一致', of('bracketBalance').message);
    check(/余额管理 1100（通过发生额计算），银行文件当天余额 首笔 2100 \/ 末笔 -1100（共 4 个）/.test(reportOf('bracketBalance')),
      '⑫ 明细里银行余额按负数列出', reportOf('bracketBalance'));

    // ⑬ 汇总行之后还有内容
    equal(of('summaryRow').status, 'warning', '⑬ 银行文件汇总行之后还有交易：状态为有提示');
    check(/余额校验：1 个账户、1 天发生额与余额一致；1 份银行文件有内容没有读取或无法确认，未核对这部分/
      .test(of('summaryRow').message), '⑬ 提示有内容没有读取、未核对这部分', of('summaryRow').message);
    check(/银行文件「丑全\.xlsx」第 6 行第一列含汇总标签字样.*其后第 7 行还有内容没有读取/.test(reportOf('summaryRow')),
      '⑬ 明细写明汇总行与没有读取的行号', reportOf('summaryRow'));
    equal(detailOf('summaryRow'), ALL_DETAIL, '⑬ 明细不受影响');

    // ⑭ 被过滤掉的行里有无效日期
    equal(of('invalidDate').status, 'warning', '⑭ 被过滤掉的行里有无效日期：生成照常，状态为有提示');
    check(/余额校验：1 个账户、1 天发生额与余额一致；银行文件有 1 行账单日期为空或无效，未核对/.test(of('invalidDate').message),
      '⑭ 其余日期照常核对，该行提示未核对', of('invalidDate').message);
    equal(detailOf('invalidDate'), ALL_DETAIL, '⑭ 明细不含该行');

    // ⑮ 实际文件表头里有同名的余额列
    equal(of('duplicateHeader').status, 'warning', '⑮ 实际文件多出同名余额列：生成照常，状态为有提示');
    check(/余额校验未能进行/.test(of('duplicateHeader').message), '⑮ 提示余额校验未能进行', of('duplicateHeader').message);
    check(/银行文件「卯全\.xlsx」的表头里有多列叫「余额」（第 5、8 列）/.test(reportOf('duplicateHeader')),
      '⑮ 报错文件写明重名的列', reportOf('duplicateHeader'));
    equal(detailOf('duplicateHeader'), ALL_DETAIL, '⑮ 明细不受影响');

    // ⑯ 网页表格里科学计数写法的余额
    equal(of('htmlBalance').status, 'warning', '⑯ 网页表格的余额写成 1.1e3：状态为有提示');
    check(/余额校验：1 个账户、1 天发生额一致，其中 0 天余额一致、1 天未比余额/.test(of('htmlBalance').message),
      '⑯ 按单元格原文判断为无法确认，不报余额一致', of('htmlBalance').message);
    check(/未比余额（银行文件这一天有余额的写法无法确认）/.test(reportOf('htmlBalance')), '⑯ 报错文件写明原因', reportOf('htmlBalance'));

    // ⑰ 后一段表头变了列
    equal(of('headerLayout').status, 'error', '⑰ 后一段表头多了一列：整份不导入');
    check(/账单「巳全\.xlsx」有一段读不准，整份没有导入：第 4 行像另一段表头、下面还有交易，与第 1 行的表头比，多了「手续费」/.test(of('headerLayout').message),
      '⑰ 写明是哪一行、差在哪里', of('headerLayout').message);
    equal(of('labelRow').status, 'warning', '⑰ 段间有写着列名的说明行：生成照常，状态为有提示');
    check(/余额校验未能进行/.test(of('labelRow').message), '⑰ 提示余额校验未能进行', of('labelRow').message);
    check(/银行文件「巳全-说明\.xlsx」第 4 行像是另一段表头/.test(reportOf('labelRow')), '⑰ 报错文件写明是哪一行', reportOf('labelRow'));
    equal(detailOf('labelRow'), ALL_DETAIL, '⑰ 明细不受影响');
    equal(seedsOf('巳'), [[D30, 1000, '人工录入'], [D01, 1100, '通过发生额计算']], '⑰ 余额管理只有照常生成的那一次');

    // ⑱ 余额是 Excel 错误值
    equal(of('errorBalance').status, 'warning', '⑱ 当天最后一笔的余额是 #N/A：状态为有提示');
    check(/余额校验：1 个账户、1 天发生额一致，其中 0 天余额一致、1 天未比余额/.test(of('errorBalance').message),
      '⑱ 记未比余额，不判余额不一致', of('errorBalance').message);

    // ⑳ 发生额格是 Excel 错误值
    equal(of('errorAmount').status, 'warning', '⑳ 银行文件的收入格是 #N/A：状态为有提示（不能只报一致）');
    check(/1 份银行文件有内容没有读取或无法确认，未核对这部分/.test(of('errorAmount').message), '⑳ 提示有内容无法确认', of('errorAmount').message);
    check(/银行文件「申全\.xlsx」第 6 行有 Excel 错误值/.test(reportOf('errorAmount')), '⑳ 报错文件写明行号', reportOf('errorAmount'));
    check(/1 天银行文件里有单元格的值无法确认，未核对/.test(of('errorAmount').message) && !/一致/.test(of('errorAmount').message),
      '⑳ 这一行所在的那一天记无法核对，不计入一致', of('errorAmount').message);

    // ㉑ 币种在合并单元格里：只按币种取大账号的模板里，读成空白的币种另列为未维护大账号；报错文件按原因写明这一行
    equal(of('mergedCurrency').status, 'warning', '㉑ 币种格在合并单元格里（非首格）：状态为有提示');
    check(/1 份银行文件有内容没有读取或无法确认，未核对这部分/.test(of('mergedCurrency').message), '㉑ 提示有内容无法确认',
      of('mergedCurrency').message);
    check(/银行文件「亥全\.xlsx」第 7 行的账号、币种、日期、发生额或决定收支的条件列单元格在合并单元格/.test(reportOf('mergedCurrency'))
      && /请取消合并、在每一行填上值/.test(reportOf('mergedCurrency')), '㉑ 报错文件按原因写明行号与处置', reportOf('mergedCurrency'));
    check(!/Excel 错误值/.test(reportOf('mergedCurrency')), '㉑ 不说成 Excel 错误值', reportOf('mergedCurrency'));

    // ㉒ 网页表格的行里有公式：报错文件按读取层的原因写明行号与处置
    equal(of('htmlFormula').status, 'warning', '㉒ 网页表格的行里有公式：状态为有提示');
    check(/1 天银行文件里有单元格的值无法确认，未核对/.test(of('htmlFormula').message)
      && /1 份银行文件有内容没有读取或无法确认，未核对这部分/.test(of('htmlFormula').message), '㉒ 这一天记无法核对，提示有内容无法确认',
    of('htmlFormula').message);
    check(/银行文件「天全\.xls」第 6 行含网页表格里的公式、分隔符文本单元格内的换行，或单元格的原文无法逐格核对/.test(reportOf('htmlFormula'))
      && /请用 Excel 打开后另存为 xlsx 再重新导入/.test(reportOf('htmlFormula')), '㉒ 报错文件按原因写明行号与处置', reportOf('htmlFormula'));
    check(!/文字编码/.test(reportOf('htmlFormula')), '㉒ 不说成文字编码问题', reportOf('htmlFormula'));

    // ㉓ 决定收支的条件格显示的文字与读到的值不同：这一天记无法核对，报错文件按原因写明行号与处置
    equal(of('conditionDisplay').status, 'warning', '㉓ 条件格显示的 01 与读到的 1 判断结果不同：状态为有提示');
    check(/1 天银行文件里有单元格的值无法确认，未核对/.test(of('conditionDisplay').message), '㉓ 这一天记无法核对，不报发生额不一致',
      of('conditionDisplay').message);
    check(/银行文件「地全\.xlsx」第 3 行决定收支的条件列，银行显示的文字与读到的值不同/.test(reportOf('conditionDisplay'))
      && /并按读到的值设置收支规则后重新导入/.test(reportOf('conditionDisplay')), '㉓ 报错文件按原因写明行号与处置', reportOf('conditionDisplay'));

    // ⑲ 标准四行汇总表尾
    equal(of('summaryTail').status, 'success', '⑲ 标准的四行汇总表尾：不算没读到的内容，成功');
    check(/余额校验：1 个账户、1 天发生额与余额一致$/.test(of('summaryTail').message), '⑲ 提示发生额与余额一致', of('summaryTail').message);

    // 最终余额文件：一致与不一致两种结论下内容都与余额管理相同（核对不改导出文件）
    const BALANCE_HEADER = ['银行名称', '所在地', '币种', '银行账号', '账单日期', '期初余额', '期初可用余额', '期末余额', '期末可用余额'];
    const D01_SERIAL = Math.round((Date.UTC(2026, 11, 1) - Date.UTC(1899, 11, 30)) / 86400000);
    equal(balanceFileOf('matched'), [BALANCE_HEADER, ['甲行', 'GB', 'USD', ACCOUNT, D01_SERIAL, '', '', 1100, '']], '① 余额文件：账户、币种、日期、期末余额');
    equal(balanceFileOf('amount'), [BALANCE_HEADER, ['乙行', 'GB', 'USD', ACCOUNT, D01_SERIAL, '', '', 1100, '']], '② 发生额不一致时余额文件照常写出');

    // ⑦ 保存校验
    check(/^error：明细\+余额账单模板的 MerchantId 必须映射到账单中的账号列/.test(result.save.noMerchant),
      '⑦ MerchantId 留空时不能保存', result.save.noMerchant);
    check(/^error：明细\+余额账单模板的「Balance（余额校验）」必须映射到账单中的余额列$/.test(result.save.missingField),
      '⑦ 未选校验余额列时不能保存', result.save.missingField);
    check(/^error：明细\+余额账单模板的「Balance（余额校验）」所选的列「不存在的列」不在模板表头中/.test(result.save.unknownField),
      '⑦ 校验余额列不在表头时不能保存', result.save.unknownField);
    check(/^error：明细\+余额账单模板不支持「拆分\/合并明细账单」/.test(result.save.splitEnabled), '⑦ 启用拆分/合并时不能保存', result.save.splitEnabled);
    check(/^error：明细\+余额账单模板必须是渠道的子模板/.test(result.save.standalone), '⑦ 不属于渠道时不能保存', result.save.standalone);
    equal(result.save.afterRejected, ['detail', ''], '⑦ 保存被拒后类型与校验余额列不变');
    equal([result.save.saved, result.save.afterSaved], ['success', ['detail-balance', '余额']], '⑦ 选好后保存成功');
    equal([result.save.omitted, result.save.afterOmitted], ['success', ['detail-balance', '余额']], '⑦ 不带类型再保存：类型与校验余额列保持');
    equal([result.save.backToDetail, result.save.afterDetail], ['success', ['detail', '']], '⑦ 改回明细账单：校验余额列清空');
    equal(result.save.listed, ['detail-balance', '余额'], '⑦ 模板列表带类型与校验余额列');

    // ⑧ 余额校验模式与模板包
    equal(result.balanceCheck.errorCode, 'BALANCE_CHECK_DETAIL_BALANCE_TEMPLATE', '⑧ 余额校验模式不读入明细+余额账单模板的文件');
    check(/该模板在制作网银账单时自动核对/.test(result.balanceCheck.message), '⑧ 提示它在制作网银账单时自动核对', result.balanceCheck.message);
    const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
    const bundleEntry = bundle.templates.find((entry) => entry.name === groups['甲'].fullName);
    equal([bundle.bundleVersion, bundleEntry.templateType, bundleEntry.balanceCheckField], [14, 'detail-balance', '余额'], '⑧ 模板包写 v14，条目带类型与校验余额列');
    equal([result.bundle.exported, result.bundle.cleared, result.bundle.imported, result.bundle.restored],
      ['success', ['detail', ''], 'success', ['detail-balance', '余额']], '⑧ 模板包导入后类型与校验余额列还原');

    // ⑨ 活动日志：每条记录里从「余额校验（模板编号 …）」起到末尾是核对结论
    const logLines = listFiles(path.join(storageRoot, 'logs')).flatMap((file) => fs.readFileSync(file, 'utf8').split(/\r?\n/))
      .filter(Boolean).map((item) => JSON.parse(item))
      .flatMap((entry) => {
        const details = Array.isArray(entry.details) ? entry.details : [];
        const start = details.findIndex((item) => /^余额校验（模板编号 \d+/.test(item) || /^余额校验：本次导入不含/.test(item));
        return start < 0 ? [] : details.slice(start);
      });
    check(logLines.some((item) => item.includes('发生额与余额一致')) && logLines.some((item) => item.includes('发生额不一致'))
      && logLines.some((item) => item.includes('本次导入不含明细+余额账单模板（模板编号')), '⑨ 核对结论写进活动日志', logLines);
    const leaked = logLines.filter((item) => item.includes(ACCOUNT) || /\d{3,}(?!\s*位)/.test(item.replace(/\d{4}-\d{2}-\d{2}/g, ''))
      || /\.xlsx/.test(item) || /行-GB/.test(item));
    equal(leaked, [], '⑨ 日志里的核对结论不写账号、金额、文件名与模板名');
    check(logLines.some((item) => /账号（16 位），币种：USD/.test(item)), '⑨ 日志里的账号只写位数', logLines);

    // ⑪ 补录余额后重新生成
    equal(of('manualSeedFirst').status, 'manual-balance-required', '⑪ 缺上一日余额：先要求补录');
    check(!/余额校验：/.test(of('manualSeedFirst').message || ''), '⑪ 要求补录的这一次不带核对结论', of('manualSeedFirst').message);
    equal(of('manualSeed').status, 'success', '⑪ 补录后生成成功');
    check(/余额校验：1 个账户、1 天发生额与余额一致/.test(of('manualSeed').message), '⑪ 补录后重新生成时核对', of('manualSeed').message);
    equal(of('manualSeedOtherFirst').status, 'manual-balance-required', '⑪ 两个渠道同批、其中一个缺上一日余额：先要求补录');
    equal(of('manualSeedOther').status, 'success', '⑪ 两个渠道同批：补录后生成成功');
    check(/余额校验：1 个账户、1 天发生额与余额一致/.test(of('manualSeedOther').message), '⑪ 补录的渠道照常核对',
      of('manualSeedOther').message);
    check(of('manualSeedOther').message.includes('余额校验：本次导入不含明细+余额账单模板的文件，未核对'),
      '⑪ 同批不出余额的渠道：补录后仍给出它的结论', of('manualSeedOther').message);
    equal(seedsOf('癸'), [[D30, 1000, '人工录入'], [D01, 1100, '通过发生额计算']], '⑪ 补录的余额与算出的余额');

    // ⑩ Billflow 自动化
    const taskResult = JSON.parse(fs.readFileSync(path.join(exchange, 'outbox', TASK, 'result.json'), 'utf8'));
    equal([taskResult.status, (taskResult.files || []).map((file) => [file.billType, file.rows])], ['ok', [['TRANSACTION', 4], ['BALANCE', 1]]],
      '⑩ Billflow：发生额不一致时任务照常交付明细与余额');
    equal(seedsOf('壬'), [[D30, 1000, '人工录入'], [D01, 1100, '通过发生额计算']], '⑩ Billflow：余额照常写入');
    const taskLog = fs.readFileSync(path.join(storageRoot, 'automation', 'automation_activity_log.txt'), 'utf8');
    check(taskLog.split('\n').some((item) => item.includes(TASK) && item.includes('导入提示：余额校验：1 天发生额不一致')),
      '⑩ Billflow：核对结论写进任务记录', taskLog.split('\n').filter((item) => item.includes(TASK)));
    check(!taskLog.includes(ACCOUNT), '⑩ Billflow：任务记录不含完整账号');

    console.log(`PASS ${passed} 项`);
  } finally {
    try { if (database) database.close(); } catch (_error) { /* ignore */ }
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
  const plan = JSON.parse(process.env.DUAL_TEMPLATE_CHECK_PLAN);
  const taskResultPath = path.join(plan.exchange, 'outbox', plan.task, 'result.json');
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let openPaths = [];
  let savePath = '';
  let messageResponse = 0;
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: openPaths });
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: savePath });
  dialog.showMessageBox = async () => ({ response: messageResponse });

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
        const typeOf = async (templateId) => {
          const template = (await call('templates.getMappings', templateId)).template;
          return [template.templateType, template.balanceCheckField];
        };
        const save = (templateId, mappings, extra) => call('templates.saveMappings', {
          templateId, mappings, bigAccounts: [], currencyBigAccounts: plan.currencyBigAccounts, preprocessRowFilterRules: plan.rules, ...extra
        });
        // 保存被拒时界面显示的是 message
        const codeOf = (result) => (result.status === 'success' ? 'success' : `${result.status}：${result.message}`);

        // 全量子模板：加入渠道并保存为明细+余额账单
        state.setup = [];
        for (const item of plan.fullTemplates) {
          const saved = await save(item.templateId, item.mappings || plan.fullMappings, {
            channel: { mode: 'join', channelId: item.channelId }, templateType: 'detail-balance', balanceCheckField: '余额'
          });
          const [templateType, balanceCheckField] = await typeOf(item.templateId);
          state.setup.push({ status: saved.status, message: saved.message, templateType, balanceCheckField });
        }

        for (const step of plan.steps) {
          openPaths = step.files;
          let result = await call('files.importFile', FILENAME_MAPPING);
          if (result.status === 'duplicate-review') result = await call('files.importFile', { duplicateReviewContextId: result.contextId });
          if (result.status === 'manual-balance-required' && step.balance) {
            state.imports[`${step.id}First`] = { status: result.status, message: result.message };
            result = await call('files.saveBalanceSeed', step.balance);
          }
          state.imports[step.id] = result;
          // 明细提示在报错文件里：点击状态框导出的那一份（导出明细成功后这份报错文件即清掉，先导出它）
          if (result.errorReportReady) {
            savePath = path.join(plan.exported, `${step.id}.txt`);
            await call('errors.exportLast');
          }
          savePath = path.join(plan.exported, `${step.id}.xlsx`);
          if (result.status === 'success' || result.status === 'warning') await call('files.exportDetail', 'current');
          // 最终余额文件同样导出回读（生成的余额文件不因核对而改变）
          if (step.exportBalance && (result.status === 'success' || result.status === 'warning')) {
            savePath = path.join(plan.exported, `${step.id}.balance.xlsx`);
            await call('files.exportBalance', 'current');
          }
        }

        // ⑦ 保存校验
        const joined = { channel: { mode: 'join', channelId: plan.save.channelId }, templateType: 'detail-balance' };
        state.save = {};
        state.save.missingField = codeOf(await save(plan.save.templateId, plan.fullMappings, joined));
        state.save.unknownField = codeOf(await save(plan.save.templateId, plan.fullMappings, { ...joined, balanceCheckField: '不存在的列' }));
        state.save.splitEnabled = codeOf(await save(plan.save.templateId, plan.splitMappings, { ...joined, balanceCheckField: '余额' }));
        state.save.noMerchant = codeOf(await save(plan.save.templateId,
          plan.fullMappings.map((mapping) => (mapping.templateField === 'MerchantId' ? { ...mapping, mappedField: '', mappedFields: [] } : mapping)),
          { ...joined, balanceCheckField: '余额' }));
        state.save.standalone = codeOf(await save(plan.save.standaloneId, plan.fullMappings, { templateType: 'detail-balance', balanceCheckField: '余额' }));
        state.save.afterRejected = await typeOf(plan.save.templateId);
        state.save.saved = codeOf(await save(plan.save.templateId, plan.fullMappings, { ...joined, balanceCheckField: '余额' }));
        state.save.afterSaved = await typeOf(plan.save.templateId);
        state.save.omitted = codeOf(await save(plan.save.templateId, plan.fullMappings, {}));
        state.save.afterOmitted = await typeOf(plan.save.templateId);
        const listed = (await call('templates.list')).find((item) => item.id === plan.save.templateId);
        state.save.listed = [listed.templateType, listed.balanceCheckField];
        state.save.backToDetail = codeOf(await save(plan.save.templateId, plan.fullMappings, { templateType: 'detail' }));
        state.save.afterDetail = await typeOf(plan.save.templateId);

        // ⑧ 余额校验模式、模板包
        openPaths = [plan.balanceCheckFile];
        const balanceCheck = await call('balanceCheck.importFile');
        state.balanceCheck = { status: balanceCheck.status, errorCode: balanceCheck.errorCode, message: balanceCheck.message };
        state.bundle = {};
        savePath = plan.bundlePath;
        state.bundle.exported = (await call('templates.exportBundle')).status;
        const bundleTemplate = (await call('templates.list')).find((item) => item.name === plan.bundleTemplateName);
        await save(bundleTemplate.id, plan.fullMappings, { templateType: 'detail' });
        state.bundle.cleared = await typeOf(bundleTemplate.id);
        openPaths = [plan.bundlePath];
        // 覆盖已有模板的确认框：第二个按钮是【确认覆盖】
        messageResponse = 1;
        const imported = await call('templates.importBundle');
        state.bundle.imported = imported.status;
        state.bundle.importMessage = imported.message;
        messageResponse = 0;
        const restored = (await call('templates.list')).find((item) => item.name === plan.bundleTemplateName);
        state.bundle.restored = await typeOf(restored.id);

        // ⑩ Billflow：开启自动化，等任务写出回执
        await call('automation.setEnabled', true);
        const deadline = Date.now() + 60000;
        while (!fs.existsSync(taskResultPath)) {
          if (Date.now() > deadline) throw new Error('等待超时：Billflow 任务写出 result.json');
          await sleep(200);
        }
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

if (process.env.DUAL_TEMPLATE_CHECK_CHILD === '1') child();
else {
  try {
    parent();
  } catch (error) {
    console.error('FAILURES', error.stack || error);
    process.exitCode = 1;
  }
}
