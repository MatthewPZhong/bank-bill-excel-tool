'use strict';

// v3.2.25 Billflow 自动化：单个任务文件夹的处理（幂等、回执、失败收尾）。生成管线用替身，交换目录与账本用真实实现。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createExchangeIo } = require('../../../../src/main-process/billflow-automation/exchange-io');
const { AutomationTaskError } = require('../../../../src/main-process/billflow-automation/exchange-protocol');
const { createJobRunner } = require('../../../../src/main-process/billflow-automation/job-runner');
const { createSeedRestoreStore, createTaskLedger } = require('../../../../src/main-process/billflow-automation/task-ledger');

const FOLDER = '2026-11-25_Citi_d55dd374_151500';
const TASK_ID = 'd55dd374-37cb-49e1-bc66-6f3f94316aae';

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function setup(t, { runTask, appendLog = null, deliveryModes = null } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-job-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'exchange');
  fs.mkdirSync(path.join(root, 'inbox'), { recursive: true });
  const stagingRoot = path.join(base, 'automation', 'staging');
  const logs = [];
  const reports = [];
  const pipelineCalls = [];
  const exchangeIo = createExchangeIo();
  const ledger = createTaskLedger({ directory: path.join(base, 'automation') });
  const defaultRunTask = async ({ stagingDirectory, deliver }) => {
    const detail = path.join(stagingDirectory, 'detail.xlsx');
    const balance = path.join(stagingDirectory, 'balance.xlsx');
    fs.writeFileSync(detail, 'detail');
    fs.writeFileSync(balance, 'balance');
    const outputs = deliver([
      { sourcePath: detail, name: 'Citi-COMMON-2026-11-25.xlsx', billType: 'TRANSACTION', rows: 2 },
      { sourcePath: balance, name: 'Citi-BALANCE-2026-11-25.xlsx', billType: 'BALANCE', rows: 1 }
    ]);
    return { outputs, notes: ['无交易结转：补入 1 条余额'] };
  };
  const runner = createJobRunner({
    exchangeIo,
    ledger,
    pipeline: {
      runTask: async (payload) => {
        pipelineCalls.push(payload);
        return (runTask || defaultRunTask)(payload);
      }
    },
    log: { append: (entry) => (appendLog ? appendLog(entry, logs) : logs.push(entry)) },
    getStagingRoot: () => stagingRoot,
    getRuleVersion: () => '3.2.25',
    ...(deliveryModes ? { getDeliveryMode: () => deliveryModes.current } : {}),
    writeErrorReport: (payload) => { reports.push(payload); return { fileName: 'report.txt' }; },
    reportSystemError: () => '/logs/2026-11-25.log'
  });
  return { base, root, runner, ledger, logs, reports, pipelineCalls, stagingRoot, exchangeIo };
}

function deliver(root, { files = { '1-CITI.xls': 'statement' }, request = {}, requestText = null } = {}) {
  const directory = path.join(root, 'inbox', FOLDER);
  fs.mkdirSync(directory, { recursive: true });
  Object.entries(files).forEach(([name, content]) => fs.writeFileSync(path.join(directory, name), content));
  const body = requestText !== null ? requestText : JSON.stringify({
    version: 1,
    taskId: TASK_ID,
    folder: FOLDER,
    institutionCode: 'CITI',
    billType: 'B',
    startDate: '2026-11-25',
    endDate: '2026-11-25',
    files: Object.entries(files).map(([name, content]) => ({
      name, bytes: Buffer.byteLength(content), sha256: sha256(content), rows: 2
    })),
    ...request
  });
  fs.writeFileSync(path.join(directory, 'request.json'), body);
  fs.writeFileSync(path.join(directory, 'READY'), '');
  return directory;
}

function redeliver(root, minutesLater = 1) {
  const readyPath = path.join(root, 'inbox', FOLDER, 'READY');
  const later = new Date(Date.now() + minutesLater * 60000);
  fs.utimesSync(readyPath, later, later);
}

function outbox(root) {
  const directory = path.join(root, 'outbox', FOLDER);
  return fs.existsSync(directory) ? fs.readdirSync(directory).sort() : [];
}

function readResult(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'outbox', FOLDER, 'result.json'), 'utf8'));
}

test('成功：产物、result.json（ok）与 DONE 写入 outbox，账本记下，暂存目录清理，inbox 不变', async (t) => {
  const context = setup(t);
  const inboxDirectory = deliver(context.root);
  const before = fs.readdirSync(inboxDirectory).sort();
  const outcome = await context.runner.processFolder(FOLDER, context.root);
  assert.deepEqual(outcome, { status: 'ok' });
  assert.deepEqual(outbox(context.root), ['Citi-BALANCE-2026-11-25.xlsx', 'Citi-COMMON-2026-11-25.xlsx', 'DONE', 'result.json']);
  assert.deepEqual(readResult(context.root), {
    status: 'ok',
    message: '',
    ruleVersion: '3.2.25',
    files: [
      { name: 'Citi-COMMON-2026-11-25.xlsx', billType: 'TRANSACTION', rows: 2 },
      { name: 'Citi-BALANCE-2026-11-25.xlsx', billType: 'BALANCE', rows: 1 }
    ]
  });
  assert.deepEqual(fs.readdirSync(inboxDirectory).sort(), before);
  const entry = context.ledger.get(`${TASK_ID}|${FOLDER}`);
  assert.equal(entry.status, 'ok');
  assert.equal(entry.outputs.length, 2);
  assert.equal(fs.existsSync(context.stagingRoot) ? fs.readdirSync(context.stagingRoot).length : 0, 0);
  // 管线拿到的是暂存目录里的副本，不是 inbox 里的文件
  const [call] = context.pipelineCalls;
  assert.equal(call.request.institutionCode, 'CITI');
  assert.equal(call.stagedFiles[0].filePath.startsWith(context.stagingRoot), true);
  assert.deepEqual(context.logs.map((entry_) => entry_.event), ['发现任务', '处理说明', '交付']);
  assert.equal(context.logs.every((entry_) => entry_.folder === FOLDER && entry_.institutionCode === 'CITI'), true);
});

