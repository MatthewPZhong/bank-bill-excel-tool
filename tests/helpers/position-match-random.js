'use strict';

// 平盘对账数据匹配·随机造归笔与配对的输入（只给测试用），并统计走到过哪些情形。
// 数据很小，但金额只有几种、日期挤在 7/8/14/15 天的边上，各种情形撞得很密。渠道、单号、金额均为虚构；同一个种子结果相同。
const { normalizeProfile } = require('../../src/backend/position-recon/data-matching/config');
const { referenceBundle, referenceDeal, verifyMatch } = require('./position-match-reference');

const SIDES = ['sell', 'buy'];
const MOST = 7; // 一批里平盘单、票各不超过这么多，穷举才快
const otherSide = (side) => (side === 'sell' ? 'buy' : 'sell');
const sumOf = (list) => list.reduce((sum, value) => sum + value, 0);
// 造的时候金额一律按分：money = [币种, 分]。
const amountOf = (cents) => String(cents / 100);
const centsOf = (amt) => Math.round(Number(amt) * 100);
const moneyOf = ([cur, cents]) => ({ cur, amt: cents === null ? null : amountOf(cents) });
const sameMoney = (a, b) => a[0] === b[0] && a[1] === b[1];
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const rowsOf = (unit) => unit.alts.flatMap((piece) => piece.rows);
const earliest = (rows) => Math.min(...rows.map((row) => row.bill ?? 1e9)); // 最早的 BillDate，都认不出的排最后

function randomizer(seed) { // mulberry32
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (max) => Math.floor(next() * max);
  const shuffle = (list) => {
    const copy = [...list];
    for (let at = copy.length - 1; at > 0; at -= 1) { const to = int(at + 1); [copy[at], copy[to]] = [copy[to], copy[at]]; }
    return copy;
  };
  return { chance: (share) => next() < share, pick: (list) => list[int(list.length)], int, shuffle, some: (list, count) => shuffle(list).slice(0, count) };
}

// 造流水与网关单：BizId、单号不随造的先后排。extra 是手续费，money 是含费的。odd 是网关单的单号本来就带 +、引号的机会：带 + 的像是前面两张单的单号拼起来的。
function factory({ chance, pick, int }, odd = 0.05) {
  const [rows, gateways] = [[], []];
  const row = (side, [cur, cents], keys, { extra = 0, ...more } = {}) => {
    const id = rows.length + 1;
    const made = {
      id, bizId: `B${100 + int(900)}-${id}`, side, cur, raw: cur === 'CNY' ? pick(['CNY', 'CNH']) : cur, amt: amountOf(cents - extra), fee: amountOf(cents),
      reconId: `R${int(1000)}`, channelKey: pick(['BANK-A', 'BANK-A', 'BANK-B']), merged: false, bad: '', orders: keys,
      bill: chance(0.08) ? null : 100 + int(6), value: chance(0.08) ? null : 100 + int(6), ...more
    };
    rows.push(made);
    return made;
  };
  const numberOf = () => {
    const [plain, last] = [`${pick(['A', 'B', 'C'])}${100 + int(900)}-${gateways.length}`, gateways.slice(-2).map(({ no }) => no).sort().join('+')];
    return !chance(odd) ? plain : last && chance(0.8) && !gateways.some(({ no }) => no === last) ? last : `"${plain}", "`;
  };
  // 调拨单一个单号只有一张；别的单，单号相同而内容不同的是两张。
  const gateway = (kind, sell, buy, no = numberOf()) => {
    const made = { key: kind === 'transfer' ? `transfer:${no}` : `${kind}:${no}#${gateways.length}`, kind, no, transfer: kind === 'transfer', sell: sell && moneyOf(sell), buy: buy && moneyOf(buy) };
    gateways.push(made);
    return made;
  };
  return { rows, gateways, row, gateway };
}
// 一行流水改成几行已合并的，合计不变，单号、渠道、币种都相同；later 是从第二行起另改的。
function splitRow({ rows, row }, whole, cuts, later = {}) {
  rows.splice(rows.indexOf(whole), 1);
  const { id, bizId, amt, fee, ...same } = whole;
  return [...cuts, centsOf(fee) - sumOf(cuts)].map((cents, index) => {
    const more = index ? later : { extra: centsOf(fee) - centsOf(amt) };
    return Object.assign(row(whole.side, [whole.cur, cents], whole.orders, { ...same, merged: true, bizId: `${bizId}${'xyz'[index]}`, ...more }), { id: id * 100 + index });
  });
}

// —— 归笔的输入 ——

