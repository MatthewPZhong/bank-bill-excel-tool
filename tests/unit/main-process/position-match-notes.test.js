'use strict';

// 平盘对账数据匹配·没有配上的写什么原因（spec §4.10）：两头各写各的，写的都要是查实的。每一条都按输入先想好应当写什么，再与结果比。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { P, F, order, gateway, flow, writeoff, runMatching, adjustMatching, confirmMatching, orderGaps, flowGaps, pairsOf } = require('../../helpers/position-match-files');
const { checkNotes } = require('../../helpers/position-match-notes');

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
const dealOf = (n, sell, buy) => order({ biz: `P${n}`, no: `N${n}`, sell, buy });
// 两张网关单 A、B 合计就是 SELL、BUY；同一笔合并账单的几行付款都对着这两张。
const [PART_A, PART_B] = [link('A', ['USD', 70], ['HKD', 546]), link('B', ['USD', 30], ['HKD', 234])];
const billOf = (rows, more = {}) => rows.map(([biz, amount, own = {}]) => flow({ biz, sell: ['USD', amount], recon: 'R1', merged: true, link: [PART_A, PART_B], ...more, ...own }));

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
  // 合计只差手续费的归不成一笔：流水写与网关单差多少；平盘单那头，是其中一张单的、是几张合起来的，都点名那行流水。
  const sum = order({ biz: 'P3', no: 'N3', sell: ['USD', 150], buy: ['HKD', 1170] });
  assert.deepEqual(pick(notesOf({ orders: [P1, P2(), sum], flows: [flow({ biz: 'F1', sell: ['USD', 150], fee: 5, link: [link('T1'), link('T2', ...HALF)] })] }), 'F1', 'P2 sell', 'P3 sell'),
    ['gateway-mismatch 网关单 T1、T2 共 2 张，合计 USD 150，1 行流水合计 USD 155（已加手续费，发生额 150），差 -5，差的是手续费', ...['T2', 'T1、T2 的合计'].map((no) => `none 币种金额相同的有网关单 ${no}，它的流水 F1，不能自动配：与网关单对不上`)]);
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
  // 对着三张出账单、含手续费的合计等于其中两张、另一边不同的：按原主对账ID 配给了 N1，N2 那头也写出来；另一边是第三张、或哪张都不是的不算。
  const outbound = [[99, 780], [99, 790], [50, 390]].map(([sell, buy], index) => gateway(`E${index + 1}`, ['USD', sell], ['HKD', buy], 'outbound'));
  const taken = notesOf({ orders: [net('P1', 'N1', 780, { main: 'M1' }), N2, net('P3', 'N3', 390), net('P4', 'N4', 795)], flows: bill({ link: outbound, main: 'M1' }) });
  assert.deepEqual([taken.pairs, ...pick(taken, 'P2 sell', 'P3 sell', 'P4 sell')], [['P1 sell F1', 'P1 sell F2'], 'taken 网关单 E2 的币种金额相同，但它的流水 F1 配给了平盘单 N1',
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
  const near = (paid, first, second, [one, two] = [A, B]) => pick(notesOf({ both: true, orders: [P1], flows: [flow({ biz: 'F1', sell: SELL, link: [one, two], ...paid }), flow({ biz: 'G1', buy: HALF[1], link: one, ...first }), flow({ biz: 'G2', buy: HALF[1], link: two, ...second })] }), 'P1 sell', 'P1 buy');
  const both = (sell, buy, gap, reason) => [`amount 网关单 A、B 的合计的卖出相同，但它对着的买入是 HKD ${buy}`, `${reason} 最接近的是网关单 A、B 的合计：买入 HKD ${buy}，与 HKD 780 差 ${gap}${reason === 'fee' ? '，正好是手续费' : ''}`];
  assert.deepEqual(near({}, {}, { fee: 1 }), both(100, 781, 1, 'fee'));
  assert.deepEqual(near({}, { fee: 1 }, { fee: 2 }), both(100, 783, 3, 'fee'), '两行的手续费加起来');
  assert.deepEqual(near({}, {}, { buy: ['HKD', 385] }), both(100, 775, 5, 'amount'));
  // 付款有手续费：网关单上的合计含手续费的归得成一笔，与平盘单差的就是它；不含的归不成，点名那行流水。
  assert.deepEqual(near({ fee: 1 }, {}, {}, ['A', 'B'].map((no) => link(no, ['USD', 50.5], HALF[1]))), ['fee 最接近的是流水 F1：卖出 USD 101，与 USD 100 差 1，正好是手续费', 'amount 网关单 A、B 的合计的买入相同，但它对着的卖出是 USD 101']);
  assert.deepEqual(near({ fee: 1 }, {}, {}), ['none 币种金额相同的有网关单 A、B 的合计，它的流水 F1，不能自动配：与网关单对不上', 'none 没有买入 HKD 780（卖出 USD 100）的流水']);
});

test('一行流水只有发生额等于几张网关单的合计：平盘单那头写成几张的合计，与别的单号分开写；第②步待确认的不写，平盘单没有按合计给它留着', () => {
  const [A, B] = [link('A', ...HALF), link('B', ...HALF)];
  const F1 = (more) => flow({ biz: 'F1', sell: SELL, fee: 1, link: [A, B], ...more });
  const total = 'none 币种金额相同的有网关单 A、B 的合计，它的流水 F1，不能自动配：与网关单对不上';
  assert.equal(notesOf({ orders: [P1], flows: [F1()] })['P1 sell'], total);
  assert.equal(notesOf({ orders: [P1], flows: [F1({ pending: true })] })['P1 sell'], 'none 没有卖出 USD 100（买入 HKD 780）的流水');
  // T8、T9 的四个值也与 P1 相同，两行付款合计差 25，原因一样：两个单号连着写，几张的合计单独写。
  const apart = ['T8', 'T9'].flatMap((no) => [70, 5].map((amount) => flow({ biz: `${no}-${amount}`, sell: ['USD', amount], link: link(no) })));
  assert.equal(notesOf({ orders: [P1], flows: [F1(), ...apart] })['P1 sell'], `${total}；网关单 T8、T9，它的流水 T8-5、T8-70、T9-5 等 4 个，不能自动配：与网关单对不上`);
  // 网关单的币种与流水不同，合计相等也不是它。
  const inEur = ['A', 'B'].map((no) => gateway(no, ['EUR', 50], HALF[1], 'outbound'));
  for (const sell of [SELL, ['EUR', 100]]) assert.equal(notesOf({ orders: [dealOf(1, sell, BUY)], flows: [F1({ type: 'Outbound&FX', link: inEur })] })['P1 sell'], `none 没有卖出 ${sell.join(' ')}（买入 HKD 780）的流水`);
  // 合计就是这一行自己的金额：按流水写，不再写一遍合计；买入不同的，写出几张单的买入合计，不写成没有这样的流水。
  const reversed = [F1({ fee: null, type: 'FX-buy' })];
  assert.equal(notesOf({ orders: [P1], flows: reversed })['P1 sell'], 'none 币种金额相同的有流水 F1，不能自动配：FundType 与方向相反');
  assert.equal(notesOf({ orders: [order({ biz: 'P1', no: 'N1', buy: ['HKD', 790] })], flows: reversed })['P1 sell'], 'none 卖出相同的有流水 F1，不能自动配：FundType 与方向相反，几张网关单的买入合计是 HKD 780');
});

test('一行流水对着几张网关单，发生额等于其中一张、含手续费的哪张都不等：不当成就是那一张，另一张的平盘单也写明它的流水在、为什么没配', () => {
  const [C, D] = [link('C'), link('D', ['USD', 60], ['HKD', 468])];
  const notes = notesOf({ orders: [P1, order({ biz: 'P6', no: 'N6', sell: D.sell, buy: D.buy })], flows: [flow({ biz: 'F1', sell: SELL, fee: 1, link: [C, D] })] });
  assert.deepEqual(pick(notes, 'P1 sell', 'P6 sell'), ['C', 'D'].map((no) => `none 币种金额相同的有网关单 ${no}，它的流水 F1，不能自动配：与网关单对不上`));
});

test('几张网关单的合计与平盘单相同、那一行以前由人工归给了别的平盘单：写明配给了谁', async () => {
  const [P2, F1] = [order({ biz: 'P2', no: 'N2', sell: ['USD', 7] }), flow({ biz: 'F1', sell: SELL, fee: 1, link: [link('A', ...HALF), link('B', ...HALF)] })];
  const batch = confirmMatching(await adjustMatching(run({ orders: [P2], flows: [F1] }), [P('P2', 'M1'), F('F1', 'M1')]), '2026-12v1');
  assert.equal(notesOf({ orders: [P1, P2], flows: [F1], batches: [batch] })['P1 sell'], 'taken 网关单 A、B 的合计的币种金额相同，但它的流水 F1 配给了平盘单 N2');
});

test('合并账单分在两个换汇渠道、对着几张网关单、合计哪张都不等：平盘单那头写几张网关单合起来的另一边，不拿其中一张来写', () => {
  const links = [link('A', ['USD', 70], HALF[1]), link('B', ['USD', 20], ['HKD', 400])];
  const bill = [['F1', 40, 'FX-A'], ['F2', 60, 'FX-B']].map(([biz, amount, fx]) => flow({ biz, sell: ['USD', amount], fx, recon: 'R1', merged: true, link: links }));
  const notes = notesOf({ channels: ['FX-A', 'FX-B'].map((channel) => ({ ...SELL_ONLY[0], channel })), orders: [order({ biz: 'P1', no: 'N1', buy: HALF[1] })], flows: bill });
  assert.equal(notes['P1 sell'], 'none 卖出相同的有流水 F1 等 2 行，不能自动配：同一笔分在几个换汇渠道，几张网关单的买入合计是 HKD 790');
  assert.deepEqual(pick(notes, 'F1', 'F2').map((text) => text.split(' ')[0]), ['channel-split', 'channel-split']);
});

