'use strict';

// v3.2.38「原始账单为CP932 编码」：main.js 里按模板选编码的读取入口、表头对不上时说明编码原因、导入新模板的查重、导入提示
//   （spec：changes/v3.2.38/feat/statement-cp932-source/spec.md §3.2、§3.5）

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const acorn = require('acorn');

const { FileValidationError, extractHeaders, normalizeCell, readRows } = require('../../../src/backend/file-service');
const { readRowsWithMetadata } = require('../../../src/backend/file-service/readers');
const { decodeCsvBytes } = require('../../../src/backend/file-service/csv-encoding');
const { TEMPLATE_TYPES, normalizeTemplateType } = require('../../../src/backend/database/utils');
const { encodeCp932, encodeCp932Csv, toCsvText } = require('../../helpers/cp932-encoder');
const { sourceEncodingDeps, variableHeaderDeps } = require('../../helpers/statement-main-defaults');

const MAIN_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'src', 'main.js'), 'utf8');
const MAIN_AST = acorn.parse(MAIN_SOURCE, { ecmaVersion: 'latest', sourceType: 'script' });
const NAMES = [
  'statementSourceReadOptions', 'matchFileToTemplate', 'matchesTemplateHeaders', 'findStatementEncodingError', 'withStatementEncodingHint',
  'extractStatementTemplateHeaders', 'findConflictingTemplateByHeaders', 'findTemplateImportConflict', 'buildImportWarningDetailLines',
  'buildImportWarningMessage'
];

function loadMain({ templates = [] } = {}) {
  const deps = {
    ...variableHeaderDeps(), ...sourceEncodingDeps(), FileValidationError, TEMPLATE_TYPES, extractHeaders, normalizeCell, normalizeTemplateType,
    path, readRows, readRowsWithMetadata, createStatementWorkbookReadGuard: () => undefined, database: { listTemplates: () => templates }
  };
  const sources = NAMES.map((name) => {
    const node = MAIN_AST.body.find((item) => item.type === 'FunctionDeclaration' && item.id && item.id.name === name);
    return MAIN_SOURCE.slice(node.start, node.end);
  });
  return Function(...Object.keys(deps), `${sources.join('\n')}\nreturn { ${NAMES.join(', ')} };`)(...Object.values(deps));
}

const garble = (text) => decodeCsvBytes(encodeCp932(text)).text;
const HEADERS = ['取引日', '入出金(円)', '残高(円)', '入出金先内容'];
const ROWS = [HEADERS, ['20261201', '12000', '112000', '振込'], ['20261201', '-350', '111650', '手数料']];
let nextId = 1;
const template = (name, headers, overrides = {}) => ({
  id: nextId++, name, headers, templateType: 'detail', sourceCp932Enabled: false, ...overrides
});
const ticked = (name, headers = HEADERS) => template(name, headers, { sourceCp932Enabled: true });

function createWriter(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'source-encoding-main-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return (name, bytes) => {
    const filePath = path.join(directory, name);
    fs.writeFileSync(filePath, bytes);
    return filePath;
  };
}

// 一个字读不出的 CP932 文件：第 3 行
const brokenBytes = () => Buffer.concat([encodeCp932(toCsvText(ROWS.slice(0, 2))), encodeCp932('20261201,1,2,'), Buffer.from([0x81, 0x39]), encodeCp932('\r\n')]);

