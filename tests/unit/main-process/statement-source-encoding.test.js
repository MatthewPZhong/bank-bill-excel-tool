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

test('没有勾选时按 UTF-8；已勾选、列名又可能是乱码时才需要改正', () => {
  assert.deepEqual([template(['A']), template(['A'], { sourceCp932Enabled: false }), null].map(encoding.sourceTextEncodingOf), ['cp932', 'utf-8', 'utf-8']);
  // 「ﾒｲ」按 UTF-8 恰好是一个正常的字，没有读不出的字
  assert.deepEqual([[garble('取引日')], ['Date', garble('ﾒｲ')], ['取引日', 'ﾒｲ'], ['Date'], [], undefined].map((headers) => encoding.needsHeaderEncodingFix(template(headers))),
    [true, true, false, false, false, false]);
  assert.deepEqual([garble('ﾒｲ'), encoding.hasGarbledHeaders([garble('ﾒｲ')])], ['Ҳ', false], '不能断定是乱码，只用来决定要不要核对');
  assert.equal(encoding.needsHeaderEncodingFix(template([garble('取引日')], { sourceCp932Enabled: false })), false);
});

test('导入模板的成功提示：csv 的列名是乱码、或成段的半角片假名读成了别的字时，写明去哪里勾选；欧洲文字的列名、xlsx 不提示', () => {
  const hint = (headers, fileName = 'bill.csv') => encoding.describeGarbledHeadersHint(headers, `/账单/${fileName}`);
  assert.match(hint([garble('取引日')]), /^。列名里有读不出的文字，日文账单请先在映射关系管理.*勾选「原始账单为CP932 编码」并保存/);
  // 「ﾒｲ」「ﾃｷﾖｳ」按 UTF-8 恰好是正常的字，没有读不出的字
  [['Date', garble('ﾒｲ')], [garble('ﾃｷﾖｳ')], [garble('ﾃｷﾖｳ(ﾒｲ)')]].forEach((headers) => {
    assert.equal(encoding.hasGarbledHeaders(headers), false);
    assert.match(hint(headers), /^。列名里有可能是乱码的文字，日文账单请先/, headers.join());
  });
  ['取引日', 'Date', 'Größe', 'Währung', 'Libellé', 'Débit', 'Crédit', 'N° compte', 'Número', 'Descrição', 'Dátum', 'Kwota (£)', 'Дата', 'Сумма', 'Açıklama', 'İşlem'].forEach((header) => {
    assert.equal(hint([header]), '', header);
  });
  assert.deepEqual([hint([garble('取引日')], 'bill.xlsx'), hint([garble('ﾒｲ')], 'bill.XLS'), hint([garble('ﾒｲ')], 'bill.CSV') !== ''], ['', '', true]);
});

