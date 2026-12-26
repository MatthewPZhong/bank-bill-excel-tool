'use strict';

// 平盘订单销账处理·大数据量的做法（一张表上千万行也能跑）：
//   运行时落盘分区配对、结果用整表 SQL 生成——须与原先放在内存里的逐行做法得出同样的结果；
//   一张表可由多个 xlsx 文件合成导入；导出超过单个文件的行数上限时拆成多个文件。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const ExcelJS = require('exceljs');
const { ensurePositionReconSupport } = require('../../../src/backend/database/migrations');
const { createPositionReconRepository } = require('../../../src/backend/database/position-recon-repository');
const { createPositionReconService, naturalCompare } = require('../../../src/main-process/position-recon/service');
const { runPairing } = require('../../../src/main-process/position-recon/run-task');
const { resumable, runExport } = require('../../../src/main-process/position-recon/export-task');
const {
  WRITEOFF_HEADERS, STATEMENT_HEADERS, REPAIR_HEADERS, PENDING_SHEETS, INPUT_KINDS, INPUT_HEADERS, AMOUNT_HEADERS, DATE_HEADERS, W, RESULT_UNPROCESSED
} = require('../../../src/backend/position-recon/definitions');
const { textOf } = require('../../../src/backend/position-recon/cells');
const { DDL, seqOf, locateSeq, createFile, copyForRewrite, openReadonly, writeMeta, readMeta } = require('../../../src/backend/position-recon/files');
const { normalizeConfig } = require('../../../src/backend/position-recon/match-rules');
const { buildRowView } = require('../../../src/backend/position-recon/pairing');
const { rebuildResultTables } = require('../../../src/backend/position-recon/result-tables');
const { referencePairRows, referenceResultTables } = require('../../helpers/position-recon-reference-pairing');
const { randomOf, pick, randomCells, randomProfile } = require('../../helpers/position-recon-random');

const noCancel = { checkCancel() {} };
function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 直接造两份输入数据文件（不经 xlsx）：全量表 count 行，分在两个“文件”里（行号跨文件）；对账单若干行。
function buildInputFiles(dir, random, count) {
  const sourcePath = path.join(dir, 'source.sqlite');
  const statementPath = path.join(dir, 'statement.sqlite');
  const sourceRows = [];
  const source = createFile(sourcePath);
  source.exec(`${DDL.meta}; ${DDL.inputRows}; BEGIN`);
  const insert = source.prepare('INSERT INTO rows (seq, k1, k2, k3, flag, cells) VALUES (?, ?, ?, ?, ?, ?)');
  const half = Math.ceil(count / 2);
  for (let index = 0; index < count; index += 1) {
    const seq = index < half ? seqOf(0, index + 2) : seqOf(1, index - half + 2);
    const cells = randomCells(random, index + 2);
    sourceRows.push({ seq, cells });
    insert.run(seq, textOf(cells[W.channel]), textOf(cells[W.orderNo]), textOf(cells[W.bizKey]), textOf(cells[W.result]) === RESULT_UNPROCESSED ? 1 : 0,
      JSON.stringify(cells));
  }
  writeMeta(source, { kind: INPUT_KINDS.SOURCE });
  source.exec('COMMIT');
  source.close();

  const orders = new Map();
  const keysOf = Map.groupBy(sourceRows, (row) => textOf(row.cells[W.orderNo]));
  const statementRows = [];
  const statement = createFile(statementPath);
  statement.exec(`${DDL.meta}; ${DDL.inputRows}; ${DDL.inputOrders}; BEGIN`);
  const insertStatement = statement.prepare('INSERT INTO rows (seq, k1, k2, k3, flag, cells) VALUES (?, ?, ?, NULL, NULL, ?)');
  for (let index = 0; index < Math.floor(count / 2); index += 1) {
    const channel = pick(random, ['JPM-US', 'CITI-SG', 'BOA-US', 'HSBC-GB']);
    const orderNo = random() < 0.1 ? '' : `O${Math.floor(random() * 40)}`;
    const remark = pick(random, ['R1', 'R2', '']);
    // BizId：大多指向这个订单号里的某一行全量表（文本、首尾带不换行空格、按别的形式存放），其余指向别的订单号的行、对不上或没有。
    const keyOf = (rows) => textOf(pick(random, rows).cells[W.bizKey]);
    const key = keyOf(keysOf.get(orderNo) || sourceRows);
    const bizId = pick(random, [key, key, `\u00a0${key} `, { v: key, f: '@', t: key }, keyOf(sourceRows), 'NO-SUCH-KEY', null]);
    const cells = STATEMENT_HEADERS.map((header) => ({ 换汇渠道: channel, 业务订单号: orderNo || null, 备注: remark || null, BizId: bizId }[header] ?? null));
    statementRows.push({ seq: index + 2, channel, orderNo });
    insertStatement.run(index + 2, channel, orderNo, JSON.stringify(cells));
    if (!orderNo) continue;
    if (orders.has(orderNo)) orders.get(orderNo).n += 1; else orders.set(orderNo, { remark, extension: '', n: 1 });
  }
  const insertOrder = statement.prepare('INSERT INTO orders (order_no, remark, extension, n) VALUES (?, ?, ?, ?)');
  for (const [orderNo, order] of orders) insertOrder.run(orderNo, order.remark, order.extension, order.n);
  writeMeta(statement, { kind: INPUT_KINDS.STATEMENT });
  statement.exec('COMMIT');
  statement.close();
  return { sourcePath, statementPath, sourceRows, statementRows, orders };
}

