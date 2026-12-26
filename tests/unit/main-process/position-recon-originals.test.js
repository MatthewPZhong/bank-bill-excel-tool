'use strict';
// 平盘订单销账处理 v3.2.36：存储原始导入文件（originals/<sha256>.xlsx 与主库归属登记）与删除（批次 / 待确认结果 / 输入表）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const ExcelJS = require('exceljs');
const { ensurePositionReconSupport } = require('../../../src/backend/database/migrations');
const { createPositionReconRepository } = require('../../../src/backend/database/position-recon-repository');
const { createPositionReconService, STAGES } = require('../../../src/main-process/position-recon/service');
const { runImport } = require('../../../src/main-process/position-recon/import-task');
const { WRITEOFF_HEADERS, STATEMENT_HEADERS, REPAIR_HEADERS, PENDING_SHEETS, INPUT_KINDS } = require('../../../src/backend/position-recon/definitions');

const byHeader = (headers, values) => headers.map((header) => values[header] ?? null);
const sha = (filePath) => createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
const row = (key, values) => byHeader(WRITEOFF_HEADERS, { 业务主键: key, 订单号: `O-${key}`, 账单日期: '2026-12-01', 订单类型: '平盘交易单', 处理结果: '未处理',
  换汇渠道: 'JPM-US', 卖出币种: 'USD', 卖出金额: 100, 买入币种: 'EUR', 买入金额: 92, ...values });
const reverse = { 卖出币种: 'EUR', 卖出金额: 92, 买入币种: 'USD', 买入金额: 100 };
async function writeBook(filePath, name, headers, rows) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(name);
  sheet.addRow(headers);
  for (const values of rows) sheet.addRow(values);
  await workbook.xlsx.writeFile(filePath);
  return filePath;
}

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-recon-originals-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  ensurePositionReconSupport(db);
  const store = new Map();
  const logs = [];
  let tick = 0;
  const make = (overrides = {}) => createPositionReconService({ catalog: createPositionReconRepository(db),
    settings: { get: (key) => store.get(key) ?? null, set: (key, value) => { store.set(key, value); } },
    userDataDir: path.join(dir, 'user'), log: (entry) => logs.push(entry), now: () => new Date(Date.UTC(2026, 11, 24, 18, 0, tick++)), ...overrides });
  const file = (name) => path.join(dir, name);
  const root = path.join(dir, 'user', 'run-data', 'position-recon');
  const list = (name) => fs.readdirSync(path.join(root, name)).sort();
  const inputs = {
    [INPUT_KINDS.ASSIGNMENT]: await writeBook(file('分工.xlsx'), 'Sheet1', ['换汇渠道', '现有分工'], [['JPM-US', 'Alex']]),
    [INPUT_KINDS.REPAIR]: await writeBook(file('修复.xlsx'), 'Sheet1', REPAIR_HEADERS, []),
    [INPUT_KINDS.STATEMENT]: await writeBook(file('对账单.xlsx'), 'Sheet1', STATEMENT_HEADERS,
      [byHeader(STATEMENT_HEADERS, { 账单日期: '2026-12-01', 换汇渠道: 'JPM-US', 业务订单号: 'O-A' })]),
    [INPUT_KINDS.SOURCE]: await writeBook(file('全量表.xlsx'), 'Sheet1', WRITEOFF_HEADERS, [row('A'), row('B', reverse), row('M', { 卖出金额: 7 })])
  };
  return { dir, db, make, file, root, list, inputs, logs, store };
}
const ok = (result) => { assert.equal(result.status, 'success', result.message); return result; };
async function importAll(service, inputs) {
  for (const [kind, filePath] of Object.entries(inputs)) ok(await service.importFile({ kind, filePath }));
  ok(await service.saveAssignment({ column: '现有分工', value: 'Alex' }));
  ok(await service.savePeriod({ period: '2026-12' }));
}
const names = (paths) => [...new Set(paths.map((item) => `${sha(item)}.xlsx`))].sort();
const usage = (service, kind) => service.listOriginals().files.filter((item) => item.kind === kind)
  .map((item) => [item.fileName, item.stored, item.current, item.pending, item.batches]);
const original = (service, kind) => service.listOriginals().files.find((item) => item.kind === kind && item.stored);

