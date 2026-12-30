const { randomUUID } = require('node:crypto');
const { applyTemplateChannelAssignment } = require('./statement-channel-repository');
const {
  assertNoSharedLocationConflict, formatSharedOutputName, readSharedLocations, rememberSharedOutputNames, saveTemplateSharedLocations
} = require('./statement-shared-location-repository');
// v2.1.9 SR-log-1 (T32h)：替换 console.warn → appendModuleLog 双写
const { appendModuleLog } = require('../logger');
const {
  ALL_ACCOUNTS_ENABLED_OPTION,
  ALL_ACCOUNTS_MAPPING_FIELD,
  SOURCE_CP932_ENABLED_OPTION,
  SOURCE_CP932_MAPPING_FIELD,
  TEMPLATE_TYPES,
  buildTemplateSummaryFromRow,
  groupBigAccountRows,
  normalizeTemplateType,
  normalizeText,
  parseJsonArray
} = require('./utils');
const { MERCHANT_ID_CURRENCY_ONLY_MARKER } = require('../file-service/common');
const { normalizeFeeAmountFormula } = require('../file-service/bill-split-fee-formula');
const { normalizeFeeFieldMappings } = require('../file-service/bill-split-fee-field-mappings');
const { normalizeBillSplitRowFilterRules } = require('../file-service/bill-split-row-filter');
const { normalizeRowFilterRules } = require('../file-service/row-filter-rules');
const { normalizePendingBillConfig } = require('../file-service/pending-bill');
const { normalizeVariableHeaderConfig, reconcileVariableHeaderConfig } = require('../file-service/variable-headers');
const { normalizeCurrencyValueMappingConfig } = require('../file-service/currency-value-mapping');
const { writePendingBillIdentities } = require('./statement-pending-bill-repository');
const {
  hasCrossSheetBackfillSettings,
  normalizeCrossSheetBackfillRule
} = require('../file-service/cross-sheet-backfill');

// v3.2.37：「需要生成自有及其他账户账单」的勾选（t 为 templates 的别名），见 utils.js buildTemplateSummaryFromRow
const ALL_ACCOUNTS_ENABLED_CONDITION = `am.template_field = '${ALL_ACCOUNTS_MAPPING_FIELD}' AND am.mapped_field = '${ALL_ACCOUNTS_ENABLED_OPTION}'`;
const ALL_ACCOUNTS_COLUMNS = `
      EXISTS (
        SELECT 1 FROM template_mappings am WHERE am.template_id = t.id AND ${ALL_ACCOUNTS_ENABLED_CONDITION}
      ) AS allAccountsEnabled,
      EXISTS (
        SELECT 1 FROM templates st JOIN template_mappings am ON am.template_id = st.id
        WHERE (st.id = t.id OR st.channel_id = t.channel_id) AND ${ALL_ACCOUNTS_ENABLED_CONDITION}
      ) AS scopeAllAccountsEnabled,`;
// v3.2.38：「原始账单为CP932 编码」的勾选，同上
const SOURCE_CP932_COLUMN = `
      EXISTS (
        SELECT 1 FROM template_mappings cm
        WHERE cm.template_id = t.id AND cm.template_field = '${SOURCE_CP932_MAPPING_FIELD}' AND cm.mapped_field = '${SOURCE_CP932_ENABLED_OPTION}'
      ) AS sourceCp932Enabled,`;

// v3.2.31：显示名带上共用的地区（如 ZXC-US/EU/AU），只用于界面；子模板的地区由所属渠道行显示
function buildTemplateSummary(row) {
  const template = buildTemplateSummaryFromRow(row);
  return {
    ...template,
    displayName: template.channelId ? template.name : formatSharedOutputName(template.name, template.sharedLocations)
  };
}

function listTemplates(db) {
  // v1.5.3 R2 §3.1：bigAccountCount / singleBigAccountMerchantId 不含自有账号
  // JOIN ON 条件加 ba.account_nature='client'（保留 LEFT JOIN 语义：无 client 的模板仍返回 count=0）
  const statement = db.prepare(`
    SELECT
      t.id,
      t.template_key AS templateKey,
      t.name,
      t.source_file_name AS sourceFileName,
      t.headers_json AS headersJson,
      t.created_at AS createdAt,
      t.updated_at AS updatedAt,
      t.date_format AS dateFormat,
      t.channel_id AS channelId,
      sc.name AS channelName,
      CASE WHEN t.channel_id IS NULL THEN t.shared_locations_json ELSE sc.shared_locations_json END AS sharedLocationsJson,
      t.template_type AS templateType,
      t.balance_check_field AS balanceCheckField,
      t.filename_fixed_field AS filenameFixedField,
      t.feature_filter_json AS featureFilterJson,
      t.preprocess_row_filter_rules_json AS preprocessRowFilterRulesJson,
      t.cross_sheet_backfill_rule_json AS crossSheetBackfillRuleJson,
      t.preprocess_single_date_filter AS preprocessSingleDateFilter,
      t.pending_bill_config_json AS pendingBillConfigJson,
      t.variable_header_config_json AS variableHeaderConfigJson,
      t.currency_value_mapping_json AS currencyValueMappingJson,${ALL_ACCOUNTS_COLUMNS}${SOURCE_CP932_COLUMN}
      COUNT(DISTINCT m.id) AS mappingCount,
      COUNT(DISTINCT ba.merchant_id) AS bigAccountCount,
      merchant_mapping.mapped_field AS merchantIdMappedField,
      MIN(ba.merchant_id) AS singleBigAccountMerchantId,
      (
        SELECT COUNT(DISTINCT cba.merchant_id)
        FROM template_currency_big_accounts cba
        WHERE cba.template_id = t.id
      ) AS currencyBigAccountCount
    FROM templates t
    LEFT JOIN statement_channels sc ON sc.id = t.channel_id
    LEFT JOIN template_mappings m ON m.template_id = t.id
    LEFT JOIN template_big_accounts ba
      ON ba.template_id = t.id AND ba.account_nature = 'client'
    LEFT JOIN template_mappings merchant_mapping
      ON merchant_mapping.template_id = t.id
      AND merchant_mapping.template_field = 'MerchantId'
    GROUP BY t.id
    ORDER BY t.updated_at DESC, t.id DESC
  `);

  return statement.all().map((row) => buildTemplateSummary(row));
}

function getTemplate(db, templateId) {
  const row = db
    .prepare(`
      SELECT
        t.id,
        t.template_key AS templateKey,
        t.name,
        t.source_file_name AS sourceFileName,
        t.headers_json AS headersJson,
        t.created_at AS createdAt,
        t.updated_at AS updatedAt,
        t.date_format AS dateFormat,
        t.channel_id AS channelId,
        (SELECT sc.name FROM statement_channels sc WHERE sc.id = t.channel_id) AS channelName,
        CASE WHEN t.channel_id IS NULL THEN t.shared_locations_json
          ELSE (SELECT sc.shared_locations_json FROM statement_channels sc WHERE sc.id = t.channel_id)
        END AS sharedLocationsJson,
        t.template_type AS templateType,
      t.balance_check_field AS balanceCheckField,
        t.filename_fixed_field AS filenameFixedField,
        t.feature_filter_json AS featureFilterJson,
        t.preprocess_row_filter_rules_json AS preprocessRowFilterRulesJson,
        t.cross_sheet_backfill_rule_json AS crossSheetBackfillRuleJson,
        t.preprocess_single_date_filter AS preprocessSingleDateFilter,
        t.pending_bill_config_json AS pendingBillConfigJson,
        t.variable_header_config_json AS variableHeaderConfigJson,
        t.currency_value_mapping_json AS currencyValueMappingJson,${ALL_ACCOUNTS_COLUMNS}${SOURCE_CP932_COLUMN}
        (
          SELECT COUNT(1)
          FROM template_mappings m
          WHERE m.template_id = t.id
        ) AS mappingCount,
        (
          SELECT COUNT(DISTINCT merchant_id)
          FROM template_big_accounts ba
          WHERE ba.template_id = t.id AND ba.account_nature = 'client'
        ) AS bigAccountCount,
        (
          SELECT mapped_field
          FROM template_mappings merchant_mapping
          WHERE merchant_mapping.template_id = t.id
            AND merchant_mapping.template_field = 'MerchantId'
          LIMIT 1
        ) AS merchantIdMappedField,
        (
          SELECT MIN(merchant_id)
          FROM template_big_accounts ba
          WHERE ba.template_id = t.id AND ba.account_nature = 'client'
        ) AS singleBigAccountMerchantId,
        (
          SELECT COUNT(DISTINCT cba.merchant_id)
          FROM template_currency_big_accounts cba
          WHERE cba.template_id = t.id
        ) AS currencyBigAccountCount
      FROM templates t
      WHERE t.id = ?
    `)
    .get(templateId);

  return row ? buildTemplateSummary(row) : null;
}

