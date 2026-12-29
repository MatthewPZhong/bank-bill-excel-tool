'use strict';

// 平盘资金性质校验·调拨（🔴 资金口径，spec §4.4）：把网关原始调拨订单拆成出、入两笔，用账单修复表带出各自的 Reference，
// 再到银行对账单里找流水。纯函数，不读文件；一次处理一批互相有关联的订单与流水（见 run-task.js 的分组），各批互不影响。
//   找流水的顺序：Reference（同一 Reference、方向、币种的订单合计 = 银行合计）→ 主对账Id（方向、币种、金额都相等且正好一行，渠道与订单一致的优先）。流水的金额一律是加上手续费之后的（spec D5）。
//   每一步都先只看本次对账单，入账再连同补导的买入方对账单看一遍。同批里不是由我发起的单也一起找，免得把别人的入账算到我的单上。
const { identityKey } = require('../../database/statement-account-source');
const { textOf } = require('../cells');
const { T, R, TRANSFER_HEADERS, AMOUNT_HEADERS, DATE_HEADERS, REPAIR_DONE } = require('./definitions');
const { DIRECTION } = require('./fund-types');
const { OWNER, channelLabel } = require('./channels');
const { currencyKey, comparableAmount, comparableValue, absolute, isZero, sumAmounts } = require('./values');
const { pairUp, allotExact, allotRows, allotLoose, shortIfAdded, linked } = require('./allot');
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
  ORDER: 'order-problem', MULTIPLE: 'main-id-multiple', TAKEN: 'already-matched', NETTING: 'netting', REPAIR: 'repair-issue', MISMATCH: 'transfer-mismatch', FEE: 'transfer-fee', MERGED: 'merged-types'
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
// 其中每个单号要拿去找几笔：1对多 的每一笔都拿主对账Id 找一遍，同一个 Reference 的几笔各找一遍；收付两边取多的那边，至少一笔。返回 Map(单号 → 几笔)。
function numberSizes(order) {
  const sizes = new Map(numbersOf(order).map((no) => [no, 1]));
  for (const { parts } of [order.out, order.in]) {
    if (!parts) continue;
    const counts = new Map(order.mainIds.map((no) => [no, parts.length]));
    for (const { reference } of parts) if (!order.mainIds.includes(reference)) counts.set(reference, (counts.get(reference) || 0) + 1);
    for (const [no, count] of counts) sizes.set(no, Math.max(sizes.get(no), count));
  }
  return sizes;
}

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
// 流水的金额（spec D5）：与调拨单比一律用加上手续费之后的（isAmount）；没有手续费就是发生额，手续费不能用的为空文本（values.js bankColumns），与谁都不等。
// 发生额只用在两处，都不会让哪一笔算作对上：认重复的几行时加不加手续费都看（amountsOf）；没有对上的一行离哪一笔最近、差的是不是手续费（isGrossOnly：只有发生额相等，加上手续费就不等，或手续费不能用）。
const amountWithFee = (flow) => flow.amountWithFee ?? flow.amount;
const isAmount = (flow, amount) => amountWithFee(flow) === amount;
const isGrossOnly = (flow, amount) => flow.amount === amount && !isAmount(flow, amount);
const amountsOf = (flow) => [amountWithFee(flow), flow.amount].filter(Boolean); // 先后有用：见 isAgain
// 有一边认不出（为空）的当作相同：用在“说不准的不能放过去”的地方。
const maybeSame = (left, right) => !left || !right || left === right;
// 流水的金额写加上手续费之后的，有手续费的另注明发生额：差的是不是手续费，一看就知道。
const FEE_BROKEN = 'Extra Fee 认不出，或加上后为负';
const amountParts = ({ amount, amountWithFee: withFee }) => (amount === null ? ['?'] : withFee === '' ? [amount, FEE_BROKEN] : (withFee ?? amount) === amount ? [amount] : [withFee, `已加手续费，发生额 ${amount}`]);
const flowMoney = (flow, currencyText) => { const [amount, remark] = amountParts(flow); return `${currencyText === undefined ? amount : money(amount, currencyText)}${remark ? `（${remark}）` : ''}`; };
const feeNote = (flow) => (amountWithFee(flow) === flow.amount ? '' : '（已加手续费）');
// 流水的说法：已合并的写明几行合计，不然与每一行自己的金额对不上。
const flowName = (flow) => (flow.rows ? `流水 ${flow.rows.length} 行（已合并）合计` : '流水');
const thisFlow = (flow) => (flow.rows ? `这一笔（${flowName(flow)} ${amountParts(flow).join('，')}）` : '这一行');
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
// 返回 { verdicts, claims: [{ flow, orderNo, direction }], missing, arrived, idle, linksOf(no), fills }：
//   verdicts  Map(流水 → 结论)。没有的，是这些单都不认的流水，照自己的资金性质核对。结论的 matched：完整对上了调拨单；mine：不在我的渠道里也由我处理
//             （对上的单里有由我作发起方的；没对上，但像是由我回填的收款，或是它重复的到账）；owed：没对上、由我作为发起方回填、还没找到的收款
//             { text, fxChannel }，fxChannel 是建议填的换汇渠道，定不下来为空（spec I21）；byMe：可能是它的单全都由我发起，不能说成等别人回填
//   missing   缺买入方流水，一笔一行（1对多 的各笔分开）。rule：哪些流水能算它的 { references, mainIds, channels, currency, fxChannel, merged, own, asked }，见 allotFilled
//   arrived   已经到了的收款 [{ flows, receipts }]：flows 对上了、或没有对上但已经算到这几笔上的流水，receipts 是哪几笔，写法同 missing；rule.asked 为假的
//             （付款不在、轧差合并，或别人发起、单号与我的单相同的）不问缺不缺；rule.byReference：用 Reference 对上的，这几行是这几张单一起的。人工认定不是的，这几笔重新算缺；
//             其余的不能再去抵别的缺口（result-tables.js settleReceipts，spec I42）
//   idle      不问缺不缺、也还没有收款的那几笔，写法同 missing 但没有 status、note：填好的流水算到它们上面的，不再去抵别的缺口（spec I36、I42）
//   linksOf   这个单号是哪几张单、哪个方向、什么币种的 [{ orderNo, direction, currency, shared }]：Reference 只算它所在的那一笔，主对账Id 两个方向都算，轧差合并的净额可能是
//             反方向的，也都算；内容有几份、币种不同的各列一项。shared：是多对1 的 Reference，几张单合用一行
//   fills     Map(订单号 → 是它的流水该填哪个换汇渠道)：付款渠道的，由谁发起都给；定不下来为空，填哪个都可能是它；付款、收款同一币种的单不该填换汇值，为 null。rule.fxChannel 同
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
  const wantedOf = (group) => sumAmounts(group.members.map((member) => member.amount));
  const claims = new Map(); // 流水 → { how: 'reference' | 'main', items: [各单的这一笔], text }
  const claim = (flow, entry) => { const current = claims.get(flow); if (current) for (const item of entry.items) current.items.push(item); else claims.set(flow, { ...entry, items: [...entry.items] }); };
  const usable = (flow, { direction, currency }, withBuyers) => flow.direction === direction && flow.currency === currency && flow.amount !== null && (withBuyers || flow.src === 0);
  const groupFlows = (group, withBuyers) => flowsOf(group.reference).filter((flow) => usable(flow, group, withBuyers) && (isTransferType(flow) || group.keys.has(flow.channelKey) || group.keys.has(null)));

  const matchReferences = (withBuyers) => {
    for (const group of groups.values()) {
      if (group.flows || (withBuyers && group.direction !== DIRECTION.CREDIT) || isDoubtful(group.reference)) continue;
      const found = groupFlows(group, withBuyers);
      if (!found.length) continue;
      const total = wantedOf(group);
      const sums = sumBills(found); // 有一行的手续费不能用，这一组就不能比
      if (!isAmount(sums, total)) continue;
      group.flows = found;
      for (const { item } of group.members) item.matched.add(group.reference);
      const rows = countRows(found);
      const how = `${group.members.length > 1 || rows > 1 ? `${group.members.length} 张单合计 ${total} 与 ${rows} 行流水合计` : `金额 ${total} 与流水`}相等${feeNote(sums)}`;
      for (const flow of found) claim(flow, { how: 'reference', items: group.members.map((member) => member.item), text: `Reference ${group.reference}，${how}` });
    }
  };
  // 还没用 Reference 对上的各笔拆分；它们合起来是多少（一笔都没对上的就是整笔）；等着的各种金额：各笔拆分，或合成一行的合计。
  const partsLeft = ({ leg, matched }) => (leg.parts || []).filter((part) => !matched.has(part.reference));
  const amountLeft = (item) => (item.matched.size ? sumAmounts(partsLeft(item).map((part) => part.amount)) : item.leg.amount);
  const amountsDue = (item) => { const left = partsLeft(item).map((part) => part.amount); const whole = amountLeft(item); return left.includes(whole) ? left : [...left, whole]; };
  // 正好是哪张单的那一行：单号是它的主对账Id，渠道、方向、币种也相同，金额（valueOf，不写就是加上手续费之后的）是 amountsIn(这一笔) 里的一个。用到时才建索引。
  const isRowOf = (amountsIn, valueOf = amountWithFee) => {
    const keyOf = (no, { key, direction, currency }, amount) => JSON.stringify([no, key, direction, currency, amount]);
    let keys = null;
    return (flow) => {
      if (!keys) keys = new Set(legs.flatMap((item) => amountsIn(item).flatMap((amount) => item.state.order.mainIds.map((no) => keyOf(no, item.leg, amount)))));
      return keys.has(keyOf(flow.reconId, { key: flow.channelKey, direction: flow.direction, currency: flow.currency }, valueOf(flow)));
    };
  };
  const dueOf = (item) => (item.matched.size && partsLeft(item).length ? amountsDue(item) : []);
  const isAwaited = isRowOf(dueOf); // 1对多 对上一部分的，还在等的（spec I41）
  const everyAmount = (item) => [item.leg.amount, ...(item.leg.parts || []).map((part) => part.amount), ...dueOf(item)];
  const isKnown = isRowOf(everyAmount); // 任何一张单的：是它的，或是它重复的
  const isKnownGross = isRowOf(everyAmount, ({ amount }) => amount); // 同上，发生额相等的
  // 主对账Id：Reference 一笔都没对上的才走。先各自找好再一起认领，同一行被两张单找到时两张都算（结论一致才采用）。
  // 先找渠道与订单一致的（sameChannel），一行都没有的再看其余的调拨流水：渠道不一致，要待确认。对上不止一行的分不清是哪一行（ambiguous）；能找到同一行的几张单，单号、方向、币种、
  // 金额都相同，找到的行也都相同，不会一张分不清、另一张却认走了其中一行。1对多 对上一部分的还在等的那一行不去认；看其余渠道时，正好是别的单的那一行也不去认。
  // 收款在本次对账单里就分不清的，补导的里样样相同的也算进来：一样分不出是不是它。
  const matchMainIds = (sameChannel, withBuyers) => {
    const findOf = (item, buyers) => item.state.order.mainIds.filter((no) => !isDoubtful(no)).flatMap(flowsOf).filter((flow) => usable(flow, item.leg, buyers) && !claims.has(flow) && isAmount(flow, item.leg.amount)
      && (sameChannel ? at(flow, item) && !isAwaited(flow) : isTransferType(flow) && !isKnown(flow)));
    const picks = [];
    for (const item of legs) {
      const isCredit = item.leg.direction === DIRECTION.CREDIT;
      if (item.state.order.problem || item.matched.size || item.main || item.ambiguous || (withBuyers && !isCredit)) continue;
      const found = findOf(item, withBuyers);
      if (found.length) picks.push([item, found.length > 1 && isCredit && !withBuyers ? findOf(item, true) : found]);
    }
    for (const [item, found] of picks) {
      if (found.length > 1) { item.ambiguous = found; continue; }
      const [flow] = found;
      item.main = flow;
      claim(flow, { how: 'main', items: [item], text: `主对账Id ${flow.reconId}，方向、币种相同，金额 ${item.leg.amount} 与${flowName(flow)}相等${feeNote(flow)}` });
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

  // 用主对账Id 对上不止一行、分不清是哪一行的：流水 → 找到它的那一笔。
  const ambiguousOf = new Map();
  for (const item of legs) for (const flow of item.ambiguous || []) if (!ambiguousOf.has(flow)) ambiguousOf.set(flow, item);
  // 哪几笔收款找到过这一行，在哪个渠道都算：分不清是哪一行的，和 spottedOf。只用来看是不是别人的、应填的相不相同，所以由别人回填的、应填的换汇渠道相同的（轧差合并的另算）各记第一笔。用到时才建。
  let traced = null;
  const tracedOf = (flow) => {
    if (!traced) {
      traced = new Map();
      for (const { payer, fxChannel, legs: [, into] } of states) for (const row of [...(into.ambiguous || []), ...spottedOf(into)]) {
        if (!traced.has(row)) traced.set(row, new Map());
        const kind = payer ? JSON.stringify([fxChannel, into.leg.netted]) : '';
        if (!traced.get(row).has(kind)) traced.get(row).set(kind, into);
      }
    }
    return [...(traced.get(flow)?.values() || [])];
  };
  const isTracedBy = (flow, { legs: [, into] }) => Boolean(into.ambiguous?.includes(flow)) || spottedOf(into).has(flow);

  // 像是由我作为发起方回填、还没找到的收款（spec I21）。found：像是哪几笔的，渠道对得上的单优先，在别的渠道里找到过这一行的（tracedOf）也算（它不算缺，这几行不列出来就漏了）；
  // crowded：同样的流水比等着的收款还多的那几种金额。渠道、方向、币种都与收款一致（tracedOf 的不论），几张单都由我发起、应填的相同，又不是轧差的净额，才给建议值。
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
    const total = group ? wantedOf(group) : '';
    return total && !amounts.includes(total) ? [...amounts, total] : amounts;
  };
  // 渠道、方向、币种与 flow 相同的流水，哪几种金额（加不加手续费都看）比等着的还多：有一行是多出来的，分不出是哪一行。数两遍：只看这个单号；这几张单的单号合起来看，
  // 别的单也在等的单号不算，那上面的可能是别人的。内容有几份、收款金额不同的，说不准等的是多少，只要不止一行就算。
  const crowdedOf = (found, flow) => {
    const countOf = (values) => { const counts = new Map(); for (const value of values) counts.set(value, (counts.get(value) || 0) + 1); return counts; };
    const own = new Set(found);
    const numbers = [...new Set(found.flatMap(({ open }) => [...open]))].filter((no) => no === flow.reconId || awaiting.get(no).every((into) => own.has(into)));
    const crowded = new Set();
    const isUnsure = found.some(({ leg, faces }) => faces.some((face) => face.amount !== leg.amount));
    for (const [nos, wants] of [[[flow.reconId], wantsOf(found, flow)], [numbers, found.flatMap(amountsDue)]]) {
      const rows = nos.flatMap(flowsOf).filter((item) => item.channelKey === flow.channelKey && item.direction === flow.direction && item.currency === flow.currency);
      const counts = countOf(rows.flatMap((item) => [...new Set(amountsOf(item))]));
      for (const [amount, count] of countOf(wants)) if (counts.get(amount) > count) crowded.add(amount);
      if (isUnsure && rows.length > 1) for (const amount of counts.keys()) crowded.add(amount);
    }
    return crowded;
  };
  const owedTo = (fitting, flow, more = [], crowdedBy = () => crowdedOf(fitting, flow)) => {
    const found = [...fitting, ...more];
    const own = found.filter(({ state }) => state.payer);
    const others = found.filter(({ state }) => !state.payer);
    const fxChannels = [...new Set(own.map(({ state }) => state.fxChannel))];
    const sure = !others.length && fxChannels.length === 1 && fitting.length > 0 && fitting.every((into) => alike(flow, into)) && !own.some(({ leg }) => leg.netted);
    return { found, crowded: sure ? crowdedBy() : nobody.crowded, owed: own.length ? { text: `调拨单 ${listOrders(ordersOf(own))} 的收款由你作为发起方回填${others.length ? `；这个单号还对得上不由你回填的调拨单 ${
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
    const others = tracedOf(flow).filter((into) => !known.found.includes(into));
    return others.length ? owedTo(known.found, flow, others, () => known.crowded) : known; // 加上 others 还能给建议值的，原来也能给，known 里已经数过
  };

  // 单号对得上、却没有对上的流水：写明是哪张单、差在哪里，列入待确认（decide.js）。下面几个函数各写一种说法，用哪一种见后面的 for。
  const located = (item) => (item.main ? [item.main] : item.ambiguous || []);
  const foundRows = (item) => (item.main ? [item.main] : [...item.matched].flatMap((reference) => groups.get(groupKey(item.leg.direction, reference, item.leg.currency)).flows));
  const sideText = ({ leg }) => (leg.direction === DIRECTION.DEBIT ? '付款' : '收款');
  const isSided = (flow, { leg }) => flow.direction === leg.direction && flow.currency === leg.currency;
  const awayText = (flow, { state, leg }) => `；渠道不符：流水的渠道是「${flow.channelLabel}」，调拨单 ${state.order.orderNo} 的${BANK_SIDE[leg.direction]}是「${leg.label}」`;
  const describeFound = (item) => {
    const { state: { order }, leg, matched } = item;
    const amount = matched.size ? sumAmounts(leg.parts.filter((part) => matched.has(part.reference)).map((part) => part.amount)) : leg.amount; // 1对多 只算对上了的那几笔
    return `调拨单 ${order.orderNo} 的${sideText(item)} ${money(amount, leg.currencyText)} 已经对上${item.ambiguous ? `不止一行、分不清是哪一行：${listFlows(item.ambiguous, (row) => row.bizId)}` : `流水 ${listFlows(foundRows(item), (row) => row.bizId)}`}`;
  };
  // 同一个 Reference 的一组，合计与差额各行都一样，只算一次：占位的单号可能有几万行流水共用。rows：算进合计的那几行。只有发生额合计相等、差的是手续费的，再看两样：
  //   taken   其中已经用主对账Id 对上这几行以外的流水的几张单：这几行合起来是多出来的（spec I33）；
  //   isFree  手续费是唯一的原因：几张单都还没有着落，算进来的流水也没有归了别的单的（spec I46）。渠道各行不同，另看（strayOf）。
  const groupOf = (flow) => { const group = groups.get(groupKey(flow.direction, flow.reconId, flow.currency)); return group && sumsOf(group).rows.has(flow) ? group : null; };
  const sumsOf = (group) => {
    if (!group.sums) {
      const found = groupFlows(group, group.direction === DIRECTION.CREDIT);
      const [total, sums] = [wantedOf(group), sumBills(found)];
      group.sums = { total, sums, found, rows: new Set(found), isGross: !group.flows && isGrossOnly(sums, total) };
    }
    return group.sums;
  };
  const mismatchOf = (group) => {
    if (group.mismatch) return group.mismatch;
    const { reference, direction, members } = group;
    const { total, sums, found, rows, isGross } = sumsOf(group);
    const broken = found.flatMap((flow) => flow.rows || [flow]).filter((row) => row.amountWithFee === '').length;
    const absent = absentOf(reference, direction);
    const own = new Set(members.map(({ item }) => item));
    const placed = [...own].filter((item) => located(item).length);
    const given = found.filter((flow) => claims.has(flow) && claims.get(flow).items.some((item) => !own.has(item)));
    group.mismatch = { taken: new Set(isGross ? placed.filter((item) => item.main && !rows.has(item.main)) : []), isFree: isGross && !placed.length && !given.length, strays: new Map(),
      text: `Reference ${reference}：调拨单 ${listOrders([...own].map((item) => item.state.order))} 合计 ${total}，流水 ${countRows(found)} 行${
        broken ? `发生额合计 ${sums.amount}，其中 ${broken} 行的 ${FEE_BROKEN}，合计不了` : `合计 ${flowMoney(sums)}，差 ${absolute(subtractCanonicalDecimals(total, amountWithFee(sums)))}`}${isGross ? '，差的是手续费' : ''}${
        given.length ? `；其中流水 ${listFlows(given, (flow) => flow.bizId)} 已经算给调拨单 ${listOrders(ordersOf(given.flatMap((flow) => claims.get(flow).items)))}` : ''}${
        placed.length ? `；${describeFound(placed.find((item) => item.main) || placed[0])}` : ''}${
        absent.length ? `；账单修复表里还有 ${absent.slice(0, 3).join('、')}${absent.length > 3 ? ` 等 ${absent.length} 个订单` : ' '}用这个 Reference，调拨单里没有` : ''}` };
    return group.mismatch;
  };
  // 这一组里渠道与这一行不同、或取不出渠道的那张单，没有为 undefined。
  const strayOf = (flow, group) => {
    const { strays } = mismatchOf(group);
    if (!strays.has(flow.channelKey)) strays.set(flow.channelKey, group.members.map(({ item }) => item).find((item) => !at(flow, item)));
    return strays.get(flow.channelKey);
  };
  const describeGroup = (flow, group) => {
    const stray = strayOf(flow, group);
    return `${mismatchOf(group).text}${!stray ? '' : stray.leg.key === null ? `；${accountNameText(stray)}，核对不了渠道` : awayText(flow, stray)}`;
  };
  // 1对多 用 Reference 对上一部分、单号是主对账Id 的，其余几笔不自动算（spec I41）。dueItem：金额正好是还没到的哪一笔、或它们合计的那一张，先看加上手续费的，再看发生额。
  const partialOf = (flow, items) => items.filter((item) => item.matched.size && partsLeft(item).length && item.state.order.mainIds.includes(flow.reconId) && isSided(flow, item));
  const dueItem = (flow, items) => {
    const near = partialOf(flow, items).filter((item) => at(flow, item));
    return amountsOf(flow).map((amount) => near.find((item) => amountsDue(item).includes(amount))).find(Boolean);
  };
  const describePartly = (flow, item) => `单号 ${flow.reconId} 是调拨单 ${item.state.order.orderNo} 的主对账Id。这张单的${sideText(item)}是 1对多，${item.matched.size ? '已经用 Reference 对上一部分，' : ''}还差 ${
    money(amountLeft(item), item.leg.currencyText)}；${flow.rows ? flowName(flow) : '这一行'} ${flowMoney(flow, flow.currencyText)}，没有自动算上${at(flow, item) || item.leg.key === null ? '' : awayText(flow, item)}`;
  // 单号是主对账Id、按整笔看的几张单，渠道、方向、币种都相同，金额也合得上（isEqual）；没有的为空。用 Reference 对上一部分的（另见 describePartly）、已经有几行分不清的（另见 describeExtra）不算。
  const isWholeOf = (flow, item) => !item.matched.size && item.state.order.mainIds.includes(flow.reconId) && alike(flow, item);
  const wholeText = (flow, same, how) => {
    const [{ state: { order }, leg }] = same;
    return `单号 ${flow.reconId} 是调拨单 ${listOrders(ordersOf(same))} 的主对账Id，${how}：${flowName(flow)}是${SIDE[flow.direction]} ${flowMoney(flow, flow.currencyText)}，调拨单 ${order.orderNo} ${
      leg.direction === DIRECTION.DEBIT ? '付' : '收'} ${money(leg.amount, leg.currencyText)}`;
  };
  const describeWhole = (flow, items, isEqual, how) => {
    const same = items.filter((item) => isWholeOf(flow, item) && !item.ambiguous && isEqual(flow, item.leg.amount));
    if (!same.length) return '';
    const first = same.find((item) => item.main); // 几张单共用主对账Id，那一行只够其中一张
    return `${wholeText(flow, same, `渠道、方向、币种${how}`)}${first ? `；流水 ${first.main.bizId} 已经先对上其中一张` : ''}`;
  };
  // 手续费是唯一的原因、不然就对上了的，写明是哪张单、差在哪里；不是的为空（spec I46）。
  const describeFee = (flow, items) => {
    const group = groupOf(flow);
    if (group && mismatchOf(group).isFree && !strayOf(flow, group)) return mismatchOf(group).text;
    return describeWhole(flow, items, isGrossOnly, '都相同，差的是手续费');
  };
  // 没有自动对上、也算找到过这一笔的那几行，渠道与订单不同的也算：由我发起的照样要列出来（在别的渠道对上也列），收款说得出缺的是哪一行，人工填好后也抵得掉。
  //   只因为手续费没有对上的（spec I46）：用 Reference 的是这一组算进合计的，用主对账Id 的是整笔；
  //   1对多 还没到的哪一笔、或它们合计的，单号写主对账Id、记在别的渠道（spec I41；在自己渠道里的本来就看得到）。
  // 那一行正好在共用主对账Id 的另一张单自己的渠道里、金额也与它相等的，是那一张的，不算这一张找到过。
  const spottedOf = (item) => {
    if (!item.spotted) {
      const { leg, matched, state: { order } } = item;
      const byReference = partsLeft(item).map(({ reference }) => (isDoubtful(reference) || !flowsOf(reference).length ? null : groups.get(groupKey(leg.direction, reference, leg.currency)))).filter((group) => group && sumsOf(group).isGross).flatMap((group) => sumsOf(group).found);
      const isWholeFee = (flow) => !matched.size && isGrossOnly(flow, leg.amount) && (at(flow, item) || !isKnownGross(flow));
      const due = new Set(isSplit(item) ? amountsDue(item) : []);
      const isPartAway = (flow) => due.size > 0 && !at(flow, item) && !isKnownGross(flow) && amountsOf(flow).some((amount) => due.has(amount));
      const byMain = located(item).length || (matched.size && !partsLeft(item).length) ? [] : order.mainIds.filter((no) => !isDoubtful(no)).flatMap(flowsOf)
        .filter((flow) => usable(flow, leg, leg.direction === DIRECTION.CREDIT) && isTransferType(flow) && (isWholeFee(flow) || isPartAway(flow)) && !isKnown(flow));
      item.spotted = new Set([...byReference, ...byMain].filter((flow) => !claims.has(flow)));
    }
    return item.spotted;
  };
  const isSplit = ({ leg }) => Boolean(leg.parts) && leg.parts.length > 1;
  // 单号是 no 的一行，可能是这张单的哪几种金额，最后一种是合计：1对多 的，单号是 Reference 的只有用它的几笔，单号是主对账Id 的各笔都算；其余的就是整笔。
  const amountsOn = (item, no) => {
    if (!isSplit(item)) return [item.leg.amount];
    if (!item.onNumbers) {
      const listOf = (parts) => { const amounts = parts.map(({ amount }) => amount); return amounts.length > 1 ? [...amounts, sumAmounts(amounts)] : amounts; };
      item.onNumbers = new Map([...[...Map.groupBy(item.leg.parts, ({ reference }) => reference)].map(([reference, parts]) => [reference, listOf(parts)]), ...item.state.order.mainIds.map((main) => [main, listOf(item.leg.parts)])]);
    }
    return item.onNumbers.get(no);
  };
  // 单号是主对账Id、差手续费而渠道也不同的：不归到手续费一类，依据里写明是哪张单、差的是手续费（spec I46）。用 Reference 的写在 describeGroup 里。
  const describeAway = (flow, items) => {
    const same = items.filter((item) => !at(flow, item) && item.state.order.mainIds.includes(flow.reconId) && isGrossOnly(flow, item.leg.amount) && spottedOf(item).has(flow));
    return same.length ? `${wholeText(flow, same, '方向、币种都相同，差的是手续费')}${same[0].leg.key === null ? '' : awayText(flow, same[0])}` : '';
  };
  // 已经写明一个原因、又可能是别的单的，也写出来：只看单号，看不出是哪一种。
  const orAnother = (text) => (text ? `；也可能是另一张单的：${text}` : '');
  const describeOthers = (flow, items, others = items) => {
    const due = dueItem(flow, items);
    return `${due ? `；也可能是还没到的那一笔：${describePartly(flow, due)}` : ''}${orAnother(describeFee(flow, others) || describeAway(flow, others))}`;
  };
  // 已经有几行金额正好相等、分不清是哪一行，又来一行只差手续费的。
  const describeExtra = (flow, item) => `${describeFound(item)}；${flow.rows ? flowName(flow) : '这一行'} ${flowMoney(flow, flow.currencyText)}，单号也相同，差的是手续费`;
  const describeMismatch = (flow, list, items) => {
    const extra = items.find((item) => item.ambiguous && isWholeOf(flow, item) && isGrossOnly(flow, item.leg.amount));
    if (extra) return describeExtra(flow, extra);
    const group = groupOf(flow);
    const away = describeAway(flow, items);
    if (group) return `${describeGroup(flow, group)}${orAnother(away)}`;
    if (away) return away;
    const partial = partialOf(flow, items);
    const partly = partial.find((item) => at(flow, item)) || items.find((item) => isSplit(item) && spottedOf(item).has(flow)) || partial[0];
    if (partly) return describePartly(flow, partly);
    const flowText = `${flowName(flow)}是${SIDE[flow.direction] || '方向不明'} ${flowMoney(flow, flow.currencyText)}`;
    // 举最像的那一张，先看还没找到流水的。方向、币种都相同，渠道却不同的，把两边的渠道写出来（有一边取不出的不写）。
    const isLike = [(item) => alike(flow, item), (item) => at(flow, item) && flow.currency === item.leg.currency, (item) => isSided(flow, item), (item) => at(flow, item)];
    const due = items.filter((item) => item.open.has(flow.reconId));
    const like = [due, items].flatMap((some) => isLike.map((test) => some.find(test))).find(Boolean) || due[0] || items[0] || list[0].legs[0];
    const { order } = like.state;
    return `单号 ${flow.reconId} 对得上调拨单 ${listOrders(list.map((state) => state.order))}，方向、币种或金额不符：${flowText}，调拨单 ${order.orderNo} 付 ${money(order.out.amount, order.out.currencyText)}、收 ${money(order.in.amount, order.in.currencyText)}${
      isSided(flow, like) && !at(flow, like) && like.leg.key !== null ? awayText(flow, like) : ''}`;
  };
  // 单号对得上，方向、币种相同，金额也与这一笔（1对多 的是其中已经对上的一笔）或已对上的某一行相同，但这个单号已经对上别的流水：
  // 这一行是多出来的，可能重复付款、重复到账（spec I33）。方向、币种、金额认不出的当作相同（spec I14）。
  const isAgain = (flow, item) => {
    const { leg, matched } = item;
    const sided = flow.direction === leg.direction || (!SIDES.includes(flow.direction) && (!isTransferType(flow) || flow.typeDirection === leg.direction));
    if (!(item.main || matched.size) || !sided || !maybeSame(flow.currency, leg.currency) || !(isTransferType(flow) || maybeAt(flow, item))) return false;
    // 单号还在等流水的不算重复；1对多 对上一部分、单号是主对账Id 的，金额不是还没到的哪一笔，才看是不是重复。
    const isOpen = item.open.has(flow.reconId);
    if (isOpen && (!matched.size || flow.amount === null || partsLeft(item).some((part) => part.reference === flow.reconId))) return false;
    if (flow.amount === null) return true;
    if (!item.amounts) {
      const pieces = [...item.matched].map((reference) => leg.parts.filter((part) => part.reference === reference).map((part) => part.amount));
      item.amounts = { known: new Set([leg.amount, ...foundRows(item).flatMap(amountsOf), ...pieces.flat(), ...pieces.map(sumAmounts)]), left: new Set(partsLeft(item).map((part) => part.amount)) };
    }
    // 先看加上手续费的，再看发生额：先碰上的是还没到的那一笔，就不是重复。
    const { known, left } = item.amounts;
    const amount = amountsOf(flow).find((value) => known.has(value) || (isOpen && left.has(value)));
    return amount !== undefined && !(isOpen && left.has(amount));
  };
  const isRepeat = (flow, item) => isAgain(flow, item) || Boolean(groupOf(flow) && mismatchOf(groupOf(flow)).taken.has(item));
  const describeRepeat = (flow, item) => (isAgain(flow, item) ? `${describeFound(item)}，${thisFlow(flow)}多出来，请核对是否重复` : `${describeGroup(flow, groupOf(flow))}，请核对是否重复`);
  // 主对账Id 对上的不止一笔。有已合并的，点名是哪几笔、合计多少。
  const alikeText = (found) => (found.some(({ rows }) => rows)
    ? `${found.length} 笔方向、币种、金额都相同的流水（${found.slice(0, 3).map((flow) => (flow.rows ? `${flow.bizId}合计 ${flowMoney(flow)}` : flow.bizId)).join('、')}${found.length > 3 ? ' 等' : ''}），分不出是哪一笔`
    : `${found.length} 行方向、币种、金额都相同的流水，分不出是哪一行`);
  for (const flow of flows) {
    const list = related.get(flow.reconId);
    if (flow.skip || !list || claims.has(flow)) continue;
    const items = list.flatMap((state) => state.legs).filter((item) => item.numbers.includes(flow.reconId));
    const { found, crowded, owed } = owedOf(flow);
    const repeats = items.filter((item) => isRepeat(flow, item));
    const myRepeat = repeats.find(({ state, leg }) => state.payer && leg.direction === DIRECTION.CREDIT);
    // 由我发起的单，没有自动对上、也算找到过的那一行，在哪个渠道都列出来（在别的渠道对上的也列）。
    const isMine = Boolean(owed || myRepeat) || items.some((item) => item.state.payer && spottedOf(item).has(flow));
    // 补导的买入方对账单只用来找由我回填的收款：是还没找到的那一笔（只差手续费的也算），或是已找到的重复到账，其余的行不管。合成一笔的，里面有本次的行就要核对。
    if ((flow.rows || [flow]).every((row) => row.src !== 0) && !isMine) continue;
    // FundType 不是调拨的：这一笔还没找到流水，或已找到、这一行与它重复，或可能是轧差合并后的净额，才是这张单的；其余的照自己的资金性质核对（spec I14）。
    const awaited = items.filter((item) => item.open.has(flow.reconId) && resembles(flow, item));
    const netted = nettedWith(flow);
    if (!isTransferType(flow) && !repeats.length && !awaited.length && !netted.length) continue;
    // 以前的批次里归了别的单：单号相同、但说的不是这一行的单不算（比如它的付款用了这个 Reference）。
    const candidates = owed ? found : items.filter((item) => fits(flow, item));
    const moved = priorRowOf(flow, (orderNo) => candidates.some(({ state }) => state.order.orderNo === orderNo) || Boolean(owed && list.some((state) => state.order.orderNo === orderNo && isTracedBy(flow, state))));
    const [before = null] = moved?.prior || [];
    // 可能是重复到账、可能是轧差合并后的净额，或以前的批次里归了别的单的，不给建议值：照着填就填错了（spec I7、I21、I33、I40）。
    const hint = owed && owed.fxChannel && (repeats.length || netted.length || before || amountsOf(flow).some((amount) => crowded.has(amount))) ? { ...owed, fxChannel: '' } : owed;
    const possible = [...found, ...repeats];
    const near = (reason, basis) => verdicts.set(flow, { matched: false, mine: isMine, byMe: possible.length > 0 && possible.every(({ state }) => state.solely), owed: hint, kind: 'pending', reason, fxChannel: '',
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
    else if (repeats.length) near(REASON.TAKEN, `${describeRepeat(flow, myRepeat || repeats[0])}${describeOthers(flow, items, items.filter((item) => !repeats.includes(item)))}`);
    else if (named.some((item) => item.leg.netted) && !groups.has(groupKey(flow.direction, flow.reconId, flow.currency))) near(REASON.NETTING, `轧差合并，未自动处理：调拨单 ${listOrders(ordersOf(named.filter((item) => item.leg.netted)))}${describeOthers(flow, items)}`);
    else if (issue) near(REASON.REPAIR, `调拨单 ${issue.state.order.orderNo} 的这一笔在账单修复表里${issue.leg.issue}，不能用 Reference 核对${describeOthers(flow, items)}`);
    else if (unnamed) near(REASON.ACCOUNT_NAME, `单号 ${flow.reconId} 对得上，${accountNameText(unnamed)}，核对不了渠道`);
    else {
      const due = dueItem(flow, items); // 正好是一张 1对多 还没到的，本来就不自动算，不归到手续费一类
      const feeText = describeFee(flow, items);
      if (due) near(REASON.MISMATCH, `${describePartly(flow, due)}${orAnother(feeText || describeWhole(flow, items, isAmount, '、金额都相同') || describeAway(flow, items))}`);
      else near(feeText ? REASON.FEE : REASON.MISMATCH, feeText || describeMismatch(flow, list, items));
    }
  }

  // 买入方检查：我作发起方、付款流水在本次对账单里，入账却没找到的，一笔一笔列（轧差合并的不算缺，流水已列入待确认）。本身有问题的单不自动找流水，
  // 但收款说得准的，到没到照样查。
  // 一行流水只算一笔（spec I31，分法见 allot.js）。先给没有自己 Reference 的流水的单：有的那张，自己的流水就在待确认里；再者金额相等的付款先给收款已找到的单，
  // 收款先给要问缺不缺的单；其余按订单号的先后。
  const mine = states.filter((state) => state.payer && (!state.order.problem || hasReceipt(state)));
  // rivals：不由我发起、单号与我的单相同的，也占着属于它的那一行，只是不问缺不缺；不占着，那一行就算到我的另一张单上，把那一张真缺的收款盖住了。
  const myNumbers = new Set(mine.flatMap(({ order }) => numbersOf(order)));
  const rivals = states.filter((state) => !state.payer && (!state.order.problem || hasReceipt(state)) && numbersOf(state.order).some((no) => myNumbers.has(no)));
  const involved = new Set(states.filter((state) => mine.includes(state) || rivals.includes(state)));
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
  // 先给金额相等的（只有发生额相等的在后）：一张单一笔；1对多 没有哪一行是整笔的，一笔拆分一行，或还没对上的几笔合成一行；已经用 Reference 对上一部分的，余下的几笔也要占着自己的那几行，不然就算成别的单
  // 付了款（spec I41）。渠道与订单相同的（payAlike）配完，再照样配一遍渠道不同的（isAway，spec I32）。
  // 别人发起的，本身有问题的不参与；只是付款币种为空的除外（spec I31）。
  const isPayable = ({ order }) => !order.problem || (!order.faces && order.out.currency === '' && order.out.amount !== null && !isZero(order.out.amount));
  const singleOuts = [...mine, ...rivals.filter(isPayable)].map(({ legs: [out] }) => out).filter((out) => !joint.has(out) && (!out.matched.size || partsLeft(out).length));
  const paymentsOn = (out, numbers) => [...new Set([...located(out), ...loose(out, numbers).filter((flow) => flow.src === 0 && (!jointRows.has(flow) || maybeSame(flow.currency, out.leg.currency)))])];
  const payments = new Map(singleOuts.map((out) => [out, paymentsOn(out, out.numbers)]));
  const outsInTurn = inTurn(singleOuts, (out) => !out.matched.size, ({ state }) => state.payer, (out) => !payments.get(out).some((flow) => isOwn(flow, out) && !out.state.order.mainIds.includes(flow.reconId)), (out) => !payments.get(out).some((flow) => isOwn(flow, out)), ({ state: { legs: [, into] } }) => into.matched.size > 0 || located(into).length > 0);
  // 付款币种为空的，流水是什么币种都当作相同。
  const payAlike = (flow, { leg, faces }) => flow.direction === leg.direction && faces.every((face) => flow.channelKey === face.key && maybeSame(flow.currency, face.currency));
  const isAway = (flow, out) => flow.direction === out.leg.direction && maybeSame(flow.currency, out.leg.currency) && !payAlike(flow, out);
  // 付款的一笔 { out, amount, reference }。1对多 的各笔，单号要是它自己的 Reference 或主对账Id，几笔合成一行的要对得上其中每一笔（reference 为空：只有主对账Id 对得上）；不然另一张单用同一个 Reference 的
  // 付款，会因为金额碰巧等于这张单别的一笔而算到这里，那一张就不算付了款。其余的不限（reference 不写）。
  const isPayment = (isNear, isEqual) => (flow, { out, amount, reference }) => (reference === undefined || flow.reconId === reference || out.state.order.mainIds.includes(flow.reconId)) && isNear(flow, out) && isEqual(flow, amount);
  const wholeItem = (out, parts, amount) => ({ out, amount, ...(parts?.length > 1 ? { reference: parts.every(({ reference }) => reference === parts[0].reference) ? parts[0].reference : '' } : {}) });
  const isWholePaid = (whole) => !whole.out.matched.size && (located(whole.out).length > 0 || payments.get(whole.out).some((flow) => [isAmount, isGrossOnly].some((isEqual) => isPayment(payAlike, isEqual)(flow, whole))));
  const payItems = outsInTurn.flatMap((out) => {
    const whole = wholeItem(out, out.leg.parts, out.leg.amount);
    return out.state.order.problem || !isSplit(out) || isWholePaid(whole) ? [whole] : partsLeft(out).map(({ amount, reference }) => ({ out, amount, reference, isPart: true }));
  });
  const paidRows = new Map(); // 付款 → 算给它的几行
  const givenRows = new Set();
  const pay = (out, flow) => { if (!paidRows.get(out)?.includes(flow)) pushTo(paidRows, out, flow); givenRows.add(flow); };
  const isUnpaid = (out) => !out.matched.size && !paidRows.has(out);
  let unpaidItems = payItems;
  for (const isNear of [payAlike, isAway]) {
    // 一笔能用的行，1对多 的只看单号对得上的。用到时才找，不留着：单号被很多单、很多行共用时，一笔留一份会撑满内存。
    const rowsFor = ({ out, reference }) => (reference === undefined ? payments.get(out) : paymentsOn(out, [...new Set([reference, ...out.state.order.mainIds])].filter(Boolean)))
      .filter((flow) => !givenRows.has(flow) && (isNear(flow, out) || located(out).includes(flow)));
    const isExact = (flow, item) => located(item.out).includes(flow) || isPayment(isNear, isAmount)(flow, item);
    const isClose = isPayment(isNear, isGrossOnly);
    // 一、还没有付款的单各拿一行：哪一笔都行，或合成一行的几笔。二、都拿过了，再配 1对多 余下的各笔（spec I31）。
    const itemsOf = Map.groupBy(unpaidItems.filter(({ out }) => isUnpaid(out)), ({ out }) => out);
    const bundleOf = (out, own) => wholeItem(out, own, sumAmounts(own.map(({ amount }) => amount)));
    const wholeOf = new Map([...itemsOf].filter(([, own]) => own.length > 1).map(([out, own]) => [out, bundleOf(out, own)]));
    const paidItems = new Set();
    for (const [isEqual, isWhole] of [[isExact, false], [isExact, true], [isClose, false], [isClose, true]]) {
      // 这一行是这张单的哪几笔，都不是的为 undefined。同样用到时才找。
      const hitOf = (out, flow) => { const own = itemsOf.get(out); if (isWhole) return isEqual(flow, wholeOf.get(out)) ? own : undefined; const item = own.find((one) => isEqual(flow, one)); return item && [item]; };
      for (const [out, flow] of pairUp([...(isWhole ? wholeOf : itemsOf).keys()].filter(isUnpaid), (item) => rowsFor({ out: item }).filter((row) => hitOf(item, row)))) { const hit = hitOf(out, flow); pay(out, flow); for (const item of hit) paidItems.add(item); }
    }
    unpaidItems = unpaidItems.filter((item) => !paidItems.has(item));
    const partsPaidBy = (isEqual) => (list) => [...Map.groupBy(list.filter(({ isPart }) => isPart), ({ out }) => out)].filter(([, own]) => own.length > 1)
      .map(([out, own]) => { const whole = bundleOf(out, own); return { needs: own, fits: (flow) => isPayment(isNear, isEqual)(flow, whole) }; });
    const equalRows = allotRows(unpaidItems, { rowsOf: rowsFor, isExact, bundlesOf: partsPaidBy(isAmount), isClose,
      closeBundlesOf: partsPaidBy(isGrossOnly), isShared: () => false, isAlike: () => false, isOther: () => false });
    for (const [{ out }, flow] of equalRows) pay(out, flow);
    unpaidItems = unpaidItems.filter((item) => !equalRows.has(item) && payments.get(item.out).length);
  }
  // 剩下的行金额与哪一笔都不等，说不准是谁的，宁可多问一笔收款到没到。单号、币种相同，正好是还没有付款的几张单的合计的，是几张单合着付的（paidTogether），都算付了款；其余的见下面的 looseOuts。
  // pool：可能合着付的几张单；isOpen(流水)：还能用的行；isMine(流水, 单)：算不算得上这一张的付款。凑出来的几张里至少要有一张还没有付款，因为合成一行已经算付了款的（joint）不算。
  const isBare = (out) => isUnpaid(out) && !joint.has(out);
  const payTogether = (pool, isOpen, isMine = fits) => {
    const outsBy = new Map(); // 单号、币种 → 几张单；付款币种为空的，这个单号有哪几种币种就各算一次
    for (const out of pool) for (const no of out.numbers) for (const currency of out.leg.currency ? [out.leg.currency] : new Set(flowsOf(no).map((flow) => flow.currency))) pushTo(outsBy, JSON.stringify([no, currency]), out);
    const found = [...outsBy].filter(([, outs]) => outs.length > 1 && outs.some(isBare)).flatMap(([key, outs]) => {
      const [no, currency] = JSON.parse(key);
      return paidTogether(outs.map((out) => ({ out, amount: amountsOn(out, no).at(-1) })), flowsOf(no).filter((flow) => usable(flow, { direction: outs[0].leg.direction, currency }, false) && isOpen(flow)), isMine)
        .filter(([some]) => some.some(({ out }) => isBare(out)));
    });
    for (const [some, rows] of found) for (const { out } of some) for (const flow of rows) pay(out, flow);
  };
  const isLeft = (flow) => !claims.has(flow) && !givenRows.has(flow);
  payTogether(outsInTurn.filter(isUnpaid), isLeft);
  if (joint.size) payTogether([...outsInTurn.filter(isUnpaid), ...joint], isLeft); // 因为合成一行已经算付了款的，也可能是其中一张
  // 已经认给了别的单、渠道却与那张不同的一行，也可能是渠道相同的这一张（只有发生额相等的），或渠道都相同的这几张合着付的：说不准，多问一笔。
  const isStray = (flow) => flow.src === 0 && claims.has(flow) && claims.get(flow).items.every((item) => !at(flow, item));
  const isHereToo = (flow, out) => at(flow, out) && fits(flow, out);
  const stillOpen = outsInTurn.filter(isUnpaid);
  payTogether(stillOpen, isStray, isHereToo);
  // 用主对账Id 认给了一张单，写着那张单自己 Reference 的付款却也来了、还在待确认里：这一行同样说不准是谁的，渠道不同的也看。
  const ownRows = new Map();
  const hasOwnRow = (item) => {
    if (!ownRows.has(item)) ownRows.set(item, loose(item, item.leg.references).some((flow) => flow.src === 0 && maybeSame(flow.currency, item.leg.currency)));
    return ownRows.get(item);
  };
  const isDisputed = (flow) => flow.src === 0 && claims.has(flow) && claims.get(flow).items.every((item) => !isOwn(flow, item) && hasOwnRow(item));
  const unsureRows = new Map([...new Set(stillOpen.flatMap((out) => out.numbers))].map((no) => [no, flowsOf(no).map((flow) => [flow, isStray(flow), isDisputed(flow)]).filter(([, stray, disputed]) => stray || disputed)]));
  for (const out of stillOpen) for (const [flow, , disputed] of out.numbers.flatMap((no) => unsureRows.get(no)))
    if (maybeSame(flow.currency, out.leg.currency) && (disputed ? fits(flow, out) : isHereToo(flow, out)) && amountsDue(out).some((amount) => isAmount(flow, amount) || isGrossOnly(flow, amount))) pay(out, flow);
  const isPaid = ({ legs: [out] }) => out.matched.size > 0 || joint.has(out) || paidRows.has(out);
  // 收款渠道里单号对得上、没有对上的流水。收款账户名取不出开户地的，不限渠道。
  const nearIns = (into, numbers) => loose(into, numbers).filter((flow) => maybeAt(flow, into) || spottedOf(into).has(flow));
  // 要找的收款。asked：由我发起、付款在、要问缺不缺的；其余的（付款不在、轧差合并，或别人发起的）只是占着。
  const isAsked = ({ state, leg }) => state.payer && isPaid(state) && !leg.netted;
  // channels：收款渠道，和在别的渠道里找到过的（待确认的正是它们）；收款账户名取不出开户地的不限渠道，为 null。
  const channelsOf = (item) => {
    if (item.channels === undefined) item.channels = item.leg.key === null ? null : [...new Set([item.leg.key, ...located(item).map((flow) => flow.channelKey), ...[...spottedOf(item)].map((flow) => flow.channelKey)])];
    return item.channels;
  };
  // 是这张单的流水，该填哪个换汇渠道（返回里的 fills）。
  const fillOf = ({ order }) => {
    const channels = [...new Set((order.faces || [order]).filter((face) => face.fx || !face.out.currency || !face.in.currency).map((face) => ownerOf(face)?.fxChannel || ''))];
    return channels.length > 1 ? '' : channels.length ? channels[0] : null;
  };
  const ruleOf = (item, references, own) => ({ references, mainIds: item.state.order.mainIds, channels: channelsOf(item), currency: item.leg.currency, fxChannel: fillOf(item.state), merged: item.leg.merged, own,
    asked: isAsked(item) });
  // 与这一笔样样相同：单号对得上的流水，渠道、方向、币种、金额都一样。收款账户名取不出开户地的核对不了渠道，其余都相同的也算：它已经以这个原因待确认，再补导也还是它。
  const isSame = (flow, into, amount, isEqual = isAmount) => isEqual(flow, amount) && (alike(flow, into) || (into.leg.key === null && flow.direction === DIRECTION.CREDIT && flow.currency === into.leg.currency));
  // whole：先按整笔看——用主对账Id 对上的是整笔；1对多 还没到的几笔，有一行正好是它们的合计，只是还在待确认里的，也按整笔看。几笔合成一行的，单号要对得上其中每一笔
  // （common）：只是其中一笔的 Reference 的，说不准别的几笔到没到。split：1对多 按各笔拆分看的，共拆成几笔；taken：整笔对上过、却分给了别的单的那几行。
  const needsOf = (state, whole) => {
    const { order, legs: [, into] } = state;
    const { leg } = into;
    const found = whole ? located(into) : [];
    const asked = isAsked(into);
    const left = partsLeft(into);
    const references = leg.parts ? [...new Set(left.map((part) => part.reference))] : leg.references;
    const common = left.length > 1 && references.length > 1 ? [] : references;
    const isEntire = found.length > 0 || (whole && left.length > 1 && nearIns(into, [...common, ...order.mainIds]).some((flow) => isSame(flow, into, amountLeft(into))));
    const byPart = Boolean(leg.parts) && !isEntire;
    const pieces = byPart ? left.map((part) => ({ references: [part.reference], amount: part.amount })) : [{ references: common, all: references, amount: amountLeft(into) }];
    return pieces.map(({ references: own, all = own, amount }) => {
      const numbers = [...new Set([...own, ...order.mainIds])];
      return { state, into, amount, asked, found, split: byPart ? leg.parts.length : 1, taken: whole ? [] : located(into), rule: ruleOf(into, own, nearIns(into, all).length > 0),
        rows: [...new Set([...found, ...nearIns(into, numbers), ...numbers.flatMap(skippedOf).filter((flow) => resembles(flow, into))])] };
    });
  };
  // 用主对账Id 对上的，或样样相同的，这一笔的流水就在这里，不算缺；单号相同、别的有不同的是“对不上”；没分到的才是真的没有。
  const isWhole = (flow, need) => need.found.includes(flow) || isSame(flow, need.into, need.amount);
  const sumOf = (list) => sumAmounts(list.map((need) => need.amount));
  const needsInTurn = (list) => inTurn(list, (need) => !need.rule.own, (need) => need.asked);
  // 1对多 按各笔拆分看的，还没着落的几笔合成一行、那一行在待确认里的，一行算这几笔，单号要对得上其中每一笔。只有发生额相等的（allot.js 第 2 遍）照样算缺，只是说得出是哪一行。
  const bundlesBy = (isEqual) => (list) => [...Map.groupBy(list.filter(({ split }) => split > 1), ({ into }) => into).values()].filter((own) => own.length > 1)
    .map((own) => { const amount = sumOf(own); return { needs: own, fits: (flow) => !flow.skip && isSame(flow, own[0].into, amount, isEqual) && own.every(({ rows }) => rows.includes(flow)) }; });
  // 剩下的付款一行一张，只给由我发起的单，别人发起的只占金额相等的（spec I31）：收款还缺着的在先；同一类里渠道、币种相同的先拿，别的单号对得上的再拿；再是金额与剩下的哪一行最接近的。
  const looseRowsOf = (out) => payments.get(out).filter((flow) => !givenRows.has(flow));
  const looseOuts = new Set(outsInTurn.filter((out) => out.state.payer && isUnpaid(out) && looseRowsOf(out).length));
  // 收款还缺着的：把它也算作付了款来分收款，缺的会多一笔。它本来就占着自己的那一行，算作付了款只是在 needsInTurn 里挪到前面去，排在它后面的缺不缺不变；所以只看排在它前面的，加上它还够不够分。1对多 按各笔拆分看的，几笔一起加。
  const lacking = new Set();
  const findLacking = () => {
    const all = [...involved].flatMap((state) => needsOf(state, true));
    const [others, own] = [false, true].map((isOwned) => all.filter(({ rule }) => rule.own === isOwned));
    const isLoose = ({ into, state: { legs: [out] } }) => looseOuts.has(out) && !into.leg.netted;
    const matching = { rowsOf: (need) => need.rows, isExact: (flow, need) => !flow.skip && isWhole(flow, need), bundlesOf: bundlesBy(isAmount) };
    for (const [base, extras] of [[others.filter(({ asked }) => asked), others], [[...others, ...own.filter(({ asked }) => asked)], own]])
      for (const [{ state }] of shortIfAdded(base, [...Map.groupBy(extras.filter(isLoose), (need) => need.state).values()], matching)) lacking.add(state);
    // 上面一行只算一笔。1对多 有几笔可能合成了一行的，它和能用同一行的各笔照真正的先后重新分：加进来以后缺的没有比原来多，就不是还缺着。
    const parts = [...Map.groupBy(all.filter(({ split }) => split > 1), ({ state }) => state)];
    const pooled = poolableRows(parts, (flow, into) => !flow.skip && Boolean(amountWithFee(flow)) && isSame(flow, into, amountWithFee(flow)));
    if (pooled.size) {
      const exactRows = new Map(all.map((need) => [need, new Set(need.rows.filter((flow) => matching.isExact(flow, need)))]));
      const usableRows = new Map(all.map((need) => [need, need.rows.filter((flow) => exactRows.get(need).has(flow) || pooled.get(need.state)?.has(flow))]));
      const within = { ...matching, rowsOf: (need) => usableRows.get(need), isExact: (flow, need) => exactRows.get(need).has(flow) };
      for (const some of linked(all, (need) => [need.state, ...usableRows.get(need)])) {
        const loose = new Set(some.filter(isLoose).map(({ state }) => state));
        if (!loose.size || some.length > POOL_LIMIT || !some.some(({ state }) => pooled.has(state))) continue;
        const shortWith = (added) => {
          const isDue = (need) => need.asked || need.state === added;
          const found = allotExact(inTurn(some, (need) => !need.rule.own, isDue), within);
          return some.filter((need) => isDue(need) && !found.has(need)).length;
        };
        const before = shortWith(null);
        for (const state of loose) { if (shortWith(state) > before) lacking.add(state); else lacking.delete(state); }
      }
    }
  };
  if (looseOuts.size) findLacking();
  for (const [out, flow] of allotLoose([...looseOuts], { rowsOf: looseRowsOf, isFirst: ({ state }) => lacking.has(state), isAlike: (flow, out) => at(flow, out) && maybeSame(flow.currency, out.leg.currency), gapsOf: gapsWith(({ leg }) => leg.currency, amountsOn) })) pay(out, flow);
  // 不问缺不缺的，没有哪一行可能是它的就不用占；已经算给别的单的那一行可能是它的也留着：分不到，但人工说是它的时要认得出（spec I42）。
  const isNeeded = ({ asked, rows, into }) => asked || rows.length > 0 || into.numbers.some((no) => flowsOf(no).some((flow) => claims.has(flow) && fits(flow, into) && maybeAt(flow, into)));
  let needs = [...involved].flatMap((state) => needsOf(state, true)).filter(isNeeded);
  let inRows;
  let sharers; // 流水 → 算到它上面的各笔
  const hasWhole = (need) => {
    const row = inRows.get(need);
    if (!row || isWhole(row, need)) return Boolean(row);
    const own = sharers.get(row).filter(({ into }) => into === need.into);
    return own.length > 1 && isSame(row, need.into, sumOf(own));
  };
  for (let again = true; again;) {
    inRows = allotRows(needsInTurn(needs), { rowsOf: (need) => need.rows, isExact: isWhole, bundlesOf: bundlesBy(isAmount), isClose: (flow, need) => isSame(flow, need.into, need.amount, isGrossOnly),
      closeBundlesOf: bundlesBy(isGrossOnly), isShared: (flow, need) => sharesRow(need.rule, flow), isAlike: (flow, need) => flow.currency === need.rule.currency, gapsOf: receiptGaps });
    sharers = Map.groupBy(inRows.keys(), (need) => inRows.get(need));
    // 按整笔看、却没有分到整笔的（几张单用主对账Id 对上同一行），如果是 1对多，改按各笔拆分看：不拆开的话，人工填好其中一笔就会把整张单都当成填好了（spec I31、I36）。
    // 分到的整笔设为不校验、自己的 Reference 又有流水在待确认里的，同样要拆。
    const lost = new Set(needs.filter((need) => need.split === 1 && isSplit(need.into) && !(hasWhole(need) && !(inRows.get(need).skip && need.rule.own))).map((need) => need.state));
    again = lost.size > 0;
    needs = needs.flatMap((need) => (lost.has(need.state) ? needsOf(need.state, false).filter(isNeeded) : [need]));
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
    // 算作它的付款、还没有对上的；对上不止一行、分不清的几行也写，已经算给别的单的除外。
    const own = paidRows.get(out) || [];
    const given = [...new Set([...located(out).filter((flow) => own.includes(flow) || !givenRows.has(flow)), ...own])];
    const paid = (given.length || out.matched.size ? given : [...jointRows].filter((flow) => isOwn(flow, out))).filter((flow) => flow !== out.main);
    return {
      ...receiptOf(into, need.amount, rule), status: row ? (row.skip ? MISSING.SKIPPED : MISSING.MISMATCH) : leg.key !== null && !channelPresent(leg.key) ? MISSING.CHANNEL : MISSING.ROW,
      note: [order.problem ? `这张单${order.problem}，付款、收款都没有自动核对` : paid.length ? `付款流水 ${listFlows(paid, (flow) => flow.bizId)} 的单号对得上，还没有完全对上` : '', split > 1 ? `1对多 ${split} 笔里的一笔` : '', leg.issue ? `账单修复表${leg.issue}` : '',
        elsewhere.length ? `单号相同的流水 ${listFlows(elsewhere, (flow) => flow.bizId)} 已经算到别的收款上` : '',
        near.length ? `单号相同的流水：${listFlows(near, (flow) => `${flow.bizId}（${[money(amountParts(flow)[0], flow.currencyText), ...amountParts(flow).slice(1), ...(flow.skip ? ['FundType 设为不校验'] : [])].join('，')}）`)}` : ''].filter(Boolean).join('；')
    };
  });
  // 用 Reference 对上的，一组流水对着这一组单，1对多 几笔用同一个 Reference 的一笔一条；其余的一行流水对着算到它上面的那几笔。
  const arrived = [...groups.values()].filter((group) => group.flows && group.direction === DIRECTION.CREDIT).map(({ flows: found, reference, members }) => ({ flows: found,
    receipts: members.filter(({ item: { state } }) => involved.has(state)).flatMap(({ item }) => item.leg.parts.filter((part) => part.reference === reference)
      .map((part) => receiptOf(item, part.amount, { ...ruleOf(item, [reference], true), byReference: true, seen: [...new Set(found.map((flow) => flow.channelKey))] }))) }));
  const byRow = new Map();
  for (const need of needs.filter(isHere)) pushTo(byRow, inRows.get(need), need);
  // 1对多 几笔合成一行到账的，写成各笔拆分：人工认定不是的，重新算缺时同样一笔一条。
  const receiptsOf = ({ into, split, amount, rule }) => (split === 1 && isSplit(into) ? partsLeft(into).map((part) => receiptOf(into, part.amount, ruleOf(into, [part.reference], nearIns(into, [part.reference]).length > 0)))
    : [receiptOf(into, amount, rule)]);
  for (const [flow, list] of byRow) arrived.push({ flows: [flow], receipts: list.flatMap(receiptsOf) });
  // 不问缺不缺的单还没有收款的：记下来，人工填好的流水是它的，才不会算到别的单上，也才换得过去（spec I36、I42）。
  const idle = needs.filter((need) => !need.asked && !isHere(need)).map(({ into, amount, rule }) => receiptOf(into, amount, rule));
  const linksOf = (no) => (related.get(no) || []).flatMap(({ order, legs: both }) => both.filter(({ leg: { direction } }) => both.some(({ leg, numbers }) => leg.nettings.includes(no) || (leg.direction === direction && numbers.includes(no))))
    .flatMap(({ leg: { direction, merged, references }, faces }) => [...new Set(faces.map((face) => face.currency))].map((currency) => ({ orderNo: order.orderNo, direction, currency, shared: merged && references.includes(no) }))));
  return { verdicts, claims: claimed, missing, arrived, idle, linksOf, fills: new Map(states.map((state) => [state.order.orderNo, fillOf(state)])) };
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

// 几张单合着付的（spec I31）。outs：[{ out, amount }]，同一单号、币种，还没有付款的几张单，amount 是这张单在这个单号上该付多少；rows：这个单号剩下的付款流水；fits(流水, 单)：能不能是这一张的付款（spec I14），
// 合着付的每一张都要能。加不加手续费都看。返回 [[几张单, 几行]]，几张单的写法同 outs：rows 合起来正好是 outs 全部的合计的，一条；不是的，一行一行看是不是其中几张的合计，凑法不止一种的（两种金额各凑得出几张的也是），凑得上的都算。
// 单子太多的只看全部的合计：凑法太多，碰巧相等的也多。
const TOGETHER_LIMIT = 12;
// “收款还缺着”照真正的先后重新分时，互相牵连的超过这么多笔就不分了，只按一行一笔看：一张单重分一次，太多了很慢。
const POOL_LIMIT = 300;
// 十进制文本换成同一单位的整数：相加、比差多少又准又快。
function toUnits(texts) {
  const digits = texts.reduce((most, text) => Math.max(most, (text.split('.')[1] || '').length), 0);
  return new Map(texts.map((text) => { const [whole, part = ''] = text.split('.'); return [text, BigInt(`${whole}${part.padEnd(digits, '0')}`)]; }));
}
// 一行流水比金额用的两个数：加手续费的、发生额；没有或不能用的不算。
const amountsToCompare = (flow) => [...new Set([amountWithFee(flow), flow.amount])].filter(Boolean);
function paidTogether(outs, rows, fits) {
  const isPriced = ({ amount }) => amount !== null && !isZero(amount);
  // 能是哪几张的，看 FundType 说的方向与渠道：都相同的几行一起看。
  const groups = [...Map.groupBy(rows, (flow) => JSON.stringify([flow.typeDirection, flow.channelKey])).values()].map((same) => ({ same, own: outs.filter(({ out }) => fits(same[0], out)) }));
  const whole = new Set(groups.filter(({ own }) => own.length === outs.length).flatMap(({ same }) => same));
  const total = whole.size && outs.every(isPriced) ? sumAmounts(outs.map(({ amount }) => amount)) : '';
  if (total && [isAmount, isGrossOnly].some((isEqual) => isEqual(sumBills([...whole]), total))) return [[outs, rows.filter((flow) => whole.has(flow))]];
  return groups.flatMap(({ same, own }) => madeUpOf(own.filter(isPriced), same));
}
// 1对多 还没到的几笔里，有两笔以上正好合成一行的。parts：[[单, 各笔]]；isLike(流水, 收款)：除了是几笔的合计，其余都要相同。返回 Map(单 → Set(流水))，没有的不在里面。
function poolableRows(parts, isLike) {
  const found = parts.map(([state, needs]) => {
    const rows = [...new Set(needs.flatMap((need) => need.rows))].filter((flow) => isLike(flow, needs[0].into));
    if (needs.length > TOGETHER_LIMIT) return [state, new Set(rows)];
    const units = toUnits([...needs.map(({ amount }) => amount), ...rows.map(amountWithFee)]);
    const sums = needs.reduce((list, { amount }) => [...list, ...list.map(([sum, count]) => [sum + units.get(amount), count + 1])], [[0n, 0]]);
    const wanted = new Set(sums.filter(([, count]) => count > 1).map(([sum]) => sum));
    return [state, new Set(rows.filter((flow) => wanted.has(units.get(amountWithFee(flow)))))];
  });
  return new Map(found.filter(([, rows]) => rows.size));
}
// rows 里的每一行，正好是 priced 里哪几张（两张以上）的合计：加上手续费的、发生额各自凑得出来的都算。
function madeUpOf(priced, rows) {
  if (priced.length < 2 || priced.length > TOGETHER_LIMIT) return [];
  const units = toUnits([...priced.map(({ amount }) => amount), ...rows.flatMap(amountsToCompare)]);
  const choices = new Map(rows.flatMap(amountsToCompare).map((text) => [units.get(text), 0])); // 流水的金额 → 哪几张凑得出来（几种凑法按位合在一起）
  const sums = [0n];
  for (let some = 1; some < 2 ** priced.length; some += 1) {
    const last = 31 - Math.clz32(some);
    sums.push(sums[some - 2 ** last] + units.get(priced[last].amount));
    if (some !== 2 ** last && choices.has(sums[some])) choices.set(sums[some], choices.get(sums[some]) | some);
  }
  return rows.map((flow) => [amountsToCompare(flow).reduce((some, text) => some | choices.get(units.get(text)), 0), flow]).filter(([some]) => some).map(([some, flow]) => [priced.filter((_out, index) => some & 2 ** index), [flow]]);
}
// 一笔与一行流水的金额差多少（加不加手续费，看近的），给 allot.js 排先后用：gapsOf(各笔的 { need, rows })（只能看一遍）返回 gapOf(流水, need)，币种不同、没有金额的不比，为 null。
// currencyIn(need)：这一笔的币种；amountsIn(need, 单号)：单号是它的那一行，这一笔可能是多少，有几种的看最近的。
const gapsWith = (currencyIn, amountsIn) => (list) => {
  const flows = new Set();
  const texts = new Set();
  for (const { need, rows } of list) {
    for (const flow of rows) flows.add(flow);
    for (const no of new Set(rows.map(({ reconId }) => reconId))) for (const amount of amountsIn(need, no)) if (amount) texts.add(amount);
  }
  const units = toUnits([...texts, ...[...flows].flatMap(amountsToCompare)]);
  const unitsOf = new Map([...flows].map((flow) => [flow, amountsToCompare(flow).map((text) => units.get(text))]));
  return (flow, need) => {
    if (!maybeSame(flow.currency, currencyIn(need))) return null;
    let least = null;
    for (const amount of amountsIn(need, flow.reconId)) {
      const own = units.get(amount);
      if (own !== undefined) for (const value of unitsOf.get(flow)) { const gap = value < own ? own - value : value - own; if (least === null || gap < least) least = gap; }
    }
    return least;
  };
};
const receiptGaps = gapsWith(({ rule }) => rule.currency, ({ amount }) => [amount]);
// 排先后：满足前面的条件的在前，其余的次序不变。
const inTurn = (items, ...firsts) => firsts.reduceRight((list, first) => [...list.filter(first), ...list.filter((item) => !first(item))], items);
// 几张单可以合用一行收款吗：都是多对1，这一行的单号就是它们共同的 Reference，币种也相同。其余的一行只算一笔。
const sharesRow = ({ references, currency, merged }, flow) => merged && references.includes(flow.reconId) && flow.currency === currency;
// 人工填好的流水能不能是这一笔：单号对得上，渠道是它的；币种不同的，这个单号另有同币种的收款（currencyFits）时不能是，没有的听人工的。
// isPayer：填的又正是这张单付款渠道的换汇渠道（定不下来是哪个的、为空，都算；不该填换汇值的、为 null，都不算）。
const canFill = (row, { references, mainIds, channels, currency }) => [...references, ...mainIds].includes(row.reconId) && (channels === null || channels.includes(row.channelKey)) && (maybeSame(row.currency, currency) || !row.currencyFits);
const isPayer = (row, { fxChannel }) => fxChannel === '' || row.fxChannel === fxChannel;
// isMeant：填的说的是不是这一笔的单。多对1 几张单合用一行，填的是其中哪一张的（isPooled，见 namedOrders）都算。
const isMeant = (row, rule) => isPayer(row, rule) || Boolean(row.isPooled && sharesRow(rule, row));
// 填的换汇渠道说的是单号对得上的哪几张单。links：[{ orderNo, fx, shared }]，fx 是它的流水该填哪个（fills），shared 见 linksOf，只算币种与流水相同的（同 sharesRow）：几张单合用一行的，有一张是就都是。哪张的都不是的返回空。
function namedOrders(links, fxChannel) {
  const isNamed = ({ fx }) => isPayer({ fxChannel }, { fxChannel: fx });
  const isPooled = links.some((link) => link.shared && isNamed(link));
  return links.filter((link) => isNamed(link) || (isPooled && link.shared));
}
const numbersOfRule = ({ references, mainIds }) => [...new Set([...references, ...mainIds])];
// 金额正好相等（币种也相同）的一行算一笔；同一张单还缺几笔的，单号对得上其中每一笔、金额正好是它们合计的一行，算这几笔（1对多 整笔合成一行到账）。
// isEqual：isAmount 加上手续费之后相等，isGrossOnly 只有发生额相等；isMine(row, rule)：另外的条件。
function exactly(isEqual, isMine = () => true) {
  const isExact = (row, { rule, amount }) => row.currency === rule.currency && isEqual(row, amount) && isMine(row, rule);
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
  return allotExact(receipts, { ...exactly(isAmount), rowsOf: ({ unit, rule }) => inTurn(numbersOfRule(rule).flatMap(rowsBy).filter((row) => (!row.unit || row.unit === unit) && canFill(row, rule) && (!row.isFilled || isPayer(row, rule))),
    (row) => row.isFilled) });
}
// 人工填好的流水算到哪一笔缺的收款上（spec I36）：填的换汇渠道说明它是哪几张单的（named），就只在那几张里抵（多对1 几张合用一行的都算），那几张不缺也不抵别的；没有说明的不论。
// 先给金额正好相等的：付款渠道的换汇渠道就是填的那一个的在前，多对1 里的其余几张在后；都不等的，多对1 的几张才一起抵。同等时先给要问缺不缺的，再给没有自己 Reference 的流水的。needs：matchTransfers 的 missing（按先后）[{ orderNo, rule, amount }]；rows：[{ reconId,
// channelKey, currency, currencyFits, amount, amountWithFee, fxChannel, named, isPooled }]，currencyFits：这个单号的收款里有没有同币种的（linksOf）；named：填的说的是单号对得上的哪几张单
// （namedOrders 的订单号，不论缺不缺、收款渠道对不对）；isPooled：其中有没有多对1 合用一行的。
// arrived：已经到了的收款，写法同 needs，另有 flows：算作它的流水（只用两种金额）；这次刚抵上的也算到了。填好的一行是它们的重复到账的（repeatsOf），填的是谁的换汇渠道都一样：金额正好相等的缺口可以抵，
// 金额不同的不行；加上手续费就相同的，连只有发生额相等的缺口也不能抵，填的说的不是到了的那一张的除外。waiting：没有填好、还没有着落的收款，写法同 rows，认重复到账的几行时一起算（named 为空）。返回 Map(need → 流水)。
function allotFilled(needs, rows, arrived = [], waiting = []) {
  const rowsBy = byNumber(rows);
  const isMine = (row, rule) => !row.named.length || isMeant(row, rule);
  const exact = exactly(isAmount, isMine);
  const close = exactly(isGrossOnly, isMine);
  const isFirst = rows.some((row) => row.isPooled) ? (row, { rule }) => !row.named.length || isPayer(row, rule) : null;
  const received = (found) => [...arrived, ...[...found].map(([need, row]) => ({ ...need, flows: [row] }))];
  return allotRows(inTurn(needs, ({ rule }) => rule.asked, ({ rule }) => !rule.own), { ...exact, isClose: close.isExact, closeBundlesOf: close.bundlesOf, isFirst,
    rowsOf: ({ rule }) => numbersOfRule(rule).flatMap(rowsBy).filter((row) => canFill(row, rule) && isMine(row, rule)),
    bannedAfter: (found, pass) => (pass === 2 ? repeatsOf([...rows, ...waiting], received(found), (flow) => [amountWithFee(flow)], isMine) : repeatsOf([...rows, ...waiting], received(found), amountsOf)),
    isShared: (row, { rule }) => sharesRow(rule, row), isAlike: (row, { rule }) => row.currency === rule.currency, gapsOf: receiptGaps });
}
// rows 里哪些是重复到账：单号、渠道、币种对得上，金额等于到了的哪一笔、算作它的哪一行流水（加不加手续费都看），或到了的几笔的合计——同一张单的、其中同一个 Reference 的、几张单共用一个 Reference 的。
// 单号是 Reference 的几行，合起来等于的也是（spec I33）。amountsIn(流水)：rows 里的拿哪几种金额来比；isHis(流水, rule)：另外的条件。返回 Set(流水)。
function repeatsOf(rows, received, amountsIn, isHis = () => true) {
  const known = new Map(); // 单号、金额 → 到了的是哪几种规则（币种、渠道与换汇渠道都相同，这个单号又同样是或不是它的 Reference、同样是或不是多对1 的，只留一条）
  const keyOf = (no, amount) => JSON.stringify([no, amount]);
  const add = (numbers, rule, amounts) => {
    const kind = [rule.currency, rule.channels, rule.seen, rule.fxChannel];
    for (const no of numbers) for (const amount of amounts) { const key = keyOf(no, amount); if (!known.has(key)) known.set(key, new Map()); known.get(key).set(JSON.stringify([...kind, rule.references.includes(no), Boolean(rule.merged)]), rule); }
  };
  const addTotal = (list, isCommon) => { // 几笔的合计，记在它们都有的单号上
    if (list.length < 2) return;
    const total = sumAmounts(list.map(({ amount }) => amount));
    for (const { rule } of list) add(numbersOfRule(rule).filter(isCommon), rule, [total]);
  };
  for (const { rule, amount, flows = [] } of received) add(numbersOfRule(rule), rule, [amount, ...flows.flatMap(amountsOf)]);
  for (const own of Map.groupBy(received, ({ orderNo }) => orderNo).values()) {
    const lists = [own, ...Map.groupBy(own, ({ rule }) => JSON.stringify(rule.references)).values()];
    for (const list of lists) addTotal(list, (no) => list.every(({ rule }) => numbersOfRule(rule).includes(no)));
  }
  const sharing = new Map(); // Reference、币种 → 到了的各笔
  for (const item of received) for (const no of item.rule.references) pushTo(sharing, keyOf(no, item.rule.currency), item);
  for (const [key, list] of sharing) { const [shared] = JSON.parse(key); addTotal(list, (no) => no === shared); }
  // some：合起来看的几行，每一行都要对得上同一笔；sums：它们的合计。
  const isCame = (some, sums, isLinked = () => true) => amountsIn(sums).some((amount) => [...(known.get(keyOf(some[0].reconId, amount))?.values() || [])]
    .some((rule) => isLinked(rule) && some.every((row) => maybeSame(row.currency, rule.currency) && canFill(row, { ...rule, channels: rule.channels && [...rule.channels, ...(rule.seen || [])] }) && isHis(row, rule))));
  const found = new Set(rows.filter((row) => isCame([row], row)));
  for (const [key, some] of Map.groupBy(rows.filter(({ amount }) => amount !== null), (row) => keyOf(row.reconId, row.currency))) {
    const [no] = JSON.parse(key);
    if (some.length > 1 && isCame(some, sumBills(some), ({ references }) => references.includes(no))) for (const row of some) found.add(row);
  }
  return found;
}

module.exports = {
  REPAIR_TYPE, REASON, MISSING, MISSING_LABELS, regionOfAccountName, transferColumns, repairTypeOf, repairColumns, referencePlan, buildOrder, numbersOf, numberSizes, orderNote, matchTransfers, numbersOfRule, isPayer, namedOrders, allotKept, allotFilled
};
