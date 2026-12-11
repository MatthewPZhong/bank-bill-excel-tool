'use strict';

// v3.2.25 Billflow 自动化：交换目录读写（inbox 只读、outbox 写入顺序、输入核对）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createExchangeIo } = require('../../../../src/main-process/billflow-automation/exchange-io');
const { AutomationTaskError } = require('../../../../src/main-process/billflow-automation/exchange-protocol');

const FOLDER = '2026-11-25_Citi_d55dd374_151500';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exchange-io-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'inbox'), { recursive: true });
  fs.mkdirSync(path.join(root, 'outbox'), { recursive: true });
  return { root, io: createExchangeIo() };
}

function deliver(root, folder, files = {}, { ready = true } = {}) {
  const directory = path.join(root, 'inbox', folder);
  fs.mkdirSync(directory, { recursive: true });
  Object.entries(files).forEach(([name, content]) => fs.writeFileSync(path.join(directory, name), content));
  if (ready) fs.writeFileSync(path.join(directory, 'READY'), '');
  return directory;
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function snapshot(directory) {
  return fs.readdirSync(directory).sort().map((name) => {
    const stat = fs.statSync(path.join(directory, name));
    return [name, stat.size, stat.mtimeMs];
  });
}

test('交换目录不存在时不可用；存在 inbox 文件夹才可用', (t) => {
  const { root, io } = setup(t);
  assert.equal(io.rootAvailable(root), true);
  assert.equal(io.rootAvailable(path.join(root, 'missing')), false);
  assert.deepEqual(io.listReadyFolders(path.join(root, 'missing')), []);
});

test('只列出有 READY、没有 PROCESSED 的任务文件夹，按名称排序；写到一半的投递不被读取', (t) => {
  const { root, io } = setup(t);
  deliver(root, '2026-11-26_B', { 'request.json': '{}' });
  deliver(root, '2026-11-25_A', { 'request.json': '{}' });
  deliver(root, '2026-11-25_HALF', { 'request.json': '{}' }, { ready: false });
  deliver(root, '2026-11-24_DONE', { 'request.json': '{}', PROCESSED: '' });
  fs.writeFileSync(path.join(root, 'inbox', 'stray-file.txt'), 'x');
  // READY 是文件夹而不是文件：不算就绪
  fs.mkdirSync(path.join(root, 'inbox', '2026-11-25_READYDIR', 'READY'), { recursive: true });
  assert.deepEqual(io.listReadyFolders(root), ['2026-11-25_A', '2026-11-26_B']);
});

test('READY 的修改时间用来识别同一次投递；READY 不在时返回 null', (t) => {
  const { root, io } = setup(t);
  const directory = deliver(root, FOLDER, { 'request.json': '{}' });
  const first = io.readReadyMtimeMs(root, FOLDER);
  assert.equal(Number.isInteger(first), true);
  assert.equal(io.readReadyMtimeMs(root, FOLDER), first);
  const later = new Date(Date.now() + 60000);
  fs.utimesSync(path.join(directory, 'READY'), later, later);
  assert.notEqual(io.readReadyMtimeMs(root, FOLDER), first);
  fs.rmSync(path.join(directory, 'READY'));
  assert.equal(io.readReadyMtimeMs(root, FOLDER), null);
});

test('request.json 缺失或过大时报任务错误', (t) => {
  const { root, io } = setup(t);
  deliver(root, FOLDER, {});
  assert.throws(() => io.readRequestText(root, FOLDER), (error) => (
    error instanceof AutomationTaskError && /没有 request\.json/.test(error.message)
  ));
  fs.writeFileSync(path.join(root, 'inbox', FOLDER, 'request.json'), Buffer.alloc(1024 * 1024 + 1, 0x20));
  assert.throws(() => io.readRequestText(root, FOLDER), /文件过大/);
});

test('输入文件复制到暂存目录并按副本核对大小与 SHA-256；inbox 原样不动', async (t) => {
  const { root, io } = setup(t);
  const content = Buffer.from('statement-bytes');
  const directory = deliver(root, FOLDER, { 'request.json': '{}', '1-CITI.xls': content, 'extra.txt': 'x' });
  const before = snapshot(directory);
  const target = path.join(root, 'staging', 'input');
  const staged = await io.stageInputFiles({
    root,
    folderName: FOLDER,
    files: [{ name: '1-CITI.xls', bytes: content.length, sha256: sha256(content) }],
    targetDirectory: target
  });
  assert.equal(staged.length, 1);
  assert.equal(staged[0].filePath, path.join(target, '1-CITI.xls'));
  assert.deepEqual(fs.readFileSync(staged[0].filePath), content);
  assert.deepEqual(snapshot(directory), before, 'inbox 文件未被改写');
  assert.deepEqual(io.listUnlistedInputNames(root, FOLDER, [{ name: '1-CITI.xls' }]), ['extra.txt']);
});

test('输入文件缺失、大小或 SHA-256 与 request.json 不一致时拒绝', async (t) => {
  const { root, io } = setup(t);
  const content = Buffer.from('statement-bytes');
  deliver(root, FOLDER, { 'request.json': '{}', '1-CITI.xls': content });
  const stage = (file) => io.stageInputFiles({
    root, folderName: FOLDER, files: [file], targetDirectory: path.join(root, 'staging', String(Math.random()))
  });
  await assert.rejects(stage({ name: 'missing.xls', bytes: 1, sha256: sha256(content) }), (error) => (
    error.code === 'AUTOMATION_INPUT_MISSING'
  ));
  // 文件名可能含完整账号：回执、账本、日志用的 message 只写序号，原名只进报错文件的明细
  const accountNamed = '6222020000000001-statement.xls';
  deliver(root, FOLDER, { [accountNamed]: content });
  for (const file of [
    { name: '6222020000000009-missing.xls', bytes: 1, sha256: sha256(content) },
    { name: accountNamed, bytes: content.length, sha256: 'f'.repeat(64) }
  ]) {
    await assert.rejects(stage(file), (error) => (
      /request\.json 列出的第 1 个文件/.test(error.message) && !/6222/.test(error.message)
        && error.detailLines.join('\n').includes(file.name)
    ));
  }
  await assert.rejects(stage({ name: '1-CITI.xls', bytes: content.length + 1, sha256: sha256(content) }), (error) => (
    error.code === 'AUTOMATION_INPUT_MISMATCH'
  ));
  await assert.rejects(stage({ name: '1-CITI.xls', bytes: content.length, sha256: 'f'.repeat(64) }), (error) => (
    error.code === 'AUTOMATION_INPUT_MISMATCH'
  ));
});

test('写产物：复制进 outbox 任务文件夹并返回大小与哈希；产物名不能是 result.json / DONE、不能重名或带路径', (t) => {
  const { root, io } = setup(t);
  const source = path.join(root, 'detail.xlsx');
  fs.writeFileSync(source, 'detail-content');
  const written = io.writeOutputs(root, FOLDER, [{ sourcePath: source, name: 'CITI-COMMON-2026-11-25.xlsx', billType: 'TRANSACTION', rows: 3 }]);
  assert.deepEqual(written, [{
    name: 'CITI-COMMON-2026-11-25.xlsx',
    billType: 'TRANSACTION',
    rows: 3,
    bytes: 14,
    sha256: sha256('detail-content')
  }]);
  assert.equal(fs.readFileSync(path.join(root, 'outbox', FOLDER, 'CITI-COMMON-2026-11-25.xlsx'), 'utf8'), 'detail-content');
  assert.equal(io.outputsIntact(root, FOLDER, written), true);
  for (const name of ['result.json', 'DONE', '../escape.xlsx', 'sub/a.xlsx']) {
    assert.throws(() => io.writeOutputs(root, FOLDER, [{ sourcePath: source, name }]), (error) => (
      error.code === 'AUTOMATION_OUTPUT_NAME_INVALID'
    ), name);
  }
  assert.throws(() => io.writeOutputs(root, FOLDER, [
    { sourcePath: source, name: 'a.xlsx' }, { sourcePath: source, name: 'A.XLSX' }
  ]), (error) => error.code === 'AUTOMATION_OUTPUT_NAME_INVALID');
  assert.equal(fs.existsSync(path.join(root, 'escape.xlsx')), false);
});

test('产物是否仍在：缺失、内容被改、没有记录都算不在', (t) => {
  const { root, io } = setup(t);
  const source = path.join(root, 'balance.xlsx');
  fs.writeFileSync(source, 'balance');
  const written = io.writeOutputs(root, FOLDER, [{ sourcePath: source, name: 'b.xlsx', billType: 'BALANCE', rows: 1 }]);
  assert.equal(io.outputsIntact(root, FOLDER, []), false);
  assert.equal(io.outputsIntact(root, FOLDER, written), true);
  fs.writeFileSync(path.join(root, 'outbox', FOLDER, 'b.xlsx'), 'changed');
  assert.equal(io.outputsIntact(root, FOLDER, written), false);
  fs.rmSync(path.join(root, 'outbox', FOLDER, 'b.xlsx'));
  assert.equal(io.outputsIntact(root, FOLDER, written), false);
});

test('回执：result.json 写好后才出现，成功时最后写 DONE；重写前先删旧的 DONE 与 result.json', (t) => {
  const { root, io } = setup(t);
  const directory = path.join(root, 'outbox', FOLDER);
  io.writeResult(root, FOLDER, { status: 'ok', message: '', ruleVersion: '3.2.25', files: [] }, { done: true });
  assert.deepEqual(fs.readdirSync(directory).sort(), ['DONE', 'result.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'result.json'), 'utf8')), {
    status: 'ok', message: '', ruleVersion: '3.2.25', files: []
  });
  io.writeResult(root, FOLDER, { status: 'error', message: '原因' }, { done: false });
  assert.deepEqual(fs.readdirSync(directory).sort(), ['result.json'], '失败回执没有 DONE，旧 DONE 已删除');
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'result.json'), 'utf8')).status, 'error');
});