test('同一次投递只处理一次：READY 未变时再次扫描不重复生成、不重复写日志', async (t) => {
  const context = setup(t);
  deliver(context.root);
  await context.runner.processFolder(FOLDER, context.root);
  const logCount = context.logs.length;
  assert.deepEqual(await context.runner.processFolder(FOLDER, context.root), { status: 'skipped' });
  assert.equal(context.pipelineCalls.length, 1);
  assert.equal(context.logs.length, logCount);
});

test('重新投递且内容相同、产物仍在：不重新生成，只重写 result.json 与 DONE', async (t) => {
  const context = setup(t);
  deliver(context.root);
  await context.runner.processFolder(FOLDER, context.root);
  fs.rmSync(path.join(context.root, 'outbox', FOLDER, 'DONE'));
  fs.rmSync(path.join(context.root, 'outbox', FOLDER, 'result.json'));
  redeliver(context.root);
  assert.deepEqual(await context.runner.processFolder(FOLDER, context.root), { status: 'reissued' });
  assert.equal(context.pipelineCalls.length, 1, '没有再次进入生成管线');
  assert.deepEqual(outbox(context.root), ['Citi-BALANCE-2026-11-25.xlsx', 'Citi-COMMON-2026-11-25.xlsx', 'DONE', 'result.json']);
  assert.equal(readResult(context.root).files.length, 2);
  assert.equal(context.logs.at(-1).event, '重复投递');
  // 重写回执后同一次投递不再处理
  assert.deepEqual(await context.runner.processFolder(FOLDER, context.root), { status: 'skipped' });
});

test('回执状态 warning（v3.2.35）：照常写产物与 DONE；内容相同的重新投递与补写回执仍是 warning，换内容后按新的结果', async (t) => {
  let resultStatus = 'warning';
  const context = setup(t, {
    runTask: async ({ stagingDirectory, deliver: deliverOutputs }) => {
      const detail = path.join(stagingDirectory, 'detail.xlsx');
      fs.writeFileSync(detail, 'detail');
      const state = { seedMarks: [], seedRestores: [], resultMessage: resultStatus === 'warning' ? '存在 pending 记录：1 笔' : '', resultStatus };
      return { outputs: deliverOutputs([{ sourcePath: detail, name: 'a.xlsx', billType: 'TRANSACTION', rows: 39 }], state), notes: [], ...state };
    }
  });
  deliver(context.root);
  assert.deepEqual(await context.runner.processFolder(FOLDER, context.root), { status: 'ok' });
  const first = readResult(context.root);
  assert.deepEqual([first.status, first.message, first.files.length, outbox(context.root)], ['warning', '存在 pending 记录：1 笔', 1, ['DONE', 'a.xlsx', 'result.json']]);
  assert.equal(context.logs.at(-1).level, 'warning');
  // 账本自己的结论仍是成功；回执状态另记
  const entry = context.ledger.get(`${TASK_ID}|${FOLDER}`);
  assert.deepEqual([entry.status, entry.resultStatus], ['ok', 'warning']);

  redeliver(context.root);
  assert.deepEqual(await context.runner.processFolder(FOLDER, context.root), { status: 'reissued' });
  assert.deepEqual(readResult(context.root), first);

  // 回执待补写：下一轮照原来的状态补写
  context.ledger.set(`${TASK_ID}|${FOLDER}`, { ...context.ledger.get(`${TASK_ID}|${FOLDER}`), resultPending: true });
  fs.rmSync(path.join(context.root, 'outbox', FOLDER, 'result.json'));
  assert.deepEqual(await context.runner.processFolder(FOLDER, context.root), { status: 'reissued' });
  assert.deepEqual(readResult(context.root), first);

  resultStatus = 'ok';
  deliver(context.root, { files: { '1-CITI.xls': 'statement-v2' } });
  redeliver(context.root, 2);
  await context.runner.processFolder(FOLDER, context.root);
  assert.equal(readResult(context.root).status, 'ok');
  assert.ok(!Object.hasOwn(context.ledger.get(`${TASK_ID}|${FOLDER}`), 'resultStatus'));
});

test('重新投递但内容变了，或产物已不在：清掉旧结果后重新处理', async (t) => {
  const context = setup(t);
  deliver(context.root);
  await context.runner.processFolder(FOLDER, context.root);
  // 产物被移走
  fs.rmSync(path.join(context.root, 'outbox', FOLDER, 'Citi-COMMON-2026-11-25.xlsx'));
  redeliver(context.root, 1);
  assert.deepEqual(await context.runner.processFolder(FOLDER, context.root), { status: 'ok' });
  assert.equal(context.pipelineCalls.length, 2);
  // 文件内容变了
  deliver(context.root, { files: { '1-CITI.xls': 'statement-v2' } });
  redeliver(context.root, 2);
  assert.deepEqual(await context.runner.processFolder(FOLDER, context.root), { status: 'ok' });
  assert.equal(context.pipelineCalls.length, 3);
});

