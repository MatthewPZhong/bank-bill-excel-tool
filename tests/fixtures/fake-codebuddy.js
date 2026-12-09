#!/usr/bin/env node
'use strict';

// 单测用的假 WorkBuddy 命令行（tests/unit/main-process/ai-assistant/providers/workbuddy-cli.test.js）。
//   读完 stdin 后，按 FAKE_CODEBUDDY_MODE 输出 stream-json（NDJSON）。
//   环境变量：
//     FAKE_CODEBUDDY_MODE        见下方 MODES；缺省为 stream
//     FAKE_CODEBUDDY_RECORD      若设置，把 { argv, stdin, cwd, pid } 写到该文件（读完 stdin 后、输出前）
//     FAKE_CODEBUDDY_SESSION_ID  init 消息里的 session_id；缺省 sess-fake-001
//     FAKE_CODEBUDDY_DELTAS      JSON 数组，流式增量的分段；缺省 ["你好", "，", "世界"]

const fs = require('node:fs');

const mode = process.env.FAKE_CODEBUDDY_MODE || 'stream';
const sessionId = process.env.FAKE_CODEBUDDY_SESSION_ID || 'sess-fake-001';
const deltas = process.env.FAKE_CODEBUDDY_DELTAS ? JSON.parse(process.env.FAKE_CODEBUDDY_DELTAS) : ['你好', '，', '世界'];
const fullText = deltas.join('');

function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const init = () => write({ type: 'system', subtype: 'init', session_id: sessionId, tools: [] });
const delta = (text) => write({
  type: 'stream_event',
  session_id: sessionId,
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }
});
const assistant = (text) => write({
  type: 'assistant',
  session_id: sessionId,
  message: { role: 'assistant', content: [{ type: 'text', text }] }
});
const result = (fields) => write({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, ...fields });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function hang() {
  setInterval(() => {}, 1000);
}