test('按表头匹配：勾选了日文模板，不影响其他银行的 csv（UTF-8、GBK、英文）照常匹配', (t) => {
  const write = createWriter(t);
  const main = loadMain();
  // GBK 的「交易日期,金额」与一个 CP932 读不出的字节
  const gbkHeader = Buffer.concat([Buffer.from([0xBD, 0xBB, 0xD2, 0xD7, 0xC8, 0xD5, 0xC6, 0xDA, 0x2C, 0xBD, 0xF0, 0xB6, 0xEE, 0x81, 0x30]), Buffer.from('\r\n20261201,1\r\n')]);
  const gbkFile = write('gbk.csv', gbkHeader);
  const gbkTemplate = template('SCB-GB', readRows(gbkFile)[0]);
  const templates = [ticked('SCB-JP'), gbkTemplate, template('HSBC-US', ['Date', 'Amount']), template('DB-LU', ['日期', '金额'])];
  const matched = (filePath) => main.matchFileToTemplate(filePath, templates).map((item) => item.name);
  assert.deepEqual(matched(write('jp.csv', encodeCp932Csv(ROWS))), ['SCB-JP']);
  assert.deepEqual(matched(gbkFile), ['SCB-GB']);
  assert.deepEqual(matched(write('us.csv', Buffer.from('Date,Amount\r\n2026-12-01,1\r\n'))), ['HSBC-US']);
  assert.deepEqual(matched(write('lu.csv', Buffer.from('日期,金额\r\n2026-12-01,1\r\n'))), ['DB-LU']);
  // 银行以后改用 UTF-8：不用取消勾选
  assert.deepEqual(matched(write('jp-utf8.csv', Buffer.from(toCsvText(ROWS)))), ['SCB-JP']);
  // 没有模板对得上、又与编码无关：照旧返回空，由调用方报「未匹配到模板」
  assert.deepEqual(matched(write('other.csv', Buffer.from('A,B\r\n1,2\r\n'))), []);
  assert.deepEqual(matched(write('other-jp.csv', encodeCp932Csv([['別の列', '残高'], ['1', '2']]))), []);
  // 指定子模板时的单个判断：同样当作不匹配
  assert.deepEqual([main.matchesTemplateHeaders(gbkFile, templates[0]), main.matchesTemplateHeaders(write('jp2.csv', encodeCp932Csv(ROWS)), templates[0])], [false, true]);
});

test('都没有匹配上时说明编码原因：列名还是乱码、有读不出的字、没有勾选', (t) => {
  const write = createWriter(t);
  const main = loadMain();
  const filePath = write('jp.csv', encodeCp932Csv(ROWS));
  const others = [template('HSBC-US', ['Date', 'Amount'])];
  const codeOf = (file, templates) => {
    try {
      return main.matchFileToTemplate(file, templates).map((item) => item.name);
    } catch (error) {
      assert.ok(error instanceof FileValidationError);
      return [error.code, error.message];
    }
  };
  const stale = codeOf(filePath, [...others, ticked('SCB-JP', HEADERS.map(garble))]);
  assert.equal(stale[0], 'TEMPLATE_HEADERS_ENCODING_STALE');
  assert.match(stale[1], /模板「SCB-JP」的列名还是乱码.*点【更新】/);
  const broken = codeOf(write('broken.csv', brokenBytes()), [...others, ticked('SCB-JP')]);
  assert.equal(broken[0], 'SOURCE_TEXT_UNDECODABLE');
  assert.match(broken[1], /「broken\.csv」第 3 行有按 CP932 读不出的文字/);
  const unticked = codeOf(filePath, [...others, template('SCB-JP', HEADERS)]);
  assert.equal(unticked[0], 'SOURCE_TEXT_ENCODING_HINT');
  assert.match(unticked[1], /模板「SCB-JP」.*勾选「原始账单为CP932 编码」/);
  // 乱码模板没有勾选：与以前一样能匹配，账单照常生成，另有提示
  assert.deepEqual(codeOf(filePath, [...others, template('SCB-JP', HEADERS.map(garble))]), ['SCB-JP']);
  // 余额账单模板、没有这个勾选框的模板（线下调拨单）不提示去勾选
  const { sourceCp932Enabled: _unused, ...withoutToggle } = template('OFFLINE', HEADERS);
  assert.deepEqual(codeOf(filePath, [withoutToggle, template('SCB-JP', HEADERS, { templateType: 'balance' })]), []);
});

