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
// 回填：销账类型取该订单类型的配置值；关联ID 一对的两行相同，取这一对里原表行序靠前那行的业务主键或订单号，
//   取不到值（为空）的候选不配对。
const { W, RESULT_UNPROCESSED, PAIRABLE_ORDER_TYPES, MATCH_FIELDS, WRITEOFF_HEADERS, HIT } = require('./definitions');
const { textOf, amountOf, dayOf } = require('./cells');
const { compileProfile, extractFeature, compareText } = require('./match-rules');

// 轧平键：四个字段各自成一项，字段内容里有什么字符都不会与别的组合撞在一起。
const keyOf = (...parts) => JSON.stringify(parts);

// cells：存放格式的 24 个单元格；remark / extension：从平盘交易对账单带出的文本。
function buildRowView({ seq, cells, remark = '', extension = '' }) {
  const fields = new Array(MATCH_FIELDS.length);
  for (let index = 0; index < WRITEOFF_HEADERS.length; index += 1) fields[index] = textOf(cells[index]);
  fields[WRITEOFF_HEADERS.length] = String(remark ?? '').trim();
  fields[WRITEOFF_HEADERS.length + 1] = String(extension ?? '').trim();
  const sellCurrency = fields[W.sellCurrency].toUpperCase();
  const buyCurrency = fields[W.buyCurrency].toUpperCase();
  const sellAmount = amountOf(cells[W.sellAmount]);
  const buyAmount = amountOf(cells[W.buyAmount]);
  const balanced = Boolean(sellCurrency && buyCurrency && sellAmount !== null && buyAmount !== null);
  return {
    seq, fields,
    // 金额字段的规范十进制写法（无法解析为 null）：自定义规则里金额与金额的「等于」用它比。
    amounts: { [W.sellAmount]: sellAmount, [W.buyAmount]: buyAmount },
    channel: fields[W.channel],
    orderType: fields[W.orderType],
    participated: fields[W.result] === RESULT_UNPROCESSED,
    day: dayOf(cells[W.billDate]),
    balanceKey: balanced ? keyOf(sellCurrency, sellAmount, buyCurrency, buyAmount) : null,
    counterKey: balanced ? keyOf(buyCurrency, buyAmount, sellCurrency, sellAmount) : null
  };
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

// rows：buildRowView 的输出，按 seq 升序。config：normalizeConfig 的输出。
// 返回 { outcomes: Map(seq → { hit, rule, pairNo, partnerSeq, writeoffType, linkId }), stats }。
function pairRows(rows, { config }) {
  const groups = new Map();
  let participated = 0;
  for (const row of rows) {
    if (!row.participated) continue;
    participated += 1;
    if (!PAIRABLE_ORDER_TYPES.includes(row.orderType) || !row.channel || row.balanceKey === null) continue;
    pushTo(groups, keyOf(row.channel, row.orderType), row);
  }
  const pairs = [];
  for (const members of groups.values()) {
    const { channel, orderType } = members[0];
    const profile = compileProfile(config, channel);
    const backfill = profile.backfill[orderType];
    const linkIndex = WRITEOFF_HEADERS.indexOf(backfill.linkIdField);
    const byOrderNo = new Map();
    const byBalance = new Map();
    for (const row of members) {
      if (row.fields[W.orderNo]) pushTo(byOrderNo, row.fields[W.orderNo], row);
      pushTo(byBalance, row.balanceKey, row);
    }
    const hit = new Set();
    const linkIdOf = (a, b) => (a.seq < b.seq ? a : b).fields[linkIndex];
    const usable = (a, b) => b !== a && !hit.has(b.seq) && linkIdOf(a, b) !== '';
    const balancedWith = (a) => (byBalance.get(a.counterKey) || []).filter((b) => usable(a, b));
    const commit = (a, b, hitType, rule) => {
      hit.add(a.seq); hit.add(b.seq);
      pairs.push({ first: a.seq < b.seq ? a : b, second: a.seq < b.seq ? b : a, hit: hitType, rule,
        writeoffType: backfill.writeoffType, linkId: linkIdOf(a, b) });
    };
    const eachUnhit = (work) => { for (const row of members) if (!hit.has(row.seq)) work(row); };

    eachUnhit((a) => {
      const origin = a.fields[W.originNo];
      if (!origin) return;
      const partner = (byOrderNo.get(origin) || []).find((b) => usable(a, b) && b.balanceKey === a.counterKey);
      if (partner) commit(a, partner, HIT.PRECISE, 'origin');
    });
    if (profile.feature) {
      const { featureValue, sourceIndex, targetIndex, operator } = profile.feature;
      eachUnhit((a) => {
        const value = extractFeature(a.fields[sourceIndex], featureValue);
        if (!value) return;
        const partner = balancedWith(a).find((b) => compareText(b.fields[targetIndex], operator, value));
        if (partner) commit(a, partner, HIT.PRECISE, 'feature');
      });
    }
    if (profile.customGroups.length) {
      eachUnhit((a) => {
        const partner = balancedWith(a).find((b) => profile.customGroups.some((conditions) => conditions
          .every((condition) => conditionHolds(a, b, condition))));
        if (partner) commit(a, partner, HIT.PRECISE, 'custom');
      });
    }
    const tolerance = profile.dateTolerance;
    eachUnhit((a) => {
      let best = null;
      let bestGap = Infinity;
      for (const b of balancedWith(a)) {
        const gap = a.day === null || b.day === null ? null : Math.abs(a.day - b.day);
        if (tolerance !== null && (gap === null || gap > tolerance)) continue;
        const rank = gap === null ? Number.MAX_SAFE_INTEGER : gap;
        if (best === null || rank < bestGap) { best = b; bestGap = rank; }
      }
      if (best) commit(a, best, HIT.FUZZY, 'fuzzy');
    });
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

module.exports = { buildRowView, pairRows };
