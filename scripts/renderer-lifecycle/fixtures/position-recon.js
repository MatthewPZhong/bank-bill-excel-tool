'use strict';

const fs = require('node:fs');
const path = require('node:path');

// 平盘订单销账处理：真实控制器与弹窗宿主；API 为受控替身（状态在内存中按主进程的阶段推进），不读写用户文件。
module.exports = async ({ js, load, reset, assert, test, layout }) => {
  const tipsCheck = require('../tips-check')({ js, assert, layout });
  // stage：起始阶段。layout：用生产样式排版（配置 / 数据管理要量几何尺寸）。
  // before：进入模块之前执行的页面内代码。
  async function setup({ stage = 'ready', hold = [], layout = null, before = '' } = {}) {
    await reset(`<div id="modalRoot"></div>
      <section id="fixturePositionPanel">
        <select id="positionReconciliationFunctionSelect">
          <option value="position-order-writeoff" selected>平盘订单销账处理</option>
          <option value="position-fund-nature-check">平盘资金性质校验</option>
          <option value="position-diff-confirm">平盘对账差异确认</option>
        </select>
        <button id="positionReconciliationRunBtn">开始运行</button><button id="positionReconciliationTableManagerBtn">导入文件</button>
        <button id="positionReconciliationLinkedTableManagerBtn">导出文件</button><button id="positionReconciliationConfigBtn">配置/数据管理</button>
        <button id="positionReconciliationExportBtn">结果确认</button>
        <div id="positionReconciliationStatusBox"><span class="status-box-text">欢迎使用小助手</span></div>
      </section>`, layout ? { layout } : {});
    await js(`
      const stats = (extra = {}) => ({ rows: 7, participated: 6, writtenOff: 4, precise: 2, fuzzy: 2, manual: 0, missed: 2, adjustments: 0, emptyChannels: [],
        perChannel: [{ channel: 'JPM-US', rows: 7, participated: 6, precise: 2, fuzzy: 2, manual: 0, writtenOff: 4, missed: 2 }], ...extra });
      const profile = () => ({
        backfill: { 平盘交易单: { writeoffType: '交易对冲', linkIdField: '业务主键' }, 渠道账单: { writeoffType: '资金关联销账', linkIdField: '业务主键' } },
        precise: { featureValueMatchEnabled: false, featureValues: [], featureValueMatchRule: null, customRules: [] }, fuzzy: { dateTolerance: null } });
      const kinds = [['assignment', '平盘渠道分工表'], ['repair', '账单修复表'], ['statement', '平盘交易对账单'], ['source', '差错中心(平盘交易资金流)导出全量表']];
      window.pr = { calls: [], hold: {}, results: {},
        defer() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; },
        tick: () => new Promise((resolve) => setTimeout(resolve, 0)),
        imported: new Set(${JSON.stringify(stage === 'missing-inputs' ? ['assignment', 'repair'] : ['assignment', 'repair', 'statement', 'source'])}),
        selection: ${JSON.stringify(['missing-inputs', 'need-assignment'].includes(stage) ? null : { column: '现有分工', value: 'Alex' })},
        period: ${JSON.stringify(['missing-inputs', 'need-assignment', 'need-period'].includes(stage) ? null : '2026-12')},
        run: ${stage === 'pending-confirm'} ? { period: '2026-12', channels: ['JPM-US'], stats: stats(), adjustments: null, createdAt: '2026-12-21T18:05:00.000Z', revision: 'rev-0' } : null,
        keepOriginals: true, originals: [],
        batches: ${stage === 'confirmed'} ? [{ id: 1, batchNo: '2026-12v1', period: '2026-12', version: 1, channels: ['JPM-US'], stats: stats(), confirmedAt: '2026-12-21T18:10:00.000Z', current: true }] : [],
        config: { general: profile(), channels: {} },
        options: [{ column: '现有分工', values: [{ value: 'Alex', channels: ['JPM-US'] }, { value: 'Blake', channels: ['CITI-SG', 'DBS-SG'] }] },
          { column: '202609分工', values: [{ value: 'Blake', channels: ['JPM-US', 'CITI-SG', 'DBS-SG'] }] }]
      };
      for (const name of ${JSON.stringify(hold)}) pr.hold[name] = pr.defer();
      pr.channels = () => (pr.selection ? pr.options.find((item) => item.column === pr.selection.column).values.find((item) => item.value === pr.selection.value).channels : []);
      pr.view = () => {
        const latest = pr.batches[0] || null;
        const stage = pr.imported.size < 4 ? 'missing-inputs' : !pr.selection ? 'need-assignment' : !pr.period ? 'need-period'
          : pr.run ? 'pending-confirm' : latest && latest.current ? 'confirmed' : 'ready';
        return { status: 'success', busy: null, stage, configError: null, selection: pr.selection, channels: pr.channels(), period: pr.period, run: pr.run, latestBatch: latest, peerRuns: [], keepOriginals: pr.keepOriginals,
          inputs: kinds.map(([kind, label]) => ({ kind, label, imported: pr.imported.has(kind), fileName: pr.imported.has(kind) ? label + '.xlsx' : null,
            rowCount: pr.imported.has(kind) ? 12 : null, importedAt: pr.imported.has(kind) ? '2026-12-21T18:00:00.000Z' : null })) };
      };
      // 会让未确认结果作废的写入。
      pr.discard = () => { const had = Boolean(pr.run); pr.run = null; for (const batch of pr.batches) batch.current = false; return had; };
      pr.respond = async (name, payload, fallback) => {
        pr.calls.push([name, payload]);
        if (pr.hold[name]) await pr.hold[name].promise;
        const queued = pr.results[name];
        const value = Array.isArray(queued) ? queued.shift() : queued;
        return JSON.parse(JSON.stringify(value || fallback()));
      };
      const headers = (count) => Array.from({ length: count }, (_, index) => '列' + (index + 1));
      pr.api = {
        getState: () => pr.respond('getState', undefined, pr.view),
        importFile: (payload) => pr.respond('importFile', payload, () => { pr.imported.add(payload.kind); const runDiscarded = pr.discard();
          return { status: 'success', kind: payload.kind, rowCount: 12, runDiscarded, message: '已导入「' + kinds.find(([kind]) => kind === payload.kind)[1] + '」，共 12 行' }; }),
        cancel: () => pr.respond('cancel', undefined, () => ({ status: 'success' })),
        getAssignment: () => pr.respond('getAssignment', undefined, () => ({ status: 'success', imported: pr.imported.has('assignment'), fileName: '平盘渠道分工表.xlsx',
          importedAt: '2026-12-21T18:00:00.000Z', rowCount: 3, options: pr.options, selection: pr.selection, channels: pr.channels() })),
        saveAssignment: (payload) => pr.respond('saveAssignment', payload, () => { pr.selection = payload; pr.discard();
          return { status: 'success', selection: payload, channels: pr.channels(), message: '渠道分工已保存，共 ' + pr.channels().length + ' 个换汇渠道' }; }),
        savePeriod: (payload) => pr.respond('savePeriod', payload, () => { pr.period = payload.period; pr.discard(); return { status: 'success', period: payload.period, message: '对账账期已设为 ' + payload.period }; }),
        getConfig: () => pr.respond('getConfig', undefined, () => ({ status: 'success', config: pr.config, configError: null, channels: pr.channels(),
          options: { orderTypes: ['平盘交易单', '渠道账单'], writeoffTypes: { 平盘交易单: ['交易对冲', '其他'], 渠道账单: ['资金关联销账', '其他'] }, linkIdFields: ['业务主键', '订单号'],
            operators: ['等于', '包含'], fields: ['业务主键', '订单号', '关联原单号', '最新操作时间', '备注', '扩展信息'], separators: { '': '不拆分', space: '空格', slash: '/', partial: '取筛选字段的部分值作为特征值' },
            partialSeparator: 'partial', partialStartMax: 200, maxToleranceDays: 3660 } })),
        saveConfig: (payload) => pr.respond('saveConfig', payload, () => { pr.config = payload.config; pr.discard(); return { status: 'success', config: payload.config, message: '配置已保存' }; }),
        run: () => pr.respond('run', undefined, () => { pr.discard(); pr.run = { period: pr.period, channels: pr.channels(), stats: stats(), adjustments: null, createdAt: '2026-12-21T18:05:00.000Z', revision: 'rev-' + pr.count('run') };
          return { status: 'success', run: pr.run, message: '运行完成：待销账 6 行，精准命中 2 行，模糊命中 2 行，未命中 2 行' }; }),
        importAdjustments: () => pr.respond('importAdjustments', undefined, () => {
          pr.run.adjustments = { rows: 3, added: 1, changed: 0, cancelled: 1, unchanged: 1, halfPairs: 1, fileName: '待确认表.xlsx' };
          pr.run.stats = stats({ writtenOff: 4, fuzzy: 1, manual: 1, missed: 2, adjustments: 3, unbalancedLinkIds: 2,
            perChannel: [{ channel: 'JPM-US', rows: 7, participated: 6, precise: 2, fuzzy: 1, manual: 1, writtenOff: 4, missed: 2 }] });
          return { status: 'success', summary: pr.run.adjustments, run: pr.run, message: '已读取 2 行调整：新增销账 1 行，改值 0 行，取消销账 1 行；其中 1 行只调整了一对中的一行，请核对另一行' }; }),
        confirm: (payload) => pr.respond('confirm', payload, () => { const version = pr.batches.filter((batch) => batch.period === pr.run.period).length + 1;
          const batch = { id: pr.batches.length + 1, batchNo: pr.run.period + 'v' + version, period: pr.run.period, version, channels: pr.run.channels, stats: pr.run.stats,
            confirmedAt: '2026-12-21T18:10:00.000Z', current: true };
          pr.batches.unshift(batch); pr.run = null;
          return { status: 'success', batch, message: '已确认，批次 ' + batch.batchNo + '：销账 4 行（精准 2，模糊 1，人工调整 1）' }; }),
        exportFile: (payload) => pr.respond('exportFile', payload, () => ({ status: 'success', rows: 4, filePath: '/fixture/out.xlsx', message: '已导出 4 行：/fixture/out.xlsx' })),
        saveImportOptions: (payload) => pr.respond('saveImportOptions', payload, () => { pr.keepOriginals = payload.keepOriginals; return { status: 'success', ...payload, message: '已保存' }; }),
        deleteData: (payload) => pr.respond('deleteData', payload, () => {
          if (payload.target === 'run') { pr.run = null; return { status: 'success', message: '已删除 2026-12 待确认的运行结果' }; }
          if (payload.target === 'batch') { const batch = pr.batches.find((item) => item.id === payload.batchId); pr.batches = pr.batches.filter((item) => item !== batch);
            return { status: 'success', message: '已删除批次 ' + batch.batchNo }; }
          pr.imported.delete(payload.kind); const runDiscarded = pr.discard();
          return { status: 'success', runDiscarded, message: '已删除「' + kinds.find(([kind]) => kind === payload.kind)[1] + '」' }; }),
        listOriginals: () => pr.respond('listOriginals', undefined, () => ({ status: 'success', keepOriginals: pr.keepOriginals, files: pr.originals })),
        exportOriginal: (payload) => pr.respond('exportOriginal', payload, () => ({ status: 'success', filePath: '/fixture/origin.xlsx', message: '已导出：/fixture/origin.xlsx' })),
        listData: () => pr.respond('listData', undefined, () => ({ status: 'success', pending: pr.run, batches: pr.batches })),
        listRows: (payload) => pr.respond('listRows', payload, () => { const total = payload.channel ? 3 : 450; const offset = payload.offset || 0;
          const size = Math.min(payload.limit, total - offset); const width = payload.section === 'writeoff' ? 25 : 39;
          return { status: 'success', headers: headers(width), total, offset,
            rows: Array.from({ length: size }, (_, index) => Array.from({ length: width }, (_cell, col) => 'R' + (offset + index + 1) + 'C' + (col + 1))) }; })
      };
      pr.count = (name) => pr.calls.filter((call) => call[0] === name).length;
      pr.last = (name) => pr.calls.filter((call) => call[0] === name).at(-1)?.[1];
      pr.root = document.getElementById('modalRoot');
      pr.top = () => pr.root.lastElementChild;
      pr.title = () => pr.top()?.querySelector('.dialog-title')?.firstChild.textContent || '';
      pr.text = () => (pr.top()?.textContent || '').replace(/\\s+/g, ' ').trim();
      pr.button = (action) => pr.top().querySelector('[data-action="' + action + '"]');
      pr.click = (action) => { const button = pr.button(action); if (!button) throw new Error('缺少按钮 ' + action); button.click(); };
      pr.choose = (field, value) => { const select = pr.top().querySelector('[data-field="' + field + '"]'); select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); };
      pr.status = () => document.querySelector('#positionReconciliationStatusBox .status-box-text').textContent;
      pr.tone = () => document.getElementById('positionReconciliationStatusBox').dataset.tone;
      pr.ids = ['RunBtn', 'TableManagerBtn', 'LinkedTableManagerBtn', 'ConfigBtn', 'ExportBtn'];
      pr.disabled = () => pr.ids.map((name) => document.getElementById('positionReconciliation' + name).disabled);
      pr.press = (name) => document.getElementById('positionReconciliation' + name).click();
      pr.settle = async () => { for (let index = 0; index < 8; index += 1) await pr.tick(); };
      void 0;`);
    for (const file of ['src/renderer/multi-select.js', 'src/renderer-position-config-form.js', 'src/renderer-position-fund-nature.js', 'src/renderer-position-data-matching.js', 'src/renderer-position-reconciliation.js']) await load(file);
    await js(`pr.ui = window.__positionReconciliation.createPositionReconciliationUI({
      api: pr.api, panel: document.getElementById('fixturePositionPanel'), modalHost: window.__rendererModalHost }); void 0;`);
    await js(`${before}; pr.ui.enter().then(() => void 0)`);
  }

  await test('平盘订单销账处理 首次使用：缺表时不能运行；选分工先确认换汇渠道，再设账期，回主面板提示可运行，不自动运行', async () => {
    await setup({ stage: 'missing-inputs' });
    const result = await js(`(async () => {
      const out = { initial: { status: pr.status(), disabled: pr.disabled() } };
      pr.press('RunBtn'); await pr.settle();
      out.blocked = { title: pr.title(), text: pr.text(), runs: pr.count('run') };
      pr.click('confirm'); await pr.settle();

      pr.press('TableManagerBtn'); await pr.settle();
      out.importDialog = { title: pr.title(), states: [...pr.top().querySelectorAll('.position-recon-state')].map((item) => item.textContent),
        actions: [...pr.top().querySelectorAll('[data-kind]')].map((item) => item.textContent) };
      // 在系统选文件框里点了取消：状态框要从“正在导入”换回当前阶段的提示。
      pr.results.importFile = [{ status: 'cancelled' }];
      pr.top().querySelector('[data-kind="statement"]').click(); await pr.settle();
      out.cancelledImport = pr.status();
      pr.top().querySelector('[data-kind="statement"]').click(); await pr.settle();
      pr.top().querySelector('[data-kind="source"]').click(); await pr.settle();
      out.imported = { kinds: pr.calls.filter((call) => call[0] === 'importFile').map((call) => call[1].kind), status: pr.status(),
        states: [...pr.top().querySelectorAll('.position-recon-state')].map((item) => item.textContent) };
      pr.click('return'); await pr.settle();

      pr.press('RunBtn'); await pr.settle();
      out.assignment = { title: pr.title(), columns: [...pr.top().querySelector('[data-field="column"]').options].map((option) => option.value),
        values: [...pr.top().querySelector('[data-field="value"]').options].map((option) => option.value) };
      pr.click('confirm'); await pr.settle();
      out.needValue = { title: pr.title(), saves: pr.count('saveAssignment') };
      pr.click('confirm'); await pr.settle();
      pr.choose('value', 'Blake'); out.preview = pr.top().querySelector('[data-role="channels"]').textContent.replace(/\\s+/g, '');
      pr.click('confirm'); await pr.settle();
      out.confirmChannels = { title: pr.title(), text: pr.text(), saves: pr.count('saveAssignment') };
      pr.click('confirm'); await pr.settle();
      out.period = { title: pr.title(), saved: pr.last('saveAssignment') };
      pr.click('confirm'); await pr.settle();
      out.periodInvalid = { error: pr.top().querySelector('[data-role="period-error"]').textContent, saves: pr.count('savePeriod') };
      pr.choose('period-year', String(new Date().getFullYear())); pr.choose('period-month', '12');
      pr.click('confirm'); await pr.settle();
      out.done = { modals: pr.root.children.length, period: pr.last('savePeriod'), status: pr.status(), runs: pr.count('run'), disabled: pr.disabled() };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.match(result.initial.status, /请点击【导入文件】导入：平盘交易对账单、差错中心\(平盘交易资金流\)导出全量表。/);
    assert.deepEqual(result.initial.disabled, [false, false, true, false, true]);
    assert.deepEqual([result.blocked.title, result.blocked.runs], ['无法运行', 0]);
    assert.match(result.blocked.text, /平盘交易对账单/);
    assert.deepEqual(result.importDialog, { title: '导入文件', states: ['已导入', '已导入', '未导入', '未导入'], actions: ['重新导入', '重新导入', '导入', '导入'] });
    assert.match(result.cancelledImport, /^请点击【导入文件】导入：平盘交易对账单、差错中心\(平盘交易资金流\)导出全量表。$/);
    assert.deepEqual(result.imported.kinds, ['statement', 'statement', 'source']);
    assert.deepEqual(result.imported.states, ['已导入', '已导入', '已导入', '已导入']);
    assert.match(result.imported.status, /请点击【开始运行】选择渠道分工/);
    assert.deepEqual(result.assignment, { title: '选择渠道分工', columns: ['现有分工', '202609分工'], values: ['', 'Alex', 'Blake'] });
    assert.deepEqual(result.needValue, { title: '渠道分工', saves: 0 });
    assert.match(result.preview, /对应2个换汇渠道：CITI-SGDBS-SG/);
    assert.equal(result.confirmChannels.title, '确认渠道分工');
    assert.match(result.confirmChannels.text, /「现有分工：Blake」对应以下 2 个换汇渠道.*CITI-SG.*DBS-SG/);
    assert.equal(result.confirmChannels.saves, 0);
    assert.deepEqual(result.period, { title: '对账账期设置', saved: { column: '现有分工', value: 'Blake' } });
    assert.deepEqual(result.periodInvalid, { error: '请选择有效的对账账期', saves: 0 });
    assert.equal(result.done.modals, 0);
    assert.match(result.done.period.period, /^\d{4}-12$/);
    assert.match(result.done.status, /渠道分工「现有分工：Blake」共 2 个换汇渠道，对账账期 \d{4}-12，可点击【开始运行】。/);
    assert.equal(result.done.runs, 0);
    assert.deepEqual(result.done.disabled, [false, false, true, false, true]);
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 运行 → 导出待确认表 → 结果确认（左下红色【导入文件】回导调整）→ 导出销账表；运行中入口不可用且离不开本模块', async () => {
    await setup({ stage: 'ready', hold: ['run'] });
    const result = await js(`(async () => {
      const out = {};
      pr.press('RunBtn'); await pr.settle();
      out.running = { status: pr.status(), disabled: pr.disabled(), leave: pr.ui.leave().status, select: document.getElementById('positionReconciliationFunctionSelect').disabled };
      // 运行完成后的状态刷新失败：主面板仍须换成这次的结果。
      pr.results.getState = [{ status: 'error', message: '读取失败' }];
      pr.hold.run.resolve(); await pr.settle();
      out.ran = { status: pr.status(), tone: pr.tone(), disabled: pr.disabled() };
      pr.press('LinkedTableManagerBtn'); await pr.settle();
      out.pendingExport = { payload: pr.last('exportFile'), status: pr.status() };
      pr.results.exportFile = [{ status: 'cancelled' }];
      pr.press('LinkedTableManagerBtn'); await pr.settle();
      out.cancelledExport = pr.status() === out.pendingExport.status;

      // 读不到当前状态时不打开确认框（手里的可能是上一份结果）。
      pr.results.getState = [{ status: 'error', message: '读取失败' }];
      pr.press('ExportBtn'); await pr.settle();
      out.staleRefused = { title: pr.title(), text: pr.text() };
      pr.click('confirm'); await pr.settle();
      pr.press('ExportBtn'); await pr.settle();
      const footer = () => [...pr.top().querySelectorAll('.dialog-actions button')].map((button) => [button.textContent, button.className.split(' ')[0]]);
      out.confirmDialog = { title: pr.title(), footer: footer(), text: pr.text() };
      pr.results.importAdjustments = [{ status: 'rejected', errorCount: 1, errors: [{ row: 3, message: '业务主键「K9」不在本次运行的待销账数据中' }], message: '调整内容有 1 处不合格，未采用；原先读入的调整保持不变' }];
      pr.click('import-adjustments'); await pr.settle();
      out.rejected = { title: pr.title(), text: pr.text() };
      pr.click('confirm'); await pr.settle();
      // 调整读入后的状态刷新失败：确认框仍须按调整后的结果显示，不能让人照着调整前的数字确认。
      pr.results.getState = [{ status: 'error', message: '读取失败' }];
      pr.click('import-adjustments'); await pr.settle();
      out.adjusted = { title: pr.title(), text: pr.text() };
      // 确认成功后的状态刷新失败：主面板仍须显示已确认，不能还提示去点【结果确认】。
      pr.results.getState = [{ status: 'error', message: '读取失败' }];
      pr.click('confirm'); await pr.settle();
      out.confirmed = { modals: pr.root.children.length, status: pr.status(), disabled: pr.disabled(), confirms: pr.count('confirm'), payload: pr.last('confirm') };
      pr.press('LinkedTableManagerBtn'); await pr.settle();
      out.finalExport = pr.status();
      pr.ui.commands.confirm(); await pr.settle();
      out.nothingToConfirm = { title: pr.title(), text: pr.text() };
      pr.click('confirm'); await pr.settle();
      pr.press('RunBtn'); await pr.settle();
      out.rerun = { title: pr.title(), text: pr.text() };
      pr.click('cancel'); await pr.settle();
      out.runs = pr.count('run');
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.match(result.running.status, /正在运行（账期 2026-12，1 个换汇渠道）/);
    assert.deepEqual(result.running.disabled, [true, true, true, true, true]);
    assert.deepEqual([result.running.leave, result.running.select], ['blocked', true]);
    assert.match(result.ran.status, /^运行完成。 所选渠道共 7 行，其中 1 行处理结果不是「未处理」、不参与；待销账 6 行：精准命中 2 行，模糊命中 2 行，未命中 2 行。可点击【导出文件】导出待确认表核对，确认无误后点击【结果确认】。$/);
    assert.equal(result.ran.tone, 'success');
    assert.deepEqual(result.ran.disabled, [false, false, false, false, false]);
    assert.deepEqual(result.pendingExport.payload, {});
    assert.match(result.pendingExport.status, /^已导出 4 行：\/fixture\/out\.xlsx。/);
    assert.equal(result.cancelledExport, true);
    assert.equal(result.confirmDialog.title, '结果确认');
    assert.deepEqual(result.confirmDialog.footer, [['导入文件', 'danger-btn'], ['确认', 'primary-btn'], ['取消', 'secondary-btn']]);
    assert.match(result.confirmDialog.text, /尚未导入调整。.*如有调整，请把调整后的行粘贴到待确认表的「调整销账订单」sheet，再点左下角【导入文件】/);
    assert.equal(result.rejected.title, '调整未通过校验');
    assert.match(result.rejected.text, /第 3 行：业务主键「K9」不在本次运行的待销账数据中/);
    assert.equal(result.adjusted.title, '结果确认');
    assert.match(result.adjusted.text, /将销账 4 行/);
    assert.match(result.adjusted.text, /已读入调整「待确认表\.xlsx」共 3 行：新增销账 1 行，改值 0 行，取消销账 1 行，与自动结果相同 1 行；其中 1 行只调整了一对中的一行，请核对另一行。/);
    assert.match(result.adjusted.text, /调整后有 2 个关联ID 下只有一行，或两行不是同一渠道、同一订单类型里买卖相反互抵的一对，请核对后再确认。/);
    assert.deepEqual([result.confirmed.modals, result.confirmed.confirms], [0, 1]);
    assert.deepEqual(result.confirmed.payload, { revision: 'rev-1' }, '确认带上确认框里显示的那份结果的标识');
    assert.equal(result.staleRefused.title, '结果确认');
    assert.match(result.staleRefused.text, /读取当前的运行结果失败/);
    assert.match(result.confirmed.status, /已确认，批次 2026-12v1.*可点击【导出文件】导出平盘订单销账表，到差错中心导入销账。/);
    assert.deepEqual(result.confirmed.disabled, [false, false, false, false, true]);
    assert.match(result.finalExport, /^已导出 4 行/);
    assert.deepEqual(result.nothingToConfirm.title, '结果确认');
    assert.match(result.nothingToConfirm.text, /没有待确认的运行结果/);
    assert.equal(result.rerun.title, '再次运行');
    assert.match(result.rerun.text, /批次 2026-12v1 已确认。再次运行并确认会生成新的批次，原批次保留。/);
    assert.equal(result.runs, 1);
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 配置：页签与栏目；销账处理按换汇渠道配置（默认通用、渠道可沿用通用）；未保存改动切换前先确认；保存会作废未确认结果需确认', async () => {
    await setup({ stage: 'pending-confirm', layout: { width: 1320, height: 900 } });
    const result = await js(`(async () => {
      const out = {};
      pr.press('ConfigBtn'); await pr.settle();
      const card = () => pr.root.querySelector('.position-recon-manager-card');
      const nav = () => [...card().querySelectorAll('[data-section]')].map((button) => button.textContent);
      const heading = () => card().querySelector('[data-role="manager-title"]').textContent;
      const footer = () => [...card().querySelectorAll('[data-role="footer"] button')].map((button) => button.textContent);
      out.opened = { title: pr.title(), tabs: [...card().querySelectorAll('[data-tab]')].map((button) => [button.textContent, button.getAttribute('aria-selected')]),
        nav: nav(), heading: heading(), footer: footer(), saveDisabled: card().querySelector('[data-action="save"]').disabled,
        selected: [card().querySelector('[data-field="column"]').value, card().querySelector('[data-field="value"]').value] };
      const tabs = card().querySelector('.position-recon-tabs').getBoundingClientRect();
      const titleBox = card().querySelector('.dialog-title').getBoundingClientRect();
      const close = card().querySelector('.icon-close').getBoundingClientRect();
      out.headerLayout = tabs.left > titleBox.right && close.left > tabs.right && Math.abs((tabs.top + tabs.height / 2) - (titleBox.top + titleBox.height / 2)) <= 3;

      card().querySelector('[data-section="writeoff"]').click(); await pr.settle();
      const form = () => card().querySelector('[data-role="profile"]');
      out.writeoff = { heading: heading(), groups: [...form().querySelectorAll('h4')].map((item) => item.firstChild.textContent),
        channels: [...card().querySelector('[data-field="config-channel"]').options].map((option) => option.textContent),
        backfill: [...form().querySelectorAll('[data-backfill]')].map((select) => select.value), tip: form().querySelector('.position-recon-sub .title-tips.title-tips-inline').dataset.floatingTips,
        tolerance: form().querySelector('[data-field="tolerance"]').value, inheritHidden: card().querySelector('[data-role="inherit-row"]').hidden };
      form().querySelector('[data-action="add-feature"]').click();
      const row = () => form().querySelector('[data-feature-row]');
      const set = (element, value, type = 'change') => { element.value = value; element.dispatchEvent(new Event('input', { bubbles: true })); element.dispatchEvent(new Event(type, { bubbles: true })); };
      set(row().querySelector('[data-fv="name"]'), '尾号');
      set(row().querySelector('[data-fv="sourceField"]'), '备注');
      set(row().querySelector('[data-fv="separator"]'), 'partial');
      out.partial = ['partialStart', 'length', 'letterPrefixCount', 'digitsOnly'].map((name) => row().querySelector('[data-fv="' + name + '"]').disabled);
      set(row().querySelector('[data-fv="partialStart"]'), '3');
      out.ruleOptions = [...form().querySelector('[data-field="feature-id"]').options].map((option) => option.textContent);
      set(form().querySelector('[data-field="feature-target"]'), '扩展信息');
      set(form().querySelector('[data-field="feature-operator"]'), '包含');
      set(form().querySelector('[data-field="feature-id"]'), row().dataset.id);
      form().querySelector('[data-field="feature-enabled"]').click();
      form().querySelector('[data-action="add-group"]').click();
      form().querySelector('[data-action="add-condition"]').click();
      const lines = () => [...form().querySelectorAll('[data-condition]')];
      set(lines()[0].querySelector('[data-rule="field"]'), '关联原单号'); set(lines()[0].querySelector('[data-rule="otherField"]'), '业务主键');
      set(lines()[1].querySelector('[data-rule="field"]'), '备注'); set(lines()[1].querySelector('[data-rule="operator"]'), '包含'); set(lines()[1].querySelector('[data-rule="otherField"]'), '订单号');
      set(form().querySelector('[data-field="tolerance"]'), '3');
      out.dirty = !card().querySelector('[data-action="save"]').disabled;

      // 渠道默认沿用通用配置：表单只读；取消勾选后复制通用配置成为专属配置。
      pr.choose('config-channel', 'JPM-US');
      out.inherited = { hidden: card().querySelector('[data-role="inherit-row"]').hidden, checked: card().querySelector('[data-field="inherit"]').checked,
        readonly: [...form().querySelectorAll('input, select, button')].every((control) => control.disabled), tolerance: form().querySelector('[data-field="tolerance"]').value };
      card().querySelector('[data-field="inherit"]').click();
      out.own = { readonly: form().querySelector('[data-field="tolerance"]').disabled, features: form().querySelectorAll('[data-feature-row]').length };
      set(form().querySelector('[data-field="tolerance"]'), '0');
      set([...form().querySelectorAll('[data-backfill="linkIdField"]')][1], '订单号');

      // 有未保存改动时切换页签：先确认，取消则留在原处。
      card().querySelector('[data-tab="data"]').click(); await pr.settle();
      out.guard = { title: pr.title(), text: pr.text() };
      pr.click('cancel'); await pr.settle();
      out.stayed = { heading: heading(), top: pr.title() };
      card().querySelector('.icon-close').click(); await pr.settle();
      out.closeGuard = pr.title();
      pr.click('cancel'); await pr.settle();

      // 数字框填了一半（浏览器给出的值是空的）：不能当成留空，保存与切换渠道都拦下。
      const tolerance = form().querySelector('[data-field="tolerance"]');
      Object.defineProperty(tolerance, 'validity', { configurable: true, get: () => ({ badInput: true }) });
      card().querySelector('[data-action="save"]').click(); await pr.settle();
      out.unfinished = { title: pr.title(), saves: pr.count('saveConfig') };
      pr.click('confirm'); await pr.settle();
      const channelSelect = card().querySelector('[data-field="config-channel"]');
      channelSelect.value = ''; channelSelect.dispatchEvent(new Event('change', { bubbles: true })); await pr.settle();
      out.unfinishedSwitch = { title: pr.title(), channel: channelSelect.value };
      pr.click('confirm'); await pr.settle();
      delete tolerance.validity;

      card().querySelector('[data-action="save"]').click(); await pr.settle();
      out.saveConfirm = { title: pr.title(), text: pr.text(), saves: pr.count('saveConfig') };
      pr.click('confirm'); await pr.settle();
      out.saved = { payload: pr.last('saveConfig'), status: pr.status(), saveDisabled: card().querySelector('[data-action="save"]').disabled,
        channels: [...card().querySelector('[data-field="config-channel"]').options].map((option) => option.textContent) };
      const wide = card().querySelector('.position-recon-manager-content');
      out.noHorizontalScroll = wide.scrollWidth <= wide.clientWidth + 1;

      card().querySelector('[data-section="period"]').click(); await pr.settle();
      out.period = { heading: heading(), year: card().querySelector('[data-field="period-year"]').value, month: card().querySelector('[data-field="period-month"]').value, footer: footer() };
      card().querySelector('[data-action="return"]').click(); await pr.settle();
      out.closed = pr.root.children.length;
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.deepEqual(result.opened, { title: '配置/数据管理', tabs: [['配置', 'true'], ['数据管理', 'false']], nav: ['渠道分工', '对账账期', '平盘订单销账处理', '导入文件'],
      heading: '渠道分工', footer: ['导入平盘渠道分工表', '保存', '返回'], saveDisabled: true, selected: ['现有分工', 'Alex'] });
    assert.equal(result.headerLayout, true);
    assert.deepEqual(result.writeoff.groups, ['销账字段回填', '精准匹配设置', '模糊命中设置']);
    assert.deepEqual(result.writeoff.channels, ['通用', 'JPM-US']);
    assert.deepEqual(result.writeoff.backfill, ['交易对冲', '业务主键', '资金关联销账', '业务主键']);
    assert.match(result.writeoff.tip, /先匹配到的那一笔/);
    assert.deepEqual([result.writeoff.tolerance, result.writeoff.inheritHidden], ['', true]);
    assert.deepEqual(result.partial, [false, true, true, true]);
    assert.deepEqual(result.ruleOptions, ['特征值', '尾号']);
    assert.equal(result.dirty, true);
    assert.deepEqual(result.inherited, { hidden: false, checked: true, readonly: true, tolerance: '3' });
    assert.deepEqual(result.own, { readonly: false, features: 1 });
    assert.equal(result.guard.title, '放弃改动');
    assert.deepEqual(result.stayed, { heading: '平盘订单销账处理', top: '配置/数据管理' });
    assert.equal(result.closeGuard, '放弃改动');
    assert.deepEqual(result.unfinished, { title: '配置未填完', saves: 0 });
    assert.deepEqual(result.unfinishedSwitch, { title: '配置未填完', channel: 'JPM-US' });
    assert.equal(result.saveConfirm.title, '保存配置');
    assert.match(result.saveConfirm.text, /当前尚未确认的运行结果（含已读入的调整）会作废，需要重新运行。/);
    assert.equal(result.saveConfirm.saves, 0);
    const saved = result.saved.payload.config;
    assert.deepEqual(saved.general.fuzzy, { dateTolerance: 3 });
    assert.equal(saved.general.precise.featureValueMatchEnabled, true);
    assert.deepEqual(saved.general.precise.featureValues.map((item) => [item.name, item.sourceField, item.separator, item.partialStart, item.length, item.digitsOnly]),
      [['尾号', '备注', 'partial', 3, null, false]]);
    assert.deepEqual(saved.general.precise.featureValueMatchRule, { targetField: '扩展信息', operator: '包含', featureValueId: saved.general.precise.featureValues[0].id });
    assert.deepEqual(saved.general.precise.customRules, [{ conditions: [{ field: '关联原单号', operator: '等于', otherField: '业务主键' }, { field: '备注', operator: '包含', otherField: '订单号' }] }]);
    assert.deepEqual(Object.keys(saved.channels), ['JPM-US']);
    assert.deepEqual([saved.channels['JPM-US'].fuzzy.dateTolerance, saved.channels['JPM-US'].backfill['渠道账单'].linkIdField, saved.channels['JPM-US'].backfill['平盘交易单'].linkIdField],
      [0, '订单号', '业务主键']);
    assert.match(result.saved.status, /^配置已保存。/);
    assert.equal(result.saved.saveDisabled, true);
    assert.deepEqual(result.saved.channels, ['通用', 'JPM-US（专属）']);
    assert.equal(result.noHorizontalScroll, true);
    assert.deepEqual(result.period, { heading: '对账账期', year: '2026', month: '12', footer: ['保存', '返回'] });
    assert.equal(result.closed, 0);
    assert.deepEqual(result.errors, []);
  });

  const PERIOD_TIPS = '账期用于批次编号与归档（如 2026-12v1），不筛选数据。';
  const SHARED = '与「平盘资金性质校验」「平盘对账数据匹配」共用，改了都跟着变。';
  for (const [theme, width] of [['light', 1320], ['dark', 1320], ['light', 900]]) await test(`平盘订单销账处理 配置：说明在标签旁的 Tips 里悬停显示，不被配置区裁掉也不撑大它，页面只留当前状态（${theme}，宽 ${width}）`, async () => {
    await setup({ layout: { width, height: 900, theme } });
    await js("pr.press('ConfigBtn'); pr.settle().then(() => void 0)");
    const content = "pr.top().querySelector('.position-recon-manager-content')";
    const open = (section) => js(`pr.top().querySelector('[data-section="${section}"]').click(); pr.settle().then(() => void 0)`);
    const notes = () => js(`[...${content}.querySelectorAll('.position-recon-note')].map((note) => note.firstChild.textContent)`);
    const scrollBox = `[${content}.scrollWidth, ${content}.scrollHeight]`;
    const assignmentNote = await js(`${content}.querySelector('.position-recon-note').firstChild.textContent`);
    assert.match(assignmentNote, new RegExp(`^当前分工表：.+个换汇渠道）。${SHARED}$`));
    assert.equal((await notes()).length, 1);
    await tipsCheck.checkLabelTips(content, [[assignmentNote, '左侧为分工表里名称带“分工”的列，右侧为该列的取值；运行时只处理所选分工对应换汇渠道的数据。']]);
    await open('period');
    assert.deepEqual(await notes(), [`当前账期：2026-12。${SHARED}`]);
    await tipsCheck.checkLabelTips(content, [[`当前账期：2026-12。${SHARED}`, PERIOD_TIPS]]);
    await open('writeoff');
    assert.deepEqual(await notes(), []);
    const before = await js(scrollBox);
    await tipsCheck.checkLabelTips(content, [
      ['关联ID', '两行配成一对后，两行的关联ID 填同一个值：取这一对里先匹配到的那一笔（原表中靠前的一行）的业务主键或订单号。'],
      ['精准匹配设置', '通用精准命中始终生效：一行的「关联原单号」等于另一行的「订单号」，且两行币种金额可轧平。以下规则在它之后依次尝试。'],
      ['自定义匹配', '同一组内的条件全部满足、且两行币种金额可轧平即精准命中；多组之间满足任意一组即可。'],
      ['模糊命中设置', '通用模糊命中：两行币种金额可轧平。精准规则都没有命中的行才进入模糊命中。'],
      ['日期差额边界', '两行「账单日期」相差的天数不超过该值才模糊命中；留空表示不限制。']
    ], { evidence: `position-config-tips-${theme}-${width}` });
    assert.deepEqual(await js(scrollBox), before, '显示说明不撑大配置区');
  });

  // v3.2.34 与公用下拉框样式合并：箭头是背景图，本模块自写的底色不能把它清掉，紧凑型的文字也不能压到箭头。
  for (const theme of ['light', 'dark']) await test(`平盘订单销账处理 配置：下拉框可用与禁用时都有箭头，最长选项不压到箭头（${theme}）`, async () => {
    await setup({ layout: { width: 1320, height: 900, theme } });
    await js("pr.press('ConfigBtn'); pr.settle().then(() => void 0)");
    await js(`(async () => {
      const card = () => pr.top();
      card().querySelector('[data-section="writeoff"]').click(); await pr.settle();
      card().querySelector('[data-action="add-feature"]').click(); await pr.settle();
      card().querySelector('[data-action="add-group"]').click(); await pr.settle();
    })()`);
    const selects = () => js(`[...pr.top().querySelectorAll('.position-recon-manager-content select')].map((select) => {
      const style = getComputedStyle(select);
      return { disabled: select.disabled, arrow: style.backgroundImage.startsWith('url('), size: style.backgroundSize, room: parseFloat(style.paddingRight) >= 24 };
    })`);
    const enabled = await selects();
    assert.ok(enabled.length >= 11, `应有 11 个以上下拉框，实际 ${enabled.length}`);
    assert.deepEqual(enabled.filter((item) => item.disabled || !item.arrow || item.size !== '12px' || !item.room), []);
    assert.deepEqual(await layout.unfitOptions('.position-recon-manager-content select'), []);
    await layout.useWindowsFont();
    assert.deepEqual(await layout.unfitOptions('.position-recon-manager-content select'), []);
    // 渠道沿用通用配置时整页禁用
    await js(`(async () => {
      const channel = pr.top().querySelector('[data-field="config-channel"]');
      channel.selectedIndex = 1; channel.dispatchEvent(new Event('change', { bubbles: true })); await pr.settle();
    })()`);
    const inherited = await selects();
    assert.equal(inherited.filter((item) => item.disabled).length, enabled.length);
    assert.deepEqual(inherited.filter((item) => !item.arrow || item.size !== '12px' || !item.room), []);
  });

  // v3.2.35 取值方式与网银账单同名：「取筛选字段的部分值作为特征值」（原「取部分值」）；选项名变长后表格在自己的框里，不撑宽配置区。
  for (const width of [1320, 1240, 900]) await test(`平盘订单销账处理 配置：取值方式的部分值选项与其他模块同名、只出现一次，选中后只填起始位，表格不撑宽配置区（宽 ${width}）`, async () => {
    await setup({ layout: { width, height: 900, theme: 'light' } });
    await js("pr.press('ConfigBtn'); pr.settle().then(() => void 0)");
    const state = await js(`(async () => {
      const card = pr.top();
      card.querySelector('[data-section="writeoff"]').click(); await pr.settle();
      const empty = card.querySelector('.position-recon-empty.compact').textContent;
      card.querySelector('[data-action="add-feature"]').click(); await pr.settle();
      const fv = (name) => card.querySelector('[data-feature-row] [data-fv="' + name + '"]');
      const separators = [...fv('separator').options].map((option) => [option.value, option.textContent]);
      fv('separator').value = 'partial'; fv('separator').dispatchEvent(new Event('change', { bubbles: true })); await pr.settle();
      const disabled = Object.fromEntries(['partialStart', 'length', 'letterPrefixCount', 'digitsOnly'].map((name) => [name, fv(name).disabled]));
      const content = card.querySelector('.position-recon-manager-content'), wrap = card.querySelector('.position-recon-feature-table').parentElement;
      window.fvTable = () => ({ contentOverflow: content.scrollWidth - content.clientWidth, wrapOverflow: wrap.scrollWidth - wrap.clientWidth, nameFits: fv('name').getBoundingClientRect().width >= 110 });
      return { empty, separators, disabled, ...fvTable(), errors: __testErrors };
    })()`);
    await layout.settle();
    await js('new Promise((resolve) => setTimeout(resolve, 250))');
    await layout.evidence(`position-config-feature-partial-${width}`, { state });
    const { wrapOverflow, ...rest } = state;
    assert.deepEqual(rest, {
      empty: '还没有特征值',
      separators: [['', '不拆分'], ['space', '空格'], ['slash', '/'], ['partial', '取筛选字段的部分值作为特征值']],
      disabled: { partialStart: false, length: true, letterPrefixCount: true, digitsOnly: true },
      contentOverflow: 0,
      nameFits: true,
      errors: []
    });
    await layout.useWindowsFont();
    const windowsFont = await js('fvTable()');
    // 应用默认窗口宽 1240：表格不用横向滚动；更窄时只在表格自己的框里滚动
    if (width >= 1240) assert.deepEqual([wrapOverflow, windowsFont.wrapOverflow], [0, 0], '默认窗口宽度下表格不用横向滚动');
    assert.deepEqual([windowsFont.contentOverflow, windowsFont.nameFits], [0, true]);
  });

  // 量的是画出来的像素：Windows 的中英文字体上下边距不同时，几何位置居中的文字看上去仍会偏上或偏下（v3.2.36 反馈）。
  await test('平盘订单销账处理 Windows 字体：按钮、下拉框、文本框与勾选框旁的文字上下居中，偏差不超过 1 像素', async () => {
    const centered = async (where, targets) => {
      await js('document.fonts.ready.then(() => void 0)');
      const measured = await layout.inkOffsets(targets);
      assert.deepEqual(measured.filter((item) => Math.abs(item.offset) > 1).map((item) => [where, item.name, item.offset]), []);
      return measured.length;
    };
    const options = { layout: { width: 1320, height: 900, theme: 'light' } };
    await setup(options);
    await layout.useWindowsFont();
    await js("pr.press('ConfigBtn'); pr.settle().then(() => void 0)");
    await js(`(async () => {
      const card = pr.top();
      card.querySelector('[data-section="writeoff"]').click(); await pr.settle();
      card.querySelector('[data-action="add-feature"]').click(); await pr.settle();
      card.querySelector('[data-action="add-group"]').click(); await pr.settle();
    })()`);
    await layout.evidence('position-windows-font-config');
    assert.ok(Math.abs(await js(`(() => {
      const middle = (element) => { const rect = element.getBoundingClientRect(); return rect.top + rect.height / 2; };
      const box = pr.top().querySelector('[data-fv="digitsOnly"]');
      return middle(box) - middle(box.closest('tr').querySelector('select'));
    })()`)) <= 0.5, '「纯数字」勾选框与同行控件不在一条中线上');
    assert.ok(await centered('配置', ['.position-recon-tab', '.position-recon-nav-item', '.dialog-actions button', '.position-recon-manager-content button',
      '.position-recon-manager-pane select', '[data-fv="name"]', { selector: '.position-recon-check span', against: 'input' }]) > 20);
    await setup({ stage: 'confirmed', ...options });
    await layout.useWindowsFont();
    await js("pr.ui.commands.openManager({ initialTab: 'data' }); pr.settle().then(() => void 0)");
    await layout.evidence('position-windows-font-data');
    await centered('数据管理', ['.dialog-actions button', '.position-recon-manager-pane select', '.position-recon-pager button']);
    await setup(options);
    await layout.useWindowsFont();
    await js("pr.press('TableManagerBtn'); pr.settle().then(() => void 0)");
    await centered('导入文件', ['.position-recon-state', '.position-recon-row-actions button', '.dialog-actions button']);
    // 主面板用 index.html 里的真实结构。
    const page = fs.readFileSync(path.join(__dirname, '../../../index.html'), 'utf8');
    const start = page.indexOf('<section id="positionReconciliationModulePanel"');
    await reset(`<div id="modalRoot"></div>${page.slice(start, page.indexOf('</section>', start) + 10).replace(' hidden>', '>')}`, options);
    await layout.useWindowsFont();
    assert.equal(await centered('主面板', ['#positionReconciliationModulePanel button', '#positionReconciliationFunctionSelect',
      { selector: '#positionReconciliationModulePanel .main-panel-select-label', against: 'select' }]), 7);
  });

  for (const theme of ['light', 'dark']) await test(`平盘订单销账处理：导入文件、首次选择分工与设置账期的说明在标题 Tips 里（${theme}）`, async () => {
    await setup({ stage: 'need-assignment', layout: { width: 1320, height: 900, theme } });
    await js("pr.press('TableManagerBtn'); pr.settle().then(() => void 0)");
    assert.deepEqual(await js("[...pr.top().querySelectorAll('.position-recon-note')].map((note) => note.textContent)"), ['重新导入会整表替换原有数据。']);
    await tipsCheck.checkTitleTips('pr.top()', '导入文件', '运行前须导入以下四张表（仅支持 .xlsx，表头须与模板一致）。标「共用」的表，别的功能用的也是这一份，换掉后它们未确认的结果会一起作废。', { evidence: `position-import-tips-${theme}` });
    await js("pr.click('return'); pr.settle().then(() => { pr.press('RunBtn'); return pr.settle(); }).then(() => void 0)");
    assert.equal(await js("pr.top().querySelectorAll('.position-recon-note').length"), 0);
    await tipsCheck.checkTitleTips('pr.top()', '选择渠道分工', `选择你负责的分工，运行时只处理对应换汇渠道的数据。之后可在【配置/数据管理】的「渠道分工」里调整。\n${SHARED}`, { evidence: `position-assignment-tips-${theme}` });
    await setup({ stage: 'need-period', layout: { width: 1320, height: 900, theme } });
    await js("pr.press('RunBtn'); pr.settle().then(() => void 0)");
    assert.equal(await js("pr.top().querySelectorAll('.position-recon-note').length"), 0);
    await tipsCheck.checkTitleTips('pr.top()', '对账账期设置', `${PERIOD_TIPS}\n${SHARED}`, { evidence: `position-period-tips-${theme}` });
  });

  await test('平盘订单销账处理 配置：渠道已有专属配置时，勾选「使用通用配置」再取消，恢复原来的专属配置（含未保存的修改），不换成通用配置', async () => {
    await setup({ before: `pr.config.channels['JPM-US'] = JSON.parse(JSON.stringify(pr.config.general)); pr.config.channels['JPM-US'].fuzzy.dateTolerance = 0;
      pr.config.channels['JPM-US'].backfill['平盘交易单'].linkIdField = '订单号'` });
    const result = await js(`(async () => {
      const out = {};
      const card = () => pr.root.querySelector('.position-recon-manager-card');
      const field = (name) => card().querySelector('[data-field="' + name + '"]');
      const linkId = () => card().querySelector('[data-backfill="linkIdField"]').value;
      const labels = () => [...field('config-channel').options].map((option) => option.textContent);
      const read = () => ({ inherit: field('inherit').checked, tolerance: field('tolerance').value, linkId: linkId(), readonly: field('tolerance').disabled, labels: labels() });
      pr.press('ConfigBtn'); await pr.settle();
      card().querySelector('[data-section="writeoff"]').click(); await pr.settle();
      pr.choose('config-channel', 'JPM-US');
      out.own = read();
      field('tolerance').value = '5'; field('tolerance').dispatchEvent(new Event('input', { bubbles: true }));
      field('inherit').click(); out.inherited = read();
      // 沿用期间切走再切回来，仍能恢复。
      pr.choose('config-channel', ''); pr.choose('config-channel', 'JPM-US');
      field('inherit').click(); out.restored = read();
      card().querySelector('[data-action="save"]').click(); await pr.settle();
      out.saved = pr.last('saveConfig').config.channels['JPM-US'];
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.deepEqual(result.own, { inherit: false, tolerance: '0', linkId: '订单号', readonly: false, labels: ['通用', 'JPM-US（专属）'] });
    assert.deepEqual(result.inherited, { inherit: true, tolerance: '', linkId: '业务主键', readonly: true, labels: ['通用', 'JPM-US'] });
    assert.deepEqual(result.restored, { inherit: false, tolerance: '5', linkId: '订单号', readonly: false, labels: ['通用', 'JPM-US（专属）'] });
    assert.deepEqual([result.saved.fuzzy.dateTolerance, result.saved.backfill['平盘交易单'].linkIdField], [5, '订单号']);
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 状态没读到：不打开导入 / 配置；保存前读不到最新状态不保存；读到后照常提示会作废未确认的结果', async () => {
    const failed = "{ status: 'error', message: 'database is locked' }";
    await setup({ stage: 'pending-confirm', before: `pr.results.getState = [${failed}, ${failed}, ${failed}]` });
    const result = await js(`(async () => {
      const out = { entered: pr.status() };
      const titles = [];
      for (const name of ['ConfigBtn', 'TableManagerBtn']) { pr.press(name); await pr.settle(); titles.push([pr.title(), pr.text()]); pr.click('confirm'); await pr.settle(); }
      out.refused = { titles, modals: pr.root.children.length };
      pr.press('ConfigBtn'); await pr.settle(); out.opened = pr.title();
      const card = pr.root.querySelector('.position-recon-manager-card');
      card.querySelector('[data-section="period"]').click(); await pr.settle();
      pr.choose('period-month', '11');
      pr.results.getState = [${failed}];
      card.querySelector('[data-action="save"]').click(); await pr.settle();
      out.unknown = { title: pr.title(), saves: pr.count('savePeriod'), run: Boolean(pr.run) };
      pr.click('confirm'); await pr.settle();
      card.querySelector('[data-action="save"]').click(); await pr.settle();
      out.known = { title: pr.title(), text: pr.text(), saves: pr.count('savePeriod') };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.match(result.entered, /^状态读取失败/);
    assert.deepEqual(result.refused.titles.map(([title]) => title), ['读取状态失败', '读取状态失败']);
    assert.equal(result.refused.modals, 0);
    assert.equal(result.opened, '配置/数据管理');
    assert.deepEqual(result.unknown, { title: '读取状态失败', saves: 0, run: true });
    assert.equal(result.known.title, '保存对账账期');
    assert.match(result.known.text, /当前尚未确认的运行结果（含已读入的调整）会作废/);
    assert.equal(result.known.saves, 0);
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 点【开始运行】后状态还没返回：换到别的功能、或离开再进入，这次点击作废', async () => {
    await setup({ stage: 'ready' });
    const result = await js(`(async () => {
      const select = document.getElementById('positionReconciliationFunctionSelect');
      const change = (value) => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); };
      const out = {};
      let gate = pr.hold.getState = pr.defer();
      pr.press('RunBtn'); change('position-diff-confirm');
      delete pr.hold.getState; gate.resolve(); await pr.settle();
      out.switched = { runs: pr.count('run'), status: pr.status() };
      change('position-order-writeoff');
      gate = pr.hold.getState = pr.defer();
      pr.press('RunBtn'); change('position-diff-confirm'); change('position-order-writeoff');
      delete pr.hold.getState; gate.resolve(); await pr.settle();
      out.back = pr.count('run');
      // 状态还没返回时又点了【配置/数据管理】：以后点的为准，不会一边开着配置一边开始运行。
      gate = pr.hold.getState = pr.defer();
      pr.press('RunBtn'); pr.press('ConfigBtn'); delete pr.hold.getState; gate.resolve(); await pr.settle();
      out.config = { title: pr.title(), runs: pr.count('run') };
      pr.click('return'); await pr.settle();
      gate = pr.hold.getState = pr.defer();
      pr.press('RunBtn'); delete pr.hold.getState;
      out.left = pr.ui.leave().status; await pr.ui.enter();
      gate.resolve(); await pr.settle();
      out.reentered = pr.count('run');
      pr.press('RunBtn'); await pr.settle();
      out.normal = pr.count('run');
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.back, 0);
    assert.deepEqual(result.config, { title: '配置/数据管理', runs: 0 });
    assert.equal(result.switched.runs, 0);
    assert.match(result.switched.status, /将在后续版本开放/);
    assert.deepEqual([result.left, result.reentered, result.normal], ['left', 0, 1]);
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 首次选择分工：分工还没读到就换了功能，不再弹出；点【确认】后关掉弹窗，晚到的查询不再弹确认框', async () => {
    await setup({ stage: 'need-assignment' });
    const result = await js(`(async () => {
      const select = document.getElementById('positionReconciliationFunctionSelect');
      const change = (value) => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); };
      const out = {};
      let gate = pr.hold.getAssignment = pr.defer();
      pr.press('RunBtn'); await pr.settle(); change('position-diff-confirm');
      delete pr.hold.getAssignment; gate.resolve(); await pr.settle();
      out.switched = { modals: pr.root.children.length, status: pr.status() };
      change('position-order-writeoff');
      pr.press('RunBtn'); await pr.settle(); out.opened = pr.title();
      pr.choose('value', 'Alex');
      gate = pr.hold.getState = pr.defer();
      pr.click('confirm'); pr.click('confirm'); pr.click('cancel');
      delete pr.hold.getState; gate.resolve(); await pr.settle();
      out.closed = { modals: pr.root.children.length, saves: pr.count('saveAssignment') };
      // 连点两次【确认】只弹一个确认框。
      pr.press('RunBtn'); await pr.settle(); pr.choose('value', 'Alex');
      pr.click('confirm'); pr.click('confirm'); await pr.settle();
      out.twice = { modals: pr.root.children.length, title: pr.title() };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.switched.modals, 0);
    assert.match(result.switched.status, /将在后续版本开放/);
    assert.equal(result.opened, '选择渠道分工');
    assert.deepEqual(result.closed, { modals: 0, saves: 0 });
    assert.deepEqual(result.twice, { modals: 2, title: '确认渠道分工' });
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 后台还在运行：补读到状态也不打开配置；配置页保存前发现后台在做别的事，不保存', async () => {
    await setup({ stage: 'ready', before: `pr.current = pr.view; pr.view = () => ({ ...pr.current(), busy: 'run' }); pr.results.getState = [{ status: 'error', message: 'locked' }]` });
    const result = await js(`(async () => {
      const out = {};
      pr.press('ConfigBtn'); await pr.settle();
      out.refused = { modals: pr.root.children.length, status: pr.status(), disabled: pr.disabled() };
      pr.view = pr.current; await pr.ui.invalidate(); await pr.settle();
      pr.press('ConfigBtn'); await pr.settle();
      const card = pr.root.querySelector('.position-recon-manager-card');
      card.querySelector('[data-section="period"]').click(); await pr.settle();
      pr.choose('period-month', '11');
      pr.view = () => ({ ...pr.current(), busy: 'run' });
      card.querySelector('[data-action="save"]').click(); await pr.settle();
      out.save = { title: pr.title(), text: pr.text(), saves: pr.count('savePeriod') };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.deepEqual(result.refused, { modals: 0, status: '正在运行，完成后会更新这里的提示。', disabled: [true, true, true, true, true] });
    assert.equal(result.save.title, '请稍候');
    assert.match(result.save.text, /正在运行，完成后再操作。本次没有保存。/);
    assert.equal(result.save.saves, 0);
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 账期已保存、随后读不到最新状态：表单显示新账期，不再显示已作废的结果，也不能导出、确认', async () => {
    await setup({ stage: 'pending-confirm' });
    const result = await js(`(async () => {
      const failed = { status: 'error', message: 'database is locked' };
      const out = {};
      pr.press('ConfigBtn'); await pr.settle();
      const card = pr.root.querySelector('.position-recon-manager-card');
      card.querySelector('[data-section="period"]').click(); await pr.settle();
      pr.choose('period-month', '11');
      card.querySelector('[data-action="save"]').click(); await pr.settle();
      pr.results.getState = [failed];
      pr.click('confirm'); await pr.settle();
      out.saved = { month: card.querySelector('[data-field="period-month"]').value, status: pr.status(), tone: pr.tone(), disabled: pr.disabled(), period: pr.period };
      card.querySelector('[data-action="return"]').click(); await pr.settle();
      // 再点【配置/数据管理】会补读一次状态，读到后恢复正常。
      pr.press('ConfigBtn'); await pr.settle();
      out.after = { title: pr.title(), status: pr.status() };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.saved.period, '2026-11');
    assert.equal(result.saved.month, '11');
    assert.match(result.saved.status, /没有读到最新状态，请稍后再操作。$/);
    assert.doesNotMatch(result.saved.status, /待销账/);
    assert.equal(result.saved.tone, 'warning');
    assert.deepEqual(result.saved.disabled, [false, false, true, false, true]);
    assert.equal(result.after.title, '配置/数据管理');
    assert.match(result.after.status, /对账账期 2026-11，可点击【开始运行】/);
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 配置：保存、导入进行中键盘也不能改表单，底栏的取消仍可用；结束后恢复，未保存的选择仍可保存', async () => {
    await setup({ stage: 'ready' });
    const result = await js(`(async () => {
      const out = {};
      pr.press('ConfigBtn'); await pr.settle();
      const card = pr.root.querySelector('.position-recon-manager-card');
      const value = () => card.querySelector('[data-field="value"]');
      const focusable = () => { value().focus(); return document.activeElement === value(); };
      out.before = focusable();
      const gate = pr.hold.importFile = pr.defer();
      const button = card.querySelector('[data-action="import-assignment"]');
      button.click(); await pr.settle();
      button.focus();
      out.busy = { field: focusable(), tab: card.querySelector('[data-tab="data"]').matches('[inert] *'), cancel: document.activeElement === button };
      pr.results.importFile = [{ status: 'cancelled', message: '已取消' }];
      gate.resolve(); await pr.settle();
      out.after = focusable();
      pr.choose('value', 'Blake');
      out.save = card.querySelector('[data-action="save"]').disabled;
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.before, true);
    assert.deepEqual(result.busy, { field: false, tab: true, cancel: true });
    assert.equal(result.after, true);
    assert.equal(result.save, false);
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 导入：对账单里有行在不止一个文件中出现时弹窗说明，状态框一并提示', async () => {
    await setup({ stage: 'missing-inputs' });
    const result = await js(`(async () => {
      pr.results.importFile = [{ status: 'success', kind: 'statement', message: '已导入「平盘交易对账单」，2 个文件共 9 行', warning: '有 3 行数据在不止一个文件里出现（每一列都相同），匹配表会各算一次' }];
      pr.press('TableManagerBtn'); await pr.settle();
      pr.top().querySelector('[data-kind="statement"]').click(); await pr.settle();
      return { title: pr.title(), text: pr.text(), status: pr.status(), tone: pr.tone(), errors: window.__testErrors };
    })()`);
    assert.equal(result.title, '请核对导入的文件');
    assert.match(result.text, /有 3 行数据在不止一个文件里出现/);
    assert.match(result.status, /有 3 行数据在不止一个文件里出现/);
    assert.equal(result.tone, 'warning');
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 结果确认：再次回导时，替换或清空了多少行此前的调整显示在确认框里', async () => {
    await setup({ stage: 'pending-confirm' });
    const result = await js(`(async () => {
      const out = {};
      const replaced = () => pr.top().querySelector('[data-role="replaced-adjustments"]')?.textContent || '';
      pr.run.revision = 'rev-1';
      pr.press('ExportBtn'); await pr.settle();
      pr.click('import-adjustments'); await pr.settle(); out.first = replaced();
      const next = (revision, adjustments, replacedRows) => { pr.run = { ...pr.run, revision, adjustments, adjustFile: { fileName: '调整.xlsx', source: 'same', rows: adjustments ? adjustments.rows : 0, replacedRows } };
        return { status: 'success', run: pr.run, message: '' }; };
      pr.results.importAdjustments = [next('rev-2', { ...pr.run.adjustments, rows: 5 }, 3)];
      pr.click('import-adjustments'); await pr.settle(); out.second = replaced();
      pr.results.importAdjustments = [next('rev-3', null, 5)];
      pr.click('import-adjustments'); await pr.settle(); out.cleared = { note: replaced(), text: pr.text() };
      pr.click('cancel'); await pr.settle(); pr.press('ExportBtn'); await pr.settle(); out.reopened = replaced();
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.first, '');
    assert.equal(result.second, '这次回导替换了此前读入的 3 行调整，以下按新的调整计算。');
    assert.equal(result.cleared.note, '这次回导的「调整销账订单」里没有数据，已清空此前读入的 5 行调整，恢复为自动配对的结果。');
    assert.match(result.cleared.text, /已读入「调整\.xlsx」，里面没有调整。/);
    assert.equal(result.reopened, result.cleared.note, '关掉再打开仍说明');
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 结果确认：读入的是另一次运行导出的待确认表时说明出来，点【确认】再问一次；看不出来源的只说明', async () => {
    await setup({ stage: 'pending-confirm' });
    const result = await js(`(async () => {
      const out = {};
      const note = () => pr.top().querySelector('[data-role="adjust-source"]')?.textContent || '';
      const next = (revision, source, rows = 4, replacedRows = 0) => {
        pr.run = { ...pr.run, revision, adjustments: rows ? { rows, added: 0, changed: rows, cancelled: 0, unchanged: 0, halfPairs: 0, fileName: '上一次.xlsx', source } : null,
          adjustFile: { fileName: '上一次.xlsx', source, rows, replacedRows } };
        return { status: 'success', run: pr.run, message: '' }; };
      pr.press('ExportBtn'); await pr.settle();
      pr.results.importAdjustments = [next('rev-2', 'same')]; pr.click('import-adjustments'); await pr.settle(); out.same = note();
      pr.results.importAdjustments = [next('rev-3', 'unknown')]; pr.click('import-adjustments'); await pr.settle(); out.unknown = note();
      pr.results.importAdjustments = [next('rev-4', 'other')]; pr.click('import-adjustments'); await pr.settle(); out.other = note();
      pr.click('confirm'); await pr.settle();
      out.asked = { title: pr.title(), text: pr.text(), confirms: pr.count('confirm') };
      pr.click('cancel'); await pr.settle(); out.kept = { title: pr.title(), confirms: pr.count('confirm') };
      // 里面没有调整的同样要说明来源、同样再问一次；关掉确认框再打开也一样。
      pr.results.importAdjustments = [next('rev-4', 'other', 0, 4)]; pr.click('import-adjustments'); await pr.settle();
      pr.click('cancel'); await pr.settle(); pr.press('ExportBtn'); await pr.settle(); out.empty = { note: note() };
      pr.click('confirm'); await pr.settle(); Object.assign(out.empty, { title: pr.title(), text: pr.text(), confirms: pr.count('confirm') });
      pr.click('confirm'); await pr.settle();
      out.confirmed = { modals: pr.root.children.length, payload: pr.last('confirm') };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.same, '');
    assert.match(result.unknown, /没有运行标识/);
    assert.match(result.other, /是另一次运行导出的，不是当前这份结果的/);
    assert.equal(result.empty.note, result.other);
    assert.equal(result.empty.title, '调整来自另一次运行');
    assert.match(result.empty.text, /不是当前这份结果导出的待确认表，里面没有调整，此前读入的 4 行调整已清空。仍按自动配对的结果确认？/);
    assert.equal(result.empty.confirms, 0);
    assert.equal(result.asked.title, '调整来自另一次运行');
    assert.match(result.asked.text, /「上一次\.xlsx」不是当前这份结果导出的待确认表，仍按其中的 4 行调整确认？/);
    assert.equal(result.asked.confirms, 0);
    assert.deepEqual(result.kept, { title: '结果确认', confirms: 0 });
    assert.deepEqual(result.confirmed, { modals: 0, payload: { revision: 'rev-4' } });
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 配置：渠道名只差换行写法时，专属配置存到所选的那个渠道', async () => {
    await setup({ before: "pr.options[0].values[0].channels = ['A\\r\\nB', 'A\\nB']" });
    const result = await js(`(async () => {
      pr.press('ConfigBtn'); await pr.settle();
      const card = pr.root.querySelector('.position-recon-manager-card');
      card.querySelector('[data-section="writeoff"]').click(); await pr.settle();
      const select = card.querySelector('[data-field="config-channel"]');
      const values = [...select.options].map((option) => option.value);
      select.selectedIndex = 1; select.dispatchEvent(new Event('change', { bubbles: true }));
      card.querySelector('[data-field="inherit"]').click();
      const tolerance = card.querySelector('[data-field="tolerance"]');
      tolerance.value = '0'; tolerance.dispatchEvent(new Event('input', { bubbles: true }));
      card.querySelector('[data-action="save"]').click(); await pr.settle();
      return { values, channels: Object.keys(pr.last('saveConfig').config.channels), errors: window.__testErrors };
    })()`);
    assert.deepEqual(result.values, ['', 'A\r\nB', 'A\nB']);
    assert.deepEqual(result.channels, ['A\r\nB']);
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 配置：重新导入分工表前先问未保存的选择；导入中左下角可以取消', async () => {
    await setup({ stage: 'ready' });
    const result = await js(`(async () => {
      const out = {};
      pr.press('ConfigBtn'); await pr.settle();
      const card = pr.root.querySelector('.position-recon-manager-card');
      const button = () => card.querySelector('[data-action="import-assignment"]');
      const value = () => card.querySelector('[data-field="value"]').value;
      pr.choose('value', 'Blake');
      button().click(); await pr.settle();
      out.asked = { title: pr.title(), imports: pr.count('importFile') };
      pr.click('cancel'); await pr.settle();
      out.kept = { value: value(), imports: pr.count('importFile'), dirty: !card.querySelector('[data-action="save"]').disabled };
      button().click(); await pr.settle(); pr.click('confirm');
      const gate = pr.hold.importFile = pr.defer(); await pr.settle();
      out.importing = { text: button().textContent, disabled: button().disabled, main: document.getElementById('positionReconciliationTableManagerBtn').textContent };
      button().click(); await pr.settle();
      out.cancelling = { cancels: pr.count('cancel'), disabled: button().disabled };
      pr.results.importFile = [{ status: 'cancelled', message: '已取消' }];
      gate.resolve(); await pr.settle();
      out.after = { text: button().textContent, disabled: button().disabled, value: value() };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.deepEqual(result.asked, { title: '放弃改动', imports: 0 });
    assert.deepEqual(result.kept, { value: 'Blake', imports: 0, dirty: true });
    assert.deepEqual(result.importing, { text: '取消导入', disabled: false, main: '取消导入' });
    assert.deepEqual(result.cancelling, { cancels: 1, disabled: true });
    assert.deepEqual(result.after, { text: '导入平盘渠道分工表', disabled: false, value: 'Blake' });
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 重新打开窗口时上一个窗口发起的运行还没做完：入口不可用并说明正在运行，做完后自动换成最新结果', async () => {
    await setup({ stage: 'ready', before: `pr.current = pr.view; pr.view = () => ({ ...pr.current(), busy: 'run' })` });
    const result = await js(`(async () => {
      const out = { running: { status: pr.status(), disabled: pr.disabled() } };
      pr.press('RunBtn'); await pr.settle(); out.running.runs = pr.count('run');
      pr.view = pr.current;
      pr.run = { period: '2026-12', channels: ['JPM-US'], adjustments: null, createdAt: '2026-12-21T18:05:00.000Z', revision: 'rev-1',
        stats: { rows: 7, participated: 6, writtenOff: 4, precise: 2, fuzzy: 2, manual: 0, missed: 2, adjustments: 0, emptyChannels: [], perChannel: [] } };
      for (let index = 0; index < 60 && pr.disabled()[0]; index += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      out.done = { status: pr.status(), disabled: pr.disabled() };
      const reads = pr.count('getState');
      await new Promise((resolve) => setTimeout(resolve, 2300));
      out.quiet = pr.count('getState') - reads;
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.deepEqual(result.running, { status: '正在运行，完成后会更新这里的提示。', disabled: [true, true, true, true, true], runs: 0 });
    assert.match(result.done.status, /待销账 6 行：精准命中 2 行/);
    assert.deepEqual(result.done.disabled, [false, false, false, false, false]);
    assert.equal(result.quiet, 0, '做完后不再反复读取');
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 导入期间关掉窗口再打开：没通过校验、有重复行的结果在新窗口补上，只显示一次；重复行的提示换掉对账单之前一直在', async () => {
    const warning = '有 1 行数据在不止一个文件里出现（每一列都相同），匹配表会各算一次';
    await setup({ stage: 'ready', before: `pr.current = pr.view; pr.view = () => ({ ...pr.current(), busy: 'import' })` });
    const result = await js(`(async () => {
      const out = {};
      const warning = ${JSON.stringify(warning)};
      const finish = async (view) => { pr.view = view; for (let index = 0; index < 60 && pr.disabled()[0]; index += 1) await new Promise((resolve) => setTimeout(resolve, 100)); await pr.settle(); };
      const read = () => ({ title: pr.title(), text: pr.text(), status: pr.status(), tone: pr.tone(), modals: pr.root.children.length });
      const imported = { id: 'm-1', status: 'success', kind: 'statement', message: '已导入「平盘交易对账单」，2 个文件共 4 行', warning };
      const view = () => { const base = pr.current(); return { ...base, inputs: base.inputs.map((item) => (item.kind === 'statement' ? { ...item, warning } : item)) }; };
      await finish(() => ({ ...view(), missedImport: imported }));
      out.done = read();
      pr.click('close'); await pr.settle();
      await pr.ui.invalidate(); await pr.settle();
      out.again = read();
      // 另一次：上一个窗口的导入没通过校验。
      pr.view = () => ({ ...pr.current(), missedImport: { id: 'm-2', status: 'rejected', errorCount: 1, errors: [{ row: 3, message: '卖出金额含公式，请提供原始值' }], message: '「平盘交易对账单」有 1 处不合格，未导入' } });
      await pr.ui.invalidate(); await pr.settle();
      out.rejected = read();
      pr.click('close'); await pr.settle();
      // 正开着别的弹窗：不顶掉，只写进状态框。
      pr.press('ConfigBtn'); await pr.settle();
      pr.view = () => ({ ...pr.current(), missedImport: { id: 'm-3', status: 'error', message: '磁盘空间不足' } });
      await pr.ui.invalidate(); await pr.settle();
      out.kept = read();
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.done.title, '请核对导入的文件');
    assert.ok(result.done.text.includes(warning) && result.done.status.includes(warning));
    assert.equal(result.done.tone, 'warning');
    assert.deepEqual([result.again.modals, result.again.tone], [0, 'warning']);
    assert.match(result.again.status, /可点击【开始运行】。 注意：「平盘交易对账单」有 1 行数据在不止一个文件里出现/);
    assert.equal(result.rejected.title, '导入未通过校验');
    assert.match(result.rejected.text, /第 3 行：卖出金额含公式/);
    assert.deepEqual([result.rejected.status, result.rejected.tone], ['「平盘交易对账单」有 1 处不合格，未导入', 'error']);
    assert.deepEqual([result.kept.title, result.kept.modals, result.kept.status], ['配置/数据管理', 1, '导入失败：磁盘空间不足']);
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 数据管理：换筛选条件后读取失败，不留着上一次的行数与页码', async () => {
    await setup({ stage: 'confirmed' });
    const result = await js(`(async () => {
      pr.ui.commands.openManager({ initialTab: 'data' }); await pr.settle();
      const card = pr.root.querySelector('.position-recon-manager-card');
      const read = () => [card.querySelector('[data-role="count"]').textContent, card.querySelector('[data-role="page"]').textContent];
      const before = read();
      pr.results.listRows = [{ status: 'error', message: '读取失败' }];
      pr.choose('data-channel', 'JPM-US'); await pr.settle();
      return { before, after: read(), retry: Boolean(card.querySelector('[data-action="retry"]')), errors: window.__testErrors };
    })()`);
    assert.match(result.before[0], /共 450 行/);
    assert.deepEqual([result.after, result.retry], [['', ''], true]);
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 数据管理：销账数据与对账单匹配表按账期、批次、换汇渠道筛选，翻页读取，【一键导出】导出当前筛选', async () => {
    await setup({ stage: 'confirmed', layout: { width: 1320, height: 900 } });
    const result = await js(`(async () => {
      const out = {};
      pr.batches.push({ id: 7, batchNo: '2026-11v2', period: '2026-11', version: 2, channels: ['JPM-US', 'CITI-SG'], stats: pr.batches[0].stats, confirmedAt: '2026-11-30T18:10:00.000Z' });
      pr.ui.commands.openManager({ initialTab: 'data' }); await pr.settle();
      const card = () => pr.root.querySelector('.position-recon-manager-card');
      const options = (field) => [...card().querySelector('[data-field="' + field + '"]').options].map((option) => option.textContent);
      const count = () => card().querySelector('[data-role="count"]').textContent;
      const page = () => card().querySelector('[data-role="page"]').textContent;
      out.opened = { tabs: [...card().querySelectorAll('[data-tab]')].map((button) => button.getAttribute('aria-selected')), nav: [...card().querySelectorAll('[data-section]')].map((button) => button.textContent),
        heading: card().querySelector('[data-role="manager-title"]').textContent, periods: options('data-period'), sources: options('data-source'), channels: options('data-channel'),
        request: pr.last('listRows'), headers: card().querySelectorAll('thead th').length, rows: card().querySelectorAll('tbody tr').length, count: count(), page: page(),
        footer: [...card().querySelectorAll('[data-role="footer"] button')].map((button) => button.textContent) };
      const wrap = card().querySelector('.position-recon-data-wrap').getBoundingClientRect();
      const pane = card().querySelector('.position-recon-manager-pane').getBoundingClientRect();
      const head = card().querySelector('thead th').getBoundingClientRect();
      out.layout = { inside: wrap.right <= pane.right + 1 && wrap.bottom <= pane.bottom + 1, tall: wrap.height > 300, stickyHead: Math.abs(head.top - wrap.top) <= 2 };
      card().querySelector('[data-action="next"]').click(); await pr.settle();
      card().querySelector('[data-action="next"]').click(); await pr.settle();
      out.lastPage = { request: pr.last('listRows'), page: page(), next: card().querySelector('[data-action="next"]').disabled, prev: card().querySelector('[data-action="prev"]').disabled };
      pr.choose('data-period', '2026-11'); await pr.settle();
      out.period = { sources: options('data-source'), channels: options('data-channel'), request: pr.last('listRows') };
      pr.choose('data-channel', 'CITI-SG'); await pr.settle();
      out.channel = { request: pr.last('listRows'), count: count(), rows: card().querySelectorAll('tbody tr').length };
      card().querySelector('[data-section="matching"]').click(); await pr.settle();
      out.matching = { heading: card().querySelector('[data-role="manager-title"]').textContent, request: pr.last('listRows'), headers: card().querySelectorAll('thead th').length };
      card().querySelector('[data-action="export"]').click(); await pr.settle();
      out.exported = { payload: pr.last('exportFile'), status: pr.status(), open: pr.title() };
      card().querySelector('[data-tab="config"]').click(); await pr.settle();
      out.backToConfig = { heading: card().querySelector('[data-role="manager-title"]').textContent, guard: pr.title() };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.deepEqual(result.opened.tabs, ['false', 'true']);
    assert.deepEqual(result.opened.nav, ['销账数据', '对账单匹配表', '原始文件']);
    assert.deepEqual([result.opened.heading, result.opened.periods, result.opened.sources, result.opened.channels],
      ['销账数据', ['全部账期', '2026-12', '2026-11'], ['2026-12v1', '2026-11v2'], ['全部渠道', 'JPM-US']]);
    assert.deepEqual(result.opened.request, { source: 'batch', batchId: 1, section: 'writeoff', channel: '', offset: 0, limit: 200 });
    assert.deepEqual([result.opened.headers, result.opened.rows, result.opened.page], [26, 200, '第 1–200 行']);
    assert.match(result.opened.count, /^2026-12v1：共 450 行，.* 确认$/);
    assert.deepEqual(result.opened.footer, ['删除', '一键导出', '返回']);
    assert.deepEqual(result.layout, { inside: true, tall: true, stickyHead: true });
    assert.deepEqual([result.lastPage.request.offset, result.lastPage.page, result.lastPage.next, result.lastPage.prev], [400, '第 401–450 行', true, false]);
    assert.deepEqual([result.period.sources, result.period.channels], [['2026-11v2'], ['全部渠道', 'JPM-US', 'CITI-SG']]);
    assert.deepEqual(result.period.request, { source: 'batch', batchId: 7, section: 'writeoff', channel: '', offset: 0, limit: 200 });
    assert.deepEqual([result.channel.request.channel, result.channel.rows], ['CITI-SG', 3]);
    assert.match(result.channel.count, /^2026-11v2 · CITI-SG：共 3 行/);
    assert.deepEqual([result.matching.heading, result.matching.request.section, result.matching.headers], ['对账单匹配表', 'matching', 40]);
    assert.deepEqual(result.exported.payload, { section: 'matching', source: 'batch', batchId: 1, channel: '' });
    assert.match(result.exported.status, /^已导出 4 行/);
    assert.equal(result.exported.open, '配置/数据管理');
    assert.deepEqual(result.backToConfig, { heading: '渠道分工', guard: '配置/数据管理' });
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 数据管理：【删除】先确认（默认停在取消），删所选的整个批次或待确认结果；换汇渠道筛选不缩小删除范围；对不上时不删并刷新', async () => {
    await setup({ stage: 'pending-confirm', layout: { width: 1320, height: 900 } });
    const result = await js(`(async () => {
      const out = {};
      pr.batches.push({ id: 7, batchNo: '2026-11v2', period: '2026-11', version: 2, channels: ['JPM-US', 'CITI-SG'], stats: pr.run.stats, confirmedAt: '2026-11-30T18:10:00.000Z' });
      pr.ui.commands.openManager({ initialTab: 'data' }); await pr.settle();
      const card = () => pr.root.querySelector('.position-recon-manager-card');
      const sources = () => [...card().querySelector('[data-field="data-source"]')?.options || []].map((option) => option.textContent);
      const press = async () => { card().querySelector('[data-action="delete"]').click(); await pr.settle(); };
      const asked = () => ({ title: pr.title(), text: pr.text(), focus: document.activeElement.dataset.action, danger: pr.button('confirm').className });
      await press();
      out.run = asked();
      pr.click('cancel'); await pr.settle();
      out.cancelled = { deletes: pr.count('deleteData'), sources: sources() };
      await press(); pr.click('confirm'); await pr.settle();
      out.runDeleted = { payload: pr.last('deleteData'), sources: sources(), status: pr.status(), confirmDisabled: document.getElementById('positionReconciliationExportBtn').disabled };
      // 筛选了一个渠道：确认框里说明删的是整个批次。主进程说已变更：没删，提示后刷新。
      pr.choose('data-channel', 'CITI-SG'); await pr.settle();
      pr.results.deleteData = [{ status: 'error', message: '要删除的数据不存在或已变更，未删除，请刷新后重试' }];
      const before = pr.count('listData');
      await press();
      out.batch = asked();
      pr.click('confirm'); await pr.settle();
      out.failed = { title: pr.title(), text: pr.text(), refreshed: pr.count('listData') > before };
      pr.click('confirm'); await pr.settle();
      out.kept = sources();
      // 读不出数据的批次也能删。
      pr.results.listRows = [{ status: 'error', message: '读取失败' }];
      pr.choose('data-channel', 'JPM-US'); await pr.settle();
      out.unreadable = [card().querySelector('[data-action="delete"]').disabled, card().querySelector('[data-action="export"]').disabled];
      await press(); pr.click('confirm'); await pr.settle();
      out.batchDeleted = { payload: pr.last('deleteData'), text: card().querySelector('.position-recon-manager-content').textContent.trim(), remove: card().querySelector('[data-action="delete"]').disabled };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.deepEqual([result.run.title, result.run.focus], ['删除待确认结果', 'cancel']);
    assert.match(result.run.danger, /danger-btn/);
    assert.match(result.run.text, /确认删除账期 2026-12 待确认的运行结果？.*销账 4 行.*已读入的调整会一起删除，不能恢复，需要重新运行。/);
    assert.deepEqual(result.cancelled, { deletes: 0, sources: ['2026-12 待确认', '2026-11v2'] });
    assert.deepEqual([result.runDeleted.payload, result.runDeleted.sources, result.runDeleted.confirmDisabled], [{ target: 'run', revision: 'rev-0' }, ['2026-11v2'], true]);
    assert.match(result.runDeleted.status, /^已删除 2026-12 待确认的运行结果。/);
    assert.equal(result.batch.title, '删除批次');
    assert.match(result.batch.text, /确认删除批次 2026-11v2？.*删除的是全部换汇渠道的数据，不只是当前筛选的「CITI-SG」.*只有这个批次用到的原始文件会一起删除，不能恢复。批次号不会重复使用。/);
    assert.deepEqual([result.failed.title, result.failed.refreshed, result.kept], ['删除失败', true, ['2026-11v2']]);
    assert.match(result.failed.text, /已变更，未删除/);
    assert.deepEqual(result.unreadable, [false, true]);
    assert.deepEqual([result.batchDeleted.payload, result.batchDeleted.remove], [{ target: 'batch', batchId: 7 }, true]);
    assert.match(result.batchDeleted.text, /^还没有销账数据/);
    assert.deepEqual(result.errors, []);
  });

  await test('平盘订单销账处理 配置 → 导入文件：「存储原始导入文件」默认勾选、单独保存不问作废；删除输入表先确认，未保存的勾选保留', async () => {
    await setup({ stage: 'pending-confirm', layout: { width: 1320, height: 900 } });
    const result = await js(`(async () => {
      const out = {};
      pr.press('ConfigBtn'); await pr.settle();
      const card = () => pr.root.querySelector('.position-recon-manager-card');
      out.nav = [...card().querySelectorAll('[data-section]')].map((button) => button.textContent);
      card().querySelector('[data-section="imports"]').click(); await pr.settle();
      const box = () => card().querySelector('[data-field="keep-originals"]');
      const save = () => card().querySelector('[data-action="save"]');
      const rows = () => [...card().querySelectorAll('tbody tr')].map((row) => [row.querySelector('.position-recon-state').textContent, row.querySelector('[data-delete-kind]')?.textContent || '']);
      out.opened = { checked: box().checked, save: save().disabled, rows: rows() };
      box().click(); await pr.settle();
      out.changed = save().disabled;
      box().click(); await pr.settle();
      out.back = save().disabled;
      box().click(); save().click(); await pr.settle();
      out.saved = { payload: pr.last('saveImportOptions'), title: pr.title(), save: save().disabled, run: Boolean(pr.run), checked: box().checked };
      // 勾选改了还没保存时删除一张表：先问，删完只更新表格。
      box().click(); await pr.settle();
      card().querySelector('[data-delete-kind="statement"]').click(); await pr.settle();
      out.asked = { title: pr.title(), text: pr.text(), focus: document.activeElement.dataset.action };
      pr.click('cancel'); await pr.settle();
      out.cancelled = pr.count('deleteData');
      card().querySelector('[data-delete-kind="statement"]').click(); await pr.settle();
      pr.click('confirm'); await pr.settle();
      out.deleted = { payload: pr.last('deleteData'), rows: rows(), checked: box().checked, save: save().disabled, status: pr.status() };
      // 读不到最新状态：不删。
      pr.results.getState = [{ status: 'error', message: '读取失败' }];
      card().querySelector('[data-delete-kind="source"]').click(); await pr.settle();
      out.unknown = { title: pr.title(), text: pr.text(), deletes: pr.count('deleteData') };
      pr.click('confirm'); await pr.settle();
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.deepEqual(result.nav, ['渠道分工', '对账账期', '平盘订单销账处理', '导入文件']);
    assert.deepEqual(result.opened, { checked: true, save: true, rows: Array(4).fill(['已导入', '删除']) });
    assert.deepEqual([result.changed, result.back], [false, true]);
    assert.deepEqual(result.saved, { payload: { keepOriginals: false }, title: '配置/数据管理', save: true, run: true, checked: false });
    assert.deepEqual([result.asked.title, result.asked.focus, result.cancelled], ['删除导入的文件', 'cancel', 0]);
    assert.match(result.asked.text, /确认删除已导入的「平盘交易对账单」？已确认的批次不受影响。.*平盘交易对账单\.xlsx，12 行.*不能恢复，没有批次用到的原始文件会一起删除。当前尚未确认的运行结果（含已读入的调整）会作废/);
    assert.deepEqual(result.deleted.payload, { target: 'input', kind: 'statement', importedAt: '2026-12-21T18:00:00.000Z' });
    assert.deepEqual([result.deleted.rows[2], result.deleted.checked, result.deleted.save], [['未导入', ''], true, false]);
    assert.match(result.deleted.status, /^已删除「平盘交易对账单」。 请点击【导入文件】导入：平盘交易对账单/);
    assert.deepEqual([result.unknown.title, result.unknown.deletes], ['读取状态失败', 1]);
    assert.match(result.unknown.text, /本次没有删除/);
    assert.deepEqual(result.errors, []);
  });

  for (const theme of ['light', 'dark']) await test(`平盘订单销账处理 数据管理 → 原始文件：列出文件、所属表与用于哪些批次，可逐个导出；没有存储的照实说明；超长文件名换行不撑宽（${theme}）`, async () => {
    await setup({ stage: 'confirmed', layout: { width: 1320, height: 900, theme } });
    const result = await js(`(async () => {
      const out = {};
      const file = (extra) => ({ id: 'k|' + extra.fileName, kind: 'source', label: '差错中心(平盘交易资金流)导出全量表', stored: true, fileName: '全量表.xlsx', sha256: 'a1', sizeBytes: 3 * 1024 * 1024,
        rowCount: 12, importedAt: '2026-12-21T18:00:00.000Z', current: true, pending: false, batches: ['2026-12v1'], ordinal: 0, ...extra });
      pr.ui.commands.openManager({ initialTab: 'data', initialSection: 'originals' }); await pr.settle();
      const card = () => pr.root.querySelector('.position-recon-manager-card');
      out.empty = card().querySelector('.position-recon-manager-content').textContent.trim();
      pr.originals = [file({}), file({ fileName: 'FX_POSITION_RECONCILIATION_EXPORT_20261201_20261231_0123456789012345678901234567890123456789_全量导出最终版本.xlsx', sha256: 'b2', sizeBytes: 2048,
          current: false, pending: true, batches: Array.from({ length: 12 }, (_, index) => '2026-12v' + (index + 1)) }),
        file({ id: 'same', fileName: '同一内容.xlsx' }),
        file({ id: 'none', stored: false, fileName: '', sha256: undefined, sizeBytes: null, importedAt: '', current: false, kind: 'adjustment', label: '待确认表（调整）' })];
      card().querySelector('[data-section="writeoff"]').click(); await pr.settle();
      card().querySelector('[data-section="originals"]').click(); await pr.settle();
      out.rows = [...card().querySelectorAll('tbody tr')].map((row) => [...row.cells].map((cell) => cell.textContent.trim()));
      out.count = card().querySelector('[data-role="count"]').textContent;
      out.footer = [...card().querySelectorAll('[data-role="footer"] button')].map((button) => button.textContent);
      const wrap = card().querySelector('.position-recon-data-wrap');
      out.fits = [wrap.scrollWidth <= wrap.clientWidth, wrap.getBoundingClientRect().right <= card().querySelector('.position-recon-manager-pane').getBoundingClientRect().right];
      card().querySelector('[data-original="same"]').click(); await pr.settle();
      out.exported = { payload: pr.last('exportOriginal'), status: pr.status(), title: pr.title() };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.empty, '还没有导入文件');
    assert.deepEqual([result.rows[0].slice(0, 4), result.rows[0][5]], [['全量表.xlsx', '差错中心(平盘交易资金流)导出全量表', '当前导入、2026-12v1', '3.0 MB'], '导出']);
    assert.match(result.rows[1][2], /^待确认结果、2026-12v1、/);
    assert.deepEqual(result.rows[3], ['（没有记录文件名）', '待确认表（调整）', '2026-12v1', '', '', '未存储']);
    assert.deepEqual([result.count, result.footer, result.fits], ['已存储 2 个文件，共 3.0 MB', ['返回'], [true, true]]);
    assert.deepEqual(result.exported, { payload: { id: 'same' }, status: '已导出：/fixture/origin.xlsx。 批次 2026-12v1 已确认，销账 4 行。可点击【导出文件】导出平盘订单销账表，到差错中心导入销账。', title: '配置/数据管理' });
    assert.deepEqual(result.errors, []);
    await layout.evidence(`position-originals-${theme}`);
    await js(`pr.ui.commands.openManager({ initialTab: 'config', initialSection: 'imports' }); pr.settle().then(() => void 0)`);
    await layout.evidence(`position-imports-${theme}`);
  });

  await test('平盘订单销账处理 功能下拉其余项只提示后续开放、不访问主进程；工厂构造不读 Main，离开时关闭本模块弹窗，销毁后按钮无效', async () => {
    await setup({ stage: 'ready' });
    const result = await js(`(async () => {
      const out = { statesAfterEnter: pr.count('getState') };
      const select = document.getElementById('positionReconciliationFunctionSelect');
      select.value = 'position-diff-confirm'; select.dispatchEvent(new Event('change', { bubbles: true }));
      out.soon = { status: pr.status(), disabled: pr.disabled() };
      const before = pr.calls.length;
      out.dialogs = [];
      for (const name of pr.ids) { pr.press(name); await pr.settle(); out.dialogs.push([pr.title(), pr.text().includes('「平盘对账差异确认」将在后续版本开放，敬请期待。目前可使用「平盘订单销账处理」「平盘资金性质校验」「平盘对账数据匹配」。'), window.__rendererModalHost.getTop().owner]); pr.click('confirm'); await pr.settle(); }
      out.noCalls = pr.calls.length === before;
      select.value = 'position-order-writeoff'; select.dispatchEvent(new Event('change', { bubbles: true }));
      out.back = pr.status();
      pr.press('ConfigBtn'); await pr.settle();
      out.left = { open: pr.root.children.length, leave: pr.ui.leave().status };
      await pr.settle();
      out.afterLeave = pr.root.children.length;
      pr.press('RunBtn'); await pr.settle();
      out.inactive = pr.count('run');
      await pr.ui.enter();
      pr.ui.dispose();
      const calls = pr.calls.length;
      for (const name of pr.ids) pr.press(name);
      await pr.settle();
      out.disposed = { calls: pr.calls.length === calls, modals: pr.root.children.length, enter: (await pr.ui.enter()).status };
      const fresh = window.__positionReconciliation.createPositionReconciliationUI({ api: pr.api, panel: document.getElementById('fixturePositionPanel'), modalHost: window.__rendererModalHost });
      out.constructed = pr.calls.length === calls;
      fresh.dispose();
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.statesAfterEnter, 1);
    assert.match(result.soon.status, /「平盘对账差异确认」将在后续版本开放，敬请期待。/);
    assert.deepEqual(result.soon.disabled, [false, false, false, false, false]);
    assert.deepEqual(result.dialogs, Array(5).fill(['敬请期待', true, 'position-reconciliation-process']));
    assert.equal(result.noCalls, true);
    assert.match(result.back, /可点击【开始运行】/);
    assert.deepEqual([result.left, result.afterLeave, result.inactive], [{ open: 1, leave: 'left' }, 0, 0]);
    assert.deepEqual(result.disposed, { calls: true, modals: 0, enter: 'stale' });
    assert.equal(result.constructed, true);
    assert.deepEqual(result.errors, []);
  });
};
