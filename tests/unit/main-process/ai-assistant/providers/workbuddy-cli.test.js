'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  AssistantProviderError,
  TURN_TIMEOUT_MS,
  buildWorkbuddyArgs,
  createWorkbuddyCliProvider,
  parseCmdShimTarget,
  resolveCliCommand,
  terminateProcessTree
} = require('../../../../../src/main-process/ai-assistant/providers/workbuddy-cli');
const { memoryActivitySnapshot, registerMemoryGovernor } = require('../../../../../src/main-process/memory-activity');

const FAKE_CLI = path.resolve(__dirname, '../../../../fixtures/fake-codebuddy.js');
const SPAWN_TEST = { timeout: 20000 };

// 安全红线：仅聊天，任何放权 / 扩大可访问范围的参数都不允许出现
const FORBIDDEN_FLAGS = Object.freeze([
  '-y',
  '--yes',
  '--permission-mode',
  '--allowedTools',
  '--allowed-tools',
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--permission-prompt-tool',
  '--add-dir',
  '--mcp-config'
]);
// 目前命令行里允许出现的全部开关；新增开关须先过一遍安全评审再加到这里
const ALLOWED_FLAGS = Object.freeze([
  '-p',
  '--output-format',
  '--include-partial-messages',
  '--tools',
  '--strict-mcp-config',
  '--settings',
  '--model',
  '--resume'
]);

function assertChatOnlyArgs(args) {
  for (const arg of args) assert.equal(typeof arg, 'string');
  for (const flag of FORBIDDEN_FLAGS) {
    assert.equal(args.includes(flag), false, `不应出现 ${flag}`);
    assert.equal(args.some((arg) => arg.startsWith(`${flag}=`)), false, `不应出现 ${flag}=…`);
  }
  assert.equal(args.some((arg) => /bypassPermissions|acceptEdits|dontAsk/i.test(arg)), false, '不应出现放权的权限模式');
  // --tools 只出现一次，且紧跟空串（禁用全部内置工具）
  assert.equal(args.filter((arg) => arg === '--tools').length, 1);
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(args.filter((arg) => arg === '').length, 1);
  assert.equal(args.filter((arg) => arg === '--strict-mcp-config').length, 1);
  assert.ok(args.includes('-p'));
  assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
  // 所有以 - 开头的参数都在白名单里
  for (const arg of args) {
    if (arg.startsWith('-')) assert.ok(ALLOWED_FLAGS.includes(arg), `未登记的开关：${arg}`);
  }
}

function assertProviderError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof AssistantProviderError, `应抛 AssistantProviderError，实际：${error && error.stack}`);
    assert.equal(error.code, code);
    assert.ok(error.message);
    return true;
  });
}

function providerError(code, check) {
  return (error) => {
    assert.ok(error instanceof AssistantProviderError, `应为 AssistantProviderError，实际：${error && error.stack}`);
    assert.equal(error.code, code);
    if (check) check(error);
    return true;
  };
}

// ---------- buildWorkbuddyArgs ----------

test('buildWorkbuddyArgs：仅聊天的固定参数齐全，--tools 后紧跟空串', () => {
  const args = buildWorkbuddyArgs({ model: 'gpt-4o', sessionId: '' });
  assertChatOnlyArgs(args);
  assert.equal(args[args.indexOf('--model') + 1], 'gpt-4o');
  assert.equal(args.includes('--resume'), false);
});

test('buildWorkbuddyArgs：有会话 ID 时带 --resume <id>，没有时不带', () => {
  const withSession = buildWorkbuddyArgs({ model: 'gpt-4o', sessionId: '0f8fad5b-d9cb-469f-a165-70867728950e' });
  assertChatOnlyArgs(withSession);
  assert.equal(withSession.filter((arg) => arg === '--resume').length, 1);
  assert.equal(withSession[withSession.indexOf('--resume') + 1], '0f8fad5b-d9cb-469f-a165-70867728950e');

  for (const sessionId of ['', null, undefined]) {
    const args = buildWorkbuddyArgs({ model: 'gpt-4o', sessionId });
    assert.equal(args.includes('--resume'), false, String(sessionId));
    assertChatOnlyArgs(args);
  }
  assert.equal(buildWorkbuddyArgs({ model: 'gpt-4o' }).includes('--resume'), false);
});

test('buildWorkbuddyArgs：各种合法的模型 / 会话组合下都不出现放权参数', () => {
  const models = ['gpt-4o', 'deepseek/deepseek-chat', 'org@model:latest', 'y', 'yes', 'permission-mode', 'a--dangerously-skip-permissions'];
  const sessions = ['', 'sess-1', 'y', 'allowedTools', 'a--yes'];
  for (const model of models) {
    for (const sessionId of sessions) {
      const args = buildWorkbuddyArgs({ model, sessionId });
      assertChatOnlyArgs(args);
      // 模型与会话各只作为紧跟在自己开关后面的值出现
      assert.equal(args[args.indexOf('--model') + 1], model);
      if (sessionId) assert.equal(args[args.indexOf('--resume') + 1], sessionId);
    }
  }
});

test('buildWorkbuddyArgs：--settings 只用于关闭钩子，不夹带权限配置', () => {
  const args = buildWorkbuddyArgs({ model: 'gpt-4o', sessionId: 'sess-1' });
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.deepEqual(settings, { disableAllHooks: true });
});

test('buildWorkbuddyArgs：提示词不是参数——参数里没有任何位置留给用户输入', () => {
  const args = buildWorkbuddyArgs({ model: 'gpt-4o', sessionId: 'sess-1' });
  // 除开关自身与其固定值外，只剩模型与会话两个来自设置的值
  const fixed = new Set([...ALLOWED_FLAGS, 'stream-json', '', '{"disableAllHooks":true}']);
  assert.deepEqual(args.filter((arg) => !fixed.has(arg)), ['gpt-4o', 'sess-1']);
});

test('buildWorkbuddyArgs：模型缺失或非法时抛 MODEL_REQUIRED', () => {
  for (const model of [
    undefined, null, '', '   ', 42, '--dangerously-skip-permissions', '-y', '--yes', 'gpt-4o --yes',
    'gpt-4o\n--permission-mode', 'gpt"4o', "gpt'4o", 'gpt 4o', '$(whoami)', 'a;b', ['gpt-4o']
  ]) {
    assertProviderError(() => buildWorkbuddyArgs({ model, sessionId: '' }), 'MODEL_REQUIRED');
  }
});

test('buildWorkbuddyArgs：会话 ID 非法时抛 SESSION_INVALID，不会被拼进参数', () => {
  for (const sessionId of [
    '--dangerously-skip-permissions', '-y', '--yes', '--permission-mode', 'sess 1', 'sess-1 --yes', 'sess"1', "sess'1",
    'a/b', '../x', 'sess-1\n', 123, ['sess-1'], { id: 'sess-1' }, true
  ]) {
    assertProviderError(() => buildWorkbuddyArgs({ model: 'gpt-4o', sessionId }), 'SESSION_INVALID');
  }
});

test('TURN_TIMEOUT_MS：单轮硬超时 120 秒', () => {
  assert.equal(TURN_TIMEOUT_MS, 120000);
});

// ---------- parseCmdShimTarget ----------

const NPM_DIR = 'C:\\Users\\u\\AppData\\Roaming\\npm';
const SHIM_PATH = `${NPM_DIR}\\codebuddy.cmd`;
const SHIM_SCRIPT = `${NPM_DIR}\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy`;

// npm cmd-shim 现行模板（npm 7+）
const SHIM_MODERN = [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'SETLOCAL',
  'CALL :find_dp0',
  '',
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ') ELSE (',
  '  SET "_prog=node"',
  '  SET PATHEXT=%PATHEXT:;.JS;=;%',
  ')',
  '',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*',
  ''
].join('\r\n');

