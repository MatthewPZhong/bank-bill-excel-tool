'use strict';

// v3.2.37「模板表头字段不固定」「只识读文件名」在 main.js 里的接线：按表头识别模板的取舍、单账户渠道不按内容套用、变动列日志、
//   模板更新的提示（spec：changes/v3.2.37/feat/statement-variable-header-filename-only/spec.md §3、§4）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const acorn = require('acorn');
const XLSX = require('xlsx');

const { FileValidationError, normalizeCell, readRowsWithMetadata } = require('../../../src/backend/file-service');
const { allAccountsDeps, currencyValueMappingDeps, variableHeaderDeps } = require('../../helpers/statement-main-defaults');

const SOURCE = fs.readFileSync(path.join(__dirname, '../../../src/main.js'), 'utf8');
const AST = acorn.parse(SOURCE, { ecmaVersion: 'latest', sourceType: 'script' });
function load(name, deps = {}) {
  const node = AST.body.find((item) => item.type === 'FunctionDeclaration' && item.id.name === name);
  assert.ok(node, name);
  const all = { FileValidationError, normalizeCell, path, readRowsWithMetadata, createStatementWorkbookReadGuard: () => undefined, ...variableHeaderDeps(), ...allAccountsDeps(), ...currencyValueMappingDeps(), ...deps };
  return Function(...Object.keys(all), `return (${SOURCE.slice(node.start, node.end)});`)(...Object.values(all));
}

const HEADERS = ['日期', '流水号', '币种', '收入', '支出'];
const CONFIG = { enabled: true, fields: [{ header: '收入', slot: 1 }, { header: '支出', slot: 2 }] };
const VARIABLE = { id: 1, name: 'VAR', headers: HEADERS, variableHeaderConfig: CONFIG };
const EXACT = { id: 2, name: 'EXACT', headers: ['日期', '流水号', '币种', 'In', 'Out'] };
const NARROW = { id: 3, name: 'NARROW', headers: ['日期', '流水号', '币种'] };

function statement(t, header) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'variable-header-main-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'statement.xlsx');
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([header, header.map((_cell, index) => `v${index}`)]), 'Sheet1');
  XLSX.writeFile(workbook, filePath);
  return filePath;
}

test('按表头识别模板：列数多的优先；列数相同时，表头完全一致的专用模板胜过按变动列匹配的模板', (t) => {
  const names = (header, templates) => load('matchFileToTemplate')(statement(t, header), templates).map((item) => item.name);
  assert.deepEqual(names(['日期', '流水号', '币种', 'A', 'B'], [NARROW, VARIABLE, EXACT]), ['VAR']);
  assert.deepEqual(names(['日期', '流水号', '币种', 'In', 'Out'], [VARIABLE, EXACT, NARROW]), ['EXACT']);
  assert.deepEqual(names(HEADERS, [VARIABLE, { ...VARIABLE, id: 4, name: 'COPY' }]), ['VAR', 'COPY'], '并列时都返回，由原有流程处理');
  // 没有勾选：换了表头的账单仍然对不上
  assert.deepEqual(names(['日期', '流水号', '币种', 'A', 'B'], [{ ...VARIABLE, variableHeaderConfig: { ...CONFIG, enabled: false } }]), []);
});

// 专用模板只对得上其中一段时，选它会漏掉其余各段（⚠️ 资金口径）
test('按表头识别模板：专用模板只对上后一段表头时不自动选它，与能读全的变动列模板都返回，由调用方按命中多个模板处理', (t) => {
  const november = { ...VARIABLE, headers: ['日期', '流水号', '币种', '11月收入', '11月支出'], variableHeaderConfig: { enabled: true, fields: [{ header: '11月收入', slot: 1 }, { header: '11月支出', slot: 2 }] } };
  const december = { id: 5, name: 'DEC', headers: ['日期', '流水号', '币种', '12月收入', '12月支出'] };
  const segment = (month) => [['日期', '流水号', '币种', `${month}月收入`, `${month}月支出`], [`2026-${month}-28`, `T${month}`, 'USD', '100', '']];
  const names = (rows) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'variable-header-main-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const filePath = path.join(directory, 'statement.csv');
    fs.writeFileSync(filePath, rows.map((row) => row.join(',')).join('\n'));
    return load('matchFileToTemplate')(filePath, [november, december]).map((item) => item.name);
  };
  assert.deepEqual(names([...segment(11), ...segment(12)]), ['VAR', 'DEC']);
  assert.deepEqual(names([...segment(12), ...segment(12)]), ['DEC'], '专用模板各段都对得上时照旧选它');
});

test('按表头识别模板：没有模板能用、但只差列数时说明差在哪个模板；有其他模板能用时照常采用', (t) => {
  const match = load('matchFileToTemplate');
  const filePath = statement(t, ['日期', '流水号', '币种', '手续费', 'A', 'B']);
  assert.throws(() => match(filePath, [VARIABLE]), (error) => (
    error.code === 'VARIABLE_HEADER_LAYOUT_MISMATCH' && /固定字段一致/.test(error.message) && /「VAR」/.test(error.message)
      && error.detailLines.join() === '第 1 行有 6 列表头，模板是 5 列'
  ));
  assert.deepEqual(match(filePath, [VARIABLE, NARROW]).map((item) => item.name), ['NARROW']);
});