test('指定模板导入时表头对不上，改报编码原因；其他错误与合法 UTF-8 的表头错误原样报出', (t) => {
  const write = createWriter(t);
  const main = loadMain();
  const filePath = write('jp.csv', encodeCp932Csv(ROWS));
  const readWith = (item, file) => main.withStatementEncodingHint(item, file, () => readRowsWithMetadata(file, item.headers, main.statementSourceReadOptions(item, file)));
  assert.equal(readWith(ticked('SCB-JP'), filePath).rows.length, 3);
  assert.throws(() => readWith(template('SCB-JP', HEADERS), filePath), (error) => error.code === 'SOURCE_TEXT_ENCODING_HINT');
  const utf8 = write('utf8.csv', Buffer.from('日期,金额\r\n1,2\r\n'));
  assert.throws(() => readWith(template('DB-LU', ['日期', '余额']), utf8), (error) => /表头/.test(error.message) && error.code !== 'SOURCE_TEXT_ENCODING_HINT');
  assert.throws(() => main.withStatementEncodingHint(template('SCB-JP', HEADERS), filePath, () => { throw new TypeError('表头'); }), TypeError);
});

test('导入新模板查重：同一家银行已有勾选并改正好的模板时不再建出乱码模板；没有勾选的同名列模板不算重复', (t) => {
  const write = createWriter(t);
  const filePath = write('jp.csv', encodeCp932Csv(ROWS));
  const conflictOf = (templates, file = filePath) => {
    const main = loadMain({ templates });
    const conflict = main.findTemplateImportConflict(file, main.extractStatementTemplateHeaders(file));
    return conflict && conflict.name;
  };
  assert.equal(conflictOf([]), null);
  assert.equal(conflictOf([ticked('SCB-JP')]), 'SCB-JP');
  assert.equal(conflictOf([template('OLD-JP', HEADERS.map(garble))]), 'OLD-JP', '乱码列名相同，照旧算重复');
  // 从 xlsx 版账单建的模板，列名是正常日文、没有勾选：与这份 csv 是两种来源
  assert.equal(conflictOf([template('XLSX-JP', HEADERS)]), null);
  // 按 CP932 也读不出时不比较，也不报错
  assert.equal(conflictOf([ticked('SCB-JP')], write('broken.csv', Buffer.concat([encodeCp932('取引日,'), Buffer.from([0xFF]), Buffer.from('\r\n1,2\r\n')]))), null);
});

test('导入提示：写明文件、行数与前 10 个行号，指引去哪里勾选；活动日志不写行号', () => {
  const main = loadMain();
  const warnings = [
    { type: 'source-text-undecodable', fileName: 'a.csv', rowCount: 12, rowNumbers: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
    { type: 'source-text-undecodable', fileName: 'b.csv', rowCount: 1, rowNumbers: [7] },
    { type: 'summary-row-skipped', fileName: 'a.csv', rowNumber: 3 }
  ];
  const lines = main.buildImportWarningDetailLines(warnings);
  assert.match(lines[0], /不是 UTF-8 编码.*规则里填的正常文字也对不上.*勾选「原始账单为CP932 编码」，再重新导入/);
  assert.deepEqual(lines.slice(1, 3), ['文件“a.csv”共12行有读不出的文字：第1、2、3、4、5、6、7、8、9、10行等', '文件“b.csv”共1行有读不出的文字：第7行']);
  assert.deepEqual(main.buildImportWarningDetailLines(warnings, { forLog: true }).slice(1, 3), ['文件“a.csv”共12行有读不出的文字', '文件“b.csv”共1行有读不出的文字']);
  const message = main.buildImportWarningMessage({ warnings, balanceReady: true, balanceRequested: true });
  assert.match(message, /2份文件有读不出的文字（日文账单请勾选「原始账单为CP932 编码」后重新导入）.*已跳过1条账单自带的合计行/);
  assert.equal(main.buildImportWarningDetailLines([]).length, 0);
});
