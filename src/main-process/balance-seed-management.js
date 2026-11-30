'use strict';

// v3.2.16【余额管理】（v3.2.24 起入口在「设置 → 余额管理」）：按渠道 / 普通模板查看余额种子，修改余额或删除单条种子
//   （spec：changes/v3.2.16/feat/balance-seed-management/spec.md）。
//   - 种子文件按名称的银行段存放（balance-seeds/<银行段>.json），生成账单时按“账号 + 币种”在整个文件里查找，
//     与写入者无关。本模块只用记录上的 templateName 决定某个渠道 / 模板能看到、能改哪些记录，不改变生成时的读取口径。
//   - 只有写入者属于“另一个读同一种子文件的现有渠道 / 普通模板”时才隐藏：渠道可见渠道名与其子模板名写入的记录
//     （含迁移前子模板写的种子），普通模板可见自己写入的记录；写入者为空、已改名或删除、或其现在的归属读的是另一份
//     种子文件的记录，在同一银行段的所有选项下都可见，避免生成仍按账号读取、界面却看不到的种子。
//     “同一文件”按实际文件名判断（与 getBalanceSeedFilePath 同一规范化，再忽略大小写，Windows / macOS 默认不区分）。
//     渠道名、普通模板名是当前输出身份，优先认领；子模板名只认领迁移前的旧记录，与某个输出名重名时让给该输出名。
//   - 修改只改余额：生成方式改为「人工录入」，templateName 改为渠道 / 模板的输出名（与补录一致）。
//   - 修改、删除都先重新读文件，按渲染层带回的原值核对（乐观并发），不一致时不写文件，返回 conflict。

const path = require('node:path');
const { normalizeCell, parseNumericValue } = require('../backend/file-service');
const {
  BALANCE_SEED_GENERATION_METHODS,
  formatBalanceSeedGenerationMethod,
  formatBalanceSeedRecordMethod,
  getBalanceSeedFilePath,
  importBalanceSeedRecords,
  readBalanceSeedRecords,
  readBalanceSeedRecordsStrict,
  splitTemplateName,
  writeBalanceSeedRecords
} = require('../backend/balance-seed-store');
const { readBalanceAdjustmentsStrict } = require('../backend/balance-adjustment-store');
const { BALANCE_IMPORT_COLUMNS } = require('../backend/balance-seed-import');
const { originalBalanceOf } = require('./billflow-automation/balance-carry-forward');
const { bankBalanceMatchesSeed } = require('./balance-check');

const OWNER_KINDS = Object.freeze({ channel: 'channel', template: 'template' });
const CONFLICT_MESSAGE = '余额种子已变化，请刷新后重试';

class BalanceSeedManagementError extends Error {
  constructor(code, message, context = {}) {
    super(message);
    this.name = 'BalanceSeedManagementError';
    this.code = code;
    this.context = context;
  }
}

function ownerLabel(owner) {
  return owner.kind === OWNER_KINDS.channel ? `渠道「${owner.outputName}」` : `模板「${owner.outputName}」`;
}

// 种子文件身份：与 getBalanceSeedFilePath 相同的文件名规范化，再按 NFC 与小写比较。
function seedFileIdentity(bankName) {
  return path.basename(getBalanceSeedFilePath('', bankName)).normalize('NFC').toLowerCase();
}

// 写入者名称 → 现有归属 { key, outputName }。渠道名、普通模板名先认领；子模板名只在未被认领时归所属渠道。
function buildWriterClaims(database, templates) {
  const claims = new Map();
  const claim = (name, key, outputName) => {
    const writer = normalizeCell(name);
    if (writer && !claims.has(writer)) claims.set(writer, { key, outputName: normalizeCell(outputName) });
  };
  (database.listStatementChannels() || []).forEach((channel) => {
    claim(channel.name, `channel:${Number(channel.id)}`, channel.name);
  });
  templates.filter((template) => !(Number(template.channelId) > 0)).forEach((template) => {
    claim(template.name, `template:${Number(template.id)}`, template.name);
  });
  templates.filter((template) => Number(template.channelId) > 0).forEach((template) => {
    claim(template.name, `channel:${Number(template.channelId)}`, template.channelName || template.name);
  });
  return claims;
}

function buildOwner(database, { kind, id, outputName, templates }) {
  const bankName = splitTemplateName(outputName).bankName;
  return {
    kind,
    id,
    key: `${kind}:${id}`,
    outputName,
    bankName,
    fileIdentity: seedFileIdentity(bankName),
    claims: buildWriterClaims(database, templates)
  };
}

