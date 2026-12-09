'use strict';

// AI助手接入二：直连 OpenAI 兼容网关（v3.2.26，spec §4.5）。
//   POST {baseUrl}/chat/completions，stream: true，按 SSE 逐段读取。
//   - 只发送用户在浮窗里输入的文字和本次展开期间的对话历史，不附带任何应用数据。
//   - API Key 只在发请求时取出，不写日志，不出现在错误信息里。

const { createSseParser } = require('../stream-parsers');
const { AssistantProviderError, TURN_TIMEOUT_MS } = require('./workbuddy-cli');
const { isSecureGatewayUrl } = require('../settings');

const MAX_ERROR_BODY_BYTES = 2048;
const MAX_ERROR_TEXT_LENGTH = 200;

// 模型服务返回的错误文本会显示在浮窗里：有的网关会在鉴权失败时回显提交的 Key，显示前一律抹掉。
function scrubSecret(text, secret) {
  const source = String(text === null || text === undefined ? '' : text);
  if (!secret) return source;
  return source.split(secret).join('***');
}

function buildChatCompletionsUrl(baseUrl) {
  const trimmed = String(baseUrl || '').replace(/\/+$/, '');
  return /\/chat\/completions$/.test(trimmed) ? trimmed : `${trimmed}/chat/completions`;
}

// 最多读 MAX_ERROR_BODY_BYTES 字节就停止并放弃剩余正文：错误页可能很大，也可能一直不结束。
async function readLimitedBody(response) {
  if (!response.body || typeof response.body.getReader !== 'function') return '';
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < MAX_ERROR_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      chunks.push(chunk.subarray(0, MAX_ERROR_BODY_BYTES - total));
      total += chunk.length;
    }
  } finally {
    try { await reader.cancel(); } catch (_error) { /* 连接已断开 */ }
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readErrorMessage(response, apiKey) {
  try {
    const text = await readLimitedBody(response);
    try {
      const parsed = JSON.parse(text);
      const message = parsed && parsed.error && (typeof parsed.error === 'string' ? parsed.error : parsed.error.message);
      if (typeof message === 'string' && message.trim()) return scrubSecret(message.trim(), apiKey).slice(0, MAX_ERROR_TEXT_LENGTH);
    } catch (_error) {
      // 不是完整 JSON（含被截断的）就不展示响应正文
    }
  } catch (_error) {
    // 读不到正文只报状态码
  }
  return '';
}

function createOpenAiGatewayProvider({ getConfig, fetchImpl = globalThis.fetch, turnTimeoutMs = TURN_TIMEOUT_MS }) {
  function startTurn({ text, history, onDelta }) {
    const config = getConfig();
    if (!config.baseUrl) throw new AssistantProviderError('GATEWAY_URL_REQUIRED', '尚未设置接口地址，请在 设置 → AI设置 → AI助手 中填写');
    if (!config.model) throw new AssistantProviderError('MODEL_REQUIRED', '尚未设置默认模型，请在 设置 → AI设置 → AI助手 中填写');
    if (!config.apiKey) throw new AssistantProviderError('API_KEY_REQUIRED', '尚未设置 API Key，请在 设置 → AI设置 → AI助手 中填写');
    // 设置保存时已校验；这里再拦一次，库里的值被改动也不会把 Key 明文发出去
    if (!isSecureGatewayUrl(config.baseUrl)) {
      throw new AssistantProviderError('GATEWAY_URL_INSECURE', '接口地址需使用 https://（只有本机地址可以用 http://），请在 设置 → AI设置 → AI助手 中修改');
    }

    const controller = new AbortController();
    let cancelled = false;
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, turnTimeoutMs);
    if (typeof timeout.unref === 'function') timeout.unref();

    const messages = [...(Array.isArray(history) ? history : []), { role: 'user', content: text }];

    const promise = (async () => {
      let emittedAny = false;
      let streamError = '';
      try {
        const response = await fetchImpl(buildChatCompletionsUrl(config.baseUrl), {
          method: 'POST',
          headers: {
            Accept: 'text/event-stream',
            Authorization: `Bearer ${config.apiKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ model: config.model, messages, stream: true }),
          // 不跟随跳转：对话内容只发给设置里填的那个地址
          redirect: 'manual',
          signal: controller.signal
        });
        if (!response.ok) {
          // 鉴权失败用固定提示，不展示服务端原文
          if (response.status === 401 || response.status === 403) {
            try { if (response.body) await response.body.cancel(); } catch (_error) { /* 连接已断开 */ }
            throw new AssistantProviderError('GATEWAY_AUTH', `模型服务拒绝了请求（${response.status}），请检查 API Key 是否正确、是否有权使用该模型`);
          }
          const detail = await readErrorMessage(response, config.apiKey);
          throw new AssistantProviderError('GATEWAY_HTTP', `模型服务返回 ${response.status}${detail ? `：${detail}` : ''}`);
        }
        if (!response.body) throw new AssistantProviderError('EMPTY_REPLY', '没有收到回复');
        const parser = createSseParser({
          onDelta: (delta) => {
            emittedAny = true;
            if (!cancelled && !timedOut) onDelta(delta);
          },
          onError: (message) => { streamError = scrubSecret(message, config.apiKey).slice(0, MAX_ERROR_TEXT_LENGTH) || '模型服务返回了错误'; }
        });
        for await (const chunk of response.body) {
          parser.push(chunk);
          if (streamError || parser.isDone() || parser.isOverflowed()) break;
        }
        // 事件大到不合理（如一直不发事件分隔）：终止请求，不继续攒
        // 最后一行没有换行符时到 flush 才解析：flush 之后再查一次
        parser.flush();
        if (parser.isOverflowed()) throw new AssistantProviderError('STREAM_FORMAT', '模型服务返回的数据格式不正确，已停止本次对话');
        if (streamError) throw new AssistantProviderError('MODEL_ERROR', streamError);
        // 服务端说明回复没写完：已显示的文字保留，提示原因，不当成正常答完（追问时这段回复照常作为上一轮带上，可以让它继续）
        const finishReason = parser.finishReason();
        if (finishReason === 'length') throw new AssistantProviderError('REPLY_TRUNCATED', '回复达到模型的长度上限，没有写完');
        if (finishReason === 'content_filter') {
          throw new AssistantProviderError('REPLY_FILTERED', emittedAny ? '回复被模型服务的内容审核中断，没有写完' : '回复被模型服务的内容审核拦下');
        }
        if (!emittedAny) throw new AssistantProviderError('EMPTY_REPLY', '没有收到回复');
        return { cancelled: false };
      } catch (error) {
        if (cancelled) return { cancelled: true };
        if (timedOut) throw new AssistantProviderError('TIMEOUT', '模型长时间没有回复，已停止本次对话');
        if (error instanceof AssistantProviderError) throw error;
        throw new AssistantProviderError('GATEWAY_UNREACHABLE', '无法连接模型服务，请检查接口地址和网络');
      } finally {
        clearTimeout(timeout);
        // 提前结束（[DONE]、出错）时主动断开，不等服务端关连接
        if (!controller.signal.aborted) controller.abort();
      }
    })();

    return {
      promise,
      cancel() {
        cancelled = true;
        controller.abort();
      }
    };
  }

  return Object.freeze({ kind: 'gateway', keepsHistory: true, startTurn });
}

module.exports = {
  buildChatCompletionsUrl,
  createOpenAiGatewayProvider
};
