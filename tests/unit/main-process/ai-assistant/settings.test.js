'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  AssistantSettingsError,
  KEYS,
  LIMITS,
  PROVIDERS,
  createAssistantSettings,
  createSafeStorageSecretStore,
  isValidModelId,
  isValidSessionId,
  normalizeGatewayBaseUrl,
  normalizeWindowPosition,
  parseBoundedInteger
} = require('../../../../src/main-process/ai-assistant/settings');

const API_KEY = 'sk-test-9f8e7d6c5b4a';

// 内存版 app_settings：与 AppDatabase 的 getSetting / setSetting 同名
function createMemoryDatabase(initial = {}) {
  const store = new Map(Object.entries(initial));
  const writes = [];
  return {
    store,
    writes,
    getSetting: (key) => (store.has(key) ? store.get(key) : null),
    // 与 AppDatabase.setSettings 一样：同一事务，要么都写要么都不写
    batches: [],
    failBatch: null,
    setSettings(entries) {
      if (this.failBatch) throw this.failBatch;
      this.batches.push(entries.map(([key]) => key));
      for (const [key, value] of entries) store.set(key, value);
    },
    setSetting: (key, value) => {
      writes.push([key, value]);
      store.set(key, value);
    }
  };
}

// 假的系统加密：倒序再加前缀，足以区分「存的是明文」还是「存的是密文」
function createFakeSecretStore({ available = true } = {}) {
  const state = { available, encryptCalls: 0 };
  return {
    state,
    isAvailable: () => state.available,
    encrypt: (plain) => {
      state.encryptCalls += 1;
      return `enc:${[...plain].reverse().join('')}`;
    },
    decrypt: (stored) => {
      if (!String(stored).startsWith('enc:')) throw new Error('bad ciphertext');
      return [...String(stored).slice(4)].reverse().join('');
    }
  };
}

function createHarness({ initial, available } = {}) {
  const database = createMemoryDatabase(initial);
  const secretStore = createFakeSecretStore({ available });
  const settings = createAssistantSettings({ database, secretStore });
  return { database, secretStore, settings };
}

function assertSettingsError(fn, field) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof AssistantSettingsError, `应抛 AssistantSettingsError，实际：${error}`);
    assert.equal(error.field, field);
    assert.ok(error.message);
    return true;
  });
}

test('LIMITS：四个数字项的范围与默认值，且默认值落在范围内（v3.2.27 胶囊宽度默认 280、新增对话框高度；v3.2.29 缩回时间默认 5）', () => {
  assert.deepEqual(LIMITS, {
    idleSeconds: { min: 5, max: 600, defaultValue: 5 },
    dotDiameter: { min: 32, max: 96, defaultValue: 48 },
    capsuleWidth: { min: 280, max: 720, defaultValue: 280 },
    replyHeight: { min: 160, max: 960, defaultValue: 320 }
  });
  for (const limit of Object.values(LIMITS)) {
    assert.ok(limit.min <= limit.defaultValue && limit.defaultValue <= limit.max);
  }
  assert.ok(Object.isFrozen(LIMITS) && Object.isFrozen(LIMITS.idleSeconds));
  assert.deepEqual([...PROVIDERS], ['workbuddy', 'gateway']);
});

test('空库读出默认值：未启用、WorkBuddy 接入、未设置 Key、无窗口位置', () => {
  const { settings } = createHarness();
  assert.deepEqual(settings.read(), {
    enabled: false,
    idleSeconds: 5,
    dotDiameter: 48,
    capsuleWidth: 280,
    replyHeight: 320,
    color: '#ffffff',
    provider: 'workbuddy',
    workbuddyModel: '',
    workbuddySessionId: '',
    workbuddyCliPath: '',
    gatewayBaseUrl: '',
    gatewayModel: '',
    hasGatewayApiKey: false,
    windowPosition: null
  });
});

