// 十进制写法（v3.2.24 余额校验）：余额按数值保存，原文的位数超出数值能精确保存的范围时（100000000000000.01 存成 …00.02）
//   原文与数值不是同一个数。canonicalDecimalText 把带正负号、小数、指数的写法规整成不带指数的十进制写法（去掉前导 0、
//   小数末尾的 0）；写法无法识别时返回 null。decimalTextOfNumber 是数值的规整写法（String 对很大、很小的数用指数表示）。
function canonicalDecimalText(text) {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d{1,4}))?$/.exec(String(text === null || text === undefined ? '' : text).trim());
  if (!match || (match[2] === '' && !match[3])) return null;
  const [, sign, integerDigits, fractionDigits = '', exponentText = '0'] = match;
  let digits = `${integerDigits}${fractionDigits}`;
  let pointIndex = integerDigits.length + Number(exponentText);
  if (pointIndex < 0) {
    digits = `${'0'.repeat(-pointIndex)}${digits}`;
    pointIndex = 0;
  }
  if (pointIndex > digits.length) digits = `${digits}${'0'.repeat(pointIndex - digits.length)}`;
  const integer = digits.slice(0, pointIndex).replace(/^0+/, '') || '0';
  const fraction = digits.slice(pointIndex).replace(/0+$/, '');
  const body = fraction ? `${integer}.${fraction}` : integer;
  return body === '0' || sign !== '-' ? body : `-${body}`;
}

function decimalTextOfNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? canonicalDecimalText(String(value)) : null;
}

// 原文与数值是同一个十进制数（数值保存了原文的全部位数）
function isLosslessDecimalText(text, value) {
  const expected = canonicalDecimalText(text);
  return expected !== null && expected === decimalTextOfNumber(value);
}

module.exports = {
  canonicalDecimalText,
  decimalTextOfNumber,
  isLosslessDecimalText
};
