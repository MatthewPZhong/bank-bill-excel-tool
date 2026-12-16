'use strict';

// 业务OP校验：主面板（导入文件 / 开始运行 / 导出结果 / 数据管理）与各弹窗。
//   口径见 changes/v3.2.30/feat/biz-op-check/spec.md；校验、计算、读写都在主进程的后台线程，这里只做交互。
(function installBizOpCheckController(global) {
  const OWNER = 'biz-op-check';
  const SECTIONS = Object.freeze({ op: 'OP', flow: '流水', results: '结果' });
  const MODE_LABELS = Object.freeze({ diff: '差异结果', full: '完整结果' });
  const BUSY_LABELS = Object.freeze({ import: '导入', compute: '运行', export: '导出', delete: '删除' });

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  const pad = (value) => String(value).padStart(2, '0');
  // 导入、运行时间存的是 ISO 时刻，显示为本机时间。
  function localTime(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return String(iso || '');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  const rangeText = (result) => `${result.startDate} ~ ${result.endDate}`;
  const versionText = (result) => `${rangeText(result)} v${result.version}`;
  const reasonsText = (result) => (result.reasons || []).map((item) => `${item.label} ${item.count} 行`).join('，');

  function createBizOpCheckController({ api, panel, modalHost }) {
    if (!api || !panel || !modalHost) throw new TypeError('业务OP校验控制器缺少领域依赖');
    const document = panel.ownerDocument;
    let active = false;
    let entered = false;
    let disposed = false;
    let renderGeneration = 0;
    // 进行中的写入 / 导出调用数：大于 0 时不允许离开本模块。
    let pendingCalls = 0;
    const live = (generation = renderGeneration) => active && !disposed && generation === renderGeneration;
    const handles = new Set();
    const listeners = [];

    const elements = {
      importBtn: panel.querySelector('#bizOpCheckImportBtn'),
      runBtn: panel.querySelector('#bizOpCheckRunBtn'),
      exportBtn: panel.querySelector('#bizOpCheckExportBtn'),
      dataManagerBtn: panel.querySelector('#bizOpCheckDataManagerBtn'),
      statusBox: panel.querySelector('#bizOpCheckStatusBox')
    };
    if (!elements.importBtn || !elements.runBtn || !elements.exportBtn || !elements.dataManagerBtn) {
      throw new TypeError('业务OP校验面板缺少入口');
    }
    // busy：本窗口发起、尚未返回的任务（import / compute / export / delete）；lastResultId：本次会话最近一次运行的结果。
    const state = { busy: null, cancelling: false, opDates: [], results: [], lastResultId: null };

    function bind(element, listener) {
      const guarded = (...args) => { if (live()) return listener(...args); };
      element.addEventListener('click', guarded);
      listeners.push(() => element.removeEventListener('click', guarded));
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

    // 导入进行中时【导入文件】变为【取消导入】，其余入口不可用。
    function applyButtons() {
      const importing = state.busy === 'import';
      elements.importBtn.textContent = importing ? '取消导入' : '导入文件';
      elements.importBtn.disabled = importing ? state.cancelling : Boolean(state.busy);
      elements.runBtn.disabled = Boolean(state.busy);
      elements.dataManagerBtn.disabled = Boolean(state.busy);
      elements.exportBtn.disabled = Boolean(state.busy) || !state.results.length;
    }

    function applyState(next) {
      if (!next || next.status !== 'success') return;
      state.opDates = Array.isArray(next.opDates) ? next.opDates : [];
      state.results = Array.isArray(next.results) ? next.results : [];
      if (!state.results.some((result) => result.id === state.lastResultId)) state.lastResultId = null;
      if (live()) applyButtons();
    }

    async function refreshPanelState() {
      const generation = renderGeneration;
      if (!live(generation)) return null;
      try {
        const result = await api.getState();
        if (live(generation)) applyState(result);
        return result;
      } catch (_error) {
        return null;
      }
    }

    const succeeded = (result) => Boolean(result && result.status === 'success');
    const failureText = (result, fallback) => (result && result.message ? String(result.message) : fallback);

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
        dialog.className = `modal-card biz-op-check-card ${className}`.trim();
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

    const listHtml = (lines) => (lines.length ? `<ul class="biz-op-check-detail-list">${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>` : '');

    function showMessage(title, message, { tone = 'info', detailLines = [], note = '' } = {}) {
      return openValueDialog({
        title,
        contentHtml: `
        <div class="biz-op-check-dialog-body">
          <p class="biz-op-check-message" data-tone="${escapeHtml(tone)}">${escapeHtml(message)}</p>
          ${listHtml(detailLines)}
          ${note ? `<p class="biz-op-check-note">${escapeHtml(note)}</p>` : ''}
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
        <div class="biz-op-check-dialog-body">
          <p class="biz-op-check-message">${escapeHtml(message)}</p>
          ${listHtml(detailLines)}
          ${warning ? `<p class="biz-op-check-warning">${escapeHtml(warning)}</p>` : ''}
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

    // 一次后台任务：期间入口不可用；结束后刷新状态。异常在状态框与弹窗里说明。
    async function runTask(kind, task) {
      if (state.busy || !live()) return null;
      const generation = renderGeneration;
      state.busy = kind;
      state.cancelling = false;
      applyButtons();
      try {
        return await task(generation);
      } catch (error) {
        if (live(generation)) {
          const message = error && error.message ? error.message : String(error);
          setStatus(`${BUSY_LABELS[kind]}失败：${message}`, 'error');
          showMessage(`${BUSY_LABELS[kind]}失败`, message, { tone: 'error' });
        }
        return null;
      } finally {
        state.busy = null;
        state.cancelling = false;
        if (live()) applyButtons();
        await refreshPanelState();
      }
    }

    // 主进程正在做别的事（另一个窗口或上一步尚未结束）时返回 busy。
    function reportOutcome(title, result, fallback) {
      const tone = result && result.status === 'busy' ? 'warning' : 'error';
      const text = failureText(result, fallback);
      setStatus(`${title}：${text}`, tone);
      showMessage(title, text, { tone });
    }

    // —— 导入文件 ——

    function showRejected(result) {
      const errors = Array.isArray(result.errors) ? result.errors : [];
      const lines = errors.map((item) => [item.file, item.row ? `第 ${item.row} 行` : '', item.message].filter(Boolean).join('，'));
      const more = result.errorCount > errors.length ? `这里列出前 ${errors.length} 处。` : '';
      return showMessage('导入未通过校验', `有 ${result.errorCount} 处不合格，整批未导入。${more}`, {
        tone: 'error',
        detailLines: lines,
        note: result.reportPath ? `完整明细见失败报告：${result.reportPath}` : ''
      });
    }

    function handleImport() {
      if (state.busy === 'import') return cancelImport();
      return runTask('import', async (generation) => {
        setStatus('正在导入所选文件，请稍候…', 'info');
        const result = await track(api.importFiles());
        if (!live(generation)) return result;
        if (result && result.status === 'cancelled') {
          setStatus('已取消导入，本次未导入任何数据', 'info');
        } else if (result && result.status === 'unchanged') {
          setStatus(`所选 ${result.files} 个文件与已有数据相同，未重新导入`, 'info');
        } else if (result && result.status === 'rejected') {
          setStatus(`导入未通过校验：${result.errorCount} 处不合格，整批未导入。失败报告：${result.reportPath}`, 'error');
          showRejected(result);
        } else if (succeeded(result)) {
          setStatus(result.message, 'success');
        } else {
          reportOutcome('导入失败', result, '导入未完成');
        }
        return result;
      });
    }

    async function cancelImport() {
      if (state.cancelling) return;
      state.cancelling = true;
      applyButtons();
      setStatus('正在取消导入…', 'warning');
      try {
        const outcome = await api.cancel();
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

    // —— 开始运行 ——

    function preflightHtml(check) {
      const opLines = (label, items) => items.map((item) => `${label} ${item.date}：${item.buDisplay}，${item.rows} 行（${item.files.join('、')}）`);
      const flowLines = (check.flows || []).map((day) => `流水 ${day.date}：${day.bus.length ? day.bus.join('、') : '没有数据'}`);
      const warnings = check.warningCount > check.warnings.length
        ? [...check.warnings, `另有 ${check.warningCount - check.warnings.length} 项未列出`]
        : check.warnings;
      const head = check.status === 'missing'
        ? `<p class="biz-op-check-message" data-tone="error">缺少以下数据，不能运行：</p>${listHtml(check.missing)}`
        : `<p class="biz-op-check-message">所需数据齐全，共 ${check.buCount} 个 BU。</p>`;
      return `${head}
        ${listHtml([...opLines('起始 OP', check.startOp), ...opLines('终止 OP', check.endOp), ...flowLines])}
        ${warnings.length ? `<p class="biz-op-check-warning">以下 BU 数据不全，相关账户会标为缺 OP 或没有流水：</p>${listHtml(warnings)}` : ''}
        ${check.existingVersion ? `<p class="biz-op-check-note">所用数据与 v${check.existingVersion} 完全相同，运行时直接沿用该结果。</p>` : ''}`;
    }

    // 选区间并检查所需数据；得到 { startDate, endDate }，取消为 null。
    function chooseRunRange() {
      const dates = state.opDates;
      const options = (selected) => dates.map((date) => `<option value="${escapeHtml(date)}"${date === selected ? ' selected' : ''}>${escapeHtml(date)}</option>`).join('');
      return openValueDialog({
        title: '开始运行',
        className: 'biz-op-check-run-card',
        contentHtml: `
        <div class="biz-op-check-dialog-body">
          <div class="biz-op-check-range-fields">
            <label><span>起始日期</span><select class="biz-op-check-input" data-field="start">${options(dates[1])}</select></label>
            <label><span>终止日期</span><select class="biz-op-check-input" data-field="end">${options(dates[0])}</select></label>
          </div>
          <div class="biz-op-check-preflight" data-role="preflight" aria-live="polite"></div>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="check">检查所需数据</button>
          <button class="primary-btn small" type="button" data-action="confirm" disabled>运行</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>
      `
      }, (modal) => {
        const start = modal.dialog.querySelector('[data-field="start"]');
        const end = modal.dialog.querySelector('[data-field="end"]');
        const preflight = modal.dialog.querySelector('[data-role="preflight"]');
        const checkButton = modal.dialog.querySelector('[data-action="check"]');
        const confirmButton = modal.dialog.querySelector('[data-action="confirm"]');
        let checkVersion = 0;
        let ready = null;
        const reset = () => {
          checkVersion += 1;
          ready = null;
          confirmButton.disabled = true;
          checkButton.disabled = false;
          preflight.innerHTML = '';
        };
        [start, end].forEach((select) => select.addEventListener('change', reset));
        checkButton.addEventListener('click', async () => {
          const range = { startDate: start.value, endDate: end.value };
          if (!(range.startDate < range.endDate)) {
            preflight.innerHTML = '<p class="biz-op-check-message" data-tone="error">起始日期须早于终止日期</p>';
            return;
          }
          const version = ++checkVersion;
          // 重新检查时先作废上一次的结论，只有这一次成功才能运行。
          ready = null;
          confirmButton.disabled = true;
          checkButton.disabled = true;
          preflight.innerHTML = '<p class="biz-op-check-note">正在检查…</p>';
          let check;
          try {
            check = await api.preflightRun(range);
          } catch (error) {
            check = { status: 'error', message: error && error.message ? error.message : String(error) };
          }
          if (!modal.isCurrent() || version !== checkVersion) return;
          checkButton.disabled = false;
          if (!check || (check.status !== 'ready' && check.status !== 'missing')) {
            preflight.innerHTML = `<p class="biz-op-check-message" data-tone="error">${escapeHtml(failureText(check, '检查失败'))}</p>`;
            return;
          }
          preflight.innerHTML = preflightHtml(check);
          ready = check.status === 'ready' ? range : null;
          confirmButton.disabled = !ready;
          if (ready) confirmButton.focus();
        });
        confirmButton.addEventListener('click', () => { if (ready) modal.submit(ready); });
        modal.dialog.querySelector('[data-action="cancel"]').addEventListener('click', () => modal.close());
      });
    }

    async function handleRun() {
      if (state.busy) return null;
      await refreshPanelState();
      if (!live()) return null;
      if (state.opDates.length < 2) {
        showMessage('无法运行', '至少需要两个日期的 OP 数据才能运行，请先导入。', { tone: 'warning' });
        return null;
      }
      const range = await chooseRunRange();
      if (!range || !live()) return null;
      return runTask('compute', async (generation) => {
        setStatus(`正在运行 ${range.startDate} ~ ${range.endDate}，请稍候…`, 'info');
        const result = await track(api.run(range));
        if (!live(generation)) return result;
        if (result && (result.status === 'success' || result.status === 'reused')) {
          state.lastResultId = result.result.id;
          const reasons = reasonsText(result.result);
          const summary = `全部 ${result.result.fullRows} 行，差异 ${result.result.diffRows} 行${reasons ? `（${reasons}）` : ''}`;
          setStatus(result.status === 'reused'
            ? `${result.message}：${summary}`
            : `运行完成 ${versionText(result.result)}：${summary}`, 'success');
        } else {
          reportOutcome('运行失败', result, '运行未完成');
        }
        return result;
      });
    }

    // —— 导出结果 ——

    // 导出一个结果版本；所用数据之后变过时先二次确认（默认按钮为取消）。
    function exportResult(resultId, mode) {
      return runTask('export', async (generation) => {
        let outcome = await track(api.exportResult({ resultId, mode }));
        if (!live(generation)) return outcome;
        if (outcome && outcome.status === 'confirm-stale') {
          const agreed = await confirmDialog({
            title: '输入已变更',
            message: `v${outcome.version} 所用的数据之后被重新导入或删除，结果可能与现有数据不一致。仍要导出吗？`,
            warning: '如需与现有数据一致的结果，请取消后重新运行。',
            confirmText: '仍然导出',
            focusCancel: true
          });
          if (!agreed || !live(generation)) return null;
          outcome = await track(api.exportResult({ resultId, mode, confirmStale: true }));
          if (!live(generation)) return outcome;
        }
        if (outcome && outcome.status === 'cancelled') return outcome;
        if (succeeded(outcome)) setStatus(outcome.message, 'success');
        else reportOutcome('导出失败', outcome, '导出未完成');
        return outcome;
      });
    }

    function chooseExport() {
      const results = state.results;
      const selectedId = state.lastResultId || results[0].id;
      return openValueDialog({
        title: '导出结果',
        contentHtml: `
        <div class="biz-op-check-dialog-body">
          <label class="biz-op-check-field"><span>结果版本</span>
            <select class="biz-op-check-input" data-field="result">${results.map((result) => `<option value="${escapeHtml(result.id)}"${result.id === selectedId ? ' selected' : ''}>${escapeHtml(`${versionText(result)}，差异 ${result.diffRows} 行${result.stale ? '（输入已变更）' : ''}`)}</option>`).join('')}</select>
          </label>
          <div class="biz-op-check-mode" role="radiogroup" aria-label="导出内容">
            <label><input type="radio" name="biz-op-check-mode" value="diff" checked /><span>${MODE_LABELS.diff}</span></label>
            <label><input type="radio" name="biz-op-check-mode" value="full" /><span>${MODE_LABELS.full}</span></label>
          </div>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="confirm">导出</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>
      `
      }, (modal) => {
        modal.dialog.querySelector('[data-action="cancel"]').addEventListener('click', () => modal.close());
        modal.dialog.querySelector('[data-action="confirm"]').addEventListener('click', () => modal.submit({
          resultId: Number(modal.dialog.querySelector('[data-field="result"]').value),
          mode: modal.dialog.querySelector('input[name="biz-op-check-mode"]:checked').value
        }));
      });
    }

    async function handleExport() {
      if (state.busy || !state.results.length) return null;
      const choice = await chooseExport();
      if (!choice || !live()) return null;
      return exportResult(choice.resultId, choice.mode);
    }

    // —— 数据管理 ——

    function datasetTableHtml(rows, emptyText) {
      if (!rows.length) return `<div class="biz-op-check-empty">${escapeHtml(emptyText)}</div>`;
      return `
      <div class="table-wrapper biz-op-check-table-wrap">
        <table class="data-table biz-op-check-dataset-table">
          <thead><tr>
            <th class="biz-op-check-select"><input type="checkbox" data-role="select-all" aria-label="全选" /></th>
            <th>日期</th><th>BU</th><th class="number">行数</th><th>来源文件</th><th>导入时间</th>
          </tr></thead>
          <tbody>${rows.map((row) => `
            <tr>
              <td class="biz-op-check-select"><input type="checkbox" data-id="${escapeHtml(row.id)}" aria-label="选择 ${escapeHtml(row.dataDate)} ${escapeHtml(row.buDisplay)}" /></td>
              <td>${escapeHtml(row.dataDate)}</td>
              <td class="biz-op-check-wrap">${escapeHtml(row.buDisplay)}</td>
              <td class="number">${escapeHtml(row.rowCount)}</td>
              <td class="biz-op-check-wrap">${row.files.map((name) => `<div>${escapeHtml(name)}</div>`).join('')}</td>
              <td>${escapeHtml(localTime(row.importedAt))}</td>
            </tr>`).join('')}</tbody>
        </table>
      </div>`;
    }

    function resultTableHtml(rows) {
      if (!rows.length) return '<div class="biz-op-check-empty">还没有运行结果</div>';
      return `
      <div class="table-wrapper biz-op-check-table-wrap">
        <table class="data-table biz-op-check-result-table">
          <thead><tr>
            <th>区间</th><th>版本</th><th class="number">BU 数</th><th class="number">全部行数</th><th class="number">差异行数</th>
            <th class="biz-op-check-center">输入状态</th><th>运行时间</th><th>操作</th>
          </tr></thead>
          <tbody>${rows.map((row) => `
            <tr>
              <td>${escapeHtml(rangeText(row))}</td>
              <td>v${escapeHtml(row.version)}</td>
              <td class="number">${escapeHtml(row.buCount)}</td>
              <td class="number">${escapeHtml(row.fullRows)}</td>
              <td class="number">${escapeHtml(row.diffRows)}</td>
              <td class="biz-op-check-center"><span class="biz-op-check-state" data-state="${row.stale ? 'stale' : 'current'}">${row.stale ? '输入已变更' : '当前'}</span></td>
              <td>${escapeHtml(localTime(row.createdAt))}</td>
              <td class="biz-op-check-row-actions">
                <button class="text-action" type="button" data-result-action="diff" data-id="${escapeHtml(row.id)}">导出差异</button>
                <button class="text-action" type="button" data-result-action="full" data-id="${escapeHtml(row.id)}">导出完整</button>
                <button class="text-action danger" type="button" data-result-action="delete" data-id="${escapeHtml(row.id)}">删除</button>
              </td>
            </tr>`).join('')}</tbody>
        </table>
      </div>`;
    }

    function openDataManager({ initialSection = 'op' } = {}) {
      const manager = { section: Object.hasOwn(SECTIONS, initialSection) ? initialSection : 'op', data: null, busy: false };
      let renderVersion = 0;
      const modal = mountDialog({
        title: '数据管理',
        parent: null,
        className: 'biz-op-check-manager-card',
        canClose: () => !manager.busy,
        onClose: () => refreshPanelState(),
        contentHtml: `
        <div class="biz-op-check-manager-layout">
          <nav class="biz-op-check-manager-nav" aria-label="数据分类">
            ${Object.entries(SECTIONS).map(([id, title]) => `<button class="biz-op-check-nav-item" type="button" data-section="${id}">${title}</button>`).join('')}
          </nav>
          <section class="biz-op-check-manager-pane">
            <div class="biz-op-check-manager-toolbar">
              <h3 data-role="manager-title"></h3>
              <span class="biz-op-check-count" data-role="count"></span>
            </div>
            <div class="biz-op-check-manager-content" data-role="manager-content" aria-busy="true"></div>
          </section>
        </div>
        <div class="dialog-actions biz-op-check-manager-footer">
          <div class="biz-op-check-footer-spacer"></div>
          <button class="danger-btn small" type="button" data-action="delete-selected" disabled>删除所选</button>
          <button class="secondary-btn small" type="button" data-action="return">返回</button>
        </div>
      `
      });
      if (!modal) return null;
      const content = modal.dialog.querySelector('[data-role="manager-content"]');
      const title = modal.dialog.querySelector('[data-role="manager-title"]');
      const count = modal.dialog.querySelector('[data-role="count"]');
      const deleteButton = modal.dialog.querySelector('[data-action="delete-selected"]');
      const returnButton = modal.dialog.querySelector('[data-action="return"]');
      const selectedIds = () => [...content.querySelectorAll('tbody input[type="checkbox"]:checked')].map((input) => Number(input.dataset.id));

      function updateButtons() {
        const datasetSection = manager.section !== 'results';
        deleteButton.hidden = !datasetSection;
        deleteButton.disabled = manager.busy || !datasetSection || !selectedIds().length;
        returnButton.disabled = manager.busy;
        content.querySelectorAll('button, input').forEach((control) => { control.disabled = manager.busy; });
      }

      function bindSelection() {
        const all = content.querySelector('[data-role="select-all"]');
        const boxes = [...content.querySelectorAll('tbody input[type="checkbox"]')];
        if (all) {
          all.addEventListener('change', () => { boxes.forEach((box) => { box.checked = all.checked; }); updateButtons(); });
        }
        boxes.forEach((box) => box.addEventListener('change', () => {
          if (all) all.checked = boxes.every((item) => item.checked);
          updateButtons();
        }));
      }

      function bindResultActions() {
        content.querySelectorAll('[data-result-action]').forEach((button) => {
          button.addEventListener('click', () => {
            const result = manager.data.results.find((item) => String(item.id) === button.dataset.id);
            if (!result) return;
            if (button.dataset.resultAction === 'delete') deleteResult(result);
            else runManagerAction(() => exportResult(result.id, button.dataset.resultAction));
          });
        });
      }

      function draw() {
        const section = manager.section;
        modal.dialog.querySelectorAll('[data-section]').forEach((button) => {
          const selected = button.dataset.section === section;
          button.classList.toggle('active', selected);
          button.setAttribute('aria-current', selected ? 'page' : 'false');
        });
        title.textContent = SECTIONS[section];
        if (!manager.data) return;
        const rows = manager.data[section] || [];
        count.textContent = `共 ${rows.length} ${section === 'results' ? '个结果' : '份数据'}`;
        content.innerHTML = section === 'results'
          ? resultTableHtml(rows)
          : datasetTableHtml(rows, `还没有导入${SECTIONS[section]}数据`);
        content.setAttribute('aria-busy', 'false');
        if (section === 'results') bindResultActions();
        else bindSelection();
        updateButtons();
      }

      async function load() {
        const generation = renderGeneration;
        const version = ++renderVersion;
        content.setAttribute('aria-busy', 'true');
        content.innerHTML = '<div class="biz-op-check-empty">正在读取…</div>';
        count.textContent = '';
        updateButtons();
        let listed;
        try {
          listed = await api.listData();
        } catch (error) {
          listed = { status: 'error', message: error && error.message ? error.message : String(error) };
        }
        if (!live(generation) || !modal.handle.isOpen() || version !== renderVersion) return;
        if (!succeeded(listed)) {
          content.setAttribute('aria-busy', 'false');
          content.innerHTML = `<div class="biz-op-check-empty biz-op-check-load-error"><p>${escapeHtml(failureText(listed, '读取失败'))}</p>
            <button class="secondary-btn small" type="button" data-action="retry">重试</button></div>`;
          content.querySelector('[data-action="retry"]').addEventListener('click', load);
          return;
        }
        manager.data = listed;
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

      function deleteDatasets() {
        const ids = selectedIds();
        if (!ids.length) return null;
        const label = SECTIONS[manager.section];
        return runManagerAction(async () => {
          const agreed = await confirmDialog({
            title: `删除${label}数据`,
            message: `确认删除所选 ${ids.length} 份${label}数据？`,
            detailLines: ['已有的运行结果不受影响，用到这些数据的结果会标为「输入已变更」。'],
            warning: '删除后不可恢复，需要时请重新导入。',
            confirmText: '删除',
            danger: true
          });
          if (!agreed || !modal.isCurrent()) return;
          await runTask('delete', async () => {
            const result = await track(api.deleteData({ datasetIds: ids }));
            if (succeeded(result)) setStatus(`已删除 ${result.datasets} 份${label}数据`, 'success');
            else reportOutcome('删除失败', result, '删除未完成');
          });
          if (modal.isCurrent()) await load();
        });
      }

      function deleteResult(result) {
        return runManagerAction(async () => {
          const agreed = await confirmDialog({
            title: '删除结果',
            message: `确认删除结果 ${versionText(result)}？`,
            warning: '删除后不可恢复，需要时请重新运行。',
            confirmText: '删除',
            danger: true
          });
          if (!agreed || !modal.isCurrent()) return;
          await runTask('delete', async () => {
            const outcome = await track(api.deleteData({ resultIds: [result.id] }));
            if (succeeded(outcome)) setStatus(`已删除结果 ${versionText(result)}`, 'success');
            else reportOutcome('删除失败', outcome, '删除未完成');
          });
          if (modal.isCurrent()) await load();
        });
      }

      modal.dialog.querySelectorAll('[data-section]').forEach((button) => {
        button.addEventListener('click', () => {
          if (manager.busy || manager.section === button.dataset.section) return;
          manager.section = button.dataset.section;
          draw();
        });
      });
      deleteButton.addEventListener('click', deleteDatasets);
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
        const result = await api.getState();
        if (!live(generation)) return { status: 'stale' };
        if (!succeeded(result)) throw new Error(failureText(result, '状态读取失败'));
        applyState(result);
        if (!entered) setStatus('欢迎使用小助手', 'info');
        entered = true;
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
      for (const handle of handles) if (handle.isOpen()) handle.dispose();
      handles.clear();
      for (const remove of listeners.splice(0)) remove();
    }

    bind(elements.importBtn, handleImport);
    bind(elements.runBtn, handleRun);
    bind(elements.exportBtn, handleExport);
    bind(elements.dataManagerBtn, () => openDataManager());

    return Object.freeze({
      enter,
      leave,
      invalidate,
      dispose,
      commands: Object.freeze({ import: handleImport, run: handleRun, export: handleExport, openDataManager })
    });
  }

  const exports = Object.freeze({ createBizOpCheckController });
  global.__bizOpCheckController = exports;
  if (typeof module !== 'undefined' && module.exports) module.exports = exports;
})(typeof window !== 'undefined' ? window : globalThis);
