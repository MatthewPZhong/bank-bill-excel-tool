'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const ExcelJS = require('exceljs');
const XLSX = require('xlsx');

const ROOT = path.join(__dirname, '..', '..', '..');
const { EXCLUDED_TEMPLATE_FILES, READ_MODES, SETTINGS_CONSUMER_IDS, TEMPLATE_RESOURCES, TYPE_ORDER } = require('../../../src/main-process/template-resources/catalog');
const { createTemplateResourceService } = require('../../../src/main-process/template-resources/service');
const { TEMPLATE_SHEETS } = require('../../../src/main-process/pre-fund-reconciliation/excel-writer');
const { MAIL_HEADERS } = require('../../../src/main-process/duplicate-inbound-match/excel-writer');
const { BANK_STATEMENT_FIELDS } = require('../../../src/constants/bank-statement-fields');
const { GATEWAY_RECON_SIGNATURE } = require('../../../src/constants/table-signatures');
const { RESULT_TEMPLATE_FILE_SHA256 } = require('../../../src/backend/vcc-financial-op/result-template-contract');
const { loadFundTypeEnum } = require('../../../src/constants/fund-type-enum');
const { PRIMARY_ARCHIVE_SCOPES } = require('../../../src/main-process/archive-center/module-scope-registry');
const { BACKEND_RESET_MODULE_IDS } = require('../../../src/backend/database/retired-modules');

const service = createTemplateResourceService({ appRoot: ROOT, appVersion: '9.9.9' });
let listed = null;
async function listedResources() {
  if (!listed) listed = await service.list();
  return listed;
}
async function resourceById(id) {
  const result = await service.get(id);
  assert.equal(result.status, 'success', id);
  return result.resource;
}
const sheetNamed = (resource, name) => resource.sheets.find((sheet) => sheet.name === name);

function workbookFilesUnder(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return workbookFilesUnder(full);
    return /\.xlsx?$/i.test(entry.name) && !entry.name.startsWith('.~') ? [full] : [];
  });
}

test('清单覆盖全部随包 Excel，且只纳管或明确未纳入一次；共用同一文件的资源以显示名区分用途', () => {
  const packaged = [
    ...workbookFilesUnder(path.join(ROOT, 'assets')),
    path.join(ROOT, 'COMMON枚举.xlsx')
  ].map((file) => path.relative(ROOT, file).split(path.sep).join('/')).sort();
  const declared = [...new Set(TEMPLATE_RESOURCES.map((item) => item.path)), ...EXCLUDED_TEMPLATE_FILES.map((item) => item.path)].sort();
  assert.deepEqual(declared, packaged);
  assert.equal(new Set(TEMPLATE_RESOURCES.map((item) => item.id)).size, TEMPLATE_RESOURCES.length);
  // v3.2.30：恢复「业务OP账单」（业务OP校验的导入结构参考），37 → 38。
  // v3.2.32：平盘 9 个旧专用模板换成重做用的 10 个新模板，38 → 39。
  // v3.2.33：新增线下调拨单（由程序生成，仅供查看），39 → 40。
  // v3.2.34：平盘订单销账处理新增差错中心导出全量表、平盘渠道分工表，40 → 42。
  assert.equal(TEMPLATE_RESOURCES.length, 42);
  // 银行对账单随包文件：重复入账匹配输出样式与导入识别结构（D18），各自独立版本。
  const shared = TEMPLATE_RESOURCES.filter((item) => TEMPLATE_RESOURCES.some((other) => other !== item && other.path === item.path));
  assert.deepEqual(shared.map((item) => item.id).sort(), ['bank-statement', 'bank-statement-input']);
  assert.equal(shared.filter((item) => !item.displayName).length, 1, '共用文件的资源至多一个沿用文件名');
});

