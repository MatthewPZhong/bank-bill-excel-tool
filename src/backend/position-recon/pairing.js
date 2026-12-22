'use strict';

// 平盘订单销账处理·配对（纯函数，🔴 资金口径；spec §2 D5–D13、§3 I1–I3、I13）。
// 输入是已按渠道分工筛过的全量表行（按原表行序）。只有「处理结果」= 未处理的行参与；
// 配对只在同一换汇渠道、同一订单类型（平盘交易单 / 渠道账单）内进行，一行只命中一次。
// 轧平：A 卖出币种 + 金额 = B 买入币种 + 金额，且 A 买入币种 + 金额 = B 卖出币种 + 金额（金额按规范十进制文本比较）。
// 层序（每一层按原表行序逐行发起，前一层全部做完才进入下一层）：
//   1 通用精准：本行「关联原单号」= 对方行「订单号」，且两行可轧平
//   2 特征值：  本行取出的特征值与对方行指定字段 等于 / 包含，且可轧平
//   3 自定义：  任一组规则的条件全部满足（本行字段 等于 / 包含 对方行字段），且可轧平
//   4 模糊：    可轧平；设了日期差额边界时，两行账单日期都有效且相差天数不超过边界
// 同一层多个候选：1–3 层取原表行序最靠前的；第 4 层取账单日期差最小的，再取行序最靠前的。
// 多个候选都取最靠前的一行，所以每一层只需找到第一行合格的就停（模糊层找到日期相同的即停）。
// 回填：销账类型取该订单类型的配置值；关联ID 一对的两行相同，取这一对里原表行序靠前那行的业务主键或订单号，
//   取不到值（为空）的候选不配对。
const { W, RESULT_UNPROCESSED, PAIRABLE_ORDER_TYPES, MATCH_FIELDS, WRITEOFF_HEADERS, HIT } = require('./definitions');
const { textOf, amountOf, dayOf } = require('./cells');
const { compileProfile, extractFeature, compareText } = require('./match-rules');

// 轧平键：四个字段各自成一项，字段内容里有什么字符都不会与别的组合撞在一起。
const keyOf = (...parts) => JSON.stringify(parts);

// 配对分区：一行只可能与同一渠道、同一订单类型里买卖两腿正好相反的行配对，所以（渠道，订单类型，不分先后的两腿）相同的行
// 自成一个分区，各分区互不影响——一个渠道有上千万行时也只需一次处理一个分区。分区里的行分两边（side 0 / 1），
// 互抵的是不同边的行；卖出与买入的币种、金额都相同时两腿是一样的，整个分区只有一边（symmetric）。
// 一边的行数上限：同一渠道、同一订单类型里币种金额完全相同的行再多，配对要逐个比，放不进内存也算不完。
const MAX_SIDE_ROWS = 200000;
const CORE_FIELDS = Object.freeze([W.channel, W.orderType, W.result, W.sellCurrency, W.buyCurrency]);

function tooLargeError(part, count) {
  const [channel, orderType, currencyA, amountA, currencyB, amountB] = JSON.parse(part);
  return Object.assign(new Error(`换汇渠道「${channel}」的「${orderType}」里，${currencyA} ${amountA} 对 ${currencyB} ${amountB} 的待销账行超过 ${count} 行，超出一次能配对的范围。请先在差错中心处理这批金额完全相同的行，或联系维护人员`),
    { code: 'POSITION_RECON_GROUP_TOO_LARGE' });
}

