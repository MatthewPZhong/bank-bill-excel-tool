const test = require('node:test');
const assert = require('node:assert/strict');
const DynamicBackground = require('../../../src/renderer/dynamic-background');

const {
  GLYPH_COLOR, GLYPHS, BLOCKED_SELECTOR, RIPPLE_LIFE_MS, RIPPLE_MAX_RADIUS,
  SPAWN_MIN_INTERVAL_MS, SPAWN_MIN_DISTANCE, MAX_RIPPLES, AMBIENT_FRAME_MS,
  CURSOR_GLOW_RADIUS, CURSOR_GLOW_STRENGTH, CURSOR_GLOW_HOLD_MS, CURSOR_GLOW_FADE_MS,
  CELL_WIDTH, CELL_HEIGHT, glyphAt, rippleRadius, rippleIntensity, rippleBox, cursorGlowIntensity, dirtyRowSpans, ambientAlpha,
  isOutsideFeatureBox, shouldSpawnRipple, create
} = DynamicBackground;

// 只模拟动态背景用到的 window / document / canvas；事件登记遵守 AbortSignal，便于断言清理。
function makeEnv({
  focused = true, modalChildren = 0, width = 320, height = 220, devicePixelRatio = 1, displayWidth = null, failContextAt = null
} = {}) {
  let time = 1000;
  let pendingFrame = null;
  let pendingTimer = null;
  let nextFrameId = 0;
  let framesRun = 0;
  const cancelled = [];
  const warnings = [];
  const sizeObservers = [];
  const registrations = [];
  const canvases = [];
  const observers = [];
  function addEventListener(type, listener, options = {}) {
    const entry = { type, listener };
    registrations.push(entry);
    options.signal?.addEventListener('abort', () => registrations.splice(registrations.indexOf(entry), 1), { once: true });
  }
  function makeCanvas() {
    // draws 只数整窗清空（整窗重画），partials 记录局部清空的矩形（只重画涟漪波及的格子）；
    // cells 记录每个格子最近一次画上去的不透明度，以及取的是不是带辉光的那一行图集。
    const context = {
      draws: 0, partials: [], images: 0, texts: [], clips: 0, fillStyle: null, globalAlpha: 1, cells: new Map(),
      setTransform() {},
      save() {}, restore() {}, beginPath() {}, rect() {},
      clip() { this.clips += 1; },
      clearRect(x, y, w, h) {
        if (x === 0 && y === 0 && w === view.innerWidth && h === view.innerHeight) this.draws += 1;
        else this.partials.push({ x, y, w, h });
      },
      drawImage(_sheet, _sx, sy, _sw, _sh, dx, dy) {
        this.images += 1;
        this.cells.set(`${dx},${dy}`, { alpha: this.globalAlpha, glow: sy > 0 });
      },
      fillText(text) { this.texts.push(text); }
    };
    const order = canvases.length;
    const canvas = {
      className: '', width: 0, height: 0, attributes: {}, context,
      setAttribute(name, value) { this.attributes[name] = value; },
      getContext: () => (failContextAt === order ? null : context),
      remove() { host.children.splice(host.children.indexOf(this), 1); }
    };
    canvases.push(canvas);
    return canvas;
  }
  const classes = new Set();
  const host = {
    children: [{ id: 'windowBar' }],
    get firstChild() { return this.children[0] || null; },
    insertBefore(node, before) { this.children.splice(this.children.indexOf(before), 0, node); },
    classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name) }
  };
  const modalRoot = { childElementCount: modalChildren };
  const document = {
    hidden: false, hasFocus: () => focused, createElement: makeCanvas, addEventListener,
    // 不含滚动条的视口尺寸；页面出现占位滚动条时比窗口窄。
    documentElement: {
      get clientWidth() { return displayWidth === null ? view.innerWidth : displayWidth; },
      get clientHeight() { return view.innerHeight; }
    }
  };
  const view = {
    innerWidth: width, innerHeight: height, devicePixelRatio,
    performance: { now: () => time },
    requestAnimationFrame(callback) { pendingFrame = { id: ++nextFrameId, callback }; return pendingFrame.id; },
    cancelAnimationFrame(id) { cancelled.push(id); if (pendingFrame?.id === id) pendingFrame = null; },
    setTimeout(callback, delay) { pendingTimer = { id: ++nextFrameId, callback, at: time + delay }; return pendingTimer.id; },
    clearTimeout(id) { if (pendingTimer?.id === id) pendingTimer = null; },
    console: { warn: (message) => warnings.push(message) },
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; this.connected = false; sizeObservers.push(this); }
      observe() { this.connected = true; this.callback(); }
      disconnect() { this.connected = false; }
    },
    addEventListener,
    MutationObserver: class {
      constructor(callback) { this.callback = callback; this.connected = false; observers.push(this); }
      observe() { this.connected = true; }
      disconnect() { this.connected = false; }
    }
  };
  const emit = (type, event = {}) => registrations.filter((entry) => entry.type === type).forEach((entry) => entry.listener(event));
  const outside = { closest: () => null };
  const inside = { closest: (selector) => (selector === BLOCKED_SELECTOR ? { className: 'control-board' } : null) };
  return {
    host, document, view, modalRoot, canvases, cancelled, registrations, observers, sizeObservers, warnings, outside, inside,
    hasClass: (name) => classes.has(name),
    // 动画是否还在继续：有排队的帧，或正睡到下一次常驻帧。
    hasPendingFrame: () => pendingFrame !== null || pendingTimer !== null,
    isSleeping: () => pendingTimer !== null,
    framesRun: () => framesRun,
    advance: (ms) => { time += ms; },
    // 推进时间：先让到点的定时器醒来，再执行排队的那一帧（没有就什么也不做）。
    frame(ms = 16) {
      time += ms;
      if (pendingTimer && pendingTimer.at <= time) {
        const timer = pendingTimer;
        pendingTimer = null;
        timer.callback();
      }
      const current = pendingFrame;
      pendingFrame = null;
      if (!current) return;
      framesRun += 1;
      current.callback(time);
    },
    setDisplayWidth(next) {
      displayWidth = next;
      sizeObservers.filter((observer) => observer.connected).forEach((observer) => observer.callback());
    },
    move(target, x, y) { emit('mousemove', { target, clientX: x, clientY: y }); },
    emit,
    setModalChildren(count) {
      modalRoot.childElementCount = count;
      observers.filter((observer) => observer.connected).forEach((observer) => observer.callback());
    }
  };
}

