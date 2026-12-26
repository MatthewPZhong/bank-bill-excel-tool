'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const BASE = '../../../../src/backend/position-recon/data-matching';
const { STATEMENT_HEADERS, BANK_HEADERS } = require(`${BASE}/definitions`);
const { normalizeConfig, compileRules } = require(`${BASE}/config`);
const { containOperators, flowTuple, orderTuple, flowNeedles, orderNeedles, createExtraFilter, linkTuples } = require(`${BASE}/rules`);
const { randomizer } = require('../../../helpers/position-fund-random');

// 一组规则：每条写成 [银行单字段, 比较方式, 平盘单字段]；字段写特征值名的，先取特征值再比。经配置校验、编译，与运行时相同。
const FEATURES = [
  { id: 'fv-1', name: '参考号', sourceField: 'Payment Detail', separator: 'space', length: 8, letterPrefixCount: 2, digitsOnly: true },
  { id: 'fv-2', name: '第五位起', sourceField: 'CustomerRef', separator: 'partial', partialStart: 5 }
];
function ruleOf(...conditions) {
  const rule = { side: 'sell', conditions: conditions.map(([field, operator, orderField]) => {
    const feature = FEATURES.find(({ name }) => name === field);
    return feature ? { featureValueId: feature.id, operator, orderField } : { field, operator, orderField };
  }) };
  return compileRules(normalizeConfig({ general: { featureValues: FEATURES, rules: [rule] } }).general)[0];
}
// 一行的各格：只写用到的列，其余为空。
const cellsOf = (headers) => (values) => { for (const name of Object.keys(values)) assert.ok(headers.includes(name), name); return headers.map((name) => values[name] ?? null); };
const flow = cellsOf(BANK_HEADERS);
const order = cellsOf(STATEMENT_HEADERS);
const number = (value, format = null) => ({ v: Number(value), f: format, t: value });

// 按用法串起来，写出每行流水指到第几张平盘单。取不到值的不参加。
function pointed(rule, flows, orders) {
  const [mine, theirs] = [[flows, flowTuple], [orders, orderTuple]].map(([rows, tupleOf]) => rows.flatMap((cells, index) => { const tuple = tupleOf(rule, cells); return tuple ? [{ index, eq: tuple.eq, sub: JSON.parse(tuple.sub) }] : []; }));
  const found = flows.map(() => []);
  linkTuples(containOperators(rule), mine, theirs, (at, to) => found[mine[at].index].push(theirs[to].index));
  return found.map((list) => list.sort((left, right) => left - right));
}
// 只有一条「包含」或「包含于」时：流水的一段文字、几张平盘单的文字，指到其中哪几个。
const contained = (text, values) => pointed(ruleOf(['Payment Detail', '包含', '业务订单号']), [flow({ 'Payment Detail': text })], values.map((value) => order({ 业务订单号: value })))[0].map((index) => values[index]);
const containing = (values, text) => pointed(ruleOf(['CustomerRef', '包含于', '备注']), values.map((value) => flow({ CustomerRef: value })), [order({ 备注: text })]).flatMap((list, index) => (list.length ? [values[index]] : []));

test('一行拿来比的值：「等于」的各条合成一个键，「包含」「包含于」的按先后另放；两边写法归一后相同', () => {
  const rule = ruleOf(['Currency', '等于', '卖出币种'], ['Payment Detail', '包含', '业务订单号'], ['ReconciliationId', '等于', '关联原始单号'], ['CustomerRef', '包含于', '备注']);
  assert.deepEqual(containOperators(rule), ['包含', '包含于']);
  assert.deepEqual(flowTuple(rule, flow({ Currency: 'cnh', 'Payment Detail': ' pay SO-1 ', ReconciliationId: 'R1', CustomerRef: 'C9' })), { eq: '["CNY","R1"]', sub: '["pay SO-1","C9"]' });
  assert.deepEqual(orderTuple(rule, order({ 卖出币种: 'CNY', 业务订单号: 'SO-1', 关联原始单号: ' R1 ', 备注: 'ref C9 ok' })), { eq: '["CNY","R1"]', sub: '["SO-1","ref C9 ok"]' });
  assert.deepEqual(containOperators(ruleOf(['ReconciliationId', '等于', '业务订单号'])), []);
  // 几条的值各是各的，不会连在一起变成一样。
  const two = ruleOf(['ReconciliationId', '等于', '业务订单号'], ['CustomerRef', '等于', '备注']);
  assert.notEqual(flowTuple(two, flow({ ReconciliationId: 'A', CustomerRef: 'B,C' })).eq, orderTuple(two, order({ 业务订单号: 'A,B', 备注: 'C' })).eq);
});

