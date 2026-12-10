'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAiAssistant } = require('../../../../src/main-process/ai-assistant');
const { KEYS } = require('../../../../src/main-process/ai-assistant/settings');
const { themeForColor } = require('../../../../src/main-process/ai-assistant/appearance');

const API_KEY = 'sk-unit-test-secret-000111';

// 假加密：倒序加前缀；密文里不含明文。
function createSecretStore({ available = true } = {}) {
  const state = { available };
  return {
    state,
    isAvailable: () => state.available,
    encrypt: (plain) => `enc:${[...plain].reverse().join('')}`,
    decrypt: (stored) => [...stored.slice(4)].reverse().join('')
  };
}

function createHarness({
  stored = {}, background = true, runtime = true, secretStore = createSecretStore(), showError = null, fetchImpl = null,
  homeDir = '/nonexistent-home', env = {}, platform = 'linux', workdir = '/tmp/ai-assistant-unit/workdir'
} = {}) {
  const values = new Map(Object.entries(stored));
  const state = {
    background, runtime, showError, values, writes: [], activity: 0, stateChanges: 0, logs: [], quitting: false, quitPending: false,
    setSettingError: null, getSettingError: null,
    window: { alive: false, shows: 0, destroys: 0, sent: [], layouts: [], drags: [], refreshes: 0, options: null },
    history: { alive: false, shows: 0, destroys: 0, sent: [], options: null, showError: null }
  };
  const database = {
    getSetting: (key) => {
      if (state.getSettingError) throw state.getSettingError;
      return values.has(key) ? values.get(key) : null;
    },
    setSetting: (key, value) => {
      if (state.setSettingError) throw state.setSettingError;
      state.writes.push(key);
      values.set(key, value);
    },
    // 同一事务：出错时一项都不写
    setSettings: (entries) => {
      if (state.setSettingError) throw state.setSettingError;
      for (const [key, value] of entries) {
        state.writes.push(key);
        values.set(key, value);
      }
    }
  };
  const webContents = { id: 'float' };
  const assistant = createAiAssistant({
    database,
    secretStore,
    floatWindowOptions: { htmlPath: '/app/assistant.html' },
    historyWindowOptions: { htmlPath: '/app/history.html', preloadPath: '/app/history-preload.js' },
    runtimeAllowed: () => state.runtime,
    isBackgroundActive: () => state.background,
    getWorkingDirectory: () => workdir,
    getHomeDirectory: () => homeDir,
    // 不读开发机上真实的 WorkBuddy 配置目录
    env: { ...env, CODEBUDDY_CONFIG_DIR: '' },
    platform,
    fetchImpl,
    isQuitting: () => state.quitting,
    isQuitPending: () => state.quitPending,
    onStateChanged: () => { state.stateChanges += 1; },
    notifyUserActivity: () => { state.activity += 1; },
    appendActivityLogEntry: (entry) => state.logs.push(entry),
    createFloatWindowImpl: (options) => {
      state.window.options = options;
      return {
        show: () => { if (state.showError) throw state.showError; state.window.alive = true; state.window.shows += 1; return true; },
        destroy: () => { if (state.window.alive) options.onClosed(); state.window.alive = false; state.window.destroys += 1; },
        isAlive: () => state.window.alive,
        isSender: (sender) => state.window.alive && sender === webContents,
        send: (event) => { state.window.sent.push(event); return state.window.alive; },
        applyLayout: (request) => { state.window.layouts.push(request); return true; },
        drag: (request) => { state.window.drags.push(request); return true; },
        refresh: () => { state.window.refreshes += 1; return true; },
        describe: () => ({ type: 'layout', mode: 'dot', direction: 'left', dotDiameter: options.getSizes().dotDiameter, capsuleWidth: options.getSizes().capsuleWidth, maxReplyHeight: 500, shadowMargin: 12, replyGap: 8 }),
        workArea: () => (state.window.alive ? { x: 0, y: 0, width: 1440, height: 860 } : null)
      };
    },
    createHistoryWindowImpl: (options) => {
      state.history.options = options;
      return {
        show: () => { if (state.history.showError) throw state.history.showError; state.history.alive = true; state.history.shows += 1; return true; },
        destroy: () => { state.history.alive = false; state.history.destroys += 1; },
        isAlive: () => state.history.alive,
        send: (event) => { if (!state.history.alive) return false; state.history.sent.push(event); return true; }
      };
    }
  });
  return { assistant, state, webContents, secretStore };
}

test('默认未启用；设置页读到的内容不含 API Key（明文或密文），只有是否已设置', () => {
  const { assistant } = createHarness({ stored: { [KEYS.gatewayApiKey]: `enc:${[...API_KEY].reverse().join('')}` } });
  const settings = assistant.getSettings();
  assert.equal(settings.status, 'success');
  assert.deepEqual(
    [settings.enabled, settings.idleSeconds, settings.dotDiameter, settings.capsuleWidth, settings.replyHeight, settings.color, settings.defaultColor,
      settings.provider, settings.backgroundActive, settings.encryptionAvailable],
    [false, 20, 48, 280, 320, '#ffffff', '#ffffff', 'workbuddy', true, true]
  );
  assert.equal(settings.hasGatewayApiKey, true);
  const serialized = JSON.stringify(settings);
  assert.equal(serialized.includes(API_KEY), false);
  assert.equal(serialized.includes([...API_KEY].reverse().join('')), false);
  assert.deepEqual(assistant.getMenuState(), { checked: false, available: true });
});

test('启用以后台开启为前提：后台未开启时拒绝且不写库；后台开启时写库、显示浮窗并刷新托盘菜单', () => {
  const { assistant, state } = createHarness({ background: false });
  const refused = assistant.setEnabled(true);
  assert.deepEqual([refused.status, refused.field, refused.message, refused.enabled], ['error', 'enabled', '需先在 通用设置 勾选「开启应用后台」', false]);
  assert.deepEqual(state.writes, []);
  assert.equal(state.window.shows, 0);
  state.background = true;
  const enabled = assistant.setEnabled(true);
  assert.deepEqual([enabled.status, enabled.enabled], ['success', true]);
  assert.equal(state.values.get(KEYS.enabled), '1');
  assert.equal(state.window.shows, 1);
  assert.equal(state.stateChanges, 1);
  assert.equal(state.activity >= 1, true, '写库前先按用户活动处理');
  assert.deepEqual(assistant.getMenuState(), { checked: true, available: true });
  const disabled = assistant.setEnabled(false);
  assert.equal(disabled.enabled, false);
  assert.equal(state.window.alive, false);
  assert.equal(state.values.get(KEYS.enabled), '0');
});

