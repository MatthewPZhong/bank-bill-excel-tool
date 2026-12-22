'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { ensurePositionReconSupport } = require('../../../../src/backend/database/migrations');
const { createPositionReconRepository } = require('../../../../src/backend/database/position-recon-repository');

function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  ensurePositionReconSupport(db);
  ensurePositionReconSupport(db);
  return { db, catalog: createPositionReconRepository(db) };
}
const input = (kind, file) => ({ kind, fileName: `${file}.xlsx`, sha256: file, rowCount: 2, fileRelPath: `inputs/${file}.sqlite` });
const runEntry = (file, period = '2026-12') => ({ period, channels: ['JPM-US'], stats: { writtenOff: 2 }, inputFingerprint: 'f1', fileRelPath: `runs/${file}.sqlite` });
const batchEntry = (version, file, period = '2026-12') => ({ period, version, batchNo: `${period}v${version}`, channels: ['JPM-US'], stats: { writtenOff: 2 },
  inputFingerprint: 'f1', inputs: [{ kind: 'source', sha256: 's' }], fileRelPath: `batches/${file}.sqlite` });

test('迁移可重复执行；每类输入表只留当前一份，替换时交出旧文件并作废未确认的运行结果', (t) => {
  const { catalog } = setup(t);
  assert.deepEqual(catalog.replaceInput(input('source', 'a1'), 't1'), { staleFiles: [] });
  catalog.replaceInput({ kind: 'assignment', fileName: '分工.xlsx', sha256: 'd', rowCount: 1, data: { columns: ['现有分工'], rows: [] } }, 't1');
  catalog.saveRun(runEntry('r1'), 't2');
  assert.deepEqual(catalog.replaceInput(input('source', 'a2'), 't3'), { staleFiles: ['inputs/a1.sqlite', 'runs/r1.sqlite'] });
  assert.equal(catalog.getRun(), null);
  assert.deepEqual(catalog.listInputs().map((item) => [item.kind, item.sha256, item.importedAt]).sort(), [['assignment', 'd', 't1'], ['source', 'a2', 't3']]);
  assert.deepEqual(catalog.getInput('assignment').data, { columns: ['现有分工'], rows: [] });
  assert.equal(catalog.getInput('source').data, null);
  // 分工表不占数据文件。
  assert.deepEqual(catalog.listFiles(), [{ id: 'source', fileRelPath: 'inputs/a2.sqlite', kind: 'input' }]);
});

test('运行结果只有一份：再次保存交出被覆盖的文件；回导调整在一个事务里换文件、摘要与统计', (t) => {
  const { catalog, db } = setup(t);
  assert.deepEqual(catalog.saveRun(runEntry('r1'), 't1'), { staleFile: null });
  assert.deepEqual(catalog.saveRun(runEntry('r2'), 't2'), { staleFile: 'runs/r1.sqlite' });
  // 手里的结果已不是当前这份（期间被重跑过）时不切换。
  assert.throws(() => catalog.replaceRunFile({ expectedFile: 'runs/r1.sqlite', fileRelPath: 'runs/x.sqlite', adjustments: null, stats: {} }), /运行结果已变化/);
  assert.equal(catalog.getRun().fileRelPath, 'runs/r2.sqlite');
  assert.deepEqual(catalog.replaceRunFile({ expectedFile: 'runs/r2.sqlite', fileRelPath: 'runs/r2b.sqlite', adjustments: { rows: 1, added: 1 }, stats: { writtenOff: 3 } }),
    { staleFile: 'runs/r2.sqlite' });
  const run = catalog.getRun();
  assert.deepEqual([run.fileRelPath, run.adjustments, run.stats, run.createdAt], ['runs/r2b.sqlite', { rows: 1, added: 1 }, { writtenOff: 3 }, 't2']);
  // 新的运行不沿用上一次的调整。
  catalog.saveRun(runEntry('r3'), 't3');
  // 设置类写入与作废结果同一个事务：作废失败时，前面写的设置也不留下。
  db.exec("CREATE TRIGGER block_run_delete BEFORE DELETE ON position_recon_runs BEGIN SELECT RAISE(ABORT, '模拟写入失败'); END");
  const writeSetting = () => db.exec("INSERT INTO position_recon_versions (period, last_version) VALUES ('setting-probe', 1)");
  const probe = () => db.prepare("SELECT COUNT(*) AS total FROM position_recon_versions WHERE period = 'setting-probe'").get().total;
  assert.throws(() => catalog.discardRunWith(writeSetting), /模拟写入失败/);
  assert.deepEqual([probe(), catalog.getRun().fileRelPath], [0, 'runs/r3.sqlite']);
  db.exec('DROP TRIGGER block_run_delete');
  assert.equal(catalog.discardRunWith(writeSetting), 'runs/r3.sqlite');
  assert.deepEqual([probe(), catalog.getRun()], [1, null]);
  db.exec("DELETE FROM position_recon_versions WHERE period = 'setting-probe'");
  catalog.saveRun(runEntry('r3'), 't3');
  assert.equal(catalog.getRun().adjustments, null);
  assert.equal(catalog.discardRun(), 'runs/r3.sqlite');
  assert.equal(catalog.discardRun(), null);
});

