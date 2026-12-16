// v2.1.9 SR-log-1 (T32h)：替换 console.warn → appendModuleLog 双写
const { appendModuleLog } = require('../logger');
const { RETIRED_MODULE_IDS } = require('./retired-modules');
const {
  normalizeDarkModeSchedule,
  validateDarkModeSchedule,
  normalizeDarkModeLightness,
  validateDarkModeLightness,
  normalizeDynamicBackgroundEnabled,
  validateDynamicBackgroundEnabled
} = require('../../shared/dark-mode-schedule');

function getSetting(db, settingKey) {
  const row = db
    .prepare(`
      SELECT setting_value AS settingValue
      FROM app_settings
      WHERE setting_key = ?
    `)
    .get(settingKey);

  return row ? row.settingValue : null;
}

function setSetting(db, settingKey, settingValue) {
  const now = new Date().toISOString();
  db
    .prepare(`
      INSERT INTO app_settings (setting_key, setting_value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(setting_key) DO UPDATE
      SET setting_value = excluded.setting_value,
          updated_at = excluded.updated_at
    `)
    .run(settingKey, settingValue, now);
}

function getEnumConfig(db) {
  const raw = getSetting(db, 'enum_config');

  if (!raw) {
    return null;
  }

  try {
    return JSON.parse(raw);
  } catch (_error) {
    return null;
  }
}

function setEnumConfig(db, enumConfig) {
  setSetting(db, 'enum_config', JSON.stringify(enumConfig));
}

function getBackgroundConfig(db) {
  const raw = getSetting(db, 'background_config');

  if (!raw) {
    return null;
  }

  try {
    return JSON.parse(raw);
  } catch (_error) {
    return null;
  }
}

function setBackgroundConfig(db, backgroundConfig) {
  setSetting(db, 'background_config', JSON.stringify(backgroundConfig));
}

const DARK_MODE_SCHEDULE_KEY = 'dark_mode_schedule';

function getDarkModeSchedule(db) {
  const raw = getSetting(db, DARK_MODE_SCHEDULE_KEY);
  try {
    return normalizeDarkModeSchedule(raw ? JSON.parse(raw) : null);
  } catch (_error) {
    return normalizeDarkModeSchedule(null);
  }
}

function setDarkModeSchedule(db, config) {
  const valid = validateDarkModeSchedule(config);
  setSetting(db, DARK_MODE_SCHEDULE_KEY, JSON.stringify(valid));
  return valid;
}

// v3.2.17：深色模式深浅度独立保存，不改动 dark_mode_schedule 的结构与校验；缺失或损坏读回 0。
const DARK_MODE_LIGHTNESS_KEY = 'dark_mode_lightness';

function getDarkModeLightness(db) {
  const raw = getSetting(db, DARK_MODE_LIGHTNESS_KEY);
  return normalizeDarkModeLightness(/^\d{1,3}$/.test(raw || '') ? Number(raw) : null);
}

function setDarkModeLightness(db, lightness) {
  const valid = validateDarkModeLightness(lightness);
  setSetting(db, DARK_MODE_LIGHTNESS_KEY, String(valid));
  return valid;
}

// v3.2.26：动态背景特效开关独立保存为 '1'/'0'；缺失或其他取值读回默认（v3.2.27 起为不启用）。
const DARK_MODE_DYNAMIC_BACKGROUND_KEY = 'dark_mode_dynamic_background';

function getDynamicBackgroundEnabled(db) {
  const raw = getSetting(db, DARK_MODE_DYNAMIC_BACKGROUND_KEY);
  return normalizeDynamicBackgroundEnabled(raw === '1' ? true : raw === '0' ? false : null);
}

function setDynamicBackgroundEnabled(db, enabled) {
  const valid = validateDynamicBackgroundEnabled(enabled);
  setSetting(db, DARK_MODE_DYNAMIC_BACKGROUND_KEY, valid ? '1' : '0');
  return valid;
}

const AUTO_UPDATE_ENABLED_KEY = 'auto_update_enabled';

function getAutoUpdateEnabled(db) {
  return getSetting(db, AUTO_UPDATE_ENABLED_KEY) === '1';
}

function setAutoUpdateEnabled(db, enabled) {
  if (typeof enabled !== 'boolean') {
    throw new Error(`auto_update_enabled 必须是布尔值，收到：${JSON.stringify(enabled)}`);
  }
  setSetting(db, AUTO_UPDATE_ENABLED_KEY, enabled ? '1' : '0');
}

