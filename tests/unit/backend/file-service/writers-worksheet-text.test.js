// v3.2.22 B113：XLSX 写出边界的文本处理。
//   - 字面 _xHHHH_（不分大小写，含与回车等控制字符相连的写法）写出、读回原样保留：写出前把下划线转义为 _x005F_；
//   - 调用方的行数据不被改写；数值、日期单元格不受影响；
//   - 含 U+FFFE、U+FFFF 或未配对代理项的文本整份拒绝写出，列出行号与列名，不留下文件。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');

const { prepareWorkbookTextForWrite } = require('../../../../src/backend/file-service/writers');
const { writeBalanceWorkbook, writeWorkbookRows } = require('../../../../src/backend/file-service');

const ESCAPE_LIKE = [
  'FEE_x0041_',
  'a_X00e9_b',
  'REF_x0041\r\nB',
  'REF_x0041\u0001',
  '_x0041__x0042_',
  '_x005F_',
  'FEE_x004_',
  'FEE_x00G1_',
  'plain'
];

function createTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'writers-worksheet-text-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readRows(filePath) {
  const workbook = XLSX.readFile(filePath);
  return XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, defval: '' });
}

test('writeWorkbookRows：字面 _xHHHH_ 写出读回原样保留（含表头），行数据不被改写', (t) => {
  const dir = createTempDir(t);
  const rows = [['摘要', 'Ref_x0041_'], ...ESCAPE_LIKE.map((value) => [value, 1])];
  const snapshot = JSON.parse(JSON.stringify(rows));
  const outputFilePath = path.join(dir, 'detail.xlsx');
  writeWorkbookRows({ rows, outputFilePath });
  assert.deepEqual(rows, snapshot, '调用方的行数据不变');
  const back = readRows(outputFilePath);
  assert.deepEqual(back[0], ['摘要', 'Ref_x0041_']);
  assert.deepEqual(back.slice(1).map((row) => row[0]), ESCAPE_LIKE);
});

test('writeWorkbookRows：同一单元格对象出现在多格时各格只转义一次，调用方的对象不被改写', (t) => {
  const dir = createTempDir(t);
  const shared = { t: 's', v: 'FEE_x0041_' };
  const outputFilePath = path.join(dir, 'shared.xlsx');
  writeWorkbookRows({ rows: [['Ref'], [shared], [shared]], outputFilePath });
  assert.deepEqual(readRows(outputFilePath).slice(1), [['FEE_x0041_'], ['FEE_x0041_']]);
  assert.deepEqual(shared, { t: 's', v: 'FEE_x0041_' });
});

test('writeBalanceWorkbook：模板表头与记录中的字面 _xHHHH_ 写出读回原样保留', (t) => {
  const dir = createTempDir(t);
  const templateFilePath = path.join(dir, 'template.xlsx');
  const template = XLSX.utils.book_new();
  // 模板文件里按 OOXML 转义存表头 Note_x0041_（读取即为原文）
  XLSX.utils.book_append_sheet(template, XLSX.utils.aoa_to_sheet([['MerchantId', 'Note_x005F_x0041_']]), 'Sheet1');
  XLSX.writeFile(template, templateFilePath);
  const outputFilePath = path.join(dir, 'balance.xlsx');
  writeBalanceWorkbook({
    templateFilePath,
    records: [['ACC_x0041_', 'REF_x0041\r\nB']],
    templateFields: ['MerchantId', 'Note_x0041_'],
    outputFilePath
  });
  assert.deepEqual(readRows(outputFilePath), [['MerchantId', 'Note_x0041_'], ['ACC_x0041_', 'REF_x0041\r\nB']]);
});

test('含 U+FFFE、U+FFFF 或未配对代理项时拒绝写出并列出行号与列名，不留下文件', (t) => {
  const dir = createTempDir(t);
  const outputFilePath = path.join(dir, 'bad.xlsx');
  const rows = [['摘要', '参考号'], ['ok', 'REF\uFFFE'], ['x\uFFFF', 'ref\ud83d'], ['emoji\ud83d\ude00', 'ok']];
  assert.throws(() => writeWorkbookRows({ rows, outputFilePath }), (error) => {
    assert.equal(error.code, 'FILE_READ');
    assert.match(error.message, /^第 2 行「参考号」列的值含无法写入 Excel 的字符.*等 3 处/);
    assert.deepEqual(error.detailLines, ['第 2 行「参考号」列', '第 3 行「摘要」列', '第 3 行「参考号」列']);
    return true;
  });
  assert.equal(fs.existsSync(outputFilePath), false);
});

test('prepareWorkbookTextForWrite：只改字符串单元格，数值、日期单元格不变', () => {
  const sheet = {
    '!ref': 'A1:C1',
    A1: { t: 's', v: 'A_x0041_' },
    B1: { t: 'n', v: 46000, z: 'yyyy-mm-dd' },
    C1: { t: 'b', v: true }
  };
  prepareWorkbookTextForWrite({ SheetNames: ['S'], Sheets: { S: sheet } });
  assert.deepEqual(sheet.A1, { t: 's', v: 'A_x005F_x0041_' });
  assert.deepEqual(sheet.B1, { t: 'n', v: 46000, z: 'yyyy-mm-dd' });
  assert.deepEqual(sheet.C1, { t: 'b', v: true });
});

test('报错的列名取表头原文（转义前）；超过 20 处时按行列顺序列前 20 处并给出总数', (t) => {
  const dir = createTempDir(t);
  const outputFilePath = path.join(dir, 'many.xlsx');
  const rows = [['Ref_x0041_', '摘要']];
  for (let index = 0; index < 25; index += 1) rows.push([`bad\uFFFF${index}`, index === 0 ? 'x\uFFFE' : 'ok']);
  assert.throws(() => writeWorkbookRows({ rows, outputFilePath }), (error) => {
    assert.match(error.message, /^第 2 行「Ref_x0041_」列的值含无法写入 Excel 的字符.*等 26 处/);
    assert.equal(error.detailLines.length, 21);
    assert.deepEqual(error.detailLines.slice(0, 3), ['第 2 行「Ref_x0041_」列', '第 2 行「摘要」列', '第 3 行「Ref_x0041_」列']);
    assert.equal(error.detailLines[19], '第 20 行「Ref_x0041_」列');
    assert.equal(error.detailLines[20], '另有 6 处，共 26 处');
    return true;
  });
  assert.equal(fs.existsSync(outputFilePath), false);
});

