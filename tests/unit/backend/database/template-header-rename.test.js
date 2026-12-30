'use strict';

// v3.2.38「原始账单为CP932 编码」：改正乱码列名时，模板列名与存有列名的各处在一个事务里一起改
//   （spec：changes/v3.2.38/feat/statement-cp932-source/spec.md §3.3）。
//   主要判据：改正以后与一开始就用正确列名配置的模板逐格相同。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { AppDatabase } = require('../../../../src/backend/database');
const {
  COLUMN_NAME_STORAGE, renameColumnNames, renameRecordColumns
} = require('../../../../src/backend/database/template-header-rename');
const { decodeCsvBytes } = require('../../../../src/backend/file-service/csv-encoding');
const { buildHeaderRenames } = require('../../../../src/main-process/statement-source-encoding');
const { encodeCp932 } = require('../../../helpers/cp932-encoder');

const garble = (text) => decodeCsvBytes(encodeCp932(text)).text;
const CLEAN = ['取引日', '流水番号', '状態', '入出金(円)', '残高(円)', '摘要', '振込先', 'Currency', '手数料'];
const GARBLED = CLEAN.map(garble);
// 乱码以后与列名「取引日」「状態」完全相同的取值：条件值、原始明细里都可能出现，不能当作列名改掉
const SAME_AS_DAY = garble('取消済');
const SAME_AS_STATE = garble('種別');
// 不存列名的列：标识与说明、目标字段、判断字段值、输出内容（键是目标字段）、账号地区
const OTHER_COLUMNS = new Set([
  'templates.name', 'templates.template_key', 'templates.source_file_name', 'templates.date_format', 'templates.filename_fixed_field',
  'templates.template_type', 'templates.shared_locations_json', 'templates.preprocess_single_date_filter',
  // 账单里币种的写法（如 US），是单元格的值，不是列名
  'templates.currency_value_mapping_json',
  'template_mappings.template_field', 'template_bill_split_mappings.template_field',
  'template_amount_split_rules.target_field', 'template_amount_split_rules.condition_value',
  'template_bill_split_amount_rules.target_field', 'template_bill_split_amount_rules.condition_value',
  'template_bill_split_rows.row_status', 'template_bill_split_rows.is_fee_bill',
  'template_bill_split_meta.signed_amount_target_seq_nos', 'template_bill_split_meta.by_field_amount_target_seq_nos',
  'template_bill_split_meta.fee_amount_formula_enabled', 'template_bill_split_meta.fee_field_mapping_enabled',
  ...['template_name', 'identity_key', 'identity_label', 'merchant_id', 'currency', 'bill_date', 'credit_amount', 'debit_amount', 'status',
    'resolution', 'review_reason', 'billed', 'pending_state_text', 'final_state_text', 'final_batch_date', 'output_rows_json', 'reversal_date',
    'reversal_rows_json', 'reversal_alone_json', 'record_uid', 'batch_id', 'recorded_at', 'resolved_at'].map((column) => `statement_pending_bills.${column}`)
]);
const storedColumns = (kinds) => COLUMN_NAME_STORAGE.flatMap((entry) => kinds.flatMap((kind) => (entry[kind] || []).map((column) => `${entry.table}.${column}`)));

