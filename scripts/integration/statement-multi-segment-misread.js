// 网银账单「分几段的账单有一段读不准时整份不导入」e2e 集成验证（v3.2.38 B386、B388，
//   spec：changes/v3.2.38/fix/statement-multi-segment-misread/spec.md）
//   在真实应用（Main + Preload + Renderer）里验证：
//   照常导入：各段表头相同，段间有账户信息、小计，表头上方有每日合计，表尾有汇总行与说明的 xlsx / csv，明细行数、收支与余额正确。
//   整份不导入：有一段少一列、收支互换、换了起始列、两段之间夹着汇总行、汇总行以后有没有表头的交易；指定模板与按表头识别模板
//     两个入口都一样，提示写明行号与原因，没有生成明细与余额，余额记录不变。
//   一批里有一份读不准：整批不生成。
//   Billflow：正常的多段账单成功；读不准的判失败，回执写明原因、账号脱敏，没有产物。
//
// 用法：node scripts/integration/statement-multi-segment-misread.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..');
const PREFIX = 'STATEMENT_MULTI_SEGMENT_RESULT=';
const STORAGE_DIR_NAME = '网银账单生成小助手';
const HEADERS = ['交易日期', '流水号', '账号', '币种', '收入', '支出'];
const ACCOUNT = '6001000000000001';
const AUTO = '__FILENAME_MAPPING__';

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

const without = (name, rows) => rows.map((row) => row.filter((_cell, index) => HEADERS[index] !== name));
const first = (date) => [[date, 'T1', ACCOUNT, 'USD', 100.5, ''], [date, 'T2', ACCOUNT, 'USD', '', 30]];
const second = (date) => [[date, 'T3', ACCOUNT, 'USD', 2, ''], [date, 'T4', ACCOUNT, 'USD', '', 4]];
const EXPECTED = [[ACCOUNT, 'USD', 100.5, 0], [ACCOUNT, 'USD', 0, 30], [ACCOUNT, 'USD', 2, 0], [ACCOUNT, 'USD', 0, 4]];
const NET = 68.5;
const SUMMARY = [['总收入笔数', 2], ['总收入金额', 102.5], ['总支出笔数', 2], ['总支出金额', 34]];
const FILES = {
  // 各段表头相同，夹着账户信息、每日合计、小计、汇总行与说明
  normal: (date) => [
    ['账号', ACCOUNT, '币种', 'USD'], ['查询日期', date, date], ['交易日期', '收入', '支出'], [date, 102.5, 34],
    HEADERS, ...first(date), ['本页小计', '', '', '', '-', '-'], ['账号', '币种'], [ACCOUNT, 'USD'], HEADERS, ...second(date),
    ...SUMMARY, ['打印时间', `${date} 10:00:00`], ['制表人', '张三', '', '复核人', '李四'], [date, '第 1 页', '', '', '', '共 1 页']
  ],
  // 后一段少了「流水号」：按第一段的列取数，支出会读成收入
  missingColumn: (date) => [HEADERS, ...first(date), ...without('流水号', [HEADERS, ...second(date)])],
  // 前一段收支互换
  swapped: (date) => [['交易日期', '流水号', '账号', '币种', '支出', '收入'], [date, 'T1', ACCOUNT, 'USD', '', 100.5], HEADERS, ...second(date)],
  shifted: (date) => [HEADERS, ...first(date), ['', ...HEADERS], ...second(date).map((row) => ['', ...row])],
  summaryBetween: (date) => [HEADERS, ...first(date), ...SUMMARY, HEADERS, ...second(date)],
  afterSummary: (date) => [HEADERS, ...first(date), SUMMARY[0], ['户名', 'ABC LTD'], ...second(date)]
};

