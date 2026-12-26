'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const BASE = '../../../../src/backend/position-recon/data-matching';
const { normalizeConfig, defaultProfile } = require(`${BASE}/config`);
const { dayNumber, createGaps, combineGaps, better, roundsOf, usedDates } = require(`${BASE}/dates`);

const OFF = { enabled: false };
const profileOf = (values) => normalizeConfig({ general: values }).general;
// 只改卖出这一边的日期行，其余用默认值。
const sellGaps = (sell, direction = 'late') => createGaps(profileOf({ direction, dates: { sell } }));
const line = (relation, lateDays = null, earlyDays = null, orderDate = 'settle') => ({ enabled: true, orderDate, relation, lateDays, earlyDays });

// 平盘单的六个日期相隔很远：比错了日期，差出来的天数对不上。
const DAY = dayNumber('2026-06-15');
const ORDER = Object.freeze({ settle: DAY, bill: DAY + 1000, trade: DAY + 2000, create: DAY + 3000, sellValue: DAY + 4000, buyValue: DAY + 5000 });
const NO_DATES = Object.freeze({ settle: null, bill: null, trade: null, create: null, sellValue: null, buyValue: null });
// 流水的 BillDate 比交割日期晚 bill 天、ValueDate 比账单日期晚 value 天；null 是认不出。
const flow = (bill, value = null) => ({ bill: bill === null ? null : ORDER.settle + bill, value: value === null ? null : ORDER.bill + value });
const exact = (gap) => ({ exact: true, gap });
const fuzzy = (gap) => ({ exact: false, gap });

test('日序号：自 1970-01-01 起的天数，跨年、闰日照日历算；空、认不出的为 null，不受时区影响', () => {
  assert.deepEqual(['1970-01-01', '1970-01-02', '1969-12-31'].map(dayNumber), [0, 1, -1]);
  assert.equal(dayNumber('2027-01-01') - dayNumber('2026-12-31'), 1);
  assert.equal(dayNumber('2028-03-01') - dayNumber('2028-02-28'), 2);
  assert.equal(dayNumber('2027-03-01') - dayNumber('2027-02-28'), 1);
  for (const value of ['', null, undefined, '/', '2026-02-29', '2100-02-29', '2026-13-01', '12/01/2026', '46357']) assert.equal(dayNumber(value), null, String(value));
  assert.equal(dayNumber('2026-12-01 23:59:59'), dayNumber('2026-12-01'), '带时间的取所写的那一天，与单元格取日期同一套认法');
  const zone = process.env.TZ;
  try {
    // 2026-03-08 美国改夏令时，这一天只有 23 小时。
    for (const name of ['America/Los_Angeles', 'Asia/Singapore', 'UTC']) {
      process.env.TZ = name;
      assert.deepEqual(['2026-03-07', '2026-03-08', '2026-03-09', '2026-11-01', '2026-11-02'].map(dayNumber), [20519, 20520, 20521, 20758, 20759], name);
    }
  } finally {
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
  }
});

test('默认设置：BillDate 等于交割日期为精准；前后各 14 天以内为模糊，第 15 天不算', () => {
  const { rowGap } = createGaps(defaultProfile());
  for (const side of ['sell', 'buy']) {
    const read = (bill, value) => rowGap(side, flow(bill, value), ORDER);
    assert.deepEqual(read(0), exact(0));
    for (const gap of [1, 7, 8, 14, -1, -14]) assert.deepEqual(read(gap), fuzzy(gap));
    for (const gap of [15, -15]) assert.equal(read(gap), null);
    // ValueDate 对账单日期只算模糊，同一天也不是精准。
    for (const gap of [0, 14, -14]) assert.deepEqual(read(null, gap), fuzzy(gap));
    for (const gap of [15, -15]) assert.equal(read(null, gap), null);
    // 有一行精准就是精准，不看另一行差几天。
    assert.deepEqual(read(0, 40), exact(0));
    assert.deepEqual(read(40, 3), fuzzy(3), '一行超出，另一行在范围内');
  }
  const bySettle = (billDate, settleDate) => rowGap('sell', { bill: dayNumber(billDate), value: null }, { ...NO_DATES, settle: dayNumber(settleDate) });
  assert.deepEqual(bySettle('2027-01-14', '2026-12-31'), fuzzy(14), '跨年');
  assert.equal(bySettle('2027-01-15', '2026-12-31'), null);
  assert.deepEqual(bySettle('2028-03-14', '2028-02-29'), fuzzy(14), '闰日');
  assert.equal(bySettle('2028-03-14', '2028-02-28'), null);
  assert.deepEqual(bySettle('2027-03-14', '2027-02-28'), fuzzy(14));
});