// 一团：几张网关单，每一边几行对着它们的流水。
function addCluster({ chance, pick, int, some }, make) {
  const kind = pick(['transfer', 'transfer', 'transfer', 'transfer', 'inbound', 'inbound', 'outbound', 'outbound', 'payout']);
  const curs = pick([{ sell: 'USD', buy: 'HKD' }, { sell: 'USD', buy: 'CNY' }, { sell: 'CNY', buy: 'EUR' }]);
  const used = kind === 'transfer' ? pick([SIDES, SIDES, ['sell'], ['buy']]) : [kind === 'inbound' ? 'buy' : 'sell'];
  const sizes = () => pick([[10000], [10000, 10000, 20000], [10000, 20000, 30000], [10000, 30050, 40050]]);
  const amounts = { sell: sizes(), buy: sizes() };
  // 只有一边的网关单，自己这一边的金额常常全都一样：一行流水同时等于好几张。
  if (kind !== 'transfer' && chance(0.4)) amounts[used[0]] = [10000];
  const missing = pick([0.1, 0.1, 0.1, 0.1, 0.9]); // 网关单缺这一边或金额取不到的，偶尔整团都是
  // 有的整团另一边都取不到金额，自己这一边却都相同，只有一行对着它们。
  const isBlank = kind !== 'transfer' && missing === 0.9 && chance(0.5);
  if (isBlank) amounts[used[0]] = [10000];
  const gateways = [];
  for (let index = 0, count = pick([1, 1, 1, 2, 2, 2, 3, 3, 4]); index < count; index += 1) {
    const money = (side) => (isBlank && side === used[0] ? [curs[side], 10000] : chance(missing / 2) ? null : [chance(0.04) ? 'GBP' : curs[side], chance(missing / 2) ? null : pick(amounts[side])]);
    gateways.push(make.gateway(kind, money('sell'), money('buy'), kind !== 'transfer' && index && chance(0.05) ? gateways[index - 1].no : undefined));
  }
  // 有一正一负抵掉的：合计等于一行流水，其中一张也等于它。
  if (chance(0.05)) {
    for (const [side, cents] of used.flatMap((at) => [[at, 5000], [at, -5000]])) {
      const money = { sell: [curs.sell, 10000], buy: [curs.buy, 10000], [side]: [curs[side], cents] };
      gateways.push(make.gateway(kind, money.sell, money.buy));
    }
  }
  let mode = isBlank ? 'one' : '';
  for (const side of used) {
    const own = (gateway) => (gateway[side]?.amt ? centsOf(gateway[side].amt) : pick(amounts[side]));
    const style = pick(['plain', 'plain', 'plain', 'inside', 'outside', 'mixed']); // 手续费含在网关单的金额里、不含，还是有的含有的不含
    const flow = (cents, facing) => {
      const outside = style === 'outside' || (style === 'mixed' && chance(0.5));
      const extra = style === 'plain' ? 0 : pick([100, 100, 200, -100]);
      const made = make.row(side, [chance(0.03) ? 'GBP' : curs[side], outside ? cents + extra : cents], facing.map((gateway) => gateway.key), { extra });
      if (chance(0.03)) Object.assign(made, { fee: '', bad: 'bad-fee' }); else if (chance(mode === 'one' ? 0.12 : 0.04)) made.bad = pick(['bad-prior', 'bad-merged']);
      if (chance(0.1) && Number(made.fee) > 60) splitRow(make, made, pick([[2000], [2000, 3000]]), chance(0.2) ? { channelKey: 'BANK-C' } : {});
    };
    const andOthers = (gateway) => (chance(0.3) ? [gateway, ...some(gateways.filter((item) => item !== gateway), 1 + int(2))] : [gateway]);
    const modes = ['each', 'each', 'each', 'extra', 'extra', 'sum', 'sum', 'sum', 'split', 'split', 'free', 'free', 'free', 'one'];
    if (!mode || chance(0.5)) mode = pick(kind === 'transfer' ? modes : [...modes, 'one', 'one', 'one', 'one']);
    if (mode === 'each' || mode === 'extra') { // 一张单一行；extra 另有一两行多出来的
      const tight = chance(0.4); // 流水都对着全部的单
      for (const gateway of gateways) if (!chance(0.12)) flow(own(gateway) + (chance(0.06) ? 700 : 0), tight ? gateways : andOthers(gateway));
      for (let left = mode === 'extra' ? 1 + int(2) : 0; left; left -= 1) { const gateway = pick(gateways); flow(own(gateway), tight ? gateways : andOthers(gateway)); }
    } else if (mode === 'sum') { // 一行抵全部的单，或两行合起来抵
      const total = sumOf(gateways.map(own));
      const first = total > 20000 && chance(0.4) ? pick([5000, 10000]) : 0;
      flow(total - first, gateways);
      if (first) flow(first, chance(0.5) ? gateways : some(gateways, 1));
    } else if (mode === 'split') { // 几行合起来抵其中一张
      const chosen = pick(gateways);
      const cuts = pick([[5000], [2500, 2500], [10000]]);
      for (const part of [...cuts, own(chosen) - sumOf(cuts)].filter((cents) => cents > 0)) flow(part, andOthers(chosen));
      for (const gateway of gateways) if (gateway !== chosen && chance(0.6)) flow(own(gateway), andOthers(gateway));
    } else if (mode === 'one') flow(own(pick(gateways)) + (chance(0.15) ? 700 : 0), gateways); // 只有一行，对着全部的单
    else for (let left = 1 + int(4); left; left -= 1) flow(pick(amounts[side]) + (chance(0.1) ? 700 : 0), some(gateways, 1 + int(gateways.length)));
    if (chance(0.06)) flow(0, some(gateways, 1 + int(gateways.length))); // 发生额与手续费抵掉的一行
  }
}
// 没有网关单的一团：单号、渠道、币种、发生额多半相同，手续费有时不同。
function addLoose({ chance, pick, int }, make) {
  const side = pick(SIDES);
  const reconId = chance(0.15) ? '' : 'R1';
  for (let left = 1 + int(4); left; left -= 1) {
    const extra = pick([0, 0, 0, 100, 200]);
    const made = make.row(side, ['USD', (chance(0.15) ? 20000 : 10000) + extra], [], { extra, reconId, channelKey: chance(0.1) ? 'BANK-B' : 'BANK-A' });
    if (chance(0.06)) made.bad = 'bad-prior'; else if (chance(0.04)) Object.assign(made, { fee: '', bad: 'bad-fee' });
    if (chance(0.15) && made.fee) for (const part of splitRow(make, made, [2000])) if (chance(0.5)) part.reconId = 'R2';
  }
}
const KINDS = { inbound: 'buy', outbound: 'sell', payout: 'sell' }; // 只有一边的几种网关单，是哪一边
// 同一个金额的几张单与几行交叉对着，先到先得常常凑不齐，要换着对。random：每行多半对着两张；chain：一行连着前后两张，比单少一行，中间的单号小、中间的行后到；
// crowd：两行都只对着第一张，另一行对着全部。有时旁边另有别的金额的单与行。
function addCrossed({ chance, pick, int, some }, make) {
  const [kind, style] = [pick(['transfer', 'inbound', 'inbound', 'outbound', 'payout']), pick(['random', 'random', 'chain', 'chain', 'crowd'])];
  const side = KINDS[kind] || pick(SIDES);
  const others = chance(style === 'chain' ? 0.8 : 0.5) ? [78000] : [78000, 79000, 80000]; // 另一边都相同，或各不相同
  const gateway = (cents, letter = pick(['A', 'B', 'C'])) => {
    const money = { [side]: ['USD', cents], [otherSide(side)]: ['HKD', pick(others)] };
    return make.gateway(kind, money.sell, money.buy, `${letter}${100 + int(900)}-${make.gateways.length}`);
  };
  const extra = pick([0, 0, 100]); // 手续费不在网关单金额里的，要改用发生额比
  const flow = (cents, facing, more) => make.row(side, ['USD', cents + extra], facing.map(({ key }) => key), { extra, ...more });
  const count = pick(style === 'random' ? [2, 3, 3, 4, 4, 5] : [3, 4, 4, 5]);
  const inner = (at, last) => Math.min(at, last - at, 2); // 离两头多远
  const gateways = Array.from({ length: count }, (_item, at) => gateway(10000, style === 'chain' && chance(0.8) ? 'CBA'[inner(at, count - 1)] : undefined));
  if (style === 'chain') {
    for (let at = 0; at + 1 < count; at += 1) flow(10000, gateways.slice(at, at + 2), chance(0.8) ? { bill: 100 + inner(at, count - 2) * 2 } : {});
    for (let left = pick([0, 0, 0, 0, 1, 2, 2, 3]); left; left -= 1) flow(10000, some(gateways.slice(1, -1), 2));
  } else if (style === 'crowd') for (const facing of [[gateways[0]], [gateways[0]], gateways]) flow(10000, facing);
  else for (let left = Math.max(2, count + pick([-1, 0, 0, 0, 1, 1])); left; left -= 1) flow(10000, some(gateways, pick([1, 2, 2, 2, 2, 3])));
  if (!chance(0.5)) return;
  const more = pick([[20000], [20000, 30000]]).map((cents) => gateway(cents));
  for (const item of more) flow(pick([10000, 20000, 20000, 30000]), [item, ...some(gateways, pick([0, 1, 1]))]);
  if (chance(0.5)) flow(pick([10000, 20000, 50000]), more);
}
// 一行把几摊连在一起：它对上自己那张单以后，剩下的分成几摊，各摊自己看。sums：几行合起来抵这一摊的单，几摊的金额凑得上，却没有对着；
// each：一行抵一张，多一行或少一行，几摊常常是同一个金额，却不相连。
function addParts({ chance, pick, int, some }, make) {
  const [kind, style] = [pick(['transfer', 'inbound', 'outbound']), pick(['sums', 'sums', 'each'])];
  const side = KINDS[kind] || pick(SIDES);
  const gateway = (cents) => { const money = { [side]: ['USD', cents], [otherSide(side)]: ['HKD', chance(0.8) ? cents * 7.8 : 80000] }; return make.gateway(kind, money.sell, money.buy); };
  const flow = (cents, facing) => make.row(side, ['USD', cents], facing.map(({ key }) => key));
  const hub = gateway(40000);
  const links = [];
  for (let left = pick([2, 2, 3]); left; left -= 1) {
    const orders = pick(style === 'each' ? [[10000], [10000], [10000, 10000]] : [[10000], [20000], [10000, 20000], [10000, 10000], [20000, 20000]]).map(gateway);
    const cuts = orders.length === 1 || chance(0.3) ? [5000] : [];
    const total = sumOf(orders.map((order) => centsOf(order[side].amt))) + (chance(0.35) ? pick([10000, -10000, 700]) : 0);
    const amounts = style === 'each' ? Array.from({ length: Math.max(1, orders.length + pick([-1, 0, 0, 1, 1])) }, () => 10000) : [...cuts, total - sumOf(cuts)].filter((cents) => cents > 0);
    amounts.forEach((cents, index) => flow(cents, index ? some(orders, 1 + int(orders.length)) : orders));
    links.push(orders[0]);
  }
  flow(40000, [hub, ...links]);
  if (chance(0.3)) flow(pick([40000, 5000]), [hub]);
}
// 一笔有几行发生额相同、手续费不同的：一张单的一边或两边都是；几张调拨单共用一行付款（收款）的，各自的另一边也是。
function addFees({ chance, pick }, make) {
  const kind = pick(['transfer', 'transfer', 'transfer', 'inbound', 'outbound']);
  const money = (side, times) => (side === 'sell' ? ['USD', 10000 * times] : ['HKD', 78000 * times]);
  const gateways = Array.from({ length: kind === 'transfer' ? pick([1, 1, 1, 2, 2, 3]) : 1 }, (_item, at) => make.gateway(kind, money('sell', at + 1), money('buy', at + 1)));
  const [first, isBlank] = [gateways[0], gateways.length === 1 && chance(0.12)]; // 有的网关单两边都取不到金额，有的一边取不到
  for (const side of SIDES) if (isBlank || chance(0.06)) first[side].amt = null;
  const shared = gateways.length > 1 ? pick(SIDES) : '';
  if (shared) make.row(shared, money(shared, sumOf(gateways.map((_item, at) => at + 1))), gateways.map(({ key }) => key));
  gateways.forEach(({ key }, at) => {
    for (const side of (KINDS[kind] ? [KINDS[kind]] : SIDES).filter((one) => one !== shared && chance(0.85))) {
      const [cur, cents] = money(side, at + 1);
      const extras = isBlank ? [0] : pick([[0], [0, 100], [100, 200], [100, 200], [100, 200], [100, 200, 100], [100, 200, 300]]);
      const rows = extras.map((extra) => make.row(side, [cur, cents + extra], [key], { extra }));
      if (chance(0.15)) Object.assign(pick(rows), pick([{ bad: 'bad-prior' }, { bad: 'bad-merged' }, { fee: '', bad: 'bad-fee' }]));
    }
  });
}
// 看合计的几张单与几行：手续费在不在网关单的金额里，逐行定。fee、amt 整组的含费（发生额）合计相等，一张单一行；extra 合计相等而有多出来的行，它与别的行合起来正好是另一张；
// stuck 合计相等，多出来的行却没有别的单可归；twice 合计不等，先按含费金额归出去一部分，其余的按发生额再归；later 也是，其余的正好像 extra 那样。
function addTotals({ chance, pick, some }, make) {
  const [kind, style] = [pick(['transfer', 'transfer', 'inbound', 'outbound']), pick(['fee', 'amt', 'amt', 'extra', 'stuck', 'twice', 'twice', 'twice', 'later'])];
  const side = KINDS[kind] || pick(SIDES);
  const isOut = { fee: () => false, amt: () => chance(0.6), extra: () => false, stuck: () => false, twice: () => chance(0.7), later: () => true }[style];
  const gateway = (cents) => { const money = { [side]: ['USD', cents], [otherSide(side)]: ['HKD', chance(0.7) ? 78000 : cents * 7.8] }; return make.gateway(kind, money.sell, money.buy); };
  // cents 是这一行该等于的网关金额：out 的手续费在外面，发生额才等于它；其余含费金额等于它，有没有手续费都行。
  const flow = (cents, facing, out = isOut()) => {
    const extra = out || chance(0.4) ? pick([100, 200]) : 0;
    const made = make.row(side, ['USD', out ? cents + extra : cents], [...new Set(facing)].map(({ key }) => key), { extra });
    if (chance(0.04)) Object.assign(made, pick([{ fee: '', bad: 'bad-fee' }, { bad: 'bad-prior' }]));
  };
  if (style === 'extra' || style === 'stuck' || style === 'later') { // 几行都等于第一张，多出来的那几行合起来等于第二张；stuck 有一行只对着第一张；later 另有一张按含费金额归，对着它的一行把几张连在一起
    const [first, second] = [gateway(10000), gateway(pick([10000, 15000, 20000]))];
    const rest = centsOf(second[side].amt) - 10000;
    if (rest) flow(rest, [second]);
    for (const facing of [[first, second], style === 'stuck' ? [first] : [first, second]]) flow(10000, facing);
    if (style === 'later') flow(30000, [gateway(30000), first], false);
    return;
  }
  const gateways = pick([[10000, 20000], [10000, 10000], [10000, 20000, 30000], [10000, 20000, 20000], [10000, 10000, 20000]]).map(gateway);
  const isTight = chance(0.4); // 都对着全部的单，或只经过第一张连着
  gateways.forEach((order, at) => {
    const off = style === 'twice' && at && chance(0.25) ? pick([700, -700]) : 0;
    flow(centsOf(order[side].amt) + off, isTight ? gateways : [order, gateways[0], ...some(gateways, pick([0, 0, 1]))], style === 'twice' && !at ? false : isOut());
  });
  if (style === 'twice' && chance(0.3)) flow(pick([10000, 20000, 5000]), some(gateways, 2));
}
// 同一笔有的行对着网关单、有的没有：单号、渠道、币种、发生额相同，手续费未必。one 对着的那一行归得成；lost 归不成：对着几张都不等的单，或自己不能自动配；
// merged 对着的是合并的几行，一行没有网关单的等于它们的合计；joined 对着的是没有合并的两行，合起来才等于这张单。没有网关单的也可以是合并的几行。
function addTwins({ chance, pick }, make) {
  const [kind, style] = [pick(['transfer', 'inbound', 'outbound']), pick(['one', 'one', 'lost', 'lost', 'merged', 'joined'])];
  const side = KINDS[kind] || pick(SIDES);
  const same = { reconId: `S${make.rows.length}`, channelKey: 'BANK-A' };
  const gateway = (cents) => { const money = { [side]: ['USD', cents], [otherSide(side)]: ['HKD', 78000] }; return make.gateway(kind, money.sell, money.buy).key; };
  const flow = (cents, keys, extra = pick([0, 0, 100])) => make.row(side, ['USD', cents + extra], keys, { extra, ...same });
  if (style === 'joined') { const key = gateway(10000); flow(4000, [key], 0); flow(6000, [key], 0); } else {
    const isBad = style === 'lost' && chance(0.5);
    const made = flow(10000, style === 'lost' && !isBad ? [gateway(20000), gateway(30000)] : [gateway(10000)]);
    if (isBad) made.bad = 'bad-prior';
    if (style === 'merged' || (style === 'lost' && chance(0.3))) splitRow(make, made, [4000], isBad ? { bad: '' } : {});
  }
  for (let left = pick([1, 1, 2]); left; left -= 1) {
    const made = flow(style === 'joined' ? pick([10000, 4000]) : chance(0.1) ? 20000 : 10000, []);
    if (chance(0.1)) made.channelKey = 'BANK-B'; else if (chance(0.1)) made.bad = 'bad-prior';
    if (chance(0.2)) splitRow(make, made, [2000]);
  }
}
// 一行同时等于几张单，另一边不全相同，分不出是哪张：有调拨单的不能配，没有的成为 choices，另一边都取不到金额的也不能配。手续费不在网关单金额里的，要到第二遍才看得出来；有时旁边另有一张单与它自己的一行；有时按含费金额分不出，发生额却另外等于一张。
function addRivals({ chance, pick }, make) {
  const kind = pick(['transfer', 'transfer', 'inbound', 'outbound', 'payout']);
  const side = KINDS[kind] || pick(SIDES);
  const gateway = (cents, other) => { const money = { [side]: ['USD', cents], [otherSide(side)]: other }; return make.gateway(kind, money.sell, money.buy).key; };
  const rivals = pick([[78000, 79000], [78000, 79000, 78000], [78000, 79000, 80000], [78000, null], [null, '']]).map((cents) => gateway(10000, cents === '' ? null : ['HKD', cents]));
  const [extra, isInside] = [pick([0, 100, 100]), chance(0.25)];
  const made = isInside ? make.row(side, ['USD', 10000], [...rivals, gateway(9900, ['HKD', 78000])], { extra: 100 }) : make.row(side, ['USD', 10000 + extra], rivals, { extra });
  if (chance(0.25)) Object.assign(made, pick([{ bad: 'bad-prior' }, { bad: 'bad-merged' }, { fee: '', bad: 'bad-fee' }]));
  if (chance(0.4)) { const key = gateway(20000, ['HKD', 78000]); make.row(side, ['USD', 20000 + (chance(0.2) ? 700 : 0)], [key, pick(rivals)]); }
}
// 两边都有流水的几张调拨单，四个值都相同：一边的行常常比单少，空着哪张都行，有的单两边都空着；有的一笔由没有合并的两行合成，有的合并的两行对着的单不同，有的单与别的共用一行。
function addShort({ chance, pick, int, some }, make) {
  const kind = pick(['transfer', 'transfer', 'transfer', 'inbound', 'outbound']);
  const money = (side, cents = 0) => (side === 'sell' ? ['USD', 10000 + cents] : ['HKD', 78000 + cents]);
  const gateways = Array.from({ length: pick([2, 3, 3, 4]) }, () => make.gateway(kind, money('sell'), money('buy')));
  const extra = pick([0, 0, 100]);
  for (const side of KINDS[kind] ? [KINDS[kind]] : SIDES) {
    if (kind === 'transfer' && chance(0.15)) continue;
    const isTight = chance(0.5);
    const facing = () => some(gateways, isTight ? gateways.length : pick([1, 2, 2, 3])).map(({ key }) => key);
    if (chance(0.12)) { const [one, two] = some(gateways, 2); make.row(side, [money(side)[0], money(side)[1] * 2], [one.key, two.key]); }
    for (let left = Math.max(1, gateways.length + pick([-2, -1, -1, -1, 0, 0, 1])); left; left -= 1) {
      const [cur, cents] = money(side, extra);
      const keys = facing();
      const way = int(10);
      if (way === 0) for (const part of [cents - 4000, 4000]) make.row(side, [cur, part], keys, part === 4000 ? {} : { extra });
      else {
        const made = make.row(side, [cur, cents], keys, { extra: chance(0.92) ? extra : 0 });
        if (way === 1) splitRow(make, made, [2000], chance(0.7) ? { orders: facing() } : {});
        if (chance(0.04)) made.bad = 'bad-prior';
      }
    }
  }
}
// 几张调拨单共用一行，另一边各有好几行可选：按合计配的那一边，搭配正好 200 种的都给，再多的只给一种。
function addMixes({ pick }, make) {
  const side = pick(SIDES);
  const sizes = pick([[10, 20], [14, 15], [4, 5, 10], [6, 6, 6]]);
  const money = (at, times = 1) => (at === 'sell' ? ['USD', 10000 * times] : ['HKD', 78000 * times]);
  const gateways = sizes.map(() => make.gateway('transfer', money('sell'), money('buy')));
  make.row(side, money(side, sizes.length), gateways.map(({ key }) => key));
  sizes.forEach((size, at) => { for (let left = size; left; left -= 1) make.row(otherSide(side), money(otherSide(side)), [gateways[at].key]); });
}
function randomBundleInput(seed) {
  const r = randomizer(seed);
  const make = factory(r);
  for (let left = r.pick([1, 2, 2, 3, 4]); left; left -= 1) r.pick([addLoose, addLoose, addCluster, addCluster, addCluster, addCluster, addCluster, addCluster, addCrossed, addParts, addFees, addTotals, addTwins, addShort, addRivals])(r, make);
  if (r.chance(0.02)) addMixes(r, make);
  // 只传有流水对着的网关单。
  return { rows: r.shuffle(make.rows), orders: r.shuffle(make.gateways.filter((gateway) => make.rows.some((row) => row.orders.includes(gateway.key)))) };
}

