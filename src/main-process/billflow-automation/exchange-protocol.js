'use strict';

// v3.2.25 Billflow 自动化：交换目录的文件契约（纯函数，不读写磁盘）。
//   契约见 changes/v3.2.25/feat/billflow-automation/spec.md 附录与 §4.3、§4.8。

const { createHash } = require('node:crypto');

const REQUEST_FILE_NAME = 'request.json';
const READY_FILE_NAME = 'READY';
const PROCESSED_FILE_NAME = 'PROCESSED';
const RESULT_FILE_NAME = 'result.json';
const DONE_FILE_NAME = 'DONE';
const INBOX_DIR_NAME = 'inbox';
const OUTBOX_DIR_NAME = 'outbox';

const SUPPORTED_REQUEST_VERSION = 1;
const BILL_TYPES = Object.freeze({ A: 'A', B: 'B', C: 'C', D: 'D' });
const OUTPUT_BILL_TYPES = Object.freeze({ transaction: 'TRANSACTION', balance: 'BALANCE' });
// 交付方式（v3.2.31，「单批次多渠道分开导出明细/余额账单」）：merged 明细、余额各合并为一份；by-channel 每个渠道各一份
const DELIVERY_MODES = Object.freeze({ merged: 'merged', byChannel: 'by-channel' });
// 一个任务最多覆盖的自然日数：结转按天逐日补记录，过大的区间多半是请求写错了。
const MAX_DATE_RANGE_DAYS = 366;
const DAY_MS = 24 * 60 * 60 * 1000;

// inbox 里由契约占用的文件名，不能作为账单文件名；outbox 里由契约占用的文件名，不能作为产物文件名。
const RESERVED_INBOX_NAMES = Object.freeze([REQUEST_FILE_NAME, READY_FILE_NAME, PROCESSED_FILE_NAME]);
const RESERVED_OUTBOX_NAMES = Object.freeze([RESULT_FILE_NAME, DONE_FILE_NAME]);

// 任务失败：message 写进 result.json 与自动化日志（不含完整账号与余额）；detailLines 只进本机的报错文件。
class AutomationTaskError extends Error {
  constructor(code, message, { detailLines = [], logLines = [], fatal = false } = {}) {
    super(message);
    this.name = 'AutomationTaskError';
    this.code = code;
    this.detailLines = Array.isArray(detailLines) ? detailLines.slice() : [];
    this.logLines = Array.isArray(logLines) ? logLines.slice() : [];
    // fatal：余额文件未能自动还原等需要人工处理的情况，调用方据此停用自动化。
    this.fatal = fatal === true;
  }
}

// 单层文件名：不含路径分隔符、不是 . / ..，不含控制字符，首尾没有空白（防止读写越出任务文件夹）。
function isSafeSingleName(name) {
  if (typeof name !== 'string') return false;
  if (name === '' || name !== name.trim()) return false;
  if (name === '.' || name === '..') return false;
  // eslint-disable-next-line no-control-regex
  if (/[\\/\u0000-\u001f]/.test(name)) return false;
  if (name.length > 255) return false;
  return true;
}

function dateLabelToUtcDay(dateLabel) {
  const [year, month, day] = String(dateLabel).split('-').map(Number);
  return Date.UTC(year, month - 1, day) / DAY_MS;
}

