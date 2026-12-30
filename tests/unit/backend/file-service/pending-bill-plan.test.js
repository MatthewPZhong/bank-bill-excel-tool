'use strict';

// v3.2.35「存在Pending账单」的处理计划（spec：changes/v3.2.35/feat/statement-pending-bill/spec.md §3.2–§3.6）
//   用内存里的余额与记录逐次导入，核对输出的明细、记录与提示。真实流程（余额、日志、回执）见 scripts/integration/statement-pending-bill.js。

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const {
  applyPendingBillPlan, assertDuplicateRowsConsistent, buildReversalRows, compareOutputRows, findEmptiedScopes, hasPendingBill, planPendingBills, recordKeyOf, resolvePendingBillTemplateId
} = require('../../../../src/backend/file-service/pending-bill-plan');
const { describeDuplicateKeeperReplacementConflicts, findDuplicateKeeperReplacementConflicts } = require('../../../../src/backend/file-service/duplicate-source-rows');
const { findSingleDateDaysWithoutEvidence } = require('../../../../src/backend/file-service/single-date-filter');
const { mergeMappedDetailRows, removeStatementSessionEntriesByFilePath } = require('../../../../src/main-process/statement-session');

const HEADER = ['BillDate', 'ValueDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'TransactionId', 'Status', 'Remark'];
const SOURCE_HEADERS = ['日期', '账号', '币种', '收入', '支出', '流水号', '状态'];
const STATES = { pending: ['pending'], paid: ['clear'], cancel: ['reverse'], reversal: ['reverse'], both: ['clear', 'reverse'] };
const [D1, D2, D3, D4, D5] = ['2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22'];

// 一笔账单：日期、流水号、收入、支出、状态
const bill = (date, id, credit, debit, status, { account = 'A1', currency = 'USD', unverified = false, accountTextChanged = false, identityMissed = false } = {}) => (
  { date, id, credit, debit, status, account, currency, unverified, accountTextChanged, identityMissed }
);

function file(bills, { filePath = '/a.xlsx', templateId = 1, scope = 'template:1', bankName = '测试银行', enabled = true } = {}) {
  const detailRows = [HEADER.slice()];
  detailRows.rowMetas = [];
  bills.forEach((item, index) => {
    const matched = STATES[item.status] || [];
    const source = [item.date, item.account, item.currency, item.credit, item.debit, item.id, item.status];
    const mark = { state: matched.length === 1 ? matched[0] : '', matched, parts: [item.id], unverified: item.unverified, stateText: item.status, source, ...(item.identityMissed ? { identityMissed: true } : {}) };
    // 拆分账单：一行源数据可带多行输出，各行可以是不同币种。与映射结果一样，第一行没有金额时留占位行，其他没有金额的行不输出
    const isZero = ([credit, debit]) => !Number(credit) && !Number(debit);
    (item.lines || [[item.credit, item.debit]]).forEach((line, lineIndex) => {
      const placeholder = Boolean(item.lines) && isZero(line);
      if (placeholder && (lineIndex > 0 || !enabled)) return;
      const [credit, debit, currency = item.currency] = line;
      detailRows.push([item.date, item.date, item.account, currency, credit, debit, item.id, item.status, `备注${item.id}`]);
      detailRows.rowMetas.push({
        sourceRowNumber: index + 2, ...(item.accountTextChanged ? { accountTextChanged: ['MerchantId'] } : {}),
        ...(enabled ? { pendingBill: { ...mark, targets: ['Status'], ...(item.lines && lineIndex === 0 ? { lead: true } : {}), ...(placeholder ? { placeholder } : {}) } } : {})
      });
    });
  });
  if (enabled) {
    detailRows.pendingBill = { headers: SOURCE_HEADERS, templateId };
    detailRows.singleDateFilter = { bankName, usesBalance: true, batchOnly: true, droppedRows: [] };
  }
  // 与会话条目一致先解析路径（statement-session.js buildStatementFileEntry）：Windows 上 /b.xlsx 会带上盘符，覆盖时按解析后的路径比对
  return { filePath: path.resolve(filePath), scope, detailRows };
}

// 模拟连续导入：记录按唯一键落库，输出涉及的日期记为已有余额
function createWorld() {
  const done = new Set();
  const session = [];
  let records = [];
  let nextId = 1;
  // cover：选择【覆盖旧记录】，会话里先去掉同一路径的旧条目
  const importFiles = (files, { cover = false, ...options } = {}) => {
    const plan = planPendingBills({
      entries: files, records, hasBalance: ({ merchantId, currency, billDate }) => done.has(`${merchantId}|${currency}|${billDate}`), ...options
    });
    plan.mutations.forEach((mutation) => {
      const next = { ...mutation, id: mutation.id || nextId };
      if (!mutation.id) nextId += 1;
      records = records.filter((item) => item.id !== next.id).concat(next);
      assert.equal(new Set(records.map(recordKeyOf)).size, records.length, '同一笔只有一条记录');
    });
    const entries = applyPendingBillPlan(files, plan);
    if (cover) {
      const covered = { fileEntries: session.slice(), batches: [], currentBatchId: '' };
      files.forEach((item) => removeStatementSessionEntriesByFilePath(covered, item.filePath));
      session.splice(0, session.length, ...covered.fileEntries);
    }
    session.push(...entries);
    const output = entries.flatMap((entry) => entry.detailRows.slice(1));
    output.forEach((row) => done.add(`${row[2]}|${row[3]}|${row[0]}`));
    return {
      plan,
      rows: output.map((row) => [row[0], row[6], row[4], row[5], row[7]]),
      kinds: plan.notices.map((notice) => notice.kind),
      full: output,
      entries
    };
  };
  return {
    importFiles,
    done,
    // 同一会话【导出全部】的各行来自哪个文件：流水号与文件名（v3.2.38）
    exportedSources: () => {
      const merged = mergeMappedDetailRows(session.map((entry) => entry.detailRows));
      return merged.slice(1).map((row, index) => [row[6], merged.rowMetas[index].sourceFile && merged.rowMetas[index].sourceFile.name]);
    },
    // 同一会话【导出全部】：流水号与净额
    exportAll: () => mergeMappedDetailRows(session.map((entry) => entry.detailRows)).slice(1).map((row) => [row[6], row[3], Number(row[4] || 0) - Number(row[5] || 0)]),
    get records() { return records; },
    updateRecord: (id, changes) => { records = records.map((item) => (item.identityKey === JSON.stringify([id]) ? { ...item, ...changes } : item)); },
    stateOf: (id) => records.filter((item) => item.identityKey === JSON.stringify([id])).map((item) => (
      [item.status, item.resolution, item.reviewReason, item.reversalDate]
    ))
  };
}

const day1 = (status) => [bill(D1, 'P1', '7', '', 'paid'), bill(D1, 'X', '100', '', status)];
const day2 = [bill(D2, 'P2', '3', '', 'paid')];
const day3 = [bill(D3, 'P3', '', '1', 'paid')];

test('需求例子：过渡态出账并记录 → 旧日期去掉 → 变成取消类终态时计入最晚一天的反向明细', () => {
  const world = createWorld();
  const first = world.importFiles([file(day1('pending'))]);
  assert.deepEqual(first.rows, [[D1, 'P1', '7', '', 'paid'], [D1, 'X', '100', '', 'pending']]);
  assert.deepEqual([first.kinds, world.stateOf('X')], [['recorded'], [['open', '', '', '']]]);

  const second = world.importFiles([file([...day1('pending'), ...day2])]);
  assert.deepEqual([second.rows, second.kinds], [[[D2, 'P2', '3', '', 'paid']], ['still-pending']]);

  const third = world.importFiles([file([...day1('cancel'), ...day2, ...day3])]);
  assert.deepEqual(third.rows, [[D3, 'P3', '', '1', 'paid'], [D3, 'X', '', '100', 'cancel']]);
  assert.deepEqual([third.kinds, world.stateOf('X')], [['reversed'], [['resolved', 'reversed', '', D3]]]);
  // 起息日同为冲销日，识别字段与其他列沿用原账单
  assert.deepEqual(third.full[1], [D3, D3, 'A1', 'USD', '', '100', 'X', 'cancel', '备注X']);
  assert.equal(world.records.length, 1);
});

test('变成仅消除的终态：只消除记录，不再出账', () => {
  const world = createWorld();
  world.importFiles([file(day1('pending'))]);
  const next = world.importFiles([file([...day1('paid'), ...day2])]);
  assert.deepEqual([next.rows, next.kinds, world.stateOf('X')], [[[D2, 'P2', '3', '', 'paid']], ['cleared'], [['resolved', 'cleared', '', '']]]);
});

test('冲销日不固定：n+3 才变、隔几天一次补做，都计入本批最晚一天，中间各日照常', () => {
  const later = createWorld();
  later.importFiles([file(day1('pending'))]);
  later.importFiles([file([...day1('pending'), ...day2])]);
  later.importFiles([file([...day1('pending'), ...day2, ...day3])]);
  assert.deepEqual(later.importFiles([file([...day1('reversal'), ...day2, ...day3, bill(D4, 'P4', '2', '', 'paid')])]).rows,
    [[D4, 'P4', '2', '', 'paid'], [D4, 'X', '', '100', 'reversal']]);

  const catchUp = createWorld();
  catchUp.importFiles([file(day1('pending'))]);
  assert.deepEqual(catchUp.importFiles([file([...day1('cancel'), ...day2, ...day3])]).rows,
    [[D2, 'P2', '3', '', 'paid'], [D3, 'P3', '', '1', 'paid'], [D3, 'X', '', '100', 'cancel']]);
});

test('同一文件连续导入：记录数、反向明细与金额都不变', () => {
  const world = createWorld();
  world.importFiles([file(day1('pending'))]);
  const last = [file([...day1('cancel'), ...day2, ...day3])];
  const expected = [[D3, 'P3', '', '1', 'paid'], [D3, 'X', '', '100', 'cancel']];
  world.importFiles(last);
  [1, 2, 3].forEach(() => {
    const again = world.importFiles(last);
    assert.deepEqual([again.rows, again.kinds], [expected, ['reversal-repeated']]);
    assert.deepEqual([world.records.length, world.stateOf('X')], [1, [['resolved', 'reversed', '', D3]]]);
  });
});

test('重做冲销日时反向明细仍是终态的值，原账单日重做时照存下的原账单输出', () => {
  const world = createWorld();
  world.importFiles([file(day1('pending'))]);
  world.importFiles([file([...day1('cancel'), ...day2, ...day3])]);
  // 只剩冲销日的文件，没有原账单那一行
  assert.deepEqual(world.importFiles([file(day3)]).rows, [[D3, 'P3', '', '1', 'paid'], [D3, 'X', '', '100', 'cancel']]);
  // 只重做原账单日：已冲销的那笔照原样在，合计与当时一致
  const redo = world.importFiles([file(day1('cancel'))]);
  assert.deepEqual(redo.rows, [[D1, 'P1', '7', '', 'paid'], [D1, 'X', '100', '', 'pending']]);
  assert.deepEqual(world.stateOf('X'), [['resolved', 'reversed', '', D3]]);
});

test('重做账单日：未冲销的记录按当前文件重新推导；账单不在文件里时作废，再出现时重新记录', () => {
  const world = createWorld();
  world.importFiles([file(day1('pending'))]);
  assert.deepEqual([world.importFiles([file(day1('pending'))]).rows.length, world.records.length], [2, 1]);
  const excluded = world.importFiles([file(day1('cancel'))]);
  assert.deepEqual([excluded.rows, excluded.kinds, world.stateOf('X')],
    [[[D1, 'P1', '7', '', 'paid']], ['excluded'], [['resolved', 'excluded', '', '']]]);
  world.importFiles([file(day1('pending'))]);
  assert.deepEqual(world.stateOf('X'), [['open', '', '', '']]);
  assert.deepEqual([world.importFiles([file([day1('pending')[0]])]).kinds, world.stateOf('X')], [['void'], [['resolved', 'void', '', '']]]);
  assert.deepEqual([world.importFiles([file(day1('pending'))]).kinds, world.records.length], [['recorded'], 1]);
});

test('首次出现就是取消类终态：不出账，只留底；首次就是仅消除：普通账单，不留记录', () => {
  const world = createWorld();
  const result = world.importFiles([file([...day1('cancel'), bill(D1, 'Y', '5', '', 'paid')])]);
  assert.deepEqual([result.rows.map((row) => row[1]), result.kinds], [['P1', 'Y'], ['excluded']]);
  assert.deepEqual([world.records.length, world.stateOf('X')], [1, [['resolved', 'excluded', '', '']]]);
  // 之后的导入仍是取消：不再提示、不再出账
  assert.deepEqual(world.importFiles([file([...day1('cancel'), ...day2])]).rows, [[D2, 'P2', '3', '', 'paid']]);
});

test('需人工核对：金额与记录不一致、已消除后又取消、冲销后状态又变、旧日期里没有记录', () => {
  const mismatch = createWorld();
  mismatch.importFiles([file(day1('pending'))]);
  const changed = mismatch.importFiles([file([day1('paid')[0], bill(D1, 'X', '99', '', 'cancel'), ...day2])]);
  assert.deepEqual([changed.rows.map((row) => row[1]), mismatch.stateOf('X')], [['P2'], [['open', '', 'amount-mismatch', '']]]);

  const cleared = createWorld();
  cleared.importFiles([file(day1('pending'))]);
  cleared.importFiles([file([...day1('paid'), ...day2])]);
  cleared.importFiles([file([...day1('cancel'), ...day2, ...day3])]);
  assert.deepEqual(cleared.stateOf('X'), [['open', '', 'cleared-then-reversed', '']]);
  // 之后仍是取消：保持待核对，不自动冲销
  assert.deepEqual(cleared.importFiles([file([...day1('cancel'), ...day3, bill(D4, 'P4', '1', '', 'paid')])]).rows.map((row) => row[1]), ['P4']);
  assert.deepEqual(cleared.stateOf('X'), [['open', '', 'cleared-then-reversed', '']]);

  const reversed = createWorld();
  reversed.importFiles([file(day1('pending'))]);
  reversed.importFiles([file([...day1('cancel'), ...day2])]);
  const back = reversed.importFiles([file([...day1('paid'), ...day2, ...day3])]);
  assert.deepEqual([back.rows.map((row) => row[1]), reversed.stateOf('X')], [['P3'], [['open', '', 'changed-after-reversal', D2]]]);

  const unknown = createWorld();
  unknown.done.add(`A1|USD|${D1}`);
  const seen = unknown.importFiles([file([...day1('cancel'), bill(D1, 'Z', '1', '', 'pending'), ...day2])]);
  assert.deepEqual([seen.rows.map((row) => row[1]), unknown.stateOf('X'), unknown.stateOf('Z')],
    [['P2'], [['open', '', 'not-recorded', '']], [['open', '', 'not-recorded', '']]]);
});

test('标记已处理的记录：之后变成终态也不生成反向明细', () => {
  const world = createWorld();
  world.importFiles([file(day1('pending'))]);
  Object.assign(world.records[0], { status: 'resolved', resolution: 'handled' });
  const next = world.importFiles([file([...day1('cancel'), ...day2])]);
  assert.deepEqual([next.rows.map((row) => row[1]), next.kinds, world.stateOf('X')], [['P2'], [], [['resolved', 'handled', '', '']]]);
});

test('拒绝生成并给出行号：识别值为空、重复、读不准、命中多类规则、缺少日期，落盘明细不写文件名', () => {
  const refuse = (bills, pattern, rows) => assert.throws(() => createWorld().importFiles([file(bills, { filePath: '/6222020000001234.xlsx' })]), (error) => {
    assert.equal(error.code, 'PENDING_BILL_ROWS_INVALID');
    assert.match(error.message, pattern);
    assert.deepEqual(error.context.rowNumbers, rows);
    assert.ok(error.detailLines.every((line) => line.startsWith('6222020000001234.xlsx 第 ')));
    assert.ok(error.persistedDetailLines.every((line) => line.startsWith('第 1 个文件 第 ')));
    return true;
  });
  refuse([bill(D1, '', '1', '', 'pending')], /识别字段的值为空/, [2]);
  refuse([bill(D1, 'X', '1', '', 'pending'), bill(D1, 'X', '2', '', 'paid')], /同一文件内重复/, [2, 3]);
  refuse([bill(D1, 'X', '1', '', 'pending', { unverified: true })], /无法核对原值/, [2]);
  refuse([bill(D1, 'X', '1', '', 'both')], /同时命中「终态（仅消除）」、「终态（生成反向账单）」/, [2]);
  refuse([bill(D1, 'P1', '1', '', 'paid'), bill('', 'X', '1', '', 'pending')], /缺少账单日期/, [3]);
  // 普通账单的识别值不检查
  assert.equal(createWorld().importFiles([file([bill(D1, '', '1', '', 'paid'), bill(D1, '', '2', '', 'paid')])]).rows.length, 2);
});

test('同一识别值在不同账户、币种、模板各算一笔', () => {
  const world = createWorld();
  world.importFiles([
    file([bill(D1, 'X', '1', '', 'pending'), bill(D1, 'X', '2', '', 'pending', { currency: 'EUR' }), bill(D1, 'X', '3', '', 'pending', { account: 'A2' })]),
    file([bill(D1, 'X', '4', '', 'pending', { account: 'A3' })], { filePath: '/b.xlsx', templateId: 2, scope: 'template:2' })
  ]);
  assert.equal(world.records.length, 4);
});

test('同批多份文件含同一笔：只输出一次，终态优先；两份终态不同时拒绝', () => {
  const world = createWorld();
  const older = file(day1('pending'), { filePath: '/old.xlsx' });
  const newer = file([bill(D1, 'X', '100', '', 'paid'), ...day2], { filePath: '/new.xlsx' });
  const merged = world.importFiles([older, newer]);
  assert.deepEqual(merged.rows.filter((row) => row[1] === 'X'), [[D1, 'X', '100', '', 'paid']]);
  assert.throws(() => createWorld().importFiles([file(day1('cancel'), { filePath: '/1.xlsx' }), file(day1('paid'), { filePath: '/2.xlsx' })]),
    (error) => /几份文件里的终态不同/.test(error.message));
});

test('旧日期：同一账户同一天有一行去不掉时整天保留；没做过的日期照常生成', () => {
  const world = createWorld();
  world.done.add(`A1|USD|${D1}`);
  // 账号读出来与原文不同（如 00123 读成 123）的行去不掉
  const partly = world.importFiles([file([bill(D1, 'P1', '7', '', 'paid'), bill(D1, 'BAD', '1', '', 'paid', { accountTextChanged: true }), ...day2])]);
  assert.deepEqual(partly.rows.map((row) => row[1]), ['P1', 'BAD', 'P2']);
  const fresh = createWorld();
  fresh.done.add(`A1|USD|${D2}`);
  assert.deepEqual(fresh.importFiles([file([bill(D1, 'P1', '7', '', 'paid'), ...day2, ...day3])]).rows.map((row) => row[1]), ['P1', 'P3']);
});

test('状态不在规则里：按普通账单处理并计数；对应到已有记录、转人工核对的不算进去', () => {
  assert.deepEqual(createWorld().importFiles([file([bill(D1, 'P1', '7', '', 'review'), bill(D1, 'P2', '7', '', '')])]).plan.unmatched.map((item) => item.count), [2]);
  const world = createWorld();
  world.importFiles([file(day1('pending'))]);
  const next = world.importFiles([file([bill(D2, 'X', '100', '', 'review'), bill(D2, 'P2', '3', '', 'review')])]);
  assert.deepEqual([next.kinds, next.plan.unmatched.map((item) => item.count)], [['review'], [1]]);
});

test('拆成多行的账单逐行冲销；行数变了时提示人工核对', () => {
  const split = (status, lines) => ({ ...bill(D1, 'X', '100', '', status), lines });
  const world = createWorld();
  world.importFiles([file([split('pending', [['100', ''], ['', '2']])])]);
  assert.equal(world.records[0].creditAmount, '100');
  assert.deepEqual(world.importFiles([file([split('cancel', [['100', ''], ['', '2']]), ...day2])]).rows,
    [[D2, 'P2', '3', '', 'paid'], [D2, 'X', '', '100', 'cancel'], [D2, 'X', '2', '', 'cancel']]);
  const changed = createWorld();
  changed.importFiles([file([split('pending', [['100', ''], ['', '2']])])]);
  changed.importFiles([file([split('cancel', [['100', '']]), ...day2])]);
  assert.deepEqual(changed.stateOf('X'), [['open', '', 'split-mismatch', '']]);
});

test('Billflow 任务结束日：冲销日取任务结束日；去掉旧日期后没有明细时保留文件里最晚一天', () => {
  const world = createWorld();
  world.importFiles([file(day1('pending'))], { batchEndDate: D1 });
  const reversed = world.importFiles([file([...day1('cancel'), ...day2])], { batchEndDate: D3 });
  assert.deepEqual(reversed.rows, [[D2, 'P2', '3', '', 'paid'], [D3, 'X', '', '100', 'cancel']]);
  const idle = createWorld();
  idle.importFiles([file(day1('pending'))], { batchEndDate: D1 });
  idle.importFiles([file([...day1('pending'), ...day2])], { batchEndDate: D2 });
  assert.deepEqual(idle.importFiles([file([...day1('pending'), ...day2])], { batchEndDate: D5 }).rows, [[D2, 'P2', '3', '', 'paid']]);
});

test('更早下载的旧账单不当成状态又变了，也不冲销', () => {
  const world = createWorld();
  world.importFiles([file(day1('pending'))]);
  world.importFiles([file([...day1('cancel'), ...day2, ...day3])]);
  const old = world.importFiles([file([...day1('pending'), ...day2])]);
  assert.deepEqual(world.stateOf('X'), [['resolved', 'reversed', '', D3]]);
  assert.ok(!old.kinds.includes('review'));
});

test('处理后的条目：去掉的旧日期记进提示用的清单，标记换成已处理，再算一次没有变化；原数组不改', () => {
  const world = createWorld();
  world.importFiles([file(day1('pending'))]);
  const entry = file([...day1('cancel'), ...day2]);
  const before = entry.detailRows.length;
  const plan = planPendingBills({ entries: [entry], records: world.records, hasBalance: ({ billDate }) => billDate === D1 });
  const [next] = applyPendingBillPlan([entry], plan);
  assert.equal(entry.detailRows.length, before);
  assert.deepEqual(next.detailRows.singleDateFilter.droppedRows.map((row) => [row.sourceRowNumber, row.billDate]), [[2, D1], [3, D1]]);
  assert.deepEqual([next.detailRows.pendingBill.processed, next.detailRows.pendingBill.decided.length, hasPendingBill([next])], [true, 1, false]);
  assert.ok(next.detailRows.rowMetas.every((meta) => !Object.hasOwn(meta, 'pendingBill')));
  assert.equal(next.detailRows.rowMetas.length, next.detailRows.length - 1);
});

test('没有开启的条目原样返回；全部去掉时报出是哪一组', () => {
  const plain = file(day1('pending'), { enabled: false });
  const plan = planPendingBills({ entries: [plain], records: [], hasBalance: () => true });
  assert.equal(applyPendingBillPlan([plain], plan)[0], plain);
  const only = file([bill(D1, 'X', '1', '', 'cancel')]);
  const after = applyPendingBillPlan([only], planPendingBills({ entries: [only], records: [], hasBalance: () => false }));
  assert.deepEqual(findEmptiedScopes([only], after), [{ scope: 'template:1', fileIndexes: [0], fileNames: ['a.xlsx'] }]);
  assert.equal(resolvePendingBillTemplateId({ matchedTemplateId: 9, detailRows: [] }), 9);
});

test('金额比较按数值，不受写法影响', () => {
  const row = (credit) => ({ 'Credit Amount': credit, 'Debit Amount': '', MerchantId: 'A1', Currency: 'USD' });
  assert.equal(compareOutputRows([row('1,234.50')], [row('1234.5')]), '');
  assert.equal(compareOutputRows([row('0.1')], [row('0.2')]), 'amount-mismatch');
  assert.equal(compareOutputRows([], []), 'split-mismatch');
});

// ===== 资金审查补充：本该出账的行被去掉时必须看得见，认不准时不自动处理 =====

test('识别值被另一笔复用：已消除、已冲销或已处理的记录对上金额不同的新账单时提示核对并写明未计入，不静默去掉', () => {
  const settled = (status) => {
    const world = createWorld();
    world.importFiles([file([bill(D1, 'P1', '100', '', 'pending')])]);
    world.importFiles([file([bill(D1, 'P1', '100', '', status), bill(D2, 'T2', '5', '', 'paid')])]);
    return world;
  };
  for (const [status, reviewReason] of [['paid', 'changed-after-clear'], ['cancel', 'amount-mismatch']]) {
    const world = settled(status);
    const next = world.importFiles([file([bill(D3, 'P1', '40', '', status), bill(D3, 'T3', '6', '', 'paid')])]);
    assert.deepEqual(next.rows.map((row) => row[1]), ['T3'], status);
    const [notice] = next.plan.notices.filter((item) => item.kind === 'review');
    assert.deepEqual([notice.reviewReason, notice.omitted, notice.sourceRowNumber], [reviewReason, true, 2], status);
    assert.deepEqual(world.stateOf('P1')[0].slice(0, 3), ['open', '', reviewReason], status);
  }
  // 标记已处理后不再重新打开，但去掉的行仍要提示
  const handled = createWorld();
  handled.importFiles([file([bill(D1, 'P1', '100', '', 'pending')])]);
  Object.assign(handled.records[0], { status: 'resolved', resolution: 'handled' });
  const after = handled.importFiles([file([bill(D2, 'P1', '40', '', 'paid'), bill(D2, 'T2', '5', '', 'paid')])]);
  assert.deepEqual([after.kinds, after.plan.notices[0].omitted, after.plan.mutations.length], [['review'], true, 0]);
});

test('账单日后移的终态账单重做时不重复出账并逐笔提示；仍为过渡态但金额变了的提示核对，改回后恢复', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'P1', '100', '', 'pending')])]);
  const moved = () => file([bill(D2, 'P1', '100', '', 'paid'), bill(D2, 'T2', '5', '', 'paid')]);
  assert.deepEqual(world.importFiles([moved()]).kinds, ['cleared']);
  const again = world.importFiles([moved()]);
  assert.deepEqual([again.rows.map((row) => row[1]), again.kinds, again.plan.mutations.length], [['T2'], ['already-billed'], 0]);

  const changing = createWorld();
  changing.importFiles([file([bill(D1, 'P1', '100', '', 'pending')])]);
  const day2 = bill(D2, 'T2', '5', '', 'paid');
  assert.deepEqual(changing.importFiles([file([bill(D1, 'P1', '98', '', 'pending'), day2])]).kinds, ['review']);
  assert.equal(changing.stateOf('P1')[0][2], 'amount-mismatch');
  assert.deepEqual(changing.importFiles([file([bill(D1, 'P1', '100', '', 'pending'), day2])]).kinds, ['still-pending']);
  assert.equal(changing.stateOf('P1')[0][2], '');
});