test('「模板表头字段不固定」的设置已失效的模板：按对不上处理，不报它的设置错误', () => {
  const broken = template(['取引日', '残高', '摘要'], { variableHeaderEnabled: true, variableHeaderConfig: { enabled: true, fields: [{ header: '取引日', slot: 1 }, { header: '残高', slot: 2 }] } });
  assert.equal(encoding.hasTemplateHeaders([['取引日', '残高', '摘要']], broken), false);
  assert.equal(encoding.hasTemplateHeaders([['取引日', '残高', '摘要']], template(['取引日', '残高', '摘要'])), true);
  assert.throws(() => encoding.hasTemplateHeaders([['取引日']], template(['取引日'], { get headers() { throw new RangeError('内存不足'); } })), RangeError);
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

test('对出正确的列名：列名本来就正常的，变动列在这份账单里换了文字也不算乱码，不改写模板', () => {
  // 只有「Amount(±)」可能是乱码；银行改用 UTF-8（带 BOM）以后，这份账单的变动列是 12 月
  const item = template(['Date', '2026年11月', 'Amount(±)', 'Ref'], {
    variableHeaderEnabled: true, variableHeaderConfig: { enabled: true, fields: [{ header: '2026年11月', slot: 1 }] }
  });
  assert.equal(encoding.needsHeaderEncodingFix(item), true);
  const rows = [['Date', '2026年12月', 'Amount(±)', 'Ref'], ['20261201', '1', '2', 'X']];
  const headers = encoding.resolveDecodedHeaders(item, { garbledRows: rows, decodedRows: rows });
  assert.deepEqual(headers, item.headers);
  assert.equal(encoding.buildHeaderRenames(item.headers, headers), null, '没有要改的列名');
  // 可能读错的那一列自己就是变动列、这份账单里是别的文字：两种编码读出来相同，说明没有乱码，不拿样例的列名去换
  const moving = template(['Date', 'Amount(±)', 'Ref'], { variableHeaderEnabled: true, variableHeaderConfig: { enabled: true, fields: [{ header: 'Amount(±)', slot: 1 }] } });
  const other = [['Date', 'Amount(JPY)', 'Ref'], ['20261201', '1', 'X']];
  assert.deepEqual(encoding.resolveDecodedHeaders(moving, { garbledRows: other, decodedRows: other }), moving.headers);
  assert.deepEqual(encoding.resolveDecodedHeaders(moving, { garbledRows: [['Date', garble('ﾅｼ'), 'Ref'], other[1]], decodedRows: [['Date', 'ﾅｼ', 'Ref'], other[1]] }), ['Date', 'ﾅｼ', 'Ref']);
  // 同一份模板、CP932 的账单：「ﾂｱ」确实是乱码的那一列照样改正
  assert.deepEqual(encoding.resolveDecodedHeaders(item, { garbledRows: rows, decodedRows: [['Date', '2026年12月', 'Amount(ﾂｱ)', 'Ref'], rows[1]] }),
    ['Date', '2026年11月', 'Amount(ﾂｱ)', 'Ref']);
});

test('新旧列名的对照：只含变了的列；乱码不含替换字符、只是文字不同的也要改', () => {
  // 半角 ﾂｱ 按 UTF-8 恰好读成 ±，没有替换字符
  assert.equal(garble('ﾂｱ'), '±');
  assert.deepEqual(encoding.buildHeaderRenames([garble('取引日'), 'Ref', '±'], ['取引日', 'Ref', 'ﾂｱ']), {
    renames: [{ from: garble('取引日'), to: '取引日', column: 1 }, { from: '±', to: 'ﾂｱ', column: 3 }],
    references: [{ from: garble('取引日'), to: '取引日' }, { from: '±', to: 'ﾂｱ' }], duplicates: [], merged: []
  });
});

// ⚠️ 资金口径：按列名只能取到最左一列，取右边那一列的映射悄悄换成左边那一列，金额就取错了
test('新旧列名的对照：几列改正后同名时，取其余各列的引用改写成「列名（第 N 列）」留给用户改选，不悄悄换成左边那一列', () => {
  // 末尾的全角空格在比较列名时不算，乱码里却看得出
  const headers = ['取引日', '金額', '金額　', '残高'];
  const garbled = headers.map(garble);
  assert.equal(new Set(garbled).size, 4);
  const { renames, references, duplicates, merged } = encoding.buildHeaderRenames(garbled, headers);
  assert.deepEqual(renames.map(({ from, to, column }) => [garbled.indexOf(from), to, column]), [[0, '取引日', 1], [1, '金額', 2], [2, '金額', 3], [3, '残高', 4]]);
  assert.deepEqual(references.map(({ from, to }) => [garbled.indexOf(from), to]), [[0, '取引日'], [1, '金額'], [2, '金額（第 3 列）'], [3, '残高']]);
  assert.deepEqual([duplicates, merged], [[], [{ to: '金額', columns: [2, 3] }]]);
  // 左边是没有乱码的同名列：右边那一列的引用同样留给用户改选
  assert.deepEqual(encoding.buildHeaderRenames(['Ref', garble('取引日'), garble('Ref　')], ['Ref', '取引日', 'Ref']), {
    renames: [{ from: garble('取引日'), to: '取引日', column: 2 }, { from: garble('Ref　'), to: 'Ref', column: 3 }],
    references: [{ from: garble('取引日'), to: '取引日' }, { from: garble('Ref　'), to: 'Ref（第 3 列）' }], duplicates: [], merged: [{ to: 'Ref', columns: [1, 3] }]
  });
  // 右边那一列本来就没有乱码（列名没有变），改正后被左边那一列占了同名：它的引用也不能留着原名
  assert.deepEqual(encoding.buildHeaderRenames([garble('取引日'), garble('Amount　'), 'Amount'], ['取引日', 'Amount', 'Amount']).references,
    [{ from: garble('取引日'), to: '取引日' }, { from: garble('Amount　'), to: 'Amount' }, { from: 'Amount', to: 'Amount（第 3 列）' }]);
  // 原来就是同名的两列，取最左一列与以前一致，不用改选
  const same = encoding.buildHeaderRenames(['摘要', '摘要', 'Ref', 'Ref'].map(garble), ['摘要', '摘要', 'Ref', 'Ref']);
  assert.deepEqual([same.merged, same.references], [[], [{ from: garble('摘要'), to: '摘要' }]]);
});

function createValueFinder(t, headers, rows, { bytes = null } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rule-value-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'bill.csv');
  fs.writeFileSync(filePath, bytes || encodeCp932Csv([headers, ...rows]));
  // 与 main.js readStatementTextRows 相同
  const [garbledRows, decodedRows] = ['utf-8', 'cp932'].map((textEncoding) => (
    readRows(filePath, { blankrows: true, exactSourceText: true, textEncoding, lossyText: true })
  ));
  return (field, column, op, item = template(headers)) => encoding.findMisreadRuleValue({ field, column, op }, item, { garbledRows, decodedRows });
}

test('条件值是不是乱码：对着账单里它比较的那一列看，写明正确的文字与第几行', (t) => {
  const find = createValueFinder(t, ['取引日', '摘要'], [[], ['20261201', '±0'], ['20261201', '残高ﾅｼ'], ['20261201', '予ﾎｶ'], ['20261201', 'ﾃ予約']]);
  assert.deepEqual(find(garble('ﾅｼ'), '摘要', '不包含'), { rowNumber: 4, text: 'ﾅｼ' });
  assert.deepEqual(find(garble('ﾎｶ'), '摘要', '包含'), { rowNumber: 5, text: 'ﾎｶ' });
  // 本来就是正常的字、账单里也有；乱码在账单里没有出现：都不算
  assert.deepEqual([find('±', '摘要', '包含'), find(garble('ﾒｲ'), '摘要', '包含'), find('é', '摘要', '包含')], [null, null, null]);
  // 条件值只截到半个字：给出那一格的全部文字
  assert.deepEqual(find('×', '摘要', '开头为'), { rowNumber: 6, text: 'ﾃ予約' });
  // 改正了一部分的条件值
  assert.deepEqual(find(`残高${garble('ﾅｼ')}`, '摘要', '等于'), { rowNumber: 4, text: '残高ﾅｼ' });
  // 表头不是这份账单的、没有这一列：不核对，随后的读取会报出原因
  assert.deepEqual([find(garble('ﾅｼ'), '摘要', '包含', template(['別の列'])), find(garble('ﾅｼ'), '備考', '包含')], [null, null]);
});

test('条件值是不是乱码：按各自的比较方式看，其他列、其他写法的文字不算', (t) => {
  // 種別只有 ±；備考里的半角片假名「ﾂｱｰ」按 UTF-8 也读成 ±
  const headers = ['取引日', '種別', '備考', '種別'];
  const rows = [['20261201', '入金', 'ﾂｱｰ代金', 'ﾅｼ'], ['20261201', 'ﾅｼｮｳｶｲ', '', 'ﾅｼ'], ['20261201', '±', '', '']];
  const legit = createValueFinder(t, headers, rows.slice(0, 2));
  ['等于', '不等于', '包含', '不包含', '开头为', ''].forEach((op) => {
    assert.equal(legit('±', '種別', op), null, `${op}：種別这一列没有 ﾂｱ，条件值是正常文字`);
  });
  assert.deepEqual(legit('±', '備考', '不包含'), { rowNumber: 2, text: 'ﾂｱ' });
  // 「等于」要整格相同，「包含」「开头为」看其中一段；同名列取最左一列
  assert.deepEqual(['等于', '不等于', ''].map((op) => legit(garble('ﾅｼ'), '種別', op)), [null, null, null]);
  assert.deepEqual(['包含', '不包含', '开头为'].map((op) => legit(garble('ﾅｼ'), '種別', op)), Array(3).fill({ rowNumber: 3, text: 'ﾅｼ' }));
  assert.deepEqual(createValueFinder(t, headers, [...rows, ['20261201', 'ﾅｼ', '', '']])(garble('ﾅｼ'), '種別', '不等于'), { rowNumber: 5, text: 'ﾅｼ' });
  // csv 的 ="…"：与生成时一样取其中的文字
  const quoted = createValueFinder(t, ['取引日', '種別'], [], { bytes: encodeCp932('取引日,種別\r\n20261201,="ﾅｼ"\r\n') });
  assert.deepEqual(quoted(garble('ﾅｼ'), '種別', '等于'), { rowNumber: 2, text: 'ﾅｼ' });
});

// ⚠️ 资金口径：正则里混有正常的日文时整条看不出是乱码，规则却已经失效，收入与支出会分错
test('条件值是不是乱码：正则逐个核对其中二字节的字，混有正常日文的也查得出；正常的正则不拦', (t) => {
  const find = createValueFinder(t, ['取引日', '種別'], [['20261201', 'ﾃｽｳﾘｮｳ'], ['20261201', '入金'], ['20261201', '±0 ﾅｼ']]);
  assert.deepEqual(find(`/出金|^${garble('ﾃｽ')}/`, '種別', ''), { rowNumber: 2, text: 'ﾃｽ' });
  assert.deepEqual(find(`/^(?!出金|${garble('ﾅｼ')})/i`, '種別', ''), { rowNumber: 4, text: 'ﾅｼ' });
  assert.deepEqual(find(`/±|${garble('ﾅｼ')}/`, '種別', ''), { rowNumber: 4, text: 'ﾅｼ' }, '前一个字是正常的，后一个是乱码');
  assert.deepEqual([find('/^±|é$/', '種別', ''), find('/出金|±/', '種別', '')], [null, null]);
  // 过滤规则没有正则：整条按文字比较
  assert.equal(find(`/${garble('ﾅｼ')}/`, '種別', '包含'), null);
});

test('条件值是不是乱码：两种读法相同的账单（xlsx、改用 UTF-8 的 csv），看有没有它按 CP932 应有的文字', () => {
  const find = (field, op, cell) => {
    const rows = [['摘要'], [1], [cell]];
    return encoding.findMisreadRuleValue({ field, column: '摘要', op }, template(['摘要']), { garbledRows: rows, decodedRows: rows });
  };
  assert.deepEqual(find(garble('ﾅｼ'), '包含', '残高ﾅｼ'), { rowNumber: 3, text: 'ﾅｼ' });
  assert.deepEqual(find(`/出金|${garble('ﾅｼ')}/`, '', '残高ﾅｼ'), { rowNumber: 3, text: 'ﾅｼ' });
  assert.deepEqual([find('±', '包含', '±0'), find('±', '不等于', 'ﾂｱｰ代金'), find('é', '包含', 'Café')], [null, null, null]);
});

test('等待余额处理与导入提示共用的一句话：有几份文件读不出', () => {
  const warnings = [{ type: 'source-text-undecodable' }, { type: 'cross-sheet-backfill-skipped' }, null, { type: 'source-text-undecodable' }];
  assert.equal(encoding.describeUndecodableTextFiles(warnings), '2份文件有读不出的文字（日文账单请勾选「原始账单为CP932 编码」后重新导入）');
  assert.deepEqual([encoding.describeUndecodableTextFiles([]), encoding.describeUndecodableTextFiles(undefined)], ['', '']);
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
  assert.match(encoding.createHeadersEncodingStaleError(template(['Größe'])).message, /改正列名；列名本来就没有乱码的，请取消勾选「原始账单为CP932 编码」$/,
    '没有读不出的字：也可能是勾选错了');
  const hint = encoding.createEncodingHintError(template(['取引日']), 'bill.csv');
  assert.equal(hint.code, 'SOURCE_TEXT_ENCODING_HINT');
  assert.match(hint.message, /文件「bill\.csv」按 CP932 编码读取时，与模板「SCB-JP」的表头一致。请在映射关系管理.*勾选「原始账单为CP932 编码」/);
});