test('默认存储：四张输入表与回导的待确认表原样各存一份；确认后归批次，换掉输入表后批次仍能导出当时的原文件', async (t) => {
  const { make, inputs, list, file, root } = await setup(t);
  const service = make();
  assert.equal(service.getState().keepOriginals, true);
  await importAll(service, inputs);
  assert.deepEqual(list('originals'), names(Object.values(inputs)));
  assert.deepEqual(usage(service, INPUT_KINDS.SOURCE), [['全量表.xlsx', true, true, false, []]]);
  assert.equal(original(service, INPUT_KINDS.SOURCE).rowCount, 3);
  assert.equal(original(service, INPUT_KINDS.SOURCE).sizeBytes, fs.statSync(inputs.source).size);

  // 同一次运行里回导两次：只留最近一次的。
  ok(await service.run());
  const first = await writeBook(file('调整一.xlsx'), PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, [row('M', { 销账类型: '其他', 关联ID: 'X-1' })]);
  const second = await writeBook(file('调整二.xlsx'), PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, [row('M', { 销账类型: '其他', 关联ID: 'X-2' })]);
  ok(await service.importAdjustments({ filePath: first }));
  assert.deepEqual(usage(service, 'adjustment'), [['调整一.xlsx', true, false, true, []]]);
  ok(await service.importAdjustments({ filePath: second }));
  assert.deepEqual(usage(service, 'adjustment'), [['调整二.xlsx', true, false, true, []]]);
  assert.deepEqual(list('originals'), names([...Object.values(inputs), second]));

  ok(await service.confirm());
  assert.deepEqual(usage(service, 'adjustment'), [['调整二.xlsx', true, false, false, ['2026-12v1']]]);
  assert.deepEqual(usage(service, INPUT_KINDS.SOURCE), [['全量表.xlsx', true, true, false, ['2026-12v1']]]);

  // 换一份全量表：旧的批次还在用，留着；再换一份：中间那份没有批次用到，删掉。
  const middle = await writeBook(file('全量表-2.xlsx'), 'Sheet1', WRITEOFF_HEADERS, [row('A')]);
  const latest = await writeBook(file('全量表-3.xlsx'), 'Sheet1', WRITEOFF_HEADERS, [row('B', reverse)]);
  ok(await service.importFile({ kind: INPUT_KINDS.SOURCE, filePath: middle }));
  ok(await service.importFile({ kind: INPUT_KINDS.SOURCE, filePath: latest }));
  assert.deepEqual(usage(service, INPUT_KINDS.SOURCE), [['全量表-3.xlsx', true, true, false, []], ['全量表.xlsx', true, false, false, ['2026-12v1']]]);
  assert.deepEqual(list('originals'), names([...Object.values(inputs), second, latest]));
  assert.deepEqual(list('staging'), []);

  // 导出：默认文件名是原来的名字，内容逐字节相同；不能存进数据目录；存放的文件被改动过时不导出。
  const kept = service.listOriginals().files.find((item) => item.fileName === '全量表.xlsx');
  assert.deepEqual(service.resolveOriginal({ id: kept.id }), { status: 'success', defaultFileName: '全量表.xlsx' });
  ok(await service.exportOriginal({ id: kept.id, targetPath: file('取回.xlsx') }));
  assert.equal(sha(file('取回.xlsx')), sha(inputs.source));
  assert.match((await service.exportOriginal({ id: kept.id, targetPath: path.join(root, 'originals', 'x.xlsx') })).message, /不能保存到平盘对账的数据目录/);
  fs.appendFileSync(path.join(root, 'originals', `${kept.sha256}.xlsx`), 'x');
  assert.match((await service.exportOriginal({ id: kept.id, targetPath: file('坏.xlsx') })).message, /已被改动/);
  assert.equal(fs.existsSync(file('坏.xlsx')), false);
  assert.equal((await service.exportOriginal({ id: 'none', targetPath: file('坏.xlsx') })).status, 'error');
});

