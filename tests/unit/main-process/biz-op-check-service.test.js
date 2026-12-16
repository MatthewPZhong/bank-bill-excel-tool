'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Worker } = require('node:worker_threads');
const ExcelJS = require('exceljs');
const { ensureBizOpCheckSupport } = require('../../../src/backend/database/migrations');
const { createBizOpCheckRepository } = require('../../../src/backend/database/biz-op-check-repository');
const { createBizOpCheckService } = require('../../../src/main-process/biz-op-check/service');
const { OP_HEADERS, FLOW_HEADERS, RESULT_HEADERS } = require('../../../src/backend/biz-op-check/definitions');

// 合成数据：BU-A 两个日期的 OP 与中间两天的流水；金额、账户均为虚构。
async function writeSheet(filePath, headers, rows) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Sheet1');
  sheet.addRow(headers);
  for (const row of rows) sheet.addRow(row);
  await workbook.xlsx.writeFile(filePath);
  return filePath;
}
const opRow = (date, bu, account, end, extra = {}) => {
  const row = Array(23).fill(null);
  Object.assign(row, { 0: date, 1: bu, 2: 'C1', 3: extra.entity || '主体A', 4: account, 5: '客资', 6: 'USD', 7: end, 8: '0', 9: '0', 10: '0', 11: end });
  return row;
};
const flowRow = (date, bu, account, direction, amount) => {
  const row = Array(28).fill(null);
  Object.assign(row, { 1: date, 6: bu, 8: direction, 11: account, 13: amount, 14: 'USD' });
  return row;
};
async function readSheet(filePath, width) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const sheet = workbook.worksheets[0];
  const rows = [];
  sheet.eachRow((row) => rows.push(Array.from({ length: width }, (_, index) => row.values[index + 1] ?? null)));
  return { name: sheet.name, rows, sheetCount: workbook.worksheets.length };
}

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-op-check-service-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  ensureBizOpCheckSupport(db);
  const logs = [];
  const make = (overrides = {}) => createBizOpCheckService({ catalog: createBizOpCheckRepository(db), userDataDir: path.join(dir, 'user'),
    storageRoot: () => path.join(dir, 'docs'), log: (entry) => logs.push(entry), ...overrides });
  const files = path.join(dir, 'files');
  fs.mkdirSync(files);
  const file = (name) => path.join(files, name);
  const root = path.join(dir, 'user', 'run-data', 'biz-op-check');
  return { dir, db, make, file, root, logs };
}

async function writeBaseInputs(file) {
  return [
    await writeSheet(file('op-0808-a.xlsx'), OP_HEADERS, [opRow('2026-08-08', 'BU-A', '001', '1000'), opRow('2026-08-08', 'BU-A', '002', '500')]),
    await writeSheet(file('op-0810-a.xlsx'), OP_HEADERS, [opRow('2026-08-10', 'BU-A', '001', '1100'), opRow('2026-08-10', 'BU-A', '003', '10')]),
    await writeSheet(file('flow-a.xlsx'), FLOW_HEADERS, [flowRow('2026-08-09', 'BU-A', '001', '入', '200'),
      flowRow('2026-08-10', 'BU-A', '001', '出', '100'), flowRow('2026-08-10', 'bu-a', '002', '入', '5')])
  ];
}

