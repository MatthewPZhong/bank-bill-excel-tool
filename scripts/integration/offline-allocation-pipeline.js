// 线下调拨单制作 集成验证（真实 AppDatabase 完整启动迁移 + 真实 xlsx / csv 读写）
//   覆盖：首次启动建表且迁移可重复执行；从账单建模板、设映射与账户映射；两种表头的账单（xlsx 与 csv）一次导入合成一份；
//         导出文件与 assets/线下调拨单.xlsx 的表头逐列一致，回读后行数、金额合计、账号前导零与日期文本守恒；
//         有一份账单不合格时整批不入库，csv 的引号没有关闭、金额里的逗号没加引号（混入省略了空列的正常短行也一样）、金额列里是日期格的
//         同样拦下，行末多写逗号与省略空列的行混在一起、没有被拆开的数字照常读；日期列存成原生日期的照常读；
//         同一文件再次导入替换上次的行；模板配置导出后导入另一台电脑可直接使用，账号被改成数字或编码损坏的不导入；
//         从 v3.2.33 的库升级：补建调拨策略表，原有模板、映射与调拨单不变；一侧账户取调拨策略表时，导出文件的两侧账户与策略表逐行一致，
//         查不到的留空并提示，行数与金额不变；策略表随模板配置带到另一台电脑；
//         数据管理按日期查询与导出、原始账单逐字节另存、删除原始账单后对应的行归零；重启后数据保留、【导出文件】不可用；
//         账单末尾只有文字的打印说明行不生成调拨单并列在提示里，金额列写了文字的仍整批不入库；数据管理【删除】按日期与查询条件整批删除；
//         与网银账单的模板、账户映射互不影响；活动日志不出现账号与金额。
//
// 调拨单、模板、账户映射存主库 offline_allocation_* 表，原始账单整份存 {userData}/offline-allocation/source-files；数据全部合成。
// 用法：node scripts/integration/offline-allocation-pipeline.js

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const XLSX = require('xlsx');

const { AppDatabase } = require('../../src/backend/database');
const { loadCurrencyMappings } = require('../../src/backend/file-service');
const { FileValidationError } = require('../../src/backend/file-service/common');
const { extractHeaders, readRowsWithMetadata } = require('../../src/backend/file-service/readers');
const { OUTPUT_HEADERS } = require('../../src/backend/offline-allocation/definitions');
const { createOfflineAllocationService } = require('../../src/main-process/offline-allocation/service');

const root = path.join(__dirname, '../..');
const TABLES = [
  'offline_allocation_account_mappings',
  'offline_allocation_mappings',
  'offline_allocation_rows',
  'offline_allocation_source_files',
  'offline_allocation_state',
  'offline_allocation_strategies',
  'offline_allocation_templates'
];
const SCB = [
  ['Booking Date', 'Transaction Reference', 'Our Account', 'Counterparty Account', 'Currency', 'Amount', 'Narrative'],
  ['18/12/2026', '000000000000000101', '0012345678', '0098765432', 'USD', '1,250,000.00', 'FUNDING TRANSFER TT0001'],
  ['17/12/2026', '000000000000000102', '0012345678', '0011112222', 'USD', '98,000.55', 'FUNDING TRANSFER TT0002'],
  ['18/12/2026', '000000000000000103', '0012345678', '', 'USD', '35.00', 'CHARGES']
];
const BNP_CSV = [
  'Value date,Bank reference,Account number,Beneficiary,CCY,Debit amount',
  '2026-12-18,BNP0001,400515999001,0012345678,EUR,500000.10',
  '2026-12-18,BNP0002,400515999001,700200,EUR,12.5'
];
const PAYMENT = (value) => ({ field: 'payment_method', mode: 'option', sources: [], value });
const column = (field, source) => ({ field, mode: 'column', sources: [source], value: '' });
const fixed = (field, value) => ({ field, mode: 'fixed', sources: [], value });
const SCB_MAPPINGS = [
  PAYMENT('线下'), column('channel_serial_no', 'Transaction Reference'), column('trade_time', 'Booking Date'),
  column('payer_account', 'Our Account'), column('payee_account', 'Counterparty Account'), column('payment_amount', 'Amount'),
  column('payment_currency', 'Currency'), column('receipt_amount', 'Amount'), column('receipt_currency', 'Currency'),
  fixed('clearing_mode', 'RTGS'), column('remark', 'Narrative'), column('business_date', 'Booking Date'), fixed('is_pobo', '否')
];
const BNP_MAPPINGS = [
  PAYMENT('线上'), column('channel_serial_no', 'Bank reference'), column('trade_time', 'Value date'),
  column('payer_account', 'Account number'), column('payee_account', 'Beneficiary'), column('payment_amount', 'Debit amount'),
  column('payment_currency', 'CCY'), column('receipt_amount', 'Debit amount'), column('receipt_currency', 'CCY')
];
const PAYMENT_AMOUNT = OUTPUT_HEADERS.indexOf('付款金额');
const RECEIPT_AMOUNT = OUTPUT_HEADERS.indexOf('收款金额');
const cents = (value) => Math.round(Number(String(value).replaceAll(',', '')) * 100);
const sumCents = (rows, index) => rows.reduce((total, row) => total + cents(row[index]), 0);