// owner 只收 { kind, id }；名称、子模板一律从库里解析，不用渲染层传来的名称。
function resolveSeedOwner(database, owner) {
  const kind = normalizeCell(owner && owner.kind);
  const id = Number(owner && owner.id);
  if (!Object.values(OWNER_KINDS).includes(kind) || !Number.isSafeInteger(id) || id <= 0) {
    throw new BalanceSeedManagementError('BALANCE_SEED_OWNER_INVALID', '请选择渠道或模板', { owner });
  }

  if (kind === OWNER_KINDS.channel) {
    const channel = database.getStatementChannel(id);
    const outputName = normalizeCell(channel && channel.name);
    if (!outputName) {
      throw new BalanceSeedManagementError('BALANCE_SEED_OWNER_NOT_FOUND', '未找到对应渠道，请刷新后重试', { owner });
    }
    return buildOwner(database, { kind, id, outputName, templates: database.listTemplates() || [] });
  }

  const template = database.getTemplate(id);
  const outputName = normalizeCell(template && template.name);
  if (!outputName) {
    throw new BalanceSeedManagementError('BALANCE_SEED_OWNER_NOT_FOUND', '未找到对应模板，请刷新后重试', { owner });
  }
  if (Number(template.channelId) > 0) {
    throw new BalanceSeedManagementError(
      'BALANCE_SEED_OWNER_IN_CHANNEL',
      `模板「${outputName}」属于渠道「${normalizeCell(template.channelName)}」，请选择该渠道`,
      { owner }
    );
  }
  return buildOwner(database, { kind, id, outputName, templates: database.listTemplates() || [] });
}

function isVisibleToOwner(record, owner) {
  const claim = owner.claims.get(normalizeCell(record.templateName));
  if (!claim || claim.key === owner.key) return true;
  return seedFileIdentity(splitTemplateName(claim.outputName).bankName) !== owner.fileIdentity;
}

function describeOwner(owner, storageRoot) {
  return {
    kind: owner.kind,
    id: owner.id,
    name: owner.outputName,
    bankName: owner.bankName,
    seedFileName: path.basename(getBalanceSeedFilePath(storageRoot, owner.bankName))
  };
}

// fileIdentity：这条记录所在种子文件的身份，渲染层随原值带回，写入时核对（见 matchesExpected）。
function toPublicRecord(record, owner) {
  return {
    merchantId: record.merchantId,
    currency: record.currency,
    billDate: record.billDate,
    endBalance: record.endBalance,
    generationMethod: record.generationMethod,
    // v3.2.24：界面显示用的名称（「账单里的余额」显示为「明细账单里的余额」）；generationMethod 仍是文件原值，用于写入前核对
    //   v3.2.25：自动化无交易结转的记录显示「自动结转」（持久化的生成方式仍是「通过发生额计算」）
    generationMethodLabel: formatBalanceSeedRecordMethod(record),
    templateName: record.templateName,
    updatedAt: record.updatedAt,
    fileIdentity: owner.fileIdentity
  };
}

// v3.2.18（spec：changes/v3.2.18/feat/template-import-naming/spec.md D3）：账期由近到远，
// 即日期从新到旧；同一天按账户号、币种升序。渲染层按收到的顺序显示，筛选不改变顺序。
function compareForDisplay(left, right) {
  return right.billDate.localeCompare(left.billDate)
    || left.merchantId.localeCompare(right.merchantId)
    || left.currency.localeCompare(right.currency);
}

function listOwnerSeeds({ database, storageRoot, owner }) {
  const resolved = resolveSeedOwner(database, owner);
  const records = readBalanceSeedRecords(storageRoot, resolved.bankName)
    .filter((record) => isVisibleToOwner(record, resolved))
    .sort(compareForDisplay)
    .map((record) => toPublicRecord(record, resolved));
  return { owner: describeOwner(resolved, storageRoot), records };
}