test('导入 → 运行 → 导出：差异表与完整结果按 19 列写出，金额写成数值', async (t) => {
  const { make, file, dir } = await setup(t);
  const service = make();
  const imported = await service.importFiles({ filePaths: await writeBaseInputs(file) });
  assert.equal(imported.status, 'success', imported.message);
  assert.equal(imported.imported.length, 4);
  const preflight = service.preflightRun({ startDate: '2026-08-08', endDate: '2026-08-10' });
  assert.equal(preflight.status, 'ready');
  assert.deepEqual(preflight.missing, []);
  const ran = await service.run({ startDate: '2026-08-08', endDate: '2026-08-10' });
  assert.equal(ran.status, 'success', ran.message);
  assert.deepEqual([ran.result.version, ran.result.fullRows, ran.result.diffRows], [1, 3, 2]);
  assert.deepEqual(ran.result.reasons, [{ label: '缺起始OP', count: 1 }, { label: '缺终止OP', count: 1 }]);

  const target = service.resolveExport({ resultId: ran.result.id, mode: 'diff' });
  assert.equal(target.defaultFileName, '业务OP校验结果表_2026-08-08~08-10_v1.xlsx');
  const diffPath = path.join(dir, target.defaultFileName);
  assert.equal((await service.exportResult({ resultId: ran.result.id, mode: 'diff', targetPath: diffPath })).rows, 2);
  const diff = await readSheet(diffPath, 19);
  assert.equal(diff.name, '20260808 VS 20260810');
  assert.deepEqual(diff.rows[0], RESULT_HEADERS);
  assert.deepEqual(diff.rows[1].slice(3, 19), ['002', '客资', 'USD', '2026-08-08', 500, '2026-08-10', null, 5, 0, 5, null,
    null, '2026-08-08有，2026-08-10无', '否', '无法计算；缺终止OP', '缺终止OP']);
  const fullPath = path.join(dir, 'full.xlsx');
  await service.exportResult({ resultId: ran.result.id, mode: 'full', targetPath: fullPath });
  const full = await readSheet(fullPath, 19);
  assert.equal(full.rows.length, 4);
  assert.deepEqual(full.rows[1].slice(0, 18), ['BU-A', '主体A', 'C1', '001', '客资', 'USD', '2026-08-08', 1000, '2026-08-10', 1100,
    200, 100, 100, 1000, 0, null, '否', '金额相等']);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), []);
});

test('同一原件不重复导入；按（类型，日期，BU）替换，其他 BU 保留；输入变了的结果标出，相同输入沿用结果', async (t) => {
  const { make, file, root, dir } = await setup(t);
  const service = make();
  const inputs = await writeBaseInputs(file);
  await service.importFiles({ filePaths: inputs });
  const first = await service.run({ startDate: '2026-08-08', endDate: '2026-08-10' });
  assert.equal((await service.importFiles({ filePaths: [inputs[0]] })).status, 'unchanged');
  assert.equal((await service.run({ startDate: '2026-08-08', endDate: '2026-08-10' })).status, 'reused');

  await service.importFiles({ filePaths: [await writeSheet(file('op-0808-b.xlsx'), OP_HEADERS, [opRow('2026-08-08', 'BU-B', '001', '7')])] });
  const before = service.listData().op.filter((item) => item.dataDate === '2026-08-08');
  assert.deepEqual(before.map((item) => item.buDisplay).sort(), ['BU-A', 'BU-B']);
  const oldFiles = fs.readdirSync(path.join(root, 'datasets'));
  const replaced = await service.importFiles({ filePaths: [await writeSheet(file('op-0808-a2.xlsx'), OP_HEADERS,
    [opRow('2026-08-08', 'bu-a', '001', '1000.00'), opRow('2026-08-08', 'BU-A', '002', '501')])] });
  assert.equal(replaced.replaced, 1);
  const after = service.listData().op.filter((item) => item.dataDate === '2026-08-08');
  assert.equal(after.length, 2);
  assert.equal(after.find((item) => item.buDisplay === 'BU-B').id, before.find((item) => item.buDisplay === 'BU-B').id);
  assert.equal(fs.readdirSync(path.join(root, 'datasets')).length, oldFiles.length, '旧文件在替换后删除');

  const results = service.getState().results;
  assert.equal(results.find((item) => item.id === first.result.id).stale, true);
  assert.equal(service.resolveExport({ resultId: first.result.id, mode: 'full' }).stale, true);
  // 另存为之后、真正导出前也复核：没带 confirmStale 不写文件。
  const target = path.join(dir, 'stale.xlsx');
  assert.deepEqual(await service.exportResult({ resultId: first.result.id, mode: 'full', targetPath: target }),
    { status: 'confirm-stale', version: first.result.version });
  assert.equal(fs.existsSync(target), false);
  assert.equal((await service.exportResult({ resultId: first.result.id, mode: 'full', targetPath: target, confirmStale: true })).status, 'success');
  // 模板用户版本与内置 28 列相同：同一原件仍是同一份数据。
  assert.equal((await make({ resolveFlowHeaders: async () => [...FLOW_HEADERS] }).importFiles({ filePaths: [inputs[2]] })).status, 'unchanged');
  const second = await service.run({ startDate: '2026-08-08', endDate: '2026-08-10' });
  assert.deepEqual([second.status, second.result.version, second.result.stale, second.result.buCount], ['success', 2, false, 2]);
});