test('原账单日重做、已消除的这一笔换了日期：记录改到新的账单日，之后单独重做新的一天时不会漏', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'P1', '100', '', 'pending'), bill(D1, 'T1', '1', '', 'paid')])]);
  world.importFiles([file([bill(D1, 'P1', '100', '', 'paid'), bill(D1, 'T1', '1', '', 'paid'), bill(D2, 'T2', '5', '', 'paid')])]);
  world.done.clear();
  const both = () => file([bill(D1, 'T1', '1', '', 'paid'), bill(D2, 'P1', '100', '', 'paid'), bill(D2, 'T2', '5', '', 'paid')]);
  assert.deepEqual(world.importFiles([both()]).rows.map((row) => row[1]), ['T1', 'P1', 'T2']);
  assert.equal(world.records[0].billDate, D2);
  assert.deepEqual(world.importFiles([both()]).rows.map((row) => row[1]), ['P1', 'T2'], '只重做新的一天，这一笔仍在');
});

test('同批几份文件的同一笔：去掉的那一行逐条提示；收支金额不同时拒绝生成', () => {
  const world = createWorld();
  const pair = (credit) => [
    file([bill(D1, 'P1', '100', '', 'pending')], { filePath: '/a.xlsx' }),
    file([bill(D2, 'P1', credit, '', 'paid'), bill(D2, 'T2', '5', '', 'paid')], { filePath: '/b.xlsx' })
  ];
  const merged = world.importFiles(pair('100'));
  assert.equal(merged.rows.filter((row) => row[1] === 'P1').length, 1);
  assert.deepEqual(merged.plan.notices.filter((item) => item.kind === 'merged').length, 1);
  assert.throws(() => createWorld().importFiles(pair('40')), /几份文件里的收支金额不同/);
});

test('状态变成判定规则里没有的值：提示核对并写明新状态，补上规则后再按终态处理', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'P1', '100', '', 'pending')])]);
  const day2 = bill(D2, 'T2', '5', '', 'paid');
  const unknown = world.importFiles([file([bill(D1, 'P1', '100', '', 'failed'), day2])]);
  assert.deepEqual([unknown.kinds, unknown.plan.notices[0].finalStateText, world.stateOf('P1')[0]], [['review'], 'failed', ['open', '', 'state-unmatched', '']]);
  const reversed = world.importFiles([file([bill(D1, 'P1', '100', '', 'cancel'), day2])]);
  assert.deepEqual(reversed.kinds, ['reversed']);
  // 当天重做时同样：照常出账，记录留在未消除
  const sameDay = createWorld();
  sameDay.importFiles([file([bill(D1, 'P1', '100', '', 'pending')])]);
  const redo = sameDay.importFiles([file([bill(D1, 'P1', '100', '', 'failed')])]);
  assert.deepEqual([redo.rows.length, redo.kinds, sameDay.records[0].billed, sameDay.records[0].pendingStateText], [1, ['review'], true, 'pending']);
});

test('取消后渠道把金额改成 0：这一行不进明细，提示金额不一致，不当成仍为过渡态；账单日重做时按没有这一笔处理', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'P1', '100', '', 'pending'), bill(D1, 'T1', '1', '', 'paid')])]);
  const zeroed = world.importFiles([file([bill(D1, 'P1', '0', '', 'cancel'), bill(D1, 'T1', '1', '', 'paid'), bill(D2, 'T2', '5', '', 'paid')])]);
  // 金额为 0 的行仍在映射结果里，写明细时跳过
  assert.deepEqual([zeroed.rows.filter((row) => row[2] !== '0').map((row) => row[1]), zeroed.kinds, world.stateOf('P1')[0]], [['T2'], ['review'], ['open', '', 'amount-mismatch', '']]);
  assert.deepEqual([world.records[0].finalStateText, zeroed.plan.notices[0].sourceRowNumber], ['cancel', 2]);
  world.done.clear();
  assert.deepEqual(world.importFiles([file([bill(D1, 'P1', '0', '', 'cancel'), bill(D1, 'T1', '1', '', 'paid')])]).kinds, ['void']);
});