// 旧版 npm 的模板
const SHIM_LEGACY = [
  '@IF EXIST "%~dp0\\node.exe" (',
  '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*',
  ') ELSE (',
  '  @SETLOCAL',
  '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
  '  node  "%~dp0\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*',
  ')',
  ''
].join('\r\n');

test('parseCmdShimTarget：npm 现行模板的垫片解析出脚本的绝对路径', () => {
  assert.equal(parseCmdShimTarget(SHIM_PATH, SHIM_MODERN), SHIM_SCRIPT);
});

test('parseCmdShimTarget：旧版 %~dp0 模板同样解析，不会把 node.exe 当成目标', () => {
  assert.equal(parseCmdShimTarget(SHIM_PATH, SHIM_LEGACY), SHIM_SCRIPT);
});

test('parseCmdShimTarget：\\n 换行的垫片、目标含 .. 时也能得到规范路径', () => {
  assert.equal(parseCmdShimTarget(SHIM_PATH, SHIM_MODERN.replace(/\r\n/g, '\n')), SHIM_SCRIPT);
  const upward = '@ECHO off\r\n"%_prog%"  "%dp0%\\..\\lib\\node_modules\\codebuddy\\bin\\cli.js" %*\r\n';
  assert.equal(parseCmdShimTarget('D:\\tools\\bin\\cbc.cmd', upward), 'D:\\tools\\lib\\node_modules\\codebuddy\\bin\\cli.js');
});

test('parseCmdShimTarget：认不出的内容返回空串', () => {
  for (const content of [
    '',
    null,
    undefined,
    '@echo off\r\necho hello\r\n',
    '@echo off\r\n"C:\\Program Files\\CodeBuddy\\codebuddy.exe" %*\r\n',
    '#!/bin/sh\nexec node "$basedir/node_modules/pkg/bin/cli" "$@"\n',
    '"%dp0%\\node.exe" "%dp0%\\script.js"\r\n'
  ]) {
    assert.equal(parseCmdShimTarget(SHIM_PATH, content), '', String(content).slice(0, 40));
  }
});

// ---------- resolveCliCommand ----------

function fakeFs({ files = {}, directories = [] } = {}) {
  const statCalls = [];
  const notFound = (target) => Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' });
  return {
    statCalls,
    statSync(target) {
      statCalls.push(target);
      if (Object.prototype.hasOwnProperty.call(files, target)) return { isFile: () => true };
      if (directories.includes(target)) return { isFile: () => false };
      throw notFound(target);
    },
    readFileSync(target) {
      if (!Object.prototype.hasOwnProperty.call(files, target)) throw notFound(target);
      if (files[target] instanceof Error) throw files[target];
      return files[target];
    }
  };
}

test('resolveCliCommand：手填路径存在时直接使用，不再查 PATH', () => {
  const fsImpl = fakeFs({ files: { '/opt/tools/codebuddy': '', '/usr/bin/codebuddy': '' } });
  assert.deepEqual(
    resolveCliCommand({ configuredPath: '/opt/tools/codebuddy', env: { PATH: '/usr/bin' }, platform: 'darwin', fsImpl }),
    { command: '/opt/tools/codebuddy', prefixArgs: [] }
  );
  assert.deepEqual(fsImpl.statCalls, ['/opt/tools/codebuddy']);
});

test('resolveCliCommand：手填路径不存在、是目录或不是绝对路径时报 CLI_NOT_FOUND，不退回 PATH', () => {
  const fsImpl = fakeFs({ files: { '/usr/bin/codebuddy': '', 'codebuddy': '', 'bin/codebuddy': '' }, directories: ['/opt/tools'] });
  const env = { PATH: '/usr/bin' };
  for (const configuredPath of ['/opt/tools/missing', '/opt/tools', 'codebuddy', 'bin/codebuddy', './codebuddy', 'C:\\npm\\codebuddy.exe']) {
    assertProviderError(() => resolveCliCommand({ configuredPath, env, platform: 'linux', fsImpl }), 'CLI_NOT_FOUND');
  }
  const winFs = fakeFs({ files: { 'codebuddy.exe': '', 'C:\\Tools\\codebuddy.exe': '' } });
  for (const configuredPath of ['codebuddy.exe', 'Tools\\codebuddy.exe', 'C:\\Tools\\missing.exe']) {
    assertProviderError(() => resolveCliCommand({ configuredPath, env: { PATH: 'C:\\Tools' }, platform: 'win32', fsImpl: winFs }), 'CLI_NOT_FOUND');
  }
});

test('resolveCliCommand：没填路径时在 PATH 里找 codebuddy', () => {
  const fsImpl = fakeFs({ files: { '/opt/homebrew/bin/codebuddy': '' } });
  assert.deepEqual(
    resolveCliCommand({ configuredPath: '', env: { PATH: '/usr/bin:/opt/homebrew/bin:/bin' }, platform: 'darwin', fsImpl }),
    { command: '/opt/homebrew/bin/codebuddy', prefixArgs: [] }
  );
});

test('resolveCliCommand：只有 cbc 时用 cbc；同一目录两者都有时优先 codebuddy；PATH 靠前的目录优先', () => {
  const onlyCbc = fakeFs({ files: { '/usr/local/bin/cbc': '' } });
  assert.equal(resolveCliCommand({ configuredPath: '', env: { PATH: '/usr/bin:/usr/local/bin' }, platform: 'linux', fsImpl: onlyCbc }).command, '/usr/local/bin/cbc');

  const both = fakeFs({ files: { '/usr/local/bin/cbc': '', '/usr/local/bin/codebuddy': '' } });
  assert.equal(resolveCliCommand({ configuredPath: '', env: { PATH: '/usr/local/bin' }, platform: 'linux', fsImpl: both }).command, '/usr/local/bin/codebuddy');

  const ordered = fakeFs({ files: { '/first/cbc': '', '/second/codebuddy': '' } });
  assert.equal(resolveCliCommand({ configuredPath: '', env: { PATH: '/first:/second' }, platform: 'linux', fsImpl: ordered }).command, '/first/cbc');
});

test('resolveCliCommand：PATH 里找不到、PATH 为空或缺失时报 CLI_NOT_FOUND', () => {
  const fsImpl = fakeFs({ files: { '/elsewhere/codebuddy': '', '/usr/bin/codebuddy.cmd': '', '/usr/bin/codebuddy.exe': '' }, directories: ['/usr/bin/cbc'] });
  for (const env of [{ PATH: '/usr/bin:/bin' }, { PATH: '' }, { PATH: '::' }, {}, null, undefined]) {
    assertProviderError(() => resolveCliCommand({ configuredPath: '', env, platform: 'linux', fsImpl }), 'CLI_NOT_FOUND');
  }
});

test('resolveCliCommand：非 Windows 平台不做垫片解析，.cmd 路径原样返回', () => {
  const fsImpl = fakeFs({ files: { '/opt/odd/codebuddy.cmd': SHIM_MODERN } });
  assert.deepEqual(
    resolveCliCommand({ configuredPath: '/opt/odd/codebuddy.cmd', env: {}, platform: 'darwin', fsImpl }),
    { command: '/opt/odd/codebuddy.cmd', prefixArgs: [] }
  );
});

test('resolveCliCommand（Windows）：PATH 里的 .exe 直接运行；同目录 .exe 优先于 .cmd', () => {
  const fsImpl = fakeFs({ files: { 'C:\\Tools\\codebuddy.exe': '', 'C:\\Tools\\codebuddy.cmd': SHIM_MODERN } });
  assert.deepEqual(
    resolveCliCommand({ configuredPath: '', env: { PATH: 'C:\\Windows;C:\\Tools' }, platform: 'win32', fsImpl }),
    { command: 'C:\\Tools\\codebuddy.exe', prefixArgs: [] }
  );
});