test('任一行不合格整批不导入：生成失败报告，已有数据与目录不变', async (t) => {
  const { make, file, dir, root } = await setup(t);
  const service = make();
  const [opFile] = await writeBaseInputs(file);
  const bad = await writeSheet(file('flow-bad.xlsx'), FLOW_HEADERS, [flowRow('2026-08-09', 'BU-A', '001', '转入', '1'),
    flowRow('2026-08-09', 'BU-A', '', '入', 'x')]);
  const result = await service.importFiles({ filePaths: [opFile, bad, opFile] });
  assert.equal(result.status, 'rejected');
  assert.equal(result.errorCount, 3);
  assert.ok(result.reportPath.startsWith(path.join(dir, 'docs', 'error-reports')));
  const report = await readSheet(result.reportPath, 4);
  assert.deepEqual(report.rows[0], ['文件名', '行号', '类型', '失败原因']);
  assert.deepEqual(report.rows.slice(1).map((row) => [row[0], row[1], row[2]]),
    [['flow-bad.xlsx', 2, '流水'], ['flow-bad.xlsx', 3, '流水'], ['op-0808-a.xlsx', null, null]]);
  assert.match(report.rows[3][3], /与本批第 1 个文件（op-0808-a.xlsx）内容完全相同/);
  assert.deepEqual(service.listData().op, []);
  assert.deepEqual(fs.readdirSync(path.join(root, 'datasets')), []);
  assert.deepEqual(fs.readdirSync(path.join(root, 'staging')), []);
});

test('删除数据不删结果；结果单独删除；启动时清理孤儿文件与文件已丢失的目录行；同一时间只做一件事', async (t) => {
  const { make, file, root, logs } = await setup(t);
  const service = make();
  const importing = service.importFiles({ filePaths: await writeBaseInputs(file) });
  assert.equal((await service.run({ startDate: '2026-08-08', endDate: '2026-08-10' })).status, 'busy');
  await importing;
  const ran = await service.run({ startDate: '2026-08-08', endDate: '2026-08-10' });
  const flow = service.listData().flow[0];
  await service.deleteData({ datasetIds: [flow.id] });
  const state = service.getState();
  assert.equal(state.results[0].stale, true);
  assert.equal(service.preflightRun({ startDate: '2026-08-08', endDate: '2026-08-10' }).status, 'missing');

  const datasets = path.join(root, 'datasets');
  const registered = fs.readdirSync(datasets);
  const orphan = '0b7c2a4e-1d3f-4c5b-9a8e-7f6d5c4b3a21.sqlite';
  fs.writeFileSync(path.join(datasets, orphan), '');
  // v3.2.30 release 审查：不是本模块命名的文件（用户手工放进来或另存到这里的）不删
  fs.writeFileSync(path.join(datasets, 'memo.txt'), 'keep');
  fs.writeFileSync(path.join(root, 'results', 'report.xlsx'), 'keep');
  // 只认小写 UUID v4：长度相同但不是 randomUUID 写法的不删（Codex 第 2 轮 F5）
  const lookalikes = [`${'a'.repeat(36)}.sqlite`, '12345678-1234-1234-1234-123456789abc.sqlite'];
  for (const name of lookalikes) fs.writeFileSync(path.join(datasets, name), 'keep');
  fs.rmSync(path.join(datasets, registered[0]));
  const restarted = make();
  const data = restarted.listData();
  assert.equal(fs.existsSync(path.join(datasets, orphan)), false);
  assert.equal(fs.readFileSync(path.join(datasets, 'memo.txt'), 'utf8'), 'keep');
  assert.equal(fs.readFileSync(path.join(root, 'results', 'report.xlsx'), 'utf8'), 'keep');
  for (const name of lookalikes) assert.equal(fs.readFileSync(path.join(datasets, name), 'utf8'), 'keep');
  assert.ok(logs.some((entry) => entry.level === 'warning' && /4 个不是本模块生成的文件，已保留/.test(entry.message)));
  for (const name of lookalikes) fs.rmSync(path.join(datasets, name));
  fs.rmSync(path.join(datasets, 'memo.txt'));
  fs.rmSync(path.join(root, 'results', 'report.xlsx'));
  assert.equal(data.op.length + data.flow.length, 2);
  assert.ok(logs.some((entry) => entry.level === 'warning' && /文件已丢失/.test(entry.message)));
  assert.ok(logs.every((entry) => Array.isArray(entry.details) && entry.details.every((line) => typeof line === 'string')), '日志明细为字符串数组');

  await restarted.deleteData({ resultIds: [ran.result.id] });
  assert.deepEqual(restarted.getState().results, []);
  assert.deepEqual(fs.readdirSync(path.join(root, 'results')), []);
});

