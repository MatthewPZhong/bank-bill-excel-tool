'use strict';

// v3.2.24 模板类型（明细账单 / 余额账单）：迁移、读写与渠道归属的联动（spec：changes/v3.2.24/feat/balance-check/spec.md §3.1）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AppDatabase } = require('../../../../src/backend/database');
const {
  BALANCE_TEMPLATE_FIELDS,
  TEMPLATE_TYPES,
  normalizeTemplateType
} = require('../../../../src/backend/database/utils');

let appDb;
let tmpDir;

test.beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'template-type-'));
  appDb = new AppDatabase(path.join(tmpDir, 'tool-data.sqlite'));
  appDb.init();
});

test.afterEach(() => {
  try { if (appDb && appDb.close) appDb.close(); } catch (_error) { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const MAPPINGS = [
  { templateField: 'Balance', mappedField: '余额', mappedFields: ['余额'] },
  { templateField: 'BillDate', mappedField: '日期', mappedFields: ['日期'] }
];

function template(name, headers = ['日期', '余额']) {
  return appDb.upsertTemplate({ name, sourceFileName: `${name}.xlsx`, headers });
}

function save(templateId, options, mappings = MAPPINGS) {
  return appDb.saveMappings(templateId, mappings, [], [], undefined, null, options);
}

function typeOf(templateId) {
  return [appDb.getTemplate(templateId).templateType, appDb.listTemplates().find((item) => item.id === templateId).templateType,
    appDb.getTemplateMappings(templateId).template.templateType];
}

function hasTypeColumn() {
  return appDb.db.prepare('PRAGMA table_info(templates)').all().some((column) => column.name === 'template_type');
}

test('常量与规整：只认 balance，其余一律按明细账单；余额账单模板保留四个字段', () => {
  assert.deepEqual({ ...TEMPLATE_TYPES }, { detail: 'detail', balance: 'balance' });
  assert.deepEqual(['balance', ' balance ', 'Balance', 'detail', '', null, undefined, '余额账单', 1].map(normalizeTemplateType),
    ['balance', 'balance', 'detail', 'detail', 'detail', 'detail', 'detail', 'detail', 'detail']);
  assert.deepEqual([...BALANCE_TEMPLATE_FIELDS], ['Balance', 'BillDate', 'MerchantId', 'Currency']);
});

test('迁移：新库有 template_type 列且缺省为明细账单；重复执行与旧库补列都幂等，存量模板为明细账单', () => {
  const existing = template('招商银行-上海');
  assert.equal(hasTypeColumn(), true);
  assert.deepEqual(typeOf(existing.id), ['detail', 'detail', 'detail']);
  appDb.ensureTemplateTypeSupport();
  appDb.ensureTemplateTypeSupport();
  assert.deepEqual(typeOf(existing.id), ['detail', 'detail', 'detail']);

  // 旧库（没有该列）：补列后存量模板为明细账单
  appDb.db.exec('ALTER TABLE templates DROP COLUMN template_type');
  assert.equal(hasTypeColumn(), false);
  appDb.ensureTemplateTypeSupport();
  assert.equal(hasTypeColumn(), true);
  assert.deepEqual(typeOf(existing.id), ['detail', 'detail', 'detail']);

  // 重新打开（启动迁移再跑一遍）不改变已保存的类型
  const channelId = save(existing.id, { channelAssignment: { mode: 'create' } }).channelAssignment.channelId;
  const child = template('招商银行-上海-余额');
  save(child.id, { channelAssignment: { mode: 'join', channelId }, templateType: 'balance' });
  const dbPath = appDb.dbPath;
  appDb.close();
  appDb = new AppDatabase(dbPath);
  appDb.init();
  assert.deepEqual([typeOf(existing.id)[0], typeOf(child.id)[0]], ['detail', 'balance']);
});

test('保存：余额账单必须是渠道子模板——不属于渠道时整次保存回滚；随加入渠道一起保存则生效', () => {
  const owner = template('招商银行-上海');
  const channelId = save(owner.id, { channelAssignment: { mode: 'create' } }).channelAssignment.channelId;
  const standalone = template('工行-北京');
  assert.throws(() => save(standalone.id, { templateType: 'balance' }), (error) => error.code === 'TEMPLATE_TYPE_REQUIRES_CHANNEL');
  assert.deepEqual(appDb.getTemplateMappings(standalone.id).mappings.filter((item) => item.mappedField), [], '映射随之回滚');
  assert.deepEqual(typeOf(standalone.id), ['detail', 'detail', 'detail']);

  save(standalone.id, { channelAssignment: { mode: 'join', channelId }, templateType: 'balance' });
  assert.deepEqual(typeOf(standalone.id), ['balance', 'balance', 'balance']);
  assert.deepEqual(typeOf(owner.id), ['detail', 'detail', 'detail']);
});

test('保存：不带 templateType 时保持原类型；明确传 detail 改回明细账单', () => {
  const owner = template('招商银行-上海');
  const channelId = save(owner.id, { channelAssignment: { mode: 'create' } }).channelAssignment.channelId;
  const child = template('招商银行-上海-余额');
  save(child.id, { channelAssignment: { mode: 'join', channelId }, templateType: 'balance' });
  save(child.id, {});
  assert.equal(typeOf(child.id)[0], 'balance');
  save(child.id, { templateType: 'detail' });
  assert.equal(typeOf(child.id)[0], 'detail');
});

test('移出渠道、删除渠道后类型回落为明细账单；非严格写入在不属于渠道时同样落为明细账单', () => {
  const owner = template('招商银行-上海');
  const channelId = save(owner.id, { channelAssignment: { mode: 'create' } }).channelAssignment.channelId;
  const first = template('招商银行-上海-余额-1');
  const second = template('招商银行-上海-余额-2');
  save(first.id, { channelAssignment: { mode: 'join', channelId }, templateType: 'balance' });
  save(second.id, { channelAssignment: { mode: 'join', channelId }, templateType: 'balance' });

  save(first.id, { channelAssignment: { mode: 'none' } });
  assert.deepEqual([typeOf(first.id)[0], typeOf(second.id)[0]], ['detail', 'balance']);
  appDb.deleteStatementChannel(channelId);
  assert.deepEqual([typeOf(second.id)[0], appDb.getTemplate(second.id).channelId || 0], ['detail', 0]);

  appDb.setTemplateType(second.id, 'balance');
  assert.equal(typeOf(second.id)[0], 'detail');
});

test('模板包条目：只有余额账单模板带 templateType', () => {
  const owner = template('招商银行-上海');
  const channelId = save(owner.id, { channelAssignment: { mode: 'create' } }).channelAssignment.channelId;
  const child = template('招商银行-上海-余额');
  save(child.id, { channelAssignment: { mode: 'join', channelId }, templateType: 'balance' });
  const entries = appDb.listTemplateBundleEntries();
  assert.deepEqual(entries.map((entry) => [entry.name, entry.templateType]).sort(([left], [right]) => left.localeCompare(right)),
    [['招商银行-上海', undefined], ['招商银行-上海-余额', 'balance']]);

  // 导入模板包后回写类型（主进程在渠道归属恢复后调用）
  appDb.setTemplateType(owner.id, 'balance');
  assert.equal(typeOf(owner.id)[0], 'balance');
});

// Codex 审查第 3 轮：模板包导入的模板类型与渠道归属在同一事务内写入，中途失败时一起回滚
test('模板包还原：归属与模板类型同一事务生效；失败时一起回滚，不留已归入渠道却仍是明细账单的模板', () => {
  const first = template('工商银行-余额甲');
  const second = template('工商银行-余额乙');
  const result = appDb.restoreTemplateBundleStatementChannels({
    channels: [{ name: '工商银行', accountMappings: [], accountMappingConflicts: [] }],
    assignments: [{ templateId: first.id, channelName: '工商银行' }, { templateId: second.id, channelName: '工商银行' }],
    templateTypes: [{ templateId: first.id, templateType: 'balance' }, { templateId: second.id, templateType: 'balance' }]
  });
  assert.equal(result.channelCount, 1);
  assert.deepEqual([typeOf(first.id)[0], typeOf(second.id)[0]], ['balance', 'balance']);

  const third = template('建设银行-余额丙');
  const fourth = template('建设银行-余额丁');
  const original = appDb.db.prepare.bind(appDb.db);
  let failed = false;
  appDb.db.prepare = (sql) => {
    // 第二条类型写入时失败（如磁盘满）
    if (/UPDATE templates SET template_type/.test(sql) && failed === false) {
      failed = 'armed';
    } else if (/UPDATE templates SET template_type/.test(sql) && failed === 'armed') {
      failed = true;
      throw Object.assign(new Error('SQLITE_FULL: database or disk is full'), { code: 'ERR_SQLITE_ERROR' });
    }
    return original(sql);
  };
  try {
    assert.throws(() => appDb.restoreTemplateBundleStatementChannels({
      channels: [{ name: '建设银行', accountMappings: [], accountMappingConflicts: [] }],
      assignments: [{ templateId: third.id, channelName: '建设银行' }, { templateId: fourth.id, channelName: '建设银行' }],
      templateTypes: [{ templateId: third.id, templateType: 'balance' }, { templateId: fourth.id, templateType: 'balance' }]
    }), /SQLITE_FULL/);
  } finally {
    appDb.db.prepare = original;
  }
  assert.equal(failed, true);
  assert.deepEqual([typeOf(third.id)[0], typeOf(fourth.id)[0]], ['detail', 'detail']);
  assert.deepEqual([appDb.getTemplate(third.id).channelId || null, appDb.getTemplate(fourth.id).channelId || null], [null, null]);
});

// 第 4 轮审查：模板包覆盖已有模板时，模板类型与表头在同一事务内写入，不留「新映射、旧类型」的中间状态
test('覆盖已有模板时随表头写入模板类型：余额模板被明细模板覆盖后即为明细账单；不传类型时不改', () => {
  const owner = template('渠道主模板');
  const channelId = save(owner.id, { channelAssignment: { mode: 'create' } }).channelAssignment.channelId;
  const child = template('余额子模板', ['日期', '余额', '账号', '币种']);
  save(child.id, { channelAssignment: { mode: 'join', channelId }, templateType: 'balance' });
  assert.deepEqual(typeOf(child.id), ['balance', 'balance', 'balance']);
  // 不传类型：保持原类型（单个模板导入等其他调用方不受影响）
  appDb.upsertTemplate({ name: '余额子模板', sourceFileName: 'x.xlsx', headers: ['日期', '余额', '账号', '币种'] });
  assert.deepEqual(typeOf(child.id), ['balance', 'balance', 'balance']);
  appDb.upsertTemplate({ name: '余额子模板', sourceFileName: 'y.xlsx', headers: ['日期', '摘要', '余额'], templateType: TEMPLATE_TYPES.detail });
  assert.deepEqual(typeOf(child.id), ['detail', 'detail', 'detail']);
  // 不属于渠道的模板写入余额类型时按明细账单
  const standalone = template('独立模板');
  appDb.upsertTemplate({ name: '独立模板', sourceFileName: 'z.xlsx', headers: ['日期', '余额'], templateType: TEMPLATE_TYPES.balance });
  assert.deepEqual(typeOf(standalone.id), ['detail', 'detail', 'detail']);
});