test('等于：日期按天、金额按数值、币种不分大小写而且 CNH 与 CNY 算同一种，其余逐字比；全都相同才指到', () => {
  const rule = ruleOf(['BillDate', '等于', '交割日期'], ['Debit Amount', '等于', '卖出金额'], ['Currency', '等于', '卖出币种'], ['ReconciliationId', '等于', '业务订单号']);
  const paid = flow({ BillDate: { v: 46357.5, f: 'yyyy/m/d h:mm', t: '2026-12-01 12:00:00' }, 'Debit Amount': number('1234.5', '#,##0.00'), Currency: 'CNH', ReconciliationId: 'SO-1' });
  const same = { 交割日期: '2026/12/1', 卖出金额: '1,234.50', 卖出币种: 'cny', 业务订单号: ' SO-1 ' };
  const others = [{ 交割日期: '2026-12-02' }, { 卖出金额: '1234.51' }, { 卖出币种: 'USD' }, { 业务订单号: 'so-1' }, { 业务订单号: 'SO-12' }];
  assert.deepEqual(pointed(rule, [paid], [order(same), ...others.map((values) => order({ ...same, ...values })), order(same)]), [[0, 6]]);
});

test('取不到值的不参加：空、「/」、认不出的日期与金额、取不出特征值；有一条这样整组就不算，两边都空也不算相同', () => {
  const text = [['ReconciliationId', '业务订单号'], [null, '', '  ', '/', ' / ']];
  const kinds = [text, [['BillDate', '交割日期'], [null, '/', 'n/a', '2026-02-29', number('46357')]], [['Debit Amount', '卖出金额'], [null, '/', 'abc', '1,23']], [['Currency', '卖出币种'], [null, ' ', '/']]];
  for (const operator of ['等于', '包含', '包含于']) {
    for (const [[field, orderField], values] of operator === '等于' ? kinds : [text]) {
      const rule = ruleOf(['CustomerRef', '等于', '备注'], [field, operator, orderField]);
      for (const value of values) {
        const [left, right] = [flow({ CustomerRef: 'C1', [field]: value }), order({ 备注: 'C1', [orderField]: value })];
        assert.deepEqual([flowTuple(rule, left), orderTuple(rule, right), pointed(rule, [left], [right])], [null, null, [[]]], `${field} ${operator} ${JSON.stringify(value)}`);
      }
    }
  }
  const feature = ruleOf(['参考号', '包含于', '备注']);
  assert.equal(flowTuple(feature, flow({ 'Payment Detail': 'pay FX12345 ok' })), null, '没有一段符合特征');
  assert.equal(flowTuple(ruleOf(['第五位起', '等于', '备注']), flow({ CustomerRef: 'REF-/' })), null, '取出来是「/」');
  // 金额的 0 是有值的。
  assert.deepEqual(pointed(ruleOf(['Extra Fee', '等于', '卖出金额']), [flow({ 'Extra Fee': number('0') })], [order({ 卖出金额: '0.00' })]), [[0]]);
});

test('几条同时满足才指到：等于、包含、包含于各看各的字段', () => {
  const rule = ruleOf(['Payment Detail', '包含', '业务订单号'], ['Currency', '等于', '卖出币种'], ['CustomerRef', '包含于', '备注']);
  const row = (currency, detail, ref) => flow({ Currency: currency, 'Payment Detail': detail, CustomerRef: ref });
  const orders = [['USD', 'SO-1', 'client C1, C2'], ['USD', 'SO-2', 'client C1'], ['HKD', 'SO-1', 'client C1']].map(([currency, no, remark]) => order({ 卖出币种: currency, 业务订单号: no, 备注: remark }));
  assert.deepEqual(pointed(rule, [row('USD', 'SO-1 SO-2', 'C1'), row('USD', 'SO-1 SO-2', 'C2'), row('HKD', 'SO-1 SO-2', 'C1'), row('USD', 'SO-3', 'C1'), row('EUR', 'SO-1', 'C1')], orders), [[0, 1], [0], [2], [], []]);
  assert.deepEqual(pointed(rule, [], orders), []);
  assert.deepEqual(pointed(rule, [row('USD', 'SO-1', 'C1')], []), [[]]);
});

