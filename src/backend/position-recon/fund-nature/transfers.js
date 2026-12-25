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
const { allotRows } = require('./allot');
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
const MISSING = Object.freeze({ CHANNEL: 'channel-absent', ROW: 'row-absent', MISMATCH: 'mismatch', SKIPPED: 'skipped' });
const MISSING_LABELS = Object.freeze({ [MISSING.CHANNEL]: '对账单里没有这个渠道', [MISSING.ROW]: '有这个渠道，但没有这一笔', [MISSING.MISMATCH]: '有单号相同的，但金额、币种或方向不符',
  [MISSING.SKIPPED]: '有单号相同的，但 FundType 设为不校验' });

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
//   parts       [{ reference, amount }]，Reference 这条路不成立时为 null；1对多的一笔一项，几笔可以是同一个 Reference
//   netted      是轧差合并（过滤掉，不用 Reference 找）
//   issue       修复表里有这一笔、却用不上的原因
//   references  这一笔的全部 Reference（流水的单号落在这里面、又没对上的，要列入待确认）
//   shown       调拨平盘对账单里显示的 Reference
function referencePlan(rows, { currency, amount }) {
  const all = distinctRepairs(rows);
  const done = all.filter((row) => row.done);
  // 有修复成功的行时，没成功的一概不看，包括它们的 Reference（spec I11）。
  const used = done.length ? done : all;
  const references = [...new Set(used.map((row) => row.reference).filter(Boolean))];
  const plan = (extra) => ({ parts: null, netted: false, issue: '', references, shown: references, repaired: all.length > 0, ...extra });
  if (!all.length) return plan({});
  if (!done.length) return plan({ issue: `处理结果不是“${REPAIR_DONE}”` });
  const unknown = used.find((row) => !repairTypeOf(row.typeText));
  if (unknown) return plan({ issue: `Type「${unknown.typeText || '空'}」认不出` });
  const types = [...new Set(used.map((row) => repairTypeOf(row.typeText)))];
  if (types.length > 1) return plan({ issue: types.includes(REPAIR_TYPE.NETTING) ? '同时有轧差合并和其他 Type' : '同一笔有不同的 Type' });
  if (types[0] === REPAIR_TYPE.NETTING) return plan({ shown: [], netted: true });
  if (used.some((row) => !row.reference)) return plan({ issue: 'Reference 为空' });
  if (types[0] !== REPAIR_TYPE.ONE_MANY) {
    return references.length > 1 ? plan({ issue: `带出了 ${references.length} 个不同的 Reference` }) : plan({ parts: [{ reference: references[0], amount }] });
  }
  if (used.some((row) => row.currency !== currency)) return plan({ issue: '拆分的币种与订单不同' });
  if (used.some((row) => row.amount === null)) return plan({ issue: '拆分的 Amount 不是有效金额' });
  const total = sumAmounts(used.map((row) => row.amount));
  if (total !== amount) return plan({ issue: `拆分合计 ${total} 不等于订单金额 ${amount}` });
  return plan({ parts: used.map((row) => ({ reference: row.reference, amount: row.amount })) });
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
// 加上手续费之后的金额：没有手续费就是原金额，手续费不能用的为空文本（values.js bankColumns）。
const amountWithFee = (flow) => flow.amountWithFee ?? flow.amount;
const isAmount = (flow, amount) => amountWithFee(flow) === amount || flow.amount === amount;
// 金额是按哪一种对上的。fee：加手续费之后的，不能用为 null。
const feeNote = (plain, fee, wanted) => (fee === plain ? '' : fee === wanted ? '（已加手续费）' : `（按原金额，${fee === null ? '手续费认不出，或加上后为负' : '未加手续费'}）`);
const listOrders = (orders) => (orders.length > 3 ? `${orders.slice(0, 3).map((item) => item.orderNo).join('、')} 等 ${orders.length} 张` : orders.map((item) => item.orderNo).join('、'));
const listFlows = (flows, text) => `${flows.slice(0, 3).map(text).join('、')}${flows.length > 3 ? ` 等 ${flows.length} 行` : ''}`;
const pushTo = (map, key, value) => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };
const byNumber = (flows) => { const map = new Map(); for (const flow of flows) pushTo(map, flow.reconId, flow); return (no) => map.get(no) || []; };
const isTransferType = (flow) => flow.typeDirection !== 0;