function parent() {
  const XLSX = require('xlsx');
  const { AppDatabase } = require('../../src/backend/database');
  const { readBalanceSeedRecords, upsertBalanceSeedRecord } = require('../../src/backend/balance-seed-store');
  const { SOURCE_DEFINITIONS, SOURCE_TYPES } = require('../../src/main-process/template-resources/position-structures');

  console.log('==== 网银账单：有一段读不准时整份不导入 e2e 集成验证 ====');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-multi-segment-'));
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
  const detailRows = (filePath) => readSheet(filePath).map((row) => [String(row.MerchantId), row.Currency, row['Credit Amount'] || 0, row['Debit Amount'] || 0]);
  const balanceRows = (filePath) => readSheet(filePath).map((row) => [String(row['银行账号']), row['币种'], row['期末余额']]);

  try {
    // ===== 主库、账户与期初余额 =====
    const database = new AppDatabase(path.join(userData, 'tool-data.sqlite'));
    database.init();
    const templateId = database.upsertTemplate({ name: 'SEG-US', sourceFileName: 'SEG-US.xlsx', headers: HEADERS }).id;
    database.replaceAutomationInstitutionBindings([{ institutionCode: 'SEG', ownerKind: 'template', ownerId: templateId }]);
    database.close();
    const map = (templateField, mappedField) => ({ templateField, mappedField, mappedFields: [mappedField] });
    const mappings = [
      map('BillDate', '交易日期'), map('MerchantId', '账号'), map('Currency', '币种'), map('Credit Amount', '收入'), map('Debit Amount', '支出'),
      map('Description', '流水号'), map('Balance', '通过发生额计算')
    ];
    const accountHeaders = [...SOURCE_DEFINITIONS[SOURCE_TYPES.BANK_ACCOUNT].headers];
    const accountFile = writeSource('银行账户信息.xlsx', [accountHeaders, accountHeaders.map((header) => ({
      '银行/通道简称': 'SEG', 开户地: 'US', 银行账号: ACCOUNT, 币种: 'USD', 账户性质: '客资', 账户状态: '正常', 是否参与对账: '是'
    })[header] ?? '')]);
    upsertBalanceSeedRecord(storageRoot, {
      templateName: 'SEG-US', merchantId: ACCOUNT, currency: 'USD', billDate: '2026-12-01', endBalance: 1000, generationMethod: '人工录入', overwrite: true
    });

    // ===== Billflow 任务（12-02，失败的先投递） =====
    const stageTask = (suffix, name, rows) => {
      const folder = `2026-12-02_SEG_${suffix}`;
      const directory = path.join(exchange, 'inbox', folder);
      fs.mkdirSync(directory, { recursive: true });
      const bytes = fs.readFileSync(writeSource(name, rows, directory));
      fs.writeFileSync(path.join(directory, 'request.json'), JSON.stringify({
        version: 1, taskId: `task-${folder}`, folder, institutionCode: 'SEG', institutionName: 'SEG', billType: 'B',
        startDate: '2026-12-02', endDate: '2026-12-02', createdAt: '2026-12-05T07:15:00.000Z',
        files: [{ name, billType: 'TRANSACTION', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), rows: rows.length - 1 }]
      }));
      return folder;
    };
    const tasks = {
      missingColumn: stageTask('missing', `Daily_${ACCOUNT}.xlsx`, FILES.missingColumn('2026-12-02')),
      summaryBetween: stageTask('summary', 'Daily-summary.csv', FILES.summaryBetween('2026-12-02')),
      normal: stageTask('normal', 'Daily.xlsx', FILES.normal('2026-12-02'))
    };

    // ===== 界面导入 =====
    const rejectedCases = [
      ['missingColumn', 'csv', templateId, /第 4 行像另一段表头、下面还有交易，与第 1 行的表头比，没有「流水号」。按同一套列读会漏掉交易，或把支出读成收入/],
      ['swapped', 'xlsx', templateId, /第 1 行像另一段表头、下面还有交易，与第 3 行的表头比，列的顺序或位置不同/],
      ['shifted', 'xlsx', AUTO, /第 4 行像另一段表头、下面还有交易，与第 1 行的表头比，不从同一列开始/],
      ['summaryBetween', 'xlsx', AUTO, /第 4 行是汇总行「总收入笔数」，软件读到这里就停止，其下第 8 行还有表头和交易。请把汇总行以后的内容拆成另一份文件/],
      ['afterSummary', 'csv', templateId, /第 4 行是汇总行「总收入笔数」，软件读到这里就停止，其下第 6 行还有交易/]
    ];
    const ops = [
      { op: 'files', files: [accountFile] },
      { op: 'call', id: 'pick', api: 'bankAccounts.pickImportFile', args: [] },
      { op: 'call', id: 'prepare', api: 'bankAccounts.prepareImport', args: [{ filePath: accountFile }] },
      { op: 'call', id: 'commit', api: 'bankAccounts.commitImport', args: [{ importToken: { $ref: 'prepare.importToken' } }] },
      { op: 'call', id: 'save', api: 'templates.saveMappings', args: [{ templateId, mappings, bigAccounts: [], fixedAssignments: [], dateFormat: 'auto' }] },
      { op: 'call', id: 'enable', api: 'automation.setEnabled', args: [true] },
      ...Object.values(tasks).map((folder) => ({ op: 'deliver', folder })),
      { op: 'call', id: 'disable', api: 'automation.setEnabled', args: [false] },
      { op: 'import', id: 'normalXlsx', files: [writeSource('seg-normal.xlsx', FILES.normal('2026-12-03'))], templateId: AUTO },
      { op: 'import', id: 'normalCsv', files: [writeSource('seg-normal.csv', FILES.normal('2026-12-04'))], templateId },
      ...rejectedCases.map(([id, kind, target]) => ({ op: 'import', id, files: [writeSource(`seg-${id}.${kind}`, FILES[id]('2026-12-05'))], templateId: target })),
      // 一批两份：好的那份也不生成
      { op: 'import', id: 'batch', files: [writeSource('batch-a.xlsx', [HEADERS, ...first('2026-12-05')]), writeSource('batch-b.xlsx', FILES.missingColumn('2026-12-05'))], templateId: AUTO },
      { op: 'exports', id: 'exports' }
    ];
    const child = spawnSync(require('electron'), [__filename], {
      cwd: root, encoding: 'utf8', timeout: 240000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env, STATEMENT_MULTI_SEGMENT_CHILD: '1', STATEMENT_MULTI_SEGMENT_OPS: JSON.stringify(ops),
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
    const exportOf = (kind, date) => {
      const found = state.exports.filter((file) => path.basename(file).startsWith('SEG-US') && path.basename(file).endsWith(`${kind}-${date}.xlsx`));
      assert.equal(found.length, 1, `${kind} ${date}：${JSON.stringify(state.exports.map((file) => path.basename(file)))}`);
      return path.join(storageRoot, found[0]);
    };
    equal([state.commit.status, state.save.status], ['success', 'success'], `账户与映射已保存 ${state.save.message || ''}`);

    // ===== 照常导入（12-02 由 Billflow 计一天） =====
    [['normalXlsx', '2026-12-03'], ['normalCsv', '2026-12-04']].forEach(([id, date], index) => {
      // 段间的说明行、小计行没有发生额，照旧计入“已过滤”的提示（warning）
      check(['success', 'warning'].includes(state[id].status), `${id}：导入成功`, state[id]);
      equal(detailRows(exportOf('COMMON', date)), EXPECTED, `${id}：两段交易读全，收支没有读反`);
      equal(balanceRows(exportOf('BALANCE', date)), [[ACCOUNT, 'USD', 1000 + NET * (index + 2)]], `${id}：余额`);
    });

    // ===== 整份不导入 =====
    const reports = listFiles(path.join(storageRoot, 'error-reports')).map((file) => fs.readFileSync(file, 'utf8'));
    rejectedCases.forEach(([id, kind, target, pattern]) => {
      const { status, message, errorReportReady, detailLines = [] } = state[id];
      equal(status, 'error', `${id}：不导入`);
      check(message.includes(`seg-${id}.${kind}`) && pattern.test(message), `${id}：写明文件、行号与原因`, message);
      // 指定模板时有报错文件；按表头识别模板时与其他读取错误一样，明细随结果带回界面
      const written = target === AUTO ? detailLines : reports.filter((text) => errorReportReady && text.includes(`seg-${id}.${kind}`));
      check(written.some((text) => /第 \d+ 行/.test(text)), `${id}：明细写明是哪一行`, written);
    });
    equal(state.batch.status, 'error', '一批里有一份读不准：整批不生成');
    check(/batch-b\.xlsx.*第 4 行像另一段表头/s.test(state.batch.message), '一批：指出是哪一份', state.batch.message);
    equal(state.exports.filter((file) => /-2026-12-05\.xlsx$/.test(file)), [], '不导入的账单没有生成明细与余额');
    equal(readBalanceSeedRecords(storageRoot, 'SEG').map((record) => [record.billDate, record.endBalance]).sort(),
      [['2026-12-01', 1000], ['2026-12-02', 1068.5], ['2026-12-03', 1137], ['2026-12-04', 1205.5]], '余额记录只有导入成功的几天');

    // ===== Billflow =====
    const outbox = (folder, name = '') => path.join(exchange, 'outbox', folder, name);
    const readResult = (folder) => JSON.parse(fs.readFileSync(outbox(folder, 'result.json'), 'utf8'));
    const failure = (folder, pattern, label) => {
      const failed = readResult(folder);
      equal([failed.status, fs.readdirSync(outbox(folder))], ['error', ['result.json']], `${label}：判失败，没有产物`);
      check(pattern.test(failed.message), `${label}：回执写明原因`, failed.message);
      check(!failed.message.includes(ACCOUNT), `${label}：回执不含完整账号`);
    };
    failure(tasks.missingColumn, /账单「Daily_\*+0001\.xlsx」有一段读不准，整份没有导入：第 4 行像另一段表头.*没有「流水号」/, 'Billflow 少一列');
    failure(tasks.summaryBetween, /第 4 行是汇总行「总收入笔数」.*第 8 行还有表头和交易/, 'Billflow 段间有汇总行');
    const normal = readResult(tasks.normal);
    equal([normal.status, normal.files.map((file) => [file.billType, file.rows])], ['ok', [['TRANSACTION', 4], ['BALANCE', 1]]], `Billflow 正常的多段账单 ${normal.message || ''}`);
    equal(detailRows(outbox(tasks.normal, normal.files[0].name)), EXPECTED, 'Billflow：明细读全');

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
        call: async ({ id, api, args }) => { state[id] = await call(api, resolveRefs(args)); },
        // 同界面：识别出大账号（autoAssign）时不进确认页，直接按识别结果完成
        import: async ({ id, files, templateId }) => {
          openPaths = files;
          const selected = await call('files.importFile', [templateId]);
          state[id] = selected.status === 'select-big-account' && selected.autoAssign
            ? await call('files.completeBigAccountSelection', [{ contextId: selected.contextId, useRecognizedAssignments: true }])
            : selected;
        },
        exports: async ({ id }) => {
          state[id] = listFiles(path.join(storageRoot, 'exports')).map((file) => path.relative(storageRoot, file));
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
        for (const step of JSON.parse(process.env.STATEMENT_MULTI_SEGMENT_OPS)) await handlers[step.op](step);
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

if (process.env.STATEMENT_MULTI_SEGMENT_CHILD === '1') child();
else {
  try {
    parent();
  } catch (error) {
    console.error('FAILURES', error.stack || error);
    process.exitCode = 1;
  }
}
