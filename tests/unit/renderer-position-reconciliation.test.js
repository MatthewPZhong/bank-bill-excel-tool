'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const renderer = fs.readFileSync(path.join(ROOT, 'src', 'renderer.js'), 'utf8');
const positionRenderer = fs.readFileSync(
  path.join(ROOT, 'src', 'renderer-position-reconciliation.js'),
  'utf8'
);
const preload = fs.readFileSync(path.join(ROOT, 'src', 'preload.js'), 'utf8');
const previews = fs.readFileSync(path.join(ROOT, 'src', 'renderer-previews.js'), 'utf8');
const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function extractPanel() {
  const start = html.indexOf('id="positionReconciliationModulePanel"');
  assert.ok(start >= 0, '应存在平盘对账模块面板');
  const sectionStart = html.lastIndexOf('<section', start);
  const nextSection = html.indexOf('<section', start + 1);
  assert.ok(sectionStart >= 0 && nextSection > start, '应能提取平盘对账模块 section');
  return html.slice(sectionStart, nextSection);
}

const panel = extractPanel();

const BUTTONS = [
  ['positionReconciliationRunBtn', '开始运行'],
  ['positionReconciliationTableManagerBtn', '对账数据管理'],
  ['positionReconciliationLinkedTableManagerBtn', '链接表管理'],
  ['positionReconciliationConfigBtn', '对账配置管理'],
  ['positionReconciliationExportBtn', '结果确认']
];

// 以假按钮与假弹窗宿主驱动生产工厂：记录按钮监听的增删、打开的提示及其归属。
function createPlaceholderHarness({ closeOwnerStatus = 'closed' } = {}) {
  const buttons = new Map(BUTTONS.map(([id]) => {
    const listeners = new Set();
    return [id, {
      listeners,
      addEventListener(type, listener) { if (type === 'click') listeners.add(listener); },
      removeEventListener(type, listener) { if (type === 'click') listeners.delete(listener); },
      click() { for (const listener of [...listeners]) listener({ type: 'click' }); }
    }];
  }));
  const opened = [];
  const closedOwners = [];
  const window = {};
  vm.runInNewContext(positionRenderer, { window });
  const ui = window.__positionReconciliation.createPositionReconciliationUI({
    panel: { querySelector: (selector) => buttons.get(selector.slice(1)) || null },
    modalHost: {
      closeOwner(owner, reason) { closedOwners.push([owner, reason]); return { status: closeOwnerStatus }; }
    },
    modalBridge: {
      openModal(source, options) {
        const handle = { open: true, disposed: 0, isOpen() { return this.open; }, dispose() { this.open = false; this.disposed += 1; } };
        opened.push({ dialog: source(), owner: options && options.owner, handle });
        return { status: 'opened', handle };
      }
    },
    createAlertDialog: (message, options) => ({ message, options })
  });
  return { buttons, opened, closedOwners, ui, exported: window.__positionReconciliation };
}

