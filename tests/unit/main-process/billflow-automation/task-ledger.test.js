'use strict';

// v3.2.25 Billflow 自动化：任务账本。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTaskLedger } = require('../../../../src/main-process/billflow-automation/task-ledger');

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

test('账本损坏时按空账本处理，下次写入恢复为有效文件', (t) => {
  const directory = tempDirectory(t);
  fs.writeFileSync(path.join(directory, 'ledger.json'), '{broken');
  const ledger = createTaskLedger({ directory });
  assert.equal(ledger.get('task|folder'), null);
  ledger.set('task|folder', { status: 'error', readyMtimeMs: 1 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'ledger.json'), 'utf8')).tasks['task|folder'].status, 'error');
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
