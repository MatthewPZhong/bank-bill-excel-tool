'use strict';

// v3.2.18 模板管理【更新】：新旧表头对比、模板配置中引用源字段的位置收集，以及生成前的失效引用拦截。
// 纯函数，不读写数据库与文件；映射标记常量由 main.js 注入，与保存校验、生成逻辑同一口径。
const {
  FileValidationError,
  FIXED_FIELD_VALUE_PREFIX,
  MERCHANT_ID_CURRENCY_ONLY_MARKER,
  normalizeCell
} = require('../backend/file-service/common');
const { isFieldCompareOperator } = require('../backend/file-service/row-filter-rules');
const { parseLogicValueFeatureFilterRef } = require('../backend/file-service/logic-value');
const { normalizeCrossSheetBackfillRule } = require('../backend/file-service/cross-sheet-backfill');
const { PENDING_BILL_RULE_GROUPS, collectPendingBillFeatureIds, normalizePendingBillConfig } = require('../backend/file-service/pending-bill');
const { hasReplacementCharacter } = require('../backend/file-service/csv-encoding');
const { createHeadersEncodingStaleError, hasGarbledHeaders } = require('./statement-source-encoding');

function normalizeHeaderList(headers) {
  return Array.isArray(headers) ? headers.map((header) => normalizeCell(header)) : [];
}

function uniqueNonEmpty(values) {
  return Array.from(new Set(values.filter((value) => value !== '')));
}

// identical 与 findConflictingTemplateByHeaders 同口径：规范化后整组比较（含中间空白占位）。
function diffTemplateHeaders(previousHeaders, nextHeaders) {
  const previous = normalizeHeaderList(previousHeaders);
  const next = normalizeHeaderList(nextHeaders);
  const identical = JSON.stringify(previous) === JSON.stringify(next);
  const previousSet = new Set(previous.filter(Boolean));
  const nextSet = new Set(next.filter(Boolean));
  const added = uniqueNonEmpty(next).filter((header) => !previousSet.has(header));
  const removed = uniqueNonEmpty(previous).filter((header) => !nextSet.has(header));
  const commonInPrevious = uniqueNonEmpty(previous).filter((header) => nextSet.has(header));
  const commonInNext = uniqueNonEmpty(next).filter((header) => previousSet.has(header));
  const relativeOrderChanged = JSON.stringify(commonInPrevious) !== JSON.stringify(commonInNext);
  // 字段集合未变、仅空白列或重名列位置变化时，也视为顺序调整。
  const orderChanged = !identical && (relativeOrderChanged || (!added.length && !removed.length));
  return { identical, added, removed, orderChanged };
}

