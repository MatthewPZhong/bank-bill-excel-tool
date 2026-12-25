'use strict';

// 平盘资金性质校验·对照实现（只给测试用）：照 spec §4 逐条直写，不引用被测的规则文件，整份数据放内存、全表比对，只求直白，不管快慢。
// “一行流水只算一笔”用穷举：把合规的分法全部列出来。分法不同、结果也不同的那几张单记在 unsure 里，规则没说选哪一种，不拿来比。
// 金额按分取整数比，所以造的数据最多两位小数。
const D = require('../../src/backend/position-recon/fund-nature/definitions');
const { REPAIR_HEADERS } = require('../../src/backend/position-recon/definitions');

const text = (cell) => (cell === null || cell === undefined ? '' : String(typeof cell === 'object' ? cell.t : cell).trim());
const cents = (cell) => { const value = text(cell); return value === '' ? null : /^-?\d+(\.\d{1,2})?$/.test(value) ? Math.round(Number(value) * 100) : NaN; };
const currency = (value) => { const code = value.toUpperCase(); return code === 'CNH' ? 'CNY' : code; };
const squash = (value) => value.replace(/\s/g, '').toLowerCase();
const objects = (headers, rows) => rows.map((cells, index) => ({ row: index + 2, cells, ...Object.fromEntries(headers.map((header, column) => [header, text(cells[column])])) }));
const amountOf = (headers, item, header) => cents(item.cells[headers.indexOf(header)]);
const unique = (list) => [...new Set(list)];
const total = (list) => list.reduce((sum, value) => sum + value, 0);
// 按几个条件排先后，前面的条件先看，满足的在前；都一样的保持原来的先后。
const inOrder = (list, ...wishes) => list.map((item, index) => [item, wishes.map((wish) => (wish(item) ? 0 : 1)).join('') + String(index).padStart(6, '0')])
  .sort((left, right) => (left[1] < right[1] ? -1 : 1)).map(([item]) => item);

// 性质 → [普通值, 写出的换汇值, 其他认得的换汇写法, 要求的方向, 核对来源]
const NATURES = {
  in: ['FundTransfer-in', 'Fundtransfer-in&FX', ['Fundtransfer-in&FX-split'], ['C'], 'transfer'],
  out: ['FundTransfer-out', 'Fundtransfer-out&FX', ['Fundtransfer-out&FX-split'], ['D'], 'transfer'],
  inbound: ['Inbound', 'Inbound&FX', [], ['C'], 'inbound'],
  wire: ['Wire Return', 'WireReturn&FX', [], ['C'], 'inbound'],
  outbound: ['outbound', 'Outbound&FX', [], ['D'], 'outbound'],
  ach: ['Ach Return', 'AchReturn&FX', [], ['D'], 'outbound'],
  test: ['Test', 'Test&FX', [], ['D', 'D?'], 'payout'],
  others: ['Others', 'Others&FX', [], null, 'account'],
  revenue: ['Revenue Clear', 'Revenue Clear&FX', [], null, 'account'],
  treasury: ['From TREASURY FUND', 'From TREASURY FUND&FX', [], null, 'account'],
  reversal: ['Reversal', 'Reversal&FX', [], null, ''],
  buy: [null, 'FX-buy', [], null, 'self'],
  sell: [null, 'FX-sell', [], null, 'self']
};
function natureOf(fundType) {
  const key = squash(fundType);
  for (const [name, [plain, fx, more]] of Object.entries(NATURES)) {
    if (plain && squash(plain) === key) return { name, isFx: false };
    if ([fx, ...more].some((item) => squash(item) === key)) return { name, isFx: true };
  }
  return { name: '', isFx: key.includes('&fx'), strange: key.includes('&fx') };
}

// 一行流水算到哪一笔上：返回全部合规的分法（Map 笔 → 流水），needs 里排在前面的优先。
//   第一遍金额正好相等的，一行一笔；第二遍单号就是这一笔的 Reference 的，可以几笔合用一行；第三遍渠道、币种相同的，一行一笔；第四遍其余的，一行一笔。
//   一行一笔的几遍里，满足了哪几笔按先后记成 1、0 的串，取最大的：前面的先满足，也就满足得最多。后一遍不用前面用过的行。
function allotments(needs, { rowsOf, isExact, isShared, isAlike }) {
  const oneEach = (way, fits) => {
    const open = needs.filter((need) => !way.has(need));
    let best = '';
    let ways = [];
    const walk = (index, mark, taken) => {
      if (mark < best.slice(0, mark.length)) return;
      if (index === open.length) { if (mark > best) { best = mark; ways = []; } ways.push(new Map([...way, ...taken])); return; }
      for (const row of rowsOf(open[index])) {
        if (fits(row, open[index]) && ![...way.values()].includes(row) && !taken.some(([, other]) => other === row)) walk(index + 1, `${mark}1`, [...taken, [open[index], row]]);
      }
      walk(index + 1, `${mark}0`, taken);
    };
    walk(0, '', []);
    return ways;
  };
  const together = (way) => needs.filter((need) => !way.has(need)).reduce((ways, need) => {
    const rows = rowsOf(need).filter((row) => isShared(row, need) && ![...way.values()].includes(row));
    return rows.length ? ways.flatMap((item) => rows.map((row) => new Map([...item, [need, row]]))) : ways;
  }, [way]);
  return oneEach(new Map(), isExact).flatMap(together).flatMap((way) => oneEach(way, isAlike)).flatMap((way) => oneEach(way, () => true));
}
// 有共同候选行的几笔分到一起，各组互不影响。
function clusters(needs, rowsOf) {
  const groups = [];
  for (const need of needs) {
    const rows = rowsOf(need);
    const touching = groups.filter((group) => group.rows.some((row) => rows.includes(row)));
    for (const group of touching) groups.splice(groups.indexOf(group), 1);
    groups.push({ needs: [...touching.flatMap((group) => group.needs), need], rows: [...touching.flatMap((group) => group.rows), ...rows] });
  }
  return groups.map((group) => needs.filter((need) => group.needs.includes(need)));
}
// 穷举各组的分法。effect(笔, 流水)：这样分的后果；后果不止一种的，那一组交给 onTie；后果一样、分到的行可以不同的，那一笔交给 onChoice。返回其中一种分法。
function allot(needs, relation, effect, onTie, onChoice = () => {}) {
  const result = new Map();
  for (const group of clusters(needs, relation.rowsOf)) {
    const ways = allotments(group, relation);
    if (unique(ways.map((way) => JSON.stringify(group.map((need) => effect(need, way.get(need)))))).length > 1) onTie(group);
    for (const need of group) { const rows = unique(ways.map((way) => way.get(need))); if (rows.length > 1) onChoice(need, rows); }
    for (const [need, row] of ways[0]) result.set(need, row);
  }
  return result;
}

