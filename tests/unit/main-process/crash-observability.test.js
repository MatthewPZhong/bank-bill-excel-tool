'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  MAX_KEPT_CRASH_DUMPS,
  SESSION_MARKER_FILE,
  beginSession,
  errorFrameLines,
  isOwnedCrashDumpDirectory,
  installProcessGoneMonitors,
  installProcessMonitors,
  listCrashDumps,
  pruneCrashDumps,
  stackFrameLines,
  startLocalCrashReporter
} = require('../../../src/main-process/crash-observability');

function fakeProcess() {
  const emitter = new EventEmitter();
  const written = [];
  emitter.stderr = { write: (text) => { written.push(text); } };
  emitter.written = written;
  return emitter;
}

function tempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-observability-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('主进程异常只旁听：不注册 uncaughtException，记录来源、错误类型、错误码与调用帧，不写消息原文', () => {
  const processRef = fakeProcess();
  const records = [];
  const uninstall = installProcessMonitors({ processRef, appendRecord: (payload) => records.push(payload) });

  // 注册 uncaughtException 会让 Electron 不再弹默认报错框，必须保持为 0。
  assert.equal(processRef.listenerCount('uncaughtException'), 0);
  assert.equal(processRef.listenerCount('unhandledRejection'), 0);
  assert.equal(processRef.listenerCount('uncaughtExceptionMonitor'), 1);

  // 监听的是整个主进程：异常消息可能带账号、金额等业务数据，消息原文与 stack 首行都不得进日志。
  const secret = '账号 6222020000000001 金额 12345.67';
  const error = Object.assign(new RangeError(secret), { code: 'E_PROBE' });
  processRef.emit('uncaughtExceptionMonitor', error, 'uncaughtException');
  processRef.emit('uncaughtExceptionMonitor', new Error(secret), 'unhandledRejection');
  assert.equal(records.length, 2);
  assert.equal(records[0].level, 'error');
  assert.equal(records[0].domain, 'crash');
  assert.equal(records[0].message, '主进程出现未捕获的异常');
  assert.deepEqual(records[0].details, ['来源：uncaughtException', '错误类型：RangeError', '错误代码：E_PROBE',
    `错误消息 ${secret.length} 字未写入日志`]);
  assert.match(records[0].stack, /^at .*crash-observability\.test\.js:\d+:\d+\)?$/m, '调用帧保留测试文件里的抛出位置');
  assert.equal(records[1].message, '主进程出现未处理的 Promise 拒绝');
  const text = JSON.stringify(records);
  for (const piece of ['6222020000000001', '12345.67', '账号', os.homedir()]) {
    assert.equal(text.includes(piece), false, `日志不应包含「${piece}」`);
  }

  uninstall();
  assert.equal(processRef.listenerCount('uncaughtExceptionMonitor'), 0);
  assert.equal(processRef.listenerCount('warning'), 0);
});

test('warning 旁听只记未处理的 Promise 拒绝，其他告警不记', () => {
  const processRef = fakeProcess();
  const records = [];
  installProcessMonitors({ processRef, appendRecord: (payload) => records.push(payload) });
  processRef.emit('warning', Object.assign(new Error('SQLite is an experimental feature'), { name: 'ExperimentalWarning' }));
  assert.equal(records.length, 0);
  // Node 对同一次拒绝连发两条：先是拒绝原因（Error 时为整段堆栈），再是固定说明。只记前一条，明细只留首行。
  processRef.emit('warning', Object.assign(new Error('Error: probe\n    at somewhere (file.js:1:1)'), { name: 'UnhandledPromiseRejectionWarning' }));
  processRef.emit('warning', Object.assign(
    new Error('Unhandled promise rejection. This error originated either by throwing inside of an async function without a catch block. (rejection id: 1)'),
    { name: 'UnhandledPromiseRejectionWarning' }
  ));
  assert.equal(records.length, 1);
  assert.equal(records[0].message, '主进程出现未处理的 Promise 拒绝');
  assert.deepEqual(records[0].details, ['来源：warning', `拒绝原因 ${'Error: probe\n    at somewhere (file.js:1:1)'.length} 字未写入日志`]);
  // 告警里拿不到原始的拒绝对象，分不清正文与调用帧：调用帧也不写。
  assert.equal(records[0].stack, undefined);
  assert.equal(JSON.stringify(records).includes('probe') || JSON.stringify(records).includes('somewhere'), false, '拒绝原因的原文不写入日志');
});

