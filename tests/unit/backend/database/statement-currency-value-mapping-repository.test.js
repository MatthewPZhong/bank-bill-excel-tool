'use strict';

// v3.2.38「需要币种映射」的存储：迁移幂等、随映射保存、更新表头与覆盖导入、模板包导出
//   （spec：changes/v3.2.38/feat/statement-date-account-currency/spec.md §5.1）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AppDatabase } = require('../../../../src/backend/database');

const HEADERS = ['日期', '币种', '收入', '支出'];
const CONFIG = { enabled: true, pairs: [{ source: 'US', currency: 'USD' }, { source: 'MX', currency: 'MXN' }] };
const MAPPINGS = [{ templateField: 'BillDate', mappedField: '日期', mappedFields: ['日期'] }];

function open(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'currency-value-mapping-db-'));
  const appDb = new AppDatabase(path.join(directory, 'tool-data.sqlite'));
  appDb.init();
  t.after(() => {
    appDb.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const { id } = appDb.upsertTemplate({ name: 'DEMO-US', sourceFileName: 'a.xlsx', headers: HEADERS });
  const save = (options = {}) => appDb.saveMappings(id, MAPPINGS, [], [], undefined, null, options);
  return { appDb, id, save, stored: () => appDb.getTemplate(id).currencyValueMappingConfig };
}

test('迁移幂等：旧库补列后缺省为空，重复执行不丢设置', (t) => {
  const { appDb, save, stored } = open(t);
  appDb.db.exec('ALTER TABLE templates DROP COLUMN currency_value_mapping_json');
  appDb.ensureTemplateCurrencyValueMappingSupport();
  assert.equal(stored(), null);
  save({ currencyValueMappingConfig: CONFIG });
  appDb.ensureTemplateCurrencyValueMappingSupport();
  assert.deepEqual(stored(), CONFIG);
});

test('随映射保存：不传时保持原值，取消勾选保留已填的行，空对象清空；读出时在模板、列表、映射里一致', (t) => {
  const { appDb, id, save, stored } = open(t);
  save({ currencyValueMappingConfig: CONFIG });
  save();
  assert.deepEqual(stored(), CONFIG);
  assert.deepEqual(appDb.listTemplates().find((item) => item.id === id).currencyValueMappingConfig, CONFIG);
  assert.deepEqual(appDb.getTemplateMappings(id).template.currencyValueMappingConfig, CONFIG);
  save({ currencyValueMappingConfig: { ...CONFIG, enabled: false } });
  assert.deepEqual(stored(), { ...CONFIG, enabled: false });
  save({ currencyValueMappingConfig: {} });
  assert.equal(stored(), null);
});

test('更新表头不影响设置；同名模板重新导入表头时清空；导出模板包时有设置才带出', (t) => {
  const { appDb, id, save, stored } = open(t);
  const exported = () => appDb.listTemplateBundleEntries().find((item) => item.name === 'DEMO-US');
  assert.equal(Object.hasOwn(exported(), 'currencyValueMappingConfig'), false);
  save({ currencyValueMappingConfig: { ...CONFIG, enabled: false } });
  assert.deepEqual(exported().currencyValueMappingConfig, { ...CONFIG, enabled: false });
  save({ currencyValueMappingConfig: CONFIG });
  appDb.updateTemplateHeaders(id, { headers: ['日期', 'Ccy', '收入', '支出'], sourceFileName: 'b.xlsx', expectedHeaders: HEADERS });
  assert.deepEqual(stored(), CONFIG);
  assert.equal(appDb.upsertTemplate({ name: 'DEMO-US', sourceFileName: 'c.xlsx', headers: ['日期', '金额'] }).id, id);
  assert.equal(stored(), null);
});
