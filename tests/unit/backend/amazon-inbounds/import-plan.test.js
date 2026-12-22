'use strict';

// Amazon Inbounds单管理：导入比对（全新 / 混合 / 批内重复 / 已导入未制单 / 重新制单）与回导关联表的差异。
const assert = require('node:assert/strict');
const test = require('node:test');

const { IMPORT_KIND, classifyImport } = require('../../../../src/backend/amazon-inbounds/import-plan');
const { diffLinkRows } = require('../../../../src/backend/amazon-inbounds/link-import');

const file = (fileName, fingerprints) => ({
  fileName,
  rows: fingerprints.map((fingerprint, index) => ({ rowNumber: index + 2, fingerprint }))
});
const stored = (entries) => new Map(entries.map(([fingerprint, rawRowId, fileStatus]) => [
  fingerprint, { rawRowId, fileId: 1, fileName: 'old.csv', fileStatus }
]));

test('全部是新数据时可以入库，并给出各文件行数', () => {
  const plan = classifyImport([file('a.csv', ['f1', 'f2']), file('b.xlsx', ['f3'])], stored([['x', 9, 'linked']]));
  assert.equal(plan.kind, IMPORT_KIND.NEW);
  assert.equal(plan.totalRows, 3);
  assert.deepEqual(plan.files, [
    { fileName: 'a.csv', rowCount: 2, existingRows: 0, newRows: 2 },
    { fileName: 'b.xlsx', rowCount: 1, existingRows: 0, newRows: 1 }
  ]);
});

test('新旧混合时阻断，明细按文件列出一致与不一致的行数', () => {
  const plan = classifyImport([file('a.csv', ['f1', 'f2']), file('b.csv', ['f3'])], stored([['f1', 1, 'linked']]));
  assert.equal(plan.kind, IMPORT_KIND.MIXED);
  assert.deepEqual(plan.detailLines, [
    'a.csv：与之前导入的原始表一致 1 行，不一致 1 行',
    'b.csv：与之前导入的原始表一致 0 行，不一致 1 行'
  ]);
});

test('同一次导入里有完全相同的行时阻断，优先于其他结论；明细同时列出各文件的一致 / 不一致行数', () => {
  // 批内重复之外还新旧混合：一次说全，不用改完重复再导一次才知道。
  const plan = classifyImport([file('a.csv', ['f1', 'f2']), file('b.csv', ['f2', 'f9'])], stored([['f1', 1, 'linked'], ['f2', 2, 'linked']]));
  assert.equal(plan.kind, IMPORT_KIND.BATCH_DUPLICATE);
  assert.deepEqual(plan.detailLines, [
    'b.csv 第 2 行 与 a.csv 第 3 行 完全相同',
    'a.csv：与之前导入的原始表一致 2 行，不一致 0 行',
    'b.csv：与之前导入的原始表一致 1 行，不一致 1 行'
  ]);
});

test('全部一致且都已制单时进入重新制单，带上对应的库内行', () => {
  const plan = classifyImport([file('renamed.xlsx', ['f2', 'f1'])], stored([['f1', 11, 'linked'], ['f2', 12, 'linked'], ['f3', 13, 'linked']]));
  assert.equal(plan.kind, IMPORT_KIND.REMAKE);
  assert.deepEqual(plan.rawRowIds, [12, 11]);
});

test('全部一致但有行还没制单时不进入重新制单', () => {
  const allPending = classifyImport([file('a.csv', ['f1', 'f2'])], stored([['f1', 1, 'pending'], ['f2', 2, 'pending']]));
  assert.equal(allPending.kind, IMPORT_KIND.EXISTING_PENDING);
  assert.equal(allPending.pendingRows, 2);
  const partly = classifyImport([file('a.csv', ['f1', 'f2'])], stored([['f1', 1, 'linked'], ['f2', 2, 'pending']]));
  assert.equal(partly.kind, IMPORT_KIND.EXISTING_PENDING);
  assert.equal(partly.pendingRows, 1);
});

// 关联表一行：制单日期默认 LINK_DATE，Ref 由制单日期、当天序号（batchNo）与文件名后 6 位拼成。下文的号都指当天序号，不是「Batch #」列。
const LINK_DATE = '20261210';
const link = (batchNo, overrides = {}) => {
  const batchDate = overrides.batchDate ?? LINK_DATE;
  return {
    fileName: 'PS-100001.csv', storeName: '测试店铺', amazonSellerId: 'SELLER001', statementNumber: `ST${batchNo}`, shipmentNumber: 'SH001',
    payableInr: '1000', approvedBy: 'Tester', approvedOn: '2026-09-05T05:32:00', batchDate, batchNo, fxRate: '80', usd: '12.5',
    sellerId: 'SELLER001', ref: `${batchDate}${batchNo}-100001`, ...overrides
  };
};
// 行的号码（冲突里列出的就是它）：制单日期-当天序号，即 payment_id。
const paymentKey = (batchNo, batchDate = LINK_DATE) => `${batchDate}-${batchNo}`;

test('回导关联表按制单日期与当天序号（payment_id）分出新增、修改、删除、不变', () => {
  const current = [{ id: 1, ...link('0001') }, { id: 2, ...link('0002') }, { id: 3, ...link('0003') }];
  const diff = diffLinkRows(current, [link('0001'), link('0002', { fxRate: '100', usd: '10' }), link('0009')]);
  assert.deepEqual(diff.summary, { currentRows: 3, incomingRows: 3, added: 1, modified: 1, removed: 1, unchanged: 1, usdMismatch: 0 });
  assert.deepEqual(diff.added.map((row) => row.batchNo), ['0009']);
  assert.deepEqual(diff.modified.map((item) => [item.id, item.before.usd, item.after.usd]), [[2, '12.5', '10']]);
  assert.deepEqual(diff.removed.map((row) => row.id), [3]);
});

test('回导关联表里 USD 与 INR÷汇率 的结果不一致的行只计数', () => {
  const diff = diffLinkRows([], [link('0001'), link('0002', { usd: '12.49' }), link('0003', { payableInr: '1000.4', usd: '12.51' })]);
  assert.equal(diff.summary.usdMismatch, 1);
  assert.equal(diff.summary.added, 3);
});

test('只有内部字段不同、关联表 13 列都相同的行算不变', () => {
  const diff = diffLinkRows([{ id: 5, rawRowId: 8, runId: 2, ...link('0001') }], [{ rowNumber: 2, ...link('0001') }]);
  assert.deepEqual([diff.summary.unchanged, diff.summary.modified], [1, 0]);
});

// 库内一行：当天序号为 batchNo，由原始行 rawRowId 制单生成。业务列里只有 StatementNumber 随 key 变化。
const owned = (id, batchNo, key, rawRowId, overrides = {}) => ({
  id, rawRowId, rawFileId: 5, runId: 2, ...link(batchNo, { statementNumber: `ST-${key}`, ...overrides })
});
const lineage = (row) => [row.batchNo, row.rawRowId, row.rawFileId, row.runId];

test('只改了号的行沿用原来源：算一删一增，但新增的行仍挂在原来的原始行上', () => {
  const diff = diffLinkRows([owned(1, '0001', 'a', 11), owned(2, '0002', 'b', 12)], [
    link('0001', { statementNumber: 'ST-a' }),
    link('0050', { statementNumber: 'ST-b', fxRate: '100', usd: '10' })
  ]);
  assert.deepEqual([diff.summary.added, diff.summary.removed, diff.summary.modified, diff.summary.unchanged], [1, 1, 0, 1]);
  assert.deepEqual(diff.added.map(lineage), [['0050', 12, 5, 2]]);
  assert.deepEqual(diff.removed.map((row) => row.id), [2]);
});

test('删掉中间一行后把后面的行重新排号：来源跟着内容走，被删行的来源不留给别的行', () => {
  const current = [owned(1, '0001', 'a', 11), owned(2, '0002', 'b', 12), owned(3, '0003', 'c', 13)];
  const diff = diffLinkRows(current, [link('0001', { statementNumber: 'ST-a' }), link('0002', { statementNumber: 'ST-c' })]);
  assert.deepEqual([diff.summary.modified, diff.summary.removed, diff.summary.unchanged], [1, 1, 1]);
  assert.deepEqual(diff.modified.map((item) => [item.id, ...lineage(item.after)]), [[2, '0002', 13, 5, 2]]);
  assert.deepEqual(diff.removed.map((row) => row.id), [3]);
});

test('同一个 当天序号 下更正了金额等业务列时来源保留；两行内容互换时来源跟着互换', () => {
  const current = [owned(1, '0001', 'a', 11), owned(2, '0002', 'b', 12)];
  const edited = diffLinkRows(current, [link('0001', { statementNumber: 'ST-a', payableInr: '999', usd: '12.49' }), link('0002', { statementNumber: 'ST-b' })]);
  assert.deepEqual(edited.modified.map((item) => [item.id, ...lineage(item.after)]), [[1, '0001', 11, 5, 2]]);

  const swapped = diffLinkRows(current, [link('0001', { statementNumber: 'ST-b' }), link('0002', { statementNumber: 'ST-a' })]);
  assert.deepEqual(swapped.modified.map((item) => [item.id, ...lineage(item.after)]), [[1, '0001', 12, 5, 2], [2, '0002', 11, 5, 2]]);
});

test('手工新增的行没有来源；原行的来源被改号后的行带走时，占用原 当天序号 的新内容也没有来源', () => {
  const diff = diffLinkRows([owned(1, '0001', 'a', 11)], [
    link('0001', { statementNumber: 'ST-manual' }),
    link('0009', { statementNumber: 'ST-a' }),
    link('0010', { statementNumber: 'ST-other' })
  ]);
  assert.deepEqual(diff.modified.map((item) => [item.id, ...lineage(item.after)]), [[1, '0001', null, null, null]]);
  assert.deepEqual(diff.added.map(lineage), [['0009', 11, 5, 2], ['0010', null, null, null]]);
});

test('不同制单日期的同一个 当天序号 是不同的行：各自比对新增、修改、删除，来源不串到另一天', () => {
  const DAY2 = '20261211';
  const DAY3 = '20261212';
  const current = [owned(1, '0001', 'a', 11), owned(2, '0001', 'b', 12, { batchDate: DAY2 })];
  const a = link('0001', { statementNumber: 'ST-a' });
  const b = link('0001', { statementNumber: 'ST-b', batchDate: DAY2 });

  assert.deepEqual(diffLinkRows(current, [a, b]).summary, {
    currentRows: 2, incomingRows: 2, added: 0, modified: 0, removed: 0, unchanged: 2, usdMismatch: 0
  });

  // 只去掉第二天的 0001：删的只是它，第一天的 0001 不变。
  const dropped = diffLinkRows(current, [a]);
  assert.deepEqual([dropped.summary.unchanged, dropped.removed.map((row) => row.id), dropped.added.length], [1, [2], 0]);

  // 第一天的 0001 更正了金额：改的是第一天那一行，按号码保留的来源是它自己的原始行 11，不是另一天同号的 12。
  const corrected = diffLinkRows(current, [link('0001', { statementNumber: 'ST-a', payableInr: '999', usd: '12.49' }), b]);
  assert.deepEqual(corrected.modified.map((item) => [item.id, item.after.batchDate, ...lineage(item.after)]), [[1, LINK_DATE, '0001', 11, 5, 2]]);
  assert.equal(corrected.summary.unchanged, 1);

  // 同一笔的 Ref 改到第三天：算一删一增，新增的行按内容认回原始行 11；第三天的新号没有来源。
  const moved = diffLinkRows(current, [link('0001', { statementNumber: 'ST-a', batchDate: DAY3 }), b, link('0002', { statementNumber: 'ST-new', batchDate: DAY3 })]);
  assert.deepEqual(moved.conflicts, []);
  assert.deepEqual(moved.added.map((row) => [row.batchDate, ...lineage(row)]), [[DAY3, '0001', 11, 5, 2], [DAY3, '0002', null, null, null]]);
  assert.deepEqual(moved.removed.map((row) => row.id), [1]);
});

// 已不在关联表里的原始行：原始表里的业务列，加上它离开关联表时的快照。
const detached = (rawRowId, key, snapshot = null) => ({
  rawRowId, rawFileId: 5, storeName: '测试店铺', amazonSellerId: 'SELLER001', statementNumber: `ST-${key}`, shipmentNumber: 'SH001',
  payableInr: '1000', approvedBy: 'Tester', approvedOn: '2026-09-05T05:32:00', lastSnapshot: snapshot
});

test('恢复回来的旧行占着另一笔现在用的 当天序号：先按内容认回自己的原始行，不接手那一笔的来源', () => {
  // A（原始行 11）原来是 0002，被删掉；之后 B（原始行 12）制单时复用了 0002。现在把含 A、不含 B 的旧表导回来。
  const current = [owned(1, '0001', 'x', 10), { ...owned(2, '0002', 'b', 12), runId: 3 }];
  const sources = [detached(11, 'a', { ...link('0002', { statementNumber: 'ST-a' }), runId: 2 })];
  const diff = diffLinkRows(current, [link('0001', { statementNumber: 'ST-x' }), link('0002', { statementNumber: 'ST-a' })], sources);
  assert.deepEqual(diff.conflicts, []);
  assert.deepEqual(diff.modified.map((item) => [item.id, ...lineage(item.after)]), [[2, '0002', 11, 5, 2]]);

  // 没有可认回的原始行时，同一个 当天序号 下改了业务列仍按更正处理，保留来源。
  const corrected = diffLinkRows(current, [link('0001', { statementNumber: 'ST-x' }), link('0002', { statementNumber: 'ST-b', payableInr: '900', usd: '11.25' })], sources);
  assert.deepEqual(corrected.modified.map((item) => [item.id, ...lineage(item.after)]), [[2, '0002', 12, 5, 3]]);
});