test('取消勾选：只影响之后的导入，不作废运行结果；没存的照实列出；多个文件逐个存，内容相同只存一份', async (t) => {
  const { make, inputs, list, file } = await setup(t);
  const service = make();
  await importAll(service, inputs);
  ok(await service.run());
  const { revision } = service.getState().run;
  assert.equal((await service.saveImportOptions({ keepOriginals: 'yes' })).status, 'error');
  assert.equal(ok(await service.saveImportOptions({ keepOriginals: false })).keepOriginals, false);
  assert.deepEqual([service.getState().run.revision, service.getState().keepOriginals, list('originals').length], [revision, false, 4]);
  // 之后回导的待确认表、重新导入的分工表不再存；此前存下的不动。
  const adjust = await writeBook(file('调整.xlsx'), PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, [row('M', { 销账类型: '其他', 关联ID: 'X-1' })]);
  ok(await service.importAdjustments({ filePath: adjust }));
  assert.deepEqual(usage(service, 'adjustment'), [['调整.xlsx', false, false, true, []]]);
  ok(await service.confirm());
  assert.deepEqual(usage(service, 'adjustment'), [['', false, false, false, ['2026-12v1']]]);
  ok(await service.deleteData({ target: 'batch', batchId: service.listData().batches[0].id }));
  ok(await service.importFile({ kind: INPUT_KINDS.ASSIGNMENT, filePath: inputs.assignment }));
  assert.deepEqual(usage(service, INPUT_KINDS.ASSIGNMENT), [['分工.xlsx', false, true, false, []]]);
  assert.deepEqual(list('originals'), names([inputs.repair, inputs.statement, inputs.source]));
  assert.equal(service.resolveOriginal({ id: service.listOriginals().files.find((item) => !item.stored).id }).status, 'error');

  // 重新勾选后一次导入多个文件：每个文件一行；与其他表内容相同的只占一份文件。
  ok(await service.saveImportOptions({ keepOriginals: true }));
  const part = await writeBook(file('全量表_2.xlsx'), 'Sheet1', WRITEOFF_HEADERS, [row('N')]);
  ok(await service.importFile({ kind: INPUT_KINDS.SOURCE, filePaths: [part, inputs.source] }));
  assert.deepEqual(service.listOriginals().files.filter((item) => item.kind === INPUT_KINDS.SOURCE).map((item) => [item.fileName, item.rowCount]).sort(),
    [['全量表.xlsx', 3], ['全量表_2.xlsx', 1]]);
  const empty = file('修复-副本.xlsx');
  fs.copyFileSync(inputs.repair, empty);
  ok(await service.importFile({ kind: INPUT_KINDS.REPAIR, filePaths: [inputs.repair, empty] }));
  assert.equal(service.listOriginals().files.filter((item) => item.kind === INPUT_KINDS.REPAIR).length, 2);
  assert.deepEqual(list('originals'), names([inputs.repair, inputs.statement, inputs.source, part]));
});

test('几个文件合成的表，存下的原件丢了其中一个：重启之后仍逐个列出，换表之后批次里的也是；以前导入、没有清单的并成一行', async (t) => {
  const { make, inputs, file, root, db } = await setup(t);
  const service = make();
  await importAll(service, inputs);
  const parts = [await writeBook(file('全量表_1.xlsx'), 'Sheet1', WRITEOFF_HEADERS, [row('A')]), await writeBook(file('全量表_2.xlsx'), 'Sheet1', WRITEOFF_HEADERS, [row('B', reverse)])];
  ok(await service.importFile({ kind: INPUT_KINDS.SOURCE, filePaths: parts }));
  ok(await service.run());
  ok(await service.confirm());
  const all = (batches, current = true) => [['全量表_1.xlsx', true, current, false, batches], ['全量表_2.xlsx', true, current, false, batches]];
  assert.deepEqual(usage(service, INPUT_KINDS.SOURCE), all(['2026-12v1']));
  fs.rmSync(path.join(root, 'originals', `${sha(parts[1])}.xlsx`));
  const again = make();
  const lost = all(['2026-12v1']);
  lost[1][1] = false;
  assert.deepEqual(usage(again, INPUT_KINDS.SOURCE), lost);
  ok(await again.importFile({ kind: INPUT_KINDS.SOURCE, filePath: inputs.source }));
  assert.deepEqual(usage(again, INPUT_KINDS.SOURCE).filter((item) => !item[2]), lost.map((item) => [item[0], item[1], false, false, item[4]]));
  // 以前的版本没有记清单：没有存的并成一行，照原来的名字。
  ok(await again.importFile({ kind: INPUT_KINDS.SOURCE, filePaths: parts }));
  db.exec("DELETE FROM position_recon_original_refs WHERE kind = 'source' AND owner = 'input'; UPDATE position_recon_inputs SET data_json = NULL WHERE kind = 'source'");
  assert.deepEqual(usage(again, INPUT_KINDS.SOURCE).filter((item) => item[2]), [['全量表_1.xlsx 等 2 个文件', false, true, false, []]]);
});

