'use strict';

// Amazon Inbounds单管理：主面板（导入文件 / 开始运行 / 导出文件 / 数据管理）与各弹窗。
//   口径见 changes/v3.2.26/feat/amazon-inbounds-management/spec.md 与 changes/v3.2.32/feat/amazon-inbounds-daily-batch/spec.md；
//   换算、比对与落库都在主进程，这里只做交互。
(function installAmazonInboundsController(global) {
  const OWNER = 'amazon-inbounds';
  const PAGE_SIZE = 500;
  const SEARCH_DELAY_MS = 250;
  const RAW_VIEW_ROW_LIMIT = 2000;
  const SECTION_TITLES = Object.freeze({ results: '结果表', raw: '原始表', links: '关联表' });
  // 右对齐的金额列（按表头名）。
  const NUMBER_HEADERS = Object.freeze(['amount', '[PayableToMerchant (INR)]', 'FX Rate', 'USD']);
  const pad2 = (value) => String(value).padStart(2, '0');

  // 本机当天的日期（YYYY-MM-DD），数据管理三栏日期框的默认值。
  function localDateText(date = new Date()) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }

  // 运行记录的起止就是 payment_id。「Batch #」列是文件后 6 位、同一个文件的行都相同，说不清制了哪些行，这里不用它。
  function runRangeText(run) {
    return `payment_id ${run.batchFrom} - ${run.batchTo}`;
  }

  // 预检给的是制单日期与当天序号的起止，拼成 payment_id。
  function preflightRangeText(preflight) {
    return `payment_id ${preflight.batchDate}-${preflight.batchFrom} - ${preflight.batchDate}-${preflight.batchTo}`;
  }

  function createAmazonInboundsController({ api, panel, modalHost }) {
    if (!api || !panel || !modalHost) throw new TypeError('Amazon Inbounds单管理控制器缺少领域依赖');
    const document = panel.ownerDocument;
    let active = false;
    let entered = false;
    let disposed = false;
    let renderGeneration = 0;
    // 进行中的写入 / 导出调用数：大于 0 时不允许离开本模块，避免结果回来时页面已经换了。
    let pendingCalls = 0;
    const live = (generation = renderGeneration) => active && !disposed && generation === renderGeneration;
    const handles = new Set();
    const listeners = [];

    const elements = {
      importBtn: panel.querySelector('#amazonInboundsImportBtn'),
      runBtn: panel.querySelector('#amazonInboundsRunBtn'),
      exportBtn: panel.querySelector('#amazonInboundsExportBtn'),
      dataManagerBtn: panel.querySelector('#amazonInboundsDataManagerBtn'),
      statusBox: panel.querySelector('#amazonInboundsStatusBox')
    };
    if (!elements.importBtn || !elements.runBtn || !elements.exportBtn || !elements.dataManagerBtn) {
      throw new TypeError('Amazon Inbounds单管理面板缺少入口');
    }
    const state = { busy: false, canExport: false, pendingFileCount: 0, pendingRowCount: 0 };

    function bind(element, listener) {
      const guarded = (...args) => { if (live()) return listener(...args); };
      element.addEventListener('click', guarded);
      listeners.push(() => element.removeEventListener('click', guarded));
    }

    function track(promise) {
      pendingCalls += 1;
      return Promise.resolve(promise).finally(() => { pendingCalls -= 1; });
    }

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

    function setStatus(message, tone = 'info') {
      if (!live()) return;
      const text = elements.statusBox && elements.statusBox.querySelector('.status-box-text');
      if (text) text.textContent = String(message || '');
      if (elements.statusBox) elements.statusBox.dataset.tone = tone;
    }

    function applyButtons() {
      elements.importBtn.disabled = state.busy;
      elements.runBtn.disabled = state.busy;
      elements.dataManagerBtn.disabled = state.busy;
      elements.exportBtn.disabled = state.busy || !state.canExport;
    }

    function applyState(next) {
      if (!next) return;
      state.canExport = next.canExport === true;
      state.pendingFileCount = Number(next.pendingFileCount) || 0;
      state.pendingRowCount = Number(next.pendingRowCount) || 0;
      if (live()) applyButtons();
    }

    const succeeded = (result) => Boolean(result && result.status === 'success');
    const cancelled = (result) => Boolean(result && result.status === 'cancelled');
    function failureText(result, fallback) {
      const message = result && result.message ? String(result.message) : fallback;
      const lines = result && Array.isArray(result.detailLines) ? result.detailLines.filter((line) => String(line || '').trim()) : [];
      return [message, ...lines].join('\n');
    }

    // 弹窗骨架与资金对账数据处理的「链接表管理」一致：通用弹窗卡片，标题栏之后依次是正文（.amazon-inbounds-dialog-body）与通栏底栏。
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
        dialog.className = `modal-card amazon-inbounds-card ${className}`.trim();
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
          setTitle(text) {
            dialog.setAttribute('aria-label', text);
            dialog.querySelector('.dialog-title').textContent = text;
          },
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

    // 打开一个有结果的弹窗：提交时得到提交的值，取消 / 被关闭时得到 null。
    function openValueDialog(options, setup) {
      return new Promise((resolve) => {
        const modal = mountDialog({
          ...options,
          onClose: (outcome) => resolve(outcome && outcome.status === 'submitted' ? outcome.value : null)
        });
        if (modal) setup(modal);
      });
    }

    const listHtml = (lines) => `<ul class="amazon-inbounds-detail-list">
${lines.map((line) => `          <li>${escapeHtml(line)}</li>`).join('\n')}
        </ul>`;

    // 第一行是结论，其余各行（文件、行号等明细）收进可滚动的列表。
    function messageHtml(text, tone = '') {
      const [first, ...rest] = String(text == null ? '' : text).split('\n');
      const lines = rest.filter((line) => line.trim());
      return `
          <p class="amazon-inbounds-message"${tone ? ` data-tone="${escapeHtml(tone)}"` : ''}>${escapeHtml(first)}</p>
          ${lines.length ? listHtml(lines) : ''}`;
    }

    function showMessage(title, message, tone = 'info') {
      return openValueDialog({
        title,
        contentHtml: `
        <div class="amazon-inbounds-dialog-body">${messageHtml(message, tone)}
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="confirm">确定</button>
        </div>
      `
      }, (modal) => {
        modal.dialog.querySelector('[data-action="confirm"]').addEventListener('click', () => modal.close());
      });
    }

    // 确认弹窗：右下角【确认】【取消】，确认得到 true。
    function confirmDialog({ title, message, detailLines = [], warning = '', confirmText = '确认', danger = false, initialAction = 'confirm' }) {
      return openValueDialog({
        title,
        initialFocusSelector: `[data-action="${initialAction}"]`,
        contentHtml: `
        <div class="amazon-inbounds-dialog-body">
          <p class="amazon-inbounds-message">${escapeHtml(message)}</p>
          ${detailLines.length ? listHtml(detailLines) : ''}
          ${warning ? `<p class="amazon-inbounds-warning">${escapeHtml(warning)}</p>` : ''}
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

    // 主面板的一次操作：期间四个入口不可用；失败时在状态框和弹窗里说明。
    async function runPanelAction(task) {
      if (state.busy || !live()) return null;
      const generation = renderGeneration;
      state.busy = true;
      applyButtons();
      try {
        return await task(generation);
      } catch (error) {
        if (live(generation)) {
          const message = error && error.message ? error.message : String(error);
          setStatus(`操作失败：${message}`, 'error');
          showMessage('操作失败', message, 'error');
        }
        return null;
      } finally {
        state.busy = false;
        if (live()) applyButtons();
      }
    }

    function reportFailure(title, result, fallback) {
      const text = failureText(result, fallback);
      setStatus(`${title}：${text.split('\n')[0]}`, 'error');
      showMessage(title, text, 'error');
    }

    // —— 置入汇率（两步：置入 → 请确认） ——

    function checkFxRate(text) {
      const value = String(text || '').trim();
      if (!value) return { message: '请输入汇率' };
      const match = value.match(/^(\d+)(?:\.(\d+))?$/);
      if (!match) return { message: '汇率只能是数字，例如 94.598329' };
      if (match[1].replace(/^0+(?=\d)/, '').length > 9) return { message: '汇率数值过大' };
      if ((match[2] || '').length > 8) return { message: '汇率最多 8 位小数' };
      // 与主进程的校验一致：有效数字（去掉前导零与末尾零）最多 15 位，在这一步就指出来，不等到确认之后。
      if ((match[1] + (match[2] || '')).replace(/^0+/, '').replace(/0+$/, '').length > 15) return { message: '汇率最多 15 位有效数字' };
      if (!/[1-9]/.test(value)) return { message: '汇率必须大于 0' };
      return { value };
    }

    function runSummaryText(preflight, remake) {
      if (!remake) {
        return `本次制单 ${preflight.fileCount} 个文件，共 ${preflight.rowCount} 行，${preflightRangeText(preflight)}`;
      }
      const fresh = preflight.newRows > 0
        ? `，${preflight.newRows} 行按今天的日期新编 ${preflightRangeText(preflight)}`
        : '';
      return `重新制单 ${preflight.rowCount} 行：${preflight.keptRows} 行沿用原 Ref 与 payment_id${fresh}`;
    }

    // 得到确认后的汇率文本；取消时为 null。【返回】回到第一步并保留已输入的值。
    function openFxRateDialog({ remake, preflight }) {
      const inputTitle = remake ? '重新置入汇率' : '置入汇率';
      return openValueDialog({
        title: inputTitle,
        parent: null,
        initialFocusSelector: '[data-field="fx-rate"]',
        contentHtml: `
        <div class="amazon-inbounds-step" data-role="step-input">
          <div class="amazon-inbounds-dialog-body">
            <p class="amazon-inbounds-fx-summary">${escapeHtml(runSummaryText(preflight, remake))}</p>
            <label class="amazon-inbounds-fx-field">
              <span>INR/USD =</span>
              <input class="amazon-inbounds-input" type="text" inputmode="decimal" autocomplete="off" spellcheck="false"
                data-field="fx-rate" placeholder="例如 94.598329" aria-label="INR/USD 汇率" />
            </label>
            <p class="amazon-inbounds-field-error" data-role="error" hidden></p>
          </div>
          <div class="dialog-actions right">
            <button class="primary-btn small" type="button" data-action="done">完成</button>
            <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
          </div>
        </div>
        <div class="amazon-inbounds-step" data-role="step-confirm" hidden>
          <div class="amazon-inbounds-dialog-body">
            <p class="amazon-inbounds-fx-summary">${escapeHtml(runSummaryText(preflight, remake))}${labelTipsHtml(remake
    ? '已有的行 Ref 与 payment_id 不变，新编的行按今天的日期编号。'
    : 'Batch # 取文件名后 6 位，payment_id 按今天的日期接着编号，Ref = 日期 + 当天序号 + “-” + 文件名后 6 位。')}</p>
            <p class="amazon-inbounds-fx-confirm">INR/USD = <strong data-role="fx-value"></strong></p>
            <p class="amazon-inbounds-fx-note notice-box">确认后按此汇率换算：USD = INR ÷ 汇率，四舍五入到分。</p>
          </div>
          <div class="dialog-actions right">
            <button class="primary-btn small" type="button" data-action="confirm">确认</button>
            <button class="secondary-btn small" type="button" data-action="back">返回</button>
          </div>
        </div>
      `
      }, (modal) => {
        const inputStep = modal.dialog.querySelector('[data-role="step-input"]');
        const confirmStep = modal.dialog.querySelector('[data-role="step-confirm"]');
        const input = modal.dialog.querySelector('[data-field="fx-rate"]');
        const error = modal.dialog.querySelector('[data-role="error"]');
        const shown = modal.dialog.querySelector('[data-role="fx-value"]');
        modal.handle.closed.then(global.__rendererTips.bindFloatingTips({ overlay: modal.overlay, root: confirmStep }).hide);
        let confirmed = '';
        const showStep = (step) => {
          inputStep.hidden = step !== 'input';
          confirmStep.hidden = step !== 'confirm';
          modal.setTitle(step === 'confirm' ? '请确认汇率' : inputTitle);
          (step === 'confirm' ? confirmStep.querySelector('[data-action="confirm"]') : input).focus();
        };
        const done = () => {
          const checked = checkFxRate(input.value);
          if (checked.message) {
            error.textContent = checked.message;
            error.hidden = false;
            input.focus();
            return;
          }
          confirmed = checked.value;
          shown.textContent = confirmed;
          showStep('confirm');
        };
        input.addEventListener('input', () => { error.hidden = true; });
        input.addEventListener('keydown', (event) => { if (event.key === 'Enter') done(); });
        modal.dialog.querySelector('[data-action="done"]').addEventListener('click', done);
        modal.dialog.querySelector('[data-action="cancel"]').addEventListener('click', () => modal.close());
        modal.dialog.querySelector('[data-action="back"]').addEventListener('click', () => showStep('input'));
        modal.dialog.querySelector('[data-action="confirm"]').addEventListener('click', () => modal.submit(confirmed));
      });
    }

    // —— 导入文件 / 开始运行 / 导出文件 ——

    function discardToken(token) {
      if (token) Promise.resolve(api.discardImport(token)).catch(() => {});
    }

    async function executeRun(generation, { remakeToken = '' } = {}) {
      const remake = Boolean(remakeToken);
      const preflight = await track(api.preflightRun(remake ? { remakeToken } : {}));
      if (!live(generation)) return null;
      if (!succeeded(preflight)) {
        discardToken(remakeToken);
        reportFailure('无法开始运行', preflight, '无法开始运行');
        return null;
      }
      const fxRate = await openFxRateDialog({ remake, preflight });
      if (!live(generation)) return null;
      if (fxRate === null) {
        discardToken(remakeToken);
        setStatus(remake ? '已取消重新制单' : '已取消运行', 'info');
        return null;
      }
      setStatus('正在制单…', 'info');
      const result = await track(api.run({ fxRate, expectedRevision: preflight.revision, expectedBatchDate: preflight.batchDate, ...(remake ? { remakeToken } : {}) }));
      if (!live(generation)) return null;
      if (!succeeded(result)) {
        discardToken(remakeToken);
        reportFailure('制单失败', result, '制单未完成');
        return null;
      }
      applyState(result.state);
      const done = result.run;
      setStatus(
        `${remake ? '重新制单' : '制单'}完成：${done.rowCount} 行，${runRangeText(done)}。可点击【导出文件】`,
        'success'
      );
      return result;
    }

    function handleImport() {
      return runPanelAction(async (generation) => {
        setStatus('正在读取所选文件…', 'info');
        const prepared = await track(api.prepareImport());
        if (!live(generation)) return null;
        if (cancelled(prepared)) {
          setStatus('已取消导入', 'info');
          return null;
        }
        if (!succeeded(prepared)) {
          reportFailure('导入失败', prepared, '导入未完成');
          return null;
        }
        if (prepared.kind === 'existing-pending') {
          const message = `所选文件之前已经导入，其中 ${prepared.pendingRows} 行尚未制单，无需重复导入，请直接点击【开始运行】`;
          setStatus(message, 'warning');
          showMessage('文件已导入', message, 'warning');
          return prepared;
        }
        if (prepared.kind === 'remake') {
          setStatus('所选文件与之前导入的原始表一致', 'info');
          const agreed = await confirmDialog({
            title: '重新制单',
            message: `所选 ${prepared.fileCount} 个文件共 ${prepared.rowCount} 行，与之前导入的原始表完全一致。是否需要重新制单？`,
            detailLines: ['重新制单按重新置入的汇率覆盖 FX Rate 和 USD，Batch #、Ref 与 payment_id 不变；已不在关联表里的行按今天的日期编新的 payment_id。']
          });
          if (!live(generation)) return null;
          if (!agreed) {
            discardToken(prepared.remakeToken);
            setStatus('已取消重新制单', 'info');
            return null;
          }
          return executeRun(generation, { remakeToken: prepared.remakeToken });
        }
        const committed = await track(api.commitImport({ importToken: prepared.importToken }));
        if (!live(generation)) return null;
        if (!succeeded(committed)) {
          reportFailure('导入失败', committed, '导入未完成');
          return null;
        }
        applyState(committed.state);
        setStatus(`已导入 ${committed.fileCount} 个文件，共 ${committed.rowCount} 行，待制单。请点击【开始运行】`, 'success');
        return committed;
      });
    }

    function handleRun() {
      return runPanelAction((generation) => executeRun(generation));
    }

    function handleExport() {
      return runPanelAction(async (generation) => {
        const result = await track(api.exportResult());
        if (!live(generation) || cancelled(result)) return null;
        if (!succeeded(result)) {
          reportFailure('导出失败', result, '导出未完成');
          return null;
        }
        setStatus(`已导出本批结果表 ${result.rowCount} 行：${result.fileName}`, 'success');
        return result;
      });
    }

    // —— 数据管理 ——

    function tableHtml(headers, rows, { emptyText, extraClass = '' }) {
      if (!rows.length) return `<div class="amazon-inbounds-empty">${escapeHtml(emptyText)}</div>`;
      return `
      <div class="table-wrapper amazon-inbounds-table-wrap" data-role="scroller">
        <table class="data-table amazon-inbounds-table ${extraClass}">
          <thead><tr>${headers.map((header) => `<th${NUMBER_HEADERS.includes(header) ? ' class="number"' : ''}>${escapeHtml(header)}</th>`).join('')}</tr></thead>
          <tbody>${rowsHtml(headers, rows)}</tbody>
        </table>
      </div>
    `;
    }

    function rowsHtml(headers, rows) {
      return rows.map((row) => `<tr>${row.map((cell, index) => (
        `<td${NUMBER_HEADERS.includes(headers[index]) ? ' class="number"' : ''}>${escapeHtml(cell)}</td>`
      )).join('')}</tr>`).join('');
    }

    function openRawFileView(file, headers, rows) {
      // 主进程只送来前若干行；总行数看文件记录。
      const shown = rows.slice(0, RAW_VIEW_ROW_LIMIT);
      const total = Number.isInteger(file.rowCount) ? Math.max(file.rowCount, shown.length) : rows.length;
      const note = total > shown.length
        ? `<p class="amazon-inbounds-view-note">共 ${total} 行，这里显示前 ${shown.length} 行；完整内容请用【另存为】查看。</p>`
        : `<p class="amazon-inbounds-view-note">共 ${total} 行，导入时间 ${escapeHtml(file.importedAt)}，${escapeHtml(file.statusText)}。</p>`;
      const modal = mountDialog({
        title: file.fileName,
        className: 'amazon-inbounds-view-card',
        initialFocusSelector: '[data-action="return"]',
        contentHtml: `
        <div class="amazon-inbounds-dialog-body amazon-inbounds-view-body">
          ${note}
          ${tableHtml(headers, shown, { emptyText: '该文件没有数据行' })}
        </div>
        <div class="dialog-actions right">
          <button class="secondary-btn small" type="button" data-action="return">返回</button>
        </div>
      `
      });
      if (modal) modal.dialog.querySelector('[data-action="return"]').addEventListener('click', () => modal.close());
    }

    function openDataManager({ initialSection = 'results' } = {}) {
      // 三栏各自的日期（YYYY-MM-DD，空串为全部）：打开时都是本机当天。结果表、关联表按制单日期，原始表按导入日期。
      const today = localDateText();
      const managerState = {
        section: Object.hasOwn(SECTION_TITLES, initialSection) ? initialSection : 'results',
        queries: { results: '', raw: '', links: '' },
        dates: { results: today, raw: today, links: today },
        busy: false
      };
      // 当前栏已加载的内容：分页表记 headers / rows / total，原始表记文件列表与读取时的修订号。
      let view = { section: '', headers: [], rows: [], total: 0, files: [], revision: null, loadingMore: false };
      let renderVersion = 0;
      let searchTimer = null;
      const modal = mountDialog({
        title: '数据管理',
        parent: null,
        className: 'amazon-inbounds-manager-card',
        initialFocusSelector: '[data-field="search"]',
        canClose: () => !managerState.busy,
        onClose: () => {
          if (searchTimer !== null) clearTimeout(searchTimer);
          searchTimer = null;
          refreshPanelState();
        },
        contentHtml: `
        <div class="amazon-inbounds-manager-layout">
          <nav class="amazon-inbounds-manager-nav" aria-label="数据分类">
            <button class="amazon-inbounds-nav-item" type="button" data-section="results">结果表</button>
            <button class="amazon-inbounds-nav-item" type="button" data-section="raw">原始表</button>
            <button class="amazon-inbounds-nav-item" type="button" data-section="links">关联表</button>
          </nav>
          <section class="amazon-inbounds-manager-pane">
            <div class="amazon-inbounds-manager-toolbar">
              <h3 data-role="manager-title"></h3>
              <div class="amazon-inbounds-manager-tools">
                <span class="amazon-inbounds-count" data-role="count"></span>
                <div class="amazon-inbounds-date-field">
                  <input class="amazon-inbounds-date" type="date" data-field="date" min="1900-01-01" max="9999-12-31" aria-label="日期" />
                  <button class="secondary-btn small amazon-inbounds-date-clear" type="button" data-action="clear-date">清空</button>
                </div>
                <input class="amazon-inbounds-search" type="search" data-field="search" placeholder="查询" aria-label="查询" autocomplete="off" spellcheck="false" />
              </div>
            </div>
            <div class="amazon-inbounds-manager-content" data-role="manager-content" aria-busy="true"></div>
          </section>
        </div>
        <div class="dialog-actions amazon-inbounds-manager-footer">
          <div class="amazon-inbounds-footer-spacer"></div>
          <button class="danger-btn small" type="button" data-action="delete-listed" disabled>删除</button>
          <button class="primary-btn small" type="button" data-action="import-links" disabled>导入</button>
          <button class="secondary-btn small" type="button" data-action="export" disabled>导出</button>
          <button class="secondary-btn small" type="button" data-action="return">返回</button>
        </div>
      `
      });
      if (!modal) return null;
      const content = modal.dialog.querySelector('[data-role="manager-content"]');
      const title = modal.dialog.querySelector('[data-role="manager-title"]');
      const count = modal.dialog.querySelector('[data-role="count"]');
      const search = modal.dialog.querySelector('[data-field="search"]');
      const dateInput = modal.dialog.querySelector('[data-field="date"]');
      const clearDateButton = modal.dialog.querySelector('[data-action="clear-date"]');
      const deleteButton = modal.dialog.querySelector('[data-action="delete-listed"]');
      const importButton = modal.dialog.querySelector('[data-action="import-links"]');
      const exportButton = modal.dialog.querySelector('[data-action="export"]');
      const returnButton = modal.dialog.querySelector('[data-action="return"]');
      const current = (generation, version) => live(generation) && modal.handle.isOpen() && version === renderVersion;

      const listedCount = () => (view.section === 'raw' ? view.files.length : view.total);
      // 日期框、查询框里的内容都已生效，列表就是按它们取的：没生效时整批删除，删的会与看到的不同。
      const filtersApplied = () => !(dateInput.validity && dateInput.validity.badInput)
        && dateInput.value === managerState.dates[managerState.section]
        && search.value.trim() === managerState.queries[managerState.section];

      function updateButtons() {
        const loaded = view.section === managerState.section;
        deleteButton.disabled = managerState.busy || !loaded || view.loadingMore || !listedCount() || !filtersApplied();
        deleteButton.title = '删除所选日期、查询条件下的全部数据';
        importButton.disabled = managerState.busy || managerState.section !== 'links';
        importButton.title = managerState.section === 'links'
          ? '导入修改后的关联表，确认后同步修改结果表；选了日期时只替换这一天的行'
          : '仅「关联表」栏可导入';
        exportButton.disabled = managerState.busy || !loaded;
        exportButton.title = managerState.dates[managerState.section] ? '导出所选日期的数据' : '日期已清空，导出全部数据';
        returnButton.disabled = managerState.busy;
        search.disabled = managerState.busy;
        dateInput.disabled = managerState.busy;
        clearDateButton.disabled = managerState.busy || (!managerState.dates[managerState.section] && !dateInput.validity?.badInput);
        dateInput.title = managerState.section === 'raw' ? '按导入日期筛选' : '按制单日期筛选';
      }

      function setCount() {
        if (view.section !== managerState.section) { count.textContent = ''; return; }
        if (view.section === 'raw') { count.textContent = `共 ${view.files.length} 个文件`; return; }
        count.textContent = view.rows.length < view.total
          ? `共 ${view.total} 行，已显示 ${view.rows.length} 行`
          : `共 ${view.total} 行`;
      }

      function showLoadError(message, retry) {
        content.setAttribute('aria-busy', 'false');
        content.innerHTML = `
        <div class="amazon-inbounds-load-error">
          <p>${escapeHtml(message)}</p>
          <button class="secondary-btn small" type="button" data-action="retry">重试</button>
        </div>
      `;
        content.querySelector('[data-action="retry"]').addEventListener('click', retry);
      }

      const listPage = (section, payload) => (section === 'results' ? api.listResults(payload) : api.listLinks(payload));

      // 结果表 / 关联表：每次取一页，滚到接近底部时续载。
      async function loadMore() {
        const section = view.section;
        if (view.loadingMore || view.rows.length >= view.total || (section !== 'results' && section !== 'links')) return;
        const generation = renderGeneration;
        const version = renderVersion;
        view.loadingMore = true;
        updateButtons();
        try {
          const page = await listPage(section, {
            query: managerState.queries[section], date: managerState.dates[section], offset: view.rows.length, limit: PAGE_SIZE
          });
          if (!current(generation, version)) return;
          if (!succeeded(page)) throw new Error(failureText(page, '读取失败'));
          // 翻页途中数据有变化时重新读取，不把两个版本拼在一起。
          if (page.revision !== view.revision) {
            render();
            return;
          }
          const body = content.querySelector('tbody');
          if (body && page.rows.length) body.insertAdjacentHTML('beforeend', rowsHtml(view.headers, page.rows));
          view.rows = view.rows.concat(page.rows);
          view.total = page.rows.length ? page.total : view.rows.length;
          setCount();
        } catch (error) {
          if (current(generation, version)) count.textContent = `续载失败：${error.message || error}`;
        } finally {
          if (current(generation, version)) {
            view.loadingMore = false;
            updateButtons();
          }
        }
      }

      function bindRawActions() {
        content.querySelectorAll('[data-raw-action]').forEach((button) => {
          button.addEventListener('click', () => {
            const file = view.files.find((item) => String(item.id) === button.dataset.fileId);
            if (!file) return;
            if (button.dataset.rawAction === 'view') viewRawFile(file);
            else if (button.dataset.rawAction === 'save') saveRawFile(file);
            else deleteRawFile(file);
          });
        });
      }

      function rawFilesHtml(files) {
        if (!files.length) {
          const empty = managerState.queries.raw
            ? '没有符合条件的原始表'
            : (managerState.dates.raw ? `${managerState.dates.raw} 没有导入的原始表` : '还没有导入过原始表');
          return `<div class="amazon-inbounds-empty">${escapeHtml(empty)}</div>`;
        }
        return `
        <div class="table-wrapper amazon-inbounds-table-wrap">
          <table class="data-table amazon-inbounds-raw-table">
            <thead><tr><th>文件名</th><th>导入时间</th><th>处理状态</th><th>操作</th></tr></thead>
            <tbody>${files.map((file) => `
              <tr>
                <td class="amazon-inbounds-file-name">${escapeHtml(file.fileName)}</td>
                <td>${escapeHtml(file.importedAt)}</td>
                <td><span class="amazon-inbounds-state" data-state="${escapeHtml(file.status)}">${escapeHtml(file.statusText)}</span></td>
                <td class="amazon-inbounds-row-actions">
                  <button class="text-action" type="button" data-raw-action="view" data-file-id="${escapeHtml(file.id)}">查看</button>
                  <button class="text-action" type="button" data-raw-action="save" data-file-id="${escapeHtml(file.id)}">另存为</button>
                  <button class="text-action danger" type="button" data-raw-action="delete" data-file-id="${escapeHtml(file.id)}">删除</button>
                </td>
              </tr>
            `).join('')}</tbody>
          </table>
        </div>
      `;
      }

      async function render() {
        const generation = renderGeneration;
        if (!live(generation) || !modal.handle.isOpen()) return;
        const version = ++renderVersion;
        const section = managerState.section;
        const query = managerState.queries[section];
        const date = managerState.dates[section];
        modal.dialog.querySelectorAll('[data-section]').forEach((button) => {
          const selected = button.dataset.section === section;
          button.classList.toggle('active', selected);
          button.setAttribute('aria-current', selected ? 'page' : 'false');
        });
        title.textContent = SECTION_TITLES[section];
        if (search.value !== query) search.value = query;
        // 换栏或重取时把日期框对齐当前栏的日期；填了一半的内容（值为空串）也清掉。
        if (dateInput.value !== date || dateInput.validity?.badInput) dateInput.value = date;
        view = { section: '', headers: [], rows: [], total: 0, files: [], revision: null, loadingMore: false };
        content.setAttribute('aria-busy', 'true');
        content.innerHTML = '<div class="amazon-inbounds-loading">正在读取…</div>';
        setCount();
        updateButtons();
        try {
          if (section === 'raw') {
            const listed = await api.listRawFiles({ query, date });
            if (!current(generation, version)) return;
            if (!succeeded(listed)) throw new Error(failureText(listed, '读取失败'));
            view = { ...view, section, files: listed.rows || [], revision: listed.revision };
            content.innerHTML = rawFilesHtml(view.files);
            bindRawActions();
          } else {
            const page = await listPage(section, { query, date, offset: 0, limit: PAGE_SIZE });
            if (!current(generation, version)) return;
            if (!succeeded(page)) throw new Error(failureText(page, '读取失败'));
            view = { ...view, section, headers: page.headers || [], rows: page.rows || [], total: Number(page.total) || 0, revision: page.revision };
            content.innerHTML = tableHtml(view.headers, view.rows, {
              emptyText: query
                ? '没有符合条件的数据'
                : (date ? `${date} 没有${SECTION_TITLES[section]}数据` : `${SECTION_TITLES[section]}还没有数据`),
              extraClass: section === 'links' ? 'amazon-inbounds-link-table' : 'amazon-inbounds-result-table'
            });
            // 只认这一次渲染的滚动区：换栏、换日期或重查后旧滚动区被替换，浏览器补发到它上面的滚动事件
            //   （设了滚动位置后下一帧才派发）不能拿当前栏的数据去续载。
            const scroller = content.querySelector('[data-role="scroller"]');
            if (scroller) {
              scroller.addEventListener('scroll', () => {
                if (!current(generation, version) || !scroller.isConnected) return;
                if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 240) loadMore();
              });
            }
          }
          content.setAttribute('aria-busy', 'false');
          setCount();
          updateButtons();
        } catch (error) {
          if (!current(generation, version)) return;
          showLoadError(error.message || String(error), () => render());
        }
      }

      // 数据管理里的一次写入 / 导出：期间不可关闭、不可切换，结束后按需要刷新当前栏。
      async function runManagerAction(task) {
        if (managerState.busy || !modal.isCurrent()) return null;
        const generation = renderGeneration;
        managerState.busy = true;
        updateButtons();
        try {
          return await task(generation);
        } catch (error) {
          if (live(generation)) showMessage('操作失败', error && error.message ? error.message : String(error), 'error');
          return null;
        } finally {
          managerState.busy = false;
          if (live(generation) && modal.handle.isOpen()) updateButtons();
        }
      }

      async function viewRawFile(file) {
        const generation = renderGeneration;
        const version = renderVersion;
        let found;
        try {
          found = await api.getRawFile({ fileId: file.id });
        } catch (error) {
          // 主进程拒绝了这次请求（如等待资源超时）：照样给出读取失败的原因。
          found = { status: 'failed', message: error && error.message ? error.message : String(error) };
        }
        if (!current(generation, version) || !modal.handle.isTop()) return;
        if (!succeeded(found)) {
          showMessage('无法查看', failureText(found, '读取失败'), 'error');
          return;
        }
        openRawFileView(found.file, found.headers, found.rows);
      }

      function saveRawFile(file) {
        return runManagerAction(async (generation) => {
          const result = await track(api.saveRawFile({ fileId: file.id }));
          if (!live(generation) || cancelled(result)) return;
          if (!succeeded(result)) showMessage('另存为失败', failureText(result, '保存未完成'), 'error');
          else showMessage('另存为完成', `已保存 ${result.rowCount} 行：${result.fileName}`, 'success');
        });
      }

      function deleteRawFile(file) {
        return runManagerAction(async (generation) => {
          const linked = Number(file.linkRowCount) || 0;
          const agreed = await confirmDialog({
            title: '删除原始表',
            message: `确认删除原始表「${file.fileName}」（${file.rowCount} 行）？`,
            detailLines: linked
              ? [`由它制单生成的 ${linked} 行关联表数据会一并删除，结果表随之减少 ${linked} 行。`]
              : ['该文件没有对应的关联表数据，只删除原始表。'],
            warning: '删除后不可恢复。',
            confirmText: '删除',
            danger: true
          });
          if (!live(generation) || !agreed) return;
          const result = await track(api.deleteRawFile({ fileId: file.id, expectedRevision: view.revision }));
          if (!live(generation)) return;
          if (!succeeded(result)) {
            showMessage('删除失败', failureText(result, '删除未完成'), 'error');
          } else {
            applyState(result.state);
            showMessage('删除完成', `已删除原始表「${result.fileName}」${result.deletedRawRows} 行，一并删除关联表 ${result.deletedLinkRows} 行。`, 'success');
          }
          await render();
        });
      }

      // 【删除】：整批删除当前栏列出的全部数据（所选日期、查询条件下的，含还没滚动加载出来的行）。
      //   行数与修订号一起带回去，主进程按同样的条件重新取一遍，对不上就整体拒绝。
      function deleteListed() {
        if (deleteButton.disabled) return null;
        const section = managerState.section;
        const date = managerState.dates[section];
        const query = managerState.queries[section];
        const total = listedCount();
        const { files, revision } = view;
        const isRaw = section === 'raw';
        const sum = (key) => files.reduce((value, file) => value + (Number(file[key]) || 0), 0);
        const linked = sum('linkRowCount');
        return runManagerAction(async (generation) => {
          const agreed = await confirmDialog({
            title: `删除${SECTION_TITLES[section]}`,
            message: isRaw
              ? `确认删除列出的 ${total} 个原始表文件（共 ${sum('rowCount')} 行）？`
              : `确认删除列出的 ${total} 行${SECTION_TITLES[section]}数据？`,
            detailLines: [
              `${isRaw ? '导入日期' : '制单日期'}：${date || '全部日期'}`,
              ...(query ? [`查询条件：${query}`] : []),
              ...(isRaw ? [linked
                ? `由它们制单生成的 ${linked} 行关联表数据会一并删除，结果表随之减少 ${linked} 行。`
                : '这些文件没有对应的关联表数据，只删除原始表。'] : [
                `结果表与关联表是同一批数据，两栏都减少 ${total} 行。`,
                '原始表保留，处理状态仍为「已制单」；重新导入同一份原始表可以重新制单。',
                '删除当天的数据后再制单，会接着剩下的最大序号编号，删掉的 payment_id 可能再次使用。'
              ])
            ],
            warning: '删除后不可恢复。',
            confirmText: '删除',
            danger: true,
            initialAction: 'cancel'
          });
          if (!live(generation) || !agreed) return;
          const result = await track(api.deleteData({ section, date, query, expectedCount: total, expectedRevision: revision }));
          if (!live(generation)) return;
          if (!succeeded(result)) {
            showMessage('删除失败', failureText(result, '删除未完成'), 'error');
          } else {
            applyState(result.state);
            showMessage('删除完成', isRaw
              ? `已删除 ${result.deletedFiles} 个原始表文件共 ${result.deletedRawRows} 行，一并删除关联表 ${result.deletedLinkRows} 行。`
              : `已删除 ${result.deletedLinkRows} 行，结果表与关联表已同步。`, 'success');
          }
          await render();
        });
      }

      // 日期框只删掉年、月、日中的一段时，值也是空串，但这不是【清空】：不能按全部日期去导出、整表替换。
      function dateIncomplete() {
        if (!(dateInput.validity && dateInput.validity.badInput)) return false;
        showMessage('日期未填完整', '请把日期填完整；要查看、导出或导入全部日期的数据，请点【清空】', 'error');
        return true;
      }

      // 【导出】：导出当前栏所选日期的数据，日期清空时导出全部。
      function exportSection() {
        if (dateIncomplete()) return null;
        const section = managerState.section;
        const date = managerState.dates[section];
        return runManagerAction(async (generation) => {
          const result = await track(api.exportData({ section, date }));
          if (!live(generation) || cancelled(result)) return;
          if (!succeeded(result)) showMessage('导出失败', failureText(result, '导出未完成'), 'error');
          else showMessage('导出完成', `已导出${SECTION_TITLES[section]}${date ? `（${date}）` : '全量'} ${result.rowCount} 行：${result.fileName}`, 'success');
        });
      }

      // 关联表【导入】：选文件 → 与现有关联表比对 → 确认页 → 替换，结果表随之变化。
      //   选了日期时只替换这一天的行（文件里只能有这一天的行），日期清空时整表替换。
      function importLinks() {
        if (dateIncomplete()) return null;
        const date = managerState.dates.links;
        return runManagerAction(async (generation) => {
          const prepared = await track(api.prepareLinkImport({ date }));
          if (!live(generation) || cancelled(prepared)) return;
          if (!succeeded(prepared)) {
            showMessage('导入失败', failureText(prepared, '导入未完成'), 'error');
            return;
          }
          const summary = prepared.summary || {};
          const scope = prepared.scopeDate ? `${prepared.scopeDate} 的关联表` : '现有关联表';
          if (!prepared.changed) {
            // 与库内一致不等于与换算结果一致：之前保存过手工更正的 USD 时，这里照样提示行数。
            const mismatch = summary.usdMismatch > 0
              ? `其中 ${summary.usdMismatch} 行的 USD 与 INR ÷ FX Rate 的计算结果不一致，现有关联表里也是这些值。`
              : '';
            showMessage('没有变化', `「${prepared.fileName}」与${scope}完全一致（${summary.unchanged || 0} 行），无需导入。${mismatch}`, 'info');
            return;
          }
          const agreed = await confirmDialog({
            title: '确认导入关联表',
            message: prepared.scopeDate
              ? `用「${prepared.fileName}」替换 ${prepared.scopeDate} 的关联表（其他日期不变）：`
              : `用「${prepared.fileName}」替换整张关联表（全部日期）：`,
            detailLines: [
              `新增 ${summary.added} 行，修改 ${summary.modified} 行，删除 ${summary.removed} 行，不变 ${summary.unchanged} 行`,
              `${prepared.scopeDate ? `${prepared.scopeDate} 的` : ''}关联表与结果表：${prepared.resultRowsBefore} 行 → ${prepared.resultRowsAfter} 行`
            ],
            warning: summary.usdMismatch > 0
              ? `有 ${summary.usdMismatch} 行的 USD 与 INR ÷ FX Rate 的计算结果不一致，将按文件里的值保存。`
              : ''
          });
          if (!live(generation)) return;
          if (!agreed) {
            Promise.resolve(api.discardLinkImport(prepared.importToken)).catch(() => {});
            return;
          }
          const committed = await track(api.commitLinkImport({ importToken: prepared.importToken }));
          if (!live(generation)) return;
          if (!succeeded(committed)) {
            showMessage('导入失败', failureText(committed, '导入未完成'), 'error');
          } else {
            applyState(committed.state);
            showMessage('导入完成', `关联表已更新：新增 ${committed.added} 行，修改 ${committed.modified} 行，删除 ${committed.removed} 行；结果表已同步。`, 'success');
          }
          await render();
        });
      }

      modal.dialog.querySelectorAll('[data-section]').forEach((button) => {
        button.addEventListener('click', () => {
          if (managerState.busy || managerState.section === button.dataset.section) return;
          managerState.section = button.dataset.section;
          render();
        });
      });
      const applySearch = () => {
        if (searchTimer !== null) clearTimeout(searchTimer);
        searchTimer = null;
        if (managerState.queries[managerState.section] === search.value.trim()) return;
        managerState.queries[managerState.section] = search.value.trim();
        render();
      };
      search.addEventListener('input', () => {
        if (searchTimer !== null) clearTimeout(searchTimer);
        searchTimer = setTimeout(applySearch, SEARCH_DELAY_MS);
        updateButtons();
      });
      search.addEventListener('keydown', (event) => { if (event.key === 'Enter') applySearch(); });
      // 改日期时把查询框里还没生效的词一起带上（输入后防抖还没到就改了日期）。
      const applyDate = (value) => {
        if (managerState.busy) return;
        if (searchTimer !== null) clearTimeout(searchTimer);
        searchTimer = null;
        const section = managerState.section;
        const query = search.value.trim();
        if (managerState.dates[section] === value && managerState.queries[section] === query) return;
        managerState.dates[section] = value;
        managerState.queries[section] = query;
        render();
      };
      // 填了一半的日期不生效（列表仍是上一个日期），等填完整或点【清空】。
      dateInput.addEventListener('change', () => {
        if (!(dateInput.validity && dateInput.validity.badInput)) applyDate(dateInput.value);
      });
      // 日期框填了一半时值也是空串：先把控件本身清掉，再按全部日期重取（日期本来就是空的也要清掉控件里那一半）。
      clearDateButton.addEventListener('click', () => {
        if (managerState.busy) return;
        dateInput.value = '';
        applyDate('');
        updateButtons();
      });
      // 填了一半时值不变、可能不触发 input：键盘编辑与离开时也刷新【清空】是否可用。
      ['input', 'keyup', 'blur'].forEach((type) => dateInput.addEventListener(type, updateButtons));
      deleteButton.addEventListener('click', deleteListed);
      importButton.addEventListener('click', importLinks);
      exportButton.addEventListener('click', exportSection);
      returnButton.addEventListener('click', () => modal.close());
      render();
      return modal;
    }

    // —— 生命周期 ——

    async function refreshPanelState() {
      const generation = renderGeneration;
      if (!live(generation)) return null;
      try {
        const result = await api.getState();
        if (!live(generation)) return null;
        if (succeeded(result)) applyState(result);
        return result;
      } catch (_error) {
        return null;
      }
    }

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
        if (!entered) {
          if (state.pendingRowCount > 0) {
            setStatus(`有 ${state.pendingFileCount} 个文件共 ${state.pendingRowCount} 行待制单，可点击【开始运行】`, 'info');
          } else {
            setStatus('欢迎使用小助手', 'info');
          }
        }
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

  const exports = Object.freeze({ createAmazonInboundsController });
  global.__amazonInboundsController = exports;
  if (typeof module !== 'undefined' && module.exports) module.exports = exports;
})(typeof window !== 'undefined' ? window : globalThis);
