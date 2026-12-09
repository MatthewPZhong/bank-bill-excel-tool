'use strict';

// v3.2.25 Billflow 自动化：人可读的自动化日志（txt）与脱敏。
//   日志文件：<存储根目录>/automation/automation_activity_log.txt，每行一条；同时向现有活动日志（logs/）写一条。
//   不写完整账号与余额（AGENTS.md 敏感数据边界，spec A8）：账号只留末 4 位，其余连续数字只写位数。

const fs = require('node:fs');
const path = require('node:path');

const AUTOMATION_DIR_NAME = 'automation';
const AUTOMATION_LOG_FILE_NAME = 'automation_activity_log.txt';
const LEVEL_LABELS = Object.freeze({ info: '信息', warning: '提示', error: '失败' });
// 单条日志的明细条数与长度上限：明细过长时截断并注明，完整内容见报错文件。
const MAX_DETAIL_ITEMS = 40;
const MAX_LINE_LENGTH = 4000;

function pad(value, length = 2) {
  return String(value).padStart(length, '0');
}

function formatTimestamp(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// 账号只留末 4 位（与重复账单活动日志同口径）。
function maskAccount(value) {
  const text = String(value === null || value === undefined ? '' : value).trim();
  if (!text) return '（空）';
  return text.length > 4 ? `****${text.slice(-4)}` : '****';
}

// 币种只写形如 3 位字母的代码，其他值（可能是误映射的账号等）记为「未识别币种」。
function formatLoggedCurrency(value) {
  const text = String(value === null || value === undefined ? '' : value).trim();
  if (!text) return '';
  return /^[A-Za-z]{3}$/.test(text) ? text.toUpperCase() : '未识别币种';
}

function describeAccount(merchantId, currency) {
  const code = formatLoggedCurrency(currency);
  return code ? `${maskAccount(merchantId)}（${code}）` : maskAccount(merchantId);
}

const DATE_PATTERN = /(?<![\d-])(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?![\d-])/g;
const DIGIT_RUN_PATTERN = /[0-9０-９](?:[\s.,_-]*[0-9０-９]){3,}/g;

// 来自生成流程等处的说明文字：已知账号原样出现时整体替换；形如 YYYY-MM-DD 的日期保留；
//   其余连续 4 位以上的数字（可夹空格、逗号、点、连字符，含全角数字）只写位数。
function maskSensitiveText(text, accountValues = []) {
  // eslint-disable-next-line no-control-regex
  let masked = String(text === null || text === undefined ? '' : text).replace(/\u0000/g, '');
  // 已替换好的片段（脱敏后的账号、日期）先换成占位符，避免被后面的连续数字规则再处理一遍
  const kept = [];
  const keep = (value) => {
    kept.push(value);
    return `\u0000${kept.length - 1}\u0000`;
  };
  Array.from(new Set((Array.isArray(accountValues) ? accountValues : [])
    .map((value) => String(value === null || value === undefined ? '' : value).trim())
    .filter((value) => value !== '')))
    .sort((left, right) => right.length - left.length)
    .forEach((value) => {
      masked = masked.split(value).join(keep(maskAccount(value)));
    });
  masked = masked.replace(DATE_PATTERN, (date) => keep(date));
  masked = masked.replace(DIGIT_RUN_PATTERN, (digits) => (
    `（${(digits.match(/[0-9\uFF10-\uFF19]/g) || []).length}位数字）`
  ));
  // eslint-disable-next-line no-control-regex
  return masked.replace(/\u0000(\d+)\u0000/g, (_match, index) => kept[Number(index)]);
}

function singleLine(value) {
  return String(value === null || value === undefined ? '' : value).replace(/\s+/g, ' ').trim();
}

function formatLogLine({ timestamp, level, folder, institutionCode, billType, event, details }) {
  const items = (Array.isArray(details) ? details : [details])
    .map(singleLine)
    .filter((item) => item !== '');
  const shown = items.slice(0, MAX_DETAIL_ITEMS);
  if (items.length > shown.length) shown.push(`……另有 ${items.length - shown.length} 条未列出`);
  const line = [
    timestamp,
    LEVEL_LABELS[level] || LEVEL_LABELS.info,
    singleLine(folder) || '-',
    singleLine(institutionCode) || '-',
    singleLine(billType) || '-',
    singleLine(event) || '-',
    shown.join('；') || '-'
  ].join(' | ');
  return line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}……（已截断）` : line;
}

function getAutomationDirectory(storageRoot) {
  return path.join(storageRoot, AUTOMATION_DIR_NAME);
}

function getAutomationLogFilePath(storageRoot) {
  return path.join(getAutomationDirectory(storageRoot), AUTOMATION_LOG_FILE_NAME);
}

// getStorageRoot：返回存储根目录；appendActivityLogEntry：现有活动日志入口（可选）。
function createAutomationLog({ getStorageRoot, appendActivityLogEntry = null, now = () => new Date(), fsImpl = fs }) {
  function getLogFilePath() {
    return getAutomationLogFilePath(getStorageRoot());
  }

  // 文件不存在时创建（带一行说明），【打开日志】据此总能打开。
  function ensureLogFile() {
    const filePath = getLogFilePath();
    fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
    if (!fsImpl.existsSync(filePath)) {
      fsImpl.writeFileSync(
        filePath,
        '时间 | 级别 | 任务文件夹 | 银行代码 | 类型 | 事件 | 说明\n',
        'utf8'
      );
    }
    return filePath;
  }

  // entry：{ level, folder, institutionCode, billType, event, details }。写不进自动化日志时返回 false，是否影响任务由调用方决定。
  function append(entry = {}) {
    const level = Object.hasOwn(LEVEL_LABELS, entry.level) ? entry.level : 'info';
    const line = formatLogLine({ ...entry, level, timestamp: formatTimestamp(now()) });
    let written = true;
    try {
      fsImpl.appendFileSync(ensureLogFile(), `${line}\n`, 'utf8');
    } catch (_error) {
      written = false;
      // 自动化日志写不进去时仍写现有活动日志
    }
    if (typeof appendActivityLogEntry === 'function') {
      try {
        const details = (Array.isArray(entry.details) ? entry.details : [entry.details])
          .map(singleLine)
          .filter((item) => item !== '');
        appendActivityLogEntry({
          level,
          source: 'main',
          domain: 'automation',
          message: `自动化：${singleLine(entry.event) || '未命名事件'}`,
          details: [
            ...(entry.folder ? [`任务文件夹：${singleLine(entry.folder)}`] : []),
            ...(entry.institutionCode ? [`银行代码：${singleLine(entry.institutionCode)}`] : []),
            ...(entry.billType ? [`类型：${singleLine(entry.billType)}`] : []),
            ...details.slice(0, MAX_DETAIL_ITEMS)
          ]
        });
      } catch (_error) {
        // 同上
      }
    }
    return written ? line : false;
  }

  return Object.freeze({ append, ensureLogFile, getLogFilePath });
}

module.exports = {
  AUTOMATION_DIR_NAME,
  AUTOMATION_LOG_FILE_NAME,
  createAutomationLog,
  describeAccount,
  formatLogLine,
  formatLoggedCurrency,
  getAutomationDirectory,
  getAutomationLogFilePath,
  maskAccount,
  maskSensitiveText
};