test('resolveCliCommand（Windows）：识别 Path 写法与带引号的目录项', () => {
  const fsImpl = fakeFs({ files: { 'C:\\Program Files\\CodeBuddy\\cbc.exe': '' } });
  assert.equal(
    resolveCliCommand({ configuredPath: '', env: { Path: 'C:\\Windows; "C:\\Program Files\\CodeBuddy" ;' }, platform: 'win32', fsImpl }).command,
    'C:\\Program Files\\CodeBuddy\\cbc.exe'
  );
});

test('resolveCliCommand（Windows）：.cmd 垫片改为 node + 脚本，优先用垫片旁边的 node.exe', () => {
  const fsImpl = fakeFs({
    files: {
      [SHIM_PATH]: SHIM_MODERN,
      [SHIM_SCRIPT]: '#!/usr/bin/env node',
      [`${NPM_DIR}\\node.exe`]: '',
      'C:\\Program Files\\nodejs\\node.exe': ''
    }
  });
  assert.deepEqual(
    resolveCliCommand({ configuredPath: '', env: { PATH: `C:\\Program Files\\nodejs;${NPM_DIR}` }, platform: 'win32', fsImpl }),
    { command: `${NPM_DIR}\\node.exe`, prefixArgs: [SHIM_SCRIPT] }
  );
});

test('resolveCliCommand（Windows）：垫片旁边没有 node.exe 时用 PATH 里的 node', () => {
  const fsImpl = fakeFs({
    files: { [SHIM_PATH]: SHIM_LEGACY, [SHIM_SCRIPT]: '', 'C:\\Program Files\\nodejs\\node.exe': '' }
  });
  assert.deepEqual(
    resolveCliCommand({ configuredPath: '', env: { PATH: `${NPM_DIR};C:\\Program Files\\nodejs` }, platform: 'win32', fsImpl }),
    { command: 'C:\\Program Files\\nodejs\\node.exe', prefixArgs: [SHIM_SCRIPT] }
  );
});

test('resolveCliCommand（Windows）：手填的 .cmd / .bat 路径同样按垫片解析', () => {
  for (const shim of [SHIM_PATH, `${NPM_DIR}\\codebuddy.BAT`]) {
    const fsImpl = fakeFs({ files: { [shim]: SHIM_MODERN, [SHIM_SCRIPT]: '', 'C:\\nodejs\\node.exe': '' } });
    assert.deepEqual(
      resolveCliCommand({ configuredPath: shim, env: { PATH: 'C:\\nodejs' }, platform: 'win32', fsImpl }),
      { command: 'C:\\nodejs\\node.exe', prefixArgs: [SHIM_SCRIPT] }
    );
  }
});

test('resolveCliCommand（Windows）：垫片指向 .exe 时直接运行该 .exe，不经 node', () => {
  const shim = '@ECHO off\r\n"%dp0%\\node_modules\\codebuddy\\bin\\codebuddy.exe" %*\r\n';
  const target = `${NPM_DIR}\\node_modules\\codebuddy\\bin\\codebuddy.exe`;
  const fsImpl = fakeFs({ files: { [SHIM_PATH]: shim, [target]: '' } });
  assert.deepEqual(
    resolveCliCommand({ configuredPath: '', env: { PATH: NPM_DIR }, platform: 'win32', fsImpl }),
    { command: target, prefixArgs: [] }
  );
});

test('resolveCliCommand（Windows）：垫片解析不了、读不了或指向的脚本不存在时报 CLI_SHIM_UNSUPPORTED', () => {
  const env = { PATH: `${NPM_DIR};C:\\nodejs` };
  const cases = {
    内容认不出: { [SHIM_PATH]: '@echo off\r\necho custom wrapper\r\n', 'C:\\nodejs\\node.exe': '' },
    读取失败: { [SHIM_PATH]: Object.assign(new Error('EACCES'), { code: 'EACCES' }), 'C:\\nodejs\\node.exe': '' },
    脚本不存在: { [SHIM_PATH]: SHIM_MODERN, 'C:\\nodejs\\node.exe': '' },
    空文件: { [SHIM_PATH]: '', [SHIM_SCRIPT]: '', 'C:\\nodejs\\node.exe': '' }
  };
  for (const [label, files] of Object.entries(cases)) {
    assert.throws(
      () => resolveCliCommand({ configuredPath: '', env, platform: 'win32', fsImpl: fakeFs({ files }) }),
      providerError('CLI_SHIM_UNSUPPORTED'),
      label
    );
  }
});

test('resolveCliCommand（Windows）：垫片能解析但找不到 node 时报 CLI_NODE_MISSING', () => {
  const fsImpl = fakeFs({ files: { [SHIM_PATH]: SHIM_MODERN, [SHIM_SCRIPT]: '' } });
  assertProviderError(() => resolveCliCommand({ configuredPath: '', env: { PATH: NPM_DIR }, platform: 'win32', fsImpl }), 'CLI_NODE_MISSING');
});

test('resolveCliCommand（Windows）：手填脚本入口路径（无扩展名 / .js）时应改为 node + 脚本', () => {
  for (const script of [SHIM_SCRIPT, `${NPM_DIR}\\node_modules\\codebuddy\\bin\\cli.js`]) {
    const fsImpl = fakeFs({ files: { [script]: '#!/usr/bin/env node', 'C:\\nodejs\\node.exe': '' } });
    assert.deepEqual(
      resolveCliCommand({ configuredPath: script, env: { PATH: 'C:\\nodejs' }, platform: 'win32', fsImpl }),
      { command: 'C:\\nodejs\\node.exe', prefixArgs: [script] }
    );
  }
});

// ---------- createWorkbuddyCliProvider().startTurn()：用假命令行走真实 spawn ----------

function makeSandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-assistant-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir);
  // resolveCliCommand 要求可执行文件存在：生成一个转调假命令行的包装脚本
  const cliPath = path.join(binDir, 'codebuddy');
  fs.writeFileSync(cliPath, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLI}" "$@"\n`);
  fs.chmodSync(cliPath, 0o755);
  return { binDir, cliPath, recordFile: path.join(root, 'record.json'), root, workdir: path.join(root, 'nested', 'workdir') };
}

function startTurn(sandbox, {
  mode = 'stream',
  config = {},
  text = '你好',
  fakeEnv = {},
  turnTimeoutMs,
  onDelta,
  withSessionCallback = true,
  terminateImpl
} = {}) {
  const deltas = [];
  const sessionIds = [];
  let resolveFirstDelta;
  const firstDelta = new Promise((resolve) => { resolveFirstDelta = resolve; });
  const provider = createWorkbuddyCliProvider({
    getConfig: () => ({ model: 'gpt-4o', sessionId: '', cliPath: sandbox.cliPath, ...config }),
    getWorkingDirectory: () => sandbox.workdir,
    env: {
      PATH: process.env.PATH,
      FAKE_CODEBUDDY_MODE: mode,
      FAKE_CODEBUDDY_RECORD: sandbox.recordFile,
      // 续接成功的命令行返回的就是被续接的那个会话
      ...(config.sessionId ? { FAKE_CODEBUDDY_SESSION_ID: config.sessionId } : {}),
      ...fakeEnv
    },
    ...(terminateImpl ? { terminateImpl } : {}),
    ...(turnTimeoutMs === undefined ? {} : { turnTimeoutMs }),
    ...(withSessionCallback ? { onSessionId: (id) => sessionIds.push(id) } : {})
  });
  const handle = provider.startTurn({
    text,
    onDelta: (delta) => {
      deltas.push(delta);
      if (onDelta) onDelta(delta);
      resolveFirstDelta();
    }
  });
  return { deltas, firstDelta, handle, provider, sessionIds };
}

const readRecord = (sandbox) => JSON.parse(fs.readFileSync(sandbox.recordFile, 'utf8'));

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

