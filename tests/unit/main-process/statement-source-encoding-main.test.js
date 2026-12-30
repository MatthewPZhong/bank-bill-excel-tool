'use strict';

// v3.2.38「原始账单为CP932 编码」：main.js 里按模板选编码的读取入口、表头对不上时说明编码原因、导入新模板的查重、导入提示
//   （spec：changes/v3.2.38/feat/statement-cp932-source/spec.md §3.2、§3.5）

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const acorn = require('acorn');
const XLSX = require('xlsx');

const { FileValidationError, extractHeaders, normalizeCell, readRows } = require('../../../src/backend/file-service');
const { readRowsWithMetadata } = require('../../../src/backend/file-service/readers');
const { decodeCsvBytes } = require('../../../src/backend/file-service/csv-encoding');
const { TEMPLATE_TYPES, normalizeTemplateType } = require('../../../src/backend/database/utils');
const { formatFieldReferenceLines } = require('../../../src/main-process/template-header-update');
const { encodeCp932, encodeCp932Csv, toCsvText } = require('../../helpers/cp932-encoder');
const { sourceEncodingDeps, variableHeaderDeps } = require('../../helpers/statement-main-defaults');

const MAIN_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'src', 'main.js'), 'utf8');
const MAIN_AST = acorn.parse(MAIN_SOURCE, { ecmaVersion: 'latest', sourceType: 'script' });
const NAMES = [
  'statementSourceReadOptions', 'matchFileToTemplate', 'matchesTemplateHeaders', 'findStatementEncodingError', 'withStatementEncodingHint',
  'extractStatementTemplateHeaders', 'findConflictingTemplateByHeaders', 'findTemplateImportConflict', 'buildImportWarningDetailLines',
  'buildImportWarningMessage', 'readStatementTextRows', 'assertRuleValuesReadable', 'normalizeBundleTemplateHeaders',
  'resolveTemplateHeaderEncodingFix', 'describeHeaderEncodingFixNotes', 'describeHeaderEncodingFixMissing', 'findBundleOverwriteTarget'
];