test('任务失败：outbox 只有 result.json（error），旧产物与 DONE 被清掉；同一次投递不重试，重新投递后再处理', async (t) => {
  let fail = false;
  const context = setup(t, {
    runTask: async (payload) => {
      if (fail) {
        // 失败前已经写了一份产物进 outbox（如第二份写入时磁盘满）
        payload.deliver([{ sourcePath: payload.stagedFiles[0].filePath, name: 'half.xlsx', billType: 'TRANSACTION', rows: 1 }]);
        throw new AutomationTaskError('AUTOMATION_BALANCE_GAP', '余额断档（****5678（USD））', {
          detailLines: ['断档：账号 6222020012345678（USD）'],
          logLines: ['断档：****5678（USD），上一条余额 2026-11-21']
        });
      }
      const output = path.join(payload.stagingDirectory, 'b.xlsx');
      fs.writeFileSync(output, 'balance');
      return { outputs: payload.deliver([{ sourcePath: output, name: 'b.xlsx', billType: 'BALANCE', rows: 1 }]), notes: [] };
    }
  });
  deliver(context.root);
  await context.runner.processFolder(FOLDER, context.root);
  assert.deepEqual(outbox(context.root), ['DONE', 'b.xlsx', 'result.json']);

  fail = true;
  deliver(context.root, { files: { '1-CITI.xls': 'statement-v2' } });
  redeliver(context.root);
  const outcome = await context.runner.processFolder(FOLDER, context.root);
  assert.equal(outcome.status, 'error');
  assert.equal(outcome.fatal, false);
  assert.deepEqual(outbox(context.root), ['result.json']);
  assert.deepEqual(readResult(context.root), { status: 'error', message: '余额断档（****5678（USD））' });
  // 完整明细进报错文件，日志与回执里只有脱敏内容
  assert.deepEqual(context.reports[0].detailLines, ['断档：账号 6222020012345678（USD）']);
  const failureLog = context.logs.at(-1);
  assert.equal(failureLog.event, '任务失败');
  assert.equal(JSON.stringify(failureLog).includes('6222020012345678'), false);
  assert.equal(failureLog.details.includes('完整明细见报错文件：report.txt'), true);
  assert.equal(context.ledger.get(`${TASK_ID}|${FOLDER}`).status, 'error');
  // 同一次投递不重试
  const calls = context.pipelineCalls.length;
  assert.deepEqual(await context.runner.processFolder(FOLDER, context.root), { status: 'skipped' });
  assert.equal(context.pipelineCalls.length, calls);
  // Billflow 重新投递后再处理
  fail = false;
  redeliver(context.root, 2);
  assert.deepEqual(await context.runner.processFolder(FOLDER, context.root), { status: 'ok' });
});

test('余额记录标记：成功后记入账本；重新投递（内容不同）时交给管线撤回；失败后仍保留上一次成功的标记', async (t) => {
  let step = 0;
  const received = [];
  const context = setup(t, {
    runTask: async (payload) => {
      received.push(payload.previousSeedMarks);
      step += 1;
      if (step === 2) throw new AutomationTaskError('AUTOMATION_BALANCE_GAP', '余额断档');
      const output = path.join(payload.stagingDirectory, 'b.xlsx');
      fs.writeFileSync(output, `balance-${step}`);
      return {
        outputs: payload.deliver([{ sourcePath: output, name: 'b.xlsx', billType: 'BALANCE', rows: 1 }]),
        notes: [],
        seedMarks: [`mark-${step}`]
      };
    }
  });
  deliver(context.root);
  await context.runner.processFolder(FOLDER, context.root);
  assert.deepEqual(context.ledger.get(`${TASK_ID}|${FOLDER}`).seedMarks, ['mark-1']);
  // 内容不同的重新投递失败：余额已由管线还原，上一次成功写入的记录仍在 → 标记保留
  deliver(context.root, { files: { '1-CITI.xls': 'statement-v2' } });
  redeliver(context.root, 1);
  assert.equal((await context.runner.processFolder(FOLDER, context.root)).status, 'error');
  assert.deepEqual(context.ledger.get(`${TASK_ID}|${FOLDER}`).seedMarks, ['mark-1']);
  // 再次重新投递成功：仍拿到第一次的标记，成功后换成新的
  deliver(context.root, { files: { '1-CITI.xls': 'statement-v3' } });
  redeliver(context.root, 2);
  assert.equal((await context.runner.processFolder(FOLDER, context.root)).status, 'ok');
  assert.deepEqual(received, [[], ['mark-1'], ['mark-1']]);
  assert.deepEqual(context.ledger.get(`${TASK_ID}|${FOLDER}`).seedMarks, ['mark-3']);
});

test('输入与 request.json 不一致：不进入生成，回执 error', async (t) => {
  const context = setup(t);
  const directory = deliver(context.root);
  fs.writeFileSync(path.join(directory, '1-CITI.xls'), 'tampered-after-request');
  const outcome = await context.runner.processFolder(FOLDER, context.root);
  assert.equal(outcome.status, 'error');
  assert.equal(context.pipelineCalls.length, 0);
  assert.match(readResult(context.root).message, /大小或 SHA-256 与 request\.json 不一致/);
  assert.deepEqual(outbox(context.root), ['result.json']);
});

test('request.json 无效：回执 error，同一次投递不反复处理', async (t) => {
  const context = setup(t);
  deliver(context.root, { requestText: '{broken' });
  const outcome = await context.runner.processFolder(FOLDER, context.root);
  assert.equal(outcome.status, 'error');
  assert.match(readResult(context.root).message, /request\.json 无效/);
  const logCount = context.logs.length;
  assert.deepEqual(await context.runner.processFolder(FOLDER, context.root), { status: 'skipped' });
  assert.equal(context.logs.length, logCount);
});

test('系统异常：回执不带内部信息，异常写入日志文件；需人工处理的失败标记 fatal', async (t) => {
  let error = new Error('ENOSPC: /Users/someone/secret/path 6222020012345678');
  const context = setup(t, { runTask: async () => { throw error; } });
  deliver(context.root);
  let outcome = await context.runner.processFolder(FOLDER, context.root);
  assert.equal(outcome.status, 'error');
  assert.equal(outcome.fatal, false);
  assert.deepEqual(readResult(context.root), { status: 'error', message: '处理失败：系统异常，详情见本机日志' });
  assert.equal(JSON.stringify(context.logs).includes('6222020012345678'), false);
  assert.equal(context.logs.at(-1).details.includes('系统异常已写入日志文件：/logs/2026-11-25.log'), true);

  error = new AutomationTaskError('AUTOMATION_ROLLBACK_INCOMPLETE', '处理失败，且部分余额文件未能自动还原', { fatal: true });
  redeliver(context.root);
  outcome = await context.runner.processFolder(FOLDER, context.root);
  assert.equal(outcome.fatal, true);
});

