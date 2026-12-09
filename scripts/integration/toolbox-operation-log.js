'use strict';
// 工具箱操作留痕：合并、按字段值拆分、多文件拆分在开始时各记一条「开始」，失败与 0 命中各记一条「失败」。
//   程序闪退后只能靠日志里「有开始、没有成功或失败」的那条定位出事的操作，所以开始记录必须先于生成写入；
//   开始记录只含规模与内存，不含源路径、字段名与取值；失败记录只含固定分类（调用方给出的固定原因、
//   错误类型、错误代码、后台任务退出码、耗时），界面上的失败文案与明细行一律不写入日志。
//   执行 Main 原始 prepare / execute 与真实生成、发布（夹具见 tests/helpers/toolbox-main-handlers.js），只把日志函数换成收集器。
// 用法：node scripts/integration/toolbox-operation-log.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadHandlers, setup, generators } = require('../../tests/helpers/toolbox-main-handlers');
const { dispatchLargeSplit } = require('../../src/main-process/toolbox-large-split-dispatch');

const FIELD = '敏感字段名';
const VALUE_A = '敏感取值甲';
const VALUE_B = '敏感取值乙';
const SOURCE_TEXT = `${FIELD},Amount\n${VALUE_A},1\n${VALUE_B},2\n`;

const cleanups = [];
const checks = [];
function check(name, fn) { checks.push({ name, fn }); }

// 夹具的读取上下文在 loadHandlers 时取源文件快照，所以先改写源文件再加载。
function prepare(kind, extra = {}) {
  const env = setup((fn) => cleanups.push(fn));
  fs.writeFileSync(env.source, SOURCE_TEXT);
  const records = [];
  const handlers = loadHandlers(env, {
    showImportOpenDialog: async (scopeName) => ({ canceled: false,
      filePaths: [kind === 'merge' && scopeName === 'toolbox' ? env.source : env.output] }),
    appendActivityLogEntry: (entry) => { records.push(entry); },
    ...extra
  });
  return { env, records, ...handlers };
}
const messages = (records) => records.map((record) => record.message);
function startRecord(records, label) {
  const starts = records.filter((record) => record.message === `工具箱${label}开始`);
  assert.equal(starts.length, 1, `应恰有一条「${label}开始」：${JSON.stringify(messages(records))}`);
  assert.deepEqual([starts[0].level, starts[0].source, starts[0].domain], ['info', 'main', 'toolbox']);
  return starts[0];
}
function assertStartHasNoSourceFacts(record, env) {
  const text = record.details.join('\n');
  for (const secret of [env.root, path.basename(env.source), FIELD, VALUE_A, VALUE_B, 'Amount']) {
    assert.equal(text.includes(secret), false, `开始记录不应包含「${secret}」：${text}`);
  }
  assert.match(text, /输入文件数：1/);
  assert.match(text, /输入类型：csv×1/);
  assert.match(text, new RegExp(`输入总字节数：${Buffer.byteLength(SOURCE_TEXT)}(\\n|$)`));
  assert.match(text, /主进程内存：常驻 \d+ MB，堆已用 \d+ MB/);
}
function failureRecord(records, label, level) {
  const failures = records.filter((record) => record.message === `工具箱${label}失败`);
  assert.equal(failures.length, 1, `应恰有一条「${label}失败」：${JSON.stringify(messages(records))}`);
  assert.deepEqual([failures[0].level, failures[0].domain], [level, 'toolbox']);
  return failures[0];
}
const singlePayload = (env, field, values) => ({ sourceFilePath: env.source, splitReadToken: 't', field, values });

check('合并表格：先记「开始」再记「成功」，开始记录不含源路径与表头', async () => {
  const { env, records, run } = prepare('merge');
  const { result } = await run('toolbox:merge');
  assert.equal(result.status, 'success', JSON.stringify(result));
  assertStartHasNoSourceFacts(startRecord(records, '合并表格'), env);
  assert.deepEqual(messages(records), ['工具箱合并表格开始', '工具箱合并表格成功']);
});

check('按字段值拆分：「开始」含拆分方式、读取行数与选中值数，不含字段名与取值', async () => {
  const { env, records, run } = prepare('single');
  const { result } = await run('toolbox:split:export', singlePayload(env, FIELD, [VALUE_A]));
  assert.equal(result.status, 'success', JSON.stringify(result));
  const start = startRecord(records, '拆分表格');
  assertStartHasNoSourceFacts(start, env);
  const text = start.details.join('\n');
  assert.match(text, /拆分方式：按字段值拆分/);
  assert.match(text, /读取阶段数据行数：2/);
  assert.match(text, /选中值数：1/);
  assert.deepEqual(messages(records), ['工具箱拆分表格开始', '工具箱拆分表格成功']);
});

