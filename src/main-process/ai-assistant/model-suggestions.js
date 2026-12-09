'use strict';

// 默认模型的建议项（v3.2.26，spec 假设 A8）：读取本机 WorkBuddy 的自定义模型清单 models.json。
//   - 该文件里有各模型的 API Key 明文：这里只取 id 与 name 两个字段，其余内容不保留、不返回、不记录。
//   - 读不到、格式不对都返回空列表，界面退回手动输入。

const fs = require('node:fs');
const path = require('node:path');
const { isValidModelId } = require('./settings');

const MAX_MODELS_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SUGGESTIONS = 200;

function candidateFiles({ homeDir, env }) {
  const files = [];
  const configDir = String((env && env.CODEBUDDY_CONFIG_DIR) || '').trim();
  if (configDir) files.push(path.join(configDir, 'models.json'));
  if (homeDir) {
    files.push(path.join(homeDir, '.codebuddy', 'models.json'));
    files.push(path.join(homeDir, '.workbuddy', 'models.json'));
  }
  return files;
}

function readModelEntries(file, fsImpl) {
  try {
    const stat = fsImpl.statSync(file);
    if (!stat.isFile() || stat.size > MAX_MODELS_FILE_BYTES) return [];
    const parsed = JSON.parse(String(fsImpl.readFileSync(file, 'utf8')).replace(/^﻿/, ''));
    const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.models) ? parsed.models : []);
    return list
      .filter((item) => item && typeof item === 'object' && isValidModelId(item.id))
      .map((item) => ({
        id: item.id,
        name: typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 100) : item.id
      }));
  } catch (_error) {
    return [];
  }
}

function listModelSuggestions({ homeDir, env, fsImpl = fs } = {}) {
  const seen = new Set();
  const result = [];
  for (const file of candidateFiles({ homeDir, env })) {
    for (const entry of readModelEntries(file, fsImpl)) {
      if (seen.has(entry.id) || result.length >= MAX_SUGGESTIONS) continue;
      seen.add(entry.id);
      result.push(entry);
    }
  }
  return result;
}

// 发送前核对默认模型是否在自定义模型清单里：查完整清单，不受下拉建议项数量上限影响。
//   只认命令行实际会用的那一份清单：设置了 CODEBUDDY_CONFIG_DIR 就只看它（别处的旧清单证明不了什么），
//   否则按 .codebuddy → .workbuddy 取第一份读得到内容的。建议项可以多来源合并，放行不可以。
function findCustomModel({ homeDir, env, id, fsImpl = fs } = {}) {
  const configDir = String((env && env.CODEBUDDY_CONFIG_DIR) || '').trim();
  // 相对路径在本进程和命令行（工作目录是专用空目录）里指向不同的地方：证明不了是同一份清单，不放行
  if (configDir && !path.isAbsolute(configDir) && !path.win32.isAbsolute(configDir)) return { listAvailable: false, listed: false };
  const files = configDir ? [path.join(configDir, 'models.json')] : candidateFiles({ homeDir, env });
  for (const file of files) {
    const entries = readModelEntries(file, fsImpl);
    if (entries.length) return { listAvailable: true, listed: entries.some((entry) => entry.id === id) };
  }
  return { listAvailable: false, listed: false };
}

module.exports = {
  findCustomModel,
  listModelSuggestions
};
