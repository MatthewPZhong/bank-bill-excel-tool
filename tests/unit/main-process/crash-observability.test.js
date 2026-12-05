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
  installProcessGoneMonitors,
  installProcessMonitors,
  listCrashDumps,
  pruneCrashDumps,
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

test('主进程异常只旁听：不注册 uncaughtException，记录来源、错误码与堆栈', () => {
  const processRef = fakeProcess();
  const records = [];
  const uninstall = installProcessMonitors({ processRef, appendRecord: (payload) => records.push(payload) });

  // 注册 uncaughtException 会让 Electron 不再弹默认报错框，必须保持为 0。
  assert.equal(processRef.listenerCount('uncaughtException'), 0);
  assert.equal(processRef.listenerCount('unhandledRejection'), 0);
  assert.equal(processRef.listenerCount('uncaughtExceptionMonitor'), 1);

  const error = Object.assign(new RangeError('数组长度无效'), { code: 'E_PROBE' });
  processRef.emit('uncaughtExceptionMonitor', error, 'uncaughtException');
  processRef.emit('uncaughtExceptionMonitor', new Error('拒绝'), 'unhandledRejection');
  assert.equal(records.length, 2);
  assert.equal(records[0].level, 'error');
  assert.equal(records[0].domain, 'crash');
  assert.equal(records[0].message, '主进程出现未捕获的异常');
  assert.deepEqual(records[0].details, ['来源：uncaughtException', '错误类型：RangeError', '错误代码：E_PROBE', '错误消息：数组长度无效']);
  assert.equal(records[0].stack, error.stack);
  assert.equal(records[1].message, '主进程出现未处理的 Promise 拒绝');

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
  assert.deepEqual(records[0].details, ['来源：warning', '错误消息：Error: probe']);
  assert.match(records[0].stack, /at somewhere/);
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
  const directory = tempDir(t);
  const reports = path.join(directory, 'reports');
  fs.mkdirSync(reports);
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
  const result = pruneCrashDumps(fs, directory);
  assert.deepEqual(result.removed.sort(), names.slice(0, 3).sort());
  assert.deepEqual(fs.readdirSync(reports).sort(), ['metadata', ...names.slice(3)].sort());
  assert.ok(fs.existsSync(path.join(directory, 'settings.dat')));
  // 目录不存在时不抛错
  assert.deepEqual(pruneCrashDumps(fs, path.join(directory, 'missing')), { kept: [], removed: [] });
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
  assert.match(records[0].details.join('\n'), /期间没有新增崩溃转储/);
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
