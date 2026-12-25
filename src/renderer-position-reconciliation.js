(function initPositionReconciliationRenderer(global) {
  'use strict';

  // 平盘对账数据处理的主面板：五个入口按功能下拉选中的那一项分派。弹窗、任务、导入表格、渠道分工、账期与配置 / 数据管理的外壳
  //   两个功能共用；「平盘订单销账处理」（v3.2.34）自己的部分也在本文件，「平盘资金性质校验」（v3.2.37）自己的部分在
  //   renderer-position-fund-nature.js。功能下拉的其余两项仍提示后续开放。
  //   校验、配对、读写都在主进程的后台线程（main-process/position-recon/），这里只做交互。
  //   口径见 changes/v3.2.34/feat/position-order-writeoff/spec.md、changes/v3.2.37/feat/position-fund-nature-check/spec.md；
  //   原始文件与删除见 changes/v3.2.36/feat/position-writeoff-feedback/spec.md。
  const OWNER = 'position-reconciliation-process';
  const WRITEOFF_FUNCTION = 'position-order-writeoff';
  const FUND_FUNCTION = 'position-fund-nature-check';
  const BUSY_LABELS = Object.freeze({ import: '导入', run: '运行', adjust: '读取调整', confirm: '确认', export: '导出', settings: '保存', delete: '删除' });
  const TABS = Object.freeze({ config: '配置', data: '数据管理' });
  const GENERAL = '';
  const PAGE_SIZE = 200;
  const PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
  // 回导的待确认表不是（或看不出是）当前这次运行导出的：照填的内容采用，但要在确认框里说出来；确定是另一次运行的，点【确认】时再问一次。
  const ADJUST_SOURCE_NOTES = {
    other: '最近读入的待确认表是另一次运行导出的，不是当前这份结果的。请核对是否选错了文件；选错时请重新导入正确的那份。',
    unknown: '最近读入的待确认表里没有运行标识，看不出是不是当前这份结果导出的待确认表，请核对文件是否选对。'
  };
  const FOREIGN_TASK_POLL_MS = 2000;
  const PERIOD_TIPS = '账期用于批次编号与归档（如 2026-12v1），不筛选数据。';
  // 销账的调整填在待确认表的哪张 sheet、没有调整时的结果叫什么。
  const WRITEOFF_ADJUST = Object.freeze({ sheet: '调整销账订单', autoResult: '自动配对的结果' });
  const LINK_ID_TIP = '两行配成一对后，两行的关联ID 填同一个值：取这一对里先匹配到的那一笔（原表中靠前的一行）的业务主键或订单号。';

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }
  // 标签旁的 Tips（src/renderer/tips.js）；所在弹窗须调用一次 bindFloatingTips。
  const labelTipsHtml = (text) => global.__rendererTips.labelTipsHtml(text);
  const pad = (value) => String(value).padStart(2, '0');
  // 导入、运行、确认时间存的是 ISO 时刻，显示为本机时间。
  function localTime(iso) {
    const date = new Date(iso);
    if (!iso || Number.isNaN(date.getTime())) return String(iso || '');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  function sizeText(bytes) {
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return bytes < 1024 ** 3 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  }
  const clone = (value) => JSON.parse(JSON.stringify(value));
  // 选项的值要与原文逐字一致：换行写成字符引用，否则 HTML 解析会把 CRLF 归一成 LF，两个不同的渠道名会变成同一个值。
  const optionValue = (value) => escapeHtml(value).replace(/\r/g, '&#13;').replace(/\n/g, '&#10;');
  const optionsHtml = (items, selected, placeholder = '') => `${placeholder ? `<option value=""${selected ? '' : ' selected'}>${escapeHtml(placeholder)}</option>` : ''}${
    items.map((item) => {
      const [value, label] = Array.isArray(item) ? item : [item, item];
      return `<option value="${optionValue(value)}"${String(value) === String(selected ?? '') ? ' selected' : ''}>${escapeHtml(label)}</option>`;
    }).join('')}`;

  function createPositionReconciliationUI({ api, panel, modalHost }) {
    if (!api || !panel || !modalHost) throw new TypeError('平盘控制器缺少领域依赖');
    const document = panel.ownerDocument;
    let active = false;
    let entered = false;
    let disposed = false;
    let renderGeneration = 0;
    // 进行中的写入 / 导出调用数：大于 0 时不允许离开本模块。
    let pendingCalls = 0;
    let featureSeq = 0;
    const live = (generation = renderGeneration) => active && !disposed && generation === renderGeneration;
    // 主面板上的一次点击，到真正动手之前要先查一两次状态。期间又点了别的、换了功能、离开过本模块，或有任务开始了，之前那次点击作废。
    let intentSeq = 0;
    const startIntent = () => {
      const intent = ++intentSeq;
      const generation = renderGeneration;
      const feature = selectedFeature();
      return () => live(generation) && intent === intentSeq && feature !== null && selectedFeature() === feature && !state.busy;
    };
    const handles = new Set();
    const listeners = [];

    const elements = {
      functionSelect: panel.querySelector('#positionReconciliationFunctionSelect'),
      runBtn: panel.querySelector('#positionReconciliationRunBtn'),
      importBtn: panel.querySelector('#positionReconciliationTableManagerBtn'),
      exportBtn: panel.querySelector('#positionReconciliationLinkedTableManagerBtn'),
      configBtn: panel.querySelector('#positionReconciliationConfigBtn'),
      confirmBtn: panel.querySelector('#positionReconciliationExportBtn'),
      statusBox: panel.querySelector('#positionReconciliationStatusBox')
    };
    if (!elements.runBtn || !elements.importBtn || !elements.exportBtn || !elements.configBtn || !elements.confirmBtn) {
      throw new TypeError('平盘面板缺少入口');
    }
    // busy：本窗口发起、尚未返回的任务；view：主进程最近一次返回的状态（阶段、输入表、分工、账期、运行结果、最近批次），
    // feature：它是哪个功能的（见文末 features）。
    const state = { busy: null, cancelling: false, view: null, feature: null, busyListeners: new Set() };

    function bind(element, type, listener) {
      if (!element) return;
      const guarded = (...args) => { if (live()) return listener(...args); };
      element.addEventListener(type, guarded);
      listeners.push(() => element.removeEventListener(type, guarded));
    }
    function track(promise) {
      pendingCalls += 1;
      return Promise.resolve(promise).finally(() => { pendingCalls -= 1; });
    }
    const succeeded = (result) => Boolean(result && result.status === 'success');
    const failureText = (result, fallback) => (result && result.message ? String(result.message) : fallback);
    // 功能下拉选中的功能；还没开放的为 null。
    const selectedFeature = () => features.get(elements.functionSelect ? elements.functionSelect.value : WRITEOFF_FUNCTION) || null;
    const functionLabel = () => {
      const select = elements.functionSelect;
      const option = select && select.options ? select.options[select.selectedIndex] : null;
      return option ? String(option.textContent || '').trim() : '该功能';
    };
    const stage = () => (state.view ? state.view.stage : null);

    // 主进程还在做、但不是本窗口发起的任务（macOS 上运行期间关掉窗口再打开）：入口不可用，隔一会儿重读状态，做完后换成最新的提示。
    const foreignTask = () => (!state.busy && state.view && state.view.busy ? state.view.busy : null);
    let foreignTimer = null;
    function watchForeignTask() {
      if (foreignTimer !== null || !live() || !foreignTask()) return;
      foreignTimer = global.setTimeout(async () => {
        foreignTimer = null;
        if (!live() || !foreignTask()) return;
        await refreshView();
        if (!live() || state.busy) return;
        if (foreignTask()) watchForeignTask(); else showLatest();
      }, FOREIGN_TASK_POLL_MS);
    }

    function setStatus(message, tone = 'info') {
      if (!live()) return;
      const text = elements.statusBox && elements.statusBox.querySelector('.status-box-text');
      if (text) text.textContent = String(message || '');
      if (elements.statusBox) elements.statusBox.dataset.tone = tone;
    }

    // 还没导入的必需的表。按需的表（required 为 false）在运行时才查。
    const missingInputs = (view) => view.inputs.filter((item) => item.required !== false && !item.imported).map((item) => item.label);
    // 当前阶段下一步该做什么。
    function stageHint() {
      const { view, feature } = state;
      if (!view) return '';
      if (view.stage === 'missing-inputs') return `请点击【导入文件】导入：${missingInputs(view).join('、')}。`;
      if (view.stage === 'need-assignment') return '所需文件已导入，请点击【开始运行】选择渠道分工。';
      if (view.stage === 'need-period') return '请点击【开始运行】设置对账账期。';
      if (view.stage === 'ready') {
        const scope = `渠道分工「${view.selection.column}：${view.selection.value}」共 ${view.channels.length} 个换汇渠道，对账账期 ${view.period}`;
        return `${scope}${(feature.readyHint && feature.readyHint(view)) || '，可点击【开始运行】。'}`;
      }
      if (view.stage === 'pending-confirm' && view.run) {
        return `${feature.pendingHint(view.run.stats)}可点击【导出文件】导出待确认表核对，确认无误后点击【结果确认】。`;
      }
      if (view.stage === 'confirmed' && view.latestBatch) return feature.confirmedHint(view.latestBatch);
      return '';
    }
    // note：刚完成的动作要说明的话（{ text, tone }）；出错时只显示错误，其余在后面接上下一步提示。
    function showStage(note = null) {
      if (!live()) return;
      if (!selectedFeature()) { setStatus(`「${functionLabel()}」将在后续版本开放，敬请期待。`, 'info'); return; }
      if (note && (note.tone === 'error' || note.tone === 'warning')) { setStatus(note.text, note.tone); return; }
      if (foreignTask()) { setStatus(`正在${BUSY_LABELS[foreignTask()] || '处理'}，完成后会更新这里的提示。`, 'info'); return; }
      // 对账单里有行在不止一个文件中出现：换掉这份对账单之前一直提示；结果已确认、只剩导出时不再提示。
      const warnings = state.view && stage() !== 'confirmed'
        ? state.view.inputs.filter((item) => item.warning).map((item) => `注意：「${item.label}」${item.warning}。`) : [];
      const text = [note && note.text, stageHint(), ...warnings].filter(Boolean).join(' ');
      setStatus(text || '欢迎使用小助手', warnings.length ? 'warning' : note ? note.tone || 'success' : 'info');
    }
    // 上一个窗口发起的导入，做完时那个窗口已经关掉：在这里补上它的结果（没通过校验、有重复行等），每个窗口显示一次。显示了返回 true。
    let reportedImport = null;
    function showLatest() {
      const missed = state.view && state.view.missedImport;
      if (!missed || missed.id === reportedImport || foreignTask() || !selectedFeature()) { showStage(); return false; }
      reportedImport = missed.id;
      // 正开着别的弹窗时不去顶掉它，只写进状态框。
      showStage(importNote(missed, !modalHost.getTop()));
      return true;
    }

    // 导入进行中时【导入文件】变为【取消导入】，其余入口不可用。
    function applyButtons() {
      const usable = selectedFeature() !== null;
      const importing = state.busy === 'import';
      const busy = Boolean(state.busy || foreignTask());
      watchForeignTask();
      elements.importBtn.textContent = importing ? '取消导入' : '导入文件';
      elements.importBtn.disabled = importing ? state.cancelling : busy;
      elements.runBtn.disabled = busy;
      elements.configBtn.disabled = busy;
      elements.exportBtn.disabled = busy || (usable && !['pending-confirm', 'confirmed'].includes(stage()));
      elements.confirmBtn.disabled = busy || (usable && stage() !== 'pending-confirm');
      if (elements.functionSelect) elements.functionSelect.disabled = busy;
      for (const listener of state.busyListeners) listener();
    }

    async function refreshView() {
      const generation = renderGeneration;
      const { feature } = state;
      if (!live(generation)) return null;
      try {
        const result = await feature.api.getState();
        if (live(generation) && feature === state.feature && succeeded(result)) { state.view = result; applyButtons(); }
        return result;
      } catch (_error) {
        return null;
      }
    }

    // 弹窗骨架：通用弹窗卡片，标题栏之后依次是正文与通栏底栏。titleTips 是标题旁的悬停说明，headerExtraHtml 放在标题与关闭按钮之间（页签）。
    function mountDialog({ title, titleTips = '', className = '', contentHtml = '', headerExtraHtml = '', initialFocusSelector = '', onClose, canClose, parent = undefined }) {
      if (!live()) {
        if (typeof onClose === 'function') Promise.resolve().then(() => onClose({ status: 'cancelled', reason: 'disposed' }));
        return null;
      }
      const current = parent === undefined ? modalHost.getTop() : parent;
      const ancestor = current && current.owner === OWNER ? current : null;
      let modal;
      const factory = () => {
        const overlay = document.createElement('div');
        overlay.className = 'modal-overlay';
        const dialog = document.createElement('section');
        dialog.className = `modal-card position-recon-card ${className}`.trim();
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('aria-label', title);
        dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">${escapeHtml(title)}${titleTips ? global.__rendererTips.titleTipsHtml(titleTips) : ''}</div>
          ${headerExtraHtml}
          <button class="icon-close" type="button" data-action="close" aria-label="关闭">×</button>
        </div>
        ${contentHtml}
      `;
        overlay.appendChild(dialog);
        modal = {
          overlay,
          dialog,
          close: (outcome) => modal.handle.close(outcome && outcome.status ? outcome : undefined),
          submit: (value) => modal.handle.close({ status: 'submitted', value }),
          isCurrent: () => live() && modal.handle.isOpen()
        };
        dialog.querySelector('[data-action="close"]').addEventListener('click', () => modal.close());
        return {
          overlay,
          dialog,
          canClose,
          dismiss: { escape: true, backdrop: true },
          initialFocus: () => (initialFocusSelector && dialog.querySelector(initialFocusSelector))
            || dialog.querySelector('select:not(:disabled), input:not(:disabled), button:not([data-action="close"]):not(:disabled)'),
          onMount(handle) {
            modal.handle = handle;
            if (typeof onClose === 'function') handle.closed.then(onClose).catch(() => {});
          }
        };
      };
      const opened = ancestor ? modalHost.push(ancestor, factory) : modalHost.openRoot(factory, { owner: OWNER });
      if (opened.status === 'blocked') {
        if (typeof onClose === 'function') Promise.resolve().then(() => onClose({ status: 'cancelled', reason: 'replaced' }));
        return null;
      }
      handles.add(opened.handle);
      opened.handle.closed.then(() => handles.delete(opened.handle));
      return modal;
    }

    // 有结果的弹窗：提交时得到提交的值，取消 / 被关闭时得到 null。
    function openValueDialog(options, setup) {
      return new Promise((resolve) => {
        const modal = mountDialog({
          ...options,
          onClose: (outcome) => resolve(outcome && outcome.status === 'submitted' ? outcome.value : null)
        });
        if (modal) setup(modal);
      });
    }

    const listHtml = (lines) => (lines.length ? `<ul class="position-recon-detail-list">${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>` : '');

    function showMessage(title, message, { tone = 'info', detailLines = [], note = '' } = {}) {
      return openValueDialog({
        title,
        contentHtml: `
        <div class="position-recon-dialog-body">
          <p class="position-recon-message" data-tone="${escapeHtml(tone)}">${escapeHtml(message)}</p>
          ${listHtml(detailLines)}
          ${note ? `<p class="position-recon-note">${escapeHtml(note)}</p>` : ''}
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="confirm">确定</button>
        </div>
      `
      }, (modal) => {
        modal.dialog.querySelector('[data-action="confirm"]').addEventListener('click', () => modal.close());
      });
    }

    // 确认弹窗：确认得到 true。focusCancel 时默认按钮为【取消】（用于有风险的操作）。
    function confirmDialog({ title, message, detailLines = [], warning = '', note = '', confirmText = '确认', danger = false, focusCancel = false }) {
      return openValueDialog({
        title,
        initialFocusSelector: focusCancel ? '[data-action="cancel"]' : '[data-action="confirm"]',
        contentHtml: `
        <div class="position-recon-dialog-body">
          <p class="position-recon-message">${escapeHtml(message)}</p>
          ${listHtml(detailLines)}
          ${warning ? `<p class="position-recon-warning">${escapeHtml(warning)}</p>` : ''}
          ${note ? `<p class="position-recon-note">${escapeHtml(note)}</p>` : ''}
        </div>
        <div class="dialog-actions right">
          <button class="${danger ? 'danger-btn' : 'primary-btn'} small" type="button" data-action="confirm">${escapeHtml(confirmText)}</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>
      `
      }, (modal) => {
        modal.dialog.querySelector('[data-action="confirm"]').addEventListener('click', () => modal.submit(true));
        modal.dialog.querySelector('[data-action="cancel"]').addEventListener('click', () => modal.close());
      }).then((value) => value === true);
    }

    function showRejected(title, result) {
      const errors = Array.isArray(result.errors) ? result.errors : [];
      const more = result.errorCount > errors.length ? `这里列出前 ${errors.length} 处。` : '';
      return showMessage(title, `${failureText(result, `有 ${result.errorCount} 处不合格`)}。${more}`, {
        tone: 'error',
        detailLines: errors.map((item) => [item.row ? `第 ${item.row} 行` : '', item.message].filter(Boolean).join('：'))
      });
    }

    // 一次后台任务：期间入口不可用；结束后刷新状态并在状态框接上下一步提示。task 返回要说明的话（{ text, tone }）或 null。
    async function runTask(kind, task) {
      if (state.busy || !live()) return null;
      const generation = renderGeneration;
      state.busy = kind;
      state.cancelling = false;
      applyButtons();
      let note = null;
      let outcome = null;
      try {
        outcome = await task(generation);
        note = outcome && outcome.note ? outcome.note : null;
      } catch (error) {
        const message = error && error.message ? error.message : String(error);
        note = { text: `${BUSY_LABELS[kind]}失败：${message}`, tone: 'error' };
        if (live(generation)) showMessage(`${BUSY_LABELS[kind]}失败`, message, { tone: 'error' });
      } finally {
        state.busy = null;
        state.cancelling = false;
        // 任务期间读到的状态里 busy 就是它自己，做完了去掉。
        if (state.view && state.view.busy) state.view = { ...state.view, busy: null };
        if (live()) applyButtons();
        const fresh = await refreshView();
        if (live(generation) && !succeeded(fresh) && state.view && ['import', 'settings', 'delete'].includes(kind) && outcome && succeeded(outcome.result)) {
          // 已经写进去了，只是没读到最新状态：换成已知的新设置，阶段算不出来就空着——不能留着已作废的结果和它的提示、入口。
          const { selection = state.view.selection, channels = state.view.channels, period = state.view.period } = outcome.result;
          state.view = { ...state.view, stage: null, run: null, ...(kind === 'settings' ? { selection, channels, period } : {}) };
          applyButtons();
          note = { text: `${note ? note.text : ''}没有读到最新状态，请稍后再操作。`, tone: 'warning' };
        }
        if (live(generation) && !(outcome && outcome.silent)) showStage(note);
      }
      return outcome;
    }
    // 主进程正在做别的事（另一个窗口或上一步尚未结束）时返回 busy。
    function failureNote(title, result, fallback) {
      const tone = result && result.status === 'busy' ? 'warning' : 'error';
      const text = failureText(result, fallback);
      showMessage(title, text, { tone });
      return { text: `${title}：${text}`, tone };
    }
    // 会让未确认结果作废的写入之前调用：先读一次最新状态再判断（手里的状态可能没读到，或已经过时）。
    // 返回要显示的警告（没有则为空字符串）；读不到状态时提示并返回 null，调用方停下。action：这次要做的事，用在提示里；
    // shared：改的是两个功能共用的表或设置，另一个功能未确认的结果也会作废。
    async function freshDiscardWarning({ action = '保存', shared = false } = {}) {
      const generation = renderGeneration;
      const fresh = await refreshView();
      if (!live(generation)) return null;
      if (!succeeded(fresh)) {
        showMessage('读取状态失败', `读取当前状态失败，无法判断是否有尚未确认的运行结果，本次没有${action}。请稍后再试。`, { tone: 'error' });
        return null;
      }
      // 后台还在做别的事（例如上一个窗口发起的运行）：做完后结果会变，现在问的不算数。
      if (foreignTask()) {
        showMessage('请稍候', `正在${BUSY_LABELS[foreignTask()] || '处理'}，完成后再操作。本次没有${action}。`, { tone: 'warning' });
        return null;
      }
      const own = stage() === 'pending-confirm';
      return `${own ? '当前尚未确认的运行结果（含已读入的调整）会作废，需要重新运行。' : ''}${shared && state.view.peerRun
        ? `「${state.feature.peerLabel}」尚未确认的运行结果${own ? '也' : ''}会作废，需要重新运行。` : ''}`;
    }
    // 没读到状态（进入模块时、或上一次写入之后）：打开弹窗前补读一次，仍读不到、或后台还在做别的事就不打开。
    function withView(open) {
      const still = startIntent();
      if (state.view && stage()) return open();
      return refreshView().then((fresh) => {
        if (!still()) return null;
        if (!succeeded(fresh)) return showMessage('读取状态失败', '读取当前状态失败，请稍后再试。', { tone: 'error' });
        return showLatest() || foreignTask() ? null : open();
      });
    }

    // —— 导入文件 ——

    // 一次导入的结果：返回状态框里的话，withDialog 时另弹窗说明不合格的行、需要核对的地方。
    function importNote(result, withDialog = true) {
      if (result && result.status === 'rejected') {
        if (withDialog) showRejected('导入未通过校验', result);
        return { text: failureText(result, '导入未通过校验'), tone: 'error' };
      }
      if (!succeeded(result)) {
        if (withDialog) return failureNote('导入失败', result, '导入未完成');
        return { text: `导入失败：${failureText(result, '导入未完成')}`, tone: 'error' };
      }
      if (!result.warning) return { text: `${result.message}。`, tone: 'success' };
      if (withDialog) showMessage('请核对导入的文件', `${result.message}。`, { tone: 'warning', detailLines: [`${result.warning}。`] });
      return { text: `${result.message}。${result.warning}。`, tone: 'warning' };
    }

    function importInput(kind) {
      return runTask('import', async (generation) => {
        setStatus('正在导入所选文件，请稍候…', 'info');
        const result = await track(state.feature.api.importFile({ kind }));
        if (!live(generation)) return { result };
        // 在系统选文件框里点了取消（没有 message）：不另加说明，但要把“正在导入”换回当前阶段的提示。
        if (result && result.status === 'cancelled') return { result, note: result.message ? { text: '已取消导入，原有数据不变。', tone: 'info' } : null };
        return { result, note: importNote(result) };
      });
    }

    async function cancelImport() {
      if (state.cancelling) return;
      state.cancelling = true;
      applyButtons();
      setStatus('正在取消导入…', 'warning');
      try {
        const outcome = await state.feature.api.cancel();
        // 主进程还没受理导入（文件选择框尚未弹出）：这次取消没有生效，恢复按钮，选好文件后可以再取消。
        if (outcome && outcome.status === 'idle' && state.busy === 'import' && live()) {
          state.cancelling = false;
          applyButtons();
          setStatus('尚未开始读取文件，选好文件后可再点【取消导入】', 'info');
        }
      } catch (_error) {
        state.cancelling = false;
        if (live()) applyButtons();
      }
    }

    const inputOf = (kind) => (state.view ? state.view.inputs.find((input) => input.kind === kind) : null) || null;
    const isSharedInput = (kind) => Boolean(inputOf(kind) && inputOf(kind).shared);
    // 换掉或删除一张表时另外会清掉的东西。
    const clearedText = (kind) => (state.feature.clearedText ? state.feature.clearedText(kind, state.view) : '');
    const importVerb = (item) => (state.feature.importVerb && state.feature.importVerb(item)) || (item.imported ? '重新导入' : '导入');
    // 会让未确认的运行结果作废、或会清掉别的表时，先确认再导入。
    async function confirmReimport(kind) {
      const discard = await freshDiscardWarning({ shared: isSharedInput(kind) });
      if (discard === null) return false;
      const item = inputOf(kind);
      const warning = item ? `${clearedText(kind)}${discard}` : '';
      if (!warning) return true;
      const verb = importVerb(item);
      return confirmDialog({ title: verb, message: `确认${verb}「${item.label}」？`, warning, confirmText: verb, focusCancel: true });
    }

    // 输入表各一行；actionHtml(item) 给出「操作」列的内容。导入弹窗与「配置 → 导入文件」共用。
    // 有按需的表时分「必需」「按需」两段；不在这里导入的（external）也列出来，没有操作。
    const inputTableHtml = `
          <div class="table-wrapper position-recon-table-wrap">
            <table class="data-table position-recon-input-table">
              <thead><tr><th>文件</th><th class="position-recon-center">状态</th><th class="number">行数</th><th>导入时间</th><th>操作</th></tr></thead>
              <tbody data-role="inputs"></tbody>
            </table>
          </div>`;
    const inputRowHtml = (item, actionHtml) => {
      const note = state.feature.inputNote ? state.feature.inputNote(item) : '';
      // 按需的表，当前用不到时不标成待办。
      const tone = item.imported ? 'done' : item.required === false && !item.neededRows ? 'idle' : 'todo';
      return `
          <tr>
            <td class="position-recon-wrap"><div>${escapeHtml(item.label)}${item.shared ? '<span class="position-recon-tag">共用</span>' : ''}</div>${item.fileName ? `<div class="position-recon-sub">${escapeHtml(item.fileName)}</div>` : ''}${
  note ? `<div class="position-recon-sub">${escapeHtml(note)}</div>` : ''}</td>
            <td class="position-recon-center"><span class="position-recon-state" data-state="${tone}">${item.imported ? '已导入' : '未导入'}</span></td>
            <td class="number">${item.imported ? escapeHtml(item.rowCount) : ''}</td>
            <td>${item.imported ? escapeHtml(localTime(item.importedAt)) : ''}</td>
            <td class="position-recon-row-actions">${item.external ? '' : actionHtml(item)}</td>
          </tr>`;
    };
    function inputRowsHtml(actionHtml) {
      const { view } = state;
      if (!view) return '';
      const items = [...view.inputs, ...(view.accounts ? [{ ...view.accounts, kind: 'account', required: false, external: true }] : [])];
      const rows = (list) => list.map((item) => inputRowHtml(item, actionHtml)).join('');
      const optional = items.filter((item) => item.required === false);
      if (!optional.length) return rows(items);
      const group = (title, list) => `
          <tr class="position-recon-group-row"><th colspan="5" scope="colgroup">${title}</th></tr>${rows(list)}`;
      return `${group('必需', items.filter((item) => item.required !== false))}${group('按需', optional)}`;
    }

    function openImportDialog() {
      const modal = mountDialog({
        title: '导入文件',
        titleTips: state.feature.importTips,
        parent: null,
        className: 'position-recon-import-card',
        canClose: () => !state.busy,
        contentHtml: `
        <div class="position-recon-dialog-body">
          <p class="position-recon-note">重新导入会整表替换原有数据。</p>${inputTableHtml}
        </div>
        <div class="dialog-actions right">
          <button class="secondary-btn small" type="button" data-action="cancel-import" hidden>取消导入</button>
          <button class="secondary-btn small" type="button" data-action="return">返回</button>
        </div>
      `
      });
      if (!modal) return null;
      const body = modal.dialog.querySelector('[data-role="inputs"]');
      const cancelButton = modal.dialog.querySelector('[data-action="cancel-import"]');
      const returnButton = modal.dialog.querySelector('[data-action="return"]');
      const draw = () => {
        if (!modal.handle.isOpen()) return;
        body.innerHTML = inputRowsHtml((item) => `<button class="text-action" type="button" data-kind="${escapeHtml(item.kind)}"${state.busy ? ' disabled' : ''}>${importVerb(item)}</button>`);
        cancelButton.hidden = state.busy !== 'import';
        cancelButton.disabled = state.cancelling;
        returnButton.disabled = Boolean(state.busy);
      };
      state.busyListeners.add(draw);
      modal.handle.closed.then(() => state.busyListeners.delete(draw));
      body.addEventListener('click', async (event) => {
        const button = event.target.closest('[data-kind]');
        if (!button || state.busy) return;
        if (!(await confirmReimport(button.dataset.kind)) || !modal.isCurrent()) return;
        await importInput(button.dataset.kind);
      });
      cancelButton.addEventListener('click', cancelImport);
      returnButton.addEventListener('click', () => modal.close());
      draw();
      return modal;
    }

    function handleImport() {
      if (state.busy === 'import') return cancelImport();
      return withView(openImportDialog);
    }

    // —— 渠道分工 ——

    // 渠道分工、对账账期是两个功能共用的设置。
    const sharedText = () => `与「${state.feature.peerLabel}」共用，改了两边都变。`;

    // 两个下拉：左为名称带“分工”的列，右为该列的取值；下方列出对应的换汇渠道。返回读取当前选择的函数。
    function mountAssignmentFields(container, data, onChange = () => {}) {
      const selection = data.selection || {};
      const first = data.options.find((option) => option.column === selection.column) || data.options[0];
      container.innerHTML = `
        <div class="position-recon-pair-fields">
          <label><span>分工字段</span><select class="position-recon-input" data-field="column">${optionsHtml(data.options.map((option) => option.column), first ? first.column : '')}</select></label>
          <label><span>分工</span><select class="position-recon-input" data-field="value"></select></label>
        </div>
        <div class="position-recon-channel-preview" data-role="channels" aria-live="polite"></div>`;
      const columnSelect = container.querySelector('[data-field="column"]');
      const valueSelect = container.querySelector('[data-field="value"]');
      const preview = container.querySelector('[data-role="channels"]');
      const current = () => {
        const option = data.options.find((item) => item.column === columnSelect.value);
        const value = option ? option.values.find((item) => item.value === valueSelect.value) : null;
        return { column: columnSelect.value, value: valueSelect.value, channels: value ? value.channels : [] };
      };
      const drawChannels = () => {
        const { channels } = current();
        preview.innerHTML = channels.length
          ? `<span class="position-recon-sub">对应 ${channels.length} 个换汇渠道：</span>${channels.map((channel) => `<span class="position-recon-chip">${escapeHtml(channel)}</span>`).join('')}`
          : '<span class="position-recon-sub">请选择分工</span>';
      };
      const drawValues = (selected) => {
        const option = data.options.find((item) => item.column === columnSelect.value);
        valueSelect.innerHTML = optionsHtml(option ? option.values.map((item) => item.value) : [], selected, '请选择');
        drawChannels();
      };
      columnSelect.addEventListener('change', () => { drawValues(''); onChange(); });
      valueSelect.addEventListener('change', () => { drawChannels(); onChange(); });
      drawValues(first && first.column === selection.column ? selection.value : '');
      return current;
    }

    // 保存渠道分工：先弹确认框列出对应的换汇渠道。成功返回 true。isCurrent：发起保存的弹窗还开着；中途关掉了就不再往下做。
    async function saveAssignment(choice, isCurrent) {
      if (!choice.value || !choice.channels.length) { showMessage('渠道分工', '请先选择分工字段与分工。', { tone: 'warning' }); return false; }
      const warning = await freshDiscardWarning({ shared: true });
      if (warning === null || !isCurrent()) return false;
      const agreed = await confirmDialog({
        title: '确认渠道分工',
        message: `「${choice.column}：${choice.value}」对应以下 ${choice.channels.length} 个换汇渠道，运行时只处理这些渠道的数据：`,
        detailLines: choice.channels,
        warning
      });
      if (!agreed || !isCurrent()) return false;
      const outcome = await runTask('settings', async () => {
        const result = await track(state.feature.api.saveAssignment({ column: choice.column, value: choice.value }));
        if (succeeded(result)) return { result, note: { text: `${result.message}。`, tone: 'success' } };
        return { result, note: failureNote('保存失败', result, '渠道分工未保存') };
      });
      return Boolean(outcome && succeeded(outcome.result));
    }

    async function chooseAssignment(still) {
      let data;
      try { data = await state.feature.api.getAssignment(); } catch (error) { data = { status: 'error', message: error && error.message ? error.message : String(error) }; }
      if (!still()) return false;
      if (!succeeded(data) || !data.options.length) {
        showMessage('选择渠道分工', failureText(data, '平盘渠道分工表里没有可用的分工，请重新导入。'), { tone: 'error' });
        return false;
      }
      const choice = await openValueDialog({
        title: '选择渠道分工',
        titleTips: `选择你负责的分工，运行时只处理对应换汇渠道的数据。之后可在【配置/数据管理】的「渠道分工」里调整。\n${sharedText()}`,
        className: 'position-recon-assignment-card',
        contentHtml: `
        <div class="position-recon-dialog-body">
          <div data-role="fields"></div>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="confirm">确认</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>
      `
      }, (modal) => {
        const current = mountAssignmentFields(modal.dialog.querySelector('[data-role="fields"]'), data);
        let saving = false;
        modal.dialog.querySelector('[data-action="confirm"]').addEventListener('click', async () => {
          if (saving) return;
          saving = true;
          try {
            const picked = current();
            if (await saveAssignment(picked, modal.isCurrent) && modal.isCurrent()) modal.submit(picked);
          } finally { saving = false; }
        });
        modal.dialog.querySelector('[data-action="cancel"]').addEventListener('click', () => modal.close());
      });
      return Boolean(choice);
    }

    // —— 对账账期 ——

    function periodFieldsHtml(initial) {
      const match = String(initial || '').match(PERIOD_RE);
      const currentYear = new Date().getFullYear();
      const years = [...new Set([currentYear - 1, currentYear, currentYear + 1, ...(match ? [Number(match[1])] : [])])].sort((left, right) => left - right);
      const months = Array.from({ length: 12 }, (_, index) => [pad(index + 1), `${index + 1} 月`]);
      return `
        <div class="position-recon-month-fields">
          <select class="position-recon-input" data-field="period-year" aria-label="年份">${optionsHtml(years.map((year) => [year, `${year} 年`]), match ? match[1] : '', '年份')}</select>
          <select class="position-recon-input" data-field="period-month" aria-label="月份">${optionsHtml(months, match ? match[2] : '', '月份')}</select>
        </div>
        <p class="position-recon-field-error" data-role="period-error" hidden></p>`;
    }
    function readPeriod(container) {
      const value = `${container.querySelector('[data-field="period-year"]').value}-${container.querySelector('[data-field="period-month"]').value}`;
      const error = container.querySelector('[data-role="period-error"]');
      const valid = PERIOD_RE.test(value);
      error.textContent = valid ? '' : '请选择有效的对账账期';
      error.hidden = valid;
      return valid ? value : null;
    }
    async function savePeriod(period) {
      const outcome = await runTask('settings', async () => {
        const result = await track(state.feature.api.savePeriod({ period }));
        if (succeeded(result)) return { result, note: { text: `${result.message}。`, tone: 'success' } };
        return { result, note: failureNote('保存失败', result, '对账账期未保存') };
      });
      return Boolean(outcome && succeeded(outcome.result));
    }
    async function choosePeriod() {
      const period = await openValueDialog({
        title: '对账账期设置',
        titleTips: `${PERIOD_TIPS}\n${sharedText()}`,
        className: 'position-recon-compact-card',
        initialFocusSelector: '[data-field="period-year"]',
        contentHtml: `
        <div class="position-recon-dialog-body">
          ${periodFieldsHtml(state.view && state.view.period)}
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="confirm">确定</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>
      `
      }, (modal) => {
        const submit = async () => {
          const value = readPeriod(modal.dialog);
          if (value && await savePeriod(value) && modal.isCurrent()) modal.submit(value);
        };
        modal.dialog.querySelector('[data-action="confirm"]').addEventListener('click', submit);
        modal.dialog.querySelector('[data-action="cancel"]').addEventListener('click', () => modal.close());
        modal.dialog.querySelectorAll('select').forEach((select) => select.addEventListener('keydown', (event) => { if (event.key === 'Enter') submit(); }));
      });
      return Boolean(period);
    }

    // —— 开始运行 ——

    async function handleRun() {
      if (state.busy) return null;
      const still = startIntent();
      const fresh = await refreshView();
      if (!still()) return null;
      if (!succeeded(fresh)) { showMessage('读取状态失败', '读取当前状态失败，本次没有运行。请稍后再试。', { tone: 'error' }); return null; }
      if (foreignTask()) { showStage(); return null; }
      const view = state.view;
      if (view.stage === 'missing-inputs') {
        showMessage('无法运行', '请先点击【导入文件】导入以下文件：', { tone: 'warning', detailLines: missingInputs(view) });
        return null;
      }
      // 首次使用：依次选择渠道分工、设置对账账期，然后回到主面板，由用户再点【开始运行】。
      if (view.stage === 'need-assignment' || view.stage === 'need-period') {
        if (view.stage === 'need-assignment' && !(await chooseAssignment(still))) return null;
        if (still() && stage() === 'need-period') await choosePeriod();
        return null;
      }
      if (view.configError) {
        showMessage('无法运行', `${state.feature.configName}无效，请到【配置/数据管理】检查：${view.configError}`, { tone: 'error' });
        return null;
      }
      if (view.stage === 'pending-confirm') {
        const agreed = await confirmDialog({ title: '重新运行', message: '当前有尚未确认的运行结果，重新运行会覆盖它。',
          warning: view.run && view.run.adjustments ? '已读入的调整会一并清空，需要重新导入。' : '', confirmText: '重新运行', focusCancel: true });
        if (!agreed || !still()) return null;
      } else if (view.stage === 'confirmed') {
        const agreed = await confirmDialog({ title: '再次运行', message: `批次 ${view.latestBatch.batchNo} 已确认。再次运行并确认会生成新的批次，原批次保留。`, confirmText: '运行' });
        if (!agreed || !still()) return null;
      }
      return startRun();
    }
    // options：这次运行另带的参数（如跳过缺少的买入方流水）。
    async function startRun(options) {
      const { feature, view } = state;
      const outcome = await runTask('run', async (generation) => {
        setStatus(`正在运行（账期 ${view.period}，${view.channels.length} 个换汇渠道），请稍候…`, 'info');
        const result = await track(options ? feature.api.run(options) : feature.api.run());
        if (!live(generation)) return { result };
        if (succeeded(result)) {
          // 界面立即换成这次的结果，不等随后的状态刷新（刷新失败时确认框不能还显示上一份结果的行数与调整）。
          if (state.view) state.view = { ...state.view, run: result.run, stage: 'pending-confirm' };
          return { result, note: { text: `运行完成。${feature.runNote(result.run.stats)}`, tone: 'success' } };
        }
        if (result && ['missing-inputs', 'need-assignment', 'need-period'].includes(result.status)) return { result, note: { text: result.message, tone: 'warning' } };
        // 缺东西、要用户决定怎么办的（各功能自己的）：先把任务收尾，再弹框问。
        if (result && feature.runBlocked && feature.runBlocked[result.status]) return { result, blocked: true, note: { text: `${result.message}。`, tone: 'warning' } };
        return { result, note: failureNote('运行失败', result, '运行未完成') };
      });
      if (outcome && outcome.blocked && live() && !state.busy) {
        // 运行期间打开了别的弹窗（设置、工具箱等）：不去顶掉它，里面可能有没保存的内容。
        if (modalHost.getTop()) setStatus(`${outcome.result.message}。请先关闭打开着的窗口，再点击【开始运行】处理。`, 'warning');
        else feature.runBlocked[outcome.result.status](outcome.result);
      }
      return outcome;
    }

    // —— 导出文件 ——

    function exportFile(request = {}) {
      return runTask('export', async (generation) => {
        const result = await track(state.feature.api.exportFile(request));
        if (!live(generation)) return { result };
        if (result && result.status === 'cancelled') return { result, silent: true };
        if (succeeded(result)) return { result, note: { text: `${result.message}。`, tone: 'success' } };
        return { result, note: failureNote('导出失败', result, '导出未完成') };
      });
    }

    function exportOriginal(id) {
      return runTask('export', async (generation) => {
        const result = await track(state.feature.api.exportOriginal({ id }));
        if (!live(generation)) return { result };
        if (result && result.status === 'cancelled') return { result, silent: true };
        if (succeeded(result)) return { result, note: { text: `${result.message}。`, tone: 'success' } };
        return { result, note: failureNote('导出失败', result, '导出未完成') };
      });
    }
    // 删除批次、待确认结果或输入表。request 带着界面上那一份的标识，主进程核对不上时不删。
    function deleteData(request) {
      return runTask('delete', async (generation) => {
        const result = await track(state.feature.api.deleteData(request));
        if (!live(generation)) return { result };
        if (succeeded(result)) return { result, note: { text: `${result.message}。`, tone: 'success' } };
        return { result, note: failureNote('删除失败', result, '没有删除') };
      });
    }

    // —— 结果确认 ——

    // 行数去向：所选渠道的行里，处理结果不是「未处理」的不参与。
    function coverageText(stats) {
      const skipped = stats.rows - stats.participated;
      return skipped > 0 ? `所选渠道共 ${stats.rows} 行，其中 ${skipped} 行处理结果不是「未处理」、不参与；` : '';
    }
    function sharedLinkText(stats) {
      return [stats.sharedLinkIds ? `有 ${stats.sharedLinkIds} 个关联ID 被两行以上共用，差错中心会把它们当成同一组销账，请核对。` : '',
        stats.unbalancedLinkIds ? `调整后有 ${stats.unbalancedLinkIds} 个关联ID 下只有一行，或两行不是同一渠道、同一订单类型里买卖相反互抵的一对，请核对后再确认。` : ''].join('');
    }

    // 最近一次回导的文件要提醒的：不是当前这份结果的，或替换、清空了此前读入的调整（replacedRows 行）。
    // sheet：调整填在哪张 sheet；autoResult：没有调整时的结果叫什么。
    function adjustFileHtml(run, { sheet, autoResult }) {
      const { source = '', replacedRows = 0 } = run.adjustFile || {};
      return `
        ${ADJUST_SOURCE_NOTES[source] ? `<p class="position-recon-warning" data-role="adjust-source">${ADJUST_SOURCE_NOTES[source]}</p>` : ''}
        ${replacedRows ? `<p class="position-recon-warning" data-role="replaced-adjustments">${run.adjustments
          ? `这次回导替换了此前读入的 ${replacedRows} 行调整，以下按新的调整计算。`
          : `这次回导的「${sheet}」里没有数据，已清空此前读入的 ${replacedRows} 行调整，恢复为${autoResult}。`}</p>` : ''}`;
    }
    // 还没有调整时的说明：读入过一份、里面没有调整的，写明是哪一份。
    const noAdjustmentText = (run) => (run.adjustFile && run.adjustFile.fileName ? `已读入「${run.adjustFile.fileName}」，里面没有调整。` : '尚未导入调整。');

    function writeoffSummaryHtml(run) {
      const stats = run.stats;
      const adjustments = run.adjustments;
      return `
        <p class="position-recon-message">账期 ${escapeHtml(run.period)}，${run.channels.length} 个换汇渠道：${coverageText(stats)}待销账 ${stats.participated} 行，将销账 ${stats.writtenOff} 行，未命中 ${stats.missed} 行。</p>${sharedLinkText(stats) ? `
        <p class="position-recon-warning">${sharedLinkText(stats)}</p>` : ''}
        <div class="table-wrapper position-recon-table-wrap">
          <table class="data-table position-recon-summary-table">
            <thead><tr><th>换汇渠道</th><th class="number">待销账</th><th class="number">精准命中</th><th class="number">模糊命中</th><th class="number">人工调整</th><th class="number">未命中</th></tr></thead>
            <tbody>${(stats.perChannel || []).map((item) => `
              <tr><td>${escapeHtml(item.channel)}</td><td class="number">${item.participated}</td><td class="number">${item.precise}</td>
                <td class="number">${item.fuzzy}</td><td class="number">${item.manual}</td><td class="number">${item.missed}</td></tr>`).join('')}</tbody>
          </table>
        </div>${adjustFileHtml(run, WRITEOFF_ADJUST)}
        <p class="position-recon-note">${adjustments
          ? `已读入调整「${escapeHtml(adjustments.fileName)}」共 ${adjustments.rows} 行：新增销账 ${adjustments.added} 行，改值 ${adjustments.changed} 行，取消销账 ${adjustments.cancelled} 行${adjustments.unchanged ? `，与自动结果相同 ${adjustments.unchanged} 行` : ''}${adjustments.halfPairs ? `；其中 ${adjustments.halfPairs} 行只调整了一对中的一行，请核对另一行` : ''}。`
          : escapeHtml(noAdjustmentText(run))}</p>
        <p class="position-recon-warning">如有调整，请把调整后的行粘贴到待确认表的「调整销账订单」sheet，再点左下角【导入文件】。销账类型与关联ID 都填表示按所填值销账，都留空表示取消该行销账。</p>`;
    }

    function openConfirmDialog() {
      const { feature } = state;
      const modal = mountDialog({
        title: '结果确认',
        parent: null,
        className: 'position-recon-confirm-card',
        canClose: () => !state.busy,
        contentHtml: `
        <div class="position-recon-dialog-body" data-role="summary"></div>
        <div class="dialog-actions position-recon-split-footer">
          <button class="danger-btn small" type="button" data-action="import-adjustments">导入文件</button>
          <div class="position-recon-footer-spacer"></div>
          <button class="primary-btn small" type="button" data-action="confirm">确认</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>
      `
      });
      if (!modal) return null;
      const summary = modal.dialog.querySelector('[data-role="summary"]');
      const buttons = [...modal.dialog.querySelectorAll('.dialog-actions button')];
      // 确认时带上确认框里显示的那份结果的标识，由主进程核对是不是当前这一份。
      let shownRevision = '';
      const draw = () => {
        if (!modal.handle.isOpen()) return;
        const run = state.view && state.view.run;
        if (run) { summary.innerHTML = feature.summaryHtml(run); shownRevision = run.revision; }
        buttons.forEach((button) => { button.disabled = Boolean(state.busy) || !run; });
      };
      state.busyListeners.add(draw);
      modal.handle.closed.then(() => state.busyListeners.delete(draw));
      modal.dialog.querySelector('[data-action="import-adjustments"]').addEventListener('click', () => runTask('adjust', async (generation) => {
        const result = await track(feature.api.importAdjustments());
        if (!live(generation)) return { result };
        if (result && result.status === 'cancelled') return { result, silent: true };
        if (result && result.status === 'rejected') {
          showRejected('调整未通过校验', result);
          return { result, note: { text: failureText(result, '调整未通过校验'), tone: 'error' } };
        }
        if (succeeded(result)) {
          // 确认框立即按返回的结果重画，不等随后的状态刷新（刷新失败时也不能让人照着调整前的数字确认）。
          if (state.view && result.run) state.view = { ...state.view, run: result.run };
          return { result, note: { text: `${result.message}。`, tone: 'success' } };
        }
        return { result, note: failureNote('读取调整失败', result, '调整未读入') };
      }));
      const submit = (options = {}) => runTask('confirm', async (generation) => {
        const result = await track(feature.api.confirm({ revision: shownRevision, ...options }));
        if (!live(generation)) return { result };
        if (succeeded(result)) {
          // 主面板立即换成“已确认”，不等随后的状态刷新（刷新失败时不能还提示去点【结果确认】）。
          if (state.view) state.view = { ...state.view, stage: 'confirmed', run: null, latestBatch: result.batch };
          return { result, note: { text: `${result.message}。${result.warning ? `${result.warning}。` : ''}`, tone: result.warning ? 'warning' : 'success' } };
        }
        // 还有待确认的行没处理：由下面再问一次。
        if (result && result.status === 'unresolved') return { result, silent: true };
        return { result, note: failureNote('确认失败', result, '结果未确认') };
      });
      modal.dialog.querySelector('[data-action="confirm"]').addEventListener('click', async () => {
        const file = state.view && state.view.run && state.view.run.adjustFile;
        if (file && file.source === 'other') {
          const agreed = await confirmDialog({ title: '调整来自另一次运行', message: `读入的「${file.fileName}」不是当前这份结果导出的待确认表${file.rows
            ? `，仍按其中的 ${file.rows} 行调整确认？`
            : `，里面没有调整${file.replacedRows ? `，此前读入的 ${file.replacedRows} 行调整已清空` : ''}。仍按${feature.autoResult}确认？`}`,
            confirmText: '仍然确认', focusCancel: true });
          if (!agreed || !modal.isCurrent()) return;
        }
        let outcome = await submit();
        if (outcome && outcome.result && outcome.result.status === 'unresolved') {
          const { count, reasons } = outcome.result;
          const agreed = modal.isCurrent() && await confirmDialog({ title: '还有待确认的流水', message: `还有 ${count} 行待确认没有处理：`,
            detailLines: reasons.map((item) => `${item.label}：${item.count} 行`), warning: feature.unresolvedNote, confirmText: '仍然确认', focusCancel: true });
          if (!agreed || !modal.isCurrent()) return;
          outcome = await submit({ force: true });
        }
        if (outcome && succeeded(outcome.result) && modal.isCurrent()) modal.close();
      });
      modal.dialog.querySelector('[data-action="cancel"]').addEventListener('click', () => modal.close());
      draw();
      return modal;
    }

    async function handleConfirm() {
      if (state.busy) return null;
      const still = startIntent();
      const fresh = await refreshView();
      if (!still()) return null;
      if (succeeded(fresh) && foreignTask()) { showStage(); return null; }
      // 读不到当前状态就不打开确认框：手里的可能是上一份结果。
      if (!succeeded(fresh)) {
        showMessage('结果确认', '读取当前的运行结果失败，请稍后再点【结果确认】。', { tone: 'error' });
        return null;
      }
      if (stage() !== 'pending-confirm') {
        // 结果已经不能用了（例如换了账户表）：状态框也换成现在的情况。
        const stale = state.view.staleRun ? state.feature.staleText : '';
        if (stale) showStage();
        showMessage('结果确认', stale || '没有待确认的运行结果，请先点击【开始运行】。', { tone: 'warning' });
        return null;
      }
      return openConfirmDialog();
    }

    // —— 配置：平盘订单销账处理 ——

    function featureRowHtml(feature, options) {
      const partial = feature.separator === options.partialSeparator;
      const number = (value) => (value === null || value === undefined ? '' : escapeHtml(value));
      return `
        <tr data-feature-row data-id="${escapeHtml(feature.id)}">
          <td><input class="position-recon-input compact" type="text" data-fv="name" maxlength="30" value="${escapeHtml(feature.name)}" aria-label="特征值名" /></td>
          <td><select class="position-recon-input compact" data-fv="sourceField" aria-label="取值字段">${optionsHtml(options.fields, feature.sourceField, '请选择')}</select></td>
          <td><select class="position-recon-input compact" data-fv="separator" aria-label="取值方式">${optionsHtml(Object.entries(options.separators), feature.separator)}</select></td>
          <td><input class="position-recon-input compact narrow" type="number" min="1" max="${options.partialStartMax}" step="1" data-fv="partialStart" value="${number(feature.partialStart)}" aria-label="起始位"${partial ? '' : ' disabled'} /></td>
          <td><input class="position-recon-input compact narrow" type="number" min="1" step="1" data-fv="length" value="${number(feature.length)}" aria-label="特征长度"${partial ? ' disabled' : ''} /></td>
          <td><input class="position-recon-input compact narrow" type="number" min="0" step="1" data-fv="letterPrefixCount" value="${number(feature.letterPrefixCount)}" aria-label="前几位英文"${partial ? ' disabled' : ''} /></td>
          <td class="position-recon-center"><input type="checkbox" data-fv="digitsOnly" aria-label="纯数字"${feature.digitsOnly ? ' checked' : ''}${partial ? ' disabled' : ''} /></td>
          <td class="position-recon-row-actions"><button class="text-action danger" type="button" data-action="remove-feature">删除</button></td>
        </tr>`;
    }

    function profileHtml(profile, options) {
      const precise = profile.precise;
      const rule = precise.featureValueMatchRule || {};
      const features = precise.featureValues;
      return `
        <section class="position-recon-group">
          <h4>销账字段回填</h4>
          <div class="position-recon-backfill">
            <span class="position-recon-sub">订单类型</span><span class="position-recon-sub">销账类型</span>
            <span class="position-recon-sub">关联ID${labelTipsHtml(LINK_ID_TIP)}</span>
            ${options.orderTypes.map((orderType) => `
              <span>${escapeHtml(orderType)}</span>
              <select class="position-recon-input compact" data-backfill="writeoffType" data-order-type="${escapeHtml(orderType)}" aria-label="${escapeHtml(orderType)}销账类型">${optionsHtml(options.writeoffTypes[orderType], profile.backfill[orderType].writeoffType)}</select>
              <select class="position-recon-input compact" data-backfill="linkIdField" data-order-type="${escapeHtml(orderType)}" aria-label="${escapeHtml(orderType)}关联ID">${optionsHtml(options.linkIdFields, profile.backfill[orderType].linkIdField)}</select>`).join('')}
          </div>
        </section>
        <section class="position-recon-group">
          <h4>精准匹配设置${labelTipsHtml('通用精准命中始终生效：一行的「关联原单号」等于另一行的「订单号」，且两行币种金额可轧平。以下规则在它之后依次尝试。')}</h4>
          <label class="position-recon-check"><input type="checkbox" data-field="feature-enabled"${precise.featureValueMatchEnabled ? ' checked' : ''} /><span>根据特征值匹配</span></label>
          <div class="position-recon-subgroup">
            <div class="position-recon-subhead"><span>特征值</span><button class="secondary-btn small" type="button" data-action="add-feature">新增特征值</button></div>
            ${features.length ? `
            <div class="table-wrapper position-recon-table-wrap">
              <table class="data-table position-recon-feature-table">
                <thead><tr><th>特征值名</th><th>取值字段</th><th>取值方式</th><th>起始位</th><th>特征长度</th><th>前几位英文</th><th class="position-recon-center">纯数字</th><th>操作</th></tr></thead>
                <tbody>${features.map((feature) => featureRowHtml(feature, options)).join('')}</tbody>
              </table>
            </div>` : '<div class="position-recon-empty compact">还没有特征值</div>'}
            <div class="position-recon-rule-line">
              <span>匹配规则：对方行</span>
              <select class="position-recon-input compact" data-field="feature-target" aria-label="对方行字段">${optionsHtml(options.fields, rule.targetField, '字段')}</select>
              <select class="position-recon-input compact narrow" data-field="feature-operator" aria-label="比较方式">${optionsHtml(options.operators, rule.operator, '比较')}</select>
              <span>本行特征值</span>
              <select class="position-recon-input compact" data-field="feature-id" aria-label="特征值">${optionsHtml(features.map((feature) => [feature.id, feature.name || '（未命名）']), rule.featureValueId, '特征值')}</select>
            </div>
          </div>
          <div class="position-recon-subgroup">
            <div class="position-recon-subhead"><span>自定义匹配${labelTipsHtml('同一组内的条件全部满足、且两行币种金额可轧平即精准命中；多组之间满足任意一组即可。')}</span><button class="secondary-btn small" type="button" data-action="add-group">新增规则组</button></div>
            ${precise.customRules.map((group, groupIndex) => `
            <div class="position-recon-rule-group" data-group="${groupIndex}">
              <div class="position-recon-subhead"><span>规则组 ${groupIndex + 1}</span><button class="text-action danger" type="button" data-action="remove-group">删除本组</button></div>
              ${group.conditions.map((condition, index) => `
              <div class="position-recon-rule-line" data-condition="${index}">
                <span>本行</span>
                <select class="position-recon-input compact" data-rule="field" aria-label="本行字段">${optionsHtml(options.fields, condition.field, '字段')}</select>
                <select class="position-recon-input compact narrow" data-rule="operator" aria-label="比较方式">${optionsHtml(options.operators, condition.operator, '比较')}</select>
                <span>对方行</span>
                <select class="position-recon-input compact" data-rule="otherField" aria-label="对方行字段">${optionsHtml(options.fields, condition.otherField, '字段')}</select>
                <button class="text-action danger" type="button" data-action="remove-condition"${group.conditions.length > 1 ? '' : ' disabled'}>删除</button>
              </div>`).join('')}
              <button class="text-action" type="button" data-action="add-condition">新增条件</button>
            </div>`).join('')}
          </div>
        </section>
        <section class="position-recon-group">
          <h4>模糊命中设置${labelTipsHtml('通用模糊命中：两行币种金额可轧平。精准规则都没有命中的行才进入模糊命中。')}</h4>
          <label class="position-recon-inline-field"><span>日期差额边界${labelTipsHtml('两行「账单日期」相差的天数不超过该值才模糊命中；留空表示不限制。')}</span>
            <input class="position-recon-input compact narrow" type="number" min="0" max="${options.maxToleranceDays}" step="1" data-field="tolerance" placeholder="不限制" value="${profile.fuzzy.dateTolerance === null ? '' : escapeHtml(profile.fuzzy.dateTolerance)}" />
            <span>天</span></label>
        </section>`;
    }

    // 数字框里填了一半的数字（如只有“-”“1e”）：浏览器给出的值是空的，不能当成“留空”——日期差额边界留空是不限制。
    function unfinishedNumberInput(container) {
      return [...container.querySelectorAll('input[type="number"]')].find((input) => !input.disabled && input.validity && input.validity.badInput) || null;
    }

    // 把表单读回配置对象（数值留空为 null；是否合格由主进程保存时统一校验）。
    function readProfile(container, options) {
      const number = (input) => (input.value.trim() === '' ? null : Number(input.value));
      const backfill = {};
      for (const orderType of options.orderTypes) {
        const pick = (name) => [...container.querySelectorAll(`[data-backfill="${name}"]`)].find((select) => select.dataset.orderType === orderType).value;
        backfill[orderType] = { writeoffType: pick('writeoffType'), linkIdField: pick('linkIdField') };
      }
      const featureValues = [...container.querySelectorAll('[data-feature-row]')].map((row) => {
        const field = (name) => row.querySelector(`[data-fv="${name}"]`);
        const separator = field('separator').value;
        const partial = separator === options.partialSeparator;
        return { id: row.dataset.id, name: field('name').value.trim(), sourceField: field('sourceField').value, separator,
          partialStart: partial ? number(field('partialStart')) : null, length: partial ? null : number(field('length')),
          letterPrefixCount: partial ? null : number(field('letterPrefixCount')), digitsOnly: !partial && field('digitsOnly').checked, sample: '' };
      });
      const value = (name) => container.querySelector(`[data-field="${name}"]`).value;
      const rule = { targetField: value('feature-target'), operator: value('feature-operator'), featureValueId: value('feature-id') };
      const customRules = [...container.querySelectorAll('[data-group]')].map((group) => ({
        conditions: [...group.querySelectorAll('[data-condition]')].map((line) => ({
          field: line.querySelector('[data-rule="field"]').value, operator: line.querySelector('[data-rule="operator"]').value,
          otherField: line.querySelector('[data-rule="otherField"]').value }))
      }));
      return {
        backfill,
        precise: { featureValueMatchEnabled: container.querySelector('[data-field="feature-enabled"]').checked, featureValues,
          featureValueMatchRule: rule.targetField || rule.operator || rule.featureValueId ? rule : null, customRules },
        fuzzy: { dateTolerance: number(container.querySelector('[data-field="tolerance"]')) }
      };
    }

    // —— 配置 / 数据管理 ——

    function openManager({ initialTab = 'config', initialSection = '' } = {}) {
      const { feature } = state;
      const manager = { tab: Object.hasOwn(TABS, initialTab) ? initialTab : 'config', section: '', dirty: false, discard: false, busy: false, prompting: false };
      const sections = { config: { assignment: '渠道分工', period: '对账账期', [feature.config.id]: feature.config.label, imports: '导入文件' },
        data: { ...feature.data.sections, originals: '原始文件' } };
      const sectionsOf = (tab) => sections[tab];
      manager.section = Object.hasOwn(sectionsOf(manager.tab), initialSection) ? initialSection : Object.keys(sectionsOf(manager.tab))[0];
      let renderVersion = 0;
      let modal = null;
      // 有未保存改动时关闭 / 离开：先拦下，问过之后再关。
      const askDiscard = async () => {
        if (manager.prompting) return false;
        manager.prompting = true;
        try {
          return await confirmDialog({ title: '放弃改动', message: '当前配置有未保存的改动，确认放弃？', confirmText: '放弃改动', focusCancel: true });
        } finally {
          manager.prompting = false;
        }
      };
      modal = mountDialog({
        title: '配置/数据管理',
        parent: null,
        className: 'position-recon-manager-card',
        headerExtraHtml: `<div class="position-recon-tabs" role="tablist" aria-label="页面">${Object.entries(TABS).map(([id, label]) => `<button class="position-recon-tab" type="button" role="tab" data-tab="${id}">${label}</button>`).join('')}</div>`,
        canClose: () => {
          if (manager.busy || state.busy) return false;
          if (!manager.dirty || manager.discard) return true;
          // 宿主正在处理这次关闭，确认框要等它结束后才能打开。
          Promise.resolve().then(askDiscard).then((agreed) => { if (agreed && modal.handle.isOpen()) { manager.discard = true; modal.close(); } });
          return false;
        },
        contentHtml: `
        <div class="position-recon-manager-layout">
          <nav class="position-recon-manager-nav" aria-label="栏目" data-role="nav"></nav>
          <section class="position-recon-manager-pane">
            <div class="position-recon-manager-toolbar">
              <h3 data-role="manager-title"></h3>
              <div class="position-recon-toolbar-extra" data-role="toolbar"></div>
            </div>
            <div class="position-recon-manager-content" data-role="manager-content"></div>
          </section>
        </div>
        <div class="dialog-actions position-recon-split-footer" data-role="footer"></div>
      `
      });
      if (!modal) return null;
      const dialog = modal.dialog;
      const nav = dialog.querySelector('[data-role="nav"]');
      const title = dialog.querySelector('[data-role="manager-title"]');
      const toolbar = dialog.querySelector('[data-role="toolbar"]');
      const content = dialog.querySelector('[data-role="manager-content"]');
      const footer = dialog.querySelector('[data-role="footer"]');
      const floatingTips = global.__rendererTips.bindFloatingTips({ overlay: modal.overlay, root: content, scroller: content });
      modal.handle.closed.then(floatingTips.hide);
      const current = (version) => modal.isCurrent() && version === renderVersion;
      const setDirty = (dirty) => { manager.dirty = dirty; manager.discard = false; const save = footer.querySelector('[data-action="save"]'); if (save) save.disabled = !dirty || manager.busy; };
      const footerHtml = (leftHtml, rightHtml) => `${leftHtml}<div class="position-recon-footer-spacer"></div>${rightHtml}<button class="secondary-btn small" type="button" data-action="return">返回</button>`;
      const saveButtonHtml = '<button class="primary-btn small" type="button" data-action="save" disabled>保存</button>';
      // 从配置页导入分工表时，主面板的【取消导入】被弹窗挡住，由左下角的导入按钮代为取消。
      const syncImportButton = () => {
        const button = footer.querySelector('[data-action="import-assignment"]');
        if (!button) return;
        const importing = state.busy === 'import';
        button.textContent = importing ? '取消导入' : '导入平盘渠道分工表';
        button.disabled = importing && state.cancelling;
      };
      state.busyListeners.add(syncImportButton);
      modal.handle.closed.then(() => state.busyListeners.delete(syncImportButton));
      const loadingHtml = '<div class="position-recon-empty">正在读取…</div>';
      const errorHtml = (message) => `<div class="position-recon-empty position-recon-load-error"><p>${escapeHtml(message)}</p><button class="secondary-btn small" type="button" data-action="retry">重试</button></div>`;

      // 弹窗里的一次保存 / 导入 / 导出：期间不可关闭、不可切换。
      async function runManagerAction(task) {
        if (manager.busy || !modal.isCurrent()) return null;
        manager.busy = true;
        dialog.classList.add('is-busy');
        // 鼠标、键盘都不能再改：结束后整页会重画，期间填的会丢。底栏不锁，【取消导入】要能点。
        const locked = [...dialog.querySelectorAll('.position-recon-manager-layout, .position-recon-tabs')];
        const focused = document.activeElement;
        locked.forEach((element) => { element.inert = true; });
        try {
          return await task();
        } finally {
          manager.busy = false;
          locked.forEach((element) => { element.inert = false; });
          if (modal.handle.isOpen()) {
            dialog.classList.remove('is-busy');
            const save = footer.querySelector('[data-action="save"]');
            if (save) save.disabled = !manager.dirty;
            // 锁住时焦点会从里面掉出来，放回原处。
            if (focused && focused.isConnected && document.activeElement === document.body && locked.some((element) => element.contains(focused))) focused.focus();
          }
        }
      }
      async function fetchOrError(call) {
        try {
          const result = await call();
          return succeeded(result) ? result : { status: 'error', message: failureText(result, '读取失败') };
        } catch (error) {
          return { status: 'error', message: error && error.message ? error.message : String(error) };
        }
      }
      function showLoadError(message) {
        content.innerHTML = errorHtml(message);
        content.querySelector('[data-action="retry"]').addEventListener('click', () => draw());
      }

      // 渠道分工：左下【导入平盘渠道分工表】覆盖分工表，右下【保存】。
      async function drawAssignment(version) {
        footer.innerHTML = footerHtml('<button class="secondary-btn small" type="button" data-action="import-assignment">导入平盘渠道分工表</button>', saveButtonHtml);
        footer.querySelector('[data-action="import-assignment"]').addEventListener('click', () => (state.busy === 'import' ? cancelImport() : runManagerAction(async () => {
          // 导入成功后整页重画，未保存的分工选择会丢，先问过。
          if (manager.dirty && !(await askDiscard())) return;
          if (!modal.isCurrent() || !(await confirmReimport('assignment')) || !modal.isCurrent()) return;
          const outcome = await importInput('assignment');
          if (outcome && succeeded(outcome.result) && modal.isCurrent()) { setDirty(false); draw(); }
        })));
        const data = await fetchOrError(() => feature.api.getAssignment());
        if (!current(version)) return;
        if (!succeeded(data)) { showLoadError(data.message); return; }
        if (!data.imported || !data.options.length) {
          content.innerHTML = '<div class="position-recon-empty">还没有导入平盘渠道分工表，请点击左下角【导入平盘渠道分工表】。</div>';
          return;
        }
        content.innerHTML = `
          <div class="position-recon-form">
            <p class="position-recon-note">当前分工表：${escapeHtml(data.fileName)}（${escapeHtml(localTime(data.importedAt))} 导入，${data.rowCount} 个换汇渠道）。${escapeHtml(sharedText())}${labelTipsHtml('左侧为分工表里名称带“分工”的列，右侧为该列的取值；运行时只处理所选分工对应换汇渠道的数据。')}</p>
            <div data-role="fields"></div>
          </div>`;
        const read = mountAssignmentFields(content.querySelector('[data-role="fields"]'), data, () => setDirty(true));
        footer.querySelector('[data-action="save"]').addEventListener('click', () => runManagerAction(async () => {
          if (await saveAssignment(read(), modal.isCurrent) && modal.isCurrent()) { setDirty(false); draw(); }
        }));
      }

      function drawPeriod() {
        footer.innerHTML = footerHtml('', saveButtonHtml);
        content.innerHTML = `
          <div class="position-recon-form narrow">
            ${periodFieldsHtml(state.view && state.view.period)}
            <p class="position-recon-note">${state.view && state.view.period ? `当前账期：${escapeHtml(state.view.period)}。` : '尚未设置。'}${escapeHtml(sharedText())}${labelTipsHtml(PERIOD_TIPS)}</p>
          </div>`;
        content.querySelectorAll('select').forEach((select) => select.addEventListener('change', () => setDirty(true)));
        footer.querySelector('[data-action="save"]').addEventListener('click', () => runManagerAction(async () => {
          const period = readPeriod(content);
          if (!period) return;
          const warning = await freshDiscardWarning({ shared: true });
          if (warning === null || !modal.isCurrent()) return;
          if (warning && !(await confirmDialog({ title: '保存对账账期', message: `确认把对账账期设为 ${period}？`, warning, focusCancel: true }))) return;
          if (await savePeriod(period) && modal.isCurrent()) { setDirty(false); draw(); }
        }));
      }

      // 平盘订单销账处理：按换汇渠道配置，默认“通用”；渠道勾选「使用通用配置」时没有专属配置。
      async function drawWriteoff(version) {
        footer.innerHTML = footerHtml('', saveButtonHtml);
        const loaded = await fetchOrError(() => feature.api.getConfig());
        if (!current(version)) return;
        if (!succeeded(loaded)) { showLoadError(loaded.message); return; }
        const options = loaded.options;
        const draft = clone(loaded.config);
        const channels = [...new Set([...loaded.channels, ...Object.keys(draft.channels)])];
        let channel = GENERAL;
        toolbar.innerHTML = `<label class="position-recon-toolbar-field"><span>换汇渠道</span>
          <select class="position-recon-input compact" data-field="config-channel">${optionsHtml([[GENERAL, '通用'], ...channels.map((name) => [name, Object.hasOwn(draft.channels, name) ? `${name}（专属）` : name])], GENERAL)}</select></label>`;
        content.innerHTML = `
          <div class="position-recon-form wide">
            ${loaded.configError ? `<p class="position-recon-warning">已保存的配置无效，以下显示默认配置：${escapeHtml(loaded.configError)}</p>` : ''}
            <label class="position-recon-check" data-role="inherit-row" hidden><input type="checkbox" data-field="inherit" /><span>使用通用配置</span></label>
            <div data-role="profile"></div>
          </div>`;
        const channelSelect = toolbar.querySelector('[data-field="config-channel"]');
        const inheritRow = content.querySelector('[data-role="inherit-row"]');
        const inherit = content.querySelector('[data-field="inherit"]');
        const form = content.querySelector('[data-role="profile"]');
        // 勾选「使用通用配置」时收起来的专属配置：保存前取消勾选要原样放回，不能换成通用配置的副本（会改变销账结果）。
        const shelved = new Map();
        const inherited = () => channel !== GENERAL && !Object.hasOwn(draft.channels, channel);
        const profile = () => (channel === GENERAL || inherited() ? draft.general : draft.channels[channel]);
        // 把表单当前内容收进草稿（渠道沿用通用配置时表单只读，不收）。数字框没填完时不收，返回 false，调用方停下。
        const commit = () => {
          if (inherited() || !form.querySelector('[data-field="tolerance"]')) return true;
          const unfinished = unfinishedNumberInput(form);
          if (unfinished) {
            showMessage('配置未填完', '有数字框里填的不是完整的数字（比如只填了“-”或“1e”），请改正或清空后再继续。', { tone: 'warning' });
            return false;
          }
          const next = readProfile(form, options);
          if (channel === GENERAL) draft.general = next; else draft.channels[channel] = next;
          return true;
        };
        const drawProfile = () => {
          inheritRow.hidden = channel === GENERAL;
          inherit.checked = inherited();
          form.innerHTML = profileHtml(profile(), options);
          form.classList.toggle('is-readonly', inherited());
          form.querySelectorAll('input, select, button').forEach((control) => { if (inherited()) control.disabled = true; });
        };
        channelSelect.addEventListener('change', () => {
          if (!commit()) { channelSelect.value = channel; return; }
          channel = channelSelect.value; drawProfile();
        });
        inherit.addEventListener('change', () => {
          if (inherit.checked) {
            if (!commit()) { inherit.checked = false; return; }
            shelved.set(channel, draft.channels[channel]);
            delete draft.channels[channel];
          } else {
            draft.channels[channel] = shelved.get(channel) || clone(draft.general);
            shelved.delete(channel);
          }
          const option = [...channelSelect.options].find((item) => item.value === channel);
          if (option) option.textContent = inherited() ? channel : `${channel}（专属）`;
          setDirty(true);
          drawProfile();
        });
        form.addEventListener('input', () => setDirty(true));
        form.addEventListener('change', (event) => {
          setDirty(true);
          const row = event.target.closest('[data-feature-row]');
          if (!row) return;
          // 就地更新，不重画表单（重画会丢焦点）：取值方式决定哪些输入框可用；特征值改名同步到匹配规则的下拉。
          if (event.target.matches('[data-fv="separator"]')) {
            const partial = event.target.value === options.partialSeparator;
            row.querySelector('[data-fv="partialStart"]').disabled = !partial;
            for (const name of ['length', 'letterPrefixCount', 'digitsOnly']) row.querySelector(`[data-fv="${name}"]`).disabled = partial;
          } else if (event.target.matches('[data-fv="name"]')) {
            const option = [...form.querySelector('[data-field="feature-id"]').options].find((item) => item.value === row.dataset.id);
            if (option) option.textContent = event.target.value.trim() || '（未命名）';
          }
        });
        form.addEventListener('click', (event) => {
          const button = event.target.closest('[data-action]');
          if (!button || inherited() || !commit()) return;
          const precise = profile().precise;
          const groupIndex = button.closest('[data-group]') ? Number(button.closest('[data-group]').dataset.group) : -1;
          const action = button.dataset.action;
          if (action === 'add-feature') {
            featureSeq += 1;
            precise.featureValues.push({ id: `fv-${Date.now().toString(36)}-${featureSeq}`, name: '', sourceField: '', separator: '', partialStart: null,
              length: null, letterPrefixCount: null, digitsOnly: false, sample: '' });
          } else if (action === 'remove-feature') {
            const id = button.closest('[data-feature-row]').dataset.id;
            precise.featureValues = precise.featureValues.filter((feature) => feature.id !== id);
            if (precise.featureValueMatchRule && precise.featureValueMatchRule.featureValueId === id) precise.featureValueMatchRule.featureValueId = '';
          } else if (action === 'add-group') precise.customRules.push({ conditions: [{ field: '', operator: options.operators[0], otherField: '' }] });
          else if (action === 'remove-group') precise.customRules.splice(groupIndex, 1);
          else if (action === 'add-condition') precise.customRules[groupIndex].conditions.push({ field: '', operator: options.operators[0], otherField: '' });
          else if (action === 'remove-condition') precise.customRules[groupIndex].conditions.splice(Number(button.closest('[data-condition]').dataset.condition), 1);
          else return;
          setDirty(true);
          drawProfile();
        });
        footer.querySelector('[data-action="save"]').addEventListener('click', () => saveConfig(() => (commit() ? draft : null)));
        drawProfile();
      }
      // 保存本功能自己的配置。read() 返回要保存的配置，没填完时为 null。
      const saveConfig = (read) => runManagerAction(async () => {
        const config = read();
        if (!config) return;
        const warning = await freshDiscardWarning();
        if (warning === null || !modal.isCurrent()) return;
        if (warning && !(await confirmDialog({ title: '保存配置', message: `确认保存${feature.configName}？`, warning, focusCancel: true }))) return;
        const outcome = await runTask('settings', async () => {
          const result = await track(feature.api.saveConfig({ config }));
          if (succeeded(result)) return { result, note: { text: `${result.message}。`, tone: 'success' } };
          return { result, note: failureNote('保存失败', result, '配置未保存') };
        });
        if (outcome && succeeded(outcome.result) && modal.isCurrent()) { setDirty(false); draw(); }
      });

      // 导入文件：是否存储原始导入文件（单独保存，不影响运行结果），以及输入表的删除。
      async function drawImports(version) {
        footer.innerHTML = footerHtml('', saveButtonHtml);
        const fresh = await refreshView();
        if (!current(version)) return;
        if (!succeeded(fresh)) { showLoadError(failureText(fresh, '读取失败')); return; }
        content.innerHTML = `
          <div class="position-recon-form wide">
            <label class="position-recon-check"><input type="checkbox" data-field="keep-originals"${state.view.keepOriginals ? ' checked' : ''} /><span>存储原始导入文件${labelTipsHtml(feature.keepOriginalsTips)}</span></label>
            ${inputTableHtml}
          </div>`;
        const keep = content.querySelector('[data-field="keep-originals"]');
        const body = content.querySelector('[data-role="inputs"]');
        const drawRows = () => {
          body.innerHTML = inputRowsHtml((item) => (item.imported ? `<button class="text-action danger" type="button" data-delete-kind="${escapeHtml(item.kind)}">删除</button>` : ''));
        };
        keep.addEventListener('change', () => setDirty(keep.checked !== state.view.keepOriginals));
        footer.querySelector('[data-action="save"]').addEventListener('click', () => runManagerAction(async () => {
          const outcome = await runTask('settings', async () => {
            const result = await track(feature.api.saveImportOptions({ keepOriginals: keep.checked }));
            if (succeeded(result)) return { result, note: { text: `${result.message}。`, tone: 'success' } };
            return { result, note: failureNote('保存失败', result, '设置未保存') };
          });
          if (outcome && succeeded(outcome.result) && current(version)) setDirty(false);
        }));
        // 只重画表格：勾选框上没保存的改动留着。
        body.addEventListener('click', (event) => {
          const button = event.target.closest('[data-delete-kind]');
          if (!button) return;
          runManagerAction(async () => {
            const warning = await freshDiscardWarning({ action: '删除', shared: isSharedInput(button.dataset.deleteKind) });
            if (warning === null || !current(version)) return;
            drawRows();
            const item = inputOf(button.dataset.deleteKind);
            if (!item || !item.imported) return;
            const agreed = await confirmDialog({ title: '删除导入的文件', message: `确认删除已导入的「${item.label}」？已确认的批次不受影响。`,
              detailLines: [`${item.fileName}，${item.rowCount} 行，${localTime(item.importedAt)} 导入`],
              warning: `删除后不能恢复，没有批次用到的原始文件会一起删除。${clearedText(item.kind)}${warning}`, confirmText: '删除', danger: true, focusCancel: true });
            if (!agreed || !current(version)) return;
            await deleteData({ target: 'input', kind: item.kind, importedAt: item.importedAt });
            if (current(version)) drawRows();
          });
        });
        drawRows();
      }

      // 数据管理 → 原始文件：存下来的原始导入文件，以及当前与各批次用到、但没有存原文件的。
      async function drawOriginals(version) {
        footer.innerHTML = footerHtml('<span class="position-recon-count" data-role="count"></span>', '');
        const listed = await fetchOrError(() => feature.api.listOriginals());
        if (!current(version)) return;
        if (!succeeded(listed)) { showLoadError(listed.message); return; }
        if (!listed.files.length) { content.innerHTML = '<div class="position-recon-empty">还没有导入文件</div>'; return; }
        // 各项之间可以换行，批次号自己不从中间断开。
        const usesHtml = (item) => [...(item.current ? ['当前导入'] : []), ...(item.pending ? ['待确认结果'] : []), ...item.batches]
          .map((text) => `<span class="position-recon-nowrap">${escapeHtml(text)}</span>`).join('、');
        // 内容相同的只存一份，合计大小按实际存放的算。
        const stored = new Map(listed.files.filter((item) => item.stored).map((item) => [item.sha256, item.sizeBytes]));
        footer.querySelector('[data-role="count"]').textContent = stored.size
          ? `已存储 ${stored.size} 个文件，共 ${sizeText([...stored.values()].reduce((total, size) => total + size, 0))}` : '没有存储原始文件';
        content.innerHTML = `
          <div class="table-wrapper position-recon-table-wrap position-recon-data-wrap">
            <table class="data-table position-recon-original-table">
              <thead><tr><th>文件名</th><th>所属表</th><th>用于</th><th class="number">大小</th><th>导入时间</th><th>操作</th></tr></thead>
              <tbody>${listed.files.map((item) => `
                <tr>
                  <td class="position-recon-wrap">${escapeHtml(item.fileName || '（没有记录文件名）')}</td>
                  <td class="position-recon-wrap">${escapeHtml(item.label)}</td>
                  <td class="position-recon-wrap">${usesHtml(item)}</td>
                  <td class="number">${item.stored ? sizeText(item.sizeBytes) : ''}</td>
                  <td>${escapeHtml(localTime(item.importedAt))}</td>
                  <td class="position-recon-row-actions">${item.stored ? `<button class="text-action" type="button" data-original="${escapeHtml(item.id)}">导出</button>` : '<span class="position-recon-sub">未存储</span>'}</td>
                </tr>`).join('')}</tbody>
            </table>
          </div>`;
        content.querySelector('tbody').addEventListener('click', (event) => {
          const button = event.target.closest('[data-original]');
          if (button) runManagerAction(() => exportOriginal(button.dataset.original));
        });
      }

      // 数据管理：按账期、批次（销账另有换汇渠道）查看各栏的行，【一键导出】导出当前筛选的全部行，
      // 【删除】删掉所选的整个批次（或待确认结果），不受换汇渠道筛选影响。
      async function drawData(version) {
        const section = manager.section;
        const { data } = feature;
        footer.innerHTML = footerHtml('<span class="position-recon-count" data-role="count"></span>', '<button class="danger-btn small" type="button" data-action="delete" disabled>删除</button><button class="primary-btn small" type="button" data-action="export" disabled>一键导出</button>');
        const listed = await fetchOrError(() => feature.api.listData());
        if (!current(version)) return;
        if (!succeeded(listed)) { showLoadError(listed.message); return; }
        const sources = [
          ...(listed.pending ? [{ key: 'run', source: 'run', label: `${listed.pending.period} 待确认`, period: listed.pending.period, channels: listed.pending.channels,
            stats: listed.pending.stats, revision: listed.pending.revision }] : []),
          ...listed.batches.map((batch) => ({ key: `batch:${batch.id}`, source: 'batch', batchId: batch.id, label: batch.batchNo, period: batch.period,
            channels: batch.channels, stats: batch.stats, confirmedAt: batch.confirmedAt }))
        ];
        if (!sources.length) {
          content.innerHTML = `<div class="position-recon-empty">${data.empty}</div>`;
          return;
        }
        const periods = [...new Set(sources.map((item) => item.period))];
        const view = { period: '', key: sources[0].key, channel: '', offset: 0, total: 0 };
        toolbar.innerHTML = `
          <label class="position-recon-toolbar-field"><span>账期</span><select class="position-recon-input compact" data-field="data-period">${optionsHtml(periods, '', '全部账期')}</select></label>
          <label class="position-recon-toolbar-field"><span>批次</span><select class="position-recon-input compact" data-field="data-source"></select></label>${data.channelFilter ? `
          <label class="position-recon-toolbar-field"><span>换汇渠道</span><select class="position-recon-input compact" data-field="data-channel"></select></label>` : ''}`;
        content.innerHTML = `
          <p class="position-recon-note" data-role="note" hidden></p>
          <div class="table-wrapper position-recon-table-wrap position-recon-data-wrap" data-role="table"></div>
          <div class="position-recon-pager">
            <button class="secondary-btn small" type="button" data-action="prev" disabled>上一页</button>
            <span class="position-recon-sub" data-role="page"></span>
            <button class="secondary-btn small" type="button" data-action="next" disabled>下一页</button>
          </div>`;
        const periodSelect = toolbar.querySelector('[data-field="data-period"]');
        const sourceSelect = toolbar.querySelector('[data-field="data-source"]');
        const channelSelect = toolbar.querySelector('[data-field="data-channel"]');
        const note = content.querySelector('[data-role="note"]');
        const table = content.querySelector('[data-role="table"]');
        const page = content.querySelector('[data-role="page"]');
        const prev = content.querySelector('[data-action="prev"]');
        const next = content.querySelector('[data-action="next"]');
        const count = footer.querySelector('[data-role="count"]');
        const exportButton = footer.querySelector('[data-action="export"]');
        const deleteButton = footer.querySelector('[data-action="delete"]');
        const selected = () => sources.find((item) => item.key === view.key) || null;
        // 要读、要导出的是哪些行。
        const rowsOf = (target) => ({ source: target.source, batchId: target.batchId, section, ...(data.channelFilter ? { channel: view.channel } : {}) });
        let pageVersion = 0;
        async function loadPage() {
          const target = selected();
          const mine = ++pageVersion;
          exportButton.disabled = true;
          // 读不出数据的批次也能删。
          deleteButton.disabled = !target;
          prev.disabled = true;
          next.disabled = true;
          page.textContent = '';
          count.textContent = '';
          note.hidden = true;
          if (!target) { table.innerHTML = '<div class="position-recon-empty">该账期没有数据</div>'; return; }
          table.innerHTML = loadingHtml;
          const result = await fetchOrError(() => feature.api.listRows({ ...rowsOf(target), offset: view.offset, limit: PAGE_SIZE }));
          if (!current(version) || mine !== pageVersion) return;
          if (!succeeded(result)) {
            table.innerHTML = errorHtml(result.message);
            table.querySelector('[data-action="retry"]').addEventListener('click', loadPage);
            return;
          }
          view.total = result.total;
          count.textContent = `${target.label}${view.channel ? ` · ${view.channel}` : ''}：共 ${result.total} 行${target.confirmedAt ? `，${localTime(target.confirmedAt)} 确认` : ''}`;
          // 这里翻不到、但导出文件里有的（见各功能 listRows 的 note）：没有行时也能导出。
          note.textContent = result.note ? `${result.note}。` : '';
          note.hidden = !result.note;
          if (!result.rows.length) {
            table.innerHTML = `<div class="position-recon-empty">${data.emptyRows[section]}</div>`;
            exportButton.disabled = !result.note;
            return;
          }
          table.innerHTML = `<table class="data-table position-recon-data-table">
            <thead><tr><th class="number">#</th>${result.headers.map((header) => `<th>${escapeHtml(header)}</th>`).join('')}</tr></thead>
            <tbody>${result.rows.map((row, index) => `<tr><td class="number">${result.offset + index + 1}</td>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('')}</tbody>
          </table>`;
          page.textContent = `第 ${result.offset + 1}–${result.offset + result.rows.length} 行`;
          prev.disabled = result.offset <= 0;
          next.disabled = result.offset + result.rows.length >= result.total;
          exportButton.disabled = false;
        }
        const drawChannels = () => {
          if (!channelSelect) return;
          const target = selected();
          const channels = target ? target.channels : [];
          if (!channels.includes(view.channel)) view.channel = '';
          channelSelect.innerHTML = optionsHtml(channels, view.channel, '全部渠道');
        };
        const drawSources = () => {
          const visible = sources.filter((item) => !view.period || item.period === view.period);
          if (!visible.some((item) => item.key === view.key)) view.key = visible.length ? visible[0].key : '';
          sourceSelect.innerHTML = optionsHtml(visible.map((item) => [item.key, item.label]), view.key);
          drawChannels();
        };
        const reload = () => { view.offset = 0; loadPage(); };
        periodSelect.addEventListener('change', () => { view.period = periodSelect.value; drawSources(); reload(); });
        sourceSelect.addEventListener('change', () => { view.key = sourceSelect.value; drawChannels(); reload(); });
        if (channelSelect) channelSelect.addEventListener('change', () => { view.channel = channelSelect.value; reload(); });
        prev.addEventListener('click', () => { view.offset = Math.max(0, view.offset - PAGE_SIZE); loadPage(); });
        next.addEventListener('click', () => { view.offset += PAGE_SIZE; loadPage(); });
        exportButton.addEventListener('click', () => runManagerAction(() => {
          const target = selected();
          return target ? exportFile(rowsOf(target)) : null;
        }));
        deleteButton.addEventListener('click', () => runManagerAction(async () => {
          const target = selected();
          if (!target) return;
          const isRun = target.source === 'run';
          const agreed = await confirmDialog({ title: isRun ? '删除待确认结果' : '删除批次',
            message: isRun ? `确认删除账期 ${target.period} 待确认的运行结果？` : `确认删除批次 ${target.label}？`,
            detailLines: [`${target.channels.length} 个换汇渠道，${data.rowsText(target.stats)}${target.confirmedAt ? `，${localTime(target.confirmedAt)} 确认` : ''}`,
              ...(view.channel ? [`删除的是全部换汇渠道的数据，不只是当前筛选的「${view.channel}」`] : [])],
            warning: isRun ? `${data.contents}与已读入的调整会一起删除，不能恢复，需要重新运行。`
              : `${data.contents}，以及只有这个批次用到的原始文件会一起删除，不能恢复。批次号不会重复使用。${data.batchNote || ''}`,
            confirmText: '删除', danger: true, focusCancel: true });
          if (!agreed || !current(version)) return;
          await deleteData(isRun ? { target: 'run', revision: target.revision } : { target: 'batch', batchId: target.batchId });
          if (current(version)) draw();
        }));
        drawSources();
        loadPage();
      }

      // 各功能自己那一栏配置要用的东西（见 renderer-position-fund-nature.js）。
      const page = Object.freeze({ modal, content, footer, current, setDirty, saveConfig, fetchOrError, showLoadError, footerHtml, saveButtonHtml });

      function draw() {
        const version = ++renderVersion;
        const shown = sectionsOf(manager.tab);
        dialog.querySelectorAll('[data-tab]').forEach((button) => {
          const selected = button.dataset.tab === manager.tab;
          button.classList.toggle('active', selected);
          button.setAttribute('aria-selected', selected ? 'true' : 'false');
        });
        nav.innerHTML = Object.entries(shown).map(([id, label]) => `<button class="position-recon-nav-item${id === manager.section ? ' active' : ''}" type="button" data-section="${id}" aria-current="${id === manager.section ? 'page' : 'false'}">${escapeHtml(label)}</button>`).join('');
        title.textContent = shown[manager.section];
        toolbar.innerHTML = '';
        footer.innerHTML = footerHtml('', '');
        content.innerHTML = loadingHtml;
        manager.dirty = false;
        manager.discard = false;
        const done = (() => {
          if (manager.tab === 'data') return manager.section === 'originals' ? drawOriginals(version) : drawData(version);
          if (manager.section === 'assignment') return drawAssignment(version);
          if (manager.section === 'period') return drawPeriod();
          if (manager.section === 'imports') return drawImports(version);
          return feature.config.draw ? feature.config.draw(page, version) : drawWriteoff(version);
        })();
        Promise.resolve(done).catch((error) => { if (current(version)) showLoadError(error && error.message ? error.message : String(error)); });
      }

      // 切换页签或栏目：有未保存改动时先确认。
      async function navigate(tab, section) {
        if (manager.busy || state.busy || (tab === manager.tab && section === manager.section)) return;
        if (manager.dirty && !(await askDiscard())) return;
        if (!modal.isCurrent()) return;
        manager.tab = tab;
        manager.section = section || Object.keys(sectionsOf(tab))[0];
        draw();
      }
      dialog.querySelectorAll('[data-tab]').forEach((button) => button.addEventListener('click', () => navigate(button.dataset.tab, '')));
      nav.addEventListener('click', (event) => {
        const button = event.target.closest('[data-section]');
        if (button) navigate(manager.tab, button.dataset.section);
      });
      footer.addEventListener('click', (event) => { if (event.target.closest('[data-action="return"]')) modal.close(); });
      draw();
      return modal;
    }

    // —— 各功能 ——

    // 已开放的功能各一份描述，公共流程里因功能而异的地方都从这里取：
    //   api：主进程接口；peerLabel：共用渠道分工、账期与两张输入表的另一个功能；importTips / keepOriginalsTips：弹窗里的说明；
    //   pendingHint / confirmedHint：待确认、已确认时主面板的提示；runNote：运行完成时另要说的；configName、autoResult：提示里的称呼；
    //   summaryHtml：结果确认框的内容；config：配置里自己的一栏（draw 不给时是本文件的销账处理）；data：数据管理的栏目与文案。
    //   可以不给的：staleText、readyHint、runBlocked、unresolvedNote、importVerb、inputNote、clearedText、data.batchNote（见 renderer-position-fund-nature.js）。
    const FUND_LABEL = '平盘资金性质校验';
    const writeoffFeature = Object.freeze({
      api,
      label: '平盘订单销账处理',
      peerLabel: FUND_LABEL,
      importTips: `运行前须导入以下四张表（仅支持 .xlsx，表头须与模板一致）。标「共用」的表与「${FUND_LABEL}」是同一份，换掉后两个功能未确认的结果都会作废。`,
      keepOriginalsTips: `勾选后，导入的四张表与回导的待确认表各存一份原文件，可在「数据管理 → 原始文件」导出。换掉或删除后没有批次用到的会自动删除；取消勾选只影响之后的导入。这个设置与「${FUND_LABEL}」共用。`,
      pendingHint: (stats) => `${coverageText(stats)}待销账 ${stats.participated} 行：精准命中 ${stats.precise} 行，模糊命中 ${stats.fuzzy} 行，${stats.manual ? `人工调整 ${stats.manual} 行，` : ''}未命中 ${stats.missed} 行。${sharedLinkText(stats)}`,
      confirmedHint: (batch) => `批次 ${batch.batchNo} 已确认，销账 ${batch.stats.writtenOff} 行。可点击【导出文件】导出平盘订单销账表，到差错中心导入销账。`,
      runNote: ({ emptyChannels = [], undated = 0 }) => `${emptyChannels.length ? `全量表里没有这些渠道的数据：${emptyChannels.join('、')}。` : ''}${undated
        ? `有 ${undated} 行的账单日期无法识别，模糊命中时不能按日期就近取对方行。` : ''}`,
      configName: '销账处理配置',
      autoResult: WRITEOFF_ADJUST.autoResult,
      summaryHtml: writeoffSummaryHtml,
      config: { id: 'writeoff', label: '平盘订单销账处理' },
      data: {
        sections: { writeoff: '销账数据', matching: '对账单匹配表' },
        channelFilter: true,
        empty: '还没有销账数据。运行并确认后，数据按换汇渠道、账期保存在这里。',
        emptyRows: { writeoff: '没有销账的行', matching: '没有对账单行' },
        rowsText: (stats) => `销账 ${stats.writtenOff} 行`,
        contents: '销账数据、对账单匹配表'
      }
    });
    // 资金性质校验与销账走同一组主进程接口，请求里带上 feature 区分；销账的不带。
    const fundRequest = (payload) => ({ ...payload, feature: 'fund-nature' });
    const fundApi = Object.freeze({
      getState: () => api.getState(fundRequest()),
      importFile: (payload) => api.importFile(fundRequest(payload)),
      cancel: () => api.cancel(fundRequest()),
      getAssignment: () => api.getAssignment(fundRequest()),
      saveAssignment: (payload) => api.saveAssignment(fundRequest(payload)),
      savePeriod: (payload) => api.savePeriod(fundRequest(payload)),
      getConfig: () => api.getConfig(fundRequest()),
      saveConfig: (payload) => api.saveConfig(fundRequest(payload)),
      saveImportOptions: (payload) => api.saveImportOptions(fundRequest(payload)),
      run: (payload) => api.run(fundRequest(payload)),
      importAdjustments: () => api.importAdjustments(fundRequest()),
      confirm: (payload) => api.confirm(fundRequest(payload)),
      exportFile: (payload) => api.exportFile(fundRequest(payload)),
      exportOriginal: (payload) => api.exportOriginal(fundRequest(payload)),
      listOriginals: () => api.listOriginals(fundRequest()),
      deleteData: (payload) => api.deleteData(fundRequest(payload)),
      listData: () => api.listData(fundRequest()),
      listRows: (payload) => api.listRows(fundRequest(payload))
    });
    const features = new Map([
      [WRITEOFF_FUNCTION, writeoffFeature],
      [FUND_FUNCTION, global.__positionFundNature.createFundNatureFeature({
        api: fundApi, peerLabel: writeoffFeature.label, state, succeeded, clone, escapeHtml, optionsHtml, labelTipsHtml, listHtml, mountDialog, confirmDialog, showMessage,
        openImportDialog, importInput, cancelImport, startRun, adjustFileHtml, noAdjustmentText
      })]
    ]);
    state.feature = selectedFeature() || writeoffFeature;

    // —— 入口 ——

    // 功能下拉选中还没开放的几项时，五个入口都只提示后续开放。
    function guarded(handler) {
      return () => {
        if (selectedFeature()) return handler();
        return showMessage('敬请期待', `「${functionLabel()}」将在后续版本开放，敬请期待。目前可使用${[...features.values()].map((feature) => `「${feature.label}」`).join('')}。`);
      };
    }
    // 换到另一个已开放的功能：两边共用渠道分工、账期与两张输入表，离开期间可能改过，重新读状态（之前没读到的也再读一次）。
    // 换到还没开放的只换提示。
    function handleFunctionChange() {
      ++intentSeq;
      const feature = selectedFeature();
      if (!feature || (feature === state.feature && state.view)) { applyButtons(); showStage(); return; }
      state.feature = feature;
      state.view = null;
      applyButtons();
      setStatus('正在读取当前状态，请稍候…', 'info');
      refreshView().then((result) => {
        if (!live() || state.feature !== feature || state.busy) return;
        if (succeeded(result) || !selectedFeature()) showLatest();
        else setStatus(`状态读取失败：${failureText(result, '请稍后再试')}`, 'error');
      });
    }
    function handleExport() {
      if (state.busy) return null;
      return exportFile();
    }

    // —— 生命周期 ——

    async function enter() {
      if (disposed) return { status: 'stale' };
      active = true;
      const generation = ++renderGeneration;
      const feature = selectedFeature() || state.feature;
      if (feature !== state.feature) { state.feature = feature; state.view = null; }
      applyButtons();
      try {
        const result = await feature.api.getState();
        if (!live(generation)) return { status: 'stale' };
        // 读的时候换到别的功能了：那边自己会读，这一份不用。
        if (feature === state.feature) {
          if (!succeeded(result)) throw new Error(failureText(result, '状态读取失败'));
          state.view = result;
          applyButtons();
          showLatest();
        }
        entered = true;
        return { status: 'ready' };
      } catch (error) {
        if (!live(generation)) return { status: 'stale' };
        if (feature !== state.feature) return { status: 'ready' };
        setStatus(`状态读取失败：${error && error.message ? error.message : String(error)}`, 'error');
        return { status: 'error' };
      }
    }

    function leave() {
      if (pendingCalls > 0) return { status: 'blocked' };
      const closed = modalHost.closeOwner(OWNER, 'navigation');
      if (closed && closed.status === 'blocked') return { status: 'blocked' };
      active = false;
      ++renderGeneration;
      return { status: 'left' };
    }

    function invalidate() {
      return live() ? refreshView().then((result) => { if (live() && !state.busy && entered) showLatest(); return result; }) : Promise.resolve(null);
    }

    function dispose() {
      if (disposed) return;
      active = false;
      disposed = true;
      if (foreignTimer !== null) { global.clearTimeout(foreignTimer); foreignTimer = null; }
      ++renderGeneration;
      for (const handle of handles) if (handle.isOpen()) handle.dispose();
      handles.clear();
      state.busyListeners.clear();
      for (const remove of listeners.splice(0)) remove();
    }

    bind(elements.runBtn, 'click', guarded(handleRun));
    bind(elements.importBtn, 'click', guarded(handleImport));
    bind(elements.exportBtn, 'click', guarded(handleExport));
    bind(elements.configBtn, 'click', guarded(() => withView(() => openManager())));
    bind(elements.confirmBtn, 'click', guarded(handleConfirm));
    bind(elements.functionSelect, 'change', handleFunctionChange);

    return Object.freeze({
      enter,
      leave,
      invalidate,
      dispose,
      commands: Object.freeze({ run: handleRun, import: handleImport, export: handleExport, confirm: handleConfirm, openManager })
    });
  }

  const exported = Object.freeze({ createPositionReconciliationUI });
  global.__positionReconciliation = exported;
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
}(typeof window !== 'undefined' ? window : globalThis));
