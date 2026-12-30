'use strict';

// 表格文件数据处理：真实控制器与弹窗宿主；API 为受控替身（数据在内存中），不读写用户文件。
const createTipsCheck = require('../tips-check');

module.exports = async ({ js, load, reset, assert, test, layout: page }) => {
  const tipsCheck = createTipsCheck({ js, assert, layout: page });
  // layout：用生产样式排版（数据管理的对齐要量几何尺寸）。
  async function setup({ hold = [], flows = true, layout = null } = {}) {
    await reset(`<div id="modalRoot"></div>
      <section id="fixtureTableFilePanel">
        <select id="tableFileProcessingFlowSelect"></select>
        <button id="tableFileProcessingImportBtn">导入文件</button><button id="tableFileProcessingRunBtn">开始运行</button>
        <button id="tableFileProcessingFlowSettingsBtn">流程设置</button><button id="tableFileProcessingDataManagerBtn">数据管理</button>
        <div id="tableFileProcessingStatusBox"><span class="status-box-text"></span></div>
      </section>`, layout ? { layout } : {});
    await js(`
      const flows = ${flows ? `[
        { id: 1, name: '月度流水拆分', chain: 'merge-split', chainLabel: '合并 → 拆分', format: 'xlsx' },
        { id: 2, name: '单文件按行拆', chain: 'split', chainLabel: '拆分', format: 'csv' }
      ]` : '[]'};
      const longName = '流水_' + 'A'.repeat(120) + '.xlsx';
      const runs = [
        { id: 12, flowName: '月度流水拆分', chain: 'merge-split', chainLabel: '合并 → 拆分', status: 'success', statusLabel: '成功', startedAtText: '2026-08-11 09:30:00',
          inputFileCount: 3, inputRowCount: 1234567, outputFileCount: 4, outputRowCount: 1234000, unmatchedRowCount: 567, durationText: '1 分 5 秒' },
        { id: 11, flowName: '月度流水拆分', chain: 'merge-split', chainLabel: '合并 → 拆分', status: 'error', statusLabel: '失败', startedAtText: '2026-08-11 09:10:00',
          inputFileCount: 2, inputRowCount: 0, outputFileCount: 0, outputRowCount: 0, unmatchedRowCount: 0, durationText: '2 秒' }
      ];
      window.tf = { calls: [], hold: {}, results: {},
        defer() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; },
        tick: () => new Promise((resolve) => setTimeout(resolve, 0)),
        state: { status: 'success', flows, selection: null, active: null, lastOutcome: null },
        flow: { id: 1, name: '月度流水拆分', chain: 'merge-split', config: { chain: 'merge-split', expectedHeaders: ['Currency', 'Region', 'Amount'], sampleFileName: '样例.xlsx',
          alsoOutputMerged: true,
          split: { mode: 'field', rowsPerFile: null, groups: [{ fileName: 'USD-HK', conditions: [{ field: 'Currency', values: ['USD'] }, { field: 'Region', values: ['HK', 'SG'] }] }] },
          output: { format: 'xlsx', fieldFormats: [{ field: 'Amount', type: 'number' }] },
          pivots: [{ sheetName: '按地区', rowFields: ['Region'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [{ field: 'Currency', op: 'in', values: ['USD', 'HKD'] }], totalRow: true }] } },
        records: {
          runs,
          inputs: [{ id: 1, flowName: '月度流水拆分', status: 'success', statusLabel: '成功', startedAtText: '2026-08-11 09:30:00', seq: 1, fileName: longName, byteSizeText: '1.2 GB', sheetCount: 3, rowCount: 1234567 }],
          outputs: [{ id: 1, flowName: '月度流水拆分', status: 'success', statusLabel: '成功', startedAtText: '2026-08-11 09:30:00', seq: 1, fileName: 'USD-HK.xlsx', kindLabel: '分组文件', byteSizeText: '300 MB', sheetCount: 2, rowCount: 1000000 }]
        },
        run: { ...runs[0], finishedAtText: '2026-08-11 09:31:05', outputDir: '/fixture/out/月度流水拆分_20260811_093000', message: '运行完成：输入 3 个文件 1,234,567 行',
          config: null,
          detail: { performance: { threads: 6, reason: '', rowsPerSecond: 18993 }, notes: ['「Amount」有 2 个值未转成数字，已保留原文本'],
            conservation: { inputRowCount: 1234567, mergedRowCount: 1234567, splitRowCount: 1234000, unmatchedRowCount: 567, balanced: true },
            unmatched: { rowCount: 567, comboCount: 2, fields: ['Currency', 'Region'], combos: [{ values: ['EUR', 'DE'], rowCount: 500 }, { values: ['USD', ''], rowCount: 67 }] } },
          inputs: [{ seq: 1, fileName: '流水_1.xlsx', byteSizeText: '1.2 GB', sheetCount: 3, rowCount: 1234567 }],
          outputs: [{ seq: 1, fileName: 'USD-HK.xlsx', kind: 'group', kindLabel: '分组文件', byteSizeText: '300 MB', sheetCount: 2, rowCount: 1000000 }] }
      };
      tf.run.config = tf.flow.config;
      for (const name of ${JSON.stringify(hold)}) tf.hold[name] = tf.defer();
      tf.respond = async (name, payload, fallback) => {
        tf.calls.push([name, payload]);
        if (tf.hold[name]) await tf.hold[name].promise;
        const queued = tf.results[name];
        const value = Array.isArray(queued) ? queued.shift() : queued;
        return JSON.parse(JSON.stringify(value || (typeof fallback === 'function' ? fallback(payload) : fallback)));
      };
      tf.api = {
        getState: (payload) => tf.respond('getState', payload, () => tf.state),
        getFlow: (id) => tf.respond('getFlow', id, () => ({ status: 'success', flow: tf.flow })),
        saveFlow: (payload) => tf.respond('saveFlow', payload, { status: 'success', id: 3, message: '已保存流程「新流程」' }),
        deleteFlow: (id) => tf.respond('deleteFlow', id, { status: 'success', message: '已删除流程「单文件按行拆」' }),
        readSampleHeaders: () => tf.respond('readSampleHeaders', undefined, { status: 'success', fileName: '样例.xlsx', headers: ['Currency', 'Region', 'Amount'] }),
        importFiles: (payload) => tf.respond('importFiles', payload, { status: 'success' }),
        run: (payload) => tf.respond('run', payload, { status: 'success', tone: 'success', runId: 12, outputDir: '/fixture/out/月度流水拆分_20260811_093000',
          message: '运行完成：输入 3 个文件 9 行，输出 3 个文件 9 行，行数核对一致。输出文件夹：月度流水拆分_20260811_093000',
          detailLines: ['输出位置：/fixture/out/月度流水拆分_20260811_093000'] }),
        cancel: () => tf.respond('cancel', undefined, { status: 'success', message: '正在取消…' }),
        listRecords: (payload) => tf.respond('listRecords', payload, (query) => ({ status: 'success', today: '2026-08-11', section: query.section, rows: tf.records[query.section] })),
        getRun: (id) => tf.respond('getRun', id, () => ({ status: 'success', run: tf.run })),
        deleteRuns: (payload) => tf.respond('deleteRuns', payload, { status: 'success', deleted: 1, message: '已删除 1 条执行记录（没有动输出目录里的文件）' }),
        exportRecords: (payload) => tf.respond('exportRecords', payload, { status: 'success', message: '已导出 2 条执行记录：/fixture/执行记录.xlsx' })
      };
      tf.count = (name) => tf.calls.filter((call) => call[0] === name).length;
      tf.last = (name) => tf.calls.filter((call) => call[0] === name).at(-1)?.[1];
      tf.root = document.getElementById('modalRoot');
      tf.top = () => tf.root.lastElementChild;
      tf.title = () => tf.top()?.querySelector('.dialog-title')?.textContent || '';
      tf.text = () => (tf.top()?.textContent || '').replace(/\\s+/g, ' ').trim();
      tf.items = () => [...tf.top().querySelectorAll('.table-file-detail-list li')].map((li) => li.textContent);
      tf.click = (action) => { const button = tf.top().querySelector('[data-action="' + action + '"]'); if (!button) throw new Error('缺少按钮 ' + action); button.click(); };
      tf.el = (name) => document.getElementById('tableFileProcessing' + name);
      tf.status = () => document.querySelector('#tableFileProcessingStatusBox .status-box-text').textContent;
      tf.tone = () => tf.el('StatusBox').dataset.tone;
      tf.labels = () => [tf.el('ImportBtn').textContent, tf.el('RunBtn').textContent];
      tf.disabled = () => ['FlowSelect', 'ImportBtn', 'RunBtn', 'FlowSettingsBtn', 'DataManagerBtn'].map((name) => tf.el(name).disabled);
      tf.settle = async () => { for (let index = 0; index < 8; index += 1) await tf.tick(); };
      tf.set = (path, value) => {
        const controls = [...tf.top().querySelectorAll('[data-path="' + path + '"]')];
        const control = controls.length > 1 ? controls.find((item) => item.value === value) : controls[0];
        if (!control) throw new Error('缺少控件 ' + path);
        if (control.type === 'radio' || control.type === 'checkbox') {
          control.checked = control.type === 'radio' ? true : Boolean(value);
          control.dispatchEvent(new Event('change', { bubbles: true }));
          return;
        }
        control.value = value;
        control.dispatchEvent(new Event(control.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
      };
      void 0;`);
    await load('src/renderer-table-file-processing.js');
    await js(`tf.controller = window.__tableFileProcessingController.createTableFileProcessingController({
      api: tf.api, panel: document.getElementById('fixtureTableFilePanel'), modalHost: window.__rendererModalHost }); void 0;`);
    await js('tf.controller.enter().then(() => void 0)');
  }

  await test('表格文件数据处理：没有流程时只开放流程设置与数据管理；换流程按新流程核对已选文件；读表头时【导入文件】变【取消导入】且离不开本模块；表头不符弹窗指出差异', async () => {
    await setup({ flows: false });
    const empty = await js(`({ status: tf.status(), disabled: tf.disabled(), options: tf.el('FlowSelect').options.length })`);
    assert.deepEqual(empty, { status: '请先在「流程设置」里新增流程', disabled: [true, true, true, false, false], options: 1 });

    await setup({ hold: ['importFiles'] });
    const result = await js(`(async () => {
      const select = tf.el('FlowSelect');
      const out = { welcome: tf.status(), initial: tf.disabled(), options: [...select.options].map((option) => option.textContent), title: select.title };
      select.value = '2';
      select.dispatchEvent(new Event('change'));
      await tf.settle();
      out.switched = tf.last('getState');
      select.value = '1';
      select.dispatchEvent(new Event('change'));
      await tf.settle();

      const importing = tf.controller.commands.import();
      await tf.settle();
      out.choosing = { labels: tf.labels(), disabled: tf.disabled(), leave: tf.controller.leave().status };
      tf.state.active = { kind: 'inspect', cancelRequested: false, progress: { phase: 'inspecting', fileIndex: 2, fileCount: 3, fileName: '流水_3.csv' } };
      await tf.controller.invalidate();
      out.inspecting = { labels: tf.labels(), disabled: tf.disabled(), status: tf.status() };
      tf.el('ImportBtn').click();
      await tf.settle();
      tf.state.active.cancelRequested = true;
      await tf.controller.invalidate();
      out.cancelling = { calls: tf.count('cancel'), status: tf.status(), importDisabled: tf.disabled()[1] };
      tf.state.active = null;
      tf.results.importFiles = [{ status: 'cancelled' }];
      tf.hold.importFiles.resolve();
      await importing;
      out.cancelled = { status: tf.status(), tone: tf.tone(), labels: tf.labels(), disabled: tf.disabled(), dialogs: tf.root.children.length };

      tf.state.selection = { fileCount: 3, ok: false, tone: 'error', message: '已选 3 个文件，其中 1 个表头与流程不一致',
        detailLines: ['流水_3.csv', '第 3 列：流程要求「Amount」，文件是「Amt」'] };
      await tf.controller.commands.import();
      out.mismatch = { title: tf.title(), items: tf.items(), status: tf.status(), tone: tf.tone() };
      tf.click('confirm');
      await tf.settle();
      tf.state.selection = { fileCount: 3, ok: true, tone: 'info', message: '已选 3 个文件（共 13.1 KB），表头与流程一致' };
      await tf.controller.commands.import();
      out.ok = { status: tf.status(), dialogs: tf.root.children.length };
      out.importPayload = tf.last('importFiles');
      tf.results.importFiles = [{ status: 'busy', message: '正在运行流程，请等它结束' }];
      await tf.controller.commands.import();
      out.busy = { title: tf.title(), tone: tf.top().querySelector('.table-file-message').dataset.tone };
      tf.click('confirm');
      await tf.settle();
      out.leave = tf.controller.leave().status;
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.welcome, '欢迎使用小助手');
    assert.deepEqual(result.initial, [false, false, false, false, false]);
    assert.deepEqual(result.options, ['月度流水拆分', '单文件按行拆']);
    assert.equal(result.title, '月度流水拆分（合并 → 拆分，输出 xlsx）');
    assert.deepEqual(result.switched, { flowId: 2 });
    assert.deepEqual(result.choosing, { labels: ['导入文件', '开始运行'], disabled: [true, true, true, true, true], leave: 'blocked' });
    assert.deepEqual(result.inspecting, { labels: ['取消导入', '开始运行'], disabled: [true, false, true, true, true], status: '正在读取表头：第 2/3 个文件 流水_3.csv' });
    assert.deepEqual(result.cancelling, { calls: 1, status: '正在取消…', importDisabled: true });
    assert.deepEqual(result.cancelled, { status: '已取消导入', tone: 'warning', labels: ['导入文件', '开始运行'], disabled: [false, false, false, false, false], dialogs: 0 });
    assert.deepEqual(result.mismatch, { title: '导入的文件有问题', items: ['流水_3.csv', '第 3 列：流程要求「Amount」，文件是「Amt」'],
      status: '已选 3 个文件，其中 1 个表头与流程不一致', tone: 'error' });
    assert.deepEqual(result.ok, { status: '已选 3 个文件（共 13.1 KB），表头与流程一致', dialogs: 0 });
    assert.deepEqual(result.importPayload, { flowId: 1 }, '导入时带上所选流程，文件记在它名下');
    assert.deepEqual(result.busy, { title: '导入失败', tone: 'warning' });
    assert.equal(result.leave, 'left');
    assert.deepEqual(result.errors, []);
  });

  await test('表格文件数据处理：运行中【开始运行】变【取消运行】并显示进度；磁盘空间不够先确认；完成后弹窗给出输出位置', async () => {
    await setup({ hold: ['run'] });
    const result = await js(`(async () => {
      const out = {};
      const running = tf.controller.commands.run();
      await tf.settle();
      tf.state.active = { kind: 'run', cancelRequested: false, threads: 6, threadReason: '',
        progress: { phase: 'reading', fileIndex: 1, fileCount: 3, fileName: '流水_1.xlsx', rowCount: 1234567, share: 0.31, rowsPerSecond: 12345, remainingMs: 1050000 } };
      await tf.controller.invalidate();
      out.running = { labels: tf.labels(), disabled: tf.disabled(), status: tf.status(), leave: tf.controller.leave().status };
      tf.state.active = { ...tf.state.active, threads: 1, threadReason: '数透表的行太多',
        progress: { phase: 'finishing', outputFileCount: 2, rowCount: 2000000, share: 0.8, remainingMs: 50000 } };
      await tf.controller.invalidate();
      out.finishing = tf.status();
      tf.el('RunBtn').click();
      await tf.settle();
      tf.state.active.cancelRequested = true;
      await tf.controller.invalidate();
      out.cancelling = { calls: tf.count('cancel'), status: tf.status(), runDisabled: tf.disabled()[2] };
      tf.state.active = null;
      tf.results.run = [{ status: 'cancelled', message: '已取消运行，没有留下输出文件' }];
      tf.hold.run.resolve();
      await running;
      out.cancelled = { status: tf.status(), tone: tf.tone(), labels: tf.labels(), dialogs: tf.root.children.length, payload: tf.last('run') };

      tf.results.run = [{ status: 'confirm', message: '目标磁盘剩余 1.0 GB，预计需要 5.0 GB', detailLines: ['输入文件共 2.5 GB'], warning: '空间不够时运行会中途失败。' }];
      const second = tf.controller.commands.run();
      await tf.settle();
      out.confirm = { title: tf.title(), text: tf.text(), focus: document.activeElement?.dataset.action };
      tf.click('cancel');
      await second;
      out.declined = { runs: tf.count('run'), dialogs: tf.root.children.length };

      tf.results.run = [{ status: 'confirm', message: '目标磁盘剩余 1.0 GB，预计需要 5.0 GB' }];
      const third = tf.controller.commands.run();
      await tf.settle();
      tf.state.lastOutcome = { runId: 12, tone: 'success', message: '运行完成：输入 3 个文件 9 行。输出文件夹：月度流水拆分_20260811_093000' };
      tf.click('confirm');
      await tf.settle();
      out.done = { payload: tf.last('run'), title: tf.title(), items: tf.items(), tone: tf.top().querySelector('.table-file-message').dataset.tone };
      tf.click('confirm');
      await third;
      await tf.settle();
      out.after = { status: tf.status(), tone: tf.tone(), disabled: tf.disabled() };

      tf.results.run = [{ status: 'error', message: '「拆分」流程一次只处理 1 个文件', detailLines: ['要处理多个文件请改用「合并 → 拆分」'] }];
      const failed = tf.controller.commands.run();
      await tf.settle();
      out.failed = { title: tf.title(), items: tf.items(), status: tf.status(), tone: tf.tone() };
      tf.click('confirm');
      await failed;
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.deepEqual(result.running, { labels: ['导入文件', '取消运行'], disabled: [true, true, false, true, true],
      status: '正在用 6 个线程处理第 1/3 个文件：\n流水_1.xlsx\n已读 1,234,567 行，每秒约 12,000 行\n总进度 31%，预计还需约 18 分钟', leave: 'blocked' });
    assert.equal(result.finishing, '正在收尾并核对：已完成 2 个输出文件\n共读入 2,000,000 行\n总进度 80%，预计还需不到 1 分钟\n改用一个线程的原因：数透表的行太多');
    assert.deepEqual(result.cancelling, { calls: 1, status: '正在取消…', runDisabled: true });
    assert.deepEqual(result.cancelled, { status: '已取消运行，没有留下输出文件', tone: 'warning', labels: ['导入文件', '开始运行'], dialogs: 0, payload: { flowId: 1 } });
    assert.equal(result.confirm.title, '磁盘空间可能不够');
    assert.match(result.confirm.text, /目标磁盘剩余 1\.0 GB，预计需要 5\.0 GB.*输入文件共 2\.5 GB.*空间不够时运行会中途失败。/);
    assert.equal(result.confirm.focus, 'cancel', '有风险的确认默认停在【取消】');
    assert.deepEqual(result.declined, { runs: 2, dialogs: 0 });
    assert.deepEqual(result.done, { payload: { flowId: 1, confirmLowSpace: true }, title: '运行完成',
      items: ['输出位置：/fixture/out/月度流水拆分_20260811_093000'], tone: 'success' });
    assert.deepEqual(result.after, { status: '运行完成：输入 3 个文件 9 行。输出文件夹：月度流水拆分_20260811_093000', tone: 'success', disabled: [false, false, false, false, false] });
    assert.deepEqual(result.failed, { title: '运行未完成', items: ['要处理多个文件请改用「合并 → 拆分」'], status: '运行未完成：「拆分」流程一次只处理 1 个文件', tone: 'error' });
    assert.deepEqual(result.errors, []);
  });

  await test('表格文件数据处理：流程设置按位次连续编号；新增流程把界面填写原样交给后端校验，不能保存时留在编辑页；修改流程回显；删除先确认', async () => {
    await setup();
    const result = await js(`(async () => {
      const out = {};
      tf.controller.commands.openFlowSettings();
      await tf.settle();
      const card = () => tf.root.querySelector('.table-file-flows-card');
      const rows = () => [...card().querySelectorAll('tbody tr')].map((row) => [...row.querySelectorAll('td')].slice(0, 3).map((cell) => cell.textContent.trim()));
      out.list = { title: tf.title(), headers: [...card().querySelectorAll('thead th')].map((th) => th.textContent), rows: rows(),
        footer: [...card().querySelectorAll('.dialog-actions button')].map((button) => button.textContent) };

      tf.click('add-flow');
      // 打开即聚焦「流程名称」，不靠下一帧补回（Windows 上隐藏窗口的帧可能来得晚）。
      out.blankFocusNow = document.activeElement?.dataset.path;
      await tf.settle();
      const body = () => tf.top().querySelector('[data-role="editor"]');
      const sections = () => [...body().querySelectorAll('.table-file-section h4')].map((heading) => heading.firstChild.textContent);
      out.blank = { title: tf.title(), sections: sections(), focus: document.activeElement?.dataset.path };
      tf.set('name', '新流程');
      tf.set('chain', 'merge-split');
      out.splitSections = sections();
      tf.click('read-sample');
      await tf.settle();
      out.sample = { chips: [...body().querySelectorAll('.table-file-chip')].map((chip) => chip.textContent), name: body().querySelector('[data-path="name"]').value };
      tf.set('alsoOutputMerged', true);
      tf.set('groups.0.fileName', 'USD');
      tf.set('groups.0.conditions.0.field', 'Currency');
      tf.set('groups.0.conditions.0.valuesText', 'USD\\nusd ');
      tf.click('add-condition');
      tf.set('groups.0.conditions.1.field', 'Region');
      tf.set('groups.0.conditions.1.valuesText', 'HK');
      tf.click('add-group');
      tf.set('groups.1.fileName', 'HKD');
      tf.set('groups.1.conditions.0.field', 'Region');
      tf.set('groups.1.conditions.0.valuesText', 'HK');
      tf.click('add-field-format');
      tf.set('fieldFormats.0.field', 'Amount');
      tf.click('add-pivot');
      tf.set('pivots.0.rowFields.0', 'Region');
      tf.set('pivots.0.valueFields.0.field', 'Amount');
      tf.click('add-filter');
      tf.set('pivots.0.filters.0.field', 'Currency');
      tf.set('pivots.0.filters.0.op', 'in');
      tf.set('pivots.0.filters.0.valuesText', 'USD\\nHKD');

      tf.results.saveFlow = [{ status: 'error', message: '分组 1「USD」与分组 2「HKD」可能同时命中同一行，不能保存',
        detailLines: ['两个分组要至少在一个共同字段上取值完全不同', '请调整其中一组的条件'] }];
      tf.click('save');
      await tf.settle();
      out.rejected = { title: tf.title(), items: tf.items(), payload: tf.last('saveFlow') };
      tf.click('confirm');
      await tf.settle();
      out.stillEditing = { title: tf.title(), fileName: body().querySelector('[data-path="groups.1.fileName"]').value };
      tf.set('format', 'csv');
      out.csvHint = /输出 csv 时不生效/.test(body().textContent);
      tf.state.flows = [...tf.state.flows, { id: 3, name: '新流程', chain: 'merge-split', chainLabel: '合并 → 拆分', format: 'csv' }];
      tf.click('save');
      await tf.settle();
      out.saved = { title: tf.title(), rows: rows(), format: tf.last('saveFlow').config.output.format, saves: tf.count('saveFlow') };

      card().querySelector('[data-flow-action="edit"][data-id="1"]').click();
      await tf.settle();
      out.edit = { title: tf.title(), loaded: tf.last('getFlow'), name: body().querySelector('[data-path="name"]').value,
        merged: body().querySelector('[data-path="alsoOutputMerged"]').checked,
        values: body().querySelector('[data-path="groups.0.conditions.1.valuesText"]').value,
        filter: body().querySelector('[data-path="pivots.0.filters.0.valuesText"]').value,
        format: body().querySelector('[data-path="fieldFormats.0.type"]').value };
      tf.click('cancel');
      await tf.settle();
      out.editCancelled = { title: tf.title(), saves: tf.count('saveFlow') };

      card().querySelector('[data-flow-action="delete"][data-id="2"]').click();
      await tf.settle();
      out.confirm = { title: tf.title(), text: tf.text(), focus: document.activeElement?.dataset.action };
      tf.state.flows = tf.state.flows.filter((flow) => flow.id !== 2);
      tf.click('confirm');
      await tf.settle();
      out.deleted = { payload: tf.last('deleteFlow'), rows: rows() };
      tf.click('return');
      await tf.settle();
      out.closed = { dialogs: tf.root.children.length, options: [...tf.el('FlowSelect').options].map((option) => option.textContent), status: tf.status() };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.deepEqual(result.list, { title: '流程设置', headers: ['序号', '流程名称', '处理链路', '执行操作'],
      rows: [['1', '月度流水拆分', '合并 → 拆分'], ['2', '单文件按行拆', '拆分']], footer: ['新增流程', '返回'] });
    assert.equal(result.blankFocusNow, 'name', '新增流程打开时同步聚焦「流程名称」');
    assert.deepEqual(result.blank, { title: '新增流程', sections: ['基本信息', '输出设置', '数透表'], focus: 'name' });
    assert.deepEqual(result.splitSections, ['基本信息', '拆分设置', '输出设置', '数透表']);
    assert.deepEqual(result.sample, { chips: ['Currency', 'Region', 'Amount'], name: '新流程' });
    assert.equal(result.rejected.title, '不能保存');
    assert.deepEqual(result.rejected.items, ['两个分组要至少在一个共同字段上取值完全不同', '请调整其中一组的条件']);
    assert.deepEqual(result.rejected.payload, {
      id: null, name: '新流程', chain: 'merge-split',
      config: {
        expectedHeaders: ['Currency', 'Region', 'Amount'], sampleFileName: '样例.xlsx', alsoOutputMerged: true,
        split: { mode: 'field', rowsPerFile: 500000, groups: [
          { fileName: 'USD', conditions: [{ field: 'Currency', values: 'USD\nusd ' }, { field: 'Region', values: 'HK' }] },
          { fileName: 'HKD', conditions: [{ field: 'Region', values: 'HK' }] }
        ] },
        output: { format: 'xlsx', fieldFormats: [{ field: 'Amount', type: 'number' }] },
        pivots: [{ sheetName: '汇总1', rowFields: ['Region'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }],
          filters: [{ field: 'Currency', op: 'in', values: 'USD\nHKD' }], totalRow: true }]
      }
    });
    assert.deepEqual(result.stillEditing, { title: '新增流程', fileName: 'HKD' });
    assert.equal(result.csvHint, true);
    assert.deepEqual(result.saved, { title: '流程设置', rows: [['1', '月度流水拆分', '合并 → 拆分'], ['2', '单文件按行拆', '拆分'], ['3', '新流程', '合并 → 拆分']], format: 'csv', saves: 2 });
    assert.deepEqual(result.edit, { title: '修改流程', loaded: 1, name: '月度流水拆分', merged: true, values: 'HK\nSG', filter: 'USD\nHKD', format: 'number' });
    assert.deepEqual(result.editCancelled, { title: '流程设置', saves: 2 });
    assert.equal(result.confirm.title, '删除流程');
    assert.match(result.confirm.text, /确认删除流程「单文件按行拆」？.*已有的执行记录不受影响。.*删除后不可恢复/);
    assert.equal(result.confirm.focus, 'cancel');
    assert.deepEqual(result.deleted, { payload: 2, rows: [['1', '月度流水拆分', '合并 → 拆分'], ['2', '新流程', '合并 → 拆分']] });
    assert.deepEqual(result.closed, { dialogs: 0, options: ['月度流水拆分', '新流程'], status: '已删除流程「单文件按行拆」' });
    assert.deepEqual(result.errors, []);
  });

  // release/v3.2.33 审查第 4 轮：读取流程返回前连点【修改】开出两个编辑窗，后保存的旧草稿覆盖先保存的设置；
  //   读取期间离开再进入本模块，旧请求返回时自行弹出编辑窗。
  await test('表格文件数据处理：读取流程时连点【修改】只开一个编辑窗；读取期间关掉流程设置、或离开再进入本模块，读到的结果不再弹出编辑窗', async () => {
    await setup({ hold: ['getFlow'] });
    const result = await js(`(async () => {
      const out = {};
      const card = () => tf.root.querySelector('.table-file-flows-card');
      const titles = () => [...tf.root.children].map((child) => child.querySelector('.dialog-title')?.textContent || '');
      const edit = () => card().querySelector('[data-flow-action="edit"][data-id="1"]').click();
      tf.controller.commands.openFlowSettings();
      await tf.settle();
      edit();
      edit();
      card().querySelector('[data-action="add-flow"]').click();
      await tf.settle();
      out.waiting = { titles: titles(), reads: tf.count('getFlow') };
      tf.hold.getFlow.resolve();
      await tf.settle();
      out.opened = { titles: titles(), reads: tf.count('getFlow') };
      tf.click('cancel');
      await tf.settle();

      tf.hold.getFlow = tf.defer();
      edit();
      await tf.settle();
      tf.click('return');
      await tf.settle();
      tf.hold.getFlow.resolve();
      await tf.settle();
      out.closedFirst = { titles: titles(), reads: tf.count('getFlow') };

      tf.controller.commands.openFlowSettings();
      await tf.settle();
      tf.hold.getFlow = tf.defer();
      edit();
      await tf.settle();
      out.leave = tf.controller.leave().status;
      await tf.controller.enter();
      tf.hold.getFlow.resolve();
      await tf.settle();
      out.reentered = { titles: titles(), reads: tf.count('getFlow') };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.deepEqual(result.waiting, { titles: ['流程设置'], reads: 1 });
    assert.deepEqual(result.opened, { titles: ['流程设置', '修改流程'], reads: 1 });
    assert.deepEqual(result.closedFirst, { titles: [], reads: 2 });
    assert.equal(result.leave, 'left');
    assert.deepEqual(result.reentered, { titles: [], reads: 3 });
    assert.deepEqual(result.errors, []);
  });

  await test('表格文件数据处理：换样例文件后，用到的字段不在新表头里时照样显示原字段并注明（含数透表的列字段），保存时交给后端指出', async () => {
    await setup();
    const result = await js(`(async () => {
      const out = {};
      tf.controller.commands.openFlowSettings();
      await tf.settle();
      tf.flow.config.pivots[0].rowFields = ['Currency'];
      tf.flow.config.pivots[0].columnField = 'Region';
      tf.root.querySelector('[data-flow-action="edit"][data-id="1"]').click();
      await tf.settle();
      const shown = (path) => { const select = tf.top().querySelector('[data-path="' + path + '"]'); return [select.value, select.selectedOptions[0].textContent, select.options[0].textContent]; };
      out.before = shown('pivots.0.columnField');
      tf.results.readSampleHeaders = [{ status: 'success', fileName: '新样例.xlsx', headers: ['Currency', 'Amount'] }];
      tf.click('read-sample');
      await tf.settle();
      out.column = shown('pivots.0.columnField');
      out.condition = shown('groups.0.conditions.1.field');
      out.row = shown('pivots.0.rowFields.0');
      tf.results.saveFlow = [{ status: 'error', message: '数透表 1 的列字段「Region」不在表头里', detailLines: [] }];
      tf.click('save');
      await tf.settle();
      out.sent = tf.last('saveFlow').config.pivots[0].columnField;
      tf.click('confirm');
      await tf.settle();
      tf.set('pivots.0.columnField', '');
      tf.click('save');
      await tf.settle();
      out.cleared = tf.last('saveFlow').config.pivots[0].columnField;
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.deepEqual(result.before, ['Region', 'Region', '不设列字段']);
    assert.deepEqual(result.column, ['Region', 'Region（不在表头里）', '不设列字段']);
    assert.deepEqual(result.condition, ['Region', 'Region（不在表头里）', '请选择字段']);
    assert.deepEqual(result.row, ['Currency', 'Currency', '请选择字段']);
    assert.equal(result.sent, 'Region');
    assert.equal(result.cleared, '');
    assert.deepEqual(result.errors, []);
  });

  await test('表格文件数据处理：数据管理三栏默认看当天；栏目名与首列对齐、状态胶囊与表头居中、长文件名换行；查看、删除、导出', async () => {
    await setup({ layout: { width: 1240, height: 860 } });
    const result = await js(`(async () => {
      const out = {};
      tf.controller.commands.openDataManager();
      await tf.settle();
      const card = () => tf.root.querySelector('.table-file-manager-card');
      const heading = () => card().querySelector('[data-role="manager-title"]');
      const headers = () => [...card().querySelectorAll('thead th')].map((th) => th.textContent.trim());
      const today = new Date();
      const todayText = [today.getFullYear(), String(today.getMonth() + 1).padStart(2, '0'), String(today.getDate()).padStart(2, '0')].join('-');
      out.opened = { title: tf.title(), nav: [...card().querySelectorAll('[data-section]')].map((button) => button.textContent), heading: heading().textContent,
        count: card().querySelector('[data-role="count"]').textContent, headers: headers(), query: tf.last('listRecords'), dateIsToday: tf.last('listRecords').date === todayText,
        footer: [...card().querySelectorAll('.table-file-manager-footer button')].map((button) => button.textContent),
        firstRow: [...card().querySelectorAll('tbody tr:first-child td')].slice(4, 7).map((cell) => cell.textContent.trim()) };
      const left = (element) => { const range = document.createRange(); range.selectNodeContents(element); return range.getBoundingClientRect().left; };
      out.headingAligned = Math.abs(left(heading()) - left(card().querySelector('tbody td'))) <= 1;
      const th = [...card().querySelectorAll('thead th')].find((cell) => cell.textContent.trim() === '结果').getBoundingClientRect();
      const pill = card().querySelector('.table-file-state').getBoundingClientRect();
      out.pillCentered = Math.abs((th.left + th.width / 2) - (pill.left + pill.width / 2)) <= 1;
      out.pills = [...card().querySelectorAll('.table-file-state')].map((item) => [item.textContent, item.dataset.state]);

      card().querySelector('[data-action="clear-date"]').click();
      await tf.settle();
      out.cleared = { date: tf.last('listRecords').date, clearDisabled: card().querySelector('[data-action="clear-date"]').disabled };

      card().querySelector('[data-run-action="view"][data-id="12"]').click();
      await tf.settle();
      out.detail = { title: tf.title(), id: tf.last('getRun'), text: tf.text() };
      tf.click('confirm');
      await tf.settle();

      card().querySelector('[data-run-action="delete"][data-id="11"]').click();
      await tf.settle();
      out.confirm = { title: tf.title(), text: tf.text() };
      tf.records.runs = tf.records.runs.filter((row) => row.id !== 11);
      tf.click('confirm');
      await tf.settle();
      out.deleted = { payload: tf.last('deleteRuns'), count: card().querySelector('[data-role="count"]').textContent, top: tf.title(), status: tf.status() };

      card().querySelector('[data-action="export"]').click();
      await tf.settle();
      out.exported = { payload: tf.last('exportRecords'), title: tf.title(), text: tf.text() };
      tf.click('confirm');
      await tf.settle();

      card().querySelector('[data-section="inputs"]').click();
      await tf.settle();
      const wrap = card().querySelector('.table-file-table-wrap');
      out.inputs = { heading: heading().textContent, headers: headers(), section: tf.last('listRecords').section, longNameWraps: wrap.scrollWidth <= wrap.clientWidth + 1 };
      card().querySelector('[data-section="outputs"]').click();
      await tf.settle();
      out.outputs = { heading: heading().textContent, headers: headers() };

      tf.results.listRecords = [{ status: 'error', message: '读取失败：数据库正忙' }];
      card().querySelector('[data-section="runs"]').click();
      await tf.settle();
      out.loadError = { text: card().querySelector('[data-role="manager-content"]').textContent.replace(/\\s+/g, ' ').trim(), exportDisabled: card().querySelector('[data-action="export"]').disabled };
      card().querySelector('[data-action="retry"]').click();
      await tf.settle();
      out.retried = card().querySelector('[data-role="count"]').textContent;
      tf.click('return');
      await tf.settle();
      out.closed = tf.root.children.length;
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.opened.title, '数据管理');
    assert.deepEqual(result.opened.nav, ['执行记录', '输入文件', '输出文件']);
    assert.equal(result.opened.heading, '执行记录');
    assert.equal(result.opened.count, '共 2 条');
    assert.deepEqual(result.opened.headers, ['运行时间', '流程名称', '处理链路', '结果', '输入', '输出', '未命中', '耗时', '操作']);
    assert.equal(result.opened.query.section, 'runs');
    assert.equal(result.opened.dateIsToday, true, '日期框默认当天');
    assert.deepEqual(result.opened.footer, ['导出', '返回']);
    assert.deepEqual(result.opened.firstRow, ['3 个 / 1,234,567 行', '4 个 / 1,234,000 行', '567 行']);
    assert.equal(result.headingAligned, true, '栏目名与第一列文字左缘对齐');
    assert.equal(result.pillCentered, true, '状态胶囊与表头居中对齐');
    assert.deepEqual(result.pills, [['成功', 'success'], ['失败', 'error']]);
    assert.deepEqual(result.cleared, { date: '', clearDisabled: true });
    assert.equal(result.detail.title, '查看执行记录');
    assert.equal(result.detail.id, 12);
    assert.match(result.detail.text, /输出位置\/fixture\/out\/月度流水拆分_20260811_093000/);
    assert.match(result.detail.text, /行数核对输入 1,234,567 行合并文件 1,234,567 行拆分文件合计 1,234,000 行，未命中 567 行核对结果：一致/);
    assert.match(result.detail.text, /未命中的行（567 行，共 2 种取值）/);
    assert.match(result.detail.text, /USD（空白）67/);
    assert.match(result.detail.text, /「Amount」有 2 个值未转成数字，已保留原文本/);
    assert.match(result.detail.text, /耗时1 分 5 秒处理方式6 个线程，平均每秒 18,993 行输出位置/);
    assert.match(result.detail.text, /当时的流程配置/);
    assert.equal(result.confirm.title, '删除执行记录');
    assert.match(result.confirm.text, /确认删除 2026-08-11 09:10:00「月度流水拆分」的执行记录？.*不会动输出目录里的文件/);
    assert.deepEqual(result.deleted, { payload: { ids: [11] }, count: '共 1 条', top: '数据管理', status: '已删除 1 条执行记录（没有动输出目录里的文件）' });
    assert.deepEqual(result.exported.payload, { section: 'runs', date: '', search: '' });
    assert.equal(result.exported.title, '已导出');
    assert.match(result.exported.text, /已导出 2 条执行记录：\/fixture\/执行记录\.xlsx/);
    assert.deepEqual(result.inputs, { heading: '输入文件', headers: ['运行时间', '流程名称', '顺序', '文件名', '大小', 'sheet 数', '行数'], section: 'inputs', longNameWraps: true });
    assert.deepEqual(result.outputs, { heading: '输出文件', headers: ['运行时间', '流程名称', '文件名', '类型', '大小', 'sheet 数', '行数', '输出文件夹'] });
    assert.deepEqual(result.loadError, { text: '读取失败：数据库正忙 重试', exportDisabled: true });
    assert.equal(result.retried, '共 1 条');
    assert.equal(result.closed, 0);
    assert.deepEqual(result.errors, []);
  });

  await test('表格文件数据处理：数据管理的日期只填了一半时不当成全部日期：列表不变、不导出并提示，【清空】后才列出全部', async () => {
    await setup();
    const result = await js(`(async () => {
      const out = {};
      tf.controller.commands.openDataManager();
      await tf.settle();
      const card = () => tf.root.querySelector('.table-file-manager-card');
      const q = (selector) => card().querySelector(selector);
      const dateInput = q('[data-field="date"]');
      dateInput.value = '2026-08-11';
      dateInput.dispatchEvent(new Event('change', { bubbles: true }));
      await tf.settle();
      out.dated = tf.last('listRecords').date;
      // 模拟原生日期框：填了一半时 value 为空、badInput 为真，程序给 value 赋值（包括空串）会清掉填了一半的内容。
      let partial = false;
      const nativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      Object.defineProperty(dateInput, 'validity', { get: () => ({ badInput: partial }), configurable: true });
      Object.defineProperty(dateInput, 'value', {
        get() { return nativeValue.get.call(this); },
        set(next) { partial = false; nativeValue.set.call(this, next); },
        configurable: true
      });
      const before = tf.count('listRecords');
      nativeValue.set.call(dateInput, '');
      partial = true;
      dateInput.dispatchEvent(new Event('change', { bubbles: true }));
      await tf.settle();
      q('[data-action="export"]').click();
      await tf.settle();
      out.partial = { reloads: tf.count('listRecords') - before, exports: tf.count('exportRecords'), title: tf.title(), text: tf.text() };
      tf.click('confirm');
      await tf.settle();
      out.clearEnabled = !q('[data-action="clear-date"]').disabled;
      q('[data-action="clear-date"]').click();
      await tf.settle();
      out.cleared = { partial, date: tf.last('listRecords').date, clearDisabled: q('[data-action="clear-date"]').disabled };
      // 已清空后再填一半：【清空】可用。
      partial = true;
      dateInput.dispatchEvent(new KeyboardEvent('keyup', { key: '2', bubbles: true }));
      out.clearEnabledFromEmpty = !q('[data-action="clear-date"]').disabled;
      q('[data-action="clear-date"]').click();
      await tf.settle();
      q('[data-action="export"]').click();
      await tf.settle();
      out.exported = tf.last('exportRecords');
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.dated, '2026-08-11');
    assert.deepEqual({ ...result.partial, text: '' }, { reloads: 0, exports: 0, title: '日期未填完整', text: '' });
    assert.match(result.partial.text, /请把日期填完整；要查看、导出全部日期的记录，请点【清空】/);
    assert.equal(result.clearEnabled, true);
    assert.deepEqual(result.cleared, { partial: false, date: '', clearDisabled: true });
    assert.equal(result.clearEnabledFromEmpty, true);
    assert.deepEqual(result.exported, { section: 'runs', date: '', search: '' });
    assert.deepEqual(result.errors, []);
  });

  await test('表格文件数据处理：离开模块关掉本模块的弹窗并停止轮询；销毁后入口不再响应、迟到的结果不改界面', async () => {
    await setup({ hold: ['getRun'] });
    const result = await js(`(async () => {
      const out = {};
      tf.controller.commands.openDataManager();
      await tf.settle();
      tf.root.querySelector('[data-run-action="view"][data-id="12"]').click();
      await tf.settle();
      out.stacked = tf.root.children.length;
      out.leave = tf.controller.leave().status;
      await tf.settle();
      out.afterLeave = tf.root.children.length;
      const before = tf.count('getState');
      tf.hold.getRun.resolve();
      await tf.settle();
      tf.el('DataManagerBtn').click();
      tf.el('RunBtn').click();
      await tf.settle();
      out.inactive = { dialogs: tf.root.children.length, runs: tf.count('run'), states: tf.count('getState') - before };

      await tf.controller.enter();
      tf.controller.commands.openFlowSettings();
      await tf.settle();
      out.reentered = tf.title();
      tf.controller.dispose();
      await tf.settle();
      const calls = tf.calls.length;
      tf.el('FlowSettingsBtn').click();
      tf.el('ImportBtn').click();
      await tf.settle();
      out.disposed = { dialogs: tf.root.children.length, newCalls: tf.calls.length - calls, enter: (await tf.controller.enter()).status };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.stacked, 2);
    assert.equal(result.leave, 'left');
    assert.equal(result.afterLeave, 0);
    assert.deepEqual(result.inactive, { dialogs: 0, runs: 0, states: 0 });
    assert.equal(result.reentered, '流程设置');
    assert.deepEqual(result.disposed, { dialogs: 0, newCalls: 0, enter: 'stale' });
    assert.deepEqual(result.errors, []);
  });

  const EDITOR_TIPS = [
    ['处理链路', '合并：多个文件合成一个文件。\n拆分：把 1 个文件按规则拆成多个文件。\n合并 → 拆分：多个文件按文件名排序后当成一个整体，再按规则拆成多个文件。'],
    ['样例文件', '选一个表头有代表性的文件，读出表头作为这个流程的预期表头。以后导入的文件表头必须与它完全一致。'],
    ['拆分方式', '按字段值：每个分组输出一个文件。一个分组里的条件要全部满足才算命中；两个分组不能同时命中同一行。没有命中任何分组的行不写进分组文件（勾了「同时输出合并文件」时仍在合并文件里），行数与取值会记在执行记录里。'],
    ['字段格式', '没有指定的字段跟随源文件（csv 来源全部是文本）。指定为「数字」后，转不成数字或超过 15 位的值保留原文本，并在状态框与执行记录里提示。'],
    ['数透表', '工具把汇总结果算好写成普通 sheet（不是 Excel 原生数透表）。每个输出文件各带各的，只汇总该文件的数据。']
  ];
  for (const theme of ['light', 'dark']) await test(`表格文件数据处理：流程编辑的说明在标签旁的 Tips 里，重绘后仍可悬停，气泡不撑大滚动区（${theme}）`, async () => {
    await setup({ layout: { width: 1240, height: 860, theme } });
    await js(`(async () => { tf.controller.commands.openFlowSettings(); await tf.settle(); tf.top().querySelector('[data-flow-action="edit"]').click(); await tf.settle(); })().then(() => void 0)`);
    const editor = `tf.top().querySelector('[data-role="editor"]')`;
    const height = await js(`${editor}.scrollHeight`);
    assert.deepEqual(await js(`[...${editor}.querySelectorAll('.table-file-hint')].map((hint) => hint.textContent)`), ['已读取 3 个字段（样例：样例.xlsx）']);
    await tipsCheck.checkLabelTips(editor, EDITOR_TIPS, { evidence: `table-file-editor-${theme}` });
    assert.equal(await js(`${editor}.scrollHeight`), height);
    // 输出 csv：字段格式换成「不生效」的提示并留在页面上，数透表的说明多一句
    await js(`tf.set('format', 'csv'); void 0;`);
    assert.deepEqual(await js(`[...${editor}.querySelectorAll('.table-file-hint')].map((hint) => hint.textContent)`),
      ['已读取 3 个字段（样例：样例.xlsx）', 'csv 里没有数据格式，这里的设置在输出 csv 时不生效。']);
    await tipsCheck.checkLabelTips(editor, [...EDITOR_TIPS.slice(0, 3), ['数透表', EDITOR_TIPS[4][1].replace(/。$/, '；输出 csv 时汇总另存为同名加「_汇总」的 xlsx。')]]);
  });
};
