'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');
const { DatabaseSync } = require('node:sqlite');
const { ensureVccFinancialOpTablesSupport } = require('../../../../src/backend/vcc-financial-op-db/migrations');
const { createArchiveRepository } = require('../../../../src/backend/database/archive-repository');
const { SOURCE_TYPES: T, SUPPORTED_CURRENCIES, SYSTEM_OP_HEADERS, getSourceDefinition } = require('../../../../src/backend/vcc-financial-op/definitions');
const { inspectWorkbookImportPlan, resolveImportPlan } = require('../../../../src/backend/vcc-financial-op/workbook-import-plan');
const { buildMemberFiles, handoffMetadata, readHandoffMetadata } = require('../../../../src/backend/vcc-financial-op/import-handoff');
const { importFiles } = require('../../../../src/backend/vcc-financial-op/import-service');
const { reconcileVccImportArchiveLineage } = require('../../../../src/main-process/vcc-financial-op-archive-lineage');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcc-multisheet-'));
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec("CREATE TABLE app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT, updated_at TEXT DEFAULT (datetime('now')))");
  ensureVccFinancialOpTablesSupport(db, { autoUpgradeEmptyV1: true });
  const archive = createArchiveRepository(db); archive.ensureSchema();
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { db, archive, dir };
}
function detail(id = '001') { return { 订单号: id, BillDate: '2026-06-09', 业务部门: 'VCC', 对手部门: 'OPS',
  业务子类型: '充值', 出入方向: 'in', 公司主体: '甲', 我方币种: 'USD', 我方到账金额: '10.25' }; }
function system(subject, currencies = SUPPORTED_CURRENCIES) {
  return currencies.map((币种) => ({ 账单日期: '2026-06-30', 主体: subject, 业务部门: 'VCC', 币种,
    财务余额: '12.34', 财务主体余额: '12.34', 创建时间: '2026-07-01 00:00:00' }));
}
function write(dir, sheets, name = 'mixed.xlsx', options = {}) {
  const book = XLSX.utils.book_new();
  for (const sheet of sheets) {
    const headers = sheet.type === T.SYSTEM_OP ? SYSTEM_OP_HEADERS : getSourceDefinition(sheet.type).headers;
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
      ...(sheet.leading || []), headers, ...sheet.rows.map((row) => headers.map((header) => row[header] ?? ''))
    ], options), sheet.name);
  }
  const filePath = path.join(dir, name); XLSX.writeFile(book, filePath, options); return filePath;
}
async function prepare(f, paths, taskRunId = 'multi-task') {
  const plan = await inspectWorkbookImportPlan(paths);
  const files = buildMemberFiles(resolveImportPlan(plan, { planId: plan.planId, excludedSheetIds: [] }));
  const batch = f.archive.createBatch({ moduleId: 'vcc-financial-op', moduleCode: 'VCCFINOP', moduleName: 'VCC',
    operationKey: taskRunId, taskKey: 'vccFinancialOp:import:apply', taskRunId, parentRunId: taskRunId,
    localDate: '2026-09-18', retentionUntil: '2026-11-17' }).batch;
  f.db.prepare('UPDATE archive_batches SET task_run_id = ?, task_key = ? WHERE id = ?').run(taskRunId, 'vccFinancialOp:import:apply', batch.id);
  for (const [index, file] of files.entries()) {
    const artifact = f.archive.addArtifact(batch.id, { artifactKey: `input:${index}`, direction: 'input', role: 'input',
      sourceOperation: 'vccFinancialOp:import:apply', originalName: file.fileName, sourcePath: file.filePath,
      metadata: handoffMetadata(file, taskRunId) });
    f.archive.startArtifactAttempt(artifact.id);
    f.archive.completeArtifact(artifact.id, { sha256: file.sha256, sizeBytes: file.sizeBytes,
      relativePath: `blobs/${file.sha256}`, fingerprint: { sizeBytes: file.sizeBytes, mtimeMs: 1, ctimeMs: 1, ino: '1' } });
    file.archiveArtifactId = artifact.id;
  }
  return { db: f.db, targetMonth: '2026-06', batchId: taskRunId, files, noDisputeDeclared: true,
    archiveHandoffFiles: { version: 2, taskRunId, files } };
}