test('合并账单看整笔等于哪张网关单：整笔就是其中一张的，另一张、几张合起来的平盘单都写没有这样的流水', () => {
  // F1 40、F2 30，整笔 70 就是 A；P1 是 A、B 的合计，P2 是 B，P3 是 A。
  const [P2, P3] = [dealOf(2, PART_B.sell, PART_B.buy), dealOf(3, PART_A.sell, PART_A.buy)];
  const flows = (...more) => billOf([['F1', 40, more[0]], ['F2', 30, more[1]]]);
  const none = ['none 没有卖出 USD 100（买入 HKD 780）的流水', 'none 没有卖出 USD 30（买入 HKD 234）的流水'];
  assert.deepEqual(pick(notesOf({ orders: [P1, P2], flows: flows() }), 'P1 sell', 'P2 sell'), none);
  assert.deepEqual(pick(notesOf({ orders: [P1, P2, P3], flows: flows() }), 'pairs', 'P1 sell', 'P2 sell'), [['P3 sell F1', 'P3 sell F2'], ...none]);
  // 都配不了的：整笔对着的是 A。F2 自己是 30，与 P2 的卖出相同，也不算：配的时候是整笔一起配。
  const reversed = notesOf({ orders: [P1, P2, P3], flows: flows({ type: 'FX-buy' }, { type: 'FX-buy' }) });
  assert.deepEqual(pick(reversed, 'P1 sell', 'P2 sell', 'P3 sell'), [...none, 'none 币种金额相同的有网关单 A，它的流水 F1、F2，不能自动配：FundType 与方向相反']);
  // 几行的原因不同，分别写；另一张只有卖出相同的，写整笔对着的那张网关单的买入。
  const one = notesOf({ orders: [P3, dealOf(4, PART_A.sell, ['HKD', 500])], flows: flows({ type: 'FX-buy' }) });
  assert.deepEqual(pick(one, 'P3 sell', 'P4 sell'), ['none 币种金额相同的有网关单 A，它的流水 F1，不能自动配：FundType 与方向相反；网关单 A，它的流水 F2，不能自动配：同一笔凑不齐', 'none 卖出相同的有网关单 A，它的流水 F1，不能自动配：FundType 与方向相反，网关单上的买入是 HKD 546']);
  // F2 另对着 B、C：整笔已经是 A 的，B 与 C、三张合起来的都不是它。
  const [turned, C] = [{ type: 'FX-buy' }, link('C', ['USD', 50], ['HKD', 400])];
  const apart = notesOf({ orders: [dealOf(5, ['USD', 80], ['HKD', 634]), dealOf(6, ['USD', 150], ['HKD', 1180])], flows: flows({ ...turned, link: PART_A }, { ...turned, link: [PART_B, C] }) });
  assert.deepEqual(pick(apart, 'P5 sell', 'P6 sell'), ['none 没有卖出 USD 80（买入 HKD 634）的流水', 'none 没有卖出 USD 150（买入 HKD 1180）的流水']);
});

test('合并账单整笔同时等于几张网关单，或就是几张的合计：都按整笔说，不拿其中一行的金额去合', () => {
  const same = (...others) => others.map((buy, index) => link(`T${index + 1}`, HALF[0], buy));
  const sellOf = (n, buy, sell) => dealOf(n, sell, buy);
  // 整笔 50 与 T1、T2 都相同，买入不同，分不出是哪张：没有付过 100，不说成两张的合计。
  const either = notesOf({ orders: [sellOf(1, ['HKD', 790], SELL)], flows: billOf([['F1', 20], ['F2', 30]], { link: same(HALF[1], ['HKD', 400]) }) });
  assert.deepEqual(pick(either, 'P1 sell', 'F1'), ['none 没有卖出 USD 100（买入 HKD 790）的流水', 'gateway-ambiguous 网关单 T1、T2 的金额都等于这一行，买入那一边不同，分不出是哪张']);
  // 整笔 100 是两张的合计，每一行又各等于一张；T2 没有买入金额，合计只知道币种：照样点名整笔的两行。
  for (const rows of [[['F1', 50], ['F2', 50]], [['F1', 60], ['F2', 40]]]) {
    const unknown = notesOf({ orders: [P1], flows: billOf(rows, { link: same(HALF[1], ['HKD', null]) }) });
    assert.equal(unknown['P1 sell'], 'none 币种金额相同的有流水 F1 等 2 行，不能自动配：分不出是哪张网关单的', JSON.stringify(rows));
  }
});

test('合并账单有几行单独列示、或在别的换汇渠道：整笔算上它们，写在本渠道的那一行上', () => {
  const order3 = dealOf(3, PART_A.sell, PART_A.buy);
  const got = (biz, amount, more) => flow({ biz, buy: ['HKD', amount], recon: 'R1', merged: true, partial: true, link: PART_A, ...more });
  const channels = (method) => [{ channel: 'FX-A', method: '银行账单类-逐笔核对' }, { channel: 'FX-B', method }];
  // F2 在只核对付款的渠道，收款单独列示，不在不平里。
  const aside = notesOf({ channels: channels(SELL_ONLY[0].method), orders: [order3], flows: [got('F1', 300), got('F2', 246, { fx: 'FX-B' })] });
  assert.deepEqual([aside['P3 buy'], aside.F2], ['none 币种金额相同的有网关单 A，它的流水 F1，不能自动配：同一笔凑不齐', undefined]);
  // 本渠道的 F1 自己没有对上网关单：按整笔写。
  const bare = notesOf({ channels: channels('银行账单类-逐笔核对'), orders: [order3], flows: [got('F1', 300, { link: [] }), got('F2', 246, { fx: 'FX-B' })] });
  assert.equal(bare['P3 buy'], 'none 币种金额相同的有流水 F1 等 2 行，不能自动配：同一笔凑不齐');
  // 都没有对上网关单，F2 单独列示：整笔算上它；银行渠道不同的 F3 不是同一笔，不算。本渠道的那一行还没确认的，写成待确认的。
  const loose = notesOf({ channels: channels(SELL_ONLY[0].method), orders: [order3], flows: [got('F1', 300, { link: [] }), got('F2', 246, { fx: 'FX-B', link: [] }), got('F3', 5, { fx: 'FX-B', link: [], bank: 'CITI-SG' })] });
  assert.equal(loose['P3 buy'], bare['P3 buy']);
  const waiting = notesOf({ channels: channels('银行账单类-逐笔核对'), orders: [order3], flows: [got('F1', 300, { link: [], pending: true }), got('F2', 246, { fx: 'FX-B', link: [] })] });
  assert.equal(waiting['P3 buy'], 'none 没有买入 HKD 546（卖出 USD 70）的流水；第②步还没确认资金性质的流水 F1 等 2 行与它相同');
  // F1 已经销账、F2 单独列示，整笔就是 A、B 的合计：两行对着同样两张的、各对着一张的，都找得到。
  const writeoffs = [writeoff({ no: 'W1', key: 'F1', 订单类型: '渠道账单', hit: true })];
  for (const on of [[[PART_A, PART_B], [PART_A, PART_B]], [PART_A, PART_B]]) {
    const done = notesOf({ channels: [...SELL_ONLY, { channel: 'FX-B', method: '' }], orders: [P1], writeoffs, flows: billOf([['F1', 60, { link: on[0] }], ['F2', 40, { fx: 'FX-B', link: on[1] }]]) });
    assert.equal(done['P1 sell'], 'none 币种金额相同的有网关单 A、B 的合计，它的流水 F1，第①步已经销账');
  }
});

test('合并账单各行对着的网关单不同：几张合起来的按整笔登记一次，点名的是头一行', () => {
  const flows = billOf([['F1', 60, { link: PART_A }], ['F2', 35, { link: PART_B }]]);
  const total = (kind) => `none ${kind}相同的有网关单 A、B 的合计，它的流水 F1，不能自动配：与网关单对不上`;
  assert.deepEqual(notesOf({ orders: [P1, dealOf(7, SELL, ['HKD', 700])], flows }), { pairs: [], 'P1 sell': total('币种金额'), 'P7 sell': `${total('卖出')}，几张网关单的买入合计是 HKD 780`,
    ...Object.fromEntries(['F1', 'F2'].map((biz) => [biz, 'gateway-mismatch 网关单 A、B 共 2 张，合计 USD 100，2 行流水合计 USD 95，差 5'])) });
});