test('已脱离的原始行按原始表的写法或离开时的写法认回；多个候选时记冲突', () => {
  const snapshot = { ...link('0004', { statementNumber: 'ST-a', payableInr: '900' }), runId: 2 };
  const sources = [detached(11, 'a', snapshot)];
  const byRaw = diffLinkRows([], [link('0009', { statementNumber: 'ST-a' })], sources);
  assert.deepEqual(byRaw.added.map(lineage), [['0009', 11, 5, 2]]);
  const bySnapshot = diffLinkRows([], [link('0009', { statementNumber: 'ST-a', payableInr: '900', usd: '11.25' })], sources);
  assert.deepEqual(bySnapshot.added.map(lineage), [['0009', 11, 5, 2]]);

  const both = diffLinkRows([], [link('0008', { statementNumber: 'ST-a' }), link('0009', { statementNumber: 'ST-a', payableInr: '900', usd: '11.25' })], sources);
  assert.deepEqual(both.conflicts.map((item) => [item.kind, item.batchNos]), [['detached', [paymentKey('0008'), paymentKey('0009')]]]);
  assert.equal(both.conflictLines.length, 1);

  const renumbered = diffLinkRows(
    [owned(1, '0001', 'a', 11), owned(2, '0002', 'a', 12)],
    [link('0007', { statementNumber: 'ST-a' }), link('0008', { statementNumber: 'ST-a' })]
  );
  assert.deepEqual(renumbered.conflicts.map((item) => [item.kind, item.batchNos, item.sourceBatchNos]), [['renumbered', [paymentKey('0007'), paymentKey('0008')], [paymentKey('0001'), paymentKey('0002')]]]);
});

// 原始行在关联表里留过痕的一份写法：原始行 id 加 7 个业务列。
const former = (rawRowId, key, overrides = {}) => {
  const { storeName, amazonSellerId, statementNumber, shipmentNumber, payableInr, approvedBy, approvedOn } = link('', { statementNumber: `ST-${key}`, ...overrides });
  return { rawRowId, storeName, amazonSellerId, statementNumber, shipmentNumber, payableInr, approvedBy, approvedOn };
};

test('已脱离的原始行按它留过痕的每一份写法认回，不只最后一份：导回较早导出的文件时不落到按号码兜底', () => {
  // A（原始行 11）在 0002 上更正过两次金额（1000 → 900 → 800）之后被删掉；B（原始行 12）制单时复用了 0002。
  const sources = [detached(11, 'a', { ...link('0002', { statementNumber: 'ST-a', payableInr: '800' }), runId: 2 })];
  const writings = ['1000', '900', '800'].map((payableInr) => former(11, 'a', { payableInr }));
  const current = [owned(1, '0001', 'x', 10), { ...owned(2, '0002', 'b', 12), runId: 3 }];
  // 导回的是金额还是 900 的那一版：既不是原始表里的写法，也不是它离开关联表时的写法。
  const incoming = [link('0001', { statementNumber: 'ST-x' }), link('0002', { statementNumber: 'ST-a', payableInr: '900', usd: '11.25' })];
  const middle = diffLinkRows(current, incoming, sources, writings);
  assert.deepEqual(middle.conflicts, []);
  assert.deepEqual(middle.modified.map((item) => [item.id, ...lineage(item.after)]), [[2, '0002', 11, 5, 2]]);

  // 三份写法各自都认得出来。
  for (const payableInr of ['800', '900', '1000']) {
    const diff = diffLinkRows([], [link('0009', { statementNumber: 'ST-a', payableInr })], sources, writings);
    assert.deepEqual(diff.added.map(lineage), [['0009', 11, 5, 2]], payableInr);
  }
  // 文件里有两行各对着它的一份写法：说不清哪一行才是它，记冲突，两行都不按号码兜底。
  const both = diffLinkRows(current, [
    link('0001', { statementNumber: 'ST-x' }),
    link('0002', { statementNumber: 'ST-a', payableInr: '900', usd: '11.25' }),
    link('0003', { statementNumber: 'ST-a', payableInr: '800', usd: '10' })
  ], sources, writings);
  assert.deepEqual(both.conflicts, [{ kind: 'detached', batchNos: [paymentKey('0002'), paymentKey('0003')], sourceBatchNos: [], withDetached: true }]);
  // 哪一份写法都对不上时，同一个当天序号下改了业务列按更正处理，保留现在那一笔的来源……
  const at0002 = (key) => diffLinkRows(current, [link('0001', { statementNumber: 'ST-x' }), link('0002', { statementNumber: `ST-${key}`, payableInr: '700', usd: '8.75' })], sources, writings);
  for (const key of ['b', 'fixed']) {
    const corrected = at0002(key);
    assert.deepEqual([corrected.renumbered, corrected.modified.map((item) => [item.id, ...lineage(item.after)])], [[], [[2, '0002', 12, 5, 3]]], key);
  }
  // ……但标识列指着 A 的不算更正：把 B 的来源给它，之后重新制单 B 导出的就是 A 的内容（v3.2.33 起拒绝）。
  assert.deepEqual(at0002('a').renumbered.map((item) => item.lost), [[paymentKey('0002')]]);
  // 别的原始行的留痕不算在它头上：900 这一版对不上 A 的写法，不挂到 A 上。
  const others = diffLinkRows(current, incoming, sources, writings.map((writing) => ({ ...writing, rawRowId: 99 })));
  assert.deepEqual([others.modified.map((item) => item.after.rawRowId), others.renumbered.length], [[null], 1]);
});

test('还挂在关联表上的原始行也按留过痕的写法认：它换了号之后，旧号上导回它更正前的写法，来源跟着内容走', () => {
  // A（原始行 11）在 0002 上把金额更正成 900 之后被删掉，B（原始行 12）复用了 0002；
  //   随后 A 重新制单，拿到 0003（金额是原始表里的 1000）。现在导回金额还是 900 的那一版：没有 B，也没有 0003。
  const current = [owned(1, '0001', 'x', 10), { ...owned(2, '0002', 'b', 12), runId: 3 }, { ...owned(3, '0003', 'a', 11), runId: 4 }];
  const writings = [former(11, 'a'), former(11, 'a', { payableInr: '900' })];
  const kept = link('0001', { statementNumber: 'ST-x' });
  const old = (batchNo) => link(batchNo, { statementNumber: 'ST-a', payableInr: '900', usd: '11.25' });
  const diff = diffLinkRows(current, [kept, old('0002')], [], writings);
  assert.deepEqual(diff.conflicts, []);
  assert.deepEqual(diff.modified.map((item) => [item.id, ...lineage(item.after)]), [[2, '0002', 11, 5, 4]]);
  assert.deepEqual(diff.removed.map((row) => row.batchNo), ['0003']);

  // 同一个号上把更正撤回去：还是它自己。
  const reverted = diffLinkRows(current, [kept, link('0002', { statementNumber: 'ST-b' }), old('0003')], [], writings);
  assert.deepEqual(reverted.modified.map((item) => [item.id, ...lineage(item.after)]), [[3, '0003', 11, 5, 4]]);

  // 它现在的写法留在原号上，更正前的写法出现在别的号上：原号上的还是它，另一行是多出来的手工行，没有来源。
  const extra = diffLinkRows(current, [kept, link('0002', { statementNumber: 'ST-b' }), link('0003', { statementNumber: 'ST-a' }), old('0009')], [], writings);
  assert.deepEqual(extra.conflicts, []);
  assert.deepEqual([extra.unchanged, extra.added.map(lineage)], [3, [['0009', null, null, null]]]);

  // 现在的写法和更正前的写法各有一行、都不在原来的号上：说不清哪一行是它，记冲突，提示里说明对上的是更正前的内容。
  const both = diffLinkRows(current, [kept, link('0002', { statementNumber: 'ST-b' }), link('0008', { statementNumber: 'ST-a' }), old('0009')], [], writings);
  assert.deepEqual(both.conflicts, [{ kind: 'renumbered', batchNos: [paymentKey('0008'), paymentKey('0009')], sourceBatchNos: [paymentKey('0003')], withDetached: false, viaFormer: true }]);
  assert.deepEqual(both.conflictLines, ['payment_id 20261210-0008、20261210-0009 的 7 个业务列与现有关联表的 payment_id 20261210-0003 现在或更正前的内容相同，而 payment_id 都改过，无法确定各自对应哪一行']);

  // 没有来源的手工行不带留痕；留痕也只算在自己的原始行头上。
  const unrelated = diffLinkRows(current, [kept, old('0002')], [], writings.map((writing) => ({ ...writing, rawRowId: 99 })));
  assert.deepEqual([unrelated.modified.map((item) => item.after.rawRowId), unrelated.renumbered.map((item) => item.lost)], [[null], [[paymentKey('0003')]]]);
});

test('把另一笔的内容挪到这一行、这一行更正前的内容放到另一行：两行的来源都跟着内容走，没有哪一笔丢了来源', () => {
  // 0001 是 A（原始行 11），金额从 1000 更正成了 900；0002 是 B（原始行 12）。文件里 0001 = B，0002 = A 更正前的写法。
  const current = [{ ...owned(1, '0001', 'a', 11), payableInr: '900', usd: '11.25' }, owned(2, '0002', 'b', 12)];
  const incoming = [link('0001', { statementNumber: 'ST-b' }), link('0002', { statementNumber: 'ST-a' })];
  const diff = diffLinkRows(current, incoming, [], [former(11, 'a')]);
  assert.deepEqual(diff.conflicts, []);
  assert.deepEqual(diff.modified.map((item) => [item.id, ...lineage(item.after)]), [[1, '0001', 12, 5, 2], [2, '0002', 11, 5, 2]]);
});

const manual = (id, batchNo, key, overrides = {}) => ({ id, rawRowId: null, rawFileId: null, runId: null, ...link(batchNo, { statementNumber: `ST-${key}`, ...overrides }) });

test('手工行挪到另一笔的 当天序号 上：它仍然没有来源，不接手原来占着这个号的那一笔的来源', () => {
  // 0001 由原始行 11 生成，0002 是手工行。删掉前者，把手工行改成 0001。
  const diff = diffLinkRows([owned(1, '0001', 'a', 11), manual(2, '0002', 'm')], [link('0001', { statementNumber: 'ST-m' })]);
  assert.deepEqual(diff.conflicts, []);
  assert.deepEqual(diff.modified.map((item) => [item.id, ...lineage(item.after)]), [[1, '0001', null, null, null]]);
  assert.deepEqual(diff.removed.map((row) => row.id), [2]);

  // 内容相同的手工行一起改号：怎么配都没有来源，不算冲突。
  const renumbered = diffLinkRows(
    [manual(1, '0001', 'd'), manual(2, '0002', 'd'), owned(3, '0003', 'e', 13)],
    [link('0005', { statementNumber: 'ST-d' }), link('0006', { statementNumber: 'ST-d' }), link('0007', { statementNumber: 'ST-e' })]
  );
  assert.deepEqual(renumbered.conflicts, []);
  assert.deepEqual(renumbered.added.map(lineage), [['0005', null, null, null], ['0006', null, null, null], ['0007', 13, 5, 2]]);

  // 手工行和有来源的行内容相同、又都改了号：分不清哪一行带着来源。
  const mixed = diffLinkRows([manual(1, '0001', 'd'), owned(2, '0002', 'd', 12)], [link('0005', { statementNumber: 'ST-d' })]);
  assert.deepEqual(mixed.conflicts.map((item) => [item.kind, item.batchNos, item.sourceBatchNos]), [['renumbered', [paymentKey('0005')], [paymentKey('0001'), paymentKey('0002')]]]);
});

test('现存行和已脱离的原始行都对得上同一行内容时不挑一个：记冲突', () => {
  // B（原始行 12）的业务列被改成和 A 一样，之后 A 被删掉。现在用旧表把 A 恢复到 0001，同时去掉 B。
  const current = [owned(2, '0002', 'a', 12)];
  const sources = [detached(11, 'a', { ...link('0001', { statementNumber: 'ST-a' }), runId: 2 })];
  const diff = diffLinkRows(current, [link('0001', { statementNumber: 'ST-a' })], sources);
  assert.deepEqual(diff.conflicts, [{ kind: 'renumbered', batchNos: [paymentKey('0001')], sourceBatchNos: [paymentKey('0002')], withDetached: true }]);
  assert.match(diff.conflictLines[0], /^payment_id 20261210-0001 的 7 个业务列与现有关联表的 payment_id 20261210-0002 相同，也与之前从关联表删掉的行相同，无法确定各自对应哪一行$/);

  // B 原地不动时没有歧义：B 还是 B，恢复的行认回 A。
  const kept = diffLinkRows(current, [link('0001', { statementNumber: 'ST-a' }), link('0002', { statementNumber: 'ST-a' })], sources);
  assert.deepEqual(kept.conflicts, []);
  assert.deepEqual(kept.added.map(lineage), [['0001', 11, 5, 2]]);
  assert.equal(kept.summary.unchanged, 1);
});

