'use strict';

// 表格文件数据处理的接线合同：面板入口、模块登记、preload ↔ 主进程 channel ↔ 存档登记 ↔ 架构边界的清单一致；
//   以及流程在「界面草稿 ↔ 保存请求 ↔ 执行记录里的配置说明」之间的转换。
//   界面行为由 scripts/renderer-lifecycle/fixtures/table-file-processing.js 覆盖。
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
const { normalizeFlow } = require('../../src/backend/table-file-processing/flow-config');
const { describeConfig, draftFromFlow, payloadFromDraft } = require('../../src/renderer-table-file-processing');

const SUPPORT_CHANNELS = ['flow:save', 'flow:delete', 'run', 'records:delete', 'records:export'].map((name) => `tableFileProcessing:${name}`);
const PLAIN_CHANNELS = ['state', 'flow:get', 'flow:read-sample', 'files:import', 'cancel', 'records:list', 'records:get'].map((name) => `tableFileProcessing:${name}`);

function preloadNamespace() {
  const start = preload.indexOf('  tableFileProcessing: {');
  assert.ok(start >= 0, 'preload 缺少 tableFileProcessing 命名空间');
  const end = preload.indexOf('\n  }', start);
  return [...preload.slice(start, end).matchAll(/^\s{4}(\w+): \(([^)]*)\) => ipcRenderer\.invoke\('([^']+)'/gm)]
    .map((match) => ({ method: match[1], parameters: match[2], channel: match[3] }));
}

test('面板默认隐藏：第一行「流程 + 导入文件｜开始运行」，第二行「流程设置 + 数据管理｜状态框」，不设【导出文件】', () => {
  const start = html.indexOf('<section id="tableFileProcessingModulePanel"');
  assert.ok(start >= 0, '缺少 #tableFileProcessingModulePanel');
  const panel = html.slice(start, html.indexOf('</section>', start));
  assert.match(panel, /^<section id="tableFileProcessingModulePanel" class="[^"]*\bmodule-panel\b[^"]*" hidden>/);
  const controls = [...panel.matchAll(/<(button|select) id="(\w+)" class="([\w -]+)"(?: type="button")?( disabled)?>([^<]*)/g)]
    .map((match) => [match[2], match[3].split(' ').find((name) => /-btn$/.test(name)) || match[1], Boolean(match[4]), match[5].trim()]);
  assert.deepEqual(controls, [
    ['tableFileProcessingFlowSelect', 'select', true, ''],
    ['tableFileProcessingImportBtn', 'secondary-btn', true, '导入文件'],
    ['tableFileProcessingRunBtn', 'primary-btn', true, '开始运行'],
    ['tableFileProcessingFlowSettingsBtn', 'secondary-btn', false, '流程设置'],
    ['tableFileProcessingDataManagerBtn', 'secondary-btn', false, '数据管理']
  ]);
  const rows = panel.split('<div class="control-row">').slice(1);
  assert.equal(rows.length, 2);
  assert.ok(rows[0].includes('tableFileProcessingRunBtn') && rows[1].includes('tableFileProcessingStatusBox'));
  assert.match(panel, /id="tableFileProcessingStatusBox" class="status-box">\s*<span class="status-box-content">\s*<span class="status-box-text">欢迎使用小助手<\/span>/);

  const baseStyle = html.indexOf('./src/styles-gemini-extra.css');
  const ownStyle = html.indexOf('./src/styles-table-file-processing.css');
  const ownScript = html.indexOf('<script src="./src/renderer-table-file-processing.js"></script>');
  assert.ok(baseStyle >= 0 && ownStyle > baseStyle, '本模块样式覆盖通用弹窗骨架，须排在其后');
  assert.ok(html.indexOf('./src/styles-dark-mode.css') > ownStyle, '深色模式须排在最后');
  assert.ok(ownScript >= 0 && html.indexOf('<script src="./src/renderer.js"></script>') > ownScript, '控制器脚本须先于 renderer.js 加载');
});

test('模块登记：名称「表格文件数据处理」、默认不启用、不接存档中心', () => {
  assert.match(renderer, /tableFileProcessing: \{\s*id: 'table-file-processing',\s*name: '表格文件数据处理'\s*\}/);
  assert.ok(settingsRepo.ALL_MODULE_IDS.includes('table-file-processing'));
  assert.equal(settingsRepo.DEFAULT_ENABLED_MODULES.includes('table-file-processing'), false);
  assert.match(
    renderer,
    /domainControllers\.tableFileProcessing = window\.__tableFileProcessingController\.createTableFileProcessingController\(\{\s*api: window\.desktopApi\.tableFileProcessing,\s*panel: elements\.tableFileProcessingModulePanel,\s*modalHost\s*\}\)/
  );
  assert.match(renderer, /entry\(MODULES\.tableFileProcessing, elements\.tableFileProcessingModulePanel, domainControllers\.tableFileProcessing\)/);
  assert.equal(listVisibleArchiveScopes().some((scope) => scope.id === 'table-file-processing'), false);
  assert.match(appSettings, /const ARCHIVE_UNUSED_MODULE_IDS = Object\.freeze\(\[[^\]]*'table-file-processing'[^\]]*\]\);/);
});

