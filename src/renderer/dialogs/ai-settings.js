(function initAiSettingsDialogs(global) {
  'use strict';

  // 设置 → AI设置（v3.2.25，spec：changes/v3.2.25/feat/billflow-automation/spec.md §4.1、§4.2）。
  //   页面只有「自动化」一节：启用勾选框；勾选后才显示「活动日志」（打开自动化日志 txt）与「银行对照」
  //   （银行代码 → 渠道 / 普通模板，Billflow 的任务据此确定范围）两行。
  //   - 视图由设置弹窗挂载到自己的 pane；启用状态、日志、银行对照都直接向 Main 读写，不依赖网银账单面板的状态。
  //   - 勾选状态以 Main 返回的结果为准：保存未返回前勾选框不可用，保存失败时恢复原状态并在本页提示。

  function errorText(error, fallback) {
    if (error && typeof error === 'object' && error.message) return String(error.message);
    const text = String(error || '').trim();
    return text || fallback;
  }

  // 渠道在前、普通模板在后（与余额管理的渠道下拉同一口径）；属于渠道的子模板由渠道代表，不单独列出。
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
        label: channel.name,
        ownerKind: 'channel',
        ownerId: Number(channel.id)
      })),
      templates: templateList.filter((template) => !template.channelId).map((template) => ({
        key: `template:${Number(template.id)}`,
        label: template.name,
        ownerKind: 'template',
        ownerId: Number(template.id)
      }))
    };
  }

  function createAiSettingsDialogs({ api, modalBridge, ui }) {
    const escapeHtml = (value) => ui.escapeHtml(value === null || value === undefined ? '' : value);
    const automationApi = api.automation || null;

    function requireApi(method) {
      if (!automationApi || typeof automationApi[method] !== 'function') throw new Error('自动化服务暂不可用');
      return automationApi;
    }

    // 银行对照：逐行维护，整表保存。校验提示显示在弹窗内；保存提交中不可关闭，【返回】放弃未保存的修改。
    function createInstitutionBindingsDialog() {
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay';
      const dialog = document.createElement('div');
      dialog.className = 'modal-card manager-card automation-bindings-card';
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-labelledby', 'automationBindingsTitle');
      dialog.innerHTML = `
        <div class="dialog-header">
          <div id="automationBindingsTitle" class="dialog-title">银行对照</div>
          <button class="icon-close" type="button" data-action="close" title="关闭" aria-label="关闭">×</button>
        </div>
        <p class="automation-bindings-note">Billflow 任务里的银行代码对应哪些渠道。一个银行代码可以对应多行；任务会处理该银行代码下的全部渠道。</p>
        <div class="template-center-feedback automation-bindings-feedback" data-role="automation-bindings-feedback" role="alert" hidden></div>
        <div class="table-wrapper">
          <table class="data-table automation-bindings-table">
            <thead>
              <tr>
                <th>银行代码</th>
                <th>渠道</th>
                <th class="automation-bindings-action-col">操作</th>
              </tr>
            </thead>
            <tbody></tbody>
          </table>
        </div>
        <div class="dialog-actions split">
          <button class="secondary-btn small" type="button" data-action="add-row">新增一行</button>
          <div class="automation-bindings-actions-end">
            <button class="secondary-btn small" type="button" data-action="back">返回</button>
            <button class="primary-btn small" type="button" data-action="save">保存</button>
          </div>
        </div>
      `;

      const tbody = dialog.querySelector('tbody');
      const feedbackEl = dialog.querySelector('[data-role="automation-bindings-feedback"]');
      const addButton = dialog.querySelector('[data-action="add-row"]');
      const saveButton = dialog.querySelector('[data-action="save"]');
      let ownerOptions = { channels: [], templates: [] };
      let busy = false;
      let loaded = false;

      function showFeedback(message, tone = 'error') {
        const text = String(message || '').trim();
        feedbackEl.hidden = !text;
        feedbackEl.dataset.tone = tone;
        feedbackEl.setAttribute('role', tone === 'error' ? 'alert' : 'status');
        feedbackEl.textContent = text;
      }

      function ownerSelectHtml() {
        const group = (label, options) => (options.length
          ? `<optgroup label="${escapeHtml(label)}">${options.map((option) => (
            `<option value="${escapeHtml(option.key)}">${escapeHtml(option.label)}</option>`
          )).join('')}</optgroup>`
          : '');
        return `<option value=""></option>${group('渠道', ownerOptions.channels)}${group('普通模板', ownerOptions.templates)}`;
      }

      function createRow(binding = {}) {
        const row = document.createElement('tr');
        row.innerHTML = `
          <td><input class="mapping-text-input automation-binding-code-input" type="text" spellcheck="false" autocomplete="off" maxlength="64" aria-label="银行代码" value="" /></td>
          <td><select class="mapping-select automation-binding-owner-select" aria-label="渠道">${ownerSelectHtml()}</select></td>
          <td class="automation-bindings-action-col"><button class="text-action danger" type="button" data-action="delete-row">删除</button></td>
        `;
        row.querySelector('.automation-binding-code-input').value = binding.institutionCode || '';
        const key = binding.ownerKind && binding.ownerId ? `${binding.ownerKind}:${Number(binding.ownerId)}` : '';
        row.querySelector('.automation-binding-owner-select').value = key;
        row.querySelector('[data-action="delete-row"]').addEventListener('click', () => {
          if (!busy) row.remove();
        });
        return row;
      }

      function setBusy(next) {
        busy = next;
        dialog.querySelectorAll('button, input, select').forEach((element) => { element.disabled = next; });
        saveButton.textContent = next ? '保存中…' : '保存';
      }

      // 整行空白的行不提交；其余行原样交给 Main 校验（银行代码非空、渠道存在、不重复）。
      function collectRows() {
        return Array.from(tbody.querySelectorAll('tr')).map((row) => {
          const institutionCode = row.querySelector('.automation-binding-code-input').value.trim();
          const [ownerKind = '', ownerId = ''] = row.querySelector('.automation-binding-owner-select').value.split(':');
          return { institutionCode, ownerKind, ownerId: Number(ownerId) || 0 };
        }).filter((row) => row.institutionCode || row.ownerKind);
      }

      async function save() {
        const handle = modalBridge.host.getHandle(overlay);
        if (busy || !loaded || !handle?.isTop()) return;
        const bindings = collectRows();
        for (let index = 0; index < bindings.length; index += 1) {
          if (!bindings[index].institutionCode) {
            showFeedback(`第 ${index + 1} 行：请填写银行代码`);
            return;
          }
          if (!bindings[index].ownerKind || !bindings[index].ownerId) {
            showFeedback(`第 ${index + 1} 行：请选择渠道`);
            return;
          }
        }
        showFeedback('');
        setBusy(true);
        let result;
        try {
          result = await requireApi('saveBindings').saveBindings({ bindings });
        } catch (error) {
          result = { status: 'error', message: errorText(error, '保存银行对照失败') };
        }
        if (!handle.isOpen()) return;
        setBusy(false);
        if (result && result.status === 'success') {
          modalBridge.closeModal(overlay, { status: 'submitted', value: result });
          return;
        }
        showFeedback((result && result.message) || '保存银行对照失败');
      }

      async function load(handle) {
        setBusy(true);
        try {
          const [templates, channels, listed] = await Promise.all([
            api.templates.list(),
            api.statementChannels.list(),
            requireApi('listBindings').listBindings()
          ]);
          if (!handle.isOpen()) return;
          if (!listed || listed.status !== 'success') throw new Error((listed && listed.message) || '读取银行对照失败');
          ownerOptions = buildOwnerOptions(templates, channels);
          const bindings = Array.isArray(listed.bindings) ? listed.bindings : [];
          tbody.textContent = '';
          if (bindings.length) bindings.forEach((binding) => tbody.appendChild(createRow(binding)));
          else tbody.appendChild(createRow());
          loaded = true;
          setBusy(false);
          if (listed.staleCount) {
            showFeedback(`有 ${listed.staleCount} 行对应的渠道已被删除，未列出；保存后这些行会被清除`, 'info');
          }
        } catch (error) {
          if (!handle.isOpen()) return;
          setBusy(false);
          addButton.disabled = true;
          saveButton.disabled = true;
          showFeedback(errorText(error, '读取银行对照失败'));
        }
      }

      const close = () => modalBridge.closeModal(overlay, { status: 'cancelled', reason: 'cancel' });
      dialog.querySelector('[data-action="close"]').addEventListener('click', close);
      dialog.querySelector('[data-action="back"]').addEventListener('click', close);
      addButton.addEventListener('click', () => {
        if (busy || !loaded) return;
        const row = createRow();
        tbody.appendChild(row);
        row.querySelector('.automation-binding-code-input').focus();
      });
      saveButton.addEventListener('click', () => { save(); });

      modalBridge.registerModal(overlay, {
        canClose: () => !busy || !loaded,
        onMount: (handle) => { load(handle); }
      });
      overlay.appendChild(dialog);
      return overlay;
    }

    function mountAiSettings(pane, { getParentHandle }) {
      const state = { enabled: false, loaded: false, loading: null, saving: false, requestId: 0, destroyed: false };

      pane.innerHTML = `
        <div class="app-update-pane-scroll">
          <h3 id="aiSettingsHeading" class="app-settings-pane-heading ai-settings-section-heading">自动化</h3>
          <div class="template-center-feedback ai-settings-feedback" data-role="ai-settings-feedback" role="status" aria-live="polite" hidden></div>
          <div class="app-update-settings-body">
            <div class="app-update-settings-row">
              <span class="app-update-settings-label" id="automationEnabledLabel">启用</span>
              <label class="app-update-toggle">
                <input type="checkbox" data-role="automation-enabled" aria-labelledby="automationEnabledLabel" disabled />
              </label>
            </div>
            <div class="app-update-settings-row" data-role="automation-log-row" hidden>
              <span class="app-update-settings-label">活动日志</span>
              <button class="secondary-btn small" type="button" data-action="open-automation-log">打开日志</button>
            </div>
            <div class="app-update-settings-row" data-role="automation-bindings-row" hidden>
              <span class="app-update-settings-label">银行对照</span>
              <button class="secondary-btn small" type="button" data-action="manage-automation-bindings">维护</button>
            </div>
          </div>
        </div>`;

      const toggle = pane.querySelector('[data-role="automation-enabled"]');
      const feedbackEl = pane.querySelector('[data-role="ai-settings-feedback"]');
      const logRow = pane.querySelector('[data-role="automation-log-row"]');
      const bindingsRow = pane.querySelector('[data-role="automation-bindings-row"]');
      const openLogButton = pane.querySelector('[data-action="open-automation-log"]');
      const bindingsButton = pane.querySelector('[data-action="manage-automation-bindings"]');

      const alive = () => !state.destroyed && pane.isConnected;

      function showFeedback(message, tone = 'info') {
        const text = String(message || '').trim();
        feedbackEl.hidden = !text;
        feedbackEl.dataset.tone = tone;
        feedbackEl.setAttribute('role', tone === 'error' ? 'alert' : 'status');
        feedbackEl.textContent = text;
      }

      function render() {
        toggle.checked = state.enabled;
        toggle.disabled = !state.loaded || state.saving;
        logRow.hidden = !state.enabled;
        bindingsRow.hidden = !state.enabled;
      }

      async function loadSettings() {
        const requestId = ++state.requestId;
        try {
          const result = await requireApi('getSettings').getSettings();
          if (!alive() || requestId !== state.requestId) return;
          if (!result || result.status !== 'success') throw new Error((result && result.message) || '读取自动化设置失败');
          state.enabled = result.enabled === true;
          state.loaded = true;
          showFeedback('');
        } catch (error) {
          if (!alive() || requestId !== state.requestId) return;
          showFeedback(errorText(error, '读取自动化设置失败'), 'error');
        }
        render();
      }

      async function saveEnabled() {
        if (!state.loaded || state.saving) {
          render();
          return;
        }
        const wanted = toggle.checked;
        state.saving = true;
        state.requestId += 1;
        render();
        toggle.checked = wanted;
        let failure = '';
        try {
          const result = await requireApi('setEnabled').setEnabled(wanted);
          if (!result || result.status !== 'success') failure = (result && result.message) || '保存自动化设置失败';
          else state.enabled = result.enabled === true;
        } catch (error) {
          failure = errorText(error, '保存自动化设置失败');
        }
        state.saving = false;
        if (!alive()) return;
        showFeedback(failure, 'error');
        render();
      }

      async function openLog() {
        if (openLogButton.disabled) return;
        openLogButton.disabled = true;
        let failure = '';
        try {
          const result = await requireApi('openLog').openLog();
          if (!result || result.status !== 'success') failure = (result && result.message) || '打开日志失败';
        } catch (error) {
          failure = errorText(error, '打开日志失败');
        }
        if (!alive()) return;
        openLogButton.disabled = false;
        showFeedback(failure, 'error');
      }

      function openBindings() {
        const parent = getParentHandle();
        if (!alive() || !parent?.isOpen() || !parent.isTop()) return;
        showFeedback('');
        const pushed = modalBridge.pushModal(parent, () => createInstitutionBindingsDialog());
        if (!pushed || pushed.status !== 'opened' || !pushed.handle) return;
        pushed.handle.closed.then((outcome) => {
          if (alive() && outcome && outcome.status === 'submitted') showFeedback('银行对照已保存', 'success');
        }).catch(() => {});
      }

      toggle.addEventListener('change', () => { saveEnabled(); });
      openLogButton.addEventListener('click', () => { openLog(); });
      bindingsButton.addEventListener('click', openBindings);
      render();

      return Object.freeze({
        // 每次进入本页都重新读取启用状态（余额文件无法还原时 Main 会自行停用）。
        enter() {
          if (state.destroyed || state.saving || state.loading) return state.loading;
          state.loading = loadSettings().finally(() => { state.loading = null; });
          return state.loading;
        },
        leave() {},
        isBusy: () => state.saving,
        destroy() {
          if (state.destroyed) return;
          state.destroyed = true;
          state.requestId += 1;
        }
      });
    }

    return Object.freeze({ mountAiSettings });
  }

  global.__aiSettingsDialogs = Object.freeze({ createAiSettingsDialogs });
  if (typeof module !== 'undefined' && module.exports) module.exports = global.__aiSettingsDialogs;
})(typeof window !== 'undefined' ? window : globalThis);
