(function initBalanceManagementDialogs(global) {
  'use strict';

  // 设置 → 余额管理（v3.2.24，spec：changes/v3.2.24/feat/balance-check/spec.md §3.2）：按渠道 / 普通模板查看余额，
  //   只能修改余额、删除单条记录；左下角【余额附加值】按所选渠道 / 模板维护附加值。
  //   - 视图由设置弹窗挂载到自己的 pane，渠道与模板列表、余额、附加值都直接向 Main 读取，不依赖网银账单面板的状态。
  //   - 只把 { kind, id } 交给 Main，可见范围与写入核对都在 Main（规则见 changes/v3.2.16/feat/balance-seed-management/spec.md）；
  //     切换选项时按请求代次丢弃迟到的列表，写入期间锁定本页控件，结果为 conflict（期间被生成、补录或另一次修改改过）时
  //     提示并重新读取。
  const PAGE_LIMIT = 200;

  function errorText(error, fallback) {
    if (error && typeof error === 'object' && error.message) return String(error.message);
    const text = String(error || '').trim();
    return text || fallback;
  }

  function rowKey(record) {
    return [record.merchantId, record.currency, record.billDate].join('\u0001');
  }

  // 渠道在前、普通模板在后；模板带着渠道归属而渠道列表里没有时（列表读取先后不一致）按模板上的渠道补一项。
  function buildOwnerOptions(templates, channels) {
    const channelList = (Array.isArray(channels) ? channels : []).slice();
    const templateList = Array.isArray(templates) ? templates : [];
    const knownChannelIds = new Set(channelList.map((channel) => Number(channel.id)));
    templateList.forEach((template) => {
      const channelId = Number(template.channelId || 0);
      if (channelId && !knownChannelIds.has(channelId)) {
        knownChannelIds.add(channelId);
        channelList.push({ id: channelId, name: template.channelName || '' });
      }
    });
    return {
      channels: channelList.map((channel) => ({
        key: `channel:${Number(channel.id)}`,
        // label 只用于显示（含共用地区），读写余额附加值用 name
        name: channel.name,
        label: channel.displayName || channel.name,
        owner: { kind: 'channel', id: Number(channel.id) },
        templateIds: templateList.filter((template) => Number(template.channelId || 0) === Number(channel.id))
          .map((template) => Number(template.id))
      })),
      templates: templateList.filter((template) => !template.channelId).map((template) => ({
        key: `template:${Number(template.id)}`,
        name: template.name,
        label: template.displayName || template.name,
        owner: { kind: 'template', id: Number(template.id) },
        templateIds: [Number(template.id)]
      }))
    };
  }

  // 余额附加值的账号候选：所选渠道全部子模板（或所选模板）维护的大账号，加上本页已有余额记录的账号与币种。
  function mergeAddonAccounts(bigAccountGroups, records) {
    const byMerchant = new Map();
    const add = (merchantId, currency) => {
      const id = String(merchantId || '').trim();
      if (!id) return;
      if (!byMerchant.has(id)) byMerchant.set(id, new Set());
      const code = String(currency || '').trim();
      if (code) byMerchant.get(id).add(code);
    };
    (Array.isArray(bigAccountGroups) ? bigAccountGroups : []).forEach((item) => {
      const currencies = Array.isArray(item && item.currencies) ? item.currencies : [];
      if (!currencies.length) add(item && item.merchantId, '');
      currencies.forEach((currency) => add(item && item.merchantId, currency));
    });
    (Array.isArray(records) ? records : []).forEach((record) => add(record.merchantId, record.currency));
    return Array.from(byMerchant.entries())
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([merchantId, currencySet]) => {
        const currencies = Array.from(currencySet).sort((left, right) => left.localeCompare(right));
        return { merchantId, currencies, isMultiCurrency: currencies.length > 1 };
      });
  }

  function createBalanceManagementDialogs({ api, modalBridge, ui }) {
    const { createConfirmDialog, createAlertDialog } = ui;
    const escapeHtml = (value) => ui.escapeHtml(value === null || value === undefined ? '' : value);

    function createOverlay() {
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay';
      return overlay;
    }

    // 子弹窗写入的共同生命周期：同步锁定一次提交，写入期间不可关闭；界面返回绑定原句柄。
    function createDialogWriteScope(overlay, dialog) {
      let busy = false;
      let disabledBefore = [];
      modalBridge.registerModal(overlay, { canClose: () => !busy });
      return {
        begin() {
          const handle = modalBridge.host.getHandle(overlay);
          if (busy || !handle?.isTop()) return null;
          busy = true;
          disabledBefore = Array.from(dialog.querySelectorAll('button, input, select, textarea')).map((element) => [element, element.disabled]);
          disabledBefore.forEach(([element]) => { element.disabled = true; });
          return handle;
        },
        finish(handle) {
          busy = false;
          if (handle?.isOpen()) disabledBefore.forEach(([element, disabled]) => { element.disabled = disabled; });
          disabledBefore = [];
        },
        isCurrent: (handle) => Boolean(handle?.isOpen() && handle.isTop())
      };
    }

    // 余额附加值：按归属名（渠道名 / 普通模板名）整份保存。校验提示显示在弹窗内，不写到网银账单面板的状态框。
    function createBalanceAddonManagerDialog({ templateName, bigAccounts }) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card manager-card balance-addon-card';
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">余额附加值</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="template-center-feedback balance-addon-feedback" data-role="balance-addon-feedback" role="alert" hidden></div>
        <div class="table-wrapper">
          <table class="data-table">
            <thead>
              <tr>
                <th>大账号</th>
                <th>币种</th>
                <th>日期</th>
                <th>余额附加值</th>
                <th>备注</th>
              </tr>
            </thead>
            <tbody></tbody>
          </table>
        </div>
        <div class="dialog-actions split">
          <button class="secondary-btn small" type="button" data-action="add-row">新增</button>
          <button class="primary-btn small" type="button" data-action="done">完成</button>
        </div>
      `;

      const tbody = dialog.querySelector('tbody');
      const feedbackEl = dialog.querySelector('[data-role="balance-addon-feedback"]');
      const groupedBigAccounts = bigAccounts || [];

      function showFeedback(message) {
        const text = String(message || '').trim();
        feedbackEl.hidden = !text;
        feedbackEl.dataset.tone = 'error';
        feedbackEl.textContent = text;
      }

      function createAddonRow(record = {}) {
        const row = document.createElement('tr');
        row.innerHTML = `
          <td>
            <select class="mapping-select balance-addon-merchant-select">
              <option value=""></option>
              ${groupedBigAccounts.map((item) => `<option value="${escapeHtml(item.merchantId)}">${escapeHtml(item.merchantId)}</option>`).join('')}
            </select>
          </td>
          <td>
            <select class="mapping-select balance-addon-currency-select">
              <option value=""></option>
            </select>
          </td>
          <td><input class="mapping-text-input balance-addon-date-input" type="text" value="" /></td>
          <td><input class="mapping-text-input balance-addon-value-input" type="text" spellcheck="false" value="" /></td>
          <td>
            <div class="balance-addon-remark-cell">
              <input class="mapping-text-input balance-addon-remark-input" type="text" spellcheck="false" value="" />
              <button class="text-action danger" type="button" data-action="delete-row">删除</button>
            </div>
          </td>
        `;

        const merchantSelect = row.querySelector('.balance-addon-merchant-select');
        const currencySelect = row.querySelector('.balance-addon-currency-select');
        const dateInput = row.querySelector('.balance-addon-date-input');
        const valueInput = row.querySelector('.balance-addon-value-input');
        const remarkInput = row.querySelector('.balance-addon-remark-input');

        if (record.merchantId && !Array.from(merchantSelect.options).some((opt) => opt.value === record.merchantId)) {
          const extraOpt = document.createElement('option');
          extraOpt.value = record.merchantId;
          extraOpt.textContent = record.merchantId;
          merchantSelect.appendChild(extraOpt);
        }

        function syncCurrencyOptions() {
          const selectedAccount = groupedBigAccounts.find((item) => item.merchantId === merchantSelect.value);
          currencySelect.innerHTML = '<option value=""></option>';
          currencySelect.disabled = false;
          if (selectedAccount) {
            selectedAccount.currencies.forEach((currency) => {
              const opt = document.createElement('option');
              opt.value = currency;
              opt.textContent = currency;
              currencySelect.appendChild(opt);
            });
            if (!selectedAccount.isMultiCurrency && selectedAccount.currencies.length === 1) {
              currencySelect.value = selectedAccount.currencies[0];
              currencySelect.disabled = true;
            }
          }
        }

        merchantSelect.addEventListener('change', syncCurrencyOptions);
        dateInput.addEventListener('focus', () => {
          if (dateInput.type !== 'date') dateInput.type = 'date';
          dateInput.showPicker?.();
        });
        dateInput.addEventListener('blur', () => {
          if (!dateInput.value) dateInput.type = 'text';
        });
        row.querySelector('[data-action="delete-row"]').addEventListener('click', () => {
          row.remove();
        });

        if (record.merchantId) {
          merchantSelect.value = record.merchantId;
          syncCurrencyOptions();
          if (record.currency) {
            if (!Array.from(currencySelect.options).some((opt) => opt.value === record.currency)) {
              const extraCurrOpt = document.createElement('option');
              extraCurrOpt.value = record.currency;
              extraCurrOpt.textContent = record.currency;
              currencySelect.appendChild(extraCurrOpt);
            }
            currencySelect.value = record.currency;
          }
        }
        if (record.effectiveDate) {
          dateInput.value = record.effectiveDate;
          dateInput.type = 'date';
        }
        if (record.adjustmentValue !== undefined && record.adjustmentValue !== null) {
          valueInput.value = String(record.adjustmentValue);
        }
        if (record.remark) remarkInput.value = record.remark;

        return row;
      }

      const writeScope = createDialogWriteScope(overlay, dialog);
      dialog.querySelector('.icon-close').addEventListener('click', () => {
        modalBridge.closeModal(overlay, { status: 'cancelled', reason: 'cancel' });
      });
      dialog.querySelector('[data-action="add-row"]').addEventListener('click', () => {
        tbody.appendChild(createAddonRow());
      });
      dialog.querySelector('[data-action="done"]').addEventListener('click', async () => {
        const records = Array.from(tbody.querySelectorAll('tr')).map((row) => ({
          merchantId: row.querySelector('.balance-addon-merchant-select')?.value?.trim() || '',
          currency: row.querySelector('.balance-addon-currency-select')?.value?.trim() || '',
          effectiveDate: row.querySelector('.balance-addon-date-input')?.value?.trim() || '',
          adjustmentValue: row.querySelector('.balance-addon-value-input')?.value?.trim() || '',
          remark: row.querySelector('.balance-addon-remark-input')?.value?.trim() || ''
        })).filter((r) => r.merchantId || r.effectiveDate || r.adjustmentValue);

        for (let i = 0; i < records.length; i++) {
          const r = records[i];
          if (!r.merchantId) {
            showFeedback(`第 ${i + 1} 行：请选择大账号`);
            return;
          }
          if (!r.currency) {
            showFeedback(`第 ${i + 1} 行：请选择币种`);
            return;
          }
          if (!r.effectiveDate) {
            showFeedback(`第 ${i + 1} 行：请填写日期`);
            return;
          }
          if (!r.adjustmentValue || isNaN(Number(r.adjustmentValue))) {
            showFeedback(`第 ${i + 1} 行：余额附加值必须是有效数字`);
            return;
          }
        }
        showFeedback('');

        const handle = writeScope.begin();
        if (!handle) return;
        let result;
        try {
          result = await api.balanceAdjustment.save({ templateName, records });
        } catch (error) {
          result = { status: 'error', message: errorText(error, '保存余额附加值失败') };
        } finally { writeScope.finish(handle); }
        if (!writeScope.isCurrent(handle)) return;
        if (result.status === 'success') {
          modalBridge.closeModal(overlay, { status: 'submitted', value: result });
          return;
        }
        showFeedback(result.message || '保存余额附加值失败');
      });

      // 列表读到之前【新增】【完成】不可用：保存按「本渠道的全部记录」整体替换，列表未到时保存会提交空列表、清空该渠道
      //   已有的附加值（release/v3.2.24 Codex 审查第 1 轮 P1）；读取失败时保持不可用
      const editButtons = dialog.querySelectorAll('[data-action="add-row"], [data-action="done"]');
      const setEditable = (editable) => editButtons.forEach((button) => { button.disabled = !editable; });
      setEditable(false);
      modalBridge.registerModal(overlay, { onMount: (handle) => api.balanceAdjustment.list(templateName).then((result) => {
        if (!handle.isOpen()) return;
        // 附加值文件里有读不出来的内容：不显示、不允许保存（页面只显示读得出来的记录，保存会把其余内容覆盖掉）
        if (!result || result.status === 'error') {
          showFeedback((result && result.message) || '读取余额附加值失败');
          return;
        }
        const adjustments = result.adjustments || [];
        if (adjustments.length) {
          adjustments.forEach((record) => tbody.appendChild(createAddonRow(record)));
        } else {
          tbody.appendChild(createAddonRow());
        }
        setEditable(true);
      }).catch((error) => {
        if (handle.isOpen()) showFeedback(errorText(error, '读取余额附加值失败'));
      }) });

      overlay.appendChild(dialog);
      return overlay;
    }

    // v3.2.25【导入余额】确认弹窗：列出文件里的余额（渠道、账期、账户号、币种、余额）与导入后的变化；v3.2.31 起不限所选渠道，
    //   用户确认后整批写入。「新增」「替换」行可逐行取消；「相同」行不导入。写入的值取自 Main 预检时读到的文件，
    //   这里只带回 token 与勾选的行号。onImported：写入成功、弹窗关闭后由余额管理页刷新列表。
    const IMPORT_BLOCKED_PREVIEW_LIMIT = 50;
    const IMPORT_ROW_NUMBER_LIMIT = 10;
    function createBalanceImportConfirmDialog({ preview, onImported }) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card manager-card balance-import-card';
      const rows = Array.isArray(preview.rows) ? preview.rows : [];
      const blocked = Array.isArray(preview.blocked) ? preview.blocked : [];
      const selectable = rows.filter((row) => row.status !== 'same');
      const statusText = (row) => {
        if (row.status === 'add') return '新增';
        if (row.status === 'same') return '相同，不导入';
        const previous = row.previous || {};
        const original = previous.originalBalance !== undefined && previous.originalBalance !== previous.endBalance
          ? `（银行原值 ${previous.originalBalance}）` : '';
        return `替换：原余额 ${previous.endBalance}${original}，${previous.generationMethodLabel || ''}`;
      };
      const skippedNotes = [
        ...(preview.skippedRowCount ? [`${preview.skippedRowCount} 行缺银行账户号、账单日期或期末余额，已跳过`] : [])
      ];
      const unmatched = Array.isArray(preview.unmatched) ? preview.unmatched : [];
      const rowNumberText = (rowNumbers, total = rowNumbers.length) => (total > Math.min(rowNumbers.length, IMPORT_ROW_NUMBER_LIMIT)
        ? `第 ${rowNumbers.slice(0, IMPORT_ROW_NUMBER_LIMIT).join('、')} 等 ${total} 行`
        : `第 ${rowNumbers.join('、')} 行`);
      const problemCount = blocked.length + unmatched.length;
      const problemLines = [
        ...unmatched.map((item) => `${rowNumberText(item.rowNumbers, item.rowCount)}：没有「${item.channel}」这个渠道或模板，请先在模板管理中建立，或核对文件的银行名、开户地`),
        ...blocked.map((item) => `${rowNumberText(item.rowNumbers)} ${[item.channel, item.billDate, item.merchantId, item.currency].filter(Boolean).join(' ')}：${item.reason}`)
      ];
      const problemsShown = problemLines.slice(0, IMPORT_BLOCKED_PREVIEW_LIMIT);
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">导入余额</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="balance-import-meta">
          <span>文件：${escapeHtml(preview.fileName || '')}</span>
        </div>
        <div class="balance-import-summary" data-role="balance-import-summary"></div>
        <div class="template-center-feedback balance-import-feedback" data-role="balance-import-feedback" role="alert" hidden></div>
        <div class="table-wrapper balance-import-table-wrap">
          <table class="data-table balance-import-table">
            <thead>
              <tr>
                <th class="balance-import-check-cell"><input type="checkbox" data-role="balance-import-check-all" aria-label="全选" /></th>
                <th>渠道</th>
                <th>账期</th>
                <th>账户号</th>
                <th>币种</th>
                <th>余额</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>${rows.map((row) => `
              <tr data-status="${escapeHtml(row.status)}">
                <td class="balance-import-check-cell">${row.status === 'same' ? ''
                  : `<input type="checkbox" data-role="balance-import-check" value="${escapeHtml(String(row.id))}" aria-label="导入第 ${escapeHtml(String(row.rowNumber))} 行" checked />`}</td>
                <td>${escapeHtml(row.channel)}</td>
                <td>${escapeHtml(row.billDate)}</td>
                <td>${escapeHtml(row.merchantId)}</td>
                <td>${escapeHtml(row.currency)}</td>
                <td>${escapeHtml(String(row.endBalance))}</td>
                <td class="balance-import-status-cell">${escapeHtml(statusText(row))}</td>
              </tr>`).join('')}${rows.length ? '' : '<tr><td class="balance-import-empty" colspan="7">文件里没有可导入的余额</td></tr>'}
            </tbody>
          </table>
        </div>
        ${problemCount || skippedNotes.length ? `
        <div class="balance-import-blocked" data-role="balance-import-blocked">
          <div class="balance-import-blocked-title">未导入${problemCount ? `（${problemCount} 项需处理）` : ''}</div>
          <ul>
            ${problemsShown.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}
            ${problemLines.length > problemsShown.length ? `<li>其余 ${problemLines.length - problemsShown.length} 项未列出</li>` : ''}
            ${skippedNotes.map((note) => `<li>${escapeHtml(note)}</li>`).join('')}
          </ul>
        </div>` : ''}
        <div class="dialog-actions balance-import-actions">
          <button class="primary-btn small" type="button" data-action="confirm-import">确认导入</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>`;

      const feedbackEl = dialog.querySelector('[data-role="balance-import-feedback"]');
      const summaryEl = dialog.querySelector('[data-role="balance-import-summary"]');
      const confirmButton = dialog.querySelector('[data-action="confirm-import"]');
      const checkAll = dialog.querySelector('[data-role="balance-import-check-all"]');
      const checks = Array.from(dialog.querySelectorAll('[data-role="balance-import-check"]'));
      const statusById = new Map(selectable.map((row) => [String(row.id), row.status]));
      let voided = !preview.token || !selectable.length;

      function showFeedback(message) {
        const text = String(message || '').trim();
        feedbackEl.hidden = !text;
        feedbackEl.textContent = text;
      }

      function selectedIds() {
        return checks.filter((check) => check.checked).map((check) => Number(check.value));
      }

      function refresh() {
        const picked = checks.filter((check) => check.checked);
        const addPicked = picked.filter((check) => statusById.get(check.value) === 'add').length;
        const replacePicked = picked.length - addPicked;
        summaryEl.textContent = `将导入 ${picked.length} 条：新增 ${addPicked} 条，替换 ${replacePicked} 条`
          + `（文件中可新增 ${preview.addCount || 0} 条、可替换 ${preview.replaceCount || 0} 条，相同 ${preview.sameCount || 0} 条不导入）。`
          + '导入的余额按银行原值使用，生成方式为「人工录入」。';
        checkAll.checked = checks.length > 0 && picked.length === checks.length;
        checkAll.indeterminate = picked.length > 0 && picked.length < checks.length;
        checkAll.disabled = voided || !checks.length;
        confirmButton.disabled = voided || !picked.length;
      }

      const writeScope = createDialogWriteScope(overlay, dialog);
      const close = () => modalBridge.closeModal(overlay, { status: 'cancelled', reason: 'cancel' });
      dialog.querySelector('.icon-close').addEventListener('click', close);
      dialog.querySelector('[data-action="cancel"]').addEventListener('click', close);
      checkAll.addEventListener('change', () => {
        checks.forEach((check) => { check.checked = checkAll.checked; });
        refresh();
      });
      checks.forEach((check) => check.addEventListener('change', refresh));
      confirmButton.addEventListener('click', async () => {
        const rowIds = selectedIds();
        if (voided || !rowIds.length) return;
        showFeedback('');
        const handle = writeScope.begin();
        if (!handle) return;
        let result;
        try {
          result = await api.balanceSeeds.importApply({ token: preview.token, rowIds });
        } catch (error) {
          result = { status: 'error', message: errorText(error, '导入余额失败') };
        } finally { writeScope.finish(handle); }
        if (!writeScope.isCurrent(handle)) return;
        if (result && result.status === 'success') {
          modalBridge.closeModal(overlay, { status: 'submitted', value: result });
          if (typeof onImported === 'function') onImported(result);
          return;
        }
        // 预检结果已作废（余额管理里的记录变了、余额文件读不出等）：不能再确认，重新导入
        voided = true;
        checks.forEach((check) => { check.disabled = true; });
        showFeedback((result && result.message) || '导入余额失败');
        refresh();
      });

      if (voided) checks.forEach((check) => { check.disabled = true; });
      refresh();
      overlay.appendChild(dialog);
      return overlay;
    }

    // footer：设置底栏里留给余额管理的槽（【余额附加值】与翻页放在这里，与【返回】同一行）；未提供时放在 pane 末尾。
    function mountBalanceManagement(pane, { getParentHandle, footer = null }) {
      const state = {
        options: { channels: [], templates: [] },
        optionByKey: new Map(),
        key: '',
        owner: null,
        records: [],
        page: 0,
        loading: false,
        loadError: '',
        editingKey: '',
        requestId: 0,
        visitId: 0,
        ownerRequestId: 0,
        entering: null,
        active: false,
        busy: false,
        destroyed: false,
        // 账户号 / 币种筛选，空串表示不筛选；只在渲染层过滤已读取的记录，不改 Main 的可见范围与顺序。
        accountFilter: '',
        currencyFilter: '',
        accountQuery: ''
      };

      pane.innerHTML = `
        <header class="balance-management-toolbar">
          <h3 id="balanceManagementHeading" class="app-settings-pane-heading">余额管理</h3>
          <div class="balance-management-controls">
            <label class="account-mapping-template-select-wrapper balance-seed-owner-wrapper">
              渠道 <select data-role="balance-seed-owner" aria-label="渠道"></select>
            </label>
            <div class="balance-seed-filters">
              <span class="balance-seed-filter-label">账户号</span>
              <button class="new-account-currency-dropdown-btn balance-seed-account-btn" type="button" data-role="balance-seed-account" aria-label="账户号" aria-haspopup="listbox" aria-expanded="false">&nbsp;</button>
              <label class="account-mapping-template-select-wrapper balance-seed-currency-wrapper">
                币种 <select data-role="balance-seed-currency" aria-label="币种"></select>
              </label>
            </div>
          </div>
        </header>
        <div class="template-center-feedback balance-management-feedback" data-role="balance-management-feedback" role="status" aria-live="polite" hidden></div>
        <div class="balance-seed-hint" data-role="balance-seed-hint">切换到余额管理后加载</div>
        <div class="balance-management-table-wrap">
          <table class="data-table balance-management-table">
            <thead>
              <tr>
                <th>日期</th>
                <th>账户号</th>
                <th>币种</th>
                <th>余额</th>
                <th>生成方式</th>
                <th class="manager-action-header"><span class="manager-action-header-label">执行操作</span></th>
              </tr>
            </thead>
            <tbody></tbody>
          </table>
        </div>`;

      const actionsEl = footer || pane.appendChild(document.createElement('div'));
      if (!footer) actionsEl.className = 'balance-management-actions';
      actionsEl.innerHTML = `
        <div class="balance-management-actions-main">
          <button class="secondary-btn small" type="button" data-action="balance-import">导入余额</button>
          <button class="secondary-btn small" type="button" data-action="balance-addon">余额附加值</button>
        </div>
        <div class="balance-seed-pager" data-role="balance-seed-pager" hidden>
          <button class="secondary-btn small" type="button" data-action="previous-page">上一页</button>
          <span data-role="balance-seed-page"></span>
          <button class="secondary-btn small" type="button" data-action="next-page">下一页</button>
        </div>`;

      const ownerSelect = pane.querySelector('[data-role="balance-seed-owner"]');
      const feedbackEl = pane.querySelector('[data-role="balance-management-feedback"]');
      const hintEl = pane.querySelector('[data-role="balance-seed-hint"]');
      const tableWrap = pane.querySelector('.balance-management-table-wrap');
      const tbody = pane.querySelector('tbody');
      const accountButton = pane.querySelector('[data-role="balance-seed-account"]');
      const currencySelect = pane.querySelector('[data-role="balance-seed-currency"]');
      const importButton = actionsEl.querySelector('[data-action="balance-import"]');
      const addonButton = actionsEl.querySelector('[data-action="balance-addon"]');
      const pagerEl = actionsEl.querySelector('[data-role="balance-seed-pager"]');
      const pageEl = actionsEl.querySelector('[data-role="balance-seed-page"]');
      const previousButton = actionsEl.querySelector('[data-action="previous-page"]');
      const nextButton = actionsEl.querySelector('[data-action="next-page"]');
      const accountPanel = document.createElement('div');
      accountPanel.className = 'new-account-currency-dropdown-panel balance-seed-account-panel';
      accountPanel.setAttribute('role', 'listbox');
      accountPanel.hidden = true;

      const alive = () => !state.destroyed && pane.isConnected;

      function showFeedback(message, tone = 'info') {
        const text = String(message || '').trim();
        feedbackEl.hidden = !text;
        feedbackEl.dataset.tone = tone;
        feedbackEl.setAttribute('role', tone === 'error' ? 'alert' : 'status');
        feedbackEl.textContent = text;
      }

      // 子弹窗压在设置句柄上；设置非栈顶（已有子层）或已关闭时不打开。
      function pushChild(source) {
        const parent = getParentHandle();
        if (!alive() || !parent?.isOpen() || !parent.isTop()) return false;
        return modalBridge.pushModal(parent, source)?.status !== 'stale';
      }

      // 提示弹窗压在当前栈顶（确认框仍在时错误属于该子层）。
      function pushAlert(message) {
        const parent = getParentHandle();
        if (!alive() || !parent?.isOpen()) return;
        modalBridge.pushModal(modalBridge.host.getTop(), () => createAlertDialog(message, { onConfirm: null }));
      }

      // 本页写入：锁定本页与底栏槽的控件，完成后恢复；期间切换栏或关闭设置时结果不再回写界面。
      let lockedControls = [];
      const paneWriteScope = {
        begin() {
          const parent = getParentHandle();
          if (state.busy || !alive() || !parent?.isOpen() || !parent.isTop()) return null;
          state.busy = true;
          lockedControls = [pane, actionsEl]
            .flatMap((root) => Array.from(root.querySelectorAll('button, input, select, textarea')))
            .map((element) => [element, element.disabled]);
          lockedControls.forEach(([element]) => { element.disabled = true; });
          return parent;
        },
        finish() {
          state.busy = false;
          if (alive()) lockedControls.forEach(([element, disabled]) => { if (element.isConnected) element.disabled = disabled; });
          lockedControls = [];
        },
        isCurrent: (handle) => Boolean(alive() && handle?.isOpen() && handle.isTop())
      };

      function visibleRecords() {
        return state.records.filter((record) => (!state.accountFilter || record.merchantId === state.accountFilter)
          && (!state.currencyFilter || record.currency === state.currencyFilter));
      }

      function uniqueSorted(values) {
        return Array.from(new Set(values)).sort((left, right) => left.localeCompare(right));
      }

      function accountOptions() {
        return uniqueSorted(state.records.map((record) => record.merchantId));
      }

      function currencyOptions() {
        if (!state.accountFilter) return [];
        return uniqueSorted(state.records.filter((record) => record.merchantId === state.accountFilter).map((record) => record.currency));
      }

      // 重新读取后所选账户号 / 币种已不存在时回到空白。
      function reconcileFilters() {
        if (state.accountFilter && !accountOptions().includes(state.accountFilter)) {
          state.accountFilter = '';
        }
        if (state.currencyFilter && !currencyOptions().includes(state.currencyFilter)) {
          state.currencyFilter = '';
        }
      }

      function renderOwnerOptions() {
        ownerSelect.replaceChildren();
        [['渠道', state.options.channels], ['普通模板', state.options.templates]].forEach(([label, options]) => {
          if (!options.length) return;
          const group = document.createElement('optgroup');
          group.label = label;
          options.forEach((option) => {
            const element = document.createElement('option');
            element.value = option.key;
            element.textContent = option.label;
            group.appendChild(element);
          });
          ownerSelect.appendChild(group);
        });
        ownerSelect.value = state.key;
        ownerSelect.disabled = !state.key || state.busy;
      }

      function renderFilters() {
        accountButton.textContent = state.accountFilter || ' ';
        accountButton.title = state.accountFilter;
        accountButton.disabled = !state.key || state.busy;
        const currencies = currencyOptions();
        currencySelect.replaceChildren(...['', ...currencies].map((currency) => {
          const option = document.createElement('option');
          option.value = currency;
          option.textContent = currency;
          return option;
        }));
        currencySelect.value = state.currencyFilter;
        currencySelect.disabled = !state.accountFilter || state.busy;
        // 余额读取期间不开放：账号候选要用本渠道的余额记录，此时 state.records 还是上一个渠道的
        addonButton.disabled = !state.key || state.busy || state.loading;
        // 【导入余额】同样等余额列表读完：导入后要刷新的是本渠道的列表
        importButton.disabled = state.busy || state.loading;
      }

      function closeAccountPanel() {
        if (accountPanel.hidden) return;
        accountPanel.hidden = true;
        accountPanel.replaceChildren();
        accountPanel.remove();
        accountButton.classList.remove('is-open');
        accountButton.setAttribute('aria-expanded', 'false');
      }

      function renderAccountOptions(listHost) {
        const query = state.accountQuery.trim().toLowerCase();
        const matches = accountOptions().filter((merchantId) => !query || merchantId.toLowerCase().includes(query));
        const entries = [{ value: '', label: '全部' }, ...matches.map((merchantId) => ({ value: merchantId, label: merchantId }))];
        listHost.replaceChildren(...entries.map((entry) => {
          const option = document.createElement('div');
          option.className = 'new-account-currency-option balance-seed-account-option';
          option.setAttribute('role', 'option');
          option.dataset.value = entry.value;
          option.setAttribute('aria-selected', String(entry.value === state.accountFilter));
          option.innerHTML = `<span class="new-account-currency-option-text">${escapeHtml(entry.label)}</span>`;
          option.addEventListener('click', () => selectAccount(entry.value));
          return option;
        }));
        if (!matches.length) {
          const empty = document.createElement('div');
          empty.className = 'balance-seed-account-empty';
          empty.textContent = '无匹配账户号';
          listHost.appendChild(empty);
        }
      }

      function positionAccountPanel() {
        const buttonRect = accountButton.getBoundingClientRect();
        const margin = 12;
        accountPanel.style.position = 'fixed';
        accountPanel.style.minWidth = `${Math.max(buttonRect.width, 220)}px`;
        accountPanel.style.maxWidth = `${Math.max(220, Math.min(360, window.innerWidth - margin * 2))}px`;
        accountPanel.style.visibility = 'hidden';
        accountPanel.hidden = false;
        const panelWidth = accountPanel.offsetWidth || Math.max(buttonRect.width, 220);
        const panelHeight = accountPanel.offsetHeight || 280;
        const left = Math.min(Math.max(margin, buttonRect.left), Math.max(margin, window.innerWidth - panelWidth - margin));
        const top = buttonRect.bottom + 6 + panelHeight > window.innerHeight - margin
          ? Math.max(margin, buttonRect.top - panelHeight - 6)
          : buttonRect.bottom + 6;
        accountPanel.style.left = `${left}px`;
        accountPanel.style.top = `${top}px`;
        accountPanel.style.visibility = 'visible';
      }

      function openAccountPanel() {
        state.accountQuery = '';
        const searchRow = document.createElement('div');
        searchRow.className = 'new-account-currency-search-row';
        const searchInput = document.createElement('input');
        searchInput.className = 'new-account-currency-search-input';
        searchInput.type = 'text';
        searchInput.placeholder = '搜索账户号';
        searchInput.spellcheck = false;
        searchInput.setAttribute('aria-label', '搜索账户号');
        searchInput.dataset.role = 'balance-seed-account-search';
        const listHost = document.createElement('div');
        listHost.className = 'new-account-currency-options-list balance-seed-account-options';
        searchInput.addEventListener('input', () => {
          state.accountQuery = searchInput.value;
          renderAccountOptions(listHost);
        });
        searchInput.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter' || event.isComposing) return;
          const first = listHost.querySelector('.balance-seed-account-option:not([data-value=""])');
          if (first) selectAccount(first.dataset.value);
        });
        searchRow.appendChild(searchInput);
        accountPanel.replaceChildren(searchRow, listHost);
        renderAccountOptions(listHost);
        // 浮层按视口定位，挂在设置弹窗的遮罩层上（卡片内的定位上下文不影响它）。
        (pane.closest('.modal-overlay') || pane).appendChild(accountPanel);
        accountButton.classList.add('is-open');
        accountButton.setAttribute('aria-expanded', 'true');
        positionAccountPanel();
        searchInput.focus();
      }

      function applyFilterChange() {
        state.page = 0;
        state.editingKey = '';
        renderRows();
      }

      function selectAccount(merchantId) {
        closeAccountPanel();
        if (merchantId === state.accountFilter) return;
        state.accountFilter = merchantId;
        state.currencyFilter = '';
        applyFilterChange();
      }

      function pageCount() {
        return Math.max(1, Math.ceil(visibleRecords().length / PAGE_LIMIT));
      }

      // 标题下的提示行只在表格没有内容可显示时出现（没有渠道 / 模板、读取中、读取失败）；
      //   余额读出来后不显示（v3.2.25 去掉原来的「共 N 条。余额文件 …」备注）。
      function renderHint() {
        let text = '';
        if (!state.key) text = '暂无渠道或模板';
        else if (state.loading) text = '正在读取余额…';
        else if (state.loadError) text = state.loadError;
        hintEl.textContent = text;
        hintEl.hidden = !text;
      }

      function createEmptyRow(text) {
        const row = document.createElement('tr');
        row.innerHTML = `<td class="empty-cell" colspan="6">${escapeHtml(text)}</td>`;
        return row;
      }

      function createSeedRow(record) {
        const key = rowKey(record);
        const editing = state.editingKey === key;
        const row = document.createElement('tr');
        row.dataset.balanceSeedRow = key;
        row.innerHTML = `
          <td>${escapeHtml(record.billDate)}</td>
          <td>${escapeHtml(record.merchantId)}</td>
          <td>${escapeHtml(record.currency)}</td>
          <td class="balance-seed-balance-cell">${editing
            ? `<input class="mapping-text-input balance-seed-balance-input" type="text" spellcheck="false" aria-label="余额" value="${escapeHtml(String(record.endBalance))}" />`
            : escapeHtml(String(record.endBalance))}</td>
          <td>${escapeHtml(record.generationMethodLabel || record.generationMethod)}</td>
          <td class="manager-action-cell">
            <div class="manager-row-actions">
              ${editing
                ? '<button class="text-action" type="button" data-action="save-seed">保存</button><button class="text-action" type="button" data-action="cancel-edit">取消</button>'
                : '<button class="text-action" type="button" data-action="edit-seed">修改</button><button class="text-action danger" type="button" data-action="delete-seed">删除</button>'}
            </div>
          </td>
        `;
        if (editing) {
          const input = row.querySelector('.balance-seed-balance-input');
          row.querySelector('[data-action="save-seed"]').addEventListener('click', () => saveSeed(record, input.value));
          row.querySelector('[data-action="cancel-edit"]').addEventListener('click', () => {
            state.editingKey = '';
            renderRows();
          });
          input.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') saveSeed(record, input.value);
          });
        } else {
          row.querySelector('[data-action="edit-seed"]').addEventListener('click', () => {
            state.editingKey = key;
            renderRows();
            const input = tbody.querySelector('.balance-seed-balance-input');
            if (input) { input.focus(); input.select(); }
          });
          row.querySelector('[data-action="delete-seed"]').addEventListener('click', () => confirmDeleteSeed(record));
        }
        return row;
      }

      function renderRows() {
        const records = visibleRecords();
        renderFilters();
        renderHint();
        tbody.innerHTML = '';
        const totalPages = pageCount();
        state.page = Math.min(state.page, totalPages - 1);
        pagerEl.hidden = records.length <= PAGE_LIMIT;
        pageEl.textContent = `第 ${state.page + 1} / ${totalPages} 页`;
        previousButton.disabled = state.busy || state.page <= 0;
        nextButton.disabled = state.busy || state.page >= totalPages - 1;
        if (!state.key || state.loading || state.loadError) return;
        if (!records.length) {
          tbody.appendChild(createEmptyRow('暂无余额记录'));
          return;
        }
        const start = state.page * PAGE_LIMIT;
        records.slice(start, start + PAGE_LIMIT)
          .forEach((record) => tbody.appendChild(createSeedRow(record)));
      }

      async function loadSeeds({ keepPage = false, keepFeedback = false } = {}) {
        const option = state.optionByKey.get(state.key);
        if (!option) {
          state.owner = null;
          state.records = [];
          renderRows();
          return;
        }
        const requestId = ++state.requestId;
        state.loading = true;
        state.loadError = '';
        state.editingKey = '';
        if (!keepPage) state.page = 0;
        if (!keepFeedback) showFeedback('');
        renderRows();
        let result;
        try {
          result = await api.balanceSeeds.list(option.owner);
        } catch (error) {
          result = { status: 'error', message: errorText(error, '读取余额失败') };
        }
        if (requestId !== state.requestId || !alive()) return;
        state.loading = false;
        if (result && result.status === 'success') {
          state.owner = result.owner || null;
          state.records = Array.isArray(result.records) ? result.records : [];
          reconcileFilters();
        } else {
          state.owner = null;
          state.records = [];
          state.accountFilter = '';
          state.currencyFilter = '';
          state.loadError = (result && result.message) || '读取余额失败';
          showFeedback(state.loadError, 'error');
        }
        renderRows();
      }

      // 渠道与模板列表每次进入本页都重新读取（模板管理、生成账单都会改变它们）；原选项仍在时保留选择与筛选。
      async function loadOwners() {
        const requestId = ++state.ownerRequestId;
        let templates = [];
        let channels = [];
        try {
          [templates, channels] = await Promise.all([api.templates.list(), api.statementChannels.list()]);
        } catch (error) {
          if (requestId !== state.ownerRequestId || !alive()) return;
          state.options = { channels: [], templates: [] };
          state.optionByKey = new Map();
          state.key = '';
          state.owner = null;
          state.records = [];
          state.loadError = '';
          renderOwnerOptions();
          renderRows();
          showFeedback(errorText(error, '读取渠道与模板失败'), 'error');
          return;
        }
        if (requestId !== state.ownerRequestId || !alive()) return;
        state.options = buildOwnerOptions(templates, channels);
        state.optionByKey = new Map([...state.options.channels, ...state.options.templates].map((option) => [option.key, option]));
        if (!state.optionByKey.has(state.key)) {
          state.key = (state.options.channels[0] || state.options.templates[0] || {}).key || '';
          state.accountFilter = '';
          state.currencyFilter = '';
        }
        renderOwnerOptions();
        await loadSeeds();
      }

      // 写入结果的共同收尾：conflict 与失败都提示并弹窗说明；成功或 conflict 后重新读取列表（保留页码）。
      async function finishSeedWrite(result) {
        const succeeded = result.status === 'success';
        showFeedback(result.message, succeeded ? 'success' : 'error');
        if (!succeeded) pushAlert(escapeHtml(result.message || '操作失败'));
        if (succeeded || result.status === 'conflict') await loadSeeds({ keepPage: true, keepFeedback: true });
      }

      async function saveSeed(record, rawValue) {
        const text = String(rawValue || '').trim().replace(/,/g, '');
        if (!/^[+-]?\d+(\.\d+)?$/.test(text) || !Number.isFinite(Number(text))) {
          showFeedback('余额必须是有效数字', 'error');
          pushAlert('余额必须是有效数字');
          return;
        }
        if (Number(text) === Number(record.endBalance)) {
          state.editingKey = '';
          renderRows();
          return;
        }
        const option = state.optionByKey.get(state.key);
        const handle = paneWriteScope.begin();
        if (!option || !handle) {
          if (handle) paneWriteScope.finish(handle);
          return;
        }
        const visitId = state.visitId;
        let result;
        try {
          result = await api.balanceSeeds.update({
            owner: option.owner,
            key: { merchantId: record.merchantId, currency: record.currency, billDate: record.billDate },
            expected: record,
            endBalance: text
          });
        } catch (error) {
          result = { status: 'error', message: errorText(error, '修改余额失败') };
        } finally { paneWriteScope.finish(handle); }
        // 保存期间切到了设置的其他栏（父弹窗仍在最上层）：写入照常生效，只是不在别的栏上弹出本页的提示；回到本栏时重新读取
        if (!paneWriteScope.isCurrent(handle) || !state.active || state.visitId !== visitId) return;
        await finishSeedWrite(result);
      }

      function confirmDeleteSeed(record) {
        const option = state.optionByKey.get(state.key);
        if (!option || state.busy) return;
        pushChild(() => {
          let confirmScope;
          const confirmation = createConfirmDialog({
            message: `确认删除这条余额？<br>账户号：${escapeHtml(record.merchantId)}　币种：${escapeHtml(record.currency || '（空）')}　日期：${escapeHtml(record.billDate)}　余额：${escapeHtml(String(record.endBalance))}<br>删除后，下次生成账单若需要这一天的余额，会提示补录。`,
            confirmText: '确认删除',
            cancelText: '否',
            onConfirm: async () => {
              const handle = confirmScope.begin();
              if (!handle) return;
              let result;
              try {
                result = await api.balanceSeeds.delete({
                  owner: option.owner,
                  key: { merchantId: record.merchantId, currency: record.currency, billDate: record.billDate },
                  expected: record
                });
              } catch (error) {
                result = { status: 'error', message: errorText(error, '删除余额失败') };
              } finally { confirmScope.finish(handle); }
              if (!confirmScope.isCurrent(handle)) return;
              if (result.status === 'success' || result.status === 'conflict') {
                const closed = modalBridge.closeModal(handle, { status: 'submitted' });
                if (closed.status !== 'closed' || !alive()) return;
              }
              await finishSeedWrite(result);
            }
          });
          confirmScope = createDialogWriteScope(confirmation, confirmation);
          return confirmation;
        });
      }

      // 【余额附加值】：归属取当前所选渠道 / 模板；账号候选为其大账号与本页已有余额记录的账号。
      async function openBalanceAddon() {
        const option = state.optionByKey.get(state.key);
        if (!option || state.busy || state.loading) return;
        const handle = paneWriteScope.begin();
        if (!handle) return;
        const visitId = state.visitId;
        const seedRequestId = state.requestId;
        let bigAccountGroups = [];
        let failure = '';
        try {
          const payloads = await Promise.all(option.templateIds.map((templateId) => api.templates.getMappings(templateId)));
          // 模板不存在或配置读取失败时返回 { status: 'error' }：不当成没有大账号（账号候选会不完整）
          const failed = payloads.find((payload) => !payload || typeof payload !== 'object' || payload.status === 'error');
          if (failed) throw new Error((failed && failed.message) || '读取大账号失败');
          // 大账号有两处来源：银行账户信息表里该渠道（含共用地区）的清结算账号，以及 MerchantId「原始账单仅有币种无账户号」按币种维护的大账号
          bigAccountGroups = payloads.flatMap((payload) => [
            ...(payload && Array.isArray(payload.balanceAccounts) ? payload.balanceAccounts : []),
            ...(payload && Array.isArray(payload.currencyBigAccounts)
              ? payload.currencyBigAccounts.map((pair) => ({ merchantId: pair && pair.merchantId, currencies: [pair && pair.currency] }))
              : [])
          ]);
        } catch (error) {
          failure = errorText(error, '读取大账号失败');
        } finally { paneWriteScope.finish(handle); }
        // 读取期间切到了设置的其他栏（父弹窗仍在最上层）：不在别的栏上弹出本页的附加值弹窗
        if (!paneWriteScope.isCurrent(handle) || !state.active || state.visitId !== visitId || state.key !== option.key) return;
        // 读取期间余额列表重新加载过（或还在加载）：state.records 不一定是本次所选渠道的，不据此列账号候选
        if (state.loading || state.requestId !== seedRequestId) return;
        if (failure) {
          showFeedback(failure, 'error');
          return;
        }
        const accounts = mergeAddonAccounts(bigAccountGroups, state.records);
        if (!accounts.length) {
          pushAlert(`「${escapeHtml(option.label)}」还没有大账号，也没有余额记录；请先在「设置 → 账户管理」导入银行账户信息，或生成一次余额后再使用余额附加值`);
          return;
        }
        pushChild(() => createBalanceAddonManagerDialog({ templateName: option.name, bigAccounts: accounts }));
      }

      // 【导入余额】：选「银行原始日终余额信息」→ Main 预检 → 确认弹窗 → 整批写入 → 刷新本页列表。
      async function openBalanceImport() {
        // 不限当前选中的渠道；选中的渠道只在同一「银行名-开户地」对应多个模板时用来确定是哪一个
        const option = state.optionByKey.get(state.key);
        const selectedKey = state.key;
        if (state.busy || state.loading) return;
        const handle = paneWriteScope.begin();
        if (!handle) return;
        const visitId = state.visitId;
        let result;
        try {
          result = await api.balanceSeeds.importPreview(option ? option.owner : null);
        } catch (error) {
          result = { status: 'error', message: errorText(error, '读取余额文件失败') };
        } finally { paneWriteScope.finish(handle); }
        // 选文件、读取期间切到了设置的其他栏或换了渠道：不在别处弹出本次导入的确认
        if (!paneWriteScope.isCurrent(handle) || !state.active || state.visitId !== visitId || state.key !== selectedKey) return;
        if (!result || result.status === 'cancelled') return;
        if (result.status !== 'success') {
          const message = result.message || '读取余额文件失败';
          showFeedback(message, 'error');
          const detail = Array.isArray(result.detailLines) ? result.detailLines.filter(Boolean) : [];
          pushAlert([message, ...detail].map((line) => escapeHtml(line)).join('<br>'));
          return;
        }
        pushChild(() => createBalanceImportConfirmDialog({
          preview: result,
          onImported: (applied) => {
            if (!alive() || !state.active || state.visitId !== visitId) return;
            showFeedback(applied.backupLeft
              ? `${applied.message}；导入前的备份未能删除，已保留在余额种子目录`
              : applied.message, 'success');
            if (state.key && state.key === selectedKey) loadSeeds({ keepFeedback: true });
          }
        }));
      }

      ownerSelect.addEventListener('change', () => {
        state.key = ownerSelect.value;
        closeAccountPanel();
        state.accountFilter = '';
        state.currencyFilter = '';
        loadSeeds();
      });
      accountButton.addEventListener('click', () => {
        if (!accountPanel.hidden) {
          closeAccountPanel();
          return;
        }
        openAccountPanel();
      });
      currencySelect.addEventListener('change', () => {
        state.currencyFilter = currencySelect.value;
        applyFilterChange();
      });
      importButton.addEventListener('click', () => { openBalanceImport(); });
      addonButton.addEventListener('click', () => { openBalanceAddon(); });
      previousButton.addEventListener('click', () => {
        state.page = Math.max(0, state.page - 1);
        state.editingKey = '';
        renderRows();
      });
      nextButton.addEventListener('click', () => {
        state.page = Math.min(pageCount() - 1, state.page + 1);
        state.editingKey = '';
        renderRows();
      });
      tableWrap.addEventListener('scroll', closeAccountPanel);

      // 点击浮层与按钮以外的位置关闭浮层；Esc 只关浮层，不关设置。只在本页显示期间监听。
      const handleDocumentMousedown = (event) => {
        if (!accountPanel.hidden && !accountPanel.contains(event.target) && !accountButton.contains(event.target)) {
          closeAccountPanel();
        }
      };
      const handleDocumentKeydown = (event) => {
        if (event.key === 'Escape' && !accountPanel.hidden) {
          event.stopPropagation();
          closeAccountPanel();
          accountButton.focus();
        }
      };

      function activate() {
        if (state.active) return;
        state.active = true;
        document.addEventListener('mousedown', handleDocumentMousedown, true);
        document.addEventListener('keydown', handleDocumentKeydown, true);
      }

      function deactivate() {
        if (!state.active) return;
        state.active = false;
        document.removeEventListener('mousedown', handleDocumentMousedown, true);
        document.removeEventListener('keydown', handleDocumentKeydown, true);
        closeAccountPanel();
      }

      renderOwnerOptions();
      renderRows();

      return Object.freeze({
        enter() {
          if (state.destroyed) return null;
          activate();
          if (state.entering) return state.entering;
          state.entering = loadOwners().finally(() => { state.entering = null; });
          return state.entering;
        },
        leave() {
          deactivate();
          state.visitId += 1;
          state.editingKey = '';
        },
        destroy() {
          if (state.destroyed) return;
          deactivate();
          state.destroyed = true;
          state.requestId += 1;
          state.ownerRequestId += 1;
          if (footer) footer.textContent = '';
        }
      });
    }

    return Object.freeze({ mountBalanceManagement, createBalanceAddonManagerDialog });
  }

  global.__balanceManagementDialogs = Object.freeze({ createBalanceManagementDialogs, buildOwnerOptions, mergeAddonAccounts });
  if (typeof module !== 'undefined' && module.exports) module.exports = global.__balanceManagementDialogs;
})(typeof window !== 'undefined' ? window : globalThis);