test('余额已提交但回执写不成：记为待补写，下一轮产物仍在时补写回执，不重新生成', async (t) => {
  const context = setup(t);
  deliver(context.root);
  const originalWriteResult = context.exchangeIo.writeResult;
  let failOnce = true;
  const flakyIo = { ...context.exchangeIo, writeResult: (...args) => {
    if (failOnce) { failOnce = false; throw new Error('EBUSY'); }
    return originalWriteResult(...args);
  } };
  const logs = [];
  const runner = createJobRunner({
    exchangeIo: flakyIo,
    ledger: context.ledger,
    pipeline: { runTask: async ({ stagingDirectory, deliver: deliverOutputs }) => {
      context.pipelineCalls.push(1);
      const output = path.join(stagingDirectory, 'b.xlsx');
      fs.writeFileSync(output, 'balance');
      return { outputs: deliverOutputs([{ sourcePath: output, name: 'b.xlsx', billType: 'BALANCE', rows: 1 }]), notes: [] };
    } },
    log: { append: (entry) => logs.push(entry) },
    getStagingRoot: () => context.stagingRoot,
    getRuleVersion: () => '3.2.25'
  });
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'ok' });
  assert.deepEqual(outbox(context.root), ['b.xlsx']);
  assert.equal(context.ledger.get(`${TASK_ID}|${FOLDER}`).resultPending, true);
  assert.equal(logs.at(-1).event, '已生成，回执待补写');
  // 下一轮（READY 未变）：补写回执
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'reissued' });
  assert.deepEqual(outbox(context.root), ['DONE', 'b.xlsx', 'result.json']);
  assert.equal(context.pipelineCalls.length, 1);
  assert.equal(context.ledger.get(`${TASK_ID}|${FOLDER}`).resultPending, false);
});

function customRunner(context, { exchangeIo = context.exchangeIo, ledger = context.ledger, restoreStore = null, runTask, logs = [] }) {
  const runner = createJobRunner({
    exchangeIo,
    ledger,
    restoreStore,
    pipeline: { runTask },
    log: { append: (entry) => logs.push(entry) },
    getStagingRoot: () => context.stagingRoot,
    getRuleVersion: () => '3.2.25'
  });
  return { runner, logs };
}

function balanceOnlyTask(extra = {}) {
  return async ({ stagingDirectory, deliver: deliverOutputs }) => {
    const output = path.join(stagingDirectory, 'b.xlsx');
    fs.writeFileSync(output, 'balance');
    const state = { seedMarks: ['mark-1'], seedRestores: [], resultMessage: '', ...extra };
    return { outputs: deliverOutputs([{ sourcePath: output, name: 'b.xlsx', billType: 'BALANCE', rows: 1 }], state), notes: [], ...state };
  };
}

test('账本在余额提交之前记下「已生成、回执待写」：写不进账本时管线收到异常（余额随之还原），任务记为失败并停用', async (t) => {
  const context = setup(t);
  deliver(context.root);
  let failLedger = true;
  const ledger = { ...context.ledger, set: (...args) => {
    if (failLedger) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    return context.ledger.set(...args);
  } };
  let rolledBack = false;
  const { runner, logs } = customRunner(context, {
    ledger,
    runTask: async (payload) => {
      try {
        return await balanceOnlyTask()(payload);
      } catch (error) {
        // 管线在这里整体还原余额后把异常抛给执行器
        rolledBack = true;
        throw error;
      }
    }
  });
  const outcome = await runner.processFolder(FOLDER, context.root);
  assert.equal(rolledBack, true);
  assert.equal(outcome.status, 'error');
  assert.equal(outcome.fatal, true);
  assert.match(outcome.fatalDetail, /任务账本写不进去/);
  // 没有成功回执、没有留下产物
  assert.deepEqual(outbox(context.root), ['result.json']);
  assert.equal(readResult(context.root).status, 'error');
  assert.equal(logs.at(-1).event, '任务失败');
  // 账本恢复可写后重新投递：正常处理
  failLedger = false;
  redeliver(context.root);
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'ok' });
  assert.deepEqual(outbox(context.root), ['DONE', 'b.xlsx', 'result.json']);
});

test('回执已写出、最后一次记账本失败：结论不变，下一轮只再写一次相同的回执', async (t) => {
  const context = setup(t);
  deliver(context.root);
  let calls = 0;
  const ledger = { ...context.ledger, set: (...args) => {
    calls += 1;
    if (calls === 2) throw new Error('EBUSY');
    return context.ledger.set(...args);
  } };
  let generated = 0;
  const { runner } = customRunner(context, { ledger, runTask: async (payload) => { generated += 1; return balanceOnlyTask()(payload); } });
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'ok' });
  assert.deepEqual(outbox(context.root), ['DONE', 'b.xlsx', 'result.json']);
  assert.equal(context.ledger.get(`${TASK_ID}|${FOLDER}`).resultPending, true);
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'reissued' });
  assert.equal(generated, 1);
  assert.equal(context.ledger.get(`${TASK_ID}|${FOLDER}`).resultPending, false);
});

test('补写回执再次失败：保持待补写，不删除产物、不改成失败；之后写成了才算完成', async (t) => {
  const context = setup(t);
  deliver(context.root);
  let failures = 2;
  const flakyIo = { ...context.exchangeIo, writeResult: (...args) => {
    if (failures > 0) { failures -= 1; throw new Error('EBUSY'); }
    return context.exchangeIo.writeResult(...args);
  } };
  let generated = 0;
  const { runner, logs } = customRunner(context, { exchangeIo: flakyIo, runTask: async (payload) => { generated += 1; return balanceOnlyTask()(payload); } });
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'ok' });
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'pending' });
  assert.deepEqual(outbox(context.root), ['b.xlsx']);
  const pending = context.ledger.get(`${TASK_ID}|${FOLDER}`);
  assert.deepEqual([pending.status, pending.resultPending, pending.seedMarks], ['ok', true, ['mark-1']]);
  // 同一次投递的回执一直写不进去：只在第一次记日志，不逐轮重复
  assert.equal(logs.at(-1).event, '已生成，回执待补写');
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'reissued' });
  assert.deepEqual(outbox(context.root), ['DONE', 'b.xlsx', 'result.json']);
  assert.equal(logs.at(-1).event, '回执已补写');
  assert.equal(generated, 1);
});

