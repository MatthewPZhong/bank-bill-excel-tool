'use strict';

// 崩溃留痕：主进程异常、渲染 / 子进程异常退出、本地崩溃转储与「上次运行未正常结束」检测。
//
// 约束：
//   - 只追加监听，不改变现有行为：主进程异常用 uncaughtExceptionMonitor（注册 uncaughtException 会吞掉
//     Electron 默认的报错弹窗）；未处理的 Promise 拒绝只旁听 warning 事件。
//   - 主进程因内存耗尽或原生崩溃退出时没有任何 JS 钩子可用，只能靠会话标记在下次启动时发现。
//   - 转储只落本地（不上传），含进程内存片段，只保留最近若干个。
//   - 旁听的是整个主进程：异常消息与拒绝原因可能带导入记录、账号等业务数据，一律不写入日志。
//     只记错误类型、错误代码、消息长度与去掉消息的调用帧（函数名 + 仓库内相对位置）。
//   - 旁听回调自身不得抛错（否则会打断 Node / Electron 对原异常的默认处理）：取值与格式化全部在 try 内。
//   - 全部依赖由调用方注入，本模块不直接 require electron，记录失败不得影响业务。

const path = require('node:path');

const SESSION_MARKER_FILE = 'session-marker.json';
const MAX_KEPT_CRASH_DUMPS = 5;
const CRASH_DUMP_SCAN_DEPTH = 3;
const DOMAIN = 'crash';
const UNHANDLED_REJECTION_NOTICE_PREFIX = 'Unhandled promise rejection. This error originated';
const MAX_STACK_FRAMES = 12;
const MAX_UNREPORTED_SESSIONS = 5;

// 错误类型、错误代码只接受标识符形态的短文本。
function safeToken(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.$:-]{1,80}$/.test(value) ? value : null;
}

