// 「通用设置 + AI助手」集成测试（v3.2.26）
//   覆盖：
//   1. 真实主库（AppDatabase）上的默认值、启用前提（需开启应用后台）、联动（关后台即关 AI助手）与重开库后的读回；
//   2. WorkBuddy 接入：真实起子进程跑假命令行——流式回复逐段到达、首轮会话 ID 回填主库、次轮带 --resume 续接、
//      命令行参数只含聊天所需项（--tools "" / --strict-mcp-config，无任何放权参数）、提示词经 stdin 传入、工作目录为专用目录；
//   3. 直连接入：对本机临时 HTTP 服务发真实流式请求——鉴权头、历史消息、缩回后历史清空；
//   4. 落库内容：API Key 只有密文，对话内容不进主库、不进日志。
//
// 托盘、浮窗窗口、开机自启动登记均为替身（不建真实窗口、不改系统设置）；数据库、子进程、HTTP 请求是真实的，全部在临时目录内。
//
// 用法：node scripts/integration/ai-assistant-pipeline.js

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { AppDatabase } = require('../../src/backend/database');
const { createAppBackground } = require('../../src/main-process/app-background');
const { createAiAssistant } = require('../../src/main-process/ai-assistant');
const { KEYS } = require('../../src/main-process/ai-assistant/settings');

const FAKE_CLI = path.resolve(__dirname, '../../tests/fixtures/fake-codebuddy.js');
const API_KEY = 'sk-integration-secret-5566778899';
const MODELS_FILE_SECRET = 'sk-models-json-secret-998877';
const FORBIDDEN_FLAGS = ['-y', '--yes', '--permission-mode', '--allowedTools', '--allowed-tools', '--dangerously-skip-permissions', '--add-dir'];
let passed = 0;
const failures = [];

async function check(label, work) {
  try {
    await work();
    passed += 1;
    console.log(`PASS ${label}`);
  } catch (error) {
    failures.push(`${label}\n  ${error && error.stack ? error.stack : error}`);
    console.error(`FAIL ${label}`);
  }
}

// 假加密：与明文不同、可还原；真实环境由系统加密（safeStorage）承担。
const secretStore = Object.freeze({
  isAvailable: () => true,
  encrypt: (plain) => `cipher:${Buffer.from([...plain].reverse().join(''), 'utf8').toString('base64')}`,
  decrypt: (stored) => [...Buffer.from(stored.slice(7), 'base64').toString('utf8')].reverse().join('')
});

// 假命令行的入口：macOS / Linux 用转调脚本；Windows 上直接填脚本路径，由 node 运行。
function prepareCli(tempDir) {
  if (process.platform === 'win32') return FAKE_CLI;
  const cliPath = path.join(tempDir, 'bin', 'codebuddy');
  fs.mkdirSync(path.dirname(cliPath), { recursive: true });
  fs.writeFileSync(cliPath, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLI}" "$@"\n`);
  fs.chmodSync(cliPath, 0o755);
  return cliPath;
}

function startSseServer() {
  const requests = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push({ url: request.url, method: request.method, authorization: request.headers.authorization, body });
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const parts = [`第${requests.length}轮`, '：', '收到'];
      let index = 0;
      const timer = setInterval(() => {
        if (index < parts.length) {
          response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: parts[index] } }] })}\n\n`);
          index += 1;
          return;
        }
        clearInterval(timer);
        response.end('data: [DONE]\n\n');
      }, 5);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, requests, baseUrl: `http://127.0.0.1:${server.address().port}/v1` }));
  });
}