// 随机场景的对照算法：业务列各不相同时，一行的来源只由它的内容决定——内容是谁的就是谁的；
//   内容是新的，才看它的 当天序号 上原来那一行（那一行的内容没有出现在文件别处时，算更正，保留来源）。
test('随机场景：业务列各不相同时，来源由内容决定（现在的写法或留过痕的写法），与 当天序号 怎么改无关；同一条原始行不会给两行', () => {
  const batchText = (number) => String(number).padStart(4, '0');
  let viaFormer = 0;
  for (let seed = 1; seed <= 1500; seed += 1) {
    let state = seed >>> 0;
    const rand = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
    const pick = (count) => Math.floor(rand() * count);
    const lineageByKey = new Map();
    const current = [];
    // 留过痕的写法，以及现存行更正前的写法（按它现在的 StatementNumber 记）。
    const writings = [];
    const oldOf = new Map();
    let batch = 0;
    let rawRowId = 100;
    for (let index = 0; index < 1 + pick(6); index += 1) {
      batch += 1 + pick(2);
      const key = `c${index}`;
      const row = rand() < 0.6 ? owned(index + 1, batchText(batch), key, rawRowId += 1) : manual(index + 1, batchText(batch), key);
      current.push(row);
      lineageByKey.set(`ST-${key}`, [row.rawRowId, row.rawFileId, row.runId]);
      if (row.rawRowId !== null && rand() < 0.4) {
        writings.push(former(row.rawRowId, `${key}-old`));
        oldOf.set(row.statementNumber, `ST-${key}-old`);
        lineageByKey.set(`ST-${key}-old`, [row.rawRowId, row.rawFileId, row.runId]);
      }
    }
    const sources = [];
    const restorable = [];
    for (let index = 0; index < pick(4); index += 1) {
      const key = `d${index}`;
      const edited = rand() < 0.5;
      const snapshot = rand() < 0.7 ? { ...link('0900', { statementNumber: edited ? `ST-${key}-edited` : `ST-${key}` }), runId: 4 } : null;
      const source = detached(rawRowId += 1, key, snapshot);
      sources.push(source);
      const expected = [source.rawRowId, source.rawFileId, snapshot ? 4 : null];
      lineageByKey.set(`ST-${key}`, expected);
      const options = [`ST-${key}`];
      if (snapshot && edited) {
        lineageByKey.set(`ST-${key}-edited`, expected);
        options.push(`ST-${key}-edited`);
      }
      if (rand() < 0.4) {
        writings.push(former(source.rawRowId, `${key}-older`));
        lineageByKey.set(`ST-${key}-older`, expected);
        options.push(`ST-${key}-older`);
      }
      // 一条已脱离的原始行最多恢复一次，按原始表的写法、离开时的写法或更早留痕的写法。
      restorable.push(options[pick(options.length)]);
    }

    // 文件：现存行保留或删除，保留的可能原地不动、可能换号，也可能写回更正前的样子（留在原号或换到别的号上）；
    //   已脱离的可能恢复；再加几行全新的内容。同一条原始行在文件里最多出现一次。
    const used = new Set();
    const incoming = [];
    const moving = [];
    for (const row of current) {
      if (rand() < 0.25) continue;
      const old = oldOf.get(row.statementNumber);
      if (old && rand() < 0.4) moving.push(old);
      else if (rand() < 0.5) { used.add(row.batchNo); incoming.push(link(row.batchNo, { statementNumber: row.statementNumber })); }
      else moving.push(row.statementNumber);
    }
    for (const statementNumber of restorable) if (rand() < 0.6) moving.push(statementNumber);
    for (let index = 0; index < pick(3); index += 1) moving.push(`ST-new${index}`);
    const pool = [...current.map((row) => row.batchNo), ...Array.from({ length: moving.length + 2 }, (_item, index) => batchText(batch + 1 + index))]
      .filter((batchNo) => !used.has(batchNo));
    for (const statementNumber of moving) incoming.push(link(pool.splice(pick(pool.length), 1)[0], { statementNumber }));

    const diff = diffLinkRows(current, incoming, sources, writings);
    assert.deepEqual(diff.conflicts, [], `seed ${seed}`);
    const currentByBatch = new Map(current.map((row) => [row.batchNo, row]));
    const actual = new Map();
    for (const row of diff.added) actual.set(row.batchNo, [row.rawRowId, row.rawFileId, row.runId]);
    for (const item of diff.modified) actual.set(item.after.batchNo, [item.after.rawRowId, item.after.rawFileId, item.after.runId]);
    const present = new Set(incoming.map((row) => row.statementNumber));
    const seen = new Set();
    for (const row of incoming) {
      const existing = currentByBatch.get(row.batchNo);
      let expected = lineageByKey.get(row.statementNumber);
      if (!expected) {
        // 原来那一行的内容（现在的或更正前的）不在文件别处时，才算同一行更正了业务列。
        const corrected = existing && existing.rawRowId !== null && !present.has(existing.statementNumber)
          && !present.has(oldOf.get(existing.statementNumber));
        expected = corrected ? [existing.rawRowId, existing.rawFileId, existing.runId] : [null, null, null];
      }
      const got = actual.get(row.batchNo) || [existing.rawRowId, existing.rawFileId, existing.runId];
      assert.deepEqual(got, expected, `seed ${seed}，当天序号 ${row.batchNo}（${row.statementNumber}）`);
      if (/-old(er)?$/.test(row.statementNumber) && got[0] !== null) viaFormer += 1;
      if (got[0] !== null) {
        assert.equal(seen.has(got[0]), false, `seed ${seed}：原始行 ${got[0]} 给了两行`);
        seen.add(got[0]);
      }
    }
    assert.equal(diff.summary.added + diff.summary.modified + diff.summary.unchanged, incoming.length, `seed ${seed}`);
    assert.equal(diff.summary.removed + diff.summary.modified + diff.summary.unchanged, current.length, `seed ${seed}`);
  }
  assert.ok(viaFormer > 200, `靠留痕认回来源的行太少，场景没覆盖到：${viaFormer}`);
});

// release/v3.2.33 审查第 1 轮（资金红线）：留过痕的写法可能是一次误改（把别的付款的内容贴到了这一行，后来又改回来），
//   证据比“号码没变、标识列也是现在的”弱，也比现在就是这个内容的另一行弱。
const misread = (rawRowId, key, overrides = {}) => former(rawRowId, key, { payableInr: '900', ...overrides });
const at = (batchNo, key, overrides = {}) => link(batchNo, { statementNumber: `ST-${key}`, ...overrides });
const nine = { payableInr: '900', usd: '11.25' };

test('误改过的旧写法让给原位：原位更正金额的行、原位改了审批人的行都保留自己的来源', () => {
  // z（原始行 13，已删掉）曾被误改成 a 的内容、金额 900。现在 a 原位把金额更正成 900，7 个业务列正好与那份误改相同。
  const inPlace = diffLinkRows([owned(1, '0001', 'a', 11)], [at('0001', 'a', nine)], [detached(13, 'z')], [misread(13, 'a')]);
  assert.deepEqual([inPlace.conflicts, inPlace.renumbered], [[], []]);
  assert.deepEqual(inPlace.modified.map((item) => [item.id, ...lineage(item.after)]), [[1, '0001', 11, 5, 2]]);

  // b 曾被误改成 q 的内容：文件里 b 在原位只改了审批人，另有一行新号正好是那份误改的内容。b 还是 b，新号没有来源。
  const current = [owned(1, '0001', 'a', 11), owned(2, '0002', 'b', 12)];
  const kept = diffLinkRows(current, [at('0001', 'a'), at('0002', 'b', { approvedBy: 'Fixer' }), at('0009', 'q', nine)], [], [misread(12, 'q')]);
  assert.deepEqual([kept.conflicts, kept.renumbered], [[], []]);
  assert.deepEqual([kept.modified.map((item) => lineage(item.after)), kept.added.map(lineage)], [[['0002', 12, 5, 2]], [['0009', null, null, null]]]);

  // a、b 互相误改过，两行都在原位把金额更正成 900：各自还是自己，与行的先后无关。
  const rows = [at('0001', 'a', nine), at('0002', 'b', nine)];
  for (const incoming of [rows, [...rows].reverse()]) {
    const crossed = diffLinkRows(current, incoming, [], [misread(11, 'b'), misread(12, 'a')]);
    assert.deepEqual([crossed.conflicts, crossed.renumbered], [[], []]);
    assert.deepEqual(crossed.modified.map((item) => lineage(item.after)).sort(), [['0001', 11, 5, 2], ['0002', 12, 5, 2]]);
  }
});

test('只对得上旧写法、而现在就是这个内容的另一行没有去处时整份拒绝：按内容认的、按号码认的都一样', () => {
  // a（原始行 11）曾被误改成 b 的内容。文件里删掉了 b，把 b 的内容放到了 a 的号上或一个新号上。
  const current = [owned(1, '0001', 'a', 11), owned(2, '0002', 'b', 12)];
  const writings = [misread(11, 'b')];
  for (const [name, row, unclearWithB] of [
    ['a 的号上，7 列与误改相同', at('0001', 'b', nine)],
    ['a 的号上，又改了审批人', at('0001', 'b', { ...nine, approvedBy: 'Fixer' })],
    // 这个金额没在 a 上出现过：b 还在时也可能是从 b 拆出来的一行，见「原位的标识列改成了别的付款现在的」。
    ['a 的号上，金额与误改不同', at('0001', 'b', { payableInr: '700', usd: '8.75' }), true],
    ['新号上，7 列与误改相同', at('0009', 'b', nine)]
  ]) {
    const refused = [[paymentKey(row.batchNo), [paymentKey('0002')]]];
    const diff = diffLinkRows(current, [row], [], writings);
    assert.deepEqual([diff.conflicts, diff.renumbered.map((item) => [paymentKey(item.row.batchNo), item.lost])], [[], refused], name);
    // b 还在自己的号上时没有歧义。
    const withB = diffLinkRows(current, [...(row.batchNo === '0001' ? [] : [at('0001', 'a')]), row, at('0002', 'b')], [], writings);
    assert.deepEqual(withB.renumbered.map((item) => [paymentKey(item.row.batchNo), item.lost]), unclearWithB ? refused : [], name);
  }
  // 提示说明对上的是更正前的内容，以及现在是这个内容的那一行。
  assert.equal(
    diffLinkRows(current, [at('0009', 'b', nine)], [], writings).renumberedLines[0],
    'payment_id 20261210-0009 的 7 个业务列与现有关联表的 payment_id 20261210-0001 更正前的内容相同，Amazon SellerID、StatementNumber、ShipmentNumber 又与 payment_id 20261210-0002 现在的相同，无法确定是哪一笔'
  );

  // 同一张 Statement 的两笔：s1（0001）的金额是 500，s2（已删掉）曾是 900、离开时 800。0001 写成 900 时说不清是 s1 更正金额，
  //   还是 s2 按旧内容加了回来。
  const sameStatement = diffLinkRows(
    [owned(1, '0001', 's', 11, { payableInr: '500', usd: '6.25' })], [at('0001', 's', nine)],
    [detached(12, 's', { ...at('0004', 's', { payableInr: '800', usd: '10' }), runId: 2 })], [misread(12, 's')]
  );
  assert.deepEqual(sameStatement.renumbered.map((item) => [item.lost, item.origin.claimed]), [[[paymentKey('0001')], { paymentId: paymentKey('0004'), detached: true, former: true }]]);
  assert.match(sameStatement.renumberedLines[0], /^payment_id 20261210-0001 的 7 个业务列与之前从关联表删掉的行 payment_id 20261210-0004 更正前的内容相同/);
});

test('只替换某一天：标识列指着其他日期的行时拒绝；原位的行、同一张 Statement 另一天补付的照收', () => {
  const DAY2 = '20261211';
  const current = [owned(1, '0001', 'a', 11), manual(2, '0002', 'm')];
  const outside = [owned(3, '0001', 'z', 13, { batchDate: DAY2 })];
  const crossOf = (incoming, others = outside, writings = []) => {
    const diff = diffLinkRows(current, incoming, [], writings, others);
    assert.deepEqual([diff.conflicts, diff.redated, diff.renumbered], [[], [], []]);
    return diff.crossDate.map(({ row, origin }) => [paymentKey(row.batchNo), origin.outsideIds]);
  };
  const [a, m, changed] = [at('0001', 'a'), at('0002', 'm'), { approvedBy: 'Fixer' }];
  const z = paymentKey('0001', DAY2);
  // 占着 a 的号：照收会把 a 的来源给 z 的内容，金额相同不相同都一样。
  assert.deepEqual(crossOf([at('0001', 'z', changed), m]), [[paymentKey('0001'), [z]]]);
  assert.deepEqual(crossOf([at('0001', 'z', nine), m]), [[paymentKey('0001'), [z]]]);
  // 另一天那一行更正前的写法也算。
  assert.deepEqual(crossOf([at('0001', 'old', changed), m], outside, [former(13, 'old')]), [[paymentKey('0001'), [z]]]);
  // 新号或手工行的号上没有来源可错挂：标识列与金额都相同才是同一笔，金额不同是补付。
  assert.deepEqual(crossOf([a, m, at('0009', 'z', changed)]), [[paymentKey('0009'), [z]]]);
  assert.deepEqual(crossOf([a, at('0002', 'z', changed)]), [[paymentKey('0002'), [z]]]);
  assert.deepEqual(crossOf([a, m, at('0009', 'z', nine)]), []);
  // 两天本来就各有一笔标识列相同的：在原位改别的列不受影响。
  const twin = [owned(3, '0001', 'a', 13, { batchDate: DAY2 })];
  assert.deepEqual(crossOf([at('0001', 'a', changed), m], twin), []);
  assert.deepEqual(crossOf([at('0001', 'a', nine), m], twin), []);
  // 原位改回以前的审批人（按旧写法认出来的）也一样。
  const reverted = diffLinkRows([owned(1, '0001', 'a', 11, changed)], [at('0001', 'a')], [], [former(11, 'a')], [owned(3, '0001', 'a', 13, { batchDate: DAY2, approvedBy: 'Other' })]);
  assert.deepEqual([reverted.crossDate, reverted.modified.map((item) => lineage(item.after))], [[], [['0001', 11, 5, 2]]]);
});