// cells：存放格式的 24 个单元格；remark / extension：从平盘交易对账单带出的文本。
// only：只取这些下标的字段文本（须含 CORE_FIELDS，见 matchFieldIndexes）；不给则 26 个都取。
function buildRowView({ seq, cells, remark = '', extension = '', only = null }) {
  const fields = new Array(MATCH_FIELDS.length);
  const base = WRITEOFF_HEADERS.length;
  const fill = (index) => { fields[index] = index < base ? textOf(cells[index]) : String((index === base ? remark : extension) ?? '').trim(); };
  if (only) for (const index of only) fill(index);
  else for (let index = 0; index < fields.length; index += 1) fill(index);
  const sellCurrency = fields[W.sellCurrency].toUpperCase();
  const buyCurrency = fields[W.buyCurrency].toUpperCase();
  const sellAmount = amountOf(cells[W.sellAmount]);
  const buyAmount = amountOf(cells[W.buyAmount]);
  const balanced = Boolean(sellCurrency && buyCurrency && sellAmount !== null && buyAmount !== null);
  const balanceKey = balanced ? keyOf(sellCurrency, sellAmount, buyCurrency, buyAmount) : null;
  const counterKey = balanced ? keyOf(buyCurrency, buyAmount, sellCurrency, sellAmount) : null;
  const forward = balanced && balanceKey <= counterKey;
  return {
    seq, fields,
    // 金额字段的规范十进制写法（无法解析为 null）：自定义规则里金额与金额的「等于」用它比。
    amounts: { [W.sellAmount]: sellAmount, [W.buyAmount]: buyAmount },
    channel: fields[W.channel],
    orderType: fields[W.orderType],
    participated: fields[W.result] === RESULT_UNPROCESSED,
    day: dayOf(cells[W.billDate]),
    balanceKey, counterKey,
    part: balanced ? keyOf(fields[W.channel], fields[W.orderType], ...(forward ? [sellCurrency, sellAmount, buyCurrency, buyAmount]
      : [buyCurrency, buyAmount, sellCurrency, sellAmount])) : null,
    side: balanced ? (forward ? 0 : 1) : null
  };
}
// 这一行进不进配对（其余待销账的行直接算未命中，spec I3、I13）。
const pairable = (view) => view.participated && PAIRABLE_ORDER_TYPES.includes(view.orderType) && Boolean(view.channel) && view.part !== null;
// 分区标识 → { channel, orderType, symmetric, amountsOf(side) }。
function describePart(part) {
  const [channel, orderType, currencyA, amountA, currencyB, amountB] = JSON.parse(part);
  return { channel, orderType, symmetric: currencyA === currencyB && amountA === amountB,
    amountsOf: (side) => ({ [W.sellAmount]: side === 0 ? amountA : amountB, [W.buyAmount]: side === 0 ? amountB : amountA }) };
}

// 配对会读到的字段下标（profiles：compileProfile 的输出）：订单号、关联原单号、关联ID 的取值字段、特征值与自定义规则用到的字段。
function matchFieldIndexes(profiles) {
  const indexes = new Set([W.orderNo, W.originNo]);
  for (const profile of profiles) {
    for (const orderType of PAIRABLE_ORDER_TYPES) indexes.add(WRITEOFF_HEADERS.indexOf(profile.backfill[orderType].linkIdField));
    if (profile.feature) { indexes.add(profile.feature.sourceIndex); indexes.add(profile.feature.targetIndex); }
    for (const conditions of profile.customGroups) for (const condition of conditions) { indexes.add(condition.fieldIndex); indexes.add(condition.otherIndex); }
  }
  return [...indexes].sort((left, right) => left - right);
}

// 自定义规则的一个条件在 a（本行）、b（对方行）之间是否成立。
function conditionHolds(a, b, condition) {
  if (condition.mode === 'currency') return compareText(a.fields[condition.fieldIndex].toUpperCase(), '等于', b.fields[condition.otherIndex].toUpperCase());
  if (condition.mode === 'amount') {
    const left = a.amounts[condition.fieldIndex];
    return left !== null && left === b.amounts[condition.otherIndex];
  }
  return compareText(a.fields[condition.fieldIndex], condition.operator, b.fields[condition.otherIndex]);
}

function pushTo(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value); else map.set(key, [value]);
}