// v3.2.14：用户最后确认过「更新说明」的版本；null = 未记录（全新安装或本功能之前的版本）。
const RELEASE_NOTES_ACKNOWLEDGED_VERSION_KEY = 'release_notes_acknowledged_version';

function getReleaseNotesAcknowledgedVersion(db) {
  const value = getSetting(db, RELEASE_NOTES_ACKNOWLEDGED_VERSION_KEY);
  return value ? String(value) : null;
}

function setReleaseNotesAcknowledgedVersion(db, version) {
  const value = typeof version === 'string' ? version.trim() : '';
  if (!value) {
    throw new Error(`release_notes_acknowledged_version 必须是非空版本号，收到：${JSON.stringify(version)}`);
  }
  setSetting(db, RELEASE_NOTES_ACKNOWLEDGED_VERSION_KEY, value);
}

// v3.2.15：最近一次升级 { fromVersion, toVersion }，供设置「查看更新说明」显示上一个版本到当前版本；
//   fromVersion 为 null = 从 v3.2.14 之前的版本升级、来源未知。版本号合法性由更新说明服务校验。
const RELEASE_NOTES_LAST_UPGRADE_KEY = 'release_notes_last_upgrade';

function getReleaseNotesLastUpgrade(db) {
  const raw = getSetting(db, RELEASE_NOTES_LAST_UPGRADE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return { fromVersion: parsed.fromVersion ?? null, toVersion: parsed.toVersion ?? null };
  } catch (_error) {
    return null;
  }
}

// 多个设置同一事务写入：要么全部生效，要么都不变（v3.2.26：取消「开启应用后台」时连同 AI助手 的启用开关）。
function setSettings(db, entries) {
  const list = Array.isArray(entries) ? entries : [];
  for (const entry of list) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !entry[0]) throw new Error('setSettings 的每一项须为 [键, 值]');
  }
  db.exec('BEGIN');
  try {
    for (const [key, value] of list) setSetting(db, key, value);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_rollbackError) { /* 无活动事务 */ }
    throw error;
  }
}

// 确认版本与升级记录同一事务写入，避免只写入一半时设置入口与启动判定不一致。
function recordReleaseNotesUpgrade(db, { fromVersion = null, toVersion } = {}) {
  const to = typeof toVersion === 'string' ? toVersion.trim() : '';
  if (!to) throw new Error(`release_notes_last_upgrade 的 toVersion 必须是非空版本号，收到：${JSON.stringify(toVersion)}`);
  if (fromVersion !== null && (typeof fromVersion !== 'string' || !fromVersion.trim())) {
    throw new Error(`release_notes_last_upgrade 的 fromVersion 必须是版本号或 null，收到：${JSON.stringify(fromVersion)}`);
  }
  const from = fromVersion === null ? null : fromVersion.trim();
  db.exec('BEGIN');
  try {
    setSetting(db, RELEASE_NOTES_ACKNOWLEDGED_VERSION_KEY, to);
    setSetting(db, RELEASE_NOTES_LAST_UPGRADE_KEY, JSON.stringify({ fromVersion: from, toVersion: to }));
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_rollbackError) { /* 无活动事务 */ }
    throw error;
  }
}

// v2.1.15 W4：弃用 General 风格，UI 风格恒为 'Clear'。
//   - 移除「切换页面风格」入口与 setUiStyle 写链路（不再有任何路径写入 'General'）。
//   - 持久化兼容：老库 ui_style 可能存了 'General'（或其它历史/非法值），
//     getUiStyle 一律无声归一为 'Clear'，不抛错，不让老用户报错。
const UI_STYLE_KEY = 'ui_style';
const UI_STYLE_DEFAULT = 'Clear';

function getUiStyle(db) {
  // 历史上 ui_style 可能为 'General' / 非法值；W4 起一律视为 'Clear'（无声兜底）。
  const value = getSetting(db, UI_STYLE_KEY);
  return value === 'Clear' ? 'Clear' : UI_STYLE_DEFAULT;
}

function ensureUiStyleDefault(db) {
  // 始终把 ui_style 收敛为 'Clear'：未写则 seed；老库存了 'General'/非法值则就地迁移为 'Clear'。
  const stored = getSetting(db, UI_STYLE_KEY);
  if (stored !== UI_STYLE_DEFAULT) {
    setSetting(db, UI_STYLE_KEY, UI_STYLE_DEFAULT);
  }
  return UI_STYLE_DEFAULT;
}