// 随机场景：每一笔的标识列各不相同，留过的痕里既有它自己更正前的写法，也有误改成别的付款的写法。
//   文件里的行随意改号、删行、改审批人或金额、写回旧内容。只要照收，来源就只能是标识列相同的那一笔；结论与行序无关。
test('随机场景：留痕里混有误改的写法时，照收的行不会拿到别的付款的来源，结论与行的先后无关', () => {
  let accepted = 0;
  for (let seed = 1; seed <= 1500; seed += 1) {
    let state = seed >>> 0;
    const rand = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
    const one = (list) => list[Math.floor(rand() * list.length)];
    const variant = () => ({ payableInr: one(['800', '900', '1000']), approvedBy: one(['Tester', 'Fixer']) });
    const keys = Array.from({ length: 2 + Math.floor(rand() * 5) }, (_item, index) => `k${index}`);
    const [current, outside, sources, writings] = [[], [], [], []];
    keys.forEach((key, index) => {
      const rawRowId = 11 + index;
      const batchNo = String(index + 1).padStart(4, '0');
      const place = rand();
      if (place < 0.65) current.push(rand() < 0.85 ? owned(index + 1, batchNo, key, rawRowId, variant()) : manual(index + 1, batchNo, key, variant()));
      else if (place < 0.8) outside.push(owned(index + 1, batchNo, key, rawRowId, { batchDate: '20261211', ...variant() }));
      else sources.push({ ...detached(rawRowId, key), ...variant() });
      if (rand() < 0.5) writings.push(former(rawRowId, key, variant()));
      if (rand() < 0.4) writings.push(former(rawRowId, one(keys), variant()));
    });
    const known = new Set([...current, ...outside].filter((row) => row.rawRowId !== null).map((row) => row.rawRowId).concat(sources.map((item) => item.rawRowId)));
    const formers = writings.filter((item) => known.has(item.rawRowId));
    const numbers = new Set();
    const incoming = [];
    for (const row of [...current, ...outside, ...sources]) {
      if (rand() < (current.includes(row) ? 0.2 : 0.6)) continue;
      const key = row.statementNumber.slice(3);
      const old = formers.filter((item) => item.rawRowId === row.rawRowId && item.statementNumber === row.statementNumber);
      const { payableInr, approvedBy } = rand() < 0.3 && old.length ? one(old) : row;
      const edited = { payableInr, approvedBy, ...(rand() < 0.35 ? variant() : {}) };
      const free = [...current.map((item) => item.batchNo), '0051', '0052'].filter((batchNo) => !numbers.has(batchNo));
      const batchNo = current.includes(row) && rand() < 0.55 && !numbers.has(row.batchNo) ? row.batchNo : one(free);
      if (!batchNo) continue;
      numbers.add(batchNo);
      incoming.push(at(batchNo, key, edited));
    }
    const outcome = (rows, existing) => {
      const diff = diffLinkRows(existing, rows, sources, formers, outside);
      const flagged = [...diff.crossDate, ...diff.redated, ...diff.renumbered].map(({ row }) => row.batchNo).sort();
      const given = [...diff.added, ...diff.modified.map((item) => item.after)].map((row) => [row.batchNo, row.statementNumber, row.rawRowId]).sort();
      return { refused: diff.conflicts.length > 0 || flagged.length > 0, flagged, given };
    };
    const result = outcome(incoming, current);
    assert.deepEqual(outcome([...incoming].reverse(), [...current].reverse()), result, `seed ${seed}`);
    if (result.refused) continue;
    accepted += 1;
    for (const [batchNo, statementNumber, rawRowId] of result.given) {
      if (rawRowId !== null) assert.equal(statementNumber, `ST-${keys[rawRowId - 11]}`, `seed ${seed}，当天序号 ${batchNo}`);
    }
  }
  assert.ok(accepted > 500, `照收的轮次太少，场景没覆盖到：${accepted}`);
});

// 第 index 行（从 0 起）：从 12 月 firstDay 日起，每天编满 9999 个 当天序号 再换下一天。
const dailyLink = (index, firstDay, overrides = {}) => link(String((index % 9999) + 1).padStart(4, '0'), {
  batchDate: `202612${String(firstDay + Math.floor(index / 9999)).padStart(2, '0')}`, ...overrides
});

test('一大组内容相同的手工行整体改号：按业务列分组判断，不逐行逐候选配对', () => {
  const count = 30000;
  const same = { statementNumber: 'ST-same' };
  // 跨好几天：同一个 当天序号 在不同日期各出现一次，按制单日期加 当天序号 区分，新增、删除都是整 30000 行。
  const current = Array.from({ length: count }, (_item, index) => ({ id: index + 1, rawRowId: null, rawFileId: null, runId: null, ...dailyLink(index, 1, same) }));
  const incoming = Array.from({ length: count }, (_item, index) => dailyLink(index, 11, same));
  const started = Date.now();
  const diff = diffLinkRows(current, incoming, []);
  // 逐对配对要记 9 亿个引用，几秒内出不来。
  assert.ok(Date.now() - started < 5000, '应在几秒内得出');
  assert.deepEqual([diff.conflicts.length, diff.summary.added, diff.summary.removed], [0, count, count]);
  assert.ok(diff.added.every((row) => row.rawRowId === null && row.rawFileId === null && row.runId === null));
});

test('已脱离的原始行按两种写法各对着一行时，两行一起报成一组冲突；按组判断与逐行判断结果相同', () => {
  // 原始表里金额是 1000，离开关联表时已更正成 1200：文件里两种写法各有一行，都换了新号。
  const detached = [{
    rawRowId: 7, rawFileId: 3, ...link('', { statementNumber: 'ST-x' }),
    lastSnapshot: { ...link('0004', { statementNumber: 'ST-x', payableInr: '1200', usd: '15' }), runId: 2 }
  }];
  const incoming = [
    link('0011', { statementNumber: 'ST-other' }),
    link('0012', { statementNumber: 'ST-x' }),
    link('0013', { statementNumber: 'ST-x', payableInr: '1200', usd: '15' })
  ];
  const diff = diffLinkRows([], incoming, detached);
  assert.deepEqual(diff.conflicts, [{ kind: 'detached', batchNos: [paymentKey('0012'), paymentKey('0013')], sourceBatchNos: [], withDetached: true }]);
  // 只剩一种写法时能唯一确定，挂回原来的原始行（批次取离开时的）。
  const single = diffLinkRows([], incoming.slice(0, 2), detached);
  assert.deepEqual(single.conflicts, []);
  assert.deepEqual(single.added.map((row) => [row.batchNo, row.rawRowId, row.rawFileId, row.runId]), [['0011', null, null, null], ['0012', 7, 3, 2]]);
  // 一组里既有带来源的现存行、又有手工行，且文件里有两行：冲突里列出现存行的 当天序号。
  const current = [
    { id: 1, rawRowId: 5, rawFileId: 1, runId: 1, ...link('0001', { statementNumber: 'ST-y' }) },
    { id: 2, rawRowId: null, rawFileId: null, runId: null, ...link('0002', { statementNumber: 'ST-y' }) }
  ];
  const mixed = diffLinkRows(current, [link('0021', { statementNumber: 'ST-y' }), link('0022', { statementNumber: 'ST-y' })], []);
  assert.deepEqual(mixed.conflicts, [{ kind: 'renumbered', batchNos: [paymentKey('0021'), paymentKey('0022')], sourceBatchNos: [paymentKey('0001'), paymentKey('0002')], withDetached: false }]);
  // 冲突里的行不再按号码兜底：其中一行正好占着另一笔（有来源、内容不同）的 当天序号，不能把那一笔的来源给它。
  const occupied = diffLinkRows(
    [...current, { id: 3, rawRowId: 9, rawFileId: 2, runId: 1, ...link('0003', { statementNumber: 'ST-z' }) }],
    [link('0003', { statementNumber: 'ST-y' }), link('0022', { statementNumber: 'ST-y' })],
    []
  );
  assert.deepEqual(occupied.conflicts.map((item) => item.batchNos), [[paymentKey('0003'), paymentKey('0022')]]);
  assert.deepEqual(occupied.modified.map((item) => [item.after.batchNo, item.after.rawRowId, item.after.rawFileId]), [['0003', null, null]]);
});

test('来源冲突的分组很大时不会卡住：一个候选对着上万行只展开一次，明细里的 当天序号 只列前几个', () => {
  const count = 40000;
  const incoming = Array.from({ length: count }, (_item, index) => dailyLink(index, 1, { statementNumber: 'ST-same' }));
  const started = Date.now();
  const diff = diffLinkRows([], incoming, [detached(11, 'same')]);
  assert.ok(Date.now() - started < 5000, '大分组的冲突应在几秒内得出');
  assert.equal(diff.conflicts.length, 1);
  assert.deepEqual([diff.conflicts[0].kind, diff.conflicts[0].batchNos.length], ['detached', count]);
  assert.match(diff.conflictLines[0], /^payment_id 20261201-0001、20261201-0002、.+、20261201-0020 等 40000 个 的 7 个业务列与之前从关联表删掉的行相同/);
  assert.ok(diff.conflictLines[0].length < 400);
});

// v3.2.32 release 审查：号码是“制单日期-当天序号”，同一行既改了 Ref 里的日期、又改了业务列，按内容、按号码都认不回原来那一笔。
//   照收会让它变成没有来源的手工行、原始行脱离关联表，之后重新制单给同一笔再编一个号；改为整份拒绝，让用户分两次导入。
test('改了制单日期又改了业务列：认不出原来那一笔时整份拒绝；只改日期、只改业务列或与已删行无关的新增照常', () => {
  const DAY2 = '20261211';
  const current = [owned(1, '0001', 'a', 11), owned(2, '0002', 'b', 12)];
  const b = link('0002', { statementNumber: 'ST-b' });

  const both = diffLinkRows(current, [link('0001', { statementNumber: 'ST-a', batchDate: DAY2, approvedBy: 'Fixer' }), b]);
  assert.deepEqual(both.conflicts, []);
  assert.deepEqual(
    both.redated.map(({ row, lost }) => [paymentKey(row.batchNo, row.batchDate), lost.map((item) => item.id)]),
    [[paymentKey('0001', DAY2), [1]]]
  );
  assert.match(both.redatedLines[0], /payment_id 20261211-0001 与删掉的 payment_id 20261210-0001 的当天序号相同、制单日期不同/);

  // 只改日期：按内容认回原始行 11。
  const dateOnly = diffLinkRows(current, [link('0001', { statementNumber: 'ST-a', batchDate: DAY2 }), b]);
  assert.deepEqual([dateOnly.redated, dateOnly.added.map((row) => row.rawRowId)], [[], [11]]);
  // 只改审批人：同号修改，来源保留。
  const fieldOnly = diffLinkRows(current, [link('0001', { statementNumber: 'ST-a', approvedBy: 'Fixer' }), b]);
  assert.deepEqual([fieldOnly.redated, fieldOnly.modified.map((item) => item.after.rawRowId)], [[], [11]]);
  // 删掉一笔、另加一行 当天序号 不同的手工行：不拦。
  const other = diffLinkRows(current, [link('0009', { statementNumber: 'ST-new', batchDate: DAY2 }), b]);
  assert.deepEqual([other.redated, other.added.map((row) => row.rawRowId), other.removed.map((row) => row.id)], [[], [null], [1]]);
  // 被删的那一行本来就没有来源（手工行）：同号换日期也不拦。
  const manualCurrent = [owned(1, '0001', 'a', null, {}), owned(2, '0002', 'b', 12)];
  const manual = diffLinkRows(manualCurrent, [link('0001', { statementNumber: 'ST-a', batchDate: DAY2, approvedBy: 'Fixer' }), b]);
  assert.deepEqual(manual.redated, []);
  // 被删那一行的来源被另一行（改号后内容相同）接走：不拦。
  const takenOver = diffLinkRows(current, [
    link('0003', { statementNumber: 'ST-a' }),
    link('0001', { statementNumber: 'ST-x', batchDate: DAY2 }),
    b
  ]);
  assert.deepEqual([takenOver.redated, takenOver.added.map((row) => [row.batchNo, row.rawRowId])], [[], [['0003', 11], ['0001', null]]]);
});

