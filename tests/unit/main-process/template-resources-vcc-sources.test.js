'use strict';

// 设置 → 模板文件：VCC 财务OP 5 张原表的导入识别结构。必用列须同名保留；与旧 48 列 Pending 模板相同的结构不能导入；
//   预检时按导入的几种读法核对表头；选文件预检按当前版本解析结构，版本不可用时中止并指向设置。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const XLSX = require('xlsx');

const { createTemplateResourceService } = require('../../../src/main-process/template-resources/service');
const { runTemplateInspection } = require('../../../src/main-process/template-resources/inspection-runner');
const { resolveVccSourceStructures } = require('../../../src/main-process/vcc-financial-op-source-structures');
const {
  EXPORT_ONLY_STRUCTURES, PENDING_V1_HEADERS, REQUIRED_HEADERS, SOURCE_TYPES: T, SYSTEM_OP_HEADERS, getSourceDefinition
} = require('../../../src/backend/vcc-financial-op/definitions');
const { createTemplateResourceStore } = require('../../helpers/template-resource-store');

const ROOT = path.join(__dirname, '..', '..', '..');
const RECHARGE = getSourceDefinition(T.RECHARGE).headers;

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'template-vcc-sources-'));
  const store = createTemplateResourceStore();
  const userData = path.join(root, 'userData');
  const service = createTemplateResourceService({ appRoot: ROOT, appVersion: '9.9.9', userDataRoot: userData, store });
  t.after(() => {
    try { store.close(); } catch (_error) { /* 已关闭 */ }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    service,
    userData,
    write(name, headers) {
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([headers]), 'Sheet1');
      const filePath = path.join(root, name);
      XLSX.writeFile(workbook, filePath);
      return filePath;
    }
  };
}

async function prepare(service, resourceId, filePath) {
  service.rememberPickedFile(filePath);
  const prepared = await service.prepareImport({ resourceId, filePath });
  assert.equal(prepared.status, 'success', prepared.message);
  return prepared;
}
const check = (prepared, label) => prepared.checks.find((item) => item.label === label);

test('必用列覆盖键 / 账期 / 主体与映射按名读取的列，且都在内置结构中', () => {
  for (const [sourceType, required] of Object.entries(REQUIRED_HEADERS)) {
    const headers = sourceType === T.SYSTEM_OP ? SYSTEM_OP_HEADERS : getSourceDefinition(sourceType).headers;
    for (const header of required) assert.ok(headers.includes(header), `${sourceType}：${header}`);
    const definition = getSourceDefinition(sourceType);
    if (definition) {
      for (const key of ['keyHeader', 'monthHeader', 'subjectHeader']) {
        if (definition[key]) assert.ok(required.includes(definition[key]), `${sourceType}：${key}`);
      }
    }
  }
});

test('充值清退改名、删列、新增列：预检展示列对应，启用后选文件预检按当前版本解析结构', async (t) => {
  const env = setup(t);
  assert.equal(await resolveVccSourceStructures(env.service), null, '都为内置时不传结构');
  const headers = [...RECHARGE.filter((header) => header !== 'fee').map((header) => (header === '场景' ? '业务场景' : header)), '新增列'];
  const prepared = await prepare(env.service, 'vcc-recharge-refund', env.write('充值-新结构.xlsx', headers));
  assert.equal(prepared.verdict, 'warn', JSON.stringify(prepared.checks));
  assert.match(check(prepared, '列对应').detail, /按位置视为改名：第 11 列「业务场景」→「场景」/);
  assert.match(check(prepared, '列对应').detail, /导入后为空：fee/);
  assert.equal(check(prepared, '表头读取'), undefined, '导入预检与明细流式读取读出的表头与模板一致');
  assert.equal((await env.service.commitImport({ importToken: prepared.importToken, enable: true })).status, 'success');
  assert.deepEqual(await resolveVccSourceStructures(env.service), { [T.RECHARGE]: { headers, versionLabel: 'V2' } });

  const versionFile = path.join(env.userData, 'template-resources', 'vcc-recharge-refund', 'v2.xlsx');
  const bytes = fs.readFileSync(versionFile);
  bytes[bytes.length - 1] ^= 0xff;
  fs.writeFileSync(versionFile, bytes);
  await assert.rejects(resolveVccSourceStructures(env.service), (error) => {
    assert.equal(error.code, 'vcc-source-structure-unavailable');
    assert.match(error.message, /当前版本 V2 不可用：版本文件已被修改（SHA-256 不一致）。请在 设置 → 模板文件 恢复默认或重新导入/);
    return true;
  });
});