// —— 配对的输入 ——

const OFFSETS = [0, 0, 0, 0, 0, 1, 2, 5, 7, 7, 8, 8, 14, 15, 21, -1, -2, -5, -7, -7, -8, -8, -14, -15];
// 一批怎么造。数组的各取其中一个，小数是机会。
// - moods 主要靠什么配；palettes 用到哪几组四个值（shapes 的下标），inOrder 按次序取、不随便挑；lineups 有哪几种票；mainly 只有一边有流水的票多半是哪一边，几张票才抢同几张平盘单；orders、tickets 各几张。
// - 日期：平盘单从第 100 天起隔 step 天一张，另加 spreads 以内的随机天数；offsets 流水比平盘单晚几天，集中在 0、7、8、14、15 天的边上；front 照着第一张平盘单造的，另用 ahead 里的天数；far 对着网关单的流水超出日期范围。
// - 平盘单：twin 与前一张同一个订单号，paired 多半两张两张的；held 被以前的批次占着；unfit 不能自动配。
// - 流水：twoSided 调拨单两边都有；alts 一笔有几行可选；several 只有一行的改成合并的两行；single 规则只指到一个订单号时算唯一的；veto 有人工取消过的。
// - 以前配过的：bound 调拨单的另一边以前配过，tied 多对1 里的，gone 其中那张平盘单这次不在；paid 一笔几行可选的，有的行自己以前配过。
// - 换着归：same 几张单两边都相同（这时行才可以比单少），short 比单少几行；cross 规则指的不照原值那一张。
// - 多对1：kinds 是哪种单；both 两边都共用；own 各张单自己的另一边有流水；apart 几张单照着相邻的两张平盘单（null 为随便挑，可以重复）；fills 原主对账ID 与规则怎么填（见 fillBlock），share 填的机会（null 为与别的流水一样）；odd 单号带 +、引号的机会。
const USUAL = {
  moods: ['date', 'date', 'date', 'date', 'rule', 'rule', 'rule', 'origin', 'origin', 'mixed'],
  curs: [['USD', 'HKD', 'EUR'], ['USD', 'CNY', 'HKD'], ['CNY', 'USD', 'EUR']],
  palettes: [[0], [0, 0, 0, 0, 1], [0, 0, 1, 1, 2], [0, 1, 2], [0, 2, 2], [0, 0, 3, 3, 1], [0, 0, 1, 4, 5], [4, 5, 4, 5, 1], [0, 0, 4, 4], [0, 1, 2, 3, 4, 5]],
  lineups: [['transfer'], ['gateway'], ['loose'], ['block'], ['transfer', 'direct'], ['loose', 'loose', 'gateway'], ['choices', 'choices', 'gateway', 'loose'],
    ['block', 'block', 'transfer', 'loose'], ['transfer', 'gateway', 'loose', 'direct'], ['transfer', 'gateway', 'loose', 'loose', 'choices', 'direct', 'block']],
  mainly: ['sell', 'buy', ''], inOrder: false, orders: [1, 2, 3, 3, 4, 4, 5, 5, 6, MOST], tickets: [1, 2, 3, 4, 5, 6, MOST, MOST], step: 0, spreads: [1, 1, 6, 12, 12, 30],
  offsets: OFFSETS, ahead: OFFSETS, front: 0, twin: 0.15, paired: false, held: 0.07, alts: [1, 1, 1, 1, 2, 2, 3], several: 0.35, far: 0, twoSided: 0.5, unfit: 0.04, bound: 0.25, tied: 0.45, gone: 0.2, veto: 0.4, single: 0.6,
  kinds: ['transfer', 'transfer', 'inbound', 'outbound'], both: 0.25, own: [1, 1, 1, 0.5, 0.5, 0, 0, 0, 0], apart: null, fills: ['', '', '', 'shared', 'each', 'one'], share: null, odd: 0.05, paid: 0.3, same: 0.4, short: [2, 1, 1, 1, 0, 0, -1], cross: 0
};
const WITH_OWN = { kinds: ['transfer'], both: 0.05, own: [1, 1, 1, 0.5], apart: 0.7, held: 0.02, veto: 0.1 }; // 多对1 的几张调拨单，各自的收款（付款）多半都在
// 多对1 按原主对账ID 配：平盘单两张两张是同一个订单号、同一个原值。
const NAMED = { ...WITH_OWN, moods: ['named'], unfit: 0.01, own: [1, 1, 1, 1, 0.5], apart: 0.5, paired: true, share: { mainId: 1, rule: 0 } };
// 对着网关单的流水多半超出日期范围，没有网关单的在范围内，看给前者留不留着。
const LATE = { moods: ['date', 'date', 'rule', 'rule', 'origin'], spreads: [1, 1, 6], offsets: [0, 0, 1, 2, 5, 7, -1, -2, 8], alts: [1, 1, 1, 2], several: 0.15, held: 0.03, far: 0.6 };
// 一笔有几种含费合计、多半超出日期范围，没有网关单的多半与它同一边（两张平盘单只有这一边的金额不同）。
const LATE_FEES = { ...LATE, moods: ['date', 'date', 'rule'], inOrder: true, lineups: [['fees', 'loose']], orders: [2, 2, 3], tickets: [3, 4, 5], veto: 0.6 };
// 一多半的输入专门造一种。
// - fees：一笔有几行、手续费不同，每种含费合计多半都有平盘单；mirror：两笔由几行合成，日期是同样的几个、行的先后不同，有的认不出；rows：几行一笔的多，靠原主对账ID 配。
// - block：多对1；origins：按原主对账ID 配的，各笔的原值相同、不同、只有一部分有；ladder：同上，两个原值一个只能按合计配、一个能拆开配；aimed：按规则配的，各张单都被指到，或只有一部分。
// - late、whole、lateSells、lateBuys、tied：配不上的要不要给它留着；whole 是多对1 只能按合计找一张的，lateSells、lateBuys 是一笔有几种含费合计的，tied 是几张调拨单以前配过另一边的。
// - mixes：几张调拨单按合计配给一张平盘单，另一边各有几行只认一行，原主对账ID、规则、日期各让不同的行胜出；even：同上，各行日期挤在一起，几种搭配一样好；partly：同上，只有其中一张单被规则指到；alike：另有一张调拨单，单号就是前两张的用 + 拼起来，流水在另一边。
// - again：一笔几行可选的，有的行以前配过，日期却不是最好的，或不在这一轮的范围内；led：以前配过的一行与又来的一行各靠近一张平盘单，几笔的以前那一行多半靠近同一张，抢不到的再看别的；stuck：以前配过的一行按规则指到几张、分不出，或那张要留给别的，又来的一行只指到一张。
// - choices：分不出是哪张网关单。
// - pools：几行同额的流水对着几张单，谁归给谁、空着哪张都对得上，看着平盘单定。
// - sparse：平盘单隔几天一张、范围收窄、只有卖出相同，好几张票只够得着同一张，票够数也未必每张都配得上；raw：四个值、日期都一样，只有 CNY、CNH 的写法不同。
const SPECIAL = {
  fees: { moods: ['date', 'date', 'rule', 'rule', 'origin', 'mixed'], palettes: [[0, 3], [0, 1], [0, 6], [0, 3, 1, 6], [0, 3, 2]], lineups: [['fees'], ['fees', 'fees', 'loose'], ['fees', 'gateway', 'transfer']], orders: [2, 3, 3, 4, 5], tickets: [1, 2, 3, 4],
    spreads: [1, 1, 6, 12], several: 0.15, held: 0.04, far: 0.2, bound: 0.7 },
  origins: { ...NAMED, palettes: [[0], [0], [0], [0, 1], [0, 3], [0, 0, 4]], lineups: [['block'], ['block'], ['block', 'loose'], ['block', 'transfer']], orders: [2, 4, 4, 4], tickets: [1, 1, 1, 2], alts: [1, 2, 2, 2, 3],
    fills: ['shared', 'shared', 'shared', 'each', 'each', 'mixed', 'mixed', 'cross', 'cross', 'cross'] },
  ladder: { ...NAMED, palettes: [[4, 4, 0, 0], [4, 4, 0, 0], [0, 0, 4, 4]], inOrder: true, lineups: [['block']], orders: [4], tickets: [1], own: [1], alts: [2], veto: 0, fills: ['cross'] },
  aimed: { ...WITH_OWN, moods: ['aimed'], palettes: [[0, 1], [0, 3], [0, 0, 1]], lineups: [['block', 'loose', 'loose']], orders: [2, 2, 3], tickets: [3, 4, 5, 6], spreads: [1, 1, 6], single: 0.2, fills: ['shared', 'each', 'one', 'one', 'one', 'one', 'one'], share: { mainId: 0, rule: 1 } },
  mixes: { ...WITH_OWN, moods: ['date', 'date', 'origin', 'origin', 'aimed', 'aimed'], palettes: [[4], [4, 4], [4, 4, 5]], lineups: [['block'], ['block', 'loose'], ['block', 'transfer']], both: 0, own: [1], alts: [2, 3, 3], orders: [1, 2, 2, 3], tickets: [1, 2],
    spreads: [1, 1, 6], offsets: [0, 1, 2, 5, 7, -1, -2, -5], ahead: [0, 1, 2, 5, 8, -1, -2, -5], several: 0, tied: 0.1, fills: [''], paid: 0.7 },
  even: { ...WITH_OWN, moods: ['date', 'date', 'origin'], palettes: [[4], [4, 4]], lineups: [['block']], both: 0, own: [1], alts: [3], orders: [1, 1, 2], tickets: [1], spreads: [1], offsets: [1, 2, 2, 2], ahead: [1, 2, 2, 2], several: 0, tied: 0, held: 0, unfit: 0, veto: 0, fills: [''], paid: 0 },
  partly: { ...WITH_OWN, moods: ['aimed'], palettes: [[4], [4, 4, 5]], lineups: [['block'], ['block', 'loose']], both: 0, own: [0.5], alts: [1, 2], orders: [1, 1, 2], tickets: [1, 2], spreads: [1, 6], tied: 0, fills: ['one', 'one', 'spare'], share: { mainId: 0, rule: 1 } },
  alike: { moods: ['date'], palettes: [[4], [4, 5]], lineups: [['alike'], ['alike', 'loose']], alts: [1], orders: [1, 1, 2], tickets: [1, 2], spreads: [1], offsets: [0, 1, 5], ahead: [0, 1, 5], held: 0, tied: 0, bound: 0 },
  again: { ...WITH_OWN, moods: ['date', 'date', 'rule', 'rule', 'origin', 'origin', 'mixed'], palettes: [[0], [0, 0, 1], [0, 1], [4], [4, 4, 5]], lineups: [['gateway', 'transfer', 'loose'], ['transfer', 'gateway'], ['loose'], ['block'], ['block', 'loose']], orders: [1, 2, 2, 3], tickets: [1, 2, 2, 3], alts: [2, 2, 3],
    spreads: [1, 6, 12], offsets: [0, 1, 2, 5, 7, 8, 14, 15, -1, -2, -7, -8, -15], ahead: [0, 1, 5, 7, 8, 15, -1, -5, -8], several: 0.4, tied: 0.1, paid: 0.85 },
  led: { ...WITH_OWN, moods: ['date', 'date', 'date', 'rule', 'origin'], palettes: [[0]], lineups: [['led'], ['led', 'loose']], orders: [2, 2, 2, 3], tickets: [1, 1, 2], step: 12, spreads: [1, 3], twin: 0, held: 0, unfit: 0, tied: 0, bound: 0, paid: 0, fills: [''] },
  stuck: { moods: ['stuck'], palettes: [[0, 1], [0, 3]], inOrder: true, lineups: [['stuck'], ['stuck', 'loose'], ['stuck', 'transfer']], orders: [2, 2, 3, 4], tickets: [1, 2, 3], spreads: [1, 6], offsets: [0, 1, 2, 5, 8, -1, -5], ahead: [0, 1, 2, 5, 8, -1, -5], twin: 0.1, held: 0.02, unfit: 0.01, far: 0.6, bound: 0, paid: 0, veto: 0.1 },
  mirror: { moods: ['origin', 'origin', 'mixed', 'date'], palettes: [[0], [0, 0, 1]], lineups: [['mirrored'], ['mirrored', 'loose'], ['mirrored', 'gateway']], orders: [1, 2, 3], tickets: [1, 2, 3], twin: 0.6, held: 0 },
  pools: { moods: ['origin', 'origin', 'named', 'rule', 'mixed', 'both', 'both', 'both', 'date'], palettes: [[0, 1], [0, 3], [0, 0, 1], [0, 1, 2], [0], [0]], inOrder: true, lineups: [['swapped'], ['swapped'], ['swapped'], ['swapped', 'loose', 'transfer']], orders: [2, 3, 4, 5, 6, MOST], tickets: [1, 1, 2, 2],
    spreads: [1, 12, 30, 30], alts: [1], several: 0.15, held: 0.03, unfit: 0.12, bound: [0.4, 0.6, 1], gone: 0.2, twoSided: 0.7, same: 0.6, short: [2, 2, 1, 1, 1, 0, -1, -2], cross: 0.5 },
  sparse: { moods: ['date'], palettes: [[0, 1, 2]], lineups: [['loose'], ['loose'], ['gateway', 'transfer']], mainly: ['sell'], orders: [2, 3, 3, 4], tickets: [3, 4, 5, 6], step: 4, spreads: [1],
    offsets: [-7, -5, -1, -1, 0, 1, 2, 5], front: 0.6, ahead: [-7, -6, -5, 1], alts: [1], several: 0.1 },
  raw: { moods: ['date'], curs: [['CNY', 'USD', 'EUR']], palettes: [[0]], lineups: [['loose'], ['gateway', 'direct', 'loose']], mainly: ['sell'], orders: [1, 2, 3], tickets: [3, 4, 5],
    spreads: [1], offsets: [0, 0, 0, 0, 1, -1], ahead: [0, 0, 0, 0, 1, -1], several: 0.7 },
  rows: { moods: ['origin', 'origin', 'mixed'], lineups: [['transfer', 'gateway', 'loose', 'direct', 'direct']], several: 0.8 },
  block: { palettes: [[4, 5, 4, 5, 1], [4, 4, 5], [0, 0, 1, 4, 5], [0, 0, 1]], lineups: [['block'], ['block', 'block', 'loose', 'gateway', 'transfer'], ['block', 'loose']], held: 0.12, gone: 0.4 },
  choices: { moods: ['rule', 'origin'], palettes: [[0, 1, 2], [0, 0, 1], [0, 3, 3]], lineups: [['choices', 'choices', 'loose', 'gateway'], ['choices', 'transfer'], ['choices', 'loose', 'loose']], tickets: [4, 5, 6, MOST], twin: 0.35 },
  late: { ...LATE, palettes: [[0], [0, 0, 1], [4, 5, 4], [4, 4, 0]], lineups: [['transfer', 'loose'], ['transfer', 'loose', 'loose'], ['transfer', 'block', 'gateway', 'loose', 'loose']], orders: [1, 2, 2, 3, 4], tickets: [3, 4, 5, 6], twoSided: 0.9, gone: 0.6 },
  whole: { ...LATE, moods: ['aimed', 'aimed', 'date'], palettes: [[4], [4, 4, 5]], lineups: [['block', 'loose']], kinds: ['transfer'], both: 0, own: [0.5, 1], alts: [1, 2], orders: [1, 1, 2, 3], tickets: [3, 4, 5], far: 0.4, tied: 0.15,
    fills: ['', 'one', 'one', 'spare', 'spare'], share: { mainId: 0, rule: 1 } },
  lateSells: { ...LATE_FEES, palettes: [[0, 3]], mainly: ['sell'] },
  lateBuys: { ...LATE_FEES, palettes: [[0, 1]], mainly: ['buy'] },
  tied: { ...LATE, moods: ['date'], palettes: [[0], [0, 0, 1], [4], [4, 4, 5]], lineups: [['block', 'loose'], ['block', 'loose', 'loose']], kinds: ['transfer'], both: 0, own: [0], orders: [2, 2, 3], tickets: [2, 3, 4, 5], far: 0.2, tied: 0.4, gone: 0.6 }
};
// 各占几份；'' 为不专门造。
const FOCUS = Object.entries({ '': 4, led: 4, stuck: 3, sparse: 2, raw: 1, rows: 2, block: 2, choices: 3, late: 2, pools: 3, whole: 3, lateSells: 2, lateBuys: 2, tied: 2, fees: 3, origins: 3, ladder: 3, aimed: 3, mirror: 1, mixes: 5, even: 4, partly: 3, alike: 2, again: 5 }).flatMap(([name, share]) => Array(share).fill(name));
// 流水有原主对账ID、有字段规则指到的机会；order 是平盘单有原主对账ID 的机会。
const FILLED = {
  date: { mainId: 0.08, rule: 0.04, order: 0.1 }, rule: { mainId: 0.08, rule: 0.8, order: 0.1 }, aimed: { mainId: 0.04, rule: 0.6, order: 0.1 },
  origin: { mainId: 0.85, rule: 0.04, order: 0.75 }, named: { mainId: 0.85, rule: 0.04, order: 1 }, mixed: { mainId: 0.5, rule: 0.5, order: 0.75 }, both: { mainId: 0.8, rule: 0.7, order: 0.9 },
  stuck: { mainId: 0, rule: 0, order: 0.1 } // 规则由造票的自己填
};

