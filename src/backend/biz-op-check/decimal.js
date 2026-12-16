'use strict';

// 规范十进制文本（canonicalizeDecimal 的输出：无多余的零、负零写作 0）上的精确运算。
// 规范写法与数值一一对应，所以相等可以直接比较文本；加减与大小比较换成 BigInt 定点数，不经浮点。
const { canonicalizeDecimal } = require('../../main-process/financial-decimal');

function units(value) {
  const negative = value.charCodeAt(0) === 45;
  const unsigned = negative ? value.slice(1) : value;
  const dot = unsigned.indexOf('.');
  const scale = dot < 0 ? 0 : unsigned.length - dot - 1;
  const magnitude = BigInt(dot < 0 ? unsigned : unsigned.slice(0, dot) + unsigned.slice(dot + 1));
  return [negative ? -magnitude : magnitude, scale];
}
function render(value, scale) {
  if (value === 0n) return '0';
  const negative = value < 0n;
  let digits = (negative ? -value : value).toString();
  if (scale > 0) {
    digits = digits.padStart(scale + 1, '0');
    let end = digits.length;
    while (end > digits.length - scale && digits.charCodeAt(end - 1) === 48) end -= 1;
    const point = digits.length - scale;
    digits = end === point ? digits.slice(0, point) : `${digits.slice(0, point)}.${digits.slice(point, end)}`;
  }
  return negative ? `-${digits}` : digits;
}
function aligned(left, right) {
  const [a, sa] = units(left); const [b, sb] = units(right);
  if (sa === sb) return [a, b, sa];
  return sa > sb ? [a, b * 10n ** BigInt(sa - sb), sa] : [a * 10n ** BigInt(sb - sa), b, sb];
}
function add(left, right) { const [a, b, scale] = aligned(left, right); return render(a + b, scale); }
function subtract(left, right) { const [a, b, scale] = aligned(left, right); return render(a - b, scale); }
function compare(left, right) { const [a, b] = aligned(left, right); return a < b ? -1 : a > b ? 1 : 0; }
function absolute(value) { return value.charCodeAt(0) === 45 ? value.slice(1) : value; }

// 逐项累加：只在出现更多小数位时放大已有合计。
class DecimalSum {
  constructor() { this.value = 0n; this.scale = 0; }
  add(canonical, sign = 1n) {
    const [value, scale] = units(canonical);
    if (scale > this.scale) { this.value *= 10n ** BigInt(scale - this.scale); this.scale = scale; }
    this.value += sign * (scale === this.scale ? value : value * 10n ** BigInt(this.scale - scale));
    return this;
  }
  toString() { return render(this.value, this.scale); }
}

module.exports = { canonicalizeDecimal, add, subtract, compare, absolute, DecimalSum };
