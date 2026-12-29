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
// 各功能自己的部分与共用的配置表单，先后与 index.html 一致，都要先于主文件装载。
const PARTS = ['renderer-position-config-form.js', 'renderer-position-fund-nature.js', 'renderer-position-data-matching.js'];
const partSources = PARTS.map((name) => fs.readFileSync(path.join(ROOT, 'src', name), 'utf8'));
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
  ['positionReconciliationTableManagerBtn', '导入文件'],
  ['positionReconciliationLinkedTableManagerBtn', '导出文件'],
  ['positionReconciliationConfigBtn', '配置/数据管理'],
  ['positionReconciliationExportBtn', '结果确认']
];

// 以假按钮与假弹窗宿主驱动生产工厂：只核对监听的增删、离开与销毁；弹窗与流程在真实 DOM 里验证
// （scripts/renderer-lifecycle/fixtures/position-recon.js）。
function createHarness({ closeOwnerStatus = 'closed', functionId = 'position-order-writeoff', getState = null,
  state = { status: 'success', stage: 'missing-inputs', inputs: [{ label: '平盘交易对账单', imported: false }] } } = {}) {
  const control = () => {
    const listeners = new Set();
    return {
      listeners, disabled: false, textContent: '', value: functionId, options: [{ textContent: '平盘对账差异确认' }], selectedIndex: 0,
      addEventListener(_type, listener) { listeners.add(listener); },
      removeEventListener(_type, listener) { listeners.delete(listener); }
    };
  };
  const controls = new Map([...BUTTONS.map(([id]) => id), 'positionReconciliationFunctionSelect'].map((id) => [id, control()]));
  const statusText = { textContent: '' };
  controls.set('positionReconciliationStatusBox', { dataset: {}, querySelector: () => statusText });
  const calls = [];
  const closedOwners = [];
  const window = {};
  const context = vm.createContext({ window });
  for (const source of partSources) vm.runInContext(source, context);
  vm.runInContext(positionRenderer, context);
  const ui = window.__positionReconciliation.createPositionReconciliationUI({
    api: { getState: async (payload) => { calls.push(payload ? `getState:${payload.feature}` : 'getState'); return getState ? getState(payload) : state; } },
    panel: { ownerDocument: {}, querySelector: (selector) => controls.get(selector.slice(1)) || null },
    modalHost: { closeOwner(owner, reason) { closedOwners.push([owner, reason]); return { status: closeOwnerStatus }; } }
  });
  return { controls, calls, closedOwners, statusText, ui, exported: window.__positionReconciliation };
}

