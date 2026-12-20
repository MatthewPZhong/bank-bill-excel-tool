'use strict';

// 表格文件数据处理仓储：流程的位次与改名、运行记录及其输入 / 输出文件同一事务写入、按日期查询、级联删除、迁移可重复执行。
const assert = require('node:assert/strict');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const { ensureTableFileProcessingSupport } = require('../../../../src/backend/database/migrations');
const { createTableFileProcessingRepository } = require('../../../../src/backend/database/table-file-processing-repository');

// node:sqlite 返回的行对象没有原型，深比较前先转成普通对象。
const plain = (value) => JSON.parse(JSON.stringify(value));

function open(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  ensureTableFileProcessingSupport(db);
  return { db, repo: createTableFileProcessingRepository(db) };
}
const flowOf = (name, config = { chain: 'merge' }) => ({ name, nameKey: name.toLowerCase(), chain: config.chain, config });
const runOf = (overrides = {}) => ({
  flowId: 1, flowName: '月度拆分', chain: 'merge-split', status: 'success', runDate: '2026-08-11', startedAt: '2026-08-11T01:30:00.000Z',
  finishedAt: '2026-08-11T01:30:02.000Z', durationMs: 2000, inputRowCount: 9, outputRowCount: 7, unmatchedRowCount: 2,
  outputDir: '/合成目录/月度拆分_20260811_093000', message: '完成', config: { chain: 'merge-split' }, detail: { conservation: { balanced: true } },
  ...overrides
});
const inputFile = (fileName, rowCount) => ({ fileName, byteSize: 100, sheetCount: 1, rowCount });
const outputFile = (fileName, kind, rowCount) => ({ fileName, kind, byteSize: 200, sheetCount: 1, rowCount });

test('迁移可重复执行，已有数据不受影响', (t) => {
  const { db, repo } = open(t);
  const id = repo.insertFlow(flowOf('合并流水'), '2026-08-11T00:00:00.000Z');
  ensureTableFileProcessingSupport(db);
  ensureTableFileProcessingSupport(db);
  assert.equal(repo.getFlow(id).name, '合并流水');
});

test('流程：按新增顺序排列，删除中间一条后其余顺序不变；改名与改配置保留位次；同名（不分大小写）由唯一约束拦下', (t) => {
  const { repo } = open(t);
  const now = '2026-08-11T00:00:00.000Z';
  const a = repo.insertFlow(flowOf('A'), now);
  const b = repo.insertFlow(flowOf('B'), now);
  const c = repo.insertFlow(flowOf('C'), now);
  assert.equal(repo.deleteFlow(b), true);
  assert.equal(repo.deleteFlow(b), false);
  const d = repo.insertFlow(flowOf('D'), now);
  assert.equal(repo.updateFlow(a, flowOf('A2', { chain: 'split', split: { mode: 'rows', rowsPerFile: 100 } }), '2026-08-12T00:00:00.000Z'), true);
  assert.deepEqual(repo.listFlows().map((flow) => [flow.id, flow.name, flow.chain]), [[a, 'A2', 'split'], [c, 'C', 'merge'], [d, 'D', 'merge']]);
  assert.deepEqual(plain(repo.getFlow(a).config), { chain: 'split', split: { mode: 'rows', rowsPerFile: 100 } });
  assert.equal(repo.getFlow(b), null);
  assert.equal(repo.updateFlow(999, flowOf('X'), now), false);
  assert.throws(() => repo.insertFlow({ ...flowOf('c') }, now), /UNIQUE/);

  repo.setFlowLastOutputDir(c, '/合成目录');
  assert.equal(repo.getFlow(c).lastOutputDir, '/合成目录');
});

test('运行记录：文件数取自实际写入的文件；三栏按日期筛选、按运行时间倒序；查看时带回配置与明细', (t) => {
  const { repo } = open(t);
  const first = repo.insertRun(runOf(), [inputFile('流水_2.xlsx', 3), inputFile('流水_10.xlsx', 6)],
    [outputFile('USD.xlsx', 'group', 4), outputFile('HKD.xlsx', 'group', 3)]);
  const failed = repo.insertRun(runOf({ status: 'error', runDate: '2026-08-12', startedAt: '2026-08-12T02:00:00.000Z', outputRowCount: 0,
    unmatchedRowCount: 0, outputDir: '', message: '表头不一致' }), [inputFile('流水_2.xlsx', 0)], []);

  assert.deepEqual(repo.listRuns().map((run) => [run.id, run.status, run.inputFileCount, run.outputFileCount]), [[failed, 'error', 1, 0], [first, 'success', 2, 2]]);
  assert.deepEqual(repo.listRuns({ date: '2026-08-11' }).map((run) => run.id), [first]);
  assert.deepEqual(repo.listRunInputs({ date: '2026-08-11' }).map((file) => [file.seq, file.fileName, file.rowCount]), [[1, '流水_2.xlsx', 3], [2, '流水_10.xlsx', 6]]);
  assert.equal(repo.listRunInputs().length, 3);
  assert.deepEqual(repo.listRunOutputs().map((file) => [file.fileName, file.kind, file.outputDir]),
    [['USD.xlsx', 'group', '/合成目录/月度拆分_20260811_093000'], ['HKD.xlsx', 'group', '/合成目录/月度拆分_20260811_093000']]);
  assert.equal(repo.listRunOutputs({ date: '2026-08-12' }).length, 0);

  const detail = repo.getRun(first);
  assert.deepEqual(plain(detail.config), { chain: 'merge-split' });
  assert.deepEqual(plain(detail.detail), { conservation: { balanced: true } });
  assert.deepEqual(detail.inputs.map((file) => file.fileName), ['流水_2.xlsx', '流水_10.xlsx']);
  assert.deepEqual(detail.outputs.map((file) => [file.fileName, file.rowCount]), [['USD.xlsx', 4], ['HKD.xlsx', 3]]);
  assert.equal(repo.getRun(999), null);
});

test('运行记录写入失败时整条回滚，不留半条记录', (t) => {
  const { db, repo } = open(t);
  assert.throws(() => repo.insertRun(runOf(), [inputFile('a.xlsx', 1), { fileName: null, byteSize: 1, sheetCount: 1, rowCount: 1 }], []));
  assert.equal(repo.listRuns().length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM table_file_run_inputs').get().n, 0);
});

test('删除运行记录：连同输入 / 输出文件记录一起删，忽略无效与重复的 id；删除流程不影响已有记录', (t) => {
  const { db, repo } = open(t);
  const flowId = repo.insertFlow(flowOf('月度拆分'), '2026-08-11T00:00:00.000Z');
  const ids = [1, 2, 3].map((n) => repo.insertRun(runOf({ flowId, startedAt: `2026-08-11T0${n}:00:00.000Z` }),
    [inputFile(`in-${n}.xlsx`, 1)], [outputFile(`out-${n}.xlsx`, 'merged', 1)]));
  assert.equal(repo.deleteRuns([ids[0], ids[0], 'x', 999, String(ids[2])]), 2);
  assert.deepEqual(repo.listRuns().map((run) => run.id), [ids[1]]);
  assert.deepEqual(repo.listRunInputs().map((file) => file.fileName), ['in-2.xlsx']);
  assert.deepEqual(repo.listRunOutputs().map((file) => file.fileName), ['out-2.xlsx']);
  assert.equal(repo.deleteRuns([]), 0);
  assert.equal(repo.deleteRuns(null), 0);

  assert.equal(repo.deleteFlow(flowId), true);
  assert.equal(repo.getRun(ids[1]).flowName, '月度拆分');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM table_file_runs').get().n, 1);
});
