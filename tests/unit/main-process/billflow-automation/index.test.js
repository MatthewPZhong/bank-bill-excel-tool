'use strict';

// v3.2.25 Billflow 自动化：服务入口——需人工处理的失败之后停用（Codex 审查第 2 轮）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBillflowAutomation } = require('../../../../src/main-process/billflow-automation');
const { getAutomationDirectory } = require('../../../../src/main-process/billflow-automation/automation-log');

const FOLDER = '2026-11-25_Citi_d55dd374_151500';

function setup(t, { failDisable = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-index-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const storageRoot = path.join(base, 'storage');
  const exchangeRoot = path.join(base, 'exchange');
  const inbox = path.join(exchangeRoot, 'inbox', FOLDER);
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, 'request.json'), '{}');
  fs.writeFileSync(path.join(inbox, 'READY'), '');
  // 任务账本读不出来：处理任务时返回需人工处理的失败
  fs.mkdirSync(getAutomationDirectory(storageRoot), { recursive: true });
  fs.writeFileSync(path.join(getAutomationDirectory(storageRoot), 'ledger.json'), '{broken');
  const settings = new Map();
  const timers = [];
  const automation = createBillflowAutomation({
    database: {
      getSetting: (key) => settings.get(key) || '',
      setSetting: (key, value) => {
        if (failDisable && value === 'false') throw new Error('SQLITE_FULL');
        settings.set(key, value);
      },
      listAutomationInstitutionBindings: () => []
    },
    getStorageRoot: () => storageRoot,
    getExchangeRoot: () => exchangeRoot,
    getAppVersion: () => '3.2.25',
    runtime: {},
    openPath: async () => '',
    watcherOptions: { setTimer: (callback) => { timers.push(callback); return timers.length; }, clearTimer: () => {} }
  });
  // 跑完当前排着的一轮扫描
  const runRound = async () => {
    const callback = timers.shift();
    callback();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };
  const logText = () => fs.readFileSync(automation.log.ensureLogFile(), 'utf8');
  return { automation, settings, timers, runRound, logText, exchangeRoot };
}

test('需人工处理的失败：停止监听并取消「启用」', async (t) => {
  const context = setup(t);
  await context.automation.setEnabled(true);
  await context.runRound();
  assert.equal(context.automation.isWatching(), false);
  assert.equal(context.settings.get('automation_enabled'), 'false');
  assert.equal(context.timers.length, 0, '不再排下一轮扫描');
  assert.match(context.logText(), /自动化已停用/);
  assert.deepEqual(fs.existsSync(path.join(context.exchangeRoot, 'outbox')), false);
});

test('取消「启用」保存不了（磁盘满、数据库暂时写不进）：监听照样停下，日志说明重启后会再次开始', async (t) => {
  const context = setup(t, { failDisable: true });
  await context.automation.setEnabled(true);
  await context.runRound();
  assert.equal(context.automation.isWatching(), false);
  assert.equal(context.timers.length, 0, '不再排下一轮扫描');
  assert.equal(context.settings.get('automation_enabled'), 'true');
  assert.match(context.logText(), /「启用」的取消未能保存：本次运行内已停止监听，重启应用后会再次开始/);
});

test('手动取消「启用」时设置保存不了：监听照样停下（报错交给界面），不会接着处理任务', async (t) => {
  const context = setup(t, { failDisable: true });
  await context.automation.setEnabled(true);
  assert.equal(context.automation.isWatching(), true);
  await assert.rejects(context.automation.setEnabled(false), /SQLITE_FULL/);
  assert.equal(context.automation.isWatching(), false);
});
