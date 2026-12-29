'use strict';

// 平盘资金性质校验·不靠对照实现的核对（只给测试用）：只拿输入的原表对结果，每一条都是业务上说得清的结论。
const D = require('../../src/backend/position-recon/fund-nature/definitions');
const { REPAIR_HEADERS } = require('../../src/backend/position-recon/definitions');

const text = (cell) => (cell === null || cell === undefined ? '' : String(typeof cell === 'object' ? cell.t : cell).trim());
const cents = (value) => (/^-?\d+(\.\d+)?$/.test(value) ? Math.round(Number(value) * 100) : null);
const same = (left, right) => left.toUpperCase().replace('CNH', 'CNY') === right.toUpperCase().replace('CNH', 'CNY');
const records = (headers, rows) => rows.map((cells) => Object.fromEntries(headers.map((header, index) => [header, text(cells[index])])));
// 没有对上调拨单而列入待确认的原因。
const UNMATCHED = ['transfer-mismatch', 'transfer-fee', 'repair-issue', 'netting', 'main-id-multiple', 'already-matched', 'order-problem'];

// tables 见 randomTables；result：{ rows（results 各行）, claims: ['BizId|订单号|C 或 D'], missing（missing_buyers 各行） }；fail(说明)：不成立时调用；note(名称)：这一条真的核对到了。
function checkProperties(tables, { rows, claims, missing }, fail, note) {
  const { mapping, mine, config } = tables;
  const targetsOf = (place) => [...new Set(mapping.filter((row) => `${row.bank}-${row.region}` === place).map((row) => row.fxChannel))];
  const skips = config.skipCheck.enabled ? config.skipCheck.types.map((type) => type.toLowerCase()) : [];
  const flows = [[0, tables.bank], [1, tables.buyer]].flatMap(([src, list]) => records(D.BANK_HEADERS, list).map((row) => {
    const [credit, debit, fee] = ['Credit Amount', 'Debit Amount', 'Extra Fee'].map((header) => cents(row[header]));
    const place = `${row.Channel}-${row['地区']}`;
    const amount = credit !== null && debit === null ? credit : debit !== null && credit === null ? debit : null;
    // 与调拨单比的金额：发生额加手续费，没有手续费就是发生额；手续费认不出、加上后为负的没有。
    const hasFee = row['Extra Fee'] !== '' && fee !== 0;
    const net = amount === null || (hasFee && (fee === null || amount + fee < 0)) ? null : amount + (hasFee ? fee : 0);
    const atMine = targetsOf(place).some((fx) => mine.includes(fx));
    return { src, id: row.BizId, no: row.ReconciliationId, place, side: credit !== null && debit !== null ? '' : credit !== null ? 'C' : 'D', currency: row.Currency, amount, net, hasFee,
      isTransfer: /^fundtransfer-/i.test(row.FundType), inScope: src === 0 && atMine, skipped: atMine && skips.includes(row.FundType.toLowerCase()) };
  })).filter((flow, index, list) => flow.src === 0 || !list.some((other) => other.src === 0 && other.id === flow.id));
  const flowOf = new Map(flows.map((flow) => [flow.id, flow]));
  const resultOf = new Map(rows.map((row) => [row.biz_id, row]));
  const isPending = (flow) => resultOf.get(flow.id)?.outcome === 'pending';
  const claimedIds = new Set(claims.map((item) => item.split('|')[0]));
  // 收款账户名取不出开户地的，对上了、没有对上都是同一个原因。
  const isOpen = (flow) => isPending(flow) && (UNMATCHED.includes(resultOf.get(flow.id).reason) || (resultOf.get(flow.id).reason === 'account-name' && !claimedIds.has(flow.id)));

  const repairs = records(REPAIR_HEADERS, tables.repair);
  const transfers = records(D.TRANSFER_HEADERS, tables.transfer);
  const orders = [...new Set(transfers.map((row) => row.订单号))].map((no) => {
    const all = transfers.filter((row) => row.订单号 === no);
    const [row] = all;
    const leg = (side, bank, name, currency, amount) => {
      const own = repairs.filter((item) => item.本地订单号 === no && item.OriginBillSource.endsWith(side === 'D' ? '-out' : '-in'));
      const done = own.filter((item) => item.处理结果 === '修复成功');
      const refs = [...new Set((done.length ? done : own).map((item) => item.Reference).filter(Boolean))];
      return { side, place: row[name].split('-').length > 2 ? `${row[bank]}-${row[name].split('-')[1]}` : null, currency: row[currency], amount: cents(row[amount]), refs, main: row.主对账Id, numbers: [...refs, row.主对账Id].filter(Boolean),
        types: [...new Set(done.map((item) => item.Type))], parts: done.map((item) => cents(item.Amount)), nets: done.filter((item) => item.Type.includes('轧差') || item.Type === '3').map((item) => item.Reference),
        // 同一行修复记录可以重复导出；1对多 各笔的拆分。
        pieces: done.filter((item, index) => done.findIndex((other) => (item.OriginBillBizId || item.ReconBillBizId) && REPAIR_HEADERS.every((header) => other[header] === item[header])) >= index || !(item.OriginBillBizId || item.ReconBillBizId))
          .map((item) => ({ ref: item.Reference, amount: cents(item.Amount), currency: item.Currency })) };
    };
    const out = leg('D', '付款银行', '付款账户名', '付款币种', '付款金额');
    const into = leg('C', '收款银行', '收款账户名', '收款币种', '收款金额');
    const sound = new Set(all.map((item) => JSON.stringify({ ...item, 账单文件ID: '' }))).size === 1 && Boolean(row.付款币种 && row.收款币种);
    const payers = out.place === null ? [] : targetsOf(out.place);
    const isFx = Boolean(row.付款币种 && row.收款币种) && !same(row.付款币种, row.收款币种);
    return { no, sound, isFx, out, in: into, byMe: isFx && payers.length === 1 && mine.includes(payers[0]) };
  });
  const orderOf = new Map(orders.map((order) => [order.no, order]));
  const alike = (flow, leg) => flow.place === leg.place && flow.side === leg.side && same(flow.currency, leg.currency) && flow.amount !== null;
  const equals = (flow, amount) => flow.net !== null && flow.net === amount;
  // 哪一边取不出渠道、方向、币种的当作相同。
  const maybeAlike = (flow, leg) => (leg.place === null || flow.place === leg.place) && (!flow.side || flow.side === leg.side) && (!flow.currency || same(flow.currency, leg.currency));
  const isNetted = (leg) => leg.types.some((type) => type.includes('轧差') || type === '3');
  // 一定是用 Reference 对上的；Reference 与主对账Id 相同的，说不准是用哪个对上的。
  const isByReference = (leg, no) => leg.refs.includes(no) && leg.main !== no;

  // 1 单号、渠道、方向、币种、金额（加不加手续费都看）都与调拨单相同，FundType 却不是调拨的：不能照自己的资金性质悄悄放过去。
  for (const flow of flows.filter((item) => item.inScope && !item.skipped && !item.isTransfer && item.no)) {
    const order = orders.find((item) => item.sound && [item.out, item.in].some((leg) => leg.numbers.includes(flow.no) && alike(flow, leg) && (flow.amount === leg.amount || equals(flow, leg.amount))));
    if (!order) continue;
    note('同号同额的非调拨');
    if (resultOf.get(flow.id)?.outcome !== 'pending') fail(`${flow.id} 与调拨单 ${order.no} 的单号、渠道、方向、币种、金额都相同，FundType 不是调拨，却没有列入待确认`);
  }
  // 2 改成换汇的必须有换汇渠道，改成不换汇的必须清空。
  for (const row of rows.filter((item) => item.outcome === 'changed')) if (/&fx|^fx-/i.test(row.new_type) !== (row.new_fx !== '')) fail(`${row.biz_id} 改成「${row.new_type}」，换汇渠道是「${row.new_fx}」`);
  // 3 归了某张单的，不能又说没对上；由我发起、单号只属于这一张单、又没有拆分合并的，归它的流水加上手续费合计等于订单金额，没有哪一行的手续费不能用。
  const claimList = claims.map((item) => item.split('|'));
  for (const [bizId] of claimList) if (isOpen(flowOf.get(bizId))) fail(`${bizId} 已经归了调拨单，又列为没有对上`);
  for (const order of orders.filter((item) => item.sound && item.byMe)) for (const leg of [order.out, order.in]) {
    const own = claimList.filter(([, no, side]) => no === order.no && side === leg.side).map(([bizId]) => flowOf.get(bizId));
    if (!own.length || leg.types.some((type) => !['1对1', '0'].includes(type)) || own.some((flow) => orders.some((other) => other !== order && [other.out, other.in].some((item) => item.numbers.includes(flow.no))))) continue;
    note('归属的金额');
    const total = own.reduce((sum, flow) => sum + (flow.net ?? NaN), 0);
    if (total !== leg.amount) fail(`归到调拨单 ${order.no} ${leg.side} 的流水加上手续费合计 ${total}，与订单金额 ${leg.amount} 不等`);
  }
  // 4 付款已经对上、由我发起的单，收款总得有个下落：对上了，或列为缺少，或有一行方向、币种、金额都相同的在待确认里。
  // 几张单用主对账Id 对上同一行付款的，这一行只够一张单，其中有一张有下落就行。
  const hasWhereabouts = (order) => claimList.some(([, no, side]) => no === order.no && side === 'C') || missing.some((row) => row.order_no === order.no)
    || flows.some((flow) => isPending(flow) && order.in.numbers.includes(flow.no) && flow.side === 'C' && same(flow.currency, order.in.currency) && [order.in.amount, ...order.in.parts].some((amount) => equals(flow, amount)));
  for (const flow of flows.filter((item) => item.side === 'D')) {
    const payers = orders.filter((order) => order.sound && order.byMe && claimList.some(([bizId, no, side]) => bizId === flow.id && no === order.no && side === 'D'));
    const ofReference = payers.filter((order) => isByReference(order.out, flow.no));
    for (const list of [...ofReference.map((order) => [order]), payers.filter((order) => !ofReference.includes(order))]) {
      if (!list.length || list.some((order) => isNetted(order.in))) continue;
      note('收款的下落');
      if (!list.some(hasWhereabouts)) fail(`调拨单 ${list.map((order) => order.no).join('、')} 的付款 ${flow.id} 已经对上，收款既没有对上，也没有列为缺少`);
    }
  }
  // 5 1对多（账单修复表的记录都用得上）缺的，一条就是一笔拆分：只有一个 Reference，金额就是那一笔的。整笔合成一行到了、但按设置不校验的，列一条整笔。
  const rowsOf = (no) => missing.filter((row) => row.order_no === no);
  const isSplit = ({ types, pieces, currency, amount }) => types.length === 1 && ['1对多', '1'].includes(types[0]) && pieces.length > 1 && pieces.every((piece) => piece.ref && same(piece.currency, currency))
    && pieces.reduce((sum, piece) => sum + piece.amount, 0) === amount;
  // 几笔合成一行的，单号是主对账Id，或各笔共用的 Reference。
  const wholeNumbers = (leg) => [...leg.numbers.filter((number) => !leg.refs.includes(number)), ...(leg.refs.length === 1 ? leg.refs : [])];
  const isWholeSkipped = (row, leg) => row.status === 'skipped' && cents(row.amount) === leg.amount && flows.some((flow) => flow.skipped && alike(flow, leg) && equals(flow, leg.amount) && wholeNumbers(leg).includes(flow.no));
  for (const order of orders.filter((item) => item.sound && item.byMe && isSplit(item.in))) for (const row of rowsOf(order.no)) {
    note('拆分的缺少');
    if (!isWholeSkipped(row, order.in) && !order.in.pieces.some((piece) => piece.ref === row.refs && piece.amount === cents(row.amount))) fail(`调拨单 ${order.no} 是 1对多，缺的 ${row.amount}（${row.refs}）不是其中哪一笔`);
  }
  // 6 几张单用主对账Id 对上同一行收款：这一行只够一张单，付款都已经用 Reference 对上的，其余每一张的每一笔都要列为缺少，或在待确认里有一行正好是它
  // （1对多 的几笔合成一行也算，不必是全部的几笔：单号是主对账Id，或各笔共用的 Reference）。
  for (const flow of flows.filter((item) => item.side === 'C')) {
    const sharing = orders.filter((order) => order.sound && order.byMe && !isNetted(order.in) && !order.in.refs.includes(flow.no) && claimList.some(([bizId, no, side]) => bizId === flow.id && no === order.no && side === 'C')
      && claimList.some(([bizId, no, side]) => no === order.no && side === 'D' && isByReference(order.out, flowOf.get(bizId).no)));
    if (sharing.length < 2) continue;
    note('共用一行收款');
    const settled = sharing.filter(({ no, in: leg }) => {
      const mains = leg.numbers.filter((number) => !leg.refs.includes(number));
      const isOpenRow = (numbers, amount) => flows.some((other) => isOpen(other) && (leg.place === null ? maybeAlike(other, leg) : alike(other, leg)) && equals(other, amount) && numbers.includes(other.no));
      const pieces = isSplit(leg) ? leg.pieces : [{ ref: '', amount: leg.amount }];
      const isMerged = (piece) => pieces.length > 1 && Array.from({ length: 2 ** pieces.length }, (_value, some) => pieces.filter((_item, index) => some & 2 ** index))
        .some((some) => some.length > 1 && some.includes(piece) && isOpenRow(wholeNumbers(leg), some.reduce((sum, { amount }) => sum + amount, 0)));
      return isOpenRow(wholeNumbers(leg), leg.amount) || rowsOf(no).some((row) => isWholeSkipped(row, leg)) || pieces.every((piece) => (
        rowsOf(no).some((row) => (!piece.ref || row.refs === piece.ref) && cents(row.amount) === piece.amount) || isOpenRow(piece.ref ? [piece.ref, ...mains] : leg.numbers, piece.amount) || isMerged(piece)));
    });
    if (settled.length < sharing.length - 1) fail(`调拨单 ${sharing.map((order) => order.no).join('、')} 共用一行收款 ${flow.id}，只有 ${settled.length} 张另有下落`);
  }
  // 7 用主对账Id 自动算给一张单的那一行，不能正好是别的单的：1对多 已经用 Reference 对上一部分的，剩下的几笔（或它们的合计）；
  // 不在自己渠道里的，则是哪张单在它自己渠道里的整笔或一笔拆分。
  for (const [bizId, no, side] of claimList) {
    const flow = flowOf.get(bizId);
    const own = side === 'D' ? orderOf.get(no).out : orderOf.get(no).in;
    if (own.refs.includes(flow.no)) continue;
    for (const order of orders.filter((item) => item.no !== no && item.sound)) {
      const leg = side === 'D' ? order.out : order.in;
      if (!leg.numbers.includes(flow.no) || leg.refs.includes(flow.no) || !alike(flow, leg)) continue;
      // 对上了的看归属；没有归属的，只有一行流水都没写它的 Reference 才说得准还没到（别人发起的单，补导的对账单里对上了也不登记）。
      const got = isSplit(leg) ? leg.pieces.filter((piece) => claimList.some(([other, name, way]) => name === order.no && way === side && flowOf.get(other).no === piece.ref)) : [];
      const left = isSplit(leg) ? leg.pieces.filter((piece) => !got.includes(piece)).map((piece) => piece.amount) : [];
      if (isSplit(leg) && leg.pieces.some((piece) => !got.includes(piece) && flows.some((other) => other.no === piece.ref))) continue;
      note('别的单也用这个主对账Id');
      if (got.length && left.length && [...left, left.reduce((sum, amount) => sum + amount, 0)].some((amount) => equals(flow, amount))) fail(`${bizId} 正好是调拨单 ${order.no} 还差的那一笔，却算给了 ${no}`);
      if (own.place !== flow.place && [leg.amount, ...(isSplit(leg) ? leg.pieces.map((piece) => piece.amount) : [])].some((amount) => equals(flow, amount))) {
        fail(`${bizId} 不在调拨单 ${no} 的渠道里，正好是 ${order.no} 在它自己渠道里的一笔，却算给了 ${no}`);
      }
    }
  }
  // 8 缺买入方流水的说明要与列出来的流水对得上。
  for (const row of missing) {
    const { in: leg } = orderOf.get(row.order_no);
    const numbers = [...row.refs.split('/'), ...JSON.parse(row.rule).mainIds].filter(Boolean);
    const near = flows.filter((flow) => numbers.includes(flow.no));
    note(`缺少-${row.status}`);
    if (row.status === 'mismatch' && !near.some((flow) => isOpen(flow) && row.note.includes(flow.id))) fail(`调拨单 ${row.order_no} 说有单号相同的流水，待确认里却没有它`);
    if (row.status === 'skipped' && !near.some((flow) => flow.skipped && maybeAlike(flow, leg) && row.note.includes(flow.id))) fail(`调拨单 ${row.order_no} 说有不校验的流水，对账单里却没有`);
    if (row.status !== 'row-absent' && row.status !== 'channel-absent') continue;
    const fitting = near.filter((flow) => alike(flow, leg) && !flow.skipped);
    if (row.status === 'channel-absent' && flows.some((flow) => flow.place === leg.place)) fail(`调拨单 ${row.order_no} 说没有收款渠道，对账单里却有`);
    // 渠道、方向、币种都相同的流水要么已经归了别的单，要么在待确认里；待确认里的不能比抢它们的收款多。
    for (const flow of fitting) {
      if (isOpen(flow) || claimList.some(([bizId]) => bizId === flow.id) || orders.some((order) => !(order.sound && order.byMe) && order.in.numbers.includes(flow.no))) continue;
      fail(`调拨单 ${row.order_no} 说没有这一笔，但 ${flow.id} 的单号、渠道、方向、币种都相同，又哪里都没有列出来`);
    }
    const open = fitting.filter(isOpen);
    const rivals = orders.filter((order) => open.some((flow) => order.in.numbers.includes(flow.no))).reduce((sum, order) => sum + Math.max(1, order.in.parts.length), 0);
    if (open.length) note('说没有时另有待确认的');
    if (open.length && rivals <= open.length) fail(`调拨单 ${row.order_no} 说没有这一笔，但待确认里有 ${open.length} 行渠道、方向、币种都相同的流水，只有 ${rivals} 笔收款会用到`);
  }
  // 9 差的是手续费的：发生额正好等于用这个单号的一笔，加上手续费就不等，或手续费不能用。按 Reference 是一组流水的合计比这一组单的合计（渠道不同、又不是调拨的几行不算；
  // 付款只看本次对账单，收款连同补导的）；单号是主对账Id 的，是这一行自己的金额比整笔，渠道也相同，用这个单号、金额相同的几笔还没有都对上。
  const sumOf = (list, pick) => list.reduce((sum, flow) => sum + (pick(flow) ?? NaN), 0);
  const dueBy = (leg, no) => (isSplit(leg) ? leg.pieces.filter((piece) => piece.ref === no).reduce((sum, piece) => sum + piece.amount, 0) : leg.amount);
  for (const flow of flows.filter((item) => resultOf.get(item.id)?.reason === 'transfer-fee')) {
    note('差的是手续费');
    const legs = orders.filter((order) => order.sound).flatMap((order) => [order.out, order.in].map((leg) => ({ ...leg, no: order.no }))).filter((leg) => leg.side === flow.side && leg.numbers.includes(flow.no) && same(leg.currency, flow.currency));
    const named = legs.filter((leg) => isSplit(leg) || (leg.types.length === 1 && ['1对1', '0', '多对1'].includes(leg.types[0]) && leg.refs.length === 1)).filter((leg) => leg.refs.includes(flow.no));
    const rows = flows.filter((other) => !other.skipped && other.no === flow.no && other.side === flow.side && same(other.currency, flow.currency) && other.amount !== null && (flow.side === 'C' || other.src === 0)
      && (other.isTransfer || named.some((leg) => leg.place === null || leg.place === other.place)));
    const wanted = named.reduce((sum, leg) => sum + dueBy(leg, flow.no), 0);
    const byReference = named.length > 0 && rows.includes(flow) && sumOf(rows, (other) => other.amount) === wanted && sumOf(rows, (other) => other.net) !== wanted;
    const sharing = legs.filter((leg) => leg.main === flow.no && maybeAlike(flow, leg) && flow.amount === leg.amount);
    // 已经对上的几笔：各张单对上的是哪几行，一样的算一笔（几张单合用一行；1对多 的一张单对上几行的也只算一笔）。
    const got = new Set(sharing.map((leg) => claimList.filter(([, no, side]) => side === flow.side && no === leg.no).map(([bizId]) => bizId).sort().join()).filter(Boolean));
    // 那几行只够同样多的几张单；对上它们的还有别的渠道的单时，一起数。
    const holders = new Set([...sharing.map((leg) => leg.no), ...claimList.filter(([bizId, , side]) => side === flow.side && [...got].some((list) => list.split(',').includes(bizId))).map(([, no]) => no)]);
    const byMain = sharing.some((leg) => alike(flow, leg) && !equals(flow, leg.amount)) && holders.size > got.size;
    if (!byMain && !byReference) fail(`${flow.id} 说差的是手续费，却没有哪张调拨单的金额正好等于发生额`);
  }
}

