'use strict';

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

// v3.2.26 设置 → 通用设置（spec：changes/v3.2.26/feat/ai-assistant-floating-window/spec.md §4.1、§4.2）。
//   真实设置弹窗、通用设置工厂与宿主；通用设置 API 为受控替身（状态在内存中），不登记系统自启动、不建托盘。
module.exports = async ({ js, load, reset, assert, test, layout }) => {
  const root = path.resolve(__dirname, '../../..');
  const renderer = fs.readFileSync(path.join(root, 'src/renderer.js'), 'utf8');
  const program = acorn.parse(renderer, { ecmaVersion: 'latest' }).body;
  const escapeHtmlNode = program.find((node) => node.type === 'FunctionDeclaration' && node.id.name === 'escapeHtml');
  const modulesNode = program.find((node) => node.type === 'VariableDeclaration' && node.declarations[0].id.name === 'MODULES');
  assert.ok(escapeHtmlNode && modulesNode, '生产 escapeHtml 与 MODULES 应存在');
  const escapeHtmlSource = renderer.slice(escapeHtmlNode.start, escapeHtmlNode.end);
  const modulesSource = renderer.slice(modulesNode.declarations[0].init.start, modulesNode.declarations[0].init.end);

  async function setup({ settings = {}, hold = [], layoutOptions = null, open = true } = {}) {
    await reset('<div id="modalRoot"></div>', layoutOptions ? { layout: layoutOptions } : undefined);
    await js(escapeHtmlSource + '\n;void 0;');
    await load('src/renderer/dialogs/toolbox.js');
    await load('src/renderer-dialogs.js');
    await load('src/renderer/dialogs/general-settings.js');
    await load('src/renderer/dialogs/app-settings.js');
    await js(`
      window.FIXTURE_MODULES = ${modulesSource};
      window.gs = { calls: [], hold: {}, results: { get: [], setBackgroundEnabled: [], setLaunchAtLogin: [] },
        current: ${JSON.stringify({ backgroundEnabled: true, trayActive: true, launchAtLogin: false, launchAtLoginSupported: true, launchAtLoginReason: '', ...settings })},
        defer() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; } };
      for (const name of ${JSON.stringify(hold)}) gs.hold[name] = gs.defer();
      gs.snapshot = () => ({ status: 'success', ...gs.current });
      gs.call = async (name, argument, apply) => {
        gs.calls.push([name, argument]);
        if (gs.hold[name]) await gs.hold[name].promise;
        const forced = gs.results[name].shift();
        if (forced) { if (forced.throws) throw new Error(forced.throws); return forced.bare ? forced.bare : { ...gs.snapshot(), ...forced }; }
        apply();
        return gs.snapshot();
      };
      gs.api = { generalSettings: {
        get: () => gs.call('get', undefined, () => {}),
        setBackgroundEnabled: (value) => gs.call('setBackgroundEnabled', value, () => { gs.current.backgroundEnabled = value === true; gs.current.trayActive = value === true; }),
        setLaunchAtLogin: (value) => gs.call('setLaunchAtLogin', value, () => { gs.current.launchAtLogin = value === true; })
      } };
      gs.count = (name) => gs.calls.filter((call) => call[0] === name).length;
      gs.bridge = window.__rendererModalBridge;
      gs.dialogs = window.__createTestRendererDialogs({ modalBridge: gs.bridge, state: {}, elements: {}, desktopApi: {}, appConstants: {} });
      gs.general = window.__generalSettingsDialogs.createGeneralSettingsDialogs({ api: gs.api });
      gs.settings = window.__appSettingsDialogs.createAppSettingsDialogs({
        api: {}, modalBridge: gs.bridge, modules: FIXTURE_MODULES,
        ui: { escapeHtml, createConfirmDialog: gs.dialogs.createConfirmDialog,
          getDarkModeController: () => null, mountAppearanceSettings: () => null,
          mountGeneralSettings: (pane, options) => gs.general.mountGeneralSettings(pane, options),
          applyAppUpdateActionResult() {}, applyAppUpdateStatus() {}, getAppUpdateStatus: () => ({}),
          refreshOpenAppUpdateDialog() {}, restartAndInstallAppUpdate() {} } });
      gs.open = () => { gs.handle = gs.bridge.openModal(() => (gs.overlay = gs.settings.createAppUpdateSettingsDialog())).handle; };
      gs.pane = () => gs.overlay.querySelector('[data-pane="general"]');
      gs.q = (selector) => gs.pane().querySelector(selector);
      gs.launch = () => gs.q('[data-role="launch-at-login"]');
      gs.background = () => gs.q('[data-role="background-enabled"]');
      gs.set = (element, checked) => { element.checked = checked; element.dispatchEvent(new Event('change', { bubbles: true })); };
      gs.rows = () => [...gs.pane().querySelectorAll('.app-update-settings-row')].map((row) => row.querySelector('.app-update-settings-label').textContent);
      gs.feedback = () => { const element = gs.q('[data-role="general-settings-feedback"]'); return element.hidden ? '' : element.textContent; };
      gs.note = () => { const element = gs.q('[data-role="launch-at-login-note"]'); return element.hidden ? '' : element.textContent; };
      void 0;`);
    if (open) {
      await js('gs.open(); gs.overlay.querySelector(\'[data-tab="general"]\').click(); void 0;');
      if (!hold.includes('get')) await waitFor('gs.background().disabled === false', '通用设置加载');
    }
  }

  async function waitFor(expression, description = expression) {
    return js(`new Promise((resolve, reject) => {
      const until = Date.now() + 3000;
      const check = () => {
        try { if (${expression}) return resolve(true); } catch (error) { return reject(error); }
        if (Date.now() > until) return reject(new Error('等待条件超时：' + ${JSON.stringify(description)}));
        setTimeout(check, 20);
      };
      check();
    })`);
  }
  const settle = () => js('new Promise((resolve) => setTimeout(resolve, 30))');

  await test('通用设置位于「版本管理」下方；两个勾选框「开机自启动」默认不勾选、「开启应用后台」默认勾选；进入本栏才读取', async () => {
    await setup({ open: false });
    await js('gs.open(); void 0;');
    assert.deepEqual(await js(`[...gs.overlay.querySelectorAll('.app-settings-nav-item')].map((item) => item.dataset.tab)`),
      ['update', 'general', 'archive', 'data', 'appearance']);
    assert.deepEqual(await js(`[...gs.overlay.querySelectorAll('.app-settings-nav-item')].slice(0, 2).map((item) => item.querySelector('span:not(.app-settings-nav-icon)').textContent)`),
      ['版本管理', '通用设置']);
    assert.equal(await js('gs.count("get")'), 0);
    assert.equal(await js('gs.pane().hidden'), true);
    await js(`gs.overlay.querySelector('[data-tab="general"]').click(); void 0;`);
    await waitFor('gs.background().disabled === false');
    assert.equal(await js('gs.pane().hidden'), false);
    assert.equal(await js(`gs.q('#generalSettingsHeading').textContent`), '通用设置');
    assert.deepEqual(await js('gs.rows()'), ['开机自启动', '开启应用后台']);
    assert.deepEqual(await js('[gs.launch().checked, gs.background().checked]'), [false, true]);
    assert.equal(await js(`gs.overlay.querySelector('[data-footer="update"]').hidden`), true);
    assert.equal(await js(`gs.overlay.querySelector('[data-tab="general"]').getAttribute('aria-current')`), 'page');
    assert.equal(await js('gs.count("get")'), 1);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('勾选与取消各自保存；每次进入本栏重新读取（系统里改掉自启动后界面跟上）', async () => {
    await setup();
    await js('gs.set(gs.launch(), true); void 0;');
    await waitFor('gs.current.launchAtLogin === true && gs.launch().disabled === false');
    assert.equal(await js('gs.launch().checked'), true);
    await js('gs.set(gs.background(), false); void 0;');
    await waitFor('gs.current.backgroundEnabled === false && gs.background().disabled === false');
    assert.equal(await js('gs.background().checked'), false);
    assert.deepEqual(await js('gs.calls.slice(1)'), [['setLaunchAtLogin', true], ['setBackgroundEnabled', false]]);
    await js(`gs.current.launchAtLogin = false; gs.overlay.querySelector('[data-tab="update"]').click(); gs.overlay.querySelector('[data-tab="general"]').click(); void 0;`);
    await waitFor('gs.launch().checked === false && gs.count("get") === 2');
    assert.equal(await js('gs.pane().hidden'), false);
    await js(`gs.overlay.querySelector('[data-tab="update"]').click(); void 0;`);
    assert.equal(await js('gs.pane().hidden'), true);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('保存未返回前两个勾选框都不可用、设置不能关闭；保存失败时恢复原状态并在本页提示', async () => {
    await setup({ hold: ['setBackgroundEnabled'] });
    await js('gs.set(gs.background(), false); void 0;');
    await settle();
    assert.deepEqual(await js('[gs.launch().disabled, gs.background().disabled]'), [true, true]);
    assert.equal(await js('gs.bridge.closeModal(gs.overlay).status'), 'blocked');
    await js(`gs.results.setBackgroundEnabled.push({ status: 'error', message: '保存「开启应用后台」失败，系统异常已写入日志文件' }); gs.hold.setBackgroundEnabled.resolve(); void 0;`);
    await waitFor('gs.background().disabled === false');
    assert.equal(await js('gs.background().checked'), true);
    assert.equal(await js('gs.feedback()'), '保存「开启应用后台」失败，系统异常已写入日志文件');
    assert.equal(await js(`gs.q('[data-role="general-settings-feedback"]').getAttribute('role')`), 'alert');
    // 调用本身抛错、或系统异常结果不带当前状态：同样恢复
    await js(`gs.hold.setBackgroundEnabled = null; gs.results.setLaunchAtLogin.push({ throws: 'IPC 不可用' }); gs.set(gs.launch(), true); void 0;`);
    await waitFor(`gs.feedback() === 'IPC 不可用'`);
    assert.equal(await js('gs.launch().checked'), false);
    await js(`gs.results.setLaunchAtLogin.push({ bare: { status: 'error', message: '保存「开机自启动」失败' } }); gs.set(gs.launch(), true); void 0;`);
    await waitFor(`gs.feedback() === '保存「开机自启动」失败'`);
    assert.equal(await js('gs.launch().checked'), false);
    // 系统未接受自启动：主进程返回失败并带回实际状态
    await js(`gs.results.setLaunchAtLogin.push({ status: 'error', message: '系统未接受开机自启动的设置', launchAtLogin: false }); gs.set(gs.launch(), true); void 0;`);
    await waitFor(`gs.feedback() === '系统未接受开机自启动的设置'`);
    assert.equal(await js('gs.launch().checked'), false);
    // 再次保存成功后提示清除
    await js('gs.set(gs.launch(), true); void 0;');
    await waitFor('gs.launch().checked === true && gs.launch().disabled === false');
    assert.equal(await js('gs.feedback()'), '');
    assert.equal(await js('gs.bridge.closeModal(gs.overlay).status'), 'closed');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('当前运行方式不支持开机自启动时：勾选框不可用并说明原因，「开启应用后台」不受影响', async () => {
    await setup({ settings: { launchAtLoginSupported: false, launchAtLoginReason: '开发版不支持开机自启动' } });
    assert.equal(await js('gs.launch().disabled'), true);
    assert.equal(await js('gs.note()'), '开发版不支持开机自启动');
    assert.equal(await js('gs.background().disabled'), false);
    await js('gs.set(gs.background(), false); void 0;');
    await waitFor('gs.current.backgroundEnabled === false');
    assert.equal(await js('gs.count("setLaunchAtLogin")'), 0);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('读取失败：两个勾选框保持不可用并提示', async () => {
    await setup({ open: false });
    await js(`gs.results.get.push({ bare: { status: 'error', message: '读取通用设置失败' } }); gs.open();
      gs.overlay.querySelector('[data-tab="general"]').click(); void 0;`);
    await waitFor(`gs.feedback() === '读取通用设置失败'`);
    assert.deepEqual(await js('[gs.launch().disabled, gs.background().disabled]'), [true, true]);
    assert.deepEqual(await js('__testErrors'), []);
  });

  for (const [name, options, settings] of [
    ['general-settings-light', { width: 1080, height: 760, theme: 'light' }, {}],
    ['general-settings-unsupported-dark', { width: 1080, height: 760, theme: 'dark' }, { launchAtLoginSupported: false, launchAtLoginReason: '开发版不支持开机自启动' }],
    ['general-settings-zoom-150', { width: 1080, height: 760, theme: 'light', zoom: 1.5 }, { launchAtLogin: true }]
  ]) {
    await test(`生产样式 ${options.width}×${options.height}${options.zoom ? ` @${options.zoom * 100}%` : ''} ${options.theme}：通用设置（${name}）`, async () => {
      await reset();
      await setup({ settings, layoutOptions: options });
      const geometry = await js(`(() => {
        const card = gs.overlay.querySelector('.app-update-settings-card').getBoundingClientRect();
        const inside = (element) => { const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.left >= card.left - 1 && rect.right <= card.right + 1 && rect.top >= card.top - 1 && rect.bottom <= card.bottom + 1; };
        const heading = gs.q('#generalSettingsHeading').getBoundingClientRect();
        const rows = [...gs.pane().querySelectorAll('.app-update-settings-row')];
        const pane = gs.pane().getBoundingClientRect();
        const nav = [...gs.overlay.querySelectorAll('.app-settings-nav-item')].map((item) => item.getBoundingClientRect());
        return {
          navBelowUpdate: nav[1].top >= nav[0].bottom - 1 && nav[1].bottom <= nav[2].top + 1,
          headingTopLeft: heading.left - pane.left < 80 && heading.top - pane.top < 80,
          headingAboveRows: rows.every((row) => row.getBoundingClientRect().top >= heading.bottom),
          controlsInside: rows.every((row) => inside(row.querySelector('input'))),
          controlsRightOfLabels: rows.every((row) => row.querySelector('.app-update-settings-label').getBoundingClientRect().right
            <= row.querySelector('input').getBoundingClientRect().left),
          paneOverflow: gs.pane().scrollWidth > gs.pane().clientWidth + 1,
          cardFits: card.right <= innerWidth + 1 && card.bottom <= innerHeight + 1
        };
      })()`);
      assert.deepEqual(geometry, {
        navBelowUpdate: true, headingTopLeft: true, headingAboveRows: true, controlsInside: true,
        controlsRightOfLabels: true, paneOverflow: false, cardFits: true
      });
      await layout.settle();
      await js('new Promise((resolve) => setTimeout(resolve, 250))');
      await layout.evidence(name, { geometry });
    });
  }
};
