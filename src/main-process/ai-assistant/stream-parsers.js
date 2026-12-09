'use strict';

// AI助手两种接入的流式解析（v3.2.26，spec §4.5）。纯函数 / 无 IO。
//   - NDJSON：WorkBuddy 命令行 `--output-format stream-json` 的逐行 JSON。
//   - SSE：OpenAI 兼容接口 `stream: true` 的 `data:` 行。
//   两者都要容忍分片落在任意字节上（含多字节字符中间），因此按字节累积后再解码。

const MAX_LINE_BYTES = 4 * 1024 * 1024;
// 单个 SSE 事件（到空行为止的全部 data: 行）的累计上限：服务端一直发 data: 行却不发空行时不能无限攒
const MAX_SSE_EVENT_BYTES = 1024 * 1024;
const MAX_SSE_EVENT_LINES = 2000;

// 把任意分片的字节流切成完整行；超长行丢弃（防止异常输出撑爆内存）。
//   onOverflow：某一行超长被丢弃时通知一次（SSE 据此终止整个流；NDJSON 不关心）。
//   carriageReturn：单独的回车也算一行结束（SSE 允许 CR、LF、CRLF 三种分行；NDJSON 只认 LF）。
function createLineSplitter(onLine, { onOverflow, carriageReturn = false } = {}) {
  let pending = [];
  let pendingBytes = 0;
  let overflow = false;
  // 上一行以回车结束：紧跟着的换行属于同一个 CRLF（可能落在下一个分片里），跳过
  let skipLineFeed = false;

  function emit() {
    if (!overflow && pendingBytes > 0) {
      const text = Buffer.concat(pending, pendingBytes).toString('utf8').replace(/\r$/, '');
      onLine(text);
    } else if (!overflow) {
      onLine('');
    }
    pending = [];
    pendingBytes = 0;
    overflow = false;
  }

  function push(chunk) {
    // fetch 的响应流给的是 Uint8Array（不是 Buffer）：按字节视图接入，不能转成字符串
    let buffer;
    if (Buffer.isBuffer(chunk)) buffer = chunk;
    else if (ArrayBuffer.isView(chunk)) buffer = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    else buffer = Buffer.from(String(chunk === null || chunk === undefined ? '' : chunk), 'utf8');
    // 在原分片上按位置前进；换行、回车的下一个位置各记一次，走过了才往后再找——
    //   否则分片里没有回车时，每切一行都要把剩下的内容重扫一遍。
    let offset = 0;
    let nextFeed = buffer.indexOf(0x0a);
    let nextReturn = carriageReturn ? buffer.indexOf(0x0d) : -1;
    while (offset < buffer.length) {
      if (skipLineFeed) {
        skipLineFeed = false;
        if (buffer[offset] === 0x0a) {
          offset += 1;
          continue;
        }
      }
      if (nextFeed !== -1 && nextFeed < offset) nextFeed = buffer.indexOf(0x0a, offset);
      if (nextReturn !== -1 && nextReturn < offset) nextReturn = buffer.indexOf(0x0d, offset);
      let index = nextFeed;
      let endedByReturn = false;
      if (nextReturn !== -1 && (index === -1 || nextReturn < index)) {
        index = nextReturn;
        endedByReturn = true;
      }
      const piece = buffer.subarray(offset, index === -1 ? buffer.length : index);
      if (!overflow) {
        if (pendingBytes + piece.length > MAX_LINE_BYTES) {
          overflow = true;
          if (typeof onOverflow === 'function') onOverflow();
          pending = [];
          pendingBytes = 0;
        } else if (piece.length) {
          pending.push(piece);
          pendingBytes += piece.length;
        }
      }
      if (index === -1) return;
      emit();
      skipLineFeed = endedByReturn;
      offset = index + 1;
    }
  }

  function flush() {
    if (pendingBytes > 0 || overflow) emit();
  }

  return Object.freeze({ flush, push });
}

function createNdjsonParser(onMessage) {
  return createLineSplitter((line) => {
    const text = line.trim();
    if (!text || text[0] !== '{') return;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (_error) {
      return;
    }
    if (parsed && typeof parsed === 'object') onMessage(parsed);
  });
}

function textFromContentBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