const mainContext = (env) => env.canvases[0].context;

test('字符颜色固定为 #FF79C6，字符按格子与时间片确定性取值', () => {
  assert.equal(GLYPH_COLOR, '#FF79C6');
  for (const [col, row, tick] of [[0, 0, 0], [3, 7, 2], [119, 48, 999], [-1, 5, 4]]) {
    assert.equal(glyphAt(col, row, tick), glyphAt(col, row, tick));
    assert.ok(GLYPHS.includes(glyphAt(col, row, tick)));
  }
  const seen = new Set();
  for (let col = 0; col < 40; col += 1) seen.add(glyphAt(col, 0, 0));
  assert.ok(seen.size > 8, '同一行不应只出现少数几个字符');
});

test('涟漪是以鼠标位置为圆心的一圈亮带，随寿命向外扩并淡出，到期归零', () => {
  assert.equal(rippleRadius(0), 0);
  assert.equal(rippleRadius(RIPPLE_LIFE_MS), RIPPLE_MAX_RADIUS);
  assert.ok(rippleRadius(RIPPLE_LIFE_MS * 0.25) < rippleRadius(RIPPLE_LIFE_MS * 0.5));
  const age = RIPPLE_LIFE_MS * 0.3;
  const late = RIPPLE_LIFE_MS * 0.85;
  const onRing = rippleRadius(age);
  assert.ok(rippleIntensity(onRing, 0, age) > 0.45);
  assert.ok(rippleIntensity(onRing + 150, 0, age) < 0.01, '轮廓外侧远处不亮');
  assert.ok(rippleIntensity(onRing, 0, age) > rippleIntensity(onRing * 0.4, 0, age), '轮廓比圈内亮');
  assert.ok(rippleIntensity(rippleRadius(late), 0, late) < rippleIntensity(onRing, 0, age), '后期更暗');
  // 圆形：同一半径上各个方向亮度相同（取环内、环外各一圈，避开环上圈内余晖的分界）。
  for (const scale of [0.9, 1.1]) {
    const expected = rippleIntensity(onRing * scale, 0, age);
    assert.ok(expected > 0.05, '取样半径应仍在亮带范围内');
    for (const angle of [0.4, 1.3, Math.PI / 2, 2.6, Math.PI, 4.1, 5.5]) {
      const actual = rippleIntensity(Math.cos(angle) * onRing * scale, Math.sin(angle) * onRing * scale, age);
      assert.ok(Math.abs(actual - expected) < 1e-9, `${angle} 弧度方向亮度应与水平方向一致`);
    }
  }
  assert.equal(rippleIntensity(onRing, 0, RIPPLE_LIFE_MS), 0);
  assert.equal(rippleIntensity(onRing, 0, -1), 0);
});