// v3.2.25 Billflow 自动化（无交易结转、余额账单合成）：按与余额管理页相同的归属口径（isVisibleToOwner）取出该渠道 / 模板
//   的记录，返回文件里的原始记录（含 carryForward 标记）。无损读取：文件里有读不出来的记录时报错，不据残缺的记录结转。
function readOwnerSeedRecords({ database, storageRoot, owner }) {
  const resolved = resolveSeedOwner(database, owner);
  const records = readBalanceSeedRecordsStrict(storageRoot, resolved.bankName)
    .filter((record) => isVisibleToOwner(record, resolved));
  return {
    owner: {
      kind: resolved.kind,
      id: resolved.id,
      key: resolved.key,
      outputName: resolved.outputName,
      bankName: resolved.bankName,
      fileIdentity: resolved.fileIdentity
    },
    records
  };
}

function normalizeKey(key) {
  return {
    merchantId: normalizeCell(key && key.merchantId),
    currency: normalizeCell(key && key.currency),
    billDate: normalizeCell(key && key.billDate)
  };
}

function sameKey(record, key) {
  return record.merchantId === key.merchantId
    && record.currency === key.currency
    && record.billDate === key.billDate;
}

// 渲染层带回列表里的原值；任一字段与文件当前值不同即视为期间已被生成、补录或另一次修改改过。
//   还须是同一份种子文件：列表读取后渠道 / 模板跨银行段改名时，当前解析出的文件已换成另一份，
//   即使另一份文件里恰有字段相同的记录（如旧格式记录），也不能改到它。
function matchesExpected(record, expected, owner) {
  if (!expected || typeof expected !== 'object') return false;
  return normalizeCell(expected.fileIdentity) === owner.fileIdentity
    && parseNumericValue(expected.endBalance) === record.endBalance
    && normalizeCell(expected.generationMethod) === record.generationMethod
    && normalizeCell(expected.templateName) === record.templateName
    && normalizeCell(expected.updatedAt) === record.updatedAt;
}

// 读文件并定位当前 owner 可见、未被改过的那一条；不满足时返回 conflict 结果。
function locateSeed({ database, storageRoot, payload }) {
  const owner = resolveSeedOwner(database, payload && payload.owner);
  const key = normalizeKey(payload && payload.key);
  if (!key.merchantId || !key.billDate) {
    throw new BalanceSeedManagementError('BALANCE_SEED_KEY_INVALID', '缺少账户号或日期，请刷新后重试', { key });
  }
  const records = readBalanceSeedRecords(storageRoot, owner.bankName);
  const matchedIndexes = records
    .map((record, index) => (sameKey(record, key) ? index : -1))
    .filter((index) => index >= 0);
  if (matchedIndexes.length > 1) {
    throw new BalanceSeedManagementError(
      'BALANCE_SEED_DUPLICATE',
      '种子文件中同一账户号、币种、日期有多条记录，请检查种子文件后重试',
      { key, seedFilePath: getBalanceSeedFilePath(storageRoot, owner.bankName) }
    );
  }
  const index = matchedIndexes.length ? matchedIndexes[0] : -1;
  const record = index >= 0 ? records[index] : null;
  if (!record || !isVisibleToOwner(record, owner) || !matchesExpected(record, payload.expected, owner)) {
    return { conflict: true, owner, key };
  }
  return { conflict: false, owner, key, records, index, record };
}

function conflictResult(storageRoot, located) {
  return {
    status: 'conflict',
    message: CONFLICT_MESSAGE,
    owner: describeOwner(located.owner, storageRoot)
  };
}

function updateOwnerSeed({ database, storageRoot, payload, now = new Date() }) {
  const endBalance = parseNumericValue(payload && payload.endBalance);
  // 超出数值范围的输入解析为 Infinity，写回时会被种子库当作无效记录过滤掉，须在这里拒绝。
  if (endBalance === null || !Number.isFinite(endBalance)) {
    throw new BalanceSeedManagementError('BALANCE_SEED_BALANCE_INVALID', '余额必须是有效数字', {
      endBalance: payload && payload.endBalance
    });
  }
  const located = locateSeed({ database, storageRoot, payload });
  if (located.conflict) return conflictResult(storageRoot, located);

  const { owner, records, index, record } = located;
  if (record.endBalance === endBalance) {
    return {
      status: 'success',
      changed: false,
      message: '余额未变化',
      owner: describeOwner(owner, storageRoot),
      previous: toPublicRecord(record, owner),
      record: toPublicRecord(record, owner)
    };
  }

  const nextRecord = {
    merchantId: record.merchantId,
    currency: record.currency,
    billDate: record.billDate,
    endBalance,
    templateName: owner.outputName,
    generationMethod: BALANCE_SEED_GENERATION_METHODS.manual,
    updatedAt: now.toISOString()
  };
  const nextRecords = records.slice();
  nextRecords[index] = nextRecord;
  const filePath = writeBalanceSeedRecords(storageRoot, owner.bankName, nextRecords);
  return {
    status: 'success',
    changed: true,
    message: '余额种子已修改',
    owner: describeOwner(owner, storageRoot),
    ownerLabel: ownerLabel(owner),
    filePath,
    previous: toPublicRecord(record, owner),
    record: toPublicRecord(nextRecord, owner)
  };
}

