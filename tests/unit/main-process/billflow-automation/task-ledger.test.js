'use strict';

// v3.2.25 Billflow 自动化：任务账本。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  LEDGER_UNREADABLE_CODE,
  createSeedRestoreStore,
  createTaskLedger
} = require('../../../../src/main-process/billflow-automation/task-ledger');

function tempDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-ledger-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('记下的条目跨实例读得回来（应用重启后仍知道任务已处理）', (t) => {
  const directory = tempDirectory(t);
  const now = () => new Date('2026-11-25T07:15:00.000Z');
  const ledger = createTaskLedger({ directory, now });
  assert.equal(ledger.get('task|folder'), null);
  ledger.set('task|folder', { status: 'ok', readyMtimeMs: 100, fingerprint: 'fp', outputs: [{ name: 'a.xlsx' }] });
  const reopened = createTaskLedger({ directory, now });
  assert.deepEqual(reopened.get('task|folder'), {
    status: 'ok',
    readyMtimeMs: 100,
    fingerprint: 'fp',
    outputs: [{ name: 'a.xlsx' }],
    finishedAt: '2026-11-25T07:15:00.000Z'
  });
  assert.equal(fs.existsSync(path.join(directory, 'ledger.json.tmp')), false);
});

test('账本不存在按空账本开始；损坏、版本不认识时报错且不覆盖原文件（按空账本继续会丢掉撤回余额所需的标记）', (t) => {
  const directory = tempDirectory(t);
  const filePath = path.join(directory, 'ledger.json');
  assert.equal(createTaskLedger({ directory }).get('task|folder'), null);
  for (const content of [
    '{broken', JSON.stringify({ version: 99, tasks: {} }), JSON.stringify({ version: 1, tasks: [] }),
    // 单条任务读不出来（Codex 审查第 2 轮）：不当成这个任务没处理过
    JSON.stringify({ version: 1, tasks: { 'a|folder': { status: 'ok' }, 'task|folder': null } }),
    JSON.stringify({ version: 1, tasks: { 'task|folder': { readyMtimeMs: 1 } } })
  ]) {
    fs.writeFileSync(filePath, content);
    const ledger = createTaskLedger({ directory });
    for (const action of [() => ledger.get('task|folder'), () => ledger.set('task|folder', { status: 'error' })]) {
      assert.throws(action, (error) => error.code === LEDGER_UNREADABLE_CODE && error.filePath === filePath);
    }
    assert.equal(fs.readFileSync(filePath, 'utf8'), content);
  }
  // 修复（或移走）后恢复正常
  fs.rmSync(filePath);
  const ledger = createTaskLedger({ directory });
  ledger.set('task|folder', { status: 'error', readyMtimeMs: 1 });
  assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).tasks['task|folder'].status, 'error');
});

test('写不进磁盘时内存里的账本退回原样', (t) => {
  const directory = tempDirectory(t);
  let failWrites = false;
  const fsImpl = { ...fs, writeFileSync: (...args) => {
    if (failWrites) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    return fs.writeFileSync(...args);
  } };
  const ledger = createTaskLedger({ directory, fsImpl });
  ledger.set('a', { status: 'ok', seedMarks: ['m1'] });
  failWrites = true;
  assert.throws(() => ledger.set('a', { status: 'ok', seedMarks: ['m2'] }), /ENOSPC/);
  assert.throws(() => ledger.set('b', { status: 'ok' }), /ENOSPC/);
  assert.deepEqual(ledger.get('a').seedMarks, ['m1']);
  assert.equal(ledger.get('b'), null);
});

test('被覆盖的原余额记录：按任务另存、读得回来；没有时不留文件；文件名不含任务标识', (t) => {
  const directory = tempDirectory(t);
  const store = createSeedRestoreStore({ directory });
  const key = 'task-id|2026-11-25_Citi_d55dd374_151500';
  assert.deepEqual(store.read(key), []);
  const items = [{ fileIdentity: '工商.json', afterMark: 'm1', record: { merchantId: '6222', currency: 'USD', billDate: '2026-11-25', endBalance: 100 } }];
  store.write(key, items);
  assert.deepEqual(createSeedRestoreStore({ directory }).read(key), items);
  const names = fs.readdirSync(store.directory);
  assert.equal(names.length, 1);
  assert.match(names[0], /^[0-9a-f]{64}\.json$/);
  store.write(key, []);
  assert.deepEqual(fs.readdirSync(store.directory), []);
  assert.deepEqual(store.read(key), []);
});

test('超过保留期的条目在写入时清理', (t) => {
  const directory = tempDirectory(t);
  let current = new Date('2026-01-01T00:00:00.000Z');
  const ledger = createTaskLedger({ directory, now: () => current });
  ledger.set('old|folder', { status: 'ok', readyMtimeMs: 1 });
  current = new Date('2026-08-01T00:00:00.000Z');
  ledger.set('new|folder', { status: 'ok', readyMtimeMs: 2 });
  assert.equal(ledger.get('old|folder'), null);
  assert.equal(ledger.get('new|folder').readyMtimeMs, 2);
});

test('全部条目可按键列出（request.json 读不出任务标识时按文件夹名查找）；返回的是副本', (t) => {
  const directory = tempDirectory(t);
  const ledger = createTaskLedger({ directory, now: () => new Date('2026-11-25T07:15:00.000Z') });
  assert.deepEqual(ledger.entries(), []);
  ledger.set('task-a|folder-1', { status: 'ok', readyMtimeMs: 1 });
  ledger.set('|folder-2', { status: 'error', readyMtimeMs: 2 });
  const entries = ledger.entries();
  assert.deepEqual(entries.map(([key, entry]) => [key, entry.status, entry.readyMtimeMs]), [
    ['task-a|folder-1', 'ok', 1], ['|folder-2', 'error', 2]
  ]);
  entries[0][1].status = 'changed';
  assert.equal(ledger.get('task-a|folder-1').status, 'ok');
});
