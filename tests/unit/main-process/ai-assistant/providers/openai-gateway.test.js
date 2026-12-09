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
    respond: () => new Response(JSON.stringify({ error: { message: `invalid api key ${'x'.repeat(400)}` } }), { status: 401 })
  });
  await assert.rejects(start(json.provider).handle.promise, (error) => {
    expectCode('GATEWAY_HTTP')(error);
    assert.match(error.message, /^模型服务返回 401：invalid api key/);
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
  await assert.rejects(handle.promise, expectCode('TIMEOUT'));
  assert.deepEqual(deltas, ['慢']);
});
