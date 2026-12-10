(function initAssistantWindow(global) {
  'use strict';

  // AI助手浮窗页面（v3.2.26，spec：changes/v3.2.26/feat/ai-assistant-floating-window/spec.md §3.1 第 4–11 条、§4.4；
  //   v3.2.27 调整见 changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md）。
  //   三态：圆点 → 胶囊（输入）→ 胶囊 + 对话框。窗口矩形由主进程决定，这里只做页面内的动画与交互。
  //   - 界面不出现任何操作提示（用户要求）。
  //   - 首问先显示与胶囊等大的等待条；开始出字后弹出固定高度的对话框，首问与回复一起显示，追问直接排在框内。
  //   - 问题与错误按纯文本写入（textContent）；回复按 Markdown 显示（markdown.js，只用 DOM 节点建，不解析 HTML）。
  //   - 鼠标在浮窗上静止一段时间，回车键的位置显示 ×；鼠标一动或打字即恢复。
  //   - 缩回即清空：对话内容、未发送的输入都不保留。
  //   - 空闲计时只有一个：按键、收到回复后重新计时，生成中不计时。

  const DRAG_THRESHOLD_PX = 4;
  const COLLAPSE_ANIMATION_MS = 240;
  const DEFAULT_HOVER_CLOSE_MS = 1000;
  // 首次读取配置失败后的重读间隔与次数上限
  const CONFIG_RETRY_DELAY_MS = 3000;
  const CONFIG_RETRY_LIMIT = 20;
  // 对话框保留的文字总量上限（按问题、回复、错误的原文计；与主进程保留的对话历史同一量级）
  const MAX_TRANSCRIPT_LENGTH = 300000;
  // 与主窗口一致：用户操作每 10 秒最多上报一次
  const ACTIVITY_REPORT_INTERVAL_MS = 10 * 1000;
  // 主进程下发的配色：只认这些变量名
  const THEME_VARIABLES = Object.freeze([
    '--glass', '--glass-border', '--glass-shadow', '--text', '--text-soft', '--icon', '--danger',
    '--key-bg', '--key-border', '--key-highlight', '--code-bg', '--rule', '--scrollbar'
  ]);
  const MAX_THEME_VALUE_LENGTH = 512;

  function createAssistantWindow({ api, document: doc, window: view }) {
    const stage = doc.getElementById('stage');
    const capsule = doc.getElementById('capsule');
    const input = doc.getElementById('input');
    const action = doc.getElementById('action');
    const reply = doc.getElementById('reply');
    const transcript = doc.getElementById('transcript');

    const state = {
      mode: 'dot',
      config: {
        dotDiameter: 48,
        capsuleWidth: 280,
        replyHeight: 320,
        maxReplyHeight: 320,
        idleSeconds: 20,
        hoverCloseMs: DEFAULT_HOVER_CLOSE_MS
      },
      generating: false,
      turnId: 0,
      // 对话框里的各轮（{ section, questionNode, answerNode, question, answer, error, cache, rejected }）与正在进行的一轮
      turns: [],
      current: null,
      pendingDelta: '',
      flushScheduled: false,
      layoutScheduled: false,
      // 最近一次请求主进程的窗口形态（同样的请求不重复发）
      layoutKey: null,
      stickToBottom: true,
      idleTimer: null,
      // 关闭键：鼠标是否在浮窗上、静止的起点、计时器、是否已显示 ×
      pointerInside: false,
      restPoint: null,
      hoverTimer: null,
      closeArmed: false,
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

    function applyTheme(theme) {
      if (!theme || typeof theme !== 'object' || !theme.vars || typeof theme.vars !== 'object') return;
      const style = doc.documentElement.style;
      for (const name of THEME_VARIABLES) {
        const value = theme.vars[name];
        if (typeof value === 'string' && value.length <= MAX_THEME_VALUE_LENGTH && !/url\s*\(/i.test(value)) {
          style.setProperty(name, value);
        }
      }
      if (theme.scheme === 'light' || theme.scheme === 'dark') stage.dataset.scheme = theme.scheme;
    }

    function applyMetrics(metrics) {
      if (!metrics) return;
      for (const key of ['dotDiameter', 'capsuleWidth', 'replyHeight', 'maxReplyHeight', 'idleSeconds', 'hoverCloseMs']) {
        if (Number.isFinite(metrics[key])) state.config[key] = metrics[key];
      }
      const style = doc.documentElement.style;
      style.setProperty('--dot', `${state.config.dotDiameter}px`);
      if (Number.isFinite(metrics.shadowMargin)) style.setProperty('--margin', `${metrics.shadowMargin}px`);
      if (Number.isFinite(metrics.replyGap)) style.setProperty('--gap', `${metrics.replyGap}px`);
      if (metrics.direction === 'left' || metrics.direction === 'right') stage.dataset.direction = metrics.direction;
      applyTheme(metrics.theme);
    }

    // 请求主进程切换窗口形态；与上一次相同的请求不再发
    function requestLayout(mode, replyHeight) {
      const key = mode === 'reply' ? `reply:${replyHeight}` : mode;
      if (key === state.layoutKey) return;
      state.layoutKey = key;
      api.layout(mode === 'reply' ? { mode, replyHeight } : { mode });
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

    function setActionKind(kind) {
      if (action.dataset.kind === kind) return;
      action.dataset.kind = kind;
      action.setAttribute('aria-label', kind === 'close' ? '关闭' : '发送');
    }

    // 有输入时显示回车键；鼠标静止满时长后在同一位置显示 ×（没输入也显示）
    function refreshActionKey() {
      const expanded = state.mode !== 'dot';
      const armed = expanded && state.closeArmed;
      setActionKind(armed ? 'close' : 'send');
      const visible = expanded && (armed || input.value.length > 0);
      if (action.hidden === !visible) return;
      action.hidden = !visible;
      // 回车键出现会让输入框变窄，浏览器不会再把光标滚回框内：光标在末尾时（如一次粘贴进一长段）把末尾滚回来，最后几个字不被裁掉
      if (visible && input.value && input.selectionEnd === input.value.length) input.scrollLeft = input.scrollWidth;
    }

    function clearHoverTimer() {
      if (state.hoverTimer !== null) view.clearTimeout(state.hoverTimer);
      state.hoverTimer = null;
    }

    function setCloseArmed(armed) {
      if (state.closeArmed === armed) return;
      state.closeArmed = armed;
      refreshActionKey();
    }

    // 鼠标停下的那一刻开始计时：满时长且仍在浮窗上、仍是展开的，显示 ×
    function startHoverTimer() {
      clearHoverTimer();
      if (state.mode === 'dot' || !state.pointerInside || state.disposed) return;
      state.hoverTimer = view.setTimeout(() => {
        state.hoverTimer = null;
        if (state.mode !== 'dot' && state.pointerInside && !state.disposed) setCloseArmed(true);
      }, Math.max(0, state.config.hoverCloseMs));
    }

    function onStagePointerEnter(event) {
      state.pointerInside = true;
      state.restPoint = { x: event.screenX, y: event.screenY };
      setCloseArmed(false);
      startHoverTimer();
    }

    // 鼠标动了：× 恢复为回车键（或隐藏），重新计时。抖动几个像素不算动。
    function onStagePointerMove(event) {
      state.pointerInside = true;
      const rest = state.restPoint;
      if (rest && Math.abs(event.screenX - rest.x) < DRAG_THRESHOLD_PX && Math.abs(event.screenY - rest.y) < DRAG_THRESHOLD_PX) return;
      state.restPoint = { x: event.screenX, y: event.screenY };
      setCloseArmed(false);
      startHoverTimer();
    }

    function onStagePointerLeave() {
      state.pointerInside = false;
      state.restPoint = null;
      clearHoverTimer();
      setCloseArmed(false);
    }

    // 打字：× 恢复，且不再计时——停下打字时不会把回车键换成 ×，要等鼠标再动过、停下才重新计时。
    //   不算打字的按键：焦点在这个键上时按回车 / 空格（是在按键本身：× 就缩回，不先换回发送键把草稿发出去）、
    //   用 Tab 移动焦点（好按到 ×）、单按 Shift 等修饰键
    const NON_TYPING_KEYS = new Set(['Tab', 'Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);
    function onAnyKeyDown(event) {
      if (event && (event.target === action || NON_TYPING_KEYS.has(event.key))) return;
      onTyping();
    }

    // 输入框的内容变了（打字、输入法上屏、粘贴、拖入文字）：同上
    function onTyping() {
      clearHoverTimer();
      setCloseArmed(false);
    }

    // 滚轮也是在操作：× 恢复并重新计时
    function onAnyWheel() {
      setCloseArmed(false);
      startHoverTimer();
    }

    // ---- 对话框 ----

    function replyBoxHeight() {
      const { dotDiameter, replyHeight, maxReplyHeight } = state.config;
      return Math.round(Math.max(dotDiameter, Math.min(replyHeight, maxReplyHeight)));
    }

    function keepAtBottom() {
      if (state.stickToBottom && reply.dataset.state === 'text') transcript.scrollTop = transcript.scrollHeight;
    }

    // 等待条与胶囊等高；出字后是固定高度（设置的对话框高度，放不下时收进屏幕）
    function scheduleLayout() {
      if (state.layoutScheduled) return;
      state.layoutScheduled = true;
      view.requestAnimationFrame(() => {
        state.layoutScheduled = false;
        if (state.disposed || state.mode !== 'reply') return;
        const height = reply.dataset.state === 'text' ? replyBoxHeight() : state.config.dotDiameter;
        doc.documentElement.style.setProperty('--reply-height', `${height}px`);
        requestLayout('reply', height);
        keepAtBottom();
      });
    }

    function showTranscript() {
      if (reply.dataset.state === 'text') return;
      reply.dataset.state = 'text';
      scheduleLayout();
    }

    function createTurn(question) {
      const section = doc.createElement('section');
      section.className = 'turn';
      const questionNode = doc.createElement('div');
      questionNode.className = 'question';
      questionNode.textContent = question;
      const answerNode = doc.createElement('div');
      answerNode.className = 'answer md';
      section.appendChild(questionNode);
      section.appendChild(answerNode);
      transcript.appendChild(section);
      return { section, questionNode, answerNode, question, answer: '', error: '', cache: null, rejected: false };
    }

    function turnSize(turn) {
      return turn.question.length + turn.answer.length + turn.error.length;
    }

    function removeTurns(list) {
      if (!list.length) return;
      for (const turn of list) {
        if (turn.section.parentNode === transcript) transcript.removeChild(turn.section);
      }
      state.turns = state.turns.filter((turn) => !list.includes(turn));
    }

    function renderAnswer(turn) {
      const markdown = global.__assistantMarkdown;
      if (markdown && typeof markdown.render === 'function') {
        turn.cache = markdown.render(turn.answerNode, turn.answer, turn.cache);
      } else {
        turn.answerNode.textContent = turn.answer;
      }
    }

    // 一直不缩回地连续追问时，对话框的文字不能无限攒：超过上限从最早的一轮开始丢（最新一轮不丢）。
    function trimTranscript() {
      let total = state.turns.reduce((sum, turn) => sum + turnSize(turn), 0);
      while (total > MAX_TRANSCRIPT_LENGTH && state.turns.length > 1 && state.turns[0] !== state.current) {
        const oldest = state.turns[0];
        total -= turnSize(oldest);
        removeTurns([oldest]);
      }
    }

    function flushDelta() {
      state.flushScheduled = false;
      const turn = state.current;
      if (!state.pendingDelta || !turn) {
        state.pendingDelta = '';
        return;
      }
      turn.answer += state.pendingDelta;
      state.pendingDelta = '';
      turn.answerNode.classList.remove('waiting');
      renderAnswer(turn);
      showTranscript();
      keepAtBottom();
    }

    function queueDelta(text) {
      state.pendingDelta += text;
      if (state.flushScheduled) return;
      state.flushScheduled = true;
      view.requestAnimationFrame(flushDelta);
    }

    function backToCapsule() {
      reply.hidden = true;
      reply.dataset.state = 'pending';
      if (state.mode === 'reply') {
        state.mode = 'capsule';
        stage.dataset.mode = 'capsule';
        requestLayout('capsule');
      }
    }

    function beginTurnView(question) {
      // 上一次没被受理的提示不再需要
      removeTurns(state.turns.filter((turn) => turn.rejected));
      // 对话框已经弹出：追问直接排在框内；否则（首问）先显示等待条，出字后再弹出
      const followUp = state.turns.length > 0 && reply.dataset.state === 'text';
      if (!followUp) reply.dataset.state = 'pending';
      const turn = createTurn(question);
      if (followUp) turn.answerNode.classList.add('waiting');
      state.turns.push(turn);
      state.current = turn;
      state.stickToBottom = true;
      reply.hidden = false;
      state.mode = 'reply';
      stage.dataset.mode = 'reply';
      scheduleLayout();
      keepAtBottom();
    }

    function endTurnView(event) {
      flushDelta();
      const turn = state.current;
      state.current = null;
      if (turn) turn.answerNode.classList.remove('waiting');
      if (event.reason === 'error') {
        if (turn) {
          turn.error = event.message || '对话失败，请稍后重试';
          const node = doc.createElement('div');
          node.className = 'error';
          node.textContent = turn.error;
          turn.section.appendChild(node);
        }
        showTranscript();
      } else if (turn && !turn.answer && reply.dataset.state === 'pending') {
        // 首问一个字都没出就停止：撤掉这一轮，收起等待条，回到只有输入框的样子
        removeTurns([turn]);
        if (!state.turns.length) backToCapsule();
      }
      trimTranscript();
      scheduleLayout();
      keepAtBottom();
    }

    function clearTranscript() {
      state.turns = [];
      state.current = null;
      state.pendingDelta = '';
      transcript.textContent = '';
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
      // 没被受理（过长、正忙、发送失败）：这一轮的问题不留在对话框里，只显示原因（下次发送时一并撤掉），
      //   内容放回输入框；期间用户又输入了新内容则不覆盖
      const turn = state.current;
      if (turn) {
        turn.rejected = true;
        turn.question = '';
        turn.answer = '';
        turn.section.textContent = '';
      }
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
      requestLayout('capsule');
      // 窗口先变宽，下一帧再让胶囊展开，圆点位置不跳
      view.requestAnimationFrame(() => {
        if (state.mode === 'dot') return;
        stage.classList.add('is-expanded');
        input.focus();
      });
      restartIdleTimer();
      // 点开时鼠标就停在浮窗上：从现在开始计时
      startHoverTimer();
    }

    function collapse() {
      if (state.mode === 'dot') return;
      clearIdleTimer();
      clearHoverTimer();
      state.closeArmed = false;
      state.mode = 'dot';
      stage.dataset.mode = 'dot';
      state.generating = false;
      state.turnId = 0;
      clearTranscript();
      input.value = '';
      input.tabIndex = -1;
      input.blur();
      refreshActionKey();
      reply.hidden = true;
      reply.dataset.state = 'pending';
      stage.classList.remove('is-expanded');
      // 对话立即清掉（收回动画期间重新点开也是全新对话）；窗口等胶囊收回圆点后再缩小
      api.collapse();
      state.collapseTimer = view.setTimeout(() => {
        state.collapseTimer = null;
        if (state.mode === 'dot' && !state.disposed) requestLayout('dot');
      }, COLLAPSE_ANIMATION_MS);
    }

    // 保持展开，只清掉对话框：回到刚展开时只有输入框的样子
    function clearConversationView() {
      state.generating = false;
      state.turnId = 0;
      clearTranscript();
      backToCapsule();
      refreshActionKey();
      restartIdleTimer();
    }

    // ---- 主进程事件 ----

    function handleEvent(event) {
      if (!event || state.disposed) return;
      if (event.type === 'layout' || event.type === 'config') {
        applyMetrics(event);
        if (event.type === 'config') {
          restartIdleTimer();
        } else {
          // 主进程按自己记的形态摆好了窗口（切换形态的回执、换屏、拖动结束、改设置）：按新尺寸重算，
          //   算出的请求与最近一次相同就不再发（requestLayout 去重）；主进程记的形态与最近一次请求不一致时才重新请求
          if (typeof event.mode !== 'string' || event.mode !== String(state.layoutKey).split(':')[0]) state.layoutKey = null;
          scheduleLayout();
        }
        return;
      }
      // 系统关窗快捷键（Alt+F4 等）：按缩回处理
      if (event.type === 'collapse') {
        collapse();
        return;
      }
      // 设置里换了接入方式、接口地址或会话：之前的问答不再属于接下来的对话，清掉对话框（输入框里没发出去的内容保留）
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
      onTyping();
      refreshActionKey();
      restartIdleTimer();
    });
    doc.addEventListener('keydown', (event) => {
      if (event.target !== input && event.key === 'Escape') onKeyDown(event);
    });
    action.addEventListener('click', onActionClick);
    capsule.addEventListener('pointerdown', onPointerDown);
    capsule.addEventListener('pointermove', onPointerMove);
    capsule.addEventListener('pointerup', onPointerUp);
    capsule.addEventListener('pointercancel', onPointerUp);
    stage.addEventListener('pointerenter', onStagePointerEnter);
    stage.addEventListener('pointermove', onStagePointerMove);
    stage.addEventListener('pointerleave', onStagePointerLeave);
    // 捕获阶段监听：不受页面里其他处理的 stopPropagation 影响
    ['keydown', 'pointerdown', 'wheel'].forEach((type) => {
      doc.addEventListener(type, reportActivity, { passive: true, capture: true });
    });
    doc.addEventListener('keydown', onAnyKeyDown, { passive: true, capture: true });
    doc.addEventListener('wheel', onAnyWheel, { passive: true, capture: true });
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
      snapshot: () => ({
        mode: state.mode,
        generating: state.generating,
        turnId: state.turnId,
        turns: state.turns.length,
        closeArmed: state.closeArmed
      })
    });
  }

  global.__assistantWindow = Object.freeze({ createAssistantWindow });

  if (global.assistantApi && !global.__assistantWindowManualStart) {
    global.__assistantWindowInstance = createAssistantWindow({ api: global.assistantApi, document: global.document, window: global });
  }
})(window);