test('清单的类型、读取方式与使用模块均为已知取值', () => {
  // v3.2.26：平盘后端清空后不在存档范围内，但仍是有效主模块，其模板资源保留（D5）。
  // v3.2.30：业务OP校验不接存档中心，同样按主模块清单认定。
  const moduleIds = new Set([
    ...PRIMARY_ARCHIVE_SCOPES.map((scope) => scope.id), ...BACKEND_RESET_MODULE_IDS, ...SETTINGS_CONSUMER_IDS,
    ...require('../../../src/backend/database/settings-repository').ALL_MODULE_IDS
  ]);
  const ids = new Set(TEMPLATE_RESOURCES.map((item) => item.id));
  for (const item of TEMPLATE_RESOURCES) {
    assert.ok(TYPE_ORDER.includes(item.type), item.id);
    assert.ok(READ_MODES.includes(item.readMode), item.id);
    assert.ok(item.bindings.length > 0, item.id);
    for (const binding of item.bindings) {
      assert.ok(moduleIds.has(binding.moduleId), `${item.id} → ${binding.moduleId}`);
      assert.ok(['runtime', 'cached', 'locked', 'none'].includes(binding.read), item.id);
    }
    if (!item.replace.allowed) assert.ok(item.replace.reason, `${item.id} 不可替换时需说明原因`);
    for (const linked of [item.twin, item.currentTemplate].filter(Boolean)) assert.ok(ids.has(linked), `${item.id} → ${linked}`);
  }
  for (const excluded of EXCLUDED_TEMPLATE_FILES) {
    for (const moduleId of excluded.modules) assert.ok(moduleIds.has(moduleId), `${excluded.path} → ${moduleId}`);
  }
});

test('运行时读取的输出模板，Sheet 与表头和各模块代码契约一致', async () => {
  const prefund = await resourceById('prefund-unbalanced');
  assert.deepEqual(
    prefund.sheets.map((sheet) => [sheet.name, sheet.headers]),
    TEMPLATE_SHEETS.map((sheet) => [sheet.name, [...sheet.headers]])
  );

  const mail = await resourceById('dup-recall-mail');
  assert.equal(mail.sheets.length, 1);
  assert.deepEqual(mail.sheets[0].headers, [...MAIL_HEADERS]);

  const bank = await resourceById('bank-statement');
  assert.deepEqual(sheetNamed(bank, '渠道对账单').headers, [...BANK_STATEMENT_FIELDS]);
});

test('缓存读取的枚举与网关表头和运行时加载口径一致', async () => {
  const fundType = await resourceById('fund-type-enum');
  assert.deepEqual(fundType.enumValues, loadFundTypeEnum(path.join(ROOT, 'assets', 'FundType枚举值.xlsx')));
  assert.ok(fundType.enumValues.length > 0);

  const gateway = await resourceById('gateway-recon');
  for (const header of GATEWAY_RECON_SIGNATURE.signatureHeaders) {
    assert.ok(gateway.sheets[0].headers.includes(header), header);
  }
});

test('VCC 结果模板与锁定哈希一致，且不受 dimension 声明截断表头', async () => {
  const locked = await resourceById('vcc-result-template');
  assert.equal(locked.current.sha256, RESULT_TEMPLATE_FILE_SHA256);

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path.join(ROOT, locked.path));
  const expected = [];
  workbook.worksheets[0].getRow(1).eachCell({ includeEmpty: true }, (cell, column) => {
    expected[column - 1] = String(cell.text || '').trim();
  });
  while (expected.length && !expected[expected.length - 1]) expected.pop();
  assert.ok(expected[0], 'ExcelJS 应读到 A1');
  assert.deepEqual(locked.sheets[0].headers, expected);
});

test('合并单元格覆盖的行计入内容行数', async () => {
  const reference = await resourceById('vcc-result-reference');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path.join(ROOT, reference.path));
  let rowsWithContent = 0;
  workbook.worksheets[0].eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber > 1 && row.values.some((value) => value !== null && value !== undefined && String(value.text ?? value).trim())) rowsWithContent += 1;
  });
  assert.equal(reference.sheets[0].dataRows, rowsWithContent);
  assert.ok(rowsWithContent > 10);
});