test('两行都满足时：先取优先方向的（同一天两边都算），再取差得少的，一样多取晚的', () => {
  const read = (direction, bill, value) => sellGaps({ exact: { bill: OFF } }, direction).rowGap('sell', flow(bill, value), ORDER).gap;
  for (const [bill, value, late, early, either] of [[-1, 10, 10, -1, -1], [10, -1, 10, -1, -1], [9, 2, 2, 2, 2], [-9, -2, -2, -2, -2], [0, 5, 0, 0, 0], [0, -5, 0, 0, 0], [5, 0, 0, 0, 0], [3, -3, 3, -3, 3], [-3, 3, 3, -3, 3]]) {
    assert.deepEqual([read('late', bill, value), read('early', bill, value), read('either', bill, value)], [late, early, either], `${bill}、${value}`);
  }
  // 精准的两行之间同样这样取；精准满足了就不看模糊的，哪怕模糊的差得更少。
  const both = sellGaps({ exact: { bill: line('either', 5, 5), value: line('either', 5, 5, 'bill') } });
  assert.deepEqual(both.rowGap('sell', flow(-1, 4), ORDER), exact(4));
  assert.deepEqual(sellGaps({ exact: { bill: line('late', 5) } }).rowGap('sell', flow(4, 0), ORDER), exact(4));
});

test('先后关系：同一天、晚于等于、早于等于、前后都可以，天数含上限；精准、模糊各按自己的行', () => {
  const inRange = (setting, level) => {
    const other = level === 'exact' ? 'fuzzy' : 'exact';
    const { rowGap } = sellGaps({ [level]: { bill: setting, value: OFF }, [other]: { bill: OFF, value: OFF } });
    return [-3, -2, -1, 0, 1, 2, 3].filter((gap) => {
      const found = rowGap('sell', flow(gap, 0), ORDER);
      if (found) assert.deepEqual(found, { exact: level === 'exact', gap });
      return found !== null;
    });
  };
  for (const level of ['exact', 'fuzzy']) {
    assert.deepEqual(inRange(line('same'), level), [0]);
    assert.deepEqual(inRange(line('late', 2), level), [0, 1, 2]);
    assert.deepEqual(inRange(line('early', null, 2), level), [-2, -1, 0]);
    assert.deepEqual(inRange(line('either', 2, 1), level), [-1, 0, 1, 2]);
    assert.deepEqual(inRange(line('either', 0, 0), level), [0]);
  }
});

test('与平盘单的哪个日期比：五种都取对应的列，Valuedate 取这一边的；卖出、买入各用各的设置', () => {
  const only = (key, orderDate) => ({ exact: { bill: OFF, value: OFF }, fuzzy: { bill: OFF, value: OFF, [key]: line('either', 9, 9, orderDate) } });
  for (const key of ['bill', 'value']) {
    for (const [orderDate, sell, buy] of [['settle', 'settle', 'settle'], ['bill', 'bill', 'bill'], ['trade', 'trade', 'trade'], ['create', 'create', 'create'], ['value', 'sellValue', 'buyValue']]) {
      const { rowGap } = createGaps(profileOf({ dates: { sell: only(key, orderDate), buy: only(key, orderDate) } }));
      assert.deepEqual(rowGap('sell', { bill: null, value: null, [key]: ORDER[sell] + 6 }, ORDER), fuzzy(6), `卖出 ${key} 对 ${orderDate}`);
      assert.deepEqual(rowGap('buy', { bill: null, value: null, [key]: ORDER[buy] - 6 }, ORDER), fuzzy(-6), `买入 ${key} 对 ${orderDate}`);
    }
  }
  const { rowGap } = createGaps(profileOf({ dates: { sell: { fuzzy: { bill: line('late', 2) } }, buy: { fuzzy: { bill: line('late', 30) } } } }));
  assert.equal(rowGap('sell', flow(20), ORDER), null);
  assert.deepEqual(rowGap('buy', flow(20), ORDER), fuzzy(20));
});