function createTemplateHeaderUpdateTools(constants = {}) {
  const {
    BALANCE_DISABLED_OPTION,
    BALANCE_CALCULATED_OPTION,
    CONCAT_FIELDS_MAPPING_FIELD,
    FEATURE_FILTER_MAPPING_FIELD,
    LOGIC_VALUE_MAPPING_FIELD,
    AMOUNT_SPLIT_BY_FIELD_MAPPING_FIELD,
    AMOUNT_SPLIT_BY_FIELD_ENABLED_OPTION,
    FILE_NAME_ACCOUNT_RECOGNITION_MAPPING_FIELD,
    FILE_NAME_ONLY_RECOGNITION_MAPPING_FIELD,
    NEGATIVE_AMOUNT_CONVERSION_MAPPING_FIELD,
    BIDIRECTIONAL_ACCOUNT_MATCH_MAPPING_FIELD,
    ROW_CURRENCY_FROM_CONTENT_MAPPING_FIELD,
    ALL_ACCOUNTS_MAPPING_FIELD,
    SOURCE_CP932_MAPPING_FIELD,
    PENDING_BILL_MAPPING_FIELD,
    PENDING_BILL_ENABLED_OPTION,
    BILL_SPLIT_MERGE_MAPPING_FIELD,
    BILL_SPLIT_MERGE_ENABLED_OPTION,
    REUSE_MODULE_MAPPING_FIELD,
    BILL_SPLIT_ROW_FILTER_MAPPING_FIELD,
    BILL_SPLIT_ROW_FILTER_ENABLED_OPTION,
    PREPROCESS_ROW_FILTER_MAPPING_FIELD,
    PREPROCESS_ROW_FILTER_ENABLED_OPTION,
    DUPLICATE_ROW_FILTER_MAPPING_FIELD,
    CROSS_SHEET_BACKFILL_MAPPING_FIELD,
    CROSS_SHEET_BACKFILL_ENABLED_OPTION,
    SIGNED_AMOUNT_MAPPING_FIELD,
    AMOUNT_BASED_NAME_MAPPING_FIELD,
    AMOUNT_BASED_ACCOUNT_MAPPING_FIELD
  } = constants;
  // 生成器把这三个高级字段的映射值整体当作一个列名读取（file-service.js normalizeCell(amountMappingRules.*)），
  // 多字段配置会被拼成「A,B」这一列名，而不是分别读取 A、B。
  const scalarSourceTargetFields = new Set([
    SIGNED_AMOUNT_MAPPING_FIELD,
    AMOUNT_BASED_NAME_MAPPING_FIELD,
    AMOUNT_BASED_ACCOUNT_MAPPING_FIELD
  ].filter(Boolean));
  const switchTargetFields = new Set([
    AMOUNT_SPLIT_BY_FIELD_MAPPING_FIELD,
    // v3.2.25：优先识读文件名/sheet名（只有勾选状态，不引用源字段）
    FILE_NAME_ACCOUNT_RECOGNITION_MAPPING_FIELD,
    // v3.2.37：只识读文件名（只有勾选状态，不引用源字段）
    FILE_NAME_ONLY_RECOGNITION_MAPPING_FIELD,
    // v3.2.28：发生额存在负数（只有勾选状态，不引用源字段）
    NEGATIVE_AMOUNT_CONVERSION_MAPPING_FIELD,
    // v3.2.30：采用双向子串识别账户号（只有勾选状态，不引用源字段）
    BIDIRECTIONAL_ACCOUNT_MATCH_MAPPING_FIELD,
    // 币种取自账单内容（只有勾选状态，不引用源字段）
    ROW_CURRENCY_FROM_CONTENT_MAPPING_FIELD,
    // v3.2.37：需要生成自有及其他账户账单（只有勾选状态，不引用源字段）
    ALL_ACCOUNTS_MAPPING_FIELD,
    // v3.2.38：原始账单为CP932 编码（只有勾选状态，不引用源字段）
    SOURCE_CP932_MAPPING_FIELD,
    // v3.2.35：存在Pending账单（只有勾选状态；识别字段与判定规则另行收集）
    PENDING_BILL_MAPPING_FIELD,
    BILL_SPLIT_MERGE_MAPPING_FIELD,
    REUSE_MODULE_MAPPING_FIELD,
    BILL_SPLIT_ROW_FILTER_MAPPING_FIELD,
    PREPROCESS_ROW_FILTER_MAPPING_FIELD,
    DUPLICATE_ROW_FILTER_MAPPING_FIELD,
    CROSS_SHEET_BACKFILL_MAPPING_FIELD
  ].filter(Boolean));
  // 规则类引用（判断字段、取值字段、拆分行字段、筛选字段）：非空且不是固定值即为源字段。
  function isRuleSourceValue(value) {
    const normalized = normalizeCell(value);
    return normalized !== '' && !normalized.startsWith(FIXED_FIELD_VALUE_PREFIX);
  }


  // 与 main.js normalizeMappedFields 一致：mappedFields 非空（去空去重后）优先，否则取 mappedField。
  function normalizeMappedFields(mapping) {
    const fields = uniqueNonEmpty((Array.isArray(mapping && mapping.mappedFields) ? mapping.mappedFields : [])
      .map((value) => normalizeCell(value)));
    if (fields.length) return fields;
    const fallback = normalizeCell(mapping && mapping.mappedField);
    return fallback ? [fallback] : [];
  }

  function findSwitchValue(mappings, targetField) {
    const mapping = (mappings || []).find((item) => normalizeCell(item && item.templateField) === targetField);
    return normalizeCell(mapping && mapping.mappedField);
  }

  // 一条映射实际引用的源字段，与生成器（main.js buildMappedFieldLookup、file-service.js buildMappedRows）逐项一致：
  // - 模式只由外层 mappedField 决定：字段筛选特征值不读源列；拼接取 mappedFields；其余在 mappedFields（含单个元素）
  //   非空时优先于 mappedField。展开后的 token 即使与模式名称、选项文字同名，也按源列读取。
  // - MerchantId 只在第一个 token 为按币种取大账号标记时整体走回填（其余 token 不读）；标记在后续位置时按源列读取。
  // - Balance 只在整条映射是单个「无」「通过发生额计算」时为选项；拼接中的同名 token 按源列读取。
  // - 按正负号拆分的发生额、根据发生额做映射的户名 / 账户号：整体作为一个列名读取（多字段时为逗号拼接的列名）。
  // - 固定值（__FIXED__: 前缀）不读源列。
  // - 逻辑取值（v3.2.19）：只读 mappedFields 中的候补字段，模式名本身不是源列。
  //   v3.2.21：特征值候补不读源列（其筛选源字段按特征值引用收集，见 usedFeatureFilterIds）。
  function mappingSourceFields(target, mapping) {
    const mappedField = normalizeCell(mapping && mapping.mappedField);
    if (mappedField === FEATURE_FILTER_MAPPING_FIELD) return [];
    // 候补字段都是表头下拉选出的真实列，生成时一律按列名读取（不解释固定值前缀），故不按固定值过滤。
    //   没有候补字段的旧映射（v3.2.18 及更早直接映射名为「逻辑取值」的源列）生成时按该源列读取，引用即该列。
    if (LOGIC_VALUE_MAPPING_FIELD && mappedField === LOGIC_VALUE_MAPPING_FIELD) {
      const candidates = uniqueNonEmpty((Array.isArray(mapping && mapping.mappedFields) ? mapping.mappedFields : [])
        .map((value) => normalizeCell(value)));
      if (!candidates.length) return [LOGIC_VALUE_MAPPING_FIELD];
      return candidates.filter((value) => parseLogicValueFeatureFilterRef(value) === null);
    }
    const values = normalizeMappedFields(mapping);
    const multi = mappedField === CONCAT_FIELDS_MAPPING_FIELD || values.length > 1;
    if (scalarSourceTargetFields.has(target)) {
      // 与 buildMappedFieldLookup 得到的取值一致，再按生成器的 normalizeCell(String(value)) 得到实际读取的列名。
      const rawFields = Array.isArray(mapping && mapping.mappedFields) ? mapping.mappedFields : [];
      const lookupValue = mappedField === CONCAT_FIELDS_MAPPING_FIELD
        ? (rawFields.length ? rawFields : values)
        : (values.length > 1 ? values : (values[0] || ''));
      const field = normalizeCell(String(lookupValue));
      return isRuleSourceValue(field) ? [field] : [];
    }
    const tokens = multi ? values : values.slice(0, 1);
    if (target === 'MerchantId' && tokens[0] === MERCHANT_ID_CURRENCY_ONLY_MARKER) return [];
    if (target === 'Balance' && !multi
      && (tokens[0] === BALANCE_DISABLED_OPTION || tokens[0] === BALANCE_CALCULATED_OPTION)) return [];
    return uniqueNonEmpty(tokens).filter(isRuleSourceValue);
  }

  // v3.2.18 多特征值：映射行所选特征值 id 存于 mappedFields[0]（与 file-service getFeatureFilterRef 一致）。
  // v3.2.21：「逻辑取值」候补里的特征值同样算使用。
  function usedFeatureFilterIds(mappings) {
    const ids = new Set();
    (mappings || []).forEach((mapping) => {
      const mappedField = normalizeCell(mapping && mapping.mappedField);
      const values = Array.isArray(mapping && mapping.mappedFields) ? mapping.mappedFields : [];
      if (LOGIC_VALUE_MAPPING_FIELD && mappedField === LOGIC_VALUE_MAPPING_FIELD) {
        values.forEach((value) => {
          const ref = normalizeCell(parseLogicValueFeatureFilterRef(normalizeCell(value)));
          if (ref) ids.add(ref);
        });
        return;
      }
      if (mappedField !== FEATURE_FILTER_MAPPING_FIELD) return;
      const ref = normalizeCell(values[0]);
      if (ref) ids.add(ref);
    });
    return ids;
  }

  // 收集模板配置中所有引用源字段的位置。active 与生成时实际读取的口径一致：
  // 主映射始终读取；按字段区分发生额开启时读取完整规则；拆分/合并开启时读取拆分行（仅 completed）、
  // 拆分金额规则与按正负号拆分的字段，不复用主映射时还读取拆分映射；
  // 费用账单发生额公式（v3.2.19）在拆分开启、勾选特殊取值且有已完成的费用账单行时读取；
  // 费用账单字段映射特殊处理（v3.2.21）取模板文件字段的项，同样在拆分开启、勾选且有已完成的费用账单行时读取；
  // 过滤规则（v3.2.19）在拆分开启且勾选「根据字段值过滤账单」时读取，此时未命中的行走主映射；
  // 原始账单预处理「过滤账单」的过滤规则（v3.2.19）勾选即读取，与拆分无关；两类规则的字段运算还读取比较字段；
  // 特征值（v3.2.18 起可有多个）各自的筛选字段只在实际生效的映射选用该特征值时读取。
  // ruleValues（v3.2.38，可选数组）：另收集条件值（不是列名），见 collectRuleValues。
  function collectTemplateFieldReferences(input = {}, { ruleValues = null } = {}) {
    const mappings = Array.isArray(input.mappings) ? input.mappings : [];
    const references = [];
    const noteRuleValue = (item) => {
      if (ruleValues) ruleValues.push(item);
    };
    // 映射类引用已按目标字段过滤；规则类引用只排除空值与固定值。
    const push = (reference) => {
      if (isRuleSourceValue(reference.field)) {
        references.push({ ...reference, field: normalizeCell(reference.field) });
      }
    };

    const amountSplitEnabled = findSwitchValue(mappings, AMOUNT_SPLIT_BY_FIELD_MAPPING_FIELD)
      === AMOUNT_SPLIT_BY_FIELD_ENABLED_OPTION;
    const billSplitEnabled = findSwitchValue(mappings, BILL_SPLIT_MERGE_MAPPING_FIELD)
      === BILL_SPLIT_MERGE_ENABLED_OPTION;
    const reuseModuleMapping = findSwitchValue(mappings, REUSE_MODULE_MAPPING_FIELD) !== '否';
    const billSplitMappingActive = billSplitEnabled && !reuseModuleMapping;
    const rowFilterActive = billSplitEnabled
      && Boolean(BILL_SPLIT_ROW_FILTER_MAPPING_FIELD)
      && findSwitchValue(mappings, BILL_SPLIT_ROW_FILTER_MAPPING_FIELD) === BILL_SPLIT_ROW_FILTER_ENABLED_OPTION;
    const preprocessRowFilterActive = Boolean(PREPROCESS_ROW_FILTER_MAPPING_FIELD)
      && findSwitchValue(mappings, PREPROCESS_ROW_FILTER_MAPPING_FIELD) === PREPROCESS_ROW_FILTER_ENABLED_OPTION;
    // 过滤规则：每个条件的字段；字段运算（等于（字段）等）的值也是源字段（比较字段）。
    const pushRowFilterRules = (rules, area, active, extra = {}) => {
      (Array.isArray(rules) ? rules : []).forEach((group, groupIndex) => {
        const seq = Number(group && group.seq) || groupIndex + 1;
        (Array.isArray(group && group.conditions) ? group.conditions : []).forEach((condition, conditionIndex) => {
          const base = { area, target: String(seq), role: String(conditionIndex + 1), active, ...extra };
          push({ ...base, field: condition && condition.field });
          if (isFieldCompareOperator(normalizeCell(condition && condition.op))) {
            push({ ...base, compare: true, field: condition && condition.value });
          } else {
            noteRuleValue({
              ...base,
              field: normalizeCell(condition && condition.value),
              column: normalizeCell(condition && condition.field),
              op: normalizeCell(condition && condition.op),
              ...(condition && condition.valueScope)
            });
          }
        });
      });
    };

    mappings.forEach((mapping) => {
      const target = normalizeCell(mapping && mapping.templateField);
      if (!target || switchTargetFields.has(target)) return;
      const role = LOGIC_VALUE_MAPPING_FIELD && normalizeCell(mapping && mapping.mappedField) === LOGIC_VALUE_MAPPING_FIELD
        && (Array.isArray(mapping && mapping.mappedFields) ? mapping.mappedFields : []).some((value) => normalizeCell(value) !== '')
        ? 'logic-value'
        : '';
      mappingSourceFields(target, mapping).forEach((field) => {
        if (role === 'logic-value') references.push({ area: 'mapping', target, role, field, active: true });
        else push({ area: 'mapping', target, role, field, active: true });
      });
    });

    (Array.isArray(input.amountSplitRules) ? input.amountSplitRules : []).forEach((rule) => {
      const target = normalizeCell(rule && rule.targetField);
      const conditionField = normalizeCell(rule && rule.conditionField);
      const mappedField = normalizeCell(rule && rule.mappedField);
      const active = amountSplitEnabled && Boolean(target && conditionField && mappedField);
      push({ area: 'amount-split', target, role: 'condition', field: conditionField, active });
      noteRuleValue({ area: 'amount-split', target, role: 'value', field: normalizeCell(rule && rule.conditionValue), column: conditionField, op: '', active });
      push({ area: 'amount-split', target, role: 'mapped', field: mappedField, active });
    });

    const billSplitMappings = Array.isArray(input.billSplitMappings) ? input.billSplitMappings : [];
    billSplitMappings.forEach((mapping) => {
      const target = normalizeCell(mapping && mapping.templateField);
      if (!target) return;
      mappingSourceFields(target, mapping).forEach((field) => {
        push({ area: 'bill-split-mapping', target, role: '', field, active: billSplitMappingActive });
      });
    });

    const billSplitRows = Array.isArray(input.billSplitRows) ? input.billSplitRows : [];
    const hasCompletedFeeBillRow = billSplitRows.some((row) => (
      row && row.isFeeBill === true && normalizeCell(row.rowStatus) === 'completed'
    ));
    const feeFormulaActive = billSplitEnabled
      && Boolean(input.billSplitFeeAmountFormulaEnabled)
      && hasCompletedFeeBillRow;
    const feeFieldMappingActive = billSplitEnabled
      && Boolean(input.billSplitFeeFieldMappingEnabled)
      && hasCompletedFeeBillRow;

    billSplitRows.forEach((row, index) => {
      const seqNo = Number(row && row.seqNo) || index + 1;
      const active = billSplitEnabled && normalizeCell(row && row.rowStatus) === 'completed';
      // v3.2.19：费用账单行不读 Credit；特殊取值生效时也不读 Debit（映射保留，标为未启用）
      const isFeeBill = Boolean(row && row.isFeeBill === true);
      [
        ['Currency', row && row.currencySourceField, active],
        ['Credit Amount', row && row.creditSourceField, active && !isFeeBill],
        ['Debit Amount', row && row.debitSourceField, active && !(isFeeBill && feeFormulaActive)],
        ['Amount', row && row.amountSourceField, active]
      ].forEach(([target, field, fieldActive]) => {
        push({ area: 'bill-split-row', target, role: String(seqNo), field, active: fieldActive });
      });
    });

    (Array.isArray(input.billSplitAmountRules) ? input.billSplitAmountRules : []).forEach((rule) => {
      const target = normalizeCell(rule && rule.targetField);
      const conditionField = normalizeCell(rule && rule.conditionField);
      push({ area: 'bill-split-amount', target, role: 'condition', field: conditionField, active: billSplitEnabled });
      noteRuleValue({
        area: 'bill-split-amount', target, role: 'value', field: normalizeCell(rule && rule.conditionValue), column: conditionField, op: '', active: billSplitEnabled
      });
      push({ area: 'bill-split-amount', target, role: 'mapped', field: rule && rule.mappedField, active: billSplitEnabled });
    });

    push({
      area: 'bill-split-signed',
      target: '',
      role: '',
      field: input.billSplitSignedAmountSourceField,
      active: billSplitEnabled
    });

    (Array.isArray(input.billSplitFeeAmountFormula) ? input.billSplitFeeAmountFormula : []).forEach((item, index) => {
      push({
        area: 'bill-split-fee-formula',
        target: '',
        role: String(index + 1),
        field: item && item.field,
        active: feeFormulaActive
      });
    });

    // 模板文件字段是字面列名（即使以 __FIXED__: 开头也是真实表头），不经 push 的固定值过滤。
    // 给出导出字段时（模板【更新】），目标字段已不导出的项生成时会被忽略，标为未启用。
    const feeFieldMappingTargets = Array.isArray(input.billSplitFeeFieldMappingTargetFields)
      ? new Set(input.billSplitFeeFieldMappingTargetFields.map((field) => normalizeCell(field)))
      : null;
    (Array.isArray(input.billSplitFeeFieldMappings) ? input.billSplitFeeFieldMappings : []).forEach((item) => {
      const field = normalizeCell(item && item.value);
      if (!item || normalizeCell(item.valueType) !== 'field' || !field) return;
      const target = normalizeCell(item.templateField);
      references.push({
        area: 'bill-split-fee-field-mapping',
        target,
        role: '',
        field,
        active: feeFieldMappingActive && (!feeFieldMappingTargets || feeFieldMappingTargets.has(target))
      });
    });

    pushRowFilterRules(input.billSplitRowFilterRules, 'bill-split-row-filter', rowFilterActive);
    pushRowFilterRules(input.preprocessRowFilterRules, 'preprocess-row-filter', preprocessRowFilterActive);

    // v3.2.21：原始账单预处理「跨 Sheet 回填」——只收集本表字段（待回填行条件、本表配对字段、回填目标字段）；
    //   来源 sheet 的字段不在模板表头中，只在生成时按原始账单校验。
    const crossSheetBackfillRule = normalizeCrossSheetBackfillRule(input.crossSheetBackfillRule);
    if (crossSheetBackfillRule) {
      const crossSheetBackfillActive = Boolean(CROSS_SHEET_BACKFILL_MAPPING_FIELD)
        && findSwitchValue(mappings, CROSS_SHEET_BACKFILL_MAPPING_FIELD) === CROSS_SHEET_BACKFILL_ENABLED_OPTION;
      pushRowFilterRules(crossSheetBackfillRule.rowRules, 'cross-sheet-backfill-row-rule', crossSheetBackfillActive);
      push({ area: 'cross-sheet-backfill', target: '', role: 'match', field: crossSheetBackfillRule.matchField, active: crossSheetBackfillActive });
      crossSheetBackfillRule.backfillFields.forEach((item, index) => {
        push({
          area: 'cross-sheet-backfill',
          target: String(index + 1),
          role: 'target',
          field: item.targetField,
          active: crossSheetBackfillActive
        });
      });
    }

    // v3.2.35：「存在Pending账单」的识别字段与判定规则（特征值引用的筛选字段按特征值收集）
    const pendingBillConfig = normalizePendingBillConfig(input.pendingBillConfig);
    const pendingBillActive = Boolean(PENDING_BILL_MAPPING_FIELD)
      && findSwitchValue(mappings, PENDING_BILL_MAPPING_FIELD) === PENDING_BILL_ENABLED_OPTION;
    if (pendingBillConfig) {
      pendingBillConfig.identityFields.filter((field) => parseLogicValueFeatureFilterRef(field) === null).forEach((field) => {
        push({ area: 'pending-bill-identity', target: '', role: '', field, active: pendingBillActive });
      });
      const featureSourceField = (featureId) => normalizeCell(((Array.isArray(input.featureFilters) ? input.featureFilters : [])
        .find((featureFilter) => normalizeCell(featureFilter && featureFilter.id) === featureId) || {}).sourceField);
      PENDING_BILL_RULE_GROUPS.forEach(({ key, label }) => {
        const plainRules = pendingBillConfig.rules[key].map((group) => ({
          ...group,
          conditions: group.conditions.map((condition) => {
            const featureId = parseLogicValueFeatureFilterRef(condition.field);
            return {
              ...condition,
              field: featureId === null ? condition.field : '',
              value: isFieldCompareOperator(normalizeCell(condition.op)) && parseLogicValueFeatureFilterRef(condition.value) !== null ? '' : condition.value,
              // 特征值是从筛选字段里截取的一段：条件值在那一列里按「包含」核对
              ...(featureId === null ? {} : { valueScope: { column: featureSourceField(featureId), op: '包含' } })
            };
          })
        }));
        pushRowFilterRules(plainRules, 'pending-bill-rule', pendingBillActive, { groupLabel: label });
      });
    }

    // v3.2.27：明细+余额账单模板「Balance（余额校验）」取的列。生成不读它（只在生成后的自动核对里读取），失效时不拦截生成：
    //   active 恒为 false，模板【更新】时照常列出。
    if (normalizeCell(input.balanceCheckField)) {
      references.push({ area: 'balance-check', target: '', role: '', field: normalizeCell(input.balanceCheckField), active: false });
    }

    // 不复用时生效的是拆分映射；根据字段值过滤账单时未命中的行走主映射，两套都生效。
    const usedIds = usedFeatureFilterIds(billSplitMappingActive
      ? (rowFilterActive ? billSplitMappings.concat(mappings) : billSplitMappings)
      : mappings);
    if (pendingBillActive) collectPendingBillFeatureIds(pendingBillConfig).forEach((id) => usedIds.add(id));
    // 筛选字段是列名而不是映射表达式：以固定值前缀开头的真实列名同样登记（生成时按列名读取）。
    (Array.isArray(input.featureFilters) ? input.featureFilters : []).forEach((featureFilter) => {
      const id = normalizeCell(featureFilter && featureFilter.id);
      const field = normalizeCell(featureFilter && featureFilter.sourceField);
      if (!field) return;
      references.push({
        area: 'feature-filter',
        target: normalizeCell(featureFilter && featureFilter.name),
        role: '',
        field,
        active: Boolean(id) && usedIds.has(id)
      });
    });

    return references;
  }

  // v3.2.38：过滤、发生额、Pending 判定等规则里的条件值。field：条件值；column、op：它与哪一列、怎样比较（op 为空的是发生额规则：全等或正则）；
  //   其余字段与引用相同
  function collectRuleValues(input) {
    const ruleValues = [];
    collectTemplateFieldReferences(input, { ruleValues });
    return ruleValues;
  }

  // 乱码的条件值：勾选「原始账单为CP932 编码」后，它们与账单里的正常文字对不上
  function collectGarbledRuleValues(input) {
    return collectRuleValues(input).filter((item) => hasReplacementCharacter(item.field));
  }

  // 生效的条件值里没有读不出的字、但可能是乱码的（ﾅｼ 读成 ż，二字节的字）：也可能就是原文（±），要对着账单才能确定，见 main.js
  //   assertRuleValuesReadable。⚠️ 资金口径：正则里可以同时有正常的日文（/出金|^ż/），有一个这样的字就要核对
  function collectDoubtfulRuleValues(input) {
    return collectRuleValues(input).filter((item) => item.active && !hasReplacementCharacter(item.field) && /[\u0080-\u07FF]/.test(item.field));
  }

  return Object.freeze({
    collectTemplateFieldReferences,
    collectDoubtfulRuleValues,
    collectGarbledRuleValues,
    findStaleFieldReferences,
    formatFieldReferenceLines,
    assertTemplateFieldReferencesAvailable(template, input) {
      if (template && template.sourceCp932Enabled) assertNoGarbledText(template, collectGarbledRuleValues(input));
      return assertTemplateFieldReferencesAvailable(template, input, collectTemplateFieldReferences);
    }
  });
}