test('特征值：先从银行单字段取出一段再比，等于、包含、包含于都行', () => {
  const paid = flow({ 'Payment Detail': 'pay 12345678 FX123456 FX999999', CustomerRef: 'REF-SO-7' });
  const orders = ['FX123456', 'pay 12345678 FX123456 FX999999', 'FX999999', 'ref FX123456.', '123456', 'SO-7'].map((remark) => order({ 备注: remark }));
  assert.deepEqual(pointed(ruleOf(['参考号', '等于', '备注']), [paid], orders), [[0]], '第一段符合特征的');
  assert.deepEqual(pointed(ruleOf(['参考号', '包含于', '备注']), [paid], orders), [[0, 1, 3]]);
  assert.deepEqual(pointed(ruleOf(['参考号', '包含', '备注']), [paid], orders), [[0]], '123456 落在 FX123456 里');
  assert.deepEqual(pointed(ruleOf(['第五位起', '等于', '备注']), [paid], orders), [[5]]);
});

test('包含：银行单的值里出现平盘单的值；整段落在另一个更长的里面的不算，别处单独出现过的照样算', () => {
  assert.deepEqual(contained('pay SO-12 ok', ['SO-1', 'SO-12', 'SO-2']), ['SO-12']);
  assert.deepEqual(contained('SO-12, SO-1', ['SO-1', 'SO-12']), ['SO-1', 'SO-12'], '后面单独又写了 SO-1');
  assert.deepEqual(contained('SO-1, SO-12', ['SO-1', 'SO-12']), ['SO-1', 'SO-12']);
  assert.deepEqual(contained('SO-12', ['SO-1']), ['SO-1'], '没有更长的那一个');
  assert.deepEqual(contained('SO-12', ['2', 'O-1', 'O-12', 'SO', 'SO-12']), ['SO-12'], '落在头、中间、末尾都一样');
  assert.deepEqual(contained('ABCD', ['A', 'AB', 'ABC', 'BC', 'D']), ['ABC', 'D']);
  assert.deepEqual(contained('SO-1', ['SO-1', 'SO-12', 'SO-1 ']), ['SO-1', 'SO-1 '], '整格相同也算；比它长的不算');
  assert.deepEqual(contained('SO1', ['SO-1', 'so1']), [], '区分大小写');
  assert.deepEqual(contained('ref A.1|B (x)', ['A-1|B', '.*', 'A.1|B', '(x)', 'A.1']), ['A.1|B', '(x)'], '标点只当普通字');
});

test('互相重叠、谁也不在谁里面的两段都算；夹在它们中间的看它自己落没落在哪一段里', () => {
  assert.deepEqual(contained('AB12CD', ['AB12', '12CD', '12']), ['AB12', '12CD']);
  assert.deepEqual(contained('AB12CD', ['AB1', '12CD', 'B12C']), ['AB1', '12CD', 'B12C'], 'B12C 跨在两段上，哪一段都不包含它');
  assert.deepEqual(contained('AAAA', ['AA', 'AAA']), ['AAA']);
  assert.deepEqual(contained('ABAB AB', ['ABA', 'AB']), ['ABA', 'AB'], '第二个 AB 只有一半在 ABA 里');
});

test('包含于：反过来看，平盘单的值里出现银行单的值；几行流水的值一个在另一个里面的，只认长的那一行', () => {
  assert.deepEqual(containing(['SO-1', 'SO-12', 'SO-2'], 'pay SO-12 ok'), ['SO-12']);
  assert.deepEqual(containing(['SO-1', 'SO-12'], 'SO-12, SO-1'), ['SO-1', 'SO-12']);
  assert.deepEqual(containing(['SO-1'], 'SO-12'), ['SO-1']);
  assert.deepEqual(containing(['AB12', '12CD', '12'], 'AB12CD'), ['AB12', '12CD']);
  assert.deepEqual(containing(['pay SO-1'], 'SO-1'), [], '方向不能反');
  assert.deepEqual(contained('SO-1', ['pay SO-1']), []);
});

test('有几条包含的：每一条各自只认最长的，再看是不是同一张平盘单', () => {
  const rule = ruleOf(['Payment Detail', '包含', '业务订单号'], ['CustomerRef', '包含', 'BankRef(SELL)']);
  const orders = [['SO-1', 'X1'], ['SO-12', 'X2']].map(([no, ref]) => order({ 业务订单号: no, 'BankRef(SELL)': ref }));
  const row = (detail, ref) => flow({ 'Payment Detail': detail, CustomerRef: ref });
  // 第三行：SO-12 是第 2 张的，X1 是第 1 张的；SO-1 只出现在 SO-12 里面，不能算给第 1 张。
  assert.deepEqual(pointed(rule, [row('SO-12', 'X1 X2'), row('SO-12 SO-1', 'X1 X2'), row('SO-12', 'X1')], orders), [[1], [0, 1], []]);
});

