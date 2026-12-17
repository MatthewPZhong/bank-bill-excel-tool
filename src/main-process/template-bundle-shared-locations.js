'use strict';

// v3.2.31 模板包导入时「不同地区共用该模板」的核对（spec：changes/v3.2.31/feat/statement-account-table/spec.md）。
// 同一地区只能由一个模板或渠道输出：对方已有独立的 ZXC-EU 时，共用 EU 的 ZXC-US 不导入；反过来也一样。
// 按「本机现有归属 + 本包已导入的归属」逐个核对，只读；共用地区由 restoreTemplateBundleStatementChannels 与渠道归属一起写入。
// 包里带有共用地区的以包为准；没有带的（旧版本的包、没有勾选的模板）保留本机已勾选的地区。
const { describeSharedLocationConflicts, splitName } = require('../backend/database/statement-shared-location-repository');

// owners：本机的输出归属 [{ ownerType, id, name, sharedLocations }]；templates / channels：包内容；
// findTemplate(entry)：该条目会覆盖的本机模板（没有为 null）；channelNameOf(entry)：条目导入后归入的渠道（v≤4 的包按主 / 子模板推出）
function createBundleSharedLocationPlan({
  owners = [], templates = [], channels = [], findTemplate = () => null, channelNameOf = (entry) => entry.channelName
} = {}) {
  let current = owners.slice();
  const committed = new Set();
  const packedChannels = new Map(channels.map((channel) => [channel.name, channel]));
  const localIdOf = (entry) => {
    const template = findTemplate(entry);
    return template ? Number(template.id) : null;
  };
  const isTemplate = (owner, id) => owner.ownerType === 'template' && id !== null && owner.id === id;

  // 条目导入后的归属，以及会被它取代的本机归属
  function resolveOwner(channelName, entry) {
    if (channelName) {
      const packed = packedChannels.get(channelName);
      const memberIds = new Set(templates.filter((item) => channelNameOf(item) === channelName).map(localIdOf).filter((id) => id !== null));
      const local = current.find((owner) => owner.ownerType === 'channel' && owner.name === channelName);
      // 本机的同名普通模板归入该渠道时，它勾选的地区随之移到渠道（写入见 restoreTemplateBundleStatementChannels）
      const sameNamed = current.find((owner) => owner.ownerType === 'template' && owner.name === channelName && memberIds.has(owner.id));
      const keep = local && local.sharedLocations.length ? local : sameNamed || local;
      return {
        owner: { ownerType: 'channel', id: local ? local.id : null, name: channelName,
          sharedLocations: packed && packed.sharedLocations || (keep ? keep.sharedLocations : []) },
        replaces: (item) => item === local || (item.ownerType === 'template' && memberIds.has(item.id))
      };
    }
    const id = localIdOf(entry);
    const local = current.find((owner) => isTemplate(owner, id));
    return {
      owner: { ownerType: 'template', id, name: entry.name, sharedLocations: entry.sharedLocations || (local ? local.sharedLocations : []) },
      replaces: (item) => item === local
    };
  }

  function conflictLines({ owner, replaces }) {
    if (owner.sharedLocations.length) {
      const { bankName, location } = splitName(owner.name);
      if (!bankName || !location) return [`「${owner.name}」不是「银行渠道名-地区」形式的名称，不能共用其他地区`];
    }
    return describeSharedLocationConflicts(current.filter((item) => !replaces(item)), owner);
  }

  return {
    // 冲突说明，空数组 = 可以导入
    check(entry) {
      const channelName = channelNameOf(entry);
      const template = channelName || entry.sharedLocations ? null : findTemplate(entry);
      const channel = template && template.channelName
        && current.find((owner) => owner.ownerType === 'channel' && owner.name === template.channelName);
      // 共用地区记在渠道上，包里却是不属于渠道的模板、又没有共用地区：照单覆盖会丢掉地区、全部按模板名出账
      if (channel && channel.sharedLocations.length) {
        return [`本机的该模板属于共用了其他地区的渠道「${channel.name}」，模板文件里不属于渠道，也没有共用地区`];
      }
      const resolved = resolveOwner(channelName, entry);
      // 本机是共用了其他地区的普通模板、或属于另一个共用了其他地区的渠道，包里归入某个渠道、又没有写明渠道共用哪些地区：归入后
      //   这些地区没有着落，同样不导入。按导入前的本机归属看（同一渠道里先导入的条目会把它算作已归入）
      const packed = channelName ? packedChannels.get(channelName) : null;
      if (channelName && !(packed && packed.sharedLocations)) {
        const member = findTemplate(entry);
        const local = member && member.channelName
          ? owners.find((owner) => owner.ownerType === 'channel' && owner.name === member.channelName && owner.name !== channelName)
          : owners.find((owner) => isTemplate(owner, localIdOf(entry)));
        const dropped = local ? local.sharedLocations.filter((location) => !resolved.owner.sharedLocations.includes(location)) : [];
        if (dropped.length) {
          return [`本机的${local.ownerType === 'channel' ? '渠道' : '模板'}「${local.name}」共用了 ${dropped.join('、')}，模板文件把它归入渠道「${channelName}」，渠道没有共用这些地区`];
        }
      }
      return conflictLines(resolved);
    },
    checkChannel: (channelName) => conflictLines(resolveOwner(channelName, null)),
    // 条目已写入：后面的条目按它导入后的归属核对
    commit(entry, templateId) {
      const { owner, replaces } = resolveOwner(channelNameOf(entry), entry);
      // 同一渠道里还没有导入的模板可能会被跳过，仍占着自己原来的地区，等它自己导入时再取代（Codex 审查第 3 轮）
      const pendingIds = new Set(templates.filter((item) => item !== entry && !committed.has(item)).map(localIdOf).filter((id) => id !== null));
      committed.add(entry);
      current = current.filter((item) => !replaces(item) || (item.ownerType === 'template' && pendingIds.has(item.id)));
      // 与本机归属同样带上银行、地区：后面的条目按它们判断冲突
      current.push({ ...owner, ...splitName(owner.name), ...(owner.ownerType === 'template' ? { id: Number(templateId) } : {}) });
    }
  };
}

module.exports = { createBundleSharedLocationPlan };