test('多张工作表时位置带表名', () => {
  const workbook = { SheetNames: ['Sheet1', '附表'], Sheets: {
    Sheet1: { '!ref': 'A1:B1', A1: { t: 's', v: 'MerchantId' }, B1: { t: 's', v: 'Balance' } },
    附表: { '!ref': 'A1:A2', A1: { t: 's', v: '说明' }, A2: { t: 's', v: '附注\uFFFF' } }
  } };
  assert.throws(() => prepareWorkbookTextForWrite(workbook), (error) => {
    assert.deepEqual(error.detailLines, ['工作表「附表」第 2 行「说明」列']);
    return true;
  });
});

// 余额账单模板随程序发布（assets），原有文字随余额账单写出，生成时不在运行时读取核对（spec D3）：这里确认它能原样写出、读回。
//   读取库只能正确还原 U+0080 以下的 _xHHHH_ 转义（_x00E9_ 读成「�」），且不区分 x 的大小写，模板 XML 里不能有更高的转义
const lossyEscapesIn = (xml) => [...String(xml).matchAll(/_[xX]([0-9A-Fa-f]{4})_/g)]
  .filter((match) => parseInt(match[1], 16) >= 0x80)
  .map((match) => match[0]);

test('模板转义检查覆盖读取库会改写的两种大小写写法', () => {
  const sheetXml = (value) => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
    + `<row r="1"><c r="A1" t="inlineStr"><is><t>${value}</t></is></c></row></sheetData></worksheet>`;
  for (const escape of ['_x00E9_', '_X00E9_']) {
    assert.deepEqual(lossyEscapesIn(sheetXml(escape)), [escape], `${escape} 被检查发现`);
  }
  assert.deepEqual(lossyEscapesIn(sheetXml('_x0041_ _X0042_')), [], 'U+0080 以下的转义读取库能正确还原，不算');
});

test('随程序发布的余额账单模板：文字可原样写出读回，没有读取时会被改写的转义', (t) => {
  const templatePath = path.join(__dirname, '../../../../assets/余额账单模版.xlsx');
  const container = XLSX.CFB.read(fs.readFileSync(templatePath), { type: 'buffer' });
  container.FullPaths.forEach((fullPath, index) => {
    if (!/xl\/(sharedStrings\.xml|worksheets\/[^/]+\.xml)$/i.test(fullPath)) return;
    const xml = Buffer.from(container.FileIndex[index].content || []).toString('utf8');
    assert.deepEqual(lossyEscapesIn(xml), [], fullPath);
  });
  const dir = createTempDir(t);
  const template = XLSX.readFile(templatePath);
  const fields = readRows(templatePath)[0];
  const outputFilePath = path.join(dir, 'balance.xlsx');
  writeBalanceWorkbook({ templateFilePath: templatePath, records: [fields.map(() => 'v')], templateFields: fields, outputFilePath });
  const written = XLSX.readFile(outputFilePath);
  assert.deepEqual(written.SheetNames, template.SheetNames);
  template.SheetNames.forEach((name) => {
    const rows = XLSX.utils.sheet_to_json(written.Sheets[name], { header: 1, defval: '' });
    assert.deepEqual(rows[0], XLSX.utils.sheet_to_json(template.Sheets[name], { header: 1, defval: '' })[0], name);
  });
});

test('余额账单预检 assertBalanceRecordsWritable：不构造工作表，报错与写出边界一致；记录不是数组时预检与写出都拒绝', (t) => {
  const { assertBalanceRecordsWritable } = require('../../../../src/backend/file-service');
  const dir = createTempDir(t);
  const templateFilePath = path.join(dir, 'template.xlsx');
  const templateFields = ['银行账号', '币种', '备注'];
  const template = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(template, XLSX.utils.aoa_to_sheet([templateFields]), 'Sheet1');
  XLSX.writeFile(template, templateFilePath);
  const outputFilePath = path.join(dir, 'balance.xlsx');
  const captured = (fn) => {
    try {
      fn();
    } catch (error) {
      return { code: error.code, message: error.message, detailLines: error.detailLines, positionsOnly: error.positionsOnly };
    }
    return null;
  };
  const cases = [
    // 超出表头列数的值不写出、不报
    [['ok', 'USD', 'n', 'extra￿'], ['a￿', 'USD'], 'short-row', ['b', 'U￾', 'c\ud83d']],
    Array.from({ length: 30 }, (_value, index) => [`acc${index}￿`, 'USD', index % 2 ? 'x￾' : 'ok'])
  ];
  for (const records of cases) {
    const preflight = captured(() => assertBalanceRecordsWritable({ records, templateFields }));
    const written = captured(() => writeBalanceWorkbook({ templateFilePath, records, templateFields, outputFilePath }));
    assert.ok(preflight && preflight.positionsOnly, '预检拒绝并只带位置');
    assert.deepEqual(preflight, written, '预检与写出边界的报错一致');
    assert.equal(fs.existsSync(outputFilePath), false);
  }
  assert.equal(captured(() => assertBalanceRecordsWritable({ records: [['ok', 'USD', 'n']], templateFields })), null);
  assert.equal(captured(() => assertBalanceRecordsWritable({ records: [], templateFields })), null, '显式空数组可写出');
  for (const records of [null, undefined, { length: 0 }, new Uint8Array([1])]) {
    assert.throws(() => assertBalanceRecordsWritable({ records, templateFields }), TypeError);
    assert.throws(() => writeBalanceWorkbook({ templateFilePath, records, templateFields, outputFilePath }), TypeError);
    assert.equal(fs.existsSync(outputFilePath), false, '无效记录不当作空账单写出');
  }
});

