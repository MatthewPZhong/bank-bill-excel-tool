'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { ensurePositionReconSupport, ensurePositionFundSupport, ensurePositionMatchSupport } = require('../../../../src/backend/database/migrations');
const { createPositionReconRepository } = require('../../../../src/backend/database/position-recon-repository');
const { SHARED_INPUT_KINDS } = require('../../../../src/backend/position-recon/definitions');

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

const original = (name, extra) => ({ name: `${name}.xlsx`, sha256: `sha-${name}`, sizeBytes: 10, rows: 2, ...extra });
const refs = (catalog) => catalog.listOriginalRefs().map((item) => [item.owner, item.kind, item.sha256, item.batchNo]).sort();

test('原始文件引用：随输入表、调整与批次一起换；确认时当前输入与调整的引用带给批次，之后互不影响', (t) => {
  const { db, catalog } = setup(t);
  catalog.replaceInput({ ...input('source', 'a1'), originals: [original('x1'), original('x2')] }, 't1');
  catalog.replaceInput(input('statement', 's1'), 't1');
  catalog.saveRun(runEntry('r1'), 't2');
  const adjust = (from, to, originals) => catalog.replaceRunFile({ expectedFile: `runs/${from}.sqlite`, fileRelPath: `runs/${to}.sqlite`, adjustments: { rows: 1 },
    stats: {}, originals, adjustedAt: 't3' });
  adjust('r1', 'r2', [original('adj1')]);
  adjust('r2', 'r3', [original('adj2')]);
  assert.deepEqual(refs(catalog), [['input', 'source', 'sha-x1', null], ['input', 'source', 'sha-x2', null], ['run', 'adjustment', 'sha-adj2', null]]);
  // 登记批次失败时不留下批次的引用。
  assert.throws(() => catalog.confirmBatch(batchEntry(2, 'bad'), 't4'), /批次序号已变化/);
  assert.equal(refs(catalog).length, 3);
  const { batch } = catalog.confirmBatch(batchEntry(1, 'b1'), 't4');
  const held = [['batch', 'adjustment', 'sha-adj2', '2026-12v1'], ['batch', 'source', 'sha-x1', '2026-12v1'], ['batch', 'source', 'sha-x2', '2026-12v1']];
  assert.deepEqual(refs(catalog), [...held, ['input', 'source', 'sha-x1', null], ['input', 'source', 'sha-x2', null]]);
  // 重新导入（这次没有存）只换当前输入的引用。
  catalog.replaceInput(input('source', 'a2'), 't5');
  assert.deepEqual(refs(catalog), held);
  // 退回旧版本换过输入表：旧版本不认识引用表，留下的引用按导入时间对不上，不当成当前输入的，启动时清掉。
  catalog.replaceInput({ ...input('statement', 's2'), originals: [original('y1')] }, 't6');
  db.exec("UPDATE position_recon_inputs SET imported_at = 't7' WHERE kind = 'statement'");
  assert.deepEqual(refs(catalog), held);
  catalog.pruneOriginalRefs(['sha-x2']);
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM position_recon_original_refs').get().total, 2);
  assert.equal(catalog.deleteBatch(batch.id), 'batches/b1.sqlite');
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM position_recon_original_refs').get().total, 0);
});