test('已消除的账单又被取消且金额变成 0：提示核对；账单日同时重做、那天已不含这一笔时作废', () => {
  const start = () => {
    const world = createWorld();
    world.importFiles([file([bill(D1, 'P1', '100', '', 'pending'), bill(D1, 'T1', '1', '', 'paid')])]);
    world.importFiles([file([bill(D1, 'P1', '100', '', 'paid'), bill(D1, 'T1', '1', '', 'paid'), bill(D2, 'T2', '5', '', 'paid')])]);
    return world;
  };
  const cancelled = (date) => file([bill(D1, 'P1', '0', '', 'cancel'), bill(D1, 'T1', '1', '', 'paid'), bill(date, 'T3', '6', '', 'paid')]);
  const world = start();
  assert.deepEqual(world.importFiles([cancelled(D3)]).kinds, ['review']);
  assert.deepEqual(world.stateOf('P1'), [['open', '', 'cleared-then-reversed', '']]);
  const redo = start();
  redo.done.clear();
  assert.deepEqual([redo.importFiles([cancelled(D1)]).kinds, redo.stateOf('P1')[0][1]], [['void'], 'void']);
});

test('首次即取消的识别值被另一笔取消类账单复用：提示与留底写当前这一笔的日期与金额；同一笔重复导入不改记录', () => {
  const world = createWorld();
  const day = (date, amount) => file([bill(date, 'P1', amount, '', 'cancel'), bill(date, `T${date}`, '5', '', 'paid')]);
  world.importFiles([day(D1, '100')]);
  assert.equal(world.importFiles([day(D1, '100')]).plan.mutations.length, 0);
  const [notice] = world.importFiles([day(D2, '40')]).plan.notices;
  assert.deepEqual([notice.kind, notice.billDate, notice.creditAmount], ['excluded', D2, '40']);
  assert.deepEqual([world.records.length, world.records[0].billDate, world.records[0].creditAmount], [1, D2, '40']);
});

test('账单日后移的终态账单：消除记录的同时写明文件里的这一行没有重复出账', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'P1', '100', '', 'pending')])]);
  const { plan } = world.importFiles([file([bill(D2, 'P1', '100', '', 'paid'), bill(D2, 'T2', '5', '', 'paid')])]);
  assert.deepEqual([plan.notices[0].kind, plan.notices[0].omitted], ['cleared', true]);
});

// ===== 代码审查第 1 轮：哪些日期真的重新生成、记录怎样跟着变 =====

const paid = (date, id, credit = '5', options) => bill(date, id, credit, '', 'paid', options);

test('账号或日期读不准：过渡态、取消类终态与对应到已有记录的行拒绝生成，不整批跳过；普通账单照常', () => {
  const misread = { accountTextChanged: true };
  for (const status of ['pending', 'cancel']) {
    assert.throws(() => createWorld().importFiles([file([bill(D1, 'X', '100', '', status, misread)])]), /读出来与原文不同/, status);
  }
  assert.equal(createWorld().importFiles([file([bill(D1, 'X', '100', '', 'paid', misread)])]).rows.length, 1);
  const world = createWorld();
  world.importFiles([file(day1('pending'))]);
  assert.throws(() => world.importFiles([file([bill(D2, 'X', '100', '', 'paid', misread)])]), /读出来与原文不同/);
});

test('同批几份文件的同一笔日期不同、其中一天已做过又没有记录：拒绝生成，不把旧日期的行换回明细', () => {
  const world = createWorld();
  world.importFiles([file([paid(D1, 'P', '7'), paid(D1, 'X', '100')])]);
  const files = [
    file([paid(D1, 'P', '7'), paid(D1, 'X', '100'), paid(D2, 'Q', '3')], { filePath: '/new.xlsx' }),
    file([bill(D2, 'X', '100', '', 'pending'), paid(D2, 'R', '8')], { filePath: '/old.xlsx' })
  ];
  assert.throws(() => world.importFiles(files), /账单日期不同，其中一天已做过/);
});

test('同批里旧日期的一行与当前日期的一行识别值相同、金额不同：拒绝生成，不静默去掉当前这一笔', () => {
  const world = createWorld();
  world.importFiles([file(day1('pending'))]);
  assert.throws(() => world.importFiles([
    file([...day1('cancel'), ...day2], { filePath: '/a.xlsx' }), file([bill(D2, 'X', '50', '', 'pending')], { filePath: '/b.xlsx' })
  ]), /收支金额不同/);
});

test('重做账单日时留下的行全是取消类：那天的明细与余额没有变，原记录不作废，之后不重复出账', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  const redo = world.importFiles([file([bill(D1, 'Y', '9', '', 'cancel'), paid(D1, 'B1', '1', { account: 'B' })])]);
  assert.deepEqual([redo.rows.map((row) => row[1]), redo.kinds, world.stateOf('X')], [['B1'], ['review'], [['open', '', '', '']]]);
  assert.deepEqual(world.stateOf('Y'), [['open', '', 'not-recorded', '']], '那天的余额没有重写，Y 之前是否已计入无法确认');
  const next = world.importFiles([file([paid(D2, 'X', '100'), paid(D2, 'P2')])]);
  assert.deepEqual([next.rows.map((row) => row[1]), next.kinds], [['P2'], ['cleared']]);
});

test('重做账单日时只剩这一笔、且已取消：那天的余额没有重写，不能只留底，等之后的账单再冲销', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending'), paid(D1, 'B1', '1', { account: 'B' })])]);
  const same = world.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D1, 'B1', '1', { account: 'B' })])]);
  assert.deepEqual([same.rows.map((row) => row[1]), same.kinds, world.stateOf('X')], [['B1'], ['reversal-deferred'], [['open', '', '', '']]]);
  const later = world.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D2, 'P2')])]);
  assert.deepEqual(later.rows, [[D2, 'P2', '5', '', 'paid'], [D2, 'X', '', '100', 'cancel']]);
});

test('重做账单日时已消除的这一笔不在文件里：记录作废，之后换日期出现时照常出账', () => {
  const world = createWorld();
  world.importFiles([file(day1('pending'))]);
  world.importFiles([file(day1('paid'))]);
  assert.deepEqual([world.importFiles([file([day1('paid')[0]])]).kinds, world.stateOf('X')], [['void'], [['resolved', 'void', '', '']]]);
  assert.deepEqual(world.importFiles([file([paid(D2, 'X', '100'), paid(D2, 'P2')])]).rows.map((row) => row[1]), ['X', 'P2']);
});

test('标记已处理后重做账单日：照常出账、不重新打开，已取消的也照原来计入，之后不再冲销', () => {
  const world = createWorld();
  world.importFiles([file(day1('pending'))]);
  Object.assign(world.records[0], { status: 'resolved', resolution: 'handled' });
  const handled = [['resolved', 'handled', '', '']];
  assert.deepEqual([world.importFiles([file(day1('pending'))]).rows.map((row) => row[1]), world.stateOf('X')], [['P1', 'X'], handled]);
  const cancelled = world.importFiles([file(day1('cancel'))]);
  assert.deepEqual([cancelled.rows, cancelled.kinds, world.stateOf('X')],
    [[[D1, 'P1', '7', '', 'paid'], [D1, 'X', '100', '', 'pending']], ['handled-billed'], handled]);
  assert.deepEqual([world.importFiles([file([...day1('cancel'), ...day2])]).rows.map((row) => row[1]), world.stateOf('X')], [['P2'], handled]);
});

test('首次即取消、没有出账的，日期后移变成其他状态：提示核对、不自动入账；原账单日重做时按当前文件重新推导', () => {
  const world = createWorld();
  world.importFiles([file(day1('cancel'))]);
  const moved = world.importFiles([file([paid(D2, 'X', '100'), paid(D2, 'P2')])]);
  assert.deepEqual([moved.rows.map((row) => row[1]), moved.kinds, moved.plan.notices[0].omitted, world.stateOf('X')],
    [['P2'], ['review'], true, [['open', '', 'changed-after-excluded', '']]]);
  const redo = createWorld();
  redo.importFiles([file(day1('cancel'))]);
  assert.deepEqual([redo.importFiles([file(day1('paid'))]).rows.map((row) => row[1]), redo.stateOf('X')], [['P1', 'X'], [['resolved', 'cleared', '', '']]]);
});

test('同批几份文件去掉过同一笔：条目记下相互关系，只覆盖其中一份时能拦下', () => {
  const world = createWorld();
  const { entries } = world.importFiles([
    file([bill(D1, 'X', '100', '', 'pending'), paid(D1, 'P', '7')], { filePath: '/a.xlsx' }),
    file([bill(D1, 'X', '100', '', 'pending'), paid(D1, 'Q', '3')], { filePath: '/b.xlsx' })
  ]);
  for (const replaced of ['/a.xlsx', '/b.xlsx']) {
    assert.deepEqual(findDuplicateKeeperReplacementConflicts(entries, [replaced]).map((item) => item.filePaths), [['/a.xlsx', '/b.xlsx'].map((item) => path.resolve(item))]);
  }
  assert.deepEqual(findDuplicateKeeperReplacementConflicts(entries, ['/a.xlsx', '/b.xlsx']), []);
});

test('同一渠道里没有参与本批的子模板：重做冲销日时它的反向明细照样带上，每笔只带一次', () => {
  const world = createWorld();
  const scope = 'channel:1';
  const a = (bills) => file(bills, { filePath: '/a.xlsx', scope });
  const b = (bills) => file(bills, { filePath: '/b.xlsx', scope, templateId: 2 });
  world.importFiles([a(day1('pending'))]);
  world.importFiles([a([...day1('cancel'), paid(D2, 'P2', '3')]), b([paid(D2, 'Q2', '4')])]);
  const redo = world.importFiles([b([paid(D2, 'Q2', '4')])], { siblingTemplateIds: new Map([[scope, [1, 2]]]) });
  assert.deepEqual([redo.rows, redo.kinds], [[[D2, 'Q2', '4', '', 'paid'], [D2, 'X', '', '100', 'cancel']], ['reversal-repeated']]);
});

test('多币种拆分的反向明细只带上一部分：没带上的账户逐个提示', () => {
  const world = createWorld();
  // 一行拆成 USD 收入与 EUR 支出
  const split = (status, date = D1) => ({ ...bill(date, 'X', '100', '', status), lines: [['100', '', 'USD'], ['', '2', 'EUR']] });
  world.importFiles([file([split('pending')])]);
  world.importFiles([file([split('cancel'), paid(D2, 'P2')])]);
  // Billflow 换内容重投：上次写入的余额已撤回，新文件只有 USD
  [...world.done].filter((key) => key.endsWith(D2)).forEach((key) => world.done.delete(key));
  const redelivered = world.importFiles([file([paid(D2, 'P2', '6')])], { batchStartDate: D2, batchEndDate: D2 });
  assert.deepEqual([redelivered.rows, redelivered.kinds],
    [[[D2, 'P2', '6', '', 'paid'], [D2, 'X', '', '100', 'cancel'], [D2, 'X', '2', '', 'cancel']], ['reversal-repeated']]);
  // 界面导入：余额可能是人工删除的，本次文件没有 EUR 就不带上，提示核对
  [...world.done].filter((key) => key.endsWith(D2)).forEach((key) => world.done.delete(key));
  const redo = world.importFiles([file([paid(D2, 'P2', '6')])]);
  assert.deepEqual(redo.rows, [[D2, 'P2', '6', '', 'paid'], [D2, 'X', '', '100', 'cancel']]);
  assert.deepEqual(redo.plan.notices.map(({ kind, currency, creditAmount }) => [kind, currency, creditAmount]),
    [['reversal-repeated', 'USD', '100'], ['reversal-missing', 'EUR', '2']]);
});

test('金额变成 0 的终态同样参与同批比对：两份文件终态不同、同一文件内重复时拒绝', () => {
  const start = () => {
    const world = createWorld();
    world.importFiles([file(day1('pending'))]);
    return world;
  };
  const zeroed = bill(D1, 'X', '0', '', 'cancel');
  assert.throws(() => start().importFiles([
    file([zeroed, ...day2], { filePath: '/a.xlsx' }), file([...day1('paid'), paid(D2, 'Q')], { filePath: '/b.xlsx' })
  ]), /几份文件里的终态不同/);
  assert.throws(() => start().importFiles([file([...day1('pending'), zeroed, ...day2])]), /同一文件内重复/);
});

test('金额按输出精度比较，不留容差；收支方向相反的小额不当成同一笔', () => {
  const row = (credit, debit) => ({ 'Credit Amount': credit, 'Debit Amount': debit, MerchantId: 'A1', Currency: 'USD' });
  assert.equal(compareOutputRows([row('100', '')], [row('100.0000001', '')]), 'amount-mismatch');
  // 有效数字超过 15 位：转成数字后两者相同，仍要认得出不同
  assert.equal(compareOutputRows([row('10000.000000000001', '')], [row('10000.000000000002', '')]), 'amount-mismatch');
  assert.equal(compareOutputRows([row('12345678901234567.10', '')], [row('12,345,678,901,234,567.1', '0')]), '');
  assert.equal(compareOutputRows([row(0.1 + 0.2, '')], [row('0.3', '')]), '');
  assert.equal(compareOutputRows([row('0.0000005', '')], [row('', '0.0000005')]), 'amount-mismatch');
  assert.equal(compareOutputRows([row(0.1 + 0.2, '')], [row('0.3', '')]), '');
});

test('几份文件里的同一笔都被去掉：每一行都能在日志里查到', () => {
  const world = createWorld();
  const { plan } = world.importFiles([
    file([paid(D1, 'P', '7'), bill(D1, 'X', '100', '', 'cancel')], { filePath: '/a.xlsx' }),
    file([bill(D1, 'X', '100', '', 'cancel'), paid(D1, 'Q', '3')], { filePath: '/b.xlsx' })
  ]);
  assert.deepEqual(plan.dropRowNumbers, [[3], [2]]);
  assert.deepEqual([plan.notices.map((item) => [item.fileIndex, item.sourceRowNumber]), plan.traces.map((item) => [item.fileIndex, item.sourceRowNumber])], [[[0, 3]], [[1, 2]]]);
});

test('冲销日已有余额、本批又没有那天的明细：不冲销，等之后的账单；冲销日只有反向明细时重新导入结果不变', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  world.importFiles([file([paid(D3, 'P3')])]);
  const other = paid(D3, 'B3', '1', { account: 'B' });
  const blocked = world.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), other])]);
  assert.deepEqual([blocked.rows.map((row) => row[1]), blocked.kinds], [['B3'], ['reversal-deferred']]);

  const alone = createWorld();
  alone.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  const last = () => [file([bill(D1, 'X', '100', '', 'cancel'), other])];
  const expected = [[D3, 'B3', '1', '', 'paid'], [D3, 'X', '', '100', 'cancel']];
  assert.deepEqual([alone.importFiles(last()).rows, alone.records[0].reversalAlone], [expected, ['["A1","USD"]']]);
  assert.deepEqual(alone.importFiles(last()).rows, expected);
});

test('反向明细的 Pending字段列按各输出行自己的映射取值', () => {
  const recorded = [{ Remark: 'old', Status: 'pending' }, { Remark: 'pending', Status: 'pending' }];
  const current = [{ Remark: 'new', Status: 'cancel' }, { Remark: 'cancel', Status: 'cancel' }];
  assert.deepEqual(buildReversalRows({ recorded, current, targets: [['Status'], ['Status', 'Remark']], reversalDate: D2 }).map((row) => [row.Remark, row.Status]),
    [['old', 'cancel'], ['cancel', 'cancel']]);
});

