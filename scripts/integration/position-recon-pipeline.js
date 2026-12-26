// 平盘订单销账处理 集成验证（真实 AppDatabase 完整启动迁移 + 真实 xlsx 读写 + 真实后台线程）
//   覆盖：首次启动建表且重启可重复迁移（含「平盘对账数据匹配」的目录表 position_match_*）；随包模板的表头可直接作为导入表头；四表导入与阶段推进；
//         通用配置与按换汇渠道的专属配置（关联ID 取订单号、自定义规则、日期差额边界）同时生效；
//         待确认表四个 sheet、销账表、匹配表用另一套读取器回读，逐格与独立写定的期望一致（只回填销账类型与关联ID，金额保持数值）；
//         回导调整（新增销账、取消销账）后确认；重启后批次仍在、未登记的数据文件与暂存目录被清理（不是本模块生成的文件保留）；
//         再次运行并确认得 v2、原批次保留；原始导入文件随批次保留、换表后仍能逐字节导出，删除批次后没人用的一并删除；主库只有目录行、不含订单数据；活动日志不含单号与金额。
//
// 目录表在主库 position_recon_*，输入表、运行结果与批次在 {userData}/run-data/position-recon/ 下各自的 SQLite 文件；全部数据为临时合成数据。
// 用法：node scripts/integration/position-recon-pipeline.js

'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const XLSX = require('xlsx');

const { AppDatabase } = require('../../src/backend/database');
const {
  WRITEOFF_HEADERS, STATEMENT_HEADERS, REPAIR_HEADERS, MATCHING_EXTRA_HEADERS, PENDING_AUX_HEADERS, INPUT_KINDS
} = require('../../src/backend/position-recon/definitions');
const { createPositionReconService, STAGES } = require('../../src/main-process/position-recon/service');

const ROOT = path.join(__dirname, '..', '..');
const TEMPLATE_DIR = path.join(ROOT, 'assets', '平盘对账数据处理');
const TABLES = ['position_recon_batches', 'position_recon_inputs', 'position_recon_original_refs', 'position_recon_runs', 'position_recon_versions'];

// 用 SheetJS 回读（与写出所用的 ExcelJS 不是同一套实现）。
function readBack(filePath) {
  const workbook = XLSX.readFile(filePath, { cellNF: true });
  return Object.fromEntries(workbook.SheetNames.map((name) => [name,
    XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, defval: null, raw: true })]));
}
const templateHeader = (fileName) => Object.values(readBack(path.join(TEMPLATE_DIR, fileName)))[0][0];
async function writeSheet(filePath, sheetName, headers, rows) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName);
  sheet.addRow(headers);
  for (const row of rows) sheet.addRow(row);
  await workbook.xlsx.writeFile(filePath);
  return filePath;
}
const byHeader = (headers, values) => headers.map((header) => values[header] ?? null);
// 按列名取一个 sheet 的若干列，每行一个数组。
const pick = (rows, ...headers) => rows.slice(1).map((row) => headers.map((header) => row[rows[0].indexOf(header)]));