function randomProfile({ chance, pick }, narrow) {
  const base = { direction: pick(['late', narrow ? 'either' : 'late', 'early', 'either']), nearDays: pick([7, 7, 7, 7, 0, 3, 14, 20]) };
  const bothSides = (dates) => normalizeProfile({ ...base, dates: { sell: dates(), buy: dates() } }, '');
  if (narrow) return bothSides(() => ({ fuzzy: { bill: { relation: 'either', lateDays: 7, earlyDays: 7 }, value: { enabled: false } } }));
  if (chance(0.5)) return normalizeProfile(base, '');
  const days = () => pick([0, 3, 7, 14, 14, 30]);
  const orderDates = ['settle', 'settle', 'settle', 'bill', 'bill', 'trade', 'create', 'value'];
  const line = (share, relations) => ({ enabled: chance(share), orderDate: pick(orderDates), relation: pick(relations), lateDays: days(), earlyDays: days() });
  return bothSides(() => {
    const [some, many] = [chance(0.12) ? 0 : 1, chance(0.12) ? 0 : 1];
    const exact = { bill: line(some * 0.8, ['same', 'same', 'late', 'either']), value: line(some * 0.35, ['same', 'same', 'early']) };
    const fuzzy = { bill: line(many * 0.8, ['either', 'either', 'late', 'early']), value: line(many * 0.6, ['either', 'either', 'late', 'early']) };
    if (![exact.bill, exact.value, fuzzy.bill, fuzzy.value].some(({ enabled }) => enabled)) (some ? exact : fuzzy).bill.enabled = true;
    return { exact, fuzzy };
  });
}

function addOrders({ chance, pick, int }, { plan, mood, palette, onlySell, orders }) {
  const spread = pick(plan.spreads);
  for (let index = 0, count = pick(plan.orders); index < count; index += 1) {
    const settle = 100 + index * plan.step + int(spread);
    const day = (value) => (chance(0.05) ? null : value);
    const days = { settle: day(settle), bill: day(settle - pick([0, 0, 1, 2, -1, 9])), trade: day(settle - pick([0, 1, 2])), create: day(settle - pick([0, 1, 3])),
      sellValue: day(settle + pick([0, 1, 2])), buyValue: day(settle + pick([0, 1, 2, 5])) };
    // 有几张是同一个业务订单号的：原主对账ID、规则指到的也多半一起。
    const twin = index && chance(plan.paired ? [0.1, 0.9][index % 2] : plan.twin) ? orders[index - 1] : null;
    const no = twin ? twin.no : `P${100 + index}`;
    const shape = plan.inOrder ? palette[index % palette.length] : pick(palette);
    const side = (money) => ({ raw: money[0] === 'CNY' ? pick(['CNY', 'CNH']) : money[0], ...moneyOf(money) });
    orders.push({ id: 10 + index * 2, no, sell: side(shape.sell), buy: side(shape.buy), days, need: { sell: true, buy: !onlySell }, holders: { sell: [], buy: [] },
      mainId: twin ? twin.mainId : chance(FILLED[mood].order) ? `M${index}` : '', pointed: { sell: false, buy: false },
      refs: mood === 'date' && !chance(0.1) ? [] : [...(chance(0.9) ? [`k${no}`] : []), ...(chance(0.5) ? ['shared'] : [])] });
    if (onlySell && chance(0.4)) orders[index].buy.amt = null;
  }
}