test('只识读文件名：只维护了一个大账号时也交给选择流程，不按内容套用；没有勾选时照旧按内容识别', () => {
  const identified = [];
  const resolve = load('resolveDirectBigAccountRecognition', {
    expandBigAccountConfigurations: (items) => items.map((item) => ({ merchantId: item.merchantId, currency: 'USD' })),
    uniqueNormalizedValues: (values) => [...new Set(values)],
    isHeaderOnlyDetailRows: (rows) => rows.length <= 1,
    getEntryTemplateConfig: () => ({ template: { headers: HEADERS }, exportMappings: [] }),
    isMultiBigAccountMapping: () => true,
    identifyAccountsFromFile: () => { identified.push('content'); return { accounts: [{ merchantId: 'A1' }] }; },
    resolveRecognizedBigAccount: () => ({ status: 'ok', selectedBigAccount: { merchantId: 'A1', currency: 'USD' } })
  });
  const run = (nameSources, rows = [['BillDate'], ['2026-12-28']]) => resolve({
    fileEntries: [{ filePath: '/in/x.xlsx', detailRows: Object.assign(rows, { bigAccountRecognitionBasis: { nameSources } }) }],
    maintainedBigAccounts: [{ merchantId: 'A1' }], templateName: 'ONE'
  });
  const pending = run({ fileNameOnly: true, sources: [] });
  assert.deepEqual([pending.status, pending.candidates, identified], ['needs-selection', [{ merchantId: 'A1', currency: 'USD' }], []]);
  assert.match(pending.message, /只识读文件名/);
  assert.equal(run({ sources: [] }).status, 'ok');
  assert.deepEqual(identified, ['content']);
  // 只有表头的文件不需要大账号
  assert.equal(run({ fileNameOnly: true, sources: [] }, [['BillDate']]).status, 'ok');

  // 同时勾选「需要生成自有及其他账户账单」：账单内容能唯一确定账号时也不采用，返回 null 交给按文件名识别
  const recognizeOpened = load('recognizeOpenedBigAccount', {
    resolveDirectBigAccountRecognition: resolve,
    uniqueNormalizedValues: (values) => [...new Set(values)],
    isHeaderOnlyDetailRows: (rows) => rows.length <= 1,
    getEntryTemplateConfig: () => ({ template: { headers: HEADERS }, exportMappings: [] }),
    isMultiBigAccountMapping: () => true,
    database: { listEffectiveAccountMappings: () => [] },
    buildAccountMappingByBankId: () => ({}),
    identifyAccountsFromRecognitionBasis: () => ({}),
    confirmsOpenedBigAccount: () => true
  });
  const opened = (nameSources) => recognizeOpened({
    fileEntries: [{ filePath: '/in/x.xlsx', detailRows: Object.assign([['BillDate'], ['2026-12-28']], { bigAccountRecognitionBasis: { nameSources } }) }],
    bigAccounts: [{ merchantId: 'A1' }, { merchantId: 'A2' }], templateName: 'ONE'
  });
  assert.equal(opened({ fileNameOnly: true, sources: [] }), null);
  assert.deepEqual(opened({ sources: [] }), { merchantId: 'A1', currency: 'USD' });
});

test('变动列日志：逐段写实际文字；同一次导入多次读取同一文件只写一条，文字变了另写', () => {
  const logs = [];
  const log = load('logVariableHeaderNames', { maskAccountLikeTextForLog: (value) => String(value), appendActivityLogEntry: (entry) => logs.push(entry) });
  const segments = (actual) => [{ rowNumber: 2, columns: [{ header: '收入', actual }, { header: '支出', actual: 'Out' }] }];
  log('/in/a.xlsx', VARIABLE, segments('In'));
  log('/in/a.xlsx', VARIABLE, segments('In'));
  log('/in/a.xlsx', VARIABLE, segments('In Dec'));
  assert.deepEqual(logs.map((entry) => [entry.level, entry.details.at(-1)]), [
    ['info', '第 2 行：变动1（收入）= In；变动2（支出）= Out'], ['info', '第 2 行：变动1（收入）= In Dec；变动2（支出）= Out']
  ]);
});

test('模板更新的提示：没有变化时为空，去掉的字段与自动取消勾选都写明', () => {
  const describe = load('describeVariableHeaderReconcile');
  assert.equal(describe(VARIABLE, [...HEADERS, '备注']), '');
  assert.match(describe(VARIABLE, ['日期', '流水号', '币种', '支出']), /「收入」已不在新表头或有多列同名，不再是变动字段$/);
  assert.match(describe(VARIABLE, ['日期', '流水号', '金额']), /「收入」「支出」.*已取消勾选/);
  assert.equal(describe({ ...VARIABLE, variableHeaderConfig: null }, ['金额']), '');
});

test('模板包：有「模板表头字段不固定」的设置（含未勾选的草稿）或勾选「只识读文件名」时写 v19', () => {
  const version = load('resolveTemplateBundleVersion', {
    isFileNameOnlyRecognitionEnabled: load('isFileNameOnlyRecognitionEnabled'), isAllAccountsEnabled: load('isAllAccountsEnabled'), isPendingBillEnabled: () => false, normalizePendingBillConfig: () => null
  });
  assert.equal(version([{ mappings: [], variableHeaderConfig: CONFIG }]), 19);
  assert.equal(version([{ mappings: [], variableHeaderConfig: { ...CONFIG, enabled: false } }]), 19);
  assert.equal(version([{ mappings: [{ templateField: '只识读文件名', mappedField: '是' }] }]), 19);
});