test('浮窗显示失败时回滚为未启用并提示', () => {
  const { assistant, state } = createHarness({ showError: new Error('window creation failed') });
  const result = assistant.setEnabled(true);
  assert.deepEqual([result.status, result.field, result.enabled], ['error', 'enabled', false]);
  assert.equal(state.values.get(KEYS.enabled), '0');
  assert.equal(state.logs.length, 1);
  assert.equal(JSON.stringify(state.logs).includes('window creation failed'), false, '日志只记错误类别');
});

test('启动：已启用且后台开启才显示浮窗；预览 / 验收等运行方式下不显示', () => {
  const on = createHarness({ stored: { [KEYS.enabled]: '1' } });
  assert.equal(on.assistant.start(), true);
  assert.equal(on.state.window.shows, 1);
  const off = createHarness();
  assert.equal(off.assistant.start(), false);
  assert.equal(off.state.window.shows, 0);
  const noBackground = createHarness({ stored: { [KEYS.enabled]: '1' }, background: false });
  assert.equal(noBackground.assistant.start(), false);
  const noRuntime = createHarness({ stored: { [KEYS.enabled]: '1' }, runtime: false });
  assert.equal(noRuntime.assistant.start(), false);
  assert.equal(noRuntime.state.window.shows, 0);
  const failing = createHarness({ stored: { [KEYS.enabled]: '1' }, showError: new Error('x') });
  assert.equal(failing.assistant.start(), false, '浮窗建不出来不影响应用启动');
});

test('取消「开启应用后台」时：启用开关交给后台开关同一事务写入，本模块只给出要写的内容；提交后收起浮窗，自己不写库', () => {
  const { assistant, state } = createHarness({ stored: { [KEYS.enabled]: '1' } });
  assistant.start();
  assert.deepEqual(assistant.backgroundDisabledWrites(), [[KEYS.enabled, '0']]);
  assert.equal(state.window.alive, true, '只是询问要写什么，浮窗还在');
  assert.deepEqual(state.writes, []);
  // 调用方提交成功后
  state.values.set(KEYS.enabled, '0');
  assistant.handleBackgroundDisabled();
  assert.equal(state.window.alive, false);
  assert.deepEqual(state.writes, [], '收起浮窗不写库');
  assert.equal(assistant.getSettings().enabled, false);
  assert.equal(state.stateChanges, 1);
  // 本来就未启用时没有要写的
  const idle = createHarness();
  assert.deepEqual(idle.assistant.backgroundDisabledWrites(), []);
});

test('保存设置：非法值整次不写并指出字段；尺寸变化重新摆放浮窗，缩回时间即时下发', () => {
  const { assistant, state } = createHarness({ stored: { [KEYS.enabled]: '1' } });
  assistant.start();
  const invalid = assistant.saveSettings({ idleSeconds: 30, dotDiameter: 500 });
  assert.deepEqual([invalid.status, invalid.field, invalid.idleSeconds, invalid.dotDiameter], ['error', 'dotDiameter', 20, 48]);
  assert.equal(state.values.has(KEYS.idleSeconds), false);
  assert.equal(state.window.refreshes, 0);
  const saved = assistant.saveSettings({ dotDiameter: 64 });
  assert.deepEqual([saved.status, saved.dotDiameter], ['success', 64]);
  assert.equal(state.window.refreshes, 1);
  assert.equal(state.window.options.getSizes().dotDiameter, 64);
  assistant.saveSettings({ idleSeconds: 45 });
  assert.deepEqual(state.window.sent.at(-1), { type: 'config', idleSeconds: 45 });
  assert.equal(state.window.refreshes, 1, '只改缩回时间不重新摆放');
});

test('API Key：只以密文落库；加密不可用时拒绝保存；空值为清除', () => {
  const { assistant, state, secretStore } = createHarness({ stored: { [KEYS.gatewayBaseUrl]: 'https://a.example.test/v1' } });
  const saved = assistant.setGatewayApiKey(API_KEY);
  assert.deepEqual([saved.status, saved.hasGatewayApiKey], ['success', true]);
  assert.equal(JSON.stringify(saved).includes(API_KEY), false);
  const stored = state.values.get(KEYS.gatewayApiKey);
  assert.equal(stored.includes(API_KEY), false);
  assert.equal(stored.startsWith('enc:'), true);
  assert.equal(JSON.stringify(state.logs).includes(API_KEY), false);
  const cleared = assistant.setGatewayApiKey('');
  assert.equal(cleared.hasGatewayApiKey, false);
  assert.equal(state.values.get(KEYS.gatewayApiKey), '');
  secretStore.state.available = false;
  const refused = assistant.setGatewayApiKey(API_KEY);
  assert.deepEqual([refused.status, refused.field, refused.encryptionAvailable], ['error', 'gatewayApiKey', false]);
  assert.equal(state.values.get(KEYS.gatewayApiKey), '');
});

test('【新建会话】清空指定会话；浮窗位置由拖动保存', () => {
  const { assistant, state } = createHarness({ stored: { [KEYS.workbuddySessionId]: 'c0ffee00-1111-2222-3333-444455556666' } });
  assert.equal(assistant.getSettings().workbuddySessionId, 'c0ffee00-1111-2222-3333-444455556666');
  assert.equal(assistant.newSession().workbuddySessionId, '');
  state.window.options.savePosition({ x: 300.4, y: 200.6 });
  assert.deepEqual(state.window.options.getSavedPosition(), { x: 300, y: 201 });
  assert.equal(JSON.stringify(assistant.getSettings()).includes('300'), false, '位置不属于设置页内容');
});

test('模型建议项读不到配置文件时返回空列表', () => {
  const { assistant } = createHarness();
  assert.deepEqual(assistant.listModels(), { status: 'success', models: [] });
});