// PR #280 审查：两天各有一行 0001，互换 Ref 里的日期、同时改其中一行的业务列。两个号码都还在文件里，两行都算修改、
//   没有新增和删除；改了业务列的那一行按内容、按号码都认不回来（它占着的号码原来那一行的来源被另一行按内容接走了）。
test('两天的同号行互换制单日期、又改了其中一行的业务列：同样整份拒绝；只互换日期照常', () => {
  const DAY2 = '20261211';
  const current = [owned(1, '0001', 'a', 11), owned(2, '0001', 'c', 13, { batchDate: DAY2 })];
  const swapped = diffLinkRows(current, [
    link('0001', { statementNumber: 'ST-c' }),
    link('0001', { statementNumber: 'ST-a', batchDate: DAY2, payableInr: '2000', usd: '25' })
  ]);
  assert.deepEqual([swapped.conflicts, swapped.added, swapped.removed], [[], [], []]);
  assert.deepEqual(swapped.modified.map((item) => [paymentKey('0001', item.after.batchDate), item.after.rawRowId]),
    [[paymentKey('0001'), 13], [paymentKey('0001', DAY2), null]]);
  assert.deepEqual(swapped.redated.map(({ row, lost, replaced }) => [paymentKey(row.batchNo, row.batchDate), lost.map((item) => item.id), replaced.map((item) => item.id)]),
    [[paymentKey('0001', DAY2), [1], [1]]]);
  assert.match(swapped.redatedLines[0], /payment_id 20261211-0001 与换了内容的 payment_id 20261210-0001 的当天序号相同、制单日期不同/);

  // 只互换日期：两行都按内容认回各自的原始行。
  const dateOnly = diffLinkRows(current, [
    link('0001', { statementNumber: 'ST-c' }),
    link('0001', { statementNumber: 'ST-a', batchDate: DAY2 })
  ]);
  assert.deepEqual([dateOnly.redated, dateOnly.modified.map((item) => item.after.rawRowId)], [[], [13, 11]]);
  // 没动的手工行不算：删掉一笔有来源的行，同号另一天原样留着的手工行不拦。
  const manualKept = diffLinkRows([owned(1, '0001', 'a', 11), owned(2, '0001', 'm', null, { batchDate: DAY2 })], [
    link('0001', { statementNumber: 'ST-m', batchDate: DAY2 })
  ]);
  assert.deepEqual([manualKept.redated, manualKept.removed.map((row) => row.id)], [[], [1]]);
});

test('旧格式（六位流水号、八位 Ref）的行改了 Ref 日期又改业务列：同样整份拒绝', () => {
  const current = [owned(1, '000123', 'a', 11, { batchDate: '20261101', ref: '20261101' })];
  const moved = diffLinkRows(current, [link('000123', { statementNumber: 'ST-a', batchDate: '20261102', ref: '20261102', approvedBy: 'Fixer' })]);
  assert.deepEqual(moved.redated.map(({ lost }) => lost.map((item) => item.id)), [[1]]);
  const dateOnly = diffLinkRows(current, [link('000123', { statementNumber: 'ST-a', batchDate: '20261102', ref: '20261102' })]);
  assert.deepEqual([dateOnly.redated, dateOnly.added.map((row) => row.rawRowId)], [[], [11]]);
});

// v3.2.33：「Batch #」列改为文件后 6 位后，当天序号只在 Ref 里有一份，改错了读文件时核对不出来。业务列也改过时认不出原来那一笔，
//   照收会让它变成没有来源的手工行、之后重新制单给同一笔再编一个号；同一天同一文件里出现这种情形时整份拒绝。
const renumberedOf = (diff) => diff.renumbered.map(({ row, lost }) => [paymentKey(row.batchNo, row.batchDate), lost]);
const amended = { payableInr: '2000', usd: '25' };

test('改了当天序号又改了业务列：认不出原来那一笔时整份拒绝；只改序号、只改业务列照常', () => {
  const current = [owned(1, '0001', 'a', 11), owned(2, '0002', 'b', 12), owned(3, '0003', 'c', 13)];
  const [a, c] = [link('0001', { statementNumber: 'ST-a' }), link('0003', { statementNumber: 'ST-c' })];

  const both = diffLinkRows(current, [a, { rowNumber: 3, ...link('0020', { statementNumber: 'ST-b', ...amended }) }, c]);
  assert.deepEqual([both.conflicts, both.redated], [[], []]);
  assert.deepEqual(renumberedOf(both), [[paymentKey('0020'), [paymentKey('0002')]]]);
  assert.equal(both.renumberedLines[0], '第 3 行 payment_id 20261210-0020 的 Amazon SellerID、StatementNumber、ShipmentNumber 与现有关联表的 payment_id 20261210-0002 相同，其他业务列却不同，无法确定是不是那一笔');
  // 标识列也改过：看不出是哪一笔，仍按同一天同一文件有来源丢了拒绝。
  const unknown = diffLinkRows(current, [a, { rowNumber: 3, ...link('0020', { statementNumber: 'ST-x', ...amended }) }, c]);
  assert.deepEqual(renumberedOf(unknown), [[paymentKey('0020'), [paymentKey('0002')]]]);
  assert.match(unknown.renumberedLines[0], /^第 3 行 payment_id 20261210-0020 认不出是现有关联表里的哪一行，.*原来的 payment_id 20261210-0002 在文件里找不到对应的行$/);

  const numberOnly = diffLinkRows(current, [a, link('0020', { statementNumber: 'ST-b' }), c]);
  assert.deepEqual([numberOnly.renumbered, numberOnly.added.map((row) => row.rawRowId)], [[], [12]]);
  const fieldOnly = diffLinkRows(current, [a, link('0002', { statementNumber: 'ST-b', ...amended }), c]);
  assert.deepEqual([fieldOnly.renumbered, fieldOnly.modified.map((item) => item.after.rawRowId)], [[], [12]]);
});

test('两行互换序号、又改了其中一行的业务列：没有新增和删除，同样整份拒绝；与手工行互换也一样；只互换序号照常', () => {
  const current = [owned(1, '0001', 'a', 11), owned(2, '0002', 'b', 12)];
  const swapped = diffLinkRows(current, [link('0001', { statementNumber: 'ST-b' }), link('0002', { statementNumber: 'ST-a', ...amended })]);
  assert.deepEqual([swapped.added, swapped.removed, swapped.conflicts], [[], [], []]);
  assert.deepEqual(renumberedOf(swapped), [[paymentKey('0002'), [paymentKey('0001')]]]);

  const withManual = diffLinkRows([owned(1, '0001', 'a', 11), manual(2, '0002', 'm')],
    [link('0001', { statementNumber: 'ST-m' }), link('0002', { statementNumber: 'ST-a', ...amended })]);
  assert.deepEqual(renumberedOf(withManual), [[paymentKey('0002'), [paymentKey('0001')]]]);

  const numberOnly = diffLinkRows(current, [link('0001', { statementNumber: 'ST-b' }), link('0002', { statementNumber: 'ST-a' })]);
  assert.deepEqual([numberOnly.renumbered, numberOnly.modified.map((item) => item.after.rawRowId)], [[], [12, 11]]);
});

test('删掉一笔、另加一笔：同一天同一文件的拒绝，另一个文件、另一天的照常；只删、只加和原位置上的手工行改业务列不拦', () => {
  const current = [owned(1, '0001', 'a', 11), owned(2, '0002', 'b', 12), manual(3, '0003', 'm')];
  const [a, b, m] = [link('0001', { statementNumber: 'ST-a' }), link('0002', { statementNumber: 'ST-b' }), link('0003', { statementNumber: 'ST-m' })];
  const added = (overrides = {}) => link('0009', { statementNumber: 'ST-new', ...overrides });
  const refOf = (suffix, batchDate = LINK_DATE) => `${batchDate}0009-${suffix}`;

  assert.deepEqual(renumberedOf(diffLinkRows(current, [a, m, added()])), [[paymentKey('0009'), [paymentKey('0002')]]]);
  // 同一个文件：Ref 后 6 位或 File Name 有一处相同就算。
  assert.equal(diffLinkRows(current, [a, m, added({ fileName: 'PS-改名.csv' })]).renumbered.length, 1);
  assert.equal(diffLinkRows(current, [a, m, added({ ref: refOf('200002') })]).renumbered.length, 1);
  assert.deepEqual(diffLinkRows(current, [a, m, added({ fileName: 'PS-200002.csv', ref: refOf('200002') })]).renumbered, []);
  assert.deepEqual(diffLinkRows(current, [a, m, added({ batchDate: '20261211' })]).renumbered, []);

  assert.deepEqual(diffLinkRows(current, [a, m]).renumbered, []);
  assert.deepEqual(diffLinkRows(current, [a, b, m, added()]).renumbered, []);
  // 手工行没换号、只更正业务列，同时删掉 b：手工行还是那一行。
  assert.deepEqual(diffLinkRows(current, [a, link('0003', { statementNumber: 'ST-m', ...amended })]).renumbered, []);
  // 丢的是手工行：它没有原始行，重新制单不会再编号。
  assert.deepEqual(diffLinkRows(current, [a, b, added()]).renumbered, []);
});

// 几行的号码互相换过、业务列又都改过：每一行的号码上都还有原来的行，按号码兜底会把来源错挂给别的付款（提交后 Codex 审查 P1）。
//   卖家 ID、StatementNumber、ShipmentNumber 指着另一条没被认走的来源时整份拒绝，提示里说明它对应哪一个 payment_id。
const fixer = { approvedBy: 'Fixer' };

test('号码互换或顺次挪动、业务列又都改过：标识列指着另一行，整份拒绝，不按号码沿用别的行的来源', () => {
  const current = [owned(1, '0001', 'a', 11), owned(2, '0002', 'b', 12), owned(3, '0003', 'c', 13)];
  const key = (batchNo, name, overrides = fixer) => link(batchNo, { statementNumber: `ST-${name}`, ...overrides });

  const swapped = diffLinkRows(current, [{ rowNumber: 2, ...key('0001', 'b') }, { rowNumber: 3, ...key('0002', 'a') }, key('0003', 'c', {})]);
  assert.deepEqual([swapped.added, swapped.removed, swapped.conflicts, swapped.redated], [[], [], [], []]);
  assert.deepEqual(renumberedOf(swapped), [[paymentKey('0001'), [paymentKey('0002')]], [paymentKey('0002'), [paymentKey('0001')]]]);
  assert.equal(swapped.renumberedLines[0], '第 2 行 payment_id 20261210-0001 的 Amazon SellerID、StatementNumber、ShipmentNumber 与现有关联表的 payment_id 20261210-0002 相同，其他业务列却不同，无法确定是不是那一笔');

  // 删掉首行，其余顺次重新排号，再批量改审批人。
  const shifted = diffLinkRows(current, [key('0001', 'b'), key('0002', 'c')]);
  assert.deepEqual(renumberedOf(shifted), [[paymentKey('0001'), [paymentKey('0002')]], [paymentKey('0002'), [paymentKey('0003')]]]);
  // 占了被删那一行的号。
  const occupied = diffLinkRows(current, [key('0001', 'a', {}), key('0003', 'b', amended)]);
  assert.deepEqual(renumberedOf(occupied), [[paymentKey('0003'), [paymentKey('0002')]]]);
  // 占了手工行的号。
  const overManual = diffLinkRows([owned(1, '0001', 'a', 11), manual(2, '0002', 'm')], [key('0002', 'a')]);
  assert.deepEqual(renumberedOf(overManual), [[paymentKey('0002'), [paymentKey('0001')]]]);
});

test('日期与序号一起改、业务列也改过：不限同一天、同一文件，同样整份拒绝', () => {
  const DAY2 = '20261211';
  const current = [owned(1, '0001', 'a', 11), owned(2, '0002', 'b', 12), owned(3, '0001', 'c', 13, { batchDate: DAY2, fileName: 'PS-200002.csv', ref: `${DAY2}0001-200002` })];
  const keep = [link('0001', { statementNumber: 'ST-a' }), link('0001', { statementNumber: 'ST-c', batchDate: DAY2, fileName: 'PS-200002.csv', ref: `${DAY2}0001-200002` })];
  const moved = diffLinkRows(current, [...keep, link('0020', { statementNumber: 'ST-b', batchDate: DAY2, ...amended })]);
  assert.deepEqual([moved.redated, renumberedOf(moved)], [[], [[paymentKey('0020', DAY2), [paymentKey('0002')]]]]);

  // 两天的同号行互换日期、两行的业务列都改过：原来的判断只看得到其中一行没来源的情形。
  const crossed = diffLinkRows([owned(1, '0001', 'a', 11), owned(3, '0001', 'c', 13, { batchDate: DAY2 })], [
    link('0001', { statementNumber: 'ST-c', ...fixer }), link('0001', { statementNumber: 'ST-a', batchDate: DAY2, ...fixer })
  ]);
  assert.deepEqual(
    [crossed.redated.map(({ row, lost, replaced }) => [paymentKey(row.batchNo, row.batchDate), lost.map((item) => item.id), replaced.length]), crossed.renumbered],
    [[[paymentKey('0001'), [3], 1], [paymentKey('0001', DAY2), [1], 1]], []]
  );
});

test('标识列都相同的几行（同一张 Statement 的几笔）再看 INR；原位更正照常', () => {
  const same = { statementNumber: 'ST-same' };
  const current = [owned(1, '0001', 'same', 11, { payableInr: '100' }), owned(2, '0002', 'same', 12, { payableInr: '200' })];
  const swapped = diffLinkRows(current, [link('0001', { ...same, payableInr: '200', ...fixer }), link('0002', { ...same, payableInr: '100', ...fixer })]);
  assert.deepEqual(renumberedOf(swapped), [[paymentKey('0001'), [paymentKey('0002')]], [paymentKey('0002'), [paymentKey('0001')]]]);
  for (const changes of [[{ payableInr: '100', ...fixer }, { payableInr: '200', ...fixer }], [{ payableInr: '150' }, { payableInr: '250' }]]) {
    const inPlace = diffLinkRows(current, [link('0001', { ...same, ...changes[0] }), link('0002', { ...same, ...changes[1] })]);
    assert.deepEqual([inPlace.renumbered, inPlace.modified.map((item) => item.after.rawRowId)], [[], [11, 12]]);
  }
});