test('缩回时间默认值改为 5 秒：没保存过的读到 5（改其他项不会顺带存下它），保存过 20 的仍是 20', () => {
  const unsaved = createHarness({ initial: { [KEYS.enabled]: '1' } });
  assert.equal(unsaved.settings.read().idleSeconds, 5);
  assert.equal(unsaved.settings.savePatch({ dotDiameter: '64' }).idleSeconds, 5);
  assert.equal(unsaved.database.store.has(KEYS.idleSeconds), false);
  const saved = createHarness({ initial: { [KEYS.idleSeconds]: '20' } });
  assert.equal(saved.settings.read().idleSeconds, 20);
  assert.equal(saved.settings.savePatch({ dotDiameter: '64' }).idleSeconds, 20);
  assert.equal(saved.database.store.get(KEYS.idleSeconds), '20');
});

test('库里的值越界或不认识时按默认值读出，不抛错', () => {
  const { settings } = createHarness({
    initial: {
      [KEYS.idleSeconds]: '9999',
      [KEYS.dotDiameter]: 'abc',
      [KEYS.capsuleWidth]: '12.5',
      [KEYS.replyHeight]: '100',
      [KEYS.color]: 'red',
      [KEYS.provider]: 'something-else',
      [KEYS.enabled]: 'true',
      [KEYS.windowPosition]: '{not json'
    }
  });
  const current = settings.read();
  assert.equal(current.idleSeconds, 5);
  assert.equal(current.dotDiameter, 48);
  assert.equal(current.capsuleWidth, 280);
  assert.equal(current.replyHeight, 320);
  assert.equal(current.color, '#ffffff', '不认识的颜色按默认白色');
  assert.equal(current.provider, 'workbuddy');
  assert.equal(current.enabled, false, '只有 "1" 表示启用');
  assert.equal(current.windowPosition, null);
});

test('parseBoundedInteger：最小值、最大值及其两侧', () => {
  const limit = LIMITS.idleSeconds;
  assert.equal(parseBoundedInteger('5', limit), 5);
  assert.equal(parseBoundedInteger('600', limit), 600);
  assert.equal(parseBoundedInteger('4', limit), null);
  assert.equal(parseBoundedInteger('601', limit), null);
  assert.equal(parseBoundedInteger(5, limit), 5);
  assert.equal(parseBoundedInteger(600, limit), 600);
  assert.equal(parseBoundedInteger(4, limit), null);
  assert.equal(parseBoundedInteger(601, limit), null);
  assert.equal(parseBoundedInteger('0', limit), null);
  assert.equal(parseBoundedInteger('999999', limit), null);
  assert.equal(parseBoundedInteger('1000000', limit), null);
});

test('parseBoundedInteger：小数、负数、非数字、空值、带单位、科学计数一律无效', () => {
  const limit = LIMITS.idleSeconds;
  for (const value of [
    '20.5', 20.5, '20.0', '-20', -20, '+20', 'abc', '20s', '20 秒', '2e1', '0x14', '１２',
    '', '   ', null, undefined, NaN, Infinity, true, false, {}, '20 30'
  ]) {
    assert.equal(parseBoundedInteger(value, limit), null, `应无效：${String(value)}`);
  }
});

test('parseBoundedInteger：首尾空白忽略；前导零按十进制解析', () => {
  const limit = LIMITS.idleSeconds;
  assert.equal(parseBoundedInteger('  30  ', limit), 30);
  assert.equal(parseBoundedInteger('030', limit), 30);
  assert.equal(parseBoundedInteger('010', limit), 10, '不按八进制解析');
  assert.equal(parseBoundedInteger('0005', limit), 5);
  assert.equal(parseBoundedInteger('004', limit), null, '去掉前导零后仍越界');
});

test('isValidModelId：接受常见模型 ID 写法', () => {
  for (const value of ['gpt-4o', 'claude-sonnet-4.5', 'deepseek/deepseek-chat', 'org@model:latest', 'a', 'Qwen2.5+72B_instruct', 'x'.repeat(200)]) {
    assert.equal(isValidModelId(value), true, value);
  }
});