test.describe('平盘对账数据处理：前端主面板占位（v3.2.26 后端清空）', () => {
  test('模块 ID、显示名和面板显隐接线完整，只保留主面板预览', () => {
    assert.match(renderer, /positionReconciliation:\s*\{\s*id:\s*'position-reconciliation-process',\s*name:\s*'平盘对账数据处理'/);
    assert.match(renderer, /entry\(MODULES\.positionReconciliation,\s*elements\.positionReconciliationModulePanel,/);
    assert.match(previews, /setCurrentModule\(MODULES\.positionReconciliation\.id\)/);
    assert.deepEqual(
      [...renderer.matchAll(/info\.previewModal === '(position-reconciliation[^']*)'/g)].map((match) => match[1]),
      ['position-reconciliation-panel']
    );
    assert.deepEqual(
      Object.keys(packageJson.scripts).filter((name) => name.startsWith('preview:position-reconciliation')),
      ['preview:position-reconciliation-panel']
    );
  });

  test('功能下拉固定三项并默认选中第一项', () => {
    assert.match(panel, /<label[^>]*>功能<\/label>/);
    const options = Array.from(panel.matchAll(/<option value="([^"]+)"([^>]*)>([^<]+)<\/option>/g))
      .map((match) => ({ value: match[1], attrs: match[2], label: match[3] }));
    assert.deepEqual(options, [
      { value: 'position-fund-nature-check', attrs: ' selected', label: '平盘资金性质校验' },
      { value: 'position-data-info-backfill', attrs: '', label: '平盘对账数据处理' },
      { value: 'position-order-writeoff', attrs: '', label: '平盘订单销账处理' }
    ]);
  });

  test('五个按钮文本和原槽位结构固定，页面不显示场景标签', () => {
    for (const [id, label] of [
      ['positionReconciliationRunBtn', '开始运行'],
      ['positionReconciliationTableManagerBtn', '对账数据管理'],
      ['positionReconciliationLinkedTableManagerBtn', '链接表管理'],
      ['positionReconciliationConfigBtn', '对账配置管理'],
      ['positionReconciliationExportBtn', '结果确认']
    ]) {
      assert.match(panel, new RegExp(`id="${id}"[^>]*>${label}<\\/button>`));
    }
    assert.ok(panel.includes('position-reconciliation-empty-label'), '第二行应保留空标签轨道');
    assert.ok(!/>\s*场景\s*</.test(panel), '新模块不得显示“场景”标签');
  });

  test('仅开始运行使用蓝色主按钮，其余四个入口使用白色次按钮', () => {
    assert.match(panel, /id="positionReconciliationRunBtn" class="primary-btn"/);
    for (const id of [
      'positionReconciliationTableManagerBtn',
      'positionReconciliationLinkedTableManagerBtn',
      'positionReconciliationConfigBtn',
      'positionReconciliationExportBtn'
    ]) {
      assert.match(panel, new RegExp(`id="${id}" class="secondary-btn"`));
    }
  });

  test('开始运行和结果确认保持对账单修复的 140px 按钮宽度', () => {
    for (const styles of [
      fs.readFileSync(path.join(ROOT, 'src', 'styles-gemini-extra.css'), 'utf8'),
      fs.readFileSync(path.join(ROOT, 'src', 'styles.css'), 'utf8')
    ]) {
      assert.match(
        styles,
        /\.position-reconciliation-board #positionReconciliationRunBtn,\s*\.position-reconciliation-board #positionReconciliationExportBtn\s*\{[\s\S]*?width:\s*140px;[\s\S]*?min-width:\s*140px;/
      );
    }
  });

  test('状态框初始文案和无图标内容层完整', () => {
    assert.ok(panel.includes('id="positionReconciliationStatusBox"'));
    assert.ok(panel.includes('class="status-box-content"'));
    assert.ok(!panel.includes('class="status-spark"'));
    assert.ok(!panel.includes('<svg'));
    assert.match(panel, /class="status-box-text">欢迎使用小助手<\/span>/);
  });

  test('前端不再访问平盘后端：preload 无平盘命名空间与 channel，工厂不接收 api', () => {
    assert.doesNotMatch(preload, /positionReconciliation/);
    assert.doesNotMatch(preload, /position-reconciliation:/);
    assert.doesNotMatch(renderer, /desktopApi\.positionReconciliation/);
    assert.doesNotMatch(positionRenderer, /desktopApi|\bapi\b/);
    const harness = createPlaceholderHarness();
    assert.deepEqual(Object.keys(harness.exported), ['createPositionReconciliationUI']);
    assert.deepEqual(Object.keys(harness.ui).sort(), ['dispose', 'enter', 'invalidate', 'leave']);
  });

  test('五个按钮只弹出后续开放提示，提示归属平盘模块且不上报错误日志', () => {
    const { buttons, opened, ui } = createPlaceholderHarness();
    // 进入页面前点击无效；进入后每个按钮各弹一次。
    buttons.get('positionReconciliationRunBtn').click();
    assert.equal(opened.length, 0);
    assert.deepEqual({ ...ui.enter() }, { status: 'ready' });
    for (const [id] of BUTTONS) buttons.get(id).click();
    assert.deepEqual(
      opened.map((item) => [item.dialog.message, item.owner, { ...item.dialog.options }]),
      BUTTONS.map(([, label]) => [
        `「${label}」功能将在后续版本开放，敬请期待。`,
        'position-reconciliation-process',
        { skipLogReport: true }
      ])
    );
  });

  test('重复进入不累积监听；离开时关闭本模块弹窗，被拒绝则留在当前页；销毁后按钮失效', () => {
    const { buttons, opened, closedOwners, ui } = createPlaceholderHarness();
    ui.enter();
    ui.enter();
    for (const [id] of BUTTONS) assert.equal(buttons.get(id).listeners.size, 1, id);
    buttons.get('positionReconciliationConfigBtn').click();
    assert.equal(opened.length, 1);

    assert.deepEqual({ ...ui.leave() }, { status: 'left' });
    assert.deepEqual(closedOwners, [['position-reconciliation-process', 'navigation']]);
    buttons.get('positionReconciliationConfigBtn').click();
    assert.equal(opened.length, 1, '离开后点击不再弹窗');

    ui.enter();
    buttons.get('positionReconciliationExportBtn').click();
    assert.equal(opened.length, 2);
    ui.dispose();
    assert.equal(opened[1].handle.disposed, 1, '销毁时关闭仍打开的提示');
    for (const [id] of BUTTONS) assert.equal(buttons.get(id).listeners.size, 0, id);
    assert.deepEqual({ ...ui.enter() }, { status: 'stale' });

    const blocked = createPlaceholderHarness({ closeOwnerStatus: 'blocked' });
    blocked.ui.enter();
    assert.deepEqual({ ...blocked.ui.leave() }, { status: 'blocked' });
    blocked.buttons.get('positionReconciliationRunBtn').click();
    assert.equal(blocked.opened.length, 1, '离开被拒绝时仍在当前页，按钮照常响应');
  });

  test('共享 Payment 解析脚本先于 renderer-dialogs 加载', () => {
    assert.ok(
      html.indexOf('./src/shared/payment-big-accounts.js') < html.indexOf('./src/renderer-dialogs.js'),
      '共享解析器必须先加载'
    );
  });
});