test('取消导入：后台线程收尾时、读取流水模板期间点取消都不提交；失败原因很长时截短仍出报告', async (t) => {
  const { make, file, root } = await setup(t);
  const inputs = await writeBaseInputs(file);
  let service = null;
  const workerFactory = (filename, options) => {
    const worker = new Worker(filename, options);
    worker.on('message', (message) => { if (message.type === 'done') service.cancel(); });
    return worker;
  };
  service = make({ workerFactory });
  assert.equal((await service.importFiles({ filePaths: inputs })).status, 'cancelled');
  assert.deepEqual(service.listData().op, []);
  assert.deepEqual(fs.readdirSync(path.join(root, 'datasets')), []);

  let release = null;
  const slow = make({ resolveFlowHeaders: () => new Promise((resolve) => { release = resolve; }) });
  const pending = slow.importFiles({ filePaths: inputs });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(slow.cancel().status, 'success');
  release(null);
  assert.equal((await pending).status, 'cancelled');
  assert.deepEqual(slow.listData().flow, []);
  assert.equal(slow.cancel().status, 'idle');

  const long = await writeSheet(file('op-long.xlsx'), OP_HEADERS, [opRow('2026-08-08', 'BU-A', '001', `${'9'.repeat(20000)}x`)]);
  const rejected = await make().importFiles({ filePaths: [long] });
  assert.equal(rejected.status, 'rejected');
  const report = await readSheet(rejected.reportPath, 4);
  assert.ok(report.rows[1][3].length < 2100, String(report.rows[1][3].length));
});

test('上次残留的临时文件删不掉时只记警告，模块照常可用', async (t) => {
  const { make, file, root, logs } = await setup(t);
  const staging = path.join(root, 'staging');
  const rmSync = fs.rmSync;
  t.mock.method(fs, 'rmSync', (target, options) => {
    if (target === staging) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return rmSync(target, options);
  });
  const service = make();
  assert.equal(service.getState().status, 'success');
  assert.ok(logs.some((entry) => entry.level === 'warning' && /临时文件暂时无法删除/.test(entry.message)));
  assert.equal((await service.importFiles({ filePaths: await writeBaseInputs(file) })).status, 'success');
});