test('isValidModelId：拒绝能被当成命令行开关或夹带参数的输入', () => {
  for (const value of [
    '', ' ', '-y', '--yes', '--dangerously-skip-permissions', '-gpt', '.hidden', '/abs', '@scope', '+x', ':x', '_x',
    'gpt 4', 'gpt-4 --yes', 'gpt\t4', 'gpt-4\n', '\ngpt-4', 'gpt-4\r\n--yes', 'gpt"4', "gpt'4", 'gpt`4', 'gpt$4', 'gpt;4',
    'gpt|4', 'gpt&4', 'gpt=4', 'gpt\\4', 'gpt*4', 'gpt<4', 'gpt(4)', '模型', 'gpt\0', 'x'.repeat(201),
    null, undefined, 123, ['gpt-4'], { id: 'gpt-4' }
  ]) {
    assert.equal(isValidModelId(value), false, `应拒绝：${JSON.stringify(value)}`);
  }
});

test('isValidSessionId：接受 UUID 等写法，拒绝空格、引号、以 - 开头、斜杠等', () => {
  for (const value of ['0f8fad5b-d9cb-469f-a165-70867728950e', 'sess_01.A:b', 'a', 'x'.repeat(128)]) {
    assert.equal(isValidSessionId(value), true, value);
  }
  for (const value of [
    '', '-y', '--yes', '--permission-mode', '-abc', '.abc', '_abc', ':abc', 'a b', 'a"b', "a'b", 'a/b', 'a\\b', 'a@b', 'a+b',
    'abc\n', 'abc --yes', 'a;b', 'a$b', '会话', 'x'.repeat(129), null, undefined, 42, ['abc']
  ]) {
    assert.equal(isValidSessionId(value), false, `应拒绝：${JSON.stringify(value)}`);
  }
});

