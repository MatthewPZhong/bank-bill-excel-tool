'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { createReviewFixture } = require('../../helpers/vcc-review-export');
const { createVccFinancialOpService } = require('../../../src/main-process/vcc-financial-op-service');
const { createReviewExportHandler } = require('../../../src/main-process/vcc-financial-op-review-ipc');

function setup(f, overrides = {}) {
  const output = path.join(f.dir, 'out', '结果.xlsx'); fs.mkdirSync(path.dirname(output));
  const service = createVccFinancialOpService({ database: { db: f.db, dbPath: f.dbPath }, assetsDir: f.assetsDir,
    appVersion: '3.2.9', archiveServiceProvider: () => ({ rootDir: f.archiveRoot }), ...overrides });
  const state = { options: null, progress: [], onProgress: null, choose: null };
  const handler = createReviewExportHandler({ getService: () => service, getWindow: () => null,
    documentsPath: path.dirname(output), tempRoot: path.join(f.dir, 'tasks'), protectedRoots: [f.archiveRoot],
    dialog: { async showSaveDialog(_window, options) { state.options = options;
      assert.equal(service._taskStateForTests().active, false, '另存为期间不占用任务');
      return state.choose ? state.choose() : { filePath: output, canceled: false }; } } });
  const event = { sender: { isDestroyed: () => false, send(_channel, progress) {
    state.progress.push(progress); state.onProgress?.(progress);
  } } };
  return { service, state, output, handler: (request = f.request) => handler(event, request) };
}
function forbidDml(db) {
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) db.exec(`CREATE TRIGGER test_no_write_${name}_${op} BEFORE ${op} ON ${name} BEGIN SELECT RAISE(ABORT, 'export attempted business DML'); END`);
  }
}

test('IPC handler → Service → 两阶段真实 Worker → 原子保存；无业务 DML、不创建正式批次', async (t) => {
  const f = await createReviewFixture(t); const s = setup(f); forbidDml(f.db);
  const old = Buffer.from('original target'); fs.writeFileSync(s.output, old);
  const response = await s.handler();
  assert.equal(response.status, 'success', JSON.stringify(response)); assert.equal(response.subjectCount, 2);
  assert.equal(response.sheetCount, 1); assert.equal(response.filePath, fs.realpathSync(s.output));
  assert.equal(path.basename(s.state.options.defaultPath), '2026-06_VCC财务OP校验待确认表.xlsx');
  assert.ok(s.state.options.properties.includes('showOverwriteConfirmation'));
  assert.deepEqual([...new Set(s.state.progress.map((p) => p.phase))], ['preparing-result','writing','validating','publishing']);
  assert.equal(s.state.progress.at(-1).cancellable, false);
  assert.deepEqual(fs.readdirSync(path.dirname(s.output)), ['结果.xlsx']);
  assert.deepEqual(fs.readdirSync(path.join(f.dir, 'tasks')), []);
  assert.equal(s.service._taskStateForTests().active, false);
  assert.equal(f.db.prepare('SELECT status FROM vcc_fin_op_runs WHERE id=?').get(f.run.id).status, 'calculated');
});

test('取消另存为不启动 Worker；保存期间修改结果会拦截旧 revision', async (t) => {
  const f = await createReviewFixture(t); let workers = 0;
  const s = setup(f, { reviewWorkerFactory(...args) { workers++; return new Worker(...args); } });
  s.state.choose = () => ({ canceled: true }); assert.deepEqual(await s.handler(), { status: 'cancelled' }); assert.equal(workers, 0);
  s.state.choose = () => {
    f.db.prepare('UPDATE vcc_fin_op_runs SET result_revision=result_revision+1 WHERE id=?').run(f.run.id);
    return { filePath: s.output };
  };
  assert.equal((await s.handler()).code, 'result-revision-changed'); assert.equal(workers, 0);
  assert.equal(fs.existsSync(s.output), false);
});

test('Worker 后结果过期或目标发生变化，不替换目标', async (t) => {
  for (const mode of ['revision', 'input', 'target']) {
    const f = await createReviewFixture(t); const s = setup(f); fs.writeFileSync(s.output, 'old'); let changed = false;
    s.state.onProgress = (p) => {
      if (changed || p.phase !== 'writing') return; changed = true;
      if (mode === 'revision') f.db.prepare('UPDATE vcc_fin_op_runs SET result_revision=result_revision+1 WHERE id=?').run(f.run.id);
      else if (mode === 'input') f.db.prepare("UPDATE vcc_fin_op_datasets SET revision=revision+1 WHERE target_month='2026-06'").run();
      else fs.writeFileSync(s.output, 'third-party edit');
    };
    const response = await s.handler();
    assert.equal(response.status, 'error');
    assert.equal(response.code, { revision: 'result-revision-changed', input: 'state-changed', target: 'vcc-review-target-changed' }[mode]);
    assert.equal(fs.readFileSync(s.output, 'utf8'), mode === 'target' ? 'third-party edit' : 'old');
    assert.deepEqual(fs.readdirSync(path.dirname(s.output)), ['结果.xlsx']);
  }
});

test('主进程只核对版本，全月明细统计只在后台线程执行', async (t) => {
  const f = await createReviewFixture(t); const s = setup(f);
  const prepared = []; const prepare = f.db.prepare.bind(f.db);
  t.mock.method(f.db, 'prepare', (sql) => { prepared.push(sql); return prepare(sql); });
  assert.equal((await s.handler()).status, 'success');
  assert.ok(prepared.some((sql) => /vcc_fin_op_datasets/.test(sql)), '主进程核对数据集版本');
  assert.deepEqual(prepared.filter((sql) => /vcc_fin_op_effective_rows/.test(sql)), []);
});

