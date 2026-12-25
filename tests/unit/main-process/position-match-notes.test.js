'use strict';

// 平盘对账数据匹配·没有配上的写什么原因（spec §4.10）：两头各写各的，写的都要是查实的。每一条都按输入先想好应当写什么，再与结果比。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { order, gateway, flow, runMatching, orderGaps, flowGaps, pairsOf } = require('../../helpers/position-match-files');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-match-notes-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const [SELL, BUY, HALF] = [['USD', 100], ['HKD', 780], [['USD', 50], ['HKD', 390]]];
const SELL_ONLY = [{ channel: 'FX-A', method: '换汇下发类-逐笔核对' }];
const link = (no, sell = SELL, buy = BUY) => gateway(no, sell, buy);
const P1 = order({ biz: 'P1', no: 'N1' });
const ruleConfig = (field, operator, orderField) => ({ general: { rules: [{ side: 'sell', enabled: true, conditions: [{ field, operator, orderField }], lateDays: 3, earlyDays: 3 }] } });
const BY_REF = ruleConfig('CustomerRef', '包含', '业务订单号');
const BY_MERCHANT = ruleConfig('MerchantId', '等于', 'MerchantId(SELL)');
// 没有配上的各写了什么：{ 'P1 sell': 'none …', F1: 'fee …' }。没说 both 的只核对付款。
function notesOf({ both = false, ...input }) {
  const result = runMatching(dir, { ...(both ? {} : { channels: SELL_ONLY }), ...input });
  return Object.assign(Object.fromEntries([...orderGaps(result).map(({ order: biz, side, reason, note }) => [`${biz} ${side}`, `${reason} ${note}`]), ...flowGaps(result).map(({ flow: biz, reason, note }) => [biz, `${reason} ${note}`])]), { pairs: pairsOf(result) });
}
const pick = (notes, ...names) => names.map((name) => notes[name]);

test('字段规则指到很多张、很多行：金额相同的那张在第 9 个也要找到，个数写全', () => {
  const nine = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({ n, sell: ['USD', n === 9 ? 100 : n] }));
  const late = 'rule-failed 字段规则第 1 组';
  const orders = notesOf({ config: BY_MERCHANT, orders: nine.map(({ n, sell }) => order({ biz: `P${n}`, no: `N${n}`, sell, 'MerchantId(SELL)': 'M1' })), flows: [flow({ biz: 'F1', sell: SELL, link: link('T1'), bill: '12-20', MerchantId: 'M1' })] });
  assert.deepEqual(pick(orders, 'F1', 'P1 sell', 'P9 sell'), [`${late}指到平盘单 N9、平盘单 N1、平盘单 N2 等 9 个：平盘单 N9 的币种金额相同，晚 10 天，超过这组规则的天数`,
    `${late}有流水 F1 指到它：流水 F1 是 USD 100，与平盘单的卖出 USD 1 不同，差 99`, `${late}有流水 F1 指到它：流水 F1 的币种金额相同，晚 10 天，超过这组规则的天数`]);
  const flows = notesOf({ config: BY_MERCHANT, orders: [order({ biz: 'P1', no: 'N1', 'MerchantId(SELL)': 'M1' })], flows: nine.map(({ n, sell }) => flow({ biz: `F${n}`, sell, link: link(`T${n}`, sell), bill: '12-20', MerchantId: 'M1' })) });
  assert.deepEqual(pick(flows, 'P1 sell', 'F1', 'F9'), [`${late}有流水 F9、F1、F2 等 9 个指到它：流水 F9 的币种金额相同，晚 10 天，超过这组规则的天数`,
    `${late}指到平盘单 N1：平盘单 N1 的卖出是 USD 100，与流水 USD 1 不同，差 99`, `${late}指到平盘单 N1：平盘单 N1 的币种金额相同，晚 10 天，超过这组规则的天数`]);
});

