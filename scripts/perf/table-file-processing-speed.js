// 表格文件数据处理的速度与内存测量：生成合成数据，按几种运行方式各跑一次「合并 → 拆分」
//   （按一个字段拆 7 个文件、同时输出合并文件、带一张数透表），输出每秒行数与内存峰值，并核对各方式的输出内容一致。
//
// 用法：node scripts/perf/table-file-processing-speed.js [--rows 60000] [--columns 45] [--files 2] [--format xlsx|csv]
//         [--output xlsx|csv] [--strings shared|inline] [--unique 1] [--modes exceljs,direct,2,4,6] [--sheet-rows 行数] [--keep 目录]
//   modes：exceljs = v3.2.37 的写法（单线程）；direct = 直接生成行文字（单线程）；数字 = 处理线程数。
//   unique：有几列的文字每行都不同（流水号、订单号之类）。共享字符串超过 8 MB 时，处理线程改从临时文件里读，行数多、这样的列多时才测得到。
//   sheet-rows：每张工作表最多几行，不传时用正式的上限。千万行的数据会写成十几张表、分给各线程同时回读，行数少的样本要调小它才测得出来。
//   每种方式在单独的子进程里跑，互不影响内存读数。数据全部虚构；默认写在系统临时目录，跑完删除。

'use strict';

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const archiver = require('archiver');
const { normalizeFlow } = require('../../src/backend/table-file-processing/flow-config');

const GROUPS = ['USD', 'HKD', 'EUR', 'GBP', 'JPY', 'SGD', 'AUD'];
// 处理线程的堆上限，同正式运行。
const THREAD_LIMITS = { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32 };
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function parseArguments(argv) {
  const options = { rows: 60000, columns: 45, files: 2, format: 'xlsx', output: 'xlsx', strings: 'shared', unique: 1, modes: 'exceljs,direct,2,4,6', 'sheet-rows': 0, keep: '', child: '', input: '', out: '' };
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index].replace(/^--/, '');
    if (!Object.hasOwn(options, name)) throw new Error(`不认识的参数：${argv[index]}`);
    options[name] = typeof options[name] === 'number' ? Number(argv[index + 1]) : argv[index + 1];
  }
  return options;
}

const headersOf = (columns) => Array.from({ length: columns }, (_item, column) => (column === 0 ? 'Currency' : (column === 2 ? 'Amount' : `Field${column + 1}`)));

function columnName(column) {
  let value = column + 1;
  let letters = '';
  while (value > 0) { letters = String.fromCharCode(65 + ((value - 1) % 26)) + letters; value = Math.floor((value - 1) / 26); }
  return letters;
}

// 一格的内容：币种、流水号（每行不同）、金额、日期、少量重复的文字，按列轮流。第 2 列起、除金额以外的前 unique 列是流水号。
function valueOf(row, column, unique) {
  if (column === 0) return { text: GROUPS[(row * 7919) % (GROUPS.length + 1)] || 'OTHER' };
  if (column === 1 ? unique > 0 : column > 2 && column <= unique + 1) return { text: `TXN${column === 1 ? '' : column}${String(row * 104729 + 1e12)}` };
  if (column === 2) return { number: `${((row * 7907) % 10000000) / 100}` };
  switch (column % 5) {
    case 0: return { text: `类别${(row + column) % 40}` };
    case 1: return { number: `${(row * (column + 3)) % 100000}.${(row + column) % 100}`.replace(/\.(\d)$/, '.0$1') };
    case 2: return { number: `${46000 + ((row + column) % 365)}`, date: true };
    case 3: return { text: `备注文字 ${(row * column) % 500}` };
    default: return { text: 'COMPLETED' };
  }
}