// v2.1.4：主模块 ID 全集（renderer 端 MODULES 常量必须与此一致；新增模块时两边都要加）
//   v3.2.20：下线 pending-reconciliation / bank-bu-recon / biz-op-recon / acquiring-bill-currency。
//     库中残留的 current_module / enabled_modules 若指向这些 ID，读取时按非法值忽略（回到默认模块）。
const ALL_MODULE_IDS = Object.freeze([
  'statement-generator',
  'new-account-generator',
  'bank-statement-process',
  'recon-id-fix',            // v2.1.0-beta.1 PR-A 新增
  'vcc-op-calc',             // v2.1.12 需求1 新增
  'vcc-financial-op',        // v3.1.6 VCC财务OP校验
  'pre-fund-reconciliation', // v3.0.14 前置资金对账
  'duplicate-inbound-match', // v3.0.15 重复入金匹配
  'position-reconciliation-process', // v3.0.24 平盘对账数据处理（前端占位）
  'amazon-inbounds',         // v3.2.26 Amazon Inbounds单管理
  'biz-op-check'             // v3.2.30 业务OP校验（由下线的 biz-op-recon 重做，id 不同，旧数据不读）
]);

const CURRENT_MODULE_KEY = 'current_module';
const CURRENT_MODULE_VALID = ALL_MODULE_IDS;
const CURRENT_MODULE_DEFAULT = 'statement-generator';

function getCurrentModule(db) {
  const value = getSetting(db, CURRENT_MODULE_KEY);
  if (value && CURRENT_MODULE_VALID.includes(value)) {
    return value;
  }
  return null;
}

function setCurrentModule(db, moduleId) {
  if (!CURRENT_MODULE_VALID.includes(moduleId)) {
    throw new Error(
      `Invalid current_module: ${moduleId}, must be one of ${CURRENT_MODULE_VALID.join(' | ')}`
    );
  }
  setSetting(db, CURRENT_MODULE_KEY, moduleId);
}

// v2.1.0-beta.3 T4：对账单ReconID修复模块「账单类别」持久化（business / gateway / null）
const RECON_ID_FIX_BILL_CATEGORY_KEY = 'recon_id_fix_bill_category';
const RECON_ID_FIX_BILL_CATEGORY_VALID = ['business', 'gateway'];

function getReconIdFixBillCategory(db) {
  const value = getSetting(db, RECON_ID_FIX_BILL_CATEGORY_KEY);
  if (value && RECON_ID_FIX_BILL_CATEGORY_VALID.includes(value)) {
    return value;
  }
  return null;
}

function setReconIdFixBillCategory(db, category) {
  if (category === null || category === '' || category === undefined) {
    setSetting(db, RECON_ID_FIX_BILL_CATEGORY_KEY, '');
    return;
  }
  if (!RECON_ID_FIX_BILL_CATEGORY_VALID.includes(category)) {
    throw new Error(
      `Invalid recon_id_fix_bill_category: ${category}, must be one of ${RECON_ID_FIX_BILL_CATEGORY_VALID.join(' | ')} | null`
    );
  }
  setSetting(db, RECON_ID_FIX_BILL_CATEGORY_KEY, category);
}

// v2.1.4 T3：左上角模块切换按钮的启用列表（JSON 数组，元素为 ALL_MODULE_IDS 子集）
const ENABLED_MODULES_KEY = 'enabled_modules';
const DEFAULT_ENABLED_MODULES = Object.freeze([
  'statement-generator',
  'bank-statement-process',
  'recon-id-fix'
]);

// v3.2.20 下线的四个模块（清单见 ./retired-modules）。用户数据保留不动：启用列表中的这些 id 读取时忽略，
//   写回时原样保留在列表末尾，回退旧版后这些模块仍按原启用状态显示。

function retiredModuleIdsIn(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((id, index) => RETIRED_MODULE_IDS.includes(id) && list.indexOf(id) === index);
}

function storedRetiredModuleIds(db) {
  try {
    return retiredModuleIdsIn(JSON.parse(getSetting(db, ENABLED_MODULES_KEY)));
  } catch (_error) {
    return [];
  }
}