test('没有记录的一笔当天重新下载变成取消、那天又没有别的明细：余额里还留着它，提示核对，不说成未计入', () => {
  const world = createWorld();
  world.importFiles([file([paid(D1, 'X', '100')])]);
  const again = world.importFiles([file([bill(D1, 'X', '100', '', 'cancel')])]);
  assert.deepEqual([again.rows, again.kinds, world.stateOf('X')], [[], ['review'], [['open', '', 'not-recorded', '']]]);
  // 那天还有别的明细时整天重写，这一笔确实不再计入
  const other = createWorld();
  other.importFiles([file([paid(D1, 'X', '100'), paid(D1, 'P1')])]);
  const rewritten = other.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D1, 'P1')])]);
  assert.deepEqual([rewritten.rows.map((row) => row[1]), rewritten.kinds], [['P1'], ['excluded']]);
});

test('一行拆成两个币种、只有一个币种那天重新生成：不只改一半，照原来计入，等之后的账单冲销；文件里没有这一笔时提示核对', () => {
  const split = (status) => ({ ...bill(D1, 'X', '100', '', status), lines: [['100', ''], ['', '3', 'EUR']] });
  const world = createWorld();
  world.importFiles([file([split('pending'), paid(D1, 'P1')])]);
  const same = world.importFiles([file([split('cancel'), paid(D1, 'P1')])]);
  assert.deepEqual([same.full.map((row) => [row[6], row[3]]), same.kinds], [[['P1', 'USD'], ['X', 'USD']], ['reversal-deferred']]);
  const later = world.importFiles([file([split('cancel'), paid(D1, 'P1'), paid(D2, 'P2')])]);
  assert.deepEqual(later.full.filter((row) => row[6] === 'X').map((row) => row.slice(0, 6)),
    [[D2, D2, 'A1', 'USD', '', '100'], [D2, D2, 'A1', 'EUR', '3', '']]);

  const gone = createWorld();
  gone.importFiles([file([split('pending'), paid(D1, 'P1')])]);
  const without = gone.importFiles([file([paid(D1, 'P1')])]);
  assert.deepEqual([without.full.map((row) => [row[6], row[3]]), gone.stateOf('X')], [[['P1', 'USD'], ['X', 'USD']], [['open', '', 'missing-in-file', '']]]);
});

test('原账单日的余额被人工删除、这一笔又换了日期：无法确认是否已计入，提示核对、不冲销；余额补回后照常处理', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  world.done.delete(`A1|USD|${D1}`);
  const moved = file([bill(D2, 'X', '100', '', 'cancel'), paid(D3, 'P3')]);
  const next = world.importFiles([moved]);
  assert.deepEqual([next.rows.map((row) => row[1]), next.kinds, world.stateOf('X')], [['P3'], ['review'], [['open', '', 'bill-day-missing', '']]]);
  world.done.add(`A1|USD|${D1}`);
  assert.deepEqual(world.importFiles([moved]).kinds, ['reversed']);
});

// ===== Codex 第 2 轮审查的复现 =====
const refusedWith = (run, pattern) => assert.throws(run, (error) => error.code === 'PENDING_BILL_ROWS_INVALID' && pattern.test(error.detailLines.join()));
const splitBill = (date, id, status) => ({ ...bill(date, id, '100', '', status), lines: [['100', '', 'USD'], ['', '2', 'EUR']] });

test('冲销日只有反向明细：按账户记，当天的几笔一起带上；另一币种那天有别的明细时不单独带上它的反向明细', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending'), bill(D1, 'Y', '20', '', 'pending')])]);
  const other = paid(D3, 'B3', '1', { account: 'B' });
  world.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), bill(D1, 'Y', '20', '', 'cancel'), other])]);
  assert.deepEqual(world.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), other])]).rows.map((row) => [row[1], row[3]]), [['B3', ''], ['X', '100'], ['Y', '20']]);

  const split = createWorld();
  split.importFiles([file([splitBill(D1, 'X', 'pending')])]);
  split.importFiles([file([splitBill(D1, 'X', 'cancel'), paid(D3, 'P3')])]);
  assert.deepEqual(split.records[0].reversalAlone, ['["A1","EUR"]']);
  const again = split.importFiles([file([splitBill(D1, 'X', 'cancel'), other])]);
  assert.deepEqual(again.full.map((row) => [row[6], row[3]]), [['B3', 'USD'], ['X', 'EUR']]);
});

test('Billflow 更正重投、没有参与本批的子模板：那天重做后已不含它的过渡态账单，记录作废，之后不会冲销一笔已不在账里的收入', () => {
  const world = createWorld();
  const sub2 = (rows) => file(rows, { templateId: 2, filePath: '/b.xlsx' });
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending')]), sub2([paid(D1, 'P1')])], { batchEndDate: D1 });
  world.done.clear();
  const siblings = { siblingTemplateIds: new Map([['template:1', [1, 2, 1]]]) };
  const redo = world.importFiles([sub2([paid(D1, 'P1', '8')])], { batchEndDate: D1, ...siblings });
  assert.deepEqual([redo.rows.length, redo.kinds, world.stateOf('X')], [1, ['void'], [['resolved', 'void', '', '']]]);
  assert.deepEqual(redo.plan.templateIds.sort(), [1, 2]);
  const later = world.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D2, 'P2')])], { batchEndDate: D2 });
  assert.deepEqual([later.rows.map((row) => row[1]), later.kinds], [['P2'], ['review']]);
});

test('同批几份文件的同一笔：都在旧日期时金额不同也拒绝；日期不同、其中一天已做过时不分哪一份是终态', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  const later = paid(D2, 'P2');
  [['100', '50'], ['50', '100'], ['100', '0']].forEach((credits) => refusedWith(() => world.importFiles(credits.map((credit, index) => (
    file([bill(D1, 'X', credit, '', index ? 'cancel' : 'pending'), later], { filePath: `/${index}.xlsx` })
  ))), /收支金额不同/));
  assert.deepEqual(world.stateOf('X'), [['open', '', '', '']]);

  const fresh = createWorld();
  fresh.importFiles([file([paid(D1, 'P1')])]);
  [['pending', 'paid'], ['paid', 'pending']].forEach(([older, newer]) => refusedWith(() => fresh.importFiles([
    file([bill(D1, 'X', '100', '', older)], { filePath: '/a.xlsx' }), file([bill(D2, 'X', '100', '', newer)], { filePath: '/b.xlsx' })
  ]), /账单日期不同，其中一天已做过/));
});

test('标记已处理后重做账单日：金额变了也照原来计入的输出并提示核对，不改记录', () => {
  for (const status of ['paid', 'pending', 'unknown']) {
    const world = createWorld();
    world.importFiles([file(day1('pending'))]);
    world.updateRecord('X', { status: 'resolved', resolution: 'handled' });
    world.done.clear();
    const redo = world.importFiles([file([bill(D1, 'P1', '7', '', 'paid'), bill(D1, 'X', '60', '', status)])]);
    assert.deepEqual([redo.rows.map((row) => [row[1], row[2]]), redo.kinds, world.records[0].creditAmount], [[['P1', '7'], ['X', '100']], ['review'], '100'], status);
    assert.equal(world.records[0].resolution, 'handled');
  }
});

test('同一会话【导出全部】：重做那天后已取消、已作废的一笔不再从之前的导入里带出来；之后日期的冲销照常两边都在', () => {
  for (const [rows, resolution] of [[[bill(D1, 'X', '100', '', 'cancel'), paid(D1, 'P5', '5')], 'excluded'], [[paid(D1, 'P5', '5')], 'void']]) {
    const world = createWorld();
    world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
    world.importFiles([file(rows, { filePath: '/b.xlsx' })]);
    assert.deepEqual([world.exportAll(), world.stateOf('X')[0][1]], [[['P5', 'USD', 5]], resolution]);
  }
  const normal = createWorld();
  normal.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  normal.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D2, 'P2')], { filePath: '/b.xlsx' })]);
  assert.deepEqual(normal.exportAll(), [['X', 'USD', 100], ['P2', 'USD', 5], ['X', 'USD', -100]]);
});

test('同一会话【导出全部】：只重做了一个币种的冲销日，另一币种的反向明细仍保留；改识别字段后同一笔仍只计一次', () => {
  const world = createWorld();
  world.importFiles([file([splitBill(D1, 'X', 'pending')])]);
  world.importFiles([file([splitBill(D1, 'X', 'cancel'), paid(D2, 'P2')], { filePath: '/b.xlsx' })]);
  world.importFiles([file([paid(D2, 'P2', '2')], { filePath: '/c.xlsx' })]);
  assert.deepEqual(world.exportAll().filter(([id]) => id === 'X').map(([, currency, net]) => [currency, net]).sort(),
    [['EUR', -2], ['EUR', 2], ['USD', -100], ['USD', 100]]);

  const renamed = createWorld();
  renamed.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  renamed.updateRecord('X', { identityKey: '["R"]' });
  renamed.importFiles([file([bill(D1, 'R', '100', '', 'pending'), paid(D1, 'P5', '5')], { filePath: '/b.xlsx' })]);
  assert.deepEqual([renamed.exportAll(), renamed.records.length], [[['R', 'USD', 100], ['P5', 'USD', 5]], 1]);
});

test('几份文件共同触发一次冲销：反向明细只在其中一份里，只覆盖任意一份都拦下', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  const { entries } = world.importFiles([
    file([bill(D1, 'X', '100', '', 'cancel'), paid(D2, 'P2', '7')], { filePath: '/a.xlsx' }),
    file([bill(D1, 'X', '100', '', 'cancel'), paid(D2, 'P3', '3')], { filePath: '/b.xlsx' })
  ]);
  ['/a.xlsx', '/b.xlsx'].forEach((target) => assert.equal(findDuplicateKeeperReplacementConflicts(entries, [target]).length, 1, target));
  assert.deepEqual(findDuplicateKeeperReplacementConflicts(entries, ['/a.xlsx', '/b.xlsx']), []);
});

test('对应到已有记录的仅消除终态缺账单日期或账户：拒绝生成；没有记录的照普通账单', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  refusedWith(() => world.importFiles([file([bill('', 'X', '100', '', 'paid'), paid(D2, 'P2')])]), /第 2 行：.*缺少账单日期/);
  refusedWith(() => world.importFiles([file([bill(D1, 'X', '100', '', 'paid', { account: '' }), paid(D2, 'P2')])]), /第 2 行：.*缺少账单日期、账户号/);
  assert.equal(world.importFiles([file([bill('', 'Z', '1', '', 'paid'), paid(D2, 'P2')])]).rows.length, 2);
});

test('原账单日余额被人工删除、文件里没有那天的明细，只是日期落在本批范围内：不算重做，提示核对', () => {
  const world = createWorld();
  world.importFiles([file([paid(D1, 'P1')])]);
  world.importFiles([file([bill(D2, 'X', '100', '', 'pending')])]);
  world.done.delete(`A1|USD|${D2}`);
  const next = world.importFiles([file([paid(D1, 'P1'), bill(D3, 'X', '100', '', 'paid'), paid(D3, 'P3', '5')])]);
  assert.deepEqual([next.rows.map((row) => row[1]), next.kinds, world.stateOf('X')], [['P3'], ['review'], [['open', '', 'bill-day-missing', '']]]);
});

test('首次就是取消、拆成两个币种而只有一个币种那天有余额：不输出，不盖掉那天原有的余额，提示核对', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'Y', '40', '', 'pending')])]);
  const next = world.importFiles([file([splitBill(D1, 'X', 'cancel'), paid(D2, 'P2')])]);
  assert.deepEqual([next.rows.map((row) => row[1]), next.kinds], [['P2'], ['review']]);
  // 之后重复导入仍不补输出其中一个币种
  assert.deepEqual(world.importFiles([file([splitBill(D1, 'X', 'cancel'), paid(D2, 'P2')])]).rows.map((row) => row[1]), ['P2']);
});

test('原账单日只靠已冲销记录存下的原账单重做：那天已标记处理的一笔也要一起带上，不会漏掉', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending'), bill(D1, 'Y', '8', '', 'pending'), bill(D1, 'Z', '1', '', 'paid', { account: 'B1' })])]);
  world.updateRecord('Y', { status: 'resolved', resolution: 'handled' });
  // 取消时渠道把两笔的账单日期都改成了 D2
  const moved = [bill(D2, 'X', '100', '', 'cancel'), bill(D2, 'Y', '8', '', 'cancel')];
  assert.deepEqual(world.importFiles([file(moved)]).rows, [[D2, 'X', '', '100', 'cancel']]);
  // 人工删除 A1 那天的余额后再导入：文件里 A1 在 D1 已没有明细
  world.done.delete(`A1|USD|${D1}`);
  const again = world.importFiles([file([bill(D1, 'Z', '1', '', 'paid', { account: 'B1' }), ...moved, ...day3])]);
  assert.deepEqual(again.rows.sort(), [[D1, 'X', '100', '', 'pending'], [D1, 'Y', '8', '', 'pending'], [D3, 'P3', '', '1', 'paid']]);
});

const splitRows = (date, status, lines) => ({ ...bill(date, 'X', '100', '', status), lines });

test('Billflow 更正重投、任务首日的一笔改到了次日：首日余额已撤回，按重做输出，不漏记', () => {
  const world = createWorld();
  const task = { batchStartDate: D1, batchEndDate: D2 };
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending'), paid(D2, 'P', '5')])], task);
  world.done.clear();
  const redo = world.importFiles([file([bill(D2, 'X', '100', '', 'paid'), paid(D2, 'P', '5')])], task);
  assert.deepEqual([redo.rows, world.stateOf('X')], [[[D2, 'X', '100', '', 'paid'], [D2, 'P', '5', '', 'paid']], [['resolved', 'cleared', '', '']]]);
});

test('有过渡态账单的那天由几份文件一起写出：只覆盖其中一份时拦下；别的账户、没有记录的日期不受影响', () => {
  const conflicts = (first, second) => {
    const { entries } = createWorld().importFiles([file(first, { filePath: '/a.xlsx' }), file(second, { filePath: '/b.xlsx' })]);
    return ['/a.xlsx', '/b.xlsx'].map((filePath) => findDuplicateKeeperReplacementConflicts(entries, [filePath]).length);
  };
  const pending = bill(D1, 'X', '100', '', 'pending');
  assert.deepEqual(conflicts([pending], [paid(D1, 'Y', '5')]), [1, 1]);
  assert.deepEqual(conflicts([pending], [bill(D1, 'Y', '5', '', 'paid', { account: 'B1' })]), [0, 0]);
  assert.deepEqual(conflicts([paid(D1, 'X', '100')], [paid(D1, 'Y', '5')]), [0, 0]);
});

test('首次导入时同批既有过渡态又有仅消除终态：只计一次并留底，之后重做、又被取消都认得出', () => {
  const world = createWorld();
  const both = (seq, note) => [
    file([bill(D1, 'X', '100', '', 'pending'), paid(D1, note)], { filePath: `/${seq}-a.xlsx` }), file([paid(D1, 'X', '100')], { filePath: `/${seq}-b.xlsx` })
  ];
  world.importFiles(both(1, 'P'));
  assert.deepEqual([world.stateOf('X'), world.records[0].pendingStateText, world.records[0].finalStateText], [[['resolved', 'cleared', '', '']], 'pending', 'paid']);
  world.importFiles(both(2, 'Q'));
  assert.equal(world.exportAll().filter(([id]) => id === 'X').length, 1);
  assert.deepEqual(world.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), ...day2])]).plan.notices.map(({ kind, reviewReason }) => [kind, reviewReason]),
    [['review', 'cleared-then-reversed']]);
});

