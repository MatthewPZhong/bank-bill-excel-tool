// 设置 · 模板文件「银行账单处理链接表导入识别结构」集成验证（真实主库迁移 + 真实模板服务 + 真实识别与链接表仓储）
//   覆盖：网关对账单导入并启用新结构（按位置改名、删列、新增列）后，按新结构导出的文件经流式路径入库，
//         入库键为内置列名（新增列也入库）；内置结构的文件被拒并列出与当前版本的逐列差异；C3 下拉为入库后实际可用的列名；
//         外汇交割表（标题行 + 中间空列）启用新结构后经数组路径入库，空列不入对象、物理行号不变；
//         恢复默认后回到内置识别；版本文件被改动时该表导入中止并指向设置。
//
// 签名解析与读行对应按 main.js 的装配（resolveLinkedSignatures → currentInputStructure、projectLinkedRow）；
//   linked-table:import handler 是 IPC + 对话框绑定无法直接调用，本脚本镜像其流式 feed 与数组 zip
//   （与 v3.0.1-linked-gateway-upsert.js 同范式），识别、流式读取、仓储均调用真实实现。
// 用法：node scripts/integration/linked-input-template-version.js

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');

const { AppDatabase } = require('../../src/backend/database');
const linkedRepo = require('../../src/backend/database/linked-table-repository');
const readers = require('../../src/backend/file-service/readers');
const { readRowsWithMetadata } = readers;
const { normalizeCell } = require('../../src/backend/file-service/common');
const { ALL_TABLE_SIGNATURES, LINKED_IMPORT_SIGNATURES } = require('../../src/constants/table-signatures');
const ExcelJS = require('exceljs');
const { detectTableType } = require('../../src/main-process/table-type-detector');
const { streamLinkedRowsToInsert } = require('../../src/main-process/linked-table-stream-source');
const {
  linkedStructureMismatchLines,
  projectLinkedRow,
  resolveLinkedSignatures
} = require('../../src/main-process/linked-structure-signatures');
const { createTemplateResourceService } = require('../../src/main-process/template-resources/service');

const ROOT = path.resolve(__dirname, '..', '..');
const GATEWAY = LINKED_IMPORT_SIGNATURES.find((signature) => signature.tableKey === 'gateway-recon');
const FX = LINKED_IMPORT_SIGNATURES.find((signature) => signature.tableKey === 'fx-delivery');
const DISPATCH = LINKED_IMPORT_SIGNATURES.find((signature) => signature.tableKey === 'zhongtai-dispatch-order');
const REFUND = ALL_TABLE_SIGNATURES.find((signature) => signature.tableKey === 'zhongtai-refund-order');
const BANK_STATEMENT = ALL_TABLE_SIGNATURES.find((signature) => signature.tableKey === 'bank-statement');

async function writeExcelJsWorkbook(filePath, rows, sheetName = 'Sheet1') {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet(sheetName);
  rows.forEach((row) => sheet.addRow(row));
  await book.xlsx.writeFile(filePath);
  return filePath;
}
// 网关 V2：remark1 按位置改名为「备注1」，删除 bookdate，末尾新增「新增列」；必用列不动。
const GATEWAY_V2 = [
  ...GATEWAY.expectedHeaders.filter((header) => header !== 'bookdate').map((header) => (header === 'remark1' ? '备注1' : header)),
  '新增列'
];
// 外汇交割表 V2：「操作员」按位置改名为「经办人」，第 10 列空列保留。
const FX_V2 = FX.expectedHeaders.map((header) => (header === '操作员' ? '经办人' : header));

function writeWorkbook(filePath, sheets) {
  const workbook = XLSX.utils.book_new();
  for (const { name, aoa } of sheets) XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(aoa), name);
  XLSX.writeFile(workbook, filePath, { bookSST: true });
  return filePath;
}

function rowOf(headers, values) {
  return headers.map((header) => (header && values[header] !== undefined ? values[header] : ''));
}