// 确认之后批次里登记的归属：finals 是叠加调整之后的各行 [{ biz_id, outcome, new_type, adjusted }]，claims 同上。
function checkSettled(tables, { finals, claims }, fail, note) {
  const numberOf = new Map([...tables.buyer, ...tables.bank].map((cells) => [text(cells[D.BANK_HEADERS.indexOf('BizId')]), text(cells[D.BANK_HEADERS.indexOf('ReconciliationId')])]));
  const transfers = records(D.TRANSFER_HEADERS, tables.transfer);
  const repairs = records(REPAIR_HEADERS, tables.repair);
  const finalOf = new Map(finals.map((row) => [row.biz_id, row]));
  for (const [bizId, orderNo, side] of claims.map((item) => item.split('|'))) {
    const no = numberOf.get(bizId);
    const named = repairs.filter((row) => row.本地订单号 === orderNo && row.Reference === no);
    // 单号是这张单的主对账Id，或是这个方向那一笔的 Reference；轧差合并的 Reference 不分方向。
    if (!transfers.some((row) => row.订单号 === orderNo && row.主对账Id === no) && !named.some((row) => row.OriginBillSource.endsWith(side === 'D' ? '-out' : '-in') || row.Type.includes('轧差'))) {
      fail(`${bizId} 登记到调拨单 ${orderNo} ${side}，但单号 ${no} 不是它这一笔的`);
    }
    const row = finalOf.get(bizId);
    if (row && row.outcome === 'pending') fail(`${bizId} 还在待确认里，却登记到了调拨单 ${orderNo}`);
    if (!row || !row.adjusted || row.outcome !== 'changed') continue;
    note('人工改过的归属');
    if (!new RegExp(`^fundtransfer-${side === 'D' ? 'out' : 'in'}`, 'i').test(row.new_type)) fail(`${bizId} 人工改成「${row.new_type}」，却按 ${side} 登记到调拨单 ${orderNo}`);
  }
}

module.exports = { checkProperties, checkSettled };
