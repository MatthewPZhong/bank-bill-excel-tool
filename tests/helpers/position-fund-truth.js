'use strict';

// 平盘资金性质校验·真相已知的数据（只给测试用）：几张调拨单共用一个主对账Id（一条资金链上的几段），每一段的付款、收款来没来、差不差手续费都是造的时候定的；同一条链里金额各不相同，一行流水只可能是其中一段的。
// 对照实现与正式代码照同一份 spec 写，可能错在同一处；这里不照规则算，拿定好的真相核对缺买入方流水。渠道、单号、金额均为虚构。
const { CHANNELS, bankRow, transferRow, repairRow } = require('./position-fund-nature');
const { randomizer } = require('./position-fund-random');

const FX_OF = { 'HSBC-SG': 'FX-HSBC', 'SCB-GB': 'FX-SCB', 'UBS-LU': 'FX-UBS', 'DB-US': '' };
const PLACES = Object.keys(FX_OF);

// 返回 { tables（runTables 的参数）, legs }。legs：[{ no, fx 付款渠道的换汇渠道, isMine 由我发起、要换汇, paid 付款到没到, got 收款：absent 没到，exact 到了，gross 只有发生额相等，bad 手续费认不出, biz 收款那一行的 BizId }]。
function chainedTransfers(seed, chains = 40) {
  const { chance, pick, int } = randomizer(seed * 13 + 5);
  const [transfer, bank, legs] = [[], [], []];
  for (let chain = 0; chain < chains; chain += 1) {
    const main = `M${chain}`;
    let [money, pay] = [1000 + int(50) * 10, pick(PLACES)];
    const next = () => { money += 1000 + int(9) * 7; return money; };
    for (let at = 0, count = pick([2, 2, 3]); at < count; at += 1) {
      const [no, recv, isPlain] = [`T${chain}-${at}`, pick(PLACES.filter((place) => place !== pay)), chance(0.25)];
      const out = [pick(['USD', 'USD', 'EUR']), money];
      const into = isPlain ? out : ['HKD', next()];
      next();
      transfer.push(transferRow({ no, main, pay, recv, out, into }));
      const state = {};
      for (const [side, place, [currency, amount]] of [['out', pay, out], ['in', recv, into]]) {
        state[side] = pick(['exact', 'exact', 'gross', 'bad', 'absent', 'absent']);
        if (state[side] === 'absent') continue;
        const [channel, region] = place.split('-');
        const fee = { exact: pick([null, null, 3, -3]), gross: pick([2, -2, 5.5]), bad: null }[state[side]];
        bank.push(bankRow({ biz: `F${no}-${side}`, channel, region, currency, recon: main, fee, type: side === 'out' ? 'FundTransfer-out' : 'FundTransfer-in', [side === 'out' ? 'debit' : 'credit']: state[side] === 'exact' ? amount - (fee || 0) : amount,
          ...(state[side] === 'bad' ? { 'Extra Fee': 'N/A' } : {}) }));
      }
      legs.push({ no, fx: FX_OF[pay], isMine: CHANNELS.mine.includes(FX_OF[pay]) && !isPlain, paid: state.out !== 'absent', got: state.in, biz: `F${no}-in` });
      pay = chance(0.6) ? recv : pick(PLACES);
    }
  }
  // 与调拨无关的一行：各渠道至少有流水，不当成没有导入。
  bank.push(bankRow({ biz: 'Z1', type: 'Reversal', recon: 'ZZ', credit: 1 }));
  for (let at = bank.length - 1; at > 0; at -= 1) { const other = int(at + 1); [bank[at], bank[other]] = [bank[other], bank[at]]; }
  return { tables: { bank, transfer, ...CHANNELS }, legs };
}

const EXTRA = 'JPM-GB'; // 只用来记错渠道的付款；有映射，不归我，也没有单在这里付款、收款