test('渠道里已取消勾选、有文件参与本批的子模板：重做的日期里有它已冲销的账单时拒绝，不重复带上；其他日期照常', () => {
  const world = createWorld();
  const scope = 'channel:1';
  const siblings = { siblingTemplateIds: new Map([[scope, [1, 2]]]) };
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending')], { scope })], siblings);
  world.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), ...day2], { scope })], siblings);
  const disabled = (bills) => Object.assign(file(bills, { filePath: '/off.xlsx', scope, enabled: false }), { matchedTemplateId: 1 });
  const other = (bills) => file(bills, { filePath: '/on.xlsx', scope, templateId: 2 });
  assert.deepEqual(world.importFiles([disabled([paid(D3, 'P3')]), other([paid(D3, 'Q3')])], siblings).rows.map((row) => row[1]), ['P3', 'Q3']);
  world.done.delete(`A1|USD|${D1}`);
  assert.throws(() => world.importFiles([disabled([bill(D1, 'X', '100', '', 'cancel')]), other([paid(D1, 'Q', '5'), paid(D4, 'Q4')])], siblings), (error) => (
    error.code === 'PENDING_BILL_TEMPLATE_DISABLED' && /模板编号 1/.test(error.persistedDetailLines.join()) && error.detailLines.length === 1
  ));
});

test('拆分成两个币种的一笔，第一行归零后只剩另一币种：按行数不一致提示核对，不当成新的一笔重复计入', () => {
  const two = [['100', '', 'USD'], ['', '2', 'EUR']];
  const feeOnly = [['0', '', 'USD'], ['', '2', 'EUR']];
  ['paid', 'cancel'].forEach((status) => {
    const world = createWorld();
    world.importFiles([file([splitRows(D1, 'pending', two)])]);
    const next = world.importFiles([file([splitRows(D2, status, feeOnly), ...day2])]);
    assert.deepEqual([next.rows.map((row) => row[1]), world.stateOf('X')], [['P2'], [['open', '', 'split-mismatch', '']]]);
  });
  // 同批两份文件里拆出的行不同
  assert.throws(() => createWorld().importFiles([
    file([splitRows(D1, 'pending', two)], { filePath: '/a.xlsx' }), file([splitRows(D1, 'paid', feeOnly)], { filePath: '/b.xlsx' })
  ]), /收支金额不同/);
  // 同一文件里识别值相同、币种不同的两行是两笔
  const pair = createWorld();
  pair.importFiles([file([bill(D1, 'X', '100', '', 'pending'), bill(D1, 'X', '90', '', 'pending', { currency: 'EUR' })])]);
  assert.equal(pair.records.length, 2);
});

test('币种为空：过渡态、取消类终态、对应到已有记录的一律拒绝并给出行号；没有记录的照普通账单', () => {
  const blank = (id, status) => bill(D2, id, '100', '', status, { currency: '' });
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  [['Y', 'pending'], ['Y', 'cancel'], ['X', 'paid']].forEach(([id, status]) => {
    assert.throws(() => world.importFiles([file([paid(D2, 'P2'), blank(id, status)])]), (error) => /第 3 行：.*币种/.test(error.detailLines.join()));
  });
  assert.deepEqual(world.importFiles([file([paid(D2, 'P2'), blank('Y', 'paid')])]).rows.map((row) => row[1]), ['P2', 'Y']);
});

test('发生额是 0 的过渡态同样参与比对：同批金额不同时拒绝；单独出现时提示核对，不记成终态', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  const zero = bill(D1, 'X', '0', '', 'pending');
  assert.throws(() => world.importFiles([
    file([zero, paid(D2, 'P2')], { filePath: '/a.xlsx' }), file([bill(D1, 'X', '100', '', 'cancel'), paid(D2, 'Q2')], { filePath: '/b.xlsx' })
  ]), /收支金额不同/);
  world.importFiles([file([zero, ...day2])]);
  assert.deepEqual([world.stateOf('X'), world.records[0].finalStateText], [[['open', '', 'amount-mismatch', '']], '']);
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending'), ...day2])]);
  assert.deepEqual(world.stateOf('X'), [['open', '', '', '']]);
});

test('界面重做还没有余额的一天、取消后那天一行不剩：文件里已没有的另一笔同样作废，【导出全部】不再带出', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending'), bill(D1, 'Y', '50', '', 'pending')])]);
  world.done.clear();
  world.importFiles([file([bill(D1, 'Y', '50', '', 'cancel'), bill(D1, 'Z', '1', '', 'paid', { account: 'B1' })])]);
  assert.deepEqual([world.stateOf('X')[0][1], world.stateOf('Y')[0][1], world.exportAll()], ['void', 'excluded', [['Z', 'USD', 1]]]);
});

test('拆分账单第一行归零、状态又不在判定规则里：仍认得出是记录里的那一笔，提示核对，换了日期也不重复计入', () => {
  const world = createWorld();
  world.importFiles([file([splitRows(D1, 'pending', [['100', '', 'USD'], ['', '2', 'EUR']])])]);
  const next = world.importFiles([file([splitRows(D2, 'failed', [['0', '', 'USD'], ['', '2', 'EUR']]), ...day2])]);
  assert.deepEqual([next.rows.map((row) => row[1]), world.stateOf('X')], [['P2'], [['open', '', 'split-mismatch', '']]]);
});

test('拆分账单识别值相同、第一行币种不同的是两笔：手续费币种相同也各算各的，不合并、不拒绝', () => {
  const dollars = splitRows(D1, 'pending', [['100', '', 'USD'], ['', '2', 'EUR']]);
  const pounds = splitRows(D2, 'pending', [['90', '', 'GBP'], ['', '4', 'EUR']]);
  const world = createWorld();
  world.importFiles([file([dollars])]);
  assert.deepEqual(world.importFiles([file([pounds, ...day2])]).rows.map((row) => [row[1], row[2], row[3]]), [['X', '90', ''], ['X', '', '4'], ['P2', '3', '']]);
  assert.deepEqual(world.records.map((record) => [record.currency, record.billDate, record.reviewReason]), [['USD', D1, ''], ['GBP', D2, '']]);
  const together = createWorld();
  together.importFiles([file([dollars], { filePath: '/a.xlsx' }), file([pounds], { filePath: '/b.xlsx' })]);
  assert.equal(together.records.length, 2);
});

test('拆分账单第一行归零后重做账单日：仍归在原来的币种上，之后同一文件里又出现另一行时按重复拒绝，不错认、不重复计入', () => {
  const world = createWorld();
  const task = (date) => ({ batchStartDate: date, batchEndDate: date });
  const feeOnly = (date, status) => splitRows(date, status, [['0', '', 'USD'], ['', '2', 'EUR']]);
  world.importFiles([file([splitRows(D1, 'pending', [['100', '', 'USD'], ['', '2', 'EUR']])])], task(D1));
  world.done.clear();
  const redo = world.importFiles([file([feeOnly(D1, 'pending'), paid(D1, 'P1')])], task(D1));
  // 占位行不写进明细
  assert.deepEqual(redo.rows.map((row) => [row[1], row[2], row[3]]), [['X', '', '2'], ['P1', '5', '']]);
  assert.deepEqual([world.records.length, world.records[0].currency, world.records[0].outputRows.length], [1, 'USD', 1]);
  assert.throws(() => world.importFiles([file([splitRows(D2, 'pending', [['110', '', 'USD'], ['', '0', 'EUR']]), feeOnly(D2, 'paid')])], task(D2)), /同一文件内重复/);
  assert.deepEqual(world.importFiles([file([feeOnly(D2, 'paid'), ...day2])], task(D2)).rows.map((row) => row[1]), ['P2']);
  assert.equal(world.stateOf('X')[0][1], 'cleared');
});

test('拆分账单第一行没有金额、账单里也没写它的币种：同一账户下识别值只对应一笔时归到那一笔，对应多笔时拒绝', () => {
  const unknown = (status) => splitRows(D2, status, [['0', '', ''], ['', '2', 'EUR']]);
  const world = createWorld();
  world.importFiles([file([splitRows(D1, 'pending', [['100', '', 'USD'], ['', '2', 'EUR']])])]);
  assert.deepEqual(world.importFiles([file([unknown('paid'), ...day2])]).rows.map((row) => row[1]), ['P2']);
  assert.equal(world.stateOf('X')[0][2], 'split-mismatch');
  world.importFiles([file([splitRows(D3, 'pending', [['90', '', 'GBP'], ['', '4', 'EUR']])])]);
  assert.throws(() => world.importFiles([file([unknown('paid'), paid(D4, 'P4')])]), /对应到多笔账单/);
  // 没有对应的记录、本批也没有：照普通账单
  assert.equal(createWorld().importFiles([file([unknown('paid')])]).rows.length, 1);
});

test('渠道里已取消勾选、有文件参与本批的子模板：重做的日期里有它未消除的账单时拒绝，之后不会冲销已不在账里的一笔；标记已处理后放行', () => {
  const scope = 'channel:1';
  const siblings = { siblingTemplateIds: new Map([[scope, [1, 2]]]) };
  const world = createWorld();
  const on = (bills, templateId = 1) => file(bills, { filePath: `/on-${templateId}.xlsx`, scope, templateId });
  const off = (bills) => Object.assign(file(bills, { filePath: '/off.xlsx', scope, enabled: false }), { matchedTemplateId: 1 });
  world.importFiles([on([bill(D1, 'X', '100', '', 'pending')]), on([paid(D1, 'Q')], 2)], siblings);
  // 不重做那天：照常；它未消除的记录仍算在整个渠道里（Billflow 回执）
  const next = world.importFiles([off([paid(D2, 'P2')]), on([paid(D2, 'Q2')], 2)], siblings);
  assert.deepEqual([next.rows.length, next.plan.templateIds.sort()], [2, [1, 2]]);
  world.done.clear();
  const redo = () => world.importFiles([off([paid(D1, 'P1')]), on([paid(D1, 'Q')], 2)], siblings);
  assert.throws(redo, (error) => error.code === 'PENDING_BILL_TEMPLATE_DISABLED' && /未消除$/.test(error.detailLines[0]) && !/undefined/.test(error.persistedDetailLines[0]));
  world.updateRecord('X', { status: 'resolved', resolution: 'handled' });
  assert.equal(redo().rows.length, 2);
});

test('同一天由几份文件一起写出：不论文件顺序、有没有勾选本功能，只覆盖其中一份都拦下；没有计入的记录不算', () => {
  const pending = [bill(D1, 'X', '100', '', 'pending')];
  const build = (order) => order.map((name) => (name === 'off'
    ? Object.assign(file([paid(D1, 'A', '1')], { filePath: '/off.xlsx', enabled: false }), { matchedTemplateId: 2 })
    : file(name === 'x' ? pending : [paid(D1, 'C', '1')], { filePath: `/${name}.xlsx` })));
  [['off', 'x', 'c'], ['x', 'off', 'c'], ['c', 'off', 'x'], ['off', 'c', 'x']].forEach((order) => {
    const { entries } = createWorld().importFiles(build(order));
    order.forEach((name) => {
      const [conflict] = findDuplicateKeeperReplacementConflicts(entries, [`/${name}.xlsx`]);
      assert.deepEqual([conflict && conflict.filePaths.length, conflict && conflict.pendingBill], [3, true], `${order}：只覆盖 ${name}`);
    });
    assert.match(describeDuplicateKeeperReplacementConflicts(findDuplicateKeeperReplacementConflicts(entries, ['/x.xlsx'])).message, /一起生成了含Pending账单的同一天明细/);
  });
  // 首次就是取消、只有一个币种那天有余额：没有计入，补做另一币种时两份普通文件互不相干
  const world = createWorld();
  world.done.add(`A1|USD|${D1}`);
  world.importFiles([file([splitRows(D1, 'cancel', [['100', '', 'USD'], ['', '2', 'EUR']]), ...day2])]);
  assert.equal(world.stateOf('X')[0][2], 'not-recorded');
  const euro = (id) => bill(D1, id, '1', '', 'paid', { currency: 'EUR' });
  const { entries } = world.importFiles([file([euro('E1')], { filePath: '/a.xlsx' }), file([euro('E2')], { filePath: '/b.xlsx' })]);
  assert.deepEqual(findDuplicateKeeperReplacementConflicts(entries, ['/b.xlsx']), []);
});

test('首次同批一份是发生额 0 的过渡态、另一份是有金额的终态：金额不同，拒绝；只有 0 的行、或在同一文件里时照常', () => {
  const zero = bill(D1, 'X', '0', '', 'pending');
  assert.throws(() => createWorld().importFiles([
    file([zero, paid(D1, 'P')], { filePath: '/a.xlsx' }), file([paid(D1, 'X', '100')], { filePath: '/b.xlsx' })
  ]), /收支金额不同/);
  const alone = createWorld();
  assert.equal(alone.importFiles([file([zero, bill(D1, '', '0', '', 'pending'), paid(D1, 'P')])]).plan.mutations.length, 0);
  assert.equal(createWorld().importFiles([file([zero, paid(D1, 'X', '100')])]).plan.mutations.length, 0);
});

test('同批既有过渡态又有仅消除终态、都在做过的旧日期：同样留底并提示核对，之后换了日期不重复计入', () => {
  const world = createWorld();
  world.importFiles([file([paid(D1, 'X', '100')])]);
  world.importFiles([
    file([bill(D1, 'X', '100', '', 'pending'), paid(D2, 'P')], { filePath: '/a.xlsx' }), file([paid(D1, 'X', '100'), paid(D2, 'Q')], { filePath: '/b.xlsx' })
  ]);
  assert.deepEqual([world.stateOf('X'), world.records[0].pendingStateText, world.records[0].finalStateText], [[['open', '', 'not-recorded', '']], 'pending', 'paid']);
  assert.deepEqual(world.importFiles([file([paid(D3, 'X', '100'), paid(D3, 'P3')])]).rows.map((row) => row[1]), ['P3']);
});

test('拆成两个币种、那天都没有余额，界面只重做了一个币种：另一币种没有重做，整笔不作废，照原来计入并提示核对', () => {
  const world = createWorld();
  world.importFiles([file([splitRows(D1, 'pending', [['100', '', 'USD'], ['', '2', 'EUR']])])]);
  world.done.clear();
  world.importFiles([file([bill(D1, 'Y', '5', '', 'cancel'), paid(D1, 'Z', '1', { account: 'B1' })])]);
  assert.deepEqual(world.stateOf('X'), [['open', '', 'missing-in-file', '']]);
  assert.deepEqual(world.exportAll().filter(([id]) => id === 'X'), [['X', 'EUR', -2], ['X', 'USD', 100]]);
});

test('Billflow 任务范围按起止日算：文件带着更早的账单时，任务开始日之前、余额被删的日期不补出原账单', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending'), paid(D1, 'B', '1', { account: 'B1' })])]);
  world.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D2, 'P2'), paid(D2, 'B2', '1', { account: 'B1' })])]);
  world.done.delete(`A1|USD|${D1}`);
  const later = world.importFiles([file([paid(D1, 'B', '1', { account: 'B1' }), paid(D3, 'B3', '1', { account: 'B1' })])], { batchStartDate: D3, batchEndDate: D3 });
  assert.deepEqual(later.rows.map((row) => [row[0], row[1]]), [[D3, 'B3']]);
});

test('币种为空：只看同一账户的已有记录，别的账户流水号相同不拒绝；同批另一份文件里是过渡态的同样拒绝', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  const blank = (account) => bill(D2, 'X', '25', '', 'paid', { currency: '', account });
  assert.equal(world.importFiles([file([blank('B1'), paid(D2, 'P2')])]).rows.length, 2);
  assert.throws(() => world.importFiles([file([blank('A1'), paid(D2, 'P2')])]), /无法认定/);
  assert.throws(() => createWorld().importFiles([
    file([bill(D1, 'X', '100', '', 'pending')], { filePath: '/a.xlsx' }), file([bill(D1, 'X', '100', '', 'paid', { currency: '' })], { filePath: '/b.xlsx' })
  ]), (error) => /b\.xlsx 第 2 行：.*币种/.test(error.detailLines.join()));
});