// 与 src/main.js matchFileToTemplate 同一口径：逐个模板试读，多个匹配时取有效表头最多的。
function matchTemplates(filePath, templates) {
  const matches = templates.filter((template) => {
    try {
      readRowsWithMetadata(filePath, template.headers, { onlyTargetSheet: true, exactIsoDates: true });
      return true;
    } catch (error) {
      if (error instanceof FileValidationError && error.message.includes('表头')) return false;
      throw error;
    }
  });
  const size = (template) => template.headers.filter(Boolean).length;
  const largest = Math.max(0, ...matches.map(size));
  return matches.filter((template) => size(template) === largest);
}

async function readSheet(filePath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const sheet = workbook.worksheets[0];
  const rows = [];
  for (let rowNumber = 1; rowNumber <= sheet.rowCount; rowNumber += 1) {
    rows.push(OUTPUT_HEADERS.map((_header, index) => sheet.getRow(rowNumber).getCell(index + 1).value ?? ''));
  }
  return { name: sheet.name, columnCount: sheet.columnCount, header: rows[0], rows: rows.slice(1) };
}

async function run() {
  console.log('==== 线下调拨单制作 模板、导入、导出与数据管理 集成验证 ====');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'offline-allocation-pipeline-'));
  const files = path.join(temporary, 'files');
  const outputs = path.join(temporary, 'outputs');
  for (const directory of [files, outputs]) fs.mkdirSync(directory, { recursive: true });

  let clock = new Date(2026, 11, 18, 9, 0, 0);
  const logs = [];
  // 一台电脑 = 一个 userData 目录；restart 相当于关闭软件再打开。
  const createMachine = (name) => {
    const userData = path.join(temporary, name);
    fs.mkdirSync(userData, { recursive: true });
    const machine = { userData };
    machine.restart = () => {
      if (machine.database) machine.database.close();
      machine.database = new AppDatabase(path.join(userData, 'tool-data.sqlite'));
      machine.database.init();
      machine.service = createOfflineAllocationService({
        userDataRoot: userData,
        store: machine.database.getOfflineAllocationStore(),
        matchTemplates,
        extractTemplateHeaders: (filePath) => extractHeaders(filePath, { exactIsoDates: true }),
        loadCurrencyMappings: () => loadCurrencyMappings(path.join(root, 'assets/币种映射表.xlsx')),
        log: (entry) => logs.push(entry),
        now: () => clock
      });
    };
    machine.stored = () => fs.readdirSync(path.join(userData, 'offline-allocation', 'source-files'));
    machine.restart();
    return machine;
  };
  const main = createMachine('userData');
  const other = createMachine('other-userData');

  const xlsx = (name, rows) => {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
    const filePath = path.join(files, name);
    XLSX.writeFile(workbook, filePath);
    return filePath;
  };
  const csv = (name, lines) => {
    const filePath = path.join(files, name);
    fs.writeFileSync(filePath, `${lines.join('\r\n')}\r\n`, 'utf8');
    return filePath;
  };
  const output = (name) => path.join(outputs, name);
  const ok = (result) => {
    assert.equal(result.status, 'success', [result.message, ...(result.detailLines || [])].join('\n'));
    return result;
  };
  const createTemplate = ({ service }, name, filePath, mappings, dateFormat = 'auto') => {
    const prepared = ok(service.prepareTemplateImport({ filePath }));
    const { templateId } = ok(service.commitTemplateImport({ importToken: prepared.importToken, name }));
    ok(service.saveMappings({ templateId, mappings, rowFilter: { enabled: false, rules: [] }, dateFormat }));
    return templateId;
  };
  const importFiles = async ({ service }, filePaths) => {
    const prepared = ok(await service.prepareImport({ filePaths }));
    return { prepared, committed: ok(await service.commitImport({ importToken: prepared.importToken })) };
  };
  const countRows = (machine) => machine.service.listRows({ date: '', limit: 1, offset: 0 }).total;

  const scbPath = xlsx('SCB-SG 20261218.xlsx', SCB);
  const bnpPath = csv('BNP-FR.csv', BNP_CSV);
  const expectedCents = cents('1250000.00') + cents('98000.55') + cents('35.00') + cents('500000.10') + cents('12.5');
  let scbTemplateId = 0;
  const results = [];

  const cases = [
    ['首次启动七张表建好，重启后迁移重复执行不报错；空库【导出文件】不可用', async () => {
      const listTables = () => main.database.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'offline_allocation_%' ORDER BY name").all()
        .map((row) => row.name);
      assert.deepEqual(listTables(), TABLES);
      main.restart();
      assert.deepEqual(listTables(), TABLES);
      const state = ok(await main.service.getState());
      assert.equal(Boolean(state.lastBatch), false);
      assert.equal((await main.service.exportResult({ targetPath: output('none.xlsx') })).status, 'failed');
      assert.equal(fs.existsSync(output('none.xlsx')), false);
    }],
    ['从账单建模板并设映射：新模板的付款方式默认「线下」；没设映射的模板不能生成；不影响网银账单的模板与账户映射', async () => {
      const prepared = ok(main.service.prepareTemplateImport({ filePath: scbPath }));
      const created = ok(main.service.commitTemplateImport({ importToken: prepared.importToken, name: 'SCB-SG' }));
      scbTemplateId = created.templateId;
      const template = main.service.listTemplates().templates.find((item) => item.id === scbTemplateId);
      assert.deepEqual(template.headers, SCB[0]);
      const payment = template.mappings.find((item) => item.field === 'payment_method');
      assert.deepEqual([payment.mode, payment.value], ['option', '线下']);
      const unset = await main.service.prepareImport({ filePaths: [scbPath] });
      assert.equal(unset.status, 'failed');
      assert.match([unset.message, ...unset.detailLines].join('\n'), /还没有设置映射/);

      ok(main.service.saveMappings({ templateId: scbTemplateId, mappings: SCB_MAPPINGS, rowFilter: { enabled: false, rules: [] }, dateFormat: 'DMY' }));
      const bnpTemplateId = createTemplate(main, 'BNP-FR', bnpPath, BNP_MAPPINGS);
      ok(main.service.saveAccountMappings({ templateId: bnpTemplateId, accountMappings: [{ billAccount: '400515999001', officeAccount: 'MO-0007' }] }));
      assert.deepEqual(main.database.listTemplates(), [], '网银账单的模板列表不受影响');
      assert.deepEqual(main.database.listAccountMappings(), [], '网银账单的账户映射不受影响');
    }],
    ['xlsx 与 csv 两种表头一次导入合成一份；导出表头与调拨单模板逐列一致，行数、付款与收款合计、账号与日期守恒', async () => {
      const { prepared, committed } = await importFiles(main, [scbPath, bnpPath]);
      assert.deepEqual(prepared.files.map((file) => [file.fileName, file.templateName, file.rowCount]),
        [['SCB-SG 20261218.xlsx', 'SCB-SG', 3], ['BNP-FR.csv', 'BNP-FR', 2]]);
      assert.equal(committed.state.lastBatch.rowCount, 5);
      ok(await main.service.exportResult({ targetPath: output('batch.xlsx') }));
      const template = await readSheet(path.join(root, 'assets/线下调拨单.xlsx'));
      const exported = await readSheet(output('batch.xlsx'));
      assert.deepEqual([exported.name, exported.columnCount, exported.header], [template.name, 20, template.header]);
      assert.deepEqual(exported.header, [...OUTPUT_HEADERS]);
      assert.equal(exported.rows.length, 5);
      assert.deepEqual([sumCents(exported.rows, PAYMENT_AMOUNT), sumCents(exported.rows, RECEIPT_AMOUNT)], [expectedCents, expectedCents]);
      assert.ok(exported.rows.every((row) => typeof row[PAYMENT_AMOUNT] === 'number' && typeof row[RECEIPT_AMOUNT] === 'number'));
      // 选择顺序即行顺序；账号与流水号保留前导零，日期为文本，未命中账户映射的保留原值。
      assert.deepEqual(exported.rows.map((row) => row.slice(0, 5)), [
        ['线下', '000000000000000101', '2026-12-18', '0012345678', '0098765432'],
        ['线下', '000000000000000102', '2026-12-17', '0012345678', '0011112222'],
        ['线下', '000000000000000103', '2026-12-18', '0012345678', ''],
        ['线上', 'BNP0001', '2026-12-18', 'MO-0007', '0012345678'],
        ['线上', 'BNP0002', '2026-12-18', 'MO-0007', '700200']
      ]);
      assert.deepEqual(exported.rows[0].slice(5), [1250000, 'USD', 1250000, 'USD', 'RTGS', '', '', '', 'FUNDING TRANSFER TT0001', '', '', '2026-12-18', '', '否', '']);
    }],
    ['有一份账单的日期与金额不合格时整批不入库，列出文件与行号；已有数据不变', async () => {
      const bad = xlsx('SCB-SG bad.xlsx', [SCB[0], ['31/02/2026', '1', '0012345678', '2', 'USD', 'N/A', '']]);
      const rejected = await main.service.prepareImport({ filePaths: [xlsx('SCB-SG good.xlsx', [SCB[0], SCB[1]]), bad] });
      assert.equal(rejected.status, 'failed');
      const text = rejected.detailLines.join('\n');
      assert.match(text, /SCB-SG bad\.xlsx：第 2 行「交易时间」/);
      assert.match(text, /SCB-SG bad\.xlsx：第 2 行「付款金额」/);
      assert.equal(countRows(main), 5);
      assert.equal(main.stored().length, 2);
    }],
    ['csv 的引号没有关闭、或金额里的逗号没加引号多拆出一列：整批不入库，指出是哪份文件的第几行', async () => {
      for (const [line, reason] of [
        ['2026-12-18,"BNP0003,400515999001,700200,EUR,12.5', /第 3 行有引号没有关闭/],
        ['2026-12-18,BNP0003,400515999001,700200,EUR,1,250.00', /第 3 行「列数」比表头多 1 列/]
      ]) {
        const broken = path.join(files, 'BNP-HK broken.csv');
        fs.writeFileSync(broken, `\ufeff${[BNP_CSV[0], BNP_CSV[1], line, BNP_CSV[2]].join('\r\n')}\r\n`);
        const rejected = await main.service.prepareImport({ filePaths: [broken] });
        assert.equal(rejected.status, 'failed');
        const text = rejected.detailLines.join('\n');
        assert.match(text, reason);
        assert.ok(rejected.detailLines.some((item) => item.startsWith('BNP-HK broken.csv：')), text);
        assert.doesNotMatch(text, /[0-9a-f]{8}-[0-9a-f]{4}/, '不出现暂存文件的名字');
        assert.equal(countRows(main), 5);
      }
    }],
    ['csv 每一行的金额都被小数逗号拆开、备注又是空的（各行末尾都多一个空列）：整批不入库；加了引号的照常', async () => {
      const source = path.join(files, 'SCB-SG comma.csv');
      const write = (amounts) => fs.writeFileSync(source, `\ufeff${[SCB[0].join(','),
        ...amounts.map((amount, index) => `18/12/2026,${401 + index},0012345678,0098765432,USD,${amount},`)].join('\r\n')}\r\n`);
      write(['0,56', '0,10']);
      const rejected = await main.service.prepareImport({ filePaths: [source] });
      assert.equal(rejected.status, 'failed');
      const text = rejected.detailLines.join('\n');
      for (const rowNumber of [2, 3]) assert.ok(text.includes(`SCB-SG comma.csv：第 ${rowNumber} 行`), text);
      assert.equal(countRows(main), 5);
      // 混入一条省略了空备注的正常短行：被拆开的那一行照样拦下（release/v3.2.33 审查第 3 轮）。
      fs.writeFileSync(source, `\ufeff${[SCB[0].join(','), '18/12/2026,401,0012345678,0098765432,USD,1234,56,',
        '18/12/2026,402,0012345678,0098765432,USD,100'].join('\r\n')}\r\n`);
      const withShortRow = await main.service.prepareImport({ filePaths: [source] });
      assert.equal(withShortRow.status, 'failed');
      const shortText = withShortRow.detailLines.join('\n');
      assert.ok(shortText.includes('SCB-SG comma.csv：第 2 行') && !shortText.includes('第 3 行'), shortText);
      assert.equal(countRows(main), 5);
      write(['"1,250.56"', '0.10']);
      const prepared = ok(await main.service.prepareImport({ filePaths: [source] }));
      assert.equal(prepared.files[0].rowCount, 2);
      main.service.discardImport(prepared.importToken);
      // 一行末尾多写了逗号、另一行省略了空备注，没有被拆开的数字：照常读（release/v3.2.33 审查第 4 轮）。
      fs.writeFileSync(source, `\ufeff${[SCB[0].join(','), '18/12/2026,401,0012345678,0098765432,USD,100.00,x,',
        '18/12/2026,402,0012345678,0098765432,USD,200.00'].join('\r\n')}\r\n`);
      const mixed = ok(await main.service.prepareImport({ filePaths: [source] }));
      assert.equal(mixed.files[0].rowCount, 2);
      main.service.discardImport(mixed.importToken);
      assert.equal(countRows(main), 5);
    }],
    ['金额列里是日期格：整批不入库，指出单元格存的数；日期列存成原生日期的照常读', async () => {
      const sheet = XLSX.utils.aoa_to_sheet([SCB[0], ['', '000000000000000301', '0012345678', '0098765432', 'USD', '', '']]);
      const write = (name, amount) => {
        sheet.A2 = { t: 'd', v: new Date(Date.UTC(2026, 11, 18)), z: 'dd/mm/yyyy' };
        sheet.F2 = amount;
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
        XLSX.writeFile(workbook, path.join(files, name), { cellDates: true });
        return path.join(files, name);
      };
      // 1.12 被 Excel 当成日期存成 46357（2026-12-01）。
      const rejected = await main.service.prepareImport({ filePaths: [write('SCB-SG date.xlsx', { t: 'n', v: 46357, z: 'dd.mm.yyyy' })] });
      assert.equal(rejected.status, 'failed');
      assert.match(rejected.detailLines.join('\n'), /SCB-SG date\.xlsx：第 2 行「付款金额」.*46357.*日期或时间/);
      const prepared = ok(await main.service.prepareImport({ filePaths: [write('SCB-SG native.xlsx', { t: 'n', v: 1.12, z: '0.00' })] }));
      assert.deepEqual([prepared.files[0].rowCount, countRows(main)], [1, 5]);
      main.service.discardImport(prepared.importToken);
    }],
    ['改完映射后再次导入同一个文件：替换它上次生成的行，行数与合计不翻倍', async () => {
      ok(main.service.saveMappings({
        templateId: scbTemplateId,
        mappings: SCB_MAPPINGS.map((item) => (item.field === 'clearing_mode' ? fixed('clearing_mode', 'ACH') : item)),
        rowFilter: { enabled: false, rules: [] },
        dateFormat: 'DMY'
      }));
      const { prepared } = await importFiles(main, [scbPath]);
      assert.equal(prepared.replacing.length, 1);
      assert.equal(countRows(main), 5);
      ok(await main.service.exportData({ section: 'rows', date: '2026-12-18', targetPath: output('day.xlsx') }));
      const { rows } = await readSheet(output('day.xlsx'));
      assert.equal(rows.length, 5);
      assert.equal(sumCents(rows, PAYMENT_AMOUNT), expectedCents);
      assert.deepEqual(rows.map((row) => row[9]).filter(Boolean), ['ACH', 'ACH', 'ACH']);
    }],
    ['模板配置导出后在另一台电脑导入，映射与账户映射一并带过去，导入同一份账单得到相同的结果', async () => {
      ok(await main.service.exportTemplateFile({ targetPath: output('templates.json') }));
      const prepared = ok(await other.service.prepareTemplateFileImport({ filePath: output('templates.json') }));
      ok(other.service.commitTemplateFileImport({ importToken: prepared.importToken }));
      await importFiles(other, [scbPath, bnpPath]);
      ok(await other.service.exportResult({ targetPath: output('other.xlsx') }));
      const byKey = (rows) => rows.map((row) => JSON.stringify(row)).sort();
      assert.deepEqual(byKey((await readSheet(output('other.xlsx'))).rows), byKey((await readSheet(output('day.xlsx'))).rows));
    }],
    ['模板配置里的账号被别的软件改成数字、或编码已经损坏：不导入，现有模板不变', async () => {
      const bytes = fs.readFileSync(output('templates.json'));
      const before = JSON.stringify(other.service.listTemplates().templates);
      const broken = output('broken.json');
      for (const [content, reason] of [
        [bytes.toString('utf8').replace('"400515999001"', '400515999001'), /写成数字/],
        [Buffer.from(bytes.toString('latin1').replace('MO-0007', 'MO-\u00ff007'), 'latin1'), /编码不是 UTF-8/]
      ]) {
        assert.equal(bytes.equals(Buffer.from(content)), false);
        fs.writeFileSync(broken, content);
        const rejected = await other.service.prepareTemplateFileImport({ filePath: broken });
        assert.equal(rejected.status, 'failed');
        assert.match([rejected.message, ...(rejected.detailLines || [])].join('\n'), reason);
      }
      assert.equal(JSON.stringify(other.service.listTemplates().templates), before);
    }],
    ['从 v3.2.33 的库升级：重启后补建调拨策略表，原有模板、映射、账户映射与调拨单不变', async () => {
      const snapshot = () => JSON.stringify([main.service.listTemplates().templates, main.service.listRows({ date: '', limit: 100, offset: 0 }),
        main.service.listSourceFiles({ date: '', limit: 100, offset: 0 })]);
      const before = snapshot();
      // v3.2.33 的库与现在只差这一张表。
      main.database.db.exec('DROP TABLE offline_allocation_strategies');
      main.restart();
      assert.equal(snapshot(), before);
      assert.ok(main.service.listTemplates().templates.every((template) => template.allocationStrategies.length === 0));
    }],
    ['收款账户取调拨策略表：导出文件逐行等于策略表里（经账户映射换算后的）付款账户对应的账户；查不到的留空并提示，行数与金额不变', async () => {
      // 账单里没有对方账户，本方三个账户各对应一个。
      const headers = ['Booking Date', 'Transaction Reference', 'Our Account', 'Currency', 'Amount'];
      const bill = [headers, ['18/12/2026', 'T1', '0055 000001', 'USD', '1,000.10'], ['18/12/2026', 'T2', '0055000002', 'USD', '2,000.20'],
        ['18/12/2026', 'T3', '0055000003', 'USD', '3,000.30'], ['18/12/2026', 'T4', '0055000001', 'USD', '4,000.40']];
      const billPath = xlsx('CITI-HK.xlsx', bill);
      const mappings = [
        SCB_MAPPINGS.find((item) => item.field === 'payment_method'), column('channel_serial_no', 'Transaction Reference'), column('trade_time', 'Booking Date'),
        column('payer_account', 'Our Account'), { field: 'payee_account', mode: 'strategy', sources: [], value: '' }, column('payment_amount', 'Amount'),
        column('payment_currency', 'Currency'), column('receipt_amount', 'Amount'), column('receipt_currency', 'Currency')
      ];
      const templateId = createTemplate(main, 'CITI-HK', billPath, mappings, 'DMY');
      ok(main.service.saveAccountMappings({ templateId, accountMappings: [{ billAccount: '0055000001', officeAccount: 'MO-0001' }, { billAccount: '0055000002', officeAccount: '0066000002' }] }));
      const empty = await main.service.prepareImport({ filePaths: [billPath] });
      assert.equal(empty.status, 'failed');
      assert.match(empty.detailLines.join('\n'), /CITI-HK\.xlsx：.*调拨策略表还没有内容/);
      const strategies = [{ payerAccount: 'MO-0001', payeeAccount: '0077000000000000001' }, { payerAccount: '0066 000002', payeeAccount: '0077000000000000001' }];
      ok(main.service.saveAllocationStrategies({ templateId, allocationStrategies: strategies }));

      const expected = [['MO-0001', '0077000000000000001'], ['0066000002', '0077000000000000001'], ['0055000003', ''], ['MO-0001', '0077000000000000001']];
      const importAndExport = async (machine, name) => {
        const { prepared, committed } = await importFiles(machine, [billPath]);
        ok(await machine.service.exportResult({ targetPath: output(name) }));
        const { rows } = await readSheet(output(name));
        assert.deepEqual(rows.map((row) => row.slice(3, 5)), expected);
        assert.deepEqual([rows.length, sumCents(rows, PAYMENT_AMOUNT), sumCents(rows, RECEIPT_AMOUNT)], [4, 1000100, 1000100]);
        assert.ok(prepared.files[0].notices.some((line) => /「收款账户（卡号）」在调拨策略表里查不到对应的账户，留空（.*重新导入账单），1 行，涉及 1 个账户：0055000003（第 4 行）/.test(line)), prepared.files[0].notices.join('\n'));
        return committed;
      };
      await importAndExport(main, 'strategy.xlsx');

      ok(await main.service.exportTemplateFile({ targetPath: output('templates-v2.json') }));
      const prepared = ok(await other.service.prepareTemplateFileImport({ filePath: output('templates-v2.json') }));
      ok(other.service.commitTemplateFileImport({ importToken: prepared.importToken }));
      await importAndExport(other, 'strategy-other.xlsx');

      // 另一台已有同名模板、策略表也不是空的：再导一次整份换成文件里的，重新导入账单后写出新账户。
      const next = JSON.parse(fs.readFileSync(output('templates-v2.json'), 'utf8'));
      next.allocationTemplates.find((template) => template.name === 'CITI-HK').allocationStrategies = [{ payerAccount: 'MO-0001', payeeAccount: '0077000000000000009' }];
      fs.writeFileSync(output('templates-v2-next.json'), JSON.stringify(next));
      const replacing = ok(await other.service.prepareTemplateFileImport({ filePath: output('templates-v2-next.json') }));
      assert.deepEqual([replacing.replacedNames.includes('CITI-HK'), replacing.hasStrategies], [true, true]);
      ok(other.service.commitTemplateFileImport({ importToken: replacing.importToken }));
      await importFiles(other, [billPath]);
      ok(await other.service.exportResult({ targetPath: output('strategy-replaced.xlsx') }));
      assert.deepEqual((await readSheet(output('strategy-replaced.xlsx'))).rows.map((row) => row.slice(3, 5)),
        [['MO-0001', '0077000000000000009'], ['0066000002', ''], ['0055000003', ''], ['MO-0001', '0077000000000000009']]);

      // 清掉这份账单，后面的用例仍按原来的 5 行核对。
      const file = main.service.listSourceFiles({ date: '', limit: 10, offset: 0 }).files.find((item) => item.fileName === 'CITI-HK.xlsx');
      const { revision } = await main.service.getState();
      assert.equal(ok(await main.service.deleteSourceFile({ fileId: file.id, revision })).rowCount, 4);
      assert.equal(countRows(main), 5);
    }],
    ['重启后调拨单与原始账单都在，【导出文件】不可用；按日期查询只取当天；原始账单逐字节另存', async () => {
      main.restart();
      assert.equal(countRows(main), 5);
      assert.equal((await main.service.exportResult({ targetPath: output('after-restart.xlsx') })).status, 'failed');
      clock = new Date(2026, 11, 22, 9, 0, 0);
      const nextPath = xlsx('SCB-SG 20261222.xlsx', [SCB[0], ['22/12/2026', '000000000000000201', '0012345678', '0098765432', 'USD', '10.01', '']]);
      await importFiles(main, [nextPath]);
      assert.deepEqual([countRows(main), main.service.listRows({ date: '2026-12-22', limit: 10, offset: 0 }).total], [6, 1]);
      const listed = ok(main.service.listSourceFiles({ date: '', limit: 10, offset: 0 }));
      const scbFile = listed.files.find((file) => file.fileName === 'SCB-SG 20261218.xlsx');
      ok(await main.service.saveSourceFile({ fileId: scbFile.id, targetPath: output('copy.xlsx') }));
      assert.ok(fs.readFileSync(output('copy.xlsx')).equals(fs.readFileSync(scbPath)));
    }],
    ['删除原始账单：它生成的行与软件里存的文件一并删除，其余不受影响；全部删除后行数归零', async () => {
      const remaining = () => ok(main.service.listSourceFiles({ date: '', limit: 10, offset: 0 })).files;
      const scbFile = remaining().find((file) => file.fileName === 'SCB-SG 20261218.xlsx');
      const { revision } = await main.service.getState();
      assert.equal(ok(await main.service.deleteSourceFile({ fileId: scbFile.id, revision })).rowCount, 3);
      assert.deepEqual([countRows(main), main.stored().length], [3, 2]);
      for (const file of remaining()) {
        const state = await main.service.getState();
        ok(await main.service.deleteSourceFile({ fileId: file.id, revision: state.revision }));
      }
      assert.deepEqual([countRows(main), main.stored().length, remaining().length], [0, 0, 0]);
    }],
    ['账单末尾的打印说明（只有文字、落在日期列）：xlsx 与 csv 都照常生成，行数与金额不变，提示里列出行号；金额列也写着文字的整批不入库', async () => {
      const notes = [['You may have to adjust the print settings.'], ['Page 1 of 1', '', '', 'Printed on 22/12/2026 at 08:33:11']];
      const withNotes = xlsx('SCB-SG notes.xlsx', [...SCB, ...notes]);
      const csvNotes = csv('BNP-FR notes.csv', [...BNP_CSV, ...notes.map((row) => row.join(','))]);
      const { prepared, committed } = await importFiles(main, [withNotes, csvNotes]);
      assert.equal(committed.rowCount, 5);
      prepared.files.forEach((file) => assert.match(file.notices.join('\n'), /只有文字/, file.fileName));
      ok(await main.service.exportResult({ targetPath: output('notes.xlsx') }));
      const { rows } = await readSheet(output('notes.xlsx'));
      assert.deepEqual([rows.length, sumCents(rows, PAYMENT_AMOUNT), sumCents(rows, RECEIPT_AMOUNT)], [5, expectedCents, expectedCents]);

      const amountIndex = SCB[0].indexOf(SCB_MAPPINGS.find((item) => item.field === 'payment_amount').sources[0]);
      const textAmount = SCB[0].map((_header, index) => (index === 0 ? 'Date' : index === amountIndex ? 'Amount' : ''));
      const refused = await main.service.prepareImport({ filePaths: [xlsx('SCB-SG text.xlsx', [...SCB, textAmount])] });
      assert.equal(refused.status, 'failed');
      assert.equal(countRows(main), 5);
    }],
    ['数据管理【删除】：按日期与查询条件整批删除调拨单，原始账单保留、行数随之减少；条数或修订号对不上、缺条件时一行都不删；原始账单整批删除后存档清空，重启后仍是空的', async () => {
      const list = (method, options = {}) => ok(main.service[method]({ date: '', query: '', limit: 10, offset: 0, ...options }));
      const remove = (section, options = {}) => main.service.deleteData({ section, date: '', query: '', ...options });
      clock = new Date(2026, 11, 23, 9, 0, 0);
      await importFiles(main, [xlsx('SCB-SG 20261223.xlsx', [SCB[0], SCB[1]])]);
      const today = list('listRows', { date: '2026-12-23' });
      assert.deepEqual([today.total, countRows(main)], [1, 6]);
      for (const wrong of [{ expectedCount: 2, revision: today.revision }, { expectedCount: 1, revision: today.revision - 1 }, { expectedCount: 1, revision: today.revision, date: undefined }]) {
        assert.equal((await remove('rows', { date: '2026-12-23', ...wrong })).status, 'failed');
      }
      assert.equal(countRows(main), 6);

      const searched = list('listRows', { query: 'BNP-FR notes' });
      assert.equal(searched.total, 2);
      assert.equal(ok(await remove('rows', { query: 'BNP-FR notes', expectedCount: 2, revision: searched.revision })).rowCount, 2);
      assert.deepEqual(list('listSourceFiles').files.map((file) => [file.fileName, file.rowCount]).sort(),
        [['BNP-FR notes.csv', 0], ['SCB-SG 20261223.xlsx', 1], ['SCB-SG notes.xlsx', 3]]);
      const dated = list('listRows', { date: '2026-12-23' });
      assert.equal(ok(await remove('rows', { date: '2026-12-23', expectedCount: 1, revision: dated.revision })).rowCount, 1);
      assert.deepEqual([countRows(main), main.stored().length], [3, 3]);

      const files = list('listSourceFiles');
      assert.equal(files.rowTotal, 3);
      const removed = ok(await remove('files', { expectedCount: 3, revision: files.revision }));
      assert.deepEqual([removed.fileCount, removed.rowCount, removed.remainingFiles], [3, 3, 0]);
      main.restart();
      assert.deepEqual([countRows(main), main.stored().length, list('listSourceFiles').total], [0, 0, 0]);
    }],
    ['活动日志只记文件数与行数，不出现账号、金额与流水号', async () => {
      const text = JSON.stringify(logs);
      assert.ok(logs.length >= 6, `日志条数 ${logs.length}`);
      for (const secret of ['0012345678', '400515999001', 'MO-0007', 'MO-0001', '0055000003', '0077000000000000001', '1250000', '98000.55', 'BNP0001', '000000000000000101', 'BNP-FR notes']) {
        assert.equal(text.includes(secret), false, `日志不应包含 ${secret}`);
      }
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
    for (const machine of [main, other]) {
      try { machine.database.close(); } catch (_error) { /* 已关闭 */ }
    }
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
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