function bootRuntime(database, { tempDir, recordFile }) {
  const state = { trays: 0, trayAlive: false, loginItem: false, windowAlive: false, events: [], logs: [], activity: 0 };
  let assistant = null;
  const background = createAppBackground({
    database: {
      getSetting: (key) => database.getSetting(key),
      setSetting: (key, value) => database.setSetting(key, value),
      setSettings: (entries) => database.setSettings(entries)
    },
    loginItem: {
      getState: () => ({ supported: true, enabled: state.loginItem, reason: '' }),
      setEnabled: (enabled) => { state.loginItem = enabled === true; return { supported: true, enabled: state.loginItem, reason: '' }; },
      wasLaunchedAtLogin: () => false
    },
    runtimeAllowed: () => true,
    argv: [],
    trayOptions: {
      createTray: () => {
        state.trays += 1;
        state.trayAlive = true;
        return { setToolTip() {}, on() {}, setContextMenu() {}, isDestroyed: () => !state.trayAlive, destroy: () => { state.trayAlive = false; } };
      },
      buildMenu: (template) => ({ template }),
      loadIcon: () => ({ resize: () => ({}) }),
      platform: process.platform,
      tooltip: '清结算小助手'
    },
    getAssistantMenuState: () => assistant.getMenuState(),
    onOpenMainWindow: () => {},
    onToggleAssistant: (checked) => assistant.setEnabled(checked),
    onQuit: () => {},
    getBackgroundDisabledWrites: () => assistant.backgroundDisabledWrites(),
    onBackgroundDisabled: () => assistant.handleBackgroundDisabled(),
    appendActivityLogEntry: (entry) => state.logs.push(entry)
  });
  assistant = createAiAssistant({
    database: {
      getSetting: (key) => database.getSetting(key),
      setSetting: (key, value) => database.setSetting(key, value),
      setSettings: (entries) => database.setSettings(entries)
    },
    secretStore,
    floatWindowOptions: {},
    runtimeAllowed: () => true,
    isBackgroundActive: () => background.isTrayAlive(),
    getWorkingDirectory: () => path.join(tempDir, 'userData', 'ai-assistant', 'workdir'),
    getHomeDirectory: () => path.join(tempDir, 'home'),
    env: {
      ...process.env,
      PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ''}`,
      // 只读临时目录里的模型清单，不读开发机上真实的 WorkBuddy 配置目录
      CODEBUDDY_CONFIG_DIR: '',
      FAKE_CODEBUDDY_MODE: 'stream',
      FAKE_CODEBUDDY_RECORD: recordFile,
      FAKE_CODEBUDDY_SESSION_ID: 'sess-integration-0001',
      FAKE_CODEBUDDY_DELTAS: JSON.stringify(['流式', '回复', '完成'])
    },
    platform: process.platform,
    onStateChanged: () => background.refreshTrayMenu(),
    notifyUserActivity: () => { state.activity += 1; },
    appendActivityLogEntry: (entry) => state.logs.push(entry),
    createFloatWindowImpl: (options) => ({
      show: () => { state.windowAlive = true; return true; },
      destroy: () => { if (state.windowAlive) options.onClosed(); state.windowAlive = false; },
      isAlive: () => state.windowAlive,
      isSender: () => state.windowAlive,
      send: (event) => { state.events.push(event); return state.windowAlive; },
      applyLayout: () => true,
      drag: () => true,
      refresh: () => true,
      describe: () => ({ type: 'layout', mode: 'dot', direction: 'left', ...options.getSizes(), maxReplyHeight: 500, shadowMargin: 12, replyGap: 8 })
    })
  });
  async function turn(text) {
    const receipt = assistant.sendMessage(text);
    assert.equal(receipt.status, 'accepted');
    const until = Date.now() + 20000;
    for (;;) {
      const end = state.events.find((event) => event.type === 'turn-end' && event.turnId === receipt.turnId);
      if (end) {
        return { end, text: state.events.filter((event) => event.type === 'delta' && event.turnId === receipt.turnId).map((event) => event.text).join('') };
      }
      if (Date.now() > until) throw new Error('等待对话结束超时');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  return { background, assistant, state, turn };
}

async function run() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-assistant-pipeline-'));
  const dbPath = path.join(tempDir, 'tool-data.sqlite');
  const recordFile = path.join(tempDir, 'record.json');
  const cliPath = prepareCli(tempDir);
  // WorkBuddy 的自定义模型清单（只接清单里的模型）；真实文件里还有各模型的密钥，这里一并放上以确认不会被带出去
  fs.mkdirSync(path.join(tempDir, 'home', '.codebuddy'), { recursive: true });
  fs.writeFileSync(path.join(tempDir, 'home', '.codebuddy', 'models.json'), JSON.stringify({
    models: [{ id: 'corp-gpt', name: '公司模型', apiKey: MODELS_FILE_SECRET, url: 'https://llm.example.test/v1' }]
  }));
  const sse = await startSseServer();
  let database = null;
  let runtime = null;
  const readRecord = () => JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  const settingsDump = () => JSON.stringify(database.db.prepare('SELECT * FROM app_settings ORDER BY setting_key').all());
  try {
    database = new AppDatabase(dbPath);
    database.init();
    runtime = bootRuntime(database, { tempDir, recordFile });

    await check('默认值：应用后台开启（未写库）、开机自启动关闭、AI助手 未启用；启动后有托盘、无浮窗', async () => {
      assert.equal(database.getSetting('general_background_enabled'), null);
      assert.equal(runtime.background.start(), true);
      assert.equal(runtime.assistant.start(), false);
      const general = runtime.background.getSettings();
      assert.deepEqual([general.backgroundEnabled, general.trayActive, general.launchAtLogin], [true, true, false]);
      const settings = runtime.assistant.getSettings();
      assert.deepEqual([settings.enabled, settings.idleSeconds, settings.dotDiameter, settings.capsuleWidth, settings.backgroundActive], [false, 20, 48, 420, true]);
      assert.equal(runtime.state.windowAlive, false);
      assert.equal(runtime.background.shouldHideOnClose({}), true, '后台开启时点 × 隐藏到托盘');
    });

    await check('启用 AI助手 并保存设置：写入真实主库，重开数据库后原样读回并自动显示浮窗', async () => {
      assert.equal(runtime.assistant.setEnabled(true).enabled, true);
      assert.equal(runtime.state.windowAlive, true);
      const saved = runtime.assistant.saveSettings({ idleSeconds: 45, dotDiameter: 56, capsuleWidth: 480, workbuddyModel: 'corp-gpt', workbuddyCliPath: cliPath });
      assert.equal(saved.status, 'success');
      const rejected = runtime.assistant.saveSettings({ idleSeconds: 9999 });
      assert.deepEqual([rejected.status, rejected.field, rejected.idleSeconds], ['error', 'idleSeconds', 45]);
      runtime.assistant.dispose();
      runtime.background.dispose();
      database.close();
      database = new AppDatabase(dbPath);
      database.init();
      runtime = bootRuntime(database, { tempDir, recordFile });
      assert.equal(runtime.background.start(), true);
      assert.equal(runtime.assistant.start(), true);
      const settings = runtime.assistant.getSettings();
      assert.deepEqual(
        [settings.enabled, settings.idleSeconds, settings.dotDiameter, settings.capsuleWidth, settings.workbuddyModel, settings.workbuddyCliPath],
        [true, 45, 56, 480, 'corp-gpt', cliPath]
      );
      assert.equal(runtime.assistant.getWindowConfig().idleSeconds, 45);
    });

    await check('WorkBuddy 接入首轮：真实子进程的流式回复逐段到达，会话 ID 回填主库', async () => {
      const { end, text } = await runtime.turn('集成测试的第一个问题');
      assert.deepEqual([end.reason, text], ['completed', '流式回复完成']);
      assert.equal(database.getSetting(KEYS.workbuddySessionId), 'sess-integration-0001');
      assert.equal(runtime.assistant.getSettings().workbuddySessionId, 'sess-integration-0001');
    });

    await check('WorkBuddy 接入的命令行：仅聊天——禁用全部工具、不加载 MCP、无放权参数；提示词走 stdin；工作目录为专用目录', async () => {
      const record = readRecord();
      const args = record.argv;
      assert.equal(args[args.indexOf('--tools') + 1], '', '--tools 后是空串');
      for (const required of ['-p', '--strict-mcp-config', '--include-partial-messages']) assert.ok(args.includes(required), `缺少 ${required}`);
      assert.deepEqual([args[args.indexOf('--output-format') + 1], args[args.indexOf('--model') + 1]], ['stream-json', 'corp-gpt']);
      for (const flag of FORBIDDEN_FLAGS) assert.equal(args.includes(flag), false, `不应出现 ${flag}`);
      assert.equal(args.includes('--resume'), false, '首轮没有会话可续接');
      assert.equal(record.stdin, '集成测试的第一个问题');
      assert.equal(args.join('\n').includes('集成测试的第一个问题'), false, '提示词不出现在命令行参数里');
      assert.equal(fs.realpathSync(record.cwd), fs.realpathSync(path.join(tempDir, 'userData', 'ai-assistant', 'workdir')));
      assert.deepEqual(fs.readdirSync(record.cwd), [], '工作目录是空目录');
    });

    await check('WorkBuddy 接入次轮：带 --resume 续接同一会话；【新建会话】后不再续接', async () => {
      await runtime.turn('第二个问题');
      const resumed = readRecord().argv;
      assert.equal(resumed[resumed.indexOf('--resume') + 1], 'sess-integration-0001');
      assert.equal(runtime.assistant.newSession().workbuddySessionId, '');
      await runtime.turn('新会话的问题');
      assert.equal(readRecord().argv.includes('--resume'), false);
      assert.equal(database.getSetting(KEYS.workbuddySessionId), 'sess-integration-0001', '新会话的 ID 再次回填');
    });

    await check('WorkBuddy 接入只接自定义模型：默认模型不在清单里时不启动命令行', async () => {
      fs.rmSync(recordFile, { force: true });
      assert.equal(runtime.assistant.saveSettings({ workbuddyModel: 'some-builtin-model' }).status, 'success');
      const { end } = await runtime.turn('不该发出去的问题');
      assert.equal(end.reason, 'error');
      assert.match(end.message, /不在 WorkBuddy 的自定义模型清单里/);
      assert.equal(fs.existsSync(recordFile), false, '命令行没有被启动');
      assert.equal(runtime.assistant.saveSettings({ workbuddyModel: 'corp-gpt' }).status, 'success');
      await runtime.turn('恢复自定义模型后的问题');
      assert.equal(readRecord().stdin, '恢复自定义模型后的问题');
    });

    await check('直连接入：真实流式请求带鉴权头与本次展开的历史；缩回后历史清空', async () => {
      assert.equal(runtime.assistant.saveSettings({ provider: 'gateway', gatewayBaseUrl: sse.baseUrl, gatewayModel: 'corp-chat' }).status, 'success');
      assert.equal(runtime.assistant.setGatewayApiKey(API_KEY).hasGatewayApiKey, true);
      const first = await runtime.turn('直连第一问');
      assert.deepEqual([first.end.reason, first.text], ['completed', '第1轮：收到']);
      const second = await runtime.turn('直连第二问');
      assert.equal(second.text, '第2轮：收到');
      assert.deepEqual([sse.requests[0].method, sse.requests[0].url, sse.requests[0].authorization], ['POST', '/v1/chat/completions', `Bearer ${API_KEY}`]);
      assert.deepEqual(sse.requests[0].body, { model: 'corp-chat', stream: true, messages: [{ role: 'user', content: '直连第一问' }] });
      assert.deepEqual(sse.requests[1].body.messages, [
        { role: 'user', content: '直连第一问' }, { role: 'assistant', content: '第1轮：收到' }, { role: 'user', content: '直连第二问' }
      ]);
      runtime.assistant.collapseWindow();
      await runtime.turn('缩回后的新问题');
      assert.deepEqual(sse.requests[2].body.messages, [{ role: 'user', content: '缩回后的新问题' }]);
    });

    await check('落库与日志：API Key 只有密文；对话内容、Key 明文都不进主库和日志，也不回传设置页', async () => {
      const dump = settingsDump();
      assert.equal(dump.includes(API_KEY), false);
      assert.equal(database.getSetting(KEYS.gatewayApiKey).startsWith('cipher:'), true);
      for (const text of ['集成测试的第一个问题', '直连第一问', '流式回复完成', '第1轮']) {
        assert.equal(dump.includes(text), false, `主库不应含对话内容：${text}`);
        assert.equal(JSON.stringify(runtime.state.logs).includes(text), false, `日志不应含对话内容：${text}`);
      }
      assert.equal(JSON.stringify(runtime.state.logs).includes(API_KEY), false);
      assert.equal(JSON.stringify(runtime.assistant.getSettings()).includes(API_KEY), false);
      // WorkBuddy 模型清单里的密钥：不进主库、日志、模型建议项和命令行参数
      assert.equal(dump.includes(MODELS_FILE_SECRET), false);
      assert.equal(JSON.stringify(runtime.state.logs).includes(MODELS_FILE_SECRET), false);
      assert.deepEqual(runtime.assistant.listModels().models, [{ id: 'corp-gpt', name: '公司模型' }]);
      assert.equal(JSON.stringify(readRecord().argv).includes(MODELS_FILE_SECRET), false);
    });

    await check('取消「开启应用后台」：同步关闭 AI助手 并收起浮窗、销毁托盘，点 × 不再隐藏；之后不能单独启用 AI助手', async () => {
      const result = await runtime.background.setBackgroundEnabled(false);
      assert.deepEqual([result.status, result.backgroundEnabled, result.trayActive], ['success', false, false]);
      assert.equal(runtime.state.windowAlive, false);
      assert.equal(database.getSetting(KEYS.enabled), '0');
      assert.equal(database.getSetting('general_background_enabled'), '0');
      assert.equal(runtime.background.shouldHideOnClose({}), false);
      const refused = runtime.assistant.setEnabled(true);
      assert.deepEqual([refused.status, refused.enabled], ['error', false]);
      // 重新开启后台后可以再启用
      assert.equal((await runtime.background.setBackgroundEnabled(true)).trayActive, true);
      assert.equal(runtime.assistant.setEnabled(true).enabled, true);
      assert.equal(runtime.state.windowAlive, true);
    });

    await check('开机自启动：勾选与取消都以登记结果为准，不写主库', async () => {
      const before = settingsDump();
      assert.equal(runtime.background.setLaunchAtLogin(true).launchAtLogin, true);
      assert.equal(runtime.background.setLaunchAtLogin(false).launchAtLogin, false);
      assert.equal(settingsDump(), before);
    });
  } finally {
    if (runtime) {
      runtime.assistant.dispose();
      runtime.background.dispose();
    }
    if (database && database.db) database.close();
    await new Promise((resolve) => sse.server.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  console.log(`==== ${passed}/${passed + failures.length} PASS ====`);
  if (failures.length) {
    console.error('FAILURES\n' + failures.join('\n'));
    process.exitCode = 1;
  }
}

run().catch((error) => {
  console.error('FAILURES', error);
  process.exitCode = 1;
});