test('落盘分区配对、整表生成的结果与原先放在内存里的逐行做法一致（随机数据、随机配置、随机调整）', (t) => {
  const dir = tempDir(t, 'position-recon-scale-');
  let hits = 0;
  let unbalanced = 0;
  let shared = 0;
  let processed = 0;
  let split = 0;
  for (let seed = 1; seed <= 40; seed += 1) {
    const random = randomOf(seed * 7919);
    const work = path.join(dir, String(seed));
    fs.mkdirSync(work);
    const config = normalizeConfig({ general: randomProfile(random), channels: random() < 0.5 ? { 'CITI-SG': randomProfile(random) } : {} });
    const inputs = buildInputFiles(work, random, 40 + Math.floor(random() * 400));
    const channels = pick(random, [['JPM-US', 'CITI-SG'], ['JPM-US', 'CITI-SG', 'BOA-US', 'NONE-XX'], ['CITI-SG']]);
    const resultPath = path.join(work, 'run.sqlite');
    const stats = runPairing({ sourcePath: inputs.sourcePath, statementPath: inputs.statementPath, channels, config, resultPath }, noCancel);
    assert.deepEqual(fs.readdirSync(work).sort(), ['run.sqlite', 'source.sqlite', 'statement.sqlite'], '中间库用完即删');

    // 对照：所选渠道的行，备注、扩展信息按订单号从对账单带出，放在内存里整组配对。
    const selected = inputs.sourceRows.filter((row) => channels.includes(textOf(row.cells[W.channel])));
    const orderOf = (row) => inputs.orders.get(textOf(row.cells[W.orderNo])) || null;
    const views = selected.map((row) => buildRowView({ seq: row.seq, cells: row.cells, remark: orderOf(row) ? orderOf(row).remark : '',
      extension: orderOf(row) ? orderOf(row).extension : '' }));
    const expected = referencePairRows(views, { config });
    const db = openReadonly(resultPath);
    const actualRows = db.prepare(`SELECT seq, channel, biz_key AS bizKey, order_no AS orderNo, participated, hit, rule, pair_no AS pairNo, partner_seq AS partnerSeq,
      writeoff_type AS writeoffType, link_id AS linkId, remark, extension, statement_matches AS statementMatches, cells FROM writeoff_rows ORDER BY seq`).all()
      .map((row) => ({ ...row }));
    assert.deepEqual(actualRows, selected.map((row, index) => {
      const outcome = expected.outcomes.get(row.seq);
      const order = orderOf(row);
      return { seq: row.seq, channel: views[index].channel, bizKey: views[index].fields[W.bizKey], orderNo: views[index].fields[W.orderNo],
        participated: views[index].participated ? 1 : 0, hit: outcome ? outcome.hit : '', rule: outcome ? outcome.rule : '',
        pairNo: outcome ? outcome.pairNo : null, partnerSeq: outcome ? outcome.partnerSeq : null, writeoffType: outcome ? outcome.writeoffType : '',
        linkId: outcome ? outcome.linkId : '', remark: order ? order.remark : '', extension: order ? order.extension : '',
        statementMatches: order ? order.n : 0, cells: JSON.stringify(row.cells) };
    }), `seed ${seed}：writeoff_rows`);
    assert.deepEqual(db.prepare('SELECT seq, channel, order_no AS orderNo FROM statement_rows ORDER BY seq').all().map((row) => ({ ...row })),
      inputs.statementRows.filter((row) => channels.includes(row.channel)), `seed ${seed}：statement_rows`);
    assert.deepEqual([stats.precise, stats.fuzzy, stats.participated, stats.rows, stats.missed],
      [expected.stats.precise, expected.stats.fuzzy, expected.stats.participated, expected.stats.rows, expected.stats.missed], `seed ${seed}：统计`);
    assert.deepEqual(stats.emptyChannels, channels.filter((channel) => !selected.some((row) => textOf(row.cells[W.channel]) === channel)));
    assert.equal(stats.undated, views.filter((view) => view.participated && view.day === null).length);
    hits += expected.outcomes.size;
    db.close();

    // 结果表：先不带调整，再带随机调整（改值、新增、取消、填已用过的关联ID），未确认与已确认各算一遍。
    const participants = views.filter((view) => view.participated);
    const linkPool = [...new Set([...expected.outcomes.values()].map((outcome) => outcome.linkId))];
    for (const [round, confirmed] of [[0, false], [1, false], [2, true]]) {
      const copyPath = path.join(work, `copy-${round}.sqlite`);
      const copy = copyForRewrite(resultPath, copyPath);
      try {
        copy.exec('BEGIN');
        if (round > 0) {
          const insert = copy.prepare('INSERT OR IGNORE INTO adjustments (seq, biz_key, action, writeoff_type, link_id) VALUES (?, ?, ?, ?, ?)');
          for (let index = Math.floor(random() * 30); index > 0 && participants.length; index -= 1) {
            const view = pick(random, participants);
            const auto = expected.outcomes.get(view.seq);
            const kind = pick(random, ['cancel', 'same', 'set', 'set', 'reuse']);
            if (kind === 'cancel') insert.run(view.seq, view.fields[W.bizKey], 'cancel', '', '');
            else if (kind === 'same' && auto) insert.run(view.seq, view.fields[W.bizKey], 'set', auto.writeoffType, auto.linkId);
            else insert.run(view.seq, view.fields[W.bizKey], 'set', pick(random, ['其他', '交易对冲']),
              kind === 'reuse' && linkPool.length ? pick(random, linkPool) : `FIX${Math.floor(random() * 6)}`);
          }
        }
        const reference = referenceResultTables(copy, { confirmed });
        const rebuilt = rebuildResultTables(copy, { confirmed });
        copy.exec('COMMIT');
        assert.deepEqual(rebuilt, reference.stats, `seed ${seed} 第 ${round} 轮：统计`);
        assert.deepEqual(copy.prepare(`SELECT seq, channel, order_no AS orderNo, hit, pair_no AS pairNo, writeoff_type AS writeoffType, link_id AS linkId, adjusted
          FROM final_rows ORDER BY seq`).all().map((row) => ({ ...row })), [...reference.final.values()], `seed ${seed} 第 ${round} 轮：final_rows`);
        assert.deepEqual(copy.prepare(`SELECT seq, channel, process_status AS processStatus, hit_label AS hitLabel, confirm_status AS confirmStatus
          FROM matching_rows ORDER BY seq`).all().map((row) => ({ ...row })), [...reference.matching.values()], `seed ${seed} 第 ${round} 轮：matching_rows`);
        if (round === 0) assert.deepEqual(rebuilt, (({ emptyChannels: _empty, undated: _undated, ...rest }) => rest)(stats), '运行时算出的统计就是这一份');
        unbalanced += rebuilt.unbalancedLinkIds;
        shared += rebuilt.sharedLinkIds;
        processed += rebuilt.matchingProcessed;
        // 同一个订单号的平盘单，因为 BizId 指向不同的行而状态不同。
        split += copy.prepare(`SELECT COUNT(*) AS total FROM (SELECT 1 FROM matching_rows m JOIN statement_rows s ON s.seq = m.seq WHERE s.order_no <> ''
          GROUP BY s.order_no HAVING COUNT(DISTINCT m.process_status) > 1)`).get().total;
      } finally {
        copy.close();
      }
    }
  }
  // 数据确实走到了各种情形。
  assert.ok(hits > 1000 && unbalanced > 50 && shared > 20 && processed > 150 && split > 80,
    `hits ${hits} unbalanced ${unbalanced} shared ${shared} processed ${processed} split ${split}`);
});