test('浮窗来源校验：只有浮窗自己的 webContents 被认作来源；浮窗关闭后不再认', () => {
  const { assistant, state, webContents } = createHarness({ stored: { [KEYS.enabled]: '1' } });
  assert.equal(assistant.isWindowSender(webContents), false, '浮窗未显示');
  assistant.start();
  assert.equal(assistant.isWindowSender(webContents), true);
  assert.equal(assistant.isWindowSender({ id: 'main' }), false);
  assistant.dispose();
  assert.equal(assistant.isWindowSender(webContents), false);
  assert.equal(state.window.alive, false);
});

test('浮窗配置含尺寸与缩回时间；缩回只清对话，窗口由页面在收回动画结束后另行请求缩小', () => {
  const { assistant, state } = createHarness({ stored: { [KEYS.enabled]: '1', [KEYS.idleSeconds]: '35' } });
  assistant.start();
  const config = assistant.getWindowConfig();
  assert.deepEqual([config.type, config.idleSeconds, config.dotDiameter, config.capsuleWidth, config.generating], ['config', 35, 48, 280, false]);
  assert.deepEqual(config.theme, themeForColor('#ffffff'), '配色随配置一起给页面');
  assistant.applyWindowLayout({ mode: 'capsule' });
  assistant.dragWindow({ phase: 'start' });
  assistant.collapseWindow();
  assert.deepEqual(state.window.layouts, [{ mode: 'capsule' }], '缩回不改窗口');
  assistant.applyWindowLayout({ mode: 'dot' });
  assert.deepEqual(state.window.layouts, [{ mode: 'capsule' }, { mode: 'dot' }]);
  assert.deepEqual(state.window.drags, [{ phase: 'start' }]);
  assert.deepEqual(assistant.cancelTurn(), { cancelled: false });
});

test('直连接入一轮对话：请求只带用户输入与本次展开的历史，回复逐段推给浮窗；缩回后历史清空', async () => {
  const requests = [];
  const sse = (parts) => new Response(new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`));
      controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
      controller.close();
    }
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const fetchImpl = async (url, init) => {
    requests.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return sse(requests.length === 1 ? ['你', '好'] : ['再见']);
  };
  const { assistant, state } = createHarness({
    stored: { [KEYS.enabled]: '1', [KEYS.provider]: 'gateway', [KEYS.gatewayBaseUrl]: 'https://llm.example.test/v1', [KEYS.gatewayModel]: 'corp-gpt' },
    fetchImpl
  });
  assistant.setGatewayApiKey(API_KEY);
  assistant.start();
  const waitForEnd = async (turnId) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (state.window.sent.some((event) => event.type === 'turn-end' && event.turnId === turnId)) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('等待对话结束超时');
  };
  assert.deepEqual(assistant.sendMessage('第一句'), { status: 'accepted', turnId: 1 });
  await waitForEnd(1);
  assert.deepEqual(state.window.sent.filter((event) => event.turnId === 1).map((event) => event.text || event.reason || event.type), ['turn-start', '你', '好', 'completed']);
  assert.equal(requests[0].url, 'https://llm.example.test/v1/chat/completions');
  assert.deepEqual(requests[0].body.messages, [{ role: 'user', content: '第一句' }]);
  assert.equal(requests[0].body.model, 'corp-gpt');
  assert.equal(requests[0].body.stream, true);
  assert.equal('tools' in requests[0].body || 'functions' in requests[0].body, false, '仅聊天：不带任何工具定义');
  assistant.sendMessage('第二句');
  await waitForEnd(2);
  assert.deepEqual(requests[1].body.messages, [
    { role: 'user', content: '第一句' }, { role: 'assistant', content: '你好' }, { role: 'user', content: '第二句' }
  ]);
  assistant.collapseWindow();
  assistant.sendMessage('第三句');
  await waitForEnd(3);
  assert.deepEqual(requests[2].body.messages, [{ role: 'user', content: '第三句' }], '缩回后不保留对话');
  assert.equal(JSON.stringify(state.window.sent).includes(API_KEY), false);
  assert.equal(JSON.stringify(state.logs).includes(API_KEY), false);
});

test('接入配置不完整时发送：以错误结束并说明缺什么，日志只记错误类别、不记输入内容', async () => {
  const { assistant, state } = createHarness({ stored: { [KEYS.enabled]: '1' } });
  assistant.start();
  assert.equal(assistant.sendMessage('机密问题-不应进日志').status, 'accepted');
  const end = state.window.sent.find((event) => event.type === 'turn-end');
  assert.equal(end.reason, 'error');
  assert.match(end.message, /默认模型/);
  assert.equal(JSON.stringify(state.logs).includes('机密问题'), false);
  assert.deepEqual(state.logs.at(-1).details, ['MODEL_REQUIRED']);
});

test('退出清理：终止对话并销毁浮窗，重复调用不抛错', () => {
  const { assistant, state } = createHarness({ stored: { [KEYS.enabled]: '1' } });
  assistant.start();
  assert.doesNotThrow(() => { assistant.stopAllTurns(); assistant.dispose(); assistant.dispose(); });
  assert.equal(state.window.alive, false);
  assert.equal(state.values.get(KEYS.enabled), '1', '退出不改变启用设置');
});

// ---- 以下为 Codex 第 1 轮审查后补的回归用例 ----

const fsNode = require('node:fs');
const osNode = require('node:os');
const pathNode = require('node:path');
const FAKE_CLI = pathNode.resolve(__dirname, '../../../fixtures/fake-codebuddy.js');

function sseResponse(parts) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`));
      controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
      controller.close();
    }
  }), { status: 200 });
}

async function waitForTurnEnd(state, turnId) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const end = state.window.sent.find((event) => event.type === 'turn-end' && event.turnId === turnId);
    if (end) return end;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('等待对话结束超时');
}

