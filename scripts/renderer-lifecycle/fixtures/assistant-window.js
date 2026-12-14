'use strict';

const fs = require('node:fs');
const path = require('node:path');

// v3.2.26 AI助手浮窗页面（spec：changes/v3.2.26/feat/ai-assistant-floating-window/spec.md §3.1 第 4–11 条、§4.4）。
//   真实的 assistant.html 结构、assistant.css / markdown.css 与 markdown.js / assistant.js；主进程接口（assistantApi）为受控替身，
//   不建真实浮窗、不发起任何对话请求。帧回调改用定时器（测试窗口不显示，不产生帧）。
// v3.2.27（spec：changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md）：等待圆点缩到 dot/4；首问先显示等待条、
//   出字后弹出固定高度的对话框并与回复一起显示；回复按 Markdown 显示；鼠标静止满时长后回车键位置显示 ×；底色由主进程下发。
module.exports = async ({ js, reset, assert, test }) => {
  const root = path.resolve(__dirname, '../../..');
  const html = fs.readFileSync(path.join(root, 'src/assistant/assistant.html'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src/assistant/assistant.css'), 'utf8');
  const markdownCss = fs.readFileSync(path.join(root, 'src/assistant/markdown.css'), 'utf8');
  const markdownScript = fs.readFileSync(path.join(root, 'src/assistant/markdown.js'), 'utf8');
  const script = fs.readFileSync(path.join(root, 'src/assistant/assistant.js'), 'utf8');
  const { themeForColor } = require(path.join(root, 'src/main-process/ai-assistant/appearance.js'));
  const body = html.slice(html.indexOf('<body>') + 6, html.indexOf('<script'));
  assert.ok(body.includes('id="stage"') && body.includes('id="transcript"'), '应取到浮窗页面结构');
  assert.ok(html.indexOf('markdown.js') < html.indexOf('assistant.js') && html.includes('markdown.css'), '页面先加载 Markdown 模块与样式');

  // configFailures：前几次读取配置失败（主进程正忙）；重读间隔（3000ms）在用例里缩到 40ms
  async function setup({ config = {}, send = null, configFailures = 0 } = {}) {
    await reset(`<div id="modalRoot"></div>${body}`);
    await js(`
      for (const text of ${JSON.stringify([css, markdownCss])}) { const style = document.createElement('style'); style.textContent = text; document.head.appendChild(style); }
      // 关掉 CSS 过渡：测试窗口不显示，Windows CI 上不出帧，过渡停在起始值（胶囊宽度、关闭键透明度读到的是动画前的值）。
      //   用例只核对过渡结束后的状态，assistant.js 不依赖 transitionend；关键帧动画（等待圆点）保留。
      { const style = document.createElement('style'); style.textContent = '*, *::before, *::after { transition: none !important; }'; document.head.appendChild(style); }
      window.__assistantWindowManualStart = true;
      window.aw = { calls: [], listener: null, unsubscribed: 0, nextTurn: 0, configFailures: ${configFailures},
        sendResult: ${JSON.stringify(send)},
        config: ${JSON.stringify({
          dotDiameter: 48, capsuleWidth: 420, replyHeight: 200, maxReplyHeight: 600, idleSeconds: 60, hoverCloseMs: 120,
          shadowMargin: 12, replyGap: 8, direction: 'left', ...config
        })} };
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
    await js(markdownScript + '\n;void 0;');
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
      // 鼠标进入 / 移动 / 离开浮窗（pointerenter、pointerleave 不冒泡，直接发给 stage）
      aw.hover = (type, x = 600, y = 600) => aw.stage.dispatchEvent(new PointerEvent(type, { bubbles: type === 'pointermove', pointerId: 1, screenX: x, screenY: y }));
      aw.type = (text) => { aw.input.value = text; aw.input.dispatchEvent(new Event('input', { bubbles: true })); };
      aw.key = (key, extra = {}) => aw.input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }));
      // 对话框里的各轮：问题、回复、错误原因（没有的为 null）
      aw.turns = () => [...aw.transcript.querySelectorAll('.turn')].map((turn) => ({
        q: turn.querySelector('.question')?.textContent ?? null, a: turn.querySelector('.answer')?.textContent ?? null, e: turn.querySelector('.error')?.textContent ?? null }));
      aw.answer = () => aw.transcript.querySelector('.turn:last-child .answer')?.textContent ?? null;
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
  async function expand() {
    await js('aw.clickDot(); void 0;');
    await waitFor('aw.snap().expanded');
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
    await expand();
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
    // 胶囊窄（默认 280）时一次粘贴进一长段：回车键随之出现、输入框变窄，光标所在的末尾仍在框内，不被裁掉
    await js(`aw.stage.style.width = '280px'; void 0;`);
    const tail = await js(`(() => { aw.input.focus(); document.execCommand('insertText', false, '请用 Markdown 简单介绍对账的三个步骤，并说明每一步的产出');
      return { hidden: aw.action.hidden, overflow: aw.input.scrollWidth > aw.input.clientWidth,
        caretAtEnd: aw.input.selectionEnd === aw.input.value.length,
        caretVisible: aw.input.scrollLeft + aw.input.clientWidth >= aw.input.scrollWidth - 1 }; })()`);
    assert.deepEqual(tail, { hidden: false, overflow: true, caretAtEnd: true, caretVisible: true });
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('回车发送：下方出现与胶囊等高的等待条，六个圆点直径为胶囊高度的四分之一；出字前不显示对话内容；主进程的布局回执不引起重复请求', async () => {
    await setup();
    await expand();
    await ask('第一个问题');
    await animated();
    assert.deepEqual(await js('aw.calls.filter((call) => call[0] === "send")'), [['send', '第一个问题']]);
    const view = await js(`(() => { const reply = aw.reply.getBoundingClientRect(); const capsule = aw.capsule.getBoundingClientRect();
      const dots = [...document.querySelectorAll('#pending i')].map((dot) => dot.getBoundingClientRect());
      return { snap: aw.snap(), replyHeight: reply.height, capsuleHeight: capsule.height, sameWidth: Math.abs(reply.width - capsule.width) < 1,
        below: reply.top >= capsule.bottom, dotCount: dots.length, dotSizes: [...new Set(dots.map((dot) => Math.round(dot.width) + 'x' + Math.round(dot.height)))],
        animated: getComputedStyle(document.querySelector('#pending i')).animationName, transcriptDisplay: getComputedStyle(aw.transcript).display }; })()`);
    assert.deepEqual([view.snap.mode, view.snap.replyHidden, view.snap.replyState, view.snap.input], ['reply', false, 'pending', '']);
    assert.equal(view.transcriptDisplay, 'none', '等待条期间不显示问题');
    assert.equal(view.replyHeight, view.capsuleHeight, '等待条与胶囊等高');
    assert.deepEqual([view.sameWidth, view.below], [true, true]);
    assert.deepEqual([view.dotCount, view.dotSizes], [6, ['12x12']], '圆点直径 = 48 / 4');
    assert.equal(view.animated, 'pending-wave');
    assert.deepEqual(await js('aw.last("layout")'), { mode: 'reply', replyHeight: 48 });
    // 主进程切换形态后回推 layout（回执，形态与最近一次请求相同）：不再发同样的请求
    const requests = await js('aw.count("layout")');
    await js(`aw.emit({ type: 'layout', mode: 'reply', direction: 'left', dotDiameter: 48, capsuleWidth: 420, replyHeight: 200, maxReplyHeight: 600, shadowMargin: 12, replyGap: 8 }); void 0;`);
    await settle();
    assert.equal(await js('aw.count("layout")'), requests, '回执不引起重复请求');
    // 主进程记的形态与最近一次请求不一致时才重新请求
    await js(`aw.emit({ type: 'layout', mode: 'capsule', direction: 'left' }); void 0;`);
    await waitFor(`aw.count("layout") === ${requests} + 1`);
    assert.deepEqual(await js('aw.last("layout")'), { mode: 'reply', replyHeight: 48 });
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('出字后弹出固定高度的对话框：首问（浅色）与回复一起显示，回复里的 HTML 不解析；内容再多也不改高度，在框内滚动并跟到底部', async () => {
    await setup();
    await expand();
    await ask('第一个问题');
    await js(`aw.emit({ type: 'turn-start', turnId: 1 }); aw.emit({ type: 'delta', turnId: 1, text: '你好，' }); aw.emit({ type: 'delta', turnId: 1, text: '<b>世界</b>' }); void 0;`);
    await waitFor('aw.answer() === "你好，<b>世界</b>"');
    assert.deepEqual(await js('aw.turns()'), [{ q: '第一个问题', a: '你好，<b>世界</b>', e: null }]);
    assert.equal(await js('aw.snap().replyState'), 'text');
    assert.equal(await js('aw.transcript.querySelector("b")'), null, '回复里的标签不被解析');
    assert.equal(await js('aw.snap().generating'), true);
    await waitFor('aw.last("layout").replyHeight === 200', '对话框为设置的高度');
    const question = await js(`(() => { const node = aw.transcript.querySelector('.question'); const style = getComputedStyle(node);
      return { color: style.color, whiteSpace: style.whiteSpace, visible: node.getBoundingClientRect().height > 0 }; })()`);
    assert.deepEqual(question, { color: 'rgb(107, 114, 128)', whiteSpace: 'pre-wrap', visible: true }, '首问以浅色显示在回复上方');
    await settle();
    const layouts = await js('aw.count("layout")');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '\\n\\n' + Array.from({ length: 40 }, (_, index) => '第 ' + index + ' 行').join('\\n') }); void 0;`);
    await waitFor('aw.answer().includes("第 39 行")');
    await settle();
    const tall = await js(`({ height: aw.reply.getBoundingClientRect().height, scrollable: aw.transcript.scrollHeight > aw.transcript.clientHeight,
      atBottom: aw.transcript.scrollTop + aw.transcript.clientHeight >= aw.transcript.scrollHeight - 4,
      radius: getComputedStyle(aw.reply).borderTopLeftRadius, layouts: aw.count('layout') })`);
    assert.deepEqual([tall.height, tall.scrollable, tall.atBottom, tall.layouts], [200, true, true, layouts], '高度不变、不再请求调整窗口');
    assert.notEqual(tall.radius, '24px', '出字后是圆角矩形，不再是胶囊');
    // 用户往上翻看时不被拉回底部
    await js('aw.transcript.scrollTop = 0; aw.transcript.dispatchEvent(new Event("scroll")); void 0;');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '\\n更多' }); void 0;`);
    await waitFor('aw.answer().endsWith("更多")');
    await settle();
    assert.equal(await js('aw.transcript.scrollTop'), 0);
    await js(`aw.emit({ type: 'turn-end', turnId: 1, reason: 'completed' }); void 0;`);
    assert.equal(await js('aw.snap().generating'), false);
    // 设置的高度大于屏幕放得下的高度时取后者
    await setup({ config: { replyHeight: 900, maxReplyHeight: 300 } });
    await expand();
    await ask('问');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '答' }); void 0;`);
    await waitFor('aw.last("layout").replyHeight === 300');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('回复按 Markdown 显示：标题、粗体、列表、代码、表格；链接只显示文字与浅色地址、不可点击，图片只显示替代文字；流式结果与整段渲染一致，宽表格横向滚动的位置不被拉回', async () => {
    await setup();
    await expand();
    await ask('给我一份说明');
    const parts = ['## 小结\n\n这是**重', '点**与`代码`。\n\n- 项一\n- 项', '二\n\n```js\nconst a = 1;\n', '```\n\n| 名称 | 金额 |\n|:--|--:|\n| A | 1 |\n\n',
      '[文档](https://example.com/doc) ![图](https://example.com/x.png) <script>alert(1)</script>'];
    for (const part of parts) {
      await js(`aw.emit({ type: 'delta', turnId: 1, text: ${JSON.stringify(part)} }); void 0;`);
      await settle(5);
    }
    await waitFor('aw.answer().includes("alert(1)")');
    const view = await js(`(() => { const answer = aw.transcript.querySelector('.answer');
      const fresh = document.createElement('div'); window.__assistantMarkdown.render(fresh, ${JSON.stringify(parts.join(''))});
      return { heading: answer.querySelector('h2')?.textContent, strong: answer.querySelector('strong')?.textContent, code: answer.querySelector('code.md-code')?.textContent,
        items: [...answer.querySelectorAll('ul > li')].map((li) => li.textContent), pre: answer.querySelector('pre')?.textContent,
        cells: [...answer.querySelectorAll('td')].map((td) => [td.textContent, getComputedStyle(td).textAlign]),
        links: answer.querySelectorAll('a, img, script, iframe').length, url: [...answer.querySelectorAll('.md-url')].map((node) => node.textContent),
        image: answer.querySelector('.md-image')?.textContent, same: fresh.innerHTML === answer.innerHTML, wrap: getComputedStyle(answer.querySelector('pre')).whiteSpace }; })()`);
    assert.deepEqual(view, {
      heading: '小结', strong: '重点', code: '代码', items: ['项一', '项二'], pre: 'const a = 1;',
      cells: [['A', 'left'], ['1', 'right']], links: 0, url: ['（https://example.com/doc）'],
      image: '[图片：图]', same: true, wrap: 'pre'
    });
    assert.ok(await js('aw.answer().includes("<script>alert(1)</script>")'), '原始 HTML 按文字显示');
    assert.equal(await js('aw.answer().includes("x.png")'), false, '图片不附地址');
    // 宽表格、长代码行还在流式追加：用户横向滚到后面后，下一次出字重建这一块时保持原来的位置
    //   （单元格里的字可以折行，列够多才放不下）
    const header = Array.from({ length: 60 }, (_, index) => `列${index}`);
    await js(`aw.emit({ type: 'delta', turnId: 1, text: ${JSON.stringify(`\n\n| ${header.join(' | ')} |\n|${'---|'.repeat(60)}\n| 1 |`)} }); void 0;`);
    await waitFor('aw.transcript.querySelectorAll(".md-table-wrap").length === 2');
    const scrollTail = (selector) => js(`(() => { const node = [...aw.transcript.querySelectorAll(${JSON.stringify(selector)})].at(-1); window.__tail = node; node.scrollLeft = 60;
      return { overflow: node.scrollWidth > node.clientWidth, left: node.scrollLeft }; })()`);
    const tailAfter = (selector) => js(`(() => { const node = [...aw.transcript.querySelectorAll(${JSON.stringify(selector)})].at(-1); return [node !== window.__tail, node.scrollLeft]; })()`);
    assert.deepEqual(await scrollTail('.md-table-wrap'), { overflow: true, left: 60 });
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '\\n| 2 |' }); void 0;`);
    await waitFor('[...aw.transcript.querySelectorAll(".md-table-wrap")].at(-1).querySelectorAll("tbody tr").length === 2');
    assert.deepEqual(await tailAfter('.md-table-wrap'), [true, 60], '表格重建后横向位置不变');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: ${JSON.stringify(`\n\n\`\`\`\n${'x'.repeat(300)}\n`)} }); void 0;`);
    await waitFor('aw.transcript.querySelectorAll("pre.md-pre").length === 2');
    assert.deepEqual(await scrollTail('pre.md-pre'), { overflow: true, left: 60 });
    await js(`aw.emit({ type: 'delta', turnId: 1, text: 'y' }); void 0;`);
    await waitFor('[...aw.transcript.querySelectorAll("pre.md-pre")].at(-1).textContent.endsWith("y")');
    assert.deepEqual(await tailAfter('pre.md-pre'), [true, 60], '代码块重建后横向位置不变');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('追问直接排在框内：问题浅色、等待时显示省略号、各轮之间有间距；框已弹出时不再请求调整窗口', async () => {
    await setup();
    await expand();
    await ask('问一');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '答一' }); aw.emit({ type: 'turn-end', turnId: 1, reason: 'completed' }); void 0;`);
    await waitFor('aw.answer() === "答一"');
    await settle();
    const layouts = await js('aw.count("layout")');
    await ask('问二');
    assert.deepEqual(await js('aw.turns()'), [{ q: '问一', a: '答一', e: null }, { q: '问二', a: '', e: null }]);
    assert.equal(await js(`aw.transcript.querySelector('.answer.waiting') !== null`), true, '追问等待回复时显示省略号');
    assert.equal(await js(`getComputedStyle(aw.transcript.querySelector('.answer.waiting'), '::after').content`), '"……"');
    await js(`aw.emit({ type: 'delta', turnId: 2, text: '答二' }); aw.emit({ type: 'turn-end', turnId: 2, reason: 'completed' }); void 0;`);
    await waitFor('aw.answer() === "答二"');
    await settle();
    assert.equal(await js(`aw.transcript.querySelector('.waiting')`), null);
    assert.equal(await js('aw.count("layout")'), layouts);
    const gap = await js(`(() => { const [first, second] = aw.transcript.querySelectorAll('.turn');
      return second.getBoundingClientRect().top - first.getBoundingClientRect().bottom; })()`);
    assert.ok(gap >= 12, `各轮之间留出间距，实际 ${gap}px`);
    assert.equal(await js(`getComputedStyle(aw.transcript).whiteSpace`), 'normal', '回复不再按原样保留空行（由 Markdown 分段）');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('生成中再按回车不发送；输入法选字的回车不发送；空白内容不发送', async () => {
    await setup();
    await expand();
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
    await expand();
    await ask('问题');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '回答到一半' }); void 0;`);
    await waitFor('aw.answer() === "回答到一半"');
    await js(`aw.key('Escape'); void 0;`);
    assert.equal(await js('aw.count("cancel")'), 1);
    assert.equal(await js('aw.snap().mode'), 'reply', '第一次 Esc 不缩回');
    await js(`aw.emit({ type: 'turn-end', turnId: 1, reason: 'cancelled' }); aw.type('没发出去的话'); void 0;`);
    assert.deepEqual(await js('[aw.snap().generating, aw.turns()]'), [false, [{ q: '问题', a: '回答到一半', e: null }]]);
    await js(`aw.key('Escape'); void 0;`);
    assert.deepEqual(await js('[aw.snap().mode, aw.snap().text, aw.snap().input, aw.snap().replyHidden, aw.snap().expanded, aw.snap().actionHidden, aw.snap().turns]'),
      ['dot', '', '', true, false, true, 0]);
    // 对话立即清掉；窗口等收回动画结束后才请求缩小
    assert.equal(await js('aw.count("collapse")'), 1, '缩回当时就通知主进程清空对话');
    assert.notDeepEqual(await js('aw.last("layout")'), { mode: 'dot' }, '动画结束前不缩小窗口');
    await waitFor('aw.last("layout") && aw.last("layout").mode === "dot"', '收回动画结束后请求缩小窗口');
    assert.equal(await js('aw.count("collapse")'), 1);
    assert.equal(await js('aw.count("cancel")'), 1);
    // 收回动画还没结束就重新点开：主进程那边的对话已经清空，窗口不再缩小
    await expand();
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
    // 首问一个字都没出就停止：等待条收起，问题也撤掉，回到只有输入框
    await expand();
    await ask('再问');
    await js(`aw.key('Escape'); aw.emit({ type: 'turn-end', turnId: aw.nextTurn, reason: 'cancelled' }); void 0;`);
    assert.deepEqual(await js('[aw.snap().mode, aw.snap().replyHidden, aw.snap().turns, aw.transcript.children.length]'), ['capsule', true, 0, 0]);
    assert.deepEqual(await js('aw.last("layout")'), { mode: 'capsule' });
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('关闭键：鼠标在浮窗上静止满时长后，回车键位置显示 ×（没输入也显示）；鼠标一动、打字或移开即恢复；抖动几个像素不算动', async () => {
    await setup({ config: { hoverCloseMs: 150 } });
    // 圆点状态下不出现
    await js(`aw.hover('pointerenter'); void 0;`);
    await settle(220);
    assert.deepEqual(await js('[aw.snap().closeArmed, aw.snap().actionHidden]'), [false, true]);
    await expand();
    // 点开时鼠标就停在浮窗上：从展开起计时
    await settle(60);
    assert.deepEqual(await js('[aw.snap().closeArmed, aw.snap().actionHidden]'), [false, true], '未满时长不出现');
    await js(`aw.hover('pointermove', 602, 601); void 0;`);
    await waitFor('aw.snap().closeArmed', '静止满时长');
    assert.deepEqual(await js('[aw.snap().actionHidden, aw.snap().actionKind, aw.action.getAttribute("aria-label")]'), [false, 'close', '关闭'], '没输入也显示 ×');
    await animated();
    assert.deepEqual(await js(`[getComputedStyle(aw.action.querySelector('.action-icon-close')).opacity, getComputedStyle(aw.action.querySelector('.action-icon-close')).stroke]`),
      ['1', 'rgb(163, 169, 180)'], '关闭键为淡灰色 ×');
    // 鼠标一动：恢复（没输入时隐藏），重新计时
    await js(`aw.hover('pointermove', 640, 600); void 0;`);
    assert.deepEqual(await js('[aw.snap().closeArmed, aw.snap().actionHidden, aw.snap().actionKind]'), [false, true, 'send']);
    await settle(100);
    await js(`aw.hover('pointermove', 680, 600); void 0;`);
    await settle(100);
    assert.equal(await js('aw.snap().closeArmed'), false, '移动后重新计时');
    await waitFor('aw.snap().closeArmed');
    // 打字：恢复为回车键；停下打字也不会再变成 ×，要等鼠标再动过、停下。
    //   只改了输入框内容、没有按键（拖入文字、输入法上屏）同样算打字
    await js(`aw.type('内容'); void 0;`);
    assert.deepEqual(await js('[aw.snap().closeArmed, aw.snap().actionHidden, aw.snap().actionKind]'), [false, false, 'send']);
    await settle(300);
    assert.equal(await js('aw.snap().actionKind'), 'send', '只停下打字不出现 ×');
    // 有输入时同样会变成 ×；移开浮窗即恢复
    await js(`aw.hover('pointermove', 700, 620); void 0;`);
    await waitFor('aw.snap().actionKind === "close"');
    assert.equal(await js('aw.snap().actionHidden'), false);
    await js(`aw.hover('pointerleave'); void 0;`);
    assert.deepEqual(await js('[aw.snap().closeArmed, aw.snap().actionKind]'), [false, 'send']);
    await settle(220);
    assert.equal(await js('aw.snap().closeArmed'), false, '鼠标不在浮窗上不计时');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('点击：回车键是发送，× 是缩回（生成中先停止）；用 Tab 移到 × 上按回车也是缩回，不把草稿发出去', async () => {
    await setup({ config: { hoverCloseMs: 150 } });
    await expand();
    await js(`aw.type('内容'); void 0;`);
    await js('aw.action.click(); void 0;');
    await waitFor('aw.count("send") === 1 && aw.instance.snapshot().generating');
    // 生成中变为 × 后点击：先停止再缩回
    await js(`aw.hover('pointerenter', 700, 600); void 0;`);
    await waitFor('aw.snap().actionKind === "close"');
    await js('aw.action.click(); void 0;');
    assert.deepEqual(await js('[aw.snap().mode, aw.count("cancel"), aw.snap().text, aw.snap().input, aw.snap().closeArmed]'), ['dot', 1, '', '', false]);
    await waitFor('aw.count("collapse") === 1');
    // 缩回后 × 不残留：重新点开时是隐藏的回车键
    await js(`aw.hover('pointermove', 760, 600); void 0;`);
    await expand();
    assert.deepEqual(await js('[aw.snap().actionHidden, aw.snap().actionKind]'), [true, 'send']);
    // 没输入时显示的 ×：在输入框里按 Tab（单按 Shift 也一样）不算打字，× 不消失，焦点才能移到它上面
    await js(`aw.input.focus(); aw.hover('pointermove', 780, 600); void 0;`);
    await waitFor('aw.snap().actionKind === "close"');
    await js(`aw.key('Shift'); aw.key('Tab', { shiftKey: true }); aw.key('Tab'); void 0;`);
    assert.deepEqual(await js('[aw.snap().closeArmed, aw.snap().actionHidden, aw.snap().actionKind]'), [true, false, 'close']);
    // 输入框里有草稿、鼠标静止后显示为 ×：按 Tab 移到它上面再按回车（先 keydown、浏览器再派发 click），执行看到的缩回
    await js(`aw.type('草稿'); aw.hover('pointermove', 800, 600); void 0;`);
    await waitFor('aw.snap().actionKind === "close"');
    await js(`aw.key('Tab'); void 0;`);
    assert.equal(await js('aw.snap().actionKind'), 'close', 'Tab 不把 × 换回发送键');
    const sends = await js('aw.count("send")');
    await js(`aw.action.focus(); aw.action.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); aw.action.click(); void 0;`);
    assert.deepEqual(await js('[aw.snap().mode, aw.count("send"), aw.snap().input]'), ['dot', sends, '']);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('空闲计时只有一个：到时缩回；按键与收到回复后重新计时；生成中不计时；设置页改时间即时生效', async () => {
    await setup({ config: { idleSeconds: 0.25 } });
    await expand();
    await settle(150);
    await js(`aw.key('a'); void 0;`);
    await settle(150);
    assert.equal(await js('aw.snap().mode'), 'capsule', '按键后重新计时');
    await waitFor('aw.snap().mode === "dot"', '静止后自动缩回');
    await waitFor('aw.count("collapse") === 1');
    // 生成中不计时
    await expand();
    await ask('问题');
    await settle(400);
    assert.equal(await js('aw.snap().mode'), 'reply', '等待回复期间不缩回');
    await js(`aw.emit({ type: 'delta', turnId: aw.nextTurn, text: '答' }); void 0;`);
    await settle(400);
    assert.equal(await js('aw.snap().mode'), 'reply', '流式输出期间不缩回');
    await js(`aw.emit({ type: 'turn-end', turnId: aw.nextTurn, reason: 'completed' }); void 0;`);
    await waitFor('aw.snap().mode === "dot"', '回复结束后重新计时并缩回');
    // 设置页把时间改长：正在计时的也按新值
    await expand();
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
    // 右键不触发（右键弹出的菜单由主进程处理）
    await js(`aw.capsule.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 2, pointerId: 9 })); aw.capsule.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 2, pointerId: 9 })); void 0;`);
    assert.equal(await js('aw.snap().mode'), 'dot');
    // 展开后在输入框里按下不算拖动
    await expand();
    await js(`aw.input.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 7, screenX: 10, screenY: 10 }));
      aw.pointer('pointermove', 80, 80); void 0;`);
    assert.equal(await js('aw.count("drag")'), 4);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('发送被拒或对话出错时在对话框显示原因；缩回后迟到的回复、其他轮次的回复都被忽略', async () => {
    await setup({ send: { status: 'rejected', message: '尚未设置默认模型，请在 设置 → AI设置 → AI助手 中填写' } });
    await expand();
    await js(`aw.type('问题'); aw.key('Enter'); void 0;`);
    await waitFor('aw.snap().text !== ""');
    // 没被受理：问题不留在对话框里，只显示原因；这次的内容放回输入框，回车键随之出现
    assert.deepEqual(await js('aw.turns()'), [{ q: null, a: null, e: '尚未设置默认模型，请在 设置 → AI设置 → AI助手 中填写' }]);
    assert.deepEqual(await js(`[aw.snap().generating, aw.snap().replyState]`), [false, 'text']);
    assert.deepEqual(await js('[aw.snap().input, aw.snap().actionHidden]'), ['问题', false]);
    // 等待受理期间用户又输入了新内容：不覆盖
    await setup();
    await expand();
    await js(`aw.api.send = (text) => { aw.calls.push(['send', text]); return new Promise((resolve) => { aw.resolveSend = resolve; }); };
      aw.type('第一版'); aw.key('Enter'); aw.type('新输入'); aw.resolveSend({ status: 'busy' }); void 0;`);
    await waitFor('aw.snap().generating === false');
    assert.equal(await js('aw.snap().input'), '新输入');
    // 生成到一半出错：保留已出的字，下方另起一行显示原因
    await setup();
    await expand();
    await ask('问题');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '已出的字' }); aw.emit({ type: 'delta', turnId: 99, text: '别的轮次' });
      aw.emit({ type: 'turn-end', turnId: 1, reason: 'error', message: '模型长时间没有回复，已停止本次对话' }); void 0;`);
    await waitFor('aw.snap().generating === false');
    assert.deepEqual(await js('aw.turns()'), [{ q: '问题', a: '已出的字', e: '模型长时间没有回复，已停止本次对话' }]);
    assert.ok(await js(`aw.transcript.querySelector('.error').getBoundingClientRect().top >= aw.transcript.querySelector('.answer').getBoundingClientRect().bottom`));
    assert.equal(await js(`getComputedStyle(aw.transcript.querySelector('.error')).color`), 'rgb(194, 65, 12)');
    // 首问还没出字就出错：问题与原因一起显示
    await setup();
    await expand();
    await ask('首问');
    await js(`aw.emit({ type: 'turn-end', turnId: 1, reason: 'error', message: '连接失败' }); void 0;`);
    await waitFor('aw.snap().replyState === "text"');
    assert.deepEqual(await js('aw.turns()'), [{ q: '首问', a: '', e: '连接失败' }]);
    // 缩回后迟到的事件
    await ask('再问');
    await js(`aw.key('Escape'); aw.emit({ type: 'turn-end', turnId: 2, reason: 'cancelled' }); aw.key('Escape');
      aw.emit({ type: 'delta', turnId: 2, text: '迟到的字' }); aw.emit({ type: 'turn-start', turnId: 3 }); void 0;`);
    await settle();
    assert.deepEqual(await js('[aw.snap().mode, aw.snap().text, aw.snap().replyHidden]'), ['dot', '', true]);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('没被受理的追问不留在对话框（内容回到输入框，原因只留最近一条）；文字超过上限时从最早一轮开始丢、最新一轮不丢', async () => {
    await setup();
    await expand();
    await ask('第一问');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '第一答' }); aw.emit({ type: 'turn-end', turnId: 1, reason: 'completed' }); void 0;`);
    await waitFor('aw.snap().generating === false');
    // 追问被拒两次：对话框里不出现追问原文，原因只留最近一条
    await js(`aw.sendResult = { status: 'rejected', message: '输入内容过长（最多 8000 字）' }; void 0;`);
    for (let round = 0; round < 2; round += 1) {
      await js(`aw.type('很长的追问原文'); aw.key('Enter'); void 0;`);
      await waitFor(`aw.snap().generating === false && aw.transcript.querySelectorAll('.error').length === 1 && aw.snap().input === '很长的追问原文'`);
    }
    assert.deepEqual(await js(`[aw.transcript.querySelectorAll('.question').length, aw.snap().text.includes('很长的追问原文')]`), [1, false]);
    // 再发出去被受理：上次的原因撤掉
    await js('aw.sendResult = null; void 0;');
    for (let turn = 2; turn <= 4; turn += 1) {
      await ask('追问' + turn);
      assert.equal(await js(`aw.transcript.querySelectorAll('.error').length`), 0);
      await js(`aw.emit({ type: 'delta', turnId: ${turn}, text: String(${turn}).repeat(140000) }); aw.emit({ type: 'turn-end', turnId: ${turn}, reason: 'completed' }); void 0;`);
      await waitFor('aw.snap().generating === false');
    }
    // 连续三轮长回复：总量超过上限后最早的几轮被丢掉，最新一轮完整保留
    const view = await js(`({ length: aw.snap().text.length, questions: aw.turns().map((turn) => turn.q), tail: aw.snap().text.slice(-5) })`);
    assert.equal(view.length <= 300000, true, `对话框 ${view.length} 字`);
    assert.deepEqual(view.questions, ['追问3', '追问4']);
    assert.equal(view.tail, '44444');
    await js('aw.key("Escape"); void 0;');
    await waitFor('aw.snap().mode === "dot"');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('系统关窗快捷键按缩回处理；按键与点击上报用户活动（10 秒内只报一次），模型输出不上报', async () => {
    await setup();
    assert.equal(await js('aw.count("activity")'), 0);
    await expand();
    assert.equal(await js('aw.count("activity")'), 1, '点击圆点算用户操作');
    await js(`aw.type('问'); aw.key('a'); aw.key('b'); aw.key('Enter'); void 0;`);
    await waitFor('aw.instance.snapshot().generating');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '很长的回复' }); aw.emit({ type: 'turn-end', turnId: 1, reason: 'completed' }); void 0;`);
    await waitFor('aw.answer() === "很长的回复"');
    assert.equal(await js('aw.count("activity")'), 1, '10 秒内不重复上报；模型输出不算');
    // 主进程转来的系统关窗：与手动缩回相同
    await js(`aw.emit({ type: 'collapse' }); void 0;`);
    assert.deepEqual(await js('[aw.snap().mode, aw.snap().text, aw.snap().replyHidden, aw.count("collapse")]'), ['dot', '', true, 1]);
    await js(`aw.emit({ type: 'collapse' }); void 0;`);
    assert.equal(await js('aw.count("collapse")'), 1, '已是圆点时不重复处理');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('首次读取配置失败时先按默认值显示，之后重读到为止：读到后按设置的缩回时间计时，不沿用默认的 5 秒', async () => {
    await setup({ config: { idleSeconds: 600, dotDiameter: 64 }, configFailures: 2 });
    // 页面已就绪（失败不挡显示）
    assert.equal(await js('aw.stage.classList.contains("is-ready")'), true);
    await waitFor('aw.count("getConfig") === 3', '失败两次后第三次读到');
    await waitFor(`getComputedStyle(document.documentElement).getPropertyValue('--dot').trim() === '64px'`);
    await settle(150);
    assert.equal(await js('aw.count("getConfig")'), 3, '读到后不再重读');
    // 一直读不到时按默认的 5 秒缩回（5000ms 在这里缩到 40ms）
    await setup({ config: { idleSeconds: 600 }, configFailures: 50 });
    await js(`{ const schedule = aw.view.setTimeout; aw.view.setTimeout = (callback, delay) => schedule(callback, delay === 5000 ? 40 : delay); } aw.clickDot(); void 0;`);
    await waitFor('aw.count("collapse") === 1 && aw.snap().mode === "dot"', '按默认的 5 秒缩回');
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

  await test('设置里换了接入方式、接口地址或会话：对话框清空、保持展开，输入框里没发出去的内容保留；下一问是全新对话', async () => {
    await setup();
    await expand();
    await ask('旧会话里的问题');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '旧会话的回答' }); aw.emit({ type: 'turn-end', turnId: 1, reason: 'completed' }); aw.type('还没发出去的话'); void 0;`);
    await waitFor('aw.answer() === "旧会话的回答"');
    await js(`aw.emit({ type: 'reset' }); void 0;`);
    assert.deepEqual(await js('[aw.snap().mode, aw.snap().expanded, aw.snap().text, aw.snap().replyHidden, aw.snap().input, aw.snap().actionHidden]'),
      ['capsule', true, '', true, '还没发出去的话', false]);
    assert.deepEqual(await js('aw.last("layout")'), { mode: 'capsule' });
    assert.equal(await js('aw.count("collapse")'), 0, '不是缩回');
    // 下一问不排成旧对话的追问：先显示等待条，出字后只有这一轮
    await js(`aw.key('Enter'); void 0;`);
    await waitFor('aw.instance.snapshot().generating');
    assert.equal(await js('aw.snap().replyState'), 'pending');
    await js(`aw.emit({ type: 'delta', turnId: aw.nextTurn, text: '新会话的回答' }); void 0;`);
    await waitFor('aw.answer() === "新会话的回答"');
    assert.deepEqual(await js('aw.turns()'), [{ q: '还没发出去的话', a: '新会话的回答', e: null }]);
    // 生成中被切换：主进程先结束本轮再清空
    await js(`aw.emit({ type: 'turn-end', turnId: aw.nextTurn, reason: 'cancelled' }); aw.emit({ type: 'reset' }); aw.emit({ type: 'delta', turnId: aw.nextTurn, text: '迟到' }); void 0;`);
    await settle();
    assert.deepEqual(await js('[aw.snap().mode, aw.snap().text, aw.snap().generating]'), ['capsule', '', false]);
    // 圆点状态下收到：不处理
    await js(`aw.key('Escape'); aw.emit({ type: 'reset' }); void 0;`);
    assert.equal(await js('aw.snap().mode'), 'dot');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('主进程下发的尺寸、对话框高度与展开方向即时生效；销毁后不再响应事件', async () => {
    await setup();
    await js(`aw.emit({ type: 'layout', dotDiameter: 72, replyHeight: 240, maxReplyHeight: 600, direction: 'right', shadowMargin: 16, replyGap: 10 }); void 0;`);
    await animated();
    const view = await js(`(() => { const style = getComputedStyle(document.documentElement); const rect = aw.capsule.getBoundingClientRect();
      return { dot: style.getPropertyValue('--dot').trim(), margin: style.getPropertyValue('--margin').trim(),
        gap: style.getPropertyValue('--gap').trim(), direction: aw.stage.dataset.direction, width: rect.width, left: rect.left }; })()`);
    assert.deepEqual(view, { dot: '72px', margin: '16px', gap: '10px', direction: 'right', width: 72, left: 16 });
    await expand();
    await ask('问');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '答' }); void 0;`);
    await waitFor('aw.last("layout").replyHeight === 240');
    assert.equal(await js('aw.reply.getBoundingClientRect().height'), 240);
    // 换到矮屏：按放得下的高度重新请求
    await js(`aw.emit({ type: 'layout', maxReplyHeight: 180 }); void 0;`);
    await waitFor('aw.last("layout").replyHeight === 180');
    assert.equal(await js('aw.reply.getBoundingClientRect().height'), 180);
    await js(`aw.emit({ type: 'layout', direction: 'left' }); void 0;`);
    assert.equal(await js('Math.round(innerWidth - aw.capsule.getBoundingClientRect().right)'), 16, '向左展开时圆点贴右侧');
    await js(`aw.instance.dispose(); aw.emit({ type: 'layout', dotDiameter: 40 }); void 0;`);
    assert.equal(await js(`getComputedStyle(document.documentElement).getPropertyValue('--dot').trim()`), '72px');
    assert.equal(await js('aw.unsubscribed'), 1);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('配色：主进程下发的底色即时生效，深色底时文字变浅；只认白名单里的变量名，带外部资源的值不用', async () => {
    await setup();
    await expand();
    const dark = themeForColor('#1e293b');
    await js(`aw.emit({ type: 'config', theme: ${JSON.stringify(dark)} }); void 0;`);
    const view = await js(`(() => { const root = getComputedStyle(document.documentElement);
      return { scheme: aw.stage.dataset.scheme, text: root.getPropertyValue('--text').trim(), input: getComputedStyle(aw.input).color,
        glass: getComputedStyle(aw.capsule).backgroundImage }; })()`);
    assert.equal(view.scheme, 'dark');
    assert.equal(view.text, '#f3f4f6');
    assert.equal(view.input, 'rgb(243, 244, 246)', '输入的文字变浅');
    assert.ok(view.glass.includes('rgba(30, 41, 59, 0.96)'), `胶囊底色随之改变：${view.glass}`);
    // 对话框里的问题、回复同样换色
    await ask('问');
    await js(`aw.emit({ type: 'delta', turnId: 1, text: '答' }); void 0;`);
    await waitFor('aw.answer() === "答"');
    assert.equal(await js(`getComputedStyle(aw.transcript.querySelector('.answer')).color`), 'rgb(243, 244, 246)');
    assert.equal(await js(`getComputedStyle(aw.transcript.querySelector('.question')).color`), await js(`(() => { const probe = document.createElement('span');
      probe.style.color = ${JSON.stringify(dark.vars['--text-soft'])}; document.body.appendChild(probe); const color = getComputedStyle(probe).color; probe.remove(); return color; })()`));
    // 不认识的变量名、带外部资源的值、不认识的深浅一律不用
    await js(`aw.emit({ type: 'config', theme: { scheme: 'weird', vars: { '--text': 'url(https://evil.example/x)', '--evil': 'red', color: 'red', '--icon': 42 } } }); void 0;`);
    const after = await js(`(() => { const root = getComputedStyle(document.documentElement);
      return { scheme: aw.stage.dataset.scheme, text: root.getPropertyValue('--text').trim(), evil: root.getPropertyValue('--evil').trim(),
        icon: root.getPropertyValue('--icon').trim(), inline: document.documentElement.getAttribute('style').includes('evil') }; })()`);
    assert.deepEqual(after, { scheme: 'dark', text: '#f3f4f6', evil: '', icon: dark.vars['--icon'], inline: false });
    // 换回默认白色
    await js(`aw.emit({ type: 'config', theme: ${JSON.stringify(themeForColor('#ffffff'))} }); void 0;`);
    assert.deepEqual(await js(`[aw.stage.dataset.scheme, getComputedStyle(aw.input).color]`), ['light', 'rgb(31, 41, 55)']);
    assert.deepEqual(await js('__testErrors'), []);
  });
};