test('只差手续费、没有归成一笔的几行：平盘单按含手续费的合计记着的，写出是哪几行；对着几张网关单的点名只差手续费的那一笔', () => {
  const P5 = dealOf(5, ['USD', 73], PART_A.buy);
  const stuck = (names) => `none 币种金额相同的有流水 ${names}，不能自动配：与网关单对不上`;
  const apart = (count, rows, diff, more) => `gateway-mismatch 网关单 A${count === 1 ? ' USD 70' : '、B 共 2 张，合计 USD 100'}，${rows}（已加手续费，发生额 ${more}），差 ${diff}`;
  const paid = (biz, amount, fee, on = PART_A) => flow({ biz, sell: ['USD', amount], fee, link: on });
  const both = [PART_A, PART_B];
  // 两行合起来等于 A 的发生额。没有合并的、合并账单对着两张的，都按 73 找得到。
  const rows = notesOf({ orders: [P5], flows: [paid('F1', 40, 1), paid('F2', 30, 2)] });
  assert.deepEqual(rows, { pairs: [], 'P5 sell': stuck('F1 等 2 行'), F1: `${apart(1, '2 行流水合计 USD 73', -3, 70)}，差的是手续费`, F2: rows.F1 });
  const bill = notesOf({ orders: [P5], flows: billOf([['F1', 40, { fee: 1 }], ['F2', 30, { fee: 2 }]]) });
  assert.deepEqual(bill, { pairs: [], 'P5 sell': stuck('F1 等 2 行'), F1: `${apart(2, '2 行流水合计 USD 73', 27, 70)}；流水 F1 等 2 行的发生额等于网关单 A，差的是手续费`, F2: bill.F1 });
  // 一行的，与几行里头一行的。
  assert.deepEqual(notesOf({ orders: [P5], flows: [paid('F1', 70, 3, both)] }), { pairs: [], 'P5 sell': stuck('F1'), F1: `${apart(2, '1 行流水合计 USD 73', 27, 70)}；流水 F1 的发生额等于网关单 A，差的是手续费` });
  const more = notesOf({ orders: [P5], flows: [paid('F1', 70, 3), paid('F2', 10, null)] });
  assert.deepEqual(more, { pairs: [], 'P5 sell': stuck('F1'), F1: `${apart(1, '2 行流水合计 USD 83', -13, 80)}；流水 F1 的发生额等于网关单 A，差的是手续费`, F2: more.F1 });
  // 整组合起来正好差手续费的，不再点名其中一行；同一笔凑不齐的合并账单，剩下几行也不点名。
  assert.equal(notesOf({ orders: [], flows: [paid('F1', 70, 3, both), paid('F2', 30, 1, both)] }).F1, `${apart(2, '2 行流水合计 USD 104', -4, 100)}，差的是手续费`);
  const partial = notesOf({ orders: [], flows: [...billOf([['F1', 40, { fee: 1 }], ['F2', 30]], { partial: true }), paid('F3', 5, null, both)] });
  assert.deepEqual([partial.F3, partial.F1.split(' ')[0]], [apart(2, '3 行流水合计 USD 76', 24, 75), 'merged-incomplete']);
  // 只看它对着的那几张：F1 等于 B，对着的却是 A。金额就相等、只是分不清是哪张的，不说成差手续费。
  assert.equal(notesOf({ orders: [], flows: [paid('F1', 30, 1), paid('F2', 50, null, both)] }).F1, apart(2, '2 行流水合计 USD 81', 19, 80));
  const [E1, E2] = [link('E1', ...HALF), link('E2', HALF[0], ['HKD', 400])];
  assert.equal(notesOf({ orders: [], flows: [paid('F1', 50, null, [E1, E2]), paid('F2', 20, null, [E1, PART_B])] }).F1, 'gateway-mismatch 网关单 B、E1、E2 共 3 张，合计 USD 130，2 行流水合计 USD 70，差 60');
  // 只等于 A 的发生额：对着的是 A，与两张合起来的买入相同也不是它。
  assert.equal(notesOf({ orders: [dealOf(5, ['USD', 73], BUY)], flows: [paid('F1', 70, 3, both)] })['P5 sell'], 'none 卖出相同的有流水 F1，不能自动配：与网关单对不上，网关单上的买入是 HKD 546');
});

test('与网关单对不上的几行，合起来的金额也拿来找：每一行只写一遍，有一行手续费认不出的、币种不同的不合', () => {
  const paid = (biz, amount, on, more) => flow({ biz, sell: ['USD', amount], link: on, ...more });
  const [A, B] = [link('A'), link('B', ...HALF)];
  const noteOf = (deal, flows) => notesOf({ orders: [dealOf(5, ...deal)], flows })['P5 sell'];
  assert.equal(noteOf([['USD', 70], BUY], [paid('F1', 60, A), paid('F2', 10, A)]), 'none 币种金额相同的有流水 F1 等 2 行，不能自动配：与网关单对不上');
  assert.equal(noteOf([['USD', 70], BUY], [paid('F1', 60, A), paid('F2', 10, A), paid('F3', 5, A, { fee: 'bad' })]), 'none 没有卖出 USD 70（买入 HKD 780）的流水');
  for (const [one, two] of [[['USD', 60], ['EUR', 10]], [['EUR', 10], ['USD', 60]]]) assert.equal(noteOf([['USD', 70], BUY], [paid('F1', 0, A, { sell: one }), paid('F2', 0, A, { sell: two })]), 'none 没有卖出 USD 70（买入 HKD 780）的流水', `${one} ${two}`);
  // 两行合起来就是 A 的，按 A 写过了；只有一行的，按这一行写过了。
  assert.equal(noteOf([SELL, BUY], [paid('F1', 60, [A, B]), paid('F2', 40, [A, B])]), 'none 币种金额相同的有网关单 A，它的流水 F1、F2，不能自动配：与网关单对不上');
  assert.equal(noteOf([['USD', 90], ['HKD', 1170]], [paid('F1', 90, [A, B])]), 'none 币种金额相同的有流水 F1，不能自动配：与网关单对不上');
});

test('几张网关单的另一边合不成一个金额：币种不同的、有的没有金额的照实写，不说成与平盘单相同，也不拿其中一张来写', () => {
  const [E, G, H] = [link('E', ...HALF), link('G', HALF[0], ['THB', 1700]), link('H', HALF[0], ['HKD', null])];
  const noteOf = (deal, amount, gates, more = {}) => notesOf({ orders: [dealOf(6, ...deal)], flows: [flow({ biz: 'F1', sell: ['USD', amount], link: gates, ...more })] })['P6 sell'];
  const own = 'none 卖出相同的有流水 F1，不能自动配：与网关单对不上，几张网关单的买入';
  for (const buy of [['JPY', 999], ['HKD', 390], ['THB', 1700]]) {
    assert.equal(noteOf([['USD', 90], buy], 90, [E, G]), `${own}币种不同`, buy[0]);
    // 平盘单与 E、G 的合计相同，付款只有 90：合计的另一边没有一个金额，不说。
    assert.equal(noteOf([SELL, buy], 90, [E, G]), `none 没有卖出 USD 100（买入 ${buy.join(' ')}）的流水`, buy[0]);
  }
  // 付款就是合计：两张单共用这一行。
  assert.equal(noteOf([SELL, ['JPY', 999]], 100, [E, G]), 'amount 网关单 E、G 的合计的卖出相同，但几张网关单的买入币种不同');
  assert.equal(noteOf([['USD', 90], ['THB', 3]], 90, [E, H]), `${own}是 HKD，有的没有金额`);
  assert.equal(noteOf([['USD', 90], ['THB', 3]], 90, [E, link('G', ...HALF)]), `${own}合计是 HKD 780`);
  assert.equal(noteOf([SELL, ['THB', 3]], 100, gateway('O1', SELL, ['HKD', null], 'outbound'), { type: 'FX-buy' }), 'none 卖出相同的有流水 F1，不能自动配：FundType 与方向相反，网关单上的买入是 HKD，没有金额');
});

test('只有这一边相同的：很多行对着同样几张网关单、都已经配掉了，也找得到别的那一行', () => {
  const [A, B] = ['A', 'B'].map((no) => link(no, ...HALF));
  const F9 = flow({ biz: 'F9', sell: SELL, fee: 'bad', link: link('T9', SELL, ['HKD', 790]) });
  for (const count of [2, 10]) {
    const rows = Array.from({ length: count }, (_item, index) => flow({ biz: `B${index}`, sell: ['USD', 100 / count], link: [A, B], recon: 'R1', merged: true }));
    const notes = notesOf({ orders: [P1, dealOf(9, SELL, ['HKD', 785])], flows: [...rows, F9] });
    assert.deepEqual([notes.pairs.length, notes['P9 sell']], [count, 'none 卖出相同的有流水 F9，不能自动配：手续费认不出，网关单上的买入是 HKD 790'], String(count));
  }
});

test('几张网关单的金额都等于这一行、只有一张写着另一边：说清是有的没有另一边的金额，不写成「有 1 种另一边的金额」', () => {
  const two = [gateway('E1', ...HALF, 'outbound'), gateway('E2', HALF[0], ['HKD', null], 'outbound')];
  const noteOf = (buy) => notesOf({ orders: [dealOf(6, HALF[0], buy)], flows: [flow({ biz: 'F1', sell: HALF[0], link: two, bill: '12-31' })] }).F1;
  const text = 'gateway-ambiguous 几张网关单的金额都等于它，有的没有另一边的金额，分不出是哪张网关单';
  assert.deepEqual([noteOf(['HKD', 391]), noteOf(HALF[1])], [text, `${text}，币种金额相同的有平盘单 N6`]);
});

test('以前的批次配给了这次不在的平盘单：同额的另一张写明它配给了谁，不论那时是自动配的还是人工归的', async () => {
  // F1 发生额 70、手续费 3，等于 A 的只有发生额；NA、N9 都按 73 记。第二次 F1 又多对上了 B，NA 不在。
  const [PA, P9] = ['A', '9'].map((n) => dealOf(n, ['USD', 73], PART_A.buy));
  const F1 = (on) => flow({ biz: 'F1', sell: ['USD', 70], fee: 3, link: on });
  const auto = run({ orders: [PA], flows: [F1(PART_A)] });
  assert.deepEqual(pairsOf(auto), ['PA sell F1']);
  const manual = await adjustMatching(run({ orders: [PA], flows: [F1([PART_A, PART_B])] }), [P('PA', 'M1'), F('F1', 'M1')]);
  for (const [first, id] of [[auto, 'NA'], [manual, 'M1']]) {
    const prior = `批次 2026-12v1 里已经配给平盘单 NA（主对账ID ${id}）。平盘单 NA 这次不在`;
    assert.deepEqual(notesOf({ orders: [P9], flows: [F1([PART_A, PART_B])], batches: [confirmMatching(first, '2026-12v1')] }), { pairs: [], 'P9 sell': `taken 流水 F1 的币种金额相同，但它在${prior}`, F1: `prior-batch ${prior}` });
  }
});