test('一个分区里一边的行数超出上限时给出说明、不出结果；只有一边有行的分区再大也不受影响', (t) => {
  const dir = tempDir(t, 'position-recon-bucket-');
  const build = (name, rows) => {
    const work = path.join(dir, name);
    fs.mkdirSync(work);
    const source = createFile(path.join(work, 'source.sqlite'));
    source.exec(`${DDL.meta}; ${DDL.inputRows}; BEGIN`);
    const insert = source.prepare('INSERT INTO rows (seq, k1, k2, k3, flag, cells) VALUES (?, ?, ?, ?, 1, ?)');
    rows.forEach((values, index) => {
      const cells = WRITEOFF_HEADERS.map((header) => ({ 业务主键: `K${index}`, 账单日期: '2026-12-01', 订单类型: '平盘交易单', 处理结果: '未处理', 订单号: `O${index}`,
        换汇渠道: 'JPM-US', ...values }[header] ?? null));
      insert.run(index + 2, 'JPM-US', `O${index}`, `K${index}`, JSON.stringify(cells));
    });
    writeMeta(source, { kind: INPUT_KINDS.SOURCE });
    source.exec('COMMIT');
    source.close();
    const statement = createFile(path.join(work, 'statement.sqlite'));
    statement.exec(`${DDL.meta}; ${DDL.inputRows}; ${DDL.inputOrders}`);
    writeMeta(statement, { kind: INPUT_KINDS.STATEMENT });
    statement.close();
    return { sourcePath: path.join(work, 'source.sqlite'), statementPath: path.join(work, 'statement.sqlite'), channels: ['JPM-US'],
      config: normalizeConfig({}), resultPath: path.join(work, 'run.sqlite'), maxSideRows: 3 };
  };
  const sell = { 卖出币种: 'USD', 卖出金额: '100', 买入币种: 'EUR', 买入金额: '92' };
  const buy = { 卖出币种: 'EUR', 卖出金额: '92', 买入币种: 'USD', 买入金额: '100' };
  // 只有一边：10 行同样的交易，没有对冲行。
  assert.equal(runPairing(build('one-sided', Array(10).fill(sell)), noCancel).missed, 10);
  // 两边都在上限以内。
  assert.equal(runPairing(build('within', [sell, sell, sell, buy, buy, buy]), noCancel).fuzzy, 6);
  // 一边超出上限、另一边有行。
  for (const [name, rows] of [['left', [sell, sell, sell, sell, buy]], ['right', [sell, buy, buy, buy, buy]]]) {
    assert.throws(() => runPairing(build(name, rows), noCancel), (error) => error.code === 'POSITION_RECON_GROUP_TOO_LARGE'
      && /换汇渠道「JPM-US」的「平盘交易单」里，.*待销账行超过 3 行/.test(error.message), name);
  }
  // 卖出与买入相同（只有一边、自己人之间配）：超出上限同样报出来。
  const flat = { 卖出币种: 'USD', 卖出金额: '5', 买入币种: 'USD', 买入金额: '5' };
  assert.equal(runPairing(build('flat-ok', [flat, flat, flat]), noCancel).fuzzy, 2);
  assert.throws(() => runPairing(build('flat', [flat, flat, flat, flat]), noCancel), { code: 'POSITION_RECON_GROUP_TOO_LARGE' });
});

test('文件名按数字大小排：_2 在 _10 前面，补零与否不影响先后', () => {
  const sorted = (names) => [...names].sort(naturalCompare);
  assert.deepEqual(sorted(['全量表_10.xlsx', '全量表_2.xlsx', '全量表_1.xlsx']), ['全量表_1.xlsx', '全量表_2.xlsx', '全量表_10.xlsx']);
  assert.deepEqual(sorted(['a(3).xlsx', 'a.xlsx', 'a(12).xlsx', 'a(2).xlsx']), ['a(2).xlsx', 'a(3).xlsx', 'a(12).xlsx', 'a.xlsx']);
  assert.deepEqual(sorted(['p02.xlsx', 'p1.xlsx', 'p003.xlsx']), ['p1.xlsx', 'p02.xlsx', 'p003.xlsx']);
  assert.deepEqual(sorted(['b.xlsx', 'a.xlsx', 'B.xlsx']), ['B.xlsx', 'a.xlsx', 'b.xlsx']);
  assert.equal(naturalCompare('a01.xlsx', 'a1.xlsx') !== 0, true);
  assert.equal(naturalCompare('same.xlsx', 'same.xlsx'), 0);
});

test('分多次取的行游标取完后不再出行：Node 22 的迭代器取完再取会从头重来，拆分导出不能因此把一张工作表重复写出', () => {
  // 模拟 Node 22（Electron 36 自带）的 node:sqlite：报过一次“取完”之后，再取又从第一行开始。
  const restarting = (values) => {
    let index = 0;
    return { next() {
      if (index < values.length) return { done: false, value: values[index++] };
      index = 0;
      return { done: true, value: undefined };
    } };
  };
  const raw = restarting(['a', 'b']);
  assert.deepEqual([raw.next().value, raw.next().value, raw.next().done, raw.next().value], ['a', 'b', true, 'a'], '未加保护时会重来');
  const cursor = resumable(restarting(['a', 'b']));
  assert.deepEqual([cursor.next(), cursor.next()], [{ done: false, value: 'a' }, { done: false, value: 'b' }]);
  for (let turn = 0; turn < 3; turn += 1) assert.deepEqual(cursor.next(), { done: true, value: undefined });
  // 一行也没有的：第一次就取完，之后同样不再出行。
  const empty = resumable(restarting([]));
  assert.deepEqual([empty.next().done, empty.next().done], [true, true]);
});

// —— 以下经服务走真实的 xlsx 导入、导出 ——
async function writeBook(filePath, sheets) {
  const workbook = new ExcelJS.Workbook();
  for (const [name, headers, rows] of sheets) {
    const sheet = workbook.addWorksheet(name);
    sheet.addRow(headers);
    for (const row of rows) sheet.addRow(row);
  }
  await workbook.xlsx.writeFile(filePath);
  return filePath;
}
async function readBook(filePath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  return Object.fromEntries(workbook.worksheets.map((sheet) => {
    const rows = [];
    sheet.eachRow((row) => rows.push(Array.from({ length: sheet.columnCount }, (_, index) => row.getCell(index + 1).value ?? null)));
    return [sheet.name, rows];
  }));
}
const byHeader = (headers, values) => headers.map((header) => values[header] ?? null);
const sourceRow = (key, values = {}) => byHeader(WRITEOFF_HEADERS, { 业务主键: key, 账单日期: '2026-12-01', 订单类型: '平盘交易单', 处理结果: '未处理',
  订单号: `O-${key}`, 换汇渠道: 'JPM-US', 卖出币种: 'USD', 卖出金额: 100, 买入币种: 'EUR', 买入金额: 92, ...values });