// 全量表：JPM-US 用通用配置，CITI-SG 用专属配置，DBS-SG 不在所选分工内。
const source = (key, values) => byHeader(WRITEOFF_HEADERS, { 业务主键: key, 账单日期: '2026-12-01', 订单类型: '平盘交易单', 处理结果: '未处理', ...values });
const usdEur = { 卖出币种: 'USD', 卖出金额: 1000.1, 买入币种: 'EUR', 买入金额: 920.05 };
const eurUsd = { 卖出币种: 'EUR', 卖出金额: 920.05, 买入币种: 'USD', 买入金额: 1000.1 };
const usdSgd = (usd, sgd) => ({ 卖出币种: 'USD', 卖出金额: usd, 买入币种: 'SGD', 买入金额: sgd });
const sgdUsd = (usd, sgd) => ({ 卖出币种: 'SGD', 卖出金额: sgd, 买入币种: 'USD', 买入金额: usd });
const SOURCE_ROWS = [
  source('J1', { 换汇渠道: 'JPM-US', 订单号: 'OJ1', ...usdEur }),
  source('J2', { 换汇渠道: 'JPM-US', 订单号: 'OJ2', 关联原单号: 'OJ1', ...eurUsd }),                              // 与 J1：通用精准
  source('J3', { 换汇渠道: 'JPM-US', 订单号: 'OJ3', 订单类型: '渠道账单', ...usdSgd(50, 67) }),
  source('J4', { 换汇渠道: 'JPM-US', 订单号: 'OJ4', 订单类型: '渠道账单', 账单日期: '2026-12-02', ...sgdUsd(50, 67) }), // 与 J3：模糊
  source('J5', { 换汇渠道: 'JPM-US', 订单号: 'OJ5', ...usdSgd(50, 67) }),                                       // 金额同 J3 但订单类型不同：未命中
  source('J6', { 换汇渠道: 'JPM-US', 订单号: 'OJ6', 处理结果: '已处理', ...sgdUsd(50, 67) }),                       // 不参与，否则会与 J5 配对
  source('J7', { 换汇渠道: 'JPM-US', 订单号: 'OJ7', 订单类型: '手工调账', ...sgdUsd(50, 67) }),                     // 其他订单类型：不配对
  source('C1', { 换汇渠道: 'CITI-SG', 订单号: 'OC1', ...usdSgd(300, 402) }),
  source('C2', { 换汇渠道: 'CITI-SG', 订单号: 'OC2', 账单日期: '2026-12-10', ...sgdUsd(300, 402) }),              // C1 备注含 OC2：自定义规则
  source('C3', { 换汇渠道: 'CITI-SG', 订单号: 'OC3', ...usdSgd(80, 107.2) }),                                   // 与 C4 相差 4 天，超出边界：未命中
  source('C4', { 换汇渠道: 'CITI-SG', 订单号: 'OC4', 账单日期: '2026-12-05', ...sgdUsd(80, 107.2) }),
  source('C5', { 换汇渠道: 'CITI-SG', 订单号: 'OC5', 账单日期: '2026-12-04', ...usdSgd(80, 107.2) }),             // 与 C4 相差 1 天：模糊
  source('D1', { 换汇渠道: 'DBS-SG', 订单号: 'OD1', ...usdEur }),
  source('D2', { 换汇渠道: 'DBS-SG', 订单号: 'OD2', 关联原单号: 'OD1', ...eurUsd })
];
const statement = (values) => byHeader(STATEMENT_HEADERS, { 账单日期: '2026-12-01', ...values });
const STATEMENT_ROWS = [
  statement({ 换汇渠道: 'JPM-US', 业务订单号: 'OJ1', 备注: 'r-OJ1', 扩展信息: 'x-OJ1' }),
  statement({ 换汇渠道: 'JPM-US', 业务订单号: 'OJ1', 备注: '同单号第二行不带出' }),
  statement({ 换汇渠道: 'CITI-SG', 业务订单号: 'OC1', 备注: 'hedge OC2 ref' }),
  statement({ 换汇渠道: 'JPM-US', 业务订单号: 'OJ3' }),
  statement({ 换汇渠道: 'JPM-US', 业务订单号: 'ZZ9' }),
  statement({ 换汇渠道: 'JPM-US', 业务订单号: 'OJ6', BizId: 'J6' }),
  statement({ 换汇渠道: 'DBS-SG', 业务订单号: 'OD1' })
];
const defaultBackfill = { 平盘交易单: { writeoffType: '交易对冲', linkIdField: '业务主键' }, 渠道账单: { writeoffType: '资金关联销账', linkIdField: '业务主键' } };
const emptyPrecise = { featureValueMatchEnabled: false, featureValues: [], featureValueMatchRule: null, customRules: [] };
const CONFIG = {
  general: { backfill: defaultBackfill, precise: emptyPrecise, fuzzy: { dateTolerance: null } },
  channels: { 'CITI-SG': {
    backfill: { ...defaultBackfill, 平盘交易单: { writeoffType: '其他', linkIdField: '订单号' } },
    precise: { ...emptyPrecise, customRules: [{ conditions: [{ field: '备注', operator: '包含', otherField: '订单号' }] }] },
    fuzzy: { dateTolerance: 1 }
  } }
};