test('删除：须仍是看到的那一份；删输入表同一事务作废运行结果；删批次后序号与批次 id 都不重复使用', (t) => {
  const { db, catalog } = setup(t);
  catalog.replaceInput(input('source', 'a1'), 't1');
  catalog.saveRun(runEntry('r1'), 't2');
  assert.equal(catalog.deleteInput({ kind: 'source', importedAt: 't0' }), null);
  assert.equal(catalog.deleteRun('runs/old.sqlite'), null);
  assert.equal(catalog.deleteBatch(99), null);
  assert.deepEqual([catalog.getInput('source').sha256, catalog.getRun().fileRelPath], ['a1', 'runs/r1.sqlite']);
  // 作废运行结果失败：输入表也不删。
  db.exec("CREATE TRIGGER block_run_delete BEFORE DELETE ON position_recon_runs BEGIN SELECT RAISE(ABORT, '模拟写入失败'); END");
  assert.throws(() => catalog.deleteInput({ kind: 'source', importedAt: 't1' }), /模拟写入失败/);
  assert.equal(catalog.getInput('source').sha256, 'a1');
  db.exec('DROP TRIGGER block_run_delete');
  assert.deepEqual(catalog.deleteInput({ kind: 'source', importedAt: 't1' }), { staleFiles: ['inputs/a1.sqlite', 'runs/r1.sqlite'], runDiscarded: true });
  assert.deepEqual([catalog.getInput('source'), catalog.getRun()], [null, null]);
  catalog.saveRun(runEntry('r2'), 't3');
  assert.equal(catalog.deleteRun('runs/r2.sqlite'), 'runs/r2.sqlite');
  const first = catalog.confirmBatch(batchEntry(1, 'b1'), 't4').batch;
  assert.equal(catalog.deleteBatch(first.id), 'batches/b1.sqlite');
  assert.equal(catalog.nextVersion('2026-12'), 2);
  assert.ok(catalog.confirmBatch(batchEntry(2, 'b2'), 't5').batch.id > first.id);
});

test('平盘对账数据匹配的目录：没有自己的输入表；换共用的输入表、改共用的设置只作废资金性质校验的结果，不动它的', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const ensure of [ensurePositionReconSupport, ensurePositionFundSupport, ensurePositionMatchSupport, ensurePositionMatchSupport]) ensure(db);
  const fund = createPositionReconRepository(db, { prefix: 'position_fund' });
  const match = createPositionReconRepository(db, { prefix: 'position_match' });
  const writeoff = createPositionReconRepository(db, { peer: { catalog: fund, kinds: [...SHARED_INPUT_KINDS] } });
  const assignment = (sha256) => ({ kind: 'assignment', fileName: '分工.xlsx', sha256, rowCount: 1, data: { columns: ['现有分工'], rows: [], hasMethod: true } });

  match.saveRun(runEntry('m1'), 't1');
  fund.saveRun(runEntry('f1'), 't1');
  assert.deepEqual(writeoff.replaceInput(assignment('d1'), 't2').peerStaleFiles, ['runs/f1.sqlite']);
  fund.saveRun(runEntry('f2'), 't3');
  assert.deepEqual(writeoff.discardRunsWith(() => {}).peerStaleFiles, ['runs/f2.sqlite']);
  assert.equal(match.getRun().fileRelPath, 'runs/m1.sqlite');

  for (const kind of ['assignment', 'source']) assert.throws(() => match.replaceInput({ ...assignment('d2'), kind }, 't4'), /CHECK constraint failed/);
  assert.deepEqual([match.listInputs(), match.getRun().fileRelPath], [[], 'runs/m1.sqlite'], '没登记上，也没有作废结果');

  // 批次带上回导的待确认表与确认时用的分工表；别的表的原始文件不归它记。
  match.replaceRunFile({ expectedFile: 'runs/m1.sqlite', fileRelPath: 'runs/m2.sqlite', adjustments: { rows: 1 }, stats: {}, originals: [original('adj')], adjustedAt: 't5' });
  const shared = (kind) => ({ ...batchEntry(1, 'b1'), originals: [{ kind, ordinal: 0, fileName: '分工.xlsx', sha256: 'sha-d1', sizeBytes: 10, rowCount: 1, importedAt: 't2' }] });
  assert.throws(() => match.confirmBatch(shared('repair'), 't6'), /CHECK constraint failed/);
  const { batch, runFile } = match.confirmBatch(shared('assignment'), 't6');
  assert.deepEqual([batch.batchNo, runFile, match.getRun()], ['2026-12v1', 'runs/m2.sqlite', null]);
  assert.deepEqual(refs(match), [['batch', 'adjustment', 'sha-adj', '2026-12v1'], ['batch', 'assignment', 'sha-d1', '2026-12v1']]);
  // 三套各有各的批次与序号。
  assert.deepEqual([writeoff, fund, match].map((catalog) => [catalog.listBatches().length, catalog.nextVersion('2026-12')]), [[0, 1], [0, 1], [1, 2]]);
});
