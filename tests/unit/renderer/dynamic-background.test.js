const test = require('node:test');
const assert = require('node:assert/strict');
const DynamicBackground = require('../../../src/renderer/dynamic-background');

const {
  GLYPH_COLOR, GLYPHS, BLOCKED_SELECTOR, RIPPLE_LIFE_MS, RIPPLE_MAX_RADIUS,
  SPAWN_MIN_INTERVAL_MS, SPAWN_MIN_DISTANCE, MAX_RIPPLES, AMBIENT_FRAME_MS,
  glyphAt, rippleRadius, rippleIntensity, ambientAlpha,
  isOutsideFeatureBox, shouldSpawnRipple, create
} = DynamicBackground;

// 只模拟动态背景用到的 window / document / canvas；事件登记遵守 AbortSignal，便于断言清理。
function makeEnv({ focused = true, modalChildren = 0 } = {}) {
  let time = 1000;
  let pendingFrame = null;
  let nextFrameId = 0;
  const cancelled = [];
  const registrations = [];
  const canvases = [];
  const observers = [];
  function addEventListener(type, listener, options = {}) {
    const entry = { type, listener };
    registrations.push(entry);
    options.signal?.addEventListener('abort', () => registrations.splice(registrations.indexOf(entry), 1), { once: true });
  }
  function makeCanvas() {
    const context = {
      draws: 0, images: 0, texts: [], fillStyle: null, globalAlpha: 1,
      setTransform() {},
      clearRect() { this.draws += 1; },
      drawImage() { this.images += 1; },
      fillText(text) { this.texts.push(text); }
    };
    const canvas = {
      className: '', width: 0, height: 0, attributes: {}, context,
      setAttribute(name, value) { this.attributes[name] = value; },
      getContext: () => context,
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
  const document = { hidden: false, hasFocus: () => focused, createElement: makeCanvas, addEventListener };
  const view = {
    innerWidth: 320, innerHeight: 220, devicePixelRatio: 1,
    performance: { now: () => time },
    requestAnimationFrame(callback) { pendingFrame = { id: ++nextFrameId, callback }; return pendingFrame.id; },
    cancelAnimationFrame(id) { cancelled.push(id); if (pendingFrame?.id === id) pendingFrame = null; },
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
    host, document, view, modalRoot, canvases, cancelled, registrations, observers, outside, inside,
    hasClass: (name) => classes.has(name),
    hasPendingFrame: () => pendingFrame !== null,
    advance: (ms) => { time += ms; },
    // 推进时间并执行排队的那一帧；没有排队帧说明动画已停。
    frame(ms = 16) {
      time += ms;
      const current = pendingFrame;
      pendingFrame = null;
      assert.ok(current, '应有排队的动画帧');
      current.callback(time);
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
  assert.ok(rippleRadius(400) < rippleRadius(800));
  const age = 500;
  const onRing = rippleRadius(age);
  assert.ok(rippleIntensity(onRing, 0, age) > 0.45);
  assert.ok(rippleIntensity(onRing + 150, 0, age) < 0.01, '轮廓外侧远处不亮');
  assert.ok(rippleIntensity(onRing, 0, age) > rippleIntensity(onRing * 0.4, 0, age), '轮廓比圈内亮');
  assert.ok(rippleIntensity(rippleRadius(1400), 0, 1400) < rippleIntensity(onRing, 0, age), '后期更暗');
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

test('只有常驻层时低帧率重绘，有涟漪时逐帧重绘，涟漪到期后回落', () => {
  const env = makeEnv();
  const background = create({ host: env.host, document: env.document, window: env.view, modalRoot: env.modalRoot });
  background.setActive(true);
  const context = mainContext(env);
  const frames = Math.ceil(AMBIENT_FRAME_MS / 16);
  for (let index = 0; index < frames - 1; index += 1) env.frame(16);
  assert.equal(context.draws, 1, '未到常驻帧间隔不重绘');
  env.frame(16);
  assert.equal(context.draws, 2);
  env.move(env.outside, 160, 110);
  env.frame(16);
  env.frame(16);
  env.frame(16);
  assert.equal(context.draws, 5, '涟漪期间逐帧重绘');
  env.frame(RIPPLE_LIFE_MS);
  assert.equal(background.getRippleCount(), 0);
  const settled = context.draws;
  env.frame(16);
  assert.equal(context.draws, settled, '涟漪结束后回到低帧率');
  assert.equal(env.hasPendingFrame(), true, '常驻层继续流动');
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
