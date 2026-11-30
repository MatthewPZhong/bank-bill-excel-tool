'use strict';

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

// v3.2.25 设置 → AI设置（spec：changes/v3.2.25/feat/billflow-automation/spec.md §4.1、§4.2）。
//   真实设置弹窗、AI设置工厂与宿主；自动化 API 为受控替身（状态在内存中），不读写用户文件、不启动监听。
module.exports = async ({ js, load, reset, assert, test, layout }) => {
  const root = path.resolve(__dirname, '../../..');
  const renderer = fs.readFileSync(path.join(root, 'src/renderer.js'), 'utf8');
  const program = acorn.parse(renderer, { ecmaVersion: 'latest' }).body;
  const escapeHtmlNode = program.find((node) => node.type === 'FunctionDeclaration' && node.id.name === 'escapeHtml');
  const modulesNode = program.find((node) => node.type === 'VariableDeclaration' && node.declarations[0].id.name === 'MODULES');
  assert.ok(escapeHtmlNode && modulesNode, '生产 escapeHtml 与 MODULES 应存在');
  const escapeHtmlSource = renderer.slice(escapeHtmlNode.start, escapeHtmlNode.end);
  const modulesSource = renderer.slice(modulesNode.declarations[0].init.start, modulesNode.declarations[0].init.end);

  async function setup({ enabled = false, bindings = [], hold = [], layoutOptions = null, open = true } = {}) {
    await reset('<div id="modalRoot"></div>', layoutOptions ? { layout: layoutOptions } : undefined);
    await js(escapeHtmlSource + '\n;void 0;');
    await load('src/renderer/dialogs/toolbox.js');
    await load('src/renderer-dialogs.js');
    await load('src/renderer/dialogs/ai-settings.js');
    await load('src/renderer/dialogs/app-settings.js');
    await js(`
      window.FIXTURE_MODULES = ${modulesSource};
      window.ai = { calls: [], hold: {}, enabled: ${JSON.stringify(enabled)}, bindings: ${JSON.stringify(bindings)}, staleCount: 0,
        results: { setEnabled: [], openLog: [], saveBindings: [], getSettings: [] },
        defer() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; },
        clone: (value) => JSON.parse(JSON.stringify(value)) };
      for (const name of ${JSON.stringify(hold)}) ai.hold[name] = ai.defer();
      ai.channels = [{ id: 1, name: '花旗-香港' }, { id: 2, name: '中行-上海' }];
      ai.templates = [
        { id: 10, name: '花旗-香港-子模板-1', channelId: 1, channelName: '花旗-香港' },
        { id: 20, name: '汇丰-伦敦', channelId: 0 }
      ];
      ai.api = {
        automation: {
          async getSettings() { ai.calls.push(['getSettings']); if (ai.hold.getSettings) await ai.hold.getSettings.promise;
            return ai.results.getSettings.shift() || { status: 'success', enabled: ai.enabled }; },
          async setEnabled(value) { ai.calls.push(['setEnabled', value]); if (ai.hold.setEnabled) await ai.hold.setEnabled.promise;
            const forced = ai.results.setEnabled.shift();
            if (forced) { if (forced.throws) throw new Error(forced.throws); return forced; }
            ai.enabled = value === true; return { status: 'success', enabled: ai.enabled }; },
          async openLog() { ai.calls.push(['openLog']); if (ai.hold.openLog) await ai.hold.openLog.promise;
            return ai.results.openLog.shift() || { status: 'success', filePath: '/fixture/automation/automation_activity_log.txt' }; },
          async listBindings() { ai.calls.push(['listBindings']); if (ai.hold.listBindings) await ai.hold.listBindings.promise;
            return { status: 'success', bindings: ai.clone(ai.bindings), staleCount: ai.staleCount }; },
          async saveBindings(payload) { ai.calls.push(['saveBindings', ai.clone(payload)]); if (ai.hold.saveBindings) await ai.hold.saveBindings.promise;
            const forced = ai.results.saveBindings.shift();
            if (forced) return forced;
            ai.bindings = payload.bindings.map((row) => ({ ...row, ownerName: 'saved' }));
            return { status: 'success', bindings: ai.clone(ai.bindings), staleCount: 0, message: '银行对照已保存' }; }
        },
        templates: { async list() { ai.calls.push(['templates.list']); return ai.clone(ai.templates); } },
        statementChannels: { async list() { ai.calls.push(['channels.list']); return ai.clone(ai.channels); } }
      };
      ai.count = (name) => ai.calls.filter((call) => call[0] === name).length;
      ai.last = (name) => ai.calls.filter((call) => call[0] === name).at(-1)?.[1];
      ai.bridge = window.__rendererModalBridge;
      ai.dialogs = window.__createTestRendererDialogs({ modalBridge: ai.bridge, state: {}, elements: {}, desktopApi: {}, appConstants: {} });
      ai.aiSettings = window.__aiSettingsDialogs.createAiSettingsDialogs({ api: ai.api, modalBridge: ai.bridge, ui: { escapeHtml } });
      ai.settings = window.__appSettingsDialogs.createAppSettingsDialogs({
        api: {}, modalBridge: ai.bridge, modules: FIXTURE_MODULES,
        ui: { escapeHtml, createConfirmDialog: ai.dialogs.createConfirmDialog,
          getDarkModeController: () => null, mountAppearanceSettings: () => null,
          mountAiSettings: (pane, options) => ai.aiSettings.mountAiSettings(pane, options),
          applyAppUpdateActionResult() {}, applyAppUpdateStatus() {}, getAppUpdateStatus: () => ({}),
          refreshOpenAppUpdateDialog() {}, restartAndInstallAppUpdate() {} } });
      ai.open = () => { ai.handle = ai.bridge.openModal(() => (ai.overlay = ai.settings.createAppUpdateSettingsDialog())).handle; };
      ai.pane = () => ai.overlay.querySelector('[data-pane="ai"]');
      ai.q = (selector) => ai.pane().querySelector(selector);
      ai.toggle = () => ai.q('[data-role="automation-enabled"]');
      ai.setToggle = (checked) => { const element = ai.toggle(); element.checked = checked; element.dispatchEvent(new Event('change', { bubbles: true })); };
      ai.rows = () => [...ai.pane().querySelectorAll('.app-update-settings-row')].filter((row) => !row.hidden)
        .map((row) => row.querySelector('.app-update-settings-label').textContent);
      ai.feedback = () => { const element = ai.q('[data-role="ai-settings-feedback"]'); return element.hidden ? '' : element.textContent; };
      ai.top = () => document.getElementById('modalRoot').lastElementChild;
      ai.dialog = () => ai.top().querySelector('.automation-bindings-card');
      ai.bindingRows = () => [...ai.dialog().querySelectorAll('tbody tr')].map((row) => [
        row.querySelector('.automation-binding-code-input').value,
        row.querySelector('.automation-binding-owner-select').value
      ]);
      ai.dialogFeedback = () => { const element = ai.dialog().querySelector('[data-role="automation-bindings-feedback"]'); return element.hidden ? '' : element.textContent; };
      ai.fillRow = (index, code, ownerKey) => { const row = ai.dialog().querySelectorAll('tbody tr')[index];
        row.querySelector('.automation-binding-code-input').value = code;
        row.querySelector('.automation-binding-owner-select').value = ownerKey; };
      ai.click = (action) => ai.dialog().querySelector('[data-action="' + action + '"]').click();
      void 0;`);
    if (open) {
      await js('ai.open(); ai.overlay.querySelector(\'[data-tab="ai"]\').click(); void 0;');
      if (!hold.includes('getSettings')) await waitFor('ai.toggle().disabled === false', '启用状态加载');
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

  async function openBindings() {
    await js(`ai.q('[data-action="manage-automation-bindings"]').click(); void 0;`);
    await waitFor('!!ai.dialog() && ai.dialog().querySelector(\'[data-action="save"]\').disabled === false', '银行对照加载');
  }

  await test('AI设置位于外观设置之前；页面左上角是小标题「自动化」，默认未勾选，只显示「启用」一行；进入页面才读取', async () => {
    await setup({ open: false });
    await js('ai.open(); void 0;');
    assert.deepEqual(await js(`[...ai.overlay.querySelectorAll('.app-settings-nav-item')].map((item) => item.dataset.tab)`),
      ['update', 'archive', 'data', 'ai', 'appearance']);
    assert.equal(await js(`ai.overlay.querySelector('[data-tab="ai"] span:not(.app-settings-nav-icon)').textContent`), 'AI设置');
    assert.equal(await js('ai.count("getSettings")'), 0);
    await js(`ai.overlay.querySelector('[data-tab="ai"]').click(); void 0;`);
    await waitFor('ai.toggle().disabled === false');
    assert.equal(await js('ai.pane().hidden'), false);
    assert.equal(await js(`ai.q('#aiSettingsHeading').textContent`), '自动化');
    assert.equal(await js(`ai.pane().querySelectorAll('.app-settings-pane-heading').length`), 1, '不另设「AI设置」大标题');
    assert.equal(await js('ai.toggle().checked'), false);
    assert.deepEqual(await js('ai.rows()'), ['启用']);
    assert.equal(await js(`ai.overlay.querySelector('[data-footer="update"]').hidden`), true);
    assert.equal(await js('ai.count("getSettings")'), 1);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('勾选「启用」后出现「活动日志」【打开日志】与「银行对照」【维护】两行，取消后隐藏；状态以保存结果为准', async () => {
    await setup();
    await js('ai.setToggle(true); void 0;');
    await waitFor('ai.rows().length === 3');
    assert.deepEqual(await js('ai.rows()'), ['启用', '活动日志', '银行对照']);
    assert.deepEqual(await js('ai.last("setEnabled")'), true);
    assert.equal(await js(`ai.q('[data-action="open-automation-log"]').textContent`), '打开日志');
    assert.equal(await js(`ai.q('[data-action="manage-automation-bindings"]').textContent`), '维护');
    // 【打开日志】在「活动日志」文字的右侧
    assert.equal(await js(`(() => { const row = ai.q('[data-role="automation-log-row"]');
      return row.querySelector('.app-update-settings-label').getBoundingClientRect().left
        <= row.querySelector('button').getBoundingClientRect().left; })()`), true);
    await js('ai.setToggle(false); void 0;');
    await waitFor('ai.rows().length === 1');
    assert.deepEqual(await js('ai.last("setEnabled")'), false);
    assert.equal(await js('ai.toggle().checked'), false);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('上次已勾选：进入页面即为勾选并显示两行；每次进入页面重新读取（后台自行停用后界面跟上）', async () => {
    await setup({ enabled: true });
    assert.equal(await js('ai.toggle().checked'), true);
    assert.deepEqual(await js('ai.rows()'), ['启用', '活动日志', '银行对照']);
    await js(`ai.enabled = false; ai.overlay.querySelector('[data-tab="update"]').click(); ai.overlay.querySelector('[data-tab="ai"]').click(); void 0;`);
    await waitFor('ai.toggle().checked === false && ai.rows().length === 1');
    assert.equal(await js('ai.count("getSettings")'), 2);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('保存未返回前勾选框不可用、设置不能关闭；保存失败时恢复原状态并在本页提示', async () => {
    await setup({ hold: ['setEnabled'] });
    await js('ai.setToggle(true); void 0;');
    await settle();
    assert.equal(await js('ai.toggle().disabled'), true);
    assert.deepEqual(await js('ai.rows()'), ['启用'], '保存返回前不显示两行');
    assert.equal(await js('ai.bridge.closeModal(ai.overlay).status'), 'blocked');
    await js(`ai.results.setEnabled.push({ status: 'error', message: '保存自动化设置失败，系统异常已写入日志文件' }); ai.hold.setEnabled.resolve(); void 0;`);
    await waitFor('ai.toggle().disabled === false');
    assert.equal(await js('ai.toggle().checked'), false);
    assert.deepEqual(await js('ai.rows()'), ['启用']);
    assert.equal(await js('ai.feedback()'), '保存自动化设置失败，系统异常已写入日志文件');
    assert.equal(await js(`ai.q('[data-role="ai-settings-feedback"]').getAttribute('role')`), 'alert');
    // 调用本身抛错同样恢复
    await js(`ai.hold.setEnabled = null; ai.results.setEnabled.push({ throws: 'IPC 不可用' }); ai.setToggle(true); void 0;`);
    await waitFor(`ai.feedback() === 'IPC 不可用'`);
    assert.equal(await js('ai.toggle().checked'), false);
    // 再次保存成功后提示清除
    await js('ai.setToggle(true); void 0;');
    await waitFor('ai.rows().length === 3');
    assert.equal(await js('ai.feedback()'), '');
    assert.equal(await js('ai.bridge.closeModal(ai.overlay).status'), 'closed');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('读取启用状态失败：勾选框保持不可用并提示', async () => {
    await setup({ open: false });
    await js(`ai.results.getSettings.push({ status: 'error', message: '读取自动化设置失败' }); ai.open();
      ai.overlay.querySelector('[data-tab="ai"]').click(); void 0;`);
    await waitFor(`ai.feedback() === '读取自动化设置失败'`);
    assert.equal(await js('ai.toggle().disabled'), true);
    assert.deepEqual(await js('ai.rows()'), ['启用']);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('【打开日志】调用主进程打开日志文件；打不开时在本页提示，连点不重复调用', async () => {
    await setup({ enabled: true, hold: ['openLog'] });
    await js(`ai.q('[data-action="open-automation-log"]').click(); ai.q('[data-action="open-automation-log"]').click(); void 0;`);
    await settle();
    assert.equal(await js('ai.count("openLog")'), 1);
    assert.equal(await js(`ai.q('[data-action="open-automation-log"]').disabled`), true);
    await js('ai.hold.openLog.resolve(); void 0;');
    await waitFor(`ai.q('[data-action="open-automation-log"]').disabled === false`);
    assert.equal(await js('ai.feedback()'), '');
    await js(`ai.hold.openLog = null; ai.results.openLog.push({ status: 'error', message: '无法打开日志文件：没有关联的程序' });
      ai.q('[data-action="open-automation-log"]').click(); void 0;`);
    await waitFor(`ai.feedback() === '无法打开日志文件：没有关联的程序'`);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('银行对照：列出已保存的行；渠道下拉分「渠道」「普通模板」两组，属于渠道的子模板不单列', async () => {
    await setup({ enabled: true, bindings: [
      { institutionCode: 'CITI', ownerKind: 'channel', ownerId: 1, ownerName: '花旗-香港' },
      { institutionCode: 'HSBC', ownerKind: 'template', ownerId: 20, ownerName: '汇丰-伦敦' }
    ] });
    await openBindings();
    assert.equal(await js(`ai.dialog().querySelector('.dialog-title').textContent`), '银行对照');
    assert.deepEqual(await js('ai.bindingRows()'), [['CITI', 'channel:1'], ['HSBC', 'template:20']]);
    assert.deepEqual(await js(`[...ai.dialog().querySelector('.automation-binding-owner-select').children].map((node) => (
      node.tagName === 'OPTGROUP' ? [node.label, [...node.children].map((option) => [option.value, option.textContent])] : [node.value]))`), [
      [''],
      ['渠道', [['channel:1', '花旗-香港'], ['channel:2', '中行-上海']]],
      ['普通模板', [['template:20', '汇丰-伦敦']]]
    ]);
    assert.deepEqual(await js(`[...ai.dialog().querySelectorAll('.dialog-actions button')].map((button) => button.textContent)`),
      ['新增一行', '返回', '保存']);
    // 没有已保存的行时给一行空白
    await js('ai.click("back"); void 0;');
    await waitFor('!ai.dialog()');
    await js('ai.bindings = []; ai.staleCount = 2; void 0;');
    await openBindings();
    assert.deepEqual(await js('ai.bindingRows()'), [['', '']]);
    assert.equal(await js('ai.dialogFeedback()'), '有 2 行对应的渠道已被删除，未列出；保存后这些行会被清除');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('银行对照：新增、删除行与校验；保存整表提交，成功后关闭并在本页提示', async () => {
    await setup({ enabled: true, bindings: [{ institutionCode: 'CITI', ownerKind: 'channel', ownerId: 1, ownerName: '花旗-香港' }] });
    await openBindings();
    await js('ai.click("add-row"); ai.click("add-row"); void 0;');
    assert.equal(await js('ai.bindingRows().length'), 3);
    await js(`ai.dialog().querySelectorAll('tbody tr')[2].querySelector('[data-action="delete-row"]').click(); void 0;`);
    assert.equal(await js('ai.bindingRows().length'), 2);
    // 只填了银行代码
    await js(`ai.fillRow(1, ' boc ', ''); ai.click("save"); void 0;`);
    await settle();
    assert.equal(await js('ai.dialogFeedback()'), '第 2 行：请选择渠道');
    assert.equal(await js('ai.count("saveBindings")'), 0);
    // 只选了渠道
    await js(`ai.fillRow(1, '', 'channel:2'); ai.click("save"); void 0;`);
    await settle();
    assert.equal(await js('ai.dialogFeedback()'), '第 2 行：请填写银行代码');
    // 主进程校验不通过（如重复）：原样提示，弹窗不关闭
    await js(`ai.results.saveBindings.push({ status: 'error', message: '第 2 行：与第 1 行重复（同一银行代码对应了同一个渠道）', rowNumber: 2 });
      ai.fillRow(1, 'citi', 'channel:1'); ai.click("save"); void 0;`);
    await waitFor(`ai.dialogFeedback() === '第 2 行：与第 1 行重复（同一银行代码对应了同一个渠道）'`);
    assert.equal(await js('!!ai.dialog()'), true);
    // 整行空白的行不提交
    await js(`ai.click("add-row"); ai.fillRow(1, ' BOC ', 'template:20'); ai.click("save"); void 0;`);
    await waitFor('!ai.dialog()');
    assert.deepEqual(await js('ai.last("saveBindings")'), { bindings: [
      { institutionCode: 'CITI', ownerKind: 'channel', ownerId: 1 },
      { institutionCode: 'BOC', ownerKind: 'template', ownerId: 20 }
    ] });
    await waitFor(`ai.feedback() === '银行对照已保存'`);
    assert.equal(await js('ai.handle.isTop()'), true, '回到设置弹窗');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('银行对照：保存提交中不可关闭；【返回】与关闭放弃未保存的修改', async () => {
    await setup({ enabled: true, bindings: [{ institutionCode: 'CITI', ownerKind: 'channel', ownerId: 1, ownerName: '花旗-香港' }],
      hold: ['saveBindings'] });
    await openBindings();
    await js(`ai.fillRow(0, 'CITI2', 'channel:2'); ai.click("save"); void 0;`);
    await settle();
    assert.equal(await js(`ai.dialog().querySelector('[data-action="save"]').textContent`), '保存中…');
    assert.equal(await js(`[...ai.dialog().querySelectorAll('button, input, select')].every((element) => element.disabled)`), true);
    assert.equal(await js('ai.bridge.closeModal(ai.top()).status'), 'blocked');
    await js('ai.hold.saveBindings.resolve(); void 0;');
    await waitFor('!ai.dialog()');
    // 【返回】不保存
    await js('ai.hold.saveBindings = null; void 0;');
    await openBindings();
    const saved = await js('ai.count("saveBindings")');
    await js(`ai.fillRow(0, 'CHANGED', 'channel:1'); ai.click("back"); void 0;`);
    await waitFor('!ai.dialog()');
    assert.equal(await js('ai.count("saveBindings")'), saved);
    assert.equal(await js('ai.bindings[0].institutionCode'), 'CITI2');
    await openBindings();
    assert.deepEqual(await js('ai.bindingRows()'), [['CITI2', 'channel:2']]);
    await js('ai.click("close"); void 0;');
    await waitFor('!ai.dialog()');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('银行对照读取失败：提示原因，不能新增与保存，可以返回', async () => {
    await setup({ enabled: true });
    await js(`ai.api.automation.listBindings = async () => ({ status: 'error', message: '读取银行对照失败，系统异常已写入日志文件' });
      ai.q('[data-action="manage-automation-bindings"]').click(); void 0;`);
    await waitFor(`!!ai.dialog() && ai.dialogFeedback() === '读取银行对照失败，系统异常已写入日志文件'`);
    assert.equal(await js(`ai.dialog().querySelector('[data-action="save"]').disabled`), true);
    assert.equal(await js(`ai.dialog().querySelector('[data-action="add-row"]').disabled`), true);
    await js('ai.click("back"); void 0;');
    await waitFor('!ai.dialog()');
    assert.deepEqual(await js('__testErrors'), []);
  });

  for (const [name, options, enabled] of [
    ['ai-settings-disabled-light', { width: 1080, height: 760, theme: 'light' }, false],
    ['ai-settings-enabled-light', { width: 1080, height: 760, theme: 'light' }, true],
    ['ai-settings-enabled-dark', { width: 1080, height: 760, theme: 'dark' }, true],
    ['ai-settings-enabled-zoom-150', { width: 1080, height: 760, theme: 'light', zoom: 1.5 }, true]
  ]) {
    await test(`生产样式 ${options.width}×${options.height}${options.zoom ? ` @${options.zoom * 100}%` : ''} ${options.theme}：AI设置${enabled ? '已勾选' : '未勾选'}`, async () => {
      await reset();
      await setup({ enabled, layoutOptions: options });
      const geometry = await js(`(() => {
        const card = ai.overlay.querySelector('.app-update-settings-card').getBoundingClientRect();
        const inside = (element) => { const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.left >= card.left - 1 && rect.right <= card.right + 1 && rect.top >= card.top - 1 && rect.bottom <= card.bottom + 1; };
        const heading = ai.q('#aiSettingsHeading').getBoundingClientRect();
        const rows = [...ai.pane().querySelectorAll('.app-update-settings-row')].filter((row) => !row.hidden);
        const pane = ai.pane().getBoundingClientRect();
        return {
          headingTopLeft: heading.left - pane.left < 80 && heading.top - pane.top < 80,
          headingAboveRows: rows.every((row) => row.getBoundingClientRect().top >= heading.bottom),
          rowLabels: rows.map((row) => row.querySelector('.app-update-settings-label').textContent),
          controlsInside: rows.every((row) => inside(row.querySelector('input, button'))),
          controlsRightOfLabels: rows.every((row) => row.querySelector('.app-update-settings-label').getBoundingClientRect().right
            <= row.querySelector('input, button').getBoundingClientRect().left),
          paneOverflow: ai.pane().scrollWidth > ai.pane().clientWidth + 1,
          cardFits: card.right <= innerWidth + 1 && card.bottom <= innerHeight + 1
        };
      })()`);
      assert.deepEqual(geometry, {
        headingTopLeft: true,
        headingAboveRows: true,
        rowLabels: enabled ? ['启用', '活动日志', '银行对照'] : ['启用'],
        controlsInside: true,
        controlsRightOfLabels: true,
        paneOverflow: false,
        cardFits: true
      });
      await layout.settle();
      await js('new Promise((resolve) => setTimeout(resolve, 250))');
      await layout.evidence(name, { geometry });
    });
  }

  await test('生产样式 1080×760 light：银行对照子弹窗在窗口内，表格与按钮可见', async () => {
    await reset();
    await setup({ enabled: true, layoutOptions: { width: 1080, height: 760, theme: 'light' }, bindings: [
      { institutionCode: 'CITI', ownerKind: 'channel', ownerId: 1, ownerName: '花旗-香港' },
      { institutionCode: 'CITI', ownerKind: 'channel', ownerId: 2, ownerName: '中行-上海' },
      { institutionCode: 'HSBC', ownerKind: 'template', ownerId: 20, ownerName: '汇丰-伦敦' }
    ] });
    await openBindings();
    const geometry = await js(`(() => {
      const card = ai.dialog().getBoundingClientRect();
      const inside = (element) => { const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.left >= card.left - 1 && rect.right <= card.right + 1 && rect.top >= card.top - 1 && rect.bottom <= card.bottom + 1; };
      return {
        cardFits: card.left >= 0 && card.top >= 0 && card.right <= innerWidth + 1 && card.bottom <= innerHeight + 1,
        rows: ai.bindingRows().length,
        controlsInside: [...ai.dialog().querySelectorAll('tbody input, tbody select, tbody button, .dialog-actions button')].every(inside),
        saveRightOfBack: ai.dialog().querySelector('[data-action="back"]').getBoundingClientRect().right
          <= ai.dialog().querySelector('[data-action="save"]').getBoundingClientRect().left
      };
    })()`);
    assert.deepEqual(geometry, { cardFits: true, rows: 3, controlsInside: true, saveRightOfBack: true });
    await layout.settle();
    await js('new Promise((resolve) => setTimeout(resolve, 250))');
    await layout.evidence('ai-settings-bindings-light', { geometry });
  });
};