function deleteOwnerSeed({ database, storageRoot, payload }) {
  const located = locateSeed({ database, storageRoot, payload });
  if (located.conflict) return conflictResult(storageRoot, located);

  const { owner, records, index, record } = located;
  const nextRecords = records.filter((_item, itemIndex) => itemIndex !== index);
  const filePath = writeBalanceSeedRecords(storageRoot, owner.bankName, nextRecords);
  return {
    status: 'success',
    message: '余额种子已删除',
    owner: describeOwner(owner, storageRoot),
    ownerLabel: ownerLabel(owner),
    filePath,
    previous: toPublicRecord(record, owner)
  };
}

// 界面记录（toPublicRecord）的生成方式显示名（结转记录为「自动结转」）；没有显示名时按生成方式取。
function publicMethodLabel(record) {
  return (record && record.generationMethodLabel) || formatBalanceSeedGenerationMethod(record && record.generationMethod);
}

// 活动日志：修改记原值 → 新值与原生成方式、原写入者，删除记被删记录的全部内容，便于事后核对与恢复。
function buildBalanceSeedActivityLog(action, result) {
  const previous = result.previous;
  const keyLines = [
    `所属：${result.ownerLabel}`,
    `种子文件：${result.filePath}`,
    `账户号：${previous.merchantId}`,
    `币种：${previous.currency || '（空）'}`,
    `日期：${previous.billDate}`
  ];
  const writerLine = `原写入者：${previous.templateName || '（空）'}`;
  if (action === 'update') {
    return {
      message: '修改余额种子成功',
      details: [
        ...keyLines,
        `余额：${previous.endBalance} → ${result.record.endBalance}`,
        `生成方式：${publicMethodLabel(previous)} → ${publicMethodLabel(result.record)}`,
        writerLine
      ]
    };
  }
  return {
    message: '删除余额种子成功',
    details: [...keyLines, `余额：${previous.endBalance}`, `生成方式：${publicMethodLabel(previous)}`, writerLine]
  };
}

// ---- v3.2.25【导入余额】（spec：changes/v3.2.25/feat/billflow-automation/spec.md §10）----
//   文件为「银行原始日终余额信息」（读取与逐行解析见 backend/balance-seed-import.js）。按所选渠道 / 模板的银行名、开户地
//   （输出名称「银行名-所在地」拆分，与补录页【导入余额文件】同口径）取出属于本渠道的行，账号与账期不限；
//   每行与余额管理里同一 账号 + 币种 + 日期 的记录比对：没有 → 新增；有且银行原值口径下余额不同 → 替换；相同 → 不动。
//   导入的余额按银行原值使用（生成方式「人工录入」）。本模块只做预检与写入，文件选择、预检结果的暂存在 main.js。

const IMPORT_ROW_STATUS = Object.freeze({ add: 'add', replace: 'replace', same: 'same' });
const IMPORT_CONFLICT_MESSAGE = '余额管理里的记录在确认期间已变化，本次没有导入，请重新导入';
const IMPORT_LOG_ACCOUNT_LIMIT = 20;

// 银行名、开户地按去首尾空格、不区分大小写比较（与 balance-seed-import.js 的 compareKey 同口径）。
function identityKey(value) {
  return normalizeCell(value).toUpperCase();
}

function seedKeyOf(record) {
  return JSON.stringify([record.merchantId, record.currency, record.billDate]);
}

function maskAccountForLog(merchantId) {
  const text = normalizeCell(merchantId);
  return text.length > 4 ? `****${text.slice(-4)}` : `（${text.length} 位）`;
}

