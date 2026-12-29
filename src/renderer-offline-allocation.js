'use strict';

// 线下调拨单制作：主面板（导入文件 / 导出文件 / 数据管理 / 导入模板 / 模板管理 / 账户映射）与「数据管理」弹窗。
//   口径见 changes/v3.2.33/feat/offline-allocation/spec.md；取值、核对与落库都在主进程，这里只做交互。
//   模板与映射相关的弹窗在 src/renderer/dialogs/offline-allocation.js，共用这里的弹窗骨架。
(function installOfflineAllocationController(global) {
  const OWNER = 'offline-allocation';
  const PAGE_SIZE = 500;
  const SEARCH_DELAY_MS = 250;
  const SCROLL_MARGIN_PX = 240;
  const SECTION_TITLES = Object.freeze({ rows: '调拨单', files: '原始账单' });
  // 右对齐的金额列（按表头名）。
  const NUMBER_HEADERS = Object.freeze(['付款金额', '收款金额']);
  const pad2 = (value) => String(value).padStart(2, '0');

  // 本机当天的日期（YYYY-MM-DD），数据管理两栏日期框的默认值。
  function localDateText(date = new Date()) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }

  function createOfflineAllocationController({ api, panel, modalHost, createDialogs }) {
    if (!api || !panel || !modalHost || typeof createDialogs !== 'function') {
      throw new TypeError('线下调拨单制作控制器缺少领域依赖');
    }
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
      importBtn: panel.querySelector('#offlineAllocationImportBtn'),
      exportBtn: panel.querySelector('#offlineAllocationExportBtn'),
      dataManagerBtn: panel.querySelector('#offlineAllocationDataManagerBtn'),
      importTemplateBtn: panel.querySelector('#offlineAllocationImportTemplateBtn'),
      manageTemplateBtn: panel.querySelector('#offlineAllocationManageTemplateBtn'),
      accountMappingBtn: panel.querySelector('#offlineAllocationAccountMappingBtn'),
      statusBox: panel.querySelector('#offlineAllocationStatusBox')
    };
    if (Object.values(elements).some((element) => !element)) throw new TypeError('线下调拨单制作面板缺少入口');
    const state = { busy: false, canExport: false };

    function bind(element, listener) {
      const guarded = (...args) => { if (live()) return listener(...args); };
      element.addEventListener('click', guarded);
      listeners.push(() => element.removeEventListener('click', guarded));
    }

    function track(promise) {
      pendingCalls += 1;
      return Promise.resolve(promise).finally(() => { pendingCalls -= 1; });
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
      elements.statusBox.querySelector('.status-box-text').textContent = String(message || '');
      elements.statusBox.dataset.tone = tone;
    }

    function applyButtons() {
      [elements.importBtn, elements.dataManagerBtn, elements.importTemplateBtn, elements.manageTemplateBtn, elements.accountMappingBtn]
        .forEach((button) => { button.disabled = state.busy; });
      elements.exportBtn.disabled = state.busy || !state.canExport;
    }

    function applyState(next) {
      if (!next) return;
      state.canExport = Boolean(next.lastBatch);
      if (live()) applyButtons();
    }

    const succeeded = (result) => Boolean(result && result.status === 'success');
    const cancelled = (result) => Boolean(result && result.status === 'cancelled');
    function failureText(result, fallback) {
      const message = result && result.message ? String(result.message) : fallback;
      const lines = result && Array.isArray(result.detailLines) ? result.detailLines.filter((line) => String(line || '').trim()) : [];
      return [message, ...lines].join('\n');
    }

    // 弹窗骨架：通用弹窗卡片，标题栏之后依次是正文（.offline-allocation-dialog-body）与通栏底栏。
    //   headerHtml：标题右侧的控件。
    function mountDialog({ title, className = '', headerHtml = '', contentHtml = '', initialFocusSelector = '', onClose, canClose, parent = undefined }) {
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
        dialog.className = `modal-card offline-allocation-card ${className}`.trim();
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('aria-label', title);
        dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">${escapeHtml(title)}</div>${headerHtml}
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

    const listHtml = (lines) => `<ul class="offline-allocation-detail-list">
${lines.map((line) => `          <li>${escapeHtml(line)}</li>`).join('\n')}
        </ul>`;

    // 第一行是结论，其余各行（文件、行号等明细）收进可滚动的列表。
    function showMessage(title, message, tone = 'info') {
      const [first, ...rest] = String(message == null ? '' : message).split('\n');
      const lines = rest.filter((line) => line.trim());
      return openValueDialog({
        title,
        contentHtml: `
        <div class="offline-allocation-dialog-body">
          <p class="offline-allocation-message${tone === 'warning' ? ' notice-box' : ''}" data-tone="${escapeHtml(tone)}">${escapeHtml(first)}</p>
          ${lines.length ? listHtml(lines) : ''}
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
        <div class="offline-allocation-dialog-body">
          <p class="offline-allocation-message">${escapeHtml(message)}</p>
          ${detailLines.length ? listHtml(detailLines) : ''}
          ${warning ? `<p class="notice-box offline-allocation-notice" data-tone="warning">${escapeHtml(warning)}</p>` : ''}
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

    const dialogs = createDialogs(Object.freeze({
      escapeHtml, mountDialog, openValueDialog, confirmDialog, showMessage, failureText, succeeded, cancelled, track
    }));

    // 主面板的一次操作：期间各入口不可用；失败时在状态框和弹窗里说明。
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

    // —— 主面板 ——

    // 【导入文件】：选账单 → 读取并核对 → 之前导入过的先确认替换 → 生成；需要留意的地方在生成后一并列出。
    function handleImport() {
      return runPanelAction(async (generation) => {
        setStatus('正在读取账单…', 'info');
        const prepared = await track(api.prepareImport());
        if (!live(generation)) return;
        if (cancelled(prepared)) {
          setStatus('已取消导入', 'info');
          return;
        }
        if (!succeeded(prepared)) {
          reportFailure('导入失败', prepared, '读取账单未完成');
          return;
        }
        const replacing = prepared.replacing || [];
        if (replacing.length) {
          const agreed = await confirmDialog({
            title: '重新生成',
            message: `有 ${replacing.length} 份账单之前导入过，重新生成会替换上次生成的调拨单：`,
            detailLines: replacing.map((file) => `${file.fileName}（${file.importedAt} 导入，上次 ${file.rowCount} 行，这次 ${file.newRowCount} 行）`),
            confirmText: '重新生成'
          });
          if (!live(generation)) return;
          if (!agreed) {
            Promise.resolve(api.discardImport(prepared.importToken)).catch(() => {});
            setStatus('已取消导入', 'info');
            return;
          }
        }
        const committed = await track(api.commitImport({ importToken: prepared.importToken }));
        if (!live(generation)) return;
        if (!succeeded(committed)) {
          reportFailure('导入失败', committed, '生成未完成');
          return;
        }
        applyState(committed.state);
        const summary = `已生成 ${committed.rowCount} 行调拨单（${committed.fileCount} 个文件）`;
        const notices = prepared.files.flatMap((file) => file.notices.map((line) => `${file.fileName}：${line}`));
        setStatus(notices.length ? `${summary}，有 ${notices.length} 处需要留意` : `${summary}，可点击【导出文件】`, notices.length ? 'warning' : 'success');
        if (notices.length) showMessage('请核对', [`${summary}，以下内容请核对后再导出：`, ...notices].join('\n'), 'warning');
      });
    }

    function handleExport() {
      return runPanelAction(async (generation) => {
        const result = await track(api.exportResult());
        if (!live(generation) || cancelled(result)) return;
        if (!succeeded(result)) {
          reportFailure('导出失败', result, '导出未完成');
          return;
        }
        setStatus(`已导出 ${result.rowCount} 行：${result.fileName}`, 'success');
      });
    }

    function handleImportTemplate() {
      return runPanelAction(async (generation) => {
        const created = await dialogs.importTemplate({ isLive: () => live(generation), onFailure: reportFailure });
        if (created && live(generation)) setStatus(`模板「${created.templateName}」已导入，请在【模板管理】→【修改】里设置映射关系`, 'success');
      });
    }

    const handleManageTemplates = () => dialogs.openTemplateManager({ onChange: refreshPanelState });
    function handleAccountMappings() {
      return runPanelAction((generation) => dialogs.openAccountMappings({ isLive: () => live(generation), onFailure: reportFailure }));
    }

    // —— 表格 ——

    const rowsHtml = (headers, rows) => rows.map((row) => `
            <tr>${row.map((cell, index) => `<td${NUMBER_HEADERS.includes(headers[index]) ? ' class="number"' : ''}>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('');

    function tableHtml(headers, rows, { emptyText }) {
      if (!rows.length) return `<div class="offline-allocation-empty">${escapeHtml(emptyText)}</div>`;
      return `
        <div class="table-wrapper offline-allocation-table-wrap" data-role="scroller">
          <table class="data-table offline-allocation-table">
            <thead><tr>${headers.map((header) => `<th${NUMBER_HEADERS.includes(header) ? ' class="number"' : ''}>${escapeHtml(header)}</th>`).join('')}</tr></thead>
            <tbody>${rowsHtml(headers, rows)}</tbody>
          </table>
        </div>
      `;
    }

    // —— 数据管理 ——

    function openSourceFileView(preview) {
      const notes = [];
      if (preview.truncatedRows) notes.push(`只显示前 ${preview.maxRows} 行`);
      if (preview.truncatedColumns) notes.push(`只显示前 ${preview.columns.length} 列`);
      const modal = mountDialog({
        title: preview.fileName,
        className: 'offline-allocation-view-card',
        initialFocusSelector: '[data-action="return"]',
        contentHtml: `
        <div class="offline-allocation-dialog-body offline-allocation-view-body">
          ${notes.length ? `<p class="offline-allocation-note">${escapeHtml(`${notes.join('，')}，完整内容请用【另存为】`)}</p>` : ''}
          ${tableHtml(['行号', ...preview.columns], preview.rows.map((row, index) => [preview.firstRowNumber + index, ...row]), { emptyText: '该文件没有内容' })}
        </div>
        <div class="dialog-actions right">
          <button class="secondary-btn small" type="button" data-action="return">返回</button>
        </div>
      `
      });
      if (modal) modal.dialog.querySelector('[data-action="return"]').addEventListener('click', () => modal.close());
    }

    function openDataManager({ initialSection = 'rows' } = {}) {
      // 两栏各自的日期（YYYY-MM-DD，空串为全部）：打开时都是本机当天，按导入（生成）日期筛选。
      const today = localDateText();
      const managerState = {
        section: Object.hasOwn(SECTION_TITLES, initialSection) ? initialSection : 'rows',
        queries: { rows: '', files: '' },
        dates: { rows: today, files: today },
        busy: false
      };
      // 当前栏已加载的内容；revision 是读取时的修订号，删除时带回去核对。
      const emptyView = () => ({ section: '', items: [], total: 0, rowTotal: 0, headers: [], revision: null, loadingMore: false });
      let view = emptyView();
      let renderVersion = 0;
      let searchTimer = null;
      const modal = mountDialog({
        title: '数据管理',
        parent: null,
        className: 'offline-allocation-manager-card',
        initialFocusSelector: '[data-field="search"]',
        canClose: () => !managerState.busy,
        onClose: () => {
          if (searchTimer !== null) clearTimeout(searchTimer);
          searchTimer = null;
          refreshPanelState();
        },
        contentHtml: `
        <div class="offline-allocation-manager-layout">
          <nav class="offline-allocation-manager-nav" aria-label="数据分类">
            <button class="offline-allocation-nav-item" type="button" data-section="rows">调拨单</button>
            <button class="offline-allocation-nav-item" type="button" data-section="files">原始账单</button>
          </nav>
          <section class="offline-allocation-manager-pane">
            <div class="offline-allocation-manager-toolbar">
              <h3 data-role="manager-title"></h3>
              <div class="offline-allocation-manager-tools">
                <span class="offline-allocation-count" data-role="count"></span>
                <div class="offline-allocation-date-field">
                  <input class="offline-allocation-date" type="date" data-field="date" min="1900-01-01" max="9999-12-31" aria-label="日期" />
                  <button class="secondary-btn small offline-allocation-date-clear" type="button" data-action="clear-date">清空</button>
                </div>
                <input class="offline-allocation-search" type="search" data-field="search" placeholder="查询" aria-label="查询" autocomplete="off" spellcheck="false" />
              </div>
            </div>
            <div class="offline-allocation-manager-content" data-role="manager-content" aria-busy="true"></div>
          </section>
        </div>
        <div class="dialog-actions right">
          <button class="danger-btn small" type="button" data-action="delete-listed" disabled>删除</button>
          <button class="primary-btn small" type="button" data-action="export" disabled>导出</button>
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
      const exportButton = modal.dialog.querySelector('[data-action="export"]');
      const returnButton = modal.dialog.querySelector('[data-action="return"]');
      const current = (generation, version) => live(generation) && modal.handle.isOpen() && version === renderVersion;

      // 日期框、查询框里的内容都已生效，列表就是按它们取的：没生效时整批删除，删的会与看到的不同。
      const filtersApplied = () => !(dateInput.validity && dateInput.validity.badInput)
        && dateInput.value === managerState.dates[managerState.section]
        && search.value.trim() === managerState.queries[managerState.section];

      function updateButtons() {
        const { section, dates, busy } = managerState;
        const rowsLoaded = view.section === 'rows' && section === 'rows';
        deleteButton.disabled = busy || view.section !== section || view.loadingMore || !view.total || !filtersApplied();
        deleteButton.title = '删除所选日期、查询条件下的全部数据';
        exportButton.disabled = busy || !rowsLoaded;
        exportButton.title = section === 'files'
          ? '原始账单请用每行的【另存为】'
          : (dates.rows ? '导出所选日期的调拨单' : '日期已清空，导出全部调拨单');
        returnButton.disabled = busy;
        search.disabled = busy;
        dateInput.disabled = busy;
        clearDateButton.disabled = busy || (!dates[section] && !dateInput.validity?.badInput);
        dateInput.title = section === 'files' ? '按导入日期筛选' : '按生成日期筛选';
        modal.dialog.querySelectorAll('[data-file-action], [data-section]').forEach((button) => { button.disabled = busy; });
      }

      function setCount() {
        if (view.section !== managerState.section) {
          count.textContent = '';
          return;
        }
        const unit = view.section === 'files' ? '个文件' : '行';
        count.textContent = view.items.length < view.total
          ? `共 ${view.total} ${unit}，已显示 ${view.items.length} ${unit}`
          : `共 ${view.total} ${unit}`;
      }

      const emptyText = (section, query, date) => {
        if (query) return `没有符合条件的${SECTION_TITLES[section]}`;
        const verb = section === 'files' ? '导入的原始账单' : '生成的调拨单';
        return date ? `${date} 没有${verb}` : `还没有${verb}`;
      };

      const rowCells = (row) => [row.importedAt, row.fileName, ...row.values];
      const fileRowsHtml = (files) => files.map((file) => `
              <tr data-file-id="${escapeHtml(file.id)}">
                <td class="offline-allocation-file-name">${escapeHtml(file.fileName)}</td>
                <td class="offline-allocation-file-name">${escapeHtml(file.templateName)}</td>
                <td>${escapeHtml(file.importedAt)}</td>
                <td class="number">${escapeHtml(file.rowCount)}</td>
                <td class="offline-allocation-row-actions">
                  <button class="text-action" type="button" data-file-action="view">查看</button>
                  <button class="text-action" type="button" data-file-action="save">另存为</button>
                  <button class="text-action danger" type="button" data-file-action="delete">删除</button>
                </td>
              </tr>`).join('');
      const filesHtml = (files, message) => (files.length ? `
        <div class="table-wrapper offline-allocation-table-wrap" data-role="scroller">
          <table class="data-table offline-allocation-files-table">
            <thead><tr><th>文件名</th><th>模板</th><th>导入时间</th><th class="number">调拨单行数</th><th>操作</th></tr></thead>
            <tbody>${fileRowsHtml(files)}</tbody>
          </table>
        </div>
      ` : `<div class="offline-allocation-empty">${escapeHtml(message)}</div>`);

      // 读取一页，两栏统一成 { headers, items, total, revision }。
      async function readPage(section, offset) {
        const payload = { query: managerState.queries[section], date: managerState.dates[section], offset, limit: PAGE_SIZE };
        const page = await (section === 'rows' ? api.listRows(payload) : api.listSourceFiles(payload));
        if (!succeeded(page)) throw new Error(failureText(page, '读取失败'));
        return {
          headers: section === 'rows' ? ['生成时间', '来源文件', ...page.headers] : [],
          items: section === 'rows' ? page.rows : page.files,
          total: Number(page.total) || 0,
          // 原始账单：全部符合条件的账单生成的调拨单行数，不只这一页。
          rowTotal: Number(page.rowTotal) || 0,
          revision: page.revision
        };
      }

      // 每次取一页，滚到接近底部时续载。
      async function loadMore() {
        const { section } = view;
        if (view.loadingMore || !section || view.items.length >= view.total) return;
        const generation = renderGeneration;
        const version = renderVersion;
        view.loadingMore = true;
        updateButtons();
        try {
          const page = await readPage(section, view.items.length);
          if (!current(generation, version)) return;
          // 翻页途中数据有变化（另一处写入）时重新读取，不把两个版本拼在一起。
          if (page.revision !== view.revision) {
            render();
            return;
          }
          content.querySelector('tbody').insertAdjacentHTML('beforeend', section === 'rows'
            ? rowsHtml(view.headers, page.items.map(rowCells))
            : fileRowsHtml(page.items));
          view.items = view.items.concat(page.items);
          view.total = page.items.length ? page.total : view.items.length;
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

      async function render() {
        const generation = renderGeneration;
        if (!live(generation) || !modal.handle.isOpen()) return;
        const version = ++renderVersion;
        const { section } = managerState;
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
        view = emptyView();
        content.setAttribute('aria-busy', 'true');
        content.innerHTML = '<div class="offline-allocation-loading">正在读取…</div>';
        setCount();
        updateButtons();
        try {
          const page = await readPage(section, 0);
          if (!current(generation, version)) return;
          view = { ...view, ...page, section };
          content.innerHTML = section === 'rows'
            ? tableHtml(view.headers, view.items.map(rowCells), { emptyText: emptyText(section, query, date) })
            : filesHtml(view.items, emptyText(section, query, date));
          const scroller = content.querySelector('[data-role="scroller"]');
          if (scroller) {
            scroller.addEventListener('scroll', () => {
              // 换栏后旧表格上迟到的滚动事件不处理：那时 view 已经是另一栏的数据。
              if (!current(generation, version) || !scroller.isConnected) return;
              if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - SCROLL_MARGIN_PX) loadMore();
            });
          }
          content.setAttribute('aria-busy', 'false');
          setCount();
          updateButtons();
        } catch (error) {
          if (!current(generation, version)) return;
          content.setAttribute('aria-busy', 'false');
          content.innerHTML = `
        <div class="offline-allocation-load-error">
          <p>${escapeHtml(error.message || String(error))}</p>
          <button class="secondary-btn small" type="button" data-action="retry">重试</button>
        </div>
      `;
          content.querySelector('[data-action="retry"]').addEventListener('click', () => render());
        }
      }

      // 数据管理里的一次操作：期间不可关闭、不可切换。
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

      const viewFile = (file) => runManagerAction(async (generation) => {
        const preview = await track(api.previewSourceFile({ fileId: file.id }));
        if (!live(generation) || !modal.handle.isTop()) return;
        if (!succeeded(preview)) showMessage('无法查看', failureText(preview, '读取失败'), 'error');
        else openSourceFileView(preview);
      });

      const saveFile = (file) => runManagerAction(async (generation) => {
        const result = await track(api.saveSourceFile({ fileId: file.id }));
        if (!live(generation) || cancelled(result)) return;
        if (!succeeded(result)) showMessage('另存为失败', failureText(result, '保存未完成'), 'error');
        else showMessage('另存为完成', `已保存：${result.fileName}`, 'success');
      });

      const deleteFile = (file) => runManagerAction(async (generation) => {
        const { revision } = view;
        const agreed = await confirmDialog({
          title: '删除原始账单',
          message: `确认删除原始账单「${file.fileName}」？`,
          detailLines: [file.rowCount ? `由它生成的 ${file.rowCount} 行调拨单会一并删除。` : '它没有对应的调拨单。'],
          warning: '删除后不可恢复。',
          confirmText: '删除',
          danger: true
        });
        if (!live(generation) || !agreed) return;
        const result = await track(api.deleteSourceFile({ fileId: file.id, revision }));
        if (!live(generation)) return;
        if (!succeeded(result)) showMessage('删除失败', failureText(result, '删除未完成'), 'error');
        else {
          applyState(result.state);
          const summary = `已删除原始账单「${file.fileName}」，一并删除调拨单 ${result.rowCount} 行。`;
          if (result.fileRemains) showMessage('删除完成', `${summary}\n软件里存的账单文件暂时删不掉（可能正被其他程序打开），下次打开软件进入本模块时会再清理。`, 'warning');
          else showMessage('删除完成', summary, 'success');
        }
        await render();
      });

      // 【删除】：整批删除当前栏列出的全部数据（所选日期、查询条件下的，含还没滚动加载出来的）。
      //   条数与修订号一起带回去，主进程按同样的条件重新取一遍，对不上就整体拒绝。
      function deleteListed() {
        if (deleteButton.disabled) return null;
        const { section } = managerState;
        const date = managerState.dates[section];
        const query = managerState.queries[section];
        const { total, rowTotal, revision } = view;
        const isFiles = section === 'files';
        return runManagerAction(async (generation) => {
          const agreed = await confirmDialog({
            title: `删除${SECTION_TITLES[section]}`,
            message: isFiles ? `确认删除列出的 ${total} 份原始账单？` : `确认删除列出的 ${total} 行调拨单？`,
            detailLines: [
              `${isFiles ? '导入日期' : '生成日期'}：${date || '全部日期'}`,
              ...(query ? [`查询条件：${query}`] : []),
              isFiles
                ? (rowTotal ? `由它们生成的 ${rowTotal} 行调拨单会一并删除。` : '它们没有对应的调拨单。')
                : '原始账单保留，「调拨单行数」随之减少；重新导入同一份账单可以再次生成。'
            ],
            warning: '删除后不可恢复。',
            confirmText: '删除',
            danger: true,
            initialAction: 'cancel'
          });
          if (!live(generation) || !agreed) return;
          const result = await track(api.deleteData({ section, date, query, expectedCount: total, revision }));
          if (!live(generation)) return;
          if (!succeeded(result)) showMessage('删除失败', failureText(result, '删除未完成'), 'error');
          else {
            applyState(result.state);
            const summary = isFiles
              ? `已删除 ${result.fileCount} 份原始账单，一并删除调拨单 ${result.rowCount} 行。`
              : `已删除调拨单 ${result.rowCount} 行。`;
            if (result.remainingFiles) showMessage('删除完成', `${summary}\n软件里存的 ${result.remainingFiles} 个账单文件暂时删不掉（可能正被其他程序打开），下次打开软件进入本模块时会再清理。`, 'warning');
            else showMessage('删除完成', summary, 'success');
          }
          await render();
        });
      }

      // 日期框只删掉年、月、日中的一段时，值也是空串，但这不是【清空】：不能按全部日期去导出。
      function exportRows() {
        if (dateInput.validity && dateInput.validity.badInput) {
          showMessage('日期未填完整', '请把日期填完整；要导出全部日期的调拨单，请点【清空】', 'error');
          return null;
        }
        const date = managerState.dates.rows;
        return runManagerAction(async (generation) => {
          const result = await track(api.exportData({ section: 'rows', date }));
          if (!live(generation) || cancelled(result)) return;
          if (!succeeded(result)) showMessage('导出失败', failureText(result, '导出未完成'), 'error');
          else showMessage('导出完成', `已导出${date ? ` ${date} 的` : '全部'}调拨单 ${result.rowCount} 行：${result.fileName}`, 'success');
        });
      }

      content.addEventListener('click', (event) => {
        const button = event.target.closest('[data-file-action]');
        const file = button && view.items.find((item) => String(item.id) === button.closest('tr').dataset.fileId);
        if (!file) return;
        if (button.dataset.fileAction === 'view') viewFile(file);
        else if (button.dataset.fileAction === 'save') saveFile(file);
        else deleteFile(file);
      });
      // 查询词与日期一起生效：改日期时把还没到防抖时间的查询词带上。
      const applyFilters = (date = managerState.dates[managerState.section]) => {
        if (managerState.busy) return;
        if (searchTimer !== null) clearTimeout(searchTimer);
        searchTimer = null;
        const { section } = managerState;
        const query = search.value.trim();
        if (managerState.dates[section] === date && managerState.queries[section] === query) return;
        managerState.dates[section] = date;
        managerState.queries[section] = query;
        render();
      };
      modal.dialog.querySelectorAll('[data-section]').forEach((button) => {
        button.addEventListener('click', () => {
          if (managerState.busy || managerState.section === button.dataset.section) return;
          if (searchTimer !== null) clearTimeout(searchTimer);
          searchTimer = null;
          managerState.section = button.dataset.section;
          render();
        });
      });
      search.addEventListener('input', () => {
        if (searchTimer !== null) clearTimeout(searchTimer);
        searchTimer = setTimeout(applyFilters, SEARCH_DELAY_MS);
        updateButtons();
      });
      search.addEventListener('keydown', (event) => { if (event.key === 'Enter') applyFilters(); });
      // 填了一半的日期不生效（列表仍是上一个日期），等填完整或点【清空】。
      dateInput.addEventListener('change', () => {
        if (!(dateInput.validity && dateInput.validity.badInput)) applyFilters(dateInput.value);
      });
      clearDateButton.addEventListener('click', () => {
        if (managerState.busy) return;
        dateInput.value = '';
        applyFilters('');
        updateButtons();
      });
      // 填了一半时值不变、可能不触发 change：键盘编辑与离开时也刷新【清空】是否可用。
      ['input', 'keyup', 'blur'].forEach((type) => dateInput.addEventListener(type, updateButtons));
      deleteButton.addEventListener('click', deleteListed);
      exportButton.addEventListener('click', exportRows);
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
    bind(elements.exportBtn, handleExport);
    bind(elements.dataManagerBtn, () => openDataManager());
    bind(elements.importTemplateBtn, handleImportTemplate);
    bind(elements.manageTemplateBtn, handleManageTemplates);
    bind(elements.accountMappingBtn, handleAccountMappings);

    return Object.freeze({
      enter,
      leave,
      invalidate,
      dispose,
      commands: Object.freeze({
        import: handleImport, export: handleExport, importTemplate: handleImportTemplate,
        manageTemplates: handleManageTemplates, accountMappings: handleAccountMappings, openDataManager
      })
    });
  }

  const exports = Object.freeze({ createOfflineAllocationController });
  global.__offlineAllocationController = exports;
  if (typeof module !== 'undefined' && module.exports) module.exports = exports;
})(typeof window !== 'undefined' ? window : globalThis);
