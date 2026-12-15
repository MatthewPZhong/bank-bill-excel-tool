'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { compareWithBaseline, conclude, judge } = require('../../../scripts/lib/vcc-import-acceptance');
const { vccMemoryProfile } = require('../../../src/main-process/execution-descriptors/vcc-memory-profiles');

// 验收结论决定是否向用户建议启用档位：任何一项没有达到都不能算通过，没有跑到的也不能算通过。
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const X2 = 'vcc-inspect-x2-v2';
const IMPORT = 'vcc-import-x1-v2';

function run(action, profileId, overrides = {}) {
  return {
    action, profileId, realMemory: true, status: 'completed', digest: `${action}-digest`,
    admissions: profileId ? [{ reason: 'admitted', profileId, threads: 2 }] : [],
    memory: { baseRssBytes: 80 * MIB, peakRssBytes: 600 * MIB, availableAtStartBytes: 6 * GIB, minAvailableBytes: 5 * GIB },
    performance: { peakIsolateBytes: 200 * MIB }, unreleasedLeases: 0, leftoverTemporaryItems: 0,
    ...(action === 'import' ? { records: [{ sourceType: 'channel', status: 'success', rawCount: 3, insertedCount: 3, anomalyCount: 0, backfilledRowCount: 1 }] } : {}), ...overrides
  };
}
const cancelled = (overrides = {}) => run('cancel', X2, { status: 'cancelled', digest: undefined, cancellation: { status: 'cancelled', elapsedMs: 30 }, ...overrides });
const verdictOf = (profileId, reports) => judge([profileId], reports)[0];

test('全部场景达到要求时判为通过，并给出登记用的摘要', () => {
  const reports = [run('inspect', null), run('inspect', X2), cancelled(), run('import', null), run('import', IMPORT)];
  assert.deepEqual(judge([X2, IMPORT], reports), [X2, IMPORT].map((profileId) => (
    { profileId, policyDigest: vccMemoryProfile(profileId).policyDigest, verdict: 'PASS', notes: [] })));
});

for (const [name, report, expected] of [
  ['结果不同', { digest: 'other' }, /不一致/],
  ['线程内存超过额度', { status: 'not-admitted', admissions: [{ reason: 'admitted', profileId: X2 }, { reason: 'limit-exceeded' }] }, /超过档位额度/],
  ['运行失败', { status: 'failed', code: 'EXECUTION_SYSTEM_MEMORY_PRESSURE' }, /EXECUTION_SYSTEM_MEMORY_PRESSURE/],
  ['验收进程异常退出', { status: 'crashed', exitStatus: 'code 134', admissions: [], memory: undefined }, /验收进程异常退出（code 134）/],
  ['没有按档位运行', { admissions: [] }, /实际使用的档位是 无/],
  ['实际用了别的档位', { admissions: [{ reason: 'admitted', profileId: 'vcc-inspect-x1-v2', threads: 1 }] }, /vcc-inspect-x1-v2/],
  ['系统可用内存低于余量', { memory: { ...run('inspect', X2).memory, minAvailableBytes: 191 * MIB } }, /低于余量 192 MB/],
  ['进程内存增量超过档位额度', { memory: { ...run('inspect', X2).memory, peakRssBytes: (80 + 1025) * MIB } }, /增加 1025 MB，超过档位额度 1024 MB/],
  ['合计没有超过、但有一个线程超出自己的份额', { performance: { peakIsolateBytes: 513 * MIB } }, /单个线程内存最高 513 MB，超过每个线程的份额 512 MB/],
  ['额度没有归还', { unreleasedLeases: 1 }, /没有归还/],
  ['残留临时文件', { leftoverTemporaryItems: 2 }, /残留临时文件 2 个/]
]) {
  test(`${name}时判为未通过`, () => {
    const verdict = verdictOf(X2, [run('inspect', null), run('inspect', X2, report), cancelled()]);
    assert.equal(verdict.verdict, 'FAIL');
    assert.match(verdict.notes.join('；'), expected);
  });
}

