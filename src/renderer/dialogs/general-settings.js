(function initGeneralSettingsDialogs(global) {
  'use strict';

  // 设置 → 通用设置（v3.2.26，spec：changes/v3.2.26/feat/ai-assistant-floating-window/spec.md §4.1、§4.2）。
  //   两个勾选框：「开机自启动」（默认不勾选，状态以系统登记为准）、「开启应用后台」（默认勾选）。
  //   - 视图由设置弹窗挂载到自己的 pane；状态直接向 Main 读写，进入本栏才读取。
  //   - 勾选状态以 Main 返回的结果为准：保存未返回前两个勾选框都不可用，保存失败时恢复原状态并在本页提示。
  //   - 取消「开启应用后台」会由 Main 同步关闭 AI助手（AI设置 页下次进入时重新读取）。

  function errorText(error, fallback) {
    if (error && typeof error === 'object' && error.message) return String(error.message);
    const text = String(error || '').trim();
    return text || fallback;
  }

  function createGeneralSettingsDialogs({ api }) {
    const generalApi = (api && api.generalSettings) || null;

    function requireApi(method) {
      if (!generalApi || typeof generalApi[method] !== 'function') throw new Error('通用设置暂不可用');
      return generalApi;
    }

    function mountGeneralSettings(pane) {
      const state = {
        backgroundEnabled: true,
        launchAtLogin: false,
        launchAtLoginSupported: false,
        launchAtLoginReason: '',
        loaded: false,
        loading: null,
        saving: false,
        requestId: 0,
        destroyed: false
      };

      pane.innerHTML = `
        <div class="app-update-pane-scroll">
          <h3 id="generalSettingsHeading" class="app-settings-pane-heading">通用设置</h3>
          <div class="template-center-feedback general-settings-feedback" data-role="general-settings-feedback" role="status" aria-live="polite" hidden></div>
          <div class="app-update-settings-body">
            <div class="app-update-settings-row">
              <span class="app-update-settings-label" id="launchAtLoginLabel">开机自启动</span>
              <span class="general-settings-control">
                <span class="general-settings-note notice-box is-inline" data-tone="warning" data-role="launch-at-login-note" hidden></span>
                <label class="app-update-toggle">
                  <input type="checkbox" data-role="launch-at-login" aria-labelledby="launchAtLoginLabel" disabled />
                </label>
              </span>
            </div>
            <div class="app-update-settings-row">
              <span class="app-update-settings-label" id="backgroundEnabledLabel">开启应用后台</span>
              <label class="app-update-toggle">
                <input type="checkbox" data-role="background-enabled" aria-labelledby="backgroundEnabledLabel" disabled />
              </label>
            </div>
          </div>
        </div>`;

      const feedbackEl = pane.querySelector('[data-role="general-settings-feedback"]');
      const launchToggle = pane.querySelector('[data-role="launch-at-login"]');
      const launchNote = pane.querySelector('[data-role="launch-at-login-note"]');
      const backgroundToggle = pane.querySelector('[data-role="background-enabled"]');

      const alive = () => !state.destroyed && pane.isConnected;

      function showFeedback(message, tone = 'info') {
        const text = String(message || '').trim();
        feedbackEl.hidden = !text;
        feedbackEl.dataset.tone = tone;
        feedbackEl.setAttribute('role', tone === 'error' ? 'alert' : 'status');
        feedbackEl.textContent = text;
      }

      function applyResult(result) {
        state.backgroundEnabled = result.backgroundEnabled === true;
        state.launchAtLogin = result.launchAtLogin === true;
        state.launchAtLoginSupported = result.launchAtLoginSupported === true;
        state.launchAtLoginReason = String(result.launchAtLoginReason || '');
      }

      function render() {
        const locked = !state.loaded || state.saving;
        launchToggle.checked = state.launchAtLogin;
        launchToggle.disabled = locked || !state.launchAtLoginSupported;
        backgroundToggle.checked = state.backgroundEnabled;
        backgroundToggle.disabled = locked;
        const note = state.loaded && !state.launchAtLoginSupported ? state.launchAtLoginReason : '';
        launchNote.hidden = !note;
        launchNote.textContent = note;
      }

      async function loadSettings() {
        const requestId = ++state.requestId;
        try {
          const result = await requireApi('get').get();
          if (!alive() || requestId !== state.requestId) return;
          if (!result || result.status !== 'success') throw new Error((result && result.message) || '读取通用设置失败');
          applyResult(result);
          state.loaded = true;
          showFeedback('');
        } catch (error) {
          if (!alive() || requestId !== state.requestId) return;
          showFeedback(errorText(error, '读取通用设置失败'), 'error');
        }
        render();
      }

      // 两个勾选框共用一条保存通路：同一时刻只保存一项。
      async function save(toggle, method, fallback) {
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
          const result = await requireApi(method)[method](wanted);
          // 失败结果里也带着当前实际状态，一并采用
          if (result && typeof result.backgroundEnabled === 'boolean') applyResult(result);
          if (!result || result.status !== 'success') failure = (result && result.message) || fallback;
        } catch (error) {
          failure = errorText(error, fallback);
        }
        state.saving = false;
        if (!alive()) return;
        showFeedback(failure, 'error');
        render();
      }

      launchToggle.addEventListener('change', () => { save(launchToggle, 'setLaunchAtLogin', '保存「开机自启动」失败'); });
      backgroundToggle.addEventListener('change', () => { save(backgroundToggle, 'setBackgroundEnabled', '保存「开启应用后台」失败'); });
      render();

      return Object.freeze({
        // 每次进入本栏都重新读取（开机自启动可能被用户在系统设置里改掉）。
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

    return Object.freeze({ mountGeneralSettings });
  }

  global.__generalSettingsDialogs = Object.freeze({ createGeneralSettingsDialogs });
  if (typeof module !== 'undefined' && module.exports) module.exports = global.__generalSettingsDialogs;
})(typeof window !== 'undefined' ? window : globalThis);
