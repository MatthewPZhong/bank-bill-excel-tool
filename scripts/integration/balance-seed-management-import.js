// 设置 → 余额管理【导入余额】（v3.2.25）e2e 集成验证：真实应用（Main + Renderer）、真实主库、真实余额文件。
//   ① 界面：余额管理底栏【导入余额】在【余额附加值】左侧 → 选「银行原始日终余额信息」→ 确认弹窗列出账期、账户号、币种、
//      余额与状态（新增 / 替换 / 相同），不能导入的行说明原因 → 取消勾选一行 → 【确认导入】→ 列表刷新
//   ② 余额文件：勾选的新增、替换行写为「人工录入」、写入者为渠道名；没勾选的、相同的、不属于本渠道的行不写；
//      其余记录原样；已有记录按银行原值比较（生成的记录先扣回余额附加值）
//   ③ 再次导入同一文件：已导入的行全部为「相同」；预检之后余额被改动时确认返回 conflict，文件不变；用过的 token 作废
//   ④ 活动日志：记新增 / 替换条数与账期，不写完整账号与余额
//   文件表头取随包模板 assets/银行原始日终余额信息.xlsx 第一行，模板与识别列名漂移时本脚本即失败。
//   余额文件按 WPS 开着自动筛选保存的写法落盘（<autoFilter> 上重复声明 xmlns:etc），确认这类文件能走完预览与导入。
//
// 用法：node scripts/integration/balance-seed-management-import.js

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..');
const PREFIX = 'BALANCE_SEED_IMPORT_RESULT=';
const STORAGE_DIR_NAME = '网银账单生成小助手';
const BANK = '导入行';
const CHANNEL = '导入行-GB';
const OTHER_TEMPLATE = '导入行-LU';
// 账号用长数字串：用来确认活动日志里不出现完整账号
const A1 = '6222020000000001';
const A2 = '6222020000000002';
const A3 = '6222020000000003';
const A4 = '6222020000000004';
const B1 = '6333030000000001';
const EOD_TEMPLATE_PATH = path.join(root, 'assets', '银行原始日终余额信息.xlsx');

let passed = 0;
function check(condition, label, detail) {
  assert.ok(condition, `${label}${detail === undefined ? '' : `：${JSON.stringify(detail)}`}`);
  passed += 1;
}
function equal(actual, expected, label) {
  assert.deepEqual(actual, expected, label);
  passed += 1;
}