function observeSystemReader(t, observe) {
  const richReader = require('../../../../src/backend/xlsx/rich-workbook');
  const originalOpen = richReader.openRichWorkbook;
  const open = t.mock.method(richReader, 'openRichWorkbook', async (...args) => {
    const reader = await originalOpen(...args);
    observe('open', args[0]);
    return { ...reader, async close() {
      observe('close-start', args[0]);
      await reader.close();
      observe('close-complete', args[0]);
    } };
  });
  const modules = ['system-op-importer', 'import-service'].map((name) =>
    require.resolve('../../../../src/backend/vcc-financial-op/' + name));
  const cached = modules.map((name) => require.cache[name]);
  try {
    for (const name of modules) delete require.cache[name];
    return require(modules[1]).importFiles;
  } finally {
    modules.forEach((name, index) => { require.cache[name] = cached[index]; });
    open.mock.restore();
  }
}

test('系统 OP 异步关闭期间收到取消：不提交当前组，保留前组并停止后续工作', async (t) => {
  for (const scenario of ['仅系统 OP', '前组已提交且后组未执行', '取消后不再打开下一个文件']) {
    await t.test(scenario, async (t) => {
      const f = fixture(t), hasPrior = scenario === '前组已提交且后组未执行';
      const sheets = [
        ...(hasPrior ? [{ name: '已提交充值', type: T.RECHARGE, rows: [detail()] }] : []),
        { name: '系统', type: T.SYSTEM_OP, rows: system('甲') },
        ...(hasPrior ? [{ name: '未执行通道', type: T.CHANNEL, rows: [{ 渠道订单号: 'channel-1',
          账单日期: '2026-06-10', 通道名称: 'CITI', 交易金额: '100', 交易币种: 'USD', 借贷方向: 'in' }] }] : [])
      ];
      const first = write(f.dir, sheets), files = [first];
      if (scenario === '取消后不再打开下一个文件') files.push(write(f.dir,
        [{ name: '后续系统', type: T.SYSTEM_OP, rows: system('乙') }], 'second.xlsx'));
      const request = await prepare(f, files), events = [], progress = [];
      let cancelled = false, priorRows;
      const observe = (event, filePath = first) => events.push({ event, filePath, cancelled,
        snapshots: f.db.prepare('SELECT COUNT(*) n FROM vcc_fin_op_system_snapshots').get().n });
      const importObserved = observeSystemReader(t, observe);
      request.shouldCancel = () => cancelled;
      request.onProgress = (p) => {
        progress.push(p);
        if (p.phase === 'reading' && p.sourceType === T.SYSTEM_OP && !priorRows) {
          priorRows = f.db.prepare('SELECT * FROM vcc_fin_op_effective_rows ORDER BY id').all();
          observe('last-reading');
          setImmediate(() => { cancelled = true; observe('cancel-delivered'); });
        }
      };
      let caught;
      try { await importObserved(request); } catch (error) { caught = error; }
      const index = (event) => events.findIndex((item) => item.event === event);
      assert.ok(index('close-start') < index('cancel-delivered'));
      assert.ok(index('cancel-delivered') < index('close-complete'));
      assert.equal(f.db.prepare('SELECT COUNT(*) n FROM vcc_fin_op_system_snapshots').get().n, 0);
      assert.equal(f.db.prepare('SELECT COUNT(*) n FROM vcc_fin_op_system_snapshot_attempts').get().n, 0);
      assert.equal(caught?.code, 'vcc-import-cancelled');
      assert.equal(caught.partialResult.partialCommitted, hasPrior);
      assert.deepEqual(caught.partialResult.records.map((r) => [r.sourceType, r.status, r.insertedCount]), [
        ...(hasPrior ? [[T.RECHARGE, 'success', 1]] : []),
        [T.SYSTEM_OP, 'failed_validation', 0],
        ...(hasPrior ? [[T.CHANNEL, 'failed_validation', 0]] : [])
      ]);
      assert.deepEqual(f.db.prepare('SELECT * FROM vcc_fin_op_effective_rows ORDER BY id').all(), priorRows);
      assert.equal(priorRows.length, hasPrior ? 1 : 0);
      assert.deepEqual(events.filter((event) => event.event === 'open').map((event) => event.filePath), [first]);
      assert.ok(!progress.some((p) => p.sourceType === T.CHANNEL || p.phase === 'summarizing'));
      assert.equal(f.db.prepare('SELECT status FROM vcc_fin_op_import_batches WHERE id=?').get(request.batchId).status, 'failed');
    });
  }
});