test('最长的在这组规则的全部平盘单里认：别的条件不符的那张也占着，流水不会退而指到短的那个', () => {
  const orders = [['SO-1', 'USD'], ['SO-12', 'HKD']].map(([no, currency]) => order({ 业务订单号: no, 卖出币种: currency }));
  const paid = (text) => flow({ 'Payment Detail': text, Currency: 'USD' });
  const rule = ruleOf(['Payment Detail', '包含', '业务订单号'], ['Currency', '等于', '卖出币种']);
  assert.deepEqual(pointed(rule, [paid('pay SO-12'), paid('pay SO-1'), paid('SO-12, SO-1')], orders), [[], [0], [0]]);
  // 币种写成「包含」也是一样的结果；「包含于」两边对调，看的是全部流水。
  assert.deepEqual(pointed(ruleOf(['Payment Detail', '包含', '业务订单号'], ['Currency', '包含', '卖出币种']), [paid('pay SO-12')], orders), [[]]);
  const reversed = ruleOf(['CustomerRef', '包含于', '备注'], ['Currency', '等于', '卖出币种']);
  const refs = [['SO-1', 'USD'], ['SO-12', 'HKD']].map(([ref, currency]) => flow({ CustomerRef: ref, Currency: currency }));
  assert.deepEqual(pointed(reversed, refs, [order({ 备注: 'pay SO-12', 卖出币种: 'USD' })]), [[], []]);
});

test('不参加比较的行的值也算进来认最长的，指到它们等于谁都不指；只留里面含着参加的值的', () => {
  const rule = ruleOf(['Payment Detail', '包含', '业务订单号'], ['Currency', '等于', '卖出币种'], ['CustomerRef', '包含于', '备注']);
  // 被找的值：「包含」是平盘单的，「包含于」是流水的；别的条件为空不影响，取不到值的没有。
  assert.deepEqual(orderNeedles(rule, order({ 业务订单号: ' SO-12 ', 备注: 'C1' })), [{ at: 0, value: 'SO-12' }]);
  assert.deepEqual(orderNeedles(rule, order({ 业务订单号: '/', 备注: 'C1' })), []);
  assert.deepEqual(flowNeedles(rule, flow({ 'Payment Detail': 'pay SO-1', CustomerRef: 'C1' })), [{ at: 1, value: 'C1' }]);
  const tuple = (sub) => ({ eq: '[]', sub });
  const linked = (operator, flows, orders, extra) => { const pairs = []; linkTuples([operator], flows.map((value) => tuple([value])), orders.map((value) => tuple([value])), (...pair) => pairs.push(pair.join('-')), [extra]); return pairs.sort(); };
  assert.deepEqual(linked('包含', ['pay SO-12', 'SO-12, SO-1', 'pay SO-1'], ['SO-1'], ['SO-12']), ['1-0', '2-0']);
  assert.deepEqual(linked('包含于', ['SO-1'], ['pay SO-12', 'pay SO-1'], ['SO-12']), ['0-1']);
  assert.deepEqual(linked('包含', ['pay SO-12'], ['SO-1', 'SO-12'], ['SO-12']), ['0-1'], '同一个值也有参加的，照常算');
  const isNeeded = createExtraFilter(['包含', '包含于'], [tuple(['x', 'C1'])], [tuple(['SO-1', 'y'])]);
  assert.deepEqual(['SO-12', 'xSO-1', 'SO-1', 'SO-2', 'C12', ''].map((value) => isNeeded(0, value)), [true, true, false, false, false, false]);
  assert.deepEqual(['C12', 'C1', 'SO-12'].map((value) => isNeeded(1, value)), [true, false, false]);
});

test('逐对交出：给的是两边的下标，值相同的几行各算各的，一个值出现几次也只报一次', () => {
  const tuple = (sub) => ({ eq: '[]', sub });
  const linked = (operators, flows, orders) => { const pairs = []; linkTuples(operators, flows.map(tuple), orders.map(tuple), (...pair) => pairs.push(pair.join('-'))); return pairs.sort(); };
  assert.deepEqual(linked(['包含'], [['x'], ['SO-1 SO-1'], ['SO-1']], [['SO-2'], ['SO-1'], ['SO-1']]), ['1-1', '1-2', '2-1', '2-2']);
  assert.deepEqual(linked(['包含', '包含于'], [['SO-1', 'C1'], ['SO-1', 'C2']], [['SO-1', 'C2 C2'], ['SO-1', 'C1']]), ['0-1', '1-0']);
  assert.deepEqual(linked(['包含'], [], [['SO-1']]), []);
});

