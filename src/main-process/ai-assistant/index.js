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
  isQuitting,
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

  // 首次对话创建的会话 ID 没能写进主库时（空闲整理占着写锁等）先留在内存：
  //   之后的提问照样续接这个会话，并在下一次读写设置时补写，不让同一会话悄悄断开。
  let pendingSessionId = '';

  function flushPendingSessionId() {
    if (!pendingSessionId) return;
    try {
      if (settings.read().workbuddySessionId) {
        pendingSessionId = '';
        return;
      }
      settings.setWorkbuddySessionId(pendingSessionId);
      pendingSessionId = '';
    } catch (_error) {
      // 仍写不进去：保留，下次再试
    }
  }

  function homeDirectory() {
    return typeof getHomeDirectory === 'function' ? getHomeDirectory() : '';
  }

  const providers = {
    workbuddy: createWorkbuddyCliProvider({
      getConfig: () => {
        const current = settings.read();
        return { model: current.workbuddyModel, sessionId: current.workbuddySessionId || pendingSessionId, cliPath: current.workbuddyCliPath };
      },
      getWorkingDirectory,
      env,
      platform,
      // 只接 WorkBuddy 的自定义模型：对照本机的自定义模型清单
      checkCustomModel: (model) => {
        const models = listModelSuggestions({ homeDir: homeDirectory(), env });
        return { listAvailable: models.length > 0, listed: models.some((item) => item.id === model) };
      },
      // 「指定会话」留空时，首次对话创建的会话 ID 回填到设置
      onSessionId: (sessionId) => {
        try {
          // 期间用户已填了别的会话：不覆盖
          if (settings.read().workbuddySessionId) return;
          pendingSessionId = sessionId;
          touchUserActivity();
          settings.setWorkbuddySessionId(sessionId);
          pendingSessionId = '';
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

  // 圆点直径与胶囊宽度：拖动、回复区随文字增高时每一帧都要用，缓存起来，只在保存设置后重读。
  let cachedSizes = null;
  function getSizes() {
    if (!cachedSizes) {
      const current = settings.read();
      cachedSizes = Object.freeze({ dotDiameter: current.dotDiameter, capsuleWidth: current.capsuleWidth });
    }
    return cachedSizes;
  }

  floatWindow = createFloatWindowImpl({
    ...floatWindowOptions,
    platform,
    getSizes,
    isQuitting: () => typeof isQuitting === 'function' && isQuitting() === true,
    // 浮窗页面没能加载出来：这次启用不算数，设置页与托盘同步为未启用
    onLoadFailed: () => {
      conversation.reset();
      try {
        settings.setEnabled(false);
      } catch (error) {
        log('warning', 'AI助手启用状态未能保存', error);
      }
      log('error', 'AI助手浮窗未能显示', Object.assign(new Error('load failed'), { code: 'FLOAT_WINDOW_LOAD_FAILED' }));
      stateChanged();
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
    flushPendingSessionId();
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
    const fields = Object.keys(patch && typeof patch === 'object' ? patch : {});
    let gatewayKeyCleared = false;
    try {
      touchUserActivity();
      // 接口地址换到另一个服务时，原服务的 API Key 在同一次保存里先被清除
      gatewayKeyCleared = settings.savePatch(patch).gatewayKeyCleared === true;
    } catch (error) {
      // 可能已写了一部分（如 Key 已清除而地址没写成）：对话上下文同样作废
      if (fields.some((field) => field === 'provider' || field === 'workbuddySessionId' || field === 'gatewayBaseUrl')) conversation.reset();
      return failure(error, '保存 AI助手 设置失败');
    }
    if (fields.some((field) => field === 'dotDiameter' || field === 'capsuleWidth')) {
      cachedSizes = null;
      floatWindow.refresh();
    }
    if (fields.includes('idleSeconds')) floatWindow.send({ type: 'config', idleSeconds: settings.read().idleSeconds });
    if (fields.includes('workbuddySessionId')) pendingSessionId = '';
    // 换接入方式、换会话、换接口地址后，之前的上下文不再适用（也不能带给另一个服务）
    if (fields.some((field) => field === 'provider' || field === 'workbuddySessionId' || field === 'gatewayBaseUrl')) conversation.reset();
    return gatewayKeyCleared ? { ...publicSettings(), gatewayKeyCleared: true } : publicSettings();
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
    // 先停掉当前轮：它迟到的会话 ID 不能再回填
    conversation.reset();
    pendingSessionId = '';
    settings.setWorkbuddySessionId('');
    return publicSettings();
  }

  function listModels() {
    return {
      status: 'success',
      models: listModelSuggestions({ homeDir: homeDirectory(), env })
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
    flushPendingSessionId();
    return conversation.send(text);
  }

  // 浮窗里的按键、点击也是用户在操作本软件：计入应用的空闲判定（模型输出不算）。
  function noteWindowActivity() {
    touchUserActivity();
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

  // 缩回即清空对话：页面一开始收回就调用；窗口等收回动画结束后由页面另行请求缩小。
  function collapseWindow() {
    conversation.reset();
  }

  // 同步、不抛错：退出清理的第一步。应用马上结束，子进程要当场强制结束，等不到延时重试。
  function stopAllTurns() {
    try {
      conversation.reset({ immediate: true });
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
    noteWindowActivity,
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