// v3.2.22 B113（Codex 第六轮）：本应用写出的明细按流式读取还原转义后读回原文，与非流式读取一致；链接表流式导入时落库列
//   含转义整批拒绝（第十九轮，2026-11-24 用户决定：同一段原文在不同写出端表示不同的值）
test('writeWorkbookRows 写出后：流式读取还原字面 _xHHHH_ 与回车，与非流式读取一致；链接表流式导入落库列含转义时拒绝；默认不还原', async (t) => {
  const { streamLinkedRowsToInsert } = require('../../../../src/main-process/linked-table-stream-source');
  const { readXlsxStreamed } = require('../../../../src/backend/xlsx/legacy/streaming-xlsx-reader');
  const { readMeaningfulRowsHead, UNVERIFIABLE_CELL_TEXT } = require('../../../../src/backend/file-service/readers');
  const dir = createTempDir(t);
  const outputFilePath = path.join(dir, 'linked.xlsx');
  const rows = [['BizId', '备注'], ['TX_x0041_', 'REF_x0041\r\nB'], ['_x005F_', 'plain']];
  writeWorkbookRows({ rows, outputFilePath });
  const head = await readMeaningfulRowsHead(outputFilePath, 10, { decodeTextEscapes: true });
  assert.deepEqual(head.unmarkedRows.slice(1), rows.slice(1), '流式读取还原为原文');
  assert.deepEqual(head.rows[1], [UNVERIFIABLE_CELL_TEXT, UNVERIFIABLE_CELL_TEXT], '还原了转义的格在表头匹配中读成标记');
  assert.deepEqual(readRows(outputFilePath).slice(1), rows.slice(1), '非流式读取同样读回原文');
  await assert.rejects(streamLinkedRowsToInsert(outputFilePath, { expectedHeaders: ['BizId', '备注'] }, () => {}),
    /源文件第 2 行「BizId」列含 Excel 文本转义（_xHHHH_），不同软件对同一段原文的读法不同/, '链接表流式导入：落库列含转义拒绝');
  const raw = [];
  await readXlsxStreamed(outputFilePath, (cells) => raw.push(cells), { colCount: 2 });
  assert.equal(raw[1][0], 'TX_x005F_x0041_', '默认不还原（既有调用方行为不变）');
});

// v3.2.22 B113（Codex 第十一轮）：本应用写出的空字符（_x0000_）经链接表导入还原后拒绝入库：SQLite 读回时在空字符处截断，
//   两个不同的 BizId 会读成同一个键；只报行号与列名
test('链接表：本应用写出的含空字符的值经流式导入拒绝入库，给出行号与列名', async (t) => {
  const { assertLinkedCellStorable, streamLinkedRowsToInsert } = require('../../../../src/main-process/linked-table-stream-source');
  const dir = createTempDir(t);
  const outputFilePath = path.join(dir, 'nul.xlsx');
  writeWorkbookRows({ rows: [['BizId', '备注'], ['TX1', 'ok'], ['TX\u0000A', 'n']], outputFilePath });
  const inserted = [];
  await assert.rejects(streamLinkedRowsToInsert(outputFilePath, { expectedHeaders: ['BizId', '备注'] }, (row) => inserted.push(row)),
    (error) => error.code === 'FILE_READ' && error.message.startsWith('源文件第 3 行「BizId」列的文本含空字符（U+0000）')
      && !error.message.includes('TX')
      // 不建议直接删除该字符（Codex 第十六轮 P1）
      && error.message.endsWith('请到源系统核对该行的原始值并重新导出，不要直接删除该字符后导入'));
  assert.deepEqual(inserted.map((row) => row.BizId), ['TX1'], '只喂入了之前的行（真实仓储事务的整批回滚见集成 v3.0.0-linked-streaming-import Step7）');
  assert.doesNotThrow(() => assertLinkedCellStorable('TX\u0001B', 7, 'BizId'));

  // 只核对实际落库的列（Codex 第十三轮）：投影裁掉的列含空字符照常入库；改名落库的列报源列名
  const projectedPath = path.join(dir, 'nul-projected.xlsx');
  writeWorkbookRows({ rows: [['交易号', '备注'], ['TX1', 'a\u0000b'], ['TX\u0000B', 'ok']], outputFilePath: projectedPath });
  const stored = [];
  await assert.rejects(streamLinkedRowsToInsert(projectedPath, { expectedHeaders: ['交易号', '备注'] }, (row) => stored.push(row),
    (row) => ({ BizId: row['交易号'] })),
  (error) => error.code === 'FILE_READ' && error.message.startsWith('源文件第 3 行「交易号」列的文本含空字符（U+0000）'));
  assert.deepEqual(stored, [{ BizId: 'TX1' }], '不落库的「备注」列含空字符不拦截');
});

