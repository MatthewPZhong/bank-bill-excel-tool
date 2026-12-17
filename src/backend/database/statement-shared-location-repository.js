'use strict';

// v3.2.31：映射关系管理「不同地区共用该模板」。一个输出归属（不属于渠道的普通模板，或渠道）除名称里的地区外还可以共用
//   同一银行的其他地区：ZXC-US 共用 EU、AU 时，账单按账户自己的地区输出为 ZXC-US / ZXC-EU / ZXC-AU。
//   只存地区名（templates / statement_channels 的 shared_locations_json），名称与其他存储不变；显示名见 formatSharedOutputName。
//   属于渠道的子模板不单独保存，以渠道的为准。
const { normalizeText, parseJsonArray } = require('./utils');

function createSharedLocationError(message, detailLines = []) {
  const error = new Error(message);
  error.code = 'STATEMENT_SHARED_LOCATION_CONFLICT';
  error.detailLines = detailLines;
  error.context = {};
  return error;
}

// 与 balance-seed-store.splitTemplateName 同口径（按 '-' 取前两段）
function splitName(name) {
  const parts = normalizeText(name).split('-');
  return { bankName: normalizeText(parts[0]), location: normalizeText(parts[1]) };
}

function identityKey(bankName, location) {
  return JSON.stringify([bankName, location].map((value) => normalizeText(value).normalize('NFC').toLowerCase()));
}

function normalizeLocations(locations) {
  return Array.from(new Set((Array.isArray(locations) ? locations : [])
    .map((value) => normalizeText(value)).filter((value) => value !== '')));
}

function formatSharedOutputName(name, sharedLocations) {
  const locations = normalizeLocations(sharedLocations);
  return locations.length ? [normalizeText(name), ...locations].join('/') : normalizeText(name);
}

// 全部输出归属：不属于渠道的普通模板与全部渠道
function listOwners(db) {
  const toOwner = (ownerType) => (row) => ({
    ownerType,
    id: Number(row.id),
    name: normalizeText(row.name),
    ...splitName(row.name),
    sharedLocations: normalizeLocations(parseJsonArray(row.sharedLocationsJson))
  });
  return db.prepare(`
    SELECT id, name, shared_locations_json AS sharedLocationsJson FROM templates WHERE channel_id IS NULL ORDER BY id ASC
  `).all().map(toOwner('template')).concat(db.prepare(`
    SELECT id, name, shared_locations_json AS sharedLocationsJson FROM statement_channels ORDER BY id ASC
  `).all().map(toOwner('channel')));
}

function ownerTable(ownerType) {
  return ownerType === 'channel' ? 'statement_channels' : 'templates';
}

function readSharedLocations(db, ownerType, id) {
  const row = db.prepare(`SELECT shared_locations_json AS value FROM ${ownerTable(ownerType)} WHERE id = ?`).get(Number(id));
  return row ? normalizeLocations(parseJsonArray(row.value)) : [];
}

// 曾经作为共用地区输出过的名称（「银行-地区」），只增不减。取消勾选、删除模板 / 渠道后，余额文件里仍有按这些名称记下的余额；
//   账户表里的账户停用或删除后，只有靠它才能与「模板改过名」的旧余额区分开（Codex 审查第 4 轮 P1 ⚠️ 资金口径）
const SHARED_OUTPUT_NAMES_KEY = 'statement_shared_output_names';

function listRememberedSharedOutputNames(db) {
  const row = db.prepare('SELECT setting_value AS value FROM app_settings WHERE setting_key = ?').get(SHARED_OUTPUT_NAMES_KEY);
  return row ? normalizeLocations(parseJsonArray(row.value)) : [];
}

// 共用地区或归属名称写入之后调用，在调用方事务内
function rememberSharedOutputNames(db) {
  const remembered = listRememberedSharedOutputNames(db);
  const names = new Set(remembered);
  listOwners(db).forEach((owner) => owner.sharedLocations.forEach((location) => names.add(`${owner.bankName}-${location}`)));
  if (names.size === remembered.length) return;
  db.prepare(`
    INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at
  `).run(SHARED_OUTPUT_NAMES_KEY, JSON.stringify([...names]), new Date().toISOString());
}

// 不校验冲突：归属变更时在调用方事务内搬移
function writeSharedLocations(db, ownerType, id, locations) {
  const normalized = normalizeLocations(locations);
  db.prepare(`UPDATE ${ownerTable(ownerType)} SET shared_locations_json = ? WHERE id = ?`)
    .run(normalized.length ? JSON.stringify(normalized) : '', Number(id));
  if (normalized.length) rememberSharedOutputNames(db);
}