test('调用帧整理：去掉安装目录，认不出的位置丢弃，遇到第一行不是调用帧的内容即停止', () => {
  const frames = [
    '    at Object.foo [as bar] (C:\\Users\\Some User\\AppData\\Local\\Programs\\app\\resources\\app.asar\\src\\main.js:10:5)',
    '    at async Promise.all (index 0)',
    '    at node:internal/process/task_queues:95:5',
    '    at /Users/someone/project/src/backend/a.js:1:2',
    '    at new Foo (file:///Users/someone/project/node_modules/exceljs/lib/a.js:3:4)',
    '    at 伪造的帧 (/tmp/x.js:1:1)',
    '    at run (/opt/tools/带空格 目录/script.js:7:7)',
    '这一行不是调用帧',
    '    at afterBreak (/Users/someone/project/src/b.js:9:9)'
  ].join('\n');
  assert.deepEqual(stackFrameLines(`\n${frames}`), [
    'at Object.foo [as bar] (src/main.js:10:5)',
    'at node:internal/process/task_queues:95:5',
    'at src/backend/a.js:1:2',
    'at new Foo (node_modules/exceljs/lib/a.js:3:4)',
    'at run (script.js:7:7)'
  ]);
  assert.deepEqual(stackFrameLines('正文\n    at f (src/a.js:1:1)'), [], '开头不是调用帧：一帧都不取');
  assert.deepEqual(stackFrameLines(undefined), []);
  assert.equal(stackFrameLines(Array.from({ length: 40 }, () => '    at f (src/a.js:1:1)').join('\n')).length, 12);
});

test('从异常里取调用帧：先按消息原文切掉正文，正文里形似调用帧的行不会被当成帧', () => {
  // 多行消息里夹着形似调用帧的行（标识符与文件名都可能是业务数据）。
  const message = '导入失败\n    at 6222020000000001 (/data/secret-account.js:1:1)\n    at customerName (/data/张三.js:2:2)';
  const real = new Error(message);
  const frames = errorFrameLines(real);
  assert.ok(frames.length > 0, '真实调用帧仍然保留');
  assert.match(frames[0], /crash-observability\.test\.js:\d+:\d+\)?$/);
  const text = frames.join('\n');
  for (const piece of ['6222020000000001', 'secret-account', 'customerName']) {
    assert.equal(text.includes(piece), false, `调用帧不应包含正文里的「${piece}」`);
  }

  // 没有消息：首行只有类型名。
  const bare = new TypeError('');
  assert.match(errorFrameLines(bare)[0], /crash-observability\.test\.js/);
  // stack 开头找不到消息原文（消息后来被改过，或 stack 被改写）：分不清正文与调用帧，一帧都不取。
  const changed = new Error('原消息\n    at leaked (/data/secret.js:1:1)');
  assert.ok(changed.stack.includes('leaked'), 'stack 在首次读取时生成，此后不随消息变化');
  changed.message = '改过的消息';
  assert.deepEqual(errorFrameLines(changed), []);
  const emptied = new Error('原消息\n    at leaked (/data/secret.js:1:1)');
  assert.ok(emptied.stack.includes('leaked'));
  emptied.message = '';
  assert.deepEqual(errorFrameLines(emptied), []);
  assert.deepEqual(errorFrameLines({ message: 'x', stack: 'at leaked (/data/secret.js:1:1)\n    at f (src/a.js:1:1)' }), []);
  assert.deepEqual(errorFrameLines({ message: 5, stack: 'Error\n    at f (src/a.js:1:1)' }), []);
  assert.deepEqual(errorFrameLines({ message: 'x' }), []);
});

