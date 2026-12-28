'use strict';

// Amazon Inbounds单管理的接线合同：面板按钮、模块登记、preload ↔ 主进程 channel ↔ 架构边界三处的清单一致。
//   行为由 scripts/renderer-lifecycle/fixtures/amazon-inbounds.js 与 tests/unit/main-process/amazon-inbounds-service.test.js 覆盖。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '../..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');
const html = read('index.html');
const renderer = read('src/renderer.js');
const preload = read('src/preload.js');
const main = read('src/main.js');
const appSettings = read('src/renderer/dialogs/app-settings.js');
const { listVisibleArchiveScopes } = require('../../src/main-process/archive-center/module-scope-registry');
const boundaries = JSON.parse(read('architecture/boundaries.json'));
const settingsRepo = require('../../src/backend/database/settings-repository');
const { SUPPORT_ACTION_POLICIES, EXCLUDED_CHANNELS_BY_REASON } = require('../../src/main-process/archive-center/task-policy-registry');

const SUPPORT_CHANNELS = [
  'amazonInbounds:import:commit',
  'amazonInbounds:run',
  'amazonInbounds:export:result',
  'amazonInbounds:data:save-raw-file',
  'amazonInbounds:data:delete-raw-file',
  'amazonInbounds:data:delete',
  'amazonInbounds:data:export',
  'amazonInbounds:data:link-import:commit'
];
const PLAIN_CHANNELS = [
  'amazonInbounds:state',
  'amazonInbounds:import:prepare',
  'amazonInbounds:import:discard',
  'amazonInbounds:run:preflight',
  'amazonInbounds:data:list-results',
  'amazonInbounds:data:list-links',
  'amazonInbounds:data:list-raw-files',
  'amazonInbounds:data:get-raw-file',
  'amazonInbounds:data:link-import:prepare',
  'amazonInbounds:data:link-import:discard'
];

function preloadNamespace() {
  const start = preload.indexOf('  amazonInbounds: {');
  assert.ok(start >= 0, 'preload 缺少 amazonInbounds 命名空间');
  const end = preload.indexOf('\n  },', start);
  return [...preload.slice(start, end).matchAll(/^\s{4}(\w+): \([^)]*\) => ipcRenderer\.invoke\('([^']+)'/gm)]
    .map((match) => ({ method: match[1], channel: match[2] }));
}

function panelSource() {
  const start = html.indexOf('<section id="amazonInboundsModulePanel"');
  assert.ok(start >= 0, '缺少 #amazonInboundsModulePanel');
  return html.slice(start, html.indexOf('</section>', start));
}

test('面板默认隐藏，四个按钮与文案固定，【导出文件】初始不可用', () => {
  const panel = panelSource();
  assert.match(panel, /^<section id="amazonInboundsModulePanel" class="[^"]*\bmodule-panel\b[^"]*" hidden>/);
  const buttons = [...panel.matchAll(/<button id="(\w+)" class="([\w-]+)" type="button"( disabled)?>([^<]+)<\/button>/g)]
    .map((match) => [match[1], match[2], Boolean(match[3]), match[4]]);
  assert.deepEqual(buttons, [
    ['amazonInboundsImportBtn', 'secondary-btn', false, '导入文件'],
    ['amazonInboundsRunBtn', 'primary-btn', false, '开始运行'],
    ['amazonInboundsExportBtn', 'secondary-btn', true, '导出文件'],
    ['amazonInboundsDataManagerBtn', 'secondary-btn', false, '数据管理']
  ]);
  assert.match(panel, /id="amazonInboundsStatusBox" class="status-box">\s*<span class="status-box-content">\s*<span class="status-box-text">欢迎使用小助手<\/span>/);
  assert.doesNotMatch(panel, /导出校验结果表|解归档/);
});