// 几种票的造法：大部分造出流水与网关单再归笔，direct 是直接造的。aims 记着每行流水是照着哪张平盘单造的。
function ticketMakers({ chance, pick, int, some, shuffle }, { plan, shapes, orders, tickets, blocks, pools, aims, sideOf, shapeOf }, make) {
  const aimAt = () => (chance(plan.front) ? orders[0] : pick(orders));
  const daysNear = ({ days }, far = false) => {
    const [off, none] = [far ? pick([15, 20, 30, -15, -25]) : pick(days === orders[0].days ? plan.ahead : plan.offsets), chance(0.03)];
    const day = (base, gap) => (base === null || none || chance(0.05) ? null : base + gap);
    return { bill: day(days.settle, off), value: day(days.bill, far || chance(0.6) ? off : pick(plan.offsets)) };
  };
  const isFar = (keys) => keys.length > 0 && chance(plan.far); // 对着网关单的，有时超出日期范围
  const flow = (aim, side, money, keys = [], more = {}, far = isFar(keys)) => {
    const row = make.row(side, money, keys, { ...daysNear(aim, far), mainId: '', rule: null, paid: false, ...more });
    aims.set(row.id, [aim]);
    return row;
  };
  // 一行改成合并的几行，币种写法、日期未必相同。
  const cut = (row, cuts = [2000]) => splitRow(make, row, cuts).map((part) => {
    aims.set(part.id, aims.get(row.id));
    if (part.cur === 'CNY') part.raw = pick(['CNY', 'CNH']);
    return chance(0.4) ? Object.assign(part, daysNear(aims.get(row.id)[0])) : part;
  });
  // 一到三行可选的；只有一行的，有时改成合并的两行。
  const flows = (aim, side, money, keys) => {
    const [reconId, count] = [`R${int(1000)}`, pick(plan.alts)];
    for (let index = 0; index < count; index += 1) {
      const row = flow(aim, side, money, keys, { reconId, channelKey: 'BANK-A' });
      if (count === 1 && chance(plan.several)) cut(row);
    }
  };
  const nudge = ([cur, cents]) => [cur, cents + pick([100, 300])]; // 与网关单差一点手续费
  const lose = ([cur]) => pick([null, [cur, null], [cur, null], [cur, null], ['', null]]); // 网关单取不到金额的一边
  const oneSided = (kindOf, share) => {
    const aim = aimAt(); const shape = shapeOf(aim); const side = sideOf(); const other = otherSide(side);
    const money = { ...shape, [other]: chance(share) ? lose(shape[other]) : shape[other] };
    flows(aim, side, shape[side], [make.gateway(kindOf(side), money.sell, money.buy).key]);
  };
  const kindOf = (side) => (side === 'buy' ? 'inbound' : 'outbound');
  const things = {
    loose() { const aim = aimAt(); const side = sideOf(); flows(aim, side, shapeOf(aim)[side], []); },
    gateway() { oneSided(kindOf, 0.3); },
    transfer() { // 流水有时比网关单多一点，退到第 2、3 段 keys 才对得上；有时网关单照着另一张平盘单，几段都有平盘单
      if (!chance(plan.twoSided)) { oneSided(() => 'transfer', 0.35); return; }
      const aim = aimAt(); const shape = shapeOf(aim);
      const told = chance(0.25) ? shapeOf(pick(orders)) : shape;
      const { key } = make.gateway('transfer', told.sell, told.buy);
      for (const side of SIDES) flows(aim, side, told === shape && chance(0.4) ? nudge(shape[side]) : shape[side], [key]);
    },
    choices() { // 一行流水同时等于两三张网关单（有时是发生额等于），另一边不同，多半也各有平盘单
      const aim = aimAt(); const near = shapeOf(aim); const extra = chance(0.25) ? 100 : 0;
      const rivals = (side) => orders.map(shapeOf).filter((shape) => sameMoney(shape[side], near[side]) && !sameMoney(shape[otherSide(side)], near[otherSide(side)]));
      const side = SIDES.find((at) => rivals(at).length && chance(0.9)) || sideOf(); const other = otherSide(side);
      const keys = [near, ...some(rivals(side), 1 + int(2)), ...some(shapes, 2)].slice(0, pick([2, 3])).map((shape) => {
        const money = { [side]: [near[side][0], near[side][1] - extra], [other]: chance(0.12) ? lose(shape[other]) : shape[other] };
        return make.gateway(kindOf(side), money.sell, money.buy).key;
      });
      flow(aim, side, near[side], keys, { extra });
    },
    fees() { // 一笔有几行发生额相同、手续费不同：每种含费合计各照着一张平盘单造，网关单写的是发生额。调拨单有时两边都有流水，一边或两边是这样的
      const aim = aimAt(); const shape = shapeOf(aim);
      const side = SIDES.find((at) => orders.some((order) => order[at].cur === shape[at][0] && order[at].amt !== null && centsOf(order[at].amt) !== shape[at][1]) && chance(0.8)) || sideOf();
      const kind = pick(['', '', kindOf(side), 'transfer', 'transfer', 'transfer']);
      const used = kind === 'transfer' && chance(0.4) ? SIDES : [side];
      const varied = used.length > 1 ? pick([['sell'], ['buy'], SIDES, SIDES]) : used;
      // 这一边币种相同、金额不同的平盘单，另一边相同的在前；没有的，随便差一点。
      const kindsOf = (at) => {
        const rivals = shuffle(orders).filter((order) => order[at].cur === shape[at][0] && order[at].amt !== null).map((order) => ({ order, isNear: sameMoney([order[otherSide(at)].cur, centsOf(order[otherSide(at)].amt)], shape[otherSide(at)]) }));
        const found = new Map([[shape[at][1], aim]]);
        for (const { order } of rivals.sort((a, b) => b.isNear - a.isNear)) if (!found.has(centsOf(order[at].amt))) found.set(centsOf(order[at].amt), order);
        if (found.size < 2) found.set(shape[at][1] + 500, aim);
        const list = [...found].slice(0, pick([2, 2, 3]));
        return chance(0.3) ? [...list, pick(list)] : list; // 有时同一种有两个
      };
      // 有时手续费不在平盘单的金额里，两边都有流水的要退到只算另一边的那一段。
      const outside = used.length > 1 && varied.length === 1 && chance(0.4);
      const kinds = Object.fromEntries(varied.map((at) => [at, outside ? [100, 200].map((extra) => [shape[at][1] + extra, aim]) : kindsOf(at)]));
      const paid = (at) => Math.min(...kinds[at].map(([cents]) => cents)) - 100; // 发生额
      const other = otherSide(side);
      const own = Object.fromEntries(SIDES.map((at) => [at, kinds[at] ? [shape[at][0], paid(at)] : shape[at]]));
      if (used.length === 1 && chance(0.25)) own[other] = lose(shape[other]);
      const keys = kind ? [make.gateway(kind, own.sell, own.buy).key] : [];
      for (const at of used) {
        if (!kinds[at]) { flows(aim, at, !outside && chance(0.4) ? nudge(shape[at]) : shape[at], keys); continue; }
        const reconId = `R${int(1000)}`;
        const [several, far] = [chance(plan.several) ? int(kinds[at].length) : -1, isFar(keys)]; // 其中一个由几行合成；要晚都晚，偶尔只晚一个
        kinds[at].forEach(([cents, target], index) => {
          const row = flow(target, at, [shape[at][0], cents], keys, { extra: cents - paid(at), reconId, channelKey: 'BANK-A' }, far || chance(0.15));
          if (index === several) cut(row);
        });
      }
    },
    mirrored() { // 两笔四个值相同，各由几行合成，日期是同样的几个、行的先后不同，里面有的认不出；有时两种日期分开看相同，搭配却不同
      const aim = aimAt(); const side = sideOf(); const shape = shapeOf(aim); const known = daysNear(aim);
      const days = [known, { bill: null, value: chance(0.6) ? null : known.value }, ...(chance(0.3) ? [daysNear(aim)] : [])];
      const kind = pick(['', kindOf(side)]);
      const swapped = days.map(({ bill }, index) => ({ bill, value: days[(index + 1) % days.length].value }));
      for (const list of [days, chance(0.5) ? swapped : [...days].reverse()]) {
        const keys = kind ? [make.gateway(kind, shape.sell, shape.buy).key] : [];
        const row = flow(aim, side, shape[side], keys, { reconId: `M${make.rows.length}`, channelKey: 'BANK-A' });
        cut(row, list.length > 2 ? [2000, 3000] : [2000]).forEach((part, index) => Object.assign(part, list[index]));
      }
    },
    swapped() { // 两到四张单自己这一边都相同，几行都对着它们，谁归给谁都对得上；有时多一行，另一边也都相同的可以少几行。各行对着的不一样多，有的改成合并的两行、没有合并的两行。调拨单另一边的流水多半各归各的
      const exact = ({ sell, buy }) => ({ sell: [sell.cur, centsOf(sell.amt)], buy: [buy.cur, centsOf(buy.amt)] });
      const usable = orders.filter((order) => order.buy.amt !== null);
      const near = exact(pick(usable.length ? usable : [{ ...orders[0], buy: { cur: shapes[0].buy[0], amt: amountOf(shapes[0].buy[1]) } }]));
      const rivals = (side) => usable.filter((order) => sameMoney(exact(order)[side], near[side]));
      const side = [...SIDES].sort((a, b) => rivals(b).length - rivals(a).length)[0]; const other = otherSide(side);
      const isAlike = chance(plan.same); // 几张单两边都相同
      const kind = pick(['transfer', 'transfer', kindOf(side)]);
      const targets = isAlike ? Array.from({ length: pick([2, 3, 3, 4]) }, () => pick(rivals(side).length ? rivals(side) : orders)) : rivals(side).length > 1 ? some(rivals(side), pick([2, 2, 3])) : [pick(orders), pick(orders)];
      const members = targets.map((aim) => ({ aim, shape: usable.includes(aim) && !isAlike ? exact(aim) : near }));
      const keys = members.map(({ shape }) => make.gateway(kind, near === shape || side === 'sell' ? near.sell : shape.sell, side === 'buy' ? near.buy : shape.buy).key);
      const facing = (index) => (chance(0.75) ? keys : [keys[index], ...some(keys.filter((_key, at) => at !== index), int(2))]);
      const short = isAlike ? pick(plan.short) : pick([0, -1, -1, -2, -2]);
      const aimed = short < 0 ? [...members.keys(), ...Array.from({ length: -short }, () => int(members.length))] : some([...members.keys()], Math.max(1, members.length - short));
      const extra = pick([0, 0, 0, 100]);
      for (const index of shuffle(aimed)) {
        const more = { reconId: `S${make.rows.length}`, channelKey: 'BANK-A' };
        const [cur, cents] = near[side]; const to = facing(index);
        if (chance(0.1)) { flow(members[index].aim, side, [cur, cents - 3000], to, { extra, ...more }); flow(members[index].aim, side, [cur, 3000], to); continue; }
        const row = flow(members[index].aim, side, near[side], to, { extra: chance(0.95) ? extra : 0, ...more });
        if (chance(0.15)) cut(row);
      }
      if (kind !== 'transfer' || !chance(plan.twoSided)) return;
      const isSame = members.every(({ shape }) => sameMoney(shape[other], members[0].shape[other]));
      // 几张单都相同的，另一边的流水有时照着别的平盘单，按实际的金额去找。
      const theirs = (index) => (isAlike && chance(0.5) ? exact(pick(usable.length ? usable : [{ sell: moneyOf(near.sell), buy: moneyOf(near.buy) }]))[other] : members[index].shape[other]);
      for (const index of shuffle([...members.keys()])) if (chance(isAlike ? 0.7 : 0.9)) flow(members[index].aim, other, theirs(index), isSame && chance(isAlike ? 0.4 : 0.7) ? keys : [keys[index]], chance(0.12) ? { bill: null } : {});
    },
    led() { // 一笔里以前配过的一行与又来的一行各靠近一张平盘单，都朝着离另一张远的那一头错开；多对1 里两张单自己的几行也这样，共用的一行在中间
      const [front, back] = shuffle(orders); const shape = shapeOf(front); const side = sideOf(); const other = otherSide(side);
      const settle = ({ days }) => days.settle ?? 100;
      const near = (aim) => { const bill = settle(aim) + (settle(aim) < settle(aim === front ? back : front) ? -1 : 1) * pick([3, 3, 5, 8, 12]); return { bill, value: bill }; };
      const fill = (at, keys) => {
        const more = { reconId: `L${make.rows.length}`, channelKey: 'BANK-A' };
        const old = chance(0.8) ? front : back;
        flow(old, at, shape[at], keys, { ...more, ...near(old), paid: true });
        for (let left = pick([0, 1, 1, 1, 2]); left; left -= 1) { const aim = chance(0.8) ? back : front; flow(aim, at, shape[at], keys, { ...more, ...near(aim) }); }
      };
      const kind = pick(['', '', '', kindOf(side), 'transfer', 'block', 'block', 'block']);
      if (kind !== 'block') { for (let left = pick([2, 2, 3]); left; left -= 1) fill(side, kind ? [make.gateway(kind, shape.sell, shape.buy).key] : []); return; }
      const keys = [1, 2].map(() => make.gateway('transfer', shape.sell, shape.buy).key);
      const bill = Math.round((settle(front) + settle(back)) / 2);
      aims.set(flow(front, side, [shape[side][0], shape[side][1] * 2], keys, { bill, value: bill }).id, [front, back]);
      for (const key of keys) fill(other, [key]);
    },
    stuck() { // 一笔几行、没有网关单：以前配过的一行按规则指到前两张（只有这一边相同），或只指到一张；又来的几行多半只指到一张
      const [front, back] = orders; const side = SIDES.find((at) => front[at].cur === back[at].cur && front[at].amt === back[at].amt) || sideOf();
      const money = [front[side].cur, centsOf(front[side].amt)]; const more = { reconId: `S${make.rows.length}`, channelKey: 'BANK-A' };
      const ruleTo = (...aims) => { const refs = [...new Set(aims.flatMap((aim) => aim.refs.slice(0, 1)))]; return { refs: refs.length ? refs : ['k-none'], single: new Set(pointedBy(orders, refs).map(({ no }) => no)).size === 1, lateDays: pick([14, 14, 5, 30]), earlyDays: pick([14, 14, 5, 30]) }; };
      const old = pick([front, back]);
      flow(old, side, money, [], { ...more, paid: chance(0.95), rule: chance(0.75) ? ruleTo(front, back) : ruleTo(old) });
      for (let left = pick([1, 1, 2]); left; left -= 1) { const aim = pick([front, front, back, pick(orders)]); flow(aim, side, money, [], { ...more, rule: chance(0.9) ? ruleTo(aim) : null }); }
    },
    alike() { // 两张调拨单按合计配给一张平盘单；另一张的单号恰好是它们拼起来的，只有另一边的流水，不能来同占这张平盘单
      const aim = aimAt(); const shape = shapeOf(aim); const side = sideOf();
      const half = (at) => [shape[at][0], shape[at][1] / 2];
      const parts = [1, 2].map(() => make.gateway('transfer', half('sell'), half('buy')));
      flow(aim, side, shape[side], parts.map(({ key }) => key));
      const { key } = make.gateway('transfer', shape.sell, shape.buy, parts.map(({ no }) => no).sort().join('+'));
      flow(aim, otherSide(side), shape[otherSide(side)], [key]);
    },
    block() { // 两三张单共用流水：一边或两边共用，另一边各有各的、只有一部分有，或都没有
      const kind = pick(plan.kinds);
      const side = kind === 'inbound' ? 'buy' : kind === 'outbound' ? 'sell' : sideOf(); const other = otherSide(side);
      // 照着两张合计的那种平盘单造的，拆开的两张多半没有对应的平盘单，要按合计找。
      const doubled = orders.flatMap((aim) => [[4, 0], [5, 1]].filter(([at]) => SIDES.every((one) => aim[one].cur === shapes[at][one][0] && aim[one].amt === amountOf(shapes[at][one][1])))
        .map(([, second]) => [{ aim, shape: shapes[0] }, { aim, shape: shapes[second] }]));
      const whole = doubled.length > 0 && chance(0.75);
      const start = int(Math.floor(orders.length / 2)) * 2;
      const chosen = chance(plan.apart) ? orders.slice(start, start + 2) : some(plan.apart === null ? [...orders, ...orders] : orders, pick([2, 2, 2, 3]));
      const each = chosen.map((aim) => ({ aim, shape: shapeOf(aim) }));
      const members = whole ? pick(doubled) : each.filter(({ shape }) => shape[side][0] === each[0].shape[side][0]);
      const keys = members.map(({ shape }) => make.gateway(kind, shape.sell, shape.buy).key);
      const total = (at) => [members[0].shape[at][0], sumOf(members.map(({ shape }) => shape[at][1]))];
      const aim = whole || chance(0.7) ? members[0].aim : pick(orders);
      // 共用的一行照着里面全部的平盘单；差一点的不能拆开配。
      const share = (at) => aims.set(flow(aim, at, at === side && chance(0.15) ? nudge(total(at)) : total(at), keys).id, [aim, ...members.map((member) => member.aim)]);
      share(side);
      if (kind !== 'transfer') return;
      const sameCur = members.every(({ shape }) => shape[other][0] === members[0].shape[other][0]);
      const own = pick(plan.own);
      if (sameCur && chance(plan.both)) share(other);
      else members.forEach((member, index) => { if (chance(own)) flows(member.aim, other, member.shape[other], [keys[index]]); });
    }
  };
  // 归笔出来的票。
  const bundled = (build) => () => {
    const [rowsBefore, gatewaysBefore] = [make.rows.length, make.gateways.length];
    build();
    const found = referenceBundle({ rows: make.rows.slice(rowsBefore), orders: make.gateways.slice(gatewaysBefore) });
    tickets.push(...found.tickets); blocks.push(...found.blocks); pools.push(...found.pools);
  };
  // 直接造的一张：几个可选的，每个一到三行；两边都有、一边有，有没有网关单都可以。
  const direct = () => {
    const aim = aimAt(); const shape = shapeOf(aim); const side = sideOf(); const other = otherSide(side);
    const kind = pick(['transfer', 'transfer', kindOf(side), '']);
    const own = kind === 'transfer' && chance(0.6) ? SIDES : [side];
    const alone = !kind || (own.length === 1 && chance(0.2)); // 只有自己这一边的金额
    const money = { ...shape, [other]: alone ? lose(shape[other]) : shape[other] };
    const gateway = kind ? make.gateway(kind, money.sell, money.buy) : null;
    const keys = gateway ? [gateway.key] : [];
    const units = { sell: null, buy: null };
    for (const at of own) {
      const alts = Array.from({ length: pick([1, 2, 2, 3]) }, () => {
        const cuts = pick([[], [], [4000], [3000, 3000]]);
        return { rows: [...cuts, shape[at][1] - sumOf(cuts)].map((cents) => flow(aim, at, [shape[at][0], cents], keys, { merged: cuts.length > 0 })) };
      });
      units[at] = { side: at, ...moneyOf(shape[at]), alts: alts.map(({ rows }) => ({ rows: rows.sort((a, b) => byText(a.bizId, b.bizId)) })).sort((a, b) => earliest(a.rows) - earliest(b.rows) || byText(a.rows[0].bizId, b.rows[0].bizId)) };
    }
    const four = Object.fromEntries(SIDES.map((at) => [at, alone && at === other ? null : moneyOf(shape[at])]));
    tickets.push({ identity: gateway ? gateway.key : '', transfer: kind === 'transfer', orders: gateway ? [gateway] : [], units,
      keys: [own, ...(own.length > 1 ? [['sell'], ['buy']] : [])].map((counts) => ({ ...four, counts })), choices: [], otherCur: (alone && gateway?.[other]?.cur) || '' });
  };
  return { direct, ...Object.fromEntries(Object.entries(things).map(([name, build]) => [name, bundled(build)])) };
}