check('多文件拆分：「开始」含分组数，不含字段名、取值与分组文件名', async () => {
  const { env, records, run } = prepare('multiple');
  const { result } = await run('toolbox:split:export', { sourceFilePath: env.source, splitReadToken: 't', mode: 'multiple',
    groups: [{ fileName: '分组文件甲.xlsx', field: FIELD, values: [VALUE_A] }, { fileName: '分组文件乙.xlsx', field: FIELD, values: [VALUE_B] }] });
  assert.equal(result.status, 'success', JSON.stringify(result));
  const start = startRecord(records, '拆分表格');
  assertStartHasNoSourceFacts(start, env);
  const text = start.details.join('\n');
  assert.match(text, /拆分方式：多文件拆分/);
  assert.match(text, /分组数：2/);
  assert.equal(text.includes('分组文件'), false);
  assert.deepEqual(messages(records), ['工具箱拆分表格开始', '工具箱多文件拆分成功']);
});

check('「开始」先于生成写入：生成函数被调用时日志里已有开始记录', async () => {
  let seenAtGeneration = null;
  const { env, records, run } = prepare('single', {
    exportToolboxFilter: async (...args) => {
      seenAtGeneration = messages(records).slice();
      return generators.exportToolboxFilter(...args);
    }
  });
  const { result } = await run('toolbox:split:export', singlePayload(env, FIELD, [VALUE_A]));
  assert.equal(result.status, 'success', JSON.stringify(result));
  assert.deepEqual(seenAtGeneration, ['工具箱拆分表格开始']);
});

check('经真实 worker 生成：开始与成功之间多一条「后台任务资源记录」，只含内存与耗时数字', async () => {
  for (const [kind, label, channel, payload] of [
    ['single', '拆分表格', 'toolbox:split:export', (env) => singlePayload(env, FIELD, [VALUE_A])],
    ['merge', '合并表格', 'toolbox:merge', () => undefined]
  ]) {
    const { env, records, run } = prepare(kind, { dispatchLargeSplit });
    // eslint-disable-next-line no-await-in-loop
    const { result } = await run(channel, payload(env));
    assert.equal(result.status, 'success', JSON.stringify(result));
    assert.deepEqual(messages(records), [`工具箱${label}开始`, `工具箱${label}后台任务资源记录`, `工具箱${label}成功`]);
    const record = records[1];
    assert.deepEqual([record.level, record.source, record.domain], ['info', 'main', 'toolbox']);
    assert.equal(record.details.length, 3);
    assert.match(record.details[0], /^后台任务堆峰值：\d+ MB（上限 \d+ MB）$/);
    assert.match(record.details[1], /^进程常驻内存峰值：\d+ MB$/);
    assert.match(record.details[2], /^后台任务耗时：\d+ 毫秒$/);
  }
});

check('资源记录日志自身抛错：不影响经真实 worker 的生成结果', async () => {
  const throwing = (entry) => { if (/资源记录$/.test(entry.message)) throw new Error('日志盘已满'); };
  const { env, run } = prepare('single', { dispatchLargeSplit, appendActivityLogEntry: throwing });
  const { result } = await run('toolbox:split:export', singlePayload(env, FIELD, [VALUE_A]));
  assert.equal(result.status, 'success', JSON.stringify(result));
});

check('字段不存在：记一条 error 级「失败」，只有错误类型与耗时，界面文案不变', async () => {
  const { records, env, run } = prepare('single');
  const missingField = '不存在的敏感字段';
  const { result } = await run('toolbox:split:export', singlePayload(env, missingField, ['x']));
  assert.equal(result.status, 'failed', JSON.stringify(result));
  assert.ok(result.message.includes(missingField), '界面上的失败文案仍带字段名');
  startRecord(records, '拆分表格');
  const failure = failureRecord(records, '拆分表格', 'error');
  // 该错误不带 code：日志里不出现空的「错误代码」行；失败文案不写入日志。
  assert.equal(result.code, undefined);
  assert.equal(failure.details.length, 3, failure.details.join('\n'));
  assert.equal(failure.details[0], '错误类型：ToolboxSplitFieldNotFoundError');
  assert.match(failure.details[1], /^耗时：\d+ 毫秒$/);
  assert.equal(failure.details[2], `界面提示的失败文案与 ${result.detailLines.length} 行明细未写入日志`);
  assert.equal(failure.details.join('\n').includes(missingField), false);
  assert.deepEqual(messages(records), ['工具箱拆分表格开始', '工具箱拆分表格失败']);
  assert.deepEqual(fs.readdirSync(env.output), [], '失败后输出目录不留文件');
});