test('接口地址换到另一个服务：清除原服务的 API Key、清空对话历史并告知设置页；同一服务内改路径不清', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url: String(url), authorization: init.headers.Authorization, messages: JSON.parse(init.body).messages });
    return sseResponse(['答']);
  };
  const { assistant, state } = createHarness({
    stored: { [KEYS.enabled]: '1', [KEYS.provider]: 'gateway', [KEYS.gatewayBaseUrl]: 'https://a.example.test/v1', [KEYS.gatewayModel]: 'corp-gpt' },
    fetchImpl
  });
  assistant.setGatewayApiKey(API_KEY);
  assistant.start();
  assistant.sendMessage('只给 A 的问题');
  await waitForTurnEnd(state, 1);
  // 同一服务内改路径：Key 保留
  const samePlace = assistant.saveSettings({ gatewayBaseUrl: 'https://a.example.test/api/v2' });
  assert.deepEqual([samePlace.status, samePlace.hasGatewayApiKey, 'gatewayKeyCleared' in samePlace], ['success', true, false]);
  // 换到另一个服务：Key 清除
  const moved = assistant.saveSettings({ gatewayBaseUrl: 'https://b.example.test/v1' });
  assert.deepEqual([moved.status, moved.hasGatewayApiKey, moved.gatewayKeyCleared], ['success', false, true]);
  assert.equal(state.values.get(KEYS.gatewayApiKey), '');
  // 没有 Key 时不向 B 发任何请求
  assistant.sendMessage('第二个问题');
  const refused = await waitForTurnEnd(state, 2);
  assert.match(refused.message, /API Key/);
  assert.equal(requests.length, 1, 'B 没有收到请求');
  // 为 B 单独配置 Key 后：只带 B 的 Key，不带在 A 的对话
  assistant.setGatewayApiKey('sk-for-b-only-222');
  assistant.sendMessage('给 B 的问题');
  await waitForTurnEnd(state, 3);
  assert.equal(requests[1].url, 'https://b.example.test/v1/chat/completions');
  assert.equal(requests[1].authorization, 'Bearer sk-for-b-only-222');
  assert.deepEqual(requests[1].messages, [{ role: 'user', content: '给 B 的问题' }]);
  // 库里留着一个没有归属的 Key（没有地址）：填地址时清除，不把它交给这个地址
  const legacy = createHarness({ stored: { [KEYS.provider]: 'gateway', [KEYS.gatewayApiKey]: `enc:${[...API_KEY].reverse().join('')}` } });
  const filled = legacy.assistant.saveSettings({ gatewayBaseUrl: 'https://a.example.test/v1' });
  assert.deepEqual([filled.hasGatewayApiKey, filled.gatewayKeyCleared], [false, true]);
});

test('换接口地址时先清 Key 再写地址：清除失败则地址不变；把地址清空同样清除 Key，之后填新地址不会带上旧 Key', () => {
  const { assistant, state } = createHarness({ stored: { [KEYS.provider]: 'gateway', [KEYS.gatewayBaseUrl]: 'https://a.example.test/v1' } });
  assistant.setGatewayApiKey(API_KEY);
  const stored = state.values.get(KEYS.gatewayApiKey);
  state.setSettingError = Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' });
  assert.throws(() => assistant.saveSettings({ gatewayBaseUrl: 'https://b.example.test/v1' }), /保存 AI助手 设置失败/);
  assert.deepEqual([state.values.get(KEYS.gatewayBaseUrl), state.values.get(KEYS.gatewayApiKey)], ['https://a.example.test/v1', stored]);
  state.setSettingError = null;
  state.writes.length = 0;
  const emptied = assistant.saveSettings({ gatewayBaseUrl: '' });
  assert.deepEqual([emptied.gatewayBaseUrl, emptied.hasGatewayApiKey, emptied.gatewayKeyCleared], ['', false, true]);
  assert.deepEqual(state.writes, [KEYS.gatewayApiKey, KEYS.gatewayBaseUrl], 'Key 先于地址写入');
  const refilled = assistant.saveSettings({ gatewayBaseUrl: 'https://b.example.test/v1' });
  assert.deepEqual([refilled.hasGatewayApiKey, 'gatewayKeyCleared' in refilled], [false, false]);
});

test('接口地址：非本机地址必须 https，本机地址可用 http；不合要求时不保存并指出字段', () => {
  const { assistant, state } = createHarness();
  const refused = assistant.saveSettings({ gatewayBaseUrl: 'http://llm.corp.example/v1' });
  assert.deepEqual([refused.status, refused.field, refused.gatewayBaseUrl], ['error', 'gatewayBaseUrl', '']);
  assert.match(refused.message, /https/);
  assert.equal(state.values.has(KEYS.gatewayBaseUrl), false);
  for (const url of ['http://127.0.0.1:8080/v1', 'http://localhost:11434/v1', 'http://[::1]:8080/v1', 'https://llm.corp.example/v1']) {
    assert.equal(assistant.saveSettings({ gatewayBaseUrl: url }).status, 'success', url);
  }
  for (const url of ['http://127.0.0.1.evil.example/v1', 'http://localhost.evil.example/v1', 'http://10.0.0.8/v1']) {
    assert.equal(assistant.saveSettings({ gatewayBaseUrl: url }).status, 'error', url);
  }
});

test('圆点直径与胶囊宽度有缓存：拖动、调整回复区高度时不读主库；保存尺寸后才更新', () => {
  let reads = 0;
  const { assistant, state } = createHarness({ stored: { [KEYS.enabled]: '1' } });
  assistant.start();
  const original = state.values.get.bind(state.values);
  state.values.get = (key) => { reads += 1; return original(key); };
  state.values.has = ((has) => (key) => { reads += 1; return has(key); })(state.values.has.bind(state.values));
  const getSizes = state.window.options.getSizes;
  getSizes();
  const afterFirst = reads;
  for (let index = 0; index < 50; index += 1) getSizes();
  assert.equal(reads, afterFirst, '重复取尺寸不再读库');
  assistant.saveSettings({ capsuleWidth: 500 });
  assert.equal(getSizes().capsuleWidth, 500);
});

test('浮窗里的用户操作计入应用空闲判定；浮窗页面加载失败时回退为未启用并刷新托盘', () => {
  const { assistant, state } = createHarness({ stored: { [KEYS.enabled]: '1' } });
  assistant.start();
  const before = state.activity;
  assistant.noteWindowActivity();
  assert.equal(state.activity, before + 1);
  // 页面加载失败由浮窗窗口报上来
  const changes = state.stateChanges;
  state.window.alive = false;
  state.window.options.onLoadFailed();
  assert.equal(state.values.get(KEYS.enabled), '0');
  assert.equal(state.stateChanges, changes + 1);
  assert.deepEqual(state.logs.at(-1).details, ['FLOAT_WINDOW_LOAD_FAILED']);
  assert.equal(assistant.getSettings().enabled, false);
  // 是否处于退出流程原样交给浮窗窗口
  assert.equal(state.window.options.isQuitting(), false);
  state.quitting = true;
  assert.equal(state.window.options.isQuitting(), true);
});