// records：parseBalanceSeedImportRows 的结果。currencyCodes：币种映射表的英文代码（传入时币种须是其中之一）。
// 返回 { preview, plan }：preview 给界面展示；plan 留在主进程，确认时只按它写入（界面只带回要导入的行号）。
function previewOwnerSeedImport({ database, storageRoot, owner, records, skippedRowCount = 0, currencyCodes = null, now = new Date() }) {
  const resolved = resolveSeedOwner(database, owner);
  // 日终余额不会晚于今天（本机日期）：账期写错成将来的日期时，导入后会成为该账号最新的一条余额
  const pad = (value) => String(value).padStart(2, '0');
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const group = splitTemplateName(resolved.outputName);
  const groupBankKey = identityKey(group.bankName);
  const groupLocationKey = identityKey(group.location);
  const codeLookup = Array.isArray(currencyCodes)
    ? new Set(currencyCodes.map((code) => normalizeCell(code).toUpperCase()).filter(Boolean))
    : null;
  const existing = readBalanceSeedRecordsStrict(storageRoot, resolved.bankName);
  const adjustments = readBalanceAdjustmentsStrict(storageRoot, resolved.bankName);
  const existingByKey = new Map();
  existing.forEach((record) => {
    const key = seedKeyOf(record);
    if (!existingByKey.has(key)) existingByKey.set(key, []);
    existingByKey.get(key).push(record);
  });

  const blocked = [];
  let foreignRowCount = 0;
  const candidates = new Map();
  const unreadableBalanceRowsByKey = new Map();
  (Array.isArray(records) ? records : []).forEach((record) => {
    if (!record) return;
    const unreadable = { ...(record.unreadableFields || {}) };
    // 本渠道的银行名 / 开户地不为空、文件行的为空：可能是漏填或没读到，不能断定是另一开户地，按读不出处理
    if (groupBankKey && !unreadable.bankName && normalizeCell(record.bankName) === '') unreadable.bankName = '为空';
    if (groupLocationKey && !unreadable.location && normalizeCell(record.location) === '') unreadable.location = '为空';
    const bankDiffers = !unreadable.bankName && identityKey(record.bankName) !== groupBankKey;
    const locationDiffers = !unreadable.location && identityKey(record.location) !== groupLocationKey;
    // 能确认不是本渠道的行：不导入、不逐行列出，只计数
    if (bankDiffers || locationDiffers) {
      foreignRowCount += 1;
      return;
    }
    const base = {
      rowNumbers: [record.rowNumber],
      billDate: record.billDate || '',
      merchantId: record.merchantId || '',
      currency: record.currency || ''
    };
    const unreadableKeys = Object.keys(unreadable);
    if (unreadableKeys.length) {
      // 只有余额读不出、账号 + 币种 + 账期都读得出的行：记下它的键。同一键的其他行也不能导入——这一行的余额没读出来，
      //   不知道与它们是否相同（口径同余额校验 consolidateBalanceStatementRows）
      if (unreadableKeys.every((name) => name === 'endBalance') && record.merchantId && record.currency && record.billDate) {
        const key = seedKeyOf(record);
        if (!unreadableBalanceRowsByKey.has(key)) unreadableBalanceRowsByKey.set(key, []);
        unreadableBalanceRowsByKey.get(key).push(record.rowNumber);
      }
      blocked.push({
        ...base,
        reason: unreadableKeys.map((key) => `${BALANCE_IMPORT_COLUMNS[key] || key}读不出（${unreadable[key]}）`).join('、')
      });
      return;
    }
    if (codeLookup && !codeLookup.has(record.currency)) {
      blocked.push({ ...base, reason: `币种「${record.currency}」不是币种映射表里的英文代码` });
      return;
    }
    if (record.billDate > today) {
      blocked.push({ ...base, reason: `账期 ${record.billDate} 晚于今天，请核对文件里的账单日期` });
      return;
    }
    const key = seedKeyOf(record);
    if (!candidates.has(key)) candidates.set(key, []);
    candidates.get(key).push(record);
  });

  const rows = [];
  candidates.forEach((sameKey, key) => {
    const [first] = sameKey;
    const base = {
      rowNumbers: sameKey.map((record) => record.rowNumber),
      billDate: first.billDate,
      merchantId: first.merchantId,
      currency: first.currency
    };
    const unreadableRows = unreadableBalanceRowsByKey.get(key);
    if (unreadableRows) {
      blocked.push({
        ...base,
        reason: `文件里这一天另有余额读不出的行（第 ${unreadableRows.join('、')} 行），无法确认与本行是否一致，请修正文件后重新导入`
      });
      return;
    }
    // 同一键的多行按文件里的原值比较（不先取整）：差一点也算不同余额，不替用户选，也不让结果取决于行的先后
    const amounts = new Set(sameKey.map((record) => record.endBalance));
    if (amounts.size > 1) {
      blocked.push({ ...base, reason: `文件里这一天有 ${amounts.size} 个不同的余额，请修正文件后重新导入` });
      return;
    }
    const current = existingByKey.get(key) || [];
    if (current.length > 1) {
      blocked.push({ ...base, reason: '余额管理里这一天有多条记录，请先检查余额种子文件' });
      return;
    }
    const row = { ...base, rowNumber: first.rowNumber, endBalance: first.endBalance };
    if (!current.length) {
      rows.push({ ...row, status: IMPORT_ROW_STATUS.add });
      return;
    }
    const [record] = current;
    if (!isVisibleToOwner(record, resolved)) {
      const claim = resolved.claims.get(normalizeCell(record.templateName));
      blocked.push({
        ...base,
        reason: `余额管理里这一天的余额属于「${(claim && claim.outputName) || record.templateName}」，请在对应的渠道下处理`
      });
      return;
    }
    // 文件的余额是银行原值：与已有记录的银行原值比较（生成的记录先扣回截至其日期的余额附加值）。是否相同用余额校验的
    //   同一个函数判断（十进制精确差额，|差额| < 0.005），两处对同一组数字的结论一致
    const original = originalBalanceOf(record, adjustments);
    const previous = {
      endBalance: record.endBalance,
      originalBalance: original,
      generationMethod: record.generationMethod,
      generationMethodLabel: formatBalanceSeedRecordMethod(record),
      templateName: record.templateName,
      updatedAt: record.updatedAt
    };
    rows.push({
      ...row,
      status: bankBalanceMatchesSeed(first.endBalance, record, adjustments) ? IMPORT_ROW_STATUS.same : IMPORT_ROW_STATUS.replace,
      previous
    });
  });

  rows.sort(compareForDisplay);
  rows.forEach((row, index) => { row.id = index + 1; });
  blocked.sort((left, right) => left.rowNumbers[0] - right.rowNumbers[0]);
  const count = (status) => rows.filter((row) => row.status === status).length;
  const preview = {
    owner: describeOwner(resolved, storageRoot),
    bankName: group.bankName,
    location: group.location,
    rows: rows.map((row) => ({
      id: row.id,
      rowNumber: row.rowNumber,
      billDate: row.billDate,
      merchantId: row.merchantId,
      currency: row.currency,
      endBalance: row.endBalance,
      status: row.status,
      ...(row.previous ? {
        previous: {
          endBalance: row.previous.endBalance,
          originalBalance: row.previous.originalBalance,
          generationMethodLabel: row.previous.generationMethodLabel
        }
      } : {})
    })),
    blocked,
    addCount: count(IMPORT_ROW_STATUS.add),
    replaceCount: count(IMPORT_ROW_STATUS.replace),
    sameCount: count(IMPORT_ROW_STATUS.same),
    foreignRowCount,
    skippedRowCount: Number(skippedRowCount) || 0
  };
  const plan = {
    // 文件里读到的全部账号（含未导入、未勾选的行）：活动日志里的文件名、所属名称按它们脱敏
    fileAccounts: [...new Set((Array.isArray(records) ? records : [])
      .map((record) => normalizeCell(record && record.merchantId)).filter(Boolean))],
    ownerKey: resolved.key,
    outputName: resolved.outputName,
    fileIdentity: resolved.fileIdentity,
    rows: new Map(rows
      .filter((row) => row.status !== IMPORT_ROW_STATUS.same)
      .map((row) => [row.id, {
        merchantId: row.merchantId,
        currency: row.currency,
        billDate: row.billDate,
        endBalance: row.endBalance,
        expected: row.previous
          ? {
            endBalance: row.previous.endBalance,
            generationMethod: row.previous.generationMethod,
            templateName: row.previous.templateName,
            updatedAt: row.previous.updatedAt
          }
          : null
      }]))
  };
  return { preview, plan };
}