async function writeXlsx(filePath, firstRow, rowCount, { columns, strings, unique }) {
  const letters = Array.from({ length: columns }, (_item, column) => columnName(column));
  const shared = new Map();
  const sharedIndex = (text) => {
    let index = shared.get(text);
    if (index === undefined) { index = shared.size; shared.set(text, index); }
    return index;
  };
  const textCell = (ref, text) => (strings === 'shared' ? `<c r="${ref}" t="s"><v>${sharedIndex(text)}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`);
  const archive = archiver('zip', { zlib: { level: 1 } });
  const output = fs.createWriteStream(filePath);
  const closed = new Promise((resolve, reject) => { output.on('close', resolve); output.on('error', reject); archive.on('error', reject); });
  archive.pipe(output);
  const write = async (stream, text) => { if (!stream.write(text)) await new Promise((resolve) => { stream.once('drain', resolve); }); };
  const sheet = new PassThrough();
  archive.append(sheet, { name: 'xl/worksheets/sheet1.xml' });
  await write(sheet, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="${NS}"><cols><col min="1" max="${columns}" width="14" customWidth="1"/></cols><sheetData><row r="1">${headersOf(columns).map((header, column) => textCell(`${letters[column]}1`, header)).join('')}</row>`);
  let buffered = '';
  for (let index = 0; index < rowCount; index += 1) {
    const rowNumber = index + 2;
    let cells = '';
    for (let column = 0; column < columns; column += 1) {
      const value = valueOf(firstRow + index, column, unique);
      const ref = `${letters[column]}${rowNumber}`;
      cells += value.text !== undefined ? textCell(ref, value.text) : `<c r="${ref}"${value.date ? ' s="1"' : ''}><v>${value.number}</v></c>`;
    }
    buffered += `<row r="${rowNumber}">${cells}</row>`;
     
    if (buffered.length > 1 << 20) { await write(sheet, buffered); buffered = ''; }
  }
  sheet.end(`${buffered}</sheetData></worksheet>`);
  const sst = new PassThrough();
  archive.append(sst, { name: 'xl/sharedStrings.xml' });
  await write(sst, `<sst xmlns="${NS}" count="${shared.size}" uniqueCount="${shared.size}">`);
  buffered = '';
  for (const text of shared.keys()) {
    buffered += `<si><t>${text}</t></si>`;
     
    if (buffered.length > 1 << 20) { await write(sst, buffered); buffered = ''; }
  }
  sst.end(`${buffered}</sst>`);
  const override = (part, type) => `<Override PartName="${part}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.${type}+xml"/>`;
  archive.append(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${override('/xl/workbook.xml', 'sheet.main')}${override('/xl/worksheets/sheet1.xml', 'worksheet')}${override('/xl/styles.xml', 'styles')}${override('/xl/sharedStrings.xml', 'sharedStrings')}</Types>`, { name: '[Content_Types].xml' });
  archive.append(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`, { name: '_rels/.rels' });
  archive.append(`<workbook xmlns="${NS}" xmlns:r="${REL}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`, { name: 'xl/workbook.xml' });
  archive.append(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId3" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`, { name: 'xl/_rels/workbook.xml.rels' });
  archive.append(`<styleSheet xmlns="${NS}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`, { name: 'xl/styles.xml' });
  await archive.finalize();
  await closed;
}

async function writeCsv(filePath, firstRow, rowCount, { columns, unique }) {
  const output = fs.createWriteStream(filePath);
  let buffered = `${headersOf(columns).join(',')}\r\n`;
  for (let index = 0; index < rowCount; index += 1) {
    const values = [];
    for (let column = 0; column < columns; column += 1) {
      const value = valueOf(firstRow + index, column, unique);
      values.push(value.text !== undefined ? value.text : value.number);
    }
    buffered += `${values.join(',')}\r\n`;
    if (buffered.length > 1 << 20) {
       
      if (!output.write(buffered)) await new Promise((resolve) => { output.once('drain', resolve); });
      buffered = '';
    }
  }
  await new Promise((resolve, reject) => { output.on('close', resolve); output.on('error', reject); output.end(buffered); });
}

function flowOf(options) {
  return normalizeFlow({
    name: '提速测量',
    chain: 'merge-split',
    config: {
      expectedHeaders: headersOf(options.columns),
      alsoOutputMerged: true,
      split: { mode: 'field', groups: GROUPS.map((value) => ({ fileName: value, conditions: [{ field: 'Currency', values: value }] })) },
      output: { format: options.output, fieldFormats: [] },
      pivots: [{ sheetName: '按币种', rowFields: ['Currency'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }, { field: 'Amount', agg: 'count' }], filters: [], totalRow: true }]
    }
  });
}

// 内容摘要：xlsx 逐条目取 CRC 与大小（只读 ZIP 目录），其余文件取整份摘要；docProps/core.xml 带创建时间，不计入。
async function contentDigest(directory) {
  const { openZipWithEntries } = require('../../src/backend/xlsx/zip-reader');
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  for (const name of fs.readdirSync(directory).sort()) {
    const file = path.join(directory, name);
    bytes += fs.statSync(file).size;
    if (!name.endsWith('.xlsx')) { hash.update(name).update(fs.readFileSync(file)); continue; }
     
    const { zip, entries } = await openZipWithEntries(name, file);
    for (const entry of [...entries.values()].sort((left, right) => (left.fileName < right.fileName ? -1 : 1))) {
      if (entry.fileName !== 'docProps/core.xml') hash.update(`${name}|${entry.fileName}|${entry.crc32}|${entry.uncompressedSize}\n`);
    }
    zip.close();
  }
  return { digest: hash.digest('hex').slice(0, 16), bytes };
}

async function runMode(request, mode) {
  if (!/^\d+$/.test(mode)) {
    const { runFlow } = require('../../src/main-process/table-file-processing/engine');
    return runFlow({ ...request, directRows: mode !== 'exceljs' });
  }
  const { openWorkerThreads, runOnThreads } = require('../../tests/helpers/table-file-threads');
  return runOnThreads(openWorkerThreads(Number(mode), { resourceLimits: THREAD_LIMITS }), request);
}

async function runChild(options) {
  const filePaths = fs.readdirSync(options.input).map((name) => path.join(options.input, name));
  const flow = flowOf(options);
  let peakRss = 0;
  const sampler = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage.rss()); }, 50);
  const started = process.hrtime.bigint();
  const result = await runMode({ flow, filePaths, outputDir: options.out, runStamp: '20260101_000000', maxRowsPerSheet: options['sheet-rows'] || undefined }, options.child);
  const seconds = Number(process.hrtime.bigint() - started) / 1e9;
  clearInterval(sampler);
  const cpu = process.cpuUsage();
  const content = await contentDigest(result.outputDir);
  process.stdout.write(`${JSON.stringify({
    mode: options.child, seconds, rows: result.inputRowCount, peakMb: peakRss / 1024 ** 2,
    cpuSeconds: (cpu.user + cpu.system) / 1e6, ...content, outputs: result.outputs.length, balanced: result.detail.conservation.balanced
  })}\n`);
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.child) { await runChild(options); return; }
  const root = options.keep ? path.resolve(options.keep) : fs.mkdtempSync(path.join(os.tmpdir(), 'table-file-speed-'));
  try {
    const input = path.join(root, `in-${options.format}-${options.strings}-${options.rows}x${options.columns}x${options.files}${options.unique === 1 ? '' : `-u${options.unique}`}`);
    if (!fs.existsSync(input)) {
      fs.mkdirSync(input, { recursive: true });
      const perFile = Math.ceil(options.rows / options.files);
      for (let index = 0; index < options.files; index += 1) {
        const count = Math.min(perFile, options.rows - index * perFile);
        const file = path.join(input, `数据-${index + 1}.${options.format}`);
         
        if (options.format === 'csv') await writeCsv(file, index * perFile, count, options);
         
        else await writeXlsx(file, index * perFile, count, options);
      }
    }
    const inputBytes = fs.readdirSync(input).reduce((sum, name) => sum + fs.statSync(path.join(input, name)).size, 0);
    console.log(`输入：${options.rows} 行 × ${options.columns} 列，${options.files} 个 ${options.format}，合计 ${(inputBytes / 1024 ** 2).toFixed(1)} MB；输出 ${options.output}，合并文件 + ${GROUPS.length} 组 + 数透表`);
    let baseline = null;
    for (const mode of String(options.modes).split(',')) {
      const out = path.join(root, `out-${mode}`);
      fs.rmSync(out, { recursive: true, force: true });
      fs.mkdirSync(out, { recursive: true });
      const forwarded = ['--rows', options.rows, '--columns', options.columns, '--output', options.output, '--sheet-rows', options['sheet-rows'], '--child', mode, '--input', input, '--out', out].map(String);
      const child = spawnSync(process.execPath, [__filename, ...forwarded], { encoding: 'utf8', maxBuffer: 1 << 26 });
      if (child.status !== 0) { console.log(`${mode}：失败\n${child.stderr}`); process.exitCode = 1; continue; }
      const result = JSON.parse(child.stdout.trim().split('\n').pop());
      if (!baseline) baseline = result;
      const same = result.digest === baseline.digest;
      if (!same || !result.balanced) process.exitCode = 1;
      console.log(`${mode.padEnd(8)} ${result.seconds.toFixed(2).padStart(7)} 秒  ${String(Math.round(result.rows / result.seconds)).padStart(7)} 行/秒  ${(baseline.seconds / result.seconds).toFixed(2)} 倍  `
        + `CPU ${result.cpuSeconds.toFixed(1)} 秒  内存峰值 ${Math.round(result.peakMb)} MB  输出 ${(result.bytes / 1024 ** 2).toFixed(1)} MB  内容${same ? '一致' : '不一致！'}`);
      if (!options.keep) fs.rmSync(out, { recursive: true, force: true });
    }
  } finally {
    if (!options.keep) fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