function getEnabledModules(db) {
  const raw = getSetting(db, ENABLED_MODULES_KEY);
  if (!raw) {
    // 首次启动 seed 默认值（幂等）
    setSetting(db, ENABLED_MODULES_KEY, JSON.stringify(DEFAULT_ENABLED_MODULES));
    return [...DEFAULT_ENABLED_MODULES];
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('not an array');
  } catch (error) {
    // 解析失败 → 回退默认值（不抛错，避免阻断启动）
    // round 1 self-review M6：异常 fallback 路径加日志便于排查"启用列表自动重置"问题
    // v2.1.9 SR-log-1：替换 console.warn → 日志上报
    appendModuleLog({
      level: 'warning',
      source: 'main',
      domain: 'settings-repository',
      message: '[settings-repository] enabled_modules JSON 解析失败，回退默认值',
      details: [
        `raw=${JSON.stringify(raw)}`,
        `reason=${error && error.message ? error.message : String(error)}`
      ],
      stack: error && error.stack ? error.stack : undefined
    });
    setSetting(db, ENABLED_MODULES_KEY, JSON.stringify(DEFAULT_ENABLED_MODULES));
    return [...DEFAULT_ENABLED_MODULES];
  }
  // 过滤非法 ID + 去重 + 保留顺序
  const seen = new Set();
  const sanitized = parsed.filter((id) => {
    if (typeof id !== 'string' || !ALL_MODULE_IDS.includes(id)) return false;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  // v3.2.20：旧版只启用了已下线模块（全部是旧版合法 id）时，本次只在内存中回退默认列表，不改写库值；
  //   回退旧版后启用状态不变。用户在新版保存「功能收纳」时再按 setEnabledModules 写回（保留已下线 id）。
  if (sanitized.length === 0 && parsed.length > 0 && parsed.every((id) => RETIRED_MODULE_IDS.includes(id))) {
    return [...DEFAULT_ENABLED_MODULES];
  }
  // 若 sanitize 后为空（DB 内全是非法 ID）→ 回退默认值，避免锁死 UI
  if (sanitized.length === 0) {
    // round 1 self-review M6：destructive 覆盖前打 warn
    // v2.1.9 SR-log-1：替换 console.warn → 日志上报
    appendModuleLog({
      level: 'warning',
      source: 'main',
      domain: 'settings-repository',
      message: '[settings-repository] enabled_modules sanitize 后为空（全是非法 ID），回退默认值',
      details: [`raw=${JSON.stringify(raw)}`]
    });
    setSetting(db, ENABLED_MODULES_KEY, JSON.stringify([...DEFAULT_ENABLED_MODULES, ...retiredModuleIdsIn(parsed)]));
    return [...DEFAULT_ENABLED_MODULES];
  }
  return sanitized;
}

function setEnabledModules(db, moduleList) {
  if (!Array.isArray(moduleList)) {
    throw new Error('enabled_modules must be an array');
  }
  const seen = new Set();
  const sanitized = [];
  moduleList.forEach((id) => {
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error(`Invalid enabled_modules entry: ${JSON.stringify(id)}, must be non-empty string`);
    }
    if (!ALL_MODULE_IDS.includes(id)) {
      throw new Error(
        `Invalid module id: ${id}, must be one of ${ALL_MODULE_IDS.join(' | ')}`
      );
    }
    if (seen.has(id)) return;  // 静默去重
    seen.add(id);
    sanitized.push(id);
  });
  if (sanitized.length === 0) {
    throw new Error('enabled_modules must not be empty');  // PRD B1：至少保留 1 个
  }
  setSetting(db, ENABLED_MODULES_KEY, JSON.stringify([...sanitized, ...storedRetiredModuleIds(db)]));
}

// v3.0.3 PR-D（W5）：OneDrive 导出目录提示防重标记
//   spec acquiring-import-recon-perf §9.4 — 工作目录落在 OneDrive 同步路径时启动后单次 toast 提示，
//   提示后置 '1' 防止每次启动重复打扰；用户在 OneDrive 设置中排除目录后本标记不影响（仅控制提示次数）。
//   值语义：'1' = 已提示过；null / 其它 = 未提示（hasShownWinOneDriveStorageNotice 仅判 === '1'）。
//   范式沿用本仓既有单键 get/set（不走 settings UI；无范围校验，仅布尔语义）。
const WIN_ONEDRIVE_STORAGE_NOTICE_SHOWN_KEY = 'win_onedrive_storage_notice_shown';
const LAST_IMPORT_DIRECTORY_GLOBAL_KEY = 'last_import_directory';
const LAST_IMPORT_DIRECTORY_PREFIX = 'last_import_directory:';

function hasShownWinOneDriveStorageNotice(db) {
  return getSetting(db, WIN_ONEDRIVE_STORAGE_NOTICE_SHOWN_KEY) === '1';
}

function markWinOneDriveStorageNoticeShown(db) {
  setSetting(db, WIN_ONEDRIVE_STORAGE_NOTICE_SHOWN_KEY, '1');
}

function buildLastImportDirectoryKey(scope) {
  const s = String(scope || '').trim();
  return s ? `${LAST_IMPORT_DIRECTORY_PREFIX}${s}` : LAST_IMPORT_DIRECTORY_GLOBAL_KEY;
}

// 候选目录序列：scoped 优先、global 兜底（去重）。调用方逐个做存在性校验，
// scoped 目录已被删除而 global 仍有效时才能回落到 global
function getLastImportDirectoryCandidates(db, scope = '') {
  const candidates = [];
  const scopedKey = buildLastImportDirectoryKey(scope);
  if (scopedKey !== LAST_IMPORT_DIRECTORY_GLOBAL_KEY) {
    const scoped = getSetting(db, scopedKey);
    if (scoped) candidates.push(scoped);
  }
  const global = getSetting(db, LAST_IMPORT_DIRECTORY_GLOBAL_KEY);
  if (global && !candidates.includes(global)) candidates.push(global);
  return candidates;
}

function getLastImportDirectory(db, scope = '') {
  const candidates = getLastImportDirectoryCandidates(db, scope);
  return candidates.length > 0 ? candidates[0] : null;
}

function setLastImportDirectory(db, scope, directory) {
  const dir = String(directory || '').trim();
  if (!dir) return;
  const scopedKey = buildLastImportDirectoryKey(scope);
  if (scopedKey !== LAST_IMPORT_DIRECTORY_GLOBAL_KEY) setSetting(db, scopedKey, dir);
  setSetting(db, LAST_IMPORT_DIRECTORY_GLOBAL_KEY, dir);
}

function listAccountMappings(db, templateId) {
  return db
    .prepare(`
      SELECT
        id,
        bank_account_id AS bankAccountId,
        clearing_account_id AS clearingAccountId,
        no_currency AS noCurrency,
        currency,
        row_index AS rowIndex
      FROM account_mappings
      WHERE template_id = ?
      ORDER BY row_index ASC, id ASC
    `)
    .all(templateId);
}

function saveAccountMappings(db, templateId, mappings) {
  const now = new Date().toISOString();
  db.exec('BEGIN');

  try {
    db.prepare('DELETE FROM account_mappings WHERE template_id = ?').run(templateId);

    const insertStatement = db.prepare(`
      INSERT INTO account_mappings (
        template_id, bank_account_id, clearing_account_id, no_currency, currency, row_index, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    mappings.forEach((mapping, index) => {
      insertStatement.run(
        templateId,
        mapping.bankAccountId,
        mapping.clearingAccountId,
        mapping.noCurrency ? 1 : 0,
        mapping.currency || '',
        index,
        now,
        now
      );
    });

    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

module.exports = {
  ALL_MODULE_IDS,
  DEFAULT_ENABLED_MODULES,
  ensureUiStyleDefault,
  getBackgroundConfig,
  getDarkModeSchedule,
  getDarkModeLightness,
  getDynamicBackgroundEnabled,
  getAutoUpdateEnabled,
  getCurrentModule,
  getEnabledModules,
  getEnumConfig,
  getReconIdFixBillCategory,
  getReleaseNotesAcknowledgedVersion,
  getReleaseNotesLastUpgrade,
  getSetting,
  getUiStyle,
  listAccountMappings,
  saveAccountMappings,
  setBackgroundConfig,
  setDarkModeSchedule,
  DARK_MODE_SCHEDULE_KEY,
  setDarkModeLightness,
  DARK_MODE_LIGHTNESS_KEY,
  setDynamicBackgroundEnabled,
  DARK_MODE_DYNAMIC_BACKGROUND_KEY,
  setAutoUpdateEnabled,
  setCurrentModule,
  setEnabledModules,
  setEnumConfig,
  setReconIdFixBillCategory,
  setReleaseNotesAcknowledgedVersion,
  setSettings,
  recordReleaseNotesUpgrade,
  RELEASE_NOTES_ACKNOWLEDGED_VERSION_KEY,
  RELEASE_NOTES_LAST_UPGRADE_KEY,
  setSetting,
  // v3.0.3 PR-D（W5）：OneDrive 导出目录提示防重标记
  hasShownWinOneDriveStorageNotice,
  markWinOneDriveStorageNoticeShown,
  WIN_ONEDRIVE_STORAGE_NOTICE_SHOWN_KEY,
  buildLastImportDirectoryKey,
  getLastImportDirectory,
  getLastImportDirectoryCandidates,
  setLastImportDirectory,
  LAST_IMPORT_DIRECTORY_GLOBAL_KEY,
  LAST_IMPORT_DIRECTORY_PREFIX,
  AUTO_UPDATE_ENABLED_KEY,
};