test('读取阶段内存不足时中止整次导入：已写入的原表保留，当前和后面的原表都不写入', async (t) => {
  const channel = { name: '通道', type: T.CHANNEL, rows: [{ 渠道订单号: 'channel-1',
    账单日期: '2026-06-10', 通道名称: 'CITI', 交易金额: '100', 交易币种: 'USD', 借贷方向: 'in' }] };
  const systemOp = { name: '系统', type: T.SYSTEM_OP, rows: system('甲') };
  for (const code of ['EXECUTION_MEMORY_LIMIT_EXCEEDED', 'EXECUTION_SYSTEM_MEMORY_PRESSURE']) {
    for (const rest of [[channel, systemOp], [systemOp, channel]]) {
      await t.test(`${code} 发生在${rest[0].name}`, async (t) => {
        const f = fixture(t);
        const request = await prepare(f, [write(f.dir, [{ name: '充值', type: T.RECHARGE, rows: [detail()] }, ...rest])]);
        let failures = 0;
        const rechargeStored = f.db.prepare("SELECT COUNT(*) AS n FROM vcc_fin_op_import_records WHERE source_type = ? AND status = 'success'");
        request.checkMemory = () => {
          if (rechargeStored.get(T.RECHARGE).n === 0) return;
          failures += 1;
          throw Object.assign(new Error('内存不足'), { code });
        };
        await assert.rejects(importFiles(request), (error) => error.code === code
          && error.partialResult.partialCommitted === true
          && error.partialResult.records.map((record) => record.status).join() === 'success,failed_validation,failed_validation');
        assert.equal(failures, 1, '中止后不再读取后面的原表');
        assert.deepEqual(f.db.prepare('SELECT source_type FROM vcc_fin_op_effective_rows').all().map((row) => row.source_type), [T.RECHARGE]);
        assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM vcc_fin_op_system_snapshots').get().n, 0);
        assert.equal(f.db.prepare('SELECT status FROM vcc_fin_op_import_batches').get().status, 'failed');
      });
    }
  }
});

