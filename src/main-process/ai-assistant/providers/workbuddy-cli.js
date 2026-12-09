'use strict';

// AI助手接入一：WorkBuddy 命令行（v3.2.26，spec §4.5）。
//   每轮对话起一个 `codebuddy -p` 子进程，提示词走 stdin，逐行读 stream-json。
//   - 仅聊天：固定带 `--tools ""`（禁用全部内置工具）与 `--strict-mcp-config`（不加载任何 MCP），
//     不传任何放权参数（-y / --permission-mode / --allowedTools 等）。
//   - 工作目录是专用空目录，不是安装目录（会锁住升级）也不是文档目录（里面有业务文件）。
//   - 子进程按仓库规则走内存准入（memoryCarrierAdmission）；登记只在进程 exit 时释放，
//     所以启动前必须确认可执行文件存在——找不到时进程只报 error 不报 exit。
//   - 模型 ID、会话 ID 进入命令行参数前已按严格字符集校验（settings.js）。
//   真实 WorkBuddy 联调尚未做（spec §8）：流式事件格式、.cmd 垫片启动方式以实测为准。

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile, execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { memoryCarrierAdmission } = require('../../memory-activity');
const { createNdjsonParser, createWorkbuddyStreamInterpreter } = require('../stream-parsers');
const { isValidModelId, isValidSessionId } = require('../settings');

const TURN_TIMEOUT_MS = 120000;
const KILL_RETRY_MS = 500;
// 已要求结束、直接启动的进程也已退出，但输出管道还被它派生的进程占着时，最多再等这么久就收尾
const CLOSE_GRACE_MS = 1000;
const MAX_STDERR_BYTES = 8192;
const CLI_NAMES = Object.freeze(['codebuddy', 'cbc']);
const NO_TOOLS_SETTINGS = JSON.stringify({ disableAllHooks: true });

class AssistantProviderError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AssistantProviderError';
    this.code = code;
  }
}

function buildWorkbuddyArgs({ model, sessionId }) {
  if (!isValidModelId(model)) throw new AssistantProviderError('MODEL_REQUIRED', '尚未设置默认模型，请在 设置 → AI设置 → AI助手 中填写');
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--include-partial-messages',
    '--tools', '',
    '--strict-mcp-config',
    '--settings', NO_TOOLS_SETTINGS,
    '--model', model
  ];
  if (sessionId) {
    if (!isValidSessionId(sessionId)) throw new AssistantProviderError('SESSION_INVALID', '指定会话的 ID 无效，请在 AI设置 中重新填写或新建会话');
    args.push('--resume', sessionId);
  }
  return args;
}

function isFile(candidate, fsImpl) {
  try {
    return fsImpl.statSync(candidate).isFile();
  } catch (_error) {
    return false;
  }
}

function findOnPath(names, { env, platform, fsImpl }) {
  const pathValue = String((env && (env.PATH || env.Path || env.path)) || '');
  const separator = platform === 'win32' ? ';' : ':';
  const extensions = platform === 'win32' ? ['.exe', '.cmd'] : [''];
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  for (const directory of pathValue.split(separator).map((item) => item.trim().replace(/^"|"$/g, '')).filter(Boolean)) {
    for (const name of names) {
      for (const extension of extensions) {
        const candidate = pathApi.join(directory, `${name}${extension}`);
        if (isFile(candidate, fsImpl)) return candidate;
      }
    }
  }
  return '';
}

// npm 在 Windows 上为命令行生成的 .cmd 垫片形如：
//   ... "%_prog%"  "%dp0%\node_modules\@tencent-ai\codebuddy-code\bin\codebuddy" %*
// Node 不允许不经 shell 直接 spawn .cmd，这里取出垫片指向的脚本，改用 node 直接运行。
function parseCmdShimTarget(shimPath, content) {
  const pattern = /"%(?:~dp0|dp0%)\\([^"]+)"\s+%\*/g;
  let match;
  let target = '';
  while ((match = pattern.exec(String(content || ''))) !== null) target = match[1];
  if (!target) return '';
  return path.win32.resolve(path.win32.dirname(shimPath), target);
}

