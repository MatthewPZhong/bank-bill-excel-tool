'use strict';

const fs = require('node:fs');
const path = require('node:path');

// v3.2.26 AI助手浮窗页面（spec：changes/v3.2.26/feat/ai-assistant-floating-window/spec.md §3.1 第 4–11 条、§4.4）。
//   真实的 assistant.html 结构、assistant.css 与 assistant.js；主进程接口（assistantApi）为受控替身，
//   不建真实浮窗、不发起任何对话请求。帧回调改用定时器（测试窗口不显示，不产生帧）。
module.exports = async ({ js, reset, assert, test }) => {
  const root = path.resolve(__dirname, '../../..');
  const html = fs.readFileSync(path.join(root, 'src/assistant/assistant.html'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src/assistant/assistant.css'), 'utf8');
  const script = fs.readFileSync(path.join(root, 'src/assistant/assistant.js'), 'utf8');
  const body = html.slice(html.indexOf('<body>') + 6, html.indexOf('<script'));
  assert.ok(body.includes('id="stage"') && body.includes('id="transcript"'), '应取到浮窗页面结构');

  // configFailures：前几次读取配置失败（主进程正忙）；重读间隔（3000ms）在用例里缩到 40ms
  async function setup({ config = {}, send = null, configFailures = 0 } = {}) {
    await reset(`<div id="modalRoot"></div>${body}`);
    await js(`
      { const style = document.createElement('style'); style.textContent = ${JSON.stringify(css)}; document.head.appendChild(style); }
      // 关掉 CSS 过渡：测试窗口不显示，Windows CI 上不出帧，过渡停在起始值（胶囊宽度、关闭键透明度读到的是动画前的值）。
      //   用例只核对过渡结束后的状态，assistant.js 不依赖 transitionend；关键帧动画（等待圆点）保留。
      { const style = document.createElement('style'); style.textContent = '*, *::before, *::after { transition: none !important; }'; document.head.appendChild(style); }
      window.__assistantWindowManualStart = true;
      window.aw = { calls: [], listener: null, unsubscribed: 0, nextTurn: 0, configFailures: ${configFailures},
        sendResult: ${JSON.stringify(send)},
        config: ${JSON.stringify({ dotDiameter: 48, capsuleWidth: 420, maxReplyHeight: 160, idleSeconds: 60, hoverCloseMs: 120, shadowMargin: 12, replyGap: 8, direction: 'left', ...config })} };
      aw.api = {
        getConfig: async () => { aw.calls.push(['getConfig']);
          if (aw.configFailures > 0) { aw.configFailures -= 1; throw new Error('RESOURCE_MEMORY_ACTIVITY_BUSY'); }
          return aw.config; },
        send: async (text) => { aw.calls.push(['send', text]);
          if (aw.sendResult) { if (aw.sendResult.throws) throw new Error(aw.sendResult.throws); return aw.sendResult; }
          aw.nextTurn += 1; return { status: 'accepted', turnId: aw.nextTurn }; },
        cancel: async () => { aw.calls.push(['cancel']); return { cancelled: true }; },
        layout: (request) => { aw.calls.push(['layout', request]); },
        drag: (request) => { aw.calls.push(['drag', request]); },
        collapse: () => { aw.calls.push(['collapse']); },
        reportActivity: () => { aw.calls.push(['activity']); },
        onEvent: (listener) => { aw.listener = listener; return () => { aw.unsubscribed += 1; }; }
      };
      aw.view = { setTimeout: (callback, delay) => window.setTimeout(callback, delay === 3000 ? 40 : delay), clearTimeout: (id) => window.clearTimeout(id),
        requestAnimationFrame: (callback) => window.setTimeout(callback, 0) };
      void 0;`);
    await js(script + '\n;void 0;');
    await js(`
      aw.instance = window.__assistantWindow.createAssistantWindow({ api: aw.api, document, window: aw.view });
      aw.stage = document.getElementById('stage'); aw.capsule = document.getElementById('capsule'); aw.input = document.getElementById('input');
      aw.action = document.getElementById('action'); aw.reply = document.getElementById('reply'); aw.transcript = document.getElementById('transcript');
      aw.emit = (event) => aw.listener(event);
      aw.count = (name) => aw.calls.filter((call) => call[0] === name).length;
      aw.last = (name) => aw.calls.filter((call) => call[0] === name).at(-1)?.[1];
      aw.pointer = (type, x, y) => aw.capsule.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 7, screenX: x, screenY: y }));
      aw.clickDot = () => { aw.pointer('pointerdown', 500, 500); aw.pointer('pointerup', 501, 500); };
      aw.type = (text) => { aw.input.value = text; aw.input.dispatchEvent(new Event('input', { bubbles: true })); };
      aw.key = (key, extra = {}) => aw.input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }));
      aw.snap = () => ({ ...aw.instance.snapshot(), stageMode: aw.stage.dataset.mode, expanded: aw.stage.classList.contains('is-expanded'),
        replyHidden: aw.reply.hidden, replyState: aw.reply.dataset.state, text: aw.transcript.textContent, input: aw.input.value,
        actionHidden: aw.action.hidden, actionKind: aw.action.dataset.kind });
      void 0;`);
    await waitFor('aw.stage.classList.contains("is-ready")', '浮窗页面就绪');
  }

  async function waitFor(expression, description = expression) {
    return js(`new Promise((resolve, reject) => {
      const until = Date.now() + 3000;
      const check = () => {
        try { if (${expression}) return resolve(true); } catch (error) { return reject(error); }
        if (Date.now() > until) return reject(new Error('等待条件超时：' + ${JSON.stringify(description)}));
        setTimeout(check, 15);
      };
      check();
    })`);
  }
  const settle = (ms = 30) => js(`new Promise((resolve) => setTimeout(resolve, ${ms}))`);
  // 胶囊展开 / 收回、图标切换的过渡动画结束
  const animated = () => settle(320);
  // 展开并发送一句话，等主进程受理
  async function ask(text) {
    await js(`aw.type(${JSON.stringify(text)}); aw.key('Enter'); void 0;`);
    await waitFor('aw.instance.snapshot().turnId === aw.nextTurn && aw.instance.snapshot().generating', '发送受理');
  }

  await test('初始是圆点：直径取自设置，输入框不可聚焦、回车键隐藏；界面上没有任何提示文字', async () => {
    await setup({ config: { dotDiameter: 64 } });
    const view = await js(`(() => { const rect = aw.capsule.getBoundingClientRect(); const style = getComputedStyle(aw.capsule);
      return { snap: aw.snap(), width: rect.width, height: rect.height, radius: parseFloat(style.borderTopLeftRadius),
        tabIndex: aw.input.tabIndex, inputPointer: getComputedStyle(aw.input).pointerEvents,
        visibleText: document.getElementById('stage').innerText.trim(), placeholder: aw.input.placeholder,
        titles: [...document.querySelectorAll('#stage [title]')].length }; })()`);
    assert.equal(view.snap.mode, 'dot');
    assert.deepEqual([view.width, view.height, view.radius], [64, 64, 32], '圆点为正圆，直径 64');
    assert.equal(view.tabIndex, -1);
    assert.equal(view.inputPointer, 'none');
    assert.equal(view.snap.actionHidden, true);
    assert.equal(view.snap.replyHidden, true);
    assert.deepEqual([view.visibleText, view.placeholder, view.titles], ['', '', 0], '不出现提示文字');
    assert.equal(await js('aw.count("getConfig")'), 1);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('点击圆点展开为胶囊并聚焦输入框；输入内容后才出现回车键，清空后消失', async () => {
    await setup();
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    assert.deepEqual(await js('aw.last("layout")'), { mode: 'capsule' });
    assert.equal(await js('document.activeElement === aw.input'), true);
    assert.equal(await js('aw.snap().actionHidden'), true, '未输入时不显示回车键');
    await js('aw.type("你好"); void 0;');
    assert.deepEqual(await js('[aw.snap().actionHidden, aw.snap().actionKind, aw.action.getAttribute("aria-label")]'), [false, 'send', '发送']);
    const key = await js(`(() => { const rect = aw.action.getBoundingClientRect(); const style = getComputedStyle(aw.action);
      const icon = getComputedStyle(aw.action.querySelector('.action-icon-send'));
      return { round: Math.abs(rect.width - rect.height) < 0.5 && style.borderTopLeftRadius === '50%', stroke: icon.stroke }; })()`);
    assert.equal(key.round, true, '回车键是圆形');
    assert.equal(key.stroke, 'rgb(163, 169, 180)', '图标为淡灰色');
    await js('aw.type(""); void 0;');
    assert.equal(await js('aw.snap().actionHidden'), true);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('回车发送：下方出现与胶囊等高的等待区，六个圆点直径为胶囊高度的一半；首个问题不进回复区', async () => {
    await setup();
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    await ask('第一个问题');
    await animated();
    assert.deepEqual(await js('aw.calls.filter((call) => call[0] === "send")'), [['send', '第一个问题']]);
    const view = await js(`(() => { const reply = aw.reply.getBoundingClientRect(); const capsule = aw.capsule.getBoundingClientRect();
      const dots = [...document.querySelectorAll('#pending i')].map((dot) => dot.getBoundingClientRect());
      return { snap: aw.snap(), replyHeight: reply.height, capsuleHeight: capsule.height, sameWidth: Math.abs(reply.width - capsule.width) < 1,
        below: reply.top >= capsule.bottom, dotCount: dots.length, dotSizes: [...new Set(dots.map((dot) => Math.round(dot.width) + 'x' + Math.round(dot.height)))],
        animated: getComputedStyle(document.querySelector('#pending i')).animationName }; })()`);
    assert.deepEqual([view.snap.mode, view.snap.replyHidden, view.snap.replyState, view.snap.input, view.snap.text], ['reply', false, 'pending', '', '']);
    assert.equal(view.replyHeight, view.capsuleHeight, '等待区与胶囊等高');
    assert.deepEqual([view.sameWidth, view.below], [true, true]);
    assert.deepEqual([view.dotCount, view.dotSizes], [6, ['24x24']], '圆点直径 = 48 / 2');
    assert.equal(view.animated, 'pending-wave');
    assert.deepEqual(await js('aw.last("layout")'), { mode: 'reply', replyHeight: 48 });
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('流式回复逐段显示为纯文本并向下延伸到上限，之后在区内滚动；追问按「空一行 → 追问 → 空一行 → 回复」追加', async () => {
    await setup();
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    await ask('第一个问题');
    await js(`aw.emit({ type: 'turn-start', turnId: 1 }); aw.emit({ type: 'delta', turnId: 1, text: '你好，' }); aw.emit({ type: 'delta', turnId: 1, text: '<b>世界</b>' }); void 0;`);
    await waitFor('aw.snap().text === "你好，<b>世界</b>"');
    assert.equal(await js('aw.snap().replyState'), 'text');
    assert.equal(await js('aw.transcript.querySelector("b")'), null, '回复里的标签不被解析');
    assert.equal(await js('aw.snap().generating'), true);
    const short = await js('aw.last("layout").replyHeight');
    assert.ok(short >= 48 && short < 160, `短回复的高度应在一行到上限之间，实际 ${short}`);
    // 单行回复刚好放得下：不出现滚动条（高度按精确值向上取整，少算不到 1px 也会冒出滚动条）
    await settle();
    assert.deepEqual(await js('[aw.transcript.offsetWidth - aw.transcript.clientWidth, aw.transcript.scrollHeight <= aw.transcript.clientHeight]'), [0, true], '单行回复不应出现滚动条');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '\\n' + Array.from({ length: 30 }, (_, index) => '第 ' + index + ' 行').join('\\n') }); void 0;`);
    await waitFor('aw.last("layout").replyHeight === 160', '回复区增长到上限');
    await settle();
    const tall = await js(`({ height: aw.reply.getBoundingClientRect().height, scrollable: aw.transcript.scrollHeight > aw.transcript.clientHeight,
      atBottom: aw.transcript.scrollTop + aw.transcript.clientHeight >= aw.transcript.scrollHeight - 4,
      radius: getComputedStyle(aw.reply).borderTopLeftRadius })`);
    assert.deepEqual([tall.height, tall.scrollable, tall.atBottom], [160, true, true]);
    assert.notEqual(tall.radius, '24px', '出字后是圆角矩形，不再是胶囊');
    await js(`aw.emit({ type: 'turn-end', turnId: 1, reason: 'completed' }); void 0;`);
    assert.equal(await js('aw.snap().generating'), false);
    // 追问
    await setup();
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    await ask('问一');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '答一' }); aw.emit({ type: 'turn-end', turnId: 1, reason: 'completed' }); void 0;`);
    await waitFor('aw.snap().text === "答一"');
    await ask('问二');
    assert.equal(await js('aw.snap().text'), '答一\n\n问二\n\n');
    assert.equal(await js(`aw.transcript.querySelector('.answer.waiting') !== null`), true, '追问等待回复时显示省略号');
    assert.equal(await js(`getComputedStyle(aw.transcript.querySelector('.answer.waiting'), '::after').content`), '"……"');
    await js(`aw.emit({ type: 'delta', turnId: 2, text: '答二' }); aw.emit({ type: 'turn-end', turnId: 2, reason: 'completed' }); void 0;`);
    await waitFor('aw.snap().text === "答一\\n\\n问二\\n\\n答二"');
    assert.equal(await js(`aw.transcript.querySelector('.waiting')`), null);
    assert.equal(await js(`getComputedStyle(aw.transcript).whiteSpace`), 'pre-wrap', '空行按原样显示');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('生成中再按回车不发送；输入法选字的回车不发送；空白内容不发送', async () => {
    await setup();
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    await js(`aw.type('   '); aw.key('Enter'); aw.type('拼音'); aw.key('Enter', { isComposing: true }); void 0;`);
    await settle();
    assert.equal(await js('aw.count("send")'), 0);
    assert.equal(await js('aw.snap().input'), '拼音', '选字的回车不清空输入');
    await ask('拼音');
    await js(`aw.type('第二句'); aw.key('Enter'); void 0;`);
    await settle();
    assert.equal(await js('aw.count("send")'), 1);
    assert.equal(await js('aw.snap().input'), '第二句', '生成中输入的内容保留');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('Esc：生成中第一次只停止生成，再按才缩回；缩回后对话与未发送的输入都清空', async () => {
    await setup();
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    await ask('问题');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '回答到一半' }); void 0;`);
    await waitFor('aw.snap().text === "回答到一半"');
    await js(`aw.key('Escape'); void 0;`);
    assert.equal(await js('aw.count("cancel")'), 1);
    assert.equal(await js('aw.snap().mode'), 'reply', '第一次 Esc 不缩回');
    await js(`aw.emit({ type: 'turn-end', turnId: 1, reason: 'cancelled' }); aw.type('没发出去的话'); void 0;`);
    assert.deepEqual(await js('[aw.snap().generating, aw.snap().text]'), [false, '回答到一半']);
    await js(`aw.key('Escape'); void 0;`);
    assert.deepEqual(await js('[aw.snap().mode, aw.snap().text, aw.snap().input, aw.snap().replyHidden, aw.snap().expanded, aw.snap().actionHidden]'),
      ['dot', '', '', true, false, true]);
    // 对话立即清掉；窗口等收回动画结束后才请求缩小
    assert.equal(await js('aw.count("collapse")'), 1, '缩回当时就通知主进程清空对话');
    assert.notDeepEqual(await js('aw.last("layout")'), { mode: 'dot' }, '动画结束前不缩小窗口');
    await waitFor('aw.last("layout") && aw.last("layout").mode === "dot"', '收回动画结束后请求缩小窗口');
    assert.equal(await js('aw.count("collapse")'), 1);
    assert.equal(await js('aw.count("cancel")'), 1);
    // 收回动画还没结束就重新点开：主进程那边的对话已经清空，窗口不再缩小
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    await ask('动画期间重开前的问题');
    await js(`aw.emit({ type: 'turn-end', turnId: aw.nextTurn, reason: 'completed' }); aw.key('Escape'); aw.clickDot(); void 0;`);
    assert.equal(await js('aw.count("collapse")'), 2, '重新点开之前对话已清空');
    const layoutsBefore = await js('aw.count("layout")');
    await animated();
    assert.deepEqual(await js('[aw.snap().mode, aw.last("layout").mode]'), ['capsule', 'capsule'], '重新点开后不再被缩回圆点');
    assert.equal(await js('aw.calls.filter((call) => call[0] === "layout" && call[1].mode === "dot").length'), 1, '被取消的那次收回没有再请求缩小');
    assert.ok(layoutsBefore >= 1);
    await js(`aw.key('Escape'); void 0;`);
    await animated();
    // 一个字都没出就停止：等待区收起，回到只有输入框
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    await ask('再问');
    await js(`aw.key('Escape'); aw.emit({ type: 'turn-end', turnId: aw.nextTurn, reason: 'cancelled' }); void 0;`);
    assert.deepEqual(await js('[aw.snap().mode, aw.snap().replyHidden]'), ['capsule', true]);
    assert.deepEqual(await js('aw.last("layout")'), { mode: 'capsule' });
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('鼠标停在回车键上满时长后变为关闭键，移开恢复；点击关闭键缩回（生成中先停止）', async () => {
    await setup({ config: { hoverCloseMs: 150 } });
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    await js(`aw.type('内容'); aw.action.dispatchEvent(new MouseEvent('mouseenter')); void 0;`);
    await settle(60);
    assert.equal(await js('aw.snap().actionKind'), 'send', '未满时长仍是回车键');
    await js(`aw.action.dispatchEvent(new MouseEvent('mouseleave')); aw.action.dispatchEvent(new MouseEvent('mouseenter')); void 0;`);
    await settle(110);
    assert.equal(await js('aw.snap().actionKind'), 'send', '移开后重新计时');
    await waitFor('aw.snap().actionKind === "close"');
    assert.equal(await js('aw.action.getAttribute("aria-label")'), '关闭');
    await animated();
    assert.deepEqual(await js(`[getComputedStyle(aw.action.querySelector('.action-icon-close')).opacity, getComputedStyle(aw.action.querySelector('.action-icon-close')).stroke]`),
      ['1', 'rgb(163, 169, 180)'], '关闭键为淡灰色 ×');
    await js(`aw.action.dispatchEvent(new MouseEvent('mouseleave')); void 0;`);
    assert.equal(await js('aw.snap().actionKind'), 'send');
    // 回车键状态下点击 = 发送
    await js('aw.action.click(); void 0;');
    await waitFor('aw.count("send") === 1 && aw.instance.snapshot().generating');
    // 生成中变为关闭键后点击：先停止再缩回
    await js(`aw.type('x'); aw.action.dispatchEvent(new MouseEvent('mouseenter')); void 0;`);
    await waitFor('aw.snap().actionKind === "close"');
    await js('aw.action.click(); void 0;');
    assert.deepEqual(await js('[aw.snap().mode, aw.count("cancel"), aw.snap().text, aw.snap().input]'), ['dot', 1, '', '']);
    await waitFor('aw.count("collapse") === 1');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('空闲计时只有一个：到时缩回；按键与收到回复后重新计时；生成中不计时；设置页改时间即时生效', async () => {
    await setup({ config: { idleSeconds: 0.25 } });
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    await settle(150);
    await js(`aw.key('a'); void 0;`);
    await settle(150);
    assert.equal(await js('aw.snap().mode'), 'capsule', '按键后重新计时');
    await waitFor('aw.snap().mode === "dot"', '静止后自动缩回');
    await waitFor('aw.count("collapse") === 1');
    // 生成中不计时
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    await ask('问题');
    await settle(400);
    assert.equal(await js('aw.snap().mode'), 'reply', '等待回复期间不缩回');
    await js(`aw.emit({ type: 'delta', turnId: aw.nextTurn, text: '答' }); void 0;`);
    await settle(400);
    assert.equal(await js('aw.snap().mode'), 'reply', '流式输出期间不缩回');
    await js(`aw.emit({ type: 'turn-end', turnId: aw.nextTurn, reason: 'completed' }); void 0;`);
    await waitFor('aw.snap().mode === "dot"', '回复结束后重新计时并缩回');
    // 设置页把时间改长：正在计时的也按新值
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    await js(`aw.emit({ type: 'config', idleSeconds: 60 }); void 0;`);
    await settle(400);
    assert.equal(await js('aw.snap().mode'), 'capsule');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('拖动：位移很小算点击，超过阈值才是拖动——通知主进程起止与位移，不展开也不触发点击', async () => {
    await setup();
    await js(`aw.pointer('pointerdown', 300, 300); aw.pointer('pointermove', 302, 301); aw.pointer('pointermove', 340, 280); aw.pointer('pointermove', 360, 270); aw.pointer('pointerup', 360, 270); void 0;`);
    assert.deepEqual(await js('aw.calls.filter((call) => call[0] === "drag").map((call) => call[1])'), [
      { phase: 'start' }, { phase: 'move', dx: 40, dy: -20 }, { phase: 'move', dx: 60, dy: -30 }, { phase: 'end', dx: 60, dy: -30 }
    ]);
    assert.equal(await js('aw.snap().mode'), 'dot', '拖动结束不展开');
    assert.equal(await js('aw.stage.classList.contains("is-dragging")'), false);
    // 右键不触发
    await js(`aw.capsule.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 2, pointerId: 9 })); aw.capsule.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 2, pointerId: 9 })); void 0;`);
    assert.equal(await js('aw.snap().mode'), 'dot');
    // 展开后在输入框里按下不算拖动
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    await js(`aw.input.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 7, screenX: 10, screenY: 10 }));
      aw.pointer('pointermove', 80, 80); void 0;`);
    assert.equal(await js('aw.count("drag")'), 4);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('发送被拒或对话出错时在回复区显示原因；缩回后迟到的回复、其他轮次的回复都被忽略', async () => {
    await setup({ send: { status: 'rejected', message: '尚未设置默认模型，请在 设置 → AI设置 → AI助手 中填写' } });
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    await js(`aw.type('问题'); aw.key('Enter'); void 0;`);
    await waitFor('aw.snap().text !== ""');
    assert.equal(await js('aw.snap().text'), '尚未设置默认模型，请在 设置 → AI设置 → AI助手 中填写');
    assert.deepEqual(await js(`[aw.snap().generating, aw.snap().replyState, aw.transcript.querySelector('.error') !== null]`), [false, 'text', true]);
    // 没被受理：这次的内容放回输入框，回车键随之出现（首个问题不进回复区，否则原文无处取回）
    assert.deepEqual(await js('[aw.snap().input, aw.snap().actionHidden]'), ['问题', false]);
    // 等待受理期间用户又输入了新内容：不覆盖
    await setup();
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    await js(`aw.api.send = (text) => { aw.calls.push(['send', text]); return new Promise((resolve) => { aw.resolveSend = resolve; }); };
      aw.type('第一版'); aw.key('Enter'); aw.type('新输入'); aw.resolveSend({ status: 'busy' }); void 0;`);
    await waitFor('aw.snap().generating === false');
    assert.equal(await js('aw.snap().input'), '新输入');
    // 生成到一半出错：保留已出的字，换行后显示原因
    await setup();
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    await ask('问题');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '已出的字' }); aw.emit({ type: 'delta', turnId: 99, text: '别的轮次' });
      aw.emit({ type: 'turn-end', turnId: 1, reason: 'error', message: '模型长时间没有回复，已停止本次对话' }); void 0;`);
    await waitFor('aw.snap().generating === false');
    assert.equal(await js('aw.snap().text'), '已出的字\n模型长时间没有回复，已停止本次对话');
    // 缩回后迟到的事件
    await ask('再问');
    await js(`aw.key('Escape'); aw.emit({ type: 'turn-end', turnId: 2, reason: 'cancelled' }); aw.key('Escape');
      aw.emit({ type: 'delta', turnId: 2, text: '迟到的字' }); aw.emit({ type: 'turn-start', turnId: 3 }); void 0;`);
    await settle();
    assert.deepEqual(await js('[aw.snap().mode, aw.snap().text, aw.snap().replyHidden]'), ['dot', '', true]);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('没被受理的追问不留在回复区（内容回到输入框，重发不会越攒越多）；回复区文字超过上限时从最早一轮开始丢、当前一轮不丢', async () => {
    await setup();
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    await ask('第一问');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '第一答' }); aw.emit({ type: 'turn-end', turnId: 1, reason: 'completed' }); void 0;`);
    await waitFor('aw.snap().generating === false');
    // 追问被拒两次：回复区里不出现追问原文，只各有一条原因
    await js(`aw.sendResult = { status: 'rejected', message: '输入内容过长（最多 8000 字）' }; void 0;`);
    for (let round = 0; round < 2; round += 1) {
      await js(`aw.type('很长的追问原文'); aw.key('Enter'); void 0;`);
      await waitFor(`aw.snap().generating === false && aw.transcript.querySelectorAll('.error').length === ${round + 1}`);
      assert.equal(await js('aw.snap().input'), '很长的追问原文');
    }
    assert.deepEqual(await js(`[aw.transcript.querySelectorAll('.question').length, aw.snap().text.includes('很长的追问原文')]`), [0, false]);
    // 连续三轮长回复：总量超过上限后最早的一轮被丢掉，最新一轮完整保留，开头不留空行
    await js('aw.sendResult = null; void 0;');
    for (let turn = 2; turn <= 4; turn += 1) {
      await ask('追问' + turn);
      await js(`aw.emit({ type: 'delta', turnId: ${turn}, text: String(${turn}).repeat(140000) }); aw.emit({ type: 'turn-end', turnId: ${turn}, reason: 'completed' }); void 0;`);
      await waitFor('aw.snap().generating === false');
    }
    const view = await js(`({ length: aw.snap().text.length, hasFirst: aw.snap().text.includes('第一答'), hasSecond: aw.snap().text.includes('2222'),
      hasThird: aw.snap().text.includes('3333'), tail: aw.snap().text.slice(-5), head: aw.snap().text.slice(0, 3) })`);
    assert.equal(view.length <= 300000, true, `回复区 ${view.length} 字`);
    assert.deepEqual([view.hasFirst, view.hasSecond, view.hasThird, view.tail], [false, false, true, '44444']);
    assert.equal(view.head, '追问3', '最前面是保留下来的那一轮的追问，不留空行');
    // 单独一轮就超过上限：不丢当前这一轮
    await js('aw.key("Escape"); void 0;');
    await waitFor('aw.snap().mode === "dot"');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('系统关窗快捷键按缩回处理；按键与点击上报用户活动（10 秒内只报一次），模型输出不上报', async () => {
    await setup();
    assert.equal(await js('aw.count("activity")'), 0);
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    assert.equal(await js('aw.count("activity")'), 1, '点击圆点算用户操作');
    await js(`aw.type('问'); aw.key('a'); aw.key('b'); aw.key('Enter'); void 0;`);
    await waitFor('aw.instance.snapshot().generating');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '很长的回复' }); aw.emit({ type: 'turn-end', turnId: 1, reason: 'completed' }); void 0;`);
    await waitFor('aw.snap().text === "很长的回复"');
    assert.equal(await js('aw.count("activity")'), 1, '10 秒内不重复上报；模型输出不算');
    // 主进程转来的系统关窗：与手动缩回相同
    await js(`aw.emit({ type: 'collapse' }); void 0;`);
    assert.deepEqual(await js('[aw.snap().mode, aw.snap().text, aw.snap().replyHidden, aw.count("collapse")]'), ['dot', '', true, 1]);
    await js(`aw.emit({ type: 'collapse' }); void 0;`);
    assert.equal(await js('aw.count("collapse")'), 1, '已是圆点时不重复处理');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('首次读取配置失败时先按默认值显示，之后重读到为止：读到后按设置的缩回时间计时，不沿用默认的 20 秒', async () => {
    await setup({ config: { idleSeconds: 600, dotDiameter: 64 }, configFailures: 2 });
    // 页面已就绪（失败不挡显示）
    assert.equal(await js('aw.stage.classList.contains("is-ready")'), true);
    await waitFor('aw.count("getConfig") === 3', '失败两次后第三次读到');
    await waitFor(`getComputedStyle(document.documentElement).getPropertyValue('--dot').trim() === '64px'`);
    await settle(150);
    assert.equal(await js('aw.count("getConfig")'), 3, '读到后不再重读');
    // 主进程在页面加载完成时也会直接推一次：同样生效
    await setup({ config: { idleSeconds: 600 }, configFailures: 50 });
    await js(`aw.emit({ type: 'config', idleSeconds: 0.2 }); aw.clickDot(); void 0;`);
    await waitFor('aw.snap().expanded');
    await waitFor('aw.snap().mode === "dot"', '按推送的 0.2 秒缩回');
    await js('aw.instance.dispose(); void 0;');
    const reads = await js('aw.count("getConfig")');
    await settle(150);
    assert.equal(await js('aw.count("getConfig")'), reads, '销毁后不再重读');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('设置里换了接入方式、接口地址或会话：回复区清空、保持展开，输入框里没发出去的内容保留；下一问是全新对话', async () => {
    await setup();
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
    await ask('旧会话里的问题');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '旧会话的回答' }); aw.emit({ type: 'turn-end', turnId: 1, reason: 'completed' }); aw.type('还没发出去的话'); void 0;`);
    await waitFor('aw.snap().text === "旧会话的回答"');
    await js(`aw.emit({ type: 'reset' }); void 0;`);
    assert.deepEqual(await js('[aw.snap().mode, aw.snap().expanded, aw.snap().text, aw.snap().replyHidden, aw.snap().input, aw.snap().actionHidden]'),
      ['capsule', true, '', true, '还没发出去的话', false]);
    assert.deepEqual(await js('aw.last("layout")'), { mode: 'capsule' });
    assert.equal(await js('aw.count("collapse")'), 0, '不是缩回');
    // 下一问不排成旧对话的追问
    await js(`aw.key('Enter'); void 0;`);
    await waitFor('aw.instance.snapshot().generating');
    await js(`aw.emit({ type: 'delta', turnId: aw.nextTurn, text: '新会话的回答' }); void 0;`);
    await waitFor('aw.snap().text === "新会话的回答"');
    assert.equal(await js(`aw.transcript.querySelector('.question')`), null, '首个问题不进回复区');
    // 生成中被切换：主进程先结束本轮再清空
    await js(`aw.emit({ type: 'turn-end', turnId: aw.nextTurn, reason: 'cancelled' }); aw.emit({ type: 'reset' }); aw.emit({ type: 'delta', turnId: aw.nextTurn, text: '迟到' }); void 0;`);
    await settle();
    assert.deepEqual(await js('[aw.snap().mode, aw.snap().text, aw.snap().generating]'), ['capsule', '', false]);
    // 圆点状态下收到：不处理
    await js(`aw.key('Escape'); aw.emit({ type: 'reset' }); void 0;`);
    assert.equal(await js('aw.snap().mode'), 'dot');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('主进程下发的尺寸与展开方向即时生效；销毁后不再响应事件', async () => {
    await setup();
    await js(`aw.emit({ type: 'layout', dotDiameter: 72, maxReplyHeight: 300, direction: 'right', shadowMargin: 16, replyGap: 10 }); void 0;`);
    await animated();
    const view = await js(`(() => { const style = getComputedStyle(document.documentElement); const rect = aw.capsule.getBoundingClientRect();
      return { dot: style.getPropertyValue('--dot').trim(), max: style.getPropertyValue('--max-reply').trim(), margin: style.getPropertyValue('--margin').trim(),
        gap: style.getPropertyValue('--gap').trim(), direction: aw.stage.dataset.direction, width: rect.width, left: rect.left }; })()`);
    assert.deepEqual(view, { dot: '72px', max: '300px', margin: '16px', gap: '10px', direction: 'right', width: 72, left: 16 });
    await js(`aw.emit({ type: 'layout', direction: 'left' }); void 0;`);
    assert.equal(await js('Math.round(innerWidth - aw.capsule.getBoundingClientRect().right)'), 16, '向左展开时圆点贴右侧');
    await js(`aw.instance.dispose(); aw.emit({ type: 'layout', dotDiameter: 40 }); void 0;`);
    assert.equal(await js(`getComputedStyle(document.documentElement).getPropertyValue('--dot').trim()`), '72px');
    assert.equal(await js('aw.unsubscribed'), 1);
    assert.deepEqual(await js('__testErrors'), []);
  });
};
