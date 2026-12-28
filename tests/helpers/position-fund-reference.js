'use strict';

// 平盘资金性质校验·对照实现（只给测试用）：照 changes/v3.2.36/feat/position-fund-nature-check/spec.md §4（改了的条目以 changes/v3.2.37/feat/position-fee-inclusive-amount/spec.md §3 为准）逐条直写，不引用被测的规则文件，整份数据放内存、全表比对，只求直白，不管快慢。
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
//   第一遍金额正好相等的，一行一笔；同一张单还没着落的几笔，正好合成一行的（isTotal），接着一行算这几笔；第二遍只有发生额相等的（isClose、isCloseTotal），照第一遍再来一次，
//   中间把剩下的几笔再看一次有没有正好合成一行的；第三遍单号就是这一笔的 Reference 的，可以几笔合用一行；第四遍渠道、币种相同的，一行一笔；第五遍其余的（isOther），一行一笔。
//   一行一笔的几遍里，满足了哪几笔按先后记成 1、0 的串，取最大的：前面的先满足，也就满足得最多。后一遍不用前面用过的行。各个条件的最后一个参数是这一遍开始时的分法（第二遍的几步、第四与第五遍，都是同一份）。
//   further：前两遍以后照样再来一次的（另一组 isExact、isTotal、isClose、isCloseTotal）；pooled(分法, 各笔)：第三遍以前另外算上的；last(分法, 各笔)：另写第四、五遍，返回最后的分法。
//   perOrder(way, 笔)：给了的，这一遍开始时还没有着落的单先各拿一行（哪一笔都行，或合成一行的几笔），都拿过了再配其余各笔；返回真的是已经有着落的单。
//   gapOf(行, 笔)：差多少，比不了的为 Infinity。给了的，第四遍照 closestFirst 的先后。
// 每次从还没有的各笔、剩下的行里挑差得最少的一对：挑到的依次在前，差得一样的照原来的先后，同一笔有几行一样近的，挑哪一行都行。没有挑到的在后面，照自己原来最近的那一行差多少。
// rowsOf(笔)：能用的行；nearOf(笔)：没有挑到的照哪些行算最近，不给就是能用的行。返回全部可能的先后 [[[笔, 挑到的行]]]，没有挑到的那一行为空。
function closestFirst(list, rowsOf, gapOf, nearOf = rowsOf) {
  const least = (need, taken) => Math.min(...rowsOf(need).filter((row) => !taken.includes(row)).map((row) => gapOf(row, need)));
  const farBy = (need) => Math.min(...nearOf(need).map((row) => gapOf(row, need)));
  const walk = (rest, picked) => {
    const taken = picked.map(([, row]) => row);
    const gap = Math.min(...rest.map((need) => least(need, taken)));
    if (gap === Infinity) return [[...picked, ...[...rest].sort((left, right) => (farBy(left) === farBy(right) ? 0 : farBy(left) - farBy(right))).map((need) => [need, null])]];
    const next = rest.find((need) => least(need, taken) === gap);
    return rowsOf(next).filter((row) => !taken.includes(row) && gapOf(row, next) === gap).flatMap((row) => walk(rest.filter((need) => need !== next), [...picked, [next, row]]));
  };
  return walk(list, []);
}
function allotments(needs, { rowsOf, isShared, isAlike, isOther = () => true, isFirst = null, further = [], pooled = (way) => [way], last = null, gapOf = null, ...nearest }) {
  const open = (way) => needs.filter((need) => !way.has(need));
  // items：一项是一笔，或合成一行的几笔。
  const oneEach = (way, items, fits, seated = (item) => item) => {
    let best = '';
    let ways = [];
    const walk = (index, mark, taken) => {
      if (mark < best.slice(0, mark.length)) return;
      if (index === items.length) { if (mark > best) { best = mark; ways = []; } ways.push(new Map([...way, ...taken.flatMap(([item, row]) => seated(item, row).map((need) => [need, row]))])); return; }
      for (const row of rowsOf(items[index][0])) {
        if (fits(row, items[index], way) && ![...way.values()].includes(row) && !taken.some(([, other]) => other === row)) walk(index + 1, `${mark}1`, [...taken, [items[index], row]]);
      }
      walk(index + 1, `${mark}0`, taken);
    };
    walk(0, '', []);
    return ways;
  };
  const single = (fits, order = needs) => (way, before = way) => oneEach(way, order.filter((need) => !way.has(need)).map((need) => [need]), (row, [need]) => fits(row, need, before));
  const inOne = (fits) => (way, before = way) => oneEach(way, unique(open(way).map((need) => need.order)).map((order) => open(way).filter((need) => need.order === order)).filter((list) => list.length > 1), (row, list) => fits(row, list, before));
  // 一遍里的几步：条件看的都是这一遍开始时的分法。
  const inPass = (steps) => (way) => steps.reduce((ways, step) => ways.flatMap((item) => step(item, way)), [way]);
  const together = (way) => needs.filter((need) => !way.has(need)).reduce((ways, need) => {
    const rows = rowsOf(need).filter((row) => isShared(row, need, way) && ![...way.values()].includes(row));
    return rows.length ? ways.flatMap((item) => rows.map((row) => new Map([...item, [need, row]]))) : ways;
  }, [way]);
  const never = () => false;
  // 同样相等的，先给 isFirst 的，再给其余的。
  const inTwo = (fits) => (isFirst ? [single((row, need, way) => isFirst(row, need) && fits(row, need, way)), single(fits)] : [single(fits)]);
  const firstRow = (hasRow, fits, isWhole) => (way) => oneEach(way, unique(needs.map((need) => need.order)).map((order) => needs.filter((need) => need.order === order && !hasRow(way, need))).filter((list) => list.length > (isWhole ? 1 : 0)),
    isWhole ? fits : (row, list) => list.some((need) => fits(row, need, way)), isWhole ? undefined : (list, row) => [list.find((need) => fits(row, need, way))]);
  const equal = ({ isExact, isTotal = never, isClose = never, isCloseTotal = never, perOrder = null }) => [
    ...(perOrder ? [firstRow(perOrder, isExact, false), firstRow(perOrder, isTotal, true), firstRow(perOrder, isClose, false), firstRow(perOrder, isCloseTotal, true)] : []),
    inPass([...inTwo(isExact), inOne(isTotal)]), inPass([...inTwo(isClose), inOne(isTotal), inOne(isCloseTotal)])];
  // 第四遍的先后，全部可能的（只看笔的先后，去掉相同的）。
  const turns = (list, way) => (gapOf ? [...new Map(closestFirst(list, (need) => rowsOf(need).filter((row) => ![...way.values()].includes(row) && isAlike(row, need, way)), gapOf).map((turn) => { const order = turn.map(([need]) => need); return [order.map((need) => needs.indexOf(need)).join(), order]; })).values()] : [list]);
  const leftover = (way) => { const order = open(way); return turns(order, way).flatMap((turn) => inPass([single(isAlike, turn), single(isOther, order)])(way)); };
  return [...[nearest, ...further].flatMap(equal), (way) => pooled(way, needs), together, last ? (way) => [last(way, needs)] : leftover].reduce((ways, step) => ways.flatMap((way) => step(way)), [new Map()]);
}
// 有共同候选行（rowsOf，或另外给的 linksOf：有相同的一项就一起看）的几笔分到一起，各组互不影响。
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
// 穷举各组的分法。effect(笔, 流水, 分法)：这样分的后果；后果不止一种的，那一组交给 onTie；后果一样、分到的行可以不同的，那一笔交给 onChoice。返回其中一种分法。
function allot(needs, relation, effect, onTie, onChoice = () => {}) {
  const result = new Map();
  for (const group of clusters(needs, relation.linksOf || relation.rowsOf)) {
    const ways = allotments(group, relation);
    if (unique(ways.map((way) => JSON.stringify(group.map((need) => effect(need, way.get(need), way))))).length > 1) onTie(group);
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
//   after(adjusted)   人工改过之后（adjusted 是 [{ bizId, action, fundType, fxChannel }]）：
//     receipts        还要找的收款 [[订单号, 情况, 金额（分）, Reference, 填好了没有]]，填没填好说不准的为 null；重新算缺（rejected）又填好的，等于没有缺过
//     settled         这时确认，批次里登记的归属（写法同 claims）；vague 是其中说不准归哪张单的流水（BizId）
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
  // side：C 入、D 出、D? 判不出但 Debit 不为 0。withFee：加手续费之后的，没有手续费就是发生额，手续费认不出或加上后为负的为 null（与什么都不相等）。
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
    // 有一边币种为空的看不出是不是换汇，付款渠道是我的也算（应填的换汇渠道定不下来）。
    order.payer = targets.some(Boolean) || variants.some((item, index) => (!item['付款币种'] || !item['收款币种']) && order.out.versions[index].owner.kind === 'mine');
    order.target = targets.length === 1 ? targets[0] : '';
    order.minePays = !order.broken && order.payer;
    // 要查收款到没到的：由我发起的；单子本身有问题的，要各份的收款都相同、看得出是多少钱。
    order.isClear = !order.broken || (order.in.cur !== '' && order.in.amount > 0 && order.in.versions.every((item) => ['place', 'cur', 'amount'].every((name) => item[name] === order.in[name])));
    order.checked = order.payer && order.isClear;
    // 是它的流水，该填哪个换汇渠道：付款渠道的，不管由谁发起；定不下来（没有映射、有冲突，或各份不一样）为空，填哪个都可能是它；付款、收款同一币种的单不该填换汇值，为 null。
    const fills = unique(variants.map((item, index) => (!item['付款币种'] || !item['收款币种'] || differs(item) ? order.out.versions[index].owner.fx || '' : null)).filter((item) => item !== null));
    order.fill = fills.length ? (fills.length === 1 ? fills[0] : '') : null;
    return order;
  });
  const legs = orders.filter((order) => !order.broken).flatMap((order) => order.legs);

  // —— 流水与一笔的关系 ——
  const here = (flow, leg) => leg.versions.some((version) => flow.place === version.place);
  const maybeHere = (flow, leg) => leg.versions.some((version) => version.place === null || flow.place === version.place);
  const alike = (flow, leg) => flow.side === leg.side && leg.versions.every((version) => flow.place === version.place && flow.cur === version.cur);
  // 与调拨单比金额只看加手续费之后的（D5）；只有发生额相等的（justGross）差的是手续费；两行流水是不是同一笔，加不加手续费都看（either）。
  const worth = (flow, amount) => flow.amount !== null && flow.withFee === amount;
  const justGross = (flow, amount) => flow.amount !== null && flow.amount === amount && flow.withFee !== amount;
  const either = (flow, amount) => worth(flow, amount) || justGross(flow, amount);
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
  // 一组的流水，合起来当作一行来比：有一行的手续费不能用，合计就不能用。
  const rowsIn = (pool, group) => pool.filter((flow) => usable(flow) && flow.recon === group.ref && flow.side === group.side && flow.cur === group.cur && (flow.typeSide || group.legs.some((leg) => maybeHere(flow, leg))));
  const summed = (rows) => ({ amount: total(rows.map((flow) => flow.amount)), withFee: rows.some((flow) => flow.withFee === null) ? null : total(rows.map((flow) => flow.withFee)) });
  for (const [pool, sides] of views) for (const group of groups) {
    if (group.done || !sides.includes(group.side) || doubtful(group.ref)) continue;
    const rows = rowsIn(pool, group);
    if (!rows.length || !worth(summed(rows), group.wanted)) continue;
    group.done = true;
    for (const leg of group.legs) { leg.gotRefs.push(group.ref); leg.rows.push(...rows); for (const flow of rows) give(flow, leg); }
  }
  // 还没到的各笔拆分，它们一共多少；还在等的几种金额：各笔，或合成一行。
  const rest = (leg) => leg.parts.filter((part) => !leg.gotRefs.includes(part.ref));
  const restTotal = (leg) => (leg.gotRefs.length ? total(rest(leg).map((part) => part.amount)) : leg.amount);
  const dues = (leg) => unique([...rest(leg).map((part) => part.amount), restTotal(leg)]);
  // 正好是这一笔的那一行：单号是它的主对账Id，渠道、方向、币种相同，金额是这几种之一。
  const isRowOf = (flow, leg, amounts) => leg.order.mainIds.includes(flow.recon) && flow.place === leg.place && flow.side === leg.side && flow.cur === leg.cur && amounts.some((amount) => worth(flow, amount));
  // 1对多 对上一部分的单正在等的那一行，不能算给别的单；到别的渠道去找时，正好是哪张单在它自己渠道里的那一行（整笔或一笔拆分，到没到都算），也不能算（I2）。
  const spokenFor = (flow) => legs.some((leg) => leg.gotRefs.length && rest(leg).length && isRowOf(flow, leg, dues(leg)));
  const everySum = (leg) => [leg.amount, ...leg.parts.map((part) => part.amount), ...(leg.gotRefs.length ? dues(leg) : [])];
  const others = (flow) => legs.some((leg) => isRowOf(flow, leg, everySum(leg)));
  const murky = new Set();
  for (const sameChannel of [true, false]) for (const [pool, sides] of views) {
    const search = (leg, some) => some.filter((flow) => usable(flow) && !claimed.has(flow) && leg.order.mainIds.includes(flow.recon) && !doubtful(flow.recon)
      && flow.side === leg.side && flow.cur === leg.cur && worth(flow, leg.amount) && !spokenFor(flow) && (sameChannel ? here(flow, leg) : flow.typeSide && !murky.has(flow) && !others(flow)));
    // 收款在本次对账单里就分不清是哪一行的，补导的里样样相同的一样分不清。
    const looked = legs.filter((leg) => !leg.rows.length && !leg.murky.length && sides.includes(leg.side)).map((leg) => { const rows = search(leg, pool); return [leg, rows.length > 1 && leg.side === 'C' ? search(leg, all) : rows]; });
    for (const [leg, rows] of looked) {
      if (rows.length === 1) { [leg.byMain] = rows; leg.rows = rows; give(rows[0], leg); }
      if (rows.length > 1) { leg.murky = rows; for (const flow of rows) murky.add(flow); }
    }
  }

  // 还没找到流水的单号。几张单用主对账Id 对上同一行的，分不出这一行是哪一张的，几张都还在等。1对多 只对上一部分的，其余几笔可能写主对账Id（I41）。
  const waiting = (leg) => {
    if (leg.gotRefs.length) return rest(leg).length ? [...rest(leg).map((part) => part.ref), ...leg.order.mainIds] : [];
    return leg.byMain && claimed.get(leg.byMain).length === 1 ? [] : leg.numbers;
  };
  // 单号是轧差合并的 Reference、那几笔又还没有着落的：这一行可能是合并后的净额（I40）。owners：已经归到的各笔，它们自己不算。
  const netOf = (flow, owners = []) => orders.flatMap((order) => order.legs).filter((leg) => !owners.includes(leg) && leg.nets.includes(flow.recon) && waiting(leg).includes(flow.recon) && plausible(flow, leg));

  const picked = (leg) => (leg.byMain ? [leg.byMain] : leg.murky);
  // 没有自动对上、也算找到过这一笔的几行，渠道不同的也算（spotted）：只差手续费的（I46），用 Reference 的一组，合计只有发生额相等的，算进合计的那几行（feeGroups），用主对账Id 的，整笔只有发生额相等的
  // 那一行；1对多 还没到的哪一笔、或它们合计的，单号写主对账Id、记在别的渠道的（I41）。渠道不同、正好在共用主对账Id 的另一张单自己的渠道里、金额也与它相等的，是那一张的。
  const poolOf = (side) => (side === 'C' ? all : main);
  const isTheirs = (flow, leg) => !here(flow, leg) && legs.some((other) => other.order.mainIds.includes(flow.recon) && other.place === flow.place && other.side === flow.side && other.cur === flow.cur && everySum(other).includes(flow.amount));
  const feeGroups = new Map(groups.filter((group) => !group.done && !doubtful(group.ref)).map((group) => [group, rowsIn(poolOf(group.side), group)]).filter(([group, rows]) => rows.length && justGross(summed(rows), group.wanted)));
  const isWholeFee = (flow, leg) => !leg.gotRefs.length && justGross(flow, leg.amount);
  const isPartAway = (flow, leg) => leg.parts.length > 1 && rest(leg).length > 0 && !here(flow, leg) && dues(leg).some((amount) => either(flow, amount));
  const spottedBy = new Map(legs.map((leg) => [leg, unique([
    ...[...feeGroups].filter(([group]) => group.legs.includes(leg)).flatMap(([, rows]) => rows),
    ...(picked(leg).length ? [] : poolOf(leg.side).filter((flow) => usable(flow) && flow.typeSide && leg.order.mainIds.includes(flow.recon) && !doubtful(flow.recon) && flow.side === leg.side && flow.cur === leg.cur
      && (isWholeFee(flow, leg) || isPartAway(flow, leg)) && !others(flow) && !isTheirs(flow, leg)))
  ]).filter((flow) => !claimed.has(flow))]));
  const spottedOf = (leg) => spottedBy.get(leg) || [];

  // —— 一行只算一笔（I31）：付款在不在、收款到没到 ——
  const tied = new Set(); // 分法不止一种、后果也不同的单
  const onTie = (group) => { for (const need of group) tied.add(need.order); };
  const senders = orders.filter((order) => order.checked);
  // 不由我发起、单号与我的单相同的，也占着属于它的那一行，只是不问缺不缺。
  const guests = orders.filter((order) => !order.payer && order.isClear && senders.some((sender) => sender.numbers.some((no) => order.numbers.includes(no))));
  // 按单号的先后取：同样合适的几行，先用单号是自己 Reference 的（I31）。
  const loose = (pool, leg, numbers) => unique(numbers).flatMap((no) => pool.filter((flow) => usable(flow) && flow.recon === no && !claimed.has(flow) && belongs(flow, leg)));
  const named = (flow, leg) => leg.refs.includes(flow.recon);
  const payRows = new Map([...senders, ...guests.filter((order) => !order.broken || (order.out.versions.length === 1 && !order.out.cur && order.out.amount > 0))].map(({ out }) => [out, [...picked(out), ...loose(main, out, out.numbers)]]));
  // 几张单合成一行付款的（多对1、轧差合并），和修复记录用不上、说不准的：本次对账单里有这个 Reference 的流水、币种也说得过去，就都算付了款。别的单已经用这个
  // Reference 对上、但说不准是不是净额的，也算。合成的那一行，币种不同的单不能再拿它当付款。
  const sameMoney = (flow, leg) => !flow.cur || !leg.cur || flow.cur === leg.cur;
  const jointRows = (leg) => (leg.merged || !leg.parts.length ? main.filter((flow) => usable(flow) && named(flow, leg) && belongs(flow, leg) && sameMoney(flow, leg) && (!claimed.has(flow) || netOf(flow, claimed.get(flow)).includes(leg))) : []);
  const joint = (leg) => leg.order.payer && !leg.gotRefs.length && jointRows(leg).length > 0;
  const allJoint = [...payRows.keys()].filter(joint).flatMap(jointRows);
  for (const [leg, rows] of payRows) payRows.set(leg, rows.filter((flow) => !allJoint.includes(flow) || sameMoney(flow, leg)));
  // 付款的各笔：一张单一笔；1对多 没有哪一行是整笔的，一笔拆分一笔，已经用 Reference 对上一部分的是余下的几笔。
  const singles = inOrder([...payRows.keys()].filter((leg) => !joint(leg) && (!leg.gotRefs.length || rest(leg).length)), (leg) => !leg.gotRefs.length, (leg) => leg.order.payer,
    (leg) => !payRows.get(leg).some((flow) => named(flow, leg) && !leg.order.mainIds.includes(flow.recon)), (leg) => !payRows.get(leg).some((flow) => named(flow, leg)), // Reference 就是主对账Id 的，那一行大家都在争，不算它自己的
    (leg) => leg.order.in.rows.length + leg.order.in.murky.length > 0);
  // 付款币种为空的，流水是什么币种都当作相同。
  const paysHere = (flow, leg) => flow.side === leg.side && leg.versions.every((version) => flow.place === version.place && (!version.cur || !flow.cur || flow.cur === version.cur));
  // 1对多 付款的一笔拆分（I31）：流水的单号要是它自己的 Reference，或主对账Id；几笔合成一行的，要对得上其中每一笔。只有一笔的不限。
  const isSplitUp = (leg) => leg.parts.length > 1;
  const isNumbered = (flow, leg, parts) => leg.order.mainIds.includes(flow.recon) || parts.every((part) => part.ref === flow.recon);
  const isWholePayment = (leg) => !leg.gotRefs.length && (picked(leg).length > 0 || payRows.get(leg).some((flow) => paysHere(flow, leg) && either(flow, leg.amount) && (!isSplitUp(leg) || isNumbered(flow, leg, leg.parts))));
  const payNeeds = singles.flatMap((leg) => (!leg.order.broken && isSplitUp(leg) && !isWholePayment(leg) ? rest(leg).map((part) => ({ amount: part.amount, parts: [part] })) : [{ amount: leg.amount, parts: isSplitUp(leg) ? leg.parts : [] }])
    .map((need, index, list) => ({ order: leg.order, leg, ...need, index, parted: list.length > 1 || leg.gotRefs.length > 0 })));
  // 单号是 no 的流水，付的是这张单的多少：1对多 的，no 是哪几笔的 Reference 就是哪几笔，是主对账Id 就是全部；其余的都是整笔。
  const partsOn = (leg, no) => leg.parts.filter((part) => part.ref === no || leg.order.mainIds.includes(no)).map((part) => part.amount);
  const amountOn = (leg, no) => (isSplitUp(leg) ? total(partsOn(leg, no)) : leg.amount);
  // 渠道与订单相同的先配完，再照样配方向、币种相同而渠道不同的（I31、I32）。
  const elsewhere = (flow, leg) => flow.side === leg.side && sameMoney(flow, leg) && !paysHere(flow, leg);
  const payingBy = (near) => {
    const isPayment = (equal) => (flow, need) => (equal === worth && picked(need.leg).includes(flow)) || (near(flow, need.leg) && equal(flow, need.amount) && isNumbered(flow, need.leg, need.parts));
    const isPaymentTotal = (equal) => (flow, list) => list.every((need) => need.parted) && near(flow, list[0].leg) && equal(flow, total(list.map((need) => need.amount))) && isNumbered(flow, list[0].leg, list.flatMap((need) => need.parts));
    return { isExact: isPayment(worth), isTotal: isPaymentTotal(worth), isClose: isPayment(justGross), isCloseTotal: isPaymentTotal(justGross),
      perOrder: (way, need) => need.leg.gotRefs.length > 0 || hasPayment(need.leg, way) };
  };
  const hasPayment = (leg, way) => payNeeds.some((need) => need.leg === leg && way.has(need));
  // 哪几张凑得出这个数（至少两张）：凑得出的每一种都算，合在一起返回。
  const makingUp = (list, wanted, taken = []) => (list.length ? unique([...makingUp(list.slice(1), wanted, [...taken, list[0]]), ...makingUp(list.slice(1), wanted, taken)])
    : taken.length > 1 && total(taken.map(({ amount }) => amount)) === wanted ? taken : []);
  // 几张单合着付的。单号、币种相同（付款币种为空的当作相同），每一张的付款都对得上（isIts）的那几行，合起来正好是这几张单的合计：都算付了款。
  // 不是的，一行一行看是不是其中几张的合计，这几张的付款也都要对得上，加手续费之后的、发生额各凑得出哪几张都算；12 张以内才这样看。返回 [[几张, 几行]]。
  const sharing = (list, free, isIts = belongs) => unique(list.flatMap((leg) => leg.numbers)).flatMap((no) => {
    const own = list.filter((leg) => leg.numbers.includes(no));
    const curs = unique(own.flatMap((leg) => (leg.cur ? [leg.cur] : main.filter((flow) => flow.recon === no).map((flow) => flow.cur))));
    return curs.flatMap((cur) => {
      const some = own.filter((leg) => !leg.cur || leg.cur === cur);
      const rows = main.filter((flow) => usable(flow) && flow.recon === no && flow.cur === cur && flow.side === 'D' && free(flow));
      const whole = rows.filter((flow) => some.every((leg) => isIts(flow, leg)));
      if (some.length > 1 && whole.length && some.every((leg) => leg.amount > 0) && either(summed(whole), total(some.map((leg) => amountOn(leg, no))))) return [[some, whole]];
      return rows.flatMap((flow) => {
        const known = some.filter((leg) => leg.amount > 0 && isIts(flow, leg)).map((leg) => ({ leg, amount: amountOn(leg, no) }));
        if (known.length > 12) return [];
        const made = unique([flow.withFee, flow.amount].filter((value) => value !== null).flatMap((value) => makingUp(known, value)));
        return made.length ? [[made.map(({ leg }) => leg), [flow]]] : [];
      });
    });
  });
  // 依次：还没有付款的几张；凑不上的，带上因为合成一行已经算付了款的；已经认给了别的单、渠道却与那张不同的一行，渠道与几张单都相同的，也算这几张付了款。
  // 后两次凑出来的几张里，都要有还没有付款的。认给了别的单、渠道不同的那一行，正好等于渠道、币种相同的一张单的（加不加手续费都看，1对多 等于其中一笔的也算），那一张也算付了款；
  // 用主对账Id 认给了别的单、那张单自己 Reference 的付款却也在待确认里的那一行也一样，渠道不同的也算。
  const paidTogether = (way, some) => {
    const found = new Map(way);
    const unpaid = () => some.filter(({ leg, index }) => index === 0 && !leg.gotRefs.length && !hasPayment(leg, found));
    const isLeft = (flow) => !claimed.has(flow) && ![...found.values()].includes(flow);
    const isStray = (flow) => claimed.has(flow) && claimed.get(flow).every((leg) => !here(flow, leg));
    const waits = (leg) => main.some((own) => usable(own) && !claimed.has(own) && named(own, leg) && belongs(own, leg) && sameMoney(own, leg));
    const isDoubtful = (flow) => claimed.has(flow) && claimed.get(flow).every((leg) => !named(flow, leg) && waits(leg));
    const joined = legs.filter((leg) => payRows.has(leg) && joint(leg) && some.some((need) => need.leg.numbers.some((no) => leg.numbers.includes(no))));
    for (const [more, free, isIts] of [[[], isLeft], [joined, isLeft], [[], isStray, (flow, leg) => here(flow, leg) && belongs(flow, leg)]]) {
      const open = unpaid();
      for (const [list, flows] of sharing([...open.map(({ leg }) => leg), ...more], free, isIts)) {
        const paid = open.filter(({ leg }) => list.includes(leg));
        if (paid.length) { for (const need of paid) found.set(need, flows[0]); for (const flow of flows) found.set(flow, flow); } // 一张单可能有几行：每一行都记成用过了
      }
      if (free === isStray) for (const need of open) {
        const flow = main.find((item) => usable(item) && ((isStray(item) && here(item, need.leg)) || isDoubtful(item)) && need.leg.numbers.includes(item.recon) && belongs(item, need.leg) && sameMoney(item, need.leg) && dues(need.leg).some((amount) => either(item, amount)));
        if (flow && !found.has(need)) found.set(need, flow);
      }
    }
    return [found];
  };
  const canShare = (flow, { merged, refs, cur }) => merged && refs.includes(flow.recon) && flow.cur === cur; // 收款只有多对1 能几张单合用一行
  // 与这一笔差多少：加不加手续费看近的；这一笔没有金额的排在最后。
  const gapOf = (flow, { amount }) => (Number.isFinite(amount) ? Math.min(...[flow.withFee, flow.amount].filter((value) => value !== null).map((value) => Math.abs(value - amount))) : Infinity);
  // 收款渠道里单号对得上、没有对上的；收款账户名取不出开户地的不限渠道；找到过这一笔的那几行（spotted）在哪个渠道都算。
  const arrivals = (leg, numbers) => loose(all, leg, numbers).filter((flow) => maybeHere(flow, leg) || spottedOf(leg).includes(flow));
  // 样样相同；收款账户名取不出开户地的，除了渠道都相同就算。
  const isSame = (flow, leg, amount, equal = worth) => equal(flow, amount) && (leg.place === null ? flow.side === 'C' && flow.cur === leg.cur : alike(flow, leg));
  // 收款要找的，一笔一项。由我发起、付款在（paid）、又不是轧差合并的才问缺不缺（asked），其余的只占着属于它的那一行；一行都没有的不用占，不过那一行已经归了别的单的也留着：
  // 人工说是它的时，要认得出是换单（I42）。whole：用主对账Id 对上的那一行，整笔。
  // entire：按一笔看的。1对多 用主对账Id 对上的是整笔；还没到的几笔，待确认里有一行正好是合计的，也按一笔看。几笔合成的一行，单号要对得上其中每一笔。
  // apart：那一行已经给了别的单的几张 1对多，改按各笔拆分看。
  const needsWith = (apart, paid) => [...orders].filter((order) => senders.includes(order) || guests.includes(order)).flatMap((order) => {
    const leg = order.in;
    const asked = order.payer && paid(order) && !leg.netted;
    const whole = apart.has(order) ? [] : picked(leg);
    const { mainIds } = order;
    const left = rest(leg);
    const everyRef = leg.parts.length ? unique(left.map((part) => part.ref)) : leg.refs;
    const inCommon = everyRef.filter((ref) => left.every((part) => part.ref === ref));
    const allInOne = !apart.has(order) && left.length > 1 && arrivals(leg, [...inCommon, ...mainIds]).some((flow) => isSame(flow, leg, restTotal(leg)));
    const entire = !leg.parts.length || whole.length > 0 || allInOne;
    const pieces = entire ? [{ refs: inCommon, amount: restTotal(leg) }] : left.map((part) => ({ refs: [part.ref], amount: part.amount }));
    return pieces.map(({ refs, amount }) => {
      const numbers = unique([...refs, ...mainIds]);
      const near = [...arrivals(leg, numbers), ...all.filter((flow) => flow.skip && flow.recon && numbers.includes(flow.recon) && looksLike(flow, leg))];
      return { order, leg, refs, cur: leg.cur, merged: leg.merged, mainIds, amount, asked, whole, entire, ownRefs: entire ? everyRef : refs, rows: unique([...whole, ...near]) };
    }).filter((need) => asked || need.rows.length || all.some((flow) => claimed.has(flow) && [...need.refs, ...mainIds].includes(flow.recon) && belongs(flow, leg) && maybeHere(flow, leg)));
  });
  const isWhole = (flow, need) => need.whole.includes(flow) || isSame(flow, need.leg, need.amount);
  // 只有发生额相等的，算离这一笔最近，仍是金额不符。拆开看的几笔合成一行的也算，单号要对得上每一笔；设为不校验的那一行不这样算。
  const isNearest = (flow, need) => isSame(flow, need.leg, need.amount, justGross);
  const totalled = (equal) => (flow, list) => !flow.skip && list.every((need) => !need.entire && need.rows.includes(flow)) && isSame(flow, list[0].leg, total(list.map((need) => need.amount)), equal);
  const withoutOwn = (need) => !arrivals(need.leg, need.ownRefs).length; // 没有自己 Reference 的流水在待确认里

  // —— 剩下的付款 ——：金额与谁都不等的，只给由我发起、还没有付款的单，一张单一行。
  // 收款还缺着的在先：把它也算作付了款来分收款，缺的比原来多。同一类里先看拿得到渠道、币种相同的行的，再看其余的；每一遍里与剩下的哪一行差得最少的在前（closestFirst，加不加手续费看近的，币种不同的不比）。
  // 一张一张来：前面已经有的都还有（可以换成自己的另一行），它又拿得到一行的，就有。
  const paidBy = (way) => (order) => order.out.gotRefs.length > 0 || (payRows.has(order.out) && joint(order.out)) || hasPayment(order.out, way);
  const lackKnown = new Map(); // 这些单算付了款时，收款缺几笔：金额相等的（几笔合成一行的也算）才不缺，设为不校验的行不算
  const lackCount = (paid) => {
    const key = orders.filter(paid).map((order) => order.no).join('|');
    if (!lackKnown.has(key)) {
      const list = needsWith(new Set(), paid);
      const found = allot(inOrder(list, withoutOwn, (need) => need.asked), { rowsOf: (need) => need.rows, isExact: (flow, need) => !flow.skip && isWhole(flow, need), isTotal: totalled(worth), isShared: () => false, last: (way) => way },
        (_need, flow) => Boolean(flow), onTie);
      lackKnown.set(key, list.filter((need) => need.asked && !found.has(need)).length);
    }
    return lackKnown.get(key);
  };
  const seat = (list, taken = []) => { // 每一项 [笔, 可以用的行] 各拿一行，拿不全的为空
    if (list.length === taken.length) return taken;
    for (const row of list[taken.length][1]) { const full = taken.includes(row) ? null : seat(list, [...taken, row]); if (full) return full; }
    return null;
  };
  const looseOnes = (way, some) => { // 一组一组分；别的组里哪些单付了款，看金额合得上的那几遍（sent）
    const used = [...way.values()];
    const paid = (order) => paidBy(some.some((need) => need.order === order) ? way : sent)(order);
    const list = some.filter(({ leg, index }) => leg.order.payer && !leg.gotRefs.length && index === 0 && !hasPayment(leg, way)).map((need) => ({ need, rows: payRows.get(need.leg).filter((flow) => !used.includes(flow)) })).filter(({ rows }) => rows.length);
    // 1对多 的，与这个单号上的哪一笔、或它们的合计差得最少，就是差多少。
    const apartBy = (flow, { need: { leg } }) => (sameMoney(flow, leg) ? Math.min(...(isSplitUp(leg) ? [...partsOn(leg, flow.recon), amountOn(leg, flow.recon)] : [leg.amount]).map((amount) => gapOf(flow, { amount }))) : Infinity);
    const owed = list.filter(({ need: { order } }) => !order.in.netted && lackCount((other) => other === order || paid(other)) > lackCount(paid));
    const seated = [];
    let rows = [];
    // 先给渠道、币种都相同的那一遍，前面已经有的只能换成自己另一行这样的、金额离它最近的那一行，或不动。
    const closest = (item) => item.rows.find((flow) => apartBy(flow, item) === Math.min(...item.rows.map((other) => apartBy(other, item))));
    for (const some of [owed, list.filter((item) => !owed.includes(item))]) for (const fits of [(flow, leg) => here(flow, leg) && sameMoney(flow, leg), () => true]) {
      const held = new Map(seated.map((item, index) => [item, rows[index]]));
      // 都给了别人的，照这一遍里自己原来最近的那一行差多少，不论前一遍是不是已经给了别人。
      const [turn] = closestFirst(some.filter((item) => !seated.includes(item)), (item) => item.rows.filter((flow) => !rows.includes(flow) && fits(flow, item.need.leg)), apartBy, (item) => item.rows.filter((flow) => fits(flow, item.need.leg)));
      for (const [item, first] of turn) {
        const allowed = (other) => other.rows.filter((flow) => fits(flow, other.need.leg) || flow === closest(other) || flow === held.get(other));
        const full = first ? [first, ...rows] : seat([[item, item.rows.filter((flow) => fits(flow, item.need.leg))], ...seated.map((other) => [other, allowed(other)])]);
        if (full) { seated.unshift(item); rows = full; }
      }
    }
    return new Map([...way, ...seated.map((item, index) => [item.need, rows[index]])]);
  };
  const linksOf = ({ leg }) => [...payRows.get(leg), ...leg.numbers]; // 单号相同的可能是合着付的，要一起看
  const payWith = (last) => allot(payNeeds, { rowsOf: (need) => payRows.get(need.leg), linksOf, ...payingBy(paysHere), further: [payingBy(elsewhere)], pooled: paidTogether, isShared: () => false, last }, (need, _flow, way) => hasPayment(need.leg, way), onTie);
  const sent = payWith((way) => way);
  const payments = payWith(looseOnes);
  const isPaid = paidBy(payments);

  // —— 缺买入方流水 ——
  // 几笔正好合成的一行（way 里都算到它上面），这几笔都到了。
  const situation = (need, flow, way) => {
    if (!flow) return need.leg.place !== null && ![...main, ...imported].some((item) => here(item, need.leg)) ? 'channel-absent' : 'row-absent';
    if (flow.skip) return 'skipped';
    const mates = [...way].filter(([other, row]) => other.leg === need.leg && row === flow).map(([other]) => other);
    return isWhole(flow, need) || (mates.length > 1 && totalled(worth)(flow, mates)) ? '' : 'mismatch';
  };
  const splitUp = (need) => need.entire && need.leg.parts.length > 1;
  const arrivedWhole = (need, flow) => Boolean(flow) && isWhole(flow, need) && !(flow.skip && !withoutOwn(need)); // 整笔到了，不用拆开看
  const apart = new Set();
  let needs;
  let receipts;
  let choices; // 缺不缺说得准、算给哪一行都行的：笔 → 可能的几行
  for (let again = true; again;) {
    needs = needsWith(apart, isPaid);
    choices = new Map();
    // 同样合规的几种分法里，1对多 的单分没分到整笔，决定要不要拆开看，也算后果不同。
    receipts = allot(inOrder(needs, withoutOwn, (need) => need.asked),
      { rowsOf: (need) => need.rows, isExact: isWhole, isTotal: totalled(worth), isClose: isNearest, isCloseTotal: totalled(justGross), isShared: canShare, isAlike: (flow, need) => flow.cur === need.cur, gapOf },
      (need, flow, way) => [situation(need, flow, way), splitUp(need) && !arrivedWhole(need, flow)], onTie, (need, rows) => choices.set(need, rows));
    const lost = needs.filter((need) => splitUp(need) && !arrivedWhole(need, receipts.get(need)));
    for (const need of lost) apart.add(need.order);
    again = lost.length > 0;
  }
  const stateOf = (need) => situation(need, receipts.get(need), receipts);
  const lacking = needs.filter((need) => need.asked && stateOf(need));
  const missing = lacking.map((need) => [need.order.no, stateOf(need), need.amount, need.refs.join('/')]);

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
    // 这个单号已经对上别的流水，这一行与它、与订单或与其中对上了的那一笔拆分金额相同（加不加手续费都看）：多出来的。方向、币种、金额认不出的当作相同。
    // 1对多 还差几笔、单号是主对账Id 的：先看加手续费之后的金额，再看发生额，先碰上还没到的哪一笔就不是重复，先碰上已经到了的才是。
    const unread = !['C', 'D'].includes(flow.side);
    const known = (leg) => [leg.amount, ...leg.rows.flatMap((row) => [row.amount, row.withFee]), ...leg.gotRefs.flatMap((ref) => { const own = leg.parts.filter((part) => part.ref === ref).map((part) => part.amount); return [...own, total(own)]; })];
    const isAgain = (leg) => {
      const due = waiting(leg).includes(flow.recon) ? rest(leg) : [];
      if (waiting(leg).includes(flow.recon) && (!leg.gotRefs.length || unread || due.some((part) => part.ref === flow.recon))) return false;
      if (unread) return true;
      for (const value of [flow.withFee, flow.amount]) if (value !== null) { if (due.some((part) => part.amount === value)) return false; if (known(leg).includes(value)) return true; }
      return false;
    };
    const surplus = about.filter((leg) => leg.rows.length && (unread ? !flow.typeSide || flow.typeSide === leg.side : flow.side === leg.side) && (!flow.cur || flow.cur === leg.cur) && (flow.typeSide || maybeHere(flow, leg)) && isAgain(leg));
    // 用 Reference 的几行只差手续费，其中哪张单已经用主对账Id 对上了这几行以外的流水：这几行合起来是多出来的。
    const extra = unique([...surplus, ...[...feeGroups].filter(([, rows]) => rows.includes(flow)).flatMap(([group, rows]) => group.legs.filter((leg) => leg.byMain && !rows.includes(leg.byMain)))]);
    // 还没找到、像是这一行的收款：渠道对得上的单优先（near）；在别的渠道里找到过这一行的也算（traced）：分不清是哪一行的，和 spotted。
    const wanting = about.filter((leg) => leg.side === 'C' && waiting(leg).includes(flow.recon) && belongs(flow, leg));
    const near = wanting.some((leg) => here(flow, leg)) ? wanting.filter((leg) => maybeHere(flow, leg)) : wanting;
    const traced = about.filter((leg) => leg.side === 'C' && !near.includes(leg) && (leg.murky.includes(flow) || spottedOf(leg).includes(flow)));
    const likely = [...near, ...traced];
    const ours = likely.filter((leg) => leg.order.payer);
    const isOurs = ours.length > 0 || extra.some((leg) => leg.side === 'C' && leg.order.payer);
    const byMe = isOurs || about.some((leg) => leg.order.payer && spottedOf(leg).includes(flow)); // 由我发起的单，找到过的那一行在哪个渠道都列出来，补导的也列
    if (flow.src === 1 && !byMe) continue;
    const expected = about.filter((leg) => waiting(leg).includes(flow.recon) && looksLike(flow, leg));
    const nets = netOf(flow);
    const before = priorOf(flow);
    const gone = Boolean(before) && !(ours.length ? likely : about.filter((leg) => belongs(flow, leg))).some((leg) => before.includes(leg.order.no)); // 以前归了别的单
    // 金额正好是等着的一笔、别的也都相同的流水，比等着的还多：有一行是多出来的（I21），只看渠道对得上的几张。数两遍：
    // 这个单号上，等着的是 Reference 的各笔拆分与同一 Reference 的合计，或主对账Id 的各笔拆分与它们的合计；这几张单的单号合起来，别的单也在等的单号不算。内容有几份、收款金额不同的单，
    // 说不准等的是多少，渠道、方向、币种相同的流水只要不止一行，不论金额都算多出来。
    const allDue = (leg) => { const list = rest(leg).map((part) => part.amount); return list.includes(restTotal(leg)) ? list : [...list, restTotal(leg)]; };
    const waits = near.flatMap((leg) => {
      const own = rest(leg).filter((part) => part.ref === flow.recon).map((part) => part.amount);
      return own.length && !leg.order.mainIds.includes(flow.recon) ? own : allDue(leg);
    });
    const sums = groups.filter((group) => group.ref === flow.recon && group.side === 'C' && group.cur === flow.cur).map((group) => group.wanted).filter((sum) => !waits.includes(sum));
    const ownNumbers = unique(near.flatMap(waiting)).filter((no) => no === flow.recon || orders.every((order) => near.includes(order.in) || !waiting(order.in).includes(no)));
    const twins = (numbers) => all.filter((other) => usable(other) && numbers.includes(other.recon) && other.place === flow.place && other.side === flow.side && other.cur === flow.cur);
    const tooMany = (numbers, due) => due.some((amount) => either(flow, amount) && due.filter((item) => item === amount).length < twins(numbers).filter((other) => either(other, amount)).length);
    const isUnsure = near.some((leg) => leg.versions.some((version) => version.amount !== leg.amount));
    const crowded = tooMany([flow.recon], [...waits, ...sums]) || tooMany(ownNumbers, near.flatMap(allDue)) || (isUnsure && [[flow.recon], ownNumbers].some((numbers) => twins(numbers).length > 1));
    if (!related.length || (!flow.typeSide && !extra.length && !expected.length && !nets.length)) continue;
    const said = about.filter((leg) => named(flow, leg));
    const targets = unique(ours.map((leg) => leg.order.target));
    const sure = targets.length === 1 && ours.length === likely.length && !extra.length && !nets.length && !gone && !crowded && near.length > 0 && near.every((leg) => alike(flow, leg)) && !ours.some((leg) => leg.netted);
    // 只因为手续费没有对上的（I46）：这个 Reference 的一组合起来，几张单都还没有着落、算进来的流水没有归了别的单的、这一行的渠道与几张单都相同；或单号是主对账Id、渠道也相同的整笔（用 Reference 对上过
    // 几笔的、已经有几行正好相等分不清的都不算）。正好是 1对多 还没到的哪一笔、或它们合计的，本来就不自动算（I41），不归到这一类。
    const onlyFee = [...feeGroups].some(([group, rows]) => rows.includes(flow) && rows.every((item) => !claimed.has(item)) && group.legs.every((leg) => !picked(leg).length && here(flow, leg)))
      || about.some((leg) => leg.order.mainIds.includes(flow.recon) && !leg.gotRefs.length && !leg.murky.length && alike(flow, leg) && justGross(flow, leg.amount));
    const isDue = about.some((leg) => leg.gotRefs.length && rest(leg).length && leg.order.mainIds.includes(flow.recon) && flow.side === leg.side && flow.cur === leg.cur && here(flow, leg) && dues(leg).some((amount) => either(flow, amount)));
    let reason = onlyFee && !isDue ? 'transfer-fee' : 'transfer-mismatch';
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
        // 渠道核对不了的，原因写那个；几张单的原因不同时，写哪一个都行。
        const why = [transferVerdict.reason].flat();
        return answer('pending', !why.includes('account-name') ? 'not-transfer-type' : why.length > 1 ? [...why, 'not-transfer-type'] : why, ...(transferVerdict.reason ? [] : transferVerdict.kind === 'plain' ? [NATURES[wanted][0]] : [NATURES[wanted][1], transferVerdict.fx]));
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
  // 已经到了的收款，它的流水人工认定不是的，重新算缺；填的换汇渠道不是它的、却是单号对得上的另一张单的，也换过去。没动过的流水正好还是那一笔的，照样算到了。
  // 填好了又没有着落的流水，一行抵一笔缺的；同一张单缺的几笔合成一行的，一行抵这几笔。
  const after = (adjusted) => {
    const changes = new Map(adjusted.map((item) => [byId.get(item.bizId), item]));
    const isFilled = (flow) => { const { action, fundType, fxChannel } = changes.get(flow); const { name, isFx } = natureOf(fundType); return action !== '由发起方回填' && name === 'in' && isFx && fxChannel !== ''; };
    const isDenied = (flow) => { const { action, fundType } = changes.get(flow); if (action === '保持原值') return flows.has(flow.id) && flows.get(flow.id).outcome === 'pending' && !isFilled(flow); return action !== '' || natureOf(fundType).name !== 'in'; };
    // 填的换汇渠道说明它是哪几张单的（meantBy，不论缺不缺、渠道对不对得上）。哪张的都不是的为空，不论。
    const saidBy = new Map([...changes.keys()].filter(isFilled).map((flow) => [flow, meantBy(flow, 'C', changes.get(flow).fxChannel)]));
    const sameFx = (flow, { order }) => ['', changes.get(flow).fxChannel].includes(order.fill); // 就是这张单自己的换汇渠道
    const isIts = (flow, need) => !saidBy.get(flow).length || saidBy.get(flow).includes(need.order); // 说的是它，或多对1 里与它合用一行的
    // 币种不同的：这个单号另有同币种的收款（不管是谁发起的）时，不能是这一笔；没有的听人工的。
    const sameElsewhere = (flow) => orders.some(({ legs }) => { const into = legs.find((leg) => leg.side === 'C'); return (into.numbers.includes(flow.recon) || legs.some((leg) => leg.nets.includes(flow.recon))) && into.versions.some((version) => version.cur === flow.cur); });
    // 渠道：收款渠道，或找到过的那一行所在的渠道（用主对账Id 找到的，和 spotted）。
    const canBe = (flow, need, rows = []) => [...need.refs, ...need.mainIds].includes(flow.recon) && (maybeHere(flow, need.leg) || [...picked(need.leg), ...spottedOf(need.leg), ...rows].some((row) => row.place === flow.place)) && (!flow.cur || flow.cur === need.cur || !sameElsewhere(flow));
    // 哪些流水对着哪几笔已经到了的收款：用 Reference 对上的是一组对一组，其余一行对着算到它上面的那几笔。
    // 1对多 的一笔拆分一条，同一个 Reference 的几笔也分开；付款不在的、别人发起的（asked 为假）也占着它那一行，只是不问缺不缺。
    const byReference = groups.filter((group) => group.done && group.side === 'C').map((group) => ({ isGroup: true, flows: [...claimed.keys()].filter((flow) => flow.recon === group.ref && claimed.get(flow).some((leg) => group.legs.includes(leg) && leg.gotRefs.includes(group.ref))),
      needs: group.legs.filter((leg) => leg.order.payer || guests.includes(leg.order)).flatMap((leg) => leg.parts.filter((part) => part.ref === group.ref).map((part) => ({ order: leg.order, leg, refs: [group.ref], cur: leg.cur, merged: leg.merged, mainIds: leg.order.mainIds, first: false,
        amount: part.amount, asked: leg.order.payer && isPaid(leg.order) }))) }));
    const arrivedNeeds = needs.filter((need) => !stateOf(need));
    const byPart = (need) => (need.entire && need.leg.parts.length > 1 ? rest(need.leg).map((part) => ({ ...need, refs: [part.ref], ownRefs: [part.ref], amount: part.amount })) : [need]).map((item) => ({ ...item, first: withoutOwn(item) }));
    const byRow = unique(arrivedNeeds.map((need) => receipts.get(need))).map((flow) => ({ flows: [flow], needs: arrivedNeeds.filter((need) => receipts.get(need) === flow).flatMap(byPart) }));
    const units = [...byReference, ...byRow];
    for (const [flow] of claimed) if (flow.side === 'C' && !units.some((unit) => unit.flows.includes(flow))) units.push({ flows: [flow], needs: [] });
    for (const unit of units) for (const need of unit.needs) Object.assign(need, { unit, status: 'rejected' });
    const isExact = (flow, need) => flow.cur === need.cur && worth(flow, need.amount);
    const isClose = (flow, need) => flow.cur === need.cur && justGross(flow, need.amount);
    const totalBy = (equal) => (flow, list) => equal(flow, { ...list[0], amount: total(list.map((need) => need.amount)) }) && list.every((need) => [...need.refs, ...need.mainIds].includes(flow.recon));
    const isTotal = totalBy(isExact);
    const isCloseTotal = totalBy(isClose);
    // 没有否掉的：没动过的，同一组里的，或没有算到哪一笔收款上、还在待确认里的；人工改成普通调拨入的。填好的另算（free）。
    const isPlain = (flow) => changes.has(flow) && natureOf(changes.get(flow).fundType).name === 'in' && !isFilled(flow) && !isDenied(flow);
    const isWaiting = (flow) => !units.some((unit) => unit.flows.includes(flow)) && (isPlain(flow) || (flows.has(flow.id) && flows.get(flow.id).outcome === 'pending'));
    const still = all.filter((flow) => flow.side === 'C' && (!changes.has(flow) || isPlain(flow)));
    // 同一组里照原样再填一遍的，与没动过一样，先用它。
    const again = (need) => need.unit.flows.filter((flow) => changes.has(flow) && !isDenied(flow) && isFilled(flow) && canBe(flow, need) && sameFx(flow, need));
    const vague = new Set(); // 分法不止一种、后果也不同的各笔
    const doubt = (list) => { for (const need of list) vague.add(need); };
    // 不问缺不缺、还没有收款的单：人工填的是它的换汇渠道时，那一行就是它的，不算到别的单上。
    const idle = needs.filter((need) => !need.asked && stateOf(need)).map((need) => ({ ...need, status: 'rejected', first: withoutOwn(need) }));
    const lost = [...lacking.map((need) => ({ ...need, status: stateOf(need), first: withoutOwn(need) })), ...idle];
    // 填的是另一张单的，不是原来算到的哪一张的：换过去，不管那一张缺不缺。单号与我的单都不相同的（needs 为空）不管。用 Reference 对上的一组，登记的几张单都是原来算到的，其中有的不在 needs 里。
    const took = (flow) => orders.filter((order) => claims.includes(`${flow.id}|${order.no}|C`));
    const isLeaving = (unit) => (flow) => unit.needs.length > 0 && changes.has(flow) && !isDenied(flow) && isFilled(flow) && saidBy.get(flow).length > 0 && !unit.needs.some((need) => sameFx(flow, need))
      && !(unit.isGroup && took(flow).some((order) => saidBy.get(flow).includes(order)));
    const gone = units.filter((unit) => unit.flows.some((flow) => (changes.has(flow) && isDenied(flow)) || isLeaving(unit)(flow)));
    const leaving = gone.flatMap((unit) => unit.flows.filter(isLeaving(unit)));
    const opened = gone.flatMap((unit) => unit.needs);
    const kept = allot(opened, { rowsOf: (need) => [...again(need), ...still.filter((flow) => canBe(flow, need) && (need.unit.flows.includes(flow) || isWaiting(flow)))], isExact, isTotal, isShared: () => false, isAlike: () => false, isOther: () => false },
      (_need, flow) => Boolean(flow), doubt);
    const open = [...lost, ...opened.filter((need) => !kept.has(need))];
    const free = [...changes.keys()].filter((flow) => flow.recon && isFilled(flow) && ![...kept.values()].includes(flow) && !units.some((unit) => unit.flows.includes(flow) && !gone.includes(unit)));
    const tiedRows = new Set(); // 填好的流水里，算给哪一笔都行的
    // 重复到账：填好的一行正好等于已经到了的哪一笔、算作它的哪一行流水（加不加手续费都看），或到了的几笔的合计：同一张单的，其中同一个 Reference 的，几张单共用一个 Reference 的。
    // 单号、币种相同的几行，单号是到了的那一笔的 Reference 的，合起来看也一样（I33）：没有填好、还没有着落的（mates）也算进合计。
    // 填的是谁的换汇渠道都一样，不拿去抵金额不同的缺口；加上手续费就等于的，只有发生额相等的缺口也不抵，填的说的是别的单、不是到了的那一张的除外（isHis）。
    // 这次刚抵上的（way）也算已经到了：只算金额正好相等的（含几笔的合计）、只有发生额相等的；多对1 几张一起抵、金额不等的那一行，不知道是谁的，不算。
    const came = [...units.filter((unit) => !gone.includes(unit)).flatMap((unit) => unit.needs.map((need) => ({ need, rows: unit.flows }))), ...[...kept].map(([need, flow]) => ({ need, rows: [flow] }))];
    const both = (flow) => [flow.withFee, flow.amount].filter((value) => value !== null);
    const others = still.filter((flow) => isWaiting(flow) && ![...kept.values()].includes(flow));
    const isRepeat = (values, isHis) => (flow, way) => {
      const isPooled = ([need, row]) => canShare(row, need) && !isExact(row, need) && !isClose(row, need);
      const received = [...came, ...[...way].filter((pair) => !isPooled(pair)).map(([need, row]) => ({ need, rows: [row] }))];
      const sumOf = (list) => total(list.map(({ need }) => need.amount));
      const mates = [...free, ...others].filter((other) => other.recon === flow.recon && other.cur === flow.cur && other.amount !== null);
      // some：一行，或合起来看的几行。它们都能是到了的哪一笔的：渠道对得上，或与算作它的那一行同一个渠道。
      return [[flow], ...(mates.length > 1 && mates.includes(flow) ? [mates] : [])].some((some) => {
        const own = values(some.length > 1 ? summed(some) : flow);
        const isLinked = ({ need, rows }) => (some.length === 1 || need.refs.includes(flow.recon)) && some.every((row) => canBe(row, need, rows) && (!changes.has(row) || !isFilled(row) || isHis(row, need)) && (!row.cur || row.cur === need.cur));
        const isOne = (item) => isLinked(item) && [item.need.amount, ...item.rows.flatMap(both)].some((value) => own.includes(value));
        const isSum = (list, numbersOf) => list.length > 1 && own.includes(sumOf(list)) && list.some(isLinked) && list.every(({ need }) => numbersOf(need).includes(flow.recon));
        const allNumbers = (need) => [...need.refs, ...need.mainIds];
        return received.some(isOne) || received.some(({ need }) => isSum(received.filter((item) => item.need.order === need.order), allNumbers)
          || isSum(received.filter((item) => item.need.order === need.order && item.need.refs.join('/') === need.refs.join('/')), allNumbers)) || isSum(received.filter(({ need }) => need.refs.includes(flow.recon) && need.cur === (flow.cur || need.cur)), (need) => need.refs);
      });
    };
    const cameExactly = isRepeat((flow) => [flow.withFee].filter((value) => value !== null), isIts);
    const cameEither = isRepeat(both, () => true);
    // 单号相同的要一起看：别的单刚抵上的也算已经到了。
    const way = allot(inOrder(open, (need) => need.asked, (need) => need.first), { rowsOf: (need) => free.filter((flow) => canBe(flow, need) && isIts(flow, need)), linksOf: (need) => [...need.refs, ...need.mainIds], isFirst: (flow, need) => !saidBy.get(flow).length || sameFx(flow, need),
      isExact: (flow, need) => isExact(flow, need) && isIts(flow, need), isTotal: (flow, list) => isTotal(flow, list) && isIts(flow, list[0]),
      isClose: (flow, need, before) => isClose(flow, need) && isIts(flow, need) && !cameExactly(flow, before), isCloseTotal: (flow, list, before) => isCloseTotal(flow, list) && isIts(flow, list[0]) && !cameExactly(flow, before),
      isShared: (flow, need, before) => canShare(flow, need) && !cameEither(flow, before), isAlike: (flow, need, before) => flow.cur === need.cur && !cameEither(flow, before), gapOf, isOther: (flow, _need, before) => !cameEither(flow, before) },
    (_need, flow) => Boolean(flow), doubt, (_need, rows) => { for (const flow of rows) tiedRows.add(flow); });
    // 几笔收款算给哪几行都行的，人工否掉了其中一行：重新算缺的是哪一张说不准，单号连着的几张单也就都说不准。只有自己在用的几行，否掉哪一行都一样。
    // 重新算缺的那一笔也能是这几行里哪一行的，同样说不准。
    const usersOf = (flow) => arrivedNeeds.filter((need) => (choices.get(need) || [receipts.get(need)]).includes(flow));
    const either = arrivedNeeds.filter((need) => (choices.get(need) || []).some((flow) => changes.has(flow)) && choices.get(need).some((flow) => usersOf(flow).length > 1));
    const movable = arrivedNeeds.flatMap((need) => (choices.get(need) || []).filter(Boolean).map((flow) => [need.order, flow]));
    const swaps = opened.filter((need) => movable.some(([order, flow]) => order !== need.order && canBe(flow, need)));
    const doubtful = connected([...either, ...swaps, ...vague].map((need) => need.order));
    const maybe = either.filter((need) => need.asked && !gone.some((unit) => unit.flows.includes(receipts.get(need)))).flatMap(byPart).map((need) => ({ ...need, status: 'rejected' }));
    const isUnsure = ({ order }) => doubtful.has(order) || unsure.orders.has(order.no);
    // 从一张单换到另一张单的：归到它抵上的那几笔；一笔都没抵上的，归到填的换汇渠道对得上的那几张。抵的还是原来那几张的（多对1 里填了另一张的换汇渠道，金额却正好是原来那一张的），等于没有换。
    const before = (flow) => units.find((unit) => unit.flows.includes(flow)).needs.map((need) => need.order);
    const movedTo = new Map(leaving.map((flow) => [flow, open.filter((need) => way.get(need) === flow).map((need) => need.order)])
      .filter(([flow, taken]) => !taken.length || taken.some((order) => !before(flow).includes(order))).map(([flow, taken]) => [flow, taken.length ? taken : saidBy.get(flow)]));
    // 没有换，但几张单用主对账Id 各自都对得上这一行、只够算一张的：填的换汇渠道是其中哪几张的，就只归那几张。用 Reference 合在一起对上的不收窄。
    for (const unit of units.filter((item) => item.needs.length && !item.isGroup)) for (const flow of unit.flows) {
      if (!changes.has(flow) || !isFilled(flow) || leaving.includes(flow)) continue;
      const chosen = took(flow).filter((order) => saidBy.get(flow).includes(order));
      if (chosen.length && chosen.length < took(flow).length) movedTo.set(flow, chosen);
    }
    return {
      receipts: [...open.filter((need) => need.status !== 'rejected' || need.asked), ...maybe].map((need) => [need.order.no, need.status, need.amount, need.refs.join('/'), isUnsure(need) ? null : way.has(need)]),
      settled: settled(adjusted, movedTo),
      vague: new Set([...changes.keys()].filter((flow) => tiedRows.has(flow) || [...doubtful, ...orders.filter((order) => unsure.orders.has(order.no))].some((order) => order.numbers.includes(flow.recon))).map((flow) => flow.id))
    };
  };
  // 单号在这个方向上对得上哪几张单：Reference 只算它自己那一笔，主对账Id 两边都算，轧差合并的净额方向可能相反，也都算。
  const linkedTo = (flow, side) => orders.filter((order) => order.legs.some((leg) => leg.nets.includes(flow.recon) || (leg.side === side && leg.numbers.includes(flow.recon))));
  // 其中填的换汇渠道说的是哪几张：付款渠道的换汇渠道相同、或定不下来的；多对1 的 Reference 是几张单合用一行（币种也要与流水相同），说的是其中一张就是说它们几张。一张都不是的为空。
  const meantBy = (flow, side, fx) => {
    const linked = linkedTo(flow, side);
    const said = linked.filter((order) => ['', fx].includes(order.fill));
    const mates = linked.filter((order) => order.legs.some((leg) => leg.side === side && leg.merged && leg.refs.includes(flow.recon) && leg.versions.some((version) => version.cur === flow.cur)));
    return linked.filter((order) => said.includes(order) || (mates.includes(order) && mates.some((mate) => said.includes(mate))));
  };
  // —— 确认后登记的归属（I16）——：按最后的去向。没处理的待确认、待确认而保持原值的都不登记；改成别的资金性质的去掉；从一张单换到另一张的、从几张单里认定了哪几张的（movedTo），登记那几张，
  // 不是待确认而保持原值的也会换；其余改成调拨的，原来就归到这个方向的不变，不然登记到这个方向上单号对得上的单：几张合计正好等于这一笔的都登记（同 §4.10）；不等的，填的换汇渠道说得清是哪几张的
  // 只登记那几张，说不清、或不是换汇的，每一张都登记。
  const settled = (adjusted, movedTo) => all.filter((flow) => flows.has(flow.id) || adjusted.some((item) => item.bizId === flow.id)).flatMap((flow) => {
    const change = adjusted.find((item) => item.bizId === flow.id);
    const auto = claims.filter((item) => item.startsWith(`${flow.id}|`));
    const waited = flows.has(flow.id) && flows.get(flow.id).outcome === 'pending';
    const movedOver = (side) => unique(movedTo.get(flow).map((order) => `${flow.id}|${order.no}|${side}`));
    if (!change || change.action === '保持原值') return waited ? [] : auto.length && movedTo.has(flow) ? movedOver('C') : auto;
    if (change.action) return auto;
    const side = { in: 'C', out: 'D' }[natureOf(change.fundType).name];
    const kept = auto.filter((item) => item.endsWith(`|${side}`));
    if (side && movedTo.has(flow)) return movedOver(side);
    if (!side || !flow.recon || kept.length) return kept;
    const linked = linkedTo(flow, side);
    const sideOf = (order) => order.legs.find((leg) => leg.side === side);
    const isAll = linked.length > 1 && linked.every((order) => !order.broken && sideOf(order).cur === flow.cur) && worth(flow, total(linked.map((order) => sideOf(order).amount)));
    const meant = !isAll && natureOf(change.fundType).isFx && change.fxChannel ? meantBy(flow, side, change.fxChannel) : [];
    return (meant.length ? meant : linked).map((order) => `${flow.id}|${order.no}|${side}`);
  });
  return { flows, missing, claims, unsure, after };
}

module.exports = { allotments, referenceRun };