// 一个分区内的配对。members：这个分区的行，按 seq 升序，每行有 seq、side、day、fields（至少含 matchFieldIndexes 的下标）、amounts。
// 每配成一对调用一次 commitPair({ first, second, hit, rule, writeoffType, linkId })（first 是行序靠前的那一行）。
function pairBucket(members, { profile, orderType, symmetric }, commitPair) {
  const lists = symmetric ? [members] : [members.filter((row) => row.side === 0), members.filter((row) => row.side === 1)];
  if (members.length < 2 || lists.some((list) => !list.length)) return;
  const backfill = profile.backfill[orderType];
  const linkIndex = WRITEOFF_HEADERS.indexOf(backfill.linkIdField);
  const hit = new Set();
  const linkIdOf = (a, b) => (a.seq < b.seq ? a : b).fields[linkIndex];
  const usable = (a, b) => b !== a && !hit.has(b.seq) && linkIdOf(a, b) !== '';
  const opposite = (a, b) => symmetric || a.side !== b.side;
  // 对方那一边的行按行序逐个看，visit 返回 true 即停。已命中的行不再看；排在最前面的已命中行以后也不用再经过。
  const heads = lists.map(() => 0);
  const scan = (a, visit) => {
    const id = symmetric ? 0 : 1 - a.side;
    const list = lists[id];
    while (heads[id] < list.length && hit.has(list[heads[id]].seq)) heads[id] += 1;
    for (let index = heads[id]; index < list.length; index += 1) {
      const b = list[index];
      if (usable(a, b) && visit(b)) return b;
    }
    return null;
  };
  const commit = (a, b, hitType, rule) => {
    hit.add(a.seq); hit.add(b.seq);
    commitPair({ first: a.seq < b.seq ? a : b, second: a.seq < b.seq ? b : a, hit: hitType, rule,
      writeoffType: backfill.writeoffType, linkId: linkIdOf(a, b) });
  };
  const eachUnhit = (work) => { for (const row of members) if (!hit.has(row.seq)) work(row); };

  const byOrderNo = new Map();
  // 只收有人用「关联原单号」指着的订单号：大分区里逐行都建一项放不下，多数行也没有关联原单号。
  const origins = new Set(members.map((row) => row.fields[W.originNo]).filter(Boolean));
  if (origins.size) for (const row of members) if (origins.has(row.fields[W.orderNo])) pushTo(byOrderNo, row.fields[W.orderNo], row);
  eachUnhit((a) => {
    const origin = a.fields[W.originNo];
    if (!origin) return;
    const partner = (byOrderNo.get(origin) || []).find((b) => usable(a, b) && opposite(a, b));
    if (partner) commit(a, partner, HIT.PRECISE, 'origin');
  });
  if (profile.feature) {
    const { featureValue, sourceIndex, targetIndex, operator } = profile.feature;
    eachUnhit((a) => {
      const value = extractFeature(a.fields[sourceIndex], featureValue);
      if (!value) return;
      const partner = scan(a, (b) => compareText(b.fields[targetIndex], operator, value));
      if (partner) commit(a, partner, HIT.PRECISE, 'feature');
    });
  }
  if (profile.customGroups.length) {
    eachUnhit((a) => {
      const partner = scan(a, (b) => profile.customGroups.some((conditions) => conditions.every((condition) => conditionHolds(a, b, condition))));
      if (partner) commit(a, partner, HIT.PRECISE, 'custom');
    });
  }
  const tolerance = profile.dateTolerance;
  eachUnhit((a) => {
    // 本行日期认不出来：设了边界时没有可用的对方行；没设边界时各候选不分远近，取行序最靠前的一行。
    if (a.day === null && tolerance !== null) return;
    let best = null;
    let bestGap = Infinity;
    scan(a, (b) => {
      const gap = a.day === null || b.day === null ? null : Math.abs(a.day - b.day);
      if (tolerance !== null && (gap === null || gap > tolerance)) return false;
      const rank = gap === null ? Number.MAX_SAFE_INTEGER : gap;
      if (best === null || rank < bestGap) { best = b; bestGap = rank; }
      // 日期相同的、或本行没有日期时的第一行：后面不会有更近或更靠前的。
      return bestGap === 0 || a.day === null;
    });
    if (best) commit(a, best, HIT.FUZZY, 'fuzzy');
  });
}

// rows：buildRowView 的输出，按 seq 升序。config：normalizeConfig 的输出。
// 返回 { outcomes: Map(seq → { hit, rule, pairNo, partnerSeq, writeoffType, linkId }), stats }。
// 全部在内存里做，供单测与小数据使用；运行时走 run-task.js 的落盘分区，同样逐分区调用 pairBucket。
function pairRows(rows, { config }) {
  const buckets = new Map();
  let participated = 0;
  for (const row of rows) {
    if (!row.participated) continue;
    participated += 1;
    if (pairable(row)) pushTo(buckets, row.part, row);
  }
  const profiles = new Map();
  const pairs = [];
  for (const [part, members] of buckets) {
    const { channel, orderType, symmetric } = describePart(part);
    if (!profiles.has(channel)) profiles.set(channel, compileProfile(config, channel));
    pairBucket(members, { profile: profiles.get(channel), orderType, symmetric }, (pair) => pairs.push(pair));
  }
  pairs.sort((left, right) => left.first.seq - right.first.seq);
  const outcomes = new Map();
  let precise = 0;
  let fuzzy = 0;
  pairs.forEach((pair, index) => {
    const base = { hit: pair.hit, rule: pair.rule, pairNo: index + 1, writeoffType: pair.writeoffType, linkId: pair.linkId };
    outcomes.set(pair.first.seq, { ...base, partnerSeq: pair.second.seq });
    outcomes.set(pair.second.seq, { ...base, partnerSeq: pair.first.seq });
    if (pair.hit === HIT.PRECISE) precise += 2; else fuzzy += 2;
  });
  return { outcomes, stats: { rows: rows.length, participated, precise, fuzzy, missed: participated - precise - fuzzy, pairs: pairs.length } };
}

module.exports = { MAX_SIDE_ROWS, CORE_FIELDS, buildRowView, pairable, describePart, matchFieldIndexes, pairBucket, pairRows, tooLargeError };
