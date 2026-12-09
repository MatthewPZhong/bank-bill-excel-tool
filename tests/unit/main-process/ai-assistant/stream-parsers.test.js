'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createLineSplitter,
  createNdjsonParser,
  createSseParser,
  createWorkbuddyStreamInterpreter,
  textFromContentBlocks
} = require('../../../../src/main-process/ai-assistant/stream-parsers');

function collectLines() {
  const lines = [];
  const splitter = createLineSplitter((line) => lines.push(line));
  return { lines, splitter };
}

// 把一段字节按固定大小切成多个分片
function chunked(buffer, size) {
  const chunks = [];
  for (let offset = 0; offset < buffer.length; offset += size) chunks.push(buffer.subarray(offset, offset + size));
  return chunks;
}

function createInterpreter() {
  const deltas = [];
  const sessionIds = [];
  const interpreter = createWorkbuddyStreamInterpreter({
    onDelta: (text) => deltas.push(text),
    onSessionId: (id) => sessionIds.push(id)
  });
  return { deltas, interpreter, sessionIds };
}

const textDelta = (text, extra = {}) => ({
  type: 'stream_event',
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  ...extra
});
const assistantMessage = (content) => ({ type: 'assistant', message: { role: 'assistant', content } });

function createSse() {
  const events = [];
  const parser = createSseParser({
    onDelta: (text) => events.push(['delta', text]),
    onDone: () => events.push(['done']),
    onError: (message) => events.push(['error', message])
  });
  return { events, parser };
}