function resolveCliCommand({ configuredPath, env, platform, fsImpl = fs }) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  let located = '';
  if (configuredPath) {
    if (!pathApi.isAbsolute(configuredPath) || !isFile(configuredPath, fsImpl)) {
      throw new AssistantProviderError('CLI_NOT_FOUND', 'AI设置 中填写的 WorkBuddy 命令行路径不存在');
    }
    located = configuredPath;
  } else {
    located = findOnPath(CLI_NAMES, { env, platform, fsImpl });
    if (!located) {
      throw new AssistantProviderError('CLI_NOT_FOUND', '未找到 WorkBuddy 命令行（codebuddy），请先安装，或在 AI设置 中填写命令行路径');
    }
  }
  if (platform !== 'win32' || /\.exe$/i.test(located)) {
    return { command: located, prefixArgs: [] };
  }
  // Windows 上只有 .exe 能直接启动：.cmd / .bat 垫片取其指向的入口，其余（手填的脚本入口）交给 node 运行
  let script = located;
  if (/\.(cmd|bat)$/i.test(located)) {
    try {
      script = parseCmdShimTarget(located, fsImpl.readFileSync(located, 'utf8'));
    } catch (_error) {
      script = '';
    }
    if (!script || !isFile(script, fsImpl)) {
      throw new AssistantProviderError('CLI_SHIM_UNSUPPORTED', '无法直接启动该 WorkBuddy 命令行，请在 AI设置 中填写 codebuddy 的 .exe 或脚本入口路径');
    }
    if (/\.exe$/i.test(script)) return { command: script, prefixArgs: [] };
  }
  const besideShim = path.win32.join(path.win32.dirname(located), 'node.exe');
  const node = isFile(besideShim, fsImpl) ? besideShim : findOnPath(['node'], { env, platform, fsImpl });
  if (!node) {
    throw new AssistantProviderError('CLI_NODE_MISSING', '未找到运行 WorkBuddy 命令行所需的 node，请在 AI设置 中填写命令行路径');
  }
  return { command: node, prefixArgs: [script] };
}

// 结束命令行连同它派生的所有进程：配置的命令行可能只是个启动器，真正干活的是它的子进程。
//   - POSIX：命令行以独立进程组启动（见 spawn 的 detached），对整个组发信号。
//   - Windows：taskkill /T /F 结束进程树（没有温和方式）；sync 用于应用退出——必须在本进程结束前做完。
//     taskkill 是系统自带的小工具，瞬时结束，不作为内存载体登记。
//   - Windows、直接进程已经退出（orphanedSince 给出本轮启动的时刻）：taskkill 按已不存在的 PID 找不到进程树。
//     系统不会把它派生的进程改挂到别处，它们的父进程号仍是这个 PID——用系统自带的 PowerShell 按父进程号逐层找出并结束。
//     只认本轮启动之后创建的进程；这个 PID 已被别的程序复用时什么都不做。未实机验证（B215）。
function buildOrphanCleanupScript(pid, orphanedSince) {
  return [
    "$ErrorActionPreference='SilentlyContinue'",
    `$root=${pid}`,
    `$since=[DateTimeOffset]::FromUnixTimeMilliseconds(${Math.trunc(orphanedSince)}).UtcDateTime`,
    'if(Get-Process -Id $root){exit 0}',
    '$all=@(Get-CimInstance Win32_Process)',
    '$seen=@{}',
    'function StopTree($parent){foreach($p in $all){if($p.ParentProcessId -eq $parent -and -not $seen.ContainsKey([string]$p.ProcessId) -and $p.CreationDate.ToUniversalTime() -ge $since){$seen[[string]$p.ProcessId]=$true;StopTree $p.ProcessId;Stop-Process -Id $p.ProcessId -Force}}}',
    'StopTree $root'
  ].join(';');
}

