'use strict';

// 平盘资金性质校验·网关入账、网关出账、中台出金与银行流水的核对（🔴 资金口径，spec §4.5；沿用旧平盘模块并补上不换汇的判定）。
// 银行的 ReconciliationId、ChannelOrderNo、CustomerRef 任一等于订单单号就是找到了这张单，不比金额。
const { textOf } = require('../cells');
const { IN, OUT, P, INPUT_KINDS, INPUT_LABELS, PAYOUT_PAID } = require('./definitions');
const { DIRECTION, typeKey } = require('./fund-types');
const { currencyKey, comparableAmount, absolute, isZero } = require('./values');

const REASON = Object.freeze({ MERCHANT: 'merchant-empty', STATUS: 'payout-status', UNDETERMINED: 'undetermined', ORDERS: 'orders-disagree', FLOWS: 'flows-disagree' });
// 单号对上了、但不是这一行流水的订单：类型不同、大账号不同。
const OTHER_TYPE = 'type';
const OTHER_MERCHANT = 'merchant';

const NO_FIELDS = Object.freeze({ [INPUT_KINDS.INBOUND]: 'reconId', [INPUT_KINDS.OUTBOUND]: '主对账id', [INPUT_KINDS.PAYOUT]: '渠道流水号' });
// 金额列只关心三种情形：空、0、非 0；认不出的单独标出。
const amountState = (cell) => { const amount = comparableAmount(cell); return textOf(cell) === '' ? '' : amount === null ? 'invalid' : isZero(amount) ? 'zero' : 'nonzero'; };
// 两边的金额（第③步配平盘单用，spec I45）：绝对值；空、0、认不出的为空文本。都放在 fields 的最后。
const sideAmount = (cell) => { const amount = comparableAmount(cell); return amount === null || isZero(amount) ? '' : absolute(amount); };
const READERS = Object.freeze({
  [INPUT_KINDS.INBOUND]: (cells) => ({ no: textOf(cells[IN.reconId]), fields: [textOf(cells[IN.orderNo]), textOf(cells[IN.tradeType]), textOf(cells[IN.merchantId]),
    textOf(cells[IN.currency]), textOf(cells[IN.originCurrency]), sideAmount(cells[IN.amount]), sideAmount(cells[IN.originAmount])] }),
  [INPUT_KINDS.OUTBOUND]: (cells) => ({ no: textOf(cells[OUT.reconId]), fields: [textOf(cells[OUT.orderNo]), textOf(cells[OUT.tradeType]), textOf(cells[OUT.merchantId]),
    textOf(cells[OUT.currency]), textOf(cells[OUT.originCurrency]), amountState(cells[OUT.originAmount]), textOf(cells[OUT.debitCurrency]),
    textOf(cells[OUT.settleCurrency]), amountState(cells[OUT.exchangeDiff]), sideAmount(cells[OUT.amount]), sideAmount(cells[OUT.originAmount]), sideAmount(cells[OUT.debitAmount])] }),
  [INPUT_KINDS.PAYOUT]: (cells) => ({ no: textOf(cells[P.reconId]), fields: [textOf(cells[P.orderNo]), textOf(cells[P.status]), textOf(cells[P.sourceCurrency]),
    textOf(cells[P.targetCurrency]), sideAmount(cells[P.sourceAmount]), sideAmount(cells[P.targetAmount])] })
});
// 一行订单的单号与判定用得到的几列（存进数据文件的就是这些）。
const orderColumns = (kind, cells) => READERS[kind](cells);

const same = (left, right) => currencyKey(left) === currencyKey(right);
const show = (value) => value || '空';
const fx = (text) => ({ kind: 'fx', reason: '', text });
const plain = (text) => ({ kind: 'plain', reason: '', text });
const pending = (reason, text) => ({ kind: 'pending', reason, text });
const notMine = (why, text) => ({ kind: 'none', reason: why, text });
const merchantProblem = (flow, merchantId, label) => {
  if (!flow.merchantId || !merchantId) return pending(REASON.MERCHANT, `${!flow.merchantId ? '银行大账号' : `订单${label}`}为空`);
  return flow.merchantId === merchantId ? null : notMine(OTHER_MERCHANT, `${label}是 ${merchantId}，与银行大账号 ${flow.merchantId} 不同`);
};

