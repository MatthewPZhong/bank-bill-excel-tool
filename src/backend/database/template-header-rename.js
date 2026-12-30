'use strict';

// v3.2.38：改正勾选「原始账单为CP932 编码」的模板里的乱码列名（spec changes/v3.2.38/feat/statement-cp932-source/spec.md §3.3）。
//   勾选前导入的模板，列名按 UTF-8 读成了乱码。模板列名和引用列名的各处在一个事务里一起改，映射关系不用重新配置。
//   引用怎样换由主进程按列位置算好（main-process/statement-source-encoding.js buildHeaderRenames 的 references）。
//   ⚠️ 日文乱码后常常相同（「取引日」「取消済」都是 5 个替换字符），条件值、原始明细的取值可能恰好等于某个乱码列名，
//   所以只换确实是列名的位置，不按文字整份替换：换错的条件值不再是乱码，生成前的拦截就发现不了。

const { isFieldCompareOperator } = require('../file-service/row-filter-rules');
const { updateTemplateHeaders } = require('./template-repository');
const { normalizeText } = require('./utils');

// 存有列名的各处。names：整格就是一个列名；settings：设置的 JSON（见 renameColumnNames）；records：Pending 记录的原始明细，键是列名。
//   新增会保存列名的列时要补到这里，template-header-rename.test.js 会核对这些表里的每一列都已归类
const COLUMN_NAME_STORAGE = Object.freeze([
  {
    table: 'templates',
    key: 'id',
    names: ['balance_check_field'],
    settings: [
      'preprocess_row_filter_rules_json', 'cross_sheet_backfill_rule_json', 'pending_bill_config_json', 'variable_header_config_json',
      'feature_filter_json'
    ]
  },
  { table: 'template_mappings', names: ['mapped_field'], settings: ['mapped_fields_json'] },
  { table: 'template_amount_split_rules', names: ['condition_field', 'mapped_field'] },
  { table: 'template_bill_split_mappings', names: ['mapped_field'], settings: ['mapped_fields_json'] },
  {
    table: 'template_bill_split_rows',
    names: ['currency_source_field', 'credit_source_field', 'debit_source_field', 'amount_source_field']
  },
  { table: 'template_bill_split_amount_rules', names: ['condition_field', 'mapped_field'] },
  {
    table: 'template_bill_split_meta',
    names: ['signed_amount_source_field'],
    settings: ['fee_amount_formula_json', 'row_filter_rules_json', 'fee_field_mappings_json']
  },
  { table: 'statement_pending_bills', records: ['pending_source_json', 'final_source_json'] }
]);

// 设置里值是列名的键：规则条件与费用公式的字段、特征值的筛选字段、跨 Sheet 回填的配对与回填字段、变动列
const COLUMN_NAME_KEYS = new Set(['field', 'sourceField', 'matchField', 'targetField', 'header']);

// 「值」只有两种情况是列名：字段运算（等于（字段）等）的比较字段，费用账单行取自映射字段的列。
//   跨 Sheet 回填的回填字段 { targetField, sourceField }：sourceField 是来源表的列名，不是这个模板的，不改
function isColumnNameKey(owner, key) {
  if (key === 'value') return isFieldCompareOperator(owner.op) || owner.valueType === 'field';
  if (key === 'sourceField' && Object.hasOwn(owner, 'targetField')) return false;
  return COLUMN_NAME_KEYS.has(key);
}

function createNameLookup(renames) {
  const names = new Map((renames || []).map(({ from, to }) => [from, to]));
  return (text) => names.get(normalizeText(text)) ?? text;
}

// 设置里的旧列名换成新列名：单个列名、直接列出的列名（拼接字段、逻辑取值的候补、Pending 识别字段）与上述各键；其余原样返回
function renameColumnNames(value, renames) {
  const nameOf = createNameLookup(renames);
  const convert = (item, isName) => {
    if (typeof item === 'string') return isName ? nameOf(item) : item;
    if (Array.isArray(item)) return item.map((child) => convert(child, true));
    if (!item || typeof item !== 'object') return item;
    return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, convert(child, isColumnNameKey(item, key))]));
  };
  return convert(value, true);
}

// 原始明细 { 列名: 取值 }：只换列名。两个列名改正后相同时留前一个，与同名列取最左一列一致
function renameRecordColumns(record, renames) {
  const nameOf = createNameLookup(renames);
  const result = {};
  Object.entries(record || {}).forEach(([column, cell]) => {
    if (!Object.hasOwn(result, nameOf(column))) result[nameOf(column)] = cell;
  });
  return record ? result : record;
}

function convertJson(text, convert) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (_error) {
    return text;
  }
  const next = JSON.stringify(convert(value));
  return next === JSON.stringify(value) ? text : next;
}

// renames：[{ from, to }]。expectedHeaders 为用户确认时看到的旧列名，不一致时整笔不写（同 updateTemplateHeaders）
function renameTemplateHeaders(db, templateId, { expectedHeaders, headers, sourceFileName, renames }) {
  db.exec('BEGIN IMMEDIATE');
  try {
    COLUMN_NAME_STORAGE.forEach(({ table, key = 'template_id', names = [], settings = [], records = [] }) => {
      const converters = new Map([
        ...names.map((column) => [column, (text) => renameColumnNames(text, renames)]),
        ...settings.map((column) => [column, (text) => convertJson(text, (value) => renameColumnNames(value, renames))]),
        ...records.map((column) => [column, (text) => convertJson(text, (value) => renameRecordColumns(value, renames))])
      ]);
      const columns = [...converters.keys()];
      db.prepare(`SELECT rowid AS storageRowId, ${columns.join(', ')} FROM ${table} WHERE ${key} = ?`).all(templateId).forEach((row) => {
        const changes = columns
          .filter((column) => typeof row[column] === 'string')
          .map((column) => [column, converters.get(column)(row[column])])
          .filter(([column, value]) => value !== row[column]);
        if (!changes.length) return;
        db.prepare(`UPDATE ${table} SET ${changes.map(([column]) => `${column} = ?`).join(', ')} WHERE rowid = ?`)
          .run(...changes.map(([, value]) => value), row.storageRowId);
      });
    });
    // 引用处改好后再写列名：核对旧列名、「模板表头字段不固定」按新列名整理，都与【更新】相同
    const template = updateTemplateHeaders(db, templateId, { expectedHeaders, headers, sourceFileName });
    db.exec('COMMIT');
    return template;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch (_rollbackError) {
      // 保留原错误
    }
    throw error;
  }
}

module.exports = { COLUMN_NAME_STORAGE, renameColumnNames, renameRecordColumns, renameTemplateHeaders };
