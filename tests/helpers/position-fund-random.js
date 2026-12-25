'use strict';

// 平盘资金性质校验·随机造一组互相有关联的输入（只给测试用）：大多数对得上，其余随机弄错一处。渠道、单号、金额均为虚构。
const { bankRow, transferRow, repairRow, inboundRow, outboundRow, payoutRow } = require('./position-fund-nature');

function randomizer(seed) {
  let state = seed >>> 0;
  const next = () => { state = (state + 0x6D2B79F5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { chance: (share) => next() < share, pick: (list) => list[Math.floor(next() * list.length)], int: (max) => Math.floor(next() * max) };
}

// 我负责 FX-A、FX-B；FX-C 是别人的；FX-D 不在分工表里；JPM-US 没有映射；BNP-AU 对应两个换汇渠道（其中一个是我的）。
const MAPPING = [['HSBC', 'SG', 'FX-A'], ['SCB', 'GB', 'FX-B'], ['UBS', 'LU', 'FX-C'], ['DB', 'US', 'FX-D'], ['BNP', 'AU', 'FX-A'], ['BNP', 'AU', 'FX-C']]
  .map(([bank, region, fxChannel]) => ({ bank, region, fxChannel }));
const PLACES = ['HSBC-SG', 'HSBC-SG', 'SCB-GB', 'UBS-LU', 'UBS-LU', 'DB-US', 'JPM-US', 'BNP-AU'];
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
  const prior = [];
  const place = (value) => { const [channel, region] = value.split('-'); return { channel, region }; };
  // 一笔调拨对应的一行流水：多数正确，随机弄错渠道、币种、金额、方向、FundType、已有的换汇渠道。
  const flowFor = (side, at, currency, amount, recon) => {
    const plain = side === 'out' ? 'FundTransfer-out' : 'FundTransfer-in';
    const fee = chance(0.25) ? 5 : null;
    let value = fee && chance(0.7) ? Math.round((amount - fee) * 100) / 100 : amount;
    if (chance(0.06)) value += 1;
    const flipped = chance(0.03);
    const where = place(chance(0.05) ? pick(PLACES) : at);
    const row = { biz: `F${seed}-${flows.length}`, ...where, type: chance(0.06) ? pick(TYPES) : chance(0.35) ? OPPOSITE[plain] : plain, currency: chance(0.04) ? pick(CODES) : currency, recon, fee, fx: chance(0.12) ? pick(['FX-A', 'FX-B', 'FX-C']) : null };
    row[(side === 'out') !== flipped ? 'debit' : 'credit'] = value;
    flows.push({ row, buyer: side === 'in' && chance(0.3) });
    if (chance(0.06)) prior.push({ bizId: row.biz, orderNo: `T${int(orders)}` });
  };
  const mergedRefs = [];
  const made = [];
  for (let index = 0; index < orders; index += 1) {
    const no = `T${index}`;
    // 与前面某张单共用主对账Id，币种、金额多半也相同。
    const twin = index && chance(0.2) ? pick(made) : null;
    const out = twin && chance(0.9) ? twin.out : [pick(CODES), pick(AMOUNTS)];
    const into = twin && chance(0.8) ? twin.into : chance(0.3) ? [...out] : [pick(CODES), pick(AMOUNTS)];
    const [pay, recv] = [twin && chance(0.8) ? twin.pay : pick(PLACES), twin && chance(0.7) ? twin.recv : pick(PLACES)];
    const main = twin ? twin.main || (twin.main = `M${twin.no}`) : chance(0.55) ? `M${chance(0.1) ? int(orders) : index}` : '';
    const order = { no, main, pay, recv, out, into };
    made.push(order);
    if (chance(0.03)) order.付款账户名 = '主体';
    if (chance(0.02)) order.收款币种 = null;
    transfer.push(transferRow(order));
    if (chance(0.1)) transfer.push(transferRow({ ...order, 账单文件ID: 'F2' }));
    if (chance(0.03)) transfer.push(transferRow({ ...order, 手续费: '9' }));
    for (const [side, at, [currency, amount]] of [['out', pay, out], ['in', recv, into]]) {
      const kind = twin && chance(0.5) ? 0 : int(100);
      const add = (values) => { const row = repairRow({ no, side, currency, amount, ...values }); repair.push(row); if (chance(0.05)) repair.push([...row]); };
      const flow = (recon, value = amount) => { if (chance(0.85)) flowFor(side, at, currency, value, recon); };
      // 有 Reference 的，偶尔另有一行带主对账Id 的流水。
      if (main && kind >= 20 && chance(0.12)) flow(main);
      if (kind < 20) { if (main) flow(main); } else if (kind < 58) { const ref = `R${no}${side}`; add({ ref, type: pick(['1对1', '0']) }); flow(ref); } else if (kind < 74) {
        // 多对1：与前面某张同方向、同币种的单合到一行。
        const known = mergedRefs.find((item) => item.side === side && item.currency === currency && item.at === at && chance(0.7));
        const target = known || { side, currency, at, ref: `G${no}${side}`, amount: 0 };
        if (!known) mergedRefs.push(target);
        target.amount += amount;
        add({ ref: target.ref, type: '多对1' });
      } else if (kind < 86) {
        const first = Math.round(amount * 40) / 100;
        const parts = [first, Math.round((amount - first) * 100) / 100];
        const sameRef = chance(0.2);
        parts.forEach((value, part) => { const ref = `S${no}${side}${sameRef ? '' : part}`; add({ ref, type: '1对多', amount: chance(0.04) ? value + 1 : value, origin: `O${no}${side}` }); flow(ref, value); });
      } else if (kind < 93) { add({ ref: `N${int(4)}`, type: '多对1（轧差合并）' }); if (chance(0.5)) flowFor(side, at, currency, pick(AMOUNTS), `N${int(4)}`); if (main && chance(0.3)) flow(main); } else {
        const ref = `X${no}${side}`;
        add({ ref, ...pick([{ type: '多对多' }, { result: '修复失败' }, { ref: '' }]) });
        if (chance(0.5)) add({ ref: `${ref}b`, type: pick(['1对1', '多对1（轧差合并）']) });
        flow(ref);
      }
    }
    // 被退回：单号、币种、金额与原单相同，方向相反，记在原来付出去（或收到）的渠道上。
    if (chance(0.12)) {
      const [at, type, side, [currency, amount]] = chance(0.6) ? [pay, 'Wire Return', 'credit', out] : [recv, 'Ach Return', 'debit', into];
      flows.push({ row: { biz: `F${seed}-${flows.length}`, ...place(at), type, currency, recon: pick([main, main, `R${no}out`, `R${no}in`]), [side]: amount }, buyer: chance(0.1) });
    }
  }
  for (const target of mergedRefs) if (chance(0.9)) flowFor(target.side, target.at, target.currency, Math.round(target.amount * 100) / 100, target.ref);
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
  const config = { skipCheck: chance(0.3) ? { enabled: true, types: ['Test', 'Inbound&FX', 'Reversal&FX'] } : { enabled: false, types: [] }, customRules: chance(0.5) ? [
    { conclusion: 'fx', conditions: [{ field: 'Payment Detail', operator: '包含', value: 'FX' }] }, { conclusion: 'no-fx', conditions: [{ field: 'Payment Detail', operator: '包含', value: 'salary' }, { field: 'Currency', operator: '等于', value: 'usd' }] },
    { conclusion: 'fx', conditions: [{ field: 'Payment Detail', operator: '等于', value: 'deal salary' }] }] : [] };
  return { bank, buyer, transfer, repair, ...tables, accounts, prior, config, mapping: MAPPING, assigned: ['FX-A', 'FX-B', 'FX-C'], mine: ['FX-A', 'FX-B'] };
}

module.exports = { randomTables };