const pointedBy = (orders, refs) => orders.filter((order) => refs.some((ref) => order.refs.includes(ref)));
// 各行的原主对账ID 与字段规则：多半照着原来那张平盘单填，也有指到别张、几行不一致、只有一部分填了的。
function fillRows(r, { plan, mood, orders, blocks, aims }, units) {
  const { chance, pick } = r;
  const ruleFor = ([aim, ...others]) => { // others：共用的一行照着的另外几张
    const refs = others.length && chance(0.6) ? others.flatMap((order) => order.refs.slice(0, 1))
      : pick([aim.refs.slice(0, 1), aim.refs.slice(0, 1), aim.refs, ['shared'], [...pick(orders).refs, ...aim.refs], [`k${pick(orders).no}`]]);
    return { refs: refs.length ? [...new Set(refs)] : ['k-none'], single: new Set(pointedBy(orders, refs).map((order) => order.no)).size <= 1 && chance(plan.single),
      lateDays: pick([14, 14, 14, 5, 0, 30]), earlyDays: pick([14, 14, 14, 5, 0, 30]) };
  };
  for (const unit of units) {
    const [hasMain, hasRule] = [chance(FILLED[mood].mainId), chance(FILLED[mood].rule)];
    const only = unit.alts.length > 1 && chance(0.4) ? pick(unit.alts) : null; // 几个可选的里只有一个填了
    for (const piece of unit.alts) {
      if (only && piece !== only) continue;
      const { rows } = piece;
      const aim = aims.get(rows[0].id);
      const [mainId, rule] = [chance(0.75) ? aim[0].mainId : pick([...orders.map((order) => order.mainId), 'M-else']), ruleFor(plan.cross && chance(plan.cross) ? [pick(orders)] : aim)];
      const odd = rows.length > 1 && chance(0.3) ? pick(rows) : null; // 几行里有一行没有原值
      for (const row of rows) {
        if (hasMain && row !== odd) row.mainId = mainId;
        if (hasRule && !chance(0.08)) row.rule = chance(0.1) ? ruleFor(aim) : rule;
      }
    }
  }
  for (const block of blocks) fillBlock(r, { orders, aims, share: plan.share || FILLED[mood] }, block, pick(plan.fills));
  // 以前的批次里配过、这次又进来的：几行可选的多半只有一行是，合并的几行里可以只有其中一行是。
  for (const { alts } of units) {
    if (!chance(alts.length > 1 ? plan.paid : 0.1)) continue;
    for (const { rows } of r.some(alts, pick([1, 1, 1, 2]))) for (const row of chance(0.5) ? rows : [pick(rows)]) row.paid = true;
  }
}
// 多对1 的另外几种填法（没有写的不动）：shared 只有共用的那一笔，规则指到里面全部的平盘单；each 只有各自的那几笔，各照各的平盘单；one 只有其中一张单自己的；spare 只有其中一张单自己几行可选的里最后那一行；
// mixed 全都写同一个原值，其中一行另写一个；cross 各自的那几笔，几行轮流写两张平盘单的原值，哪一个都可能配得成。
function fillBlock({ chance, pick, int }, { orders, aims, share }, { tickets, shared }, style) {
  const own = tickets.flatMap(({ units: { sell, buy } }) => [sell, buy]).filter(Boolean);
  if (!style || !own.length) return;
  const common = shared.map(({ unit }) => unit);
  const several = own.filter(({ alts }) => alts.length > 1);
  const filled = { shared: common, each: own, one: [pick(own)], spare: several.slice(0, 1), mixed: [...common, ...own], cross: own }[style];
  const [hasMain, hasRule, first] = [chance(share.mainId), chance(share.rule), aims.get(rowsOf(common[0])[0].id)[0]];
  for (const unit of [...common, ...own]) {
    for (const row of rowsOf(unit)) {
      const [aim, ...others] = aims.get(row.id);
      const refs = (others.length ? others : [aim]).flatMap((order) => order.refs.slice(0, 1));
      row.mainId = hasMain && filled.includes(unit) ? (style === 'mixed' ? first : aim).mainId : '';
      row.rule = hasRule && filled.includes(unit) && refs.length && (style !== 'spare' || unit.alts.at(-1).rows.includes(row)) ? { refs: [...new Set(refs)], single: refs.length === 1 && chance(0.5), lateDays: pick([14, 14, 30]), earlyDays: pick([14, 14, 5]) } : null;
    }
  }
  if (!hasMain) return;
  const named = [...new Set(orders.map((order) => order.mainId))];
  if (style === 'mixed') {
    const mainId = pick([...named, 'L-else', 'N-else']);
    for (const row of pick(pick(several.length ? several : own).alts).rows) row.mainId = mainId;
  } else if (style === 'cross') {
    const first = int(2); // 一半的机会各笔都从同一个写起
    for (const { alts } of own) { const from = chance(0.5) ? first : int(2); alts.forEach(({ rows }, at) => { for (const row of rows) row.mainId = named[(at + from) % Math.min(named.length, 2)]; }); }
  }
}
// 平盘单被规则指到的一边；不能自动配的一边；以前的批次占着的一边，占着的可能是这里某张调拨单的、别的网关单的，或没有网关单的；人工归在一起的整组，几张单一起占着。
function fillOrders({ chance, pick }, { plan, orders }, all, rows) {
  for (const order of orders) {
    for (const side of SIDES) {
      order.pointed[side] = chance(0.03) || rows.some((row) => row.side === side && row.rule && pointedBy([order], row.rule.refs).length);
      if (chance(plan.unfit)) order.need[side] = false;
      if (!chance(plan.held)) continue;
      order.need[side] = false;
      const names = ['transfer:T0', 'inbound:I0', 'inbound:I0', '', ...all.filter((ticket) => ticket.transfer).map((ticket) => ticket.identity)];
      order.holders[side] = [...new Set(Array.from({ length: chance(0.25) ? 2 : 1 }, () => pick(names)).filter(Boolean))].sort();
    }
    if (chance(plan.unfit)) { order.need = { sell: false, buy: false }; if (chance(0.5)) order.buy.amt = null; }
  }
}
// 一张票的两边合起来：只有一边有流水的取 bounds 的那一边。
const boundOf = ({ bounds, units }, sides = SIDES.filter((side) => units[side])) => (sides.length === 1 ? bounds[sides[0]] : null);
// bounds：调拨单的另一边以前配给了某张平盘单（那一边现在占着），这一边就只能配给它，或那张这次不在。只有一边有流水的多半是这一边；两边都有流水的、空票也给。
function fillBound({ chance, pick }, { plan, orders, tickets, blocks, pools }) {
  const share = pick([plan.bound].flat());
  const spares = [...new Set(pools.flatMap((pool) => pool.tickets))].filter((ticket) => !tickets.includes(ticket));
  for (const { block, ticket, at } of [...[...tickets, ...spares].map((item) => ({ ticket: item })), ...blocks.flatMap((block) => block.tickets.map((ticket, at) => ({ block, ticket, at })))]) {
    ticket.bounds = { sell: null, buy: null };
    const sides = SIDES.filter((side) => ticket.units[side] || block?.shared.some((item) => item.side === side && item.members.includes(at)));
    const bind = (side) => {
      const other = otherSide(side);
      const key = pick(ticket.keys.filter(({ counts }) => counts.includes(side)))?.[side] || ticket.orders[0][side]; // 几种含费合计的，以前对上的可能是任何一种
      const free = orders.filter((order) => !order.holders[other].length && order.need[side]);
      const same = free.filter((order) => order[side].cur === key?.cur && order[side].amt === key.amt);
      const changed = same.filter((order) => order[other].amt !== ticket.orders[0][other]?.amt); // 以前对上的另一边，与网关单的金额不同
      const bound = chance(plan.gone) ? null : pick([chance(block ? 0.8 : 0.4) ? changed : [], chance(0.1) ? [] : same, free].find((list) => list.length) || [null]);
      if (bound) { bound.need[other] = false; bound.holders[other] = chance(0.2) ? ['inbound:I0', ticket.identity] : [ticket.identity]; }
      ticket.bounds[side] = bound ? bound.id : -1;
    };
    if (ticket.transfer && chance(block ? plan.tied : share)) for (const side of sides.length === 1 && chance(0.95) ? sides : pick([['sell'], ['buy'], ['sell'], ['buy'], SIDES])) bind(side);
    ticket.bound = boundOf(ticket, sides);
  }
  // 几张调拨单以前按合计配过另一边：都绑定到同一张平盘单，那一边由它们几张一起占着。
  for (const { tickets: inside, shared, total } of blocks) {
    if (!total || inside.some(({ transfer, bound }) => !transfer || bound !== null) || shared.length !== 1 || total.keys[0].counts.length !== 1 || !chance(plan.tied * 1.5)) continue;
    const [side] = total.keys[0].counts; const other = otherSide(side); const key = total.keys[0];
    const prior = pick(orders.filter((order) => order.need[side] && !order.holders[other].length && order[side].cur === key[side].cur && order[side].amt === key[side].amt));
    if (!prior) continue;
    prior.need[other] = false;
    const each = inside.map((ticket) => ticket.identity);
    const alike = `transfer:${inside.map((ticket) => ticket.orders[0].no).sort().join('+')}`; // 另一张调拨单，单号恰好是它们拼起来的
    prior.holders[other] = pick([[total.identity], [total.identity], [total.identity], each, each, [], [each[0]], each.slice(1), [alike]]);
    if (key[other]) prior[other] = { ...prior[other], cur: key[other].cur, raw: key[other].cur, amt: key[other].amt };
    for (const ticket of inside) { ticket.bounds[side] = prior.id; ticket.bound = prior.id; }
  }
}
// 票的 id 按（最早 BillDate、最小 BizId、网关单标识）排；Block 的 id 是里面最小的。
function numberTickets({ tickets, blocks }) {
  const rankOf = (ticket, shared) => {
    const rows = [ticket.units.sell, ticket.units.buy, ...shared].filter(Boolean).flatMap(rowsOf);
    return { ticket, bill: earliest(rows), bizId: rows.map((row) => row.bizId).sort()[0] };
  };
  const inBlocks = blocks.flatMap(({ tickets: inside, shared }) => inside.map((ticket, at) => rankOf(ticket, shared.filter((item) => item.members.includes(at)).map((item) => item.unit))));
  const ranked = [...tickets.map((ticket) => rankOf(ticket, [])), ...inBlocks].sort((a, b) => a.bill - b.bill || byText(a.bizId, b.bizId) || byText(a.ticket.identity, b.ticket.identity) || byText(a.ticket.orders[0]?.key ?? '', b.ticket.orders[0]?.key ?? ''));
  ranked.forEach(({ ticket }, index) => { ticket.id = 100 + index * 3; });
  for (const block of blocks) block.id = Math.min(...block.tickets.map((ticket) => ticket.id));
  for (const list of [tickets, blocks]) list.sort((a, b) => a.id - b.id);
}

