'use strict';

// v3.2.27：「中台退款订单回填 →【管理】」=「退款订单回填设置」弹窗。
// 真实场景工厂、宿主与生产样式；场景 API 为内存替身，不读写真实数据库。
module.exports = async ({ js, load, reset, assert, test, layout }) => {
  const tick = () => js('new Promise(resolve=>setTimeout(resolve,10))');
  const REFUND_CONFIG = {
    funcCategory: 'platform-order',
    subCategory: 'refund-order-backfill',
    roundPhase: 5,
    bankPaymentSerialFuzzyMatchEnabled: false
  };

  async function setup({ refundConfig = REFUND_CONFIG, layoutOptions = null } = {}) {
    await reset('<div id="modalRoot"></div>', layoutOptions ? { layout: layoutOptions } : undefined);
    await load('src/renderer/dialogs/toolbox.js');
    await load('src/renderer-dialogs.js');
    await js(`try {
      window.rf = {
        calls: [],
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
        manage(id) { this.manager.querySelector('tr[data-id="' + id + '"] [data-row-action="manage"]').click(); },
        q(selector) { return this.top().querySelector(selector); }
      };
      const f = rf;
      const api = { scenarios: {
        list: () => f.invoke('list', [], { status: 'ok', scenarios: structuredClone(f.rows) }),
        get: id => f.invoke('get', [id], { status: 'ok', scenario: structuredClone(f.rows.find(row => row.id === id)) }),
        update: (id, fields) => { Object.assign(f.rows.find(row => row.id === id), structuredClone(fields)); return f.invoke('update', [id, fields], { status: 'ok', id }); },
        setApplicableChannels: (id, ids) => f.invoke('setApplicableChannels', [id, ids], { status: 'ok', scenarioId: id, channelIds: ids }),
        getApplicableChannels: id => f.invoke('getApplicableChannels', [id], { status: 'ok', channelIds: [] }),
        toggleEnabled: (id, enabled) => f.invoke('toggleEnabled', [id, enabled], { status: 'ok', id, enabled }),
        getFundTypeEnum: async () => ({ status: 'ok', values: [] }), getGatewayReconHeaders: async () => ({ status: 'ok', values: [] })
      }, channels: {
        list: () => f.invoke('channelList', [], { status: 'ok', channels: structuredClone(f.channels) })
      }, app: { reportLog() {} } };
      window.desktopApi = api;
      f.dialogs = window.__createTestRendererDialogs({ modalBridge: __rendererModalBridge, desktopApi: api,
        appConstants: { bankStatementFields: ['CustomerRef', 'Currency'] } });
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

  async function openManage(id) {
    await js(`rf.manage(${id})`);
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
    assert.deepEqual(update.args, [21, {
      priority: 0,
      config: { ...REFUND_CONFIG, bankPaymentSerialFuzzyMatchEnabled: true, s4ToleranceDays: 0 }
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

  await test('其他自带场景：标题仍为「请选择适用的银行渠道」，不显示也不写日期差额边界', async () => {
    await reset();
    await setup();
    await openManage(22);
    assert.deepEqual(await js(`({
      title: rf.q('[data-role="manager-title"]').textContent,
      rowHidden: rf.q('[data-role="refund-fuzzy-row"]').hidden
    })`), { title: '请选择适用的银行渠道', rowHidden: true });
    await js(`rf.q('[data-action="save"]').click()`);
    await tick();
    await tick();
    const update = await js(`rf.calls.find(call => call.name === 'update')`);
    assert.deepEqual(update.args, [22, { priority: 0 }]);
  });
};