const ownerLabel = (owner) => (owner.ownerType === 'channel' ? `渠道「${owner.name}」` : `模板「${owner.name}」`);

// 名称与共用地区是否与其他归属冲突，返回冲突说明（空数组 = 没有）：
//   1. 要共用的地区已有独立的模板 / 渠道，或已被别的归属共用；
//   2. 名称本身的「银行-地区」已被别的归属共用。
// owner：{ ownerType, id }，新建时 id 为空
function findSharedLocationConflicts(db, options) {
  return describeSharedLocationConflicts(listOwners(db), options);
}

// 同上，归属由调用方给出（模板包导入按本包已导入的内容核对）
function describeSharedLocationConflicts(owners, { name, sharedLocations = [], ownerType = 'template', id = null } = {}) {
  const { bankName, location } = splitName(name);
  const locations = normalizeLocations(sharedLocations);
  const ownKey = identityKey(bankName, location);
  const others = owners.filter((owner) => !(owner.ownerType === ownerType && owner.id === Number(id || 0)));
  const lines = [];
  for (const shared of locations) {
    const key = identityKey(bankName, shared);
    if (key === ownKey) lines.push(`「${bankName}-${shared}」是该模板自己的地区`);
  }
  for (const owner of others) {
    for (const shared of locations) {
      const key = identityKey(bankName, shared);
      if (key === identityKey(owner.bankName, owner.location)) {
        lines.push(`「${bankName}-${shared}」已有独立的${ownerLabel(owner)}`);
      }
      if (owner.sharedLocations.some((item) => identityKey(owner.bankName, item) === key)) {
        lines.push(`「${bankName}-${shared}」已由${ownerLabel(owner)}共用`);
      }
    }
    if (owner.sharedLocations.some((item) => identityKey(owner.bankName, item) === ownKey)) {
      lines.push(`「${bankName}-${location}」已由${ownerLabel(owner)}共用`);
    }
  }
  return Array.from(new Set(lines));
}

// 渠道的共用地区能否交给这个子模板：同一银行、带地区，且子模板自己的地区不在其中
function canInheritSharedLocations(channelName, templateName, locations) {
  const channel = splitName(channelName);
  const template = splitName(templateName);
  return template.location !== '' && identityKey(template.bankName, '') === identityKey(channel.bankName, '')
    && !normalizeLocations(locations).some((item) => identityKey('', item) === identityKey('', template.location));
}

function assertNoSharedLocationConflict(db, options) {
  const lines = findSharedLocationConflicts(db, options);
  if (lines.length) {
    throw createSharedLocationError(
      `名称或共用地区有冲突：${lines.join('；')}。同一地区只能由一个模板或渠道输出，请先调整「不同地区共用该模板」或重命名`,
      lines
    );
  }
}

// 映射关系管理保存 / 模板包导入：写到模板当前的输出归属（子模板写到渠道），在调用方事务内
function saveTemplateSharedLocations(db, templateId, sharedLocations) {
  const row = db.prepare(`
    SELECT t.id, t.name, t.channel_id AS channelId, c.name AS channelName
    FROM templates t LEFT JOIN statement_channels c ON c.id = t.channel_id WHERE t.id = ?
  `).get(Number(templateId));
  if (!row) return;
  const owner = row.channelId
    ? { ownerType: 'channel', id: Number(row.channelId), name: normalizeText(row.channelName) }
    : { ownerType: 'template', id: Number(row.id), name: normalizeText(row.name) };
  const locations = normalizeLocations(sharedLocations);
  if (locations.length) {
    const { bankName, location } = splitName(owner.name);
    if (!bankName || !location) {
      throw createSharedLocationError(`「${owner.name}」不是「银行渠道名-地区」形式的名称，不能勾选「不同地区共用该模板」，请先重命名`);
    }
    assertNoSharedLocationConflict(db, { ...owner, sharedLocations: locations });
  }
  writeSharedLocations(db, owner.ownerType, owner.id, locations);
}

module.exports = {
  assertNoSharedLocationConflict,
  canInheritSharedLocations,
  describeSharedLocationConflicts,
  findSharedLocationConflicts,
  formatSharedOutputName,
  listOwners,
  listRememberedSharedOutputNames,
  normalizeLocations,
  readSharedLocations,
  rememberSharedOutputNames,
  saveTemplateSharedLocations,
  splitName,
  writeSharedLocations
};