// 朴素对照：每个位置逐个值去对，再去掉整段落在另一段更长的里面的。
function namesIn(text, values) {
  const hits = [...text].flatMap((_char, from) => values.filter((value) => text.startsWith(value, from)).map((value) => ({ value, from, to: from + value.length })));
  return hits.filter((hit) => !hits.some((other) => other.value.length > hit.value.length && other.from <= hit.from && other.to >= hit.to)).map(({ value }) => value);
}
const isLinked = (operators, flows, orders, mine, theirs, extras = []) => mine.eq === theirs.eq && operators.every((operator, at) => (operator === '包含'
  ? namesIn(mine.sub[at], [...orders.map(({ sub }) => sub[at]), ...(extras[at] || [])]).includes(theirs.sub[at]) : namesIn(theirs.sub[at], [...flows.map(({ sub }) => sub[at]), ...(extras[at] || [])]).includes(mine.sub[at])));

test('随机数据：指到哪几对与朴素对照完全相同，每对只报一次', () => {
  const seen = { 指到: 0, 落在更长的里面: 0, 落在里面又单独出现: 0, 几条都要满足: 0, 最长的那张别的条件不符: 0, 被不参加的挡住: 0 };
  for (let seed = 1; seed <= 900; seed += 1) {
    const { chance, pick, int } = randomizer(seed);
    // 只有两三个字，长短值互相套着、叠着的很多。
    const word = (most) => Array.from({ length: 1 + int(most) }, () => pick(seed % 2 ? 'AB' : 'AB-')).join('');
    const operators = Array.from({ length: pick([0, 1, 1, 1, 2, 3]) }, () => pick(['包含', '包含于']));
    const list = (longer) => Array.from({ length: 1 + int(6) }, () => ({ eq: pick(['["USD"]', '["USD"]', '["HKD"]']), sub: operators.map((operator) => (operator === longer || chance(0.1) ? word(8) : word(4))) }));
    const [flows, orders] = [list('包含'), list('包含于')];
    // 四分之三的种子另有不参加的值；只留挡得住的那些，与全部都算进来的结果相同。
    const extras = operators.map(() => (seed % 4 ? Array.from({ length: int(7) }, () => word(6)) : []));
    const isNeeded = createExtraFilter(operators, flows, orders);
    const pairs = [];
    linkTuples(operators, flows, orders, (...pair) => pairs.push(pair.join('-')), extras.map((list, at) => list.filter((value) => isNeeded(at, value))));
    const linkedWith = (values) => flows.flatMap((mine, at) => orders.flatMap((theirs, to) => (isLinked(operators, flows, orders, mine, theirs, values) ? [`${at}-${to}`] : [])));
    const expected = linkedWith(extras);
    assert.deepEqual(pairs.sort(), expected.sort(), `种子 ${seed}：${JSON.stringify({ operators, flows, orders, extras })}`);
    if (linkedWith([]).length > expected.length) seen.被不参加的挡住 += 1;

    seen.指到 += expected.length;
    if (!operators.length) continue;
    if (operators.length > 1 && !expected.length && flows.some((mine) => orders.some((theirs) => isLinked([operators[0]], flows, orders, mine, theirs)))) seen.几条都要满足 += 1;
    const sameEq = (tuples, eq) => tuples.filter((tuple) => tuple.eq === eq);
    if (flows.some((mine) => orders.some((theirs) => isLinked(operators, sameEq(flows, mine.eq), sameEq(orders, mine.eq), mine, theirs) && !isLinked(operators, flows, orders, mine, theirs)))) seen.最长的那张别的条件不符 += 1;
    const [texts, values] = (operators[0] === '包含' ? [flows, orders] : [orders, flows]).map((tuples) => tuples.map(({ sub }) => sub[0]));
    for (const text of texts) {
      const names = namesIn(text, values);
      if (values.some((value) => text.includes(value) && !names.includes(value))) seen.落在更长的里面 += 1;
      if (names.some((value) => values.some((other) => other !== value && other.includes(value) && text.includes(other)))) seen.落在里面又单独出现 += 1;
    }
  }
  assert.ok(Object.values(seen).every((count) => count >= 50), JSON.stringify(seen));
});