test('导回较早导出的文件又改过业务列：标识列指着之前删掉的那一笔，不把现在占着这个号的行的来源给它', () => {
  // b 从关联表删掉后，0002 给了 c；导回的旧文件里 0002 还是 b，审批人改过。
  const current = [owned(1, '0001', 'a', 11), owned(2, '0002', 'c', 13)];
  const sources = [detached(12, 'b', { ...link('0002', { statementNumber: 'ST-b' }), runId: 2 })];
  const restored = diffLinkRows(current, [link('0001', { statementNumber: 'ST-a' }), link('0002', { statementNumber: 'ST-b', ...fixer })], sources);
  assert.deepEqual(renumberedOf(restored), [[paymentKey('0002'), [paymentKey('0002')]]]);
  assert.match(restored.renumberedLines[0], /与之前从关联表删掉的 payment_id 20261210-0002 相同，其他业务列却不同/);
  // 只恢复、不改业务列：照旧按内容认回去。
  const plainRestore = diffLinkRows(current, [link('0001', { statementNumber: 'ST-a' }), link('0002', { statementNumber: 'ST-b' })], sources);
  assert.deepEqual([plainRestore.renumbered, plainRestore.modified.map((item) => item.after.rawRowId)], [[], [12]]);

  // 离开关联表时的标识列与原始表里不同（更正过）：按离开时的写法也对得上。
  const correctedSource = [detached(12, 'b', { ...link('0002', { statementNumber: 'ST-b2' }), runId: 2 })];
  assert.deepEqual(renumberedOf(diffLinkRows(current, [link('0001', { statementNumber: 'ST-a' }), link('0002', { statementNumber: 'ST-b2', ...fixer })], correctedSource)), [[paymentKey('0002'), [paymentKey('0002')]]]);
  // b 已经按内容另外认回来了：0002 改成与它相同的标识列，是 c 自己的更正。
  const alreadyBack = diffLinkRows(current, [link('0001', { statementNumber: 'ST-a' }), link('0002', { statementNumber: 'ST-b', ...fixer }), link('0009', { statementNumber: 'ST-b' })], sources);
  assert.deepEqual([alreadyBack.renumbered, alreadyBack.modified.map((item) => item.after.rawRowId), alreadyBack.added.map((row) => row.rawRowId)], [[], [13], [12]]);

  // 现在的标识列更正过：按更正前的写法也认得出它指着谁；在自己原来的号码上不算。
  const corrected = [owned(1, '0001', 'a', 11), owned(2, '0002', 'b-fixed', 12)];
  const writings = [{ rawRowId: 12, ...link('0002', { statementNumber: 'ST-b' }) }];
  const viaFormer = diffLinkRows(corrected, [link('0001', { statementNumber: 'ST-b', ...fixer }), link('0002', { statementNumber: 'ST-a', ...fixer })], [], writings);
  assert.deepEqual(renumberedOf(viaFormer), [[paymentKey('0001'), [paymentKey('0002')]], [paymentKey('0002'), [paymentKey('0001')]]]);
  const atHome = diffLinkRows(corrected, [link('0001', { statementNumber: 'ST-a' }), link('0002', { statementNumber: 'ST-b', ...fixer })], [], writings);
  assert.deepEqual([atHome.renumbered, atHome.modified.map((item) => item.after.rawRowId)], [[], [12]]);
});

test('一笔拆成两行：原位的一行改了金额、另加一行标识列相同的，照常放行；新加的一行没有来源', () => {
  const current = [owned(1, '0001', 'a', 11), owned(2, '0002', 'b', 12, { payableInr: '200' })];
  const split = diffLinkRows(current, [
    link('0001', { statementNumber: 'ST-a' }),
    link('0002', { statementNumber: 'ST-b', payableInr: '120' }),
    link('0009', { statementNumber: 'ST-b', payableInr: '80' })
  ]);
  assert.deepEqual(split.renumbered, []);
  assert.deepEqual([split.modified.map((item) => item.after.rawRowId), split.added.map((row) => row.rawRowId)], [[12], [null]]);
  // 原位的一行没动、或只改了审批人：同一张 Statement 另加一笔同样照常。
  for (const overrides of [{}, fixer]) {
    const extra = diffLinkRows(current, [
      link('0001', { statementNumber: 'ST-a' }),
      link('0002', { statementNumber: 'ST-b', payableInr: '200', ...overrides }),
      link('0009', { statementNumber: 'ST-b', payableInr: '80' })
    ]);
    assert.deepEqual([extra.renumbered, extra.added.map((row) => row.rawRowId)], [[], [null]]);
  }
});

// release/v3.2.33 审查第 2 轮（资金红线）。下面几项的文件都正序、倒序各跑一遍：结论与来源不随行的先后变。
//   refused 为 [[文件行的序号, [指着的序号]]]，rawRows 为新增与改过的行 [[序号, 原始行]]。
const bothOrders = (current, incoming, sources = [], writings = []) => {
  const [result, reversed] = [incoming, [...incoming].reverse()].map((rows) => {
    const diff = diffLinkRows(current, rows, sources, writings);
    assert.deepEqual([diff.conflicts, diff.redated, diff.crossDate], [[], [], []]);
    return {
      refused: diff.renumbered.map(({ row, lost }) => [row.batchNo, lost.map((paymentId) => paymentId.slice(-4))]).sort(),
      rawRows: [...diff.modified.map((item) => item.after), ...diff.added].map((row) => [row.batchNo, row.rawRowId]).sort()
    };
  });
  assert.deepEqual(reversed, result);
  return result;
};
const accepted = (...rawRows) => ({ refused: [], rawRows });
// 同一张 Statement 的几笔：标识列都相同，只有 INR 与审批人不同。
const inr = (payableInr, overrides = {}) => ({ payableInr, ...overrides });
const same = (batchNo, payableInr, overrides = {}) => at(batchNo, 's', inr(payableInr, overrides));
const ownedSame = (id, batchNo, rawRowId, payableInr, overrides = {}) => owned(id, batchNo, 's', rawRowId, inr(payableInr, overrides));
const goneSame = (rawRowId, batchNo, payableInr, overrides = {}) => {
  const row = same(batchNo, payableInr, overrides);
  return { ...detached(rawRowId, 's', { ...row, runId: 2 }), payableInr, approvedBy: row.approvedBy };
};

test('同一张 Statement 的两笔互换序号又改审批人：以前用过的金额不能抢先占住来源', () => {
  const current = [ownedSame(1, '0001', 11, '100'), ownedSame(2, '0002', 12, '200')];
  const swapped = [same('0001', '200', fixer), same('0002', '100', fixer)];
  // 11 以前是 200、审批人 Fixer，12 以前是 300：0001 的内容与 11 的旧内容完全相同，有没有这些旧痕结论都一样。
  const writings = [former(11, 's', inr('200', fixer)), former(12, 's', inr('300'))];
  assert.deepEqual(bothOrders(current, swapped, [], writings).refused, [['0001', ['0002']], ['0002', ['0001']]]);
  assert.deepEqual(bothOrders(current, swapped).refused, [['0001', ['0002']], ['0002', ['0001']]]);
  // 另一笔在自己的号上没变：0001 就是写回自己以前的金额。
  assert.deepEqual(bothOrders(current, [swapped[0], same('0002', '200')], [], writings), accepted(['0001', 11]));
});

test('已经删掉的一笔以前误改过：拆分另一笔时，新加的一行不凭误改的旧痕挂到它身上', () => {
  const current = [owned(1, '0001', 'a', 11, inr('100'))];
  // 12（ST-b）误改成过 ST-a、30，更正回来之后从关联表删掉了。
  const gone = [detached(12, 'b', { ...at('0002', 'b'), runId: 2 })];
  const writings = [former(12, 'a', inr('30'))];
  const extra = at('0003', 'a', inr('30'));
  for (const traces of [writings, []]) {
    assert.deepEqual(bothOrders(current, [at('0001', 'a', inr('70')), extra], gone, traces), accepted(['0001', 11], ['0003', null]));
    assert.deepEqual(bothOrders(current, [at('0001', 'a', inr('100')), extra], gone, traces), accepted(['0003', null]));
  }
  // 0001 不见了时说不清：也可能是 11 换了号又改了金额。
  assert.deepEqual(bothOrders(current, [extra], gone, writings).refused, [['0003', ['0001']]]);
  // 现在没有别的付款是这个标识列：照旧按内容认回去（导回误改期间导出的文件）。
  assert.deepEqual(bothOrders([owned(3, '0005', 'c', 13)], [at('0005', 'c'), extra], gone, writings), accepted(['0003', 12]));
});

test('原位的标识列改成了别的付款现在的：INR 也改了、或那一笔的 INR 同时也改了，整份拒绝；只改标识列照常', () => {
  const current = [owned(1, '0001', 'a', 11, inr('100')), owned(2, '0002', 'b', 12, inr('200'))];
  const b = at('0002', 'b', inr('200'));
  // 也可能是删掉 a，把 b 拆出来的一行放到了 0001 上。
  for (const incoming of [
    [at('0001', 'b', inr('50')), b],
    [at('0001', 'b', inr('50')), at('0002', 'b', inr('150'))],
    [at('0001', 'b', inr('100')), at('0002', 'b', inr('100'))]
  ]) assert.deepEqual(bothOrders(current, incoming).refused, [['0001', ['0002']]]);
  // 另一笔是之前删掉的也一样。
  assert.deepEqual(bothOrders([current[0]], [at('0001', 'b', inr('50'))], [detached(12, 'b', { ...b, runId: 2 })]).refused, [['0001', ['0002']]]);
  assert.deepEqual(bothOrders(current, [at('0001', 'b', inr('100', fixer)), b]), accepted(['0001', 11]));
  // 这个标识列与 INR 以前就在 0001 上出现过：是写回旧内容。
  assert.deepEqual(bothOrders(current, [at('0001', 'b', inr('50', fixer)), b], [], [former(11, 'b', inr('50'))]), accepted(['0001', 11]));
});

// release/v3.2.33 审查第 3 轮（资金红线）：b 以前由 70 更正为 100。删掉 a，把 b 拆成 30 与 70——30 放到 0001 上、金额恰好与 a 相同，
//   70 留在原位、恰好是 b 以前的金额。
test('原位的标识列改成了别的付款现在的，那一笔的 INR 写回以前用过的金额：也算同时改了，整份拒绝', () => {
  const a = owned(1, '0001', 'a', 11, inr('30'));
  const b = owned(2, '0002', 'b', 12, inr('100'));
  const writings = [former(12, 'b', inr('70'))];
  const part = at('0001', 'b', inr('30'));
  // 留在原位的一行与以前的内容完全相同，或另外改过审批人；留在新号上也一样。
  for (const rest of [at('0002', 'b', inr('70')), at('0002', 'b', inr('70', fixer)), at('0003', 'b', inr('70'))]) {
    assert.deepEqual(bothOrders([a, b], [part, rest], [], writings).refused, [['0001', ['0002']]], `${rest.batchNo} ${rest.approvedBy}`);
  }
  // b 是之前删掉的，拆成两行加回来：70 是它更正前的金额，或原始表里的金额（离开关联表时是 100）。
  const gone = (raw) => [{ ...detached(12, 'b', { ...at('0002', 'b', inr('100')), runId: 2 }), payableInr: raw }];
  assert.deepEqual(bothOrders([a], [part, at('0003', 'b', inr('70'))], gone('100'), writings).refused, [['0001', ['0002']]]);
  assert.deepEqual(bothOrders([a], [part, at('0003', 'b', inr('70'))], gone('70')).refused, [['0001', ['0002']]]);
  // b 的金额没变（只改了审批人，或按删掉时的内容加回来）：0001 只改了标识列，照常按更正算。
  assert.deepEqual(bothOrders([a, b], [part, at('0002', 'b', inr('100', fixer))], [], writings), accepted(['0001', 11], ['0002', 12]));
  assert.deepEqual(bothOrders([a], [part, at('0003', 'b', inr('100'))], gone('70'), writings), accepted(['0001', 11], ['0003', 12]));
  // a 没动，b 写回以前的金额、另加一行：拆成两行，照常。
  assert.deepEqual(bothOrders([a, b], [at('0001', 'a', inr('30')), at('0002', 'b', inr('70')), at('0003', 'b', inr('30'))], [], writings), accepted(['0002', 12], ['0003', null]));
});