// rowIds：用户确认要导入的行（预检里「新增」「替换」行的 id）。只写 plan 里有的行；渠道 / 模板在确认期间改名、换了
//   余额文件，或任何一条要写的记录已变化时整批不写。
function applyOwnerSeedImport({ database, storageRoot, owner, plan, rowIds, now = new Date() }) {
  const resolved = resolveSeedOwner(database, owner);
  if (!plan || plan.ownerKey !== resolved.key || plan.outputName !== resolved.outputName
    || plan.fileIdentity !== resolved.fileIdentity) {
    return { status: 'conflict', message: IMPORT_CONFLICT_MESSAGE, owner: describeOwner(resolved, storageRoot) };
  }
  const ids = [...new Set((Array.isArray(rowIds) ? rowIds : []).map((id) => Number(id)))];
  if (!ids.length || ids.some((id) => !plan.rows.has(id))) {
    throw new BalanceSeedManagementError('BALANCE_SEED_IMPORT_SELECTION_INVALID', '请选择要导入的余额', { rowIds });
  }
  const entries = ids.map((id) => ({ ...plan.rows.get(id), templateName: resolved.outputName }));
  const result = importBalanceSeedRecords(storageRoot, resolved.bankName, entries, {
    generationMethod: BALANCE_SEED_GENERATION_METHODS.manual,
    now
  });
  if (result.conflicts.length) {
    return { status: 'conflict', message: IMPORT_CONFLICT_MESSAGE, owner: describeOwner(resolved, storageRoot) };
  }
  const written = [...result.added, ...result.replaced.map((item) => item.record)];
  const dates = written.map((record) => record.billDate).sort();
  return {
    status: 'success',
    message: `已导入 ${written.length} 条余额（新增 ${result.added.length} 条，替换 ${result.replaced.length} 条）`,
    owner: describeOwner(resolved, storageRoot),
    ownerLabel: ownerLabel(resolved),
    filePath: result.filePath,
    backupLeftPath: result.backupLeftPath,
    addedCount: result.added.length,
    replacedCount: result.replaced.length,
    dateFrom: dates[0] || '',
    dateTo: dates[dates.length - 1] || '',
    accounts: [...new Set(written.map((record) => JSON.stringify([record.merchantId, record.currency])))]
      .map((key) => JSON.parse(key)).map(([merchantId, currency]) => ({ merchantId, currency })),
    replaced: result.replaced.map(({ previous, record }) => ({
      merchantId: record.merchantId,
      currency: record.currency,
      billDate: record.billDate,
      previousMethodLabel: formatBalanceSeedRecordMethod(previous)
    }))
  };
}

