'use strict';

// 平盘对账数据匹配·专挤不平说明的随机数据：每对币种一小堆，几张网关单、几行流水、几张平盘单挤在一起，带手续费的、合并账单凑不齐的、几张单共用一行流水的都很多，多数配不上。
// 只用来核对说明里点到的事是不是真的（position-match-notes.js）；配得对不对由 randomRun 那边逐条比。渠道、单号、金额均为虚构；同一个种子结果相同。
const { randomizer } = require('./position-match-random');
const { BOTH, order, gateway, flow } = require('./position-match-files');

const PAYOUT = '换汇下发类-逐笔核对';
const SELLS = ['USD', 'EUR', 'GBP', 'JPY', 'AUD', 'CAD', 'CHF', 'NZD', 'SEK', 'NOK', 'DKK', 'SGD'];
const BUYS = [['HKD', 'THB'], ['MYR', 'IDR'], ['PHP', 'VND'], ['INR', 'KRW'], ['ZAR', 'MXN'], ['BRL', 'TRY'], ['PLN', 'HUF'], ['CZK', 'ILS'], ['AED', 'SAR'], ['QAR', 'KWD'], ['BHD', 'OMR'], ['EGP', 'KES']];
const amountAt = (gate, side) => (gate[side] && gate[side][1]) || 0;
const sumAt = (gates, side) => gates.reduce((sum, gate) => sum + amountAt(gate, side), 0);

function crowdedRun(seed) {
  const r = randomizer(seed * 104729 + 7);
  const { chance, pick, int } = r;
  const [orders, flows] = [[], []];
  // 几张网关单里随机取几张，至少一张。
  const someOf = (gates, odds) => { const list = gates.filter(() => chance(odds)); return list.length || !gates.length ? list : [pick(gates)]; };

  // 一笔付款或收款：总额 amount，拆成 parts 行；合并账单的几行对着的网关单可以不同，有一行还没确认、不在同一个换汇渠道的，整笔凑不齐。
  function addPayment(name, side, cur, amount, link, linkOf, { parts, isMerged, isClean }) {
    const [fx, sick] = [chance(0.85) || isClean ? 'FX-A' : 'FX-B', !isClean && chance(0.15) ? pick(['pending', 'type']) : ''];
    const rows = [];
    let rest = amount;
    for (let part = 0; part < parts && rest > 0; part += 1) {
      const piece = part === parts - 1 ? rest : Math.max(1, Math.round(amount / parts) - 1);
      rest -= piece;
      const ill = isClean ? '' : sick || (chance(0.06) ? 'pending' : chance(0.04) ? 'type' : '');
      rows.push(flow({
        biz: `${name}${parts > 1 ? 'abc'[part] : ''}`, [side]: [cur, piece], fee: isClean ? null : chance(0.35) ? pick([1, 1, 2, -1]) : chance(0.03) ? 'bad' : null, fx: chance(0.94) || isClean ? fx : 'FX-B',
        recon: isMerged ? `${name}R` : '', merged: isMerged, link: isClean || chance(isMerged ? 0.7 : 0.8) ? link : linkOf(), pending: ill === 'pending', ...(ill === 'type' ? { type: side === 'sell' ? 'FX-buy' : 'FX-sell' } : {}), bill: pick(['12-10', '12-10', '12-10', '12-11', '11-01'])
      }));
    }
    if (isMerged && rows.some((row) => row.pending || row.fx !== rows[0].fx)) for (const row of rows) row.partial = true;
    flows.push(...rows);
  }

  SELLS.forEach((sellCur, at) => {
    const [name, [buyCur, otherCur]] = [`C${at}`, BUYS[at]];
    const isShared = chance(0.2); // 一行付了这几张调拨单，合计相等，平盘单却没有全到
    const gates = Array.from({ length: isShared ? 2 + int(3) : 1 + int(4) }, (_item, n) => (isShared
      ? gateway(`${name}G${n}`, [sellCur, pick([10, 20, 30])], [chance(0.12) ? otherCur : buyCur, pick([100, 200])])
      : gateway(`${name}G${n}`, chance(0.05) ? null : [sellCur, chance(0.06) ? null : pick([10, 20, 30, 40])], chance(0.08) ? null : [chance(0.12) ? otherCur : buyCur, chance(0.1) ? null : pick([100, 200, 300])], chance(0.8) ? 'transfer' : 'outbound')));
    if (isShared) {
      addPayment(`${name}F0`, 'sell', sellCur, sumAt(gates, 'sell'), gates, null, { parts: 1 + int(2), isMerged: chance(0.5), isClean: true });
      if (chance(0.6)) { const list = gates.filter((gate) => gate.buy[0] === buyCur); if (list.length) addPayment(`${name}F1`, 'buy', buyCur, sumAt(list, 'buy'), list, null, { parts: 1, isMerged: false, isClean: true }); }
    } else {
      for (let n = 0, count = 1 + int(4); n < count; n += 1) {
        const side = chance(0.7) ? 'sell' : 'buy';
        // 不是调拨单的网关单只有一边：标识里有借贷方向，两边的流水不会对着同一张。
        const able = gates.filter(({ kind }) => side === 'sell' || kind === 'transfer');
        // 对着几张，付的多半是它们的合计，有时只是其中一张的，或者差一点。
        const linkOf = () => (chance(0.08) ? [] : someOf(able, 0.55));
        const link = linkOf();
        const amount = Math.max(1, (sumAt(link.length === 0 ? gates : chance(0.6) ? link : [pick(link)], side) || 30) + (chance(0.35) ? pick([-10, 10, -1, 1, -5]) : 0));
        const parts = chance(0.45) ? 2 + int(2) : 1;
        addPayment(`${name}F${n}`, side, side === 'sell' ? sellCur : buyCur, amount, link, linkOf, { parts, isMerged: parts > 1 && chance(0.6), isClean: false });
      }
    }
    // 平盘单的金额多半照网关单的，也常常正好等于某一行流水含手续费的金额。
    const seen = (side) => [...flows.filter((row) => row.biz.startsWith(`${name}F`) && row.currency === (side === 'sell' ? sellCur : buyCur)).map((row) => Number(row.total || row.amount)), ...gates.map((gate) => amountAt(gate, side)).filter(Boolean), 30];
    for (let n = 0, count = 1 + int(3); n < count; n += 1) {
      const list = someOf(gates, isShared ? 0.4 : 0.6);
      const sell = chance(isShared ? 0.8 : 0.5) ? sumAt(list, 'sell') : pick(seen('sell')) + (chance(0.3) ? pick(seen('sell')) : 0);
      const buy = chance(0.7) ? sumAt(list, 'buy') : pick([100, 200, 300, 400, 500, 600]);
      orders.push(order({ biz: `${name}P${n}`, no: `${name}N${n}`, channel: chance(0.9) ? 'FX-A' : 'FX-B', sell: [sellCur, sell || 30], buy: [chance(0.95) ? buyCur : otherCur, buy || 200] }));
    }
  });
  return { channels: [{ channel: 'FX-A', method: BOTH }, { channel: 'FX-B', method: chance(0.5) ? PAYOUT : BOTH }], orders, flows };
}

module.exports = { crowdedRun };