test('旁听回调自身不抛错：抛出值没有原型、取属性会抛错或不是对象时只记固定摘要', () => {
  const processRef = fakeProcess();
  const records = [];
  installProcessMonitors({ processRef, appendRecord: (payload) => records.push(payload) });
  const hostile = new Proxy({}, { get() { throw new Error('getter 抛错'); } });
  for (const thrown of [Object.create(null), hostile, undefined, null, 42, '账号 6222020000000001', Symbol('s')]) {
    assert.doesNotThrow(() => processRef.emit('uncaughtExceptionMonitor', thrown, 'uncaughtException'));
    assert.doesNotThrow(() => processRef.emit('warning', thrown));
  }
  assert.equal(records.length, 7, '每个抛出值各记一条');
  assert.deepEqual(records[0].details, ['来源：uncaughtException', '错误类型：未知']);
  assert.deepEqual(records[1].details, ['来源：uncaughtException', '异常信息无法读取']);
  assert.deepEqual(records[5].details, ['来源：uncaughtException', '抛出值类型：string']);
  assert.equal(JSON.stringify(records).includes('6222020000000001'), false);
});

test('记录函数自身抛错时不外抛，只写 stderr', () => {
  const processRef = fakeProcess();
  installProcessMonitors({ processRef, appendRecord: () => { throw new Error('磁盘已满'); } });
  assert.doesNotThrow(() => processRef.emit('uncaughtExceptionMonitor', new Error('原始异常'), 'uncaughtException'));
  assert.equal(processRef.written.length, 1);
  assert.match(processRef.written[0], /磁盘已满/);
});

test('渲染 / 子进程退出：正常退出不记，被结束记 warning，其余记 error', () => {
  const app = new EventEmitter();
  const records = [];
  installProcessGoneMonitors({ app, appendRecord: (payload) => records.push(payload), stderr: { write() {} } });
  app.emit('child-process-gone', {}, { type: 'Utility', reason: 'clean-exit', exitCode: 0 });
  app.emit('render-process-gone', {}, {}, { reason: 'clean-exit', exitCode: 0 });
  assert.equal(records.length, 0);

  app.emit('render-process-gone', {}, {}, { reason: 'oom', exitCode: -536870904 });
  app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 5, name: 'gpu' });
  app.emit('child-process-gone', {}, { type: 'Utility', reason: 'killed', exitCode: 9, serviceName: 'node.mojom.NodeService' });
  assert.deepEqual(records.map((record) => [record.level, record.message]), [
    ['error', '界面进程异常退出'], ['error', '子进程异常退出'], ['warning', '子进程异常退出']
  ]);
  assert.deepEqual(records[0].details, ['原因：oom', '退出码：-536870904']);
  assert.deepEqual(records[1].details, ['进程类型：GPU', '名称：gpu', '原因：crashed', '退出码：5']);
});

test('本地转储：只以不上传的方式启用，启用失败只记 warning', () => {
  const calls = [];
  assert.equal(startLocalCrashReporter({ crashReporter: { start: (options) => calls.push(options) },
    appendRecord: () => assert.fail('成功时不应写日志'), stderr: { write() {} } }), true);
  assert.deepEqual(calls, [{ uploadToServer: false }]);

  const records = [];
  assert.equal(startLocalCrashReporter({ crashReporter: { start: () => { throw new Error('不支持'); } },
    appendRecord: (payload) => records.push(payload), stderr: { write() {} } }), false);
  assert.equal(records[0].level, 'warning');
  assert.equal(records[0].message, '本地崩溃转储未能启用');
});

