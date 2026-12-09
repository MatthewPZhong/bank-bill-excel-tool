'use strict';

// AI助手接入二：直连 OpenAI 兼容网关（v3.2.26，spec §4.5）。
//   POST {baseUrl}/chat/completions，stream: true，按 SSE 逐段读取。
//   - 只发送用户在浮窗里输入的文字和本次展开期间的对话历史，不附带任何应用数据。
//   - API Key 只在发请求时取出，不写日志，不出现在错误信息里。

const { createSseParser } = require('../stream-parsers');
const { AssistantProviderError, TURN_TIMEOUT_MS } = require('./workbuddy-cli');

const MAX_ERROR_BODY_BYTES = 2048;

function buildChatCompletionsUrl(baseUrl) {
  const trimmed = String(baseUrl || '').replace(/\/+$/, '');
  return /\/chat\/completions$/.test(trimmed) ? trimmed : `${trimmed}/chat/completions`;
}

async function readErrorMessage(response) {
  try {
    const text = (await response.text()).slice(0, MAX_ERROR_BODY_BYTES);
    try {
      const parsed = JSON.parse(text);
      const message = parsed && parsed.error && (typeof parsed.error === 'string' ? parsed.error : parsed.error.message);
      if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 200);
    } catch (_error) {
      // 不是 JSON 就不展示响应正文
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
          signal: controller.signal
        });
        if (!response.ok) {
          const detail = await readErrorMessage(response);
          throw new AssistantProviderError('GATEWAY_HTTP', `模型服务返回 ${response.status}${detail ? `：${detail}` : ''}`);
        }
        if (!response.body) throw new AssistantProviderError('EMPTY_REPLY', '没有收到回复');
        const parser = createSseParser({
          onDelta: (delta) => {
            emittedAny = true;
            if (!cancelled && !timedOut) onDelta(delta);
          },
          onError: (message) => { streamError = String(message).slice(0, 200); }
        });
        for await (const chunk of response.body) {
          parser.push(chunk);
          if (streamError || parser.isDone()) break;
        }
        parser.flush();
        if (streamError) throw new AssistantProviderError('MODEL_ERROR', streamError);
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