test('重新投递：复制与核对输入之前先让上一次的回执失效，产物留着供内容相同时复用', async (t) => {
  const context = setup(t);
  deliver(context.root);
  let seenDuringStaging = null;
  const watchingIo = { ...context.exchangeIo, stageInputFiles: async (...args) => {
    seenDuringStaging = outbox(context.root);
    return context.exchangeIo.stageInputFiles(...args);
  } };
  const { runner } = customRunner(context, { exchangeIo: watchingIo, runTask: balanceOnlyTask() });
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'ok' });
  assert.deepEqual(seenDuringStaging, []);
  redeliver(context.root);
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'reissued' });
  assert.deepEqual(seenDuringStaging, ['b.xlsx']);
  assert.deepEqual(outbox(context.root), ['DONE', 'b.xlsx', 'result.json']);
});

test('账本读不出来：不处理任务、不动 outbox，停用并提示修复', async (t) => {
  const context = setup(t);
  deliver(context.root);
  const { runner } = customRunner(context, { runTask: balanceOnlyTask() });
  await runner.processFolder(FOLDER, context.root);
  const before = outbox(context.root);
  fs.writeFileSync(context.ledger.filePath, '{broken');
  redeliver(context.root);
  let generated = 0;
  const fresh = customRunner(context, {
    ledger: createTaskLedger({ directory: path.dirname(context.ledger.filePath) }),
    runTask: async (payload) => { generated += 1; return balanceOnlyTask()(payload); }
  });
  const outcome = await fresh.runner.processFolder(FOLDER, context.root);
  assert.deepEqual([outcome.status, outcome.fatal, generated], ['error', true, 0]);
  assert.match(outcome.fatalDetail, /任务账本读不出来/);
  assert.deepEqual(outbox(context.root), before);
  assert.equal(fs.readFileSync(context.ledger.filePath, 'utf8'), '{broken');
  assert.equal(fresh.logs.at(-1).event, '任务账本读不出来');
});

test('被覆盖的原余额记录：成功后另存，重新投递（内容不同）时交给管线；记账本失败时退回上一次的内容；回执带上管线给的说明', async (t) => {
  const context = setup(t);
  deliver(context.root);
  const restoreStore = createSeedRestoreStore({ directory: path.dirname(context.ledger.filePath) });
  const key = `${TASK_ID}|${FOLDER}`;
  const restore = (mark) => [{ fileIdentity: 'citi.json', afterMark: mark, record: { merchantId: '6222', currency: 'USD', billDate: '2026-11-25', endBalance: 1 } }];
  const received = [];
  let step = 0;
  let failLedger = false;
  const ledger = { ...context.ledger, set: (...args) => {
    if (failLedger) throw new Error('ENOSPC');
    return context.ledger.set(...args);
  } };
  const { runner } = customRunner(context, {
    ledger,
    restoreStore,
    runTask: async (payload) => {
      step += 1;
      received.push(payload.previousSeedRestores);
      return balanceOnlyTask({ seedMarks: [`mark-${step}`], seedRestores: restore(`mark-${step}`), resultMessage: step === 1 ? '银行余额账单有部分行未参与校验' : '' })(payload);
    }
  });
  await runner.processFolder(FOLDER, context.root);
  assert.deepEqual(restoreStore.read(key), restore('mark-1'));
  assert.equal(readResult(context.root).message, '银行余额账单有部分行未参与校验');
  assert.equal(context.ledger.get(key).resultMessage, '银行余额账单有部分行未参与校验');
  // 内容不同的重新投递，但账本写不进去：恢复记录退回第一次的内容
  deliver(context.root, { files: { '1-CITI.xls': 'statement-v2' } });
  redeliver(context.root, 1);
  failLedger = true;
  assert.equal((await runner.processFolder(FOLDER, context.root)).status, 'error');
  assert.deepEqual(restoreStore.read(key), restore('mark-1'));
  failLedger = false;
  deliver(context.root, { files: { '1-CITI.xls': 'statement-v3' } });
  redeliver(context.root, 2);
  assert.equal((await runner.processFolder(FOLDER, context.root)).status, 'ok');
  assert.deepEqual(received, [[], restore('mark-1'), restore('mark-1')]);
  assert.deepEqual(restoreStore.read(key), restore('mark-3'));
});

test('READY 已不在（Billflow 已验收或撤回）时不处理', async (t) => {
  const context = setup(t);
  const directory = deliver(context.root);
  fs.rmSync(path.join(directory, 'READY'));
  assert.deepEqual(await context.runner.processFolder(FOLDER, context.root), { status: 'skipped' });
  assert.deepEqual(outbox(context.root), []);
});

// ===== Codex 审查第 2 轮 =====

test('回执待补写时下一轮读不到输入文件：直接按账本里的产物补写回执，不清产物、不改记成失败', async (t) => {
  const context = setup(t);
  deliver(context.root);
  let failResult = true;
  let failStaging = false;
  let staged = 0;
  const io = {
    ...context.exchangeIo,
    writeResult: (...args) => {
      if (failResult) { failResult = false; throw new Error('EBUSY'); }
      return context.exchangeIo.writeResult(...args);
    },
    stageInputFiles: async (...args) => {
      staged += 1;
      if (failStaging) throw new AutomationTaskError('AUTOMATION_INPUT_MISSING', '输入文件读不到');
      return context.exchangeIo.stageInputFiles(...args);
    }
  };
  const { runner } = customRunner(context, { exchangeIo: io, runTask: balanceOnlyTask() });
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'ok' });
  assert.deepEqual(outbox(context.root), ['b.xlsx']);
  failStaging = true;
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'reissued' });
  assert.equal(staged, 1);
  assert.deepEqual(outbox(context.root), ['DONE', 'b.xlsx', 'result.json']);
  const entry = context.ledger.get(`${TASK_ID}|${FOLDER}`);
  assert.deepEqual([entry.status, entry.resultPending, entry.seedMarks], ['ok', false, ['mark-1']]);
});

