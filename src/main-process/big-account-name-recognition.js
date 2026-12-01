'use strict';

// v3.2.25：按文件名 / 单一 Sheet 的 Sheet 名识别大账号与币种（个性化映射设置「优先识读文件名/sheet名」）。
//   纯函数，不读写文件与数据库。规则见 changes/v3.2.25/feat/statement-filename-account-recognition/spec.md §3。

const path = require('node:path');
const { normalizeMaintainedBigAccounts, stripSpecialCharsForMatch } = require('./big-account-recognition');

const NAME_SOURCE_KINDS = Object.freeze({ fileName: 'file-name', sheetName: 'sheet-name' });
const NAME_SOURCE_LABELS = Object.freeze({ 'file-name': '文件名', 'sheet-name': 'Sheet 名' });

function normalizeText(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

function isAsciiDigit(char) {
  return char >= '0' && char <= '9';
}

function isAsciiLetter(char) {
  return (char >= 'A' && char <= 'Z') || (char >= 'a' && char <= 'z');
}

// 账号在名称中须是完整的一段：账号以数字开头（结尾）时，名称里紧挨着的前（后）一个字符不能是数字；以英文字母开头（结尾）
//   时不能是英文字母。1234567 不命中 91234567、12345678，可命中 1234567USD、招行1234567。其余字符（下划线、空格、中文
//   等）都算分隔。
function isBoundary(edgeChar, neighborChar) {
  if (!neighborChar) return true;
  if (isAsciiDigit(edgeChar)) return !isAsciiDigit(neighborChar);
  if (isAsciiLetter(edgeChar)) return !isAsciiLetter(neighborChar);
  return true;
}

// 在 text 中找出 ids 的全部完整出现（原文精确一致，区分大小写，不做去分隔符的模糊匹配）
function findAccountIdHits(text, ids = []) {
  const source = normalizeText(text);
  const hits = [];
  if (!source) return hits;
  Array.from(new Set((Array.isArray(ids) ? ids : []).map(normalizeText).filter((id) => id !== ''))).forEach((id) => {
    let from = 0;
    while (from <= source.length - id.length) {
      const start = source.indexOf(id, from);
      if (start === -1) break;
      const end = start + id.length;
      if (isBoundary(id[0], source[start - 1]) && isBoundary(id[id.length - 1], source[end])) {
        hits.push({ start, end, id });
      }
      from = start + 1;
    }
  });
  return hits;
}

// 一个命中被另一个更长的命中完整覆盖时只留更长的（如同时维护了 1234567 与 1234567-01，名称里是 1234567-01）
function dropCoveredHits(hits) {
  return hits.filter((hit) => !hits.some((other) => (
    other !== hit
      && other.start <= hit.start && other.end >= hit.end
      && (other.end - other.start) > (hit.end - hit.start)
  )));
}

// 名称里的币种：连续的英文字母整段（两侧不是英文字母）恰为已知币种代码，不分大小写；与账号命中重叠的不算
function findCurrencyTokens(text, knownCodes, accountHits = []) {
  const source = normalizeText(text);
  const tokens = [];
  const pattern = /[A-Za-z]+/g;
  let match = pattern.exec(source);
  while (match) {
    const start = match.index;
    const end = start + match[0].length;
    const code = match[0].toUpperCase();
    const overlapsAccount = accountHits.some((hit) => start < hit.end && end > hit.start);
    if (!overlapsAccount && knownCodes.has(code)) tokens.push(code);
    match = pattern.exec(source);
  }
  return Array.from(new Set(tokens));
}

// 账户映射（网银账单账户号 → 清结算系统银行账号）在名称中的命中，映射时预先算好，识别时不再需要账户映射
function findBridgeHits(text, accountMappingByBankId = {}) {
  const clearingByBankId = new Map();
  Object.entries(accountMappingByBankId || {}).forEach(([bankId, mapping]) => {
    const normalizedBankId = normalizeText(bankId);
    const clearingAccountId = normalizeText(mapping && mapping.clearingAccountId);
    if (normalizedBankId && clearingAccountId) clearingByBankId.set(normalizedBankId, clearingAccountId);
  });
  return findAccountIdHits(text, Array.from(clearingByBankId.keys())).map((hit) => Object.freeze({
    start: hit.start,
    end: hit.end,
    clearingAccountId: clearingByBankId.get(hit.id)
  }));
}

// sheetNames：读取结果上的工作簿全部 Sheet 名（纯文本 csv 为 [null]）。恰好一个且有名字时才记 Sheet 名
// contentBridgeClearingIds：表头上方的内容经账户映射换出的全部清结算账号（各段、精确与模糊命中都算），供核对与名称是否一致
function buildBigAccountNameSources({ filePath, sheetNames = null, accountMappingByBankId = {}, contentBridgeClearingIds = [] } = {}) {
  const sources = [];
  const fileBaseName = path.basename(String(filePath || ''));
  const fileNameText = normalizeText(path.basename(fileBaseName, path.extname(fileBaseName)));
  if (fileNameText) {
    sources.push(Object.freeze({
      kind: NAME_SOURCE_KINDS.fileName,
      text: fileNameText,
      bridgeHits: Object.freeze(findBridgeHits(fileNameText, accountMappingByBankId))
    }));
  }
  const names = Array.isArray(sheetNames) ? sheetNames : [];
  const sheetNameText = names.length === 1 ? normalizeText(names[0]) : '';
  if (sheetNameText) {
    sources.push(Object.freeze({
      kind: NAME_SOURCE_KINDS.sheetName,
      text: sheetNameText,
      bridgeHits: Object.freeze(findBridgeHits(sheetNameText, accountMappingByBankId))
    }));
  }
  return Object.freeze({
    version: 1,
    sources: Object.freeze(sources),
    contentBridgeClearingIds: Object.freeze(Array.from(new Set(
      (Array.isArray(contentBridgeClearingIds) ? contentBridgeClearingIds : []).map(normalizeText).filter((id) => id !== '')
    )))
  });
}

// 在一段名称里识别大账号 / 币种。返回 status：
//   ok        —— 唯一确定账号与币种
//   none      —— 名称里没有已维护的账号
//   ambiguous —— 有账号但不能唯一确定（reason：multiple-accounts / unmaintained-account / currency-missing /
//                currency-mismatch / multiple-currencies）
function recognizeBigAccountFromText({ text, bridgeHits = [], maintainedBigAccounts = [], currencyCodes = [] } = {}) {
  const options = normalizeMaintainedBigAccounts(maintainedBigAccounts);
  const maintainedIds = Array.from(new Set(options.map((option) => option.merchantId)));
  const maintainedIdSet = new Set(maintainedIds);
  const hits = findAccountIdHits(text, maintainedIds)
    .map((hit) => ({ start: hit.start, end: hit.end, merchantId: hit.id }))
    // 账户映射换出的清结算账号没有维护（原文不在大账号库里）的命中也留下参与覆盖判断：映射表已说明这段名称是哪个账户，
    //   不能当它不存在而退回到它里面较短的已维护账号（如 1234567-01 → 9999999 未维护，库里只有 1234567）
    .concat((Array.isArray(bridgeHits) ? bridgeHits : [])
      .filter((hit) => hit && normalizeText(hit.clearingAccountId) !== '')
      .map((hit) => ({ start: hit.start, end: hit.end, merchantId: normalizeText(hit.clearingAccountId) })));
  const keptHits = dropCoveredHits(hits);
  const merchantIds = Array.from(new Set(keptHits.map((hit) => hit.merchantId)));
  if (!merchantIds.length) return { status: 'none' };
  if (merchantIds.length > 1) return { status: 'ambiguous', reason: 'multiple-accounts' };
  // 名称指向的账号没有维护：识别不出，由确认页的原有流程提示
  if (!maintainedIdSet.has(merchantIds[0])) return { status: 'ambiguous', reason: 'unmaintained-account' };

  const merchantId = merchantIds[0];
  const accountCurrencies = Array.from(new Set(options
    .filter((option) => option.merchantId === merchantId)
    .map((option) => option.currency)
    .filter((currency) => currency !== '')));
  // 没有维护币种的账号在确认页也选不了，不自动识别
  if (!accountCurrencies.length) return { status: 'ambiguous', reason: 'currency-missing' };

  const knownCodes = new Set((Array.isArray(currencyCodes) ? currencyCodes : [])
    .concat(options.map((option) => option.currency))
    .map((code) => normalizeText(code).toUpperCase())
    .filter((code) => code !== ''));
  const tokens = findCurrencyTokens(text, knownCodes, keptHits);
  if (tokens.length > 1) return { status: 'ambiguous', reason: 'multiple-currencies' };
  if (tokens.length === 1) {
    const currency = accountCurrencies.find((item) => item.toUpperCase() === tokens[0]);
    if (!currency) return { status: 'ambiguous', reason: 'currency-mismatch' };
    return { status: 'ok', merchantId, currency };
  }
  if (accountCurrencies.length === 1) return { status: 'ok', merchantId, currency: accountCurrencies[0] };
  return { status: 'ambiguous', reason: 'currency-missing' };
}

// text 中 needle 的全部出现位置（普通子串，不看两侧字符）
function findSubstringSpans(text, needle) {
  const spans = [];
  if (!text || !needle) return spans;
  let from = 0;
  while (from <= text.length - needle.length) {
    const start = text.indexOf(needle, from);
    if (start === -1) break;
    spans.push({ start, end: start + needle.length });
    from = start + 1;
  }
  return spans;
}

// 一段内容文本里是否出现了名称识别结果以外的已维护账号。另一个账号的出现只有被名称识别出的账号的某次出现完整包住、
//   且比它短时才不算（如内容写的是 1234567-01，名称识别出的也是 1234567-01，其中的 1234567 不另算）；部分重叠、
//   一样长（去分隔符后同值的两个不同账号）都算出现了另一个账号。
function mentionsOtherAccount(text, recognized, others) {
  const recognizedSpans = findSubstringSpans(text, recognized);
  return others.some((other) => findSubstringSpans(text, other).some((span) => !recognizedSpans.some((own) => (
    own.start <= span.start && own.end >= span.end && (own.end - own.start) > (span.end - span.start)
  ))));
}

// 名称识别出的账号 / 币种与账单内容是否一致。content 为账单内容里与账户归属有关的信息（都可缺省）：
//   unverifiable       —— 内容里有无法核对原值的长数字（可能正是另一个账号）
//   merchantIds        —— 内容里换出 / 读出的账号：经账户映射换出的清结算账号（含未维护的）、各行已映射出的 MerchantId
//   extractedMerchantIds —— 按内容直接识别出的账号（与确认页【提取大账号顺序】同一口径，含模糊命中）
//   currencies         —— 各行已映射出的 Currency
//   headerCells        —— 表头上方各单元格的文本
//   knownMerchantIds   —— 已维护的全部大账号（整批候选），用来在 headerCells 里找名称以外的账号
// 返回冲突原因（content-unverifiable / content-account / content-currency / content-other-account），没有冲突返回 ''。
//   只要内容里出现了与名称不同的账号或币种就算冲突，不取决于内容里各账号、维护列表里各账号的先后顺序。
function findNameRecognitionContentConflict({ merchantId, currency } = {}, content = null) {
  if (!content) return '';
  if (content.unverifiable) return 'content-unverifiable';
  const recognizedId = normalizeText(merchantId);
  const recognizedCurrency = normalizeText(currency).toUpperCase();
  const listOf = (values) => (Array.isArray(values) ? values : []).map(normalizeText).filter((value) => value !== '');
  if (listOf(content.merchantIds).some((id) => id !== recognizedId)) return 'content-account';
  if (listOf(content.currencies).some((code) => code.toUpperCase() !== recognizedCurrency)) return 'content-currency';

  // 表头上方的文本：原文与去分隔符后（与按内容识别同一口径）各找一遍。账号是否相同按原文判断，去分隔符后同值的两个
  //   维护账号（如 123-456 与 123456）仍是两个账号
  const strippedRecognized = stripSpecialCharsForMatch(recognizedId);
  const otherIds = Array.from(new Set(listOf(content.knownMerchantIds).filter((id) => id !== recognizedId)));
  const strippedOtherIds = Array.from(new Set(otherIds.map((id) => stripSpecialCharsForMatch(id)).filter((id) => id !== '')));
  const mentionsOther = listOf(content.headerCells).some((cell) => (
    mentionsOtherAccount(cell, recognizedId, otherIds)
      || mentionsOtherAccount(stripSpecialCharsForMatch(cell), strippedRecognized, strippedOtherIds)
  ));
  if (mentionsOther) return 'content-other-account';
  // 按内容直接识别出的账号不是名称里的账号：冲突。它是名称里账号的一部分时（如库里同时有 1234567 与 1234567-01，
  //   模糊识别按维护顺序可能给出较短的那个）不单独作数，是否另有账号已由上面按出现位置判断
  const extractedConflict = listOf(content.extractedMerchantIds).some((id) => (
    id !== recognizedId && !(strippedRecognized && strippedRecognized.includes(stripSpecialCharsForMatch(id)))
  ));
  return extractedConflict ? 'content-account' : '';
}

// 先文件名、后 Sheet 名；前一个来源里有账号但不能唯一确定时即判为识别不出，不再看后一个来源。
//   给了 content 时，名称唯一确定的结果还须与账单内容一致，否则返回 status: 'conflict'（见 findNameRecognitionContentConflict）
function recognizeBigAccountFromNameSources({ nameSources, maintainedBigAccounts = [], currencyCodes = [], content = null } = {}) {
  const sources = nameSources && Array.isArray(nameSources.sources) ? nameSources.sources : [];
  for (const source of sources) {
    const result = recognizeBigAccountFromText({
      text: source && source.text,
      bridgeHits: source && source.bridgeHits,
      maintainedBigAccounts,
      currencyCodes
    });
    if (result.status === 'none') continue;
    if (result.status !== 'ok') return { ...result, source: source.kind };
    const conflict = findNameRecognitionContentConflict(result, content ? {
      ...content,
      merchantIds: (Array.isArray(content.merchantIds) ? content.merchantIds : [])
        .concat(nameSources && Array.isArray(nameSources.contentBridgeClearingIds) ? nameSources.contentBridgeClearingIds : [])
    } : null);
    return conflict
      ? { status: 'conflict', reason: conflict, source: source.kind }
      : { ...result, source: source.kind };
  }
  return { status: 'none' };
}

module.exports = {
  NAME_SOURCE_KINDS,
  NAME_SOURCE_LABELS,
  findAccountIdHits,
  buildBigAccountNameSources,
  recognizeBigAccountFromText,
  findNameRecognitionContentConflict,
  recognizeBigAccountFromNameSources
};
