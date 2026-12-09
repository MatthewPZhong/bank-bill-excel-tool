'use strict';

// AI助手的一轮对话状态机（v3.2.26，spec §4.5）。
//   - 一次只进行一轮；进行中再发送返回 busy。
//   - 停止（cancel）保留已输出内容；缩回（reset）另外清空对话历史。
//   - 每轮有递增的 turnId，推给浮窗的事件都带它；已停止的轮次迟到的增量一律丢弃。
//   - 对话历史只在内存，且只有需要自带上下文的接入（直连网关）才使用。

const MAX_INPUT_LENGTH = 8000;
const MAX_HISTORY_MESSAGES = 40;

function createConversation({ getProvider, emit, onError }) {
  let nextTurnId = 1;
  let active = null;
  let history = [];

  function safeEmit(event) {
    try {
      emit(event);
    } catch (_error) {
      // 浮窗已关闭时推送失败，不影响状态机
    }
  }

  function describe(error) {
    if (error && typeof error.code === 'string' && typeof error.message === 'string' && error.message) return error.message;
    return '对话失败，请稍后重试';
  }

  function finishTurn(turn, reason, message) {
    if (active !== turn) return;
    active = null;
    if (turn.provider.keepsHistory && (reason === 'completed' || turn.reply)) {
      history.push({ role: 'user', content: turn.text });
      if (turn.reply) history.push({ role: 'assistant', content: turn.reply });
      if (history.length > MAX_HISTORY_MESSAGES) history = history.slice(-MAX_HISTORY_MESSAGES);
    }
    safeEmit({ type: 'turn-end', turnId: turn.turnId, reason, ...(message ? { message } : {}) });
  }

  function send(rawText) {
    const text = String(rawText === null || rawText === undefined ? '' : rawText).trim();
    if (!text) return { status: 'rejected', message: '' };
    if (text.length > MAX_INPUT_LENGTH) return { status: 'rejected', message: `输入内容过长（最多 ${MAX_INPUT_LENGTH} 字）` };
    if (active) return { status: 'busy' };

    const turn = { turnId: nextTurnId++, text, reply: '', provider: null, handle: null };
    active = turn;
    safeEmit({ type: 'turn-start', turnId: turn.turnId });
    try {
      turn.provider = getProvider();
      turn.handle = turn.provider.startTurn({
        text,
        history: turn.provider.keepsHistory ? history.slice() : [],
        onDelta: (delta) => {
          if (active !== turn || typeof delta !== 'string' || !delta) return;
          turn.reply += delta;
          safeEmit({ type: 'delta', turnId: turn.turnId, text: delta });
        }
      });
    } catch (error) {
      turn.provider = turn.provider || { keepsHistory: false };
      if (typeof onError === 'function') onError(error);
      finishTurn(turn, 'error', describe(error));
      return { status: 'accepted', turnId: turn.turnId };
    }
    turn.handle.promise.then(
      (result) => finishTurn(turn, result && result.cancelled ? 'cancelled' : 'completed'),
      (error) => {
        if (typeof onError === 'function') onError(error);
        finishTurn(turn, 'error', describe(error));
      }
    );
    return { status: 'accepted', turnId: turn.turnId };
  }

  // 停止当前轮：立刻对界面结束，底层进程 / 请求在后台收尾。
  // immediate：应用退出时用，要求底层立刻强制结束（不留收尾时间）。
  function cancel({ immediate = false } = {}) {
    const turn = active;
    if (!turn) return false;
    try {
      if (turn.handle) turn.handle.cancel({ immediate });
    } catch (_error) {
      // 取消失败时仍然对界面结束本轮
    }
    finishTurn(turn, 'cancelled');
    return true;
  }

  function reset(options) {
    cancel(options);
    history = [];
  }

  return Object.freeze({
    cancel,
    isGenerating: () => active !== null,
    reset,
    send,
    snapshotHistoryLength: () => history.length
  });
}

module.exports = {
  MAX_INPUT_LENGTH,
  createConversation
};