// orders：buildOrder 的结果，按订单号排好；流水 flows：[{ src, seq, bizId, reconId, direction, currency, currencyText, amount, amountWithFee, channelKey, channelLabel,
//   typeDirection, skip, prior }]，src 0 本次对账单、1 补导的买入方对账单（BizId 与本次对账单相同的由调用方去掉）；typeDirection：FundType 是调拨入 1、调拨出 2、
//   不是调拨 0；skip：我的渠道里设为不校验的，不参与找流水、不进合计（spec I22）；prior：以前最近一个批次里它归了哪些单 [{ orderNo, batchNo }]。
// resolveOwner(bank, region)：渠道归属（channels.js）；channelPresent(key)：这个渠道在导入的对账单里有没有；
// absentOf(reference, direction)：账单修复表里用这个 Reference、却不在调拨单里的订单号（只用于说明）。
// 返回 { verdicts, claims: [{ flow, orderNo, direction }], missing, counted, ordersOf(no) }：
//   verdicts  Map(流水 → 结论)。没有的，是这些单都不认的流水，照自己的资金性质核对。结论的 matched：完整对上了调拨单；mine：不在我的渠道里也由我处理
//             （对上的单里有由我作发起方的；没对上，但像是由我回填的收款，或是它重复的到账）；owed：没对上、由我作为发起方回填、还没找到的收款
//             { text, fxChannel }，fxChannel 是建议填的换汇渠道，定不下来为空（spec I21）
//   missing   缺买入方流水，一笔一行（1对多 的各笔分开）。rule：哪些流水能算它的 { references, mainIds, channel, split }，见 allotFilled
//   counted   Set(流水)：没有对上、但已经算到某一笔收款上的（那一笔不算缺），人工填好了也不能再去抵别的缺口
//   ordersOf  这个单号的调拨单订单号
function matchTransfers({ orders, flows, resolveOwner, channelPresent, absentOf = () => [] }) {
  const flowsOf = byNumber(flows.filter((flow) => !flow.skip));
  const skippedOf = byNumber(flows.filter((flow) => flow.skip));

  // 各单的运行状态。owner：发起方；payer：我是发起方的换汇单；mine：其中本身没有问题、可以自动处理的。
  // 每一笔：numbers 它的全部单号，matched 对上了的 Reference，main 用主对账Id 找到的那一行，ambiguous 对上了却分不清的几行，open 还没找到流水的单号。
  const states = orders.map((order) => {
    const owner = order.out.region === null ? null : resolveOwner(order.out.bank, order.out.region);
    const payer = Boolean(order.fx && owner && owner.owner === OWNER.MINE);
    const state = { order, owner, payer, mine: payer && !order.problem, prior: null };
    state.legs = [order.out, order.in].map((leg) => ({ state, leg, numbers: [...new Set([...leg.references, ...order.mainIds])], matched: new Set(), main: null, ambiguous: null, open: null }));
    return state;
  });
  const legs = states.flatMap((state) => state.legs);
  const related = new Map();
  for (const state of states) for (const no of numbersOf(state.order)) pushTo(related, no, state);
  // 这个单号也是某张本身有问题的单的：说不准流水是哪一张的，不用它找流水，单号对得上的都待确认。
  const isDoubtful = (no) => (related.get(no) || []).some((state) => state.order.problem);

  // 流水是不是这一笔的（金额另说）。FundType 不是调拨的，渠道、方向、币种都与订单相同才算：调拨退回的 Wire Return、Ach Return，单号、币种、金额都可能与原单
  // 相同，但方向相反，或是在另一边的渠道（spec I14）。FundType 是调拨的，方向与 FundType 有一样说是这一笔就算；两样各说各的，渠道只与另一笔相同的归另一笔。
  // 轧差合并的，银行那一行是合并后的净额，可能是反方向的。
  const at = (flow, leg) => flow.channelKey === leg.key;
  const alike = (flow, leg) => at(flow, leg) && flow.direction === leg.direction && flow.currency === leg.currency;
  const says = (flow, direction) => flow.direction === direction || flow.typeDirection === direction;
  const fits = (flow, { state, leg }) => {
    if (!isTransferType(flow)) return alike(flow, leg);
    if (leg.netted && leg.references.includes(flow.reconId)) return true;
    const other = leg === state.order.out ? state.order.in : state.order.out;
    return says(flow, leg.direction) && !(says(flow, other.direction) && at(flow, other) && !at(flow, leg));
  };

  // Reference 分组：同一 Reference、方向、币种的各单（keys：它们的渠道）。
  const groups = new Map();
  const groupKey = (direction, reference, currency) => `${direction}|${currency}|${reference}`;
  for (const item of legs) {
    if (item.state.order.problem || !item.leg.parts) continue;
    for (const part of item.leg.parts) {
      const key = groupKey(item.leg.direction, part.reference, item.leg.currency);
      if (!groups.has(key)) groups.set(key, { direction: item.leg.direction, reference: part.reference, currency: item.leg.currency, members: [], keys: new Set(), flows: null });
      const { members, keys } = groups.get(key);
      const last = members[members.length - 1];
      if (last && last.item === item) last.amount = sumAmounts([last.amount, part.amount]); else members.push({ item, amount: part.amount });
      keys.add(item.leg.key);
    }
  }
  const claims = new Map(); // 流水 → { how: 'reference' | 'main', items: [各单的这一笔], text }
  const claim = (flow, entry) => { const current = claims.get(flow); if (current) current.items.push(...entry.items); else claims.set(flow, { ...entry, items: [...entry.items] }); };
  const usable = (flow, { direction, currency }, withBuyers) => flow.direction === direction && flow.currency === currency && flow.amount !== null && (withBuyers || flow.src === 0);
  const groupFlows = (group, withBuyers) => flowsOf(group.reference).filter((flow) => usable(flow, group, withBuyers) && (isTransferType(flow) || group.keys.has(flow.channelKey)));

  const matchReferences = (withBuyers) => {
    for (const group of groups.values()) {
      if (group.flows || (withBuyers && group.direction !== DIRECTION.CREDIT) || isDoubtful(group.reference)) continue;
      const found = groupFlows(group, withBuyers);
      if (!found.length) continue;
      const total = sumAmounts(group.members.map((member) => member.amount));
      const plain = sumAmounts(found.map((flow) => flow.amount));
      // 有一行的手续费不能用，这一组就只比原金额：不能有的加、有的不加。
      const fee = found.some((flow) => flow.amountWithFee === '') ? null : sumAmounts(found.map(amountWithFee));
      if (total !== fee && total !== plain) continue;
      group.flows = found;
      for (const { item } of group.members) item.matched.add(group.reference);
      const how = `${group.members.length > 1 || found.length > 1 ? `${group.members.length} 张单合计 ${total} 与 ${found.length} 行流水合计` : `金额 ${total} 与流水`}相等${feeNote(plain, fee, total)}`;
      for (const flow of found) claim(flow, { how: 'reference', items: group.members.map((member) => member.item), text: `Reference ${group.reference}，${how}` });
    }
  };
  // 主对账Id：Reference 一笔都没对上的才走。先各自找好再一起认领，同一行被两张单找到时两张都算（结论一致才采用）。
  // 先找渠道与订单一致的（sameChannel），一行都没有的再看其余的调拨流水：渠道不一致，要待确认。对上不止一行的分不清是哪一行（contested），那几行也不算给别的单。
  const contested = new Set();
  const matchMainIds = (sameChannel, withBuyers) => {
    const picks = [];
    for (const item of legs) {
      const { order } = item.state;
      if (order.problem || item.matched.size || item.main || item.ambiguous || (withBuyers && item.leg.direction !== DIRECTION.CREDIT)) continue;
      const found = order.mainIds.filter((no) => !isDoubtful(no)).flatMap(flowsOf).filter((flow) => usable(flow, item.leg, withBuyers) && !claims.has(flow) && isAmount(flow, item.leg.amount)
        && (sameChannel ? at(flow, item.leg) : isTransferType(flow) && !contested.has(flow)));
      if (found.length) picks.push([item, found]);
    }
    for (const [, found] of picks) if (found.length > 1) for (const flow of found) contested.add(flow);
    for (const [item, found] of picks) {
      const [flow] = found;
      if (contested.has(flow)) { item.ambiguous = found; continue; }
      item.main = flow;
      claim(flow, { how: 'main', items: [item], text: `主对账Id ${flow.reconId}，方向、币种相同，金额 ${item.leg.amount} 与流水相等${feeNote(flow.amount, amountWithFee(flow) || null, item.leg.amount)}` });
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
    if (!at(flow, leg)) return pending(REASON.BANK, `流水的渠道是「${flow.channelLabel}」，调拨单 ${order.orderNo} 的${BANK_SIDE[leg.direction]}是「${leg.label}」`);
    if (!order.fx) return { kind: 'plain', fxChannel: '' };
    if (owner && owner.owner === OWNER.MINE) return { kind: 'fx', fxChannel: owner.fxChannel };
    if (owner && owner.owner === OWNER.OTHER) return { kind: 'initiator', fxChannel: owner.fxChannel };
    return pending(owner && owner.owner === OWNER.CONFLICT ? REASON.MAPPING : REASON.INITIATOR, `调拨单 ${order.orderNo}：${initiatorProblem(order, owner)}`);
  };
  const verdicts = new Map();
  const claimed = [];
  for (const [flow, entry] of claims) {
    const matchedOrders = [...new Set(entry.items.map((item) => item.state.order))];
    for (const item of entry.items) claimed.push({ flow, orderNo: item.state.order.orderNo, direction: item.leg.direction });
    const results = entry.items.map((item) => conclude(item, flow));
    const blocked = results.find((item) => item.kind === 'pending');
    const same = results.every((item) => item.kind === results[0].kind && item.fxChannel === results[0].fxChannel);
    const fx = matchedOrders.find((order) => order.fx);
    const source = `${entry.how === 'main' ? '网关原始调拨订单' : fx ? '调拨平盘对账单' : '网关原始调拨订单'}：调拨单 ${listOrders(matchedOrders)}，${entry.text}`;
    const order = matchedOrders[0];
    const nature = order.fx ? `付 ${order.out.currencyText} 收 ${order.in.currencyText}，换汇` : `付款、收款币种相同（${order.out.currencyText}），不换汇`;
    const common = { matched: true, mine: entry.items.some((item) => item.state.mine) };
    if (blocked) verdicts.set(flow, { ...common, kind: 'pending', reason: blocked.reason, fxChannel: '', basis: `${source}。${blocked.text}` });
    else if (!same) verdicts.set(flow, { ...common, kind: 'pending', reason: REASON.MIXED, fxChannel: '', basis: `${source}。这几张单的结论不同（有的换汇、有的不换汇，或应填的换汇渠道不同）` });
    else {
      const initiator = results[0].kind === 'plain' ? '' : `，发起方是「${order.out.label}」，换汇渠道「${results[0].fxChannel}」`;
      verdicts.set(flow, { ...common, kind: results[0].kind, reason: '', fxChannel: results[0].fxChannel, basis: `${source}；${nature}${initiator}` });
    }
  }

  // 还没找到流水的单号。几张单用主对账Id 对上同一行的，这一行只够其中一张，分不出是哪一张，几张都算还在等（spec I31）。
  for (const item of legs) {
    item.open = new Set(item.matched.size ? item.leg.parts.map((part) => part.reference).filter((no) => !item.matched.has(no)) : item.main && claims.get(item.main).items.length < 2 ? [] : item.numbers);
  }

  // 像是由我作为发起方回填、还没找到的收款（spec I21）。渠道对得上的单优先。渠道、方向、币种都与收款一致，几张单都由我发起、应填的相同，又不是轧差的净额，才给建议值。
  // 同一个单号可能有几万行流水共用，结论按这几项记着，说明只写一次。
  const awaiting = new Map();
  for (const { legs: [, into] } of states) for (const no of into.open) pushTo(awaiting, no, into);
  const owedBy = new Map();
  const owedOf = (flow) => {
    if (!awaiting.has(flow.reconId)) return null;
    const key = JSON.stringify([flow.reconId, flow.channelKey, flow.direction, flow.currency, flow.typeDirection]);
    if (!owedBy.has(key)) {
      const fitting = awaiting.get(flow.reconId).filter((into) => fits(flow, into));
      const here = fitting.filter((into) => at(flow, into.leg));
      const found = here.length ? here : fitting;
      const own = found.filter(({ state }) => state.payer);
      const others = found.filter(({ state }) => !state.payer);
      const fxChannels = [...new Set(own.map(({ state }) => state.owner.fxChannel))];
      const sure = !others.length && fxChannels.length === 1 && own.every(({ leg }) => alike(flow, leg) && !leg.netted);
      const ordersOf = (list) => listOrders(list.map(({ state }) => state.order));
      owedBy.set(key, own.length ? { text: `调拨单 ${ordersOf(own)} 的收款由你作为发起方回填${others.length ? `；这个单号还对得上不由你回填的调拨单 ${ordersOf(others)}，请先核对是哪一张的` : ''}`,
        fxChannel: sure ? fxChannels[0] : '' } : null);
    }
    return owedBy.get(key);
  };

  // 单号对得上、却没有对上的流水：写明是哪张单、差在哪里，列入待确认（decide.js）。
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
  const describeMismatch = (flow, list, items) => {
    const group = groups.get(groupKey(flow.direction, flow.reconId, flow.currency));
    if (group) return mismatchOf(group);
    const flowText = `流水是${SIDE[flow.direction] || '方向不明'} ${money(flow.amount ?? '?', flow.currencyText)}`;
    const { order } = (items.find((item) => at(flow, item.leg)) || items[0] || list[0].legs[0]).state;
    return `单号 ${flow.reconId} 对得上调拨单 ${listOrders(list.map((state) => state.order))}，方向、币种或金额不符：${flowText}，调拨单 ${order.orderNo} 付 ${money(order.out.amount, order.out.currencyText)}、收 ${money(order.in.amount, order.in.currencyText)}`;
  };
  // 单号对得上，方向、币种相同，金额也与这一笔或已对上的某一行相同，但这个单号已经对上别的流水：这一行是多出来的，可能重复付款、重复到账（spec I33）。
  const foundRows = (item) => (item.main ? [item.main] : [...item.matched].flatMap((reference) => groups.get(groupKey(item.leg.direction, reference, item.leg.currency)).flows));
  const isRepeat = (flow, item) => {
    const { leg } = item;
    if (!(item.main || item.matched.size) || item.open.has(flow.reconId) || flow.direction !== leg.direction || flow.currency !== leg.currency || flow.amount === null || !(isTransferType(flow) || at(flow, leg))) return false;
    if (!item.amounts) item.amounts = new Set(foundRows(item).map((row) => row.amount));
    return isAmount(flow, leg.amount) || item.amounts.has(flow.amount);
  };
  const describeRepeat = (item) => `调拨单 ${item.state.order.orderNo} 的${item.leg.direction === DIRECTION.DEBIT ? '付款' : '收款'} ${money(item.leg.amount, item.leg.currencyText)} 已经对上流水 ${
    listFlows(foundRows(item), (row) => row.bizId)}，这一行多出来，请核对是否重复`;
  const ambiguousOf = new Map();
  for (const item of legs) for (const flow of item.ambiguous || []) if (!ambiguousOf.has(flow) || ambiguousOf.get(flow).ambiguous.length < item.ambiguous.length) ambiguousOf.set(flow, item);
  for (const flow of flows) {
    const list = related.get(flow.reconId);
    if (flow.skip || !list || claims.has(flow)) continue;
    const items = list.flatMap((state) => state.legs).filter((item) => item.numbers.includes(flow.reconId));
    const owed = owedOf(flow);
    const repeats = items.filter((item) => isRepeat(flow, item));
    const myRepeat = repeats.find(({ state, leg }) => state.payer && leg.direction === DIRECTION.CREDIT);
    // 补导的买入方对账单只用来找由我回填的收款：是还没找到的那一笔，或是已找到的重复到账，其余的行不管。
    if (flow.src !== 0 && !owed && !myRepeat) continue;
    // FundType 不是调拨的：这一笔还没找到流水，或已找到、这一行与它重复，才是这张单的；其余的照自己的资金性质核对（spec I14）。
    const awaited = items.filter((item) => item.open.has(flow.reconId) && alike(flow, item.leg));
    if (!isTransferType(flow) && !repeats.length && !awaited.length) continue;
    const near = (reason, basis) => verdicts.set(flow, { matched: false, mine: Boolean(owed || myRepeat), owed, kind: 'pending', reason, fxChannel: '', basis });
    const problem = list.find((state) => state.order.problem);
    const ambiguous = ambiguousOf.get(flow);
    const shared = awaited.find((item) => item.main && isAmount(flow, item.leg.amount));
    const named = items.filter((item) => item.leg.references.includes(flow.reconId));
    const netted = named.filter((item) => item.leg.netted);
    const issue = named.find((item) => item.leg.direction === flow.direction && item.leg.issue);
    if (problem) near(REASON.ORDER, `调拨单 ${problem.order.orderNo}：${problem.order.problem}`);
    else if (ambiguous) near(REASON.MULTIPLE, `调拨单 ${ambiguous.state.order.orderNo} 的主对账Id ${flow.reconId} 对上 ${ambiguous.ambiguous.length} 行方向、币种、金额都相同的流水，分不出是哪一行`);
    // 几张单用主对账Id 对上同一行，那一行只够一张单：这一行是其余几张的，还是重复的，分不出来。
    else if (shared) near(REASON.MULTIPLE, `调拨单 ${listOrders(claims.get(shared.main).items.map((item) => item.state.order))} 共用主对账Id ${flow.reconId}，方向、币种、金额都相同的流水 ${shared.main.bizId} 已经先对上，分不出这一行是哪一张的`);
    else if (repeats.length) near(REASON.TAKEN, describeRepeat(myRepeat || repeats[0]));
    else if (netted.length && !groups.has(groupKey(flow.direction, flow.reconId, flow.currency))) near(REASON.NETTING, `轧差合并，未自动处理：调拨单 ${listOrders([...new Set(netted.map((item) => item.state.order))])}`);
    else if (issue) near(REASON.REPAIR, `调拨单 ${issue.state.order.orderNo} 的这一笔在账单修复表里${issue.leg.issue}，不能用 Reference 核对`);
    else near(REASON.MISMATCH, describeMismatch(flow, list, items));
  }

  // 买入方检查：我作发起方、付款流水在本次对账单里，入账却没找到的，一笔一笔列（轧差合并的不算缺，流水已列入待确认）。
  // 一行流水只算一笔（spec I31，分法见 allot.js）。先给没有自己 Reference 的流水的单：有的那张，自己的流水就在待确认里；再者付款先给收款已找到的单，
  // 收款先给付款在的单；其余按订单号的先后。
  const mine = states.filter((state) => state.mine);
  const located = (item) => (item.main ? [item.main] : item.ambiguous || []);
  const loose = (item, numbers) => numbers.flatMap(flowsOf).filter((flow) => !claims.has(flow) && fits(flow, item));
  const inTurn = (items, ...firsts) => firsts.reduceRight((list, first) => [...list.filter(first), ...list.filter((item) => !first(item))], items);
  const isOwn = (flow, item) => item.leg.references.includes(flow.reconId);
  // 付款流水确实在本次对账单里：对上了，或单号对得上、还在待确认里（spec I32）。
  const unmatchedOuts = mine.map(({ legs: [out] }) => out).filter((out) => !out.matched.size);
  const payments = new Map(unmatchedOuts.map((out) => [out, [...new Set([...located(out), ...loose(out, out.numbers).filter((flow) => flow.src === 0)])]]));
  const paidRows = allotRows(inTurn(unmatchedOuts, (out) => !payments.get(out).some((flow) => isOwn(flow, out)), ({ state: { legs: [, into] } }) => into.matched.size > 0 || located(into).length > 0), {
    rowsOf: (out) => payments.get(out), isExact: (flow, out) => located(out).includes(flow), isShared: isOwn
  });
  const isPaid = ({ legs: [out] }) => out.matched.size > 0 || paidRows.has(out);
  // 收款渠道里单号对得上、没有对上的流水。收款账户名取不出开户地的，不限渠道。
  const nearIns = (into, numbers) => loose(into, numbers).filter((flow) => into.leg.key === null || at(flow, into.leg));
  // 要找的收款。asked：付款在、要问缺不缺的；其余的（付款不在，或轧差合并）只是占着用主对账Id 对上的那一行。
  const needs = [];
  for (const state of mine) {
    const { order, legs: [, into] } = state;
    const { leg } = into;
    const found = located(into);
    const paid = isPaid(state);
    const asked = paid && !leg.netted;
    if (!found.length && !asked) continue;
    const mainIds = into.matched.size ? [] : order.mainIds;
    const pieces = leg.parts && !found.length ? leg.parts.filter((part) => !into.matched.has(part.reference)).map((part) => ({ references: [part.reference], amount: part.amount })) : [{ references: leg.references, amount: leg.amount }];
    const hasOwn = nearIns(into, leg.references).length > 0;
    for (const { references, amount } of pieces) {
      const numbers = [...new Set([...references, ...mainIds])];
      needs.push({ state, into, amount, paid, asked, hasOwn, found, rule: { references, mainIds, channel: leg.key, split: Boolean(leg.parts) && leg.parts.length > 1 },
        rows: [...new Set([...found, ...(asked ? [...nearIns(into, numbers), ...numbers.flatMap(skippedOf).filter((flow) => alike(flow, leg))] : [])])] });
    }
  }
  // 用主对账Id 对上的，或渠道、方向、币种、金额都相同的，这一笔的流水就在这里，不算缺；单号相同、别的有不同的是“对不上”；没分到的才是真的没有。
  const isWhole = (flow, need) => need.found.includes(flow) || (alike(flow, need.into.leg) && isAmount(flow, need.amount));
  const inRows = allotRows(inTurn(needs, (need) => !need.hasOwn, (need) => need.paid), { rowsOf: (need) => need.rows, isExact: isWhole, isShared: (flow, need) => sharesRow(need.rule, flow.reconId) });
  const isHere = (need) => { const row = inRows.get(need); return Boolean(row) && !row.skip && isWhole(row, need); };
  const missing = needs.filter((need) => need.asked && !isHere(need)).map((need) => {
    const { state: { order, owner, legs: [out] }, into: { leg }, found, rule, rows } = need;
    const row = inRows.get(need);
    const elsewhere = row ? found : rows; // 单号对得上，但已经算到别的收款上的
    const near = row ? [row, ...rows.filter((flow) => flow !== row && !found.includes(flow))] : []; // 算到这一笔上的那一行写在最前面
    return {
      orderNo: order.orderNo, status: row ? (row.skip ? MISSING.SKIPPED : MISSING.MISMATCH) : leg.key !== null && !channelPresent(leg.key) ? MISSING.CHANNEL : MISSING.ROW,
      channelKey: leg.key, channelLabel: leg.label, payLabel: order.out.label, fxChannel: owner.fxChannel, currency: leg.currencyText, amount: need.amount, references: rule.references, mainIds: order.mainIds, rule,
      note: [out.matched.size || located(out).length ? '' : '付款流水的单号对得上，还没有完全对上', rule.split ? `1对多 ${leg.parts.length} 笔里的一笔` : '', leg.issue ? `账单修复表${leg.issue}` : '',
        elsewhere.length ? `单号相同的流水 ${listFlows(elsewhere, (flow) => flow.bizId)} 已经算到别的收款上` : '',
        near.length ? `单号相同的流水：${listFlows(near, (flow) => `${flow.bizId}（${money(flow.amount ?? '?', flow.currencyText)}${flow.skip ? '，FundType 设为不校验' : ''}）`)}` : ''].filter(Boolean).join('；')
    };
  });
  const counted = new Set(needs.filter(isHere).map((need) => inRows.get(need)).filter((flow) => !claims.has(flow)));
  return { verdicts, claims: claimed, missing, counted, ordersOf: (no) => (related.get(no) || []).map((state) => state.order.orderNo) };
}

// 几张单可以合用一行流水吗：这一行的单号是这一笔的 Reference（多对1 是几张单合成一行）。1对多拆成几笔的，一行只算一笔。
const sharesRow = ({ references, split }, no) => !split && references.includes(no);
// 人工填好的流水算到哪一笔缺的收款上。needs：matchTransfers 的 missing（按先后）[{ rule, amount }]；rows：[{ reconId, channelKey, amount, amountWithFee }]。返回 Map(need → 流水)。
function allotFilled(needs, rows) {
  const rowsOf = byNumber(rows);
  return allotRows(needs, { rowsOf: ({ rule }) => [...new Set([...rule.references, ...rule.mainIds])].flatMap(rowsOf).filter((row) => rule.channel === null || row.channelKey === rule.channel),
    isExact: (row, need) => isAmount(row, need.amount), isShared: (row, need) => sharesRow(need.rule, row.reconId) });
}

module.exports = {
  REPAIR_TYPE, REASON, MISSING, MISSING_LABELS, regionOfAccountName, transferColumns, repairTypeOf, repairColumns, referencePlan, buildOrder, numbersOf, orderNote, matchTransfers, allotFilled
};
