'use strict';

// 平盘资金性质校验·调拨（🔴 资金口径，spec §4.4）：把网关原始调拨订单拆成出、入两笔，用账单修复表带出各自的 Reference，
// 再到银行对账单里找流水。纯函数，不读文件；一次处理一批互相有关联的订单与流水（见 run-task.js 的分组），各批互不影响。
//   找流水的顺序：Reference（同一 Reference、方向、币种的订单合计 = 银行合计）→ 主对账Id（方向、币种、金额都相等且正好一行，渠道与订单一致的优先）。
//   每一步都先只看本次对账单，入账再连同补导的买入方对账单看一遍。同批里不是由我发起的单也一起找，免得把别人的入账算到我的单上。
const { identityKey } = require('../../database/statement-account-source');
const { textOf } = require('../cells');
const { T, R, TRANSFER_HEADERS, AMOUNT_HEADERS, DATE_HEADERS, REPAIR_DONE } = require('./definitions');
const { DIRECTION } = require('./fund-types');
const { OWNER, channelLabel } = require('./channels');
const { currencyKey, comparableAmount, comparableValue, absolute, isZero, sumAmounts } = require('./values');
const { subtractCanonicalDecimals } = require('../../../main-process/financial-decimal');

const REPAIR_TYPE = Object.freeze({ ONE_ONE: 'one-one', ONE_MANY: 'one-many', MANY_ONE: 'many-one', NETTING: 'netting' });
// 中文写法来自账单修复表；数字写法见 constants/gateway-bill-recon-fields.js。
const REPAIR_TYPES = Object.freeze({
  '1对1': REPAIR_TYPE.ONE_ONE, '1对多': REPAIR_TYPE.ONE_MANY, '多对1': REPAIR_TYPE.MANY_ONE, '多对1(轧差合并)': REPAIR_TYPE.NETTING,
  0: REPAIR_TYPE.ONE_ONE, 1: REPAIR_TYPE.ONE_MANY, 2: REPAIR_TYPE.MANY_ONE, 3: REPAIR_TYPE.NETTING
});
const REPAIR_SOURCES = Object.freeze({ 'gateway_fundtransfer-out': DIRECTION.DEBIT, 'gateway_fundtransfer-in': DIRECTION.CREDIT });
const SIDE = Object.freeze({ [DIRECTION.DEBIT]: '出', [DIRECTION.CREDIT]: '入' });
const BANK_SIDE = Object.freeze({ [DIRECTION.DEBIT]: '清结算付款银行', [DIRECTION.CREDIT]: '清结算收款银行' });
const REASON = Object.freeze({
  PRIOR: 'prior-batch', ACCOUNT_NAME: 'account-name', BANK: 'bank-mismatch', INITIATOR: 'no-initiator', MAPPING: 'mapping-conflict', MIXED: 'mixed-orders',
  ORDER: 'order-problem', MULTIPLE: 'main-id-multiple', TAKEN: 'already-matched', NETTING: 'netting', REPAIR: 'repair-issue', MISMATCH: 'transfer-mismatch'
});
const MISSING = Object.freeze({ CHANNEL: 'channel-absent', ROW: 'row-absent', MISMATCH: 'mismatch' });
const MISSING_LABELS = Object.freeze({ [MISSING.CHANNEL]: '对账单里没有这个渠道', [MISSING.ROW]: '有这个渠道，但没有这一笔', [MISSING.MISMATCH]: '有这一笔，但金额、币种或方向不符' });

// —— 网关原始调拨订单 ——

