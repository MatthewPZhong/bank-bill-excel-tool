'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildChatCompletionsUrl, createOpenAiGatewayProvider } = require('../../../../../src/main-process/ai-assistant/providers/openai-gateway');

const API_KEY = 'sk-unit-gateway-secret-778899';
const CONFIG = { baseUrl: 'https://llm.example.test/v1', model: 'corp-gpt', apiKey: API_KEY };
const encoder = new TextEncoder();
const sseLine = (payload) => `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
const deltaLine = (content) => sseLine({ choices: [{ delta: { content } }] });

// 假响应：chunks 逐个作为 Uint8Array 送出；hang 为真时送完后不结束，直到请求被中止。
function streamResponse(chunks, { status = 200, hang = false, signal = null } = {}) {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (!hang) { controller.close(); return; }
      if (signal) signal.addEventListener('abort', () => controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }
  });
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
}

function createHarness({ config = CONFIG, respond, turnTimeoutMs } = {}) {
  const requests = [];
  const provider = createOpenAiGatewayProvider({
    getConfig: () => config,
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), init });
      return respond(init, requests.length);
    },
    ...(turnTimeoutMs ? { turnTimeoutMs } : {})
  });
  return { provider, requests };
}

function start(provider, { text = '你好', history = [] } = {}) {
  const deltas = [];
  const handle = provider.startTurn({ text, history, onDelta: (delta) => deltas.push(delta) });
  return { handle, deltas };
}

const expectCode = (code) => (error) => {
  assert.equal(error.name, 'AssistantProviderError');
  assert.equal(error.code, code);
  assert.equal(String(error.message).includes(API_KEY), false, '错误信息里不能出现 API Key');
  return true;
};

test('buildChatCompletionsUrl：补上 /chat/completions，末尾斜杠与已带路径的地址不重复拼接', () => {
  assert.equal(buildChatCompletionsUrl('https://llm.example.test/v1'), 'https://llm.example.test/v1/chat/completions');
  assert.equal(buildChatCompletionsUrl('https://llm.example.test/v1///'), 'https://llm.example.test/v1/chat/completions');
  assert.equal(buildChatCompletionsUrl('https://llm.example.test/v1/chat/completions'), 'https://llm.example.test/v1/chat/completions');
  assert.equal(buildChatCompletionsUrl('https://llm.example.test/v1/chat/completions/'), 'https://llm.example.test/v1/chat/completions');
  assert.equal(buildChatCompletionsUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080/chat/completions');
});

test('一轮对话：POST 流式请求，带鉴权头、模型与历史；回复逐段到达；不自带任何工具定义', async () => {
  const { provider, requests } = createHarness({
    respond: () => streamResponse([deltaLine('你'), deltaLine('好'), ': keep-alive\n\n', deltaLine('！'), sseLine('[DONE]')])
  });
  assert.equal(provider.kind, 'gateway');
  assert.equal(provider.keepsHistory, true);
  const history = [{ role: 'user', content: '上一问' }, { role: 'assistant', content: '上一答' }];
  const { handle, deltas } = start(provider, { text: '这一问', history });
  assert.deepEqual(await handle.promise, { cancelled: false });
  assert.deepEqual(deltas, ['你', '好', '！']);
  assert.equal(requests.length, 1);
  const { url, init } = requests[0];
  assert.equal(url, 'https://llm.example.test/v1/chat/completions');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, `Bearer ${API_KEY}`);
  assert.equal(init.headers['Content-Type'], 'application/json');
  const body = JSON.parse(init.body);
  assert.deepEqual(Object.keys(body).sort(), ['messages', 'model', 'stream'], '请求体只有模型、消息与流式开关');
  assert.deepEqual(body, { model: 'corp-gpt', stream: true, messages: [...history, { role: 'user', content: '这一问' }] });
  assert.equal(init.body.includes(API_KEY), false, 'Key 只在请求头里');
  assert.equal(init.signal.aborted, true, '读完后主动断开连接');
});

test('一个事件被切在两个分片之间、多字节字符被切开时仍能还原', async () => {
  const bytes = encoder.encode(deltaLine('汉字') + sseLine('[DONE]'));
  const cut = bytes.indexOf(0xe6) + 1; // 切在「汉」的第一个字节之后
  const { provider } = createHarness({
    respond: () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(bytes.slice(0, cut)); controller.enqueue(bytes.slice(cut)); controller.close(); }
    }), { status: 200 })
  });
  const { handle, deltas } = start(provider);
  await handle.promise;
  assert.deepEqual(deltas, ['汉字']);
});

test('收到 [DONE] 后不再读取后续内容；服务端没发 [DONE] 直接关流也算正常结束', async () => {
  const done = createHarness({ respond: () => streamResponse([deltaLine('甲'), sseLine('[DONE]'), deltaLine('不该出现')]) });
  const first = start(done.provider);
  assert.deepEqual(await first.handle.promise, { cancelled: false });
  assert.deepEqual(first.deltas, ['甲']);
  const closed = createHarness({ respond: () => streamResponse([deltaLine('乙')]) });
  const second = start(closed.provider);
  assert.deepEqual(await second.handle.promise, { cancelled: false });
  assert.deepEqual(second.deltas, ['乙']);
});

test('配置缺失时不发请求：分别提示缺接口地址、默认模型、API Key', () => {
  for (const [config, code] of [
    [{ ...CONFIG, baseUrl: '' }, 'GATEWAY_URL_REQUIRED'],
    [{ ...CONFIG, model: '' }, 'MODEL_REQUIRED'],
    [{ ...CONFIG, apiKey: '' }, 'API_KEY_REQUIRED']
  ]) {
    const { provider, requests } = createHarness({ config, respond: () => streamResponse([]) });
    assert.throws(() => start(provider), expectCode(code));
    assert.equal(requests.length, 0);
  }
});

test('HTTP 非 2xx：报状态码与服务端给的错误说明；说明过长时截断，非 JSON 正文不展示，都不含 API Key', async () => {
  const json = createHarness({
    respond: () => new Response(JSON.stringify({ error: { message: `model overloaded ${'x'.repeat(400)}` } }), { status: 503 })
  });
  await assert.rejects(start(json.provider).handle.promise, (error) => {
    expectCode('GATEWAY_HTTP')(error);
    assert.match(error.message, /^模型服务返回 503：model overloaded/);
    assert.equal(error.message.length <= 230, true);
    return true;
  });
  const html = createHarness({ respond: () => new Response('<html>Bad Gateway internal-host-10.0.0.8</html>', { status: 502 }) });
  await assert.rejects(start(html.provider).handle.promise, (error) => {
    expectCode('GATEWAY_HTTP')(error);
    assert.equal(error.message, '模型服务返回 502');
    return true;
  });
  const text = createHarness({ respond: () => new Response(JSON.stringify({ error: 'quota exceeded' }), { status: 429 }) });
  await assert.rejects(start(text.provider).handle.promise, (error) => error.message === '模型服务返回 429：quota exceeded');
});

test('流里返回错误对象、或一个字都没有：以错误结束', async () => {
  const failed = createHarness({ respond: () => streamResponse([deltaLine('半句'), sseLine({ error: { message: 'context length exceeded' } })]) });
  const turn = start(failed.provider);
  await assert.rejects(turn.handle.promise, (error) => expectCode('MODEL_ERROR')(error) && error.message === 'context length exceeded');
  assert.deepEqual(turn.deltas, ['半句']);
  const empty = createHarness({ respond: () => streamResponse([sseLine({ choices: [{ delta: {} }] }), sseLine({ choices: [{ delta: { content: '' } }] }), sseLine('[DONE]')]) });
  await assert.rejects(start(empty.provider).handle.promise, expectCode('EMPTY_REPLY'));
  const noBody = createHarness({ respond: () => new Response(null, { status: 200 }) });
  await assert.rejects(start(noBody.provider).handle.promise, expectCode('EMPTY_REPLY'));
});

test('服务端说明回复没写完（finish_reason 为 length / content_filter）：已出的字保留，以错误结束并说明原因；stop 照常结束', async () => {
  // release/v3.2.26 集成审查第 2 轮：此前只读 delta.content，长度上限截断的回复被当成正常答完
  const finish = (reason) => sseLine({ choices: [{ delta: {}, finish_reason: reason }] });
  const truncated = createHarness({ respond: () => streamResponse([deltaLine('前半'), finish('length'), sseLine('[DONE]')]) });
  const cut = start(truncated.provider);
  await assert.rejects(cut.handle.promise, (error) => expectCode('REPLY_TRUNCATED')(error) && /长度上限/.test(error.message));
  assert.deepEqual(cut.deltas, ['前半']);
  const filtered = createHarness({ respond: () => streamResponse([deltaLine('一句'), finish('content_filter'), sseLine('[DONE]')]) });
  await assert.rejects(start(filtered.provider).handle.promise, (error) => expectCode('REPLY_FILTERED')(error) && /没有写完/.test(error.message));
  const blocked = createHarness({ respond: () => streamResponse([finish('content_filter'), sseLine('[DONE]')]) });
  await assert.rejects(start(blocked.provider).handle.promise, (error) => expectCode('REPLY_FILTERED')(error) && /拦下/.test(error.message));
  const stopped = createHarness({ respond: () => streamResponse([deltaLine('完整'), finish('stop'), sseLine('[DONE]')]) });
  const normal = start(stopped.provider);
  assert.deepEqual(await normal.handle.promise, { cancelled: false });
  assert.deepEqual(normal.deltas, ['完整']);
});

test('流开头带 UTF-8 BOM：去掉后照常解析第一个事件；BOM 被切在两个分片之间也一样', async () => {
  // release/v3.2.26 集成审查第 2 轮：此前第一行以 BOM 开头，不以 data: 开头，第一段回复被整段跳过
  const whole = createHarness({ respond: () => streamResponse([`\uFEFF${deltaLine('不')}`, deltaLine('可以'), sseLine('[DONE]')]) });
  const first = start(whole.provider);
  assert.deepEqual(await first.handle.promise, { cancelled: false });
  assert.deepEqual(first.deltas, ['不', '可以']);
  const bytes = encoder.encode(`\uFEFF${deltaLine('只有一段')}${sseLine('[DONE]')}`);
  const split = createHarness({
    respond: () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(bytes.slice(0, 2)); controller.enqueue(bytes.slice(2)); controller.close(); }
    }), { status: 200 })
  });
  const second = start(split.provider);
  assert.deepEqual(await second.handle.promise, { cancelled: false });
  assert.deepEqual(second.deltas, ['只有一段']);
});

test('连不上服务：给通用提示，不带底层错误文本', async () => {
  const provider = createOpenAiGatewayProvider({
    getConfig: () => CONFIG,
    fetchImpl: async () => { throw new TypeError(`fetch failed: getaddrinfo ENOTFOUND llm.example.test (Bearer ${API_KEY})`); }
  });
  await assert.rejects(start(provider).handle.promise, (error) => expectCode('GATEWAY_UNREACHABLE')(error) && error.message === '无法连接模型服务，请检查接口地址和网络');
});

test('停止：中止请求并以 cancelled 结束，已出的字保留、之后的字不再推送', async () => {
  let signal = null;
  const { provider } = createHarness({
    respond: (init) => { signal = init.signal; return streamResponse([deltaLine('已出')], { hang: true, signal: init.signal }); }
  });
  const { handle, deltas } = start(provider);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(deltas, ['已出']);
  handle.cancel();
  assert.deepEqual(await handle.promise, { cancelled: true });
  assert.equal(signal.aborted, true);
  // 请求还没返回就停止
  let release;
  const pending = createOpenAiGatewayProvider({
    getConfig: () => CONFIG,
    fetchImpl: (_url, init) => new Promise((resolve, reject) => {
      release = resolve;
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    })
  });
  const early = start(pending);
  early.handle.cancel();
  assert.deepEqual(await early.handle.promise, { cancelled: true });
  assert.equal(typeof release, 'function');
});

test('超时：中止请求并提示模型长时间没有回复', async () => {
  const { provider } = createHarness({
    turnTimeoutMs: 60,
    respond: (init) => streamResponse([deltaLine('慢')], { hang: true, signal: init.signal })
  });
  const { handle, deltas } = start(provider);
  // 超时计时器按设计 unref（不拖住应用退出），挂起的流也不占事件循环：测试期间另挂一个计时器，
  //   否则事件循环可能先空（Windows CI 上出现过），测试框架会把本条及之后的用例都取消。
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await assert.rejects(handle.promise, expectCode('TIMEOUT'));
  } finally {
    clearInterval(keepAlive);
  }
  assert.deepEqual(deltas, ['慢']);
});

test('鉴权失败（401 / 403）用固定提示，不展示服务端原文——即使它回显了提交的 Key', async () => {
  for (const status of [401, 403]) {
    const { provider } = createHarness({
      respond: () => new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${API_KEY}` } }), { status })
    });
    await assert.rejects(start(provider).handle.promise, (error) => {
      expectCode('GATEWAY_AUTH')(error);
      assert.equal(error.message, `模型服务拒绝了请求（${status}），请检查 API Key 是否正确、是否有权使用该模型`);
      return true;
    });
  }
});

