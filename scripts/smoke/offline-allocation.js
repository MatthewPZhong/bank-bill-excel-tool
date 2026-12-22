// v3.2.33：线下调拨单制作 smoke
//   20 列表头合同、逐列取值口径与一条最短主链路（建模板 → 导入 → 导出），数据全部合成。
//   细分用例见 tests/unit/backend/offline-allocation/ 与 tests/unit/main-process/offline-allocation/。

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const XLSX = require('xlsx');

const { ensureOfflineAllocationSupport } = require('../../src/backend/database/migrations');
const { createOfflineAllocationStore } = require('../../src/backend/database/offline-allocation-repository');
const { loadCurrencyMappings } = require('../../src/backend/file-service');
const { extractHeaders } = require('../../src/backend/file-service/readers');
const { OUTPUT_HEADERS, defaultMappings } = require('../../src/backend/offline-allocation/definitions');
const { createOfflineAllocationService } = require('../../src/main-process/offline-allocation/service');

const ASSETS = path.join(__dirname, '../../assets');

async function runOfflineAllocationSmokeTests() {
  let count = 0;
  const check = (label, actual, expected) => {
    count += 1;
    assert.deepStrictEqual(actual, expected, `[offline-allocation] ${label}`);
  };

  // O1：输出表头与调拨单模板文件逐字一致，付款方式默认「线下」。
  const template = XLSX.readFile(path.join(ASSETS, '线下调拨单.xlsx'));
  const [templateHeader] = XLSX.utils.sheet_to_json(template.Sheets[template.SheetNames[0]], { header: 1 });
  check('O1.1 20 列表头', [...OUTPUT_HEADERS], templateHeader);
  check('O1.2 付款方式默认值', defaultMappings().find((item) => item.field === 'payment_method').value, '线下');

  // O2：最短主链路，迁移可重复执行。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offline-allocation-smoke-'));
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    ensureOfflineAllocationSupport(db);
    ensureOfflineAllocationSupport(db);
    const service = createOfflineAllocationService({
      userDataRoot: path.join(dir, 'userData'),
      store: createOfflineAllocationStore(() => db),
      matchTemplates: (_filePath, templates) => templates,
      extractTemplateHeaders: (filePath) => extractHeaders(filePath, { exactIsoDates: true }),
      loadCurrencyMappings: () => loadCurrencyMappings(path.join(ASSETS, '币种映射表.xlsx')),
      now: () => new Date(2026, 11, 18, 9, 0, 0)
    });
    const filePath = path.join(dir, 'UBS-SG.csv');
    fs.writeFileSync(filePath, [
      'Date,Reference,Payer,Payee,Amount,CCY',
      '2026-12-18,000101,0012345678,0098765432,"1,000.50",USD',
      '2026-12-18,000102,0012345678,0011112222,-35,USD'
    ].join('\r\n'), 'utf8');

    const prepared = service.prepareTemplateImport({ filePath });
    const { templateId } = service.commitTemplateImport({ importToken: prepared.importToken, name: 'UBS-SG' });
    const column = (field, source) => ({ field, mode: 'column', sources: [source], value: '' });
    check('O2.1 保存映射', service.saveMappings({
      templateId,
      rowFilter: { enabled: false, rules: [] },
      dateFormat: 'auto',
      mappings: [
        { field: 'payment_method', mode: 'option', sources: [], value: '线下' }, column('channel_serial_no', 'Reference'),
        column('trade_time', 'Date'), column('payer_account', 'Payer'), column('payee_account', 'Payee'),
        column('payment_amount', 'Amount'), column('payment_currency', 'CCY'), column('receipt_amount', 'Amount'), column('receipt_currency', 'CCY')
      ]
    }).status, 'success');
    service.saveAccountMappings({ templateId, accountMappings: [{ billAccount: '0012345678', officeAccount: 'MO-0001' }] });

    const pending = await service.prepareImport({ filePaths: [filePath] });
    check('O2.2 一行账单出一行，负数只提示', [pending.status, pending.rowCount, pending.files[0].notices.some((line) => line.includes('为负数'))], ['success', 2, true]);
    check('O2.3 生成', (await service.commitImport({ importToken: pending.importToken })).rowCount, 2);
    const targetPath = path.join(dir, service.resolveResultExport().defaultFileName);
    check('O2.4 默认文件名', path.basename(targetPath), '线下调拨单_20261218.xlsx');
    check('O2.5 导出', (await service.exportResult({ targetPath })).status, 'success');
    const output = XLSX.readFile(targetPath);
    const rows = XLSX.utils.sheet_to_json(output.Sheets[output.SheetNames[0]], { header: 1, defval: '' });
    check('O2.6 账号与流水号保留前导零、日期只到日、金额为数值', rows.slice(1).map((row) => row.slice(0, 9)), [
      ['线下', '000101', '2026-12-18', 'MO-0001', '0098765432', 1000.5, 'USD', 1000.5, 'USD'],
      ['线下', '000102', '2026-12-18', 'MO-0001', '0011112222', -35, 'USD', -35, 'USD']
    ]);
    check('O2.7 同一文件再次导入是替换', (await service.prepareImport({ filePaths: [filePath] })).replacing.length, 1);

    // O3：收款账户取调拨策略表，用账户映射换算后的付款账户查。
    const [{ mappings }] = service.listTemplates().templates;
    service.saveAllocationStrategies({ templateId, allocationStrategies: [{ payerAccount: 'MO-0001', payeeAccount: '0088' }] });
    check('O3.1 保存映射', service.saveMappings({
      templateId, rowFilter: { enabled: false, rules: [] }, dateFormat: 'auto',
      mappings: mappings.map((item) => (item.field === 'payee_account' ? { ...item, mode: 'strategy', sources: [] } : item))
    }).status, 'success');
    const strategyPending = await service.prepareImport({ filePaths: [filePath] });
    await service.commitImport({ importToken: strategyPending.importToken });
    check('O3.2 两侧账户与策略表一致', service.listRows({ date: '', limit: 10, offset: 0 }).rows.map((row) => row.values.slice(3, 5)),
      [['MO-0001', '0088'], ['MO-0001', '0088']]);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log(`[offline-allocation] ${count}/${count} smoke tests passed`);
}

module.exports = { runOfflineAllocationSmokeTests };