test('preload 的 12 个方法与主进程 channel、存档登记、架构边界一一对应；选文件、选目录、另存为都不由渲染层传路径', () => {
  const namespace = preloadNamespace();
  assert.deepEqual(namespace.map((item) => item.channel).sort(), [...SUPPORT_CHANNELS, ...PLAIN_CHANNELS].sort());
  for (const channel of SUPPORT_CHANNELS) assert.ok(main.includes(`supportIpcHandle('${channel}',`), `${channel} 须经 supportIpcHandle 登记`);
  for (const channel of PLAIN_CHANNELS) assert.ok(main.includes(`ipcMain.handle('${channel}',`), `${channel} 缺少主进程登记`);
  const registered = [...main.matchAll(/(?:supportIpcHandle|ipcMain\.handle)\('(tableFileProcessing:[^']+)'/g)].map((match) => match[1]);
  assert.deepEqual(registered.sort(), [...SUPPORT_CHANNELS, ...PLAIN_CHANNELS].sort());

  const byMethod = Object.fromEntries(namespace.map((item) => [item.method, item.parameters]));
  assert.equal(byMethod.importFiles, 'payload', '导入只带所选流程的 id，文件仍由主进程弹框选');
  assert.equal(byMethod.readSampleHeaders, '');
  const section = main.slice(main.indexOf('function registerTableFileProcessingHandlers()'));
  const runHandler = section.slice(section.indexOf("supportIpcHandle('tableFileProcessing:run',"), section.indexOf("supportIpcHandle('tableFileProcessing:records:delete',"));
  assert.match(runHandler, /showImportOpenDialog\('table-file-processing-export-directory', \{[\s\S]*?properties: \['openDirectory', 'createDirectory'\]/, '输出目录由主进程弹系统对话框选，并记住上次的位置');
  assert.match(section, /showImportOpenDialog\('table-file-processing-sample', \{[\s\S]*?properties: \['openFile'\]/);
  assert.match(section, /showImportOpenDialog\('table-file-processing', \{[\s\S]*?properties: \['openFile', 'multiSelections'\]/);
  assert.equal(/payload\.outputDir|payload\.filePaths/.test(section.slice(0, section.indexOf('\n}\n'))), false, '主进程不接受渲染层传来的路径');

  assert.deepEqual(
    SUPPORT_ACTION_POLICIES.filter((policy) => policy.channel.startsWith('tableFileProcessing:')).map((policy) => policy.channel).sort(),
    [...SUPPORT_CHANNELS].sort()
  );
  const excluded = Object.values(EXCLUDED_CHANNELS_BY_REASON).flat().filter((channel) => channel.startsWith('tableFileProcessing:'));
  assert.deepEqual(excluded.sort(), [...PLAIN_CHANNELS].sort());

  const boundary = boundaries.boundaries.find((item) => item.id === 'renderer-table-file-processing');
  assert.ok(boundary, '缺少 renderer-table-file-processing 边界');
  assert.equal(boundary.state, 'active');
  assert.deepEqual(boundary.factory.parameters, ['api', 'panel', 'modalHost']);
  assert.deepEqual([...boundary.allowedApiFields.api].sort(), namespace.map((item) => item.method).sort());
});

test('流程在界面草稿与保存请求之间往返不走样；执行记录里的配置说明写明分组、字段格式与数透表', () => {
  const saved = normalizeFlow({
    name: '月度流水拆分',
    chain: 'merge-split',
    config: {
      expectedHeaders: ['Currency', 'Region', 'Amount'],
      sampleFileName: '样例.xlsx',
      alsoOutputMerged: true,
      split: { mode: 'field', groups: [
        { fileName: 'USD-HK', conditions: [{ field: 'Currency', values: 'USD' }, { field: 'Region', values: 'HK\nSG' }] },
        { fileName: 'HKD', conditions: [{ field: 'Currency', values: 'HKD' }] }
      ] },
      output: { format: 'xlsx', fieldFormats: [{ field: 'Amount', type: 'number' }] },
      pivots: [{ sheetName: '按地区', rowFields: ['Region'], columnField: 'Currency', valueFields: [{ field: 'Amount', agg: 'sum' }, { field: 'Amount', agg: 'count' }],
        filters: [{ field: 'Currency', op: 'in', values: 'USD\nHKD' }, { field: 'Region', op: 'notEmpty' }], totalRow: false }]
    }
  });
  const draft = draftFromFlow({ id: 7, ...saved });
  assert.equal(draft.groups[0].conditions[1].valuesText, 'HK\nSG');
  const payload = payloadFromDraft(draft);
  assert.equal(payload.id, 7);
  // 原样保存一次，得到的配置与修改前相同。
  assert.deepEqual(normalizeFlow(payload), saved);

  assert.deepEqual(describeConfig(saved.config), [
    '处理链路：合并 → 拆分',
    '表头（3 列）：Currency、Region、Amount',
    '拆分方式：按字段值，2 个分组',
    '分组 1「USD-HK」：Currency 属于（USD） 且 Region 属于（HK、SG）',
    '分组 2「HKD」：Currency 属于（HKD）',
    '同时输出合并文件：是',
    '输出格式：xlsx',
    '字段格式：Amount→数字',
    '数透表 1「按地区」：行 Region；列 Currency；值 求和(Amount)、计数(Amount)；筛选 Currency 属于清单（USD、HKD） 且 Region 非空；不带总计行'
  ]);

  const rows = normalizeFlow({ name: '按行', chain: 'split', config: { expectedHeaders: ['A'], split: { mode: 'rows', rowsPerFile: 500000 },
    output: { format: 'csv', fieldFormats: [{ field: 'A', type: 'text' }] }, pivots: [] } });
  assert.deepEqual(describeConfig(rows.config), ['处理链路：拆分', '表头（1 列）：A', '拆分方式：按行数，每份 500,000 行', '输出格式：csv', '字段格式（csv 输出时不生效）：A→文本']);
  assert.deepEqual(normalizeFlow(payloadFromDraft(draftFromFlow({ id: 8, ...rows }))), rows);
});