test('normalizeGatewayBaseUrl：去掉末尾斜杠、查询串与片段；空值为空串', () => {
  assert.equal(normalizeGatewayBaseUrl(''), '');
  assert.equal(normalizeGatewayBaseUrl('   '), '');
  assert.equal(normalizeGatewayBaseUrl(null), '');
  assert.equal(normalizeGatewayBaseUrl(undefined), '');
  assert.equal(normalizeGatewayBaseUrl('https://api.example.com'), 'https://api.example.com');
  assert.equal(normalizeGatewayBaseUrl('https://api.example.com/'), 'https://api.example.com');
  assert.equal(normalizeGatewayBaseUrl('  https://api.example.com/v1/  '), 'https://api.example.com/v1');
  assert.equal(normalizeGatewayBaseUrl('https://api.example.com/v1///'), 'https://api.example.com/v1');
  assert.equal(normalizeGatewayBaseUrl('http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080/v1');
  assert.equal(normalizeGatewayBaseUrl('HTTPS://API.Example.com/V1'), 'https://api.example.com/V1');
  assert.equal(normalizeGatewayBaseUrl('https://api.example.com/v1?key=sk-abc#frag'), 'https://api.example.com/v1');
});

test('normalizeGatewayBaseUrl：非 http(s)、带账号密码、不是地址、过长时返回 null', () => {
  for (const value of [
    'api.example.com/v1', 'ftp://api.example.com', 'file:///etc/passwd', 'javascript:alert(1)', 'ws://api.example.com',
    'https://user:pass@api.example.com/v1', 'https://user@api.example.com/v1', 'not a url', 'https://',
    `https://api.example.com/${'a'.repeat(1024)}`
  ]) {
    assert.equal(normalizeGatewayBaseUrl(value), null, `应无效：${value.slice(0, 60)}`);
  }
});

test('savePatch：合法字段规范化后写库，并返回对界面的视图', () => {
  const { database, settings } = createHarness();
  const view = settings.savePatch({
    idleSeconds: ' 30 ',
    dotDiameter: 64,
    capsuleWidth: '500',
    replyHeight: ' 480 ',
    color: ' #1A2B3C ',
    provider: 'gateway',
    workbuddyModel: '  gpt-4o  ',
    workbuddySessionId: ' sess-1 ',
    workbuddyCliPath: ' /usr/local/bin/codebuddy ',
    gatewayBaseUrl: 'https://api.example.com/v1/',
    gatewayModel: ' deepseek chat '
  });
  assert.equal(database.store.get(KEYS.idleSeconds), '30');
  assert.equal(database.store.get(KEYS.dotDiameter), '64');
  assert.equal(database.store.get(KEYS.capsuleWidth), '500');
  assert.equal(database.store.get(KEYS.replyHeight), '480');
  assert.equal(database.store.get(KEYS.color), '#1a2b3c', '颜色统一存小写');
  assert.equal(database.store.get(KEYS.provider), 'gateway');
  assert.equal(database.store.get(KEYS.workbuddyModel), 'gpt-4o');
  assert.equal(database.store.get(KEYS.workbuddySessionId), 'sess-1');
  assert.equal(database.store.get(KEYS.workbuddyCliPath), '/usr/local/bin/codebuddy');
  assert.equal(database.store.get(KEYS.gatewayBaseUrl), 'https://api.example.com/v1');
  assert.equal(database.store.get(KEYS.gatewayModel), 'deepseek chat');
  assert.equal(view.idleSeconds, 30);
  assert.equal(view.provider, 'gateway');
  assert.equal(view.workbuddyModel, 'gpt-4o');
  assert.deepEqual([view.replyHeight, view.color, view.defaultColor], [480, '#1a2b3c', '#ffffff']);
  assert.deepEqual(view, settings.toPublic());
});

test('savePatch：颜色空值即恢复默认（存空串、读出默认白色）；对话框高度边界', () => {
  const { database, settings } = createHarness();
  settings.savePatch({ color: '#000000' });
  assert.equal(settings.read().color, '#000000');
  for (const empty of ['', '   ', null, undefined]) {
    settings.savePatch({ color: '#123456' });
    const view = settings.savePatch({ color: empty });
    assert.equal(database.store.get(KEYS.color), '', `恢复默认：${JSON.stringify(empty)}`);
    assert.equal(view.color, '#ffffff');
  }
  assert.equal(settings.savePatch({ replyHeight: 160 }).replyHeight, 160);
  assert.equal(settings.savePatch({ replyHeight: '960' }).replyHeight, 960);
});

test('savePatch：可把模型、会话、路径、地址清空', () => {
  const { database, settings } = createHarness();
  settings.savePatch({ workbuddyModel: 'gpt-4o', workbuddySessionId: 'sess-1', workbuddyCliPath: '/a/b', gatewayBaseUrl: 'https://h/v1', gatewayModel: 'm' });
  settings.savePatch({ workbuddyModel: '', workbuddySessionId: null, workbuddyCliPath: undefined, gatewayBaseUrl: '  ', gatewayModel: '' });
  for (const key of [KEYS.workbuddyModel, KEYS.workbuddySessionId, KEYS.workbuddyCliPath, KEYS.gatewayBaseUrl, KEYS.gatewayModel]) {
    assert.equal(database.store.get(key), '', key);
  }
});

test('savePatch：一次多个字段中任一非法则整次不写（非法项在前、在中、在后）', () => {
  const invalidPatches = [
    { idleSeconds: '9999', dotDiameter: '64', workbuddyModel: 'gpt-4o' },
    { dotDiameter: '64', workbuddyModel: '--yes', capsuleWidth: '500' },
    { dotDiameter: '64', capsuleWidth: '500', gatewayBaseUrl: 'ftp://x' }
  ];
  for (const patch of invalidPatches) {
    const { database, settings } = createHarness({ initial: { [KEYS.dotDiameter]: '40' } });
    assert.throws(() => settings.savePatch(patch), AssistantSettingsError);
    assert.deepEqual(database.writes, [], `不应有任何写入：${JSON.stringify(patch)}`);
    assert.equal(settings.read().dotDiameter, 40);
  }
});

test('savePatch：每个字段的非法值都报在对应字段上', () => {
  const cases = [
    ['idleSeconds', '4'],
    ['idleSeconds', '20.5'],
    ['dotDiameter', '97'],
    ['capsuleWidth', ''],
    ['replyHeight', '159'],
    ['replyHeight', '961'],
    ['replyHeight', '320px'],
    ['color', 'red'],
    ['color', '#fff'],
    ['color', '#12345g'],
    ['color', '#1234567'],
    ['color', 'url(https://example.com/x.png)'],
    ['color', 'rgb(0, 0, 0)'],
    ['color', ['#ffffff']],
    ['color', 0xffffff],
    ['provider', 'openai'],
    ['provider', ''],
    ['workbuddyModel', 'gpt 4'],
    ['workbuddyModel', '-y'],
    ['workbuddySessionId', '--yes'],
    ['workbuddySessionId', 'a b'],
    ['workbuddyCliPath', '/usr/bin/codebuddy\n--yes'],
    ['workbuddyCliPath', '/a\0b'],
    ['workbuddyCliPath', `/${'a'.repeat(1024)}`],
    ['gatewayBaseUrl', 'api.example.com'],
    ['gatewayBaseUrl', 'https://user:pass@api.example.com'],
    ['gatewayModel', 'a\nb'],
    ['gatewayModel', 'x'.repeat(201)]
  ];
  for (const [field, value] of cases) {
    const { database, settings } = createHarness();
    assertSettingsError(() => settings.savePatch({ [field]: value }), field);
    assert.deepEqual(database.writes, [], `${field}=${JSON.stringify(value).slice(0, 40)}`);
  }
});

test('savePatch：未知字段、需走专用入口的字段、原型链上的名字都被拒绝，且同批合法字段也不写', () => {
  for (const field of ['unknown', 'enabled', 'gatewayApiKey', 'windowPosition', 'hasGatewayApiKey', 'limits', 'toString', 'constructor', 'hasOwnProperty']) {
    const { database, settings } = createHarness();
    assertSettingsError(() => settings.savePatch({ idleSeconds: '30', [field]: '1' }), field);
    assert.deepEqual(database.writes, [], field);
  }
  const { database, settings } = createHarness();
  assertSettingsError(() => settings.savePatch(JSON.parse('{"idleSeconds":"30","__proto__":{"x":1}}')), '__proto__');
  assert.deepEqual(database.writes, []);
});

test('savePatch：空补丁或不是对象时报错，不写库', () => {
  for (const patch of [{}, null, undefined, 'idleSeconds', 30, []]) {
    const { database, settings } = createHarness();
    assertSettingsError(() => settings.savePatch(patch), '');
    assert.deepEqual(database.writes, []);
  }
});

test('setEnabled：只有布尔 true 记为启用', () => {
  const { database, settings } = createHarness();
  settings.setEnabled(true);
  assert.equal(database.store.get(KEYS.enabled), '1');
  assert.equal(settings.read().enabled, true);
  for (const value of [false, 'true', 1, null, undefined]) {
    settings.setEnabled(value);
    assert.equal(database.store.get(KEYS.enabled), '0', String(value));
    assert.equal(settings.read().enabled, false);
  }
});

test('setWorkbuddySessionId：合法值写入、空值清除、非法值抛错且保留原值', () => {
  const { database, settings } = createHarness();
  settings.setWorkbuddySessionId('0f8fad5b-d9cb-469f-a165-70867728950e');
  assert.equal(settings.read().workbuddySessionId, '0f8fad5b-d9cb-469f-a165-70867728950e');
  assertSettingsError(() => settings.setWorkbuddySessionId('--dangerously-skip-permissions'), 'workbuddySessionId');
  assertSettingsError(() => settings.setWorkbuddySessionId('abc def'), 'workbuddySessionId');
  assert.equal(settings.read().workbuddySessionId, '0f8fad5b-d9cb-469f-a165-70867728950e');
  settings.setWorkbuddySessionId('');
  assert.equal(database.store.get(KEYS.workbuddySessionId), '');
});

test('setGatewayApiKey：落库的是密文，不是明文', () => {
  const { database, secretStore, settings } = createHarness();
  settings.setGatewayApiKey(API_KEY);
  const stored = database.store.get(KEYS.gatewayApiKey);
  assert.equal(secretStore.state.encryptCalls, 1);
  assert.notEqual(stored, API_KEY);
  assert.equal(stored.includes(API_KEY), false);
  assert.equal(stored, secretStore.encrypt(API_KEY));
  for (const [key, value] of database.store) {
    assert.equal(String(value).includes(API_KEY), false, `${key} 不应含明文 Key`);
  }
  assert.equal(settings.read().hasGatewayApiKey, true);
});

test('setGatewayApiKey：首尾空白去掉后再加密', () => {
  const { settings } = createHarness();
  settings.setGatewayApiKey(`  ${API_KEY}\n`);
  assert.equal(settings.readGatewayApiKey(), API_KEY);
});

test('setGatewayApiKey：系统加密不可用时拒绝保存，原有 Key 不受影响，也不以明文落库', () => {
  const { database, secretStore, settings } = createHarness();
  settings.setGatewayApiKey('sk-old-key-000');
  const before = database.store.get(KEYS.gatewayApiKey);
  secretStore.state.available = false;
  const writesBefore = database.writes.length;
  assertSettingsError(() => settings.setGatewayApiKey(API_KEY), 'gatewayApiKey');
  assert.equal(database.writes.length, writesBefore);
  assert.equal(database.store.get(KEYS.gatewayApiKey), before);

  const database2 = createMemoryDatabase();
  const withoutStore = createAssistantSettings({ database: database2, secretStore: null });
  assertSettingsError(() => withoutStore.setGatewayApiKey(API_KEY), 'gatewayApiKey');
  assert.deepEqual(database2.writes, []);
  assert.equal(withoutStore.read().hasGatewayApiKey, false);
});

test('setGatewayApiKey：空串、空白、null 为清除，加密不可用时也能清除', () => {
  for (const empty of ['', '   ', null, undefined]) {
    const { database, secretStore, settings } = createHarness();
    settings.setGatewayApiKey(API_KEY);
    secretStore.state.available = false;
    settings.setGatewayApiKey(empty);
    assert.equal(database.store.get(KEYS.gatewayApiKey), '');
    assert.equal(settings.read().hasGatewayApiKey, false);
    assert.equal(settings.readGatewayApiKey(), '');
  }
});

test('setGatewayApiKey：含空白、控制字符或过长的 Key 被拒绝，不加密不写库', () => {
  for (const value of ['sk-abc def', 'sk-abc\tdef', 'sk-abc\ndef', 'sk-abc\0def', 'sk-abc\u001bdef', 'k'.repeat(4097)]) {
    const { database, secretStore, settings } = createHarness();
    assertSettingsError(() => settings.setGatewayApiKey(value), 'gatewayApiKey');
    assert.equal(secretStore.state.encryptCalls, 0);
    assert.deepEqual(database.writes, []);
  }
  const { settings } = createHarness();
  settings.setGatewayApiKey('k'.repeat(4096));
  assert.equal(settings.readGatewayApiKey(), 'k'.repeat(4096));
});

test('readGatewayApiKey：还原明文；未设置、解密失败、加密不可用时为空串', () => {
  const { database, secretStore, settings } = createHarness();
  assert.equal(settings.readGatewayApiKey(), '');
  settings.setGatewayApiKey(API_KEY);
  assert.equal(settings.readGatewayApiKey(), API_KEY);

  secretStore.state.available = false;
  assert.equal(settings.readGatewayApiKey(), '');
  secretStore.state.available = true;

  database.store.set(KEYS.gatewayApiKey, 'corrupted-ciphertext');
  assert.equal(settings.readGatewayApiKey(), '', '密文损坏按未设置处理，不抛错');
});

test('toPublic：只有 hasGatewayApiKey，不含 Key 明文、密文和窗口位置', () => {
  const { database, settings } = createHarness();
  settings.savePatch({ provider: 'gateway', gatewayBaseUrl: 'https://api.example.com/v1', gatewayModel: 'm' });
  settings.setGatewayApiKey(API_KEY);
  settings.setWindowPosition({ x: 10, y: 20 });
  const view = settings.toPublic();
  const ciphertext = database.store.get(KEYS.gatewayApiKey);
  const serialized = JSON.stringify(view);
  assert.equal(view.hasGatewayApiKey, true);
  assert.equal(serialized.includes(API_KEY), false);
  assert.equal(serialized.includes(ciphertext), false);
  assert.deepEqual(Object.keys(view).sort(), [
    'capsuleWidth', 'color', 'defaultColor', 'dotDiameter', 'enabled', 'gatewayBaseUrl', 'gatewayModel', 'hasGatewayApiKey',
    'idleSeconds', 'limits', 'provider', 'replyHeight', 'workbuddyCliPath', 'workbuddyModel', 'workbuddySessionId'
  ]);
  assert.deepEqual(view.limits, LIMITS);

  const savedView = settings.savePatch({ idleSeconds: '25' });
  assert.equal(JSON.stringify(savedView).includes(API_KEY), false);
  assert.equal(JSON.stringify(savedView).includes(ciphertext), false);
});

test('read：同样不带 Key 明文或密文', () => {
  const { database, settings } = createHarness();
  settings.setGatewayApiKey(API_KEY);
  const serialized = JSON.stringify(settings.read());
  assert.equal(serialized.includes(API_KEY), false);
  assert.equal(serialized.includes(database.store.get(KEYS.gatewayApiKey)), false);
});

test('setWindowPosition：合法坐标取整后保存并能读回（含负坐标）', () => {
  const { settings } = createHarness();
  assert.equal(settings.setWindowPosition({ x: 100.4, y: 200.6 }), true);
  assert.deepEqual(settings.read().windowPosition, { x: 100, y: 201 });
  assert.equal(settings.setWindowPosition({ x: -1800, y: -40, extra: 'ignored' }), true);
  assert.deepEqual(settings.read().windowPosition, { x: -1800, y: -40 });
});

test('setWindowPosition：非法值返回 false 且不写库', () => {
  const { database, settings } = createHarness();
  settings.setWindowPosition({ x: 1, y: 2 });
  const writesBefore = database.writes.length;
  for (const value of [
    null, undefined, 'x', 42, [], [1, 2], {}, { x: 1 }, { y: 2 }, { x: NaN, y: 1 }, { x: 1, y: Infinity },
    { x: 'abc', y: 1 }, { x: 1, y: -Infinity }, { x: {}, y: 1 }
  ]) {
    assert.equal(settings.setWindowPosition(value), false, JSON.stringify(value));
  }
  assert.equal(database.writes.length, writesBefore);
  assert.deepEqual(settings.read().windowPosition, { x: 1, y: 2 });
});

test('setWindowPosition：坐标为 null、空串、布尔等非数值时应视为非法', () => {
  const { database, settings } = createHarness();
  for (const value of [{ x: null, y: null }, { x: '', y: '' }, { x: false, y: true }, { x: [], y: [] }, { x: 10, y: null }]) {
    assert.equal(settings.setWindowPosition(value), false, JSON.stringify(value));
  }
  assert.deepEqual(database.writes, []);
  assert.equal(normalizeWindowPosition({ x: null, y: null }), null);
});

test('createSafeStorageSecretStore：密文为 base64，可还原；不可用或探测抛错时 isAvailable 为 false', () => {
  const safeStorage = {
    available: true,
    isEncryptionAvailable() { return this.available; },
    encryptString: (plain) => Buffer.from(`\u0001v10${[...plain].reverse().join('')}`, 'utf8'),
    decryptString: (buffer) => [...buffer.toString('utf8').slice(4)].reverse().join('')
  };
  const store = createSafeStorageSecretStore(safeStorage);
  assert.equal(store.isAvailable(), true);
  const stored = store.encrypt(API_KEY);
  assert.match(stored, /^[A-Za-z0-9+/]+=*$/);
  assert.equal(stored.includes(API_KEY), false);
  assert.equal(store.decrypt(stored), API_KEY);

  safeStorage.available = false;
  assert.equal(store.isAvailable(), false);
  assert.equal(createSafeStorageSecretStore(null).isAvailable(), false);
  assert.equal(createSafeStorageSecretStore({ isEncryptionAvailable: () => 'yes' }).isAvailable(), false, '只认布尔 true');
  assert.equal(createSafeStorageSecretStore({ isEncryptionAvailable: () => { throw new Error('keychain locked'); } }).isAvailable(), false);
});

test('savePatch：接口地址换到另一个 origin（含清空、含原先没有地址）时清除 API Key 并在返回值里标明；同 origin 改路径或没有 Key 时不清', () => {
  const { database, settings } = createHarness();
  settings.savePatch({ gatewayBaseUrl: 'https://a.example.com/v1' });
  settings.setGatewayApiKey('sk-settings-test-0001');
  assert.equal('gatewayKeyCleared' in settings.savePatch({ gatewayBaseUrl: 'https://a.example.com/api/v2' }), false);
  assert.equal(settings.read().hasGatewayApiKey, true);
  for (const next of ['https://a.example.com:8443/v1', 'https://b.example.com/v1', '']) {
    settings.savePatch({ gatewayBaseUrl: 'https://a.example.com/v1' });
    settings.setGatewayApiKey('sk-settings-test-0001');
    const view = settings.savePatch({ gatewayBaseUrl: next });
    assert.deepEqual([view.gatewayKeyCleared, view.hasGatewayApiKey, database.store.get(KEYS.gatewayApiKey)], [true, false, ''], next || '清空');
  }
  // 原先没有地址却留着 Key（没有归属）：填地址时清除，不把它交给这个地址
  settings.setGatewayApiKey('sk-settings-test-0002');
  const orphanKey = settings.savePatch({ gatewayBaseUrl: 'https://c.example.com/v1' });
  assert.deepEqual([orphanKey.gatewayKeyCleared, orphanKey.hasGatewayApiKey], [true, false]);
  // 没有 Key：不标清除
  assert.equal('gatewayKeyCleared' in settings.savePatch({ gatewayBaseUrl: 'https://e.example.com/v1' }), false);
  // 地址无效：整次不写，Key 不动
  settings.setGatewayApiKey('sk-settings-test-0003');
  assert.throws(() => settings.savePatch({ gatewayBaseUrl: 'http://d.example.com/v1' }), AssistantSettingsError);
  assert.equal(settings.read().hasGatewayApiKey, true);
});

test('savePatch：清 Key 与换地址在同一个事务里——写不进去时地址和 Key 都保持原样', () => {
  const { database, settings } = createHarness();
  settings.savePatch({ gatewayBaseUrl: 'https://a.example.com/v1' });
  settings.setGatewayApiKey('sk-settings-test-0004');
  const storedKey = database.store.get(KEYS.gatewayApiKey);
  database.failBatch = Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' });
  assert.throws(() => settings.savePatch({ gatewayBaseUrl: 'https://b.example.com/v1' }), /database is locked/);
  assert.deepEqual([database.store.get(KEYS.gatewayBaseUrl), database.store.get(KEYS.gatewayApiKey)], ['https://a.example.com/v1', storedKey]);
  database.failBatch = null;
  database.batches.length = 0;
  assert.equal(settings.savePatch({ gatewayBaseUrl: 'https://b.example.com/v1' }).gatewayKeyCleared, true);
  assert.deepEqual(database.batches, [[KEYS.gatewayApiKey, KEYS.gatewayBaseUrl]], '一次事务写两项');
});
