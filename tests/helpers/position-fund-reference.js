'use strict';

// 平盘资金性质校验·对照实现（只给测试用）：照 spec §4 逐条直写，不引用被测的规则文件，整份数据放内存、全表比对，只求直白，不管快慢。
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

// tables 同 runTables 的参数；prior：[{ bizId, orderNo }]（以前最近一个批次的归属）。
// 返回 { flows: Map(BizId → { scope, outcome, reason, newType, newFx }), missing: [[订单号, 情况, 金额（分）]], claims: ['BizId|订单号|方向'] }
function referenceRun({ bank, buyer = [], transfer = [], repair = [], inbound = [], outbound = [], payout = [], mapping, assigned, mine, config = {}, accounts = [], prior = [] }) {
  const skip = config.skipCheck && config.skipCheck.enabled ? config.skipCheck.types.map(squash) : [];
  const rules = config.customRules || [];

  const ownerOf = (name, region) => {
    const same = (left, right) => left.trim().toLowerCase() === right.trim().toLowerCase();
    const targets = unique(mapping.filter((row) => same(row.bank, name) && same(row.region, region)).map((row) => row.fxChannel));
    if (!targets.length) return { kind: 'unmapped', inScope: false };
    if (targets.length > 1) return { kind: 'conflict', inScope: targets.some((item) => mine.includes(item)) };
    return { kind: mine.includes(targets[0]) ? 'mine' : assigned.includes(targets[0]) ? 'other' : 'nobody', fx: targets[0], inScope: mine.includes(targets[0]) };
  };
  const readFlow = (src) => (item) => {
    const credit = amountOf(D.BANK_HEADERS, item, 'Credit Amount');
    const debit = amountOf(D.BANK_HEADERS, item, 'Debit Amount');
    const fee = amountOf(D.BANK_HEADERS, item, 'Extra Fee');
    const some = (value) => value !== null && !Number.isNaN(value) && value !== 0;
    const nothing = (value) => value === null || value === 0;
    const side = some(credit) && nothing(debit) ? 'C' : some(debit) && nothing(credit) ? 'D' : some(debit) ? 'D?' : '';
    const amount = side === 'C' ? Math.abs(credit) : side === 'D' ? Math.abs(debit) : null;
    const owner = ownerOf(item.Channel, item['地区']);
    return { src, item, id: item.BizId, recon: item.ReconciliationId, side, amount, withFee: amount !== null && some(fee) && amount + fee >= 0 ? amount + fee : amount, cur: currency(item.Currency),
      place: `${item.Channel}-${item['地区']}`.toLowerCase(), owner, fundType: item.FundType, nature: natureOf(item.FundType), fx: item.fxChannel, mineRow: src === 0 && owner.inScope };
  };
  const main = objects(D.BANK_HEADERS, bank).map(readFlow(0));
  const extra = objects(D.BANK_HEADERS, buyer).map(readFlow(1)).filter((flow) => !main.some((other) => other.id === flow.id));

  // —— 调拨单 ——
  const repairs = objects(REPAIR_HEADERS, repair).map((item) => ({ ...item, amount: amountOf(REPAIR_HEADERS, item, 'Amount') }));
  const typeName = (value) => ({ '1对1': 'one', '1对多': 'split', '多对1': 'merge', '多对1（轧差合并）': 'net', 0: 'one', 1: 'split', 2: 'merge', 3: 'net' }[value] || '');
  const readLeg = (order, side) => {
    const leg = { order, side, cur: currency(side === 'D' ? order.row['付款币种'] : order.row['收款币种']), amount: Math.abs(amountOf(D.TRANSFER_HEADERS, order.row, side === 'D' ? '付款金额' : '收款金额')),
      parts: null, netted: false, issue: false, refs: [], matched: [], byMain: null, several: false };
    const bankName = order.row[side === 'D' ? '付款银行' : '收款银行'];
    const pieces = order.row[side === 'D' ? '付款账户名' : '收款账户名'].split('-');
    leg.place = pieces.length > 2 && pieces[1].trim() ? `${bankName}-${pieces[1].trim()}`.toLowerCase() : null;
    leg.owner = leg.place === null ? { kind: 'unmapped' } : ownerOf(bankName, pieces[1]);
    const seen = [];
    const rows = repairs.filter((item) => item['本地订单号'] === order.no && item.OriginBillSource === `gateway_fundTransfer-${side === 'D' ? 'out' : 'in'}`).filter((item) => {
      const key = ['Type', 'Reference', 'Currency', 'Amount', 'OriginBillBizId', 'ReconBillBizId', '处理结果'].map((name) => item[name]).join('¦');
      if ((item.OriginBillBizId || item.ReconBillBizId) && seen.includes(key)) return false;
      seen.push(key);
      return true;
    });
    leg.refs = unique(rows.map((item) => item.Reference).filter(Boolean));
    if (!rows.length) return leg;
    const done = rows.filter((item) => item['处理结果'] === '修复成功');
    const types = unique(done.map((item) => typeName(item.Type)));
    if (!done.length || types.includes('') || types.length > 1) { leg.issue = true; return leg; }
    if (types[0] === 'net') { leg.netted = true; return leg; }
    const refs = unique(done.map((item) => item.Reference));
    if (refs.includes('')) { leg.issue = true; return leg; }
    if (types[0] !== 'split') { if (refs.length > 1) leg.issue = true; else leg.parts = [{ ref: refs[0], amount: leg.amount }]; return leg; }
    if (done.some((item) => currency(item.Currency) !== leg.cur) || total(done.map((item) => Math.abs(item.amount))) !== leg.amount) { leg.issue = true; return leg; }
    leg.parts = refs.map((ref) => ({ ref, amount: total(done.filter((item) => item.Reference === ref).map((item) => Math.abs(item.amount))) }));
    return leg;
  };
  const ignored = ['账单文件ID', '清结算系统创建时间', '清结算系统更新时间'];
  const transfers = objects(D.TRANSFER_HEADERS, transfer);
  const orders = unique(transfers.map((item) => item['订单号'])).map((no) => {
    const same = transfers.filter((item) => item['订单号'] === no);
    const variants = same.filter((item, index) => same.findIndex((other) => D.TRANSFER_HEADERS.every((header) => ignored.includes(header) || other[header] === item[header])) === index);
    const differs = (item) => item['付款币种'] && item['收款币种'] && currency(item['付款币种']) !== currency(item['收款币种']);
    const row = variants.find(differs) || variants[0];
    const amounts = ['付款金额', '收款金额'].map((header) => amountOf(D.TRANSFER_HEADERS, row, header));
    const order = { no, row, fx: Boolean(differs(row)), broken: variants.length > 1 || !row['付款币种'] || !row['收款币种'] || amounts.some((value) => !value), mainIds: unique(variants.map((item) => item['主对账Id']).filter(Boolean)) };
    order.out = readLeg(order, 'D');
    order.in = readLeg(order, 'C');
    order.numbers = unique([...order.out.refs, ...order.in.refs, ...order.mainIds]);
    order.payer = order.fx && order.out.owner.kind === 'mine';
    order.minePays = !order.broken && order.payer;
    return order;
  });
  const legs = orders.flatMap((order) => [order.out, order.in]).filter((leg) => !leg.order.broken);

  // —— 找流水 ——
  const owners = new Map(); // 流水 → 归它的各笔
  const give = (flow, leg) => owners.set(flow, [...(owners.get(flow) || []), leg]);
  const isTransferType = (flow) => ['in', 'out'].includes(flow.nature.name);
  // 方向、币种相同；FundType 不是调拨、渠道又与订单不同的不算（退回款）。
  const fits = (flow, side, cur, places) => flow.side === side && flow.cur === cur && flow.amount !== null && (isTransferType(flow) || places.includes(flow.place));
  const refGroups = [];
  for (const leg of legs) for (const part of leg.parts || []) {
    let group = refGroups.find((item) => item.ref === part.ref && item.side === leg.side && item.cur === leg.cur);
    if (!group) { group = { ref: part.ref, side: leg.side, cur: leg.cur, members: [], done: false }; refGroups.push(group); }
    group.members.push([leg, part.amount]);
  }
  const pools = [[main, ['D', 'C']], [[...main, ...extra], ['C']]]; // 先只看本次对账单，入账再连同补导的
  for (const [pool, sides] of pools) {
    for (const group of refGroups) {
      if (group.done || !sides.includes(group.side) || orders.some((order) => order.broken && order.numbers.includes(group.ref))) continue;
      const found = pool.filter((flow) => flow.recon === group.ref && fits(flow, group.side, group.cur, group.members.map(([leg]) => leg.place)));
      const wanted = total(group.members.map(([, amount]) => amount));
      if (!found.length || ![total(found.map((flow) => flow.withFee)), total(found.map((flow) => flow.amount))].includes(wanted)) continue;
      group.done = true;
      for (const [leg] of group.members) leg.matched.push(group.ref);
      for (const flow of found) for (const [leg] of group.members) give(flow, leg);
    }
  }
  const unclear = new Set(); // 主对账Id 对上不止一行、分不清的
  for (const samePlace of [true, false]) {
    for (const [pool, sides] of pools) {
      const chosen = [];
      const doubtful = [];
      for (const leg of legs) {
        if (leg.matched.length || leg.byMain || leg.several || !sides.includes(leg.side)) continue;
        const found = pool.filter((flow) => leg.order.mainIds.includes(flow.recon) && fits(flow, leg.side, leg.cur, [leg.place]) && [flow.withFee, flow.amount].includes(leg.amount) && !owners.has(flow)
          && (samePlace ? flow.place === leg.place : !unclear.has(flow)));
        if (found.length === 1) chosen.push([leg, found[0]]);
        if (found.length > 1) { leg.several = found; doubtful.push(...found); }
      }
      for (const [leg, flow] of chosen) { leg.byMain = flow; give(flow, leg); }
      for (const flow of doubtful) unclear.add(flow);
    }
  }

  // 每行流水的调拨结论：{ full: 完整对上, mineOrder, reason, kind, fx }
  const moved = new Set(); // 流水以前归过别的单的那些单
  for (const [flow, list] of owners) {
    const before = prior.filter((item) => item.bizId === flow.id).map((item) => item.orderNo);
    if (before.length) for (const leg of list) if (!before.includes(leg.order.no)) moved.add(leg.order);
  }
  const transferOf = new Map();
  for (const [flow, list] of owners) {
    const verdicts = list.map((leg) => {
      const { order } = leg;
      if (moved.has(order)) return { reason: 'prior-batch' };
      if (leg.place === null) return { reason: 'account-name' };
      if (leg.place !== flow.place) return { reason: 'bank-mismatch' };
      if (!order.fx) return { kind: 'plain', fx: '' };
      const payer = order.out.owner;
      if (payer.kind === 'mine') return { kind: 'fx', fx: payer.fx };
      if (payer.kind === 'other') return { kind: 'initiator', fx: payer.fx };
      return { reason: payer.kind === 'conflict' ? 'mapping-conflict' : 'no-initiator' };
    });
    const bad = unique(verdicts.map((item) => item.reason).filter(Boolean));
    const agreed = unique(verdicts.map((item) => `${item.kind}|${item.fx}`)).length === 1;
    transferOf.set(flow, { full: true, mineOrder: list.some((leg) => leg.order.minePays), ...(bad.length ? { reason: bad } : agreed ? verdicts[0] : { reason: 'mixed-orders' }) });
  }
  // 由我作为发起方、收款还没找到的单里，单号对得上这一行的。
  const waiting = (order) => (order.in.byMain ? [] : order.in.matched.length ? order.in.parts.map((part) => part.ref).filter((ref) => !order.in.matched.includes(ref)) : [...order.in.refs, ...order.mainIds]);
  const owedBy = (flow) => (flow.side === 'D' ? [] : orders.filter((order) => order.payer && waiting(order).includes(flow.recon)));
  for (const flow of [...main, ...extra]) {
    if (owners.has(flow) || !flow.recon) continue;
    if (flow.src === 1 && !owedBy(flow).length) continue;
    const related = orders.filter((order) => order.numbers.includes(flow.recon));
    if (!related.length) continue;
    const mentioned = related.flatMap((order) => [order.out, order.in]).filter((leg) => leg.refs.includes(flow.recon));
    const grouped = refGroups.some((group) => group.ref === flow.recon && group.side === flow.side && group.cur === flow.cur);
    const same = related.flatMap((order) => [order.out, order.in]).filter((leg) => leg.side === flow.side && leg.cur === flow.cur && [flow.withFee, flow.amount].includes(leg.amount));
    let reason = 'transfer-mismatch';
    if (related.some((order) => order.broken)) reason = 'order-problem';
    else if (legs.some((leg) => leg.several && leg.several.includes(flow))) reason = 'main-id-multiple';
    else if (flow.amount !== null && same.some((leg) => leg.byMain || leg.matched.length)) reason = 'already-matched';
    else if (mentioned.some((leg) => leg.netted) && !grouped) reason = 'netting';
    else if (mentioned.some((leg) => leg.issue && leg.side === flow.side)) reason = 'repair-issue';
    transferOf.set(flow, { full: false, reason });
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
  const skipped = (flow) => skip.includes(squash(flow.fundType));
  const sourceOf = (flow) => (flow.nature.name ? NATURES[flow.nature.name][4] : '');
  const fromOrders = (flow) => {
    const source = sourceOf(flow);
    const own = orderTables[source].filter((order) => numbersOfFlow(flow).includes(order[numberName[source]])).map((order) => [order, judge(source, order, flow)]).filter(([, verdict]) => verdict);
    if (!own.length) return '';
    const blocked = own.map(([, verdict]) => verdict).filter((verdict) => verdict !== 'fx' && verdict !== 'plain');
    if (blocked.length) return blocked;
    if (unique(own.map(([, verdict]) => verdict)).length > 1) return ['orders-disagree'];
    for (const [order] of own) {
      const peers = main.filter((other) => other.mineRow && !skipped(other) && sourceOf(other) === source && numbersOfFlow(other).includes(order[numberName[source]])).map((other) => [other, judge(source, order, other)])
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
  // 没对上、但由我作为发起方回填的收款：建议填付款渠道的换汇渠道。
  const owedAdvice = (flow) => {
    const targets = unique(owedBy(flow).map((order) => order.out.owner.fx));
    return targets.length ? [flow.nature.name === 'in' && flow.nature.isFx ? flow.fundType : 'Fundtransfer-in&FX', targets.length === 1 ? targets[0] : ''] : null;
  };
  const settle = (flow, transferVerdict, outside) => {
    const { nature, fx: current } = flow;
    const [plain, fxValue, , sides, source] = nature.name ? NATURES[nature.name] : [null, null, [], null, ''];
    const answer = (outcome, reasons = [], newType = '', newFx = '') => ({ scope: outside ? 1 : 0, outcome, reasons: [].concat(reasons), newType, newFx });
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
    if (!outside && skipped(flow)) return nature.isFx ? fillOwn() : answer('none');
    if (transferVerdict && transferVerdict.full) {
      const wanted = flow.side === 'D' ? 'out' : 'in';
      if (nature.name !== wanted) {
        return answer('pending', 'not-transfer-type', ...(transferVerdict.reason ? [] : transferVerdict.kind === 'plain' ? [NATURES[wanted][0]] : [NATURES[wanted][1], transferVerdict.fx]));
      }
      if (transferVerdict.reason) return answer('pending', transferVerdict.reason);
      if (transferVerdict.kind === 'plain') return makePlain();
      const filled = fill(transferVerdict.fx);
      return transferVerdict.kind === 'initiator' && filled.outcome === 'changed' ? { ...filled, outcome: 'initiator' } : filled;
    }
    if (nature.strange) return answer('pending', 'unknown-type');
    if (source === 'self') return fillOwn();
    const judged = nature.isFx || Boolean(source);
    if (judged && sides && !sides.includes(flow.side)) return answer('pending', 'direction');
    if (source === 'transfer' && transferVerdict) return answer('pending', transferVerdict.reason, ...((nature.name === 'in' && owedAdvice(flow)) || []));
    const verdict = !judged || source === 'transfer' || !source ? '' : source === 'account' ? fromAccounts(flow) : fromOrders(flow);
    if (Array.isArray(verdict)) {
      const advice = ruleOf(flow);
      if (advice === 'fx') return answer('pending', verdict, writeFx, flow.owner.kind === 'conflict' ? '' : flow.owner.fx);
      return answer('pending', verdict, ...(advice === 'no-fx' ? [nature.isFx ? plain : flow.fundType] : []));
    }
    if (verdict === 'fx') return fillOwn();
    if (verdict === 'plain') return makePlain();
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
  for (const flow of main) if (flow.mineRow) flows.set(flow.id, settle(flow, transferOf.get(flow), false));
  for (const [flow, verdict] of transferOf) {
    if (flow.mineRow) continue;
    if (verdict.full) { if (verdict.mineOrder) flows.set(flow.id, settle(flow, verdict, true)); continue; }
    // 没对上、但由我作为发起方回填的收款，也列入待确认。
    const advice = owedAdvice(flow);
    if (!advice || (flow.nature.name !== 'in' && verdict.reason !== 'main-id-multiple')) continue;
    flows.set(flow.id, { scope: 1, outcome: 'pending', reasons: [verdict.reason], newType: advice[0], newFx: advice[1] });
  }

  // —— 缺买入方流水 ——
  const missing = [];
  // 我的几张单用主对账Id 找到同一行时，这一行只算其中一张的：优先 better 的那张，都一样时算订单号在前的。
  const oneOf = (leg, better) => {
    const rivals = owners.get(leg.byMain).filter((item) => item.order.minePays).sort((left, right) => (left.order.no < right.order.no ? -1 : 1));
    return (rivals.find((item) => better(item.order)) || rivals[0]) === leg;
  };
  const receivedAny = (order) => Boolean(order.in.byMain || order.in.matched.length);
  // 付款流水在本次对账单里：对上了的，或单号对得上、还在待确认里的（轧差的那一行可能是反方向的净额）。
  const paidHere = (order) => {
    const leg = order.out;
    if (leg.matched.length) return true;
    if (leg.byMain) return oneOf(leg, receivedAny);
    return main.some((flow) => flow.recon && !owners.has(flow) && isTransferType(flow)
      && ((flow.side === 'D' && [...leg.refs, ...order.mainIds].includes(flow.recon)) || (leg.netted && leg.refs.includes(flow.recon))));
  };
  for (const order of orders) {
    const leg = order.in;
    if (!order.minePays || !paidHere(order) || (leg.byMain && oneOf(leg, paidHere)) || leg.several || leg.netted) continue;
    const open = leg.parts && !leg.byMain ? leg.parts.filter((part) => !leg.matched.includes(part.ref)) : null;
    if (open && !open.length) continue;
    const partial = leg.matched.length > 0;
    const numbers = leg.byMain ? [] : partial ? open.map((part) => part.ref) : unique([...leg.refs, ...order.mainIds]);
    const near = [...main, ...extra].filter((flow) => flow.recon && numbers.includes(flow.recon) && !owners.has(flow) && !unclear.has(flow) && flow.side !== 'D' && (isTransferType(flow) || flow.place === leg.place));
    const known = [...main, ...extra].some((flow) => flow.place === leg.place);
    missing.push([order.no, near.length ? 'mismatch' : known || leg.place === null ? 'row-absent' : 'channel-absent', partial ? total(open.map((part) => part.amount)) : leg.amount]);
  }
  // 归属：只登记由我处理的——我的渠道里的（不校验的除外），与由我作为发起方回填的。
  const registered = [...owners].filter(([flow]) => (flow.mineRow ? !skipped(flow) : flows.has(flow.id)));
  return { flows, missing, claims: registered.flatMap(([flow, list]) => unique(list.map((leg) => `${flow.id}|${leg.order.no}|${leg.side}`))) };
}

module.exports = { referenceRun };