function utcDayToDateLabel(utcDay) {
  const date = new Date(utcDay * DAY_MS);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

// 只认 YYYY-MM-DD 且是真实存在的日期。
function isValidDateLabel(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  return utcDayToDateLabel(dateLabelToUtcDay(value)) === value;
}

function shiftDateLabel(dateLabel, days) {
  return utcDayToDateLabel(dateLabelToUtcDay(dateLabel) + days);
}

// startDate ~ endDate 的每个自然日（含首尾）。
function listDateLabels(startDate, endDate) {
  const start = dateLabelToUtcDay(startDate);
  const end = dateLabelToUtcDay(endDate);
  const labels = [];
  for (let day = start; day <= end; day += 1) labels.push(utcDayToDateLabel(day));
  return labels;
}

function requestError(message) {
  return new AutomationTaskError('AUTOMATION_REQUEST_INVALID', `request.json 无效：${message}`);
}

function requireText(value, label) {
  if (typeof value !== 'string' || value.trim() === '') throw requestError(`缺少 ${label}`);
  return value.trim();
}

// 解析并校验 request.json。只取本软件用到的字段；其余字段（branch、operations、createdAt 等）忽略。
function parseRequest(text, { folderName }) {
  let raw;
  try {
    raw = JSON.parse(String(text));
  } catch (_error) {
    throw requestError('不是有效的 JSON');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw requestError('内容不是对象');
  if (raw.version !== SUPPORTED_REQUEST_VERSION) {
    throw requestError(`不支持的版本 ${JSON.stringify(raw.version === undefined ? null : raw.version)}（本软件支持 ${SUPPORTED_REQUEST_VERSION}）`);
  }
  const taskId = requireText(raw.taskId, 'taskId');
  const institutionCode = requireText(raw.institutionCode, 'institutionCode');
  if (raw.folder !== undefined && raw.folder !== null && String(raw.folder) !== String(folderName)) {
    throw requestError('folder 与任务文件夹名不一致');
  }
  const billType = requireText(raw.billType, 'billType').toUpperCase();
  if (!Object.values(BILL_TYPES).includes(billType)) throw requestError(`billType「${billType}」不是 A / B / C / D`);
  if (!isValidDateLabel(raw.startDate)) throw requestError('startDate 不是有效日期（YYYY-MM-DD）');
  if (!isValidDateLabel(raw.endDate)) throw requestError('endDate 不是有效日期（YYYY-MM-DD）');
  if (raw.startDate > raw.endDate) throw requestError('startDate 晚于 endDate');
  const rangeDays = dateLabelToUtcDay(raw.endDate) - dateLabelToUtcDay(raw.startDate) + 1;
  if (rangeDays > MAX_DATE_RANGE_DAYS) {
    throw requestError(`日期区间共 ${rangeDays} 天，超过上限 ${MAX_DATE_RANGE_DAYS} 天`);
  }
  if (raw.files !== undefined && !Array.isArray(raw.files)) throw requestError('files 不是数组');

  const seenNames = new Set();
  const seenHashes = new Map();
  const files = (raw.files || []).map((item, index) => {
    const position = `files[${index}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw requestError(`${position} 不是对象`);
    const name = item.name;
    if (!isSafeSingleName(name)) throw requestError(`${position}.name 不是单层文件名`);
    if (RESERVED_INBOX_NAMES.some((reserved) => reserved.toLowerCase() === name.toLowerCase())) {
      throw requestError(`${position}.name 不能使用 ${name}`);
    }
    const nameKey = name.toLowerCase();
    if (seenNames.has(nameKey)) throw requestError(`${position}.name 与其他文件重名`);
    seenNames.add(nameKey);
    if (!Number.isSafeInteger(item.bytes) || item.bytes < 0) throw requestError(`${position}.bytes 不是有效的字节数`);
    const sha256 = typeof item.sha256 === 'string' ? item.sha256.trim().toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw requestError(`${position}.sha256 不是有效的 SHA-256`);
    // 批内内容相同的文件：界面上会询问是否重复导入，自动化直接判失败（spec §4.5）。
    if (seenHashes.has(sha256)) {
      throw new AutomationTaskError(
        'AUTOMATION_DUPLICATE_INPUT',
        `任务中有内容相同的文件（第 ${seenHashes.get(sha256) + 1} 个与第 ${index + 1} 个），请确认是否重复投递`
      );
    }
    seenHashes.set(sha256, index);
    return {
      name,
      bytes: item.bytes,
      sha256,
      billType: typeof item.billType === 'string' ? item.billType.trim() : '',
      rows: Number.isSafeInteger(item.rows) ? item.rows : null
    };
  });

  return {
    version: SUPPORTED_REQUEST_VERSION,
    taskId,
    folder: String(folderName),
    institutionCode,
    institutionName: typeof raw.institutionName === 'string' ? raw.institutionName.trim() : '',
    billType,
    startDate: raw.startDate,
    endDate: raw.endDate,
    files
  };
}

function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

// 投递指纹：request.json 原文与各输入文件内容。同一任务重新投递时用它判断内容有没有变。
function buildDeliveryFingerprint({ requestText, files }) {
  const parts = (Array.isArray(files) ? files : [])
    .map((file) => `${file.name}\u0001${file.sha256}`)
    .sort();
  return sha256Hex(JSON.stringify([sha256Hex(requestText), parts]));
}

// 幂等键（契约：taskId + 文件夹名）。request.json 读不出 taskId 时只按文件夹名。
function buildTaskKey(taskId, folderName) {
  return `${String(taskId || '')}|${String(folderName)}`;
}

// 同一任务再次出现在 inbox 时怎么处理（spec §4.3）：
//   skip    —— 同一次投递（READY 未变）且已有结论；
//   reissue —— 重新投递、内容相同、上次成功且 outbox 产物仍在：只重写 result.json 与 DONE；
//   process —— 其余情况：清掉 outbox 旧内容后重新处理。
// resultPending：上次已提交余额但回执没写成；下一轮产物仍在则按 reissue 补写回执，产物不在了则重新处理。
// deliveryMode：现在的交付方式。与上次产物的交付方式不同时，重新投递相同内容也重新生成；只是补写同一次投递的回执时仍按原产物。
function decideDelivery({ entry, readyMtimeMs, fingerprint = '', outputsIntact = false, deliveryMode = DELIVERY_MODES.merged }) {
  if (!entry) return 'process';
  const sameDelivery = Number(entry.readyMtimeMs) === Number(readyMtimeMs);
  if (sameDelivery && !entry.resultPending) return 'skip';
  const sameMode = (entry.deliveryMode || DELIVERY_MODES.merged) === deliveryMode;
  if (entry.status === 'ok' && fingerprint && entry.fingerprint === fingerprint && outputsIntact && (sameDelivery || sameMode)) return 'reissue';
  return 'process';
}

// channel 只在分渠道交付时有（如「ZXC-EU」）；合并交付的字段与之前相同
// status（v3.2.35）：产物照常交付，但有未消除的 pending 记录等需要对方知道的情况时为 warning，其余字段不变
function buildOkResult({ ruleVersion, files, message = '', status = 'ok' }) {
  return {
    status: status === 'warning' ? 'warning' : 'ok',
    message: String(message || ''),
    ruleVersion: String(ruleVersion || ''),
    files: (Array.isArray(files) ? files : []).map((file) => ({
      name: file.name,
      billType: file.billType,
      rows: file.rows,
      ...(file.channel ? { channel: file.channel } : {})
    }))
  };
}

function buildErrorResult(message) {
  return { status: 'error', message: String(message || '处理失败') };
}

module.exports = {
  AutomationTaskError,
  BILL_TYPES,
  DELIVERY_MODES,
  DONE_FILE_NAME,
  INBOX_DIR_NAME,
  MAX_DATE_RANGE_DAYS,
  OUTBOX_DIR_NAME,
  OUTPUT_BILL_TYPES,
  PROCESSED_FILE_NAME,
  READY_FILE_NAME,
  REQUEST_FILE_NAME,
  RESERVED_INBOX_NAMES,
  RESERVED_OUTBOX_NAMES,
  RESULT_FILE_NAME,
  SUPPORTED_REQUEST_VERSION,
  buildDeliveryFingerprint,
  buildErrorResult,
  buildOkResult,
  buildTaskKey,
  decideDelivery,
  isSafeSingleName,
  isValidDateLabel,
  listDateLabels,
  parseRequest,
  shiftDateLabel
};