test('其他错误里回显的 Key 在显示前抹掉：HTTP 错误说明与流内错误都一样', async () => {
  const http = createHarness({
    respond: () => new Response(JSON.stringify({ error: { message: `bad request, token=${API_KEY} rejected (${API_KEY})` } }), { status: 400 })
  });
  await assert.rejects(start(http.provider).handle.promise, (error) => {
    expectCode('GATEWAY_HTTP')(error);
    assert.equal(error.message, '模型服务返回 400：bad request, token=*** rejected (***)');
    return true;
  });
  const stream = createHarness({
    respond: () => streamResponse([sseLine({ error: { message: `quota exceeded for key ${API_KEY}` } })])
  });
  await assert.rejects(start(stream.provider).handle.promise, (error) => {
    expectCode('MODEL_ERROR')(error);
    assert.equal(error.message, 'quota exceeded for key ***');
    return true;
  });
});

test('错误正文最多读 2048 字节就停止并放弃剩余内容：很大或一直不结束的错误页不会被读完', async () => {
  let pulled = 0;
  let cancelled = false;
  const endless = new ReadableStream({
    pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(1024).fill(0x61)); },
    cancel() { cancelled = true; }
  }, { highWaterMark: 0 });
  const { provider } = createHarness({ respond: () => new Response(endless, { status: 500 }) });
  await assert.rejects(start(provider).handle.promise, (error) => expectCode('GATEWAY_HTTP')(error) && error.message === '模型服务返回 500');
  assert.equal(cancelled, true, '剩余正文被放弃');
  assert.equal(pulled <= 4, true, `只读到上限为止，实际读了 ${pulled} 块`);
});

