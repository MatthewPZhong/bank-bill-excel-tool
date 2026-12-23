'use strict';

// v3.2.35「存在Pending账单」的处理计划（spec：changes/v3.2.35/feat/statement-pending-bill/spec.md §3.2–§3.6）
//   用内存里的余额与记录逐次导入，核对输出的明细、记录与提示。真实流程（余额、日志、回执）见 scripts/integration/statement-pending-bill.js。

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  applyPendingBillPlan, compareOutputRows, findEmptiedScopes, hasPendingBill, planPendingBills, recordKeyOf, resolvePendingBillTemplateId
} = require('../../../../src/backend/file-service/pending-bill-plan');

const HEADER = ['BillDate', 'ValueDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'TransactionId', 'Status', 'Remark'];
const SOURCE_HEADERS = ['日期', '账号', '币种', '收入', '支出', '流水号', '状态'];
const STATES = { pending: ['pending'], paid: ['clear'], cancel: ['reverse'], reversal: ['reverse'], both: ['clear', 'reverse'] };
const [D1, D2, D3, D4, D5] = ['2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22'];

// 一笔账单：日期、流水号、收入、支出、状态
const bill = (date, id, credit, debit, status, { account = 'A1', currency = 'USD', unverified = false, accountTextChanged = false } = {}) => (
  { date, id, credit, debit, status, account, currency, unverified, accountTextChanged }
);

function file(bills, { filePath = '/a.xlsx', templateId = 1, scope = 'template:1', bankName = '测试银行', enabled = true, clearRules = true } = {}) {
  const detailRows = [HEADER.slice()];
  detailRows.rowMetas = [];
  bills.forEach((item, index) => {
    const matched = STATES[item.status] || [];
    const source = [item.date, item.account, item.currency, item.credit, item.debit, item.id, item.status];
    const mark = { state: matched.length === 1 ? matched[0] : '', matched, parts: [item.id], unverified: item.unverified, stateText: item.status, source };
    // 拆分账单：一行源数据可带多行输出
    (item.lines || [[item.credit, item.debit]]).forEach(([credit, debit]) => {
      detailRows.push([item.date, item.date, item.account, item.currency, credit, debit, item.id, item.status, `备注${item.id}`]);
      detailRows.rowMetas.push({
        sourceRowNumber: index + 2, ...(enabled ? { pendingBill: mark } : {}), ...(item.accountTextChanged ? { accountTextChanged: ['MerchantId'] } : {})
      });
    });
  });
  if (enabled) {
    detailRows.pendingBill = { headers: SOURCE_HEADERS, targets: ['Status'], hasClearRules: clearRules, templateId };
    detailRows.singleDateFilter = { bankName, usesBalance: true, batchOnly: true, droppedRows: [] };
  }
  return { filePath, scope, detailRows };
}

// 模拟连续导入：记录按唯一键落库，输出涉及的日期记为已有余额
function createWorld() {
  const done = new Set();
  let records = [];
  let nextId = 1;
  const importFiles = (files, options = {}) => {
    const plan = planPendingBills({
      entries: files, records, hasBalance: ({ merchantId, currency, billDate }) => done.has(`${merchantId}|${currency}|${billDate}`), ...options
    });
    plan.mutations.forEach((mutation) => {
      const next = { ...mutation, id: mutation.id || nextId };
      if (!mutation.id) nextId += 1;
      records = records.filter((item) => item.id !== next.id).concat(next);
      assert.equal(new Set(records.map(recordKeyOf)).size, records.length, '同一笔只有一条记录');
    });
    const output = applyPendingBillPlan(files, plan).flatMap((entry) => entry.detailRows.slice(1));
    output.forEach((row) => done.add(`${row[2]}|${row[3]}|${row[0]}`));
    return {
      plan,
      rows: output.map((row) => [row[0], row[6], row[4], row[5], row[7]]),
      kinds: plan.notices.map((notice) => notice.kind),
      full: output
    };
  };
  return {
    importFiles,
    done,
    get records() { return records; },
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

test('状态不在规则里：按普通账单处理并计数；没有设「仅消除」规则时不提示', () => {
  const bills = [bill(D1, 'P1', '7', '', 'review'), bill(D1, 'P2', '7', '', '')];
  assert.deepEqual(createWorld().importFiles([file(bills)]).plan.unmatched.map((item) => item.count), [2]);
  assert.deepEqual(createWorld().importFiles([file(bills, { clearRules: false })]).plan.unmatched, []);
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
  assert.deepEqual([next.detailRows.pendingBill, hasPendingBill([next])], [{ processed: true }, false]);
  assert.ok(next.detailRows.rowMetas.every((meta) => !Object.hasOwn(meta, 'pendingBill')));
  assert.equal(next.detailRows.rowMetas.length, next.detailRows.length - 1);
});

test('没有开启的条目原样返回；全部去掉时报出是哪一组', () => {
  const plain = file(day1('pending'), { enabled: false });
  const plan = planPendingBills({ entries: [plain], records: [], hasBalance: () => true });
  assert.equal(applyPendingBillPlan([plain], plan)[0], plain);
  const only = file([bill(D1, 'X', '1', '', 'cancel')]);
  const after = applyPendingBillPlan([only], planPendingBills({ entries: [only], records: [], hasBalance: () => false }));
  assert.deepEqual(findEmptiedScopes([only], after), [{ scope: 'template:1', fileNames: ['a.xlsx'] }]);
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

test('已消除的账单又被取消且金额变成 0：提示核对；账单日同时重做、那天已不含这一笔时不提示', () => {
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
  assert.deepEqual([redo.importFiles([cancelled(D1)]).kinds, redo.stateOf('P1')[0][1]], [[], 'cleared']);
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