// 解释 WorkBuddy 命令行的消息序列。官方文档未给出流式事件的完整格式，因此：
//   - 有逐字增量（stream_event → content_block_delta → text_delta）就用增量；
//   - 没有增量时退回整条 assistant 消息；两者都没有时退回最终 result 的文本。
//   onSessionId 只在第一次见到会话 ID 时调用；之后的消息带着不同的 ID 时调用 onSessionConflict（先于该消息的正文）。
function createWorkbuddyStreamInterpreter({ onDelta, onSessionId, onSessionConflict }) {
  let sessionId = '';
  let emittedAny = false;
  let partialSinceAssistant = false;
  let errorMessage = '';
  let sawResult = false;

  function emit(text) {
    if (typeof text !== 'string' || !text) return;
    emittedAny = true;
    onDelta(text);
  }

  function noteSessionId(value) {
    if (typeof value !== 'string' || !value) return;
    if (sessionId) {
      if (value !== sessionId && typeof onSessionConflict === 'function') onSessionConflict(value);
      return;
    }
    sessionId = value;
    if (typeof onSessionId === 'function') onSessionId(value);
  }

  function handle(message) {
    noteSessionId(message.session_id);
    if (message.type === 'stream_event') {
      const event = message.event || {};
      const delta = event.delta || {};
      if (event.type === 'content_block_delta' && delta.type === 'text_delta') {
        partialSinceAssistant = true;
        emit(delta.text);
      }
      return;
    }
    if (message.type === 'assistant') {
      const text = textFromContentBlocks(message.message && message.message.content);
      // 已经逐字推过的内容，整条消息到达时不再重复
      if (!partialSinceAssistant) emit(text);
      partialSinceAssistant = false;
      return;
    }
    if (message.type === 'result') {
      sawResult = true;
      const failed = message.is_error === true
        || (typeof message.subtype === 'string' && message.subtype !== 'success');
      if (failed) {
        errorMessage = typeof message.result === 'string' && message.result.trim()
          ? message.result.trim()
          : (typeof message.error === 'string' && message.error.trim() ? message.error.trim() : '模型服务返回了错误');
        return;
      }
      if (!emittedAny && typeof message.result === 'string') emit(message.result);
    }
  }

  return Object.freeze({
    handle,
    summary: () => ({ emittedAny, errorMessage, sawResult, sessionId })
  });
}

// OpenAI 兼容流式响应：每个事件是若干 `data:` 行，空行结束；`data: [DONE]` 表示结束。
function createSseParser({ onDelta, onDone, onError }) {
  let dataLines = [];
  let dataBytes = 0;
  let done = false;
  let overflowed = false;
  // 服务端给出的结束原因（choices[0].finish_reason，取最后一个非空的）：stop 是正常答完，length、content_filter 是没写完
  let finishReason = '';
  // 整条流最前面的一个 UTF-8 BOM 按 SSE 规范去掉，只看第一行（按字节攒成整行再解码，BOM 跨分片也在这一行里）
  let atStreamStart = true;

  function dispatch() {
    if (!dataLines.length) return;
    const data = dataLines.join('\n');
    dataLines = [];
    dataBytes = 0;
    if (done) return;
    if (data.trim() === '[DONE]') {
      done = true;
      if (typeof onDone === 'function') onDone();
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(data);
    } catch (_error) {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    if (parsed.error) {
      const message = typeof parsed.error === 'string'
        ? parsed.error
        : (parsed.error && typeof parsed.error.message === 'string' ? parsed.error.message : '模型服务返回了错误');
      if (typeof onError === 'function') onError(message);
      return;
    }
    const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : null;
    if (choice && typeof choice.finish_reason === 'string' && choice.finish_reason) finishReason = choice.finish_reason;
    const content = choice && choice.delta ? choice.delta.content : null;
    if (typeof content === 'string' && content) onDelta(content);
  }

  const splitter = createLineSplitter((rawLine) => {
    const line = atStreamStart && rawLine.startsWith('\uFEFF') ? rawLine.slice(1) : rawLine;
    atStreamStart = false;
    if (line === '') {
      dispatch();
      return;
    }
    if (line.startsWith(':')) return;
    if (!line.startsWith('data:') || overflowed) return;
    const value = line.slice(5).replace(/^ /, '');
    // 按 UTF-8 字节数计，超限即放弃整个流：调用方据 isOverflowed() 终止请求
    const valueBytes = Buffer.byteLength(value, 'utf8');
    if (dataLines.length + 1 > MAX_SSE_EVENT_LINES || dataBytes + valueBytes > MAX_SSE_EVENT_BYTES) {
      overflowed = true;
      dataLines = [];
      dataBytes = 0;
      return;
    }
    dataLines.push(value);
    dataBytes += valueBytes;
  }, {
    carriageReturn: true,
    // 单行就超过了行长上限（已被丢弃）：同样算整个流格式不对，不能把缺了一段的回复当成功
    onOverflow: () => {
      overflowed = true;
      atStreamStart = false;
      dataLines = [];
      dataBytes = 0;
    }
  });

  return Object.freeze({
    push: (chunk) => splitter.push(chunk),
    flush() {
      splitter.flush();
      dispatch();
    },
    finishReason: () => finishReason,
    isDone: () => done,
    isOverflowed: () => overflowed
  });
}

module.exports = {
  MAX_SSE_EVENT_BYTES,
  MAX_SSE_EVENT_LINES,
  createLineSplitter,
  createNdjsonParser,
  createSseParser,
  createWorkbuddyStreamInterpreter,
  textFromContentBlocks
};