test('常驻层始终可见但很淡', () => {
  for (const time of [0, 4321, 987654]) {
    for (let col = 0; col < 120; col += 7) {
      for (let row = 0; row < 50; row += 3) {
        const alpha = ambientAlpha(col, row, time);
        assert.ok(alpha >= 0.04 && alpha <= 0.3, `常驻亮度越界：${alpha}`);
      }
    }
  }
});

test('功能框、标题栏、模块切换、工具按钮和弹窗内不算框外', () => {
  for (const selector of ['.control-board', '.window-bar', '.module-switcher', '#backgroundTool', '#modalRoot']) {
    assert.ok(BLOCKED_SELECTOR.split(', ').includes(selector), selector);
  }
  const asked = [];
  assert.equal(isOutsideFeatureBox({ closest: (selector) => { asked.push(selector); return null; } }), true);
  assert.deepEqual(asked, [BLOCKED_SELECTOR]);
  assert.equal(isOutsideFeatureBox({ closest: () => ({}) }), false);
  assert.equal(isOutsideFeatureBox(null), false);
  assert.equal(isOutsideFeatureBox({}), false, 'document / window 等无 closest 的目标不触发');
});

test('生成节流同时要求间隔与位移', () => {
  const last = { x: 100, y: 100, time: 1000 };
  assert.equal(shouldSpawnRipple(null, last), true);
  assert.equal(shouldSpawnRipple(last, { x: 300, y: 100, time: 1000 + SPAWN_MIN_INTERVAL_MS - 1 }), false);
  assert.equal(shouldSpawnRipple(last, { x: 100 + SPAWN_MIN_DISTANCE - 1, y: 100, time: 5000 }), false);
  assert.equal(shouldSpawnRipple(last, { x: 100 + SPAWN_MIN_DISTANCE, y: 100, time: 1000 + SPAWN_MIN_INTERVAL_MS }), true);
});

test('启用时把画布垫到宿主最前并立即画出常驻层，字符图集使用指定颜色', () => {
  const env = makeEnv();
  const background = create({ host: env.host, document: env.document, window: env.view, modalRoot: env.modalRoot });
  assert.equal(env.canvases.length, 0, '未启用时不创建画布');
  assert.equal(env.registrations.length, 0);
  assert.equal(background.setActive(true), true);
  const [canvas, atlas] = env.canvases;
  assert.equal(env.host.children[0], canvas);
  assert.equal(canvas.className, 'dynamic-background-canvas');
  assert.equal(canvas.attributes['aria-hidden'], 'true');
  assert.equal(env.hasClass('has-dynamic-background'), true);
  assert.deepEqual([canvas.width, canvas.height], [320, 220]);
  assert.equal(atlas.context.fillStyle, '#FF79C6');
  assert.equal(atlas.context.texts.length, GLYPHS.length * 2, '清晰与辉光各一行');
  assert.equal(atlas.context.clips, GLYPHS.length * 2, '每个字符裁剪在自己的格子内，辉光不越界');
  assert.deepEqual([atlas.width, atlas.height], [CELL_WIDTH * GLYPHS.length, CELL_HEIGHT * 2]);
  assert.equal(canvas.context.draws, 1);
  assert.ok(canvas.context.images > 0, '常驻层有字符');
  assert.equal(env.hasPendingFrame(), true);
  background.dispose();
});

test('鼠标在功能框内不触发，框外移动按节流生成涟漪，数量有上限', () => {
  const env = makeEnv();
  const background = create({ host: env.host, document: env.document, window: env.view, modalRoot: env.modalRoot });
  env.move(env.outside, 10, 10);
  assert.equal(background.getRippleCount(), 0, '未启用不响应');
  background.setActive(true);
  env.move(env.inside, 50, 50);
  assert.equal(background.getRippleCount(), 0);
  env.move(env.outside, 50, 50);
  assert.equal(background.getRippleCount(), 1);
  env.advance(SPAWN_MIN_INTERVAL_MS - 10);
  env.move(env.outside, 250, 50);
  assert.equal(background.getRippleCount(), 1, '间隔不足');
  env.advance(20);
  env.move(env.outside, 60, 50);
  assert.equal(background.getRippleCount(), 1, '位移不足');
  env.move(env.outside, 250, 50);
  assert.equal(background.getRippleCount(), 2);
  for (let index = 0; index < MAX_RIPPLES + 5; index += 1) {
    env.advance(SPAWN_MIN_INTERVAL_MS);
    env.move(env.outside, index % 2 ? 40 : 280, 100);
  }
  assert.equal(background.getRippleCount(), MAX_RIPPLES);
  background.dispose();
});