test('认不出的日期：那一行不算，另一行照常；都认不出就没有结果，不当成 1970-01-01', () => {
  const { rowGap, ruleGap, freeGap } = createGaps(defaultProfile());
  assert.deepEqual(rowGap('sell', { bill: null, value: ORDER.bill + 2 }, { ...ORDER, settle: null }), fuzzy(2));
  assert.equal(rowGap('sell', flow(3, null), { ...ORDER, settle: null }), null);
  for (const [row, order] of [[{ bill: null, value: null }, { ...NO_DATES, settle: 3, bill: 0 }], [{ bill: 3, value: 0 }, NO_DATES], [{ bill: 3, value: null }, { ...NO_DATES, bill: 3 }]]) {
    assert.equal(rowGap('sell', row, order), null);
    assert.equal(ruleGap('sell', row, order, { lateDays: 14, earlyDays: 14 }), null);
    assert.deepEqual(freeGap('sell', row, order), fuzzy(null));
  }
  assert.deepEqual(rowGap('sell', { bill: 0, value: null }, { ...NO_DATES, settle: 0 }), exact(0), '1970-01-01 当天是 0，不是认不出');
});

test('按字段规则：只受规则自己的天数限制，不看各行的先后关系与天数；精准还是模糊看精准行', () => {
  const { ruleGap } = createGaps(defaultProfile());
  const read = (bill, value, lateDays, earlyDays) => ruleGap('sell', flow(bill, value), ORDER, { lateDays, earlyDays });
  assert.deepEqual(read(0, null, 0, 0), exact(0));
  assert.deepEqual(read(3, null, 3, 0), fuzzy(3));
  assert.equal(read(4, null, 3, 0), null);
  assert.equal(read(-1, null, 3, 0), null);
  assert.deepEqual(read(40, null, 40, 0), fuzzy(40), '规则放得比模糊行宽');
  // 优先方向的那一行超出了规则的天数，取另一行的。
  assert.deepEqual(read(10, -2, 14, 14), fuzzy(10));
  assert.deepEqual(read(10, -2, 5, 5), fuzzy(-2));

  const strict = sellGaps({ exact: { bill: line('late', 5) }, fuzzy: { bill: line('same'), value: OFF } });
  assert.deepEqual(strict.ruleGap('sell', flow(4), ORDER, { lateDays: 4, earlyDays: 0 }), exact(4));
  assert.equal(strict.ruleGap('sell', flow(4), ORDER, { lateDays: 3, earlyDays: 0 }), null, '满足精准，但超出规则的天数');
  assert.deepEqual(strict.ruleGap('sell', flow(6), ORDER, { lateDays: 14, earlyDays: 0 }), fuzzy(6), '模糊行写的是同一天，规则不看它');
  assert.equal(strict.ruleGap('sell', flow(null, 0), ORDER, { lateDays: 14, earlyDays: 14 }), null, '停用的行不看');
  // 模糊的都停用：用精准行的日期算。
  const exactOnly = sellGaps({ fuzzy: { bill: OFF, value: OFF } });
  assert.deepEqual(exactOnly.ruleGap('sell', flow(10, 0), ORDER, { lateDays: 14, earlyDays: 14 }), fuzzy(10));
  assert.deepEqual(exactOnly.ruleGap('sell', flow(0, 9), ORDER, { lateDays: 14, earlyDays: 14 }), exact(0));
  assert.equal(exactOnly.rowGap('sell', flow(10, 0), ORDER), null, '按日期配时只配精准的');
});