// v3.2.22 B113（Codex 第十二轮）：非流式读取（main.js 闭包内的真实函数）只在链接表入库时拒绝空字符；退款订单只在内存中使用，
//   保留原有读取契约
test('链接表非流式读取：入库调用拒绝含空字符的值并报物理行号，退款订单读取不拦截', (t) => {
  const acorn = require('acorn');
  const { createStoredCellAssert } = require('../../../../src/main-process/linked-table-stream-source');
  const { FileValidationError } = require('../../../../src/backend/file-service/common');
  const mainSource = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'src', 'main.js'), 'utf8');
  const functions = new Map();
  const calls = [];
  const walk = (node, owner) => {
    if (!node || typeof node !== 'object') return;
    let current = owner;
    if (node.type === 'FunctionDeclaration' && node.id) {
      functions.set(node.id.name, node);
      current = node.id.name;
    }
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier'
      && ['readLinkedRowsAsObjectsWithMeta', 'readLinkedRowsAsObjects'].includes(node.callee.name)) {
      calls.push({ owner: current, callee: node.callee.name, source: mainSource.slice(node.start, node.end) });
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach((item) => walk(item, current));
      else if (value && typeof value === 'object' && value.type) walk(value, current);
    }
  };
  walk(acorn.parse(mainSource, { ecmaVersion: 'latest', sourceType: 'script' }), null);
  const names = ['readLinkedRowsAsObjectsWithMeta', 'readLinkedRowsAsObjects'];
  const fns = Function('linkedTableReaders', 'normalizeLinkedCell', 'LinkedFileValidationError', 'createStoredCellAssert',
    `${names.map((name) => mainSource.slice(functions.get(name).start, functions.get(name).end)).join('\n')}\nreturn { ${names.join(', ')} };`)(
    require('../../../../src/backend/file-service/readers'), require('../../../../src/backend/file-service/common').normalizeCell,
    FileValidationError, createStoredCellAssert);

  const dir = createTempDir(t);
  const filePath = path.join(dir, 'linked-multi.xlsx');
  writeWorkbookRows({ rows: [['说明'], [], ['BizId', '备注'], ['TX1', 'ok'], ['TX2', 'a\u0000b']], outputFilePath: filePath });
  const signature = { expectedHeaders: ['BizId', '备注'] };
  assert.throws(() => fns.readLinkedRowsAsObjectsWithMeta(filePath, signature, null, { storedProjection: (row) => row }),
    (error) => error.code === 'FILE_READ' && error.message.startsWith('源文件第 5 行「备注」列的文本含空字符'));
  // 投影裁掉「备注」列（如入金表白名单）：不落库的列含空字符不拦截（Codex 第十三轮）
  assert.deepEqual(fns.readLinkedRowsAsObjectsWithMeta(filePath, signature, null, { storedProjection: (row) => ({ BizId: row.BizId }) })
    .objects.map((row) => row.BizId), ['TX1', 'TX2']);
  assert.deepEqual(fns.readLinkedRowsAsObjects(filePath, signature).map((row) => row['备注']), ['ok', 'a\u0000b'], '退款订单读取不拦截');
  // 链接表入库（importLinkedFileToRepo）的非流式读取传入落库投影；退款订单读取不传
  assert.deepEqual(calls.filter((call) => call.owner !== 'readLinkedRowsAsObjects').map((call) => [call.owner, call.callee,
    /storedProjection: transform/.test(call.source)]), [
    ['importLinkedFileToRepo', 'readLinkedRowsAsObjectsWithMeta', true],
    [calls.find((call) => call.callee === 'readLinkedRowsAsObjects').owner, 'readLinkedRowsAsObjects', false]
  ]);
});

