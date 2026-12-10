'use strict';

// AI助手的一轮对话状态机（v3.2.26，spec §4.5）。
//   - 一次只进行一轮；进行中再发送返回 busy。
//   - 停止（cancel）保留已输出内容；缩回（reset）另外清空对话历史。
//   - 每轮有递增的 turnId，推给浮窗的事件都带它；已停止的轮次迟到的增量一律丢弃。
//   - 对话历史只在内存，且只有需要自带上下文的接入（直连网关）才使用。
//   - v3.2.27：每轮开始、结束时另通知 onTurnStarted / onTurnFinished（供【聊天记录】留底，只在内存）；
//     通知出错不影响本轮。发给模型的历史仍按上面的规则，缩回即清空。

const MAX_INPUT_LENGTH = 8000;
const MAX_HISTORY_MESSAGES = 40;
// 单轮回复与内存里的对话历史都有总量上限：模型服务一直往外吐字时不能让主进程内存跟着涨
const MAX_REPLY_LENGTH = 100000;
const MAX_HISTORY_LENGTH = 300000;

function createConversation({ getProvider, emit, onError, onTurnStarted, onTurnFinished }) {
  let nextTurnId = 1;
  let active = null;
  let history = [];
  // 已发出、底层还没收尾的轮次：界面上早已结束（停止 / 缩回），进程或请求可能还在；退出时要一并强制结束
  const running = new Set();

  function safeEmit(event) {
    try {
      emit(event);
    } catch (_error) {
      // 浮窗已关闭时推送失败，不影响状态机
    }
  }

  function notify(hook, payload) {
    if (typeof hook !== 'function') return;
    try {
      hook(payload);
    } catch (_error) {
      // 留底失败不影响对话
    }
  }

  function describe(error) {
    if (error && typeof error.code === 'string' && typeof error.message === 'string' && error.message) return error.message;
    return '对话失败，请稍后重试';
  }

  function finishTurn(turn, reason, message) {
    if (active !== turn) return;
    active = null;
    if (turn.provider && turn.provider.keepsHistory && (reason === 'completed' || turn.reply)) {
      history.push({ role: 'user', content: turn.text });
      if (turn.reply) history.push({ role: 'assistant', content: turn.reply });
      if (history.length > MAX_HISTORY_MESSAGES) history = history.slice(-MAX_HISTORY_MESSAGES);
      // 总字数超限时从最早的一问一答开始丢
      let total = history.reduce((sum, item) => sum + item.content.length, 0);
      while (total > MAX_HISTORY_LENGTH && history.length) {
        do {
          total -= history.shift().content.length;
        } while (history.length && history[0].role !== 'user');
      }
    }
    safeEmit({ type: 'turn-end', turnId: turn.turnId, reason, ...(message ? { message } : {}) });
    notify(onTurnFinished, { turnId: turn.turnId, text: turn.text, reply: turn.reply, reason, ...(message ? { message } : {}) });
  }

  function send(rawText) {
    const text = String(rawText === null || rawText === undefined ? '' : rawText).trim();
    if (!text) return { status: 'rejected', message: '' };
    if (text.length > MAX_INPUT_LENGTH) return { status: 'rejected', message: `输入内容过长（最多 ${MAX_INPUT_LENGTH} 字）` };
    if (active) return { status: 'busy' };

    const turn = { turnId: nextTurnId++, text, reply: '', provider: null, handle: null };
    active = turn;
    safeEmit({ type: 'turn-start', turnId: turn.turnId });
    notify(onTurnStarted, { turnId: turn.turnId, text });
    // 上一轮已对界面停止、底层（命令行进程 / 请求）还没收尾：等它结束再开始这一轮，
    //   免得两个命令行进程同时用同一个会话。等待期间按停止 / 缩回，这一轮直接取消、不会启动。
    if (running.size) {
      Promise.all([...running].map((handle) => handle.promise.catch(() => {})))
        .then(() => { if (active === turn) begin(turn); });
    } else {
      begin(turn);
    }
    return { status: 'accepted', turnId: turn.turnId };
  }

  function begin(turn) {
    const text = turn.text;
    try {
      turn.provider = getProvider();
      turn.handle = turn.provider.startTurn({
        text,
        history: turn.provider.keepsHistory ? history.slice() : [],
        onDelta: (delta) => {
          if (active !== turn || typeof delta !== 'string' || !delta) return;
          const room = MAX_REPLY_LENGTH - turn.reply.length;
          const piece = delta.length > room ? delta.slice(0, room) : delta;
          if (piece) {
            turn.reply += piece;
            safeEmit({ type: 'delta', turnId: turn.turnId, text: piece });
          }
          if (delta.length < room) return;
          // 到上限：停止读取，已出的字保留
          try {
            if (turn.handle) turn.handle.cancel();
          } catch (_error) {
            // 取消失败时仍然对界面结束本轮
          }
          finishTurn(turn, 'error', `回复过长（超过 ${MAX_REPLY_LENGTH} 字），已停止本次对话`);
        }
      });
      // 极少数情况下回调在 startTurn 返回前就把本轮结束了：补一次取消
      if (active !== turn) {
        try { turn.handle.cancel(); } catch (_error) { /* 同上 */ }
      }
    } catch (error) {
      turn.provider = turn.provider || { keepsHistory: false };
      if (typeof onError === 'function') onError(error);
      finishTurn(turn, 'error', describe(error));
      return;
    }
    const handle = turn.handle;
    running.add(handle);
    handle.promise.then(
      (result) => {
        running.delete(handle);
        finishTurn(turn, result && result.cancelled ? 'cancelled' : 'completed');
      },
      (error) => {
        running.delete(handle);
        if (active === turn && typeof onError === 'function') onError(error);
        finishTurn(turn, 'error', describe(error));
      }
    );
  }

  // 停止当前轮：立刻对界面结束，底层进程 / 请求在后台收尾。
  // immediate：应用退出时用，要求底层立刻强制结束（不留收尾时间）。
  function cancel({ immediate = false } = {}) {
    if (immediate) {
      // 包括此前已停止、仍在收尾的轮次：应用退出后不会再有定时器去强制结束它们
      for (const handle of running) {
        try {
          handle.cancel({ immediate: true });
        } catch (_error) {
          // 逐个尽力而为
        }
      }
    }
    const turn = active;
    if (!turn) return false;
    try {
      if (turn.handle && !immediate) turn.handle.cancel({ immediate });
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
    snapshotHistoryLength: () => history.length,
    snapshotRunningCount: () => running.size
  });
}

module.exports = {
  MAX_HISTORY_LENGTH,
  MAX_INPUT_LENGTH,
  MAX_REPLY_LENGTH,
  createConversation
};