test('一笔几行的字段规则：共同指到一张、没有共同的、只有几行指到，两头都写明', () => {
  const orders = [P1, order({ biz: 'P2', no: 'N2' })];
  const flows = (one, two) => [flow({ biz: 'F1', sell: ['USD', 40], link: link('T1'), bill: '12-20', CustomerRef: one }), flow({ biz: 'F2', sell: ['USD', 60], link: link('T1'), bill: '12-20', CustomerRef: two })];
  const late = '的币种金额相同，晚 10 天，超过这组规则的天数';
  const common = notesOf({ config: BY_REF, orders, flows: flows('N1 N2', 'N2') });
  assert.deepEqual(pick(common, 'F1', 'P2 sell', 'P1 sell'), [`rule-failed 字段规则第 1 组指到平盘单 N2：平盘单 N2 ${late}`, `rule-failed 字段规则第 1 组有流水 F1、F2 指到它：流水 F1 等 2 行${late}`,
    'rule-failed 字段规则第 1 组有流水 F1 指到它：流水 F1 等 2 行的币种金额相同，但字段规则指到的是平盘单 N2，不改配别的']);
  assert.deepEqual(pick(notesOf({ config: BY_REF, orders, flows: flows('N1', 'N2') }), 'F1', 'P1 sell'), ['rule-failed 字段规则第 1 组：一笔里的几行没有共同指到的平盘单',
    'rule-failed 字段规则第 1 组有流水 F1 指到它：流水 F1 等 2 行的币种金额相同，但一笔里的几行没有找到都指到的平盘单，不能一起配']);
  assert.deepEqual(pick(notesOf({ config: BY_REF, orders, flows: flows('N1', '无') }), 'F2', 'P2 sell'), ['rule-failed 字段规则第 1 组只指到了一笔里的几行，另外几行没有指到平盘单，不能一起配',
    'taken 流水 F1 等 2 行的币种金额相同，但一笔里只有几行有字段规则指到平盘单，不能一起配']);
});

test('字段规则指到了别的单、指到两张分不出是哪张：没有指到的那张也写明为什么不配', () => {
  const other = notesOf({ config: BY_REF, orders: [P1, order({ biz: 'P2', no: 'N2', settle: '12-01' })], flows: [flow({ biz: 'F1', sell: SELL, link: link('T1'), CustomerRef: 'N2' })] });
  assert.deepEqual(pick(other, 'P1 sell', 'P2 sell'), ['taken 流水 F1 的币种金额相同，但字段规则指到的是平盘单 N2，不改配别的', 'rule-failed 字段规则第 1 组有流水 F1 指到它：流水 F1 的币种金额相同，晚 9 天，超过这组规则的天数']);
  const either = notesOf({ config: BY_MERCHANT, orders: [order({ biz: 'P1', no: 'N1', 'MerchantId(SELL)': 'M1' }), order({ biz: 'P2', no: 'N2', buy: ['HKD', 781], 'MerchantId(SELL)': 'M1' })], flows: [flow({ biz: 'F1', sell: SELL, MerchantId: 'M1' })] });
  const unclear = '的币种金额相同，但只比得了一边，候选的几张平盘单另一边各不相同，分不出是哪张';
  assert.deepEqual(pick(either, 'F1', 'P2 sell'), [`rule-failed 字段规则第 1 组指到平盘单 N1、平盘单 N2：平盘单 N1 ${unclear}`, `rule-failed 字段规则第 1 组有流水 F1 指到它：流水 F1 ${unclear}`]);
  // 同一笔的两行里只有后一行指到：留那一行说明，另一行算多出来的。
  const again = notesOf({ config: BY_REF, orders: [P1], flows: [flow({ biz: 'F1', sell: SELL, link: link('T1'), bill: '12-20' }), flow({ biz: 'F2', sell: SELL, link: link('T1'), bill: '12-20', CustomerRef: 'N1' })] });
  assert.deepEqual(pick(again, 'F1', 'F2'), ['repeat 与流水 F2 是同一笔，只认一行', 'rule-failed 字段规则第 1 组指到平盘单 N1：平盘单 N1 的币种金额相同，晚 10 天，超过这组规则的天数']);
});

