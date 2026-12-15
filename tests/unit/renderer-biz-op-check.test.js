'use strict';

// 业务OP校验的接线合同：面板按钮、模块登记、preload ↔ 主进程 channel ↔ 存档登记 ↔ 架构边界的清单一致。
//   行为由 scripts/renderer-lifecycle/fixtures/biz-op-check.js 与 tests/unit/main-process/biz-op-check-service.test.js 覆盖。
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
const { RETIRED_MODULE_IDS } = require('../../src/backend/database/retired-modules');
const { SUPPORT_ACTION_POLICIES, EXCLUDED_CHANNELS_BY_REASON } = require('../../src/main-process/archive-center/task-policy-registry');

const SUPPORT_CHANNELS = ['bizOpCheck:import', 'bizOpCheck:run', 'bizOpCheck:export', 'bizOpCheck:data:delete'];
const PLAIN_CHANNELS = ['bizOpCheck:state', 'bizOpCheck:data:list', 'bizOpCheck:run:preflight', 'bizOpCheck:cancel'];

function preloadNamespace() {
  const start = preload.indexOf('  bizOpCheck: {');
  assert.ok(start >= 0, 'preload 缺少 bizOpCheck 命名空间');
  const end = preload.indexOf('\n  },', start);
  return [...preload.slice(start, end).matchAll(/^\s{4}(\w+): \([^)]*\) => ipcRenderer\.invoke\('([^']+)'/gm)]
    .map((match) => ({ method: match[1], channel: match[2] }));
}

test('面板默认隐藏，四个按钮与文案固定，【导出结果】初始不可用', () => {
  const start = html.indexOf('<section id="bizOpCheckModulePanel"');
  assert.ok(start >= 0, '缺少 #bizOpCheckModulePanel');
  const panel = html.slice(start, html.indexOf('</section>', start));
  assert.match(panel, /^<section id="bizOpCheckModulePanel" class="[^"]*\bmodule-panel\b[^"]*" hidden>/);
  const buttons = [...panel.matchAll(/<button id="(\w+)" class="([\w-]+)" type="button"( disabled)?>([^<]+)<\/button>/g)]
    .map((match) => [match[1], match[2], Boolean(match[3]), match[4]]);
  assert.deepEqual(buttons, [
    ['bizOpCheckImportBtn', 'secondary-btn', false, '导入文件'],
    ['bizOpCheckRunBtn', 'primary-btn', false, '开始运行'],
    ['bizOpCheckExportBtn', 'secondary-btn', true, '导出结果'],
    ['bizOpCheckDataManagerBtn', 'secondary-btn', false, '数据管理']
  ]);
  assert.match(panel, /id="bizOpCheckStatusBox" class="status-box">\s*<span class="status-box-content">\s*<span class="status-box-text">欢迎使用小助手<\/span>/);

  const baseStyle = html.indexOf('./src/styles-gemini-extra.css');
  const ownStyle = html.indexOf('./src/styles-biz-op-check.css');
  const ownScript = html.indexOf('<script src="./src/renderer-biz-op-check.js"></script>');
  assert.ok(baseStyle >= 0 && ownStyle > baseStyle, '本模块样式覆盖通用弹窗骨架，须排在其后');
  assert.ok(html.indexOf('./src/styles-dark-mode.css') > ownStyle, '深色模式须排在最后');
  assert.ok(ownScript >= 0 && html.indexOf('<script src="./src/renderer.js"></script>') > ownScript, '控制器脚本须先于 renderer.js 加载');
});

test('模块登记：名称「业务OP校验」、默认不启用，与下线的 biz-op-recon 是两个 id', () => {
  assert.match(renderer, /bizOpCheck: \{\s*id: 'biz-op-check',\s*name: '业务OP校验'\s*\}/);
  assert.ok(settingsRepo.ALL_MODULE_IDS.includes('biz-op-check'));
  assert.equal(settingsRepo.DEFAULT_ENABLED_MODULES.includes('biz-op-check'), false);
  assert.ok(RETIRED_MODULE_IDS.includes('biz-op-recon'), '旧模块继续按已下线处理，旧数据不动');
  assert.equal(RETIRED_MODULE_IDS.includes('biz-op-check'), false);
  assert.match(
    renderer,
    /domainControllers\.bizOpCheck = window\.__bizOpCheckController\.createBizOpCheckController\(\{\s*api: window\.desktopApi\.bizOpCheck,\s*panel: elements\.bizOpCheckModulePanel,\s*modalHost\s*\}\)/
  );
  assert.match(renderer, /entry\(MODULES\.bizOpCheck, elements\.bizOpCheckModulePanel, domainControllers\.bizOpCheck\)/);
});