const sseDelta = (content) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`;

// ---------- 行分割器 ----------

test('行分割器：一个分片里的多行逐行给出，不含换行符', () => {
  const { lines, splitter } = collectLines();
  splitter.push('first\nsecond\nthird\n');
  assert.deepEqual(lines, ['first', 'second', 'third']);
});

test('行分割器：一行跨多个分片时拼成完整一行', () => {
  const { lines, splitter } = collectLines();
  splitter.push('fir');
  assert.deepEqual(lines, []);
  splitter.push('st\nsec');
  assert.deepEqual(lines, ['first']);
  splitter.push('');
  splitter.push('ond');
  splitter.push('\n');
  assert.deepEqual(lines, ['first', 'second']);
});

test('行分割器：\\r\\n 结尾去掉 \\r，\\r\\n 被切在两个分片之间也一样', () => {
  const { lines, splitter } = collectLines();
  splitter.push('one\r\ntwo\r');
  splitter.push('\nthree\r\n');
  assert.deepEqual(lines, ['one', 'two', 'three']);
});

test('行分割器：行中间的 \\r 保留，只去行尾的一个', () => {
  const { lines, splitter } = collectLines();
  splitter.push('a\rb\r\n');
  assert.deepEqual(lines, ['a\rb']);
});

test('行分割器：空行也给出（SSE 靠空行分隔事件）', () => {
  const { lines, splitter } = collectLines();
  splitter.push('a\n\nb\r\n\r\n');
  assert.deepEqual(lines, ['a', '', 'b', '']);
});

test('行分割器：多字节 UTF-8 字符被切在两个分片之间不产生乱码', () => {
  const text = '你好，世界🙂\n第二行：余额 ¥100\n';
  const bytes = Buffer.from(text, 'utf8');
  for (const size of [1, 2, 3, 4, 5, 7]) {
    const { lines, splitter } = collectLines();
    for (const chunk of chunked(bytes, size)) splitter.push(chunk);
    assert.deepEqual(lines, ['你好，世界🙂', '第二行：余额 ¥100'], `分片大小 ${size}`);
    assert.equal(lines.join('').includes('�'), false);
  }
});

test('行分割器：末尾没有换行的内容在 flush 时给出，且只给一次', () => {
  const { lines, splitter } = collectLines();
  splitter.push('done\ntail 尾巴');
  assert.deepEqual(lines, ['done']);
  splitter.flush();
  assert.deepEqual(lines, ['done', 'tail 尾巴']);
  splitter.flush();
  assert.deepEqual(lines, ['done', 'tail 尾巴']);
});

test('行分割器：没有残留内容时 flush 不产生多余的行', () => {
  const { lines, splitter } = collectLines();
  splitter.flush();
  splitter.push('a\n');
  splitter.flush();
  assert.deepEqual(lines, ['a']);
});

test('行分割器：flush 之后还能继续使用', () => {
  const { lines, splitter } = collectLines();
  splitter.push('a');
  splitter.flush();
  splitter.push('b\n');
  assert.deepEqual(lines, ['a', 'b']);
});

test('行分割器：字符串分片与 Buffer 分片可混用', () => {
  const { lines, splitter } = collectLines();
  splitter.push('数');
  splitter.push(Buffer.from('据\n', 'utf8'));
  assert.deepEqual(lines, ['数据']);
});

test('行分割器：Uint8Array 分片（fetch 的 response.body 给的就是它）按字节处理', () => {
  const { lines, splitter } = collectLines();
  splitter.push(new TextEncoder().encode('data: 你好\n'));
  assert.deepEqual(lines, ['data: 你好']);
});

test('行分割器：超过 4 MiB 的单行整行丢弃，后面的行不受影响', () => {
  const { lines, splitter } = collectLines();
  splitter.push('before\n');
  const big = Buffer.alloc(1024 * 1024, 0x61);
  for (let index = 0; index < 5; index += 1) splitter.push(big);
  splitter.push('still the long line\nafter\n');
  assert.deepEqual(lines, ['before', 'after']);
});

test('行分割器：超长内容停在末尾没有换行时，flush 也不给出', () => {
  const { lines, splitter } = collectLines();
  splitter.push(Buffer.alloc(4 * 1024 * 1024 + 1, 0x61));
  splitter.flush();
  assert.deepEqual(lines, []);
  splitter.push('ok\n');
  assert.deepEqual(lines, ['ok']);
});

test('行分割器：正好 4 MiB 的行仍然保留', () => {
  const { lines, splitter } = collectLines();
  splitter.push(Buffer.alloc(4 * 1024 * 1024, 0x61));
  splitter.push('\n');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].length, 4 * 1024 * 1024);
});

// ---------- NDJSON ----------

test('NDJSON：每行一个对象，跨分片与末尾无换行都能解析', () => {
  const messages = [];
  const parser = createNdjsonParser((message) => messages.push(message));
  const payload = Buffer.from('{"type":"a","text":"你好"}\r\n{"type":"b"}\n{"type":"c"}', 'utf8');
  for (const chunk of chunked(payload, 5)) parser.push(chunk);
  assert.deepEqual(messages, [{ type: 'a', text: '你好' }, { type: 'b' }]);
  parser.flush();
  assert.deepEqual(messages, [{ type: 'a', text: '你好' }, { type: 'b' }, { type: 'c' }]);
});

test('NDJSON：非 JSON 行、残缺 JSON、非对象值都跳过，不抛错，也不影响后面的行', () => {
  const messages = [];
  const parser = createNdjsonParser((message) => messages.push(message));
  assert.doesNotThrow(() => {
    parser.push([
      'Loading configuration...',
      '',
      '   ',
      '{"type":"broken",',
      '{not json}',
      '[1,2,3]',
      '"just a string"',
      '42',
      'null',
      '\u001b[33mwarning\u001b[0m deprecated flag',
      '  {"type":"ok","n":1}  ',
      '{"type":"ok","n":2}'
    ].join('\n'));
    parser.flush();
  });
  assert.deepEqual(messages, [{ type: 'ok', n: 1 }, { type: 'ok', n: 2 }]);
});

// ---------- WorkBuddy 流解释器 ----------

test('textFromContentBlocks：只取 text 块并按顺序拼接，其余类型忽略', () => {
  assert.equal(textFromContentBlocks('plain'), 'plain');
  assert.equal(textFromContentBlocks([
    { type: 'thinking', thinking: '内部推理' },
    { type: 'text', text: '你好' },
    { type: 'tool_use', name: 'Bash', input: { command: 'ls' } },
    null,
    { type: 'text', text: 123 },
    { type: 'text', text: '，世界' }
  ]), '你好，世界');
  for (const value of [null, undefined, 42, {}, []]) assert.equal(textFromContentBlocks(value), '');
});

test('WorkBuddy 流：init 消息里的 session_id 只回报一次', () => {
  const { interpreter, sessionIds } = createInterpreter();
  interpreter.handle({ type: 'system', subtype: 'init', session_id: 'sess-001' });
  interpreter.handle(textDelta('你', { session_id: 'sess-001' }));
  interpreter.handle({ type: 'result', subtype: 'success', is_error: false, result: '你', session_id: 'sess-002' });
  assert.deepEqual(sessionIds, ['sess-001']);
  assert.equal(interpreter.summary().sessionId, 'sess-001');
});

test('WorkBuddy 流：init 没带 session_id 时，取后面第一条带 session_id 的消息', () => {
  const { interpreter, sessionIds } = createInterpreter();
  interpreter.handle({ type: 'system', subtype: 'init' });
  interpreter.handle({ type: 'system', subtype: 'status', session_id: '' });
  interpreter.handle({ type: 'system', subtype: 'status', session_id: 12345 });
  assert.deepEqual(sessionIds, []);
  interpreter.handle({ type: 'result', subtype: 'success', result: 'ok', session_id: 'sess-late' });
  assert.deepEqual(sessionIds, ['sess-late']);
});

test('WorkBuddy 流：不传 onSessionId 也能工作', () => {
  const deltas = [];
  const interpreter = createWorkbuddyStreamInterpreter({ onDelta: (text) => deltas.push(text) });
  assert.doesNotThrow(() => interpreter.handle({ type: 'system', subtype: 'init', session_id: 'sess-001' }));
  assert.equal(interpreter.summary().sessionId, 'sess-001');
});

test('WorkBuddy 流：流式增量事件按到达顺序逐段输出', () => {
  const { deltas, interpreter } = createInterpreter();
  interpreter.handle({ type: 'system', subtype: 'init', session_id: 's' });
  interpreter.handle({ type: 'stream_event', event: { type: 'message_start' } });
  interpreter.handle({ type: 'stream_event', event: { type: 'content_block_start', index: 0 } });
  for (const piece of ['你', '好', '，世界']) interpreter.handle(textDelta(piece));
  interpreter.handle({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
  assert.deepEqual(deltas, ['你', '好', '，世界']);
  assert.deepEqual(interpreter.summary(), { emittedAny: true, errorMessage: '', sawResult: false, sessionId: 's' });
});

test('WorkBuddy 流：思考、工具入参等非文字增量与空增量不输出', () => {
  const { deltas, interpreter } = createInterpreter();
  interpreter.handle({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '内部推理' } } });
  interpreter.handle({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"a"' } } });
  interpreter.handle(textDelta(''));
  interpreter.handle(textDelta(null));
  interpreter.handle({ type: 'stream_event' });
  interpreter.handle({ type: 'stream_event', event: { type: 'content_block_delta' } });
  assert.deepEqual(deltas, []);
  assert.equal(interpreter.summary().emittedAny, false);
});

test('WorkBuddy 流：同一段文字先以增量到达，后面整条 assistant 消息与最终 result 都不再重复输出', () => {
  const { deltas, interpreter } = createInterpreter();
  interpreter.handle({ type: 'system', subtype: 'init', session_id: 's' });
  interpreter.handle(textDelta('你好'));
  interpreter.handle(textDelta('，世界'));
  interpreter.handle(assistantMessage([{ type: 'text', text: '你好，世界' }]));
  interpreter.handle({ type: 'result', subtype: 'success', is_error: false, result: '你好，世界' });
  assert.deepEqual(deltas, ['你好', '，世界']);
  assert.equal(deltas.join(''), '你好，世界');
  assert.equal(interpreter.summary().sawResult, true);
});

test('WorkBuddy 流：没有增量事件时退回整条 assistant 消息，result 不再重复', () => {
  const { deltas, interpreter } = createInterpreter();
  interpreter.handle({ type: 'system', subtype: 'init', session_id: 's' });
  interpreter.handle(assistantMessage([{ type: 'thinking', thinking: '…' }, { type: 'text', text: '你好，' }, { type: 'text', text: '世界' }]));
  interpreter.handle({ type: 'result', subtype: 'success', is_error: false, result: '你好，世界' });
  assert.deepEqual(deltas, ['你好，世界']);
});

test('WorkBuddy 流：assistant 消息的 content 是字符串时同样可用', () => {
  const { deltas, interpreter } = createInterpreter();
  interpreter.handle(assistantMessage('纯字符串回复'));
  assert.deepEqual(deltas, ['纯字符串回复']);
});

test('WorkBuddy 流：增量与整条消息都没有时退回最终 result 的文本', () => {
  const { deltas, interpreter } = createInterpreter();
  interpreter.handle({ type: 'system', subtype: 'init', session_id: 's' });
  interpreter.handle({ type: 'result', subtype: 'success', is_error: false, result: '只有最终结果' });
  assert.deepEqual(deltas, ['只有最终结果']);
  assert.deepEqual(interpreter.summary(), { emittedAny: true, errorMessage: '', sawResult: true, sessionId: 's' });
});

test('WorkBuddy 流：只含思考块的 assistant 消息不算已输出，后面仍可退回 result', () => {
  const { deltas, interpreter } = createInterpreter();
  interpreter.handle(assistantMessage([{ type: 'thinking', thinking: '…' }]));
  assert.equal(interpreter.summary().emittedAny, false);
  interpreter.handle({ type: 'result', subtype: 'success', result: '答案' });
  assert.deepEqual(deltas, ['答案']);
});

test('WorkBuddy 流：先有一条逐字推送的消息，后一条没有增量的 assistant 消息仍会输出', () => {
  const { deltas, interpreter } = createInterpreter();
  interpreter.handle(textDelta('第一段'));
  interpreter.handle(assistantMessage([{ type: 'text', text: '第一段' }]));
  interpreter.handle(assistantMessage([{ type: 'text', text: '第二段' }]));
  assert.deepEqual(deltas, ['第一段', '第二段']);
});

test('WorkBuddy 流：成功但没有任何文字时 emittedAny 为 false', () => {
  const { deltas, interpreter } = createInterpreter();
  interpreter.handle({ type: 'system', subtype: 'init', session_id: 's' });
  interpreter.handle({ type: 'result', subtype: 'success', is_error: false, result: '' });
  assert.deepEqual(deltas, []);
  assert.deepEqual(interpreter.summary(), { emittedAny: false, errorMessage: '', sawResult: true, sessionId: 's' });
});

test('WorkBuddy 流：错误结果记为 errorMessage，不当作回复输出', () => {
  const cases = [
    [{ type: 'result', subtype: 'success', is_error: true, result: '  额度不足  ' }, '额度不足'],
    [{ type: 'result', subtype: 'error_during_execution', result: 'No conversation found with session ID: abc' }, 'No conversation found with session ID: abc'],
    [{ type: 'result', subtype: 'error_max_turns', is_error: false }, '模型服务返回了错误'],
    [{ type: 'result', is_error: true, result: '', error: ' upstream timeout ' }, 'upstream timeout'],
    [{ type: 'result', is_error: true, result: { nested: true } }, '模型服务返回了错误']
  ];
  for (const [message, expected] of cases) {
    const { deltas, interpreter } = createInterpreter();
    interpreter.handle(message);
    assert.deepEqual(deltas, [], JSON.stringify(message));
    assert.equal(interpreter.summary().errorMessage, expected);
    assert.equal(interpreter.summary().sawResult, true);
    assert.equal(interpreter.summary().emittedAny, false);
  }
});

test('WorkBuddy 流：已输出部分文字后才报错，错误仍被记录', () => {
  const { deltas, interpreter } = createInterpreter();
  interpreter.handle(textDelta('半句'));
  interpreter.handle({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '连接中断' });
  assert.deepEqual(deltas, ['半句']);
  assert.deepEqual(interpreter.summary(), { emittedAny: true, errorMessage: '连接中断', sawResult: true, sessionId: '' });
});

test('WorkBuddy 流：不认识的消息类型忽略，不抛错', () => {
  const { deltas, interpreter } = createInterpreter();
  assert.doesNotThrow(() => {
    interpreter.handle({});
    interpreter.handle({ type: 'user', message: { content: [{ type: 'text', text: '用户输入不应回显' }] } });
    interpreter.handle({ type: 'system', subtype: 'compact_boundary' });
    interpreter.handle({ type: 'assistant' });
    interpreter.handle({ type: 'assistant', message: {} });
    interpreter.handle({ type: 'tool_result', content: 'x' });
  });
  assert.deepEqual(deltas, []);
});

test('WorkBuddy 流：NDJSON 解析与解释器串起来，分片落在任意字节上结果一致', () => {
  const stream = Buffer.from([
    'codebuddy 1.2.3',
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-串联' }),
    JSON.stringify(textDelta('对账')),
    JSON.stringify(textDelta('完成 ✅')),
    JSON.stringify(assistantMessage([{ type: 'text', text: '对账完成 ✅' }])),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '对账完成 ✅' })
  ].join('\n'), 'utf8');
  for (const size of [1, 3, 16, stream.length]) {
    const { deltas, interpreter, sessionIds } = createInterpreter();
    const parser = createNdjsonParser((message) => interpreter.handle(message));
    for (const chunk of chunked(stream, size)) parser.push(chunk);
    parser.flush();
    assert.deepEqual(deltas, ['对账', '完成 ✅'], `分片大小 ${size}`);
    assert.deepEqual(sessionIds, ['sess-串联']);
    assert.equal(interpreter.summary().sawResult, true);
  }
});

// ---------- SSE ----------

test('SSE：每个 data 事件的 delta.content 依次输出', () => {
  const { events, parser } = createSse();
  parser.push(sseDelta('你'));
  parser.push(sseDelta('好') + sseDelta('，世界'));
  assert.deepEqual(events, [['delta', '你'], ['delta', '好'], ['delta', '，世界']]);
  assert.equal(parser.isDone(), false);
});

test('SSE：data 行被切成任意分片（含多字节字符中间）结果一致', () => {
  const stream = Buffer.from(`${sseDelta('余额 ¥100')}${sseDelta('已核对🙂')}data: [DONE]\n\n`, 'utf8');
  for (const size of [1, 2, 3, 5, 11, stream.length]) {
    const { events, parser } = createSse();
    for (const chunk of chunked(stream, size)) parser.push(chunk);
    assert.deepEqual(events, [['delta', '余额 ¥100'], ['delta', '已核对🙂'], ['done']], `分片大小 ${size}`);
  }
});

test('SSE：\\r\\n 换行同样按事件分隔', () => {
  const { events, parser } = createSse();
  parser.push('data: {"choices":[{"delta":{"content":"a"}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"b"}}]}\r\n\r\ndata: [DONE]\r\n\r\n');
  assert.deepEqual(events, [['delta', 'a'], ['delta', 'b'], ['done']]);
});

test('SSE：[DONE] 触发一次 onDone，之后的事件全部忽略', () => {
  const { events, parser } = createSse();
  parser.push(sseDelta('a'));
  assert.equal(parser.isDone(), false);
  parser.push('data: [DONE]\n\n');
  assert.equal(parser.isDone(), true);
  parser.push(sseDelta('不应出现'));
  parser.push('data: [DONE]\n\n');
  parser.push('data: {"error":{"message":"不应出现"}}\n\n');
  parser.flush();
  assert.deepEqual(events, [['delta', 'a'], ['done']]);
});

test('SSE：data: 后面有没有空格都可以；只去掉一个前导空格', () => {
  const { events, parser } = createSse();
  parser.push('data:{"choices":[{"delta":{"content":"a"}}]}\n\n');
  parser.push('data:   {"choices":[{"delta":{"content":"b"}}]}\n\n');
  parser.push('data:[DONE]\n\n');
  assert.deepEqual(events, [['delta', 'a'], ['delta', 'b'], ['done']]);
});

test('SSE：注释行、event / id / retry 行与多余的空行都忽略', () => {
  const { events, parser } = createSse();
  parser.push([
    ': keep-alive',
    '',
    '',
    'event: message',
    'id: 42',
    'retry: 3000',
    ': OPENROUTER PROCESSING',
    'data: {"choices":[{"delta":{"content":"a"}}]}',
    '',
    '',
    ': ping',
    '',
    'data: [DONE]',
    '',
    ''
  ].join('\n'));
  assert.deepEqual(events, [['delta', 'a'], ['done']]);
});

test('SSE：一个事件的多行 data 合并后再解析', () => {
  const { events, parser } = createSse();
  parser.push('data: {"choices":[{"delta":\ndata: {"content":"拼起来"}}]}\n\n');
  assert.deepEqual(events, [['delta', '拼起来']]);
});

test('SSE：delta.content 为空串、null、缺失或不是字符串时不输出', () => {
  const { events, parser } = createSse();
  const chunks = [
    { choices: [{ delta: { role: 'assistant' } }] },
    { choices: [{ delta: { role: 'assistant', content: '' } }] },
    { choices: [{ delta: { content: null } }] },
    { choices: [{ delta: { content: 42 } }] },
    { choices: [{ delta: { content: ['a'] } }] },
    { choices: [{ delta: {} }] },
    { choices: [{ delta: null, finish_reason: 'stop' }] },
    { choices: [{ finish_reason: 'stop' }] },
    { choices: [] },
    { choices: 'oops' },
    { id: 'chatcmpl-1', usage: { total_tokens: 3 } },
    { choices: [{ delta: { reasoning_content: '推理内容不展示' } }] }
  ];
  assert.doesNotThrow(() => {
    for (const chunk of chunks) parser.push(`data: ${JSON.stringify(chunk)}\n\n`);
  });
  assert.deepEqual(events, []);
  parser.push(sseDelta('正文'));
  assert.deepEqual(events, [['delta', '正文']]);
});

test('SSE：只取第一个 choice 的内容', () => {
  const { events, parser } = createSse();
  parser.push(`data: ${JSON.stringify({ choices: [{ delta: { content: 'A' } }, { delta: { content: 'B' } }] })}\n\n`);
  assert.deepEqual(events, [['delta', 'A']]);
});

test('SSE：错误对象交给 onError，不当作回复输出', () => {
  const cases = [
    ['{"error":{"message":"Rate limit exceeded","type":"rate_limit_error"}}', 'Rate limit exceeded'],
    ['{"error":"upstream unavailable"}', 'upstream unavailable'],
    ['{"error":{"code":500}}', '模型服务返回了错误'],
    ['{"error":{"message":"bad"},"choices":[{"delta":{"content":"不应输出"}}]}', 'bad']
  ];
  for (const [data, expected] of cases) {
    const { events, parser } = createSse();
    parser.push(`data: ${data}\n\n`);
    assert.deepEqual(events, [['error', expected]], data);
    assert.equal(parser.isDone(), false);
  }
});

test('SSE：不是 JSON 的 data、非对象 JSON 都跳过，不抛错', () => {
  const { events, parser } = createSse();
  assert.doesNotThrow(() => {
    parser.push('data: not json\n\n');
    parser.push('data: {"choices":[{"delta":\n\n');
    parser.push('data: 42\n\ndata: null\n\ndata: "text"\n\n');
    parser.push('<html><body>502 Bad Gateway</body></html>\n\n');
  });
  assert.deepEqual(events, []);
  parser.push(sseDelta('ok'));
  assert.deepEqual(events, [['delta', 'ok']]);
});

test('SSE：流在最后一个事件后没有空行就结束时，flush 把它交付', () => {
  const tail = createSse();
  tail.parser.push('data: {"choices":[{"delta":{"content":"尾巴"}}]}');
  assert.deepEqual(tail.events, []);
  tail.parser.flush();
  assert.deepEqual(tail.events, [['delta', '尾巴']]);

  const done = createSse();
  done.parser.push(`${sseDelta('a')}data: [DONE]`);
  assert.equal(done.parser.isDone(), false);
  done.parser.flush();
  assert.deepEqual(done.events, [['delta', 'a'], ['done']]);
  assert.equal(done.parser.isDone(), true);
});

test('SSE：只去掉整条流最前面的一个 BOM；后面行首的 BOM 不去掉', () => {
  const { events, parser } = createSse();
  parser.push(`\uFEFF${sseDelta('甲')}`);
  parser.push(`\uFEFF${sseDelta('乙')}`);
  parser.flush();
  assert.deepEqual(events, [['delta', '甲']]);
});

test('SSE：finishReason 取最后一个非空的 finish_reason，没有时为空串', () => {
  const { parser } = createSse();
  assert.equal(parser.finishReason(), '');
  parser.push(sseDelta('甲'));
  parser.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: null }] })}\n\n`);
  assert.equal(parser.finishReason(), '');
  parser.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\n`);
  assert.equal(parser.finishReason(), 'length');
});

test('SSE：不传 onDone / onError 也不抛错', () => {
  const deltas = [];
  const parser = createSseParser({ onDelta: (text) => deltas.push(text) });
  assert.doesNotThrow(() => {
    parser.push('data: {"error":{"message":"x"}}\n\n');
    parser.push(sseDelta('a'));
    parser.push('data: [DONE]\n\n');
    parser.flush();
  });
  assert.deepEqual(deltas, ['a']);
  assert.equal(parser.isDone(), true);
});

test('createSseParser：单个事件的 data 行累计超过上限（字节或行数）时放弃整个流并标记，不继续攒', () => {
  const { MAX_SSE_EVENT_BYTES, MAX_SSE_EVENT_LINES } = require('../../../../src/main-process/ai-assistant/stream-parsers');
  for (const [line, count] of [['data: ' + 'x'.repeat(64 * 1024) + '\n', Math.ceil(MAX_SSE_EVENT_BYTES / (64 * 1024)) + 1], ['data: y\n', MAX_SSE_EVENT_LINES + 1]]) {
    const deltas = [];
    const parser = createSseParser({ onDelta: (text) => deltas.push(text) });
    let pushed = 0;
    while (pushed < count && !parser.isOverflowed()) { parser.push(line); pushed += 1; }
    assert.equal(parser.isOverflowed(), true);
    assert.equal(pushed, count, '恰在越过上限的那一行标记');
    // 之后的内容（包括合法事件）都不再处理
    parser.push('\n' + 'data: ' + JSON.stringify({ choices: [{ delta: { content: '不该出现' } }] }) + '\n\n');
    parser.flush();
    assert.deepEqual(deltas, []);
  }
  // 正常的多行事件不受影响；每个事件结束后重新计数
  const deltas = [];
  const parser = createSseParser({ onDelta: (text) => deltas.push(text) });
  for (let index = 0; index < MAX_SSE_EVENT_LINES + 50; index += 1) parser.push('data: ' + JSON.stringify({ choices: [{ delta: { content: '字' } }] }) + '\n\n');
  assert.equal(parser.isOverflowed(), false);
  assert.equal(deltas.length, MAX_SSE_EVENT_LINES + 50);
});

test('WorkBuddy 流：之后的消息带着另一个会话 ID 时先通知冲突（早于该消息的正文）；同一个 ID 不算，首个 ID 仍只回报一次', () => {
  const order = [];
  const interpreter = createWorkbuddyStreamInterpreter({
    onDelta: (text) => order.push(['delta', text]),
    onSessionId: (id) => order.push(['session', id]),
    onSessionConflict: (id) => order.push(['conflict', id])
  });
  interpreter.handle({ type: 'system', subtype: 'init', session_id: 'sess-a' });
  interpreter.handle({ type: 'stream_event', session_id: 'sess-a', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '甲' } } });
  interpreter.handle({ type: 'assistant', session_id: 'sess-b', message: { content: [{ type: 'text', text: '乙的正文' }] } });
  assert.deepEqual(order.slice(0, 3), [['session', 'sess-a'], ['delta', '甲'], ['conflict', 'sess-b']]);
  assert.equal(interpreter.summary().sessionId, 'sess-a');
  // 不传回调也不出错
  const quiet = createWorkbuddyStreamInterpreter({ onDelta: () => {} });
  quiet.handle({ type: 'system', subtype: 'init', session_id: 'sess-a' });
  quiet.handle({ type: 'result', session_id: 'sess-b', result: 'x' });
});

test('createSseParser：事件上限按 UTF-8 字节计（中文每字 3 字节）；单行超过行长上限同样算整个流溢出', () => {
  const { MAX_SSE_EVENT_BYTES } = require('../../../../src/main-process/ai-assistant/stream-parsers');
  // 字符数不到上限、字节数超过
  const chinese = createSseParser({ onDelta: () => {} });
  const line = 'data: ' + '字'.repeat(32 * 1024) + '\n';
  const lines = Math.ceil(MAX_SSE_EVENT_BYTES / (32 * 1024 * 3)) + 1;
  for (let index = 0; index < lines; index += 1) chinese.push(line);
  assert.equal(lines * 32 * 1024 < MAX_SSE_EVENT_BYTES, true, '按字符数算并没有超');
  assert.equal(chinese.isOverflowed(), true);
  // 一行 5 MiB：被行分割丢弃，不能当作什么都没发生
  const deltas = [];
  const huge = createSseParser({ onDelta: (text) => deltas.push(text) });
  const chunk = Buffer.alloc(1024 * 1024, 0x78);
  huge.push('data: ');
  for (let index = 0; index < 5 && !huge.isOverflowed(); index += 1) huge.push(chunk);
  assert.equal(huge.isOverflowed(), true);
  huge.push('\n\ndata: ' + JSON.stringify({ choices: [{ delta: { content: '后面的' } }] }) + '\n\n');
  huge.flush();
  assert.deepEqual(deltas, []);
});

// ---- 以下为 Codex 第 5 轮审查后补的回归用例 ----

test('createSseParser：只用回车、只用换行、回车换行三种分行都识别；回车与换行分在两个分片里时不多出空行', () => {
  const event = (text) => 'data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] });
  for (const [name, eol] of [['CR', '\r'], ['LF', '\n'], ['CRLF', '\r\n']]) {
    const deltas = [];
    const parser = createSseParser({ onDelta: (text) => deltas.push(text) });
    parser.push(event('甲') + eol + eol + event('乙') + eol + eol + 'data: [DONE]' + eol + eol);
    assert.deepEqual(deltas, ['甲', '乙'], name);
    assert.equal(parser.isDone(), true, name);
  }
  // CRLF 的回车在上一个分片末尾、换行在下一个分片开头：仍是同一个行结束，不多算一个空行（事件分隔）
  const deltas = [];
  const multi = createSseParser({ onDelta: (text) => deltas.push(text) });
  multi.push('data: {"choices":[{"delta":\r');
  multi.push('\ndata: {"content":"两行拼成"}}]}\r');
  multi.push('\n\r');
  multi.push('\n');
  assert.deepEqual(deltas, ['两行拼成'], '同一个事件的两行 data 没有被拆开');
  const single = createSseParser({ onDelta: (text) => deltas.push(text) });
  single.push(event('完整') + '\r');
  single.push('\n\r');
  single.push('\n' + event('第二个') + '\r\n\r\n');
  assert.deepEqual(deltas, ['两行拼成', '完整', '第二个']);
});

test('createLineSplitter：默认只认换行（NDJSON），行尾的回车去掉、行中间的回车保留', () => {
  const lines = [];
  const splitter = createLineSplitter((line) => lines.push(line));
  splitter.push('a\rb\r\nc\n');
  assert.deepEqual(lines, ['a\rb', 'c']);
});
