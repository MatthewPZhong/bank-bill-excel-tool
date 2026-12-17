(function initAiSettingsDialogs(global) {
  'use strict';

  // 设置 → AI设置（v3.2.25，spec：changes/v3.2.25/feat/billflow-automation/spec.md §4.1、§4.2）。
  //   页面只有「自动化」一节：启用勾选框；勾选后才显示「活动日志」（打开自动化日志 txt）与「银行对照」
  //   （银行代码 → 渠道 / 普通模板，Billflow 的任务据此确定范围）两行。
  //   v3.2.31 另有勾选框「单批次多渠道分开导出明细/余额账单」（默认不勾选），决定 Billflow 任务合并交付还是每个渠道各一份。
  //   - 视图由设置弹窗挂载到自己的 pane；启用状态、日志、银行对照都直接向 Main 读写，不依赖网银账单面板的状态。
  //   - 勾选状态以 Main 返回的结果为准：保存未返回前勾选框不可用，保存失败时恢复原状态并在本页提示。
  // v3.2.26 在「自动化」下方增加「AI助手」一节（spec：changes/v3.2.26/feat/ai-assistant-floating-window/spec.md §4.3）：
  //   启用、缩回时间、圆点直径、胶囊宽度、接入方式、默认模型、指定会话等。
  //   - 输入框点框外即保存（change）；数字框填的不是范围内的整数时清空，并在框旁弹出红色提醒，
  //     鼠标不在该输入框上时提醒自动消失；已保存的值不变（清空后的占位文字就是当前生效值）。
  //   - 各项保存排成一条队列逐个提交，与「自动化」一节的读写互不影响。
  //   - API Key 只写不读：页面只知道「已设置 / 未设置」。
  // v3.2.27 增加「对话框高度」与「浮窗颜色」（spec：changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md）：
  //   颜色用调色盘选，拖动时即时保存（浮窗跟着变色）；【恢复默认】存空值，默认色时不显示。

  // 校验提醒在鼠标离开输入框后保留的时长
  const ASSISTANT_BUBBLE_LINGER_MS = 3000;
  const ASSISTANT_NUMBER_FIELDS = Object.freeze(['idleSeconds', 'dotDiameter', 'capsuleWidth', 'replyHeight']);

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
        label: channel.displayName || channel.name,
        ownerKind: 'channel',
        ownerId: Number(channel.id)
      })),
      templates: templateList.filter((template) => !template.channelId).map((template) => ({
        key: `template:${Number(template.id)}`,
        label: template.displayName || template.name,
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
        <p class="automation-bindings-note notice-box">Billflow 任务里的银行代码对应哪些渠道。一个银行代码可以对应多行；任务会处理该银行代码下的全部渠道。</p>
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
            <button class="primary-btn small" type="button" data-action="save">保存</button>
            <button class="secondary-btn small" type="button" data-action="back">返回</button>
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

    const assistantApi = api.aiAssistant || null;

    function requireAssistantApi(method) {
      if (!assistantApi || typeof assistantApi[method] !== 'function') throw new Error('AI助手 设置暂不可用');
      return assistantApi;
    }

    function assistantFieldRow({ field, label, unit = '', wide = false, provider = '', placeholder = '', list = '', type = 'text', after = '' }) {
      return `
            <div class="app-update-settings-row"${provider ? ` data-provider-row="${provider}"` : ''}>
              <span class="app-update-settings-label" id="aiAssistantLabel-${field}">${label}</span>
              <span class="ai-assistant-control">
                <span class="ai-assistant-field${wide ? ' is-wide' : ''}">
                  <span class="ai-assistant-bubble" data-bubble-for="${field}" role="alert" hidden></span>
                  <input class="mapping-text-input ai-assistant-input" type="${type}" data-field="${field}" spellcheck="false"
                    autocomplete="${type === 'password' ? 'new-password' : 'off'}"${unit ? ' inputmode="numeric" maxlength="6"' : ''}
                    ${list ? `list="${list}"` : ''} placeholder="${placeholder}" aria-labelledby="aiAssistantLabel-${field}" disabled />
                  ${unit ? `<span class="ai-assistant-unit" aria-hidden="true">${unit}</span>` : ''}
                </span>
                ${after}
              </span>
            </div>`;
    }

    // 「AI助手」一节：挂在 AI设置 页的滚动区里，自己读写 Main。
    function mountAssistantSection(host, { paneAlive }) {
      const state = {
        settings: null,
        loaded: false,
        loading: null,
        requestId: 0,
        destroyed: false,
        toggling: false,
        keyBusy: false,
        sessionBusy: false,
        saveLoop: null,
        // 接口地址保存失败的次数：保存 API Key 前后对比，判断刚改的地址是否落定
        urlSaveFailures: 0,
        // 开始填写 API Key 那一刻页面上的接口地址与当时的失败次数：这个 Key 只属于那个地址
        keyBinding: null,
        // 已发出、还没返回的那一项与它的值：返回前它的输入框不回填旧值
        savingField: '',
        savingValue: undefined,
        pending: new Map(),
        // 因填写无效被清空的数字框：保持空白，直到用户重新填写或重新进入本页
        cleared: new Set()
      };

      host.innerHTML = `
          <h3 id="aiAssistantHeading" class="app-settings-pane-heading ai-settings-section-heading ai-assistant-heading">AI助手</h3>
          <div class="template-center-feedback ai-settings-feedback" data-role="ai-assistant-feedback" role="status" aria-live="polite" hidden></div>
          <div class="app-update-settings-body">
            <div class="app-update-settings-row">
              <span class="app-update-settings-label" id="aiAssistantEnabledLabel">启用</span>
              <span class="ai-assistant-control">
                <span class="ai-assistant-note notice-box is-inline" data-role="ai-assistant-enabled-note" hidden>需先在 通用设置 勾选「开启应用后台」</span>
                <label class="app-update-toggle">
                  <input type="checkbox" data-role="ai-assistant-enabled" aria-labelledby="aiAssistantEnabledLabel" disabled />
                </label>
              </span>
            </div>
            ${assistantFieldRow({ field: 'idleSeconds', label: '缩回时间', unit: 's' })}
            ${assistantFieldRow({ field: 'dotDiameter', label: '圆点直径', unit: 'px' })}
            ${assistantFieldRow({ field: 'capsuleWidth', label: '胶囊宽度', unit: 'px' })}
            ${assistantFieldRow({ field: 'replyHeight', label: '对话框高度', unit: 'px' })}
            <div class="app-update-settings-row">
              <span class="app-update-settings-label" id="aiAssistantLabel-color">浮窗颜色</span>
              <span class="ai-assistant-control">
                <button class="secondary-btn small" type="button" data-action="ai-assistant-reset-color" hidden>恢复默认</button>
                <span class="ai-assistant-field">
                  <span class="ai-assistant-bubble" data-bubble-for="color" role="alert" hidden></span>
                  <input class="ai-assistant-color" type="color" data-field="color" aria-labelledby="aiAssistantLabel-color" disabled />
                  <span class="ai-assistant-unit" aria-hidden="true"></span>
                </span>
              </span>
            </div>
            <div class="app-update-settings-row">
              <span class="app-update-settings-label" id="aiAssistantProviderLabel">接入方式</span>
              <select class="mapping-select ai-assistant-select" data-role="ai-assistant-provider" aria-labelledby="aiAssistantProviderLabel" disabled>
                <option value="workbuddy">WorkBuddy</option>
                <option value="gateway">直连模型接口</option>
              </select>
            </div>
            ${assistantFieldRow({ field: 'workbuddyModel', label: '默认模型', wide: true, provider: 'workbuddy', list: 'aiAssistantModelOptions' })}
            ${assistantFieldRow({
              field: 'workbuddySessionId', label: '指定会话', wide: true, provider: 'workbuddy', placeholder: '留空则首次对话时自动创建',
              after: '<button class="secondary-btn small" type="button" data-action="ai-assistant-new-session" disabled>新建会话</button>'
            })}
            ${assistantFieldRow({ field: 'workbuddyCliPath', label: '命令行路径', wide: true, provider: 'workbuddy', placeholder: '留空则自动查找 codebuddy' })}
            ${assistantFieldRow({ field: 'gatewayBaseUrl', label: '接口地址', wide: true, provider: 'gateway', placeholder: 'https://…/v1' })}
            ${assistantFieldRow({ field: 'gatewayModel', label: '默认模型', wide: true, provider: 'gateway' })}
            ${assistantFieldRow({
              field: 'gatewayApiKey', label: 'API Key', wide: true, provider: 'gateway', type: 'password',
              after: '<button class="secondary-btn small" type="button" data-action="ai-assistant-clear-key" hidden>清除</button>'
            })}
          </div>
          <datalist id="aiAssistantModelOptions"></datalist>`;

      const feedbackEl = host.querySelector('[data-role="ai-assistant-feedback"]');
      const toggle = host.querySelector('[data-role="ai-assistant-enabled"]');
      const enabledNote = host.querySelector('[data-role="ai-assistant-enabled-note"]');
      const providerSelect = host.querySelector('[data-role="ai-assistant-provider"]');
      const modelOptions = host.querySelector('#aiAssistantModelOptions');
      const newSessionButton = host.querySelector('[data-action="ai-assistant-new-session"]');
      const clearKeyButton = host.querySelector('[data-action="ai-assistant-clear-key"]');
      const resetColorButton = host.querySelector('[data-action="ai-assistant-reset-color"]');
      const colorInput = host.querySelector('[data-field="color"]');
      const keyInput = host.querySelector('[data-field="gatewayApiKey"]');
      const settingInputs = Array.from(host.querySelectorAll('[data-field]')).filter((input) => input !== keyInput);
      const providerRows = Array.from(host.querySelectorAll('[data-provider-row]'));
      const isNumberField = (field) => ASSISTANT_NUMBER_FIELDS.includes(field);

      const alive = () => !state.destroyed && paneAlive();

      function showFeedback(message, tone = 'info') {
        const text = String(message || '').trim();
        feedbackEl.hidden = !text;
        feedbackEl.dataset.tone = tone;
        feedbackEl.setAttribute('role', tone === 'error' ? 'alert' : 'status');
        feedbackEl.textContent = text;
      }

      // 红色校验提醒：鼠标停在输入框上时一直显示，不在框上时过一会儿自动消失；重新输入即消失。
      const bubbleTimers = new Map();
      const hoveredFields = new Set();
      const bubbleFor = (field) => host.querySelector(`[data-bubble-for="${field}"]`);

      function hideBubble(field) {
        clearTimeout(bubbleTimers.get(field));
        bubbleTimers.delete(field);
        const bubble = bubbleFor(field);
        if (bubble) bubble.hidden = true;
      }

      function armBubble(field) {
        clearTimeout(bubbleTimers.get(field));
        bubbleTimers.set(field, setTimeout(() => hideBubble(field), ASSISTANT_BUBBLE_LINGER_MS));
      }

      function showBubble(field, message) {
        const bubble = bubbleFor(field);
        if (!bubble) return;
        bubble.textContent = message;
        bubble.hidden = false;
        if (hoveredFields.has(field)) clearTimeout(bubbleTimers.get(field));
        else armBubble(field);
      }

      function render() {
        const current = state.settings;
        const ready = state.loaded && Boolean(current);
        const provider = ready ? current.provider : 'workbuddy';
        toggle.checked = ready && current.enabled === true;
        // 后台未开启时不能启用；已启用的仍可取消
        toggle.disabled = !ready || state.toggling || (!current.backgroundActive && !current.enabled);
        enabledNote.hidden = !ready || current.backgroundActive === true;
        providerSelect.disabled = !ready;
        if (ready && !state.pending.has('provider') && state.savingField !== 'provider') providerSelect.value = provider;
        providerRows.forEach((row) => { row.hidden = row.dataset.providerRow !== provider; });
        settingInputs.forEach((input) => {
          const field = input.dataset.field;
          // 【新建会话】进行中不让再改指定会话：两者的先后以点击顺序为准
          input.disabled = !ready || (field === 'workbuddySessionId' && state.sessionBusy);
          if (!ready) return;
          if (isNumberField(field)) input.placeholder = String(current[field]);
          // 正在编辑、等待保存或刚被清空的框不回填
          if (host.ownerDocument.activeElement === input || state.pending.has(field) || state.savingField === field || state.cleared.has(field)) return;
          input.value = String(current[field] === null || current[field] === undefined ? '' : current[field]);
        });
        const canStoreKey = ready && current.encryptionAvailable === true;
        keyInput.disabled = !canStoreKey || state.keyBusy;
        keyInput.placeholder = !ready ? '' : (!canStoreKey ? '系统加密不可用，无法保存' : (current.hasGatewayApiKey ? '已设置，填写新值可替换' : '未设置'));
        clearKeyButton.hidden = !ready || current.hasGatewayApiKey !== true;
        clearKeyButton.disabled = state.keyBusy;
        newSessionButton.disabled = !ready || state.sessionBusy;
        // 已是默认色（且没有待保存的新颜色）时不显示【恢复默认】
        const colorPending = state.pending.has('color') || state.savingField === 'color';
        resetColorButton.hidden = !ready || (!colorPending && current.color === current.defaultColor);
      }

      // Main 的成功与失败结果都带着当前实际设置；系统异常的结果不带，保持原样。
      function adopt(result) {
        if (result && typeof result.enabled === 'boolean' && result.limits) state.settings = result;
      }

      async function loadModels() {
        let models = [];
        try {
          const result = await requireAssistantApi('listModels').listModels();
          if (result && result.status === 'success' && Array.isArray(result.models)) models = result.models;
        } catch (_error) {
          // 建议项读不到不影响手动填写
        }
        if (!alive()) return;
        modelOptions.textContent = '';
        models.forEach((model) => {
          if (!model || !model.id) return;
          const option = host.ownerDocument.createElement('option');
          option.value = String(model.id);
          if (model.name && model.name !== model.id) option.label = String(model.name);
          modelOptions.appendChild(option);
        });
      }

      async function loadSettings() {
        const requestId = ++state.requestId;
        try {
          const result = await requireAssistantApi('getSettings').getSettings();
          if (!alive() || requestId !== state.requestId) return;
          if (!result || result.status !== 'success') throw new Error((result && result.message) || '读取 AI助手 设置失败');
          adopt(result);
          state.loaded = Boolean(state.settings);
          state.cleared.clear();
          showFeedback('');
        } catch (error) {
          if (!alive() || requestId !== state.requestId) return;
          showFeedback(errorText(error, '读取 AI助手 设置失败'), 'error');
        }
        render();
      }

      function rejectField(field, message) {
        const input = settingInputs.find((item) => item.dataset.field === field);
        if (!input && field !== 'gatewayApiKey') {
          showFeedback(message, 'error');
          return;
        }
        if (input && isNumberField(field)) {
          state.cleared.add(field);
          input.value = '';
        }
        showBubble(field, message);
      }

      async function drainSaves() {
        while (state.pending.size && !state.destroyed) {
          const [field, value] = state.pending.entries().next().value;
          state.pending.delete(field);
          // 颜色在上一次保存期间被拖走又拖回来：排队的就是已保存的颜色，不再重复写（上一次失败时已保存的仍是旧色，照常重试）
          if (field === 'color' && state.settings && value === state.settings.color) continue;
          state.savingField = field;
          state.savingValue = value;
          state.requestId += 1;
          let result = null;
          let failure = '';
          try {
            result = await requireAssistantApi('saveSettings').saveSettings({ patch: { [field]: value } });
            if (!result || result.status !== 'success') failure = (result && result.message) || '保存 AI助手 设置失败';
          } catch (error) {
            failure = errorText(error, '保存 AI助手 设置失败');
          }
          state.savingField = '';
          state.savingValue = undefined;
          if (!alive()) return;
          if (failure && field === 'gatewayBaseUrl') state.urlSaveFailures += 1;
          adopt(result);
          if (!failure) showFeedback('');
          else if (result && result.field === field) rejectField(field, failure);
          else showFeedback(failure, 'error');
          render();
          // 接口地址换到了另一个服务：Main 已清除原来的 API Key，在 Key 一栏说明
          if (!failure && result && result.gatewayKeyCleared === true) {
            showBubble('gatewayApiKey', '接口地址已更换，原 API Key 已清除，请重新填写');
          }
        }
      }

      function queueSave(field, value) {
        if (!state.loaded) return;
        state.pending.set(field, value);
        if (!state.saveLoop) {
          state.saveLoop = drainSaves().finally(() => {
            state.saveLoop = null;
            if (alive()) render();
          });
        }
      }

      // 调色盘：拖动（input）与关闭（change）都提交当前颜色；与排队中、保存中或已保存的颜色相同时不再提交
      function queueColor(value) {
        if (!state.loaded) return;
        let latest = state.settings.color;
        if (state.pending.has('color')) latest = state.pending.get('color');
        else if (state.savingField === 'color') latest = state.savingValue;
        if (value === latest) return;
        queueSave('color', value);
      }

      function commitInput(input) {
        if (!state.loaded) return;
        const field = input.dataset.field;
        hideBubble(field);
        if (field === 'color') {
          queueColor(input.value);
          return;
        }
        if (!isNumberField(field)) {
          queueSave(field, input.value.trim());
          return;
        }
        const limit = state.settings.limits[field];
        const text = input.value.trim();
        const value = /^\d{1,6}$/.test(text) ? Number(text) : NaN;
        if (!Number.isInteger(value) || value < limit.min || value > limit.max) {
          rejectField(field, `请输入 ${limit.min}–${limit.max} 的整数`);
          return;
        }
        state.cleared.delete(field);
        queueSave(field, value);
      }

      async function saveEnabled() {
        if (!state.loaded || state.toggling) {
          render();
          return;
        }
        const wanted = toggle.checked;
        state.toggling = true;
        state.requestId += 1;
        render();
        toggle.checked = wanted;
        let result = null;
        let failure = '';
        try {
          result = await requireAssistantApi('setEnabled').setEnabled(wanted);
          if (!result || result.status !== 'success') failure = (result && result.message) || '保存 AI助手 启用状态失败';
        } catch (error) {
          failure = errorText(error, '保存 AI助手 启用状态失败');
        }
        state.toggling = false;
        if (!alive()) return;
        adopt(result);
        showFeedback(failure, 'error');
        render();
      }

      function currentKeyBinding() {
        const urlInput = settingInputs.find((item) => item.dataset.field === 'gatewayBaseUrl');
        return { baseUrl: urlInput ? urlInput.value.trim() : '', failures: state.urlSaveFailures };
      }

      async function saveKey(apiKey) {
        if (!state.loaded || state.keyBusy) return;
        hideBubble('gatewayApiKey');
        state.keyBusy = true;
        // 这个 Key 属于用户开始填写它时页面上的那个接口地址（没有记录时取此刻的）；之后地址框被恢复成别的值也不改变归属
        const binding = state.keyBinding || currentKeyBinding();
        state.keyBinding = null;
        render();
        // 先等排队中的保存（可能正是刚改的接口地址）落定
        const urlFailuresBefore = binding.failures;
        while (state.saveLoop) {
          try {
            await state.saveLoop;
          } catch (_error) {
            // 保存队列的失败已各自提示
          }
        }
        if (!alive()) return;
        if (apiKey && state.urlSaveFailures !== urlFailuresBefore) {
          // 刚改的接口地址没保存成：这个 Key 是给新地址的，不能记到原地址名下
          state.keyBusy = false;
          keyInput.value = '';
          render();
          showBubble('gatewayApiKey', '接口地址未保存，API Key 也未保存；请先确认接口地址');
          return;
        }
        state.requestId += 1;
        let result = null;
        let failure = '';
        try {
          // 连同填写时页面上的接口地址一起交给 Main 核对：它与已保存的地址不是同一个服务就不保存
          result = await requireAssistantApi('setGatewayKey').setGatewayKey({ apiKey, baseUrl: binding.baseUrl });
          if (!result || result.status !== 'success') failure = (result && result.message) || '保存 API Key 失败';
        } catch (error) {
          failure = errorText(error, '保存 API Key 失败');
        }
        state.keyBusy = false;
        if (!alive()) return;
        // 不论成败都不把填过的 Key 留在页面上
        keyInput.value = '';
        adopt(result);
        if (!failure) showFeedback('');
        else if (result && result.field === 'gatewayApiKey') rejectField('gatewayApiKey', failure);
        else showFeedback(failure, 'error');
        render();
      }

      async function newSession() {
        if (!state.loaded || state.sessionBusy) return;
        state.sessionBusy = true;
        state.pending.delete('workbuddySessionId');
        render();
        // 已经发出去的会话 ID 保存撤不回来：等它落定再新建，否则它可能晚于新建写回原来的 ID
        while (state.saveLoop) {
          try {
            await state.saveLoop;
          } catch (_error) {
            // 保存队列的失败已各自提示
          }
        }
        if (!alive()) return;
        state.requestId += 1;
        let result = null;
        let failure = '';
        try {
          result = await requireAssistantApi('newSession').newSession();
          if (!result || result.status !== 'success') failure = (result && result.message) || '新建会话失败';
        } catch (error) {
          failure = errorText(error, '新建会话失败');
        }
        state.sessionBusy = false;
        if (!alive()) return;
        adopt(result);
        if (failure) showFeedback(failure, 'error');
        else showFeedback('已清空指定会话，下次对话时自动新建', 'success');
        render();
      }

      toggle.addEventListener('change', () => { saveEnabled(); });
      providerSelect.addEventListener('change', () => { queueSave('provider', providerSelect.value); });
      newSessionButton.addEventListener('click', () => { newSession(); });
      clearKeyButton.addEventListener('click', () => { saveKey(''); });
      // 调色盘拖动时即时保存（同一项排队合并，只提交最新的颜色），浮窗跟着变色
      colorInput.addEventListener('input', () => {
        queueColor(colorInput.value);
        render();
      });
      resetColorButton.addEventListener('click', () => {
        if (!state.loaded) return;
        hideBubble('color');
        colorInput.value = state.settings.defaultColor;
        queueColor('');
        render();
      });
      keyInput.addEventListener('change', () => {
        if (keyInput.value.trim()) saveKey(keyInput.value.trim());
      });
      keyInput.addEventListener('input', () => {
        if (!keyInput.value) state.keyBinding = null;
        else if (!state.keyBinding) state.keyBinding = currentKeyBinding();
      });
      settingInputs.concat(keyInput).forEach((input) => {
        const field = input.dataset.field;
        input.addEventListener('input', () => {
          state.cleared.delete(field);
          hideBubble(field);
        });
        input.addEventListener('mouseenter', () => {
          hoveredFields.add(field);
          clearTimeout(bubbleTimers.get(field));
        });
        input.addEventListener('mouseleave', () => {
          hoveredFields.delete(field);
          const bubble = bubbleFor(field);
          if (bubble && !bubble.hidden) armBubble(field);
        });
      });
      settingInputs.forEach((input) => {
        input.addEventListener('change', () => { commitInput(input); });
        // 回车等同于点框外
        input.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' && !event.isComposing) input.blur();
        });
        input.addEventListener('blur', () => { if (alive()) render(); });
      });
      render();

      function enter() {
        if (state.destroyed || state.loading || state.toggling || state.saveLoop || state.keyBusy || state.sessionBusy) return state.loading;
        state.loading = loadSettings().finally(() => { state.loading = null; });
        loadModels();
        return state.loading;
      }

      // 启用状态可以在托盘里改，会话 ID 会在浮窗首次对话后自动填回：这些都发生在本窗口之外。
      // 回到本窗口时重读一次（正在编辑、等待保存的框照旧不回填）。
      const view = host.ownerDocument.defaultView;
      const onWindowFocus = () => {
        if (alive() && state.loaded && host.getClientRects().length > 0) enter();
      };
      if (view) view.addEventListener('focus', onWindowFocus);

      return Object.freeze({
        enter,
        isBusy: () => state.toggling || state.keyBusy || state.sessionBusy || Boolean(state.saveLoop) || state.pending.size > 0,
        destroy() {
          if (state.destroyed) return;
          state.destroyed = true;
          state.requestId += 1;
          if (view) view.removeEventListener('focus', onWindowFocus);
          bubbleTimers.forEach((timer) => clearTimeout(timer));
          bubbleTimers.clear();
        }
      });
    }

    function mountAiSettings(pane, { getParentHandle }) {
      const state = { enabled: false, splitByChannel: false, loaded: false, loading: null, saving: false, requestId: 0, destroyed: false };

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
            <div class="app-update-settings-row" data-role="automation-split-row" hidden>
              <span class="app-update-settings-label" id="automationSplitLabel">单批次多渠道分开导出明细/余额账单</span>
              <label class="app-update-toggle">
                <input type="checkbox" data-role="automation-split" aria-labelledby="automationSplitLabel" disabled />
              </label>
            </div>
          </div>
          <div data-role="ai-assistant-section"></div>
        </div>`;

      const toggle = pane.querySelector('[data-role="automation-enabled"]');
      const splitToggle = pane.querySelector('[data-role="automation-split"]');
      const splitRow = pane.querySelector('[data-role="automation-split-row"]');
      const feedbackEl = pane.querySelector('[data-role="ai-settings-feedback"]');
      const logRow = pane.querySelector('[data-role="automation-log-row"]');
      const bindingsRow = pane.querySelector('[data-role="automation-bindings-row"]');
      const openLogButton = pane.querySelector('[data-action="open-automation-log"]');
      const bindingsButton = pane.querySelector('[data-action="manage-automation-bindings"]');

      const alive = () => !state.destroyed && pane.isConnected;
      // v3.2.26：「AI助手」一节；未装配其接口时不显示
      const assistantSection = assistantApi
        ? mountAssistantSection(pane.querySelector('[data-role="ai-assistant-section"]'), { paneAlive: () => pane.isConnected })
        : null;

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
        splitRow.hidden = !state.enabled;
        splitToggle.checked = state.splitByChannel;
        splitToggle.disabled = !state.loaded || state.saving;
      }

      async function loadSettings() {
        const requestId = ++state.requestId;
        try {
          const result = await requireApi('getSettings').getSettings();
          if (!alive() || requestId !== state.requestId) return;
          if (!result || result.status !== 'success') throw new Error((result && result.message) || '读取自动化设置失败');
          state.enabled = result.enabled === true;
          state.splitByChannel = result.splitByChannel === true;
          state.loaded = true;
          showFeedback('');
        } catch (error) {
          if (!alive() || requestId !== state.requestId) return;
          showFeedback(errorText(error, '读取自动化设置失败'), 'error');
        }
        render();
      }

      // 两个勾选框同一写法：保存未返回前不可用，以 Main 返回的结果为准，失败时恢复原状态
      async function saveToggle(input, method, key) {
        if (!state.loaded || state.saving) {
          render();
          return;
        }
        const wanted = input.checked;
        state.saving = true;
        state.requestId += 1;
        render();
        input.checked = wanted;
        let failure = '';
        try {
          const result = await requireApi(method)[method](wanted);
          if (!result || result.status !== 'success') failure = (result && result.message) || '保存自动化设置失败';
          else state[key] = result[key] === true;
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

      toggle.addEventListener('change', () => { saveToggle(toggle, 'setEnabled', 'enabled'); });
      splitToggle.addEventListener('change', () => { saveToggle(splitToggle, 'setSplitByChannel', 'splitByChannel'); });
      openLogButton.addEventListener('click', () => { openLog(); });
      bindingsButton.addEventListener('click', openBindings);
      render();

      return Object.freeze({
        // 每次进入本页都重新读取启用状态（余额文件无法还原时 Main 会自行停用）。
        enter() {
          if (state.destroyed) return state.loading;
          // 「AI助手」一节每次进入也重新读取（后台是否开启可能已在 通用设置 里改过）
          const assistantLoading = assistantSection ? assistantSection.enter() : null;
          if (!state.saving && !state.loading) state.loading = loadSettings().finally(() => { state.loading = null; });
          return Promise.all([state.loading, assistantLoading]);
        },
        leave() {},
        isBusy: () => state.saving || Boolean(assistantSection && assistantSection.isBusy()),
        destroy() {
          if (state.destroyed) return;
          state.destroyed = true;
          state.requestId += 1;
          if (assistantSection) assistantSection.destroy();
        }
      });
    }

    return Object.freeze({ mountAiSettings });
  }

  global.__aiSettingsDialogs = Object.freeze({ createAiSettingsDialogs });
  if (typeof module !== 'undefined' && module.exports) module.exports = global.__aiSettingsDialogs;
})(typeof window !== 'undefined' ? window : globalThis);
