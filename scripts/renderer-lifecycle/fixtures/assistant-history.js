'use strict';

const fs = require('node:fs');
const path = require('node:path');

// v3.2.27 AI助手【聊天记录】页面（spec：changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md）。
//   真实的 history.html 结构、history.css / markdown.css 与 markdown.js / history.js；主进程推送用受控替身，
//   不建真实窗口、不读任何记录。
module.exports = async ({ js, reset, assert, test }) => {
  const root = path.resolve(__dirname, '../../..');
  const html = fs.readFileSync(path.join(root, 'src/assistant/history.html'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src/assistant/history.css'), 'utf8');
  const markdownCss = fs.readFileSync(path.join(root, 'src/assistant/markdown.css'), 'utf8');
  const markdownScript = fs.readFileSync(path.join(root, 'src/assistant/markdown.js'), 'utf8');
  const script = fs.readFileSync(path.join(root, 'src/assistant/history.js'), 'utf8');
  const body = html.slice(html.indexOf('<body>') + 6, html.indexOf('<script'));
  assert.ok(body.includes('id="groups"') && body.includes('id="empty"') && body.includes('id="truncated"'), '应取到聊天记录页面结构');
  assert.ok(html.includes("default-src 'none'") && html.indexOf('markdown.js') < html.indexOf('history.js'), '严格 CSP；先加载 Markdown 模块');

  // 本地时间 2026-12-09 09:05 起，每条间隔 1 分钟
  const base = new Date(2026, 11, 9, 9, 5, 0).getTime();
  const entry = (id, conversationId, extra = {}) => ({
    id, conversationId, startedAt: base + (id - 1) * 60000, endedAt: base + (id - 1) * 60000 + 3000,
    question: `问题${id}`, answer: `回答${id}`, status: 'completed', message: '', ...extra
  });

  async function setup() {
    await reset(`<div id="modalRoot"></div>${body}`);
    await js(`
      for (const text of ${JSON.stringify([css, markdownCss])}) { const style = document.createElement('style'); style.textContent = text; document.head.appendChild(style); }
      window.__assistantHistoryManualStart = true;
      window.hs = { listener: null, unsubscribed: 0 };
      hs.api = { onEvent: (listener) => { hs.listener = listener; return () => { hs.unsubscribed += 1; }; } };
      void 0;`);
    await js(markdownScript + '\n;void 0;');
    await js(script + '\n;void 0;');
    await js(`
      hs.view = window.__assistantHistory.createHistoryView({ api: hs.api, document });
      hs.emit = (event) => hs.listener(event);
      hs.groups = () => [...document.querySelectorAll('.history-group')].map((group) => ({
        time: group.querySelector('.history-group-time').textContent,
        items: [...group.querySelectorAll('.history-item')].map((item) => ({
          time: item.querySelector('.history-time').textContent,
          q: item.querySelector('.history-question-text').textContent,
          a: item.querySelector('.history-answer').textContent,
          waiting: item.querySelector('.history-answer').classList.contains('waiting'),
          status: item.querySelector('.history-status').textContent
        }))
      }));
      hs.visible = (id) => !document.getElementById(id).hidden;
      void 0;`);
  }

  await test('还没有对话时显示「本次运行还没有对话」，不显示超限说明', async () => {
    await setup();
    assert.deepEqual(await js(`[hs.visible('empty'), document.getElementById('empty').textContent, hs.visible('truncated')]`), [true, '本次运行还没有对话', false]);
    await js(`hs.emit({ type: 'snapshot', entries: [], truncated: false }); void 0;`);
    assert.deepEqual(await js('hs.view.snapshot()'), { groups: 0, items: 0, truncated: false, empty: true });
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('快照：按「每次展开到缩回」分组，组头标日期时间、每条标时间；停止的标「（已停止）」，出错的显示原因，生成中显示省略号', async () => {
    await setup();
    const entries = [
      entry(1, 1), entry(2, 1, { status: 'cancelled', answer: '答到一半' }),
      entry(3, 2, { status: 'error', answer: '', message: '模型长时间没有回复，已停止本次对话' }),
      entry(4, 2, { status: 'pending', answer: '', endedAt: null })
    ];
    await js(`hs.emit({ type: 'snapshot', entries: ${JSON.stringify(entries)}, truncated: false }); void 0;`);
    assert.deepEqual(await js('hs.groups()'), [
      { time: '12月9日 09:05', items: [
        { time: '09:05', q: '问题1', a: '回答1', waiting: false, status: '' },
        { time: '09:06', q: '问题2', a: '答到一半', waiting: false, status: '（已停止）' }
      ] },
      { time: '12月9日 09:07', items: [
        { time: '09:07', q: '问题3', a: '', waiting: false, status: '模型长时间没有回复，已停止本次对话' },
        { time: '09:08', q: '问题4', a: '', waiting: true, status: '' }
      ] }
    ]);
    assert.deepEqual(await js('[hs.visible("empty"), hs.visible("truncated")]'), [false, false]);
    assert.equal(await js(`getComputedStyle(document.querySelector('.history-answer.waiting'), '::after').content`), '"……"');
    // 页面跟随系统深浅色（测试机的系统外观可能随时间自动切换）：浅色时为深橙，深色时为浅橙
    const [dark, errorColor] = await js(`[matchMedia('(prefers-color-scheme: dark)').matches, getComputedStyle(document.querySelector('.history-status.is-error')).color]`);
    assert.equal(errorColor, dark ? 'rgb(253, 186, 116)' : 'rgb(194, 65, 12)');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('逐条推送：新问题先显示问题与省略号，结束后补上回答；新的一段另起一组；内容多时跟到底部', async () => {
    await setup();
    await js(`hs.emit({ type: 'snapshot', entries: ${JSON.stringify([entry(1, 1)])}, truncated: false }); void 0;`);
    await js(`hs.emit({ type: 'upsert', entry: ${JSON.stringify(entry(2, 1, { status: 'pending', answer: '' }))} }); void 0;`);
    assert.deepEqual(await js('hs.groups()[0].items.map((item) => [item.q, item.waiting])'), [['问题1', false], ['问题2', true]]);
    await js(`hs.emit({ type: 'upsert', entry: ${JSON.stringify(entry(2, 1, { answer: '**结束**了' }))} }); void 0;`);
    assert.deepEqual(await js('hs.groups()[0].items[1]'), { time: '09:06', q: '问题2', a: '结束了', waiting: false, status: '' });
    assert.equal(await js(`document.querySelectorAll('.history-item')[1].querySelector('strong').textContent`), '结束', '回答按 Markdown 显示');
    for (let id = 3; id <= 30; id += 1) {
      await js(`hs.emit({ type: 'upsert', entry: ${JSON.stringify(entry(id, 2, { answer: '很长的回答\n\n'.repeat(5) }))} }); void 0;`);
    }
    assert.equal(await js('hs.groups().length'), 2);
    const scroll = await js(`(() => { const element = document.scrollingElement; return { scrollable: element.scrollHeight > element.clientHeight,
      atBottom: element.scrollTop + element.clientHeight >= element.scrollHeight - 2 }; })()`);
    assert.deepEqual(scroll, { scrollable: true, atBottom: true });
    // 用户往上翻看时，新推送不把页面拉回底部
    await js('document.scrollingElement.scrollTop = 0; void 0;');
    await js(`hs.emit({ type: 'upsert', entry: ${JSON.stringify(entry(31, 2))} }); void 0;`);
    assert.equal(await js('document.scrollingElement.scrollTop'), 0);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('超出上限丢掉最早的记录：对应条目与空了的分组移除，顶部说明「更早的记录超出上限，已不保留」；组头仍是这一段第一问的时间（重新打开也一样）', async () => {
    await setup();
    // 第 2 段从第 2 条（09:06）开始：主进程随每条下发这一段第一问的时间
    const second = { conversationStartedAt: base + 60000 };
    await js(`hs.emit({ type: 'snapshot', entries: ${JSON.stringify([entry(1, 1), entry(2, 2, second), entry(3, 2, second)])}, truncated: false }); void 0;`);
    await js(`hs.emit({ type: 'trim', ids: [1, 2] }); void 0;`);
    assert.deepEqual(await js('hs.groups().map((group) => [group.time, group.items.map((item) => item.q)])'), [['12月9日 09:06', ['问题3']]]);
    assert.deepEqual(await js(`[hs.visible('truncated'), document.getElementById('truncated').textContent]`), [true, '更早的记录超出上限，已不保留']);
    // 重新打开窗口时的快照同样带上这个说明；组头与实时显示时相同，不变成剩下第一条的 09:07
    await js(`hs.emit({ type: 'snapshot', entries: ${JSON.stringify([entry(3, 2, second)])}, truncated: true }); void 0;`);
    assert.deepEqual(await js('hs.view.snapshot()'), { groups: 1, items: 1, truncated: true, empty: false });
    assert.deepEqual(await js('hs.groups().map((group) => group.time)'), ['12月9日 09:06']);
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('问题里的 HTML 按文字显示；回答里的脚本、图片与链接都不产生可执行或可点击的元素；不认识的推送忽略', async () => {
    await setup();
    const hostile = entry(1, 1, {
      question: '<img src=x onerror="alert(1)">问',
      answer: '<script>alert(2)</script>\n\n[点我](javascript:alert(3)) ![图](https://evil.example/x.png)'
    });
    await js(`hs.emit({ type: 'snapshot', entries: ${JSON.stringify([hostile])}, truncated: false }); void 0;`);
    assert.equal(await js(`document.querySelectorAll('#groups a, #groups img, #groups script, #groups iframe').length`), 0);
    assert.equal(await js(`document.querySelector('.history-question-text').textContent`), '<img src=x onerror="alert(1)">问');
    assert.ok(await js(`document.querySelector('.history-answer').textContent.includes('<script>alert(2)</script>')`));
    for (const event of [null, 'x', { type: 'unknown' }, { type: 'upsert', entry: { id: 'x' } }, { type: 'trim', ids: 'all' }]) {
      await js(`hs.emit(${JSON.stringify(event)}); void 0;`);
    }
    assert.equal(await js('hs.view.snapshot().items'), 1);
    await js('hs.view.dispose(); void 0;');
    await js(`hs.emit({ type: 'snapshot', entries: [], truncated: false }); void 0;`);
    assert.equal(await js('hs.view.snapshot().items'), 1, '销毁后不再响应推送');
    assert.equal(await js('hs.unsubscribed'), 1);
    assert.deepEqual(await js('__testErrors'), []);
  });
};