test('让上一次的回执失效：只删 DONE 与 result.json，产物留着；文件夹不存在时无事；回执位置是文件夹时拒绝', (t) => {
  const { root, io } = setup(t);
  io.invalidateResult(root, FOLDER);
  const directory = path.join(root, 'outbox', FOLDER);
  fs.mkdirSync(directory, { recursive: true });
  for (const name of ['DONE', 'result.json', 'b.xlsx']) fs.writeFileSync(path.join(directory, name), name);
  io.invalidateResult(root, FOLDER);
  assert.deepEqual(fs.readdirSync(directory), ['b.xlsx']);
  fs.mkdirSync(path.join(directory, 'DONE'));
  assert.throws(() => io.invalidateResult(root, FOLDER), (error) => error.code === 'AUTOMATION_OUTBOX_UNSAFE');
});

test('清理 outbox：删掉旧的回执与产物；文件夹不存在时无事；里面有文件夹时拒绝', (t) => {
  const { root, io } = setup(t);
  io.clearOutbox(root, FOLDER);
  const directory = path.join(root, 'outbox', FOLDER);
  fs.mkdirSync(directory, { recursive: true });
  ['DONE', 'result.json', 'old.xlsx', 'result.json.tmp'].forEach((name) => fs.writeFileSync(path.join(directory, name), 'x'));
  io.clearOutbox(root, FOLDER);
  assert.deepEqual(fs.readdirSync(directory), []);
  fs.mkdirSync(path.join(directory, 'nested'));
  assert.throws(() => io.clearOutbox(root, FOLDER), (error) => error.code === 'AUTOMATION_OUTBOX_UNSAFE');
});

test('request.json 严格按 UTF-8 读取：不合法的字节报错（不替换成占位符后继续），开头的 BOM 去掉', (t) => {
  const { root, io } = setup(t);
  const directory = deliver(root, FOLDER, {});
  const requestPath = path.join(directory, 'request.json');
  for (const badByte of [0xff, 0xc3]) {
    fs.writeFileSync(requestPath, Buffer.concat([Buffer.from('{"taskId":"a'), Buffer.from([badByte]), Buffer.from('"}')]));
    assert.throws(() => io.readRequestText(root, FOLDER), (error) => (
      error instanceof AutomationTaskError && /不是 UTF-8 编码的文本/.test(error.message)
    ));
  }
  fs.writeFileSync(requestPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"taskId":"中文"}')]));
  assert.equal(io.readRequestText(root, FOLDER), '{"taskId":"中文"}');
});