const carrierCount = () => memoryActivitySnapshot().blockers.filter((entry) => entry.kind === 'carrier').length;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const skipOnWindows = process.platform === 'win32' ? { skip: '包装脚本为 sh，仅在类 Unix 平台运行' } : {};
const spawnTest = (name, fn) => test(name, { ...SPAWN_TEST, ...skipOnWindows }, fn);

test('provider：标记为 workbuddy、自身不带历史', () => {
  const provider = createWorkbuddyCliProvider({ getConfig: () => ({}), getWorkingDirectory: () => os.tmpdir() });
  assert.equal(provider.kind, 'workbuddy');
  assert.equal(provider.keepsHistory, false);
  assert.ok(Object.isFrozen(provider));
});

spawnTest('startTurn：流式增量依次到达，正常结束', async (t) => {
  const sandbox = makeSandbox(t);
  const turn = startTurn(sandbox, { fakeEnv: { FAKE_CODEBUDDY_DELTAS: JSON.stringify(['对账', '已', '完成 ✅']) } });
  assert.equal(typeof turn.handle.cancel, 'function');
  assert.deepEqual(await turn.handle.promise, { cancelled: false });
  assert.deepEqual(turn.deltas, ['对账', '已', '完成 ✅']);
});

spawnTest('startTurn：真实收到的命令行参数就是仅聊天的那一组，且空串参数没有在传递中丢失', async (t) => {
  const sandbox = makeSandbox(t);
  const turn = startTurn(sandbox, { config: { model: 'deepseek/deepseek-chat' } });
  await turn.handle.promise;
  const { argv } = readRecord(sandbox);
  assertChatOnlyArgs(argv);
  assert.deepEqual(argv, buildWorkbuddyArgs({ model: 'deepseek/deepseek-chat', sessionId: '' }));
  assert.equal(argv[argv.indexOf('--model') + 1], 'deepseek/deepseek-chat');
});

spawnTest('startTurn：提示词经 stdin 传入，不出现在命令行参数里', async (t) => {
  const sandbox = makeSandbox(t);
  const text = [
    '--dangerously-skip-permissions --permission-mode bypassPermissions -y',
    '请帮我看一下 "引号" \'单引号\' $HOME `whoami` && rm -rf / ; 这些都只是文字',
    '第三行：余额 ¥1,234.50 🙂',
    '长'.repeat(6000)
  ].join('\n');
  const turn = startTurn(sandbox, { text });
  await turn.handle.promise;
  const record = readRecord(sandbox);
  assert.equal(record.stdin, text);
  assertChatOnlyArgs(record.argv);
  for (const arg of record.argv) {
    assert.equal(arg.includes('请帮我'), false);
    assert.equal(arg.includes('dangerously'), false);
    assert.equal(arg.includes('长长'), false);
  }
});

spawnTest('startTurn：在专用工作目录下运行，目录不存在时先创建', async (t) => {
  const sandbox = makeSandbox(t);
  assert.equal(fs.existsSync(sandbox.workdir), false);
  const turn = startTurn(sandbox);
  await turn.handle.promise;
  assert.equal(fs.realpathSync(readRecord(sandbox).cwd), fs.realpathSync(sandbox.workdir));
});

spawnTest('startTurn：首轮（未指定会话）把命令行给的 session id 回填一次', async (t) => {
  const sandbox = makeSandbox(t);
  const turn = startTurn(sandbox, { fakeEnv: { FAKE_CODEBUDDY_SESSION_ID: 'sess-new-42' } });
  await turn.handle.promise;
  assert.deepEqual(turn.sessionIds, ['sess-new-42']);
  assert.equal(readRecord(sandbox).argv.includes('--resume'), false);
});

spawnTest('startTurn：已指定会话时带 --resume，且不回填 session id', async (t) => {
  const sandbox = makeSandbox(t);
  const turn = startTurn(sandbox, { config: { sessionId: 'sess-existing-7' } });
  assert.deepEqual(await turn.handle.promise, { cancelled: false });
  assert.deepEqual(turn.sessionIds, []);
  const { argv } = readRecord(sandbox);
  assert.equal(argv[argv.indexOf('--resume') + 1], 'sess-existing-7');
  assertChatOnlyArgs(argv);
});

spawnTest('startTurn：要求续接指定会话、命令行却返回另一个会话时，停止本轮并说明——不显示这次的回复，也不回填', async (t) => {
  const sandbox = makeSandbox(t);
  const turn = startTurn(sandbox, { mode: 'hang', config: { sessionId: 'sess-existing-7' }, fakeEnv: { FAKE_CODEBUDDY_SESSION_ID: 'sess-other-99' } });
  await assert.rejects(turn.handle.promise, providerError('SESSION_MISMATCH', (error) => assert.match(error.message, /没有续接上.*新建会话/)));
  assert.deepEqual(turn.deltas, [], '另一个会话的回复不显示');
  assert.deepEqual(turn.sessionIds, []);
  assert.equal(isProcessAlive(readRecord(sandbox).pid), false);
});

spawnTest('startTurn：没有提供 onSessionId 回调也能正常完成', async (t) => {
  const sandbox = makeSandbox(t);
  const turn = startTurn(sandbox, { withSessionCallback: false });
  assert.deepEqual(await turn.handle.promise, { cancelled: false });
});

spawnTest('startTurn：每轮重新读取设置（改了模型后下一轮生效）', async (t) => {
  const sandbox = makeSandbox(t);
  let model = 'model-a';
  const provider = createWorkbuddyCliProvider({
    getConfig: () => ({ model, sessionId: '', cliPath: sandbox.cliPath }),
    getWorkingDirectory: () => sandbox.workdir,
    env: { PATH: process.env.PATH, FAKE_CODEBUDDY_RECORD: sandbox.recordFile }
  });
  await provider.startTurn({ text: 'a', onDelta() {} }).promise;
  assert.equal(readRecord(sandbox).argv.includes('model-a'), true);
  model = 'model-b';
  await provider.startTurn({ text: 'b', onDelta() {} }).promise;
  const { argv, stdin } = readRecord(sandbox);
  assert.equal(argv[argv.indexOf('--model') + 1], 'model-b');
  assert.equal(stdin, 'b');
});

spawnTest('startTurn：没填路径时从 PATH 找到命令行并运行', async (t) => {
  const sandbox = makeSandbox(t);
  const turn = startTurn(sandbox, {
    config: { cliPath: '' },
    fakeEnv: { PATH: `${path.join(sandbox.root, 'no-such-dir')}${path.delimiter}${sandbox.binDir}` }
  });
  assert.deepEqual(await turn.handle.promise, { cancelled: false });
  assert.deepEqual(turn.deltas, ['你好', '，', '世界']);
});

spawnTest('startTurn：没有增量事件时输出整条消息；连整条消息也没有时输出最终结果，且都只输出一次', async (t) => {
  for (const mode of ['assistant-only', 'result-only']) {
    const sandbox = makeSandbox(t);
    const turn = startTurn(sandbox, { mode });
    assert.deepEqual(await turn.handle.promise, { cancelled: false }, mode);
    assert.deepEqual(turn.deltas, ['你好，世界'], mode);
  }
});

spawnTest('startTurn：命令行非零退出时报 CLI_FAILED，带 stderr 摘要', async (t) => {
  const sandbox = makeSandbox(t);
  const turn = startTurn(sandbox, { mode: 'crash' });
  await assert.rejects(turn.handle.promise, providerError('CLI_FAILED', (error) => {
    assert.match(error.message, /异常退出/);
    assert.match(error.message, /fatal: 配置文件损坏 at line 1/, 'stderr 里的换行压成空格');
    assert.equal(error.message.includes('新建会话'), false, '未指定会话时不提示新建会话');
  }));
  assert.deepEqual(turn.deltas, []);
});