function terminateProcessTree({
  child, platform, env, force = false, sync = false, orphanedSince = null,
  processKill = process.kill.bind(process), execFileImpl = execFile, execFileSyncImpl = execFileSync
}) {
  const pid = child && child.pid;
  if (!Number.isInteger(pid) || pid <= 0) return;
  const killDirect = (signal) => {
    try { child.kill(signal); } catch (_error) { /* 进程可能刚好退出 */ }
  };
  if (platform === 'win32' && Number.isFinite(orphanedSince)) {
    const root = String((env && (env.SystemRoot || env.SYSTEMROOT || env.windir)) || 'C:\\Windows');
    const powershell = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const args = ['-NoProfile', '-NonInteractive', '-Command', buildOrphanCleanupScript(pid, orphanedSince)];
    try {
      if (sync) execFileSyncImpl(powershell, args, { windowsHide: true, stdio: 'ignore', timeout: 8000 });
      else execFileImpl(powershell, args, { windowsHide: true, timeout: 8000 }, () => { /* 尽力而为 */ });
    } catch (_error) {
      // 尽力而为：结束不了时内存登记保留到那些进程自己退出
    }
    return;
  }
  if (platform === 'win32') {
    const systemRoot = String((env && (env.SystemRoot || env.SYSTEMROOT || env.windir)) || 'C:\\Windows');
    const taskkill = path.win32.join(systemRoot, 'System32', 'taskkill.exe');
    const args = ['/PID', String(pid), '/T', '/F'];
    try {
      if (sync) execFileSyncImpl(taskkill, args, { windowsHide: true, stdio: 'ignore', timeout: 5000 });
      // 先结束直接进程会让 taskkill 找不到进程树，所以只在它失败时才退回只结束直接进程
      else execFileImpl(taskkill, args, { windowsHide: true }, (error) => { if (error) killDirect(); });
    } catch (_error) {
      killDirect();
    }
    return;
  }
  const signal = force ? 'SIGKILL' : 'SIGTERM';
  try {
    processKill(-pid, signal);
  } catch (_error) {
    killDirect(signal);
  }
}

// 命令行的工作目录必须是一个真实的空目录：里面有文件时，命令行可能把它们当成项目配置或上下文读进去。
//   不替用户删除——拒绝启动并说明位置。
function prepareWorkingDirectory(cwd, fsImpl) {
  let entries = null;
  try {
    fsImpl.mkdirSync(cwd, { recursive: true });
    if (fsImpl.lstatSync(cwd).isDirectory()) entries = fsImpl.readdirSync(cwd);
  } catch (_error) {
    entries = null;
  }
  if (!entries) throw new AssistantProviderError('WORKDIR_UNAVAILABLE', `AI助手 的工作目录无法使用：${cwd}`);
  if (entries.length) {
    throw new AssistantProviderError('WORKDIR_NOT_EMPTY', `AI助手 的工作目录里有其他文件，已停止本次对话；请清空该目录后重试：${cwd}`);
  }
}

