'use strict';

// v3.2.15 网银账单渠道：渠道仓储、映射保存时的归属指令与【导入子模板】编号（spec §4.2–§4.6、§4.9，TechDoc §3.3）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AppDatabase } = require('../../../../src/backend/database');
const statementChannelRepository = require('../../../../src/backend/database/statement-channel-repository');

let appDb;
let tmpDir;

test.beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-channel-repo-'));
  appDb = new AppDatabase(path.join(tmpDir, 'tool-data.sqlite'));
  appDb.init();
});

test.afterEach(() => {
  try { if (appDb && appDb.close) appDb.close(); } catch (_error) { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const MAPPINGS = [{ templateField: 'BillDate', mappedField: 'H', mappedFields: [] }];

function template(name, headers = [name]) {
  return appDb.upsertTemplate({ name, sourceFileName: `${name}.xlsx`, headers });
}

function assign(templateId, channelAssignment, mappings = MAPPINGS) {
  return appDb.saveMappings(templateId, mappings, [], [], undefined, null, { channelAssignment }).channelAssignment;
}

function mappingRows(scope) {
  return appDb.listAccountMappings(scope).map((m) => [m.bankAccountId, m.clearingAccountId, Boolean(m.noCurrency), m.currency]);
}

test('勾选【渠道存在多个子模板】：新建同名渠道，模板成为第一个子模板，模板映射转为渠道映射', () => {
  const t = template('SCB-GB');
  appDb.saveAccountMappings({ templateId: t.id }, [{ bankAccountId: '111', clearingAccountId: 'C111' }]);
  const result = assign(t.id, { mode: 'create' });
  assert.equal(result.changed, true);
  assert.deepEqual(result.createdChannel, { id: result.channelId, name: 'SCB-GB' });
  const summary = appDb.getTemplate(t.id);
  assert.equal(summary.channelId, result.channelId);
  assert.equal(summary.channelName, 'SCB-GB');
  assert.equal('isParent' in summary, false);
  assert.deepEqual(mappingRows({ channelId: result.channelId }), [['111', 'C111', false, '']]);
  assert.deepEqual(mappingRows({ templateId: t.id }), []);
  assert.deepEqual(appDb.getTemplateMappings(t.id).mappings.map((m) => m.mappedField), ['H']);
});

test('同名渠道已存在时不新建（D6），映射保存整体回滚', () => {
  const first = template('SCB-GB');
  const channelId = assign(first.id, { mode: 'create' }).channelId;
  appDb.renameTemplate(first.id, 'SCB-GB-原');
  const second = template('SCB-GB', ['另一个表头']);
  assert.throws(
    () => assign(second.id, { mode: 'create' }, [{ templateField: 'BillDate', mappedField: '另一个表头', mappedFields: [] }]),
    (error) => error.code === 'CHANNEL_NAME_DUPLICATED' && /勾选【子模板】/.test(error.message)
  );
  assert.equal(appDb.getTemplate(second.id).channelId, null);
  assert.deepEqual(appDb.getTemplateMappings(second.id).mappings, []);
  assert.equal(appDb.listStatementChannels().length, 1);
  assert.equal(appDb.getStatementChannel(channelId).templateCount, 1);
});

test('加入已有渠道：无冲突的账户映射并入、相同去重；同一账户号设置不同则阻断并回滚（A9）', () => {
  const owner = template('SCB-GB');
  const channelId = assign(owner.id, { mode: 'create' }).channelId;
  appDb.saveAccountMappings({ channelId }, [{ bankAccountId: '111', clearingAccountId: 'C111' }]);
  const joiner = template('STANCHART-UK');
  appDb.saveAccountMappings({ templateId: joiner.id }, [
    { bankAccountId: '111', clearingAccountId: 'C111' },
    { bankAccountId: '222', clearingAccountId: 'C222', noCurrency: true, currency: 'USD' }
  ]);
  assign(joiner.id, { mode: 'join', channelId });
  assert.deepEqual(mappingRows({ channelId }), [['111', 'C111', false, ''], ['222', 'C222', true, 'USD']]);
  assert.deepEqual(mappingRows({ templateId: joiner.id }), []);

  const conflicting = template('SCBANK-IE');
  appDb.saveAccountMappings({ templateId: conflicting.id }, [{ bankAccountId: '222', clearingAccountId: 'C222-OTHER' }]);
  assert.throws(() => assign(conflicting.id, { mode: 'join', channelId }), (error) => (
    error.code === 'CHANNEL_ACCOUNT_MAPPING_CONFLICT'
      && error.detailLines.length === 1
      && /222/.test(error.detailLines[0])
      && /C222-OTHER/.test(error.detailLines[0])
  ));
  assert.equal(appDb.getTemplate(conflicting.id).channelId, null);
  assert.deepEqual(appDb.getTemplateMappings(conflicting.id).mappings, []);
  assert.deepEqual(mappingRows({ templateId: conflicting.id }), [['222', 'C222-OTHER', false, '']]);
});

// PR #246 审查：目标渠道账户号 111 的待处理冲突候选为 OLD1 / OLD2（生效映射里没有 111），模板维护 111 = NEW。
//   只比较生效映射会放行：NEW 写入渠道而不在候选里，之后处理冲突被所选候选覆盖。加入前一并核对待处理冲突。
test('加入已有渠道：模板维护了目标渠道待处理冲突中的账户号时阻断并回滚；不涉及冲突的模板照常加入', () => {
  const owner = template('SCB-GB');
  const channelId = assign(owner.id, { mode: 'create' }).channelId;
  appDb.saveAccountMappings({ channelId }, [{ bankAccountId: '333', clearingAccountId: 'C333' }]);
  statementChannelRepository.replaceChannelAccountMappingConflicts(appDb.db, channelId, [{
    bankAccountId: '111',
    candidates: [
      { clearingAccountId: 'OLD1', sourceNames: ['SCB-GB'] },
      { clearingAccountId: 'OLD2', sourceNames: ['STANCHART-UK'] }
    ]
  }]);
  const joiner = template('SCBANK-IE');
  appDb.saveAccountMappings({ templateId: joiner.id }, [{ bankAccountId: '111', clearingAccountId: 'NEW' }]);
  assert.throws(() => assign(joiner.id, { mode: 'join', channelId }), (error) => (
    error.code === 'CHANNEL_ACCOUNT_MAPPING_CONFLICT_PENDING'
      && /渠道「SCB-GB」的账户映射还有待处理的冲突/.test(error.message)
      && error.detailLines.length === 1
      && /^账户号 111：/.test(error.detailLines[0])
      && /OLD1/.test(error.detailLines[0]) && /OLD2/.test(error.detailLines[0]) && /NEW/.test(error.detailLines[0])
  ));
  assert.equal(appDb.getTemplate(joiner.id).channelId, null);
  assert.deepEqual(mappingRows({ templateId: joiner.id }), [['111', 'NEW', false, '']], '模板级映射保留');
  assert.deepEqual(mappingRows({ channelId }), [['333', 'C333', false, '']], 'NEW 未写入渠道');
  assert.equal(appDb.countStatementChannelAccountMappingConflicts(channelId), 1);

  const unrelated = template('SCBANK-IT');
  appDb.saveAccountMappings({ templateId: unrelated.id }, [{ bankAccountId: '444', clearingAccountId: 'C444' }]);
  assign(unrelated.id, { mode: 'join', channelId });
  assert.deepEqual(mappingRows({ channelId }), [['333', 'C333', false, ''], ['444', 'C444', false, '']]);

  // 处理冲突后 111 有了生效设置，再加入按 A9 比较：设置不同仍阻断，与所选候选相同则并入。
  appDb.resolveStatementChannelAccountMappingConflicts(channelId, [{ bankAccountId: '111', candidateIndex: 0 }]);
  assert.throws(() => assign(joiner.id, { mode: 'join', channelId }), { code: 'CHANNEL_ACCOUNT_MAPPING_CONFLICT' });
  appDb.saveAccountMappings({ templateId: joiner.id }, [{ bankAccountId: '111', clearingAccountId: 'OLD1' }]);
  assign(joiner.id, { mode: 'join', channelId });
  assert.equal(appDb.getTemplate(joiner.id).channelId, channelId);
});

test('任意名称的模板都能加入渠道（取消名称包含校验，D3）；移出渠道时复制渠道映射（A10）', () => {
  const owner = template('SCB-GB');
  const channelId = assign(owner.id, { mode: 'create' }).channelId;
  appDb.saveAccountMappings({ channelId }, [{ bankAccountId: '111', clearingAccountId: 'C111' }]);
  const other = template('完全不同的名字');
  assign(other.id, { mode: 'join', channelId });
  assert.equal(appDb.getTemplate(other.id).channelName, 'SCB-GB');
  const left = assign(other.id, { mode: 'none' });
  assert.equal(left.previousChannelId, channelId);
  assert.equal(appDb.getTemplate(other.id).channelId, null);
  assert.deepEqual(mappingRows({ templateId: other.id }), [['111', 'C111', false, '']]);
  assert.deepEqual(mappingRows({ channelId }), [['111', 'C111', false, '']]);
  assert.equal(assign(owner.id, { mode: 'keep' }).changed, false);
});

test('渠道重命名：去空白、非空、不重复；删除渠道后子模板恢复为普通模板并获得映射副本', () => {
  const a = template('SCB-GB');
  const channelId = assign(a.id, { mode: 'create' }).channelId;
  const b = template('SCB-GB-B');
  assign(b.id, { mode: 'join', channelId });
  const other = template('DB-SG');
  const otherChannel = assign(other.id, { mode: 'create' }).channelId;
  assert.throws(() => appDb.renameStatementChannel(channelId, '  '), { code: 'CHANNEL_NAME_REQUIRED' });
  assert.throws(() => appDb.renameStatementChannel(channelId, ' DB-SG '), { code: 'CHANNEL_NAME_DUPLICATED' });
  assert.throws(() => appDb.renameStatementChannel(999, '新名'), { code: 'CHANNEL_NOT_FOUND' });
  const renamed = appDb.renameStatementChannel(channelId, ' SCB-IE ');
  assert.equal(renamed.previous.name, 'SCB-GB');
  assert.equal(renamed.channel.name, 'SCB-IE');
  assert.equal(appDb.getTemplate(b.id).channelName, 'SCB-IE');

  appDb.saveAccountMappings({ channelId }, [{ bankAccountId: '111', clearingAccountId: 'C111' }]);
  const deleted = appDb.deleteStatementChannel(channelId);
  assert.deepEqual(deleted.releasedTemplates.map((item) => item.name), ['SCB-GB', 'SCB-GB-B']);
  assert.equal(appDb.getStatementChannel(channelId), null);
  assert.equal(appDb.getTemplate(a.id).channelId, null);
  assert.equal(appDb.getTemplate(b.id).channelId, null);
  assert.deepEqual(mappingRows({ templateId: b.id }), [['111', 'C111', false, '']]);
  assert.equal(appDb.db.prepare('SELECT COUNT(1) AS cnt FROM statement_channel_account_mappings WHERE channel_id = ?').get(channelId).cnt, 0);
  assert.equal(appDb.getStatementChannel(otherChannel).templateCount, 1);
  assert.equal(appDb.listTemplates().length, 3);
});

test('删除子模板不删除渠道；渠道列表按名称排序并带子模板数', () => {
  const a = template('乙-渠道');
  const channelA = assign(a.id, { mode: 'create' }).channelId;
  const b = template('甲-渠道');
  assign(b.id, { mode: 'create' });
  appDb.deleteTemplate(a.id);
  const channels = appDb.listStatementChannels();
  // 按名称的 SQLite 默认（二进制）排序：乙 U+4E59 在 甲 U+7532 之前
  assert.deepEqual(channels.map((channel) => [channel.name, channel.templateCount]), [['乙-渠道', 0], ['甲-渠道', 1]]);
  assert.equal(appDb.getStatementChannel(channelA).templateCount, 0);
});

test('【导入子模板】编号：从 1 连续递增，删除不回收，名称被占用时顺延，渠道改名后用新名', () => {
  const owner = template('SCB-GB');
  const channelId = assign(owner.id, { mode: 'create' }).channelId;
  const first = appDb.createChildTemplate(channelId, { sourceFileName: 'a.xlsx', headers: ['A'] });
  const second = appDb.createChildTemplate(channelId, { sourceFileName: 'b.xlsx', headers: ['B'] });
  assert.deepEqual([first.name, second.name], ['SCB-GB-子模板-1', 'SCB-GB-子模板-2']);
  assert.equal(first.template.channelId, channelId);
  assert.equal(first.template.sourceFileName, 'a.xlsx');
  assert.deepEqual(second.template.headers, ['B']);
  appDb.deleteTemplate(second.templateId);
  template('SCB-GB-子模板-3', ['占位']);
  const third = appDb.createChildTemplate(channelId, { sourceFileName: 'c.xlsx', headers: ['C'] });
  assert.equal(third.name, 'SCB-GB-子模板-4');
  appDb.renameStatementChannel(channelId, 'SCB-IE');
  const fourth = appDb.createChildTemplate(channelId, { sourceFileName: 'd.xlsx', headers: ['D'] });
  assert.equal(fourth.name, 'SCB-IE-子模板-5');
  assert.equal(appDb.getTemplate(first.templateId).name, 'SCB-GB-子模板-1');
});

test('【导入子模板】失败回滚不占用编号；渠道不存在报 CHANNEL_NOT_FOUND', () => {
  const owner = template('SCB-GB');
  const channelId = assign(owner.id, { mode: 'create' }).channelId;
  appDb.db.exec(`
    CREATE TRIGGER child_template_fail BEFORE INSERT ON templates WHEN NEW.source_file_name = 'bad.xlsx'
    BEGIN SELECT RAISE(ABORT, 'injected failure'); END;
  `);
  assert.throws(() => appDb.createChildTemplate(channelId, { sourceFileName: 'bad.xlsx', headers: ['X'] }), /injected failure/);
  assert.equal(appDb.getStatementChannel(channelId).nextChildNo, 1);
  assert.equal(appDb.createChildTemplate(channelId, { sourceFileName: 'ok.xlsx', headers: ['Y'] }).name, 'SCB-GB-子模板-1');
  assert.throws(() => appDb.createChildTemplate(999, { sourceFileName: 'x.xlsx', headers: ['Z'] }), { code: 'CHANNEL_NOT_FOUND' });
});

test('模板包条目输出渠道名而非主/子字段', () => {
  const owner = template('SCB-GB');
  assign(owner.id, { mode: 'create' });
  template('普通-LU');
  const entries = appDb.listTemplateBundleEntries();
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  assert.equal(byName.get('SCB-GB').channelName, 'SCB-GB');
  assert.equal(byName.get('普通-LU').channelName, null);
  assert.equal('isParent' in byName.get('普通-LU'), false);
  assert.equal('parentTemplateKey' in byName.get('普通-LU'), false);
});

test('子模板改为新建渠道：先移出原渠道，新渠道取原渠道映射副本，原渠道不变', () => {
  const owner = template('SCB-GB');
  const channelId = assign(owner.id, { mode: 'create' }).channelId;
  appDb.saveAccountMappings({ channelId }, [{ bankAccountId: '111', clearingAccountId: 'C111' }]);
  const child = template('STANCHART-UK');
  assign(child.id, { mode: 'join', channelId });
  const result = assign(child.id, { mode: 'create' });
  assert.equal(result.previousChannelId, channelId);
  assert.notEqual(result.channelId, channelId);
  assert.equal(appDb.getTemplate(child.id).channelName, 'STANCHART-UK');
  assert.deepEqual(mappingRows({ channelId: result.channelId }), [['111', 'C111', false, '']]);
  assert.deepEqual(mappingRows({ channelId }), [['111', 'C111', false, '']]);
  assert.equal(appDb.getStatementChannel(channelId).templateCount, 1);
});

// PR #246 审查：普通模板与渠道同名时两者输出名称相同（明细 Channel 列、余额、种子、生成文件路径都按名称归属）。
test('与渠道同名的模板不能移出渠道；渠道不能改成普通模板的名称；改名后可以', () => {
  const owner = template('SCB-GB');
  const channelId = assign(owner.id, { mode: 'create' }).channelId;
  const child = template('STANCHART-UK', ['x']);
  assign(child.id, { mode: 'join', channelId });

  assert.throws(() => assign(owner.id, { mode: 'none' }), (error) => error.code === 'CHANNEL_OUTPUT_NAME_CONFLICT'
    && /模板「SCB-GB」与渠道「SCB-GB」同名/.test(error.message));
  assert.equal(appDb.getTemplate(owner.id).channelId, channelId, '被阻止时归属与映射都不变');
  assert.equal(assign(child.id, { mode: 'none' }).changed, true, '名称不同的子模板照常移出');

  assert.throws(() => appDb.renameStatementChannel(channelId, 'STANCHART-UK'), (error) => error.code === 'CHANNEL_OUTPUT_NAME_CONFLICT'
    && /已有同名的普通模板「STANCHART-UK」/.test(error.message));
  assert.equal(appDb.getStatementChannel(channelId).name, 'SCB-GB');

  appDb.renameStatementChannel(channelId, 'SCB-GB分行');
  assert.equal(assign(owner.id, { mode: 'none' }).changed, true, '渠道改名后原同名模板可以移出');
  appDb.renameStatementChannel(channelId, 'SCB-GB分行-2');
});

test('渠道改成本渠道子模板的名称不受限（子模板按渠道名输出）', () => {
  const owner = template('SCB-GB');
  const channelId = assign(owner.id, { mode: 'create' }).channelId;
  const child = template('STANCHART-UK', ['x']);
  assign(child.id, { mode: 'join', channelId });
  assert.equal(appDb.renameStatementChannel(channelId, 'STANCHART-UK').channel.name, 'STANCHART-UK');
});

// PR #246 审查：v1.5.1 账户映射迁移标记在没有可分配内容时清除，避免导入入口被永久阻断。
test('旧账户映射迁移标记：普通模板都没有模板级映射时，移入渠道后清除；仍有普通模板持有映射时保留', () => {
  const a = template('SCB-GB');
  const b = template('DB-SG', ['y']);
  appDb.saveAccountMappings({ templateId: a.id }, [{ bankAccountId: '111', clearingAccountId: 'C1' }]);
  appDb.saveAccountMappings({ templateId: b.id }, [{ bankAccountId: '111', clearingAccountId: 'C1' }]);
  appDb.setSetting('account_mapping_migration_pending', 'true');

  const channelId = assign(a.id, { mode: 'create' }).channelId;
  assert.equal(appDb.getSetting('account_mapping_migration_pending'), 'true', 'DB-SG 仍持有待分配的映射');
  assign(b.id, { mode: 'join', channelId });
  assert.equal(appDb.getSetting('account_mapping_migration_pending'), 'false', '已无普通模板持有模板级映射');
});
