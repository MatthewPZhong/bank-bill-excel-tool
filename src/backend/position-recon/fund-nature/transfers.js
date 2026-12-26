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
const { allotExact, allotRows } = require('./allot');
const { groupBills, sumBills } = require('../merged-bills');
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
  ORDER: 'order-problem', MULTIPLE: 'main-id-multiple', TAKEN: 'already-matched', NETTING: 'netting', REPAIR: 'repair-issue', MISMATCH: 'transfer-mismatch', MERGED: 'merged-types'
});
const MISSING = Object.freeze({ CHANNEL: 'channel-absent', ROW: 'row-absent', MISMATCH: 'mismatch', SKIPPED: 'skipped', REJECTED: 'rejected' });
const MISSING_LABELS = Object.freeze({ [MISSING.CHANNEL]: '对账单里没有这个渠道', [MISSING.ROW]: '有这个渠道，但没有这一笔', [MISSING.MISMATCH]: '有单号相同的，但金额、币种或方向不符',
  [MISSING.SKIPPED]: '有单号相同的，但 FundType 设为不校验', [MISSING.REJECTED]: '原来算作它的流水，人工认定不是' });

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
//   merged      是多对1：几张单合成银行一行，可以合用一行流水
//   netted      是轧差合并（过滤掉，不用 Reference 找）；nettings 其中轧差合并的那几个 Reference
//   issue       修复表里有这一笔、却用不上的原因
//   references  这一笔的全部 Reference（流水的单号落在这里面、又没对上的，要列入待确认）
//   shown       调拨平盘对账单里显示的 Reference
function referencePlan(rows, { currency, amount }) {
  const all = distinctRepairs(rows);
  const done = all.filter((row) => row.done);
  // 有修复成功的行时，没成功的一概不看，包括它们的 Reference（spec I11）。
  const used = done.length ? done : all;
  const referencesOf = (list) => [...new Set(list.map((row) => row.reference).filter(Boolean))];
  const references = referencesOf(used);
  const nettings = referencesOf(done.filter((row) => repairTypeOf(row.typeText) === REPAIR_TYPE.NETTING));
  const plan = (extra) => ({ parts: null, merged: false, netted: false, nettings, issue: '', references, shown: references, repaired: all.length > 0, ...extra });
  if (!all.length) return plan({});
  if (!done.length) return plan({ issue: `处理结果不是“${REPAIR_DONE}”` });
  const unknown = used.find((row) => !repairTypeOf(row.typeText));
  if (unknown) return plan({ issue: `Type「${unknown.typeText || '空'}」认不出` });
  const types = [...new Set(used.map((row) => repairTypeOf(row.typeText)))];
  if (types.length > 1) return plan({ issue: types.includes(REPAIR_TYPE.NETTING) ? '同时有轧差合并和其他 Type' : '同一笔有不同的 Type' });
  if (types[0] === REPAIR_TYPE.NETTING) return plan({ shown: [], netted: true });
  if (used.some((row) => !row.reference)) return plan({ issue: 'Reference 为空' });
  if (types[0] !== REPAIR_TYPE.ONE_MANY) {
    return references.length > 1 ? plan({ issue: `带出了 ${references.length} 个不同的 Reference` })
      : plan({ parts: [{ reference: references[0], amount }], merged: types[0] === REPAIR_TYPE.MANY_ONE });
  }
  if (used.some((row) => row.currency !== currency)) return plan({ issue: '拆分的币种与订单不同' });
  if (used.some((row) => row.amount === null)) return plan({ issue: '拆分的 Amount 不是有效金额' });
  const total = sumAmounts(used.map((row) => row.amount));
  if (total !== amount) return plan({ issue: `拆分合计 ${total} 不等于订单金额 ${amount}` });
  return plan({ parts: used.map((row) => ({ reference: row.reference, amount: row.amount })) });
}

// 一张调拨单：variants 是同一订单号、内容不同的各行（transferColumns 的结果，按行的先后；可另带 seq 行号），repairs 是它在账单修复表里的行。
// 返回的结构只含普通值，可以存成 JSON；seq 是所取那一行的行号。problem 不为空时不参与找流水，单号对上它的调拨流水列入待确认。
// faces：内容不同的各份的收付款 [{ fx, out, in }]，认流水时哪一份都要看（spec I10），免得结论随各行的先后变；只有一份的没有这一项。
function buildOrder({ id, variants, repairs }) {
  const sideOf = (currencyText, amount, bank, region) => ({ currency: currencyKey(currencyText), currencyText, amount, label: channelLabel(bank, region === null ? '?' : region),
    key: region === null ? null : identityKey(bank, region), bank, region });
  const faces = variants.map((item) => ({ fx: Boolean(item.outCurrency && item.inCurrency) && currencyKey(item.outCurrency) !== currencyKey(item.inCurrency),
    out: sideOf(item.outCurrency, item.outAmount, item.payBank, item.payRegion), in: sideOf(item.inCurrency, item.inAmount, item.recvBank, item.recvRegion) }));
  // 内容不同的几行里有换汇的，按换汇的那一行列进调拨平盘对账单。
  const shown = Math.max(0, faces.findIndex((face) => face.fx));
  const row = variants[shown];
  const leg = (direction, side) => ({ direction, ...side, ...referencePlan(repairs.filter((item) => item.direction === direction), side) });
  let problem = '';
  if (variants.length > 1) problem = `同一订单号有 ${variants.length} 份不同的内容`;
  else if (!row.outCurrency || !row.inCurrency) problem = '付款币种或收款币种为空';
  else if ([row.outAmount, row.inAmount].some((amount) => amount === null || isZero(amount))) problem = '付款金额或收款金额不是有效的非 0 金额';
  return { id, seq: row.seq, orderNo: row.orderNo, fx: faces[shown].fx, problem, mainIds: [...new Set(variants.map((item) => item.mainId).filter(Boolean))],
    out: leg(DIRECTION.DEBIT, faces[shown].out), in: leg(DIRECTION.CREDIT, faces[shown].in), ...(faces.length > 1 ? { faces } : {}) };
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

const money = (amount, currencyText) => `${amount} ${currencyText || '（币种为空）'}`;
// 加上手续费之后的金额：没有手续费就是原金额，手续费不能用的为空文本（values.js bankColumns）。
const amountWithFee = (flow) => flow.amountWithFee ?? flow.amount;
const isAmount = (flow, amount) => amountWithFee(flow) === amount || flow.amount === amount;
const amountsOf = (flow) => [flow.amount, amountWithFee(flow)].filter(Boolean);
// 有一边认不出（为空）的当作相同：用在“说不准的不能放过去”的地方。
const maybeSame = (left, right) => !left || !right || left === right;
// 金额是按哪一种对上的。fee：加手续费之后的，不能用为 null。
const feeNote = (plain, fee, wanted) => (fee === plain ? '' : fee === wanted ? '（已加手续费）' : `（按原金额，${fee === null ? '手续费认不出，或加上后为负' : '未加手续费'}）`);
// 流水的说法：已合并的写明几行合计，不然与每一行自己的金额对不上。
const flowName = (flow) => (flow.rows ? `流水 ${flow.rows.length} 行（已合并）合计` : '流水');
const thisFlow = (flow) => (flow.rows ? `这一笔（${flowName(flow)} ${flow.amount}）` : '这一行');
const listOrders = (orders) => (orders.length > 3 ? `${orders.slice(0, 3).map((item) => item.orderNo).join('、')} 等 ${orders.length} 张` : orders.map((item) => item.orderNo).join('、'));
const listFlows = (flows, text) => `${flows.slice(0, 3).map(text).join('、')}${flows.length > 3 ? ` 等 ${flows.length} 行` : ''}`;
const pushTo = (map, key, value) => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };
const byNumber = (flows) => { const map = new Map(); for (const flow of flows) pushTo(map, flow.reconId, flow); return (no) => map.get(no) || []; };
const isTransferType = (flow) => flow.typeDirection !== 0;
// 已合并的子账单合成的一笔（rows）按各行算：有几行；其中哪一行在以前的批次里归了别的单。
const countRows = (flows) => flows.reduce((count, flow) => count + (flow.rows ? flow.rows.length : 1), 0);
const priorRowOf = (flow, isMine) => (flow.rows || [flow]).find(({ prior }) => prior && prior.length && !prior.some((item) => isMine(item.orderNo)));
const SIDES = Object.freeze([DIRECTION.DEBIT, DIRECTION.CREDIT]);

