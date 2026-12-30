const FIXED_FIELD_VALUE_PREFIX = '__FIXED__:';
const MERCHANT_ID_MULTI_ACCOUNT_MARKER = '__MULTI_BIG_ACCOUNT__';
const { MERCHANT_ID_CURRENCY_ONLY_MARKER } = require('../file-service/common');
const { normalizeRowFilterRules } = require('../file-service/row-filter-rules');
const { normalizeCrossSheetBackfillRule } = require('../file-service/cross-sheet-backfill');
const { normalizePendingBillConfig } = require('../file-service/pending-bill');
const { normalizeVariableHeaderConfig } = require('../file-service/variable-headers');
const { normalizeCurrencyValueMappingConfig } = require('../file-service/currency-value-mapping');

// v3.2.24：模板类型。余额账单模板只映射 Balance / BillDate / MerchantId / Currency，供「余额校验」模式读取。
// v3.2.27：'detail-balance' 明细+余额账单——照常按明细账单制作网银账单，另用「Balance（余额校验）」的列在生成时自动核对
//   （spec：changes/v3.2.27/feat/statement-dual-template-check/spec.md）。后两种只能是渠道子模板。
const TEMPLATE_TYPES = Object.freeze({ detail: 'detail', balance: 'balance', detailBalance: 'detail-balance' });
const TEMPLATE_TYPE_LABELS = Object.freeze({ detail: '明细账单', balance: '余额账单', 'detail-balance': '明细+余额账单' });
const BALANCE_TEMPLATE_FIELDS = Object.freeze(['Balance', 'BillDate', 'MerchantId', 'Currency']);

function normalizeTemplateType(value) {
  const text = String(value === null || value === undefined ? '' : value).trim();
  if (text === TEMPLATE_TYPES.balance) return TEMPLATE_TYPES.balance;
  if (text === TEMPLATE_TYPES.detailBalance) return TEMPLATE_TYPES.detailBalance;
  return TEMPLATE_TYPES.detail;
}

// 制作网银账单是否按这个类型读文件（明细账单、明细+余额账单）；余额账单模板只供「余额校验」模式
function isDetailTemplateType(value) {
  return normalizeTemplateType(value) !== TEMPLATE_TYPES.balance;
}

function normalizeText(value) {
  if (value === null || value === undefined) {
    return '';
  }

  return String(value).trim();
}

function parseJsonArray(rawValue) {
  try {
    const parsed = JSON.parse(rawValue);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_error) {
    return [];
  }
}

// v3.2.18：特征值列表 [{ id, name, ...rule }]；非数组（含启动迁移前的旧单对象）读为 []。
// v3.2.37：个性化映射设置「需要生成自有及其他账户账单」（映射行，值「是」），与 main.js、renderer.js 同名常量保持一致
const ALL_ACCOUNTS_MAPPING_FIELD = '需要生成自有及其他账户账单';
const ALL_ACCOUNTS_ENABLED_OPTION = '是';
// v3.2.38：个性化映射设置「原始账单为CP932 编码」（映射行，值「是」），与 main.js、renderer.js 同名常量保持一致
const SOURCE_CP932_MAPPING_FIELD = '原始账单为CP932 编码';
const SOURCE_CP932_ENABLED_OPTION = '是';

function parseFeatureFilterList(rawValue) {
  if (!normalizeText(rawValue)) {
    return [];
  }
  return parseJsonArray(rawValue)
    .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
    .map((item) => ({ ...item, id: normalizeText(item.id), name: normalizeText(item.name) }));
}

