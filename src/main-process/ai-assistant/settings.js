'use strict';

// 设置 → AI设置 → AI助手（v3.2.26，spec：changes/v3.2.26/feat/ai-assistant-floating-window/spec.md §4.3；
//   v3.2.27 对话框高度、浮窗颜色与胶囊宽度默认值：changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md）。
//   设置项存主库 app_settings（自由键值，无迁移）；本文件只做读、校验、写。
//   - 直连网关的 API Key 只以系统加密后的密文落库；对界面只给「是否已设置」，不回传明文或密文。
//   - 模型 ID、会话 ID 会进入命令行参数，按严格字符集校验。

const { DEFAULT_COLOR, normalizeColor } = require('./appearance');

const LIMITS = Object.freeze({
  // v3.2.29：默认 20 → 5（范围不变）
  idleSeconds: Object.freeze({ min: 5, max: 600, defaultValue: 5 }),
  dotDiameter: Object.freeze({ min: 32, max: 96, defaultValue: 48 }),
  // v3.2.27：默认 420 → 280（范围不变）
  capsuleWidth: Object.freeze({ min: 280, max: 720, defaultValue: 280 }),
  // v3.2.27：出字后弹出的对话框固定为这个高度（再收进所在屏幕的工作区）
  replyHeight: Object.freeze({ min: 160, max: 960, defaultValue: 320 })
});

const PROVIDERS = Object.freeze(['workbuddy', 'gateway']);
const DEFAULT_PROVIDER = 'workbuddy';

const KEYS = Object.freeze({
  enabled: 'ai_assistant_enabled',
  idleSeconds: 'ai_assistant_idle_seconds',
  dotDiameter: 'ai_assistant_dot_diameter',
  capsuleWidth: 'ai_assistant_capsule_width',
  replyHeight: 'ai_assistant_reply_height',
  color: 'ai_assistant_color',
  provider: 'ai_assistant_provider',
  workbuddyModel: 'ai_assistant_workbuddy_model',
  workbuddySessionId: 'ai_assistant_workbuddy_session_id',
  workbuddyCliPath: 'ai_assistant_workbuddy_cli_path',
  gatewayBaseUrl: 'ai_assistant_gateway_base_url',
  gatewayModel: 'ai_assistant_gateway_model',
  gatewayApiKey: 'ai_assistant_gateway_api_key',
  windowPosition: 'ai_assistant_window_position'
});

const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_PATH_LENGTH = 1024;
const MAX_URL_LENGTH = 1024;
const MAX_API_KEY_LENGTH = 4096;

class AssistantSettingsError extends Error {
  constructor(field, message) {
    super(message);
    this.name = 'AssistantSettingsError';
    this.field = field;
  }
}

// 只接受十进制整数；小数、空白、带单位、越界一律视为无效（界面据此清空并提示）。
function parseBoundedInteger(value, limit) {
  const text = typeof value === 'number' ? String(value) : String(value === null || value === undefined ? '' : value).trim();
  if (!/^\d{1,6}$/.test(text)) return null;
  const parsed = Number(text);
  if (!Number.isInteger(parsed) || parsed < limit.min || parsed > limit.max) return null;
  return parsed;
}

function readBoundedInteger(raw, limit) {
  const parsed = parseBoundedInteger(raw, limit);
  return parsed === null ? limit.defaultValue : parsed;
}

function isValidModelId(value) {
  return typeof value === 'string' && MODEL_ID_PATTERN.test(value);
}

function isValidSessionId(value) {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value);
}

// 本机回环地址（本地模型服务）：只有它们可以用 http。
function isLoopbackHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

// 接口地址是否可以携带 API Key 与对话内容：https，或本机回环地址上的 http。
function isSecureGatewayUrl(value) {
  try {
    const parsed = new URL(String(value || ''));
    return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname));
  } catch (_error) {
    return false;
  }
}

// 接口地址所在的服务（协议 + 主机 + 端口）；API Key 与对话历史只属于它。
function gatewayOrigin(value) {
  try {
    return new URL(String(value || '')).origin;
  } catch (_error) {
    return '';
  }
}

function normalizeGatewayBaseUrl(value) {
  const text = String(value === null || value === undefined ? '' : value).trim();
  if (!text) return '';
  if (text.length > MAX_URL_LENGTH) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch (_error) {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  parsed.hash = '';
  parsed.search = '';
  return parsed.toString().replace(/\/+$/, '');
}

function normalizeWindowPosition(value) {
  if (!value || typeof value !== 'object') return null;
  // 只认数值：null / '' / false 经 Number() 会变成 0，不能当成坐标
  const { x, y } = value;
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: Math.round(x), y: Math.round(y) };
}