// WorkBuddy 接入走真实子进程（假命令行）：自定义模型核对、会话 ID 回填的时序。
function createWorkbuddyHarness(t, { models = [{ id: 'corp-gpt', name: '公司模型' }], mode = 'stream', stored = {} } = {}) {
  const temp = fsNode.mkdtempSync(pathNode.join(osNode.tmpdir(), 'ai-assistant-index-'));
  t.after(() => fsNode.rmSync(temp, { recursive: true, force: true }));
  const home = pathNode.join(temp, 'home');
  fsNode.mkdirSync(pathNode.join(home, '.codebuddy'), { recursive: true });
  if (models) fsNode.writeFileSync(pathNode.join(home, '.codebuddy', 'models.json'), JSON.stringify({ models }));
  const bin = pathNode.join(temp, 'bin');
  fsNode.mkdirSync(bin);
  const cli = pathNode.join(bin, 'codebuddy');
  fsNode.writeFileSync(cli, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLI}" "$@"\n`);
  fsNode.chmodSync(cli, 0o755);
  const record = pathNode.join(temp, 'record.json');
  return {
    record,
    ...createHarness({
      stored: { [KEYS.enabled]: '1', [KEYS.workbuddyModel]: 'corp-gpt', [KEYS.workbuddyCliPath]: cli, ...stored },
      homeDir: home,
      workdir: pathNode.join(temp, 'workdir'),
      platform: process.platform,
      env: { ...process.env, FAKE_CODEBUDDY_MODE: mode, FAKE_CODEBUDDY_RECORD: record, FAKE_CODEBUDDY_SESSION_ID: 'sess-index-0001' }
    })
  };
}

const posixOnly = { skip: process.platform === 'win32' ? '假命令行的转调脚本只在 POSIX 上使用' : false };

test('WorkBuddy：默认模型不在自定义模型清单里、或读不到清单时不启动命令行', posixOnly, async (t) => {
  const builtin = createWorkbuddyHarness(t, { stored: { [KEYS.workbuddyModel]: 'builtin-model' } });
  builtin.assistant.start();
  builtin.assistant.sendMessage('问题');
  const notCustom = await waitForTurnEnd(builtin.state, 1);
  assert.equal(notCustom.reason, 'error');
  assert.match(notCustom.message, /不在 WorkBuddy 的自定义模型清单里/);
  assert.deepEqual(builtin.state.logs.at(-1).details, ['MODEL_NOT_CUSTOM']);
  assert.equal(fsNode.existsSync(builtin.record), false, '命令行没有被启动');

  const noList = createWorkbuddyHarness(t, { models: null });
  noList.assistant.start();
  noList.assistant.sendMessage('问题');
  const unavailable = await waitForTurnEnd(noList.state, 1);
  assert.match(unavailable.message, /没有读到 WorkBuddy 的自定义模型清单/);
  assert.equal(fsNode.existsSync(noList.record), false);

  const listed = createWorkbuddyHarness(t);
  listed.assistant.start();
  listed.assistant.sendMessage('问题');
  assert.equal((await waitForTurnEnd(listed.state, 1)).reason, 'completed');
  assert.equal(listed.state.values.get(KEYS.workbuddySessionId), 'sess-index-0001');
});

test('WorkBuddy：会话 ID 暂时写不进主库时留在内存，下一问照样续接，并在之后补写', posixOnly, async (t) => {
  const { assistant, state, record } = createWorkbuddyHarness(t);
  assistant.start();
  state.setSettingError = Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' });
  assistant.sendMessage('第一问');
  assert.equal((await waitForTurnEnd(state, 1)).reason, 'completed', '回填失败不影响本轮');
  assert.equal(state.values.has(KEYS.workbuddySessionId), false);
  assert.equal(state.logs.some((entry) => entry.message === 'AI助手会话 ID 未能保存'), true);
  // 主库仍写不进去：下一问仍然续接同一会话
  assistant.sendMessage('第二问');
  await waitForTurnEnd(state, 2);
  const args = JSON.parse(fsNode.readFileSync(record, 'utf8')).argv;
  assert.equal(args[args.indexOf('--resume') + 1], 'sess-index-0001');
  // 写锁释放后补写
  state.setSettingError = null;
  assert.equal(assistant.getSettings().workbuddySessionId, 'sess-index-0001');
  assert.equal(state.values.get(KEYS.workbuddySessionId), 'sess-index-0001');
});

test('WorkBuddy：首轮还没返回会话 ID 就点【新建会话】，被停止的那一轮不再回填', posixOnly, async (t) => {
  const { assistant, state, record } = createWorkbuddyHarness(t, { mode: 'late-init' });
  assistant.start();
  assistant.sendMessage('第一问');
  // 等命令行真正跑起来（读完 stdin 并装好信号处理）
  for (let attempt = 0; attempt < 400 && !fsNode.existsSync(record); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 100));
  // 新建会话：这一轮被停止，命令行此时才吐出会话 ID
  assert.equal(assistant.newSession().workbuddySessionId, '');
  assert.equal((await waitForTurnEnd(state, 1)).reason, 'cancelled');
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(state.values.get(KEYS.workbuddySessionId), '', '迟到的会话 ID 没有覆盖刚清空的设置');
  assert.equal(assistant.getSettings().workbuddySessionId, '');
});

// ---- 以下为 Codex 第 2 轮审查后补的回归用例 ----