test('取消、强制退出及服务关闭均等待 Worker 退出和清理，不执行导入恢复', async (t) => {
  for (const force of [false, true]) {
    const f = await createReviewFixture(t);
    const s = setup(f, force ? { cancelTimeoutMs: 5, reviewWorkerFactory() {
      return new Worker("require('node:worker_threads').parentPort.on('message', () => {});", { eval: true });
    } } : {});
    forbidDml(f.db); let cancellation;
    s.state.onProgress = (p) => {
      if (!cancellation && p.phase === 'preparing-result') cancellation = new Promise((resolve, reject) => setImmediate(() => {
        s.service.cancelActiveTask(() => { throw new Error('must not call archive lifecycle'); }).then(resolve, reject);
      }));
    };
    assert.equal((await s.handler()).status, 'cancelled');
    assert.equal((await cancellation).status, 'cancelled');
    assert.equal(s.service._taskStateForTests().active, false);
    assert.equal(fs.existsSync(s.output), false);
    assert.deepEqual(fs.readdirSync(path.join(f.dir, 'tasks')), []);
  }
});

test('拒绝原始输入、受管目录和任意 renderer 输出路径', async (t) => {
  const f = await createReviewFixture(t); const s = setup(f);
  assert.equal((await s.handler({ ...f.request, outputPath: s.output })).code, 'vcc-review-request-invalid');
  for (const filePath of [f.filePath, path.join(f.archiveRoot, '不能覆盖.xlsx')]) {
    s.state.choose = () => ({ filePath });
    assert.equal((await s.handler()).code, 'vcc-review-target-protected');
  }
  // 存档关系丢失、原件又被改名：按路径认不出来，仍按导入时的内容指纹拦下。
  f.db.prepare('UPDATE vcc_fin_op_import_sources SET archive_artifact_id=NULL,bound_at=NULL').run();
  const renamed = path.join(path.dirname(s.output), '改名后的原表.xlsx'); fs.renameSync(f.filePath, renamed);
  const before = fs.readFileSync(renamed);
  s.state.choose = () => ({ filePath: renamed });
  assert.equal((await s.handler()).code, 'vcc-review-target-protected');
  // 旧版升级后连来源记录都没有：仍从存档批次取得指纹拦下。
  f.db.exec('PRAGMA foreign_keys=OFF; UPDATE vcc_fin_op_effective_rows SET import_source_id=NULL; DELETE FROM vcc_fin_op_import_sources; PRAGMA foreign_keys=ON');
  assert.equal((await s.handler()).code, 'vcc-review-target-protected');
  assert.deepEqual(fs.readFileSync(renamed), before);
  s.state.choose = () => ({ filePath: s.output });
  assert.equal((await s.handler()).status, 'success');
});

test('取消后的清理失败必须显示错误与残留路径，不能返回已取消掩盖残留文件', async (t) => {
  const f = await createReviewFixture(t);
  const s = setup(f, { cancelTimeoutMs: 5, reviewWorkerFactory() {
    return new Worker("require('node:worker_threads').parentPort.on('message', () => {});", { eval: true });
  } });
  forbidDml(f.db);
  const remove = fs.rmSync;
  const mockedRemove = t.mock.method(fs, 'rmSync', (target, options) => {
    if (path.dirname(target) === path.join(f.dir, 'tasks')) throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
    return remove(target, options);
  });
  let cancellation;
  s.state.onProgress = (p) => {
    if (p.phase === 'preparing-result') cancellation = new Promise((resolve, reject) => setImmediate(() => {
      s.service.cancelActiveTask().then(resolve, reject);
    }));
  };
  const response = await s.handler();
  assert.equal(response.status, 'error'); assert.equal(response.code, 'vcc-review-cleanup-failed');
  assert.equal((await cancellation).code, 'vcc-review-cleanup-failed');
  assert.equal(response.recoveryPaths.length, 1); assert.ok(fs.existsSync(response.recoveryPaths[0]));
  assert.ok(response.detailLines.some((line) => line.includes('injected EACCES')));
  assert.equal(s.service._taskStateForTests().active, false); assert.equal(fs.existsSync(s.output), false);
  mockedRemove.mock.restore(); remove(response.recoveryPaths[0], { recursive: true, force: true });
});

test('附带差异明细：请求键经真实 Worker 生效，结果带明细行数；键类型不对时拒绝', async (t) => {
  const f = await createReviewFixture(t); const s = setup(f); forbidDml(f.db);
  const response = await s.handler({ ...f.request, includeDifferenceDetails: true });
  assert.equal(response.status, 'success', JSON.stringify(response));
  assert.deepEqual([response.sheetCount, response.differenceDetailsIncluded, response.detailSheetCount, response.detailRowCount], [2, true, 1, 10]);
  const phases = [...new Set(s.state.progress.map((p) => p.phase))];
  for (const phase of ['preparing-details', 'writing-details', 'validating-details']) assert.ok(phases.includes(phase), phase);
  const finalWrite = s.state.progress.filter((p) => p.phase === 'writing-details').at(-1);
  assert.deepEqual([finalWrite.rows, finalWrite.totalRows], [10, 10]);
  fs.unlinkSync(s.output);
  const plain = await s.handler({ ...f.request, includeDifferenceDetails: false });
  assert.deepEqual([plain.status, plain.sheetCount, plain.differenceDetailsIncluded, plain.detailRowCount], ['success', 1, false, 0]);
  for (const includeDifferenceDetails of ['true', 1, null]) {
    const rejected = await s.handler({ ...f.request, includeDifferenceDetails });
    assert.equal(rejected.status, 'error', String(includeDifferenceDetails));
  }
});
