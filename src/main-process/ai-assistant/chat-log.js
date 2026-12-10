'use strict';

// AI助手的【聊天记录】（v3.2.27，spec：changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md）。
//   本次运行内的全部问答另留一份，只供右键菜单【聊天记录】窗口显示：
//   - 只在主进程内存：不写主库、不写文件、不进日志，也不会发给任何模型服务；退出应用即清。
//   - 与发给模型的对话历史（conversation.js）互不相干：缩回、换会话时那份历史照旧清空，这里只另起一段。
//   - 总量有上限：超出时从最早的一条开始丢，并标明更早的记录已不保留。
//   条目：{ id（即轮次号）, conversationId, conversationStartedAt, startedAt, endedAt, question, answer, status, message }；
//   status 为 pending（生成中）/ completed / cancelled / error。conversationStartedAt 是这一段第一问的时间（聊天记录的组头）：
//   每条都带上，这一段最早的几条超出上限被丢掉后，重新打开窗口时组头时间也不变。

const MAX_LOG_CHARS = 1000000;
const MAX_LOG_ENTRIES = 500;

function createChatLog({ maxChars = MAX_LOG_CHARS, maxEntries = MAX_LOG_ENTRIES, now = () => Date.now() } = {}) {
  const entries = [];
  const byId = new Map();
  const listeners = new Set();
  let conversationId = 0;
  let conversationStartedAt = null;
  // 下一条问答是否另起一段（应用刚启动、缩回、换会话之后）
  let boundary = true;
  let totalChars = 0;
  let truncated = false;

  const sizeOf = (entry) => entry.question.length + entry.answer.length + entry.message.length;
  const copy = (entry) => ({ ...entry });

  function emit(event) {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (_error) {
        // 某个订阅方出错不影响记录与其他订阅方
      }
    }
  }

  // 超出上限：从最早的一条开始丢，最新的一条（可能正在生成）总是保留
  function trim() {
    const removed = [];
    while (entries.length > 1 && (entries.length > maxEntries || totalChars > maxChars)) {
      const first = entries.shift();
      byId.delete(first.id);
      totalChars -= sizeOf(first);
      removed.push(first.id);
    }
    if (!removed.length) return;
    truncated = true;
    emit({ type: 'trim', ids: removed });
  }

  // 一段对话结束（缩回、换会话、页面重新加载等）：下一条问答另起一段。
  function startConversation() {
    boundary = true;
  }

  function begin({ turnId, text } = {}) {
    if (!Number.isFinite(turnId) || byId.has(turnId)) return null;
    const startedAt = now();
    if (boundary) {
      conversationId += 1;
      conversationStartedAt = startedAt;
      boundary = false;
    }
    const entry = {
      id: turnId,
      conversationId,
      conversationStartedAt,
      startedAt,
      endedAt: null,
      question: String(text === null || text === undefined ? '' : text),
      answer: '',
      status: 'pending',
      message: ''
    };
    entries.push(entry);
    byId.set(entry.id, entry);
    totalChars += sizeOf(entry);
    emit({ type: 'upsert', entry: copy(entry) });
    trim();
    return copy(entry);
  }

  function finish({ turnId, reply, reason, message } = {}) {
    const entry = byId.get(turnId);
    if (!entry || entry.status !== 'pending') return null;
    totalChars -= sizeOf(entry);
    entry.answer = typeof reply === 'string' ? reply : '';
    entry.status = reason === 'completed' || reason === 'cancelled' ? reason : 'error';
    entry.message = typeof message === 'string' ? message : '';
    entry.endedAt = now();
    totalChars += sizeOf(entry);
    emit({ type: 'upsert', entry: copy(entry) });
    trim();
    return copy(entry);
  }

  function snapshot() {
    return { entries: entries.map(copy), truncated };
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  return Object.freeze({
    begin,
    finish,
    snapshot,
    startConversation,
    subscribe,
    stats: () => ({ entries: entries.length, chars: totalChars, listeners: listeners.size })
  });
}

module.exports = {
  MAX_LOG_CHARS,
  MAX_LOG_ENTRIES,
  createChatLog
};