test('v3.2.30 release 审查：导出期间目标位置出现同名文件或要替换的文件被改动时不覆盖；不能保存到模块数据目录', async (t) => {
  const { make, file, root, dir, db } = await setup(t);
  const { runExport } = require('../../../src/main-process/biz-op-check/export-task');
  const service = make();
  await service.importFiles({ filePaths: await writeBaseInputs(file) });
  const ran = await service.run({ startDate: '2026-08-08', endDate: '2026-08-10' });
  const stored = createBizOpCheckRepository(db).getResult(ran.result.id);
  const payload = (targetPath) => ({ resultPath: path.join(root, ...stored.fileRelPath.split('/')), targetPath, mode: 'full',
    startDate: '2026-08-08', endDate: '2026-08-10', sheetName: '20260808 VS 20260810' });
  // 写出过程中（safePoint）别的程序动了目标位置
  const exportWhile = (targetPath, touch) => {
    let touched = false;
    return runExport(payload(targetPath), { checkCancel: () => { if (!touched) { touched = true; touch(); } } });
  };

  const appeared = path.join(dir, 'appeared.xlsx');
  await assert.rejects(exportWhile(appeared, () => fs.writeFileSync(appeared, 'colleague')),
    (error) => error.code === 'BIZOP_TARGET_CHANGED' && /出现了同名文件/.test(error.message));
  assert.equal(fs.readFileSync(appeared, 'utf8'), 'colleague');

  // 大小不变、修改时间被改回原值（毫秒精度）的改动也不覆盖（Codex 第 2 轮 F3）
  const sameSize = path.join(dir, 'same-size.xlsx');
  fs.writeFileSync(sameSize, 'original');
  const before = fs.statSync(sameSize);
  await assert.rejects(exportWhile(sameSize, () => {
    fs.writeFileSync(sameSize, 'modified');
    fs.utimesSync(sameSize, before.atime, before.mtime);
  }), (error) => error.code === 'BIZOP_TARGET_CHANGED');
  assert.equal(fs.readFileSync(sameSize, 'utf8'), 'modified');

  // 写出期间出现指向不存在文件的链接：不当作「仍不存在」去覆盖（Codex 第 2 轮 F6）
  const canLink = (() => {
    const probe = path.join(dir, 'probe-link');
    try { fs.symlinkSync(path.join(dir, 'missing'), probe); fs.unlinkSync(probe); return true; } catch (_error) { return false; }
  })();
  if (canLink) { // 系统不允许建链接（如未开开发者模式的 Windows）时跳过
    const linkTarget = path.join(dir, 'link.xlsx');
    await assert.rejects(exportWhile(linkTarget, () => fs.symlinkSync(path.join(dir, 'missing.xlsx'), linkTarget)),
      (error) => error.code === 'BIZOP_TARGET_NOT_FILE');
    assert.equal(fs.lstatSync(linkTarget).isSymbolicLink(), true);
  }

  // 选好保存位置之后、后台线程开始写之前出现的同名文件也不覆盖（Codex 第 2 轮 F2）
  const early = path.join(dir, 'early.xlsx');
  const racing = make({ workerFactory: (filename, options) => {
    if (options.workerData.task === 'export') fs.writeFileSync(early, 'colleague');
    return new Worker(filename, options);
  } });
  const raced = await racing.exportResult({ resultId: ran.result.id, mode: 'full', targetPath: early });
  assert.equal(raced.status, 'error');
  assert.match(raced.message, /出现了同名文件/);
  assert.equal(fs.readFileSync(early, 'utf8'), 'colleague');

  const replaced = path.join(dir, 'replaced.xlsx');
  fs.writeFileSync(replaced, 'old');
  await assert.rejects(exportWhile(replaced, () => fs.writeFileSync(replaced, 'edited meanwhile')),
    (error) => error.code === 'BIZOP_TARGET_CHANGED' && /被改动或删除/.test(error.message));
  assert.equal(fs.readFileSync(replaced, 'utf8'), 'edited meanwhile');
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), []);

  // 另存为时已确认替换、写出期间没变的文件照常覆盖
  assert.equal((await service.exportResult({ resultId: ran.result.id, mode: 'full', targetPath: replaced })).status, 'success');
  assert.equal((await readSheet(replaced, 19)).rows.length, 4);

  const insideTargets = [path.join(root, 'results', 'report.xlsx'), path.join(root, 'report.xlsx')];
  // 经目录链接、或大小写不同的写法指到数据目录里，也按真实位置拦下（Codex 第 2 轮 F4）
  const alias = path.join(dir, 'reports-alias');
  if (canLink || process.platform === 'win32') { // Windows 的目录联接（junction）不需要额外权限
    fs.symlinkSync(path.join(root, 'staging'), alias, process.platform === 'win32' ? 'junction' : 'dir');
    insideTargets.push(path.join(alias, 'report.xlsx'));
  }
  if (process.platform === 'darwin' || process.platform === 'win32') {
    insideTargets.push(path.join(root.replace(/biz-op-check$/, 'BIZ-OP-CHECK'), 'Results', 'report.xlsx'));
  }
  for (const inside of insideTargets) {
    assert.deepEqual(await service.exportResult({ resultId: ran.result.id, mode: 'full', targetPath: inside }),
      { status: 'error', message: '不能保存到业务OP校验的数据目录，请另选保存位置' }, inside);
    assert.equal(fs.existsSync(inside), false);
  }

  // 正在导出时再导出：先返回忙碌，不检查（也不报）保存位置的问题（Codex 第 3 轮）
  const first = service.exportResult({ resultId: ran.result.id, mode: 'diff', targetPath: path.join(dir, 'first.xlsx') });
  for (const targetPath of [insideTargets[0], path.join(dir, 'missing-folder', 'second.xlsx')]) {
    assert.equal((await service.exportResult({ resultId: ran.result.id, mode: 'full', targetPath })).status, 'busy', targetPath);
  }
  assert.equal((await first).status, 'success');

  // 新文件名本身的大写会变成多个字符（如 ß）时照常导出：只按所在目录判断是否在数据目录内（Codex 第 3 轮）
  const { isInsideDirectory } = require('../../../src/main-process/biz-op-check/target-identity');
  for (const platform of ['win32', 'darwin', 'linux']) {
    assert.equal(isInsideDirectory(path.join(dir, 'Straße.xlsx'), root, { platform }), false, platform);
    assert.equal(isInsideDirectory(path.join(root, 'results', 'Straße.xlsx'), root, { platform }), true, platform);
  }
  const german = path.join(dir, 'Straße.xlsx');
  assert.equal((await service.exportResult({ resultId: ran.result.id, mode: 'full', targetPath: german })).status, 'success');
  assert.equal(fs.existsSync(german), true);
});