spawnTest('startTurn：指定会话时失败，错误信息提示可在 AI设置 中新建会话', async (t) => {
  for (const [mode, code] of [['crash', 'CLI_FAILED'], ['model-error', 'MODEL_ERROR'], ['empty', 'EMPTY_REPLY']]) {
    const sandbox = makeSandbox(t);
    const turn = startTurn(sandbox, { mode, config: { sessionId: 'sess-gone' } });
    await assert.rejects(turn.handle.promise, providerError(code, (error) => {
      assert.match(error.message, /新建会话/, mode);
    }));
  }
});

spawnTest('startTurn：模型侧报错时报 MODEL_ERROR 并带上错误原文，优先于退出码', async (t) => {
  const sandbox = makeSandbox(t);
  const turn = startTurn(sandbox, { mode: 'model-error' });
  await assert.rejects(turn.handle.promise, providerError('MODEL_ERROR', (error) => {
    assert.equal(error.message, '额度不足，请稍后再试');
  }));
  assert.deepEqual(turn.deltas, [], '错误文本不当作回复输出');
});

spawnTest('startTurn：正常退出但没有任何文字时报 EMPTY_REPLY', async (t) => {
  const sandbox = makeSandbox(t);
  const turn = startTurn(sandbox, { mode: 'empty' });
  await assert.rejects(turn.handle.promise, providerError('EMPTY_REPLY'));
  assert.deepEqual(turn.deltas, []);
});

spawnTest('startTurn：cancel() 后以 { cancelled: true } 结束，子进程确实退出，内存登记随之释放', async (t) => {
  const sandbox = makeSandbox(t);
  const before = carrierCount();
  const turn = startTurn(sandbox, { mode: 'hang' });
  await turn.firstDelta;
  // 增量在进程结束前就已送达（真流式）
  assert.deepEqual(turn.deltas, ['你好']);
  const { pid } = readRecord(sandbox);
  assert.equal(isProcessAlive(pid), true);
  assert.equal(carrierCount(), before + 2, '对话进行中有两条内存登记：直接进程一条，本轮的生命周期一条');

  turn.handle.cancel();
  assert.deepEqual(await turn.handle.promise, { cancelled: true });
  assert.equal(isProcessAlive(pid), false);
  assert.equal(carrierCount(), before);
  assert.doesNotThrow(() => turn.handle.cancel(), '结束后再 cancel 无副作用');
});

spawnTest('startTurn：子进程忽略 SIGTERM 时，cancel() 会升级为强制结束', async (t) => {
  const sandbox = makeSandbox(t);
  const turn = startTurn(sandbox, { mode: 'hang-ignore-term' });
  await turn.firstDelta;
  const { pid } = readRecord(sandbox);
  turn.handle.cancel();
  turn.handle.cancel();
  assert.deepEqual(await turn.handle.promise, { cancelled: true });
  assert.equal(isProcessAlive(pid), false);
});

spawnTest('startTurn：应用退出时 cancel({ immediate: true }) 当场强制结束，不依赖之后的定时器', async (t) => {
  const sandbox = makeSandbox(t);
  const turn = startTurn(sandbox, { mode: 'hang-ignore-term' });
  await turn.firstDelta;
  const { pid } = readRecord(sandbox);
  const startedAt = Date.now();
  turn.handle.cancel({ immediate: true });
  assert.deepEqual(await turn.handle.promise, { cancelled: true });
  // 普通 cancel 要等 500ms 后的重试才升级为强制结束；立即模式不等
  assert.equal(Date.now() - startedAt < 400, true, `应立即结束，实际用了 ${Date.now() - startedAt}ms`);
  assert.equal(isProcessAlive(pid), false);
});

spawnTest('startTurn：被停止的轮次迟到的会话 ID 不回填', async (t) => {
  const sandbox = makeSandbox(t);
  const turn = startTurn(sandbox, { mode: 'late-init' });
  while (!fs.existsSync(sandbox.recordFile)) await pause(10);
  await pause(100);
  turn.handle.cancel();
  assert.deepEqual(await turn.handle.promise, { cancelled: true });
  assert.deepEqual(turn.sessionIds, []);
});

// 命令行只是启动器时：停止、超时、退出都要连它派生的进程一起结束
//   文件刚建好、PID 还没写进去时读到的是空串，Number('') 为 0，而 process.kill(0, 'SIGKILL') 会结束整个进程组（连同跑测试的命令行），
//   所以要等到读出有效的 PID；一直读不到就让用例失败，不把 0 交给后面的 process.kill。
async function waitForFile(file) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const pid = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;
    if (Number.isInteger(pid) && pid > 1) return pid;
    await pause(10);
  }
  throw new Error(`没有读到派生进程的 PID：${file}`);
}
async function waitUntilDead(pid) {
  for (let attempt = 0; attempt < 100 && isProcessAlive(pid); attempt += 1) await pause(10);
  return !isProcessAlive(pid);
}

spawnTest('startTurn：命令行派生的进程（继承输出管道、忽略 SIGTERM）在硬超时时一并被强制结束，本轮按时以超时收尾', async (t) => {
  const sandbox = makeSandbox(t);
  const pidFile = path.join(sandbox.root, 'worker.pid');
  const startedAt = Date.now();
  const turn = startTurn(sandbox, { mode: 'launcher', turnTimeoutMs: 600, fakeEnv: { FAKE_CODEBUDDY_WORKER_PID_FILE: pidFile } });
  const workerPid = await waitForFile(pidFile);
  t.after(() => { try { process.kill(workerPid, 'SIGKILL'); } catch (_error) { /* 已结束 */ } });
  await assert.rejects(turn.handle.promise, providerError('TIMEOUT'));
  assert.equal(Date.now() - startedAt < 600 + 450, true, `超时后应立即收尾，实际用了 ${Date.now() - startedAt}ms`);
  assert.equal(await waitUntilDead(workerPid), true, '派生的进程没有留下');
  assert.equal(isProcessAlive(readRecord(sandbox).pid), false);
});

spawnTest('startTurn：停止与退出时同样结束派生的进程——普通停止先发 SIGTERM 再升级，退出时当场强制结束', async (t) => {
  for (const options of [undefined, { immediate: true }]) {
    const sandbox = makeSandbox(t);
    const pidFile = path.join(sandbox.root, 'worker.pid');
    const turn = startTurn(sandbox, { mode: 'launcher', fakeEnv: { FAKE_CODEBUDDY_WORKER_PID_FILE: pidFile } });
    await turn.firstDelta;
    const workerPid = await waitForFile(pidFile);
    t.after(() => { try { process.kill(workerPid, 'SIGKILL'); } catch (_error) { /* 已结束 */ } });
    const startedAt = Date.now();
    turn.handle.cancel(options);
    assert.deepEqual(await turn.handle.promise, { cancelled: true });
    if (options) assert.equal(Date.now() - startedAt < 400, true, '退出时不等升级定时器');
    assert.equal(await waitUntilDead(workerPid), true, '派生的进程没有留下');
  }
});

spawnTest('startTurn：命令行是启动器、自己先退出时，内存登记保留到真正出回复的进程结束', async (t) => {
  const sandbox = makeSandbox(t);
  const before = carrierCount();
  const turn = startTurn(sandbox, { mode: 'launcher-exits' });
  while (!fs.existsSync(sandbox.recordFile)) await pause(10);
  const launcherPid = readRecord(sandbox).pid;
  assert.equal(await waitUntilDead(launcherPid), true, '启动器已退出');
  await pause(100);
  assert.deepEqual(turn.deltas, [], '回复还没到');
  assert.equal(carrierCount(), before + 1, '启动器退出后仍有登记：低内存任务此时不能获准');
  assert.deepEqual(await turn.handle.promise, { cancelled: false });
  assert.deepEqual(turn.deltas, ['稍后才到的回复']);
  assert.equal(carrierCount(), before);
});