test('确认：批次、账期序号、移除运行结果在同一事务；序号不是下一个时整体不登记', (t) => {
  const { db, catalog } = setup(t);
  catalog.saveRun(runEntry('r1'), 't1');
  assert.equal(catalog.nextVersion('2026-12'), 1);
  // 序号对不上（另一处已确认过）：不登记，运行结果保留。
  assert.throws(() => catalog.confirmBatch(batchEntry(2, 'b-wrong'), 't2'), /批次序号已变化/);
  assert.deepEqual([catalog.listBatches(), catalog.getRun().fileRelPath, catalog.nextVersion('2026-12')], [[], 'runs/r1.sqlite', 1]);

  const first = catalog.confirmBatch(batchEntry(1, 'b1'), 't2');
  assert.deepEqual([first.batch.batchNo, first.batch.confirmedAt, first.batch.inputs, first.runFile], ['2026-12v1', 't2', [{ kind: 'source', sha256: 's' }], 'runs/r1.sqlite']);
  assert.equal(catalog.getRun(), null);
  // 同一序号不能登记两次；账期之间互不影响。
  assert.throws(() => catalog.confirmBatch(batchEntry(1, 'b-dup'), 't3'), /批次序号已变化/);
  assert.deepEqual([catalog.nextVersion('2026-12'), catalog.nextVersion('2027-01')], [2, 1]);
  catalog.confirmBatch(batchEntry(1, 'b2', '2027-01'), 't3');
  catalog.confirmBatch(batchEntry(2, 'b3'), 't4');
  assert.deepEqual(catalog.listBatches().map((batch) => batch.batchNo), ['2027-01v1', '2026-12v2', '2026-12v1']);
  assert.equal(catalog.latestBatch().batchNo, '2026-12v2', '最近确认的批次按确认先后，不按账期');
  assert.equal(catalog.getBatch(first.batch.id).fileRelPath, 'batches/b1.sqlite');
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM position_recon_batches').get().total, 3);
});

test('文件丢失的目录行：输入表丢失同时作废运行结果，批次丢失只移除该批次且序号不回退', (t) => {
  const { catalog } = setup(t);
  catalog.replaceInput(input('source', 'a1'), 't1');
  catalog.replaceInput(input('statement', 's1'), 't1');
  catalog.saveRun(runEntry('r0'), 't2');
  const { batch } = catalog.confirmBatch(batchEntry(1, 'b1'), 't3');
  catalog.saveRun(runEntry('r1'), 't4');
  assert.deepEqual(catalog.listFiles().map((item) => [item.kind, item.fileRelPath]).sort(),
    [['batch', 'batches/b1.sqlite'], ['input', 'inputs/a1.sqlite'], ['input', 'inputs/s1.sqlite'], ['run', 'runs/r1.sqlite']]);
  assert.deepEqual(catalog.removeEntries([{ kind: 'input', id: 'source' }, { kind: 'batch', id: batch.id }]), { staleFiles: ['runs/r1.sqlite'] });
  assert.deepEqual([catalog.listInputs().map((item) => item.kind), catalog.getRun(), catalog.listBatches()], [['statement'], null, []]);
  assert.equal(catalog.nextVersion('2026-12'), 2);
});
