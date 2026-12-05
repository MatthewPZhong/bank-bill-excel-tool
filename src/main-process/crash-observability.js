'use strict';

// 崩溃留痕：主进程异常、渲染 / 子进程异常退出、本地崩溃转储与「上次运行未正常结束」检测。
//
// 约束：
//   - 只追加监听，不改变现有行为：主进程异常用 uncaughtExceptionMonitor（注册 uncaughtException 会吞掉
//     Electron 默认的报错弹窗）；未处理的 Promise 拒绝只旁听 warning 事件。
//   - 主进程因内存耗尽或原生崩溃退出时没有任何 JS 钩子可用，只能靠会话标记在下次启动时发现。
//   - 转储只落本地（不上传），含进程内存片段，只保留最近若干个。
//   - 全部依赖由调用方注入，本模块不直接 require electron，记录失败不得影响业务。

const path = require('node:path');

const SESSION_MARKER_FILE = 'session-marker.json';
const MAX_KEPT_CRASH_DUMPS = 5;
const CRASH_DUMP_SCAN_DEPTH = 3;
const DOMAIN = 'crash';
const UNHANDLED_REJECTION_NOTICE_PREFIX = 'Unhandled promise rejection. This error originated';

function errorSummaryLines(error) {
  if (!error || typeof error !== 'object') return [`错误：${String(error)}`];
  const lines = [];
  if (error.name) lines.push(`错误类型：${String(error.name)}`);
  if (typeof error.code === 'string' && error.code) lines.push(`错误代码：${error.code}`);
  lines.push(`错误消息：${error.message ? String(error.message) : String(error)}`);
  return lines;
}

function safeRecord(appendRecord, stderr, payload) {
  try {
    appendRecord(payload);
    return true;
  } catch (error) {
    try {
      stderr.write(`[crash-observability] 记录失败：${error && error.stack ? error.stack : String(error)}\n`);
    } catch (_error) { /* 最后兜底，不再处理 */ }
    return false;
  }
}

// 主进程异常旁听。返回卸载函数（供单测与退出清理使用）。
function installProcessMonitors({ processRef, appendRecord }) {
  const stderr = processRef.stderr;
  const onException = (error, origin) => {
    safeRecord(appendRecord, stderr, {
      level: 'error',
      source: 'main',
      domain: DOMAIN,
      message: origin === 'unhandledRejection' ? '主进程出现未处理的 Promise 拒绝' : '主进程出现未捕获的异常',
      details: [`来源：${String(origin || 'uncaughtException')}`, ...errorSummaryLines(error)],
      ...(error && error.stack ? { stack: String(error.stack) } : {})
    });
  };
  const onWarning = (warning) => {
    if (!warning || warning.name !== 'UnhandledPromiseRejectionWarning') return;
    const text = warning.message ? String(warning.message) : String(warning);
    // Node 对同一次拒绝连发两条告警：先是拒绝原因，再是固定的说明文字。只记前一条。
    if (text.startsWith(UNHANDLED_REJECTION_NOTICE_PREFIX)) return;
    safeRecord(appendRecord, stderr, {
      level: 'error',
      source: 'main',
      domain: DOMAIN,
      message: '主进程出现未处理的 Promise 拒绝',
      // 拒绝原因是 Error 时告警消息就是整段堆栈，明细只留首行，完整内容在 stack 字段。
      details: ['来源：warning', `错误消息：${text.split('\n')[0]}`],
      ...(warning.stack ? { stack: String(warning.stack) } : {})
    });
  };
  processRef.on('uncaughtExceptionMonitor', onException);
  processRef.on('warning', onWarning);
  return () => {
    processRef.removeListener('uncaughtExceptionMonitor', onException);
    processRef.removeListener('warning', onWarning);
  };
}

function goneDetailLines(details) {
  const lines = [];
  if (!details || typeof details !== 'object') return lines;
  if (details.type) lines.push(`进程类型：${String(details.type)}`);
  if (details.serviceName) lines.push(`服务：${String(details.serviceName)}`);
  if (details.name) lines.push(`名称：${String(details.name)}`);
  if (details.reason) lines.push(`原因：${String(details.reason)}`);
  if (details.exitCode !== undefined) lines.push(`退出码：${String(details.exitCode)}`);
  return lines;
}

// 渲染进程与子进程异常退出旁听；正常退出（clean-exit）不记录。
function installProcessGoneMonitors({ app, appendRecord, stderr }) {
  const record = (message, details) => {
    if (!details || details.reason === 'clean-exit') return;
    safeRecord(appendRecord, stderr, {
      level: details.reason === 'killed' ? 'warning' : 'error',
      source: 'main',
      domain: DOMAIN,
      message,
      details: goneDetailLines(details)
    });
  };
  app.on('render-process-gone', (_event, _webContents, details) => record('界面进程异常退出', details));
  app.on('child-process-gone', (_event, details) => record('子进程异常退出', details));
}

function listCrashDumps(fsImpl, directory, depth = CRASH_DUMP_SCAN_DEPTH) {
  const dumps = [];
  const visit = (current, remaining) => {
    let entries;
    try {
      entries = fsImpl.readdirSync(current, { withFileTypes: true });
    } catch (_error) {
      return;
    }
    for (const entry of entries) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (remaining > 0) visit(target, remaining - 1);
      } else if (entry.isFile() && /\.dmp$/i.test(entry.name)) {
        try {
          const stat = fsImpl.statSync(target);
          dumps.push({ filePath: target, fileName: entry.name, sizeBytes: stat.size, modifiedMs: stat.mtimeMs });
        } catch (_error) { /* 文件刚被移走，忽略 */ }
      }
    }
  };
  visit(directory, depth);
  return dumps.sort((left, right) => right.modifiedMs - left.modifiedMs);
}

