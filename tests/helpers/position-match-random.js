'use strict';

// 平盘对账数据匹配·随机造归笔与配对的输入（只给测试用），并统计走到过哪些情形。
// 数据很小，但金额只有几种、日期挤在 7/8/14/15 天的边上，各种情形撞得很密。渠道、单号、金额均为虚构；同一个种子结果相同。
const { normalizeProfile } = require('../../src/backend/position-recon/data-matching/config');
const { referenceBundle, verifyMatch } = require('./position-match-reference');

const SIDES = ['sell', 'buy'];
const MOST = 7; // 一批里平盘单、票各不超过这么多，穷举才快
const otherSide = (side) => (side === 'sell' ? 'buy' : 'sell');
const sumOf = (list) => list.reduce((sum, value) => sum + value, 0);
// 造的时候金额一律按分：money = [币种, 分]。
const amountOf = (cents) => String(cents / 100);
const centsOf = (amt) => Math.round(Number(amt) * 100);
const moneyOf = ([cur, cents]) => ({ cur, amt: cents === null ? null : amountOf(cents) });
const sameMoney = (a, b) => a[0] === b[0] && a[1] === b[1];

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

// 造流水与网关单：BizId、单号不随造的先后排。extra 是手续费，money 是含费的。
function factory({ chance, pick, int }) {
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
  const gateway = (kind, sell, buy, no = `${pick(['A', 'B', 'C'])}${100 + int(900)}-${gateways.length}`) => {
    const made = { key: `${kind}:${no}#${gateways.length}`, kind, no, transfer: kind === 'transfer', sell: sell && moneyOf(sell), buy: buy && moneyOf(buy) };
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
  const gateways = [];
  for (let index = 0, count = pick([1, 1, 1, 2, 2, 2, 3, 3, 4]); index < count; index += 1) {
    const money = (side) => (chance(missing / 2) ? null : [chance(0.04) ? 'GBP' : curs[side], chance(missing / 2) ? null : pick(amounts[side])]);
    gateways.push(make.gateway(kind, money('sell'), money('buy'), index && chance(0.05) ? gateways[index - 1].no : undefined));
  }
  // 有一正一负抵掉的：合计等于一行流水，其中一张也等于它。
  if (chance(0.05)) {
    for (const [side, cents] of used.flatMap((at) => [[at, 5000], [at, -5000]])) {
      const money = { sell: [curs.sell, 10000], buy: [curs.buy, 10000], [side]: [curs[side], cents] };
      gateways.push(make.gateway(kind, money.sell, money.buy));
    }
  }
  let mode = '';
  for (const side of used) {
    const own = (gateway) => (gateway[side]?.amt ? centsOf(gateway[side].amt) : pick(amounts[side]));
    const style = pick(['plain', 'plain', 'plain', 'inside', 'outside', 'mixed']); // 手续费含在网关单的金额里、不含，还是有的含有的不含
    const flow = (cents, facing) => {
      const outside = style === 'outside' || (style === 'mixed' && chance(0.5));
      const extra = style === 'plain' ? 0 : pick([100, 100, 200, -100]);
      const made = make.row(side, [chance(0.03) ? 'GBP' : curs[side], outside ? cents + extra : cents], facing.map((gateway) => gateway.key), { extra });
      if (chance(0.03)) Object.assign(made, { fee: '', bad: 'bad-fee' }); else if (chance(0.04)) made.bad = pick(['bad-prior', 'bad-merged']);
      if (chance(0.1) && Number(made.fee) > 60) splitRow(make, made, pick([[2000], [2000, 3000]]), chance(0.2) ? { channelKey: 'BANK-C' } : {});
    };
    const andOthers = (gateway) => (chance(0.3) ? [gateway, ...some(gateways.filter((item) => item !== gateway), 1 + int(2))] : [gateway]);
    const modes = ['each', 'each', 'each', 'extra', 'extra', 'sum', 'sum', 'sum', 'split', 'split', 'free', 'free', 'free', 'one'];
    if (!mode || chance(0.5)) mode = pick(kind === 'transfer' ? modes : [...modes, 'one', 'one', 'one']);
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
function randomBundleInput(seed) {
  const r = randomizer(seed);
  const make = factory(r);
  for (let left = r.pick([1, 1, 2, 3]); left; left -= 1) if (r.chance(0.2)) addLoose(r, make); else addCluster(r, make);
  // 只传有流水对着的网关单。
  return { rows: r.shuffle(make.rows), orders: r.shuffle(make.gateways.filter((gateway) => make.rows.some((row) => row.orders.includes(gateway.key)))) };
}

// —— 配对的输入 ——

const OFFSETS = [0, 0, 0, 0, 0, 1, 2, 5, 7, 7, 8, 8, 14, 15, 21, -1, -2, -5, -7, -7, -8, -8, -14, -15];
// 一批怎么造（各取其中一个）。moods 主要靠什么配；palettes 用到哪几组四个值（shapes 的下标）；lineups 有哪几种票；mainly 只有一边有流水的票多半是哪一边，几张票才抢同几张平盘单；
// orders、tickets 各几张；平盘单从第 100 天起隔 step 天一张，另加 spreads 以内的随机天数；offsets 流水比平盘单晚几天，集中在 0、7、8、14、15 天的边上；
// front 照着第一张平盘单造的机会，这些流水另用 ahead 里的天数；twin 与前一张平盘单同一个订单号的机会；held 被以前的批次占着的机会；
// alts 一笔有几行可选；several 只有一行的改成合并的两行的机会；far 对着网关单的流水超出日期范围的机会。
const USUAL = {
  moods: ['date', 'date', 'date', 'date', 'rule', 'rule', 'rule', 'origin', 'origin', 'mixed'],
  curs: [['USD', 'HKD', 'EUR'], ['USD', 'CNY', 'HKD'], ['CNY', 'USD', 'EUR']],
  palettes: [[0], [0, 0, 0, 0, 1], [0, 0, 1, 1, 2], [0, 1, 2], [0, 2, 2], [0, 0, 3, 3, 1], [0, 0, 1, 4, 5], [4, 5, 4, 5, 1], [0, 0, 4, 4], [0, 1, 2, 3, 4, 5]],
  lineups: [['transfer'], ['gateway'], ['loose'], ['block'], ['transfer', 'direct'], ['loose', 'loose', 'gateway'], ['choices', 'choices', 'gateway', 'loose'],
    ['block', 'block', 'transfer', 'loose'], ['transfer', 'gateway', 'loose', 'direct'], ['transfer', 'gateway', 'loose', 'loose', 'choices', 'direct', 'block']],
  mainly: ['sell', 'buy', ''], orders: [1, 2, 3, 3, 4, 4, 5, 5, 6, MOST], tickets: [1, 2, 3, 4, 5, 6, MOST, MOST], step: 0, spreads: [1, 1, 6, 12, 12, 30],
  offsets: OFFSETS, ahead: OFFSETS, front: 0, twin: 0.15, held: 0.07, alts: [1, 1, 1, 1, 2, 2, 3], several: 0.35, far: 0
};
// 一半的输入专门造一种。sparse：平盘单隔几天一张、范围收窄、只有卖出相同，好几张票只够得着同一张，票够数也未必每张都配得上；
// raw：四个值、日期都一样，只有 CNY、CNH 的写法不同；rows：几行一笔的多，靠原主对账ID 配；block：多对1；choices：分不出是哪张网关单；
// late：有网关单的多半超出日期范围，没有网关单的在范围内，看留不留着。
const SPECIAL = {
  sparse: { moods: ['date'], palettes: [[0, 1, 2]], lineups: [['loose'], ['loose'], ['gateway', 'transfer']], mainly: ['sell'], orders: [2, 3, 3, 4], tickets: [3, 4, 5, 6], step: 4, spreads: [1],
    offsets: [-7, -5, -1, -1, 0, 1, 2, 5], front: 0.6, ahead: [-7, -6, -5, 1], alts: [1], several: 0.1 },
  raw: { moods: ['date'], curs: [['CNY', 'USD', 'EUR']], palettes: [[0]], lineups: [['loose'], ['gateway', 'direct', 'loose']], mainly: ['sell'], orders: [1, 2, 3], tickets: [3, 4, 5],
    spreads: [1], offsets: [0, 0, 0, 0, 1, -1], ahead: [0, 0, 0, 0, 1, -1], several: 0.7 },
  rows: { moods: ['origin', 'origin', 'mixed'], lineups: [['transfer', 'gateway', 'loose', 'direct', 'direct']], several: 0.8 },
  block: { palettes: [[4, 5, 4, 5, 1], [4, 4, 5], [0, 0, 1, 4, 5], [0, 0, 1]], lineups: [['block'], ['block', 'block', 'loose', 'gateway', 'transfer'], ['block', 'loose']], held: 0.12 },
  choices: { moods: ['rule', 'origin'], palettes: [[0, 1, 2], [0, 0, 1], [0, 3, 3]], lineups: [['choices', 'choices', 'loose', 'gateway'], ['choices', 'transfer']], twin: 0.35 },
  late: { moods: ['date', 'date', 'rule', 'rule', 'origin'], palettes: [[0], [0, 0, 1], [4, 5, 4], [4, 4, 0]], lineups: [['block', 'loose', 'loose'], ['transfer', 'loose', 'loose'], ['transfer', 'block', 'gateway', 'loose', 'loose']],
    orders: [1, 2, 2, 3, 4], tickets: [3, 4, 5, 6], spreads: [1, 1, 6], offsets: [0, 0, 1, 2, 5, 7, -1, -2, 8], alts: [1, 1, 1, 2], several: 0.15, held: 0.03, far: 0.6 }
};
const FOCUS = ['', '', '', '', '', '', '', 'sparse', 'sparse', 'raw', 'rows', 'block', 'block', 'choices', 'late', 'late'];
// 流水有原主对账ID、有字段规则指到的机会。
const FILLED = { date: { mainId: 0.08, rule: 0.04 }, rule: { mainId: 0.08, rule: 0.8 }, origin: { mainId: 0.85, rule: 0.04 }, mixed: { mainId: 0.5, rule: 0.5 } };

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
    const twin = index && chance(plan.twin) ? orders[index - 1] : null;
    const no = twin ? twin.no : `P${100 + index}`;
    const shape = pick(palette);
    const side = (money) => ({ raw: money[0] === 'CNY' ? pick(['CNY', 'CNH']) : money[0], ...moneyOf(money) });
    orders.push({ id: 10 + index * 2, no, sell: side(shape.sell), buy: side(shape.buy), days, need: { sell: true, buy: !onlySell }, holder: { sell: '', buy: '' },
      mainId: twin ? twin.mainId : chance(FILLED[mood].mainId < 0.5 ? 0.1 : 0.75) ? `M${index}` : '', pointed: { sell: false, buy: false },
      refs: mood === 'date' && !chance(0.1) ? [] : [...(chance(0.9) ? [`k${no}`] : []), ...(chance(0.5) ? ['shared'] : [])] });
    if (onlySell && chance(0.4)) orders[index].buy.amt = null;
  }
}

// 几种票的造法：大部分造出流水与网关单再归笔，direct 是直接造的。aims 记着每行流水是照着哪张平盘单造的。
function ticketMakers({ chance, pick, int, some }, { plan, shapes, palette, orders, tickets, blocks, aims, sideOf, shapeOf }, make) {
  const aimAt = () => (chance(plan.front) ? orders[0] : pick(orders));
  const daysNear = ({ days }, isFar = false) => {
    const [off, none] = [isFar ? pick([15, 20, 30, -15, -25]) : pick(days === orders[0].days ? plan.ahead : plan.offsets), chance(0.03)];
    const day = (base, gap) => (base === null || none || chance(0.05) ? null : base + gap);
    return { bill: day(days.settle, off), value: day(days.bill, isFar || chance(0.6) ? off : pick(plan.offsets)) };
  };
  const flow = (aim, side, money, keys = [], more = {}) => {
    const row = make.row(side, money, keys, { ...daysNear(aim, plan.far > 0 && keys.length > 0 && chance(plan.far)), mainId: '', rule: null, ...more });
    aims.set(row.id, aim);
    return row;
  };
  // 一到三行可选的；只有一行的，有时改成合并的两行，币种写法、日期未必相同。
  const flows = (aim, side, money, keys) => {
    const [reconId, count] = [`R${int(1000)}`, pick(plan.alts)];
    for (let index = 0; index < count; index += 1) {
      const row = flow(aim, side, money, keys, { reconId, channelKey: 'BANK-A' });
      if (count > 1 || !chance(plan.several)) continue;
      for (const part of splitRow(make, row, [2000])) { aims.set(part.id, aim); if (part.cur === 'CNY') part.raw = pick(['CNY', 'CNH']); if (chance(0.4)) Object.assign(part, daysNear(aim)); }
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
    transfer() { // 两边都有流水的占一半；流水有时比网关单多一点，退到第 2、3 项 keys 才对得上
      if (chance(0.5)) { oneSided(() => 'transfer', 0.125); return; }
      const aim = aimAt(); const shape = shapeOf(aim);
      const { key } = make.gateway('transfer', shape.sell, shape.buy);
      for (const side of SIDES) flows(aim, side, chance(0.3) ? nudge(shape[side]) : shape[side], [key]);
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
    block() { // 两三张单共用流水：一边或两边共用，另一边各有各的、只有一部分有，或都没有
      const kind = pick(['transfer', 'transfer', 'inbound', 'outbound']);
      const side = kind === 'inbound' ? 'buy' : kind === 'outbound' ? 'sell' : pick(SIDES); const other = otherSide(side);
      // 照着两张合计的那种平盘单造的，拆开的两张多半没有对应的平盘单，要按合计找。
      const doubled = orders.flatMap((aim) => [[4, 0], [5, 1]].filter(([at]) => SIDES.every((one) => aim[one].cur === shapes[at][one][0] && aim[one].amt === amountOf(shapes[at][one][1])))
        .map(([, second]) => [{ aim, shape: shapes[0] }, { aim, shape: shapes[second] }]));
      const whole = doubled.length > 0 && chance(0.75);
      const each = some([...orders, ...orders], pick([2, 2, 2, 3])).map((aim) => ({ aim, shape: shapeOf(aim) }));
      const members = whole ? pick(doubled) : each.filter(({ shape }) => shape[side][0] === each[0].shape[side][0]);
      const keys = members.map(({ shape }) => make.gateway(kind, shape.sell, shape.buy).key);
      const total = (at) => [members[0].shape[at][0], sumOf(members.map(({ shape }) => shape[at][1]))];
      const aim = whole || chance(0.7) ? members[0].aim : pick(orders);
      flow(aim, side, chance(0.15) ? nudge(total(side)) : total(side), keys); // 差一点的不能拆开配
      if (kind !== 'transfer') return;
      const sameCur = members.every(({ shape }) => shape[other][0] === members[0].shape[other][0]);
      const share = pick([1, 1, 1, 0.5, 0.5, 0, 0, 0, 0]);
      if (sameCur && chance(0.25)) flow(aim, other, total(other), keys);
      else members.forEach((member, index) => { if (chance(share)) flows(member.aim, other, member.shape[other], [keys[index]]); });
    }
  };
  // 归笔出来的票。
  const bundled = (build) => () => {
    const [rowsBefore, gatewaysBefore] = [make.rows.length, make.gateways.length];
    build();
    const found = referenceBundle({ rows: make.rows.slice(rowsBefore), orders: make.gateways.slice(gatewaysBefore) });
    tickets.push(...found.tickets); blocks.push(...found.blocks);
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
      units[at] = { side: at, ...moneyOf(shape[at]), alts };
    }
    const four = Object.fromEntries(SIDES.map((at) => [at, alone && at === other ? null : moneyOf(shape[at])]));
    tickets.push({ identity: gateway ? gateway.key : '', transfer: kind === 'transfer', orders: gateway ? [gateway] : [], units,
      keys: [own, ...(own.length > 1 ? [['sell'], ['buy']] : [])].map((counts) => ({ ...four, counts })), choices: [], otherCur: (alone && gateway?.[other]?.cur) || '' });
  };
  return { direct, ...Object.fromEntries(Object.entries(things).map(([name, build]) => [name, bundled(build)])) };
}

const pointedBy = (orders, refs) => orders.filter((order) => refs.some((ref) => order.refs.includes(ref)));
// 各行的原主对账ID 与字段规则：多半照着原来那张平盘单填，也有指到别张、几行不一致、只有一部分填了的。
function fillRows({ chance, pick }, { mood, orders, aims }, units) {
  const ruleFor = (aim) => {
    const refs = pick([aim.refs.slice(0, 1), aim.refs.slice(0, 1), aim.refs, ['shared'], [...pick(orders).refs, ...aim.refs], [`k${pick(orders).no}`]]);
    return { refs: refs.length ? [...new Set(refs)] : ['k-none'], single: new Set(pointedBy(orders, refs).map((order) => order.no)).size <= 1 && chance(0.6),
      lateDays: pick([14, 14, 14, 5, 0, 30]), earlyDays: pick([14, 14, 14, 5, 0, 30]) };
  };
  for (const unit of units) {
    const [hasMain, hasRule] = [chance(FILLED[mood].mainId), chance(FILLED[mood].rule)];
    for (const { rows } of unit.alts) {
      const aim = aims.get(rows[0].id);
      const [mainId, rule] = [chance(0.75) ? aim.mainId : pick([...orders.map((order) => order.mainId), 'M-else']), ruleFor(aim)];
      const odd = rows.length > 1 && chance(0.3) ? pick(rows) : null; // 几行里有一行没有原值
      for (const row of rows) {
        if (hasMain && row !== odd) row.mainId = mainId;
        if (hasRule && !chance(0.08)) row.rule = chance(0.1) ? ruleFor(aim) : rule;
      }
    }
  }
}
// 平盘单被规则指到的一边；不能自动配的一边；以前的批次占着的一边，占着的可能是这里某张调拨单的、别的网关单的，或没有网关单的。
function fillOrders({ chance, pick }, { plan, orders }, all, rows) {
  for (const order of orders) {
    for (const side of SIDES) {
      order.pointed[side] = chance(0.03) || rows.some((row) => row.side === side && row.rule && pointedBy([order], row.rule.refs).length);
      if (chance(0.04)) order.need[side] = false;
      if (!chance(plan.held)) continue;
      order.need[side] = false;
      order.holder[side] = pick(['transfer:T0', 'inbound:I0', 'inbound:I0', '', ...all.filter((ticket) => ticket.transfer).map((ticket) => ticket.identity)]);
    }
    if (chance(0.04)) { order.need = { sell: false, buy: false }; if (chance(0.5)) order.buy.amt = null; }
  }
}
// bound：调拨单的另一边以前配给了某张平盘单（那一边现在占着），或那张这次不在。
function fillBound({ chance, pick }, { orders, tickets, blocks }) {
  for (const { block, ticket, at } of [...tickets.map((ticket) => ({ ticket })), ...blocks.flatMap((block) => block.tickets.map((ticket, at) => ({ block, ticket, at })))]) {
    ticket.bound = null;
    const sides = SIDES.filter((side) => ticket.units[side] || block?.shared.some((item) => item.side === side && item.members.includes(at)));
    if (!ticket.transfer || sides.length > 1 || !chance(block ? 0.45 : 0.25)) continue;
    const [side] = sides; const other = otherSide(side); const key = ticket.keys[0][side];
    const free = orders.filter((order) => !order.holder[other] && order.need[side]);
    const same = free.filter((order) => order[side].cur === key.cur && order[side].amt === key.amt);
    const changed = same.filter((order) => order[other].amt !== ticket.keys[0][other]?.amt); // 以前对上的另一边，与网关单的金额不同
    const bound = chance(0.2) ? null : pick([chance(block ? 0.8 : 0.4) ? changed : [], chance(0.1) ? [] : same, free].find((list) => list.length) || [null]);
    if (bound) { bound.need[other] = false; bound.holder[other] = ticket.identity; }
    ticket.bound = bound ? bound.id : -1;
  }
  // 几张调拨单以前按合计配过另一边：都绑定到同一张平盘单，那一边由它们几张一起占着。
  for (const { tickets: inside, shared, total } of blocks) {
    if (!total || inside.some(({ transfer, bound }) => !transfer || bound !== null) || shared.length !== 1 || total.keys[0].counts.length !== 1 || !chance(0.35)) continue;
    const [side] = total.keys[0].counts; const other = otherSide(side); const key = total.keys[0];
    const prior = pick(orders.filter((order) => order.need[side] && !order.holder[other] && order[side].cur === key[side].cur && order[side].amt === key[side].amt));
    if (!prior) continue;
    prior.need[other] = false;
    prior.holder[other] = pick([total.identity, total.identity, total.identity, '', inside[0].identity]);
    if (key[other]) prior[other] = { ...prior[other], cur: key[other].cur, raw: key[other].cur, amt: key[other].amt };
    for (const ticket of inside) ticket.bound = prior.id;
  }
}
// 票的 id 按（最早 BillDate，最小 BizId）排；Block 的 id 是里面最小的。
function numberTickets({ tickets, blocks }) {
  const rankOf = (ticket, shared) => {
    const rows = [ticket.units.sell, ticket.units.buy, ...shared].filter(Boolean).flatMap((unit) => unit.alts.flatMap((piece) => piece.rows));
    return { ticket, bill: Math.min(...rows.map((row) => row.bill ?? 1e9)), bizId: rows.map((row) => row.bizId).sort()[0] };
  };
  const inBlocks = blocks.flatMap(({ tickets: inside, shared }) => inside.map((ticket, at) => rankOf(ticket, shared.filter((item) => item.members.includes(at)).map((item) => item.unit))));
  const ranked = [...tickets.map((ticket) => rankOf(ticket, [])), ...inBlocks].sort((a, b) => a.bill - b.bill || (a.bizId < b.bizId ? -1 : a.bizId > b.bizId ? 1 : 0));
  ranked.forEach(({ ticket }, index) => { ticket.id = 100 + index * 3; });
  for (const block of blocks) block.id = Math.min(...block.tickets.map((ticket) => ticket.id));
  for (const list of [tickets, blocks]) list.sort((a, b) => a.id - b.id);
}

function randomMatchInput(seed) {
  const r = randomizer(seed);
  const { chance, pick, int } = r;
  const focus = pick(FOCUS);
  const plan = { ...USUAL, ...SPECIAL[focus] };
  const [sellCur, buyCur, thirdCur] = pick(plan.curs);
  const cents = pick([78000, 78050]);
  // 这一批用到的几组四个值：同一组，只有卖出相同（买入金额或币种不同），只有买入相同，两张合计。
  const shapes = [[10000, buyCur, cents], [10000, buyCur, cents + 1000], [10000, thirdCur, cents], [10500, buyCur, cents], [20000, buyCur, cents * 2], [20000, buyCur, cents * 2 + 1000]]
    .map(([sell, cur, buy]) => ({ sell: [sellCur, sell], buy: [cur, buy] }));
  const palette = pick(plan.palettes).map((at) => shapes[at]);
  const onlySell = !focus && chance(0.08); // 只核对付款的渠道：买入那一边都不核对，有的没有金额
  const mainly = onlySell ? 'sell' : pick(plan.mainly); // 只有一边有流水的票多半是同一边，几张票才抢同几张平盘单
  const sideOf = () => (mainly && chance(0.85) ? mainly : pick(SIDES));
  const shapeOf = ({ sell, buy }) => (chance(0.12) || buy.amt === null ? pick(palette) : { sell: [sell.cur, centsOf(sell.amt)], buy: [buy.cur, centsOf(buy.amt)] });
  const world = { plan, mood: pick(plan.moods), shapes, palette, onlySell, sideOf, shapeOf, orders: [], tickets: [], blocks: [], aims: new Map() };
  const { orders, tickets, blocks, aims } = world;

  addOrders(r, world);
  const makers = ticketMakers(r, world, factory(r));
  const lineup = pick(plan.lineups);
  for (let left = pick(plan.tickets); left; left -= 1) {
    const name = pick(lineup);
    if (tickets.length + sumOf(blocks.map((block) => block.tickets.length)) + (name === 'block' ? 3 : 1) <= MOST) makers[name]();
  }
  const all = [...tickets, ...blocks.flatMap((block) => block.tickets)];
  const units = [...all.flatMap((ticket) => [ticket.units.sell, ticket.units.buy]).filter(Boolean), ...blocks.flatMap((block) => block.shared.map((item) => item.unit))];
  const rows = units.flatMap((unit) => unit.alts.flatMap((piece) => piece.rows));
  fillRows(r, world, units);
  fillOrders(r, world, all, rows);
  fillBound(r, world);
  numberTickets(world);

  const vetoes = [];
  for (let left = rows.length && chance(0.4) ? 1 + int(3) : 0; left; left -= 1) { const row = pick(rows); vetoes.push({ order: (chance(0.8) ? aims.get(row.id) : pick(orders)).id, row: row.id }); }
  const shadows = [];
  for (let left = chance(0.2) ? 1 + int(2) : 0; left; left -= 1) {
    const { sell, buy } = shapeOf(pick(orders));
    shadows.push({ side: pick(SIDES), sell: moneyOf(sell), buy: moneyOf(buy) });
  }
  return { profile: randomProfile(r, focus === 'sparse'), orders, tickets, blocks, shadows, vetoes };
}

// —— 走到过哪些情形 ——

const BUNDLE_CASES = ['合并账单合成一个 Piece', '改用发生额才归成', '含费金额为空，直接用发生额', '一单一笔', '一单几笔：合成一笔', '一单几笔：只认一行', '一单几笔：其余重复', '一单几笔：都不等',
  '几单一笔：整组', '几单一笔：恰好一张', '几单一笔：另一边相同取最小', '几单一笔：choices', '几单一笔：含调拨单分不出', '几单一笔：都不等',
  '几单几笔：p=n 依次取', '几单几笔：p<n 另一边相同 依次取', '几单几笔：p≤n 取不到留下', '几单几笔：p>n、n=1 只认一行', '几单几笔：p>n、n=1 没有对着的留下', '几单几笔：p>n、n>1 依次取',
  '几单几笔：p>n、n>1 取不到的重复', '几单几笔：p<n 另一边不同都留下', '几单几笔：留下的整组', '几单几笔：留下的合成一笔归给只剩的一张', '几单几笔：留下的对不上',
  'alts 含费合计不同', '没有网关单：一个一笔', '没有网关单：只认一行', 'bad：own', 'bad：whole', 'bad：choices', 'bad：free',
  '整组：有单缺金额，不成立', '整组：能拆开配', '整组：不能拆开配', '整组：有 total', '整组：没有 total', '整组：两边都有共用', '整组：有独有的一边',
  ...[3, 2, 1].map((count) => `票：两边都有流水，${count} 项 keys`), '票：另一边取网关单', '票：网关单另一边没有金额，有币种', '票：网关单另一边没有金额，没有币种',
  '票：网关单另一边没有金额，自己这边又不等', '票：choices 去掉重复或没有金额的',
  ...['gateway-mismatch', 'gateway-ambiguous', 'repeat', 'bad-fee', 'bad-prior', 'bad-merged'].map((reason) => `不能配：${reason}`)];
const MATCH_CASES = [
  ...['origin/four/block', 'origin/four/transfer', 'origin/four/sell', 'origin/four/buy', 'origin/one/sell', 'origin/one/buy'],
  ...['rule', 'date'].flatMap((step) => ['block', 'transfer', 'sell', 'buy'].map((pass) => `${step}/four/${pass}`)),
  ...SIDES.flatMap((side) => [`rule/one/${side}/single`, ...['rule', 'date'].flatMap((step) => [`${step}/one/${side}/exactOnly`, `${step}/one/${side}`])]),
  ...['four', 'one'].flatMap((stage) => [0, 1, 2, 3].map((round) => `第 ${round} 轮：${stage}`)),
  ...['need', 'pointed', 'holder', 'origin', 'piece', 'veto'].map((reason) => `挡住：${reason}`), ...['half', 'shadow', 'ticket', 'block', 'choices', 'total'].map((by) => `留着的一边：${by}`),
  '一群：另一边不止一种，够每张都配上', '一群：不够，整群不配', 'ambiguous', '调拨：范围外的一边一并算上', '调拨：没有日期的一边不算',
  '整组：拆开配上', '整组：按 total 配上', '整组：里面有 bound 的配上', '用上 bound', '用上 choices：origin', '用上 choices：rule', 'choices 落在几项，不用', ...[1, 2, 3].map((at) => `用第 ${at} 项 keys`),
  ...['four', 'one', 'block'].flatMap((stage) => ['有', '没有'].map((many) => `多候选：${stage} ${many}`)), 'gap 为 null', '配上的一笔有几行', '配上的原币种写法不同', '取消过一个，改认别的 Piece',
  ...['调拨单', '调拨单，另看币种', '其他网关单', '其他网关单，另看币种', '没有网关单'].map((kind) => `只比一边：${kind}`)];

// 收集器。note 收一份输入与结果：归笔的（有 rows）按对照实现走到的情形记；配对的用 verifyMatch 边核对边记，对不上照样抛错。
// missing 给出一次都没有走到的，只列收过的那一种；counts 给出各走到几次。
function createCoverage() {
  const kinds = { bundle: { cases: BUNDLE_CASES, counts: new Map() }, match: { cases: MATCH_CASES, counts: new Map() } };
  const used = new Set();
  return {
    note(input, result) {
      const kind = input.rows ? 'bundle' : 'match';
      const { counts } = kinds[kind];
      const on = (name) => counts.set(name, (counts.get(name) || 0) + 1);
      used.add(kind);
      if (kind === 'bundle') referenceBundle(input, on); else verifyMatch(input, result, on);
    },
    counts: (kind) => Object.fromEntries(kinds[kind].counts),
    missing: () => Object.keys(kinds).filter((kind) => !used.size || used.has(kind)).flatMap((kind) => kinds[kind].cases.filter((name) => !kinds[kind].counts.has(name)))
  };
}

module.exports = { randomizer, randomProfile, numberTickets, randomBundleInput, randomMatchInput, createCoverage };