// 账户名里从左数第 1 与第 2 个“-”之间的部分（开户地）；取不出为 null。
function regionOfAccountName(name) {
  const first = name.indexOf('-');
  const second = first < 0 ? -1 : name.indexOf('-', first + 1);
  return second < 0 ? null : name.slice(first + 1, second).trim() || null;
}
// 同一订单号可以重复导出多行，这三列会不同，其余各列相同的只算一张单（spec I10）。
const REPEAT_COLUMNS = new Set([T.fileId, T.systemCreated, T.systemUpdated]);
const COLUMN_TYPES = TRANSFER_HEADERS.map((header) => (AMOUNT_HEADERS.includes(header) ? 'amount' : DATE_HEADERS.includes(header) ? 'date' : ''));
// 一行调拨订单的检索列。content 相同的两行是同一张单。
function transferColumns(cells) {
  const text = (index) => textOf(cells[index]);
  return {
    orderNo: text(T.orderNo), mainId: text(T.mainId),
    content: JSON.stringify(cells.map((cell, index) => (REPEAT_COLUMNS.has(index) ? null : comparableValue(cell, COLUMN_TYPES[index])))),
    outCurrency: text(T.outCurrency), outAmount: absolute(comparableAmount(cells[T.outAmount])), payBank: text(T.payBank), payRegion: regionOfAccountName(text(T.payName)),
    inCurrency: text(T.inCurrency), inAmount: absolute(comparableAmount(cells[T.inAmount])), recvBank: text(T.recvBank), recvRegion: regionOfAccountName(text(T.recvName))
  };
}

// —— 账单修复表 ——

