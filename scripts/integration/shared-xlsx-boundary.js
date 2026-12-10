'use strict';
// 共用 XLSX 基础设施真实文件链路：账单预读、Toolbox 投影、模板文件表头读取/VCC spill（BizOP 候选输出随 v3.2.20 业务OP下线移除；
//   平盘流式导入随 v3.2.26 平盘后端清空移除，其读法保留在模板文件的表头读取里）。
// fixture 与数据库均在本次独占临时目录；取消后 await close，并通过子进程自然退出检查私有 SST 目录。
// 普通取消/正常退出不代表 worker 强制 terminate 回收或 Windows/Excel/WPS 验收。
// 用法：node scripts/integration/shared-xlsx-boundary.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const XLSX = require('xlsx');
const { Linter } = require('eslint');
const { writeXlsx } = require('../../tests/helpers/flow-statement-xlsx');
const { readMeaningfulRowsHead } = require('../../src/backend/file-service/readers');
const { streamToolboxXlsxTables } = require('../../src/main-process/toolbox-format-io');
const {
  openPositionWorkbook, readPhysicalHeader
} = require('../../src/main-process/template-resources/xlsx-header-reader');
const { BANK_STATEMENT_FIELDS } = require('../../src/constants/bank-statement-fields');
const { BANK_SHEET_NAME } = require('../../src/main-process/template-resources/position-structures');
const { openWorkbookSheets, streamDetailRows } = require('../../src/backend/vcc-financial-op/workbook-reader');
const { SOURCE_TYPES, PENDING_HEADERS } = require('../../src/backend/vcc-financial-op/definitions');
const { openRichWorkbook } = require('../../src/backend/xlsx/rich-workbook');

let passed = 0;
const failures = [];
const skips = [];
function equal(actual, expected, label) {
  assert.deepEqual(actual, expected, label);
  passed += 1;
}
function truth(value, label) {
  assert.ok(value, label);
  passed += 1;
}
async function rejects(action, expected, label) {
  await assert.rejects(action, expected, label);
  passed += 1;
}
async function group(label, action) {
  try { await action(); console.log(`PASS ${label}`); }
  catch (error) { failures.push({ label, error }); console.error(`FAIL ${label}: ${error.stack}`); }
}
function writeSheet(filePath, sheetName, headers, records) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    headers,
    ...records.map((record) => headers.map((header) => record[header] ?? ''))
  ]), sheetName);
  XLSX.writeFile(book, filePath, { bookSST: true });
}

// 本分支局部边界检查；正式 G8 配置激活由 G8 集成负责。
function createDeprecatedImportChecker() {
  const repositoryRoot = path.resolve(__dirname, '../..');
  const commonDirectory = path.join(repositoryRoot, 'src/backend/xlsx');
  const leafNames = ['excel-text', 'ooxml-namespaces', 'number-date', 'model', 'style-registry', 'xlsx-sheet-scanner'];
  const deprecatedFiles = new Set([
    ...leafNames.map((name) => `src/backend/toolbox-format/${name}.js`),
    'src/backend/big-table-import/zip-reader.js',
    'src/backend/xlsx-rich-reader.js'
  ].map((file) => path.join(repositoryRoot, file)));
  const assemblyFile = path.join(repositoryRoot, 'src/backend/toolbox-format/xlsx-pass.js');
  const aggregateFile = path.join(repositoryRoot, 'src/backend/toolbox-format/index.js');
  const assemblySymbols = new Set(['ToolboxXlsxPass', 'openToolboxXlsxPass']);
  const commonSymbols = new Set([...leafNames, 'workbook-parts'].flatMap((name) =>
    Object.keys(require(path.join(commonDirectory, name)))));
  const linter = new Linter();
  const rule = {
    meta: { schema: [], messages: { deprecated: '公共 XLSX API 必须从 src/backend/xlsx 读取：{{target}}' } },
    create(context) {
      return {
        CallExpression(node) {
          const literalRequire = node.callee.type === 'Identifier' && node.callee.name === 'require';
          const resolveRequire = node.callee.type === 'MemberExpression' && node.callee.object.name === 'require'
            && node.callee.property.name === 'resolve';
          const request = node.arguments[0]?.value;
          if ((!literalRequire && !resolveRequire) || typeof request !== 'string' || !request.startsWith('.')) return;
          let target;
          try { target = require.resolve(path.resolve(path.dirname(context.filename), request)); }
          catch (_error) { return; }
          let rejected = deprecatedFiles.has(target);
          if (target === assemblyFile || target === aggregateFile) {
            // 原 index 继续向 xlsx-pass 转发其历史 helper；它不是新增业务消费者。
            if (context.filename === aggregateFile && target === assemblyFile) return;
            const parent = node.parent;
            let names = null;
            if (parent.type === 'VariableDeclarator' && parent.id.type === 'ObjectPattern') {
              if (parent.id.properties.every((item) => item.type === 'Property' && !item.computed)) {
                names = parent.id.properties.map((item) => item.key.name ?? item.key.value);
              }
            } else if (parent.type === 'MemberExpression' && parent.object === node) {
              const property = parent.computed ? parent.property.value : parent.property.name;
              if (typeof property === 'string') names = [property];
            }
            rejected = !names || names.some((name) => target === assemblyFile
              ? !assemblySymbols.has(name) : commonSymbols.has(name));
          }
          if (rejected) context.report({ node, messageId: 'deprecated', data: { target: request } });
        }
      };
    }
  };
  return (source, filename) => linter.verify(source, [{
    files: ['**/*.js'], languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    plugins: { xlsx: { rules: { 'no-deprecated-import': rule } } },
    rules: { 'xlsx/no-deprecated-import': 'error' }
  }], { filename, allowInlineConfig: false, reportUnusedDisableDirectives: false });
}