function createAssistantSettings({ database, secretStore }) {
  const get = (key) => {
    const value = database.getSetting(key);
    return value === null || value === undefined ? '' : String(value);
  };
  const set = (key, value) => database.setSetting(key, String(value));

  function readProvider() {
    const stored = get(KEYS.provider);
    return PROVIDERS.includes(stored) ? stored : DEFAULT_PROVIDER;
  }

  function read() {
    const provider = readProvider();
    let windowPosition = null;
    try {
      windowPosition = normalizeWindowPosition(JSON.parse(get(KEYS.windowPosition) || 'null'));
    } catch (_error) {
      windowPosition = null;
    }
    return {
      enabled: get(KEYS.enabled) === '1',
      idleSeconds: readBoundedInteger(get(KEYS.idleSeconds), LIMITS.idleSeconds),
      dotDiameter: readBoundedInteger(get(KEYS.dotDiameter), LIMITS.dotDiameter),
      capsuleWidth: readBoundedInteger(get(KEYS.capsuleWidth), LIMITS.capsuleWidth),
      replyHeight: readBoundedInteger(get(KEYS.replyHeight), LIMITS.replyHeight),
      // 库里没有、为空或不认识的值都按默认色
      color: normalizeColor(get(KEYS.color)) || DEFAULT_COLOR,
      provider,
      workbuddyModel: get(KEYS.workbuddyModel),
      workbuddySessionId: get(KEYS.workbuddySessionId),
      workbuddyCliPath: get(KEYS.workbuddyCliPath),
      gatewayBaseUrl: get(KEYS.gatewayBaseUrl),
      gatewayModel: get(KEYS.gatewayModel),
      hasGatewayApiKey: get(KEYS.gatewayApiKey) !== '',
      windowPosition
    };
  }

  // 给设置页的视图：不含窗口位置，不含任何密钥内容。
  function toPublic() {
    const current = read();
    return {
      enabled: current.enabled,
      idleSeconds: current.idleSeconds,
      dotDiameter: current.dotDiameter,
      capsuleWidth: current.capsuleWidth,
      replyHeight: current.replyHeight,
      color: current.color,
      defaultColor: DEFAULT_COLOR,
      provider: current.provider,
      workbuddyModel: current.workbuddyModel,
      workbuddySessionId: current.workbuddySessionId,
      workbuddyCliPath: current.workbuddyCliPath,
      gatewayBaseUrl: current.gatewayBaseUrl,
      gatewayModel: current.gatewayModel,
      hasGatewayApiKey: current.hasGatewayApiKey,
      limits: LIMITS
    };
  }

  // 每个字段：校验并规范化，返回要写入的 [键, 值]；无效时抛 AssistantSettingsError。
  const fieldNormalizers = Object.freeze({
    idleSeconds(value) {
      const parsed = parseBoundedInteger(value, LIMITS.idleSeconds);
      if (parsed === null) throw new AssistantSettingsError('idleSeconds', `请输入 ${LIMITS.idleSeconds.min}–${LIMITS.idleSeconds.max} 的整数`);
      return [KEYS.idleSeconds, parsed];
    },
    dotDiameter(value) {
      const parsed = parseBoundedInteger(value, LIMITS.dotDiameter);
      if (parsed === null) throw new AssistantSettingsError('dotDiameter', `请输入 ${LIMITS.dotDiameter.min}–${LIMITS.dotDiameter.max} 的整数`);
      return [KEYS.dotDiameter, parsed];
    },
    capsuleWidth(value) {
      const parsed = parseBoundedInteger(value, LIMITS.capsuleWidth);
      if (parsed === null) throw new AssistantSettingsError('capsuleWidth', `请输入 ${LIMITS.capsuleWidth.min}–${LIMITS.capsuleWidth.max} 的整数`);
      return [KEYS.capsuleWidth, parsed];
    },
    replyHeight(value) {
      const parsed = parseBoundedInteger(value, LIMITS.replyHeight);
      if (parsed === null) throw new AssistantSettingsError('replyHeight', `请输入 ${LIMITS.replyHeight.min}–${LIMITS.replyHeight.max} 的整数`);
      return [KEYS.replyHeight, parsed];
    },
    // 空值 = 恢复默认色（存空串）；其余只认 #rrggbb 字符串，统一存小写
    color(value) {
      if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) return [KEYS.color, ''];
      const normalized = normalizeColor(value);
      if (!normalized) throw new AssistantSettingsError('color', '颜色无效');
      return [KEYS.color, normalized];
    },
    provider(value) {
      if (!PROVIDERS.includes(value)) throw new AssistantSettingsError('provider', '不支持的接入方式');
      return [KEYS.provider, value];
    },
    workbuddyModel(value) {
      const text = String(value === null || value === undefined ? '' : value).trim();
      if (text && !isValidModelId(text)) throw new AssistantSettingsError('workbuddyModel', '模型 ID 只能包含字母、数字和 . _ : / @ + -');
      return [KEYS.workbuddyModel, text];
    },
    workbuddySessionId(value) {
      const text = String(value === null || value === undefined ? '' : value).trim();
      if (text && !isValidSessionId(text)) throw new AssistantSettingsError('workbuddySessionId', '会话 ID 只能包含字母、数字和 . _ : -');
      return [KEYS.workbuddySessionId, text];
    },
    workbuddyCliPath(value) {
      const text = String(value === null || value === undefined ? '' : value).trim();
      if (text.length > MAX_PATH_LENGTH || /[\0\r\n]/.test(text)) throw new AssistantSettingsError('workbuddyCliPath', '命令行路径无效');
      return [KEYS.workbuddyCliPath, text];
    },
    gatewayBaseUrl(value) {
      const normalized = normalizeGatewayBaseUrl(value);
      if (normalized === null) throw new AssistantSettingsError('gatewayBaseUrl', '接口地址需以 http:// 或 https:// 开头');
      // API Key 与对话内容随请求发出：非本机地址不允许明文传输
      if (normalized && !isSecureGatewayUrl(normalized)) {
        throw new AssistantSettingsError('gatewayBaseUrl', '接口地址需使用 https://（只有本机地址可以用 http://）');
      }
      return [KEYS.gatewayBaseUrl, normalized];
    },
    gatewayModel(value) {
      const text = String(value === null || value === undefined ? '' : value).trim();
      if (text.length > 200 || /[\0-\x1f]/.test(text)) throw new AssistantSettingsError('gatewayModel', '模型名称无效');
      return [KEYS.gatewayModel, text];
    }
  });

  // 先全部校验再写：任何一个字段无效则整次不写。
  function savePatch(patch) {
    const entries = Object.entries(patch && typeof patch === 'object' ? patch : {});
    if (!entries.length) throw new AssistantSettingsError('', '没有要保存的设置');
    const writes = entries.map(([field, value]) => {
      if (!Object.prototype.hasOwnProperty.call(fieldNormalizers, field)) {
        throw new AssistantSettingsError(field, '不支持的设置项');
      }
      return fieldNormalizers[field](value);
    });
    // API Key 属于原来那个服务：接口地址换到另一个服务（含清空、含原来没填地址）时一并清除，新地址需重新填写。
    //   清 Key 与写地址在同一个事务里：要么都成，要么都不变——不会出现「新地址 + 旧 Key」，也不会地址没换成却丢了 Key。
    const urlWrite = writes.find(([key]) => key === KEYS.gatewayBaseUrl);
    const before = read();
    const gatewayKeyCleared = Boolean(urlWrite) && before.hasGatewayApiKey
      && gatewayOrigin(urlWrite[1]) !== gatewayOrigin(before.gatewayBaseUrl);
    const all = (gatewayKeyCleared ? [[KEYS.gatewayApiKey, '']] : []).concat(writes).map(([key, value]) => [key, String(value)]);
    if (all.length > 1 && typeof database.setSettings === 'function') database.setSettings(all);
    else for (const [key, value] of all) set(key, value);
    return gatewayKeyCleared ? { ...toPublic(), gatewayKeyCleared: true } : toPublic();
  }

  function setEnabled(enabled) {
    set(KEYS.enabled, enabled === true ? '1' : '0');
  }

  function setWorkbuddySessionId(sessionId) {
    const [key, value] = fieldNormalizers.workbuddySessionId(sessionId);
    set(key, value);
  }

  function setWindowPosition(position) {
    const normalized = normalizeWindowPosition(position);
    if (!normalized) return false;
    set(KEYS.windowPosition, JSON.stringify(normalized));
    return true;
  }

  function setGatewayApiKey(apiKey) {
    const text = String(apiKey === null || apiKey === undefined ? '' : apiKey).trim();
    if (!text) {
      set(KEYS.gatewayApiKey, '');
      return;
    }
    if (text.length > MAX_API_KEY_LENGTH || /[\0-\x1f\s]/.test(text)) {
      throw new AssistantSettingsError('gatewayApiKey', 'API Key 无效');
    }
    if (!secretStore || !secretStore.isAvailable()) {
      throw new AssistantSettingsError('gatewayApiKey', '系统加密不可用，无法保存 API Key');
    }
    set(KEYS.gatewayApiKey, secretStore.encrypt(text));
  }

  // 仅供发起请求时使用；解密失败（换了系统账户、密文损坏）按未设置处理。
  function readGatewayApiKey() {
    const stored = get(KEYS.gatewayApiKey);
    if (!stored || !secretStore || !secretStore.isAvailable()) return '';
    try {
      return secretStore.decrypt(stored);
    } catch (_error) {
      return '';
    }
  }

  return Object.freeze({
    read,
    readGatewayApiKey,
    savePatch,
    setEnabled,
    setGatewayApiKey,
    setWindowPosition,
    setWorkbuddySessionId,
    toPublic
  });
}

// Electron safeStorage 的薄封装：密文以 base64 存放。
function createSafeStorageSecretStore(safeStorage) {
  return Object.freeze({
    isAvailable() {
      try {
        return Boolean(safeStorage) && safeStorage.isEncryptionAvailable() === true;
      } catch (_error) {
        return false;
      }
    },
    encrypt: (plain) => safeStorage.encryptString(plain).toString('base64'),
    decrypt: (stored) => safeStorage.decryptString(Buffer.from(stored, 'base64'))
  });
}

module.exports = {
  AssistantSettingsError,
  KEYS,
  LIMITS,
  PROVIDERS,
  createAssistantSettings,
  createSafeStorageSecretStore,
  gatewayOrigin,
  isSecureGatewayUrl,
  isValidModelId,
  isValidSessionId,
  normalizeGatewayBaseUrl,
  normalizeWindowPosition,
  parseBoundedInteger
};
