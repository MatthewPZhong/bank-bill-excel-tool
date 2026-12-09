'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createConversation, MAX_INPUT_LENGTH } = require('../../../../src/main-process/ai-assistant/conversation');

// 受控的接入替身：每次 startTurn 记录入参，测试决定何时出字、何时结束。
function createProvider({ keepsHistory = false, throwOnStart = null } = {}) {
  const turns = [];
  return {
    turns,
    keepsHistory,
    startTurn({ text, history, onDelta }) {
      if (throwOnStart) throw throwOnStart;
      const turn = { text, history, onDelta, cancelled: 0 };
      turn.promise = new Promise((resolve, reject) => { turn.resolve = resolve; turn.reject = reject; });
      turns.push(turn);
      return { promise: turn.promise, cancel: () => { turn.cancelled += 1; } };
    }
  };
}

function createHarness(providerOptions) {
  const provider = createProvider(providerOptions);
  const events = [];
  const errors = [];
  const conversation = createConversation({
    getProvider: () => provider,
    emit: (event) => events.push(event),
    onError: (error) => errors.push(error)
  });
  return { conversation, provider, events, errors };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('一轮对话：受理后依次推送开始、增量、结束，事件都带同一个轮次号', async () => {
  const { conversation, provider, events } = createHarness();
  const receipt = conversation.send('  你好  ');
  assert.deepEqual(receipt, { status: 'accepted', turnId: 1 });
  assert.equal(conversation.isGenerating(), true);
  assert.equal(provider.turns[0].text, '你好', '两端空白被去掉');
  provider.turns[0].onDelta('你');
  provider.turns[0].onDelta('好呀');
  provider.turns[0].resolve({ cancelled: false });
  await flush();
  assert.deepEqual(events, [
    { type: 'turn-start', turnId: 1 },
    { type: 'delta', turnId: 1, text: '你' },
    { type: 'delta', turnId: 1, text: '好呀' },
    { type: 'turn-end', turnId: 1, reason: 'completed' }
  ]);
  assert.equal(conversation.isGenerating(), false);
  assert.equal(conversation.send('再来').turnId, 2, '轮次号递增');
});

test('空白或超长输入不受理、不启动接入；进行中再发送返回 busy', () => {
  const { conversation, provider, events } = createHarness();
  assert.deepEqual(conversation.send('   '), { status: 'rejected', message: '' });
  assert.deepEqual(conversation.send(null), { status: 'rejected', message: '' });
  const tooLong = conversation.send('字'.repeat(MAX_INPUT_LENGTH + 1));
  assert.equal(tooLong.status, 'rejected');
  assert.match(tooLong.message, /过长/);
  assert.equal(provider.turns.length, 0);
  assert.deepEqual(events, []);
  assert.equal(conversation.send('字'.repeat(MAX_INPUT_LENGTH)).status, 'accepted', '恰好到上限可以发送');
  assert.deepEqual(conversation.send('第二句'), { status: 'busy' });
  assert.equal(provider.turns.length, 1);
});

test('停止：立刻对界面结束本轮并通知接入取消；之后迟到的增量与结果都被丢弃', async () => {
  const { conversation, provider, events } = createHarness();
  conversation.send('问题');
  provider.turns[0].onDelta('一半');
  assert.equal(conversation.cancel(), true);
  assert.equal(provider.turns[0].cancelled, 1);
  assert.equal(conversation.isGenerating(), false);
  provider.turns[0].onDelta('迟到的字');
  provider.turns[0].resolve({ cancelled: true });
  await flush();
  assert.deepEqual(events.map((event) => [event.type, event.reason || event.text || '']), [
    ['turn-start', ''], ['delta', '一半'], ['turn-end', 'cancelled']
  ]);
  assert.equal(conversation.cancel(), false, '没有进行中的轮次时返回 false');
  // 上一轮的进程还没收尾时就可以开始下一轮，且上一轮迟到的失败不会结束新一轮
  const next = conversation.send('下一个问题');
  assert.equal(next.status, 'accepted');
  provider.turns[0].onDelta('上一轮的字');
  await flush();
  assert.equal(conversation.isGenerating(), true);
  assert.equal(events.at(-1).type, 'turn-start');
});

test('接入取消时抛错，本轮仍对界面结束', () => {
  const events = [];
  const conversation = createConversation({
    getProvider: () => ({ keepsHistory: false, startTurn: () => ({ promise: new Promise(() => {}), cancel: () => { throw new Error('kill failed'); } }) }),
    emit: (event) => events.push(event)
  });
  conversation.send('问题');
  assert.equal(conversation.cancel(), true);
  assert.equal(events.at(-1).reason, 'cancelled');
  assert.equal(conversation.isGenerating(), false);
});

test('接入报错：带错误码的提示原样给用户，其他异常只给通用提示；错误交给 onError 留痕', async () => {
  const { conversation, provider, events, errors } = createHarness();
  conversation.send('问题一');
  provider.turns[0].reject(Object.assign(new Error('模型长时间没有回复，已停止本次对话'), { code: 'TIMEOUT' }));
  await flush();
  assert.deepEqual(events.at(-1), { type: 'turn-end', turnId: 1, reason: 'error', message: '模型长时间没有回复，已停止本次对话' });
  conversation.send('问题二');
  provider.turns[1].reject(new TypeError('Cannot read properties of undefined (reading secret)'));
  await flush();
  assert.deepEqual(events.at(-1), { type: 'turn-end', turnId: 2, reason: 'error', message: '对话失败，请稍后重试' });
  assert.equal(errors.length, 2);
  assert.equal(conversation.isGenerating(), false);
});

test('接入启动即抛错（如未配置模型）：仍返回受理并以错误结束，可立即重试', () => {
  const failure = Object.assign(new Error('尚未设置默认模型'), { code: 'MODEL_REQUIRED' });
  const { conversation, events, errors } = createHarness({ throwOnStart: failure });
  assert.deepEqual(conversation.send('问题'), { status: 'accepted', turnId: 1 });
  assert.deepEqual(events, [
    { type: 'turn-start', turnId: 1 },
    { type: 'turn-end', turnId: 1, reason: 'error', message: '尚未设置默认模型' }
  ]);
  assert.deepEqual(errors, [failure]);
  assert.equal(conversation.isGenerating(), false);
  assert.equal(conversation.send('再试').turnId, 2);
});

test('取接入本身抛错时同样以错误结束', () => {
  const events = [];
  const conversation = createConversation({ getProvider: () => { throw new Error('boom'); }, emit: (event) => events.push(event) });
  assert.equal(conversation.send('问题').status, 'accepted');
  assert.deepEqual(events.at(-1), { type: 'turn-end', turnId: 1, reason: 'error', message: '对话失败，请稍后重试' });
});

test('自带上下文的接入：把此前的问答作为历史带上；缩回（reset）后清空', async () => {
  const { conversation, provider } = createHarness({ keepsHistory: true });
  conversation.send('问一');
  assert.deepEqual(provider.turns[0].history, []);
  provider.turns[0].onDelta('答一');
  provider.turns[0].resolve({ cancelled: false });
  await flush();
  conversation.send('问二');
  assert.deepEqual(provider.turns[1].history, [{ role: 'user', content: '问一' }, { role: 'assistant', content: '答一' }]);
  // 停止时已出的字也算进历史
  provider.turns[1].onDelta('答到一半');
  conversation.cancel();
  conversation.send('问三');
  assert.deepEqual(provider.turns[2].history.slice(2), [{ role: 'user', content: '问二' }, { role: 'assistant', content: '答到一半' }]);
  // 出错且一个字没出：这一问不进历史
  provider.turns[2].reject(Object.assign(new Error('没有收到回复'), { code: 'EMPTY_REPLY' }));
  await flush();
  assert.equal(conversation.snapshotHistoryLength(), 4);
  conversation.reset();
  assert.equal(conversation.snapshotHistoryLength(), 0);
  conversation.send('新的开始');
  assert.deepEqual(provider.turns[3].history, []);
});

test('不自带上下文的接入（WorkBuddy 会话由其自身续接）：不传历史、不累积', async () => {
  const { conversation, provider } = createHarness({ keepsHistory: false });
  conversation.send('问一');
  provider.turns[0].onDelta('答一');
  provider.turns[0].resolve({ cancelled: false });
  await flush();
  conversation.send('问二');
  assert.deepEqual(provider.turns[1].history, []);
  assert.equal(conversation.snapshotHistoryLength(), 0);
});

test('历史只保留最近 40 条', async () => {
  const { conversation, provider } = createHarness({ keepsHistory: true });
  for (let index = 0; index < 25; index += 1) {
    conversation.send(`问 ${index}`);
    provider.turns[index].onDelta(`答 ${index}`);
    provider.turns[index].resolve({ cancelled: false });
    await flush();
  }
  assert.equal(conversation.snapshotHistoryLength(), 40);
  conversation.send('最后一问');
  assert.equal(provider.turns[25].history[0].content, '问 5');
});

test('缩回时进行中的一轮被取消；浮窗已关闭导致推送失败不影响状态机', () => {
  const provider = createProvider();
  let emitFails = false;
  const conversation = createConversation({
    getProvider: () => provider,
    emit: () => { if (emitFails) throw new Error('Object has been destroyed'); }
  });
  conversation.send('问题');
  emitFails = true;
  assert.doesNotThrow(() => conversation.reset());
  assert.equal(provider.turns[0].cancelled, 1);
  assert.equal(conversation.isGenerating(), false);
  assert.equal(conversation.send('下一句').status, 'accepted');
});