// 只删除转储目录内最旧的 .dmp，保留最近 keep 个。
function pruneCrashDumps(fsImpl, directory, keep = MAX_KEPT_CRASH_DUMPS) {
  const dumps = listCrashDumps(fsImpl, directory);
  const removed = [];
  for (const dump of dumps.slice(keep)) {
    try {
      fsImpl.rmSync(dump.filePath, { force: true });
      removed.push(dump.fileName);
    } catch (_error) { /* 被占用时留到下次 */ }
  }
  return { kept: dumps.slice(0, keep), removed };
}

function startLocalCrashReporter({ crashReporter, appendRecord, stderr }) {
  try {
    crashReporter.start({ uploadToServer: false });
    return true;
  } catch (error) {
    safeRecord(appendRecord, stderr, {
      level: 'warning',
      source: 'main',
      domain: DOMAIN,
      message: '本地崩溃转储未能启用',
      details: errorSummaryLines(error)
    });
    return false;
  }
}

function readSessionMarker(fsImpl, markerPath) {
  let text;
  try {
    text = fsImpl.readFileSync(markerPath, 'utf8');
  } catch (_error) {
    return null;
  }
  try {
    const marker = JSON.parse(text);
    if (marker && typeof marker === 'object' && !Array.isArray(marker)) return marker;
  } catch (_error) { /* 内容损坏仍说明上次没有正常清理 */ }
  return { corrupted: true };
}

function formatSize(bytes) {
  const value = Number(bytes) || 0;
  return value >= 1024 * 1024 ? `${(value / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(value / 1024))} KB`;
}

// 启动时调用：上次的会话标记仍在则记录「上次运行未正常结束」，随后写入本次标记。
// 返回 { previous, clear, finish, markerPath }：
//   - finish(exitCode) 供退出事件调用，第一次调用即定结果：退出码为 0（或拿不到退出码）才清除标记；
//     非零退出（如启动失败后 app.exit(1)）保留标记并把退出码写进去，下次启动照常记录。
//   - clear() 无条件清除。两者都只动本进程写入的标记。
function beginSession({ fsImpl, userDataDirectory, crashDumpsDirectory, pid, version, appendRecord, stderr, now = () => new Date() }) {
  const markerPath = path.join(userDataDirectory, SESSION_MARKER_FILE);
  const previous = readSessionMarker(fsImpl, markerPath);
  if (previous) {
    const startedMs = Date.parse(previous.startedAt);
    const dumps = crashDumpsDirectory
      ? listCrashDumps(fsImpl, crashDumpsDirectory).filter((dump) => !Number.isFinite(startedMs) || dump.modifiedMs >= startedMs)
      : [];
    safeRecord(appendRecord, stderr, {
      level: 'error',
      source: 'main',
      domain: DOMAIN,
      message: '上次运行未正常结束',
      details: [
        ...(previous.startedAt ? [`上次启动时间：${String(previous.startedAt)}`] : []),
        ...(previous.version ? [`上次版本：${String(previous.version)}`] : []),
        ...(previous.pid ? [`上次进程号：${String(previous.pid)}`] : []),
        ...(Number.isInteger(previous.exitCode)
          ? [`上次退出码：${previous.exitCode}`, '可能原因：程序启动或运行失败后自行退出，请对照上次运行的 error 日志。']
          : ['可能原因：程序崩溃、被强制结束，或系统关机 / 注销时未等程序退出。']),
        '请对照同一天日志里最后一条「开始」而没有对应「成功 / 失败」的操作。',
        dumps.length > 0
          ? `期间新增崩溃转储 ${dumps.length} 个：${dumps.slice(0, MAX_KEPT_CRASH_DUMPS).map((dump) => `${dump.fileName}（${formatSize(dump.sizeBytes)}）`).join('、')}`
          : '期间没有新增崩溃转储。',
        ...(dumps.length > 0 ? [`转储目录：${crashDumpsDirectory}`] : [])
      ]
    });
  }
  let written = false;
  let marker = null;
  try {
    fsImpl.mkdirSync(userDataDirectory, { recursive: true });
    marker = { pid, version, startedAt: now().toISOString() };
    fsImpl.writeFileSync(markerPath, JSON.stringify(marker));
    written = true;
  } catch (error) {
    safeRecord(appendRecord, stderr, {
      level: 'warning',
      source: 'main',
      domain: DOMAIN,
      message: '会话标记未能写入，下次启动无法判断本次是否正常结束',
      details: errorSummaryLines(error)
    });
  }
  let cleared = false;
  const clear = () => {
    if (!written || cleared) return;
    cleared = true;
    try {
      const current = readSessionMarker(fsImpl, markerPath);
      // 只清除本进程写入的标记，不动其他实例的。
      if (current && current.pid === pid) fsImpl.rmSync(markerPath, { force: true });
    } catch (_error) { /* 退出阶段不再处理 */ }
  };
  const finish = (exitCode) => {
    if (!written || cleared) return;
    if (!Number.isInteger(exitCode) || exitCode === 0) {
      clear();
      return;
    }
    cleared = true;
    try {
      const current = readSessionMarker(fsImpl, markerPath);
      if (current && current.pid === pid) fsImpl.writeFileSync(markerPath, JSON.stringify({ ...marker, exitCode }));
    } catch (_error) { /* 写不进去也没关系：标记本身仍在 */ }
  };
  return { previous, clear, finish, markerPath };
}

module.exports = {
  CRASH_DUMP_SCAN_DEPTH,
  MAX_KEPT_CRASH_DUMPS,
  SESSION_MARKER_FILE,
  beginSession,
  installProcessGoneMonitors,
  installProcessMonitors,
  listCrashDumps,
  pruneCrashDumps,
  readSessionMarker,
  startLocalCrashReporter
};