// 活动日志：不写完整账号与余额（账号只留末 4 位）；被替换记录的原生成方式按种类计数，便于事后核对。
//   maskText：按文件里读到的全部账号给文件名、所属名称脱敏（渠道或文件以账号命名时）。
function buildBalanceSeedImportActivityLog(result, { fileName = '', maskText = (text) => text } = {}) {
  const methodCounts = new Map();
  result.replaced.forEach((item) => {
    methodCounts.set(item.previousMethodLabel, (methodCounts.get(item.previousMethodLabel) || 0) + 1);
  });
  const shown = result.accounts.slice(0, IMPORT_LOG_ACCOUNT_LIMIT)
    .map((account) => `${maskAccountForLog(account.merchantId)} ${account.currency || '（空）'}`);
  return {
    message: '导入余额成功',
    details: [
      `所属：${maskText(result.ownerLabel)}`,
      ...(fileName ? [`文件：${maskText(fileName)}`] : []),
      `新增：${result.addedCount} 条`,
      `替换：${result.replacedCount} 条`,
      ...(methodCounts.size
        ? [`被替换记录的原生成方式：${[...methodCounts].map(([label, total]) => `${label} ${total} 条`).join('、')}`]
        : []),
      `账期：${result.dateFrom}${result.dateTo && result.dateTo !== result.dateFrom ? ` ~ ${result.dateTo}` : ''}`,
      `账号：${result.accounts.length} 个（${shown.join('、')}${result.accounts.length > shown.length ? ' 等' : ''}）`,
      '生成方式：人工录入',
      ...(result.backupLeftPath ? ['导入前的备份未能删除，已保留在余额种子目录'] : [])
    ]
  };
}

module.exports = {
  BalanceSeedManagementError,
  CONFLICT_MESSAGE,
  IMPORT_CONFLICT_MESSAGE,
  IMPORT_ROW_STATUS,
  applyOwnerSeedImport,
  buildBalanceSeedActivityLog,
  buildBalanceSeedImportActivityLog,
  deleteOwnerSeed,
  listOwnerSeeds,
  previewOwnerSeedImport,
  readOwnerSeedRecords,
  resolveSeedOwner,
  updateOwnerSeed
};