test.describe('平盘对账数据处理：前端主面板（平盘订单销账处理、平盘资金性质校验、平盘对账数据匹配）', () => {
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

  test('功能下拉与总流程一致的四项，默认选中「平盘订单销账处理」', () => {
    assert.match(panel, /<label[^>]*>功能<\/label>/);
    const options = Array.from(panel.matchAll(/<option value="([^"]+)"([^>]*)>([^<]+)<\/option>/g))
      .map((match) => ({ value: match[1], attrs: match[2], label: match[3] }));
    assert.deepEqual(options, [
      { value: 'position-order-writeoff', attrs: ' selected', label: '平盘订单销账处理' },
      { value: 'position-fund-nature-check', attrs: '', label: '平盘资金性质校验' },
      { value: 'position-data-matching', attrs: '', label: '平盘对账数据匹配' },
      { value: 'position-diff-confirm', attrs: '', label: '平盘对账差异确认' }
    ]);
    // 前三项接了流程，最后一项由控制器提示后续开放。
    assert.match(positionRenderer, /const WRITEOFF_FUNCTION = 'position-order-writeoff';/);
    assert.match(positionRenderer, /const FUND_FUNCTION = 'position-fund-nature-check';/);
    assert.match(positionRenderer, /const MATCH_FUNCTION = 'position-data-matching';/);
    const order = ['./src/renderer/tips.js', './src/renderer/multi-select.js', ...PARTS.map((name) => `./src/${name}`), './src/renderer-position-reconciliation.js', './src/renderer.js']
      .map((file) => html.indexOf(`<script src="${file}"></script>`));
    assert.ok(order.every((position) => position > 0), String(order));
    assert.deepEqual([...order].sort((left, right) => left - right), order);
  });

  test('五个按钮文本和原槽位结构固定，页面不显示场景标签', () => {
    for (const [id, label] of [
      ['positionReconciliationRunBtn', '开始运行'],
      ['positionReconciliationTableManagerBtn', '导入文件'],
      ['positionReconciliationLinkedTableManagerBtn', '导出文件'],
      ['positionReconciliationConfigBtn', '配置/数据管理'],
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

  test('前端只经 preload 的 positionRecon 命名空间访问主进程；旧平盘命名空间与 channel 不复活', () => {
    assert.doesNotMatch(preload, /positionReconciliation/);
    assert.doesNotMatch(preload, /position-reconciliation:/);
    assert.doesNotMatch(renderer, /desktopApi\.positionReconciliation/);
    assert.match(renderer, /createPositionReconciliationUI\(\{\s*api: window\.desktopApi\.positionRecon,\s*panel: elements\.positionReconciliationModulePanel,\s*modalHost\s*\}\)/);
    const namespace = preload.slice(preload.indexOf('positionRecon: {'));
    const methods = [...namespace.slice(0, namespace.indexOf('\n  }')).matchAll(/^\s{4}(\w+):/gm)].map((match) => match[1]);
    assert.deepEqual(methods.sort(), ['cancel', 'confirm', 'deleteData', 'exportFile', 'exportOriginal', 'getAssignment', 'getConfig', 'getState', 'importAdjustments', 'importFile',
      'listData', 'listOriginals', 'listRows', 'run', 'saveAssignment', 'saveConfig', 'saveImportOptions', 'savePeriod']);
    // 渲染文件只用传入的 api，不直接碰 desktopApi；用到的方法都在上面的清单里。
    for (const source of [positionRenderer, ...partSources]) {
      assert.doesNotMatch(source, /desktopApi/);
      const used = new Set([...source.matchAll(/\bapi\.(\w+)\(/g)].map((match) => match[1]));
      assert.deepEqual([...used].filter((name) => !methods.includes(name)), []);
    }
    // 另外两个功能的每个请求都带 feature（不带就会被当成销账），18 个方法一个不少。
    const [, names] = positionRenderer.match(/const call = \(name\) => \(payload\) => api\[name\]\(\{ \.\.\.payload, feature \}\);\s+return Object\.freeze\(Object\.fromEntries\(\[([^\]]+)\]/);
    assert.deepEqual([...names.matchAll(/'(\w+)'/g)].map((match) => match[1]).sort(), methods);
    const harness = createHarness();
    assert.deepEqual(Object.keys(harness.exported), ['createPositionReconciliationUI']);
    assert.deepEqual(Object.keys(harness.ui).sort(), ['commands', 'dispose', 'enter', 'invalidate', 'leave']);
    assert.deepEqual(Object.keys(harness.ui.commands).sort(), ['confirm', 'export', 'import', 'openManager', 'run']);
  });

  test('构造不读主进程；进入时读一次状态并按阶段提示；缺少依赖直接报错', async () => {
    const harness = createHarness();
    assert.deepEqual(harness.calls, []);
    assert.deepEqual({ ...(await harness.ui.enter()) }, { status: 'ready' });
    assert.deepEqual(harness.calls, ['getState']);
    assert.equal(harness.statusText.textContent, '请点击【导入文件】导入：平盘交易对账单。');
    // 缺表时只有【导出文件】【结果确认】不可用。
    assert.deepEqual(BUTTONS.map(([id]) => harness.controls.get(id).disabled), [false, false, true, false, true]);
    assert.throws(() => harness.exported.createPositionReconciliationUI({ panel: {}, modalHost: {} }), /平盘控制器缺少领域依赖/);

    const failing = createHarness({ state: { status: 'error', message: '数据库不可用' } });
    assert.deepEqual({ ...(await failing.ui.enter()) }, { status: 'error' });
    assert.equal(failing.statusText.textContent, '状态读取失败：数据库不可用');
  });

  test('按功能读状态：另外两个功能的请求带 feature；进入时选的是未开放的项读销账的，切换到已开放的项重新读', async () => {
    const fund = createHarness({ functionId: 'position-fund-nature-check' });
    assert.deepEqual({ ...(await fund.ui.enter()) }, { status: 'ready' });
    assert.deepEqual(fund.calls, ['getState:fund-nature']);
    assert.equal(fund.statusText.textContent, '请点击【导入文件】导入：平盘交易对账单。');
    const match = createHarness({ functionId: 'position-data-matching', state: { status: 'success', stage: 'need-assignment', inputs: [], blocked: '还没有平盘渠道分工表' } });
    assert.deepEqual({ ...(await match.ui.enter()) }, { status: 'ready' });
    assert.deepEqual([match.calls, match.statusText.textContent], [['getState:data-matching'], '还没有平盘渠道分工表。']);

    const harness = createHarness({ functionId: 'position-diff-confirm' });
    const select = harness.controls.get('positionReconciliationFunctionSelect');
    const change = (value) => { select.value = value; for (const listener of select.listeners) listener(); };
    await harness.ui.enter();
    assert.deepEqual(harness.calls, ['getState']);
    assert.equal(harness.statusText.textContent, '「平盘对账差异确认」将在后续版本开放，敬请期待。');
    change('position-fund-nature-check');
    assert.equal(harness.statusText.textContent, '正在读取当前状态，请稍候…');
    await new Promise((resolve) => { setImmediate(resolve); });
    assert.deepEqual(harness.calls, ['getState', 'getState:fund-nature']);
    assert.equal(harness.statusText.textContent, '请点击【导入文件】导入：平盘交易对账单。');
    // 换到未开放的项不读主进程；再换回同一个功能也不用重读。
    change('position-diff-confirm');
    change('position-fund-nature-check');
    assert.deepEqual(harness.calls.length, 2);
    assert.equal(harness.statusText.textContent, '请点击【导入文件】导入：平盘交易对账单。');
  });

  test('已确认、另有一份没有确认的结果用不了了：照常写已确认的批次，另写要重新运行', async () => {
    const counts = { changed: 2, pending: 0 };
    const cases = {
      'position-fund-nature-check': [{ counts, outside: counts, missing: { count: 0 } }, '批次 2026-12v1 已确认，改动 4 行。可点击【导出文件】导出改动的行，导回清结算系统。'],
      'position-data-matching': [{ matched: { full: 3, half: 1, none: 0 } }, '批次 2026-12v1 已确认，平盘单全部对上 3 张，只对上一边 1 张，没有对上 0 张。可点击【导出文件】导出不平表、银行流水、平盘对账单匹配表、平盘订单修复表。']
    };
    for (const [functionId, [stats, hint]] of Object.entries(cases)) {
      for (const staleRun of [false, true]) {
        const harness = createHarness({ functionId, state: { status: 'success', stage: 'confirmed', inputs: [], run: null, staleRun, latestBatch: { batchNo: '2026-12v1', stats } } });
        await harness.ui.enter();
        const { textContent: text } = harness.statusText;
        assert.ok(text.startsWith(hint), text);
        assert.equal(text.slice(hint.length), staleRun ? '另有一份还没确认的运行结果，因为运行后输入或设置变过、用到的以前批次已删除，或软件升级改了口径，已经不能再用，需要时请重新点击【开始运行】。' : '', functionId);
        // 已确认的照样能导出，没有可以确认的。
        assert.deepEqual(['positionReconciliationLinkedTableManagerBtn', 'positionReconciliationExportBtn'].map((id) => harness.controls.get(id).disabled), [false, true]);
      }
    }
  });

  test('读状态的时候又换了功能：先回来的旧状态不会盖到新功能上', async () => {
    const pending = [];
    const harness = createHarness({ getState: (payload) => new Promise((resolve) => { pending.push({ feature: payload ? payload.feature : '', resolve }); }) });
    const select = harness.controls.get('positionReconciliationFunctionSelect');
    const answer = (index, label) => {
      pending[index].resolve({ status: 'success', stage: 'missing-inputs', inputs: [{ label, imported: false }] });
      return new Promise((resolve) => { setImmediate(resolve); });
    };
    const entering = harness.ui.enter();
    select.value = 'position-fund-nature-check';
    for (const listener of select.listeners) listener();
    assert.deepEqual(pending.map((item) => item.feature), ['', 'fund-nature']);
    await answer(1, '换汇渠道映射配置');
    await answer(0, '平盘交易对账单');
    assert.deepEqual({ ...(await entering) }, { status: 'ready' });
    assert.equal(harness.statusText.textContent, '请点击【导入文件】导入：换汇渠道映射配置。');
  });

  test('重复进入不累积监听；离开时关闭本模块弹窗，被拒绝则留在当前页；销毁后解除监听', async () => {
    const { controls, closedOwners, ui } = createHarness();
    await ui.enter();
    await ui.enter();
    for (const [id] of BUTTONS) assert.equal(controls.get(id).listeners.size, 1, id);
    assert.equal(controls.get('positionReconciliationFunctionSelect').listeners.size, 1);

    assert.deepEqual({ ...ui.leave() }, { status: 'left' });
    assert.deepEqual(closedOwners, [['position-reconciliation-process', 'navigation']]);

    await ui.enter();
    ui.dispose();
    for (const [id] of BUTTONS) assert.equal(controls.get(id).listeners.size, 0, id);
    assert.equal(controls.get('positionReconciliationFunctionSelect').listeners.size, 0);
    assert.deepEqual({ ...(await ui.enter()) }, { status: 'stale' });

    const blocked = createHarness({ closeOwnerStatus: 'blocked' });
    await blocked.ui.enter();
    assert.deepEqual({ ...blocked.ui.leave() }, { status: 'blocked' });
  });

  test('共享 Payment 解析脚本先于 renderer-dialogs 加载', () => {
    assert.ok(
      html.indexOf('./src/shared/payment-big-accounts.js') < html.indexOf('./src/renderer-dialogs.js'),
      '共享解析器必须先加载'
    );
  });
});
