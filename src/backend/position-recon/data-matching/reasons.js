'use strict';

// 平盘对账数据匹配·没有配上的写什么原因（纯函数，spec §4.10）。只写说明，不影响配没配上；没有查实的不写成事实。
// 每个候选（最接近的对方）先判成一条 { order, days, reason, note }，再按 spec 列的先后取第一条；同一级取相差天数少的，再取排在前面的。
const { SIDE_LABELS, otherSide, REASON, REASON_LABELS } = require('./definitions');
const { subtractCanonicalDecimals, absoluteDecimal } = require('../../../main-process/financial-decimal');

const ORDER = Object.freeze([REASON.RULE, REASON.DATE, REASON.MANUAL_CANCEL, REASON.ONE_SIDE, REASON.AMBIGUOUS, REASON.TAKEN, REASON.FEE, REASON.AMOUNT, REASON.NONE]);
const NAMES = 3;
const ALSO = '还有别的流水也对得上，分不出该配给哪一笔';

// total：names 只是其中一部分时，一共有几个；数不清的给 null。
function listNames(names, total = 0) {
  const list = [...new Set(names)];
  const count = total === null ? null : Math.max(total, list.length);
  const text = list.slice(0, NAMES).join('、');
  return `${text}${count === null ? (text.endsWith('行') ? '，还有别的' : ' 等') : count > NAMES ? ` 等 ${count} 个` : ''}`;
}
// 名字后面接着写：汉字结尾的（F1 等 2 行）不空格。
const named = (name) => (/[\u4e00-\u9fff）]$/.test(name) ? name : `${name} `);
// 几张网关单合起来看的，写成它们的合计。
const totalName = (nos) => `${named(listNames(nos))}的合计`;
const moneyText = ({ cur, amt }) => `${cur || '（币种为空）'} ${amt || '（金额为空）'}`;
const gapText = (gap) => (gap === null ? '启用的日期认不出' : gap === 0 ? '同一天' : gap > 0 ? `晚 ${gap} 天` : `早 ${-gap} 天`);

// 取一条：候选按好坏排，都没有的为 null。
function pickReason(candidates) {
  const rank = ({ reason, days = 0 }) => [ORDER.indexOf(reason), days === null ? Infinity : Math.abs(days)];
  return candidates.filter(Boolean).map((item, index) => ({ item, rank: [...rank(item), index] })).sort((left, right) => left.rank[0] - right.rank[0] || left.rank[1] - right.rank[1] || left.rank[2] - right.rank[2])[0]?.item || null;
}

