'use strict';

// AI助手浮窗的 preload（v3.2.26）。沙箱内只能 require electron，通道名用内联常量。
//   浮窗只能用这里列出的八个通道；主进程对每个入口都校验消息确实来自浮窗。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('assistantApi', {
  getConfig: () => ipcRenderer.invoke('assistant-window:get-config'),
  send: (text) => ipcRenderer.invoke('assistant-window:send', text),
  cancel: () => ipcRenderer.invoke('assistant-window:cancel'),
  layout: (request) => ipcRenderer.send('assistant-window:layout', request),
  drag: (request) => ipcRenderer.send('assistant-window:drag', request),
  collapse: () => ipcRenderer.send('assistant-window:collapse'),
  reportActivity: () => ipcRenderer.send('assistant-window:activity'),
  onEvent: (listener) => {
    if (typeof listener !== 'function') return () => {};
    const wrapped = (_event, payload) => {
      try {
        listener(payload);
      } catch (_error) {
        // 页面处理失败不影响后续事件
      }
    };
    ipcRenderer.on('assistant-window:event', wrapped);
    return () => ipcRenderer.removeListener('assistant-window:event', wrapped);
  }
});