// orders：buildOrder 的结果，按订单号排好；流水 flows：[{ src, seq, bizId, reconId, direction, currency, currencyText, amount, amountWithFee, channelKey, channelLabel,
//   typeDirection, skip, prior }]，src 0 本次对账单、1 补导的买入方对账单（BizId 与本次对账单相同的由调用方去掉）；typeDirection：FundType 是调拨入 1、调拨出 2、
//   不是调拨 0；skip：我的渠道里设为不校验的，不参与找流水、不进合计（spec I22）；prior：以前最近一个批次里它归了哪些单 [{ orderNo, batchNo }]；
//   merged：已合并的子账单，先由 matchTransfers 合成一笔（rows 是各行）。
// resolveOwner(bank, region)：渠道归属（channels.js）；channelPresent(key)：这个渠道在导入的对账单里有没有；
// absentOf(reference, direction)：账单修复表里用这个 Reference、却不在调拨单里的订单号（只用于说明）。
// 返回 { verdicts, claims: [{ flow, orderNo, direction }], missing, arrived, linksOf(no) }：
//   verdicts  Map(流水 → 结论)。没有的，是这些单都不认的流水，照自己的资金性质核对。结论的 matched：完整对上了调拨单；mine：不在我的渠道里也由我处理
//             （对上的单里有由我作发起方的；没对上，但像是由我回填的收款，或是它重复的到账）；owed：没对上、由我作为发起方回填、还没找到的收款
//             { text, fxChannel }，fxChannel 是建议填的换汇渠道，定不下来为空（spec I21）；byMe：可能是它的单全都由我发起，不能说成等别人回填
//   missing   缺买入方流水，一笔一行（1对多 的各笔分开）。rule：哪些流水能算它的 { references, mainIds, channels, currency, fxChannel, merged, own, asked }，见 allotFilled
//   arrived   已经到了的收款 [{ flows, receipts }]：flows 对上了、或没有对上但已经算到这几笔上的流水，receipts 是这几笔里由我发起的，写法同 missing；rule.asked 为假的
//             （付款不在，或轧差合并）不问缺不缺。人工认定不是的，这几笔重新算缺；其余的不能再去抵别的缺口（result-tables.js settleReceipts，spec I42）
//   linksOf   这个单号是哪几张单、哪个方向、什么币种的 [{ orderNo, direction, currency }]：Reference 只算它所在的那一笔，主对账Id 两个方向都算，轧差合并的净额可能是
//             反方向的，也都算；内容有几份、币种不同的各列一项
function matchFlows({ orders, flows, resolveOwner, channelPresent, absentOf = () => [] }) {
  const flowsOf = byNumber(flows.filter((flow) => !flow.skip));
  const skippedOf = byNumber(flows.filter((flow) => flow.skip));

  // 各单的运行状态。owner：发起方；payer：我是发起方的换汇单，fxChannel 是该填的换汇渠道（内容有几份的，有一份是就算，各份都是的 solely 为真；各份不一样的，
  // fxChannel 为空；有一边币种为空、看不出是不是换汇的，付款渠道是我的也算，fxChannel 同样为空）。本身有问题的单不参与找流水，不会有对上的流水。
  // 每一笔：faces 各份内容的这一笔，numbers 它的全部单号，matched 对上了的 Reference，main 用主对账Id 找到的那一行，ambiguous 对上了却分不清的几行，
  // open 还没找到流水的单号，amounts 已经对上的各是多少钱（用到时才算）。
  const ownerOf = ({ out }) => (out.region === null ? null : resolveOwner(out.bank, out.region));
  const states = orders.map((order) => {
    const faces = order.faces || [order];
    const targets = [...new Set(faces.map((face) => { const payer = face.fx && ownerOf(face); return payer && payer.owner === OWNER.MINE ? payer.fxChannel : ''; }))];
    const payer = targets.some(Boolean) || faces.some((face) => (!face.out.currency || !face.in.currency) && ownerOf(face)?.owner === OWNER.MINE);
    const state = { order, owner: ownerOf(order), payer, solely: targets.every(Boolean), fxChannel: targets.length === 1 ? targets[0] : '', prior: null };
    state.legs = ['out', 'in'].map((side) => ({ state, leg: order[side], faces: faces.map((face) => face[side]), numbers: [...new Set([...order[side].references, ...order.mainIds])], matched: new Set(),
      main: null, ambiguous: null, open: null, amounts: null }));
    return state;
  });
  const legs = states.flatMap((state) => state.legs);
  const related = new Map();
  for (const state of states) for (const no of numbersOf(state.order)) pushTo(related, no, state);
  const nettedLegs = new Map();
  for (const item of legs) for (const no of item.leg.nettings) pushTo(nettedLegs, no, item);
  // 这个单号也是某张本身有问题的单的：说不准流水是哪一张的，不用它找流水，单号对得上的都待确认。
  const isDoubtful = (no) => (related.get(no) || []).some((state) => state.order.problem);

  // 流水是不是这一笔的（金额另说，spec I14、I32）。
  //   FundType 不是调拨的：渠道、方向、币种都与订单相同才算——调拨退回的 Wire Return、Ach Return，单号、币种、金额都可能与原单相同，但方向相反，或是在另一边的
  //   渠道。说不准的不能放过去：内容有几份的与任一份相同就算，哪一边取不出渠道、方向、币种的当作相同（resembles）。
  //   FundType 是调拨的：方向与 FundType 有一样说是这一笔就算；两样各说各的，看渠道、币种与哪一笔对得上的多，一样多的两笔都算。内容有几份的，付款、收款拿
  //   同一份的来比，有一份说得通就算。
  //   轧差合并的，银行那一行是合并后的净额，可能是反方向的。
  const at = (flow, { faces }) => faces.some((face) => flow.channelKey === face.key);
  const alike = (flow, { leg, faces }) => flow.direction === leg.direction && faces.every((face) => flow.channelKey === face.key && flow.currency === face.currency);
  const maybeAt = (flow, { faces }) => faces.some((face) => maybeSame(flow.channelKey, face.key));
  const maybeHere = (flow, { faces }) => faces.some((face) => maybeSame(flow.channelKey, face.key) && maybeSame(flow.currency, face.currency));
  const resembles = (flow, item) => (flow.direction === item.leg.direction || !SIDES.includes(flow.direction)) && maybeHere(flow, item);
  const says = (flow, { leg }) => flow.direction === leg.direction || flow.typeDirection === leg.direction;
  const likeness = (flow, face) => Number(flow.channelKey === face.key) + Number(flow.currency === face.currency);
  const fits = (flow, item) => {
    const isNet = item.leg.nettings.includes(flow.reconId);
    if (!isTransferType(flow)) return resembles(flow, item) || (isNet && maybeHere(flow, item));
    if (isNet) return true;
    const other = item.state.legs.find((candidate) => candidate !== item);
    return says(flow, item) && (!says(flow, other) || item.faces.some((face, index) => likeness(flow, face) >= likeness(flow, other.faces[index])));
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
  const claim = (flow, entry) => { const current = claims.get(flow); if (current) for (const item of entry.items) current.items.push(item); else claims.set(flow, { ...entry, items: [...entry.items] }); };
  const usable = (flow, { direction, currency }, withBuyers) => flow.direction === direction && flow.currency === currency && flow.amount !== null && (withBuyers || flow.src === 0);
  const groupFlows = (group, withBuyers) => flowsOf(group.reference).filter((flow) => usable(flow, group, withBuyers) && (isTransferType(flow) || group.keys.has(flow.channelKey) || group.keys.has(null)));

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
      const rows = countRows(found);
      const how = `${group.members.length > 1 || rows > 1 ? `${group.members.length} 张单合计 ${total} 与 ${rows} 行流水合计` : `金额 ${total} 与流水`}相等${feeNote(plain, fee, total)}`;
      for (const flow of found) claim(flow, { how: 'reference', items: group.members.map((member) => member.item), text: `Reference ${group.reference}，${how}` });
    }
  };
  // 还没用 Reference 对上的各笔拆分；它们合起来是多少（一笔都没对上的就是整笔）；等着的各种金额：各笔拆分，或合成一行的合计。
  const partsLeft = ({ leg, matched }) => (leg.parts || []).filter((part) => !matched.has(part.reference));
  const amountLeft = (item) => (item.matched.size ? sumAmounts(partsLeft(item).map((part) => part.amount)) : item.leg.amount);
  const amountsDue = (item) => { const left = partsLeft(item).map((part) => part.amount); const whole = amountLeft(item); return left.includes(whole) ? left : [...left, whole]; };
  // 正好是哪张单的那一行：单号是它的主对账Id，渠道、方向、币种也相同，金额是 amountsIn(这一笔) 里的一个。用到时才建索引。
  const isRowOf = (amountsIn) => {
    const keyOf = (no, { key, direction, currency }, amount) => JSON.stringify([no, key, direction, currency, amount]);
    let keys = null;
    return (flow) => {
      if (!keys) keys = new Set(legs.flatMap((item) => amountsIn(item).flatMap((amount) => item.state.order.mainIds.map((no) => keyOf(no, item.leg, amount)))));
      return amountsOf(flow).some((amount) => keys.has(keyOf(flow.reconId, { key: flow.channelKey, direction: flow.direction, currency: flow.currency }, amount)));
    };
  };
  const dueOf = (item) => (item.matched.size && partsLeft(item).length ? amountsDue(item) : []);
  const isAwaited = isRowOf(dueOf); // 1对多 对上一部分的，还在等的（spec I41）
  const isKnown = isRowOf((item) => [item.leg.amount, ...(item.leg.parts || []).map((part) => part.amount), ...dueOf(item)]); // 任何一张单的：是它的，或是它重复的
  // 主对账Id：Reference 一笔都没对上的才走。先各自找好再一起认领，同一行被两张单找到时两张都算（结论一致才采用）。
  // 先找渠道与订单一致的（sameChannel），一行都没有的再看其余的调拨流水：渠道不一致，要待确认。对上不止一行的分不清是哪一行（contested），那几行也不算给别的单。
  // 1对多 对上一部分的还在等的那一行不去认；看其余渠道时，正好是别的单的那一行也不去认。
  const contested = new Set();
  const matchMainIds = (sameChannel, withBuyers) => {
    const picks = [];
    for (const item of legs) {
      const { order } = item.state;
      if (order.problem || item.matched.size || item.main || item.ambiguous || (withBuyers && item.leg.direction !== DIRECTION.CREDIT)) continue;
      const found = order.mainIds.filter((no) => !isDoubtful(no)).flatMap(flowsOf).filter((flow) => usable(flow, item.leg, withBuyers) && !claims.has(flow) && isAmount(flow, item.leg.amount)
        && (sameChannel ? at(flow, item) && !isAwaited(flow) : isTransferType(flow) && !isKnown(flow)));
      if (found.length) picks.push([item, found]);
    }
    for (const [, found] of picks) if (found.length > 1) for (const flow of found) contested.add(flow);
    for (const [item, found] of picks) {
      const [flow] = found;
      if (contested.has(flow)) { item.ambiguous = found; continue; }
      item.main = flow;
      claim(flow, { how: 'main', items: [item], text: `主对账Id ${flow.reconId}，方向、币种相同，金额 ${item.leg.amount} 与${flowName(flow)}相等${feeNote(flow.amount, amountWithFee(flow) || null, item.leg.amount)}` });
    }
  };
  for (const withBuyers of [false, true]) matchReferences(withBuyers);
  for (const sameChannel of [true, false]) for (const withBuyers of [false, true]) matchMainIds(sameChannel, withBuyers);

  // 跨批次：流水在以前最近一个批次里归了别的单（spec I7），这张单的两边都不自动处理。
  for (const [flow, entry] of claims) {
    for (const { state } of entry.items) {
      const row = state.prior ? null : priorRowOf(flow, (orderNo) => orderNo === state.order.orderNo);
      if (row) state.prior = { flow: row, orderNo: row.prior[0].orderNo, batchNo: row.prior[0].batchNo };
    }
  }

  // 还没找到流水的单号。几张单用主对账Id 对上同一行的，这一行只够其中一张，分不出是哪一张，几张都算还在等（spec I31）。1对多 只对上一部分的，其余几笔到账时单号
  // 可能写主对账Id，也还在等（spec I41）。
  for (const item of legs) {
    const left = item.matched.size ? partsLeft(item).map((part) => part.reference) : [];
    item.open = new Set(item.matched.size ? (left.length ? [...left, ...item.state.order.mainIds] : []) : item.main && claims.get(item.main).items.length < 2 ? [] : item.numbers);
  }
  // 单号是轧差合并的 Reference、那几笔又还没有着落：这一行可能是合并后的净额，说不准是谁的（spec I40）。items：已经认领它的各笔，其中轧差合并的那几笔就是用主对账Id
  // 找到了自己的流水，不算；别的照样要看。
  const nettedWith = (flow, items = []) => (nettedLegs.get(flow.reconId) || []).filter((item) => !items.includes(item) && item.open.has(flow.reconId) && maybeHere(flow, item));
  const ordersOf = (items) => [...new Set(items.map((item) => item.state.order))];

  const accountNameText = ({ state, leg }) => `调拨单 ${state.order.orderNo} 的${leg.direction === DIRECTION.DEBIT ? '付款' : '收款'}账户名取不出开户地`;
  const conclude = (item, flow) => {
    const { state, leg } = item;
    const { order, owner } = state;
    const pending = (reason, text) => ({ kind: 'pending', reason, text });
    if (state.prior) return pending(REASON.PRIOR, `流水 ${state.prior.flow.bizId} 在批次 ${state.prior.batchNo} 里归了调拨单 ${state.prior.orderNo}，这次对到的是 ${order.orderNo}`);
    if (leg.region === null) return pending(REASON.ACCOUNT_NAME, accountNameText(item));
    if (!at(flow, item)) return pending(REASON.BANK, `流水的渠道是「${flow.channelLabel}」，调拨单 ${order.orderNo} 的${BANK_SIDE[leg.direction]}是「${leg.label}」`);
    if (!order.fx) return { kind: 'plain', fxChannel: '' };
    if (owner && owner.owner === OWNER.MINE) return { kind: 'fx', fxChannel: owner.fxChannel };
    if (owner && owner.owner === OWNER.OTHER) return { kind: 'initiator', fxChannel: owner.fxChannel };
    return pending(owner && owner.owner === OWNER.CONFLICT ? REASON.MAPPING : REASON.INITIATOR, `调拨单 ${order.orderNo}：${initiatorProblem(order, owner)}`);
  };
  // 收款是哪个渠道、什么币种、多少钱说得准：内容有几份的，各份的收款都相同。
  const hasReceipt = ({ legs: [, { leg, faces }] }) => leg.amount !== null && !isZero(leg.amount) && leg.currency !== ''
    && faces.every((face) => face.key === leg.key && face.currency === leg.currency && face.amount === leg.amount);
  const nettedText = (items) => `这个单号也是调拨单 ${listOrders(ordersOf(items))} 轧差合并的 Reference，可能是合并后的净额`;
  const verdicts = new Map();
  const claimed = [];
  for (const [flow, entry] of claims) {
    const matchedOrders = ordersOf(entry.items);
    const netted = nettedWith(flow, entry.items);
    // 说不准是不是轧差净额的不登记归属：人工填成调拨的，单号对得上的几张单都登记（adjust-task.js settleClaims）。
    if (!netted.length) for (const item of entry.items) claimed.push({ flow, orderNo: item.state.order.orderNo, direction: item.leg.direction });
    const results = entry.items.map((item) => conclude(item, flow));
    const blocked = results.find((item) => item.kind === 'pending');
    const same = results.every((item) => item.kind === results[0].kind && item.fxChannel === results[0].fxChannel);
    const fx = matchedOrders.find((order) => order.fx);
    const source = `${entry.how === 'main' ? '网关原始调拨订单' : fx ? '调拨平盘对账单' : '网关原始调拨订单'}：调拨单 ${listOrders(matchedOrders)}，${entry.text}`;
    const order = matchedOrders[0];
    const nature = order.fx ? `付 ${order.out.currencyText} 收 ${order.in.currencyText}，换汇` : `付款、收款币种相同（${order.out.currencyText}），不换汇`;
    const common = { matched: true, mine: entry.items.some((item) => item.state.payer) || netted.some(({ state, leg }) => state.payer && leg.direction === DIRECTION.CREDIT),
      byMe: [...entry.items, ...netted].every(({ state }) => state.solely) };
    if (netted.length) verdicts.set(flow, { ...common, kind: 'pending', reason: REASON.NETTING, fxChannel: '', basis: `${source}。${nettedText(netted)}，没有自动处理` });
    else if (blocked) verdicts.set(flow, { ...common, kind: 'pending', reason: blocked.reason, fxChannel: '', basis: `${source}。${blocked.text}` });
    else if (!same) verdicts.set(flow, { ...common, kind: 'pending', reason: REASON.MIXED, fxChannel: '', basis: `${source}。这几张单的结论不同（有的换汇、有的不换汇，或应填的换汇渠道不同）` });
    else {
      const initiator = results[0].kind === 'plain' ? '' : `，发起方是「${order.out.label}」，换汇渠道「${results[0].fxChannel}」`;
      verdicts.set(flow, { ...common, kind: results[0].kind, reason: '', fxChannel: results[0].fxChannel, basis: `${source}；${nature}${initiator}` });
    }
  }

  // 用主对账Id 对上不止一行、分不清是哪一行的：ambiguousOf 流水 → 找到它的那一笔（对上最多行的）；tracedOf 流水 → 由我回填的收款里找到它的一笔。
  const ambiguousOf = new Map();
  const tracedOf = new Map();
  for (const item of legs) {
    for (const flow of item.ambiguous || []) {
      if (!ambiguousOf.has(flow) || ambiguousOf.get(flow).ambiguous.length < item.ambiguous.length) ambiguousOf.set(flow, item);
      if (item.state.payer && item.leg.direction === DIRECTION.CREDIT && !tracedOf.has(flow)) tracedOf.set(flow, item);
    }
  }

  // 像是由我作为发起方回填、还没找到的收款（spec I21）。found：像是哪几笔的，渠道对得上的单优先，在别的渠道里找到这一行的那张也算（它不算缺，这几行不列出来就漏了）；
  // crowded：同样的流水比等着的收款还多的那几种金额。渠道、方向、币种都与收款一致，几张单都由我发起、应填的相同，又不是轧差的净额，才给建议值。
  // 同一个单号可能有几万行流水共用，结论按这几项记着，说明只写一次。
  const awaiting = new Map();
  for (const { legs: [, into] } of states) for (const no of into.open) pushTo(awaiting, no, into);
  const owedBy = new Map();
  const nobody = Object.freeze({ found: [], crowded: new Set(), owed: null });
  // 这个单号等着哪几种金额，一笔一个。单号是 Reference 的，等的是它的那几笔拆分，或几笔合成的一行；单号是主对账Id 的，等的是还没到的各笔，或它们合成的一行。
  const wantsOf = (found, flow) => {
    const amounts = found.flatMap((into) => {
      const own = partsLeft(into).filter((part) => part.reference === flow.reconId);
      return own.length && !into.state.order.mainIds.includes(flow.reconId) ? own.map((part) => part.amount) : amountsDue(into);
    });
    const group = groups.get(groupKey(DIRECTION.CREDIT, flow.reconId, flow.currency));
    const total = group ? sumAmounts(group.members.map((member) => member.amount)) : '';
    return total && !amounts.includes(total) ? [...amounts, total] : amounts;
  };
  // 渠道、方向、币种与 flow 相同的流水，哪几种金额（加不加手续费都看）比等着的还多：有一行是多出来的，分不出是哪一行。数两遍：只看这个单号；这几张单的单号合起来看，
  // 别的单也在等的单号不算，那上面的可能是别人的。
  const crowdedOf = (found, flow) => {
    const countOf = (values) => { const counts = new Map(); for (const value of values) counts.set(value, (counts.get(value) || 0) + 1); return counts; };
    const own = new Set(found);
    const numbers = [...new Set(found.flatMap(({ open }) => [...open]))].filter((no) => no === flow.reconId || awaiting.get(no).every((into) => own.has(into)));
    const crowded = new Set();
    for (const [nos, wants] of [[[flow.reconId], wantsOf(found, flow)], [numbers, found.flatMap(amountsDue)]]) {
      const rows = nos.flatMap(flowsOf).filter((item) => item.channelKey === flow.channelKey && item.direction === flow.direction && item.currency === flow.currency);
      const counts = countOf(rows.flatMap((item) => [...new Set(amountsOf(item))]));
      for (const [amount, count] of countOf(wants)) if (counts.get(amount) > count) crowded.add(amount);
    }
    return crowded;
  };
  const owedTo = (found, flow) => {
    const own = found.filter(({ state }) => state.payer);
    const others = found.filter(({ state }) => !state.payer);
    const fxChannels = [...new Set(own.map(({ state }) => state.fxChannel))];
    const sure = !others.length && fxChannels.length === 1 && own.every((into) => alike(flow, into) && !into.leg.netted);
    return { found, crowded: sure ? crowdedOf(found, flow) : nobody.crowded, owed: own.length ? { text: `调拨单 ${listOrders(ordersOf(own))} 的收款由你作为发起方回填${others.length ? `；这个单号还对得上不由你回填的调拨单 ${
      listOrders(ordersOf(others))}，请先核对是哪一张的` : ''}`, fxChannel: sure ? fxChannels[0] : '' } : null };
  };
  const owedOf = (flow) => {
    if (!awaiting.has(flow.reconId)) return nobody;
    const key = JSON.stringify([flow.reconId, flow.channelKey, flow.direction, flow.currency, flow.typeDirection]);
    if (!owedBy.has(key)) {
      const fitting = awaiting.get(flow.reconId).filter((into) => fits(flow, into));
      owedBy.set(key, owedTo(fitting.some((into) => at(flow, into)) ? fitting.filter((into) => maybeAt(flow, into)) : fitting, flow));
    }
    const known = owedBy.get(key);
    const traced = tracedOf.get(flow);
    return traced && !known.found.includes(traced) ? owedTo([...known.found, traced], flow) : known;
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
    group.mismatch = `Reference ${reference}：调拨单 ${listOrders(members.map((member) => member.item.state.order))} 合计 ${total}，流水 ${countRows(found)} 行合计 ${plain}，差 ${absolute(subtractCanonicalDecimals(total, plain))}${
      absent.length ? `；账单修复表里还有 ${absent.slice(0, 3).join('、')}${absent.length > 3 ? ` 等 ${absent.length} 个订单` : ' '}用这个 Reference，调拨单里没有` : ''}`;
    return group.mismatch;
  };
  const describeMismatch = (flow, list, items) => {
    const group = groups.get(groupKey(flow.direction, flow.reconId, flow.currency));
    if (group) return mismatchOf(group);
    // 方向、币种都相同，渠道却不同的，把两边的渠道写出来（有一边取不出的不写）。
    const isSided = (item) => flow.direction === item.leg.direction && flow.currency === item.leg.currency;
    const awayText = (item) => (isSided(item) && !at(flow, item) && item.leg.key !== null
      ? `；渠道不符：流水的渠道是「${flow.channelLabel}」，调拨单 ${item.state.order.orderNo} 的${BANK_SIDE[item.leg.direction]}是「${item.leg.label}」` : '');
    const partial = items.filter((item) => item.matched.size && partsLeft(item).length && isSided(item));
    const partly = partial.find((item) => at(flow, item)) || partial[0];
    if (partly) {
      return `单号 ${flow.reconId} 是调拨单 ${partly.state.order.orderNo} 的主对账Id。这张单的${partly.leg.direction === DIRECTION.DEBIT ? '付款' : '收款'}是 1对多，已经用 Reference 对上一部分，还差 ${
        money(amountLeft(partly), partly.leg.currencyText)}，这一行没有自动算上${awayText(partly)}`;
    }
    const flowText = `${flowName(flow)}是${SIDE[flow.direction] || '方向不明'} ${money(flow.amount ?? '?', flow.currencyText)}`;
    // 举最像的那一张，先看还没找到流水的。
    const isLike = [(item) => alike(flow, item), (item) => at(flow, item) && flow.currency === item.leg.currency, isSided, (item) => at(flow, item)];
    const due = items.filter((item) => item.open.has(flow.reconId));
    const like = [due, items].flatMap((some) => isLike.map((test) => some.find(test))).find(Boolean) || due[0] || items[0] || list[0].legs[0];
    const { order } = like.state;
    return `单号 ${flow.reconId} 对得上调拨单 ${listOrders(list.map((state) => state.order))}，方向、币种或金额不符：${flowText}，调拨单 ${order.orderNo} 付 ${money(order.out.amount, order.out.currencyText)}、收 ${money(order.in.amount, order.in.currencyText)}${awayText(like)}`;
  };
  // 单号对得上，方向、币种相同，金额也与这一笔（1对多 的是其中已经对上的一笔）或已对上的某一行相同，但这个单号已经对上别的流水：
  // 这一行是多出来的，可能重复付款、重复到账（spec I33）。方向、币种、金额认不出的当作相同（spec I14）。
  const foundRows = (item) => (item.main ? [item.main] : [...item.matched].flatMap((reference) => groups.get(groupKey(item.leg.direction, reference, item.leg.currency)).flows));
  const isRepeat = (flow, item) => {
    const { leg, matched } = item;
    const sided = flow.direction === leg.direction || (!SIDES.includes(flow.direction) && (!isTransferType(flow) || flow.typeDirection === leg.direction));
    if (!(item.main || matched.size) || !sided || !maybeSame(flow.currency, leg.currency) || !(isTransferType(flow) || maybeAt(flow, item))) return false;
    // 单号还在等流水的不算重复；1对多 对上一部分、单号是主对账Id 的，金额不是还没到的哪一笔，才看是不是重复。
    if (item.open.has(flow.reconId) && (!matched.size || flow.amount === null || partsLeft(item).some((part) => part.reference === flow.reconId || isAmount(flow, part.amount)))) return false;
    if (flow.amount === null) return true;
    if (!item.amounts) {
      const pieces = [...item.matched].map((reference) => leg.parts.filter((part) => part.reference === reference).map((part) => part.amount));
      item.amounts = new Set([leg.amount, ...foundRows(item).flatMap(amountsOf), ...pieces.flat(), ...pieces.map(sumAmounts)]);
    }
    return amountsOf(flow).some((amount) => item.amounts.has(amount));
  };
  const describeRepeat = (flow, item) => {
    const { state: { order }, leg, matched } = item;
    const amount = matched.size ? sumAmounts(leg.parts.filter((part) => matched.has(part.reference)).map((part) => part.amount)) : leg.amount; // 1对多 只算对上了的那几笔
    return `调拨单 ${order.orderNo} 的${leg.direction === DIRECTION.DEBIT ? '付款' : '收款'} ${money(amount, leg.currencyText)} 已经对上流水 ${listFlows(foundRows(item), (row) => row.bizId)}，${thisFlow(flow)}多出来，请核对是否重复`;
  };
  // 主对账Id 对上的不止一笔。有已合并的，点名是哪几笔、合计多少。
  const alikeText = (found) => (found.some(({ rows }) => rows)
    ? `${found.length} 笔方向、币种、金额都相同的流水（${found.slice(0, 3).map((flow) => (flow.rows ? `${flow.bizId}合计 ${flow.amount}` : flow.bizId)).join('、')}${found.length > 3 ? ' 等' : ''}），分不出是哪一笔`
    : `${found.length} 行方向、币种、金额都相同的流水，分不出是哪一行`);
  for (const flow of flows) {
    const list = related.get(flow.reconId);
    if (flow.skip || !list || claims.has(flow)) continue;
    const items = list.flatMap((state) => state.legs).filter((item) => item.numbers.includes(flow.reconId));
    const { found, crowded, owed } = owedOf(flow);
    const repeats = items.filter((item) => isRepeat(flow, item));
    const myRepeat = repeats.find(({ state, leg }) => state.payer && leg.direction === DIRECTION.CREDIT);
    // 补导的买入方对账单只用来找由我回填的收款：是还没找到的那一笔，或是已找到的重复到账，其余的行不管。合成一笔的，里面有本次的行就要核对。
    if ((flow.rows || [flow]).every((row) => row.src !== 0) && !owed && !myRepeat) continue;
    // FundType 不是调拨的：这一笔还没找到流水，或已找到、这一行与它重复，或可能是轧差合并后的净额，才是这张单的；其余的照自己的资金性质核对（spec I14）。
    const awaited = items.filter((item) => item.open.has(flow.reconId) && resembles(flow, item));
    const netted = nettedWith(flow);
    if (!isTransferType(flow) && !repeats.length && !awaited.length && !netted.length) continue;
    // 以前的批次里归了别的单：单号相同、但说的不是这一行的单不算（比如它的付款用了这个 Reference）。
    const candidates = owed ? found : items.filter((item) => fits(flow, item));
    const moved = priorRowOf(flow, (orderNo) => candidates.some(({ state }) => state.order.orderNo === orderNo));
    const [before = null] = moved?.prior || [];
    // 可能是重复到账、可能是轧差合并后的净额，或以前的批次里归了别的单的，不给建议值：照着填就填错了（spec I7、I21、I33、I40）。
    const hint = owed && owed.fxChannel && (repeats.length || netted.length || before || amountsOf(flow).some((amount) => crowded.has(amount))) ? { ...owed, fxChannel: '' } : owed;
    const possible = [...found, ...repeats];
    const near = (reason, basis) => verdicts.set(flow, { matched: false, mine: Boolean(owed || myRepeat), byMe: possible.length > 0 && possible.every(({ state }) => state.solely), owed: hint, kind: 'pending', reason, fxChannel: '',
      basis: [basis, netted.length && reason !== REASON.NETTING ? nettedText(netted) : '', before ? `${flow.rows ? `流水 ${moved.bizId} ` : '这一行'}在批次 ${before.batchNo} 里归了调拨单 ${before.orderNo}` : ''].filter(Boolean).join('。') });
    const problem = list.find((state) => state.order.problem);
    const ambiguous = ambiguousOf.get(flow);
    const shared = awaited.find((item) => item.main && item.state.order.mainIds.includes(flow.reconId) && isAmount(flow, item.leg.amount));
    const named = items.filter((item) => item.leg.references.includes(flow.reconId));
    const issue = named.find((item) => item.leg.direction === flow.direction && item.leg.issue);
    const unnamed = awaited.find((item) => item.leg.key === null && isAmount(flow, item.leg.amount));
    // 收款各份写得不一样、或认不出的，不知道该等哪一笔，没法查到没到：付款这边提醒一声，免得填好付款就以为都处理完了。
    if (problem) near(REASON.ORDER, `调拨单 ${problem.order.orderNo}：${problem.order.problem}${problem.payer && !owed && !hasReceipt(problem) ? '。它的收款也由你作为发起方回填，到没到这次没有核对：请更正这张单后重新运行，或自己核对' : ''}`);
    else if (ambiguous) near(REASON.MULTIPLE, `调拨单 ${ambiguous.state.order.orderNo} 的主对账Id ${flow.reconId} 对上 ${alikeText(ambiguous.ambiguous)}`);
    // 几张单用主对账Id 对上同一行，那一行只够一张单：这一行是其余几张的，还是重复的，分不出来。
    else if (shared) near(REASON.MULTIPLE, `调拨单 ${listOrders(claims.get(shared.main).items.map((item) => item.state.order))} 共用主对账Id ${flow.reconId}，方向、币种、金额都相同的流水 ${shared.main.bizId} 已经先对上，分不出${thisFlow(flow)}是哪一张的`);
    else if (repeats.length) near(REASON.TAKEN, describeRepeat(flow, myRepeat || repeats[0]));
    else if (named.some((item) => item.leg.netted) && !groups.has(groupKey(flow.direction, flow.reconId, flow.currency))) near(REASON.NETTING, `轧差合并，未自动处理：调拨单 ${listOrders(ordersOf(named.filter((item) => item.leg.netted)))}`);
    else if (issue) near(REASON.REPAIR, `调拨单 ${issue.state.order.orderNo} 的这一笔在账单修复表里${issue.leg.issue}，不能用 Reference 核对`);
    else if (unnamed) near(REASON.ACCOUNT_NAME, `单号 ${flow.reconId} 对得上，${accountNameText(unnamed)}，核对不了渠道`);
    else near(REASON.MISMATCH, describeMismatch(flow, list, items));
  }

  // 买入方检查：我作发起方、付款流水在本次对账单里，入账却没找到的，一笔一笔列（轧差合并的不算缺，流水已列入待确认）。本身有问题的单不自动找流水，
  // 但收款说得准的，到没到照样查。
  // 一行流水只算一笔（spec I31，分法见 allot.js）。先给没有自己 Reference 的流水的单：有的那张，自己的流水就在待确认里；再者付款先给收款已找到的单，
  // 收款先给付款在的单；其余按订单号的先后。
  const mine = states.filter((state) => state.payer && (!state.order.problem || hasReceipt(state)));
  const located = (item) => (item.main ? [item.main] : item.ambiguous || []);
  const loose = (item, numbers) => numbers.flatMap(flowsOf).filter((flow) => !claims.has(flow) && fits(flow, item));
  const isOwn = (flow, item) => item.leg.references.includes(flow.reconId);
  // 付款流水确实在本次对账单里：对上了，或单号对得上、还在待确认里（spec I32）。多对1、轧差合并的付款是几张单合成一行，修复表的记录用不上的说不准是不是，本次对账单里有
  // 这个 Reference、币种也没有不同的流水，就都算付了款（joint）：宁可多问一笔收款到没到，不能漏。其余的一行只算一张单的付款；合成的那一行，币种不同的单不能算。
  const unmatchedOuts = mine.map(({ legs: [out] }) => out).filter((out) => !out.matched.size);
  const joint = new Set();
  const jointRows = new Set();
  for (const out of unmatchedOuts) {
    if (!out.leg.merged && out.leg.parts) continue;
    for (const flow of out.leg.references.flatMap(flowsOf)) {
      if (flow.src !== 0 || !fits(flow, out) || !maybeSame(flow.currency, out.leg.currency) || (claims.has(flow) && !nettedWith(flow, claims.get(flow).items).includes(out))) continue;
      joint.add(out);
      jointRows.add(flow);
    }
  }
  const singleOuts = unmatchedOuts.filter((out) => !joint.has(out));
  const payments = new Map(singleOuts.map((out) => [out, [...new Set([...located(out), ...loose(out, out.numbers).filter((flow) => flow.src === 0 && (!jointRows.has(flow) || maybeSame(flow.currency, out.leg.currency)))])]]));
  const paidRows = allotRows(inTurn(singleOuts, (out) => !payments.get(out).some((flow) => isOwn(flow, out)), ({ state: { legs: [, into] } }) => into.matched.size > 0 || located(into).length > 0), {
    rowsOf: (out) => payments.get(out), isExact: (flow, out) => located(out).includes(flow) || (alike(flow, out) && isAmount(flow, out.leg.amount)), isShared: () => false,
    isAlike: (flow, out) => at(flow, out) && flow.currency === out.leg.currency
  });
  const isPaid = ({ legs: [out] }) => out.matched.size > 0 || joint.has(out) || paidRows.has(out);
  // 收款渠道里单号对得上、没有对上的流水。收款账户名取不出开户地的，不限渠道。
  const nearIns = (into, numbers) => loose(into, numbers).filter((flow) => maybeAt(flow, into));
  // 要找的收款。asked：付款在、要问缺不缺的；其余的（付款不在，或轧差合并）只是占着用主对账Id 对上的那一行。
  const isAsked = ({ state, leg }) => isPaid(state) && !leg.netted;
  // channels：收款渠道，和用主对账Id 在别的渠道里找到过的（待确认的正是它们）；收款账户名取不出开户地的不限渠道，为 null。
  const channelsOf = (item) => {
    if (item.channels === undefined) item.channels = item.leg.key === null ? null : [...new Set([item.leg.key, ...located(item).map((flow) => flow.channelKey)])];
    return item.channels;
  };
  const ruleOf = (item, references, own) => ({ references, mainIds: item.state.order.mainIds, channels: channelsOf(item), currency: item.leg.currency, fxChannel: item.state.fxChannel, merged: item.leg.merged, own,
    asked: isAsked(item) });
  // 与这一笔样样相同：单号对得上的流水，渠道、方向、币种、金额都一样。收款账户名取不出开户地的核对不了渠道，其余都相同的也算：它已经以这个原因待确认，再补导也还是它。
  const isSame = (flow, into, amount) => isAmount(flow, amount) && (alike(flow, into) || (into.leg.key === null && flow.direction === DIRECTION.CREDIT && flow.currency === into.leg.currency));
  // whole：先按整笔看——用主对账Id 对上的是整笔；1对多 还没到的几笔，有一行正好是它们的合计，只是还在待确认里的，也按整笔看。几笔合成一行的，单号要对得上其中每一笔
  // （common）：只是其中一笔的 Reference 的，说不准别的几笔到没到。split：1对多 按各笔拆分看的，共拆成几笔；taken：整笔对上过、却分给了别的单的那几行。
  const needsOf = (state, whole) => {
    const { order, legs: [, into] } = state;
    const { leg } = into;
    const found = whole ? located(into) : [];
    const asked = isAsked(into);
    if (!found.length && !asked) return [];
    const left = partsLeft(into);
    const references = leg.parts ? [...new Set(left.map((part) => part.reference))] : leg.references;
    const common = left.length > 1 && references.length > 1 ? [] : references;
    const isEntire = found.length > 0 || (whole && left.length > 1 && nearIns(into, [...common, ...order.mainIds]).some((flow) => isSame(flow, into, amountLeft(into))));
    const byPart = Boolean(leg.parts) && !isEntire;
    const pieces = byPart ? left.map((part) => ({ references: [part.reference], amount: part.amount })) : [{ references: common, all: references, amount: amountLeft(into) }];
    return pieces.map(({ references: own, all = own, amount }) => {
      const numbers = [...new Set([...own, ...order.mainIds])];
      return { state, into, amount, asked, found, split: byPart ? leg.parts.length : 1, taken: whole ? [] : located(into), rule: ruleOf(into, own, nearIns(into, all).length > 0),
        rows: [...new Set([...found, ...(asked ? [...nearIns(into, numbers), ...numbers.flatMap(skippedOf).filter((flow) => resembles(flow, into))] : [])])] };
    });
  };
  // 用主对账Id 对上的，或样样相同的，这一笔的流水就在这里，不算缺；单号相同、别的有不同的是“对不上”；没分到的才是真的没有。
  const isWhole = (flow, need) => need.found.includes(flow) || isSame(flow, need.into, need.amount);
  let needs = mine.flatMap((state) => needsOf(state, true));
  let inRows;
  const hasWhole = (need) => inRows.has(need) && isWhole(inRows.get(need), need);
  const isSplit = ({ leg }) => Boolean(leg.parts) && leg.parts.length > 1;
  for (let again = true; again;) {
    inRows = allotRows(inTurn(needs, (need) => !need.rule.own, (need) => isPaid(need.state)), { rowsOf: (need) => need.rows, isExact: isWhole, isShared: (flow, need) => sharesRow(need.rule, flow),
      isAlike: (flow, need) => flow.currency === need.rule.currency });
    // 按整笔看、却没有分到整笔的（几张单用主对账Id 对上同一行），如果是 1对多，改按各笔拆分看：不拆开的话，人工填好其中一笔就会把整张单都当成填好了（spec I31、I36）。
    // 分到的整笔设为不校验、自己的 Reference 又有流水在待确认里的，同样要拆。
    const lost = new Set(needs.filter((need) => need.asked && need.split === 1 && isSplit(need.into) && !(hasWhole(need) && !(inRows.get(need).skip && need.rule.own))).map((need) => need.state));
    again = lost.size > 0;
    needs = needs.flatMap((need) => (lost.has(need.state) ? needsOf(need.state, false) : [need]));
  }
  const isHere = (need) => hasWhole(need) && !inRows.get(need).skip;
  // 一笔收款，缺的与已经到了的写法相同。
  const receiptOf = ({ state: { order }, leg }, amount, rule) => ({ orderNo: order.orderNo, channelKey: leg.key, channelLabel: leg.label, payLabel: order.out.label, currency: leg.currencyText, amount, rule });
  const missing = needs.filter((need) => need.asked && !isHere(need)).map((need) => {
    const { state: { order, legs: [out] }, into, found, split, taken, rule, rows } = need;
    const { leg } = into;
    const row = inRows.get(need);
    const elsewhere = [...new Set([...taken, ...(row ? found : rows)])]; // 单号对得上，但已经算到别的收款上的
    const near = row ? [row, ...rows.filter((flow) => flow !== row && !elsewhere.includes(flow))] : []; // 算到这一笔上的那一行写在最前面
    return {
      ...receiptOf(into, need.amount, rule), status: row ? (row.skip ? MISSING.SKIPPED : MISSING.MISMATCH) : leg.key !== null && !channelPresent(leg.key) ? MISSING.CHANNEL : MISSING.ROW,
      note: [order.problem ? `这张单${order.problem}，付款、收款都没有自动核对` : out.matched.size || located(out).length ? '' : '付款流水的单号对得上，还没有完全对上', split > 1 ? `1对多 ${split} 笔里的一笔` : '', leg.issue ? `账单修复表${leg.issue}` : '',
        elsewhere.length ? `单号相同的流水 ${listFlows(elsewhere, (flow) => flow.bizId)} 已经算到别的收款上` : '',
        near.length ? `单号相同的流水：${listFlows(near, (flow) => `${flow.bizId}（${money(flow.amount ?? '?', flow.currencyText)}${flow.skip ? '，FundType 设为不校验' : ''}）`)}` : ''].filter(Boolean).join('；')
    };
  });
  // 用 Reference 对上的，一组流水对着这一组单，1对多 几笔用同一个 Reference 的一笔一条；其余的一行流水对着算到它上面的那几笔。
  const arrived = [...groups.values()].filter((group) => group.flows && group.direction === DIRECTION.CREDIT).map(({ flows: found, reference, members }) => ({ flows: found,
    receipts: members.filter(({ item: { state } }) => state.payer).flatMap(({ item }) => item.leg.parts.filter((part) => part.reference === reference).map((part) => receiptOf(item, part.amount, ruleOf(item, [reference], true)))) }));
  const byRow = new Map();
  for (const need of needs.filter(isHere)) pushTo(byRow, inRows.get(need), need);
  // 1对多 几笔合成一行到账的，写成各笔拆分：人工认定不是的，重新算缺时同样一笔一条。
  const receiptsOf = ({ into, split, amount, rule }) => (split === 1 && isSplit(into) ? partsLeft(into).map((part) => receiptOf(into, part.amount, ruleOf(into, [part.reference], nearIns(into, [part.reference]).length > 0)))
    : [receiptOf(into, amount, rule)]);
  for (const [flow, list] of byRow) arrived.push({ flows: [flow], receipts: list.flatMap(receiptsOf) });
  // 不问缺不缺的单，用主对账Id 找到的那一行却分给了别的单：记下来，人工认定那一行是它的才换得过去（spec I42）。
  const idle = needs.filter((need) => !need.asked && !isHere(need)).map(({ into, amount, rule }) => receiptOf(into, amount, rule));
  const linksOf = (no) => (related.get(no) || []).flatMap(({ order, legs: both }) => both.filter(({ leg: { direction } }) => both.some(({ leg, numbers }) => leg.nettings.includes(no) || (leg.direction === direction && numbers.includes(no))))
    .flatMap(({ leg: { direction }, faces }) => [...new Set(faces.map((face) => face.currency))].map((currency) => ({ orderNo: order.orderNo, direction, currency }))));
  return { verdicts, claims: claimed, missing, arrived, idle, linksOf };
}