test('涟漪波及范围随寿命外扩；矩形按行合并成格子区间并裁到网格内', () => {
  const ripple = { x: 400, y: 300, time: 0 };
  const young = rippleBox(ripple, 0);
  const old = rippleBox(ripple, RIPPLE_LIFE_MS + 500);
  assert.ok(young.right - young.left < old.right - old.left);
  assert.ok(old.right - ripple.x > RIPPLE_MAX_RADIUS, '到期后按最大范围清理');
  for (const age of [0, 0.2, 0.55, 0.95].map((part) => RIPPLE_LIFE_MS * part)) {
    const box = rippleBox(ripple, age);
    assert.ok(rippleIntensity(box.right - ripple.x + CELL_WIDTH, 0, age) < 0.001, '范围之外不再有可见亮度');
  }

  const cell = (col, row, cols = 1, rowCount = 1) => ({
    left: col * CELL_WIDTH + 1, right: (col + cols) * CELL_WIDTH - 1,
    top: row * CELL_HEIGHT + 1, bottom: (row + rowCount) * CELL_HEIGHT - 1
  });
  assert.deepEqual(dirtyRowSpans([cell(2, 1, 3), cell(4, 1, 4)], 20, 10), [{ row: 1, from: 2, to: 7 }], '重叠合并');
  assert.deepEqual(dirtyRowSpans([cell(2, 1, 2), cell(4, 1, 2)], 20, 10), [{ row: 1, from: 2, to: 5 }], '相邻合并');
  assert.deepEqual(dirtyRowSpans([cell(10, 3), cell(2, 3)], 20, 10), [{ row: 3, from: 2, to: 2 }, { row: 3, from: 10, to: 10 }]);
  assert.deepEqual(dirtyRowSpans([cell(-3, 8, 5, 6)], 20, 10), [{ row: 8, from: 0, to: 1 }, { row: 9, from: 0, to: 1 }], '裁到网格内');
  assert.deepEqual(dirtyRowSpans([cell(30, 2), cell(2, 40), cell(-9, 2, 2)], 20, 10), [], '网格外不产生区间');
});

test('鼠标光晕离鼠标越近越亮，各方向一致；停下后先保持再淡出', () => {
  assert.equal(cursorGlowIntensity(0, 0), CURSOR_GLOW_STRENGTH);
  assert.ok(CURSOR_GLOW_STRENGTH >= 0.5, '鼠标正下方的字符亮到带辉光');
  assert.ok(cursorGlowIntensity(CURSOR_GLOW_RADIUS, 0) < cursorGlowIntensity(CURSOR_GLOW_RADIUS / 2, 0));
  assert.ok(cursorGlowIntensity(CURSOR_GLOW_RADIUS * 3, 0) < 0.001, '光晕只在鼠标附近');
  const expected = cursorGlowIntensity(30, 0);
  for (const angle of [0.4, Math.PI / 2, 2.6, Math.PI, 5.5]) {
    assert.ok(Math.abs(cursorGlowIntensity(Math.cos(angle) * 30, Math.sin(angle) * 30) - expected) < 1e-9);
  }
  assert.equal(cursorGlowIntensity(0, 0, CURSOR_GLOW_HOLD_MS), CURSOR_GLOW_STRENGTH, '保持时间内不变暗');
  const fading = cursorGlowIntensity(0, 0, CURSOR_GLOW_HOLD_MS + CURSOR_GLOW_FADE_MS / 2);
  assert.ok(fading > 0 && fading < CURSOR_GLOW_STRENGTH);
  assert.equal(cursorGlowIntensity(0, 0, CURSOR_GLOW_HOLD_MS + CURSOR_GLOW_FADE_MS), 0);
  assert.equal(cursorGlowIntensity(0, 0, -1), 0);
});