async function runCloseChild(filePath, tempRoot) {
  const cancelToken = { cancelled: false };
  const workbook = await openRichWorkbook(filePath, { memoryBudgetBytes: 1, sstTempRoot: tempRoot, cancelToken });
  assert.equal(workbook.sharedStrings.mode, 'disk');
  try {
    await assert.rejects(workbook.scan(() => { cancelToken.cancelled = true; }), { code: 'TOOLBOX_XLSX_CANCELLED' });
  } finally { await workbook.close(); }
  assert.equal(fs.existsSync(tempRoot), false);
  console.log('reader cancelled and closed');
}

async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-xlsx-boundary-'));
  const fixture = path.join(root, 'mixed.xlsx');
  const precise = '1234567890123456789.123456789';
  const expectedLegacy = [['标识', '金额', '备注'], ['001', String(Number.parseFloat(precise)), '中文 & <tag>'], ['002', '0', '尾行']];
  await writeXlsx(fixture, { headers: expectedLegacy[0], sharedStrings: ['中文 & <tag>'], rowCount: 2,
    row: (index) => index === 0 ? ['001', { t: 'n', v: precise }, { t: 's', v: '0' }] : ['002', { t: 'n', v: '-0' }, '尾行'] });
  try {
    await group('账单真实 legacy 预读保持行序、数值投影与截断', async () => {
      const complete = await readMeaningfulRowsHead(fixture, 0, { maxColCount: 3 });
      equal(complete.rows, expectedLegacy, '账单值及类型');
      equal(complete.truncated, false, '完整读取');
      const head = await readMeaningfulRowsHead(fixture, 2, { maxColCount: 3 });
      equal(head.rows, expectedLegacy.slice(0, 2), '预读截断');
      equal(head.truncated, true, '截断标记');
    });

    await group('Toolbox 真实装配保持类型/lexical 与业务 legacy 投影', async () => {
      const output = [];
      const cells = [];
      const summary = await streamToolboxXlsxTables(fixture, {
        onHeader(info) { output.push(info.normalizedHeaders); },
        onDataRow(row, context) { output.push(context.matchValues); cells.push(row.cells); }
      });
      equal(output, expectedLegacy, 'Toolbox 业务行和账单 legacy 一致');
      equal(summary.dataRowCount, 2, '数据行数');
      equal(cells[0].map((cell) => cell.cellType), ['text', 'number', 'text'], 'rich 单元格类型');
      equal(cells[0][1].rawLexicalValue, precise, 'rich 保留精确金额词元');
      equal(cells[0][2].decodedSemanticValue, '中文 & <tag>', 'SST XML 解码');
      const token = { cancelled: false };
      await rejects(() => streamToolboxXlsxTables(fixture, {
        cancelToken: token, onDataRow() { token.cancelled = true; }
      }), { code: 'TOOLBOX_XLSX_CANCELLED' }, 'Toolbox 取消不返回部分成功');
    });

    await group('模板文件表头读取（原 Position 读法）：真实银行表头、低预算 spill 与取消清理', async () => {
      const file = path.join(root, 'position.xlsx');
      writeSheet(file, BANK_SHEET_NAME, BANK_STATEMENT_FIELDS, [
        { BizId: '000001', BillDate: new Date(2026, 8, 2), Currency: 'USD', 'Credit Amount': 12.5 },
        { BizId: '000002', BillDate: new Date(2026, 8, 3), Currency: 'USD', 'Debit Amount': 2.25 }
      ]);
      const baselineBook = XLSX.readFile(file, { cellDates: true });
      const [baseline] = XLSX.utils.sheet_to_json(baselineBook.Sheets[BANK_SHEET_NAME], { header: 1, defval: '' });
      const tempRoot = path.join(root, 'position-sst');
      const workbook = await openPositionWorkbook(file, { sstTempRoot: tempRoot, sstMemoryBudgetBytes: 1 });
      try {
        equal(workbook.sheets.map((sheet) => sheet.name), [BANK_SHEET_NAME], '工作表清单');
        equal(workbook.sharedStrings.mode, 'disk', '实际触发 spill');
        equal(fs.existsSync(tempRoot), true, 'spill 目录在读取期间存在');
        equal(await readPhysicalHeader(workbook, workbook.sheets[0]), baseline.map(String), '表头对照同 fixture SheetJS');
        const token = { cancelled: true };
        await rejects(() => readPhysicalHeader(workbook, workbook.sheets[0], token),
          { code: 'position-import-cancelled' }, '取消错误映射');
      } finally {
        await workbook.close();
      }
      equal(fs.existsSync(tempRoot), false, '关闭后的 spill 清理');
    });

    await group('共享字符串落盘在打开阶段全部写出：末批写不出时打开即失败并清理', async () => {
      const file = path.join(root, 'spill-open.xlsx');
      writeSheet(file, '数据', ['名称', '备注'], [{ 名称: '第一行', 备注: '甲' }, { 名称: '第二行', 备注: '乙' }]);
      const tempRoot = path.join(root, 'spill-open-sst');
      const originalWriteSync = fs.writeSync;
      let writes = 0;
      fs.writeSync = function (...args) { writes += 1; return originalWriteSync.apply(this, args); };
      try {
        const workbook = await openRichWorkbook(file, { memoryBudgetBytes: 1, sstTempRoot: tempRoot });
        try {
          equal(workbook.sharedStrings.mode, 'disk', '实际触发 spill');
          truth(writes > 0, '打开阶段已写盘');
          const written = writes, rows = [];
          equal(fs.statSync(path.join(tempRoot, 'sst.idx')).size, workbook.sharedStrings.count * 12, '打开成功时索引已全部落盘');
          await workbook.scan((row) => { rows.push(row); });
          equal([rows.length, writes], [3, written], '扫描读取不再写盘');
        } finally { await workbook.close(); }
        equal(fs.existsSync(tempRoot), false, '关闭后的 spill 清理');

        fs.writeSync = function () { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); };
        await rejects(() => openRichWorkbook(file, { memoryBudgetBytes: 1, sstTempRoot: tempRoot }),
          { code: 'TOOLBOX_XLSX_FORMAT_INVALID' }, '末批写不出时在打开阶段按原有错误码失败');
        equal(fs.existsSync(tempRoot), false, '打开失败不留下 spill 目录');
      } finally { fs.writeSync = originalWriteSync; }
    });

    await group('VCC 真实 Pending 明细保留 key 类型及 shared workbook 关闭责任', async () => {
      const file = path.join(root, 'vcc.xlsx');
      const records = [
        { PendingBizId: '000001', 金额: 12.5, 币种: 'USD', 平账账期: '2026-09' },
        { PendingBizId: '000002', 金额: -2.25, 币种: 'USD', 平账账期: '2026-09' }
      ];
      writeSheet(file, '明细', PENDING_HEADERS, records);
      const tempRoot = path.join(root, 'vcc-sst');
      const workbook = await openWorkbookSheets(file, { sstTempRoot: tempRoot, sstMemoryBudgetBytes: 1 });
      try {
        equal(workbook.sharedStrings.mode, 'disk', 'VCC 实际触发 spill');
        const observed = [];
        const summary = await streamDetailRows(file, SOURCE_TYPES.PENDING, { workbook,
          onDataRow(value) { observed.push(value); } });
        equal(summary.rowCount, 2, 'VCC 业务行数');
        equal(observed.map((row) => row.values), records.map((record) => PENDING_HEADERS.map((header) => String(record[header] ?? ''))), 'VCC 业务字符串合同');
        equal(observed.map((row) => [row.rowR, row.keyCellType]), [[2, 's'], [3, 's']], 'VCC 身份列 SST 类型及行号');
        truth(fs.existsSync(tempRoot), '共享 workbook 由上层继续持有');
        const failure = new Error('测试调用方拒绝行');
        await rejects(() => streamDetailRows(file, SOURCE_TYPES.PENDING, { workbook,
          onDataRow() { throw failure; } }), (error) => error === failure, '扫描失败保留原始错误');
      } finally { await workbook.close(); }
      equal(fs.existsSync(tempRoot), false, 'VCC 所有者 await close 后清理');
    });

    await group('rich 普通取消、await close 与真实子进程自然退出', async () => {
      const tempRoot = path.join(root, 'child-sst');
      const child = spawnSync(process.execPath, [__filename, '--close-child', fixture, tempRoot], {
        cwd: path.resolve(__dirname, '../..'), encoding: 'utf8', timeout: 15000
      });
      equal(child.error, undefined, '子进程按时退出');
      equal(child.status, 0, `子进程退出状态：${child.stderr}`);
      truth(child.stdout.includes('reader cancelled and closed'), '子进程完成取消和关闭');
      equal(fs.existsSync(tempRoot), false, '真实退出后私有 spill 根不存在');
    });

    await group('生产代码没有新增或遗留的公共 XLSX 旧 API 入边', async () => {
      const check = createDeprecatedImportChecker();
      const sourceRoot = path.resolve(__dirname, '../../src');
      const violations = [];
      function inspect(directory) {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          const file = path.join(directory, entry.name);
          if (entry.isDirectory()) inspect(file);
          else if (entry.name.endsWith('.js')) {
            for (const result of check(fs.readFileSync(file, 'utf8'), file)) {
              violations.push(`${path.relative(sourceRoot, file)}:${result.line} ${result.message}`);
            }
          }
        }
      }
      inspect(sourceRoot);
      equal(violations, [], '生产路径弃用 API 入边');
      const probe = path.join(sourceRoot, 'backend/shared-xlsx-boundary-probe.js');
      for (const source of [
        "const { openRichWorkbook } = require('./xlsx-rich-reader');",
        "require('./toolbox-format/xlsx-pass').parseWorkbookXml('');",
        "const { parseWorkbookXml } = require('./toolbox-format');"
      ]) equal(check(source, probe).length, 1, '旧 shim/helper/聚合 helper 均被检查拒绝');
      // v3.2.26：平盘的共享字符串旧入口随平盘后端清空退役，文件不得恢复。
      equal(fs.existsSync(path.join(sourceRoot, 'backend/position-reconciliation-import/shared-strings-provider.js')), false,
        '已退役的平盘共享字符串旧入口不存在');
      equal(check("const { openToolboxXlsxPass } = require('./toolbox-format/xlsx-pass');", probe), [], 'Toolbox 业务装配保持合法');
      equal(check("const { parseWorkbookXml } = require('./xlsx/workbook-parts');", probe), [], '公共解析入口保持合法');
    });

    await group('公共 XLSX 全部模块的源码依赖闭包不反向载入业务', async () => {
      const commonRoot = path.resolve(__dirname, '../../src/backend/xlsx');
      const sourcePrefix = path.resolve(__dirname, '../../src') + path.sep;
      const allowedCommon = path.resolve(__dirname, '../../src/backend/file-service/common.js');
      const pending = [];
      function loadDirectory(directory) {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          const file = path.join(directory, entry.name);
          if (entry.isDirectory()) loadDirectory(file);
          else if (entry.name.endsWith('.js')) { require(file); pending.push(require.cache[require.resolve(file)]); }
        }
      }
      loadDirectory(commonRoot);
      const seen = new Set();
      while (pending.length) {
        const current = pending.pop();
        if (seen.has(current.id)) continue;
        seen.add(current.id);
        if (current.filename.startsWith(sourcePrefix)) {
          truth(current.filename.startsWith(commonRoot + path.sep) || current.filename === allowedCommon, current.filename);
        }
        pending.push(...current.children);
      }
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  for (const skipped of skips) console.log(`SKIP ${skipped}`);
  console.log(`==== ${passed}/${passed + failures.length} PASS ====`);
  if (failures.length) process.exitCode = 1;
}

if (process.argv[2] === '--close-child') {
  runCloseChild(process.argv[3], process.argv[4]).catch((error) => { console.error(error); process.exitCode = 1; });
} else {
  run().catch((error) => { console.error('FATAL', error); process.exitCode = 1; });
}