async function run() {
  console.log('==== 平盘订单销账处理 导入、运行、调整、确认与导出 集成验证 ====');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'position-recon-pipeline-'));
  const userData = path.join(temporary, 'userData');
  const files = path.join(temporary, 'files');
  for (const directory of [userData, files]) fs.mkdirSync(directory, { recursive: true });
  const dbPath = path.join(userData, 'tool-data.sqlite');
  const dataRoot = path.join(userData, 'run-data', 'position-recon');
  const file = (name) => path.join(files, name);
  const list = (name) => fs.readdirSync(path.join(dataRoot, name)).sort();

  const logs = [];
  let tick = 0;
  let database = new AppDatabase(dbPath);
  database.init();
  const makeService = () => createPositionReconService({ catalog: database.positionReconCatalogs().writeoff,
    settings: { get: (key) => database.getSetting(key), set: (key, value) => database.setSetting(key, value) },
    userDataDir: userData, log: (entry) => logs.push(entry), now: () => new Date(2026, 11, 21, 9, 30, tick++) });
  let service = makeService();
  const restart = () => {
    database.close();
    database = new AppDatabase(dbPath);
    database.init();
    service = makeService();
  };
  const results = [];
  const inputs = {};
  let firstBatch = null;

  const cases = [
    ['首次启动建表，重启时迁移可重复执行', async () => {
      const names = (prefix) => database.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ORDER BY name`).all(`${prefix}%`).map((row) => row.name);
      const matchTables = TABLES.map((name) => name.replace('position_recon_', 'position_match_'));
      assert.deepEqual([names('position_recon_'), names('position_match_')], [TABLES, matchTables]);
      restart();
      assert.deepEqual([names('position_recon_'), names('position_match_')], [TABLES, matchTables]);
      // 「平盘对账数据匹配」的目录可用，且没有自己的输入表。
      const { match } = database.positionReconCatalogs();
      assert.deepEqual([match.listInputs(), match.getRun(), match.listBatches(), match.nextVersion('2026-12')], [[], null, [], 1]);
      assert.equal(service.getState().stage, STAGES.MISSING);
    }],
    ['随包模板的表头就是导入要求的表头；四张表导入后进入「选择渠道分工」', async () => {
      const headers = {
        source: templateHeader('差错中心(平盘交易资金流)导出全量表.xlsx'), statement: templateHeader('平盘交易对账单.xlsx'),
        repair: templateHeader('账单修复表.xlsx'), assignment: templateHeader('平盘渠道分工表.xlsx')
      };
      assert.deepEqual(headers.source, [...WRITEOFF_HEADERS]);
      assert.deepEqual(headers.source, templateHeader('平盘订单销账表.xlsx'), '全量表表头同平盘订单销账表');
      assert.deepEqual(headers.statement, [...STATEMENT_HEADERS]);
      assert.deepEqual(headers.repair, [...REPAIR_HEADERS]);
      inputs[INPUT_KINDS.ASSIGNMENT] = await writeSheet(file('分工.xlsx'), 'Sheet1', [...headers.assignment, '202609分工'], [
        [1, 'JPM-US', '系统', '易', null, 'Alex', 'Alex', 'Blake'], [2, 'CITI-SG', '系统', '中', null, 'Alex', 'Blake', 'Blake'],
        [3, 'DBS-SG', '人工', '难', null, 'Blake', 'Blake', 'Blake']]);
      inputs[INPUT_KINDS.REPAIR] = await writeSheet(file('修复.xlsx'), 'Sheet1', headers.repair, [byHeader(REPAIR_HEADERS, { 账单日期: '2026-12-01' })]);
      inputs[INPUT_KINDS.STATEMENT] = await writeSheet(file('对账单.xlsx'), 'Sheet1', headers.statement, STATEMENT_ROWS);
      inputs[INPUT_KINDS.SOURCE] = await writeSheet(file('全量表.xlsx'), 'Sheet1', headers.source, SOURCE_ROWS);
      for (const [kind, filePath] of Object.entries(inputs)) {
        const imported = await service.importFile({ kind, filePath });
        assert.equal(imported.status, 'success', imported.message);
      }
      const state = service.getState();
      assert.equal(state.stage, STAGES.ASSIGNMENT);
      assert.deepEqual(state.inputs.map((input) => [input.kind, input.rowCount]),
        [[INPUT_KINDS.ASSIGNMENT, 3], [INPUT_KINDS.REPAIR, 1], [INPUT_KINDS.STATEMENT, 7], [INPUT_KINDS.SOURCE, 14]]);
      assert.deepEqual([service.shared.read().assignment.hasMethod, service.shared.read().assignment.rows.map((row) => row.method)], [true, ['系统', '系统', '人工']]);
      assert.equal(list('inputs').length, 3, '分工表存主库，其余三张表各一个数据文件');
    }],
    ['表头不符或业务主键重复时整表不导入，原数据保留', async () => {
      const before = list('inputs');
      const wrong = await writeSheet(file('错表头.xlsx'), 'Sheet1', [...WRITEOFF_HEADERS.slice(0, 23), 'Value Date'], [SOURCE_ROWS[0]]);
      assert.equal((await service.importFile({ kind: INPUT_KINDS.SOURCE, filePath: wrong })).status, 'rejected');
      const duplicated = await writeSheet(file('重复主键.xlsx'), 'Sheet1', WRITEOFF_HEADERS, [SOURCE_ROWS[0], SOURCE_ROWS[0]]);
      const rejected = await service.importFile({ kind: INPUT_KINDS.SOURCE, filePath: duplicated });
      assert.equal(rejected.status, 'rejected');
      assert.match(rejected.errors[0].message, /业务主键「J1」与第 2 行重复/);
      assert.deepEqual(list('inputs'), before);
      assert.deepEqual(list('staging'), []);
      assert.equal(service.getState().inputs.find((input) => input.kind === INPUT_KINDS.SOURCE).rowCount, 14);
    }],
    ['选分工、设账期、保存通用与渠道专属配置后运行：两个渠道各按自己的配置命中', async () => {
      const assignment = await service.saveAssignment({ column: '现有分工', value: 'Alex' });
      assert.deepEqual(assignment.channels, ['JPM-US', 'CITI-SG']);
      assert.equal((await service.savePeriod({ period: '2026-12' })).status, 'success');
      const saved = await service.saveConfig({ config: CONFIG });
      assert.equal(saved.status, 'success', saved.message);
      const ran = await service.run();
      assert.equal(ran.status, 'success', ran.message);
      const stats = ran.run.stats;
      assert.deepEqual([stats.rows, stats.participated, stats.precise, stats.fuzzy, stats.missed], [12, 11, 4, 4, 3]);
      assert.deepEqual(stats.perChannel.map((item) => [item.channel, item.participated, item.precise, item.fuzzy, item.missed]),
        [['JPM-US', 6, 2, 2, 2], ['CITI-SG', 5, 2, 2, 1]]);
      assert.equal(service.getState().stage, STAGES.PENDING);
    }],
    ['待确认表四个 sheet：命中行只回填销账类型与关联ID，辅助列说明命中规则与带出的备注', async () => {
      assert.equal(service.resolveExport().mode, 'pending');
      const exported = await service.exportFile({ targetPath: file('待确认表.xlsx'), mode: 'pending' });
      assert.equal(exported.status, 'success', exported.message);
      const book = readBack(file('待确认表.xlsx'));
      assert.deepEqual(Object.keys(book), ['精准命中', '模糊命中', '未命中', '调整销账订单']);
      for (const name of ['精准命中', '模糊命中', '未命中']) assert.deepEqual(book[name][0], [...WRITEOFF_HEADERS, ...PENDING_AUX_HEADERS], name);
      assert.equal(book['调整销账订单'].length, 1);
      assert.deepEqual(book['调整销账订单'][0].slice(0, 30), [...WRITEOFF_HEADERS, ...Array(6).fill(null)]);
      assert.match(book['调整销账订单'][0][30], /^运行标识：[0-9a-f-]{36}$/);
      const columns = ['业务主键', '销账类型', '关联ID', '命中规则', '配对序号'];
      assert.deepEqual(pick(book['精准命中'], ...columns), [
        ['J1', '交易对冲', 'J1', '关联原单号', 1], ['J2', '交易对冲', 'J1', '关联原单号', 1],
        ['C1', '其他', 'OC1', '自定义规则', 3], ['C2', '其他', 'OC1', '自定义规则', 3]]);
      assert.deepEqual(pick(book['模糊命中'], ...columns), [
        ['J3', '资金关联销账', 'J3', '币种金额轧平', 2], ['J4', '资金关联销账', 'J3', '币种金额轧平', 2],
        ['C4', '其他', 'OC4', '币种金额轧平', 4], ['C5', '其他', 'OC4', '币种金额轧平', 4]]);
      assert.deepEqual(pick(book['未命中'], '业务主键', '销账类型', '关联ID', '命中类型'), [
        ['J5', null, null, null], ['J7', null, null, null], ['C3', null, null, null]]);
      // 带出的备注、扩展信息与对账单行数；同单号多行取最前一行。
      assert.deepEqual(pick(book['精准命中'], '业务主键', '备注', '扩展信息', '对账单匹配行数').slice(0, 3),
        [['J1', 'r-OJ1', 'x-OJ1', 2], ['J2', null, null, 0], ['C1', 'hedge OC2 ref', null, 1]]);
      // 其余列保持原值：金额仍是数值，处理结果仍是「未处理」。
      assert.deepEqual(pick(book['精准命中'], '卖出币种', '卖出金额', '买入币种', '买入金额', '处理结果', '关联原单号')[1],
        ['EUR', 920.05, 'USD', 1000.1, '未处理', 'OJ1']);
    }],
    ['回导调整：未命中行新增销账、模糊命中行取消销账；不在本次运行的行整份不接受', async () => {
      const bad = await writeSheet(file('调整-不合格.xlsx'), '调整销账订单', WRITEOFF_HEADERS, [source('D1', { 销账类型: '其他', 关联ID: 'X' })]);
      assert.equal((await service.importAdjustments({ filePath: bad })).status, 'rejected');
      assert.equal(service.getState().run.adjustments, null);
      const good = await writeSheet(file('调整.xlsx'), '调整销账订单', WRITEOFF_HEADERS, [
        source('J5', { 销账类型: '其他', 关联ID: 'M-1' }), source('J4', {})]);
      const adjusted = await service.importAdjustments({ filePath: good });
      assert.equal(adjusted.status, 'success', adjusted.message);
      assert.deepEqual([adjusted.summary.rows, adjusted.summary.added, adjusted.summary.changed, adjusted.summary.cancelled, adjusted.summary.halfPairs], [2, 1, 0, 1, 1]);
      assert.deepEqual([adjusted.run.stats.writtenOff, adjusted.run.stats.precise, adjusted.run.stats.fuzzy, adjusted.run.stats.manual, adjusted.run.stats.missed],
        [8, 4, 3, 1, 3]);
    }],
    ['确认后导出平盘订单销账表：只含最终销账的行，24 列，逐格与期望一致', async () => {
      const confirmed = await service.confirm();
      assert.equal(confirmed.status, 'success', confirmed.message);
      firstBatch = confirmed.batch;
      assert.deepEqual([firstBatch.batchNo, firstBatch.channels, firstBatch.stats.writtenOff], ['2026-12v1', ['JPM-US', 'CITI-SG'], 8]);
      assert.deepEqual([service.getState().stage, list('runs'), list('batches').length], [STAGES.CONFIRMED, [], 1]);
      const target = service.resolveExport();
      assert.deepEqual([target.mode, target.defaultFileName], ['writeoff', '平盘订单销账表_2026-12v1.xlsx']);
      assert.equal((await service.exportFile({ targetPath: file('销账表.xlsx'), mode: 'writeoff', source: 'batch', batchId: target.batchId })).status, 'success');
      const book = readBack(file('销账表.xlsx'));
      assert.deepEqual(Object.keys(book), ['平盘订单销账表']);
      const rows = book['平盘订单销账表'];
      // 期望 = 原表对应行，只把销账类型、关联ID 换成回填值。
      const fill = { J1: ['交易对冲', 'J1'], J2: ['交易对冲', 'J1'], J3: ['资金关联销账', 'J3'], J5: ['其他', 'M-1'],
        C1: ['其他', 'OC1'], C2: ['其他', 'OC1'], C4: ['其他', 'OC4'], C5: ['其他', 'OC4'] };
      const expected = SOURCE_ROWS.filter((row) => Object.hasOwn(fill, row[0])).map((row) => {
        const next = [...row];
        next[WRITEOFF_HEADERS.indexOf('销账类型')] = fill[row[0]][0];
        next[WRITEOFF_HEADERS.indexOf('关联ID')] = fill[row[0]][1];
        return next;
      });
      assert.deepEqual(rows, [[...WRITEOFF_HEADERS], ...expected]);
    }],
    ['平盘对账单匹配表：所选渠道的对账单行加 8 列，命中的为已销账、未命中的为未处理、全量表里早已处理的为以前已处理，整批都已确认', async () => {
      assert.equal((await service.exportFile({ targetPath: file('匹配表.xlsx'), mode: 'matching', source: 'batch', batchId: firstBatch.id })).status, 'success');
      const rows = Object.values(readBack(file('匹配表.xlsx')))[0];
      assert.deepEqual(rows[0], [...STATEMENT_HEADERS, ...MATCHING_EXTRA_HEADERS]);
      assert.deepEqual(pick(rows, '业务订单号', '换汇渠道', '对账批次', '销账处理状态', '销账命中类型', '结果确认状态', '修复状态', '修复后主对账ID', '匹配命中类型', '匹配主对账ID'), [
        ['OJ1', 'JPM-US', '2026-12v1', '已销账', '精准命中', '已确认', '未修复', '/', '未命中', null],
        ['OJ1', 'JPM-US', '2026-12v1', '已销账', '精准命中', '已确认', '未修复', '/', '未命中', null],
        ['OC1', 'CITI-SG', '2026-12v1', '已销账', '精准命中', '已确认', '未修复', '/', '未命中', null],
        ['OJ3', 'JPM-US', '2026-12v1', '已销账', '模糊命中', '已确认', '未修复', '/', '未命中', null],
        ['ZZ9', 'JPM-US', '2026-12v1', '未处理', null, '已确认', '未修复', '/', '未命中', null],
        ['OJ6', 'JPM-US', '2026-12v1', '以前已处理', null, '已确认', '未修复', '/', '未命中', null]]);
      assert.deepEqual([firstBatch.stats.matchingRows, firstBatch.stats.matchingHit, firstBatch.stats.matchingProcessed], [6, 4, 1]);
      // 数据管理按渠道筛选。
      const page = service.listRows({ source: 'batch', batchId: firstBatch.id, section: 'writeoff', channel: 'CITI-SG' });
      assert.deepEqual([page.total, page.rows.map((row) => row[0])], [4, ['C1', 'C2', 'C4', 'C5']]);
      const channelFile = file('销账表-CITI.xlsx');
      assert.equal((await service.exportFile({ targetPath: channelFile, mode: 'writeoff', source: 'batch', batchId: firstBatch.id, channel: 'CITI-SG' })).status, 'success');
      assert.deepEqual(pick(Object.values(readBack(channelFile))[0], '业务主键'), [['C1'], ['C2'], ['C4'], ['C5']]);
    }],
    ['重启后批次与阶段仍在；未登记的数据文件与暂存目录被清理，不是本模块生成的文件保留', async () => {
      const orphan = path.join(dataRoot, 'runs', '11111111-1111-4111-8111-111111111111.sqlite');
      fs.writeFileSync(orphan, 'x');
      fs.writeFileSync(path.join(dataRoot, 'batches', 'note.txt'), 'keep');
      fs.mkdirSync(path.join(dataRoot, 'staging', 'left'), { recursive: true });
      restart();
      const state = service.getState();
      assert.deepEqual([state.stage, state.latestBatch.batchNo, state.period, state.channels], [STAGES.CONFIRMED, '2026-12v1', '2026-12', ['JPM-US', 'CITI-SG']]);
      assert.equal(fs.existsSync(orphan), false);
      assert.deepEqual(list('staging'), []);
      assert.equal(list('batches').includes('note.txt'), true);
      assert.deepEqual(service.getConfig().config.channels['CITI-SG'].fuzzy, { dateTolerance: 1 });
      assert.equal(service.listRows({ source: 'batch', batchId: firstBatch.id, section: 'writeoff' }).total, 8);
    }],
    ['再次运行并确认得到 v2，原批次保留且内容不变', async () => {
      assert.equal((await service.run()).status, 'success');
      const second = await service.confirm();
      assert.equal(second.status, 'success', second.message);
      // 这次没有调整：J3、J4 仍是模糊命中，J5 未命中。
      assert.deepEqual([second.batch.batchNo, second.batch.stats.writtenOff, second.batch.stats.manual], ['2026-12v2', 8, 0]);
      assert.deepEqual(service.listData().batches.map((batch) => batch.batchNo), ['2026-12v2', '2026-12v1']);
      const keys = (batchId) => service.listRows({ source: 'batch', batchId, section: 'writeoff' }).rows.map((row) => row[0]);
      assert.deepEqual(keys(firstBatch.id), ['J1', 'J2', 'J3', 'J5', 'C1', 'C2', 'C4', 'C5']);
      assert.deepEqual(keys(second.batch.id), ['J1', 'J2', 'J3', 'J4', 'C1', 'C2', 'C4', 'C5']);
      assert.equal(list('batches').filter((name) => name.endsWith('.sqlite')).length, 2);
    }],
    ['原始导入文件：换掉输入表后批次用到的仍在，重启后可逐字节导出；删除批次时只删它独有的，批次号不重复使用', async () => {
      const sha = (filePath) => createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
      const stored = (paths) => [...new Set(paths.map((item) => `${sha(item)}.xlsx`))].sort();
      const adjust = file('调整.xlsx');
      // 第一批用了四张表与回导的待确认表，第二批没有调整。
      assert.deepEqual(list('originals'), stored([...Object.values(inputs), adjust]));
      const other = await writeSheet(file('对账单-新.xlsx'), 'Sheet1', STATEMENT_HEADERS, STATEMENT_ROWS.slice(0, 2));
      assert.equal((await service.importFile({ kind: INPUT_KINDS.STATEMENT, filePath: other })).status, 'success');
      restart();
      assert.deepEqual(list('originals'), stored([...Object.values(inputs), adjust, other]));
      const origin = service.listOriginals().files.find((item) => item.fileName === '对账单.xlsx');
      assert.deepEqual([origin.current, origin.batches], [false, ['2026-12v1', '2026-12v2']]);
      const exported = await service.exportOriginal({ id: origin.id, targetPath: file('取回的对账单.xlsx') });
      assert.equal(exported.status, 'success', exported.message);
      assert.equal(sha(file('取回的对账单.xlsx')), sha(inputs[INPUT_KINDS.STATEMENT]));

      const removed = await service.deleteData({ target: 'batch', batchId: firstBatch.id });
      assert.equal(removed.status, 'success', removed.message);
      assert.deepEqual(service.listData().batches.map((batch) => batch.batchNo), ['2026-12v2']);
      assert.deepEqual(list('originals'), stored([...Object.values(inputs), other]), '调整文件只有第一批用到');
      assert.equal(list('batches').filter((name) => name.endsWith('.sqlite')).length, 1);
      // 换回原来的对账单：新的那份没有批次用到，删掉。
      assert.equal((await service.importFile({ kind: INPUT_KINDS.STATEMENT, filePath: inputs[INPUT_KINDS.STATEMENT] })).status, 'success');
      assert.deepEqual(list('originals'), stored(Object.values(inputs)));
    }],
    ['主库只有目录行、不含订单数据；活动日志不含单号、业务主键与金额', async () => {
      const count = (table) => database.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get().total;
      assert.deepEqual(TABLES.map(count), [1, 4, 8, 0, 1]);
      database.close();
      const bytes = Buffer.concat(fs.readdirSync(userData).filter((name) => name.startsWith('tool-data.sqlite'))
        .map((name) => fs.readFileSync(path.join(userData, name))));
      for (const text of ['OJ1', 'OC2', 'hedge', '920.05']) assert.equal(bytes.includes(text), false, `主库不应含 ${text}`);
      database = new AppDatabase(dbPath);
      database.init();
      const logged = JSON.stringify(logs);
      for (const text of ['OJ1', 'OC1', 'M-1', '920.05', '1000.1']) assert.equal(logged.includes(text), false, `日志不应含 ${text}`);
      assert.ok(logs.some((entry) => /结果已确认/.test(entry.message)));
    }],
    ['全量表、对账单分成多个 xlsx 一起导入，结果与单个文件相同；导出超过单个文件的行数上限时拆成多个文件', async () => {
      // 单个文件每个工作表至多 3 行（正式为 100 万行）。
      const small = createPositionReconService({ catalog: database.positionReconCatalogs().writeoff,
        settings: { get: (key) => database.getSetting(key), set: (key, value) => database.setSetting(key, value) },
        userDataDir: userData, log: (entry) => logs.push(entry), now: () => new Date(2026, 11, 21, 9, 30, tick++), exportPartRows: 3 });
      const split = async (name, headers, rows) => {
        const half = Math.ceil(rows.length / 2);
        // 选文件的先后与文件名的先后相反：按文件名（_2 在 _10 前）接续。
        return [await writeSheet(file(`${name}_10.xlsx`), 'Sheet1', headers, rows.slice(half)), await writeSheet(file(`${name}_2.xlsx`), 'Sheet1', headers, rows.slice(0, half))];
      };
      for (const [kind, name, headers, rows] of [[INPUT_KINDS.STATEMENT, '对账单', STATEMENT_HEADERS, STATEMENT_ROWS], [INPUT_KINDS.SOURCE, '全量表', WRITEOFF_HEADERS, SOURCE_ROWS]]) {
        const imported = await small.importFile({ kind, filePaths: await split(name, headers, rows) });
        assert.deepEqual([imported.status, imported.rowCount, imported.fileCount], ['success', rows.length, 2], imported.message);
      }
      assert.equal(small.getState().inputs.find((item) => item.kind === INPUT_KINDS.SOURCE).fileName, '全量表_2.xlsx 等 2 个文件');
      const ran = await small.run();
      assert.equal(ran.status, 'success', ran.message);
      const third = await small.confirm();
      assert.deepEqual([third.status, third.batch.batchNo, third.batch.stats.writtenOff], ['success', '2026-12v3', 8]);
      // 与单个文件导入时确认的 v2 逐行相同。
      const rowsOf = (batchId, section) => small.listRows({ source: 'batch', batchId, section }).rows;
      const second = small.listData().batches.find((batch) => batch.batchNo === '2026-12v2');
      assert.deepEqual(rowsOf(third.batch.id, 'writeoff'), rowsOf(second.id, 'writeoff'));
      assert.deepEqual(rowsOf(third.batch.id, 'matching').map((row) => row.slice(0, STATEMENT_HEADERS.length + 1).fill('', STATEMENT_HEADERS.length)),
        rowsOf(second.id, 'matching').map((row) => row.slice(0, STATEMENT_HEADERS.length + 1).fill('', STATEMENT_HEADERS.length)));
      // 销账表 8 行 → 3 个文件，行按原顺序接续，每个文件都有表头。
      fs.mkdirSync(file('拆分'));
      const exported = await small.exportFile({ targetPath: file('拆分/销账表.xlsx'), mode: 'writeoff', source: 'batch', batchId: third.batch.id });
      assert.deepEqual([exported.status, exported.rows, fs.readdirSync(file('拆分')).sort()], ['success', 8, ['销账表_01.xlsx', '销账表_02.xlsx', '销账表_03.xlsx']]);
      const sheets = exported.files.map((item) => Object.values(readBack(item))[0]);
      for (const sheet of sheets) assert.deepEqual(sheet[0], [...WRITEOFF_HEADERS]);
      assert.deepEqual(sheets.flatMap((sheet) => pick(sheet, '业务主键').map(([key]) => key)), ['J1', 'J2', 'J3', 'J4', 'C1', 'C2', 'C4', 'C5']);
      assert.deepEqual(sheets.map((sheet) => sheet.length - 1), [3, 3, 2]);
      // 拆出的文件名已被占用：不覆盖。
      const again = await small.exportFile({ targetPath: file('拆分/销账表.xlsx'), mode: 'writeoff', source: 'batch', batchId: third.batch.id });
      assert.equal(again.status, 'error');
      assert.match(again.message, /已经存在；为免覆盖未写入/);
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
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