function loadMain({ templates = [], pendingRecords = [] } = {}) {
  const deps = {
    ...variableHeaderDeps(), ...sourceEncodingDeps(), FileValidationError, TEMPLATE_TYPES, extractHeaders, normalizeCell, normalizeTemplateType,
    path, readRows, readRowsWithMetadata, createStatementWorkbookReadGuard: () => undefined,
    database: {
      listTemplates: () => templates,
      getTemplateByKey: (key) => templates.find((item) => item.templateKey === key) || null,
      getTemplateByName: (name) => templates.find((item) => item.name === name) || null,
      statementPendingBills: () => ({ listByTemplates: () => pendingRecords })
    },
    PENDING_BILL_LABEL: '存在Pending账单', buildTemplateFieldReferenceInput: () => ({}), getTemplateMappingConfig: () => ({}),
    templateHeaderUpdateTools: { collectGarbledRuleValues: () => [], formatFieldReferenceLines }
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
const ticked = (name, headers = HEADERS, overrides = {}) => template(name, headers, { sourceCp932Enabled: true, ...overrides });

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

// ⚠️ 资金口径：另一个只取前几列的模板是另一套映射，支出可能记成收入
test('最精确的模板因为编码的原因用不了时报出原因，不改用列数更少的模板', (t) => {
  const write = createWriter(t);
  const main = loadMain();
  const filePath = write('jp.csv', encodeCp932Csv(ROWS));
  const broken = write('broken.csv', brokenBytes());
  const shortHeaders = HEADERS.slice(0, 3);
  // 同一份账单的前三列也建过模板：没有勾选、列名是乱码的，与勾选并改正过的
  const shorts = [template('MUFG-JP', shortHeaders.map(garble)), ticked('MIZUHO-JP', shortHeaders)];
  const unfixed = ticked('SCB-JP', HEADERS.map(garble));
  const outcome = (file, templates) => {
    try {
      return main.matchFileToTemplate(file, templates).map((item) => item.name);
    } catch (error) {
      assert.ok(error instanceof FileValidationError, error.stack);
      return error.code;
    }
  };
  [[shorts[0]], [shorts[1]], shorts].forEach((others) => {
    [others, [...others].reverse()].forEach((list) => {
      assert.equal(outcome(filePath, [...list, unfixed]), 'TEMPLATE_HEADERS_ENCODING_STALE', '列名还没有改正');
      assert.equal(outcome(filePath, [unfixed, ...list]), 'TEMPLATE_HEADERS_ENCODING_STALE', '与模板的先后无关');
      assert.equal(outcome(broken, [...list, ticked('SCB-JP')]), 'SOURCE_TEXT_UNDECODABLE', '有读不出的字');
      assert.equal(outcome(broken, [...list, unfixed]), 'TEMPLATE_HEADERS_ENCODING_STALE', '两样都有时先改正列名');
      assert.deepEqual(outcome(filePath, [...list, ticked('SCB-JP')]), ['SCB-JP'], '都正常时照常取最精确的');
    });
  });
  // 反过来，用不了的是列数更少的那一个：不影响
  assert.deepEqual(outcome(filePath, [ticked('MIZUHO-JP', shortHeaders.map(garble)), template('SCB-JP', HEADERS.map(garble))]), ['SCB-JP']);
  assert.deepEqual(outcome(broken, [ticked('MIZUHO-JP', shortHeaders), template('SCB-JP', HEADERS.map(garble))]), ['SCB-JP']);
  // 文件本来就只有前三列：是列数更少的模板的账单
  const shortFile = write('short.csv', encodeCp932Csv(ROWS.map((row) => row.slice(0, 3))));
  assert.deepEqual(outcome(shortFile, [shorts[0], unfixed]), ['MUFG-JP']);
  // 没有勾选的模板不参与：同一家银行分别按 xlsx、csv 建过两个模板的，与以前一样
  assert.deepEqual(outcome(filePath, [shorts[0], template('XLSX-JP', HEADERS)]), ['MUFG-JP']);
});

// ⚠️ 资金口径：旧模板的过滤规则填的是正常日文，与乱码对不上，会多记本该过滤掉的行
test('没有勾选的旧模板按乱码列名对上、固定列又更多时，不悄悄选它：已勾选的模板对上的是同一段表头，按命中多个模板处理', (t) => {
  const write = createWriter(t);
  const main = loadMain();
  const headers = ['取引日', '2026年12月', '残高', '摘要'];
  const rows = [headers, ['20261201', '1', '2', '振込']];
  const filePath = write('jp.csv', encodeCp932Csv(rows));
  const variable = (name, names, overrides = {}) => ticked(name, names, { variableHeaderEnabled: true,
    variableHeaderConfig: { enabled: true, fields: [{ header: names[1], slot: 1 }] }, ...overrides });
  const old = template('SCB-JP（旧）', headers.map(garble));
  const outcome = (file, templates) => {
    try {
      return main.matchFileToTemplate(file, templates).map((item) => item.name);
    } catch (error) {
      assert.ok(error instanceof FileValidationError, error.stack);
      return error.code;
    }
  };
  const fixed = variable('SCB-JP', headers);
  assert.deepEqual([outcome(filePath, [old]), outcome(filePath, [fixed])], [['SCB-JP（旧）'], ['SCB-JP']], '各自单独时都能用');
  assert.deepEqual(outcome(filePath, [old, fixed]), ['SCB-JP（旧）', 'SCB-JP']);
  assert.deepEqual(outcome(filePath, [fixed, old]), ['SCB-JP', 'SCB-JP（旧）'], '与模板的先后无关');
  // 已勾选的那一个因为编码用不了：报出原因
  assert.equal(outcome(filePath, [old, variable('SCB-JP', headers.map(garble))]), 'TEMPLATE_HEADERS_ENCODING_STALE');
  const brokenFile = write('broken.csv', Buffer.concat([encodeCp932(toCsvText([headers])), encodeCp932('20261201,1,2,'), Buffer.from([0x81, 0x39]), encodeCp932('\r\n')]));
  assert.equal(outcome(brokenFile, [old, fixed]), 'SOURCE_TEXT_UNDECODABLE');
  // 旧模板多一列「列名只有全角空格」的列：按 CP932 是空白列，不是真的多一列
  const spaced = [...headers, '　'];
  const spacedFile = write('spaced.csv', encodeCp932Csv([spaced, ['20261201', '1', '2', '振込', '']]));
  assert.equal(garble('　'), '\uFFFD@');
  assert.deepEqual(outcome(spacedFile, [template('SCB-JP（旧）', spaced.map(garble)), variable('SCB-JP', headers)]), ['SCB-JP（旧）', 'SCB-JP']);
  // 以下照旧取最精确的：旧模板确实多一列；没有勾选的模板列名全是英文数字；另一家银行的账单
  assert.deepEqual(outcome(filePath, [old, variable('MUFG-JP', headers.slice(0, 3))]), ['SCB-JP（旧）']);
  const english = ['Date', 'JPY', 'Balance', 'Memo'];
  const englishFile = write('en.csv', encodeCp932Csv([english, ['20261201', '1', '2', '振込']]));
  assert.deepEqual(outcome(englishFile, [template('HSBC-JP', english), variable('SCB-JP', english)]), ['HSBC-JP']);
  assert.deepEqual(outcome(write('us.csv', Buffer.from('Date,Amount\r\n2026-12-01,1\r\n')), [old, fixed, template('HSBC-US', ['Date', 'Amount'])]), ['HSBC-US']);
});

// ⚠️ 资金口径：编码读不对、又另有一段表头对不上，两种情形叠在一起时，也不能改用列数更少的模板（漏读那一段，或记到别的渠道）
test('最精确的已勾选模板有变动列、文件里另有一段对不上：有没有读不出的字都不改用列数更少的模板', (t) => {
  const write = createWriter(t);
  const main = loadMain();
  const headers = ['取引日', '2026年12月', '残高', '摘要'];
  const wide = (names) => ticked('SCB-JP', names, { variableHeaderEnabled: true, variableHeaderConfig: { enabled: true, fields: [{ header: names[1], slot: 1 }] } });
  const narrow = ticked('MUFG-JP', ['残高', '摘要']);
  // 第二段少了固定列「取引日」
  const rows = [headers, ['20261201', '1', '2', '振込'], ['', '2027年1月', '残高', '摘要'], ['20270101', '3', '4', '振込']];
  const body = encodeCp932Csv(rows);
  const broken = Buffer.concat([body, encodeCp932('20270102,5,6,'), Buffer.from([0x81, 0x39]), encodeCp932('\r\n')]);
  const codeOf = (file, templates) => {
    try {
      return main.matchFileToTemplate(file, templates).map((item) => item.name);
    } catch (error) {
      assert.ok(error instanceof FileValidationError, error.stack);
      return error.code;
    }
  };
  const [clean, damaged] = [write('jp.csv', body), write('broken.csv', broken)];
  assert.deepEqual(codeOf(clean, [narrow]), ['MUFG-JP'], '列数更少的模板单独也对得上');
  for (const order of [[wide(headers), narrow], [narrow, wide(headers)]]) {
    assert.equal(codeOf(clean, order), 'VARIABLE_HEADER_LAYOUT_MISMATCH');
    assert.equal(codeOf(damaged, order), 'SOURCE_TEXT_UNDECODABLE');
  }
  assert.equal(codeOf(clean, [narrow, wide(headers.map(garble))]), 'TEMPLATE_HEADERS_ENCODING_STALE');
});

// 列名里有 é、± 不等于是乱码：xlsx、带 BOM 的 csv 按两种编码读出来相同，按正常文字处理
test('列名本来就有 é、±，账单又不受编码影响：照常取最精确的模板；另有一段对不上时报差在哪里，不报编码错误', (t) => {
  const write = createWriter(t);
  const main = loadMain();
  const variable = (name, headers, column) => ticked(name, headers, { variableHeaderEnabled: true, variableHeaderConfig: { enabled: true, fields: [{ header: column, slot: 1 }] } });
  const outcome = (file, templates) => {
    try {
      return main.matchFileToTemplate(file, templates).map((item) => item.name);
    } catch (error) {
      assert.ok(error instanceof FileValidationError, error.stack);
      return error.code;
    }
  };
  const withBom = (rows) => Buffer.from(`\uFEFF${toCsvText(rows)}`);
  const french = ['Date', 'Account', 'Libellé', 'Amount'];
  const rows = [french, ['2026-12-01', 'A', 'X', '100']];
  const templates = [template('BNP-FR', french), variable('SCB-JP', ['Date', 'Account', 'Memo', 'Amount'], 'Memo')];
  const workbook = path.join(path.dirname(write('bom.csv', withBom(rows))), 'fr.xlsx');
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'S');
  XLSX.writeFile(book, workbook);
  for (const file of [workbook, write('bom.csv', withBom(rows))]) {
    assert.deepEqual([outcome(file, templates), outcome(file, [...templates].reverse())], [['BNP-FR'], ['BNP-FR']], file);
  }
  // 没有 BOM 时两种读法确实不同，分不清哪个对：照旧请用户选
  assert.deepEqual(outcome(write('plain.csv', Buffer.from(toCsvText(rows))), templates), ['BNP-FR', 'SCB-JP']);

  const signed = ['Date', 'Account', 'Memo', 'Amount(±)'];
  const segments = [signed, ['2026-12-01', 'A', 'X', '100'], ['Date', 'Account', 'New', 'Amount(±)', 'Other'], ['2026-12-01', 'A', 'Y', '200', 'Z']];
  const jp = variable('SCB-JP', signed, 'Memo');
  assert.deepEqual(outcome(write('one.csv', withBom(segments.slice(0, 2))), [jp]), ['SCB-JP']);
  assert.equal(outcome(write('two.csv', withBom(segments)), [jp]), 'VARIABLE_HEADER_LAYOUT_MISMATCH');
});

test('内容只有二字节字符的 UTF-8 账单、只有半角片假名的列名：说明编码原因，不只报没有匹配的模板', (t) => {
  const write = createWriter(t);
  const main = loadMain();
  const errorOf = (file, item) => {
    try {
      return [main.matchFileToTemplate(file, [item]).map((match) => match.name)];
    } catch (error) {
      return [error.code, error.message];
    }
  };
  const [code, message] = errorOf(write('de.csv', Buffer.from('Date,Text\r\n2026-12-01,Groß\r\n')), ticked('DB-DE', ['Date', 'Text']));
  assert.equal(code, 'SOURCE_TEXT_UNDECODABLE');
  assert.match(message, /「de\.csv」第 2 行有按 CP932 读不出的文字.*不是的话.*取消勾选/);
  // 列名按 UTF-8 读出来没有读不出的字
  const kana = ['Date', 'ﾃｷﾖｳ', 'Amount', 'ﾒｲ'];
  const garbled = kana.map(garble);
  assert.equal(garbled.join('').includes('\uFFFD'), false);
  const filePath = write('kana.csv', encodeCp932Csv([kana, ['20261201', 'ﾌﾘｺﾐ', '1', '①']]));
  const unfixed = ticked('SCB-JP', garbled);
  const stale = errorOf(filePath, unfixed);
  assert.equal(stale[0], 'TEMPLATE_HEADERS_ENCODING_STALE');
  assert.match(stale[1], /列名还是乱码.*列名本来就没有乱码的，请取消勾选/);
  assert.throws(() => main.withStatementEncodingHint(unfixed, filePath, () => readRowsWithMetadata(filePath, garbled, main.statementSourceReadOptions(unfixed, filePath))),
    (error) => error.code === 'TEMPLATE_HEADERS_ENCODING_STALE');
  // 可以按这份账单改正；导入新模板时也认得出已有的模板
  const fix = main.resolveTemplateHeaderEncodingFix(unfixed, filePath);
  assert.deepEqual([fix.headers, fix.renames.map(({ to, column }) => [to, column])], [kana, [['ﾃｷﾖｳ', 2], ['ﾒｲ', 4]]]);
  assert.equal(main.resolveTemplateHeaderEncodingFix(ticked('SCB-JP', kana), filePath), null, '已经改正的不再提示');
  assert.equal(loadMain({ templates: [ticked('SCB-JP', kana)] }).findTemplateImportConflict(filePath, garbled).name, 'SCB-JP');
});

test('改正列名的说明：几列改正后同名时，写明只取最左一列、其余的要改选；旧的 Pending 记录里可能是乱码的也计入', (t) => {
  const write = createWriter(t);
  const main = loadMain();
  const recorded = loadMain({ pendingRecords: ['取引1', garble('取引1'), `${garble('ﾅｼ')} + 123`, '123'].map((identityLabel) => ({ identityLabel })) });
  const headers = ['取引日', '金額', '金額　'];
  const item = ticked('SCB-JP', headers.map(garble));
  const fix = main.resolveTemplateHeaderEncodingFix(item, write('jp.csv', encodeCp932Csv([headers, ['20261201', '1', '2']])));
  assert.deepEqual(fix.headers, ['取引日', '金額', '金額']);
  assert.deepEqual(main.describeHeaderEncodingFixNotes(item, fix),
    ['第 2、3 列改正后的列名都是「金額」，按列名只能取到最左的第 2 列；原来取其余各列的映射、规则改写成「金額（第 N 列）」，需要改选']);
  assert.deepEqual(recorded.describeHeaderEncodingFixNotes(item, { duplicates: [], merged: [] }),
    ['有 2 笔「存在Pending账单」记录的识别值是乱码或可能是乱码，与之后的账单可能对不上，请在【Pending账单记录】里核对']);
});

test('所选文件不能改正列名时的说明：按两种编码都没有这个模板的表头才写；列名本来就是这样的不写', (t) => {
  const write = createWriter(t);
  const main = loadMain();
  const noteOf = (item, file) => main.describeHeaderEncodingFixMissing(item, file).encodingFixMissingNote;
  const other = write('other.csv', Buffer.from('Date,Amount\r\n1,2\r\n'));
  assert.match(noteOf(ticked('SCB-JP', HEADERS.map(garble)), other), /^模板的列名还是乱码，但所选文件里没有对应的表头，不能自动改正/);
  assert.match(noteOf(ticked('SCB-JP', ['Date', garble('ﾒｲ')]), other), /^模板的列名可能还是乱码，但/);
  // 已经改正好、列名里有 × 的；银行改用 UTF-8、列名里有 ± 的：这份文件里就是这些列名
  const times = ['取引日', 'A×B'];
  const sign = ['Date', 'Amount(±)'];
  assert.equal(noteOf(ticked('SCB-JP', times), write('jp.csv', encodeCp932Csv([times, ['1', '2']]))), undefined);
  assert.equal(noteOf(ticked('SCB-JP', sign), write('utf8.csv', Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(toCsvText([sign, ['1', '2']]))]))), undefined);
  assert.equal(noteOf(ticked('SCB-JP', ['Date', 'Amount']), other), undefined, '列名没有乱码');
});