test('API Key 只存到设置页上显示的那个接口地址名下：与已保存的地址不是同一个服务时拒绝保存；清除不受限', () => {
  const { assistant, state } = createHarness({ stored: { [KEYS.provider]: 'gateway', [KEYS.gatewayBaseUrl]: 'https://a.example.test/v1' } });
  // 页面上是新地址 B（还没保存成功 / 保存被拒），库里还是 A
  for (const shown of ['https://b.example.test/v1', '', 'not a url', 'http://a.example.test/v1']) {
    const refused = assistant.setGatewayApiKey('sk-for-b-only-333', shown);
    assert.deepEqual([refused.status, refused.field, refused.hasGatewayApiKey], ['error', 'gatewayApiKey', false], shown || '空');
    assert.match(refused.message, /接口地址尚未保存成功/);
  }
  assert.equal(state.values.has(KEYS.gatewayApiKey), false);
  // 同一个服务（路径、末尾斜杠不同也算）
  assert.equal(assistant.setGatewayApiKey(API_KEY, 'https://a.example.test/v1/').hasGatewayApiKey, true);
  assert.equal(assistant.setGatewayApiKey('', 'https://b.example.test/v1').hasGatewayApiKey, false, '清除不核对地址');
  // 还没保存接口地址时不存 Key：没有归属的 Key 会被之后填的任何地址拿到
  const fresh = createHarness({ stored: { [KEYS.provider]: 'gateway' } });
  for (const shown of ['', undefined]) {
    const early = fresh.assistant.setGatewayApiKey(API_KEY, shown);
    assert.deepEqual([early.status, early.field, early.hasGatewayApiKey], ['error', 'gatewayApiKey', false]);
    assert.match(early.message, /请先填写接口地址/);
  }
  assert.equal(fresh.state.values.has(KEYS.gatewayApiKey), false);
  assert.equal(fresh.assistant.setGatewayApiKey('').status, 'success', '清除不受限');
});

test('设置被校验拒绝时进行中的对话不受影响；接入上下文确实换了才停止对话、清空历史并让浮窗清掉旧问答', async () => {
  const requests = [];
  let release;
  const fetchImpl = async (_url, init) => {
    requests.push(JSON.parse(init.body).messages);
    if (requests.length === 2) await new Promise((resolve) => { release = resolve; });
    return sseResponse(['答']);
  };
  const { assistant, state } = createHarness({
    stored: { [KEYS.enabled]: '1', [KEYS.provider]: 'gateway', [KEYS.gatewayBaseUrl]: 'https://a.example.test/v1', [KEYS.gatewayModel]: 'corp-gpt' },
    fetchImpl
  });
  assistant.setGatewayApiKey(API_KEY);
  assistant.start();
  assistant.sendMessage('第一问');
  await waitForTurnEnd(state, 1);
  assistant.sendMessage('第二问');
  // 第二问进行中：填了不合法的地址与会话 ID
  assert.equal(assistant.saveSettings({ gatewayBaseUrl: 'ftp://nope' }).status, 'error');
  assert.equal(assistant.saveSettings({ workbuddySessionId: 'bad id!' }).status, 'error');
  assert.equal(assistant.saveSettings({ idleSeconds: 45 }).status, 'success');
  assert.equal(state.window.sent.some((event) => event.type === 'reset'), false);
  assert.equal(state.window.sent.some((event) => event.type === 'turn-end' && event.turnId === 2), false, '第二问还在进行');
  release();
  assert.equal((await waitForTurnEnd(state, 2)).reason, 'completed');
  assistant.sendMessage('第三问');
  await waitForTurnEnd(state, 3);
  assert.equal(requests[2].length, 5, '历史没有被清空');
  // 真的换了接入上下文
  for (const change of [
    () => assistant.saveSettings({ gatewayBaseUrl: 'https://a.example.test/v2' }),
    () => assistant.saveSettings({ workbuddySessionId: 'sess-other-1' }),
    () => assistant.saveSettings({ provider: 'workbuddy' }),
    () => assistant.newSession()
  ]) {
    state.window.sent.length = 0;
    change();
    assert.deepEqual(state.window.sent.filter((event) => event.type === 'reset'), [{ type: 'reset' }]);
  }
  assistant.saveSettings({ provider: 'gateway' });
  assistant.sendMessage('第四问');
  await waitForTurnEnd(state, 4);
  assert.deepEqual(requests[3], [{ role: 'user', content: '第四问' }]);
});

test('浮窗页面加载完成时把缩回时间直接推过去', () => {
  const { assistant, state } = createHarness({ stored: { [KEYS.enabled]: '1', [KEYS.idleSeconds]: '600' } });
  assistant.start();
  state.window.alive = true;
  state.window.options.onPageLoaded();
  assert.deepEqual(state.window.sent.at(-1), { type: 'config', idleSeconds: 600, theme: themeForColor('#ffffff') });
});