const reverse = (key, values = {}) => sourceRow(key, { 卖出币种: 'EUR', 卖出金额: 92, 买入币种: 'USD', 买入金额: 100, ...values });
const statementRow = (values = {}) => byHeader(STATEMENT_HEADERS, { 账单日期: '2026-12-01', 换汇渠道: 'JPM-US', ...values });
const column = (rows, header) => { const index = rows[0].indexOf(header); return rows.slice(1).map((row) => row[index]); };

async function setup(t, overrides = {}) {
  const dir = tempDir(t, 'position-recon-multi-');
  const db = new DatabaseSync(':memory:');
  ensurePositionReconSupport(db);
  const store = new Map();
  let tick = 0;
  const make = () => createPositionReconService({ catalog: createPositionReconRepository(db),
    settings: { get: (key) => store.get(key) ?? null, set: (key, value) => { store.set(key, value); } },
    userDataDir: path.join(dir, 'user'), now: () => new Date(Date.UTC(2026, 11, 21, 18, 0, tick++)), ...overrides });
  const service = make();
  const file = (name) => path.join(dir, name);
  const ok = async (promise) => { const result = await promise; assert.equal(result.status, 'success', result.message); return result; };
  await ok(service.importFile({ kind: INPUT_KINDS.ASSIGNMENT, filePath: await writeBook(file('assignment.xlsx'),
    [['Sheet1', ['换汇渠道', '现有分工'], [['JPM-US', 'Alex'], ['CITI-SG', 'Blake']]]]) }));
  await ok(service.importFile({ kind: INPUT_KINDS.REPAIR, filePath: await writeBook(file('repair.xlsx'), [['Sheet1', REPAIR_HEADERS, []]]) }));
  const ready = async () => { await ok(service.saveAssignment({ column: '现有分工', value: 'Alex' })); await ok(service.savePeriod({ period: '2026-12' })); };
  return { dir, root: path.join(dir, 'user', 'run-data', 'position-recon'), service, make, file, ok, ready };
}

test('一张表分成多个 xlsx 一起导入：按文件名接续、跨文件配对与查重，结果与合在一个文件里导入相同', async (t) => {
  // 第一个文件 3 行、第二个文件 3 行：A1 ↔ B1（关联原单号，跨文件）、F1 ↔ F2（模糊，跨文件）、一行未命中、一行已处理。
  const first = [sourceRow('KA', { 订单号: 'A1' }), sourceRow('KF1', { 卖出金额: 250.5, 买入金额: 230 }), sourceRow('KM', { 卖出金额: 7 })];
  const second = [reverse('KB', { 关联原单号: 'A1' }), reverse('KF2', { 卖出金额: 230, 买入金额: 250.5 }), sourceRow('KD', { 处理结果: '已处理' })];
  const statementFirst = [statementRow({ 业务订单号: 'A1', 备注: '第一个文件的备注', 扩展信息: '扩展A' }), statementRow({ 业务订单号: 'O-KM' })];
  const statementSecond = [statementRow({ 业务订单号: 'A1', 备注: '第二个文件的不取' }), statementRow({ 业务订单号: 'A1' }),
    statementRow({ 业务订单号: 'X', 换汇渠道: 'CITI-SG' })];

  const split = await setup(t);
  // 选文件的先后与文件名的先后相反：仍按文件名（_2 在 _10 前）接续。
  const imported = await split.ok(split.service.importFile({ kind: INPUT_KINDS.SOURCE, filePaths: [
    await writeBook(split.file('全量表_10.xlsx'), [['Sheet1', WRITEOFF_HEADERS, second]]),
    await writeBook(split.file('全量表_2.xlsx'), [['Sheet1', WRITEOFF_HEADERS, first]])] }));
  assert.deepEqual([imported.rowCount, imported.fileCount, imported.message], [6, 2, '已导入「差错中心(平盘交易资金流)导出全量表」，2 个文件共 6 行']);
  await split.ok(split.service.importFile({ kind: INPUT_KINDS.STATEMENT, filePaths: [
    await writeBook(split.file('对账单_1.xlsx'), [['Sheet1', STATEMENT_HEADERS, statementFirst]]),
    await writeBook(split.file('对账单_2.xlsx'), [['Sheet1', STATEMENT_HEADERS, statementSecond]])] }));
  const inputs = Object.fromEntries(split.service.getState().inputs.map((item) => [item.kind, item]));
  assert.deepEqual([inputs.source.fileName, inputs.source.rowCount, inputs.statement.fileName, inputs.statement.rowCount],
    ['全量表_2.xlsx 等 2 个文件', 6, '对账单_1.xlsx 等 2 个文件', 5]);

  const single = await setup(t);
  await single.ok(single.service.importFile({ kind: INPUT_KINDS.SOURCE,
    filePath: await writeBook(single.file('source.xlsx'), [['Sheet1', WRITEOFF_HEADERS, [...first, ...second]]]) }));
  await single.ok(single.service.importFile({ kind: INPUT_KINDS.STATEMENT,
    filePath: await writeBook(single.file('statement.xlsx'), [['Sheet1', STATEMENT_HEADERS, [...statementFirst, ...statementSecond]]]) }));

  const books = [];
  for (const context of [split, single]) {
    await context.ready();
    const run = await context.ok(context.service.run());
    assert.deepEqual([run.run.stats.rows, run.run.stats.participated, run.run.stats.precise, run.run.stats.fuzzy, run.run.stats.missed,
      run.run.stats.matchingRows, run.run.stats.matchingHit], [6, 5, 2, 2, 1, 4, 3]);
    await context.ok(context.service.exportFile({ targetPath: context.file('pending.xlsx'), mode: 'pending' }));
    const pending = await readBook(context.file('pending.xlsx'));
    await context.ok(context.service.confirm());
    const batchId = context.service.listData().batches[0].id;
    await context.ok(context.service.exportFile({ targetPath: context.file('matching.xlsx'), mode: 'matching', source: 'batch', batchId }));
    books.push({ pending, matching: await readBook(context.file('matching.xlsx')) });
  }
  // 两次运行各有各的标识，其余逐格相同。
  const marks = books.map(({ pending }) => pending[PENDING_SHEETS.ADJUST][0].splice(30, 1)[0]);
  assert.notEqual(marks[0], marks[1]);
  assert.deepEqual(books[0], books[1]);
  const precise = books[0].pending[PENDING_SHEETS.PRECISE];
  assert.deepEqual(column(precise, '业务主键'), ['KA', 'KB']);
  assert.deepEqual(column(precise, '关联ID'), ['KA', 'KA']);
  // 同一业务订单号取表内最前一行（在第一个文件里）的备注、扩展信息；匹配行数跨文件合计。
  assert.deepEqual([column(precise, '备注')[0], column(precise, '扩展信息')[0], column(precise, '对账单匹配行数')[0]], ['第一个文件的备注', '扩展A', 3]);
  assert.deepEqual(column(books[0].pending[PENDING_SHEETS.FUZZY], '业务主键'), ['KF1', 'KF2']);

  // 跨文件的业务主键重复：说明里写明各在哪个文件的哪一行。原数据保留。
  const duplicated = await split.service.importFile({ kind: INPUT_KINDS.SOURCE, filePaths: [
    await writeBook(split.file('dup_1.xlsx'), [['Sheet1', WRITEOFF_HEADERS, [sourceRow('K1'), sourceRow('K2')]]]),
    await writeBook(split.file('dup_2.xlsx'), [['Sheet1', WRITEOFF_HEADERS, [sourceRow('K3'), sourceRow('K1'), sourceRow('K2'), sourceRow('K3')]]])] });
  assert.deepEqual([duplicated.status, duplicated.errorCount], ['rejected', 3]);
  assert.deepEqual(duplicated.errors.map((item) => item.message), [
    '「dup_2.xlsx」第 3 行：业务主键「K1」与「dup_1.xlsx」第 2 行重复',
    '「dup_2.xlsx」第 4 行：业务主键「K2」与「dup_1.xlsx」第 3 行重复',
    '「dup_2.xlsx」第 5 行：业务主键「K3」与「dup_2.xlsx」第 2 行重复']);
  assert.deepEqual(duplicated.errors.map((item) => [item.row, item.file, item.fileRow])[0], [null, 'dup_2.xlsx', 3]);
  // 第二个文件表头不对、第一个文件有公式：各自指明文件。
  const header = [...WRITEOFF_HEADERS];
  header[3] = '不是这一列';
  const formulaRow = sourceRow('K9');
  formulaRow[W.sellAmount] = { formula: '1+1', result: 2 };
  const invalid = await split.service.importFile({ kind: INPUT_KINDS.SOURCE, filePaths: [
    await writeBook(split.file('bad_1.xlsx'), [['Sheet1', WRITEOFF_HEADERS, [sourceRow('K1'), formulaRow]]]),
    await writeBook(split.file('bad_2.xlsx'), [['Sheet1', header, [sourceRow('K2')]]])] });
  assert.equal(invalid.status, 'rejected');
  assert.match(invalid.errors[0].message, /^「bad_1\.xlsx」第 3 行：卖出金额含公式/);
  assert.match(invalid.errors[1].message, /^「bad_2\.xlsx」第 1 行：表头须与/);
  // 选重了同一份文件（内容完全相同）：不导入。对账单没有可查重的键，否则每一行都会算两遍。
  fs.copyFileSync(split.file('对账单_1.xlsx'), split.file('对账单_1 - 副本.xlsx'));
  const repeated = await split.service.importFile({ kind: INPUT_KINDS.STATEMENT, filePaths: [split.file('对账单_1.xlsx'), split.file('对账单_1 - 副本.xlsx')] });
  assert.equal(repeated.status, 'rejected');
  assert.match(repeated.errors[0].message, /内容完全相同，请确认是不是选重了/);
  // 分工表只能一个文件。
  assert.equal((await split.service.importFile({ kind: INPUT_KINDS.ASSIGNMENT, filePaths: [split.file('assignment.xlsx'), split.file('repair.xlsx')] })).status, 'error');
  assert.equal(split.service.getState().inputs.find((item) => item.kind === INPUT_KINDS.SOURCE).fileName, '全量表_2.xlsx 等 2 个文件');
});

