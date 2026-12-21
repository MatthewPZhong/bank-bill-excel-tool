'use strict';

// 线下调拨单制作：账单单元格的读取值与逐格标记（readers.js）→ 取值用的状态。过滤、映射都用这一份判断。
//   value：读取值（日期按它算）；amount：金额按它算，没有时同 value；text：账号、流水号等按单元格显示的补零或分段写法，没有时同 value；
//   unreadable：读不出或无法核对，用到即整批不生成；blankFormula：公式没有计算结果；
//   amountProblem：当金额用时不是数字；accountProblem：当账号用时无法确认；accountUncertain：显示可能与数值不同，当账号用时提示；
//   displayProblem：说不准账单里显示的是哪种写法，用来过滤时也无法确认。

const { isUnverifiedLongNumber, normalizeCell } = require('../file-service/common');
const { canonicalDecimal, expandExponent, losesDigits } = require('./values');

const NO_SOURCE_TEXT = '读不出单元格原文';
const LONG_NUMBER = '是超长数字，文件里没有可核对的原值，请让该列以文本格式导出';
const UNVERIFIED_NUMBER = '是数值，但工作表的写法无法核对它的原文，可能已被舍入或读错；请用 Excel 打开核对后另存为 xlsx 再导入';
const BROKEN_TEXT = '里有无法识别的字符，文件的编码可能不对';
const REPLACEMENT_CHARACTER = '\uFFFD';

const hasBrokenText = (value) => typeof value === 'string' && value.includes(REPLACEMENT_CHARACTER);

// 文本型账单（CSV、网页表格）：数值由读取库从显示文本推断（00123 读成 123），一律换回单元格原文；拿不到原文的标成读不出。
//   以 +、- 开头的文字（-$100.00、-100.00 USD、- 转账）读取库按公式标记，但文件里写的就是这段原文，照原文取。
function resolveTextCell(value, facts, rowMark) {
  if (rowMark && rowMark.unknownValue !== undefined) return { value, unreadable: NO_SOURCE_TEXT };
  if (typeof facts.sourceText === 'string') return { value: facts.sourceText };
  if (facts.unknownValue !== undefined && !facts.excelTextConstant) {
    const signed = facts.unknownValue === '公式' && typeof value === 'string' && /^\s*[+-]/.test(value);
    return signed ? { value } : { value, unreadable: NO_SOURCE_TEXT };
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value instanceof Date) return { value, unreadable: NO_SOURCE_TEXT };
  return { value };
}

// 按科学计数法显示的就是这个数值（位数可以少）。格式里固定加的 E（"1E"0000 把 1234 显示成 1E1234）数值对不上，不算。
function isScientificDisplay(shown, valueText) {
  const match = /^\d+(?:\.(\d*))?E([+-]?\d+)$/i.exec(shown);
  if (!match || !Number.isFinite(Number(shown))) return false;
  const lastDigitUnit = 10 ** (Number(match[2]) - (match[1] || '').length);
  return Math.abs(Number(shown) - Number(valueText)) <= lastDigitUnit * 0.500001;
}

// 数值单元格按数字格式显示的样子与数值的关系：
//   千分位、末尾补 0、科学计数法（1.23E+03、1.23E3、12.3E+3）只是写法不同 → 以数值为准；
//   补零或用空格、横线分段（1234 显示为 001234、0000 1234）→ 账号以显示为准；其余（加了前缀、被舍入等）→ 说不准是哪一个。
//   读取值是按文件原文还原的长数字（字符串）时，显示文本仍按舍入后的数值生成，补零显示要与原文逐位相同才采用。
function numberDisplay(value, facts) {
  if (typeof facts.numberFormatText !== 'string' || typeof facts.numberValueText !== 'string') return {};
  const shown = facts.numberFormatText.trim();
  const ungrouped = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(shown) ? shown.replaceAll(',', '') : shown;
  if (ungrouped.replace(/\.0+$/, '') === facts.numberValueText || isScientificDisplay(shown, facts.numberValueText)) return {};
  const exact = typeof value === 'string' ? value : facts.numberValueText;
  if (/^\d(?:[\d\s-]*\d)?$/.test(shown) && shown.replace(/[\s-]/g, '').replace(/^0+(?=\d)/, '') === exact) return { text: shown };
  return { mismatch: shown };
}