test('共用流水的几张单里有一张以前定下了是哪张平盘单、这一边的金额却不同：写差多少，两头与同组的别的单都点到它', () => {
  // T1 的付款以前配给了 N1（买入 780），后来 T1 的收款更正成 775；这次一行收款 1243 收 T1、T2 两张。
  const [P2, T2] = [dealOf(2, ['USD', 60], ['HKD', 468]), link('T2', ['USD', 60], ['HKD', 468])];
  const T1 = (buy) => link('T1', SELL, ['HKD', buy]);
  const paid = (buy) => flow({ biz: 'F1', sell: SELL, link: T1(buy) });
  const batches = [confirmMatching(run({ both: true, orders: [P1, P2], flows: [paid(780)] }), '2026-12v1')];
  const held = '调拨单 T1 的卖出在批次 2026-12v1 里已经配给平盘单 N1。平盘单 N1 的买入是 HKD 780，与';
  const group = `T1、T2 共用流水，要整组都配上：${held}网关单 HKD 775 不同，差 5`;
  const one = notesOf({ both: true, orders: [P1, P2], flows: [paid(775), flow({ biz: 'R1', buy: ['HKD', 1243], link: [T1(775), T2] })], batches });
  assert.deepEqual(one, { pairs: ['P1 sell F1'], 'P1 buy': `amount 流水 R1 是网关单 T1 的，但 ${group}`, 'P2 sell': 'none 没有卖出 USD 60（买入 HKD 468）的流水',
    'P2 buy': `none 对得上的有流水 R1（网关单 T2），但 ${group}`, R1: `amount 网关单 ${group}` });
  // 收款分两行到的，写法一样，只是比的是流水自己的金额。
  const two = notesOf({ both: true, orders: [P1, P2], flows: [paid(775), flow({ biz: 'R1', buy: ['HKD', 775], link: T1(775) })], batches });
  assert.deepEqual(pick(two, 'R1', 'P1 buy'), [`amount ${held}流水 HKD 775 不同，差 5`, 'amount 流水 R1 是 HKD 775，与平盘单的买入 HKD 780 不同，差 5']);
});

test('三张单连成一组、其中两张的付款合成一行：合计就是平盘单的那一行点得到名，写是哪两张的合计', () => {
  const [T1, T2, T3] = [link('T1', ['USD', 60], ['HKD', 468]), link('T2', ['USD', 40], ['HKD', 312]), link('T3', ['USD', 30], ['HKD', 234])];
  const flows = [flow({ biz: 'F1', sell: SELL, link: [T1, T2] }), flow({ biz: 'F2', sell: T3.sell, link: T3 }), flow({ biz: 'F3', buy: ['HKD', 1014], link: [T1, T2, T3] })];
  const group = '网关单 T1、T2、T3 共用流水，要整组都配上：T1 没有卖出 USD 60、买入 HKD 468 的平盘单；也没有合计卖出 USD 130、买入 HKD 1014 的平盘单';
  const notes = notesOf({ both: true, orders: [P1, dealOf(3, T3.sell, T3.buy)], flows });
  const has = (biz, name) => `none 对得上的有流水 ${biz}（网关单 ${name}），但 ${group.slice(4)}`;
  assert.deepEqual(notes, { pairs: [], 'P1 sell': has('F1', 'T1、T2 的合计'), 'P1 buy': 'none 没有买入 HKD 780（卖出 USD 100）的流水', 'P3 sell': has('F2', 'T3'), 'P3 buy': has('F3', 'T3'), ...Object.fromEntries(['F1', 'F2', 'F3'].map((biz) => [biz, `none ${group}`])) });
  // 只有卖出相同的，写这两张合起来的买入。
  assert.equal(notesOf({ both: true, orders: [dealOf(4, SELL, ['HKD', 700])], flows })['P4 sell'], 'amount 网关单 T1、T2 的合计的卖出相同，但它对着的买入是 HKD 780');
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
  const two = [...orders, order({ biz: 'P2', no: 'N2', sell: ['USD', 101], settle: '11-20' })];
  // 流水这一头拿金额对得上的 F2 说；另有 P2 卖 101、早 20 天的，F1 离得近，拿 F1 说，平盘单 P1 那头照样写 F2。
  const F2 = 'date-range 平盘单 N1 的币种金额相同，晚 39 天，超出日期范围';
  assert.deepEqual(notesOf({ orders, flows: again() }), { pairs: [], 'P1 sell': late, F1: 'repeat 与流水 F2 是同一笔，只认一行', F2 });
  assert.deepEqual(notesOf({ orders: two, flows: again() }), { pairs: [], 'P1 sell': late, 'P2 sell': 'date-range 流水 F1 的币种金额相同，晚 20 天，超出日期范围', F1: 'date-range 平盘单 N2 的币种金额相同，晚 20 天，超出日期范围', F2: 'repeat 与流水 F1 是同一笔，只认一行' });
  // 有网关单的只认金额等于它的那一行，不看哪张平盘单离得近；两行都不等的（发生额相等也一样）对不上。
  assert.deepEqual(notesOf({ orders: two, flows: again({ link: link('T1', ['USD', 102]) }) }), { pairs: [], 'P1 sell': late, 'P2 sell': 'fee 最接近的是流水 F2：卖出 USD 102，与 USD 101 差 1，正好是手续费；币种金额相同的有流水 F1，不能自动配：可能重复',
    F1: 'repeat 网关单 T1 已有金额相等的流水 F2，这一行多出来', F2 });
  const apart = 'gateway-mismatch 网关单 T1 USD 100，2 行流水合计 USD 203（已加手续费，发生额 200），差 -103；流水 F1 的发生额等于网关单 T1，差的是手续费';
  assert.deepEqual(notesOf({ orders, flows: again({ link: link('T1') }) }), { pairs: [], 'P1 sell': 'none 币种金额相同的有流水 F2，不能自动配：与网关单对不上', F1: apart, F2: apart });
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
  assert.deepEqual(held, { pairs: ['P1 sell F1'], 'P1 buy': 'none 调拨单 T1 的买入那边没有流水', F2: `taken 平盘单 N1 ${reason}` });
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
  // 对着两张、另一张的金额就等于它：只认那一张。另一张不相等的：哪张都不是，写出两张合起来的另一边。
  const twice = (sell, buy) => noteOf(flow({ biz: 'F1', sell: SELL, link: [none('W1', ['HKD', 5]), gateway('W2', sell, buy, 'outbound')], pending: true }));
  assert.equal(twice(SELL, BUY), `${wait}；第②步还没确认资金性质的流水 F1 与它相同`);
  assert.equal(twice(['USD', 70], BUY), 'none 卖出相同的有流水 F1，第②步还没有确认资金性质，几张网关单的买入合计是 HKD 785');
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
  // 一行付款付了几张单：按整组的合计找平盘单的，也留给它；只付了一组里的其中几张的，配对不会按那几张的合计来配，没有留给它。
  const [T1, T2, T3] = [link('T1', ['USD', 60], ['HKD', 468]), link('T2', ['USD', 40], ['HKD', 312]), link('T3', ['USD', 30], ['HKD', 234])];
  const shared = (more) => flow({ biz: 'F2', sell: SELL, link: [T1, T2], ...more });
  assert.equal(notesOf({ orders: [P1], flows: [flow({ biz: 'F1', sell: SELL }), shared({ bill: '12-31' })] }).F1, 'one-side 平盘单 N1 的币种金额相同，但只比得了一边，平盘单留给四个值都相同、还没有配上的流水 F2');
  const some = notesOf({ both: true, orders: [P1, dealOf(2, SELL, ['HKD', 790])], flows: [flow({ biz: 'F1', sell: SELL }), shared(), flow({ biz: 'F3', buy: ['HKD', 1014], link: [T1, T2, T3] })] });
  assert.equal(some['P1 sell'], 'one-side 流水 F1 的币种金额相同，但只比得了一边，候选的几张平盘单另一边各不相同，分不出是哪张');
});