test('WorkBuddy：停止后命令行还没退出就退出应用——仍在收尾的那一轮也被当场强制结束', posixOnly, async (t) => {
  const { assistant, state, record } = createWorkbuddyHarness(t, { mode: 'hang-ignore-term' });
  assistant.start();
  assistant.sendMessage('第一问');
  for (let attempt = 0; attempt < 400 && !state.window.sent.some((event) => event.type === 'delta'); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  const { pid } = JSON.parse(fsNode.readFileSync(record, 'utf8'));
  // Esc：界面立刻结束；命令行忽略 SIGTERM，要等 500ms 后才会被强制结束
  assert.deepEqual(assistant.cancelTurn(), { cancelled: true });
  const alive = () => { try { process.kill(pid, 0); return true; } catch (_error) { return false; } };
  assert.equal(alive(), true);
  // 紧接着退出应用
  assistant.stopAllTurns();
  for (let attempt = 0; attempt < 30 && alive(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(alive(), false, '不依赖退出后不会再运行的定时器');
});

// ---- 以下为 Codex 第 3 轮审查后补的回归用例 ----

test('填回与原来等价的接入配置（地址末尾多一个 /、同一个会话 ID、同一种接入方式）不打断对话；浮窗页面重新加载则清空主进程里的对话', async () => {
  const requests = [];
  const fetchImpl = async (_url, init) => { requests.push(JSON.parse(init.body).messages); return sseResponse(['答']); };
  const { assistant, state } = createHarness({
    stored: {
      [KEYS.enabled]: '1', [KEYS.provider]: 'gateway', [KEYS.gatewayBaseUrl]: 'https://a.example.test/v1',
      [KEYS.gatewayModel]: 'corp-gpt', [KEYS.workbuddySessionId]: 'sess-kept-1'
    },
    fetchImpl
  });
  assistant.setGatewayApiKey(API_KEY);
  assistant.start();
  assistant.sendMessage('第一问');
  await waitForTurnEnd(state, 1);
  for (const patch of [{ gatewayBaseUrl: ' https://a.example.test/v1/ ' }, { workbuddySessionId: ' sess-kept-1 ' }, { provider: 'gateway' }]) {
    assert.equal(assistant.saveSettings(patch).status, 'success');
  }
  assert.equal(state.window.sent.some((event) => event.type === 'reset'), false);
  assistant.sendMessage('第二问');
  await waitForTurnEnd(state, 2);
  assert.equal(requests[1].length, 3, '历史还在');
  // 页面重新加载：界面上已是空白对话
  state.window.options.onPageLoaded();
  assistant.sendMessage('第三问');
  await waitForTurnEnd(state, 3);
  assert.deepEqual(requests[2], [{ role: 'user', content: '第三问' }]);
});

// ---- 以下为 Codex 第 4 轮审查后补的回归用例 ----

test('应用开始退出后不再受理新的提问；退出没成、应用继续运行时恢复', async () => {
  const { assistant, state } = createHarness({
    stored: { [KEYS.enabled]: '1', [KEYS.provider]: 'gateway', [KEYS.gatewayBaseUrl]: 'https://a.example.test/v1', [KEYS.gatewayModel]: 'corp-gpt' },
    fetchImpl: async () => sseResponse(['答'])
  });
  assistant.setGatewayApiKey(API_KEY);
  assistant.start();
  state.quitPending = true;
  assert.deepEqual(assistant.sendMessage('退出途中的提问'), { status: 'rejected', message: '' });
  assert.equal(state.window.sent.some((event) => event.type === 'turn-start'), false);
  state.quitPending = false;
  assert.equal(assistant.sendMessage('继续用').status, 'accepted');
  await waitForTurnEnd(state, 1);
});

test('浮窗页面进程异常结束：当场停止对话、关闭 AI助手 并记日志（与页面没加载出来同样处理）', async () => {
  let aborted = false;
  const fetchImpl = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
  });
  const { assistant, state } = createHarness({
    stored: { [KEYS.enabled]: '1', [KEYS.provider]: 'gateway', [KEYS.gatewayBaseUrl]: 'https://a.example.test/v1', [KEYS.gatewayModel]: 'corp-gpt' },
    fetchImpl
  });
  assistant.setGatewayApiKey(API_KEY);
  assistant.start();
  assistant.sendMessage('问到一半');
  await new Promise((resolve) => setImmediate(resolve));
  state.window.options.onLoadFailed('crashed');
  assert.equal(aborted, true, '进行中的请求已终止');
  assert.equal(state.values.get(KEYS.enabled), '0');
  assert.equal(state.logs.some((entry) => entry.message === 'AI助手浮窗页面异常结束，已关闭 AI助手' && JSON.stringify(entry).includes('FLOAT_WINDOW_CRASHED')), true);
  assert.equal(assistant.getMenuState().checked, false);
});

test('WorkBuddy：首轮会话 ID 到达时连主库都读不了——仍留在内存，下一问照样续接，并在之后补写', posixOnly, async (t) => {
  const { assistant, state, record } = createWorkbuddyHarness(t);
  assistant.start();
  assistant.sendMessage('第一问');
  // 进程已启动、输出还没到：此时主库开始读不了
  state.getSettingError = Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' });
  assert.equal((await waitForTurnEnd(state, 1)).reason, 'completed');
  state.getSettingError = null;
  assert.equal(state.values.has(KEYS.workbuddySessionId), false, '当时没写进去');
  assistant.sendMessage('第二问');
  await waitForTurnEnd(state, 2);
  const args = JSON.parse(fsNode.readFileSync(record, 'utf8')).argv;
  assert.equal(args[args.indexOf('--resume') + 1], 'sess-index-0001');
  assert.equal(state.values.get(KEYS.workbuddySessionId), 'sess-index-0001', '之后补写');
});

// ---- 以下为 Codex 第 5 轮审查后补的回归用例 ----

test('【新建会话】或换接入配置时主库写不进去：报告失败，眼前的对话与原来的会话都保持原样', async () => {
  const requests = [];
  const fetchImpl = async (_url, init) => { requests.push(JSON.parse(init.body).messages); return sseResponse(['答']); };
  const { assistant, state } = createHarness({
    stored: {
      [KEYS.enabled]: '1', [KEYS.provider]: 'gateway', [KEYS.gatewayBaseUrl]: 'https://a.example.test/v1',
      [KEYS.gatewayModel]: 'corp-gpt', [KEYS.workbuddySessionId]: 'sess-kept-1'
    },
    fetchImpl
  });
  assistant.setGatewayApiKey(API_KEY);
  assistant.start();
  assistant.sendMessage('第一问');
  await waitForTurnEnd(state, 1);
  state.setSettingError = Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' });
  assert.throws(() => assistant.newSession(), /database is locked/);
  assert.throws(() => assistant.saveSettings({ gatewayBaseUrl: 'https://b.example.test/v1' }), /保存 AI助手 设置失败/);
  assert.throws(() => assistant.saveSettings({ provider: 'workbuddy' }), /保存 AI助手 设置失败/);
  state.setSettingError = null;
  assert.equal(state.window.sent.some((event) => event.type === 'reset'), false, '浮窗里的问答没有被清掉');
  assert.equal(state.values.get(KEYS.workbuddySessionId), 'sess-kept-1');
  assistant.sendMessage('第二问');
  await waitForTurnEnd(state, 2);
  assert.equal(requests[1].length, 3, '历史还在');
  // 写得进去时：清空指定会话并清掉对话
  assert.equal(assistant.newSession().workbuddySessionId, '');
  assert.equal(state.window.sent.some((event) => event.type === 'reset'), true);
});

// ---- v3.2.27：右键菜单、聊天记录、对话框高度与浮窗颜色 ----

function gatewayHarness(replies = ['答']) {
  const fetchImpl = async () => sseResponse(replies);
  const harness = createHarness({
    stored: { [KEYS.enabled]: '1', [KEYS.provider]: 'gateway', [KEYS.gatewayBaseUrl]: 'https://a.example.test/v1', [KEYS.gatewayModel]: 'corp-gpt' },
    fetchImpl
  });
  harness.assistant.setGatewayApiKey(API_KEY);
  harness.assistant.start();
  return harness;
}

test('右键菜单只有【聊天记录】【关闭】：前者打开聊天记录窗口，后者与托盘取消勾选相同（写库、收起浮窗、刷新托盘）', () => {
  const { assistant, state } = createHarness({ stored: { [KEYS.enabled]: '1' } });
  assistant.start();
  const menu = state.window.options.contextMenu();
  assert.deepEqual(menu.map((item) => item.label), ['聊天记录', '关闭']);
  menu[0].click();
  assert.equal(state.history.shows, 1);
  // 聊天记录窗口在浮窗所在屏幕居中
  assert.deepEqual(state.history.options.getWorkArea(), { x: 0, y: 0, width: 1440, height: 860 });
  assert.equal(state.history.options.htmlPath, '/app/history.html');
  const changes = state.stateChanges;
  state.window.options.contextMenu()[1].click();
  assert.equal(state.values.get(KEYS.enabled), '0');
  assert.equal(state.window.alive, false);
  assert.equal(state.stateChanges, changes + 1);
  assert.deepEqual(assistant.getMenuState(), { checked: false, available: true });
  assert.equal(state.history.alive, true, '已打开的聊天记录窗口不跟着关');
});

test('右键【关闭】写库失败：保持启用、浮窗不动，只记日志；【聊天记录】打不开也只记日志', () => {
  const { assistant, state } = createHarness({ stored: { [KEYS.enabled]: '1' } });
  assistant.start();
  state.setSettingError = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
  assert.doesNotThrow(() => state.window.options.contextMenu()[1].click());
  assert.equal(state.values.get(KEYS.enabled), '1');
  assert.equal(state.window.alive, true);
  assert.equal(state.logs.some((entry) => entry.message === 'AI助手未能关闭'), true);
  state.history.showError = new Error('no window');
  assert.doesNotThrow(() => state.window.options.contextMenu()[0].click());
  assert.equal(state.logs.some((entry) => entry.message === 'AI助手聊天记录未能打开'), true);
  state.history.options.onLoadFailed();
  assert.deepEqual(state.logs.at(-1).details, ['HISTORY_WINDOW_LOAD_FAILED']);
});

test('聊天记录：本次运行内的问答跨缩回保留、按缩回分段，并推给已打开的聊天记录窗口；发给模型的历史照旧缩回即清', async () => {
  const { assistant, state } = gatewayHarness(['好的']);
  assistant.sendMessage('第一段的问题');
  await waitForTurnEnd(state, 1);
  assistant.collapseWindow();
  state.window.options.contextMenu()[0].click();
  // 窗口加载完成时由窗口模块推快照；这里直接取快照
  const first = state.history.options.getSnapshot();
  assert.deepEqual(first.entries.map((entry) => [entry.id, entry.conversationId, entry.question, entry.answer, entry.status]), [
    [1, 1, '第一段的问题', '好的', 'completed']
  ]);
  assert.equal(first.truncated, false);
  assistant.sendMessage('第二段的问题');
  await waitForTurnEnd(state, 2);
  const pushed = state.history.sent.filter((event) => event.type === 'upsert').map((event) => [event.entry.id, event.entry.conversationId, event.entry.status]);
  assert.deepEqual(pushed, [[2, 2, 'pending'], [2, 2, 'completed']], '缩回后另起一段，变化逐条推送');
  // 换接入上下文也另起一段
  assistant.saveSettings({ gatewayBaseUrl: 'https://b.example.test/v1' });
  assistant.setGatewayApiKey(API_KEY);
  assistant.sendMessage('第三段的问题');
  await waitForTurnEnd(state, 3);
  assert.deepEqual(state.history.options.getSnapshot().entries.map((entry) => entry.conversationId), [1, 2, 3]);
});

test('聊天记录只在内存：问答原文不写主库、不进日志、不出现在设置页读到的内容里', async () => {
  const { assistant, state } = gatewayHarness(['机密回复内容-甲乙丙']);
  assistant.sendMessage('机密问题内容-丁戊己');
  await waitForTurnEnd(state, 1);
  assistant.collapseWindow();
  const leaked = (text) => [...state.values.values()].some((value) => String(value).includes(text))
    || JSON.stringify(state.logs).includes(text)
    || JSON.stringify(assistant.getSettings()).includes(text);
  assert.equal(leaked('机密问题内容-丁戊己'), false);
  assert.equal(leaked('机密回复内容-甲乙丙'), false);
  assert.equal(state.history.options.getSnapshot().entries[0].question, '机密问题内容-丁戊己', '内存里有');
});

test('保存对话框高度重新摆放浮窗；保存颜色即时下发配色（与缩回时间同一次保存时合成一条）；非法颜色不写库', () => {
  const { assistant, state } = createHarness({ stored: { [KEYS.enabled]: '1' } });
  assistant.start();
  const saved = assistant.saveSettings({ replyHeight: 480 });
  assert.deepEqual([saved.status, saved.replyHeight], ['success', 480]);
  assert.equal(state.window.refreshes, 1);
  assert.equal(state.window.options.getSizes().replyHeight, 480);
  assistant.saveSettings({ color: '#1E293B' });
  assert.deepEqual(state.window.sent.at(-1), { type: 'config', theme: themeForColor('#1e293b') });
  assert.equal(state.window.sent.at(-1).theme.scheme, 'dark');
  assert.equal(state.window.refreshes, 1, '只改颜色不重新摆放');
  assistant.saveSettings({ idleSeconds: 30, color: '' });
  assert.deepEqual(state.window.sent.at(-1), { type: 'config', idleSeconds: 30, theme: themeForColor('#ffffff') });
  const before = state.window.sent.length;
  const invalid = assistant.saveSettings({ color: 'red' });
  assert.deepEqual([invalid.status, invalid.field], ['error', 'color']);
  assert.equal(state.window.sent.length, before);
  assert.equal(assistant.getWindowConfig().theme.color, '#ffffff');
});

test('退出清理同时销毁聊天记录窗口（否则主窗口关闭后应用不退出）', () => {
  const { assistant, state } = createHarness({ stored: { [KEYS.enabled]: '1' } });
  assistant.start();
  state.window.options.contextMenu()[0].click();
  assistant.dispose();
  assert.equal(state.history.alive, false);
  assert.equal(state.history.destroys, 1);
  assert.equal(state.window.alive, false);
});
