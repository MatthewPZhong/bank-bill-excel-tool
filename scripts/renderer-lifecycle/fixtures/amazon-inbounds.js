'use strict';

// Amazon Inbounds单管理：真实控制器与弹窗宿主；API 为受控替身（数据在内存中），不读写用户文件。
const createTipsCheck = require('../tips-check');

module.exports = async ({ js, load, reset, assert, test, layout: page }) => {
  const tipsCheck = createTipsCheck({ js, assert, layout: page });
  const RUN_TIPS = 'Batch # 取文件名后 6 位，payment_id 按今天的日期接着编号，Ref = 日期 + 当天序号 + “-” + 文件名后 6 位。';
  const REMAKE_TIPS = '已有的行 Ref 与 payment_id 不变，新编的行按今天的日期编号。';

  // layout：用生产样式排版（悬停 Tips 要用真实鼠标）。
  async function setup({ hold = [], enter = true, layout = null } = {}) {
    await reset(`<div id="modalRoot"></div>
      <section id="fixtureAmazonPanel">
        <button id="amazonInboundsImportBtn">导入文件</button><button id="amazonInboundsRunBtn">开始运行</button>
        <button id="amazonInboundsExportBtn" disabled>导出文件</button><button id="amazonInboundsDataManagerBtn">数据管理</button>
        <div id="amazonInboundsStatusBox"><span class="status-box-text"></span></div>
      </section>`, layout ? { layout } : {});
    await js(`
      window.ai = { calls: [], hold: {}, results: {},
        defer() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; },
        tick: () => new Promise((resolve) => setTimeout(resolve, 0)),
        state: { status: 'success', revision: 3, pendingFileCount: 0, pendingRowCount: 0, rawFileCount: 2, linkRowCount: 1200, nextBatchNo: '0001', lastRun: null, canExport: false },
        files: [
          { id: 2, fileName: 'PS-000002.xlsx', importedAt: '2026-09-11 08:00:00', rowCount: 3, status: 'pending', statusText: '待制单', linkRowCount: 0 },
          { id: 1, fileName: 'PS-000001.csv', importedAt: '2026-09-10 09:00:00', rowCount: 21, status: 'linked', statusText: '已制单', linkRowCount: 21 }
        ],
        linkHeaders: ['File Name', 'StoreName', 'Amazon SellerID', 'StatementNumber', 'ShipmentNumber', '[PayableToMerchant (INR)]', 'ApprovedBy', 'Approved_On', 'Batch #', 'FX Rate', 'USD', 'Seller ID', 'Ref'],
        resultHeaders: ['payment_id', 'shop/merchant/seller_id', 'amount', 'currency']
      };
      for (const name of ${JSON.stringify(hold)}) ai.hold[name] = ai.defer();
      ai.page = (headers, make, payload) => {
        const total = payload.query ? 2 : ai.state.linkRowCount;
        const size = Math.max(0, Math.min(payload.limit, total - payload.offset));
        return { status: 'success', revision: ai.state.revision, headers, total, offset: payload.offset, rows: Array.from({ length: size }, (_item, index) => make(payload.offset + index + 1)) };
      };
      ai.respond = async (name, payload, fallback) => {
        ai.calls.push([name, payload]);
        if (ai.hold[name]) await ai.hold[name].promise;
        const queued = ai.results[name];
        const value = Array.isArray(queued) ? queued.shift() : queued;
        return JSON.parse(JSON.stringify(value || (typeof fallback === 'function' ? fallback() : fallback)));
      };
      ai.api = {
        getState: () => ai.respond('getState', undefined, () => ai.state),
        prepareImport: () => ai.respond('prepareImport', undefined, { status: 'success', kind: 'new', importToken: 'import-1', fileCount: 2, rowCount: 24, files: [] }),
        discardImport: (token) => ai.respond('discardImport', token, { status: 'success' }),
        commitImport: (payload) => ai.respond('commitImport', payload, () => {
          ai.state = { ...ai.state, revision: 4, pendingFileCount: 2, pendingRowCount: 24, canExport: false };
          return { status: 'success', fileCount: 2, rowCount: 24, state: ai.state };
        }),
        preflightRun: (payload) => ai.respond('preflightRun', payload, () => (payload && payload.remakeToken
          ? { status: 'success', kind: 'remake', rowCount: 21, keptRows: 20, newRows: 1, batchDate: '20260912', batchFrom: '0025', batchTo: '0025', revision: ai.state.revision }
          : { status: 'success', kind: 'run', fileCount: 2, rowCount: 24, keptRows: 0, newRows: 24, batchDate: '20260912', batchFrom: '0001', batchTo: '0024', revision: ai.state.revision })),
        run: (payload) => ai.respond('run', payload, () => {
          ai.state = { ...ai.state, revision: ai.state.revision + 1, pendingFileCount: 0, pendingRowCount: 0, canExport: true };
          return { status: 'success', run: payload.remakeToken
            ? { id: 9, kind: 'remake', fxRate: payload.fxRate, ref: '20260912', batchDate: '20260912', rowCount: 21, batchFrom: '20260910-0001', batchTo: '20260912-0025' }
            : { id: 9, kind: 'run', fxRate: payload.fxRate, ref: '20260912', batchDate: '20260912', rowCount: 24, batchFrom: '20260912-0001', batchTo: '20260912-0024' }, state: ai.state };
        }),
        exportResult: () => ai.respond('exportResult', undefined, { status: 'success', filePath: '/fixture/result.xlsx', fileName: 'result.xlsx', rowCount: 24 }),
        listResults: (payload) => ai.respond('listResults', payload, () => ai.page(ai.resultHeaders, (n) => ['20260910-' + String(n).padStart(4, '0'), 'SELLER-' + n, '12.50', 'USD'], payload)),
        listLinks: (payload) => ai.respond('listLinks', payload, () => ai.page(ai.linkHeaders, (n) => ['PS-000001.csv', '店铺', 'SELLER-' + n, 'ST-' + n, 'SH-' + n, '1,000.00', 'Tester', '2026/9/5 5:32 AM', '000001', '80.00000000', '12.50', 'SELLER-' + n, '20260910' + String(n).padStart(4, '0') + '-000001'], payload)),
        listRawFiles: (payload) => ai.respond('listRawFiles', payload, () => ({ status: 'success', revision: ai.state.revision,
          rows: ai.files.filter((file) => !payload.query || file.fileName.includes(payload.query)) })),
        getRawFile: (payload) => ai.respond('getRawFile', payload, () => ({ status: 'success', file: ai.files.find((file) => file.id === payload.fileId),
          headers: ['0', 'StoreName', 'Amazon SellerID', 'StatementNumber', 'ShipmentNumber', '[PayableToMerchant (INR)]', 'ApprovedBy', 'Approved_On'],
          rows: [['1', '店铺', 'SELLER-1', 'ST-1', 'SH-1', '1000.5', 'Tester', 'Sep  5 2026  5:32AM']] })),
        saveRawFile: (payload) => ai.respond('saveRawFile', payload, { status: 'success', fileName: 'PS-000001.xlsx', rowCount: 21 }),
        deleteRawFile: (payload) => ai.respond('deleteRawFile', payload, () => {
          ai.files = ai.files.filter((file) => file.id !== payload.fileId);
          ai.state = { ...ai.state, revision: ai.state.revision + 1 };
          return { status: 'success', fileName: 'PS-000001.csv', deletedRawRows: 21, deletedLinkRows: 21, state: ai.state };
        }),
        deleteData: (payload) => ai.respond('deleteData', payload, () => {
          const raw = payload.section === 'raw';
          if (raw) ai.files = [];
          ai.state = { ...ai.state, revision: ai.state.revision + 1, linkRowCount: raw ? ai.state.linkRowCount : ai.state.linkRowCount - payload.expectedCount };
          return { status: 'success', deletedFiles: raw ? payload.expectedCount : 0, deletedRawRows: raw ? 24 : 0, deletedLinkRows: raw ? 21 : payload.expectedCount, state: ai.state };
        }),
        exportData: (payload) => ai.respond('exportData', payload, { status: 'success', fileName: 'export.xlsx', rowCount: 1200 }),
        prepareLinkImport: (payload) => ai.respond('prepareLinkImport', payload, () => ({ status: 'success', changed: true, importToken: 'link-1', fileName: '关联表.xlsx',
          scopeDate: (payload && payload.date) || '',
          summary: { currentRows: 1200, incomingRows: 1199, added: 1, modified: 2, removed: 2, unchanged: 1196, usdMismatch: 3 }, resultRowsBefore: 1200, resultRowsAfter: 1199 })),
        discardLinkImport: (token) => ai.respond('discardLinkImport', token, { status: 'success' }),
        commitLinkImport: (payload) => ai.respond('commitLinkImport', payload, () => ({ status: 'success', added: 1, modified: 2, removed: 2, state: ai.state }))
      };
      ai.count = (name) => ai.calls.filter((call) => call[0] === name).length;
      ai.last = (name) => ai.calls.filter((call) => call[0] === name).at(-1)?.[1];
      // 某次操作之后发出的第一个同名请求（index 取操作前的 ai.count）：换栏、重查的断言看它，不受之后的滚动续载影响。
      ai.nth = (name, index) => ai.calls.filter((call) => call[0] === name)[index]?.[1];
      ai.root = document.getElementById('modalRoot');
      ai.top = () => ai.root.lastElementChild;
      ai.title = () => ai.top()?.querySelector('.dialog-title')?.textContent || '';
      ai.text = () => (ai.top()?.textContent || '').replace(/\\s+/g, ' ').trim();
      ai.click = (action) => { const button = ai.top().querySelector('[data-action="' + action + '"]'); if (!button) throw new Error('缺少按钮 ' + action); button.click(); };
      ai.status = () => document.querySelector('#amazonInboundsStatusBox .status-box-text').textContent;
      ai.tone = () => document.getElementById('amazonInboundsStatusBox').dataset.tone;
      ai.disabled = () => ['Import', 'Run', 'Export', 'DataManager'].map((name) => document.getElementById('amazonInbounds' + name + 'Btn').disabled);
      ai.type = (value) => { const input = ai.top().querySelector('[data-field="fx-rate"]'); input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); };
      ai.settle = async () => { for (let index = 0; index < 6; index += 1) await ai.tick(); };
      ai.today = (() => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); })();
      void 0;`);
    await load('src/renderer-amazon-inbounds.js');
    await js(`ai.controller = window.__amazonInboundsController.createAmazonInboundsController({
      api: ai.api, panel: document.getElementById('fixtureAmazonPanel'), modalHost: window.__rendererModalHost }); void 0;`);
    if (enter) await js('ai.controller.enter().then(() => void 0)');
  }

  await test('Amazon Inbounds：导入全新文件后直接入库待制单；开始运行弹出置入汇率，【完成】后换成请确认汇率，【返回】保留输入', async () => {
    await setup();
    const result = await js(`(async () => {
      const out = { welcome: ai.status(), initial: ai.disabled() };
      await ai.controller.commands.import();
      out.afterImport = { status: ai.status(), tone: ai.tone(), commit: ai.last('commitImport'), disabled: ai.disabled(), dialogs: ai.root.children.length };
      const running = ai.controller.commands.run();
      await ai.settle();
      out.inputTitle = ai.title();
      out.summary = ai.top().querySelector('.amazon-inbounds-fx-summary').textContent;
      out.note = ai.top().querySelector('.amazon-inbounds-fx-note').textContent;
      out.tips = ai.top().querySelector('[data-role="step-confirm"] .title-tips').dataset.floatingTips;
      out.label = ai.top().querySelector('.amazon-inbounds-fx-field span').textContent;
      out.inputButtons = [...ai.top().querySelectorAll('[data-role="step-input"] button')].map((button) => button.textContent);
      out.busy = ai.disabled();
      ai.click('done');
      out.emptyError = ai.top().querySelector('[data-role="error"]').textContent;
      ai.type('94.5983291234');
      out.errorHiddenOnInput = ai.top().querySelector('[data-role="error"]').hidden;
      ai.click('done');
      out.decimalError = ai.top().querySelector('[data-role="error"]').textContent;
      // 与主进程同一条规则：超过 15 位有效数字在【完成】这一步就指出来，停在输入页。
      ai.type('12345678.12345678');
      ai.click('done');
      out.precisionError = { text: ai.top().querySelector('[data-role="error"]').textContent, title: ai.title() };
      ai.type(' 94.598329 ');
      ai.click('done');
      out.confirmTitle = ai.title();
      out.confirmLabel = ai.top().getAttribute('aria-label') || ai.top().querySelector('[role="dialog"]').getAttribute('aria-label');
      out.confirmText = ai.top().querySelector('.amazon-inbounds-fx-confirm').textContent;
      out.confirmButtons = [...ai.top().querySelectorAll('[data-role="step-confirm"] button')].map((button) => button.textContent);
      out.inputStepHidden = ai.top().querySelector('[data-role="step-input"]').hidden;
      ai.click('back');
      out.backTitle = ai.title();
      out.keptInput = ai.top().querySelector('[data-field="fx-rate"]').value;
      out.runBeforeConfirm = ai.count('run');
      ai.click('done');
      ai.click('confirm');
      await running;
      out.run = ai.last('run');
      out.done = { status: ai.status(), tone: ai.tone(), disabled: ai.disabled(), dialogs: ai.root.children.length };
      await ai.controller.commands.export();
      out.exported = ai.status();
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.welcome, '欢迎使用小助手');
    assert.deepEqual(result.initial, [false, false, true, false]);
    assert.deepEqual(result.afterImport, {
      status: '已导入 2 个文件，共 24 行，待制单。请点击【开始运行】', tone: 'success', commit: { importToken: 'import-1' },
      disabled: [false, false, true, false], dialogs: 0
    });
    assert.equal(result.inputTitle, '置入汇率');
    assert.equal(result.summary, '本次制单 2 个文件，共 24 行，payment_id 20260912-0001 - 20260912-0024');
    assert.equal(result.note, '确认后按此汇率换算：USD = INR ÷ 汇率，四舍五入到分。');
    assert.equal(result.tips, RUN_TIPS);
    assert.equal(result.label, 'INR/USD =');
    assert.deepEqual(result.inputButtons, ['完成', '取消']);
    assert.deepEqual(result.busy, [true, true, true, true]);
    assert.equal(result.emptyError, '请输入汇率');
    assert.equal(result.errorHiddenOnInput, true);
    assert.equal(result.decimalError, '汇率最多 8 位小数');
    assert.deepEqual(result.precisionError, { text: '汇率最多 15 位有效数字', title: '置入汇率' });
    assert.equal(result.confirmTitle, '请确认汇率');
    assert.equal(result.confirmLabel, '请确认汇率');
    assert.equal(result.confirmText, 'INR/USD = 94.598329');
    assert.deepEqual(result.confirmButtons, ['确认', '返回']);
    assert.equal(result.inputStepHidden, true);
    assert.equal(result.backTitle, '置入汇率');
    assert.equal(result.keptInput, ' 94.598329 ');
    assert.equal(result.runBeforeConfirm, 0);
    assert.deepEqual(result.run, { fxRate: '94.598329', expectedRevision: 4, expectedBatchDate: '20260912' });
    assert.deepEqual(result.done, {
      status: '制单完成：24 行，payment_id 20260912-0001 - 20260912-0024。可点击【导出文件】', tone: 'success',
      disabled: [false, false, false, false], dialogs: 0
    });
    assert.equal(result.exported, '已导出本批结果表 24 行：result.xlsx');
    assert.deepEqual(result.errors, []);
  });

  await test('Amazon Inbounds：全部一致时询问是否重新制单，确认后弹出重新置入汇率；取消或关闭时放弃预检', async () => {
    await setup();
    const result = await js(`(async () => {
      const out = {};
      ai.results.prepareImport = { status: 'success', kind: 'remake', remakeToken: 'remake-1', fileCount: 1, rowCount: 21, files: [] };
      const cancelled = ai.controller.commands.import();
      await ai.settle();
      out.askTitle = ai.title();
      out.askText = ai.text();
      out.askButtons = [...ai.top().querySelectorAll('.dialog-actions button')].map((button) => button.textContent);
      ai.click('cancel');
      await cancelled;
      out.cancelled = { discard: ai.last('discardImport'), preflight: ai.count('preflightRun'), status: ai.status() };

      const remaking = ai.controller.commands.import();
      await ai.settle();
      ai.click('confirm');
      await ai.settle();
      out.fxTitle = ai.title();
      out.fxSummary = ai.top().querySelector('.amazon-inbounds-fx-summary').textContent;
      out.fxNote = ai.top().querySelector('.amazon-inbounds-fx-note').textContent;
      out.fxTips = ai.top().querySelector('[data-role="step-confirm"] .title-tips').dataset.floatingTips;
      out.preflight = ai.last('preflightRun');
      ai.type('100');
      ai.click('done');
      out.confirmTitle = ai.title();
      ai.click('confirm');
      await remaking;
      out.run = ai.last('run');
      out.commit = ai.count('commitImport');
      out.status = ai.status();

      // 置入汇率时点【取消】：放弃重新制单的预检，不调用制单。
      const abandoned = ai.controller.commands.import();
      await ai.settle();
      ai.click('confirm');
      await ai.settle();
      ai.click('cancel');
      await abandoned;
      out.abandoned = { discards: ai.count('discardImport'), runs: ai.count('run'), status: ai.status(), dialogs: ai.root.children.length };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.askTitle, '重新制单');
    assert.match(result.askText, /所选 1 个文件共 21 行，与之前导入的原始表完全一致。是否需要重新制单？/);
    assert.deepEqual(result.askButtons, ['确认', '取消']);
    assert.deepEqual(result.cancelled, { discard: 'remake-1', preflight: 0, status: '已取消重新制单' });
    assert.equal(result.fxTitle, '重新置入汇率');
    assert.match(result.askText, /重新制单按重新置入的汇率覆盖 FX Rate 和 USD，Batch #、Ref 与 payment_id 不变；已不在关联表里的行按今天的日期编新的 payment_id/);
    assert.equal(result.fxSummary, '重新制单 21 行：20 行沿用原 Ref 与 payment_id，1 行按今天的日期新编 payment_id 20260912-0025 - 20260912-0025');
    assert.equal(result.fxNote, '确认后按此汇率换算：USD = INR ÷ 汇率，四舍五入到分。');
    assert.equal(result.fxTips, REMAKE_TIPS);
    assert.deepEqual(result.preflight, { remakeToken: 'remake-1' });
    assert.equal(result.confirmTitle, '请确认汇率');
    assert.deepEqual(result.run, { fxRate: '100', expectedRevision: 3, expectedBatchDate: '20260912', remakeToken: 'remake-1' });
    assert.equal(result.commit, 0);
    // 沿用原日期的行与今天新编的行跨了日期：起止按 payment_id 写。
    assert.equal(result.status, '重新制单完成：21 行，payment_id 20260910-0001 - 20260912-0025。可点击【导出文件】');
    assert.deepEqual(result.abandoned, { discards: 2, runs: 1, status: '已取消重新制单', dialogs: 0 });
    assert.deepEqual(result.errors, []);
  });

  await test('Amazon Inbounds：混合数据阻断导入并列出明细；已导入未制单只提示；没有待制单时开始运行给出原因', async () => {
    await setup();
    const result = await js(`(async () => {
      const out = {};
      ai.results.prepareImport = [
        { status: 'failed', code: 'mixed', message: '本次导入的文件里同时有与之前导入的原始表一致和不一致的数据行，未导入任何文件',
          detailLines: ['a.csv：与之前导入的原始表一致 1 行，不一致 2 行'] },
        { status: 'success', kind: 'existing-pending', fileCount: 1, rowCount: 3, pendingRows: 3, files: [] },
        { status: 'cancelled' }
      ];
      await ai.controller.commands.import();
      out.mixed = { title: ai.title(), text: ai.text(), tone: ai.tone(), commit: ai.count('commitImport') };
      ai.click('confirm');
      await ai.controller.commands.import();
      out.pending = { title: ai.title(), status: ai.status(), tone: ai.tone(), commit: ai.count('commitImport') };
      ai.click('confirm');
      await ai.controller.commands.import();
      out.cancelled = { status: ai.status(), dialogs: ai.root.children.length };
      ai.results.preflightRun = { status: 'failed', code: 'nothing-pending', message: '没有待制单的原始表，请先导入文件', detailLines: [] };
      await ai.controller.commands.run();
      out.nothing = { title: ai.title(), status: ai.status(), runs: ai.count('run') };
      ai.click('confirm');
      ai.results.preflightRun = null;
      ai.results.run = { status: 'busy', message: '正在安装更新，请稍后再试' };
      const running = ai.controller.commands.run();
      await ai.settle();
      ai.type('80'); ai.click('done'); ai.click('confirm');
      await running;
      out.busy = { title: ai.title(), text: ai.text(), disabled: ai.disabled() };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.mixed.title, '导入失败');
    assert.match(result.mixed.text, /同时有与之前导入的原始表一致和不一致的数据行/);
    assert.match(result.mixed.text, /a\.csv：与之前导入的原始表一致 1 行，不一致 2 行/);
    assert.deepEqual([result.mixed.tone, result.mixed.commit], ['error', 0]);
    assert.equal(result.pending.title, '文件已导入');
    assert.match(result.pending.status, /其中 3 行尚未制单，无需重复导入，请直接点击【开始运行】/);
    assert.deepEqual([result.pending.tone, result.pending.commit], ['warning', 0]);
    assert.deepEqual(result.cancelled, { status: '已取消导入', dialogs: 0 });
    assert.deepEqual(result.nothing, { title: '无法开始运行', status: '无法开始运行：没有待制单的原始表，请先导入文件', runs: 0 });
    assert.equal(result.busy.title, '制单失败');
    assert.match(result.busy.text, /正在安装更新，请稍后再试/);
    assert.deepEqual(result.busy.disabled, [false, false, true, false]);
    assert.deepEqual(result.errors, []);
  });

  await test('Amazon Inbounds：写入进行中不能离开本模块；迟到的状态响应不覆盖新一次进入的页面；dispose 后入口不再响应', async () => {
    await setup({ hold: ['commitImport'] });
    const result = await js(`(async () => {
      const out = {};
      const importing = ai.controller.commands.import();
      await ai.settle();
      out.blocked = ai.controller.leave().status;
      ai.hold.commitImport.resolve();
      await importing;
      out.afterCommit = ai.status();
      out.left = ai.controller.leave().status;

      const first = ai.defer();
      const second = ai.defer();
      let reads = 0;
      ai.api.getState = () => (++reads === 1 ? first.promise : second.promise);
      const old = ai.controller.enter();
      ai.controller.leave();
      const latest = ai.controller.enter();
      second.resolve({ ...ai.state, canExport: true });
      out.latest = (await latest).status;
      first.resolve({ ...ai.state, canExport: false });
      out.old = (await old).status;
      out.exportDisabled = document.getElementById('amazonInboundsExportBtn').disabled;

      // 置入汇率弹窗开着时切走：弹窗随导航关闭，不调用制单。
      ai.api.getState = async () => ai.state;
      const running = ai.controller.commands.run();
      await ai.settle();
      out.fxOpen = ai.title();
      out.leftWithDialog = ai.controller.leave().status;
      await running;
      out.afterLeave = { dialogs: ai.root.children.length, runs: ai.count('run') };
      await ai.controller.enter();
      out.reentered = ai.disabled();

      ai.controller.commands.openDataManager();
      await ai.settle();
      out.managerOpen = ai.title();
      ai.controller.dispose();
      const before = ai.count('prepareImport');
      document.getElementById('amazonInboundsImportBtn').click();
      await ai.settle();
      out.disposed = { dialogs: ai.root.children.length, prepared: ai.count('prepareImport') - before, enter: (await ai.controller.enter()).status };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.blocked, 'blocked');
    assert.match(result.afterCommit, /^已导入 2 个文件/);
    assert.equal(result.left, 'left');
    assert.deepEqual([result.latest, result.old, result.exportDisabled], ['ready', 'stale', false]);
    assert.equal(result.fxOpen, '置入汇率');
    assert.equal(result.leftWithDialog, 'left');
    assert.deepEqual(result.afterLeave, { dialogs: 0, runs: 0 });
    assert.deepEqual(result.reentered, [false, false, true, false]);
    assert.equal(result.managerOpen, '数据管理');
    assert.deepEqual(result.disposed, { dialogs: 0, prepared: 0, enter: 'stale' });
    assert.deepEqual(result.errors, []);
  });

  await test('Amazon Inbounds 数据管理：左栏三项、日期框（默认今天、可清空，三栏各记各的）、胶囊查询框、滚动续载；【导入】只在关联表栏可用', async () => {
    await setup();
    const result = await js(`(async () => {
      const out = {};
      ai.controller.commands.openDataManager();
      await ai.settle();
      const dialog = ai.top().querySelector('[role="dialog"]');
      const q = (selector) => dialog.querySelector(selector);
      const heads = () => [...dialog.querySelectorAll('.amazon-inbounds-table thead th, .amazon-inbounds-raw-table thead th')].map((cell) => cell.textContent);
      const bodyRows = () => dialog.querySelectorAll('tbody tr').length;
      const section = async (name) => { q('[data-section="' + name + '"]').click(); await ai.settle(); };
      out.nav = [...dialog.querySelectorAll('[data-section]')].map((button) => button.textContent);
      out.footer = [...dialog.querySelectorAll('.amazon-inbounds-manager-footer button')].map((button) => button.textContent);
      out.footerLeft = [...q('.amazon-inbounds-manager-footer').children].findIndex((node) => node.classList.contains('amazon-inbounds-footer-spacer'));
      out.today = ai.today;
      out.search = { tag: q('[data-field="search"]').tagName, className: q('[data-field="search"]').className, month: !!q('select') };
      out.date = { type: q('[data-field="date"]').type, value: q('[data-field="date"]').value, clear: q('[data-action="clear-date"]').textContent,
        clearDisabled: q('[data-action="clear-date"]').disabled, beforeSearch: !!(q('[data-field="date"]').compareDocumentPosition(q('[data-field="search"]')) & Node.DOCUMENT_POSITION_FOLLOWING) };
      out.results = { title: q('[data-role="manager-title"]').textContent, heads: heads(), rows: bodyRows(), count: q('[data-role="count"]').textContent,
        request: ai.last('listResults'), importDisabled: q('[data-action="import-links"]').disabled, exportDisabled: q('[data-action="export"]').disabled };

      // 滚到底部续载下一页。
      const scroller = q('[data-role="scroller"]');
      scroller.style.height = '200px'; scroller.style.overflow = 'auto';
      scroller.scrollTop = scroller.scrollHeight;
      scroller.dispatchEvent(new Event('scroll'));
      await ai.settle();
      out.more = { rows: bodyRows(), request: ai.last('listResults'), count: q('[data-role="count"]').textContent };

      // 查询：回车立即查，带上查询词从第一页取。
      const search = q('[data-field="search"]');
      search.value = ' SELLER-1 ';
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await ai.settle();
      out.searched = { request: ai.last('listResults'), rows: bodyRows(), count: q('[data-role="count"]').textContent };

      await section('links');
      out.links = { title: q('[data-role="manager-title"]').textContent, heads: heads(), rows: bodyRows(), request: ai.last('listLinks'),
        importDisabled: q('[data-action="import-links"]').disabled, searchValue: q('[data-field="search"]').value,
        numberCells: [...dialog.querySelectorAll('tbody tr:first-child td.number')].map((cell) => cell.textContent),
        firstRow: [...dialog.querySelectorAll('tbody tr:first-child td')].map((cell) => cell.textContent).slice(8) };

      // 换日期：按新日期从第一页重取；【清空】后取全部日期，按钮随之不可用。
      const dateInput = q('[data-field="date"]');
      dateInput.value = '2026-09-10';
      dateInput.dispatchEvent(new Event('change', { bubbles: true }));
      await ai.settle();
      out.linksDated = { request: ai.last('listLinks'), clearDisabled: q('[data-action="clear-date"]').disabled };
      q('[data-action="clear-date"]').click();
      await ai.settle();
      out.linksCleared = { request: ai.last('listLinks'), value: dateInput.value, clearDisabled: q('[data-action="clear-date"]').disabled,
        exportTitle: q('[data-action="export"]').title };
      // 输入查询词、防抖还没到就改日期：查询词一起生效，防抖到点后也不再重取。
      search.value = 'PS-';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      dateInput.value = '2026-09-11';
      dateInput.dispatchEvent(new Event('change', { bubbles: true }));
      await ai.settle();
      const typedRequests = ai.count('listLinks');
      await new Promise((resolve) => setTimeout(resolve, 300));
      await ai.settle();
      out.linksTypedThenDated = { request: ai.last('listLinks'), searchValue: search.value, extra: ai.count('listLinks') - typedRequests };
      // 日期只删掉一段（值为空、badInput）：不当成【清空】，不重取，导出与导入都先拦下。
      //   模拟原生日期框：填了一半时 badInput 为真，程序给 value 赋值（包括空串）会清掉填了一半的内容。
      let partial = false;
      const nativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      Object.defineProperty(dateInput, 'validity', { get: () => ({ badInput: partial }), configurable: true });
      Object.defineProperty(dateInput, 'value', {
        get() { return nativeValue.get.call(this); },
        set(next) { partial = false; nativeValue.set.call(this, next); },
        configurable: true
      });
      const listsBeforePartial = ai.count('listLinks');
      nativeValue.set.call(dateInput, '');
      partial = true;
      dateInput.dispatchEvent(new Event('change', { bubbles: true }));
      await ai.settle();
      q('[data-action="export"]').click();
      await ai.settle();
      const exportMessage = { title: ai.title(), text: ai.text() };
      ai.click('confirm');
      await ai.settle();
      q('[data-action="import-links"]').click();
      await ai.settle();
      out.partialDate = { reloads: ai.count('listLinks') - listsBeforePartial, exportMessage, importTitle: ai.title(),
        exports: ai.count('exportData'), imports: ai.count('prepareLinkImport') };
      ai.click('confirm');
      await ai.settle();
      // 按提示点【清空】：控件里那一半被清掉，按全部日期重取。
      const clearEnabledWhilePartial = !q('[data-action="clear-date"]').disabled;
      q('[data-action="clear-date"]').click();
      await ai.settle();
      out.partialCleared = { clearEnabledWhilePartial, partial, request: ai.last('listLinks'), clearDisabled: q('[data-action="clear-date"]').disabled };
      // 从已清空开始填了一半：【清空】可用，点了只清控件、不重取。
      partial = true;
      dateInput.dispatchEvent(new KeyboardEvent('keyup', { key: '2', bubbles: true }));
      const enabledAfterTyping = !q('[data-action="clear-date"]').disabled;
      const listsBeforeSecondClear = ai.count('listLinks');
      q('[data-action="clear-date"]').click();
      await ai.settle();
      out.partialFromEmpty = { enabledAfterTyping, partial, reloads: ai.count('listLinks') - listsBeforeSecondClear,
        clearDisabled: q('[data-action="clear-date"]').disabled };
      delete dateInput.validity;
      delete dateInput.value;
      search.value = '';
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await ai.settle();
      q('[data-action="clear-date"]').click();
      await ai.settle();

      const staleScroller = q('[data-role="scroller"]');
      await section('raw');
      out.raw = { title: q('[data-role="manager-title"]').textContent, heads: heads(), count: q('[data-role="count"]').textContent,
        request: ai.last('listRawFiles'), dateValue: q('[data-field="date"]').value, dateTitle: q('[data-field="date"]').title,
        rows: [...dialog.querySelectorAll('tbody tr')].map((row) => [...row.cells].slice(0, 3).map((cell) => cell.textContent.trim())),
        actions: [...dialog.querySelectorAll('tbody tr:first-child .amazon-inbounds-row-actions button')].map((button) => button.textContent),
        importDisabled: q('[data-action="import-links"]').disabled };
      const linksBefore = ai.count('listLinks');
      await section('links');
      // 换栏前那个滚动区已被替换：补发到它上面的滚动事件不按当前栏续载。
      const linksAfterSwitch = ai.count('listLinks');
      staleScroller.dispatchEvent(new Event('scroll'));
      await ai.settle();
      out.backToLinks = { dateValue: q('[data-field="date"]').value, request: ai.nth('listLinks', linksBefore),
        staleLoads: ai.count('listLinks') - linksAfterSwitch };
      const resultsBefore = ai.count('listResults');
      await section('results');
      out.backToResults = { searchValue: q('[data-field="search"]').value, dateValue: q('[data-field="date"]').value,
        request: ai.nth('listResults', resultsBefore) };
      q('[data-action="return"]').click();
      await ai.settle();
      out.closed = { dialogs: ai.root.children.length, stateReads: ai.count('getState') };
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.deepEqual(result.nav, ['结果表', '原始表', '关联表']);
    assert.deepEqual(result.footer, ['删除', '导入', '导出', '返回']);
    assert.equal(result.footerLeft, 0);
    const today = result.today;
    assert.match(today, /^\d{4}-\d{2}-\d{2}$/);
    assert.deepEqual(result.search, { tag: 'INPUT', className: 'amazon-inbounds-search', month: false });
    assert.deepEqual(result.date, { type: 'date', value: today, clear: '清空', clearDisabled: false, beforeSearch: true });
    assert.deepEqual(result.results, {
      title: '结果表', heads: ['payment_id', 'shop/merchant/seller_id', 'amount', 'currency'], rows: 500, count: '共 1200 行，已显示 500 行',
      request: { query: '', date: today, offset: 0, limit: 500 }, importDisabled: true, exportDisabled: false
    });
    assert.deepEqual(result.more, { rows: 1000, request: { query: '', date: today, offset: 500, limit: 500 }, count: '共 1200 行，已显示 1000 行' });
    assert.deepEqual(result.searched, { request: { query: 'SELLER-1', date: today, offset: 0, limit: 500 }, rows: 2, count: '共 2 行' });
    assert.equal(result.links.title, '关联表');
    assert.deepEqual(result.links.heads, ['File Name', 'StoreName', 'Amazon SellerID', 'StatementNumber', 'ShipmentNumber',
      '[PayableToMerchant (INR)]', 'ApprovedBy', 'Approved_On', 'Batch #', 'FX Rate', 'USD', 'Seller ID', 'Ref']);
    assert.deepEqual([result.links.rows, result.links.request, result.links.importDisabled, result.links.searchValue],
      [500, { query: '', date: today, offset: 0, limit: 500 }, false, '']);
    assert.deepEqual(result.links.numberCells, ['1,000.00', '80.00000000', '12.50']);
    assert.deepEqual(result.links.firstRow, ['000001', '80.00000000', '12.50', 'SELLER-1', '202609100001-000001']);
    assert.deepEqual(result.linksDated, { request: { query: '', date: '2026-09-10', offset: 0, limit: 500 }, clearDisabled: false });
    assert.deepEqual(result.linksCleared, { request: { query: '', date: '', offset: 0, limit: 500 }, value: '', clearDisabled: true, exportTitle: '日期已清空，导出全部数据' });
    assert.deepEqual(result.linksTypedThenDated, { request: { query: 'PS-', date: '2026-09-11', offset: 0, limit: 500 }, searchValue: 'PS-', extra: 0 });
    assert.deepEqual(result.partialDate, {
      reloads: 0, exportMessage: { title: '日期未填完整', text: result.partialDate.exportMessage.text }, importTitle: '日期未填完整', exports: 0, imports: 0
    });
    assert.match(result.partialDate.exportMessage.text, /请点【清空】/);
    assert.deepEqual(result.partialCleared, {
      clearEnabledWhilePartial: true, partial: false, request: { query: 'PS-', date: '', offset: 0, limit: 500 }, clearDisabled: true
    });
    assert.deepEqual(result.partialFromEmpty, { enabledAfterTyping: true, partial: false, reloads: 0, clearDisabled: true });
    assert.deepEqual(result.raw, {
      title: '原始表', heads: ['文件名', '导入时间', '处理状态', '操作'], count: '共 2 个文件',
      request: { query: '', date: today }, dateValue: today, dateTitle: '按导入日期筛选',
      rows: [['PS-000002.xlsx', '2026-09-11 08:00:00', '待制单'], ['PS-000001.csv', '2026-09-10 09:00:00', '已制单']],
      actions: ['查看', '另存为', '删除'], importDisabled: true
    });
    assert.deepEqual(result.backToLinks, { dateValue: '', request: { query: '', date: '', offset: 0, limit: 500 }, staleLoads: 0 });
    assert.deepEqual(result.backToResults, { searchValue: 'SELLER-1', dateValue: today, request: { query: 'SELLER-1', date: today, offset: 0, limit: 500 } });
    assert.equal(result.closed.dialogs, 0);
    assert.ok(result.closed.stateReads >= 2, '关闭数据管理后重读主面板状态');
    assert.deepEqual(result.errors, []);
  });

  await test('Amazon Inbounds 数据管理：原始表查看 / 另存为 / 删除（确认里写明一并删除的关联表行数）；原始表导出所选导入日期的数据，不再弹日期区间', async () => {
    await setup();
    const result = await js(`(async () => {
      const out = {};
      ai.controller.commands.openDataManager({ initialSection: 'raw' });
      await ai.settle();
      const manager = ai.top().querySelector('[role="dialog"]');
      const rowButton = (fileId, action) => manager.querySelector('[data-raw-action="' + action + '"][data-file-id="' + fileId + '"]');
      // 主进程拒绝这次读取（不是返回失败结果）时也要给出原因。
      const readRawFile = ai.api.getRawFile;
      ai.api.getRawFile = () => Promise.reject(new Error('等待资源超时'));
      rowButton(1, 'view').click();
      await ai.settle();
      out.viewRejected = { title: ai.title(), text: ai.text(), stack: ai.root.children.length };
      ai.click('confirm');
      await ai.settle();
      ai.api.getRawFile = readRawFile;

      rowButton(1, 'view').click();
      await ai.settle();
      out.viewNote = ai.top().querySelector('.amazon-inbounds-view-note').textContent;
      out.view = { title: ai.title(), request: ai.last('getRawFile'), heads: [...ai.top().querySelectorAll('thead th')].map((cell) => cell.textContent),
        cells: [...ai.top().querySelectorAll('tbody tr:first-child td')].map((cell) => cell.textContent), stack: ai.root.children.length };
      ai.click('return');
      await ai.settle();

      rowButton(1, 'save').click();
      await ai.settle();
      out.saved = { request: ai.last('saveRawFile'), title: ai.title(), text: ai.text() };
      ai.click('confirm');
      await ai.settle();

      rowButton(1, 'delete').click();
      await ai.settle();
      out.deleteAsk = { title: ai.title(), text: ai.text(), buttons: [...ai.top().querySelectorAll('.dialog-actions button')].map((button) => button.textContent),
        returnDisabled: manager.querySelector('[data-action="return"]').disabled };
      ai.click('cancel');
      await ai.settle();
      out.deleteCancelled = ai.count('deleteRawFile');
      rowButton(1, 'delete').click();
      await ai.settle();
      ai.click('confirm');
      await ai.settle();
      out.deleted = { request: ai.last('deleteRawFile'), title: ai.title(), text: ai.text() };
      ai.click('confirm');
      await ai.settle();
      out.afterDelete = { files: [...manager.querySelectorAll('tbody tr td:first-child')].map((cell) => cell.textContent), lists: ai.count('listRawFiles') };

      manager.querySelector('[data-action="export"]').click();
      await ai.settle();
      out.exported = { request: ai.last('exportData'), title: ai.title(), text: ai.text(), dateDialog: !!ai.root.querySelector('[data-field="start"]') };
      ai.click('confirm');
      await ai.settle();
      // 日期清空后导出全部。
      manager.querySelector('[data-action="clear-date"]').click();
      await ai.settle();
      manager.querySelector('[data-action="export"]').click();
      await ai.settle();
      out.exportedAll = { request: ai.last('exportData'), text: ai.text(), emptyText: manager.querySelector('.amazon-inbounds-empty')?.textContent || '' };
      ai.click('confirm');
      await ai.settle();
      out.afterExport = { exported: ai.count('exportData'), top: ai.title() };
      out.today = ai.today;
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.equal(result.viewRejected.title, '无法查看');
    assert.match(result.viewRejected.text, /等待资源超时/);
    assert.equal(result.viewRejected.stack, 2);
    // 主进程只送来前若干行（这里 1 行），总行数按文件记录的 21 行显示。
    assert.equal(result.viewNote, '共 21 行，这里显示前 1 行；完整内容请用【另存为】查看。');
    assert.equal(result.view.title, 'PS-000001.csv');
    assert.deepEqual(result.view.request, { fileId: 1 });
    assert.deepEqual(result.view.heads, ['0', 'StoreName', 'Amazon SellerID', 'StatementNumber', 'ShipmentNumber', '[PayableToMerchant (INR)]', 'ApprovedBy', 'Approved_On']);
    assert.deepEqual(result.view.cells, ['1', '店铺', 'SELLER-1', 'ST-1', 'SH-1', '1000.5', 'Tester', 'Sep  5 2026  5:32AM']);
    assert.equal(result.view.stack, 2);
    assert.deepEqual(result.saved.request, { fileId: 1 });
    assert.equal(result.saved.title, '另存为完成');
    assert.match(result.saved.text, /已保存 21 行：PS-000001\.xlsx/);
    assert.equal(result.deleteAsk.title, '删除原始表');
    assert.match(result.deleteAsk.text, /确认删除原始表「PS-000001\.csv」（21 行）？/);
    assert.match(result.deleteAsk.text, /由它制单生成的 21 行关联表数据会一并删除，结果表随之减少 21 行/);
    assert.match(result.deleteAsk.text, /删除后不可恢复/);
    assert.deepEqual(result.deleteAsk.buttons, ['删除', '取消']);
    assert.equal(result.deleteAsk.returnDisabled, true);
    assert.equal(result.deleteCancelled, 0);
    assert.deepEqual(result.deleted.request, { fileId: 1, expectedRevision: 3 });
    assert.equal(result.deleted.title, '删除完成');
    assert.match(result.deleted.text, /已删除原始表「PS-000001\.csv」21 行，一并删除关联表 21 行/);
    assert.deepEqual(result.afterDelete.files, ['PS-000002.xlsx']);
    assert.ok(result.afterDelete.lists >= 2);
    assert.deepEqual(result.exported.request, { section: 'raw', date: result.today });
    assert.equal(result.exported.title, '导出完成');
    assert.equal(result.exported.dateDialog, false);
    assert.match(result.exported.text, new RegExp(`已导出原始表（${result.today}） 1200 行：export\\.xlsx`));
    assert.deepEqual(result.exportedAll.request, { section: 'raw', date: '' });
    assert.match(result.exportedAll.text, /已导出原始表全量 1200 行/);
    assert.deepEqual(result.afterExport, { exported: 2, top: '数据管理' });
    assert.deepEqual(result.errors, []);
  });

  await test('Amazon Inbounds 数据管理：结果表 / 关联表导出所选日期；关联表【导入】按所选日期限定替换范围，先出确认页，取消放弃预检，确认后刷新并同步结果表', async () => {
    await setup();
    const result = await js(`(async () => {
      const out = {};
      ai.controller.commands.openDataManager();
      await ai.settle();
      const manager = ai.top().querySelector('[role="dialog"]');
      manager.querySelector('[data-action="export"]').click();
      await ai.settle();
      out.resultExport = { request: ai.last('exportData'), text: ai.text() };
      ai.click('confirm');
      manager.querySelector('[data-section="links"]').click();
      await ai.settle();
      manager.querySelector('[data-action="export"]').click();
      await ai.settle();
      out.linkExport = { request: ai.last('exportData'), text: ai.text() };
      ai.click('confirm');
      await ai.settle();

      manager.querySelector('[data-action="import-links"]').click();
      await ai.settle();
      out.confirmPage = { title: ai.title(), text: ai.text(), request: ai.last('prepareLinkImport'), buttons: [...ai.top().querySelectorAll('.dialog-actions button')].map((button) => button.textContent),
        committed: ai.count('commitLinkImport'), sectionLocked: manager.querySelector('[data-action="return"]').disabled };
      manager.querySelector('[data-section="results"]').click();
      out.sectionWhileBusy = manager.querySelector('[data-role="manager-title"]').textContent;
      ai.click('cancel');
      await ai.settle();
      out.cancelled = { discard: ai.last('discardLinkImport'), committed: ai.count('commitLinkImport') };

      const listsBefore = ai.count('listLinks');
      manager.querySelector('[data-action="import-links"]').click();
      await ai.settle();
      ai.click('confirm');
      await ai.settle();
      out.committed = { request: ai.last('commitLinkImport'), title: ai.title(), text: ai.text(), reloaded: ai.count('listLinks') - listsBefore };
      ai.click('confirm');
      await ai.settle();

      // 日期清空后导入：整表替换，确认页写明全部日期。
      manager.querySelector('[data-action="clear-date"]').click();
      await ai.settle();
      manager.querySelector('[data-action="import-links"]').click();
      await ai.settle();
      out.wholeTable = { request: ai.last('prepareLinkImport'), text: ai.text() };
      ai.click('cancel');
      await ai.settle();

      ai.results.prepareLinkImport = [
        { status: 'success', changed: false, fileName: '关联表.xlsx', summary: { unchanged: 1200 } },
        { status: 'failed', message: '关联表校验未通过：关联表.xlsx', detailLines: ['第 2 行：StoreName 为空'] },
        { status: 'cancelled' }
      ];
      manager.querySelector('[data-action="import-links"]').click();
      await ai.settle();
      out.unchanged = { title: ai.title(), text: ai.text() };
      ai.click('confirm');
      await ai.settle();
      manager.querySelector('[data-action="import-links"]').click();
      await ai.settle();
      out.invalid = { title: ai.title(), text: ai.text(), committed: ai.count('commitLinkImport') };
      ai.click('confirm');
      await ai.settle();
      manager.querySelector('[data-action="import-links"]').click();
      await ai.settle();
      out.pickCancelled = { top: ai.title(), importDisabled: manager.querySelector('[data-action="import-links"]').disabled };
      out.today = ai.today;
      out.errors = window.__testErrors;
      return out;
    })()`);
    const today = result.today;
    assert.deepEqual(result.resultExport.request, { section: 'results', date: today });
    assert.ok(result.resultExport.text.includes(`已导出结果表（${today}） 1200 行：export.xlsx`));
    assert.deepEqual(result.linkExport.request, { section: 'links', date: today });
    assert.ok(result.linkExport.text.includes(`已导出关联表（${today}） 1200 行`));
    assert.equal(result.confirmPage.title, '确认导入关联表');
    assert.deepEqual(result.confirmPage.request, { date: today });
    assert.ok(result.confirmPage.text.includes(`用「关联表.xlsx」替换 ${today} 的关联表（其他日期不变）`));
    assert.match(result.confirmPage.text, /新增 1 行，修改 2 行，删除 2 行，不变 1196 行/);
    assert.ok(result.confirmPage.text.includes(`${today} 的关联表与结果表：1200 行 → 1199 行`));
    assert.deepEqual(result.wholeTable.request, { date: '' });
    assert.match(result.wholeTable.text, /用「关联表\.xlsx」替换整张关联表（全部日期）/);
    assert.match(result.wholeTable.text, /新增 1 行，修改 2 行，删除 2 行，不变 1196 行 关联表与结果表：1200 行 → 1199 行/);
    assert.match(result.confirmPage.text, /有 3 行的 USD 与 INR ÷ FX Rate 的计算结果不一致，将按文件里的值保存/);
    assert.deepEqual(result.confirmPage.buttons, ['确认', '取消']);
    assert.deepEqual([result.confirmPage.committed, result.confirmPage.sectionLocked, result.sectionWhileBusy], [0, true, '关联表']);
    assert.deepEqual(result.cancelled, { discard: 'link-1', committed: 0 });
    assert.deepEqual(result.committed.request, { importToken: 'link-1' });
    assert.equal(result.committed.title, '导入完成');
    assert.match(result.committed.text, /新增 1 行，修改 2 行，删除 2 行；结果表已同步/);
    assert.equal(result.committed.reloaded, 1);
    assert.equal(result.unchanged.title, '没有变化');
    assert.match(result.unchanged.text, /与现有关联表完全一致（1200 行），无需导入/);
    assert.equal(result.invalid.title, '导入失败');
    assert.match(result.invalid.text, /第 2 行：StoreName 为空/);
    assert.equal(result.invalid.committed, 1);
    assert.deepEqual(result.pickCancelled, { top: '数据管理', importDisabled: false });
    assert.deepEqual(result.errors, []);
  });

  await test('Amazon Inbounds 数据管理【删除】：删当前栏列出的全部数据；列表空、读取中、日期没填完整、查询词还没生效时不可用；先确认（默认停在取消），数据变过时刷新', async () => {
    await setup();
    const result = await js(`(async () => {
      const out = { today: ai.today };
      ai.controller.commands.openDataManager();
      ai.hold.listResults = ai.defer();
      const manager = ai.top();
      const q = (selector) => manager.querySelector(selector);
      const disabled = () => q('[data-action="delete-listed"]').disabled;
      out.loading = disabled();
      ai.hold.listResults.resolve(); delete ai.hold.listResults;
      await ai.settle();
      out.loaded = [disabled(), q('[data-action="delete-listed"]').title, q('[data-action="delete-listed"]').className];

      // 滚动续载期间不可用，读完、失败后都恢复。
      const scroller = q('[data-role="scroller"]');
      scroller.style.height = '200px'; scroller.style.overflow = 'auto';
      const loadMore = async (reply) => {
        const gate = ai.hold.listResults = ai.defer();
        if (reply) ai.results.listResults = [reply];
        const before = ai.count('listResults');
        scroller.scrollTop = scroller.scrollHeight; scroller.dispatchEvent(new Event('scroll')); await ai.settle();
        const during = disabled();
        delete ai.hold.listResults; gate.resolve(); await ai.settle();
        return [ai.count('listResults') - before, during, disabled()];
      };
      out.loadingMore = [await loadMore({ status: 'failed', message: '读取失败' }), q('[data-role="count"]').textContent, await loadMore()];

      // 查询词输入后、生效前不可用；回车生效后按它的结果删。
      const search = q('[data-field="search"]');
      search.value = 'SELLER-1';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      out.typing = disabled();
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await ai.settle();
      out.searched = disabled();
      // 日期只删掉一段时不可用。
      const dateInput = q('[data-field="date"]');
      Object.defineProperty(dateInput, 'validity', { get: () => ({ badInput: true }), configurable: true });
      dateInput.dispatchEvent(new Event('input', { bubbles: true }));
      out.partialDate = disabled();
      delete dateInput.validity;
      dateInput.dispatchEvent(new Event('input', { bubbles: true }));

      q('[data-action="delete-listed"]').click(); await ai.settle();
      out.ask = { title: ai.title(), text: ai.text(), focus: document.activeElement?.dataset.action, buttons: [...ai.top().querySelectorAll('.dialog-actions button')].map((button) => button.textContent) };
      ai.click('cancel'); await ai.settle();
      out.cancelled = [ai.count('deleteData'), disabled()];
      q('[data-action="delete-listed"]').click(); await ai.settle();
      ai.click('confirm'); await ai.settle();
      out.done = { request: ai.last('deleteData'), title: ai.title(), text: ai.text() };
      ai.click('confirm'); await ai.settle();

      // 清空日期与查询词：写明全部日期，条数是全部行，不是已经加载的那一页。
      q('[data-section="links"]').click(); await ai.settle();
      q('[data-action="clear-date"]').click(); await ai.settle();
      out.linksShown = q('[data-role="count"]').textContent;
      ai.results.deleteData = [{ status: 'failed', message: '数据已发生变化，请刷新列表后重试', code: 'state-changed' }];
      const lists = ai.count('listLinks');
      q('[data-action="delete-listed"]').click(); await ai.settle();
      out.askAll = ai.text();
      ai.click('confirm'); await ai.settle();
      out.stale = { request: ai.last('deleteData'), title: ai.title(), text: ai.text(), reloaded: ai.count('listLinks') - lists };
      ai.click('confirm'); await ai.settle();

      q('[data-section="raw"]').click(); await ai.settle();
      q('[data-action="delete-listed"]').click(); await ai.settle();
      out.askRaw = ai.text();
      ai.click('confirm'); await ai.settle();
      out.raw = { request: ai.last('deleteData'), text: ai.text() };
      ai.click('confirm'); await ai.settle();
      out.empty = [q('.amazon-inbounds-empty').textContent, disabled()];
      out.errors = window.__testErrors;
      return out;
    })()`);
    assert.deepEqual(result.loaded, [false, '删除所选日期、查询条件下的全部数据', 'danger-btn small']);
    assert.deepEqual(result.loadingMore, [[1, true, false], '续载失败：读取失败', [1, true, false]]);
    assert.deepEqual([result.loading, result.typing, result.searched, result.partialDate], [true, true, false, true]);
    assert.equal(result.ask.title, '删除结果表');
    assert.ok(result.ask.text.includes(`确认删除列出的 2 行结果表数据？ 制单日期：${result.today} 查询条件：SELLER-1 结果表与关联表是同一批数据，两栏都减少 2 行。`), result.ask.text);
    assert.match(result.ask.text, /原始表保留，处理状态仍为「已制单」；重新导入同一份原始表可以重新制单。 删除当天的数据后再制单，会接着剩下的最大序号编号，删掉的 payment_id 可能再次使用。 删除后不可恢复。/);
    assert.deepEqual([result.ask.focus, result.ask.buttons], ['cancel', ['删除', '取消']]);
    assert.deepEqual(result.cancelled, [0, false]);
    assert.deepEqual(result.done.request, { section: 'results', date: result.today, query: 'SELLER-1', expectedCount: 2, expectedRevision: 3 });
    assert.deepEqual([result.done.title, /已删除 2 行，结果表与关联表已同步/.test(result.done.text)], ['删除完成', true]);
    assert.equal(result.linksShown, '共 1198 行，已显示 500 行');
    assert.match(result.askAll, /确认删除列出的 1198 行关联表数据？ 制单日期：全部日期 结果表与关联表/);
    assert.deepEqual(result.stale.request, { section: 'links', date: '', query: '', expectedCount: 1198, expectedRevision: 4 });
    assert.deepEqual([result.stale.title, result.stale.reloaded], ['删除失败', 1]);
    assert.ok(result.askRaw.includes(`确认删除列出的 2 个原始表文件（共 24 行）？ 导入日期：${result.today} 由它们制单生成的 21 行关联表数据会一并删除，结果表随之减少 21 行。`), result.askRaw);
    assert.deepEqual(result.raw.request, { section: 'raw', date: result.today, query: '', expectedCount: 2, expectedRevision: 4 });
    assert.match(result.raw.text, /已删除 2 个原始表文件共 24 行，一并删除关联表 21 行/);
    assert.deepEqual(result.empty, [`${result.today} 没有导入的原始表`, true]);
    assert.deepEqual(result.errors, []);
  });

  for (const theme of ['light', 'dark']) await test(`Amazon Inbounds：请确认汇率的编号规则在 Tips 里悬停显示（${theme}）`, async () => {
    await setup({ layout: { width: 1240, height: 860, theme } });
    await js(`(async () => { await ai.controller.commands.import(); ai.controller.commands.run(); await ai.settle(); ai.type('94.598329'); ai.click('done'); })().then(() => void 0)`);
    await tipsCheck.checkLabelTips(`ai.top().querySelector('[data-role="step-confirm"]')`,
      [['本次制单 2 个文件，共 24 行，payment_id 20260912-0001 - 20260912-0024', RUN_TIPS]], { evidence: `amazon-fx-confirm-${theme}` });
  });
};
