'use strict';

// 线下调拨单制作的接线合同：面板入口、模块登记、preload ↔ 主进程 channel ↔ 存档登记 ↔ 架构边界的清单一致。
//   界面行为由 scripts/renderer-lifecycle/fixtures/offline-allocation.js 覆盖，口径由 tests/unit/main-process/offline-allocation/ 覆盖。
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
const boundaries = JSON.parse(read('architecture/boundaries.json'));
const settingsRepo = require('../../src/backend/database/settings-repository');
const { listVisibleArchiveScopes } = require('../../src/main-process/archive-center/module-scope-registry');
const { SUPPORT_ACTION_POLICIES, EXCLUDED_CHANNELS_BY_REASON } = require('../../src/main-process/archive-center/task-policy-registry');

// 会写数据或写文件的动作，与其他任务互斥。
const SUPPORT_CHANNELS = [
  'template:commit-import', 'template:commit-update', 'template:rename', 'template:delete', 'template:save-mappings',
  'template:save-feature-filters', 'template:save-account-mappings', 'template:save-strategies', 'template-file:commit-import', 'template-file:export',
  'import:commit', 'export:result', 'data:save-file', 'data:delete-file', 'data:delete', 'data:export'
].map((name) => `offlineAllocation:${name}`);
const PLAIN_CHANNELS = [
  'state', 'template:list', 'template:prepare-import', 'template:prepare-update', 'template:discard-import',
  'template-file:prepare-import', 'import:prepare', 'import:discard', 'data:list-rows', 'data:list-files', 'data:preview-file'
].map((name) => `offlineAllocation:${name}`);
const ALL_CHANNELS = [...SUPPORT_CHANNELS, ...PLAIN_CHANNELS].sort();

function preloadNamespace() {
  const start = preload.indexOf('  offlineAllocation: {');
  assert.ok(start >= 0, 'preload 缺少 offlineAllocation 命名空间');
  return [...preload.slice(start, preload.indexOf('\n  },', start)).matchAll(/^\s{4}(\w+): \((\w*)\) => ipcRenderer\.invoke\('([^']+)'/gm)]
    .map((match) => ({ method: match[1], argument: match[2], channel: match[3] }));
}

function panelSource() {
  const start = html.indexOf('<section id="offlineAllocationModulePanel"');
  assert.ok(start >= 0, '缺少 #offlineAllocationModulePanel');
  return html.slice(start, html.indexOf('</section>', start));
}

test('面板默认隐藏，六个入口与唯一的模式按需求固定，【导出文件】初始不可用', () => {
  const panel = panelSource();
  assert.match(panel, /^<section id="offlineAllocationModulePanel" class="[^"]*\bmodule-panel\b[^"]*" hidden>/);
  const buttons = [...panel.matchAll(/<button id="(\w+)" class="[^"]+" type="button"([^>]*)>([^<]+)<\/button>/g)]
    .map((match) => [match[1], /\bdisabled\b/.test(match[2]), match[3]]);
  assert.deepEqual(buttons, [
    ['offlineAllocationImportBtn', false, '导入文件'],
    ['offlineAllocationExportBtn', true, '导出文件'],
    ['offlineAllocationDataManagerBtn', false, '数据管理'],
    ['offlineAllocationImportTemplateBtn', false, '导入模板'],
    ['offlineAllocationManageTemplateBtn', false, '模板管理'],
    ['offlineAllocationAccountMappingBtn', false, '账户映射']
  ]);
  assert.deepEqual([...panel.matchAll(/<option [^>]*>([^<]+)<\/option>/g)].map((match) => match[1]), ['制作线下调拨单']);
  assert.doesNotMatch(panel, /导出明细|导出余额|余额管理/);
});

test('样式与脚本按顺序装配：弹窗脚本先于控制器，控制器先于 renderer.js，样式在深色模式之前', () => {
  const at = (text) => {
    const index = html.indexOf(text);
    assert.ok(index >= 0, `index.html 缺少 ${text}`);
    return index;
  };
  const order = [
    './src/styles-gemini-extra.css', './src/styles-offline-allocation.css', './src/styles-dark-mode.css',
    '<script src="./src/renderer/dialogs/offline-allocation.js"></script>',
    '<script src="./src/renderer-offline-allocation.js"></script>',
    '<script src="./src/renderer.js"></script>'
  ].map(at);
  assert.deepEqual(order, [...order].sort((left, right) => left - right));
});

test('模块登记：功能收纳可见、默认不启用，路由已登记，不接存档中心', () => {
  assert.match(renderer, /offlineAllocation: \{\s*id: 'offline-allocation',\s*name: '线下调拨单制作'\s*\}/);
  assert.ok(settingsRepo.ALL_MODULE_IDS.includes('offline-allocation'));
  assert.equal(settingsRepo.DEFAULT_ENABLED_MODULES.includes('offline-allocation'), false);
  assert.match(renderer, /entry\(MODULES\.offlineAllocation, elements\.offlineAllocationModulePanel, domainControllers\.offlineAllocation\)/);
  assert.equal(listVisibleArchiveScopes().some((scope) => scope.id === 'offline-allocation'), false);
  assert.match(appSettings, /const ARCHIVE_UNUSED_MODULE_IDS = Object\.freeze\(\[[^\]]*'offline-allocation'[^\]]*\]\);/);
});