// 归好、换好、编好号的一批。isDealt 为假的专门造归法不止一种的，停在换着归以前：{ orders, tickets, pools }，给 pools.js 用。
function randomMatchInput(seed, isDealt = true) {
  const r = randomizer(seed);
  const { chance, pick, int } = r;
  const focus = isDealt ? pick(FOCUS) : 'pools';
  const plan = { ...USUAL, ...SPECIAL[focus] };
  const [sellCur, buyCur, thirdCur] = pick(plan.curs);
  const cents = pick([78000, 78050]);
  // 这一批用到的几组四个值：同一组，只有卖出相同（买入金额或币种不同），只有买入相同，两张合计，卖出、买入都与第一组不同。
  const shapes = [[10000, buyCur, cents], [10000, buyCur, cents + 1000], [10000, thirdCur, cents], [10500, buyCur, cents], [20000, buyCur, cents * 2], [20000, buyCur, cents * 2 + 1000], [10500, buyCur, cents + 1000]]
    .map(([sell, cur, buy]) => ({ sell: [sellCur, sell], buy: [cur, buy] }));
  const palette = pick(plan.palettes).map((at) => shapes[at]);
  const onlySell = !focus && chance(0.08); // 只核对付款的渠道：买入那一边都不核对，有的没有金额
  const mainly = onlySell ? 'sell' : pick(plan.mainly); // 只有一边有流水的票多半是同一边，几张票才抢同几张平盘单
  const sideOf = () => (mainly && chance(0.85) ? mainly : pick(SIDES));
  const shapeOf = ({ sell, buy }) => (chance(0.12) || buy.amt === null ? pick(palette) : { sell: [sell.cur, centsOf(sell.amt)], buy: [buy.cur, centsOf(buy.amt)] });
  const world = { plan, mood: pick(plan.moods), shapes, palette, onlySell, sideOf, shapeOf, orders: [], tickets: [], blocks: [], pools: [], aims: new Map() };
  const { orders, blocks, pools, aims } = world;

  addOrders(r, world);
  const makers = ticketMakers(r, world, factory(r, plan.odd));
  const lineup = pick(plan.lineups);
  const [most, times] = isDealt ? [MOST, pick(plan.tickets)] : [MOST * 2, pick([2, 3, 3, 4])]; // 不往下配对的不用穷举，多造几组
  for (let left = times; left; left -= 1) {
    const name = pick(lineup);
    const listed = new Set([...world.tickets, ...pools.flatMap((pool) => pool.tickets), ...blocks.flatMap((block) => block.tickets)]); // 空票换好以后也许用得上
    if (listed.size + ({ block: 3, alike: 3, led: 3, swapped: 4, mirrored: 2 }[name] || 1) <= most) makers[name]();
  }
  const all = [...world.tickets, ...blocks.flatMap((block) => block.tickets)];
  const units = [...all.flatMap((ticket) => [ticket.units.sell, ticket.units.buy]).filter(Boolean), ...blocks.flatMap((block) => block.shared.map((item) => item.unit))];
  const rows = units.flatMap(rowsOf);
  fillRows(r, world, units);
  fillOrders(r, world, all, rows);
  fillBound(r, world);
  if (!isDealt) return { orders, tickets: world.tickets, pools };
  const tickets = referenceDeal(world, orders);
  numberTickets({ tickets, blocks });

  const vetoes = [];
  for (let left = rows.length && chance(plan.veto) ? 1 + int(3) : 0; left; left -= 1) { const row = pick(rows); vetoes.push({ order: (chance(0.8) ? aims.get(row.id)[0] : pick(orders)).id, row: row.id }); }
  const shadows = [];
  for (let left = chance(0.2) ? 1 + int(2) : 0; left; left -= 1) {
    const { sell, buy } = shapeOf(pick(orders));
    shadows.push({ side: pick(SIDES), sell: moneyOf(sell), buy: moneyOf(buy) });
  }
  return { profile: randomProfile(r, focus === 'sparse'), orders, tickets, blocks, shadows, vetoes };
}

// —— 走到过哪些情形 ——

