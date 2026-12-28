'use strict';

// v3.2.37「模板表头字段不固定」的存储：迁移幂等、随映射保存、更新表头、覆盖导入、模板包导出
//   （spec：changes/v3.2.37/feat/statement-variable-header-filename-only/spec.md §3.1、§3.4）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AppDatabase } = require('../../../../src/backend/database');

const HEADERS = ['日期', '流水号', '收入', '支出'];
const CONFIG = { enabled: true, fields: [{ header: '收入', slot: 1 }, { header: '支出', slot: 2 }] };
const MAPPINGS = [{ templateField: 'BillDate', mappedField: '日期', mappedFields: ['日期'] }];

function open(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'variable-header-db-'));
  const appDb = new AppDatabase(path.join(directory, 'tool-data.sqlite'));
  appDb.init();
  t.after(() => {
    appDb.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const { id } = appDb.upsertTemplate({ name: 'DEMO-US', sourceFileName: 'a.xlsx', headers: HEADERS });
  const save = (options = {}) => appDb.saveMappings(id, MAPPINGS, [], [], undefined, null, options);
  return { appDb, id, save, stored: () => appDb.getTemplate(id).variableHeaderConfig };
}

test('迁移幂等：旧库补列后缺省为空，重复执行不丢设置', (t) => {
  const { appDb, save, stored } = open(t);
  appDb.db.exec('ALTER TABLE templates DROP COLUMN variable_header_config_json');
  appDb.ensureTemplateVariableHeaderSupport();
  assert.equal(stored(), null);
  save({ variableHeaderConfig: CONFIG });
  appDb.ensureTemplateVariableHeaderSupport();
  assert.deepEqual(stored(), CONFIG);
});

test('随映射保存：不传时保持原值，取消勾选保留变动字段，空对象清空', (t) => {
  const { appDb, id, save, stored } = open(t);
  save({ variableHeaderConfig: CONFIG });
  save();
  assert.deepEqual(stored(), CONFIG);
  assert.deepEqual(appDb.listTemplates().find((item) => item.id === id).variableHeaderConfig, CONFIG);
  save({ variableHeaderConfig: { ...CONFIG, enabled: false } });
  assert.deepEqual(stored(), { ...CONFIG, enabled: false });
  save({ variableHeaderConfig: {} });
  assert.equal(stored(), null);
});

test('更新表头：同一次写入里去掉列名已不在的变动字段，不再合规时取消勾选', (t) => {
  const { appDb, id, save, stored } = open(t);
  save({ variableHeaderConfig: CONFIG });
  const update = (headers) => appDb.updateTemplateHeaders(id, { headers, sourceFileName: 'b.xlsx', expectedHeaders: appDb.getTemplate(id).headers });
  update(['日期', '流水号', '余额', '支出']);
  assert.deepEqual(stored(), { enabled: true, fields: [{ header: '支出', slot: 2 }] });
  update(['日期', '支出']);
  assert.deepEqual(stored(), { enabled: false, fields: [{ header: '支出', slot: 2 }] });
});

test('同名模板重新导入表头：清空设置；导出模板包时有设置才带出', (t) => {
  const { appDb, id, save, stored } = open(t);
  const exported = () => appDb.listTemplateBundleEntries().find((item) => item.name === 'DEMO-US');
  assert.equal(Object.hasOwn(exported(), 'variableHeaderConfig'), false);
  save({ variableHeaderConfig: CONFIG });
  assert.deepEqual(exported().variableHeaderConfig, CONFIG);
  assert.equal(appDb.upsertTemplate({ name: 'DEMO-US', sourceFileName: 'b.xlsx', headers: ['日期', '金额'] }).id, id);
  assert.equal(stored(), null);
});