function resolveNumberCell(value, facts) {
  const advice = '无法确认账号，请把该列设为文本格式';
  // 原生日期格（t="d"）：不论数字格式是什么，值都是由日期换算来的序号，按日期取值以外都不能用。
  if (facts.nativeDate) {
    return { value, amountProblem: '是日期，不是金额', accountProblem: `是日期，${advice}` };
  }
  const state = { value };
  // Excel 会把 1.12 这样的内容自动改成日期，存的是日期序号 46357。
  if (facts.dateNumberFormat) {
    const shown = facts.numberFormatUnrendered ? `是数值 ${normalizeCell(value)}` : `显示为「${normalizeCell(facts.numberFormatText ?? value)}」`;
    state.amountProblem = `${shown}，格式是日期或时间，不是金额`;
    state.accountProblem = `${shown}，格式是日期或时间，${advice}`;
  }
  const literal = typeof facts.numberLiteral === 'string' ? canonicalDecimal(expandExponent(facts.numberLiteral)) : '';
  // 文件里的原文读成数值时丢了位数：金额按原文核对，由位数检查拦下。
  if (literal && typeof value === 'number' && losesDigits(literal, value)) state.amount = literal;
  if (state.accountProblem) return state;
  const { text, mismatch } = numberDisplay(value, facts);
  const otherFormat = facts.inheritedNumberFormat || facts.conditionalNumberFormat;
  if (mismatch !== undefined) {
    state.accountProblem = `是数值 ${normalizeCell(value)}，按单元格格式显示为「${mismatch}」，${advice}`;
  } else if (facts.numberFormatUnrendered) {
    state.accountProblem = `是数值 ${normalizeCell(value)}，读不出它按单元格格式显示的内容，${advice}`;
  } else if (literal.includes('.') || (typeof value === 'number' && !Number.isInteger(value))) {
    state.accountProblem = `是带小数的数值 ${literal || value}，${advice}`;
  } else if (text !== undefined && otherFormat) {
    state.displayProblem = `是数值 ${normalizeCell(value)}，单元格格式显示为「${text}」，但样式或条件格式可能改变它的显示，${advice}`;
    state.accountProblem = state.displayProblem;
  } else if (text !== undefined) {
    state.text = text;
  } else if (otherFormat) {
    state.accountUncertain = true;
  }
  return state;
}

function resolveSourceCell(value, mark, rowMark, textInferredValues) {
  const facts = mark && typeof mark === 'object' ? mark : {};
  const excelError = facts.excelError ?? facts.formulaError;
  if (excelError !== undefined) return { value: '', unreadable: `是 Excel 错误值 ${excelError}` };
  if (hasBrokenText(value) || hasBrokenText(facts.sourceText)) return { value, unreadable: BROKEN_TEXT };
  if (textInferredValues) return resolveTextCell(value, facts, rowMark);
  if (facts.unknownFormula !== undefined && normalizeCell(value) === '') return { value: '', blankFormula: true };
  if (facts.unknownValue !== undefined) return { value, unreadable: `的${facts.unknownValue}` };
  if (isUnverifiedLongNumber(value)) return { value, unreadable: LONG_NUMBER };
  // 读取库按 parseFloat 取值（<v>1,234.56</v> 读成 1，999999999999999.99 读成 1000000000000000），原文核对不了就不当成原值。
  if (facts.numberLiteralUnverified === true) return { value, unreadable: UNVERIFIED_NUMBER };
  return resolveNumberCell(value, facts);
}

module.exports = { resolveSourceCell };