function repairTypeOf(value) {
  return REPAIR_TYPES[value.replace(/\s+/g, '').replace(/（/g, '(').replace(/）/g, ')')] || '';
}
// 账单修复表的一行；不是调拨的返回 null。
function repairColumns(cells) {
  const text = (index) => textOf(cells[index]);
  const direction = REPAIR_SOURCES[text(R.source).toLowerCase()];
  const orderNo = text(R.orderNo);
  if (!direction || !orderNo) return null;
  return { orderNo, direction, typeText: text(R.type), reference: text(R.reference), currency: currencyKey(text(R.currency)), amount: absolute(comparableAmount(cells[R.amount])),
    done: text(R.result) === REPAIR_DONE, originBizId: text(R.originBizId), reconBizId: text(R.reconBizId) };
}
// 同一行修复记录重复导出的只算一次（1对多要把各行的 Amount 加起来）。两个 BizId 都空的认不出是不是同一行，都留下。
function distinctRepairs(rows) {
  const seen = new Set();
  return rows.filter((row) => {
    if (!row.originBizId && !row.reconBizId) return true;
    const key = JSON.stringify([row.direction, row.typeText, row.reference, row.currency, row.amount, row.done, row.originBizId, row.reconBizId]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
// 一笔（出或入）用哪些 Reference 找流水：
//   parts       [{ reference, amount }]，Reference 这条路不成立时为 null
//   netted      是轧差合并（过滤掉，不用 Reference 找）
//   issue       修复表里有这一笔、却用不上的原因
//   references  修复表里出现过的全部 Reference（流水的单号落在这里面、又没对上的，要列入待确认）
//   shown       调拨平盘对账单里显示的 Reference
function referencePlan(rows, { currency, amount }) {
  const all = distinctRepairs(rows);
  const references = [...new Set(all.map((row) => row.reference).filter(Boolean))];
  const plan = (extra) => ({ parts: null, netted: false, issue: '', references, shown: references, repaired: all.length > 0, ...extra });
  if (!all.length) return plan({});
  if (!all.some((row) => row.done)) return plan({ issue: `处理结果不是“${REPAIR_DONE}”` });
  const used = all.filter((row) => row.done);
  const shown = [...new Set(used.map((row) => row.reference).filter(Boolean))];
  const unknown = used.find((row) => !repairTypeOf(row.typeText));
  if (unknown) return plan({ shown, issue: `Type「${unknown.typeText || '空'}」认不出` });
  const types = [...new Set(used.map((row) => repairTypeOf(row.typeText)))];
  if (types.length > 1) return plan({ shown, issue: types.includes(REPAIR_TYPE.NETTING) ? '同时有轧差合并和其他 Type' : '同一笔有不同的 Type' });
  if (types[0] === REPAIR_TYPE.NETTING) return plan({ shown: [], netted: true });
  if (used.some((row) => !row.reference)) return plan({ shown, issue: 'Reference 为空' });
  if (types[0] !== REPAIR_TYPE.ONE_MANY) {
    return shown.length > 1 ? plan({ shown, issue: `带出了 ${shown.length} 个不同的 Reference` }) : plan({ shown, parts: [{ reference: shown[0], amount }] });
  }
  if (used.some((row) => row.currency !== currency)) return plan({ shown, issue: '拆分的币种与订单不同' });
  if (used.some((row) => row.amount === null)) return plan({ shown, issue: '拆分的 Amount 不是有效金额' });
  const total = sumAmounts(used.map((row) => row.amount));
  if (total !== amount) return plan({ shown, issue: `拆分合计 ${total} 不等于订单金额 ${amount}` });
  return plan({ shown, parts: shown.map((reference) => ({ reference, amount: sumAmounts(used.filter((row) => row.reference === reference).map((row) => row.amount)) })) });
}

// 一张调拨单：variants 是同一订单号、内容不同的各行（transferColumns 的结果，按行的先后；可另带 seq 行号），repairs 是它在账单修复表里的行。
// 返回的结构只含普通值，可以存成 JSON；seq 是所取那一行的行号。problem 不为空时不参与找流水，单号对上它的调拨流水列入待确认。
function buildOrder({ id, variants, repairs }) {
  // 内容不同的几行里有换汇的，按换汇的那一行列进调拨平盘对账单。
  const isFx = (row) => Boolean(row.outCurrency && row.inCurrency) && currencyKey(row.outCurrency) !== currencyKey(row.inCurrency);
  const row = variants.find(isFx) || variants[0];
  const leg = (direction, currencyText, amount, bank, region) => {
    const currency = currencyKey(currencyText);
    return { direction, currency, currencyText, amount, label: channelLabel(bank, region === null ? '?' : region), key: region === null ? null : identityKey(bank, region), bank, region,
      ...referencePlan(repairs.filter((item) => item.direction === direction), { currency, amount }) };
  };
  let problem = '';
  if (variants.length > 1) problem = `同一订单号有 ${variants.length} 份不同的内容`;
  else if (!row.outCurrency || !row.inCurrency) problem = '付款币种或收款币种为空';
  else if ([row.outAmount, row.inAmount].some((amount) => amount === null || isZero(amount))) problem = '付款金额或收款金额不是有效的非 0 金额';
  return { id, seq: row.seq, orderNo: row.orderNo, fx: isFx(row), problem, mainIds: [...new Set(variants.map((item) => item.mainId).filter(Boolean))],
    out: leg(DIRECTION.DEBIT, row.outCurrency, row.outAmount, row.payBank, row.payRegion),
    in: leg(DIRECTION.CREDIT, row.inCurrency, row.inAmount, row.recvBank, row.recvRegion) };
}
// 一张单的全部单号（Reference 与主对账Id）：流水的 ReconciliationId 落在里面的才与它有关。
const numbersOf = (order) => [...new Set([...order.out.references, ...order.in.references, ...order.mainIds])];

// 调拨平盘对账单「说明」。owner：发起方（清结算付款银行的归属）。
function orderNote(order, owner) {
  const notes = [];
  if (order.problem) notes.push(order.problem);
  for (const leg of [order.out, order.in]) {
    const side = SIDE[leg.direction];
    if (leg.region === null) notes.push(`${leg.direction === DIRECTION.DEBIT ? '付款' : '收款'}账户名取不出开户地`);
    if (leg.netted) notes.push(`${side}：轧差合并，已过滤`);
    else if (leg.issue) notes.push(`${side}：账单修复表${leg.issue}`);
    else if (!leg.repaired) notes.push(`${side}：账单修复表里没有`);
  }
  if (owner && ![OWNER.MINE, OWNER.OTHER].includes(owner.owner)) notes.push(initiatorProblem(order, owner));
  return notes.join('；');
}
function initiatorProblem(order, owner) {
  if (order.out.region === null) return '付款账户名取不出开户地，找不到发起方';
  if (owner.owner === OWNER.CONFLICT) return `清结算付款银行「${owner.label}」映射到 ${owner.fxChannels.length} 个换汇渠道（${owner.fxChannels.join('、')}）`;
  if (owner.owner === OWNER.NOBODY) return `清结算付款银行「${owner.label}」映射到的换汇渠道「${owner.fxChannel}」不在分工表里，找不到发起方`;
  return `清结算付款银行「${owner.label}」没有映射，找不到发起方`;
}

// —— 找流水 ——

const money = (amount, currencyText) => `${amount} ${currencyText}`;
const amountWithFee = (flow) => flow.amountWithFee ?? flow.amount;
const equalsAmount = (flow, leg) => amountWithFee(flow) === leg.amount || flow.amount === leg.amount;
const listOrders = (orders) => (orders.length > 3 ? `${orders.slice(0, 3).map((item) => item.orderNo).join('、')} 等 ${orders.length} 张` : orders.map((item) => item.orderNo).join('、'));

// orders：buildOrder 的结果；流水 flows：[{ src, seq, bizId, reconId, direction, currency, currencyText, amount, amountWithFee, channelKey, channelLabel, isTransfer, prior }]，
//   src 0 本次对账单、1 补导的买入方对账单（BizId 与本次对账单相同的由调用方去掉）；isTransfer：FundType 是调拨；
//   prior：以前最近一个批次里它归了哪些单 [{ orderNo, batchNo }]。
// resolveOwner(bank, region)：渠道归属（channels.js）；channelPresent(key)：这个渠道在导入的对账单里有没有；
// absentOf(reference, direction)：账单修复表里用这个 Reference、却不在调拨单里的订单号（只用于说明）。
// 返回 { verdicts: Map(flow → 结论), claims: [{ flow, orderNo, direction }], missing: [缺买入方流水] }。缺买入方流水的 candidates：还缺的每一笔有哪些单号对得上的流水。
//   结论的 matched：完整对上了调拨单；
//   mineOrder：对上的单里有由我作发起方的；owed：没对上，但单号像是由我作为发起方回填的那笔收款 { text, fxChannel }（不在我的渠道里也要列给我处理，spec I21）。
function matchTransfers({ orders, flows, resolveOwner, channelPresent, absentOf = () => [] }) {
  const flowsByNo = new Map();
  for (const flow of flows) { const list = flowsByNo.get(flow.reconId); if (list) list.push(flow); else flowsByNo.set(flow.reconId, [flow]); }
  const flowsOf = (no) => (no ? flowsByNo.get(no) || [] : []);

  // 各单的运行状态。owner：发起方；payer：我是发起方的换汇单；mine：其中本身没有问题、可以自动处理的。
  const states = orders.map((order) => {
    const owner = order.out.region === null ? null : resolveOwner(order.out.bank, order.out.region);
    const payer = Boolean(order.fx && owner && owner.owner === OWNER.MINE);
    const state = { order, owner, payer, mine: payer && !order.problem, prior: null };
    state.legs = [order.out, order.in].map((leg) => ({ state, leg, matched: new Set(), main: null, ambiguous: null }));
    return state;
  });
  const legs = states.flatMap((state) => state.legs);
  const related = new Map();
  for (const state of states) {
    for (const no of numbersOf(state.order)) { const list = related.get(no); if (list) list.push(state); else related.set(no, [state]); }
  }

  // Reference 分组：同一 Reference、方向、币种的各单（keys：它们的渠道）。组里有本身有问题的单时合计说不准，不用这一组。
  const groups = new Map();
  const groupKey = (direction, reference, currency) => `${direction}|${currency}|${reference}`;
  for (const item of legs) {
    if (item.state.order.problem || !item.leg.parts) continue;
    for (const part of item.leg.parts) {
      const key = groupKey(item.leg.direction, part.reference, item.leg.currency);
      if (!groups.has(key)) groups.set(key, { direction: item.leg.direction, reference: part.reference, currency: item.leg.currency, members: [], keys: new Set(), flows: null });
      groups.get(key).members.push({ item, amount: part.amount });
      groups.get(key).keys.add(item.leg.key);
    }
  }
  const claims = new Map(); // 流水 → { how: 'reference' | 'main', items: [各单的这一笔], group, note }
  const claim = (flow, entry) => { const current = claims.get(flow); if (current) current.items.push(...entry.items); else claims.set(flow, { ...entry, items: [...entry.items] }); };
  const usable = (flow, { direction, currency }, withBuyers) => flow.direction === direction && flow.currency === currency && flow.amount !== null && (withBuyers || flow.src === 0);
  // FundType 不是调拨、渠道又与订单不同的，不算这张单的流水：调拨退回的 Wire Return、Ach Return，单号、币种、金额都可能与原单相同（spec I14）。
  const belongs = (flow, leg) => flow.isTransfer || flow.channelKey === leg.key;
  const groupFlows = (group, withBuyers) => flowsOf(group.reference).filter((flow) => usable(flow, group, withBuyers) && (flow.isTransfer || group.keys.has(flow.channelKey)));

  const matchReferences = (withBuyers) => {
    for (const group of groups.values()) {
      if (group.flows || (withBuyers && group.direction !== DIRECTION.CREDIT) || (related.get(group.reference) || []).some((state) => state.order.problem)) continue;
      const found = groupFlows(group, withBuyers);
      if (!found.length) continue;
      const total = sumAmounts(group.members.map((member) => member.amount));
      const plain = sumAmounts(found.map((flow) => flow.amount));
      const fee = sumAmounts(found.map(amountWithFee));
      if (total !== fee && total !== plain) continue;
      group.flows = found;
      for (const { item } of group.members) item.matched.add(group.reference);
      const how = `${group.members.length > 1 || found.length > 1 ? `${group.members.length} 张单合计 ${total} 与 ${found.length} 行流水合计` : `金额 ${total} 与流水`}相等${fee === plain ? '' : total === fee ? '（已加手续费）' : '（按原金额，未加手续费）'}`;
      for (const flow of found) claim(flow, { how: 'reference', items: group.members.map((member) => member.item), text: `Reference ${group.reference}，${how}` });
    }
  };
  // 主对账Id：Reference 一笔都没对上的才走。先各自找好再一起认领，同一行被两张单找到时两张都算（结论一致才采用）。
  // 先找渠道与订单一致的（sameChannel），一行都没有的再看其余的调拨流水：渠道不一致，要待确认。别的单已经对上不止一行、分不清的那几行不再看。
  const contested = new Set();
  const matchMainIds = (sameChannel, withBuyers) => {
    const picks = [];
    const unclear = [];
    for (const item of legs) {
      const { order } = item.state;
      if (order.problem || item.matched.size || item.main || item.ambiguous || (withBuyers && item.leg.direction !== DIRECTION.CREDIT)) continue;
      const found = order.mainIds.flatMap(flowsOf).filter((flow) => usable(flow, item.leg, withBuyers) && !claims.has(flow) && equalsAmount(flow, item.leg)
        && (sameChannel ? flow.channelKey === item.leg.key : flow.isTransfer && !contested.has(flow)));
      if (found.length === 1) picks.push([item, found[0]]); else if (found.length > 1) { item.ambiguous = found; unclear.push(...found); }
    }
    for (const flow of unclear) contested.add(flow);
    for (const [item, flow] of picks) {
      item.main = flow;
      const fee = amountWithFee(flow) === flow.amount ? '' : amountWithFee(flow) === item.leg.amount ? '（已加手续费）' : '（按原金额，未加手续费）';
      claim(flow, { how: 'main', items: [item], text: `主对账Id ${flow.reconId}，方向、币种相同，金额 ${item.leg.amount} 与流水相等${fee}` });
    }
  };
  for (const withBuyers of [false, true]) matchReferences(withBuyers);
  for (const sameChannel of [true, false]) for (const withBuyers of [false, true]) matchMainIds(sameChannel, withBuyers);

  // 跨批次：流水在以前最近一个批次里归了别的单（spec I7），这张单的两边都不自动处理。
  for (const [flow, entry] of claims) {
    if (!flow.prior || !flow.prior.length) continue;
    for (const { state } of entry.items) {
      if (!state.prior && !flow.prior.some((item) => item.orderNo === state.order.orderNo)) state.prior = { flow, orderNo: flow.prior[0].orderNo, batchNo: flow.prior[0].batchNo };
    }
  }

  const conclude = ({ state, leg }, flow) => {
    const { order, owner } = state;
    const pending = (reason, text) => ({ kind: 'pending', reason, text });
    if (state.prior) return pending(REASON.PRIOR, `流水 ${state.prior.flow.bizId} 在批次 ${state.prior.batchNo} 里归了调拨单 ${state.prior.orderNo}，这次对到的是 ${order.orderNo}`);
    if (leg.region === null) return pending(REASON.ACCOUNT_NAME, `调拨单 ${order.orderNo} 的${leg.direction === DIRECTION.DEBIT ? '付款' : '收款'}账户名取不出开户地`);
    if (leg.key !== flow.channelKey) return pending(REASON.BANK, `流水的渠道是「${flow.channelLabel}」，调拨单 ${order.orderNo} 的${BANK_SIDE[leg.direction]}是「${leg.label}」`);
    if (!order.fx) return { kind: 'plain', fxChannel: '' };
    if (owner && owner.owner === OWNER.MINE) return { kind: 'fx', fxChannel: owner.fxChannel };
    if (owner && owner.owner === OWNER.OTHER) return { kind: 'initiator', fxChannel: owner.fxChannel };
    return pending(owner && owner.owner === OWNER.CONFLICT ? REASON.MAPPING : REASON.INITIATOR, `调拨单 ${order.orderNo}：${initiatorProblem(order, owner)}`);
  };
  const verdicts = new Map();
  const claimed = [];
  for (const [flow, entry] of claims) {
    const related = [...new Set(entry.items.map((item) => item.state.order))];
    for (const item of entry.items) claimed.push({ flow, orderNo: item.state.order.orderNo, direction: item.leg.direction });
    const results = entry.items.map((item) => conclude(item, flow));
    const blocked = results.find((item) => item.kind === 'pending');
    const same = results.every((item) => item.kind === results[0].kind && item.fxChannel === results[0].fxChannel);
    const fx = related.find((order) => order.fx);
    const source = `${entry.how === 'main' ? '网关原始调拨订单' : fx ? '调拨平盘对账单' : '网关原始调拨订单'}：调拨单 ${listOrders(related)}，${entry.text}`;
    const order = related[0];
    const nature = order.fx ? `付 ${order.out.currencyText} 收 ${order.in.currencyText}，换汇` : `付款、收款币种相同（${order.out.currencyText}），不换汇`;
    // mineOrder：由我作发起方的换汇单对到了这一行（流水不在我的渠道里时，据此判断要不要由我回填）。
    const common = { matched: true, mineOrder: entry.items.some((item) => item.state.mine) };
    if (blocked) verdicts.set(flow, { ...common, kind: 'pending', reason: blocked.reason, fxChannel: '', basis: `${source}。${blocked.text}` });
    else if (!same) verdicts.set(flow, { ...common, kind: 'pending', reason: REASON.MIXED, fxChannel: '', basis: `${source}。这几张单的结论不同（有的换汇、有的不换汇，或应填的换汇渠道不同）` });
    else {
      const initiator = results[0].kind === 'plain' ? '' : `，发起方是「${order.out.label}」，换汇渠道「${results[0].fxChannel}」`;
      verdicts.set(flow, { ...common, kind: results[0].kind, reason: '', fxChannel: results[0].fxChannel, basis: `${source}；${nature}${initiator}` });
    }
  }

  // 由我作为发起方回填、收款还没找到的单，按它的收款可能用的单号记下（1对多已找到一部分的，只剩没找到的那几个）。
  const openNumbers = ({ order, legs: [, into] }) => {
    if (into.main) return [];
    if (!into.matched.size) return [...new Set([...into.leg.references, ...order.mainIds])];
    return into.leg.parts.filter((part) => !into.matched.has(part.reference)).map((part) => part.reference);
  };
  const owing = new Map();
  for (const state of states) {
    if (state.payer) for (const no of openNumbers(state)) { const list = owing.get(no); if (list) list.push(state); else owing.set(no, [state]); }
  }
  for (const [no, list] of owing) {
    const fxChannels = [...new Set(list.map((state) => state.owner.fxChannel))];
    owing.set(no, { text: `调拨单 ${listOrders(list.map((state) => state.order))} 的收款由你作为发起方回填`, fxChannel: fxChannels.length === 1 ? fxChannels[0] : '' });
  }

  // 单号对得上、却没有对上的流水：写明是哪张单、差在哪里。只有 FundType 是调拨的才据此列入待确认（decide.js，spec I14）。
  // 同一个 Reference 的合计与差额各行都一样，只算一次：占位的单号可能有几万行流水共用。
  const mismatchOf = (group) => {
    if (group.mismatch) return group.mismatch;
    const { reference, direction, members } = group;
    const total = sumAmounts(members.map((member) => member.amount));
    const found = groupFlows(group, direction === DIRECTION.CREDIT);
    const plain = sumAmounts(found.map((item) => item.amount));
    const absent = absentOf(reference, direction);
    group.mismatch = `Reference ${reference}：调拨单 ${listOrders(members.map((member) => member.item.state.order))} 合计 ${total}，流水 ${found.length} 行合计 ${plain}，差 ${absolute(subtractCanonicalDecimals(total, plain))}${
      absent.length ? `；账单修复表里还有 ${absent.slice(0, 3).join('、')}${absent.length > 3 ? ` 等 ${absent.length} 个订单` : ' '}用这个 Reference，调拨单里没有` : ''}`;
    return group.mismatch;
  };
  const describeMismatch = (flow, list) => {
    const group = groups.get(groupKey(flow.direction, flow.reconId, flow.currency));
    if (group) return mismatchOf(group);
    const flowText = `流水是${SIDE[flow.direction] || '方向不明'} ${money(flow.amount ?? '?', flow.currencyText)}`;
    const { order } = list[0];
    return `单号 ${flow.reconId} 对得上调拨单 ${listOrders(list.map((state) => state.order))}，方向、币种或金额不符：${flowText}，调拨单 ${order.orderNo} 付 ${money(order.out.amount, order.out.currencyText)}、收 ${money(order.in.amount, order.in.currencyText)}`;
  };
  // 单号对得上、方向币种金额也相同，但那张单已经对上别的流水：这一行是多出来的，可能重复付款、重复到账。
  const describeTaken = (item) => {
    const taken = item.main ? [item.main] : [...item.matched].flatMap((reference) => groups.get(groupKey(item.leg.direction, reference, item.leg.currency)).flows);
    return `调拨单 ${item.state.order.orderNo} 的${item.leg.direction === DIRECTION.DEBIT ? '付款' : '收款'} ${money(item.leg.amount, item.leg.currencyText)} 已经对上流水 ${taken.slice(0, 3).map((flow) => flow.bizId).join('、')}${
      taken.length > 3 ? ` 等 ${taken.length} 行` : ''}，这一行多出来，请核对是否重复`;
  };
  const ambiguousOf = new Map();
  for (const item of legs) for (const flow of item.ambiguous || []) if (!ambiguousOf.has(flow)) ambiguousOf.set(flow, item);
  for (const flow of flows) {
    if (claims.has(flow)) continue;
    const owed = flow.direction === DIRECTION.DEBIT ? null : owing.get(flow.reconId) || null;
    // 补导的买入方对账单只用来找由我回填的收款，其余的行不管。
    if (flow.src !== 0 && !owed) continue;
    const list = related.get(flow.reconId) || [];
    if (!list.length) continue;
    const near = (reason, basis) => verdicts.set(flow, { matched: false, mineOrder: false, owed, kind: 'pending', reason, fxChannel: '', basis });
    const problem = list.find((state) => state.order.problem);
    const items = list.flatMap((state) => state.legs).filter((item) => item.leg.references.includes(flow.reconId));
    const ambiguous = ambiguousOf.get(flow);
    const taken = list.flatMap((state) => state.legs).find((item) => (item.main || item.matched.size) && item.leg.direction === flow.direction && item.leg.currency === flow.currency && equalsAmount(flow, item.leg));
    const issue = items.find((item) => item.leg.direction === flow.direction && item.leg.issue);
    if (problem) near(REASON.ORDER, `调拨单 ${problem.order.orderNo}：${problem.order.problem}`);
    else if (ambiguous) near(REASON.MULTIPLE, `调拨单 ${ambiguous.state.order.orderNo} 的主对账Id ${flow.reconId} 对上 ${ambiguous.ambiguous.length} 行方向、币种、金额都相同的流水，分不出是哪一行`);
    else if (taken) near(REASON.TAKEN, describeTaken(taken));
    else if (items.some((item) => item.leg.netted) && !groups.has(groupKey(flow.direction, flow.reconId, flow.currency))) near(REASON.NETTING, `轧差合并，未自动处理：调拨单 ${listOrders([...new Set(items.filter((item) => item.leg.netted).map((item) => item.state.order))])}`);
    else if (issue) near(REASON.REPAIR, `调拨单 ${issue.state.order.orderNo} 的这一笔在账单修复表里${issue.leg.issue}，不能用 Reference 核对`);
    else near(REASON.MISMATCH, describeMismatch(flow, list));
  }

  // 买入方检查：我作发起方、付款流水确实在本次对账单里（对上了，或单号对得上、还在待确认里），入账却没找到的。轧差合并的、主对账Id 对上不止一行的不算缺（流水已列入待确认）。
  // 我的几张单用主对账Id 对到同一行时，这一行只算其中一张的：付款算给收款已找到的那张，收款算给付款流水在的那张，都一样时算订单号在前的；其余的照样查。
  const rowOwners = new Map();
  const ownsRow = (item, prefer) => {
    if (!rowOwners.has(item.main)) {
      const rivals = claims.get(item.main).items.filter(({ state }) => state.mine).sort((left, right) => (left.state.order.orderNo < right.state.order.orderNo ? -1 : 1));
      rowOwners.set(item.main, rivals.find(({ state }) => prefer(state)) || rivals[0]);
    }
    return rowOwners.get(item.main) === item;
  };
  const isReceived = ({ legs: [, into] }) => Boolean(into.main || into.matched.size);
  // 轧差的付款，银行那一行是合并后的净额，可能是反方向的。
  const waitsConfirm = ({ order, legs: [{ leg }] }) => [...new Set([...leg.references, ...order.mainIds])].some((no) => flowsOf(no)
    .some((flow) => flow.src === 0 && flow.isTransfer && !claims.has(flow) && (flow.direction === DIRECTION.DEBIT || (leg.netted && leg.references.includes(no)))));
  const paid = new Map();
  const isPaid = (state) => {
    const [out] = state.legs;
    if (!paid.has(state)) paid.set(state, out.matched.size > 0 || (out.main ? ownsRow(out, isReceived) : waitsConfirm(state)));
    return paid.get(state);
  };
  const missing = [];
  for (const state of states) {
    const { order } = state;
    const [out, into] = state.legs;
    if (!state.mine || into.ambiguous || into.leg.netted || !isPaid(state) || (into.main && ownsRow(into, isPaid))) continue;
    const open = into.leg.parts && !into.main ? into.leg.parts.filter((part) => !into.matched.has(part.reference)) : null;
    if (open && !open.length) continue;
    const partial = into.matched.size > 0;
    const near = openNumbers(state).flatMap(flowsOf).filter((flow) => !claims.has(flow) && !contested.has(flow) && flow.direction !== DIRECTION.DEBIT && belongs(flow, into.leg));
    // 1对多还缺几笔的，按各个 Reference 分开；主对账Id 相同的算进每一笔。
    const candidates = open && open.length > 1 ? open.map((part) => near.filter((flow) => flow.reconId === part.reference || (!partial && order.mainIds.includes(flow.reconId)))) : [near];
    missing.push({
      orderNo: order.orderNo, status: near.length ? MISSING.MISMATCH : into.leg.key !== null && !channelPresent(into.leg.key) ? MISSING.CHANNEL : MISSING.ROW,
      channelKey: into.leg.key, channelLabel: into.leg.label, payLabel: order.out.label, fxChannel: state.owner.fxChannel, currency: into.leg.currencyText,
      amount: partial ? sumAmounts(open.map((part) => part.amount)) : into.leg.amount, references: partial ? open.map((part) => part.reference) : into.leg.shown, mainIds: order.mainIds, candidates,
      note: [out.matched.size || out.main ? '' : '付款流水的单号对得上，还没有完全对上', into.main ? `与别的调拨单共用主对账Id ${into.main.reconId}，对账单里只有一行流水` : '',
        partial ? `1对多，${into.leg.parts.length} 笔里还有 ${open.length} 笔没找到` : '', into.leg.issue ? `账单修复表${into.leg.issue}` : '', near.length ? `对得上单号的流水：${near.slice(0, 3).map((flow) => `${flow.bizId}（${money(flow.amount ?? '?', flow.currencyText)}）`).join('、')}` : ''].filter(Boolean).join('；')
    });
  }
  return { verdicts, claims: claimed, missing };
}

module.exports = {
  REPAIR_TYPE, REASON, MISSING, MISSING_LABELS, regionOfAccountName, transferColumns, repairTypeOf, repairColumns, referencePlan, buildOrder, numbersOf, orderNote, matchTransfers
};