test('已有结论的投递，之后某一轮 request.json 读不出来：按文件夹名认出是同一次投递，不删回执、不改记成失败', async (t) => {
  const context = setup(t);
  deliver(context.root);
  let failRequest = false;
  let failResult = false;
  const io = {
    ...context.exchangeIo,
    readRequestText: (...args) => {
      if (failRequest) throw new AutomationTaskError('AUTOMATION_REQUEST_UNREADABLE', 'request.json 读不出');
      return context.exchangeIo.readRequestText(...args);
    },
    writeResult: (...args) => {
      if (failResult) { failResult = false; throw new Error('EBUSY'); }
      return context.exchangeIo.writeResult(...args);
    }
  };
  const { runner, logs } = customRunner(context, { exchangeIo: io, runTask: balanceOnlyTask() });
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'ok' });
  const logCount = logs.length;
  failRequest = true;
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'skipped' });
  assert.deepEqual(outbox(context.root), ['DONE', 'b.xlsx', 'result.json']);
  assert.equal(readResult(context.root).status, 'ok');
  assert.equal(context.ledger.get(`${TASK_ID}|${FOLDER}`).status, 'ok');
  assert.equal(context.ledger.get(`|${FOLDER}`), null);
  assert.equal(logs.length, logCount);

  // 回执待补写的投递同样认得出：request.json 读不出也能补写
  failRequest = false;
  failResult = true;
  deliver(context.root, { files: { '1-CITI.xls': 'statement-v2' } });
  redeliver(context.root);
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'ok' });
  assert.equal(context.ledger.get(`${TASK_ID}|${FOLDER}`).resultPending, true);
  failRequest = true;
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'reissued' });
  assert.equal(readResult(context.root).status, 'ok');
});

test('重新投递时上一次的 DONE / result.json 删不掉：这一轮不处理也不记结论，删得掉之后照常处理新投递', async (t) => {
  const context = setup(t);
  deliver(context.root);
  let locked = false;
  const io = { ...context.exchangeIo, invalidateResult: (...args) => {
    if (locked) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    return context.exchangeIo.invalidateResult(...args);
  } };
  let generated = 0;
  const { runner, logs } = customRunner(context, { exchangeIo: io, runTask: async (payload) => { generated += 1; return balanceOnlyTask()(payload); } });
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'ok' });
  const first = context.ledger.get(`${TASK_ID}|${FOLDER}`);
  deliver(context.root, { files: { '1-CITI.xls': 'statement-v2' } });
  redeliver(context.root);
  locked = true;
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'pending' });
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'pending' });
  // 账本仍是上一次投递的结论（没有把新投递记成已结束），日志只提示一次
  assert.deepEqual(context.ledger.get(`${TASK_ID}|${FOLDER}`), first);
  assert.equal(logs.filter((entry) => entry.event === '上一次的回执暂时删不掉').length, 1);
  assert.equal(generated, 1);
  locked = false;
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'ok' });
  assert.equal(generated, 2);
  assert.notEqual(context.ledger.get(`${TASK_ID}|${FOLDER}`).fingerprint, first.fingerprint);
});

test('失败回执写不进 outbox：保持待补写，之后每一轮再试，写成才算这次投递结束（旧的 DONE 不会一直留着）', async (t) => {
  const context = setup(t);
  deliver(context.root);
  let fail = false;
  let locked = false;
  const io = { ...context.exchangeIo, clearOutbox: (...args) => {
    if (locked) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    return context.exchangeIo.clearOutbox(...args);
  } };
  let calls = 0;
  const { runner, logs } = customRunner(context, { exchangeIo: io, runTask: async (payload) => {
    calls += 1;
    if (fail) throw new AutomationTaskError('AUTOMATION_BALANCE_GAP', '余额断档（****5678（USD））');
    return balanceOnlyTask()(payload);
  } });
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'ok' });
  // 重新投递（内容不同）且处理失败；清 outbox 时产物被占用，失败回执写不进去
  fail = true;
  deliver(context.root, { files: { '1-CITI.xls': 'statement-v2' } });
  redeliver(context.root);
  // 第一次清理（重新处理前）就失败：算作任务失败
  locked = true;
  const outcome = await runner.processFolder(FOLDER, context.root);
  assert.equal(outcome.status, 'error');
  const pending = context.ledger.get(`${TASK_ID}|${FOLDER}`);
  assert.deepEqual([pending.status, pending.resultPending, pending.seedMarks], ['error', true, ['mark-1']]);
  assert.match(logs.at(-1).details[0], /result\.json 未能写入 outbox，稍后重试/);
  // 仍被占用：不重新处理、不重复写日志
  const logCount = logs.length;
  const callCount = calls;
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'pending' });
  assert.equal(logs.length, logCount);
  assert.equal(calls, callCount);
  // 占用解除：失败回执写入，旧产物清掉
  locked = false;
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'error' });
  assert.deepEqual(outbox(context.root), ['result.json']);
  assert.equal(readResult(context.root).status, 'error');
  assert.doesNotMatch(readResult(context.root).message, /未能写入/);
  assert.equal(context.ledger.get(`${TASK_ID}|${FOLDER}`).resultPending, false);
  assert.equal(logs.at(-1).event, '失败回执已补写');
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'skipped' });
});