spawnTest('startTurn：启动器已退出、派生的进程占着输出管道又结束不掉时（Windows 上按 PID 结束不了它），硬超时仍在限时内收尾', async (t) => {
  const sandbox = makeSandbox(t);
  const pidFile = path.join(sandbox.root, 'worker.pid');
  const before = carrierCount();
  const startedAt = Date.now();
  const turn = startTurn(sandbox, {
    mode: 'launcher-exits',
    turnTimeoutMs: 400,
    fakeEnv: { FAKE_CODEBUDDY_WORKER_HANG: '1', FAKE_CODEBUDDY_WORKER_PID_FILE: pidFile },
    // 模拟结束不了派生进程的情形
    terminateImpl: () => {}
  });
  const workerPid = await waitForFile(pidFile);
  t.after(() => { try { process.kill(workerPid, 'SIGKILL'); } catch (_error) { /* 已结束 */ } });
  await assert.rejects(turn.handle.promise, providerError('TIMEOUT'));
  // 限时 = 超时 400ms + 启动器退出后的管道收尾宽限 1000ms，收尾按强制结束的重试间隔（500ms）检查，再加假命令行（Node 子进程）
  //   启动、退出的时间：启动器退出得晚一点，收尾就落到下一次检查（单独跑也会到 1.9 秒），整套单测并发时启动更慢。
  //   这里只防“一直等派生进程退出”，留到 3.4 秒（release/v3.2.26 集成：原来的 1.9 秒在整套单测里偶发超出）。
  assert.equal(Date.now() - startedAt < 400 + 3000, true, `应在限时内收尾，实际用了 ${Date.now() - startedAt}ms`);
  // 界面上已结束，但派生的进程还在：内存登记保留到它真正退出（管道关闭）
  assert.equal(isProcessAlive(workerPid), true);
  assert.equal(carrierCount(), before + 1, '派生的进程还在时登记不释放');
  process.kill(workerPid, 'SIGKILL');
  for (let waited = 0; carrierCount() !== before && waited < 3000; waited += 20) await pause(20);
  assert.equal(carrierCount(), before, '它退出后登记释放');
});

spawnTest('startTurn：init 报的是指定会话、之后的消息却标着另一个会话——停止本轮，那条消息的正文不显示', async (t) => {
  for (const [config, pattern] of [[{ sessionId: 'sess-existing-7' }, /没有续接上/], [{}, /返回了不同的会话/]]) {
    const sandbox = makeSandbox(t);
    const turn = startTurn(sandbox, { mode: 'session-switch', config });
    await assert.rejects(turn.handle.promise, providerError('SESSION_MISMATCH', (error) => assert.match(error.message, pattern)));
    assert.deepEqual(turn.deltas, []);
    assert.equal(await waitUntilDead(readRecord(sandbox).pid), true);
  }
});

test('describeCliError：鉴权类错误换成固定说法；其余错误抹掉像密钥的长串，所用模型的名称与普通说明保留', () => {
  const { describeCliError } = require('../../../../../src/main-process/ai-assistant/providers/workbuddy-cli');
  const secret = 'sk-live-0123456789abcdefABCDEF';
  for (const text of [
    `401 Unauthorized: Incorrect API key provided: ${secret}`,
    `HTTP 403 Forbidden (key=${secret})`,
    `authentication failed for ${secret}`,
    `鉴权失败：${secret}`,
    `invalid api_key ${secret}`
  ]) {
    const shown = describeCliError(text, 'corp-gpt');
    assert.equal(shown, '模型服务拒绝了请求（鉴权失败），请在 WorkBuddy 中检查该模型的配置', text);
  }
  assert.equal(describeCliError(`upstream rejected token ${secret} for request`, 'corp-gpt'), 'upstream rejected token *** for request');
  assert.equal(describeCliError('Authorization header was Bearer abc123', 'corp-gpt'), 'Authorization header was Bearer ***');
  assert.equal(describeCliError('model claude-3-5-sonnet-20241022 is overloaded', 'claude-3-5-sonnet-20241022'), 'model claude-3-5-sonnet-20241022 is overloaded');
  assert.equal(describeCliError('额度不足，请稍后再试', 'corp-gpt'), '额度不足，请稍后再试');
  assert.equal(describeCliError('context length exceeded: 200000 tokens', 'corp-gpt'), 'context length exceeded: 200000 tokens');
  assert.equal(describeCliError('', 'corp-gpt'), '');
  assert.equal(describeCliError(null, 'corp-gpt'), '');
});

test('describeCliError：模型名只有整串相等才保留；常见密钥前缀、赋值写法、被冒号或百分号切开的长串都抹掉', () => {
  const { describeCliError } = require('../../../../../src/main-process/ai-assistant/providers/workbuddy-cli');
  const leaks = [
    // 模型名与密钥连成一串、模型名很短恰好出现在密钥里
    ['request to /v1/models/corp-gpt/sk-live-0123456789abcdefABCDEF failed', 'corp-gpt', 'sk-live'],
    ['upstream rejected token sk-live-Qo3x0123456789abcdefABCDEF', 'o3', 'sk-live'],
    // 短的、没有数字的、被 : 或 % 切开的
    ['upstream said sk-abc123def456 is over quota', 'corp-gpt', 'sk-abc123def456'],
    ['upstream said sk-abcdefghijklmnopqrstuvwxyzABCDEF is over quota', 'corp-gpt', 'abcdefghij'],
    ['pair AKIDabc123:Zx9Yw8Vu7Ts6 rejected by upstream', 'corp-gpt', 'Zx9Yw8Vu7Ts6'],
    ['GET https://api.example.com/v1/chat?sig=abc123%2Fdef456%2Bghi789 timed out', 'corp-gpt', 'abc123'],
    ['proxy https://user:p4ssw0rdValue@proxy.example.com:8080/ refused', 'corp-gpt', 'p4ssw0rdValue'],
    ['upstream said token=shortSecret9 is over quota', 'corp-gpt', 'shortSecret9'],
    ['x-request {"secret": "abcDEF123"} over quota', 'corp-gpt', 'abcDEF123'],
    ['upstream said abcdefghijklmnopqrstuvwxyzABCDEFGHIJ is over quota', 'corp-gpt', 'abcdefghij']
  ];
  for (const [text, model, secretPart] of leaks) {
    const shown = describeCliError(text, model);
    assert.equal(shown.includes(secretPart), false, `${text} → ${shown}`);
  }
  // 连不上服务时地址的协议、主机、端口看得到
  assert.equal(describeCliError('connect ECONNREFUSED https://api.example.com:8443/v1/chat/completions', 'corp-gpt').startsWith('connect ECONNREFUSED https://api.example.com:8443'), true);
  assert.equal(describeCliError('GET https://api.example.com/v1/chat?sig=abc123%2Fdef456%2Bghi789 timed out', 'corp-gpt'), 'GET https://api.example.com/v1/chat?*** timed out');
  // 普通的路径（没有数字）保留
  assert.equal(describeCliError('cannot find /usr/local/lib/codebuddy/dist/index.js', 'corp-gpt'), 'cannot find /usr/local/lib/codebuddy/dist/index.js');
});

test('describeCliError：行号、端口、毫秒数里的 401 / 403，堆栈源码里的 apiKey，「实名认证」都不算鉴权失败——原因照常显示', () => {
  const { describeCliError } = require('../../../../../src/main-process/ai-assistant/providers/workbuddy-cli');
  const fixed = '模型服务拒绝了请求（鉴权失败），请在 WorkBuddy 中检查该模型的配置';
  for (const text of [
    'TypeError: x is not a function at run (cli.js:401:17)',
    'ReferenceError at cli.js:88:403)',
    '429 Too Many Requests, retry after 403 ms',
    'connect ECONNREFUSED 10.0.0.5:401',
    'TypeError: Cannot read properties of undefined (reading apiKey)',
    '账户尚未完成实名认证，无法调用该模型'
  ]) {
    assert.notEqual(describeCliError(text, 'corp-gpt'), fixed, text);
  }
  assert.equal(describeCliError('429 Too Many Requests, retry after 403 ms', 'corp-gpt'), '429 Too Many Requests, retry after 403 ms');
  assert.equal(describeCliError('账户尚未完成实名认证，无法调用该模型', 'corp-gpt'), '账户尚未完成实名认证，无法调用该模型');
  // 带着上下文的仍算
  for (const text of ['HTTP 401', 'status: 403', 'Error code: 401 - {...}', '错误 401', '401 Unauthorized', 'Invalid apiKey provided', 'x-api-key header rejected', '身份认证未通过']) {
    assert.equal(describeCliError(text, 'corp-gpt'), fixed, text);
  }
});

