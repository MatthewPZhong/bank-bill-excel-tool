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
const { createTaskLedger } = require('../../../../src/main-process/billflow-automation/task-ledger');

const FOLDER = '2026-11-25_Citi_d55dd374_151500';
const TASK_ID = 'd55dd374-37cb-49e1-bc66-6f3f94316aae';

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function setup(t, { runTask } = {}) {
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
    log: { append: (entry) => logs.push(entry) },
    getStagingRoot: () => stagingRoot,
    getRuleVersion: () => '3.2.25',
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

test('READY 已不在（Billflow 已验收或撤回）时不处理', async (t) => {
  const context = setup(t);
  const directory = deliver(context.root);
  fs.rmSync(path.join(directory, 'READY'));
  assert.deepEqual(await context.runner.processFolder(FOLDER, context.root), { status: 'skipped' });
  assert.deepEqual(outbox(context.root), []);
});
