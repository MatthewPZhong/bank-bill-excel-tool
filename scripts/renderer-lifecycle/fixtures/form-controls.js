'use strict';

// 单选下拉框与单行文本框的公用外观（src/styles-gemini.css「公用表单控件」）：高度、圆角、字号、边线、箭头与聚焦 / 禁用 / 失效状态，
//   以及固定选项在各弹窗的给定宽度里放得下。真实工厂、宿主与生产样式；API 为内存替身，不读写真实数据。
// 字段清单取生产常量：最长的字段名才会暴露放不下的位置。
const { BANK_STATEMENT_FIELDS, BANK_STATEMENT_FIELDS_FOR_C3 } = require('../../../src/constants/bank-statement-fields');
const { BUSINESS_BILL_FIELDS, OPPONENT_BILL_FIELDS } = require('../../../src/constants/recon-id-fix-fields');
const { GATEWAY_BILL_FIELDS, CHANNEL_BILL_FIELDS } = require('../../../src/constants/gateway-bill-recon-fields');
const { GATEWAY_RECON_FIELDS } = require('../../../src/constants/gateway-recon-fields');

// 超过 18 个字符的字段名允许以省略号截断，其余字段名须完整显示
const LONG_FIELDS = [...new Set([...BANK_STATEMENT_FIELDS_FOR_C3, ...GATEWAY_BILL_FIELDS, ...GATEWAY_RECON_FIELDS])].filter((name) => name.length > 18);
const VARIANTS = [{ key: 'light', theme: 'light' }, { key: 'dark', theme: 'dark' }, { key: 'windows-font', theme: 'light', windowsFont: true }];

