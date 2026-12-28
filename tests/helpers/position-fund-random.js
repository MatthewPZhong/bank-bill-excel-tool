'use strict';

// 平盘资金性质校验·随机造一组互相有关联的输入（只给测试用）：大多数对得上，其余随机弄错一处。渠道、单号、金额均为虚构。
const D = require('../../src/backend/position-recon/fund-nature/definitions');
const { num, bankRow, transferRow, repairRow, inboundRow, outboundRow, payoutRow } = require('./position-fund-nature');

function randomizer(seed) {
  let state = seed >>> 0;
  const next = () => { state = (state + 0x6D2B79F5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { chance: (share) => next() < share, pick: (list) => list[Math.floor(next() * list.length)], int: (max) => Math.floor(next() * max) };
}

// 我负责 FX-A、FX-B；FX-C 是别人的；FX-D 不在分工表里；JPM-US 没有映射；BNP-AU 对应两个换汇渠道（其中一个是我的）。
const MAPPING = [['HSBC', 'SG', 'FX-A'], ['SCB', 'GB', 'FX-B'], ['UBS', 'LU', 'FX-C'], ['DB', 'US', 'FX-D'], ['BNP', 'AU', 'FX-A'], ['BNP', 'AU', 'FX-C']]
  .map(([bank, region, fxChannel]) => ({ bank, region, fxChannel }));
const PLACES = ['HSBC-SG', 'HSBC-SG', 'SCB-GB', 'UBS-LU', 'UBS-LU', 'DB-US', 'JPM-US', 'BNP-AU'];
const RARE_PLACE = 'CITI-US'; // 只有少数单在这里收款，对账单里常常一行都没有
const fxOf = (place) => MAPPING.find((row) => `${row.bank}-${row.region}` === place)?.fxChannel || null;
const CODES = ['USD', 'USD', 'HKD', 'CNY', 'CNH'];
const AMOUNTS = [100, 200, 300, 500.25, 1000];
const TYPES = ['Inbound', 'Inbound&FX', 'Wire Return', 'WireReturn&FX', 'outbound', 'Outbound&FX', 'Ach Return', 'AchReturn&FX', 'Test', 'Others', 'Others&FX', 'Revenue Clear', 'Reversal', 'Reversal&FX',
  'FX-buy', 'FX-sell', 'HX-in', '', 'Strange&FX', 'fundtransfer-in', 'Fundtransfer-in&FX', 'FundTransfer-out', 'Fundtransfer-out&FX-split'];
const OPPOSITE = { 'FundTransfer-in': 'Fundtransfer-in&FX', 'FundTransfer-out': 'Fundtransfer-out&FX' };

function randomTables(seed, { orders = 26, others = 60 } = {}) {
  const { chance, pick, int } = randomizer(seed);
  const transfer = [];
  const repair = [];
  const flows = [];
  const prior = [[], [], []]; // 以前的三个批次，新的在前
  const place = (value) => { const [channel, region] = value.split('-'); return { channel, region }; };
  // 一笔调拨对应的一行流水：多数正确，随机弄错渠道、币种、金额、方向、FundType、已有的换汇渠道。pay：付款渠道，有的行已经填好它的换汇渠道。
  const flowFor = (side, at, currency, amount, recon, pay = '') => {
    const plain = side === 'out' ? 'FundTransfer-out' : 'FundTransfer-in';
    // 手续费多数加上才与调拨单相等，三成只有发生额相等；偶尔是负数、认不出，或加上后为负。
    const fee = chance(0.25) ? pick([5, 5, 5, -5]) : null;
    let value = fee && chance(0.7) ? Math.round((amount - fee) * 100) / 100 : amount;
    if (chance(0.06)) value += 1;
    const flipped = chance(0.03);
    const where = place(chance(0.05) ? pick(PLACES) : at);
    const row = { biz: `F${seed}-${flows.length}`, ...where, type: chance(0.06) ? pick(TYPES) : side === 'in' && chance(0.14) ? 'Inbound' : chance(0.35) ? OPPOSITE[plain] : plain, currency: chance(0.04) ? pick(CODES) : currency, recon, fee, fx: chance(0.15) ? pick(['FX-A', 'FX-B', 'FX-C']) : pay && chance(0.1) ? fxOf(pay) : null };
    row[(side === 'out') !== flipped ? 'debit' : 'credit'] = value;
    if (chance(0.04)) row['Extra Fee'] = pick(['N/A', '-99999']);
    // 借贷两列都有金额（判不出方向），或币种是空的。
    if (chance(0.015)) row[(side === 'out') !== flipped ? 'credit' : 'debit'] = 7;
    if (chance(0.015)) row.currency = null;
    flows.push({ row, buyer: chance(side === 'in' ? 0.3 : 0.04) }); // 付款偶尔也在补导的里：不算付了款
    for (const batch of prior) if (chance(0.04)) batch.push({ bizId: row.biz, orderNo: `T${int(orders)}` }, ...(chance(0.3) ? [{ bizId: row.biz, orderNo: `T${int(orders)}` }] : []));
    // 重复付款、重复到账：照样再来一行，或手续费写法不同、到手一样多的一行。
    if (chance(0.05)) flows.push({ row: { ...row, biz: `F${seed}-${flows.length}`, ...(chance(0.5) ? { [(side === 'out') !== flipped ? 'debit' : 'credit']: amount, fee: null } : {}) }, buyer: side === 'in' && chance(0.5) });
  };
  const mergedRefs = [];
  const singleRefs = [];
  const made = [];
  for (let index = 0; index < orders; index += 1) {
    const no = `T${index}`;
    // 与前面某张单共用主对账Id，币种、金额多半也相同。
    const twin = index && chance(0.2) ? pick(made) : null;
    const out = twin && chance(0.9) ? twin.out : [pick(CODES), pick(AMOUNTS)];
    const into = twin && chance(0.8) ? twin.into : chance(0.3) ? [...out] : [pick(CODES), pick(AMOUNTS)];
    const [pay, recv] = [twin && chance(0.8) ? twin.pay : pick(PLACES), twin && chance(0.7) ? twin.recv : chance(0.12) ? RARE_PLACE : pick(PLACES)];
    const main = twin ? twin.main || (twin.main = `M${twin.no}`) : chance(0.03) ? `N${int(4)}` : chance(0.55) ? `M${chance(0.1) ? int(orders) : index}` : '';
    const order = { no, main, pay, recv, out, into };
    made.push(order);
    if (chance(0.03)) order.付款账户名 = '主体';
    if (chance(0.02)) order.收款币种 = null;
    transfer.push(transferRow(order));
    if (chance(0.1)) transfer.push(transferRow({ ...order, 账单文件ID: 'F2' }));
    if (chance(0.03)) transfer.push(transferRow({ ...order, 手续费: '9' }));
    // 同一订单号另有一行，收付款整个对调，或渠道、币种不同；排在前面或后面。
    if (chance(0.05)) {
      const other = transferRow(chance(0.5) ? { ...order, pay: recv, recv: pay, out: into, into: out } : { ...order, pay: pick(PLACES), recv: pick(PLACES), out: [pick(CODES), out[1]], into: [pick(CODES), into[1]] });
      if (chance(0.5)) transfer.push(other); else transfer.splice(transfer.length - 1, 0, other);
    }
    for (const [side, at, [currency, amount]] of [['out', pay, out], ['in', recv, into]]) {
      const kind = twin && chance(0.5) ? (side === 'in' && chance(0.4) ? 80 : 0) : int(100);
      // Reference 偶尔就是主对账Id，或与别的单共用一个占位的（不分出入、币种、渠道），或与别的单轧差合并的相同。
      const refOf = (usual) => (chance(0.05) && main ? main : chance(0.05) ? `K${int(3)}` : chance(0.03) ? `N${int(4)}` : usual);
      const add = (values) => { const row = repairRow({ no, side, currency, amount, ...values }); repair.push(row); if (chance(0.05)) repair.push([...row]); };
      const flow = (recon, value = amount) => { if (chance(at === RARE_PLACE ? 0.12 : 0.85)) flowFor(side, at, currency, value, recon, pay); };
      // 有 Reference 的，偶尔另有一行带主对账Id 的流水。
      if (main && kind >= 20 && chance(0.12)) flow(main);
      if (kind < 20) { if (main) flow(main); } else if (kind < 58) {
        // 两张 1对1 偶尔共用一个 Reference：不是合成一行，各要各的。
        const known = singleRefs.find((item) => item.side === side && item.currency === currency && item.at === at && chance(0.3));
        const ref = known ? known.ref : refOf(`R${no}${side}`);
        singleRefs.push({ side, currency, at, ref });
        add({ ref, type: pick(['1对1', '0']) });
        flow(ref);
      } else if (kind < 74) {
        // 多对1：与前面某张同方向、同币种的单合到一行。
        const known = mergedRefs.find((item) => item.side === side && item.currency === currency && item.at === at && chance(0.7));
        const target = known || { side, currency, at, ref: `G${no}${side}`, amount: 0 };
        if (!known) mergedRefs.push(target);
        target.amount += amount;
        add({ ref: target.ref, type: '多对1' });
      } else if (kind < 86) {
        // 1对多：拆成两到四笔，有的几笔同一个 Reference，有的几笔金额也相同。
        const count = pick([2, 2, 3, 4]);
        const each = Math.round((amount * 100) / count * (chance(0.5) ? 1 : 0.8)) / 100;
        const parts = Array.from({ length: count }, (_value, part) => (part ? each : Math.round((amount - each * (count - 1)) * 100) / 100));
        const sameRef = chance(0.2) ? count : chance(0.2) ? 2 : 0;
        parts.forEach((value, part) => { const ref = refOf(`S${no}${side}${part < sameRef ? '' : part}`); add({ ref, type: '1对多', amount: chance(0.02) ? value + 1 : value, origin: `O${no}${side}` }); flow(ref, value); });
      } else if (kind < 93) { add({ ref: `N${int(4)}`, type: '多对1（轧差合并）' }); if (chance(0.5)) flowFor(side, at, currency, pick(AMOUNTS), `N${int(4)}`); if (main && chance(0.3)) flow(main); } else {
        const ref = `X${no}${side}`;
        add({ ref, ...pick([{ type: '多对多' }, { result: '修复失败' }, { ref: '' }]) });
        if (chance(0.5)) add({ ref: `${ref}b`, type: pick(['1对1', '多对1（轧差合并）']) });
        flow(ref);
      }
    }
    // 被退回：单号、币种、金额与原单相同，方向相反，记在原来付出去（或收到）的渠道上。
    if (chance(0.12)) {
      const [at, type, side, [currency, amount]] = chance(0.6) ? [pay, pick(['Wire Return', 'Wire Return', 'FundTransfer-in']), 'credit', out] : [recv, pick(['Ach Return', 'Ach Return', 'FundTransfer-out']), 'debit', into];
      flows.push({ row: { biz: `F${seed}-${flows.length}`, ...place(at), type, currency, recon: pick([main, main, `R${no}out`, `R${no}in`]), [side]: amount }, buyer: chance(0.1) });
    }
    // 渠道、借贷方向是一笔的，FundType、币种、金额又是另一笔的。
    if (chance(0.04)) {
      const [at, type, side, [currency, amount]] = chance(0.6) ? [recv, 'FundTransfer-out', 'credit', out] : [pay, 'FundTransfer-in', 'debit', into];
      flows.push({ row: { biz: `F${seed}-${flows.length}`, ...place(at), type, currency, recon: pick([main, `R${no}out`, `R${no}in`]), [side]: amount }, buyer: false });
    }
  }
  // 多对1 的合计，偶尔分两行到账。
  for (const target of mergedRefs) {
    if (chance(0.1)) continue;
    const parts = chance(0.25) ? [100, Math.round((target.amount - 100) * 100) / 100].filter((value) => value > 0) : [Math.round(target.amount * 100) / 100];
    for (const value of parts) flowFor(target.side, target.at, target.currency, value, target.ref);
  }
  if (chance(0.5)) repair.push(repairRow({ no: 'T-ABSENT', side: 'out', ref: `RT${int(orders)}out` }));

  const tables = { inbound: [], outbound: [], payout: [] };
  const number = (kind) => `${kind}${int(others / 3)}`;
  const merchant = () => (chance(0.06) ? '' : pick(['NET001', 'NET001', 'NET001', 'NET002']));
  for (let index = 0; index < others / 2; index += 1) {
    const currency = pick(CODES);
    const origin = chance(0.5) ? currency : chance(0.1) ? '' : pick(CODES);
    tables.inbound.push(inboundRow({ recon: number('I'), no: `IN${index}`, type: pick(['Inbound-VA', 'Inbound-VA', 'WireReturn', '其他']), merchant: merchant(), currency, origin }));
    tables.outbound.push(outboundRow({ recon: number('O'), no: `OUT${index}`, type: pick(['Outbound', 'Outbound', 'AchReturn', '']), merchant: merchant(), currency, origin, originAmount: pick([100, 100, 0, null]),
      debit: chance(0.1) ? pick(CODES) : '', settle: chance(0.1) ? pick(CODES) : currency, diff: pick([null, null, 0, 1.5]) }));
    tables.payout.push(payoutRow({ recon: number('P'), no: `PAY${index}`, status: pick(['付款成功', '付款成功', '付款成功', '付款失败']), source: currency, target: origin }));
  }
  // 200300、55666777 各是另一个账号的一部分；888777000777 停用，里面含着在用的 777000777。
  const cards = ['100200300', 'SYS100', '555666777', '555666888', '999000111', '777000777', 'REF 555666777', '100200300/555666777', '200300', '55666777', '888777000777', '200300 100200300', ''];
  for (let index = 0; index < others; index += 1) {
    const type = pick(TYPES);
    const kind = /in|wire/i.test(type) ? 'I' : /test/i.test(type) ? 'P' : 'O';
    const amount = pick(AMOUNTS);
    const debitSide = /out|ach|test|sell/i.test(type) !== chance(0.05);
    const row = { biz: `Z${seed}-${index}`, ...place(pick(PLACES)), type, currency: pick(CODES), merchant: merchant(), recon: chance(0.6) ? number(kind) : chance(0.1) ? `M${int(orders)}` : '', ChannelOrderNo: chance(0.25) ? number(kind) : '',
      CustomerRef: chance(0.25) ? number(kind) : '', fx: chance(0.15) ? pick(['FX-A', 'FX-B', 'FX-C']) : null, 'Payee CardNo': pick(cards), 'Drawee CardNo': pick(cards), 'Payment Detail': pick(['', 'FX deal', 'salary', 'deal salary']),
      [debitSide ? 'debit' : 'credit']: amount };
    if (type === 'Test' && chance(0.2)) row.credit = 7;
    flows.push({ row, buyer: chance(0.05) });
  }
  const accounts = [['100200300', 'SYS100', '正常', '自有', 'USD'], ['100200301', 'SYS100', '正常', '自有', chance(0.2) ? 'HKD' : 'USD'], ['555666777', '', '正常', '客资', 'HKD'], ['555666888', '', '正常', '客资', 'USD'],
    ['999000111', '', '停用', '自有', 'USD'], ['200300', '', '正常', '客资', 'HKD'], ['55666777', '', '正常', '自有', 'CNH'], ['888777000777', '', '停用', '客资', 'USD'], ['777000777', '', '正常', chance(0.3) ? '自有' : '客资', 'CNH']].map(([bankNo, systemNo, status, nature, currency]) => ({ bankNo, systemNo, status, nature, currency }));
  const bank = flows.filter((item) => !item.buyer).map((item) => bankRow(item.row));
  const buyer = flows.filter((item) => item.buyer || chance(0.15)).map((item) => bankRow(item.row));
  const config = { skipCheck: chance(0.5) ? { enabled: true, types: ['Inbound', 'Inbound&FX', 'Reversal&FX', 'Test', 'Wire Return', 'WireReturn&FX'].slice(0, pick([3, 6])) } : { enabled: false, types: pick([[], ['Inbound', 'Inbound&FX']]) }, customRules: chance(0.5) ? [
    { conclusion: 'fx', conditions: [{ field: 'Payment Detail', operator: '包含', value: 'FX' }] }, { conclusion: 'no-fx', conditions: [{ field: 'Payment Detail', operator: '包含', value: 'salary' }, { field: 'Currency', operator: '等于', value: 'usd' }] },
    { conclusion: 'fx', conditions: [{ field: 'Payment Detail', operator: '等于', value: 'deal salary' }] }] : [] };
  return { bank, buyer, transfer, repair, ...tables, accounts, prior, config, mapping: MAPPING, assigned: ['FX-A', 'FX-B', 'FX-C'], mine: ['FX-A', 'FX-B'] };
}

// 密集的一组：两三张单共用一个主对账Id，金额只有几种，收（或付）款渠道只有两个，流水的单号在主对账Id 与各 Reference 里随便挑，拆分的 Reference 偶尔与另一张单共用。一行流水像是好几笔的、几笔合成
// 一行的、对上一部分的、多出来一行的，都比上面的造法多得多。
function denseTables(seed, { clusters = 12 } = {}) {
  const { chance, pick, int } = randomizer(seed);
  const transfer = [];
  const repair = [];
  const flows = [];
  const prior = [[], []];
  const SPLITS = { 7800: [[3000, 4800], [3000, 4800], [3900, 3900], [3000, 3000, 1800]], 4800: [[3000, 1800]], 3000: [[1800, 1200]] };
  const flow = (side, at, currency, amount, recon, more = {}) => {
    const [channel, region] = at.split('-');
    const plain = side === 'out' ? 'FundTransfer-out' : 'FundTransfer-in';
    // 手续费一半加上才与调拨单相等，一半只有发生额相等；1200、1800 正好是两笔拆分的差额：发生额等于一笔，加上以后又等于另一笔。偶尔认不出。
    const fee = chance(0.2) ? pick([5, 5, 5, -5, 1200, 1800]) : null;
    const row = { biz: `F${seed}-${flows.length}`, channel, region, type: chance(0.1) ? 'Inbound' : chance(0.2) ? OPPOSITE[plain] : plain, currency, recon, fee, fx: chance(0.08) ? pick(['FX-A', 'FX-B']) : null,
      [side === 'out' ? 'debit' : 'credit']: fee && amount > fee && chance(0.5) ? amount - fee : amount, ...(chance(0.03) ? { 'Extra Fee': 'N/A' } : {}), ...more };
    flows.push({ row, buyer: side === 'in' && chance(0.25) });
    if (chance(0.03)) pick(prior).push({ bizId: row.biz, orderNo: `T${int(clusters)}-0` });
  };
  for (let cluster = 0; cluster < clusters; cluster += 1) {
    const main = `M${cluster}`;
    const tight = chance(0.2) ? 'out' : 'in'; // 密集的那一边；另一边各用各的 Reference，多半对得上
    const places = tight === 'out' ? ['HSBC-SG', pick(['HSBC-SG', 'SCB-GB'])] : [pick(['UBS-LU', 'DB-US']), pick(['UBS-LU', 'DB-US', 'SCB-GB', 'HSBC-SG'])];
    const numbers = [main, main, main];
    const splitRefs = []; // 前面的单拆分用的 Reference：后面的单偶尔也用其中一个
    const count = pick([1, 2, 2, 2, 3]);
    for (let index = 0; index < count; index += 1) {
      const no = `T${cluster}-${index}`;
      const amount = pick([3000, 4800, 7800, 7800, 7800]);
      const [near, far] = [pick(places), tight === 'out' ? pick(['UBS-LU', 'SCB-GB']) : pick(['HSBC-SG', 'HSBC-SG', 'SCB-GB', 'UBS-LU'])];
      const order = { no, main: chance(0.93) ? main : '', ...(tight === 'out' ? { pay: near, recv: far, out: ['USD', amount], into: ['HKD', 1000 + index] } : { pay: far, recv: near, out: ['USD', 1000 + index], into: ['HKD', amount] }) };
      if (chance(0.04)) order[tight === 'in' ? '收款账户名' : '付款账户名'] = '主体';
      if (chance(0.03)) order[pick(['付款币种', '收款币种'])] = null;
      if (chance(0.1)) order.into = ['USD', order.into[1]]; // 不换汇的单也在一起找
      transfer.push(transferRow(order));
      if (chance(0.04)) transfer.push(transferRow({ ...order, 手续费: '9' }));
      const other = tight === 'in' ? 'out' : 'in';
      const [otherAt, [otherCurrency, otherAmount]] = other === 'out' ? [order.pay, order.out] : [order.recv, order.into];
      repair.push(repairRow({ no, side: other, ref: `P${no}`, type: '1对1', currency: otherCurrency, amount: otherAmount }));
      if (chance(0.88)) flow(other, otherAt, otherCurrency, otherAmount, chance(0.9) ? `P${no}` : main);
      const currency = tight === 'in' ? order.into[0] : order.out[0];
      const kind = pick(['split', 'split', 'split', 'one', 'one', 'merge', 'none', 'none', chance(0.3) ? 'net' : 'one']);
      const parts = kind === 'split' ? pick(SPLITS[amount]) : [amount];
      const sameRef = chance(0.3);
      const refs = parts.map((_value, part) => (kind === 'merge' ? `G${cluster}` : kind === 'net' ? `N${cluster}` : splitRefs.length && chance(0.25) ? pick(splitRefs) : `R${no}${kind === 'split' && !sameRef ? `-${part}` : ''}`));
      if (kind === 'split') splitRefs.push(...refs);
      if (kind !== 'none') parts.forEach((value, part) => repair.push(repairRow({ no, side: tight, ref: refs[part], type: { split: '1对多', one: '1对1', merge: '多对1', net: '多对1（轧差合并）' }[kind], currency, amount: value, origin: `O${no}` })));
      if (kind !== 'none') numbers.push(...refs);
      const numberOf = (part) => (kind === 'none' || chance(0.35) ? main : refs[part]);
      if (parts.length > 1 && chance(0.3)) flow(tight, chance(0.9) ? near : pick(places), currency, amount, numberOf(0));
      else parts.forEach((value, part) => { if (chance(0.72)) flow(tight, chance(0.9) ? near : pick(places), currency, value, numberOf(part)); });
    }
    for (let extra = pick([0, 0, 1, 2]); extra > 0; extra -= 1) flow(tight, pick(places), pick(['HKD', 'HKD', 'HKD', 'USD']), pick([3000, 4800, 7800, 7800, 3900, 1800]), pick(numbers));
  }
  const bank = flows.filter((item) => !item.buyer).map((item) => bankRow(item.row));
  const buyer = flows.filter((item) => item.buyer || chance(0.1)).map((item) => bankRow(item.row));
  const config = { skipCheck: chance(0.4) ? { enabled: true, types: ['Inbound', 'Inbound&FX'] } : { enabled: false, types: [] }, customRules: [] };
  return { bank, buyer, transfer, repair, inbound: [], outbound: [], payout: [], accounts: [], prior, config, mapping: MAPPING, assigned: ['FX-A', 'FX-B', 'FX-C'], mine: ['FX-A', 'FX-B'] };
}

// 几张单合用一个单号的一组：多数的收款是多对1、合成一行（Reference 相同），有的单主对账Id 正好也是它；付款渠道各不相同，付款多半到了。这个单号上来的几行，金额是全部的、合用的几张的、
// 其中一张的，或差一点，手续费有的加上才相等、有的不加才相等。
function pooledTables(seed, { clusters = 10 } = {}) {
  const { chance, pick, int } = randomizer(seed ^ 0x3c6ef372);
  const transfer = [];
  const repair = [];
  const flows = [];
  const prior = [[], []];
  const flow = (side, at, currency, amount, recon, fee = null) => {
    const [channel, region] = at.split('-');
    const plain = side === 'out' ? 'FundTransfer-out' : 'FundTransfer-in';
    flows.push({ row: { biz: `F${seed}-${flows.length}`, channel, region, type: chance(0.2) ? OPPOSITE[plain] : plain, currency, recon, fee, [side === 'out' ? 'debit' : 'credit']: amount, ...(chance(0.03) ? { 'Extra Fee': 'N/A' } : {}) }, buyer: side === 'in' && chance(0.2) });
    if (chance(0.03)) pick(prior).push({ bizId: flows.at(-1).row.biz, orderNo: `T${int(clusters)}-0` });
  };
  for (let cluster = 0; cluster < clusters; cluster += 1) {
    const no = `G${cluster}`;
    const recv = pick(['UBS-LU', 'DB-US', 'SCB-GB']);
    const orders = Array.from({ length: 2 + int(3) }, (_value, index) => ({ no: `T${cluster}-${index}`, pay: pick(['HSBC-SG', 'HSBC-SG', 'SCB-GB', 'SCB-GB', 'UBS-LU', 'JPM-US', 'BNP-AU']), recv: chance(0.93) ? recv : pick(['UBS-LU', 'SCB-GB']), out: ['USD', 1000 + index],
      into: [chance(0.95) ? 'HKD' : 'USD', pick([2000, 3000, 3000, 5000])], isPooled: chance(0.7) }));
    for (const { isPooled, ...order } of orders) {
      transfer.push(transferRow({ ...order, main: !isPooled || chance(0.1) ? no : chance(0.3) ? `M${order.no}` : '' }));
      repair.push(repairRow({ no: order.no, side: 'out', ref: `P${order.no}`, currency: 'USD', amount: order.out[1] }));
      if (isPooled) repair.push(repairRow({ no: order.no, side: 'in', ref: no, type: '多对1', currency: order.into[0], amount: order.into[1] }));
      if (chance(0.88)) flow('out', order.pay, 'USD', order.out[1], `P${order.no}`);
    }
    const sum = (list) => list.reduce((total, { into: [, amount] }) => total + amount, 0);
    const totals = [sum(orders), sum(orders.filter(({ isPooled }) => isPooled)), sum(orders.slice(0, 2)), ...orders.map(({ into: [, amount] }) => amount), ...orders.map(({ into: [, amount] }) => amount), 4990].filter(Boolean);
    for (let left = pick([1, 1, 2, 2, 3]); left > 0; left -= 1) {
      const fee = chance(0.35) ? pick([5, 1000, -1000]) : null;
      const total = pick(totals);
      flow('in', chance(0.95) ? recv : pick(['UBS-LU', 'SCB-GB']), chance(0.95) ? 'HKD' : 'USD', fee && chance(0.7) && total > fee ? total - fee : total, no, fee);
    }
  }
  const [bank, buyer] = [false, true].map((isBuyer) => flows.filter((item) => item.buyer === isBuyer).map((item) => bankRow(item.row)));
  return { bank, buyer, transfer, repair, inbound: [], outbound: [], payout: [], accounts: [], prior, config: { skipCheck: { enabled: false, types: [] }, customRules: [] }, mapping: MAPPING, assigned: ['FX-A', 'FX-B', 'FX-C'], mine: ['FX-A', 'FX-B'] };
}

// 几张单共用主对账Id、付款多数没有 Reference 的一组：来的付款有的是一张的，有的是其中几张或全部的合计，有的差一点、差手续费；FundType、渠道、币种各有不对的。收款有的到了、有的没到、有的轧差合并。
function paidTables(seed, { clusters = 10 } = {}) {
  const { chance, pick, int } = randomizer(seed ^ 0x1b873593);
  const transfer = [];
  const repair = [];
  const bank = [];
  const flow = (at, values) => { const [channel, region] = at.split('-'); bank.push(bankRow({ biz: `F${seed}-${bank.length}`, channel, region, ...values })); };
  for (let cluster = 0; cluster < clusters; cluster += 1) {
    const main = `M${cluster}`;
    const orders = Array.from({ length: 2 + int(4) }, (_value, index) => ({ no: `T${cluster}-${index}`, pay: pick(['HSBC-SG', 'HSBC-SG', 'SCB-GB', 'UBS-LU']), recv: pick(['UBS-LU', 'UBS-LU', 'SCB-GB']), out: [chance(0.95) ? 'USD' : 'EUR', pick([100, 200, 300, 500, 700])], into: ['HKD', 1000 + index * 10] }));
    for (const { no, pay, recv, out: [currency, paid], into: [, received] } of orders) {
      transfer.push(transferRow({ no, main, pay, recv, out: [currency, paid], into: ['HKD', received] }));
      const receive = (recon) => flow(recv, { type: 'FundTransfer-in', credit: received, currency: 'HKD', recon });
      if (chance(0.15)) repair.push(repairRow({ no, side: 'in', ref: `N${no}`, type: '多对1（轧差合并）', amount: received }));
      else if (chance(0.3)) { repair.push(repairRow({ no, side: 'in', ref: `R${no}`, amount: received })); if (chance(0.7)) receive(`R${no}`); } else if (chance(0.4)) receive(main);
      // 少数付款有自己的 Reference，或拆成两笔，到了一笔或都到了。
      const parts = chance(0.12) ? [paid] : chance(0.12) ? [paid / 2 - 10, paid / 2 + 10] : [];
      parts.forEach((amount, index) => {
        repair.push(repairRow({ no, side: 'out', ref: `P${no}-${index}`, type: parts.length > 1 ? '1对多' : '1对1', currency, amount }));
        if (chance(0.6)) flow(pay, { type: 'FundTransfer-out', debit: amount, currency, recon: `P${no}-${index}` });
      });
    }
    for (let left = 1 + int(3); left > 0; left -= 1) {
      const some = orders.filter(() => chance(0.5));
      const total = (some.length ? some : orders).reduce((sum, { out: [, amount] }) => sum + amount, 0) + (chance(0.25) ? pick([-5, 5]) : 0);
      const fee = chance(0.3) ? pick([5, -5, 100]) : null;
      flow(chance(0.6) ? pick(orders).pay : pick(['HSBC-SG', 'SCB-GB', 'DB-US']), { type: pick(['FundTransfer-out', 'FundTransfer-out', 'FundTransfer-out', 'FundTransfer-in', 'Outbound', 'Outbound', 'Wire Return']), debit: fee && chance(0.7) && total > fee ? total - fee : total,
        currency: chance(0.95) ? 'USD' : 'EUR', recon: main, fee, ...(chance(0.05) ? { 'Extra Fee': 'N/A' } : {}) });
    }
  }
  return { bank, buyer: [], transfer, repair, inbound: [], outbound: [], payout: [], accounts: [], prior: [[], []], config: { skipCheck: { enabled: false, types: [] }, customRules: [] }, mapping: MAPPING, assigned: ['FX-A', 'FX-B', 'FX-C'], mine: ['FX-A', 'FX-B'] };
}

// 把一部分流水各拆成两三行已合并的子账单：发生额拆开，手续费（含认不出的）只留在第一行。单号、渠道、方向、币种相同的几行只拆其中一行，
// 不然会合到一起。返回 { tables, partsOf: Map(原来的 BizId → 拆出来的各 BizId) }；以前的批次里归过的单，拆出来的每行都照样归过。
function splitIntoBills(tables, seed, share = 0.4) {
  const { chance, pick } = randomizer(seed ^ 0x5bd1e995);
  const { bizId, reconId, channel, region, currency, credit, debit, extraFee, mergeStatus } = D.B;
  const partsOf = new Map();
  const taken = new Set();
  const split = new Map();
  for (const row of [...tables.bank, ...tables.buyer]) {
    const side = row[credit] && !row[debit] ? credit : row[debit] && !row[credit] ? debit : null;
    if (side === null || !row[reconId] || !row[currency] || split.has(row[bizId]) || !chance(share)) continue;
    const key = [row[reconId], side, row[currency] === 'CNH' ? 'CNY' : row[currency], row[channel], row[region]].join('|');
    if (taken.has(key)) continue;
    taken.add(key);
    const total = Math.round(row[side].v * 100);
    const count = pick([2, 2, 3]);
    const rest = Array.from({ length: count - 1 }, () => Math.max(1, Math.floor(total / count) - pick([0, 7, 100])));
    const amounts = [total - rest.reduce((sum, value) => sum + value, 0), ...rest];
    const rows = amounts.map((amount, index) => row.map((cell, at) => (at === side ? num(amount / 100) : at === bizId ? `${cell}#${index}` : at === extraFee && index ? null : at === mergeStatus ? pick(['已合并', '已合并状态']) : cell)));
    split.set(row[bizId], rows);
    partsOf.set(row[bizId], rows.map((item) => item[bizId]));
  }
  const spread = (rows) => rows.flatMap((row) => split.get(row[bizId]) || [row]);
  return { partsOf, tables: { ...tables, bank: spread(tables.bank), buyer: spread(tables.buyer),
    prior: tables.prior.map((claims) => claims.flatMap((claim) => (partsOf.get(claim.bizId) || [claim.bizId]).map((id) => ({ ...claim, bizId: id })))) } };
}

module.exports = { randomizer, randomTables, denseTables, pooledTables, paidTables, splitIntoBills };
