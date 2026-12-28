'use strict';

// 线下调拨单制作：真实控制器、弹窗、弹窗宿主与网银映射弹窗的共用子弹窗；API 为受控替身（数据在内存中），不读写用户文件。
module.exports = async ({ js, load, reset, assert, test }) => {
  async function setup({ hold = [] } = {}) {
    await reset(`<div id="modalRoot"></div>
      <section id="fixtureOfflinePanel">
        ${['Import', 'Export', 'DataManager', 'ImportTemplate', 'ManageTemplate', 'AccountMapping']
    .map((name) => `<button id="offlineAllocation${name}Btn"></button>`).join('')}
        <div id="offlineAllocationStatusBox"><span class="status-box-text"></span></div>
      </section>`);
    await js(`
      window.oa = { calls: [], hold: {}, results: {},
        defer() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; },
        tick: () => new Promise((resolve) => setTimeout(resolve, 0)),
        state: { status: 'success', revision: 5, templateCount: 1, fileCount: 2, rowCount: 950, lastBatch: null },
        fields: [
          { key: 'payment_method', label: '付款方式', kind: 'text', options: ['线下', '线上'] },
          { key: 'trade_time', label: '交易时间', kind: 'date' },
          { key: 'payment_amount', label: '付款金额', kind: 'amount' },
          { key: 'clearing_mode', label: '清算模式', kind: 'text' },
          { key: 'remark', label: '附言', kind: 'text' }
        ],
        templates: [1, 2].map((id) => ({ id, name: id === 1 ? 'SCB-SG' : 'BNP-FR', headers: ['Date', 'Amount', 'Narrative', '固定值'], updatedAt: '2026-12-18 09:00:00',
          mappings: [{ field: 'payment_method', mode: 'option', sources: [], value: '线下' }, { field: 'remark', mode: 'column', sources: ['Old Column'], value: '' }],
          rowFilter: { enabled: false, rules: [] }, featureFilters: [], dateFormat: 'auto', accountMappings: id === 1 ? [{ billAccount: '0012345678', officeAccount: 'MO-1' }] : [],
          allocationStrategies: id === 1 ? [{ payerAccount: 'MO-1', payeeAccount: '0099' }] : [],
          staleReferences: id === 1 ? [{ label: '附言', missing: ['Old Column'] }] : [] })),
        files: [
          { id: 2, fileName: 'SCB-SG.xlsx', templateName: 'SCB-SG', importedAt: '2026-12-18 09:00:00', rowCount: 949 },
          { id: 1, fileName: 'BNP-FR.csv', templateName: 'BNP-FR', importedAt: '2026-12-18 08:00:00', rowCount: 1 }
        ]
      };
      for (const name of ${JSON.stringify(hold)}) oa.hold[name] = oa.defer();
      oa.respond = async (name, payload, fallback) => {
        oa.calls.push([name, payload]);
        if (oa.hold[name]) await oa.hold[name].promise;
        const queued = oa.results[name];
        const value = Array.isArray(queued) ? queued.shift() : queued;
        return JSON.parse(JSON.stringify(value || (typeof fallback === 'function' ? fallback() : fallback)));
      };
      oa.list = () => ({ status: 'success', revision: oa.state.revision, fields: oa.fields, templates: oa.templates });
      const reply = (fallback) => (name) => (payload) => oa.respond(name, payload, () => (typeof fallback === 'function' ? fallback(payload) : fallback));
      const api = {
        getState: reply(() => oa.state),
        listTemplates: reply(() => oa.list()),
        prepareTemplateImport: reply({ status: 'success', importToken: 'tpl-1', fileName: 'UBS-SG.xlsx', suggestedName: 'UBS-SG' }),
        prepareTemplateUpdate: reply({ status: 'success', importToken: 'tpl-2', templateName: 'SCB-SG', fileName: 'new.xlsx', identical: false, added: ['Value Date'], removed: ['Date'], staleReferences: [] }),
        discardTemplateImport: reply({ status: 'success' }),
        commitTemplateImport: reply((payload) => (payload.name === 'SCB-SG'
          ? { status: 'failed', message: '已有同名模板「SCB-SG」' } : { ...oa.list(), templateId: 3, templateName: payload.name })),
        commitTemplateUpdate: reply(() => oa.list()),
        renameTemplate: reply(() => oa.list()),
        deleteTemplate: reply((payload) => { oa.templates = oa.templates.filter((item) => item.id !== payload.templateId); return oa.list(); }),
        saveMappings: reply(() => oa.list()),
        saveFeatureFilters: reply((payload) => ({ status: 'success', featureFilters: payload.featureFilters })),
        saveAccountMappings: reply((payload) => {
          oa.templates = oa.templates.map((item) => (item.id === payload.templateId ? { ...item, accountMappings: payload.accountMappings } : item));
          return oa.list();
        }),
        saveAllocationStrategies: reply((payload) => {
          oa.templates = oa.templates.map((item) => (item.id === payload.templateId ? { ...item, allocationStrategies: payload.allocationStrategies } : item));
          return oa.list();
        }),
        prepareTemplateFileImport: reply({ status: 'success', importToken: 'file-1', templateCount: 2, addedNames: ['DB-DE'], replacedNames: ['SCB-SG'], hasStrategies: true, strategyKeptNames: [] }),
        commitTemplateFileImport: reply(() => ({ ...oa.list(), importedCount: 2 })),
        exportTemplateFile: reply({ status: 'success', templateCount: 2, fileName: 't.json' }),
        prepareImport: reply({ status: 'success', importToken: 'import-1', rowCount: 5, replacing: [], files: [{ fileName: 'a.xlsx', notices: [] }, { fileName: 'b.csv', notices: [] }] }),
        discardImport: reply({ status: 'success' }),
        commitImport: reply(() => { oa.state = { ...oa.state, revision: oa.state.revision + 1, lastBatch: { rowCount: 5 } }; return { status: 'success', rowCount: 5, fileCount: 2, state: oa.state }; }),
        exportResult: reply({ status: 'success', rowCount: 5, fileName: '线下调拨单_20261218.xlsx' }),
        listRows: reply((payload) => {
          const total = payload.query ? 2 : oa.state.rowCount;
          const size = Math.max(0, Math.min(payload.limit, total - payload.offset));
          return { status: 'success', revision: oa.state.revision, total, headers: ['付款方式', '付款金额'],
            rows: Array.from({ length: size }, (_item, index) => ({ importedAt: '2026-12-18 09:00:00', fileName: 'SCB-SG.xlsx', values: ['线下', String(payload.offset + index + 1)] })) };
        }),
        listSourceFiles: reply(() => ({ status: 'success', revision: oa.state.revision, total: oa.files.length, rowTotal: oa.files.reduce((sum, file) => sum + file.rowCount, 0), files: oa.files })),
        previewSourceFile: reply({ status: 'success', fileName: 'SCB-SG.xlsx', maxRows: 2000, firstRowNumber: 1, columns: ['A', 'B'], rows: [['Date', 'Amount'], ['18/12/2026', '<b>1</b>']] }),
        saveSourceFile: reply({ status: 'success', fileName: 'copy.xlsx' }),
        deleteSourceFile: reply((payload) => {
          const file = oa.files.find((item) => item.id === payload.fileId);
          oa.files = oa.files.filter((item) => item !== file);
          oa.state = { ...oa.state, revision: oa.state.revision + 1, rowCount: oa.state.rowCount - file.rowCount, lastBatch: null };
          return { status: 'success', rowCount: file.rowCount, state: oa.state };
        }),
        deleteData: reply((payload) => {
          const files = payload.section === 'files';
          const rowCount = files ? oa.files.reduce((sum, file) => sum + file.rowCount, 0) : payload.expectedCount;
          if (files) oa.files = [];
          oa.state = { ...oa.state, revision: oa.state.revision + 1, rowCount: files ? 0 : oa.state.rowCount - rowCount, lastBatch: null };
          return { status: 'success', fileCount: files ? payload.expectedCount : 0, rowCount, remainingFiles: files ? 1 : 0, state: oa.state };
        }),
        exportData: reply({ status: 'success', rowCount: 950, fileName: 'day.xlsx' })
      };
      oa.api = Object.fromEntries(Object.entries(api).map(([name, build]) => [name, build(name)]));
      oa.count = (name) => oa.calls.filter((call) => call[0] === name).length;
      oa.last = (name) => oa.calls.filter((call) => call[0] === name).at(-1)?.[1];
      oa.root = document.getElementById('modalRoot');
      oa.top = () => oa.root.lastElementChild;
      oa.title = () => oa.top()?.querySelector('.dialog-title')?.textContent || '';
      oa.text = () => (oa.top()?.textContent || '').replace(/\\s+/g, ' ').trim();
      oa.$ = (selector) => { const element = oa.top()?.querySelector(selector); if (!element) throw new Error(oa.title() + ' 缺少 ' + selector); return element; };
      oa.click = (action) => oa.$('[data-action="' + action + '"]').click();
      oa.set = (selector, value, type = 'change') => { const element = oa.$(selector); element.value = value; element.dispatchEvent(new Event('input', { bubbles: true })); if (type === 'change') element.dispatchEvent(new Event('change', { bubbles: true })); };
      oa.button = (name) => document.getElementById('offlineAllocation' + name + 'Btn');
      oa.disabled = () => ['Import', 'Export', 'DataManager', 'ImportTemplate', 'ManageTemplate', 'AccountMapping'].map((name) => oa.button(name).disabled);
      oa.status = () => document.querySelector('#offlineAllocationStatusBox .status-box-text').textContent;
      oa.tone = () => document.getElementById('offlineAllocationStatusBox').dataset.tone;
      oa.settle = async () => { for (let index = 0; index < 8; index += 1) await oa.tick(); };
      void 0;`);
    await load('src/renderer/dialogs/toolbox.js');
    await load('src/renderer/module-router.js');
    await load('src/renderer-dialogs.js');
    await load('src/renderer/dialogs/offline-allocation.js');
    await load('src/renderer-offline-allocation.js');
    await js(`
      const services = ConfigurationServices.createConfigurationServices({ templatesApi: {} });
      services.acceptBootstrap({});
      const ui = __rendererDialogs.createRendererDialogs({ modalBridge: __rendererModalBridge, configurationServices: services, configurationApi: {}, dialogApis: {}, reportLog: () => {} });
      oa.controller = __offlineAllocationController.createOfflineAllocationController({
        api: oa.api, panel: document.getElementById('fixtureOfflinePanel'), modalHost: __rendererModalHost,
        createDialogs: (kit) => __offlineAllocationDialogs.createOfflineAllocationDialogs({ api: oa.api, modalBridge: __rendererModalBridge, ui, kit })
      });
      oa.controller.enter().then(() => void 0)`);
  }

  await test('线下调拨单：生成后提示留意项、导出可用；之前导入过的先确认再替换，取消时释放预检且不生成', async () => {
    await setup();
    const result = await js(`(async () => {
      const out = { welcome: oa.status(), initial: oa.disabled() };
      oa.results.prepareImport = [
        { status: 'success', importToken: 'i1', rowCount: 5, replacing: [], files: [{ fileName: 'a.xlsx', notices: ['「付款金额」为负数，1 行（第 4 行）'] }, { fileName: 'b.csv', notices: [] }] },
        { status: 'success', importToken: 'i2', rowCount: 5, replacing: [{ fileName: 'a.xlsx', importedAt: '2026-12-18 09:00:00', rowCount: 3, newRowCount: 5 }], files: [{ fileName: 'a.xlsx', notices: [] }] },
        { status: 'success', importToken: 'i3', rowCount: 5, replacing: [{ fileName: 'a.xlsx', importedAt: '2026-12-18 09:00:00', rowCount: 3, newRowCount: 5 }], files: [{ fileName: 'a.xlsx', notices: [] }] },
        { status: 'failed', message: '没有生成调拨单，请处理以下问题后重新导入', detailLines: ['a.xlsx：第 2 行「交易时间」认不出日期'] }
      ];
      await oa.controller.commands.import(); await oa.settle();
      out.first = { status: oa.status(), tone: oa.tone(), title: oa.title(), text: oa.text(), disabled: oa.disabled() };
      oa.click('confirm'); await oa.settle();
      let running = oa.controller.commands.import(); await oa.settle();
      out.replace = { title: oa.title(), text: oa.text(), commits: oa.count('commitImport'), busy: oa.disabled() };
      oa.click('cancel'); await running;
      out.cancelled = { discard: oa.last('discardImport'), commits: oa.count('commitImport'), status: oa.status(), disabled: oa.disabled() };
      running = oa.controller.commands.import(); await oa.settle();
      oa.click('confirm'); await running;
      out.replaced = { commit: oa.last('commitImport'), status: oa.status(), tone: oa.tone(), dialogs: oa.root.children.length };
      await oa.controller.commands.import(); await oa.settle();
      out.failed = { status: oa.status(), tone: oa.tone(), text: oa.text(), commits: oa.count('commitImport') };
      oa.click('confirm'); await oa.settle();
      await oa.controller.commands.export();
      out.exported = oa.status();
      return out;
    })()`);
    assert.equal(result.welcome, '欢迎使用小助手');
    assert.deepEqual(result.initial, [false, true, false, false, false, false]);
    assert.deepEqual([result.first.status, result.first.tone, result.first.title], ['已生成 5 行调拨单（2 个文件），有 1 处需要留意', 'warning', '请核对']);
    assert.match(result.first.text, /a\.xlsx：「付款金额」为负数，1 行（第 4 行）/);
    assert.deepEqual(result.first.disabled, [false, false, false, false, false, false]);
    assert.equal(result.replace.title, '重新生成');
    assert.match(result.replace.text, /a\.xlsx（2026-12-18 09:00:00 导入，上次 3 行，这次 5 行）/);
    assert.equal(result.replace.commits, 1);
    assert.ok(result.replace.busy.every(Boolean));
    assert.deepEqual([result.cancelled.discard, result.cancelled.commits, result.cancelled.status], ['i2', 1, '已取消导入']);
    assert.ok(result.cancelled.disabled.every((value) => value === false));
    assert.deepEqual(result.replaced, { commit: { importToken: 'i3' }, status: '已生成 5 行调拨单（2 个文件），可点击【导出文件】', tone: 'success', dialogs: 0 });
    assert.deepEqual([result.failed.tone, result.failed.commits], ['error', 2]);
    assert.match(result.failed.text, /第 2 行「交易时间」认不出日期/);
    assert.equal(result.exported, '已导出 5 行：线下调拨单_20261218.xlsx');
  });

  await test('线下调拨单：读取账单期间不能离开模块；卸载后迟到的结果不再弹窗、不再生成', async () => {
    await setup({ hold: ['prepareImport'] });
    const result = await js(`(async () => {
      const running = oa.controller.commands.import(); await oa.settle();
      const out = { leave: oa.controller.leave().status };
      oa.controller.dispose();
      oa.hold.prepareImport.resolve(); await running; await oa.settle();
      return { ...out, dialogs: oa.root.children.length, commits: oa.count('commitImport'), errors: __testErrors };
    })()`);
    assert.deepEqual(result, { leave: 'blocked', dialogs: 0, commits: 0, errors: [] });
  });

  await test('线下调拨单：导入模板时重名留在命名弹窗并说明原因，改名后成功；取消时释放预检', async () => {
    await setup();
    const result = await js(`(async () => {
      let running = oa.controller.commands.importTemplate(); await oa.settle();
      const out = { title: oa.title(), initial: oa.$('[data-field="template-name"]').value, empty: oa.text() };
      oa.set('[data-field="template-name"]', 'SCB-SG', 'input'); oa.click('confirm'); await oa.settle();
      out.conflict = { title: oa.title(), error: oa.$('[data-role="error"]').textContent };
      oa.set('[data-field="template-name"]', 'UBS-SG 2', 'input');
      out.errorHidden = oa.$('[data-role="error"]').hidden;
      oa.click('confirm'); await running;
      out.status = oa.status();
      running = oa.controller.commands.importTemplate(); await oa.settle();
      oa.click('cancel'); await running;
      return { ...out, discard: oa.last('discardTemplateImport'), dialogs: oa.root.children.length };
    })()`);
    assert.deepEqual([result.title, result.initial], ['导入模板', 'UBS-SG']);
    assert.deepEqual(result.conflict, { title: '导入模板', error: '已有同名模板「SCB-SG」' });
    assert.equal(result.errorHidden, true);
    assert.equal(result.status, '模板「UBS-SG 2」已导入，请在【模板管理】→【修改】里设置映射关系');
    assert.deepEqual([result.discard, result.dialogs], ['tpl-1', 0]);
  });

  await test('线下调拨单：映射关系管理的选项与栏目按需求固定，取值方式切走再切回内容还在，提交所选方式', async () => {
    await setup();
    const result = await js(`(async () => {
      oa.controller.commands.manageTemplates(); await oa.settle();
      const out = { stale: oa.$('.offline-allocation-stale').textContent };
      oa.$('[data-template-action="edit"]').click(); await oa.settle();
      const labels = (selector) => [...oa.$(selector).options].map((item) => item.textContent);
      out.title = oa.title();
      out.payment = labels('tr[data-field="payment_method"] .mapping-select');
      out.trade = labels('tr[data-field="trade_time"] .mapping-select');
      out.remark = { text: oa.$('tr[data-field="remark"] .mapping-select').selectedOptions[0].textContent, stale: oa.$('tr[data-field="remark"] .mapping-select').classList.contains('is-stale') };
      const rows = [...oa.top().querySelectorAll('tbody > tr')].slice(oa.fields.length);
      out.sections = rows.map((row) => (row.querySelector('strong') || row.querySelector('.mapping-toggle-text') || row.cells[0]).textContent.trim());
      oa.set('tr[data-field="payment_method"] .mapping-select', '线上');
      oa.set('tr[data-field="trade_time"] .mapping-select', 'column:Date');
      oa.set('tr[data-field="clearing_mode"] .mapping-select', 'mode:fixed');
      oa.set('tr[data-field="clearing_mode"] .offline-allocation-fixed-value', 'RTGS', 'input');
      oa.set('tr[data-field="clearing_mode"] .mapping-select', 'column:固定值');
      out.columnNamedLikeMode = oa.$('tr[data-field="clearing_mode"] .offline-allocation-fixed-value').hidden;
      oa.set('tr[data-field="clearing_mode"] .mapping-select', 'mode:fixed');
      out.keptFixed = oa.$('tr[data-field="clearing_mode"] .offline-allocation-fixed-value').value;
      oa.set('tr[data-field="remark"] .mapping-select', 'mode:concat');
      oa.$('tr[data-field="remark"] .concat-picker-trigger').click();
      const pick = (name) => [...oa.top().querySelectorAll('tr[data-field="remark"] .concat-picker-option')].find((item) => item.lastElementChild.textContent === name).click();
      pick('Narrative'); pick('Date');
      out.concat = oa.$('tr[data-field="remark"] .concat-preview').textContent;
      oa.$('[data-role="row-filter"] input').click(); await oa.settle();
      out.filterTitle = oa.title();
      out.filterText = oa.text();
      oa.click('cancel'); await oa.settle();
      out.filterUnchecked = oa.$('[data-role="row-filter"] input').checked === false;
      oa.results.saveMappings = [{ status: 'failed', message: '映射有误，未保存', detailLines: ['「付款金额」没有选择'] }];
      oa.click('save'); await oa.settle();
      out.failure = { title: oa.title(), text: oa.text() };
      oa.click('confirm'); await oa.settle();
      oa.click('save'); await oa.settle();
      out.after = oa.title();
      out.payload = oa.last('saveMappings');
      return out;
    })()`);
    assert.equal(result.stale, '1 处映射的列已不在表头里，请点【修改】重新选择');
    assert.equal(result.title, '映射关系管理 - SCB-SG');
    assert.deepEqual(result.payment, ['线下', '线上']);
    assert.deepEqual(result.trade, ['', '逻辑取值', '需要拼接字段', '字段筛选特征值', '固定值', 'Date', 'Amount', 'Narrative', '固定值（账单的列）']);
    assert.deepEqual(result.remark, { text: 'Old Column（已删除）', stale: true });
    assert.deepEqual(result.sections, ['账单预处理', '过滤账单', '个性化映射设置', '特征值设置', '存在特殊日期格式']);
    assert.deepEqual([result.columnNamedLikeMode, result.keptFixed, result.concat], [true, 'RTGS', 'Narrative Date']);
    assert.equal(result.filterTitle, '过滤规则设置');
    assert.doesNotMatch(result.filterText, /单一日期/);
    assert.equal(result.filterUnchecked, true);
    assert.equal(result.failure.title, '保存失败');
    assert.match(result.failure.text, /「付款金额」没有选择/);
    assert.equal(result.after, '模板管理');
    assert.deepEqual(result.payload, {
      templateId: 1,
      mappings: [
        { field: 'payment_method', mode: 'option', sources: [], value: '线上' },
        { field: 'trade_time', mode: 'column', sources: ['Date'], value: '' },
        { field: 'payment_amount', mode: '', sources: [], value: '' },
        { field: 'clearing_mode', mode: 'fixed', sources: [], value: 'RTGS' },
        { field: 'remark', mode: 'concat', sources: ['Narrative', 'Date'], value: '' }
      ],
      rowFilter: { enabled: false, rules: [] },
      dateFormat: 'auto'
    });
  });

  await test('线下调拨单：账户映射有未保存的修改时，切换模板先确认；保存只提交当前模板', async () => {
    await setup();
    const result = await js(`(async () => {
      await oa.controller.commands.accountMappings(); await oa.settle();
      const out = { headers: [...oa.top().querySelectorAll('th')].map((item) => item.textContent) };
      oa.$('[data-account-action="edit"]').click();
      oa.set('[data-field="officeAccount"]', ' MO-2 ', 'input');
      oa.set('[data-role="template-select"]', '2'); await oa.settle();
      out.confirm = oa.title();
      oa.click('cancel'); await oa.settle();
      out.kept = { template: oa.$('[data-role="template-select"]').value, value: oa.$('[data-field="officeAccount"]').value };
      oa.click('save'); await oa.settle();
      out.saved = { payload: oa.last('saveAccountMappings'), text: oa.text() };
      oa.click('confirm'); await oa.settle();
      oa.set('[data-role="template-select"]', '2'); await oa.settle();
      out.switched = { title: oa.title(), rows: oa.top().querySelectorAll('[data-role="account-row"]').length };
      return out;
    })()`);
    assert.deepEqual(result.headers, ['网银账单账户号', '中台账户号', '执行操作']);
    assert.equal(result.confirm, '切换模板');
    assert.deepEqual(result.kept, { template: '1', value: ' MO-2 ' });
    assert.deepEqual(result.saved.payload, { templateId: 1, accountMappings: [{ billAccount: '0012345678', officeAccount: 'MO-2' }] });
    assert.match(result.saved.text, /已保存 1 条账户映射/);
    assert.deepEqual(result.switched, { title: '账户映射', rows: 0 });
  });

  await test('线下调拨单：模板管理没有更新时间，左下角【调拨策略表】按模板维护；只有付款、收款账户能取调拨策略表', async () => {
    await setup();
    const result = await js(`(async () => {
      oa.fields = [{ key: 'payer_account', label: '付款账户（卡号）', kind: 'account' }, { key: 'payee_account', label: '收款账户（卡号）', kind: 'account' }, { key: 'remark', label: '附言', kind: 'text' }];
      oa.controller.commands.manageTemplates(); await oa.settle();
      const texts = (selector) => [...oa.top().querySelectorAll(selector)].map((item) => item.textContent.trim());
      const out = { headers: texts('th'), text: oa.text(), buttons: texts('.dialog-actions button'),
        // 底栏两端对齐：第一项【调拨策略表】在左，其余三个在右侧一组。
        footer: [...oa.$('.dialog-actions.split').children].map((item) => item.textContent.replace(/\\s+/g, ' ').trim()) };
      oa.click('strategies'); await oa.settle();
      out.strategy = { title: oa.title(), headers: texts('th'), saved: texts('.offline-allocation-account-text'), dialogs: oa.root.children.length };
      // 「模板」下拉紧跟在标题右侧，用余额管理「渠道」的下拉框；正文上方不再单独占一行。
      out.header = { next: oa.$('.dialog-header .dialog-title').nextElementSibling === oa.$('label.account-mapping-template-select-wrapper'),
        inside: Boolean(oa.$('.dialog-header label.account-mapping-template-select-wrapper [data-role="template-select"]')), toolbar: Boolean(oa.top().querySelector('.offline-allocation-account-toolbar')) };
      oa.$('[data-account-action="add"]').click();
      const added = [...oa.top().querySelectorAll('[data-role="account-row"]')].at(-1);
      added.querySelector('[data-field="payerAccount"]').value = ' MO-2 ';
      added.querySelector('[data-field="payeeAccount"]').value = '<b>0088</b>';
      oa.set('[data-role="template-select"]', '2'); await oa.settle();
      out.confirm = { title: oa.title(), text: oa.text() };
      oa.click('cancel'); await oa.settle();
      // 悬停提示是当前模板的完整名称：取消切换时不变，切换后跟着变。
      const hover = () => { const select = oa.$('[data-role="template-select"]'); return [select.value, select.title === select.selectedOptions[0].textContent && select.title !== '']; };
      out.hover = [hover()];
      oa.results.saveAllocationStrategies = [{ status: 'failed', message: '【调拨策略表】第 2 行与第 1 行的付款账户相同（忽略空格）：MO-2' }];
      oa.click('save'); await oa.settle();
      out.failure = oa.text();
      oa.click('confirm'); await oa.settle();
      out.kept = oa.top().querySelectorAll('[data-role="account-row"]').length;
      oa.click('save'); await oa.settle();
      out.saved = { payload: oa.last('saveAllocationStrategies'), text: oa.text() };
      oa.click('confirm'); await oa.settle();
      out.rendered = { texts: texts('.offline-allocation-account-text'), injected: oa.top().querySelectorAll('td b').length };
      oa.set('[data-role="template-select"]', '2'); await oa.settle();
      out.hover.push(hover());
      oa.click('return'); await oa.settle();
      out.back = oa.title();
      oa.$('[data-template-action="edit"]').click(); await oa.settle();
      const labels = (field) => [...oa.$('tr[data-field="' + field + '"] .mapping-select').options].map((item) => item.textContent);
      out.options = { payer: labels('payer_account'), payee: labels('payee_account'), remark: labels('remark') };
      oa.set('tr[data-field="payer_account"] .mapping-select', 'column:Narrative');
      oa.set('tr[data-field="payee_account"] .mapping-select', 'mode:strategy');
      out.editors = [...oa.$('tr[data-field="payee_account"]').querySelectorAll('[data-mode-editor]')].every((item) => item.hidden);
      oa.click('save'); await oa.settle();
      out.payload = oa.last('saveMappings').mappings.slice(0, 2);
      out.calls = [oa.count('saveAccountMappings'), oa.count('saveAllocationStrategies')];
      // 没有模板时没有可维护的策略表。
      oa.click('return'); await oa.settle();
      oa.templates = [];
      oa.controller.commands.manageTemplates(); await oa.settle();
      out.empty = [oa.$('[data-action="strategies"]').disabled, oa.$('[data-action="export-file"]').disabled, oa.$('[data-action="import-file"]').disabled];
      out.errors = __testErrors;
      return out;
    })()`);
    assert.deepEqual(result.headers, ['模板名称', '执行操作']);
    assert.doesNotMatch(result.text, /更新时间|2026-12-18/);
    assert.deepEqual(result.buttons, ['调拨策略表', '导入模板配置', '导出模板配置', '返回']);
    assert.deepEqual(result.footer, ['调拨策略表', '导入模板配置 导出模板配置 返回']);
    assert.deepEqual(result.strategy, { title: '调拨策略表', headers: ['付款账户（卡号）', '收款账户（卡号）', '执行操作'], saved: ['MO-1', '0099'], dialogs: 2 });
    assert.deepEqual(result.header, { next: true, inside: true, toolbar: false });
    assert.deepEqual(result.hover, [['1', true], ['2', true]]);
    assert.equal(result.confirm.title, '切换模板');
    assert.match(result.confirm.text, /当前模板的调拨策略表有修改还没保存/);
    assert.match(result.failure, /第 2 行与第 1 行的付款账户相同/);
    assert.equal(result.kept, 2);
    assert.deepEqual(result.saved.payload, { templateId: 1, allocationStrategies: [{ payerAccount: 'MO-1', payeeAccount: '0099' }, { payerAccount: 'MO-2', payeeAccount: '<b>0088</b>' }] });
    assert.match(result.saved.text, /已保存 2 条调拨策略(?!表)[\s\S]*已生成的调拨单不会跟着改.*请重新导入账单/);
    assert.deepEqual(result.rendered, { texts: ['MO-1', '0099', 'MO-2', '<b>0088</b>'], injected: 0 });
    assert.equal(result.back, '模板管理');
    assert.deepEqual(result.options.payer.slice(1, 6), ['逻辑取值', '需要拼接字段', '字段筛选特征值', '固定值', '取调拨策略表']);
    assert.deepEqual(result.options.payee, result.options.payer);
    assert.equal(result.options.remark.includes('取调拨策略表'), false);
    assert.equal(result.editors, true);
    assert.deepEqual(result.payload, [
      { field: 'payer_account', mode: 'column', sources: ['Narrative'], value: '' },
      { field: 'payee_account', mode: 'strategy', sources: [], value: '' }
    ]);
    assert.deepEqual(result.calls, [0, 2]);
    assert.deepEqual(result.empty, [true, true, false]);
    assert.deepEqual(result.errors, []);
  });

  await test('线下调拨单：调拨策略表有未保存的修改时，关闭前先确认；保存没完成时不能关闭、切换或再次保存；账户映射照旧直接关闭', async () => {
    await setup();
    const result = await js(`(async () => {
      const out = { ways: {} };
      oa.controller.commands.manageTemplates(); await oa.settle();
      const open = async () => { oa.click('strategies'); await oa.settle(); };
      const edit = () => { oa.$('[data-account-action="add"]').click(); [...oa.top().querySelectorAll('[data-field="payerAccount"]')].at(-1).value = 'MO-9'; };
      const ways = {
        return: () => oa.click('return'),
        close: () => oa.click('close'),
        escape: () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })),
        backdrop: () => oa.top().click()
      };
      await open();
      for (const [name, close] of Object.entries(ways)) {
        // 没有改动直接关；有改动先问，取消后改动还在，确认才关。
        const seen = [];
        close(); await oa.settle(); seen.push(oa.title());
        await open(); edit();
        close(); await oa.settle(); seen.push(oa.title(), oa.text().includes('当前模板的调拨策略表有修改还没保存，关闭后会丢失'));
        oa.click('cancel'); await oa.settle(); seen.push(oa.title(), oa.top().querySelectorAll('[data-role="account-row"]').length);
        close(); await oa.settle(); oa.click('confirm'); await oa.settle(); seen.push(oa.title());
        await open(); seen.push(oa.top().querySelectorAll('[data-role="account-row"]').length);
        out.ways[name] = seen;
      }
      // 保存还没返回：各种关闭、切换、重复保存都不起作用，也不弹确认。
      edit(); oa.top().querySelectorAll('[data-role="account-row"]')[1].querySelector('[data-field="payeeAccount"]').value = '0999';
      oa.hold.saveAllocationStrategies = oa.defer();
      oa.click('save'); await oa.settle();
      out.locked = [...oa.top().querySelectorAll('button, input, select')].every((item) => item.disabled);
      for (const close of Object.values(ways)) close();
      oa.click('save'); await oa.settle();
      out.saving = { title: oa.title(), dialogs: oa.root.children.length, saves: oa.count('saveAllocationStrategies') };
      oa.hold.saveAllocationStrategies.resolve(); await oa.settle();
      out.saved = oa.text();
      oa.click('confirm'); await oa.settle();
      out.unlocked = [...oa.top().querySelectorAll('button, input, select')].some((item) => item.disabled);
      oa.click('return'); await oa.settle();
      out.afterSave = oa.title();
      oa.click('return'); await oa.settle();
      await oa.controller.commands.accountMappings(); await oa.settle();
      oa.$('[data-account-action="edit"]').click(); oa.$('[data-field="officeAccount"]').value = 'MO-2';
      oa.click('return'); await oa.settle();
      out.accountMapping = oa.root.children.length;
      out.errors = __testErrors;
      return out;
    })()`);
    for (const way of ['return', 'close', 'escape', 'backdrop']) {
      assert.deepEqual(result.ways[way], ['模板管理', '关闭调拨策略表', true, '调拨策略表', 2, '模板管理', 1], way);
    }
    assert.equal(result.locked, true);
    assert.deepEqual(result.saving, { title: '调拨策略表', dialogs: 2, saves: 1 });
    assert.match(result.saved, /已保存 2 条调拨策略/);
    assert.deepEqual([result.unlocked, result.afterSave, result.accountMapping, result.errors], [false, '模板管理', 0, []]);
  });

  await test('线下调拨单：调拨策略表已保存、只是没能重新读出来：说明已保存并关闭弹窗，模板管理重新读取，不再问放弃修改', async () => {
    await setup();
    const result = await js(`(async () => {
      const out = {};
      oa.controller.commands.manageTemplates(); await oa.settle();
      oa.click('strategies'); await oa.settle();
      oa.$('[data-account-action="edit"]').click(); oa.$('[data-field="payeeAccount"]').value = 'AFTER';
      oa.results.saveAllocationStrategies = [{ status: 'success', templateId: 1 }];
      const reads = oa.count('listTemplates');
      oa.templates[0].allocationStrategies = [{ payerAccount: 'MO-1', payeeAccount: 'AFTER' }];
      oa.click('save'); await oa.settle();
      out.saved = { title: oa.title(), text: oa.text(), reads: oa.count('listTemplates') - reads };
      oa.click('confirm'); await oa.settle();
      out.back = [oa.title(), oa.root.children.length];
      oa.click('strategies'); await oa.settle();
      out.reopened = [...oa.top().querySelectorAll('.offline-allocation-account-text')].map((item) => item.textContent);
      out.errors = __testErrors;
      return out;
    })()`);
    assert.equal(result.saved.title, '保存完成');
    assert.match(result.saved.text, /调拨策略表已保存，但重新读取失败，请重新打开核对/);
    assert.equal(result.saved.reads, 1);
    assert.deepEqual(result.back, ['模板管理', 1]);
    assert.deepEqual(result.reopened, ['MO-1', 'AFTER']);
    assert.deepEqual(result.errors, []);
  });

  // v3.2.35：与网银账单共用「特征值管理」
  await test('线下调拨单：没有特征值时【管理】打开即为新增；可选「取筛选字段的部分值作为特征值」，保存时带起始位', async () => {
    await setup();
    const result = await js(`(async () => {
      const out = {};
      oa.controller.commands.manageTemplates(); await oa.settle();
      oa.$('[data-template-action="edit"]').click(); await oa.settle();
      oa.$('[data-role="feature-filter-setting"] button').click(); await oa.settle();
      const q = (selector) => oa.top().querySelector('.feature-filter-card ' + selector);
      const set = (selector, value, type) => { q(selector).value = value; q(selector).dispatchEvent(new Event(type, { bubbles: true })); };
      out.opened = { hidden: q('.feature-filter-body').hidden, separator: q('.feature-filter-separator').value, focused: document.activeElement === q('.feature-filter-name'),
        sources: [...q('.feature-filter-source').options].map((option) => option.value), last: q('.feature-filter-separator').lastElementChild.textContent };
      set('.feature-filter-name', '尾号', 'input'); set('.feature-filter-source', 'Narrative', 'change'); set('.feature-filter-separator', 'partial', 'change');
      set('.feature-filter-sample', 'TT-00123', 'input'); set('.refund-fv-partial-start', '4', 'input');
      out.preview = q('[data-role="partial-preview"]').textContent;
      q('[data-action="save"]').click(); await oa.settle();
      out.saved = oa.last('saveFeatureFilters');
      out.errors = __testErrors;
      return out;
    })()`);
    assert.deepEqual(result.opened, { hidden: false, separator: 'space', focused: true, sources: ['', 'Date', 'Amount', 'Narrative', '固定值'], last: '取筛选字段的部分值作为特征值' });
    assert.equal(result.preview, '00123');
    assert.deepEqual(result.saved, { templateId: 1, featureFilters: [
      { name: '尾号', sourceField: 'Narrative', separator: 'partial', length: null, letterPrefixCount: null, digitsOnly: false, sample: 'TT-00123', partialStart: 4 }] });
    assert.deepEqual(result.errors, []);
  });

  await test('线下调拨单：特征值已保存、关闭映射关系管理后读不到最新列表：模板管理停在重试，不留着旧的特征值再改再存', async () => {
    await setup();
    const result = await js(`(async () => {
      const failed = { status: 'failed', message: 'disk I/O error' };
      const rule = (length) => ({ id: '1', name: '账号', sourceField: 'Narrative', separator: '', length, letterPrefixCount: null, digitsOnly: true, sample: '' });
      oa.templates[0].featureFilters = [rule(2)];
      const out = {};
      oa.controller.commands.manageTemplates(); await oa.settle();
      oa.$('[data-template-action="edit"]').click(); await oa.settle();
      oa.$('[data-role="feature-filter-setting"] button').click(); await oa.settle();
      const card = oa.top().querySelector('.feature-filter-card');
      const length = card.querySelector('.feature-filter-length');
      length.value = '6'; length.dispatchEvent(new Event('input', { bubbles: true }));
      card.querySelector('[data-action="save"]').click(); await oa.settle();
      out.saved = oa.last('saveFeatureFilters').featureFilters.map((item) => Number(item.length));
      oa.templates = oa.templates.map((item) => (item.id === 1 ? { ...item, featureFilters: [rule(6)] } : item));
      // 关闭时读一次、模板管理再读一次，两次都失败。
      oa.results.listTemplates = [failed, failed];
      oa.click('return'); await oa.settle();
      out.failed = { title: oa.title(), text: oa.text(), edits: oa.top().querySelectorAll('[data-template-action="edit"]').length };
      oa.click('retry'); await oa.settle();
      oa.$('[data-template-action="edit"]').click(); await oa.settle();
      oa.$('[data-role="feature-filter-setting"] button').click(); await oa.settle();
      out.reopened = oa.top().querySelector('.feature-filter-length').value;
      out.errors = __testErrors;
      return out;
    })()`);
    assert.deepEqual(result.saved, [6]);
    assert.equal(result.failed.title, '模板管理');
    assert.match(result.failed.text, /disk I.O error/);
    assert.equal(result.failed.edits, 0);
    assert.equal(result.reopened, '6');
    assert.deepEqual(result.errors, []);
  });

  await test('线下调拨单：旧设置里带空字符的账号在界面上原样带回，不改它就保存时交给主进程拦下，不会变成截断后的账号', async () => {
    await setup();
    const result = await js(`(async () => {
      const nul = String.fromCharCode(0);
      oa.templates[0].accountMappings = [{ billAccount: '0012345678', officeAccount: 'MO-1' }, { billAccount: '0098765432', officeAccount: '00A' + nul + 'B' }];
      oa.fields = [...oa.fields, { key: 'payer_account', label: '付款账户（卡号）', kind: 'account' }];
      oa.templates[0].mappings = [...oa.templates[0].mappings, { field: 'payer_account', mode: 'fixed', sources: [], value: '99' + nul + '88' }];
      const out = {};
      await oa.controller.commands.accountMappings(); await oa.settle();
      oa.$('[data-account-action="edit"]').click(); oa.$('[data-field="officeAccount"]').value = 'MO-2';
      oa.click('save'); await oa.settle();
      out.accounts = oa.last('saveAccountMappings').accountMappings.map((item) => item.officeAccount.split(nul));
      oa.click('confirm'); await oa.settle(); oa.click('return'); await oa.settle();
      oa.controller.commands.manageTemplates(); await oa.settle();
      oa.$('[data-template-action="edit"]').click(); await oa.settle();
      oa.click('save'); await oa.settle();
      out.fixed = oa.last('saveMappings').mappings.find((item) => item.field === 'payer_account').value.split(nul);
      out.errors = __testErrors;
      return out;
    })()`);
    assert.deepEqual(result.accounts, [['MO-2'], ['00A', 'B']]);
    assert.deepEqual(result.fixed, ['99', '88']);
    assert.deepEqual(result.errors, []);
  });

  await test('线下调拨单：模板列表还在读取时点了导入模板配置又取消：列表读完后调拨策略表、导出模板配置照常可用', async () => {
    await setup();
    const result = await js(`(async () => {
      const disabled = () => ['strategies', 'export-file'].map((action) => oa.$('[data-action="' + action + '"]').disabled);
      const out = {};
      const listing = oa.hold.listTemplates = oa.defer();
      oa.controller.commands.manageTemplates(); await oa.settle();
      out.loading = disabled();
      const picking = oa.hold.prepareTemplateFileImport = oa.defer();
      oa.results.prepareTemplateFileImport = [{ status: 'cancelled' }];
      oa.click('import-file'); await oa.settle();
      listing.resolve(); await oa.settle();
      picking.resolve(); await oa.settle();
      out.after = disabled();
      oa.click('strategies'); await oa.settle();
      out.title = oa.title();
      out.errors = __testErrors;
      return out;
    })()`);
    assert.deepEqual([result.loading, result.after, result.title, result.errors], [[true, true], [false, false], '调拨策略表', []]);
  });

  await test('线下调拨单：导入模板配置前列出新增与覆盖，按文件版本说明调拨策略表会不会变；覆盖过模板的提醒重新导入账单', async () => {
    await setup();
    const result = await js(`(async () => {
      const out = {};
      oa.controller.commands.manageTemplates(); await oa.settle();
      oa.click('import-file'); await oa.settle();
      out.current = { title: oa.title(), text: oa.text() };
      oa.click('cancel'); await oa.settle();
      oa.results.prepareTemplateFileImport = [{ status: 'success', importToken: 'file-2', templateCount: 1, addedNames: [], replacedNames: ['SCB-SG'], hasStrategies: false, strategyKeptNames: ['SCB-SG'] },
        { status: 'success', importToken: 'file-3', templateCount: 1, addedNames: [], replacedNames: ['BNP-FR'], hasStrategies: false, strategyKeptNames: [] },
        { status: 'success', importToken: 'file-4', templateCount: 1, addedNames: ['DB-DE'], replacedNames: [], hasStrategies: true, strategyKeptNames: [] }];
      const accept = async () => { oa.click('confirm'); await oa.settle(); const text = oa.text(); oa.click('confirm'); await oa.settle(); return text; };
      oa.click('import-file'); await oa.settle();
      out.old = oa.text();
      out.oldDone = await accept();
      out.token = oa.last('commitTemplateFileImport');
      // 旧版文件覆盖的模板，策略表本来就是空的：同样不会被覆盖。
      oa.click('import-file'); await oa.settle();
      out.oldEmpty = oa.text();
      await accept();
      oa.click('import-file'); await oa.settle();
      out.added = oa.text();
      out.addedDone = await accept();
      out.errors = __testErrors;
      return out;
    })()`);
    assert.equal(result.current.title, '导入模板配置');
    assert.match(result.current.text, /新增：DB-DE 覆盖：SCB-SG 同名模板的表头、映射关系、账户映射与调拨策略表会被文件里的内容覆盖/);
    assert.match(result.old, /覆盖：SCB-SG（文件由旧版本导出，没有调拨策略表，保留现有的）/);
    assert.match(result.old, /同名模板的表头、映射关系与账户映射会被文件里的内容覆盖，调拨策略表不变/);
    assert.match(result.oldDone, /已导入 2 个模板[\s\S]*已生成的调拨单不会跟着改，要按新的设置生成，请重新导入账单/);
    assert.match(result.oldEmpty, /覆盖：BNP-FR 同名模板的表头、映射关系与账户映射会被文件里的内容覆盖，调拨策略表不变/);
    assert.doesNotMatch(result.added, /覆盖/);
    assert.doesNotMatch(result.addedDone, /重新导入账单/);
    assert.deepEqual([result.token, result.errors], [{ importToken: 'file-2' }, []]);
  });

  await test('线下调拨单：数据管理两栏默认当天、滚动续载、查询与清空日期，【导出】只用于调拨单且没有【导入】', async () => {
    await setup();
    const result = await js(`(async () => {
      const now = new Date(); const pad = (value) => String(value).padStart(2, '0');
      const out = { today: now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) };
      oa.controller.commands.openDataManager(); await oa.settle();
      out.first = { payload: oa.last('listRows'), count: oa.$('[data-role="count"]').textContent, exportDisabled: oa.$('[data-action="export"]').disabled,
        sections: [...oa.top().querySelectorAll('[data-section]')].map((item) => item.textContent), headers: [...oa.top().querySelectorAll('th')].map((item) => item.textContent),
        buttons: [...oa.top().querySelectorAll('.dialog-actions button')].map((item) => item.textContent) };
      const scroller = oa.$('[data-role="scroller"]');
      scroller.style.height = '200px'; scroller.style.overflow = 'auto';
      scroller.scrollTop = scroller.scrollHeight; scroller.dispatchEvent(new Event('scroll')); await oa.settle();
      out.more = { payload: oa.last('listRows'), rows: oa.top().querySelectorAll('tbody tr').length };
      oa.click('clear-date'); await oa.settle();
      out.allDates = oa.last('listRows').date;
      oa.click('export'); await oa.settle();
      out.exported = { payload: oa.last('exportData'), text: oa.text() };
      oa.click('confirm'); await oa.settle();
      oa.$('[data-section="files"]').click(); await oa.settle();
      out.files = { payload: oa.last('listSourceFiles'), exportDisabled: oa.$('[data-action="export"]').disabled, actions: [...oa.$('tbody tr').querySelectorAll('button')].map((item) => item.textContent) };
      scroller.dispatchEvent(new Event('scroll')); await oa.settle();
      out.staleScroll = oa.count('listSourceFiles');
      oa.$('[data-file-action="view"]').click(); await oa.settle();
      out.view = { title: oa.title(), injected: oa.top().querySelectorAll('td b').length, text: oa.text() };
      oa.click('return'); await oa.settle();
      oa.$('[data-file-action="delete"]').click(); await oa.settle();
      out.deleteConfirm = oa.text();
      oa.click('confirm'); await oa.settle();
      out.deleted = { payload: oa.last('deleteSourceFile'), text: oa.text() };
      oa.click('confirm'); await oa.settle();
      out.afterDelete = oa.$('[data-role="count"]').textContent;
      oa.click('return'); await oa.settle();
      out.dialogs = oa.root.children.length;
      out.leave = oa.controller.leave().status;
      out.errors = __testErrors;
      return out;
    })()`);
    assert.deepEqual([result.first.payload.date, result.first.payload.offset], [result.today, 0]);
    assert.deepEqual(result.first.sections, ['调拨单', '原始账单']);
    assert.deepEqual(result.first.headers, ['生成时间', '来源文件', '付款方式', '付款金额']);
    assert.deepEqual(result.first.buttons, ['删除', '导出', '返回']);
    assert.equal(result.first.exportDisabled, false);
    assert.equal(result.more.payload.offset, result.first.payload.limit);
    assert.ok(result.more.rows > result.first.payload.limit);
    assert.equal(result.allDates, '');
    assert.deepEqual(result.exported.payload, { section: 'rows', date: '' });
    assert.match(result.exported.text, /已导出全部调拨单 950 行：day\.xlsx/);
    assert.deepEqual([result.files.payload.date, result.files.exportDisabled, result.files.actions], [result.today, true, ['查看', '另存为', '删除']]);
    assert.equal(result.staleScroll, 1);
    assert.deepEqual([result.view.title, result.view.injected], ['SCB-SG.xlsx', 0]);
    assert.match(result.view.text, /<b>1<\/b>/);
    assert.match(result.deleteConfirm, /由它生成的 949 行调拨单会一并删除/);
    assert.deepEqual(result.deleted.payload, { fileId: 2, revision: 5 });
    assert.match(result.deleted.text, /一并删除调拨单 949 行/);
    assert.equal(result.afterDelete, '共 1 个文件');
    assert.deepEqual([result.dialogs, result.leave, result.errors], [0, 'left', []]);
  });

  await test('线下调拨单：数据管理【删除】删当前栏列出的全部数据；列表空、读取中、日期没填完整、查询词还没生效时不可用；先确认（默认停在取消），数据变过时刷新', async () => {
    await setup();
    const result = await js(`(async () => {
      const now = new Date(); const pad = (value) => String(value).padStart(2, '0');
      const out = { today: now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) };
      oa.hold.listRows = oa.defer();
      oa.controller.commands.openDataManager();
      const manager = oa.top();
      const q = (selector) => manager.querySelector(selector);
      const disabled = () => q('[data-action="delete-listed"]').disabled;
      out.loading = disabled();
      oa.hold.listRows.resolve(); delete oa.hold.listRows;
      await oa.settle();
      out.loaded = [disabled(), q('[data-action="delete-listed"]').title, q('[data-action="delete-listed"]').className, q('[data-role="count"]').textContent];

      // 滚动续载期间不可用，读完、失败后都恢复。
      const scroller = q('[data-role="scroller"]');
      scroller.style.height = '200px'; scroller.style.overflow = 'auto';
      const loadMore = async (reply) => {
        const gate = oa.hold.listRows = oa.defer();
        if (reply) oa.results.listRows = [reply];
        const before = oa.count('listRows');
        scroller.scrollTop = scroller.scrollHeight; scroller.dispatchEvent(new Event('scroll')); await oa.settle();
        const during = disabled();
        delete oa.hold.listRows; gate.resolve(); await oa.settle();
        return [oa.count('listRows') - before, during, disabled()];
      };
      out.loadingMore = [await loadMore({ status: 'failed', message: '读取失败' }), q('[data-role="count"]').textContent, await loadMore()];
      const search = q('[data-field="search"]');
      search.value = 'SCB';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      out.typing = disabled();
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await oa.settle();
      out.searched = disabled();
      const dateInput = q('[data-field="date"]');
      Object.defineProperty(dateInput, 'validity', { get: () => ({ badInput: true }), configurable: true });
      dateInput.dispatchEvent(new Event('input', { bubbles: true }));
      out.partialDate = disabled();
      delete dateInput.validity;
      dateInput.dispatchEvent(new Event('input', { bubbles: true }));

      q('[data-action="delete-listed"]').click(); await oa.settle();
      out.ask = { title: oa.title(), text: oa.text(), focus: document.activeElement?.dataset.action };
      oa.click('cancel'); await oa.settle();
      out.cancelled = oa.count('deleteData');
      q('[data-action="delete-listed"]').click(); await oa.settle();
      oa.click('confirm'); await oa.settle();
      out.done = { payload: oa.last('deleteData'), text: oa.text() };
      oa.click('confirm'); await oa.settle();

      q('[data-section="files"]').click(); await oa.settle();
      q('[data-action="clear-date"]').click(); await oa.settle();
      oa.results.deleteData = [{ status: 'failed', message: '数据已发生变化，请重新操作', code: 'state-changed' }];
      const lists = oa.count('listSourceFiles');
      q('[data-action="delete-listed"]').click(); await oa.settle();
      oa.click('confirm'); await oa.settle();
      out.stale = { title: oa.title(), reloaded: oa.count('listSourceFiles') - lists };
      oa.click('confirm'); await oa.settle();
      q('[data-action="delete-listed"]').click(); await oa.settle();
      out.askFiles = oa.text();
      oa.click('confirm'); await oa.settle();
      out.files = { payload: oa.last('deleteData'), text: oa.text() };
      oa.click('confirm'); await oa.settle();
      out.empty = [q('.offline-allocation-empty').textContent, disabled()];
      out.errors = __testErrors;
      return out;
    })()`);
    assert.deepEqual(result.loaded.slice(0, 3), [false, '删除所选日期、查询条件下的全部数据', 'danger-btn small']);
    assert.deepEqual(result.loadingMore, [[1, true, false], '续载失败：读取失败', [1, true, false]]);
    assert.deepEqual([result.loading, result.typing, result.searched, result.partialDate], [true, true, false, true]);
    assert.deepEqual([result.ask.title, result.ask.focus, result.cancelled], ['删除调拨单', 'cancel', 0]);
    assert.ok(result.ask.text.includes(`确认删除列出的 2 行调拨单？ 生成日期：${result.today} 查询条件：SCB 原始账单保留，「调拨单行数」随之减少；重新导入同一份账单可以再次生成。 删除后不可恢复。`), result.ask.text);
    assert.deepEqual(result.done.payload, { section: 'rows', date: result.today, query: 'SCB', expectedCount: 2, revision: 5 });
    assert.match(result.done.text, /已删除调拨单 2 行/);
    assert.deepEqual(result.stale, { title: '删除失败', reloaded: 1 });
    assert.match(result.askFiles, /确认删除列出的 2 份原始账单？ 导入日期：全部日期 由它们生成的 950 行调拨单会一并删除。 删除后不可恢复。/);
    assert.deepEqual(result.files.payload, { section: 'files', date: '', query: '', expectedCount: 2, revision: 6 });
    assert.match(result.files.text, /已删除 2 份原始账单，一并删除调拨单 950 行。 软件里存的 1 个账单文件暂时删不掉/);
    assert.deepEqual(result.empty, ['还没有导入的原始账单', true]);
    assert.deepEqual(result.errors, []);
  });
};