test('必用列缺少、与旧 48 列 Pending 模板相同、表头含布尔值时预检不通过', async (t) => {
  const env = setup(t);
  const missing = await prepare(env.service, 'vcc-channel', env.write('通道-缺列.xlsx',
    getSourceDefinition(T.CHANNEL).headers.filter((header) => header !== '实际到账金额')));
  assert.equal(check(missing, '必用列').detail, '缺少 实际到账金额（程序按列名读取，区分大小写）');
  const unmatched = await prepare(env.service, 'vcc-channel', env.write('通道-缺主对账id.xlsx',
    getSourceDefinition(T.CHANNEL).headers.filter((header) => header !== '主对账id')));
  assert.equal(check(unmatched, '必用列').detail, '缺少 主对账id（程序按列名读取，区分大小写）', '没有这一列就无法匹配拒付明细');

  const legacy = await prepare(env.service, 'vcc-removed-pending', env.write('Pending-旧48列.xlsx', PENDING_V1_HEADERS));
  assert.equal(legacy.verdict, 'fail');
  assert.equal(check(legacy, '识别冲突').detail, '与「旧 48 列 VCC Pending 模板」当前结构相同，导入时无法区分');

  // 软件自己导出的文件（末尾加了列）：启用后能把导出文件再导回来，主体与回填记录会丢失。
  for (const { sourceType, name, headers } of EXPORT_ONLY_STRUCTURES) {
    const exported = await prepare(env.service, sourceType === T.CHANNEL ? 'vcc-channel' : 'vcc-dispute', env.write(`导出-${sourceType}.xlsx`, headers));
    assert.equal(exported.verdict, 'fail', name);
    assert.equal(check(exported, '识别冲突').detail, `与「${name}」当前结构相同，导入时无法区分`);
    assert.equal((await env.service.commitImport({ importToken: exported.importToken, enable: true })).status, 'failed', name);
  }

  // 明细：导入预检（富工作簿）读作 true，明细流式读取读作 1，启用后会在读取时判为表头变化。
  const boolean = await prepare(env.service, 'vcc-recharge-refund', env.write('充值-布尔表头.xlsx', [...RECHARGE, true]));
  assert.equal(boolean.verdict, 'fail');
  assert.match(check(boolean, '表头读取').detail, /^第 50 列「true」导入时读作「true \/ 1」/);
  // 系统财务OP 的几种读法（预检、显示值、审阅原值）都读作 true，与模板一致，不拦。
  const systemBoolean = await prepare(env.service, 'vcc-system-op', env.write('系统-布尔表头.xlsx', [...SYSTEM_OP_HEADERS, true]));
  assert.equal(check(systemBoolean, '表头读取'), undefined);
});

// v3.2.22 B60：VCC 导入交接不接受含控制字符的表头，模板预检按同一规则拒绝，不再出现「启用后导入必然失败」
test('表头含换行、制表符等控制字符时预检不通过，不能启用', async (t) => {
  const env = setup(t);
  for (const [name, header] of [['LF', '备注\n说明'], ['CRLF', '备注\r\n说明'], ['Tab', '备注\t说明'], ['DEL', '备注\u007f说明']]) {
    const prepared = await prepare(env.service, 'vcc-recharge-refund', env.write(`充值-${name}.xlsx`, [...RECHARGE, header]));
    assert.equal(prepared.verdict, 'fail', name);
    assert.equal(check(prepared, '表头').status, 'fail', name);
    assert.equal(check(prepared, '表头').detail, `第 ${RECHARGE.length + 1} 列表头含换行、制表符等控制字符，请改为单行文本`, name);
    assert.equal((await env.service.commitImport({ importToken: prepared.importToken, enable: true })).status, 'failed', name);
  }
  assert.equal(await resolveVccSourceStructures(env.service), null, '未启用任何用户结构');
});

