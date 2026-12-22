'use strict';

// 标签与表头右侧的悬停说明统一为 Tips 图案（不再用 ⓘ）：逐个弹窗用真实鼠标悬停，核对图案位置与浮动说明。
// 真实工厂、宿主与生产样式；API 为内存替身，不读写真实数据。
const createTipsCheck = require('../tips-check');

module.exports = async ({ js, load, reset, assert, test, layout }) => {
  const tipsCheck = createTipsCheck({ js, assert, layout });
  const { waitFor } = tipsCheck;
  const PRIORITY = ['优先级', '3 = 最高，0 = 最低'];
  const reconIdFixConfig = (rightField) => ({
    matchRules: { oneToOne: true, oneToMany: false, manyToOne: false },
    billTypes: [{ seq: 1, side: 'main', conditions: [{ field: 'BillDate', op: '等于', value: '1' }] },
      { seq: 2, side: 'opp', conditions: [{ field: 'BillDate', op: '等于', value: '2' }] }],
    reconGroups: [{ leftTypeSeq: 1, rightTypeSeq: 2, fieldPairs: [{ leftField: 'Amount', rightField, locked: true }] }],
    output: { mode: 'main', idEnabled: true }
  });
  const BILL_DATE = ['BillDate 日期范围', '默认 BillDate 容错范围 ±1 天（先严格匹配，再 ±1 天容错）。勾选后可调整容错窗口为 ±N 天（N=1-999），用于跨日扎单场景。严格匹配阶段不受影响。'];
  const SCENARIOS = [
    { key: 'c1', name: '提取 ReconId', category: 'extract-recon-id',
      config: { conditions: [{ field: 'CustomerRef', op: '包含', value: 'X' }], conditionsLogic: 'AND', extractByFeature: null, extractByOtherField: null },
      tips: [PRIORITY, ['条件', '按下方选择的聚合逻辑：\nAND — 同时满足所有条件才命中\nOR — 满足任一条件即命中']] },
    { key: 'c2', name: '对冲账单标记', category: 'offset-bill-mark',
      config: { billTypes: [], reconFields: [], markValue: { type: null, field: '', value: '' } },
      tips: [PRIORITY, ['账单类型', '每行 = 一种独立账单类型']] },
    { key: 'c3', name: '网关账单匹配', category: 'gateway-recon-join',
      config: { conditions: [], reconFields: [{ seq: 1, gwField: '', bankField: '' }], assign: { gwField: '', bankField: '' } },
      tips: [PRIORITY, ['条件', '同时满足全部条件才进入提取（AND）'], ['网关对账单金额与银行对账单不一致', '输入框的差额用于网关账单与银行对账单的金额比对']] },
    { key: 'c4-business', name: '单据对账单修复', category: 'recon-id-fix', config: reconIdFixConfig('Amount'),
      tips: [BILL_DATE, ['修复结果输出', '指定修复结果写到哪一侧：主边修复 / 从边修复 / 主从都修复。选"主从都修复"会展开取值来源选项，决定共同 ReconID 从哪一侧取。']] },
    { key: 'c4-gateway', name: '网关对账单修复', category: 'gateway-recon-id-fix', config: reconIdFixConfig('receiveAmount'),
      tips: [BILL_DATE, ['修复订单ID取值', '指定修复订单 ID 取值：取自网关 ReconID / 取自渠道 ReconID / 自取值（自定义来源 + 拼接"加上"输入框文本）。'],
        ['修复订单字段取值', '对账匹配成功后，按规则把\'匹配成功的从边[渠道分组].[渠道字段]\'值赋给\'匹配成功的主边[网关分组].[网关字段]\'，叠加进订单修复导出行（仅落在14列订单修复模板内的目标字段体现于导出；目标列为Amount/Reference时会覆盖默认拆账/对账号取值）。仅"网关1v1渠道"模式可用。']] },
    { key: 'builtin-fixed', name: '自带场景管理', category: 'builtin-fixed', isBuiltin: true,
      config: { funcCategory: 'fund-nature-check', subCategory: 'ach-return', roundPhase: 4 }, tips: [PRIORITY] }
  ];

  async function setup(theme) {
    await reset('<div id="modalRoot"></div>', { layout: { width: 1280, height: 860, theme, zoom: 1 } });
    await load('src/renderer/dialogs/toolbox.js');
    await load('src/renderer-dialogs.js');
    await js(`{
      const ok = value => async () => ({ status: 'ok', ...value });
      const channels = [{ id: 1, name: '通用', ownerLocation: '', isBuiltin: true }];
      window.tipsFixture = { rows: [], root: document.getElementById('modalRoot'), top() { return this.root.lastElementChild; } };
      const f = tipsFixture;
      const api = { app: { reportLog() {} }, channels: { list: ok({ channels }) }, scenarios: {
        list: async () => ({ status: 'ok', scenarios: structuredClone(f.rows) }),
        get: async id => ({ status: 'ok', scenario: structuredClone(f.rows.find(row => row.id === id)) }),
        getFundTypeEnum: ok({ values: [] }), getGatewayReconHeaders: ok({ values: ['BillDate', 'Amount'] }),
        getReconIdFixFields: ok({ businessBillFields: ['BillDate', 'Amount'], opponentBillFields: ['BillDate', 'Amount'] }),
        getApplicableChannels: ok({ channelIds: [] })
      } };
      window.desktopApi = api;
      f.dialogs = window.__createTestRendererDialogs({ modalBridge: __rendererModalBridge, desktopApi: api, appConstants: {
        bankStatementFields: ['CustomerRef', 'Currency'], businessBillFields: ['BillDate', 'Amount'], opponentBillFields: ['BillDate', 'Amount'],
        gatewayBillFields: ['BillDate', 'Amount'], channelBillFields: ['BillDate', 'receiveAmount'] } });
    } void 0;`);
  }

  async function openScenario({ name, category, config, isBuiltin = false }) {
    await js(`tipsFixture.rows = [${JSON.stringify({ id: 7, category, name, priority: 1, enabled: true, isBuiltin, channelId: 1, displayIndex: 1, config })}];
      __rendererModalBridge.openModal(() => tipsFixture.manager = tipsFixture.dialogs.createScenariosManagerDialog([${JSON.stringify(category)}])); void 0;`);
    await waitFor(`Boolean(tipsFixture.manager.querySelector('[data-row-action="manage"]'))`, `${name}：场景行没有出现`);
    await js(`tipsFixture.manager.querySelector('[data-row-action="manage"]').click(); void 0;`);
    await waitFor('tipsFixture.top() !== tipsFixture.manager', `${name}：配置弹窗没有打开`);
  }

  // 顶层弹窗里的 Tips 须与 expected 完全一致；逐个悬停核对说明
  async function checkTips(key, theme, expected) {
    assert.deepEqual(await js(`({ glyph: /[ⓘℹ]/.test(tipsFixture.top().textContent), old: tipsFixture.top().querySelectorAll('.scenario-config-tooltip, .currency-tooltip-wrap').length })`),
      { glyph: false, old: 0 });
    await tipsCheck.checkLabelTips('tipsFixture.top()', expected, { evidence: `label-tips-${key}-${theme}` });
  }

  for (const theme of ['light', 'dark']) {
    for (const scenario of SCENARIOS) await test(`标签 Tips（${theme}）：${scenario.name}`, async () => {
      await setup(theme);
      await openScenario(scenario);
      await checkTips(scenario.key, theme, scenario.tips);
    });

    await test(`标签 Tips（${theme}）：过滤规则设置；没有说明时不显示图案`, async () => {
      await setup(theme);
      // 「待回填行条件」是现有标签里最长的（跨 Sheet 回填），图案仍须与文字同一行
      const open = (tooltip) => js(`__rendererModalBridge.openModal(() => tipsFixture.dialogs.createRowFilterRulesDialog({ headers: ['附言'], label: '待回填行条件', tooltip: ${JSON.stringify(tooltip)} })); void 0;`);
      await open('同一规则内的条件需全部满足');
      await checkTips('row-filter', theme, [['待回填行条件', '同一规则内的条件需全部满足']]);
      await setup(theme);
      await open('');
      assert.equal(await js(`tipsFixture.top().querySelectorAll('.title-tips').length`), 0);
    });

    await test(`表头 Tips（${theme}）：账户映射的「币种」「缺币种时填」`, async () => {
      await setup(theme);
      await js(`__rendererModalBridge.openModal(() => tipsFixture.dialogs.createAccountMappingDialog({ currentTemplateId: 1, templates: [{ id: 1, name: '模板 A', headers: ['Currency'] }],
        mappings: [{ bankAccountId: '9001', billCurrency: 'USD', clearingAccountId: '700100001', noCurrency: false, currency: '' }], clearingAccounts: ['700100001'] })); void 0;`);
      const headTops = await js(`[...tipsFixture.top().querySelectorAll('thead th')].map(th => { const range = document.createRange(); range.selectNodeContents(th.firstChild); return range.getBoundingClientRect().top; })`);
      assert.equal(headTops.length, 5);
      assert.ok(Math.max(...headTops) - Math.min(...headTops) < 0.5, `带 Tips 的列名应与其他列名齐平：${JSON.stringify(headTops)}`);
      await checkTips('account-mapping', theme, [
        ['币种', '同一个网银账单账户号在不同币种下对应不同的清结算系统银行账号时填写，按账户号 + 账单币种匹配；没有匹配到时用币种留空的行。不区分币种时留空。'],
        ['缺币种时填', '账单有账户号但没有币种列时，导出账单使用此币种。不能与左侧的「币种」同时填写。']
      ]);
    });
  }

  await test('C3「金额不一致」：点 Tips 图案不勾选；勾选只展开差额输入，不再另占一段说明', async () => {
    await setup('light');
    await openScenario(SCENARIOS.find((scenario) => scenario.key === 'c3'));
    const state = () => js(`(() => { const row = tipsFixture.top().querySelector('.scenario-config-row-extrafee'); return [row.querySelector('input').checked, row.children.length,
      tipsFixture.top().querySelector('.scenario-config-row-extrafee-formula-row').style.display]; })()`);
    await js(`tipsFixture.top().querySelector('.scenario-config-row-extrafee').scrollIntoView({ block: 'nearest' }); void 0;`);
    await layout.settle();
    await layout.click('.scenario-config-row-extrafee .title-tips-mark');
    assert.deepEqual(await state(), [false, 1, 'none']);
    await layout.click('.scenario-config-row-extrafee input');
    assert.deepEqual(await state(), [true, 1, '']);
  });

  await test('浮动说明的窗口级监听只在显示期间存在：移开、按键、关闭弹窗后都收起并移除', async () => {
    await setup('light');
    await js(`{ const live = new Map(); window.tipsListeners = () => [...live.values()].reduce((sum, count) => sum + count, 0);
      const key = (type) => type; for (const target of [document, window]) { const { addEventListener: add, removeEventListener: remove } = target;
        target.addEventListener = function (type, ...rest) { if (['keydown', 'resize'].includes(type)) live.set(key(type), (live.get(key(type)) || 0) + 1); return add.call(this, type, ...rest); };
        target.removeEventListener = function (type, ...rest) { if (['keydown', 'resize'].includes(type)) live.set(key(type), (live.get(key(type)) || 0) - 1); return remove.call(this, type, ...rest); }; } }
      __rendererModalBridge.openModal(() => tipsFixture.dialogs.createRowFilterRulesDialog({ headers: ['附言'], label: '条件', tooltip: '说明' })); void 0;`);
    await layout.settle();
    const base = await js('tipsListeners()');
    const shown = async (expected) => {
      await waitFor(`document.querySelectorAll('.title-tips-floating').length === ${expected ? 1 : 0}`, '说明显隐不符');
      assert.equal(await js('tipsListeners()') - base, expected ? 2 : 0);
    };
    await layout.hover('.title-tips-inline .title-tips-mark'); await shown(true);
    await layout.hover('.dialog-header'); await shown(false);
    await layout.hover('.title-tips-inline .title-tips-mark'); await shown(true);
    await layout.key('Down'); await shown(false);
    await layout.hover('.dialog-header'); await layout.hover('.title-tips-inline .title-tips-mark'); await shown(true);
    await js(`__rendererModalBridge.closeModal(tipsFixture.top()); void 0;`);
    await waitFor(`document.querySelectorAll('.title-tips-floating').length === 0`, '关闭后说明没有收起');
    assert.ok(await js('tipsListeners()') <= base);
    assert.deepEqual(await js('window.__testErrors'), []);
  });
};