test('可替换范围固定为 19 个有导入契约的模板（含清结算银行账户表、银行账单处理 4 张链接表、VCC 财务OP 6 张原表、流水对账单、银行对账单与单据对账的导入识别结构）', () => {
  assert.deepEqual(TEMPLATE_RESOURCES.filter((item) => item.replace.allowed).map((item) => item.id).sort(), [
    'bank-statement', 'bank-statement-input', 'doc-recon-unbalanced', 'dup-recall-mail', 'flow-statement', 'fund-type-enum', 'fx-delivery', 'gateway-recon',
    'position-bank-accounts', 'prefund-unbalanced', 'refund-order',
    'transfer-order', 'vcc-channel', 'vcc-dispute', 'vcc-fee-fx', 'vcc-pending-calc', 'vcc-recharge-refund', 'vcc-removed-pending',
    'vcc-system-op'
  ]);
});

// v3.2.32：平盘重做用的 10 个模板按主面板三个入口分组，后端重做前「未启用」、不可替换；旧的平盘专用模板删除。
// v3.2.34：平盘订单销账处理启用其中 3 个并新增 2 个；v3.2.36：平盘资金性质校验再启用 5 个；v3.2.36：平盘对账数据匹配再启用 1 个
//   （见下方 POSITION_RECON_TEMPLATES），剩下 1 个仍未启用。
//   每个文件只有一张工作表，工作表名与文件名相同（用户 2026-12-17 要求，附件原来的名称如「1481185756244019202」「Sheet1」已改掉）。
const POSITION_REDO_TEMPLATES = Object.freeze([
  ['position-fx-channel-config', '换汇渠道配置', 'config', '配置/数据管理', 12]
]);

// 已启用的 11 个：导入按程序内置表头校验（结构参考）、销账表与订单修复表由程序生成，都不可替换。
const POSITION_RECON_TEMPLATES = Object.freeze([
  ['position-gateway-inbound', '网关原始入账订单', 'input', 'sample', '导入文件 · 平盘资金性质校验 · 导入结构参考', '仅作导入结构参考，替换不会生效', 41],
  ['position-gateway-outbound', '网关原始出账订单', 'input', 'sample', '导入文件 · 平盘资金性质校验 · 导入结构参考', '仅作导入结构参考，替换不会生效', 37],
  ['position-gateway-transfer', '网关原始调拨订单', 'input', 'sample', '导入文件 · 平盘资金性质校验 · 导入结构参考', '仅作导入结构参考，替换不会生效', 21],
  ['position-payout-full', '中台出金全量信息表', 'input', 'sample', '导入文件 · 平盘资金性质校验 · 导入结构参考', '仅作导入结构参考，替换不会生效', 32],
  ['position-fx-trade-statement', '平盘交易对账单', 'input', 'sample', '导入文件 · 平盘订单销账处理 · 导入结构参考', '仅作导入结构参考，替换不会生效', 31],
  ['position-bill-repair', '账单修复表', 'input', 'sample', '导入文件 · 平盘订单销账处理、平盘资金性质校验 · 导入结构参考', '仅作导入结构参考，替换不会生效', 27],
  ['position-error-center-full', '差错中心(平盘交易资金流)导出全量表', 'input', 'sample', '导入文件 · 平盘订单销账处理 · 导入结构参考', '仅作导入结构参考，替换不会生效', 24],
  ['position-order-writeoff', '平盘订单销账表', 'output', 'generated', '导出文件 · 平盘订单销账处理 · 销账表列结构', '输出由程序生成，替换不会生效', 24],
  ['position-order-repair', '平盘订单修复表', 'output', 'generated', '导出文件 · 平盘对账数据匹配 · 修复表列结构', '输出由程序生成，替换不会生效', 15],
  ['position-fx-channel-mapping', '换汇渠道映射配置', 'config', 'sample', '配置/数据管理 · 平盘资金性质校验 · 导入结构参考', '仅作导入结构参考，替换不会生效', 14],
  ['position-channel-assignment', '平盘渠道分工表', 'config', 'sample', '配置/数据管理 · 渠道分工 · 导入结构参考', '仅作导入结构参考，替换不会生效', 7]
]);