function parent() {
  const XLSX = require('xlsx');
  const { AppDatabase } = require('../../src/backend/database');
  const { readBalanceSeedRecordsStrict, upsertBalanceSeedRecord } = require('../../src/backend/balance-seed-store');
  const { writeBalanceAdjustments } = require('../../src/backend/balance-adjustment-store');

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'balance-seed-import-'));
  const userData = path.join(temp, 'userData');
  const documents = path.join(temp, 'documents');
  const storageRoot = path.join(documents, STORAGE_DIR_NAME);
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(storageRoot, { recursive: true });
  console.log('==== 余额管理【导入余额】 集成验证 ====');

  try {
    // ===== 主库：渠道「导入行-GB」、同银行段的普通模板「导入行-LU」 =====
    const database = new AppDatabase(path.join(userData, 'tool-data.sqlite'));
    database.init();
    const headers = ['交易日期', '账号', '币种', '收入', '支出'];
    const mappings = [
      ['BillDate', '交易日期'], ['MerchantId', '账号'], ['Currency', '币种'], ['Credit Amount', '收入'], ['Debit Amount', '支出']
    ].map(([templateField, mappedField]) => ({ templateField, mappedField, mappedFields: [mappedField] }));
    const define = (name) => database.upsertTemplate({ name, sourceFileName: `${name}.xlsx`, headers });
    const channelId = database.saveMappings(
      define(CHANNEL).id, mappings, [], [], undefined, null, { channelAssignment: { mode: 'create' } }
    ).channelAssignment.channelId;
    database.saveMappings(define(OTHER_TEMPLATE).id, mappings, [], []);
    database.close();

    // ===== 余额管理里的已有记录 =====
    const seed = (templateName, merchantId, billDate, endBalance, generationMethod) => {
      const result = upsertBalanceSeedRecord(storageRoot, {
        templateName, merchantId, currency: 'CNY', billDate, endBalance, generationMethod, overwrite: true
      });
      assert.equal(result.status, 'success');
    };
    // A1：11-20 是生成的记录（含余额附加值 50，银行原值 950），11-21 是人工录入
    seed(CHANNEL, A1, '2026-11-20', 1000, '通过发生额计算');
    seed(CHANNEL, A1, '2026-11-21', 1100, '人工录入');
    // 同一余额文件里另一个模板的账号
    seed(OTHER_TEMPLATE, B1, '2026-11-20', 500, '人工录入');
    writeBalanceAdjustments(storageRoot, BANK, [
      { merchantId: A1, currency: 'CNY', effectiveDate: '2026-11-01', adjustmentValue: 50, remark: '', templateName: CHANNEL }
    ]);
    const before = readBalanceSeedRecordsStrict(storageRoot, BANK);
    equal(before.length, 3, '夹具：余额文件有 3 条记录');

    // ===== 余额文件：随包模板的表头，前面带一行标题 =====
    const templateSheet = XLSX.readFile(EOD_TEMPLATE_PATH).Sheets[XLSX.readFile(EOD_TEMPLATE_PATH).SheetNames[0]];
    const eodHeader = XLSX.utils.sheet_to_json(templateSheet, { header: 1, defval: '' })[0].map((cell) => String(cell).trim());
    for (const name of ['账单日期', '银行名', '开户地', '币种', '银行账户号', '期末余额']) {
      check(eodHeader.includes(name), `随包模板表头含「${name}」`);
    }
    const row = (billDate, location, currency, merchantId, endBalance) => eodHeader.map((name) => ({
      账单日期: billDate, 银行名: BANK, 开户地: location, 币种: currency, 银行账户号: merchantId, 期末余额: endBalance
    }[name] ?? ''));
    const importFile = path.join(temp, '银行原始日终余额信息-导出.xlsx');
    const sheet = XLSX.utils.aoa_to_sheet([
      ['银行原始日终余额信息'],
      eodHeader,
      row('2026-11-20', 'GB', 'CNY', A1, 950),      // 第 3 行：与已有记录的银行原值相同
      row('2026-11-21', 'GB', 'CNY', A1, 1200),     // 第 4 行：替换人工录入的 1100
      row('2026-11-22', 'GB', 'CNY', A1, 1300),     // 第 5 行：新增
      row('2026-11-22', 'GB', 'USD', A2, 88.5),     // 第 6 行：新账号，新增（界面上取消勾选）
      row('2026-11-22', 'GB', 'CNY', A3, 10),       // 第 7、8 行：同一天两个不同余额
      row('2026-11-22', 'GB', 'CNY', A3, 11),
      row('2026-11-22', 'GB', '人民币', A4, 5),      // 第 9 行：币种不是英文代码
      row('2026-11-20', 'LU', 'CNY', B1, 600),      // 第 10 行：另一开户地的模板（v3.2.31 起一并导入），替换 500
      row('2026-11-20', 'HK', 'CNY', B1, 700)       // 第 11 行：没有「导入行-HK」这个渠道或模板
    ]);
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, sheet, 'Sheet1');
    // 按 WPS 开着自动筛选保存的写法落盘（v3.2.25）：根元素声明 xmlns:etc，<autoFilter> 上原样再声明一次，另带筛选区域的定义名称
    const ETC_NAMESPACE = 'http://www.wps.cn/officeDocument/2017/etCustomData';
    const filterRef = `A2:${sheet['!ref'].split(':')[1]}`;
    const patchEntry = (cfb, entryPath, patch) => {
      const entry = cfb.FileIndex[cfb.FullPaths.findIndex((fullPath) => fullPath.endsWith(entryPath))];
      const text = Buffer.from(entry.content).toString('utf8');
      const patched = patch(text);
      check(patched !== text, `余额文件按 WPS 筛选写法改写 ${entryPath}`);
      entry.content = Buffer.from(patched, 'utf8');
      entry.size = entry.content.length;
    };
    const cfb = XLSX.CFB.read(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }), { type: 'buffer' });
    patchEntry(cfb, 'xl/worksheets/sheet1.xml', (text) => text
      .replace(/<worksheet /, `<worksheet xmlns:etc="${ETC_NAMESPACE}" `)
      .replace('</sheetData>', `</sheetData><autoFilter ref="${filterRef}" xmlns:etc="${ETC_NAMESPACE}" etc:filterBottomFollowUsedRange="0"><extLst/></autoFilter>`));
    patchEntry(cfb, 'xl/workbook.xml', (text) => text.replace('</sheets>',
      `</sheets><definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">Sheet1!${filterRef.replace(/([A-Z]+)(\d+)/g, '$$$1$$$2')}</definedName></definedNames>`));
    fs.writeFileSync(importFile, XLSX.CFB.write(cfb, { type: 'buffer', fileType: 'zip' }));

    // ===== 真实应用 =====
    const child = spawnSync(require('electron'), [__filename], {
      cwd: root, encoding: 'utf8', timeout: 180000, killSignal: 'SIGKILL',
      env: {
        ...process.env,
        BALANCE_SEED_IMPORT_CHILD: '1',
        BALANCE_SEED_IMPORT_FILE: importFile,
        BALANCE_SEED_IMPORT_CHANNEL_ID: String(channelId),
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

    // ===== ① 界面 =====
    equal(result.footerButtons, ['导入余额', '余额附加值'], '底栏：【导入余额】在【余额附加值】左侧');
    equal(result.dialog.title, '导入余额', '确认弹窗标题');
    equal(result.dialog.headers, ['', '渠道', '账期', '账户号', '币种', '余额', '状态'], '确认弹窗列：渠道、账期、账户号、币种、余额、状态');
    equal(result.dialog.rows, [
      [CHANNEL, '2026-11-22', A1, 'CNY', '1300', '新增', true],
      [CHANNEL, '2026-11-22', A2, 'USD', '88.5', '新增', true],
      [CHANNEL, '2026-11-21', A1, 'CNY', '1200', '替换：原余额 1100，人工录入', true],
      [CHANNEL, '2026-11-20', A1, 'CNY', '950', '相同，不导入', null],
      [OTHER_TEMPLATE, '2026-11-20', B1, 'CNY', '600', '替换：原余额 500，人工录入', true]
    ], '确认弹窗逐行：按渠道、账期由近到远，新增 / 替换默认勾选，相同的行不可选');
    check(/第 7、8 行 .*2 个不同的余额/.test(result.dialog.blockedText), '未导入：同一天两个不同余额', result.dialog.blockedText);
    check(/第 9 行 .*币种「人民币」不是币种映射表里的英文代码/.test(result.dialog.blockedText), '未导入：币种不是英文代码', result.dialog.blockedText);
    check(/第 11 行：没有「导入行-HK」这个渠道或模板/.test(result.dialog.blockedText), '未导入：找不到渠道的行列出', result.dialog.blockedText);
    check(/将导入 4 条：新增 2 条，替换 2 条/.test(result.dialog.summaryBefore), '汇总：默认导入 4 条', result.dialog.summaryBefore);
    check(/将导入 3 条：新增 1 条，替换 2 条/.test(result.dialog.summaryAfterUncheck), '汇总：取消一行后导入 3 条', result.dialog.summaryAfterUncheck);
    check(/已导入 3 条余额（新增 1 条，替换 2 条）/.test(result.feedbackAfterImport), '导入后本页提示', result.feedbackAfterImport);
    equal(result.tableAfterImport, [
      ['2026-11-22', A1, 'CNY', '1300', '人工录入'],
      ['2026-11-21', A1, 'CNY', '1200', '人工录入'],
      ['2026-11-20', A1, 'CNY', '1000', '通过发生额计算']
    ], '导入后余额管理列表已刷新');

    // ===== ② 余额文件 =====
    const after = readBalanceSeedRecordsStrict(storageRoot, BANK);
    const find = (list, merchantId, billDate) => list.find((record) => record.merchantId === merchantId && record.billDate === billDate);
    // 第 5 条是 ③ 里脚本自己模拟“预检后被别处写入”的 A2 记录（余额 1），不是导入写的
    equal(after.length, 5, '余额文件：导入只多出勾选的一条新增');
    equal(find(after, A2, '2026-11-22').endBalance, 1, '没勾选的新账号没有被导入（文件里的 88.5 没有写入）');
    equal(['endBalance', 'generationMethod', 'templateName'].map((key) => find(after, A1, '2026-11-22')[key]), [1300, '人工录入', CHANNEL], '新增记录：人工录入、写入者为渠道名');
    equal(['endBalance', 'generationMethod', 'templateName'].map((key) => find(after, A1, '2026-11-21')[key]), [1200, '人工录入', CHANNEL], '替换记录：余额改为文件里的值');
    equal(find(after, A1, '2026-11-20'), find(before, A1, '2026-11-20'), '银行原值相同的记录原样（仍是生成的记录）');
    equal(['endBalance', 'templateName'].map((key) => find(after, B1, '2026-11-20')[key]), [600, OTHER_TEMPLATE], '另一开户地的行导入到自己的模板名下');
    check(!after.some((record) => [A3, A4].includes(record.merchantId)), '不能导入的行没有写入');

    // ===== ③ 再次导入、冲突、token 一次性 =====
    equal(result.reused, { status: 'conflict', message: '余额管理里的记录在确认期间已变化，本次没有导入，请重新导入' }, '用过的 token 不能再次确认');
    equal(result.second.statuses, [['2026-11-22', A1, 'same'], ['2026-11-22', A2, 'add'], ['2026-11-21', A1, 'same'], ['2026-11-20', A1, 'same'], ['2026-11-20', B1, 'same']], '再次导入：已导入的行全部相同');
    equal(result.conflict.status, 'conflict', '预检后余额被改动：确认返回 conflict');
    check(result.conflict.fileUnchanged, 'conflict 时余额文件不变');
    equal(result.cancelled, { status: 'cancelled' }, '取消选择文件：不做任何事');

    // ===== ④ 活动日志 =====
    const logFiles = [];
    const walk = (directory) => {
      if (!fs.existsSync(directory)) return;
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.log')) logFiles.push(full);
      }
    };
    walk(path.join(storageRoot, 'logs'));
    const logText = logFiles.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    const importLines = logText.split(/\r?\n/).filter((item) => item.includes('导入余额成功'));
    equal(importLines.length, 1, '活动日志：成功导入记一条（conflict 不记）');
    const entryText = importLines[0];
    check(/新增：1 条/.test(entryText) && /替换：2 条/.test(entryText) && /渠道：导入行-GB、导入行-LU/.test(entryText), '活动日志：新增 / 替换条数', entryText);
    check(/账期：2026-11-20 ~ 2026-11-22/.test(entryText), '活动日志：账期范围', entryText);
    check(/\*\*\*\*0001 CNY/.test(entryText), '活动日志：账号只留末 4 位', entryText);
    check(![A1, A2, A3, A4, B1].some((account) => logText.includes(account)), '活动日志不出现完整账号');
    check(!/1300|1200(?!\d)/.test(entryText), '活动日志不写余额', entryText);

    console.log(`==== ${passed}/${passed} PASS ====`);
  } finally {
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
  const storageRoot = path.join(process.env.APP_DOCUMENTS_DIR, STORAGE_DIR_NAME);
  const seedFile = path.join(storageRoot, 'balance-seeds', `${BANK}.json`);
  const owner = { kind: 'channel', id: Number(process.env.BALANCE_SEED_IMPORT_CHANNEL_ID) };
  let cancelNext = false;
  dialog.showOpenDialog = async () => (cancelNext
    ? { canceled: true, filePaths: [] }
    : { canceled: false, filePaths: [process.env.BALANCE_SEED_IMPORT_FILE] });
  dialog.showMessageBox = async () => ({ response: 0 });

  let handled = false;
  const timeout = setTimeout(() => { console.error('真实应用验证超时'); app.exit(1); }, 160000);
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
          window.__waitFor = async (probe, label, timeoutMs = 20000) => {
            const end = performance.now() + timeoutMs;
            for (;;) {
              const value = probe();
              if (value) return value;
              if (performance.now() >= end) throw new Error('等待超时：' + label);
              await new Promise(resolve => setTimeout(resolve, 50));
            }
          };
        })()`);

        // ① 界面：设置 → 余额管理 → 【导入余额】 → 确认弹窗
        const ui = await web.executeJavaScript(`(async () => {
          const text = (element) => (element ? element.textContent.replace(/\\s+/g, ' ').trim() : '');
          document.getElementById('settingsBtn').click();
          const tab = await __waitFor(() => document.querySelector('.app-settings-nav-item[data-tab="balances"]'), '余额管理栏');
          tab.click();
          const pane = document.querySelector('[data-pane="balances"]');
          const importButton = await __waitFor(() => {
            const button = document.querySelector('[data-action="balance-import"]');
            return button && !button.disabled && pane.querySelectorAll('tbody tr[data-balance-seed-row]').length ? button : null;
          }, '余额列表加载完成');
          const footerButtons = Array.from(importButton.parentElement.querySelectorAll('button')).map(text);
          importButton.click();
          const card = await __waitFor(() => document.querySelector('.balance-import-card'), '导入余额确认弹窗');
          const readRows = () => Array.from(card.querySelectorAll('tbody tr')).map((row) => {
            const cells = Array.from(row.querySelectorAll('td'));
            const checkbox = cells[0].querySelector('input');
            return [...cells.slice(1).map(text), checkbox ? checkbox.checked : null];
          });
          const summary = () => text(card.querySelector('[data-role="balance-import-summary"]'));
          const dialog = {
            title: text(card.querySelector('.dialog-title')),
            headers: Array.from(card.querySelectorAll('thead th')).map(text),
            rows: readRows(),
            blockedText: text(card.querySelector('[data-role="balance-import-blocked"]')),
            summaryBefore: summary()
          };
          // 取消勾选新账号那一行
          const target = Array.from(card.querySelectorAll('tbody tr')).find((row) => text(row).includes('USD'));
          if (!target) throw new Error('确认弹窗里没有 USD 行：' + JSON.stringify(dialog));
          target.querySelector('input').click();
          dialog.summaryAfterUncheck = summary();
          card.querySelector('[data-action="confirm-import"]').click();
          await __waitFor(() => !document.querySelector('.balance-import-card'), '确认弹窗关闭');
          const feedback = pane.querySelector('[data-role="balance-management-feedback"]');
          await __waitFor(() => !feedback.hidden && /已导入/.test(feedback.textContent)
            && pane.querySelectorAll('tbody tr[data-balance-seed-row]').length === 3, '导入后列表刷新');
          return {
            footerButtons,
            dialog,
            feedbackAfterImport: text(feedback),
            tableAfterImport: Array.from(pane.querySelectorAll('tbody tr[data-balance-seed-row]'))
              .map((row) => Array.from(row.querySelectorAll('td')).slice(0, 5).map(text))
          };
        })()`);

        // ③ 再次导入：已导入的行全部相同；token 一次性；预检后余额被改动返回 conflict
        const ownerJson = JSON.stringify(owner);
        const first = await invoke(`window.desktopApi.balanceSeeds.importPreview(${ownerJson})`);
        const second = { statuses: first.rows.map((row) => [row.billDate, row.merchantId, row.status]) };
        const addIds = first.rows.filter((row) => row.status === 'add').map((row) => row.id);
        // 预检之后，这个键被别处写入
        const records = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
        records.push({ merchantId: A2, currency: 'USD', billDate: '2026-11-22', endBalance: 1, templateName: CHANNEL, '生成方式': '人工录入', updatedAt: '2026-11-29T00:00:00.000Z' });
        fs.writeFileSync(seedFile, `${JSON.stringify(records, null, 2)}\n`, 'utf8');
        const changed = fs.readFileSync(seedFile, 'utf8');
        const payload = JSON.stringify({ token: first.token, rowIds: addIds });
        const conflict = await invoke(`window.desktopApi.balanceSeeds.importApply(${payload})`);
        const reusedRaw = await invoke(`window.desktopApi.balanceSeeds.importApply(${payload})`);
        cancelNext = true;
        const cancelled = await invoke(`window.desktopApi.balanceSeeds.importPreview(${ownerJson})`);

        const state = {
          ...ui,
          second,
          conflict: { status: conflict.status, fileUnchanged: fs.readFileSync(seedFile, 'utf8') === changed },
          reused: { status: reusedRaw.status, message: reusedRaw.message },
          cancelled
        };
        console.log(PREFIX + JSON.stringify({ ok: rendererErrors.length === 0, rendererErrors, ...state }));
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

if (process.env.BALANCE_SEED_IMPORT_CHILD === '1') child();
else {
  try {
    parent();
  } catch (error) {
    console.error('FAILURES', error.stack || error);
    process.exitCode = 1;
  }
}