function getTemplateByKey(db, templateKey) {
  const row = db
    .prepare(`
      SELECT id
      FROM templates
      WHERE template_key = ?
    `)
    .get(templateKey);

  return row ? getTemplate(db, row.id) : null;
}

function getTemplateByName(db, name) {
  const row = db
    .prepare(`
      SELECT id
      FROM templates
      WHERE name = ?
    `)
    .get(name);

  return row ? getTemplate(db, row.id) : null;
}

// v1.5.3 R2 迁移专用：按 bankName 查所有 splitTemplateName(name).bankName 匹配的模板
// 注：splitTemplateName 实现在 balance-seed-store.js —— 这里按 '-' 前缀匹配，避免循环依赖
function getTemplatesByBankName(db, bankName) {
  const target = normalizeText(bankName);
  if (!target) return [];
  return db
    .prepare(`
      SELECT id, name
      FROM templates
      WHERE name = ? OR name LIKE ?
      ORDER BY id ASC
    `)
    .all(target, `${target}-%`)
    .map((row) => ({ id: row.id, name: normalizeText(row.name) }))
    .filter((t) => {
      // 与 splitTemplateName 口径严格一致：name.split('-')[0] === bankName
      const firstPart = t.name.split('-')[0] || '';
      return firstPart === target;
    });
}

