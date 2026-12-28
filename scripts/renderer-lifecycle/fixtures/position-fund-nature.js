'use strict';

const D = require('../../../src/backend/position-recon/fund-nature/definitions');
const { SHARED_INPUT_KINDS } = require('../../../src/backend/position-recon/definitions');
const { CONCLUSION, CONCLUSION_LABELS, RULE_OPERATORS, MAX_CONDITIONS, VALUE_MAX, normalizeConfig } = require('../../../src/backend/position-recon/fund-nature/config');
const { skipOptions } = require('../../../src/backend/position-recon/fund-nature/fund-types');

// 平盘资金性质校验：真实控制器、多选下拉与弹窗宿主；API 为受控替身（状态在内存中按主进程的阶段推进），不读写用户文件。
module.exports = async ({ js, load, reset, assert, test, layout }) => {
  const tipsCheck = require('../tips-check')({ js, assert, layout });
  const INPUTS = D.INPUT_ORDER.map((kind) => ({ kind, label: D.INPUT_LABELS[kind], required: D.REQUIRED_KINDS.includes(kind), shared: SHARED_INPUT_KINDS.includes(kind) }));
  const MAX_GROUPS = 3; // 上限由主进程给，这里给小一点，好核对到上限后不能再加

  // stage：起始阶段。imported：已导入的表，默认是必需的五张。needed：按需的表各有多少行流水要用它核对。before：进入模块之前执行的页面内代码。
  async function setup({ stage = 'ready', imported = null, needed = {}, functionId = 'position-fund-nature-check', layout: page = null, before = '' } = {}) {
    await reset(`<div id="modalRoot"></div>
      <section id="fixturePositionPanel">
        <select id="positionReconciliationFunctionSelect">
          ${[['position-order-writeoff', '平盘订单销账处理'], ['position-fund-nature-check', '平盘资金性质校验'], ['position-diff-confirm', '平盘对账差异确认']]
    .map(([value, label]) => `<option value="${value}"${value === functionId ? ' selected' : ''}>${label}</option>`).join('')}
        </select>
        <button id="positionReconciliationRunBtn">开始运行</button><button id="positionReconciliationTableManagerBtn">导入文件</button>
        <button id="positionReconciliationLinkedTableManagerBtn">导出文件</button><button id="positionReconciliationConfigBtn">配置/数据管理</button>
        <button id="positionReconciliationExportBtn">结果确认</button>
        <div id="positionReconciliationStatusBox"><span class="status-box-text">欢迎使用小助手</span></div>
      </section>`, page ? { layout: page } : {});
    const unset = (...stages) => stages.includes(stage);
    await js(`
      const inputs = ${JSON.stringify(INPUTS)};
      const counts = (extra = {}) => ({ verified: 0, changed: 0, initiator: 0, pending: 0, missed: 0, none: 0, kept: 0, ...extra });
      window.pf = { calls: [], hold: {}, results: {},
        defer() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; },
        tick: () => new Promise((resolve) => setTimeout(resolve, 0)),
        imported: new Map(${JSON.stringify(unset('missing-inputs') ? (imported || ['assignment']) : (imported || D.REQUIRED_KINDS))}.map((kind) => [kind, 12])),
        needed: ${JSON.stringify({ inbound: 0, outbound: 0, payout: 0, account: 0, ...needed })}, skippedRows: {}, accounts: false, peerRuns: [], staleRun: false,
        selection: ${JSON.stringify(unset('missing-inputs', 'need-assignment') ? null : { column: '现有分工', value: 'Alex' })},
        period: ${JSON.stringify(unset('missing-inputs', 'need-assignment', 'need-period') ? null : '2026-12')},
        // 我发起的调拨缺的买入方流水；补导一次少一组，跳过的留在结果里。
        lacking: [], run: null, batches: [], originals: [], config: { skipCheck: { enabled: false, types: [] }, customRules: [] }, left: 0 };
      // kind：mismatch 有单号相同但对不上的，skipped 有单号相同但设为不校验的，不给就是对账单里没有。
      pf.group = (channel, count, kind = '') => ({ channel, situation: { mismatch: '有单号相同的，但金额、币种或方向不符', skipped: '有单号相同的，但 FundType 设为不校验' }[kind] || '对账单里没有这个渠道',
        currency: 'EUR', count, amount: '1,234.56', mismatch: kind === 'mismatch', skipped: kind === 'skipped' });
      pf.missing = () => ({ count: pf.lacking.reduce((sum, item) => sum + item.count, 0), groups: pf.lacking });
      pf.stats = (extra = {}) => ({ total: 20, counts: counts({ verified: 6, changed: 5, initiator: 2, pending: pf.left ? 3 : 0, missed: 4, none: pf.left ? 0 : 3 }), outside: counts({ changed: 1, pending: pf.left ? 1 : 0 }),
        reasons: pf.left ? [{ label: '调拨单号对得上，但金额、币种或方向不符', count: 3 }, { label: '轧差合并，未自动处理', count: 1 }] : [], missing: pf.missing(),
        channels: { withoutMapping: [], withoutRows: [], conflicts: [], unmapped: 0 }, ruleConflicts: { count: 0, samples: [] }, skipped: [], transfers: { orders: 4, fx: 3 }, adjusted: 0, ...extra });
      pf.newRun = (extra = {}) => ({ period: pf.period, channels: ['FX-A', 'FX-B'], stats: pf.stats(), adjustments: null, adjustFile: null, createdAt: '2026-12-24T18:05:00.000Z', revision: 'rev-' + pf.calls.length, ...extra });
      pf.newBatch = (run) => { const version = pf.batches.length + 1; return { id: version, batchNo: run.period + 'v' + version, period: run.period, version, channels: run.channels, stats: run.stats, confirmedAt: '2026-12-24T18:10:00.000Z' }; };
      pf.discard = () => { const had = Boolean(pf.run); pf.run = null; pf.confirmed = false; return had; };
      // 按需的表：缺银行对账单、映射或没选分工时还算不出要核对多少行。
      pf.neededOf = (kind) => (pf.imported.has('bank') && pf.imported.has('mapping') && pf.selection && kind in pf.needed ? pf.needed[kind] : null);
      // 出账拆成两种 FundType，其余各一种。
      pf.typesOf = (kind) => { const rows = pf.neededOf(kind); return !rows ? [] : kind === 'outbound' ? [{ name: 'outbound', rows: rows - 1 }, { name: 'Ach Return', rows: 1 }] : [{ name: kind === 'account' ? 'Others' : 'Inbound', rows }]; };
      pf.needOf = (kind) => ({ neededRows: pf.neededOf(kind), neededTypes: pf.typesOf(kind), skippedRows: pf.skippedRows[kind] || 0 });
      pf.view = () => {
        const ready = inputs.every((item) => !item.required || pf.imported.has(item.kind));
        const stage = !ready ? 'missing-inputs' : !pf.selection ? 'need-assignment' : !pf.period ? 'need-period' : pf.run ? 'pending-confirm' : pf.confirmed ? 'confirmed' : 'ready';
        return { status: 'success', busy: null, stage, configError: null, selection: pf.selection, channels: pf.selection ? ['FX-A', 'FX-B'] : [], period: pf.period,
          run: pf.run, staleRun: pf.staleRun, latestBatch: pf.batches[0] || null, missedImport: null, keepOriginals: true, peerRuns: pf.peerRuns,
          inputs: inputs.map((item) => { const rowCount = pf.imported.get(item.kind); const has = rowCount !== undefined;
            return { ...item, imported: has, fileName: has ? item.label + '.xlsx' : null, rowCount: has ? rowCount : null, importedAt: has ? '2026-12-24T18:00:00.000Z' : null, warning: '', ...pf.needOf(item.kind) }; }),
          accounts: { label: '清结算银行账户表（设置 → 账户管理）', imported: pf.accounts, fileName: pf.accounts ? '账户表.xlsx' : null, ...pf.needOf('account') } };
      };
      pf.writeoffView = () => ({ status: 'success', busy: null, stage: 'pending-confirm', configError: null, selection: pf.selection, channels: ['FX-A'], period: pf.period, latestBatch: null, missedImport: null, keepOriginals: true, peerRuns: pf.run ? [{ label: '平盘资金性质校验', inputs: ['assignment', 'repair'] }] : [],
        run: { period: pf.period, channels: ['FX-A'], stats: { rows: 6, participated: 6, writtenOff: 4, precise: 2, fuzzy: 2, manual: 0, missed: 2, perChannel: [] }, adjustments: null, revision: 'writeoff-1' },
        inputs: [['assignment', '平盘渠道分工表', true], ['repair', '账单修复表', true], ['statement', '平盘交易对账单', false], ['source', '差错中心(平盘交易资金流)导出全量表', false]]
          .map(([kind, label, shared]) => ({ kind, label, shared, imported: true, fileName: label + '.xlsx', rowCount: 9, importedAt: '2026-12-24T18:00:00.000Z', warning: null })) });
      pf.respond = async (name, payload, fallback) => {
        pf.calls.push([name, payload]);
        if (pf.hold[name]) await pf.hold[name].promise;
        const queued = pf.results[name];
        const value = Array.isArray(queued) ? queued.shift() : queued;
        return JSON.parse(JSON.stringify(value || fallback()));
      };
      const labelOf = (kind) => inputs.find((item) => item.kind === kind).label;
      const answers = {
        getState: (payload) => (payload ? pf.view() : pf.writeoffView()),
        importFile: ({ kind }) => { const runDiscarded = pf.discard();
          if (kind === 'buyer') pf.lacking = pf.lacking.slice(1);
          if (kind === 'bank') pf.imported.delete('buyer');
          pf.peerRuns = pf.peerRuns.filter((item) => !item.inputs.includes(kind));
          pf.imported.set(kind, 12);
          return { status: 'success', kind, rowCount: 12, runDiscarded, message: '已导入「' + labelOf(kind) + '」，共 12 行' }; },
        cancel: () => ({ status: 'success' }),
        getAssignment: () => ({ status: 'success', imported: true, fileName: '平盘渠道分工表.xlsx', importedAt: '2026-12-24T18:00:00.000Z', rowCount: 2,
          options: [{ column: '现有分工', values: [{ value: 'Alex', channels: ['FX-A', 'FX-B'] }, { value: 'Blake', channels: ['FX-C'] }] }], selection: pf.selection, channels: ['FX-A', 'FX-B'] }),
        saveAssignment: ({ column, value }) => { pf.selection = { column, value }; pf.peerRuns = []; pf.discard(); return { status: 'success', selection: pf.selection, channels: ['FX-A', 'FX-B'], message: '渠道分工已保存，共 2 个换汇渠道' }; },
        savePeriod: ({ period }) => { pf.period = period; pf.peerRuns = []; pf.discard(); return { status: 'success', period, message: '对账账期已设为 ' + period }; },
        getConfig: () => ({ status: 'success', config: pf.config, configError: null, channels: ['FX-A', 'FX-B'], options: ${JSON.stringify({
    fundTypes: skipOptions([]), fields: [...D.BANK_HEADERS], operators: [...RULE_OPERATORS], conclusions: Object.values(CONCLUSION).map((value) => ({ value, label: CONCLUSION_LABELS[value] })),
    maxGroups: MAX_GROUPS, maxConditions: MAX_CONDITIONS, valueMax: VALUE_MAX })} }),
        saveConfig: ({ config }) => { pf.config = config; pf.discard(); return { status: 'success', config, message: '配置已保存' }; },
        saveImportOptions: ({ keepOriginals }) => ({ status: 'success', keepOriginals, message: '已保存' }),
        run: ({ skipMissingBuyers }) => {
          const lacking = [...inputs.filter((item) => pf.neededOf(item.kind) && !pf.imported.has(item.kind)).map((item) => ({ kind: item.kind, label: item.label, rows: pf.neededOf(item.kind), types: pf.typesOf(item.kind) })),
            ...(pf.neededOf('account') && !pf.accounts ? [{ kind: 'account', label: '清结算银行账户表（设置 → 账户管理）', rows: pf.neededOf('account'), types: pf.typesOf('account') }] : [])];
          if (lacking.length) return { status: 'missing-orders', missing: lacking, message: '有流水要用这些表核对，还没有导入：' + lacking.map((item) => item.label + '（' + item.rows + ' 行）').join('、') };
          if (pf.lacking.length && !skipMissingBuyers) return { status: 'missing-buyers', missing: pf.missing(), message: '有 ' + pf.missing().count + ' 笔由我发起的调拨找不到买入方流水' };
          pf.staleRun = false; pf.run = pf.newRun();
          return { status: 'success', run: pf.run, message: '运行完成。' }; },
        importAdjustments: () => { pf.left = 0;
          pf.run = pf.newRun({ adjustments: { rows: 4, changed: 2, kept: 1, initiator: 1, source: 'same', fileName: '待确认表.xlsx' }, adjustFile: { fileName: '待确认表.xlsx', source: 'same', rows: 4, replacedRows: 0 } });
          pf.run.stats.counts.kept = 1;
          return { status: 'success', summary: pf.run.adjustments, run: pf.run, message: '已读取 4 行调整' }; },
        confirm: ({ force }) => { const left = pf.run.stats.counts.pending + pf.run.stats.outside.pending;
          if (left && !force) return { status: 'unresolved', count: left, reasons: pf.run.stats.reasons, message: '还有 ' + left + ' 行待确认没有处理' };
          const batch = pf.newBatch(pf.run); pf.batches.unshift(batch); pf.run = null; pf.confirmed = true;
          return { status: 'success', batch, message: '已确认，批次 ' + batch.batchNo + '：改动 6 行' }; },
        exportFile: () => ({ status: 'success', rows: 6, filePath: '/fixture/out.xlsx', message: '已导出 6 行：/fixture/out.xlsx' }),
        exportOriginal: () => ({ status: 'success', filePath: '/fixture/origin.xlsx', message: '已导出：/fixture/origin.xlsx' }),
        listOriginals: () => ({ status: 'success', keepOriginals: true, files: pf.originals }),
        deleteData: ({ target, batchId, kind }) => { if (target === 'run') pf.run = null; else if (target === 'batch') pf.batches = pf.batches.filter((item) => item.id !== batchId);
          else { pf.imported.delete(kind); if (kind === 'bank') pf.imported.delete('buyer'); pf.discard(); }
          return { status: 'success', message: '已删除' }; },
        listData: () => ({ status: 'success', pending: pf.run, batches: pf.batches }),
        listRows: ({ section, offset = 0, limit }) => { const total = section === 'unresolved' ? 0 : 230; const width = { result: 48, unresolved: 50, transfers: 26 }[section]; const size = Math.max(0, Math.min(limit, total - offset));
          return { status: 'success', headers: Array.from({ length: width }, (_, index) => '列' + (index + 1)), total, offset, note: section === 'unresolved' && pf.rowNote || '',
            rows: Array.from({ length: size }, (_, index) => Array.from({ length: width }, (_cell, col) => 'R' + (offset + index + 1) + 'C' + (col + 1))) }; }
      };
      pf.api = Object.fromEntries(Object.entries(answers).map(([name, answer]) => [name, (payload) => pf.respond(name, payload, () => answer(payload))]));
      pf.count = (name) => pf.calls.filter((call) => call[0] === name).length;
      pf.last = (name) => pf.calls.filter((call) => call[0] === name).at(-1)?.[1];
      pf.root = document.getElementById('modalRoot');
      pf.top = () => pf.root.lastElementChild;
      pf.title = () => pf.top()?.querySelector('.dialog-title')?.firstChild.textContent || '';
      pf.text = (element = pf.top()) => (element?.textContent || '').replace(/\\s+/g, ' ').trim();
      pf.button = (action) => pf.top().querySelector('[data-action="' + action + '"]');
      pf.click = (action) => { const button = pf.button(action); if (!button) throw new Error('缺少按钮 ' + action); button.click(); return pf.settle(); };
      pf.set = (element, value) => { element.value = value; element.dispatchEvent(new Event('input', { bubbles: true })); element.dispatchEvent(new Event('change', { bubbles: true })); };
      pf.rows = (selector) => [...pf.top().querySelectorAll(selector + ' tbody tr')].map((row) => [...row.children].map((cell) => pf.text(cell)));
      pf.status = () => document.querySelector('#positionReconciliationStatusBox .status-box-text').textContent;
      pf.tone = () => document.getElementById('positionReconciliationStatusBox').dataset.tone;
      pf.ids = ['RunBtn', 'TableManagerBtn', 'LinkedTableManagerBtn', 'ConfigBtn', 'ExportBtn'];
      pf.disabled = () => pf.ids.map((name) => document.getElementById('positionReconciliation' + name).disabled);
      pf.press = (name) => { document.getElementById('positionReconciliation' + name).click(); return pf.settle(); };
      pf.settle = async () => { for (let index = 0; index < 8; index += 1) await pf.tick(); };
      pf.change = (value) => { const select = document.getElementById('positionReconciliationFunctionSelect'); select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); return pf.settle(); };
      pf.open = async (tab, section) => { pf.ui.commands.openManager({ initialTab: tab, initialSection: section }); await pf.settle(); };
      pf.section = async (section) => { pf.top().querySelector('[data-section="' + section + '"]').click(); await pf.settle(); };
      pf.panel = () => document.querySelector('.multi-select-panel');
      pf.trigger = () => document.querySelector('.multi-select');
      pf.boxes = () => [...pf.panel().querySelectorAll('input')];
      if (${JSON.stringify(stage)} === 'pending-confirm') pf.run = pf.newRun();
      if (${JSON.stringify(stage)} === 'confirmed') { pf.batches.unshift(pf.newBatch(pf.newRun())); pf.confirmed = true; }
      void 0;`);
    for (const file of ['src/renderer/multi-select.js', 'src/renderer-position-config-form.js', 'src/renderer-position-fund-nature.js', 'src/renderer-position-data-matching.js', 'src/renderer-position-reconciliation.js']) await load(file);
    await js(`pf.ui = window.__positionReconciliation.createPositionReconciliationUI({
      api: pf.api, panel: document.getElementById('fixturePositionPanel'), modalHost: window.__rendererModalHost }); void 0;`);
    await js(`${before}; pf.ui.enter().then(() => void 0)`);
  }
  const run = (body) => js(`(async () => { const out = {}; ${body}; out.errors = window.__testErrors; return out; })()`);
  const SHARED_TAG = '共用';

  await test('平盘资金性质校验 首次使用：缺必需的表时逐张列出；导入弹窗分必需与按需，标出共用的表与要核对的行数，账户表只说明到哪里导入；导入后选分工、设账期', async () => {
    await setup({ stage: 'missing-inputs' });
    const result = await run(`
      out.initial = { status: pf.status(), disabled: pf.disabled(), feature: pf.calls.map(([, payload]) => payload?.feature) };
      await pf.press('RunBtn'); out.blocked = { title: pf.title(), lines: [...pf.top().querySelectorAll('li')].map((item) => item.textContent), runs: pf.count('run') }; await pf.click('confirm');
      await pf.press('TableManagerBtn');
      const read = () => pf.rows('.position-recon-input-table').map((cells) => [cells[0], cells[1] ?? '', cells.at(-1)]);
      out.dialog = read();
      for (const kind of ['mapping', 'bank', 'transfer', 'repair']) { pf.top().querySelector('[data-kind="' + kind + '"]').click(); await pf.settle(); }
      out.imported = { rows: read(), payloads: pf.calls.filter(([name]) => name === 'importFile').map(([, payload]) => payload), status: pf.status() };
      await pf.click('return');
      await pf.press('RunBtn'); pf.set(pf.top().querySelector('[data-field="value"]'), 'Alex'); await pf.click('confirm'); await pf.click('confirm');
      pf.set(pf.top().querySelector('[data-field="period-year"]'), String(new Date().getFullYear())); pf.set(pf.top().querySelector('[data-field="period-month"]'), '12'); await pf.click('confirm');
      out.done = { modals: pf.root.children.length, saved: pf.last('saveAssignment'), period: pf.last('savePeriod').feature, status: pf.status(), runs: pf.count('run') };`);
    assert.equal(result.initial.status, '请点击【导入文件】导入：账单修复表、换汇渠道映射配置、银行对账单、网关原始调拨订单。');
    assert.deepEqual(result.initial.disabled, [false, false, true, false, true]);
    assert.deepEqual(result.initial.feature, ['fund-nature']);
    assert.deepEqual(result.blocked, { title: '无法运行', lines: ['账单修复表', '换汇渠道映射配置', '银行对账单', '网关原始调拨订单'], runs: 0 });
    assert.deepEqual(result.dialog, [
      ['必需', '', '必需'], [`平盘渠道分工表${SHARED_TAG}平盘渠道分工表.xlsx`, '已导入', '重新导入'], [`账单修复表${SHARED_TAG}`, '未导入', '导入'], ['换汇渠道映射配置', '未导入', '导入'],
      ['银行对账单', '未导入', '导入'], ['网关原始调拨订单', '未导入', '导入'],
      ['按需', '', '按需'], ['网关原始入账订单', '未导入', '导入'], ['网关原始出账订单', '未导入', '导入'], ['中台出金全量信息表', '未导入', '导入'],
      ['买入方银行对账单运行时提示缺买入方流水再补导，可以分几次导', '未导入', '补导'], ['清结算银行账户表（设置 → 账户管理）', '未导入', '']]);
    assert.deepEqual(result.imported.payloads, ['mapping', 'bank', 'transfer', 'repair'].map((kind) => ({ kind, feature: 'fund-nature' })));
    assert.deepEqual(result.imported.rows.slice(1, 6).map((row) => row[2]), Array(5).fill('重新导入'));
    assert.match(result.imported.status, /已导入「账单修复表」，共 12 行。 所需文件已导入，请点击【开始运行】选择渠道分工。/);
    assert.deepEqual(result.done.saved, { column: '现有分工', value: 'Alex', feature: 'fund-nature' });
    assert.deepEqual([result.done.modals, result.done.period, result.done.runs], [0, 'fund-nature', 0]);
    assert.match(result.done.status, /渠道分工「现有分工：Alex」共 2 个换汇渠道，对账账期 \d{4}-12，可点击【开始运行】。/);
    assert.deepEqual(result.errors, []);
  });

  await test('平盘资金性质校验 切换功能：换过来重新读状态、请求都带上功能标识；读的时候不留着上一个功能的提示与入口；换到未开放的只换提示', async () => {
    await setup({ stage: 'ready', functionId: 'position-order-writeoff' });
    const result = await run(`
      out.writeoff = { status: pf.status(), disabled: pf.disabled() };
      const gate = pf.hold.getState = pf.defer();
      await pf.change('position-fund-nature-check');
      out.reading = { status: pf.status(), disabled: pf.disabled() };
      delete pf.hold.getState; gate.resolve(); await pf.settle();
      out.fund = { status: pf.status(), disabled: pf.disabled(), reads: pf.calls.map(([, payload]) => payload?.feature ?? '') };
      await pf.press('LinkedTableManagerBtn');
      await pf.press('TableManagerBtn'); out.dialog = pf.text(pf.top().querySelector('tbody')).includes('网关原始调拨订单'); await pf.click('return');
      const calls = pf.calls.length;
      await pf.change('position-diff-confirm'); out.soon = pf.status();
      await pf.press('RunBtn'); out.soonText = pf.text(pf.top().querySelector('.position-recon-message')); await pf.click('confirm');
      await pf.change('position-fund-nature-check'); out.back = { status: pf.status(), quiet: pf.calls.length === calls };
      pf.results.getState = [{ status: 'error', message: '数据库不可用' }];
      await pf.change('position-order-writeoff'); out.failed = { status: pf.status(), tone: pf.tone(), disabled: pf.disabled() };
      await pf.change('position-diff-confirm'); await pf.change('position-order-writeoff'); out.recovered = pf.status();`);
    assert.match(result.writeoff.status, /待销账 6 行/);
    assert.deepEqual(result.writeoff.disabled, [false, false, false, false, false]);
    assert.deepEqual(result.reading, { status: '正在读取当前状态，请稍候…', disabled: [false, false, true, false, true] });
    assert.match(result.fund.status, /共 2 个换汇渠道，对账账期 2026-12，可点击【开始运行】。/);
    assert.deepEqual([result.fund.disabled, result.fund.reads], [[false, false, true, false, true], ['', 'fund-nature']]);
    assert.equal(result.dialog, true);
    assert.equal(result.soon, '「平盘对账差异确认」将在后续版本开放，敬请期待。');
    assert.equal(result.soonText, '「平盘对账差异确认」将在后续版本开放，敬请期待。目前可使用「平盘订单销账处理」「平盘资金性质校验」「平盘对账数据匹配」。');
    assert.deepEqual(result.back, { status: result.fund.status, quiet: true });
    assert.deepEqual(result.failed, { status: '状态读取失败：数据库不可用', tone: 'error', disabled: [false, false, true, false, true] });
    assert.match(result.recovered, /待销账 6 行/, '没读到的功能换回来时再读一次');
    assert.deepEqual(result.errors, []);
  });

  await test('平盘资金性质校验 有流水要用的表还没导入：主面板先说明，运行时列出表、FundType 与行数，可去导入；只缺账户表时说明到设置里导入；设为不校验的不说“用不到”', async () => {
    await setup({ needed: { inbound: 0, outbound: 37, account: 5 }, before: 'pf.skippedRows = { payout: 3, outbound: 2 }' });
    const result = await run(`
      out.hint = pf.status();
      await pf.press('RunBtn'); out.asked = { title: pf.title(), text: pf.text(), status: pf.status(), tone: pf.tone(), footer: [...pf.top().querySelectorAll('.dialog-actions button')].map((button) => button.textContent) };
      await pf.click('confirm');
      out.importDialog = { title: pf.title(), modals: pf.root.children.length, notes: pf.rows('.position-recon-input-table').filter((cells) => /^(网关|中台)/.test(cells[0])).map((cells) => cells[0]),
        tones: [...pf.top().querySelectorAll('.position-recon-state')].slice(5).map((item) => item.dataset.state) };
      pf.top().querySelector('[data-kind="outbound"]').click(); await pf.settle(); await pf.click('return');
      await pf.press('RunBtn'); out.account = { title: pf.title(), text: pf.text(), footer: [...pf.top().querySelectorAll('.dialog-actions button')].map((button) => button.textContent) };
      await pf.click('confirm'); out.closed = pf.root.children.length;
      pf.accounts = true; await pf.press('RunBtn'); out.ran = pf.status();`);
    assert.match(result.hint, /对账账期 2026-12。运行前还要导入：网关原始出账订单，37 行流水要用它核对（outbound 36、Ach Return 1）；清结算银行账户表（设置 → 账户管理），5 行流水要用它核对（Others 5）。手上没有的，可以在【配置\/数据管理】的「平盘资金性质校验」里把对应的资金性质设为不校验。$/);
    assert.deepEqual([result.asked.title, result.asked.footer, result.asked.tone], ['无法运行', ['导入文件', '取消'], 'warning']);
    assert.match(result.asked.text, /网关原始出账订单：37 行流水要用它核对（outbound 36、Ach Return 1）.*清结算银行账户表（设置 → 账户管理）：5 行流水要用它核对（Others 5）.*设为不校验/);
    assert.deepEqual(result.importDialog, { title: '导入文件', modals: 1,
      notes: ['网关原始调拨订单网关原始调拨订单.xlsx', '网关原始入账订单当前的银行对账单用不到', '网关原始出账订单37 行流水要用它核对（outbound 36、Ach Return 1），另有 2 行流水已设为不校验',
        '中台出金全量信息表3 行流水已设为不校验，不用它核对'], tones: ['idle', 'todo', 'idle', 'idle', 'todo'] });
    assert.deepEqual([result.account.title, result.account.footer], ['无法运行', ['确定']]);
    assert.match(result.account.text, /请先到「设置 → 账户管理」导入：.*5 行流水要用它核对/);
    assert.equal(result.closed, 0);
    assert.match(result.ran, /^运行完成。 我的渠道共 20 行流水：已改 5 行，待确认 0 行，/);
    assert.deepEqual(result.errors, []);
  });

  await test('平盘资金性质校验 缺买入方流水：列出渠道与金额；补导后接着运行，还缺再列；补导中可取消、别的按钮不可用；跳过带上参数；取消不动', async () => {
    await setup({ before: `pf.lacking = [pf.group('DB-US', 2), pf.group('HSBC-GB', 1)]` });
    const result = await run(`
      const read = () => ({ title: pf.title(), message: pf.text(pf.top().querySelector('.position-recon-message')), rows: pf.rows('.position-recon-summary-table') });
      const buttons = () => [...pf.top().querySelectorAll('.dialog-actions button')].map((button) => [button.textContent, button.disabled]);
      await pf.press('RunBtn'); out.first = { ...read(), buttons: buttons(), modals: pf.root.children.length, status: pf.status(), tone: pf.tone() };
      const gate = pf.hold.importFile = pf.defer();
      pf.click('import'); await pf.settle(); out.importing = buttons();
      pf.click('import'); await pf.settle(); out.cancelling = { cancels: pf.count('cancel'), buttons: buttons() };
      pf.results.importFile = [{ status: 'cancelled', message: '已取消' }]; delete pf.hold.importFile; gate.resolve(); await pf.settle();
      out.cancelled = { ...read(), buttons: buttons(), runs: pf.count('run') };
      await pf.click('import'); await pf.settle(); out.second = { ...read(), modals: pf.root.children.length, runs: pf.count('run') };
      await pf.click('import'); await pf.settle(); out.done = { modals: pf.root.children.length, status: pf.status(), kinds: pf.calls.filter(([name]) => name === 'importFile').map(([, payload]) => payload.kind) };
      pf.lacking = [pf.group('DB-US', 2)];
      await pf.press('RunBtn'); await pf.click('confirm'); await pf.click('cancel'); out.dismissed = { modals: pf.root.children.length, run: Boolean(pf.run), status: pf.status() };
      await pf.press('RunBtn'); await pf.click('confirm'); await pf.click('skip'); await pf.settle(); out.skipped = { payload: pf.last('run'), status: pf.status(), modals: pf.root.children.length };
      await pf.press('ExportBtn'); out.confirmText = pf.text(pf.top().querySelector('[data-role="missing"]'));`);
    const row = (channel, count) => [channel, '对账单里没有这个渠道', 'EUR', String(count), '1,234.56'];
    assert.deepEqual([result.first.title, result.first.rows, result.first.modals, result.first.tone], ['缺买入方流水', [row('DB-US', 2), row('HSBC-GB', 1)], 1, 'warning']);
    assert.match(result.first.message, /有 3 笔由我发起的调拨，在银行对账单里找不到买入方的入账流水/);
    assert.equal(result.first.status, '有 3 笔由我发起的调拨找不到买入方流水。');
    assert.deepEqual(result.first.buttons, [['导入', false], ['跳过', false], ['取消', false]]);
    assert.deepEqual(result.importing, [['取消导入', false], ['跳过', true], ['取消', true]]);
    assert.deepEqual(result.cancelling, { cancels: 1, buttons: [['取消导入', true], ['跳过', true], ['取消', true]] });
    assert.deepEqual([result.cancelled.title, result.cancelled.rows.length, result.cancelled.runs, result.cancelled.buttons[0]], ['缺买入方流水', 2, 1, ['导入', false]]);
    assert.deepEqual([result.second.title, result.second.rows, result.second.modals, result.second.runs], ['缺买入方流水', [row('HSBC-GB', 1)], 1, 2]);
    assert.deepEqual(result.done.kinds, ['buyer', 'buyer', 'buyer']);
    assert.equal(result.done.modals, 0);
    assert.match(result.done.status, /^运行完成。/);
    assert.deepEqual([result.dismissed.modals, result.dismissed.run], [0, true], '取消后原来的结果不动');
    assert.match(result.dismissed.status, /有 2 笔由我发起的调拨找不到买入方流水。/);
    assert.deepEqual(result.skipped.payload, { skipMissingBuyers: true, feature: 'fund-nature' });
    assert.equal(result.skipped.modals, 0);
    assert.match(result.skipped.status, /有 2 笔调拨缺买入方流水。/);
    assert.match(result.confirmText, /有 2 笔由我发起的调拨没有对上买入方流水，入账那一行没有回填/);
    assert.deepEqual(result.errors, []);
  });

  await test('平盘资金性质校验 缺买入方流水：有单号相同却对不上的、设为不校验的，分别说明怎么处理；没有要导入的时默认按钮是跳过', async () => {
    await setup({ before: `pf.lacking = [pf.group('DB-US', 2), pf.group('UBS-LU', 1, 'mismatch'), pf.group('SCB-GB', 1, 'skipped')]` });
    const result = await run(`
      const read = () => ({ message: pf.text(pf.top().querySelector('.position-recon-message')), notes: ['mismatch', 'skipped-type'].map((role) => pf.top().querySelector('[data-role="' + role + '"]')).map((node) => (node ? pf.text(node) : null)), focus: document.activeElement.textContent });
      await pf.press('RunBtn'); out.mixed = read();
      await pf.click('cancel'); pf.lacking = [pf.group('UBS-LU', 1, 'mismatch')];
      await pf.press('RunBtn'); out.only = read(); await pf.click('cancel'); pf.lacking = [pf.group('SCB-GB', 2, 'skipped')];
      await pf.press('RunBtn'); out.skippedOnly = read(); await pf.click('skip'); out.modals = pf.root.children.length;`);
    const mismatch = '在对账单里有单号相同的流水，只是金额、币种或方向不符。如果是后面还有几行没到，可以补导；不是的话再导入也对不上，请【跳过】，运行后在待确认表里核对处理。';
    const skipped = '在对账单里有单号相同的流水，但 FundType 按设置不校验，没有拿来核对。要核对请【取消】，到【配置/数据管理】改「平盘资金性质校验」的设置再运行；也可以【跳过】，之后在「调整资金性质」里按 BizId 填写。';
    assert.deepEqual(result.mixed, { message: '有 4 笔由我发起的调拨，在银行对账单里找不到买入方的入账流水，请导入这些渠道的银行对账单：', focus: '导入', notes: [`其中 1 笔${mismatch}`, `其中 1 笔${skipped}`] });
    assert.deepEqual(result.only, { message: '有 1 笔由我发起的调拨，买入方的入账流水没有对上：', focus: '跳过', notes: [`这几笔${mismatch}`, null] });
    assert.deepEqual(result.skippedOnly, { message: '有 2 笔由我发起的调拨，买入方的入账流水没有对上：', focus: '跳过', notes: [null, `这几笔${skipped}`] });
    assert.equal(result.modals, 0);
    assert.deepEqual(result.errors, []);
  });

  await test('平盘资金性质校验 运行结束时正开着别的弹窗：不顶掉它，状态框里说明；关掉后再点【开始运行】才弹出', async () => {
    await setup({ before: `pf.lacking = [pf.group('DB-US', 2)]` });
    const result = await run(`
      const gate = pf.hold.run = pf.defer();
      await pf.press('RunBtn');
      const other = window.__rendererModalHost.openRoot(() => { const overlay = document.createElement('div'); overlay.className = 'modal-overlay';
        overlay.innerHTML = '<section class="modal-card" role="dialog"><div class="dialog-title">设置</div><input value="没保存的内容" /></section>'; return { overlay, dialog: overlay.firstElementChild }; }, { owner: 'fixture-settings' });
      delete pf.hold.run; gate.resolve(); await pf.settle();
      out.kept = { title: pf.title(), modals: pf.root.children.length, value: pf.top().querySelector('input').value, status: pf.status(), tone: pf.tone() };
      other.handle.close(); await pf.settle();
      await pf.press('RunBtn'); out.later = pf.title();`);
    assert.deepEqual(result.kept, { title: '设置', modals: 1, value: '没保存的内容', status: '有 2 笔由我发起的调拨找不到买入方流水。请先关闭打开着的窗口，再点击【开始运行】处理。', tone: 'warning' });
    assert.equal(result.later, '缺买入方流水');
    assert.deepEqual(result.errors, []);
  });

  await test('平盘资金性质校验 结果确认：分我的渠道与其他渠道列各去向的行数、原因与要核对的渠道；回导调整后重画；还有待确认的再问一次才强行确认', async () => {
    await setup({ stage: 'pending-confirm', before: `pf.left = 4; pf.run = pf.newRun();
      Object.assign(pf.run.stats, { channels: { withoutMapping: ['FX-Z'], withoutRows: ['SCB-SG'], conflicts: [{ label: 'UBS-LU', fxChannels: ['FX-A', 'FX-C'] }], unmapped: 8 }, ruleConflicts: { count: 2, samples: ['BIZ-1', 'BIZ-2'] },
        skipped: [{ name: 'outbound', rows: 2 }, ...['Ach Return', 'Inbound', 'Wire Return', 'Test', 'Others'].map((name) => ({ name, rows: 1 }))] })` });
    const kinds = 'outbound 2、Ach Return 1、Inbound 1、Wire Return 1、Test 1、Others 1';
    const result = await run(`
      out.status = pf.status();
      await pf.press('ExportBtn');
      const table = () => ({ head: [...pf.top().querySelectorAll('.position-recon-summary-table th')].map((cell) => cell.textContent), rows: pf.rows('.position-recon-summary-table') });
      out.dialog = { ...table(), message: pf.text(pf.top().querySelector('.position-recon-message')), reasons: [...pf.top().querySelectorAll('[data-role="reasons"] li')].map((item) => item.textContent),
        notices: pf.text(pf.top().querySelector('[data-role="notices"]')), skipped: pf.text(pf.top().querySelector('[data-role="skipped"]')), text: pf.text(), footer: [...pf.top().querySelectorAll('.dialog-actions button')].map((button) => [button.textContent, button.className.split(' ')[0]]) };
      await pf.click('confirm'); out.asked = { title: pf.title(), text: pf.text(), focus: document.activeElement.textContent, payload: pf.last('confirm') };
      await pf.click('cancel'); out.kept = { title: pf.title(), confirms: pf.count('confirm'), run: Boolean(pf.run) };
      await pf.click('confirm'); await pf.click('confirm');
      out.forced = { modals: pf.root.children.length, payload: pf.last('confirm'), status: pf.status(), disabled: pf.disabled() };
      pf.discard(); pf.left = 4; pf.run = pf.newRun(); await pf.ui.invalidate();
      await pf.press('ExportBtn'); await pf.click('import-adjustments'); out.adjusted = { ...table(), text: pf.text(), reasons: Boolean(pf.top().querySelector('[data-role="reasons"]')) };
      await pf.click('confirm'); out.confirmed = { modals: pf.root.children.length, payload: pf.last('confirm') };`);
    assert.match(result.status, /^我的渠道共 20 行流水：已改 5 行，待确认 3 行，由发起方回填 2 行，未命中 4 行，已核对 6 行。另有其他渠道或补导进来的、由我作为发起方回填的流水：已改 1 行，待确认 1 行。按设置没有校验 7 行：.+。可点击【导出文件】导出待确认表核对，确认无误后点击【结果确认】。$/);
    assert.ok(result.status.includes(`按设置没有校验 7 行：${kinds}。`), '有几种列几种，不写“等 N 个”');
    assert.equal(result.dialog.skipped, `按设置没有校验 7 行：${kinds}。要校验的话，请到【配置/数据管理】改「平盘资金性质校验」的设置，再重新运行。`);
    assert.deepEqual(result.dialog.head, ['流水', '合计', '已改', '待确认', '由发起方回填', '未命中', '已核对']);
    assert.deepEqual(result.dialog.rows, [['我的渠道', '20', '5', '3', '2', '4', '6'], ['其他渠道、补导（由我回填）', '2', '1', '1', '0', '0', '0']]);
    assert.equal(result.dialog.message, '账期 2026-12，2 个换汇渠道。确认后，已改的 6 行写进导出的结果，待确认的 4 行保持原样、不写进去。');
    assert.deepEqual(result.dialog.reasons, ['调拨单号对得上，但金额、币种或方向不符：3 行', '轧差合并，未自动处理：1 行']);
    assert.equal(result.dialog.notices, '换汇渠道 FX-Z 没有启用的清结算渠道映射，取不到对应的流水。SCB-SG 在银行对账单里没有流水。UBS-LU（FX-A / FX-C） 映射到不止一个换汇渠道，要填本渠道的流水都在待确认里（调拨入账填的是付款渠道的，不受影响）。'
      + '有 2 行已核对的流水，自定义规则的结论与订单相反（以订单为准），如 BizId BIZ-1、BIZ-2。对账单里另有 8 行流水的渠道没有映射到换汇渠道，不在处理范围内。');
    assert.match(result.dialog.text, /尚未导入调整。.*粘贴到「调整资金性质」sheet，再点左下角【导入文件】。「处理方式」留空表示按这一行的 FundType、fxChannel 两列改，填「保持原值」表示不改（换汇值须已有换汇渠道），填「由发起方回填」表示留给发起方。/);
    assert.deepEqual(result.dialog.footer, [['导入文件', 'danger-btn'], ['确认', 'primary-btn'], ['取消', 'secondary-btn']]);
    assert.deepEqual([result.asked.title, result.asked.focus], ['还有待确认的流水', '取消']);
    assert.match(result.asked.text, /还有 4 行待确认没有处理：.*3 行.*1 行.*保持对账单上的原值，不写进导出的结果，列在「数据管理 → 未处理清单」里/);
    assert.equal(result.asked.payload.force, undefined);
    assert.deepEqual(result.kept, { title: '结果确认', confirms: 1, run: true });
    assert.deepEqual([result.forced.modals, result.forced.payload.force, result.forced.payload.feature], [0, true, 'fund-nature']);
    assert.match(result.forced.status, /批次 2026-12v1 已确认，改动 6 行；4 行待确认没有处理，列在「数据管理 → 未处理清单」里。可点击【导出文件】导出改动的行，导回清结算系统。$/);
    assert.deepEqual(result.forced.disabled, [false, false, false, false, true]);
    assert.deepEqual(result.adjusted.head.slice(-2), ['不判定', '保持原值']);
    assert.match(result.adjusted.text, /已读入调整「待确认表\.xlsx」共 4 行：改值 2 行，保持原值 1 行，由发起方回填 1 行。/);
    assert.equal(result.adjusted.reasons, false);
    assert.deepEqual([result.confirmed.modals, result.confirmed.payload.force], [0, undefined], '没有待确认的不再问');
    assert.deepEqual(result.errors, []);
  });

  await test('平盘资金性质校验 确认成功、但有原始文件没能存进批次：状态框里一并说明，按警告显示', async () => {
    await setup({ stage: 'pending-confirm' });
    const warning = '「账单修复表」的原始文件「账单修复表.xlsx」已丢失或被改动过，没有存进这个批次，以后不能从这个批次导出';
    const result = await run(`
      const batch = pf.newBatch(pf.run); pf.results.confirm = [{ status: 'success', batch, warning: '${warning}', message: '已确认，批次 ' + batch.batchNo + '：改动 6 行' }];
      await pf.press('ExportBtn'); await pf.click('confirm'); out.done = { modals: pf.root.children.length, status: pf.status(), tone: pf.tone() };`);
    assert.equal(result.done.modals, 0);
    assert.ok(result.done.status.startsWith(`已确认，批次 2026-12v1：改动 6 行。${warning}。`), result.done.status);
    assert.equal(result.done.tone, 'warning');
    assert.deepEqual(result.errors, []);
  });

  await test('平盘资金性质校验 会作废未确认的结果时先问：共用的表与设置另说销账那边的；换掉或删除银行对账单另说补导的一并清空；第一次导入按需的表也问', async () => {
    await setup({ stage: 'pending-confirm', imported: [...D.REQUIRED_KINDS, 'buyer'], before: `pf.peerRuns = [{ label: '平盘订单销账处理', inputs: ['assignment', 'repair'] }, { label: '平盘对账数据匹配', inputs: ['assignment'] }]` });
    const result = await run(`
      const ask = async (kind) => { pf.top().querySelector('[data-kind="' + kind + '"]').click(); await pf.settle(); const seen = [pf.title(), pf.text(pf.top().querySelector('.position-recon-warning'))]; await pf.click('cancel'); return seen; };
      await pf.press('TableManagerBtn');
      out.buyerRow = pf.rows('.position-recon-input-table').find((cells) => cells[0].startsWith('买入方'));
      out.bank = await ask('bank'); out.shared = await ask('repair'); out.inbound = await ask('inbound'); out.buyer = await ask('buyer'); out.imports = pf.count('importFile');
      await pf.click('return');
      await pf.press('ConfigBtn'); pf.set(pf.top().querySelector('[data-field="value"]'), 'Blake'); await pf.click('save'); out.assignment = pf.text(pf.top().querySelector('.position-recon-warning')); await pf.click('cancel');
      pf.top().querySelector('[data-section="period"]').click(); await pf.settle(); await pf.click('confirm');
      pf.set(pf.top().querySelector('[data-field="period-month"]'), '11'); await pf.click('save'); out.period = pf.text(pf.top().querySelector('.position-recon-warning')); await pf.click('cancel');
      pf.top().querySelector('[data-section="fund-nature"]').click(); await pf.settle(); await pf.click('confirm');
      pf.top().querySelector('[data-action="add-group"]').click(); await pf.click('save'); out.config = [pf.text(pf.top().querySelector('.position-recon-message')), pf.text(pf.top().querySelector('.position-recon-warning'))]; await pf.click('cancel');
      pf.top().querySelector('[data-section="imports"]').click(); await pf.settle(); await pf.click('confirm');
      const remove = async (kind) => { pf.top().querySelector('[data-delete-kind="' + kind + '"]').click(); await pf.settle(); const seen = pf.text(pf.top().querySelector('.position-recon-warning')); await pf.click('cancel'); return seen; };
      out.deletable = [...pf.top().querySelectorAll('[data-delete-kind]')].map((button) => button.dataset.deleteKind);
      out.deleteBank = await remove('bank'); out.deleteShared = await remove('assignment'); out.deletes = pf.count('deleteData');
      // 只有销账那边有未确认的结果：改共用的才问，自己的表直接导入。
      pf.run = null; await pf.click('return'); await pf.press('TableManagerBtn');
      out.peerOnly = await ask('assignment');
      pf.top().querySelector('[data-kind="mapping"]').click(); await pf.settle(); out.direct = pf.last('importFile');`);
    const own = '当前尚未确认的运行结果（含已读入的调整）会作废，需要重新运行。';
    const both = `${own}「平盘订单销账处理」尚未确认的运行结果也会作废，需要重新运行。`;
    // 分工、账期三个功能都用；账单修复表数据匹配用不到。
    const all = `${own}「平盘订单销账处理」「平盘对账数据匹配」尚未确认的运行结果也会作废，需要重新运行。`;
    const cleared = '补导过的「买入方银行对账单」会一并清空。';
    assert.deepEqual([result.buyerRow[0], result.buyerRow.at(-1)], ['买入方银行对账单买入方银行对账单.xlsx继续补导会与已有的合并，只增加流水；要换成更正过的，请先在【配置/数据管理】的「导入文件」里删除它', '继续补导']);
    assert.deepEqual(result.bank, ['重新导入', `${cleared}${own}`]);
    assert.deepEqual(result.shared, ['重新导入', both]);
    assert.deepEqual(result.inbound, ['导入', own]);
    assert.deepEqual(result.buyer, ['继续补导', own]);
    assert.equal(result.imports, 0);
    assert.deepEqual([result.assignment, result.period], [all, all]);
    assert.deepEqual(result.config, ['确认保存平盘资金性质校验配置？', own]);
    assert.deepEqual(result.deletable, [...D.REQUIRED_KINDS, 'buyer']);
    const removed = '删除后不能恢复，没有批次用到的原始文件会一起删除。';
    assert.deepEqual([result.deleteBank, result.deleteShared, result.deletes], [`${removed}${cleared}${own}`, `${removed}${all}`, 0]);
    assert.deepEqual(result.peerOnly, ['重新导入', '「平盘订单销账处理」「平盘对账数据匹配」尚未确认的运行结果会作废，需要重新运行。']);
    assert.deepEqual(result.direct, { kind: 'mapping', feature: 'fund-nature' });
    assert.deepEqual(result.errors, []);
  });

  await test('平盘资金性质校验 配置：不勾时下拉不可用但保留所选；勾上没选时自动展开，不选不能保存；自定义规则增删、到上限不能再加；保存的内容主进程都能接受', async () => {
    await setup({ layout: { width: 1320, height: 900 } });
    const result = await run(`
      await pf.press('ConfigBtn'); out.nav = [...pf.top().querySelectorAll('[data-section]')].map((button) => button.textContent);
      await pf.section('fund-nature');
      const card = pf.top(), box = card.querySelector('[data-field="skip-enabled"]'), save = card.querySelector('[data-action="save"]');
      out.initial = { checked: box.checked, trigger: [pf.trigger().textContent, pf.trigger().disabled], rules: pf.text(card.querySelector('[data-role="rules"]')), save: save.disabled };
      box.click(); out.opened = { panel: Boolean(pf.panel()), disabled: pf.trigger().disabled, options: pf.boxes().map((item) => item.value), save: save.disabled };
      pf.trigger().click(); await pf.settle();
      save.click(); await pf.settle(); out.unfilled = { title: pf.title(), saves: pf.count('saveConfig') }; await pf.click('confirm');
      pf.trigger().click();
      for (const value of ['Inbound', 'Inbound&FX']) pf.boxes().find((item) => item.value === value).click();
      out.picked = pf.trigger().textContent;
      const [all, none] = pf.panel().querySelectorAll('button');
      all.click(); out.all = [pf.boxes().every((item) => item.checked), pf.trigger().textContent.startsWith('已选 ' + out.opened.options.length + ' 项：')];
      none.click(); out.none = [pf.boxes().some((item) => item.checked), pf.trigger().textContent];
      for (const value of ['Outbound&FX', 'Inbound']) pf.boxes().find((item) => item.value === value)?.click();
      out.order = pf.trigger().title;
      pf.trigger().click();
      const add = card.querySelector('[data-action="add-group"]'), groups = () => [...card.querySelectorAll('[data-group]')];
      add.click(); add.click(); add.click(); out.groups = { count: groups().length, full: add.disabled };
      groups()[1].querySelector('[data-action="remove-group"]').click(); groups()[1].querySelector('[data-action="remove-group"]').click();
      out.oneCondition = groups()[0].querySelector('[data-action="remove-condition"]').disabled;
      const line = (index) => groups()[0].querySelectorAll('[data-condition]')[index], fill = (index, field, operator, value) => {
        pf.set(line(index).querySelector('[data-rule="field"]'), field); pf.set(line(index).querySelector('[data-rule="operator"]'), operator); pf.set(line(index).querySelector('[data-rule="value"]'), value); };
      fill(0, 'Payment Detail', '包含', '"FX" <a&b>');
      groups()[0].querySelector('[data-action="add-condition"]').click(); fill(1, 'Currency', '等于', 'USD');
      groups()[0].querySelector('[data-action="add-condition"]').click(); line(2).querySelector('[data-action="remove-condition"]').click();
      out.keptValues = [...groups()[0].querySelectorAll('[data-rule="value"]')].map((input) => input.value);
      pf.set(groups()[0].querySelector('[data-rule="conclusion"]'), 'fx');
      save.click(); await pf.settle(); out.saved = { payload: pf.last('saveConfig'), status: pf.status(), save: card.querySelector('[data-action="save"]').disabled };
      card.querySelector('[data-field="skip-enabled"]').click();
      out.unchecked = [pf.trigger().disabled, pf.trigger().title, Boolean(pf.panel())];
      card.querySelector('[data-action="save"]').click(); await pf.settle(); out.off = pf.last('saveConfig').config.skipCheck;
      card.querySelector('[data-field="skip-enabled"]').click(); out.rechecked = [pf.trigger().title, Boolean(pf.panel())];`);
    assert.deepEqual(result.nav, ['渠道分工', '对账账期', '平盘资金性质校验', '导入文件']);
    assert.deepEqual(result.initial, { checked: false, trigger: ['请选择 FundType', true], rules: '还没有自定义命中规则', save: true });
    assert.deepEqual([result.opened.panel, result.opened.disabled, result.opened.save], [true, false, false]);
    assert.ok(result.opened.options.length >= 20 && !result.opened.options.some((item) => /^fundtransfer-(in|out)/i.test(item)), '调拨类始终校验，不在选项里');
    assert.deepEqual(result.unfilled, { title: '配置未填完', saves: 0 });
    assert.equal(result.picked, '已选 2 项：Inbound、Inbound&FX');
    assert.deepEqual([result.all, result.none], [[true, true], [false, '请选择 FundType']]);
    assert.deepEqual(result.groups, { count: MAX_GROUPS, full: true });
    assert.equal(result.oneCondition, true, '每组至少留一条条件');
    assert.deepEqual(result.keptValues, ['"FX" <a&b>', 'USD']);
    const { config, feature } = result.saved.payload;
    assert.equal(feature, 'fund-nature');
    assert.deepEqual(config, { skipCheck: { enabled: true, types: result.order.split('、') }, customRules: [{ conditions: [{ field: 'Payment Detail', operator: '包含', value: '"FX" <a&b>' },
      { field: 'Currency', operator: '等于', value: 'USD' }], conclusion: 'fx' }] });
    assert.deepEqual(normalizeConfig(config), config);
    assert.match(result.saved.status, /^配置已保存。/);
    assert.equal(result.saved.save, true);
    assert.deepEqual(result.unchecked, [true, result.order, false]);
    assert.deepEqual(result.off, { enabled: false, types: result.order.split('、') }, '取消勾选后保留所选');
    assert.deepEqual(normalizeConfig({ skipCheck: result.off }).skipCheck, result.off);
    assert.deepEqual(result.rechecked, [result.order, false], '有所选时勾上不自动展开');
    assert.deepEqual(result.errors, []);
  });

  await test('多选下拉：Esc、点别处、点遮罩、Tab、滚动都只收起选项，不关弹窗、不丢改动；再按一次 Esc 才问要不要放弃改动', async () => {
    await setup({ layout: { width: 1320, height: 900 } });
    await js("pf.open('config', 'fund-nature').then(() => pf.top().querySelector('[data-field=\"skip-enabled\"]').click()).then(() => void 0)");
    const state = () => js('({ panel: Boolean(pf.panel()), title: pf.title(), modals: pf.root.children.length, focus: document.activeElement === pf.trigger(), expanded: pf.trigger().getAttribute("aria-expanded") })');
    const closed = { panel: false, title: '配置/数据管理', modals: 1, focus: true, expanded: 'false' };
    assert.deepEqual(await state(), { ...closed, panel: true, focus: false, expanded: 'true' });
    assert.equal(await js('document.activeElement === pf.boxes()[0]'), true);
    await layout.key('Down'); await layout.key('Space');
    assert.equal(await js('pf.boxes()[1].checked && document.activeElement === pf.boxes()[1]'), true);
    await layout.key('Escape');
    assert.deepEqual(await state(), closed);
    await layout.key('Down');
    assert.equal((await state()).panel, true, '收起时按 ↓ 也能打开');
    await layout.key('Tab');
    assert.deepEqual(await js('({ panel: Boolean(pf.panel()), next: document.activeElement.dataset.action, title: pf.title() })'), { panel: false, next: 'add-group', title: '配置/数据管理' });
    await layout.click('.multi-select');
    assert.equal((await state()).panel, true);
    await layout.click('.modal-overlay .dialog-header .dialog-title');
    assert.deepEqual([(await state()).panel, (await state()).modals], [false, 1]);
    // 点的是遮罩：只收起；收起之后再点遮罩，照常按未保存的改动问。
    await layout.click('.multi-select');
    const backdrop = async () => js(`(() => { const overlay = pf.root.firstElementChild; for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) overlay.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true })); return pf.settle(); })()`);
    await backdrop();
    assert.deepEqual([(await state()).panel, (await state()).title], [false, '配置/数据管理']);
    await backdrop();
    assert.equal((await state()).title, '放弃改动');
    await js("pf.click('cancel').then(() => void 0)");
    await layout.click('.multi-select');
    await layout.key('Escape');
    await layout.key('Escape');
    assert.equal((await state()).title, '放弃改动');
    await js("pf.click('confirm').then(() => void 0)");
    assert.deepEqual(await js('({ modals: pf.root.children.length, panels: document.querySelectorAll(".multi-select-panel").length, errors: window.__testErrors })'), { modals: 0, panels: 0, errors: [] });
  });

  await test('平盘资金性质校验 数据管理：校验结果、未处理清单、调拨平盘对账单按账期与批次翻看，没有换汇渠道筛选；导出、删除带上所选的批次', async () => {
    await setup({ stage: 'confirmed' });
    const result = await run(`
      await pf.open('data', '');
      out.nav = [...pf.top().querySelectorAll('[data-section]')].map((button) => button.textContent);
      out.filters = [...pf.top().querySelectorAll('.position-recon-toolbar-field')].map((label) => label.firstElementChild.textContent);
      out.rows = pf.last('listRows');
      await pf.click('export'); out.exported = pf.last('exportFile');
      await pf.section('unresolved'); out.empty = pf.text(pf.top().querySelector('.position-recon-manager-content')).includes('没有未处理的行'); out.emptyExport = pf.button('export').disabled;
      pf.rowNote = '另有 2 笔调拨缺买入方流水，列在「未处理清单」导出文件的「缺买入方流水」页'; await pf.section('transfers'); await pf.section('unresolved');
      const note = pf.top().querySelector('[data-role="note"]'); out.note = [note.textContent, note.hidden, pf.button('export').disabled]; await pf.click('export'); out.noteExport = pf.last('exportFile').section;
      await pf.section('transfers'); out.transfers = pf.last('listRows').section;
      await pf.click('delete'); out.asked = pf.text(); await pf.click('confirm'); out.deleted = pf.last('deleteData');
      out.none = pf.text(pf.top().querySelector('.position-recon-empty'));`);
    assert.deepEqual(result.nav, ['校验结果', '未处理清单', '调拨平盘对账单', '原始文件']);
    assert.deepEqual(result.filters, ['账期', '批次']);
    assert.deepEqual(result.rows, { source: 'batch', batchId: 1, section: 'result', offset: 0, limit: 200, feature: 'fund-nature' });
    assert.deepEqual(result.exported, { source: 'batch', batchId: 1, section: 'result', feature: 'fund-nature' });
    assert.deepEqual([result.empty, result.emptyExport, result.transfers], [true, true, 'transfers']);
    assert.deepEqual([result.note, result.noteExport], [['另有 2 笔调拨缺买入方流水，列在「未处理清单」导出文件的「缺买入方流水」页。', false, false], 'unresolved'], '没有未处理的行、但有缺买入方流水的，说明在哪里并能导出');
    assert.match(result.asked, /2 个换汇渠道，改动 6 行.*校验结果、未处理清单、调拨平盘对账单，以及只有这个批次用到的原始文件会一起删除，不能恢复。批次号不会重复使用。这个批次记下的流水归属也一并删除：以后运行不再核对流水是不是已经归了它里面的调拨单；现有的待确认结果核对时用到了它的，要重新运行。/);
    assert.deepEqual([result.deleted.target, result.deleted.batchId, result.deleted.feature], ['batch', 1, 'fund-nature']);
    assert.equal(result.none, '还没有校验结果。运行并确认后，数据按账期、批次保存在这里。');
    assert.deepEqual(result.errors, []);
  });

  await test('平盘资金性质校验 运行之后换了账户表：不能再确认，主面板说明要重新运行', async () => {
    await setup({ before: 'pf.staleRun = true' });
    const result = await run(`out.hint = pf.status(); out.disabled = pf.disabled(); await pf.press('RunBtn'); out.ran = pf.status();`);
    assert.match(result.hint, /对账账期 2026-12。运行之后输入或设置变过（例如换了账户管理里的账户表，或删除了核对过归属的批次），或软件升级改了核对口径，之前的结果不能再用，请重新点击【开始运行】。$/);
    assert.deepEqual(result.disabled, [false, false, true, false, true]);
    assert.match(result.ran, /^运行完成。/);
    assert.deepEqual(result.errors, []);
    // 主面板还停在“可确认”、主进程那边已经不能用了：点【结果确认】说明原因，状态框也换过来。
    await setup({ stage: 'pending-confirm' });
    const late = await run(`pf.discard(); pf.staleRun = true; await pf.press('ExportBtn'); out.text = pf.text(pf.top().querySelector('.position-recon-message')); await pf.click('confirm');
      out.after = { modals: pf.root.children.length, status: pf.status(), disabled: pf.disabled() };`);
    assert.equal(late.text, '运行之后输入或设置变过（例如换了账户管理里的账户表，或删除了核对过归属的批次），或软件升级改了核对口径，之前的结果不能再用，请重新点击【开始运行】。');
    assert.equal(late.after.modals, 0);
    assert.match(late.after.status, /对账账期 2026-12。运行之后输入或设置变过/);
    assert.deepEqual(late.after.disabled, [false, false, true, false, true]);
    assert.deepEqual(late.errors, []);
  });

  // —— 排版：三种宽度、深浅色、Windows 字体 ——

  // 弹窗整个在窗口里；正文不横向滚动；表格只在自己的框里滚动。
  const fits = () => js(`(() => {
    const card = pf.top().querySelector('.modal-card'), box = card.getBoundingClientRect(), body = card.querySelector('.position-recon-dialog-body, .position-recon-manager-content');
    return { inside: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight, body: body.scrollWidth - body.clientWidth,
      tables: [...card.querySelectorAll('.position-recon-table-wrap')].map((wrap) => wrap.scrollWidth - wrap.clientWidth), errors: window.__testErrors };
  })()`);
  for (const [theme, width] of [['light', 1320], ['dark', 1240], ['light', 900]]) await test(`平盘资金性质校验 排版：导入、缺买入方、结果确认、配置在窗口里放得下，表格不用横向滚动（${theme}，宽 ${width}）`, async () => {
    const long = 'STANDARD CHARTERED BANK-SG';
    await setup({ stage: 'pending-confirm', needed: { outbound: 123456, account: 9 }, layout: { width, height: 800, theme, productionMinimum: width >= 1080 },
      before: `pf.left = 4; pf.skippedRows = { inbound: 123456 }; pf.lacking = [{ ...pf.group('${long}', 12), amount: '123,456,789.12' }, pf.group('DB-US', 1, 'mismatch'), pf.group('SCB-GB', 1, 'skipped')]; pf.run = pf.newRun();
        Object.assign(pf.run.stats, { channels: { withoutMapping: ['FX-Z'], withoutRows: ['${long}'], conflicts: [], unmapped: 8 }, skipped: [{ name: 'Inbound', rows: 123456 }, { name: 'Ach Return', rows: 1 }] })` });
    const check = async (name) => {
      for (const font of ['', '-windows']) {
        if (font) await layout.useWindowsFont();
        await layout.settle();
        const { tables, ...rest } = await fits();
        assert.deepEqual(rest, { inside: true, body: 0, errors: [] }, `${name}${font}`);
        assert.deepEqual(tables.filter((over) => over > 0), [], `${name}${font} 表格要横向滚动`);
        await layout.evidence(`position-fund-${name}-${theme}-${width}${font}`);
      }
      await js('delete document.body.dataset.platform; void 0');
    };
    await js("pf.press('TableManagerBtn').then(() => void 0)");
    await check('import');
    await js("pf.click('return').then(() => pf.press('ExportBtn')).then(() => void 0)");
    await check('confirm');
    await js("pf.click('cancel').then(() => { pf.needed = {}; return pf.press('RunBtn'); }).then(() => pf.click('confirm')).then(() => void 0)");
    assert.equal(await js('pf.title()'), '缺买入方流水');
    await check('missing');
    await js("pf.click('cancel').then(() => pf.open('config', 'fund-nature')).then(() => { const card = pf.top(); card.querySelector('[data-action=\"add-group\"]').click(); card.querySelector('[data-action=\"add-condition\"]').click(); card.querySelector('[data-field=\"skip-enabled\"]').click(); })");
    await check('config');
    // 选项列整个在窗口里，不被配置区裁掉；最长的选项放得下。
    const panel = await js(`(() => { pf.panel() || pf.trigger().click(); const box = pf.panel().getBoundingClientRect(), trigger = pf.trigger().getBoundingClientRect(), option = pf.boxes().at(-1); option.scrollIntoView({ block: 'nearest' });
      const rect = option.closest('label').getBoundingClientRect(), hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return { inside: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight, wide: box.width >= trigger.width - 1, overflow: pf.panel().scrollWidth - pf.panel().clientWidth,
        touching: box.top >= trigger.bottom || box.bottom <= trigger.top, reachable: pf.panel().contains(hit), scheme: getComputedStyle(pf.panel()).colorScheme }; })()`);
    assert.deepEqual(panel, { inside: true, wide: true, overflow: 0, touching: true, reachable: true, scheme: theme === 'dark' ? 'dark' : 'normal' });
    await layout.evidence(`position-fund-types-${theme}-${width}`);
  });

  await test('平盘资金性质校验 说明在 Tips 里：导入弹窗、缺买入方流水的标题，配置两处标签', async () => {
    await setup({ layout: { width: 1320, height: 900 } });
    const importTips = '按需的表，在银行对账单里有对应的资金性质、又没有设为不校验时才用到。标「共用」的表，别的功能用的也是这一份，换掉后它们未确认的结果会一起作废。仅支持 .xlsx，表头须与模板一致。';
    await js("pf.press('TableManagerBtn').then(() => void 0)");
    await tipsCheck.checkTitleTips('pf.top()', '导入文件', importTips);
    await js("pf.click('return').then(() => { pf.lacking = [pf.group('DB-US', 2)]; return pf.press('RunBtn'); }).then(() => void 0)");
    await tipsCheck.checkTitleTips('pf.top()', '缺买入方流水', '只检查付款流水确实在本次银行对账单里的调拨单。补导的对账单只用来找买入方流水，可以分几次导，与之前补导的合并。');
    await js("pf.click('cancel').then(() => pf.open('config', 'fund-nature')).then(() => void 0)");
    await tipsCheck.checkLabelTips("pf.top().querySelector('.position-recon-manager-content')", [
      ['不开启换汇资金性质校验', '勾选后，选中的 FundType 不做资金性质校验：普通值不改也不填，换汇值（带 &FX 的，以及 FX-buy、FX-sell）只回填换汇渠道。调拨类（FundTransfer-in、FundTransfer-out）始终校验，不在选项里。\n这个设置一直有效，直到改掉它；每次运行后会列出因此没有校验的行数。'],
      ['自定义命中规则', '按对账单这一行自己的字段判定，日期按 2026-12-01 的写法比。同一组的条件全部满足才命中，满足任意一组即可；命中的几组结论相反时列入待确认。\n只用于调拨单、订单、账户都没对上的流水；与它们的结论相反时以它们为准，并在结果里提示。对上了却判不出是否换汇的，列入待确认，规则的结论作为建议值。']
    ], { evidence: 'position-fund-config-tips' });
  });

  await test('平盘资金性质校验 Windows 字体：按钮、下拉框、多选下拉与勾选框旁的文字上下居中，偏差不超过 1 像素；最长选项不压到箭头', async () => {
    await setup({ layout: { width: 1320, height: 900 } });
    await layout.useWindowsFont();
    await js("pf.open('config', 'fund-nature').then(() => { const card = pf.top(); card.querySelector('[data-action=\"add-group\"]').click(); card.querySelector('[data-field=\"skip-enabled\"]').click(); })");
    assert.deepEqual(await layout.unfitOptions('.position-recon-manager-content select'), []);
    const centered = async (targets) => {
      await js('document.fonts.ready.then(() => void 0)');
      const measured = await layout.inkOffsets(targets);
      assert.deepEqual(measured.filter((item) => Math.abs(item.offset) > 1).map((item) => [item.name, item.offset]), []);
      return measured.length;
    };
    assert.ok(await centered([{ selector: '.multi-select-option span', against: 'input' }, '.multi-select-actions button']) > 20);
    await js('pf.trigger().click(); void 0');
    assert.ok(await centered(['.multi-select', '.position-recon-manager-content button:not(.multi-select)', '.position-recon-manager-content select', '[data-rule="value"]', { selector: '.position-recon-check span', against: 'input' }]) > 6);
    await js("pf.click('return').then(() => pf.click('confirm')).then(() => pf.press('TableManagerBtn')).then(() => void 0)");
    assert.ok(await centered(['.position-recon-tag', '.position-recon-state', '.position-recon-row-actions button', '.dialog-actions button']) > 10);
  });
};