// v3.2.22 B113（Codex 第七轮）：链接表的表头识别与流式导入按同一口径还原（写出端转义后的表头仍能识别）；还原后无法确认原值的格
//   （转义跨富文本片段拼成、表示非 ASCII 字符、还原为未配对的代理项）拒绝导入，不让不同的原值落成同一个键或与非流式读取不同
test('链接表：表头识别与流式导入同样还原转义；无法确认原值的转义拒绝导入并给出行号与列名', async (t) => {
  const JSZip = require('jszip');
  const { streamLinkedRowsToInsert } = require('../../../../src/main-process/linked-table-stream-source');
  const { detectTableType } = require('../../../../src/main-process/table-type-detector');
  const { readXlsxStreamed } = require('../../../../src/backend/xlsx/legacy/streaming-xlsx-reader');
  const dir = createTempDir(t);
  const headerFile = path.join(dir, 'header.xlsx');
  writeWorkbookRows({ rows: [['BizId', 'Note_x0041'], ['TX1', 'n']], outputFilePath: headerFile });
  const signature = { tableKey: 'bank-statement', structureExact: true, expectedHeaders: ['BizId', 'Note_x0041'] };
  // 表头格还原了任何转义（含本应用写出的 _x005F_ 保护形式）都不认作表头：ExcelJS 写出的字面「Note_x005F_x0041」同样读成
  //   「Note_x0041」（Codex 第二十轮 P2；与落库列一律拒绝转义同口径）。流式导入整批拒绝，不跳过该行去找后面的表头
  const detected = await detectTableType(headerFile, [signature]);
  assert.notEqual(detected.status, 'matched', '表头格含转义不识别');
  await assert.rejects(streamLinkedRowsToInsert(headerFile, signature, () => {}), /源文件第 1 行去掉首尾空白后与表头相同，但含无法确认原值的文本/);

  const build = async (name, rowXml, sharedStrings) => {
    const filePath = path.join(dir, `${name}.xlsx`);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['BizId', '备注']]), 'S');
    XLSX.writeFile(workbook, filePath, { bookSST: true });
    const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
    zip.file('xl/worksheets/sheet1.xml', (await zip.file('xl/worksheets/sheet1.xml').async('string'))
      .replace(/<dimension ref="[^"]*"\/>/, '<dimension ref="A1:B5"/>')
      .replace(/<sheetData>[\s\S]*<\/sheetData>|<sheetData\/>/, `<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>${rowXml}</sheetData>`));
    zip.file('xl/sharedStrings.xml', '<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + `<si><t>BizId</t></si><si><t>备注</t></si>${sharedStrings}</sst>`);
    fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
    return filePath;
  };
  const linked = { expectedHeaders: ['BizId', '备注'] };
  const rejected = [
    ['共享字符串富文本拼成转义', '<row r="5"><c r="A5" t="s"><v>2</v></c></row>', '<si><r><t>ID_x00</t></r><r><t>41_</t></r></si>'],
    ['内联富文本拼成转义', '<row r="5"><c r="A5" t="inlineStr"><is><r><t>ID_x00</t></r><r><t>41_</t></r></is></c></row>', ''],
    ['公式字符串的非 ASCII 转义', '<row r="5"><c r="A5" t="str"><v>ID_x00E9_</v></c></row>', ''],
    ['未配对的代理项', '<row r="5"><c r="A5" t="str"><v>ID_xD800_</v></c></row>', ''],
    ['字符引用的未配对代理项', '<row r="5"><c r="A5" t="str"><v>ID&#xD800;</v></c></row>', ''],
    // XlsxWriter、openpyxl 按字面保存的大写 X（Codex 第十四轮 P1）
    ['共享字符串里大写 X 的转义', '<row r="5"><c r="A5" t="s"><v>2</v></c></row>', '<si><t>ID_X0041_</t></si>'],
    ['内联字符串里大写 X 的转义', '<row r="5"><c r="A5" t="inlineStr"><is><t>ID_X0041_</t></is></c></row>', ''],
    // ExcelJS 等不转义的写出端原样写出的可打印字符转义、不起保护作用的 _x005F_（Codex 第十五轮 P1）
    ['表示可打印字符的转义', '<row r="5"><c r="A5" t="s"><v>2</v></c></row>', '<si><t>ID_x004a_</t></si>'],
    ['公式字符串里表示可打印字符的转义', '<row r="5"><c r="A5" t="str"><v>ID_x0041_</v></c></row>', ''],
    ['不起保护作用的 _x005F_', '<row r="5"><c r="A5" t="s"><v>2</v></c></row>', '<si><t>ID_x005F_</t></si>'],
    // 保护目标在下一个富文本段：Excel 按段还原、ExcelJS 读回原文（Codex 第十六轮 P1）
    ['跨富文本段的 _x005F_ 保护目标', '<row r="5"><c r="A5" t="s"><v>2</v></c></row>', '<si><r><t>ID_x005f_</t></r><r><t>x0041_</t></r></si>']
  ];
  for (const [label, rowXml, sharedStrings] of rejected) {
    const filePath = await build(label, rowXml, sharedStrings);
    const inserted = [];
    await assert.rejects(streamLinkedRowsToInsert(filePath, linked, (row) => inserted.push(row)), (error) => (
      error.code === 'FILE_READ' && /^源文件第 5 行「BizId」列的文本含无法确认原值的 Excel 文本转义（_xHHHH_）、不完整的 Unicode 字符或非常规的文本结构/.test(error.message)
        && !error.message.includes('ID_')
        // 要求回源系统核对，不引导另存或照显示值修改（Codex 第十六轮 P1）
        && error.message.endsWith('请到源系统核对该行的原始值并重新导出，不要按打开后显示的值修改或另存该文件')
    ), label);
    assert.deepEqual(inserted, [], `${label}：不入库`);
  }
  // Excel 写出的转义（字面下划线、控制字符，各在一个文本段内）流式读取照常还原，与非流式读取一致；链接表流式导入时落库列
  //   含转义整批拒绝（第十九轮，用户决定）
  const { readMeaningfulRowsHead, UNVERIFIABLE_CELL_TEXT } = require('../../../../src/backend/file-service/readers');
  const decodedRows = async (filePath) => (await readMeaningfulRowsHead(filePath, 10, { decodeTextEscapes: true })).unmarkedRows.slice(1);
  const rejectsStored = (filePath, rowNumber, column, message) => assert.rejects(streamLinkedRowsToInsert(filePath, linked, () => {}),
    (error) => error.code === 'FILE_READ' && error.message.startsWith(`源文件第 ${rowNumber} 行「${column}」列含 Excel 文本转义（_xHHHH_）`)
      && error.message.endsWith('请到源系统核对该行的原始值并重新导出，不要按打开后显示的值修改或另存该文件'), message);
  const accepted = await build('accepted', '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="str"><v>A_x000D_B</v></c></row>',
    '<si><r><t>TX_x005F_x0041_</t></r><r><t>-1</t></r></si>');
  assert.deepEqual(await decodedRows(accepted), [['TX_x0041_-1', 'A\rB']]);
  assert.deepEqual(readRows(accepted)[1], ['TX_x0041_-1', 'A\rB'], '与非流式读取一致');
  await rejectsStored(accepted, 2, 'BizId', 'Excel 写出的转义');
  // 被 _x005F_ 保护的字面「_X0041_」（本应用写出端的写法）还原，与非流式读取一致
  const protectedUpper = await build('protected-upper', '<row r="2"><c r="A2" t="s"><v>2</v></c></row>', '<si><t>TX_x005F_X0041_</t></si>');
  assert.deepEqual((await decodedRows(protectedUpper))[0][0], 'TX_X0041_');
  assert.deepEqual(readRows(protectedUpper)[1][0], 'TX_X0041_');
  const writtenUpper = path.join(dir, 'written-upper.xlsx');
  writeWorkbookRows({ rows: [['BizId', '备注'], ['TX_X0041_', 'n'], ['TXA', 'm']], outputFilePath: writtenUpper });
  assert.deepEqual((await decodedRows(writtenUpper)).map((row) => row[0]), ['TX_X0041_', 'TXA'], '本应用写出的字面大写转义读回原文，不与 TXA 合并');
  await rejectsStored(writtenUpper, 2, 'BizId', '本应用写出的保护形式');
  // 本应用写出的字面「_x004a_」「_x005F_」与控制字符读回原文（Codex 第十五轮）
  const writtenLower = path.join(dir, 'written-lower.xlsx');
  writeWorkbookRows({ rows: [['BizId', '备注'], ['TX_x004a_', 'a_x005F_'], ['TXJ', 'b\u0001c'], ['TX\u007fA', 'd']], outputFilePath: writtenLower });
  assert.deepEqual(await decodedRows(writtenLower), [['TX_x004a_', 'a_x005F_'], ['TXJ', 'b\u0001c'], ['TX\u007fA', 'd']]);
  assert.deepEqual(readRows(writtenLower).slice(1, 4), [['TX_x004a_', 'a_x005F_'], ['TXJ', 'b\u0001c'], ['TX\u007fA', 'd']], '与非流式读取一致');
  // 仓库的 encodeExcelStXstring（工具箱、VCC 写出端）把 DEL 写成 _x007F_：按控制字符还原（Codex 第十六轮 P2）
  const { encodeExcelStXstring } = require('../../../../src/backend/xlsx/excel-text');
  const delFile = await build('del-escape', '<row r="2"><c r="A2" t="s"><v>2</v></c></row>', `<si><t>${encodeExcelStXstring('TX\u007fA')}</t></si>`);
  assert.deepEqual((await decodedRows(delFile))[0][0], 'TX\u007fA');

  // 落库列含转义整批拒绝并报行号与列名、不带值（首尾还原空白，Codex 第十七轮；转义在中间、本应用写出的 _x005F_ 保护形式，
  //   第十八轮；非键列，第十九轮）：ExcelJS 写出的「TX_x000D_」与「TX」、「J_x000a_K」与含换行的「J↵K」各自同键，参考号
  //   「REF_x000D_」读成「REF」后自动回填另一笔订单。落库投影改名时按源列名报出；不落库的列照常还原
  const edgeFile = await build('edge-escape', '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>3</v></c></row>'
    + '<row r="3"><c r="A3" t="s"><v>4</v></c><c r="B3" t="s"><v>5</v></c></row>',
  '<si><t>TX_x000D_</t></si><si><t>note_x0009_</t></si><si><t xml:space="preserve"> TX_x0001_ </t></si><si><t>a_x000D_\nb</t></si>');
  await rejectsStored(edgeFile, 2, 'BizId', '首尾还原空白');
  const edgeInserted = [];
  await assert.rejects(streamLinkedRowsToInsert(edgeFile, linked, (row) => edgeInserted.push(row), (row) => ({ 交易号: row.BizId })),
    (error) => error.message.startsWith('源文件第 2 行「BizId」列含 Excel 文本转义') && !error.message.includes('TX'), '按源列名报出、不带值');
  await assert.rejects(streamLinkedRowsToInsert(edgeFile, linked, () => {}, (row) => ({ 参考号: row['备注'] })),
    (error) => error.message.startsWith('源文件第 2 行「备注」列含 Excel 文本转义'), '非键列同样拒绝');
  assert.deepEqual(edgeInserted, [], '拒绝前未写入任何行');
  const middle = await build('middle-escape', '<row r="2"><c r="A2" t="s"><v>2</v></c></row><row r="3"><c r="A3" t="s"><v>3</v></c></row>',
    '<si><t>J\nK</t></si><si><t>J_x000a_K</t></si>');
  await rejectsStored(middle, 3, 'BizId', '转义在中间');
  // 同一格既有无法确认原值的转义、又还原出空字符（ExcelJS 写出的字面「J_x0041__x0000_K」）：落库时先报空字符（Codex 第二十轮 P3），
  //   不落库时按无法确认原值报出
  const mixedNul = await build('mixed-nul', '<row r="2"><c r="A2" t="s"><v>2</v></c></row>', '<si><t>J_x0041__x0000_K</t></si>');
  await assert.rejects(streamLinkedRowsToInsert(mixedNul, linked, () => {}),
    (error) => error.message.startsWith('源文件第 2 行「BizId」列的文本含空字符（U+0000）'), '落库：先报空字符');
  await assert.rejects(streamLinkedRowsToInsert(mixedNul, linked, () => {}, (row) => ({ 备注: row['备注'] })),
    (error) => error.message.startsWith('源文件第 2 行「BizId」列的文本含无法确认原值的 Excel 文本转义'), '不落库：按无法确认原值报出');
  const unstored = [];
  const keyFree = await build('key-free', '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>3</v></c></row>',
    '<si><t>J\nK</t></si><si><t>note_x000D_</t></si>');
  await rejectsStored(keyFree, 2, '备注', '落库的备注列含转义');
  await streamLinkedRowsToInsert(keyFree, linked, (row) => unstored.push(row), (row) => ({ BizId: row.BizId }));
  assert.deepEqual(unstored, [{ BizId: 'J\nK' }], '不落库的列含转义：照常导入');
  // 读取层标出还原了转义的列与其中还原出首尾空白的列
  const flags = [];
  await readXlsxStreamed(edgeFile, (_cells, _rowIdx, info) => flags.push([info.rowNumber, info.escapedColumns, info.trimSensitiveColumns]),
    { colCount: 2, decodeTextEscapes: true });
  assert.deepEqual(flags, [[1, [], []], [2, [0, 1], [0, 1]], [3, [0, 1], []]]);

  // 表头格还原出的空白落在首尾：不认作表头（流式导入、表头识别一致），ExcelJS 写出的字面「BizId_x000d_」不是「BizId」列（第十八轮 P1）
  const edgeHeader = await build('edge-header', '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>3</v></c></row>',
    '<si><t>ROW1</t></si><si><t>n</t></si>');
  const edgeHeaderZip = await JSZip.loadAsync(fs.readFileSync(edgeHeader));
  edgeHeaderZip.file('xl/sharedStrings.xml', (await edgeHeaderZip.file('xl/sharedStrings.xml').async('string')).replace('<si><t>BizId</t></si>', '<si><t>BizId_x000d_</t></si>'));
  fs.writeFileSync(edgeHeader, await edgeHeaderZip.generateAsync({ type: 'nodebuffer' }));
  await assert.rejects(streamLinkedRowsToInsert(edgeHeader, linked, () => {}), /源文件第 1 行去掉首尾空白后与表头相同，但含无法确认原值的文本/);
  assert.deepEqual((await readMeaningfulRowsHead(edgeHeader, 5, { decodeTextEscapes: true })).rows[0], [UNVERIFIABLE_CELL_TEXT, '备注']);
});