test('同一份表重复导出的两个文件（创建时间不同、数据相同）不能一起导入：对账单没有可查重的键，每一行都会算两遍', async (t) => {
  const context = await setup(t);
  const write = async (name, headers, rows, created) => {
    const workbook = new ExcelJS.Workbook();
    workbook.created = new Date(created);
    const sheet = workbook.addWorksheet('Sheet1');
    for (const row of [headers, ...rows]) sheet.addRow(row);
    await workbook.xlsx.writeFile(context.file(name));
    return context.file(name);
  };
  const rows = ['K1', 'K2'].map((orderNo) => statementRow({ 业务订单号: orderNo }));
  const first = await write('对账单_1.xlsx', STATEMENT_HEADERS, rows, '2026-12-01T00:00:00Z');
  const second = await write('对账单_2.xlsx', STATEMENT_HEADERS, rows, '2026-12-02T00:00:00Z');
  assert.notDeepEqual(fs.readFileSync(first), fs.readFileSync(second));
  const rejected = await context.service.importFile({ kind: INPUT_KINDS.STATEMENT, filePaths: [first, second] });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.errorCount, 1);
  assert.equal(rejected.errors[0].message, '「对账单_2.xlsx」：与「对账单_1.xlsx」的数据完全相同（2 行逐行一致），应是同一份表重复导出，请只保留一个');
  // 只差一行、只是行序不同的不是同一份：照常导入，说明有几行在两个文件里都有。
  const other = await write('对账单_3.xlsx', STATEMENT_HEADERS, [rows[1], rows[0]], '2026-12-02T00:00:00Z');
  const reordered = await context.ok(context.service.importFile({ kind: INPUT_KINDS.STATEMENT, filePaths: [first, other] }));
  assert.match(reordered.warning, /^有 2 行数据在不止一个文件里出现（每一列都相同），匹配表会各算一次/);
  // 账单修复表可以只有表头：几个只有表头的文件不算重复。
  const empty = [await write('修复_1.xlsx', REPAIR_HEADERS, [], '2026-12-01T00:00:00Z'), await write('修复_2.xlsx', REPAIR_HEADERS, [], '2026-12-02T00:00:00Z')];
  assert.equal((await context.service.importFile({ kind: INPUT_KINDS.REPAIR, filePaths: empty })).status, 'success');
  // 整个文件都一样的也不算。
  fs.copyFileSync(empty[0], context.file('修复_3.xlsx'));
  assert.equal((await context.service.importFile({ kind: INPUT_KINDS.REPAIR, filePaths: [empty[0], context.file('修复_3.xlsx')] })).status, 'success');
});