// headers 不是数组（无表头信息）时不判定失效，保持原行为。
function findStaleFieldReferences(references, headers) {
  if (!Array.isArray(headers)) return [];
  const headerSet = new Set(headers.map((header) => normalizeCell(header)).filter(Boolean));
  return (references || []).filter((reference) => !headerSet.has(normalizeCell(reference.field)));
}

const ROLE_LABELS = Object.freeze({ condition: '判断字段', mapped: '取值字段', value: '判断字段值' });

function formatFieldReferenceLine(reference) {
  const suffix = reference.active ? '' : '（未启用）';
  const field = reference.field;
  switch (reference.area) {
    case 'mapping':
      return `${reference.target}${reference.role === 'logic-value' ? '（逻辑取值 · 候补字段）' : ''} ← ${field}${suffix}`;
    case 'amount-split':
      return `按字段区分发生额 · ${reference.target || '（未设置目标字段）'} ${ROLE_LABELS[reference.role] || ''} ← ${field}${suffix}`;
    case 'bill-split-mapping':
      return `拆分账单映射 · ${reference.target} ← ${field}${suffix}`;
    case 'bill-split-row':
      return `拆分账单第 ${reference.role} 份 · ${reference.target} ← ${field}${suffix}`;
    case 'bill-split-amount':
      return `拆分账单发生额规则 · ${reference.target || '（未设置目标字段）'} ${ROLE_LABELS[reference.role] || ''} ← ${field}${suffix}`;
    case 'bill-split-signed':
      return `拆分账单 · 按正负号取发生额 ← ${field}${suffix}`;
    case 'bill-split-fee-formula':
      return `拆分账单 · 费用账单发生额公式第 ${reference.role} 组 ← ${field}${suffix}`;
    case 'bill-split-fee-field-mapping':
      return `拆分账单 · 字段映射特殊处理 ${reference.target} ← ${field}${suffix}`;
    case 'bill-split-row-filter':
      return `根据字段值过滤账单 · 过滤规则 #${reference.target} 第 ${reference.role} 个条件${reference.compare ? '（比较字段）' : ''} ← ${field}${suffix}`;
    case 'preprocess-row-filter':
      return `原始账单预处理 · 过滤规则 #${reference.target} 第 ${reference.role} 个条件${reference.compare ? '（比较字段）' : ''} ← ${field}${suffix}`;
    case 'cross-sheet-backfill-row-rule':
      return `原始账单预处理 · 跨 Sheet 回填 · 待回填行条件 #${reference.target} 第 ${reference.role} 个条件${reference.compare ? '（比较字段）' : ''} ← ${field}${suffix}`;
    case 'cross-sheet-backfill':
      return reference.role === 'match'
        ? `原始账单预处理 · 跨 Sheet 回填 · 本表配对字段 ← ${field}${suffix}`
        : `原始账单预处理 · 跨 Sheet 回填 · 回填字段第 ${reference.target} 行 ← ${field}${suffix}`;
    case 'pending-bill-identity':
      return `存在Pending账单 · 识别字段 ← ${field}${suffix}`;
    case 'pending-bill-rule':
      return `存在Pending账单 · ${reference.groupLabel} #${reference.target} 第 ${reference.role} 个条件${reference.compare ? '（比较字段）' : ''} ← ${field}${suffix}`;
    case 'balance-check':
      return `Balance（余额校验） ← ${field}（不影响生成；修改前制作网银账单时无法自动核对）`;
    case 'feature-filter':
      return reference.target
        ? `特征值「${reference.target}」 · 筛选字段 ← ${field}${suffix}`
        : `字段筛选特征值 · 筛选字段 ← ${field}${suffix}`;
    default:
      return `${reference.target || ''} ← ${field}${suffix}`;
  }
}