test('不跟随跳转；接口地址不是 https 且不是本机地址时不发请求', async () => {
  const redirect = createHarness({ respond: () => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example.test/v1/chat/completions' } }) });
  await assert.rejects(start(redirect.provider).handle.promise, (error) => expectCode('GATEWAY_HTTP')(error) && error.message === '模型服务返回 307');
  assert.equal(redirect.requests.length, 1);
  assert.equal(redirect.requests[0].init.redirect, 'manual');
  const insecure = createHarness({ config: { ...CONFIG, baseUrl: 'http://llm.corp.example/v1' }, respond: () => streamResponse([]) });
  assert.throws(() => start(insecure.provider), expectCode('GATEWAY_URL_INSECURE'));
  assert.equal(insecure.requests.length, 0);
  const loopback = createHarness({ config: { ...CONFIG, baseUrl: 'http://127.0.0.1:8080/v1' }, respond: () => streamResponse([deltaLine('好'), sseLine('[DONE]')]) });
  assert.deepEqual(await start(loopback.provider).handle.promise, { cancelled: false });
});

test('服务端一直发 data 行却不发事件分隔：到上限即终止请求并报流格式错误，不读到超时', async () => {
  let pulled = 0;
  let cancelled = false;
  const line = new TextEncoder().encode('data: ' + 'x'.repeat(64 * 1024 - 7) + '\n');
  const endless = new ReadableStream({
    pull(controller) { pulled += 1; controller.enqueue(line); },
    cancel() { cancelled = true; }
  }, { highWaterMark: 0 });
  const { provider } = createHarness({ respond: () => new Response(endless, { status: 200 }) });
  const turn = start(provider);
  await assert.rejects(turn.handle.promise, expectCode('STREAM_FORMAT'));
  assert.deepEqual(turn.deltas, []);
  assert.equal(pulled <= 20, true, `约 1 MiB 后停止读取，实际读了 ${pulled} 块`);
  assert.equal(cancelled, true, '请求已终止');
});

test('最后一行没有换行符且超过事件上限：不把截断的回复当成功，报流格式错误', async () => {
  const good = 'data: ' + JSON.stringify({ choices: [{ delta: { content: '前半句' } }] }) + '\n\n';
  const tail = 'data: ' + 'x'.repeat(1024 * 1024 + 16);
  const { provider } = createHarness({ respond: () => new Response(good + tail, { status: 200 }) });
  const turn = start(provider);
  await assert.rejects(turn.handle.promise, expectCode('STREAM_FORMAT'));
});