test('不限天数：差多远都给出差几天；启用的日期全都认不出时 gap 为 null', () => {
  const { freeGap } = createGaps(defaultProfile());
  assert.deepEqual(freeGap('sell', flow(0, 500), ORDER), exact(0));
  assert.deepEqual(freeGap('sell', flow(500), ORDER), fuzzy(500));
  assert.deepEqual(freeGap('sell', flow(-500, 600), ORDER), fuzzy(600), '先取优先方向的');
  assert.deepEqual(freeGap('sell', flow(null, null), ORDER), fuzzy(null));
  // 模糊只看 ValueDate 而它认不出：精准行的 BillDate 还认得出，仍能说出是不是精准、差几天。
  const valueOnly = sellGaps({ fuzzy: { bill: OFF } });
  assert.deepEqual(valueOnly.freeGap('sell', flow(0, null), ORDER), exact(0));
  assert.deepEqual(valueOnly.freeGap('sell', flow(3, null), ORDER), fuzzy(3));
  assert.deepEqual(valueOnly.freeGap('sell', flow(3, 20), ORDER), fuzzy(20));
});

test('按字段规则：启用的模糊日期认不出就没有结果，不改用精准行的日期；写说明用的天数也只看它', () => {
  const RULE = { lateDays: 14, earlyDays: 14 };
  const valueOnly = sellGaps({ fuzzy: { bill: OFF } });
  assert.equal(valueOnly.ruleGap('sell', flow(0, null), ORDER, RULE), null, '精准行的 BillDate 正好是交割日期，也不算');
  assert.equal(valueOnly.ruleGap('sell', flow(3, null), ORDER, RULE), null);
  assert.equal(valueOnly.ruleGap('sell', flow(0, 15), ORDER, RULE), null, '照 ValueDate 限天数');
  assert.deepEqual(valueOnly.ruleGap('sell', flow(0, 14), ORDER, RULE), exact(14));
  assert.deepEqual([flow(0, null), flow(3, null), flow(0, 15), flow(3, 40)].map((row) => valueOnly.ruleDays('sell', row, ORDER)), [exact(null), fuzzy(null), exact(15), fuzzy(40)]);
  // 两行都启用：一个认不出，照另一个；都停用：用精准行的。
  const both = createGaps(defaultProfile());
  assert.deepEqual(both.ruleGap('sell', flow(3, null), ORDER, RULE), fuzzy(3));
  assert.deepEqual(both.ruleGap('sell', flow(null, 5), ORDER, RULE), fuzzy(5));
  const exactOnly = sellGaps({ fuzzy: { bill: OFF, value: OFF } });
  assert.deepEqual(exactOnly.ruleGap('sell', flow(0, null), ORDER, RULE), exact(0));
  assert.deepEqual(exactOnly.ruleDays('sell', flow(20, null), ORDER), fuzzy(20));
  assert.equal(exactOnly.ruleGap('sell', flow(null, 0), ORDER, RULE), null);
});

test('几行合成一笔：有一行不在范围内就不算，都精准才算精准，相差几天按最晚到账的那一行', () => {
  assert.deepEqual(combineGaps([exact(0)]), exact(0));
  assert.deepEqual(combineGaps([exact(0), exact(2), exact(1)]), exact(2));
  assert.deepEqual(combineGaps([exact(0), fuzzy(-3)]), fuzzy(0));
  assert.deepEqual(combineGaps([fuzzy(-9), fuzzy(-3)]), fuzzy(-3));
  assert.equal(combineGaps([exact(0), null, fuzzy(1)]), null);
  assert.equal(combineGaps([null]), null);
  for (const list of [[exact(3), fuzzy(null)], [fuzzy(null), exact(3)], [fuzzy(3), fuzzy(null), fuzzy(5)]]) assert.deepEqual(combineGaps(list), fuzzy(null));
  assert.equal(combineGaps([]), null);
});