test('载入共享字符串、逐行读取和开始写入之前都检查内存；开始写入之后不再检查', async (t) => {
  // 共享字符串与行数都大到要分多块读取，读取途中必须检查不止一次。
  const many = Array.from({ length: 1500 }, (_item, index) => detail(`K-${index}-${'长文本'.repeat(20)}`));
  const padded = [...system('甲'), ...Array.from({ length: 200 }, () => ({}))];
  for (const [type, sheet, minimum] of [[T.RECHARGE, { name: '充值', type: T.RECHARGE, rows: many }, 1500], [T.SYSTEM_OP, { name: '系统', type: T.SYSTEM_OP, rows: padded }, 4]]) {
    const attempt = async (checkMemory) => {
      const f = fixture(t);
      const request = await prepare(f, [write(f.dir, [sheet], 'shared.xlsx', { bookSST: true })]);
      const writing = () => f.db.prepare('SELECT COUNT(*) AS n FROM vcc_fin_op_datasets').get().n > 0;
      return { f, outcome: await importFiles({ ...request, checkMemory: () => { assert.equal(writing(), false); checkMemory(); } }).then(
        (result) => ({ result }), (error) => ({ error })) };
    };
    let checks = 0;
    const complete = await attempt(() => { checks += 1; });
    assert.equal(complete.outcome.result.status, 'success');
    assert.ok(checks >= minimum, `${type} 检查了 ${checks} 次`);
    for (const at of [1, 2, Math.floor(checks / 2), checks]) {
      let calls = 0;
      const { f, outcome } = await attempt(() => { calls += 1; if (calls === at) throw Object.assign(new Error('内存不足'), { code: 'EXECUTION_SYSTEM_MEMORY_PRESSURE' }); });
      assert.equal(outcome.error?.code, 'EXECUTION_SYSTEM_MEMORY_PRESSURE', `${type} 第 ${at} 次`);
      assert.equal(outcome.error.partialResult.partialCommitted, false);
      assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM vcc_fin_op_datasets').get().n, 0);
      assert.equal(f.db.prepare('SELECT status FROM vcc_fin_op_import_batches').get().status, 'failed');
    }
  }
});