// templateType（v3.2.24 模板包导入）：覆盖已有模板时在同一事务内一并写入模板类型（不属于渠道时按明细账单），表头与映射
//   被替换后不会留着旧类型（如明细模板覆盖余额模板后中途退出，留下新明细映射、旧余额类型）。不传时不改类型。
// sharedLocationsChecked：模板包导入已按包内全部条目的最终归属核对过共用地区（本机的旧归属随后一并改写），不再按当前的库核对
function upsertTemplate(db, { templateKey = '', name, sourceFileName, headers, templateType, sharedLocationsChecked = false }) {
  const normalizedTemplateKey = normalizeText(templateKey) || randomUUID();
  const now = new Date().toISOString();
  const existingByKey = normalizeText(templateKey)
    ? db.prepare('SELECT id FROM templates WHERE template_key = ?').get(normalizedTemplateKey)
    : null;
  const existingByName = db.prepare('SELECT id FROM templates WHERE name = ?').get(name);
  const existing = existingByKey || existingByName;

  if (existing) {
    db.exec('BEGIN');
    try {
      db
        .prepare(`
          UPDATE templates
          SET template_key = ?, name = ?, source_file_name = ?, headers_json = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(normalizedTemplateKey, name, sourceFileName, JSON.stringify(headers), now, existing.id);
      // v3.2.16：表头被覆盖、映射清空时，特征值（引用旧表头）一并清空
      db.prepare("UPDATE templates SET feature_filter_json = '' WHERE id = ?").run(existing.id);
      // v3.2.19：原始账单预处理的过滤规则同样引用旧表头，一并清空
      db.prepare("UPDATE templates SET preprocess_row_filter_rules_json = '' WHERE id = ?").run(existing.id);
      // v3.2.21：跨 Sheet 回填规则同样引用旧表头，一并清空
      db.prepare("UPDATE templates SET cross_sheet_backfill_rule_json = '' WHERE id = ?").run(existing.id);
      // v3.2.26：「单一日期文件过滤原始账单」与过滤规则一起清掉（「过滤账单」开关随映射清空）
      db.prepare('UPDATE templates SET preprocess_single_date_filter = 0 WHERE id = ?').run(existing.id);
      // v3.2.35：「存在Pending账单」的设置同样引用旧表头，一并清空（已有记录保留）
      db.prepare("UPDATE templates SET pending_bill_config_json = '' WHERE id = ?").run(existing.id);
      // v3.2.37：「模板表头字段不固定」的变动字段同样引用旧表头，一并清空
      db.prepare("UPDATE templates SET variable_header_config_json = '' WHERE id = ?").run(existing.id);
      // v3.2.38：「需要币种映射」随映射一起清空
      db.prepare("UPDATE templates SET currency_value_mapping_json = '' WHERE id = ?").run(existing.id);
      // v3.2.27：「Balance（余额校验）」取的列同样引用旧表头，一并清空
      db.prepare("UPDATE templates SET balance_check_field = '' WHERE id = ?").run(existing.id);
      db.prepare('DELETE FROM template_mappings WHERE template_id = ?').run(existing.id);
      db.prepare('DELETE FROM template_big_accounts WHERE template_id = ?').run(existing.id);
      db.prepare('DELETE FROM template_fixed_assignments WHERE template_id = ?').run(existing.id);
      db.prepare('DELETE FROM template_currency_big_accounts WHERE template_id = ?').run(existing.id);
      if (templateType !== undefined) writeTemplateType(db, existing.id, templateType, { strict: false });
      rememberSharedOutputNames(db);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    return getTemplate(db, existing.id);
  }

  // v3.2.31：名称的「银行-地区」已被别的模板 / 渠道共用时不能新建
  if (!sharedLocationsChecked) assertNoSharedLocationConflict(db, { ownerType: 'template', name });
  const result = db
    .prepare(`
      INSERT INTO templates (template_key, name, source_file_name, headers_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    .run(normalizedTemplateKey, name, sourceFileName, JSON.stringify(headers), now, now);

  return getTemplate(db, result.lastInsertRowid);
}

function renameTemplate(db, templateId, nextName) {
  const now = new Date().toISOString();
  const current = getTemplate(db, templateId);
  // v3.2.31：子模板按渠道输出，名称不参与；普通模板改名后与别处共用的地区、或自己已共用的地区重复时拒绝
  if (current && !current.channelId) {
    assertNoSharedLocationConflict(db, {
      ownerType: 'template', id: templateId, name: nextName, sharedLocations: readSharedLocations(db, 'template', templateId)
    });
  }
  db
    .prepare(`
      UPDATE templates
      SET name = ?, updated_at = ?
      WHERE id = ?
    `)
    .run(nextName, now, templateId);
  rememberSharedOutputNames(db);

  return getTemplate(db, templateId);
}

// v3.2.18 模板管理【更新】：只替换表头与源文件名，映射、大账号、固定值、币种大账号、字段筛选、拆分规则等
// 全部保留（区别于 upsertTemplate 的覆盖导入）。expectedHeaders 为用户确认变更时看到的旧表头，
// 不一致说明期间模板已被修改，拒绝写入；UPDATE 再以读到的原串为条件，防止并发覆盖。
function updateTemplateHeaders(db, templateId, { expectedHeaders, headers, sourceFileName }) {
  const row = db.prepare(`
    SELECT headers_json AS headersJson, variable_header_config_json AS variableHeaderConfigJson FROM templates WHERE id = ?
  `).get(templateId);
  if (!row) {
    const error = new Error('模板不存在');
    error.code = 'TEMPLATE_NOT_FOUND';
    throw error;
  }
  if (JSON.stringify(parseJsonArray(row.headersJson)) !== JSON.stringify(expectedHeaders)) {
    const error = new Error('模板表头已变化');
    error.code = 'TEMPLATE_HEADERS_CHANGED';
    throw error;
  }
  const now = new Date().toISOString();
  // v3.2.37：「模板表头字段不固定」里列名已不在新表头的变动字段随之去掉（同一条 UPDATE）
  const { config: variableHeaderConfig } = reconcileVariableHeaderConfig(row.variableHeaderConfigJson, headers);
  const result = db
    .prepare(`
      UPDATE templates
      SET headers_json = ?, source_file_name = ?, variable_header_config_json = ?, updated_at = ?
      WHERE id = ? AND headers_json = ?
    `)
    .run(
      JSON.stringify(headers), sourceFileName, variableHeaderConfig ? JSON.stringify(variableHeaderConfig) : '', now, templateId, row.headersJson
    );
  if (Number(result.changes) !== 1) {
    const error = new Error('模板表头已变化');
    error.code = 'TEMPLATE_HEADERS_CHANGED';
    throw error;
  }

  return getTemplate(db, templateId);
}

function deleteTemplate(db, templateId) {
  db.prepare('DELETE FROM templates WHERE id = ?').run(templateId);
}

// v1.5.2 需求 3：保存模板的文件名固定字段
// 输入：templateId（数字），value（字符串，允许空串）
function saveTemplateFilenameFixedField(db, templateId, value) {
  const now = new Date().toISOString();
  db
    .prepare('UPDATE templates SET filename_fixed_field = ?, updated_at = ? WHERE id = ?')
    .run(String(value ?? ''), now, templateId);
}

// v1.5.3 R2 §3.1：默认仅返回 account_nature='client'；
// R1 月度余额导出场景显式传 { includeOwn: true } 才返回自有账号
function getTemplateBigAccounts(db, templateId, { includeOwn = false } = {}) {
  const natureClause = includeOwn ? '' : "AND account_nature = 'client'";
  return db
    .prepare(`
      SELECT
        merchant_id AS merchantId,
        currency,
        row_index AS rowIndex,
        account_nature AS accountNature
      FROM template_big_accounts
      WHERE template_id = ? ${natureClause}
      ORDER BY row_index ASC, id ASC
    `)
    .all(templateId)
    .map((row) => ({
      merchantId: normalizeText(row.merchantId),
      currency: normalizeText(row.currency),
      rowIndex: Number(row.rowIndex || 0),
      accountNature: normalizeText(row.accountNature) || 'client'
    }));
}

// v3.2.16：MerchantId「原始账单仅有币种无账户号」的 币种 → 大账号（按维护顺序）
function getTemplateCurrencyBigAccounts(db, templateId) {
  return db
    .prepare(`
      SELECT
        currency,
        merchant_id AS merchantId,
        row_index AS rowIndex
      FROM template_currency_big_accounts
      WHERE template_id = ?
      ORDER BY row_index ASC, id ASC
    `)
    .all(templateId)
    .map((row) => ({
      currency: normalizeText(row.currency),
      merchantId: normalizeText(row.merchantId),
      rowIndex: Number(row.rowIndex || 0)
    }));
}

function getTemplateFixedAssignments(db, templateId) {
  return db
    .prepare(`
      SELECT
        merchant_id AS merchantId,
        currency,
        row_index AS rowIndex
      FROM template_fixed_assignments
      WHERE template_id = ?
      ORDER BY row_index ASC, id ASC
    `)
    .all(templateId)
    .map((row) => ({
      merchantId: normalizeText(row.merchantId),
      currency: normalizeText(row.currency),
      rowIndex: Number(row.rowIndex || 0)
    }));
}

function getAmountSplitRules(db, templateId) {
  return db
    .prepare(`
      SELECT
        target_field AS targetField,
        condition_field AS conditionField,
        condition_value AS conditionValue,
        mapped_field AS mappedField,
        row_index AS rowIndex
      FROM template_amount_split_rules
      WHERE template_id = ?
      ORDER BY row_index ASC
    `)
    .all(templateId)
    .map((row) => ({
      targetField: normalizeText(row.targetField),
      conditionField: normalizeText(row.conditionField),
      conditionValue: normalizeText(row.conditionValue),
      mappedField: normalizeText(row.mappedField),
      rowIndex: Number(row.rowIndex || 0)
    }));
}

function saveAmountSplitRules(db, templateId, rules = []) {
  const now = new Date().toISOString();
  db.exec('BEGIN');

  try {
    db.prepare('DELETE FROM template_amount_split_rules WHERE template_id = ?').run(templateId);

    const insertStatement = db.prepare(`
      INSERT INTO template_amount_split_rules (
        template_id, target_field, condition_field, condition_value, mapped_field, row_index, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    rules.forEach((rule, index) => {
      insertStatement.run(
        templateId,
        normalizeText(rule.targetField),
        normalizeText(rule.conditionField),
        normalizeText(rule.conditionValue),
        normalizeText(rule.mappedField),
        Number.isInteger(rule.rowIndex) ? rule.rowIndex : index,
        now,
        now
      );
    });

    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function getTemplateMappings(db, templateId) {
  const template = getTemplate(db, templateId);

  if (!template) {
    return null;
  }

  const mappings = db
    .prepare(`
      SELECT
        row_index AS rowIndex,
        template_field AS templateField,
        mapped_field AS mappedField,
        mapped_fields_json AS mappedFieldsJson
      FROM template_mappings
      WHERE template_id = ?
      ORDER BY row_index ASC
    `)
    .all(templateId)
    .map((row) => ({
      rowIndex: Number(row.rowIndex || 0),
      templateField: normalizeText(row.templateField),
      mappedField: normalizeText(row.mappedField),
      mappedFields: parseJsonArray(row.mappedFieldsJson)
        .map((value) => normalizeText(value))
        .filter((value) => value !== '')
    }));
  const bigAccountRows = getTemplateBigAccounts(db, templateId);
  const fixedAssignments = getTemplateFixedAssignments(db, templateId);
  const amountSplitRules = getAmountSplitRules(db, templateId);

  return {
    template,
    mappings,
    bigAccounts: groupBigAccountRows(bigAccountRows),
    fixedAssignments,
    amountSplitRules,
    billSplitMappings: getBillSplitMappings(db, templateId),
    billSplitRows: getBillSplitRows(db, templateId),
    billSplitAmountRules: getBillSplitAmountRules(db, templateId),
    billSplitMeta: getBillSplitMeta(db, templateId),
    currencyBigAccounts: getTemplateCurrencyBigAccounts(db, templateId)
  };
}

// v3.2.18：写入模板的特征值列表 [{ id, name, ...rule }]；调用方须在事务内调用并已校验。
// featureFilters 为数组时整体替换；undefined / null 不动。
function writeTemplateFeatureFilters(db, templateId, featureFilters) {
  if (!Array.isArray(featureFilters)) {
    return;
  }
  db.prepare('UPDATE templates SET feature_filter_json = ? WHERE id = ?')
    .run(featureFilters.length ? JSON.stringify(featureFilters) : '', templateId);
}

// v3.2.19：写入「原始账单预处理 → 过滤账单」的过滤规则；调用方须在事务内调用。数组时整体替换，null / undefined 不动。
function writeTemplatePreprocessRowFilterRules(db, templateId, rules) {
  if (!Array.isArray(rules)) {
    return;
  }
  const normalized = normalizeRowFilterRules(rules);
  db.prepare('UPDATE templates SET preprocess_row_filter_rules_json = ? WHERE id = ?')
    .run(normalized.length ? JSON.stringify(normalized) : '', templateId);
}

// v3.2.21：写入「原始账单预处理 → 跨 Sheet 回填」规则；调用方须在事务内调用。对象时整体替换（没有任何设置时清空），
//   null / undefined 不动。
function writeTemplateCrossSheetBackfillRule(db, templateId, rule) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
    return;
  }
  const normalized = normalizeCrossSheetBackfillRule(rule);
  db.prepare('UPDATE templates SET cross_sheet_backfill_rule_json = ? WHERE id = ?')
    .run(hasCrossSheetBackfillSettings(normalized) ? JSON.stringify(normalized) : '', templateId);
}

// v3.2.26：写入「单一日期文件过滤原始账单」是否勾选；调用方须在事务内调用。布尔值时写入，其他值不动。
function writeTemplateSingleDateFilter(db, templateId, enabled) {
  if (typeof enabled !== 'boolean') {
    return;
  }
  db.prepare('UPDATE templates SET preprocess_single_date_filter = ? WHERE id = ?').run(enabled ? 1 : 0, templateId);
}

// v3.2.35：写入「存在Pending账单」的设置；调用方须在事务内调用。对象时整体替换（没有任何设置时清空），null / undefined 不动。
function writeTemplatePendingBillConfig(db, templateId, config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return;
  }
  const normalized = normalizePendingBillConfig(config);
  db.prepare('UPDATE templates SET pending_bill_config_json = ? WHERE id = ?').run(normalized ? JSON.stringify(normalized) : '', templateId);
}

// v3.2.37：写入「模板表头字段不固定」的设置；调用方须在事务内调用。对象时整体替换（没有任何设置时清空），null / undefined 不动。
function writeTemplateVariableHeaderConfig(db, templateId, config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return;
  }
  const normalized = normalizeVariableHeaderConfig(config);
  db.prepare('UPDATE templates SET variable_header_config_json = ? WHERE id = ?').run(normalized ? JSON.stringify(normalized) : '', templateId);
}

// v3.2.38：写入「需要币种映射」的设置；调用方须在事务内调用。对象时整体替换（没有任何设置时清空），null / undefined 不动。
function writeTemplateCurrencyValueMapping(db, templateId, config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return;
  }
  const normalized = normalizeCurrencyValueMappingConfig(config);
  db.prepare('UPDATE templates SET currency_value_mapping_json = ? WHERE id = ?').run(normalized ? JSON.stringify(normalized) : '', templateId);
}

// v3.2.18：已保存的主映射与拆分映射中选「字段筛选特征值」的行及其所选特征值 id（ref 未选为 ''）。
// v3.2.21：传入 logicValueMappingValue 与 parseCandidateRef 时，「逻辑取值」候补里的特征值也返回（role: 'logic-value'）；
//   parseCandidateRef(候补) 返回特征值 id，不是特征值候补时返回 null。
function listTemplateFeatureFilterReferences(db, templateId, featureFilterMappingValue, options = {}) {
  const { logicValueMappingValue = '', parseCandidateRef = null } = options || {};
  const pick = (scope, rows) => rows.flatMap((row) => {
    const mappedField = normalizeText(row.mappedField);
    const templateField = normalizeText(row.templateField);
    if (mappedField === featureFilterMappingValue) {
      return [{ scope, role: '', templateField, ref: normalizeText(parseJsonArray(row.mappedFieldsJson)[0]) }];
    }
    if (logicValueMappingValue && mappedField === logicValueMappingValue && typeof parseCandidateRef === 'function') {
      return parseJsonArray(row.mappedFieldsJson)
        .map((candidate) => parseCandidateRef(normalizeText(candidate)))
        .filter((ref) => ref !== null && ref !== undefined)
        .map((ref) => ({ scope, role: 'logic-value', templateField, ref: normalizeText(ref) }));
    }
    return [];
  });
  const select = (table) => db.prepare(`
    SELECT template_field AS templateField, mapped_field AS mappedField, mapped_fields_json AS mappedFieldsJson
    FROM ${table}
    WHERE template_id = ?
    ORDER BY row_index ASC
  `).all(templateId);
  return pick('main', select('template_mappings')).concat(pick('split', select('template_bill_split_mappings')));
}

// v3.2.18：【特征值管理】保存或删除后整体替换特征值列表（立即落库）；调用方已校验列表与引用。
function saveTemplateFeatureFilters(db, templateId, featureFilters, { pendingBillIdentityUpdates = [] } = {}) {
  const now = new Date().toISOString();
  db.exec('BEGIN');
  try {
    writeTemplateFeatureFilters(db, templateId, Array.isArray(featureFilters) ? featureFilters : []);
    writePendingBillIdentities(db, pendingBillIdentityUpdates);
    db.prepare('UPDATE templates SET updated_at = ? WHERE id = ?').run(now, templateId);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// v1.5.3 R2 round 3 修复 (Codex Finding 5)：
// 用户在 mapping dialog 直接保存（不开维护大账号）时，前端 currentBigAccounts 来自 §3.1 过滤后的 client-only 列表，
// 旧 saveMappings 直接 DELETE all + INSERT all → 数据库 own 被静默删除。
// 修复：新增 `preserveOwn` 参数（默认 false 保持向后兼容旧行为；仅 mapping dialog 显式传 true 才生效）：
//   - false（默认 = 旧行为）→ DELETE all + INSERT all（caller 已显式接管 own，传含 own 全集；如 bundle 导入 / mapping dialog onDone 含 own 路径）
//   - true → DELETE 只删 client，INSERT 仅接收 client 行（own 不动；caller 是 mapping dialog 直接保存路径）
// 调用方约定：bigAccountsLoadedWithOwn=false → preserveOwn=true；=true → preserveOwn=false
function saveMappings(
  db,
  templateId,
  mappings,
  bigAccounts = [],
  fixedAssignments = [],
  dateFormat,
  amountSplitRules = null,
  {
    preserveOwn = false,
    channelAssignment = null,
    featureFilters = undefined,
    currencyBigAccounts = null,
    billSplitRowFilterRules = null,
    preprocessRowFilterRules = null,
    crossSheetBackfillRule = null,
    preprocessSingleDateFilter = null,
    // v3.2.35：「存在Pending账单」的设置，以及改识别字段后各记录的新识别值（同一事务写入）
    pendingBillConfig = null,
    pendingBillIdentityUpdates = [],
    // v3.2.37：「模板表头字段不固定」的设置
    variableHeaderConfig = null,
    // v3.2.38：「需要币种映射」的设置
    currencyValueMappingConfig = null,
    templateType = undefined,
    // v3.2.31：「不同地区共用该模板」的地区（写到归属变更后的输出归属）；未传（undefined）时保持原值
    sharedLocations = undefined,
    // v3.2.31：MerchantId 取账户表的模板保存映射时不改动已存的大账号（不再参与生成，留库备查）
    keepStoredBigAccounts = false,
    // v3.2.27：明细+余额账单模板「Balance（余额校验）」取的列；随 templateType 一起写入，其他类型一律清空
    balanceCheckField = undefined
  } = {}
) {
  const now = new Date().toISOString();
  let channelAssignmentResult = null;
  // v1.5.3 R2 round 6 second-pass self-review (C2)：在 try 块外声明
  // 让 COMMIT 之后的 warn 能访问到；transaction rollback 抛出时永远不到 warn 那行
  const skippedOwnRows = [];
  db.exec('BEGIN');

  try {
    db.prepare('DELETE FROM template_mappings WHERE template_id = ?').run(templateId);
    if (keepStoredBigAccounts) {
      // 不动 template_big_accounts
    } else if (preserveOwn) {
      // 仅删 client；own 保留（caller 没接管 own）
      db.prepare("DELETE FROM template_big_accounts WHERE template_id = ? AND account_nature = 'client'").run(templateId);
    } else {
      db.prepare('DELETE FROM template_big_accounts WHERE template_id = ?').run(templateId);
    }
    db.prepare('DELETE FROM template_fixed_assignments WHERE template_id = ?').run(templateId);
    // v3.2.16：传入数组时整体替换 币种 → 大账号；未传（null）时只在 MerchantId 不再是
    //   「原始账单仅有币种无账户号」时清空，避免切换模式后残留配置。
    const merchantIdMapping = (Array.isArray(mappings) ? mappings : [])
      .find((mapping) => normalizeText(mapping && mapping.templateField) === 'MerchantId');
    const keepsCurrencyOnlyMode = normalizeText(merchantIdMapping && merchantIdMapping.mappedField)
      === MERCHANT_ID_CURRENCY_ONLY_MARKER;
    if (Array.isArray(currencyBigAccounts) || !keepsCurrencyOnlyMode) {
      db.prepare('DELETE FROM template_currency_big_accounts WHERE template_id = ?').run(templateId);
    }

    const insertMappingStatement = db.prepare(`
      INSERT INTO template_mappings (
        template_id, template_field, mapped_field, mapped_fields_json, row_index, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `);
    // v1.5.3 R2：account_nature 字段入库（前端缺省 → 'client'；'own' 仅迁移 / 导入 excel 带入）
    const insertBigAccountStatement = db.prepare(`
      INSERT INTO template_big_accounts (
        template_id, merchant_id, currency, row_index, account_nature, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insertFixedAssignmentStatement = db.prepare(`
      INSERT INTO template_fixed_assignments (
        template_id, merchant_id, currency, row_index, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `);

    mappings.forEach((mapping, index) => {
      const mappedFields = Array.from(
        new Set(
          (Array.isArray(mapping.mappedFields) ? mapping.mappedFields : [])
            .map((value) => normalizeText(value))
            .filter((value) => value !== '')
        )
      );
      insertMappingStatement.run(
        templateId,
        mapping.templateField,
        mapping.mappedField,
        JSON.stringify(mappedFields),
        index,
        now
      );
    });

    // v1.5.3 R2 round 6 self-review (I2 + C2)：跟踪 preserveOwn=true 时被防御性跳过的 own 行
    // 用于在 COMMIT 之后打 warn，让 caller / 排障人员感知（不是静默 return）
    // skippedOwnRows 在 try 块外声明 — rollback 时不会误打 warn (C2)
    (keepStoredBigAccounts ? [] : bigAccounts).forEach((item, index) => {
      // v1.5.3 R2：account_nature 仅接受 'client' / 'own'；缺省或非法 → 'client'
      const rawNature = normalizeText(item.accountNature);
      const accountNature = rawNature === 'own' ? 'own' : 'client';
      // preserveOwn=true 时 caller 应只传 client 行；防御性跳过 own 行避免与已存的 own 冲突 (UNIQUE 约束)
      if (preserveOwn && accountNature === 'own') {
        skippedOwnRows.push(`${normalizeText(item.merchantId)}/${normalizeText(item.currency)}`);
        return;
      }
      insertBigAccountStatement.run(
        templateId,
        item.merchantId,
        item.currency,
        index,
        accountNature,
        now,
        now
      );
    });
    // 注：console.warn 在 COMMIT 之后才打（见函数末尾），避免 transaction rollback 时误导排障

    if (Array.isArray(currencyBigAccounts) && keepsCurrencyOnlyMode) {
      const insertCurrencyBigAccountStatement = db.prepare(`
        INSERT INTO template_currency_big_accounts (
          template_id, currency, merchant_id, row_index, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `);
      currencyBigAccounts.forEach((item, index) => {
        const currency = normalizeText(item && item.currency).toUpperCase();
        const merchantId = normalizeText(item && item.merchantId);
        if (!currency || !merchantId) {
          return;
        }
        insertCurrencyBigAccountStatement.run(templateId, currency, merchantId, index, now, now);
      });
    }

    fixedAssignments.forEach((item, index) => {
      const merchantId = normalizeText(item.merchantId);

      if (!merchantId) {
        return;
      }

      insertFixedAssignmentStatement.run(
        templateId,
        merchantId,
        normalizeText(item.currency),
        Number.isInteger(item.rowIndex) ? item.rowIndex : index,
        now,
        now
      );
    });

    if (amountSplitRules !== null) {
      db.prepare('DELETE FROM template_amount_split_rules WHERE template_id = ?').run(templateId);

      const insertRuleStatement = db.prepare(`
        INSERT INTO template_amount_split_rules (
          template_id, target_field, condition_field, condition_value, mapped_field, row_index, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      amountSplitRules.forEach((rule, index) => {
        insertRuleStatement.run(
          templateId,
          normalizeText(rule.targetField),
          normalizeText(rule.conditionField),
          normalizeText(rule.conditionValue),
          normalizeText(rule.mappedField),
          Number.isInteger(rule.rowIndex) ? rule.rowIndex : index,
          now,
          now
        );
      });
    }

    // v3.2.18：只有模板包导入整体带入特征值；映射弹窗保存不改特征值（由【特征值管理】即时保存）
    writeTemplateFeatureFilters(db, templateId, featureFilters);

    // v3.2.19：「根据字段值过滤账单」的过滤规则随映射【保存】一起落库（同一事务）；未传（null）时保持原值。
    if (Array.isArray(billSplitRowFilterRules)) {
      saveBillSplitMeta(db, templateId, { rowFilterRules: billSplitRowFilterRules });
    }
    // v3.2.19：「原始账单预处理 → 过滤账单」的过滤规则同样随映射【保存】落库；未传（null）时保持原值。
    writeTemplatePreprocessRowFilterRules(db, templateId, preprocessRowFilterRules);
    // v3.2.21：「原始账单预处理 → 跨 Sheet 回填」规则同样随映射【保存】落库；未传（null）时保持原值。
    writeTemplateCrossSheetBackfillRule(db, templateId, crossSheetBackfillRule);
    // v3.2.26：「单一日期文件过滤原始账单」同样随映射【保存】落库；未传（null）时保持原值。
    writeTemplateSingleDateFilter(db, templateId, preprocessSingleDateFilter);
    // v3.2.35：「存在Pending账单」的设置同样随映射【保存】落库；未传（null）时保持原值。
    writeTemplatePendingBillConfig(db, templateId, pendingBillConfig);
    writePendingBillIdentities(db, pendingBillIdentityUpdates);
    // v3.2.37：「模板表头字段不固定」同样随映射【保存】落库；未传（null）时保持原值。
    writeTemplateVariableHeaderConfig(db, templateId, variableHeaderConfig);
    // v3.2.38：「需要币种映射」同样随映射【保存】落库；未传（null）时保持原值。
    writeTemplateCurrencyValueMapping(db, templateId, currencyValueMappingConfig);

    if (dateFormat) {
      db.prepare('UPDATE templates SET updated_at = ?, date_format = ? WHERE id = ?').run(now, dateFormat, templateId);
    } else {
      db.prepare('UPDATE templates SET updated_at = ? WHERE id = ?').run(now, templateId);
    }

    // v3.2.15（T6）：渠道归属与映射同一事务写入；归属校验失败时映射也回滚。
    if (channelAssignment) {
      channelAssignmentResult = applyTemplateChannelAssignment(db, templateId, channelAssignment, now);
    }

    if (Array.isArray(sharedLocations)) saveTemplateSharedLocations(db, templateId, sharedLocations);

    // v3.2.24：模板类型与映射、渠道归属同一事务写入；未传（undefined）时保持原值。
    //   余额账单模板只能是渠道子模板：按归属变更后的结果判断，不属于渠道时拒绝（映射一并回滚）。
    if (templateType !== undefined) {
      writeTemplateType(db, templateId, templateType, { balanceCheckField });
    }

    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  // v1.5.3 R2 round 6 second-pass self-review (C2)：
  // skippedOwnRows 的 warn 移到 COMMIT 之后；如果上面 transaction rollback 已抛出，这行不会执行 → warn 不会误打
  if (skippedOwnRows.length > 0) {
    // 不 throw，因为 caller 可能是 batch import / bundle 误传 own 行；让排障可见但不阻塞写入
    // v2.1.9 SR-log-1：替换 console.warn → 日志上报
    appendModuleLog({
      level: 'warning',
      source: 'main',
      domain: 'template-repository',
      message: '[v1.5.3] saveMappings(preserveOwn=true) 防御性跳过 own 行（caller 应只传 client）',
      details: [
        `skippedCount=${skippedOwnRows.length}`,
        `rows=${skippedOwnRows.join(', ')}`
      ]
    });
  }

  return { channelAssignment: channelAssignmentResult };
}

function getBillSplitMappings(db, templateId) {
  return db
    .prepare(`
      SELECT
        row_index AS rowIndex,
        template_field AS templateField,
        mapped_field AS mappedField,
        mapped_fields_json AS mappedFieldsJson
      FROM template_bill_split_mappings
      WHERE template_id = ?
      ORDER BY row_index ASC
    `)
    .all(templateId)
    .map((row) => ({
      rowIndex: Number(row.rowIndex || 0),
      templateField: normalizeText(row.templateField),
      mappedField: normalizeText(row.mappedField),
      mappedFields: parseJsonArray(row.mappedFieldsJson)
        .map((value) => normalizeText(value))
        .filter((value) => value !== '')
    }));
}

function saveBillSplitMappings(db, templateId, mappings = []) {
  const now = new Date().toISOString();
  db.exec('BEGIN');

  try {
    db.prepare('DELETE FROM template_bill_split_mappings WHERE template_id = ?').run(templateId);

    const insertStatement = db.prepare(`
      INSERT INTO template_bill_split_mappings (
        template_id, template_field, mapped_field, mapped_fields_json, row_index, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    (Array.isArray(mappings) ? mappings : []).forEach((mapping, index) => {
      const templateField = normalizeText(mapping.templateField);
      const mappedField = normalizeText(mapping.mappedField);
      const mappedFields = Array.from(
        new Set(
          (Array.isArray(mapping.mappedFields) ? mapping.mappedFields : [])
            .map((value) => normalizeText(value))
            .filter((value) => value !== '')
        )
      );
      if (!templateField || (!mappedField && mappedFields.length === 0)) {
        return;
      }
      insertStatement.run(
        templateId,
        templateField,
        mappedField,
        JSON.stringify(mappedFields),
        Number.isInteger(mapping.rowIndex) ? mapping.rowIndex : index,
        now,
        now
      );
    });

    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function getBillSplitRows(db, templateId) {
  return db
    .prepare(`
      SELECT
        seq_no AS seqNo,
        currency_source_field AS currencySourceField,
        credit_source_field AS creditSourceField,
        debit_source_field AS debitSourceField,
        amount_source_field AS amountSourceField,
        row_status AS rowStatus,
        merged_group_seq AS mergedGroupSeq,
        is_fee_bill AS isFeeBill
      FROM template_bill_split_rows
      WHERE template_id = ?
      ORDER BY seq_no ASC
    `)
    .all(templateId)
    .map((row) => ({
      seqNo: Number(row.seqNo),
      currencySourceField: normalizeText(row.currencySourceField),
      creditSourceField: normalizeText(row.creditSourceField),
      debitSourceField: normalizeText(row.debitSourceField),
      amountSourceField: normalizeText(row.amountSourceField),
      rowStatus: normalizeText(row.rowStatus) || 'draft',
      mergedGroupSeq: row.mergedGroupSeq === null || row.mergedGroupSeq === undefined ? null : Number(row.mergedGroupSeq),
      isFeeBill: Number(row.isFeeBill) === 1
    }));
}

function saveBillSplitRowCount(db, templateId, nextN) {
  const now = new Date().toISOString();
  db.exec('BEGIN');
  try {
    if (nextN === 0) {
      db.prepare('DELETE FROM template_bill_split_rows WHERE template_id = ?').run(templateId);
      db.exec('COMMIT');
      return;
    }

    const existingRows = db
      .prepare('SELECT seq_no, merged_group_seq FROM template_bill_split_rows WHERE template_id = ? ORDER BY seq_no ASC')
      .all(templateId);
    const currentM = existingRows.length;

    if (nextN > currentM) {
      const insertStmt = db.prepare(`
        INSERT INTO template_bill_split_rows (
          template_id, seq_no, currency_source_field, credit_source_field, debit_source_field,
          amount_source_field, row_status, merged_group_seq, created_at, updated_at
        ) VALUES (?, ?, '', '', '', '', 'draft', NULL, ?, ?)
      `);
      for (let seq = currentM + 1; seq <= nextN; seq += 1) {
        insertStmt.run(templateId, seq, now, now);
      }
    } else if (nextN < currentM) {
      const dissolvedGroups = db
        .prepare('SELECT DISTINCT merged_group_seq FROM template_bill_split_rows WHERE template_id = ? AND seq_no > ? AND merged_group_seq IS NOT NULL')
        .all(templateId, nextN)
        .map((row) => Number(row.merged_group_seq));
      if (dissolvedGroups.length > 0) {
        const placeholders = dissolvedGroups.map(() => '?').join(',');
        db.prepare(`UPDATE template_bill_split_rows SET merged_group_seq = NULL, updated_at = ? WHERE template_id = ? AND merged_group_seq IN (${placeholders})`)
          .run(now, templateId, ...dissolvedGroups);
      }
      db.prepare('DELETE FROM template_bill_split_rows WHERE template_id = ? AND seq_no > ?').run(templateId, nextN);
    }

    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// 不改「费用账单」标记（由 setBillSplitFeeBillRow 维护）；费用账单行的 Credit / Debit 映射照存，生成时按费用规则取舍。
function saveBillSplitRow(db, templateId, row) {
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE template_bill_split_rows
    SET currency_source_field = ?,
        credit_source_field = ?,
        debit_source_field = ?,
        amount_source_field = ?,
        row_status = ?,
        updated_at = ?
    WHERE template_id = ? AND seq_no = ?
  `).run(
    normalizeText(row.currencySourceField),
    normalizeText(row.creditSourceField),
    normalizeText(row.debitSourceField),
    normalizeText(row.amountSourceField),
    row.rowStatus === 'completed' ? 'completed' : 'draft',
    now,
    templateId,
    Number(row.seqNo)
  );
}

// v3.2.19：一个模板最多一行费用账单。seqNo 为 null 时取消；指定行不存在时抛错且不改动。
// 只改标记、不清该行已存的映射：生成时费用行不读 Credit，误勾后取消即可恢复原映射。
function setBillSplitFeeBillRow(db, templateId, seqNo) {
  const now = new Date().toISOString();
  const targetSeqNo = seqNo === null || seqNo === undefined ? null : Number(seqNo);
  db.exec('BEGIN');
  try {
    if (targetSeqNo !== null) {
      const exists = db
        .prepare('SELECT 1 FROM template_bill_split_rows WHERE template_id = ? AND seq_no = ?')
        .get(templateId, targetSeqNo);
      if (!exists) {
        const error = new Error(`拆分账单第 ${targetSeqNo} 份不存在`);
        error.code = 'BILL_SPLIT_ROW_NOT_FOUND';
        throw error;
      }
    }
    // 离开费用账单的行：保留的 Credit 与 Debit 同列时清空 Credit（费用期间只有 Debit 生效，
    // 恢复后不能让同一列既记收入又记支出）。
    db.prepare(`
      UPDATE template_bill_split_rows
      SET credit_source_field = '', updated_at = ?
      WHERE template_id = ? AND is_fee_bill <> 0 AND (? IS NULL OR seq_no <> ?)
        AND credit_source_field <> '' AND credit_source_field = debit_source_field
    `).run(now, templateId, targetSeqNo, targetSeqNo);
    db.prepare(`
      UPDATE template_bill_split_rows
      SET is_fee_bill = 0, updated_at = ?
      WHERE template_id = ? AND is_fee_bill <> 0
    `).run(now, templateId);
    if (targetSeqNo !== null) {
      db.prepare(`
        UPDATE template_bill_split_rows
        SET is_fee_bill = 1, updated_at = ?
        WHERE template_id = ? AND seq_no = ?
      `).run(now, templateId, targetSeqNo);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function deleteBillSplitRow(db, templateId, seqNo) {
  // Q-OT6 = C / C1 surgical: 删除行 + 解除受影响的合并组以维护 PRD §Q-A3 不变量
  // 受影响 = (1) 删除行自身所在的合并组 (2) 任一其它合并组中存在 seq >= seqNo 的成员
  const now = new Date().toISOString();
  const dissolvedGroups = [];
  db.exec('BEGIN');
  try {
    const target = db
      .prepare('SELECT merged_group_seq FROM template_bill_split_rows WHERE template_id = ? AND seq_no = ?')
      .get(templateId, seqNo);
    if (!target) {
      db.exec('COMMIT');
      return { dissolvedGroups };
    }

    if (target.merged_group_seq !== null && target.merged_group_seq !== undefined) {
      dissolvedGroups.push(Number(target.merged_group_seq));
    }
    const otherAffected = db
      .prepare(`
        SELECT DISTINCT merged_group_seq
        FROM template_bill_split_rows
        WHERE template_id = ?
          AND merged_group_seq IS NOT NULL
          AND seq_no >= ?
          AND seq_no != ?
      `)
      .all(templateId, seqNo, seqNo)
      .map((row) => Number(row.merged_group_seq))
      .filter((groupSeq) => !dissolvedGroups.includes(groupSeq));
    dissolvedGroups.push(...otherAffected);

    if (dissolvedGroups.length > 0) {
      const placeholders = dissolvedGroups.map(() => '?').join(',');
      db.prepare(`
        UPDATE template_bill_split_rows
        SET merged_group_seq = NULL, updated_at = ?
        WHERE template_id = ? AND merged_group_seq IN (${placeholders})
      `).run(now, templateId, ...dissolvedGroups);
    }

    db.prepare('DELETE FROM template_bill_split_rows WHERE template_id = ? AND seq_no = ?').run(templateId, seqNo);

    db.prepare(`
      UPDATE template_bill_split_rows
      SET seq_no = seq_no - 1,
          updated_at = ?
      WHERE template_id = ? AND seq_no > ?
    `).run(now, templateId, seqNo);

    db.exec('COMMIT');
    return { dissolvedGroups };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function saveBillSplitMergeGroup(db, templateId, seqNos = []) {
  if (!Array.isArray(seqNos) || seqNos.length < 2) {
    return;
  }
  const minSeq = Math.min(...seqNos.map(Number));
  const now = new Date().toISOString();
  const placeholders = seqNos.map(() => '?').join(',');
  db.prepare(`
    UPDATE template_bill_split_rows
    SET merged_group_seq = ?,
        updated_at = ?
    WHERE template_id = ? AND seq_no IN (${placeholders})
  `).run(minSeq, now, templateId, ...seqNos.map(Number));
}

function clearBillSplitMergeGroups(db, templateId) {
  const now = new Date().toISOString();
  db.prepare('UPDATE template_bill_split_rows SET merged_group_seq = NULL, updated_at = ? WHERE template_id = ? AND merged_group_seq IS NOT NULL')
    .run(now, templateId);
}

function getBillSplitAmountRules(db, templateId) {
  return db
    .prepare(`
      SELECT
        target_field AS targetField,
        condition_field AS conditionField,
        condition_value AS conditionValue,
        mapped_field AS mappedField,
        row_index AS rowIndex
      FROM template_bill_split_amount_rules
      WHERE template_id = ?
      ORDER BY row_index ASC
    `)
    .all(templateId)
    .map((row) => ({
      targetField: normalizeText(row.targetField),
      conditionField: normalizeText(row.conditionField),
      conditionValue: normalizeText(row.conditionValue),
      mappedField: normalizeText(row.mappedField),
      rowIndex: Number(row.rowIndex || 0)
    }));
}

function saveBillSplitAmountRules(db, templateId, rules = []) {
  const now = new Date().toISOString();
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM template_bill_split_amount_rules WHERE template_id = ?').run(templateId);
    const insertStmt = db.prepare(`
      INSERT INTO template_bill_split_amount_rules (
        template_id, target_field, condition_field, condition_value, mapped_field, row_index, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    (Array.isArray(rules) ? rules : []).forEach((rule, index) => {
      insertStmt.run(
        templateId,
        normalizeText(rule.targetField),
        normalizeText(rule.conditionField),
        normalizeText(rule.conditionValue),
        normalizeText(rule.mappedField),
        Number.isInteger(rule.rowIndex) ? rule.rowIndex : index,
        now,
        now
      );
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function getBillSplitMeta(db, templateId) {
  const row = db
    .prepare(`
      SELECT
        signed_amount_source_field AS signedAmountSourceField,
        signed_amount_target_seq_nos AS signedAmountTargetSeqNos,
        by_field_amount_target_seq_nos AS byFieldAmountTargetSeqNos,
        fee_amount_formula_enabled AS feeAmountFormulaEnabled,
        fee_amount_formula_json AS feeAmountFormulaJson,
        row_filter_rules_json AS rowFilterRulesJson,
        fee_field_mapping_enabled AS feeFieldMappingEnabled,
        fee_field_mappings_json AS feeFieldMappingsJson
      FROM template_bill_split_meta
      WHERE template_id = ?
    `)
    .get(templateId);
  return {
    signedAmountSourceField: row ? normalizeText(row.signedAmountSourceField) : '',
    signedAmountTargetSeqNos: row && row.signedAmountTargetSeqNos
      ? row.signedAmountTargetSeqNos.split(',').filter(Boolean).map(Number)
      : [],
    byFieldAmountTargetSeqNos: row && row.byFieldAmountTargetSeqNos
      ? row.byFieldAmountTargetSeqNos.split(',').filter(Boolean).map(Number)
      : [],
    feeAmountFormulaEnabled: Boolean(row) && Number(row.feeAmountFormulaEnabled) === 1,
    feeAmountFormula: row ? normalizeFeeAmountFormula(row.feeAmountFormulaJson) : [],
    rowFilterRules: row ? normalizeBillSplitRowFilterRules(row.rowFilterRulesJson) : [],
    feeFieldMappingEnabled: Boolean(row) && Number(row.feeFieldMappingEnabled) === 1,
    feeFieldMappings: row ? normalizeFeeFieldMappings(row.feeFieldMappingsJson) : []
  };
}

// 只更新载荷中出现的字段，其余保持原值（v3.2.19 起费用账单公式与正负号/指定账单分开保存）。
function saveBillSplitMeta(db, templateId, meta = {}) {
  const now = new Date().toISOString();
  const has = (key) => Boolean(meta) && Object.prototype.hasOwnProperty.call(meta, key) && meta[key] !== undefined;
  const joinSeqNos = (value) => (Array.isArray(value) ? value.join(',') : '');
  const columns = [];
  if (has('signedAmountSourceField')) {
    columns.push(['signed_amount_source_field', normalizeText(meta.signedAmountSourceField)]);
  }
  if (has('signedAmountTargetSeqNos')) {
    columns.push(['signed_amount_target_seq_nos', joinSeqNos(meta.signedAmountTargetSeqNos)]);
  }
  if (has('byFieldAmountTargetSeqNos')) {
    columns.push(['by_field_amount_target_seq_nos', joinSeqNos(meta.byFieldAmountTargetSeqNos)]);
  }
  if (has('feeAmountFormulaEnabled')) {
    columns.push(['fee_amount_formula_enabled', meta.feeAmountFormulaEnabled ? 1 : 0]);
  }
  if (has('feeAmountFormula')) {
    const formula = normalizeFeeAmountFormula(meta.feeAmountFormula);
    columns.push(['fee_amount_formula_json', formula.length ? JSON.stringify(formula) : '']);
  }
  if (has('rowFilterRules')) {
    const rules = normalizeBillSplitRowFilterRules(meta.rowFilterRules);
    columns.push(['row_filter_rules_json', rules.length ? JSON.stringify(rules) : '']);
  }
  if (has('feeFieldMappingEnabled')) {
    columns.push(['fee_field_mapping_enabled', meta.feeFieldMappingEnabled ? 1 : 0]);
  }
  if (has('feeFieldMappings')) {
    const mappings = normalizeFeeFieldMappings(meta.feeFieldMappings);
    columns.push(['fee_field_mappings_json', mappings.length ? JSON.stringify(mappings) : '']);
  }
  const existing = db.prepare('SELECT 1 FROM template_bill_split_meta WHERE template_id = ?').get(templateId);
  if (!existing) {
    db.prepare(`
      INSERT INTO template_bill_split_meta (template_id, created_at, updated_at)
      VALUES (?, ?, ?)
    `).run(templateId, now, now);
  }
  const assignments = columns.map(([column]) => `${column} = ?`).concat('updated_at = ?');
  db.prepare(`
    UPDATE template_bill_split_meta
    SET ${assignments.join(', ')}
    WHERE template_id = ?
  `).run(...columns.map(([, value]) => value), now, templateId);
}

// v3.2.21：拆分/合并账单映射关系管理【返回】——在一个事务内把本弹窗管理的配置恢复为打开时的快照：
//   拆分行（映射、完成状态、合并组、费用账单标记）、按字段取发生额规则、按正负号字段与指定账单序号、
//   发生额取值特殊处理（勾选与公式）、字段映射特殊处理（勾选与设置）。
//   不改主映射、拆分映射与「根据字段值过滤账单」规则（它们由映射关系管理【保存】管理）。
//   快照形状同 getBillSplitRows / getBillSplitAmountRules / getBillSplitMeta 的返回值，调用方负责校验。
function restoreBillSplitEditableConfig(db, templateId, snapshot = {}) {
  const now = new Date().toISOString();
  const rows = Array.isArray(snapshot.billSplitRows) ? snapshot.billSplitRows : [];
  const rules = Array.isArray(snapshot.billSplitAmountRules) ? snapshot.billSplitAmountRules : [];
  const meta = snapshot.billSplitMeta && typeof snapshot.billSplitMeta === 'object' ? snapshot.billSplitMeta : {};
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM template_bill_split_rows WHERE template_id = ?').run(templateId);
    const insertRow = db.prepare(`
      INSERT INTO template_bill_split_rows (
        template_id, seq_no, currency_source_field, credit_source_field, debit_source_field,
        amount_source_field, row_status, merged_group_seq, is_fee_bill, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    rows.forEach((row) => {
      insertRow.run(
        templateId,
        Number(row.seqNo),
        normalizeText(row.currencySourceField),
        normalizeText(row.creditSourceField),
        normalizeText(row.debitSourceField),
        normalizeText(row.amountSourceField),
        row.rowStatus === 'completed' ? 'completed' : 'draft',
        row.mergedGroupSeq === null || row.mergedGroupSeq === undefined ? null : Number(row.mergedGroupSeq),
        row.isFeeBill === true ? 1 : 0,
        now,
        now
      );
    });
    db.prepare('DELETE FROM template_bill_split_amount_rules WHERE template_id = ?').run(templateId);
    const insertRule = db.prepare(`
      INSERT INTO template_bill_split_amount_rules (
        template_id, target_field, condition_field, condition_value, mapped_field, row_index, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    rules.forEach((rule, index) => {
      insertRule.run(
        templateId,
        normalizeText(rule.targetField),
        normalizeText(rule.conditionField),
        normalizeText(rule.conditionValue),
        normalizeText(rule.mappedField),
        Number.isInteger(rule.rowIndex) ? rule.rowIndex : index,
        now,
        now
      );
    });
    saveBillSplitMeta(db, templateId, {
      signedAmountSourceField: normalizeText(meta.signedAmountSourceField),
      signedAmountTargetSeqNos: Array.isArray(meta.signedAmountTargetSeqNos) ? meta.signedAmountTargetSeqNos : [],
      byFieldAmountTargetSeqNos: Array.isArray(meta.byFieldAmountTargetSeqNos) ? meta.byFieldAmountTargetSeqNos : [],
      feeAmountFormulaEnabled: meta.feeAmountFormulaEnabled === true,
      feeAmountFormula: normalizeFeeAmountFormula(meta.feeAmountFormula),
      feeFieldMappingEnabled: meta.feeFieldMappingEnabled === true,
      feeFieldMappings: normalizeFeeFieldMappings(meta.feeFieldMappings)
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// v3.2.24：写入模板类型。余额账单模板只能是渠道子模板：strict（映射【保存】）时不属于渠道即拒绝，
//   否则（模板包导入）不属于渠道的按明细账单写入。
// v3.2.27：明细+余额账单同样只能是渠道子模板。balanceCheckField（「Balance（余额校验）」取的列）只对它有意义：
//   传入时一并写入，不传时保持原值；写成其他类型时一律清空。
function writeTemplateType(db, templateId, templateType, { strict = true, balanceCheckField = undefined } = {}) {
  const row = db.prepare('SELECT name, channel_id AS channelId FROM templates WHERE id = ?').get(Number(templateId));
  if (!row) return null;
  let normalized = normalizeTemplateType(templateType);
  if (normalized !== TEMPLATE_TYPES.detail && !row.channelId) {
    if (strict) {
      const label = normalized === TEMPLATE_TYPES.balance ? '余额账单模板' : '明细+余额账单模板';
      const error = new Error(`${label}必须是渠道的子模板，请先勾选【子模板】并选择渠道`);
      error.code = 'TEMPLATE_TYPE_REQUIRES_CHANNEL';
      error.context = { templateId: Number(templateId) };
      throw error;
    }
    normalized = TEMPLATE_TYPES.detail;
  }
  if (normalized !== TEMPLATE_TYPES.detailBalance) {
    db.prepare("UPDATE templates SET template_type = ?, balance_check_field = '' WHERE id = ?").run(normalized, Number(templateId));
  } else if (balanceCheckField !== undefined) {
    db.prepare('UPDATE templates SET template_type = ?, balance_check_field = ? WHERE id = ?')
      .run(normalized, normalizeText(balanceCheckField), Number(templateId));
  } else {
    db.prepare('UPDATE templates SET template_type = ? WHERE id = ?').run(normalized, Number(templateId));
  }
  return normalized;
}

function setTemplateType(db, templateId, templateType, balanceCheckField = undefined) {
  return writeTemplateType(db, templateId, templateType, { strict: false, balanceCheckField });
}

function listTemplateBundleEntries(db) {
  return listTemplates(db).map((template) => {
    const payload = getTemplateMappings(db, template.id);

    // v1.5.3 R2：bundle 导出带 accountNature，且包含 own 账号（bundle 是全量备份/恢复场景，特例放行）
    // 独立再查一次大账号（含 own），然后分组，避免依赖 payload.bigAccounts（后者来自 getTemplateMappings 默认过滤 own）
    const allBigAccountsWithNature = groupBigAccountRows(
      getTemplateBigAccounts(db, template.id, { includeOwn: true })
    );

    return {
      templateKey: template.templateKey,
      name: template.name,
      sourceFileName: template.sourceFileName,
      headers: template.headers,
      // v3.2.15（bundle v5）：所属渠道名，取代 isParent / parentTemplateKey。
      channelName: template.channelName || null,
      // v3.2.31（bundle v17）：不属于渠道的模板共用的地区；渠道的共用地区在包的渠道条目上
      ...(!template.channelId && template.sharedLocations.length ? { sharedLocations: template.sharedLocations.slice() } : {}),
      // v3.2.24（bundle v11）：模板类型；明细账单不写，旧包缺省即明细账单
      ...(template.templateType === TEMPLATE_TYPES.balance ? { templateType: TEMPLATE_TYPES.balance } : {}),
      // v3.2.27（bundle v14）：明细+余额账单模板带类型与「Balance（余额校验）」取的列
      ...(template.templateType === TEMPLATE_TYPES.detailBalance
        ? { templateType: TEMPLATE_TYPES.detailBalance, balanceCheckField: template.balanceCheckField || '' }
        : {}),
      // v1.5.2 需求 3：文件名固定字段随 bundle 透传
      filenameFixedField: template.filenameFixedField || '',
      mappings: payload ? payload.mappings.map((mapping) => ({ ...mapping })) : [],
      bigAccounts: allBigAccountsWithNature.map((item) => ({
        merchantId: item.merchantId,
        currencies: item.currencies.slice(),
        isMultiCurrency: Boolean(item.isMultiCurrency),
        // v1.5.3 R2：bundleVersion 保持 v3，字段可选，旧版读取时被忽略
        accountNature: item.accountNature || 'client'
      })),
      fixedAssignments: payload ? payload.fixedAssignments.map((item) => ({ ...item })) : [],
      // v3.2.16（bundle v6）：MerchantId「原始账单仅有币种无账户号」的 币种 → 大账号
      currencyBigAccounts: payload && Array.isArray(payload.currencyBigAccounts)
        ? payload.currencyBigAccounts.map((item) => ({ currency: item.currency, merchantId: item.merchantId }))
        : [],
      amountSplitRules: payload && Array.isArray(payload.amountSplitRules)
        ? payload.amountSplitRules.map((rule) => ({ ...rule }))
        : [],
      billSplitMappings: payload && Array.isArray(payload.billSplitMappings)
        ? payload.billSplitMappings.map((m) => ({ ...m, mappedFields: Array.isArray(m.mappedFields) ? m.mappedFields.slice() : [] }))
        : [],
      billSplitRows: payload && Array.isArray(payload.billSplitRows)
        ? payload.billSplitRows.map((r) => ({ ...r }))
        : [],
      billSplitAmountRules: payload && Array.isArray(payload.billSplitAmountRules)
        ? payload.billSplitAmountRules.map((r) => ({ ...r }))
        : [],
      // v3.2.19：费用账单公式、过滤规则随包导出（拆分行的 isFeeBill 已在 billSplitRows 中；
      //   「根据字段值过滤账单」开关是映射行，已在 mappings 中）
      billSplitMeta: payload && payload.billSplitMeta
        ? {
            signedAmountSourceField: payload.billSplitMeta.signedAmountSourceField || '',
            feeAmountFormulaEnabled: Boolean(payload.billSplitMeta.feeAmountFormulaEnabled),
            feeAmountFormula: normalizeFeeAmountFormula(payload.billSplitMeta.feeAmountFormula),
            rowFilterRules: normalizeBillSplitRowFilterRules(payload.billSplitMeta.rowFilterRules),
            // v3.2.21（bundle v9）：费用账单「字段映射特殊处理」
            feeFieldMappingEnabled: Boolean(payload.billSplitMeta.feeFieldMappingEnabled),
            feeFieldMappings: normalizeFeeFieldMappings(payload.billSplitMeta.feeFieldMappings)
          }
        : {
            signedAmountSourceField: '',
            feeAmountFormulaEnabled: false,
            feeAmountFormula: [],
            rowFilterRules: [],
            feeFieldMappingEnabled: false,
            feeFieldMappings: []
          },
      dateFormat: template.dateFormat || 'auto',
      // v3.2.18（bundle v7）：特征值列表；映射行的特征值选择在 mappings / billSplitMappings 的 mappedFields 中
      featureFilters: Array.isArray(template.featureFilters)
        ? template.featureFilters.map((item) => ({ ...item }))
        : [],
      // v3.2.19（bundle v8）：原始账单预处理的过滤规则；「过滤账单」开关是映射行，已在 mappings 中
      preprocessRowFilterRules: normalizeRowFilterRules(template.preprocessRowFilterRules),
      // v3.2.26（bundle v13）：「单一日期文件过滤原始账单」；未勾选时不带，包内容与旧版一致
      ...(template.preprocessSingleDateFilter ? { preprocessSingleDateFilter: true } : {}),
      // v3.2.35（bundle v18）：「存在Pending账单」的设置；没有设置时不带，包内容与旧版一致。记录不随包导出
      ...(template.pendingBillConfig ? { pendingBillConfig: template.pendingBillConfig } : {}),
      // v3.2.37（bundle v19）：「模板表头字段不固定」的设置；没有设置时不带
      ...(template.variableHeaderConfig ? { variableHeaderConfig: template.variableHeaderConfig } : {}),
      // v3.2.38（bundle v20）：「需要币种映射」的设置；没有设置时不带
      ...(template.currencyValueMappingConfig ? { currencyValueMappingConfig: template.currencyValueMappingConfig } : {}),
      // 跨 Sheet 回填（bundle v10）：原始账单预处理「跨 Sheet 回填」规则；开关是映射行，已在 mappings 中
      crossSheetBackfillRule: hasCrossSheetBackfillSettings(template.crossSheetBackfillRule)
        ? normalizeCrossSheetBackfillRule(template.crossSheetBackfillRule)
        : null,
      createdAt: template.createdAt,
      updatedAt: template.updatedAt
    };
  });
}

module.exports = {
  clearBillSplitMergeGroups,
  deleteBillSplitRow,
  deleteTemplate,
  getAmountSplitRules,
  getBillSplitAmountRules,
  getBillSplitMappings,
  getBillSplitMeta,
  getBillSplitRows,
  getTemplate,
  getTemplateBigAccounts,
  getTemplateCurrencyBigAccounts,
  getTemplateFixedAssignments,
  getTemplateByKey,
  getTemplateByName,
  getTemplateMappings,
  getTemplatesByBankName,
  listTemplateBundleEntries,
  setTemplateType,
  listTemplateFeatureFilterReferences,
  listTemplates,
  renameTemplate,
  restoreBillSplitEditableConfig,
  saveAmountSplitRules,
  saveBillSplitAmountRules,
  saveBillSplitMappings,
  saveBillSplitMergeGroup,
  saveBillSplitMeta,
  saveBillSplitRow,
  saveBillSplitRowCount,
  saveMappings,
  setBillSplitFeeBillRow,
  saveTemplateFeatureFilters,
  saveTemplateFilenameFixedField,
  updateTemplateHeaders,
  upsertTemplate
};