module.exports = async ({ js, load, reset, assert, test, layout }) => {
  const CONDITIONS = [{ field: 'CustomerRef', op: '非空值', value: '' }, { field: 'Currency', op: '开头为', value: 'US' }];
  const reconIdFixConfig = (rightField) => ({
    matchRules: { oneToOne: true, oneToMany: false, manyToOne: false }, billDateRange: { enabled: true, days: 999 },
    billTypes: [{ seq: 1, side: 'main', conditions: [{ field: 'BillDate', op: '非空值', value: '' }] }, { seq: 2, side: 'opp', conditions: [{ field: 'BillDate', op: '等于', value: '2' }] }],
    reconGroups: [{ leftTypeSeq: 1, rightTypeSeq: 2, fieldPairs: [{ leftField: 'Amount', rightField, locked: true }, { leftField: 'BillDate', rightField: 'BillDate' }] }],
    output: { mode: 'both', idEnabled: true, commonId: { source: 'main', suffix: 'A' } }
  });
  const SCENARIOS = [
    { key: 'c1', name: '提取 ReconId', category: 'extract-recon-id', config: { conditions: CONDITIONS, conditionsLogic: 'AND',
      extractByFeature: { enabled: true, searchFields: ['CustomerRef'], featureCode: 'AB', digitCount: '8', totalLength: '10' }, extractByOtherField: { field: 'Currency' } } },
    { key: 'c2', name: '银行对账单赋值自身', category: 'offset-bill-mark', config: { billTypes: [{ seq: 1, conditions: [{ field: 'FundType', op: '等于', value: 'outbound' }, { field: 'Currency', op: '等于', value: 'USD' }] }, { seq: 2, conditions: CONDITIONS }],
      reconFields: [{ seq: 1, leftType: 1, leftField: 'Currency', op: '等于', rightType: 2, rightField: 'Currency' }], markValue: { type: 1, field: 'Currency', value: 'X' } } },
    { key: 'c3', name: '网关对账单赋值银行对账单', category: 'gateway-recon-join', config: { conditions: CONDITIONS,
      reconFields: [{ seq: 1, gwField: 'Amount', bankField: 'Currency' }], assign: { gwField: 'Amount', bankField: 'Currency' }, extraFee: { enabled: true, amount: '-0.5' } } },
    { key: 'c4-business', name: '单据对账单修复', category: 'recon-id-fix', config: reconIdFixConfig('Amount') },
    { key: 'c4-gateway', name: '网关对账单修复', category: 'gateway-recon-id-fix', config: reconIdFixConfig('receiveAmount') }
  ];
  const waitFor = async (expression, message) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (await js(expression)) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail(message);
  };

  async function setup({ theme, windowsFont }) {
    await reset('<div id="modalRoot"></div>', { layout: { width: 1280, height: 860, theme, zoom: 1 } });
    if (windowsFont) await layout.useWindowsFont();
    await load('src/renderer/dialogs/toolbox.js');
    await load('src/renderer-dialogs.js');
    await js(`{
      const ok = value => async () => ({ status: 'ok', ...value });
      const channels = [{ id: 1, name: '通用', ownerLocation: '', isBuiltin: true }];
      window.controls = { rows: [], root: document.getElementById('modalRoot'), top() { return this.root.lastElementChild; } };
      const f = controls;
      const api = { app: { reportLog() {} }, channels: { list: ok({ channels }) }, scenarios: {
        list: async () => ({ status: 'ok', scenarios: structuredClone(f.rows) }),
        get: async id => ({ status: 'ok', scenario: structuredClone(f.rows.find(row => row.id === id)) }),
        getFundTypeEnum: ok({ values: ['outbound', 'outbound Fail'] }), getGatewayReconHeaders: ok({ values: ${JSON.stringify(GATEWAY_RECON_FIELDS)} }),
        getReconIdFixFields: ok({ businessBillFields: ${JSON.stringify(BUSINESS_BILL_FIELDS)}, opponentBillFields: ${JSON.stringify(OPPONENT_BILL_FIELDS)} }),
        getApplicableChannels: ok({ channelIds: [] })
      } };
      window.desktopApi = api;
      f.dialogs = window.__createTestRendererDialogs({ modalBridge: __rendererModalBridge, desktopApi: api, appConstants: {
        ...${JSON.stringify({ bankStatementFields: BANK_STATEMENT_FIELDS, bankStatementFieldsForC3: BANK_STATEMENT_FIELDS_FOR_C3,
        businessBillFields: BUSINESS_BILL_FIELDS, opponentBillFields: OPPONENT_BILL_FIELDS, gatewayBillFields: GATEWAY_BILL_FIELDS, channelBillFields: CHANNEL_BILL_FIELDS })} } });
      // 可见的单选下拉框与单行文本框，逐个与约定外观比较；返回不一致项。文本框里已有的内容须完整显示。
      f.inspect = () => {
        const token = name => { const probe = document.createElement('i'); probe.style.color = 'var(' + name + ')'; document.body.append(probe); const color = getComputedStyle(probe).color; probe.remove(); return color; };
        const pen = document.createElement('canvas').getContext('2d');
        const items = [...f.top().querySelectorAll('select:not([multiple]), input:not([type]), input[type=text], input[type=number], input[type=date]')]
          .filter(element => element.getClientRects().length && getComputedStyle(element).visibility === 'visible');
        const bad = [];
        for (const element of items) {
          const style = getComputedStyle(element), select = element.tagName === 'SELECT';
          const actual = { height: element.getBoundingClientRect().height, round: parseFloat(style.borderTopLeftRadius) >= 18, border: style.borderTopWidth + ' ' + style.borderTopStyle, borderColor: style.borderTopColor,
            font: style.fontSize, left: style.paddingLeft, right: style.paddingRight, opacity: style.opacity, arrow: style.backgroundImage !== 'none', appearance: style.appearance === 'none' };
          const expected = { height: 36, round: true, border: '1px solid', borderColor: token('--line'), font: '14px', left: '14px', right: select ? '36px' : '14px', opacity: '1', arrow: select, appearance: select };
          const wrong = Object.keys(expected).filter(key => select || key !== 'appearance').filter(key => actual[key] !== expected[key]).map(key => key + '=' + actual[key]);
          if (element.type === 'text' && element.value) {
            pen.font = style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
            const room = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
            if (pen.measureText(element.value).width > room + 1) wrong.push('放不下「' + element.value + '」' + room);
          }
          if (wrong.length) bad.push((element.dataset.role || element.dataset.multiField || element.className || element.type) + '：' + wrong.join('，'));
        }
        // 同一组里各行的同名控件左右对齐（值这一列有的行是下拉框、有的行是文本框）
        const columns = new Map();
        for (const element of items.filter(item => item.dataset.multiField)) {
          const key = element.dataset.multiField, row = element.closest('.scenario-config-multi-row'), rect = element.getBoundingClientRect();
          if (!row) continue;
          const group = columns.get(row.parentElement) || columns.set(row.parentElement, {}).get(row.parentElement), edges = [Math.round(rect.left), Math.round(rect.right)];
          if (group[key] && group[key].some((edge, index) => Math.abs(edge - edges[index]) > 1)) bad.push(key + ' 上下行没有对齐 ' + group[key] + ' / ' + edges);
          group[key] ??= edges;
        }
        bad.push(...f.outside());
        return { count: items.length, bad };
      };
      // 控件越出弹窗、单元格内容溢出到相邻列
      f.outside = () => {
        const card = f.top().querySelector('.modal-card').getBoundingClientRect(), bad = [];
        for (const element of f.top().querySelectorAll('select, input')) { const rect = element.getBoundingClientRect(); if (rect.width && (rect.left < card.left || rect.right > card.right)) bad.push(element.className + ' 超出弹窗'); }
        for (const cell of f.top().querySelectorAll('td')) if (cell.scrollWidth > cell.clientWidth + 1) bad.push('第 ' + (cell.cellIndex + 1) + ' 列内容溢出：' + cell.textContent.trim().slice(0, 40));
        return bad;
      };
    } void 0;`);
  }
  async function openScenario({ name, category, config }) {
    await js(`controls.rows = [${JSON.stringify({ id: 7, category, name, priority: 1, enabled: true, isBuiltin: false, channelId: 1, displayIndex: 1, config })}];
      __rendererModalBridge.openModal(() => controls.manager = controls.dialogs.createScenariosManagerDialog([${JSON.stringify(category)}])); void 0;`);
    await waitFor(`Boolean(controls.manager.querySelector('[data-row-action="manage"]'))`, `${name}：场景行没有出现`);
    await js(`controls.manager.querySelector('[data-row-action="manage"]').click(); void 0;`);
    await waitFor('controls.top() !== controls.manager', `${name}：配置弹窗没有打开`);
  }
  async function check(key, variant, atLeast) {
    await layout.settle();
    const result = await js('controls.inspect()');
    await layout.evidence(`form-controls-${key}-${variant.key}`, result);
    assert.deepEqual(result.bad, []);
    assert.ok(result.count >= atLeast, `只检查到 ${result.count} 个控件`);
    // 生产最小窗口与放大后的窄窗口：控件不越界；最小窗口下选项仍完整显示
    for (const [width, height, zoom] of [[1080, 760, 1], [1080, 760, 1.25], [1080, 760, 1.5]]) {
      await layout.resize(width, height, zoom);
      if (zoom === 1) assert.deepEqual(await layout.unfitOptions('.modal-overlay:last-child select', LONG_FIELDS), []);
      else if (variant.windowsFont) await layout.evidence(`form-controls-${key}-${variant.key}-${zoom * 100}`);
      assert.deepEqual(await js('controls.outside()'), [], `窗口 ${width}、缩放 ${zoom * 100}%`);
    }
  }

  for (const variant of VARIANTS) {
    const { theme } = variant;
    for (const scenario of SCENARIOS) await test(`公用表单控件（${variant.key}）：${scenario.name}的下拉框与文本框外观一致、选项不截断`, async () => {
      await setup(variant);
      await openScenario(scenario);
      await check(scenario.key, variant, 6);
    });

    await test(`公用表单控件（${variant.key}）：没有专用样式类的弹窗也用同一外观`, async () => {
      const open = async (key, expression, atLeast) => {
        await setup(variant);
        await js(`__rendererModalBridge.openModal(() => controls.dialogs.${expression}); void 0;`);
        await check(key, variant, atLeast);
      };
      await open('category', 'createScenarioCategorySelectDialog()', 1);
      await open('delete-range', `createLinkedTableDeleteRangeDialog({ tableKey: 'gateway-bill' })`, 3);
      await open('migration', `createAccountMappingMigrationDialog({ rows: [{ bankAccountId: '9001', clearingAccountId: '700100001', currency: 'USD' }, { bankAccountId: 'NL00TEST01234567890123456789012345', clearingAccountId: 'NL00TEST09876543210987654321098765', currency: 'EUR' }], templates: [{ id: 1, name: '模板 A' }] })`, 1);
    });

    if (!variant.windowsFont) await test(`公用表单控件（${theme}）：聚焦、禁用、失效三种状态，补全提示层保持透明`, async () => {
      await setup(variant);
      await js(`{ const overlay = document.createElement('div'); overlay.className = 'modal-overlay';
        overlay.innerHTML = '<div class="modal-card" style="padding:24px;display:grid;gap:12px">' + ['', 'mapping-select', 'mapping-text-input', 'scenario-config-input', 'vcc-fin-op-input', 'table-file-input'].map(name =>
          '<div style="display:flex;gap:12px"><select class="' + name + '"><option>选项</option></select><select class="' + name + '" disabled><option>选项</option></select><select class="' + name + ' is-stale"><option>选项</option></select>'
          + '<input type="text" class="' + (name === '' || name === 'mapping-select' ? 'form-text-input' : name) + '" value="文本" disabled></div>').join('')
          + '<div class="account-mapping-clearing-shell"><input class="mapping-text-input enum-ghost-input" value="7002" disabled><input class="mapping-text-input enum-active-input" value="70"></div></div>';
        controls.root.append(overlay); } void 0;`);
      // 与其他界面用例并行时窗口焦点可能被抢走，:focus 随之失效：拿回焦点后再取样
      for (let attempt = 0; attempt < 50 && !await js('document.hasFocus()'); attempt += 1) await layout.key('Shift');
      const states = await js(`(() => {
        const look = element => { const style = getComputedStyle(element); return [style.borderTopColor, style.color, style.backgroundColor, style.opacity, style.cursor].join('|'); };
        const token = name => { const probe = document.createElement('i'); probe.style.color = 'var(' + name + ')'; document.body.append(probe); const color = getComputedStyle(probe).color; probe.remove(); return color; };
        const rows = [...controls.top().querySelectorAll('.modal-card > div:not(.account-mapping-clearing-shell)')];
        const unique = index => [...new Set(rows.map(row => look(row.children[index])))];
        const focus = [...new Set(rows.map(row => { row.children[0].focus(); const style = getComputedStyle(row.children[0]); const seen = style.borderTopColor + '|' + (style.boxShadow !== 'none' || style.outlineStyle !== 'none'); row.children[0].blur(); return seen; }))];
        const ghost = getComputedStyle(controls.top().querySelector('.enum-ghost-input'));
        return { ghost: [ghost.backgroundColor, ghost.borderTopColor, ghost.color === token('--dim')], normal: unique(0), disabled: [...new Set([...unique(1), ...unique(3)])], stale: unique(2), focus, danger: token('--danger') };
      })()`);
      await layout.evidence(`form-controls-states-${theme}`, states);
      for (const name of ['normal', 'disabled', 'stale', 'focus']) assert.equal(states[name].length, 1, `${name}：${JSON.stringify(states[name])}`);
      assert.equal(new Set([states.normal[0], states.disabled[0], states.stale[0]]).size, 3);
      assert.deepEqual(states.stale[0].split('|').slice(0, 2), [states.danger, states.danger]);
      assert.deepEqual(states.disabled[0].split('|').slice(3), ['1', 'not-allowed']);
      assert.ok(states.focus[0].endsWith('|true'), '聚焦时应有可见的外圈');
      // 清结算账号的行内补全：灰字层垫在输入框下面，虽是 disabled 也不能套用禁用底色
      assert.deepEqual(states.ghost, ['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)', true]);
    });
  }

  await test('不跟随公用外观的下拉框：主面板仍为 48px 高，箭头与多选下拉的「▾」都和「渠道」同一位置', async () => {
    const index = require('node:fs').readFileSync(require('node:path').resolve(__dirname, '../../../index.html'), 'utf8');
    await reset('<div id="modalRoot"></div><main></main>', { layout: { width: 1280, height: 860, theme: 'light', zoom: 1 } });
    const result = await js(`(() => {
      const main = document.querySelector('main'), page = new DOMParser().parseFromString(${JSON.stringify(index)}, 'text/html');
      // 主面板用 index.html 的真实区块，各模块自己的覆盖规则才会生效
      const panels = [...page.querySelectorAll('.main-panel-select-control')].map(select => { const section = select.closest('section'); section.hidden = false; main.append(section); return select; });
      const look = element => { const style = getComputedStyle(element); return [style.backgroundPosition, style.backgroundImage === 'none' ? '无箭头' : '有箭头'].join(' '); };
      const channel = document.createElement('select'); main.append(channel);
      const buttons = ['new-account-panel', 'big-account-manager-card', 'builtin-fixed-channel-manage-card', 'toolbox-split-picker-card'].map(name => {
        const box = document.createElement('div'); box.className = name; box.innerHTML = '<button type="button" class="new-account-currency-dropdown-btn" style="width:200px">选项</button>'; main.append(box);
        const style = getComputedStyle(box.firstChild, '::after'); return [style.content, style.right, style.width, style.textAlign, Math.abs(parseFloat(style.top) * 2 - box.firstChild.clientHeight) <= 1].join(' ');
      });
      return { count: panels.length, height: [...new Set(panels.map(select => getComputedStyle(select).height))], arrow: [...new Set(panels.map(look))], channel: look(channel), buttons: [...new Set(buttons)] };
    })()`);
    assert.deepEqual(result, { count: 7, height: ['48px'], arrow: ['right 12px 50% 有箭头'], channel: 'right 12px 50% 有箭头', buttons: ['"▾" 12px 12px center true'] });
  });
};