test('只比得了一边的：本来就配不了这张平盘单的网关单，不说成是留给它的', () => {
  // N1 的买入由 T1 配着，卖出留着是因为 T3 的收款还没有确认；T4 的付款四个值也相同，却配不了 N1。
  const orders = [order({ biz: 'P1', no: 'N1', settle: '12-01', 备注: 'R1' }), order({ biz: 'P2', no: 'N2', 备注: 'R1' })];
  const flows = (F9) => [flow({ biz: 'G1', buy: BUY, link: link('T1'), bill: '12-01' }), flow({ biz: 'F3', sell: SELL, link: link('T3') }), flow({ biz: 'G3', buy: BUY, link: link('T3'), pending: true }),
    flow({ biz: 'F4', sell: SELL, link: link('T4'), bill: '12-31' }), flow({ biz: 'F9', sell: SELL, bill: '12-01', ...F9 })];
  const waited = '的币种金额相同，但只比得了一边，平盘单留给四个值都相同、还有流水在第②步没有确认的网关单';
  const notes = notesOf({ both: true, orders, flows: flows({}) });
  assert.deepEqual([notes.pairs, ...pick(notes, 'F9', 'P1 sell')], [['P1 buy G1', 'P2 sell F3'], `one-side 平盘单 N1 ${waited}`, `none 调拨单 T1 的卖出那边没有流水；流水 F9 ${waited}`]);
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
  // 自己是 40、对着的网关单才是 100 的写出网关单；以前配走的、已经销账的也写；几种都有时，先写不能自动配的。
  const one = (more, input) => notesOf({ orders: [P1], flows: [flow({ biz: 'F1', sell: SELL, link: link('T1', SELL, ['HKD', 781]), ...more })], ...input });
  const ends = '网关单上的买入是 HKD 781';
  assert.equal(one({ sell: ['USD', 40], pending: true })['P1 sell'], `none 卖出相同的有网关单 T1，它的流水 F1，第②步还没有确认资金性质，${ends}`);
  assert.equal(one({}, { writeoffs: [writeoff({ no: 'W1', key: 'F1', 订单类型: '渠道账单', hit: true })] })['P1 sell'], `none 卖出相同的有流水 F1，第①步已经销账，${ends}`);
  const before = run({ orders: [dealOf(9, SELL, ['HKD', 781])], flows: [flow({ biz: 'F1', sell: SELL, link: link('T1', SELL, ['HKD', 781]) })] });
  assert.equal(one({}, { batches: [confirmMatching(before, '2026-12v1')] })['P1 sell'], `none 卖出相同的有流水 F1，不能自动配：以前的批次已配，${ends}`);
  const F1 = flow({ biz: 'F1', sell: SELL, link: link('T1', SELL, ['HKD', 781]), pending: true });
  assert.equal(notesOf({ orders: [P1], flows: [F1, flow({ biz: 'F2', sell: SELL, link: link('T2', SELL, ['HKD', 782]), type: 'FX-buy' })] })['P1 sell'], 'none 卖出相同的有流水 F2，不能自动配：FundType 与方向相反，网关单上的买入是 HKD 782');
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

// —— 差一点的、点名的、个数、合并账单按整笔 ——
const T1 = () => link('T1');
const doneFlow = (key) => writeoff({ no: `X${key}`, key, done: true, 订单类型: '渠道账单' });
const got = (biz, amount, more = {}) => flow({ biz, buy: ['HKD', amount], ...more });
const spent = (biz, amount, more = {}) => flow({ biz, sell: ['USD', amount], ...more });
const PAID = spent('F1', 100, { link: T1() });
const noteOn = (name, input) => notesOf(input)[name];

test('同一张调拨单的收款差一点，另有金额相同、只是不能自动配或已经处理过、还没确认的：接在后面写；别的调拨单的配不了，不写', () => {
  const near = 'amount 流水 G1 是 HKD 700，与平盘单的买入 HKD 780 不同，差 80';
  const cases = [
    [got('G2', 780, { link: T1(), pending: true }), '；第②步还没确认资金性质的流水 G2 与它相同'],
    [got('G2', 80, { link: T1(), pending: true }), '；第②步还没确认资金性质的流水 G2（HKD 80），对着的网关单 T1 与它相同'],
    [got('G2', 780, { pending: true }), '；第②步还没确认资金性质的流水 G2 与它相同'],
    [got('G2', 780, { fee: 'bad' }), '；币种金额相同的有流水 G2，不能自动配：手续费认不出'],
    [got('G2', 780, { link: T1() }), '；币种金额相同的有流水 G2，第①步的全量表里以前已经处理过', [doneFlow('G2')]],
    [got('G2', 780, { link: link('T2'), pending: true }), ''],
    [got('G2', 780, { link: link('T2'), fee: 'bad' }), '']
  ];
  for (const [other, more, writeoffs = []] of cases) assert.equal(notesOf({ both: true, orders: [P1], writeoffs, flows: [PAID, got('G1', 700, { link: T1() }), other] })['P1 buy'], `${near}${more}`);
  // 金额相同、只是超出日期范围的，不用再写别的。
  const late = [PAID, got('G1', 780, { link: T1(), bill: '12-31' })];
  assert.match(notesOf({ both: true, orders: [P1], flows: late })['P1 buy'], /^date-range /);
  assert.equal(notesOf({ both: true, orders: [P1], flows: [...late, got('G2', 780, { fee: 'bad' })] })['P1 buy'], notesOf({ both: true, orders: [P1], flows: late })['P1 buy']);
  // 差的正好是手续费的也一样；以前的批次配走的写在哪个批次。
  const byFee = (...more) => notesOf({ both: true, orders: [P1], flows: [PAID, got('G1', 781, { fee: 0, link: T1() }), got('G3', 1, { fee: 1, link: T1(), pending: true }), ...more] })['P1 buy'];
  assert.match(byFee(got('G2', 780, { fee: 'bad' })), /^(amount|fee) .*；币种金额相同的有流水 G2，不能自动配：手续费认不出/);
  const batch = confirmMatching(run({ both: true, orders: [dealOf(9, ['USD', 9], BUY)], flows: [got('G2', 780)] }), '2026-12v1');
  assert.equal(notesOf({ both: true, orders: [P1], batches: [batch], flows: [PAID, got('G1', 700, { link: T1() }), got('G2', 780)] })['P1 buy'], `${near}；币种金额相同的有流水 G2，不能自动配：以前的批次已配`);
});

test('付款由调拨单配着、它的收款一行都没有：没有网关单、金额相同而不能自动配的也写出来；别的调拨单的不写', () => {
  const missing = 'none 调拨单 T1 的买入那边没有流水';
  const noteOf = (other, writeoffs = []) => notesOf({ both: true, orders: [P1], writeoffs, flows: [PAID, other] })['P1 buy'];
  assert.equal(noteOf(got('G9', 780, { fee: 'bad' })), `${missing}；币种金额相同的有流水 G9，不能自动配：手续费认不出`);
  assert.equal(noteOf(got('G9', 780), [doneFlow('G9')]), `${missing}；币种金额相同的有流水 G9，第①步的全量表里以前已经处理过`);
  assert.equal(noteOf(got('G9', 780, { link: link('T2'), fee: 'bad' })), missing);
  assert.equal(noteOf(got('G9', 780, { link: T1(), fee: 'bad' })), 'none 调拨单 T1 的买入那边是流水 G9，不能自动配：手续费认不出', '它自己的只写一遍');
});

test('共用流水的几张单：哪一张、合起来的平盘单第①步已经销账的，写已经销账，不写没有', () => {
  const [P2, both] = [dealOf(2, ['USD', 60], ['HKD', 468]), [T1(), link('T2', ['USD', 60], ['HKD', 468])]];
  const sold = (n) => writeoff({ no: `N${n}`, key: `P${n}`, hit: true });
  const why = (orders, writeoffs) => notesOf({ orders, writeoffs, flows: [spent('F1', 160, { link: both })] }).F1.split('要整组都配上：')[1];
  const [none, total] = ['T1 没有卖出 USD 100、买入 HKD 780 的平盘单', '；也没有合计卖出 USD 160、买入 HKD 1248 的平盘单'];
  assert.equal(why([P2], []), `${none}${total}`);
  assert.equal(why([P1, P2], [sold(1)]), `T1 币种金额相同的有平盘单 N1，第①步已经销账${total}`);
  assert.equal(why([dealOf(3, ['USD', 160], ['HKD', 1248])], [sold(3)]), `${none}；与合计相同的有平盘单 N3，第①步已经销账`);
  assert.equal(why([dealOf(5, ['USD', 100], ['HKD', 999]), dealOf(6, ['USD', 160], ['HKD', 999]), P2], [sold(5), sold(6)]), `${none}${total}`, '只有卖出相同的不算');
  // 两张单样样相同，平盘单有两张、已经销账一张：剩下的不够。
  const same = notesOf({ orders: [P1, order({ biz: 'P4', no: 'N4' })], writeoffs: [sold(4)], flows: [spent('F1', 200, { link: [T1(), link('T3')] })] });
  assert.equal(same.F1.split('要整组都配上：')[1], 'T1、T3 都是卖出 USD 100、买入 HKD 780，这样的平盘单不够 2 张，另有平盘单 N4，第①步已经销账；也没有合计卖出 USD 200、买入 HKD 1560 的平盘单');
});

test('只比得了一边的，平盘单留给了谁：另一边配给了它、这一边金额却不同的流水不点名；真的相同、只是超期的照样点名', () => {
  const kept = 'one-side 平盘单 N1 的币种金额相同，但只比得了一边，平盘单留给四个值都相同、还没有配上的';
  const G9 = got('G9', 780);
  const waiting = got('G5', 780, { link: link('T5'), pending: true });
  assert.equal(notesOf({ both: true, orders: [P1], flows: [PAID, got('G1', 700, { link: T1() }), waiting, G9] }).G9, `${kept}第②步待确认的流水 G5`);
  assert.equal(notesOf({ both: true, orders: [P1], flows: [PAID, got('G1', 780, { link: T1(), bill: '12-31' }), G9] }).G9, `${kept}流水 G1`);
  // 几张单共用的，看它在这张平盘单上的那一张是多少。
  const [A, B] = [T1(), link('B', ['USD', 60], ['HKD', 468])];
  const shared = notesOf({ both: true, orders: [P1], flows: [spent('F1', 100, { link: A, main: 'M1' }), got('G1', 1248, { link: [A, B] }), G9] });
  assert.equal(shared.G9, `${kept}网关单 T1（流水 G1 由几张单共用）`);
  // 它的付款以前配给了这张平盘单，收款后来更正成 775、与 B 合成一行：金额不同，平盘单不是留给它的。
  const [P2, F1] = [dealOf(2, ['USD', 60], ['HKD', 468]), (buy) => spent('F1', 100, { link: link('T1', SELL, ['HKD', buy]) })];
  const batches = [confirmMatching(run({ both: true, orders: [P1, P2], flows: [F1(780)] }), '2026-12v1')];
  const changed = notesOf({ both: true, orders: [P1, P2], batches, flows: [F1(775), got('G1', 1243, { link: [link('T1', SELL, ['HKD', 775]), B] }), waiting, G9] });
  assert.deepEqual([changed.pairs, changed.G9], [['P1 sell F1'], `${kept}第②步待确认的流水 G5`]);
});

test('待确认的一行四个值与平盘单相同，与它对着的几张网关单却对不上：配对没有留给它，不点名', () => {
  const flows = [spent('F1', 100), spent('F2', 100, { link: link('T2'), bill: '12-31' }), spent('F3', 100, { link: [link('T5', ['USD', 500], ['HKD', 400]), link('T6', ['USD', 300], ['HKD', 380])], pending: true })];
  assert.equal(notesOf({ both: true, orders: [P1], flows }).F1, 'one-side 平盘单 N1 的币种金额相同，但只比得了一边，平盘单留给四个值都相同、还没有配上的流水 F2');
});

test('一张调拨单的流水太多、没有取全：写「等」，不写个数；取全了写个数', () => {
  const many = (count, more = {}) => Array.from({ length: count }, (_value, index) => got(`G${String(index + 1).padStart(2, '0')}`, 10, { link: T1(), ...more }));
  const noteOf = (flows) => notesOf({ both: true, orders: [P1], flows: [PAID, ...flows] })['P1 buy'];
  const [head, tail] = ['none 调拨单 T1 的买入那边是流水 G01、G02、G03 等', '，不能自动配：与网关单对不上'];
  assert.equal(noteOf(many(8)), `${head} 8 个${tail}`);
  assert.equal(noteOf(many(9)), `${head}${tail}`);
  // 一行一行写的，没有取全也要说明。
  const pending = (count) => noteOf(many(count, { pending: true }));
  assert.equal(pending(8).includes('还有别的流水'), false);
  assert.match(pending(9), /流水 G08，第②步还没有确认资金性质；还有别的没有列出(；|$)/);
  // 几种原因合起来没有取全的：每一种写得下的都写全，不加「等」，最后说明还有别的。
  const mixed = noteOf([got('G00', 10, { link: T1(), fee: 'bad' }), ...many(8, { pending: true })]);
  assert.match(mixed, /^none 调拨单 T1 的买入那边是流水 G00，不能自动配：手续费认不出；流水 G01，第②步还没有确认资金性质；.+；还有别的没有列出(；|$)/);
  const paid = [spent('F0', 100, { fee: 'bad' }), ...Array.from({ length: 8 }, (_value, index) => spent(`F${index + 1}`, 100, { type: 'FX-buy' }))];
  assert.equal(notesOf({ orders: [P1], flows: paid })['P1 sell'], 'none 币种金额相同的有流水 F0，不能自动配：手续费认不出；流水 F1、F2、F3 等，不能自动配：FundType 与方向相反；还有别的没有列出');
  // 共用一行付款、按合计配给一张的：B 的收款到了，A 的有 9 行，也没有取全。
  const lacking = notesOf({ both: true, orders: [P1], flows: [spent('F1', 100, { link: [PART_A, PART_B] }), got('G0', 234, { link: PART_B }), ...many(9, { link: PART_A })] })['P1 buy'];
  assert.equal(lacking, 'none 网关单 A、B 共用流水，已经按合计配给平盘单 N1，买入那边 A 有流水 G01、G02、G03 等，不能自动配：与网关单对不上');
});

test('合并账单还没有配上的按整笔找：其中一行与平盘单相同不算；分在几个渠道、不能自动配的另看这个渠道里的几行；第①步处理过的照样逐行', () => {
  const part = (biz, amount, more = {}) => spent(biz, amount, { recon: 'R1', merged: true, ...more });
  const [P60, P40] = [dealOf(6, ['USD', 60], ['HKD', 468]), dealOf(4, ['USD', 40], ['HKD', 312])];
  const none = (amount, buy) => `none 没有卖出 USD ${amount}（买入 HKD ${buy}）的流水`;
  const notes = (flows, more = {}) => notesOf({ orders: [P60, P40, P1], flows, ...more });
  assert.deepEqual(pick(notes([part('B1', 60, { pending: true }), part('B2', 40, { pending: true })]), 'P6 sell', 'P4 sell', 'P1 sell'),
    [none(60, 468), none(40, 312), `${none(100, 780)}；第②步还没确认资金性质的流水 B1 等 2 行与它相同`]);
  assert.deepEqual(pick(notes([part('B1', 60, { type: 'FX-buy' }), part('B2', 40, { type: 'FX-buy' })]), 'P6 sell', 'P4 sell', 'P1 sell'),
    [none(60, 468), none(40, 312), 'none 币种金额相同的有流水 B1 等 2 行，不能自动配：FundType 与方向相反']);
  // 对着网关单的，另一边是整笔的，也不拿其中一行的金额来写。
  const linked = notesOf({ orders: [dealOf(6, ['USD', 60], BUY)], flows: [part('B1', 60, { link: T1(), pending: true }), part('B2', 40, { link: T1(), pending: true })] });
  assert.equal(linked['P6 sell'], none(60, 780));
  const several = notesOf({ orders: [dealOf(6, ['USD', 60], ['HKD', 900])], flows: [part('B1', 60, { link: [link('A', ['USD', 10], ['HKD', 400]), link('B', ['USD', 20], ['HKD', 500])], pending: true }), part('B2', 40, { pending: true })] });
  assert.equal(several['P6 sell'], none(60, 900));
  // 同一个渠道里有的待确认、有的不能自动配：待确认的那几行合起来也不算一笔。
  const mixed = notesOf({ orders: [P1], flows: [part('B1', 60, { pending: true }), part('B2', 40, { pending: true }), part('B3', 50, { partial: 1 })] });
  assert.equal(mixed['P1 sell'], none(100, 780));
  // 分在两个渠道：人工能单独处理这个渠道里的几行。
  const channels = ['FX-A', 'FX-B'].map((channel) => ({ ...SELL_ONLY[0], channel }));
  const inB = (n, amount, buy) => order({ biz: `P${n}`, no: `N${n}`, channel: 'FX-B', sell: ['USD', amount], buy: ['HKD', buy] });
  const three = [part('B1', 60, { partial: 1 }), part('B2', 40, { fx: 'FX-B', partial: 1 }), part('B3', 50, { fx: 'FX-B', partial: 1 })];
  const apart = notesOf({ channels, orders: [P60, inB(9, 90, 702), inB(4, 40, 312), inB(8, 150, 1170)], flows: three });
  const stuck = (name) => `none 币种金额相同的有流水 ${name}，不能自动配：同一笔凑不齐`;
  assert.deepEqual(pick(apart, 'P6 sell', 'P9 sell', 'P4 sell', 'P8 sell'), [stuck('B1'), stuck('B2 等 2 行'), none(40, 312), stuck('B2 等 3 行')]);
  // 这个渠道里另有一行待确认的，或全都待确认的，不另看：确认了也是整笔去配。
  const orders = [P60, inB(9, 90, 702), inB(4, 40, 312), inB(8, 150, 1170)];
  const half = notesOf({ channels, orders, flows: [three[0], three[1], part('B3', 50, { fx: 'FX-B', partial: 1, pending: true })] });
  assert.deepEqual(pick(half, 'P9 sell', 'P4 sell', 'P8 sell'), [none(90, 702), none(40, 312), stuck('B2 等 3 行')]);
  const asked = notesOf({ channels, orders, flows: [part('B1', 60, { partial: 1, pending: true }), part('B2', 40, { fx: 'FX-B', partial: 1, pending: true }), part('B3', 50, { fx: 'FX-B', partial: 1, pending: true })] });
  assert.deepEqual(pick(asked, 'P6 sell', 'P9 sell', 'P4 sell', 'P8 sell'), [none(60, 468), none(90, 702), none(40, 312), `${none(150, 1170)}；第②步还没确认资金性质的流水 B2 等 3 行与它相同`]);
  assert.equal(notes([part('B1', 60), part('B2', 40)], { writeoffs: ['B1', 'B2'].map(doneFlow) })['P6 sell'], 'none 币种金额相同的有流水 B1，第①步的全量表里以前已经处理过');
});

test('合并账单分在两个渠道、整笔与网关单不等：自己没有对着单的那个渠道，也写整笔对着的那张网关单', () => {
  const [T5, channels] = [link('T5', ['USD', 160], ['HKD', 1248]), ['FX-A', 'FX-B'].map((channel) => ({ ...SELL_ONLY[0], channel }))];
  const inB = order({ biz: 'P1', no: 'N1', channel: 'FX-B', sell: ['USD', 160], buy: ['HKD', 1248] });
  const part = (biz, amount, fx, more = {}) => spent(biz, amount, { fx, recon: 'R1', merged: true, partial: 1, ...more });
  const noteOf = (flows, orders = [inB]) => notesOf({ channels, orders, flows })['P1 sell'];
  const found = (text) => `none 币种金额相同的有${text}，不能自动配：同一笔凑不齐`;
  assert.equal(noteOf([part('B1', 20, 'FX-B'), part('B2', 150, 'FX-A', { link: T5 })]), found('网关单 T5，它的流水 B1'));
  assert.equal(noteOf([part('B1', 20, 'FX-B', { link: T5 }), part('B2', 150, 'FX-A', { link: T5 })]), found('网关单 T5，它的流水 B1'), '自己就对着的，只写一遍');
  assert.equal(noteOf([part('B1', 20, 'FX-B'), part('B2', 140, 'FX-A', { fee: 2, link: T5 })]), found('网关单 T5，它的流水 B1'), '只有发生额相等的也一样');
  assert.equal(noteOf([part('B1', 20, 'FX-B'), part('B2', 140, 'FX-A', { link: T5 })]), found('流水 B1 等 2 行'), '整笔就等于它的，写整笔');
});

test('几张网关单有的没有另一边的金额：平盘单那头写分不出是哪张，不写差在另一边', () => {
  const inbound = (no, sell) => gateway(no, sell, BUY, 'inbound');
  const noteOf = (...gates) => notesOf({ both: true, orders: [dealOf(1, ['USD', 95], BUY)], flows: [got('G1', 780, { link: gates })] })['P1 buy'];
  assert.equal(noteOf(inbound('I1', null), inbound('I2', SELL)), 'gateway-ambiguous 流水 G1 的买入相同，但它对着几张网关单，有的没有卖出的金额，分不出是哪张');
  assert.equal(noteOf(inbound('I1', ['USD', 90]), inbound('I2', SELL)), 'amount 流水 G1 的买入相同，但它对着的卖出是 USD 90 或 USD 100');
});

test('对着三张网关单，两张的另一边不同、还有一张没有金额：也写分不出是哪张，不写成金额不同；流水那头写明还有没有金额的', () => {
  const paid = (no, buy) => gateway(no, SELL, ['HKD', buy], 'outbound');
  const run3 = (...buys) => pick(notesOf({ orders: [dealOf(1, SELL, ['HKD', 999])], flows: [spent('F1', 100, { link: buys.map((buy, index) => paid(`E${index + 1}`, buy)) })] }), 'P1 sell', 'F1');
  assert.deepEqual(run3(780, 790, null), ['gateway-ambiguous 流水 F1 的卖出相同，但它对着几张网关单，有的没有买入的金额，分不出是哪张', 'gateway-ambiguous 有 2 种另一边的金额，还有的没有金额，分不出是哪张网关单']);
  assert.deepEqual(run3(780, 790, 795), ['amount 流水 F1 的卖出相同，但它对着的买入是 HKD 780 或 HKD 790 或 HKD 795', 'gateway-ambiguous 有 3 种另一边的金额，分不出是哪张网关单']);
});

test('字段规则把两行流水指到同一张平盘单，有一行的网关单没有写全另一边的金额：照样跑得完，两行各写原因', () => {
  const partial = (biz, ...buys) => spent(biz, 100, { CustomerRef: 'N1', link: buys.map((buy, index) => gateway(`${biz}-E${index + 1}`, SELL, ['HKD', buy], 'outbound')) });
  const near = spent('F2', 101, { CustomerRef: 'N1', link: gateway('E9', ['USD', 101], ['HKD', 999], 'outbound') });
  const run2 = (...flows) => notesOf({ config: ruleConfig('CustomerRef', '等于', '业务订单号'), orders: [dealOf(1, SELL, ['HKD', 999])], flows });
  for (const flows of [[partial('F1', 780, null), near], [partial('F1', 780, null), partial('F2', 780, null)], [partial('F1', 780, 790, null), near]]) {
    const notes = run2(...flows);
    assert.deepEqual(notes.pairs, []);
    assert.match(notes['P1 sell'], /^rule-failed 字段规则第 1 组有流水 F1、F2 指到它：流水 F1 的卖出相同，但它对着几张网关单，有的没有买入的金额，分不出是哪张$/);
    for (const biz of ['F1', 'F2']) assert.match(notes[biz], /^rule-failed /);
  }
});

test('差额是不是手续费，只看这一边、同币种的手续费：另一边的手续费数字碰巧相等不算', () => {
  // 付款 USD 90 加手续费 USD 10；收款 HKD 770，差 HKD 10。
  const notes = (...received) => notesOf({ both: true, orders: [P1], flows: [spent('F1', 90, { fee: 10, link: T1() }), ...received] });
  assert.deepEqual(pick(notes(got('G1', 770, { link: T1() })), 'pairs', 'P1 buy', 'G1'), [['P1 sell F1'], 'amount 流水 G1 是 HKD 770，与平盘单的买入 HKD 780 不同，差 10', 'amount 另一边配给了平盘单 N1。平盘单 N1 的买入是 HKD 780，与流水 HKD 770 不同，差 10']);
  // 自己这一边带着手续费的照样写。
  assert.match(notes(got('G1', 780, { fee: -10, link: T1() }))['P1 buy'], /^fee 流水 G1 是 HKD 770，与平盘单的买入 HKD 780 不同，差 10，正好是手续费/);
});

test('一行流水对着两张数字相同、币种不同的网关单，配走以后：另一张的平盘单写配给了谁，不写没有流水', () => {
  const two = [gateway('E1', SELL, ['HKD', 780], 'outbound'), gateway('E2', SELL, ['THB', 780], 'outbound')];
  const notes = notesOf({ orders: [order({ biz: 'P1', no: 'N1', main: 'M1' }), dealOf(2, SELL, ['THB', 780])], flows: [spent('F1', 100, { main: 'M1', link: two })] });
  assert.deepEqual(pick(notes, 'pairs', 'P2 sell'), [['P1 sell F1'], 'taken 流水 F1 的币种金额相同，但它配给了平盘单 N1']);
});

test('平盘单只差在币种，另有币种金额相同、第①步已经销账的：两张都写', () => {
  const flows = [spent('F1', 100, { link: gateway('E1', SELL, ['HKD', null], 'outbound') })];
  const [P2, writeoffs] = [dealOf(2, SELL, BUY), [writeoff({ no: 'N2', key: 'P2', hit: true })]];
  const sold = '币种金额相同的有平盘单 N2，第①步已经销账';
  assert.equal(notesOf({ orders: [dealOf(1, SELL, ['THB', 500]), P2], writeoffs, flows }).F1, `amount 平盘单 N1 的卖出相同，但买入的币种不同：平盘单是 THB，网关单上是 HKD；${sold}`);
  assert.equal(notesOf({ orders: [P2], writeoffs, flows }).F1, `none ${sold}`);
});

test('只比得了一边、候选只有一张的：写它还有别的流水也对得上，不写几张各不相同', () => {
  const flows = [spent('F1', 100, { link: gateway('E1', SELL, ['HKD', null], 'outbound') }), spent('F2', 100)];
  const notes = notesOf({ orders: [dealOf(1, SELL, ['THB', 340]), dealOf(2, SELL, ['HKD', 700]), dealOf(3, SELL, ['THB', 340])], flows });
  const only = 'one-side 没有网关单能给出另一边的金额，只比得了卖出；';
  assert.deepEqual(pick(notes, 'F1', 'F2'), [`${only}平盘单 N2 还有别的流水也对得上，分不出该配给哪一笔`, `${only}平盘单 N1、平盘单 N2、平盘单 N3 的另一边各不相同，流水又不够每张都配上`]);
  // F1 在日期范围内的是 N1、N2，买入都是 780；F2 还够得着买入不同的 N3。两头都一样写。
  const dated = (n, buy, settle) => order({ biz: `P${n}`, no: `N${n}`, buy: ['HKD', buy], settle });
  const same = notesOf({ orders: [dated(1, 780, '12-15'), dated(2, 780, '12-15'), dated(3, 790, '12-19')], flows: [spent('F1', 100, { bill: '12-04' }), spent('F2', 100, { bill: '12-06' })] });
  const alike = 'one-side 流水 F1 的币种金额相同，但只比得了一边，还有别的流水也对得上，分不出该配给哪一笔';
  assert.deepEqual(pick(same, 'pairs', 'F1', 'F2', 'P1 sell', 'P2 sell'), [[], `${only}平盘单 N1、平盘单 N2 还有别的流水也对得上，分不出该配给哪一笔`, `${only}平盘单 N1、平盘单 N2、平盘单 N3 的另一边各不相同，流水又不够每张都配上`, alike, alike]);
});

test('平盘单的另一边由调拨单配着：别的调拨单的流水配不了它，待确认的也不写；没有网关单、只是没有配上的接着写', () => {
  // 付款由 T1 配着。G9 是 T2 的收款，金额正好相同，第②步还没有确认。
  const noteOf = (...received) => notesOf({ both: true, orders: [P1], flows: [PAID, ...received] })['P1 buy'];
  const waiting = (gates, more = {}) => got('G9', 780, { ...(gates && { link: gates }), pending: true, ...more });
  const none = 'none 调拨单 T1 的买入那边没有流水';
  assert.deepEqual([noteOf(waiting(link('T2'))), noteOf(waiting(null)), noteOf(waiting([T1(), link('T2')]))], [none, `${none}；第②步还没确认资金性质的流水 G9 与它相同`, 'none 调拨单 T1 的买入那边是流水 G9，第②步还没有确认资金性质']);
  // T1 自己的收款少 80：原因照它写；没有网关单的 G8 金额相同，只是超期，或分不出给哪一张，接在后面。
  const [short, late] = [got('G1', 700, { link: T1() }), got('G8', 780, { bill: '11-01' })];
  const differ = 'amount 流水 G1 是 HKD 700，与平盘单的买入 HKD 780 不同，差 80';
  assert.equal(noteOf(short, late), `${differ}；流水 G8 的币种金额相同，早 39 天，超出日期范围`);
  assert.equal(notesOf({ both: true, orders: [P1, dealOf(2, ['USD', 200], BUY)], flows: [PAID, short, got('G8', 780)] })['P1 buy'], `${differ}；流水 G8 的币种金额相同，但只比得了一边，候选的几张平盘单另一边各不相同，分不出是哪张`);
  assert.equal(noteOf(short, got('G8', 780, { bill: '11-01', link: gateway('I9', null, BUY, 'inbound') })), differ, '别的网关单的不写');
});

test('一种情况的流水没有取全，别的几种取全了的不写「等」', () => {
  const bad = (count) => Array.from({ length: count }, (_value, index) => spent(`F${String(index + 1).padStart(2, '0')}`, 100, { fee: 'bad' }));
  const noteOf = (count) => notesOf({ orders: [P1], writeoffs: [doneFlow('Y1')], flows: [...bad(count), spent('Y1', 100)] })['P1 sell'];
  const [head, tail] = ['none 币种金额相同的有流水 F01、F02、F03 等', '，不能自动配：手续费认不出；流水 Y1，第①步的全量表里以前已经处理过'];
  assert.equal(noteOf(9), `${head}${tail}`);
  assert.equal(noteOf(8), `${head} 8 个${tail}`);
  const done = Array.from({ length: 9 }, (_value, index) => `Y${index + 1}`);
  assert.equal(notesOf({ orders: [P1], writeoffs: done.map(doneFlow), flows: [...bad(1), ...done.map((biz) => spent(biz, 100))] })['P1 sell'],
    'none 币种金额相同的有流水 F01，不能自动配：手续费认不出；流水 Y1、Y2、Y3 等，第①步的全量表里以前已经处理过', '没有取全的排在后面也一样');
});

test('以前的批次配走的合并账单，日期合不合适看整笔的各行，不只看点名的那一行', () => {
  // 两行差 10 天，这次的平盘单只在其中一行的范围内；整笔带手续费、与网关单差一点，只能按整笔查到。
  for (const [one, two] of [['12-10', '12-20'], ['12-20', '12-10']]) {
    const flows = [spent('F1', 60, { fee: 1, link: T1(), recon: 'R1', merged: true, bill: one }), spent('F2', 40, { link: T1(), recon: 'R1', merged: true, bill: two })];
    const deal = (biz, no, settle) => order({ biz, no, sell: ['USD', 101], settle });
    const batch = confirmMatching(run({ both: true, orders: [deal('PA', 'NA', '12-15')], flows }), '2026-12v1');
    assert.equal(notesOf({ both: true, orders: [deal('P9', 'N9', '12-01')], flows, batches: [batch] })['P9 sell'], 'none 币种金额相同的有流水 F1 等 2 行，不能自动配：以前的批次已配', `${one} ${two}`);
  }
});

test('平盘单的另一边由调拨单配着：这张调拨单自己的收款是什么情况写在最前面，没有网关单的接在后面，别的网关单的不写', () => {
  const late = got('G8', 780, { bill: '11-01' });
  const [tail, held] = ['；流水 G8 的币种金额相同，早 39 天，超出日期范围', 'none 调拨单 T1 的买入那边是流水 G1，'];
  const other = got('G9', 780, { link: link('T2'), fee: 'bad' });
  const cases = [
    [[got('G1', 780, { link: T1(), fee: 'bad' })], `${held}不能自动配：手续费认不出`],
    [[got('G1', 780, { link: T1(), pending: true })], `${held}第②步还没有确认资金性质`],
    [[got('G1', 700, { link: T1(), fee: 'bad' })], `${held}不能自动配：手续费认不出`],
    [[], 'none 调拨单 T1 的买入那边没有流水']
  ];
  for (const [own, note] of cases) for (const [more, added] of [[[], ''], [[late], tail], [[other], ''], [[other, late], tail]]) assert.equal(noteOn('P1 buy', { both: true, orders: [P1], flows: [PAID, ...own, ...more] }), `${note}${added}`);
  // T2 的两边都配给了另一张平盘单，也与这一张无关。
  const elsewhere = noteOn('P1 buy', { both: true, orders: [P1, order({ biz: 'P2', no: 'N2' })], flows: [PAID, spent('F2', 100, { link: link('T2') }), got('G2', 780, { link: link('T2') })] });
  assert.equal(elsewhere, 'none 调拨单 T1 的买入那边没有流水');
});

test('几张网关单有的没有写另一边：字段规则指到的那张也写分不出是哪张；同一张平盘单另有金额不同的流水时，先写这一行', () => {
  const [A, B, C] = [['A', 700], ['B', 710], ['C', null]].map(([no, amount]) => gateway(no, SELL, ['HKD', amount], 'outbound'));
  const torn = '对着几张网关单，有的没有买入的金额，分不出是哪张';
  const ruled = notesOf({ config: BY_REF, orders: [P1], flows: [spent('F1', 100, { link: [A, B, C], CustomerRef: 'N1' })] });
  assert.deepEqual(pick(ruled, 'F1', 'P1 sell'), [`rule-failed 字段规则第 1 组指到平盘单 N1：平盘单 N1 的卖出相同，但这笔流水${torn}`, `rule-failed 字段规则第 1 组有流水 F1 指到它：流水 F1 的卖出相同，但它${torn}`]);
  // 这一边的金额就不同的，写差多少。
  const apart = notesOf({ config: BY_REF, orders: [dealOf(1, ['USD', 101], BUY)], flows: [spent('F1', 100, { link: [A, B, C], CustomerRef: 'N1' })] });
  assert.equal(apart.F1, 'rule-failed 字段规则第 1 组指到平盘单 N1：平盘单 N1 的卖出是 USD 101，与流水 USD 100 不同，差 1');
  // 金额差 1 的、另一边差得更少的，都排在后面。
  for (const other of [spent('F0', 101, { link: link('T9', ['USD', 101], BUY) }), spent('F0', 100, { link: link('T9', SELL, ['HKD', 779]) })]) {
    assert.match(noteOn('P1 sell', { orders: [P1], flows: [spent('F1', 100, { link: [A, B, C] }), other] }), new RegExp(`^gateway-ambiguous 流水 F1 的卖出相同，但它${torn}`));
  }
  const unsure = `gateway-ambiguous 流水 F1 的卖出相同，但它${torn}`;
  assert.equal(noteOn('P1 sell', { orders: [P1], flows: [spent('F1', 100, { link: [A, B, C] }), spent('F0', 101, { link: link('T9', ['USD', 101], BUY) })] }), `${unsure}；最接近的是流水 F0：卖出 USD 101，与 USD 100 差 1`);
  // 有四个值都相同、等着确认的，就不写差在哪里。
  assert.equal(noteOn('P1 sell', { orders: [P1], flows: [spent('F1', 100, { link: [A, B, C] }), spent('F9', 100, { link: link('T9'), pending: true })] }), 'none 第②步还没确认资金性质的流水 F9 与它相同');
});

test('只比得了一边、候选超过 5 张的：另一边各不相同才这样写，都相同的不写', () => {
  const orders = (count, last = BUY) => [...Array.from({ length: count }, (_value, index) => order({ biz: `P${index + 1}`, no: `N${index + 1}`, buy: index + 1 === count ? last : BUY, settle: '12-15' })), order({ biz: 'P9', no: 'N9', buy: ['HKD', 999], settle: '12-19' })];
  const flows = [spent('F1', 100, { bill: '12-04' }), spent('F2', 100, { bill: '12-06' })];
  for (const [count, last, mixed] of [[5, BUY, false], [6, BUY, false], [7, BUY, false], [6, ['HKD', 781], true]]) {
    const notes = notesOf({ orders: orders(count, last), flows });
    for (const name of ['F1', 'P1 sell']) assert.equal(/另一边各不相同/.test(notes[name]), mixed, `${count} 张，${name}：${notes[name]}`);
  }
});

test('没有列出来的到底有没有：同一行流水记了几条的、别的调拨单的，不算没有列出；真没有取全的一定写', () => {
  const kinds = new Set();
  const noteOf = (flows, own = 'P1 sell') => { const result = run({ both: own === 'P1 buy', orders: [P1], flows }); assert.deepEqual(checkNotes(result, kinds), [], own); return readNotes(result)[own]; };
  const bad = (count, more) => Array.from({ length: count }, (_value, index) => spent(`F${index + 1}`, 100, { link: link(`T${index + 1}`), ...more(index) }));
  // 六行都列得出：流水自己的金额、网关单的金额各记一条，不算没有取全。
  assert.equal(noteOf(bad(6, (index) => (index < 3 ? { fee: 'bad' } : { type: 'FX-buy' }))), 'none 币种金额相同的有流水 F1、F2、F3，不能自动配：手续费认不出；流水 F4、F5、F6，不能自动配：FundType 与方向相反');
  // 自己的只有一行，别的调拨单的有 8 行：不写还有别的。
  const [near, head] = [got('G1', 700, { link: T1() }), 'amount 流水 G1 是 HKD 700，与平盘单的买入 HKD 780 不同，差 80'];
  const others = (count, more) => Array.from({ length: count }, (_value, index) => got(`A${index}`, 780, { link: link(`U${index}`), ...more }));
  assert.equal(noteOf([PAID, near, got('G2', 780, { link: T1(), type: 'FX-sell' }), ...others(8, { type: 'FX-sell' })], 'P1 buy'), `${head}；币种金额相同的有流水 G2，不能自动配：FundType 与方向相反`);
  assert.equal(noteOf([PAID, near, got('G2', 780, { link: T1(), pending: true }), ...others(8, { pending: true })], 'P1 buy'), `${head}；第②步还没确认资金性质的流水 G2 与它相同`);
  assert.equal(noteOf([PAID, near, ...others(9, { type: 'FX-sell' })], 'P1 buy'), head);
  // 待确认的：自己就相同的，与只是网关单相同的，各写各的个数；没有取全的写「等」，写得下的最后说还有别的。
  const waiting = (own, linked) => noteOf([...Array.from({ length: own }, (_value, index) => spent(`E${index + 1}`, 100, { link: link(`S${index + 1}`), pending: true })), ...Array.from({ length: linked }, (_value, index) => spent(`F${index + 1}`, 30, { link: link(`T${index + 1}`), pending: true }))]);
  const [start, pending] = ['none 没有卖出 USD 100（买入 HKD 780）的流水；', '第②步还没确认资金性质的流水 '];
  const three = (tail) => `F1（USD 30）、F2（USD 30）、F3（USD 30）${tail && ` ${tail}`}，对着的网关单 T1、T2、T3 ${tail}与它相同`;
  assert.equal(waiting(1, 3), `${start}${pending}E1 与它相同；${pending}${three('')}`);
  assert.equal(waiting(1, 7), `${start}${pending}E1 与它相同；${pending}${three('等 7 个')}`);
  assert.equal(waiting(1, 9), `${start}${pending}E1 与它相同；${pending}${three('等')}`);
  assert.equal(waiting(6, 4), `${start}${pending}E1、E2、E3 等与它相同；${pending}F1（USD 30）、F2（USD 30），对着的网关单 T1、T2 与它相同；还有别的没有列出`);
  // 一行流水对着很多张网关单的，只算一行，后面的不会漏；真的太多、取不完的，写明还有别的。
  const crowded = [spent('F1', 30, { link: Array.from({ length: 9 }, (_value, index) => link(`T${index + 1}`)), pending: true }), spent('F2', 30, { link: link('U1'), pending: true })];
  assert.match(noteOf(crowded), /流水 F1（USD 30）、F2（USD 30），对着的网关单 .* 与它相同$/);
  assert.match(noteOf([PAID, near, got('A', 780, { link: T1(), pending: true }), ...others(205, { pending: true })], 'P1 buy'), /；第②步还没确认资金性质的流水 A 与它相同；还有别的没有列出$/);
  // 不能自动配的，几种原因合起来没有取全。
  assert.equal(noteOf(bad(10, (index) => (index < 1 ? { fee: 'bad' } : { type: 'FX-buy' }))), 'none 币种金额相同的有流水 F1，不能自动配：手续费认不出；流水 F10、F2、F3 等，不能自动配：FundType 与方向相反；还有别的没有列出');
  // 没有取全的只有一种：另一种取全了，照样写个数。
  const five = Array.from({ length: 5 }, (_value, index) => `E${index + 1}`);
  const both = run({ orders: [P1], flows: [...bad(12, () => ({ fee: 'bad' })), ...five.map((biz) => spent(biz, 100))], writeoffs: five.map((key, index) => writeoff({ no: `W${index}`, key, hit: true, 订单类型: '渠道账单' })) });
  assert.deepEqual([checkNotes(both, kinds), readNotes(both)['P1 sell']], [[], 'none 币种金额相同的有流水 F1、F10、F11 等，不能自动配：手续费认不出；流水 E1、E2、E3 等 5 个，第①步已经销账']);
  assert.deepEqual(['币种金额相同：还有别的', '待确认的：还有别的', '另一边由调拨单配着'].filter((kind) => !kinds.has(kind)), [], '核对脚本都核到了');
});
