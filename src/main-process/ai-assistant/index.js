'use strict';

// AI助手（v3.2.26，spec：changes/v3.2.26/feat/ai-assistant-floating-window/spec.md §4.3–§4.5）。
//   设置 → AI设置 →「AI助手」的读写、浮窗的显示与摆放、对话轮次的调度都经这里。
//   - 仅聊天：不调用任何工具，不读取、不发送本应用的业务数据；发出去的只有用户在浮窗里输入的文字
//     （直连网关时另含本次展开期间的对话历史）。
//   - 以「开启应用后台」为前提：后台未开启时拒绝启用；后台关闭时启用开关随后台开关同一事务写入，提交后由 handleBackgroundDisabled 收起浮窗。
//   - 对话不登记为业务操作，不进入退出 / 升级的排空；退出时由 stopAllTurns 主动终止。
//   - 日志只记事件与错误类别，不记对话内容、密钥、会话 ID。
//   - v3.2.27（spec：changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md）：浮窗右键菜单【聊天记录】【关闭】；
//     本次运行内的问答另留一份在内存（chat-log.js），只给【聊天记录】窗口显示，不落盘、不进日志、不发给模型。

const { createAssistantSettings, AssistantSettingsError, KEYS, gatewayOrigin, normalizeGatewayBaseUrl } = require('./settings');
const { createConversation } = require('./conversation');
const { createFloatWindow } = require('./float-window');
const { createChatLog } = require('./chat-log');
const { createHistoryWindow } = require('./history-window');
const { themeForColor } = require('./appearance');
const { createWorkbuddyCliProvider } = require('./providers/workbuddy-cli');
const { createOpenAiGatewayProvider } = require('./providers/openai-gateway');
const { findCustomModel, listModelSuggestions } = require('./model-suggestions');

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
  isQuitPending,
  appendActivityLogEntry,
  historyWindowOptions,
  createFloatWindowImpl = createFloatWindow,
  createHistoryWindowImpl = createHistoryWindow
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
      checkCustomModel: (model) => findCustomModel({ homeDir: homeDirectory(), env, id: model }),
      // 「指定会话」留空时，首次对话创建的会话 ID 回填到设置
      onSessionId: (sessionId) => {
        // 先记在内存里：下面读库、写库任何一步失败，下一问照样续接这个会话，并在之后补写
        pendingSessionId = sessionId;
        try {
          // 期间用户已填了别的会话：不覆盖
          if (settings.read().workbuddySessionId) {
            pendingSessionId = '';
            return;
          }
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
  // 本次运行内的问答（只在内存，供【聊天记录】窗口显示）
  const chatLog = createChatLog();
  const conversation = createConversation({
    getProvider: () => providers[settings.read().provider],
    emit: (event) => { if (floatWindow) floatWindow.send(event); },
    onError: (error) => log('warning', 'AI助手对话失败', error),
    onTurnStarted: (turn) => chatLog.begin(turn),
    onTurnFinished: (turn) => chatLog.finish(turn)
  });

  // 结束这段对话：停掉当前轮、清空发给模型的历史；聊天记录从下一问起另起一段（已有的记录保留）。
  function resetConversation(options) {
    try {
      conversation.reset(options);
    } finally {
      chatLog.startConversation();
    }
  }

  // 圆点直径、胶囊宽度、对话框高度：拖动、流式布局时都要用，缓存起来，只在保存设置后重读。
  let cachedSizes = null;
  function getSizes() {
    if (!cachedSizes) {
      const current = settings.read();
      cachedSizes = Object.freeze({ dotDiameter: current.dotDiameter, capsuleWidth: current.capsuleWidth, replyHeight: current.replyHeight });
    }
    return cachedSizes;
  }

  floatWindow = createFloatWindowImpl({
    ...floatWindowOptions,
    platform,
    getSizes,
    isQuitting: () => typeof isQuitting === 'function' && isQuitting() === true,
    // 页面加载完成（含重新加载）：新页面是空白对话，主进程里的对话一并清掉；
    //   并把缩回时间与配色直接推过去——页面自己来读可能被低内存屏障挡住而超时
    onPageLoaded: () => {
      resetConversation();
      try {
        const current = settings.read();
        floatWindow.send({ type: 'config', idleSeconds: current.idleSeconds, theme: themeForColor(current.color) });
      } catch (error) {
        log('warning', 'AI助手浮窗配置未能下发', error);
      }
    },
    // 浮窗页面没能加载出来：这次启用不算数，设置页与托盘同步为未启用
    onLoadFailed: (reason) => {
      // 页面进程崩溃时可能正有一轮在跑：直接强制结束，不等收尾
      resetConversation({ immediate: reason === 'crashed' });
      try {
        settings.setEnabled(false);
      } catch (error) {
        log('warning', 'AI助手启用状态未能保存', error);
      }
      if (reason === 'crashed') log('error', 'AI助手浮窗页面异常结束，已关闭 AI助手', Object.assign(new Error('renderer gone'), { code: 'FLOAT_WINDOW_CRASHED' }));
      else log('error', 'AI助手浮窗未能显示', Object.assign(new Error('load failed'), { code: 'FLOAT_WINDOW_LOAD_FAILED' }));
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
    onClosed: () => resetConversation(),
    // 右键菜单：【聊天记录】【关闭】
    contextMenu: () => buildContextMenu()
  });

  const historyWindow = createHistoryWindowImpl({
    ...historyWindowOptions,
    getWorkArea: () => floatWindow.workArea(),
    getSnapshot: () => chatLog.snapshot(),
    onLoadFailed: () => log('warning', 'AI助手聊天记录未能显示', Object.assign(new Error('load failed'), { code: 'HISTORY_WINDOW_LOAD_FAILED' }))
  });
  // 记录有变化时推给已打开的聊天记录窗口（没打开时什么也不做）
  chatLog.subscribe((event) => { historyWindow.send(event); });

  function openChatHistory() {
    try {
      historyWindow.show();
    } catch (error) {
      log('warning', 'AI助手聊天记录未能打开', error);
    }
  }

  // 右键【关闭】= 关掉 AI助手（与托盘取消勾选相同）：写库、收起浮窗、刷新托盘；写不进去时保持原样只记日志。
  function closeFromMenu() {
    try {
      setEnabled(false);
    } catch (error) {
      log('warning', 'AI助手未能关闭', error);
    }
  }

  function buildContextMenu() {
    return [
      { label: '聊天记录', click: () => openChatHistory() },
      { label: '关闭', click: () => closeFromMenu() }
    ];
  }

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
      resetConversation();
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
      resetConversation();
      floatWindow.destroy();
      stateChanged();
      log('error', 'AI助手浮窗未能显示', error);
      return { ...publicSettings(), status: 'error', field: 'enabled', message: '浮窗未能显示，未启用 AI助手' };
    }
    stateChanged();
    return publicSettings();
  }

  // 接入上下文换了（接入方式、接口地址、指定会话）：主进程的对话作废，浮窗里已显示的旧问答也清掉，
  //   否则下一问在界面上像是接着旧对话的追问，实际发给的却是没有这段上下文的新会话。
  function resetConversationContext() {
    resetConversation();
    floatWindow.send({ type: 'reset' });
  }

  function saveSettings(patch) {
    const fields = Object.keys(patch && typeof patch === 'object' ? patch : {});
    let gatewayKeyCleared = false;
    // 接入上下文：这三项的生效值（规范化之后）变了才算换了对话对象
    const contextOf = (current) => [current.provider, current.gatewayBaseUrl, current.workbuddySessionId].join('\n');
    let contextBefore = null;
    try {
      touchUserActivity();
      contextBefore = contextOf(settings.read());
      // 接口地址换到另一个服务时，原服务的 API Key 在同一次保存里先被清除
      gatewayKeyCleared = settings.savePatch(patch).gatewayKeyCleared === true;
    } catch (error) {
      // 校验不通过、或写库出错（同一事务，一项都没写）：设置没变，进行中的对话不受影响
      return failure(error, '保存 AI助手 设置失败');
    }
    if (fields.some((field) => field === 'dotDiameter' || field === 'capsuleWidth' || field === 'replyHeight')) {
      cachedSizes = null;
      floatWindow.refresh();
    }
    // 缩回时间、底色即时下发给浮窗（同一次保存里一起发）
    if (fields.includes('idleSeconds') || fields.includes('color')) {
      const current = settings.read();
      floatWindow.send({
        type: 'config',
        ...(fields.includes('idleSeconds') ? { idleSeconds: current.idleSeconds } : {}),
        ...(fields.includes('color') ? { theme: themeForColor(current.color) } : {})
      });
    }
    if (fields.includes('workbuddySessionId')) pendingSessionId = '';
    // 换接入方式、换会话、换接口地址后，之前的上下文不再适用（也不能带给另一个服务）；
    //   填回与原来等价的值（如地址末尾多一个 /）不算换，不打断进行中的对话
    let contextChanged = true;
    try {
      contextChanged = contextOf(settings.read()) !== contextBefore;
    } catch (_error) {
      // 读不到保存后的值：按已经换了处理
    }
    if (contextChanged) resetConversationContext();
    return gatewayKeyCleared ? { ...publicSettings(), gatewayKeyCleared: true } : publicSettings();
  }

  // expectedBaseUrl：设置页上用户眼前的接口地址。Key 只存到这个地址名下——它与已保存的地址不是同一个服务时
  //   （地址还没保存成功、保存被拒、别处刚改过）拒绝保存，避免把给新服务的 Key 记到旧地址上。
  function setGatewayApiKey(apiKey, expectedBaseUrl) {
    try {
      touchUserActivity();
      const hasKey = String(apiKey === null || apiKey === undefined ? '' : apiKey).trim() !== '';
      // Key 必须有归属：还没保存接口地址时不存——否则之后填的任何地址都会拿到这个 Key
      if (hasKey && !gatewayOrigin(settings.read().gatewayBaseUrl)) {
        throw new AssistantSettingsError('gatewayApiKey', '请先填写接口地址，再填写 API Key');
      }
      if (hasKey && expectedBaseUrl !== undefined) {
        const expected = normalizeGatewayBaseUrl(expectedBaseUrl);
        if (expected === null || gatewayOrigin(expected) !== gatewayOrigin(settings.read().gatewayBaseUrl)) {
          throw new AssistantSettingsError('gatewayApiKey', '接口地址尚未保存成功，API Key 未保存；请确认接口地址后重新填写');
        }
      }
      settings.setGatewayApiKey(apiKey);
    } catch (error) {
      return failure(error, '保存 API Key 失败');
    }
    return publicSettings();
  }

  function newSession() {
    touchUserActivity();
    // 先写库：写不进去时原来的会话和眼前的对话都保持原样。
    //   写成之后同步停掉当前轮（中间没有让出执行），它迟到的会话 ID 不会再回填。
    settings.setWorkbuddySessionId('');
    pendingSessionId = '';
    resetConversationContext();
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

  // 「开启应用后台」被取消时，AI助手 的启用开关要随后台开关在同一事务里写入：这里只给出要写的内容。
  function backgroundDisabledWrites() {
    return settings.read().enabled ? [[KEYS.enabled, '0']] : [];
  }

  // 上述写入提交之后调用：结束对话、收起浮窗。不写库。
  function handleBackgroundDisabled() {
    resetConversation();
    floatWindow.destroy();
    stateChanged();
  }

  // ---- 浮窗页面的入口：调用方已确认消息来自浮窗 ----

  function getWindowConfig() {
    const current = settings.read();
    return {
      ...floatWindow.describe(),
      type: 'config',
      idleSeconds: current.idleSeconds,
      theme: themeForColor(current.color),
      generating: conversation.isGenerating()
    };
  }

  function sendMessage(text) {
    // 应用已开始退出（正在等其他业务收尾）：不再受理新的提问
    if (typeof isQuitPending === 'function' && isQuitPending() === true) return { status: 'rejected', message: '' };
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
    resetConversation();
  }

  // 同步、不抛错：退出清理的第一步。应用马上结束，子进程要当场强制结束，等不到延时重试。
  function stopAllTurns() {
    try {
      resetConversation({ immediate: true });
    } catch (_error) {
      // 退出流程不被对话清理打断
    }
  }

  // 聊天记录窗口也要一起销毁：否则主窗口关闭后它还开着，应用不会退出
  function dispose() {
    stopAllTurns();
    for (const target of [floatWindow, historyWindow]) {
      try {
        target.destroy();
      } catch (_error) {
        // 同上
      }
    }
  }

  return Object.freeze({
    applyWindowLayout,
    cancelTurn,
    collapseWindow,
    dispose,
    backgroundDisabledWrites,
    dragWindow,
    handleBackgroundDisabled,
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