test('v3.2.30 release 审查：历史结果记下所用数据的来源原件指纹，数据被替换后仍可追溯', async (t) => {
  const { make, file, db } = await setup(t);
  const service = make();
  const inputs = await writeBaseInputs(file);
  await service.importFiles({ filePaths: inputs });
  const sha256 = (filePath) => require('node:crypto').createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  const first = await service.run({ startDate: '2026-08-08', endDate: '2026-08-10' });
  const repository = createBizOpCheckRepository(db);
  const startInput = repository.getResult(first.result.id).inputs.find((item) => item.kind === 'OP' && item.date === '2026-08-08');
  assert.deepEqual(startInput.files, [{ name: 'op-0808-a.xlsx', sha256: sha256(inputs[0]), rows: 2 }]);
  assert.equal(startInput.rowCount, 2);
  assert.match(startInput.sourceDigest, /^[0-9a-f]{64}$/);

  // 同名修订版重新导入：旧数据集被替换删除，旧结果仍记着当时那一份原件
  const revised = await writeSheet(file('op-0808-a.xlsx'), OP_HEADERS, [opRow('2026-08-08', 'BU-A', '001', '1000')]);
  assert.equal((await service.importFiles({ filePaths: [revised] })).replaced, 1);
  assert.notEqual(sha256(revised), startInput.files[0].sha256);
  const kept = repository.getResult(first.result.id).inputs.find((item) => item.kind === 'OP' && item.date === '2026-08-08');
  assert.deepEqual(kept.files, startInput.files);
});