function formatFieldReferenceLines(references) {
  return Array.from(new Set((references || []).map(formatFieldReferenceLine)));
}

// 生成前拦截（v3.2.38，只用于勾选「原始账单为CP932 编码」的模板）⚠️ 资金口径：列名还是乱码，或生效的条件值是乱码时，按 CP932
//   读出的账单对不上它们，规则会静默失效（该过滤的没有过滤，收入支出取错列）。
function assertNoGarbledText(template, garbledValues) {
  if (hasGarbledHeaders(template.headers)) throw createHeadersEncodingStaleError(template);
  const active = garbledValues.filter((item) => item.active);
  if (active.length) throw createGarbledRuleValueError(template, active);
}

// items：生效的乱码条件值；note（可选）：正确的文字与它在账单里的位置，可能是户名等内容，只写在界面与报错文件里，不写进活动日志
function createGarbledRuleValueError(template, items) {
  const templateName = normalizeCell(template.name);
  const linesOf = (describe) => ['以下条件值是乱码：', ...new Set(items.map(describe))];
  return new FileValidationError(
    'TEMPLATE_RULE_VALUE_GARBLED',
    `模板「${templateName}」有 ${items.length} 处条件值是乱码，与按 CP932 读出的账单对不上，请在映射关系管理里改成正常文字后重新导入`,
    {
      detailLines: linesOf((item) => `${formatFieldReferenceLine(item)}${item.note || ''}`),
      logDetailLines: linesOf(formatFieldReferenceLine),
      context: { templateName }
    }
  );
}

// 生成前拦截：模板配置实际会读取的源字段不在模板表头中时拒绝生成，避免该列静默输出空值。
function assertTemplateFieldReferencesAvailable(template, input, collect) {
  const headers = template && template.headers;
  const stale = findStaleFieldReferences(collect(input), headers).filter((reference) => reference.active);
  if (!stale.length) return;
  const templateName = normalizeCell(template && template.name);
  const missingFields = uniqueNonEmpty(stale.map((reference) => reference.field));
  throw new FileValidationError(
    'TEMPLATE_MAPPING_FIELD_MISSING',
    `模板「${templateName}」的映射字段不存在：${missingFields.join('、')}，请在模板管理中修改映射关系后重新导入`,
    {
      detailLines: ['以下映射引用的字段已不在模板表头中：'].concat(formatFieldReferenceLines(stale)),
      context: { templateName, missingFields }
    }
  );
}

module.exports = {
  createGarbledRuleValueError,
  createTemplateHeaderUpdateTools,
  diffTemplateHeaders,
  findStaleFieldReferences,
  formatFieldReferenceLines
};