// v3.2.22 B113（Codex 第八轮）：注音不计入正文；CDATA、多段纯文本、带前缀的元素等非规范结构拒绝；表头格无法确认时不认作表头
//   （流式导入、表头识别一致）；只有该格有内容的行同样拒绝；<row> 省略 r 时按上一行顺推行号
test('链接表：注音不计入正文，非规范文本结构拒绝导入；无法确认的表头格不认作表头；全空判断前先拒绝；省略 r 的行顺推行号', async (t) => {
  const JSZip = require('jszip');
  const { streamLinkedRowsToInsert } = require('../../../../src/main-process/linked-table-stream-source');
  const { detectTableType } = require('../../../../src/main-process/table-type-detector');
  const { readMeaningfulRowsHead, UNVERIFIABLE_CELL_TEXT } = require('../../../../src/backend/file-service/readers');
  const dir = createTempDir(t);
  const build = async (name, sheetData, sharedStrings) => {
    const filePath = path.join(dir, `${name}.xlsx`);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['BizId', '备注']]), 'S');
    XLSX.writeFile(workbook, filePath, { bookSST: true });
    const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
    zip.file('xl/worksheets/sheet1.xml', (await zip.file('xl/worksheets/sheet1.xml').async('string'))
      .replace(/<dimension ref="[^"]*"\/>/, '<dimension ref="A1:B20"/>')
      .replace(/<sheetData>[\s\S]*<\/sheetData>|<sheetData\/>/, `<sheetData>${sheetData}</sheetData>`));
    zip.file('xl/sharedStrings.xml', '<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + `<si><t>BizId</t></si><si><t>备注</t></si>${sharedStrings}</sst>`);
    fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
    return filePath;
  };
  const header = '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>';
  const linked = { expectedHeaders: ['BizId', '备注'] };
  const importRows = async (filePath) => {
    const inserted = [];
    const result = await streamLinkedRowsToInsert(filePath, linked, (row) => inserted.push(row.BizId));
    return { result, inserted };
  };

  // 注音：正文 ABC、注音 _x0041_ 与正文 ABCA 是两个键（与非流式读取一致）
  const phonetic = await build('phonetic', `${header}<row r="2"><c r="A2" t="s"><v>2</v></c></row><row r="3"><c r="A3" t="s"><v>3</v></c></row>`
    + '<row r="4"><c r="A4" t="inlineStr"><is><t>XY</t><rPh sb="0" eb="2"><t>_x0041_</t></rPh></is></c></row>',
  '<si><t>ABC</t><rPh sb="0" eb="3"><t>_x0041_</t></rPh><phoneticPr fontId="1"/></si><si><t>ABCA</t></si>');
  assert.deepEqual(await importRows(phonetic), { result: { matched: true }, inserted: ['ABC', 'ABCA', 'XY'] });
  assert.deepEqual(readRows(phonetic).slice(1, 4).map((row) => row[0]), ['ABC', 'ABCA', 'XY'], '与非流式读取一致');

  // 字面文本 <![CDATA[IDA]]>（以实体写出）照常导入；真正的 CDATA 与其他非规范结构拒绝
  const literal = await build('literal', `${header}<row r="2"><c r="A2" t="s"><v>2</v></c></row>`, '<si><t>&lt;![CDATA[IDA]]&gt;</t></si>');
  assert.deepEqual((await importRows(literal)).inserted, ['<![CDATA[IDA]]>']);
  const rejected = [
    ['CDATA', '<row r="5"><c r="A5" t="s"><v>2</v></c></row>', '<si><t><![CDATA[ID_x0041_]]></t></si>'],
    ['公式字符串中的 CDATA', '<row r="5"><c r="A5" t="str"><v><![CDATA[IDA]]></v></c></row>', ''],
    ['多段纯文本', '<row r="5"><c r="A5" t="s"><v>2</v></c></row>', '<si><t>ID</t><t>A</t></si>'],
    ['带前缀的元素', '<row r="5"><c r="A5" t="s"><v>2</v></c></row>', '<si><x:t>IDA</x:t></si>'],
    ['内联字符串缺 is', '<row r="5"><c r="A5" t="inlineStr"><t>IDA</t></c></row>', ''],
    ['还原为空白、该行别无内容', '<row r="5"><c r="A5" t="s"><v>2</v></c></row>', '<si><r><t>_x00</t></r><r><t>20_</t></r></si>'],
    ['省略 r 的行', '<row r="4"><c r="B4" t="str"><v></v></c></row><row spans="1:2"><c r="A5" t="str"><v>ID_xD800_</v></c></row>', '']
  ];
  for (const [label, rows, sharedStrings] of rejected) {
    const filePath = await build(label, header + rows, sharedStrings);
    const inserted = [];
    await assert.rejects(streamLinkedRowsToInsert(filePath, linked, (row) => inserted.push(row)), (error) => (
      error.code === 'FILE_READ' && /^源文件第 5 行「BizId」列的文本含无法确认原值的/.test(error.message) && !error.message.includes('IDA')
    ), label);
    assert.deepEqual(inserted, [], `${label}：不入库`);
  }

  // 表头格由富文本片段拼成 BizId：流式导入、表头识别都不认作表头；去掉首尾空白后与表头相同，流式导入整批拒绝（第十九轮）
  const splitHeader = await build('split-header', '<row r="1"><c r="A1" t="s"><v>2</v></c><c r="B1" t="s"><v>1</v></c></row>'
    + '<row r="2"><c r="A2" t="str"><v>TX1</v></c></row>', '<si><r><t>Biz_x00</t></r><r><t>49_d</t></r></si>');
  await assert.rejects(importRows(splitHeader), /源文件第 1 行去掉首尾空白后与表头相同，但含无法确认原值的文本/);

  // 分段账单：第 1 行表头的 BizId 末尾有原始回车，其后是交易 B1，第 3 行是正常表头，第 4 行是交易 B2。不跳过第 1 行去从第 3 行
  //   开始入库（B1 会被当作表前说明漏导），整批拒绝（Codex 第十九轮 P1 ⚠️ 资金口径）
  const segmented = await build('segmented', header + '<row r="2"><c r="A2" t="str"><v>B1</v></c></row>'
    + '<row r="3"><c r="A3" t="s"><v>2</v></c><c r="B3" t="s"><v>1</v></c></row><row r="4"><c r="A4" t="str"><v>B2</v></c></row>',
  '<si><t>BizId</t></si>');
  const segmentedZip = await JSZip.loadAsync(fs.readFileSync(segmented));
  segmentedZip.file('xl/sharedStrings.xml', (await segmentedZip.file('xl/sharedStrings.xml').async('string')).replace('<si><t>BizId</t></si>', '<si><t>BizId\r</t></si>'));
  fs.writeFileSync(segmented, await segmentedZip.generateAsync({ type: 'nodebuffer' }));
  const segmentedRows = [];
  await assert.rejects(streamLinkedRowsToInsert(segmented, linked, (row) => segmentedRows.push(row.BizId)), /源文件第 1 行去掉首尾空白后与表头相同，但含无法确认原值的文本/);
  assert.deepEqual(segmentedRows, [], '不入库');
  assert.deepEqual((await readMeaningfulRowsHead(splitHeader, 5, { decodeTextEscapes: true })).rows[0], [UNVERIFIABLE_CELL_TEXT, '备注']);
  const signature = { tableKey: 'bank-statement', structureExact: true, expectedHeaders: ['BizId', '备注'] };
  assert.notEqual((await detectTableType(splitHeader, [signature])).status, 'matched');
});