// 一笔流水与平盘单的一边币种金额相同，却没有配上：对方是谁（name），卡在哪里。按下面的先后取第一个，都不是的为 null。isOrder：name 是平盘单；side：平盘单的哪一边；gap：相差几天；inRange：在不在日期范围内，isRule 按字段规则自己的天数看；
// out：几行合成的一笔里超出范围的那一行 { bizId, gap }，它差的天数就是 gap 的为 null。state（taken、rivals 是写好的名字，没有的为空文本）：
//   bad 平盘单不能自动配的原因；otherCur：{ order, gateway } 网关单的另一边只知道币种，与平盘单的不同；elsewhere 这笔流水那张网关单的另一边已经配给了谁；ruled 字段规则指到的是别的平盘单，这里写是哪几张；
//   taken 平盘单的这一边配给了谁；closed 这一边在以前的批次里配过；vetoed 人工取消过这一对；holder 占着平盘单另一边、不让这笔来配的网关单；pointed 字段规则把别的流水指到了平盘单；rivals 只比得了一边时，平盘单留给了谁；isWaited 留给的网关单还有流水在第②步没有确认（同一边没有可点名的）；unclear 只比得了一边时，几张候选的平盘单分不出是哪张，isMixed 它们的另一边是不是不同
function blockingReason({ name, isOrder, side, gap, inRange, out = null, isRule = false, state }) {
  const whose = isOrder ? '' : `但平盘单的${SIDE_LABELS[side]}`;
  const same = `${named(name)}的币种金额相同，`;
  if (state.bad) return { reason: REASON.NONE, note: `${same}但它不能自动配：${REASON_LABELS[state.bad]}` };
  if (state.otherCur) return { reason: REASON.AMOUNT, note: `${named(name)}的${SIDE_LABELS[side]}相同，但${SIDE_LABELS[otherSide(side)]}的币种不同：平盘单是${state.otherCur.order ? ` ${state.otherCur.order}` : '（币种为空）'}，网关单上是 ${state.otherCur.gateway}` };
  if (state.elsewhere) return { reason: REASON.TAKEN, note: `${same}但${state.elsewhere}` };
  if (state.ruled) return { reason: REASON.TAKEN, note: `${same}但${state.ruled}` };
  if (state.taken) return { reason: REASON.TAKEN, note: `${same}${whose}已经配给${state.taken}` };
  if (state.closed) return { reason: REASON.TAKEN, note: `${same}${whose || '这一边'}在以前的批次里已经配过` };
  if (state.vetoed) return { reason: REASON.MANUAL_CANCEL, note: `以前人工取消过与${named(name)}的匹配，不再自动配` };
  if (state.holder) return { reason: REASON.TAKEN, note: `${same}但平盘单的${SIDE_LABELS[otherSide(side)]}由${state.holder}配着，调拨单的两边只能配同一张平盘单` };
  if (!inRange) {
    const days = out ? out.gap : gap;
    return { reason: REASON.DATE, days, note: `${same}${out ? `同一笔里的流水 ${out.bizId} ` : ''}${days === null && isRule ? '按规则算天数的日期认不出' : gapText(days)}${days === null ? '' : isRule ? '，超过这组规则的天数' : '，超出日期范围'}` };
  }
  if (state.pointed) return { reason: REASON.TAKEN, note: `${same}但有字段规则指到${isOrder ? '它' : '平盘单'}的别的流水，留给那一行` };
  if (state.rivals) return { reason: REASON.ONE_SIDE, note: `${same}但只比得了一边，平盘单留给四个值都相同、还没有配上的${state.rivals}` };
  if (state.isWaited) return { reason: REASON.ONE_SIDE, note: `${same}但只比得了一边，平盘单留给四个值都相同、还有流水在第②步没有确认的网关单` };
  if (state.unclear) return { reason: REASON.ONE_SIDE, note: `${same}但只比得了一边，${state.isMixed ? '候选的几张平盘单另一边各不相同，分不出是哪张' : ALSO}` };
  return null;
}
// 查不出卡在哪里的，只写看到的。
const unsettled = ({ name, gap }) => ({ reason: REASON.TAKEN, note: `${named(name)}的币种金额相同，${gapText(gap)}，这次没有自动配上` });

// 差额：正好是哪一笔的手续费（fees），就算手续费的。
function differenceOf(own, theirs, fees) {
  const size = absoluteDecimal(subtractCanonicalDecimals(theirs.amt, own.amt));
  const isFee = fees.some((fee) => fee !== '0' && absoluteDecimal(fee) === size);
  return { reason: isFee ? REASON.FEE : REASON.AMOUNT, size, text: `差 ${size}${isFee ? '，正好是手续费' : ''}` };
}
// 金额不同。own、theirs：这一边两头的金额，币种相同。
function amountReason({ name, side, own, theirs, fees }) {
  const { reason, size, text } = differenceOf(own, theirs, fees);
  return { reason, size, note: `最接近的是${name}：${SIDE_LABELS[side]} ${moneyText(theirs)}，与 ${moneyText(own)} ${text}` };
}

module.exports = { NAMES, ALSO, listNames, named, totalName, moneyText, gapText, pickReason, blockingReason, unsettled, differenceOf, amountReason };