test('共用流水的几张单：整组没有配上是卡在哪一张，两头写的一样', () => {
  const flows = [flow({ biz: 'F1', sell: ['USD', 150], link: [link('T1'), link('T2', ...HALF)] })];
  const P2 = (more) => order({ biz: 'P2', no: 'N2', sell: HALF[0], buy: HALF[1], ...more });
  const ahead = '网关单 T1、T2 共用流水，要整组都配上：';
  const matched = (no) => `对得上的有流水 F1（网关单 ${no}），但 T1、T2 共用流水，要整组都配上：`;
  const late = 'T2 对着的平盘单 N2 的币种金额相同，晚 20 天，超出日期范围';
  assert.deepEqual(pick(notesOf({ orders: [P1, P2({ settle: '11-20' })], flows }), 'F1', 'P1 sell', 'P2 sell'), [`date-range ${ahead}${late}`, `none ${matched('T1')}${late}`, `date-range ${matched('T2')}${late}`]);
  const taken = 'T2 对着的平盘单 N2 的币种金额相同，已经配给流水 F2';
  assert.deepEqual(pick(notesOf({ orders: [P1, P2({ main: 'OLD-2' })], flows: [...flows, flow({ biz: 'F2', sell: HALF[0], main: 'OLD-2' })] }), 'F1', 'P1 sell', 'pairs'), [`taken ${ahead}${taken}`, `none ${matched('T1')}${taken}`, ['P2 sell F2']]);
  const fee = 'T1、T2 的卖出合计 USD 150，与流水 USD 155 差 5，正好是手续费；也没有合计卖出 USD 155、买入 HKD 1170 的平盘单';
  assert.deepEqual(pick(notesOf({ orders: [P1, P2()], flows: [flow({ biz: 'F1', sell: ['USD', 150], fee: 5, link: [link('T1'), link('T2', ...HALF)] })] }), 'F1', 'P2 sell'), [`fee ${ahead}${fee}`, `none ${matched('T2')}${fee}`]);
  const total = 'T1 没有卖出 USD 100、买入 HKD 780 的平盘单；按合计找的平盘单 N3 的币种金额相同，晚 20 天，超出日期范围';
  assert.deepEqual(pick(notesOf({ orders: [order({ biz: 'P3', no: 'N3', sell: ['USD', 150], buy: ['HKD', 1170], settle: '11-20' })], flows }), 'F1', 'P3 sell'),
    [`date-range ${ahead}${total}`, `date-range 对得上的有流水 F1（网关单 T1、T2 的合计），但 T1、T2 共用流水，要整组都配上：${total}`]);
});

test('共用流水的两张单四个值相同：平盘单不够两张；够两张、其中一张的日期哪张都对不上', () => {
  const flows = [flow({ biz: 'F1', sell: ['USD', 200], link: [link('T1'), link('T2')] })];
  const short = 'T1、T2 都是卖出 USD 100、买入 HKD 780，这样的平盘单不够 2 张；也没有合计卖出 USD 200、买入 HKD 1560 的平盘单';
  assert.equal(notesOf({ orders: [P1], flows }).F1, `none 网关单 T1、T2 共用流水，要整组都配上：${short}`);
  // T1 的收款 12-10 到，两张都行；T2 的 12-31 才到，离近的那张也有 19 天。
  const late = notesOf({ both: true, orders: [P1, order({ biz: 'P2', no: 'N2', settle: '12-12' })], flows: [...flows, flow({ biz: 'F2', buy: BUY, link: link('T1') }), flow({ biz: 'F3', buy: BUY, link: link('T2'), bill: '12-31' })] });
  assert.equal(late.F2, 'date-range 网关单 T1、T2 共用流水，要整组都配上：T2 对着的平盘单 N2 的币种金额相同，晚 19 天，超出日期范围');
});

test('按合计配上、另一边没有到齐：到了的那一行与平盘单缺的那一边都写明还差哪张', () => {
  const notes = notesOf({ both: true, orders: [order({ biz: 'P3', no: 'N3', sell: ['USD', 150], buy: ['HKD', 1170] })], flows: [flow({ biz: 'F1', sell: ['USD', 150], link: [link('T1'), link('T2', ...HALF)] }), flow({ biz: 'F2', buy: BUY, link: link('T1') })] });
  assert.deepEqual(notes, { pairs: ['P3 sell F1'], 'P3 buy': 'none 网关单 T1、T2 共用流水，已经按合计配给平盘单 N3，买入那边 T2 还没有流水', F2: 'none 网关单 T1、T2 共用流水，要整组都配上：已经按合计配给平盘单 N3，买入那边 T2 还没有流水' });
});

