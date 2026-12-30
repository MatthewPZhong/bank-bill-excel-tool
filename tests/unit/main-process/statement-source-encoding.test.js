'use strict';

// v3.2.38「原始账单为CP932 编码」：按列位置对出正确的列名、判断列名是不是还是乱码
//   （spec：changes/v3.2.38/feat/statement-cp932-source/spec.md §3.3）

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { readRows } = require('../../../src/backend/file-service/readers');
const { decodeCsvBytes } = require('../../../src/backend/file-service/csv-encoding');
const encoding = require('../../../src/main-process/statement-source-encoding');
const { encodeCp932, encodeCp932Csv } = require('../../helpers/cp932-encoder');

const garble = (text) => decodeCsvBytes(encodeCp932(text)).text;
const template = (headers, overrides = {}) => ({ name: 'SCB-JP', headers, sourceCp932Enabled: true, ...overrides });

function createResolver(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'source-encoding-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  // 与 main.js resolveTemplateHeaderEncodingFix 相同：同一份文件按两种编码各读一次
  return (rows, item) => {
    const filePath = path.join(directory, 'bill.csv');
    fs.writeFileSync(filePath, encodeCp932Csv(rows));
    const read = (textEncoding) => readRows(filePath, { blankrows: true, textEncoding });
    return encoding.resolveDecodedHeaders(item, { garbledRows: read('utf-8'), decodedRows: read('cp932') });
  };
}

test('没有勾选时按 UTF-8；已勾选、列名又有读不出的字时才需要改正', () => {
  assert.deepEqual([template(['A']), template(['A'], { sourceCp932Enabled: false }), null].map(encoding.sourceTextEncodingOf), ['cp932', 'utf-8', 'utf-8']);
  assert.deepEqual([[garble('取引日')], ['取引日'], ['Date'], [], undefined].map((headers) => encoding.needsHeaderEncodingFix(template(headers))),
    [true, false, false, false, false]);
  assert.equal(encoding.needsHeaderEncodingFix(template([garble('取引日')], { sourceCp932Enabled: false })), false);
  assert.match(encoding.describeGarbledHeadersHint([garble('取引日')]), /勾选「原始账单为CP932 编码」并保存/);
  assert.equal(encoding.describeGarbledHeadersHint(['取引日', 'Date']), '');
});

test('对出正确的列名：表头前有说明行、空行，左侧有空列，中间有空白列', (t) => {
  const resolve = createResolver(t);
  const headers = ['取引日', '入出金(円)', '残高(円)', '入出金先内容', 'Ref'];
  const garbled = headers.map(garble);
  assert.deepEqual(resolve([headers, ['20261201', '1', '2', '振込', 'X']], template(garbled)), headers);
  assert.deepEqual(resolve([['口座番号', '7654321'], [], ['', ...headers], ['', '20261201', '1', '2', '振込', 'X']], template(garbled)), headers);
  // 模板列名里有空白列：账单里也有空白列、或者没有这个空白列，都能对上
  const spaced = ['取引日', '', '残高(円)', '摘要'];
  assert.deepEqual(resolve([spaced, ['20261201', '', '2', '振込']], template(spaced.map(garble))), spaced);
  assert.deepEqual(resolve([['取引日', '残高(円)', '摘要'], ['20261201', '2', '振込']], template(spaced.map(garble))), spaced);
  // 模板末尾多一个空白列
  assert.deepEqual(resolve([headers, ['20261201', '1', '2', '振込', 'X']], template([...garbled, ''])), [...headers, '']);
  assert.equal(resolve([['別の列', '残高(円)']], template(garbled)), null, '不是这个模板的账单');
});