test('按内容认出来的行占着别的号，那个号上原来的行不见了：分不清是挪过来的还是原位改的，整份拒绝', () => {
  // 12 从 0002 删掉了。0001 写成 12 的内容：可能是 11 更正了金额，也可能是删掉 11、把 12 加回来。
  const one = [ownedSame(1, '0001', 11, '100')];
  assert.deepEqual(bothOrders(one, [same('0001', '200')], [goneSame(12, '0002', '200')]).refused, [['0001', ['0001']]]);
  // 12 就是从 0001 删掉的（原样加回来，如导回较早导出的文件），或 0001 上原来的不是同一张 Statement：照旧按内容认。
  assert.deepEqual(bothOrders(one, [same('0001', '200')], [goneSame(12, '0001', '200')]), accepted(['0001', 12]));
  assert.deepEqual(bothOrders([owned(1, '0001', 'a', 11)], [same('0001', '200')], [goneSame(12, '0002', '200')]), accepted(['0001', 12]));

  // a 的内容整行出现在 b 的号上，a 自己的号上还留着一行 a 的标识列，b 不见了：可能是 a 挪了号，也可能是 b 误填成 a 的内容。
  const current = [owned(1, '0001', 'a', 11, inr('100')), owned(2, '0002', 'b', 12, inr('200'))];
  const copied = [at('0001', 'a', inr('70')), at('0002', 'a', inr('100'))];
  assert.deepEqual(bothOrders(current, copied).refused, [['0002', ['0002']]]);
  // b 顺次后移了：是在 0001 插入一行。
  assert.deepEqual(bothOrders(current, [...copied, at('0003', 'b', inr('200'))]), accepted(['0001', null], ['0002', 11], ['0003', 12]));
  // 换成 a 以前的金额：占着 b 的号时拒绝（0001 因此也认不出，b 又不见了，一起列出来）；放在新号上是把 a 拆成两行，a 留在原位。
  const writings = [former(11, 'a', inr('30'))];
  assert.deepEqual(bothOrders(current, [copied[0], at('0002', 'a', inr('30'))], [], writings).refused, [['0001', ['0002']], ['0002', ['0001']]]);
  assert.deepEqual(bothOrders([current[0]], [copied[0], at('0009', 'a', inr('30'))], [], writings), accepted(['0001', 11], ['0009', null]));
});

test('加回之前删掉的一笔，同时同一张 Statement 的另一笔原位改了 INR：可能是拆出来的一行，整份拒绝', () => {
  const current = [ownedSame(1, '0001', 11, '300')];
  const gone = [goneSame(12, '0002', '100')];
  // 300 拆成 200 加 100，拆出来的一行碰巧与删掉的 12 完全相同。
  assert.deepEqual(bothOrders(current, [same('0001', '200'), same('0003', '100')], gone).refused, [['0003', ['0001']]]);
  // 另一笔写回的是它以前的金额，同样可能是拆分（backlog B334 第 1 条）。
  assert.deepEqual(bothOrders(current, [same('0001', '250'), same('0003', '100')], gone, [former(11, 's', inr('250'))]).refused, [['0003', ['0001']]]);
  // 按删掉时的号码原样加回来，或另一笔的 INR 没变：照旧。
  assert.deepEqual(bothOrders(current, [same('0001', '200'), same('0002', '100')], gone), accepted(['0001', 11], ['0002', 12]));
  assert.deepEqual(bothOrders(current, [same('0001', '300', fixer), same('0003', '100')], gone), accepted(['0001', 11], ['0003', 12]));
});

// release/v3.2.33 审查第 4 轮（资金红线）：a 曾误改成 b 的内容（30），改回来时 b 由 70 更正为 100。之后删掉 a、把 b 拆成 30 与 70：
//   0001 的内容只是 a 误改过的旧痕，b 留在原位的 70 又是它以前的金额，两行都能对上旧痕，原先照收，0001 仍挂在 a 的来源上。
test('一笔写回误改过的旧内容，别的付款现在就是这个标识列、INR 又在这次改了（含写回以前的金额）：整份拒绝', () => {
  const current = [owned(1, '0001', 'a', 11, inr('30')), owned(2, '0002', 'b', 12, inr('100'))];
  const writings = [former(11, 'a', inr('30')), former(11, 'b', inr('30')), former(12, 'b', inr('70')), former(12, 'b', inr('100'))];
  for (const rest of [at('0002', 'b', inr('70')), at('0002', 'b', inr('70', fixer)), at('0002', 'b', inr('60'))]) {
    assert.deepEqual(bothOrders(current, [at('0001', 'b', inr('30')), rest], [], writings).refused, [['0001', ['0002']]], `${rest.payableInr} ${rest.approvedBy}`);
  }
  // b 的金额没变：照旧按 a 以前的内容认（导回误改期间导出的文件）。
  assert.deepEqual(bothOrders(current, [at('0001', 'b', inr('30')), at('0002', 'b', inr('100'))], [], writings), accepted(['0001', 11]));
});

// release/v3.2.33 审查第 4 轮（资金红线）：12 原始表里是 30，更正成 50 之后从 0002 删掉。把 0001 的 100 拆成 70 与 30、30 放在 0002 上：
//   与原始表里的写法相同，却不是删掉时的内容，原先按原样加回照收，之后删除 12 的原始表会带走这 30。
test('加回删掉的一笔只有号码与删掉时的内容都相同才算原样加回；只与原始表里的写法相同、另一笔又改了 INR 时整份拒绝', () => {
  const current = [ownedSame(1, '0001', 11, '100')];
  const snapshot = same('0002', '50');
  const gone = [{ ...detached(12, 's', { ...snapshot, runId: 2 }), payableInr: '30', approvedBy: snapshot.approvedBy }];
  for (const writings of [[former(12, 's', inr('30')), former(12, 's', inr('50'))], []]) {
    assert.deepEqual(bothOrders(current, [same('0001', '70'), same('0002', '30')], gone, writings).refused, [['0002', ['0001']]]);
    assert.deepEqual(bothOrders(current, [same('0001', '70'), same('0002', '50')], gone, writings), accepted(['0001', 11], ['0002', 12]));
  }
});

// backlog B334 第 1 条（release/v3.2.33 审查第 5 轮，资金红线）：同一张 Statement 的两笔，11 由 5600 更正为 8000；12 由 2400 更正为 4000 后
//   从 0002 删掉。再把 11 拆成 5600 与 2400：一行写回 11 以前的金额，一行与 12 的内容相同，原先照收，2400 挂到 12 的来源上。
const splitFirst = () => ownedSame(1, '0001', 11, '8000');
const splitSecondGone = () => [{ ...goneSame(12, '0002', '4000'), payableInr: '2400' }];
const splitWritings = [former(11, 's', inr('5600')), former(12, 's', inr('2400')), former(12, 's', inr('4000'))];

test('把一笔拆到删掉的另一笔上、另一行写回以前的金额：也算改了 INR，整份拒绝，拆出来的行放在哪个号上都一样', () => {
  for (const [name, rows, refused] of [
    ['拆出来的一行在 12 的号上', [same('0001', '5600'), same('0002', '2400')], [['0002', ['0001']]]],
    ['拆出来的一行在新号上', [same('0001', '5600'), same('0003', '2400')], [['0003', ['0001']]]],
    ['金额与 12 删掉时的相同、号码不同', [same('0001', '5600'), same('0003', '4000')], [['0003', ['0001']]]],
    ['两行的号码反过来', [same('0001', '2400'), same('0002', '5600')], [['0001', ['0001']], ['0002', ['0002']]]]
  ]) assert.deepEqual(bothOrders([splitFirst()], rows, splitSecondGone(), splitWritings).refused, refused, name);

  // 12 是在同一份文件里删掉的，拆出来的一行在新号上。
  const both = [splitFirst(), ownedSame(2, '0002', 12, '4000')];
  assert.deepEqual(bothOrders(both, [same('0001', '5600'), same('0003', '2400')], [], splitWritings.slice(0, 2)).refused, [['0003', ['0001']]]);
  // 两笔都已经删掉，把 11 拆开加回来；两笔都不在关联表里，提示里不说成“现在的”。
  const gone = [{ ...goneSame(11, '0001', '8000'), payableInr: '5600' }, ...splitSecondGone()];
  const rows = [same('0001', '5600'), same('0002', '2400')];
  const writings = [...splitWritings, former(11, 's', inr('8000'))];
  assert.deepEqual(bothOrders([], rows, gone, writings).refused, [['0001', ['0002']], ['0002', ['0001']]]);
  assert.match(diffLinkRows([], rows, gone, writings).renumberedLines[0], /又与之前从关联表删掉的 payment_id 20261210-0002 相同，无法确定是哪一笔$/);
});

test('加回之前删掉的一笔：标识列写回更早的，INR 与删掉时的相同也算改过，同一张 Statement 的另一笔原样加回从严拒绝（分两次导入可以加回）', () => {
  // 11 原始表里是 s、100，更正成 s、200，再改成 t、200 之后从 0001 删掉；12 一直是 s、300，改过审批人之后从 0002 删掉。
  const gone = [
    { ...detached(11, 's', { ...at('0001', 't', inr('200')), runId: 2 }), payableInr: '100' },
    { ...goneSame(12, '0002', '300', fixer), approvedBy: 'Tester' }
  ];
  const writings = [former(11, 's', inr('100')), former(11, 's', inr('200')), former(11, 't', inr('200')), former(12, 's', inr('300')), former(12, 's', inr('300', fixer))];
  assert.deepEqual(bothOrders([], [same('0001', '200'), same('0002', '300')], gone, writings).refused, [['0002', ['0001']]]);
  assert.deepEqual(bothOrders([], [same('0001', '200')], gone, writings), accepted(['0001', 11]));
});

test('删掉的一笔拆成两行、标识列写回更早的，拆出来的一行放到另一笔的号上：金额与删掉时相同也拒绝，不沿用另一笔的来源', () => {
  // 0001 原来是 s、8000，更正成 s、5600，再改成 t、5600 之后删掉；0002 一直是 y、2400，文件里改成了 s、2400。
  const gone = [{ ...detached(11, 's', { ...at('0001', 't', inr('5600')), runId: 2 }), payableInr: '8000' }];
  const current = [owned(2, '0002', 'y', 12, inr('2400'))];
  const writings = [former(11, 's', inr('8000')), former(11, 's', inr('5600')), former(11, 't', inr('5600')), former(12, 'y', inr('2400'))];
  assert.deepEqual(bothOrders(current, [at('0001', 's', inr('5600')), at('0002', 's', inr('2400'))], gone, writings).refused, [['0002', ['0001']]]);
});

test('同一张 Statement 有很多笔改了 INR：提示里列出别的付款，不把这一行自己认的那一笔也列进去', () => {
  const number = (index) => String(index + 1).padStart(4, '0');
  const indexes = Array.from({ length: 21 }, (_item, index) => index);
  const before = (index) => String(2000 + index * 100);
  const after = (index) => String(5000 + index * 100);
  const current = indexes.slice(1).map((index) => ownedSame(index, number(index), 11 + index, after(index)));
  const gone = [{ ...goneSame(11, '0001', after(0)), payableInr: before(0) }];
  const writings = indexes.map((index) => former(11 + index, 's', inr(before(index))));
  const diff = diffLinkRows(current, indexes.map((index) => same(number(index), before(index))), gone, writings);
  const line = diff.renumberedLines.find((text) => text.startsWith('payment_id 20261210-0001 '));
  assert.match(line, /^payment_id 20261210-0001 的 7 个业务列与之前从关联表删掉的行 payment_id 20261210-0001 相同/);
  const others = line.slice(line.indexOf('又与'));
  assert.ok(others.includes('20261210-0002') && others.includes('20261210-0021'), others);
  assert.ok(!others.includes('20261210-0001'), others);
});

test('没有删掉过付款、另一行与原位那一笔更正前的内容相同：提示写的是现有的那一笔，不说成之前删掉的', () => {
  // 0001 由 A、30 更正成 A、100；文件里 0001 又改成 70，0002（原来是 B、200）写成了 A、30。
  const current = [owned(1, '0001', 'a', 11, inr('100')), owned(2, '0002', 'b', 12, inr('200'))];
  const writings = [former(11, 'a', inr('30')), former(11, 'a', inr('100')), former(12, 'b', inr('200'))];
  const diff = diffLinkRows(current, [at('0001', 'a', inr('70')), at('0002', 'a', inr('30'))], [], writings);
  const line = diff.renumberedLines.find((text) => text.startsWith('payment_id 20261210-0002 '));
  assert.match(line, /又与 payment_id 20261210-0001 现在的相同，无法确定是哪一笔$/);
  assert.doesNotMatch(diff.renumberedLines.join('\n'), /之前从关联表删掉/);
});

test('同一张 Statement 的上万笔都删掉后按更正前的金额整批加回：提示不随笔数成平方变慢', () => {
  const number = (index) => String(index + 1).padStart(4, '0');
  const build = (count) => {
    const dateOf = (index) => (index < 8000 ? LINK_DATE : '20261211');
    const indexes = Array.from({ length: count }, (_item, index) => index);
    const row = (index, amount) => link(number(index % 8000), { statementNumber: 'ST-s', batchDate: dateOf(index), ...inr(String(amount)) });
    const gone = indexes.map((index) => ({ ...detached(index + 1, 's', { ...row(index, 100000 + index), runId: 2 }), payableInr: String(1000 + index) }));
    const writings = indexes.flatMap((index) => [former(index + 1, 's', inr(String(1000 + index))), former(index + 1, 's', inr(String(100000 + index)))]);
    return [indexes.map((index) => row(index, 1000 + index)), gone, writings];
  };
  const elapsed = (count) => {
    const [incoming, gone, writings] = build(count);
    const started = process.hrtime.bigint();
    const diff = diffLinkRows([], incoming, gone, writings);
    const milliseconds = Number(process.hrtime.bigint() - started) / 1e6;
    assert.equal(diff.renumbered.length, count);
    assert.ok(diff.renumbered.every((item) => item.lost === diff.renumbered[0].lost));
    assert.match(diff.renumberedLines[0], new RegExp(`等 ${count - 1} 个 相同，无法确定是哪一笔$`));
    assert.ok(!diff.renumberedLines[0].slice(diff.renumberedLines[0].indexOf('又与')).includes(`${LINK_DATE}-0001`));
    return milliseconds;
  };
  elapsed(2000);
  const [small, large] = [elapsed(4000), elapsed(16000)];
  assert.ok(large < Math.max(small, 20) * 12, `4000 笔 ${small.toFixed(0)} ms，16000 笔 ${large.toFixed(0)} ms`);
});