// v3.2.27 回归：原先只有按节流生成的涟漪，快速移动时鼠标处没有任何亮字，亮带整体落后鼠标约 0.6 秒。
test('鼠标快速移动时每一帧都重画鼠标所在的格子，不等涟漪节流', () => {
  const env = makeEnv({ width: 1600, height: 1100 });
  const background = create({ host: env.host, document: env.document, window: env.view, modalRoot: env.modalRoot });
  background.setActive(true);
  const context = mainContext(env);
  const covers = (rects, x, y) => rects.some((rect) => rect.y === Math.floor(y / CELL_HEIGHT) * CELL_HEIGHT
    && rect.x <= x && rect.x + rect.w > x);
  const cellAt = (x, y) => context.cells.get(`${Math.floor(x / CELL_WIDTH) * CELL_WIDTH},${Math.floor(y / CELL_HEIGHT) * CELL_HEIGHT}`);
  // 常驻层最亮约 0.3；鼠标所在格子的中心离鼠标不到一格，光晕在这里不低于 0.7。
  const litFloor = 0.6;
  let partialFrames = 0;
  let framesWithoutNewRipple = 0;
  // 约 1900px/s：两道涟漪之间鼠标走出 200px 以上，远超新涟漪当时的范围。
  for (let step = 0; step < 40; step += 1) {
    const x = 100 + step * 30;
    const ripplesBefore = background.getRippleCount();
    env.move(env.outside, x, 500);
    const spawned = background.getRippleCount() !== ripplesBefore;
    const before = { draws: context.draws, partials: context.partials.length };
    env.frame(16);
    // 没有新涟漪的帧里，鼠标处的亮度只能来自光晕：整窗重画与局部重画的帧都要亮，并取带辉光的字符。
    if (!spawned) {
      framesWithoutNewRipple += 1;
      const cell = cellAt(x, 500);
      assert.ok(cell && cell.alpha >= litFloor && cell.glow, `第 ${step} 帧鼠标所在格子应被光晕点亮（x=${x}）：${JSON.stringify(cell)}`);
    }
    if (context.draws !== before.draws) continue;
    partialFrames += 1;
    assert.ok(covers(context.partials.slice(before.partials), x, 500), `第 ${step} 帧应重画鼠标所在的格子（x=${x}）`);
  }
  assert.ok(partialFrames >= 25, `局部重画的帧数：${partialFrames}`);
  assert.ok(framesWithoutNewRipple >= 30, `没有新涟漪的帧数：${framesWithoutNewRipple}`);
  // 鼠标走过之后，光晕不留在原地：起点那一格早已回到常驻层的亮度。
  assert.ok(cellAt(100, 500).alpha < litFloor / 2, '光晕跟着鼠标走，不留在经过的位置');
  assert.ok(background.getRippleCount() < 40 / 2, '涟漪仍按节流生成');
  assert.equal(background.hasCursorGlow(), true);
  background.dispose();
});

test('鼠标停下或移入功能框后光晕淡出并擦掉一次，随后回到低帧率', () => {
  const env = makeEnv({ width: 1600, height: 1100 });
  const background = create({ host: env.host, document: env.document, window: env.view, modalRoot: env.modalRoot });
  background.setActive(true);
  const context = mainContext(env);
  env.move(env.inside, 800, 550);
  assert.equal(background.hasCursorGlow(), false, '功能框内不产生光晕');
  assert.equal(env.isSleeping(), true);
  env.move(env.outside, 800, 550);
  assert.equal(background.hasCursorGlow(), true);
  env.frame(16);
  env.move(env.inside, 900, 560);
  for (let elapsed = 16; elapsed < CURSOR_GLOW_HOLD_MS + CURSOR_GLOW_FADE_MS - 16; elapsed += 16) env.frame(16);
  assert.equal(background.hasCursorGlow(), true, '移入功能框后光晕留在原处淡出');
  env.frame(32);
  assert.equal(background.hasCursorGlow(), false);
  // 涟漪也播完之后不再逐帧重画。
  for (let elapsed = 0; elapsed < RIPPLE_LIFE_MS; elapsed += 16) env.frame(16);
  assert.equal(background.getRippleCount(), 0);
  // 至多再过一个常驻帧就该睡下；一直逐帧说明调度没有回到低帧率。
  for (let waited = 0; waited <= AMBIENT_FRAME_MS + 16 && !env.isSleeping(); waited += 8) env.frame(8);
  assert.equal(env.isSleeping(), true, '光晕与涟漪都结束后回到休眠');
  const settled = context.partials.length;
  env.frame(8);
  env.frame(8);
  assert.equal(context.partials.length, settled, '光晕与涟漪都结束后不再局部重画');
  assert.equal(env.hasPendingFrame(), true, '常驻层继续流动');
  background.dispose();
});

test('只有常驻层时低帧率整窗重画；有涟漪时逐帧只重画波及的格子', () => {
  const env = makeEnv({ width: 1600, height: 1100 });
  const background = create({ host: env.host, document: env.document, window: env.view, modalRoot: env.modalRoot });
  background.setActive(true);
  const context = mainContext(env);
  const fullImages = context.images;
  assert.equal(fullImages, Math.ceil(1600 / CELL_WIDTH) * Math.ceil(1100 / CELL_HEIGHT), '整窗重画覆盖全部格子');
  const frames = Math.ceil(AMBIENT_FRAME_MS / 16);
  for (let index = 0; index < frames - 1; index += 1) env.frame(16);
  assert.equal(context.draws, 1, '未到常驻帧间隔不重绘');
  assert.equal(context.partials.length, 0);
  env.frame(16);
  assert.equal(context.draws, 2);

  env.move(env.outside, 800, 550);
  for (let index = 0; index < frames - 1; index += 1) {
    const before = { images: context.images, partials: context.partials.length };
    env.frame(16);
    assert.equal(context.draws, 2, '两次常驻帧之间不整窗重画');
    assert.ok(context.partials.length > before.partials, '涟漪期间逐帧重画');
    const repainted = context.images - before.images;
    assert.ok(repainted > 0 && repainted < fullImages / 10, `只重画涟漪附近的格子：${repainted} / ${fullImages}`);
  }
  const lastPartial = context.partials.at(-1);
  assert.equal(lastPartial.h, CELL_HEIGHT);
  assert.equal(lastPartial.x % CELL_WIDTH, 0);
  assert.equal(lastPartial.w % CELL_WIDTH, 0);
  env.frame(16);
  assert.equal(context.draws, 3, '常驻层照常按低帧率整窗重画');
  background.dispose();
});

