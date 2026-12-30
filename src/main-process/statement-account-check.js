'use strict';

// v3.2.31 网银账单：生成前逐行核对账号、银行账户信息表可用性提示。账号的归属由数据层的 resolveStatementAccountLocation 判断，
//   这里只决定核对哪些行、怎样汇总成一个错误

const path = require('node:path');
const { FileValidationError } = require('../backend/file-service/common');
const { parseNumericValue } = require('../backend/file-service/normalizers');
const { splitName } = require('../backend/database/statement-shared-location-repository');
const { ALL_ACCOUNTS_MAPPING_FIELD } = require('../backend/database/utils');
const { resolveStatementOutputName } = require('./statement-channel-identity');

const normalizeCell = (value) => (value === null || value === undefined ? '' : String(value).trim());

const ROW_ACCOUNT_PROBLEM_LABELS = Object.freeze({
  unmapped: ({ account, currency }) => (currency
    ? `网银账单账户号「${account}」的币种「${currency}」没有在账户映射里维护`
    : `网银账单账户号「${account}」的交易币种为空，账户映射里没有币种留空的行`),
  unassigned: () => '没有分配大账号',
  'source-account-blank': () => '账单里没有账户号，模板的 MerchantId 取自账单列，无法确定清结算账号',
  'currency-blank': ({ account }) => `账号「${account}」的交易币种为空`,
  'account-not-found': ({ account }) => `账号「${account}」不在清结算系统银行账户信息表里`,
  'currency-not-found': ({ account, currency }) => `账号「${account}」在银行账户信息表里没有币种「${currency}」`,
  'account-unusable': ({ account, currency }) => `账号「${account}」币种「${currency}」的账户状态不是“正常”，或不参与对账`,
  'account-inactive': ({ account, currency }) => `账号「${account}」币种「${currency}」的账户状态不是“正常”`,
  'not-client': ({ account, currency }) => `账号「${account}」币种「${currency}」在银行账户信息表里不是客资账户或银行内部户`,
  'nature-unsupported': ({ account, currency }) => `账号「${account}」币种「${currency}」在银行账户信息表里的账户性质不是客资、自有或银行内部户`,
  'out-of-scope': ({ account, currency, channels }) => `账号「${account}」币种「${currency}」属于 ${(channels || []).join('、')}，不属于本模板或已勾选的共用地区`,
  ambiguous: ({ account, currency, channels }) => `账号「${account}」币种「${currency}」在银行账户信息表里同时属于 ${(channels || []).join('、')}`,
  'location-changed': ({ account, currency, channels }) => `账号「${account}」币种「${currency}」属于共用地区 ${(channels || []).join('、')}，导入之后共用地区或账户表有变化，请重新导入`
});

// 账户只因为自有、不参与对账而不能用，模板勾选「需要生成自有及其他账户账单」后可用
const OPENABLE_ACCOUNT_HINT = `；要制作这类账户的账单，请在映射关系管理的「个性化映射设置」勾选「${ALL_ACCOUNTS_MAPPING_FIELD}」`;

const STATEMENT_ACCOUNT_AVAILABILITY_LABELS = Object.freeze({
  'not-imported': () => '「设置 → 账户管理」还没有清结算系统银行账户信息表，请点击【导入银行账户信息】导入后重新导入账单',
  'missing-headers': (_name, headers) => `「设置 → 账户管理」的银行账户信息表缺少列「${headers.join('、')}」，请核对后重新【导入银行账户信息】`,
  'invalid-name': (name) => `「${name}」不是「银行渠道名-地区」形式的名称，与银行账户信息表对不上，请在模板管理中【重命名】`,
  'channel-not-found': (name) => `银行账户信息表里没有「${name}」的账户：账户表不是最新的，请在「设置 → 账户管理」点击【导入银行账户信息】；`
    + '名称与账户表的「银行/通道简称」「开户地」不一致，请在模板管理中【重命名】',
  'no-usable-account': (name, _headers, allAccounts) => `银行账户信息表里「${name}」没有可用账户，请核对账户状态是否为“正常”、`
    + (allAccounts
      ? '账户性质是否为客资、自有或银行内部户，以及银行账号与币种'
      : `是否参与对账，以及账户性质、银行账号与币种；要制作自有、不参与对账账户的账单，请在映射关系管理勾选「${ALL_ACCOUNTS_MAPPING_FIELD}」`)
});