test('载入共享字符串途中也能取消正式导入', async (t) => {
  const f = fixture(t);
  const request = await prepare(f, [write(f.dir, [{ name: '充值', type: T.RECHARGE, rows: [detail()] }], 'shared.xlsx', { bookSST: true })]);
  const opening = [];
  request.shouldCancel = () => {
    const inside = /workbook-parts/.test(new Error().stack);
    if (inside) opening.push(true);
    return inside;
  };
  await assert.rejects(importFiles(request), { code: 'vcc-import-cancelled' });
  assert.ok(opening.length > 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM vcc_fin_op_effective_rows').get().n, 0);
});

test('系统 OP 最后一次读取进度同步取消，仍先完成 Reader 关闭再收口', async (t) => {
  const f = fixture(t), file = write(f.dir, [{ name: '系统', type: T.SYSTEM_OP, rows: system('甲') }]);
  const request = await prepare(f, [file]), events = [];
  const importObserved = observeSystemReader(t, (event) => events.push(event));
  let cancelled = false;
  request.shouldCancel = () => cancelled;
  request.onProgress = (p) => { if (p.phase === 'reading') cancelled = true; };
  await assert.rejects(importObserved(request), { code: 'vcc-import-cancelled' });
  assert.deepEqual(events, ['open', 'close-start', 'close-complete']);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM vcc_fin_op_system_snapshots').get().n, 0);
});

test('同类型跨 Sheet 幂等、多 Sheet 通道及混合原件共享；来源 hold 在首行读取前已齐全', async (t) => {
  const f = fixture(t);
  const channel = { 渠道订单号: 'channel-1', 账单日期: '2026-06-10', 通道名称: 'CITI', 交易金额: '100', 交易币种: 'USD', 借贷方向: 'in' };
  const file = write(f.dir, [
    { name: '充值一', type: T.RECHARGE, rows: [detail()] },
    { name: '甲', type: T.CHANNEL, rows: [channel] },
    { name: '充值二', type: T.RECHARGE, leading: [['说明']], rows: [detail(), detail('002')] },
    { name: '乙', type: T.CHANNEL, rows: [{ ...channel, 渠道订单号: 'channel-2' }] }
  ]);
  const request = await prepare(f, [file]);
  let checked = false;
  request.onProgress = () => {
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM archive_artifact_holds').get().n, 2); checked = true;
  };
  const result = await importFiles(request);
  assert.equal(result.physicalFileCount, 1); assert.equal(result.businessSheetCount, 4); assert.ok(checked);
  assert.deepEqual(result.records.map((r) => [r.sourceType, r.insertedCount, r.skippedCount]), [[T.RECHARGE, 2, 1], [T.CHANNEL, 2, 0]]);
  const sources = f.db.prepare('SELECT archive_artifact_id FROM vcc_fin_op_import_sources').all();
  assert.equal(sources.length, 2); assert.equal(sources[0].archive_artifact_id, sources[1].archive_artifact_id);
  assert.deepEqual(f.db.prepare('SELECT subject, sheet_name FROM vcc_fin_op_effective_rows WHERE source_type = ? ORDER BY id').all(T.CHANNEL).map((r) => [r.subject, r.sheet_name]), [['PPHK', '甲'], ['PPHK', '乙']]);
  assert.equal(f.db.prepare('SELECT source_row FROM vcc_fin_op_effective_rows WHERE idempotency_key = ?').get('002').source_row, 4);
  assert.equal(reconcileVccImportArchiveLineage({ db: f.db, archiveRepository: f.archive }).failed, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM archive_artifact_holds').get().n, 2);
  f.db.prepare('DELETE FROM vcc_fin_op_effective_rows WHERE source_type = ?').run(T.CHANNEL);
  reconcileVccImportArchiveLineage({ db: f.db, archiveRepository: f.archive });
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM archive_artifact_holds').get().n, 1);
});

test('RV02：完整甲、八币种乙、充值各 Sheet 独立，乙缺的币种按 0 入库，系统组精确计数并保留 18 条实际读取行', async (t) => {
  const f = fixture(t);
  const file = write(f.dir, [{ name: 'A', type: T.SYSTEM_OP, rows: system('甲') },
    { name: 'B', type: T.SYSTEM_OP, rows: system('乙', SUPPORTED_CURRENCIES.slice(0, 8)) },
    { name: 'C', type: T.RECHARGE, rows: [detail()] }]);
  const request = await prepare(f, [file]);
  const progress = []; request.onProgress = (p) => progress.push(p);
  const result = await importFiles(request);
  const row = result.records[0];
  assert.deepEqual([row.rawCount, row.insertedCount, row.formatErrorCount, row.skippedCount, row.rolledBackCount, row.status], [2, 2, 0, 0, 0, 'success']);
  assert.deepEqual(row.zeroFills, [{ subject: '乙', currencies: [SUPPORTED_CURRENCIES[8]] }]);
  assert.equal(result.records[1].insertedCount, 1); assert.equal(result.status, 'success');
  assert.equal(Math.max(...progress.filter((p) => p.sourceType === T.SYSTEM_OP).map((p) => p.rows)), 17);
  assert.equal(Math.max(...progress.filter((p) => p.sourceType === T.RECHARGE).map((p) => p.rows)), 1);
});

test('系统 OP 无目标账期也保留扫描行数和 Sheet 进度，其他类型照常提交', async (t) => {
  const f = fixture(t);
  const file = write(f.dir, [{ name: '旧账期', type: T.SYSTEM_OP, rows: system('甲').map((row) => ({ ...row, 账单日期: '2026-05-31' })) },
    { name: '充值', type: T.RECHARGE, rows: [detail()] }]);
  const request = await prepare(f, [file]), progress = []; request.onProgress = (value) => progress.push(value);
  const result = await importFiles(request);
  assert.equal(result.status, 'completed_with_errors');
  assert.deepEqual(result.records.map((r) => [r.sourceType, r.status, r.insertedCount]), [[T.SYSTEM_OP, 'failed_validation', 0], [T.RECHARGE, 'success', 1]]);
  assert.equal(result.readRowCount, 10); assert.equal(progress.at(-1).rows, 10);
  const systemRead = progress.filter((p) => p.phase === 'reading' && p.sourceType === T.SYSTEM_OP);
  assert.deepEqual(systemRead.map((p) => [p.sourceFile, p.sheetName, p.rows]), [['mixed.xlsx', '旧账期', 9]]);
});

test('失败和解析成功的系统 OP Sheet 跨文件累计读取量，整组回滚也保留计数', async (t) => {
  const f = fixture(t), oldRows = system('甲').map((row) => ({ ...row, 账单日期: '2026-05-31' }));
  const first = write(f.dir, [{ name: '旧一', type: T.SYSTEM_OP, rows: oldRows }, { name: '正常', type: T.SYSTEM_OP, rows: system('乙') }], 'first.xlsx');
  const second = write(f.dir, [{ name: '旧二', type: T.SYSTEM_OP, rows: oldRows }, { name: '充值', type: T.RECHARGE, rows: [detail()] }], 'second.xlsx');
  const request = await prepare(f, [first, second]), progress = []; request.onProgress = (value) => progress.push(value);
  const result = await importFiles(request);
  assert.equal(result.physicalFileCount, 2); assert.equal(result.businessSheetCount, 4);
  assert.equal(result.readRowCount, 28); assert.equal(progress.at(-1).rows, 28);
  const systemRead = progress.filter((p) => p.phase === 'reading' && p.sourceType === T.SYSTEM_OP);
  assert.deepEqual(systemRead.map((p) => [p.sourceFile, p.sheetName, p.rows]), [['first.xlsx', '旧一', 9], ['first.xlsx', '正常', 18], ['second.xlsx', '旧二', 27]]);
  const systemRecord = result.records.find((r) => r.sourceType === T.SYSTEM_OP);
  assert.deepEqual([systemRecord.status, systemRecord.insertedCount, systemRecord.rolledBackCount], ['failed_validation', 0, 1]);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM vcc_fin_op_system_snapshots').get().n, 0);
  assert.equal(result.records.find((r) => r.sourceType === T.RECHARGE).insertedCount, 1);
});

test('系统 OP 扫描中断仍上报已完成数据行，不把未读尾部或表头计入', async (t) => {
  const { openRichWorkbook } = require('../../../../src/backend/xlsx/rich-workbook');
  const { readSystemOpSheetCandidates } = require('../../../../src/backend/vcc-financial-op/system-op-importer');
  const f = fixture(t), file = write(f.dir, [{ name: '系统', type: T.SYSTEM_OP, rows: system('甲') }]);
  const reader = await openRichWorkbook(file), progress = [];
  const failure = new Error('injected scan failure');
  try {
    await assert.rejects(readSystemOpSheetCandidates({ filePath: file, fileName: 'mixed.xlsx' },
      { sheetIndex: 0, sheetName: '系统', headerRow: 1 }, '2026-06', {
        sheets: reader.sheets, date1904: reader.date1904,
        scanSheet(index, onRow) { return reader.scanSheet(index, (row) => {
          if (row.rowIndex === 6) throw failure;
          onRow(row);
        }); }
      }, { onReadProgress: (rows) => progress.push(rows) }), (error) => error === failure);
    assert.deepEqual(progress, [4]);
  } finally { await reader.close(); }
});

test('同主体九币种跨 Sheet 拆分，或八币种与完整候选并存：各 Sheet 各自补零后内容不同，按冲突拦下，不拼接补救', async (t) => {
  for (const complete of [false, true]) {
    const f = fixture(t);
    const file = write(f.dir, [{ name: '碎片', type: T.SYSTEM_OP, rows: system('甲', SUPPORTED_CURRENCIES.slice(0, 8)) },
      { name: '第二页', type: T.SYSTEM_OP, rows: system('甲', complete ? SUPPORTED_CURRENCIES : ['USD']) },
      { name: '正常', type: T.SYSTEM_OP, rows: system('乙') }]);
    const result = await importFiles(await prepare(f, [file]));
    assert.equal(result.records[0].conflictCount, 2); assert.equal(result.records[0].insertedCount, 1);
    assert.deepEqual(result.records[0].zeroFills, []);
    assert.deepEqual(f.db.prepare('SELECT subject FROM vcc_fin_op_system_snapshots').all().map((r) => r.subject), ['乙']);
  }
});

test('未知主体按 Sheet 计数；主体成员或持久 metadata 损坏时来源和 hold 创建一起回滚', async (t) => {
  const f = fixture(t);
  const file = write(f.dir, [{ name: '空一', type: T.SYSTEM_OP, rows: system('', ['USD']) },
    { name: '空二', type: T.SYSTEM_OP, rows: system('', ['USD']) },
    { name: '正常', type: T.SYSTEM_OP, rows: system('乙') }]);
  const request = await prepare(f, [file]);
  const result = await importFiles(request);
  assert.equal(result.records[0].formatErrorCount, 2); assert.equal(result.records[0].insertedCount, 1);
  const second = await prepare(f, [file], 'corrupt-task');
  f.db.prepare("UPDATE archive_artifacts SET metadata_json = '{}' WHERE id = ?").run(second.files[0].archiveArtifactId);
  await assert.rejects(importFiles(second), { code: 'vcc-import-handoff-mismatch' });
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM vcc_fin_op_import_batches WHERE id = ?').get('corrupt-task').n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM archive_artifact_holds WHERE artifact_id = ?').get(second.files[0].archiveArtifactId).n, 0);
});