test('没有错误码时，结论里不带可能含文件名的出错说明', () => {
  const verdict = verdictOf(X2, [run('inspect', null), run('inspect', X2, { status: 'failed', code: null, message: '机密原表.xlsx 打不开' }), cancelled()]);
  assert.equal(verdict.verdict, 'FAIL');
  assert.deepEqual(verdict.notes, ['运行失败：原因见运行窗口']);
});

test('有原表没有导入成功时不算通过：两边都没有写入，摘要一样也说明不了问题；对照组同样的情况一并写明', () => {
  const records = (status) => [{ sourceType: 'dispute', status: 'success' }, { sourceType: 'channel', status }];
  const verdictWith = (status) => verdictOf(IMPORT, [run('import', null, { records: records(status) }), run('import', IMPORT, { records: records(status) })]);
  for (const status of ['success', 'success_with_skips', 'all_skipped']) assert.equal(verdictWith(status).verdict, 'PASS', status);
  for (const status of ['failed_conflict', 'failed_validation']) {
    const { verdict, notes } = verdictWith(status);
    assert.deepEqual([verdict, notes], ['NOT_COVERED', ['没有导入成功：VCC通道明细，写入部分没有验收到',
      '原来的单线程方式没有导入成功：VCC通道明细，无法对照写入结果']], status);
  }
  for (const missing of [undefined, []]) {
    const { verdict, notes } = verdictOf(IMPORT, [run('import', null, { records: missing }), run('import', IMPORT, { records: missing })]);
    assert.deepEqual([verdict, notes], ['NOT_COVERED', ['没有导入记录，写入部分没有验收到', '原来的单线程方式没有导入记录，无法对照写入结果']],
      JSON.stringify(missing));
  }
});

test('对照组与旧版本的导入记录同样要齐全：没有记录、少一类原表都算没有验收到', () => {
  const both = [{ sourceType: 'channel', status: 'success' }, { sourceType: 'dispute', status: 'success' }];
  const disputeOnly = [{ sourceType: 'dispute', status: 'success' }];
  const verdictWith = (baselineRecords, mainRecords) => verdictOf(IMPORT, [run('import', null, { records: baselineRecords }), run('import', IMPORT, { records: mainRecords })]);
  assert.deepEqual(verdictWith(both, both).verdict, 'PASS');
  for (const [baselineRecords, mainRecords, expected] of [
    [[], both, ['原来的单线程方式没有导入记录，无法对照写入结果']],
    [undefined, both, ['原来的单线程方式没有导入记录，无法对照写入结果']],
    [both, disputeOnly, ['缺少导入记录：VCC通道明细，写入部分没有验收到']],
    [disputeOnly, both, ['原来的单线程方式缺少导入记录：VCC通道明细，无法对照写入结果']],
    [[{ sourceType: 'channel', status: 'failed' }, both[1]], both, ['原来的单线程方式没有导入成功：VCC通道明细，无法对照写入结果']]
  ]) {
    const { verdict, notes } = verdictWith(baselineRecords, mainRecords);
    assert.deepEqual([verdict, notes], ['NOT_COVERED', expected], JSON.stringify([baselineRecords, mainRecords]));
  }
  const current = [run('import', null, { records: both, elapsedMs: 7 })];
  const old = (records) => run('import', null, { baseline: true, elapsedMs: 100, records });
  assert.equal(compareWithBaseline([...current, old(both)])[0].verdict, 'PASS');
  for (const records of [[], undefined, disputeOnly, [{ sourceType: 'channel', status: 'failed' }, both[1]]]) {
    assert.equal(compareWithBaseline([...current, old(records)])[0].verdict, 'NOT_COVERED', JSON.stringify(records));
  }
  assert.equal(compareWithBaseline([run('import', null, { records: disputeOnly }), old(both)])[0].verdict, 'NOT_COVERED', '新代码少一类');
});

test('取消太慢或被强制结束时判为未通过', () => {
  for (const cancellation of [{ status: 'cancelled', elapsedMs: 10001 }, { status: 'error', elapsedMs: 5 }]) {
    assert.equal(verdictOf(X2, [run('inspect', null), run('inspect', X2), cancelled({ cancellation })]).verdict, 'FAIL');
  }
});

