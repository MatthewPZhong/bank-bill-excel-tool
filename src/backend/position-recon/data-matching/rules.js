'use strict';

// 平盘对账数据匹配·字段规则指到哪几张平盘单（纯函数，🔴 资金口径，spec §4.8、techdoc §5.5）。
// 一组规则里「等于」的各条合成一个键 eq，「包含」「包含于」的各条依次放在 sub 里：eq 相同、sub 逐条满足才算指到。
// 用「包含」时，银行单字段的值里找到几个平盘单的值、其中一个整段落在另一个更长的里面的，只认长的（别处还单独出现过的照样算）；「包含于」两边对调。
// 不参加比较的行（已销账、第②步待确认、这一组别的条件为空等）的值也算在内（orderNeedles、flowNeedles、linkTuples 的 extras），指到它们等于谁都不指。
const { flowValue, orderValue } = require('./config');

const EQUALS = '等于';
const CONTAINS = '包含'; // 流水的值里找平盘单的
const WITHIN = '包含于'; // 平盘单的值里找流水的
const containOperators = (rule) => rule.conditions.map(({ operator }) => operator).filter((operator) => operator !== EQUALS);

// 一行拿来比的值 { eq, sub }（都是 JSON）；有一条取不到值（空、「/」、认不出）就不参加这一组，为 null。
function tupleOf(rule, cells, valueOf) {
  const [eq, sub] = [[], []];
  for (const condition of rule.conditions) {
    const value = valueOf(cells, condition);
    if (value === '') return null;
    (condition.operator === EQUALS ? eq : sub).push(value);
  }
  return { eq: JSON.stringify(eq), sub: JSON.stringify(sub) };
}
const flowTuple = (rule, cells) => tupleOf(rule, cells, flowValue);
const orderTuple = (rule, cells) => tupleOf(rule, cells, orderValue);

// 一行里被找的那些值 [{ at, value }]：「包含」是平盘单的，「包含于」是流水的。at 是第几条「包含」类条件；取不到值的没有。
const needlesOf = (rule, cells, operator, valueOf) => rule.conditions.filter((condition) => condition.operator !== EQUALS)
  .map((condition, at) => ({ at, value: condition.operator === operator ? valueOf(cells, condition) : '' })).filter(({ value }) => value !== '');
const orderNeedles = (rule, cells) => needlesOf(rule, cells, CONTAINS, orderValue);
const flowNeedles = (rule, cells) => needlesOf(rule, cells, WITHIN, flowValue);

const indexOf = (values) => ({ values, lengths: [...new Set([...values].map((value) => value.length))] });
// text 里出现了哪几个值。一段命中整个落在更长的一段命中里的不算；别处还单独出现过的照样算。
function valuesIn({ values, lengths }, text) {
  const hits = [];
  for (const length of lengths) {
    for (let start = 0; start + length <= text.length; start += 1) {
      const value = text.slice(start, start + length);
      if (values.has(value)) hits.push({ value, start, end: start + length });
    }
  }
  hits.sort((left, right) => left.start - right.start || right.end - left.end);
  const found = new Set();
  let covered = -1; // 前面各段最远到哪里：不比它更远的，就整个落在那一段里
  for (const { value, end } of hits) if (end > covered) { found.add(value); covered = end; }
  return found;
}
// 这一条里，流水的各个值各对上平盘单的哪几个值。extra：不参加比较的值，只用来认最长的。
function linkValues(operator, flowValues, orderValues, extra) {
  const links = new Map();
  const [texts, needles] = operator === CONTAINS ? [flowValues, orderValues] : [orderValues, flowValues];
  const index = indexOf(new Set([...needles, ...extra]));
  for (const text of texts) {
    for (const needle of valuesIn(index, text)) {
      if (!needles.has(needle)) continue;
      const [flow, order] = operator === CONTAINS ? [text, needle] : [needle, text];
      if (links.has(flow)) links.get(flow).add(order); else links.set(flow, new Set([order]));
    }
  }
  return links;
}
// 不参加比较的一个值要不要算进来：自己不是参加的，里面又含有参加的，才挡得住谁。返回 (第几条, 值) => 真假。
function createExtraFilter(operators, flows, orders) {
  const indexes = operators.map((operator, at) => indexOf(new Set((operator === CONTAINS ? orders : flows).map(({ sub }) => sub[at]))));
  return (at, text) => {
    const { values, lengths } = indexes[at];
    return !values.has(text) && lengths.some((length) => { for (let start = 0; start + length <= text.length; start += 1) if (values.has(text.slice(start, start + length))) return true; return false; });
  };
}

// 一组规则里，流水的每组取值指到平盘单的哪几组取值：逐个交给 onPair(流水那组的下标, 平盘单那组的下标)。
// flows、orders 的每一项是 { eq, sub }（flowTuple、orderTuple 的结果，sub 已解开成数组）；operators 见 containOperators，与 sub 的顺序相同。
// extras：每一条「包含」类条件一项，不参加比较的那些值（只要 createExtraFilter 说要算的）。
// 先在这组规则的全部取值里认最长的，再看「等于」的各条：写着 SO-12 的流水，SO-12 那张别的条件不符时谁都不指，不会退而认成 SO-1。
function linkTuples(operators, flows, orders, onPair, extras = []) {
  const links = operators.map((operator, at) => linkValues(operator, new Set(flows.map(({ sub }) => sub[at])), new Set(orders.map(({ sub }) => sub[at])), extras[at] || []));
  const hasContains = operators.length > 0;
  const keyOf = (eq, first) => `${eq}\n${first}`; // eq 是 JSON，里面没有换行
  const ordersBy = new Map();
  orders.forEach(({ eq, sub }, index) => { const key = keyOf(eq, hasContains ? sub[0] : ''); if (ordersBy.has(key)) ordersBy.get(key).push(index); else ordersBy.set(key, [index]); });
  flows.forEach(({ eq, sub }, flowIndex) => {
    for (const first of hasContains ? links[0].get(sub[0]) || [] : ['']) {
      for (const orderIndex of ordersBy.get(keyOf(eq, first)) || []) {
        if (links.every((link, at) => at === 0 || (link.has(sub[at]) && link.get(sub[at]).has(orders[orderIndex].sub[at])))) onPair(flowIndex, orderIndex);
      }
    }
  });
}

module.exports = { WITHIN, containOperators, flowTuple, orderTuple, flowNeedles, orderNeedles, createExtraFilter, linkTuples };
