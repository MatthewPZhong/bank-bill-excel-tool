'use strict';

// v3.2.18【导入模板】命名：选中的文件识别为新模板后确定「银行渠道名」「地区」，模板名 = 渠道名-地区。
// spec：changes/v3.2.18/feat/template-import-naming/spec.md。
// v3.2.31：两项改为从「设置 → 账户管理」的银行账户信息表里选（「银行/通道简称」「开户地」），重命名普通模板、渠道同一口径
//   （spec：changes/v3.2.31/feat/statement-account-table/spec.md）。本模块不读写数据库与文件，供 main.js 与测试共用。
const crypto = require('node:crypto');

const PENDING_IMPORT_TTL_MS = 30 * 60 * 1000;

function normalizeNamePart(value) {
  return String(value === null || value === undefined ? '' : value).trim().replace(/\s+/g, ' ');
}

const ACCOUNT_BANKS_MISSING_MESSAGE = '「设置 → 账户管理」里没有可选的银行渠道，请先点击【导入银行账户信息】导入清结算系统银行账户信息表';

// bankOptions：账户表里可作名称的银行与地区 [{ bankName, locations }]。名称取账户表里的写法（不转大小写）；
//   简称或开户地自身带「-」「/」的不在候选里（拼出的名称切不回两段，见 statement-account-source.js）。
function normalizeTemplateImportName({ bankName, region } = {}, bankOptions = []) {
  if (!bankOptions.length) {
    return { ok: false, errorCode: 'TEMPLATE_NAME_ACCOUNT_BANKS_MISSING', message: ACCOUNT_BANKS_MISSING_MESSAGE };
  }
  const bankText = normalizeNamePart(bankName);
  const regionText = normalizeNamePart(region);
  const empty = [[bankText, '银行渠道名'], [regionText, '地区']].filter(([value]) => !value).map(([, label]) => label);
  if (empty.length) {
    return { ok: false, errorCode: 'TEMPLATE_IMPORT_NAME_INVALID', message: `请选择${empty.join('和')}` };
  }
  const sameText = (left, right) => nameKey(normalizeNamePart(left)) === nameKey(right);
  const bank = bankOptions.find((option) => sameText(option.bankName, bankText));
  const location = bank && bank.locations.find((item) => sameText(item, regionText));
  if (!location) {
    return {
      ok: false,
      errorCode: 'TEMPLATE_IMPORT_NAME_INVALID',
      message: `银行账户信息表里没有「${bankText}-${regionText}」，请重新选择银行渠道名和地区`
    };
  }
  return { ok: true, bankName: bank.bankName, region: location, templateName: `${bank.bankName}-${location}` };
}

function nameKey(value) {
  return String(value || '').normalize('NFC').trim().toLowerCase();
}

// D2：与已有模板（含渠道内子模板）或渠道重名时拒绝，忽略大小写——种子文件等按名称落盘，
// Windows / macOS 默认文件系统不区分大小写。
function findTemplateImportNameConflict({ templateName, templates = [], channels = [] } = {}) {
  const key = nameKey(templateName);
  const template = templates.find((item) => nameKey(item && item.name) === key);
  if (template) {
    return {
      errorCode: 'TEMPLATE_NAME_DUPLICATED',
      message: `已有同名模板「${template.name}」，请修改银行渠道名或地区。如是该模板所在渠道的另一种格式，请在模板管理的渠道行点【导入子模板】`
    };
  }
  const channel = channels.find((item) => nameKey(item && item.name) === key);
  if (channel) {
    return {
      errorCode: 'TEMPLATE_NAME_CHANNEL_CONFLICT',
      message: `已有同名渠道「${channel.name}」，普通模板与渠道同名会使两者的输出名称相同。如是该渠道的另一种格式，请在渠道行点【导入子模板】，否则请修改银行渠道名或地区`
    };
  }
  return null;
}

// 预检选中的文件登记在 Main，渲染层只拿到 token，确认时不回传路径。每个窗口只保留最新一次预检，超时作废。
function createPendingTemplateImportStore({ now = () => Date.now(), createToken = () => crypto.randomUUID(), ttlMs = PENDING_IMPORT_TTL_MS } = {}) {
  const pending = new Map();

  function prune() {
    const cutoff = now() - ttlMs;
    for (const [token, entry] of pending) {
      if (entry.createdAt < cutoff) pending.delete(token);
    }
  }

  function register({ ownerId, filePath, sourceFileName, headers }) {
    prune();
    for (const [token, entry] of pending) {
      if (entry.ownerId === ownerId) pending.delete(token);
    }
    const importToken = createToken();
    pending.set(importToken, {
      ownerId,
      filePath,
      sourceFileName,
      headers: Array.isArray(headers) ? headers.slice() : [],
      createdAt: now()
    });
    return importToken;
  }

  function peek(importToken, ownerId) {
    prune();
    const entry = pending.get(String(importToken || ''));
    if (!entry || entry.ownerId !== ownerId) return null;
    return { ...entry, headers: entry.headers.slice() };
  }

  function consume(importToken, ownerId) {
    const entry = peek(importToken, ownerId);
    if (entry) pending.delete(String(importToken || ''));
    return entry;
  }

  function discard(importToken, ownerId) {
    const key = String(importToken || '');
    const entry = pending.get(key);
    if (entry && entry.ownerId === ownerId) pending.delete(key);
  }

  return { register, peek, consume, discard, size: () => pending.size };
}

module.exports = {
  ACCOUNT_BANKS_MISSING_MESSAGE,
  createPendingTemplateImportStore,
  findTemplateImportNameConflict,
  normalizeTemplateImportName
};
