'use strict';

// 平盘对账数据匹配·日期（纯函数，🔴 资金口径，spec §4.5、techdoc §5.2）：流水与平盘单的一边相差几天、同时有几个差值时取哪一个、分几轮配。
// 日期一律是日序号（自 1970-01-01 起的天数），空或认不出为 null；相差天数 = 流水的日期 − 平盘单的日期，正数为晚。
// 相差的结果写成 { exact, gap }：exact 是不是精准，gap 相差几天；gap 为 null 是日期认不出，只有 freeGap、ruleDays 会给。
//   row   = { bill, value }                                              流水的 BillDate、ValueDate
//   order = { settle, bill, trade, create, sellValue, buyValue }         平盘单的各个日期
// profile 须是 config.js 规范化过的。
const { dayOf } = require('../cells');
const { SIDES, FLOW_DATES, HIT } = require('./definitions');

const DAY_MS = 86400000;
// 'YYYY-MM-DD' → 日序号。与单元格取日期用同一套认法，不受时区影响。
const dayNumber = (text) => dayOf(text);
// 日序号 → 'YYYY-MM-DD'，认不出的为空文本。
const dayText = (day) => (day === null ? '' : new Date(day * DAY_MS).toISOString().slice(0, 10));

const PREFERRED = Object.freeze({ late: (gap) => gap >= 0, early: (gap) => gap <= 0, either: () => true });
// 两个相差天数谁更好（负数表示 left）：先要优先方向的（同一天两边都算），再要差得少的，一样多时要晚的。
function compareDays(left, right, direction) {
  const preferred = PREFERRED[direction];
  return Number(preferred(right)) - Number(preferred(left)) || Math.abs(left) - Math.abs(right) || right - left;
}

const ANY = Object.freeze({ min: -Infinity, max: Infinity });
// 启用的日期行：流水的哪个日期对平盘单的哪个日期、相差天数在 min 到 max 之间才算满足。
function enabledLines(profile, side, level) {
  const lines = profile.dates[side][level];
  return Object.keys(FLOW_DATES).filter((key) => lines[key].enabled).map((key) => {
    const { orderDate, relation, lateDays, earlyDays } = lines[key];
    return { flow: key, order: orderDate === 'value' ? `${side}Value` : orderDate,
      min: relation === 'early' || relation === 'either' ? -earlyDays : 0, max: relation === 'late' || relation === 'either' ? lateDays : 0 };
  });
}

function createGaps(profile) {
  const { direction } = profile;
  const sides = Object.fromEntries(SIDES.map((side) => {
    const exact = enabledLines(profile, side, HIT.EXACT); const fuzzy = enabledLines(profile, side, HIT.FUZZY);
    return [side, { exact, fuzzy, measured: fuzzy.length ? fuzzy : exact }];
  }));
  // 几行里在范围内的取最好的一个，一个都没有为 null。range 不给时各行用自己的范围。日期认不出的行不算（null 参与减法会当成 0）。
  function pick(lines, row, order, range = null) {
    let best = null;
    for (const line of lines) {
      const from = row[line.flow]; const to = order[line.order];
      if (from === null || to === null) continue;
      const gap = from - to;
      const { min, max } = range || line;
      if (gap >= min && gap <= max && (best === null || compareDays(gap, best, direction) < 0)) best = gap;
    }
    return best;
  }
  return {
    // 按日期配：满足任一精准行的为精准，否则满足任一模糊行的为模糊，都不满足为 null。
    rowGap(side, row, order) {
      const { exact, fuzzy } = sides[side];
      const precise = pick(exact, row, order);
      if (precise !== null) return { exact: true, gap: precise };
      const gap = pick(fuzzy, row, order);
      return gap === null ? null : { exact: false, gap };
    },
    // 按字段规则配：相差天数用启用的模糊行算（都停用的用精准行），只受规则自己的天数限制；精准还是模糊仍看精准行。启用的模糊行日期都认不出的为 null，不改用精准行：那个日期没有启用成模糊的，不能拿来放宽。
    ruleGap(side, row, order, { lateDays, earlyDays }) {
      const { exact, measured } = sides[side];
      const gap = pick(measured, row, order, { min: -earlyDays, max: lateDays });
      return gap === null ? null : { exact: pick(exact, row, order) !== null, gap };
    },
    // 按字段规则看相差几天，不管规则的天数（写说明用）。
    ruleDays(side, row, order) {
      const { exact, measured } = sides[side];
      return { exact: pick(exact, row, order) !== null, gap: pick(measured, row, order, ANY) };
    },
    // 不限天数（原主对账ID 相同的）：模糊行的日期都认不出时改用精准行的，启用的日期全都认不出时 gap 为 null。
    freeGap(side, row, order) {
      const { exact, measured } = sides[side];
      return { exact: pick(exact, row, order) !== null, gap: pick(measured, row, order, ANY) ?? pick(exact, row, order, ANY) };
    }
  };
}

// 几行流水合成一笔：每一行都要在范围内，都精准才算精准，相差几天按最晚到账的那一行算。
function combineGaps(list) {
  let combined = null;
  for (const item of list) {
    if (item === null) return null;
    combined = combined === null ? item
      : { exact: combined.exact && item.exact, gap: combined.gap === null || item.gap === null ? null : Math.max(combined.gap, item.gap) };
  }
  return combined;
}

// 两个 { exact, gap } 谁更好（可直接给 sort 用，负数表示 left）：日期认不出的排最后，其余先精准，再同 compareDays。
function better(left, right, direction) {
  if ((left.gap === null) !== (right.gap === null)) return left.gap === null ? 1 : -1;
  if (left.exact !== right.exact) return left.exact ? -1 : 1;
  return left.gap === null ? 0 : compareDays(left.gap, right.gap, direction);
}

// 分几轮配（spec §4.5）：每一轮一个判断函数，收 { exact, gap }。范围逐轮放宽、含前面各轮的；精准的每一轮都算，没有结果（null）或日期认不出的都不算。
function roundsOf(direction, near) {
  const ranges = {
    late: [[0, near], [0, Infinity], [-near, Infinity], [-Infinity, Infinity]],
    early: [[-near, 0], [-Infinity, 0], [-Infinity, near], [-Infinity, Infinity]],
    either: [[-near, near], [-Infinity, Infinity]]
  };
  return ranges[direction].map(([min, max]) => (item) => Boolean(item) && (item.exact || (item.gap !== null && item.gap >= min && item.gap <= max)));
}

// 这一边启用的行用到哪些日期（键同 row、order），给“整列认不出时停下”用。lines 逐行成对列出、去掉重复的：
// 一行的两个日期都有认得出的才算还能用，只看 flow、order 两张清单判断不出来（spec I14）。
function usedDates(profile, side) {
  const lines = new Map([HIT.EXACT, HIT.FUZZY].flatMap((level) => enabledLines(profile, side, level)).map(({ flow, order }) => [`${flow} ${order}`, { flow, order }]));
  const distinct = (key) => [...new Set([...lines.values()].map((line) => line[key]))];
  return { flow: distinct('flow'), order: distinct('order'), lines: [...lines.values()] };
}

module.exports = { dayNumber, dayText, createGaps, combineGaps, better, roundsOf, usedDates };