test('覆盖过原记录的标记记进账本并在重新投递时交给管线；恢复文件读不出来时按没有处理（由管线按标记报出缺失）', async (t) => {
  const context = setup(t);
  deliver(context.root);
  const restoreStore = createSeedRestoreStore({ directory: path.dirname(context.ledger.filePath) });
  const key = `${TASK_ID}|${FOLDER}`;
  const restores = [{ fileIdentity: 'citi.json', afterMark: 'mark-1', record: { merchantId: '6222', currency: 'USD', billDate: '2026-11-25', endBalance: 1 } }];
  const received = [];
  const { runner } = customRunner(context, { restoreStore, runTask: async (payload) => {
    received.push([payload.previousSeedMarks, payload.previousSeedRestores, payload.previousSeedRestoreMarks]);
    if (received.length > 1) throw new AutomationTaskError('AUTOMATION_RESTORE_MISSING', '原记录的备份读不出来');
    return balanceOnlyTask({ seedRestores: restores })(payload);
  } });
  await runner.processFolder(FOLDER, context.root);
  assert.deepEqual(context.ledger.get(key).seedRestoreMarks, ['mark-1']);
  // 恢复文件被改坏
  fs.writeFileSync(path.join(restoreStore.directory, fs.readdirSync(restoreStore.directory)[0]), '{broken');
  deliver(context.root, { files: { '1-CITI.xls': 'statement-v2' } });
  redeliver(context.root);
  assert.equal((await runner.processFolder(FOLDER, context.root)).status, 'error');
  assert.deepEqual(received, [[[], [], []], [['mark-1'], [], ['mark-1']]]);
  // 失败后标记仍在账本里：之后的重新投递还能据此核对
  const failed = context.ledger.get(key);
  assert.deepEqual([failed.status, failed.seedMarks, failed.seedRestoreMarks], ['error', ['mark-1'], ['mark-1']]);
});

// ===== Codex 审查第 3 轮 =====

test('同一文件夹留着更早一次无效投递的条目：之后成功的投递在 request.json 一时读不出来时仍被认出，不删回执、不改记成失败', async (t) => {
  const context = setup(t);
  // 第一次投递：request.json 无效，记在只有文件夹名的键下
  deliver(context.root, { requestText: '{bad' });
  let unreadable = false;
  const io = { ...context.exchangeIo, readRequestText: (...args) => {
    if (unreadable) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    return context.exchangeIo.readRequestText(...args);
  } };
  const { runner, logs } = customRunner(context, { exchangeIo: io, runTask: balanceOnlyTask() });
  assert.equal((await runner.processFolder(FOLDER, context.root)).status, 'error');
  assert.equal(context.ledger.get(`|${FOLDER}`).status, 'error');
  // 第二次投递：合法且成功
  deliver(context.root);
  redeliver(context.root);
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'ok' });
  // 同一个 READY 下 request.json 暂时被占用
  unreadable = true;
  const logCount = logs.length;
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'skipped' });
  assert.deepEqual(outbox(context.root), ['DONE', 'b.xlsx', 'result.json']);
  assert.equal(readResult(context.root).status, 'ok');
  assert.equal(context.ledger.get(`${TASK_ID}|${FOLDER}`).status, 'ok');
  assert.equal(logs.length, logCount);
});

test('新投递的 request.json 暂时读不出来（系统错误）：不记失败、不动 outbox，读得出之后照常处理；内容无效才是任务失败', async (t) => {
  const context = setup(t);
  deliver(context.root);
  let unreadable = true;
  const io = { ...context.exchangeIo, readRequestText: (...args) => {
    if (unreadable) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    return context.exchangeIo.readRequestText(...args);
  } };
  const { runner, logs } = customRunner(context, { exchangeIo: io, runTask: balanceOnlyTask() });
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'pending' });
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'pending' });
  assert.deepEqual(outbox(context.root), []);
  assert.deepEqual(context.ledger.entries(), []);
  assert.equal(logs.filter((entry) => entry.event === 'request.json 暂时读不出来').length, 1);
  unreadable = false;
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'ok' });
  assert.equal(readResult(context.root).status, 'ok');
});

test('新投递的 request.json 暂时读不出来：等待之前先让上一次的回执失效，不让旧的成功回执一直留在 outbox', async (t) => {
  const context = setup(t);
  deliver(context.root);
  let unreadable = false;
  const io = { ...context.exchangeIo, readRequestText: (...args) => {
    if (unreadable) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return context.exchangeIo.readRequestText(...args);
  } };
  const { runner, logs } = customRunner(context, { exchangeIo: io, runTask: balanceOnlyTask() });
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'ok' });
  assert.ok(outbox(context.root).includes('DONE'));
  redeliver(context.root);
  unreadable = true;
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'pending' });
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'pending' });
  assert.deepEqual(outbox(context.root).filter((name) => name === 'DONE' || name === 'result.json'), [], '上一次的回执已失效');
  assert.equal(context.ledger.get(`${TASK_ID}|${FOLDER}`).status, 'ok', '上一次的结论与余额标记仍在账本里');
  assert.equal(logs.filter((entry) => entry.event === 'request.json 暂时读不出来').length, 1);
  // 读得出之后（内容没变、产物还在）补写回执；之后同一次投递再读不出来时重新记一次日志（等待记录已清掉）
  unreadable = false;
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'reissued' });
  assert.equal(readResult(context.root).status, 'ok');
});

test('内容相同的重新投递、补写回执失败：记下这次投递，下一轮直接按账本补写，不再读取输入', async (t) => {
  const context = setup(t);
  deliver(context.root);
  let failResult = false;
  let failStaging = false;
  let staged = 0;
  const io = {
    ...context.exchangeIo,
    writeResult: (...args) => {
      if (failResult) { failResult = false; throw new Error('EBUSY'); }
      return context.exchangeIo.writeResult(...args);
    },
    stageInputFiles: async (...args) => {
      staged += 1;
      if (failStaging) throw new AutomationTaskError('AUTOMATION_INPUT_MISSING', '输入文件读不到');
      return context.exchangeIo.stageInputFiles(...args);
    }
  };
  let generated = 0;
  const { runner } = customRunner(context, { exchangeIo: io, runTask: async (payload) => { generated += 1; return balanceOnlyTask()(payload); } });
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'ok' });
  const firstReady = context.ledger.get(`${TASK_ID}|${FOLDER}`).readyMtimeMs;
  redeliver(context.root);
  failResult = true;
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'pending' });
  const pending = context.ledger.get(`${TASK_ID}|${FOLDER}`);
  assert.deepEqual([pending.status, pending.resultPending, pending.readyMtimeMs !== firstReady], ['ok', true, true]);
  assert.deepEqual(outbox(context.root), ['b.xlsx']);
  // 下一轮输入读不到：不受影响
  failStaging = true;
  const stagedBefore = staged;
  assert.deepEqual(await runner.processFolder(FOLDER, context.root), { status: 'reissued' });
  assert.equal(staged, stagedBefore);
  assert.deepEqual(outbox(context.root), ['DONE', 'b.xlsx', 'result.json']);
  assert.equal(generated, 1);
  assert.equal(context.ledger.get(`${TASK_ID}|${FOLDER}`).status, 'ok');
});