test('涟漪到期后把它波及过的范围重画一次，随后回到低帧率', () => {
  const env = makeEnv();
  const background = create({ host: env.host, document: env.document, window: env.view, modalRoot: env.modalRoot });
  background.setActive(true);
  const context = mainContext(env);
  // 让涟漪到期的那一帧落在两次常驻帧之间，走局部重画这条路。
  for (let index = 0; index < 7; index += 1) env.frame(16);
  env.move(env.outside, 160, 110);
  for (let index = 0; index < Math.ceil(RIPPLE_LIFE_MS / 16) - 1; index += 1) env.frame(16);
  assert.equal(background.getRippleCount(), 1);
  assert.equal(background.hasCursorGlow(), false, '鼠标光晕比涟漪先淡完');
  const before = { draws: context.draws, partials: context.partials.length };
  env.frame(16);
  assert.equal(background.getRippleCount(), 0);
  assert.equal(context.draws, before.draws, '到期这一帧不是整窗重画');
  const cleanup = context.partials.slice(before.partials);
  assert.equal(cleanup.length, Math.ceil(220 / CELL_HEIGHT), '最大范围盖住整个小窗口：每行清理一次');
  assert.ok(cleanup.every((rect) => rect.x === 0 && rect.w === 320));
  const settled = { draws: context.draws, partials: context.partials.length, images: context.images };
  env.frame(16);
  assert.deepEqual({ draws: context.draws, partials: context.partials.length, images: context.images }, settled, '清理过后不再逐帧重画');
  assert.equal(env.hasPendingFrame(), true, '常驻层继续流动');
  background.dispose();
});

test('被数量上限挤掉的涟漪同样会被清理', () => {
  const env = makeEnv({ width: 1600, height: 1100 });
  const background = create({ host: env.host, document: env.document, window: env.view, modalRoot: env.modalRoot });
  background.setActive(true);
  const context = mainContext(env);
  env.move(env.outside, 100, 100);
  // 每次先过一个常驻帧再生成下一道：第一道被挤掉时尚未到期，且紧接着的一帧走局部重画。
  for (let index = 0; index < MAX_RIPPLES; index += 1) {
    env.frame(SPAWN_MIN_INTERVAL_MS);
    env.move(env.outside, 1500, 1000 - (index % 2) * 60);
  }
  assert.equal(background.getRippleCount(), MAX_RIPPLES);
  const before = { draws: context.draws, partials: context.partials.length };
  env.frame(16);
  assert.equal(context.draws, before.draws);
  const firstRow = Math.floor(100 / CELL_HEIGHT) * CELL_HEIGHT;
  const repainted = context.partials.slice(before.partials);
  assert.ok(repainted.some((rect) => rect.y === firstRow && rect.x <= 96 && rect.x + rect.w > 100), '被挤掉的那道涟漪所在位置被重画');
  const next = context.partials.length;
  env.frame(16);
  assert.ok(context.partials.slice(next).every((rect) => rect.x > 800), '清理只做一次，之后只重画仍在的涟漪');
  background.dispose();
});

test('弹窗打开、窗口失焦或页面隐藏时暂停并忽略鼠标，恢复后继续', () => {
  const env = makeEnv();
  const background = create({ host: env.host, document: env.document, window: env.view, modalRoot: env.modalRoot });
  background.setActive(true);
  const context = mainContext(env);

  env.setModalChildren(1);
  env.frame(200);
  assert.equal(env.hasPendingFrame(), false, '弹窗打开后不再排帧');
  assert.equal(context.draws, 1, '保留最后一帧');
  env.move(env.outside, 100, 100);
  assert.equal(background.getRippleCount(), 0);
  env.setModalChildren(0);
  assert.equal(env.hasPendingFrame(), true);

  env.emit('blur');
  env.frame(200);
  assert.equal(env.hasPendingFrame(), false);
  env.move(env.outside, 100, 100);
  assert.equal(background.getRippleCount(), 0);
  env.emit('focus');
  assert.equal(env.hasPendingFrame(), true);

  env.document.hidden = true;
  env.frame(200);
  assert.equal(env.hasPendingFrame(), false);
  env.document.hidden = false;
  env.emit('visibilitychange');
  assert.equal(env.hasPendingFrame(), true);
  env.move(env.outside, 100, 100);
  assert.equal(background.getRippleCount(), 1);
  background.dispose();
});

