'use strict';

// 业务OP校验：区间 (S,E] 按业务键（BU，账户号，币种）核对。纯函数，口径同 v3.2.7 compute-group.js（净额版），
// 唯一偏离：「异常说明」只列原因，不再写「详见核对说明:行号」（spec §6 D5）。
const { REASONS, DESCRIPTION_FIELDS, TOLERANCE } = require('./definitions');
const { subtract, compare, absolute, DecimalSum } = require('./decimal');

// 与 SQLite BINARY（UTF-8 字节序）一致的字符串比较：代理对（U+10000 以上）排在 U+E000–U+FFFF 之后。
function compareUtf8(left, right) {
  if (left === right) return 0;
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    let a = left.charCodeAt(index); let b = right.charCodeAt(index);
    if (a !== b) {
      if (a >= 0xD800 && b >= 0xD800) {
        a = a >= 0xE000 ? a - 0x800 : a + 0x2000;
        b = b >= 0xE000 ? b - 0x800 : b + 0x2000;
      }
      return a < b ? -1 : 1;
    }
  }
  return left.length < right.length ? -1 : left.length > right.length ? 1 : 0;
}
function compareKey(left, right) { return compareUtf8(left.account, right.account) || compareUtf8(left.currency, right.currency); }

function isoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : date;
}
// (S,E] 的逐日清单；S 必须早于 E。
function intervalDates(startDate, endDate) {
  const start = isoDate(startDate); const end = isoDate(endDate);
  if (!start || !end || start >= end) throw Object.assign(new Error('起始日期须早于终止日期'), { code: 'BIZOP_INTERVAL_INVALID' });
  const dates = [];
  for (let time = start.getTime() + 86400000; time <= end.getTime(); time += 86400000) dates.push(new Date(time).toISOString().slice(0, 10));
  return dates;
}

// 各来源都按（账户号，币种）的 UTF-8 字节序给出行；按键归并成组。来源乱序时报错，避免同一键被拆成两组。
function* mergeKeys(sources) {
  const heads = sources.map(({ role, rows }) => {
    const iterator = rows[Symbol.iterator]();
    return { role, iterator, next: iterator.next(), last: null };
  });
  const advance = (head) => {
    head.last = head.next.value;
    head.next = head.iterator.next();
    if (!head.next.done && compareKey(head.last, head.next.value) > 0) {
      throw Object.assign(new Error('数据文件未按业务键排序'), { code: 'BIZOP_SOURCE_ORDER_INVALID' });
    }
  };
  for (;;) {
    let min = null;
    for (const head of heads) if (!head.next.done && (min === null || compareKey(head.next.value, min) < 0)) min = head.next.value;
    if (min === null) return;
    const group = { account: min.account, currency: min.currency, start: [], end: [], flows: [] };
    for (const head of heads) {
      while (!head.next.done && head.next.value.account === group.account && head.next.value.currency === group.currency) {
        group[head.role].push(head.next.value);
        advance(head);
      }
    }
    yield group;
  }
}

// 一端（起始或终止）的 OP 观察：行数、余额（不同即冲突）、BU 显示值、各描述字段的不同值（空值算一个值）。
function observeSide(rows) {
  const side = { count: rows.length, balance: null, balanceConflict: false, bu: null,
    descriptions: Object.fromEntries(DESCRIPTION_FIELDS.map((field) => [field, new Set()])) };
  for (const row of rows) {
    if (side.bu === null || compareUtf8(row.bu_display, side.bu) < 0) side.bu = row.bu_display;
    if (side.balance === null) side.balance = row.end_balance;
    else if (side.balance !== row.end_balance) side.balanceConflict = true;
    for (const field of DESCRIPTION_FIELDS) side.descriptions[field].add(row[field] || null);
  }
  return side;
}
function sameSet(left, right) {
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

// group：mergeKeys 的一组；start / end 行为 { bu_display, end_balance, entity, customer_no, account_type }，
// flows 为当日汇总 { bu_display, incoming, outgoing }。金额均为规范十进制文本。
function computeKey(group, { startDate, endDate }) {
  const start = observeSide(group.start);
  const end = observeSide(group.end);
  const incoming = new DecimalSum(); const outgoing = new DecimalSum();
  let flowBu = null;
  for (const flow of group.flows) {
    incoming.add(flow.incoming); outgoing.add(flow.outgoing);
    if (flowBu === null || compareUtf8(flow.bu_display, flowBu) < 0) flowBu = flow.bu_display;
  }
  const flowIn = incoming.toString(); const flowOut = outgoing.toString();
  const chosen = end.count ? end : start.count ? start : null;
  const startBalance = start.count && !start.balanceConflict ? start.balance : null;
  const endBalance = end.count && !end.balanceConflict ? end.balance : null;
  const totalFlow = subtract(flowIn, flowOut);
  const reverseEnd = endBalance === null ? null : subtract(endBalance, totalFlow);
  const difference = startBalance === null || reverseEnd === null ? null : subtract(startBalance, reverseEnd);
  const amountStatus = difference === null ? '无法计算' : compare(absolute(difference), TOLERANCE) > 0 ? '金额不平' : '金额相等';
  const multiple = start.count >= 2 || end.count >= 2;
  const descriptionConflict = (side) => DESCRIPTION_FIELDS.some((field) => side.descriptions[field].size > 1);
  const condition = { AMOUNT_MISMATCH: amountStatus === '金额不平', MISSING_BOTH_OP: !start.count && !end.count,
    MISSING_START_OP: !start.count && end.count > 0, MISSING_END_OP: start.count > 0 && !end.count,
    START_BALANCE_CONFLICT: start.balanceConflict, END_BALANCE_CONFLICT: end.balanceConflict, MULTIPLE_OP: multiple,
    DESCRIPTION_CHANGED: start.count > 0 && end.count > 0
      && DESCRIPTION_FIELDS.some((field) => !sameSet(start.descriptions[field], end.descriptions[field])),
    START_DESCRIPTION_CONFLICT: descriptionConflict(start), END_DESCRIPTION_CONFLICT: descriptionConflict(end) };
  let reasonBits = 0;
  const labels = [];
  REASONS.forEach(([code, label], index) => { if (condition[code]) { reasonBits |= 1 << index; labels.push(label); } });
  const described = (field) => {
    const values = chosen?.descriptions[field];
    return values && values.size === 1 ? values.values().next().value : null;
  };
  const presence = Boolean(start.count) === Boolean(end.count) ? null
    : `${startDate}${start.count ? '有' : '无'}，${endDate}${end.count ? '有' : '无'}`;
  const values = [chosen?.bu || flowBu, described('entity'), described('customer_no'), group.account, described('account_type'),
    group.currency, startDate, startBalance, endDate, endBalance, flowIn, flowOut, totalFlow, reverseEnd, difference, presence,
    multiple ? '是' : '否', [amountStatus, ...labels.filter((label) => label !== '金额不平')].join('；'),
    labels.length ? labels.join('；') : null];
  return { values, reasonBits };
}

function reasonCodes(reasonBits) { return REASONS.filter((_, index) => reasonBits & (1 << index)).map(([code]) => code); }

module.exports = { compareUtf8, compareKey, intervalDates, mergeKeys, computeKey, reasonCodes };
