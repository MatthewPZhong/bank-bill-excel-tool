'use strict';

// 表格文件数据处理的新旧对照：生成特征齐全的随机工作簿与 csv，逐条目比较两次运行的输出文件夹与运行结果。
//   全部数据为虚构；工作簿直接写 OOXML，覆盖 ExcelJS 写不出来的写法（省略的单元格、行样式、富文本、内联文字、1904 等）。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const JSZip = require('jszip');
const { normalizeFlow } = require('../../src/backend/table-file-processing/flow-config');

const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const HEADERS = ['Currency', 'Region', 'Account', 'Amount', 'Date', 'Time', 'Note', 'Flag', 'Status', 'Balance', 'Count', 'Memo'];
const CURRENCIES = ['USD', 'HKD', 'EUR', 'GBP', 'JPY', 'SGD', 'AUD', 'CAD', ' USD ', ''];
const REGIONS = ['HK', 'SG', 'DE', 'US', '香港', 'N/A', ''];

function createRandom(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (limit) => Math.floor(next() * limit),
    chance: (probability) => next() < probability,
    pick: (list) => list[Math.floor(next() * list.length)]
  };
}

const escapeXml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// 内置格式里不用 22、37–44：写出器对它们的样式数量核对会误报（backlog B392），两种写法都会整次失败，比不出内容。
const NUMBER_FORMATS = [
  [0, null], [2, null], [4, null], [14, null], [10, null], [49, null],
  [164, 'yyyy-mm-dd'], [165, '#,##0.00;[Red]-#,##0.00'], [166, 'h:mm:ss'], [167, '[h]:mm'], [168, '[>1000]yyyy;0.0'], [169, 'yyyy/m/d h:mm:ss.000']
];

// 24 种单元格样式：字体、填充、边框、对齐与数字格式的组合。
function stylesXml() {
  const fonts = ['<font><sz val="11"/><name val="Calibri"/></font>', '<font><b/><sz val="12"/><color rgb="FFFF0000"/><name val="宋体"/></font>',
    '<font><i/><sz val="9"/><color theme="4"/><name val="Arial"/></font>'];
  const fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>',
    '<fill><patternFill patternType="solid"><fgColor rgb="FFFFFF00"/></patternFill></fill>', '<fill><patternFill patternType="solid"><fgColor indexed="22"/></patternFill></fill>'];
  const borders = ['<border><left/><right/><top/><bottom/></border>', '<border><left style="thin"><color auto="1"/></left><right/><top/><bottom style="double"><color rgb="FF00FF00"/></bottom></border>'];
  const xfs = [];
  for (let index = 0; index < 24; index += 1) {
    const [numFmtId] = NUMBER_FORMATS[index % NUMBER_FORMATS.length];
    const alignment = index % 5 === 3 ? '<alignment horizontal="center" vertical="top" wrapText="1"/>' : '';
    xfs.push(`<xf numFmtId="${numFmtId}" fontId="${index % 3}" fillId="${index % 4}" borderId="${index % 2}" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"${
      alignment ? ` applyAlignment="1">${alignment}</xf>` : '/>'}`);
  }
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="${NS}">`
    + `<numFmts count="6">${NUMBER_FORMATS.filter(([, code]) => code).map(([id, code]) => `<numFmt numFmtId="${id}" formatCode="${escapeXml(code)}"/>`).join('')}</numFmts>`
    + `<fonts count="3">${fonts.join('')}</fonts><fills count="4">${fills.join('')}</fills><borders count="2">${borders.join('')}</borders>`
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + `<cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
}

const NOTES = ['普通文字', 'a & b < c > d "e" \'f\'', '第一行\n第二行', '带回车\r\n的文字', ' 前后空格 ', '=1+1', '_x0041_ 小写转义', '表情😀结束', 'tab\there', 'l’été', '0012', '1,234.50', '(5.00)', '-', 'abc'];