test('发生额是 0 的行写明了别的币种：不归到识别值相同的另一币种记录上，那一笔照常冲销', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  const next = world.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), bill(D2, 'X', '0', '', 'pending', { currency: 'EUR' }), ...day2])]);
  assert.deepEqual([next.kinds, world.stateOf('X')], [['reversed'], [['resolved', 'reversed', '', D2]]]);
});

test('已冲销、已消除的一笔之后以发生额 0 的其他状态出现：提示核对；仍是取消类终态的对得上，不提示；更早下载的不看', () => {
  const zero = (status) => bill(D1, 'X', '0', '', status);
  const reversed = createWorld();
  reversed.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  reversed.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), ...day2])]);
  assert.deepEqual(reversed.importFiles([file([zero('cancel'), ...day3])]).kinds, []);
  assert.deepEqual(reversed.importFiles([file([zero('pending'), paid(D4, 'P4')])]).kinds, ['review']);
  assert.deepEqual(reversed.stateOf('X'), [['open', '', 'changed-after-reversal', D2]]);
  // 仍算已冲销，不会再冲销一次；又变回取消时恢复
  assert.deepEqual(reversed.importFiles([file([zero('cancel'), paid(D5, 'P5')])]).rows.filter((row) => Number(row[2] || row[3])).map((row) => row[1]), ['P5']);
  assert.deepEqual(reversed.stateOf('X'), [['resolved', 'reversed', '', D2]]);
  const cleared = createWorld();
  cleared.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  cleared.importFiles([file([paid(D1, 'X', '100'), ...day3])]);
  assert.deepEqual(cleared.importFiles([file([zero('pending'), ...day2])]).kinds, []);
  cleared.importFiles([file([zero('pending'), paid(D4, 'P4')])]);
  assert.deepEqual(cleared.stateOf('X'), [['open', '', 'changed-after-clear', '']]);
});

test('原账单日重做、几份文件里的日期不同且其中一天已做过：无法确定记在哪天，拒绝生成', () => {
  const world = createWorld();
  const task = { batchStartDate: D1, batchEndDate: D4 };
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])], { batchStartDate: D1, batchEndDate: D1 });
  world.done.clear();
  world.done.add(`A1|USD|${D3}`);
  assert.throws(() => world.importFiles([
    file([bill(D2, 'X', '100', '', 'pending')], { filePath: '/a.xlsx' }), file([paid(D3, 'X', '100'), paid(D4, 'P4')], { filePath: '/b.xlsx' })
  ], task), /账单日期不同/);
});

// ===== release/v3.2.35 集成审查第 1 轮的复现 =====
test('同一会话【导出全部】：取消或作废那一笔的文件被反复覆盖后，之前导入的仍不会带出来', () => {
  for (const [rows, resolution] of [[[bill(D1, 'X', '100', '', 'cancel'), paid(D1, 'Y')], 'excluded'], [[paid(D1, 'Y')], 'void']]) {
    const world = createWorld();
    world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
    [false, true, true, true].forEach((cover) => {
      world.importFiles([file(rows, { filePath: '/b.xlsx' })], { cover });
      assert.deepEqual([world.exportAll(), world.stateOf('X')[0][1]], [[['Y', 'USD', 5]], resolution]);
    });
  }
});

test('已消除后原账单日的余额被删除：转为核对但仍记得已消除，余额补回后变成取消类终态时提示核对，不自动冲销', () => {
  const prepare = () => {
    const world = createWorld();
    world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
    world.importFiles([file([bill(D1, 'X', '100', '', 'paid'), paid(D2, 'P2')])]);
    world.done.delete(`A1|USD|${D1}`);
    const moved = world.importFiles([file([paid(D3, 'X', '100'), paid(D3, 'P3')])]);
    assert.deepEqual([moved.rows.map((row) => row[1]), world.stateOf('X')], [['P3'], [['open', '', 'cleared-bill-day-missing', '']]]);
    return world;
  };
  const cancelled = prepare();
  cancelled.done.add(`A1|USD|${D1}`);
  const next = cancelled.importFiles([file([bill(D3, 'X', '100', '', 'cancel'), paid(D4, 'P4')])]);
  assert.deepEqual([next.rows.map((row) => row[1]), cancelled.stateOf('X')], [['P4'], [['open', '', 'cleared-then-reversed', '']]]);
  // 余额没补回、状态仍是仅消除：继续提示，不因此重新算作已消除；补回后恢复为已消除
  const restored = prepare();
  const again = [file([paid(D3, 'X', '100'), paid(D4, 'P4')])];
  assert.deepEqual([restored.importFiles(again).kinds, restored.stateOf('X')[0][2]], [['review'], 'cleared-bill-day-missing']);
  restored.done.add(`A1|USD|${D1}`);
  restored.importFiles(again);
  assert.deepEqual(restored.stateOf('X'), [['resolved', 'cleared', '', '']]);
});

test('已消除后状态变成判定规则里没有的值：提示补规则；之后变成取消类终态仍提示核对，状态又认得时恢复为已消除', () => {
  const at = (status, date = D3) => [file([bill(D1, 'X', '100', '', status), paid(date, `P${date}`)])];
  const prepare = () => {
    const world = createWorld();
    world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
    world.importFiles(at('paid', D2));
    const unknown = world.importFiles(at('failed'));
    assert.deepEqual([unknown.kinds, unknown.plan.notices[0].finalStateText, world.stateOf('X')], [['review'], 'failed', [['open', '', 'cleared-state-unmatched', '']]]);
    return world;
  };
  const cancelled = prepare();
  assert.deepEqual([cancelled.importFiles(at('cancel', D4)).rows.length, cancelled.stateOf('X')], [1, [['open', '', 'cleared-then-reversed', '']]]);
  const restored = prepare();
  restored.importFiles(at('paid', D4));
  assert.deepEqual(restored.stateOf('X'), [['resolved', 'cleared', '', '']]);
  // 更早下载的文件里状态不认识：不当成状态又变了
  const older = createWorld();
  older.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  older.importFiles(at('paid', D4));
  assert.deepEqual([older.importFiles(at('failed', D3)).kinds, older.stateOf('X')], [[], [['resolved', 'cleared', '', '']]]);
});

test('已取消勾选的子模板里已消除后又取消、待核对的账单：重做它的账单日同样拒绝', () => {
  const world = createWorld();
  const scope = 'channel:1';
  const siblings = { siblingTemplateIds: new Map([[scope, [1, 2]]]) };
  const on = (bills) => [file(bills, { scope })];
  world.importFiles(on([bill(D1, 'X', '100', '', 'pending')]), siblings);
  world.importFiles(on([bill(D1, 'X', '100', '', 'paid'), paid(D2, 'P2')]), siblings);
  world.importFiles(on([bill(D1, 'X', '100', '', 'cancel'), paid(D3, 'P3')]), siblings);
  assert.equal(world.stateOf('X')[0][2], 'cleared-then-reversed');
  const disabled = Object.assign(file([bill(D1, 'X', '100', '', 'cancel')], { filePath: '/off.xlsx', scope, enabled: false }), { matchedTemplateId: 1 });
  world.done.clear();
  assert.throws(() => world.importFiles([disabled, file([paid(D1, 'Q')], { filePath: '/on.xlsx', scope, templateId: 2 })], siblings),
    (error) => error.code === 'PENDING_BILL_TEMPLATE_DISABLED');
});

test('拆分账单第一行没有金额、也没写币种，又没有对应的账单：过渡态、取消类终态拒绝，不用手续费的币种建记录', () => {
  const blankLead = (status) => splitRows(D1, status, [['0', '', ''], ['', '2', 'EUR']]);
  ['pending', 'cancel'].forEach((status) => {
    refusedWith(() => createWorld().importFiles([file([paid(D1, 'P1'), blankLead(status)])]), /第 3 行：拆分账单的第一行没有写明账户或币种/);
  });
});

test('记录与提示的金额：多个币种分别写明，不算到第一行的币种上；同币种相加不经浮点', () => {
  const amounts = (lines) => {
    const world = createWorld();
    const [notice] = world.importFiles([file([splitRows(D1, 'pending', lines)])]).plan.notices;
    assert.deepEqual([notice.creditAmount, notice.debitAmount], [world.records[0].creditAmount, world.records[0].debitAmount]);
    return [notice.currency, notice.creditAmount, notice.debitAmount];
  };
  assert.deepEqual(amounts([['100', '', 'USD'], ['', '2', 'EUR']]), ['USD', '100', '2 EUR']);
  assert.deepEqual(amounts([['100.00', '', 'USD'], ['20', '', 'EUR']]), ['USD', '100 USD、20 EUR', '']);
  assert.deepEqual(amounts([['0', '', 'USD'], ['', '2', 'EUR']]), ['USD', '', '2 EUR']);
  assert.deepEqual(amounts([['10000.03', '', 'USD'], ['0.10', '', 'USD']]), ['USD', '10000.13', '']);
  assert.deepEqual(amounts([['12345678901234567.89', '', 'USD'], ['0.01', '', 'USD']]), ['USD', '12345678901234567.9', '']);
});

test('重做账单日时遇到规则外的状态：首次就是取消、没有过渡态明细的记录留下当前这一行，两份明细不会都空', () => {
  const world = createWorld();
  world.done.add(`A1|USD|${D1}`);
  world.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D2, 'P2')])]);
  assert.deepEqual([world.stateOf('X')[0][2], world.records[0].pendingSource], ['not-recorded', null]);
  world.done.clear();
  world.importFiles([file([bill(D1, 'X', '100', '', 'processing'), paid(D1, 'P1')])]);
  assert.deepEqual([world.stateOf('X')[0][2], world.records[0].pendingSource.流水号, world.records[0].finalSource], ['state-unmatched', 'X', null]);
});

test('原表有同名列、第一列原文无法核对：存下的明细里不拿后面的同名列代替它', () => {
  const entry = file([bill(D1, 'X', '100', '', 'pending')]);
  entry.detailRows.pendingBill.headers = [...SOURCE_HEADERS, '参考号', '参考号'];
  const { pendingBill: mark } = entry.detailRows.rowMetas[0];
  Object.assign(mark, { source: [...mark.source, '#N/A', 'TX-02'], unreadable: [SOURCE_HEADERS.length] });
  const world = createWorld();
  world.importFiles([entry]);
  assert.equal(Object.hasOwn(world.records[0].pendingSource, '参考号'), false);
  assert.equal(world.records[0].pendingSource.流水号, 'X');
});

test('同一会话【导出全部】：取消那一笔的文件被不含那天的新文件覆盖后，之前导入的仍不带出来；重做时照常计入的不受影响', () => {
  for (const cancelled of [[bill(D1, 'X', '100', '', 'cancel'), paid(D1, 'Y')], [paid(D1, 'Y')]]) {
    const world = createWorld();
    world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
    world.importFiles([file(cancelled, { filePath: '/b.xlsx' })]);
    world.importFiles([file([paid(D2, 'P2')], { filePath: '/b.xlsx' })], { cover: true });
    assert.deepEqual(world.exportAll(), [['P2', 'USD', 5]]);
  }
  // 重做那次仍计入：那次的文件被覆盖后，账里这一笔仍在，之前导入的照常带出
  const kept = createWorld();
  kept.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  kept.importFiles([file([bill(D1, 'X', '100', '', 'paid')], { filePath: '/b.xlsx' })]);
  kept.importFiles([file([paid(D2, 'P2')], { filePath: '/b.xlsx' })], { cover: true });
  assert.deepEqual(kept.exportAll(), [['X', 'USD', 100], ['P2', 'USD', 5]]);
  // 几份文件的一次导入里，照常计入的写在另一份：两份一起覆盖时不当成已取消
  const pair = createWorld();
  pair.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  pair.importFiles([file([bill(D1, 'X', '100', '', 'paid')], { filePath: '/b.xlsx' }), file([paid(D1, 'Y')], { filePath: '/c.xlsx' })]);
  pair.importFiles([file([paid(D2, 'P2')], { filePath: '/b.xlsx' }), file([paid(D2, 'P3')], { filePath: '/c.xlsx' })], { cover: true });
  assert.deepEqual(pair.exportAll(), [['X', 'USD', 100], ['P2', 'USD', 5], ['P3', 'USD', 5]]);
});

test('已消除后转为核对、再标记已处理：重做原账单日时变成取消、金额变了都照原来计入，不改回已消除', () => {
  const prepare = (reason) => {
    const world = createWorld();
    world.importFiles([file([bill(D1, 'X', '100', '', 'pending'), paid(D1, 'P1')])]);
    world.importFiles([file([bill(D1, 'X', '100', '', 'paid'), paid(D1, 'P1')])]);
    if (reason === 'cleared-state-unmatched') world.importFiles([file([bill(D1, 'X', '100', '', 'failed'), paid(D2, 'P2')])]);
    else {
      world.done.delete(`A1|USD|${D1}`);
      world.importFiles([file([paid(D3, 'X', '100'), paid(D3, 'P3')])]);
    }
    assert.equal(world.stateOf('X')[0][2], reason);
    world.updateRecord('X', { status: 'resolved', resolution: 'handled' });
    return world;
  };
  for (const reason of ['cleared-state-unmatched', 'cleared-bill-day-missing']) {
    for (const [credit, status] of [['100', 'cancel'], ['120', 'paid'], ['120', 'pending'], ['100', 'paid']]) {
      const world = prepare(reason);
      const redo = world.importFiles([file([bill(D1, 'X', credit, '', status), paid(D1, 'P1')])]);
      assert.deepEqual([redo.rows.map((row) => [row[1], row[2]]).sort(), world.stateOf('X')[0].slice(0, 2)],
        [[['P1', '5'], ['X', '100']], ['resolved', 'handled']], [reason, credit, status].join());
    }
  }
});

test('同一会话【导出全部】：只覆盖写着这一笔的文件，同批另一账户的文件留着，这一笔不会消失', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  world.importFiles([file([paid(D1, 'X', '100')], { filePath: '/b.xlsx' }), file([paid(D1, 'Y', '10', { account: 'B1' })], { filePath: '/c.xlsx' })]);
  world.importFiles([file([paid(D2, 'Z')], { filePath: '/b.xlsx' })], { cover: true });
  assert.deepEqual(world.exportAll(), [['X', 'USD', 100], ['Y', 'USD', 10], ['Z', 'USD', 5]]);
});

test('同一会话【导出全部】：金额更正过的一笔，写着更正金额的文件被覆盖后仍是更正后的金额，与反向明细对得上', () => {
  const corrected = () => {
    const world = createWorld();
    world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
    world.importFiles([file([bill(D1, 'X', '120', '', 'pending')], { filePath: '/b.xlsx' })]);
    return world;
  };
  // 覆盖之后才冲销；覆盖的那份同时触发冲销
  const later = corrected();
  later.importFiles([file([paid(D2, 'P2')], { filePath: '/b.xlsx' })], { cover: true });
  later.importFiles([file([bill(D1, 'X', '120', '', 'cancel'), bill(D3, 'P3', '', '1', 'paid')], { filePath: '/d.xlsx' })]);
  assert.deepEqual(later.exportAll(), [['X', 'USD', 120], ['P2', 'USD', 5], ['P3', 'USD', -1], ['X', 'USD', -120]]);
  const together = corrected();
  together.importFiles([file([bill(D1, 'X', '120', '', 'cancel'), paid(D2, 'P2', '8')], { filePath: '/b.xlsx' })], { cover: true });
  assert.deepEqual(together.exportAll(), [['X', 'USD', 120], ['P2', 'USD', 8], ['X', 'USD', -120]]);
  // 同一份文件更正、覆盖两次：只留一份，取最后一次的
  const twice = corrected();
  twice.importFiles([file([bill(D1, 'X', '130', '', 'pending')], { filePath: '/c.xlsx' })]);
  ['/c.xlsx', '/b.xlsx'].forEach((filePath, index) => twice.importFiles([file([paid([D2, D3][index], `P${index}`)], { filePath })], { cover: true }));
  assert.deepEqual(twice.exportAll(), [['X', 'USD', 130], ['P0', 'USD', 5], ['P1', 'USD', 5]]);
  // 换到的那份也保持原条目不变：重做后作废，再重做又计入，之后照样能覆盖
  const back = corrected();
  back.importFiles([file([paid(D1, 'Y')], { filePath: '/c.xlsx' })]);
  back.importFiles([file([paid(D2, 'P2')], { filePath: '/c.xlsx' })], { cover: true });
  assert.deepEqual(back.exportAll(), [['P2', 'USD', 5]]);
  back.importFiles([file([bill(D1, 'X', '140', '', 'pending')], { filePath: '/d.xlsx' })]);
  back.importFiles([file([paid(D3, 'P3')], { filePath: '/d.xlsx' })], { cover: true });
  assert.deepEqual(back.exportAll(), [['X', 'USD', 140], ['P2', 'USD', 5], ['P3', 'USD', 5]]);
});