// 镜像 main.js readLinkedRowsAsObjectsWithMeta（数组路径：定位「连续位置全等 expectedHeaders」的表头行后逐行 zip）。
function readRowsAsObjectsWithMeta(filePath, signature, sheetName) {
  const expected = signature.expectedHeaders;
  const result = readRowsWithMetadata(filePath, [], { sheetName });
  const rows = Array.isArray(result.rows) ? result.rows : [];
  const allRowNumbers = Array.isArray(result.rowNumbers) ? result.rowNumbers : [];
  let headerRowIdx = -1;
  let colOffset = -1;
  for (let ri = 0; ri < rows.length && headerRowIdx < 0; ri += 1) {
    const row = Array.isArray(rows[ri]) ? rows[ri] : [];
    for (let cs = 0; cs <= row.length - expected.length; cs += 1) {
      if (expected.every((header, i) => normalizeCell(header) === normalizeCell(row[cs + i]))) {
        headerRowIdx = ri;
        colOffset = cs;
        break;
      }
    }
  }
  if (headerRowIdx < 0) throw new Error('数组路径未定位到表头');
  const objects = [];
  const rowNumbers = [];
  for (let ri = headerRowIdx + 1; ri < rows.length; ri += 1) {
    const row = Array.isArray(rows[ri]) ? rows[ri] : [];
    const obj = {};
    expected.forEach((header, i) => {
      const name = normalizeCell(header);
      if (name !== '') obj[name] = normalizeCell(row[colOffset + i] === undefined ? '' : row[colOffset + i]);
    });
    objects.push(obj);
    rowNumbers.push(allRowNumbers[ri] ?? ri + 1);
  }
  return { objects, rowNumbers };
}