test('同一张 Statement 的正常操作照收：只写回以前的金额、原样加回删掉的一笔、只更正金额、只改序号', () => {
  const [first, second] = [splitFirst(), ownedSame(2, '0002', 12, '4000')];
  const gone = splitSecondGone();
  const now = splitWritings.slice(0, 2);
  // 12 已经删掉。
  assert.deepEqual(bothOrders([first], [same('0001', '5600')], gone, splitWritings), accepted(['0001', 11]));
  assert.deepEqual(bothOrders([first], [same('0005', '5600')], gone, splitWritings), accepted(['0005', 11]));
  assert.deepEqual(bothOrders([first], [same('0001', '8000'), same('0002', '4000')], gone, splitWritings), accepted(['0002', 12]));
  assert.deepEqual(bothOrders([first], [same('0001', '5600'), same('0002', '4000')], gone, splitWritings), accepted(['0001', 11], ['0002', 12]));
  // 11 的金额没变（没改，或只改了审批人）：按 12 原始表里的内容加回来，还是 12。
  for (const overrides of [{}, fixer]) {
    const restored = bothOrders([first], [same('0001', '8000', overrides), same('0002', '2400')], gone, splitWritings);
    assert.deepEqual([restored.refused, restored.rawRows.filter(([batchNo]) => batchNo === '0002')], [[], [['0002', 12]]]);
  }
  // 两笔都在：都在原位写回以前的金额，都在原位更正成没见过的金额，一笔写回、另一笔只改序号，两笔都只改序号。
  assert.deepEqual(bothOrders([first, second], [same('0001', '5600'), same('0002', '2400')], [], now), accepted(['0001', 11], ['0002', 12]));
  assert.deepEqual(bothOrders([first, second], [same('0001', '5700'), same('0002', '2300')], [], now), accepted(['0001', 11], ['0002', 12]));
  assert.deepEqual(bothOrders([first, second], [same('0001', '5600'), same('0003', '4000')], [], now), accepted(['0001', 11], ['0003', 12]));
  assert.deepEqual(bothOrders([first, second], [same('0002', '8000'), same('0001', '4000')], [], now), accepted(['0001', 12], ['0002', 11]));
  // 不是同一张 Statement 的不受影响。
  const other = [detached(13, 'b', { ...at('0002', 'b', inr('4000')), runId: 2 })];
  assert.deepEqual(bothOrders([first], [same('0001', '5600'), at('0002', 'b')], other, splitWritings), accepted(['0001', 11], ['0002', 13]));
});

test('同一张 Statement 金额也相同的两笔：原位改了审批人、碰巧与另一笔一样时，原位那一行保留自己的来源', () => {
  // 12 已经删掉。
  assert.deepEqual(bothOrders([ownedSame(1, '0001', 11, '100')], [same('0001', '100', fixer)], [goneSame(12, '0002', '100', fixer)]), accepted(['0001', 11]));
  // 两笔都在原位改了审批人，0001 改成了 0002 以前的。
  const current = [ownedSame(1, '0001', 11, '100'), ownedSame(2, '0002', 12, '100', fixer)];
  assert.deepEqual(bothOrders(current, [same('0001', '100', fixer), same('0002', '100', { approvedBy: 'Other' })]), accepted(['0001', 11], ['0002', 12]));
  // 内容整行互换：来源跟着内容走。
  assert.deepEqual(bothOrders(current, [same('0001', '100', fixer), same('0002', '100')]), accepted(['0001', 12], ['0002', 11]));
});

test('同一张 Statement 的上万行走到拒绝分支：指着同一批来源的行共用一份清单，不逐行展开', () => {
  const number = (index) => String(index + 1).padStart(4, '0');
  const count = 4999;
  const current = Array.from({ length: count }, (_item, index) => ownedSame(index + 1, number(index), index + 100, String(1000 + index)));
  const recut = current.map((_row, index) => same(number(index), String(500000 + index)));
  const gone = Array.from({ length: count }, (_item, index) => goneSame(20000 + index, number(index), String(300000 + index), { batchDate: '20261201' }));
  const back = gone.map((item, index) => same(number(index + count), item.payableInr));
  const refused = diffLinkRows(current, [...recut, ...back], gone).renumbered;
  assert.equal(refused.length, count);
  assert.ok(refused.every((item) => item.lost === refused[0].lost));
  // 原位全改成另一笔的标识列、INR 也改了。
  const other = owned(90000, '9999', 'other', 90000);
  const moved = diffLinkRows([...current, other], [...current.map((_row, index) => at(number(index), 'other', inr(String(500000 + index)))), at('9999', 'other')]).renumbered;
  assert.equal(moved.length, count);
  assert.ok(moved.every((item) => item.lost === moved[0].lost));
});

test('拒绝的明细：一行只报一次，按文件里的先后列出；已经说明被谁指着的行不再算给别的行', () => {
  const DAY2 = '20261211';
  const current = [owned(1, '0001', 'a', 11), owned(2, '0002', 'b', 12), owned(3, '0003', 'c', 13), owned(4, '0002', 'd', 14, { batchDate: DAY2, fileName: 'PS-200002.csv', ref: `${DAY2}0002-200002` })];
  const swap = [link('0001', { statementNumber: 'ST-b', ...fixer }), link('0002', { statementNumber: 'ST-a', ...fixer })];
  const c = link('0003', { statementNumber: 'ST-c' });
  const d = link('0002', { statementNumber: 'ST-d', batchDate: DAY2, fileName: 'PS-200002.csv', ref: `${DAY2}0002-200002` });
  const swapped = [[paymentKey('0001'), [paymentKey('0002')]], [paymentKey('0002'), [paymentKey('0001')]]];
  // 另加的一行与互换的两行同一天同一文件：两行的来源已经有去处，它不算认不出。
  assert.deepEqual(renumberedOf(diffLinkRows(current, [...swap, c, d, link('0009', { statementNumber: 'ST-new' })])), swapped);
  // 另一天的同序号行被删掉：与互换的两行无关，不报成改了日期。
  const droppedD = diffLinkRows(current, [...swap, c]);
  assert.deepEqual([droppedD.redated, renumberedOf(droppedD)], [[], swapped]);
  // c 被删掉、另加了一行认不出的：三行都报，认不出的那一行在文件最前面就排在最前面。
  assert.deepEqual(renumberedOf(diffLinkRows(current, [link('0009', { statementNumber: 'ST-new' }), ...swap, d])), [[paymentKey('0009'), [paymentKey('0003')]], ...swapped]);
  // 改号又改业务列的一行，同时另有一行被删掉：只按它指着的那一行报一次。
  assert.deepEqual(renumberedOf(diffLinkRows(current, [link('0001', { statementNumber: 'ST-a' }), link('0009', { statementNumber: 'ST-b', ...fixer }), d])), [[paymentKey('0009'), [paymentKey('0002')]]]);
});

test('没有来源会错挂或丢失时不拦：手工行改号又改业务列；之前删掉的一笔改过内容、另用新号加回来', () => {
  const current = [owned(1, '0001', 'a', 11), manual(2, '0002', 'm')];
  const a = link('0001', { statementNumber: 'ST-a' });
  const movedManual = diffLinkRows(current, [a, link('0009', { statementNumber: 'ST-m', ...fixer })]);
  assert.deepEqual([movedManual.renumbered, movedManual.added.map((row) => row.rawRowId)], [[], [null]]);
  const restored = diffLinkRows([current[0]], [a, link('0009', { statementNumber: 'ST-b', ...fixer })], [detached(12, 'b')]);
  assert.deepEqual([restored.renumbered, restored.added.map((row) => row.rawRowId)], [[], [null]]);
  // 手工行挪到一笔有来源的号码上、又改了业务列：会接手那一笔的来源，拒绝。
  const overOwned = diffLinkRows(current, [link('0001', { statementNumber: 'ST-m', ...fixer })]);
  assert.deepEqual(renumberedOf(overOwned), [[paymentKey('0001'), [paymentKey('0002')]]]);
});

test('常见的正常操作照常放行，来源不变：原位批量改、删一行加更正另一行、删首行重排号、更正标识列', () => {
  const current = [owned(1, '0001', 'a', 11), owned(2, '0002', 'b', 12), owned(3, '0003', 'c', 13)];
  const key = (batchNo, name, overrides = {}) => link(batchNo, { statementNumber: `ST-${name}`, ...overrides });
  const rawRows = (diff) => [...diff.modified.map((item) => item.after), ...diff.added].map((row) => [row.batchNo, row.rawRowId]);
  for (const [name, incoming, expected] of [
    ['原位批量改审批人', [key('0001', 'a', fixer), key('0002', 'b', fixer), key('0003', 'c', fixer)], [['0001', 11], ['0002', 12], ['0003', 13]]],
    ['删一行、更正另一行', [key('0002', 'b', amended), key('0003', 'c')], [['0002', 12]]],
    ['删首行、其余重新排号', [key('0001', 'b'), key('0002', 'c')], [['0001', 12], ['0002', 13]]],
    ['原位更正 StatementNumber', [key('0001', 'a'), key('0002', 'fixed'), key('0003', 'c')], [['0002', 12]]],
    ['原位更正 StatementNumber 与金额', [key('0001', 'a'), key('0002', 'fixed', amended), key('0003', 'c')], [['0002', 12]]]
  ]) {
    const diff = diffLinkRows(current, incoming);
    assert.deepEqual([diff.conflicts, diff.redated, diff.renumbered, rawRows(diff)], [[], [], [], expected], name);
  }
});

test('标识列相同的上万行整体挪号又改业务列：不逐行配对', () => {
  const number = (index) => String(index + 1).padStart(4, '0');
  const same = { statementNumber: 'ST-same' };
  const current = Array.from({ length: 4999 }, (_item, index) => owned(index + 1, number(index), 'same', index + 100));
  const incoming = current.map((_row, index) => link(number(index + 4999), { ...same, ...amended }));
  const diff = diffLinkRows(current, incoming);
  assert.equal(diff.renumbered.length, 4999);
  assert.ok(diff.renumbered.every((item) => item.lost === diff.renumbered[0].lost));
  assert.ok(diff.renumberedLines[0].length < 800);
});

test('业务列相同的几个手工行只挪走一个、留在原位的又改了业务列：说不清挪走的是哪一个，有来源的行同时丢了时从严拒绝', () => {
  const current = [owned(1, '0001', 'a', 11), manual(2, '0002', 'm', { sellerId: 'M2' }), manual(3, '0003', 'm', { sellerId: 'M3' })];
  const moved = link('0001', { statementNumber: 'ST-m', sellerId: 'M3' });
  const stay = (overrides) => link('0002', { statementNumber: 'ST-m', sellerId: 'M2', ...overrides });
  assert.deepEqual(renumberedOf(diffLinkRows(current, [moved, stay(fixer)])), [[paymentKey('0002'), [paymentKey('0001')]]]);
  // 分两次做就没有歧义。
  const step1 = diffLinkRows(current, [moved, stay()]);
  assert.deepEqual([step1.renumbered, step1.modified.map((item) => item.after.rawRowId)], [[], [null]]);
});

test('Ref 后 6 位与 File Name 分别对上不同的行时，提示里两边的 payment_id 都列出来，不漏不重', () => {
  const current = [owned(1, '0001', 'a', 11, { ref: `${LINK_DATE}0001-654321` }), owned(2, '0002', 'b', 12)];
  const diff = diffLinkRows(current, [link('0003', { statementNumber: 'ST-x' }), link('0004', { statementNumber: 'ST-y' })]);
  const lost = [paymentKey('0001'), paymentKey('0002')];
  assert.deepEqual(renumberedOf(diff), [[paymentKey('0003'), lost], [paymentKey('0004'), lost]]);
  assert.match(diff.renumberedLines[0], /原来的 payment_id 20261210-0001、20261210-0002 在文件里找不到对应的行$/);
});

test('旧格式的行（Ref 只有日期）改了 6 位流水又改业务列：按 File Name 认出同一文件，同样拒绝；别的文件照常', () => {
  const old = { batchDate: '20261101', ref: '20261101' };
  const current = [owned(1, '000123', 'a', 11, old)];
  const moved = diffLinkRows(current, [link('000132', { statementNumber: 'ST-a', ...old, ...amended })]);
  assert.deepEqual(renumberedOf(moved), [['20261101-000132', ['20261101-000123']]]);
  assert.deepEqual(diffLinkRows(current, [link('000132', { statementNumber: 'ST-x', ...old, fileName: 'other.csv' })]).renumbered, []);
});

test('一个文件的上万行整体换号、业务列连标识列都改过：不逐行复制丢失的清单，提示里只列前 20 个', () => {
  const number = (index) => String(index + 1).padStart(4, '0');
  const current = Array.from({ length: 4999 }, (_item, index) => owned(index + 1, number(index), `k${index}`, index + 100));
  const incoming = current.map((_row, index) => link(number(index + 4999), { statementNumber: `ST-n${index}`, ...amended }));
  const diff = diffLinkRows(current, incoming);
  assert.equal(diff.renumbered.length, 4999);
  assert.ok(diff.renumbered.every((item) => item.lost === diff.renumbered[0].lost));
  assert.match(diff.renumberedLines[0], /等 4999 个 在文件里找不到对应的行$/);
  assert.ok(diff.renumberedLines[0].length < 600);
});
