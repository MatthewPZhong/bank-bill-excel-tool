'use strict';

// v3.2.26 动态背景特效：深色模式下主页面底层的一片淡字符，鼠标在功能框外移动时泛起圆形涟漪。
// v3.2.27：加一团逐帧贴着鼠标的光晕，涟漪改短改小——原先只有每 140ms 才生成一道、持续 1.6 秒的涟漪，
// 亮带整体落后鼠标约 0.6 秒，快速移动时鼠标处是暗的。
// 本文件不读 desktopApi、不发 IPC；是否启用由应用壳按外观设置与当前主题决定后调用 setActive。
(function installDynamicBackground(root) {
  const GLYPH_COLOR = '#FF79C6';
  const GLYPHS = Object.freeze('{}[]()<>/\\|=+-*&%$#@!?;:.,_~^01'.split(''));
  const CELL_WIDTH = 16;
  const CELL_HEIGHT = 22;
  const GLYPH_FONT_SIZE = 13;
  const GLYPH_FONT_FAMILY = 'ui-monospace, "SF Mono", Menlo, Consolas, "Courier New", monospace';
  // 辉光收在字符自己的格子内：格子互不重叠，才能只重画被涟漪波及的格子。
  const GLOW_BLUR = 5;
  const GLOW_THRESHOLD = 0.5;
  const MIN_VISIBLE_ALPHA = 0.02;
  const MAX_DEVICE_PIXEL_RATIO = 2;

  const RIPPLE_LIFE_MS = 650;
  const RIPPLE_MAX_RADIUS = 110;
  const RIPPLE_RING_WIDTH = 18;
  const RIPPLE_AFTERGLOW = 0.08;
  const SPAWN_MIN_INTERVAL_MS = 110;
  const SPAWN_MIN_DISTANCE = 30;
  const MAX_RIPPLES = 5;
  // 鼠标光晕：以鼠标当前位置为中心的一团亮字，每帧跟着走；鼠标停下或移入功能框后保持片刻再淡出。
  const CURSOR_GLOW_RADIUS = 44;
  const CURSOR_GLOW_STRENGTH = 0.8;
  const CURSOR_GLOW_HOLD_MS = 120;
  const CURSOR_GLOW_FADE_MS = 380;
  const CURSOR_GLOW_REACH = CURSOR_GLOW_RADIUS * 2.5;
  // 被点亮的字符换字的间隔；太快会满屏闪。
  const LIT_GLYPH_PERIOD_MS = 140;
  // 只有常驻层时约 12 帧/秒；有涟漪时跟随屏幕刷新。
  const AMBIENT_FRAME_MS = 80;
  // 没有涟漪时不逐帧空转：用定时器睡到下一次常驻帧之前，提前一帧左右醒来再交给 requestAnimationFrame 对齐。
  const IDLE_WAKE_LEAD_MS = 16;
  const MIN_IDLE_SLEEP_MS = 4;
  const AMBIENT_GLYPH_PERIOD_MS = 4200;
  const TWINKLE_PERIOD_MS = 1800;

  // 鼠标在这些区域内不触发涟漪：模块功能框、标题栏、模块切换、左下工具按钮和任何弹窗。
  const BLOCKED_SELECTOR = '.control-board, .window-bar, .module-switcher, #backgroundTool, #modalRoot';
  const HOST_ACTIVE_CLASS = 'has-dynamic-background';
  const CANVAS_CLASS = 'dynamic-background-canvas';

  function hash01(a, b, c) {
    let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263) ^ Math.imul(c | 0, 1442695041);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }

  function glyphIndexAt(col, row, tick) {
    return Math.floor(hash01(col, row, tick) * GLYPHS.length);
  }

  function glyphAt(col, row, tick) {
    return GLYPHS[glyphIndexAt(col, row, tick)];
  }

  function rippleRadius(age) {
    const progress = Math.min(1, Math.max(0, age / RIPPLE_LIFE_MS));
    return RIPPLE_MAX_RADIUS * (1 - (1 - progress) * (1 - progress));
  }

  // 一道涟漪在某点的亮度：以鼠标位置为圆心的一圈高斯亮带，随寿命向外扩并淡出；圈内留一点余晖。
  function rippleIntensity(dx, dy, age) {
    if (age < 0 || age >= RIPPLE_LIFE_MS) return 0;
    const progress = age / RIPPLE_LIFE_MS;
    const fade = Math.pow(1 - progress, 1.4);
    const radius = rippleRadius(age);
    const distance = Math.hypot(dx, dy);
    const offset = (distance - radius) / RIPPLE_RING_WIDTH;
    const ring = Math.exp(-offset * offset);
    const afterglow = distance < radius && radius > 0 ? RIPPLE_AFTERGLOW * (distance / radius) : 0;
    return (ring + afterglow) * fade;
  }

  // 鼠标光晕在某点的亮度：离鼠标越近越亮；idle 是距上一次框外移动过去的时间，超过保持时间后线性淡出。
  function cursorGlowIntensity(dx, dy, idle = 0) {
    if (idle < 0 || idle >= CURSOR_GLOW_HOLD_MS + CURSOR_GLOW_FADE_MS) return 0;
    const fade = idle <= CURSOR_GLOW_HOLD_MS ? 1 : 1 - (idle - CURSOR_GLOW_HOLD_MS) / CURSOR_GLOW_FADE_MS;
    const offset = Math.hypot(dx, dy) / CURSOR_GLOW_RADIUS;
    return CURSOR_GLOW_STRENGTH * Math.exp(-offset * offset) * fade;
  }

  function cursorGlowBox(pointer) {
    return {
      left: pointer.x - CURSOR_GLOW_REACH, right: pointer.x + CURSOR_GLOW_REACH,
      top: pointer.y - CURSOR_GLOW_REACH, bottom: pointer.y + CURSOR_GLOW_REACH
    };
  }

  // 常驻层：几组慢速正弦叠成缓慢流动的明暗，外加零星闪烁；整体保持很淡。
  function ambientAlpha(col, row, time) {
    const wave = (Math.sin(col * 0.21 + time * 0.00035)
      + Math.sin(row * 0.33 - time * 0.00027)
      + Math.sin((col + row) * 0.12 + time * 0.0005)) / 3;
    const flow = (wave + 1) / 2;
    let alpha = 0.04 + 0.07 * flow * flow + 0.025 * hash01(col, row, 11);
    const bucket = Math.floor(time / TWINKLE_PERIOD_MS);
    if (hash01(col, row, bucket + 97) > 0.985) {
      const phase = (time % TWINKLE_PERIOD_MS) / TWINKLE_PERIOD_MS;
      alpha += 0.16 * (1 - Math.abs(phase * 2 - 1));
    }
    return alpha;
  }

  function isOutsideFeatureBox(target) {
    return Boolean(target) && typeof target.closest === 'function' && target.closest(BLOCKED_SELECTOR) === null;
  }

  // 生成节流：离上一道涟漪足够久且移动得足够远才生成下一道。
  function shouldSpawnRipple(last, next) {
    if (!last) return true;
    return next.time - last.time >= SPAWN_MIN_INTERVAL_MS
      && Math.hypot(next.x - last.x, next.y - last.y) >= SPAWN_MIN_DISTANCE;
  }

  // 一道涟漪当前波及的矩形范围（CSS 像素）；涟漪只向外扩，此前亮过的格子都在这个范围内。
  function rippleBox(ripple, age) {
    const extent = (age >= RIPPLE_LIFE_MS ? RIPPLE_MAX_RADIUS : rippleRadius(age)) + RIPPLE_RING_WIDTH * 3;
    return { left: ripple.x - extent, right: ripple.x + extent, top: ripple.y - extent, bottom: ripple.y + extent };
  }

  // 把若干矩形换成按行合并的格子区间，只重画这些格子，不必整窗重绘。
  function dirtyRowSpans(boxes, columns, rows) {
    const byRow = new Map();
    for (const box of boxes) {
      const from = Math.max(0, Math.floor(box.left / CELL_WIDTH));
      const to = Math.min(columns - 1, Math.floor(box.right / CELL_WIDTH));
      const first = Math.max(0, Math.floor(box.top / CELL_HEIGHT));
      const last = Math.min(rows - 1, Math.floor(box.bottom / CELL_HEIGHT));
      if (from > to) continue;
      for (let row = first; row <= last; row += 1) {
        if (!byRow.has(row)) byRow.set(row, []);
        byRow.get(row).push([from, to]);
      }
    }
    const spans = [];
    for (const row of [...byRow.keys()].sort((a, b) => a - b)) {
      const intervals = byRow.get(row).sort((a, b) => a[0] - b[0]);
      let [from, to] = intervals[0];
      for (const [nextFrom, nextTo] of intervals.slice(1)) {
        if (nextFrom <= to + 1) {
          to = Math.max(to, nextTo);
        } else {
          spans.push({ row, from, to });
          from = nextFrom;
          to = nextTo;
        }
      }
      spans.push({ row, from, to });
    }
    return spans;
  }

  function create({ host, document, window: view, modalRoot = null, signal = null, now = () => view.performance.now() } = {}) {
    if (!host || !document || !view) throw new TypeError('动态背景需要宿主节点、document 与 window');
    let active = false;
    let disposed = false;
    let canvas = null;
    let context = null;
    let atlas = null;
    let ratio = 1;
    let width = 0;
    let height = 0;
    let columns = 0;
    let rows = 0;
    let ripples = [];
    // 已结束或被数量上限挤掉的涟漪：下一帧把它们波及过的范围重画一次，抹掉残留的亮字。
    let retired = [];
    let lastSpawn = null;
    // 鼠标在功能框外最近一次的位置与时间；光晕淡完后清空。
    let pointer = null;
    // 画面上现存光晕占的范围：鼠标移走或光晕淡完后，下一帧把这块重画一次。
    let glowPainted = null;
    let frame = null;
    let idleTimer = null;
    let sizeObserver = null;
    let lastAmbientAt = -Infinity;
    let focused = true;
    let modalOpen = false;
    let listeners = null;
    let modalObserver = null;
    // 动画时钟：暂停期间不走，恢复后从暂停时的画面接着播。
    let pausedAt = null;
    let pausedTotal = 0;

    const paused = () => document.hidden === true || !focused || modalOpen;

    function syncClock() {
      const wall = now();
      if (paused()) {
        if (pausedAt === null) pausedAt = wall;
      } else if (pausedAt !== null) {
        pausedTotal += wall - pausedAt;
        pausedAt = null;
      }
    }

    function animationTime() {
      return (pausedAt === null ? now() : pausedAt) - pausedTotal;
    }

    function buildAtlas() {
      // 图集按设备像素绘制，格子取整，取样时不会带出相邻字符。
      const cellWidth = Math.ceil(CELL_WIDTH * ratio);
      const cellHeight = Math.ceil(CELL_HEIGHT * ratio);
      const sheet = document.createElement('canvas');
      sheet.width = cellWidth * GLYPHS.length;
      sheet.height = cellHeight * 2;
      const pen = sheet.getContext('2d');
      if (!pen) throw new Error('动态背景无法创建字符图集');
      pen.font = `${GLYPH_FONT_SIZE * ratio}px ${GLYPH_FONT_FAMILY}`;
      pen.textAlign = 'center';
      pen.textBaseline = 'middle';
      pen.fillStyle = GLYPH_COLOR;
      pen.shadowColor = GLYPH_COLOR;
      // 第一行是清晰字符，第二行预先带辉光，逐帧绘制时不再计算阴影；每格裁剪，辉光不越界。
      for (let row = 0; row < 2; row += 1) {
        GLYPHS.forEach((glyph, index) => {
          pen.save();
          pen.beginPath();
          pen.rect(cellWidth * index, cellHeight * row, cellWidth, cellHeight);
          pen.clip();
          pen.shadowBlur = row === 1 ? GLOW_BLUR * ratio : 0;
          pen.fillText(glyph, cellWidth * index + cellWidth / 2, cellHeight * row + cellHeight / 2);
          pen.restore();
        });
      }
      return { sheet, cellWidth, cellHeight };
    }

    function paintCell(col, row, ambientTime, time) {
      const centerX = col * CELL_WIDTH + CELL_WIDTH / 2;
      const centerY = row * CELL_HEIGHT + CELL_HEIGHT / 2;
      const reach = RIPPLE_MAX_RADIUS + RIPPLE_RING_WIDTH * 3;
      let lit = 0;
      for (const ripple of ripples) {
        const dx = centerX - ripple.x;
        const dy = centerY - ripple.y;
        if (Math.abs(dx) > reach || Math.abs(dy) > reach) continue;
        lit += rippleIntensity(dx, dy, time - ripple.time);
      }
      if (pointer) lit += cursorGlowIntensity(centerX - pointer.x, centerY - pointer.y, time - pointer.time);
      const alpha = ambientAlpha(col, row, ambientTime) + lit;
      if (alpha < MIN_VISIBLE_ALPHA) return;
      // 被涟漪点亮的字符跳变得更快，常驻层每格按各自相位缓慢换字。
      const tick = lit > 0.08
        ? Math.floor(time / LIT_GLYPH_PERIOD_MS)
        : Math.floor((ambientTime + hash01(col, row, 3) * AMBIENT_GLYPH_PERIOD_MS) / AMBIENT_GLYPH_PERIOD_MS);
      context.globalAlpha = Math.min(1, alpha);
      context.drawImage(
        atlas.sheet,
        glyphIndexAt(col, row, tick) * atlas.cellWidth, alpha >= GLOW_THRESHOLD ? atlas.cellHeight : 0,
        atlas.cellWidth, atlas.cellHeight,
        col * CELL_WIDTH, row * CELL_HEIGHT, CELL_WIDTH, CELL_HEIGHT
      );
    }

    // 整窗重画：常驻层按低帧率推进，同时带上当时的涟漪。
    function paintAll(time) {
      context.clearRect(0, 0, width, height);
      for (let row = 0; row < rows; row += 1) {
        for (let col = 0; col < columns; col += 1) paintCell(col, row, time, time);
      }
      context.globalAlpha = 1;
      lastAmbientAt = time;
      retired = [];
      glowPainted = pointer ? cursorGlowBox(pointer) : null;
    }

    // 两次整窗重画之间：只重画涟漪与鼠标光晕波及的格子，常驻层沿用上次整窗重画的时间点，与周围一致。
    function paintRipples(time) {
      const boxes = ripples.map((ripple) => rippleBox(ripple, time - ripple.time))
        .concat(retired.map((ripple) => rippleBox(ripple, RIPPLE_LIFE_MS)));
      retired = [];
      // 光晕跟着鼠标走：上一帧占的范围要擦掉，这一帧的位置要画上。
      if (glowPainted) boxes.push(glowPainted);
      glowPainted = pointer ? cursorGlowBox(pointer) : null;
      if (glowPainted) boxes.push(glowPainted);
      for (const span of dirtyRowSpans(boxes, columns, rows)) {
        context.clearRect(span.from * CELL_WIDTH, span.row * CELL_HEIGHT, (span.to - span.from + 1) * CELL_WIDTH, CELL_HEIGHT);
        for (let col = span.from; col <= span.to; col += 1) paintCell(col, span.row, lastAmbientAt, time);
      }
      context.globalAlpha = 1;
    }

    function resize() {
      if (!canvas) return;
      syncClock();
      // 像素比取到 0.5 的整数倍：格子边界落在画布的整像素上，局部擦除不会蹭到相邻格子（如 Windows 125% 缩放）。
      const deviceRatio = Math.round((Number(view.devicePixelRatio) || 1) * 2) / 2;
      const nextRatio = Math.min(MAX_DEVICE_PIXEL_RATIO, Math.max(1, deviceRatio));
      // 按不含滚动条的视口尺寸作画，也就是固定定位画布的显示尺寸：页面出现占位滚动条时画布比窗口窄，
      // 按窗口宽度画会被横向压缩，涟漪也会偏离鼠标。不读画布自身的尺寸，免得它反过来受绘图缓冲区影响。
      const page = document.documentElement;
      const nextWidth = page?.clientWidth || view.innerWidth;
      const nextHeight = page?.clientHeight || view.innerHeight;
      if (atlas && nextWidth === width && nextHeight === height && nextRatio === ratio) return;
      width = nextWidth;
      height = nextHeight;
      columns = Math.ceil(width / CELL_WIDTH);
      rows = Math.ceil(height / CELL_HEIGHT);
      canvas.width = Math.ceil(width * nextRatio);
      canvas.height = Math.ceil(height * nextRatio);
      if (!atlas || nextRatio !== ratio) {
        ratio = nextRatio;
        atlas = buildAtlas();
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      // 立即画一帧：窗口失焦或弹窗打开而暂停时，背景也不会是空的；暂停中画的是冻结的时间点。
      paintAll(animationTime());
      schedule();
    }

    function tick() {
      frame = null;
      syncClock();
      if (!active || paused()) return;
      const time = animationTime();
      const alive = [];
      for (const ripple of ripples) (time - ripple.time < RIPPLE_LIFE_MS ? alive : retired).push(ripple);
      ripples = alive;
      if (pointer && time - pointer.time >= CURSOR_GLOW_HOLD_MS + CURSOR_GLOW_FADE_MS) pointer = null;
      if (time - lastAmbientAt >= AMBIENT_FRAME_MS) paintAll(time);
      else if (animating()) paintRipples(time);
      schedule();
    }

    // 有涟漪、鼠标光晕或待擦除的残留时逐帧画，否则只按常驻层的低帧率推进。
    function animating() {
      return ripples.length > 0 || retired.length > 0 || pointer !== null || glowPainted !== null;
    }

    function schedule() {
      syncClock();
      if (frame !== null || idleTimer !== null || !active || paused()) return;
      const sleep = animating() ? 0 : lastAmbientAt + AMBIENT_FRAME_MS - animationTime() - IDLE_WAKE_LEAD_MS;
      if (sleep >= MIN_IDLE_SLEEP_MS) {
        idleTimer = view.setTimeout(() => { idleTimer = null; schedule(); }, sleep);
      } else {
        frame = view.requestAnimationFrame(tick);
      }
    }

    // 鼠标在框外移动时立即回到逐帧。
    function wake() {
      if (idleTimer !== null) view.clearTimeout(idleTimer);
      idleTimer = null;
      schedule();
    }

    function handleMouseMove(event) {
      syncClock();
      if (!active || paused()) return;
      if (!isOutsideFeatureBox(event.target)) return;
      const next = { x: event.clientX, y: event.clientY, time: animationTime() };
      // 光晕每次移动都更新到鼠标当前位置；涟漪另按节流生成。
      pointer = next;
      if (shouldSpawnRipple(lastSpawn, next)) {
        lastSpawn = next;
        ripples.push(next);
        if (ripples.length > MAX_RIPPLES) retired.push(...ripples.splice(0, ripples.length - MAX_RIPPLES));
      }
      wake();
    }

    function mount() {
      const surface = document.createElement('canvas');
      context = surface.getContext('2d');
      if (!context) throw new Error('动态背景无法创建画布');
      canvas = surface;
      canvas.className = CANVAS_CLASS;
      canvas.setAttribute('aria-hidden', 'true');
      host.insertBefore(canvas, host.firstChild);
      host.classList.add(HOST_ACTIVE_CLASS);
      focused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
      modalOpen = Boolean(modalRoot) && modalRoot.childElementCount > 0;
      pausedAt = null;
      pausedTotal = 0;
      lastAmbientAt = -Infinity;
      listeners = new AbortController();
      const options = { signal: listeners.signal };
      view.addEventListener('mousemove', handleMouseMove, { ...options, passive: true });
      view.addEventListener('resize', resize, options);
      view.addEventListener('focus', () => { focused = true; schedule(); }, options);
      view.addEventListener('blur', () => { focused = false; syncClock(); }, options);
      document.addEventListener('visibilitychange', schedule, options);
      if (modalRoot && typeof view.MutationObserver === 'function') {
        modalObserver = new view.MutationObserver(() => {
          modalOpen = modalRoot.childElementCount > 0;
          schedule();
        });
        modalObserver.observe(modalRoot, { childList: true });
      }
      resize();
      // 滚动条出现或消失只改变画布的显示尺寸，不触发窗口 resize。
      if (typeof view.ResizeObserver === 'function') {
        sizeObserver = new view.ResizeObserver(resize);
        sizeObserver.observe(canvas);
      }
    }

    function unmount() {
      listeners?.abort();
      listeners = null;
      modalObserver?.disconnect();
      modalObserver = null;
      sizeObserver?.disconnect();
      sizeObserver = null;
      if (frame !== null) view.cancelAnimationFrame(frame);
      frame = null;
      if (idleTimer !== null) view.clearTimeout(idleTimer);
      idleTimer = null;
      width = 0;
      height = 0;
      canvas?.remove();
      host.classList.remove(HOST_ACTIVE_CLASS);
      canvas = null;
      context = null;
      atlas = null;
      ripples = [];
      retired = [];
      lastSpawn = null;
      pointer = null;
      glowPainted = null;
    }

    function setActive(next) {
      const wanted = Boolean(next) && !disposed;
      if (wanted === active) return active;
      active = wanted;
      if (!active) {
        unmount();
        return active;
      }
      try {
        mount();
      } catch (error) {
        // 特效只是装饰：画布建不出来就保持静态背景，不能让异常打断应用壳初始化。
        active = false;
        unmount();
        view.console?.warn?.(`动态背景特效未启用：${error?.message || error}`);
      }
      return active;
    }

    function dispose() {
      if (disposed) return;
      setActive(false);
      disposed = true;
    }

    if (signal) {
      if (signal.aborted) dispose();
      else signal.addEventListener('abort', dispose, { once: true });
    }

    return {
      setActive,
      dispose,
      isActive: () => active,
      getRippleCount: () => ripples.length,
      hasCursorGlow: () => pointer !== null
    };
  }

  const exported = Object.freeze({
    GLYPH_COLOR,
    GLYPHS,
    BLOCKED_SELECTOR,
    RIPPLE_LIFE_MS,
    RIPPLE_MAX_RADIUS,
    SPAWN_MIN_INTERVAL_MS,
    SPAWN_MIN_DISTANCE,
    MAX_RIPPLES,
    CURSOR_GLOW_RADIUS,
    CURSOR_GLOW_STRENGTH,
    CURSOR_GLOW_HOLD_MS,
    CURSOR_GLOW_FADE_MS,
    AMBIENT_FRAME_MS,
    CELL_WIDTH,
    CELL_HEIGHT,
    glyphAt,
    rippleRadius,
    rippleIntensity,
    rippleBox,
    cursorGlowIntensity,
    dirtyRowSpans,
    ambientAlpha,
    isOutsideFeatureBox,
    shouldSpawnRipple,
    create
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  if (root) root.DynamicBackground = exported;
})(typeof window !== 'undefined' ? window : null);