test('条件值是不是乱码，对着账单确定：命中的不生成，写明规则、正确的文字和第几行；日志不写账单里的文字', (t) => {
  const write = createWriter(t);
  const main = loadMain();
  const filePath = write('jp.csv', encodeCp932Csv([HEADERS, ['20261201', '1', '1', '残高ﾅｼ'], ['20261201', '1', '1', '±0']]));
  const ruleValue = (field, role = '1') => ({ area: 'preprocess-row-filter', target: '1', role, active: true, field, column: '入出金先内容', op: '包含' });
  const config = (...values) => ({ template: ticked('SCB-JP'), doubtfulRuleValues: values });
  assert.throws(() => main.assertRuleValuesReadable(config(ruleValue(garble('ﾅｼ')), ruleValue('±', '2')), filePath), (error) => {
    assert.equal(error.code, 'TEMPLATE_RULE_VALUE_GARBLED');
    assert.match(error.message, /模板「SCB-JP」有 1 处条件值是乱码/);
    assert.deepEqual(error.detailLines, ['以下条件值是乱码：', '原始账单预处理 · 过滤规则 #1 第 1 个条件 ← ż（账单里是「ﾅｼ」，见第 2 行）']);
    assert.deepEqual(error.logDetailLines, ['以下条件值是乱码：', '原始账单预处理 · 过滤规则 #1 第 1 个条件 ← ż']);
    return true;
  });
  // 正常的字、账单里没有出现的不拦
  assert.doesNotThrow(() => main.assertRuleValuesReadable(config(ruleValue('±'), ruleValue(garble('ﾒｲ'))), filePath));
  // 同一家银行的 xlsx 版：没有行号
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([HEADERS, ['20261201', 1, 1, 'ﾅｼ']]), 'Sheet1');
  const xlsxFile = path.join(path.dirname(filePath), 'jp.xlsx');
  XLSX.writeFile(workbook, xlsxFile);
  assert.throws(() => main.assertRuleValuesReadable(config(ruleValue(garble('ﾅｼ'))), xlsxFile), (error) => /（账单里是「ﾅｼ」）$/.test(error.detailLines[1]));
  // 没有这种条件值时不另外读文件
  assert.doesNotThrow(() => main.assertRuleValuesReadable({ template: ticked('SCB-JP') }, '/不存在/jp.csv'));
});