test('outbox 里与任务同名的路径不是文件夹：不是等一等就能好的，按任务失败记下并写明原因，不一直静默等待', async (t) => {
  const context = setup(t);
  deliver(context.root);
  fs.mkdirSync(path.join(context.root, 'outbox'), { recursive: true });
  fs.writeFileSync(path.join(context.root, 'outbox', FOLDER), 'not a folder');
  let generated = 0;
  const { runner, logs } = customRunner(context, { runTask: async (payload) => { generated += 1; return balanceOnlyTask()(payload); } });
  const outcome = await runner.processFolder(FOLDER, context.root);
  assert.equal(outcome.status, 'error');
  assert.equal(generated, 0);
  const failure = logs.find((entry) => entry.event === '任务失败');
  assert.match(failure.details[0], /outbox 中与任务同名的路径不是文件夹，无法写入结果/);
  assert.equal(context.ledger.get(`${TASK_ID}|${FOLDER}`).status, 'error');
});

// v3.2.26：交付之后程序退出，重启只补回执、不会再写说明，所以去掉了哪些明细要先写进任务记录
test('去掉旧日期明细的说明在写产物之前就进任务记录，只写一次', async (t) => {
  let eventsBeforeWrite = null;
  const context = setup(t, {
    runTask: async ({ stagingDirectory, deliver: handOver }) => {
      const output = path.join(stagingDirectory, 'output', 'b.xlsx');
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, 'balance');
      const outputs = [{
        get sourcePath() {
          if (!eventsBeforeWrite) eventsBeforeWrite = context.logs.map((entry) => [entry.event, entry.details && entry.details[0]]);
          return output;
        },
        name: 'b.xlsx', billType: 'BALANCE', rows: 1
      }];
      return { outputs: handOver(outputs, { auditNotes: ['去除旧日期明细 · 第 1 个明细文件 第 2 行'] }), notes: ['其他说明'] };
    }
  });
  deliver(context.root);
  assert.deepEqual(await context.runner.processFolder(FOLDER, context.root), { status: 'ok' });
  assert.ok(eventsBeforeWrite.some(([event, detail]) => event === '处理说明' && detail === '去除旧日期明细 · 第 1 个明细文件 第 2 行'));
  assert.equal(context.logs.filter((entry) => String(entry.details).includes('去除旧日期明细')).length, 1, '只写一次');
});

test('去掉旧日期明细的说明写不进任务记录：不交付，按失败处理', async (t) => {
  const context = setup(t, {
    appendLog: (entry, logs) => (String(entry.details).includes('去除旧日期明细') ? false : logs.push(entry)),
    runTask: async ({ stagingDirectory, deliver: handOver }) => {
      const output = path.join(stagingDirectory, 'b.xlsx');
      fs.writeFileSync(output, 'balance');
      return {
        outputs: handOver([{ sourcePath: output, name: 'b.xlsx', billType: 'BALANCE', rows: 1 }], { auditNotes: ['去除旧日期明细 · 第 2 行'] }),
        notes: []
      };
    }
  });
  deliver(context.root);
  assert.equal((await context.runner.processFolder(FOLDER, context.root)).status, 'error');
  assert.equal(outbox(context.root).includes('b.xlsx'), false);
  assert.match(readResult(context.root).message, /没有交付/);
});

test('v3.2.31 分渠道交付：回执与账本带 channel；改了勾选后重新投递相同内容重新生成，没改时只重写回执', async (t) => {
  const deliveryModes = { current: 'by-channel' };
  const context = setup(t, {
    deliveryModes,
    runTask: async ({ stagingDirectory, splitByChannel, deliver: write }) => {
      const file = path.join(stagingDirectory, 'balance.xlsx');
      fs.writeFileSync(file, 'balance');
      const outputs = write(splitByChannel
        ? ['EU', 'US'].map((location) => ({
          sourcePath: file, name: `ZXC-${location}-BALANCE-2026-11-25.xlsx`, billType: 'BALANCE', rows: 1, channel: `ZXC-${location}`
        }))
        : [{ sourcePath: file, name: '2-BALANCE-2026-11-25.xlsx', billType: 'BALANCE', rows: 2 }]);
      return { outputs, notes: [] };
    }
  });
  deliver(context.root);
  assert.equal((await context.runner.processFolder(FOLDER, context.root)).status, 'ok');
  const files = [
    { name: 'ZXC-EU-BALANCE-2026-11-25.xlsx', billType: 'BALANCE', rows: 1, channel: 'ZXC-EU' },
    { name: 'ZXC-US-BALANCE-2026-11-25.xlsx', billType: 'BALANCE', rows: 1, channel: 'ZXC-US' }
  ];
  assert.deepEqual(readResult(context.root).files, files);
  redeliver(context.root, 1);
  assert.equal((await context.runner.processFolder(FOLDER, context.root)).status, 'reissued');
  assert.deepEqual(readResult(context.root).files, files);

  deliveryModes.current = 'merged';
  redeliver(context.root, 2);
  assert.equal((await context.runner.processFolder(FOLDER, context.root)).status, 'ok');
  assert.deepEqual(readResult(context.root).files, [{ name: '2-BALANCE-2026-11-25.xlsx', billType: 'BALANCE', rows: 2 }]);
  assert.deepEqual(outbox(context.root), ['2-BALANCE-2026-11-25.xlsx', 'DONE', 'result.json']);
});
