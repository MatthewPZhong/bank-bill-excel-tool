'use strict';

// AI助手（v3.2.26，spec：changes/v3.2.26/feat/ai-assistant-floating-window/spec.md §4.3–§4.5）。
//   设置 → AI设置 →「AI助手」的读写、浮窗的显示与摆放、对话轮次的调度都经这里。
//   - 仅聊天：不调用任何工具，不读取、不发送本应用的业务数据；发出去的只有用户在浮窗里输入的文字
//     （直连网关时另含本次展开期间的对话历史）。
//   - 以「开启应用后台」为前提：后台未开启时拒绝启用；后台关闭时由 forceDisable 关闭并收起浮窗。
//   - 对话不登记为业务操作，不进入退出 / 升级的排空；退出时由 stopAllTurns 主动终止。
//   - 日志只记事件与错误类别，不记对话内容、密钥、会话 ID。

const { createAssistantSettings, AssistantSettingsError } = require('./settings');
const { createConversation } = require('./conversation');
const { createFloatWindow } = require('./float-window');
const { createWorkbuddyCliProvider } = require('./providers/workbuddy-cli');
const { createOpenAiGatewayProvider } = require('./providers/openai-gateway');
const { listModelSuggestions } = require('./model-suggestions');

function createAiAssistant({
  database,
  secretStore,
  floatWindowOptions,
  runtimeAllowed,
  isBackgroundActive,
  getWorkingDirectory,
  getHomeDirectory,
  env,
  platform,
  fetchImpl,
  onStateChanged,
  notifyUserActivity,
  appendActivityLogEntry,
  createFloatWindowImpl = createFloatWindow
}) {
  const settings = createAssistantSettings({ database, secretStore });
  const isRuntimeAllowed = () => (typeof runtimeAllowed === 'function' ? runtimeAllowed() === true : runtimeAllowed === true);

  function log(level, message, error) {
    if (typeof appendActivityLogEntry !== 'function') return;
    try {
      appendActivityLogEntry({
        level,
        source: 'main',
        domain: 'ai-assistant',
        message,
        // 只记错误类别；错误文本可能带模型服务返回的内容，不落日志
        details: error ? [error && error.code ? String(error.code) : (error && error.name ? String(error.name) : 'Error')] : []
      });
    } catch (_logError) {
      // 留痕失败不影响对话
    }
  }

  function stateChanged() {
    if (typeof onStateChanged !== 'function') return;
    try {
      onStateChanged();
    } catch (_error) {
      // 托盘菜单刷新失败不影响设置结果
    }
  }

  // 写主库前先按用户活动处理：空闲整理恰好在主窗口隐藏时运行，而主库没有 busy_timeout。
  function touchUserActivity() {
    if (typeof notifyUserActivity !== 'function') return;
    try {
      notifyUserActivity();
    } catch (_error) {
      // 同上
    }
  }

  const providers = {
    workbuddy: createWorkbuddyCliProvider({
      getConfig: () => {
        const current = settings.read();
        return { model: current.workbuddyModel, sessionId: current.workbuddySessionId, cliPath: current.workbuddyCliPath };
      },
      getWorkingDirectory,
      env,
      platform,
      // 「指定会话」留空时，首次对话创建的会话 ID 回填到设置
      onSessionId: (sessionId) => {
        try {
          touchUserActivity();
          settings.setWorkbuddySessionId(sessionId);
        } catch (error) {
          log('warning', 'AI助手会话 ID 未能保存', error);
        }
      }
    }),
    gateway: createOpenAiGatewayProvider({
      getConfig: () => {
        const current = settings.read();
        return { baseUrl: current.gatewayBaseUrl, model: current.gatewayModel, apiKey: settings.readGatewayApiKey() };
      },
      fetchImpl
    })
  };

  let floatWindow = null;
  const conversation = createConversation({
    getProvider: () => providers[settings.read().provider],
    emit: (event) => { if (floatWindow) floatWindow.send(event); },
    onError: (error) => log('warning', 'AI助手对话失败', error)
  });

  floatWindow = createFloatWindowImpl({
    ...floatWindowOptions,
    platform,
    getSizes: () => {
      const current = settings.read();
      return { dotDiameter: current.dotDiameter, capsuleWidth: current.capsuleWidth };
    },
    getSavedPosition: () => settings.read().windowPosition,
    savePosition: (position) => {
      try {
        touchUserActivity();
        settings.setWindowPosition(position);
      } catch (error) {
        log('warning', 'AI助手浮窗位置未能保存', error);
      }
    },
    onClosed: () => conversation.reset()
  });

  function backgroundActive() {
    return typeof isBackgroundActive === 'function' && isBackgroundActive() === true;
  }

  function publicSettings() {
    return {
      status: 'success',
      ...settings.toPublic(),
      backgroundActive: backgroundActive(),
      encryptionAvailable: Boolean(secretStore) && secretStore.isAvailable()
    };
  }

  function failure(error, fallback) {
    if (error instanceof AssistantSettingsError) {
      return { ...publicSettings(), status: 'error', field: error.field, message: error.message };
    }
    throw Object.assign(new Error(fallback), { cause: error });
  }

  function syncWindow() {
    const shouldShow = isRuntimeAllowed() && backgroundActive() && settings.read().enabled;
    if (shouldShow) floatWindow.show();
    else {
      conversation.reset();
      floatWindow.destroy();
    }
    return shouldShow;
  }

  function getSettings() {
    return publicSettings();
  }

  function setEnabled(enabled) {
    const wanted = enabled === true;
    if (wanted && !backgroundActive()) {
      return { ...publicSettings(), status: 'error', field: 'enabled', message: '需先在 通用设置 勾选「开启应用后台」' };
    }
    touchUserActivity();
    settings.setEnabled(wanted);
    try {
      syncWindow();
    } catch (error) {
      settings.setEnabled(false);
      conversation.reset();
      floatWindow.destroy();
      stateChanged();
      log('error', 'AI助手浮窗未能显示', error);
      return { ...publicSettings(), status: 'error', field: 'enabled', message: '浮窗未能显示，未启用 AI助手' };
    }
    stateChanged();
    return publicSettings();
  }

  function saveSettings(patch) {
    try {
      touchUserActivity();
      settings.savePatch(patch);
    } catch (error) {
      return failure(error, '保存 AI助手 设置失败');
    }
    const fields = Object.keys(patch || {});
    if (fields.some((field) => field === 'dotDiameter' || field === 'capsuleWidth')) floatWindow.refresh();
    if (fields.includes('idleSeconds')) floatWindow.send({ type: 'config', idleSeconds: settings.read().idleSeconds });
    // 换接入方式、换会话后，之前的上下文不再适用
    if (fields.some((field) => field === 'provider' || field === 'workbuddySessionId')) conversation.reset();
    return publicSettings();
  }

  function setGatewayApiKey(apiKey) {
    try {
      touchUserActivity();
      settings.setGatewayApiKey(apiKey);
    } catch (error) {
      return failure(error, '保存 API Key 失败');
    }
    return publicSettings();
  }

  function newSession() {
    touchUserActivity();
    settings.setWorkbuddySessionId('');
    conversation.reset();
    return publicSettings();
  }

  function listModels() {
    return {
      status: 'success',
      models: listModelSuggestions({ homeDir: typeof getHomeDirectory === 'function' ? getHomeDirectory() : '', env })
    };
  }

  // 应用启动完成后调用。
  function start() {
    if (!isRuntimeAllowed()) return false;
    try {
      return syncWindow();
    } catch (error) {
      log('warning', 'AI助手浮窗未能显示', error);
      return false;
    }
  }

  // 「开启应用后台」被取消时调用。
  function forceDisable() {
    conversation.reset();
    floatWindow.destroy();
    if (settings.read().enabled) settings.setEnabled(false);
    stateChanged();
  }

  // ---- 浮窗页面的入口：调用方已确认消息来自浮窗 ----

  function getWindowConfig() {
    return { ...floatWindow.describe(), type: 'config', idleSeconds: settings.read().idleSeconds, generating: conversation.isGenerating() };
  }

  function sendMessage(text) {
    return conversation.send(text);
  }

  function cancelTurn() {
    return { cancelled: conversation.cancel() };
  }

  function applyWindowLayout(request) {
    floatWindow.applyLayout(request);
  }

  function dragWindow(request) {
    floatWindow.drag(request);
  }

  function collapseWindow() {
    conversation.reset();
    floatWindow.applyLayout({ mode: 'dot' });
  }

  // 同步、不抛错：退出清理的第一步。
  function stopAllTurns() {
    try {
      conversation.reset();
    } catch (_error) {
      // 退出流程不被对话清理打断
    }
  }

  function dispose() {
    stopAllTurns();
    try {
      floatWindow.destroy();
    } catch (_error) {
      // 同上
    }
  }

  return Object.freeze({
    applyWindowLayout,
    cancelTurn,
    collapseWindow,
    dispose,
    dragWindow,
    forceDisable,
    getMenuState: () => ({ checked: settings.read().enabled, available: true }),
    getSettings,
    getWindowConfig,
    isWindowSender: (sender) => floatWindow.isSender(sender),
    listModels,
    newSession,
    saveSettings,
    sendMessage,
    setEnabled,
    setGatewayApiKey,
    start,
    stopAllTurns
  });
}

module.exports = {
  createAiAssistant
};
