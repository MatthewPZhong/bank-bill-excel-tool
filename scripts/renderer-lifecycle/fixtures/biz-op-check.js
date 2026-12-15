'use strict';

// 业务OP校验：真实控制器与弹窗宿主；API 为受控替身（数据在内存中），不读写用户文件。
module.exports = async ({ js, load, reset, assert, test }) => {
  // layout：用生产样式排版（数据管理的对齐与换行要量几何尺寸）。
  async function setup({ hold = [], layout = null } = {}) {
    await reset(`<div id="modalRoot"></div>
      <section id="fixtureBizOpPanel">
        <button id="bizOpCheckImportBtn">导入文件</button><button id="bizOpCheckRunBtn">开始运行</button>
        <button id="bizOpCheckExportBtn" disabled>导出结果</button><button id="bizOpCheckDataManagerBtn">数据管理</button>
        <div id="bizOpCheckStatusBox"><span class="status-box-text"></span></div>
      </section>`, layout ? { layout } : {});
    await js(`
      const results = [
        { id: 2, startDate: '2026-06-02', endDate: '2026-06-03', version: 1, buCount: 2, fullRows: 120, diffRows: 3,
          createdAt: '2026-06-04T01:00:00.000Z', reasons: [{ label: '金额不平', count: 2 }, { label: '缺起始OP', count: 1 }], stale: false },
        { id: 1, startDate: '2026-06-01', endDate: '2026-06-02', version: 1, buCount: 2, fullRows: 118, diffRows: 5,
          createdAt: '2026-06-03T01:00:00.000Z', reasons: [{ label: '金额不平', count: 5 }], stale: true }
      ];
      const longName = '业务OP账单_' + 'A'.repeat(120) + '.xlsx';
      window.bo = { calls: [], hold: {}, results: {},
        defer() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; },
        tick: () => new Promise((resolve) => setTimeout(resolve, 0)),
        state: { status: 'success', busy: null, opDates: ['2026-06-03', '2026-06-02', '2026-06-01'], flowDates: ['2026-06-03', '2026-06-02'], results },
        data: { status: 'success', results,
          op: [
            { id: 11, kind: 'OP', dataDate: '2026-06-03', buDisplay: 'BU-A', rowCount: 60, keyCount: 60, files: [longName], importedAt: '2026-06-04T00:30:00.000Z' },
            { id: 12, kind: 'OP', dataDate: '2026-06-03', buDisplay: 'BU-B', rowCount: 60, keyCount: 60, files: ['op-b.xlsx'], importedAt: '2026-06-04T00:30:00.000Z' }
          ],
          flow: [{ id: 21, kind: 'FLOW', dataDate: '2026-06-03', buDisplay: 'BU-A', rowCount: 30, keyCount: 20, files: ['flow.xlsx'], importedAt: '2026-06-04T00:31:00.000Z' }] }
      };
      for (const name of ${JSON.stringify(hold)}) bo.hold[name] = bo.defer();
      bo.respond = async (name, payload, fallback) => {
        bo.calls.push([name, payload]);
        if (bo.hold[name]) await bo.hold[name].promise;
        const queued = bo.results[name];
        const value = Array.isArray(queued) ? queued.shift() : queued;
        return JSON.parse(JSON.stringify(value || (typeof fallback === 'function' ? fallback() : fallback)));
      };
      bo.api = {
        getState: () => bo.respond('getState', undefined, () => bo.state),
        importFiles: () => bo.respond('importFiles', undefined, { status: 'success', message: '已导入 2 个文件，2 份数据（替换 0 份），共 120 行' }),
        cancel: () => bo.respond('cancel', undefined, { status: 'success' }),
        preflightRun: (payload) => bo.respond('preflightRun', payload, { status: 'ready', buCount: 2,
          startOp: [{ date: payload.startDate, buDisplay: 'BU-A', rows: 60, files: ['op-a.xlsx'] }],
          endOp: [{ date: payload.endDate, buDisplay: 'BU-A', rows: 60, files: ['op-a2.xlsx'] }],
          flows: [{ date: payload.endDate, bus: ['BU-A'] }], missing: [], warnings: ['BU-B 缺 2026-06-02 OP'], warningCount: 1, existingVersion: null }),
        run: (payload) => bo.respond('run', payload, { status: 'success', message: '运行完成',
          result: { ...results[0], id: 3, version: 2 } }),
        exportResult: (payload) => bo.respond('exportResult', payload, { status: 'success', rows: 3, message: '已导出 3 行：/fixture/结果表.xlsx' }),
        listData: () => bo.respond('listData', undefined, () => bo.data),
        deleteData: (payload) => bo.respond('deleteData', payload, { status: 'success', datasets: (payload.datasetIds || []).length, results: (payload.resultIds || []).length })
      };
      bo.count = (name) => bo.calls.filter((call) => call[0] === name).length;
      bo.last = (name) => bo.calls.filter((call) => call[0] === name).at(-1)?.[1];
      bo.root = document.getElementById('modalRoot');
      bo.top = () => bo.root.lastElementChild;
      bo.title = () => bo.top()?.querySelector('.dialog-title')?.textContent || '';
      bo.text = () => (bo.top()?.textContent || '').replace(/\\s+/g, ' ').trim();
      bo.button = (action) => bo.top().querySelector('[data-action="' + action + '"]');
      bo.click = (action) => { const button = bo.button(action); if (!button) throw new Error('缺少按钮 ' + action); button.click(); };
      bo.status = () => document.querySelector('#bizOpCheckStatusBox .status-box-text').textContent;
      bo.tone = () => document.getElementById('bizOpCheckStatusBox').dataset.tone;
      bo.disabled = () => ['Import', 'Run', 'Export', 'DataManager'].map((name) => document.getElementById('bizOpCheck' + name + 'Btn').disabled);
      bo.settle = async () => { for (let index = 0; index < 6; index += 1) await bo.tick(); };
      void 0;`);
    await load('src/renderer-biz-op-check.js');
    await js(`bo.controller = window.__bizOpCheckController.createBizOpCheckController({
      api: bo.api, panel: document.getElementById('fixtureBizOpPanel'), modalHost: window.__rendererModalHost }); void 0;`);
    await js('bo.controller.enter().then(() => void 0)');
  }

  await test('业务OP校验：导入进行中【导入文件】变为【取消导入】且离不开本模块；未通过校验列出明细与失败报告；与已有数据相同只提示', async () => {
    await setup({ hold: ['importFiles'] });
    const result = await js(`(async () => {
      const out = { welcome: bo.status(), initial: bo.disabled() };
      const importing = bo.controller.commands.import();
      await bo.settle();
      out.busy = { label: document.getElementById('bizOpCheckImportBtn').textContent, disabled: bo.disabled(), leave: bo.controller.leave().status };
      bo.results.cancel = [{ status: 'idle' }];
      document.getElementById('bizOpCheckImportBtn').click();
      await bo.settle();
      out.notAccepted = { status: bo.status(), label: document.getElementById('bizOpCheckImportBtn').textContent, disabled: bo.disabled()[0] };
      document.getElementById('bizOpCheckImportBtn').click();
      await bo.settle();
      out.cancelling = { calls: bo.count('cancel'), status: bo.status(), disabled: bo.disabled()[0] };
      bo.results.importFiles = { status: 'cancelled', message: '已取消' };
      bo.hold.importFiles.resolve();
      await importing;
      out.cancelled = { status: bo.status(), label: document.getElementById('bizOpCheckImportBtn').textContent, disabled: bo.disabled() };

      bo.results.importFiles = { status: 'rejected', errorCount: 25, reportPath: '/fixture/error-reports/2026-06-04/业务OP校验失败报告_20260604_093000.xlsx',
        errors: [{ file: 'op.xlsx', row: 3, kind: 'OP', message: '期末不等于期初加发生额，差额 1.00' }, { file: 'flow.xlsx', row: null, kind: null, message: '文件没有数据行' }] };
      await bo.controller.commands.import();
      out.rejected = { status: bo.status(), tone: bo.tone(), title: bo.title(), items: [...bo.top().querySelectorAll('li')].map((li) => li.textContent), text: bo.text() };
      bo.click('confirm');
      await bo.settle();
      bo.results.importFiles = { status: 'unchanged', files: 2, message: '与已有数据相同，未重新导入' };
      await bo.controller.commands.import();
      out.unchanged = { status: bo.status(), dialogs: bo.root.children.length };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.welcome, '欢迎使用小助手');
    assert.deepEqual(result.initial, [false, false, false, false]);
    assert.deepEqual(result.busy, { label: '取消导入', disabled: [false, true, true, true], leave: 'blocked' });
    assert.deepEqual(result.notAccepted, { status: '尚未开始读取文件，选好文件后可再点【取消导入】', label: '取消导入', disabled: false });
    assert.deepEqual(result.cancelling, { calls: 2, status: '正在取消导入…', disabled: true });
    assert.deepEqual(result.cancelled, { status: '已取消导入，本次未导入任何数据', label: '导入文件', disabled: [false, false, false, false] });
    assert.equal(result.rejected.tone, 'error');
    assert.match(result.rejected.status, /^导入未通过校验：25 处不合格，整批未导入。失败报告：\/fixture\/error-reports\//);
    assert.equal(result.rejected.title, '导入未通过校验');
    assert.deepEqual(result.rejected.items, ['op.xlsx，第 3 行，期末不等于期初加发生额，差额 1.00', 'flow.xlsx，文件没有数据行']);
    assert.match(result.rejected.text, /有 25 处不合格，整批未导入。这里列出前 2 处。/);
    assert.match(result.rejected.text, /完整明细见失败报告：\/fixture\/error-reports\/2026-06-04\/业务OP校验失败报告_20260604_093000\.xlsx/);
    assert.deepEqual(result.unchanged, { status: '所选 2 个文件与已有数据相同，未重新导入', dialogs: 0 });
    assert.deepEqual(result.errors, []);
  });

  await test('业务OP校验：开始运行默认最近两个 OP 日期；须先检查所需数据，缺数据不能运行，改日期后重新检查；完成后状态框写明行数与原因', async () => {
    await setup();
    const result = await js(`(async () => {
      const out = {};
      const running = bo.controller.commands.run();
      await bo.settle();
      const start = () => bo.top().querySelector('[data-field="start"]');
      const end = () => bo.top().querySelector('[data-field="end"]');
      out.opened = { title: bo.title(), start: start().value, end: end().value, runDisabled: bo.button('confirm').disabled };
      bo.results.preflightRun = [{ status: 'missing', buCount: 1, startOp: [], endOp: [], flows: [], missing: ['2026-06-01 没有 OP'], warnings: [], warningCount: 0, existingVersion: null }];
      start().value = '2026-06-01'; start().dispatchEvent(new Event('change'));
      bo.click('check');
      await bo.settle();
      out.missing = { text: bo.text(), runDisabled: bo.button('confirm').disabled };
      start().value = '2026-06-03'; start().dispatchEvent(new Event('change'));
      bo.click('check');
      await bo.settle();
      out.order = { text: bo.text(), checks: bo.count('preflightRun') };
      start().value = '2026-06-02'; start().dispatchEvent(new Event('change'));
      bo.click('check');
      await bo.settle();
      out.ready = { text: bo.text(), runDisabled: bo.button('confirm').disabled, focused: document.activeElement?.dataset.action };
      end().value = '2026-06-03'; end().dispatchEvent(new Event('change'));
      out.resetOnChange = { runDisabled: bo.button('confirm').disabled, cleared: !bo.top().querySelector('[data-role="preflight"]').textContent };
      bo.click('check');
      await bo.settle();
      bo.click('confirm');
      await running;
      out.run = bo.last('run');
      out.done = { status: bo.status(), tone: bo.tone(), dialogs: bo.root.children.length };

      bo.state = { ...bo.state, opDates: ['2026-06-03'] };
      await bo.controller.commands.run();
      out.tooFew = { title: bo.title(), text: bo.text() };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.deepEqual(result.opened, { title: '开始运行', start: '2026-06-02', end: '2026-06-03', runDisabled: true });
    assert.match(result.missing.text, /缺少以下数据，不能运行：\s*2026-06-01 没有 OP/);
    assert.equal(result.missing.runDisabled, true);
    assert.match(result.order.text, /起始日期须早于终止日期/);
    assert.equal(result.order.checks, 1, '起止日期顺序不对时不调用主进程');
    assert.match(result.ready.text, /所需数据齐全，共 2 个 BU。/);
    assert.match(result.ready.text, /以下 BU 数据不全，相关账户会标为缺 OP 或没有流水：\s*BU-B 缺 2026-06-02 OP/);
    assert.equal(result.ready.runDisabled, false);
    assert.equal(result.ready.focused, 'confirm');
    assert.deepEqual(result.resetOnChange, { runDisabled: true, cleared: true });
    assert.deepEqual(result.run, { startDate: '2026-06-02', endDate: '2026-06-03' });
    assert.deepEqual(result.done, { status: '运行完成 2026-06-02 ~ 2026-06-03 v2：全部 120 行，差异 3 行（金额不平 2 行，缺起始OP 1 行）', tone: 'success', dialogs: 0 });
    assert.equal(result.tooFew.title, '无法运行');
    assert.match(result.tooFew.text, /至少需要两个日期的 OP 数据才能运行/);
    assert.deepEqual(result.errors, []);
  });

  await test('业务OP校验：导出默认选最近一次结果；「输入已变更」先确认且默认按钮为取消，取消不导出，确认后带 confirmStale 再导出', async () => {
    await setup();
    const result = await js(`(async () => {
      const out = {};
      let exporting = bo.controller.commands.export();
      await bo.settle();
      const select = bo.top().querySelector('[data-field="result"]');
      out.opened = { title: bo.title(), selected: select.value, options: [...select.options].map((option) => option.textContent),
        mode: bo.top().querySelector('input[name="biz-op-check-mode"]:checked').value };
      select.value = '1';
      bo.top().querySelector('input[value="full"]').checked = true;
      bo.results.exportResult = [{ status: 'confirm-stale', version: 1 }];
      bo.click('confirm');
      await bo.settle();
      out.confirm = { title: bo.title(), focused: document.activeElement?.dataset.action, text: bo.text() };
      bo.click('cancel');
      await exporting;
      out.cancelled = { calls: bo.calls.filter((call) => call[0] === 'exportResult').map((call) => call[1]), dialogs: bo.root.children.length };

      exporting = bo.controller.commands.export();
      await bo.settle();
      bo.top().querySelector('[data-field="result"]').value = '1';
      bo.results.exportResult = [{ status: 'confirm-stale', version: 1 }];
      bo.click('confirm');
      await bo.settle();
      bo.click('confirm');
      await exporting;
      out.confirmed = { last: bo.last('exportResult'), status: bo.status(), tone: bo.tone() };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.deepEqual(result.opened, {
      title: '导出结果', selected: '2', mode: 'diff',
      options: ['2026-06-02 ~ 2026-06-03 v1，差异 3 行', '2026-06-01 ~ 2026-06-02 v1，差异 5 行（输入已变更）']
    });
    assert.equal(result.confirm.title, '输入已变更');
    assert.equal(result.confirm.focused, 'cancel');
    assert.match(result.confirm.text, /v1 所用的数据之后被重新导入或删除/);
    assert.deepEqual(result.cancelled, { calls: [{ resultId: 1, mode: 'full' }], dialogs: 0 });
    assert.deepEqual(result.confirmed.last, { resultId: 1, mode: 'diff', confirmStale: true });
    assert.equal(result.confirmed.status, '已导出 3 行：/fixture/结果表.xlsx');
    assert.equal(result.confirmed.tone, 'success');
    assert.deepEqual(result.errors, []);
  });

  await test('业务OP校验 数据管理：三栏 OP / 流水 / 结果；勾选后【删除所选】，确认后按 id 删除并刷新；结果栏胶囊居中、可单独删除', async () => {
    await setup({ layout: { width: 1240, height: 860 } });
    const result = await js(`(async () => {
      const out = {};
      bo.controller.commands.openDataManager();
      await bo.settle();
      const card = () => bo.top().querySelector('.biz-op-check-manager-card');
      const deleteButton = () => card().querySelector('[data-action="delete-selected"]');
      out.opened = { title: bo.title(), nav: [...card().querySelectorAll('[data-section]')].map((button) => button.textContent),
        heading: card().querySelector('[data-role="manager-title"]').textContent, count: card().querySelector('[data-role="count"]').textContent,
        headers: [...card().querySelectorAll('thead th')].map((th) => th.textContent.trim()), deleteDisabled: deleteButton().disabled };
      const header = card().querySelector('.biz-op-check-manager-toolbar h3').getBoundingClientRect();
      const firstCell = card().querySelector('tbody td input').getBoundingClientRect();
      out.headingAligned = Math.abs(header.left - firstCell.left) <= 1;
      const wrap = card().querySelector('.biz-op-check-table-wrap');
      out.longNameWraps = wrap.scrollWidth <= wrap.clientWidth + 1;
      card().querySelector('[data-role="select-all"]').click();
      out.selected = { deleteDisabled: deleteButton().disabled };
      deleteButton().click();
      await bo.settle();
      out.confirm = { title: bo.title(), text: bo.text() };
      bo.click('confirm');
      await bo.settle();
      out.deleted = { payload: bo.last('deleteData'), lists: bo.count('listData'), top: bo.title(), status: bo.status() };

      card().querySelector('[data-section="results"]').click();
      out.results = { heading: card().querySelector('[data-role="manager-title"]').textContent, deleteHidden: deleteButton().hidden,
        pills: [...card().querySelectorAll('.biz-op-check-state')].map((pill) => pill.textContent) };
      const th = [...card().querySelectorAll('thead th')].find((cell) => cell.textContent === '输入状态').getBoundingClientRect();
      const pill = card().querySelector('.biz-op-check-state').getBoundingClientRect();
      out.pillCentered = Math.abs((th.left + th.width / 2) - (pill.left + pill.width / 2)) <= 1;
      card().querySelector('[data-result-action="delete"][data-id="1"]').click();
      await bo.settle();
      out.resultConfirm = bo.title();
      bo.click('confirm');
      await bo.settle();
      out.resultDeleted = bo.last('deleteData');
      bo.click('return');
      await bo.settle();
      out.closed = bo.root.children.length;
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.deepEqual(result.opened, {
      title: '数据管理', nav: ['OP', '流水', '结果'], heading: 'OP', count: '共 2 份数据',
      headers: ['', '日期', 'BU', '行数', '来源文件', '导入时间'], deleteDisabled: true
    });
    assert.equal(result.headingAligned, true, '栏目名与第一列左缘对齐');
    assert.equal(result.longNameWraps, true, '长文件名换行，不撑出圆角框');
    assert.deepEqual(result.selected, { deleteDisabled: false });
    assert.equal(result.confirm.title, '删除OP数据');
    assert.match(result.confirm.text, /确认删除所选 2 份OP数据？/);
    assert.match(result.confirm.text, /已有的运行结果不受影响/);
    assert.deepEqual(result.deleted.payload, { datasetIds: [11, 12] });
    assert.equal(result.deleted.lists, 2);
    assert.equal(result.deleted.top, '数据管理');
    assert.equal(result.deleted.status, '已删除 2 份OP数据');
    assert.deepEqual(result.results.pills, ['当前', '输入已变更']);
    assert.equal(result.results.heading, '结果');
    assert.equal(result.results.deleteHidden, true);
    assert.equal(result.pillCentered, true, '状态胶囊与表头居中对齐');
    assert.equal(result.resultConfirm, '删除结果');
    assert.deepEqual(result.resultDeleted, { resultIds: [1] });
    assert.equal(result.closed, 0);
    assert.deepEqual(result.errors, []);
  });
};