test('v3.2.28 及以前带通道主体的成员清单：摘要按当时的算法核对通过，主体原样读出', () => {
  // 摘要由 v3.2.28 的 membersDigest 生成；改动清单规范化会使历史月份的存档原件全部无法使用。
  const members = [
    { sourceType: T.RECHARGE, sourceOrdinal: 1, sheets: [{ sheetName: '充值', sheetIndex: 1, headerRow: 1, rawContractVersion: 1 }] },
    { sourceType: T.CHANNEL, sourceOrdinal: 1, sheets: [
      { sheetName: '通道A', sheetIndex: 0, headerRow: 1, rawContractVersion: 1, subject: 'PPHK' },
      { sheetName: '通道B', sheetIndex: 2, headerRow: 3, rawContractVersion: 1, subject: 'PPUK' }
    ] }
  ];
  const metadata = { vccImportHandoffVersion: 2, vccTaskRunId: 'task', vccImportBatchId: 'task', vccPhysicalFileId: 'file',
    vccSourceSha256: 'a'.repeat(64), vccSourceSizeBytes: 10, vccSourceMembers: members,
    vccMembersDigest: '45105ba0eed45090689c01bc4976f5edacbbe30f631a9076d78bb82471c16e9f' };
  const channel = readHandoffMetadata(metadata).vccSourceMembers.find((member) => member.sourceType === T.CHANNEL);
  assert.deepEqual(channel.sheets.map((sheet) => sheet.subject), ['PPHK', 'PPUK']);
});

