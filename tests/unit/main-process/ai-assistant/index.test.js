'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAiAssistant } = require('../../../../src/main-process/ai-assistant');
const { KEYS } = require('../../../../src/main-process/ai-assistant/settings');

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

function createHarness({ stored = {}, background = true, runtime = true, secretStore = createSecretStore(), showError = null, fetchImpl = null } = {}) {
  const values = new Map(Object.entries(stored));
  const state = {
    background, runtime, showError, values, writes: [], activity: 0, stateChanges: 0, logs: [],
    window: { alive: false, shows: 0, destroys: 0, sent: [], layouts: [], drags: [], refreshes: 0, options: null }
  };
  const database = {
    getSetting: (key) => (values.has(key) ? values.get(key) : null),
    setSetting: (key, value) => { state.writes.push(key); values.set(key, value); }
  };
  const webContents = { id: 'float' };
  const assistant = createAiAssistant({
    database,
    secretStore,
    floatWindowOptions: { htmlPath: '/app/assistant.html' },
    runtimeAllowed: () => state.runtime,
    isBackgroundActive: () => state.background,
    getWorkingDirectory: () => '/tmp/ai-assistant-unit/workdir',
    getHomeDirectory: () => '/nonexistent-home',
    env: {},
    platform: 'linux',
    fetchImpl,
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
        describe: () => ({ type: 'layout', mode: 'dot', direction: 'left', dotDiameter: options.getSizes().dotDiameter, capsuleWidth: options.getSizes().capsuleWidth, maxReplyHeight: 500, shadowMargin: 12, replyGap: 8 })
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
    [settings.enabled, settings.idleSeconds, settings.dotDiameter, settings.capsuleWidth, settings.provider, settings.backgroundActive, settings.encryptionAvailable],
    [false, 20, 48, 420, 'workbuddy', true, true]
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

test('取消「开启应用后台」时：结束对话、收起浮窗并把 AI助手 改为未启用', () => {
  const { assistant, state } = createHarness({ stored: { [KEYS.enabled]: '1' } });
  assistant.start();
  assistant.forceDisable();
  assert.equal(state.window.alive, false);
  assert.equal(state.values.get(KEYS.enabled), '0');
  assert.equal(assistant.getSettings().enabled, false);
  assert.equal(state.stateChanges, 1);
  // 本来就未启用时不多写库
  const idle = createHarness();
  idle.assistant.forceDisable();
  assert.deepEqual(idle.state.writes, []);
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
  const { assistant, state, secretStore } = createHarness();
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

test('浮窗配置含尺寸与缩回时间；缩回时清空对话并把窗口收回圆点', () => {
  const { assistant, state } = createHarness({ stored: { [KEYS.enabled]: '1', [KEYS.idleSeconds]: '35' } });
  assistant.start();
  const config = assistant.getWindowConfig();
  assert.deepEqual([config.type, config.idleSeconds, config.dotDiameter, config.capsuleWidth, config.generating], ['config', 35, 48, 420, false]);
  assistant.applyWindowLayout({ mode: 'capsule' });
  assistant.dragWindow({ phase: 'start' });
  assistant.collapseWindow();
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