const MODES = {
  // 正常流式：逐段增量 → 整条 assistant 消息 → result
  async stream() {
    init();
    for (const text of deltas) {
      delta(text);
      await pause(15);
    }
    assistant(fullText);
    result({ result: fullText });
  },
  // 没有增量事件，只有整条 assistant 消息
  async 'assistant-only'() {
    init();
    assistant(fullText);
    result({ result: fullText });
  },
  // 只有最终 result
  async 'result-only'() {
    init();
    result({ result: fullText });
  },
  // 正常退出但没有任何文字
  async empty() {
    init();
    result({ result: '' });
  },
  // 模型侧报错：result 带 is_error，退出码 1
  async 'model-error'() {
    init();
    result({ subtype: 'error_during_execution', is_error: true, result: process.env.FAKE_CODEBUDDY_ERROR_TEXT || '额度不足，请稍后再试' });
    process.exitCode = 1;
  },
  // 命令行自身异常：只有 stderr，退出码 3
  async crash() {
    process.stderr.write(process.env.FAKE_CODEBUDDY_ERROR_TEXT || 'fatal: 配置文件损坏\n  at line 1\n');
    process.exitCode = 3;
  },
  // 输出一段增量后挂起不退出
  async hang() {
    init();
    delta(deltas[0]);
    hang();
  },
  // 同上，且忽略 SIGTERM（只能被 SIGKILL 结束）
  async 'hang-ignore-term'() {
    process.on('SIGTERM', () => {});
    init();
    delta(deltas[0]);
    hang();
  },
  // 启动器：真正干活的是它派生的进程（继承输出管道、忽略 SIGTERM，把自己的 PID 写到 FAKE_CODEBUDDY_WORKER_PID_FILE）
  async launcher() {
    init();
    delta(deltas[0]);
    const { spawn } = require('node:child_process');
    spawn(process.execPath, ['-e', `
      process.on('SIGTERM', () => {});
      require('node:fs').writeFileSync(process.env.FAKE_CODEBUDDY_WORKER_PID_FILE, String(process.pid));
      setInterval(() => {}, 1000);
    `], { stdio: ['ignore', 'inherit', 'inherit'] });
    hang();
  },
  // 启动器自己马上退出，回复由它派生的进程稍后写出（继承输出管道）；FAKE_CODEBUDDY_WORKER_HANG=1 时那个进程一直不结束
  async 'launcher-exits'() {
    const { spawn } = require('node:child_process');
    const worker = spawn(process.execPath, ['-e', `
      const fs = require('node:fs');
      if (process.env.FAKE_CODEBUDDY_WORKER_PID_FILE) fs.writeFileSync(process.env.FAKE_CODEBUDDY_WORKER_PID_FILE, String(process.pid));
      const write = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
      if (process.env.FAKE_CODEBUDDY_WORKER_HANG === '1') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
      else setTimeout(() => {
        write({ type: 'system', subtype: 'init', session_id: ${JSON.stringify(sessionId)}, tools: [] });
        write({ type: 'stream_event', session_id: ${JSON.stringify(sessionId)}, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '稍后才到的回复' } } });
        write({ type: 'result', subtype: 'success', is_error: false, session_id: ${JSON.stringify(sessionId)}, result: '稍后才到的回复' });
      }, 500);
    `], { stdio: ['ignore', 'inherit', 'inherit'] });
    worker.unref();
  },
  // 启动器派生的进程不继承输出管道、忽略 SIGTERM（把 PID 写到 FAKE_CODEBUDDY_WORKER_PID_FILE）；启动器自己照常响应信号
  async 'launcher-silent-worker'() {
    init();
    delta(deltas[0]);
    const { spawn } = require('node:child_process');
    spawn(process.execPath, ['-e', `
      process.on('SIGTERM', () => {});
      require('node:fs').writeFileSync(process.env.FAKE_CODEBUDDY_WORKER_PID_FILE, String(process.pid));
      setInterval(() => {}, 1000);
    `], { stdio: 'ignore' });
    hang();
  },
  // init 报的是要求的会话，之后的正文却标着另一个会话
  async 'session-switch'() {
    init();
    write({ type: 'assistant', session_id: 'sess-someone-else', message: { role: 'assistant', content: [{ type: 'text', text: '另一个会话的内容' }] } });
    hang();
  },
  // 正常回复，但整段输出里都没有 session_id
  async 'no-session'() {
    write({ type: 'system', subtype: 'init', tools: [] });
    for (const text of deltas) {
      write({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
    }
    write({ type: 'result', subtype: 'success', is_error: false, result: fullText });
  },
  // 一直不输出；收到 SIGTERM 后才补发带会话 ID 的 init 消息再退出（被停止的轮次迟到的会话 ID）
  async 'late-init'() {
    process.on('SIGTERM', () => {
      init();
      setTimeout(() => process.exit(0), 50);
    });
    hang();
  },
  // 收到 SIGTERM 后还继续往外写增量，再过一会儿才退出
  async 'late-output'() {
    process.on('SIGTERM', () => {
      delta('停止之后的内容');
      setTimeout(() => process.exit(0), 50);
    });
    init();
    delta(deltas[0]);
    hang();
  }
};

const stdinChunks = [];
process.stdin.on('data', (chunk) => stdinChunks.push(chunk));
process.stdin.on('end', () => {
  if (process.env.FAKE_CODEBUDDY_RECORD) {
    fs.writeFileSync(process.env.FAKE_CODEBUDDY_RECORD, JSON.stringify({
      argv: process.argv.slice(2),
      stdin: Buffer.concat(stdinChunks).toString('utf8'),
      cwd: process.cwd(),
      pid: process.pid
    }));
  }
  const run = MODES[mode];
  if (!run) {
    process.stderr.write(`unknown FAKE_CODEBUDDY_MODE: ${mode}\n`);
    process.exitCode = 64;
    return;
  }
  run().catch((error) => {
    process.stderr.write(`${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 70;
  });
});
