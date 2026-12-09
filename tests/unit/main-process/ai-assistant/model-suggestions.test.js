'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findCustomModel, listModelSuggestions } = require('../../../../src/main-process/ai-assistant/model-suggestions');

const SECRET = 'sk-live-DO-NOT-LEAK-7c1e9a';

function makeHome(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-assistant-models-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'custom-config');
  fs.mkdirSync(homeDir, { recursive: true });
  return { configDir, homeDir, root };
}

function writeModels(directory, content) {
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'models.json');
  fs.writeFileSync(file, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content));
  return file;
}

// WorkBuddy 自定义模型清单的典型样子：每个模型带接口地址与密钥明文
function modelsFile(models) {
  return {
    models: models.map((model) => ({
      vendor: 'OpenAI',
      url: `https://gateway.internal.example/v1?token=${SECRET}`,
      apiKey: SECRET,
      headers: { Authorization: `Bearer ${SECRET}` },
      maxInputTokens: 128000,
      ...model
    })),
    availableModels: models.map((model) => model.id),
    defaultApiKey: SECRET
  };
}

test('从 ~/.codebuddy/models.json 读出模型的 id 与 name', (t) => {
  const { homeDir } = makeHome(t);
  writeModels(path.join(homeDir, '.codebuddy'), modelsFile([{ id: 'gpt-4o', name: 'GPT-4o' }, { id: 'deepseek/deepseek-chat', name: 'DeepSeek 对话' }]));
  assert.deepEqual(listModelSuggestions({ homeDir, env: {} }), [
    { id: 'gpt-4o', name: 'GPT-4o' },
    { id: 'deepseek/deepseek-chat', name: 'DeepSeek 对话' }
  ]);
});

test('从 ~/.workbuddy/models.json 读出', (t) => {
  const { homeDir } = makeHome(t);
  writeModels(path.join(homeDir, '.workbuddy'), modelsFile([{ id: 'claude-sonnet-4.5', name: 'Sonnet' }]));
  assert.deepEqual(listModelSuggestions({ homeDir, env: {} }), [{ id: 'claude-sonnet-4.5', name: 'Sonnet' }]);
});

test('从 CODEBUDDY_CONFIG_DIR 指向的目录读出（值两端空白忽略）', (t) => {
  const { configDir, homeDir } = makeHome(t);
  writeModels(configDir, modelsFile([{ id: 'qwen-max', name: '通义千问' }]));
  assert.deepEqual(listModelSuggestions({ homeDir, env: { CODEBUDDY_CONFIG_DIR: `  ${configDir}  ` } }), [{ id: 'qwen-max', name: '通义千问' }]);
  assert.deepEqual(listModelSuggestions({ homeDir: '', env: { CODEBUDDY_CONFIG_DIR: configDir } }), [{ id: 'qwen-max', name: '通义千问' }], '没有主目录时仍读配置目录');
});

test('三个位置按 配置目录 → .codebuddy → .workbuddy 的顺序合并，同一 id 只保留先出现的', (t) => {
  const { configDir, homeDir } = makeHome(t);
  writeModels(configDir, modelsFile([{ id: 'shared', name: '来自配置目录' }, { id: 'only-config', name: 'C' }]));
  writeModels(path.join(homeDir, '.codebuddy'), modelsFile([{ id: 'only-codebuddy', name: 'B' }, { id: 'shared', name: '来自 codebuddy' }]));
  writeModels(path.join(homeDir, '.workbuddy'), modelsFile([{ id: 'shared', name: '来自 workbuddy' }, { id: 'only-workbuddy', name: 'W' }, { id: 'only-codebuddy', name: '重复' }]));
  assert.deepEqual(listModelSuggestions({ homeDir, env: { CODEBUDDY_CONFIG_DIR: configDir } }), [
    { id: 'shared', name: '来自配置目录' },
    { id: 'only-config', name: 'C' },
    { id: 'only-codebuddy', name: 'B' },
    { id: 'only-workbuddy', name: 'W' }
  ]);
});

test('同一文件内重复的 id 去重', (t) => {
  const { homeDir } = makeHome(t);
  writeModels(path.join(homeDir, '.codebuddy'), modelsFile([{ id: 'a', name: '第一次' }, { id: 'b', name: 'B' }, { id: 'a', name: '第二次' }]));
  assert.deepEqual(listModelSuggestions({ homeDir, env: {} }), [{ id: 'a', name: '第一次' }, { id: 'b', name: 'B' }]);
});