test('preload、主进程登记、存档登记与架构边界的清单一致；写入动作都经忙碌互斥', () => {
  const namespace = preloadNamespace();
  assert.deepEqual(namespace.map((item) => item.channel).sort(), ALL_CHANNELS);
  const handled = (pattern) => [...main.matchAll(pattern)].map((match) => match[1]).sort();
  assert.deepEqual(handled(/supportIpcHandle\('(offlineAllocation:[^']+)'/g), [...SUPPORT_CHANNELS].sort());
  assert.deepEqual(handled(/ipcMain\.handle\('(offlineAllocation:[^']+)'/g), [...PLAIN_CHANNELS].sort());

  const own = (channel) => channel.startsWith('offlineAllocation:');
  assert.deepEqual(SUPPORT_ACTION_POLICIES.map((policy) => policy.channel).filter(own).sort(), [...SUPPORT_CHANNELS].sort());
  assert.deepEqual(Object.values(EXCLUDED_CHANNELS_BY_REASON).flat().filter(own).sort(), [...PLAIN_CHANNELS].sort());

  const methods = namespace.map((item) => item.method).sort();
  for (const id of ['renderer-offline-allocation', 'renderer-dialog-offline-allocation']) {
    const boundary = boundaries.boundaries.find((item) => item.id === id);
    assert.ok(boundary, `缺少 ${id} 边界`);
    assert.equal(boundary.state, 'active');
    assert.deepEqual([...boundary.allowedApiFields.api].sort(), methods);
  }
});

test('选文件与另存为都由主进程弹系统对话框，渲染层不传文件路径', () => {
  const withoutArgument = preloadNamespace().filter((item) => !item.argument).map((item) => item.method).sort();
  assert.deepEqual(withoutArgument, [
    'exportResult', 'exportTemplateFile', 'getState', 'listTemplates', 'prepareImport', 'prepareTemplateFileImport', 'prepareTemplateImport'
  ]);
  const handlers = main.slice(main.indexOf('function registerOfflineAllocationHandlers() {'), main.indexOf("supportIpcHandle('offlineAllocation:data:export'"));
  assert.doesNotMatch(handlers, /payload\.(?:filePath|filePaths|targetPath)/);
});

test('界面文案用「中台账户号」，不出现网银账单模块的「清结算」叫法', () => {
  const sources = ['src/renderer-offline-allocation.js', 'src/renderer/dialogs/offline-allocation.js', 'src/main-process/offline-allocation/service.js',
    'src/backend/offline-allocation/definitions.js', 'src/backend/offline-allocation/mappings.js', 'src/backend/offline-allocation/row-builder.js'];
  for (const source of sources) assert.doesNotMatch(read(source), /清结算/, source);
  const dialogs = read('src/renderer/dialogs/offline-allocation.js');
  assert.match(dialogs, /label: '网银账单账户号' \}, \{ key: 'officeAccount', label: '中台账户号' \}/);
  // v3.2.34：按钮改名为【导入模板配置】【导出模板配置】，提示里不能还写着旧名字；提到网银账单模块自己的模板文件的除外。
  assert.doesNotMatch(dialogs, /导[入出]模板文件/);
  for (const source of sources.filter((item) => item.startsWith('src/main-process') || item.startsWith('src/backend'))) {
    assert.doesNotMatch(read(source).split('\n').filter((line) => !line.trim().startsWith('//')).join('\n'), /【导[入出]模板文件】/, source);
  }
});