const BUNDLE_CASES = ['合并账单合成一个 Piece', '合并账单的几行对着的不同', '一单一笔', ...['按含费金额归完', '按发生额归完', '按发生额归完，有的有手续费、有的没有', '合计相等却归不完，改走两遍', '两种合计都不等，改走两遍'].map((name) => `先看整组：${name}`),
  ...['一对一，金额相等', '一对一，金额不等', '归完了', '归成了一部分', '全都对不上', '等于几张，分不出是哪张', '发生额合计相等却归不完，再归一次', '发生额合计相等，多出来的留到下一步', '按含费分不出的不再归，按发生额倒归得成'].map((name) => `第二遍：${name}`), '一单几笔：合成一笔', '一单几笔：只认一行', '一单几笔：其余重复', '一单几笔：都不等',
  '几单一笔：整组', '几单一笔：恰好一张', '几单一笔：另一边相同取最小', '几单一笔：choices', '几单一笔：含调拨单分不出', '几单一笔：都不等',
  '几单几笔：一个对一张', '几单几笔：一张有几个，只认一行', '几单几笔：多出来的与别的一起', '几单几笔：先到先得凑不成最多，换着对', '几单几笔：按整组合计归，多出来的留到下一步', '几单几笔：说不准的留下，其余照归', '几单几笔：说不准的留下，全都留下', '几单几笔：对不满而另一边相同，照归',
  '几单几笔：金额相等却没有对着，不归给它', '几单几笔：留下的整组', '几单几笔：留下的合成一笔归给只剩的一张', '几单几笔：留下的对不上', ...['整组', 'choices', '含调拨单分不出', '都不等'].map((name) => `几单几笔：只剩一个：${name}`),
  '几单几笔：对着的都归出去了', '几单几笔：留下的重新分成几组', '几单几笔：留下的不止一组合计相等', '几单几笔：留下的全部合计相等，分开看却不等',
  '没有网关单：一个一笔', '没有网关单：只认一行', '没有网关单：有网关单的是同一笔，重复', '没有网关单：同一笔有网关单的没有归成，照常', '含费合计不同：没有网关单', '含费合计不同：对着网关单',
  ...['own', 'whole', 'choices', 'free'].map((kind) => `bad：${kind}，一个不剩`), 'bad：own，去掉以后其余照用', 'bad：free，去掉以后其余照用', 'bad：去掉以后只剩一种含费合计', ...['repeat', 'gateway-mismatch', 'gateway-ambiguous'].map((reason) => `bad：没有归成（${reason}），写自己的原因`),
  '整组：有单缺金额，不成立', '整组：能拆开配', '整组：不能拆开配', '整组：有 total', '整组：没有 total', '整组：两边都有共用', '整组：有独有的一边', '整组：独有的一边有几种含费合计', '整组：total 有没到齐的一边', '整组：total 有几种搭配', '整组：搭配太多，只给一种',
  ...['归法不止一种', '含费合计不同，不换', '有空票', '有这一边空着、另一边有流水的票', '有几行合成的 Piece', '两边用同一张空票', '有一行没有对着原来那张，仍在里面', '在 Block 里的不参与'].map((name) => `换着归：${name}`),
  ...[3, 2, 1].map((count) => `票：两边都有流水，${count} 段 keys`), '票：两边都有流水，一边有几种含费合计', '票：两边都有流水，两边都有几种含费合计', '票：另一边取网关单', '票：另一边取网关单，几种含费合计',
  '票：网关单另一边没有金额，有币种', '票：网关单另一边没有金额，没有币种', '票：网关单另一边没有金额，几种含费合计', '票：网关单另一边没有金额，自己这边又不等', '票：choices 去掉重复或没有金额的', '票：choices 一项都没有',
  ...['gateway-mismatch', 'gateway-ambiguous', 'repeat', 'merged-incomplete', 'bad-fee', 'bad-prior', 'bad-merged'].map((reason) => `不能配：${reason}`)];
const POOL_CASES = ['有空票', '有几行合成的 Piece', '归给它别的票就凑不满，不归',
  ...['原值', '规则'].flatMap((kind) => [0, 1].map((fit) => `①${kind}指到的，般配 ${fit}`)), '①另一边以前就配给了它指到的那张', '①指到几张票，按乙不按甲', '①指到几张票，准的在前，不按乙', '①前面的一笔挪开', '①指到几张平盘单，记先后在前的', '①指到的平盘单已经归好一笔，不再算', '①指到了却般配 2，不归',
  '②平盘单不缺这一边的，后填', '②合不来的，后填', '②另一边已有流水或已配给了谁的，先填', '②交割日期早的，先填', '②另一边的流水先到的，先填', '②没有流水归得给的，跳过',
  '③指到过的，留到最后', '③指到过的，拿去填别的票', '③指到过的，别的不够，拿去填别的票', '③没有指到过的先填，不论先后', '④避开，归给别的', '④从后往前，把前面的让给别的', '④要避开的都避不开，先放着', '⑤其余的一笔对一张',
  ...['有指到的，般配 0', '有指到的，般配 1', '与因为同一张平盘单归好的一起', '与因为同一张平盘单归好的一起，不按般配', '准的在前，不按乙', '指到的都般配 2，当作没有指到', '日期最近的', '日期最近的不是甲里最前的', '避开另有指向的票'].map((name) => `⑥多出来的，${name}`),
  '第二遍与头一遍归得不同', '空着的一边归到了流水', '两边都空了的票，去掉', '空票归到了流水，加进来', 'bound 重定，不再绑定', 'bound 重定，绑定了'].map((name) => `换：${name}`);
// 两笔同一边同金额，各由几行合成、里面有的日期认不出的，看输入就知道：日期是同样的几个，只是行的先后不同；或两种日期分开看相同，行上的搭配不同。
const [MIRRORED, SWAPPED] = ['两笔日期相同、行的先后不同，有的行认不出', '两笔日期分开看相同、行上的搭配不同，有的行认不出'];
function twinsOf({ tickets }) {
  const pieces = tickets.flatMap(({ units }) => [units.sell, units.buy]).filter(Boolean).flatMap((unit) => unit.alts.map(({ rows }) => ({ money: [unit.side, unit.cur, unit.amt].join(), rows })))
    .filter(({ rows }) => rows.length > 1 && rows.some((row) => row.bill === null));
  const sorted = (list) => [...list].sort().join();
  const [days, bills, values] = [(row) => `${row.bill} ${row.value}`, (row) => String(row.bill), (row) => String(row.value)].map((textOf) => ({ rows }) => rows.map(textOf));
  const pairs = pieces.flatMap((a) => pieces.filter((b) => a.money === b.money && days(a).join() !== days(b).join() && sorted(bills(a)) === sorted(bills(b)) && sorted(values(a)) === sorted(values(b))).map((b) => sorted(days(a)) === sorted(days(b))));
  return [...(pairs.includes(true) ? [MIRRORED] : []), ...(pairs.includes(false) ? [SWAPPED] : [])];
}
const MATCH_CASES = [
  ...['origin/four/block', 'origin/four/transfer', 'origin/four/sell', 'origin/four/buy', 'origin/one/sell', 'origin/one/buy'],
  ...['rule', 'date'].flatMap((step) => ['block', 'transfer', 'sell', 'buy'].map((pass) => `${step}/four/${pass}`)),
  ...SIDES.flatMap((side) => [`rule/one/${side}/single`, `rule/one/${side}/single/rest`, ...['rule', 'date'].flatMap((step) => [`${step}/one/${side}/exactOnly`, `${step}/one/${side}`])]),
  ...['four', 'one'].flatMap((stage) => [0, 1, 2, 3].map((round) => `第 ${round} 轮：${stage}`)),
  ...['need', 'pointed', 'holder', 'origin', 'piece', 'paid', 'veto'].map((reason) => `挡住：${reason}`), ...['half', 'shadow', 'ticket', 'block', 'choices', 'total'].map((by) => `留着的一边：${by}`),
  '一群：另一边不止一种，够每张都配上', '一群：不够，整群不配', 'ambiguous', '调拨：范围外的一边一并算上', '调拨：没有日期的一边不算',
  '整组：拆开配上', '整组：按 total 配上', '整组：里面有 bound 的配上', '用上 bound', '用上 choices：origin', '用上 choices：rule', 'choices 落在几项，不用', ...[1, 2, 3].map((at) => `用第 ${at} 段 keys`),
  '整组：几张平盘单各对上一个原值，不配', '整组：原值有几个，配成的是最小的', '整组：原值有几个，配成的不是最小的', '整组：原值有几个，几张平盘单都对上同一个', '整组：原值有几个，不止一个配得成', '整组：原值有几个，按小的合计配上，大的还能拆开配', '整组：原值只有共用那一笔有',
  '整组：只有一部分票被指到，拆开配也不行', '整组：只有一部分票被指到，按合计找也不行', ...['origin', 'rule', 'date'].map((step) => `整组：按合计配，${step} 认的不是最前面的一种搭配`), '留着的一边：Block 按规则配，这张票自己按日期看', '不留着：Block 按规则配，没有被指到的票不留被指到的平盘单',
  '几种含费合计都有平盘单：four', '几种含费合计都有平盘单：one', '几种含费合计：配上的不是最前面的一种', '几种含费合计：两边都有', '几种含费合计：bound', '几种含费合计：origin 只认其中一部分', '几种含费合计：rule 只认其中一部分', '留着的一边：几种含费合计里的一种',
  '几种含费合计：同一种的不止一个', MIRRORED, SWAPPED, '配上的一笔有几行，有的日期认不出',
  ...['four', 'one', 'block'].flatMap((stage) => ['有', '没有'].map((many) => `多候选：${stage} ${many}`)), 'gap 为 null', '配上的一笔有几行', '配上的原币种写法不同', '取消过一个，改认别的 Piece',
  ...['origin', 'rule', 'date', '拆开配', '按合计'].map((where) => `认以前配过的那一行，不认日期更好的：${where}`), '以前配过的那一行不在这一轮，别的行在也不配',
  ...['origin', 'rule', 'date'].map((step) => `以前配过的还有别的平盘单可配，又来的一行先不配：${step}`), ...['four', 'one'].map((stage) => `以前配过的在前：再求一次才配上，${stage}`),
  '整组：以前配过的还有得配，这一轮先不配', '整组：以前配过的配不齐，都看',
  ...['调拨单', '调拨单，另看币种', '其他网关单', '其他网关单，另看币种', '没有网关单'].map((kind) => `只比一边：${kind}`)];

// 收集器。note 收一份输入与结果：归笔的（有 rows）、换着归的（有 pools，不动给的那一份）按对照实现走到的情形记；配对的用 verifyMatch 边核对边记，对不上照样抛错。
// missing 给出一次都没有走到的，只列收过的那一种；counts 给出各走到几次。
function createCoverage() {
  const kinds = { bundle: { cases: BUNDLE_CASES, counts: new Map() }, pool: { cases: POOL_CASES, counts: new Map() }, match: { cases: MATCH_CASES, counts: new Map() } };
  const used = new Set();
  return {
    note(input, result) {
      const kind = input.rows ? 'bundle' : input.pools ? 'pool' : 'match';
      const { counts } = kinds[kind];
      const on = (name) => counts.set(name, (counts.get(name) || 0) + 1);
      used.add(kind);
      if (kind === 'bundle') { referenceBundle(input, on); return; }
      if (kind === 'pool') { const { orders, ...world } = structuredClone(input); referenceDeal(world, orders, on); return; }
      verifyMatch(input, result, on);
      twinsOf(input).forEach(on);
    },
    counts: (kind) => Object.fromEntries(kinds[kind].counts),
    missing: () => Object.keys(kinds).filter((kind) => !used.size || used.has(kind)).flatMap((kind) => kinds[kind].cases.filter((name) => !kinds[kind].counts.has(name)))
  };
}

module.exports = { randomizer, randomProfile, numberTickets, randomBundleInput, randomMatchInput, createCoverage };