test('暂停期间动画时间不走：弹窗停留再久，关闭后涟漪接着播完', () => {
  const env = makeEnv();
  const background = create({ host: env.host, document: env.document, window: env.view, modalRoot: env.modalRoot });
  background.setActive(true);
  const context = mainContext(env);
  env.move(env.outside, 160, 110);
  env.frame(16);
  env.frame(16);
  assert.equal(background.getRippleCount(), 1);

  env.setModalChildren(1);
  env.advance(5000);
  // 暂停中改窗口大小：按冻结的时间点重画，涟漪还在。
  const draws = context.draws;
  env.view.innerHeight = 260;
  env.emit('resize');
  assert.equal(context.draws, draws + 1);
  env.advance(5000);
  env.setModalChildren(0);
  env.frame(16);
  assert.equal(background.getRippleCount(), 1, '停留 10 秒后涟漪没有凭空消失');
  env.frame(RIPPLE_LIFE_MS - 64);
  assert.equal(background.getRippleCount(), 1, '剩余寿命从暂停时接着算');
  env.frame(32);
  assert.equal(background.getRippleCount(), 0);

  // 失焦与页面隐藏同样冻结；节流也按动画时间计。
  env.move(env.outside, 60, 60);
  assert.equal(background.getRippleCount(), 1);
  env.emit('blur');
  env.advance(SPAWN_MIN_INTERVAL_MS * 3);
  env.emit('focus');
  env.move(env.outside, 260, 60);
  assert.equal(background.getRippleCount(), 1, '暂停的时间不计入节流间隔');
  env.document.hidden = true;
  env.emit('visibilitychange');
  env.advance(RIPPLE_LIFE_MS * 2);
  env.document.hidden = false;
  env.emit('visibilitychange');
  env.frame(16);
  assert.equal(background.getRippleCount(), 1);
  background.dispose();
});

test('启动时窗口未聚焦或已有弹窗：仍画出一帧静态常驻层，但不排动画帧', () => {
  for (const options of [{ focused: false }, { modalChildren: 1 }]) {
    const env = makeEnv(options);
    const background = create({ host: env.host, document: env.document, window: env.view, modalRoot: env.modalRoot });
    background.setActive(true);
    assert.equal(mainContext(env).draws, 1);
    assert.equal(env.hasPendingFrame(), false);
    background.dispose();
  }
});

test('窗口尺寸变化后按新尺寸重建画布并重绘', () => {
  const env = makeEnv();
  const background = create({ host: env.host, document: env.document, window: env.view, modalRoot: env.modalRoot });
  background.setActive(true);
  env.view.innerWidth = 640;
  env.view.innerHeight = 400;
  env.emit('resize');
  assert.deepEqual([env.canvases[0].width, env.canvases[0].height], [640, 400]);
  assert.equal(mainContext(env).draws, 2);
  assert.equal(env.canvases.length, 2, '像素比不变时复用字符图集');
  background.dispose();
});

test('没有涟漪时睡到下一次常驻帧再排帧，不逐帧空转；鼠标生成涟漪立即回到逐帧', () => {
  const env = makeEnv();
  const background = create({ host: env.host, document: env.document, window: env.view, modalRoot: env.modalRoot });
  background.setActive(true);
  const context = mainContext(env);
  assert.equal(env.isSleeping(), true, '刚画完常驻帧，先睡');
  // 120Hz 屏幕上静置 1 秒：常驻层照常约 12 帧，回调次数远少于 120。
  for (let index = 0; index < 125; index += 1) env.frame(8);
  assert.ok(context.draws >= 11 && context.draws <= 14, `常驻层约 12 帧/秒：${context.draws}`);
  assert.ok(env.framesRun() <= context.draws * 4, `不逐帧空转：${env.framesRun()} 次回调`);
  while (!env.isSleeping()) env.frame(8);
  const before = env.framesRun();
  env.move(env.outside, 160, 110);
  assert.equal(env.isSleeping(), false, '生成涟漪后不再睡');
  env.frame(8);
  env.frame(8);
  assert.equal(env.framesRun(), before + 2, '涟漪期间逐帧');
  background.setActive(false);
  assert.equal(env.hasPendingFrame(), false, '停用时取消定时器');
  background.dispose();
});

