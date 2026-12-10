'use strict';

// AI助手【聊天记录】窗口的 preload（v3.2.27，spec：changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md）。
//   沙箱内只能 require electron，通道名用内联常量（与 history-window.js 的 CHANNEL 相同）。
//   页面只能订阅主进程推送的记录：不暴露 invoke / send，不能发起任何调用。
const { contextBridge, ipcRenderer } = require('electron');

const CHANNEL = 'assistant-history:event';

contextBridge.exposeInMainWorld('assistantHistoryApi', {
  onEvent: (listener) => {
    if (typeof listener !== 'function') return () => {};
    const wrapped = (_event, payload) => {
      try {
        listener(payload);
      } catch (_error) {
        // 页面处理失败不影响后续推送
      }
    };
    ipcRenderer.on(CHANNEL, wrapped);
    return () => ipcRenderer.removeListener(CHANNEL, wrapped);
  }
});