function judgeInbound(flow, [, tradeType, merchantId, currency, origin]) {
  const expected = flow.familyKey === 'wire-return' ? 'WireReturn' : 'Inbound-VA';
  if (typeKey(tradeType) !== typeKey(expected)) return notMine(OTHER_TYPE, `tradeType 是「${show(tradeType)}」，不是「${expected}」`);
  const problem = merchantProblem(flow, merchantId, 'merchantId');
  if (problem) return problem;
  const text = `银行币种 ${show(flow.currencyText)}、订单币种 ${show(currency)}、原出金币种 ${show(origin)}`;
  if (!flow.currencyText || !currency || !origin || !same(flow.currencyText, currency)) return pending(REASON.UNDETERMINED, `${text}，判不出是否换汇`);
  return same(origin, currency) ? plain(`${text}，都相同，不换汇`) : fx(`${text}，换汇`);
}
function judgeOutbound(flow, [, tradeType, merchantId, currency, origin, originAmount, debitCurrency, settleCurrency, exchangeDiff]) {
  const isAch = typeKey(tradeType) === 'achreturn';
  if (flow.familyKey === 'ach-return' ? !isAch : isAch || !tradeType) return notMine(OTHER_TYPE, `交易类型是「${show(tradeType)}」`);
  const problem = merchantProblem(flow, merchantId, '账户号');
  if (problem) return problem;
  const bank = flow.currencyText;
  const text = `银行币种 ${show(bank)}、订单币种 ${show(currency)}、原始币种 ${show(origin)}`;
  if (!bank || !currency) return pending(REASON.UNDETERMINED, `${text}，判不出是否换汇`);
  if (!same(bank, currency)) return fx(`${text}，换汇`);
  if (origin && !same(origin, bank)) {
    return originAmount === 'nonzero' ? fx(`${text}，原始金额不为 0，换汇`)
      : pending(REASON.UNDETERMINED, `${text}，但原始金额${originAmount === 'zero' ? '为 0' : originAmount === 'invalid' ? '认不出' : '为空'}，判不出是否换汇`);
  }
  const clashes = [origin ? '' : '原始币种为空', debitCurrency && !same(debitCurrency, bank) ? `银行扣款币种是 ${debitCurrency}` : '',
    settleCurrency && !same(settleCurrency, bank) ? `应结算币种是 ${settleCurrency}` : '',
    exchangeDiff === '' || exchangeDiff === 'zero' ? '' : `汇兑损益${exchangeDiff === 'invalid' ? '认不出' : '不为 0'}`].filter(Boolean);
  return clashes.length ? pending(REASON.UNDETERMINED, `${text}，${clashes.join('、')}，判不出是否换汇`) : plain(`${text}，都相同，不换汇`);
}
function judgePayout(flow, [, status, source, target]) {
  const bank = flow.currencyText;
  const text = `银行币种 ${show(bank)}、源币种 ${show(source)}、目标币种 ${show(target)}`;
  if (status !== PAYOUT_PAID) return pending(REASON.STATUS, `付款状态是「${show(status)}」，不是「${PAYOUT_PAID}」；${text}`);
  if (!bank || !source || !target || !same(bank, source)) return pending(REASON.UNDETERMINED, `${text}，判不出是否换汇`);
  return same(bank, target) ? plain(`${text}，都相同，不换汇`) : fx(`${text}，换汇`);
}
const JUDGES = Object.freeze({ [INPUT_KINDS.INBOUND]: judgeInbound, [INPUT_KINDS.OUTBOUND]: judgeOutbound, [INPUT_KINDS.PAYOUT]: judgePayout });

// 一行流水对一张订单。flow：{ familyKey, currencyText, merchantId }；fields：orderColumns 的结果。
// 返回 { kind: 'fx' | 'plain' | 'pending' | 'none', reason, text }；none 表示这张单不是这一行流水的。
const judgeOrder = (kind, flow, fields) => JUDGES[kind](flow, fields);