test('转储清理只删转储目录内最旧的 .dmp，保留最近若干个，其他文件不动', (t) => {
  const userData = tempDir(t);
  const directory = path.join(userData, 'Crashpad');
  const reports = path.join(directory, 'reports');
  fs.mkdirSync(reports, { recursive: true });
  const names = [];
  for (let index = 0; index < MAX_KEPT_CRASH_DUMPS + 3; index += 1) {
    const name = `dump-${index}.dmp`;
    const filePath = path.join(reports, name);
    fs.writeFileSync(filePath, 'x'.repeat(index + 1));
    // 序号越大越新
    fs.utimesSync(filePath, new Date(2026, 0, 1 + index), new Date(2026, 0, 1 + index));
    names.push(name);
  }
  fs.writeFileSync(path.join(reports, 'metadata'), 'keep');
  fs.writeFileSync(path.join(directory, 'settings.dat'), 'keep');

  assert.equal(listCrashDumps(fs, directory).length, MAX_KEPT_CRASH_DUMPS + 3);
  // 不说明数据目录时无法确认转储目录属于本应用：不清理。
  assert.deepEqual(pruneCrashDumps(fs, directory), { kept: [], removed: [], skipped: true });
  assert.equal(listCrashDumps(fs, directory).length, MAX_KEPT_CRASH_DUMPS + 3);
  const result = pruneCrashDumps(fs, directory, undefined, { ownerDirectory: userData });
  assert.equal(result.skipped, undefined);
  assert.deepEqual(result.removed.sort(), names.slice(0, 3).sort());
  assert.deepEqual(fs.readdirSync(reports).sort(), ['metadata', ...names.slice(3)].sort());
  assert.ok(fs.existsSync(path.join(directory, 'settings.dat')));
  // 目录不存在时不抛错
  assert.deepEqual(pruneCrashDumps(fs, path.join(directory, 'missing'), undefined, { ownerDirectory: userData }), { kept: [], removed: [], skipped: true });
});

