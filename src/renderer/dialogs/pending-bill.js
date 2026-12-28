(function installPendingBillDialogs(global) {
  'use strict';

  // v3.2.35：映射关系管理 → 个性化映射设置「存在Pending账单」的【设置】与【Pending账单记录】
  //   （spec：changes/v3.2.35/feat/statement-pending-bill/spec.md §4）。
  //   设置只改映射弹窗里的草稿，随映射【保存】提交；校验以主进程 pending-bill.js validatePendingBillConfig 为准，这里先拦一遍。
  //   记录由主进程持有，这里只查询、查看、导出与标记已处理。
  const CONCAT_VALUE = '\u0000__CONCAT__';
  const CONCAT_LABEL = '需要拼接字段';
  const RULE_GROUPS = Object.freeze([
    Object.freeze({ key: 'pending', label: '过渡态' }),
    Object.freeze({ key: 'clear', label: '终态（仅消除）' }),
    Object.freeze({ key: 'reverse', label: '终态（生成反向账单）' })
  ]);
  const IDENTITY_TIPS = '用来认定几天内下载的账单里哪几行是同一笔，如流水号；状态变化时它的值不能变，所以不能选判定规则里用到的字段。一个字段认不准时选「需要拼接字段」，按所选顺序合并比较。';
  const RULES_TIPS = '同一规则内的条件需全部满足；满足任一规则即算这一状态。一行账单不能同时满足两种状态。都不满足的按普通账单生成。';
  const PAGE_SIZE = 200;
  const SEARCH_DELAY_MS = 250;
  const SECTIONS = Object.freeze({
    open: Object.freeze({ label: '未消除', headers: ['账单日期', '账户号', '币种', '收入', '支出', '识别值', '过渡态的值', '记录时间', '状态', '操作'] }),
    resolved: Object.freeze({ label: '已消除', headers: ['账单日期', '账户号', '币种', '收入', '支出', '识别值', '状态变化', '变更时间', '反向账单日期', '处理结果', '操作'] })
  });
  const NUMBER_HEADERS = Object.freeze(['收入', '支出']);
  const STATE_HEADERS = Object.freeze(['状态', '处理结果']);

  function createPendingBillDialogs({ api, modalBridge, ui }) {
    const { createOverlay, escapeHtml, createAlertDialog, createConfirmDialog, pushAlert } = ui;
    const { pushModal, registerModal, returnToModal } = modalBridge;
    const text = (value) => escapeHtml(value === null || value === undefined ? '' : value);
    // 内容可能含账号：只在弹窗显示，不写入活动日志
    const showLines = (overlay, lines) => pushAlert(overlay, () => createAlertDialog(lines.map(text).join('<br>'), { onConfirm: null, skipLogReport: true }));

    // kit：映射弹窗提供的共用部件（规则编辑器、字段引用的写法与显示），见 configuration.js pendingBillKit
    function createPendingBillSettingsDialog({ headers = [], featureFilters = [], initialConfig = null, kit, onDone, onCancel }) {
      const config = initialConfig && typeof initialConfig === 'object' ? initialConfig : {};
      const headerList = headers.map((header) => String(header ?? '')).filter(Boolean);
      const candidates = headerList.map((field) => ({ ref: field, name: kit.fieldLabel(headers, field) }))
        .concat(featureFilters.map((item) => ({ ref: kit.buildFeatureRef(item.id), name: kit.describeRef(kit.buildFeatureRef(item.id), featureFilters) })));
      const isKnown = (ref) => candidates.some((item) => item.ref === ref);
      const nameOf = (ref) => (isKnown(ref) || kit.isFeatureRef(ref) ? kit.describeRef(ref, featureFilters, headers) : `${ref}（已删除）`);
      const saved = Array.isArray(config.identityFields) ? config.identityFields.map((ref) => String(ref ?? '')).filter(Boolean) : [];
      let singleField = saved.length === 1 ? saved[0] : '';
      let concatFields = saved.length > 1 ? saved.slice() : [];

      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card scenario-config-card row-filter-rules-card pending-bill-settings-card';
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">Pending账单设置</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="dialog-body scenario-config-body">
          <div class="scenario-config-row scenario-config-row-multi pending-bill-identity-row">
            <span class="scenario-config-label">识别字段${kit.labelTipsHtml(IDENTITY_TIPS)}</span>
            <div class="pending-bill-identity-editor">
              <select class="mapping-select" data-role="identity" aria-label="识别字段"></select>
              <div class="concat-field-picker" hidden>
                <button class="concat-picker-trigger secondary-btn small" type="button">选择字段</button>
                <div class="concat-picker-panel" hidden></div>
                <div class="concat-preview-wrapper">
                  <span class="concat-order-label">当前拼接顺序：</span>
                  <span class="concat-preview" title=""></span>
                </div>
              </div>
            </div>
          </div>
          <div class="scenario-config-row scenario-config-row-multi">
            <span class="scenario-config-label">判定规则${kit.labelTipsHtml(RULES_TIPS)}</span>
            <div class="scenario-config-multi-wrap pending-bill-rule-groups">
              ${RULE_GROUPS.map(({ key, label }) => `
                <section class="pending-bill-rule-group" data-rule-group="${key}">
                  <h4>${label}</h4>
                  <div class="scenario-config-multi-rows" data-multi="rules"></div>
                  <button class="text-action small" type="button" data-action="add-rule">+ 新增规则</button>
                </section>
              `).join('')}
            </div>
          </div>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="save">保存</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>
      `;
      kit.bindFloatingTips({ overlay, root: dialog, scroller: dialog.querySelector('.scenario-config-body') });

      const identitySelect = dialog.querySelector('[data-role="identity"]');
      const picker = dialog.querySelector('.concat-field-picker');
      const panel = dialog.querySelector('.concat-picker-panel');
      const preview = dialog.querySelector('.concat-preview');

      // 特征值引用以 NUL 开头，不能写进 HTML：选项逐个用 DOM 建
      function renderIdentityOptions() {
        const option = (value, label) => {
          const element = document.createElement('option');
          element.value = value;
          element.textContent = label;
          return element;
        };
        const group = (label, items) => {
          const element = document.createElement('optgroup');
          element.label = label;
          element.append(...items.map((item) => option(item.ref, item.name)));
          return element;
        };
        const features = candidates.filter((item) => kit.isFeatureRef(item.ref));
        const fields = candidates.filter((item) => !kit.isFeatureRef(item.ref));
        identitySelect.replaceChildren(option('', '请选择字段'), option(CONCAT_VALUE, CONCAT_LABEL));
        if (features.length) identitySelect.append(group('源字段', fields), group('特征值', features));
        else identitySelect.append(...fields.map((item) => option(item.ref, item.name)));
        if (singleField && !isKnown(singleField)) identitySelect.append(option(singleField, nameOf(singleField)));
        identitySelect.value = concatFields.length ? CONCAT_VALUE : singleField;
      }

      function renderPicker() {
        const concat = identitySelect.value === CONCAT_VALUE;
        picker.hidden = !concat;
        if (!concat) panel.hidden = true;
        identitySelect.classList.toggle('is-stale', Boolean(!concat && identitySelect.value && !isKnown(identitySelect.value)));
        const order = concatFields.map(nameOf).join(' ');
        preview.textContent = order.length > 120 ? `${order.slice(0, 120)}......` : order;
        preview.title = order;
        panel.replaceChildren(...candidates.map((item) => item.ref)
          .concat(concatFields.filter((ref) => !isKnown(ref)))
          .map((ref) => {
            const element = document.createElement('label');
            element.className = isKnown(ref) ? 'concat-picker-option' : 'concat-picker-option is-stale';
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            const position = concatFields.indexOf(ref);
            checkbox.checked = position >= 0;
            checkbox.addEventListener('change', () => {
              concatFields = checkbox.checked ? concatFields.concat(ref) : concatFields.filter((item) => item !== ref);
              const { scrollTop } = panel;
              renderPicker();
              panel.scrollTop = scrollTop;
            });
            const index = document.createElement('span');
            index.className = 'concat-picker-index';
            index.textContent = position >= 0 ? `${position + 1}.` : '';
            const name = document.createElement('span');
            name.textContent = nameOf(ref);
            element.append(checkbox, index, name);
            return element;
          }));
      }

      identitySelect.addEventListener('change', () => {
        if (identitySelect.value !== CONCAT_VALUE) singleField = identitySelect.value;
        renderPicker();
      });
      dialog.querySelector('.concat-picker-trigger').addEventListener('click', () => { panel.hidden = !panel.hidden; });
      dialog.addEventListener('mousedown', (event) => {
        if (!event.target.closest('.concat-field-picker')) panel.hidden = true;
      });

      const editors = new Map(RULE_GROUPS.map(({ key }) => {
        const section = dialog.querySelector(`[data-rule-group="${key}"]`);
        const editor = kit.createRowFilterRuleEditor({
          container: section.querySelector('[data-multi="rules"]'), headers, featureFilters, initialRules: config.rules && config.rules[key]
        });
        section.querySelector('[data-action="add-rule"]').addEventListener('click', editor.addRule);
        return [key, editor];
      }));

      function collectConfig() {
        const errors = [];
        const concat = identitySelect.value === CONCAT_VALUE;
        const identityFields = concat ? concatFields.slice() : [identitySelect.value].filter(Boolean);
        if (!identityFields.length) errors.push(concat ? '识别字段：请选择要拼接的字段' : '请选择识别字段');
        const rules = {};
        RULE_GROUPS.forEach(({ key, label }) => {
          const draft = editors.get(key).collect();
          rules[key] = draft.rules;
          draft.errors.forEach((message) => errors.push(`${label}：${message}`));
        });
        if (!rules.pending.length) errors.push('请设置「过渡态」的判定规则');
        if (!rules.clear.length && !rules.reverse.length) errors.push('请至少设置一种终态的判定规则');
        // 识别字段与判定规则里的字段不能用到同一个源字段
        const ruleRefs = Object.values(rules).flat().flatMap((rule) => rule.conditions)
          .flatMap((condition) => [condition.field].concat(kit.isFieldCompareOp(condition.op) ? condition.value : []));
        const sourceOf = (ref) => kit.sourceFieldOf(ref, featureFilters);
        const overlapped = identityFields.filter((ref) => ruleRefs.some((ruleRef) => ruleRef && sourceOf(ruleRef) === sourceOf(ref)));
        overlapped.forEach((ref) => errors.push(`识别字段「${nameOf(ref)}」也用在了判定规则里：状态变化时识别字段的值不能变，请改选其他字段`));
        return { config: { identityFields, rules }, errors };
      }

      dialog.querySelector('[data-action="save"]').addEventListener('click', () => {
        const { config: next, errors } = collectConfig();
        if (errors.length) showLines(overlay, errors);
        else onDone(next);
      });
      dialog.querySelector('[data-action="cancel"]').addEventListener('click', () => onCancel());
      dialog.querySelector('.icon-close').addEventListener('click', () => onCancel());

      renderIdentityOptions();
      renderPicker();
      overlay.appendChild(dialog);
      return overlay;
    }

    // 过渡态与终态两份明细按原始账单字段并排
    function createPendingBillDetailDialog({ record, fields, pendingRow, finalRow, onClose }) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card amazon-inbounds-view-card pending-bill-detail-card';
      const valueOf = (row, field) => (row && row[field] !== undefined && row[field] !== null ? String(row[field]) : '');
      const summary = [record.stateText, record.note, record.reversalDate ? `反向账单日期 ${record.reversalDate}` : ''].filter(Boolean).join('；');
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">Pending账单详情</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="dialog-body amazon-inbounds-dialog-body amazon-inbounds-view-body">
          <p class="amazon-inbounds-view-note">${text(summary)}</p>
          <div class="table-wrapper amazon-inbounds-table-wrap">
            <table class="data-table pending-bill-detail-table">
              <thead><tr>
                <th>字段</th>
                <th>过渡态${pendingRow ? `<small>${text(record.recordedAtText)}</small>` : ''}</th>
                <th>终态${finalRow ? `<small>${text(record.resolvedAtText || '')}</small>` : ''}</th>
              </tr></thead>
              <tbody>${fields.map((field) => {
                const changed = Boolean(pendingRow && finalRow) && valueOf(pendingRow, field) !== valueOf(finalRow, field);
                return `<tr${changed ? ' class="is-changed"' : ''}>
                  <td>${text(field)}</td>
                  <td>${pendingRow ? text(valueOf(pendingRow, field)) : '—'}</td>
                  <td>${finalRow ? text(valueOf(finalRow, field)) : '—'}</td>
                </tr>`;
              }).join('')}</tbody>
            </table>
          </div>
        </div>
        <div class="dialog-actions right">
          <button class="secondary-btn small" type="button" data-action="return">返回</button>
        </div>
      `;
      dialog.querySelector('[data-action="return"]').addEventListener('click', () => onClose());
      dialog.querySelector('.icon-close').addEventListener('click', () => onClose());
      overlay.appendChild(dialog);
      return overlay;
    }

    function createPendingBillRecordsDialog({ templateId, onClose }) {
      const state = { section: 'open', queries: { open: '', resolved: '' }, dates: { open: '', resolved: '' }, busy: false };
      let view = { section: '', rows: [], total: 0, loadingMore: false };
      let renderVersion = 0;
      let searchTimer = null;
      let disposed = false;

      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card amazon-inbounds-manager-card pending-bill-records-card';
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">Pending账单记录</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="amazon-inbounds-manager-layout">
          <nav class="amazon-inbounds-manager-nav" aria-label="记录分类">
            ${Object.entries(SECTIONS).map(([key, { label }]) => `<button class="amazon-inbounds-nav-item" type="button" data-section="${key}">${label}</button>`).join('')}
          </nav>
          <section class="amazon-inbounds-manager-pane">
            <div class="amazon-inbounds-manager-toolbar">
              <h3 data-role="title"></h3>
              <div class="amazon-inbounds-manager-tools">
                <span class="amazon-inbounds-count" data-role="count"></span>
                <div class="amazon-inbounds-date-field">
                  <input class="amazon-inbounds-date" type="date" data-field="date" min="1900-01-01" max="9999-12-31" aria-label="账单日期" title="按账单日期筛选" />
                  <button class="secondary-btn small amazon-inbounds-date-clear" type="button" data-action="clear-date">清空</button>
                </div>
                <input class="amazon-inbounds-search" type="search" data-field="search" placeholder="查询账户号或识别值" aria-label="查询" autocomplete="off" spellcheck="false" />
              </div>
            </div>
            <div class="amazon-inbounds-manager-content" data-role="content" aria-busy="true"></div>
          </section>
        </div>
        <div class="dialog-actions amazon-inbounds-manager-footer">
          <div class="amazon-inbounds-footer-spacer"></div>
          <button class="secondary-btn small" type="button" data-action="export" disabled>导出</button>
          <button class="secondary-btn small" type="button" data-action="return">返回</button>
        </div>
      `;
      registerModal(overlay, {
        canClose: () => !state.busy,
        onDispose: () => {
          disposed = true;
          clearTimeout(searchTimer);
        }
      });

      const content = dialog.querySelector('[data-role="content"]');
      const count = dialog.querySelector('[data-role="count"]');
      const search = dialog.querySelector('[data-field="search"]');
      const dateInput = dialog.querySelector('[data-field="date"]');
      const clearDateButton = dialog.querySelector('[data-action="clear-date"]');
      const exportButton = dialog.querySelector('[data-action="export"]');
      const returnButton = dialog.querySelector('[data-action="return"]');
      const current = (version) => !disposed && version === renderVersion;
      const filter = () => ({ templateId, status: state.section, date: state.dates[state.section], query: state.queries[state.section] });
      const assertSuccess = (result, fallback) => {
        if (!result || result.status !== 'success') throw new Error((result && result.message) || fallback);
        return result;
      };

      function sync() {
        const loaded = view.section === state.section;
        exportButton.disabled = state.busy || !loaded || view.total === 0;
        returnButton.disabled = state.busy;
        search.disabled = state.busy;
        dateInput.disabled = state.busy;
        clearDateButton.disabled = state.busy || (!state.dates[state.section] && !dateInput.validity?.badInput);
        if (!loaded) count.textContent = '';
        else count.textContent = view.rows.length < view.total ? `共 ${view.total} 条，已显示 ${view.rows.length} 条` : `共 ${view.total} 条`;
      }

      function rowHtml(section, row) {
        const change = [row.pendingStateText, row.finalStateText].filter(Boolean).join(' → ');
        const cells = {
          账单日期: text(row.billDate), 账户号: text(row.merchantId), 币种: text(row.currency), 收入: text(row.creditAmount), 支出: text(row.debitAmount),
          识别值: `<span class="pending-bill-identity" title="${text(row.identityLabel)}">${text(row.identityLabel)}</span>`,
          过渡态的值: text(row.pendingStateText), 状态变化: text(change), 记录时间: text(row.recordedAtText), 变更时间: text(row.resolvedAtText),
          反向账单日期: text(row.reversalDate),
          状态: `<span class="amazon-inbounds-state" data-state="${row.stateKey === 'review' ? 'pending' : ''}" title="${text(row.note)}">${text(row.stateText)}</span>`,
          处理结果: `<span class="amazon-inbounds-state" data-state="${['cleared', 'reversed'].includes(row.stateKey) ? 'linked' : ''}" title="${text(row.note)}">${text(row.stateText)}</span>`,
          操作: `<button class="text-action" type="button" data-row-action="view">查看</button>${section === 'open' ? '<button class="text-action" type="button" data-row-action="handle">标记已处理</button>' : ''}`
        };
        return `<tr data-record-id="${text(row.id)}">${SECTIONS[section].headers.map((header) => `<td${cellClass(header)}>${cells[header]}</td>`).join('')}</tr>`;
      }

      function cellClass(header) {
        if (NUMBER_HEADERS.includes(header)) return ' class="number"';
        if (STATE_HEADERS.includes(header)) return ' class="pending-bill-state-cell"';
        return header === '操作' ? ' class="amazon-inbounds-row-actions"' : '';
      }

      function emptyText() {
        const { query, date } = filter();
        if (query) return '没有符合条件的记录';
        return date ? `${date} 没有${SECTIONS[state.section].label}的记录` : `没有${SECTIONS[state.section].label}的记录`;
      }

      async function loadMore(version) {
        if (view.loadingMore || view.rows.length >= view.total) return;
        const section = view.section;
        view.loadingMore = true;
        try {
          const page = assertSuccess(await api.list({ ...filter(), offset: view.rows.length, limit: PAGE_SIZE }), '读取失败');
          if (!current(version)) return;
          content.querySelector('tbody').insertAdjacentHTML('beforeend', page.rows.map((row) => rowHtml(section, row)).join(''));
          view.rows = view.rows.concat(page.rows);
          view.total = page.rows.length ? page.total : view.rows.length;
          sync();
        } catch (error) {
          if (current(version)) count.textContent = `续载失败：${error.message || error}`;
        } finally {
          if (current(version)) view.loadingMore = false;
        }
      }

      async function render() {
        if (disposed) return;
        const version = ++renderVersion;
        const { section } = state;
        dialog.querySelectorAll('[data-section]').forEach((button) => {
          const selected = button.dataset.section === section;
          button.classList.toggle('active', selected);
          button.setAttribute('aria-current', selected ? 'page' : 'false');
        });
        dialog.querySelector('[data-role="title"]').textContent = SECTIONS[section].label;
        if (search.value.trim() !== state.queries[section]) search.value = state.queries[section];
        if (dateInput.value !== state.dates[section] || dateInput.validity?.badInput) dateInput.value = state.dates[section];
        view = { section: '', rows: [], total: 0, loadingMore: false };
        content.setAttribute('aria-busy', 'true');
        content.innerHTML = '<div class="amazon-inbounds-loading">正在读取…</div>';
        sync();
        try {
          const page = assertSuccess(await api.list({ ...filter(), offset: 0, limit: PAGE_SIZE }), '读取失败');
          if (!current(version)) return;
          view = { section, rows: page.rows, total: page.total, loadingMore: false };
          content.innerHTML = page.rows.length ? `
            <div class="table-wrapper amazon-inbounds-table-wrap" data-role="scroller">
              <table class="data-table amazon-inbounds-table pending-bill-records-table">
                <thead><tr>${SECTIONS[section].headers.map((header) => `<th${cellClass(header)}>${header}</th>`).join('')}</tr></thead>
                <tbody>${page.rows.map((row) => rowHtml(section, row)).join('')}</tbody>
              </table>
            </div>` : `<div class="amazon-inbounds-empty">${text(emptyText())}</div>`;
          const scroller = content.querySelector('[data-role="scroller"]');
          if (scroller) {
            scroller.addEventListener('scroll', () => {
              if (current(version) && scroller.isConnected && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 240) loadMore(version);
            });
          }
        } catch (error) {
          if (!current(version)) return;
          content.innerHTML = `<div class="amazon-inbounds-load-error"><p>${text(error.message || error)}</p><button class="secondary-btn small" type="button" data-action="retry">重试</button></div>`;
          content.querySelector('[data-action="retry"]').addEventListener('click', render);
        }
        content.setAttribute('aria-busy', 'false');
        sync();
      }

      // 导出、标记已处理期间不可关闭、不可切换
      async function run(task) {
        if (state.busy || disposed) return;
        state.busy = true;
        sync();
        let message = '';
        try {
          message = await task();
        } catch (error) {
          message = error && error.message ? error.message : String(error);
        } finally {
          state.busy = false;
          if (!disposed) sync();
        }
        if (message && !disposed) showLines(overlay, [message]);
      }

      async function viewRecord(row) {
        const version = renderVersion;
        try {
          const detail = assertSuccess(await api.get({ id: row.id }), '读取失败');
          if (current(version)) pushModal(overlay, () => createPendingBillDetailDialog({ ...detail, onClose: () => returnToModal(overlay) }));
        } catch (error) {
          if (current(version)) showLines(overlay, [error.message || String(error)]);
        }
      }

      function markHandled(row) {
        pushModal(overlay, () => createConfirmDialog({
          message: `确认把 ${text(row.billDate)} 的这笔账单（${text(row.identityLabel)}）标记为已处理？<br>标记后不再跟踪它的状态，之后变成终态也不会生成反向明细，且不能撤销。`,
          confirmText: '标记已处理',
          cancelText: '取消',
          onConfirm: () => {
            returnToModal(overlay);
            return run(async () => {
              const result = await api.markHandled({ id: row.id, updatedAt: row.updatedAt });
              render();
              return result && result.status === 'success' ? '' : (result && result.message) || '标记未完成';
            });
          }
        }));
      }

      content.addEventListener('click', (event) => {
        const button = event.target.closest('[data-row-action]');
        const row = button && view.rows.find((item) => String(item.id) === button.closest('tr').dataset.recordId);
        if (!row || state.busy) return;
        if (button.dataset.rowAction === 'view') viewRecord(row);
        else markHandled(row);
      });
      dialog.querySelectorAll('[data-section]').forEach((button) => button.addEventListener('click', () => {
        if (state.busy || state.section === button.dataset.section) return;
        clearTimeout(searchTimer);
        state.section = button.dataset.section;
        render();
      }));
      const applyFilter = ({ date = state.dates[state.section] } = {}) => {
        clearTimeout(searchTimer);
        const query = search.value.trim();
        if (state.busy || (state.dates[state.section] === date && state.queries[state.section] === query)) return;
        state.dates[state.section] = date;
        state.queries[state.section] = query;
        render();
      };
      search.addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(applyFilter, SEARCH_DELAY_MS);
      });
      search.addEventListener('keydown', (event) => { if (event.key === 'Enter') applyFilter(); });
      // 日期填了一半时值是空串，不当作【清空】，等填完整再生效
      dateInput.addEventListener('change', () => { if (!dateInput.validity?.badInput) applyFilter({ date: dateInput.value }); });
      ['input', 'keyup', 'blur'].forEach((type) => dateInput.addEventListener(type, sync));
      clearDateButton.addEventListener('click', () => {
        dateInput.value = '';
        applyFilter({ date: '' });
        sync();
      });
      exportButton.addEventListener('click', () => {
        if (dateInput.validity?.badInput) {
          showLines(overlay, ['请把日期填完整；要导出全部日期的记录，请点【清空】']);
          return;
        }
        // 刚输入、还没有生效的查询先生效，导出的就是输入框里写的范围
        applyFilter();
        run(async () => {
          const result = await api.exportRecords(filter());
          if (result && result.status === 'cancelled') return '';
          return `已导出 ${assertSuccess(result, '导出未完成').rowCount} 条${SECTIONS[state.section].label}记录`;
        });
      });
      const close = () => { if (!state.busy) onClose(); };
      returnButton.addEventListener('click', close);
      dialog.querySelector('.icon-close').addEventListener('click', close);

      overlay.appendChild(dialog);
      render();
      return overlay;
    }

    return Object.freeze({ createPendingBillSettingsDialog, createPendingBillRecordsDialog });
  }

  global.__pendingBillDialogs = Object.freeze({ createPendingBillDialogs });
})(window);