test('调拨单：另一边由别的调拨单占着、另一边配上了这一边差手续费、两边要一起配', () => {
  const held = notesOf({ both: true, orders: [P1], flows: [flow({ biz: 'F1', sell: SELL, link: link('T1') }), flow({ biz: 'F2', buy: BUY, link: gateway('O2', SELL, BUY, 'inbound') })] });
  const reason = '的币种金额相同，但平盘单的卖出由调拨单 T1 配着，调拨单的两边只能配同一张平盘单';
  assert.deepEqual(held, { pairs: ['P1 sell F1'], 'P1 buy': `taken 流水 F2 ${reason}`, F2: `taken 平盘单 N1 ${reason}` });
  const half = notesOf({ both: true, orders: [P1], flows: [flow({ biz: 'F1', sell: SELL, link: link('T1') }), flow({ biz: 'F2', buy: BUY, fee: 2, link: link('T1') })] });
  assert.deepEqual(pick(half, 'F2', 'P1 buy'), ['fee 另一边配给了平盘单 N1。平盘单 N1 的买入是 HKD 780，与流水 HKD 782 不同，差 2，正好是手续费', 'fee 流水 F2 是 HKD 782，与平盘单的买入 HKD 780 不同，差 2，正好是手续费']);
  // 付款超出日期范围，只看收款本来配得上；平盘单的卖出留给字段规则指到的 F3，付款要不了，收款也就不能单独去。
  const together = notesOf({ both: true, config: BY_REF, orders: [P1], flows: [flow({ biz: 'F1', sell: SELL, link: link('T1'), bill: '11-20' }), flow({ biz: 'F2', buy: BUY, link: link('T1') }), flow({ biz: 'F3', sell: SELL, link: link('T3'), bill: '12-20', CustomerRef: 'N1' })] });
  assert.deepEqual(pick(together, 'pairs', 'F2', 'P1 buy'), [[], 'taken 平盘单 N1 的币种金额相同，但同一张网关单的流水 F1 要一起配：平盘单 N1 的币种金额相同，但有字段规则指到它的别的流水，留给那一行',
    'taken 流水 F2 的币种金额相同，但同一张网关单的流水 F1 要一起配：流水 F1 的币种金额相同，但有字段规则指到平盘单的别的流水，留给那一行']);
});

test('调拨单的另一边配上了：这一边的流水还没确认资金性质的，只说一遍', () => {
  const notes = notesOf({ both: true, orders: [P1], flows: [flow({ biz: 'F1', sell: SELL, link: link('T1') }), flow({ biz: 'F2', buy: BUY, link: link('T1'), pending: true })] });
  assert.equal(notes['P1 buy'], 'none 调拨单 T1 的买入那边是流水 F2，第②步还没有确认资金性质');
});

test('没有这样的流水与平盘单：写明两边各是多少，另有待确认的点名；另一边只知道币种的写币种', () => {
  assert.equal(notesOf({ orders: [P1], flows: [flow({ biz: 'F1', sell: SELL, link: link('T1'), pending: true })] })['P1 sell'], 'none 没有卖出 USD 100（买入 HKD 780）的流水；第②步还没确认资金性质的流水 F1 与它相同');
  assert.equal(notesOf({ orders: [order({ biz: 'P1', sell: ['EUR', 7] })], flows: [flow({ biz: 'F1', sell: SELL, link: link('T1') })] }).F1, 'none 没有卖出 USD 100、买入 HKD 780 的平盘单');
  const currency = notesOf({ orders: [order({ biz: 'P1', no: 'N1', buy: ['EUR', 92] })], flows: [flow({ biz: 'F1', sell: SELL, link: gateway('O1', SELL, ['HKD', null], 'outbound') })] });
  assert.deepEqual(pick(currency, 'F1', 'P1 sell'), ['amount 平盘单 N1 的卖出相同，但买入的币种不同：平盘单是 EUR，网关单上是 HKD', 'amount 流水 F1 的卖出相同，但它对着的买入是 HKD']);
});

test('币种金额相同的几行都不能自动配：原因不同的分开写', () => {
  const flows = [flow({ biz: 'F1', sell: SELL, type: 'FX-buy', link: link('T1') }), flow({ biz: 'F2', sell: SELL, fee: 'bad', link: link('T2') }), flow({ biz: 'F3', sell: SELL, fee: 'bad', link: link('T3') })];
  assert.equal(notesOf({ orders: [P1], flows })['P1 sell'], 'none 币种金额相同的有流水 F1，不能自动配：FundType 与方向相反；流水 F2、F3，不能自动配：手续费认不出');
});

test('配给了别的：两头互相点名；平盘单自己不能自动配的写它的原因', () => {
  assert.equal(notesOf({ orders: [P1, order({ biz: 'P2', no: 'N2' })], flows: [flow({ biz: 'F1', sell: SELL, link: link('T1') })] })['P2 sell'], 'taken 币种金额相同的流水 F1 配给了平盘单 N1');
  assert.equal(notesOf({ orders: [P1], flows: [flow({ biz: 'F1', sell: SELL, link: link('T1') }), flow({ biz: 'F2', sell: SELL, link: link('T2'), bill: '12-11' })] }).F2, 'taken 平盘单 N1 的币种金额相同，已经配给流水 F1');
  assert.equal(notesOf({ orders: [P1, order({ biz: 'P1', no: 'N2' })], flows: [flow({ biz: 'F1', sell: SELL, link: link('T1') })] }).F1, 'none 平盘单 N1 的币种金额相同，但它不能自动配：BizId 为空或重复');
});

