'use strict';

// 真实工具箱工厂与宿主，API 使用可控替身，不读取或导出真实业务文件。
async function runBrowserCase(caseIndex) {
  const { createModalHost } = window.__modalHost;
  const { createModalBridge } = window.__modalBridge;
  const { createToolboxDialogs } = window.__toolboxDialogs;
  const passed = [];
  const assert = (condition, label) => { if (!condition) throw new Error(label); };
  const equal = (a, b, label) => assert(JSON.stringify(a) === JSON.stringify(b), `${label}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { resolve, promise }; };
  const click = (element) => element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  const change = (element, value) => { element.checked = value; element.dispatchEvent(new Event('change', { bubbles: true })); };
  const input = (element, value) => { element.value = value; element.dispatchEvent(new Event('input', { bubbles: true })); };
  const query = (element, selector) => { const found = element.querySelector(selector); assert(found, `缺少 ${selector}`); return found; };
  const readResult = (extra = {}) => ({ status: 'success', sourceFilePath: '/fixture/source.xlsx', splitReadToken: 'original-token',
    headers: ['Currency', 'Account'], valuesByField: { Currency: ['USD', 'EUR'], Account: ['A', 'B'] }, dataRowCount: 23, maxRowSplitFiles: 1000, ...extra });

  function setup(overrides = {}) {
    const root = document.createElement('div'); document.body.appendChild(root);
    const errors = [];
    const calls = { read: 0, exports: [], merge: 0, alerts: [] };
    const host = createModalHost({ root, document, reportError: (error) => errors.push(String(error)) });
    const bridge = createModalBridge({ host });
    const api = {
      merge: async () => { calls.merge += 1; return { status: 'cancelled' }; },
      splitRead: async () => { calls.read += 1; return readResult(); },
      splitCancelRead: async () => ({ status: 'cancelled' }),
      splitExport: async (payload) => { calls.exports.push(payload); return { status: 'cancelled' }; },
      ...overrides
    };
    function createAlertDialog(html, options = {}) {
      calls.alerts.push({ html, options });
      const overlay = document.createElement('div'); overlay.className = 'modal-overlay';
      const dialog = document.createElement('div'); dialog.className = 'modal-card alert-card';
      dialog.innerHTML = `<div>${html}</div><button data-action="confirm">确认</button>`;
      overlay.appendChild(dialog);
      query(dialog, 'button').addEventListener('click', () => {
        if (bridge.closeModal(overlay, { status: 'submitted', value: true }).status === 'closed') options.onConfirm?.();
      });
      bridge.registerModal(overlay, { dialog });
      return overlay;
    }
    // 与 renderer-dialogs.js 的合同一致：message 按 innerHTML 渲染；取消自行关闭，确认与中间按钮由回调关闭。
    function createConfirmDialog({ message, confirmText, middleText, cancelText, onConfirm, onMiddle, onCancel }) {
      const overlay = document.createElement('div'); overlay.className = 'modal-overlay';
      const dialog = document.createElement('div'); dialog.className = 'modal-card alert-card confirm-card';
      dialog.innerHTML = `<div class="alert-message">${message}</div><button data-action="confirm">${confirmText}</button>`
        + `<button data-action="middle">${middleText}</button><button data-action="cancel">${cancelText}</button>`;
      overlay.appendChild(dialog);
      query(dialog, '[data-action="confirm"]').addEventListener('click', async () => { await onConfirm(); });
      query(dialog, '[data-action="middle"]').addEventListener('click', async () => { await onMiddle(); });
      query(dialog, '[data-action="cancel"]').addEventListener('click', () => {
        if (bridge.closeModal(overlay, { status: 'cancelled', reason: 'cancel' }).status === 'closed') onCancel?.();
      });
      bridge.registerModal(overlay, { dialog });
      return overlay;
    }
    const dialogs = createToolboxDialogs({ api, modalBridge: bridge, ui: { createAlertDialog, createConfirmDialog, escapeHtml: (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') } });
    const parent = dialogs.createToolboxDialog();
    const handle = bridge.openModal(() => parent, { owner: 'toolbox' }).handle;
    return { root, host, bridge, calls, errors, parent, handle, dialogs, dispose() { host.dispose(); root.remove(); } };
  }

  // 续接用例：Main 替身只记住最近一次读取的 token，choices 依次给出每次选文件的结果（缺省选中同名文件）。
  function setupResumable({ choices = [], ...overrides } = {}) {
    const values = { Currency: ['USD', 'EUR', 'JPY'], Account: ['A', 'B'] };
    const reads = [], loads = [];
    let token = null, nextToken = 0, source = {};
    const metadata = () => readResult({ version: 2, valuesState: 'not-requested', valuesByField: undefined, splitReadToken: token, ...source });
    const env = setup({
      splitRead: async (request) => {
        reads.push(request);
        if (request.scanKind === 'resume') return request.splitReadToken === token ? metadata()
          : { status: 'failed', code: 'TOOLBOX_SPLIT_READ_CONTEXT_STALE', message: '拆分源文件准备信息已失效，请重新选择', detailLines: [] };
        const choice = choices.shift() || {};
        if (choice.status === 'cancelled') return choice;
        token = `token-${++nextToken}`;
        source = choice;
        return metadata();
      },
      splitReadValues: async (request) => { loads.push(request.field); return { ...request, status: 'success', valuesState: 'complete', values: values[request.field] }; },
      ...overrides
    });
    const top = () => env.root.lastElementChild;
    const importFile = async (parent = env.parent) => { click(query(parent, '[data-action="split-import"]')); await tick(); };
    const pickValue = async (section, picker, value) => {
      query(section, '.toolbox-split-values-dropdown-btn').click(); await tick();
      const option = [...picker.querySelectorAll('.new-account-currency-option')].find((item) => item.textContent === value);
      change(query(option, 'input'), true);
      query(section, '.toolbox-split-values-dropdown-btn').click();
    };
    const selectField = (section, index) => {
      const field = query(section, '.toolbox-split-picker-field');
      field.value = String(index); field.dispatchEvent(new Event('change'));
    };
    const choose = async (action) => { click(query(top(), `[data-action="${action}"]`)); await tick(); };
    return { ...env, reads, loads, top, importFile, pickValue, selectField, choose,
      asksToResume: () => !!top().querySelector('.confirm-card'), expireSession() { token = null; } };
  }

  if (caseIndex === 0) {
    const pendingRead = deferred();
    let reads = 0;
    const env = setup({ splitRead: () => { reads += 1; return pendingRead.promise; } });
    click(query(env.parent, '[data-action="split-import"]'));
    click(query(env.parent, '[data-action="split-import"]'));
    equal(reads, 1, '读取 busy 拒绝双击');
    equal(env.handle.close().status, 'blocked', '读取期间禁止全部普通关闭');
    equal(env.host.openRoot(() => { throw new Error('不应构建'); }).status, 'blocked', '读取期间禁止根替换');
    pendingRead.resolve(readResult()); await tick();
    assert(env.root.children.length === 2 && env.handle.isOpen() && !env.handle.signal.aborted, 'picker 保留父会话');
    const first = env.host.getTop();
    const picker = env.root.lastElementChild;
    query(picker, '.toolbox-split-values-dropdown-btn').click();
    change(query(picker, '.new-account-checkbox'), true);
    change(query(picker, '[data-field="multiple-files-enabled"]'), true);
    equal((await first.closed).reason, 'replaced', '单字段切多文件销毁旧视图');
    const multiple = env.root.lastElementChild;
    assert(multiple.dataset.previewModal.endsWith('multiple'), '打开多文件模式');
    assert(query(multiple, '.toolbox-split-values-dropdown-btn').textContent === 'USD', '单字段草稿传入第一组');
    change(query(multiple, '[data-field="multiple-files-enabled"]'), false);
    const single = env.root.lastElementChild;
    assert(query(single, '[data-action="complete"]').disabled, '多文件返回单字段沿用原清空行为');
    equal(reads, 1, '切模式不重新读表');
    click(query(single, '[data-action="cancel"]'));
    assert(env.handle.isTop() && env.root.firstElementChild === env.parent, '取消回原父 DOM');
    equal(env.calls.exports.length, 0, '取消不导出');
    env.dispose(); passed.push('读取锁、父子会话、单多模式替换、草稿转换、取消');
  }

  if (caseIndex === 1) {
    const pendingExport = deferred();
    const payloads = [];
    const env = setup({ splitExport: (payload) => { payloads.push(payload); return pendingExport.promise; } });
    let parentAborts = 0;
    env.handle.signal.addEventListener('abort', () => { parentAborts += 1; });
    click(query(env.parent, '[data-action="split-import"]')); await tick();
    const picker = env.root.lastElementChild;
    const child = env.host.getTop();
    change(query(picker, '[data-field="split-by-rows"]'), true);
    input(query(picker, '[data-field="rows-per-file"]'), '10');
    assert(query(picker, '[data-field="multiple-files-enabled"]').disabled, '按行与多文件互斥');
    const complete = query(picker, '[data-action="complete"]');
    let busyAtChildAbort = null;
    child.signal.addEventListener('abort', () => { busyAtChildAbort = env.parent.getAttribute('aria-busy'); });
    click(complete); click(complete);
    equal(busyAtChildAbort, 'true', '关闭选择层前已经设置保存锁');
    equal(payloads.length, 1, '导出只执行一次');
    equal(payloads[0], { sourceFilePath: '/fixture/source.xlsx', splitReadToken: 'original-token', mode: 'rows', rowsPerFile: 10 }, '原 token 和按行 payload');
    assert(Object.isFrozen(payloads[0]), '提交快照不可变');
    equal((await child.closed).status, 'submitted', 'picker 提交先关闭');
    assert(env.handle.isTop() && env.root.children.length === 1, '保存期间显露父窗口');
    equal(env.handle.close().status, 'blocked', '保存期间不能关闭父窗口');
    pendingExport.resolve({ status: 'success', fileCount: 3, outputDataRowCount: 23, files: [{ fileName: '1.xlsx', dataRowCount: 10, filePath: '/fixture/1.xlsx' }] });
    await tick();
    assert(env.root.children.length === 2 && env.parent.inert && parentAborts === 0, '结果告警保留父会话');
    click(query(env.root.lastElementChild, '[data-action="confirm"]'));
    assert(env.handle.isTop() && env.root.firstElementChild === env.parent, '结果告警返回原父窗口');
    equal(query(env.parent, '.status-box-text').textContent, '拆分完成', '保留完成反馈');
    env.handle.close(); env.handle.dispose();
    equal(parentAborts, 1, '父最终清理一次');
    env.dispose(); passed.push('按行拆分、原 token、重复提交拒绝、busy、结果告警返回');
  }

  if (caseIndex === 2) {
    const env = setup();
    click(query(env.parent, '[data-action="split-import"]')); await tick();
    const picker = env.root.lastElementChild;
    const dropdown = query(picker, '.toolbox-split-values-dropdown-btn'); dropdown.click();
    const checkbox = query(picker, '.new-account-checkbox');
    change(checkbox, true);
    click(query(picker, '[data-action="complete"]')); await tick();
    equal(env.calls.exports, [{ sourceFilePath: '/fixture/source.xlsx', splitReadToken: 'original-token', field: 'Currency', values: ['USD'] }], '单字段 payload 保持');
    assert(env.handle.isTop(), '保存取消仍在父窗口');
    equal(query(env.parent, '.status-box-text').textContent, '已取消拆分', '保存取消提示保持');
    env.dispose(); passed.push('单字段选值导出与保存取消');
  }

  if (caseIndex === 3) {
    const env = setup();
    click(query(env.parent, '[data-action="split-import"]')); await tick();
    change(query(env.root.lastElementChild, '[data-field="multiple-files-enabled"]'), true);
    const picker = env.root.lastElementChild;
    input(query(picker, '.toolbox-split-file-name-input'), 'report.xlsx.xlsx');
    query(picker, '.toolbox-split-values-dropdown-btn').click();
    change(query(picker, '.new-account-checkbox'), true);
    const complete = query(picker, '[data-action="complete"]'); click(complete); click(complete); await tick();
    equal(env.calls.exports, [{ sourceFilePath: '/fixture/source.xlsx', splitReadToken: 'original-token', mode: 'multiple', groups: [{ fileName: 'report.xlsx', field: 'Currency', values: ['USD'] }] }], '多文件 payload 与扩展名归一保持');
    env.dispose(); passed.push('多文件合法命名、token 与重复提交拒绝');
  }

  if (caseIndex === 4) {
    const env = setup({ splitRead: async () => readResult({ maxRowSplitFiles: 2 }) });
    click(query(env.parent, '[data-action="split-import"]')); await tick();
    const picker = env.root.lastElementChild;
    change(query(picker, '[data-field="split-by-rows"]'), true);
    input(query(picker, '[data-field="rows-per-file"]'), '10');
    assert(query(picker, '[data-action="complete"]').disabled, '超过最多文件数禁止提交');
    click(query(picker, '[data-action="complete"]'));
    equal(env.calls.exports.length, 0, '合成点击不绕过数量验证');
    input(query(picker, '[data-field="rows-per-file"]'), '12');
    assert(!query(picker, '[data-action="complete"]').disabled, '计数沿用原读取快照');
    env.dispose(); passed.push('按行计数与最大文件数校验');
  }

  if (caseIndex === 5) {
    const pending = deferred();
    const env = setup({ splitRead: () => pending.promise });
    click(query(env.parent, '[data-action="split-import"]'));
    const before = query(env.parent, '.status-box-text').textContent;
    env.handle.dispose('renderer-dispose');
    pending.resolve(readResult()); await tick();
    equal(env.root.children.length, 0, '晚到读取不得复活 picker');
    equal(query(env.parent, '.status-box-text').textContent, before, '晚到读取不写已销毁 DOM');
    equal(env.calls.exports.length, 0, '销毁不伪造提交');
    env.dispose(); passed.push('强制销毁后的读取晚到无效');
  }

  if (caseIndex === 6) {
    const pending = deferred();
    let exports = 0;
    const env = setup({ splitExport: () => { exports += 1; return pending.promise; } });
    click(query(env.parent, '[data-action="split-import"]')); await tick();
    const picker = env.root.lastElementChild;
    change(query(picker, '[data-field="split-by-rows"]'), true);
    input(query(picker, '[data-field="rows-per-file"]'), '20');
    click(query(picker, '[data-action="complete"]'));
    const before = query(env.parent, '.status-box-text').textContent;
    env.handle.dispose('renderer-dispose');
    pending.resolve({ status: 'success', fileCount: 2, outputDataRowCount: 23 }); await tick();
    equal(exports, 1, '后台操作仍只执行一次');
    equal(env.root.children.length, 0, '晚到导出不复活告警');
    equal(query(env.parent, '.status-box-text').textContent, before, '晚到导出不写旧 UI');
    env.dispose(); passed.push('强制销毁后的导出晚到无效');
  }

  if (caseIndex === 7) {
    const env = setup({ splitExport: async (payload) => {
      env.calls.exports.push(payload);
      return { status: 'failed', code: 'TOOLBOX_SPLIT_READ_CONTEXT_STALE', message: '来源已变化，请重新读取', detailLines: ['stale-token'] };
    } });
    click(query(env.parent, '[data-action="split-import"]')); await tick();
    const picker = env.root.lastElementChild;
    change(query(picker, '[data-field="split-by-rows"]'), true);
    input(query(picker, '[data-field="rows-per-file"]'), '20');
    click(query(picker, '[data-action="complete"]')); await tick();
    assert(env.root.lastElementChild.textContent.includes('来源已变化，请重新读取'), '保留 Main stale 拒绝');
    equal(env.calls.exports.length, 1, '不自动重试旧 token');
    click(query(env.root.lastElementChild, '[data-action="confirm"]'));
    assert(env.handle.isTop(), '错误告警返回父窗口');
    env.dispose(); passed.push('Main stale 错误原样反馈、不重试旧 token');
  }

  if (caseIndex === 8) {
    const env = setup({ splitRead: async () => readResult({ headers: ['Empty', 'Currency'], valuesByField: { Empty: [], Currency: ['USD', 'EUR'] } }) });
    click(query(env.parent, '[data-action="split-import"]')); await tick();
    const picker = env.root.lastElementChild;
    const field = query(picker, '.toolbox-split-picker-field');
    assert(query(picker, '.toolbox-split-values-dropdown-btn').disabled, '空值字段禁用下拉');
    click(query(picker, '[data-action="complete"]'));
    equal(env.calls.exports.length, 0, '无值不得导出');
    field.value = '1'; field.dispatchEvent(new Event('change'));
    query(picker, '.toolbox-split-values-dropdown-btn').click();
    change(query(picker, '.new-account-checkbox'), true);
    assert(!query(picker, '[data-action="complete"]').disabled, '合法值可提交');
    field.value = '0'; field.dispatchEvent(new Event('change'));
    assert(query(picker, '[data-action="complete"]').disabled, '切换字段清空旧值');
    env.dispose(); passed.push('空字段、空选、切字段重置不发导出');
  }

  if (caseIndex === 9) {
    const env = setup();
    click(query(env.parent, '[data-action="split-import"]')); await tick();
    change(query(env.root.lastElementChild, '[data-field="multiple-files-enabled"]'), true);
    const picker = env.root.lastElementChild;
    query(picker, '.toolbox-split-values-dropdown-btn').click();
    change(query(picker, '.new-account-checkbox'), true);
    for (const invalid of ['bad/name', 'CON', 'Report.', ' Report']) {
      input(query(picker, '.toolbox-split-file-name-input'), invalid);
      click(query(picker, '[data-action="complete"]'));
      equal(env.calls.exports.length, 0, `非法名 ${invalid} 不得导出`);
      assert(query(picker, '[data-role="multiple-hint"]').textContent.includes('文件1'), '提供分组定位');
    }
    input(query(picker, '.toolbox-split-file-name-input'), 'Report');
    click(query(picker, '[data-action="add-group"]'));
    let sections = picker.querySelectorAll('.toolbox-split-group');
    equal(sections.length, 2, '新增第二组');
    equal(query(sections[1], '.toolbox-split-file-name-input').value, '', '新组文件名为空');
    equal(query(sections[1], '.toolbox-split-values-dropdown-btn').textContent, ' ', '新组值为空');
    equal(query(sections[1], '.toolbox-split-picker-field').value, query(sections[0], '.toolbox-split-picker-field').value, '新组继承前组字段');
    input(query(sections[1], '.toolbox-split-file-name-input'), 'report.XLSX');
    query(sections[1], '.toolbox-split-values-dropdown-btn').click();
    change(query(picker, '.new-account-checkbox'), true);
    click(query(picker, '[data-action="complete"]'));
    assert(query(picker, '[data-role="multiple-hint"]').textContent.includes('重复'), '文件名重复大小写不敏感');
    equal(env.calls.exports.length, 0, '重复文件名不得导出');
    const add = query(picker, '[data-action="add-group"]');
    for (let index = 0; index < 8; index += 1) click(add);
    equal(picker.querySelectorAll('.toolbox-split-group').length, 8, '最多8组不能合成点击绕过');
    assert(add.hidden && add.disabled, '最大组数隐藏并禁用新增');
    while (picker.querySelectorAll('.toolbox-split-group').length > 1) click(query(picker, '.toolbox-split-delete-group'));
    assert(query(picker, '.toolbox-split-delete-group').disabled, '至少保留一组');
    env.dispose(); passed.push('多文件非法名、重复名、字段继承和一至八组边界');
  }

  if (caseIndex === 10) {
    for (const missing of [{ sourceFilePath: '' }, { splitReadToken: '' }]) {
      const env = setup({ splitRead: async () => readResult(missing) });
      click(query(env.parent, '[data-action="split-import"]')); await tick();
      assert(!env.root.querySelector('.toolbox-split-picker-card'), '缺读取身份不打开不可提交的选择层');
      assert(env.root.lastElementChild.textContent.includes('缺少本次读取的来源或有效标识'), '缺身份明确显示读取失败');
      equal(env.calls.alerts[0].options.logMessage, '工具箱失败提示：拆分读取结果缺少来源或标识', '界面自身的校验只上报固定原因');
      equal(env.calls.exports.length, 0, '缺身份不能导出');
      click(query(env.root.lastElementChild, '[data-action="confirm"]'));
      assert(env.handle.isTop() && !query(env.parent, '[data-action="split-import"]').disabled, '错误返回可重新读取的父层');
      env.dispose();
    }
    const env = setup();
    let prepares = 0;
    const session = { prepareSubmit() { prepares += 1; return false; }, draft: null };
    env.bridge.openModal(() => env.dialogs.createSplitFieldPickerDialog({ ...readResult(), _session: session }));
    const picker = env.root.lastElementChild;
    change(query(picker, '[data-field="split-by-rows"]'), true);
    input(query(picker, '[data-field="rows-per-file"]'), '10');
    click(query(picker, '[data-action="complete"]')); click(query(picker, '[data-action="complete"]'));
    equal(prepares, 2, '拒绝预提交后恢复控件，允许用户更正');
    assert(!query(picker, '[data-action="complete"]').disabled, '拒绝预提交不能锁死选择层');
    equal(env.calls.exports.length, 0, '预提交拒绝不发业务IPC');
    env.dispose(); passed.push('缺读取身份先失败，预提交拒绝恢复可操作态');
  }

  if (caseIndex === 11) {
    const samples = Array.from({ length: 22 }, (_, index) => ({ sourceFileName: 'source.xlsx', sourceSheet: 'Sheet1', cellRef: `A${index + 1}`, message: `warning-${index}` }));
    const env = setup({ merge: async () => ({ status: 'success', filePath: '/fixture/<report>.xlsx', warningSummary: { warningCount: 22, warningSamples: samples }, warnings: ['published'] }) });
    click(query(env.parent, '[data-action="merge-import"]')); await tick();
    const alert = env.root.lastElementChild;
    assert(alert.textContent.includes('/fixture/<report>.xlsx'), '合并显示正确转义后的保存路径');
    assert(alert.textContent.includes('warning-19') && !alert.textContent.includes('warning-20'), '格式转换提示保留最多20样例');
    assert(alert.textContent.includes('其余 2') && alert.textContent.includes('发布提示：published'), '超量汇总与发布提示保留');
    equal(env.calls.alerts[0].options.skipLogReport, true, '成功告警不报告error');
    click(query(alert, '[data-action="confirm"]'));
    assert(env.handle.isTop(), '合并成功返回同一父层');
    env.dispose();
    const failed = setup({ merge: async () => ({ status: 'failed', message: '表头不一致', detailLines: ['<bad-column>'] }) });
    click(query(failed.parent, '[data-action="merge-import"]')); await tick();
    assert(failed.root.lastElementChild.textContent.includes('表头不一致') && failed.root.lastElementChild.textContent.includes('<bad-column>'), '失败展示message与明细且转义');
    equal(JSON.stringify([failed.calls.alerts[0].options.logMessage, failed.calls.alerts[0].options.logDetails, failed.calls.alerts[0].options.skipLogReport]),
      JSON.stringify(['工具箱失败提示：合并失败', ['界面提示的失败文案与 1 行明细未写入日志'], undefined]), '合并失败只上报固定原因与行数，不带文案与明细');
    failed.dispose();
    // 执行前就被任务框架拒绝的失败不经过主进程的工具箱失败日志：界面这一条是唯一的线索，带上错误代码。
    const rejected = setup({ merge: async () => ({ status: 'failed', code: 'ARCHIVE_INPUT_CHANGED', message: '源文件 /Users/someone/敏感路径.csv 已变化', detailLines: [] }) });
    click(query(rejected.parent, '[data-action="merge-import"]')); await tick();
    equal(JSON.stringify([rejected.calls.alerts[0].options.logMessage, rejected.calls.alerts[0].options.logDetails]),
      JSON.stringify(['工具箱失败提示：合并失败', ['错误代码：ARCHIVE_INPUT_CHANGED', '界面提示的失败文案与 0 行明细未写入日志']]), '任务框架拒绝的失败留下固定原因与错误代码');
    rejected.dispose();
    // 主进程没有记录的失败（读取失败、调用异常）：只上报固定原因与错误代码，文案、明细、异常消息都不进日志。
    const logged = (options) => JSON.stringify([options.logMessage, options.logDetails, options.logDomain, options.skipLogReport]);
    const readFailed = setup({ splitRead: async () => ({ status: 'failed', code: 'FILE_READ', message: '账户 6222020000000001 读取失败', detailLines: ['金额 1888.66', '表名 敏感表'] }) });
    click(query(readFailed.parent, '[data-action="split-import"]')); await tick();
    assert(readFailed.root.lastElementChild.textContent.includes('6222020000000001') && readFailed.root.lastElementChild.textContent.includes('1888.66'), '读取失败的文案与明细仍显示在界面上');
    equal(logged(readFailed.calls.alerts[0].options), JSON.stringify(['工具箱失败提示：拆分读取失败', ['错误代码：FILE_READ', '界面提示的失败文案与 2 行明细未写入日志'], 'toolbox', undefined]), '读取失败只上报固定原因、错误代码与行数');
    readFailed.dispose();
    const oddCode = setup({ splitRead: async () => ({ status: 'failed', code: '账户 6222020000000001', message: 'x', detailLines: [] }) });
    click(query(oddCode.parent, '[data-action="split-import"]')); await tick();
    equal(logged(oddCode.calls.alerts[0].options), JSON.stringify(['工具箱失败提示：拆分读取失败', ['界面提示的失败文案与 0 行明细未写入日志'], 'toolbox', undefined]), '不是标识符形态的错误代码不上报');
    oddCode.dispose();
    for (const [action, override, reason] of [
      ['merge-import', { merge: async () => { throw new Error('合并出错：/Users/someone/敏感路径.xlsx'); } }, '合并调用异常'],
      ['split-import', { splitRead: async () => { throw new Error('读取出错：/Users/someone/敏感路径.csv'); } }, '拆分读取调用异常']
    ]) {
      const thrown = setup(override);
      click(query(thrown.parent, `[data-action="${action}"]`)); await tick();
      assert(thrown.root.lastElementChild.textContent.includes('敏感路径'), '调用异常的消息仍显示在界面上');
      equal(logged(thrown.calls.alerts[0].options), JSON.stringify([`工具箱失败提示：${reason}`, ['界面提示的失败文案与 0 行明细未写入日志'], 'toolbox', undefined]), `${reason}只上报固定原因`);
      thrown.dispose();
    }
    const cancelled = setup();
    click(query(cancelled.parent, '[data-action="merge-import"]')); await tick();
    equal(cancelled.root.children.length, 1, '合并取消不弹告警');
    equal(query(cancelled.parent, '.status-box-text').textContent, '已取消合并', '取消保留文字状态');
    cancelled.dispose(); passed.push('合并成功取消失败、路径转义和二十条格式提示');
  }

  if (caseIndex === 12) {
    const loads = [], cancellations = [];
    const env = setup({
      splitRead: async (request) => {
        equal(request.version, 2, '真实选择入口请求 v2');
        equal(request.scanKind, 'metadata', '选择入口只请求 metadata');
        return readResult({ version: 2, valuesState: 'not-requested', valuesByField: undefined, headers: ['Currency'] });
      },
      splitReadValues: (request) => { const pending = deferred(); loads.push({ request, pending }); return pending.promise; },
      splitCancelRead: async (request) => { cancellations.push(request.requestId); return { status: 'cancelled' }; }
    });
    click(query(env.parent, '[data-action="split-import"]')); await tick();
    const picker = env.root.lastElementChild;
    const values = query(picker, '.toolbox-split-values-dropdown-btn');
    equal(loads.length, 0, '默认首字段和打开视图不自动补扫');
    assert(!values.disabled, '单列未请求入口可操作');
    values.click(); await tick();
    equal(loads.length, 1, '首次点击加载默认列');
    assert(values.disabled && query(picker, '[data-action="complete"]').disabled, '加载中禁止选值提交');
    loads[0].pending.resolve({ status: 'failed', message: '模拟资源不足' }); await tick();
    assert(!values.disabled && picker.textContent.includes('模拟资源不足'), '失败可重试且不是空列');
    values.click(); await tick();
    const request = loads[1].request;
    loads[1].pending.resolve({ ...request, status: 'success', valuesState: 'complete', values: [] }); await tick();
    assert(values.disabled && picker.textContent.includes('该列为空'), '完成的空列才显示空列');
    change(query(picker, '[data-field="split-by-rows"]'), true);
    input(query(picker, '[data-field="rows-per-file"]'), '10');
    assert(!query(picker, '[data-action="complete"]').disabled, 'rows 不依赖字段值');
    env.dispose(); passed.push('v2 默认首字段首次加载、失败重试、空列与 rows 独立');
  }

  if (caseIndex === 13) {
    const loads = [], cancellations = [];
    const env = setup({
      splitRead: async () => readResult({ version: 2, valuesState: 'not-requested', valuesByField: undefined }),
      splitReadValues: (request) => { const pending = deferred(); loads.push({ request, pending }); return pending.promise; },
      splitCancelRead: async (request) => { cancellations.push(request.requestId); return { status: 'cancelled' }; }
    });
    click(query(env.parent, '[data-action="split-import"]')); await tick();
    let picker = env.root.lastElementChild;
    query(picker, '.toolbox-split-values-dropdown-btn').click(); await tick();
    const field = query(picker, '.toolbox-split-picker-field');
    field.value = '1'; field.dispatchEvent(new Event('change')); await tick();
    equal(loads.length, 1, '切字段不补扫');
    equal(cancellations, [loads[0].request.requestId], '撤销旧列请求');
    loads[0].pending.resolve({ ...loads[0].request, status: 'success', valuesState: 'complete', values: ['OLD'] }); await tick();
    assert(!picker.textContent.includes('OLD'), '迟到响应不写当前列');
    change(query(picker, '[data-field="multiple-files-enabled"]'), true);
    picker = env.root.lastElementChild;
    click(query(picker, '[data-action="add-group"]'));
    let groups = picker.querySelectorAll('.toolbox-split-group');
    query(groups[0], '[data-role="values-button"]').click();
    query(groups[1], '[data-role="values-button"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await tick();
    equal(loads.length, 2, '多组相同字段只补扫一次');
    const request = loads[1].request;
    loads[1].pending.resolve({ ...request, status: 'success', valuesState: 'complete', values: ['A', 'B'] }); await tick();
    change(query(picker, '.new-account-checkbox'), true);
    groups = picker.querySelectorAll('.toolbox-split-group');
    assert(query(groups[0], '[data-role="values-button"]').textContent !== query(groups[1], '[data-role="values-button"]').textContent,
      '同字段共享值列表，选中项仍属于各自分组');
    change(query(picker, '[data-field="multiple-files-enabled"]'), false);
    picker = env.root.lastElementChild;
    query(picker, '.toolbox-split-values-dropdown-btn').click(); await tick();
    change(query(picker, '[data-field="split-by-rows"]'), true); await tick();
    const last = loads.at(-1);
    if (last.request.field === 'Currency') {
      assert(cancellations.includes(last.request.requestId), '切 rows 取消不再需要的补扫');
      last.pending.resolve({ ...last.request, status: 'success', valuesState: 'complete', values: ['LATE'] }); await tick();
      assert(!picker.textContent.includes('LATE'), 'rows 不接纳迟到字段值');
    }
    env.dispose(); passed.push('v2 切列取消、迟到隔离、多组去重及独立选中项');
  }


  if (caseIndex >= 14 && caseIndex <= 16) {
    const directions = caseIndex === 16 ? [true, false] : [caseIndex === 14];
    for (const toMultiple of directions) {
      const loads = [], cancellations = [];
      const env = setup({
        splitRead: async () => readResult({ version: 2, valuesState: 'not-requested', valuesByField: undefined, headers: ['Currency'] }),
        splitReadValues: (request) => { const pending = deferred(); loads.push({ request, pending }); return pending.promise; },
        splitCancelRead: async (request) => { cancellations.push(request.requestId); return { status: 'cancelled' }; }
      });
      click(query(env.parent, '[data-action="split-import"]')); await tick();
      if (!toMultiple) change(query(env.root.lastElementChild, '[data-field="multiple-files-enabled"]'), true);
      const old = env.root.lastElementChild;
      query(old, '.toolbox-split-values-dropdown-btn').click(); await tick();
      assert(query(old, '.toolbox-split-values-dropdown-btn').disabled, '旧视图确实在等待');
      change(query(old, '[data-field="multiple-files-enabled"]'), toMultiple);
      const picker = env.root.lastElementChild;
      assert(picker !== old && !old.isConnected, '替换并销毁旧视图');
      equal(cancellations, [], '新视图仍需同一列，不取消共享请求');
      equal(loads.length, 1, '切模式不重复扫描');
      let current = loads[0];
      if (caseIndex === 16) {
        current.pending.resolve({ status: 'failed', message: '模拟扫描失败' }); await tick();
        assert(!query(picker, '.toolbox-split-values-dropdown-btn').disabled, '新视图收到失败，可重试');
        assert(picker.textContent.includes('模拟扫描失败'), '新视图展示失败原因');
        query(picker, '.toolbox-split-values-dropdown-btn').click(); await tick();
        equal(loads.length, 2, '用户重试才发第二个请求');
        current = loads[1];
      }
      current.pending.resolve({ ...current.request, status: 'success', valuesState: 'complete', values: ['USD'] }); await tick();
      const values = query(picker, '.toolbox-split-values-dropdown-btn');
      assert(!values.disabled && values.textContent !== '读取中…', '新视图收到完成状态');
      if (caseIndex !== 16) {
        assert(query(picker, '.toolbox-split-values-floating-panel').hidden, '旧视图回调不打开新视图面板');
        values.click();
      }
      change(query(picker, '.new-account-checkbox'), true);
      if (toMultiple) input(query(picker, '.toolbox-split-file-name-input'), 'result');
      assert(!query(picker, '[data-action="complete"]').disabled, '新视图可选值并提交');
      click(query(picker, '[data-action="complete"]')); await tick();
      equal(env.calls.exports.length, 1, '只导出一次');
      equal(toMultiple ? env.calls.exports[0].groups[0].values : env.calls.exports[0].values, ['USD'], '提交成功接纳的值');
      equal(env.errors, [], '替换无宿主生命周期错误');
      env.dispose();
    }
    passed.push(['v2 单列加载中单文件切多文件', 'v2 单列加载中多文件切单文件', 'v2 双向切模式后失败可重试'][caseIndex - 14]);
  }

  if (caseIndex === 17 || caseIndex === 18) {
    const loads = [], cancellations = [];
    const env = setup({
      splitRead: async () => readResult({ version: 2, valuesState: 'not-requested', valuesByField: undefined }),
      splitReadValues: (request) => { const pending = deferred(); loads.push({ request, pending }); return pending.promise; },
      splitCancelRead: async (request) => { cancellations.push(request.requestId); return { status: 'cancelled' }; }
    });
    click(query(env.parent, '[data-action="split-import"]')); await tick();
    change(query(env.root.lastElementChild, '[data-field="multiple-files-enabled"]'), true);
    const picker = env.root.lastElementChild;
    click(query(picker, '[data-action="add-group"]'));
    let groups = picker.querySelectorAll('.toolbox-split-group');
    query(groups[0], '[data-role="values-button"]').click(); await tick();
    assert(query(groups[1], '[data-role="values-button"]').disabled, '第二组共享读取中状态');
    if (caseIndex === 17) click(query(groups[0], '.toolbox-split-delete-group'));
    else {
      const field = query(groups[0], '.toolbox-split-picker-field');
      field.value = '1'; field.dispatchEvent(new Event('change'));
    }
    equal(cancellations, [], '剩余分组仍需原字段，不取消请求');
    loads[0].pending.resolve({ ...loads[0].request, status: 'success', valuesState: 'complete', values: ['USD', 'EUR'] }); await tick();
    groups = picker.querySelectorAll('.toolbox-split-group');
    const remaining = groups[groups.length - 1];
    assert(!query(remaining, '[data-role="values-button"]').disabled, '发起组变化后其余组仍收到成功');
    assert(query(picker, '.toolbox-split-values-floating-panel').hidden, '失效发起组不打开面板');
    query(remaining, '[data-role="values-button"]').click();
    change(query(picker, '.new-account-checkbox'), true);
    input(query(remaining, '.toolbox-split-file-name-input'), 'currency');
    if (caseIndex === 18) {
      equal(query(groups[0], '[data-role="values-button"]').textContent, '点击读取', '新字段不接纳旧值');
      query(groups[0], '[data-role="values-button"]').click(); await tick();
      equal(loads[1].request.field, 'Account', '新字段独立扫描');
      loads[1].pending.resolve({ ...loads[1].request, status: 'success', valuesState: 'complete', values: ['A'] }); await tick();
      change(query(picker, '.new-account-checkbox'), true);
      input(query(groups[0], '.toolbox-split-file-name-input'), 'account');
    }
    assert(!query(picker, '[data-action="complete"]').disabled, '各存活组可正常提交');
    click(query(picker, '[data-action="complete"]')); await tick();
    equal(env.calls.exports[0].groups.map((g) => [g.field, g.values]), caseIndex === 17
      ? [['Currency', ['USD']]] : [['Account', ['A']], ['Currency', ['USD']]], '分组字段和值保持独立');
    equal(loads.length, caseIndex === 17 ? 1 : 2, '同字段没有重复扫描');
    equal(env.errors, [], '共享请求完成没有生命周期错误');
    env.dispose(); passed.push(caseIndex === 17 ? 'v2 删除共享请求发起组后其余组可选值提交' : 'v2 发起组改字段后其余组接纳原字段结果');
  }

  if (caseIndex === 19) {
    const loads = [], cancellations = [];
    const env = setup({
      splitRead: async () => readResult({ version: 2, valuesState: 'not-requested', valuesByField: undefined }),
      splitReadValues: (request) => { const pending = deferred(); loads.push({ request, pending }); return pending.promise; },
      splitCancelRead: async (request) => { cancellations.push(request.requestId); return { status: 'cancelled' }; }
    });
    click(query(env.parent, '[data-action="split-import"]')); await tick();
    query(env.root.lastElementChild, '.toolbox-split-values-dropdown-btn').click(); await tick();
    change(query(env.root.lastElementChild, '[data-field="multiple-files-enabled"]'), true);
    click(query(env.root.lastElementChild, '[data-action="cancel"]')); await tick();
    equal(cancellations, [loads[0].request.requestId], '最后使用者关闭时恰好取消一次');
    loads[0].pending.resolve({ ...loads[0].request, status: 'success', valuesState: 'complete', values: ['LATE'] }); await tick();
    assert(env.handle.isTop() && env.root.children.length === 1 && !env.root.textContent.includes('LATE'), '迟到结果不复活视图');
    equal(env.calls.exports, [], '关闭不触发导出');
    equal(env.errors, [], '关闭后不通知已销毁消费者');
    env.dispose(); passed.push('v2 模式交接后关闭取消共享请求且隔离迟到结果');
  }


  if (caseIndex >= 20 && caseIndex <= 23) {
    const labels = ['v2 迟到读取不覆盖其他分组缓存面板', 'v2 两组乱序返回只打开最近请求的面板',
      'v2 旧请求先完成仍等待最近请求的面板', 'v2 关闭面板使迟到打开意图失效且缓存可复用'];
    const loads = [];
    const env = setup({
      splitRead: async () => readResult({ version: 2, valuesState: 'not-requested', valuesByField: undefined }),
      splitReadValues: (request) => { const pending = deferred(); loads.push({ request, pending }); return pending.promise; }
    });
    try {
      click(query(env.parent, '[data-action="split-import"]')); await tick();
      change(query(env.root.lastElementChild, '[data-field="multiple-files-enabled"]'), true);
      const picker = env.root.lastElementChild;
      click(query(picker, '[data-action="add-group"]'));
      let groups = picker.querySelectorAll('.toolbox-split-group');
      const accountField = query(groups[1], 'select');
      accountField.value = '1'; accountField.dispatchEvent(new Event('change'));
      groups = picker.querySelectorAll('.toolbox-split-group');
      const currency = query(groups[0], '[data-role="values-button"]');
      const account = query(groups[1], '[data-role="values-button"]');
      const panel = query(picker, '.toolbox-split-values-floating-panel');
      const resolveField = async (field, value) => {
        const load = loads.find((item) => item.request.field === field);
        assert(load, `没有 ${field} 请求`);
        load.pending.resolve({ ...load.request, status: 'success', valuesState: 'complete', values: [value] });
        await tick();
      };
      if (caseIndex === 20 || caseIndex === 23) {
        account.click(); await tick();
        await resolveField('Account', 'ACCOUNT_B');
        account.click();
      }
      currency.click(); await tick();
      account.focus(); account.click(); await tick();
      if (caseIndex === 22) {
        await resolveField('Currency', 'CURRENCY_A');
        assert(panel.hidden, '旧请求先完成时不抢先打开面板');
      }
      if (caseIndex === 21 || caseIndex === 22) await resolveField('Account', 'ACCOUNT_B');
      equal(panel.textContent, 'ACCOUNT_B', '用户最近打开的是 Account');
      // 未缓存请求加载时按钮会禁用；返回后用户才能将焦点留在该按钮。
      account.focus();
      if (caseIndex === 23) { account.click(); assert(panel.hidden, '用户显式关闭面板'); }
      if (caseIndex !== 22) await resolveField('Currency', 'CURRENCY_A');
      if (caseIndex === 23) {
        assert(panel.hidden, '迟到请求不复活已关闭面板');
        account.click();
      }
      equal(panel.textContent, 'ACCOUNT_B', '迟到 Currency 不替换 Account 面板');
      equal([currency, account].map((button) => button.getAttribute('aria-expanded')), ['false', 'true'], '展开归属仍是第二组');
      equal(document.activeElement.closest('.toolbox-split-group').dataset.groupId, groups[1].dataset.groupId, '焦点仍属于第二组');
      change(query(panel, 'input'), true);
      equal([currency.textContent, account.textContent], [' ', '全部'], '当前选值只写入 Account 分组');
      currency.click();
      equal(panel.textContent, 'CURRENCY_A', '迟到结果已缓存，主动打开即可使用');
      equal(loads.length, 2, '缓存重新打开不重复请求');
      change(query(panel, 'input'), true);
      input(query(groups[0], '.toolbox-split-file-name-input'), 'currency');
      input(query(groups[1], '.toolbox-split-file-name-input'), 'account');
      click(query(picker, '[data-action="complete"]')); await tick();
      equal(env.calls.exports[0].groups.map((group) => [group.field, group.values]),
        [['Currency', ['CURRENCY_A']], ['Account', ['ACCOUNT_B']]], '最终分组字段和值仍各自独立');
      equal(env.errors, [], '没有宿主生命周期错误');
      passed.push(labels[caseIndex - 20]);
    } finally { env.dispose(); }
  }

  if (caseIndex === 24) {
    const env = setupResumable({ choices: [{ sourceFilePath: 'C:\\账单\\<b>源表.xlsx' }] });
    await env.importFile();
    const picker = env.top();
    env.selectField(picker, 1); await env.pickValue(picker, picker, 'B');
    click(picker);
    assert(env.handle.isTop(), '误点空白关闭字段页');
    equal(query(env.parent, '.status-box-text').textContent, '拆分未完成，再次点【导入文件】可继续', '状态框提示可以继续');
    click(env.parent);
    equal(env.root.children.length, 0, '第二次误点关闭工具箱主弹窗');
    const reopened = env.dialogs.createToolboxDialog();
    env.bridge.openModal(() => reopened, { owner: 'toolbox' });
    await env.importFile(reopened);
    assert(env.asksToResume() && env.reads.length === 1, '重新打开工具箱后先询问，不直接选文件');
    assert(env.top().textContent.includes('「<b>源表.xlsx」') && !env.top().textContent.includes('账单\\'), '只显示文件名并转义');
    equal([...env.top().querySelectorAll('button')].map((button) => button.textContent), ['继续拆分', '重新选择文件', '取消'], '三个选择');
    const confirm = query(env.top(), '[data-action="confirm"]');
    confirm.click(); confirm.click(); await tick();
    equal(env.reads.length, 2, '连续点击只续接一次');
    equal([env.reads[1].scanKind, env.reads[1].splitReadToken, env.reads[1].version], ['resume', 'token-1', 2], '续接带原 token');
    const restored = env.top();
    equal([query(restored, '.toolbox-split-picker-field').value, query(restored, '.toolbox-split-values-dropdown-btn').textContent], ['1', 'B'], '恢复字段与已选值');
    assert(restored.querySelector('.toolbox-split-values-floating-panel').hidden, '恢复后不自动展开值面板');
    click(query(restored, '[data-action="complete"]')); await tick();
    equal(env.calls.exports, [{ sourceFilePath: 'C:\\账单\\<b>源表.xlsx', splitReadToken: 'token-1', field: 'Account', values: ['B'] }], '恢复的选择可直接导出');
    equal(env.errors, [], '没有宿主生命周期错误');
    env.dispose(); passed.push('续接：误点空白并关闭工具箱后恢复单文件字段与值');
  }

  if (caseIndex === 25) {
    const env = setupResumable();
    await env.importFile();
    let picker = env.top();
    env.selectField(picker, 1); await env.pickValue(picker, picker, 'B');
    env.loads.length = 0;
    change(query(picker, '[data-field="split-by-rows"]'), true);
    input(query(picker, '[data-field="rows-per-file"]'), '10');
    click(query(picker, '.icon-close'));
    await env.importFile(); await env.choose('confirm');
    picker = env.top();
    assert(query(picker, '[data-field="split-by-rows"]').checked && !query(picker, '.toolbox-split-row-count-wrap').hidden, '恢复按行拆分');
    equal(query(picker, '[data-field="rows-per-file"]').value, '10', '恢复每个文件的行数');
    equal(env.loads, [], '按行拆分不读取字段值');
    change(query(picker, '[data-field="split-by-rows"]'), false); await tick();
    equal([env.loads, query(picker, '.toolbox-split-values-dropdown-btn').textContent], [['Account'], 'B'], '取消按行拆分后直接显示原来选的值');
    change(query(picker, '[data-field="split-by-rows"]'), true);
    click(query(picker, '[data-action="complete"]')); await tick();
    equal(env.calls.exports[0], { sourceFilePath: '/fixture/source.xlsx', splitReadToken: 'token-1', mode: 'rows', rowsPerFile: 10 }, '恢复后按行导出');
    env.dispose(); passed.push('续接：恢复按行拆分的行数与原来选的值');
  }

  if (caseIndex === 26) {
    const env = setupResumable();
    const describe = () => [...env.top().querySelectorAll('.toolbox-split-group')].map((group) => [
      query(group, '.toolbox-split-file-name-input').value, query(group, '.toolbox-split-picker-field').value,
      query(group, '[data-role="values-button"]').textContent]);
    await env.importFile();
    change(query(env.top(), '[data-field="multiple-files-enabled"]'), true);
    let picker = env.top();
    assert(env.handle.isOpen() && picker.dataset.previewModal.endsWith('multiple'), '切换模式不算关闭，不询问');
    input(query(picker, '.toolbox-split-file-name-input'), '美元');
    await env.pickValue(picker, picker, 'USD');
    click(query(picker, '[data-action="add-group"]'));
    env.selectField(picker.querySelectorAll('.toolbox-split-group')[1], 1);
    input(query(picker.querySelectorAll('.toolbox-split-group')[1], '.toolbox-split-file-name-input'), '账户 A');
    await env.pickValue(picker.querySelectorAll('.toolbox-split-group')[1], picker, 'A');
    const filled = [['美元', '0', 'USD'], ['账户 A', '1', 'A']];
    equal(describe(), filled, '关闭前的两组设置');
    click(query(picker, '[data-action="cancel"]'));
    for (let round = 0; round < 2; round += 1) {
      await env.importFile(); await env.choose('confirm');
      equal(describe(), filled, `第 ${round + 1} 次续接恢复各组文件名、字段和值`);
      if (round === 0) click(env.top());
    }
    picker = env.top();
    click(query(picker, '.toolbox-split-delete-group'));
    click(query(picker, '[data-action="cancel"]'));
    await env.importFile(); await env.choose('confirm');
    equal(describe(), filled.slice(1), '续接后再改，保留的是最新设置');
    click(query(env.top(), '[data-action="complete"]')); await tick();
    equal(env.calls.exports[0].groups, [{ fileName: '账户 A.xlsx', field: 'Account', values: ['A'] }], '恢复后按多文件导出');
    equal(env.reads.map((request) => request.scanKind), ['metadata', 'resume', 'resume', 'resume'], '全程只读取一次文件');
    equal(env.errors, [], '没有宿主生命周期错误');
    env.dispose(); passed.push('续接：可反复恢复多文件各组的文件名、字段和值');
  }

  if (caseIndex === 27) {
    const env = setupResumable({ choices: [{}, { status: 'cancelled' }, { sourceFilePath: '/fixture/next.xlsx' }] });
    await env.importFile(); click(env.top());
    await env.importFile(); await env.choose('cancel');
    assert(env.handle.isTop() && env.reads.length === 1, '取消询问不读取');
    await env.importFile();
    assert(env.asksToResume(), '取消询问后仍可续接');
    await env.choose('middle');
    equal(env.reads.at(-1).scanKind, 'metadata', '重新选择文件走选文件流程');
    equal(query(env.parent, '.status-box-text').textContent, '已取消拆分', '取消选择文件');
    await env.importFile();
    assert(env.asksToResume(), '取消选择文件不丢失上次的拆分');
    const middle = query(env.top(), '[data-action="middle"]');
    middle.click(); middle.click(); await tick();
    equal(env.reads.length, 3, '连续点击只选一次文件');
    equal([query(env.top(), '.toolbox-split-picker-field').value, query(env.top(), '.toolbox-split-values-dropdown-btn').textContent], ['0', '点击读取'], '新文件不带入旧设置');
    click(env.top());
    await env.importFile();
    assert(env.top().textContent.includes('「next.xlsx」'), '改为询问新导入的文件');
    env.dispose(); passed.push('续接：取消询问、重新选择文件与取消选择文件');
  }

  if (caseIndex === 28) {
    const env = setupResumable({ choices: [{}, { status: 'cancelled' }, {}] });
    await env.importFile(); click(env.top());
    env.expireSession();
    await env.importFile(); await env.choose('confirm');
    assert(env.top().textContent.includes('上次的拆分不能继续：拆分源文件准备信息已失效，请重新选择'), '说明不能继续的原因');
    equal(query(env.parent, '.status-box-text').textContent, '上次的拆分不能继续', '状态框同步提示');
    equal(env.calls.alerts[0].options.logDetails[0], '错误代码：TOOLBOX_SPLIT_READ_CONTEXT_STALE', '日志只留固定原因与错误代码');
    equal(env.reads.length, 2, '确认前不打开选文件框');
    await env.choose('confirm');
    equal(env.reads.map((request) => request.scanKind), ['metadata', 'resume', 'metadata'], '确认后直接重新选择文件');
    await env.importFile();
    assert(!env.asksToResume() && env.reads.length === 4, '已失效的拆分不再询问');
    assert(env.top().querySelector('.toolbox-split-picker-card'), '重新选择后正常进入字段页');
    env.dispose(); passed.push('续接：源文件已变化时说明原因并转为重新选择文件');
  }

  if (caseIndex === 29) {
    const outcomes = [
      { status: 'cancelled' },
      { status: 'failed', message: '目标文件被占用', detailLines: [] },
      new Error('通道中断'),
      { status: 'success', filePath: '/fixture/out.xlsx' },
      { status: 'failed', code: 'ARCHIVE_INPUT_CHANGED', message: '源文件已变化', detailLines: [] }
    ];
    const env = setupResumable({ splitExport: async (payload) => {
      env.calls.exports.push(payload);
      const outcome = outcomes.shift();
      if (outcome instanceof Error) throw outcome;
      return outcome;
    } });
    await env.importFile();
    const picker = env.top();
    await env.pickValue(picker, picker, 'EUR');
    for (const label of ['保存时取消', '导出失败', '导出调用异常']) {
      click(query(env.top(), '[data-action="complete"]')); await tick();
      if (!env.handle.isTop()) await env.choose('confirm');
      await env.importFile();
      assert(env.asksToResume(), `${label}后可以续接`);
      await env.choose('confirm');
      equal(query(env.top(), '.toolbox-split-values-dropdown-btn').textContent, 'EUR', `${label}后恢复已选值`);
    }
    click(query(env.top(), '[data-action="complete"]')); await tick();
    assert(env.top().textContent.includes('/fixture/out.xlsx'), '导出成功');
    await env.choose('confirm');
    await env.importFile();
    assert(!env.asksToResume() && env.reads.at(-1).scanKind === 'metadata', '导出成功后不再询问');
    await env.pickValue(env.top(), env.top(), 'EUR');
    click(query(env.top(), '[data-action="complete"]')); await tick();
    await env.choose('confirm');
    await env.importFile();
    assert(!env.asksToResume() && env.reads.at(-1).scanKind === 'metadata', '源文件已变化的导出失败不再询问');
    equal(env.errors, [], '没有宿主生命周期错误');
    env.dispose(); passed.push('续接：保存取消与导出失败后保留，导出成功或源文件已变化后清除');
  }

  if (caseIndex === 30) {
    const pending = deferred();
    const env = setupResumable({ splitExport: () => pending.promise });
    await env.importFile();
    await env.pickValue(env.top(), env.top(), 'JPY');
    // 其他入口替换根弹窗时字段页与工具箱一起关闭，不经过【取消】。
    const openOther = () => env.bridge.openModal(() => { const overlay = document.createElement('div'); overlay.appendChild(document.createElement('div')); return overlay; });
    const reopen = async () => {
      const parent = env.dialogs.createToolboxDialog();
      const { handle } = env.bridge.openModal(() => parent, { owner: 'toolbox' });
      await env.importFile(parent);
      return handle;
    };
    openOther();
    const handle = await reopen();
    assert(env.asksToResume(), '字段页被其他弹窗替换后仍可续接');
    await env.choose('confirm');
    equal(query(env.top(), '.toolbox-split-values-dropdown-btn').textContent, 'JPY', '恢复被替换前的选择');
    click(query(env.top(), '[data-action="complete"]'));
    handle.dispose();
    pending.resolve({ status: 'success', filePath: '/fixture/out.xlsx' }); await tick();
    await reopen();
    assert(!env.asksToResume() && env.reads.at(-1).scanKind === 'metadata', '工具箱被强制关闭后导出仍成功时不再询问');
    equal(env.errors, [], '没有宿主生命周期错误');
    env.dispose(); passed.push('续接：字段页被替换后保留，强制关闭期间导出成功则清除');
  }

  if (caseIndex === 31) {
    let failing = false;
    const env = setupResumable({ splitReadValues: async (request) => (failing
      ? { status: 'failed', message: '后台资源不足' }
      : { ...request, status: 'success', valuesState: 'complete', values: ['USD', 'EUR'] }) });
    await env.importFile();
    await env.pickValue(env.top(), env.top(), 'EUR');
    click(env.top());
    failing = true;
    await env.importFile(); await env.choose('confirm');
    assert(env.top().textContent.includes('后台资源不足') && query(env.top(), '[data-action="complete"]').disabled, '可选值读不回时提示重试，不能直接提交');
    click(env.top());
    await env.importFile(); await env.choose('confirm');
    failing = false;
    query(env.top(), '.toolbox-split-values-dropdown-btn').click(); await tick();
    equal(query(env.top(), '.toolbox-split-values-dropdown-btn').textContent, 'EUR', '重试后恢复原选择');
    assert(!query(env.top(), '[data-action="complete"]').disabled, '恢复后可以提交');
    env.dispose(); passed.push('续接：可选值暂时读不回时保留选择，重试后恢复');
  }

  if (caseIndex === 32) {
    let respond = null;
    const complete = (request) => ({ ...request, status: 'success', valuesState: 'complete', values: ['USD', 'EUR'] });
    const env = setupResumable({ splitReadValues: (request) => (respond ? respond(request) : Promise.resolve(complete(request))) });
    const valuesText = () => query(env.top(), '.toolbox-split-values-dropdown-btn').textContent;
    const toMultiple = () => change(query(env.top(), '[data-field="multiple-files-enabled"]'), true);
    await env.importFile();
    await env.pickValue(env.top(), env.top(), 'EUR');
    click(env.top());

    let release = null, reads = 0;
    respond = (request) => { reads += 1; return new Promise((resolve) => { release = () => resolve(complete(request)); }); };
    await env.importFile(); await env.choose('confirm');
    toMultiple();
    release(); await tick();
    equal([valuesText(), reads], ['EUR', 1], '读回前切到多文件：第一组仍是原来选的值，不重复读取');
    click(query(env.top(), '[data-action="cancel"]'));

    await env.importFile(); await env.choose('middle');
    respond = null;
    await env.pickValue(env.top(), env.top(), 'EUR');
    click(env.top());
    respond = () => Promise.resolve({ status: 'failed', message: '后台资源不足' });
    await env.importFile(); await env.choose('confirm');
    toMultiple();
    respond = null;
    query(env.top(), '.toolbox-split-values-dropdown-btn').click(); await tick();
    equal(valuesText(), 'EUR', '读取失败后切到多文件，重试成功仍是原来选的值');
    query(env.top(), '.toolbox-split-values-dropdown-btn').click();
    input(query(env.top(), '.toolbox-split-file-name-input'), '欧元');
    click(query(env.top(), '[data-action="complete"]')); await tick();
    equal(env.calls.exports[0].groups, [{ fileName: '欧元.xlsx', field: 'Currency', values: ['EUR'] }], '按原来选的值导出');
    env.dispose(); passed.push('续接：可选值读回前或读取失败时切换到多文件，保留原来选的值');
  }

  return passed;
}

module.exports = async ({ js, load, reset, assert, test }) => {
  const labels = ["读取锁、父子会话、单多模式替换、草稿转换、取消", "按行拆分、原 token、重复提交拒绝、busy、结果告警返回", "单字段选值导出与保存取消", "多文件合法命名、token 与重复提交拒绝", "按行计数与最大文件数校验", "强制销毁后的读取晚到无效", "强制销毁后的导出晚到无效", "Main stale 错误原样反馈、不重试旧 token", "空字段、空选、切字段重置不发导出", "多文件非法名、重复名、字段继承和一至八组边界", "缺读取身份先失败，预提交拒绝恢复可操作态", "合并成功取消失败、路径转义和二十条格式提示", "v2 默认首字段首次加载、失败重试、空列与 rows 独立", "v2 切列取消、迟到隔离、多组去重及独立选中项", "v2 单列加载中单文件切多文件", "v2 单列加载中多文件切单文件", "v2 双向切模式后失败可重试", "v2 删除共享请求发起组后其余组可选值提交", "v2 发起组改字段后其余组接纳原字段结果", "v2 模式交接后关闭取消共享请求且隔离迟到结果", "v2 迟到读取不覆盖其他分组缓存面板", "v2 两组乱序返回只打开最近请求的面板", "v2 旧请求先完成仍等待最近请求的面板", "v2 关闭面板使迟到打开意图失效且缓存可复用", "续接：误点空白并关闭工具箱后恢复单文件字段与值", "续接：恢复按行拆分的行数与原来选的值", "续接：可反复恢复多文件各组的文件名、字段和值", "续接：取消询问、重新选择文件与取消选择文件", "续接：源文件已变化时说明原因并转为重新选择文件", "续接：保存取消与导出失败后保留，导出成功或源文件已变化后清除", "续接：字段页被替换后保留，强制关闭期间导出成功则清除", "续接：可选值暂时读不回时保留选择，重试后恢复", "续接：可选值读回前或读取失败时切换到多文件，保留原来选的值"];
  for (let index = 0; index < labels.length; index += 1) {
    await test(labels[index], async () => {
      await reset();
      await load('src/renderer/dialogs/toolbox.js');
      const passed = await js(`(${runBrowserCase.toString()})(${index})`);
      assert.deepEqual(passed, [labels[index]]);
    });
  }
};
