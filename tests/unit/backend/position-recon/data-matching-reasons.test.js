'use strict';

// 不平原因的纯函数（spec §4.10）：取哪一条、点名几个、差额算不算手续费、卡住的几种情况按什么先后写。整条运行里的说明见 position-match-notes.test.js。
const test = require('node:test');
const assert = require('node:assert/strict');

const { REASON } = require('../../../../src/backend/position-recon/data-matching/definitions');
const { listNames, named, moneyText, gapText, pickReason, blockingReason, unsettled, differenceOf, amountReason } = require('../../../../src/backend/position-recon/data-matching/reasons');

test('点名：最多写三个，多出来的写一共几个；相同的只算一个；数不清的写「等」', () => {
  assert.equal(listNames(['A']), 'A');
  assert.equal(listNames(['A', 'B', 'C']), 'A、B、C');
  assert.equal(listNames(['A', 'B', 'C', 'D']), 'A、B、C 等 4 个');
  assert.equal(listNames(['A', 'A', 'B']), 'A、B');
  assert.equal(listNames(['A', 'B', 'C'], 12), 'A、B、C 等 12 个');
  assert.equal(listNames(['A', 'B', 'C'], 2), 'A、B、C', '总数比列出来的少，按列出来的');
  assert.equal(listNames(['A', 'B'], null), 'A、B 等');
  assert.equal(listNames(['A', 'B 等 2 行'], null), 'A、B 等 2 行，还有别的', '最后一个自己带着「等几行」的，不再接一个「等」');
  // 名字后面接着写：汉字、右括号结尾的不空格。
  assert.deepEqual(['流水 F1', '流水 F1 等 2 行', '流水 F1（待确认）'].map(named), ['流水 F1 ', '流水 F1 等 2 行', '流水 F1（待确认）']);
});

test('金额与天数的写法', () => {
  assert.deepEqual([{ cur: 'USD', amt: '1.5' }, { cur: '', amt: '1' }, { cur: 'USD', amt: '' }].map(moneyText), ['USD 1.5', '（币种为空） 1', 'USD （金额为空）']);
  assert.deepEqual([null, 0, 1, -3].map(gapText), ['启用的日期认不出', '同一天', '晚 1 天', '早 3 天']);
});

test('几条里取哪一条：先看原因的先后，同一种取相差天数少的，再取排在前面的', () => {
  assert.equal(pickReason([]), null);
  assert.equal(pickReason([null, undefined]), null);
  // spec 列的先后，从前到后。
  const order = [REASON.RULE, REASON.DATE, REASON.MANUAL_CANCEL, REASON.ONE_SIDE, REASON.AMBIGUOUS, REASON.TAKEN, REASON.FEE, REASON.AMOUNT, REASON.NONE];
  for (let at = 0; at + 1 < order.length; at += 1) {
    assert.equal(pickReason([{ reason: order[at + 1] }, null, { reason: order[at] }]).reason, order[at], `${order[at]} 在 ${order[at + 1]} 前面`);
  }
  const date = (days, note) => ({ reason: REASON.DATE, days, note });
  assert.equal(pickReason([date(20, 'a'), date(-15, 'b'), date(16, 'c')]).note, 'b', '早的、晚的都按差几天比');
  assert.equal(pickReason([date(null, 'a'), date(30, 'b')]).note, 'b', '日期认不出的排在最后');
  assert.equal(pickReason([date(15, 'a'), date(-15, 'b')]).note, 'a');
});

test('币种金额相同却没有配上：按先后取第一个，前面的不成立才轮到后面', () => {
  // 从后往前，一条一条加上去：每加一条，写的都是新加的那条。
  const steps = [
    ['unclear', true, REASON.ONE_SIDE, '流水 F1 的币种金额相同，但只比得了一边，还有别的流水也对得上，分不出该配给哪一笔'],
    ['isMixed', true, REASON.ONE_SIDE, '流水 F1 的币种金额相同，但只比得了一边，候选的几张平盘单另一边各不相同，分不出是哪张'],
    ['isWaited', true, REASON.ONE_SIDE, '流水 F1 的币种金额相同，但只比得了一边，平盘单留给四个值都相同、还有流水在第②步没有确认的网关单'],
    ['rivals', '流水 F7', REASON.ONE_SIDE, '流水 F1 的币种金额相同，但只比得了一边，平盘单留给四个值都相同、还没有配上的流水 F7'],
    ['pointed', true, REASON.TAKEN, '流水 F1 的币种金额相同，但有字段规则指到平盘单的别的流水，留给那一行'],
    ['range', null, REASON.DATE, '流水 F1 的币种金额相同，晚 20 天，超出日期范围'],
    ['holder', '调拨单 T9 ', REASON.TAKEN, '流水 F1 的币种金额相同，但平盘单的买入由调拨单 T9 配着，调拨单的两边只能配同一张平盘单'],
    ['vetoed', true, REASON.MANUAL_CANCEL, '以前人工取消过与流水 F1 的匹配，不再自动配'],
    ['closed', true, REASON.TAKEN, '流水 F1 的币种金额相同，但平盘单的卖出在以前的批次里已经配过'],
    ['taken', '流水 F8、流水 F9', REASON.TAKEN, '流水 F1 的币种金额相同，但平盘单的卖出已经配给流水 F8、流水 F9'],
    ['ruled', '字段规则指到的是平盘单 N2，不改配别的', REASON.TAKEN, '流水 F1 的币种金额相同，但字段规则指到的是平盘单 N2，不改配别的'],
    ['elsewhere', '它那张网关单的另一边配给了平盘单 N3', REASON.TAKEN, '流水 F1 的币种金额相同，但它那张网关单的另一边配给了平盘单 N3'],
    ['otherCur', { order: 'HKD', gateway: 'CNY' }, REASON.AMOUNT, '流水 F1 的卖出相同，但买入的币种不同：平盘单是 HKD，网关单上是 CNY'],
    ['bad', REASON.BIZ_ID, REASON.NONE, '流水 F1 的币种金额相同，但它不能自动配：BizId 为空或重复']
  ];
  const state = { bad: '', otherCur: null, elsewhere: '', ruled: '', taken: '', closed: false, vetoed: false, holder: '', pointed: false, rivals: '', isWaited: false, unclear: false };
  let inRange = true;
  const now = () => blockingReason({ name: '流水 F1', isOrder: false, side: 'sell', gap: 20, inRange, state });
  assert.equal(now(), null, '都不是的，查不出来');
  for (const [key, value, reason, note] of steps) {
    if (key === 'range') inRange = false; else state[key] = value;
    const found = now();
    assert.deepEqual([found.reason, found.note], [reason, note], key);
  }
});