// v3.2.22 B113（Codex 第九轮）：带前缀的共享字符串项（后续索引错位）、带前缀的内联字符串、注释中的文本段、原始回车、公式字符串中表示
//   非 ASCII 字符的字符引用、行内注释或缺坐标的单元格均拒绝；行号以单元格坐标为准；无法确认的格不与任何可配置列名相等
test('链接表：带前缀、注释、原始回车、非 ASCII 字符引用等非规范结构拒绝导入；行号取单元格坐标；标记不与列名相等', async (t) => {
  const JSZip = require('jszip');
  const { streamLinkedRowsToInsert } = require('../../../../src/main-process/linked-table-stream-source');
  const { detectTableType } = require('../../../../src/main-process/table-type-detector');
  const { UNVERIFIABLE_CELL_TEXT } = require('../../../../src/backend/file-service/readers');
  const dir = createTempDir(t);
  const build = async (name, sheetData, sharedStrings) => {
    const filePath = path.join(dir, `${name}.xlsx`);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['BizId', '备注']]), 'S');
    XLSX.writeFile(workbook, filePath, { bookSST: true });
    const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
    zip.file('xl/worksheets/sheet1.xml', (await zip.file('xl/worksheets/sheet1.xml').async('string'))
      .replace(/<dimension ref="[^"]*"\/>/, '<dimension ref="A1:B20"/>')
      .replace(/<sheetData>[\s\S]*<\/sheetData>|<sheetData\/>/, `<sheetData>${sheetData}</sheetData>`));
    zip.file('xl/sharedStrings.xml', '<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + `<si><t>BizId</t></si><si><t>备注</t></si>${sharedStrings}</sst>`);
    fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
    return filePath;
  };
  const header = '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>';
  const linked = { expectedHeaders: ['BizId', '备注'] };
  const rejected = [
    // 第 2 行是正常交易：遇到异常行时整批拒绝（调用方回滚已喂入的行）
    ['带前缀的共享字符串项', '<row r="2"><c r="A2" t="str"><v>OK1</v></c></row><row r="5"><c r="A5" t="s"><v>3</v></c></row>',
      '<x:si xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:t>TX1</x:t></x:si><si><t>TX2</t></si>'],
    ['带前缀的内联字符串', '<row r="5"><c r="A5" t="inlineStr"><x:is xmlns:x="urn:x"><x:t>TX</x:t></x:is></c></row>', ''],
    ['富文本中的注释', '<row r="5"><c r="A5" t="s"><v>2</v></c></row>', '<si><r><t>TX</t></r><!--<r><t>_x0041_</t></r>--></si>'],
    ['原始回车', '<row r="5"><c r="A5" t="str"><v>TX\rA</v></c></row>', ''],
    ['公式字符串的非 ASCII 字符引用', '<row r="5"><c r="A5" t="str"><v>TX&#xE9;_x0041_</v></c></row>', ''],
    ['行内注释中的单元格', '<row r="5"><c r="B5" t="str"><v>n</v></c><!--<c r="A5" t="str"><v>TX</v></c>--></row>', ''],
    ['缺坐标的单元格', '<row r="5"><c t="str"><v>TX</v></c></row>', ''],
    ['单引号行号', "<row r='5'><c r=\"A5\" t=\"str\"><v>ID_xD800_</v></c></row>", ''],
    ['单引号行号、缺坐标的单元格', "<row r='5'><c t=\"str\"><v>TX</v></c></row>", ''],
    ['自闭合空行后的数据行', '<row r="3"/><row r="5"><c r="A5" t="str"><v>ID_xD800_</v></c></row>', '']
  ];
  for (const [label, rows, sharedStrings] of rejected) {
    const filePath = await build(label, header + rows, sharedStrings);
    const inserted = [];
    let rejection = null;
    const result = await streamLinkedRowsToInsert(filePath, linked, (row) => inserted.push(row.BizId)).catch((error) => { rejection = error; });
    if (label === '带前缀的共享字符串项') {
      // 所有共享字符串（含表头）都无法确认：不认作表头；表头行去掉首尾空白后与表头相同，整批拒绝（Codex 第十九轮）
      assert.ok(result === undefined && rejection && /^源文件第 1 行去掉首尾空白后与表头相同/.test(rejection.message), label);
      assert.deepEqual(inserted, [], label);
      continue;
    }
    assert.ok(rejection && rejection.code === 'FILE_READ', `${label}：拒绝导入`);
    assert.match(rejection.message, /^源文件第 5 行「BizId」列的文本含无法确认原值的/, label);
    assert.ok(!inserted.includes('TX2') && !inserted.includes('TXA') && !inserted.includes('TX\nA'), `${label}：不按错误的键入库`);
  }
  // 原始换行（Excel 写出的形式）照常导入
  const newline = await build('newline', `${header}<row r="2"><c r="A2" t="str"><v>TX\nA</v></c></row>`, '');
  const inserted = [];
  assert.deepEqual(await streamLinkedRowsToInsert(newline, linked, (row) => inserted.push(row.BizId)), { matched: true });
  assert.deepEqual(inserted, ['TX\nA']);
  // 标记不与可配置的列名相等：签名第二列恰为提示文字时，无法确认的格不命中
  const marker = await build('marker', '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="str"><v>X_x00E9_</v></c></row>', '');
  const signature = { tableKey: 'bank-statement', structureExact: true, expectedHeaders: ['BizId', '（无法确认原值的文本）'] };
  assert.notEqual((await detectTableType(marker, [signature])).status, 'matched');
  assert.ok(UNVERIFIABLE_CELL_TEXT.endsWith('（无法确认原值的文本）'), '前置：标记含提示文字');
});