check('合并表头不一致：界面明细带两份表头，日志只记错误类型与行数，不含表头、文件名与路径', async () => {
  const env = setup((fn) => cleanups.push(fn));
  // 没有表头的文件会把第一行数据当作表头：表头行本身就可能是账号与金额。
  const other = path.join(path.dirname(env.source), '另一份敏感文件名.csv');
  fs.writeFileSync(env.source, '6222020000000001,1888.66\n6222020000000002,2.00\n');
  fs.writeFileSync(other, '6222020000000003,9777.55\n6222020000000004,4.00\n');
  const records = [];
  const { run } = loadHandlers(env, {
    showImportOpenDialog: async (scopeName) => ({ canceled: false,
      filePaths: scopeName === 'toolbox' ? [env.source, other] : [env.output] }),
    appendActivityLogEntry: (entry) => { records.push(entry); }
  });
  const { result } = await run('toolbox:merge', undefined);
  assert.equal(result.status, 'failed', JSON.stringify(result));
  assert.ok(result.detailLines.some((line) => line.includes('6222020000000003')), '界面明细仍带表头');
  const failure = failureRecord(records, '合并表格', 'error');
  const text = failure.details.join('\n');
  for (const secret of ['6222020000000001', '6222020000000003', '1888.66', '9777.55',
    path.basename(env.source), path.basename(other), env.root]) {
    assert.equal(text.includes(secret), false, `失败记录不应包含「${secret}」：${text}`);
  }
  assert.equal(failure.details[0], '错误类型：ToolboxHeaderMismatchError');
  assert.equal(failure.details.at(-1), `界面提示的失败文案与 ${result.detailLines.length} 行明细未写入日志`);
  assert.equal(failure.details.some((line) => line.startsWith('原因：')), false, '没有固定原因时不写原因行');
});

check('开始记录的输入类型只有固定类别：扩展名里的任意文本（类型校验之前就会记开始日志）不写入日志', async () => {
  const env = setup((fn) => cleanups.push(fn));
  // 扩展名是文件名的一部分，可以写成任意内容（这里像一个账号）。
  const odd = path.join(path.dirname(env.source), 'input.6222020000000009');
  const bare = path.join(path.dirname(env.source), 'noextension');
  const upper = path.join(path.dirname(env.source), 'UPPER.CSV');
  for (const filePath of [odd, bare, upper]) fs.writeFileSync(filePath, SOURCE_TEXT);
  const records = [];
  const { run } = loadHandlers(env, {
    showImportOpenDialog: async (scopeName) => ({ canceled: false,
      filePaths: scopeName === 'toolbox' ? [env.source, odd, bare, upper] : [env.output] }),
    appendActivityLogEntry: (entry) => { records.push(entry); }
  });
  const { result } = await run('toolbox:merge', undefined);
  assert.equal(result.status, 'failed', JSON.stringify(result));
  const text = startRecord(records, '合并表格').details.join('\n');
  assert.match(text, /输入文件数：4/);
  assert.match(text, /输入类型：csv×2、其他×1、无扩展名×1(\n|$)/);
  const logged = JSON.stringify(records);
  for (const secret of ['6222020000000009', 'noextension', 'UPPER', path.basename(env.source)]) {
    assert.equal(logged.includes(secret), false, `日志不应包含「${secret}」：${logged}`);
  }
});

check('失败文案里未加引号的金额、表名与路径：界面照常收到，日志一个字都不写', async () => {
  // 仿照样式预算超限（把来源单元格序列化进文案）与重复工作表名（直接拼接表名）这两类文案。
  const leaking = '工具箱输出样式预算超限：numFmt 预计 9，预算 8（来源：{"cachedValue":12345.67,"decodedSemanticValue":12345.67}）；工作表 敏感表名 重复；/Users/someone/账单 目录/源.xlsx';
  const { env, records, run } = prepare('single', {
    exportToolboxFilter: async () => {
      throw Object.assign(new Error(leaking), { name: 'ToolboxStyleBudgetError', code: 'TOOLBOX_STYLE_BUDGET_EXCEEDED',
        detailLines: ['来源单元格：12345.67'] });
    }
  });
  const { result } = await run('toolbox:split:export', singlePayload(env, FIELD, [VALUE_A]));
  assert.deepEqual([result.status, result.message, result.code], ['failed', leaking, 'TOOLBOX_STYLE_BUDGET_EXCEEDED']);
  const failure = failureRecord(records, '拆分表格', 'error');
  assert.equal(failure.details.length, 4, failure.details.join('\n'));
  assert.deepEqual(failure.details.slice(0, 2), ['错误类型：ToolboxStyleBudgetError', '错误代码：TOOLBOX_STYLE_BUDGET_EXCEEDED']);
  assert.match(failure.details[2], /^耗时：\d+ 毫秒$/);
  assert.equal(failure.details[3], '界面提示的失败文案与 1 行明细未写入日志');
  const text = JSON.stringify(failure);
  for (const secret of ['12345.67', '敏感表名', 'someone', '账单', '样式预算']) {
    assert.equal(text.includes(secret), false, `失败记录不应包含「${secret}」：${text}`);
  }
});

