'use strict';

// 平盘对账数据匹配·没有配上的写什么原因（spec §4.10）：两头各写各的，写的都要是查实的。每一条都按输入先想好应当写什么，再与结果比。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { P, F, order, gateway, flow, writeoff, runMatching, adjustMatching, confirmMatching, orderGaps, flowGaps, pairsOf } = require('../../helpers/position-match-files');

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
const run = ({ both = false, ...input }) => runMatching(dir, { ...(both ? {} : { channels: SELL_ONLY }), ...input });
const notesOf = (input) => readNotes(run(input));
function readNotes(result) {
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

test('一行流水对着另一边不同的几张网关单，字段规则指到的平盘单与哪张都对不上：两头都写另一边差在哪里，不写成「没有自动配上」', () => {
  const config = ruleConfig('CustomerRef', '等于', '业务订单号');
  const deal = (biz, no, buy) => order({ biz, no, buy });
  const two = [gateway('E1', SELL, BUY, 'outbound'), gateway('E2', SELL, ['HKD', 790], 'outbound')];
  const paid = (more = {}) => flow({ biz: 'F1', sell: SELL, link: two, CustomerRef: 'N1', ...more });
  const [toOrder, toFlow] = ['rule-failed 字段规则第 1 组有流水 F1 指到它：', 'rule-failed 字段规则第 1 组指到平盘单 N1：'];
  const either = '它对着的买入是 HKD 780 或 HKD 790';
  for (const more of [{}, { bill: '12-30' }]) {
    assert.deepEqual(pick(notesOf({ config, orders: [deal('P1', 'N1', ['HKD', 785])], flows: [paid(more)] }), 'P1 sell', 'F1', 'pairs'),
      [`${toOrder}流水 F1 的卖出相同，但${either}`, `${toFlow}平盘单 N1 的卖出相同，但买入是 HKD 785，这笔流水对着的是 HKD 780 或 HKD 790`, []], JSON.stringify(more));
  }
  // 指到的几张里有一张对得上：那张只差日期，写它的日期；对不上的那张照样写另一边差多少。
  const some = notesOf({ config, orders: [deal('P1', 'N1', ['HKD', 785]), deal('P2', 'N1', ['HKD', 790])], flows: [paid({ bill: '12-30' })] });
  assert.deepEqual(pick(some, 'P1 sell', 'P2 sell'), [`${toOrder}流水 F1 的卖出相同，但${either}`, `${toOrder}流水 F1 的币种金额相同，晚 20 天，超过这组规则的天数`]);
  // 只对着一张的，写那一张；一张都对不上、也没有规则的，写法一样。
  assert.deepEqual(pick(notesOf({ config, orders: [deal('P1', 'N1', ['HKD', 785])], flows: [paid({ link: two[0] })] }), 'P1 sell'), [`${toOrder}流水 F1 的卖出相同，但它对着的买入是 HKD 780`]);
  assert.deepEqual(pick(notesOf({ orders: [deal('P1', 'N1', ['HKD', 785])], flows: [paid()] }), 'P1 sell'), [`amount 流水 F1 的卖出相同，但${either}`]);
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

test('共用流水的几张单合起来才接近、才对得上的：写成这几张单的合计，不写成其中一行流水', () => {
  // F1 一行付 T3、T4 两张单，两行收款合起来 624，其中 G3 自己只有 234。
  const [T3, T4] = [gateway('T3', ['USD', 50], ['HKD', 400]), gateway('T4', ['USD', 50], ['HKD', 390])];
  const flows = (bill) => [flow({ biz: 'F1', sell: SELL, link: [T3, T4], bill }), flow({ biz: 'G3', buy: ['HKD', 234], link: T3, bill }), flow({ biz: 'G4', buy: ['HKD', 390], link: T4, bill })];
  assert.equal(notesOf({ both: true, orders: [P1], flows: flows('12-10') })['P1 buy'], 'amount 最接近的是网关单 T3、T4 的合计：买入 HKD 624，与 HKD 780 差 156');
  const late = notesOf({ both: true, orders: [order({ biz: 'P1', no: 'N1', buy: ['HKD', 624] })], flows: [...flows('12-31'), flow({ biz: 'G9', buy: ['HKD', 624] })] });
  assert.equal(late.G9, 'one-side 平盘单 N1 的币种金额相同，但只比得了一边，平盘单留给四个值都相同、还没有配上的网关单 T3、T4 的合计');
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

test('按合计配上、另一边没有到齐：缺的那张其实有流水的，写明是哪一行、为什么不能配，不写成还没有流水', () => {
  const [A, B] = [link('A', ...HALF), link('B', ...HALF)];
  const channels = [{ channel: 'FX-A', method: '银行账单类-逐笔核对' }, { channel: 'FX-B', method: '换汇下发类-逐笔核对' }];
  const got = (biz, amount, to, more) => flow({ biz, buy: ['HKD', amount], link: to, ...more });
  const cases = {
    'A 有流水 G1，不能自动配：手续费认不出': [[got('G1', 390, A, { fee: 'bad' })], 'fee-invalid'],
    'A 有流水 G1，不能自动配：FundType 与方向相反': [[got('G1', 390, A, { type: 'Fundtransfer-out&FX' })], 'type-direction'],
    'A 有流水 G1、G9，不能自动配：与网关单对不上': [[got('G1', 200, A), got('G9', 10, A)], 'gateway-mismatch'],
    'A 有流水 G1，第②步还没有确认资金性质': [[got('G1', 390, A, { pending: true })], undefined],
    'A 有流水 G1（换汇渠道「FX-B」），这个渠道不核对收款': [[got('G1', 390, A, { fx: 'FX-B' })], undefined],
    'A 还没有流水': [[], undefined]
  };
  for (const [text, [rows, reason]] of Object.entries(cases)) {
    const notes = notesOf({ channels, orders: [P1], flows: [flow({ biz: 'F1', sell: SELL, link: [A, B] }), got('G2', 390, B), ...rows] });
    const total = `已经按合计配给平盘单 N1，买入那边 ${text}`;
    assert.deepEqual([notes.pairs, notes['P1 buy'], notes.G2, (notes.G1 || '').split(' ')[0] || undefined], [['P1 sell F1'], `none 网关单 A、B 共用流水，${total}`, `none 网关单 A、B 共用流水，要整组都配上：${total}`, reason], text);
  }
});

test('调拨单的另一边到了、只是不在这个渠道、这个渠道不核对、判不出借贷方向、或者还没确认：平盘单缺的那一边点名那一行，不写成那边没有流水', () => {
  const channelsOf = (method) => [{ channel: 'FX-A', method: '银行账单类-逐笔核对' }, { channel: 'FX-B', method }];
  const [paid, got] = [flow({ biz: 'F1', sell: SELL, link: link('T1') }), (more) => flow({ biz: 'G1', buy: BUY, link: link('T1'), ...more })];
  const textOf = (more, { method = '银行账单类-逐笔核对', ...input } = {}) => notesOf({ channels: channelsOf(method), orders: [P1], flows: [paid, got(more)], ...input })['P1 buy'];
  const head = 'none 调拨单 T1 的买入那边是流水 G1';
  assert.equal(textOf({ fx: 'FX-B' }, { method: '换汇下发类-逐笔核对' }), `${head}（换汇渠道「FX-B」），这个渠道不核对收款`);
  assert.equal(textOf({ fx: 'FX-B' }, { method: '汇总轧差核对' }), `${head}（换汇渠道「FX-B」），这个渠道不核对`);
  assert.equal(textOf({ fx: '', pending: true }), `${head}，第②步还没有确认资金性质`);
  assert.equal(textOf({ fx: 'FX-B', pending: true }), `${head}（换汇渠道「FX-B」），第②步还没有确认资金性质`);
  // 判不出借贷方向的：也许就是收款那一行。
  assert.equal(textOf({ dir: 0 }), `${head}，不能自动配：借贷方向或币种认不出`);
  // 付款以前配过、照旧沿用：后到的收款分在别的渠道，两头都写。
  const batches = [confirmMatching(run({ channels: channelsOf('银行账单类-逐笔核对'), orders: [P1], flows: [paid] }), '2026-12v1')];
  assert.equal(textOf({ fx: 'FX-B' }, { batches }), `${head}（换汇渠道「FX-B」），不能自动配：同一笔分在几个换汇渠道`);
});

test('已合并账单的几行状态或渠道不同：平盘单写成同一笔凑不齐，点名那几行，不写成没有流水', () => {
  const channels = ['FX-A', 'FX-B'].map((channel) => ({ channel, method: '换汇下发类-逐笔核对' }));
  const bill = (first, second) => [flow({ biz: 'F1', sell: ['USD', 60], merged: true, recon: 'R1', ...first }), flow({ biz: 'F2', sell: ['USD', 40], merged: true, recon: 'R1', ...second })];
  const textOf = (first, second, more = {}) => notesOf({ channels, orders: [P1], flows: bill(first, second), ...more })['P1 sell'];
  const lost = 'none 币种金额相同的有流水 F1 等 2 行，不能自动配：同一笔凑不齐';
  assert.equal(textOf({ partial: true }, { pending: true, partial: true }), lost, '有一行第②步还没确认');
  assert.equal(textOf({ partial: true }, { fx: 'FX-B', partial: true }), lost, '有一行在别的换汇渠道');
  assert.equal(textOf({}, { fee: 'bad' }), lost, '有一行手续费认不出');
  assert.equal(textOf({}, {}, { writeoffs: [writeoff({ no: 'W2', key: 'F2', hit: true, 订单类型: '渠道账单' })] }), lost, '有一行第①步已经销账');
  assert.equal(textOf({ pending: true }, { pending: true }), 'none 没有卖出 USD 100（买入 HKD 780）的流水；第②步还没确认资金性质的流水 F1 等 2 行与它相同', '都还没确认');
  // 合计不等于这张平盘单的不点名。
  assert.equal(notesOf({ channels, orders: [P1], flows: [...bill({ partial: true }, { sell: ['USD', 30], pending: true, partial: true })] })['P1 sell'], 'none 没有卖出 USD 100（买入 HKD 780）的流水');
});

test('合并账单对着网关单、有手续费的：平盘单那头按整笔含手续费的合计认，写出它是什么情况，不写成没有流水', () => {
  // 网关单 100，两行合计 100、含手续费 99，平盘单记的是 99。
  const bill = (more = {}, last = {}) => [flow({ biz: 'F1', sell: ['USD', 40], fee: -1, recon: 'R1', merged: true, link: link('T1'), ...more }), flow({ biz: 'F2', sell: ['USD', 60], recon: 'R1', merged: true, link: link('T1'), ...more, ...last })];
  const net = (biz, no, buy, more = {}) => order({ biz, no, sell: ['USD', 99], buy: ['HKD', buy], ...more });
  const [N1, N2] = [net('P1', 'N1', 780), net('P2', 'N2', 790)];
  assert.equal(notesOf({ orders: [N1], flows: bill({ pending: true }) })['P1 sell'], 'none 没有卖出 USD 99（买入 HKD 780）的流水；第②步还没确认资金性质的流水 F1 等 2 行与它相同');
  const channels = [...SELL_ONLY, { channel: 'FX-B', method: '换汇下发类-逐笔核对' }];
  assert.equal(notesOf({ channels, orders: [N1], flows: bill({}, { fx: 'FX-B' }) })['P1 sell'], 'none 币种金额相同的有流水 F1 等 2 行，不能自动配：同一笔分在几个换汇渠道');
  // 与网关单的金额对不上的也写整笔的；没有手续费、合计就是网关单上那个金额的，写网关单，不写两遍。
  assert.equal(notesOf({ channels, orders: [N1], flows: bill({ link: link('T5', ['USD', 95]) }, { fx: 'FX-B' }) })['P1 sell'], 'none 币种金额相同的有流水 F1 等 2 行，不能自动配：同一笔分在几个换汇渠道');
  assert.equal(notesOf({ channels, orders: [P1], flows: bill({ fee: null }, { fx: 'FX-B' }) })['P1 sell'], 'none 币种金额相同的有网关单 T1，它的流水 F1，不能自动配：同一笔分在几个换汇渠道');
  // 只有这一边相同的，写出网关单上的另一边。
  assert.equal(notesOf({ channels, orders: [N2], flows: bill({}, { fx: 'FX-B' }) })['P2 sell'], 'none 卖出相同的有流水 F1 等 2 行，不能自动配：同一笔分在几个换汇渠道，网关单上的买入是 HKD 780');
  // 对着三张出账单、发生额等于其中两张、另一边不同的：按原主对账ID 配给了 N1，N2 那头也写出来；另一边是第三张、或哪张都不是的不算。
  const outbound = [[100, 780], [100, 790], [50, 390]].map(([sell, buy], index) => gateway(`E${index + 1}`, ['USD', sell], ['HKD', buy], 'outbound'));
  const taken = notesOf({ orders: [net('P1', 'N1', 780, { main: 'M1' }), N2, net('P3', 'N3', 390), net('P4', 'N4', 795)], flows: bill({ link: outbound, main: 'M1' }) });
  assert.deepEqual([taken.pairs, ...pick(taken, 'P2 sell', 'P3 sell', 'P4 sell')], [['P1 sell F1', 'P1 sell F2'], 'taken 流水 F1 等 2 行的币种金额相同，但它配给了平盘单 N1',
    'none 没有卖出 USD 99（买入 HKD 390）的流水', 'none 没有卖出 USD 99（买入 HKD 795）的流水']);
});

test('流水配给了金额不同的平盘单：另一张金额相同的写明它配给了谁，归为已经配给别的', () => {
  const [A, B] = [link('A', ...HALF), link('B', ...HALF)];
  const small = order({ biz: 'P2', no: 'N2', sell: HALF[0], buy: HALF[1] });
  // 付款 100 按 A、B 的合计配给 N1，两行收款各 390 跟着走。
  const total = notesOf({ both: true, orders: [P1, small], flows: [flow({ biz: 'F1', sell: SELL, link: [A, B] }), flow({ biz: 'G1', buy: HALF[1], link: A }), flow({ biz: 'G2', buy: HALF[1], link: B })] });
  assert.deepEqual([total.pairs, ...pick(total, 'P2 sell', 'P2 buy')], [['P1 sell F1', 'P1 buy G1', 'P1 buy G2'], 'taken 网关单 A 的币种金额相同，但它的流水 F1 配给了平盘单 N1', 'taken 流水 G1 的币种金额相同，但它配给了平盘单 N1']);
  // 收款带手续费 5：N3 与两边含手续费的金额都相同，N2 只与网关单相同。
  const fee = notesOf({ both: true, orders: [small, order({ biz: 'P3', no: 'N3', sell: HALF[0], buy: ['HKD', 395] })], flows: [flow({ biz: 'F1', sell: HALF[0], link: A }), flow({ biz: 'G1', buy: HALF[1], fee: 5, link: A })] });
  assert.deepEqual([fee.pairs, ...pick(fee, 'P2 sell', 'P2 buy')], [['P3 sell F1', 'P3 buy G1'], 'taken 流水 F1 的币种金额相同，但它配给了平盘单 N3', 'taken 网关单 A 的币种金额相同，但它的流水 G1 配给了平盘单 N3']);
});

test('共用流水的几张单按合计差一点：金额正好的那一边写另一边差多少，不写成没有流水；差的正好是几行手续费合计的归手续费', () => {
  const [A, B] = [link('A', ...HALF), link('B', ...HALF)];
  const near = (paid, first, second) => pick(notesOf({ both: true, orders: [P1], flows: [flow({ biz: 'F1', sell: SELL, link: [A, B], ...paid }), flow({ biz: 'G1', buy: HALF[1], link: A, ...first }), flow({ biz: 'G2', buy: HALF[1], link: B, ...second })] }), 'P1 sell', 'P1 buy');
  const both = (sell, buy, gap, reason) => [`amount 网关单 A、B 的合计的卖出相同，但它对着的买入是 HKD ${buy}`, `${reason} 最接近的是网关单 A、B 的合计：买入 HKD ${buy}，与 HKD 780 差 ${gap}${reason === 'fee' ? '，正好是手续费' : ''}`];
  assert.deepEqual(near({}, {}, { fee: 1 }), both(100, 781, 1, 'fee'));
  assert.deepEqual(near({}, { fee: 1 }, { fee: 2 }), both(100, 783, 3, 'fee'), '两行的手续费加起来');
  assert.deepEqual(near({}, {}, { buy: ['HKD', 385] }), both(100, 775, 5, 'amount'));
  assert.deepEqual(near({ fee: 1 }, {}, {}), ['fee 最接近的是流水 F1：卖出 USD 101，与 USD 100 差 1，正好是手续费', 'amount 网关单 A、B 的合计的买入相同，但它对着的卖出是 USD 101']);
});

test('金额相同的平盘单买卖同币种、另外列示的：流水这头点名它，不写成没有这样的平盘单', () => {
  const same = order({ biz: 'P1', no: 'N1', sell: ['CNY', 100], buy: ['CNH', 100] });
  assert.equal(notesOf({ orders: [same], flows: [flow({ biz: 'F1', sell: ['CNH', 100] })] }).F1, 'none 币种金额相同的有平盘单 N1，买卖同币种，另外列示，不参加匹配');
  assert.equal(notesOf({ orders: [same], flows: [flow({ biz: 'F1', sell: ['CNH', 101] })] }).F1, 'none 没有卖出 CNY 101 的平盘单');
});

test('同一笔的几行手续费不同，都没有配上：平盘单那一头按每一行自己的含费金额写', () => {
  // F1 含费 101、F2 含费 102；P1 卖 102，早 39 天。
  const again = (more) => [flow({ biz: 'F1', sell: SELL, fee: 1, recon: 'R1', ...more }), flow({ biz: 'F2', sell: SELL, fee: 2, recon: 'R1', ...more })];
  const orders = [order({ biz: 'P1', no: 'N1', sell: ['USD', 102], settle: '11-01' })];
  const late = 'date-range 流水 F2 的币种金额相同，晚 39 天，超出日期范围';
  // 流水这一头拿金额对得上的 F2 说；另有 P2 卖 101、早 20 天的，F1 离得近，拿 F1 说，平盘单 P1 那头照样写 F2。
  for (const more of [{}, { link: link('T1') }]) {
    assert.deepEqual(notesOf({ orders, flows: again(more) }), { pairs: [], 'P1 sell': late, F1: 'repeat 与流水 F2 是同一笔，只认一行', F2: 'date-range 平盘单 N1 的币种金额相同，晚 39 天，超出日期范围' });
    assert.deepEqual(notesOf({ orders: [...orders, order({ biz: 'P2', no: 'N2', sell: ['USD', 101], settle: '11-20' })], flows: again(more) }), { pairs: [], 'P1 sell': late, 'P2 sell': 'date-range 流水 F1 的币种金额相同，晚 20 天，超出日期范围',
      F1: 'date-range 平盘单 N2 的币种金额相同，晚 20 天，超出日期范围', F2: 'repeat 与流水 F1 是同一笔，只认一行' });
  }
});

test('同一笔的几行都没有配上：拿最有可能配上的那一行写原因，在日期范围内的在前，再看差得少的，都一样的才看 BizId', async () => {
  const again = (first, second) => [flow({ biz: 'F1', sell: SELL, recon: 'R1', bill: first }), flow({ biz: 'F2', sell: SELL, recon: 'R1', bill: second })];
  const late = (days) => `的币种金额相同，晚 ${days} 天，超出日期范围`;
  assert.deepEqual(notesOf({ orders: [P1], flows: again('12-31', '12-28') }), { pairs: [], 'P1 sell': `date-range 流水 F2 ${late(18)}`, F1: 'repeat 与流水 F2 是同一笔，只认一行', F2: `date-range 平盘单 N1 ${late(18)}` });
  assert.deepEqual(notesOf({ orders: [P1], flows: again('12-28', '12-28') }).F2, 'repeat 与流水 F1 是同一笔，只认一行');
  // P2 已经配给 F9，不拿它比：F1 离 P2 近，F2 离还空着的 P1 近。
  const busy = notesOf({ orders: [order({ biz: 'P1', no: 'N1', settle: '11-01' }), order({ biz: 'P2', no: 'N2' })], flows: [flow({ biz: 'F9', sell: SELL, link: link('T9') }), ...again('12-11', '12-05')] });
  assert.deepEqual(pick(busy, 'F1', 'F2'), ['repeat 与流水 F2 是同一笔，只认一行', `date-range 平盘单 N1 ${late(34)}`]);
  // 两张单共用付款 F9，T1 自己的收款有两行：G1 早 21 天，G2 早 26 天。
  const both = [link('T1', ...HALF), link('T2', ...HALF)];
  const got = (biz, bill) => flow({ biz, buy: HALF[1], link: both[0], recon: 'R1', bill });
  const shared = notesOf({ both: true, orders: [order({ biz: 'P1', no: 'N1', sell: HALF[0], buy: HALF[1], settle: '12-31' })], flows: [flow({ biz: 'F9', sell: SELL, link: both }), got('G1', '12-10'), got('G2', '12-05')] });
  assert.equal(shared.G2, 'repeat 与流水 G1 是同一笔，只认一行');
  // F2 早 3 天、在范围内，人工取消过；F1 晚 15 天，方向在前却超出范围。
  const flows = again('12-25', '12-07');
  const batches = [confirmMatching(await adjustMatching(run({ orders: [P1], flows }), [P('P1', ''), F('F2', '')]), '2026-12v1')];
  assert.deepEqual(notesOf({ orders: [P1], flows, batches }), { pairs: [], 'P1 sell': 'manual-cancel 以前人工取消过与流水 F2 的匹配，不再自动配', F1: 'repeat 与流水 F2 是同一笔，只认一行', F2: 'manual-cancel 以前人工取消过与平盘单 N1 的匹配，不再自动配' });
});

test('调拨单的付款由字段规则指到一张平盘单、收款指到别的：写明收款指到的是哪张，收款的金额不同的不说成相同', () => {
  const rule = (side) => ({ side, enabled: true, conditions: [{ field: 'CustomerRef', operator: '等于', orderField: '业务订单号' }] });
  const config = { general: { rules: [rule('sell'), rule('buy')] } };
  const P9 = order({ biz: 'P9', no: 'N9', sell: ['USD', 999], buy: ['HKD', 7792] });
  const away = '字段规则指到的是平盘单 N9，不改配别的';
  for (const [amount, forFlow, forOrder] of [[780, '平盘单 N1 的币种金额相同，但', '流水 G1 的币种金额相同，但'], [779, '', '']]) {
    const notes = notesOf({ both: true, config, orders: [P1, P9], flows: [flow({ biz: 'F1', sell: SELL, link: link('T1'), CustomerRef: 'N1' }), flow({ biz: 'G1', buy: ['HKD', amount], link: link('T1'), CustomerRef: 'N9' })] });
    assert.deepEqual(pick(notes, 'pairs', 'F1', 'P1 sell'), [[], `rule-failed 字段规则第 1 组指到平盘单 N1：平盘单 N1 的币种金额相同，但同一张网关单的流水 G1 要一起配：${forFlow}${away}`,
      `rule-failed 字段规则第 1 组有流水 F1 指到它：流水 F1 的币种金额相同，但同一张网关单的流水 G1 要一起配：${forOrder}${away}`], String(amount));
  }
  // 两张调拨单共用付款、收款只到了一张，收款由规则指到 P9：按合计找的 P3 配不了，写明为什么。
  const P3 = order({ biz: 'P3', no: 'N3', sell: ['USD', 150], buy: ['HKD', 1170] });
  const shared = (ref, got) => notesOf({ both: true, config, orders: [P3, P9], flows: [flow({ biz: 'F1', sell: ['USD', 150], link: [link('T1'), link('T2', ...HALF)], CustomerRef: ref }), flow({ biz: 'G1', buy: BUY, link: link('T1'), CustomerRef: got })] });
  const group = '网关单 T1、T2 共用流水，要整组都配上：';
  // 付款没有规则指到的单：T2 一行规则指到的流水都没有，整组就不能按规则配。
  const aimless = `rule-failed ${group}T2 没有流水被字段规则指到，每张单都要有才能一起配`;
  for (const got of ['N9', 'N3']) assert.deepEqual(pick(shared(null, got), 'pairs', 'F1', 'G1'), [[], aimless, aimless], got);
  // 付款由规则指到 P3，两张单就都有了，收款却指到别处。
  const total = `rule-failed ${group}T1 没有卖出 USD 100、买入 HKD 780 的平盘单；按合计找的平盘单 N3 的币种金额相同，但同一组的流水 G1，${away}`;
  assert.deepEqual(pick(shared('N3', 'N9'), 'pairs', 'F1', 'G1'), [[], total, total]);
  assert.deepEqual(shared('N3', 'N3').pairs, ['P3 sell F1'], '都指到 P3 才配');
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

test('网关单取不到这一边的金额：流水还没确认的、几行核对不了的，照流水自己的金额写明', () => {
  const none = (no, other = BUY) => gateway(no, ['USD', null], other, 'outbound');
  const noteOf = (...flows) => notesOf({ orders: [P1], flows })['P1 sell'];
  const wait = 'none 没有卖出 USD 100（买入 HKD 780）的流水';
  assert.equal(noteOf(flow({ biz: 'F1', sell: SELL, link: none('W1'), pending: true })), `${wait}；第②步还没确认资金性质的流水 F1 与它相同`);
  // 对着两张、另一张的金额就等于它：只认那一张。另一张不相等的：哪张都不是，不点名。
  const twice = (sell, buy) => noteOf(flow({ biz: 'F1', sell: SELL, link: [none('W1', ['HKD', 5]), gateway('W2', sell, buy, 'outbound')], pending: true }));
  assert.equal(twice(SELL, BUY), `${wait}；第②步还没确认资金性质的流水 F1 与它相同`);
  assert.equal(twice(['USD', 70], BUY), wait);
  assert.equal(noteOf(flow({ biz: 'F1', sell: SELL, link: none('W1') }), flow({ biz: 'F2', sell: ['USD', 30], link: none('W1') })), 'none 币种金额相同的有流水 F1，不能自动配：与网关单对不上');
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

test('只比得了一边的：本来就配不了这张平盘单的网关单，不说成是留给它的', () => {
  // N1 的买入由 T1 配着，卖出留着是因为 T3 的收款还没有确认；T4 的付款四个值也相同，却配不了 N1。
  const orders = [order({ biz: 'P1', no: 'N1', settle: '12-01', 备注: 'R1' }), order({ biz: 'P2', no: 'N2', 备注: 'R1' })];
  const flows = (F9) => [flow({ biz: 'G1', buy: BUY, link: link('T1'), bill: '12-01' }), flow({ biz: 'F3', sell: SELL, link: link('T3') }), flow({ biz: 'G3', buy: BUY, link: link('T3'), pending: true }),
    flow({ biz: 'F4', sell: SELL, link: link('T4'), bill: '12-31' }), flow({ biz: 'F9', sell: SELL, bill: '12-01', ...F9 })];
  const waited = '的币种金额相同，但只比得了一边，平盘单留给四个值都相同、还有流水在第②步没有确认的网关单';
  const notes = notesOf({ both: true, orders, flows: flows({}) });
  assert.deepEqual([notes.pairs, ...pick(notes, 'F9', 'P1 sell')], [['P1 buy G1', 'P2 sell F3'], `one-side 平盘单 N1 ${waited}`, `one-side 流水 F9 ${waited}`]);
  // N1 的两边都空着，但有字段规则指到它：没有写单号的 T4 配不了它。
  const ruled = notesOf({ both: true, config: ruleConfig('CustomerRef', '等于', '备注'), orders, flows: flows({ CustomerRef: 'R1' }).slice(1) });
  assert.deepEqual([ruled.pairs, ruled['P1 sell']], [[], `rule-failed 字段规则第 1 组有流水 F9 指到它：流水 F9 ${waited}`]);
  // 留的时候还配得了、后来买入才被 T1 占去的，照样写当时留给了谁。
  const late = notesOf({ both: true, orders: [order({ biz: 'P1', no: 'N1' })], flows: [flow({ biz: 'F2', sell: SELL, link: link('T2'), bill: '12-31' }), flow({ biz: 'F9', sell: SELL, bill: '12-11' }),
    flow({ biz: 'G1', buy: BUY, link: gateway('T1', ['USD', null], BUY), bill: '11-27' })] });
  assert.deepEqual([late.pairs, ...pick(late, 'F9', 'F2')], [['P1 buy G1'], 'one-side 平盘单 N1 的币种金额相同，但只比得了一边，平盘单留给四个值都相同、还没有配上的流水 F2',
    'taken 平盘单 N1 的币种金额相同，但平盘单的买入由调拨单 T1 配着，调拨单的两边只能配同一张平盘单']);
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

test('金额不同的，另有金额相同、只是不能自动配或已经处理掉的：接在后面写出来，两头都是', () => {
  const off = (biz) => flow({ biz, sell: ['USD', 99], link: link('T9') }); // 自己差 1，对着的网关单与平盘单相同
  const near = 'amount 最接近的是流水 F9：卖出 USD 99，与 USD 100 差 1';
  const two = [link('T1'), link('T2', SELL, ['HKD', 781])];
  const orders = [P1];
  assert.equal(notesOf({ orders, flows: [off('F9'), flow({ biz: 'F1', sell: SELL, link: two })] })['P1 sell'], `${near}；币种金额相同的有流水 F1，不能自动配：分不出是哪张网关单的`);
  assert.equal(notesOf({ orders, flows: [off('F9'), flow({ biz: 'F1', sell: SELL, link: link('T1'), pending: true })] })['P1 sell'], `${near}；第②步还没确认资金性质的流水 F1 与它相同`);
  assert.equal(notesOf({ orders, flows: [off('F9')] })['P1 sell'], near);
  // 这一边相同、另一边不同的，也一样。
  const half = flow({ biz: 'F2', sell: SELL, link: link('T2', SELL, ['HKD', 781]) });
  assert.equal(notesOf({ orders, flows: [half, flow({ biz: 'F1', sell: SELL, link: link('T1'), type: 'FX-buy' })] })['P1 sell'],
    'amount 流水 F2 的卖出相同，但它对着的买入是 HKD 781；币种金额相同的有流水 F1，不能自动配：FundType 与方向相反');
  // 流水那头：金额相同的平盘单已经销账、只处理了一部分。
  const flows = [flow({ biz: 'F1', sell: SELL, link: link('T1') })];
  const near2 = 'amount 最接近的是平盘单 N2：卖出 USD 99，与 USD 100 差 1';
  const cheap = order({ biz: 'P2', no: 'N2', sell: ['USD', 99] });
  assert.equal(notesOf({ orders: [P1, cheap], flows, writeoffs: [writeoff({ no: 'N1', key: 'K1', hit: true })] }).F1, `${near2}；币种金额相同的有平盘单 N1，第①步已经销账`);
  assert.equal(notesOf({ orders: [P1, cheap], flows, writeoffs: [writeoff({ no: 'N1', key: 'K1' }), writeoff({ no: 'N1', key: 'K2', done: true })] }).F1, `${near2}；平盘单 N1 的币种金额相同，但它不能自动配：同一订单号只销账了一部分`);
  assert.equal(notesOf({ orders: [cheap], flows }).F1, near2);
});

test('没有网关单、有手续费的流水：发生额与平盘单相同的写差在手续费，只看同一个渠道的', () => {
  const channels = [...SELL_ONLY, { channel: 'FX-B', method: SELL_ONLY[0].method }];
  const near = notesOf({ channels, orders: [P1], flows: [flow({ biz: 'F1', sell: SELL, fee: 2 })] });
  assert.deepEqual(pick(near, 'P1 sell', 'F1'), ['fee 最接近的是流水 F1：卖出 USD 102，与 USD 100 差 2，正好是手续费', 'fee 最接近的是平盘单 N1：卖出 USD 100，与 USD 102 差 2，正好是手续费']);
  const apart = notesOf({ channels, orders: [P1], flows: [flow({ biz: 'F1', sell: SELL, fee: 2, fx: 'FX-B' })] });
  assert.deepEqual(pick(apart, 'P1 sell', 'F1'), ['none 没有卖出 USD 100（买入 HKD 780）的流水', 'none 没有卖出 USD 102 的平盘单']);
});

test('共用流水的几张单：只有一张有流水被字段规则指到时整组不配，点名还差哪张', () => {
  // A、B 共用付款 300，各有自己的收款；规则看收款的 CustomerRef。
  const [a, b] = [link('A'), link('B', ['USD', 200], ['HKD', 1560])];
  const config = { general: { rules: [{ side: 'buy', enabled: true, conditions: [{ field: 'CustomerRef', operator: '等于', orderField: '业务订单号' }] }] } };
  const input = (ref) => ({ both: true, config, orders: [P1, order({ biz: 'P2', no: 'N2', sell: ['USD', 200], buy: ['HKD', 1560] })],
    flows: [flow({ biz: 'F1', sell: ['USD', 300], link: [a, b] }), flow({ biz: 'F2', buy: BUY, link: a, CustomerRef: 'N1' }), flow({ biz: 'F3', buy: ['HKD', 1560], link: b, CustomerRef: ref })] });
  assert.deepEqual(notesOf(input('N2')).pairs, ['P1 sell F1', 'P1 buy F2', 'P2 sell F1', 'P2 buy F3']);
  const notes = notesOf(input('没有这张'));
  const text = '共用流水，要整组都配上：B 没有流水被字段规则指到，每张单都要有才能一起配';
  assert.deepEqual([notes.pairs, ...pick(notes, 'F1', 'F2', 'P1 buy', 'P2 buy')], [[], `rule-failed 网关单 A、B ${text}`, `rule-failed 网关单 A、B ${text}`,
    `rule-failed 字段规则第 1 组有流水 F2 指到它：流水 F2（网关单 A、B ${text}）`, `none 对得上的有流水 F3（网关单 B），但 A、B ${text}`]);
});

test('几行合成一笔、超出日期范围的只有其中一行：点名那一行，写它自己差几天', () => {
  const [late, early] = ['的币种金额相同，同一笔里的流水 F1 晚 16 天，超出日期范围', '的币种金额相同，同一笔里的流水 F1 早 20 天，超出日期范围'];
  const half = (biz, amount, bill, more) => flow({ biz, sell: ['USD', amount], bill, ...more });
  for (const more of [{ link: link('T1') }, { merged: true, recon: 'R1' }]) {
    const notes = notesOf({ orders: [P1], flows: [half('F1', 40, '11-20', more), half('F2', 60, '12-13', more)] });
    assert.deepEqual(pick(notes, 'F1', 'F2', 'P1 sell'), [`date-range 平盘单 N1 ${early}`, `date-range 平盘单 N1 ${early}`, `date-range 流水 F1 等 2 行${early}`]);
  }
  // 两行都超出的，写差得最多的那行；一行就是最晚到账的，照常只写天数；有一行日期认不出的，写那一行。
  const both = notesOf({ orders: [P1], flows: [half('F1', 40, '11-20', { link: link('T1') }), half('F2', 60, '12-26', { link: link('T1') })] });
  assert.equal(both['P1 sell'], `date-range 流水 F1 等 2 行${early}`);
  const last = notesOf({ orders: [P1], flows: [half('F1', 40, '12-26', { link: link('T1') }), half('F2', 60, '12-10', { link: link('T1') })] });
  assert.equal(last['P1 sell'], `date-range 流水 F1 等 2 行${late.replace('同一笔里的流水 F1 ', '')}`);
  // 共用流水的整组里也一样：A 的付款是两行。
  const [a, b] = [link('A'), link('B', ...HALF)];
  const block = notesOf({ both: true, orders: [P1, order({ biz: 'P2', no: 'N2', sell: HALF[0], buy: HALF[1] })], flows: [half('F1', 40, '11-20', { link: a }), half('F2', 60, '12-13', { link: a }), flow({ biz: 'F3', sell: HALF[0], link: b }), flow({ biz: 'G1', buy: ['HKD', 1170], link: [a, b] })] });
  assert.equal(block.F2, `date-range 网关单 A、B 共用流水，要整组都配上：A 对着的平盘单 N1 ${early}`);
});

test('配给了别的：按流水自己的金额说；几张单共用的、合计才相同的、人工归组的，不拿平盘单的金额当流水的', async () => {
  const [a, b] = [link('A'), link('B', ...HALF)];
  const P2 = order({ biz: 'P2', no: 'N2', sell: HALF[0], buy: HALF[1] });
  const shared = [flow({ biz: 'F1', sell: ['USD', 150], link: [a, b] })];
  // F1 是 150，拆给 N1、N2：同样是 100 的那张，相同的是网关单 A；正好 150 的那张，相同的是流水自己；另一边不同的不算。
  const third = (sell, buy) => notesOf({ orders: [P1, P2, order({ biz: 'P3', no: 'N3', sell, buy })], flows: shared })['P3 sell'];
  assert.equal(third(SELL, BUY), 'taken 网关单 A 的币种金额相同，但它的流水 F1 配给了平盘单 N1、平盘单 N2');
  assert.equal(third(['USD', 150], ['HKD', 1170]), 'taken 流水 F1 的币种金额相同，但它配给了平盘单 N1、平盘单 N2');
  assert.equal(third(['USD', 150], ['HKD', 999]), 'none 没有卖出 USD 150（买入 HKD 999）的流水');
  // 人工把 N1（100）与一行 60 元的归在一起：再来一张 100 的，没有这样的流水；再来一张 60 的，就是它。
  const loose = flow({ biz: 'F9', sell: ['USD', 60], link: link('T9', ['USD', 60], ['HKD', 468]) });
  const batches = [confirmMatching(await adjustMatching(run({ orders: [P1], flows: [loose] }), [P('P1', 'M'), F('F9', 'M')]), '2026-12v1')];
  const again = (sell, buy) => notesOf({ orders: [P1, order({ biz: 'P3', no: 'N3', sell, buy })], flows: [loose], batches })['P3 sell'];
  assert.equal(again(SELL, BUY), 'none 没有卖出 USD 100（买入 HKD 780）的流水');
  assert.equal(again(['USD', 60], ['HKD', 468]), 'taken 流水 F9 的币种金额相同，但它配给了平盘单 N1');
  assert.equal(again(['USD', 60], ['HKD', 999]), 'none 没有卖出 USD 60（买入 HKD 999）的流水');
  // 以前一笔两行配走的，这次少一行：60 元的那行不等于 100，相同的是它的网关单。没有网关单的合并账单，两行都在的写合起来的。
  const twoRows = (more) => [flow({ biz: 'F1', sell: ['USD', 60], ...more }), flow({ biz: 'F2', sell: ['USD', 40], ...more })];
  const next = (more, left, orders) => { const flows = twoRows(more); return notesOf({ orders, flows: flows.slice(0, left), batches: [confirmMatching(run({ orders: [P1], flows }), '2026-12v2')] })['P3 sell']; };
  const P3 = order({ biz: 'P3', no: 'N3' });
  assert.match(next({ link: link('T1') }, 1, [P1, P3]), /^taken 网关单 T1 的币种金额相同，但它的流水 F1 在批次 2026-12v2 里已经配给平盘单 N1（主对账ID N1）/);
  assert.match(next({ merged: true, recon: 'R1' }, 2, [P3]), /^taken 流水 F1 等 2 行的币种金额相同，但它在批次 2026-12v2 里已经配给平盘单 N1（主对账ID N1）/);
});

test('对着的网关单相同、流水自己的金额不同：写明是网关单的，另写流水自己是多少', () => {
  const pending = (biz, amount, more) => flow({ biz, sell: ['USD', amount], pending: true, ...more });
  const none = 'none 没有卖出 USD 100（买入 HKD 780）的流水；第②步还没确认资金性质的流水';
  assert.equal(notesOf({ orders: [P1], flows: [pending('F1', 40, { link: link('T1') }), pending('F2', 60, { link: link('T1') })] })['P1 sell'], `${none} F1（USD 40）、F2（USD 60），对着的网关单 T1 与它相同`);
  assert.equal(notesOf({ orders: [P1], flows: [pending('F1', 40, { merged: true, recon: 'R1' }), pending('F2', 60, { merged: true, recon: 'R1' })] })['P1 sell'], `${none} F1 等 2 行与它相同`);
  // 只比得了一边的 F1，平盘单留给网关单 T2：待确认的 F2 自己只有 7 元。
  const kept = notesOf({ orders: [P1], flows: [flow({ biz: 'F1', sell: SELL }), pending('F2', 7, { link: link('T2') })] });
  assert.equal(kept.F1, 'one-side 平盘单 N1 的币种金额相同，但只比得了一边，平盘单留给四个值都相同、还没有配上的网关单 T2（第②步待确认的流水 F2）');
  // 几张单共用的一行付款 150：最接近的是网关单 A 的 100。
  const near = notesOf({ orders: [order({ biz: 'P1', no: 'N1', sell: ['USD', 99] })], flows: [flow({ biz: 'F1', sell: ['USD', 150], link: [link('A'), link('B', ...HALF)] })] });
  assert.equal(near['P1 sell'], 'amount 最接近的是网关单 A（流水 F1 由几张单共用）：卖出 USD 100，与 USD 99 差 1');
});

test('第①步已经处理掉的：流水、平盘单都不说成没有；调拨单的另一边是它的也写明', () => {
  const done = (key, more) => writeoff({ no: `W-${key}`, key, 订单类型: '渠道账单', ...more });
  const flows = [flow({ biz: 'F1', sell: SELL, link: link('T1') }), flow({ biz: 'G1', buy: BUY, link: link('T1') })];
  assert.equal(notesOf({ both: true, orders: [P1], flows, writeoffs: [done('G1', { hit: true })] })['P1 buy'], 'none 调拨单 T1 的买入那边是流水 G1，第①步已经销账');
  assert.equal(notesOf({ orders: [P1], flows, writeoffs: [done('F1', { done: true })] })['P1 sell'], 'none 币种金额相同的有流水 F1，第①步的全量表里以前已经处理过');
  const gone = [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P2', no: 'N2', sell: ['EUR', 7] })];
  const closed = (amount) => notesOf({ orders: gone, flows: [flow({ biz: 'F1', sell: SELL, link: link('T1', SELL, ['HKD', amount]) })], writeoffs: [writeoff({ no: 'N1', key: 'K1', hit: true })] }).F1;
  assert.deepEqual([closed(780), closed(781)], ['none 币种金额相同的有平盘单 N1，第①步已经销账', 'none 没有卖出 USD 100、买入 HKD 781 的平盘单']);
});

test('不能自动配的流水只有这一边相同：另一边实际收的也许就与平盘单相同，写出那一行和网关单上的金额，不说成没有', () => {
  // 调拨单上的收款是 780，实际到账 779，平盘单记的也是 779；付款那一行的 FundType 与方向相反。
  const orders = [order({ biz: 'P1', no: 'N1', buy: ['HKD', 779], settle: '12-10' })];
  const sides = (more) => notesOf({ both: true, orders, flows: [flow({ biz: 'F1', sell: SELL, link: link('T1'), ...more }), flow({ biz: 'G1', buy: ['HKD', 779], link: link('T1'), bill: '11-01' })] })['P1 sell'];
  assert.equal(sides({ type: 'FX-buy' }), 'none 卖出相同的有流水 F1，不能自动配：FundType 与方向相反，网关单上的买入是 HKD 780');
  assert.equal(sides({ pending: true }), 'none 卖出相同的有流水 F1，第②步还没有确认资金性质，网关单上的买入是 HKD 780');
  // 四个值都相同的只等确认：另有一笔只有这一边相同的，不写成差在它那里，也不写没有流水。
  const near = flow({ biz: 'F2', sell: SELL, link: link('T2', SELL, ['HKD', 790]) });
  assert.equal(notesOf({ orders: [P1], flows: [flow({ biz: 'F1', sell: SELL, link: link('T1'), pending: true }), near] })['P1 sell'], 'none 第②步还没确认资金性质的流水 F1 与它相同');
  // 对着两张网关单、其中一张四个值都相同的待确认流水：只说一遍。
  const twice = notesOf({ orders: [P1], flows: [flow({ biz: 'F1', sell: SELL, link: [link('T1'), link('T2', SELL, ['HKD', 781])], pending: true })] });
  assert.equal(twice['P1 sell'], 'none 没有卖出 USD 100（买入 HKD 780）的流水；第②步还没确认资金性质的流水 F1 与它相同');
});

test('同一种情况的很多个：点名前几个，个数写全；没有数过的不写个数', () => {
  const many = (count, make) => Array.from({ length: count }, (_value, index) => make(String(index + 1).padStart(2, '0')));
  // 6 张平盘单的买入各不相同，只有一行没有网关单的付款：第 6 张也是分不出是哪张。
  const each = notesOf({ orders: many(6, (n) => order({ biz: `P${n}`, no: `N${n}`, buy: ['HKD', 700 + Number(n)] })), flows: [flow({ biz: 'F1', sell: SELL })] });
  assert.equal(each.F1, 'one-side 没有网关单能给出另一边的金额，只比得了卖出；平盘单 N01、平盘单 N02、平盘单 N03 等 6 个的另一边各不相同，流水又不够每张都配上');
  assert.deepEqual(new Set(many(6, (n) => each[`P${n} sell`])), new Set(['one-side 流水 F1 的币种金额相同，但只比得了一边，候选的几张平盘单另一边各不相同，分不出是哪张']));
  const six = notesOf({ orders: [P1, order({ biz: 'P2', no: 'N2' })], flows: many(6, (n) => flow({ biz: `F${n}`, sell: ['USD', n === '06' ? 50 : 10], link: link('T1') })) });
  assert.equal(six['P2 sell'], 'taken 币种金额相同的流水 F01、流水 F02、流水 F03 等 6 个配给了平盘单 N1');
  const waiting = notesOf({ orders: [P1], flows: many(12, (n) => flow({ biz: `F${n}`, sell: SELL, link: link(`T${n}`), pending: true })) });
  assert.equal(waiting['P1 sell'], 'none 没有卖出 USD 100（买入 HKD 780）的流水；第②步还没确认资金性质的流水 F01、F02、F03 等与它相同');
  const bad = notesOf({ orders: [P1], flows: many(12, (n) => flow({ biz: `F${n}`, sell: SELL, link: link(`T${n}`), fee: 'bad' })) });
  assert.equal(bad['P1 sell'], 'none 币种金额相同的有流水 F01、F02、F03 等，不能自动配：手续费认不出');
});

test('共用流水的单与流水太多、没有按合计配的：两头都写明，不说成没有这样的平盘单、流水；每张单各有平盘单的照样配上', () => {
  const gates = Array.from({ length: 1000 }, (_, index) => link(`T${1000 + index}`, ['USD', 1], ['HKD', 8]));
  const flows = [flow({ biz: 'S', sell: ['USD', 1000], link: gates }), ...gates.map((one, index) => flow({ biz: `G${1000 + index}`, buy: ['HKD', 8], link: one }))];
  const total = notesOf({ both: true, orders: [order({ biz: 'P1', no: 'N1', sell: ['USD', 1000], buy: ['HKD', 8000] })], flows });
  assert.deepEqual(total.pairs, []);
  const names = 'T1000、T1001、T1002 等 1000 个';
  const why = `${names}共用流水，要整组都配上：T1000 没有卖出 USD 1、买入 HKD 8 的平盘单；这一组的单与流水太多，没有按合计配，要人工归组`;
  assert.deepEqual(pick(total, 'S', 'G1000'), [`none 网关单 ${why}`, `none 网关单 ${why}`]);
  assert.deepEqual(pick(total, 'P1 sell', 'P1 buy'), ['S', 'G1000'].map((name) => `none 对得上的有流水 ${name}（网关单 ${names}的合计），但 ${why}`));
  const each = run({ both: true, orders: gates.map((_one, index) => order({ biz: `P${1000 + index}`, no: `N${index}`, sell: ['USD', 1], buy: ['HKD', 8] })), flows });
  assert.deepEqual([pairsOf(each).length, orderGaps(each), flowGaps(each)], [2000, [], []]);
});

test('共用流水的整组里有流水被字段规则指到、没有配成：流水的原因都是规则指到的没配成', () => {
  const [a, b] = [link('A'), link('B', ...HALF)];
  const orders = [P1, order({ biz: 'P2', no: 'N2', sell: HALF[0], buy: HALF[1] })];
  const flows = (ref) => [flow({ biz: 'F1', sell: ['USD', 150], link: [a, b], CustomerRef: ref }), flow({ biz: 'G1', buy: BUY, link: a }), flow({ biz: 'G2', buy: HALF[1], link: b })];
  const notes = notesOf({ both: true, config: BY_REF, orders, flows: flows('N1') });
  const text = '共用流水，要整组都配上：B 对着的平盘单 N2 的币种金额相同，但字段规则指到的是平盘单 N1，不改配别的';
  assert.deepEqual([notes.pairs, ...pick(notes, 'F1', 'G1', 'G2', 'P2 sell')], [[], ...Array(3).fill(`rule-failed 网关单 A、B ${text}`), `taken 对得上的有流水 F1（网关单 B），但 A、B ${text}`]);
  assert.equal(notesOf({ both: true, orders: [P1], flows: flows('') }).F1.split(' ')[0], 'none', '没有规则指到的照旧');
});