test('样式与脚本按顺序装配：样式在通用弹窗样式之后、深色模式之前，控制器脚本在 renderer.js 之前', () => {
  const baseStyle = html.indexOf('./src/styles-gemini-extra.css');
  const darkStyle = html.indexOf('./src/styles-dark-mode.css');
  const ownStyle = html.indexOf('./src/styles-amazon-inbounds.css');
  const ownScript = html.indexOf('<script src="./src/renderer-amazon-inbounds.js"></script>');
  const shellScript = html.indexOf('<script src="./src/renderer.js"></script>');
  assert.ok(baseStyle >= 0 && ownStyle > baseStyle, '本模块样式覆盖通用弹窗骨架的表格内边距与表头，须排在其后');
  assert.ok(darkStyle > ownStyle, '深色模式的变量与覆盖须排在最后');
  assert.ok(ownScript >= 0 && shellScript > ownScript, '控制器脚本须先于 renderer.js 加载');
});

test('模块登记：功能收纳可见、默认不启用，路由与控制器装配齐全', () => {
  assert.match(renderer, /amazonInbounds: \{\s*id: 'amazon-inbounds',\s*name: 'Amazon Inbounds单管理'\s*\}/);
  assert.ok(settingsRepo.ALL_MODULE_IDS.includes('amazon-inbounds'));
  assert.equal(settingsRepo.DEFAULT_ENABLED_MODULES.includes('amazon-inbounds'), false);
  assert.match(renderer, /amazonInboundsModulePanel: document\.getElementById\('amazonInboundsModulePanel'\)/);
  assert.match(
    renderer,
    /domainControllers\.amazonInbounds = window\.__amazonInboundsController\.createAmazonInboundsController\(\{\s*api: window\.desktopApi\.amazonInbounds,\s*panel: elements\.amazonInboundsModulePanel,\s*modalHost\s*\}\)/
  );
  assert.match(renderer, /entry\(MODULES\.amazonInbounds,/);
});

test('不接存档中心：不在存档范围内，也不出现在存档中心的模块筛选里', () => {
  assert.equal(listVisibleArchiveScopes().some((scope) => scope.id === 'amazon-inbounds'), false);
  const start = appSettings.indexOf('const archiveModules = new Map(');
  const source = appSettings.slice(start, appSettings.indexOf('const archiveState = {', start));
  // release/v3.2.26：平盘清空后模块筛选改由 listArchiveVisibleModules() 构造（已排除平盘），Amazon 在其上再排除。
  //   v3.2.30：不接存档中心的模块改为同一份清单 ARCHIVE_UNUSED_MODULE_IDS。
  assert.match(appSettings, /const ARCHIVE_UNUSED_MODULE_IDS = Object\.freeze\(\[[^\]]*'amazon-inbounds'[^\]]*\]\);/);
  assert.match(source, /listArchiveVisibleModules\(\)\s*\.filter\(\(module\) => !ARCHIVE_UNUSED_MODULE_IDS\.includes\(module\.id\)\)/);
  // 存档设置预览的期限模块清单与正式后端一致，同样不列（release/v3.2.26 Codex 第 1 轮）
  const previewStart = appSettings.indexOf('retentionModules: [');
  const preview = appSettings.slice(previewStart, appSettings.indexOf("{ id: 'toolbox', name: '工具箱' }", previewStart));
  assert.match(preview, /listArchiveVisibleModules\(\)\s*\.filter\(\(module\) => !ARCHIVE_UNUSED_MODULE_IDS\.includes\(module\.id\)\)/);
});

