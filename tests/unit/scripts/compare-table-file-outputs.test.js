'use strict';

// 给使用者比较两个输出文件夹用的网页（scripts/perf/compare-table-file-outputs.html）：取出其中的脚本，用真实的输出核对结论。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const JSZip = require('jszip');
const { runFlow } = require('../../../src/main-process/table-file-processing/engine');
const { SegmentedZipWriter } = require('../../../src/backend/xlsx/segmented-zip-writer');
const { createRandom, parityFlow, writeRandomWorkbook } = require('../../helpers/table-file-parity');
const { openLocalThreads, runOnThreads } = require('../../helpers/table-file-threads');

const PAGE = path.join(__dirname, '../../../scripts/perf/compare-table-file-outputs.html');

function loadPage() {
  const [, script] = /<script>\r?\n([\s\S]*)<\/script>/.exec(fs.readFileSync(PAGE, 'utf8'));
  const page = { exports: {} };
  new Function('module', script)(page);
  return page.exports;
}
const { compareFolders, isSameFolder, readZipEntries, summarize } = loadPage();

function sourceOf(bytes, modified = 0) {
  return { size: bytes.length, modified, read: async (start, end) => new Uint8Array(bytes.subarray(start, end)) };
}
const folderOf = (dir) => new Map(fs.readdirSync(dir).map((name) => [name, sourceOf(fs.readFileSync(path.join(dir, name)))]));

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-outputs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 同一批输入，按 v3.2.37 的写法与多线程各跑一次。
async function runTwice(dir, format) {
  const filePaths = [await writeRandomWorkbook(path.join(dir, '1.xlsx'), createRandom(11), [{ name: 'S1', rows: 300 }])];
  const flow = parityFlow({}, format === 'csv' ? { output: { format, fieldFormats: [] } } : {});
  const request = (name) => {
    const outputDir = path.join(dir, name);
    fs.mkdirSync(outputDir);
    return { flow, filePaths, outputDir, runStamp: name, maxRowsPerSheet: 100 };
  };
  const before = await runFlow({ ...request('old'), directRows: false });
  const after = await runOnThreads(openLocalThreads(3), { ...request('new'), chunkBytes: { xlsx: 4096 } });
  return [before.outputDir, after.outputDir];
}

test('同一批输入的新旧输出：xlsx 与 csv 都判为相同，不受创建时间与压缩方式影响', async (t) => {
  for (const format of ['xlsx', 'csv']) {
    const [before, after] = (await runTwice(temporary(t), format)).map(folderOf);
    after.set('~$打开着的.xlsx', sourceOf(Buffer.alloc(3)));
    after.set('Thumbs.db', sourceOf(Buffer.alloc(3)));
    const results = await compareFolders(before, after);
    assert.equal(results.length, before.size);
    assert.ok(results.length >= 4 && results.some(({ name }) => name.endsWith(`.${format}`)));
    assert.deepEqual(results.filter(({ same }) => !same), []);
    const { same, text } = summarize(before, after, results);
    assert.equal(same, true);
    assert.match(text, new RegExp(`^内容全部相同：${before.size} 个文件。合计大小 [\\d.]+ MB → [\\d.]+ MB，[+-][\\d.]+%$`));
  }
});

test('内容不同、少了文件、文件不完整：逐个指出', async (t) => {
  const [xlsxDir] = await runTwice(temporary(t), 'xlsx');
  const before = folderOf(xlsxDir);
  const after = folderOf(xlsxDir);
  const [changed, missing, cut] = [...before.keys()].sort();

  const zip = await JSZip.loadAsync(fs.readFileSync(path.join(xlsxDir, changed)));
  const sheet = await zip.file('xl/worksheets/sheet1.xml').async('string');
  const digit = sheet.lastIndexOf('1</v>');
  assert.ok(digit > 0);
  zip.file('xl/worksheets/sheet1.xml', `${sheet.slice(0, digit)}2${sheet.slice(digit + 1)}`, { createFolders: false }); // 改一位数字，长度不变
  after.set(changed, sourceOf(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })));
  after.delete(missing);
  after.set('多出来的.xlsx', before.get(missing));
  after.set(cut, sourceOf(fs.readFileSync(path.join(xlsxDir, cut)).subarray(0, -30)));

  const csv = 'a,b\r\n1,2\r\n3,4\r\n';
  before.set('甲.csv', sourceOf(Buffer.from(csv)));
  after.set('甲.csv', sourceOf(Buffer.from(csv.replace('3,4', '3,5'))));
  before.set('乙.csv', sourceOf(Buffer.from(csv)));
  after.set('乙.csv', sourceOf(Buffer.from(`${csv}5,6\r\n`)));

  const results = await compareFolders(before, after);
  const notes = Object.fromEntries(results.filter(({ same }) => !same).map(({ name, note }) => [name, note]));
  assert.deepEqual(notes, {
    [changed]: '不同的部分：xl/worksheets/sheet1.xml',
    [missing]: '新版本的文件夹里没有',
    [cut]: '读不了：不是完整的 xlsx 文件',
    '多出来的.xlsx': '旧版本的文件夹里没有',
    '甲.csv': '从第 3 行开始不同',
    '乙.csv': '前面都相同，从第 4 行起只有一边有内容'
  });
  const { same, text } = summarize(before, after, results);
  assert.equal(same, false);
  assert.match(text, new RegExp(`^有 6 个文件不同（共 ${results.length} 个）`));
  assert.equal(summarize(new Map(), new Map(), []).same, false, '没有比较任何文件时不能算相同');
});

test('两边误选同一个文件夹时认得出来；两次运行的结果大小相同也不会误认', () => {
  const folder = (...times) => new Map(times.map((modified, index) => [`${index}.xlsx`, sourceOf(Buffer.alloc(10), modified)]));
  assert.equal(isSameFolder(folder(1, 2), folder(1, 2)), true);
  assert.equal(isSameFolder(folder(1, 2), folder(1, 3)), false);
  assert.equal(isSameFolder(folder(1, 2), folder(1)), false);
  assert.equal(isSameFolder(folder(1), folder(1, 2)), false);
});

test('超过 4 GB 的文件：从 ZIP64 字段取大小与位置', async (t) => {
  const file = path.join(temporary(t), 'big.xlsx');
  const zip = new SegmentedZipWriter({ stream: fs.createWriteStream(file), zip64Limit: 50 });
  const closed = new Promise((resolve) => { zip.stream.on('close', resolve); });
  zip.append('第一个条目'.repeat(100), { name: 'a.xml' });
  zip.append('第二个条目'.repeat(200), { name: 'b.xml' });
  zip.finalize();
  await closed;
  const entries = await readZipEntries(sourceOf(fs.readFileSync(file)));
  assert.deepEqual([...entries].map(([name, { size }]) => [name, size]), [['a.xml', 1500], ['b.xml', 3000]]);
});