check('错误类型或代码不是标识符形态（可能混入数据）时不写入日志；后台任务退出码照记', async () => {
  // 派发层自己构造的错误（worker 异常退出）不经序列化，直接由派发的 promise 拒绝。
  const failure0 = Object.assign(new Error('后台任务异常退出'), { name: '账号 6222020000000001', code: '金额 12345.67', workerExitCode: 134 });
  const { env, records, run } = prepare('single', {
    dispatchLargeSplit: () => {
      const promise = Promise.reject(failure0);
      const closed = promise.then(() => null, () => ({ spawned: true, exitCode: 134 }));
      return { promise, closed, cancel() {} };
    }
  });
  const { result } = await run('toolbox:split:export', singlePayload(env, FIELD, [VALUE_A]));
  assert.equal(result.status, 'failed');
  const failure = failureRecord(records, '拆分表格', 'error');
  assert.equal(failure.details[0], '后台任务退出码：134');
  const text = JSON.stringify(failure);
  assert.equal(text.includes('6222020000000001') || text.includes('12345.67'), false, text);
});

check('准备阶段直接拒绝（未选字段、未选取值）：各记一条 warning 级「失败」与固定原因，不记「开始」', async () => {
  for (const [field, values, reason] of [['', [VALUE_A], '未选择拆分字段'], [FIELD, [], '未选择取值']]) {
    const { env, records, run } = prepare('single');
    // eslint-disable-next-line no-await-in-loop
    const { result } = await run('toolbox:split:export', singlePayload(env, field, values));
    assert.equal(result.status, 'failed', JSON.stringify(result));
    assert.deepEqual(result.detailLines, []);
    assert.deepEqual(messages(records), ['工具箱拆分表格失败']);
    const failure = failureRecord(records, '拆分表格', 'warning');
    assert.deepEqual(failure.details, [`原因：${reason}`, '界面提示的失败文案与 0 行明细未写入日志']);
  }
});

check('0 命中：记一条 warning 级「失败」，不生成文件', async () => {
  const { records, env, run } = prepare('single');
  const { result } = await run('toolbox:split:export', singlePayload(env, FIELD, ['源文件里没有的值']));
  assert.deepEqual([result.status, result.message], ['failed', '所选值在源文件中无匹配行，未生成文件']);
  const failure = failureRecord(records, '拆分表格', 'warning');
  assert.equal(failure.details[0], '原因：所选值无匹配行');
  assert.match(failure.details[1], /^耗时：\d+ 毫秒$/);
  assert.deepEqual(messages(records), ['工具箱拆分表格开始', '工具箱拆分表格失败']);
  assert.deepEqual(fs.readdirSync(env.output), []);
});

check('开始 / 失败日志自身抛错：不拦住生成，也不改写失败结果', async () => {
  // 只让本次新增的两类记录抛错；成功日志在发布之后写入，属于既有行为，不在此改变。
  const throwing = (entry) => { if (/开始$|失败$/.test(entry.message)) throw new Error('日志盘已满'); };
  const ok = prepare('single', { appendActivityLogEntry: throwing });
  const success = await ok.run('toolbox:split:export', singlePayload(ok.env, FIELD, [VALUE_A]));
  assert.equal(success.result.status, 'success', JSON.stringify(success.result));
  const failed = prepare('single', { appendActivityLogEntry: throwing });
  const { result } = await failed.run('toolbox:split:export', singlePayload(failed.env, FIELD, ['源文件里没有的值']));
  assert.deepEqual([result.status, result.message], ['failed', '所选值在源文件中无匹配行，未生成文件']);
});

(async () => {
  console.log('==== 工具箱操作留痕 集成验证 ====');
  let passed = 0;
  const failures = [];
  try {
    for (const { name, fn } of checks) {
      try {
        await fn();
        passed += 1;
        console.log(`PASS ${name}`);
      } catch (error) {
        failures.push(name);
        console.log(`FAIL ${name}\n  ${error && error.stack ? error.stack : error}`);
      }
    }
  } finally {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  }
  console.log(`\n==== ${passed}/${checks.length} ${failures.length ? 'FAIL' : 'PASS'} ====`);
  if (failures.length) {
    console.error('FAILURES', failures);
    process.exitCode = 1;
  }
})().catch((error) => { console.error('FAILURES', error); process.exitCode = 1; });