test('preload 的 18 个方法与主进程 channel 一一对应，渲染层不传文件路径', () => {
  const namespace = preloadNamespace();
  assert.equal(namespace.length, 18);
  assert.deepEqual(namespace.map((item) => item.channel).sort(), [...SUPPORT_CHANNELS, ...PLAIN_CHANNELS].sort());
  assert.equal(new Set(namespace.map((item) => item.method)).size, 18);

  for (const channel of SUPPORT_CHANNELS) {
    assert.ok(main.includes(`supportIpcHandle('${channel}',`), `${channel} 须经 supportIpcHandle 登记`);
    assert.equal(main.includes(`ipcMain.handle('${channel}',`), false, `${channel} 不得绕过忙碌互斥`);
  }
  for (const channel of PLAIN_CHANNELS) {
    assert.ok(main.includes(`ipcMain.handle('${channel}',`), `${channel} 缺少主进程登记`);
  }
  const registered = [...main.matchAll(/(?:supportIpcHandle|ipcMain\.handle)\('(amazonInbounds:[^']+)'/g)].map((match) => match[1]);
  assert.deepEqual(registered.sort(), [...SUPPORT_CHANNELS, ...PLAIN_CHANNELS].sort());

  // 选文件与另存为都由主进程弹系统对话框，三个入口不接收渲染层参数。
  for (const method of ['prepareImport', 'exportResult', 'getState']) {
    assert.match(preload, new RegExp(`\\n\\s{4}${method}: \\(\\) => ipcRenderer\\.invoke\\(`), `${method} 不应带参数`);
  }
  // v3.2.32：回导关联表带上数据管理里选的日期（替换范围），主进程只取 date，文件路径仍由系统对话框给出。
  assert.match(preload, /\n\s{4}prepareLinkImport: \(payload\) => ipcRenderer\.invoke\('amazonInbounds:data:link-import:prepare', payload\)/);
  const linkPrepare = main.slice(
    main.indexOf("ipcMain.handle('amazonInbounds:data:link-import:prepare'"),
    main.indexOf("ipcMain.handle('amazonInbounds:data:link-import:discard'")
  );
  // 日期原样交给服务校验：不是字符串的值不能在这里变成空串（那就成了整表替换）。
  assert.match(linkPrepare, /const date = payload \? payload\.date : undefined;/);
  assert.match(linkPrepare, /service\.prepareLinkImport\(\{ filePath, date \}\)/);
  assert.doesNotMatch(linkPrepare, /payload\.filePath|payload && payload\.filePath/);
  // 数据管理【导出】只传栏目与日期，不再有日期区间。
  const dataExport = main.slice(main.indexOf("supportIpcHandle('amazonInbounds:data:export'"), main.indexOf("ipcMain.handle('amazonInbounds:data:link-import:prepare'"));
  assert.match(dataExport, /section: payload && payload\.section,\s*date: payload && payload\.date/);
  assert.doesNotMatch(dataExport, /startDate|endDate/);
  assert.match(main, /showImportOpenDialog\('amazon-inbounds', \{[\s\S]*?properties: \['openFile', 'multiSelections'\]/);
  assert.match(main, /showImportOpenDialog\('amazon-inbounds', \{[\s\S]*?extensions: \['csv', 'xlsx'\]/);
});

test('存档登记与架构边界的清单和 preload 保持一致', () => {
  assert.deepEqual(
    SUPPORT_ACTION_POLICIES.filter((policy) => policy.channel.startsWith('amazonInbounds:')).map((policy) => policy.channel).sort(),
    [...SUPPORT_CHANNELS].sort()
  );
  const excluded = Object.values(EXCLUDED_CHANNELS_BY_REASON).flat().filter((channel) => channel.startsWith('amazonInbounds:'));
  assert.deepEqual(excluded.sort(), [...PLAIN_CHANNELS].sort());

  const boundary = boundaries.boundaries.find((item) => item.id === 'renderer-amazon-inbounds');
  assert.ok(boundary, '缺少 renderer-amazon-inbounds 边界');
  assert.equal(boundary.state, 'active');
  assert.deepEqual(boundary.entrypoints, ['src/renderer-amazon-inbounds.js']);
  assert.deepEqual(boundary.factory.parameters, ['api', 'panel', 'modalHost']);
  assert.deepEqual([...boundary.allowedApiFields.api].sort(), preloadNamespace().map((item) => item.method).sort());
});