function createDatabase(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'template-header-rename-'));
  const database = new AppDatabase(path.join(directory, 'test.sqlite'));
  database.init();
  t.after(() => {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return database;
}

const map = (templateField, mappedField, mappedFields = []) => ({ templateField, mappedField, mappedFields });
const rule = (...conditions) => [{ seq: 1, conditions: conditions.map(([field, op, value]) => ({ field, op, value })) }];

// 每一处都引用列名；columns 给乱码或正确的整组列名，条件值与原始明细的取值不随它变化
function seedTemplate(database, columns, { name = 'SCB-JP', sourceFileName = 'old.csv', extraHeaders = [] } = {}) {
  const [day, serial, state, amount, balance, memo, party, currency, fee] = columns;
  const template = database.upsertTemplate({ name, sourceFileName, headers: [...columns, ...extraHeaders] });
  database.saveMappings(template.id, [
    map('BillDate', day), map('MerchantId', '__FIXED__:__MULTI_BIG_ACCOUNT__'), map('Currency', currency), map('Balance', '通过发生额计算'),
    map('Remark', '需要拼接字段', [memo, party]), map('Payment Details', '逻辑取值', [memo, party]), map('原始账单为CP932 编码', '是')
  ], [], [], 'auto', [{ targetField: 'Credit Amount', conditionField: state, conditionValue: SAME_AS_DAY, mappedField: amount, rowIndex: 0 }], {
    channelAssignment: { mode: 'create' }, templateType: 'detail-balance', balanceCheckField: balance,
    featureFilters: [{ id: '1', name: '特征值1', sourceField: memo, separator: 'space', length: 6 }],
    preprocessRowFilterRules: rule([memo, '不包含', '合計'], [memo, '不等于（字段）', party], [state, '不等于', SAME_AS_DAY]),
    crossSheetBackfillRule: {
      sourceSheetName: 'USD', rowRules: rule([memo, '等于', SAME_AS_STATE]), matchMode: 'amount', matchField: serial, sourceMatchField: 'Ref',
      // 来源表的列名恰好与本表的乱码列名相同：不是这个模板的列名，不改
      backfillFields: [{ targetField: day, sourceField: SAME_AS_DAY }]
    },
    pendingBillConfig: {
      identityFields: [serial], rules: { pending: rule([state, '等于', '処理中']), clear: [], reverse: rule([state, '等于', SAME_AS_DAY]) }
    },
    variableHeaderConfig: { enabled: true, fields: [{ header: amount, slot: 1 }] }
  });
  database.saveBillSplitMappings(template.id, [{ ...map('Remark', '需要拼接字段', [memo, party]), rowIndex: 0 }, { ...map('BillDate', day), rowIndex: 1 }]);
  database.saveBillSplitRowCount(template.id, 1);
  database.saveBillSplitRow(template.id, {
    seqNo: 1, currencySourceField: party, creditSourceField: amount, debitSourceField: fee, amountSourceField: balance, rowStatus: 'completed'
  });
  database.saveBillSplitAmountRules(template.id, [{ targetField: 'Debit Amount', conditionField: state, conditionValue: SAME_AS_STATE, mappedField: fee, rowIndex: 0 }]);
  database.saveBillSplitMeta(template.id, {
    signedAmountSourceField: amount, feeAmountFormulaEnabled: true, feeAmountFormula: [{ field: amount, op: '-' }, { field: fee, op: '=' }],
    rowFilterRules: rule([state, '等于', SAME_AS_DAY]), feeFieldMappingEnabled: true,
    feeFieldMappings: [{ templateField: 'Remark', valueType: 'field', value: memo }, { templateField: 'Payment Details', valueType: 'input', value: SAME_AS_DAY }]
  });
  const source = (id) => ({ [day]: '20261218', [serial]: id, [state]: SAME_AS_DAY, [memo]: SAME_AS_STATE, [currency]: 'USD' });
  database.statementPendingBills().saveBatch([{
    id: null, templateId: template.id, templateName: name, identityKey: JSON.stringify(['T1']), identityLabel: 'T1', merchantId: 'ACC1', currency: 'USD',
    billDate: '2026-12-18', creditAmount: '100', debitAmount: '', status: 'open', resolution: '', reviewReason: '', billed: true,
    pendingStateText: SAME_AS_DAY, finalStateText: '', pendingSource: source('T1'), finalSource: source('T1'), finalBatchDate: '',
    outputRows: [{ BillDate: '2026-12-18', Remark: SAME_AS_STATE }], reversalDate: '', reversalRows: []
  }], { now: '2026-12-18T01:00:00.000Z' });
  return database.getTemplate(template.id);
}

// 该模板的全部数据：{ 表.列: [值] }；不含写入时间与随机生成的 template_key
function dump(database, templateId) {
  const result = {};
  const tables = database.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
  tables.forEach((table) => {
    const columns = database.db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
    const key = table === 'templates' ? 'id' : 'template_id';
    if (!columns.includes(key)) return;
    database.db.prepare(`SELECT * FROM ${table} WHERE ${key} = ? ORDER BY rowid`).all(templateId).forEach((row) => {
      columns.filter((column) => !/^(created_at|updated_at|template_key)$/.test(column)).forEach((column) => { (result[`${table}.${column}`] ??= []).push(row[column]); });
    });
  });
  return result;
}

test('改正以后与一开始就用正确列名配置的模板逐格相同；与乱码列名文字相同的条件值、原始取值不改', (t) => {
  assert.equal(new Set(GARBLED).size, CLEAN.length, '前提：各列的乱码互不相同');
  assert.deepEqual([SAME_AS_DAY, SAME_AS_STATE], [GARBLED[0], GARBLED[2]], '前提：这两个取值乱码后与列名相同');
  const database = createDatabase(t);
  const template = seedTemplate(database, GARBLED);
  const other = seedTemplate(database, GARBLED, { name: 'DB-JP', extraHeaders: ['Extra'] });
  const before = dump(database, template.id);
  const otherBefore = dump(database, other.id);

  const { references } = buildHeaderRenames(template.headers, CLEAN);
  const updated = database.renameTemplateHeaders(template.id, { expectedHeaders: template.headers, headers: CLEAN, sourceFileName: 'new.csv', renames: references });
  assert.deepEqual([updated.headers, updated.sourceFileName, updated.sourceCp932Enabled], [CLEAN, 'new.csv', true]);

  const after = dump(database, template.id);
  const reference = createDatabase(t);
  const clean = seedTemplate(reference, CLEAN, { sourceFileName: 'new.csv' });
  assert.equal(clean.id, template.id);
  // 渠道与其他编号按建立顺序分配，两个库里相同
  assert.deepEqual(after, dump(reference, clean.id));
  assert.deepEqual(dump(database, other.id), otherBefore, '其他模板不受影响');

  // 登记的每一处都改到了，其余的列都没有动
  const changed = Object.keys(before).filter((column) => JSON.stringify(before[column]) !== JSON.stringify(after[column])).sort();
  assert.deepEqual(changed, ['templates.headers_json', 'templates.source_file_name', ...storedColumns(['names', 'settings', 'records'])].sort());
});

test('存放模板设置的表里，每一列都已归类为存有列名或不存列名（新增列时须补到 COLUMN_NAME_STORAGE 或 OTHER_COLUMNS）', (t) => {
  const database = createDatabase(t);
  const known = new Set(['templates.headers_json', ...storedColumns(['names', 'settings', 'records']), ...OTHER_COLUMNS]);
  const tables = COLUMN_NAME_STORAGE.map(({ table }) => table);
  const unknown = tables.flatMap((table) => database.db.prepare(`PRAGMA table_info(${table})`).all()
    .map((column) => column.name)
    // 编号、序号与时间
    .filter((column) => !/^id$|_id$|_at$|^row_index$|^seq_no$|^merged_group_seq$|^is_parent$/.test(column) || column === 'merchant_id')
    .map((column) => `${table}.${column}`))
    .filter((column) => !known.has(column));
  assert.deepEqual(unknown, []);
  // 其余带模板编号的表只存账号与币种
  const others = database.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'template%'").all().map((row) => row.name)
    .filter((table) => !tables.includes(table)).sort();
  assert.deepEqual(others.filter((table) => !/^template_(big_accounts|currency_big_accounts|fixed_assignments|resource\w*)$/.test(table)), []);
});

test('模板在预览之后被改过、或写到一半出错时整笔不写', (t) => {
  const database = createDatabase(t);
  const template = seedTemplate(database, GARBLED);
  const before = dump(database, template.id);
  const { references } = buildHeaderRenames(template.headers, CLEAN);
  const rename = (expectedHeaders) => database.renameTemplateHeaders(template.id, { expectedHeaders, headers: CLEAN, sourceFileName: 'new.csv', renames: references });
  assert.throws(() => rename([...template.headers, 'X']), (error) => error.code === 'TEMPLATE_HEADERS_CHANGED');
  assert.deepEqual(dump(database, template.id), before);
  database.db.exec("CREATE TRIGGER fail_rename BEFORE UPDATE ON statement_pending_bills BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  assert.throws(() => rename(template.headers), /disk full/);
  assert.deepEqual(dump(database, template.id), before);
  database.db.exec('DROP TRIGGER fail_rename');
  assert.deepEqual(rename(template.headers).headers, CLEAN, '回滚以后可以再次改正');
});

// ⚠️ 资金口径：右边那一列的引用不能悄悄换成左边那一列
test('两列改正后同名：其余各列的引用与原始明细的取值都写成「列名（第 N 列）」，不并进最左一列；那一列本来没有乱码也一样', (t) => {
  // 残高(円) 与摘要两列改正后同名：第 6 列分别是末尾带全角空格的乱码、本来就没有乱码的英文列名
  [['残高', '残高　'], ['Amount　', 'Amount']].forEach(([left, right]) => {
    const database = createDatabase(t);
    const clean = CLEAN.map((name, index) => ({ 4: left, 5: right })[index] ?? name);
    const template = seedTemplate(database, clean.map(garble));
    const { references, merged } = buildHeaderRenames(template.headers, clean);
    const name = left.trim();
    assert.deepEqual(merged, [{ to: name, columns: [5, 6] }]);
    database.renameTemplateHeaders(template.id, {
      expectedHeaders: template.headers, headers: clean.map((item) => item.trim()), sourceFileName: 'new.csv', renames: references
    });
    const detached = `${name}（第 6 列）`;
    const updated = database.getTemplate(template.id);
    assert.deepEqual([updated.balanceCheckField, updated.featureFilters[0].sourceField], [name, detached]);
    assert.deepEqual(database.getTemplateMappings(template.id).mappings.find((item) => item.templateField === 'Remark').mappedFields, [detached, '振込先']);
    const [record] = database.statementPendingBills().listByTemplates([template.id]);
    assert.deepEqual([record.pendingSource[detached], Object.hasOwn(record.pendingSource, name)], [SAME_AS_STATE, false], '取值还在，没有写成另一列的');
  });
});

test('列名替换：只换列名所在的位置，按整格文字比较', () => {
  const renames = [{ from: 'A', to: '日' }, { from: 'B', to: '月' }];
  assert.equal(renameColumnNames(' A ', renames), '日');
  assert.deepEqual(renameColumnNames(['A', 'AB', '\u0000__FEATURE_FILTER__:1', null], renames), ['日', 'AB', '\u0000__FEATURE_FILTER__:1', null]);
  assert.deepEqual(renameColumnNames([{ field: 'A', op: '等于', value: 'B' }, { field: 'B', op: '等于（字段）', value: 'A' }], renames),
    [{ field: '日', op: '等于', value: 'B' }, { field: '月', op: '等于（字段）', value: '日' }]);
  assert.deepEqual(renameColumnNames([{ name: 'A', sample: 'A', sourceField: 'A' }], renames), [{ name: 'A', sample: 'A', sourceField: '日' }]);
  assert.deepEqual(renameColumnNames({ matchField: 'A', sourceMatchField: 'A', backfillFields: [{ targetField: 'A', sourceField: 'A' }] }, renames),
    { matchField: '日', sourceMatchField: 'A', backfillFields: [{ targetField: '日', sourceField: 'A' }] }, '跨 Sheet 回填：来源表的列名不改');
  assert.equal(renameColumnNames(null, renames), null);
  assert.deepEqual(renameRecordColumns({ A: 'B', C: 'A' }, renames), { 日: 'B', C: 'A' });
  assert.deepEqual(renameRecordColumns({ A: 1, B: 2 }, [{ from: 'A', to: '日' }, { from: 'B', to: '日' }]), { 日: 1 }, '改正后相同的留前一个');
  assert.equal(renameRecordColumns(null, renames), null);
});