test('导入模板包会覆盖哪个模板：先按 templateKey，再按名称；只有 templateKey 不同、表头相同的照旧跳过', () => {
  const mine = { ...ticked('SCB-JP', ['A', 'B']), templateKey: 'k1' };
  const other = { ...template('DB-JP', ['C']), templateKey: 'k2' };
  const targetOf = (entry) => {
    const target = loadMain({ templates: [mine, other] }).findBundleOverwriteTarget(entry);
    return target && target.name;
  };
  assert.equal(targetOf({ templateKey: 'k1', name: 'SCB-JP（改名）', headers: ['X'] }), 'SCB-JP');
  assert.equal(targetOf({ templateKey: 'k9', name: 'SCB-JP', headers: ['A', 'C'] }), 'SCB-JP', '另一台电脑自己建的同名模板');
  assert.equal(targetOf({ templateKey: 'k9', name: 'SCB-JP', headers: ['A', 'B'] }), null, '表头相同：按表头重复跳过');
  assert.equal(targetOf({ templateKey: 'k9', name: 'SCB-JP', headers: ['C'] }), 'SCB-JP', '表头与别的模板重复：仍要确认，导入时再跳过');
  assert.equal(targetOf({ templateKey: '', name: 'SCB-JP', headers: ['A', 'B'] }), 'SCB-JP', '旧模板包没有 templateKey');
  assert.equal(targetOf({ templateKey: 'k9', name: 'HSBC-US', headers: ['A'] }), null);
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
  // 「模板表头字段不固定」的列数对不上：已写明差在哪里；表头两种读法都对得上时，报错里有「表头」也与编码无关
  const kept = (item, file, code) => assert.throws(() => main.withStatementEncodingHint(item, file, () => {
    throw new FileValidationError(code, '账单表头有问题');
  }), (error) => error.code === code);
  kept(template('SCB-JP', HEADERS), filePath, 'VARIABLE_HEADER_LAYOUT_MISMATCH');
  kept(template('HSBC-US', ['Date', 'Text']), write('us.csv', Buffer.from('Date,Text\r\n1,2\r\n')), 'OTHER_HEADER_ERROR');
  kept(template('HSBC-JP', ['Date', 'Text']), write('mixed.csv', encodeCp932Csv([['Date', 'Text'], ['1', '振込']])), 'OTHER_HEADER_ERROR');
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