test('重复导出的对账单换了单元格写法（金额、日期的格式，数字存成文本，空白存成空字符串）仍认得出是同一份；真的不同的照常导入', async (t) => {
  const context = await setup(t);
  const at = (header) => STATEMENT_HEADERS.indexOf(header) + 1;
  const base = { 业务订单号: 'A1', 卖出金额: 123.45, 买入金额: 1234, 汇率: 20261201, 交易时间: 46377.33369097223, BizId: '123', '扩展信息': '20261201', 账单日期: new Date(Date.UTC(2026, 11, 1)), 创建时间: '2026-12-01 09:30:00', 备注: null, 关联原始单号: '00123' };
  const write = async (name, values, styles = {}) => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Sheet1');
    sheet.addRow(STATEMENT_HEADERS);
    const row = sheet.addRow(statementRow({ ...base, ...values }));
    for (const [header, format] of Object.entries(styles)) row.getCell(at(header)).numFmt = format;
    await workbook.xlsx.writeFile(context.file(name));
    return context.file(name);
  };
  const first = await write('对账单_1.xlsx', {}, { 账单日期: 'yyyy-mm-dd', 交易时间: 'yyyy-mm-dd hh:mm:ss.000' });
  const attempt = async (values, styles = { 账单日期: 'yyyy-mm-dd' }) => context.service.importFile({ kind: INPUT_KINDS.STATEMENT,
    filePaths: [first, await write('对账单_2.xlsx', values, styles)] });
  for (const [label, values, styles] of [
    ['金额格式', {}, { 账单日期: 'yyyy-mm-dd', 卖出金额: '0.00' }],
    ['日期格式', {}, { 账单日期: 'yyyy/m/d' }],
    ['日期写成文本', { 账单日期: '2026/12/1' }, {}],
    ['金额存成文本', { 卖出金额: '123.450' }],
    ['金额写成千分位', { 买入金额: '1,234.00' }],
    ['金额写成科学计数', { 买入金额: '1.234E3' }],
    ['像年月日的金额', { 汇率: '20261201.00' }],
    ['带毫秒的时间存成文本', { 交易时间: '2026-12-21 08:00:30.900' }, { 账单日期: 'yyyy-mm-dd' }],
    ['日期没有套日期格式', { 账单日期: 46357 }, {}],
    ['空白存成空字符串', { 备注: '' }],
    ['时间写法', { 创建时间: '2026/12/01 9:30' }]
  ]) {
    const result = await attempt(values, styles);
    assert.equal(result.status, 'rejected', label);
    assert.match(result.errors[0].message, /数据完全相同（1 行逐行一致）/, label);
  }
  for (const [label, values] of [
    ['金额不同', { 卖出金额: 123.46 }], ['单号的前导零', { 关联原始单号: '123' }], ['时间不同', { 创建时间: '2026-12-01 09:30:01' }],
    ['日期不同', { 账单日期: new Date(Date.UTC(2026, 11, 2)) }], ['负号', { 卖出金额: -123.45 }],
    ['只差毫秒', { 交易时间: '2026-12-21 08:00:30.123' }], ['单号写成 123.0', { BizId: '123.0' }], ['文字列里像日期的内容', { 扩展信息: '2026-12-01' }]
  ]) {
    const result = await attempt(values);
    assert.equal(result.status, 'success', `${label} ${JSON.stringify(result.errors)}`);
    assert.equal(result.warning, '', label);
  }
});

test('两份导出的时间范围重叠：照常导入，说明有几行在不止一个文件里出现；同一个文件里本来就有两行一样的不算', async (t) => {
  const context = await setup(t);
  const book = async (name, orders) => writeBook(context.file(name), [['Sheet1', STATEMENT_HEADERS, orders.map((orderNo) => statementRow({ 业务订单号: orderNo }))]]);
  const overlap = await context.ok(context.service.importFile({ kind: INPUT_KINDS.STATEMENT,
    filePaths: [await book('st_1.xlsx', ['A', 'B', 'C', 'C']), await book('st_2.xlsx', ['B', 'C', 'D'])] }));
  assert.equal(overlap.rowCount, 7);
  assert.match(overlap.warning, /^有 2 行数据在不止一个文件里出现/);
  // 提示跟着这份对账单存着：重开窗口、重启程序后读到的状态里都有，换掉它才去掉。
  const warningOf = (service) => service.getState().inputs.find((item) => item.kind === INPUT_KINDS.STATEMENT).warning;
  assert.equal(warningOf(context.service), overlap.warning);
  assert.equal(warningOf(context.make()), overlap.warning);
  const apart = await context.ok(context.service.importFile({ kind: INPUT_KINDS.STATEMENT,
    filePaths: [await book('st_3.xlsx', ['A', 'A']), await book('st_4.xlsx', ['B'])] }));
  assert.equal(apart.warning, '');
  assert.equal(warningOf(context.service), '');
  // 部分重叠的行换了写法也认得出。
  const amounts = async (name, rows) => writeBook(context.file(name), [['Sheet1', STATEMENT_HEADERS, rows.map(([orderNo, amount]) => statementRow({ 业务订单号: orderNo, 卖出金额: amount }))]]);
  const restyled = await context.ok(context.service.importFile({ kind: INPUT_KINDS.STATEMENT,
    filePaths: [await amounts('st_5.xlsx', [['A', 1], ['B', 1234]]), await amounts('st_6.xlsx', [['B', '1,234.00'], ['C', 2]])] }));
  assert.match(restyled.warning, /^有 1 行数据在不止一个文件里出现/);
});

test('查重按列比较：各表的金额列、日期列都在按值比较之列', () => {
  for (const [kind, headers] of Object.entries(INPUT_HEADERS)) {
    for (const header of headers) {
      assert.equal(AMOUNT_HEADERS.includes(header), /金额$|^Amount$|汇率/.test(header), `${kind} ${header}`);
      assert.equal(DATE_HEADERS.includes(header), /日期|时间|date/i.test(header), `${kind} ${header}`);
    }
  }
});

test('导入做完时发起它的窗口已经关掉：结果留到下一个窗口来读，开始做别的事后清掉；窗口还在、取消的不留', async (t) => {
  const context = await setup(t);
  const { service } = context;
  const missed = () => service.getState().missedImport;
  const good = await writeBook(context.file('st.xlsx'), [['Sheet1', STATEMENT_HEADERS, [statementRow({ 业务订单号: 'A' })]]]);
  const bad = await writeBook(context.file('bad.xlsx'), [['Sheet1', ['不对'], [['x']]]]);
  const closed = () => false;
  assert.equal((await service.importFile({ kind: INPUT_KINDS.STATEMENT, filePaths: [bad] })).status, 'rejected');
  assert.equal(missed(), null);
  const rejected = await service.importFile({ kind: INPUT_KINDS.STATEMENT, filePaths: [bad], isDelivered: closed });
  const { id, ...kept } = missed();
  assert.deepEqual([typeof id, kept], ['string', rejected]);
  assert.equal(missed().id, id, '只读状态不清掉');
  // 正忙时被拒的导入不影响留着的结果；下一次导入做完、窗口还在就没有了。
  const running = service.importFile({ kind: INPUT_KINDS.STATEMENT, filePaths: [good] });
  assert.equal((await service.importFile({ kind: INPUT_KINDS.STATEMENT, filePaths: [bad], isDelivered: closed })).status, 'busy');
  assert.equal((await running).status, 'success');
  assert.equal(missed(), null);
});

