'use strict';

// 平盘资金性质校验·渠道归属（🔴 资金口径，spec §4.3）：清结算渠道（渠道名 + 开户地）对应哪个换汇渠道、归谁填。
//   映射渠道值 = 清结算渠道名 + “-” + 开户地，对应银行对账单的 Channel + 地区；两段分别比，去首尾空白、不分大小写。
const { identityKey } = require('../../database/statement-account-source');
const { M, MAPPING_TYPE_SETTLEMENT, MAPPING_ENABLED } = require('./definitions');
const { textOf } = require('../cells');

const OWNER = Object.freeze({
  MINE: 'mine',         // 只对应一个换汇渠道，在我的分工里
  OTHER: 'other',       // 只对应一个换汇渠道，在分工表里、不在我的分工
  NOBODY: 'nobody',     // 只对应一个换汇渠道，分工表里没有它
  UNMAPPED: 'unmapped', // 没有映射
  CONFLICT: 'conflict'  // 对应到两个以上的换汇渠道
});
const OWNER_LABELS = Object.freeze({ [OWNER.MINE]: '我的分工', [OWNER.OTHER]: '其他分工', [OWNER.NOBODY]: '分工表里没有', [OWNER.UNMAPPED]: '没有映射',
  [OWNER.CONFLICT]: '映射冲突' });
const channelLabel = (name, region) => (region ? `${name}-${region}` : name);

// 映射配置里用得上的行：清结算渠道映射 + 启用；不是的返回 null。清结算渠道名或换汇渠道为空的不能用，由导入时跳过并计数（table-specs.js）。
// cells：这一行存放的单元格。
function mappingRowOf(cells) {
  const text = (index) => textOf(cells[index]);
  if (text(M.type) !== MAPPING_TYPE_SETTLEMENT || text(M.status) !== MAPPING_ENABLED) return null;
  return { bank: text(M.bank), region: text(M.region), fxChannel: text(M.fxChannel) };
}

// mapping：[{ bank, region, fxChannel }]；assigned：分工表里的全部换汇渠道；mine：我的分工对应的换汇渠道。
function buildChannelIndex({ mapping, assigned, mine }) {
  const assignedSet = new Set(assigned);
  const mineSet = new Set(mine);
  const entries = new Map();
  for (const row of mapping) {
    const key = identityKey(row.bank, row.region);
    let entry = entries.get(key);
    if (!entry) { entry = { key, label: channelLabel(row.bank, row.region), fxChannels: [] }; entries.set(key, entry); }
    if (!entry.fxChannels.includes(row.fxChannel)) entry.fxChannels.push(row.fxChannel);
  }
  for (const entry of entries.values()) {
    const [fxChannel] = entry.fxChannels;
    if (entry.fxChannels.length > 1) Object.assign(entry, { owner: OWNER.CONFLICT, fxChannel: '', inScope: entry.fxChannels.some((item) => mineSet.has(item)) });
    else Object.assign(entry, { owner: mineSet.has(fxChannel) ? OWNER.MINE : assignedSet.has(fxChannel) ? OWNER.OTHER : OWNER.NOBODY, fxChannel, inScope: mineSet.has(fxChannel) });
    Object.freeze(entry.fxChannels);
    Object.freeze(entry);
  }
  const unmapped = (name, region) => Object.freeze({ key: identityKey(name, region), label: channelLabel(name, region), fxChannels: Object.freeze([]), owner: OWNER.UNMAPPED,
    fxChannel: '', inScope: false });
  return Object.freeze({
    entries: [...entries.values()],
    // 一个渠道地区的归属：{ key, label, owner, fxChannel, fxChannels, inScope }。
    resolve: (name, region) => entries.get(identityKey(name, region)) || unmapped(name, region),
    // 我的分工里，没有任何清结算渠道映射到它的换汇渠道。
    withoutMapping: mine.filter((fxChannel) => ![...entries.values()].some((entry) => entry.fxChannels.includes(fxChannel)))
  });
}

module.exports = { OWNER, OWNER_LABELS, channelLabel, mappingRowOf, buildChannelIndex };
