'use strict';

// v3.2.33：文件名自然排序——连续数字按数值比（2 在 10 前面），其余按不分大小写的字符顺序；
//   文件名相同再按完整路径，保证同一批文件每次的处理顺序一致。

const path = require('node:path');

function tokenize(text) {
  return String(text).normalize('NFC').toLowerCase().match(/\d+|\D+/g) || [];
}

function compareDigits(left, right) {
  const a = left.replace(/^0+(?=\d)/, '');
  const b = right.replace(/^0+(?=\d)/, '');
  if (a.length !== b.length) return a.length - b.length;
  if (a !== b) return a < b ? -1 : 1;
  return left.length - right.length;
}

function compareNatural(left, right) {
  const a = tokenize(left);
  const b = tokenize(right);
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const x = a[index];
    const y = b[index];
    if (x === y) continue;
    const xDigit = x.charCodeAt(0) >= 48 && x.charCodeAt(0) <= 57;
    const yDigit = y.charCodeAt(0) >= 48 && y.charCodeAt(0) <= 57;
    if (xDigit && yDigit) {
      const result = compareDigits(x, y);
      if (result !== 0) return result;
      continue;
    }
    return x < y ? -1 : 1;
  }
  if (a.length !== b.length) return a.length - b.length;
  const rawLeft = String(left);
  const rawRight = String(right);
  return rawLeft === rawRight ? 0 : (rawLeft < rawRight ? -1 : 1);
}

function sortFilePathsNaturally(filePaths) {
  return [...filePaths].sort((left, right) => (
    compareNatural(path.basename(left), path.basename(right)) || compareNatural(left, right)
  ));
}

module.exports = { compareNatural, sortFilePathsNaturally };