function groupBigAccountRows(rows) {
  // v1.5.3 R2：按 (merchantId + accountNature) 分组，保证 client 与 own 不被误合并
  // 返回结构含 accountNature（缺省 'client'，与老调用点向后兼容）
  const groupMap = new Map();

  rows.forEach((row) => {
    const merchantId = normalizeText(row.merchantId);
    const currency = normalizeText(row.currency);
    const rawNature = normalizeText(row.accountNature);
    const accountNature = rawNature === 'own' ? 'own' : 'client';

    if (!merchantId) {
      return;
    }

    const key = `${merchantId}::${accountNature}`;

    if (!groupMap.has(key)) {
      groupMap.set(key, {
        merchantId,
        currencies: [],
        isMultiCurrency: false,
        accountNature
      });
    }

    if (currency) {
      groupMap.get(key).currencies.push(currency);
    }
  });

  return Array.from(groupMap.values()).map((item) => {
    const currencies = Array.from(new Set(item.currencies.filter((value) => value !== '')));
    return {
      merchantId: item.merchantId,
      currencies,
      isMultiCurrency: currencies.length > 1,
      accountNature: item.accountNature
    };
  });
}

function buildTemplateSummaryFromRow(row) {
  const merchantIdMappedField = normalizeText(row.merchantIdMappedField);
  const merchantIdCustomValue = merchantIdMappedField.startsWith(FIXED_FIELD_VALUE_PREFIX)
    ? merchantIdMappedField.slice(FIXED_FIELD_VALUE_PREFIX.length)
    : '';
  const singleBigAccountMerchantId = normalizeText(row.singleBigAccountMerchantId);
  const bigAccountCount = Number(row.bigAccountCount || 0);
  let bigAccountSummary = '未设置';
  let bigAccountMode = 'unset';

  if (merchantIdMappedField === `${FIXED_FIELD_VALUE_PREFIX}${MERCHANT_ID_MULTI_ACCOUNT_MARKER}`) {
    // v3.2.31：大账号取自「设置 → 账户管理」的银行账户信息表，不看模板里原来维护的列表
    bigAccountSummary = '取银行账户信息表';
    bigAccountMode = 'account-table';
  } else if (merchantIdMappedField === MERCHANT_ID_CURRENCY_ONLY_MARKER) {
    // v3.2.16：按币种取大账号；大账号来自 template_currency_big_accounts，不计入 bigAccountCount
    const currencyBigAccountCount = Number(row.currencyBigAccountCount || 0);
    bigAccountSummary = currencyBigAccountCount > 0 ? `按币种（${currencyBigAccountCount}个大账号）` : '未设置';
    bigAccountMode = currencyBigAccountCount > 0 ? 'by-currency' : 'unset';
  } else if (merchantIdMappedField.startsWith(FIXED_FIELD_VALUE_PREFIX)) {
    if (bigAccountCount > 0) {
      if (bigAccountCount === 1 && singleBigAccountMerchantId) {
        bigAccountSummary = singleBigAccountMerchantId;
        bigAccountMode = 'single';
      } else {
        bigAccountSummary = `${bigAccountCount}个`;
        bigAccountMode = 'multiple';
      }
    } else if (merchantIdCustomValue && merchantIdCustomValue !== MERCHANT_ID_MULTI_ACCOUNT_MARKER) {
      bigAccountSummary = merchantIdCustomValue;
      bigAccountMode = 'single';
    } else {
      bigAccountSummary = '未设置';
      bigAccountMode = 'unset';
    }
  } else if (merchantIdMappedField) {
    bigAccountSummary = '来自账单';
    bigAccountMode = 'from-source';
  }

  return {
    id: row.id,
    templateKey: normalizeText(row.templateKey),
    name: row.name,
    sourceFileName: row.sourceFileName,
    headers: parseJsonArray(row.headersJson),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    mappingCount: Number(row.mappingCount || 0),
    bigAccountCount,
    bigAccountMode,
    bigAccountSummary,
    dateFormat: normalizeText(row.dateFormat) || 'auto',
    // v3.2.15：所属渠道（取代主/子模板标记）；不属于任何渠道时为 null
    channelId: row.channelId ? Number(row.channelId) : null,
    channelName: row.channelId ? normalizeText(row.channelName) : '',
    // v3.2.31：「不同地区共用该模板」的地区（子模板取所属渠道的）；未勾选为 []
    sharedLocations: parseJsonArray(row.sharedLocationsJson).map((value) => normalizeText(value)).filter((value) => value !== ''),
    // v3.2.37：是否勾选「需要生成自有及其他账户账单」——本模板自己勾选（决定账户能不能用）；自己或同渠道任一子模板勾选
    //   （只决定账户属于哪个地区）
    allAccountsEnabled: Number(row.allAccountsEnabled || 0) === 1,
    scopeAllAccountsEnabled: Number(row.scopeAllAccountsEnabled || 0) === 1,
    // v3.2.38：是否勾选「原始账单为CP932 编码」，决定该模板的 csv 按哪种编码读（main-process/statement-source-encoding.js）
    sourceCp932Enabled: Number(row.sourceCp932Enabled || 0) === 1,
    // v3.2.24：模板类型；不属于渠道的模板一律是明细账单
    templateType: row.channelId ? normalizeTemplateType(row.templateType) : TEMPLATE_TYPES.detail,
    // v3.2.27：明细+余额账单模板「Balance（余额校验）」取的列（其他类型为空串）
    balanceCheckField: row.channelId && normalizeTemplateType(row.templateType) === TEMPLATE_TYPES.detailBalance
      ? normalizeText(row.balanceCheckField)
      : '',
    // v1.5.2 需求 3：按文件名映射模板的固定字段（默认空串）
    filenameFixedField: normalizeText(row.filenameFixedField),
    // v3.2.16：模板级「字段筛选特征值」规则；v3.2.18 起为特征值数组（未设置为 []）
    featureFilters: parseFeatureFilterList(row.featureFilterJson),
    // v3.2.19：「原始账单预处理 → 过滤账单」的过滤规则（未设置为 []；开关是映射行）
    preprocessRowFilterRules: normalizeRowFilterRules(row.preprocessRowFilterRulesJson),
    // v3.2.26：「过滤账单 → 规则设置」里的「单一日期文件过滤原始账单」是否勾选（「过滤账单」也勾选时才生效）
    preprocessSingleDateFilter: Number(row.preprocessSingleDateFilter || 0) === 1,
    // v3.2.21：「原始账单预处理 → 跨 Sheet 回填」规则（未设置为 null；开关是映射行）
    crossSheetBackfillRule: normalizeCrossSheetBackfillRule(row.crossSheetBackfillRuleJson),
    // v3.2.35：个性化映射设置「存在Pending账单」的设置（未设置为 null；开关是映射行）
    pendingBillConfig: normalizePendingBillConfig(row.pendingBillConfigJson),
    // v3.2.37：个性化映射设置「模板表头字段不固定」（{ enabled, fields }；未设置为 null）
    variableHeaderConfig: normalizeVariableHeaderConfig(row.variableHeaderConfigJson),
    // v3.2.38：个性化映射设置「需要币种映射」（{ enabled, pairs }；未设置为 null）
    currencyValueMappingConfig: normalizeCurrencyValueMappingConfig(row.currencyValueMappingJson)
  };
}

module.exports = {
  ALL_ACCOUNTS_ENABLED_OPTION,
  ALL_ACCOUNTS_MAPPING_FIELD,
  BALANCE_TEMPLATE_FIELDS,
  FIXED_FIELD_VALUE_PREFIX,
  SOURCE_CP932_ENABLED_OPTION,
  SOURCE_CP932_MAPPING_FIELD,
  TEMPLATE_TYPES,
  TEMPLATE_TYPE_LABELS,
  normalizeTemplateType,
  isDetailTemplateType,
  MERCHANT_ID_MULTI_ACCOUNT_MARKER,
  buildTemplateSummaryFromRow,
  groupBigAccountRows,
  normalizeText,
  parseFeatureFilterList,
  parseJsonArray
};