test('对方是平盘单时换一种说法；日期的几种写法', () => {
  const none = { bad: '', otherCur: null, elsewhere: '', ruled: '', taken: '', closed: false, vetoed: false, holder: '', pointed: false, rivals: '', isWaited: false, unclear: false };
  const at = (more, state = {}) => blockingReason({ name: '平盘单 N1', isOrder: true, side: 'buy', gap: -16, inRange: true, ...more, state: { ...none, ...state } }).note;
  assert.equal(at({}, { taken: '流水 F2' }), '平盘单 N1 的币种金额相同，已经配给流水 F2');
  assert.equal(at({}, { closed: true }), '平盘单 N1 的币种金额相同，这一边在以前的批次里已经配过');
  assert.equal(at({}, { pointed: true }), '平盘单 N1 的币种金额相同，但有字段规则指到它的别的流水，留给那一行');
  assert.equal(at({}, { otherCur: { order: '', gateway: 'CNY' } }), '平盘单 N1 的买入相同，但卖出的币种不同：平盘单是（币种为空），网关单上是 CNY');
  assert.equal(at({ inRange: false }), '平盘单 N1 的币种金额相同，早 16 天，超出日期范围');
  assert.equal(at({ inRange: false, isRule: true }), '平盘单 N1 的币种金额相同，早 16 天，超过这组规则的天数');
  assert.equal(at({ inRange: false, gap: null }), '平盘单 N1 的币种金额相同，启用的日期认不出');
  assert.equal(at({ inRange: false, gap: null, isRule: true }), '平盘单 N1 的币种金额相同，按规则算天数的日期认不出');
  const early = { inRange: false, gap: 3, out: { bizId: 'F2', gap: -20 } };
  assert.equal(at(early), '平盘单 N1 的币种金额相同，同一笔里的流水 F2 早 20 天，超出日期范围');
  assert.equal(blockingReason({ name: '流水 F1 等 2 行', isOrder: false, side: 'buy', ...early, state: none }).days, -20);
  assert.equal(at({ inRange: false, gap: null, out: { bizId: 'F2', gap: null } }), '平盘单 N1 的币种金额相同，同一笔里的流水 F2 启用的日期认不出');
  assert.equal(at({ inRange: false, gap: null, isRule: true, out: { bizId: 'F2', gap: null } }), '平盘单 N1 的币种金额相同，同一笔里的流水 F2 按规则算天数的日期认不出');
  assert.deepEqual(unsettled({ name: '平盘单 N1', gap: 3 }), { reason: REASON.TAKEN, note: '平盘单 N1 的币种金额相同，晚 3 天，这次没有自动配上' });
});

test('差额正好等于哪一笔的手续费才算手续费的：手续费为 0 的不算，正负不分', () => {
  const [own, theirs] = [{ cur: 'USD', amt: '100' }, { cur: 'USD', amt: '98.5' }];
  assert.deepEqual(differenceOf(own, theirs, ['1.5']), { reason: REASON.FEE, size: '1.5', text: '差 1.5，正好是手续费' });
  assert.deepEqual(differenceOf(own, theirs, ['0', '-1.5']).reason, REASON.FEE);
  assert.deepEqual(differenceOf(own, theirs, ['1', '0']), { reason: REASON.AMOUNT, size: '1.5', text: '差 1.5' });
  assert.equal(differenceOf(own, own, ['0']).reason, REASON.AMOUNT);
  // 按十进制算，不经浮点。
  assert.equal(differenceOf({ amt: '0.3' }, { amt: '0.1' }, []).size, '0.2');
  assert.equal(differenceOf({ amt: '12345678901234567890.12' }, { amt: '12345678901234567890.11' }, []).size, '0.01');
  assert.deepEqual(amountReason({ name: '平盘单 N1', side: 'sell', own, theirs, fees: ['1.5'] }), { reason: REASON.FEE, size: '1.5', note: '最接近的是平盘单 N1：卖出 USD 98.5，与 USD 100 差 1.5，正好是手续费' });
});