function createStatementAccountCheck({ database, maskAccounts, readTemplateAccountValues }) {
  // 生成前逐行核对账号（v3.2.31，spec changes/v3.2.31/feat/statement-account-table/spec.md §3.3、§3.4；取代只核对「币种取自账单内容」
  //   模板的做法）⚠️ 资金口径：会进入明细的行（收入或支出有非 0 值）不满足时整批不生成，按文件、账号、币种列出行号。
  //   - 所有模板：按币种维护的网银账单账户号没有换出清结算账号的行（rowMetas[].unmappedAccount）；
  //   - MerchantId 取银行账户信息表的模板、勾选了「不同地区共用该模板」的模板：账号与币种都不为空，账号 + 币种在账户表里、正常且
  //     参与对账，并属于本模板（子模板取渠道）或已勾选的共用地区；取账户表的模板还须是客资账户或银行内部户。模板自己勾选了
  //     「需要生成自有及其他账户账单」时，客资、自有账户与银行内部户都可以，不看是否参与对账（v3.2.37）。
  //   条目按自己的模板判断，没有记下模板的按组配置的模板。只读主库，本次核对内按模板缓存。
  function assertRowAccounts({ config, fileEntries = [] } = {}) {
    const configTemplate = config && config.template ? config.template : null;
    const configTemplateId = Number(configTemplate && configTemplate.id || 0);
    const templateCache = new Map();
    const templateOf = (entry) => {
      const templateId = Number(entry.matchedTemplateId || 0) || configTemplateId;
      if (!templateCache.has(templateId)) {
        templateCache.set(templateId, (templateId > 0 && database.getTemplate(templateId)) || configTemplate);
      }
      return templateCache.get(templateId);
    };
    const outputName = config ? (config.outputName || resolveStatementOutputName(configTemplate)) : '';
    const outputLocation = splitName(outputName).location;
    const groups = new Map();
    const accountValues = new Set();
    const involvedTemplates = new Map();
    const isZeroOrBlank = (value) => normalizeCell(value) === '' || parseNumericValue(value) === 0;
    (Array.isArray(fileEntries) ? fileEntries : []).forEach((entry) => {
      if (!entry || !Array.isArray(entry.detailRows)) return;
      const template = templateOf(entry);
      const usesAccountTable = Boolean(template && template.bigAccountMode === 'account-table');
      const sharesLocations = Boolean(template && Array.isArray(template.sharedLocations) && template.sharedLocations.length);
      const rowMetas = Array.isArray(entry.detailRows.rowMetas) ? entry.detailRows.rowMetas : [];
      if (!usesAccountTable && !sharesLocations && !rowMetas.some((meta) => meta && meta.unmappedAccount)) return;
      const header = Array.isArray(entry.detailRows[0]) ? entry.detailRows[0] : [];
      const merchantIdIndex = header.indexOf('MerchantId');
      const currencyIndex = header.indexOf('Currency');
      if (merchantIdIndex < 0) return;
      const creditIndex = header.indexOf('Credit Amount');
      const debitIndex = header.indexOf('Debit Amount');
      const checked = new Map();
      // 账号 + 币种的问题：{ problem, channels, openable }，没有问题时为 null
      const checkAccount = (merchantId, currency) => {
        const key = JSON.stringify([merchantId, currency]);
        if (checked.has(key)) return checked.get(key);
        let result = null;
        if (currencyIndex >= 0 && !currency) result = { problem: 'currency-blank' };
        else {
          const allAccounts = template.allAccountsEnabled === true;
          const resolve = (opened) => database.resolveStatementAccountLocation(
            template, merchantId, currency, { clientOnly: usesAccountTable, allAccounts: opened }
          );
          const resolved = resolve(allAccounts);
          if (resolved.status !== 'ok') {
            result = {
              problem: resolved.status,
              channels: resolved.channels,
              openable: !allAccounts && resolve(true).status === 'ok'
            };
          }
          // 勾选共用地区后，账号属于别的地区的行须已拆到那个地区输出；没有拆的入口（如导入之后才勾选，用记下的明细重新生成）不能记到本地区
          else if (sharesLocations && resolved.location.toLowerCase() !== outputLocation.toLowerCase()) {
            result = { problem: 'location-changed', channels: [resolved.location] };
          }
        }
        checked.set(key, result);
        return result;
      };
      entry.detailRows.slice(1).forEach((row, index) => {
        if (!Array.isArray(row)) return;
        // 与明细输出同一口径：收入、支出两列都在且都为空或 0 的行不进明细，不核对
        if (creditIndex >= 0 && debitIndex >= 0 && isZeroOrBlank(row[creditIndex]) && isZeroOrBlank(row[debitIndex])) return;
        const meta = rowMetas[index];
        const merchantId = normalizeCell(row[merchantIdIndex]);
        // 只在比较时转大写：明细按账单原文列出，落盘脱敏才认得出写进币种列的已知账号
        const currency = currencyIndex < 0 ? '' : normalizeCell(row[currencyIndex]);
        let finding = null;
        if (!merchantId && meta && meta.unmappedAccount) {
          finding = { problem: 'unmapped', account: normalizeCell(meta.unmappedAccount.bankId), currency: normalizeCell(meta.unmappedAccount.currency) };
        } else if (!usesAccountTable && !sharesLocations) {
          return;
        } else if (!merchantId) {
          finding = { problem: 'unassigned', account: '', currency: '' };
        } else {
          const result = checkAccount(merchantId, currency);
          if (!result) return;
          finding = { ...result, account: merchantId, currency };
        }
        if (finding.account) accountValues.add(finding.account);
        if (template && template.id) involvedTemplates.set(Number(template.id), template);
        const key = JSON.stringify([entry.filePath || '', finding.problem, finding.account, finding.currency]);
        if (!groups.has(key)) {
          // 按记下的明细重新生成时条目没有源文件（'__cached__'），不写文件名
          const fileName = entry.filePath && entry.filePath !== '__cached__' ? path.basename(entry.filePath) : '';
          groups.set(key, { fileName, ...finding, rowNumbers: [] });
        }
        groups.get(key).rowNumbers.push(Number(meta && meta.sourceRowNumber) || index + 2);
      });
    });
    if (!groups.size) return;
    // 账号只在界面显示：落盘的明细与摘要按已知账号脱敏——涉及的账号，以及相关模板的账户映射原账号等（文件名里常带原始银行账号）
    throw createRowAccountError(Array.from(groups.values()), [
      ...accountValues,
      ...Array.from(involvedTemplates.values()).flatMap((template) => readTemplateAccountValues(template))
    ]);
  }

  // 识别 / 选择大账号之前核对账单自带的账号（v3.2.31，Codex 审查第 2 轮）⚠️ 资金口径：
  //   - 账单里读出的网银账单账户号（含「拆分/合并明细账单」的拆分行）没有维护该行币种：选定的大账号会改写整份文件，这类交易
  //     随之记到别的账号，所以在识别文件名、自动注入与确认页之前整批拦下；
  //   - requireSourceAccount（候选大账号多于一个）：账号取自账单列的条目不进确认页，账号为空的交易没有地方再补。
  //   只看会进入明细的行，口径同 assertRowAccounts
  function assertSourceRowAccounts(fileEntries = [], { requireSourceAccount = false } = {}) {
    const groups = new Map();
    const maskValues = new Set();
    const isZeroOrBlank = (value) => normalizeCell(value) === '' || parseNumericValue(value) === 0;
    (Array.isArray(fileEntries) ? fileEntries : []).forEach((entry) => {
      if (!entry || !Array.isArray(entry.detailRows)) return;
      const rowMetas = Array.isArray(entry.detailRows.rowMetas) ? entry.detailRows.rowMetas : [];
      const requiresAccount = requireSourceAccount && entry.accountFromSource === true;
      if (!requiresAccount && !rowMetas.some((meta) => meta && meta.unmappedAccount)) return;
      const header = Array.isArray(entry.detailRows[0]) ? entry.detailRows[0] : [];
      const merchantIdIndex = header.indexOf('MerchantId');
      const creditIndex = header.indexOf('Credit Amount');
      const debitIndex = header.indexOf('Debit Amount');
      if (merchantIdIndex < 0) return;
      entry.detailRows.slice(1).forEach((row, index) => {
        if (!Array.isArray(row) || normalizeCell(row[merchantIdIndex])) return;
        if (creditIndex >= 0 && debitIndex >= 0 && isZeroOrBlank(row[creditIndex]) && isZeroOrBlank(row[debitIndex])) return;
        const meta = rowMetas[index];
        const unmapped = meta && meta.unmappedAccount;
        if (!unmapped && !requiresAccount) return;
        const finding = unmapped
          ? { problem: 'unmapped', account: normalizeCell(unmapped.bankId), currency: normalizeCell(unmapped.currency) }
          : { problem: 'source-account-blank', account: '', currency: '' };
        if (finding.account) maskValues.add(finding.account);
        const key = JSON.stringify([entry.filePath || '', finding.problem, finding.account, finding.currency]);
        if (!groups.has(key)) {
          // 文件名里常带原始银行账号：落盘的明细按该模板的已知账号脱敏
          const template = Number(entry.matchedTemplateId || 0) > 0 ? database.getTemplate(Number(entry.matchedTemplateId)) : null;
          if (template) readTemplateAccountValues(template).forEach((value) => maskValues.add(value));
          groups.set(key, { fileName: path.basename(entry.filePath || ''), ...finding, rowNumbers: [] });
        }
        groups.get(key).rowNumbers.push(Number(meta && meta.sourceRowNumber) || index + 2);
      });
    });
    if (groups.size) throw createRowAccountError(Array.from(groups.values()), Array.from(maskValues));
  }

  // 生成前核对的整批阻断。groups：[{ fileName, problem, account, currency, channels, rowNumbers }]（fileName 为空 = 按记下的明细
  //   重新生成，没有源文件）。多个生成组的分组在 generateMultiTemplateGroupFiles 汇总后再构造一次，错误对象带
  //   rowCurrencyGroups 与 logMaskValues 供汇总
  function createRowAccountError(groups, maskValues = []) {
    const ROW_LIMIT = 10;
    const describeRows = (rowNumbers) => {
      const unique = Array.from(new Set(rowNumbers)).sort((a, b) => a - b);
      const shown = unique.slice(0, ROW_LIMIT).join('、');
      return unique.length > ROW_LIMIT ? `第 ${shown} 等 ${unique.length} 行` : `第 ${shown} 行`;
    };
    const detailLines = groups.map((group) => (
      `${group.fileName ? `文件「${group.fileName}」` : ''}${ROW_ACCOUNT_PROBLEM_LABELS[group.problem](group)}${group.openable ? OPENABLE_ACCOUNT_HINT : ''}：${describeRows(group.rowNumbers)}`
    ));
    const rowCount = groups.reduce((sum, group) => sum + new Set(group.rowNumbers).size, 0);
    const error = new FileValidationError(
      'ROW_CURRENCY_NOT_MAINTAINED',
      `有 ${rowCount} 行交易无法确定清结算账号或账号所属渠道，未生成账单；请核对模板的账户映射、「设置 → 账户管理」的银行账户信息表`
        + '与「不同地区共用该模板」的勾选，或核对原始账单后重新导入',
      { detailLines }
    );
    error.rowCurrencyGroups = groups;
    error.logMaskValues = Array.from(new Set(maskValues.map((value) => normalizeCell(value)).filter(Boolean)));
    error.persistedDetailLines = detailLines.map((line) => maskAccounts(line, error.logMaskValues));
    return error;
  }

  // v3.2.31（D3）：MerchantId 取银行账户信息表的模板在账户表里没有可用账户时拦下，不退回模板里原来维护的大账号；勾选了
  //   「不同地区共用该模板」的模板要按账户表确定地区，没有可用账户时同样拦下。返回提示（没有问题时为 null），逐模板说明去哪里处理
  function describeUnavailableAccounts(templates = []) {
    const lines = [];
    const seen = new Set();
    for (const template of templates) {
      const outputName = resolveStatementOutputName(template);
      const usesAccountTable = Boolean(template && template.bigAccountMode === 'account-table');
      const sharesLocations = Boolean(template && Array.isArray(template.sharedLocations) && template.sharedLocations.length);
      if ((!usesAccountTable && !sharesLocations) || seen.has(outputName)) continue;
      const reason = database.describeStatementAccountAvailability(template);
      if (!reason) continue;
      seen.add(outputName);
      lines.push(STATEMENT_ACCOUNT_AVAILABILITY_LABELS[reason](
        outputName, database.getStatementAccountIndex().missingHeaders, template.allAccountsEnabled === true
      ));
    }
    return lines.length ? Array.from(new Set(lines)) : null;
  }

  return { assertRowAccounts, assertSourceRowAccounts, createRowAccountError, describeUnavailableAccounts };
}

// 账号 + 币种定不出地区的原因（resolveStatementAccountLocation 的结果不是 ok 时）
function describeAccountLocationProblem(resolved, account, currency) {
  return ROW_ACCOUNT_PROBLEM_LABELS[resolved.status]({ account, currency, channels: resolved.channels });
}

module.exports = { createStatementAccountCheck, describeAccountLocationProblem };