test('只返回 id 与 name：密钥、地址、请求头等字段一律不带出', (t) => {
  const { configDir, homeDir } = makeHome(t);
  writeModels(configDir, modelsFile([{ id: 'm1', name: 'M1' }]));
  writeModels(path.join(homeDir, '.codebuddy'), modelsFile([{ id: 'm2', name: 'M2', api_key: SECRET, token: SECRET, secret: { nested: SECRET } }]));
  writeModels(path.join(homeDir, '.workbuddy'), [{ id: 'm3', apiKey: SECRET }]);
  const result = listModelSuggestions({ homeDir, env: { CODEBUDDY_CONFIG_DIR: configDir } });
  assert.equal(result.length, 3);
  for (const entry of result) assert.deepEqual(Object.keys(entry).sort(), ['id', 'name']);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(SECRET), false);
  assert.equal(/apiKey|api_key|token|Authorization|gateway\.internal/i.test(serialized), false);
});

test('id 本身像密钥（含空格、引号等非法字符）或不是字符串的条目被丢弃', (t) => {
  const { homeDir } = makeHome(t);
  writeModels(path.join(homeDir, '.codebuddy'), {
    models: [
      { id: 'ok-model', name: 'OK' },
      { id: '--dangerously-skip-permissions', name: '开关' },
      { id: '-y', name: '开关' },
      { id: 'has space', name: '空格' },
      { id: 'quote"d', name: '引号' },
      { id: '', name: '空' },
      { id: 123, name: '数字' },
      { name: '没有 id' },
      null,
      'gpt-4o',
      ['gpt-4o'],
      { id: 'x'.repeat(201), name: '过长' }
    ]
  });
  assert.deepEqual(listModelSuggestions({ homeDir, env: {} }), [{ id: 'ok-model', name: 'OK' }]);
});

test('name 缺失、为空或不是字符串时用 id 代替；两端空白去掉，超过 100 字截断', (t) => {
  const { homeDir } = makeHome(t);
  writeModels(path.join(homeDir, '.codebuddy'), {
    models: [
      { id: 'no-name' },
      { id: 'blank-name', name: '   ' },
      { id: 'object-name', name: { apiKey: SECRET } },
      { id: 'padded', name: '  带空白  ' },
      { id: 'long', name: '长'.repeat(150) }
    ]
  });
  const result = listModelSuggestions({ homeDir, env: {} });
  assert.deepEqual(result.slice(0, 4), [
    { id: 'no-name', name: 'no-name' },
    { id: 'blank-name', name: 'blank-name' },
    { id: 'object-name', name: 'object-name' },
    { id: 'padded', name: '带空白' }
  ]);
  assert.equal(result[4].name, '长'.repeat(100));
  assert.equal(JSON.stringify(result).includes(SECRET), false);
});

test('顶层直接是数组的写法也支持；带 BOM 的文件能解析', (t) => {
  const { homeDir } = makeHome(t);
  writeModels(path.join(homeDir, '.codebuddy'), `﻿${JSON.stringify([{ id: 'array-style', name: 'A', apiKey: SECRET }])}`);
  assert.deepEqual(listModelSuggestions({ homeDir, env: {} }), [{ id: 'array-style', name: 'A' }]);
});

test('文件都不存在、没有主目录、不传参数时返回空数组', (t) => {
  const { homeDir, root } = makeHome(t);
  assert.deepEqual(listModelSuggestions({ homeDir, env: {} }), []);
  assert.deepEqual(listModelSuggestions({ homeDir, env: { CODEBUDDY_CONFIG_DIR: path.join(root, 'missing') } }), []);
  assert.deepEqual(listModelSuggestions({ homeDir: '', env: {} }), []);
  assert.deepEqual(listModelSuggestions({ homeDir: undefined, env: undefined }), []);
  assert.deepEqual(listModelSuggestions({}), []);
  assert.deepEqual(listModelSuggestions(), []);
});