test('原始文件存不下来：整次导入不生效，原数据与运行结果保留；主库登记失败时不留下文件', async (t) => {
  const { make, inputs, list, file, root, db } = await setup(t);
  const service = make();
  await importAll(service, inputs);
  ok(await service.run());
  const before = [list('inputs'), list('originals'), list('runs')];
  const next = await writeBook(file('全量表-2.xlsx'), 'Sheet1', WRITEOFF_HEADERS, [row('A')]);
  const adjust = await writeBook(file('调整.xlsx'), PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, [row('M', { 销账类型: '其他', 关联ID: 'X-1' })]);
  const unchanged = () => {
    assert.deepEqual([list('inputs'), list('originals'), list('runs'), list('staging')], [...before, []]);
    assert.deepEqual([service.getState().stage, service.getState().run.adjustments], [STAGES.PENDING, null]);
  };

  // 存放目录写不进去（换成一个普通文件）：导入与回导都不生效。
  const dir = path.join(root, 'originals');
  fs.renameSync(dir, `${dir}-moved`);
  fs.writeFileSync(dir, '');
  const failed = await service.importFile({ kind: INPUT_KINDS.SOURCE, filePath: next });
  const adjusted = await service.importAdjustments({ filePath: adjust });
  fs.rmSync(dir);
  fs.renameSync(`${dir}-moved`, dir);
  for (const result of [failed, adjusted]) {
    assert.equal(result.status, 'error');
    assert.match(result.message, /原始文件没能存下来（.+），这次导入没有生效，原有数据不变。请处理后重新导入，或先到「平盘订单销账处理」的「配置 → 导入文件」取消勾选/);
  }
  unchanged();

  db.exec("CREATE TRIGGER block_refs BEFORE INSERT ON position_recon_original_refs BEGIN SELECT RAISE(ABORT, '模拟写入失败'); END");
  assert.match((await service.importFile({ kind: INPUT_KINDS.SOURCE, filePath: next })).message, /模拟写入失败/);
  assert.match((await service.importAdjustments({ filePath: adjust })).message, /模拟写入失败/);
  db.exec('DROP TRIGGER block_refs');
  unchanged();

  // 后台线程这一侧写不进暂存目录：同样报错，不当成导入成功。
  const stagingDir = file('staging');
  fs.mkdirSync(stagingDir);
  fs.writeFileSync(path.join(stagingDir, 'originals'), '');
  await assert.rejects(runImport({ kind: INPUT_KINDS.SOURCE, filePath: next, stagingDir, keepOriginals: true }, { checkCancel() {} }),
    { code: 'POSITION_RECON_ORIGINAL_SAVE_FAILED' });
});

test('启动清理：没有归属的原始文件与失效的归属删掉，丢失的文件从列表移除，不是本模块的文件保留', async (t) => {
  const { make, inputs, list, root, db, logs } = await setup(t);
  await importAll(make(), inputs);
  const dir = path.join(root, 'originals');
  fs.writeFileSync(path.join(dir, `${'a'.repeat(64)}.xlsx`), 'orphan');
  fs.writeFileSync(path.join(dir, 'note.txt'), 'keep');
  fs.rmSync(path.join(dir, `${sha(inputs.statement)}.xlsx`));
  // 退回旧版本换过全量表：旧版本只改输入表那一行，归属还指着原来的导入时间。
  db.exec("UPDATE position_recon_inputs SET imported_at = '2027-01-01T00:00:00.000Z' WHERE kind = 'source'");
  const service = make();
  assert.deepEqual(usage(service, INPUT_KINDS.SOURCE), [['全量表.xlsx', false, true, false, []]]);
  assert.deepEqual(usage(service, INPUT_KINDS.STATEMENT), [['对账单.xlsx', false, true, false, []]]);
  assert.deepEqual(list('originals'), [...names([inputs.assignment, inputs.repair]), 'note.txt'].sort());
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM position_recon_original_refs').get().n, 2);
  assert.ok(logs.some((entry) => /1 个存储的原始文件已丢失/.test(entry.message)));
  assert.ok(logs.some((entry) => /1 个不是本模块生成的文件/.test(entry.message)));
});

