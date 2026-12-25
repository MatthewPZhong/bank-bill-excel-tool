'use strict';

// 平盘资金性质校验·FundType 的两套写法（🔴 资金口径，spec §4.2）。
// 每种资金性质有普通值与换汇值。读入时去掉空白、不分大小写，资金对账与旧平盘模块的写法都认；写出用资金对账的写法。
const SOURCE = Object.freeze({ TRANSFER: 'transfer', INBOUND: 'inbound', OUTBOUND: 'outbound', PAYOUT: 'payout', ACCOUNT: 'account', NONE: '', SELF: 'self' });
// 流水的借贷方向：1 入（Credit）｜2 出（Debit）｜3 判不出、但 Debit 不为 0｜0 判不出。
const DIRECTION = Object.freeze({ UNKNOWN: 0, CREDIT: 1, DEBIT: 2, DEBIT_ONLY_KNOWN: 3 });

const family = (key, label, plain, fx, source, directions, extraFx = []) => Object.freeze({ key, label, plain, fx, source,
  directions: directions ? Object.freeze(directions) : null, extraFx: Object.freeze(extraFx) });
const CREDIT = [DIRECTION.CREDIT];
const DEBIT = [DIRECTION.DEBIT];
const FAMILIES = Object.freeze([
  family('transfer-in', '调拨入', 'FundTransfer-in', 'Fundtransfer-in&FX', SOURCE.TRANSFER, CREDIT, ['Fundtransfer-in&FX-split']),
  family('transfer-out', '调拨出', 'FundTransfer-out', 'Fundtransfer-out&FX', SOURCE.TRANSFER, DEBIT, ['Fundtransfer-out&FX-split']),
  family('inbound', '入账', 'Inbound', 'Inbound&FX', SOURCE.INBOUND, CREDIT),
  family('wire-return', '退票入账', 'Wire Return', 'WireReturn&FX', SOURCE.INBOUND, CREDIT),
  family('outbound', '出账', 'outbound', 'Outbound&FX', SOURCE.OUTBOUND, DEBIT),
  family('ach-return', 'Ach 退回', 'Ach Return', 'AchReturn&FX', SOURCE.OUTBOUND, DEBIT),
  // 测试付款只要求 Debit 不为 0（沿用旧模块）。
  family('test', '测试付款', 'Test', 'Test&FX', SOURCE.PAYOUT, [DIRECTION.DEBIT, DIRECTION.DEBIT_ONLY_KNOWN]),
  family('others', '其他', 'Others', 'Others&FX', SOURCE.ACCOUNT, null),
  family('revenue-clear', '收入清分', 'Revenue Clear', 'Revenue Clear&FX', SOURCE.ACCOUNT, null),
  family('treasury-fund', 'Treasury 拨款', 'From TREASURY FUND', 'From TREASURY FUND&FX', SOURCE.ACCOUNT, null),
  family('reversal', '冲正', 'Reversal', 'Reversal&FX', SOURCE.NONE, null),
  family('fx-buy', '换汇买入', null, 'FX-buy', SOURCE.SELF, null),
  family('fx-sell', '换汇卖出', null, 'FX-sell', SOURCE.SELF, null)
]);
const FAMILY_BY_KEY = new Map(FAMILIES.map((item) => [item.key, item]));

const typeKey = (value) => String(value ?? '').replace(/\s+/g, '').toLowerCase();
const STATE = Object.freeze({ PLAIN: 'plain', FX: 'fx', UNKNOWN_FX: 'unknown-fx', OTHER: 'other' });

const BY_TYPE = new Map();
for (const item of FAMILIES) {
  if (item.plain) BY_TYPE.set(typeKey(item.plain), { family: item, state: STATE.PLAIN });
  for (const fx of [item.fx, ...item.extraFx]) BY_TYPE.set(typeKey(fx), { family: item, state: STATE.FX });
}
for (const entry of BY_TYPE.values()) Object.freeze(entry);
const UNKNOWN_FX = Object.freeze({ family: null, state: STATE.UNKNOWN_FX });
const OTHER = Object.freeze({ family: null, state: STATE.OTHER });

// FundType 属于哪种资金性质、是普通值还是换汇值。带 &FX 却不认识的单独标出（不能当成普通值放过）。
function classifyType(value) {
  const key = typeKey(value);
  return BY_TYPE.get(key) || (key.includes('&fx') ? UNKNOWN_FX : OTHER);
}
const isTransfer = (item) => Boolean(item) && item.source === SOURCE.TRANSFER;
// FundType 说的是调拨的哪一边：调拨入 1、调拨出 2，不是调拨为 0。
const transferDirection = (item) => (isTransfer(item) ? item.directions[0] : 0);

// “不开启校验”下拉的选项：枚举模板的值与各性质的普通值、换汇值；同一个值的两种写法合成一项，用资金对账的写法。调拨类始终校验，不列出。
function skipOptions(enumValues) {
  const options = new Map();
  const add = (value) => {
    const { family: item, state } = classifyType(value);
    if (!typeKey(value) || isTransfer(item) || options.has(typeKey(value))) return;
    options.set(typeKey(value), item ? (state === STATE.PLAIN ? item.plain : item.extraFx.find((fx) => typeKey(fx) === typeKey(value)) || item.fx) : String(value).trim());
  };
  for (const item of FAMILIES) { if (item.plain) add(item.plain); add(item.fx); }
  for (const value of enumValues || []) add(value);
  return [...options.values()];
}
// 回导调整时认不认识一个 FundType：认识则返回写出用的写法（枚举模板里的其他值按模板的写法），不认识返回 null。
function canonicalType(value, enumValues) {
  const { family: item, state } = classifyType(value);
  if (item) return state === STATE.PLAIN ? item.plain : item.extraFx.find((fx) => typeKey(fx) === typeKey(value)) || item.fx;
  const known = (enumValues || []).find((entry) => typeKey(entry) === typeKey(value));
  return typeKey(value) && known ? String(known).trim() : null;
}

module.exports = { SOURCE, DIRECTION, STATE, FAMILIES, FAMILY_BY_KEY, typeKey, classifyType, isTransfer, transferDirection, skipOptions, canonicalType };