function clipStderr(buffers) {
  const text = Buffer.concat(buffers).toString('utf8').replace(/\s+/g, ' ').trim();
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function createWorkbuddyCliProvider({
  getConfig,
  getWorkingDirectory,
  env = process.env,
  platform = process.platform,
  fsImpl = fs,
  turnTimeoutMs = TURN_TIMEOUT_MS,
  checkCustomModel,
  onSessionId,
  terminateImpl = terminateProcessTree
}) {
  // 返回 { promise, cancel }；promise 在进程退出后才结束（内存登记随 exit 释放）。
  function startTurn({ text, onDelta }) {
    const config = getConfig();
    const args = buildWorkbuddyArgs({ model: config.model, sessionId: config.sessionId });
    // 只接 WorkBuddy 里的自定义模型（用户要求）：发送前对照本机的自定义模型清单，确认不了就不发
    if (typeof checkCustomModel === 'function') {
      const verdict = checkCustomModel(config.model) || {};
      if (verdict.listAvailable !== true) {
        throw new AssistantProviderError('MODEL_LIST_UNAVAILABLE', '没有读到 WorkBuddy 的自定义模型清单，无法确认默认模型是自定义模型；请先在 WorkBuddy 中配置自定义模型');
      }
      if (verdict.listed !== true) {
        throw new AssistantProviderError('MODEL_NOT_CUSTOM', '默认模型不在 WorkBuddy 的自定义模型清单里，请在 设置 → AI设置 → AI助手 中重新选择');
      }
    }
    const resolved = resolveCliCommand({ configuredPath: config.cliPath, env, platform, fsImpl });
    const cwd = getWorkingDirectory();
    prepareWorkingDirectory(cwd, fsImpl);

    // 准入检查在创建进程之前同步完成：有低内存任务在跑时直接拒绝，不起进程
    const spawnedAt = Date.now();
    let child;
    try {
      child = memoryCarrierAdmission(null).observe(spawn(resolved.command, [...resolved.prefixArgs, ...args], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        // POSIX 上自成进程组：停止、超时、退出时连同它派生的进程一起结束
        detached: platform !== 'win32',
        windowsHide: true
      }));
    } catch (error) {
      if (error && error.code === 'RESOURCE_MEMORY_ACTIVITY_BUSY') {
        throw new AssistantProviderError('BUSY', '应用正在处理占用内存较大的任务，请稍后再试');
      }
      throw new AssistantProviderError('CLI_START_FAILED', '启动 WorkBuddy 命令行失败');
    }

    // 内存准入的登记要覆盖到真正干活的进程结束：命令行可能只是启动器，自己先退出，回复由它派生的进程继续写。
    //   上面对直接进程的登记在它退出时就释放，这里另登记本轮的生命周期，到输出管道真正关闭才释放——
    //   对界面提前收尾（见 finishIfStuck）不算：那时派生的进程可能还在。
    const turnLifetime = new EventEmitter();
    memoryCarrierAdmission(null).observe(turnLifetime);
    let lifetimeReleased = false;
    const releaseLifetime = () => {
      if (lifetimeReleased) return;
      lifetimeReleased = true;
      turnLifetime.emit('exit');
    };
    let orphanCleanupRequested = false;

    let cancelled = false;
    let timedOut = false;
    let sessionMismatch = false;
    let exitCode = null;
    let exitedAt = 0;
    let finishTurn = () => {};
    let exited = false;
    let processExited = false;
    let sessionIdSeen = false;
    let killTimer = null;
    const stderrChunks = [];
    let stderrBytes = 0;

    // immediate：应用正在退出，等不到后面的定时器，直接强制结束。
    function terminate(force, sync) {
      // Windows 上直接进程退出后不能再按它的 PID 结束进程树（PID 可能已被复用）：改为按父进程号找它派生的进程。
      //   不随重试定时器反复执行；应用退出（sync）时再做一次，必须在本进程结束前做完。
      if (platform === 'win32' && processExited) {
        if (orphanCleanupRequested && !sync) return;
        orphanCleanupRequested = true;
        terminateImpl({ child, platform, env, force: true, sync, orphanedSince: spawnedAt - 2000 });
        return;
      }
      terminateImpl({ child, platform, env, force, sync });
    }

    // 已要求结束、直接进程也已退出，但输出管道还被它派生的进程占着：对界面不无限等 close，到时限就结束本轮。
    //   管道不销毁（之后的输出丢弃）：它真正关闭——那些进程确实退出——时内存登记才释放。
    function finishIfStuck() {
      if (exited || !processExited || Date.now() - exitedAt < CLOSE_GRACE_MS) return;
      finishTurn(exitCode, null);
    }

    function kill({ immediate = false } = {}) {
      if (exited) return;
      terminate(immediate, immediate);
      if (!killTimer) {
        killTimer = setInterval(() => {
          if (exited) return;
          terminate(true, false);
          finishIfStuck();
        }, KILL_RETRY_MS);
        if (typeof killTimer.unref === 'function') killTimer.unref();
      }
    }

    const interpreter = createWorkbuddyStreamInterpreter({
      onDelta: (delta) => { if (!cancelled && !timedOut && !sessionMismatch) onDelta(delta); },
      onSessionId: (sessionId) => {
        // 已停止的轮次（新建会话、换了会话 ID、缩回）迟到的会话 ID 不回填
        if (cancelled || timedOut) return;
        // 不合规的 ID 进不了下一轮的 --resume 参数，等同于没有取得
        if (!isValidSessionId(sessionId)) return;
        // 要求续接指定会话，命令行却给了另一个会话：没有续接上。不显示这次的回复，也不改已配置的会话
        if (config.sessionId && sessionId !== config.sessionId) {
          sessionMismatch = true;
          kill();
          return;
        }
        sessionIdSeen = true;
        if (!config.sessionId && typeof onSessionId === 'function') onSessionId(sessionId);
      },
      // 同一轮回复里后面的消息标着另一个会话：不是要的那个会话的内容，停止本轮（这条消息的正文不会显示）
      onSessionConflict: () => {
        if (cancelled || timedOut) return;
        sessionMismatch = true;
        kill();
      }
    });
    const parser = createNdjsonParser((message) => interpreter.handle(message));

    const promise = new Promise((resolve, reject) => {
      // 硬超时：不留收尾时间，直接强制结束
      const timeout = setTimeout(() => { timedOut = true; kill({ immediate: true }); }, turnTimeoutMs);
      if (typeof timeout.unref === 'function') timeout.unref();

      function finish(code, spawnError) {
        if (exited) return;
        exited = true;
        clearTimeout(timeout);
        if (killTimer) clearInterval(killTimer);
        // 被要求结束的轮次：直接进程的管道关了不代表它派生的进程都退出了（可能忽略了 SIGTERM、也没继承管道），
        //   收尾时对整个进程组再强制结束一次，不依赖已被清掉的升级定时器
        if ((cancelled || timedOut || sessionMismatch) && platform !== 'win32' && !spawnError) {
          terminateImpl({ child, platform, env, force: true, sync: false });
        }
        parser.flush();
        const summary = interpreter.summary();
        // 进程没起来时只有 error、没有 exit，而内存登记只认 exit：进程从未存在，补发一次让登记释放，
        // 否则这条登记会一直挡住低内存任务
        if (spawnError && child.pid === undefined) {
          try { child.emit('exit', null, null); } catch (_error) { /* 监听方出错不影响本轮收尾 */ }
        }
        if (cancelled) return resolve({ cancelled: true });
        if (timedOut) return reject(new AssistantProviderError('TIMEOUT', '模型长时间没有回复，已停止本次对话'));
        if (spawnError) return reject(new AssistantProviderError('CLI_START_FAILED', '启动 WorkBuddy 命令行失败'));
        if (sessionMismatch) {
          return reject(new AssistantProviderError('SESSION_MISMATCH', config.sessionId
            ? '指定会话没有续接上（命令行返回的是另一个会话），已停止本次对话；请在 AI设置 中重新填写指定会话或新建会话'
            : '命令行在同一次回复里返回了不同的会话，已停止本次对话'));
        }
        const resumeHint = config.sessionId ? '；如果是指定会话无法续接，请在 AI设置 中新建会话' : '';
        if (summary.errorMessage) return reject(new AssistantProviderError('MODEL_ERROR', `${summary.errorMessage}${resumeHint}`));
        if (code !== 0) {
          const detail = clipStderr(stderrChunks);
          return reject(new AssistantProviderError('CLI_FAILED', `WorkBuddy 命令行异常退出${detail ? `：${detail}` : ''}${resumeHint}`));
        }
        if (!summary.emittedAny) return reject(new AssistantProviderError('EMPTY_REPLY', `没有收到回复${resumeHint}`));
        // 没有指定会话的首轮必须拿到会话 ID，否则下一问接不上这次对话：回复照常保留，但要说清楚
        if (!config.sessionId && !sessionIdSeen) {
          return reject(new AssistantProviderError('SESSION_ID_MISSING', '本次回复已完成，但没有取得会话 ID，下一次提问不会接着这次对话'));
        }
        return resolve({ cancelled: false });
      }

      child.stdout.on('data', (chunk) => { if (!exited) parser.push(chunk); });
      child.stderr.on('data', (chunk) => {
        if (stderrBytes >= MAX_STDERR_BYTES) return;
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      });
      // 流在进程退出后才读完：等 close 再收尾，避免丢最后几行
      child.once('close', (code) => {
        finish(code, null);
        releaseLifetime();
      });
      finishTurn = finish;
      child.once('exit', (code) => {
        processExited = true;
        exitCode = code;
        exitedAt = Date.now();
      });
      child.once('error', (error) => {
        // 起不来时没有 exit / close；已起来的进程出错则结束它，等 close 收尾
        if (child.pid === undefined) {
          finish(null, error);
          releaseLifetime();
        } else kill();
      });
      child.stdin.on('error', () => { /* 进程提前退出时写入会报 EPIPE，由 close 统一收尾 */ });
      child.stdin.end(text, 'utf8');
    });

    return {
      promise,
      cancel(options) {
        cancelled = true;
        kill({ immediate: Boolean(options && options.immediate) });
      }
    };
  }

  return Object.freeze({ kind: 'workbuddy', keepsHistory: false, startTurn });
}

module.exports = {
  AssistantProviderError,
  TURN_TIMEOUT_MS,
  buildWorkbuddyArgs,
  createWorkbuddyCliProvider,
  parseCmdShimTarget,
  resolveCliCommand,
  terminateProcessTree
};
// 仅供单测核对脚本内容
module.exports.buildOrphanCleanupScript = buildOrphanCleanupScript;
