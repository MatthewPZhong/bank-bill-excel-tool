'use strict';

// 设置 → 模板文件：输入原表（平盘链接原始表）的导入识别结构。导入预检、启用、恢复默认与当前结构读取，
// 使用真实随包模板、真实检查 Worker 与仓储；版本文件只写临时 userData。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const XLSX = require('xlsx');

const { createTemplateResourceService } = require('../../../src/main-process/template-resources/service');
const { INPUT_STRUCTURES } = require('../../../src/main-process/template-resources/input-structures');
const { TEMPLATE_RESOURCES } = require('../../../src/main-process/template-resources/catalog');
const {
  SOURCE_DEFINITIONS,
  SOURCE_REQUIRED_FIELDS,
  SOURCE_TYPES
} = require('../../../src/main-process/template-resources/position-structures');
const { createTemplateResourceStore } = require('../../helpers/template-resource-store');

const ROOT = path.join(__dirname, '..', '..', '..');
const INBOUND = SOURCE_DEFINITIONS[SOURCE_TYPES.GATEWAY_INBOUND].headers;
const RENAMED = INBOUND.map((header) => (header === 'fieldId' ? 'fileId' : header));
const checksOf = (prepared, group = 'file') => prepared.checks.filter((check) => check.group === group)
  .map((check) => [check.label, check.status]);

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'template-input-structures-'));
  const files = path.join(root, 'files');
  fs.mkdirSync(files, { recursive: true });
  const store = createTemplateResourceStore();
  const logs = [];
  const service = createTemplateResourceService({
    appRoot: ROOT,
    appVersion: '9.9.9',
    userDataRoot: path.join(root, 'userData'),
    store,
    log: (entry) => logs.push(entry)
  });
  t.after(() => {
    try { store.close(); } catch (_error) { /* 已关闭 */ }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    service,
    logs,
    versionFile: (resourceId, versionId) => path.join(root, 'userData', 'template-resources', resourceId, `${versionId}.xlsx`),
    write(name, sheets) {
      const workbook = XLSX.utils.book_new();
      for (const sheet of sheets) {
        XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([sheet.headers, ...(sheet.rows || [])]), sheet.name);
      }
      const filePath = path.join(files, name);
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

test('输入原表结构规格：已接入的资源可替换；平盘 5 张为单表，规格、必用列与内置表头一致', () => {
  const ids = Object.keys(INPUT_STRUCTURES).sort();
  assert.deepEqual(ids, [
    'bank-statement-input', 'doc-recon-unbalanced', 'flow-statement', 'fx-delivery', 'gateway-recon', 'position-bank-accounts', 'position-gateway-raw-in',
    'position-gateway-raw-out', 'position-payment-full', 'position-transfer-orders', 'refund-order',
    'transfer-order', 'vcc-channel', 'vcc-dispute', 'vcc-fee-fx', 'vcc-recharge-refund', 'vcc-removed-pending', 'vcc-system-op'
  ]);
  for (const id of ids) {
    const resource = TEMPLATE_RESOURCES.find((item) => item.id === id);
    assert.equal(resource.replace.allowed, true, id);
    assert.equal(resource.readMode, 'runtime', id);
  }
  for (const id of ids.filter((item) => item.startsWith('position-'))) {
    const spec = INPUT_STRUCTURES[id];
    assert.equal(spec.sheets.length, 1, id);
    assert.equal(spec.sheets[0].name, null, id);
    assert.deepEqual(spec.sheets[0].builtinHeaders(), [...SOURCE_DEFINITIONS[spec.moduleKey].headers], id);
    // 清结算银行账户表另需「银行/通道简称」：设置 → 账户管理按它筛选渠道（平盘自身读取的必用列不变）。
    const extra = id === 'position-bank-accounts' ? ['银行/通道简称'] : [];
    assert.deepEqual(spec.sheets[0].required(), [...SOURCE_REQUIRED_FIELDS[spec.moduleKey], ...extra], id);
  }
});

test('只改非必用列名：预检提示结构变化，启用后当前结构为新表头，恢复默认回到内置', async (t) => {
  const env = setup(t);
  const builtin = await env.service.currentInputStructure('position-gateway-raw-in');
  assert.deepEqual(builtin, { status: 'builtin', versionId: 'v1', label: 'V1', headers: [...INBOUND] });

  const file = env.write('网关原始入账订单-新结构.xlsx', [{ name: '账单明细', headers: RENAMED }]);
  const prepared = await prepare(env.service, 'position-gateway-raw-in', file);
  assert.equal(prepared.verdict, 'warn');
  assert.deepEqual(checksOf(prepared), [
    ['文件格式', 'pass'], ['Sheet 结构', 'pass'], ['表头', 'pass'], ['必用列', 'pass'],
    ['结构变化', 'warn'], ['与当前版本', 'info']
  ]);
  assert.match(prepared.checks.find((check) => check.label === '结构变化').detail, /增加 fileId；删除 fieldId/);
  assert.equal(prepared.checks.find((check) => check.label === '与当前版本').detail, '增加 1 列 · 删除 1 列');
  assert.deepEqual(checksOf(prepared, 'usage'), [['平盘对账数据处理', 'pass']]);
  assert.deepEqual(prepared.diff, { added: ['fileId'], removed: ['fieldId'] });

  const committed = await env.service.commitImport({ importToken: prepared.importToken, enable: true });
  assert.equal(committed.status, 'success', committed.message);
  const current = await env.service.currentInputStructure('position-gateway-raw-in');
  assert.deepEqual(current, { status: 'user', versionId: 'v2', label: 'V2', headers: RENAMED });
  assert.ok(env.logs.some((entry) => /使用用户版本 V2（导入识别结构）/.test(entry.message)));

  const restored = await env.service.setCurrentVersion({ resourceId: 'position-gateway-raw-in', versionId: 'v1' });
  assert.equal(restored.status, 'success');
  assert.equal((await env.service.currentInputStructure('position-gateway-raw-in')).status, 'builtin');
});

test('缺少必用列、空列或重复列名时预检不通过', async (t) => {
  const env = setup(t);
  const cases = [
    ['缺必用列.xlsx', INBOUND.filter((header) => header !== 'currency'), ['必用列', 'fail'], /缺少 currency/],
    ['空列.xlsx', [...INBOUND.slice(0, 3), '', ...INBOUND.slice(3)], ['表头', 'fail'], /第 4 列表头为空/],
    ['重复列.xlsx', [...INBOUND, 'bizId'], ['表头', 'fail'], /列名重复：bizId/]
  ];
  for (const [name, headers, expected, detail] of cases) {
    const prepared = await prepare(env.service, 'position-gateway-raw-in', env.write(name, [{ name: 'S', headers }]));
    assert.equal(prepared.verdict, 'fail', name);
    const check = prepared.checks.find((item) => item.label === expected[0] && item.status === expected[1]);
    assert.ok(check, `${name}：${JSON.stringify(prepared.checks)}`);
    assert.match(check.detail, detail, name);
  }
});

// v3.2.22 B60：表头控制字符只对 VCC 原表拒绝；其他输入原表（网关表头含换行很常见）照常通过表头检查
test('非 VCC 输入原表的表头含换行时表头检查照常通过', async (t) => {
  const env = setup(t);
  const headers = [...INBOUND, '备注\n说明'];
  const prepared = await prepare(env.service, 'position-gateway-raw-in', env.write('换行表头.xlsx', [{ name: 'S', headers }]));
  assert.deepEqual(prepared.checks.find((item) => item.label === '表头'), { group: 'file', label: '表头', status: 'pass', detail: `${headers.length} 列` });
});

test('多工作表与表头下的数据行给出提示；只读取第 1 个工作表', async (t) => {
  const env = setup(t);
  const file = env.write('带数据.xlsx', [
    { name: '账单明细', headers: RENAMED, rows: [RENAMED.map(() => 'x')] },
    { name: '说明', headers: ['备注'] }
  ]);
  const prepared = await prepare(env.service, 'position-gateway-raw-in', file);
  assert.equal(prepared.verdict, 'warn');
  assert.equal(prepared.checks.find((check) => check.label === 'Sheet 结构').status, 'warn');
  assert.match(prepared.checks.find((check) => check.label === '数据行').detail, /表头以下有 1 行内容/);
});

test('同组来源表结构相同时：导入预检与启用都拒绝，避免导入时无法区分', async (t) => {
  const env = setup(t);
  const shared = [
    ...SOURCE_REQUIRED_FIELDS[SOURCE_TYPES.GATEWAY_INBOUND],
    ...SOURCE_REQUIRED_FIELDS[SOURCE_TYPES.GATEWAY_OUTBOUND]
  ];
  const file = env.write('共用结构.xlsx', [{ name: 'S', headers: shared }]);

  // 入账先保存（出账仍为内置，不冲突），出账再导入并启用同一结构。
  const inbound = await prepare(env.service, 'position-gateway-raw-in', file);
  assert.notEqual(inbound.verdict, 'fail', JSON.stringify(inbound.checks));
  assert.equal((await env.service.commitImport({ importToken: inbound.importToken, enable: false })).status, 'success');
  const outbound = await prepare(env.service, 'position-gateway-raw-out', file);
  assert.notEqual(outbound.verdict, 'fail', JSON.stringify(outbound.checks));
  assert.equal((await env.service.commitImport({ importToken: outbound.importToken, enable: true })).status, 'success');

  const again = await prepare(env.service, 'position-gateway-raw-in', env.write('共用结构-2.xlsx', [{ name: 'T', headers: shared }]));
  assert.equal(again.verdict, 'fail');
  assert.match(again.checks.find((check) => check.label === '识别冲突').detail, /与「中台网关原始出账订单」当前结构相同/);

  const enabled = await env.service.setCurrentVersion({ resourceId: 'position-gateway-raw-in', versionId: 'v2' });
  assert.equal(enabled.status, 'failed');
  assert.match(enabled.message, /V2 不能启用：与「中台网关原始出账订单」当前结构相同/);
});

test('当前用户版本文件被改动时当前结构不可用，并提示到设置处理', async (t) => {
  const env = setup(t);
  const prepared = await prepare(env.service, 'position-gateway-raw-in', env.write('新结构.xlsx', [{ name: 'S', headers: RENAMED }]));
  assert.equal((await env.service.commitImport({ importToken: prepared.importToken, enable: true })).status, 'success');
  const versionFile = env.versionFile('position-gateway-raw-in', 'v2');
  const bytes = fs.readFileSync(versionFile);
  bytes[bytes.length - 1] ^= 0xff;
  fs.writeFileSync(versionFile, bytes);

  const current = await env.service.currentInputStructure('position-gateway-raw-in');
  assert.equal(current.status, 'unavailable');
  assert.equal(current.label, 'V2');
  assert.match(current.message, /模板「中台网关原始入账订单」当前版本 V2 不可用：版本文件已被修改（SHA-256 不一致）。请在 设置 → 模板文件 恢复默认或重新导入/);
});

// 把模板文件中某个表头单元格替换为指定 XML（富文本、布尔等 SheetJS 写不出的表示）。
async function patchHeaderCell(filePath, cellRef, cellXml) {
  const JSZip = require('jszip');
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  const entry = 'xl/worksheets/sheet1.xml';
  const xml = await zip.file(entry).async('string');
  const pattern = new RegExp(`<c r="${cellRef}"[^>]*?(?:/>|>[\\s\\S]*?</c>)`);
  const patched = pattern.test(xml)
    ? xml.replace(pattern, cellXml)
    : xml.replace(/(<row r="1"[^>]*>[\s\S]*?)(<\/row>)/, `$1${cellXml}$2`);
  zip.file(entry, patched);
  fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
  return filePath;
}

test('表头为富文本或布尔时，导入读出的列名与模板不同：预检按导入读取口径拒绝', async (t) => {
  const env = setup(t);
  const richText = await patchHeaderCell(
    env.write('富文本表头.xlsx', [{ name: '账单明细', headers: RENAMED }]),
    'T1',
    '<c r="T1" t="inlineStr"><is><r><t>file</t></r><r><rPr><b/></rPr><t>Id</t></r></is></c>'
  );
  const rich = await prepare(env.service, 'position-gateway-raw-in', richText);
  assert.equal(rich.verdict, 'fail');
  assert.match(rich.checks.find((check) => check.label === '表头读取').detail, /第 20 列「fileId」导入时读作「Id」/);

  const booleanHeader = await patchHeaderCell(
    env.write('布尔表头.xlsx', [{ name: '账单明细', headers: RENAMED }]),
    'AP1',
    '<c r="AP1" t="b"><v>1</v></c>'
  );
  const bool = await prepare(env.service, 'position-gateway-raw-in', booleanHeader);
  assert.equal(bool.verdict, 'fail');
  assert.match(bool.checks.find((check) => check.label === '表头读取').detail, /第 42 列「true」导入时读作「1」/i);
});

test('两份预检都通过后依次“导入并启用”：提交时复核同组结构，第二份被拒且当前版本不变', async (t) => {
  const env = setup(t);
  const shared = [
    ...SOURCE_REQUIRED_FIELDS[SOURCE_TYPES.GATEWAY_INBOUND],
    ...SOURCE_REQUIRED_FIELDS[SOURCE_TYPES.GATEWAY_OUTBOUND]
  ];
  const inbound = await prepare(env.service, 'position-gateway-raw-in', env.write('入账.xlsx', [{ name: 'S', headers: shared }]));
  const outbound = await prepare(env.service, 'position-gateway-raw-out', env.write('出账.xlsx', [{ name: 'S', headers: shared }]));
  assert.notEqual(inbound.verdict, 'fail');
  assert.notEqual(outbound.verdict, 'fail');

  assert.equal((await env.service.commitImport({ importToken: inbound.importToken, enable: true })).status, 'success');
  const second = await env.service.commitImport({ importToken: outbound.importToken, enable: true });
  assert.equal(second.status, 'failed');
  assert.match(second.message, /与「中台网关原始入账订单」当前结构相同/);
  assert.equal((await env.service.currentInputStructure('position-gateway-raw-out')).status, 'builtin');
  const { resource } = await env.service.get('position-gateway-raw-out');
  assert.deepEqual(resource.versions.map((version) => version.id), ['v1'], '被拒的提交不留下版本文件与记录');
});

// v3.2.22 B113（Codex 第十八轮 P2）：单表 .xlsx 的链接表导入走流式读取；多工作表文件导入时不走流式，读法照旧。
//   release/v3.2.24（Codex 审查第 2 轮）起唯一的工作表不在 sheet1.xml（ExcelJS 新建两张表、删掉第一张后保存）时，预检与流式导入
//   都读这张唯一的工作表
test('链接表预检：单表 .xlsx 的工作表不在 sheet1.xml 时读这张唯一的工作表，与流式导入一致', async (t) => {
  const ExcelJS = require('exceljs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-runtime-headers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const headers = INPUT_STRUCTURES['transfer-order'].sheets[0].builtinHeaders();
  const write = async (name, extraSheet) => {
    const book = new ExcelJS.Workbook();
    const scratch = book.addWorksheet('临时');
    scratch.addRow(headers);
    book.addWorksheet('Sheet1').addRow(headers);
    if (!extraSheet) book.removeWorksheet(scratch.id);
    const filePath = path.join(dir, name);
    await book.xlsx.writeFile(filePath);
    return filePath;
  };
  assert.deepEqual(await INPUT_STRUCTURES['transfer-order'].runtimeHeaders(await write('moved.xlsx', false)), [headers]);
  assert.deepEqual(await INPUT_STRUCTURES['transfer-order'].runtimeHeaders(await write('two-sheets.xlsx', true)), [headers],
    '多工作表文件：读法照旧');
});

// v3.2.22 B113（Codex 第十九轮 P2）：只在导入实际走流式读取时核对流式读法——退款订单导入按 SheetJS 读取，唯一的工作表不在
//   sheet1.xml 时照常通过；多工作表文件导入时不走流式，含原始回车的列名不按流式读法否决
test('链接表预检：不经流式入库的表与多工作表文件只按 SheetJS 读法核对', async (t) => {
  const ExcelJS = require('exceljs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-runtime-route-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = async (name, headers, { extraSheet = false, moved = false } = {}) => {
    const book = new ExcelJS.Workbook();
    const first = book.addWorksheet('Sheet1');
    first.addRow(headers);
    if (extraSheet) book.addWorksheet('其他').addRow(['说明']);
    if (moved) {
      const target = book.addWorksheet('Sheet2');
      target.addRow(headers);
      book.removeWorksheet(first.id);
    }
    const filePath = path.join(dir, name);
    await book.xlsx.writeFile(filePath);
    return filePath;
  };
  const refundHeaders = INPUT_STRUCTURES['refund-order'].sheets[0].builtinHeaders();
  assert.deepEqual(await INPUT_STRUCTURES['refund-order'].runtimeHeaders(await write('refund-moved.xlsx', refundHeaders, { moved: true })), [refundHeaders]);
  const gatewayHeaders = INPUT_STRUCTURES['gateway-recon'].sheets[0].builtinHeaders();
  const crlfHeaders = [...gatewayHeaders, '新增\r\n列'];
  const [multi] = await INPUT_STRUCTURES['gateway-recon'].runtimeHeaders(await write('gateway-multi.xlsx', crlfHeaders, { extraSheet: true }));
  assert.ok(!multi.some((header) => header.includes(' / ')), `多工作表文件只按 SheetJS 读法：${multi.slice(-1)}`);
  const [single] = await INPUT_STRUCTURES['gateway-recon'].runtimeHeaders(await write('gateway-single.xlsx', crlfHeaders));
  assert.ok(single.at(-1).includes(' / '), '对照：单表文件导入时走流式，含原始回车的列名标出两种读法');
});

// v3.2.22 B113（Codex 第二十轮 P2）：表类型识别按 linked-structure-signatures 的 streaming 选择匹配表头的读法，须与模板预检
//   （input-structures 的 streamingImport）一致：退款订单、外汇交割表不经流式读取
test('链接表的导入读法：识别签名与模板预检的 streaming 一致', () => {
  const { LINKED_STRUCTURE_RESOURCES } = require('../../../src/main-process/linked-structure-signatures');
  const pairs = Object.entries(LINKED_STRUCTURE_RESOURCES)
    .map(([tableKey, binding]) => [tableKey, binding.streaming, INPUT_STRUCTURES[binding.resourceId].streamingImport]);
  assert.deepEqual(pairs, [
    ['gateway-recon', true, true],
    ['zhongtai-dispatch-order', true, true],
    ['zhongtai-refund-order', false, false],
    ['fx-delivery', false, false]
  ]);
});
