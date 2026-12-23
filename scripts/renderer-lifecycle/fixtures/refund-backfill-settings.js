'use strict';

const { BANK_STATEMENT_FIELDS } = require('../../../src/constants/bank-statement-fields');
const { REFUND_BACKFILL_FIELD_MAP } = require('../../../src/constants/refund-backfill-fields');

// v3.2.27：「中台退款订单回填 →【管理】」=「退款订单回填设置」弹窗。
// v3.2.28：精准命中设置「根据特征值匹配」+「匹配特征值管理」「特征值匹配规则」两个子弹窗。
// 真实场景工厂、宿主与生产样式；场景 API 为内存替身，不读写真实数据库。
module.exports = async ({ js, load, reset, assert, test, layout }) => {
  const tick = () => js('new Promise(resolve=>setTimeout(resolve,10))');
  const REFUND_CONFIG = {
    funcCategory: 'platform-order',
    subCategory: 'refund-order-backfill',
    roundPhase: 5,
    bankPaymentSerialFuzzyMatchEnabled: false
  };

  // failUpdates：依次让后续 update 失败（apply=true 表示库已写、只是回包失败）；failGets：之后几次 get 失败；
  //   holdChannels：setApplicableChannels 挂起，rf.release() 放行（模拟保存进行中）。
  async function setup({ refundConfig = REFUND_CONFIG, layoutOptions = null, bankStatementFields = ['CustomerRef', 'Currency'] } = {}) {
    await reset('<div id="modalRoot"></div>', layoutOptions ? { layout: layoutOptions } : undefined);
    await load('src/renderer/dialogs/toolbox.js');
    await load('src/renderer-dialogs.js');
    await js(`try {
      window.rf = {
        calls: [],
        logs: [],
        failUpdates: [],
        failGets: 0,
        holdChannels: false,
        release: null,
        rows: [
          { id: 21, category: 'builtin-fixed', name: '中台退款订单回填', priority: 0, enabled: false, isBuiltin: true,
            channelId: 1, displayIndex: 1, config: ${JSON.stringify(refundConfig)} },
          { id: 22, category: 'builtin-fixed', name: 'Ach Return', priority: 0, enabled: true, isBuiltin: true,
            channelId: 1, displayIndex: 2, config: { funcCategory: 'fund-nature-check', subCategory: 'ach-return', roundPhase: 4 } }
        ],
        channels: [{ id: 1, name: '通用', ownerLocation: '', isBuiltin: true }, { id: 2, name: 'JPM', ownerLocation: 'US', isBuiltin: false }],
        root: document.getElementById('modalRoot'),
        top() { return this.root.lastElementChild; },
        invoke(name, args, result) { this.calls.push({ name, args: structuredClone(args) }); return Promise.resolve(result); },
        writes() { return this.calls.filter(call => call.name === 'update' || call.name === 'setApplicableChannels'); },
        updates() { return this.calls.filter(call => call.name === 'update').map(call => call.args); },
        manage(id) { this.manager.querySelector('tr[data-id="' + id + '"] [data-row-action="manage"]').click(); },
        q(selector) { return this.top().querySelector(selector); },
        all(selector) { return Array.from(this.top().querySelectorAll(selector)); },
        set(selector, value, type = 'input') { const el = this.q(selector); el.value = value; el.dispatchEvent(new Event(type, { bubbles: true })); },
        check(selector, checked) { const el = this.q(selector); el.checked = checked; el.dispatchEvent(new Event('change', { bubbles: true })); },
        click(selector) { this.q(selector).click(); },
        title() { const t = this.q('.dialog-title, [data-role="manager-title"]'); return t ? t.childNodes[0].textContent.trim() : null; },
        alert() { const m = this.top().querySelector('.alert-message'); return m ? m.innerHTML.split('<br>').map(s => s.trim()) : null; },
        closeAlert() { this.top().querySelector('.dialog-actions button').click(); },
        row(id) { return this.rows.find(row => row.id === id); }
      };
      const f = rf;
      const api = { scenarios: {
        list: () => f.invoke('list', [], { status: 'ok', scenarios: structuredClone(f.rows) }),
        get: id => {
          if (f.failGets > 0) { f.failGets -= 1; return f.invoke('get', [id], { status: 'failed', message: '读取失败' }); }
          return f.invoke('get', [id], { status: 'ok', scenario: structuredClone(f.rows.find(row => row.id === id)) });
        },
        update: (id, fields) => {
          const failure = f.failUpdates.shift();
          if (!failure || failure.apply) Object.assign(f.rows.find(row => row.id === id), structuredClone(fields));
          return f.invoke('update', [id, fields], failure ? { status: 'failed', message: failure.message || '写入失败' } : { status: 'ok', id });
        },
        setApplicableChannels: (id, ids) => {
          const result = { status: 'ok', scenarioId: id, channelIds: ids };
          if (!f.holdChannels) return f.invoke('setApplicableChannels', [id, ids], result);
          f.calls.push({ name: 'setApplicableChannels', args: structuredClone([id, ids]) });
          return new Promise(resolve => { f.release = () => resolve(result); });
        },
        getApplicableChannels: id => f.invoke('getApplicableChannels', [id], { status: 'ok', channelIds: [] }),
        toggleEnabled: (id, enabled) => f.invoke('toggleEnabled', [id, enabled], { status: 'ok', id, enabled }),
        getFundTypeEnum: async () => ({ status: 'ok', values: [] }), getGatewayReconHeaders: async () => ({ status: 'ok', values: [] })
      }, channels: {
        list: () => f.invoke('channelList', [], { status: 'ok', channels: structuredClone(f.channels) })
      }, app: { reportLog(entry) { f.logs.push(entry); } } };
      window.desktopApi = api;
      f.dialogs = window.__createTestRendererDialogs({ modalBridge: __rendererModalBridge, desktopApi: api,
        appConstants: { bankStatementFields: ${JSON.stringify(bankStatementFields)} } });
      const opened = __rendererModalBridge.openModal(() => {
        f.manager = f.dialogs.createScenariosManagerDialog(['builtin-fixed']);
        return f.manager;
      });
      f.managerHandle = opened.handle;
    } catch (error) { window.fixtureSetupError = error.stack || String(error); } void 0;`);
    assert.equal(await js('window.fixtureSetupError || null'), null);
    await tick();
    await tick();
  }

  // 等点击打开的弹窗到顶层再往下走：只固定等几个 tick 时，机器有负载下生产样式用例偶发在弹窗打开前就断言。
  //   最多约 2 秒；没有打开（如被拦下）时照常往下走，由各用例自己断言。
  async function waitForTopChange() {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (await js('rf.top() !== rf.beforeTop')) return;
      await tick();
    }
  }

  async function openManage(id) {
    await js(`rf.beforeTop = rf.top(); rf.manage(${id}); void 0`);
    await waitForTopChange();
    await tick();
    await tick();
    await tick();
  }

  await test('退款订单回填设置：标题、默认 21 天、日期差额边界与模糊匹配勾选框同一行（生产样式）', async () => {
    await reset();
    await setup({ layoutOptions: { width: 1080, height: 760, theme: 'light' } });
    await openManage(21);
    await layout.settle();
    const state = await js(`(() => {
      const card = rf.q('.builtin-fixed-channel-manage-card');
      const row = rf.q('[data-role="refund-fuzzy-row"]');
      const group = rf.q('.builtin-fixed-refund-tolerance-group');
      const check = rf.q('input[data-field="bank-payment-serial-fuzzy-enabled"]').closest('label');
      const input = rf.q('input[data-field="refund-s4-tolerance-days"]');
      const g = group.getBoundingClientRect();
      const c = check.getBoundingClientRect();
      const r = card.getBoundingClientRect();
      const visible = element => { const rect = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)); };
      return {
        title: rf.q('[data-role="manager-title"]').textContent,
        rowHidden: row.hidden,
        value: input.value,
        label: group.textContent.replace(/\\s+/g, ' ').trim(),
        sameLine: Math.abs((g.top + g.bottom) / 2 - (c.top + c.bottom) / 2) <= 2,
        toleranceLeftOfCheck: g.right <= c.left,
        rowNoOverflow: row.scrollWidth <= row.clientWidth + 1,
        cardFits: r.left >= -1 && r.top >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1,
        inputVisible: visible(input),
        checkVisible: visible(check),
        errorHidden: rf.q('[data-role="refund-s4-tolerance-error"]').hidden,
        saveEnabled: !rf.q('[data-action="save"]').disabled
      };
    })()`);
    await layout.evidence('refund-backfill-settings-light', { state });
    assert.deepEqual(state, {
      title: '退款订单回填设置',
      rowHidden: false,
      value: '21',
      label: '银行 BillDate 比退款 valueDate日期差额边界 天',
      sameLine: true,
      toleranceLeftOfCheck: true,
      rowNoOverflow: true,
      cardFits: true,
      inputVisible: true,
      checkVisible: true,
      errorHidden: true,
      saveEnabled: true
    });
  });

  await test('退款订单回填设置：非法天数不发任何保存请求，弹窗内提示并保留输入', async () => {
    await reset();
    await setup();
    await openManage(21);
    for (const bad of ['', '1000', '1.5', '-1', '1e2']) {
      await js(`(() => { const input = rf.q('input[data-field="refund-s4-tolerance-days"]'); input.value = ${JSON.stringify(bad)};
        input.dispatchEvent(new Event('input', { bubbles: true })); rf.q('[data-action="save"]').click(); })()`);
      await tick();
      const state = await js(`({
        writes: rf.writes().length,
        error: rf.q('[data-role="refund-s4-tolerance-error"]').hidden ? null : rf.q('[data-role="refund-s4-tolerance-error"]').textContent,
        stillOpen: !!rf.q('[data-role="refund-fuzzy-row"]'),
        draft: rf.q('input[data-field="refund-s4-tolerance-days"]').value,
        title: rf.q('[data-role="manager-title"]').textContent
      })`);
      assert.deepEqual(state, { writes: 0, error: '日期差额边界必须是 0–999 的整数', stillOpen: true, draft: bad, title: '退款订单回填设置' }, `输入 ${JSON.stringify(bad)}`);
    }
    // 修改输入即清除提示；改输入本身不落库。
    await js(`(() => { const input = rf.q('input[data-field="refund-s4-tolerance-days"]'); input.value = '30';
      input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    assert.deepEqual(await js(`({ errorHidden: rf.q('[data-role="refund-s4-tolerance-error"]').hidden, writes: rf.writes().length })`),
      { errorHidden: true, writes: 0 });
  });

  await test('退款订单回填设置：点【保存】才落库，天数与模糊匹配开关同次浅合并写入', async () => {
    await reset();
    await setup();
    await openManage(21);
    await js(`(() => { const input = rf.q('input[data-field="refund-s4-tolerance-days"]'); input.value = '0';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      rf.q('input[data-field="bank-payment-serial-fuzzy-enabled"]').checked = true; })()`);
    assert.equal(await js('rf.writes().length'), 0, '保存前不写库');
    await js(`rf.q('[data-action="save"]').click()`);
    await tick();
    await tick();
    const update = await js(`rf.calls.find(call => call.name === 'update')`);
    // v3.2.28：同一次浅合并写入「根据特征值匹配」勾选状态（未勾选 = false）
    assert.deepEqual(update.args, [21, {
      priority: 0,
      config: { ...REFUND_CONFIG, bankPaymentSerialFuzzyMatchEnabled: true, s4ToleranceDays: 0, featureValueMatchEnabled: false }
    }]);
    assert.deepEqual(await js(`rf.calls.filter(call => call.name === 'setApplicableChannels').map(call => call.args)`), [[21, []]]);
    // 保存后回到场景管理；再次打开显示已保存的 0。
    await openManage(21);
    assert.equal(await js(`rf.q('input[data-field="refund-s4-tolerance-days"]').value`), '0');
  });

  await test('退款订单回填设置：已存合法天数原样回显，无效存储值回显默认 21', async () => {
    for (const [stored, shown] of [[45, '45'], [999, '999'], ['abc', '21'], [1000, '21'], [2.5, '21']]) {
      await reset();
      await setup({ refundConfig: { ...REFUND_CONFIG, s4ToleranceDays: stored } });
      await openManage(21);
      assert.equal(await js(`rf.q('input[data-field="refund-s4-tolerance-days"]').value`), shown, `存储值 ${JSON.stringify(stored)}`);
    }
  });

  await test('其他自带场景：标题仍为「请选择适用的银行渠道」，不显示也不写日期差额边界与精准命中设置', async () => {
    await reset();
    await setup();
    await openManage(22);
    assert.deepEqual(await js(`({
      title: rf.q('[data-role="manager-title"]').textContent,
      rowHidden: rf.q('[data-role="refund-fuzzy-row"]').hidden,
      preciseHidden: rf.q('[data-role="refund-precise-section"]').hidden
    })`), { title: '请选择适用的银行渠道', rowHidden: true, preciseHidden: true });
    await js(`rf.q('[data-action="save"]').click()`);
    await tick();
    await tick();
    const update = await js(`rf.calls.find(call => call.name === 'update')`);
    assert.deepEqual(update.args, [22, { priority: 0 }]);
  });

  // ==================== v3.2.28 精准命中设置 · 根据特征值匹配 ====================
  const PARTIAL_FEATURE = {
    id: '1', name: '参考号', sourceField: 'Payment Detail', separator: 'partial',
    length: null, letterPrefixCount: null, digitsOnly: false, sample: 'XXXXABC123', partialStart: 5
  };
  const SPLIT_FEATURE = {
    id: '2', name: '流水号', sourceField: 'Extra Information', separator: 'space',
    length: 10, letterPrefixCount: 2, digitsOnly: true, sample: 'FT24123456', partialStart: null
  };
  const RULE = { depositField: 'CustomerRef', operator: '包含', featureValueId: '1' };
  const fullFields = { bankStatementFields: BANK_STATEMENT_FIELDS };

  async function openChild(action) {
    await js(`rf.beforeTop = rf.top(); rf.click('[data-action="${action}"]'); void 0`);
    await waitForTopChange();
    await tick();
    await tick();
  }
  async function enableFeatureMatch() {
    await js(`rf.check('input[data-field="refund-feature-match-enabled"]', true)`);
  }
  async function saveTop() {
    await js(`rf.click('[data-action="save"]')`);
    await tick();
    await tick();
    await tick();
  }
  // 截图前等合成器出帧（同其他 fixture：settle 后再等 250ms），否则可能截到打开子弹窗之前的旧画面
  async function paint() {
    await layout.settle();
    await js('new Promise((resolve) => setTimeout(resolve, 250))');
  }

  await test('精准命中设置：仅退款场景显示，勾选后右侧出现【管理】【匹配规则】（管理在左），卡片内不溢出（生产样式）', async () => {
    await reset();
    await setup({ layoutOptions: { width: 1080, height: 760, theme: 'light' } });
    await openManage(21);
    await layout.settle();
    assert.deepEqual(await js(`({
      sectionHidden: rf.q('[data-role="refund-precise-section"]').hidden,
      title: rf.q('.builtin-fixed-refund-precise-title').textContent,
      label: rf.q('input[data-field="refund-feature-match-enabled"]').closest('label').textContent.trim(),
      checked: rf.q('input[data-field="refund-feature-match-enabled"]').checked,
      actionsDisplay: getComputedStyle(rf.q('[data-role="refund-feature-actions"]')).display
    })`), { sectionHidden: false, title: '精准命中设置', label: '根据特征值匹配', checked: false, actionsDisplay: 'none' });
    await enableFeatureMatch();
    await layout.settle();
    const state = await js(`(() => {
      const card = rf.q('.builtin-fixed-channel-manage-card').getBoundingClientRect();
      const section = rf.q('[data-role="refund-precise-section"]').getBoundingClientRect();
      const fuzzy = rf.q('[data-role="refund-fuzzy-row"]').getBoundingClientRect();
      const label = rf.q('input[data-field="refund-feature-match-enabled"]').closest('label').getBoundingClientRect();
      const manageButton = rf.q('[data-action="refund-feature-manage"]');
      const ruleButton = rf.q('[data-action="refund-feature-rule"]');
      const m = manageButton.getBoundingClientRect();
      const r = ruleButton.getBoundingClientRect();
      const mid = rect => (rect.top + rect.bottom) / 2;
      const visible = element => { const rect = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)); };
      return {
        buttons: [manageButton.textContent, ruleButton.textContent],
        manageLeftOfRule: m.right <= r.left,
        buttonsRightOfLabel: label.right <= m.left,
        sameLine: Math.abs(mid(m) - mid(label)) <= 2 && Math.abs(mid(m) - mid(r)) <= 1,
        belowFuzzyRow: section.top >= fuzzy.bottom,
        sectionInsideCard: section.left >= card.left && section.right <= card.right,
        cardFits: card.left >= -1 && card.top >= -1 && card.right <= innerWidth + 1 && card.bottom <= innerHeight + 1,
        manageVisible: visible(manageButton),
        ruleVisible: visible(ruleButton)
      };
    })()`);
    await paint();
    await layout.evidence('refund-precise-settings-light', { state });
    assert.deepEqual(state, {
      buttons: ['管理', '匹配规则'],
      manageLeftOfRule: true,
      buttonsRightOfLabel: true,
      sameLine: true,
      belowFuzzyRow: true,
      sectionInsideCard: true,
      cardFits: true,
      manageVisible: true,
      ruleVisible: true
    });
    // 取消勾选即隐藏两个按钮；改勾选本身不落库
    await js(`rf.check('input[data-field="refund-feature-match-enabled"]', false)`);
    assert.deepEqual(await js(`({ hidden: rf.q('[data-role="refund-feature-actions"]').hidden, writes: rf.writes().length })`),
      { hidden: true, writes: 0 });
  });

  await test('精准命中设置：已存勾选回显并显示两个按钮；老配置无此键视为未勾选', async () => {
    await reset();
    await setup({ refundConfig: { ...REFUND_CONFIG, featureValueMatchEnabled: true, featureValues: [PARTIAL_FEATURE], featureValueMatchRule: RULE } });
    await openManage(21);
    assert.deepEqual(await js(`({ checked: rf.q('input[data-field="refund-feature-match-enabled"]').checked,
      actionsHidden: rf.q('[data-role="refund-feature-actions"]').hidden })`), { checked: true, actionsHidden: false });
    await reset();
    await setup();
    await openManage(21);
    assert.deepEqual(await js(`({ checked: rf.q('input[data-field="refund-feature-match-enabled"]').checked,
      actionsHidden: rf.q('[data-role="refund-feature-actions"]').hidden })`), { checked: false, actionsHidden: true });
  });

  await test('匹配特征值管理：分隔符多「取筛选字段的部分值作为特征值」；选中后隐藏三项条件，起始位行左缘对齐分隔符下拉框，样例预览（生产样式）', async () => {
    await reset();
    await setup({ ...fullFields, layoutOptions: { width: 1080, height: 760, theme: 'light' } });
    await openManage(21);
    await enableFeatureMatch();
    await openChild('refund-feature-manage');
    await layout.settle();
    assert.deepEqual(await js(`({
      title: rf.title(),
      toolbar: rf.all('.feature-filter-toolbar > *').map(el => el.textContent.trim()),
      bodyHidden: rf.q('.feature-filter-body').hidden,
      nameFocused: document.activeElement === rf.q('#refund-fv-name'),
      sources: rf.all('#refund-fv-source option').map(o => o.value),
      separators: rf.all('#refund-fv-separator option').map(o => o.textContent)
    })`), {
      title: '匹配特征值管理',
      toolbar: ['新增', '特征值', '', '删除'],
      bodyHidden: false,
      nameFocused: true,
      sources: ['', ...BANK_STATEMENT_FIELDS],
      separators: ['不拆分（整格匹配）', '空格', '/', ',', '.', '\\', '-', '_', '$', '取筛选字段的部分值作为特征值']
    });
    await js(`rf.click('[data-action="add"]')`);
    await layout.settle();
    const splitLeft = await js(`rf.q('#refund-fv-separator').getBoundingClientRect().left`);
    await js(`rf.set('#refund-fv-separator', 'partial', 'change')`);
    await js(`rf.set('#refund-fv-sample', 'ABCDEF')`);
    await js(`rf.set('#refund-fv-partial-start', '3')`);
    await layout.settle();
    const state = await js(`(() => {
      const separator = rf.q('#refund-fv-separator').getBoundingClientRect();
      const row = rf.q('[data-role="partial-row"]');
      const rowRect = row.getBoundingClientRect();
      const texts = Array.from(row.querySelectorAll('.refund-fv-partial-text'));
      const start = rf.q('#refund-fv-partial-start').getBoundingClientRect();
      const card = rf.q('.refund-fv-manager-card').getBoundingClientRect();
      const fontSize = parseFloat(getComputedStyle(row).fontSize);
      const gap = texts[2].getBoundingClientRect().left - texts[1].getBoundingClientRect().right;
      return {
        rowHidden: row.hidden,
        rowText: row.textContent.replace(/\\s+/g, ' ').trim(),
        conditionsHidden: rf.all('[data-role="condition"]').map(el => getComputedStyle(el).display),
        separatorLeft: separator.left,
        rowLeftAligned: Math.abs(rowRect.left - separator.left) <= 1,
        rowBelowSeparator: rowRect.top >= separator.bottom,
        startWidth: Math.round(start.width),
        sampleGapIsThreeChars: Math.abs(gap - 3 * fontSize) <= 1,
        preview: rf.q('[data-role="partial-preview"]').textContent,
        sameLine: Math.abs(texts[2].getBoundingClientRect().top - texts[0].getBoundingClientRect().top) <= 1,
        rowNoOverflow: row.scrollWidth <= row.clientWidth + 1,
        cardFits: card.left >= -1 && card.top >= -1 && card.right <= innerWidth + 1 && card.bottom <= innerHeight + 1,
        derivedUntouched: [rf.q('#refund-fv-length').value, rf.q('#refund-fv-prefix').value]
      };
    })()`);
    await paint();
    await layout.evidence('refund-feature-value-manager-partial-light', { state });
    assert.deepEqual(state, {
      rowHidden: false,
      rowText: '选取从左往右数第 位开始往后的值作为特征值 选取特征值样例 CDEF',
      conditionsHidden: ['none', 'none', 'none', 'none', 'none', 'none'],
      separatorLeft: splitLeft,
      rowLeftAligned: true,
      rowBelowSeparator: true,
      startWidth: 64,
      sampleGapIsThreeChars: true,
      preview: 'CDEF',
      sameLine: true,
      rowNoOverflow: true,
      cardFits: true,
      derivedUntouched: ['', '']
    });
    // 起始位超出样例长度 → 「（取不到值）」；起始位为空或无效 → 不显示
    for (const [value, preview] of [['6', 'F'], ['7', '（取不到值）'], ['', ''], ['0', ''], ['abc', '']]) {
      await js(`rf.set('#refund-fv-partial-start', ${JSON.stringify(value)})`);
      assert.equal(await js(`rf.q('[data-role="partial-preview"]').textContent`), preview, `起始位 ${JSON.stringify(value)}`);
    }
    // 切回拆分模式：三项条件恢复显示，起始位行隐藏；输入特征值按网银账单口径反推条件
    await js(`rf.set('#refund-fv-separator', 'space', 'change')`);
    await js(`rf.set('#refund-fv-sample', 'FT24123456')`);
    assert.deepEqual(await js(`({
      rowHidden: rf.q('[data-role="partial-row"]').hidden,
      conditions: rf.all('[data-role="condition"]').map(el => getComputedStyle(el).display !== 'none'),
      derived: [rf.q('#refund-fv-length').value, rf.q('#refund-fv-prefix').value, rf.q('.feature-filter-digits').checked]
    })`), { rowHidden: true, conditions: [true, true, true, true, true, true], derived: ['10', '2', true] });
    assert.equal(await js('rf.writes().length'), 0);
  });

  await test('匹配特征值管理：【保存】即落库（只传 config、浅合并），关闭后回到退款订单回填设置', async () => {
    await reset();
    await setup(fullFields);
    await openManage(21);
    await enableFeatureMatch();
    await openChild('refund-feature-manage');
    await js(`(() => { rf.click('[data-action="add"]'); rf.set('#refund-fv-name', '参考号'); rf.set('#refund-fv-source', 'Payment Detail', 'change');
      rf.set('#refund-fv-separator', 'partial', 'change'); rf.set('#refund-fv-sample', 'XXXXABC123'); rf.set('#refund-fv-partial-start', '5'); })()`);
    await saveTop();
    assert.deepEqual(await js('rf.updates()'), [[21, { config: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE] } }]]);
    assert.equal(await js('rf.title()'), '退款订单回填设置', '关闭后回到退款订单回填设置');
    // 再次打开：默认选中第一个并回显；未改动直接【保存】不写库
    await openChild('refund-feature-manage');
    assert.deepEqual(await js(`({ pick: rf.q('#refund-fv-pick').value, name: rf.q('#refund-fv-name').value,
      separator: rf.q('#refund-fv-separator').value, start: rf.q('#refund-fv-partial-start').value,
      rowHidden: rf.q('[data-role="partial-row"]').hidden, preview: rf.q('[data-role="partial-preview"]').textContent })`),
    { pick: '0', name: '参考号', separator: 'partial', start: '5', rowHidden: false, preview: 'ABC123' });
    await saveTop();
    assert.equal(await js('rf.updates().length'), 1, '未改动不写库');
    assert.equal(await js('rf.title()'), '退款订单回填设置');
    // 新增拆分模式特征值：id 递增，已有特征值原样保留
    await openChild('refund-feature-manage');
    await js(`(() => { rf.click('[data-action="add"]'); rf.set('#refund-fv-name', '流水号'); rf.set('#refund-fv-source', 'Extra Information', 'change');
      rf.set('#refund-fv-separator', 'space', 'change'); rf.set('#refund-fv-sample', 'FT24123456'); })()`);
    await saveTop();
    assert.deepEqual(await js('rf.updates()[1]'), [21, { config: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE, SPLIT_FEATURE] } }]);
  });

  // v3.2.35：没有特征值时不用再点【新增】
  await test('匹配特征值管理：没有特征值时打开即为新增，什么都没填【保存】只关闭；填了照常校验并保存；删掉最后一个后同样回到新增', async () => {
    await reset();
    await setup(fullFields);
    await openManage(21);
    await enableFeatureMatch();
    const blank = `({ pick: rf.q('#refund-fv-pick').value, bodyHidden: rf.q('.feature-filter-body').hidden, name: rf.q('#refund-fv-name').value, source: rf.q('#refund-fv-source').value,
      separator: rf.q('#refund-fv-separator').value, sample: rf.q('#refund-fv-sample').value, partialHidden: rf.q('[data-role="partial-row"]').hidden,
      focused: document.activeElement === rf.q('#refund-fv-name') })`;
    const blankState = { pick: '', bodyHidden: false, name: '', source: '', separator: 'space', sample: '', partialHidden: true, focused: true };
    await openChild('refund-feature-manage');
    assert.deepEqual(await js(blank), blankState);
    await saveTop();
    assert.deepEqual(await js(`({ alert: rf.alert(), title: rf.title(), writes: rf.writes().length })`), { alert: null, title: '退款订单回填设置', writes: 0 }, '没填直接关闭');
    // 手动点【新增】后空着保存：照旧提示必填
    await openChild('refund-feature-manage');
    await js(`rf.click('[data-action="add"]')`);
    await saveTop();
    assert.ok((await js('rf.alert()')).join().includes('请输入特征值名'));
    await js('rf.closeAlert()');
    await tick();
    await js(`rf.click('[data-action="cancel"]')`);
    await tick();
    // 不点【新增】直接填写并保存
    await openChild('refund-feature-manage');
    await js(`rf.set('#refund-fv-name', '参考号')`);
    await saveTop();
    assert.ok((await js('rf.alert()')).join().includes('请选择筛选字段'));
    await js('rf.closeAlert()');
    await tick();
    await js(`(() => { rf.set('#refund-fv-source', 'Payment Detail', 'change'); rf.set('#refund-fv-separator', 'partial', 'change');
      rf.set('#refund-fv-sample', 'XXXXABC123'); rf.set('#refund-fv-partial-start', '5'); })()`);
    await saveTop();
    assert.deepEqual(await js('rf.updates()'), [[21, { config: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE] } }]]);
    // 删掉最后一个：弹窗不关，直接回到新增
    await openChild('refund-feature-manage');
    assert.equal(await js(`rf.q('#refund-fv-pick').value`), '0');
    await js(`rf.click('[data-action="delete"]')`);
    await tick();
    await js(`rf.click('[data-action="confirm"]')`);
    await tick();
    await tick();
    assert.deepEqual(await js('rf.updates()[1]'), [21, { config: { ...REFUND_CONFIG, featureValues: [] } }]);
    assert.deepEqual(await js(blank), blankState);
    await saveTop();
    assert.deepEqual(await js(`({ title: rf.title(), updates: rf.updates().length })`), { title: '退款订单回填设置', updates: 2 });
  });

  await test('匹配特征值管理：分隔符切到部分值再切回（或反向）后，已隐藏的输入不算改动，【保存】只关闭', async () => {
    const saveClosed = async (message) => {
      await saveTop();
      assert.deepEqual(await js(`({ alert: rf.alert(), title: rf.title(), writes: rf.writes().length })`), { alert: null, title: '退款订单回填设置', writes: 0 }, message);
    };
    await reset();
    await setup(fullFields);
    await openManage(21);
    await enableFeatureMatch();
    await openChild('refund-feature-manage');
    await js(`(() => { rf.set('#refund-fv-separator', 'partial', 'change'); rf.set('#refund-fv-partial-start', '3'); rf.set('#refund-fv-separator', 'space', 'change'); })()`);
    await saveClosed('自动显示的新增区');

    await reset();
    await setup({ ...fullFields, refundConfig: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE, SPLIT_FEATURE] } });
    await openManage(21);
    await enableFeatureMatch();
    await openChild('refund-feature-manage');
    await js(`(() => { rf.set('#refund-fv-separator', 'space', 'change'); rf.set('.feature-filter-length', '9'); rf.set('#refund-fv-separator', 'partial', 'change'); })()`);
    await saveClosed('部分值特征值');
    await openChild('refund-feature-manage');
    await js(`(() => { rf.set('#refund-fv-pick', '1', 'change'); const separator = rf.q('#refund-fv-separator').value; rf.set('#refund-fv-separator', 'partial', 'change');
      rf.set('#refund-fv-partial-start', '3'); rf.set('#refund-fv-separator', separator, 'change'); })()`);
    await saveClosed('拆分特征值');
  });

  await test('匹配特征值管理：校验不通过时提示且不写库（部分值起始位、样例不足 N 位、名称）', async () => {
    await reset();
    await setup({ ...fullFields, refundConfig: { ...REFUND_CONFIG, featureValues: [SPLIT_FEATURE] } });
    await openManage(21);
    await enableFeatureMatch();
    await openChild('refund-feature-manage');
    await js(`(() => { rf.click('[data-action="add"]'); rf.set('#refund-fv-name', '参考号'); rf.set('#refund-fv-source', 'Payment Detail', 'change');
      rf.set('#refund-fv-separator', 'partial', 'change'); })()`);
    const cases = [
      [{ start: '', sample: '' }, ['请填写选取的起始位']],
      [{ start: '0', sample: '' }, ['起始位须为 1–200 的整数']],
      [{ start: '201', sample: '' }, ['起始位须为 1–200 的整数']],
      [{ start: '1.5', sample: '' }, ['起始位须为 1–200 的整数']],
      [{ start: '3', sample: 'AB' }, ['输入特征值「AB」不足 3 位，取不到特征值']],
      [{ start: '3', sample: 'ABC', name: '' }, ['请输入特征值名']],
      [{ start: '3', sample: 'ABC', name: '流水号' }, ['特征值名「流水号」已存在']],
      [{ start: '3', sample: 'ABC', name: '参考号', source: '' }, ['请选择筛选字段']]
    ];
    for (const [input, expected] of cases) {
      await js(`(() => { rf.set('#refund-fv-partial-start', ${JSON.stringify(input.start)}); rf.set('#refund-fv-sample', ${JSON.stringify(input.sample)});
        if (${JSON.stringify(input.name !== undefined)}) rf.set('#refund-fv-name', ${JSON.stringify(input.name ?? '')});
        if (${JSON.stringify(input.source !== undefined)}) rf.set('#refund-fv-source', ${JSON.stringify(input.source ?? '')}, 'change'); })()`);
      await saveTop();
      assert.deepEqual(await js('rf.alert()'), expected, JSON.stringify(input));
      await js('rf.closeAlert()');
      await tick();
      assert.equal(await js('rf.title()'), '匹配特征值管理', '提示关闭后留在管理弹窗、保留草稿');
    }
    assert.equal(await js('rf.writes().length'), 0);
  });

  await test('匹配特征值管理：被匹配规则选用的特征值不能删除；未被选用的确认后删除即落库', async () => {
    await reset();
    await setup({ ...fullFields, refundConfig: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE, SPLIT_FEATURE], featureValueMatchRule: RULE } });
    await openManage(21);
    await openChild('refund-feature-manage');
    assert.equal(await js(`rf.q('#refund-fv-pick').value`), '0');
    await js(`rf.click('[data-action="delete"]')`);
    await tick();
    assert.deepEqual(await js('rf.alert()'), ['特征值「参考号」正被「特征值匹配规则」使用，请先在【匹配规则】中改选其他特征值后再删除']);
    await js('rf.closeAlert()');
    await tick();
    assert.equal(await js('rf.writes().length'), 0);
    await js(`rf.set('#refund-fv-pick', '1', 'change')`);
    await js(`rf.click('[data-action="delete"]')`);
    await tick();
    assert.equal(await js(`rf.q('.alert-message').textContent`), '确定删除特征值「流水号」？');
    await js(`rf.click('[data-action="confirm"]')`);
    await tick();
    await tick();
    assert.deepEqual(await js('rf.updates()'), [[21, { config: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE], featureValueMatchRule: RULE } }]]);
    assert.deepEqual(await js(`({ title: rf.title(), options: rf.all('#refund-fv-pick option').map(o => o.textContent), pick: rf.q('#refund-fv-pick').value })`),
      { title: '匹配特征值管理', options: ['', '参考号'], pick: '0' });
  });

  await test('匹配特征值管理：新特征值的 id 跳过匹配规则选用的 id（特征值已不存在时规则不会改指）', async () => {
    await reset();
    await setup({ ...fullFields, refundConfig: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE], featureValueMatchRule: { ...RULE, featureValueId: '5' } } });
    await openManage(21);
    await openChild('refund-feature-manage');
    await js(`(() => { rf.click('[data-action="add"]'); rf.set('#refund-fv-name', '新特征'); rf.set('#refund-fv-source', 'CustomerRef', 'change');
      rf.set('#refund-fv-separator', 'partial', 'change'); rf.set('#refund-fv-partial-start', '2'); })()`);
    await saveTop();
    const saved = await js('rf.updates()[0][1].config.featureValues.map(item => item.id)');
    assert.deepEqual(saved, ['1', '6']);
  });

  await test('特征值匹配规则：中间一行四段、右下【保存】【返回】，选项与默认值（生产样式）', async () => {
    await reset();
    await setup({ ...fullFields, layoutOptions: { width: 1080, height: 760, theme: 'light' },
      refundConfig: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE, SPLIT_FEATURE] } });
    await openManage(21);
    await enableFeatureMatch();
    await openChild('refund-feature-rule');
    await layout.settle();
    const state = await js(`(() => {
      const card = rf.q('.refund-fv-rule-card').getBoundingClientRect();
      const row = rf.q('.refund-fv-rule-row');
      const items = Array.from(row.children);
      const rects = items.map(el => el.getBoundingClientRect());
      const save = rf.q('[data-action="save"]').getBoundingClientRect();
      const back = rf.q('[data-action="back"]').getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      const used = rects[rects.length - 1].right - rects[0].left;
      return {
        title: rf.title(),
        sequence: items.map(el => el.tagName === 'SELECT' ? el.dataset.field : el.textContent),
        oneLine: rects.every(r => Math.abs((r.top + r.bottom) / 2 - (rects[0].top + rects[0].bottom) / 2) <= 2),
        leftToRight: rects.every((r, i) => i === 0 || rects[i - 1].right <= r.left),
        centered: Math.abs((rects[0].left - rowRect.left) - (rowRect.right - rects[rects.length - 1].right)) <= 2 && used < rowRect.width,
        deposit: rf.all('[data-field="deposit-field"] option').map(o => o.value),
        operators: rf.all('[data-field="operator"] option').map(o => o.value),
        features: rf.all('[data-field="feature-value"] option').map(o => [o.value, o.textContent]),
        defaults: [rf.q('[data-field="deposit-field"]').value, rf.q('[data-field="operator"]').value, rf.q('[data-field="feature-value"]').value],
        saveLeftOfBack: save.right <= back.left,
        actionsBottomRight: back.right > card.left + card.width / 2 && save.top > rowRect.bottom,
        hintHidden: rf.q('[data-role="empty-hint"]').hidden,
        cardFits: card.left >= -1 && card.top >= -1 && card.right <= innerWidth + 1 && card.bottom <= innerHeight + 1
      };
    })()`);
    await paint();
    await layout.evidence('refund-feature-match-rule-light', { state });
    await layout.useWindowsFont();
    assert.deepEqual(await layout.unfitOptions('[data-field="deposit-field"], [data-field="operator"]'), [], 'Windows 字体下固定选项完整显示');
    await js('delete document.body.dataset.platform; void 0;');
    assert.deepEqual(state, {
      title: '特征值匹配规则',
      sequence: ['入金银行对账单', 'deposit-field', 'operator', '特征值', 'feature-value'],
      oneLine: true,
      leftToRight: true,
      centered: true,
      deposit: ['', ...REFUND_BACKFILL_FIELD_MAP.featureValue.depositFields],
      operators: ['等于', '包含'],
      features: [['', ''], ['1', '参考号'], ['2', '流水号']],
      defaults: ['', '等于', ''],
      saveLeftOfBack: true,
      actionsBottomRight: true,
      hintHidden: true,
      cardFits: true
    });
    // 【返回】不写库，回到退款订单回填设置
    await js(`rf.click('[data-action="back"]')`);
    await tick();
    assert.deepEqual(await js(`({ title: rf.title(), writes: rf.writes().length })`), { title: '退款订单回填设置', writes: 0 });
  });

  await test('特征值匹配规则：只选一部分提示补全且不写库；三项齐全保存即落库；全部留空存为未设置', async () => {
    await reset();
    await setup({ ...fullFields, refundConfig: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE] } });
    await openManage(21);
    await openChild('refund-feature-rule');
    for (const [deposit, feature] of [['CustomerRef', ''], ['', '1']]) {
      await js(`(() => { rf.set('[data-field="deposit-field"]', ${JSON.stringify(deposit)}, 'change'); rf.set('[data-field="feature-value"]', ${JSON.stringify(feature)}, 'change'); })()`);
      await saveTop();
      assert.deepEqual(await js(`({ title: rf.title(), error: rf.q('[data-role="rule-error"]').hidden ? null : rf.q('[data-role="rule-error"]').textContent, writes: rf.writes().length })`),
        { title: '特征值匹配规则', error: '请完整选择入金字段、比较方式和特征值；全部留空表示不设置规则', writes: 0 });
    }
    await js(`(() => { rf.set('[data-field="deposit-field"]', 'CustomerRef', 'change'); rf.set('[data-field="operator"]', '包含', 'change');
      rf.set('[data-field="feature-value"]', '1', 'change'); })()`);
    await saveTop();
    assert.deepEqual(await js('rf.updates()'), [[21, { config: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE], featureValueMatchRule: RULE } }]]);
    assert.equal(await js('rf.title()'), '退款订单回填设置');
    // 再次打开回显；未改动直接关闭不写库；清空后保存为 null
    await openChild('refund-feature-rule');
    assert.deepEqual(await js(`[rf.q('[data-field="deposit-field"]').value, rf.q('[data-field="operator"]').value, rf.q('[data-field="feature-value"]').value]`),
      ['CustomerRef', '包含', '1']);
    await saveTop();
    assert.equal(await js('rf.updates().length'), 1);
    await openChild('refund-feature-rule');
    await js(`(() => { rf.set('[data-field="deposit-field"]', '', 'change'); rf.set('[data-field="feature-value"]', '', 'change'); })()`);
    await saveTop();
    assert.deepEqual(await js('rf.updates()[1]'), [21, { config: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE], featureValueMatchRule: null } }]);
    // 没有特征值时提示先新增
    await reset();
    await setup(fullFields);
    await openManage(21);
    await openChild('refund-feature-rule');
    assert.deepEqual(await js(`({ hint: rf.q('[data-role="empty-hint"]').hidden ? null : rf.q('[data-role="empty-hint"]').textContent,
      features: rf.all('[data-field="feature-value"] option').map(o => o.value) })`), { hint: '尚未设置特征值，请先在【管理】中新增', features: [''] });
  });

  await test('退款订单回填设置：勾选「根据特征值匹配」但没有可用规则时提示且不发任何保存请求；设好规则后保存不覆盖子弹窗写入', async () => {
    await reset();
    await setup({ ...fullFields, refundConfig: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE] } });
    await openManage(21);
    await enableFeatureMatch();
    await saveTop();
    assert.deepEqual(await js(`({ title: rf.title(), error: rf.q('[data-role="refund-feature-error"]').textContent,
      hidden: rf.q('[data-role="refund-feature-error"]').hidden, writes: rf.writes().length })`),
    { title: '退款订单回填设置', error: '已勾选「根据特征值匹配」，请先在【匹配规则】中设置并保存匹配规则', hidden: false, writes: 0 });
    // 规则引用的特征值无效（起始位超出范围，只可能来自手改数据库）同样拦下
    await reset();
    await setup({ ...fullFields, refundConfig: { ...REFUND_CONFIG, featureValues: [{ ...PARTIAL_FEATURE, partialStart: 300 }], featureValueMatchRule: RULE } });
    await openManage(21);
    await enableFeatureMatch();
    await saveTop();
    assert.deepEqual(await js(`({ error: rf.q('[data-role="refund-feature-error"]').textContent, writes: rf.writes().length })`),
      { error: '特征值「参考号」：起始位须为 1–200 的整数，请在【管理】中修改', writes: 0 });
    // 与引擎同口径检查库中的值（手改数据库）：起始位是文本、规则字段类型不对、编号对应多项特征值都拦下
    const storedCases = [
      [{ featureValues: [{ ...PARTIAL_FEATURE, partialStart: '5' }], featureValueMatchRule: RULE },
        '特征值「参考号」：起始位须为 1–200 的整数，请在【管理】中修改'],
      [{ featureValues: [PARTIAL_FEATURE], featureValueMatchRule: { ...RULE, operator: ['包含'] } },
        '特征值匹配规则格式不正确，请在【匹配规则】中重新设置'],
      [{ featureValues: [PARTIAL_FEATURE, { ...SPLIT_FEATURE, id: '1' }], featureValueMatchRule: RULE },
        '匹配规则选用的特征值编号「1」对应 2 项特征值，无法确定用哪一项，请清空匹配规则后在【管理】中删除重复的特征值'],
      // 名称含 Excel 写不进的字符（引擎按格式不正确处理）
      [{ featureValues: [{ ...PARTIAL_FEATURE, name: '参考\uFFFE号' }], featureValueMatchRule: RULE },
        '特征值「1」：设置格式不正确，请在【管理】中修改']
    ];
    for (const [stored, error] of storedCases) {
      await reset();
      await setup({ ...fullFields, refundConfig: { ...REFUND_CONFIG, ...stored } });
      await openManage(21);
      await enableFeatureMatch();
      await saveTop();
      assert.deepEqual(await js(`({ error: rf.q('[data-role="refund-feature-error"]').textContent, writes: rf.writes().length })`),
        { error, writes: 0 }, error);
    }
    // 先在子弹窗设好规则，再保存本弹窗：基底含子弹窗写入，勾选状态同次写入
    await reset();
    await setup({ ...fullFields, refundConfig: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE] } });
    await openManage(21);
    await enableFeatureMatch();
    await openChild('refund-feature-rule');
    await js(`(() => { rf.set('[data-field="deposit-field"]', 'CustomerRef', 'change'); rf.set('[data-field="operator"]', '包含', 'change');
      rf.set('[data-field="feature-value"]', '1', 'change'); })()`);
    await saveTop();
    assert.equal(await js('rf.title()'), '退款订单回填设置');
    await saveTop();
    assert.deepEqual(await js('rf.updates()'), [
      [21, { config: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE], featureValueMatchRule: RULE } }],
      [21, { priority: 0, config: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE], featureValueMatchRule: RULE, s4ToleranceDays: 21, featureValueMatchEnabled: true } }]
    ]);
  });

  await test('退款订单回填设置：保存进行中不能关闭（【返回】、×）、不能打开特征值子弹窗，也不重复提交；保存完成后关闭', async () => {
    await reset();
    await setup({ ...fullFields, refundConfig: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE], featureValueMatchRule: RULE } });
    await openManage(21);
    await js('rf.holdChannels = true');
    await js(`rf.click('[data-action="save"]')`);
    await tick();
    await js(`rf.click('[data-action="refund-feature-manage"]')`);
    await js(`rf.click('[data-action="refund-feature-rule"]')`);
    await js(`rf.click('[data-action="save"]')`);
    // 关闭后可重开本场景、在子弹窗写入特征值，本次保存随后以旧快照写库会覆盖它：保存未返回前关不掉
    await js(`rf.click('[data-action="back"]')`);
    await js(`rf.click('.icon-close')`);
    await tick();
    assert.deepEqual(await js(`({ title: rf.title(), channelWrites: rf.calls.filter(c => c.name === 'setApplicableChannels').length, updates: rf.updates().length })`),
      { title: '退款订单回填设置', channelWrites: 1, updates: 0 });
    await js('rf.release()');
    await tick();
    await tick();
    assert.deepEqual(await js(`({ updates: rf.updates().length, backToManager: rf.top() === rf.manager })`), { updates: 1, backToManager: true });
  });

  await test('子弹窗写库失败：重读以库中内容为准（本弹窗随后保存不丢已写入的特征值）；重读也失败则提示关闭重开、不再写库', async () => {
    // 库已写、回包失败：重读得到新列表
    await reset();
    await setup(fullFields);
    await openManage(21);
    await openChild('refund-feature-manage');
    await js(`rf.failUpdates.push({ apply: true, message: '回包超时' })`);
    await js(`(() => { rf.click('[data-action="add"]'); rf.set('#refund-fv-name', '参考号'); rf.set('#refund-fv-source', 'Payment Detail', 'change');
      rf.set('#refund-fv-separator', 'partial', 'change'); rf.set('#refund-fv-sample', 'XXXXABC123'); rf.set('#refund-fv-partial-start', '5'); })()`);
    await saveTop();
    assert.deepEqual(await js('rf.alert()'), ['保存特征值失败：回包超时']);
    await js('rf.closeAlert()');
    await tick();
    assert.deepEqual(await js(`rf.all('#refund-fv-pick option').map(o => o.textContent)`), ['', '参考号'], '下拉以库中列表为准');
    // 新增其实已落库：改为修改这一项，再次【保存】不报「特征值名已存在」、不另建一项
    assert.equal(await js(`rf.q('#refund-fv-pick').value`), '0');
    await saveTop();
    assert.deepEqual(await js(`({ alert: rf.alert(), title: rf.title(), last: rf.updates().at(-1) })`),
      { alert: null, title: '退款订单回填设置', last: [21, { config: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE] } }] });
    await saveTop();
    const parentWrite = await js('rf.updates().at(-1)');
    assert.deepEqual(parentWrite, [21, { priority: 0, config: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE], s4ToleranceDays: 21, featureValueMatchEnabled: false } }]);
    // 写库失败且重读也失败：提示关闭重开；本弹窗【保存】与再开子弹窗都不写库
    await reset();
    await setup({ ...fullFields, refundConfig: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE] } });
    await openManage(21);
    await openChild('refund-feature-rule');
    await js(`(() => { rf.failUpdates.push({ apply: false, message: '数据库忙' }); rf.failGets = 1;
      rf.set('[data-field="deposit-field"]', 'CustomerRef', 'change'); rf.set('[data-field="feature-value"]', '1', 'change'); })()`);
    await saveTop();
    assert.deepEqual(await js('rf.alert()'), ['保存匹配规则失败：数据库忙。特征值设置的保存结果未能确认，请关闭「退款订单回填设置」后重新打开再操作']);
    await js('rf.closeAlert()');
    await tick();
    await js(`rf.click('[data-action="back"]')`);
    await tick();
    const before = await js('rf.writes().length');
    await saveTop();
    await js(`rf.click('[data-action="refund-feature-manage"]')`);
    await tick();
    assert.deepEqual(await js(`({ title: rf.title(), error: rf.q('[data-role="refund-feature-error"]').textContent, writes: rf.writes().length })`),
      { title: '退款订单回填设置', error: '特征值设置的保存结果未能确认，请关闭「退款订单回填设置」后重新打开再操作', writes: before });
  });

  await test('匹配特征值管理：库中值类型不对、编号重复（手改数据库）时照常打开；只改、只删选中的那一项，未修改的项原样写回', async () => {
    // 名称、输入特征值、特征长度是含非函数 toString 的对象：照常打开，回显为空
    const odd = { ...SPLIT_FEATURE, id: '3', name: { toString: 0 }, sample: { toString: 0 }, length: { toString: 0 } };
    await reset();
    await setup({ ...fullFields, refundConfig: { ...REFUND_CONFIG, featureValues: [odd, PARTIAL_FEATURE] } });
    await openManage(21);
    await openChild('refund-feature-manage');
    assert.deepEqual(await js(`({ title: rf.title(), options: rf.all('#refund-fv-pick option').map(o => o.textContent), pick: rf.q('#refund-fv-pick').value,
      name: rf.q('#refund-fv-name').value, sample: rf.q('#refund-fv-sample').value, length: rf.q('#refund-fv-length').value })`),
    { title: '匹配特征值管理', options: ['', '', '参考号'], pick: '0', name: '', sample: '', length: '' });
    // 编号重复（数值 1 与文本 '1'）：选第二项删除，只删这一项；保留项的编号仍是数值 1（不转成文本）
    const numericId = { ...PARTIAL_FEATURE, id: 1 };
    const textId = { ...SPLIT_FEATURE, id: '1' };
    await reset();
    await setup({ ...fullFields, refundConfig: { ...REFUND_CONFIG, featureValues: [numericId, textId] } });
    await openManage(21);
    await openChild('refund-feature-manage');
    await js(`rf.set('#refund-fv-pick', '1', 'change')`);
    assert.equal(await js(`rf.q('#refund-fv-name').value`), '流水号');
    await js(`rf.click('[data-action="delete"]')`);
    await tick();
    assert.equal(await js(`rf.q('.alert-message').textContent`), '确定删除特征值「流水号」？');
    await js(`rf.click('[data-action="confirm"]')`);
    await tick();
    await tick();
    assert.deepEqual(await js('rf.updates()'), [[21, { config: { ...REFUND_CONFIG, featureValues: [numericId] } }]]);
    // 编号重复时修改第二项：只替换这一项；新增时其余项原样写回（数值编号不转成文本）
    await reset();
    await setup({ ...fullFields, refundConfig: { ...REFUND_CONFIG, featureValues: [numericId, textId] } });
    await openManage(21);
    await openChild('refund-feature-manage');
    await js(`(() => { rf.set('#refund-fv-pick', '1', 'change'); rf.set('#refund-fv-name', '流水号2'); })()`);
    await saveTop();
    assert.deepEqual(await js('rf.updates()'), [[21, { config: { ...REFUND_CONFIG, featureValues: [numericId, { ...textId, name: '流水号2' }] } }]]);
    await openChild('refund-feature-manage');
    await js(`(() => { rf.click('[data-action="add"]'); rf.set('#refund-fv-name', '新特征'); rf.set('#refund-fv-source', 'CustomerRef', 'change');
      rf.set('#refund-fv-separator', 'partial', 'change'); rf.set('#refund-fv-partial-start', '2'); })()`);
    await saveTop();
    const added = await js('rf.updates()[1][1].config.featureValues');
    assert.deepEqual(added.slice(0, 2), [numericId, { ...textId, name: '流水号2' }]);
    assert.equal(added[2].id, '2');
  });

  await test('匹配特征值管理：样例预览与实际匹配同口径；名称、输入特征值含 Excel 写不进的字符时提示且不写库', async () => {
    await reset();
    await setup(fullFields);
    await openManage(21);
    await enableFeatureMatch();
    await openChild('refund-feature-manage');
    await js(`(() => { rf.click('[data-action="add"]'); rf.set('#refund-fv-name', '参考号'); rf.set('#refund-fv-source', 'Payment Detail', 'change');
      rf.set('#refund-fv-separator', 'partial', 'change'); })()`);
    const unverifiable = '（取不到值：含 _xHHHH_ 写法或是可能已丢精度的长数字）';
    const previews = [
      ['REF-_x0031_', '6', unverifiable],
      ['1234567890123450', '3', unverifiable],
      ['9007199254740992', '3', unverifiable],
      ['9007199254740993', '3', '07199254740993'],
      ['REF-ZQ7781', '5', 'ZQ7781']
    ];
    for (const [sample, start, expected] of previews) {
      await js(`(() => { rf.set('#refund-fv-sample', ${JSON.stringify(sample)}); rf.set('#refund-fv-partial-start', ${JSON.stringify(start)}); })()`);
      assert.equal(await js(`rf.q('[data-role="partial-preview"]').textContent`), expected, sample);
    }
    const cases = [
      [{ name: '参考￾号', sample: 'REF-ZQ7781' }, ['特征值名含无法写入 Excel 的字符，请重新输入']],
      [{ name: '参考号', sample: 'REF-ZQ￾81' }, ['输入特征值含无法写入 Excel 的字符，请重新输入']]
    ];
    for (const [input, expected] of cases) {
      await js(`(() => { rf.set('#refund-fv-name', ${JSON.stringify(input.name)}); rf.set('#refund-fv-sample', ${JSON.stringify(input.sample)});
        rf.set('#refund-fv-partial-start', '5'); })()`);
      await saveTop();
      assert.deepEqual(await js('rf.alert()'), expected, JSON.stringify(input));
      await js('rf.closeAlert()');
      await tick();
    }
    assert.equal(await js('rf.writes().length'), 0);
  });

  await test('特征值匹配规则：库中规则的编号是数值（手改数据库）时回显相同也按改动处理，重新保存即写成文本', async () => {
    await reset();
    await setup({ ...fullFields, refundConfig: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE], featureValueMatchRule: { ...RULE, featureValueId: 1 } } });
    await openManage(21);
    await openChild('refund-feature-rule');
    assert.equal(await js(`rf.q('[data-field="feature-value"]').value`), '1');
    await saveTop();
    assert.deepEqual(await js(`({ title: rf.title(), updates: rf.updates() })`),
      { title: '退款订单回填设置', updates: [[21, { config: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE], featureValueMatchRule: RULE } }]] });
  });

  await test('匹配特征值管理：删除已落库但回包失败后，确认框不按旧下标再删别的特征值', async () => {
    await reset();
    await setup({ ...fullFields, refundConfig: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE, SPLIT_FEATURE] } });
    await openManage(21);
    await openChild('refund-feature-manage');
    await js(`rf.failUpdates.push({ apply: true, message: '回包超时' })`);
    await js(`rf.click('[data-action="delete"]')`);
    await tick();
    await js(`rf.click('[data-action="confirm"]')`);
    await tick();
    await tick();
    assert.deepEqual(await js('rf.alert()'), ['删除特征值失败：回包超时']);
    await js('rf.closeAlert()');
    await tick();
    // 重读后列表只剩「流水号」：同一下标已指向它，再点【确定删除】只提示、不写库
    await js(`rf.click('[data-action="confirm"]')`);
    await tick();
    assert.deepEqual(await js('rf.alert()'), ['特征值列表已按库中内容刷新，请取消后重新选择要删除的特征值']);
    assert.deepEqual(await js(`({ stored: rf.row(21).config.featureValues, updates: rf.updates().length })`),
      { stored: [SPLIT_FEATURE], updates: 1 });
  });

  await test('匹配特征值管理：删除最后一个已落库但回包失败，取消确认框后回到新增、光标在特征值名', async () => {
    await reset();
    await setup({ ...fullFields, refundConfig: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE] } });
    await openManage(21);
    await openChild('refund-feature-manage');
    const focused = `({ focus: document.activeElement === rf.q('#refund-fv-name') ? 'name' : document.activeElement?.dataset?.action || null, name: rf.q('#refund-fv-name').value })`;
    // 没有删成、照旧取消：光标回到【删除】
    await js(`(() => { const button = rf.q('[data-action="delete"]'); button.focus(); button.click(); })()`);
    await tick();
    await js(`rf.click('[data-action="cancel"]')`);
    await tick();
    assert.deepEqual(await js(focused), { focus: 'delete', name: PARTIAL_FEATURE.name });
    await js(`rf.failUpdates.push({ apply: true, message: '回包超时' })`);
    await js(`(() => { const button = rf.q('[data-action="delete"]'); button.focus(); button.click(); })()`);
    await tick();
    await js(`rf.click('[data-action="confirm"]')`);
    await tick();
    await tick();
    assert.deepEqual(await js('rf.alert()'), ['删除特征值失败：回包超时']);
    await js('rf.closeAlert()');
    await tick();
    await js(`rf.click('[data-action="cancel"]')`);
    await tick();
    assert.deepEqual(await js(focused), { focus: 'name', name: '' });
    assert.deepEqual(await js(`({ stored: rf.row(21).config.featureValues, pick: rf.q('#refund-fv-pick').value, bodyHidden: rf.q('.feature-filter-body').hidden })`),
      { stored: [], pick: '', bodyHidden: false });
  });

  await test('子弹窗：库中特征值含写回会变的数值（1e400 读出为 Infinity，手改数据库）时不写库，修改该项后可保存', async () => {
    const lossyMessage = '特征值「参考号」的设置含无法保存的数值（只可能来自手改数据库），请先';
    const enabledConfig = { ...REFUND_CONFIG, featureValueMatchEnabled: true, featureValues: [PARTIAL_FEATURE], featureValueMatchRule: RULE };
    await reset();
    await setup({ ...fullFields, refundConfig: enabledConfig });
    await js('rf.row(21).config.featureValues[0].sample = Infinity; void 0');
    await openManage(21);
    await openChild('refund-feature-manage');
    // 新增另一项：整份列表写回会把 Infinity 写成 null、让原本无效的规则生效，不写
    await js(`(() => { rf.click('[data-action="add"]'); rf.set('#refund-fv-name', '新特征'); rf.set('#refund-fv-source', 'CustomerRef', 'change');
      rf.set('#refund-fv-separator', 'partial', 'change'); rf.set('#refund-fv-partial-start', '2'); })()`);
    await saveTop();
    assert.deepEqual(await js('rf.alert()'), [`${lossyMessage}修改或删除该特征值后再保存`]);
    await js('rf.closeAlert()');
    await tick();
    assert.equal(await js('rf.writes().length'), 0);
    // 修改这一项本身：改后的值按界面口径写入，可以保存
    await js(`(() => { rf.set('#refund-fv-pick', '0', 'change'); rf.set('#refund-fv-sample', 'XXXXABC123'); })()`);
    await saveTop();
    assert.deepEqual(await js('rf.updates()'), [[21, { config: { ...enabledConfig, featureValues: [PARTIAL_FEATURE] } }]]);
    // 匹配规则弹窗同样不写
    await reset();
    await setup({ ...fullFields, refundConfig: enabledConfig });
    await js('rf.row(21).config.featureValues[0].sample = Infinity; void 0');
    await openManage(21);
    await openChild('refund-feature-rule');
    await js(`rf.set('[data-field="operator"]', '等于', 'change')`);
    await saveTop();
    assert.deepEqual(await js(`({ error: rf.q('[data-role="rule-error"]').textContent, writes: rf.writes().length })`),
      { error: `${lossyMessage}在【管理】中修改或删除该特征值`, writes: 0 });
  });

  await test('匹配特征值管理：校验与删除保护的提示含样例、特征值名，活动日志只记固定文案', async () => {
    await reset();
    await setup({ ...fullFields, refundConfig: { ...REFUND_CONFIG, featureValues: [PARTIAL_FEATURE], featureValueMatchRule: RULE } });
    await openManage(21);
    await openChild('refund-feature-manage');
    await js(`rf.click('[data-action="delete"]')`);
    await tick();
    await js('rf.closeAlert()');
    await tick();
    await js(`(() => { rf.click('[data-action="add"]'); rf.set('#refund-fv-name', '卡号样例'); rf.set('#refund-fv-source', 'Payment Detail', 'change');
      rf.set('#refund-fv-separator', 'partial', 'change'); rf.set('#refund-fv-sample', '6222020200112233'); rf.set('#refund-fv-partial-start', '20'); })()`);
    await saveTop();
    assert.deepEqual(await js('rf.alert()'), ['输入特征值「6222020200112233」不足 20 位，取不到特征值']);
    assert.deepEqual(await js('rf.logs.map(entry => entry.message)'), [
      '匹配特征值管理：特征值正被匹配规则选用，未删除',
      '匹配特征值管理：特征值设置未通过校验或含无法保存的值，未写库'
    ]);
    assert.equal(await js('rf.writes().length'), 0);
  });
};