// tables 同 runTables 的参数；prior：以前的各个批次，新的在前 [[{ bizId, orderNo }]]。返回
//   flows    Map(BizId → { scope, outcome, reasons, newType, newFx, against（自定义规则的结论相反）})
//   missing  [[订单号, 情况, 金额（分）, Reference]]
//   claims   ['BizId|订单号|方向']
//   unsure   { orders: Set(订单号), flow(BizId) }：分法不止一种、结果也不同的单，和单号对得上它们的流水
//   receiptsAfter(adjusted) 人工改过之后还要找的收款 [[订单号, 情况, 金额（分）, Reference, 填好了没有]]，填没填好说不准的为 null；重新算缺（rejected）又填好的，等于没有缺过。
//                     adjusted 是 [{ bizId, action, fundType, fxChannel }]
//   settled(adjusted) 这样调整之后确认，批次里登记的归属（写法同 claims）
function referenceRun({ bank, buyer = [], transfer = [], repair = [], inbound = [], outbound = [], payout = [], mapping, assigned, mine, config = {}, accounts = [], prior = [] }) {
  const skipTypes = config.skipCheck && config.skipCheck.enabled ? config.skipCheck.types.map(squash) : [];
  const rules = config.customRules || [];

  const ownerOf = (name, region) => {
    const same = (left, right) => left.trim().toLowerCase() === right.trim().toLowerCase();
    const targets = unique(mapping.filter((row) => same(row.bank, name) && same(row.region, region)).map((row) => row.fxChannel));
    if (!targets.length) return { kind: 'unmapped', inScope: false };
    if (targets.length > 1) return { kind: 'conflict', inScope: targets.some((item) => mine.includes(item)) };
    return { kind: mine.includes(targets[0]) ? 'mine' : assigned.includes(targets[0]) ? 'other' : 'nobody', fx: targets[0], inScope: mine.includes(targets[0]) };
  };
  // —— 流水 ——
  // side：C 入、D 出、D? 判不出但 Debit 不为 0。withFee：加手续费之后的，没有手续费就是原金额，手续费认不出或加上后为负的为 null。
  const readFlow = (src) => (item) => {
    const [credit, debit, fee] = ['Credit Amount', 'Debit Amount', 'Extra Fee'].map((header) => amountOf(D.BANK_HEADERS, item, header));
    const some = (value) => value !== null && !Number.isNaN(value) && value !== 0;
    const nothing = (value) => value === null || value === 0;
    const side = some(credit) && nothing(debit) ? 'C' : some(debit) && nothing(credit) ? 'D' : some(debit) ? 'D?' : '';
    const amount = side === 'C' ? Math.abs(credit) : side === 'D' ? Math.abs(debit) : null;
    const owner = ownerOf(item.Channel, item['地区']);
    const nature = natureOf(item.FundType);
    const mineRow = src === 0 && owner.inScope;
    return { src, item, id: item.BizId, recon: item.ReconciliationId, side, amount, withFee: nothing(fee) ? amount : amount !== null && amount + fee >= 0 ? amount + fee : null, cur: currency(item.Currency),
      place: `${item.Channel}-${item['地区']}`.toLowerCase(), owner, fundType: item.FundType, nature, typeSide: { in: 'C', out: 'D' }[nature.name] || '', fx: item.fxChannel, mineRow, skip: owner.inScope && skipTypes.includes(squash(item.FundType)) };
  };
  const main = objects(D.BANK_HEADERS, bank).map(readFlow(0));
  const imported = objects(D.BANK_HEADERS, buyer).map(readFlow(1));
  const all = [...main, ...imported.filter((flow) => !main.some((other) => other.id === flow.id))];

  // —— 调拨单 ——
  const repairs = objects(REPAIR_HEADERS, repair).map((item) => ({ ...item, amount: amountOf(REPAIR_HEADERS, item, 'Amount') }));
  const typeName = (value) => ({ '1对1': 'one', '1对多': 'split', '多对1': 'merge', '多对1（轧差合并）': 'net', 0: 'one', 1: 'split', 2: 'merge', 3: 'net' }[value] || '');
  // 一行订单的出或入：渠道（账户名取不出开户地的为 null）、币种、渠道归谁。
  const readSide = (row, side) => {
    const [bankHeader, nameHeader, codeHeader] = side === 'D' ? ['付款银行', '付款账户名', '付款币种'] : ['收款银行', '收款账户名', '收款币种'];
    const pieces = row[nameHeader].split('-');
    const known = pieces.length > 2 && pieces[1].trim() !== '';
    return { amount: Math.abs(amountOf(D.TRANSFER_HEADERS, row, side === 'D' ? '付款金额' : '收款金额')), cur: currency(row[codeHeader]), place: known ? `${row[bankHeader]}-${pieces[1].trim()}`.toLowerCase() : null, owner: known ? ownerOf(row[bankHeader], pieces[1]) : { kind: 'unmapped' } };
  };
  const readLeg = (order, side) => {
    // versions：订单号相同、内容不同的各份的这一边；parts：用哪些 Reference 找、各多少钱；merged：是多对1；nets：其中轧差合并的 Reference；
    // gotRefs、rows：对上了的 Reference 与流水；byMain：用主对账Id 找到的那一行；murky：主对账Id 对上不止一行的那几行
    const leg = { order, side, ...readSide(order.row, side), versions: order.variants.map((row) => readSide(row, side)), parts: [], merged: false, nets: [], netted: false, issue: false, refs: [], gotRefs: [], rows: [], byMain: null, murky: [] };
    const seen = [];
    const rows = repairs.filter((item) => item['本地订单号'] === order.no && item.OriginBillSource === `gateway_fundTransfer-${side === 'D' ? 'out' : 'in'}`).filter((item) => {
      const key = ['Type', 'Reference', 'Currency', 'Amount', 'OriginBillBizId', 'ReconBillBizId', '处理结果'].map((name) => item[name]).join('¦');
      if ((item.OriginBillBizId || item.ReconBillBizId) && seen.includes(key)) return false;
      seen.push(key);
      return true;
    });
    // 有修复成功的就只看成功的；一行成功的都没有，单号照样留着，好认出相关的流水。
    const done = rows.filter((item) => item['处理结果'] === '修复成功');
    leg.refs = unique((done.length ? done : rows).map((item) => item.Reference).filter(Boolean));
    leg.nets = unique(done.filter((item) => typeName(item.Type) === 'net').map((item) => item.Reference).filter(Boolean));
    if (!rows.length) return leg;
    const types = unique(done.map((item) => typeName(item.Type)));
    const refs = unique(done.map((item) => item.Reference));
    if (types.length === 1 && types[0] === 'net') { leg.netted = true; return leg; }
    leg.issue = types.length !== 1 || !types[0] || refs.includes('');
    if (leg.issue) return leg;
    if (types[0] === 'split') {
      leg.issue = done.some((item) => currency(item.Currency) !== leg.cur) || total(done.map((item) => Math.abs(item.amount))) !== leg.amount;
      if (!leg.issue) leg.parts = done.map((item) => ({ ref: item.Reference, amount: Math.abs(item.amount) }));
    } else if (refs.length > 1) leg.issue = true; else { leg.parts = [{ ref: refs[0], amount: leg.amount }]; leg.merged = types[0] === 'merge'; }
    return leg;
  };
  const ignored = ['账单文件ID', '清结算系统创建时间', '清结算系统更新时间'];
  const transfers = objects(D.TRANSFER_HEADERS, transfer);
  const orders = unique(transfers.map((item) => item['订单号'])).sort().map((no) => {
    const same = transfers.filter((item) => item['订单号'] === no);
    const variants = same.filter((item, index) => same.findIndex((other) => D.TRANSFER_HEADERS.every((header) => ignored.includes(header) || other[header] === item[header])) === index);
    const differs = (item) => item['付款币种'] && item['收款币种'] && currency(item['付款币种']) !== currency(item['收款币种']);
    const row = variants.find(differs) || variants[0];
    const amounts = ['付款金额', '收款金额'].map((header) => amountOf(D.TRANSFER_HEADERS, row, header));
    const order = { no, row, variants, fx: Boolean(differs(row)), broken: variants.length > 1 || !row['付款币种'] || !row['收款币种'] || amounts.some((value) => !value), mainIds: unique(variants.map((item) => item['主对账Id']).filter(Boolean)) };
    order.out = readLeg(order, 'D');
    order.in = readLeg(order, 'C');
    order.legs = [order.out, order.in];
    for (const leg of order.legs) leg.numbers = unique([...leg.refs, ...order.mainIds]);
    order.numbers = unique(order.legs.flatMap((leg) => leg.numbers));
    // 我是发起方。内容有几份的，有一份是就算；应填的换汇渠道各份都一样才有。
    const targets = unique(variants.map((item, index) => (differs(item) && order.out.versions[index].owner.kind === 'mine' ? order.out.versions[index].owner.fx : '')));
    order.payer = targets.some(Boolean);
    order.target = targets.length === 1 ? targets[0] : '';
    order.minePays = !order.broken && order.payer;
    // 要查收款到没到的：由我发起的；单子本身有问题的，要各份的收款都相同、看得出是多少钱。
    order.checked = order.payer && (!order.broken || (order.in.cur !== '' && order.in.amount > 0 && order.in.versions.every((item) => ['place', 'cur', 'amount'].every((name) => item[name] === order.in[name]))));
    return order;
  });
  const legs = orders.filter((order) => !order.broken).flatMap((order) => order.legs);

  // —— 流水与一笔的关系 ——
  const here = (flow, leg) => leg.versions.some((version) => flow.place === version.place);
  const maybeHere = (flow, leg) => leg.versions.some((version) => version.place === null || flow.place === version.place);
  const alike = (flow, leg) => flow.side === leg.side && leg.versions.every((version) => flow.place === version.place && flow.cur === version.cur);
  const worth = (flow, amount) => flow.amount !== null && (flow.amount === amount || flow.withFee === amount);
  // 渠道、币种说得过去：内容有几份的与任一份相同就算，哪一边取不出的当作相同。
  const plausible = (flow, leg) => leg.versions.some((version) => (version.place === null || flow.place === version.place) && (!version.cur || !flow.cur || flow.cur === version.cur));
  const looksLike = (flow, leg) => plausible(flow, leg) && (flow.side === leg.side || !['C', 'D'].includes(flow.side));
  // 单号对得上的流水说的是不是这一笔（I14、I32）：不是调拨的，渠道、方向、币种都要说得过去；是调拨的，借贷方向与 FundType 有一样说是就算，
  // 两样各说各的，看渠道、币种与哪一笔对得上的多，一样多的两笔都算（内容有几份的，收付款拿同一份的来比，有一份算就算）。轧差合并的净额不看方向（I40）。
  const belongs = (flow, leg) => {
    if (leg.nets.includes(flow.recon)) return Boolean(flow.typeSide) || plausible(flow, leg);
    if (!flow.typeSide) return looksLike(flow, leg);
    if (![flow.side, flow.typeSide].includes(leg.side)) return false;
    if (flow.side === flow.typeSide || !['C', 'D'].includes(flow.side)) return true;
    const score = (version) => [version.place === flow.place, version.cur === flow.cur].filter(Boolean).length;
    return leg.versions.some((_version, index) => leg.order.legs.every((item) => score(item.versions[index]) <= score(leg.versions[index])));
  };

  // —— 找流水 ——
  const claimed = new Map(); // 流水 → 归它的各笔
  const give = (flow, leg) => claimed.set(flow, [...(claimed.get(flow) || []), leg]);
  const usable = (flow) => !flow.skip && flow.recon !== '';
  const views = [[main, ['D', 'C']], [all, ['C']]]; // 先只看本次对账单，入账再连同补导的
  const doubtful = (no) => orders.some((order) => order.broken && order.numbers.includes(no)); // 也是某张本身有问题的单的单号，不能用来找
  const groups = []; // 同一 Reference、方向、币种的各笔
  for (const leg of legs) for (const part of leg.parts) {
    let group = groups.find((item) => item.ref === part.ref && item.side === leg.side && item.cur === leg.cur);
    if (!group) groups.push(group = { ref: part.ref, side: leg.side, cur: leg.cur, legs: [], wanted: 0, done: false });
    group.wanted += part.amount;
    if (!group.legs.includes(leg)) group.legs.push(leg);
  }
  for (const [pool, sides] of views) for (const group of groups) {
    if (group.done || !sides.includes(group.side) || doubtful(group.ref)) continue;
    const rows = pool.filter((flow) => usable(flow) && flow.recon === group.ref && flow.side === group.side && flow.cur === group.cur && (flow.typeSide || group.legs.some((leg) => maybeHere(flow, leg))));
    const sums = [total(rows.map((flow) => flow.amount)), ...(rows.some((flow) => flow.withFee === null) ? [] : [total(rows.map((flow) => flow.withFee))])];
    if (!rows.length || !sums.includes(group.wanted)) continue;
    group.done = true;
    for (const leg of group.legs) { leg.gotRefs.push(group.ref); leg.rows.push(...rows); for (const flow of rows) give(flow, leg); }
  }
  const murky = new Set();
  for (const sameChannel of [true, false]) for (const [pool, sides] of views) {
    const looked = legs.filter((leg) => !leg.rows.length && !leg.murky.length && sides.includes(leg.side)).map((leg) => [leg, pool.filter((flow) => usable(flow) && !claimed.has(flow) && leg.order.mainIds.includes(flow.recon) && !doubtful(flow.recon)
      && flow.side === leg.side && flow.cur === leg.cur && worth(flow, leg.amount) && (sameChannel ? here(flow, leg) : flow.typeSide && !murky.has(flow)))]);
    for (const [leg, rows] of looked) {
      if (rows.length === 1) { [leg.byMain] = rows; leg.rows = rows; give(rows[0], leg); }
      if (rows.length > 1) { leg.murky = rows; for (const flow of rows) murky.add(flow); }
    }
  }

  // 还没找到流水的单号。几张单用主对账Id 对上同一行的，分不出这一行是哪一张的，几张都还在等。1对多 只对上一部分的，其余几笔可能写主对账Id（I41）。
  const rest = (leg) => leg.parts.filter((part) => !leg.gotRefs.includes(part.ref));
  const waiting = (leg) => {
    if (leg.gotRefs.length) return rest(leg).length ? [...rest(leg).map((part) => part.ref), ...leg.order.mainIds] : [];
    return leg.byMain && claimed.get(leg.byMain).length === 1 ? [] : leg.numbers;
  };
  // 单号是轧差合并的 Reference、那几笔又还没有着落的：这一行可能是合并后的净额（I40）。owners：已经归到的各笔，它们自己不算。
  const netOf = (flow, owners = []) => orders.flatMap((order) => order.legs).filter((leg) => !owners.includes(leg) && leg.nets.includes(flow.recon) && waiting(leg).includes(flow.recon) && plausible(flow, leg));

  // —— 一行只算一笔（I31）：由我发起的单里，付款在不在、收款到没到 ——
  const tied = new Set(); // 分法不止一种、后果也不同的单
  const onTie = (group) => { for (const need of group) tied.add(need.order); };
  const senders = orders.filter((order) => order.checked);
  const picked = (leg) => (leg.byMain ? [leg.byMain] : leg.murky);
  const loose = (pool, leg, numbers) => pool.filter((flow) => usable(flow) && numbers.includes(flow.recon) && !claimed.has(flow) && belongs(flow, leg));
  const named = (flow, leg) => leg.refs.includes(flow.recon);
  const payRows = new Map(senders.filter((order) => !order.out.gotRefs.length).map(({ out }) => [out, [...picked(out), ...loose(main, out, out.numbers)]]));
  // 几张单合成一行付款的（多对1、轧差合并），和修复记录用不上、说不准的：本次对账单里有这个 Reference 的流水、币种也说得过去，就都算付了款。别的单已经用这个
  // Reference 对上、但说不准是不是净额的，也算。合成的那一行，币种不同的单不能再拿它当付款。
  const sameMoney = (flow, leg) => !flow.cur || !leg.cur || flow.cur === leg.cur;
  const jointRows = (leg) => (leg.merged || !leg.parts.length ? main.filter((flow) => usable(flow) && named(flow, leg) && belongs(flow, leg) && sameMoney(flow, leg) && (!claimed.has(flow) || netOf(flow, claimed.get(flow)).includes(leg))) : []);
  const joint = (leg) => jointRows(leg).length > 0;
  const allJoint = [...payRows.keys()].flatMap(jointRows);
  for (const [leg, rows] of payRows) payRows.set(leg, rows.filter((flow) => !allJoint.includes(flow) || sameMoney(flow, leg)));
  const singles = [...payRows.keys()].filter((leg) => !joint(leg));
  const payments = allot(inOrder(singles, (leg) => !payRows.get(leg).some((flow) => named(flow, leg)), (leg) => leg.order.in.rows.length + leg.order.in.murky.length > 0),
    { rowsOf: (leg) => payRows.get(leg), isExact: (flow, leg) => picked(leg).includes(flow) || (alike(flow, leg) && worth(flow, leg.amount)), isShared: () => false,
      isAlike: (flow, leg) => here(flow, leg) && flow.cur === leg.cur }, (_leg, flow) => Boolean(flow), onTie);
  const isPaid = (order) => order.out.gotRefs.length > 0 || (payRows.has(order.out) && joint(order.out)) || payments.has(order.out);
  const canShare = (flow, { merged, refs, cur }) => merged && refs.includes(flow.recon) && flow.cur === cur; // 收款只有多对1 能几张单合用一行
  // 收款渠道里单号对得上、没有对上的；收款账户名取不出开户地的不限渠道。
  const arrivals = (leg, numbers) => loose(all, leg, numbers).filter((flow) => maybeHere(flow, leg));
  // 收款要找的，一笔一项。付款在、又不是轧差合并的才问缺不缺（asked），其余的只占着用主对账Id 对上的那一行（whole，整笔）。
  // apart：那一行已经给了别的单的几张 1对多，改按各笔拆分看。
  const needsWith = (apart) => senders.flatMap((order) => {
    const leg = order.in;
    const asked = isPaid(order) && !leg.netted;
    const whole = apart.has(order) ? [] : picked(leg);
    if (!whole.length && !asked) return [];
    const { mainIds } = order;
    const pieces = leg.parts.length && !whole.length ? rest(leg).map((part) => ({ refs: [part.ref], amount: part.amount })) : [{ refs: leg.refs, amount: leg.amount }];
    return pieces.map(({ refs, amount }) => {
      const numbers = unique([...refs, ...mainIds]);
      const near = [...arrivals(leg, numbers), ...all.filter((flow) => flow.skip && flow.recon && numbers.includes(flow.recon) && looksLike(flow, leg))];
      return { order, leg, refs, cur: leg.cur, merged: leg.merged, mainIds, amount, asked, whole, rows: unique([...whole, ...(asked ? near : [])]) };
    });
  });
  // 收款账户名取不出开户地的，除了渠道都相同就算。
  const isWhole = (flow, need) => need.whole.includes(flow) || (worth(flow, need.amount) && (need.leg.place === null ? flow.side === 'C' && flow.cur === need.leg.cur : alike(flow, need.leg)));

  // —— 缺买入方流水 ——
  const situation = (need, flow) => {
    if (!flow) return need.leg.place !== null && ![...main, ...imported].some((item) => here(item, need.leg)) ? 'channel-absent' : 'row-absent';
    return flow.skip ? 'skipped' : isWhole(flow, need) ? '' : 'mismatch';
  };
  const splitUp = (need) => need.asked && need.whole.length > 0 && need.leg.parts.length > 1;
  const withoutOwn = (need) => !arrivals(need.leg, need.refs).length; // 没有自己 Reference 的流水在待确认里
  const arrivedWhole = (need, flow) => Boolean(flow) && isWhole(flow, need) && !(flow.skip && !withoutOwn(need)); // 整笔到了，不用拆开看
  const apart = new Set();
  let needs;
  let receipts;
  let choices; // 缺不缺说得准、算给哪一行都行的：笔 → 可能的几行
  for (let again = true; again;) {
    needs = needsWith(apart);
    choices = new Map();
    // 同样合规的几种分法里，1对多 的单分没分到整笔，决定要不要拆开看，也算后果不同。
    receipts = allot(inOrder(needs, withoutOwn, (need) => isPaid(need.order)),
      { rowsOf: (need) => need.rows, isExact: isWhole, isShared: canShare, isAlike: (flow, need) => flow.cur === need.cur }, (need, flow) => [situation(need, flow), splitUp(need) && !arrivedWhole(need, flow)], onTie, (need, rows) => choices.set(need, rows));
    const lost = needs.filter((need) => splitUp(need) && !arrivedWhole(need, receipts.get(need)));
    for (const need of lost) apart.add(need.order);
    again = lost.length > 0;
  }
  const lacking = needs.filter((need) => need.asked && situation(need, receipts.get(need)));
  const missing = lacking.map((need) => [need.order.no, situation(need, receipts.get(need)), need.amount, need.refs.join('/')]);

  // —— 每行流水的调拨结论 ——
  // 最近一个有它归属的批次里，这一行归了哪几张单；没有为 undefined。
  const priorOf = (flow) => prior.map((batch) => batch.filter((item) => item.bizId === flow.id).map((item) => item.orderNo)).find((items) => items.length);
  const moved = new Set(); // 流水以前归过别的单的那些单
  for (const [flow, list] of claimed) {
    const before = priorOf(flow);
    if (before) for (const leg of list) if (!before.includes(leg.order.no)) moved.add(leg.order);
  }
  const transferOf = new Map();
  for (const [flow, list] of claimed) {
    const verdicts = list.map((leg) => {
      if (moved.has(leg.order)) return { reason: 'prior-batch' };
      if (leg.place === null) return { reason: 'account-name' };
      if (!here(flow, leg)) return { reason: 'bank-mismatch' };
      if (!leg.order.fx) return { kind: 'plain', fx: '' };
      const payer = leg.order.out.owner;
      if (payer.kind === 'mine') return { kind: 'fx', fx: payer.fx };
      if (payer.kind === 'other') return { kind: 'initiator', fx: payer.fx };
      return { reason: payer.kind === 'conflict' ? 'mapping-conflict' : 'no-initiator' };
    });
    const nets = netOf(flow, list);
    const bad = nets.length ? ['netting'] : unique(verdicts.map((item) => item.reason).filter(Boolean));
    const agreed = unique(verdicts.map((item) => `${item.kind}|${item.fx}`)).length === 1;
    transferOf.set(flow, { full: true, vague: nets.length > 0, byMe: list.some((leg) => leg.order.minePays) || nets.some((leg) => leg.side === 'C' && leg.order.payer),
      ...(bad.length ? { reason: bad } : agreed ? verdicts[0] : { reason: 'mixed-orders' }) });
  }
  for (const flow of all) {
    if (claimed.has(flow) || !usable(flow)) continue;
    const related = orders.filter((order) => order.numbers.includes(flow.recon));
    const about = related.flatMap((order) => order.legs).filter((leg) => leg.numbers.includes(flow.recon));
    // 这个单号已经对上别的流水，这一行与它、与订单或与其中对上了的那一笔拆分金额相同（加不加手续费都看）：多出来的。
    // 1对多 还差几笔、单号是主对账Id 的，金额不是差的哪一笔才这样看。方向、币种、金额认不出的当作相同。
    const unread = !['C', 'D'].includes(flow.side);
    const stillDue = (leg) => waiting(leg).includes(flow.recon) && (!leg.gotRefs.length || unread || rest(leg).some((part) => part.ref === flow.recon || worth(flow, part.amount)));
    const known = (leg) => [leg.amount, ...leg.rows.flatMap((row) => [row.amount, row.withFee]), ...leg.gotRefs.flatMap((ref) => { const own = leg.parts.filter((part) => part.ref === ref).map((part) => part.amount); return [...own, total(own)]; })];
    const extra = about.filter((leg) => leg.rows.length && !stillDue(leg) && (unread ? !flow.typeSide || flow.typeSide === leg.side : flow.side === leg.side) && (!flow.cur || flow.cur === leg.cur) && (flow.typeSide || maybeHere(flow, leg))
      && (unread || [flow.amount, flow.withFee].some((value) => value !== null && known(leg).includes(value))));
    // 还没找到、像是这一行的收款；渠道对得上的单优先。
    const wanting = about.filter((leg) => leg.side === 'C' && waiting(leg).includes(flow.recon) && belongs(flow, leg));
    const likely = wanting.some((leg) => here(flow, leg)) ? wanting.filter((leg) => maybeHere(flow, leg)) : wanting;
    const ours = likely.filter((leg) => leg.order.payer);
    const byMe = ours.length > 0 || extra.some((leg) => leg.side === 'C' && leg.order.payer);
    if (flow.src === 1 && !byMe) continue;
    const expected = about.filter((leg) => waiting(leg).includes(flow.recon) && looksLike(flow, leg));
    const nets = netOf(flow);
    const before = priorOf(flow);
    const gone = Boolean(before) && !(ours.length ? likely : about.filter((leg) => belongs(flow, leg))).some((leg) => before.includes(leg.order.no)); // 以前归了别的单
    // 金额正好是等着的一笔（Reference 的各笔拆分、同一 Reference 的合计，或主对账Id 的整笔；1对多 已经对上一部分的，是其余几笔或它们的合计）、别的也都相同的流水，
    // 比等着的还多：有一行是多出来的（I21）。
    const waits = likely.flatMap((leg) => {
      const own = rest(leg).filter((part) => part.ref === flow.recon).map((part) => part.amount);
      if (own.length && !leg.order.mainIds.includes(flow.recon)) return own;
      const due = leg.gotRefs.length ? rest(leg).map((part) => part.amount) : own;
      const whole = leg.gotRefs.length ? total(due) : leg.amount;
      return due.includes(whole) ? due : [...due, whole];
    });
    const sums = groups.filter((group) => group.ref === flow.recon && group.side === 'C' && group.cur === flow.cur).map((group) => group.wanted).filter((sum) => !waits.includes(sum));
    const twins = (amount) => all.filter((other) => usable(other) && other.recon === flow.recon && other.place === flow.place && other.side === flow.side && other.cur === flow.cur && worth(other, amount)).length;
    const crowded = [...waits, ...sums].some((amount) => worth(flow, amount) && twins(amount) > [...waits, ...sums].filter((item) => item === amount).length);
    if (!related.length || (!flow.typeSide && !extra.length && !expected.length && !nets.length)) continue;
    const said = about.filter((leg) => named(flow, leg));
    const targets = unique(ours.map((leg) => leg.order.target));
    const sure = targets.length === 1 && ours.length === likely.length && !extra.length && !nets.length && !gone && !crowded && ours.every((leg) => alike(flow, leg) && !leg.netted);
    let reason = 'transfer-mismatch';
    if (related.some((order) => order.broken)) reason = 'order-problem';
    else if (murky.has(flow) || expected.some((leg) => leg.byMain && leg.order.mainIds.includes(flow.recon) && worth(flow, leg.amount))) reason = 'main-id-multiple';
    else if (extra.length) reason = 'already-matched';
    else if (said.some((leg) => leg.netted) && !groups.some((group) => group.ref === flow.recon && group.side === flow.side && group.cur === flow.cur)) reason = 'netting';
    else if (said.some((leg) => leg.issue && leg.side === flow.side)) reason = 'repair-issue';
    else if (expected.some((leg) => leg.place === null && worth(flow, leg.amount))) reason = 'account-name';
    transferOf.set(flow, { full: false, byMe, reason, advice: sure ? targets[0] : '' });
  }

  // —— 其他来源 ——
  const orderTables = { inbound: objects(D.INBOUND_HEADERS, inbound), outbound: objects(D.OUTBOUND_HEADERS, outbound), payout: objects(D.PAYOUT_HEADERS, payout) };
  const numberName = { inbound: 'reconId', outbound: '主对账id', payout: '渠道流水号' };
  const numbersOfFlow = (flow) => unique([flow.recon, flow.item.ChannelOrderNo, flow.item.CustomerRef].filter(Boolean));
  const equal = (...codes) => codes.every((code) => code && currency(code) === currency(codes[0]));
  // 一张订单对一行流水：'fx' | 'plain' | 待确认的原因 | null（不是它的订单）
  const judge = (source, order, flow) => {
    const { Currency: own, MerchantId: merchant } = flow.item;
    if (source === 'payout') {
      if (order['付款状态'] !== '付款成功') return 'payout-status';
      if (equal(own, order['源币种'], order['目标币种'])) return 'plain';
      return equal(own, order['源币种']) && order['目标币种'] ? 'fx' : 'undetermined';
    }
    if (source === 'inbound') {
      if (squash(order.tradeType) !== (flow.nature.name === 'wire' ? 'wirereturn' : 'inbound-va')) return null;
      if (!merchant || !order.merchantId) return 'merchant-empty';
      if (merchant !== order.merchantId) return null;
      if (!equal(own, order.currency) || !order.originOutboundCurrency) return 'undetermined';
      return equal(own, order.originOutboundCurrency) ? 'plain' : 'fx';
    }
    const ach = squash(order['交易类型']) === 'achreturn';
    if (!order['交易类型'] || ach !== (flow.nature.name === 'ach')) return null;
    if (!merchant || !order['账户号']) return 'merchant-empty';
    if (merchant !== order['账户号']) return null;
    if (!own || !order['币种']) return 'undetermined';
    if (!equal(own, order['币种'])) return 'fx';
    const originAmount = amountOf(D.OUTBOUND_HEADERS, order, '原始金额');
    if (order['原始币种'] && !equal(own, order['原始币种'])) return originAmount ? 'fx' : 'undetermined';
    const fine = order['原始币种'] && ['银行扣款币种', '应结算币种'].every((name) => !order[name] || equal(own, order[name])) && [null, 0].includes(amountOf(D.OUTBOUND_HEADERS, order, '汇兑损益'));
    return fine ? 'plain' : 'undetermined';
  };
  const sourceOf = (flow) => (flow.nature.name ? NATURES[flow.nature.name][4] : '');
  const fromOrders = (flow) => {
    const source = sourceOf(flow);
    const own = orderTables[source].filter((order) => numbersOfFlow(flow).includes(order[numberName[source]])).map((order) => [order, judge(source, order, flow)]).filter(([, verdict]) => verdict);
    if (!own.length) return '';
    const blocked = own.map(([, verdict]) => verdict).filter((verdict) => verdict !== 'fx' && verdict !== 'plain');
    if (blocked.length) return blocked;
    if (unique(own.map(([, verdict]) => verdict)).length > 1) return ['orders-disagree'];
    for (const [order] of own) {
      const peers = main.filter((other) => other.mineRow && !other.skip && sourceOf(other) === source && numbersOfFlow(other).includes(order[numberName[source]])).map((other) => [other, judge(source, order, other)])
        .filter(([, verdict]) => verdict).map(([other, verdict]) => (verdict === 'fx' ? `fx ${other.owner.fx || ''}` : verdict === 'plain' ? 'plain' : 'pending'));
      if (unique(peers).length > 1) return ['flows-disagree'];
    }
    return own[0][1];
  };
  const accountGroups = [];
  for (const account of accounts.filter((item) => item.status === '正常')) {
    const names = [account.bankNo, account.systemNo].filter(Boolean);
    const joined = accountGroups.filter((group) => group.names.some((name) => names.includes(name)));
    const group = { names: [...names, ...joined.flatMap((item) => item.names)], members: [account, ...joined.flatMap((item) => item.members)] };
    for (const item of joined) accountGroups.splice(accountGroups.indexOf(item), 1);
    if (names.length) accountGroups.push(group);
  }
  const fromAccounts = (flow) => {
    const fields = ['Payee CardNo', 'Drawee CardNo', 'MerchantId'].map((name) => flow.item[name]);
    const everyName = unique(accounts.flatMap((account) => [account.bankNo, account.systemNo]).filter(Boolean));
    const places = (name, value) => { const at = []; for (let start = value.indexOf(name); start >= 0; start = value.indexOf(name, start + 1)) at.push(start); return at; };
    // 一次出现若整段落在更长的已知账号（含停用的账户）里，说的是那个更长的账号，不算这个。
    const inField = (group, value) => group.names.some((name) => places(name, value).some((start) => !everyName.some((other) => other.length > name.length
      && places(other, value).some((from) => from <= start && start + name.length <= from + other.length))));
    const natures = (group) => unique(group.members.map((item) => item.nature).filter(Boolean));
    const codes = (group) => unique(group.members.map((item) => item.currency).filter(Boolean).map(currency));
    const clean = (group) => natures(group).length === 1 && codes(group).length === 1;
    const own = accountGroups.filter((group) => natures(group).includes('自有') && fields.some((value) => inField(group, value)));
    if (!own.length) return '';
    if (own.length > 1 || !clean(own[0])) return ['account-ambiguous'];
    const others = accountGroups.filter((group) => natures(group).some((nature) => nature !== '自有') && fields.some((value) => !inField(own[0], value) && inField(group, value)));
    if (!others.length) return '';
    if (others.length > 1 || !clean(others[0])) return ['account-ambiguous'];
    return codes(own[0])[0] === codes(others[0])[0] ? 'plain' : 'fx';
  };
  const ruleOf = (flow) => {
    const hit = unique(rules.filter((group) => group.conditions.every(({ field, operator, value }) => {
      const mineText = /currency$/i.test(field) ? flow.item[field].toUpperCase() : flow.item[field];
      const wanted = /currency$/i.test(field) ? value.toUpperCase() : value;
      return mineText !== '' && (operator === '等于' ? mineText === wanted : mineText.includes(wanted));
    })).map((group) => group.conclusion));
    return hit.length > 1 ? 'conflict' : hit[0] || '';
  };

  // —— 每行的去向 ——
  const settle = (flow, transferVerdict, outside) => {
    const { nature, fx: current } = flow;
    const [plain, fxValue, , sides, source] = nature.name ? NATURES[nature.name] : [null, null, [], null, ''];
    const answer = (outcome, reasons = [], newType = '', newFx = '') => ({ scope: outside ? 1 : 0, outcome, reasons: [].concat(reasons), newType, newFx, against: false });
    const writeFx = nature.isFx ? flow.fundType : fxValue;
    const fill = (target) => {
      if (current && current !== target) return answer('pending', 'fx-channel-differs', writeFx, target);
      return nature.isFx && current === target ? answer('verified') : answer('changed', [], writeFx, target);
    };
    const fillOwn = () => (flow.owner.kind === 'conflict' ? answer('pending', 'mapping-conflict', writeFx) : fill(flow.owner.fx));
    const makePlain = () => {
      if (nature.isFx) return answer('changed', [], plain, '');
      return current ? answer('pending', 'channel-without-fx', flow.fundType) : answer('verified');
    };
    // 订单、账户说了算，自定义规则相反的只标出来（D11）。
    const byEvidence = (verdict, result) => ({ ...result, against: !outside && ruleOf(flow) === (verdict === 'fx' ? 'no-fx' : 'fx') });
    if (flow.skip) return nature.isFx ? fillOwn() : answer('none');
    if (transferVerdict && transferVerdict.full) {
      const wanted = flow.side === 'D' ? 'out' : 'in';
      if (nature.name !== wanted) {
        return answer('pending', [transferVerdict.reason].flat().includes('account-name') ? transferVerdict.reason : 'not-transfer-type', ...(transferVerdict.reason ? [] : transferVerdict.kind === 'plain' ? [NATURES[wanted][0]] : [NATURES[wanted][1], transferVerdict.fx]));
      }
      if (transferVerdict.reason) return answer('pending', transferVerdict.reason);
      if (transferVerdict.kind === 'plain') return byEvidence('plain', makePlain());
      const filled = byEvidence('fx', fill(transferVerdict.fx));
      return transferVerdict.kind === 'initiator' && filled.outcome === 'changed' ? { ...filled, outcome: 'initiator' } : filled;
    }
    // 是调拨单的流水、但没有对上：一律待确认，像是由我回填的收款才有建议值，建议付款渠道的换汇渠道。
    if (transferVerdict) return answer('pending', transferVerdict.reason, ...(transferVerdict.advice ? [nature.name === 'in' && nature.isFx ? flow.fundType : 'Fundtransfer-in&FX', transferVerdict.advice] : []));
    if (nature.strange) return answer('pending', 'unknown-type');
    if (source === 'self') return fillOwn();
    const judged = nature.isFx || Boolean(source);
    if (judged && sides && !sides.includes(flow.side)) return answer('pending', 'direction');
    const verdict = !judged || source === 'transfer' || !source ? '' : source === 'account' ? fromAccounts(flow) : fromOrders(flow);
    if (Array.isArray(verdict)) {
      const advice = ruleOf(flow);
      if (advice === 'fx') return answer('pending', verdict, writeFx, flow.owner.kind === 'conflict' ? '' : flow.owner.fx);
      return answer('pending', verdict, ...(advice === 'no-fx' ? [nature.isFx ? plain : flow.fundType] : []));
    }
    if (verdict === 'fx') return byEvidence('fx', fillOwn());
    if (verdict === 'plain') return byEvidence('plain', makePlain());
    const rule = ruleOf(flow);
    if (rule === 'conflict') return answer('pending', 'rule-conflict');
    if (rule === 'no-fx') return makePlain();
    if (rule === 'fx') {
      if (!nature.name) return answer('pending', 'rule-no-fx-type');
      if (nature.name !== 'in') return fillOwn();
      if (!nature.isFx || !current) return answer('pending', 'no-transfer', fxValue);
    }
    if (!judged) return answer('none');
    if (!nature.isFx) return answer('missed');
    if (nature.name === 'in') return current ? answer('missed') : answer('pending', 'no-transfer', flow.fundType);
    const filled = fillOwn();
    return filled.outcome === 'verified' && source ? answer('missed') : filled;
  };
  const flows = new Map();
  for (const flow of all) {
    const verdict = transferOf.get(flow);
    if (flow.mineRow || (verdict && verdict.byMe)) flows.set(flow.id, settle(flow, verdict, !flow.mineRow));
  }
  // 分不清是不是轧差净额的，不登记归属。
  const claims = [...claimed].filter(([flow]) => flows.has(flow.id) && !transferOf.get(flow).vague).flatMap(([flow, list]) => unique(list.map((leg) => `${flow.id}|${leg.order.no}|${leg.side}`)));

  // —— 说不准的单，和单号连着它们的 ——
  const used = new Set(all.map((flow) => flow.recon).filter(Boolean));
  const connected = (some) => {
    const found = new Set(some);
    for (let size = -1; size !== found.size;) {
      size = found.size;
      const numbers = [...found].flatMap((order) => order.numbers).filter((no) => used.has(no));
      for (const order of orders) if (order.numbers.some((no) => numbers.includes(no))) found.add(order);
    }
    return found;
  };
  const shaky = connected(tied);
  const byId = new Map(all.map((flow) => [flow.id, flow]));
  const unsure = { orders: new Set([...shaky].map((order) => order.no)), flow: (bizId) => [...shaky].some((order) => order.numbers.includes(byId.get(bizId).recon)) };

  // —— 人工改过之后（I36、I42）——
  // 填好了：调拨入的换汇值与换汇渠道都有。认定不是：改成别的资金性质，标为由发起方回填，或待确认而保持原值、原值又没有填好。
  // 已经到了的收款，它的流水人工认定不是的，重新算缺；填的换汇渠道不是它的、却是另一张缺着的单的，也换过去。填好了又没有着落的流水，一行抵一笔缺的。
  const receiptsAfter = (adjusted) => {
    const changes = new Map(adjusted.map((item) => [byId.get(item.bizId), item]));
    const isFilled = (flow) => { const { action, fundType, fxChannel } = changes.get(flow); const { name, isFx } = natureOf(fundType); return action !== '由发起方回填' && name === 'in' && isFx && fxChannel !== ''; };
    const isDenied = (flow) => { const { action, fundType } = changes.get(flow); if (action === '保持原值') return flows.has(flow.id) && flows.get(flow.id).outcome === 'pending' && !isFilled(flow); return action !== '' || natureOf(fundType).name !== 'in'; };
    const sameFx = (flow, { order }) => order.target === '' || changes.get(flow).fxChannel === order.target; // 填的是这张单付款渠道的换汇渠道
    // 币种不同的：这个单号另有同币种的收款（不管是谁发起的）时，不能是这一笔；没有的听人工的。
    const sameElsewhere = (flow) => orders.some(({ legs }) => { const into = legs.find((leg) => leg.side === 'C'); return (into.numbers.includes(flow.recon) || legs.some((leg) => leg.nets.includes(flow.recon))) && into.versions.some((version) => version.cur === flow.cur); });
    const canBe = (flow, need) => [...need.refs, ...need.mainIds].includes(flow.recon) && maybeHere(flow, need.leg) && (!flow.cur || flow.cur === need.cur || !sameElsewhere(flow));
    // 哪些流水对着哪几笔已经到了的收款：用 Reference 对上的是一组对一组，其余一行对着算到它上面的那几笔。
    const byReference = groups.filter((group) => group.done && group.side === 'C').map((group) => ({ flows: [...claimed.keys()].filter((flow) => flow.recon === group.ref && claimed.get(flow).some((leg) => group.legs.includes(leg) && leg.gotRefs.includes(group.ref))),
      needs: group.legs.filter((leg) => leg.order.checked && isPaid(leg.order)).map((leg) => ({ order: leg.order, leg, refs: [group.ref], cur: leg.cur, merged: leg.merged, mainIds: leg.order.mainIds, first: true,
        amount: total(leg.parts.filter((part) => part.ref === group.ref).map((part) => part.amount)) })) }));
    const arrivedNeeds = needs.filter((need) => !situation(need, receipts.get(need)));
    const byPart = (need) => (need.whole.length && need.leg.parts.length > 1 ? need.leg.parts.map((part) => ({ ...need, refs: [part.ref], amount: part.amount })) : [need]).map((item) => ({ ...item, first: withoutOwn(item) }));
    const byRow = unique(arrivedNeeds.map((need) => receipts.get(need))).map((flow) => ({ flows: [flow], needs: arrivedNeeds.filter((need) => need.asked && receipts.get(need) === flow).flatMap(byPart) }));
    const units = [...byReference, ...byRow];
    for (const [flow] of claimed) if (flow.side === 'C' && !units.some((unit) => unit.flows.includes(flow))) units.push({ flows: [flow], needs: [] });
    const gone = units.filter((unit) => unit.flows.some((flow) => changes.has(flow) && (isDenied(flow)
      || (isFilled(flow) && !unit.needs.some((need) => sameFx(flow, need)) && lacking.some((need) => canBe(flow, need) && sameFx(flow, need))))));
    const open = [...lacking.map((need) => ({ ...need, status: situation(need, receipts.get(need)), first: withoutOwn(need) })), ...gone.flatMap((unit) => unit.needs).map((need) => ({ ...need, status: 'rejected' }))];
    const free = [...changes.keys()].filter((flow) => flow.recon && isFilled(flow) && !units.some((unit) => unit.flows.includes(flow) && !gone.includes(unit)));
    const fits = (flow, need) => canBe(flow, need) && (sameFx(flow, need) || canShare(flow, need) || !open.some((other) => canBe(flow, other) && sameFx(flow, other)));
    const vague = new Set();
    const way = allot(inOrder(open, (need) => need.first), { rowsOf: (need) => free.filter((flow) => fits(flow, need)), isExact: (flow, need) => flow.cur === need.cur && worth(flow, need.amount),
      isShared: canShare, isAlike: (flow, need) => flow.cur === need.cur }, (_need, flow) => Boolean(flow), (group) => { for (const need of group) vague.add(need); });
    // 算给哪一行都行的，人工否掉了其中一行：是不是重新算缺说不准，单号连着它的几张单也就都说不准。
    const either = arrivedNeeds.filter((need) => need.asked && (choices.get(need) || []).some((flow) => changes.has(flow)));
    const doubtful = connected(either.map((need) => need.order));
    const maybe = either.filter((need) => !gone.some((unit) => unit.flows.includes(receipts.get(need)))).flatMap(byPart).map((need) => ({ ...need, status: 'rejected' }));
    return [...open, ...maybe].map((need) => [need.order.no, need.status, need.amount, need.refs.join('/'), vague.has(need) || doubtful.has(need.order) || unsure.orders.has(need.order.no) ? null : way.has(need)]);
  };
  // —— 确认后登记的归属（I16）——：按最后的去向。没处理的待确认、待确认而保持原值的都不登记；改成别的资金性质的去掉；改成调拨的，原来就归到这个方向的不变，
  // 不然登记到这个方向上单号对得上的每一张单：Reference 只算它自己那一笔，主对账Id 两边都算，轧差合并的净额方向可能相反，也都算。
  const settled = (adjusted) => all.filter((flow) => flows.has(flow.id) || adjusted.some((item) => item.bizId === flow.id)).flatMap((flow) => {
    const change = adjusted.find((item) => item.bizId === flow.id);
    const auto = claims.filter((item) => item.startsWith(`${flow.id}|`));
    const waited = flows.has(flow.id) && flows.get(flow.id).outcome === 'pending';
    if (!change || change.action === '保持原值') return waited ? [] : auto;
    if (change.action) return auto;
    const side = { in: 'C', out: 'D' }[natureOf(change.fundType).name];
    const kept = auto.filter((item) => item.endsWith(`|${side}`));
    if (!side || !flow.recon || kept.length) return kept;
    return orders.filter((order) => order.legs.some((leg) => leg.nets.includes(flow.recon) || (leg.side === side && leg.numbers.includes(flow.recon)))).map((order) => `${flow.id}|${order.no}|${side}`);
  });
  return { flows, missing, claims, unsure, receiptsAfter, settled };
}

module.exports = { allotments, referenceRun };