test('同一会话【导出全部】：换成更正后内容的那一行说不清来自哪个文件，其余的行仍指向各自的文件（v3.2.38 当天余额的来源）', () => {
  const world = createWorld();
  const importTracked = (filePath, bills, options) => {
    const entry = file(bills, { filePath });
    entry.detailRows.sourceFiles = [{ name: path.basename(filePath) }];
    world.importFiles([entry], options);
  };
  importTracked('/a.xlsx', [bill(D1, 'X', '100', '', 'pending'), paid(D1, 'Y')]);
  importTracked('/b.xlsx', [bill(D1, 'X', '120', '', 'pending')]);
  importTracked('/b.xlsx', [paid(D2, 'Z')], { cover: true });
  assert.deepEqual(world.exportAll(), [['X', 'USD', 120], ['Y', 'USD', 5], ['Z', 'USD', 5]]);
  assert.deepEqual(world.exportedSources(), [['X', null], ['Y', 'a.xlsx'], ['Z', 'b.xlsx']]);
});

test('同一会话【导出全部】：一次覆盖几份文件，已取消的一笔不会从被隐藏的旧内容里带回来', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  world.importFiles([file([bill(D1, 'X', '120', '', 'pending')], { filePath: '/b.xlsx' })]);
  world.importFiles([file([bill(D1, 'X', '120', '', 'cancel'), paid(D1, 'Y')], { filePath: '/c.xlsx' })]);
  world.importFiles(['/c.xlsx', '/b.xlsx'].map((filePath, index) => file([paid(D2, `P${index}`)], { filePath })), { cover: true });
  assert.deepEqual([world.exportAll(), world.stateOf('X')[0][1]], [[['P0', 'USD', 5], ['P1', 'USD', 5]], 'excluded']);
});

test('重做原账单日时多出一个手续费币种：只照存下的内容带出，另一币种那天没有写出，不作废它的记录', () => {
  for (const handled of [false, true]) {
    const world = createWorld();
    const eur = { currency: 'EUR' };
    world.importFiles([file([bill(D1, 'X', '100', '', 'pending'), bill(D1, 'Y', '50', '', 'pending', eur)])]);
    if (handled) world.updateRecord('X', { status: 'resolved', resolution: 'handled' });
    else world.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D2, 'P2')])]);
    const redo = world.importFiles([file([{ ...bill(D1, 'X', '100', '', 'cancel'), lines: [['100', '', 'USD'], ['', '2', 'EUR']] }])]);
    assert.deepEqual([redo.full.map((row) => [row[6], row[3], row[4]]), world.stateOf('Y')], [[['X', 'USD', '100']], [['open', '', '', '']]]);
    const next = world.importFiles([file([paid(D2, 'Y', '50', eur), paid(D2, 'P3', '4', eur)])]);
    assert.deepEqual([next.rows.map((row) => row[1]), world.stateOf('Y')[0][1]], [['P3'], 'cleared']);
  }
});

test('已消除的一笔重做原账单日时状态不在规则里：转为核对；已在核对的不清掉，更早下载的保留原来的原因', () => {
  const dayOne = (status) => [file([bill(D1, 'X', '100', '', status), paid(D1, 'P1')])];
  const world = createWorld();
  ['pending', 'paid', 'failed'].forEach((status) => world.importFiles(dayOne(status)));
  assert.deepEqual(world.stateOf('X'), [['open', '', 'cleared-state-unmatched', '']]);
  assert.deepEqual([world.importFiles(dayOne('failed')).kinds, world.stateOf('X')[0][2]], [['review'], 'cleared-state-unmatched']);
  world.importFiles(dayOne('paid'));
  assert.deepEqual(world.stateOf('X'), [['resolved', 'cleared', '', '']]);
  // 之后的账单里先转为核对，再用更早的账单重做原账单日
  world.importFiles([file([bill(D1, 'X', '100', '', 'failed'), paid(D3, 'P3')])]);
  world.importFiles(dayOne('failed'));
  assert.deepEqual(world.stateOf('X'), [['open', '', 'cleared-state-unmatched', '']]);
});

test('留底的两份明细跟着当前文件更新，不拿终态的一行当过渡态的', () => {
  const withRemark = (status, credit, account) => {
    const entry = file([bill(D1, 'X', credit, '', status), paid(D1, 'P1')]);
    entry.detailRows.rowMetas[0].pendingBill.source[1] = account;
    return [entry];
  };
  const world = createWorld();
  world.importFiles(withRemark('pending', '100', 'TMP'));
  world.importFiles(withRemark('paid', '100', 'TMP'));
  world.importFiles(withRemark('paid', '120', 'FINAL'));
  const sources = () => [world.records[0].pendingSource, world.records[0].finalSource].map((item) => item && [item.账号, item.状态]);
  assert.deepEqual(sources(), [['TMP', 'pending'], ['FINAL', 'paid']]);
  // 未出账的恢复为已消除：过渡态那一份仍是当初的
  const back = createWorld();
  back.importFiles([file([bill(D1, 'X', '100', '', 'pending'), paid(D1, 'P1')])]);
  back.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D1, 'P1')])]);
  back.importFiles([file([paid(D1, 'X', '100'), paid(D1, 'P1')])]);
  assert.deepEqual([back.stateOf('X')[0][1], back.records[0].pendingSource.状态, back.records[0].finalSource.状态], ['cleared', 'pending', 'paid']);
  const never = createWorld();
  never.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D1, 'P1')])]);
  never.importFiles([file([paid(D1, 'X', '100'), paid(D1, 'P1')])]);
  assert.deepEqual([never.stateOf('X')[0][1], never.records[0].pendingSource], ['cleared', null]);
});

test('同批既有过渡态又有取消类终态、暂不冲销：过渡态与终态两份明细都留下', () => {
  const both = createWorld();
  both.importFiles([file([bill(D1, 'X', '100', '', 'pending')]), file([bill(D1, 'X', '100', '', 'cancel'), paid(D1, 'P1')], { filePath: '/b.xlsx' })]);
  assert.deepEqual([both.stateOf('X')[0][1], both.records[0].pendingSource.状态, both.records[0].finalSource.状态], ['excluded', 'pending', 'cancel']);
  // 那天已有余额、没有记录：转为核对，同样两份都留
  const unrecorded = createWorld();
  unrecorded.done.add(`A1|USD|${D1}`);
  unrecorded.importFiles([file([bill(D1, 'X', '100', '', 'pending')]), file([bill(D1, 'X', '100', '', 'cancel'), paid(D2, 'P2')], { filePath: '/b.xlsx' })]);
  assert.deepEqual([unrecorded.stateOf('X')[0][2], unrecorded.records[0].pendingSource.状态, unrecorded.records[0].finalSource.状态], ['not-recorded', 'pending', 'cancel']);
  // 本账户没有新的明细，等之后的账单再冲销：先存下终态明细，记录仍未消除；又变回过渡态时去掉
  const deferred = () => {
    const world = createWorld();
    world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
    const wait = world.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D1, 'Q', '5', { account: 'B1' })])]);
    assert.deepEqual([wait.kinds, world.stateOf('X'), world.records[0].finalSource.状态], [['reversal-deferred'], [['open', '', '', '']], 'cancel']);
    return world;
  };
  const next = deferred();
  assert.deepEqual(next.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D3, 'P3', '1')])]).rows.map((row) => [row[1], row[2], row[3]]), [['P3', '1', ''], ['X', '', '100']]);
  const pendingAgain = deferred();
  pendingAgain.importFiles([file([bill(D1, 'X', '100', '', 'pending'), paid(D3, 'P3', '1')])]);
  assert.deepEqual([pendingAgain.stateOf('X'), pendingAgain.records[0].finalSource, pendingAgain.records[0].finalStateText], [[['open', '', '', '']], null, '']);
});

test('发生额为 0 的取消行：识别字段有内容却取不到识别值时拒绝；整格为空、没有账单日期的说明行照旧跳过', () => {
  const run = (row) => createWorld().importFiles([file([bill(D1, 'X', '100', '', 'pending')]), file([paid(D1, 'P1'), row, paid(D1, 'P2')], { filePath: '/b.xlsx' })]);
  const missed = { ...bill(D1, '', '0', '', 'cancel'), identityMissed: true };
  refusedWith(() => run(missed), /第 3 行：识别字段的值为空/);
  assert.deepEqual([run({ ...missed, date: '' }), run(bill(D1, '', '0', '', 'cancel')), run({ ...missed, status: 'paid' })].map((result) => result.rows.length), [4, 4, 4]);
});

test('冲销日只重做了一个币种：提示写实际带上的币种与原来的金额', () => {
  const world = createWorld();
  const split = (status) => splitRows(D1, status, [['100', '', 'USD'], ['20', '', 'EUR']]);
  const others = [paid(D2, 'P2'), paid(D2, 'Q2', '1', { currency: 'EUR' })];
  world.importFiles([file([split('pending')])]);
  world.importFiles([file([split('cancel'), ...others])]);
  const { plan, full } = world.importFiles([file([others[1]])]);
  assert.deepEqual(full.map((row) => [row[6], row[3], row[4], row[5]]), [['Q2', 'EUR', '1', ''], ['X', 'EUR', '', '20']]);
  const repeated = plan.notices.filter((item) => item.kind === 'reversal-repeated');
  assert.deepEqual(repeated.map((item) => [item.currency, item.creditAmount, item.debitAmount]), [['EUR', '20', '']]);
});

test('识别值相同、分属许多账户：缺币种的行按账户查找，不逐个比对', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  const accounts = Array.from({ length: 6000 }, (_item, index) => index);
  const records = accounts.map((index) => ({ ...world.records[0], id: index + 1, uid: `u${index}`, merchantId: `R${index}` }));
  const entry = file(accounts.map((index) => paid(D2, 'X', '5', { account: `N${index}`, currency: '' })));
  const started = performance.now();
  assert.equal(planPendingBills({ entries: [entry], records, hasBalance: () => false }).mutations.length, 0);
  // 同一台机器上逐个比对约 2.2 秒，按账户查找约 40 毫秒
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `${elapsed} ms`);
});

test('重复账单过滤会去掉的行：原始内容相同、识别值不同的两笔里有已记录的时拒绝；没有记录、没有勾选的模板照常去重', () => {
  const rowsOf = (bills, keys, options) => {
    const entry = file(bills, options);
    entry.detailRows.rowMetas.forEach((meta, index) => { meta.sourceRowKey = keys[index]; });
    return entry;
  };
  const check = (entries) => assertDuplicateRowsConsistent(applyPendingBillPlan(entries, planPendingBills({ entries, records: [], hasBalance: () => false })));
  const [x, y] = ['X', 'Y'].map((id) => bill(D1, id, '100', '', 'pending'));
  refusedWith(() => check([rowsOf([x, y], ['K', 'K'])]), /第 2、3 行：原始内容与另一行完全相同/);
  refusedWith(() => check([rowsOf([x], ['K']), rowsOf([paid(D1, 'Y', '100')], ['K'], { filePath: '/b.xlsx' })]), /第 2 行：原始内容与另一行完全相同/);
  check([rowsOf([x, y], ['K', 'L'])]);
  check([rowsOf([paid(D1, 'X'), paid(D1, 'Y')], ['K', 'K'])]);
  check([rowsOf([x], ['K']), rowsOf([paid(D1, 'Y', '100')], ['K'], { filePath: '/b.xlsx', enabled: false })]);
});

test('标记已处理的一笔重做原账单日时状态不在规则里：保持已处理，之后变成取消类终态仍照原来计入', () => {
  const dayOne = (status) => [file([bill(D1, 'X', '100', '', status), paid(D1, 'P1')])];
  const world = createWorld();
  world.importFiles(dayOne('pending'));
  world.updateRecord('X', { status: 'resolved', resolution: 'handled' });
  assert.deepEqual([world.importFiles(dayOne('failed')).rows.length, world.stateOf('X')], [2, [['resolved', 'handled', '', '']]]);
  const cancelled = world.importFiles(dayOne('cancel'));
  assert.deepEqual([cancelled.rows.map((row) => [row[1], row[2]]), cancelled.kinds, world.stateOf('X')],
    [[['P1', '5'], ['X', '100']], ['handled-billed'], [['resolved', 'handled', '', '']]]);
});

test('无法确认是否计入过的一笔标记已处理后，原账单日整天重做并写进账单：之后重做时变成取消仍照计入的带出', () => {
  const dayOne = (status) => [file([bill(D1, 'X', '100', '', status), paid(D1, 'P1')])];
  const world = createWorld();
  world.done.add(`A1|USD|${D1}`);
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending'), paid(D2, 'P2')])]);
  assert.equal(world.stateOf('X')[0][2], 'not-recorded');
  world.updateRecord('X', { status: 'resolved', resolution: 'handled' });
  world.importFiles(dayOne('pending'));
  assert.deepEqual(world.stateOf('X'), [['resolved', 'handled', '', '']]);
  assert.deepEqual(world.importFiles(dayOne('cancel')).rows.map((row) => [row[1], row[2]]), [['P1', '5'], ['X', '100']]);
});

test('重做原账单日时补列的手续费币种那天没有余额：没有写出，不当成那天重做而作废另一笔', () => {
  for (const handled of [false, true]) {
    const world = createWorld();
    const eur = { currency: 'EUR' };
    world.importFiles([file([bill(D1, 'X', '100', '', 'pending'), bill(D1, 'Y', '50', '', 'pending', eur)])]);
    if (handled) world.updateRecord('X', { status: 'resolved', resolution: 'handled' });
    else world.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D2, 'P2')])]);
    world.done.delete(`A1|EUR|${D1}`);
    const redo = world.importFiles([file([{ ...bill(D1, 'X', '100', '', 'cancel'), lines: [['100', '', 'USD'], ['', '2', 'EUR']] }])]);
    assert.deepEqual([redo.full.map((row) => [row[6], row[3], row[4]]), world.stateOf('Y')], [[['X', 'USD', '100']], [['open', '', '', '']]]);
  }
});

test('已标记处理的一笔换到另一天、照原来的日期计入：文件里那天的明细仍算重做，那天金额变成 0 的另一笔作废，不转为核对', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending'), paid(D1, 'P1')])]);
  world.importFiles([file([bill(D2, 'Z', '44', '', 'pending')])]);
  world.updateRecord('X', { status: 'resolved', resolution: 'handled' });
  world.done.clear();
  const redo = world.importFiles([file([paid(D1, 'P1'), bill(D2, 'X', '100', '', 'cancel'), bill(D2, 'Z', '0', '', 'cancel'), paid(D3, 'P3')])]);
  assert.deepEqual([redo.rows.filter((row) => row[2] !== '0').map((row) => [row[0], row[1]]), world.stateOf('Z')], [[[D1, 'P1'], [D3, 'P3'], [D1, 'X']], [['resolved', 'void', '', '']]]);
});