test('不同输入文件同名同内容：存档共用 Blob 后仍按两个物理来源导入和幂等', async (t) => {
  const f = fixture(t);
  const file = write(f.dir, [{ name: '充值', type: T.RECHARGE, rows: [detail()] }]);
  fs.mkdirSync(path.join(f.dir, '副本'));
  const copy = path.join(f.dir, '副本', path.basename(file)); fs.copyFileSync(file, copy);
  const request = await prepare(f, [file, copy]);
  assert.notEqual(request.files[0].physicalFileId, request.files[1].physicalFileId);
  assert.notEqual(request.files[0].archiveArtifactId, request.files[1].archiveArtifactId);
  // Main resolves both distinct artifacts to the same content-addressed Blob.
  request.files[1].filePath = request.files[0].filePath;
  const result = await importFiles(request);
  assert.equal(result.physicalFileCount, 2); assert.equal(result.businessSheetCount, 2); assert.equal(result.readRowCount, 2);
  assert.equal(result.records[0].insertedCount, 1); assert.equal(result.records[0].skippedCount, 1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM vcc_fin_op_import_sources').get().n, 2);
  assert.equal(reconcileVccImportArchiveLineage({ db: f.db, archiveRepository: f.archive }).failed, 0);
});


test('系统 OP 日期单元格与旧 Reader 等价，九币种快照正常导入', async (t) => {
  const f = fixture(t);
  const rows = system('甲').map((row) => ({ ...row, 账单日期: new Date('2026-06-30T00:00:00Z') }));
  const file = write(f.dir, [{ name: '系统 OP', type: T.SYSTEM_OP, rows }], 'date.xlsx', { cellDates: true });
  const { readSystemOpSnapshotCandidates } = require('../../../../src/backend/vcc-financial-op/system-op-importer');
  const legacy = readSystemOpSnapshotCandidates(file, '2026-06');
  assert.equal(legacy.snapshots.length, 1); assert.equal(legacy.validationErrors.length, 0);
  const result = await importFiles(await prepare(f, [file]));
  assert.equal(result.records[0].status, 'success'); assert.equal(result.records[0].insertedCount, 1);
  assert.equal(result.readRowCount, 9);
  const snapshot = f.db.prepare('SELECT content_hash,raw_json FROM vcc_fin_op_system_snapshots').get();
  assert.equal(snapshot.content_hash, legacy.snapshots[0].contentHash);
  assert.deepEqual(JSON.parse(snapshot.raw_json).rows.map((row) => row.rawValues),
    JSON.parse(legacy.snapshots[0].rawJson).rows.map((row) => row.rawValues));
});

test('表头位于预览窗口外：混合类型导入后原表、校验表仍按持久成员定位', async (t) => {
  const f = fixture(t);
  const file = write(f.dir, [
    { name: '充值', type: T.RECHARGE, leading: Array.from({ length: 221 }, (_, i) => ['说明' + i]), rows: [detail()] },
    { name: '系统 OP', type: T.SYSTEM_OP, leading: Array.from({ length: 220 }, (_, i) => ['说明' + i]), rows: system('甲') }
  ]);
  const request = await prepare(f, [file]);
  assert.deepEqual(request.files[0].sheets.map((sheet) => [sheet.status, sheet.headerRow]), [['ready', 222], ['ready', 221]]);
  const imported = await importFiles(request);
  assert.deepEqual(imported.records.map((record) => [record.status, record.insertedCount]), [['success', 1], ['success', 1]]);
  const { writeDatasetWorkbook } = require('../../../../src/main-process/vcc-financial-op-dataset-writer');
  const archiveSources = f.db.prepare('SELECT * FROM vcc_fin_op_import_sources').all().map((s) => ({
    sourceId: s.id, filePath: file, fileName: s.source_file_name, sha256: s.source_sha256, sizeBytes: s.source_size_bytes
  }));
  for (const sourceType of [T.RECHARGE, T.SYSTEM_OP]) {
    for (const targetKind of ['raw', 'check']) {
      const outputPath = path.join(f.dir, sourceType + '-' + targetKind + '.xlsx');
      const exported = await writeDatasetWorkbook({ db: f.db, targetMonth: '2026-06', sourceType, targetKind, outputPath, archiveSources });
      assert.equal(exported.dataCount, sourceType === T.SYSTEM_OP ? 9 : 1);
      const actual = XLSX.readFile(outputPath);
      const values = XLSX.utils.sheet_to_json(actual.Sheets[actual.SheetNames[0]], { header: 1 });
      assert.equal(values.length, sourceType === T.SYSTEM_OP ? 10 : 2);
    }
  }
  const artifactId = request.files[0].archiveArtifactId;
  const metadata = f.archive.getArtifact(artifactId).metadata;
  metadata.vccSourceMembers.find((member) => member.sourceType === T.RECHARGE).sheets[0].headerRow -= 1;
  metadata.vccMembersDigest = require('../../../../src/backend/vcc-financial-op/import-handoff').membersDigest(metadata.vccSourceMembers);
  f.db.prepare('UPDATE archive_artifacts SET metadata_json=? WHERE id=?').run(JSON.stringify(metadata), artifactId);
  await assert.rejects(writeDatasetWorkbook({ db: f.db, targetMonth: '2026-06', sourceType: T.RECHARGE,
    targetKind: 'raw', outputPath: path.join(f.dir, 'wrong-header.xlsx'), archiveSources }), /表头/);
});
