(function initAssistantWindow(global) {
  'use strict';

  // AI助手浮窗页面（v3.2.26，spec：changes/v3.2.26/feat/ai-assistant-floating-window/spec.md §3.1 第 4–11 条、§4.4）。
  //   三态：圆点 → 胶囊（输入）→ 胶囊 + 回复区。窗口矩形由主进程决定，这里只做页面内的动画与交互。
  //   - 界面不出现任何操作提示（用户要求）；回复一律按纯文本写入（textContent）。
  //   - 缩回即清空：对话内容、未发送的输入都不保留。
  //   - 空闲计时只有一个：按键、收到回复后重新计时，生成中不计时。

  const DRAG_THRESHOLD_PX = 4;
  const COLLAPSE_ANIMATION_MS = 240;
  const DEFAULT_HOVER_CLOSE_MS = 2000;
  // 首次读取配置失败后的重读间隔与次数上限
  const CONFIG_RETRY_DELAY_MS = 3000;
  const CONFIG_RETRY_LIMIT = 20;
  // 回复区保留的文字总量上限（与主进程保留的对话历史同一量级）
  const MAX_TRANSCRIPT_LENGTH = 300000;
  // 与主窗口一致：用户操作每 10 秒最多上报一次
  const ACTIVITY_REPORT_INTERVAL_MS = 10 * 1000;

  function createAssistantWindow({ api, document: doc, window: view }) {
    const stage = doc.getElementById('stage');
    const capsule = doc.getElementById('capsule');
    const input = doc.getElementById('input');
    const action = doc.getElementById('action');
    const reply = doc.getElementById('reply');
    const transcript = doc.getElementById('transcript');

    const state = {
      mode: 'dot',
      config: { dotDiameter: 48, capsuleWidth: 420, maxReplyHeight: 320, idleSeconds: 20, hoverCloseMs: DEFAULT_HOVER_CLOSE_MS },
      generating: false,
      turnId: 0,
      // 回复区里每段文字所属的轮次（裁剪时按轮丢）；本轮追问在回复区里的节点（没被受理时撤掉）
      viewTurn: 0,
      questionNodes: [],
      answer: null,
      pendingDelta: '',
      flushScheduled: false,
      layoutScheduled: false,
      stickToBottom: true,
      idleTimer: null,
      hoverTimer: null,
      collapseTimer: null,
      drag: null,
      lastActivityReport: 0,
      disposed: false
    };

    // 浮窗里的按键、点击、滚动是用户在操作本软件：上报给主进程计入空闲判定。模型输出不经过这里。
    function reportActivity() {
      if (state.disposed || typeof api.reportActivity !== 'function') return;
      const now = Date.now();
      if (now - state.lastActivityReport < ACTIVITY_REPORT_INTERVAL_MS) return;
      state.lastActivityReport = now;
      try {
        api.reportActivity();
      } catch (_error) {
        // 上报失败不影响对话
      }
    }

    function applyMetrics(metrics) {
      if (!metrics) return;
      for (const key of ['dotDiameter', 'capsuleWidth', 'maxReplyHeight', 'idleSeconds', 'hoverCloseMs']) {
        if (Number.isFinite(metrics[key])) state.config[key] = metrics[key];
      }
      const style = doc.documentElement.style;
      style.setProperty('--dot', `${state.config.dotDiameter}px`);
      style.setProperty('--max-reply', `${state.config.maxReplyHeight}px`);
      if (Number.isFinite(metrics.shadowMargin)) style.setProperty('--margin', `${metrics.shadowMargin}px`);
      if (Number.isFinite(metrics.replyGap)) style.setProperty('--gap', `${metrics.replyGap}px`);
      if (metrics.direction === 'left' || metrics.direction === 'right') stage.dataset.direction = metrics.direction;
    }

    // ---- 空闲计时 ----

    function clearIdleTimer() {
      if (state.idleTimer !== null) view.clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }

    function restartIdleTimer() {
      clearIdleTimer();
      if (state.mode === 'dot' || state.generating) return;
      state.idleTimer = view.setTimeout(() => collapse(), Math.max(0, state.config.idleSeconds) * 1000);
    }

    // ---- 回车键 / 关闭键 ----

    function clearHoverTimer() {
      if (state.hoverTimer !== null) view.clearTimeout(state.hoverTimer);
      state.hoverTimer = null;
    }

    function setActionKind(kind) {
      action.dataset.kind = kind;
      action.setAttribute('aria-label', kind === 'close' ? '关闭' : '发送');
    }

    function refreshActionKey() {
      const visible = state.mode !== 'dot' && input.value.length > 0;
      if (action.hidden === !visible) return;
      action.hidden = !visible;
      if (!visible) {
        clearHoverTimer();
        setActionKind('send');
      }
    }

    // ---- 回复区 ----

    function scheduleLayout() {
      if (state.layoutScheduled) return;
      state.layoutScheduled = true;
      view.requestAnimationFrame(() => {
        state.layoutScheduled = false;
        if (state.disposed || state.mode !== 'reply') return;
        let height = state.config.dotDiameter;
        if (reply.dataset.state === 'text') {
          // 先放开高度再量内容，否则量到的是上一次的高度
          doc.documentElement.style.setProperty('--reply-height', 'auto');
          // 按精确高度向上取整：scrollHeight 是四舍五入的整数，单行（46.4px）会少算不到 1px 而冒出滚动条
          const needed = Math.ceil(transcript.getBoundingClientRect().height) + 2;
          height = Math.min(Math.max(needed, state.config.dotDiameter), state.config.maxReplyHeight);
        }
        doc.documentElement.style.setProperty('--reply-height', `${height}px`);
        api.layout({ mode: 'reply', replyHeight: height });
        if (state.stickToBottom) transcript.scrollTop = transcript.scrollHeight;
      });
    }

    function appendSpan(className, text) {
      const span = doc.createElement('span');
      if (className) span.className = className;
      span.dataset.turn = String(state.viewTurn);
      span.textContent = text;
      transcript.appendChild(span);
      return span;
    }

    // 一直不缩回地连续追问时，回复区的文字不能无限攒：超过上限从最早的一轮开始丢（当前这一轮不丢）。
    function trimTranscript() {
      while (transcript.textContent.length > MAX_TRANSCRIPT_LENGTH) {
        const first = transcript.firstChild;
        if (!first || first.dataset.turn === transcript.lastChild.dataset.turn) return;
        const turn = first.dataset.turn;
        while (transcript.firstChild && transcript.firstChild.dataset.turn === turn) transcript.removeChild(transcript.firstChild);
        // 下一轮开头用来隔开上一轮的空行不再需要
        const lead = transcript.firstChild;
        if (lead && !lead.className && /^\n+$/.test(lead.textContent)) transcript.removeChild(lead);
      }
    }

    function showTranscript() {
      if (reply.dataset.state === 'text') return;
      reply.dataset.state = 'text';
    }

    function flushDelta() {
      state.flushScheduled = false;
      if (!state.pendingDelta || !state.answer) {
        state.pendingDelta = '';
        return;
      }
      showTranscript();
      state.answer.classList.remove('waiting');
      state.answer.textContent += state.pendingDelta;
      state.pendingDelta = '';
      scheduleLayout();
    }

    function queueDelta(text) {
      state.pendingDelta += text;
      if (state.flushScheduled) return;
      state.flushScheduled = true;
      view.requestAnimationFrame(flushDelta);
    }

    function beginTurnView(question) {
      const followUp = transcript.childNodes.length > 0;
      state.viewTurn += 1;
      state.questionNodes = [];
      if (followUp) {
        // 追问：空一行显示追问内容，再空一行开始显示回复
        appendSpan('', '\n\n');
        state.questionNodes = [appendSpan('question', question), appendSpan('', '\n\n')];
      } else {
        reply.dataset.state = 'pending';
      }
      state.answer = appendSpan(followUp ? 'answer waiting' : 'answer', '');
      state.stickToBottom = true;
      reply.hidden = false;
      state.mode = 'reply';
      stage.dataset.mode = 'reply';
      scheduleLayout();
    }

    function endTurnView(event) {
      flushDelta();
      if (state.answer) state.answer.classList.remove('waiting');
      if (event.reason === 'error') {
        showTranscript();
        const hasText = state.answer && state.answer.textContent.length > 0;
        appendSpan('error', `${hasText ? '\n' : ''}${event.message || '对话失败，请稍后重试'}`);
      } else if (state.answer && !state.answer.textContent && reply.dataset.state === 'pending') {
        // 一个字都没出就被停止：收起等待动画，回到只有输入框的样子
        transcript.textContent = '';
        reply.hidden = true;
        state.mode = 'capsule';
        stage.dataset.mode = 'capsule';
        api.layout({ mode: 'capsule' });
      }
      state.answer = null;
      trimTranscript();
      scheduleLayout();
    }

    // ---- 发送 / 停止 ----

    async function send() {
      if (state.generating || state.mode === 'dot') return;
      const text = input.value.trim();
      if (!text) return;
      const draft = input.value;
      state.generating = true;
      clearIdleTimer();
      input.value = '';
      refreshActionKey();
      beginTurnView(text);
      let result;
      try {
        result = await api.send(text);
      } catch (_error) {
        result = { status: 'rejected', message: '对话失败，请稍后重试' };
      }
      if (state.disposed || !state.generating) return;
      if (result && result.status === 'accepted') {
        state.turnId = result.turnId;
        return;
      }
      state.generating = false;
      // 没被受理的追问不留在回复区（内容放回输入框，再发一次不会越攒越多）
      state.questionNodes.forEach((node) => { if (node.parentNode === transcript) transcript.removeChild(node); });
      state.questionNodes = [];
      // 没被受理（过长、正忙、发送失败）：把这次的内容放回输入框；期间用户又输入了新内容则不覆盖
      if (!input.value) {
        input.value = draft;
        refreshActionKey();
      }
      endTurnView({ reason: 'error', message: (result && result.message) || '当前无法发送，请稍后重试' });
      restartIdleTimer();
    }

    function stopGenerating() {
      if (!state.generating) return;
      Promise.resolve(api.cancel()).catch(() => {});
    }

    // ---- 展开 / 缩回 ----

    function expand() {
      if (state.mode !== 'dot') return;
      if (state.collapseTimer !== null) {
        view.clearTimeout(state.collapseTimer);
        state.collapseTimer = null;
      }
      state.mode = 'capsule';
      stage.dataset.mode = 'capsule';
      input.tabIndex = 0;
      api.layout({ mode: 'capsule' });
      // 窗口先变宽，下一帧再让胶囊展开，圆点位置不跳
      view.requestAnimationFrame(() => {
        if (state.mode === 'dot') return;
        stage.classList.add('is-expanded');
        input.focus();
      });
      restartIdleTimer();
    }

    function collapse() {
      if (state.mode === 'dot') return;
      clearIdleTimer();
      clearHoverTimer();
      state.mode = 'dot';
      stage.dataset.mode = 'dot';
      state.generating = false;
      state.answer = null;
      state.pendingDelta = '';
      state.turnId = 0;
      input.value = '';
      input.tabIndex = -1;
      input.blur();
      refreshActionKey();
      reply.hidden = true;
      reply.dataset.state = 'pending';
      transcript.textContent = '';
      stage.classList.remove('is-expanded');
      // 对话立即清掉（收回动画期间重新点开也是全新对话）；窗口等胶囊收回圆点后再缩小
      api.collapse();
      state.collapseTimer = view.setTimeout(() => {
        state.collapseTimer = null;
        if (state.mode === 'dot' && !state.disposed) api.layout({ mode: 'dot' });
      }, COLLAPSE_ANIMATION_MS);
    }

    // 保持展开，只清掉回复区：回到刚展开时只有输入框的样子
    function clearConversationView() {
      state.generating = false;
      state.answer = null;
      state.pendingDelta = '';
      state.turnId = 0;
      transcript.textContent = '';
      reply.hidden = true;
      reply.dataset.state = 'pending';
      if (state.mode === 'reply') {
        state.mode = 'capsule';
        stage.dataset.mode = 'capsule';
        api.layout({ mode: 'capsule' });
      }
      refreshActionKey();
      restartIdleTimer();
    }

    // ---- 主进程事件 ----

    function handleEvent(event) {
      if (!event || state.disposed) return;
      if (event.type === 'layout' || event.type === 'config') {
        applyMetrics(event);
        if (event.type === 'config') restartIdleTimer();
        else scheduleLayout();
        return;
      }
      // 系统关窗快捷键（Alt+F4 等）：按缩回处理
      if (event.type === 'collapse') {
        collapse();
        return;
      }
      // 设置里换了接入方式、接口地址或会话：之前的问答不再属于接下来的对话，清掉回复区（输入框里没发出去的内容保留）
      if (event.type === 'reset') {
        if (state.mode !== 'dot') clearConversationView();
        return;
      }
      if (state.mode === 'dot') return;
      if (event.type === 'turn-start') {
        state.turnId = event.turnId;
        return;
      }
      if (event.turnId !== state.turnId || !state.generating) return;
      if (event.type === 'delta' && typeof event.text === 'string') {
        queueDelta(event.text);
        return;
      }
      if (event.type === 'turn-end') {
        state.generating = false;
        endTurnView(event);
        restartIdleTimer();
      }
    }

    // ---- 交互绑定 ----

    function onKeyDown(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (state.generating) stopGenerating();
        else collapse();
        return;
      }
      restartIdleTimer();
      // 输入法组字中的回车是在选字，不发送
      if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      send();
    }

    function onActionEnter() {
      clearHoverTimer();
      state.hoverTimer = view.setTimeout(() => {
        state.hoverTimer = null;
        setActionKind('close');
      }, state.config.hoverCloseMs);
    }

    function onActionLeave() {
      clearHoverTimer();
      setActionKind('send');
    }

    function onActionClick(event) {
      event.stopPropagation();
      if (action.dataset.kind === 'close') {
        if (state.generating) stopGenerating();
        collapse();
        return;
      }
      send();
      input.focus();
    }

    function onPointerDown(event) {
      if (event.button !== 0) return;
      if (event.target === input || action.contains(event.target)) return;
      state.drag = { startX: event.screenX, startY: event.screenY, moved: false, pointerId: event.pointerId };
      // 捕获失败（指针已失效）不影响点击与拖动的判定
      try { capsule.setPointerCapture(event.pointerId); } catch (_error) { /* 忽略 */ }
    }

    function onPointerMove(event) {
      const drag = state.drag;
      if (!drag || event.pointerId !== drag.pointerId) return;
      const dx = event.screenX - drag.startX;
      const dy = event.screenY - drag.startY;
      if (!drag.moved) {
        if (Math.abs(dx) < DRAG_THRESHOLD_PX && Math.abs(dy) < DRAG_THRESHOLD_PX) return;
        drag.moved = true;
        stage.classList.add('is-dragging');
        api.drag({ phase: 'start' });
      }
      api.drag({ phase: 'move', dx, dy });
    }

    function onPointerUp(event) {
      const drag = state.drag;
      if (!drag || event.pointerId !== drag.pointerId) return;
      state.drag = null;
      if (capsule.hasPointerCapture(event.pointerId)) capsule.releasePointerCapture(event.pointerId);
      if (drag.moved) {
        stage.classList.remove('is-dragging');
        api.drag({ phase: 'end', dx: event.screenX - drag.startX, dy: event.screenY - drag.startY });
        restartIdleTimer();
        return;
      }
      if (state.mode === 'dot') expand();
      else input.focus();
    }

    input.addEventListener('keydown', onKeyDown);
    input.addEventListener('input', () => {
      refreshActionKey();
      restartIdleTimer();
    });
    doc.addEventListener('keydown', (event) => {
      if (event.target !== input && event.key === 'Escape') onKeyDown(event);
    });
    action.addEventListener('mouseenter', onActionEnter);
    action.addEventListener('mouseleave', onActionLeave);
    action.addEventListener('click', onActionClick);
    capsule.addEventListener('pointerdown', onPointerDown);
    capsule.addEventListener('pointermove', onPointerMove);
    capsule.addEventListener('pointerup', onPointerUp);
    capsule.addEventListener('pointercancel', onPointerUp);
    // 捕获阶段监听：不受页面里其他处理的 stopPropagation 影响
    ['keydown', 'pointerdown', 'wheel'].forEach((type) => {
      doc.addEventListener(type, reportActivity, { passive: true, capture: true });
    });
    transcript.addEventListener('scroll', () => {
      state.stickToBottom = transcript.scrollTop + transcript.clientHeight >= transcript.scrollHeight - 4;
    });

    const unsubscribe = api.onEvent(handleEvent);
    function markReady() {
      view.requestAnimationFrame(() => {
        // 先让设置的尺寸生效，再开动画
        void capsule.offsetWidth;
        stage.classList.add('is-ready');
      });
    }
    // 读取配置可能因应用正忙而失败：先按默认值显示，之后隔一会儿重读，直到读到为止（不沿用默认的缩回时间）
    function loadConfig(attempt) {
      if (state.disposed) return;
      Promise.resolve().then(() => api.getConfig()).then((config) => {
        if (state.disposed) return true;
        if (!config) return false;
        applyMetrics(config);
        restartIdleTimer();
        return true;
      }, () => false).then((loaded) => {
        if (attempt === 0) markReady();
        if (loaded || state.disposed || attempt + 1 >= CONFIG_RETRY_LIMIT) return;
        view.setTimeout(() => loadConfig(attempt + 1), CONFIG_RETRY_DELAY_MS);
      });
    }
    loadConfig(0);

    return Object.freeze({
      dispose() {
        state.disposed = true;
        clearIdleTimer();
        clearHoverTimer();
        if (state.collapseTimer !== null) view.clearTimeout(state.collapseTimer);
        if (typeof unsubscribe === 'function') unsubscribe();
      },
      snapshot: () => ({ mode: state.mode, generating: state.generating, turnId: state.turnId })
    });
  }

  global.__assistantWindow = Object.freeze({ createAssistantWindow });

  if (global.assistantApi && !global.__assistantWindowManualStart) {
    global.__assistantWindowInstance = createAssistantWindow({ api: global.assistantApi, document: global.document, window: global });
  }
})(window);