// 已合并的子账单合成一笔再找（spec I43），结论、归属、到账记录写回每一行；没有这样的行时就是 matchFlows 的结果。返回里另有 bills：各组的流水。
// 一组里 FundType 说的方向不一致，或有的设为不校验的：照样合起来找，收款到没到才说得准；自动填不了，设为不校验的以外各行都待确认。
function billFlow(rows) {
  const [first] = rows;
  const directions = rows.map((row) => row.typeDirection).filter(Boolean);
  return { ...first, ...sumBills(rows), rows, src: rows.reduce((src, row) => Math.max(src, row.src), 0), bizId: `${first.bizId} 等 ${rows.length} 行（已合并）`,
    typeDirection: directions.includes(first.direction) ? first.direction : directions[0] || 0, skip: rows.every((row) => row.skip) };
}
function matchTransfers({ flows, ...input }) {
  const bills = groupBills(flows);
  if (!bills.length) return { ...matchFlows({ flows, ...input }), bills };
  const billOf = new Map(bills.flatMap((rows) => { const bill = billFlow(rows); return rows.map((row) => [row, bill]); }));
  const result = matchFlows({ flows: [...new Set(flows.map((flow) => billOf.get(flow) || flow))], ...input });
  const rowsOf = (flow) => flow.rows || [flow];
  const verdicts = new Map();
  for (const [flow, verdict] of result.verdicts) {
    const rows = rowsOf(flow);
    const isMixed = rows.some((row) => row.typeDirection !== rows[0].typeDirection || row.skip !== rows[0].skip);
    const basis = `${verdict.basis}。${flow.bizId} 的 FundType 不一致，不能自动处理`;
    const shown = !isMixed ? verdict : verdict.kind === 'pending' ? { ...verdict, basis } : { ...verdict, kind: 'pending', reason: REASON.MERGED, fxChannel: '', basis };
    for (const row of rows) if (!row.skip) verdicts.set(row, shown);
  }
  return { ...result, bills, verdicts, claims: result.claims.flatMap(({ flow, ...claim }) => rowsOf(flow).map((row) => ({ flow: row, ...claim }))),
    arrived: result.arrived.map(({ flows: found, receipts }) => ({ flows: found.flatMap(rowsOf), receipts })) };
}