// 几张单共用一个主对账Id，付款的到账方式各种各样；收款有的各到各的，有的用同一个 Reference 合成一行（多对1）。金额也各不相同，但几张单合着付的、对不上金额的，程序不一定认得准是谁的：
// 真正缺的要一笔不少地列出来，可以多问。付款（out）：
//   exact 自己的一行；gross 只有发生额相等；away 记在别的渠道，有的还差手续费；split 拆成两笔，第二笔写主对账Id，有的记在别的渠道；odd 少了几块；together 与别的单合成一行；absent 没付。
//   shared 两张单里前一张拆成两笔，第一笔的 Reference 也是后一张的，后一张的金额又正好等于前一张的第二笔：来的是谁的，单号与金额合起来说得清。
// 收款（got）：absent 没到；exact、gross、bad 同上；whole 与别的单合成一行，short 合成一行、少了几块；alone 该合成一行的，只来了这一张的。
// 返回写法同 chainedTransfers，legs 另有 out 和 isPooled（收款是不是该合成一行的）。
function groupedTransfers(seed, groups = 40) {
  const { chance, pick, int } = randomizer(seed * 29 + 11);
  const [transfer, repair, bank, legs] = [[], [], [], []];
  const flow = (biz, side, place, currency, recon, amount, fee = null, more = {}) => {
    const [channel, region] = place.split('-');
    bank.push(bankRow({ biz, channel, region, currency, recon, fee, type: side === 'out' ? 'FundTransfer-out' : 'FundTransfer-in', [side === 'out' ? 'debit' : 'credit']: amount, ...more }));
  };
  for (let group = 0; group < groups; group += 1) {
    const main = `M${group}`;
    let money = 1000 + int(50) * 10;
    const next = () => { money += 1000 + int(900) * 7; return money; };
    const recv = pick(PLACES);
    const isPooled = chance(0.4);
    const own = Array.from({ length: pick([2, 3, 3, 4]) }, (_value, index) => ({ no: `T${group}-${index}`, pay: pick(PLACES.filter((place) => place !== recv)), recv, out: next(), into: next() }));
    const paying = own.length > 1 && chance(0.4) ? own.slice(0, pick([2, own.length])) : []; // 合着付的几张
    const [lender, borrower] = chance(0.4) ? own.slice(paying.length) : [];
    if (borrower) {
      const [ref, first] = [`S${group}`, 400 + group];
      borrower.out = lender.out - first;
      if (chance(0.7)) borrower.pay = lender.pay;
      for (const [order, number, amount, type] of [[lender, ref, first, '1对多'], [lender, `R${lender.no}`, borrower.out, '1对多'], [borrower, ref, borrower.out, '1对1']]) repair.push(repairRow({ no: order.no, side: 'out', ref: number, type, amount, origin: `O${order.no}` }));
      const how = pick(['borrower', 'borrower', 'lender', 'half', 'both', 'joint', 'none']); // 来了哪几笔；joint 这个 Reference 上的两笔合成一行，只有发生额相等
      const comes = { [lender.no]: ['lender', 'half', 'both', 'joint'].includes(how), [borrower.no]: ['borrower', 'both', 'joint'].includes(how) };
      for (const order of [lender, borrower]) order.paid = comes[order.no] ? 'shared' : 'absent';
      if (['lender', 'half', 'both'].includes(how)) flow(`F${lender.no}-out1`, 'out', lender.pay, 'USD', ref, first);
      if (['lender', 'both'].includes(how)) flow(`F${lender.no}-out2`, 'out', lender.pay, 'USD', `R${lender.no}`, borrower.out);
      if (['borrower', 'both'].includes(how)) flow(`F${borrower.no}-out`, 'out', borrower.pay, 'USD', ref, borrower.out, pick([null, null, 2]));
      if (how === 'joint') flow(`F${group}-joint`, 'out', borrower.pay, 'USD', ref, first + borrower.out, 2);
    }
    for (const [index, order] of own.entries()) {
      const { no, pay, out, into } = order;
      transfer.push(transferRow({ no, main, pay, recv, out: ['USD', out], into: ['HKD', into] }));
      order.paid ||= paying.includes(order) ? 'together' : pick(['exact', 'exact', 'gross', 'away', 'split', 'odd', 'absent', 'absent']);
      const fee = pick([2, -2, 5.5]);
      if (order.paid === 'exact') flow(`F${no}-out`, 'out', pay, 'USD', main, out);
      if (order.paid === 'gross') flow(`F${no}-out`, 'out', pay, 'USD', main, out, fee);
      if (order.paid === 'away') flow(`F${no}-out`, 'out', EXTRA, 'USD', main, out, pick([null, fee]));
      if (order.paid === 'odd') flow(`F${no}-out`, 'out', pay, 'USD', main, out - pick([3, 8]));
      if (order.paid === 'split') {
        const first = 400 + index;
        for (const [ref, amount] of [[`R${no}-1`, first], [`R${no}-2`, out - first]]) repair.push(repairRow({ no, side: 'out', ref, type: '1对多', amount, origin: `O${no}` }));
        flow(`F${no}-out1`, 'out', pay, 'USD', `R${no}-1`, first);
        flow(`F${no}-out2`, 'out', chance(0.5) ? pay : EXTRA, 'USD', main, out - first, pick([null, fee]));
      }
      order.got = pick(['exact', 'exact', 'gross', 'bad', 'absent', 'absent', 'absent']);
      if (isPooled) { order.got = 'absent'; repair.push(repairRow({ no, side: 'in', ref: `G${group}`, type: '多对1', currency: 'HKD', amount: into })); }
    }
    const sum = (list, side) => list.reduce((total, item) => total + item[side], 0);
    if (paying.length) flow(`F${group}-paid`, 'out', paying[0].pay, 'USD', main, sum(paying, 'out'));
    const how = isPooled ? pick(['whole', 'short', 'alone', 'alone', 'absent']) : '';
    if (how === 'alone') { const order = pick(own); order.got = 'alone'; flow(`F${order.no}-in`, 'in', recv, 'HKD', `G${group}`, order.into - 5, 5); }
    if (how === 'whole' || how === 'short') { for (const order of own) order.got = how; flow(`F${group}-got`, 'in', recv, 'HKD', `G${group}`, sum(own, 'into') - (how === 'short' ? 7 : 0)); }
    for (const { no, pay, into, paid, got } of own) {
      if (got === 'exact') flow(`F${no}-in`, 'in', recv, 'HKD', main, into - 3, 3);
      if (got === 'gross') flow(`F${no}-in`, 'in', recv, 'HKD', main, into, 2);
      if (got === 'bad') flow(`F${no}-in`, 'in', recv, 'HKD', main, into, null, { 'Extra Fee': 'N/A' });
      legs.push({ no, fx: FX_OF[pay], isMine: CHANNELS.mine.includes(FX_OF[pay]), out: paid, paid: paid !== 'absent', got, isPooled, biz: ['whole', 'short'].includes(got) ? `F${group}-got` : `F${no}-in` });
    }
  }
  bank.push(...['HSBC-SG', 'SCB-GB', 'UBS-LU', 'DB-US'].map((place, index) => { const [channel, region] = place.split('-'); return bankRow({ biz: `Z${index}`, channel, region, type: 'Reversal', recon: 'ZZ', credit: 1 }); }));
  for (let at = bank.length - 1; at > 0; at -= 1) { const other = int(at + 1); [bank[at], bank[other]] = [bank[other], bank[at]]; }
  return { tables: { bank, transfer, repair, ...CHANNELS, mapping: [...CHANNELS.mapping, { bank: 'JPM', region: 'GB', fxChannel: 'FX-UBS' }] }, legs };
}

module.exports = { chainedTransfers, groupedTransfers };