test('确认成批次后仍查得到输入由哪些文件合成：换了输入也能由行号找到原文件', async (t) => {
  const context = await setup(t);
  const book = async (name, headers, rows) => writeBook(context.file(name), [['Sheet1', headers, rows]]);
  await context.ok(context.service.importFile({ kind: INPUT_KINDS.SOURCE, filePaths: [await book('src_2.xlsx', WRITEOFF_HEADERS, [sourceRow('KA')]),
    await book('src_10.xlsx', WRITEOFF_HEADERS, [reverse('KB')])] }));
  await context.ok(context.service.importFile({ kind: INPUT_KINDS.STATEMENT, filePath: await book('st.xlsx', STATEMENT_HEADERS, [statementRow({ 业务订单号: 'O-KA' })]) }));
  await context.ready();
  await context.ok(context.service.run());
  const { batch } = await context.ok(context.service.confirm());
  await context.ok(context.service.importFile({ kind: INPUT_KINDS.SOURCE, filePath: await book('next.xlsx', WRITEOFF_HEADERS, [sourceRow('KC')]) }));
  const folder = path.join(context.root, 'batches');
  const db = openReadonly(path.join(folder, fs.readdirSync(folder)[0]));
  try {
    const meta = readMeta(db);
    assert.equal(meta.batchNo, batch.batchNo);
    assert.deepEqual(JSON.parse(meta.sourceFiles).map((item) => [item.name, item.rows, item.sha256.length]), [['src_2.xlsx', 1, 64], ['src_10.xlsx', 1, 64]]);
    assert.deepEqual(JSON.parse(meta.statementFiles).map((item) => item.name), ['st.xlsx']);
    const { seq } = db.prepare("SELECT seq FROM writeoff_rows WHERE biz_key = 'KB'").get();
    assert.equal(JSON.parse(meta.sourceFiles)[locateSeq(seq).fileIndex].name, 'src_10.xlsx');
  } finally {
    db.close();
  }
});

