'use strict';

// 表格文件数据处理：主面板（流程下拉 / 导入文件 / 开始运行 / 流程设置 / 数据管理）与各弹窗。
//   口径见 changes/v3.2.33/feat/table-file-processing/spec.md；读表头、执行流程都在主进程的后台线程，这里只做交互。
(function installTableFileProcessingController(global) {
  const OWNER = 'table-file-processing';
  const SECTIONS = Object.freeze({ runs: '执行记录', inputs: '输入文件', outputs: '输出文件' });
  const CHAINS = Object.freeze([
    ['merge', '合并', '多个文件合成一个文件。'],
    ['split', '拆分', '把 1 个文件按规则拆成多个文件。'],
    ['merge-split', '合并 → 拆分', '多个文件按文件名排序后当成一个整体，再按规则拆成多个文件。']
  ]);
  const FIELD_TYPES = Object.freeze([['number', '数字'], ['text', '文本']]);
  const AGGREGATIONS = Object.freeze([['sum', '求和'], ['count', '计数']]);
  const FILTER_OPS = Object.freeze([['eq', '等于'], ['ne', '不等于'], ['in', '属于清单'], ['empty', '为空'], ['notEmpty', '非空']]);
  const BUSY_LABELS = Object.freeze({ import: '导入', run: '运行', save: '保存', delete: '删除', export: '导出', sample: '读取样例文件' });
  const POLL_INTERVAL_MS = 1000;
  const SEARCH_DELAY_MS = 250;
  const HEADER_CHIP_LIMIT = 40;

  // 正文标签旁的 Tips（src/renderer/tips.js）；所在弹窗须调用一次 bindFloatingTips。
  function labelTipsHtml(text) {
    return global.__rendererTips.labelTipsHtml(text);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }
  const pad = (value) => String(value).padStart(2, '0');
  const formatCount = (value) => Number(value || 0).toLocaleString('en-US');
  const labelOf = (pairs, key) => (pairs.find(([id]) => id === key) || [key, key])[1];
  // 估计值只留两位有效数字，免得看着像精确数。
  const roughCount = (value) => formatCount(Number(value.toPrecision(2)));
  function remainingText(ms) {
    const minutes = Math.ceil(ms / 60000);
    if (minutes <= 1) return '不到 1 分钟';
    if (minutes < 60) return `约 ${minutes} 分钟`;
    return `约 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
  }
  // 运行中的状态，一句一行；文件名单独一行，状态框窄，接在后面会从中间折断。progress 由后台上报；threads 是正在用的线程数，threadReason 是原本要用几个线程、改成一个的原因；
  //   restarted：几个线程没做完，正在从头重做，进度从 0 重新算。
  function describeRunProgress(progress, { threads = 1, threadReason = '', restarted = false } = {}) {
    if (progress.phase === 'waiting') {
      return progress.maxWaitMs
        ? ['正在等待可用内存，或等其他任务结束', `已等 ${Math.round(progress.waitedMs / 1000)} 秒，满 ${Math.round(progress.maxWaitMs / 1000)} 秒就改用一个线程`]
        : ['正在等待其他任务结束…'];
    }
    const lines = progress.phase === 'finishing'
      ? [`正在收尾并核对：已完成 ${progress.outputFileCount} 个输出文件`, `共读入 ${formatCount(progress.rowCount)} 行`]
      : [`正在用 ${threads} 个线程${restarted ? '从头' : ''}处理第 ${progress.fileIndex}/${progress.fileCount} 个文件：`,
        progress.fileName,
        `已读 ${formatCount(progress.rowCount)} 行${progress.rowsPerSecond > 0 ? `，每秒约 ${roughCount(progress.rowsPerSecond)} 行` : ''}`];
    if (progress.remainingMs >= 0) lines.push(`${restarted ? '重做进度' : '总进度'} ${Math.floor(progress.share * 100)}%，预计还需${remainingText(progress.remainingMs)}`);
    if (threadReason) lines.push(`改用一个线程的原因：${threadReason}`);
    return lines;
  }
  // 执行记录里的处理方式：用了几个线程（0 为等待时就取消了）、只用一个的原因、按整个运行时间算的平均速度。
  function describePerformance({ threads, reason, rowsPerSecond }) {
    return `${threads > 0 ? `${threads} 个线程` : '没有开始处理'}${reason ? `（${reason}）` : ''}${rowsPerSecond > 0 ? `，平均每秒${rowsPerSecond < 1 ? '不足 1' : ` ${formatCount(rowsPerSecond)}`} 行` : ''}`;
  }
  function todayText() {
    const date = new Date();
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }
  const optionsHtml = (pairs, selected) => pairs.map(([value, label]) => (
    `<option value="${escapeHtml(value)}"${value === selected ? ' selected' : ''}>${escapeHtml(label)}</option>`
  )).join('');

  function emptyDraft() {
    return {
      id: null, name: '', chain: 'merge', headers: [], sampleFileName: '', alsoOutputMerged: false,
      splitMode: 'field', groups: [{ fileName: '', conditions: [{ field: '', valuesText: '' }] }], rowsPerFile: 500000,
      format: 'xlsx', fieldFormats: [], pivots: []
    };
  }
  function draftFromFlow(flow) {
    const config = flow.config || {};
    const split = config.split || {};
    const draft = emptyDraft();
    return {
      ...draft,
      id: flow.id,
      name: flow.name,
      chain: flow.chain,
      headers: Array.isArray(config.expectedHeaders) ? config.expectedHeaders.slice() : [],
      sampleFileName: config.sampleFileName || '',
      alsoOutputMerged: config.alsoOutputMerged === true,
      splitMode: split.mode === 'rows' ? 'rows' : 'field',
      groups: Array.isArray(split.groups) && split.groups.length
        ? split.groups.map((group) => ({
          fileName: group.fileName,
          conditions: group.conditions.map((condition) => ({ field: condition.field, valuesText: condition.values.join('\n') }))
        }))
        : draft.groups,
      rowsPerFile: split.rowsPerFile || draft.rowsPerFile,
      format: config.output && config.output.format === 'csv' ? 'csv' : 'xlsx',
      fieldFormats: ((config.output && config.output.fieldFormats) || []).map((item) => ({ field: item.field, type: item.type })),
      pivots: (config.pivots || []).map((pivot) => ({
        sheetName: pivot.sheetName,
        rowFields: pivot.rowFields.slice(),
        columnField: pivot.columnField || '',
        valueFields: pivot.valueFields.map((item) => ({ field: item.field, agg: item.agg })),
        filters: pivot.filters.map((item) => ({ field: item.field, op: item.op, valuesText: item.values.join('\n') })),
        totalRow: pivot.totalRow !== false
      }))
    };
  }
  function payloadFromDraft(draft) {
    return {
      id: draft.id,
      name: draft.name,
      chain: draft.chain,
      config: {
        expectedHeaders: draft.headers,
        sampleFileName: draft.sampleFileName,
        alsoOutputMerged: draft.alsoOutputMerged,
        split: {
          mode: draft.splitMode,
          rowsPerFile: Number(draft.rowsPerFile),
          groups: draft.groups.map((group) => ({
            fileName: group.fileName,
            conditions: group.conditions.map((condition) => ({ field: condition.field, values: condition.valuesText }))
          }))
        },
        output: { format: draft.format, fieldFormats: draft.fieldFormats },
        pivots: draft.pivots.map((pivot) => ({
          sheetName: pivot.sheetName,
          rowFields: pivot.rowFields,
          columnField: pivot.columnField,
          valueFields: pivot.valueFields,
          filters: pivot.filters.map((filter) => ({ field: filter.field, op: filter.op, values: filter.valuesText })),
          totalRow: pivot.totalRow
        }))
      }
    };
  }

  // 执行记录里的流程配置快照，转成几行说明。
  function describeConfig(config) {
    const lines = [];
    const headers = Array.isArray(config.expectedHeaders) ? config.expectedHeaders : [];
    const shorten = (values, limit) => `${values.slice(0, limit).join('、')}${values.length > limit ? ` 等 ${values.length} 个` : ''}`;
    lines.push(`处理链路：${labelOf(CHAINS, config.chain)}`);
    lines.push(`表头（${headers.length} 列）：${shorten(headers, 30)}`);
    if (config.split && config.split.mode === 'rows') lines.push(`拆分方式：按行数，每份 ${formatCount(config.split.rowsPerFile)} 行`);
    if (config.split && config.split.mode === 'field') {
      lines.push(`拆分方式：按字段值，${config.split.groups.length} 个分组`);
      config.split.groups.forEach((group, index) => {
        lines.push(`分组 ${index + 1}「${group.fileName}」：${group.conditions.map((condition) => `${condition.field} 属于（${shorten(condition.values, 10)}）`).join(' 且 ')}`);
      });
    }
    if (config.alsoOutputMerged) lines.push('同时输出合并文件：是');
    const output = config.output || { format: 'xlsx', fieldFormats: [] };
    lines.push(`输出格式：${output.format}`);
    if (output.fieldFormats.length) {
      lines.push(`字段格式${output.format === 'csv' ? '（csv 输出时不生效）' : ''}：${output.fieldFormats.map((item) => `${item.field}→${labelOf(FIELD_TYPES, item.type)}`).join('、')}`);
    }
    (config.pivots || []).forEach((pivot, index) => {
      const parts = [`行 ${pivot.rowFields.join('、')}`];
      if (pivot.columnField) parts.push(`列 ${pivot.columnField}`);
      parts.push(`值 ${pivot.valueFields.map((item) => `${labelOf(AGGREGATIONS, item.agg)}(${item.field})`).join('、')}`);
      if (pivot.filters.length) {
        parts.push(`筛选 ${pivot.filters.map((filter) => `${filter.field} ${labelOf(FILTER_OPS, filter.op)}${filter.values.length ? `（${shorten(filter.values, 5)}）` : ''}`).join(' 且 ')}`);
      }
      parts.push(pivot.totalRow ? '带总计行' : '不带总计行');
      lines.push(`数透表 ${index + 1}「${pivot.sheetName}」：${parts.join('；')}`);
    });
    return lines;
  }

  function createTableFileProcessingController({ api, panel, modalHost }) {
    if (!api || !panel || !modalHost) throw new TypeError('表格文件数据处理控制器缺少领域依赖');
    const document = panel.ownerDocument;
    const view = document.defaultView || global;
    let active = false;
    let disposed = false;
    let renderGeneration = 0;
    // 进行中的写入 / 运行调用数：大于 0 时不允许离开本模块。
    let pendingCalls = 0;
    let pollTimer = null;
    const live = (generation = renderGeneration) => active && !disposed && generation === renderGeneration;
    const handles = new Set();
    const listeners = [];

    const elements = {
      flowSelect: panel.querySelector('#tableFileProcessingFlowSelect'),
      importBtn: panel.querySelector('#tableFileProcessingImportBtn'),
      runBtn: panel.querySelector('#tableFileProcessingRunBtn'),
      flowSettingsBtn: panel.querySelector('#tableFileProcessingFlowSettingsBtn'),
      dataManagerBtn: panel.querySelector('#tableFileProcessingDataManagerBtn'),
      statusBox: panel.querySelector('#tableFileProcessingStatusBox')
    };
    if (!elements.flowSelect || !elements.importBtn || !elements.runBtn || !elements.flowSettingsBtn || !elements.dataManagerBtn) {
      throw new TypeError('表格文件数据处理面板缺少入口');
    }
    // busy：本窗口发起、尚未返回的操作；remote：主进程当前的后台任务（读表头 / 运行）及其进度；
    // notice：最近一次操作要留在状态框里的提示，导入文件或换流程后清掉。
    const state = { busy: null, flows: [], flowId: null, selection: null, remote: null, lastOutcome: null, notice: null };

    function bind(element, type, listener) {
      const guarded = (...args) => { if (live()) return listener(...args); };
      element.addEventListener(type, guarded);
      listeners.push(() => element.removeEventListener(type, guarded));
    }
    function track(promise) {
      pendingCalls += 1;
      return Promise.resolve(promise).finally(() => { pendingCalls -= 1; });
    }
    function setStatus(message, tone = 'info') {
      if (!live()) return;
      const text = elements.statusBox && elements.statusBox.querySelector('.status-box-text');
      if (text) text.textContent = String(message || '');
      if (elements.statusBox) elements.statusBox.dataset.tone = tone;
    }
    const succeeded = (result) => Boolean(result && result.status === 'success');
    const failureText = (result, fallback) => (result && result.message ? String(result.message) : fallback);

    function progressText(remote) {
      if (remote.cancelRequested) return '正在取消…';
      const progress = remote.progress;
      if (!progress) return remote.kind === 'run' ? '正在准备运行…' : '正在读取表头…';
      if (progress.phase === 'inspecting') return `正在读取表头：第 ${progress.fileIndex}/${progress.fileCount} 个文件 ${progress.fileName}`;
      return describeRunProgress(progress, remote).join('\n');
    }

    function renderStatus() {
      if (state.remote) return setStatus(progressText(state.remote), 'info');
      if (state.notice) return setStatus(state.notice.message, state.notice.tone);
      if (state.selection && state.selection.fileCount > 0) return setStatus(state.selection.message, state.selection.tone || 'info');
      if (state.lastOutcome) return setStatus(state.lastOutcome.message, state.lastOutcome.tone || 'info');
      if (!state.flows.length) return setStatus('请先在「流程设置」里新增流程', 'info');
      return setStatus('欢迎使用小助手', 'info');
    }

    // 运行中【开始运行】变【取消运行】；读表头时【导入文件】变【取消导入】；其余入口不可用。
    function applyButtons() {
      const running = Boolean(state.remote && state.remote.kind === 'run');
      const inspecting = Boolean(state.remote && state.remote.kind === 'inspect') && state.busy === 'import';
      const occupied = Boolean(state.busy) || Boolean(state.remote);
      const cancelling = Boolean(state.remote && state.remote.cancelRequested);
      elements.runBtn.textContent = running ? '取消运行' : '开始运行';
      elements.runBtn.disabled = running ? cancelling : (occupied || !state.flowId);
      elements.importBtn.textContent = inspecting ? '取消导入' : '导入文件';
      elements.importBtn.disabled = inspecting ? cancelling : (occupied || !state.flowId);
      elements.flowSelect.disabled = occupied || !state.flows.length;
      elements.flowSettingsBtn.disabled = occupied;
      elements.dataManagerBtn.disabled = occupied;
    }

    function renderFlowSelect() {
      const selected = state.flowId == null ? '' : String(state.flowId);
      elements.flowSelect.innerHTML = state.flows.length
        ? state.flows.map((flow) => `<option value="${flow.id}"${String(flow.id) === selected ? ' selected' : ''}>${escapeHtml(flow.name)}</option>`).join('')
        : '<option value=""></option>';
      const current = state.flows.find((flow) => String(flow.id) === selected);
      elements.flowSelect.title = current ? `${current.name}（${current.chainLabel}，输出 ${current.format}）` : '';
    }

    function applyState(next) {
      if (!succeeded(next)) return;
      state.flows = Array.isArray(next.flows) ? next.flows : [];
      const stillThere = state.flows.some((flow) => flow.id === state.flowId);
      if (!stillThere) state.flowId = state.flows.length ? state.flows[0].id : null;
      state.selection = next.selection || null;
      state.remote = next.active || null;
      state.lastOutcome = next.lastOutcome || null;
      if (!live()) return;
      renderFlowSelect();
      applyButtons();
      renderStatus();
      // 本窗口发起的导入 / 运行在后台任务开始前（还在选文件、选目录）也保持轮询，任务一开始就能看到进度。
      if (state.remote || state.busy === 'import' || state.busy === 'run') startPolling(); else stopPolling();
    }

    async function refreshPanelState() {
      const generation = renderGeneration;
      if (!live(generation)) return null;
      try {
        let result = await api.getState({ flowId: state.flowId });
        if (!live(generation)) return result;
        // 所选流程已不在清单里时改选第一个，再按它核对一次已选文件。
        if (succeeded(result) && Array.isArray(result.flows) && result.flows.length
          && !result.flows.some((flow) => flow.id === state.flowId)) {
          state.flowId = result.flows[0].id;
          result = await api.getState({ flowId: state.flowId });
          if (!live(generation)) return result;
        }
        applyState(result);
        return result;
      } catch (_error) {
        return null;
      }
    }

    function stopPolling() {
      if (pollTimer !== null) { view.clearInterval(pollTimer); pollTimer = null; }
    }
    function startPolling() {
      if (pollTimer !== null || !live()) return;
      pollTimer = view.setInterval(() => { if (live()) refreshPanelState(); else stopPolling(); }, POLL_INTERVAL_MS);
    }

    // 弹窗骨架与资金对账数据处理的「链接表管理」一致：通用弹窗卡片，标题栏之后依次是正文与通栏底栏。
    function mountDialog({ title, className = '', contentHtml = '', initialFocusSelector = '', onClose, canClose, parent = undefined }) {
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
        dialog.className = `modal-card table-file-card ${className}`.trim();
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('aria-label', title);
        dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">${escapeHtml(title)}</div>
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
            || dialog.querySelector('input:not(:disabled), select:not(:disabled), button:not([data-action="close"]):not(:disabled)'),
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

    const listHtml = (lines) => (lines && lines.length
      ? `<ul class="table-file-detail-list">${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>`
      : '');

    function showMessage(title, message, { tone = 'info', detailLines = [], note = '' } = {}) {
      return openValueDialog({
        title,
        contentHtml: `
        <div class="table-file-dialog-body">
          <p class="table-file-message" data-tone="${escapeHtml(tone)}">${escapeHtml(message)}</p>
          ${listHtml(detailLines)}
          ${note ? `<p class="table-file-note">${escapeHtml(note)}</p>` : ''}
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
    function confirmDialog({ title, message, detailLines = [], warning = '', confirmText = '确认', danger = false, focusCancel = false }) {
      return openValueDialog({
        title,
        initialFocusSelector: focusCancel ? '[data-action="cancel"]' : '[data-action="confirm"]',
        contentHtml: `
        <div class="table-file-dialog-body">
          <p class="table-file-message">${escapeHtml(message)}</p>
          ${listHtml(detailLines)}
          ${warning ? `<p class="table-file-warning">${escapeHtml(warning)}</p>` : ''}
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

    // 一次操作：期间入口不可用；结束后刷新状态。异常在状态框与弹窗里说明。
    async function runTask(kind, task) {
      if (state.busy || !live()) return null;
      const generation = renderGeneration;
      state.busy = kind;
      applyButtons();
      try {
        return await task(generation);
      } catch (error) {
        if (live(generation)) {
          const message = error && error.message ? error.message : String(error);
          state.notice = { message: `${BUSY_LABELS[kind]}失败：${message}`, tone: 'error' };
          showMessage(`${BUSY_LABELS[kind]}失败`, message, { tone: 'error' });
        }
        return null;
      } finally {
        state.busy = null;
        if (live()) applyButtons();
        await refreshPanelState();
      }
    }

    // 未成功的结果：留在状态框并弹窗说明。主进程正在做别的事时返回 busy。
    function reportOutcome(title, result, fallback) {
      const tone = result && result.status === 'busy' ? 'warning' : 'error';
      const text = failureText(result, fallback);
      state.notice = { message: `${title}：${text}`, tone };
      renderStatus();
      return showMessage(title, text, { tone, detailLines: (result && result.detailLines) || [] });
    }

    async function requestCancel() {
      try { await api.cancel(); } catch (_error) { /* 取消只是请求，失败时任务照常结束 */ }
      await refreshPanelState();
    }

    // —— 导入文件 ——

    function handleImport() {
      if (state.busy === 'import' && state.remote && state.remote.kind === 'inspect') return requestCancel();
      if (!state.flowId) return null;
      return runTask('import', async (generation) => {
        startPolling();
        const result = await track(api.importFiles({ flowId: state.flowId }));
        if (!live(generation) || !result || result.status === 'dismissed') return;
        if (result.status === 'cancelled') {
          state.notice = { message: '已取消导入', tone: 'warning' };
          return;
        }
        if (!succeeded(result)) { reportOutcome('导入失败', result, '导入未完成'); return; }
        state.notice = null;
        const refreshed = await refreshPanelState();
        const selection = refreshed && refreshed.selection;
        if (live(generation) && selection && selection.fileCount > 0 && !selection.ok) {
          showMessage('导入的文件有问题', selection.message, { tone: 'error', detailLines: selection.detailLines });
        }
      });
    }

    // —— 开始运行 ——

    function handleRun() {
      if (state.remote && state.remote.kind === 'run') return requestCancel();
      if (!state.flowId) return null;
      return runTask('run', async (generation) => {
        const flowId = state.flowId;
        startPolling();
        let result = await track(api.run({ flowId }));
        if (live(generation) && result && result.status === 'confirm') {
          const agreed = await confirmDialog({
            title: '磁盘空间可能不够',
            message: result.message,
            detailLines: result.detailLines,
            warning: result.warning,
            confirmText: '继续运行',
            focusCancel: true
          });
          if (!agreed || !live(generation)) return;
          result = await track(api.run({ flowId, confirmLowSpace: true }));
        }
        if (!live(generation) || !result || result.status === 'dismissed') return;
        state.notice = null;
        if (succeeded(result)) {
          showMessage('运行完成', result.message, { tone: result.tone === 'warning' ? 'warning' : 'success', detailLines: result.detailLines });
          return;
        }
        if (result.status === 'cancelled') {
          state.notice = { message: result.message || '已取消运行', tone: 'warning' };
          // 一般只在状态框里提示；有没清理掉的文件时要弹出来说明在哪里。
          if (Array.isArray(result.detailLines) && result.detailLines.length > 0) {
            showMessage('已取消运行', state.notice.message, { tone: 'warning', detailLines: result.detailLines });
          }
          return;
        }
        reportOutcome(result.status === 'busy' ? '暂时不能运行' : '运行未完成', result, '运行未完成');
      });
    }

    // —— 流程设置 ——

    function openFlowSettings() {
      // busy：删除进行中，不能关闭；editing：正在读取或编辑一个流程，【修改】【新增流程】不再响应（连点只开一个编辑窗），
      //   但不挡关闭与离开本模块。
      const settings = { flows: [], busy: false, editing: false };
      const modal = mountDialog({
        title: '流程设置',
        parent: null,
        className: 'table-file-flows-card',
        canClose: () => !settings.busy,
        onClose: () => refreshPanelState(),
        contentHtml: `
        <div class="table-file-dialog-body table-file-flows-body" data-role="flows"></div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="add-flow">新增流程</button>
          <button class="secondary-btn small" type="button" data-action="return">返回</button>
        </div>
      `
      });
      if (!modal) return null;
      const body = modal.dialog.querySelector('[data-role="flows"]');

      function draw() {
        if (!settings.flows.length) {
          body.innerHTML = '<div class="table-file-empty">还没有流程。点【新增流程】把固定的合并、拆分方式存下来。</div>';
          return;
        }
        body.innerHTML = `
        <div class="table-wrapper table-file-table-wrap">
          <table class="data-table table-file-flows-table">
            <thead><tr><th>序号</th><th>流程名称</th><th>处理链路</th><th>执行操作</th></tr></thead>
            <tbody>${settings.flows.map((flow, index) => `
              <tr>
                <td>${index + 1}</td>
                <td class="table-file-wrap">${escapeHtml(flow.name)}</td>
                <td>${escapeHtml(flow.chainLabel)}</td>
                <td class="table-file-row-actions">
                  <button class="text-action" type="button" data-flow-action="edit" data-id="${flow.id}">修改</button>
                  <button class="text-action danger" type="button" data-flow-action="delete" data-id="${flow.id}">删除</button>
                </td>
              </tr>`).join('')}</tbody>
          </table>
        </div>`;
        body.querySelectorAll('[data-flow-action]').forEach((button) => {
          button.addEventListener('click', () => {
            const flow = settings.flows.find((item) => String(item.id) === button.dataset.id);
            if (!flow || settings.busy || settings.editing) return;
            if (button.dataset.flowAction === 'edit') editFlow(flow.id);
            else removeFlow(flow);
          });
        });
      }

      async function load() {
        const result = await refreshPanelState();
        if (!modal.isCurrent()) return;
        settings.flows = succeeded(result) ? result.flows : state.flows;
        draw();
      }

      async function editFlow(id) {
        settings.editing = true;
        let saved = false;
        try {
          saved = await openFlowEditor(id, modal);
        } finally {
          settings.editing = false;
        }
        if (saved && modal.isCurrent()) await load();
      }

      async function removeFlow(flow) {
        const agreed = await confirmDialog({
          title: '删除流程',
          message: `确认删除流程「${flow.name}」？`,
          detailLines: ['已有的执行记录不受影响。'],
          warning: '删除后不可恢复，需要时请重新新增。',
          confirmText: '删除',
          danger: true,
          focusCancel: true
        });
        if (!agreed || !modal.isCurrent()) return;
        settings.busy = true;
        await runTask('delete', async () => {
          const result = await track(api.deleteFlow(flow.id));
          if (succeeded(result)) state.notice = { message: result.message, tone: 'success' };
          else await reportOutcome('删除失败', result, '删除未完成');
        });
        settings.busy = false;
        if (modal.isCurrent()) await load();
      }

      modal.dialog.querySelector('[data-action="add-flow"]').addEventListener('click', () => { if (!settings.busy && !settings.editing) editFlow(null); });
      modal.dialog.querySelector('[data-action="return"]').addEventListener('click', () => modal.close());
      settings.flows = state.flows;
      draw();
      load();
      return modal;
    }

    // —— 新增 / 修改流程 ——

    function editorHtml(draft) {
      const headerPairs = [...new Set(draft.headers.filter((header) => header !== ''))].map((header) => [header, header]);
      const fieldSelect = (path, value, extraClass = '', blankLabel = '请选择字段') => {
        const fieldPairs = [['', blankLabel], ...headerPairs];
        return `<select class="table-file-input table-file-select ${extraClass}" data-path="${path}">${optionsHtml(
          fieldPairs.some(([id]) => id === value) ? fieldPairs : [...fieldPairs, [value, `${value}（不在表头里）`]], value)}</select>`;
      };
      const removeBtn = (action, attrs, label = '删除') => `<button class="text-action danger" type="button" data-action="${action}" ${attrs}>${label}</button>`;
      const hasHeaders = draft.headers.length > 0;
      const splitting = draft.chain !== 'merge';
      const csv = draft.format === 'csv';
      const chips = draft.headers.slice(0, HEADER_CHIP_LIMIT).map((header) => `<span class="table-file-chip">${escapeHtml(header === '' ? '（空）' : header)}</span>`).join('');

      const groupsHtml = draft.groups.map((group, g) => `
        <div class="table-file-block">
          <div class="table-file-block-head">
            <strong>分组 ${g + 1}</strong>
            <input class="table-file-input" type="text" data-path="groups.${g}.fileName" value="${escapeHtml(group.fileName)}" placeholder="输出文件名（不用写扩展名）" maxlength="120" aria-label="分组 ${g + 1} 的输出文件名" />
            ${draft.groups.length > 1 ? removeBtn('remove-group', `data-g="${g}"`, '删除分组') : ''}
          </div>
          ${group.conditions.map((condition, c) => `
          <div class="table-file-line">
            ${fieldSelect(`groups.${g}.conditions.${c}.field`, condition.field)}
            <textarea class="table-file-input table-file-values" data-path="groups.${g}.conditions.${c}.valuesText" rows="2" placeholder="每行一个值，可直接粘贴一列" aria-label="值清单">${escapeHtml(condition.valuesText)}</textarea>
            ${group.conditions.length > 1 ? removeBtn('remove-condition', `data-g="${g}" data-c="${c}"`) : ''}
          </div>`).join('')}
          <button class="text-action" type="button" data-action="add-condition" data-g="${g}">添加条件</button>
        </div>`).join('');

      const pivotsHtml = draft.pivots.map((pivot, p) => `
        <div class="table-file-block">
          <div class="table-file-block-head">
            <strong>数透表 ${p + 1}</strong>
            <input class="table-file-input" type="text" data-path="pivots.${p}.sheetName" value="${escapeHtml(pivot.sheetName)}" placeholder="sheet 名称" maxlength="31" aria-label="数透表 ${p + 1} 的 sheet 名称" />
            ${removeBtn('remove-pivot', `data-p="${p}"`, '删除数透表')}
          </div>
          <div class="table-file-pivot-grid">
            <span class="table-file-pivot-label">行字段</span>
            <div class="table-file-pivot-items">
              ${pivot.rowFields.map((field, r) => `<span class="table-file-inline">${fieldSelect(`pivots.${p}.rowFields.${r}`, field, 'compact')}${pivot.rowFields.length > 1 ? removeBtn('remove-row-field', `data-p="${p}" data-i="${r}"`) : ''}</span>`).join('')}
              <button class="text-action" type="button" data-action="add-row-field" data-p="${p}">添加</button>
            </div>
            <span class="table-file-pivot-label">列字段</span>
            <div class="table-file-pivot-items">
              ${fieldSelect(`pivots.${p}.columnField`, pivot.columnField, 'compact', '不设列字段')}
            </div>
            <span class="table-file-pivot-label">值字段</span>
            <div class="table-file-pivot-items">
              ${pivot.valueFields.map((item, v) => `<span class="table-file-inline">${fieldSelect(`pivots.${p}.valueFields.${v}.field`, item.field, 'compact')}<select class="table-file-input table-file-select narrow" data-path="pivots.${p}.valueFields.${v}.agg">${optionsHtml(AGGREGATIONS, item.agg)}</select>${pivot.valueFields.length > 1 ? removeBtn('remove-value-field', `data-p="${p}" data-i="${v}"`) : ''}</span>`).join('')}
              <button class="text-action" type="button" data-action="add-value-field" data-p="${p}">添加</button>
            </div>
            <span class="table-file-pivot-label">筛选</span>
            <div class="table-file-pivot-items column">
              ${pivot.filters.map((filter, f) => `<div class="table-file-line">${fieldSelect(`pivots.${p}.filters.${f}.field`, filter.field, 'compact')}<select class="table-file-input table-file-select narrow" data-path="pivots.${p}.filters.${f}.op" data-rerender="1">${optionsHtml(FILTER_OPS, filter.op)}</select>${filter.op === 'empty' || filter.op === 'notEmpty' ? '' : `<textarea class="table-file-input table-file-values" data-path="pivots.${p}.filters.${f}.valuesText" rows="${filter.op === 'in' ? 2 : 1}" placeholder="${filter.op === 'in' ? '每行一个值' : '填一个值'}" aria-label="筛选值">${escapeHtml(filter.valuesText)}</textarea>`}${removeBtn('remove-filter', `data-p="${p}" data-i="${f}"`)}</div>`).join('')}
              <button class="text-action" type="button" data-action="add-filter" data-p="${p}">添加筛选条件</button>
            </div>
            <span class="table-file-pivot-label">总计行</span>
            <div class="table-file-pivot-items">
              <label class="table-file-check"><input type="checkbox" data-path="pivots.${p}.totalRow"${pivot.totalRow ? ' checked' : ''} />在最后一行输出总计</label>
            </div>
          </div>
        </div>`).join('');

      return `
        <section class="table-file-section">
          <h4>基本信息</h4>
          <label class="table-file-field"><span>流程名称</span>
            <input class="table-file-input" type="text" data-path="name" value="${escapeHtml(draft.name)}" maxlength="60" placeholder="会用作输出文件夹与合并文件的名称" />
          </label>
          <div class="table-file-field"><span>处理链路${labelTipsHtml(CHAINS.map(([, label, text]) => `${label}：${text}`).join('\n'))}</span>
            <div class="table-file-choice">${CHAINS.map(([id, label]) => `<label><input type="radio" name="tableFileChain" value="${id}" data-path="chain" data-rerender="1"${draft.chain === id ? ' checked' : ''} />${label}</label>`).join('')}</div>
          </div>
          <div class="table-file-field"><span>样例文件${labelTipsHtml('选一个表头有代表性的文件，读出表头作为这个流程的预期表头。以后导入的文件表头必须与它完全一致。')}</span>
            <div class="table-file-sample">
              <button class="secondary-btn small" type="button" data-action="read-sample">读取样例文件</button>
              ${hasHeaders ? `<span class="table-file-hint">已读取 ${draft.headers.length} 个字段${draft.sampleFileName ? `（样例：${escapeHtml(draft.sampleFileName)}）` : ''}</span>` : ''}
            </div>
            ${hasHeaders ? `<div class="table-file-chips">${chips}${draft.headers.length > HEADER_CHIP_LIMIT ? `<span class="table-file-chip more">等 ${draft.headers.length} 个</span>` : ''}</div>` : ''}
          </div>
        </section>
        ${splitting ? `
        <section class="table-file-section">
          <h4>拆分设置</h4>
          <div class="table-file-field"><span>拆分方式${labelTipsHtml('按字段值：每个分组输出一个文件。一个分组里的条件要全部满足才算命中；两个分组不能同时命中同一行。没有命中任何分组的行不写进分组文件（勾了「同时输出合并文件」时仍在合并文件里），行数与取值会记在执行记录里。')}</span>
            <div class="table-file-choice">
              <label><input type="radio" name="tableFileSplitMode" value="field" data-path="splitMode" data-rerender="1"${draft.splitMode === 'field' ? ' checked' : ''} />按字段值</label>
              <label><input type="radio" name="tableFileSplitMode" value="rows" data-path="splitMode" data-rerender="1"${draft.splitMode === 'rows' ? ' checked' : ''} />按行数</label>
            </div>
          </div>
          ${draft.chain === 'merge-split' ? `<label class="table-file-check"><input type="checkbox" data-path="alsoOutputMerged"${draft.alsoOutputMerged ? ' checked' : ''} />同时输出合并文件（含全部行）</label>` : ''}
          ${draft.splitMode === 'rows' ? `
          <label class="table-file-field"><span>每份行数</span>
            <input class="table-file-input table-file-number" type="number" data-path="rowsPerFile" value="${escapeHtml(draft.rowsPerFile)}" min="100" step="1" />
          </label>` : `
          ${groupsHtml}
          <button class="secondary-btn small" type="button" data-action="add-group">添加分组</button>`}
        </section>` : ''}
        <section class="table-file-section">
          <h4>输出设置</h4>
          <div class="table-file-field"><span>文件格式</span>
            <div class="table-file-choice">
              <label><input type="radio" name="tableFileFormat" value="xlsx" data-path="format" data-rerender="1"${!csv ? ' checked' : ''} />xlsx</label>
              <label><input type="radio" name="tableFileFormat" value="csv" data-path="format" data-rerender="1"${csv ? ' checked' : ''} />csv</label>
            </div>
          </div>
          <div class="table-file-field${csv ? ' is-disabled' : ''}"><span>字段格式${csv ? '' : labelTipsHtml('没有指定的字段跟随源文件（csv 来源全部是文本）。指定为「数字」后，转不成数字或超过 15 位的值保留原文本，并在状态框与执行记录里提示。')}</span>
            ${draft.fieldFormats.map((item, i) => `
            <div class="table-file-line">
              ${fieldSelect(`fieldFormats.${i}.field`, item.field, 'compact')}
              <select class="table-file-input table-file-select narrow" data-path="fieldFormats.${i}.type">${optionsHtml(FIELD_TYPES, item.type)}</select>
              ${removeBtn('remove-field-format', `data-i="${i}"`)}
            </div>`).join('')}
            <button class="text-action" type="button" data-action="add-field-format">添加字段格式</button>
            ${csv ? '<p class="table-file-hint">csv 里没有数据格式，这里的设置在输出 csv 时不生效。</p>' : ''}
          </div>
        </section>
        <section class="table-file-section">
          <h4>数透表${labelTipsHtml(`工具把汇总结果算好写成普通 sheet（不是 Excel 原生数透表）。每个输出文件各带各的，只汇总该文件的数据${csv ? '；输出 csv 时汇总另存为同名加「_汇总」的 xlsx' : ''}。`)}</h4>
          ${pivotsHtml}
          <button class="secondary-btn small" type="button" data-action="add-pivot">添加数透表</button>
        </section>`;
    }

    // 打开新增 / 修改流程；保存成功得到 true。owner：发起的「流程设置」弹窗。读取期间离开了本模块（再进入也算）、
    //   或者关掉了流程设置，读到的结果作废，不再弹出编辑窗。
    async function openFlowEditor(id, owner = null) {
      let draft = emptyDraft();
      if (id != null) {
        const generation = renderGeneration;
        let loaded;
        try { loaded = await api.getFlow(id); } catch (error) { loaded = { status: 'error', message: error && error.message ? error.message : String(error) }; }
        if (!live(generation) || (owner && !owner.isCurrent())) return false;
        if (!succeeded(loaded)) { await reportOutcome('读取流程失败', loaded, '读取未完成'); return false; }
        draft = draftFromFlow(loaded.flow);
      }
      const editor = { busy: false };
      return openValueDialog({
        title: id == null ? '新增流程' : '修改流程',
        className: 'table-file-editor-card',
        initialFocusSelector: '[data-path="name"]',
        canClose: () => !editor.busy,
        contentHtml: `
        <div class="table-file-dialog-body table-file-editor-body" data-role="editor">${editorHtml(draft)}</div>
        <div class="dialog-actions right">
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
          <button class="primary-btn small" type="button" data-action="save">保存</button>
        </div>
      `
      }, (modal) => {
        const body = modal.dialog.querySelector('[data-role="editor"]');
        const saveButton = modal.dialog.querySelector('[data-action="save"]');
        const cancelButton = modal.dialog.querySelector('[data-action="cancel"]');
        modal.handle.closed.then(global.__rendererTips.bindFloatingTips({ overlay: modal.overlay, root: body, scroller: body }).hide);

        function render() {
          const top = body.scrollTop;
          body.innerHTML = editorHtml(draft);
          body.scrollTop = top;
        }
        function setBusy(busy) {
          editor.busy = busy;
          saveButton.disabled = busy;
          cancelButton.disabled = busy;
          body.querySelectorAll('button, input, select, textarea').forEach((control) => { control.disabled = busy; });
        }
        function target(path) {
          const keys = path.split('.');
          let owner = draft;
          for (let index = 0; index < keys.length - 1; index += 1) owner = owner[keys[index]];
          return [owner, keys[keys.length - 1]];
        }
        function onEdit(event) {
          const control = event.target;
          if (!control || !control.dataset || !control.dataset.path) return;
          if (control.type === 'radio' && !control.checked) return;
          const [owner, key] = target(control.dataset.path);
          owner[key] = control.type === 'checkbox' ? control.checked : control.value;
          if (control.dataset.rerender) render();
        }
        const blankPivot = () => ({ sheetName: `汇总${draft.pivots.length + 1}`, rowFields: [''], columnField: '', valueFields: [{ field: '', agg: 'sum' }], filters: [], totalRow: true });
        const ACTIONS = {
          'add-group': () => draft.groups.push({ fileName: '', conditions: [{ field: '', valuesText: '' }] }),
          'remove-group': (data) => draft.groups.splice(Number(data.g), 1),
          'add-condition': (data) => draft.groups[Number(data.g)].conditions.push({ field: '', valuesText: '' }),
          'remove-condition': (data) => draft.groups[Number(data.g)].conditions.splice(Number(data.c), 1),
          'add-field-format': () => draft.fieldFormats.push({ field: '', type: 'number' }),
          'remove-field-format': (data) => draft.fieldFormats.splice(Number(data.i), 1),
          'add-pivot': () => draft.pivots.push(blankPivot()),
          'remove-pivot': (data) => draft.pivots.splice(Number(data.p), 1),
          'add-row-field': (data) => draft.pivots[Number(data.p)].rowFields.push(''),
          'remove-row-field': (data) => draft.pivots[Number(data.p)].rowFields.splice(Number(data.i), 1),
          'add-value-field': (data) => draft.pivots[Number(data.p)].valueFields.push({ field: '', agg: 'sum' }),
          'remove-value-field': (data) => draft.pivots[Number(data.p)].valueFields.splice(Number(data.i), 1),
          'add-filter': (data) => draft.pivots[Number(data.p)].filters.push({ field: '', op: 'eq', valuesText: '' }),
          'remove-filter': (data) => draft.pivots[Number(data.p)].filters.splice(Number(data.i), 1)
        };

        async function readSample() {
          setBusy(true);
          let result;
          try { result = await track(api.readSampleHeaders()); } catch (error) { result = { status: 'error', message: error && error.message ? error.message : String(error) }; }
          if (!modal.isCurrent()) return;
          setBusy(false);
          if (!result || result.status === 'dismissed') return;
          if (!succeeded(result)) { showMessage('读取样例文件失败', failureText(result, '读取未完成'), { tone: result.status === 'busy' ? 'warning' : 'error', detailLines: (result && result.detailLines) || [] }); return; }
          draft.headers = result.headers;
          draft.sampleFileName = result.fileName;
          render();
        }

        async function save() {
          setBusy(true);
          let result;
          try { result = await track(api.saveFlow(payloadFromDraft(draft))); } catch (error) { result = { status: 'error', message: error && error.message ? error.message : String(error) }; }
          if (!modal.isCurrent()) return;
          setBusy(false);
          if (!succeeded(result)) {
            showMessage('不能保存', failureText(result, '保存未完成'), { tone: 'error', detailLines: (result && result.detailLines) || [] });
            return;
          }
          state.notice = { message: result.message, tone: 'success' };
          editor.busy = false;
          modal.submit(true);
        }

        body.addEventListener('input', onEdit);
        body.addEventListener('change', onEdit);
        body.addEventListener('click', (event) => {
          const button = event.target && event.target.closest ? event.target.closest('[data-action]') : null;
          if (!button || editor.busy) return;
          if (button.dataset.action === 'read-sample') { readSample(); return; }
          const action = ACTIONS[button.dataset.action];
          if (!action) return;
          action(button.dataset);
          render();
        });
        saveButton.addEventListener('click', () => { if (!editor.busy) save(); });
        cancelButton.addEventListener('click', () => modal.close());
        // contentHtml 已按 draft 画好，这里不再重画：重画会换掉刚获得焦点的「流程名称」，焦点要等下一帧才回来，
        //   而隐藏窗口里下一帧可能迟迟不来（release/v3.2.33 PR #282 的 Windows CI 因此失败）。
      }).then((value) => value === true);
    }

    // —— 数据管理 ——

    const stateTag = (row) => `<span class="table-file-state" data-state="${escapeHtml(row.status)}">${escapeHtml(row.statusLabel)}</span>`;
    const TABLES = Object.freeze({
      runs: {
        className: 'table-file-runs-table',
        empty: '没有执行记录',
        head: ['运行时间', '流程名称', '处理链路', ['结果', 'center'], ['输入', 'number'], ['输出', 'number'], ['未命中', 'number'], ['耗时', 'number'], '操作'],
        row: (row) => `
          <td>${escapeHtml(row.startedAtText)}</td>
          <td class="table-file-wrap">${escapeHtml(row.flowName)}</td>
          <td>${escapeHtml(row.chainLabel)}</td>
          <td class="table-file-center">${stateTag(row)}</td>
          <td class="number">${formatCount(row.inputFileCount)} 个 / ${formatCount(row.inputRowCount)} 行</td>
          <td class="number">${formatCount(row.outputFileCount)} 个 / ${formatCount(row.outputRowCount)} 行</td>
          <td class="number">${row.unmatchedRowCount > 0 ? `${formatCount(row.unmatchedRowCount)} 行` : '—'}</td>
          <td class="number">${escapeHtml(row.durationText)}</td>
          <td class="table-file-row-actions">
            <button class="text-action" type="button" data-run-action="view" data-id="${row.id}">查看</button>
            <button class="text-action danger" type="button" data-run-action="delete" data-id="${row.id}">删除</button>
          </td>`
      },
      inputs: {
        className: 'table-file-files-table',
        empty: '没有输入文件记录',
        head: ['运行时间', '流程名称', ['顺序', 'number'], '文件名', ['大小', 'number'], ['sheet 数', 'number'], ['行数', 'number']],
        row: (row) => `
          <td>${escapeHtml(row.startedAtText)}</td>
          <td class="table-file-wrap">${escapeHtml(row.flowName)}</td>
          <td class="number">${row.seq}</td>
          <td class="table-file-wrap">${escapeHtml(row.fileName)}</td>
          <td class="number">${escapeHtml(row.byteSizeText)}</td>
          <td class="number">${formatCount(row.sheetCount)}</td>
          <td class="number">${formatCount(row.rowCount)}</td>`
      },
      outputs: {
        className: 'table-file-files-table',
        empty: '没有输出文件记录',
        head: ['运行时间', '流程名称', '文件名', '类型', ['大小', 'number'], ['sheet 数', 'number'], ['行数', 'number'], '输出文件夹'],
        row: (row) => `
          <td>${escapeHtml(row.startedAtText)}</td>
          <td class="table-file-wrap">${escapeHtml(row.flowName)}</td>
          <td class="table-file-wrap">${escapeHtml(row.fileName)}</td>
          <td>${escapeHtml(row.kindLabel)}</td>
          <td class="number">${escapeHtml(row.byteSizeText)}</td>
          <td class="number">${formatCount(row.sheetCount)}</td>
          <td class="number">${formatCount(row.rowCount)}</td>
          <td class="table-file-wrap" title="${escapeHtml(row.outputDir || '')}">${escapeHtml(String(row.outputDir || '').split(/[\\/]/).pop())}</td>`
      }
    });

    function tableHtml(section, rows, filtered) {
      const table = TABLES[section];
      if (!rows.length) return `<div class="table-file-empty">${escapeHtml(filtered ? `${table.empty}符合当前的日期或查询` : table.empty)}</div>`;
      return `
      <div class="table-wrapper table-file-table-wrap">
        <table class="data-table ${table.className}">
          <thead><tr>${table.head.map((cell) => (Array.isArray(cell)
    ? `<th class="${cell[1] === 'center' ? 'table-file-center' : cell[1]}">${cell[0]}</th>`
    : `<th>${cell}</th>`)).join('')}</tr></thead>
          <tbody>${rows.map((row) => `<tr>${table.row(row)}</tr>`).join('')}</tbody>
        </table>
      </div>`;
    }

    function openRunDetail(id) {
      return openValueDialog({
        title: '查看执行记录',
        className: 'table-file-detail-card',
        contentHtml: `
        <div class="table-file-dialog-body" data-role="detail" aria-busy="true"><div class="table-file-empty">正在读取…</div></div>
        <div class="dialog-actions right">
          <button class="secondary-btn small" type="button" data-action="confirm">关闭</button>
        </div>
      `
      }, async (modal) => {
        modal.dialog.querySelector('[data-action="confirm"]').addEventListener('click', () => modal.close());
        const body = modal.dialog.querySelector('[data-role="detail"]');
        let result;
        try { result = await api.getRun(id); } catch (error) { result = { status: 'error', message: error && error.message ? error.message : String(error) }; }
        if (!modal.isCurrent()) return;
        body.setAttribute('aria-busy', 'false');
        if (!succeeded(result)) {
          body.innerHTML = `<div class="table-file-empty table-file-load-error"><p>${escapeHtml(failureText(result, '读取失败'))}</p></div>`;
          return;
        }
        const run = result.run;
        const detail = run.detail || {};
        const conservation = detail.conservation;
        const unmatched = detail.unmatched;
        const facts = [
          ['流程名称', run.flowName], ['处理链路', run.chainLabel], ['结果', run.statusLabel],
          ['运行时间', run.startedAtText], ['耗时', run.durationText],
          ...(detail.performance ? [['处理方式', describePerformance(detail.performance)]] : []),
          ['输出位置', run.outputDir || '（无）']
        ];
        const conservationLines = conservation ? [
          `输入 ${formatCount(conservation.inputRowCount)} 行`,
          ...(conservation.mergedRowCount == null ? [] : [`合并文件 ${formatCount(conservation.mergedRowCount)} 行`]),
          ...(conservation.splitRowCount == null ? [] : [`拆分文件合计 ${formatCount(conservation.splitRowCount)} 行，未命中 ${formatCount(conservation.unmatchedRowCount)} 行`]),
          conservation.balanced ? '核对结果：一致' : '核对结果：不一致'
        ] : [];
        const unmatchedHtml = unmatched && unmatched.rowCount > 0 ? `
          <h4>未命中的行（${formatCount(unmatched.rowCount)} 行，${unmatched.untrackedRowCount > 0 ? `取值超过 ${formatCount(unmatched.comboCount)} 种，只统计了先出现的 ${formatCount(unmatched.comboCount)} 种，下表列出其中行数最多的 ${unmatched.combos.length} 种；另有 ${formatCount(unmatched.untrackedRowCount)} 行的取值没有纳入统计` : `共 ${formatCount(unmatched.comboCount)} 种取值${unmatched.comboCount > unmatched.combos.length ? `，列出行数最多的 ${unmatched.combos.length} 种` : ''}`}）</h4>
          <div class="table-wrapper table-file-table-wrap">
            <table class="data-table">
              <thead><tr>${unmatched.fields.map((field) => `<th>${escapeHtml(field)}</th>`).join('')}<th class="number">行数</th></tr></thead>
              <tbody>${unmatched.combos.map((combo) => `<tr>${combo.values.map((value) => `<td class="table-file-wrap">${escapeHtml(value === '' ? '（空白）' : value)}</td>`).join('')}<td class="number">${formatCount(combo.rowCount)}</td></tr>`).join('')}</tbody>
            </table>
          </div>` : '';
        const filesHtml = (title, files, withKind) => (files.length ? `
          <h4>${title}（${files.length} 个）</h4>
          <div class="table-wrapper table-file-table-wrap">
            <table class="data-table">
              <thead><tr><th class="number">顺序</th><th>文件名</th>${withKind ? '<th>类型</th>' : ''}<th class="number">大小</th><th class="number">sheet 数</th><th class="number">行数</th></tr></thead>
              <tbody>${files.map((file) => `<tr><td class="number">${file.seq}</td><td class="table-file-wrap">${escapeHtml(file.fileName)}</td>${withKind ? `<td>${escapeHtml(file.kindLabel)}</td>` : ''}<td class="number">${escapeHtml(file.byteSizeText)}</td><td class="number">${formatCount(file.sheetCount)}</td><td class="number">${formatCount(file.rowCount)}</td></tr>`).join('')}</tbody>
            </table>
          </div>` : '');
        body.innerHTML = `
          <dl class="table-file-facts">${facts.map(([label, value]) => `<div><dt>${label}</dt><dd>${escapeHtml(value)}</dd></div>`).join('')}</dl>
          <p class="table-file-message" data-tone="${run.status === 'success' ? 'info' : (run.status === 'error' ? 'error' : 'warning')}">${escapeHtml(run.message)}</p>
          ${detail.notes && detail.notes.length ? `<h4>提醒</h4>${listHtml(detail.notes)}` : ''}
          ${conservationLines.length ? `<h4>行数核对</h4>${listHtml(conservationLines)}` : ''}
          ${unmatchedHtml}
          ${filesHtml('输入文件', run.inputs, false)}
          ${filesHtml('输出文件', run.outputs, true)}
          <h4>当时的流程配置</h4>
          ${listHtml(describeConfig(run.config))}`;
      });
    }

    function openDataManager({ initialSection = 'runs' } = {}) {
      const manager = { section: Object.hasOwn(SECTIONS, initialSection) ? initialSection : 'runs', rows: [], busy: false, date: todayText(), search: '' };
      let renderVersion = 0;
      let searchTimer = null;
      const modal = mountDialog({
        title: '数据管理',
        parent: null,
        className: 'table-file-manager-card',
        initialFocusSelector: '[data-field="search"]',
        canClose: () => !manager.busy,
        onClose: () => { if (searchTimer !== null) view.clearTimeout(searchTimer); refreshPanelState(); },
        contentHtml: `
        <div class="table-file-manager-layout">
          <nav class="table-file-manager-nav" aria-label="数据分类">
            ${Object.entries(SECTIONS).map(([id, title]) => `<button class="table-file-nav-item" type="button" data-section="${id}">${title}</button>`).join('')}
          </nav>
          <section class="table-file-manager-pane">
            <div class="table-file-manager-toolbar">
              <h3 data-role="manager-title"></h3>
              <div class="table-file-manager-tools">
                <span class="table-file-count" data-role="count"></span>
                <div class="table-file-date-field">
                  <input class="table-file-date" type="date" data-field="date" min="1900-01-01" max="9999-12-31" aria-label="日期" />
                  <button class="secondary-btn small" type="button" data-action="clear-date">清空</button>
                </div>
                <input class="table-file-search" type="search" data-field="search" placeholder="查询" aria-label="查询" autocomplete="off" spellcheck="false" />
              </div>
            </div>
            <div class="table-file-manager-content" data-role="manager-content" aria-busy="true"></div>
          </section>
        </div>
        <div class="dialog-actions table-file-manager-footer">
          <div class="table-file-footer-spacer"></div>
          <button class="secondary-btn small" type="button" data-action="export">导出</button>
          <button class="secondary-btn small" type="button" data-action="return">返回</button>
        </div>
      `
      });
      if (!modal) return null;
      const content = modal.dialog.querySelector('[data-role="manager-content"]');
      const title = modal.dialog.querySelector('[data-role="manager-title"]');
      const count = modal.dialog.querySelector('[data-role="count"]');
      const dateInput = modal.dialog.querySelector('[data-field="date"]');
      const searchInput = modal.dialog.querySelector('[data-field="search"]');
      const clearDateButton = modal.dialog.querySelector('[data-action="clear-date"]');
      const exportButton = modal.dialog.querySelector('[data-action="export"]');
      const returnButton = modal.dialog.querySelector('[data-action="return"]');
      const query = () => ({ section: manager.section, date: manager.date, search: manager.search });
      // 日期框只删掉年、月、日中的一段时，值也是空串，但这不是【清空】：不能当成全部日期去列出、导出。
      const dateIncomplete = () => Boolean(dateInput.validity && dateInput.validity.badInput);

      function updateButtons() {
        exportButton.disabled = manager.busy || !manager.rows.length;
        returnButton.disabled = manager.busy;
        clearDateButton.disabled = manager.busy || (!manager.date && !dateIncomplete());
        dateInput.disabled = manager.busy;
        searchInput.disabled = manager.busy;
        content.querySelectorAll('button').forEach((control) => { control.disabled = manager.busy; });
      }

      function draw() {
        modal.dialog.querySelectorAll('[data-section]').forEach((button) => {
          const selected = button.dataset.section === manager.section;
          button.classList.toggle('active', selected);
          button.setAttribute('aria-current', selected ? 'page' : 'false');
        });
        title.textContent = SECTIONS[manager.section];
        dateInput.value = manager.date;
        count.textContent = `共 ${manager.rows.length} 条`;
        content.innerHTML = tableHtml(manager.section, manager.rows, Boolean(manager.date || manager.search));
        content.setAttribute('aria-busy', 'false');
        content.querySelectorAll('[data-run-action]').forEach((button) => {
          button.addEventListener('click', () => {
            const row = manager.rows.find((item) => String(item.id) === button.dataset.id);
            if (!row || manager.busy) return;
            if (button.dataset.runAction === 'view') openRunDetail(row.id);
            else deleteRun(row);
          });
        });
        updateButtons();
      }

      async function load() {
        const generation = renderGeneration;
        const version = ++renderVersion;
        content.setAttribute('aria-busy', 'true');
        let listed;
        try {
          listed = await api.listRecords(query());
        } catch (error) {
          listed = { status: 'error', message: error && error.message ? error.message : String(error) };
        }
        if (!live(generation) || !modal.handle.isOpen() || version !== renderVersion) return;
        if (!succeeded(listed)) {
          manager.rows = [];
          count.textContent = '';
          content.setAttribute('aria-busy', 'false');
          content.innerHTML = `<div class="table-file-empty table-file-load-error"><p>${escapeHtml(failureText(listed, '读取失败'))}</p>
            <button class="secondary-btn small" type="button" data-action="retry">重试</button></div>`;
          content.querySelector('[data-action="retry"]').addEventListener('click', load);
          updateButtons();
          return;
        }
        manager.rows = Array.isArray(listed.rows) ? listed.rows : [];
        draw();
      }

      // 数据管理里的一次删除 / 导出：期间不可关闭、不可切换栏目。
      async function runManagerAction(task) {
        if (manager.busy || !modal.isCurrent()) return null;
        manager.busy = true;
        updateButtons();
        try {
          return await task();
        } finally {
          manager.busy = false;
          if (modal.isCurrent()) updateButtons();
        }
      }

      function deleteRun(row) {
        return runManagerAction(async () => {
          const agreed = await confirmDialog({
            title: '删除执行记录',
            message: `确认删除 ${row.startedAtText}「${row.flowName}」的执行记录？`,
            detailLines: ['只删除记录（连同它的输入、输出文件记录），不会动输出目录里的文件。'],
            warning: '删除后不可恢复。',
            confirmText: '删除',
            danger: true,
            focusCancel: true
          });
          if (!agreed || !modal.isCurrent()) return;
          await runTask('delete', async () => {
            const result = await track(api.deleteRuns({ ids: [row.id] }));
            if (succeeded(result)) state.notice = { message: result.message, tone: 'success' };
            else await reportOutcome('删除失败', result, '删除未完成');
          });
          if (modal.isCurrent()) await load();
        });
      }

      function exportRows() {
        if (dateIncomplete()) return showMessage('日期未填完整', '请把日期填完整；要查看、导出全部日期的记录，请点【清空】', { tone: 'error' });
        return runManagerAction(() => runTask('export', async () => {
          const result = await track(api.exportRecords(query()));
          if (!result || result.status === 'dismissed') return;
          if (succeeded(result)) {
            state.notice = { message: result.message, tone: 'success' };
            await showMessage('已导出', result.message, { tone: 'success' });
          } else await reportOutcome('导出失败', result, '导出未完成');
        }));
      }

      modal.dialog.querySelectorAll('[data-section]').forEach((button) => {
        button.addEventListener('click', () => {
          if (manager.busy || manager.section === button.dataset.section) return;
          manager.section = button.dataset.section;
          manager.rows = [];
          draw();
          load();
        });
      });
      // 填了一半的日期不生效（列表仍是上一个日期），等填完整或点【清空】。
      dateInput.addEventListener('change', () => {
        if (dateIncomplete()) return;
        manager.date = dateInput.value;
        load();
      });
      // 填了一半时值不变、可能不触发 change：键盘编辑与离开时也刷新【清空】是否可用。
      ['input', 'keyup', 'blur'].forEach((type) => dateInput.addEventListener(type, updateButtons));
      clearDateButton.addEventListener('click', () => { manager.date = ''; dateInput.value = ''; load(); });
      searchInput.addEventListener('input', () => {
        manager.search = searchInput.value;
        if (searchTimer !== null) view.clearTimeout(searchTimer);
        searchTimer = view.setTimeout(() => { searchTimer = null; if (modal.isCurrent()) load(); }, SEARCH_DELAY_MS);
      });
      exportButton.addEventListener('click', exportRows);
      returnButton.addEventListener('click', () => modal.close());
      draw();
      load();
      return modal;
    }

    // —— 生命周期 ——

    async function enter() {
      if (disposed) return { status: 'stale' };
      active = true;
      const generation = ++renderGeneration;
      applyButtons();
      try {
        const result = await refreshPanelState();
        if (!live(generation)) return { status: 'stale' };
        if (!succeeded(result)) throw new Error(failureText(result, '状态读取失败'));
        return { status: 'ready' };
      } catch (error) {
        if (!live(generation)) return { status: 'stale' };
        setStatus(`状态读取失败：${error && error.message ? error.message : String(error)}`, 'error');
        return { status: 'error' };
      }
    }

    function leave() {
      if (pendingCalls > 0) return { status: 'blocked' };
      const closed = modalHost.closeOwner(OWNER, 'navigation');
      if (closed.status === 'blocked') return { status: 'blocked' };
      active = false;
      ++renderGeneration;
      stopPolling();
      return { status: 'left' };
    }

    function invalidate() {
      return live() ? refreshPanelState() : Promise.resolve(null);
    }

    function dispose() {
      if (disposed) return;
      active = false;
      disposed = true;
      ++renderGeneration;
      stopPolling();
      for (const handle of handles) if (handle.isOpen()) handle.dispose();
      handles.clear();
      for (const remove of listeners.splice(0)) remove();
    }

    bind(elements.importBtn, 'click', handleImport);
    bind(elements.runBtn, 'click', handleRun);
    bind(elements.flowSettingsBtn, 'click', () => openFlowSettings());
    bind(elements.dataManagerBtn, 'click', () => openDataManager());
    bind(elements.flowSelect, 'change', () => {
      const value = Number(elements.flowSelect.value);
      state.flowId = Number.isSafeInteger(value) && value > 0 ? value : null;
      state.notice = null;
      return refreshPanelState();
    });

    return Object.freeze({
      enter,
      leave,
      invalidate,
      dispose,
      commands: Object.freeze({ import: handleImport, run: handleRun, openFlowSettings, openDataManager })
    });
  }

  const exports = Object.freeze({ createTableFileProcessingController, describeConfig, describePerformance, describeRunProgress, draftFromFlow, payloadFromDraft });
  global.__tableFileProcessingController = exports;
  if (typeof module !== 'undefined' && module.exports) module.exports = exports;
})(typeof window !== 'undefined' ? window : globalThis);