async function run() {
  console.log('==== 银行账单处理链接表导入识别结构 集成验证 ====');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-input-template-version-'));
  const userData = path.join(temporary, 'userData');
  const files = path.join(temporary, 'files');
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(files, { recursive: true });
  const database = new AppDatabase(path.join(userData, 'tool-data.sqlite'));
  database.init();
  const createTemplates = () => createTemplateResourceService({
    appRoot: ROOT, appVersion: 'integration', userDataRoot: userData, store: database
  });
  let templates = createTemplates();
  // 与 main.js resolveImportSignatures 相同的装配。
  const resolveSignatures = () => resolveLinkedSignatures(LINKED_IMPORT_SIGNATURES, (resourceId) => templates.currentInputStructure(resourceId));
  const importVersion = async (resourceId, filePath) => {
    templates.rememberPickedFile(filePath);
    const prepared = await templates.prepareImport({ resourceId, filePath });
    assert.equal(prepared.status, 'success', prepared.message);
    assert.notEqual(prepared.verdict, 'fail', JSON.stringify(prepared.checks));
    const committed = await templates.commitImport({ importToken: prepared.importToken, enable: true });
    assert.equal(committed.status, 'success', committed.message);
    return prepared;
  };
  // 镜像 handler 网关流式分支：transform = 按当前版本读出的行对应回内置列名。
  const streamGateway = (signature, filePath) => database.upsertLinkedGatewayBillStreaming(async (writeOne) => {
    const { matched } = await streamLinkedRowsToInsert(filePath, signature, writeOne, (row) => projectLinkedRow(signature, row));
    assert.ok(matched, '流内定位到网关表头');
  }, { sourceFileName: path.basename(filePath), legacySource: true });

  const gatewayData = writeWorkbook(path.join(files, '网关对账单-V2导出.xlsx'), [{ name: '1409155847565936642', aoa: [
    GATEWAY_V2,
    rowOf(GATEWAY_V2, { Billdate: '2026-10-20', Channel: 'PAY', merchantid: 'M001', ReconBillBizId: 'IT-B-1', reconciliationid: 'IT-R-1', amount: '100', 备注1: '改名列的值', 新增列: '新增列的值' }),
    rowOf(GATEWAY_V2, { Billdate: '2026-10-21', Channel: 'PAY', merchantid: 'M001', ReconBillBizId: 'IT-B-2', reconciliationid: 'IT-R-2', amount: '200' })
  ] }]);
  const gatewayBuiltinData = writeWorkbook(path.join(files, '网关对账单-内置结构.xlsx'), [{ name: 'Sheet1', aoa: [
    GATEWAY.expectedHeaders,
    rowOf(GATEWAY.expectedHeaders, { Billdate: '2026-10-22', ReconBillBizId: 'IT-B-3', amount: '300' })
  ] }]);
  const results = [];

  const cases = [
    ['网关对账单导入并启用新结构：预检展示按位置改名、导入后为空与新增列入库', async () => {
      const templateFile = writeWorkbook(path.join(files, '网关对账单-新结构.xlsx'), [{ name: 'Sheet1', aoa: [GATEWAY_V2] }]);
      const prepared = await importVersion('gateway-recon', templateFile);
      assert.equal(prepared.verdict, 'warn');
      const mapping = prepared.checks.find((check) => check.label === '列对应').detail;
      assert.match(mapping, /按位置视为改名：第 26 列「备注1」→「remark1」/);
      assert.match(mapping, /导入后为空：bookdate/);
      assert.match(mapping, /不导入：新增列/);
      assert.deepEqual(prepared.diff, { added: ['新增列'], removed: ['bookdate'] }, '取值为入库后的列名：改名列仍是 remark1');
    }],
    ['按新结构导出的文件经流式路径入库：入库键为内置列名，改名列取新列值，删除列为空，新增列也入库', async () => {
      const signatures = await resolveSignatures();
      const signature = signatures.find((item) => item.tableKey === 'gateway-recon');
      assert.equal(signature.versionLabel, 'V2');
      const detected = await detectTableType(gatewayData, signatures);
      assert.deepEqual([detected.status, detected.tableKey, detected.streamingEligible], ['matched', 'gateway-recon', true]);
      const written = await streamGateway(signature, gatewayData);
      assert.equal(written.rowCount, 2);
      const row = linkedRepo.readLinkedTableRows(database.db, 'gateway-bill').find((item) => item.ReconBillBizId === 'IT-B-1');
      assert.deepEqual(Object.keys(row), [...GATEWAY.expectedHeaders, '新增列']);
      assert.equal(row.remark1, '改名列的值');
      assert.equal(row.bookdate, '');
      assert.equal(row['新增列'], '新增列的值');
      assert.equal(Object.hasOwn(row, '备注1'), false);
    }],
    ['内置结构的文件在新结构下不识别：给出与当前版本 V2 的逐列差异与模板文件指引，不写入', async () => {
      const signatures = await resolveSignatures();
      const detected = await detectTableType(gatewayBuiltinData, signatures);
      assert.deepEqual([detected.status, detected.tableKey], ['structure-mismatch', 'gateway-recon']);
      const lines = linkedStructureMismatchLines(detected, signatures);
      assert.equal(lines[0], '最接近：网关对账单（当前版本 V2，31 列；文件 31 列）');
      assert.ok(lines.includes('第 26 列（Z）：应为「备注1」，实际为「remark1」'), lines.join('\n'));
      assert.ok(lines.includes('缺少列：备注1、新增列'), lines.join('\n'));
      assert.ok(lines.includes('多出列：remark1、bookdate'), lines.join('\n'));
      assert.equal(lines.at(-1), '如系统导出结构已变更，请在「设置 → 模板文件」导入新版本');
      assert.equal(linkedRepo.readLinkedTableRows(database.db, 'gateway-bill').length, 2);
    }],
    ['C3 网关字段下拉为入库后实际可用的列名（含新增列，改名列仍为内置名，不含导入后为空的列）', async () => {
      const current = await templates.currentRuntimeValues('gateway-recon');
      assert.equal(current.status, 'user');
      assert.ok(current.values.includes('新增列'));
      assert.ok(current.values.includes('remark1'));
      assert.equal(current.values.includes('备注1'), false);
      assert.equal(current.values.includes('bookdate'), false);
    }],
    ['外汇交割表（标题行 + 中间空列）启用新结构后经数组路径入库：空列不入对象，物理行号不变', async () => {
      const titled = (headers, rows) => [['外汇交割查询结果'], headers, ...rows];
      const templateFile = writeWorkbook(path.join(files, '外汇交割表-新结构.xlsx'), [{ name: 'Sheet1', aoa: titled(FX_V2, []) }]);
      const prepared = await importVersion('fx-delivery', templateFile);
      assert.equal(prepared.checks.find((check) => check.label === '表头').status, 'pass', '中间空列允许');
      const dataFile = writeWorkbook(path.join(files, '外汇交割表-V2导出.xlsx'), [{ name: 'Sheet1', aoa: titled(FX_V2, [
        rowOf(FX_V2, { 交易编号: '926100001', 交易日期: '2026-10-20', 到期日: '2026-10-22', 货币1金额: '100', 货币2金额: '720', 经办人: '张三' }),
        [],
        rowOf(FX_V2, { 交易编号: '926100002', 交易日期: '2026-10-21', 到期日: '2026-10-23', 货币1金额: '50', 货币2金额: '360' })
      ]) }]);
      const signatures = await resolveSignatures();
      const signature = signatures.find((item) => item.tableKey === 'fx-delivery');
      const detected = await detectTableType(dataFile, signatures);
      assert.deepEqual([detected.status, detected.tableKey], ['matched', 'fx-delivery']);
      const meta = readRowsAsObjectsWithMeta(dataFile, signature, detected.sheetName);
      const rows = meta.objects.map((row) => projectLinkedRow(signature, row));
      assert.deepEqual(meta.rowNumbers, [3, 5], '空行造成的物理行号断档保留（BOC 分组依赖）');
      assert.deepEqual(Object.keys(rows[0]), FX.expectedHeaders.filter(Boolean));
      assert.equal(rows[0]['操作员'], '张三');
      database.upsertLinkedFx(rows, { sourceFileName: path.basename(dataFile) });
      const stored = linkedRepo.readLinkedTableRows(database.db, 'fx-settlement');
      assert.deepEqual(stored.map((row) => [row['交易编号'], row['操作员']]), [['926100001', '张三'], ['926100002', '']]);
    }],
    // v3.2.22 B113（Codex 第二十轮 P2）：导入经流式读取的表，表头格还原了转义时不认作表头：ExcelJS 写出的字面「附加_x000A_编号」
    //   不是模板中含换行的「附加↵编号」列（还原后相同，认作该列会把另一列的值交给它）；含真实换行的表头照常识别
    ['调拨订单（流式入库）新结构含换行列名：字面 _x000A_ 写出的列名不识别、流式导入拒绝；真实换行照常识别', async () => {
      const headers = [...DISPATCH.expectedHeaders, '附加\n编号'];
      await importVersion('transfer-order', writeWorkbook(path.join(files, '调拨订单-换行列.xlsx'), [{ name: 'Sheet1', aoa: [headers] }]));
      const signatures = await resolveSignatures();
      const signature = signatures.find((item) => item.tableKey === 'zhongtai-dispatch-order');
      assert.equal(signature.structureExact, true);
      const literal = path.join(files, '调拨订单-字面转义列名.xlsx');
      const book = new ExcelJS.Workbook();
      const sheet = book.addWorksheet('Sheet1');
      sheet.addRow(headers.map((header) => (header === '附加\n编号' ? '附加_x000A_编号' : header)));
      sheet.addRow(headers.map((_header, index) => `V${index}`));
      await book.xlsx.writeFile(literal);
      const detected = await detectTableType(literal, signatures);
      assert.notEqual(detected.status, 'matched', '字面转义的列名不识别');
      await assert.rejects(streamLinkedRowsToInsert(literal, signature, () => {}, (row) => projectLinkedRow(signature, row)),
        /源文件第 1 行去掉首尾空白后与表头相同，但含无法确认原值的文本/);
      const real = writeWorkbook(path.join(files, '调拨订单-真实换行列名.xlsx'), [{ name: 'Sheet1', aoa: [headers, headers.map((_header, index) => `V${index}`)] }]);
      const realDetected = await detectTableType(real, signatures);
      assert.deepEqual([realDetected.status, realDetected.tableKey, realDetected.streamingEligible], ['matched', 'zhongtai-dispatch-order', true]);
      const inserted = [];
      const { matched } = await streamLinkedRowsToInsert(real, signature, (row) => inserted.push(row), (row) => projectLinkedRow(signature, row));
      assert.deepEqual([matched, inserted.length], [true, 1]);
    }],
    // v3.2.22 B113（Codex 第二十轮 P2）：退款订单导入按 SheetJS 读取、不经流式入库，单表 .xlsx 的类型识别按同一读法匹配表头：
    //   ExcelJS 写出的含回车列名（原始回车）预检通过、启用后同一结构照常识别，并按数组路径读出
    ['退款订单（数组读取）新结构含回车列名：预检通过，启用后同一结构照常识别并读出', async () => {
      const headers = [...REFUND.expectedHeaders, '新增\r\n列'];
      const writeExcelJs = async (name, rows) => {
        const filePath = path.join(files, name);
        const book = new ExcelJS.Workbook();
        const sheet = book.addWorksheet('Sheet1');
        rows.forEach((row) => sheet.addRow(row));
        await book.xlsx.writeFile(filePath);
        return filePath;
      };
      const prepared = await importVersion('refund-order', await writeExcelJs('退款订单-回车列.xlsx', [headers]));
      assert.ok(prepared.diff.added.includes('新增\r\n列'), JSON.stringify(prepared.diff));
      const dataFile = await writeExcelJs('退款订单-回车列导出.xlsx', [headers, headers.map((_header, index) => `R${index}`)]);
      const signatures = await resolveLinkedSignatures(ALL_TABLE_SIGNATURES, (resourceId) => templates.currentInputStructure(resourceId));
      const signature = signatures.find((item) => item.tableKey === 'zhongtai-refund-order');
      assert.equal(signature.structureExact, true);
      const detected = await detectTableType(dataFile, signatures);
      assert.deepEqual([detected.status, detected.tableKey], ['matched', 'zhongtai-refund-order']);
      const meta = readRowsAsObjectsWithMeta(dataFile, signature, detected.sheetName);
      assert.equal(meta.objects.length, 1);
      assert.equal(meta.objects[0]['新增\r\n列'], `R${headers.length - 1}`);
    }],
    // v3.2.22 B113（Codex 第二十一轮 P2、P3）：退款订单按 SheetJS 读取，表头含布尔值、超过流式头部读取列宽（256 列）时流式
    //   读法与之不同；预检通过、启用后同一文件照常识别（指纹接近时按 SheetJS 复核表头）。只改一列的文件给出的差异明细只报该列，
    //   不把按同一读法相同的含回车列名报成「无法确认原值的文本」
    ['退款订单新结构含布尔列名与 257 列：启用后同一文件照常识别；只改一列时差异明细只报该列', async () => {
      const extra = Array.from({ length: 257 - REFUND.expectedHeaders.length - 2 }, (_value, index) => `扩展${index + 1}`);
      const headers = [...REFUND.expectedHeaders, '渠道\r\n编号', ...extra, true];
      assert.equal(headers.length, 257);
      const templateFile = await writeExcelJsWorkbook(path.join(files, '退款订单-布尔与宽表.xlsx'), [headers]);
      await importVersion('refund-order', templateFile);
      const resolveAll = () => resolveLinkedSignatures(ALL_TABLE_SIGNATURES, (resourceId) => templates.currentInputStructure(resourceId));
      const dataFile = await writeExcelJsWorkbook(path.join(files, '退款订单-布尔与宽表导出.xlsx'),
        [headers, headers.map((_header, index) => `W${index}`)]);
      const detected = await detectTableType(dataFile, await resolveAll());
      assert.deepEqual([detected.status, detected.tableKey], ['matched', 'zhongtai-refund-order']);
      const renamed = await writeExcelJsWorkbook(path.join(files, '退款订单-改一列.xlsx'),
        [headers.map((header) => (header === '附言' ? '附言2' : header)), headers.map((_header, index) => `W${index}`)]);
      const signatures = await resolveAll();
      const mismatch = await detectTableType(renamed, signatures);
      assert.deepEqual([mismatch.status, mismatch.tableKey], ['structure-mismatch', 'zhongtai-refund-order']);
      const lines = linkedStructureMismatchLines(mismatch, signatures);
      assert.ok(lines.some((line) => line.includes('应为「附言」，实际为「附言2」')), lines.join('\n'));
      assert.equal(lines.some((line) => line.includes('渠道') || line.includes('无法确认原值')), false, lines.join('\n'));
    }],
    // v3.2.22 B113（Codex 第二十一轮 P1 ⚠️ 资金红线）：银行对账单的 BizId 不在模糊识别的指纹列中。ExcelJS 写出的字面
    //   「B_x0069_zId」在 SheetJS 读取时还原为「BizId」，精确匹配已排除该格，模糊识别不能再按指纹命中、把该列读作 BizId：
    //   按结构不一致返回，差异明细标出该列；普通表头照常识别
    ['银行对账单表头含还原后等于列名的转义：不按指纹识别，差异明细标出该列；普通表头照常识别', async () => {
      const values = BANK_STATEMENT.expectedHeaders.map((_header, index) => `S${index}`);
      const escapedHeaders = BANK_STATEMENT.expectedHeaders.map((header) => (header === 'BizId' ? 'B_x0069_zId' : header));
      const escaped = await writeExcelJsWorkbook(path.join(files, '渠道对账单-字面转义列名.xlsx'), [escapedHeaders, values], '渠道对账单');
      const detected = await detectTableType(escaped, ALL_TABLE_SIGNATURES);
      assert.deepEqual([detected.status, detected.tableKey, detected.reason], ['structure-mismatch', 'bank-statement', 'unverifiable-header']);
      const lines = linkedStructureMismatchLines(detected, ALL_TABLE_SIGNATURES);
      assert.ok(lines.some((line) => line.includes('应为「BizId」，实际为「（无法确认原值的文本）」')), lines.join('\n'));
      const plain = await writeExcelJsWorkbook(path.join(files, '渠道对账单-普通列名.xlsx'), [BANK_STATEMENT.expectedHeaders, values], '渠道对账单');
      const plainDetected = await detectTableType(plain, ALL_TABLE_SIGNATURES);
      assert.deepEqual([plainDetected.status, plainDetected.tableKey], ['matched', 'bank-statement']);
    }],
    // release/v3.2.24（Codex 审查第 1 轮 P1 ⚠️ 资金口径）：① 分段账单首段表头为字面「CustomerR_x0065_f」、后段为正常表头时，
    //   银行对账单读取按首个命中行（还原后的首段）取列，后段的正常表头不能证明首段可信；② 唯一工作表是 sheet2.xml（ExcelJS
    //   建两张表后删掉第一张）时按实际路径流式核对表头，不再回退 SheetJS 后放行
    ['分段账单首段表头含转义、唯一工作表为 sheet2.xml：都按无法确认表头返回；正常表头照常识别', async () => {
      const values = BANK_STATEMENT.expectedHeaders.map((_header, index) => `S${index}`);
      const escapedHeaders = BANK_STATEMENT.expectedHeaders.map((header) => (header === 'CustomerRef' ? 'CustomerR_x0065_f' : header));
      const segmented = await writeExcelJsWorkbook(path.join(files, '渠道对账单-分段首段转义.xlsx'),
        [escapedHeaders, values, BANK_STATEMENT.expectedHeaders, values], '渠道对账单');
      const segmentedDetected = await detectTableType(segmented, ALL_TABLE_SIGNATURES);
      assert.deepEqual([segmentedDetected.status, segmentedDetected.tableKey, segmentedDetected.reason],
        ['structure-mismatch', 'bank-statement', 'unverifiable-header']);
      const twoPlainSegments = await writeExcelJsWorkbook(path.join(files, '渠道对账单-分段正常.xlsx'),
        [BANK_STATEMENT.expectedHeaders, values, BANK_STATEMENT.expectedHeaders, values], '渠道对账单');
      assert.deepEqual((await detectTableType(twoPlainSegments, ALL_TABLE_SIGNATURES)).status, 'matched');

      const writeSecondSheetOnly = async (name, headers) => {
        const book = new ExcelJS.Workbook();
        book.addWorksheet('封面').addRow(['说明']);
        const sheet = book.addWorksheet('渠道对账单');
        [headers, values].forEach((row) => sheet.addRow(row));
        book.removeWorksheet(book.getWorksheet('封面').id);
        const filePath = path.join(files, name);
        await book.xlsx.writeFile(filePath);
        return filePath;
      };
      const onlySheet2 = await writeSecondSheetOnly('渠道对账单-sheet2-转义.xlsx', escapedHeaders);
      const meta = await readers.readXlsxSheetMetaLite(onlySheet2);
      assert.deepEqual(meta.worksheetEntryNames, ['xl/worksheets/sheet2.xml'], '前提：唯一工作表不叫 sheet1.xml');
      const sheet2Detected = await detectTableType(onlySheet2, ALL_TABLE_SIGNATURES);
      assert.deepEqual([sheet2Detected.status, sheet2Detected.tableKey, sheet2Detected.reason],
        ['structure-mismatch', 'bank-statement', 'unverifiable-header']);
      const plainSheet2File = await writeSecondSheetOnly('渠道对账单-sheet2-正常.xlsx', BANK_STATEMENT.expectedHeaders);
      const plainSheet2 = await detectTableType(plainSheet2File, ALL_TABLE_SIGNATURES);
      assert.deepEqual([plainSheet2.status, plainSheet2.tableKey], ['matched', 'bank-statement']);
      // Codex 审查第 2 轮 P1 ⚠️ 资金口径：同时落入金表的银行单，入金表流式入库读同一张 sheet2.xml——落库列含字面转义时整批拒绝
      //   （FileValidationError，批量导入据此不并入对账），正常文件照常读出
      const DEPOSIT = LINKED_IMPORT_SIGNATURES.find((signature) => signature.tableKey === 'bank-deposit');
      const depositValues = DEPOSIT.expectedHeaders.map((header, index) => (header === 'CustomerRef' ? 'REF_x000D_' : `D${index}`));
      const escapedDeposit = await writeSecondSheetOnly('入金表-sheet2-转义.xlsx', DEPOSIT.expectedHeaders);
      const depositBook = new ExcelJS.Workbook();
      await depositBook.xlsx.readFile(escapedDeposit);
      depositBook.worksheets[0].getRow(2).values = depositValues;
      await depositBook.xlsx.writeFile(escapedDeposit);
      assert.deepEqual((await readers.readXlsxSheetMetaLite(escapedDeposit)).worksheetEntryNames, ['xl/worksheets/sheet2.xml']);
      await assert.rejects(streamLinkedRowsToInsert(escapedDeposit, DEPOSIT, () => {}, (row) => row),
        (error) => error.name === 'FileValidationError' && /「CustomerRef」列含 Excel 文本转义/.test(error.message));
      const depositRows = [];
      const plainDeposit = await writeSecondSheetOnly('入金表-sheet2-正常.xlsx', DEPOSIT.expectedHeaders);
      const { matched: depositMatched } = await streamLinkedRowsToInsert(plainDeposit, DEPOSIT, (row) => depositRows.push(row), (row) => row);
      assert.deepEqual([depositMatched, depositRows.length], [true, 1]);
    }],
    ['重建服务（模拟重启）后启用状态保持；恢复默认后回到内置识别', async () => {
      templates = createTemplates();
      assert.equal((await resolveSignatures()).find((item) => item.tableKey === 'gateway-recon').versionLabel, 'V2');
      const restored = await templates.setCurrentVersion({ resourceId: 'gateway-recon', versionId: 'v1' });
      assert.equal(restored.status, 'success', restored.message);
      const signatures = await resolveSignatures();
      assert.equal(signatures.find((item) => item.tableKey === 'gateway-recon'), GATEWAY, '内置版本签名原样');
      const detected = await detectTableType(gatewayBuiltinData, signatures);
      assert.deepEqual([detected.status, detected.tableKey], ['matched', 'gateway-recon']);
    }],
    ['版本文件被改动时该表签名标记不可用并指向设置（调用方中止该表导入），其余表不受影响', async () => {
      const enabled = await templates.setCurrentVersion({ resourceId: 'gateway-recon', versionId: 'v2' });
      assert.equal(enabled.status, 'success', enabled.message);
      const versionFile = path.join(userData, 'template-resources', 'gateway-recon', 'v2.xlsx');
      const bytes = fs.readFileSync(versionFile);
      bytes[bytes.length - 1] ^= 0xff;
      fs.writeFileSync(versionFile, bytes);
      templates = createTemplates();
      const signatures = await resolveSignatures();
      const gateway = signatures.find((item) => item.tableKey === 'gateway-recon');
      assert.match(gateway.structureUnavailable, /当前版本 V2 不可用：版本文件已被修改（SHA-256 不一致）。请在 设置 → 模板文件 恢复默认或重新导入/);
      assert.equal(signatures.find((item) => item.tableKey === 'fx-delivery').versionLabel, 'V2');
    }]
  ];

  try {
    for (const [label, body] of cases) {
      try {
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
