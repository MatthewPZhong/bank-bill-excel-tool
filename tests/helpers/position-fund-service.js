'use strict';

// 平盘对账各功能的服务一起建起来（内存主库、临时数据目录、真实后台线程），供服务级用例用。渠道、单号、金额均为虚构。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { ensurePositionReconSupport, ensurePositionFundSupport, ensurePositionMatchSupport } = require('../../src/backend/database/migrations');
const { createPositionReconRepository } = require('../../src/backend/database/position-recon-repository');
const { SHARED_INPUT_KINDS, WRITEOFF_HEADERS, STATEMENT_HEADERS } = require('../../src/backend/position-recon/definitions');
const { createPositionReconFeatures } = require('../../src/main-process/position-recon');
const { CHANNELS, rowOf, mappingRow } = require('./position-fund-nature');
const { ENUM_VALUES, writeSheets, writeTable } = require('./position-fund-files');

// Alex 负责 FX-HSBC、FX-SCB，FX-UBS 是 Blake 的（与 position-fund-nature.js 的 CHANNELS 一致）。
const ASSIGNMENT_ROWS = Object.freeze(CHANNELS.assigned.map((channel, index) => [index + 1, channel, CHANNELS.mine.includes(channel) ? 'Alex' : 'Blake']));
const catalogsOf = (db) => {
  const fund = createPositionReconRepository(db, { prefix: 'position_fund' });
  return { writeoff: createPositionReconRepository(db, { peer: { catalog: fund, kinds: [...SHARED_INPUT_KINDS] } }), fund, match: createPositionReconRepository(db, { prefix: 'position_match' }) };
};
// 账户管理里的一个账户（listAccounts 的一项）。
const account = (bankNo, currency, nature = '自有', status = '正常') => ({ record: { 银行账号: bankNo, 系统账号: '', 账户状态: status, 账户性质: nature, 币种: currency } });

function setupFeatures(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-fund-service-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  ensurePositionReconSupport(db);
  ensurePositionFundSupport(db);
  ensurePositionMatchSupport(db);
  const settings = new Map();
  const logs = [];
  // accounts：账户管理的内容，null 为没有导入；换一份时把 snapshotNo 加一。
  const world = { accounts: null, snapshotNo: 0, bankHeaders: null, fundTypes: ENUM_VALUES };
  let tick = 0;
  const make = (overrides = {}) => {
    const features = createPositionReconFeatures({ catalogs: catalogsOf(db), settings: { get: (key) => settings.get(key) ?? null, set: (key, value) => { settings.set(key, value); } },
      userDataDir: path.join(dir, 'user'), log: (entry) => logs.push(entry), now: () => new Date(Date.UTC(2026, 11, 24, 18, 0, tick++)),
      sources: { fundTypes: async () => world.fundTypes, bankHeaders: async () => world.bankHeaders,
        accountMeta: () => (world.accounts ? { snapshotNo: world.snapshotNo, sha256: `s${world.snapshotNo}`, fileName: '账户.xlsx' } : null), accountRows: () => world.accounts || [] }, ...overrides });
    return { fund: features.of('fund-nature'), writeoff: features.of(), match: features.of('data-matching'), features };
  };
  const useAccounts = (accounts) => { world.accounts = accounts; world.snapshotNo += 1; };
  let serial = 0;
  const file = (name) => path.join(dir, 'files', name);
  // 写成 xlsx 再导入；rows 是存放格式的行。name 相同的文件会覆盖，默认每次都是新文件。
  const load = async (service, kind, rows, { name = `${kind}-${++serial}.xlsx`, headers } = {}) => {
    const filePath = kind === 'assignment' ? await writeSheets(file(name), [['Sheet1', ['序号', '换汇渠道', '现有分工'], rows]])
      : kind === 'source' || kind === 'statement' ? await writeSheets(file(name), [['Sheet1', kind === 'source' ? WRITEOFF_HEADERS : STATEMENT_HEADERS, rows]]) : await writeTable(file(name), kind, rows, headers);
    return { ...await service.importFile({ kind, filePath }), filePath };
  };
  const ok = (result) => { assert.equal(result.status, 'success', JSON.stringify(result)); return result; };
  const root = (feature) => path.join(dir, 'user', 'run-data', { fund: 'position-fund-nature', match: 'position-data-matching' }[feature] || 'position-recon');
  const list = (feature, sub) => fs.readdirSync(path.join(root(feature), sub)).sort();
  return { dir, db, settings, logs, world, catalogs: catalogsOf(db), make, useAccounts, file, load, ok, root, list };
}

const mappingRows = CHANNELS.mapping.map(({ bank, region, fxChannel }) => mappingRow({ bank, region, fx: fxChannel }));
// 导入五张必需的表，选好 Alex 的分工、账期 2026-12。tables：{ bank, transfer, repair, … }，没有给的用空表或占位行。
async function prepareFund(context, service, { bank, transfer = [], repair = [], mapping = mappingRows, ...others }) {
  const { load, ok } = context;
  ok(await load(service, 'assignment', ASSIGNMENT_ROWS));
  ok(await load(service, 'repair', repair));
  ok(await load(service, 'mapping', mapping));
  ok(await load(service, 'bank', bank));
  ok(await load(service, 'transfer', transfer));
  for (const [kind, rows] of Object.entries(others)) ok(await load(service, kind, rows));
  ok(await service.saveAssignment({ column: '现有分工', value: 'Alex' }));
  ok(await service.savePeriod({ period: '2026-12' }));
}
// 销账要的另外两张表：FX-HSBC 一对互抵的平盘交易单。
async function prepareWriteoff({ load, ok }, service) {
  const row = (key, values) => rowOf(WRITEOFF_HEADERS, { 业务主键: key, 账单日期: '2026-12-01', 订单类型: '平盘交易单', 处理结果: '未处理', 订单号: `O${key}`, 换汇渠道: 'FX-HSBC', ...values });
  ok(await load(service, 'source', [row('K1', { 卖出币种: 'USD', 卖出金额: 100, 买入币种: 'EUR', 买入金额: 92 }), row('K2', { 卖出币种: 'EUR', 卖出金额: 92, 买入币种: 'USD', 买入金额: 100 })]));
  ok(await load(service, 'statement', [rowOf(STATEMENT_HEADERS, { 账单日期: '2026-12-01', 换汇渠道: 'FX-HSBC', 业务订单号: 'OK1' })]));
}

module.exports = { ASSIGNMENT_ROWS, account, mappingRows, setupFeatures, prepareFund, prepareWriteoff };