for (const [name, reports, expected] of [
  ['没有运行', [run('inspect', null)], /没有运行：需要至少 2 张工作表和 4 个逻辑核心/],
  ['原来的方式中途崩溃', [run('inspect', null, { status: 'crashed' })], /没有运行：原来的单线程方式没有完成/],
  ['可用内存不够、没有取得档位', [run('inspect', null), run('inspect', X2, { status: 'not-admitted', admissions: [{ reason: 'wait-timeout', profileId: null }] })], /没有取得档位：可用内存不够，开始时可用内存 6144 MB，需要 1216 MB/],
  ['取消时还没有取得档位', [run('inspect', null), run('inspect', X2), cancelled({ admissions: [] })], /取消时仍在等待/],
  ['取消前已经完成', [run('inspect', null), run('inspect', X2), cancelled({ status: 'completed' })], /文件太小/],
  ['没有取得单个线程的内存峰值', [run('inspect', null), run('inspect', X2, { performance: undefined }), cancelled()], /没有取得单个线程的内存峰值/],
  ['没有可对照的原方式结果', [run('inspect', null, { status: 'failed' }), run('inspect', X2)], /无法对照/]
]) {
  test(`${name}时判为没有验收到，不算通过`, () => {
    const verdict = verdictOf(X2, reports);
    assert.equal(verdict.verdict, 'NOT_COVERED');
    assert.match(verdict.notes.join('；'), expected);
  });
}

test('没有读取真实可用内存时不按可用内存下结论', () => {
  const report = run('inspect', X2, { realMemory: false, memory: { ...run('inspect', X2).memory, minAvailableBytes: 0 } });
  assert.equal(verdictOf(X2, [run('inspect', null), report]).verdict, 'PASS');
});

test('与旧版本对照：按同一动作比较摘要；旧版本的结果不参与档位判定，没跑完的不算一致', () => {
  const current = [run('inspect', null, { elapsedMs: 5 }), run('inspect', X2), cancelled(), run('import', null, { elapsedMs: 7 })];
  const old = (action, overrides) => run(action, null, { baseline: true, elapsedMs: 100, ...overrides });
  assert.deepEqual(compareWithBaseline(current), []);
  assert.deepEqual(compareWithBaseline([...current, old('inspect'), old('import', { digest: 'other' })]), [
    { action: 'inspect', verdict: 'PASS', elapsedMs: 5, baselineElapsedMs: 100 },
    { action: 'import', verdict: 'FAIL', elapsedMs: 7, baselineElapsedMs: 100 }
  ]);
  for (const broken of [{ status: 'failed' }, { status: 'crashed' }]) {
    assert.equal(compareWithBaseline([...current, old('import', broken)])[0].verdict, 'NOT_COVERED');
  }
  assert.equal(judge([X2], [...current, old('inspect', { digest: 'other' })])[0].verdict, 'PASS');
});

test('要求与旧版本对照时，对照没有全部跑完之前整体不算通过；内存档位的结论单独给出', () => {
  const profiles = [X2, IMPORT];
  const current = [run('inspect', null), run('inspect', X2), cancelled(), run('import', null), run('import', IMPORT)];
  const old = (action, overrides) => run(action, null, { baseline: true, ...overrides });
  const summary = (reports, options) => {
    const { passed, profilesPassed, comparisonFinished } = conclude(profiles, reports, { realMemory: true, comparing: true, ...options });
    return [passed, profilesPassed, comparisonFinished];
  };
  assert.deepEqual(summary(current), [false, true, false]);
  assert.deepEqual(summary([...current, old('inspect')]), [false, true, false]);
  assert.deepEqual(summary([...current, old('inspect'), old('import')]), [true, true, true]);
  assert.deepEqual(summary([...current, old('inspect'), old('import', { digest: 'other' })]), [false, true, true]);
  assert.deepEqual(summary(current, { comparing: false }), [true, true, true]);
  assert.deepEqual(summary(current, { comparing: false, realMemory: false }), [false, false, true]);
});