test('不接存档中心：不在存档范围内，也不出现在存档中心的模块筛选与期限清单里', () => {
  assert.equal(listVisibleArchiveScopes().some((scope) => scope.id === 'biz-op-check'), false);
  assert.match(appSettings, /const ARCHIVE_UNUSED_MODULE_IDS = Object\.freeze\(\[[^\]]*'biz-op-check'[^\]]*\]\);/);
  assert.equal((appSettings.match(/\.filter\(\(module\) => !ARCHIVE_UNUSED_MODULE_IDS\.includes\(module\.id\)\)/g) || []).length, 2);
});

test('preload 的 8 个方法与主进程 channel、存档登记、架构边界一一对应；渲染层不传文件路径', () => {
  const namespace = preloadNamespace();
  assert.deepEqual(namespace.map((item) => item.channel).sort(), [...SUPPORT_CHANNELS, ...PLAIN_CHANNELS].sort());
  for (const channel of SUPPORT_CHANNELS) {
    assert.ok(main.includes(`supportIpcHandle('${channel}',`), `${channel} 须经 supportIpcHandle 登记`);
  }
  for (const channel of PLAIN_CHANNELS) assert.ok(main.includes(`ipcMain.handle('${channel}',`), `${channel} 缺少主进程登记`);
  const registered = [...main.matchAll(/(?:supportIpcHandle|ipcMain\.handle)\('(bizOpCheck:[^']+)'/g)].map((match) => match[1]);
  assert.deepEqual(registered.sort(), [...SUPPORT_CHANNELS, ...PLAIN_CHANNELS].sort());
  // 选文件与另存为都由主进程弹系统对话框。
  assert.match(preload, /\n\s{4}importFiles: \(\) => ipcRenderer\.invoke\('bizOpCheck:import'\)/);
  assert.match(main, /showImportOpenDialog\('biz-op-check', \{[\s\S]*?properties: \['openFile', 'multiSelections'\][\s\S]*?extensions: \['xlsx'\]/);

  assert.deepEqual(
    SUPPORT_ACTION_POLICIES.filter((policy) => policy.channel.startsWith('bizOpCheck:')).map((policy) => policy.channel).sort(),
    [...SUPPORT_CHANNELS].sort()
  );
  const excluded = Object.values(EXCLUDED_CHANNELS_BY_REASON).flat().filter((channel) => channel.startsWith('bizOpCheck:'));
  assert.deepEqual(excluded.sort(), [...PLAIN_CHANNELS].sort());

  const boundary = boundaries.boundaries.find((item) => item.id === 'renderer-biz-op-check');
  assert.ok(boundary, '缺少 renderer-biz-op-check 边界');
  assert.equal(boundary.state, 'active');
  assert.deepEqual(boundary.factory.parameters, ['api', 'panel', 'modalHost']);
  assert.deepEqual([...boundary.allowedApiFields.api].sort(), namespace.map((item) => item.method).sort());
});

// 输入变更后导出须二次确认：主进程在未确认时只返回 confirm-stale，不弹另存为。
test('导出「输入已变更」的结果：未带 confirmStale 时主进程先返回 confirm-stale', () => {
  const start = main.indexOf("supportIpcHandle('bizOpCheck:export',");
  const source = main.slice(start, main.indexOf("supportIpcHandle('bizOpCheck:data:delete',", start));
  const guard = source.indexOf("return { status: 'confirm-stale'");
  assert.ok(guard > 0 && guard < source.indexOf('dialog.showSaveDialog('), '确认须在另存为之前');
  assert.match(source, /target\.stale && !\(payload && payload\.confirmStale === true\)/);
});