// 调用帧里的位置只留仓库内相对路径（去掉安装目录，其中含用户名）；认不出的位置整段省略。
function sanitizeFrameLocation(location) {
  const match = /^(.*):(\d+):(\d+)$/.exec(location);
  if (!match) return /^(?:<anonymous>|native)$/.test(location) ? location : null;
  const file = match[1].replace(/^file:\/\//, '').replace(/\\/g, '/');
  let relative;
  if (/^node:[\w/.-]+$/.test(file)) {
    relative = file;
  } else {
    const anchor = Math.max(file.lastIndexOf('/app.asar/'), file.lastIndexOf('/src/'), file.lastIndexOf('/node_modules/'));
    relative = anchor >= 0 ? file.slice(anchor + 1) : file.slice(file.lastIndexOf('/') + 1);
  }
  return /^[\w@.:/-]{1,200}$/.test(relative) ? `${relative}:${match[2]}:${match[3]}` : null;
}

// 把紧接在开头的连续调用帧行（"    at 函数 (位置)"）整理成可记录的形式；遇到第一行不是调用帧的内容即停止。
//   传入的必须是已经去掉错误消息的部分（见 errorFrameLines），本函数不负责区分正文与调用帧。
function stackFrameLines(framesText, limit = MAX_STACK_FRAMES) {
  const frames = [];
  if (typeof framesText !== 'string') return frames;
  const lines = framesText.split('\n');
  let index = 0;
  while (index < lines.length && lines[index].trim() === '') index += 1;
  for (; index < lines.length; index += 1) {
    const body = /^\s+at (.+)$/.exec(lines[index]);
    if (!body) break;
    if (frames.length >= limit) continue;
    const named = /^((?:async )?(?:new )?[\w$.<>#]+(?: \[as [\w$]+\])?) \((.+)\)$/.exec(body[1]);
    const location = sanitizeFrameLocation(named ? named[2] : body[1]);
    if (!location) continue;
    frames.push(named ? `at ${named[1]} (${location})` : `at ${location}`);
  }
  return frames;
}

// 从异常对象里取调用帧：stack 的开头是「类型: 消息」，消息可以有很多行、也可以长得像调用帧，
//   所以先按 error.message 的原文把它从 stack 里切掉，只把消息之后的部分交给 stackFrameLines。
//   在 stack 开头找不到消息原文（stack 被改写过，或消息后来被改过）时分不清正文与调用帧，不取任何帧。
function errorFrameLines(error) {
  const stack = error.stack;
  if (typeof stack !== 'string') return [];
  const message = typeof error.message === 'string' ? error.message : null;
  if (message === null) return [];
  if (message.length === 0) {
    // 没有消息：首行只有类型名（如 "Error"、"TypeError [ERR_X]"），其后才是调用帧。
    const firstBreak = stack.indexOf('\n');
    const head = firstBreak < 0 ? stack : stack.slice(0, firstBreak);
    if (firstBreak < 0 || !/^[\w$.]{1,80}(?: \[[\w$.]{1,80}\])?:?\s*$/.test(head)) return [];
    return stackFrameLines(stack.slice(firstBreak + 1));
  }
  const at = stack.indexOf(message);
  // 消息之前只应有「类型: 」这样的短前缀。
  if (at < 0 || at > 120 || stack.slice(0, at).includes('\n')) return [];
  return stackFrameLines(stack.slice(at + message.length));
}

// 异常的可记录摘要：不含消息原文。传入值可以是任何东西（含没有原型的对象），调用方须在 try 内使用。
function errorSummary(error) {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) {
    return { details: [`抛出值类型：${error === null ? 'null' : typeof error}`], frames: [] };
  }
  const details = [];
  const name = safeToken(error.name);
  const code = safeToken(error.code);
  details.push(`错误类型：${name || '未知'}`);
  if (code) details.push(`错误代码：${code}`);
  if (typeof error.message === 'string') details.push(`错误消息 ${error.message.length} 字未写入日志`);
  const frames = errorFrameLines(error);
  return { details, frames };
}

function errorSummaryLines(error) {
  try {
    return errorSummary(error).details;
  } catch (_error) {
    return ['异常信息无法读取'];
  }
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
  const record = (message, origin, read) => {
    let summary;
    try {
      summary = read();
    } catch (_error) {
      summary = { details: ['异常信息无法读取'], frames: [] };
    }
    safeRecord(appendRecord, stderr, {
      level: 'error',
      source: 'main',
      domain: DOMAIN,
      message,
      details: [`来源：${origin}`, ...summary.details],
      ...(summary.frames.length > 0 ? { stack: summary.frames.join('\n') } : {})
    });
  };
  const onException = (error, origin) => {
    try {
      const rejection = origin === 'unhandledRejection';
      record(rejection ? '主进程出现未处理的 Promise 拒绝' : '主进程出现未捕获的异常',
        rejection ? 'unhandledRejection' : 'uncaughtException', () => errorSummary(error));
    } catch (_error) { /* 旁听不得抛错 */ }
  };
  const onWarning = (warning) => {
    try {
      if (!warning || warning.name !== 'UnhandledPromiseRejectionWarning') return;
      // Node 对同一次拒绝连发两条告警：先是拒绝原因，再是固定的说明文字。只记前一条。
      if (typeof warning.message === 'string' && warning.message.startsWith(UNHANDLED_REJECTION_NOTICE_PREFIX)) return;
      // 告警消息就是拒绝原因（Error 时是它的整段 stack，否则是它转成的文本），这里拿不到原始的拒绝对象，
      //   分不清其中哪些行是消息正文、哪些是调用帧：原文与调用帧都不写，只留长度。
      record('主进程出现未处理的 Promise 拒绝', 'warning', () => ({
        details: typeof warning.message === 'string' ? [`拒绝原因 ${warning.message.length} 字未写入日志`] : [],
        frames: []
      }));
    } catch (_error) { /* 旁听不得抛错 */ }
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
    try {
      if (!details || details.reason === 'clean-exit') return;
      safeRecord(appendRecord, stderr, {
        level: details.reason === 'killed' ? 'warning' : 'error',
        source: 'main',
        domain: DOMAIN,
        message,
        details: goneDetailLines(details)
      });
    } catch (_error) { /* 旁听不得抛错 */ }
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

// 转储目录是否确实是本应用数据目录里的普通目录：自身不是符号链接 / 目录联接，解析掉路径上的链接之后仍在
//   ownerDirectory 之内。确认不了（缺少 ownerDirectory、目录不存在、取不到真实路径）一律按「不是」处理。
//   子目录里的链接不必另查：listCrashDumps 用目录项类型判断，链接既不算目录也不算文件。
function isOwnedCrashDumpDirectory(fsImpl, directory, ownerDirectory) {
  if (!directory || !ownerDirectory) return false;
  try {
    const stat = fsImpl.lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    const realOwner = fsImpl.realpathSync(ownerDirectory);
    const relative = path.relative(realOwner, fsImpl.realpathSync(directory));
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  } catch (_error) {
    return false;
  }
}

// 只删除转储目录内最旧的 .dmp，保留最近 keep 个。只在能确认转储目录属于本应用（见 isOwnedCrashDumpDirectory）时清理：
//   转储位置被指到别处（目录联接、平台把它放在共享位置）时，那里可能有其他程序的 .dmp，跳过不动。
function pruneCrashDumps(fsImpl, directory, keep = MAX_KEPT_CRASH_DUMPS, { ownerDirectory } = {}) {
  if (!isOwnedCrashDumpDirectory(fsImpl, directory, ownerDirectory)) return { kept: [], removed: [], skipped: true };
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

function sessionFacts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.corrupted === true) return { corrupted: true };
  const facts = {};
  if (Number.isInteger(value.pid)) facts.pid = value.pid;
  if (typeof value.version === 'string' && value.version.length <= 40) facts.version = value.version;
  if (typeof value.startedAt === 'string' && Number.isFinite(Date.parse(value.startedAt))) facts.startedAt = value.startedAt;
  if (Number.isInteger(value.exitCode)) facts.exitCode = value.exitCode;
  if (Object.keys(facts).length === 0) return { corrupted: true };
  // 首次发现这次异常退出时保存的转储摘要（见 attachDumpSummary）。
  if (Number.isInteger(value.dumpCount) && value.dumpCount >= 0 && Array.isArray(value.dumps)) {
    facts.dumpCount = value.dumpCount;
    facts.dumps = value.dumps
      .filter((dump) => dump && typeof dump.fileName === 'string' && /^[\w.-]{1,120}$/.test(dump.fileName) && Number.isFinite(dump.sizeBytes))
      .slice(0, MAX_KEPT_CRASH_DUMPS)
      .map((dump) => ({ fileName: dump.fileName, sizeBytes: dump.sizeBytes }));
  }
  return facts;
}

// 首次发现一次异常退出时，把「它开始之后、到现在为止」新增的转储记到这次会话名下。
//   之后补记时用这里保存的摘要，不再按时间重新筛选（否则后面会话产生的转储会被重复算到它头上）。
//   起始时间无效（标记损坏）时不归属任何转储。
function attachDumpSummary(fsImpl, crashDumpsDirectory, session, ownerDirectory) {
  const startedMs = Date.parse(session.startedAt);
  // 不属于本应用的转储位置里可能有其他程序的文件，不统计、不把它们的文件名写进日志。
  if (!Number.isFinite(startedMs) || !isOwnedCrashDumpDirectory(fsImpl, crashDumpsDirectory, ownerDirectory)) return session;
  const dumps = listCrashDumps(fsImpl, crashDumpsDirectory).filter((dump) => dump.modifiedMs >= startedMs);
  return { ...session, dumpCount: dumps.length,
    dumps: dumps.slice(0, MAX_KEPT_CRASH_DUMPS).map((dump) => ({ fileName: dump.fileName, sizeBytes: dump.sizeBytes })) };
}

// 上次留下的标记里需要报告的会话：之前几次没能写进日志的（unreported，已带当时保存的转储摘要），
//   加上上次那一次本身（cleanExit 表示上次已正常结束，文件只是为了保留尚未补记的记录）。
function sessionsToReport(fsImpl, crashDumpsDirectory, previous, ownerDirectory) {
  const sessions = [];
  if (!previous) return sessions;
  for (const item of Array.isArray(previous.unreported) ? previous.unreported : []) {
    const facts = sessionFacts(item);
    if (facts) sessions.push(facts);
  }
  if (previous.cleanExit !== true) {
    const { dumpCount: _count, dumps: _dumps, ...latest } = sessionFacts(previous) || { corrupted: true };
    sessions.push(attachDumpSummary(fsImpl, crashDumpsDirectory, latest, ownerDirectory));
  }
  return sessions.slice(-MAX_UNREPORTED_SESSIONS);
}

function unfinishedSessionRecord(crashDumpsDirectory, session) {
  const counted = Number.isInteger(session.dumpCount);
  const dumps = counted ? session.dumps : [];
  return {
    level: 'error',
    source: 'main',
    domain: DOMAIN,
    message: '上次运行未正常结束',
    details: [
      ...(session.startedAt ? [`上次启动时间：${session.startedAt}`] : []),
      ...(session.version ? [`上次版本：${session.version}`] : []),
      ...(session.pid ? [`上次进程号：${session.pid}`] : []),
      ...(Number.isInteger(session.exitCode)
        ? [`上次退出码：${session.exitCode}`, '可能原因：程序启动或运行失败后自行退出，请对照上次运行的 error 日志。']
        : ['可能原因：程序崩溃、被强制结束，或系统关机 / 注销时未等程序退出。']),
      '请对照同一天日志里最后一条「开始」而没有对应「成功 / 失败」的操作。',
      !counted
        ? '未统计崩溃转储（上次启动时间未知，或转储目录不可用、不在本应用数据目录内）。'
        : (session.dumpCount > 0
          ? `期间新增崩溃转储 ${session.dumpCount} 个：${dumps.map((dump) => `${dump.fileName}（${formatSize(dump.sizeBytes)}）`).join('、')}`
          : '期间没有新增崩溃转储。'),
      ...(counted && session.dumpCount > 0 && crashDumpsDirectory ? [`转储目录：${crashDumpsDirectory}`] : [])
    ]
  };
}

// 启动时调用：上次的会话标记仍在则记录「上次运行未正常结束」，随后写入本次标记。
// 返回 { previous, clear, finish, markerPath }：
//   - finish(exitCode) 供退出事件调用，第一次调用即定结果：退出码为 0（或拿不到退出码）按正常结束处理；
//     非零退出（如启动失败后 app.exit(1)）保留标记并把退出码写进去，下次启动照常记录。
//   - clear() 按正常结束处理。两者都只动本进程写入的标记。
//   - 「上次运行未正常结束」没能写进日志时（如日志目录暂不可写），那次会话记在本次标记的 unreported 里，
//     正常结束时文件改写为 { cleanExit, unreported } 而不删除，下次启动补记；最多保留最近 5 次。
// 标记文件的写入一律先写同目录的临时文件再替换：直接改写会先把原文件截断，写入失败或中途被结束时，
//   原来的内容（包括还没补记的 unreported）就丢了。替换失败时原文件保持不变。
function replaceMarkerFile(fsImpl, markerPath, value) {
  const temporaryPath = `${markerPath}.tmp`;
  try {
    fsImpl.writeFileSync(temporaryPath, JSON.stringify(value));
    fsImpl.renameSync(temporaryPath, markerPath);
  } catch (error) {
    try { fsImpl.rmSync(temporaryPath, { force: true }); } catch (_error) { /* 临时文件留给下次覆盖 */ }
    throw error;
  }
}

function beginSession({ fsImpl, userDataDirectory, crashDumpsDirectory, pid, version, appendRecord, stderr, now = () => new Date() }) {
  const markerPath = path.join(userDataDirectory, SESSION_MARKER_FILE);
  const previous = readSessionMarker(fsImpl, markerPath);
  const unreported = [];
  let sessions;
  try {
    sessions = sessionsToReport(fsImpl, crashDumpsDirectory, previous, userDataDirectory);
  } catch (_error) {
    sessions = [];
  }
  for (const session of sessions) {
    let recorded = false;
    try {
      recorded = safeRecord(appendRecord, stderr, unfinishedSessionRecord(crashDumpsDirectory, session));
    } catch (_error) { /* 组装记录失败同样留到下次 */ }
    if (!recorded) unreported.push(session);
  }
  let written = false;
  let marker = null;
  try {
    fsImpl.mkdirSync(userDataDirectory, { recursive: true });
    marker = { pid, version, startedAt: now().toISOString(), ...(unreported.length > 0 ? { unreported } : {}) };
    replaceMarkerFile(fsImpl, markerPath, marker);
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
  let finished = false;
  const ownsMarker = () => {
    const current = readSessionMarker(fsImpl, markerPath);
    // 只动本进程写入的标记，不动其他实例的。
    return Boolean(current && current.pid === pid);
  };
  const clear = () => {
    if (!written || finished) return;
    finished = true;
    try {
      if (!ownsMarker()) return;
      if (unreported.length > 0) replaceMarkerFile(fsImpl, markerPath, { cleanExit: true, unreported });
      else fsImpl.rmSync(markerPath, { force: true });
    } catch (_error) { /* 退出阶段不再处理 */ }
  };
  const finish = (exitCode) => {
    if (!written || finished) return;
    if (!Number.isInteger(exitCode) || exitCode === 0) {
      clear();
      return;
    }
    finished = true;
    try {
      if (ownsMarker()) replaceMarkerFile(fsImpl, markerPath, { ...marker, exitCode });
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
  isOwnedCrashDumpDirectory,
  listCrashDumps,
  pruneCrashDumps,
  errorFrameLines,
  readSessionMarker,
  stackFrameLines,
  startLocalCrashReporter
};