test('两个里谁更好：先精准，再优先方向，再差得少的，再晚的；日期认不出的排最后', () => {
  const ranked = {
    late: [exact(0), exact(5), exact(-1), fuzzy(0), fuzzy(2), fuzzy(9), fuzzy(-1), fuzzy(-9), fuzzy(null)],
    early: [exact(0), exact(-1), exact(5), fuzzy(0), fuzzy(-1), fuzzy(-9), fuzzy(2), fuzzy(9), fuzzy(null)],
    either: [exact(0), exact(-1), exact(5), fuzzy(0), fuzzy(1), fuzzy(-1), fuzzy(2), fuzzy(9), fuzzy(-9), fuzzy(null)]
  };
  for (const [direction, list] of Object.entries(ranked)) {
    list.forEach((left, i) => list.forEach((right, j) => assert.equal(Math.sign(better(left, right, direction)), Math.sign(i - j), `${direction} ${JSON.stringify([left, right])}`)));
    assert.deepEqual([...list].reverse().sort((left, right) => better(left, right, direction)), list);
  }
});

test('分轮：晚于等于优先四轮、早于等于优先对调、不分先后两轮；先配几天以内的含当天，精准的每一轮都算', () => {
  // 每个相差天数第一次算进来是第几轮；算进来以后各轮都算。
  const firstRound = (direction, near, item) => {
    const passed = roundsOf(direction, near).map((round) => round(item));
    const first = passed.indexOf(true);
    if (first >= 0) assert.ok(passed.slice(first).every((value) => value === true));
    return first + 1;
  };
  const gaps = [-14, -8, -7, -1, 0, 1, 7, 8, 14];
  const rounds = (direction, near) => gaps.map((gap) => firstRound(direction, near, fuzzy(gap)));
  assert.deepEqual(rounds('late', 7), [4, 4, 3, 3, 1, 1, 1, 2, 2]);
  assert.deepEqual(rounds('early', 7), [2, 2, 1, 1, 1, 3, 3, 4, 4]);
  assert.deepEqual(rounds('either', 7), [2, 2, 1, 1, 1, 1, 1, 2, 2]);
  assert.deepEqual(rounds('late', 0), [4, 4, 4, 4, 1, 2, 2, 2, 2]);
  assert.deepEqual(['late', 'early', 'either'].map((direction) => roundsOf(direction, 7).length), [4, 4, 2]);
  for (const direction of ['late', 'early', 'either']) {
    for (const gap of [-30, 0, 30]) assert.equal(firstRound(direction, 7, exact(gap)), 1);
    for (const none of [null, fuzzy(null)]) assert.equal(firstRound(direction, 7, none), 0);
  }
});

test('用到哪些日期：只算这一边启用的行，成对列出、去掉重复的', () => {
  const standard = { flow: ['bill', 'value'], order: ['settle', 'bill'], lines: [{ flow: 'bill', order: 'settle' }, { flow: 'value', order: 'bill' }] };
  assert.deepEqual(usedDates(defaultProfile(), 'sell'), standard);
  const dates = { exact: { bill: line('same', null, null, 'value') }, fuzzy: { bill: OFF, value: line('late', 3, null, 'value') } };
  const profile = profileOf({ dates: { sell: dates } });
  assert.deepEqual(usedDates(profile, 'sell'), { flow: ['bill', 'value'], order: ['sellValue'], lines: [{ flow: 'bill', order: 'sellValue' }, { flow: 'value', order: 'sellValue' }] });
  assert.deepEqual(usedDates(profile, 'buy'), standard);
  assert.deepEqual(usedDates(profileOf({ dates: { buy: { ...dates, exact: { bill: OFF } } } }), 'buy'), { flow: ['value'], order: ['buyValue'], lines: [{ flow: 'value', order: 'buyValue' }] });
});