test('拆分导出中途失败：已写出的撤回；其间被别的程序换掉的不删，撤不掉的说明是哪几个', async (t) => {
  const dir = tempDir(t, 'position-recon-rollback-');
  const { sourcePath, statementPath } = buildInputFiles(dir, randomOf(7), 60);
  const dbPath = path.join(dir, 'run.sqlite');
  runPairing({ sourcePath, statementPath, channels: ['JPM-US', 'CITI-SG'], config: normalizeConfig(null), resultPath: dbPath }, noCancel);
  const out = path.join(dir, 'out');
  const part = (index) => path.join(out, `结果_0${index}.xlsx`);
  const original = { renameSync: fs.renameSync, rmSync: fs.rmSync, lstatSync: fs.lstatSync };
  t.after(() => Object.assign(fs, original));
  const attempt = async (onSecond, extra = {}) => {
    Object.assign(fs, original);
    fs.rmSync(out, { recursive: true, force: true });
    fs.mkdirSync(out);
    let renames = 0;
    Object.assign(fs, { renameSync(from, to) {
      if (++renames === 2) { onSecond(); throw Object.assign(new Error('busy'), { code: 'EBUSY' }); }
      return original.renameSync(from, to);
    } }, extra);
    let failure = null;
    try { await runExport({ dbPath, targetPath: path.join(out, '结果.xlsx'), mode: 'pending', partRows: 5 }, noCancel); } catch (error) { failure = error; }
    Object.assign(fs, original);
    return { code: failure && failure.code, message: failure && failure.message, left: fs.readdirSync(out) };
  };
  const plain = await attempt(() => {});
  assert.deepEqual([plain.code, plain.left], ['POSITION_RECON_TARGET_BUSY', []]);
  assert.doesNotMatch(plain.message, /还留着/);
  // 第一个文件写出后被别的程序换成了自己的：不能删。
  const replaced = await attempt(() => { original.rmSync(part(1)); fs.writeFileSync(part(1), 'other program'); });
  assert.deepEqual([replaced.code, replaced.left], ['POSITION_RECON_TARGET_BUSY', ['结果_01.xlsx']]);
  assert.equal(fs.readFileSync(part(1), 'utf8'), 'other program');
  assert.match(replaced.message, /还留着「结果_01\.xlsx」（写出后被其他程序改动，或认不出是不是这次写出的，未删除）/);
  // 刚改名到位、还没来得及再看一眼就被换掉：身份是改名前记的，同样认得出不是自己的。
  const raced = await attempt(() => {}, { renameSync: (() => {
    let renames = 0;
    return (from, to) => {
      if (++renames === 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      original.renameSync(from, to);
      original.rmSync(to);
      fs.writeFileSync(to, 'other program');
    };
  })() });
  assert.deepEqual([raced.left, fs.readFileSync(part(1), 'utf8')], [['结果_01.xlsx'], 'other program']);
  // 改名到位后读不到它的状态：仍记得是自己写出的，说明还留着。
  const unreadable = await attempt(() => {}, (() => {
    let renamed = false; let renames = 0;
    return {
      renameSync(from, to) { if (++renames === 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); original.renameSync(from, to); renamed = true; },
      lstatSync(target, options) { if (renamed && target === part(1)) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return original.lstatSync(target, options); }
    };
  })());
  assert.deepEqual([unreadable.code, unreadable.left], ['POSITION_RECON_TARGET_BUSY', ['结果_01.xlsx']]);
  assert.match(unreadable.message, /还留着「结果_01\.xlsx」（没能删除）/);
  // 第一个文件正被占用、删不掉。
  const locked = await attempt(() => {}, { rmSync(target, options) {
    if (target === part(1)) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return original.rmSync(target, options);
  } });
  assert.deepEqual(locked.left, ['结果_01.xlsx']);
  assert.match(locked.message, /这次导出没有完成，目标位置还留着「结果_01\.xlsx」（没能删除），内容不完整，请勿使用并手动处理/);
});

test('导出超过单个文件的行数上限时拆成多个文件：行按原顺序接续、各文件工作表齐全，调整可以填在任意一个里；文件名被占用时不覆盖', async (t) => {
  // 单个文件每个工作表至多 2 行。三对精准（6 行）、一对模糊（2 行）、三行未命中。
  const context = await setup(t, { exportPartRows: 2 });
  const rows = [];
  for (const key of ['A', 'B', 'C']) {
    const amount = 100 + rows.length;
    rows.push(sourceRow(`K${key}1`, { 订单号: `${key}1`, 卖出金额: amount }), reverse(`K${key}2`, { 关联原单号: `${key}1`, 买入金额: amount }));
  }
  rows.push(sourceRow('KF1', { 卖出金额: 500 }), reverse('KF2', { 买入金额: 500 }));
  for (const key of ['M1', 'M2', 'M3']) rows.push(sourceRow(`K${key}`, { 卖出金额: 900 + rows.length }));
  await context.ok(context.service.importFile({ kind: INPUT_KINDS.SOURCE, filePath: await writeBook(context.file('source.xlsx'), [['Sheet1', WRITEOFF_HEADERS, rows]]) }));
  await context.ok(context.service.importFile({ kind: INPUT_KINDS.STATEMENT, filePath: await writeBook(context.file('statement.xlsx'),
    [['Sheet1', STATEMENT_HEADERS, ['A1', 'B1', 'C1', 'KX', 'KY'].map((orderNo) => statementRow({ 业务订单号: orderNo }))]]) }));
  await context.ready();
  await context.ok(context.service.run());

  fs.mkdirSync(context.file('out'));
  const target = context.file('out/待确认表.xlsx');
  const exported = await context.ok(context.service.exportFile({ targetPath: target, mode: 'pending' }));
  const names = ['待确认表_01.xlsx', '待确认表_02.xlsx', '待确认表_03.xlsx'];
  assert.deepEqual([exported.rows, exported.files.map((item) => path.basename(item)), fs.readdirSync(context.file('out')).sort()], [11, names, names]);
  assert.match(exported.message, /^已导出 11 行。行数超过单个文件的上限，拆成了 3 个文件：待确认表_01\.xlsx … 待确认表_03\.xlsx.*调整填在其中任意一个文件/);
  const parts = [];
  for (const name of names) parts.push(await readBook(context.file(`out/${name}`)));
  for (const part of parts) assert.deepEqual(Object.keys(part), Object.values(PENDING_SHEETS));
  const joined = (sheet) => parts.flatMap((part) => column(part[sheet], '业务主键'));
  assert.deepEqual(joined(PENDING_SHEETS.PRECISE), ['KA1', 'KA2', 'KB1', 'KB2', 'KC1', 'KC2']);
  assert.deepEqual(joined(PENDING_SHEETS.FUZZY), ['KF1', 'KF2']);
  assert.deepEqual(joined(PENDING_SHEETS.MISSED), ['KM1', 'KM2', 'KM3']);
  assert.deepEqual(parts.map((part) => [part[PENDING_SHEETS.PRECISE].length - 1, part[PENDING_SHEETS.FUZZY].length - 1, part[PENDING_SHEETS.MISSED].length - 1]),
    [[2, 2, 2], [2, 0, 1], [2, 0, 0]]);
  // 每个文件都有表头；配对序号跨文件连续。
  assert.deepEqual(parts.flatMap((part) => column(part[PENDING_SHEETS.PRECISE], '配对序号')), [1, 1, 2, 2, 3, 3]);

  // 再导一次同名：拆出的文件名已被占用，不覆盖、不留临时文件。
  const before = fs.statSync(context.file('out/待确认表_02.xlsx')).mtimeMs;
  const again = await context.service.exportFile({ targetPath: target, mode: 'pending' });
  assert.equal(again.status, 'error');
  assert.match(again.message, /这次要拆成 3 个文件，其中「待确认表_01\.xlsx」、「待确认表_02\.xlsx」、「待确认表_03\.xlsx」已经存在/);
  assert.deepEqual([fs.readdirSync(context.file('out')).sort(), fs.statSync(context.file('out/待确认表_02.xlsx')).mtimeMs], [names, before]);
  // 只占了其中一个：同样整次不导出。
  fs.writeFileSync(context.file('out/另存_02.xlsx'), 'occupied');
  assert.equal((await context.service.exportFile({ targetPath: context.file('out/另存.xlsx'), mode: 'pending' })).status, 'error');
  assert.deepEqual([fs.readdirSync(context.file('out')).sort(), fs.readFileSync(context.file('out/另存_02.xlsx'), 'utf8')], [[...names, '另存_02.xlsx'].sort(), 'occupied']);

  // 调整填在第三个文件里回导：取消 KC2、把 KM1 与 KM2 填成一组。
  const adjustHeaders = parts[2][PENDING_SHEETS.ADJUST][0];
  assert.deepEqual(adjustHeaders.slice(0, 24), WRITEOFF_HEADERS);
  // 每个文件的调整页都带同一个运行标识。
  assert.equal(new Set(parts.map((part) => part[PENDING_SHEETS.ADJUST][0][30])).size, 1);
  assert.match(adjustHeaders[30], /^运行标识：/);
  const adjusted = await context.ok(context.service.importAdjustments({ filePath: await writeBook(context.file('adjust.xlsx'), [[PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, [
    sourceRow('KC2'), sourceRow('KM1', { 销账类型: '其他', 关联ID: 'FIX' }), sourceRow('KM2', { 销账类型: '其他', 关联ID: 'FIX' })]]]) }));
  assert.deepEqual([adjusted.summary.cancelled, adjusted.summary.added], [1, 2]);
  await context.ok(context.service.confirm());
  const batchId = context.service.listData().batches[0].id;

  // 销账表 9 行 → 5 个文件；匹配表 5 行 → 3 个文件。
  const writeoff = await context.ok(context.service.exportFile({ targetPath: context.file('out/销账表.xlsx'), mode: 'writeoff', source: 'batch', batchId }));
  assert.deepEqual([writeoff.rows, writeoff.files.length], [9, 5]);
  const writeoffKeys = [];
  for (const item of writeoff.files) {
    const sheets = await readBook(item);
    assert.deepEqual(Object.values(sheets)[0][0], WRITEOFF_HEADERS);
    writeoffKeys.push(...column(Object.values(sheets)[0], '业务主键'));
  }
  assert.deepEqual(writeoffKeys, ['KA1', 'KA2', 'KB1', 'KB2', 'KC1', 'KF1', 'KF2', 'KM1', 'KM2']);
  const matching = await context.ok(context.service.exportFile({ targetPath: context.file('out/匹配表.xlsx'), mode: 'matching', source: 'batch', batchId }));
  const orderNos = [];
  for (const item of matching.files) orderNos.push(...column(Object.values(await readBook(item))[0], '业务订单号'));
  assert.deepEqual([matching.files.length, orderNos], [3, ['A1', 'B1', 'C1', 'KX', 'KY']]);
  // 只导一个渠道、行数没超：还是一个文件，用所选的文件名。
  const one = await context.ok(context.service.exportFile({ targetPath: context.file('out/空渠道.xlsx'), mode: 'writeoff', source: 'batch', batchId, channel: 'CITI-SG' }));
  assert.deepEqual([one.rows, one.files.map((item) => path.basename(item))], [0, ['空渠道.xlsx']]);
  assert.equal(fs.readdirSync(context.file('out')).some((name) => name.endsWith('.tmp')), false);
});
