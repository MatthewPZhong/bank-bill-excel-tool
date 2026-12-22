'use strict';

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

// v3.2.25 设置 → AI设置（spec：changes/v3.2.25/feat/billflow-automation/spec.md §4.1、§4.2）。
//   真实设置弹窗、AI设置工厂与宿主；自动化 API 为受控替身（状态在内存中），不读写用户文件、不启动监听。
// v3.2.26「AI助手」一节（spec：changes/v3.2.26/feat/ai-assistant-floating-window/spec.md §4.3）：
//   setup({ assistant: {...} }) 时才装配 AI助手 接口替身；不装配时页面与 v3.2.25 完全一致。
// v3.2.27 胶囊宽度默认 280，新增「对话框高度」「浮窗颜色」（spec：changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md）。
// v3.2.29 缩回时间默认 5 秒。
const ASSISTANT_DEFAULTS = Object.freeze({
  enabled: false, idleSeconds: 5, dotDiameter: 48, capsuleWidth: 280, replyHeight: 320, color: '#ffffff', defaultColor: '#ffffff', provider: 'workbuddy',
  workbuddyModel: '', workbuddySessionId: '', workbuddyCliPath: '', gatewayBaseUrl: '', gatewayModel: '',
  hasGatewayApiKey: false, backgroundActive: true, encryptionAvailable: true
});
const ASSISTANT_LIMITS = Object.freeze({
  idleSeconds: { min: 5, max: 600, defaultValue: 5 },
  dotDiameter: { min: 32, max: 96, defaultValue: 48 },
  capsuleWidth: { min: 280, max: 720, defaultValue: 280 },
  replyHeight: { min: 160, max: 960, defaultValue: 320 }
});
module.exports = async ({ js, load, reset, assert, test, layout }) => {
  const tipsCheck = require('../tips-check')({ js, assert, layout });
  const root = path.resolve(__dirname, '../../..');
  const renderer = fs.readFileSync(path.join(root, 'src/renderer.js'), 'utf8');
  const program = acorn.parse(renderer, { ecmaVersion: 'latest' }).body;
  const escapeHtmlNode = program.find((node) => node.type === 'FunctionDeclaration' && node.id.name === 'escapeHtml');
  const modulesNode = program.find((node) => node.type === 'VariableDeclaration' && node.declarations[0].id.name === 'MODULES');
  assert.ok(escapeHtmlNode && modulesNode, '生产 escapeHtml 与 MODULES 应存在');
  const escapeHtmlSource = renderer.slice(escapeHtmlNode.start, escapeHtmlNode.end);
  const modulesSource = renderer.slice(modulesNode.declarations[0].init.start, modulesNode.declarations[0].init.end);

  async function setup({ enabled = false, bindings = [], hold = [], layoutOptions = null, open = true, assistant = null, models = [] } = {}) {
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
      ai.channels = [{ id: 1, name: '花旗-AU' }, { id: 2, name: 'SCB-GB' }];
      ai.templates = [
        { id: 10, name: '花旗-AU-子模板-1', channelId: 1, channelName: '花旗-AU' },
        { id: 20, name: '汇丰-伦敦', channelId: 0 }
      ];
      ai.api = {
        automation: {
          async getSettings() { ai.calls.push(['getSettings']); if (ai.hold.getSettings) await ai.hold.getSettings.promise;
            return ai.results.getSettings.shift() || { status: 'success', enabled: ai.enabled, splitByChannel: ai.split === true }; },
          async setSplitByChannel(value) { ai.calls.push(['setSplitByChannel', value]);
            const forced = (ai.results.setSplitByChannel || []).shift(); if (forced) return forced; ai.split = value; return { status: 'success', splitByChannel: value }; },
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
      // AI助手 接口替身；提醒的停留计时（3000ms）不走真实时间，由用例调 ai.elapseLinger() 到期。
      //   不能只把它缩短：用例要隔一到两次 executeJavaScript 往返才读提醒，机器卡顿超过缩短后的时长就读到空。
      ai.as = ${JSON.stringify(assistant ? { ...ASSISTANT_DEFAULTS, ...assistant } : null)};
      if (ai.as) {
        const realSetTimeout = window.setTimeout.bind(window);
        const realClearTimeout = window.clearTimeout.bind(window);
        ai.lingers = new Map();
        let lingerSeq = 0;
        window.setTimeout = (callback, delay, ...rest) => {
          if (delay !== 3000) return realSetTimeout(callback, delay, ...rest);
          const id = 'linger-' + (lingerSeq += 1);
          ai.lingers.set(id, callback);
          return id;
        };
        window.clearTimeout = (id) => { if (!ai.lingers.delete(id)) realClearTimeout(id); };
        // 让正在计时的提醒全部到期，返回到期的个数
        ai.elapseLinger = () => { const due = [...ai.lingers.values()]; ai.lingers.clear(); due.forEach((callback) => callback()); return due.length; };
        ai.asModels = ${JSON.stringify(models)};
        ai.asResults = { getSettings: [], setEnabled: [], saveSettings: [], setGatewayKey: [], newSession: [] };
        ai.keyBaseUrls = [];
        ai.asPublic = () => ({ status: 'success', ...ai.clone(ai.as), limits: ${JSON.stringify(ASSISTANT_LIMITS)} });
        ai.asCall = async (name, argument, apply) => {
          ai.calls.push(['as.' + name, argument]);
          if (ai.hold['as.' + name]) await ai.hold['as.' + name].promise;
          const forced = ai.asResults[name].shift();
          if (forced) { if (forced.throws) throw new Error(forced.throws); return { ...ai.asPublic(), ...forced }; }
          apply();
          return ai.asPublic();
        };
        ai.api.aiAssistant = {
          getSettings: () => ai.asCall('getSettings', undefined, () => {}),
          setEnabled: (value) => ai.asCall('setEnabled', value, () => { ai.as.enabled = value === true; }),
          // 与主进程相同：颜色空值即恢复默认，统一存小写
          saveSettings: (payload) => ai.asCall('saveSettings', ai.clone(payload), () => {
            Object.assign(ai.as, payload.patch);
            if ('color' in payload.patch) ai.as.color = payload.patch.color ? String(payload.patch.color).toLowerCase() : ai.as.defaultColor;
          }),
          // 调用记录里不留 Key 原文
          setGatewayKey: (payload) => { ai.keyBaseUrls.push(payload.baseUrl);
            return ai.asCall('setGatewayKey', payload.apiKey ? '<有值>' : '', () => { ai.as.hasGatewayApiKey = Boolean(payload.apiKey); }); },
          newSession: () => ai.asCall('newSession', undefined, () => { ai.as.workbuddySessionId = ''; }),
          async listModels() { ai.calls.push(['as.listModels']); return { status: 'success', models: ai.clone(ai.asModels) }; }
        };
      }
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
      ai.asSection = () => ai.q('[data-role="ai-assistant-section"]');
      ai.asToggle = () => ai.q('[data-role="ai-assistant-enabled"]');
      ai.asField = (field) => ai.q('[data-field="' + field + '"]');
      ai.asRows = () => [...ai.asSection().querySelectorAll('.app-update-settings-row')].filter((row) => !row.hidden)
        .map((row) => row.querySelector('.app-update-settings-label').textContent);
      // 模拟用户改完后点框外：改值并触发 change
      ai.asCommit = (field, value) => { const input = ai.asField(field); input.focus(); input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); input.blur(); };
      ai.asBubble = (field) => { const bubble = ai.q('[data-bubble-for="' + field + '"]'); return bubble.hidden ? '' : bubble.textContent; };
      ai.asFeedback = () => { const element = ai.q('[data-role="ai-assistant-feedback"]'); return element.hidden ? '' : element.textContent; };
      ai.asPatches = () => ai.calls.filter((call) => call[0] === 'as.saveSettings').map((call) => call[1].patch);
      void 0;`);
    if (open) {
      await js('ai.open(); ai.overlay.querySelector(\'[data-tab="ai"]\').click(); void 0;');
      if (!hold.includes('getSettings')) await waitFor('ai.toggle().disabled === false', '启用状态加载');
      if (assistant && !hold.includes('as.getSettings')) await waitFor('ai.asField("idleSeconds").disabled === false', 'AI助手 设置加载');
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

  const SPLIT_LABEL = '单批次多渠道分开导出明细/余额账单';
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

  await test('勾选「启用」后出现「活动日志」【打开日志】、「银行对照」【维护】与分渠道导出三行，取消后隐藏；状态以保存结果为准', async () => {
    await setup();
    await js('ai.setToggle(true); void 0;');
    await waitFor('ai.rows().length === 4');
    assert.deepEqual(await js('ai.rows()'), ['启用', '活动日志', '银行对照', SPLIT_LABEL]);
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

  await test('上次已勾选：进入页面即为勾选并显示其余各行；每次进入页面重新读取（后台自行停用后界面跟上）', async () => {
    await setup({ enabled: true });
    assert.equal(await js('ai.toggle().checked'), true);
    assert.deepEqual(await js('ai.rows()'), ['启用', '活动日志', '银行对照', SPLIT_LABEL]);
    await js(`ai.enabled = false; ai.overlay.querySelector('[data-tab="update"]').click(); ai.overlay.querySelector('[data-tab="ai"]').click(); void 0;`);
    await waitFor('ai.toggle().checked === false && ai.rows().length === 1');
    assert.equal(await js('ai.count("getSettings")'), 2);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('单批次多渠道分开导出明细/余额账单：默认不勾选，启用后才显示；保存结果为准，失败时恢复并提示', async () => {
    await setup({ enabled: true });
    const split = `ai.q('[data-role="automation-split"]')`;
    assert.deepEqual(await js(`[${split}.checked, ${split}.disabled]`), [false, false]);
    await js(`${split}.click(); void 0;`);
    await waitFor(`ai.count('setSplitByChannel') === 1 && ${split}.disabled === false`);
    assert.deepEqual(await js(`[${split}.checked, ai.last('setSplitByChannel'), ai.toggle().checked]`), [true, true, true]);
    await js(`ai.results.setSplitByChannel = [{ status: 'error', message: '保存自动化设置失败' }]; ${split}.click(); void 0;`);
    await waitFor(`ai.feedback() === '保存自动化设置失败'`);
    assert.equal(await js(`${split}.checked`), true, '保存失败恢复为勾选');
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
    await waitFor('ai.rows().length === 4');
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
      { institutionCode: 'CITI', ownerKind: 'channel', ownerId: 1, ownerName: '花旗-AU' },
      { institutionCode: 'HSBC', ownerKind: 'template', ownerId: 20, ownerName: '汇丰-伦敦' }
    ] });
    await openBindings();
    assert.equal(await js(`ai.dialog().querySelector('.dialog-title').firstChild.textContent`), '银行对照');
    assert.deepEqual(await js('ai.bindingRows()'), [['CITI', 'channel:1'], ['HSBC', 'template:20']]);
    assert.deepEqual(await js(`[...ai.dialog().querySelector('.automation-binding-owner-select').children].map((node) => (
      node.tagName === 'OPTGROUP' ? [node.label, [...node.children].map((option) => [option.value, option.textContent])] : [node.value]))`), [
      [''],
      ['渠道', [['channel:1', '花旗-AU'], ['channel:2', 'SCB-GB']]],
      ['普通模板', [['template:20', '汇丰-伦敦']]]
    ]);
    assert.deepEqual(await js(`[...ai.dialog().querySelectorAll('.dialog-actions button')].map((button) => button.textContent)`),
      ['新增一行', '保存', '返回']);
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
    await setup({ enabled: true, bindings: [{ institutionCode: 'CITI', ownerKind: 'channel', ownerId: 1, ownerName: '花旗-AU' }] });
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
    await setup({ enabled: true, bindings: [{ institutionCode: 'CITI', ownerKind: 'channel', ownerId: 1, ownerName: '花旗-AU' }],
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
        rowLabels: enabled ? ['启用', '活动日志', '银行对照', SPLIT_LABEL] : ['启用'],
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

  await test('AI助手：位于「自动化」下方，默认未启用；进入页面才读取；默认接入 WorkBuddy 时显示其三行', async () => {
    await setup({ open: false, assistant: {} });
    await js('ai.open(); void 0;');
    assert.equal(await js('ai.count("as.getSettings")'), 0);
    await js(`ai.overlay.querySelector('[data-tab="ai"]').click(); void 0;`);
    await waitFor('ai.asField("idleSeconds").disabled === false');
    assert.deepEqual(await js(`[...ai.pane().querySelectorAll('.app-settings-pane-heading')].map((item) => item.textContent)`), ['自动化', 'AI助手']);
    assert.equal(await js('ai.asToggle().checked'), false);
    assert.equal(await js('ai.asToggle().disabled'), false);
    assert.deepEqual(await js('ai.asRows()'), ['启用', '缩回时间', '圆点直径', '胶囊宽度', '对话框高度', '浮窗颜色', '接入方式', '默认模型', '指定会话', '命令行路径']);
    assert.deepEqual(await js(`['idleSeconds', 'dotDiameter', 'capsuleWidth', 'replyHeight'].map((field) => ai.asField(field).value)`), ['5', '48', '280', '320']);
    // 颜色一行的单位位置留空，让色块与数字框右缘对齐
    assert.deepEqual(await js(`[...ai.asSection().querySelectorAll('.ai-assistant-unit')].map((item) => item.textContent)`), ['s', 'px', 'px', 'px', '']);
    assert.deepEqual(await js(`[ai.asField('color').type, ai.asField('color').value, ai.q('[data-action="ai-assistant-reset-color"]').hidden]`), ['color', '#ffffff', true],
      '默认色时不显示【恢复默认】');
    assert.equal(await js('ai.count("as.getSettings")'), 1);
    assert.deepEqual(await js('ai.rows().slice(0, 1)'), ['启用'], '自动化一节不受影响');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('AI助手：后台未开启时启用框不可用并说明原因；后台开启后可启用，被主进程拒绝时恢复并提示', async () => {
    await setup({ assistant: { backgroundActive: false } });
    assert.equal(await js('ai.asToggle().disabled'), true);
    assert.equal(await js(`ai.q('[data-role="ai-assistant-enabled-note"]').hidden`), false);
    assert.equal(await js(`ai.q('[data-role="ai-assistant-enabled-note"]').textContent`), '需先在 通用设置 勾选「开启应用后台」');
    // 在 通用设置 开启后台后回到本页：重新读取
    await js(`ai.as.backgroundActive = true; ai.overlay.querySelector('[data-tab="update"]').click(); ai.overlay.querySelector('[data-tab="ai"]').click(); void 0;`);
    await waitFor('ai.asToggle().disabled === false');
    assert.equal(await js(`ai.q('[data-role="ai-assistant-enabled-note"]').hidden`), true);
    await js(`ai.asResults.setEnabled.push({ status: 'error', field: 'enabled', message: '浮窗未能显示，未启用 AI助手' });
      ai.asToggle().checked = true; ai.asToggle().dispatchEvent(new Event('change', { bubbles: true })); void 0;`);
    await waitFor(`ai.asFeedback() === '浮窗未能显示，未启用 AI助手'`);
    assert.equal(await js('ai.asToggle().checked'), false);
    await js('ai.asToggle().checked = true; ai.asToggle().dispatchEvent(new Event("change", { bubbles: true })); void 0;');
    await waitFor('ai.asToggle().checked === true && ai.asToggle().disabled === false');
    assert.equal(await js('ai.asFeedback()'), '');
    assert.deepEqual(await js('ai.calls.filter((call) => call[0] === "as.setEnabled").map((call) => call[1])'), [true, true]);
    // 已启用而后台被关掉（主进程会同步关闭，这里只验证不会把用户锁在勾选状态）
    await js(`ai.as.backgroundActive = false; ai.overlay.querySelector('[data-tab="update"]').click(); ai.overlay.querySelector('[data-tab="ai"]').click(); void 0;`);
    await waitFor(`ai.q('[data-role="ai-assistant-enabled-note"]').hidden === false`);
    assert.equal(await js('ai.asToggle().disabled'), false, '已启用时仍可取消');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('AI助手：数字框点框外即保存；非数字或越界时清空并弹出红色提醒，已保存的值不变', async () => {
    await setup({ assistant: {} });
    await js('ai.asCommit("idleSeconds", "45"); void 0;');
    await waitFor('ai.asPatches().length === 1');
    assert.deepEqual(await js('ai.asPatches()'), [{ idleSeconds: 45 }]);
    await waitFor('ai.asField("idleSeconds").value === "45"');
    for (const [typed, label] of [['abc', '非数字'], ['4', '低于下限'], ['601', '高于上限'], ['12.5', '小数'], ['', '空白']]) {
      await js(`ai.asCommit("idleSeconds", ${JSON.stringify(typed)}); void 0;`);
      assert.equal(await js('ai.asField("idleSeconds").value'), '', `${label}：输入框清空`);
      assert.equal(await js('ai.asBubble("idleSeconds")'), '请输入 5–600 的整数', `${label}：弹出提醒`);
      assert.equal(await js('ai.asField("idleSeconds").placeholder'), '45', `${label}：占位文字是当前生效值`);
      await js('ai.asCommit("idleSeconds", "45"); void 0;');
      await waitFor('ai.asBubble("idleSeconds") === ""');
    }
    assert.equal(await js('ai.as.idleSeconds'), 45);
    assert.equal(await js('ai.asPatches().every((patch) => patch.idleSeconds === 45)'), true, '无效值从未提交');
    // 另外三个数字框各自的范围
    await js('ai.asCommit("dotDiameter", "200"); ai.asCommit("capsuleWidth", "100"); ai.asCommit("replyHeight", "961"); void 0;');
    assert.equal(await js('ai.asBubble("dotDiameter")'), '请输入 32–96 的整数');
    assert.equal(await js('ai.asBubble("capsuleWidth")'), '请输入 280–720 的整数');
    assert.equal(await js('ai.asBubble("replyHeight")'), '请输入 160–960 的整数');
    await js('ai.asCommit("dotDiameter", "64"); ai.asCommit("capsuleWidth", "500"); ai.asCommit("replyHeight", "480"); void 0;');
    await waitFor('ai.as.dotDiameter === 64 && ai.as.capsuleWidth === 500 && ai.as.replyHeight === 480');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('AI助手：红色提醒在鼠标停在输入框上时不消失，鼠标不在框上时自动消失；重新输入立即消失', async () => {
    await setup({ assistant: {} });
    // 鼠标不在框上：自动消失
    await js('ai.asCommit("idleSeconds", "abc"); void 0;');
    assert.equal(await js('ai.asBubble("idleSeconds")'), '请输入 5–600 的整数');
    assert.equal(await js('ai.elapseLinger()'), 1, '鼠标不在框上：提醒已开始计时');
    assert.equal(await js('ai.asBubble("idleSeconds")'), '', '提醒自动消失');
    assert.equal(await js('ai.asField("idleSeconds").value'), '', '提醒消失后仍为空白');
    // 鼠标停在框上：不消失；移开后消失
    await js(`ai.asField("idleSeconds").dispatchEvent(new MouseEvent('mouseenter')); ai.asCommit("idleSeconds", "xyz"); void 0;`);
    assert.equal(await js('ai.elapseLinger()'), 0, '鼠标停在框上：不计时');
    assert.equal(await js('ai.asBubble("idleSeconds")'), '请输入 5–600 的整数');
    await js(`ai.asField("idleSeconds").dispatchEvent(new MouseEvent('mouseleave')); void 0;`);
    assert.equal(await js('ai.asBubble("idleSeconds")'), '请输入 5–600 的整数', '移开后先保留一会儿');
    assert.equal(await js('ai.elapseLinger()'), 1, '移开后开始计时');
    assert.equal(await js('ai.asBubble("idleSeconds")'), '', '移开后消失');
    // 重新输入：立即消失
    await js('ai.asCommit("idleSeconds", "abc"); void 0;');
    await js(`ai.asField("idleSeconds").value = '3'; ai.asField("idleSeconds").dispatchEvent(new Event('input', { bubbles: true })); void 0;`);
    assert.equal(await js('ai.asBubble("idleSeconds")'), '');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('AI助手：切换接入方式后只显示该方式的行；文本框被主进程拒绝时提醒并恢复已保存的值', async () => {
    await setup({ assistant: { workbuddyModel: 'corp-gpt' }, models: [{ id: 'corp-gpt', name: '公司模型' }, { id: 'deepseek-v3', name: 'deepseek-v3' }] });
    assert.deepEqual(await js(`[...ai.q('#aiAssistantModelOptions').options].map((option) => [option.value, option.getAttribute('label')])`),
      [['corp-gpt', '公司模型'], ['deepseek-v3', null]], '名称与 ID 相同时不重复标注');
    assert.equal(await js(`ai.asField('workbuddyModel').getAttribute('list')`), 'aiAssistantModelOptions');
    await js(`ai.asResults.saveSettings.push({ status: 'error', field: 'workbuddyModel', message: '模型 ID 只能包含字母、数字和 . _ : / @ + -' });
      ai.asCommit('workbuddyModel', 'bad model'); void 0;`);
    await waitFor(`ai.asBubble('workbuddyModel') !== ''`);
    assert.equal(await js(`ai.asBubble('workbuddyModel')`), '模型 ID 只能包含字母、数字和 . _ : / @ + -');
    assert.equal(await js(`ai.asField('workbuddyModel').value`), 'corp-gpt');
    // 系统异常（不指向某个字段）显示在本节顶部
    await js(`ai.asResults.saveSettings.push({ status: 'error', message: '保存 AI助手 设置失败，系统异常已写入日志文件' }); ai.asCommit('workbuddyCliPath', '/opt/codebuddy'); void 0;`);
    await waitFor(`ai.asFeedback() === '保存 AI助手 设置失败，系统异常已写入日志文件'`);
    assert.equal(await js(`ai.asField('workbuddyCliPath').value`), '');
    await js(`{ const select = ai.q('[data-role="ai-assistant-provider"]'); select.value = 'gateway'; select.dispatchEvent(new Event('change', { bubbles: true })); } void 0;`);
    await waitFor('ai.as.provider === "gateway"');
    await waitFor('ai.asRows().includes("接口地址")');
    assert.deepEqual(await js('ai.asRows()'), ['启用', '缩回时间', '圆点直径', '胶囊宽度', '对话框高度', '浮窗颜色', '接入方式', '接口地址', '默认模型', 'API Key']);
    assert.equal(await js('ai.asFeedback()'), '', '保存成功后提示清除');
    await js(`ai.asCommit('gatewayBaseUrl', ' https://llm.example.test/v1 '); void 0;`);
    await waitFor('ai.as.gatewayBaseUrl === "https://llm.example.test/v1"');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('AI助手：指定会话可手填，【新建会话】清空后下次对话自动创建', async () => {
    await setup({ assistant: { workbuddySessionId: 'c0ffee00-1111-2222-3333-444455556666' } });
    assert.equal(await js(`ai.asField('workbuddySessionId').value`), 'c0ffee00-1111-2222-3333-444455556666');
    assert.equal(await js(`ai.asField('workbuddySessionId').placeholder`), '留空则首次对话时自动创建');
    await js(`ai.q('[data-action="ai-assistant-new-session"]').click(); void 0;`);
    await waitFor(`ai.asField('workbuddySessionId').value === ''`);
    assert.equal(await js('ai.count("as.newSession")'), 1);
    assert.equal(await js('ai.asFeedback()'), '已清空指定会话，下次对话时自动新建');
    await js(`ai.asCommit('workbuddySessionId', 'aaaa1111-bbbb-2222-cccc-333344445555'); void 0;`);
    await waitFor('ai.as.workbuddySessionId === "aaaa1111-bbbb-2222-cccc-333344445555"');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('AI助手：API Key 只写不读——保存后输入框清空，页面只显示是否已设置；系统加密不可用时不能填写', async () => {
    await setup({ assistant: { provider: 'gateway' } });
    assert.equal(await js(`ai.asField('gatewayApiKey').type`), 'password');
    assert.equal(await js(`ai.asField('gatewayApiKey').placeholder`), '未设置');
    assert.equal(await js(`ai.q('[data-action="ai-assistant-clear-key"]').hidden`), true);
    await js(`{ const input = ai.asField('gatewayApiKey'); input.focus(); input.value = 'sk-fixture-secret-0001';
      input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); } void 0;`);
    await waitFor('ai.as.hasGatewayApiKey === true && ai.asField("gatewayApiKey").disabled === false');
    assert.equal(await js(`ai.asField('gatewayApiKey').value`), '');
    assert.equal(await js(`ai.asField('gatewayApiKey').placeholder`), '已设置，填写新值可替换');
    assert.equal(await js(`ai.overlay.outerHTML.includes('sk-fixture-secret-0001')`), false, '页面上不留 Key 原文');
    assert.equal(await js(`ai.q('[data-action="ai-assistant-clear-key"]').hidden`), false);
    await js(`ai.q('[data-action="ai-assistant-clear-key"]').click(); void 0;`);
    await waitFor('ai.as.hasGatewayApiKey === false');
    await waitFor(`ai.asField('gatewayApiKey').placeholder === '未设置'`);
    // 主进程拒绝（如系统加密不可用）：提醒，输入框同样清空
    await js(`ai.asResults.setGatewayKey.push({ status: 'error', field: 'gatewayApiKey', message: '系统加密不可用，无法保存 API Key' });
      { const input = ai.asField('gatewayApiKey'); input.value = 'sk-fixture-secret-0002'; input.dispatchEvent(new Event('change', { bubbles: true })); } void 0;`);
    await waitFor(`ai.asBubble('gatewayApiKey') === '系统加密不可用，无法保存 API Key'`);
    assert.equal(await js(`ai.asField('gatewayApiKey').value`), '');
    await setup({ assistant: { provider: 'gateway', encryptionAvailable: false } });
    assert.equal(await js(`ai.asField('gatewayApiKey').disabled`), true);
    assert.equal(await js(`ai.asField('gatewayApiKey').placeholder`), '系统加密不可用，无法保存');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('AI助手：回到本窗口时重读——托盘里改的启用状态、对话后自动填回的会话 ID 跟上；正在编辑的框不被覆盖', async () => {
    await setup({ assistant: { backgroundActive: true } });
    assert.deepEqual(await js(`[ai.q('[data-role="ai-assistant-enabled"]').checked, ai.asField('workbuddySessionId').value]`), [false, '']);
    const reads = await js('ai.count("as.getSettings")');
    // 窗口之外发生的变化：托盘勾选了 AI助手，浮窗首次对话回填了会话 ID
    await js(`ai.as.enabled = true; ai.as.workbuddySessionId = 'sess-from-float-0001'; window.dispatchEvent(new Event('focus')); void 0;`);
    await waitFor(`ai.q('[data-role="ai-assistant-enabled"]').checked === true`);
    assert.equal(await js(`ai.asField('workbuddySessionId').value`), 'sess-from-float-0001');
    assert.equal(await js('ai.count("as.getSettings")'), reads + 1);
    // 正在编辑的框保持用户输入
    await js(`{ const input = ai.asField('workbuddyModel'); input.focus(); input.value = '正在输入'; }
      ai.as.workbuddyModel = 'changed-elsewhere'; ai.as.enabled = false; window.dispatchEvent(new Event('focus')); void 0;`);
    await waitFor(`ai.q('[data-role="ai-assistant-enabled"]').checked === false`);
    assert.equal(await js(`ai.asField('workbuddyModel').value`), '正在输入');
    // 关闭设置后不再响应
    const before = await js('ai.count("as.getSettings")');
    await js(`ai.handle.close(); window.dispatchEvent(new Event('focus')); void 0;`);
    await js('new Promise((resolve) => setTimeout(resolve, 60))');
    assert.equal(await js('ai.count("as.getSettings")'), before);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('AI助手：接口地址换到另一个服务后，在 API Key 一栏说明原 Key 已清除；文本框不限长度（超长由主进程拒绝，不静默截断）', async () => {
    await setup({ assistant: { provider: 'gateway', gatewayBaseUrl: 'https://a.example.test/v1', hasGatewayApiKey: true } });
    assert.equal(await js(`ai.asField('gatewayApiKey').placeholder`), '已设置，填写新值可替换');
    assert.deepEqual(await js(`['gatewayApiKey', 'gatewayBaseUrl', 'gatewayModel', 'workbuddyModel', 'workbuddySessionId', 'workbuddyCliPath'].map((field) => ai.asField(field).hasAttribute('maxlength'))`),
      [false, false, false, false, false, false]);
    assert.equal(await js(`ai.asField('idleSeconds').getAttribute('maxlength')`), '6');
    await js(`ai.asResults.saveSettings.push({ gatewayBaseUrl: 'https://b.example.test/v1', hasGatewayApiKey: false, gatewayKeyCleared: true });
      ai.asCommit('gatewayBaseUrl', 'https://b.example.test/v1'); void 0;`);
    await waitFor(`ai.asBubble('gatewayApiKey') !== ''`);
    assert.equal(await js(`ai.asBubble('gatewayApiKey')`), '接口地址已更换，原 API Key 已清除，请重新填写');
    assert.equal(await js(`ai.asField('gatewayApiKey').placeholder`), '未设置');
    assert.equal(await js('ai.asFeedback()'), '');
    // 600 个字符的 Key 原样交给主进程
    await js(`ai.as.hasGatewayApiKey = false; ai.api.aiAssistant.setGatewayKey = (payload) => { ai.keyLength = payload.apiKey.length; return ai.asCall('setGatewayKey', '<有值>', () => { ai.as.hasGatewayApiKey = true; }); };
      { const input = ai.asField('gatewayApiKey'); input.focus(); input.value = 'k'.repeat(600); input.dispatchEvent(new Event('change', { bubbles: true })); } void 0;`);
    await waitFor('ai.as.hasGatewayApiKey === true');
    assert.equal(await js('ai.keyLength'), 600);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('AI助手：API Key 排在接口地址之后保存，并带上页面显示的地址交主进程核对；地址没保存成时 Key 不保存', async () => {
    await setup({ assistant: { provider: 'gateway', gatewayBaseUrl: 'https://a.example.test/v1' } });
    const typeKey = `{ const input = ai.asField('gatewayApiKey'); input.value = 'sk-fixture-secret-0003'; input.dispatchEvent(new Event('change', { bubbles: true })); }`;
    // 先改地址（保存还在途中），紧接着粘贴 Key
    await js(`ai.hold['as.saveSettings'] = ai.defer(); ai.asCommit('gatewayBaseUrl', 'https://b.example.test/v1'); ${typeKey} void 0;`);
    await js('new Promise((resolve) => setTimeout(resolve, 60))');
    assert.equal(await js('ai.count("as.setGatewayKey")'), 0, '地址落定前 Key 不发出');
    assert.equal(await js(`ai.asField('gatewayApiKey').disabled`), true);
    assert.equal(await js('ai.bridge.closeModal(ai.overlay).status'), 'blocked', '等待期间设置不能关闭');
    await js('ai.hold["as.saveSettings"].resolve(); delete ai.hold["as.saveSettings"]; void 0;');
    await waitFor('ai.as.hasGatewayApiKey === true');
    assert.deepEqual(await js('[ai.calls.filter((call) => call[0].startsWith("as.s")).map((call) => call[0]), ai.keyBaseUrls]'),
      [['as.saveSettings', 'as.setGatewayKey'], ['https://b.example.test/v1']]);
    // 地址被拒：Key 不保存，输入框清空并说明
    await js(`ai.as.hasGatewayApiKey = false; ai.hold['as.saveSettings'] = ai.defer();
      ai.asResults.saveSettings.push({ status: 'error', field: 'gatewayBaseUrl', message: '接口地址需使用 https://（只有本机地址可以用 http://）' });
      ai.asCommit('gatewayBaseUrl', 'http://c.example.test/v1'); ${typeKey} void 0;`);
    await js('ai.hold["as.saveSettings"].resolve(); delete ai.hold["as.saveSettings"]; void 0;');
    await waitFor(`ai.asBubble('gatewayApiKey') !== ''`);
    assert.equal(await js(`ai.asBubble('gatewayApiKey')`), '接口地址未保存，API Key 也未保存；请先确认接口地址');
    assert.deepEqual(await js(`[ai.count("as.setGatewayKey"), ai.as.hasGatewayApiKey, ai.asField('gatewayApiKey').value, ai.asField('gatewayApiKey').disabled]`), [1, false, '', false]);
    // 主进程核对不通过（如别处刚改了地址）：按 Key 一栏的提醒显示
    await js(`ai.asResults.setGatewayKey.push({ status: 'error', field: 'gatewayApiKey', message: '接口地址尚未保存成功，API Key 未保存；请确认接口地址后重新填写' }); ${typeKey} void 0;`);
    await waitFor(`ai.asBubble('gatewayApiKey').startsWith('接口地址尚未保存成功')`);
    assert.equal(await js('ai.as.hasGatewayApiKey'), false);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('AI助手：API Key 属于开始填写时页面上的接口地址——填写途中地址保存失败、地址框被恢复成原值后，这个 Key 不保存到原地址名下', async () => {
    await setup({ assistant: { provider: 'gateway', gatewayBaseUrl: 'https://a.example.test/v1' } });
    // 改成 B（保存会被拒），随即开始填 B 的 Key（只有 input，还没失焦）
    await js(`ai.asResults.saveSettings.push({ status: 'error', field: 'gatewayBaseUrl', message: '保存失败，系统异常已写入日志文件' });
      ai.asCommit('gatewayBaseUrl', 'https://b.example.test/v1');
      { const input = ai.asField('gatewayApiKey'); input.focus(); input.value = 'sk-fixture-secret-0004'; input.dispatchEvent(new Event('input', { bubbles: true })); } void 0;`);
    // 地址保存失败，地址框恢复成 A
    await waitFor(`ai.asField('gatewayBaseUrl').value === 'https://a.example.test/v1'`, '地址框恢复原值');
    await settle();
    await js(`ai.asField('gatewayApiKey').dispatchEvent(new Event('change', { bubbles: true })); void 0;`);
    await waitFor(`ai.asBubble('gatewayApiKey') !== ''`);
    assert.equal(await js(`ai.asBubble('gatewayApiKey')`), '接口地址未保存，API Key 也未保存；请先确认接口地址');
    assert.deepEqual(await js(`[ai.count("as.setGatewayKey"), ai.as.hasGatewayApiKey, ai.asField('gatewayApiKey').value]`), [0, false, '']);
    // 填写途中地址又改成了别的并保存成功：交给主进程核对的仍是开始填写时的地址（主进程据此拒绝）
    await js(`{ const input = ai.asField('gatewayApiKey'); input.focus(); input.value = 'sk-fixture-secret-0005'; input.dispatchEvent(new Event('input', { bubbles: true })); }
      ai.asCommit('gatewayBaseUrl', 'https://c.example.test/v1'); void 0;`);
    await waitFor('ai.as.gatewayBaseUrl === "https://c.example.test/v1"');
    await js(`ai.asField('gatewayApiKey').dispatchEvent(new Event('change', { bubbles: true })); void 0;`);
    await waitFor('ai.count("as.setGatewayKey") === 1');
    assert.deepEqual(await js('ai.keyBaseUrls'), ['https://a.example.test/v1']);
    // 清空后重新填写：按新的地址重新绑定
    await waitFor('ai.asField("gatewayApiKey").disabled === false');
    await js(`{ const input = ai.asField('gatewayApiKey'); input.focus(); input.value = 'sk-fixture-secret-0006';
      input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); } void 0;`);
    await waitFor('ai.count("as.setGatewayKey") === 2');
    assert.deepEqual(await js('ai.keyBaseUrls'), ['https://a.example.test/v1', 'https://c.example.test/v1']);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('AI助手：接口地址的保存已发出、还没返回时，页面重绘不把地址框填回旧值——此时开始填的 Key 归新地址', async () => {
    await setup({ assistant: { provider: 'gateway', gatewayBaseUrl: 'https://a.example.test/v1' }, hold: ['as.saveSettings'] });
    await js(`ai.asCommit('gatewayBaseUrl', 'https://b.example.test/v1'); void 0;`);
    await settle();
    assert.equal(await js('ai.count("as.saveSettings")'), 1, '保存已发出、尚未返回');
    // 另一处操作触发整页重绘（切换启用勾选）
    await js(`ai.asToggle().checked = true; ai.asToggle().dispatchEvent(new Event('change', { bubbles: true })); void 0;`);
    await waitFor('ai.count("as.setEnabled") === 1');
    await settle();
    assert.equal(await js(`ai.asField('gatewayBaseUrl').value`), 'https://b.example.test/v1', '地址框仍是正在保存的新值');
    await js(`{ const input = ai.asField('gatewayApiKey'); input.focus(); input.value = 'sk-fixture-secret-0007';
      input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); } void 0;`);
    await js('ai.hold["as.saveSettings"].resolve(); delete ai.hold["as.saveSettings"]; void 0;');
    await waitFor('ai.count("as.setGatewayKey") === 1');
    assert.deepEqual(await js('ai.keyBaseUrls'), ['https://b.example.test/v1']);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('AI助手：【新建会话】排在已发出的指定会话保存之后——旧的保存不会晚于新建把原来的 ID 写回去', async () => {
    await setup({ assistant: {}, hold: ['as.saveSettings'] });
    await js(`ai.asCommit('workbuddySessionId', 'aaaa1111-bbbb-2222-cccc-333344445555'); void 0;`);
    await settle();
    assert.equal(await js('ai.count("as.saveSettings")'), 1, '会话 ID 的保存已发出、尚未返回');
    await js(`ai.q('[data-action="ai-assistant-new-session"]').click(); void 0;`);
    await js('new Promise((resolve) => setTimeout(resolve, 60))');
    assert.equal(await js('ai.count("as.newSession")'), 0, '保存落定前不新建');
    assert.equal(await js(`ai.asField('workbuddySessionId').disabled`), true, '新建进行中不能再改指定会话');
    assert.equal(await js('ai.bridge.closeModal(ai.overlay).status'), 'blocked');
    await js('ai.hold["as.saveSettings"].resolve(); delete ai.hold["as.saveSettings"]; void 0;');
    await waitFor('ai.count("as.newSession") === 1 && ai.asField("workbuddySessionId").disabled === false');
    assert.deepEqual(await js('ai.calls.filter((call) => call[0] === "as.saveSettings" || call[0] === "as.newSession").map((call) => call[0])'),
      ['as.saveSettings', 'as.newSession']);
    assert.deepEqual(await js(`[ai.as.workbuddySessionId, ai.asField('workbuddySessionId').value]`), ['', '']);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('AI助手：多项修改排队逐个保存，保存未完成时设置不能关闭；同一项只保存最后一次的值', async () => {
    await setup({ assistant: {}, hold: ['as.saveSettings'] });
    await js('ai.asCommit("idleSeconds", "30"); ai.asCommit("dotDiameter", "40"); ai.asCommit("dotDiameter", "56"); void 0;');
    await settle();
    assert.equal(await js('ai.count("as.saveSettings")'), 1, '第一项未返回前不提交第二项');
    assert.equal(await js('ai.bridge.closeModal(ai.overlay).status'), 'blocked');
    assert.equal(await js('ai.asField("dotDiameter").value'), '56', '等待保存的框不被回填');
    await js('ai.hold["as.saveSettings"].resolve(); void 0;');
    await waitFor('ai.as.dotDiameter === 56 && ai.as.idleSeconds === 30');
    assert.deepEqual(await js('ai.asPatches()'), [{ idleSeconds: 30 }, { dotDiameter: 56 }]);
    await waitFor('ai.bridge.closeModal(ai.overlay).status === "closed"');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('AI助手：浮窗颜色——调色盘拖动时即时保存（排队合并，只提交最新的颜色），关闭调色盘不重复提交；【恢复默认】保存空值，默认色时不显示', async () => {
    await setup({ assistant: {}, hold: ['as.saveSettings'] });
    const pick = (value, type = 'input') => js(`{ const input = ai.asField('color'); input.value = ${JSON.stringify(value)};
      input.dispatchEvent(new Event(${JSON.stringify(type)}, { bubbles: true })); } void 0;`);
    await pick('#112233');
    await pick('#445566');
    await pick('#778899');
    await settle();
    assert.equal(await js('ai.count("as.saveSettings")'), 1, '第一种颜色保存中，后面的排队合并');
    assert.equal(await js(`ai.q('[data-action="ai-assistant-reset-color"]').hidden`), false, '有待保存的新颜色时显示【恢复默认】');
    assert.equal(await js('ai.bridge.closeModal(ai.overlay).status'), 'blocked', '保存未完成时设置不能关闭');
    await js('ai.hold["as.saveSettings"].resolve(); void 0;');
    await waitFor('ai.as.color === "#778899"');
    await pick('#778899', 'change');
    await settle();
    assert.deepEqual(await js('ai.asPatches()'), [{ color: '#112233' }, { color: '#778899' }], '关闭调色盘时颜色没变，不再提交');
    assert.equal(await js('ai.asField("color").value'), '#778899');
    await js(`ai.q('[data-action="ai-assistant-reset-color"]').click(); void 0;`);
    await waitFor('ai.as.color === "#ffffff"');
    assert.deepEqual(await js('ai.asPatches().at(-1)'), { color: '' }, '恢复默认保存空值');
    await waitFor(`ai.q('[data-action="ai-assistant-reset-color"]').hidden === true`);
    assert.equal(await js('ai.asField("color").value'), '#ffffff');
    // 主进程拒绝（如颜色无效）：在色块旁提醒，已保存的颜色不变
    await js(`ai.asResults.saveSettings.push({ status: 'error', field: 'color', message: '颜色无效' }); void 0;`);
    await pick('#010203');
    await waitFor(`ai.asBubble('color') === '颜色无效'`);
    await waitFor('ai.asField("color").value === "#ffffff"');
    // 保存中把颜色拖走又拖回来：排队的就是正在保存的颜色，保存成功后不再重复写
    await js('ai.hold["as.saveSettings"] = ai.defer(); void 0;');
    const before = await js('ai.count("as.saveSettings")');
    await pick('#0a0b0c');
    await pick('#0d0e0f');
    await pick('#0a0b0c');
    await settle();
    await js('ai.hold["as.saveSettings"].resolve(); void 0;');
    await waitFor('ai.as.color === "#0a0b0c"');
    await settle();
    assert.deepEqual(await js(`ai.asPatches().slice(${before})`), [{ color: '#0a0b0c' }], '只写一次');
    assert.equal(await js('ai.bridge.closeModal(ai.overlay).status'), 'closed', '没有待保存的颜色，设置可以关闭');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('AI助手：读取失败时各项保持不可用并提示，自动化一节照常可用', async () => {
    await setup({ open: false, assistant: {} });
    await js(`ai.asResults.getSettings.push({ status: 'error', message: '读取 AI助手 设置失败，系统异常已写入日志文件' }); ai.open();
      ai.overlay.querySelector('[data-tab="ai"]').click(); void 0;`);
    await waitFor(`ai.asFeedback() === '读取 AI助手 设置失败，系统异常已写入日志文件'`);
    assert.equal(await js('ai.asToggle().disabled && ai.asField("idleSeconds").disabled'), true);
    await waitFor('ai.toggle().disabled === false');
    assert.deepEqual(await js('__testErrors'), []);
  });

  for (const [name, options, assistant] of [
    ['ai-assistant-settings-workbuddy-light', { width: 1080, height: 760, theme: 'light' }, { enabled: true, workbuddyModel: 'corp-gpt' }],
    ['ai-assistant-settings-gateway-dark', { width: 1080, height: 760, theme: 'dark' }, { provider: 'gateway', hasGatewayApiKey: true, gatewayBaseUrl: 'https://llm.example.test/v1', gatewayModel: 'corp-gpt' }],
    ['ai-assistant-settings-zoom-150', { width: 1080, height: 760, theme: 'light', zoom: 1.5 }, { backgroundActive: false }]
  ]) {
    await test(`生产样式 ${options.width}×${options.height}${options.zoom ? ` @${options.zoom * 100}%` : ''} ${options.theme}：AI助手 一节（${name}）`, async () => {
      await reset();
      await setup({ layoutOptions: options, assistant });
      await js('ai.asCommit("capsuleWidth", "abc"); ai.asField("capsuleWidth").dispatchEvent(new MouseEvent("mouseenter")); ai.asCommit("capsuleWidth", "abc"); void 0;');
      await js(`ai.asField('capsuleWidth').scrollIntoView({ block: 'center' }); void 0;`);
      const geometry = await js(`(() => {
        const pane = ai.pane().getBoundingClientRect();
        const rows = [...ai.asSection().querySelectorAll('.app-update-settings-row')].filter((row) => !row.hidden);
        const controls = rows.map((row) => row.querySelector('input, select'));
        const bubble = ai.q('[data-bubble-for="capsuleWidth"]').getBoundingClientRect();
        const input = ai.asField('capsuleWidth').getBoundingClientRect();
        const label = ai.asField('capsuleWidth').closest('.app-update-settings-row').querySelector('.app-update-settings-label').getBoundingClientRect();
        const style = getComputedStyle(ai.q('[data-bubble-for="capsuleWidth"]'));
        const [red, green, blue] = style.backgroundColor.match(/\\d+/g).map(Number);
        return {
          controlsInsidePane: controls.every((control) => { const rect = control.getBoundingClientRect(); return rect.width > 0 && rect.left >= pane.left && rect.right <= pane.right + 1; }),
          controlsRightOfLabels: rows.every((row) => row.querySelector('.app-update-settings-label').getBoundingClientRect().right
            <= row.querySelector('input, select').getBoundingClientRect().left),
          paneOverflow: ai.pane().scrollWidth > ai.pane().clientWidth + 1,
          bubbleBesideInput: bubble.width > 0 && bubble.right <= input.left && bubble.left >= label.right,
          bubbleRed: red > 180 && green < 90 && blue < 90,
          bubbleRounded: parseFloat(style.borderTopLeftRadius) >= 8,
          bubbleIgnoresMouse: style.pointerEvents === 'none'
        };
      })()`);
      assert.deepEqual(geometry, {
        controlsInsidePane: true, controlsRightOfLabels: true, paneOverflow: false,
        bubbleBesideInput: true, bubbleRed: true, bubbleRounded: true, bubbleIgnoresMouse: true
      });
      await layout.settle();
      await js('new Promise((resolve) => setTimeout(resolve, 250))');
      await layout.evidence(name, { geometry });
    });
  }

  await test('生产样式 1080×760 light：银行对照子弹窗在窗口内，表格与按钮可见', async () => {
    await reset();
    await setup({ enabled: true, layoutOptions: { width: 1080, height: 760, theme: 'light' }, bindings: [
      { institutionCode: 'CITI', ownerKind: 'channel', ownerId: 1, ownerName: '花旗-AU' },
      { institutionCode: 'CITI', ownerKind: 'channel', ownerId: 2, ownerName: 'SCB-GB' },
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
        saveLeftOfBack: ai.dialog().querySelector('[data-action="save"]').getBoundingClientRect().right
          <= ai.dialog().querySelector('[data-action="back"]').getBoundingClientRect().left,
        // v3.2.31：渠道列最宽，操作列最窄
        columns: ((widths) => widths[1] > widths[0] && widths[0] > widths[2])([...ai.dialog().querySelectorAll('thead th')].map((cell) => cell.getBoundingClientRect().width))
      };
    })()`);
    assert.deepEqual(geometry, { cardFits: true, rows: 3, controlsInside: true, saveLeftOfBack: true, columns: true });
    await layout.settle();
    await js('new Promise((resolve) => setTimeout(resolve, 250))');
    await tipsCheck.checkTitleTips('ai.dialog()', '银行对照', 'Billflow 任务里的银行代码对应哪些渠道。一个银行代码可以对应多行；任务会处理该银行代码下的全部渠道。', { evidence: 'ai-settings-bindings-light' });
  });
};