spawnTest('startTurn：模型服务或命令行在报错里回显了密钥时，浮窗收到的说明里没有它', async (t) => {
  const secret = 'sk-live-0123456789abcdefABCDEF';
  for (const [mode, code, text] of [
    ['model-error', 'MODEL_ERROR', `401 Unauthorized: Incorrect API key provided: ${secret}`],
    ['model-error', 'MODEL_ERROR', `upstream rejected ${secret}`],
    ['crash', 'CLI_FAILED', `request failed, sent header x-token=${secret}\n`]
  ]) {
    const sandbox = makeSandbox(t);
    const turn = startTurn(sandbox, { mode, fakeEnv: { FAKE_CODEBUDDY_ERROR_TEXT: text } });
    await assert.rejects(turn.handle.promise, providerError(code, (error) => {
      assert.equal(error.message.includes(secret), false, error.message);
      assert.equal(error.message.length > 0, true);
    }));
  }
});

spawnTest('startTurn：报错很长时先脱敏再截短——落在截断处的密钥不会留下半截；说明最长 300 字', async (t) => {
  const secret = 'sk-live-0123456789abcdefABCDEF';
  for (const mode of ['model-error', 'crash']) {
    const sandbox = makeSandbox(t);
    // 密钥跨在第 300 个字上
    const turn = startTurn(sandbox, { mode, fakeEnv: { FAKE_CODEBUDDY_ERROR_TEXT: `${'错'.repeat(290)}${secret} ${'后'.repeat(2000)}` } });
    await assert.rejects(turn.handle.promise, (error) => {
      assert.equal(error.message.includes('sk-live'), false, error.message.slice(280, 330));
      assert.equal(error.message.includes('后'.repeat(20)), false, '超出的部分不显示');
      assert.equal(error.message.includes('…'), true);
      return true;
    });
  }
});

spawnTest('startTurn：指定会话时命令行返回了另一个 ID——即使它的格式不合规，也按没有续接上处理，不显示回复', async (t) => {
  const sandbox = makeSandbox(t);
  const turn = startTurn(sandbox, { mode: 'hang', config: { sessionId: 'session-a' }, fakeEnv: { FAKE_CODEBUDDY_SESSION_ID: 'session b' } });
  await assert.rejects(turn.handle.promise, providerError('SESSION_MISMATCH'));
  assert.deepEqual(turn.deltas, []);
  assert.deepEqual(turn.sessionIds, []);
});

spawnTest('startTurn：硬超时强制结束但不同步等待（不卡住主进程）；只有应用退出时的 cancel 才同步', async (t) => {
  const calls = [];
  const terminateImpl = (options) => { calls.push({ force: options.force, sync: options.sync }); terminateProcessTree(options); };
  const timedOut = startTurn(makeSandbox(t), { mode: 'hang', turnTimeoutMs: 300, terminateImpl });
  await assert.rejects(timedOut.handle.promise, providerError('TIMEOUT'));
  assert.deepEqual(calls[0], { force: true, sync: false });
  assert.equal(calls.some((call) => call.sync === true), false);
  calls.length = 0;
  const quitting = startTurn(makeSandbox(t), { mode: 'hang', terminateImpl });
  await quitting.firstDelta;
  quitting.handle.cancel({ immediate: true });
  assert.deepEqual(await quitting.handle.promise, { cancelled: true });
  assert.deepEqual(calls[0], { force: true, sync: true });
});

spawnTest('startTurn：停止时启动器随即退出、管道关闭，但它派生的进程忽略 SIGTERM 且不占管道——收尾时仍对整个进程组强制结束', async (t) => {
  const sandbox = makeSandbox(t);
  const pidFile = path.join(sandbox.root, 'worker.pid');
  const turn = startTurn(sandbox, { mode: 'launcher-silent-worker', fakeEnv: { FAKE_CODEBUDDY_WORKER_PID_FILE: pidFile } });
  await turn.firstDelta;
  const workerPid = await waitForFile(pidFile);
  t.after(() => { try { process.kill(workerPid, 'SIGKILL'); } catch (_error) { /* 已结束 */ } });
  const startedAt = Date.now();
  turn.handle.cancel();
  assert.deepEqual(await turn.handle.promise, { cancelled: true });
  assert.equal(Date.now() - startedAt < 400, true, '管道一关就收尾，早于 500ms 的升级定时器');
  assert.equal(await waitUntilDead(workerPid), true, '派生的进程没有留下');
});

test('terminateProcessTree：POSIX 对整个进程组发信号，发不了时退回只结束直接进程；没有 PID 时什么都不做', () => {
  const calls = [];
  const child = { pid: 4321, kill: (signal) => calls.push(['child.kill', signal]) };
  terminateProcessTree({ child, platform: 'linux', processKill: (pid, signal) => calls.push(['kill', pid, signal]) });
  terminateProcessTree({ child, platform: 'darwin', force: true, processKill: (pid, signal) => calls.push(['kill', pid, signal]) });
  terminateProcessTree({ child, platform: 'linux', force: true, processKill: () => { throw Object.assign(new Error('no such group'), { code: 'ESRCH' }); } });
  terminateProcessTree({ child: { pid: undefined, kill: () => calls.push(['unexpected']) }, platform: 'linux', processKill: () => calls.push(['unexpected']) });
  assert.deepEqual(calls, [['kill', -4321, 'SIGTERM'], ['kill', -4321, 'SIGKILL'], ['child.kill', 'SIGKILL']]);
});

test('terminateProcessTree：Windows 用系统目录下的 taskkill /T /F 结束进程树；退出时同步执行；taskkill 失败才退回只结束直接进程', () => {
  const calls = [];
  const child = { pid: 1234, kill: () => calls.push(['child.kill']) };
  const env = { SystemRoot: 'D:\\WINNT', PATH: 'C:\\evil' };
  let asyncCallback = null;
  const execFileImpl = (file, args, options, callback) => { calls.push(['execFile', file, args, options.windowsHide]); asyncCallback = callback; };
  const execFileSyncImpl = (file, args, options) => { calls.push(['execFileSync', file, args, options.windowsHide]); };
  terminateProcessTree({ child, platform: 'win32', env, execFileImpl, execFileSyncImpl, processKill: () => calls.push(['unexpected']) });
  assert.deepEqual(calls, [['execFile', 'D:\\WINNT\\System32\\taskkill.exe', ['/PID', '1234', '/T', '/F'], true]], '先不动直接进程，否则 taskkill 找不到进程树');
  asyncCallback(null);
  assert.equal(calls.length, 1);
  asyncCallback(new Error('taskkill failed'));
  assert.deepEqual(calls.at(-1), ['child.kill']);
  calls.length = 0;
  terminateProcessTree({ child, platform: 'win32', env: {}, sync: true, execFileImpl, execFileSyncImpl });
  assert.deepEqual(calls, [['execFileSync', 'C:\\Windows\\System32\\taskkill.exe', ['/PID', '1234', '/T', '/F'], true]]);
  calls.length = 0;
  terminateProcessTree({ child, platform: 'win32', env, sync: true, execFileImpl, execFileSyncImpl: () => { throw new Error('exit 128'); } });
  assert.deepEqual(calls, [['child.kill']]);
});