// 排先后：满足前面的条件的在前，其余的次序不变。
const inTurn = (items, ...firsts) => firsts.reduceRight((list, first) => [...list.filter(first), ...list.filter((item) => !first(item))], items);
// 几张单可以合用一行收款吗：都是多对1，这一行的单号就是它们共同的 Reference，币种也相同。其余的一行只算一笔。
const sharesRow = ({ references, currency, merged }, flow) => merged && references.includes(flow.reconId) && flow.currency === currency;
// 人工填好的流水能不能是这一笔：单号对得上，渠道是它的；币种不同的，这个单号另有同币种的收款（currencyFits）时不能是，没有的听人工的。
// isPayer：填的又正是这张单付款渠道的换汇渠道（定不下来是哪个的都算）。
const canFill = (row, { references, mainIds, channels, currency }) => [...references, ...mainIds].includes(row.reconId) && (channels === null || channels.includes(row.channelKey)) && (maybeSame(row.currency, currency) || !row.currencyFits);
const isPayer = (row, { fxChannel }) => !fxChannel || row.fxChannel === fxChannel;
const numbersOfRule = ({ references, mainIds }) => [...new Set([...references, ...mainIds])];
// 填好的一行是填给其中哪几笔的：能是它，填的又是它付款渠道的换汇渠道。some(row) 有没有，all(row) 全部。
function wantersOf(needs) {
  const needsOf = new Map();
  for (const need of needs) for (const no of numbersOfRule(need.rule)) pushTo(needsOf, no, need);
  const isFor = (row) => ({ rule }) => canFill(row, rule) && isPayer(row, rule);
  return { some: (row) => (needsOf.get(row.reconId) || []).some(isFor(row)), all: (row) => (needsOf.get(row.reconId) || []).filter(isFor(row)) };
}
// 金额正好相等（币种也相同）的一行算一笔；同一张单还缺几笔的，单号对得上其中每一笔、金额正好是它们合计的一行，算这几笔（1对多 整笔合成一行到账）。
// isMine(row, rule)：另外的条件。
function exactly(isMine = () => true) {
  const isExact = (row, { rule, amount }) => row.currency === rule.currency && isAmount(row, amount) && isMine(row, rule);
  const bundlesOf = (needs) => {
    const byOrder = new Map();
    for (const need of needs) pushTo(byOrder, need.orderNo, need);
    return [...byOrder.values()].filter((list) => list.length > 1).map((list) => {
      const amount = sumAmounts(list.map((need) => need.amount));
      return { needs: list, fits: (row) => isExact(row, { rule: list[0].rule, amount }) && list.every(({ rule }) => numbersOfRule(rule).includes(row.reconId)) };
    });
  };
  return { isExact, bundlesOf };
}
// 重新算缺的收款里，有哪几笔还有没否掉的流水正好是它（spec I42）。receipts：[{ unit, orderNo, rule, amount }]，unit 是原来算到的那一组；rows 同 allotFilled，另有 unit：
// 只看同一组的，和没有算到收款上的（0）。同一组里填好的（isFilled）须是这张单付款渠道的换汇渠道，并且先用它：照原样再填一遍，与没动过一样。返回 Map(receipt → 流水)。
function allotKept(receipts, rows) {
  const rowsBy = byNumber(rows);
  return allotExact(receipts, { ...exactly(), rowsOf: ({ unit, rule }) => inTurn(numbersOfRule(rule).flatMap(rowsBy).filter((row) => (!row.unit || row.unit === unit) && canFill(row, rule) && (!row.isFilled || isPayer(row, rule))),
    (row) => row.isFilled) });
}
// 人工填好的流水算到哪一笔缺的收款上（spec I36）：能是几张单的，填的换汇渠道与其中哪几张付款渠道的相同，就只在那几张里抵（多对1 几张合用一行的都算），都不相同的不论；
// 先给金额正好相等的，同等时先给要问缺不缺的，再给没有自己 Reference 的流水的。needs：matchTransfers 的 missing（按先后）[{ orderNo, rule, amount }]；rows：[{ reconId,
// channelKey, currency, currencyFits, amount, amountWithFee, fxChannel }]，currencyFits：这个单号的收款里有没有同币种的（linksOf）。
// arrived：已经到了的收款，写法同 needs。填好的一行正好等于其中哪一笔（或同一张单几笔的合计）的，是重复到账：金额也正好相等的缺口可以抵，金额不同的不行。返回 Map(need → 流水)。
function allotFilled(needs, rows, arrived = []) {
  const rowsBy = byNumber(rows);
  const settled = new Set(rows.filter(wantersOf(needs).some));
  const isMine = (row, rule) => !settled.has(row) || isPayer(row, rule);
  const { isExact, bundlesOf } = exactly(isMine);
  const repeats = new Set();
  for (const { needs: [{ rule }], fits } of [...arrived.map((receipt) => ({ needs: [receipt], fits: (row) => isExact(row, receipt) })), ...bundlesOf(arrived)]) {
    for (const row of numbersOfRule(rule).flatMap(rowsBy)) if (canFill(row, rule) && fits(row)) repeats.add(row);
  }
  return allotRows(inTurn(needs, ({ rule }) => rule.asked, ({ rule }) => !rule.own), { isExact, bundlesOf,
    rowsOf: ({ rule }) => numbersOfRule(rule).flatMap(rowsBy).filter((row) => canFill(row, rule) && (isMine(row, rule) || sharesRow(rule, row))),
    isShared: (row, { rule }) => !repeats.has(row) && sharesRow(rule, row), isAlike: (row, { rule }) => !repeats.has(row) && row.currency === rule.currency, isOther: (row) => !repeats.has(row) });
}

module.exports = {
  REPAIR_TYPE, REASON, MISSING, MISSING_LABELS, regionOfAccountName, transferColumns, repairTypeOf, repairColumns, referencePlan, buildOrder, numbersOf, orderNote, matchTransfers, numbersOfRule, isPayer, wantersOf, allotKept, allotFilled
};