// v3.2.22 B60：v3.2.22 之前已启用的含控制字符表头版本：升级后的兼容复核不判为不可用（不阻断其他来源的识别，
//   该来源导入时仍按交接规则失败，与升级前相同）；恢复默认后不能再启用它。
//   用不传 importingNewVersion 的检查模拟 v3.2.21 导入，再用同一存储新建服务模拟升级。
test('升级前已启用的含换行表头版本不阻断其他来源，恢复默认后不能再启用', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'template-vcc-legacy-control-'));
  const store = createTemplateResourceStore();
  const userData = path.join(root, 'userData');
  t.after(() => {
    try { store.close(); } catch (_error) { /* 已关闭 */ }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const legacyRunner = (payload) => runTemplateInspection({ ...payload, context: { ...payload.context, importingNewVersion: false } });
  const legacy = createTemplateResourceService({ appRoot: ROOT, appVersion: '3.2.21', userDataRoot: userData, store, runInspection: legacyRunner });
  const headers = [...RECHARGE, '备注\n说明'];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([headers]), 'Sheet1');
  const filePath = path.join(root, '充值-旧版换行表头.xlsx');
  XLSX.writeFile(workbook, filePath);
  const prepared = await prepare(legacy, 'vcc-recharge-refund', filePath);
  assert.notEqual(prepared.verdict, 'fail', '模拟升级前：预检不检查控制字符');
  assert.equal((await legacy.commitImport({ importToken: prepared.importToken, enable: true })).status, 'success');

  const upgraded = createTemplateResourceService({ appRoot: ROOT, appVersion: '9.9.9', userDataRoot: userData, store });
  assert.deepEqual(await resolveVccSourceStructures(upgraded), { [T.RECHARGE]: { headers, versionLabel: 'V2' } },
    '兼容复核不因控制字符判为不可用，其他来源照常按内置结构识别');
  assert.equal((await upgraded.setCurrentVersion({ resourceId: 'vcc-recharge-refund', versionId: 'v1' })).status, 'success');
  const reenabled = await upgraded.setCurrentVersion({ resourceId: 'vcc-recharge-refund', versionId: 'v2' });
  assert.deepEqual(reenabled, { status: 'failed', message: 'V2 不能启用：表头含换行、制表符等控制字符，请改为单行文本' });
  assert.equal(await resolveVccSourceStructures(upgraded), null, '恢复默认后仍为内置结构');
  // 重新选择同一文件：提示内容相同，但不引导去启用这个会被拒绝的版本
  const again = await prepare(upgraded, 'vcc-recharge-refund', filePath);
  assert.deepEqual(again.checks.filter((check) => check.group === 'file' && check.status === 'fail').map((check) => check.detail), [
    `第 ${headers.length} 列表头含换行、制表符等控制字符，请改为单行文本`,
    '与 V2 内容相同；该版本表头含换行、制表符等控制字符，请改为单行文本后重新导入'
  ]);

  // 早期保存的版本只有 comparableValues（没有逐表 headers）时，运行期按 comparableValues 取表头，启用检查同一口径
  const row = store.db.prepare("SELECT structure_json AS json FROM template_resource_versions WHERE resource_id = 'vcc-recharge-refund' AND version_id = 'v2'").get();
  const structure = JSON.parse(row.json);
  assert.deepEqual(structure.comparableValues, headers, '前置：快照的 comparableValues 即表头');
  delete structure.sheets;
  store.db.prepare("UPDATE template_resource_versions SET structure_json = ? WHERE resource_id = 'vcc-recharge-refund' AND version_id = 'v2'")
    .run(JSON.stringify(structure));
  const comparableOnly = createTemplateResourceService({ appRoot: ROOT, appVersion: '9.9.9', userDataRoot: userData, store });
  assert.deepEqual(await comparableOnly.setCurrentVersion({ resourceId: 'vcc-recharge-refund', versionId: 'v2' }),
    { status: 'failed', message: 'V2 不能启用：表头含换行、制表符等控制字符，请改为单行文本' }, '只有 comparableValues 的快照同样拒绝');
});

// v3.2.15 B42：恢复默认同样核对同组冲突。按审查发现的顺序操作：充值清退启用末尾加列的版本 →
//   费用及换汇启用与充值清退内置表头相同的版本（此时不冲突）→ 充值清退恢复默认，须被阻止，当前版本不变。
test('恢复默认会与同组另一张表当前结构相同时不能恢复，调整对方后可恢复', async (t) => {
  const env = setup(t);
  const extended = [...RECHARGE, '末尾列'];
  const recharge = await prepare(env.service, 'vcc-recharge-refund', env.write('充值-末尾加列.xlsx', extended));
  assert.equal((await env.service.commitImport({ importToken: recharge.importToken, enable: true })).status, 'success');
  const feeFx = await prepare(env.service, 'vcc-fee-fx', env.write('费用换汇-与充值内置相同.xlsx', RECHARGE));
  assert.notEqual(feeFx.verdict, 'fail', '此时充值清退当前为末尾加列的版本，不冲突');
  assert.equal((await env.service.commitImport({ importToken: feeFx.importToken, enable: true })).status, 'success');

  const blocked = await env.service.setCurrentVersion({ resourceId: 'vcc-recharge-refund', versionId: 'v1' });
  assert.equal(blocked.status, 'failed');
  assert.match(blocked.message, /^V1 不能恢复：与「[^」]+」当前结构相同，导入时无法区分，请先调整「[^」]+」的当前版本$/);
  assert.deepEqual(await resolveVccSourceStructures(env.service), {
    [T.RECHARGE]: { headers: extended, versionLabel: 'V2' },
    [T.FEE_FX]: { headers: RECHARGE, versionLabel: 'V2' }
  }, '被阻止时两张表的当前版本都不变');

  assert.equal((await env.service.setCurrentVersion({ resourceId: 'vcc-fee-fx', versionId: 'v1' })).status, 'success', '对方恢复默认不冲突');
  assert.equal((await env.service.setCurrentVersion({ resourceId: 'vcc-recharge-refund', versionId: 'v1' })).status, 'success');
  assert.equal(await resolveVccSourceStructures(env.service), null);
});