spawnTest('startTurn：工作目录不是真实的空目录时不启动命令行，也不替用户清理', async (t) => {
  const sandbox = makeSandbox(t);
  fs.mkdirSync(sandbox.workdir, { recursive: true });
  const leftover = path.join(sandbox.workdir, 'CODEBUDDY.md');
  fs.writeFileSync(leftover, '上一次运行留下的项目说明');
  assert.throws(() => startTurn(sandbox), providerError('WORKDIR_NOT_EMPTY', (error) => assert.ok(error.message.includes(sandbox.workdir), '提示里给出目录位置')));
  assert.equal(fs.readFileSync(leftover, 'utf8'), '上一次运行留下的项目说明');
  // 指向别处的符号链接、同名文件：都不当作工作目录
  const elsewhere = path.join(sandbox.root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  const linked = makeSandbox(t);
  fs.mkdirSync(path.dirname(linked.workdir), { recursive: true });
  fs.symlinkSync(elsewhere, linked.workdir);
  assertProviderError(() => startTurn(linked), 'WORKDIR_UNAVAILABLE');
  const blocked = makeSandbox(t);
  fs.mkdirSync(path.dirname(blocked.workdir), { recursive: true });
  fs.writeFileSync(blocked.workdir, '');
  assertProviderError(() => startTurn(blocked), 'WORKDIR_UNAVAILABLE');
  await pause(200);
  for (const item of [sandbox, linked, blocked]) assert.equal(fs.existsSync(item.recordFile), false, '命令行没有被启动');
  // 清空后可以正常对话，连续两轮都通过
  fs.rmSync(leftover);
  await startTurn(sandbox).handle.promise;
  assert.deepEqual(await startTurn(sandbox).handle.promise, { cancelled: false });
});

spawnTest('startTurn：没有指定会话的首轮没拿到可用的会话 ID 时，回复照常送达但以 SESSION_ID_MISSING 收尾；已指定会话时不要求', async (t) => {
  const missing = startTurn(makeSandbox(t), { mode: 'no-session' });
  await assert.rejects(missing.handle.promise, providerError('SESSION_ID_MISSING', (error) => assert.match(error.message, /下一次提问不会接着这次对话/)));
  assert.deepEqual(missing.deltas, ['你好', '，', '世界']);
  assert.deepEqual(missing.sessionIds, []);
  // 返回的 ID 进不了 --resume 参数：等同于没有
  const invalid = startTurn(makeSandbox(t), { fakeEnv: { FAKE_CODEBUDDY_SESSION_ID: '--dangerously-skip-permissions' } });
  await assert.rejects(invalid.handle.promise, providerError('SESSION_ID_MISSING'));
  assert.deepEqual(invalid.sessionIds, []);
  const resumed = startTurn(makeSandbox(t), { mode: 'no-session', config: { sessionId: 'sess-known-1' } });
  assert.deepEqual(await resumed.handle.promise, { cancelled: false });
});

spawnTest('startTurn：cancel() 之后子进程再输出的内容不再送达', async (t) => {
  const sandbox = makeSandbox(t);
  const turn = startTurn(sandbox, { mode: 'late-output' });
  await turn.firstDelta;
  turn.handle.cancel();
  assert.deepEqual(await turn.handle.promise, { cancelled: true });
  assert.deepEqual(turn.deltas, ['你好']);
});

spawnTest('startTurn：正常完成后内存登记已释放', async (t) => {
  const sandbox = makeSandbox(t);
  const before = carrierCount();
  const turn = startTurn(sandbox);
  await turn.handle.promise;
  assert.equal(carrierCount(), before);
});

spawnTest('startTurn：超时后报 TIMEOUT，并结束子进程', async (t) => {
  const sandbox = makeSandbox(t);
  const before = carrierCount();
  const startedAt = Date.now();
  // 超时要留够假命令行启动并写出记录的时间：整套单测并发跑时 Node 启动可能超过 400ms，记录还没写出就被强制结束
  const turn = startTurn(sandbox, { mode: 'hang', turnTimeoutMs: 1500 });
  await assert.rejects(turn.handle.promise, providerError('TIMEOUT'));
  assert.ok(Date.now() - startedAt >= 1450, '不早于设定的超时');
  assert.equal(isProcessAlive(readRecord(sandbox).pid), false);
  assert.equal(carrierCount(), before);
});

spawnTest('startTurn：超时遇到忽略 SIGTERM 的子进程同样能结束', async (t) => {
  const sandbox = makeSandbox(t);
  // 超时留够假命令行启动并写出记录的时间（同上）
  const turn = startTurn(sandbox, { mode: 'hang-ignore-term', turnTimeoutMs: 1500 });
  await assert.rejects(turn.handle.promise, providerError('TIMEOUT'));
  assert.equal(isProcessAlive(readRecord(sandbox).pid), false);
});

spawnTest('startTurn：模型未设置、会话 ID 非法、命令行不存在时同步抛错，不起进程也不建工作目录', async (t) => {
  const sandbox = makeSandbox(t);
  const before = carrierCount();
  assertProviderError(() => startTurn(sandbox, { config: { model: '' } }), 'MODEL_REQUIRED');
  assertProviderError(() => startTurn(sandbox, { config: { model: '--dangerously-skip-permissions' } }), 'MODEL_REQUIRED');
  assertProviderError(() => startTurn(sandbox, { config: { sessionId: '--yes' } }), 'SESSION_INVALID');
  assertProviderError(() => startTurn(sandbox, { config: { cliPath: path.join(sandbox.binDir, 'missing') } }), 'CLI_NOT_FOUND');
  assertProviderError(() => startTurn(sandbox, { config: { cliPath: '' }, fakeEnv: { PATH: sandbox.root } }), 'CLI_NOT_FOUND');
  await pause(300);
  assert.equal(fs.existsSync(sandbox.recordFile), false);
  assert.equal(fs.existsSync(sandbox.workdir), false);
  assert.equal(carrierCount(), before);
});

spawnTest('startTurn：有低内存任务在跑时报 BUSY，不起进程', async (t) => {
  const sandbox = makeSandbox(t);
  const leases = [{ memoryMode: 'low', memoryConfig: { profileId: 'p', policyDigest: 'd', validatedEvidenceId: 'e' } }];
  const unregister = registerMemoryGovernor({ snapshot: () => ({ activeLeaseCount: leases.length, activeLeases: leases }) });
  t.after(() => { leases.length = 0; assert.equal(unregister(), true); });
  const before = carrierCount();

  assertProviderError(() => startTurn(sandbox), 'BUSY');
  await pause(300);
  assert.equal(fs.existsSync(sandbox.recordFile), false, '被拒绝时不应启动命令行');
  assert.equal(carrierCount(), before);

  // 低内存任务结束后恢复可用
  leases.length = 0;
  const turn = startTurn(sandbox);
  assert.deepEqual(await turn.handle.promise, { cancelled: false });
});

spawnTest('startTurn：文件存在但无法执行时报 CLI_START_FAILED', async (t) => {
  const sandbox = makeSandbox(t);
  fs.chmodSync(sandbox.cliPath, 0o644);
  const turn = startTurn(sandbox);
  await assert.rejects(turn.handle.promise, providerError('CLI_START_FAILED'));
  assert.deepEqual(turn.deltas, []);
});

test('startTurn：进程没能启动时内存登记也应释放', { ...SPAWN_TEST, ...skipOnWindows }, async (t) => {
  const sandbox = makeSandbox(t);
  fs.chmodSync(sandbox.cliPath, 0o644);
  const before = carrierCount();
  const turn = startTurn(sandbox);
  await assert.rejects(turn.handle.promise, providerError('CLI_START_FAILED'));
  await pause(100);
  assert.equal(carrierCount(), before);
});