test('JSON 损坏、为空或结构不对时返回空数组，不抛错', (t) => {
  const badContents = [
    '',
    '{"models": [',
    'not json at all',
    'null',
    '42',
    '"models"',
    '{}',
    '{"models": {"gpt-4o": {"id": "gpt-4o"}}}',
    '{"models": "gpt-4o"}',
    '{"models": null}',
    '{"availableModels": ["gpt-4o"]}',
    '[]',
    '[null, 1, "x", []]'
  ];
  for (const content of badContents) {
    const { homeDir } = makeHome(t);
    writeModels(path.join(homeDir, '.codebuddy'), content);
    let result;
    assert.doesNotThrow(() => { result = listModelSuggestions({ homeDir, env: {} }); }, content);
    assert.deepEqual(result, [], content);
  }
});

test('一个位置的文件损坏不影响其他位置', (t) => {
  const { configDir, homeDir } = makeHome(t);
  writeModels(configDir, '{broken');
  writeModels(path.join(homeDir, '.codebuddy'), `{"apiKey":"${SECRET}"`);
  writeModels(path.join(homeDir, '.workbuddy'), modelsFile([{ id: 'survivor', name: 'S' }]));
  assert.deepEqual(listModelSuggestions({ homeDir, env: { CODEBUDDY_CONFIG_DIR: configDir } }), [{ id: 'survivor', name: 'S' }]);
});

test('models.json 是目录或超过 2 MiB 时跳过，不读内容', (t) => {
  const { homeDir } = makeHome(t);
  fs.mkdirSync(path.join(homeDir, '.codebuddy', 'models.json'), { recursive: true });
  const padded = JSON.stringify({ models: [{ id: 'too-big', name: 'X' }], padding: 'p'.repeat(2 * 1024 * 1024) });
  writeModels(path.join(homeDir, '.workbuddy'), padded);
  assert.deepEqual(listModelSuggestions({ homeDir, env: {} }), []);
});

test('读文件抛错（无权限等）时返回空数组；超限文件不会被读取', () => {
  const calls = [];
  const denied = {
    statSync: (file) => { calls.push(['stat', file]); return { isFile: () => true, size: 10 }; },
    readFileSync: (file) => { calls.push(['read', file]); throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); }
  };
  assert.deepEqual(listModelSuggestions({ homeDir: '/home/u', env: {}, fsImpl: denied }), []);
  assert.deepEqual(calls.filter(([kind]) => kind === 'read').map(([, file]) => file), [
    path.join('/home/u', '.codebuddy', 'models.json'),
    path.join('/home/u', '.workbuddy', 'models.json')
  ]);

  const oversized = {
    statSync: () => ({ isFile: () => true, size: 2 * 1024 * 1024 + 1 }),
    readFileSync: () => assert.fail('超限文件不应被读取')
  };
  assert.deepEqual(listModelSuggestions({ homeDir: '/home/u', env: {}, fsImpl: oversized }), []);

  const statFails = {
    statSync: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    readFileSync: () => assert.fail('不存在的文件不应被读取')
  };
  assert.deepEqual(listModelSuggestions({ homeDir: '/home/u', env: { CODEBUDDY_CONFIG_DIR: '/etc/cb' }, fsImpl: statFails }), []);
});