test('同一份补列了手续费的取消账单原样导入两次：第二次不把原账单日当成重做，结果与第一次相同', () => {
  const world = createWorld();
  const eur = { currency: 'EUR' };
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending'), bill(D1, 'Z', '7', '', 'pending')])]);
  world.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), bill(D1, 'Z', '7', '', 'pending'), paid(D2, 'P2')])]);
  world.done.delete(`A1|EUR|${D1}`);
  const again = () => world.importFiles([file([{ ...bill(D1, 'X', '100', '', 'cancel'), lines: [['100', '', 'USD'], ['', '2', 'EUR']] }, paid(D2, 'P2'), paid(D2, 'Q2', '1', eur)])]);
  const first = again();
  const second = again();
  assert.deepEqual(second.rows, first.rows);
  assert.deepEqual([world.stateOf('Z'), first.rows.map((row) => row[1])], [[['open', '', '', '']], ['P2', 'Q2', 'X']]);
});

test('账单与状态没有变化时，留底的过渡态、终态两份明细也跟着当前文件更新；更早下载的不更新', () => {
  const withAccount = (item, account) => {
    const entry = file([item, paid(item.date === D1 ? D2 : item.date, 'P')]);
    entry.detailRows.rowMetas[0].pendingBill.source[1] = account;
    return entry;
  };
  const sourcesOf = (world) => [world.records[0].pendingSource, world.records[0].finalSource].map((item) => item && [item.账号, item.状态]);
  const cleared = createWorld();
  cleared.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  cleared.importFiles([file([paid(D1, 'X', '100')])]);
  cleared.importFiles([withAccount(paid(D3, 'X', '100'), 'B')]);
  assert.deepEqual([sourcesOf(cleared), cleared.stateOf('X')], [[['A1', 'pending'], ['B', 'paid']], [['resolved', 'cleared', '', '']]]);
  cleared.importFiles([withAccount(paid(D2, 'X', '100'), 'C')]);
  assert.deepEqual(sourcesOf(cleared)[1], ['B', 'paid']);
  // 同批两种状态：过渡态那一份也更新；未出账的取消记录同样
  const excluded = createWorld();
  excluded.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D1, 'P1')])]);
  excluded.importFiles([file([bill(D1, 'X', '100', '', 'pending')]), file([bill(D1, 'X', '100', '', 'cancel'), paid(D1, 'P1')], { filePath: '/b.xlsx' })]);
  assert.deepEqual([sourcesOf(excluded), excluded.stateOf('X')[0][1]], [[['A1', 'pending'], ['A1', 'cancel']], 'excluded']);
  // 仍为过渡态
  const open = createWorld();
  open.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  open.importFiles([withAccount(bill(D1, 'X', '100', '', 'pending'), 'B')]);
  assert.deepEqual([sourcesOf(open), open.stateOf('X')], [[['B', 'pending'], null], [['open', '', '', '']]]);
});

test('首次取消、未计入的一笔重做时状态不在规则里、已按普通账单计入：记为已计入并提示核对，之后变成仅消除不再计入一次', () => {
  const world = createWorld();
  const dayOne = (status) => [file([bill(D1, 'X', '100', '', status), paid(D1, 'P1')])];
  world.importFiles(dayOne('cancel'));
  const redo = world.importFiles(dayOne('processing'));
  assert.deepEqual([redo.rows.map((row) => row[1]), redo.kinds, world.stateOf('X'), world.records[0].billed], [['X', 'P1'], ['review'], [['open', '', 'state-unmatched', '']], true]);
  const next = world.importFiles([file([paid(D2, 'X', '100'), paid(D2, 'P2')])]);
  assert.deepEqual([next.rows.map((row) => row[1]), world.stateOf('X')[0][1]], [['P2'], 'cleared']);
});

test('补做较早日期时金额不同的一笔没有计入：提示核对，不说成已计入，记录保持原来的终态', () => {
  for (const [status, resolution] of [['paid', 'cleared'], ['cancel', 'reversed']]) {
    const world = createWorld();
    world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
    world.importFiles([file([bill(D1, 'X', '100', '', status), paid(D3, 'P3')])]);
    const late = world.importFiles([file([paid(D2, 'X', '40'), paid(D2, 'P2')])]);
    assert.deepEqual([late.rows.map((row) => row[1]), late.kinds, late.plan.notices[0].reviewReason, world.stateOf('X')[0].slice(0, 2)],
      [['P2'], ['review'], 'amount-mismatch', ['resolved', resolution]], status);
  }
});

test('首次读到的取消账单落在只剩反向明细、本次整天重写的日期：按没有计入留底，不转为核对', () => {
  const world = createWorld();
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  world.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D3, 'Q', '1', { account: 'B1' })])]);
  assert.deepEqual(world.stateOf('X'), [['resolved', 'reversed', '', D3]]);
  const next = world.importFiles([file([bill(D3, 'N', '9', '', 'cancel'), paid(D3, 'Q', '1', { account: 'B1' })])]);
  assert.deepEqual([next.rows.map((row) => [row[1], row[3]]), world.stateOf('N')], [[['Q', ''], ['X', '100']], [['resolved', 'excluded', '', '']]]);
});

test('大批量：十几万行旧日期明细照常去掉；同一识别值重复几万行时很快拒绝，只列出前 30 个行号', () => {
  const world = createWorld();
  world.done.add(`A1|USD|${D1}`);
  const many = Array.from({ length: 45000 }, (_item, index) => ({ ...paid(D1, `P${index}`), lines: [['5', ''], ['', '1'], ['', '2']] }));
  const { rows, plan } = world.importFiles([file([...many, paid(D2, 'LAST')])]);
  assert.deepEqual([rows.map((row) => row[1]), plan.oldDayRows.length], [['LAST'], 135000]);

  const repeated = file(Array.from({ length: 40000 }, () => bill(D1, 'N/A', '5', '', 'pending')));
  const started = performance.now();
  assert.throws(() => createWorld().importFiles([repeated]), (error) => (
    /第 2、3、.*、31 等共 40000 行/.test(error.detailLines.join()) && error.detailLines.join().length < 500
  ));
  // 同一台机器上逐次复制行号约 1.7 秒，线性累计约 0.1 秒
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `${elapsed} ms`);
});

test('金额不一致转为核对的一笔，之后金额对上、等着冲销：清掉已解除的核对原因', () => {
  const world = createWorld();
  const cancelled = (credit) => [file([bill(D1, 'X', credit, '', 'cancel'), paid(D1, 'Q', '5', { account: 'B1' })])];
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  world.importFiles(cancelled('99'));
  assert.deepEqual(world.stateOf('X'), [['open', '', 'amount-mismatch', '']]);
  assert.deepEqual([world.importFiles(cancelled('100')).kinds, world.stateOf('X'), world.records[0].finalBatchDate], [['reversal-deferred'], [['open', '', '', '']], D1]);
});

test('无法确认当时是否已计入的一笔变成仅消除的终态：每次导入都提示，不自动消除；标记已处理或整天重做后才停', () => {
  const unconfirmed = () => {
    const world = createWorld();
    world.done.add(`A1|USD|${D1}`);
    world.importFiles([file([bill(D1, 'X', '100', '', 'pending'), paid(D2, 'P2')])]);
    [D3, D4].forEach((date) => {
      const next = world.importFiles([file([paid(D1, 'X', '100'), paid(date, 'P')])]);
      assert.deepEqual([next.rows.map((row) => row[1]), next.kinds, world.stateOf('X')], [['P'], ['review'], [['open', '', 'not-recorded', '']]]);
    });
    assert.equal(world.records[0].finalStateText, 'paid');
    return world;
  };
  // 已计入：标记已处理后不再提示
  const handled = unconfirmed();
  handled.updateRecord('X', { status: 'resolved', resolution: 'handled' });
  assert.deepEqual([handled.importFiles([file([paid(D1, 'X', '100'), paid(D5, 'P5')])]).kinds, handled.stateOf('X')[0].slice(0, 2)], [[], ['resolved', 'handled']]);
  // 没有计入：整天重做后按当前文件计入
  const redone = unconfirmed();
  const day = redone.importFiles([file([paid(D1, 'X', '100'), paid(D1, 'P1')])]);
  assert.deepEqual([day.rows.map((row) => row[1]), redone.stateOf('X')], [['X', 'P1'], [['resolved', 'cleared', '', '']]]);
  // 那天做过、文件里只有仅消除终态的：和普通账单一样，不建记录
  const ordinary = createWorld();
  ordinary.done.add(`A1|USD|${D1}`);
  assert.equal(ordinary.importFiles([file([paid(D1, 'X', '100'), paid(D2, 'P2')])]).plan.mutations.length, 0);
});

test('原表日期写成 20261218、2026/12/18：带上存下的原账单时照样要求与那天的另一份文件一起覆盖', () => {
  ['2026-12-18', '20261218', '2026/12/18'].forEach((written) => {
    const world = createWorld();
    world.done.has = (key) => Set.prototype.has.call(world.done, key) || Set.prototype.has.call(world.done, key.replace(D1, written));
    world.importFiles([file([bill(written, 'X', '100', '', 'pending'), paid(written, 'P')])]);
    world.importFiles([file([bill(written, 'X', '100', '', 'cancel'), paid(D2, 'P2')])]);
    const { entries, rows } = world.importFiles([
      file([bill(written, 'X', '100', '', 'cancel')], { filePath: '/x.xlsx' }), file([paid(written, 'P')], { filePath: '/p.xlsx' })
    ]);
    assert.deepEqual(rows.map((row) => row[1]).sort(), ['P', 'X'], written);
    const conflicts = findDuplicateKeeperReplacementConflicts(entries, ['/x.xlsx']);
    assert.equal(conflicts.length > 0, true, `${written}：只覆盖一份须拦下`);
  });
});

test('无法确认的一笔标记已处理后，重做那天时状态不在规则里：已写进账单，之后再重做照原来计入', () => {
  const world = createWorld();
  world.done.add(`A1|USD|${D1}`);
  world.importFiles([file([bill(D1, 'X', '100', '', 'pending'), paid(D2, 'P2')])]);
  world.updateRecord('X', { status: 'resolved', resolution: 'handled' });
  assert.deepEqual(world.importFiles([file([bill(D1, 'X', '100', '', 'processing'), paid(D1, 'P')])]).rows.map((row) => row[1]), ['X', 'P']);
  assert.deepEqual(world.stateOf('X'), [['resolved', 'handled', '', '']]);
  assert.deepEqual(world.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D1, 'P')])]).rows.map((row) => row[1]).sort(), ['P', 'X']);
});

test('同批读到两种状态：首次消除、首次冲销、已冲销与无法确认的，两份原始明细都更新', () => {
  const noted = (item) => ({ ...item, account: 'A1' });
  const sourcesOf = (world) => [world.records[0].pendingSource, world.records[0].finalSource].map((source) => source && source.日期);
  const both = (state) => [
    file([noted(bill('2026/12/18', 'X', '100', '', 'pending')), paid(D2, 'P')], { filePath: '/a.xlsx' }),
    file([noted(bill(D1, 'X', '100', '', state)), paid(D2, 'Q')], { filePath: '/b.xlsx' })
  ];
  ['paid', 'cancel'].forEach((state) => {
    const world = createWorld();
    world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
    world.importFiles(both(state));
    assert.deepEqual([world.records[0].resolution, sourcesOf(world)], [state === 'paid' ? 'cleared' : 'reversed', ['2026/12/18', D1]]);
  });
  const reversed = createWorld();
  reversed.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
  reversed.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D2, 'P2')])]);
  reversed.importFiles([...both('cancel')]);
  assert.deepEqual([reversed.records[0].resolution, sourcesOf(reversed)], ['reversed', ['2026/12/18', D1]]);
  const unknown = createWorld();
  unknown.done.add(`A1|USD|${D1}`);
  unknown.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D2, 'P2')])]);
  assert.equal(unknown.records[0].pendingSource, null);
  unknown.importFiles(both('paid'));
  assert.deepEqual([unknown.stateOf('X')[0][2], sourcesOf(unknown)], ['not-recorded', ['2026/12/18', D1]]);
});

test('补做较早日期的文件：不覆盖较新的终态，不解除核对，也不据此消除或冲销', () => {
  const later = (state, credit) => {
    const world = createWorld();
    world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
    world.importFiles([file([bill(D1, 'X', credit, '', state), paid(D3, 'P3')])]);
    return world;
  };
  const older = (world, state, credit = '100') => {
    const before = JSON.stringify(world.records);
    const next = world.importFiles([file([bill(D1, 'X', credit, '', state), paid(D2, 'P2')])]);
    assert.deepEqual([next.rows.map((row) => row[1]), JSON.stringify(world.records) === before], [['P2'], true], `${state} ${credit}`);
  };
  // 已消除，较早的文件里金额不同：不论什么状态都不重新打开
  ['pending', 'paid', 'cancel'].forEach((state) => older(later('paid', '100'), state, '40'));
  // 较新的文件金额不一致、已转为核对：不按旧状态解除
  ['pending', 'paid', 'cancel'].forEach((state) => {
    const world = later('paid', '99');
    assert.deepEqual(world.stateOf('X'), [['open', '', 'amount-mismatch', '']]);
    older(world, state);
  });
  // 已取消、等着冲销（最晚一天已有余额、本批没有那天的明细）：较早的文件里还是过渡态或 paid，保持等着冲销
  ['pending', 'paid'].forEach((state) => {
    const world = createWorld();
    world.importFiles([file([bill(D1, 'X', '100', '', 'pending')])]);
    world.done.add(`A1|USD|${D3}`);
    world.importFiles([file([bill(D1, 'X', '100', '', 'cancel'), paid(D3, 'B', '1', { account: 'B1' })])]);
    assert.deepEqual([world.stateOf('X'), world.records[0].finalBatchDate], [[['open', '', '', '']], D3]);
    older(world, state);
  });
});

test('「单一日期文件过滤」依据同批另一份文件去掉的一笔，在那份文件里也不计入：不再要求那天留有明细或余额', () => {
  const settledOf = (first, second = 'cancel') => {
    const world = createWorld();
    const full = [
      file([bill(D1, 'X', '100', '', first)], { filePath: '/18.xlsx' }),
      file([bill(D1, 'X', '100', '', second), paid(D2, 'Y')], { filePath: '/19.xlsx' })
    ];
    full.forEach((entry) => { delete entry.detailRows.singleDateFilter.batchOnly; });
    const kept = full.map((entry, index) => {
      if (!index) return entry;
      const detailRows = [entry.detailRows[0], entry.detailRows[2]];
      detailRows.rowMetas = [entry.detailRows.rowMetas[1]];
      detailRows.pendingBill = entry.detailRows.pendingBill;
      detailRows.singleDateFilter = { ...entry.detailRows.singleDateFilter, droppedRows: [{ sourceRowNumber: 2, merchantId: 'A1', currency: 'USD', billDate: D1, creditAmount: '100', debitAmount: '' }] };
      return { ...entry, detailRows };
    });
    const plan = planPendingBills({ entries: full, keptEntries: kept, records: world.records, hasBalance: () => false });
    const entries = applyPendingBillPlan(kept, plan);
    return [entries.flatMap((entry) => entry.detailRows.slice(1)).map((row) => row[6]), findSingleDateDaysWithoutEvidence(entries, { hasBalance: () => false }).map((day) => day.billDate)];
  };
  assert.deepEqual(settledOf('cancel'), [['Y'], []]);
  assert.deepEqual(settledOf('pending'), [['Y'], []]);
  assert.deepEqual(settledOf('pending', 'paid'), [['X', 'Y'], []]);
});