test('平盘模板：1 个未启用、11 个已启用，都不可替换，表头取自随包文件；旧平盘专用模板不在清单中', async () => {
  // 平盘的使用方另有三个共用模板：清结算银行账户表（与账户管理共用）、银行对账单（导入识别结构）与 FundType 枚举值。
  const position = TEMPLATE_RESOURCES.filter((item) => item.bindings.some((binding) => binding.moduleId === 'position-reconciliation-process'));
  assert.deepEqual(position.map((item) => item.id).sort(),
    [...POSITION_REDO_TEMPLATES.map(([id]) => id), ...POSITION_RECON_TEMPLATES.map(([id]) => id), 'bank-statement-input', 'fund-type-enum', 'position-bank-accounts'].sort());
  for (const [id, name, type, readMode, use, reason, columns] of POSITION_RECON_TEMPLATES) {
    const definition = TEMPLATE_RESOURCES.find((item) => item.id === id);
    assert.deepEqual(
      { path: definition.path, type: definition.type, readMode: definition.readMode, replace: definition.replace, bindings: definition.bindings },
      { path: `assets/平盘对账数据处理/${name}.xlsx`, type, readMode, replace: { allowed: false, reason },
        bindings: [{ moduleId: 'position-reconciliation-process', use, read: 'none' }] },
      id
    );
    const resource = await resourceById(id);
    assert.deepEqual(resource.sheets.map((sheet) => [sheet.name, sheet.headers.length, sheet.dataRows]), [[name, columns, 0]], id);
  }
  for (const [id, name, type, entry, columns] of POSITION_REDO_TEMPLATES) {
    const definition = TEMPLATE_RESOURCES.find((item) => item.id === id);
    assert.deepEqual(
      { path: definition.path, type: definition.type, readMode: definition.readMode, replace: definition.replace, bindings: definition.bindings },
      {
        path: `assets/平盘对账数据处理/${name}.xlsx`, type, readMode: 'disabled',
        replace: { allowed: false, reason: '平盘对账数据处理重做中，后续版本启用' },
        bindings: [{ moduleId: 'position-reconciliation-process', use: `${entry} · 后续版本启用`, read: 'none' }]
      },
      id
    );
    const resource = await resourceById(id);
    assert.equal(resource.name, name, id);
    assert.deepEqual(resource.sheets.map((sheet) => [sheet.name, sheet.headers.length, sheet.dataRows]), [[name, columns, 0]], id);
    const workbook = XLSX.readFile(path.join(ROOT, definition.path));
    assert.deepEqual(workbook.SheetNames, [name], id);
    const [headers] = XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, defval: '' });
    assert.deepEqual(resource.sheets[0].headers, headers.map(String), id);
  }
  // 配置表分组：两个换汇渠道配置与平盘渠道分工表；旧的「链接表」分组随旧平盘派生链接表一并去掉。
  assert.deepEqual(TEMPLATE_RESOURCES.filter((item) => item.type === 'config').map((item) => item.id),
    ['position-fx-channel-config', 'position-fx-channel-mapping', 'position-channel-assignment']);
  assert.equal(TYPE_ORDER.includes('link'), false);
  const ids = new Set(TEMPLATE_RESOURCES.map((item) => item.id));
  for (const removed of [
    'position-bank', 'position-payment-full', 'position-gateway-raw-in', 'position-gateway-raw-out', 'position-transfer-orders',
    'position-payment-link', 'position-gateway-in-link', 'position-gateway-out-link', 'position-transfer-link'
  ]) assert.equal(ids.has(removed), false, removed);
  const transferOrder = TEMPLATE_RESOURCES.find((item) => item.id === 'transfer-order');
  assert.deepEqual({ twin: transferOrder.twin, twinNote: transferOrder.twinNote }, { twin: null, twinNote: null });
});