test('只读取三个固定位置的 models.json，不碰同目录下的其他文件', () => {
  const touched = new Set();
  const spy = {
    statSync: (file) => { touched.add(file); throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    readFileSync: (file) => { touched.add(file); return '[]'; }
  };
  listModelSuggestions({ homeDir: '/home/u', env: { CODEBUDDY_CONFIG_DIR: '/etc/cb' }, fsImpl: spy });
  assert.deepEqual([...touched], [
    path.join('/etc/cb', 'models.json'),
    path.join('/home/u', '.codebuddy', 'models.json'),
    path.join('/home/u', '.workbuddy', 'models.json')
  ]);
});

test('建议项最多 200 条', (t) => {
  const { homeDir } = makeHome(t);
  writeModels(path.join(homeDir, '.codebuddy'), { models: Array.from({ length: 150 }, (_, index) => ({ id: `cb-${index}` })) });
  writeModels(path.join(homeDir, '.workbuddy'), { models: Array.from({ length: 150 }, (_, index) => ({ id: `wb-${index}` })) });
  const result = listModelSuggestions({ homeDir, env: {} });
  assert.equal(result.length, 200);
  assert.equal(result[0].id, 'cb-0');
  assert.equal(result[149].id, 'cb-149');
  assert.equal(result[199].id, 'wb-49');
});

test('findCustomModel：按完整清单核对，不受建议项 200 条上限影响；读不到清单时如实说明', (t) => {
  const { homeDir: home } = makeHome(t);
  assert.deepEqual(findCustomModel({ homeDir: home, env: {}, id: 'model-250' }), { listAvailable: false, listed: false });
  writeModels(path.join(home, '.codebuddy'), JSON.stringify({
    models: Array.from({ length: 250 }, (_item, index) => ({ id: `model-${index + 1}`, apiKey: SECRET }))
  }));
  assert.equal(listModelSuggestions({ homeDir: home, env: {} }).length, 200);
  assert.deepEqual(findCustomModel({ homeDir: home, env: {}, id: 'model-250' }), { listAvailable: true, listed: true });
  assert.deepEqual(findCustomModel({ homeDir: home, env: {}, id: 'model-251' }), { listAvailable: true, listed: false });
  assert.deepEqual(findCustomModel({ homeDir: home, env: {}, id: SECRET }), { listAvailable: true, listed: false }, '密钥不是模型 ID');
});

test('findCustomModel：设置了 CODEBUDDY_CONFIG_DIR 时只认该目录的清单——主目录下的旧清单不作数；没设置时取第一份读得到内容的', (t) => {
  const { homeDir, configDir } = makeHome(t);
  writeModels(path.join(homeDir, '.codebuddy'), modelsFile([{ id: 'old-model' }]));
  writeModels(path.join(homeDir, '.workbuddy'), modelsFile([{ id: 'workbuddy-only' }]));
  const env = { CODEBUDDY_CONFIG_DIR: configDir };
  // 配置目录里还没有清单：不能用别处的清单放行
  assert.deepEqual(findCustomModel({ homeDir, env, id: 'old-model' }), { listAvailable: false, listed: false });
  writeModels(configDir, modelsFile([{ id: 'current-model' }]));
  assert.deepEqual(findCustomModel({ homeDir, env, id: 'old-model' }), { listAvailable: true, listed: false });
  assert.deepEqual(findCustomModel({ homeDir, env, id: 'current-model' }), { listAvailable: true, listed: true });
  // 建议项仍然多来源合并
  assert.deepEqual(listModelSuggestions({ homeDir, env }).map((item) => item.id), ['current-model', 'old-model', 'workbuddy-only']);
  // 没设置配置目录：.codebuddy 有清单就只认它
  assert.deepEqual(findCustomModel({ homeDir, env: {}, id: 'old-model' }), { listAvailable: true, listed: true });
  assert.deepEqual(findCustomModel({ homeDir, env: {}, id: 'workbuddy-only' }), { listAvailable: true, listed: false });
  fs.rmSync(path.join(homeDir, '.codebuddy'), { recursive: true });
  assert.deepEqual(findCustomModel({ homeDir, env: {}, id: 'workbuddy-only' }), { listAvailable: true, listed: true });
});

test('findCustomModel：CODEBUDDY_CONFIG_DIR 是相对路径时不放行（本进程与命令行的当前目录不同，证明不了是同一份清单）', (t) => {
  const { homeDir } = makeHome(t);
  writeModels(path.join(homeDir, '.codebuddy'), modelsFile([{ id: 'corp-gpt' }]));
  for (const configDir of ['.codebuddy', './conf', 'conf\\sub', '..']) {
    assert.deepEqual(findCustomModel({ homeDir, env: { CODEBUDDY_CONFIG_DIR: configDir }, id: 'corp-gpt' }), { listAvailable: false, listed: false }, configDir);
  }
  // Windows 的绝对路径写法在任何平台上都按绝对路径看待（读不到则照常拒绝）
  assert.deepEqual(findCustomModel({ homeDir, env: { CODEBUDDY_CONFIG_DIR: 'C:\\Users\\x\\.codebuddy' }, id: 'corp-gpt' }), { listAvailable: false, listed: false });
  assert.deepEqual(findCustomModel({ homeDir, env: { CODEBUDDY_CONFIG_DIR: '  ' }, id: 'corp-gpt' }), { listAvailable: true, listed: true }, '只有空白等于没设置');
});