// 一张订单两边各是什么币种、多少钱（spec I45）：[流水自己这一边, 另一边]，每边 { cur, amt }，取不到为 null，金额为空、0 或认不出的 amt 为 null。取的是判定换汇时用的那一组列。
//   出账自己这一边：银行扣款币种与流水相同的取银行扣款金额，没有的取币种、原始币种里与流水相同的那一组。
const amountSide = (currencyText, amount) => (currencyText ? { cur: currencyKey(currencyText), amt: amount || null } : null);
const SIDES = Object.freeze({
  [INPUT_KINDS.INBOUND]: (bank, [, , , currency, origin, amount, originAmount]) => [[[currency, amount]], [origin, originAmount]],
  [INPUT_KINDS.OUTBOUND]: (bank, [, , , currency, origin, , debitCurrency, , , amount, originAmount, debitAmount]) => [[...(debitAmount ? [[debitCurrency, debitAmount]] : []), [currency, amount], [origin, originAmount]],
    same(currency, bank) ? [origin, originAmount] : [currency, amount]],
  [INPUT_KINDS.PAYOUT]: (bank, [, , source, target, sourceAmount, targetAmount]) => [[[source, sourceAmount]], [target, targetAmount]]
});
function sidesOfOrder(kind, currencyText, fields) {
  const [owns, other] = SIDES[kind](currencyText, fields);
  const own = owns.find(([text]) => text && same(text, currencyText));
  return [own ? amountSide(...own) : null, amountSide(...other)];
}
// 按平盘单的两边写：Debit 流水自己是卖出边，Credit 流水自己是买入边。
const bySide = (direction, own, other) => (direction === DIRECTION.CREDIT ? { sell: other, buy: own } : { sell: own, buy: other });

// 一行流水对上的全部订单合起来的结论。matches：[{ no, fields, flows, mixed }]：flows 是这张单对上几行流水，mixed 表示这几行的结论不同。
// 返回 { kind: 'fx' | 'plain' | 'pending' | 'none', reason, text }。
function combineOrders(kind, flow, matches) {
  const label = INPUT_LABELS[kind];
  const field = NO_FIELDS[kind];
  if (!matches.length) return { kind: 'none', reason: '', text: `「${label}」里没有这一行的单号` };
  const judged = matches.map((match) => ({ match, ...judgeOrder(kind, flow, match.fields) }));
  const mine = judged.filter((item) => item.kind !== 'none');
  const name = ({ match }) => `${label}：${field} ${match.no} 对上订单 ${show(match.fields[0])}`;
  if (!mine.length) return { kind: 'none', reason: '', text: `${name(judged[0])}，但${judged[0].text}${judged.length > 1 ? `（对上的 ${judged.length} 张单都不是这一行的）` : ''}` };
  const count = mine.length > 1 ? `（共 ${mine.length} 张单）` : '';
  const blocked = mine.find((item) => item.kind === 'pending');
  if (blocked) return pending(blocked.reason, `${name(blocked)}${count}，${blocked.text}`);
  const other = mine.find((item) => item.kind !== mine[0].kind);
  if (other) return pending(REASON.ORDERS, `${name(mine[0])}，${mine[0].text}；订单 ${show(other.match.fields[0])}，${other.text}。对上的 ${mine.length} 张单结论不同`);
  const mixed = mine.find((item) => item.match.mixed);
  if (mixed) return pending(REASON.FLOWS, `${name(mixed)}，${mixed.text}；但这张单对上的 ${mixed.match.flows} 行流水结论不同`);
  const flows = mine.reduce((most, item) => Math.max(most, item.match.flows || 1), 1);
  return { kind: mine[0].kind, reason: '', text: `${name(mine[0])}${count}，${mine[0].text}${flows > 1 ? `（这张单对上 ${flows} 行流水，结论一致）` : ''}` };
}

module.exports = { REASON, NO_FIELDS, orderColumns, judgeOrder, sidesOfOrder, bySide, combineOrders };