test('转储目录不在本应用数据目录内（链接到别处、位于别处）时不清理、不统计，那里的其他转储原样保留', (t) => {
  const userData = tempDir(t);
  const elsewhere = tempDir(t);
  const foreign = [];
  for (let index = 0; index < MAX_KEPT_CRASH_DUMPS + 4; index += 1) {
    const filePath = path.join(elsewhere, `other-program-${index}.dmp`);
    fs.writeFileSync(filePath, 'x');
    fs.utimesSync(filePath, new Date(2026, 11, 1 + index), new Date(2026, 11, 1 + index));
    foreign.push(path.basename(filePath));
  }
  const linked = path.join(userData, 'Crashpad');
  fs.symlinkSync(elsewhere, linked, process.platform === 'win32' ? 'junction' : 'dir');

  assert.equal(isOwnedCrashDumpDirectory(fs, linked, userData), false, '转储目录本身是链接');
  assert.equal(isOwnedCrashDumpDirectory(fs, elsewhere, userData), false, '转储目录在数据目录之外');
  assert.equal(isOwnedCrashDumpDirectory(fs, userData, userData), false, '数据目录本身不算');
  assert.equal(isOwnedCrashDumpDirectory(fs, path.join(userData, 'missing'), userData), false);
  // 上一级是链接、解析后落在数据目录之外。
  const outerLink = path.join(userData, 'link-parent');
  fs.mkdirSync(path.join(elsewhere, 'nested'));
  fs.symlinkSync(elsewhere, outerLink, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(isOwnedCrashDumpDirectory(fs, path.join(outerLink, 'nested'), userData), false);
  fs.rmSync(outerLink, { force: true });
  // 数据目录自己经由链接访问（用户把数据目录迁到别的盘）时，里面的普通目录仍算本应用的。
  const realData = tempDir(t);
  fs.mkdirSync(path.join(realData, 'Crashpad'));
  const dataLink = path.join(tempDir(t), 'data-link');
  fs.symlinkSync(realData, dataLink, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(isOwnedCrashDumpDirectory(fs, path.join(dataLink, 'Crashpad'), dataLink), true);

  for (const directory of [linked, elsewhere]) {
    assert.deepEqual(pruneCrashDumps(fs, directory, undefined, { ownerDirectory: userData }), { kept: [], removed: [], skipped: true });
  }
  assert.deepEqual(fs.readdirSync(elsewhere).filter((name) => name.endsWith('.dmp')).sort(), foreign.sort());

  // 上次异常退出的记录里也不把别处的转储文件名写进日志。
  const records = [];
  const base = { fsImpl: fs, userDataDirectory: userData, crashDumpsDirectory: linked, version: 'v', stderr: { write() {} },
    appendRecord: (record) => records.push(record) };
  beginSession({ ...base, pid: 1, now: () => new Date('2026-11-01T00:00:00.000Z') });
  beginSession({ ...base, pid: 2, now: () => new Date('2026-12-20T00:00:00.000Z') });
  assert.equal(records.length, 1);
  const text = records[0].details.join('\n');
  assert.match(text, /未统计崩溃转储/);
  assert.equal(text.includes('other-program'), false);
});

test('会话标记的每次写入都先写临时文件再替换：写入失败时原标记（含尚未补记的记录）保持不变', (t) => {
  const userData = tempDir(t);
  const markerPath = path.join(userData, SESSION_MARKER_FILE);
  const written = [];
  let failWrites = false;
  const fsImpl = {
    ...fs,
    writeFileSync(target, ...rest) {
      written.push(target);
      if (failWrites) {
        // 模拟写到一半失败：目标文件已被截断成半截内容。
        fs.writeFileSync(target, '{"pid":');
        throw Object.assign(new Error('磁盘已满'), { code: 'ENOSPC' });
      }
      return fs.writeFileSync(target, ...rest);
    }
  };
  let logWritable = false;
  const base = { fsImpl, userDataDirectory: userData, crashDumpsDirectory: null, version: 'v', stderr: { write() {} },
    appendRecord: () => { if (!logWritable) throw new Error('日志目录不可写'); } };
  // 会话 1 异常退出；会话 2 发现它但日志写不进去，记在自己的标记里。
  beginSession({ ...base, pid: 1, now: () => new Date('2026-12-01T00:00:00.000Z') });
  const second = beginSession({ ...base, pid: 2, now: () => new Date('2026-12-02T00:00:00.000Z') });
  const before = fs.readFileSync(markerPath, 'utf8');
  assert.equal(JSON.parse(before).unreported.length, 1);
  assert.ok(written.length >= 2 && written.every((target) => target !== markerPath), '不直接改写标记文件');

  // 退出时改写标记失败：原内容一个字节都不变，临时文件不留下。
  failWrites = true;
  second.finish(3);
  assert.equal(fs.readFileSync(markerPath, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(userData), [SESSION_MARKER_FILE]);

  // 正常结束时的改写同样如此。
  const third = beginSession({ ...base, pid: 2, now: () => new Date('2026-12-02T00:00:00.000Z') });
  assert.equal(fs.readFileSync(markerPath, 'utf8'), before, '启动时写入失败不破坏上次的标记');
  third.clear();
  assert.equal(fs.readFileSync(markerPath, 'utf8'), before);

  // 恢复后：下次启动照常补记两次异常退出。
  failWrites = false;
  logWritable = true;
  const records = [];
  beginSession({ ...base, pid: 4, appendRecord: (record) => records.push(record), now: () => new Date('2026-12-03T00:00:00.000Z') });
  assert.deepEqual(records.map((record) => /上次进程号：(\d+)/.exec(record.details.join('\n'))[1]), ['1', '2']);
});

test('会话标记：首次启动不报；正常结束后清除；未清除时下次启动记录并列出期间新增的转储', (t) => {
  const userData = tempDir(t);
  const dumps = path.join(userData, 'Crashpad');
  fs.mkdirSync(path.join(dumps, 'reports'), { recursive: true });
  const records = [];
  const base = { fsImpl: fs, userDataDirectory: userData, crashDumpsDirectory: dumps,
    appendRecord: (payload) => records.push(payload), stderr: { write() {} } };
  const markerPath = path.join(userData, SESSION_MARKER_FILE);

  // 首次启动：没有上次标记
  const first = beginSession({ ...base, pid: 101, version: '3.2.26', now: () => new Date('2026-12-01T01:00:00.000Z') });
  assert.equal(first.previous, null);
  assert.equal(records.length, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(markerPath, 'utf8')), { pid: 101, version: '3.2.26', startedAt: '2026-12-01T01:00:00.000Z' });

  // 正常结束：清除
  first.clear();
  assert.equal(fs.existsSync(markerPath), false);

  // 第二次启动后没有清除（模拟崩溃），期间产生一个新转储，另有一个更早的旧转储
  beginSession({ ...base, pid: 202, version: '3.2.26', now: () => new Date('2026-12-02T01:00:00.000Z') });
  assert.equal(records.length, 0);
  const oldDump = path.join(dumps, 'reports', 'old.dmp');
  const newDump = path.join(dumps, 'reports', 'new.dmp');
  fs.writeFileSync(oldDump, 'old');
  fs.utimesSync(oldDump, new Date('2026-11-30T00:00:00.000Z'), new Date('2026-11-30T00:00:00.000Z'));
  fs.writeFileSync(newDump, 'n'.repeat(4096));
  fs.utimesSync(newDump, new Date('2026-12-02T02:00:00.000Z'), new Date('2026-12-02T02:00:00.000Z'));

  const third = beginSession({ ...base, pid: 303, version: '3.2.26', now: () => new Date('2026-12-03T01:00:00.000Z') });
  assert.equal(third.previous.pid, 202);
  assert.equal(records.length, 1);
  assert.equal(records[0].level, 'error');
  assert.equal(records[0].message, '上次运行未正常结束');
  const text = records[0].details.join('\n');
  assert.match(text, /上次启动时间：2026-12-02T01:00:00\.000Z/);
  assert.match(text, /上次进程号：202/);
  assert.match(text, /期间新增崩溃转储 1 个：new\.dmp（4 KB）/);
  assert.doesNotMatch(text, /old\.dmp/);
  // 标记已换成本次的
  assert.equal(JSON.parse(fs.readFileSync(markerPath, 'utf8')).pid, 303);
});

test('会话标记：只清除本进程写入的标记；内容损坏也视为未正常结束', (t) => {
  const userData = tempDir(t);
  const records = [];
  const base = { fsImpl: fs, userDataDirectory: userData, crashDumpsDirectory: path.join(userData, 'none'),
    appendRecord: (payload) => records.push(payload), stderr: { write() {} } };
  const markerPath = path.join(userData, SESSION_MARKER_FILE);

  const mine = beginSession({ ...base, pid: 1, version: 'v' });
  // 另一个实例随后写入了自己的标记
  fs.writeFileSync(markerPath, JSON.stringify({ pid: 2, version: 'v', startedAt: new Date().toISOString() }));
  mine.clear();
  assert.equal(JSON.parse(fs.readFileSync(markerPath, 'utf8')).pid, 2);

  fs.writeFileSync(markerPath, '{损坏');
  records.length = 0;
  const next = beginSession({ ...base, pid: 3, version: 'v' });
  assert.deepEqual(next.previous, { corrupted: true });
  assert.equal(records[0].message, '上次运行未正常结束');
  // 标记损坏时不知道上次何时启动，不把任何转储算到它头上。
  assert.match(records[0].details.join('\n'), /未统计崩溃转储/);
});

test('补记异常退出时用首次发现时保存的转储摘要：后面会话产生的转储不重复算到前面的会话头上', (t) => {
  const userData = tempDir(t);
  const dumps = path.join(userData, 'Crashpad');
  fs.mkdirSync(dumps, { recursive: true });
  const markerPath = path.join(userData, SESSION_MARKER_FILE);
  const records = [];
  let logWritable = false;
  const base = { fsImpl: fs, userDataDirectory: userData, crashDumpsDirectory: dumps, stderr: { write() {} },
    appendRecord: (record) => { if (!logWritable) throw new Error('日志目录不可写'); records.push(record); } };
  const writeDump = (name, iso) => {
    fs.writeFileSync(path.join(dumps, name), 'd'.repeat(2048));
    fs.utimesSync(path.join(dumps, name), new Date(iso), new Date(iso));
  };
  // 会话 A：崩溃，期间产生 a.dmp。
  beginSession({ ...base, pid: 1, version: 'v', now: () => new Date('2026-12-01T01:00:00.000Z') });
  writeDump('a.dmp', '2026-12-01T02:00:00.000Z');
  // 会话 B：启动时发现 A，但日志写不进去；B 自己也崩溃，期间产生 b.dmp。
  beginSession({ ...base, pid: 2, version: 'v', now: () => new Date('2026-12-02T01:00:00.000Z') });
  assert.deepEqual(JSON.parse(fs.readFileSync(markerPath, 'utf8')).unreported,
    [{ pid: 1, version: 'v', startedAt: '2026-12-01T01:00:00.000Z', dumpCount: 1, dumps: [{ fileName: 'a.dmp', sizeBytes: 2048 }] }]);
  writeDump('b.dmp', '2026-12-02T02:00:00.000Z');
  // 会话 C：日志恢复，补记 A 与 B。
  logWritable = true;
  beginSession({ ...base, pid: 3, version: 'v', now: () => new Date('2026-12-03T01:00:00.000Z') });
  assert.equal(records.length, 2);
  const [a, b] = records.map((record) => record.details.join('\n'));
  assert.match(a, /上次进程号：1/);
  assert.match(a, /期间新增崩溃转储 1 个：a\.dmp（2 KB）/);
  assert.doesNotMatch(a, /b\.dmp/, '会话 B 期间的转储不算到会话 A 头上');
  assert.match(b, /上次进程号：2/);
  assert.match(b, /期间新增崩溃转储 1 个：b\.dmp（2 KB）/);
  assert.doesNotMatch(b, /a\.dmp/);
});

test('finish：退出码 0 或拿不到退出码时清除标记；非零退出保留并记下退出码，下次启动照常记录', (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-session-finish-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const records = [];
  const base = { fsImpl: fs, userDataDirectory: userData, crashDumpsDirectory: null,
    appendRecord: (record) => records.push(record), stderr: { write() {} } };
  const markerPath = path.join(userData, SESSION_MARKER_FILE);

  const clean = beginSession({ ...base, pid: 11, version: 'v' });
  clean.finish(0);
  assert.equal(fs.existsSync(markerPath), false, '退出码 0：标记被清除');

  const unknown = beginSession({ ...base, pid: 12, version: 'v' });
  unknown.finish(undefined);
  assert.equal(fs.existsSync(markerPath), false, '拿不到退出码：按正常退出处理');
  assert.equal(records.length, 0);

  // 启动失败后 app.exit(1)：quit 与 exit 先后触发，以先到的退出码为准，后到的 0 不得把标记清掉。
  const failed = beginSession({ ...base, pid: 13, version: 'v', now: () => new Date('2026-12-04T01:00:00.000Z') });
  failed.finish(1);
  failed.finish(0);
  assert.deepEqual(JSON.parse(fs.readFileSync(markerPath, 'utf8')),
    { pid: 13, version: 'v', startedAt: '2026-12-04T01:00:00.000Z', exitCode: 1 });

  const next = beginSession({ ...base, pid: 14, version: 'v' });
  assert.equal(records.length, 1);
  assert.equal(records[0].message, '上次运行未正常结束');
  assert.ok(records[0].details.includes('上次退出码：1'), records[0].details.join('\n'));
  assert.equal(records[0].details.some((line) => line.includes('被强制结束')), false, '有退出码时不再猜测是崩溃');
  next.finish(0);
  assert.equal(fs.existsSync(markerPath), false);
});

test('finish 非零退出：标记已被其他实例改写时不覆盖', (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-session-finish-other-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const base = { fsImpl: fs, userDataDirectory: userData, crashDumpsDirectory: null,
    appendRecord: () => {}, stderr: { write() {} } };
  const markerPath = path.join(userData, SESSION_MARKER_FILE);
  const mine = beginSession({ ...base, pid: 21, version: 'v' });
  const foreign = JSON.stringify({ pid: 22, version: 'v', startedAt: '2026-12-04T02:00:00.000Z' });
  fs.writeFileSync(markerPath, foreign);
  mine.finish(3);
  assert.equal(fs.readFileSync(markerPath, 'utf8'), foreign);
});

test('「上次运行未正常结束」没写进日志：那次会话留在标记里，正常结束也不丢，日志恢复后补记一次', (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-session-unreported-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const markerPath = path.join(userData, SESSION_MARKER_FILE);
  const records = [];
  let logWritable = true;
  const base = { fsImpl: fs, userDataDirectory: userData, crashDumpsDirectory: null, stderr: { write() {} },
    appendRecord: (record) => { if (!logWritable) throw new Error('日志目录不可写'); records.push(record); } };

  // 第 1 次：以退出码 3 结束。
  beginSession({ ...base, pid: 1, version: 'v1', now: () => new Date('2026-12-01T01:00:00.000Z') }).finish(3);
  // 第 2 次：日志写不进去，正常结束。
  logWritable = false;
  const second = beginSession({ ...base, pid: 2, version: 'v2', now: () => new Date('2026-12-02T01:00:00.000Z') });
  assert.equal(records.length, 0);
  second.finish(0);
  assert.deepEqual(JSON.parse(fs.readFileSync(markerPath, 'utf8')), { cleanExit: true,
    unreported: [{ pid: 1, version: 'v1', startedAt: '2026-12-01T01:00:00.000Z', exitCode: 3 }] }, '正常结束后仍保留待补记的会话');
  // 第 3 次：日志仍写不进去，这次被强制结束（不调用 finish）。
  beginSession({ ...base, pid: 3, version: 'v3', now: () => new Date('2026-12-03T01:00:00.000Z') });
  // 第 4 次：日志恢复，补记第 1 次与第 3 次，第 2 次（正常结束）不记。
  logWritable = true;
  const fourth = beginSession({ ...base, pid: 4, version: 'v4', now: () => new Date('2026-12-04T01:00:00.000Z') });
  assert.deepEqual(records.map((record) => record.message), ['上次运行未正常结束', '上次运行未正常结束']);
  assert.ok(records[0].details.includes('上次进程号：1') && records[0].details.includes('上次退出码：3'), records[0].details.join('\n'));
  assert.ok(records[1].details.includes('上次进程号：3'), records[1].details.join('\n'));
  assert.equal(records[1].details.some((line) => line.startsWith('上次退出码')), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(markerPath, 'utf8')), { pid: 4, version: 'v4', startedAt: '2026-12-04T01:00:00.000Z' });
  fourth.finish(0);
  assert.equal(fs.existsSync(markerPath), false, '补记完成后正常结束：标记删除');
  beginSession({ ...base, pid: 5, version: 'v5' }).clear();
  assert.equal(records.length, 2, '不重复补记');
});

test('待补记的会话最多保留最近 5 次，标记里的非法内容不进日志', (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-session-cap-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const markerPath = path.join(userData, SESSION_MARKER_FILE);
  const base = { fsImpl: fs, userDataDirectory: userData, crashDumpsDirectory: null, stderr: { write() {} } };
  for (let pid = 1; pid <= 8; pid += 1) {
    beginSession({ ...base, pid, version: 'v', appendRecord: () => { throw new Error('不可写'); } });
  }
  const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  assert.deepEqual(marker.unreported.map((item) => item.pid), [3, 4, 5, 6, 7]);

  fs.writeFileSync(markerPath, JSON.stringify({ pid: '账号 6222020000000001', version: { a: 1 }, startedAt: '不是时间',
    unreported: ['文本', { pid: 9, version: 'v', startedAt: '2026-12-01T00:00:00.000Z', extra: '敏感内容' }] }));
  const records = [];
  beginSession({ ...base, pid: 10, version: 'v', appendRecord: (record) => records.push(record) });
  assert.equal(records.length, 2);
  const text = JSON.stringify(records);
  assert.equal(text.includes('6222020000000001') || text.includes('敏感内容') || text.includes('不是时间'), false, text);
});

test('会话标记写入失败只记 warning，clear 不抛错', (t) => {
  const userData = tempDir(t);
  const records = [];
  const failingFs = { ...fs, writeFileSync: () => { throw Object.assign(new Error('只读'), { code: 'EROFS' }); } };
  const session = beginSession({ fsImpl: failingFs, userDataDirectory: userData, crashDumpsDirectory: null, pid: 9, version: 'v',
    appendRecord: (payload) => records.push(payload), stderr: { write() {} } });
  assert.equal(records.length, 1);
  assert.equal(records[0].level, 'warning');
  assert.match(records[0].details.join('\n'), /错误代码：EROFS/);
  assert.doesNotThrow(() => session.clear());
});
