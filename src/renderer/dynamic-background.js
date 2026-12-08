'use strict';

// v3.2.26 动态背景特效：深色模式下主页面底层的一片淡字符，鼠标在功能框外移动时泛起圆形涟漪。
// 本文件不读 desktopApi、不发 IPC；是否启用由应用壳按外观设置与当前主题决定后调用 setActive。
(function installDynamicBackground(root) {
  const GLYPH_COLOR = '#FF79C6';
  const GLYPHS = Object.freeze('{}[]()<>/\\|=+-*&%$#@!?;:.,_~^01'.split(''));
  const CELL_WIDTH = 16;
  const CELL_HEIGHT = 22;
  const GLYPH_FONT = '13px ui-monospace, "SF Mono", Menlo, Consolas, "Courier New", monospace';
  const GLOW_PADDING = 8;
  const GLOW_THRESHOLD = 0.5;
  const MIN_VISIBLE_ALPHA = 0.02;
  const MAX_DEVICE_PIXEL_RATIO = 2;

  const RIPPLE_LIFE_MS = 1600;
  const RIPPLE_MAX_RADIUS = 190;
  const RIPPLE_RING_WIDTH = 22;
  const SPAWN_MIN_INTERVAL_MS = 140;
  const SPAWN_MIN_DISTANCE = 36;
  const MAX_RIPPLES = 10;
  // 只有常驻层时约 12 帧/秒；有涟漪时跟随屏幕刷新。
  const AMBIENT_FRAME_MS = 80;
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
    const afterglow = distance < radius && radius > 0 ? 0.14 * (distance / radius) : 0;
    return (ring + afterglow) * fade;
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
    let ripples = [];
    let lastSpawn = null;
    let frame = null;
    let lastDrawAt = -Infinity;
    let focused = true;
    let modalOpen = false;
    let listeners = null;
    let modalObserver = null;

    const paused = () => document.hidden === true || !focused || modalOpen;

    function buildAtlas() {
      const cellWidth = CELL_WIDTH + GLOW_PADDING * 2;
      const cellHeight = CELL_HEIGHT + GLOW_PADDING * 2;
      const sheet = document.createElement('canvas');
      sheet.width = Math.ceil(cellWidth * GLYPHS.length * ratio);
      sheet.height = Math.ceil(cellHeight * 2 * ratio);
      const pen = sheet.getContext('2d');
      pen.setTransform(ratio, 0, 0, ratio, 0, 0);
      pen.font = GLYPH_FONT;
      pen.textAlign = 'center';
      pen.textBaseline = 'middle';
      pen.fillStyle = GLYPH_COLOR;
      // 第一行是清晰字符，第二行预先带辉光，逐帧绘制时不再计算阴影。
      for (let row = 0; row < 2; row += 1) {
        pen.shadowColor = GLYPH_COLOR;
        pen.shadowBlur = row === 1 ? GLOW_PADDING : 0;
        GLYPHS.forEach((glyph, index) => {
          pen.fillText(glyph, cellWidth * index + cellWidth / 2, cellHeight * row + cellHeight / 2);
        });
      }
      return { sheet, cellWidth, cellHeight };
    }

    function resize() {
      if (!canvas) return;
      const nextRatio = Math.min(MAX_DEVICE_PIXEL_RATIO, Math.max(1, Number(view.devicePixelRatio) || 1));
      width = view.innerWidth;
      height = view.innerHeight;
      canvas.width = Math.ceil(width * nextRatio);
      canvas.height = Math.ceil(height * nextRatio);
      if (!atlas || nextRatio !== ratio) {
        ratio = nextRatio;
        atlas = buildAtlas();
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      // 立即画一帧：窗口失焦或弹窗打开而暂停时，背景也不会是空的。
      lastDrawAt = now();
      draw(lastDrawAt);
      schedule();
    }

    function draw(time) {
      context.clearRect(0, 0, width, height);
      const columns = Math.ceil(width / CELL_WIDTH);
      const rows = Math.ceil(height / CELL_HEIGHT);
      const reach = RIPPLE_MAX_RADIUS + RIPPLE_RING_WIDTH * 3;
      for (let row = 0; row < rows; row += 1) {
        const centerY = row * CELL_HEIGHT + CELL_HEIGHT / 2;
        for (let col = 0; col < columns; col += 1) {
          const centerX = col * CELL_WIDTH + CELL_WIDTH / 2;
          let alpha = ambientAlpha(col, row, time);
          let lit = 0;
          for (const ripple of ripples) {
            const dx = centerX - ripple.x;
            const dy = centerY - ripple.y;
            if (Math.abs(dx) > reach || Math.abs(dy) > reach) continue;
            lit += rippleIntensity(dx, dy, time - ripple.time);
          }
          alpha += lit;
          if (alpha < MIN_VISIBLE_ALPHA) continue;
          // 被涟漪点亮的字符跳变得更快，常驻层每格按各自相位缓慢换字。
          const tick = lit > 0.08
            ? Math.floor(time / 90)
            : Math.floor((time + hash01(col, row, 3) * AMBIENT_GLYPH_PERIOD_MS) / AMBIENT_GLYPH_PERIOD_MS);
          const sourceX = glyphIndexAt(col, row, tick) * atlas.cellWidth * ratio;
          const glow = alpha >= GLOW_THRESHOLD;
          context.globalAlpha = Math.min(1, alpha);
          context.drawImage(
            atlas.sheet,
            sourceX, glow ? atlas.cellHeight * ratio : 0, atlas.cellWidth * ratio, atlas.cellHeight * ratio,
            col * CELL_WIDTH - GLOW_PADDING, row * CELL_HEIGHT - GLOW_PADDING, atlas.cellWidth, atlas.cellHeight
          );
        }
      }
      context.globalAlpha = 1;
    }

    function tick() {
      frame = null;
      if (!active || paused()) return;
      const time = now();
      ripples = ripples.filter((ripple) => time - ripple.time < RIPPLE_LIFE_MS);
      if (ripples.length > 0 || time - lastDrawAt >= AMBIENT_FRAME_MS) {
        draw(time);
        lastDrawAt = time;
      }
      schedule();
    }

    function schedule() {
      if (frame !== null || !active || paused()) return;
      frame = view.requestAnimationFrame(tick);
    }

    function handleMouseMove(event) {
      if (!active || paused()) return;
      if (!isOutsideFeatureBox(event.target)) return;
      const next = { x: event.clientX, y: event.clientY, time: now() };
      if (!shouldSpawnRipple(lastSpawn, next)) return;
      lastSpawn = next;
      ripples.push(next);
      if (ripples.length > MAX_RIPPLES) ripples.splice(0, ripples.length - MAX_RIPPLES);
      schedule();
    }

    function mount() {
      canvas = document.createElement('canvas');
      canvas.className = CANVAS_CLASS;
      canvas.setAttribute('aria-hidden', 'true');
      context = canvas.getContext('2d');
      host.insertBefore(canvas, host.firstChild);
      host.classList.add(HOST_ACTIVE_CLASS);
      focused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
      modalOpen = Boolean(modalRoot) && modalRoot.childElementCount > 0;
      listeners = new AbortController();
      const options = { signal: listeners.signal };
      view.addEventListener('mousemove', handleMouseMove, { ...options, passive: true });
      view.addEventListener('resize', resize, options);
      view.addEventListener('focus', () => { focused = true; schedule(); }, options);
      view.addEventListener('blur', () => { focused = false; }, options);
      document.addEventListener('visibilitychange', schedule, options);
      if (modalRoot && typeof view.MutationObserver === 'function') {
        modalObserver = new view.MutationObserver(() => {
          modalOpen = modalRoot.childElementCount > 0;
          schedule();
        });
        modalObserver.observe(modalRoot, { childList: true });
      }
      resize();
    }

    function unmount() {
      listeners?.abort();
      listeners = null;
      modalObserver?.disconnect();
      modalObserver = null;
      if (frame !== null) view.cancelAnimationFrame(frame);
      frame = null;
      canvas?.remove();
      host.classList.remove(HOST_ACTIVE_CLASS);
      canvas = null;
      context = null;
      atlas = null;
      ripples = [];
      lastSpawn = null;
    }

    function setActive(next) {
      const wanted = Boolean(next) && !disposed;
      if (wanted === active) return active;
      active = wanted;
      if (active) mount();
      else unmount();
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
      getRippleCount: () => ripples.length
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
    AMBIENT_FRAME_MS,
    glyphAt,
    rippleRadius,
    rippleIntensity,
    ambientAlpha,
    isOutsideFeatureBox,
    shouldSpawnRipple,
    create
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  if (root) root.DynamicBackground = exported;
})(typeof window !== 'undefined' ? window : null);