test('删除批次：数据与它独有的原始文件一起删，别的批次、当前输入还在用的保留；批次号不重复使用', async (t) => {
  const { make, inputs, list, file, logs } = await setup(t);
  const service = make();
  await importAll(service, inputs);
  ok(await service.run());
  const adjust = await writeBook(file('调整.xlsx'), PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, [row('M', { 销账类型: '其他', 关联ID: 'X-1' })]);
  ok(await service.importAdjustments({ filePath: adjust }));
  const first = ok(await service.confirm()).batch;
  ok(await service.run());
  const second = ok(await service.confirm()).batch;
  assert.deepEqual(usage(service, INPUT_KINDS.SOURCE), [['全量表.xlsx', true, true, false, ['2026-12v1', '2026-12v2']]]);

  // 删最近的一个：输入与设置相同的前一个批次成为主面板指向的批次。
  assert.equal(ok(await service.deleteData({ target: 'batch', batchId: second.id })).message, '已删除批次 2026-12v2');
  assert.deepEqual([service.getState().stage, service.getState().latestBatch.batchNo, list('batches').length], [STAGES.CONFIRMED, '2026-12v1', 1]);
  assert.deepEqual(list('originals'), names([...Object.values(inputs), adjust]));
  // 再删一次同一个：已经不在了，不删别的。
  assert.match((await service.deleteData({ target: 'batch', batchId: second.id })).message, /不存在或已变更/);

  ok(await service.deleteData({ target: 'batch', batchId: first.id }));
  assert.deepEqual([service.getState().stage, service.getState().latestBatch, list('batches')], [STAGES.READY, null, []]);
  assert.deepEqual(list('originals'), names(Object.values(inputs)), '调整文件只有这个批次用到，一起删');
  ok(await service.run());
  assert.equal(ok(await service.confirm()).batch.batchNo, '2026-12v3');
  assert.ok(logs.some((entry) => entry.message.endsWith('已删除批次') && entry.details.includes('batchNo=2026-12v2')));
});

test('删除待确认结果与输入表：标识对不上不删；删输入表一并作废待确认结果，已确认批次不受影响', async (t) => {
  const { make, inputs, list } = await setup(t);
  const service = make();
  await importAll(service, inputs);
  ok(await service.run());
  const batch = ok(await service.confirm()).batch;
  ok(await service.run());
  const stale = service.getState().run.revision;
  ok(await service.run());
  for (const request of [{ target: 'run', revision: stale }, { target: 'run' }, { target: 'input', kind: 'source', importedAt: '2020-01-01' },
    { target: 'input', kind: 'adjustment' }, { target: 'batch' }, { target: 'toString' }, {}, undefined]) {
    assert.equal((await service.deleteData(request)).status, 'error', JSON.stringify(request));
  }
  assert.equal(service.getState().stage, STAGES.PENDING);
  assert.equal(ok(await service.deleteData({ target: 'run', revision: service.getState().run.revision })).message, '已删除 2026-12 待确认的运行结果');
  assert.deepEqual([service.listData().pending, list('runs'), service.getState().stage], [null, [], STAGES.CONFIRMED]);

  ok(await service.run());
  const source = service.getState().inputs.find((item) => item.kind === INPUT_KINDS.SOURCE);
  const removed = ok(await service.deleteData({ target: 'input', kind: INPUT_KINDS.SOURCE, importedAt: source.importedAt }));
  assert.deepEqual([removed.runDiscarded, removed.message], [true, '已删除「差错中心(平盘交易资金流)导出全量表」；原运行结果已作废']);
  assert.deepEqual([service.getState().stage, service.getState().run, list('runs'), list('inputs').length], [STAGES.MISSING, null, [], 2]);
  // 批次是独立的一份：数据还读得到，它用到的原始文件也还在。
  assert.equal(service.listRows({ source: 'batch', batchId: batch.id, section: 'writeoff' }).total, 2);
  assert.deepEqual(usage(service, INPUT_KINDS.SOURCE), [['全量表.xlsx', true, false, false, ['2026-12v1']]]);
  // 分工表删掉后渠道分工失效；同一份再导入回来，原先的选择照旧。
  const assignment = service.getState().inputs.find((item) => item.kind === INPUT_KINDS.ASSIGNMENT);
  ok(await service.deleteData({ target: 'input', kind: INPUT_KINDS.ASSIGNMENT, importedAt: assignment.importedAt }));
  assert.equal(service.getState().selection, null);
  ok(await service.importFile({ kind: INPUT_KINDS.ASSIGNMENT, filePath: inputs.assignment }));
  assert.deepEqual(service.getState().selection, { column: '现有分工', value: 'Alex' });
});