function createSharedStrings() {
  const index = new Map();
  const items = [];
  return {
    add(xml) {
      if (!index.has(xml)) { index.set(xml, items.length); items.push(xml); }
      return index.get(xml);
    },
    xml: () => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<sst xmlns="${NS}" count="${items.length}" uniqueCount="${items.length}">${items.map((item) => `<si>${item}</si>`).join('')}</sst>`
  };
}
const sharedText = (text) => `<t xml:space="preserve">${escapeXml(text)}</t>`;

function columnName(column) {
  let value = column + 1;
  let letters = '';
  while (value > 0) {
    letters = String.fromCharCode(65 + ((value - 1) % 26)) + letters;
    value = Math.floor((value - 1) / 26);
  }
  return letters;
}

function textCell(random, shared, ref, style, text) {
  const s = style ? ` s="${style}"` : '';
  const kind = random.int(4);
  if (kind === 0) return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
  if (kind === 1) return `<c r="${ref}"${s} t="str"><v>${escapeXml(text)}</v></c>`;
  if (kind === 2 && text.length > 1) {
    return `<c r="${ref}"${s} t="s"><v>${shared.add(`<r><t xml:space="preserve">${escapeXml(text.slice(0, 1))}</t></r><r><rPr><b/></rPr><t xml:space="preserve">${escapeXml(text.slice(1))}</t></r>`)}</v></c>`;
  }
  return `<c r="${ref}"${s} t="s"><v>${shared.add(sharedText(text))}</v></c>`;
}

const NUMBERS = ['0', '-1.5', '1234.56', '0.1', '1E-7', '123456789012345678', '0.30000000000000004', '100', '-0', '99999999999.99', '3.14159265358979'];

function dataCell(random, shared, column, rowNumber) {
  const ref = `${columnName(column)}${rowNumber}`;
  const style = random.chance(0.7) ? random.int(24) : 0;
  const s = style ? ` s="${style}"` : '';
  const number = (lexical, withStyle = s) => `<c r="${ref}"${withStyle}><v>${lexical}</v></c>`;
  switch (HEADERS[column]) {
    case 'Currency': return textCell(random, shared, ref, style, random.pick(CURRENCIES));
    case 'Region': return textCell(random, shared, ref, style, random.pick(REGIONS));
    case 'Account': return random.chance(0.5) ? textCell(random, shared, ref, style, `00${random.int(1e9)}`) : number(random.pick(NUMBERS));
    case 'Amount': case 'Balance': return random.chance(0.75) ? number(`${random.int(1e8) / 100}`) : textCell(random, shared, ref, style, random.pick(['1,234.50', '(5.00)', 'abc', '-', '12.5', '']));
    case 'Date': return random.chance(0.8) ? number(`${46000 + random.int(400)}${random.chance(0.3) ? '.5' : ''}`, ` s="${random.pick([3, 4, 6, 11])}"`) : textCell(random, shared, ref, style, '2026-01-05');
    case 'Time': return number(random.pick(['0.5', '0.25', '1.75', '12.5']), ` s="${random.pick([8, 9, 10])}"`);
    case 'Flag': return random.chance(0.8) ? `<c r="${ref}"${s} t="b"><v>${random.int(2)}</v></c>` : `<c r="${ref}"${s}/>`;
    case 'Status': return random.chance(0.3) ? `<c r="${ref}"${s} t="e"><v>${random.pick(['#N/A', '#VALUE!', '#DIV/0!'])}</v></c>` : textCell(random, shared, ref, style, random.pick(['OK', '完成', 'P&L']));
    case 'Count': return random.chance(0.3) ? `<c r="${ref}"${s}><f>SUM(A1:A2)</f><v>${random.int(100)}</v></c>` : number(random.pick(NUMBERS));
    default: return textCell(random, shared, ref, style, random.pick(NOTES));
  }
}

function sheetXml(random, shared, rowCount, { leadingBlankRows = 0, wideRows = true } = {}) {
  const parts = [];
  let rowNumber = 1 + leadingBlankRows;
  parts.push(`<row r="${rowNumber}" ht="24" customHeight="1" s="1" customFormat="1">${HEADERS.map((header, column) => textCell(random, shared, `${columnName(column)}${rowNumber}`, random.int(24), header)).join('')}</row>`);
  for (let index = 0; index < rowCount; index += 1) {
    rowNumber += 1;
    if (random.chance(0.05)) rowNumber += random.int(3); // 行号跳过几行
    if (random.chance(0.04)) { parts.push(`<row r="${rowNumber}"${random.chance(0.5) ? ' ht="30" customHeight="1"' : ''}/>`); continue; }
    if (random.chance(0.03)) { parts.push(`<row r="${rowNumber}"><c r="A${rowNumber}" s="2"/><c r="C${rowNumber}" s="5"/></row>`); continue; }
    const attributes = `${random.chance(0.1) ? ` ht="${15 + random.int(30) / 2}" customHeight="1"` : ''}${random.chance(0.05) ? ' hidden="1"' : ''}${random.chance(0.05) ? ` outlineLevel="${1 + random.int(3)}"` : ''}${random.chance(0.1) ? ` s="${random.int(24)}" customFormat="1"` : ''}`;
    const cells = [];
    for (let column = 0; column < HEADERS.length; column += 1) {
      if (random.chance(0.06)) continue;
      cells.push(dataCell(random, shared, column, rowNumber));
    }
    if (wideRows && random.chance(0.05)) cells.push(`<c r="${columnName(HEADERS.length + 1)}${rowNumber}" s="3"><v>7</v></c>`);
    parts.push(`<row r="${rowNumber}"${attributes}>${cells.join('')}</row>`);
  }
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="${NS}" xmlns:r="${REL}"><dimension ref="A1"/><sheetViews><sheetView workbookViewId="0"/></sheetViews>`
    + '<sheetFormatPr defaultRowHeight="15"/><cols><col min="1" max="2" width="12.5" customWidth="1" style="2"/><col min="4" max="4" width="20" customWidth="1" style="7"/><col min="7" max="7" width="30" customWidth="1" hidden="1"/></cols>'
    + `<sheetData>${parts.join('')}</sheetData><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>`;
}

/** 写一份特征齐全的随机工作簿。sheets：[{ name, rows, state, leadingBlankRows }]。 */
async function writeRandomWorkbook(filePath, random, sheets, { date1904 = false } = {}) {
  const shared = createSharedStrings();
  const zip = new JSZip();
  const contents = sheets.map((sheet) => sheetXml(random, shared, sheet.rows, sheet));
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>${sheets.map((_sheet, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`);
  zip.file('_rels/.rels', `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file('xl/workbook.xml', `<workbook xmlns="${NS}" xmlns:r="${REL}">${date1904 ? '<workbookPr date1904="1"/>' : ''}<sheets>${sheets.map((sheet, index) => `<sheet name="${escapeXml(sheet.name)}" sheetId="${index + 1}"${sheet.state ? ` state="${sheet.state}"` : ''} r:id="rId${index + 1}"/>`).join('')}</sheets></workbook>`);
  zip.file('xl/_rels/workbook.xml.rels', `<Relationships xmlns="${PACKAGE_REL}">${sheets.map((_sheet, index) => `<Relationship Id="rId${index + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join('')}<Relationship Id="rId900" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId901" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`);
  zip.file('xl/styles.xml', stylesXml());
  contents.forEach((xml, index) => zip.file(`xl/worksheets/sheet${index + 1}.xml`, xml));
  zip.file('xl/sharedStrings.xml', shared.xml());
  fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  return filePath;
}

const quoteCsv = (text) => (/[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);

/** 写一份随机 csv：带引号、引号里有换行与逗号、空行、短行；列不错位。 */
function writeRandomCsv(filePath, random, rowCount, { bom = false, eol = '\r\n' } = {}) {
  const lines = [HEADERS.map(quoteCsv).join(',')];
  for (let index = 0; index < rowCount; index += 1) {
    if (random.chance(0.03)) { lines.push(random.chance(0.5) ? '' : ',,,'); continue; }
    const values = [random.pick(CURRENCIES), random.pick(REGIONS), `00${random.int(1e9)}`,
      random.pick(['1,234.50', '12.5', '(3.00)', 'abc', '-7', `${random.int(1e6) / 100}`]), `2026-01-${String(1 + random.int(28)).padStart(2, '0')}`, '12:30:00',
      random.pick(NOTES), random.pick(['TRUE', 'FALSE', '']), 'OK', `${random.int(1e6) / 100}`, `${random.int(50)}`, random.pick(['说明', '多行\n说明,含逗号', '"引号"', 'x'])];
    lines.push((random.chance(0.05) ? values.slice(0, 6) : values).map(quoteCsv).join(','));
  }
  fs.writeFileSync(filePath, `${bom ? '\ufeff' : ''}${lines.join(eol)}${random.chance(0.5) ? eol : ''}`);
  return filePath;
}

const groupBy = (field, names) => names.map((name) => ({ fileName: `组-${name}`, conditions: [{ field, values: name }] }));

/** 常用流程：按币种拆 7 组（其中「NONE」没有数据）、同时输出合并文件、字段格式与两张数透表。 */
function parityFlow(overrides = {}, config = {}) {
  return normalizeFlow({
    name: '对照流程',
    chain: 'merge-split',
    ...overrides,
    config: {
      expectedHeaders: HEADERS,
      alsoOutputMerged: true,
      split: { mode: 'field', groups: groupBy('Currency', ['USD', 'HKD', 'EUR', 'GBP', 'JPY', 'SGD', 'NONE']) },
      output: { format: 'xlsx', fieldFormats: [{ field: 'Amount', type: 'number' }, { field: 'Account', type: 'text' }, { field: 'Date', type: 'text' }] },
      pivots: [
        { sheetName: '按币种地区', rowFields: ['Currency', 'Region'], columnField: 'Status', valueFields: [{ field: 'Amount', agg: 'sum' }, { field: 'Amount', agg: 'count' }], filters: [], totalRow: true },
        { sheetName: '按日期', rowFields: ['Date'], columnField: '', valueFields: [{ field: 'Balance', agg: 'sum' }], filters: [{ field: 'Region', op: 'ne', values: 'SG' }], totalRow: false }
      ],
      ...config
    }
  });
}

async function readZipEntries(filePath) {
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  const entries = new Map();
  for (const [name, entry] of Object.entries(zip.files)) {
    // eslint-disable-next-line no-await-in-loop
    if (!entry.dir) entries.set(name, await entry.async('nodebuffer'));
  }
  return entries;
}

const withoutTimes = (xml) => xml.toString('utf8').replace(/<dcterms:(created|modified)[^>]*>[^<]*<\/dcterms:\1>/g, '');

function assertSameBytes(actual, expected, label) {
  if (actual.equals(expected)) return;
  let index = 0;
  while (index < Math.min(actual.length, expected.length) && actual[index] === expected[index]) index += 1;
  const around = (buffer) => buffer.subarray(Math.max(0, index - 120), index + 200).toString('utf8');
  assert.fail(`${label} 从第 ${index} 个字节起不同（${actual.length} / ${expected.length}）\n实际：${around(actual)}\n预期：${around(expected)}`);
}

/** 两个输出文件夹逐文件比较：xlsx 逐条目逐字节（只去掉创建与修改时间），其余文件整份比较。 */
async function assertSameOutputs(actualDir, expectedDir, label = '') {
  const names = fs.readdirSync(expectedDir).sort();
  assert.deepEqual(fs.readdirSync(actualDir).sort(), names, `${label} 输出文件清单`);
  for (const name of names) {
    const actualPath = path.join(actualDir, name);
    const expectedPath = path.join(expectedDir, name);
    if (!name.endsWith('.xlsx')) { assertSameBytes(fs.readFileSync(actualPath), fs.readFileSync(expectedPath), `${label} ${name}`); continue; }
    // eslint-disable-next-line no-await-in-loop
    const [actual, expected] = [await readZipEntries(actualPath), await readZipEntries(expectedPath)];
    assert.deepEqual([...actual.keys()], [...expected.keys()], `${label} ${name} 的内部条目与先后`);
    for (const [entryName, bytes] of expected) {
      if (entryName === 'docProps/core.xml') assert.equal(withoutTimes(actual.get(entryName)), withoutTimes(bytes), `${label} ${name} ${entryName}`);
      else assertSameBytes(actual.get(entryName), bytes, `${label} ${name} ${entryName}`);
    }
  }
}

/** 运行结果里与写出方式无关的部分：输出文件夹名与文件大小除外。 */
function comparableResult(result) {
  const { outputDir: _outputDir, outputs, detail: { performance: _performance, ...detail }, ...rest } = result;
  return { ...rest, detail, outputs: outputs.map(({ byteSize: _byteSize, ...output }) => output) };
}

module.exports = {
  CURRENCIES, HEADERS, assertSameOutputs, comparableResult, createRandom, groupBy, parityFlow, readZipEntries, sheetXml, writeRandomCsv, writeRandomWorkbook
};
