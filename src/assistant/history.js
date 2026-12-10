(function initAssistantHistory(global) {
  'use strict';

  // AI助手【聊天记录】页面（v3.2.27，spec：changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md）。
  //   只读显示本次运行内的全部问答：按「每次展开到缩回」分组，组头标开始时间；问题按纯文本、回答按 Markdown 显示。
  //   内容全部由主进程推送：snapshot（整份）/ upsert（新增或更新一条）/ trim（丢掉最早的几条）。
  //   生成中的一条先显示问题与「……」，结束后补上回答；停止的标「（已停止）」，出错的显示原因。

  // 离底部这么近时算「在看最新的」：有新内容时跟到底部
  const STICK_THRESHOLD_PX = 24;

  const pad = (value) => String(value).padStart(2, '0');

  function formatDateTime(ms) {
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return '';
    return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function formatTime(ms) {
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return '';
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function isEntry(value) {
    return Boolean(value) && Number.isFinite(value.id) && Number.isFinite(value.conversationId);
  }

  function createHistoryView({ api, document: doc }) {
    const groupsNode = doc.getElementById('groups');
    const emptyNode = doc.getElementById('empty');
    const truncatedNode = doc.getElementById('truncated');
    const scroller = doc.scrollingElement || doc.documentElement;
    // conversationId → { section }；id → { article, timeNode, questionNode, answerNode, statusNode, cache, conversationId }
    const groups = new Map();
    const items = new Map();
    let disposed = false;

    const text = (value) => (typeof value === 'string' ? value : '');

    function atBottom() {
      return scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - STICK_THRESHOLD_PX;
    }

    function refreshPlaceholders(truncated) {
      emptyNode.hidden = items.size > 0;
      if (typeof truncated === 'boolean') truncatedNode.hidden = !truncated;
    }

    function groupFor(entry) {
      const existing = groups.get(entry.conversationId);
      if (existing) return existing;
      const section = doc.createElement('section');
      section.className = 'history-group';
      section.dataset.conversation = String(entry.conversationId);
      const header = doc.createElement('h2');
      header.className = 'history-group-time';
      // 组头是这一段第一问的时间（主进程随每条下发）：最早的几条超出上限被丢掉后，实时显示与重新打开时一致
      header.textContent = formatDateTime(Number.isFinite(entry.conversationStartedAt) ? entry.conversationStartedAt : entry.startedAt);
      section.appendChild(header);
      // 分组按先后排：一般追加在最后
      const later = [...groups.entries()].filter(([id]) => id > entry.conversationId).sort((a, b) => a[0] - b[0])[0];
      groupsNode.insertBefore(section, later ? later[1].section : null);
      const group = { section };
      groups.set(entry.conversationId, group);
      return group;
    }

    function createItem(entry) {
      const group = groupFor(entry);
      const article = doc.createElement('article');
      article.className = 'history-item';
      article.dataset.id = String(entry.id);
      const question = doc.createElement('div');
      question.className = 'history-question';
      const timeNode = doc.createElement('span');
      timeNode.className = 'history-time';
      const questionNode = doc.createElement('span');
      questionNode.className = 'history-question-text';
      question.appendChild(timeNode);
      question.appendChild(questionNode);
      const answerNode = doc.createElement('div');
      answerNode.className = 'history-answer md';
      const statusNode = doc.createElement('div');
      statusNode.className = 'history-status';
      article.appendChild(question);
      article.appendChild(answerNode);
      article.appendChild(statusNode);
      // 同一组内按轮次先后排
      const later = [...group.section.querySelectorAll('.history-item')].find((node) => Number(node.dataset.id) > entry.id);
      group.section.insertBefore(article, later || null);
      const item = { article, timeNode, questionNode, answerNode, statusNode, cache: null, answer: null, conversationId: entry.conversationId };
      items.set(entry.id, item);
      return item;
    }

    function renderAnswer(item, answer) {
      if (item.answer === answer) return;
      item.answer = answer;
      const markdown = global.__assistantMarkdown;
      if (markdown && typeof markdown.render === 'function') item.cache = markdown.render(item.answerNode, answer, item.cache);
      else item.answerNode.textContent = answer;
    }

    function renderEntry(entry) {
      const item = items.get(entry.id) || createItem(entry);
      item.timeNode.textContent = formatTime(entry.startedAt);
      item.questionNode.textContent = text(entry.question);
      const pending = entry.status === 'pending';
      item.answerNode.classList.toggle('waiting', pending && !text(entry.answer));
      renderAnswer(item, text(entry.answer));
      item.article.dataset.status = text(entry.status);
      if (entry.status === 'cancelled') {
        item.statusNode.textContent = '（已停止）';
        item.statusNode.className = 'history-status is-stopped';
      } else if (entry.status === 'error') {
        item.statusNode.textContent = text(entry.message) || '对话失败';
        item.statusNode.className = 'history-status is-error';
      } else {
        item.statusNode.textContent = '';
        item.statusNode.className = 'history-status';
      }
    }

    function removeItem(id) {
      const item = items.get(id);
      if (!item) return;
      items.delete(id);
      item.article.remove();
      const group = groups.get(item.conversationId);
      if (group && !group.section.querySelector('.history-item')) {
        group.section.remove();
        groups.delete(item.conversationId);
      }
    }

    function clear() {
      items.clear();
      groups.clear();
      groupsNode.textContent = '';
    }

    function handleEvent(event) {
      if (disposed || !event || typeof event !== 'object') return;
      const follow = atBottom();
      if (event.type === 'snapshot') {
        clear();
        (Array.isArray(event.entries) ? event.entries : []).filter(isEntry).forEach(renderEntry);
        refreshPlaceholders(event.truncated === true);
        scroller.scrollTop = scroller.scrollHeight;
        return;
      }
      if (event.type === 'upsert' && isEntry(event.entry)) {
        renderEntry(event.entry);
        refreshPlaceholders();
      } else if (event.type === 'trim' && Array.isArray(event.ids)) {
        event.ids.forEach(removeItem);
        refreshPlaceholders(true);
      } else {
        return;
      }
      if (follow) scroller.scrollTop = scroller.scrollHeight;
    }

    refreshPlaceholders(false);
    const unsubscribe = api.onEvent(handleEvent);

    return Object.freeze({
      dispose() {
        disposed = true;
        if (typeof unsubscribe === 'function') unsubscribe();
      },
      snapshot: () => ({ groups: groups.size, items: items.size, truncated: !truncatedNode.hidden, empty: !emptyNode.hidden })
    });
  }

  global.__assistantHistory = Object.freeze({ createHistoryView, formatDateTime, formatTime });

  if (global.assistantHistoryApi && !global.__assistantHistoryManualStart) {
    global.__assistantHistoryInstance = createHistoryView({ api: global.assistantHistoryApi, document: global.document });
  }
})(window);
