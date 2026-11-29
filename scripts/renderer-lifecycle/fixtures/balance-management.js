'use strict';

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

// v3.2.24「设置 → 余额管理」：真实设置弹窗、余额管理工厂与宿主；余额、渠道、模板 API 为受控替身，不读写用户文件。
// （v3.2.16–v3.2.23 的同类用例在 configuration-dialogs.js，随余额管理移出模板管理迁到这里。）
module.exports = async ({ js, load, reset, assert, test, layout }) => {
  const root = path.resolve(__dirname, '../../..');
  const renderer = fs.readFileSync(path.join(root, 'src/renderer.js'), 'utf8');
  const program = acorn.parse(renderer, { ecmaVersion: 'latest' }).body;
  const escapeHtmlNode = program.find((node) => node.type === 'FunctionDeclaration' && node.id.name === 'escapeHtml');
  const modulesNode = program.find((node) => node.type === 'VariableDeclaration' && node.declarations[0].id.name === 'MODULES');
  assert.ok(escapeHtmlNode && modulesNode, '生产 escapeHtml 与 MODULES 应存在');
  const escapeHtmlSource = renderer.slice(escapeHtmlNode.start, escapeHtmlNode.end);
  const modulesSource = renderer.slice(modulesNode.declarations[0].init.start, modulesNode.declarations[0].init.end);
  const tick = () => js('new Promise((resolve) => setTimeout(resolve, 10))');

  const SEED_HINT_TAIL = '。余额文件 balance-seeds/渠道.json 按名称的银行段存放，生成账单时按账户号与币种读取；修改后的余额按「人工录入」处理。';

  async function setup({ layoutOptions = null, open = true, initialTab = '' } = {}) {
    await reset('<div id="modalRoot"></div>', layoutOptions ? { layout: layoutOptions } : undefined);
    await js(escapeHtmlSource + '\n;void 0;');
    await load('src/renderer/dialogs/toolbox.js');
    await load('src/renderer-dialogs.js');
    await load('src/renderer/dialogs/balance-management.js');
    await load('src/renderer/dialogs/app-settings.js');
    await js(`
      window.FIXTURE_MODULES = ${modulesSource};
      window.bm = { calls: [], next: {}, errors: [],
        defer() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; },
        invoke(name, args, fallback) { this.calls.push({ name, args }); const next = this.next[name]; delete this.next[name];
          return next?.promise || Promise.resolve(next === undefined ? fallback : next); },
        count(name) { return this.calls.filter((call) => call.name === name).length; },
        argsOf(name) { return this.calls.filter((call) => call.name === name).map((call) => call.args[0]); } };
      bm.templates = [{ id: 1, name: '模板 A' }, { id: 2, name: '模板 B' },
        { id: 3, name: '渠道 A', channelId: 7, channelName: '渠道 A' }, { id: 4, name: '渠道 A-子模板-1', channelId: 7, channelName: '渠道 A' }];
      bm.channels = [{ id: 7, name: '渠道 A' }];
      bm.seedRecords = [];
      bm.seedList = (owner) => ({ status: 'success', owner: { kind: owner.kind, id: owner.id, seedFileName: '渠道.json' },
        records: owner.kind === 'channel' ? bm.seedRecords : [] });
      bm.bigAccounts = { 3: [{ merchantId: 'M001', currencies: ['USD'] }], 4: [{ merchantId: 'M009', currencies: ['HKD', 'USD'] }] };
      bm.currencyBigAccounts = {};
      bm.api = {
        templates: { list: () => bm.invoke('templates', [], bm.templates),
          getMappings: (id) => bm.invoke('getMappings', [id], { status: 'success', bigAccounts: bm.bigAccounts[id] || [],
            currencyBigAccounts: bm.currencyBigAccounts[id] || [] }) },
        statementChannels: { list: () => bm.invoke('channels', [], bm.channels) },
        balanceSeeds: { list: (owner) => bm.invoke('seedList', [owner], bm.seedList(owner)),
          update: (payload) => bm.invoke('seedUpdate', [payload], { status: 'success', changed: true, message: '余额种子已修改' }),
          delete: (payload) => bm.invoke('seedDelete', [payload], { status: 'success', message: '余额种子已删除' }) },
        balanceAdjustment: { list: (name) => bm.invoke('addonList', [name], { adjustments: [{ merchantId: 'M001', currency: 'USD', effectiveDate: '2026-09-01', adjustmentValue: '10', remark: '原备注' }] }),
          save: (payload) => bm.invoke('addonSave', [payload], { status: 'success', message: '余额附加值保存成功' }) }
      };
      bm.bridge = window.__rendererModalBridge; bm.host = window.__rendererModalHost;
      bm.dialogs = window.__createTestRendererDialogs({ modalBridge: bm.bridge, state: {}, elements: {}, desktopApi: {}, appConstants: {} });
      bm.balances = window.__balanceManagementDialogs.createBalanceManagementDialogs({
        api: bm.api, modalBridge: bm.bridge,
        ui: { escapeHtml, createConfirmDialog: bm.dialogs.createConfirmDialog, createAlertDialog: bm.dialogs.createAlertDialog } });
      bm.settings = window.__appSettingsDialogs.createAppSettingsDialogs({
        api: {}, modalBridge: bm.bridge, modules: FIXTURE_MODULES,
        ui: { escapeHtml, createConfirmDialog: bm.dialogs.createConfirmDialog,
          getDarkModeController: () => null, mountAppearanceSettings: () => null,
          mountBalanceManagement: (pane, options) => bm.balances.mountBalanceManagement(pane, options),
          applyAppUpdateActionResult() {}, applyAppUpdateStatus() {}, getAppUpdateStatus: () => ({}),
          refreshOpenAppUpdateDialog() {}, restartAndInstallAppUpdate() {} } });
      bm.open = (options) => { bm.handle = bm.bridge.openModal(() => (bm.overlay = bm.settings.createAppUpdateSettingsDialog(options))).handle; };
      bm.pane = () => bm.overlay.querySelector('[data-pane="balances"]');
      bm.footer = () => bm.overlay.querySelector('[data-footer="balances"]');
      bm.q = (selector) => bm.pane().querySelector(selector) || bm.footer().querySelector(selector);
      bm.top = () => document.getElementById('modalRoot').lastElementChild;
      bm.rows = (columns = 5) => [...bm.pane().querySelectorAll('tbody tr')].map((row) => [...row.cells].slice(0, columns).map((cell) => cell.textContent.trim()));
      bm.hint = () => bm.q('[data-role="balance-seed-hint"]').textContent;
      bm.feedback = () => { const element = bm.q('[data-role="balance-management-feedback"]'); return element.hidden ? '' : element.textContent; };
      bm.owner = () => bm.q('[data-role="balance-seed-owner"]');
      bm.account = () => bm.q('[data-role="balance-seed-account"]');
      bm.currency = () => bm.q('[data-role="balance-seed-currency"]');
      bm.panel = () => bm.overlay.querySelector('.balance-seed-account-panel');
      bm.options = () => [...bm.panel().querySelectorAll('.balance-seed-account-option')].map((option) => option.textContent.trim());
      bm.search = (value) => { const input = bm.panel().querySelector('[data-role="balance-seed-account-search"]'); input.value = value; input.dispatchEvent(new Event('input')); };
      bm.pick = (value) => { if (!bm.panel()) bm.account().click(); bm.panel().querySelector('.balance-seed-account-option[data-value="' + value + '"]').click(); };
      bm.change = (element, value) => { element.value = value; element.dispatchEvent(new Event('change', { bubbles: true })); };
      bm.seed = (billDate, merchantId, currency, endBalance, generationMethod = '人工录入', extra = {}) => ({ billDate, merchantId, currency, endBalance,
        generationMethod, generationMethodLabel: generationMethod === '账单里的余额' ? '明细账单里的余额' : generationMethod,
        templateName: '渠道 A', updatedAt: 'u', fileIdentity: '渠道.json', ...extra });
      window.addEventListener('unhandledrejection', (event) => bm.errors.push(String(event.reason?.message || event.reason)));
      void 0;`);
    if (open) {
      await js(`bm.open(${initialTab ? JSON.stringify({ initialTab }) : ''}); ${initialTab ? '' : 'bm.overlay.querySelector(\'[data-tab="balances"]\').click();'} void 0;`);
      await waitFor('bm.count("seedList") > 0 && !/正在读取/.test(bm.hint())', '余额列表加载');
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

  await test('余额管理在账户管理之后、外观设置之前；首次进入才读取，下拉分渠道与普通模板，生成方式按显示名', async () => {
    await setup({ open: false });
    await js(`bm.seedRecords = [bm.seed('2026-09-03', 'M001', 'USD', 1020, '余额账单'), bm.seed('2026-09-02', 'M001', 'USD', 1010, '账单里的余额'),
      bm.seed('2026-09-01', 'M001', 'USD', 1000, '人工录入')]; bm.open(); void 0;`);
    assert.deepEqual(await js(`[...bm.overlay.querySelectorAll('.app-settings-nav-item')].map((item) => item.dataset.tab)`),
      ['update', 'archive', 'data', 'balances', 'appearance']);
    assert.equal(await js(`bm.overlay.querySelector('[data-tab="balances"] span:not(.app-settings-nav-icon)').textContent`), '余额管理');
    assert.deepEqual(await js('[bm.count("templates"), bm.count("seedList"), bm.footer().hidden]'), [0, 0, true]);
    await js(`bm.overlay.querySelector('[data-tab="balances"]').click(); void 0;`);
    await waitFor('bm.rows().length === 3');
    assert.deepEqual(await js(`[bm.pane().hidden, bm.footer().hidden, bm.overlay.querySelector('[data-footer="update"]').hidden]`), [false, false, true]);
    assert.deepEqual(await js(`[...bm.owner().querySelectorAll('optgroup')].map((group) => [group.label, [...group.children].map((option) => [option.value, option.textContent])])`),
      [['渠道', [['channel:7', '渠道 A']]], ['普通模板', [['template:1', '模板 A'], ['template:2', '模板 B']]]]);
    assert.equal(await js('bm.owner().value'), 'channel:7');
    assert.deepEqual(await js('bm.argsOf("seedList")'), [{ kind: 'channel', id: 7 }]);
    assert.deepEqual(await js(`[...bm.pane().querySelectorAll('thead th')].map((cell) => cell.textContent.trim())`),
      ['日期', '账户号', '币种', '余额', '生成方式', '执行操作']);
    assert.deepEqual(await js('bm.rows()'), [
      ['2026-09-03', 'M001', 'USD', '1020', '余额账单'],
      ['2026-09-02', 'M001', 'USD', '1010', '明细账单里的余额'],
      ['2026-09-01', 'M001', 'USD', '1000', '人工录入']]);
    assert.equal(await js('bm.hint()'), '共 3 条' + SEED_HINT_TAIL);
    assert.deepEqual(await js(`[...bm.footer().querySelectorAll('button')].map((button) => button.textContent)`).then((labels) => labels[0]), '余额附加值');
    assert.deepEqual(await js('bm.errors'), []);
  });

  await test('切换渠道时丢弃迟到的列表；离开再进入重新读取渠道与模板并保留原选择', async () => {
    await setup();
    await js(`bm.seedRecords = [bm.seed('2026-09-02', 'M001', 'USD', 1010)];
      bm.readA = bm.defer(); bm.next.seedList = bm.readA; bm.change(bm.owner(), 'template:1');
      bm.readB = bm.defer(); bm.next.seedList = bm.readB; bm.change(bm.owner(), 'channel:7'); void 0;`);
    assert.equal(await js('bm.hint()'), '正在读取余额…');
    await js(`bm.readB.resolve(bm.seedList({ kind: 'channel', id: 7 })); void 0;`); await tick();
    await js(`bm.readA.resolve({ status: 'success', owner: { seedFileName: '模板.json' }, records: [bm.seed('2026-09-01', 'T-STALE', 'USD', 1)] }); void 0;`); await tick();
    assert.deepEqual(await js('bm.rows(2)'), [['2026-09-02', 'M001']]);

    const before = await js('[bm.count("templates"), bm.count("channels")]');
    await js(`bm.change(bm.owner(), 'template:2'); void 0;`); await tick();
    await js(`bm.overlay.querySelector('[data-tab="update"]').click(); void 0;`);
    await js(`bm.templates = bm.templates.concat([{ id: 5, name: '模板 C' }]); bm.overlay.querySelector('[data-tab="balances"]').click(); void 0;`);
    await waitFor(`bm.count("templates") === ${before[0] + 1} && [...bm.owner().options].some((option) => option.textContent === '模板 C')`);
    assert.deepEqual(await js('[bm.count("channels"), bm.owner().value]'), [before[1] + 1, 'template:2']);
    assert.deepEqual(await js('bm.errors'), []);
  });

  await test('账户号 / 币种筛选：部分搜索、选「全部」复位，币种联动与禁用；Esc 只关浮层；切换渠道清空筛选', async () => {
    await setup({ open: false });
    await js(`bm.seedRecords = [['2026-09-03', 'M002', 'USD'], ['2026-09-02', 'M001', 'HKD'], ['2026-09-02', 'M001', 'USD'], ['2026-09-01', 'M001', 'USD'], ['2026-09-01', 'X9', 'EUR']]
      .map(([billDate, merchantId, currency], index) => bm.seed(billDate, merchantId, currency, index + 1));
      bm.open({ initialTab: 'balances' }); void 0;`);
    await waitFor('bm.rows().length === 5');
    assert.deepEqual(await js(`[bm.account().textContent.trim(), bm.currency().value, bm.currency().disabled, [...bm.currency().options].map((option) => option.value), Boolean(bm.panel())]`),
      ['', '', true, [''], false]);
    await js('bm.account().click(); void 0;');
    assert.deepEqual(await js(`[bm.panel().hidden, bm.account().getAttribute('aria-expanded'), bm.options(), document.activeElement?.dataset.role]`),
      [false, 'true', ['全部', 'M001', 'M002', 'X9'], 'balance-seed-account-search']);
    await js(`bm.search('m00'); void 0;`);
    assert.deepEqual(await js('bm.options()'), ['全部', 'M001', 'M002']);
    await js(`bm.search('zzz'); void 0;`);
    assert.deepEqual(await js(`[bm.options(), bm.panel().textContent.includes('无匹配账户号')]`), [['全部'], true]);
    await js(`bm.search('001'); bm.pick('M001'); void 0;`);
    assert.deepEqual(await js(`[Boolean(bm.panel()), bm.account().textContent, bm.rows(3).map((row) => row.join(' ')), bm.hint().split('。')[0], bm.currency().disabled, [...bm.currency().options].map((option) => option.value)]`),
      [false, 'M001', ['2026-09-02 M001 HKD', '2026-09-02 M001 USD', '2026-09-01 M001 USD'], '共 3 条', false, ['', 'HKD', 'USD']]);
    await js(`bm.change(bm.currency(), 'USD'); void 0;`);
    assert.deepEqual(await js(`[bm.rows(3).map((row) => row.join(' ')), bm.hint().split('。')[0]]`), [['2026-09-02 M001 USD', '2026-09-01 M001 USD'], '共 2 条']);
    await js(`bm.pick('M002'); void 0;`);
    assert.deepEqual(await js(`[bm.account().textContent, bm.currency().value, [...bm.currency().options].map((option) => option.value), bm.rows(3).length]`),
      ['M002', '', ['', 'USD'], 1], '换账户号时币种清空');
    await js(`bm.pick(''); void 0;`);
    assert.deepEqual(await js(`[bm.account().textContent.trim(), bm.currency().disabled, bm.rows().length]`), ['', true, 5], '选「全部」回到空白');

    await js(`bm.account().click(); document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); void 0;`);
    assert.deepEqual(await js('[Boolean(bm.panel()), bm.handle.isTop(), bm.handle.isOpen()]'), [false, true, true], 'Esc 只关浮层');
    await js(`bm.account().click(); bm.pane().querySelector('tbody').dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); void 0;`);
    assert.equal(await js('Boolean(bm.panel())'), false, '点击浮层外关闭');
    await js(`bm.account().click(); bm.search('x'); bm.panel().querySelector('[data-role="balance-seed-account-search"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); void 0;`);
    assert.deepEqual(await js('[Boolean(bm.panel()), bm.account().textContent]'), [false, 'X9'], 'Enter 选第一个匹配');
    await js(`bm.account().click(); bm.change(bm.owner(), 'template:1'); void 0;`); await tick();
    assert.deepEqual(await js(`[Boolean(bm.panel()), bm.account().textContent.trim(), bm.currency().disabled, bm.rows().map((row) => row.join(''))]`),
      [false, '', true, ['暂无余额记录']], '切换渠道清空筛选');
    // 离开本页后不再响应全局按键 / 点击
    await js(`bm.change(bm.owner(), 'channel:7'); void 0;`); await tick();
    await js(`bm.account().click(); bm.overlay.querySelector('[data-tab="update"]').click(); void 0;`);
    assert.equal(await js('Boolean(bm.panel())'), false, '切换栏时关闭浮层');
    assert.deepEqual(await js('bm.errors'), []);
  });

  await test('修改只改余额并带回原值，写入中锁定本页；非法数字不提交；conflict 提示后重读；筛选保留', async () => {
    await setup({ open: false });
    await js(`bm.seedRecords = [bm.seed('2026-09-02', 'M001', 'USD', 1010, '通过发生额计算', { updatedAt: 'u2' }), bm.seed('2026-09-02', 'M002', 'HKD', 20)];
      bm.open({ initialTab: 'balances' }); void 0;`);
    await waitFor('bm.rows().length === 2');
    await js(`bm.pick('M001'); void 0;`);
    const edit = (value) => js(`bm.q('[data-action="edit-seed"]').click(); bm.input = bm.q('.balance-seed-balance-input'); bm.input.value = ${JSON.stringify(value)}; void 0;`);
    await edit('abc');
    await js(`bm.q('[data-action="save-seed"]').click(); void 0;`); await tick();
    assert.match(await js('bm.top().textContent'), /余额必须是有效数字/);
    assert.deepEqual(await js('[bm.count("seedUpdate"), bm.feedback()]'), [0, '余额必须是有效数字']);
    await js('bm.host.closeTop(); void 0;');
    await js(`bm.input.value = '1,005.5'; bm.write = bm.defer(); bm.next.seedUpdate = bm.write; bm.save = bm.q('[data-action="save-seed"]'); bm.save.click(); bm.save.dispatchEvent(new Event('click')); void 0;`);
    assert.equal(await js('bm.count("seedUpdate")'), 1);
    assert.deepEqual(await js(`[bm.owner().disabled, bm.account().disabled, bm.q('[data-action="balance-addon"]').disabled, bm.save.disabled]`), [true, true, true, true], '写入中锁定');
    assert.deepEqual(await js('bm.argsOf("seedUpdate")[0]'), {
      owner: { kind: 'channel', id: 7 },
      key: { merchantId: 'M001', currency: 'USD', billDate: '2026-09-02' },
      expected: { billDate: '2026-09-02', merchantId: 'M001', currency: 'USD', endBalance: 1010, generationMethod: '通过发生额计算',
        generationMethodLabel: '通过发生额计算', templateName: '渠道 A', updatedAt: 'u2', fileIdentity: '渠道.json' },
      endBalance: '1005.5'
    });
    await js(`bm.seedRecords = [bm.seed('2026-09-02', 'M001', 'USD', 1005.5, '人工录入', { updatedAt: 'u3' }), bm.seedRecords[1]];
      bm.write.resolve({ status: 'success', changed: true, message: '余额种子已修改' }); void 0;`);
    await waitFor('bm.count("seedList") === 2 && !/正在读取/.test(bm.hint())');
    assert.deepEqual(await js(`[bm.handle.isTop(), bm.feedback(), bm.account().textContent, bm.rows().map((row) => row.slice(3).join(' ')), bm.owner().disabled]`),
      [true, '余额种子已修改', 'M001', ['1005.5 人工录入'], false], '修改后筛选保留、解除锁定');
    await edit('7');
    await js(`bm.next.seedUpdate = { status: 'conflict', message: '余额种子已变化，请刷新后重试' }; bm.q('[data-action="save-seed"]').click(); void 0;`);
    await waitFor('bm.count("seedList") === 3');
    assert.match(await js('bm.top().textContent'), /余额种子已变化，请刷新后重试/);
    await js('bm.host.closeTop(); void 0;');
    assert.equal(await js('bm.handle.isTop() && !bm.q(".balance-seed-balance-input")'), true);
    // 未改动的【保存】不提交
    await edit('1005.5');
    await js(`bm.q('[data-action="save-seed"]').click(); void 0;`); await tick();
    assert.deepEqual(await js('[bm.count("seedUpdate"), Boolean(bm.q(".balance-seed-balance-input"))]'), [2, false]);
    assert.deepEqual(await js('bm.errors'), []);
  });

  await test('修改写入期间关闭设置：迟到的结果不回写界面、不再读取', async () => {
    await setup({ open: false });
    await js(`bm.seedRecords = [bm.seed('2026-09-02', 'M001', 'USD', 1010)]; bm.open({ initialTab: 'balances' }); void 0;`);
    await waitFor('bm.rows().length === 1');
    await js(`bm.q('[data-action="edit-seed"]').click(); bm.q('.balance-seed-balance-input').value = '5';
      bm.write = bm.defer(); bm.next.seedUpdate = bm.write; bm.q('[data-action="save-seed"]').click(); bm.handle.dispose(); void 0;`);
    const reads = await js('bm.count("seedList")');
    await js(`bm.write.resolve({ status: 'success', changed: true, message: '余额种子已修改' }); void 0;`); await tick(); await tick();
    assert.deepEqual(await js('[bm.count("seedList"), bm.handle.isOpen(), document.getElementById("modalRoot").childElementCount]'), [reads, false, 0]);
    assert.deepEqual(await js('bm.errors'), []);
  });

  await test('删除先确认，取消不提交；确认按原值删除后重读；账户号消失则筛选复位', async () => {
    await setup({ open: false });
    await js(`bm.seedRecords = [bm.seed('2026-09-02', 'M001', 'USD', 1010, '通过发生额计算', { updatedAt: 'u2' }), bm.seed('2026-09-01', 'M002', 'HKD', 20)];
      bm.open({ initialTab: 'balances' }); void 0;`);
    await waitFor('bm.rows().length === 2');
    await js(`bm.pick('M001'); bm.q('[data-action="delete-seed"]').click(); void 0;`);
    assert.match(await js('bm.top().textContent'), /账户号：M001[\s\S]*日期：2026-09-02[\s\S]*余额：1010/);
    await js(`bm.top().querySelector('[data-action="cancel"]').click(); void 0;`);
    assert.equal(await js('bm.handle.isTop() && bm.count("seedDelete") === 0'), true);
    await js(`bm.q('[data-action="delete-seed"]').click(); bm.seedRecords = bm.seedRecords.slice(1); bm.top().querySelector('[data-action="confirm"]').click(); void 0;`);
    await waitFor('bm.count("seedList") === 2 && !/正在读取/.test(bm.hint())');
    assert.deepEqual(await js('bm.argsOf("seedDelete")'), [{
      owner: { kind: 'channel', id: 7 },
      key: { merchantId: 'M001', currency: 'USD', billDate: '2026-09-02' },
      expected: { billDate: '2026-09-02', merchantId: 'M001', currency: 'USD', endBalance: 1010, generationMethod: '通过发生额计算',
        generationMethodLabel: '通过发生额计算', templateName: '渠道 A', updatedAt: 'u2', fileIdentity: '渠道.json' }
    }]);
    assert.deepEqual(await js('[bm.handle.isTop(), bm.feedback(), bm.account().textContent.trim(), bm.currency().disabled, bm.rows(2)]'),
      [true, '余额种子已删除', '', true, [['2026-09-01', 'M002']]]);
    assert.deepEqual(await js('bm.errors'), []);
  });

  await test('分页在底栏，筛选后回到第 1 页并按筛选结果分页', async () => {
    await setup({ open: false });
    await js(`bm.seedRecords = Array.from({ length: 205 }, (_value, index) => bm.seed('2026-08-' + String(31 - index % 31).padStart(2, '0'), 'BIG' + String(index).padStart(3, '0'), 'USD', index, '通过发生额计算'))
      .concat([bm.seed('2026-07-01', 'SMALL', 'CNY', 1)]); bm.open({ initialTab: 'balances' }); void 0;`);
    await waitFor('bm.rows().length === 200');
    assert.deepEqual(await js(`[bm.q('[data-role="balance-seed-pager"]').hidden, bm.q('[data-role="balance-seed-page"]').textContent, bm.footer().contains(bm.q('[data-role="balance-seed-pager"]'))]`),
      [false, '第 1 / 2 页', true]);
    await js(`bm.q('[data-action="next-page"]').click(); void 0;`);
    assert.deepEqual(await js(`[bm.q('[data-role="balance-seed-page"]').textContent, bm.rows().length]`), ['第 2 / 2 页', 6]);
    await js(`bm.pick('SMALL'); void 0;`);
    assert.deepEqual(await js(`[bm.q('[data-role="balance-seed-pager"]').hidden, bm.rows(4).map((row) => row.join(' ')), bm.hint().split('。')[0]]`),
      [true, ['2026-07-01 SMALL CNY 1'], '共 1 条']);
    assert.deepEqual(await js('bm.errors'), []);
  });

  await test('【余额附加值】：归属取所选渠道，账号候选为渠道全部子模板的大账号加本页余额记录的账号；都没有时只提示', async () => {
    await setup({ open: false });
    await js(`bm.seedRecords = [bm.seed('2026-09-02', 'M001', 'EUR', 1010), bm.seed('2026-09-02', 'SEED-ONLY', 'JPY', 5)]; bm.open({ initialTab: 'balances' }); void 0;`);
    await waitFor('bm.rows().length === 2');
    await js(`bm.q('[data-action="balance-addon"]').click(); void 0;`);
    await waitFor('bm.top().querySelector(".balance-addon-card")');
    await tick();
    assert.deepEqual(await js('bm.argsOf("getMappings")'), [3, 4]);
    assert.deepEqual(await js('bm.argsOf("addonList")'), ['渠道 A']);
    assert.deepEqual(await js(`[bm.top().querySelector('.dialog-title').textContent, [...bm.top().querySelector('.balance-addon-merchant-select').options].map((option) => option.value).filter(Boolean)]`),
      ['余额附加值', ['M001', 'M009', 'SEED-ONLY']]);
    assert.equal(await js('bm.top().querySelector(".balance-addon-merchant-select").value'), 'M001');
    assert.deepEqual(await js(`[...bm.top().querySelector('.balance-addon-currency-select').options].map((option) => option.value).filter(Boolean)`), ['EUR', 'USD']);
    // 保存失败留在弹窗可重试；写入中不能关闭余额附加值与设置
    await js(`bm.addon = bm.host.getHandle(bm.top()); bm.done = bm.top().querySelector('[data-action="done"]'); bm.write = bm.defer(); bm.next.addonSave = bm.write; bm.done.click(); bm.done.dispatchEvent(new Event('click')); void 0;`);
    assert.equal(await js('bm.count("addonSave")'), 1);
    assert.deepEqual(await js('[bm.addon.close().status, bm.handle.close().status]'), ['blocked', 'blocked']);
    assert.equal(await js('bm.argsOf("addonSave")[0].templateName'), '渠道 A');
    await js(`bm.write.resolve({ status: 'error', message: '保存失败' }); void 0;`); await tick();
    assert.equal(await js('bm.addon.isTop() && !bm.done.disabled'), true);
    await js(`bm.done.click(); void 0;`); await tick(); await tick();
    assert.deepEqual(await js('[bm.count("addonSave"), bm.addon.isOpen(), bm.handle.isTop()]'), [2, false, true]);

    await js(`bm.change(bm.owner(), 'template:2'); void 0;`); await tick();
    await js(`bm.q('[data-action="balance-addon"]').click(); void 0;`); await tick(); await tick();
    assert.match(await js('bm.top().textContent'), /「模板 B」还没有大账号，也没有余额记录/);
    assert.equal(await js('Boolean(bm.top().querySelector(".balance-addon-card"))'), false);
    assert.deepEqual(await js('bm.errors'), []);
  });

  await test('【余额附加值】：按币种维护的大账号（原始账单仅有币种无账户号）也是候选，还没有余额记录时就能设置', async () => {
    await setup({ open: false });
    await js(`bm.bigAccounts = {}; bm.currencyBigAccounts = { 2: [{ currency: 'USD', merchantId: 'CUR-USD' }, { currency: 'HKD', merchantId: 'CUR-HKD' }, { currency: 'SGD', merchantId: 'CUR-USD' }] };
      bm.open({ initialTab: 'balances' }); void 0;`);
    await waitFor('bm.count("seedList") > 0 && !/正在读取/.test(bm.hint())');
    await js(`bm.change(bm.owner(), 'template:2'); void 0;`); await tick();
    await waitFor('!/正在读取/.test(bm.hint())');
    assert.equal(await js('bm.rows().length'), 1, '该模板还没有余额记录（只有空状态一行）');
    await js(`bm.next.addonList = { adjustments: [] }; bm.q('[data-action="balance-addon"]').click(); void 0;`);
    await waitFor('bm.top().querySelector(".balance-addon-card")');
    assert.deepEqual(await js(`[...bm.top().querySelector('.balance-addon-merchant-select').options].map((option) => option.value).filter(Boolean)`), ['CUR-HKD', 'CUR-USD']);
    assert.deepEqual(await js('bm.errors'), []);
  });

  await test('【余额附加值】：切换渠道后余额还在读取时不开放（账号候选不取上一个渠道的余额记录）；附加值文件读不出来时不能保存', async () => {
    await setup({ open: false });
    await js(`bm.seedRecords = [bm.seed('2026-09-02', 'OLD-CHANNEL-ONLY', 'JPY', 5)]; bm.open({ initialTab: 'balances' }); void 0;`);
    await waitFor('bm.count("seedList") > 0 && !/正在读取/.test(bm.hint())');
    assert.equal(await js(`bm.q('[data-action="balance-addon"]').disabled`), false);
    // 切到另一个模板：余额读取未返回前按钮不可用，点击也不读取大账号
    await js(`bm.read = bm.defer(); bm.next.seedList = bm.read; bm.change(bm.owner(), 'template:2'); void 0;`); await tick();
    const mappingReads = await js('bm.count("getMappings")');
    assert.equal(await js(`bm.q('[data-action="balance-addon"]').disabled`), true);
    await js(`bm.q('[data-action="balance-addon"]').click(); void 0;`); await tick();
    assert.deepEqual(await js('[bm.count("getMappings"), Boolean(document.querySelector(".balance-addon-card"))]'), [mappingReads, false]);
    await js(`bm.read.resolve({ status: 'success', owner: { kind: 'template', id: 2, seedFileName: '模板.json' }, records: [] }); void 0;`); await tick();
    await waitFor(`!bm.q('[data-action="balance-addon"]').disabled`);
    // 该模板没有大账号、也没有余额记录：只提示，不把上一个渠道的账号列为候选
    await js(`bm.bigAccounts = {}; bm.q('[data-action="balance-addon"]').click(); void 0;`); await tick(); await tick();
    assert.match(await js('bm.top().textContent'), /还没有大账号，也没有余额记录/);
    assert.equal(await js('Boolean(document.querySelector(".balance-addon-card"))'), false);
    await js(`bm.host.getHandle(bm.top()).close(); void 0;`); await tick();

    // 附加值文件里有读不出来的内容：弹窗提示原因，不能新增与保存
    await js(`bm.bigAccounts = { 2: [{ merchantId: 'M001', currencies: ['USD'] }] };
      bm.next.addonList = { status: 'error', errorCode: 'BALANCE_ADJUSTMENT_FILE_UNSAFE', message: '本地余额附加值文件中有无法识别的内容，请先修复该文件或用备份恢复后重试' };
      bm.q('[data-action="balance-addon"]').click(); void 0;`);
    await waitFor('bm.top().querySelector(".balance-addon-card")');
    await tick();
    assert.match(await js('bm.top().textContent'), /本地余额附加值文件中有无法识别的内容/);
    assert.deepEqual(await js(`[bm.top().querySelector('[data-action="add-row"]').disabled, bm.top().querySelector('[data-action="done"]').disabled, bm.top().querySelectorAll('tbody tr').length]`), [true, true, 0]);
    await js(`bm.top().querySelector('[data-action="done"]').click(); void 0;`); await tick();
    assert.equal(await js('bm.count("addonSave")'), 0);
    await js(`bm.host.getHandle(bm.top()).close(); void 0;`); await tick();

    // 列表还没读到：【新增】【完成】不可用，点【完成】不会提交空列表清空该渠道的附加值（release/v3.2.24 审查第 1 轮 P1）；
    //   读取被拒绝时保持不可用并提示
    await js(`bm.addonRead = bm.defer(); bm.next.addonList = bm.addonRead; bm.q('[data-action="balance-addon"]').click(); void 0;`);
    await waitFor('bm.top().querySelector(".balance-addon-card")');
    await tick();
    assert.deepEqual(await js(`[bm.top().querySelector('[data-action="add-row"]').disabled, bm.top().querySelector('[data-action="done"]').disabled, bm.top().querySelectorAll('tbody tr').length]`), [true, true, 0]);
    await js(`bm.top().querySelector('[data-action="done"]').click(); void 0;`); await tick();
    assert.equal(await js('bm.count("addonSave")'), 0);
    await js(`bm.addonRead.resolve({ adjustments: [{ merchantId: 'M001', currency: 'USD', effectiveDate: '2026-09-01', adjustmentValue: '10', remark: '' }] }); void 0;`);
    await waitFor(`!bm.top().querySelector('[data-action="done"]').disabled`);
    assert.equal(await js(`bm.top().querySelectorAll('tbody tr').length`), 1);
    await js(`bm.host.getHandle(bm.top()).close(); void 0;`); await tick();
    await js(`bm.next.addonList = { promise: Promise.reject(new Error('IPC 断开')) }; bm.q('[data-action="balance-addon"]').click(); void 0;`);
    await waitFor('bm.top().querySelector(".balance-addon-card")');
    await waitFor(`/IPC 断开|读取余额附加值失败/.test(bm.top().textContent)`);
    assert.deepEqual(await js(`[bm.top().querySelector('[data-action="add-row"]').disabled, bm.top().querySelector('[data-action="done"]').disabled, bm.top().querySelectorAll('tbody tr').length]`), [true, true, 0]);
    assert.deepEqual(await js('bm.errors'), []);
  });

  await test('【余额附加值】读取大账号期间切到设置的其他栏：迟到的结果不在别的栏上弹出附加值弹窗；切回后可重新打开', async () => {
    await setup({ open: false });
    await js(`bm.open({ initialTab: 'balances' }); void 0;`);
    await waitFor('bm.count("seedList") > 0 && !/正在读取/.test(bm.hint())');
    await js(`bm.read = bm.defer(); bm.next.getMappings = bm.read; bm.q('[data-action="balance-addon"]').click(); void 0;`);
    await waitFor('bm.count("getMappings") > 0');
    // 页内控件已锁定，但设置导航仍可切换：父弹窗始终在最上层
    await js(`bm.overlay.querySelector('[data-tab="appearance"]').click(); void 0;`); await tick();
    assert.equal(await js(`bm.pane().hidden || getComputedStyle(bm.pane()).display === 'none'`), true);
    await js(`bm.read.resolve({ status: 'success', bigAccounts: [{ merchantId: 'M001', currencies: ['USD'] }] }); void 0;`); await tick(); await tick();
    assert.deepEqual(await js('[Boolean(document.querySelector(".balance-addon-card")), bm.handle.isTop(), bm.count("addonList")]'), [false, true, 0]);
    // 即使读取期间离开后又回到本页，上一次点击也不再弹出
    await js(`bm.overlay.querySelector('[data-tab="balances"]').click(); void 0;`); await tick();
    await waitFor('!/正在读取/.test(bm.hint())');
    assert.equal(await js('Boolean(document.querySelector(".balance-addon-card"))'), false);
    await js(`bm.q('[data-action="balance-addon"]').click(); void 0;`);
    await waitFor('bm.top().querySelector(".balance-addon-card")');
    assert.deepEqual(await js('bm.errors'), []);
  });

  // Codex 审查第 5 轮：子模板的映射读取失败（返回 status: 'error'，不会让 Promise.all 拒绝）不当成没有大账号
  await test('【余额附加值】某个子模板的映射读取失败：提示读取失败，不打开账号候选不完整的附加值弹窗', async () => {
    await setup({ open: false });
    await js(`bm.open({ initialTab: 'balances' }); void 0;`);
    await waitFor('bm.count("seedList") > 0 && !/正在读取/.test(bm.hint())');
    await js(`bm.next.getMappings = { status: 'error', message: '模板配置读取失败' }; bm.q('[data-action="balance-addon"]').click(); void 0;`);
    await waitFor('bm.count("getMappings") >= 2');
    await tick(); await tick();
    assert.deepEqual(await js('[Boolean(document.querySelector(".balance-addon-card")), bm.feedback(), bm.count("addonList")]'), [false, '模板配置读取失败', 0]);
    assert.deepEqual(await js('bm.errors'), []);
  });

  // Codex 审查第 5 轮：修改余额的结果返回前切到了设置的其他栏，冲突提示不压到无关页面上
  await test('修改余额期间切到设置的其他栏：迟到的冲突不在别的栏上弹窗', async () => {
    await setup({ open: false });
    await js(`bm.seedRecords = [bm.seed('2026-09-02', 'M001', 'EUR', 1010)]; bm.open({ initialTab: 'balances' }); void 0;`);
    await waitFor('bm.rows().length === 1');
    await js(`bm.q('[data-action="edit-seed"]').click(); bm.q('.balance-seed-balance-input').value = '5';
      bm.write = bm.defer(); bm.next.seedUpdate = bm.write; bm.q('[data-action="save-seed"]').click(); void 0;`);
    await waitFor('bm.count("seedUpdate") === 1');
    await js(`bm.overlay.querySelector('[data-tab="appearance"]').click(); void 0;`); await tick();
    await js(`bm.write.resolve({ status: 'conflict', message: '余额种子已变化，请刷新后重试' }); void 0;`); await tick(); await tick();
    assert.deepEqual(await js('[bm.handle.isTop(), /余额种子已变化/.test(bm.top().textContent)]'), [true, false]);
    assert.deepEqual(await js('bm.errors'), []);
  });

  await test('读取失败：渠道与模板读取失败、余额读取失败都在本页提示，不留旧数据', async () => {
    await setup({ open: false });
    await js(`bm.next.seedList = { status: 'error', message: '余额文件损坏' }; bm.open({ initialTab: 'balances' }); void 0;`);
    await waitFor('bm.feedback() === "余额文件损坏"');
    assert.deepEqual(await js('[bm.hint(), bm.rows().length]'), ['余额文件损坏', 0]);
    await js(`bm.overlay.querySelector('[data-tab="update"]').click(); bm.api.templates.list = () => Promise.reject(new Error('模板读取失败'));
      bm.overlay.querySelector('[data-tab="balances"]').click(); void 0;`);
    await waitFor('bm.feedback() === "模板读取失败"');
    assert.deepEqual(await js('[bm.owner().options.length, bm.owner().disabled, bm.hint(), bm.q(\'[data-action="balance-addon"]\').disabled]'), [0, true, '暂无渠道或模板', true]);
    assert.deepEqual(await js('bm.errors'), []);
  });

  // narrow：最小窗口放大到 150% 时本页可用宽度约 470px，六列单行放不下，表格在自己的区域内横向滚动（与账户管理一致），页面本身不溢出。
  for (const [name, options, narrow] of [
    ['balance-management-light', { width: 1080, height: 760, theme: 'light' }, false],
    ['balance-management-dark', { width: 1080, height: 760, theme: 'dark' }, false],
    ['balance-management-zoom-150', { width: 1080, height: 760, theme: 'light', zoom: 1.5 }, true]
  ]) {
    await test(`生产样式 ${options.width}×${options.height}${options.zoom ? ` @${options.zoom * 100}%` : ''} ${options.theme}：表格单行显示${narrow ? '、区域内横向滚动' : '且不横向滚动'}，余额附加值在底栏左侧并与【返回】同一行，编辑不改列宽`, async () => {
      await reset();
      await setup({ layoutOptions: options, open: false });
      await js(`bm.seedRecords = [['2026-09-30', '622202100112345678901', 'USD', 1250000, '通过发生额计算'], ['2026-09-30', '622202100112345678901', 'HKD', 98765.43, '人工录入'],
        ['2026-09-29', '6217000010012345', 'CNY', 15320.8, '账单里的余额'], ['2026-09-28', 'NRA0123456789012345678', 'EUR', 4500.25, '余额账单']]
        .map(([billDate, merchantId, currency, endBalance, generationMethod]) => bm.seed(billDate, merchantId, currency, endBalance, generationMethod));
        bm.open({ initialTab: 'balances' }); void 0;`);
      await waitFor('bm.rows().length === 4');
      await layout.settle();
      const measure = () => js(`(() => {
        const card = bm.overlay.querySelector('.app-update-settings-card').getBoundingClientRect();
        const wrap = bm.q('.balance-management-table-wrap'), table = wrap.querySelector('table');
        const singleLine = (cell) => { const tops = []; const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) { if (!node.textContent.trim()) continue; const range = document.createRange(); range.selectNodeContents(node);
            for (const rect of range.getClientRects()) tops.push(Math.round(rect.top)); }
          return tops.length === 0 || Math.max(...tops) - Math.min(...tops) <= 1; };
        const middle = (rect) => (rect.top + rect.bottom) / 2;
        const inCard = (element) => { const rect = element.getBoundingClientRect(); return rect.width > 0 && rect.left >= card.left - 1 && rect.right <= card.right + 1 && rect.top >= card.top - 1 && rect.bottom <= card.bottom + 1; };
        const addon = bm.q('[data-action="balance-addon"]').getBoundingClientRect();
        const back = bm.overlay.querySelector('[data-role="close-update-dialog"]').getBoundingClientRect();
        const input = table.querySelector('.balance-seed-balance-input');
        return {
          paneOverflow: bm.pane().scrollWidth > bm.pane().clientWidth + 1,
          tableOverflow: wrap.scrollWidth > wrap.clientWidth + 1,
          tableScrollable: getComputedStyle(wrap).overflowX === 'auto',
          wrapped: [...table.querySelectorAll('th,td')].filter((cell) => !singleLine(cell)).map((cell) => cell.textContent.trim()),
          controlsVisible: ['#balanceManagementHeading', '[data-role="balance-seed-owner"]', '[data-role="balance-seed-account"]', '[data-role="balance-seed-currency"]', '[data-action="balance-addon"]']
            .map((selector) => inCard(bm.q(selector))),
          addonSameRowAsBack: Math.abs(middle(addon) - middle(back)) <= 1,
          addonAlignedWithTable: Math.abs(addon.left - wrap.getBoundingClientRect().left) <= 1,
          addonLeftOfBack: addon.right < back.left,
          widths: [...table.rows[0].cells].map((cell) => Math.round(cell.getBoundingClientRect().width)),
          inputFits: !input || input.scrollWidth <= input.clientWidth + 1,
          cardFits: card.right <= innerWidth + 1 && card.bottom <= innerHeight + 1
        };
      })()`);
      const normal = await measure();
      const { widths, ...geometry } = normal;
      assert.deepEqual(geometry, { paneOverflow: false, tableOverflow: narrow, tableScrollable: true, wrapped: [], controlsVisible: [true, true, true, true, true],
        addonSameRowAsBack: true, addonAlignedWithTable: true, addonLeftOfBack: true, inputFits: true, cardFits: true });
      await js(`bm.q('[data-action="edit-seed"]').click(); void 0;`); await layout.settle();
      const editing = await measure();
      assert.deepEqual([editing.tableOverflow, editing.wrapped, editing.inputFits], [narrow, [], true]);
      assert.ok(editing.widths.every((width, index) => Math.abs(width - widths[index]) <= 1), JSON.stringify([widths, editing.widths]));
      // 账户号浮层在窗口内可见
      await js(`bm.q('[data-action="cancel-edit"]').click(); bm.account().click(); void 0;`); await layout.settle();
      const panel = await js(`(() => { const rect = bm.panel().getBoundingClientRect();
        return { visible: rect.height > 0, inWindow: rect.left >= 0 && rect.right <= innerWidth + 1 && rect.bottom <= innerHeight + 1, options: bm.options().length }; })()`);
      assert.deepEqual(panel, { visible: true, inWindow: true, options: 4 });
      await layout.evidence(name, { normal, editing, panel });
    });
  }
};