test('未接入版本存储时只开放另存为：导入与版本操作关闭并给出原因', async () => {
  const { status, resources, excluded } = await listedResources();
  assert.equal(status, 'success');
  assert.equal(resources.length, TEMPLATE_RESOURCES.length);
  assert.deepEqual(excluded.map((item) => item.fileName), ['COMMON枚举.xlsx', '余额账单模版.xlsx', '币种映射表.xlsx']);
  for (const resource of resources) {
    const definition = TEMPLATE_RESOURCES.find((item) => item.id === resource.id);
    assert.equal(resource.readError, '', resource.id);
    assert.deepEqual(resource.capabilities, {
      saveAs: true,
      importVersion: false,
      importReason: definition.replace.allowed ? '版本存储不可用' : definition.replace.reason,
      setCurrent: false,
      deleteVersion: false,
      restoreDefault: false
    });
    assert.deepEqual(
      { id: resource.current.id, source: resource.current.source, current: resource.current.current, appVersion: resource.current.appVersion },
      { id: 'v1', source: 'builtin', current: true, appVersion: '9.9.9' }
    );
  }
});

test('详情返回内置版本摘要；未知资源与未知版本被拒绝', async () => {
  const detail = await resourceById('dup-recall-mail');
  const bytes = fs.readFileSync(path.join(ROOT, 'assets', '重复入金召回邮件模板.xlsx'));
  assert.equal(detail.current.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
  assert.equal(detail.current.size, bytes.length);
  assert.deepEqual(detail.versions.map((version) => version.id), ['v1']);
  assert.deepEqual(detail.tasks, []);

  assert.deepEqual(await service.get('missing'), { status: 'failed', message: '模板不存在' });
  assert.deepEqual(service.resolveVersion({ resourceId: 'dup-recall-mail', versionId: 'v2' }), { status: 'failed', message: '版本不存在' });
});

test('文件缺失时保留清单项，标记读取失败并关闭另存为', async () => {
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'template-resources-empty-'));
  try {
    const missing = createTemplateResourceService({ appRoot: emptyRoot });
    const result = await missing.get('fund-type-enum');
    assert.equal(result.status, 'success');
    assert.equal(result.resource.readError, '文件不存在或无法访问');
    assert.equal(result.resource.capabilities.saveAs, false);
    assert.deepEqual(result.resource.sheets, []);
  } finally {
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test('解析结果按文件签名复用，文件变化后重新读取', async () => {
  let reads = 0;
  let mtimeMs = 1;
  const counted = createTemplateResourceService({
    appRoot: ROOT,
    stat: async (filePath) => ({ ...(await fs.promises.stat(filePath)), mtimeMs }),
    readFile: async (filePath) => {
      reads += 1;
      return fs.promises.readFile(filePath);
    }
  });
  await counted.get('fund-type-enum');
  await counted.get('fund-type-enum');
  assert.equal(reads, 1);
  mtimeMs = 2;
  await counted.get('fund-type-enum');
  assert.equal(reads, 2);
});

test('读取失败不缓存：文件签名不变，恢复可读后重新读取', async () => {
  let reads = 0;
  const flaky = createTemplateResourceService({
    appRoot: ROOT,
    stat: async (filePath) => ({ ...(await fs.promises.stat(filePath)), mtimeMs: 1 }),
    readFile: async (filePath) => {
      reads += 1;
      if (reads === 1) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return fs.promises.readFile(filePath);
    }
  });
  const failed = (await flaky.get('fund-type-enum')).resource;
  assert.equal(failed.readError, '文件读取失败：EBUSY: resource busy or locked');
  assert.equal(failed.capabilities.saveAs, false);

  const recovered = (await flaky.get('fund-type-enum')).resource;
  assert.equal(recovered.readError, '');
  assert.equal(recovered.capabilities.saveAs, true);
  assert.ok(recovered.enumValues.length > 0);
  await flaky.get('fund-type-enum');
  assert.equal(reads, 2, '恢复后的成功结果仍按签名复用');
});
