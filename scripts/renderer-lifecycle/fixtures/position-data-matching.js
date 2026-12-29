'use strict';

const D = require('../../../src/backend/position-recon/data-matching/definitions');
const { MAX_FEATURE_VALUES, MAX_CONDITIONS, DEFAULT_LIMIT_DAYS, defaultConfig, normalizeConfig } = require('../../../src/backend/position-recon/data-matching/config');
const { FEATURE_FILTER_SEPARATOR_LABELS } = require('../../../src/backend/file-service/feature-filter');
const { PARTIAL_SEPARATOR, PARTIAL_START_MAX, MAX_TOLERANCE_DAYS } = require('../../../src/backend/position-recon/match-rules');

// 平盘对账数据匹配：真实控制器、配置表单与弹窗宿主；API 为受控替身（状态在内存中按主进程的阶段推进），不读写用户文件。
module.exports = async ({ js, load, reset, assert, test, layout }) => {
  const tipsCheck = require('../tips-check')({ js, assert, layout });
  const LABEL = '平盘对账数据匹配';
  const MAX_GROUPS = 3; // 上限由主进程给，这里给小一点，好核对到上限后不能再加
  const pairsOf = (labels) => Object.entries(labels).map(([value, label]) => ({ value, label }));
  const OPTIONS = { fields: [...D.BANK_HEADERS], orderFields: [...D.STATEMENT_HEADERS], operators: [...D.RULE_OPERATORS], sides: pairsOf(D.SIDE_LABELS), flowDates: pairsOf(D.FLOW_DATES), orderDates: pairsOf(D.ORDER_DATES),
    relations: pairsOf(D.RELATIONS), directions: pairsOf(D.DIRECTIONS), separators: FEATURE_FILTER_SEPARATOR_LABELS, partialSeparator: PARTIAL_SEPARATOR, partialStartMax: PARTIAL_START_MAX, maxDays: MAX_TOLERANCE_DAYS,
    defaultLimitDays: DEFAULT_LIMIT_DAYS, maxFeatureValues: MAX_FEATURE_VALUES, maxGroups: MAX_GROUPS, maxConditions: MAX_CONDITIONS };
  const NO_ASSIGNMENT = '还没有平盘渠道分工表，请到【配置/数据管理】的「渠道分工」里导入';
  const FILES = [['gaps', '平盘对账不平表'], ['flows', '平盘对账银行流水'], ['matching', '平盘对账单匹配表'], ['repair', '平盘订单修复表']];
  const SECTIONS = { pairs: '匹配明细', 'order-gaps': '平盘单不平', 'flow-gaps': '银行流水不平', flows: '平盘对账银行流水', matching: '平盘对账单匹配表', repair: '平盘订单修复表' };

  // stage：起始阶段。imported：有没有导入分工表。before：进入模块之前执行的页面内代码。
  async function setup({ stage = 'ready', imported = true, layout: page = null, before = '' } = {}) {
    await reset(`<div id="modalRoot"></div>
      <section id="fixturePositionPanel">
        <select id="positionReconciliationFunctionSelect"><option value="position-data-matching" selected>${LABEL}</option></select>
        <button id="positionReconciliationRunBtn">开始运行</button><button id="positionReconciliationTableManagerBtn">导入文件</button>
        <button id="positionReconciliationLinkedTableManagerBtn">导出文件</button><button id="positionReconciliationConfigBtn">配置/数据管理</button>
        <button id="positionReconciliationExportBtn">结果确认</button>
        <div id="positionReconciliationStatusBox"><span class="status-box-text">欢迎使用小助手</span></div>
      </section>`, page ? { layout: page } : {});
    const unset = (...stages) => stages.includes(stage);
    await js(`
      window.pm = { calls: [], hold: {}, results: {},
        defer() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; },
        tick: () => new Promise((resolve) => setTimeout(resolve, 0)),
        imported: ${JSON.stringify(imported)}, problem: '', peerRuns: [], staleRun: false, run: null, batches: [], config: ${JSON.stringify(defaultConfig())}, configError: null,
        selection: ${JSON.stringify(unset('need-assignment') ? null : { column: '现有分工', value: 'Alex' })},
        period: ${JSON.stringify(unset('need-assignment', 'need-period') ? null : '2026-12')},
        basis: { order: { label: '平盘订单销账处理', batchNo: '2026-12v3', confirmedAt: '2026-12-25T01:00:00.000Z', note: '' },
          flow: { label: '平盘资金性质校验', batchNo: '2026-12v1', confirmedAt: '2026-12-25T02:00:00.000Z', note: '', pending: 0, missed: 0 } } };
      pm.stats = (extra = {}) => ({ unlisted: 0, notices: [], priorBatches: [], orders: { total: 9, kinds: { active: 9, repeat: 0 } }, flows: { total: 18, kinds: { active: 18, pending: 0 } },
        matched: { full: 6, half: 2, none: 1 }, flowRows: { hits: 14, gaps: 4 }, hit: { exact: 9, fuzzy: 5, manual: 0 }, source: { 'prior-manual': 0, origin: 0, prior: 0, rule: 0, date: 14, manual: 0 },
        days: { near: 11, middle: 2, far: 1, unknown: 0 }, oneSide: 0, many: 0, pairRows: 14, returned: 0, overwritten: { orders: 0, flows: 0 }, differences: 0, shared: 0, sharedNames: [], sameNo: 0,
        basis: { order: '2026-12v3', flow: '2026-12v1' }, orderCount: 9, reasons: { order: [], flow: [] }, ...extra });
      pm.newRun = (extra = {}) => ({ period: pm.period, channels: ['FX-A', 'FX-B'], stats: pm.stats(), adjustments: null, adjustFile: null, createdAt: '2026-12-25T18:05:00.000Z', revision: 'rev-' + pm.calls.length, ...extra });
      pm.newBatch = (run) => { const version = pm.batches.length + 1; return { id: version, batchNo: run.period + 'v' + version, period: run.period, version, channels: run.channels, stats: run.stats, confirmedAt: '2026-12-25T18:10:00.000Z' }; };
      pm.discard = () => { const had = Boolean(pm.run); pm.run = null; pm.confirmed = false; return had; };
      pm.view = () => ({ status: 'success', busy: null, configError: pm.configError, selection: pm.selection, channels: pm.selection ? ['FX-A', 'FX-B'] : [], period: pm.period,
        stage: !pm.selection ? 'need-assignment' : !pm.period ? 'need-period' : pm.run ? 'pending-confirm' : pm.confirmed ? 'confirmed' : 'ready',
        inputs: [{ kind: 'assignment', label: '平盘渠道分工表', shared: true, imported: pm.imported, fileName: pm.imported ? '平盘渠道分工表.xlsx' : null, rowCount: pm.imported ? 2 : null, importedAt: pm.imported ? '2026-12-25T00:00:00.000Z' : null, warning: '' }],
        basis: pm.selection && pm.period ? pm.basis : null, blocked: pm.imported ? pm.problem : ${JSON.stringify(NO_ASSIGNMENT)},
        run: pm.run, staleRun: pm.staleRun, latestBatch: pm.batches[0] || null, missedImport: null, keepOriginals: true, peerRuns: pm.peerRuns });
      pm.respond = async (name, payload, fallback) => {
        pm.calls.push([name, payload]);
        if (pm.hold[name]) await pm.hold[name].promise;
        const queued = pm.results[name];
        const value = Array.isArray(queued) ? queued.shift() : queued;
        return JSON.parse(JSON.stringify(value || fallback()));
      };
      const files = ${JSON.stringify(FILES)};
      const answers = {
        getState: () => pm.view(),
        importFile: ({ kind }) => { const runDiscarded = pm.discard(); pm.imported = true; pm.problem = ''; pm.peerRuns = [];
          return { status: 'success', kind, rowCount: 2, runDiscarded, message: '已导入「平盘渠道分工表」，共 2 行' }; },
        cancel: () => ({ status: 'success' }),
        getAssignment: () => ({ status: 'success', imported: pm.imported, fileName: '平盘渠道分工表.xlsx', importedAt: '2026-12-25T00:00:00.000Z', rowCount: 2,
          options: pm.imported ? [{ column: '现有分工', values: [{ value: 'Alex', channels: ['FX-A', 'FX-B'] }, { value: 'Blake', channels: ['FX-C'] }] }] : [], selection: pm.selection, channels: pm.selection ? ['FX-A', 'FX-B'] : [] }),
        saveAssignment: ({ column, value }) => { pm.selection = { column, value }; pm.peerRuns = []; pm.discard(); return { status: 'success', selection: pm.selection, channels: ['FX-A', 'FX-B'], message: '渠道分工已保存，共 2 个换汇渠道' }; },
        savePeriod: ({ period }) => { pm.period = period; pm.peerRuns = []; pm.discard(); return { status: 'success', period, message: '对账账期已设为 ' + period }; },
        getConfig: () => ({ status: 'success', config: pm.config, configError: pm.configError, channels: ['FX-A', 'FX-B'], options: ${JSON.stringify(OPTIONS)} }),
        saveConfig: ({ config }) => { pm.config = config; pm.discard(); return { status: 'success', config, message: '配置已保存' }; },
        saveImportOptions: ({ keepOriginals }) => ({ status: 'success', keepOriginals, message: '已保存' }),
        run: () => { pm.staleRun = false; pm.confirmed = false; pm.run = pm.newRun({ stats: pm.stats(pm.extra) }); return { status: 'success', run: pm.run, message: '运行完成' }; },
        importAdjustments: () => {
          pm.run = pm.newRun({ stats: pm.stats({ ...pm.extra, matched: { full: 7, half: 1, none: 1 }, hit: { exact: 8, fuzzy: 5, manual: 2 }, differences: 1 }),
            adjustments: { rows: 5, grouped: 3, cancelled: 2, same: 1, alone: 1, source: 'same', fileName: '待确认表.xlsx' }, adjustFile: { fileName: '待确认表.xlsx', source: 'same', rows: 5, replacedRows: 0 } });
          return { status: 'success', summary: pm.run.adjustments, run: pm.run, message: '已读取 5 行调整：归组 3 行，取消匹配 2 行；1 组合计不等，差额留在不平表' }; },
        confirm: ({ force }) => {
          if (pm.sharedNames && !force) return { status: 'shared-ids', count: pm.sharedNames.length + 3, names: pm.sharedNames, message: '有几个主对账ID 写给了几张互不相干的平盘单' };
          const batch = pm.newBatch(pm.run); pm.batches.unshift(batch); pm.run = null; pm.confirmed = true;
          return { status: 'success', batch, message: '已确认，批次 ' + batch.batchNo }; },
        exportFile: ({ batchId, section, source } = {}) => {
          if (source) return { status: 'success', rows: 6, files: 1, filePath: '/fixture/' + section + '.xlsx', message: '已导出 6 行：/fixture/' + section + '.xlsx' };
          if (pm.run) return { status: 'success', rows: 32, files: 1, filePath: '/fixture/pending.xlsx', message: '已导出待确认表：/fixture/pending.xlsx' };
          return { status: 'choose', batchId: pm.batches[0].id, batchNo: pm.batches[0].batchNo, choices: files.map(([key, label]) => ({ section: key, label })) }; },
        exportOriginal: () => ({ status: 'success', filePath: '/fixture/origin.xlsx', message: '已导出：/fixture/origin.xlsx' }),
        listOriginals: () => ({ status: 'success', keepOriginals: true, files: [{ id: 'a', fileName: '平盘渠道分工表.xlsx', label: '平盘渠道分工表', sha256: 's1', sizeBytes: 2048, stored: true, importedAt: '2026-12-25T00:00:00.000Z', current: true, pending: false, batches: ['2026-12v1'] },
          { id: 'b', fileName: '待确认表.xlsx', label: '待确认表（调整）', sha256: 's2', sizeBytes: 0, stored: false, importedAt: '2026-12-25T00:00:00.000Z', current: false, pending: false, batches: ['2026-12v1'] }] }),
        deleteData: ({ target, batchId }) => { if (target === 'run') pm.run = null; else pm.batches = pm.batches.filter((item) => item.id !== batchId); return { status: 'success', message: '已删除' }; },
        listData: () => ({ status: 'success', pending: pm.run, batches: pm.batches }),
        listRows: ({ section, offset = 0, limit }) => { const total = { pairs: 230, 'order-gaps': 3, 'flow-gaps': 0, flows: 14, matching: 9, repair: 8 }[section], width = { pairs: 24, 'order-gaps': 40, 'flow-gaps': 52, flows: 46, matching: 39, repair: 15 }[section];
          const size = Math.max(0, Math.min(limit, total - offset));
          return { status: 'success', headers: Array.from({ length: width }, (_, index) => '列' + (index + 1)), total, offset, note: section.endsWith('-gaps') ? '【一键导出】导出的是整份平盘对账不平表' : '',
            rows: Array.from({ length: size }, (_, index) => Array.from({ length: width }, (_cell, col) => 'R' + (offset + index + 1) + 'C' + (col + 1))) }; }
      };
      pm.api = Object.fromEntries(Object.entries(answers).map(([name, answer]) => [name, (payload) => pm.respond(name, payload, () => answer(payload))]));
      pm.count = (name) => pm.calls.filter((call) => call[0] === name).length;
      pm.last = (name) => pm.calls.filter((call) => call[0] === name).at(-1)?.[1];
      pm.root = document.getElementById('modalRoot');
      pm.top = () => pm.root.lastElementChild;
      pm.title = () => pm.top()?.querySelector('.dialog-title')?.firstChild.textContent || '';
      pm.text = (element = pm.top()) => (element?.textContent || '').replace(/\\s+/g, ' ').trim();
      pm.message = () => pm.text(pm.top().querySelector('.position-recon-message'));
      pm.items = (role) => [...(pm.top().querySelector('[data-role="' + role + '"]')?.querySelectorAll('li') || [])].map((item) => pm.text(item));
      pm.role = (role) => { const node = pm.top().querySelector('[data-role="' + role + '"]'); return node ? pm.text(node) : null; };
      pm.button = (action) => pm.top().querySelector('[data-action="' + action + '"]');
      pm.click = (action) => { const button = pm.button(action); if (!button) throw new Error('缺少按钮 ' + action); button.click(); return pm.settle(); };
      pm.set = (element, value) => { element.value = value; element.dispatchEvent(new Event('input', { bubbles: true })); element.dispatchEvent(new Event('change', { bubbles: true })); };
      pm.check = (element) => element.click();
      pm.tables = () => [...pm.top().querySelectorAll('.position-recon-summary-table')].map((table) => [...table.querySelectorAll('tr')].map((row) => [...row.children].map((cell) => pm.text(cell))));
      pm.status = () => document.querySelector('#positionReconciliationStatusBox .status-box-text').textContent;
      pm.tone = () => document.getElementById('positionReconciliationStatusBox').dataset.tone;
      pm.ids = ['RunBtn', 'TableManagerBtn', 'LinkedTableManagerBtn', 'ConfigBtn', 'ExportBtn'];
      pm.disabled = () => pm.ids.map((name) => document.getElementById('positionReconciliation' + name).disabled);
      pm.press = (name) => { document.getElementById('positionReconciliation' + name).click(); return pm.settle(); };
      pm.settle = async () => { for (let index = 0; index < 8; index += 1) await pm.tick(); };
      pm.reenter = async () => { pm.ui.leave(); await pm.ui.enter(); await pm.settle(); };
      pm.open = async (tab, section) => { pm.ui.commands.openManager({ initialTab: tab, initialSection: section }); await pm.settle(); };
      pm.section = async (section) => { pm.top().querySelector('nav [data-section="' + section + '"]').click(); await pm.settle(); };
      pm.line = (side, level, key) => pm.top().querySelector('[data-date-line][data-side="' + side + '"][data-level="' + level + '"][data-key="' + key + '"]');
      pm.days = (line) => ['lateDays', 'earlyDays'].map((name) => { const input = line.querySelector('[data-days="' + name + '"]'); return [input.value, input.disabled]; });
      pm.groups = () => [...pm.top().querySelectorAll('[data-group]')];
      if (${JSON.stringify(stage)} === 'pending-confirm') pm.run = pm.newRun();
      if (${JSON.stringify(stage)} === 'confirmed') { pm.batches.unshift(pm.newBatch(pm.newRun())); pm.confirmed = true; }
      void 0;`);
    for (const file of ['src/renderer/multi-select.js', 'src/renderer-position-config-form.js', 'src/renderer-position-fund-nature.js', 'src/renderer-position-data-matching.js', 'src/renderer-position-reconciliation.js']) await load(file);
    await js(`pm.ui = window.__positionReconciliation.createPositionReconciliationUI({
      api: pm.api, panel: document.getElementById('fixturePositionPanel'), modalHost: window.__rendererModalHost }); void 0;`);
    await js(`${before}; pm.ui.enter().then(() => void 0)`);
  }
  const run = (body) => js(`(async () => { const out = {}; ${body}; out.errors = window.__testErrors; return out; })()`);
  const SCOPE = '渠道分工「现有分工：Alex」共 2 个换汇渠道，对账账期 2026-12。';

  await test(`${LABEL} 首次使用：没有分工表时说明到哪里导入，不能运行；【导入文件】说明数据从哪里来；在「渠道分工」里导入分工表后选分工、设账期`, async () => {
    await setup({ stage: 'need-assignment', imported: false });
    const result = await run(`
      out.initial = { status: pm.status(), disabled: pm.disabled(), feature: pm.calls.map(([, payload]) => payload?.feature) };
      await pm.press('RunBtn'); out.blocked = [pm.title(), pm.message(), pm.count('run')]; await pm.click('confirm');
      await pm.press('TableManagerBtn'); out.hint = [pm.title(), pm.message(), pm.count('importFile') + pm.count('importAdjustments')]; await pm.click('confirm');
      await pm.press('ConfigBtn');
      out.nav = [...pm.top().querySelectorAll('nav [data-section]')].map((button) => button.textContent);
      out.empty = pm.role('manager-content');
      await pm.click('import-assignment'); out.imported = { payload: pm.last('importFile'), fields: pm.top().querySelectorAll('[data-role="fields"] select').length, note: pm.role('manager-content').includes('与「平盘订单销账处理」「平盘资金性质校验」共用，改了都跟着变。') };
      await pm.click('return'); out.next = pm.status();
      await pm.press('RunBtn'); pm.set(pm.top().querySelector('[data-field="value"]'), 'Alex'); await pm.click('confirm'); await pm.click('confirm');
      out.saved = pm.last('saveAssignment'); out.period = pm.title();
      pm.set(pm.top().querySelector('[data-field="period-year"]'), '2026'); pm.set(pm.top().querySelector('[data-field="period-month"]'), '12'); await pm.click('confirm');
      out.done = { period: pm.last('savePeriod'), status: pm.status(), runs: pm.count('run'), modals: pm.root.children.length };`);
    assert.deepEqual(result.initial, { status: `${NO_ASSIGNMENT}。`, disabled: [false, false, true, false, true], feature: ['data-matching'] });
    assert.deepEqual(result.blocked, ['无法运行', `${NO_ASSIGNMENT}。`, 0]);
    assert.deepEqual([result.hint[0], result.hint[2]], ['导入文件', 0]);
    assert.match(result.hint[1], /^「平盘对账数据匹配」不用导入数据：平盘单取自「平盘订单销账处理」已确认的批次，银行流水取自「平盘资金性质校验」已确认的批次。.*把填好的待确认表从这里导入。$/);
    assert.deepEqual(result.nav, ['渠道分工', '对账账期', LABEL], '没有自己的输入表，配置里没有「导入文件」');
    assert.equal(result.empty, '还没有导入平盘渠道分工表，请点击左下角【导入平盘渠道分工表】。');
    assert.deepEqual(result.imported, { payload: { kind: 'assignment', feature: 'data-matching' }, fields: 2, note: true });
    assert.equal(result.next, '已导入「平盘渠道分工表」，共 2 行。 所需文件已导入，请点击【开始运行】选择渠道分工。');
    assert.deepEqual([result.saved, result.period], [{ column: '现有分工', value: 'Alex', feature: 'data-matching' }, '对账账期设置']);
    assert.deepEqual([result.done.period, result.done.runs, result.done.modals], [{ period: '2026-12', feature: 'data-matching' }, 0, 0]);
    assert.ok(result.done.status.includes(`${SCOPE}依据「平盘订单销账处理」批次 2026-12v3、「平盘资金性质校验」批次 2026-12v1。可点击【开始运行】。`), result.done.status);
    assert.deepEqual(result.errors, []);
  });

  await test(`${LABEL} 主面板：写明依据的两个批次、第②步没处理完的行数、另有更新批次的；没有合适的批次、只差账期时都说明原因，点【开始运行】不运行；运行时才发现不能运行的照实提示`, async () => {
    await setup({ before: "pm.basis.flow.pending = 3; pm.basis.flow.missed = 2; pm.basis.order.note = '同账期另有更新的批次 2026-12v4，换汇渠道与现在的分工不同，没有用'" });
    const result = await run(`
      out.basis = pm.status();
      pm.basis.flow.pending = 0; pm.basis.flow.missed = 0; pm.basis.order.note = '';
      pm.results.run = [{ status: 'blocked', message: '「平盘资金性质校验」批次 2026-12v1 的数据文件已丢失' }];
      await pm.press('RunBtn'); out.late = [pm.title(), pm.message(), pm.status()]; await pm.click('confirm');
      pm.problem = '「平盘资金性质校验」没有可用的批次：须是账期 2026-12、换汇渠道与现在的分工完全相同的，请先到那边运行并确认';
      await pm.reenter(); out.blocked = [pm.status(), pm.disabled()];
      await pm.press('RunBtn'); out.asked = [pm.title(), pm.message(), pm.count('run')]; await pm.click('confirm');
      pm.period = null; pm.problem = '平盘渠道分工表里没有「平盘对账方式」'; await pm.reenter(); out.period = pm.status();
      pm.period = '2026-12'; pm.problem = ''; pm.staleRun = true; await pm.reenter(); out.stale = [pm.status(), pm.disabled()];`);
    assert.equal(result.basis, `${SCOPE}依据「平盘订单销账处理」批次 2026-12v3、「平盘资金性质校验」批次 2026-12v1。同账期另有更新的批次 2026-12v4，换汇渠道与现在的分工不同，没有用（「平盘订单销账处理」）。银行流水里有 3 行待确认，不参与匹配，对应的平盘单会显示缺一边；2 行未命中，没有改成换汇的不会带进来，原来就是换汇的只比得了流水自己这一边。建议先到「平盘资金性质校验」处理。可点击【开始运行】。`);
    assert.deepEqual(result.late, ['运行失败', '「平盘资金性质校验」批次 2026-12v1 的数据文件已丢失', '运行失败：「平盘资金性质校验」批次 2026-12v1 的数据文件已丢失']);
    const problem = '「平盘资金性质校验」没有可用的批次：须是账期 2026-12、换汇渠道与现在的分工完全相同的，请先到那边运行并确认。';
    assert.deepEqual(result.blocked, [`${SCOPE}${problem}`, [false, false, true, false, true]]);
    assert.deepEqual(result.asked, ['无法运行', problem, 1]);
    assert.equal(result.period, '平盘渠道分工表里没有「平盘对账方式」。');
    assert.deepEqual(result.stale, [`${SCOPE}依据「平盘订单销账处理」批次 2026-12v3、「平盘资金性质校验」批次 2026-12v1。运行之后依据的批次、分工、账期或配置变过，或结果用到的以前批次已删除，或软件升级改了匹配口径，之前的结果不能再用，请重新点击【开始运行】。`, [false, false, true, false, true]]);
    assert.deepEqual(result.errors, []);
  });

  await test(`${LABEL} 运行 → 导出待确认表 → 回导调整 → 确认：统计、要核对的、不平的原因、提醒都在确认框里；没有的不列；主对账ID 重复时再问一次`, async () => {
    await setup({ before: `pm.extra = { notices: ['FX-Z 的平盘对账方式不是逐笔核对，没有核对', '银行流水的 BillDate 有 7 行认不出日期（FX-A 7 行），请核对这一列'], unlisted: 2, sameNo: 1, oneSide: 3, returned: 1, overwritten: { orders: 2, flows: 3 },
        source: { 'prior-manual': 1, origin: 2, prior: 1, rule: 4, date: 6, manual: 0 }, flows: { total: 21, kinds: { active: 18, pending: 3 } }, orders: { total: 10, kinds: { active: 9, repeat: 1 } },
        reasons: { order: [{ label: '缺卖出流水', count: 2 }, { label: '金额不同', count: 1 }], flow: [{ label: '超出日期范围', count: 4 }] } }` });
    const result = await run(`
      const footer = () => [...pm.top().querySelectorAll('.dialog-actions button')].map((button) => button.textContent);
      await pm.press('RunBtn'); out.ran = { status: pm.status(), disabled: pm.disabled(), payload: pm.last('run') };
      await pm.press('LinkedTableManagerBtn'); out.pending = [pm.last('exportFile'), pm.status(), pm.root.children.length];
      await pm.press('TableManagerBtn'); out.direct = [pm.count('importAdjustments'), pm.root.children.length, pm.status()];
      pm.run = pm.newRun({ stats: pm.stats(pm.extra) });
      await pm.press('ExportBtn');
      out.confirm = { title: pm.title(), message: pm.message(), tables: pm.tables(), checks: pm.items('checks'), reasons: pm.items('reasons'), notices: pm.role('notices'), differences: pm.role('differences'), footer: footer(),
        none: pm.text().includes('尚未导入调整。') };
      await pm.click('import-adjustments');
      out.adjusted = { tables: pm.tables(), differences: pm.role('differences'), note: pm.text().includes('已读入调整「待确认表.xlsx」共 5 行：归组 3 行，取消匹配 2 行，与自动匹配的结果相同 1 行；1 行所在的组只剩一种数据，退回不平。'), replaced: pm.role('replaced-adjustments') };
      pm.sharedNames = ['CP1', 'CP2']; const revision = pm.run.revision;
      await pm.click('confirm'); out.shared = { title: pm.title(), message: pm.message(), lines: [...pm.top().querySelectorAll('li')].map((item) => item.textContent), warning: pm.text(pm.top().querySelector('.position-recon-warning')), focus: document.activeElement.textContent };
      await pm.click('cancel'); out.kept = [pm.title(), Boolean(pm.run), pm.batches.length];
      await pm.click('confirm'); await pm.click('confirm');
      out.done = { modals: pm.root.children.length, payloads: pm.calls.filter(([name]) => name === 'confirm').map(([, payload]) => payload), revision, status: pm.status(), disabled: pm.disabled() };`);
    assert.equal(result.ran.status, '运行完成。FX-Z 的平盘对账方式不是逐笔核对，没有核对。银行流水的 BillDate 有 7 行认不出日期（FX-A 7 行），请核对这一列。 '
      + '平盘单 9 张：全部对上 6 张，只对上一边 2 张，没有对上 1 张；银行流水 18 行：命中 14 行，不平 4 行。可点击【导出文件】导出待确认表核对，确认无误后点击【结果确认】。');
    assert.deepEqual([result.ran.disabled, result.ran.payload], [[false, false, false, false, false], { feature: 'data-matching' }]);
    assert.deepEqual([result.pending[0], result.pending[2]], [{ feature: 'data-matching' }, 0]);
    assert.match(result.pending[1], /^已导出待确认表：\/fixture\/pending\.xlsx。/);
    assert.deepEqual(result.direct.slice(0, 2), [1, 0], '待确认时【导入文件】直接回导待确认表');
    assert.match(result.direct[2], /^已读取 5 行调整：归组 3 行，取消匹配 2 行；1 组合计不等，差额留在不平表。/);
    const { confirm } = result;
    assert.deepEqual([confirm.title, confirm.footer, confirm.none], ['结果确认', ['导入文件', '确认', '取消'], true]);
    assert.equal(confirm.message, '账期 2026-12，2 个换汇渠道，依据「平盘订单销账处理」批次 2026-12v3、「平盘资金性质校验」批次 2026-12v1。');
    assert.deepEqual(confirm.tables, [
      [['平盘单', '全部对上', '只对上一边', '没有对上'], ['9 张', '6', '2', '1']],
      [['银行流水', '命中', '不平'], ['18 行', '14', '4']],
      [['命中的笔数', '精准', '模糊', '人工调整', '相差 3 天以内', '4–7 天', '8 天以上', '日期认不出'], ['14 笔', '9', '5', '0', '11', '2', '1', '0']]]);
    assert.deepEqual(confirm.checks, ['按字段规则命中 4 笔', '只比了流水自己这一边的 3 笔（没有网关单，或网关单上看不出另一边）', '退票入账、Ach 退回、冲正的流水命中 1 行', '覆盖了原来的主对账ID：平盘单 2 张，银行流水 3 行',
      '原主对账ID 相同、保留原值 2 笔', '沿用以前批次 2 笔', '第②步还没有确认资金性质的流水 3 行，没有参与', '内容重复的平盘单 1 行，没有重复算', '在全量表里查不到订单号的平盘单 2 张，看不出以前是否处理过，照常参与',
      '同一个业务订单号有几张平盘单命中的，共 1 个订单号']);
    assert.deepEqual(confirm.reasons, ['平盘单（按边）：缺卖出流水 2、金额不同 1', '银行流水：超出日期范围 4']);
    assert.equal(confirm.notices, 'FX-Z 的平盘对账方式不是逐笔核对，没有核对。银行流水的 BillDate 有 7 行认不出日期（FX-A 7 行），请核对这一列。');
    assert.equal(confirm.differences, null);
    assert.deepEqual([result.adjusted.tables[0][1], result.adjusted.tables[2][1].slice(0, 4), result.adjusted.note, result.adjusted.replaced], [['9 张', '7', '1', '1'], ['15 笔', '8', '5', '2'], true, null]);
    assert.equal(result.adjusted.differences, '有 1 组人工归组的平盘单与流水合计不等：照样写主对账ID，差额留在不平表里。');
    assert.deepEqual([result.shared.title, result.shared.message, result.shared.lines, result.shared.focus], ['主对账ID 重复', '有 5 个主对账ID 会写给几张互不相干的平盘单：', ['CP1', 'CP2', '……共 5 个'], '取消']);
    assert.match(result.shared.warning, /取值字段选得不合适/);
    assert.deepEqual(result.kept, ['结果确认', true, 0]);
    assert.deepEqual(result.done.payloads, [{}, {}, { force: true }].map((extra) => ({ revision: result.done.revision, ...extra, feature: 'data-matching' })));
    assert.equal(result.done.modals, 0);
    assert.equal(result.done.status, '已确认，批次 2026-12v1。 批次 2026-12v1 已确认，平盘单全部对上 7 张，只对上一边 1 张，没有对上 1 张。可点击【导出文件】导出不平表、银行流水、平盘对账单匹配表、平盘订单修复表。');
    assert.deepEqual(result.done.disabled, [false, false, false, false, true]);
    assert.deepEqual(result.errors, []);

    // 都没有时只有三张表，不留空的列表。
    await setup({ stage: 'pending-confirm' });
    const plain = await run("await pm.press('ExportBtn'); out.tables = pm.tables().length; out.lists = ['checks', 'reasons', 'notices', 'differences', 'adjust-source', 'replaced-adjustments'].filter((role) => pm.role(role) !== null);");
    assert.deepEqual(plain, { tables: 3, lists: [], errors: [] });
  });

  await test(`${LABEL} 确认后导出：四个文件逐个选，导完留在原处写明导到哪里；导出中按钮不可用、不能关；取消与失败不留上一次的结果`, async () => {
    await setup({ stage: 'confirmed' });
    const result = await run(`
      const state = () => ({ title: pm.title(), result: pm.role('result'), hidden: pm.top().querySelector('[data-role="result"]').hidden, buttons: [...pm.top().querySelectorAll('.position-recon-choice-list button, .dialog-actions button')].map((button) => button.disabled) });
      const pick = (section) => { pm.top().querySelector('.position-recon-choice-list [data-section="' + section + '"]').click(); return pm.settle(); };
      await pm.press('LinkedTableManagerBtn');
      out.opened = { ...state(), message: pm.message(), files: [...pm.top().querySelectorAll('.position-recon-choice-list li')].map((item) => [item.querySelector('strong').textContent, item.querySelector('span').textContent, item.querySelector('button').getAttribute('aria-label')]) };
      const gate = pm.hold.exportFile = pm.defer();
      await pick('gaps'); out.exporting = state();
      await pm.click('return'); out.locked = pm.title();
      delete pm.hold.exportFile; gate.resolve(); await pm.settle();
      out.first = { ...state(), payload: pm.last('exportFile'), focus: document.activeElement.dataset.section };
      await pick('repair'); out.second = [pm.role('result'), pm.last('exportFile').section];
      pm.results.exportFile = [{ status: 'cancelled', message: '已取消' }]; await pick('flows'); out.cancelled = [pm.title(), pm.top().querySelector('[data-role="result"]').hidden];
      pm.results.exportFile = [{ status: 'error', message: '磁盘空间不足' }]; await pick('matching'); out.failed = [pm.title(), pm.message()]; await pm.click('confirm');
      out.after = [pm.title(), pm.top().querySelector('[data-role="result"]').hidden];
      await pm.click('return'); out.closed = pm.root.children.length;`);
    assert.deepEqual([result.opened.title, result.opened.message, result.opened.hidden], ['导出文件', '批次 2026-12v1 已确认，选择要导出的文件：', true]);
    assert.deepEqual(result.opened.files.map(([name, , label]) => [name, label]), FILES.map(([, label]) => [label, `导出${label}`]));
    assert.ok(result.opened.files.every(([, note]) => note.length > 8), '每个文件都写明里面是什么');
    assert.deepEqual([result.exporting.buttons, result.locked], [Array(5).fill(true), '导出文件']);
    assert.deepEqual(result.first, { title: '导出文件', result: '已导出 6 行：/fixture/gaps.xlsx。', hidden: false, buttons: Array(5).fill(false), payload: { source: 'batch', batchId: 1, section: 'gaps', feature: 'data-matching' }, focus: 'gaps' });
    assert.deepEqual(result.second, ['已导出 6 行：/fixture/repair.xlsx。', 'repair']);
    assert.deepEqual([result.cancelled, result.failed, result.after, result.closed], [['导出文件', true], ['导出失败', '磁盘空间不足'], ['导出文件', true], 0]);
    assert.deepEqual(result.errors, []);
  });

  await test(`${LABEL} 配置：默认值照实显示；日期各行单独启停，用不到的天数停用、改回来还在；字段规则、特征值增删与引用；换主对账ID 取哪种数据后重新选列；保存的内容主进程都能接受`, async () => {
    await setup({ layout: { width: 1320, height: 900 } });
    const result = await run(`
      await pm.open('config', 'data-matching');
      const field = (name) => pm.top().querySelector('[data-field="' + name + '"]'), save = () => pm.button('save');
      const describe = (line) => [line.querySelector('[data-line="enabled"]').checked, line.querySelector('[data-line="relation"]').value, line.querySelector('[data-line="orderDate"]').value, ...pm.days(line)];
      out.initial = { save: save().disabled, mainId: [field('main-id-source').value, field('main-id-field').value], order: [field('direction').value, pm.top().querySelector('[data-days="nearDays"]').value],
        dates: ['exact', 'fuzzy'].flatMap((level) => ['bill', 'value'].map((key) => describe(pm.line('buy', level, key)))), rules: pm.text(pm.top().querySelector('[data-role="profile"]')).includes('还没有字段规则，全部按币种金额与日期配') };
      // 日期：精准卖出启用 ValueDate、改成“前后都可以”；用不到的天数停用。
      const exact = pm.line('sell', 'exact', 'value'); pm.check(exact.querySelector('[data-line="enabled"]')); pm.set(exact.querySelector('[data-line="relation"]'), 'late'); pm.set(exact.querySelector('[data-line="orderDate"]'), 'trade');
      pm.set(exact.querySelector('[data-days="lateDays"]'), '2'); out.late = pm.days(exact);
      const fuzzy = pm.line('sell', 'fuzzy', 'bill'); pm.set(fuzzy.querySelector('[data-line="relation"]'), 'early'); out.early = pm.days(fuzzy); pm.set(fuzzy.querySelector('[data-line="relation"]'), 'either'); out.either = pm.days(fuzzy);
      pm.set(fuzzy.querySelector('[data-line="relation"]'), 'late');
      pm.set(field('direction'), 'either'); pm.set(pm.top().querySelector('[data-days="nearDays"]'), '11');
      // 字段规则：先建特征值，条件左边能选它；改名同步，删掉后引用它的条件要重新选。
      await pm.click('add-feature'); await pm.click('add-feature'); await pm.click('add-group'); await pm.click('add-group'); await pm.click('add-group'); out.full = [pm.groups().length, pm.button('add-group').disabled];
      pm.groups()[2].querySelector('[data-action="remove-group"]').click();
      const rows = () => [...pm.top().querySelectorAll('[data-feature-row]')], part = (row, name) => row.querySelector('[data-fv="' + name + '"]');
      pm.set(part(rows()[0], 'name'), '备注单号'); pm.set(part(rows()[0], 'sourceField'), 'Payment Detail'); pm.set(part(rows()[0], 'separator'), 'space'); pm.set(part(rows()[0], 'length'), '12');
      pm.set(part(rows()[1], 'name'), '要删的');
      const source = (group, index) => pm.groups()[group].querySelectorAll('[data-condition]')[index].querySelector('[data-rule="source"]');
      out.sources = [...source(0, 0).querySelectorAll('optgroup')].map((group) => [group.label, group.children.length]);
      const ids = rows().map((row) => row.dataset.id);
      pm.set(source(0, 0), 'feature:' + ids[0]); pm.set(pm.groups()[0].querySelector('[data-rule="operator"]'), '包含于'); pm.set(pm.groups()[0].querySelector('[data-rule="orderField"]'), '业务订单号');
      pm.groups()[0].querySelector('[data-action="add-condition"]').click(); pm.set(source(0, 1), 'feature:' + ids[1]); out.renamed = source(0, 1).selectedOptions[0].textContent;
      rows()[1].querySelector('[data-action="remove-feature"]').click(); out.removed = [rows().length, source(0, 1).value];
      pm.set(source(0, 1), 'field:CustomerRef'); pm.set(pm.groups()[0].querySelectorAll('[data-rule="orderField"]')[1], 'BankRef(SELL)');
      pm.set(pm.groups()[1].querySelector('[data-rule="side"]'), 'buy'); pm.check(pm.groups()[1].querySelector('[data-rule="enabled"]')); pm.set(pm.groups()[1].querySelector('[data-days="earlyDays"]'), '0');
      pm.set(source(1, 0), 'field:ReconciliationId'); pm.set(pm.groups()[1].querySelector('[data-rule="orderField"]'), 'OriginBillBizId');
      out.single = pm.groups()[1].querySelector('[data-action="remove-condition"]').disabled;
      pm.set(field('main-id-source'), 'flow'); out.mainId = [field('main-id-field').value, [...field('main-id-field').options].some((option) => option.value === 'ReconciliationId')];
      pm.set(field('main-id-field'), 'ReconciliationId');
      // 渠道专属：取消勾选「使用通用配置」后从通用的抄一份，再单独改。
      const channel = field('config-channel'); pm.set(channel, 'FX-A'); out.inherited = [field('inherit').checked, pm.line('sell', 'fuzzy', 'bill').querySelector('[data-line="enabled"]').disabled];
      pm.check(field('inherit')); pm.set(field('main-id-source'), 'order'); pm.set(field('main-id-field'), '业务订单号'); pm.set(pm.top().querySelector('[data-days="nearDays"]'), '3');
      await pm.click('save'); out.saved = { payload: pm.last('saveConfig'), status: pm.status(), save: save().disabled, ids };
      pm.results.saveConfig = [{ status: 'error', message: '通用：先配几天以内的须填 0–365 的整数' }];
      pm.set(pm.top().querySelector('[data-days="nearDays"]'), ''); await pm.click('save'); out.rejected = [pm.title(), pm.message()]; await pm.click('confirm'); out.stillDirty = !save().disabled;`);
    assert.deepEqual(result.initial, { save: true, mainId: ['order', '业务订单号'], order: ['late', '7'],
      dates: [[true, 'same', 'settle', ['', true], ['', true]], [false, 'same', 'bill', ['', true], ['', true]], [true, 'either', 'settle', ['14', false], ['14', false]], [true, 'either', 'bill', ['14', false], ['14', false]]], rules: true });
    assert.deepEqual([result.late, result.early, result.either], [[['2', false], ['', true]], [['', true], ['14', false]], [['14', false], ['14', false]]]);
    assert.deepEqual(result.full, [MAX_GROUPS, true]);
    assert.deepEqual(result.sources, [['特征值', 2], ['银行单字段', D.BANK_HEADERS.length]]);
    assert.deepEqual([result.renamed, result.removed, result.single], ['要删的', [1, ''], true]);
    assert.deepEqual(result.mainId, ['', true], '换了数据要重新选列');
    assert.deepEqual(result.inherited, [true, true]);
    const { payload } = result.saved;
    assert.equal(payload.feature, 'data-matching');
    const wanted = defaultConfig().general;
    wanted.mainId = { source: 'flow', field: 'ReconciliationId' };
    Object.assign(wanted, { direction: 'either', nearDays: 11 });
    Object.assign(wanted.dates.sell.exact.value, { enabled: true, relation: 'late', orderDate: 'trade', lateDays: 2, earlyDays: null });
    Object.assign(wanted.dates.sell.fuzzy.bill, { relation: 'late', lateDays: 14, earlyDays: null });
    wanted.featureValues = [{ id: result.saved.ids[0], name: '备注单号', sourceField: 'Payment Detail', separator: 'space', partialStart: null, length: 12, letterPrefixCount: null, digitsOnly: false, sample: '' }];
    const condition = (extra) => ({ featureValueId: '', field: '', operator: '等于', orderField: '', ...extra });
    wanted.rules = [
      { side: 'sell', enabled: true, conditions: [condition({ featureValueId: result.saved.ids[0], operator: '包含于', orderField: '业务订单号' }), condition({ field: 'CustomerRef', orderField: 'BankRef(SELL)' })], lateDays: 14, earlyDays: 14 },
      { side: 'buy', enabled: false, conditions: [condition({ field: 'ReconciliationId', orderField: 'OriginBillBizId' })], lateDays: 14, earlyDays: 0 }];
    assert.deepEqual(payload.config, { general: wanted, channels: { 'FX-A': { ...wanted, mainId: { source: 'order', field: '业务订单号' }, nearDays: 3 } } });
    assert.deepEqual(normalizeConfig(payload.config), payload.config);
    assert.match(result.saved.status, /^配置已保存。/);
    assert.equal(result.saved.save, true);
    assert.deepEqual([result.rejected, result.stillDirty], [['保存失败', '通用：先配几天以内的须填 0–365 的整数'], true]);
    assert.deepEqual(result.errors, []);
  });

  await test(`${LABEL} 改分工、账期、配置前先问：自己的与别的功能未确认的结果都点名`, async () => {
    await setup({ stage: 'pending-confirm', before: "pm.peerRuns = [{ label: '平盘订单销账处理', inputs: ['assignment', 'repair'] }, { label: '平盘资金性质校验', inputs: ['assignment', 'repair'] }]" });
    const result = await run(`
      const warning = async () => { const text = pm.text(pm.top().querySelector('.position-recon-warning')); await pm.click('cancel'); return text; };
      await pm.open('config', 'assignment');
      await pm.click('import-assignment'); out.import = await warning();
      pm.set(pm.top().querySelector('[data-field="value"]'), 'Blake'); await pm.click('save'); out.assignment = await warning();
      pm.top().querySelector('nav [data-section="period"]').click(); await pm.settle(); await pm.click('confirm');
      pm.set(pm.top().querySelector('[data-field="period-month"]'), '11'); await pm.click('save'); out.period = await warning();
      pm.top().querySelector('nav [data-section="data-matching"]').click(); await pm.settle(); await pm.click('confirm');
      pm.set(pm.top().querySelector('[data-field="direction"]'), 'early'); await pm.click('save'); out.config = [pm.message(), await warning()];
      out.writes = ['importFile', 'saveAssignment', 'savePeriod', 'saveConfig'].map((name) => pm.count(name));`);
    const own = '当前尚未确认的运行结果（含已读入的调整）会作废，需要重新运行。';
    const all = `${own}「平盘订单销账处理」「平盘资金性质校验」尚未确认的运行结果也会作废，需要重新运行。`;
    assert.deepEqual([result.import, result.assignment, result.period], [all, all, all]);
    assert.deepEqual(result.config, ['确认保存平盘对账数据匹配配置？', own]);
    assert.deepEqual(result.writes, [0, 0, 0, 0]);
    assert.deepEqual(result.errors, []);
  });

  await test(`${LABEL} 数据管理：六栏按账期与批次翻看；不平的两栏说明一键导出的是整份不平表，没有行时也能导出；导出、删除带上所选的批次；原始文件可导出`, async () => {
    await setup({ stage: 'confirmed' });
    const result = await run(`
      await pm.open('data', '');
      out.nav = [...pm.top().querySelectorAll('nav [data-section]')].map((button) => [button.dataset.section, button.textContent]);
      out.filters = [...pm.top().querySelectorAll('.position-recon-toolbar-field')].map((label) => label.firstElementChild.textContent);
      out.count = pm.role('count'); await pm.click('next'); out.page = [pm.last('listRows'), pm.role('page')];
      out.sections = [];
      for (const [section] of out.nav.slice(0, 6)) {
        await pm.section(section); const note = pm.top().querySelector('[data-role="note"]');
        const seen = { section: pm.last('listRows').section, headers: pm.top().querySelectorAll('.position-recon-data-table th').length, note: note.hidden ? '' : note.textContent, empty: pm.top().querySelector('[data-role="table"] .position-recon-empty')?.textContent || '' };
        await pm.click('export'); out.sections.push({ ...seen, exported: pm.last('exportFile').section });
      }
      await pm.section('originals'); out.originals = [...pm.top().querySelectorAll('.position-recon-original-table tbody tr')].map((row) => [...row.children].map((cell) => pm.text(cell)).filter((_, index) => index !== 4));
      pm.top().querySelector('[data-original="a"]').click(); await pm.settle(); out.original = pm.last('exportOriginal');
      await pm.section('pairs'); await pm.click('delete'); out.asked = [pm.title(), pm.message(), [...pm.top().querySelectorAll('li')].map((item) => pm.text(item).replace(/，[^，]* 确认$/, '')), pm.text(pm.top().querySelector('.position-recon-warning'))];
      await pm.click('confirm'); out.deleted = pm.last('deleteData'); out.none = pm.text(pm.top().querySelector('.position-recon-empty'));`);
    assert.deepEqual(result.nav, [...Object.entries(SECTIONS), ['originals', '原始文件']]);
    assert.deepEqual(result.filters, ['账期', '批次']);
    assert.match(result.count, /^2026-12v1：共 230 行，.+ 确认$/);
    assert.deepEqual(result.page, [{ source: 'batch', batchId: 1, section: 'pairs', offset: 200, limit: 200, feature: 'data-matching' }, '第 201–230 行']);
    const note = '【一键导出】导出的是整份平盘对账不平表。';
    assert.deepEqual(result.sections, [['pairs', 25, '', ''], ['order-gaps', 41, note, ''], ['flow-gaps', 0, note, '银行流水全部对上了'], ['flows', 47, '', ''], ['matching', 40, '', ''], ['repair', 16, '', '']]
      .map(([section, headers, text, empty]) => ({ section, headers, note: text, empty, exported: section })));
    assert.deepEqual(result.originals, [['平盘渠道分工表.xlsx', '平盘渠道分工表', '当前导入、2026-12v1', '2 KB', '导出'], ['待确认表.xlsx', '待确认表（调整）', '2026-12v1', '', '未存储']]);
    assert.deepEqual(result.original, { id: 'a', feature: 'data-matching' });
    assert.deepEqual(result.asked, ['删除批次', '确认删除批次 2026-12v1？', ['2 个换汇渠道，平盘单 9 张（全部对上 6 张，只对上一边 2 张，没有对上 1 张）'],
      '匹配结果，以及只有这个批次用到的原始文件会一起删除，不能恢复。批次号不会重复使用。以后运行不再沿用这个批次的配对与人工调整，也认不出重复的流水是不是已经在它里面配过。用到它的待确认结果要重新运行；用到它的已确认批次，主面板不再显示已确认，仍可在数据管理里导出。']);
    assert.deepEqual(result.deleted, { target: 'batch', batchId: 1, feature: 'data-matching' });
    assert.equal(result.none, '还没有匹配结果。运行并确认后，数据按账期、批次保存在这里。');
    assert.deepEqual(result.errors, []);
  });

  // —— 排版：三种宽度、深浅色、Windows 字体 ——

  // 弹窗整个在窗口里；正文不横向滚动；表格只在自己的框里滚动。
  const fits = () => js(`(() => {
    const card = pm.top().querySelector('.modal-card'), box = card.getBoundingClientRect(), body = card.querySelector('.position-recon-dialog-body, .position-recon-manager-content');
    return { inside: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight, body: body.scrollWidth - body.clientWidth,
      tables: [...card.querySelectorAll('.position-recon-table-wrap')].map((wrap) => wrap.scrollWidth - wrap.clientWidth), errors: window.__testErrors };
  })()`);
  // 配置：一条字段规则（特征值＋直接选字段各一个条件），排版与说明的核对都用它。
  const CONFIGURED = `(() => { pm.config.general.featureValues = [{ id: 'fv-1', name: '备注单号', sourceField: 'Payment Detail', separator: 'space', partialStart: null, length: 12, letterPrefixCount: null, digitsOnly: false, sample: '' }];
    pm.config.general.rules = [{ side: 'sell', enabled: true, conditions: [{ featureValueId: 'fv-1', field: '', operator: '包含于', orderField: '业务订单号' }, { featureValueId: '', field: 'CustomerRef', operator: '等于', orderField: 'BankRef(SELL)' }], lateDays: 14, earlyDays: 14 }]; })()`;
  for (const [theme, width] of [['light', 1320], ['dark', 1240], ['light', 900]]) await test(`${LABEL} 排版：结果确认、导出选择、配置在窗口里放得下，表格不用横向滚动（${theme}，宽 ${width}）`, async () => {
    await setup({ stage: 'confirmed', layout: { width, height: 800, theme, productionMinimum: width >= 1080 }, before: `${CONFIGURED}; pm.extra = { unchecked: ['STANDARD CHARTERED BANK-SG', 'FX-Z'], oneSide: 123456, returned: 12, overwritten: { orders: 123456, flows: 123456 }, differences: 2,
        matched: { full: 1234567, half: 123456, none: 12345 }, flowRows: { hits: 2345678, gaps: 123456 }, hit: { exact: 1234567, fuzzy: 1111111, manual: 12 }, days: { near: 1234567, middle: 123456, far: 12345, unknown: 12 }, orderCount: 1370368,
        reasons: { order: [{ label: '缺卖出流水', count: 123456 }, { label: '缺买入流水', count: 1234 }], flow: [{ label: '超出日期范围', count: 123456 }, { label: '同一张网关单的流水没到齐', count: 12 }] } }` });
    const check = async (name) => {
      for (const font of ['', '-windows']) {
        if (font) await layout.useWindowsFont();
        await layout.settle();
        const { tables, ...rest } = await fits();
        assert.deepEqual(rest, { inside: true, body: 0, errors: [] }, `${name}${font}`);
        // 900 比正式窗口的最小宽度还窄，配置里的表格在自己的框里滚动。
        if (name !== 'config' || width >= 1080) assert.deepEqual(tables.filter((over) => over > 0), [], `${name}${font} 表格要横向滚动`);
        await layout.evidence(`position-match-${name}-${theme}-${width}${font}`);
      }
      await js('delete document.body.dataset.platform; void 0');
    };
    await js("pm.press('LinkedTableManagerBtn').then(() => pm.top().querySelector('[data-section=\"gaps\"]').click()).then(() => pm.settle()).then(() => void 0)");
    await check('choices');
    await js("pm.click('return').then(() => pm.press('RunBtn')).then(() => pm.click('confirm')).then(() => pm.press('ExportBtn')).then(() => void 0)");
    assert.equal(await js('pm.title()'), '结果确认');
    await check('confirm');
    await js("pm.click('cancel').then(() => pm.open('config', 'data-matching')).then(() => void 0)");
    await check('config');
    await js("(() => { const content = pm.top().querySelector('.position-recon-manager-content'); content.scrollTop = content.scrollHeight; })()");
    await layout.settle();
    await layout.evidence(`position-match-rules-${theme}-${width}`);
  });

  await test(`${LABEL} 说明在 Tips 里：配置各段的标签`, async () => {
    await setup({ layout: { width: 1320, height: 900 }, before: CONFIGURED });
    await js("pm.open('config', 'data-matching').then(() => void 0)");
    await tipsCheck.checkLabelTips("pm.top().querySelector('.position-recon-manager-content')", [
      ['主对账ID', '两边原来的主对账ID 相同、金额也对得上的，保留原值；沿用以前批次的，保留那次的值；其余按这里取。\n取银行流水的字段时，两边都有流水的用卖出那笔。取到的值为空或是「/」的，改用业务订单号。'],
      ['日期', '流水的日期与平盘单的日期相比：晚于等于＝流水晚到或同一天，早于等于＝流水早到或同一天。\n同一种命中类型的两行满足任意一行即可；满足精准的算精准命中，只满足模糊的算模糊命中，都不满足的不配，进不平表。\n日期只比年月日，不换时区。'],
      ['天以内的', '金额相同的有好几笔时，先配这个方向、差得少的，再放宽到日期范围的上限，最后配另一个方向的；前面配上的，后面不再拆。\n「先配几天以内的」宜取平时最长到账天数的 1.5–2 倍：设得太小，到账慢的渠道会多报不平；设得太大，漏付的一笔容易被别的流水盖住。'],
      ['字段规则', '一组里的条件全部满足才算对上；几组从上往下依次用，流水被前面的组对上了，就不再看后面的组，单号类的请放在前面。\n对上的先于按日期配，金额仍须相同，日期差仍不能超过这一组的上限（按启用的模糊日期算，模糊都停用时按精准的）；只对上一个订单号的算精准命中。\n对上了却没配成的，不改配给别的平盘单，进不平表并写明原因；字段为空或没有对上任何平盘单的，仍按日期配。'],
      ['特征值', '从银行单的一个字段里取出一段，在下面的字段规则里当字段用，例如从备注里取出单号。']
    ], { evidence: 'position-match-config-tips' });
  });

  await test(`${LABEL} Windows 字体：按钮、下拉框、输入框与勾选框旁的文字上下居中，偏差不超过 1 像素；最长选项不压到箭头`, async () => {
    await setup({ stage: 'confirmed', layout: { width: 1320, height: 900 }, before: CONFIGURED });
    await layout.useWindowsFont();
    const centered = async (targets) => {
      await js('document.fonts.ready.then(() => void 0)');
      const measured = await layout.inkOffsets(targets);
      assert.deepEqual(measured.filter((item) => Math.abs(item.offset) > 1).map((item) => [item.name, item.offset]), []);
      return measured.length;
    };
    await js("pm.press('LinkedTableManagerBtn').then(() => void 0)");
    assert.ok(await centered(['.position-recon-choice-list button', '.dialog-actions button']) === 5);
    await js("pm.click('return').then(() => pm.open('config', 'data-matching')).then(() => void 0)");
    assert.deepEqual(await layout.unfitOptions('.position-recon-manager-pane select'), []);
    assert.ok(await centered(['.position-recon-manager-pane button', '.position-recon-manager-pane select', { selector: '.position-recon-manager-content .position-recon-check span', against: 'input' }]) > 20);
  });
};
