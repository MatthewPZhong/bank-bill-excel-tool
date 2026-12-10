'use strict';

// v3.2.27 AI助手【聊天记录】的内存记录（spec：changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md）：
//   按「每次展开到缩回」分段；生成中先记问题、结束后补回答；总量有上限，超出从最早一条丢、最新一条总是保留。

const test = require('node:test');
const assert = require('node:assert/strict');
const { MAX_LOG_CHARS, MAX_LOG_ENTRIES, createChatLog } = require('../../../../src/main-process/ai-assistant/chat-log');

function createHarness(options = {}) {
  let clock = 1000;
  const log = createChatLog({ now: () => { clock += 1; return clock; }, ...options });
  const events = [];
  const unsubscribe = log.subscribe((event) => events.push(event));
  return { log, events, unsubscribe };
}

test('上限：100 万字、500 条', () => {
  assert.equal(MAX_LOG_CHARS, 1000000);
  assert.equal(MAX_LOG_ENTRIES, 500);
});

test('一问一答：开始时记问题（生成中），结束时补上回答与结束方式；每次变化都推一条 upsert', () => {
  const { log, events } = createHarness();
  const started = log.begin({ turnId: 1, text: '问一' });
  assert.deepEqual(started, { id: 1, conversationId: 1, conversationStartedAt: 1001, startedAt: 1001, endedAt: null, question: '问一', answer: '', status: 'pending', message: '' });
  const finished = log.finish({ turnId: 1, text: '问一', reply: '答一', reason: 'completed' });
  assert.deepEqual(finished, { id: 1, conversationId: 1, conversationStartedAt: 1001, startedAt: 1001, endedAt: 1002, question: '问一', answer: '答一', status: 'completed', message: '' });
  assert.deepEqual(events, [{ type: 'upsert', entry: started }, { type: 'upsert', entry: finished }]);
  assert.deepEqual(log.snapshot(), { entries: [finished], truncated: false });
  assert.deepEqual(log.stats(), { entries: 1, chars: 4, listeners: 1 });
});

test('结束方式：完成、停止原样记录，其余一律记为出错并带原因；重复结束、未知轮次不处理', () => {
  const { log } = createHarness();
  log.begin({ turnId: 1, text: 'a' });
  log.begin({ turnId: 2, text: 'b' });
  log.begin({ turnId: 3, text: 'c' });
  assert.equal(log.finish({ turnId: 1, reply: '半句', reason: 'cancelled' }).status, 'cancelled');
  const failed = log.finish({ turnId: 2, reply: '', reason: 'error', message: '模型长时间没有回复' });
  assert.deepEqual([failed.status, failed.message], ['error', '模型长时间没有回复']);
  assert.equal(log.finish({ turnId: 3, reply: 42, reason: 'weird', message: { x: 1 } }).status, 'error');
  assert.deepEqual([log.snapshot().entries[2].answer, log.snapshot().entries[2].message], ['', '']);
  assert.equal(log.finish({ turnId: 1, reply: '改写', reason: 'completed' }), null, '已结束的不再改');
  assert.equal(log.finish({ turnId: 99, reply: 'x', reason: 'completed' }), null);
  assert.equal(log.snapshot().entries[0].answer, '半句');
});

test('轮次号无效或重复时不记录', () => {
  const { log, events } = createHarness();
  for (const turnId of [undefined, null, NaN, 'x', Infinity]) assert.equal(log.begin({ turnId, text: 'q' }), null);
  assert.equal(log.begin(), null);
  log.begin({ turnId: 1, text: 'q' });
  assert.equal(log.begin({ turnId: 1, text: '又一次' }), null);
  assert.equal(log.snapshot().entries.length, 1);
  assert.equal(events.length, 1);
});

test('分段：一段对话结束后，下一条问答另起一段；连续结束多次不会空出段号；每条都带这一段第一问的时间', () => {
  const { log } = createHarness();
  log.begin({ turnId: 1, text: 'a' });
  log.begin({ turnId: 2, text: 'b' });
  log.startConversation();
  log.startConversation();
  log.begin({ turnId: 3, text: 'c' });
  log.startConversation();
  log.begin({ turnId: 4, text: 'd' });
  assert.deepEqual(log.snapshot().entries.map((entry) => [entry.conversationId, entry.conversationStartedAt, entry.startedAt]),
    [[1, 1001, 1001], [1, 1001, 1002], [2, 1003, 1003], [3, 1004, 1004]]);
});

test('给出去的都是副本：改动不影响记录', () => {
  const { log } = createHarness();
  const entry = log.begin({ turnId: 1, text: '原问题' });
  entry.question = '被改了';
  log.snapshot().entries[0].question = '也被改了';
  assert.equal(log.snapshot().entries[0].question, '原问题');
});

test('条数超限：从最早的一条开始丢，推送 trim 并标明已不完整', () => {
  const { log, events } = createHarness({ maxEntries: 3 });
  for (let turnId = 1; turnId <= 5; turnId += 1) log.begin({ turnId, text: `q${turnId}` });
  assert.deepEqual(log.snapshot().entries.map((entry) => entry.id), [3, 4, 5]);
  assert.equal(log.snapshot().truncated, true);
  assert.deepEqual(events.filter((event) => event.type === 'trim'), [{ type: 'trim', ids: [1] }, { type: 'trim', ids: [2] }]);
  // 这一段的第一问被丢掉后，留下的几条仍带着它的时间：重新打开聊天记录时组头不变
  assert.deepEqual(log.snapshot().entries.map((entry) => entry.conversationStartedAt), [1001, 1001, 1001]);
});

test('字数超限：回答补上后超出也从最早的丢；单独一条就超限时仍保留最新这一条', () => {
  const { log, events } = createHarness({ maxChars: 10 });
  log.begin({ turnId: 1, text: '12345' });
  log.finish({ turnId: 1, reply: '', reason: 'completed' });
  log.begin({ turnId: 2, text: '123' });
  assert.equal(log.snapshot().entries.length, 2);
  log.finish({ turnId: 2, reply: '1234567', reason: 'completed' });
  assert.deepEqual(log.snapshot().entries.map((entry) => entry.id), [2]);
  assert.deepEqual(events.at(-1), { type: 'trim', ids: [1] });
  log.begin({ turnId: 3, text: 'x'.repeat(50) });
  assert.deepEqual(log.snapshot().entries.map((entry) => entry.id), [3], '最新一条总是保留');
  assert.equal(log.stats().chars, 50);
});

test('订阅：可取消；某个订阅方出错不影响记录与其他订阅方；非函数订阅忽略', () => {
  const { log, events, unsubscribe } = createHarness();
  const second = [];
  log.subscribe(() => { throw new Error('boom'); });
  log.subscribe((event) => second.push(event));
  assert.doesNotThrow(() => log.begin({ turnId: 1, text: 'q' }));
  assert.equal(events.length, 1);
  assert.equal(second.length, 1);
  unsubscribe();
  log.finish({ turnId: 1, reply: 'a', reason: 'completed' });
  assert.equal(events.length, 1);
  assert.equal(second.length, 2);
  assert.equal(typeof log.subscribe('not a function'), 'function');
});
