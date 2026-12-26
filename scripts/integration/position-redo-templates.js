// 设置 · 模板文件「平盘重做模板替换」集成验证（真实主库迁移 + 真实模板服务）
//   覆盖（changes/v3.2.32/feat/position-redo-ui-templates/spec.md）：
//     - 升级兼容：数据目录里已有旧平盘专用模板（平盘银行对账单、中台网关原始入账订单）的用户版本与变更记录时，
//       重建服务（模拟升级后启动）不报错；列表、变更记录都不再显示它们；库记录与版本文件原样保留（孤儿清扫不碰）。
//     - 新模板：平盘重做模板全部列出、显示「未启用」与不可替换原因；另存为与随包文件逐字节一致；导入新版本被拒。
//       v3.2.34 起其中 5 个随平盘订单销账处理启用（3 个原有 + 2 个新增），v3.2.36 起平盘资金性质校验再启用 5 个，
//       v3.2.36 起平盘对账数据匹配再启用 1 个：导入结构参考 / 程序生成，同样不可替换。
// 用法：node scripts/integration/position-redo-templates.js

'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AppDatabase } = require('../../src/backend/database');
const { createTemplateResourceService } = require('../../src/main-process/template-resources/service');

const ROOT = path.resolve(__dirname, '..', '..');
const REASON = '平盘对账数据处理重做中，后续版本启用';
const SAMPLE_REASON = '仅作导入结构参考，替换不会生效';
const GENERATED_REASON = '输出由程序生成，替换不会生效';
// [id, 文件名, 类型, 读取方式, 不可替换原因]
const REDO_TEMPLATES = Object.freeze([
  ['position-gateway-inbound', '网关原始入账订单', 'input', 'sample', SAMPLE_REASON],
  ['position-gateway-outbound', '网关原始出账订单', 'input', 'sample', SAMPLE_REASON],
  ['position-gateway-transfer', '网关原始调拨订单', 'input', 'sample', SAMPLE_REASON],
  ['position-payout-full', '中台出金全量信息表', 'input', 'sample', SAMPLE_REASON],
  ['position-fx-trade-statement', '平盘交易对账单', 'input', 'sample', SAMPLE_REASON],
  ['position-bill-repair', '账单修复表', 'input', 'sample', SAMPLE_REASON],
  ['position-error-center-full', '差错中心(平盘交易资金流)导出全量表', 'input', 'sample', SAMPLE_REASON],
  ['position-order-writeoff', '平盘订单销账表', 'output', 'generated', GENERATED_REASON],
  ['position-order-repair', '平盘订单修复表', 'output', 'generated', GENERATED_REASON],
  ['position-fx-channel-config', '换汇渠道配置', 'config'],
  ['position-fx-channel-mapping', '换汇渠道映射配置', 'config', 'sample', SAMPLE_REASON],
  ['position-channel-assignment', '平盘渠道分工表', 'config', 'sample', SAMPLE_REASON]
]);
// 升级前（v3.2.31）用户导入并启用过的旧平盘专用模板版本。
const LEGACY_VERSIONS = Object.freeze([
  { resourceId: 'position-bank', fileName: '平盘银行对账单-自定义.xlsx' },
  { resourceId: 'position-gateway-raw-in', fileName: '中台网关原始入账订单-新结构.xlsx' }
]);

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

// 按 v3.2.31 模板服务的写法预置旧版本：版本文件 + 版本记录 + 当前指针 + 变更记录。
function seedLegacyVersion(database, userData, { resourceId, fileName }, bytes) {
  const directory = path.join(userData, 'template-resources', resourceId);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'v2.xlsx'), bytes);
  const now = '2026-12-10T09:00:00.000Z';
  const result = database.commitTemplateResourceVersion({
    resourceId,
    version: {
      versionId: 'v2', versionNo: 2, fileName, sizeBytes: bytes.length, sha256: sha256(bytes),
      validation: 'passed', structure: {}, appVersion: '3.2.31', createdAt: now
    },
    enable: true,
    expectedVersionId: 'v1',
    change: { createdAt: now, resourceId, action: '导入并启用', fromLabel: 'V1', toLabel: 'V2', result: 'success', appVersion: '3.2.31' },
    now
  });
  assert.equal(result.status, 'success', `预置 ${resourceId} 旧版本`);
}

