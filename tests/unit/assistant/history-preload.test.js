'use strict';

// v3.2.27 AI助手【聊天记录】窗口的 preload（src/assistant/history-preload.js）：
//   页面只能订阅主进程推送的记录（assistant-history:event），拿不到 invoke / send，不能发起任何调用。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { CHANNEL } = require('../../../src/main-process/ai-assistant/history-window');

const PRELOAD_PATH = path.join(__dirname, '..', '..', '..', 'src', 'assistant', 'history-preload.js');

function loadPreload() {
  const exposed = [];
  const listeners = new Map();
  const ipcRenderer = {
    on: (channel, listener) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(listener);
    },
    removeListener: (channel, listener) => { if (listeners.has(channel)) listeners.get(channel).delete(listener); },
    invoke: () => { throw new Error('聊天记录页面不应调用 invoke'); },
    send: () => { throw new Error('聊天记录页面不应调用 send'); },
    sendSync: () => { throw new Error('聊天记录页面不应调用 sendSync'); }
  };
  const electron = { contextBridge: { exposeInMainWorld: (name, api) => exposed.push([name, api]) }, ipcRenderer };
  const source = fs.readFileSync(PRELOAD_PATH, 'utf8');
  const sandbox = { require: (id) => { assert.equal(id, 'electron', '沙箱 preload 只能 require electron'); return electron; } };
  vm.runInNewContext(source, sandbox, { filename: PRELOAD_PATH });
  const emit = (channel, payload) => [...(listeners.get(channel) || [])].forEach((listener) => listener({ sender: null }, payload));
  return { exposed, listeners, emit };
}

test('只暴露 assistantHistoryApi.onEvent 一个入口；源码里没有 invoke / send', () => {
  const { exposed } = loadPreload();
  assert.equal(exposed.length, 1);
  assert.equal(exposed[0][0], 'assistantHistoryApi');
  assert.deepEqual(Object.keys(exposed[0][1]), ['onEvent']);
  const source = fs.readFileSync(PRELOAD_PATH, 'utf8');
  assert.equal(/ipcRenderer\.(invoke|send|sendSync|postMessage)\b/.test(source), false);
});

test('订阅的是主进程推送记录的那个通道；推送原样转给页面，页面处理出错不影响后续推送；可取消订阅', () => {
  const { exposed, listeners, emit } = loadPreload();
  const api = exposed[0][1];
  const received = [];
  let throwing = true;
  const unsubscribe = api.onEvent((payload) => {
    received.push(payload);
    if (throwing) throw new Error('页面出错');
  });
  assert.deepEqual([...listeners.keys()], [CHANNEL]);
  assert.doesNotThrow(() => emit(CHANNEL, { type: 'snapshot', entries: [], truncated: false }));
  throwing = false;
  emit(CHANNEL, { type: 'upsert', entry: { id: 1 } });
  assert.deepEqual(received, [{ type: 'snapshot', entries: [], truncated: false }, { type: 'upsert', entry: { id: 1 } }]);
  unsubscribe();
  emit(CHANNEL, { type: 'trim', ids: [1] });
  assert.equal(received.length, 2);
  assert.equal(listeners.get(CHANNEL).size, 0);
});

test('传入的不是函数时不订阅，返回的取消函数可以安全调用', () => {
  const { exposed, listeners } = loadPreload();
  const unsubscribe = exposed[0][1].onEvent('not a function');
  assert.equal(typeof unsubscribe, 'function');
  assert.doesNotThrow(() => unsubscribe());
  assert.equal(listeners.size, 0);
});