test('页面出现占位滚动条时按画布实际显示宽度作画，滚动条消失后恢复', () => {
  const env = makeEnv({ displayWidth: 303 });
  const background = create({ host: env.host, document: env.document, window: env.view, modalRoot: env.modalRoot });
  background.setActive(true);
  const canvas = env.canvases[0];
  assert.deepEqual([canvas.width, canvas.height], [303, 220], '不按含滚动条的窗口宽度拉伸');
  assert.equal(canvas.context.draws, 0, '整窗清空按显示宽度，不是窗口宽度');
  assert.equal(canvas.context.images, Math.ceil(303 / CELL_WIDTH) * Math.ceil(220 / CELL_HEIGHT));
  const images = canvas.context.images;
  env.setDisplayWidth(303);
  assert.equal(canvas.context.images, images, '尺寸没变不重画');
  env.setDisplayWidth(320);
  assert.equal(canvas.width, 320);
  assert.equal(canvas.context.draws, 1);
  background.setActive(false);
  assert.equal(env.sizeObservers[0].connected, false);
  background.dispose();
});

test('画布或字符图集建不出来时只是不启用特效：不抛错、不留画布与监听，之后可重试恢复', () => {
  for (const failContextAt of [0, 1]) {
    const env = makeEnv({ failContextAt });
    const background = create({ host: env.host, document: env.document, window: env.view, modalRoot: env.modalRoot });
    assert.equal(background.setActive(true), false);
    assert.equal(background.isActive(), false);
    assert.deepEqual(env.host.children, [{ id: 'windowBar' }]);
    assert.equal(env.hasClass('has-dynamic-background'), false);
    assert.equal(env.registrations.length, 0);
    assert.equal(env.hasPendingFrame(), false);
    assert.equal(env.observers.every((observer) => !observer.connected), true);
    assert.equal(env.warnings.length, 1);
    assert.match(env.warnings[0], /动态背景特效未启用/);
    // 替身只让第一次创建失败：下一次外观快照到来时重试即可恢复。
    assert.equal(background.setActive(true), true, '之后可重试');
    assert.equal(env.host.children.length, 2);
    assert.equal(env.warnings.length, 1);
    background.dispose();
    assert.deepEqual(env.host.children, [{ id: 'windowBar' }]);
  }
});

test('像素比取到 0.5 的整数倍且不超过 2，格子边界落在画布整像素上', () => {
  for (const [devicePixelRatio, expected] of [[1, 1], [1.25, 1.5], [1.5, 1.5], [1.75, 2], [3, 2], [0.8, 1]]) {
    const env = makeEnv({ devicePixelRatio });
    const background = create({ host: env.host, document: env.document, window: env.view, modalRoot: env.modalRoot });
    background.setActive(true);
    const [canvas, atlas] = env.canvases;
    assert.deepEqual([canvas.width, canvas.height], [320 * expected, 220 * expected], String(devicePixelRatio));
    assert.equal(atlas.width, CELL_WIDTH * expected * GLYPHS.length);
    assert.equal(atlas.height, CELL_HEIGHT * expected * 2);
    background.dispose();
  }
});

test('停用时移除画布、宿主标记、监听与排队帧；可再次启用', () => {
  const env = makeEnv();
  const background = create({ host: env.host, document: env.document, window: env.view, modalRoot: env.modalRoot });
  background.setActive(true);
  env.move(env.outside, 100, 100);
  assert.ok(env.registrations.length > 0);
  assert.equal(background.setActive(false), false);
  assert.deepEqual(env.host.children, [{ id: 'windowBar' }]);
  assert.equal(env.hasClass('has-dynamic-background'), false);
  assert.equal(env.registrations.length, 0);
  assert.equal(env.observers[0].connected, false);
  assert.equal(env.hasPendingFrame(), false);
  assert.equal(env.cancelled.length, 1);
  assert.equal(background.getRippleCount(), 0);
  background.setActive(true);
  assert.equal(env.host.children.length, 2);
  background.dispose();
  assert.equal(env.host.children.length, 1);
});

test('应用壳释放信号触发后清理干净，且不能再启用', () => {
  const env = makeEnv();
  const shell = new AbortController();
  const background = create({
    host: env.host, document: env.document, window: env.view, modalRoot: env.modalRoot, signal: shell.signal
  });
  background.setActive(true);
  shell.abort();
  assert.equal(background.isActive(), false);
  assert.equal(env.host.children.length, 1);
  assert.equal(env.registrations.length, 0);
  assert.equal(env.hasPendingFrame(), false);
  assert.equal(background.setActive(true), false);
  assert.equal(env.host.children.length, 1);
  assert.throws(() => create({ document: env.document, window: env.view }), /宿主节点/);
});