test('对出正确的列名：「模板表头字段不固定」的变动列在这份账单里是别的文字', (t) => {
  const resolve = createResolver(t);
  const headers = ['取引日', '12月残高', 'JPY', '摘要'];
  const item = template(headers.map(garble), {
    variableHeaderEnabled: true, variableHeaderConfig: { enabled: true, fields: [{ header: garble('12月残高'), slot: 1 }, { header: 'JPY', slot: 2 }] }
  });
  // 变动的日文列按这份账单的文字改正；英文数字的列名不受编码影响，保留模板原来的
  assert.deepEqual(resolve([['取引日', '1月残高', 'USD', '摘要'], ['20260101', '1', '2', '振込']], item), ['取引日', '1月残高', 'JPY', '摘要']);
});

test('新旧列名的对照：只含变了的列；乱码不含替换字符、只是文字不同的也要改', () => {
  // 半角 ﾂｱ 按 UTF-8 恰好读成 ±，没有替换字符
  assert.equal(garble('ﾂｱ'), '±');
  assert.deepEqual(encoding.buildHeaderRenames([garble('取引日'), 'Ref', '±'], ['取引日', 'Ref', 'ﾂｱ']), {
    renames: [{ from: garble('取引日'), to: '取引日', column: 1 }, { from: '±', to: 'ﾂｱ', column: 3 }], duplicates: []
  });
});

test('新旧列名的对照：几列的乱码相同时引用都改到最左一列，并列出来请用户核对', () => {
  assert.equal(garble('取引日'), garble('相手先'));
  const { renames, duplicates } = encoding.buildHeaderRenames(['取引日', '残高', '相手先'].map(garble), ['取引日', '残高', '相手先']);
  assert.deepEqual(renames.map(({ to, column }) => [to, column]), [['取引日', 1], ['残高', 2]]);
  assert.deepEqual(duplicates, [{ to: '取引日', columns: [1, 3], names: ['取引日', '相手先'] }]);
  // 原来就是同名的两列不用核对
  assert.deepEqual(encoding.buildHeaderRenames(['摘要', '摘要'].map(garble), ['摘要', '摘要']).duplicates, []);
});

test('新旧列名的对照：改正后是空白的列名不改（引用留作失效引用，由用户改选）', () => {
  const headers = ['取引日', '　', '残高'];
  assert.deepEqual(encoding.buildHeaderRenames(headers.map(garble), headers).renames.map(({ to }) => to), ['取引日', '残高']);
});

test('新旧列名的对照：列数不同、英文数字的列名变了、仍有读不出的字、没有变化时一律不改', () => {
  const garbled = [garble('取引日'), 'Ref'];
  [['取引日'], ['取引日', 'Ref2'], [garble('取引日'), 'Ref'], [], null].forEach((headers) => {
    assert.equal(encoding.buildHeaderRenames(garbled, headers), null, JSON.stringify(headers));
  });
  assert.equal(encoding.buildHeaderRenames(['Date', 'Ref'], ['Date', 'Ref']), null);
  assert.equal(encoding.buildHeaderRenames([], ['取引日']), null);
  // 保存时去掉了末尾的空白列名：补齐后按位置对照
  assert.deepEqual(encoding.buildHeaderRenames([garble('取引日'), ''], ['取引日']).renames.map(({ to }) => to), ['取引日']);
});

test('报错写明模板名与下一步', () => {
  const stale = encoding.createHeadersEncodingStaleError(template([garble('取引日')]));
  assert.deepEqual([stale.code, stale.message], ['TEMPLATE_HEADERS_ENCODING_STALE',
    '模板「SCB-JP」的列名还是乱码，不能导入账单。请到模板管理点【更新】，选一份该银行的原始 csv 账单改正列名']);
  const hint = encoding.createEncodingHintError(template(['取引日']), 'bill.csv');
  assert.equal(hint.code, 'SOURCE_TEXT_ENCODING_HINT');
  assert.match(hint.message, /文件「bill\.csv」按 CP932 编码读取时，与模板「SCB-JP」的表头一致。请在映射关系管理.*勾选「原始账单为CP932 编码」/);
});