test('只比得了一边的：平盘单留给四个值都相同、还没有配上的，点名是哪一行', () => {
  const notes = notesOf({ orders: [P1], flows: [flow({ biz: 'F1', sell: SELL }), flow({ biz: 'F2', sell: SELL, link: link('T2'), bill: '12-31' }), flow({ biz: 'F3', sell: SELL, link: link('T3'), pending: true })] });
  assert.deepEqual(pick(notes, 'F1', 'P1 sell'), ['one-side 平盘单 N1 的币种金额相同，但只比得了一边，平盘单留给四个值都相同、还没有配上的流水 F2、第②步待确认的流水 F3', 'date-range 流水 F2 的币种金额相同，晚 21 天，超出日期范围']);
});

test('只比得了一边的：留给的网关单在另一边还有流水没有确认，这一边没有可点名的，不说成是这一边待确认', () => {
  // T1 的收款已确认、付款待确认；没有网关单的收款 F9 不去占 N2。
  const notes = notesOf({ both: true, orders: [P1, order({ biz: 'P2', no: 'N2' })], flows: [flow({ biz: 'F1', buy: BUY, link: link('T1') }), flow({ biz: 'S1', sell: SELL, link: link('T1'), pending: true }), flow({ biz: 'F9', buy: BUY, bill: '12-11' })] });
  const waited = '的币种金额相同，但只比得了一边，平盘单留给四个值都相同、还有流水在第②步没有确认的网关单';
  assert.deepEqual([notes.pairs, ...pick(notes, 'F9', 'P2 buy')], [['P1 buy F1'], `one-side 平盘单 N2 ${waited}`, `one-side 流水 F9 ${waited}`]);
});

test('金额不同的写最接近的：差的正好是手续费的优先，其次差得最少的；同一个另一边有 12 张也不会漏看', () => {
  const twelve = (amountOf) => Array.from({ length: 12 }, (_value, n) => order({ biz: `P${n}`, no: `N${n}`, sell: ['USD', amountOf(n)] }));
  assert.equal(notesOf({ orders: twelve((n) => (n === 11 ? 100 : 101 + n / 20)), flows: [flow({ biz: 'F1', sell: SELL, fee: 2, link: link('T1') })] }).F1, 'fee 最接近的是平盘单 N11：卖出 USD 100，与 USD 102 差 2，正好是手续费');
  assert.equal(notesOf({ orders: twelve((n) => (n === 11 ? 100.01 : 101 + n)), flows: [flow({ biz: 'F1', sell: SELL, link: link('T1') })] }).F1, 'amount 最接近的是平盘单 N11：卖出 USD 100.01，与 USD 100 差 0.01');
  assert.equal(notesOf({ orders: twelve((n) => (n === 11 ? 1000 : 900 - n)), flows: [flow({ biz: 'F1', sell: ['USD', 999], link: link('T1', ['USD', 999]) })] }).F1, 'amount 最接近的是平盘单 N11：卖出 USD 1000，与 USD 999 差 1');
});

test('没有网关单、有手续费的流水：发生额与平盘单相同的写差在手续费，只看同一个渠道的', () => {
  const channels = [...SELL_ONLY, { channel: 'FX-B', method: SELL_ONLY[0].method }];
  const near = notesOf({ channels, orders: [P1], flows: [flow({ biz: 'F1', sell: SELL, fee: 2 })] });
  assert.deepEqual(pick(near, 'P1 sell', 'F1'), ['fee 最接近的是流水 F1：卖出 USD 102，与 USD 100 差 2，正好是手续费', 'fee 最接近的是平盘单 N1：卖出 USD 100，与 USD 102 差 2，正好是手续费']);
  const apart = notesOf({ channels, orders: [P1], flows: [flow({ biz: 'F1', sell: SELL, fee: 2, fx: 'FX-B' })] });
  assert.deepEqual(pick(apart, 'P1 sell', 'F1'), ['none 没有卖出 USD 100（买入 HKD 780）的流水', 'none 没有卖出 USD 102 的平盘单']);
});