async function run() {
  console.log('==== 平盘重做模板替换 集成验证 ====');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'position-redo-templates-'));
  const userData = path.join(temporary, 'userData');
  const files = path.join(temporary, 'files');
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(files, { recursive: true });
  const database = new AppDatabase(path.join(userData, 'tool-data.sqlite'));
  database.init();
  const createService = () => createTemplateResourceService({
    appRoot: ROOT, appVersion: 'integration', userDataRoot: userData, store: database
  });
  // 旧版本文件内容取一份真实 xlsx（这里用随包的清结算银行账户表），只核对保留，不解析。
  const legacyBytes = fs.readFileSync(path.join(ROOT, 'assets', '清结算银行账户表.xlsx'));
  for (const legacy of LEGACY_VERSIONS) seedLegacyVersion(database, userData, legacy, legacyBytes);
  const results = [];

  const cases = [
    ['升级兼容：旧平盘专用模板的用户版本不显示、不删除，变更记录也不再列出', async () => {
      const service = createService();
      const listed = await service.list();
      assert.equal(listed.status, 'success');
      assert.equal(listed.resources.length, 42);
      const ids = new Set(listed.resources.map((item) => item.id));
      for (const { resourceId } of LEGACY_VERSIONS) {
        assert.equal(ids.has(resourceId), false, resourceId);
        assert.equal((await service.get(resourceId)).status, 'failed', `${resourceId} 详情不可取`);
      }
      assert.equal(listed.resources.some((item) => item.current.source === 'user'), false, '旧用户版本不成为任何新模板的当前版本');
      const changes = service.listChanges().changes.map((change) => change.resourceId);
      assert.deepEqual(changes, [], '变更记录只列出当前清单里的模板');
      // 列表触发过孤儿清扫：旧目录不在清单中，版本文件原样保留；库中的版本、当前指针与变更记录也都还在。
      for (const { resourceId } of LEGACY_VERSIONS) {
        const versionFile = path.join(userData, 'template-resources', resourceId, 'v2.xlsx');
        assert.equal(sha256(fs.readFileSync(versionFile)), sha256(legacyBytes), `${resourceId} 版本文件保留`);
      }
      const stored = database.listTemplateResourceVersions().map((row) => `${row.resourceId}:${row.versionId}`).sort();
      assert.deepEqual(stored, ['position-bank:v2', 'position-gateway-raw-in:v2']);
      const states = database.listTemplateResourceStates().map((row) => `${row.resourceId}:${row.currentVersionId}`).sort();
      assert.deepEqual(states, ['position-bank:v2', 'position-gateway-raw-in:v2']);
      assert.equal(database.listTemplateResourceChanges(50, LEGACY_VERSIONS.map((item) => item.resourceId)).length, 2);
    }],
    ['新模板：12 个平盘模板全部列出且不可替换（1 个未启用、11 个已启用），另存为与随包文件一致，导入新版本被拒', async () => {
      const service = createService();
      const { resources } = await service.list();
      for (const [resourceId, name, type, readMode = 'disabled', reason = REASON] of REDO_TEMPLATES) {
        const listed = resources.find((item) => item.id === resourceId);
        assert.ok(listed, resourceId);
        assert.deepEqual(
          { name: listed.name, type: listed.type, readMode: listed.readMode, readError: listed.readError },
          { name, type, readMode, readError: '' },
          resourceId
        );
        assert.deepEqual(
          { importVersion: listed.capabilities.importVersion, importReason: listed.capabilities.importReason, saveAs: listed.capabilities.saveAs },
          { importVersion: false, importReason: reason, saveAs: true },
          resourceId
        );
        const target = path.join(files, `${resourceId}.xlsx`);
        const saved = await service.exportVersion({ resourceId, versionId: 'v1', targetPath: target });
        assert.equal(saved.status, 'success', `${resourceId} 另存为：${saved.message || ''}`);
        const bundled = fs.readFileSync(path.join(ROOT, 'assets', '平盘对账数据处理', `${name}.xlsx`));
        assert.equal(sha256(fs.readFileSync(target)), sha256(bundled), `${resourceId} 另存为内容与随包文件一致`);
        service.rememberPickedFile(target);
        const prepared = await service.prepareImport({ resourceId, filePath: target });
        assert.notEqual(prepared.status, 'success', `${resourceId} 不可导入新版本`);
        assert.match(String(prepared.message || ''), new RegExp(reason), resourceId);
      }
      const types = resources.filter((item) => item.id.startsWith('position-') && item.id !== 'position-bank-accounts')
        .map((item) => item.type);
      assert.deepEqual(
        { input: types.filter((type) => type === 'input').length, output: types.filter((type) => type === 'output').length,
          config: types.filter((type) => type === 'config').length },
        { input: 7, output: 2, config: 3 }
      );
      assert.equal(fs.existsSync(path.join(userData, 'template-resources', 'position-gateway-inbound')), false, '被拒的导入不留下版本目录');
    }]
  ];

  try {
    for (const [label, body] of cases) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await body();
        results.push({ label, ok: true });
        console.log(`PASS ${label}`);
      } catch (error) {
        results.push({ label, ok: false, error });
        console.log(`FAIL ${label}\n  ${error && error.stack ? error.stack : error}`);
      }
    }
  } finally {
    try { database.close(); } catch (_error) { /* 已关闭 */ }
    fs.rmSync(temporary, { recursive: true, force: true });
  }

  const passed = results.filter((item) => item.ok).length;
  console.log(`\n==== ${passed}/${results.length} PASS ====`);
  if (passed !== results.length) {
    console.error('FAILURES:');
    results.filter((item) => !item.ok).forEach((item) => console.error(`  - ${item.label}: ${item.error && item.error.message}`));
    process.exit(1);
  }
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
