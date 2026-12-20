'use strict';

// 没加引号的数字被逗号拆成几格（线下调拨单、表格文件数据处理共用）。
//   csv 没有单元格坐标，各列全靠逗号数出来：1,234.56 没加引号就成了 1 | 234.56 两格，小数逗号的 1234,56 也一样，后面的列全都错位。
//   千分位逗号、小数逗号一个文件只会用其中一种，两种写法分开看。每一行先找出能拼回去的相邻几格，拼回去得到另一种读法：
//   - 拼回去以后，金额列要是金额、空白或占位的「-」，账户列不能是拼出来的数字，币种列不能丢掉原来认得出的币种；
//     小数逗号的读法里，没拼的金额不能带小数点（同一份文件不会两种小数写法都用）；
//   - 比表头多出空列的行：拼回去以后不比表头多，才算像被拆开。这样的行全都像（小数逗号的还要金额列自己是拼出来的、不全是 0），
//     就是多出的列的来历，由调用方整份拒绝；
//   - 其余的行拿不像被拆开的行做参照，比较各列的内容种类（空白、数字、日期、文字），看两种读法哪种与参照更一致。
//     千分位的拼法（1 | 234.56）很少是巧合，拿不准就提示；参照行有 20 行以上、照原样读明显更一致的，或者看得出导出程序会给带逗号的
//     数字加引号的（有加了引号、带逗号的数字，又没有不需要引号却加了的格），不提示。照原样读更一致、只是参照行不够多的，算没把握
//     （序号 2 后面跟着金额 170.87 也会拼成 2,170.87）。
//     小数逗号的拼法（1234 | 56）常常是巧合（金额后面跟着两位数的代码），拼回去明显更一致，或者没有参照行（每一行都像）才提示。
//   更有把握的情形：金额列读到的是带前导零的尾巴（00、05、000，金额不会这样写）、拼回去后成了前一格的小数或千分位，或者币种列
//     原来读到的不是币种、拼回去后是认得的币种，一律算像，小数逗号的读法也不再要求没拼的金额不带小数点；
//     文件里有加了引号的小数逗号数字（"1365,36"），说明用的是小数逗号，小数逗号的拼法就不必非得拼在金额列自己身上。
//   拼回去以后用到的列（relevantColumns：金额、账户、分组、币种）的值没有变的，不算。逐行判断，不留原文（文件可能有上千万行）。

const { normalizeCell } = require('./common');

const THOUSANDS = 0;
const DECIMAL = 1;
const STYLES = [THOUSANDS, DECIMAL];
// 15 位有效数字按印度式（12,34,567.89）最多写成 7 段。
const MAX_PARTS = 7;
// 一行最多看多少种拼法；能拼的地方多到这个程度的行本来就少见。
const MAX_READINGS = 32;
const SUPPRESS_REFERENCE_ROWS = 20;
// 参照行与读法分组的上限：超出的行一律按拿不准处理（千分位提示，小数逗号按没有参照）。
const MAX_GROUPS = 10000;
const PLACEHOLDER = /^(?:[^\p{L}\p{N}]*|n\/?a|nil|null|none)$/iu;
// 加了引号的小数逗号数字（1365,36、1.234,56、-4,5 EUR）。
const DECIMAL_COMMA_NUMBER = /^[-+(]?(?:\d{1,3}(?:\.\d{3})+|\d+),\d{1,2}(?:\s*[-)]|\s*[A-Za-z]{1,3})?$/;
const DATE_LIKE = /^\d{1,4}([-/.])\d{1,2}\1\d{1,4}(?:\D|$)|^\d{1,2}:\d{2}(?:\D|$)/;
const KIND_BITS = Object.freeze({ b: 1, n: 2, d: 4, t: 8 });
const KIND_CHARS = Object.freeze({ 1: 'b', 2: 'n', 4: 'd', 8: 't' });
const BLANK_BIT = KIND_BITS.b;
const PLACEHOLDER_WORD = /^(?:n\/?a|nil|null|none)$/i;

const isDigit = (code) => code >= 48 && code <= 57;
const NEVER = () => false;

// 一格的内容种类：空白（含占位符）、数字、日期、文字。逐行都要算，纯 ASCII 的先按字符判断，省掉 Unicode 正则：
//   占位词最长 4 个字符；日期的第一个分隔符（- / . :）在前 5 个字符里。
function kindBitOf(text) {
  if (text === '') return KIND_BITS.b;
  let hasLetter = false;
  let hasDigit = false;
  let firstOther = -1;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 128) {
      if (PLACEHOLDER.test(text)) return KIND_BITS.b;
      if (/\p{L}/u.test(text)) return KIND_BITS.t;
      return DATE_LIKE.test(text) ? KIND_BITS.d : KIND_BITS.n;
    }
    if (isDigit(code)) hasDigit = true;
    else if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) hasLetter = true;
    else if (firstOther < 0) firstOther = index;
  }
  if (hasLetter) return text.length <= 4 && PLACEHOLDER_WORD.test(text) ? KIND_BITS.b : KIND_BITS.t;
  if (!hasDigit) return KIND_BITS.b;
  const separator = firstOther < 0 ? '' : text[firstOther];
  return firstOther > 0 && firstOther <= 4 && '-/.:'.includes(separator) && DATE_LIKE.test(text) ? KIND_BITS.d : KIND_BITS.n;
}

// 从 column 起的几格按某种写法拼成一个数：[{ parts, text }]。原文里加了引号的格不会是被逗号拆出来的。
function joinsAt(texts, quoted, column, style, isAmountText) {
  const head = texts[column];
  const next = texts[column + 1];
  if (next === undefined || !isDigit(next.charCodeAt(0)) || !isDigit(head.charCodeAt(head.length - 1)) || quoted(column) || quoted(column + 1)) return [];
  // 后一格开头连续几位数字：小数只能是 1–2 位，千分位的一段只能是 2–3 位。
  let lead = 1;
  while (lead < next.length && isDigit(next.charCodeAt(lead))) lead += 1;
  if (style === DECIMAL ? lead > 2 : lead < 2 || lead > 3) return [];
  if (style === DECIMAL) {
    // 1234 | 56、1.234 | 56：前一格末尾是没有多余前导零的整数（可带点分千位），后一格以 1–2 位数字开头。
    const match = /(?:^|[^\d.,])(\d+|\d{1,3}(?:\.\d{3})+)$/.exec(head);
    if (!match || /^0\d/.test(match[1]) || !/^\d{1,2}(?!\d)/.test(next)) return [];
    const text = `${head.slice(0, head.length - match[1].length)}${match[1].replaceAll('.', '')}.${next}`;
    return isAmountText(text) ? [{ parts: 2, text }] : [];
  }
  // 1 | 234.56、1 | 234 | 567.89、印度式 12 | 34 | 567.89：头一格末尾 1–3 位数字（不全是 0），中间各格都是 3 位或都是 2 位，
  //   最后一格以 3 位数字开头。
  const match = /(?:^|\D)(\d{1,3})$/.exec(head);
  if (!match || Number(match[1]) === 0) return [];
  const found = [];
  let middleWidth = 0;
  for (let parts = 2; parts <= MAX_PARTS && column + parts - 1 < texts.length; parts += 1) {
    const last = texts[column + parts - 1];
    if (quoted(column + parts - 1)) break;
    if (/^\d{3}(?!\d)/.test(last)) {
      const text = texts.slice(column, column + parts).join(',');
      if (isAmountText(text)) found.push({ parts, text });
    }
    // 这一格接着当中间的一段：3 位或 2 位，与前面的中间段一样宽。
    if (!/^\d{2,3}$/.test(last) || (middleWidth && last.length !== middleWidth)) break;
    middleWidth = last.length;
  }
  return found;
}

/**
 * amountColumns：金额列；relevantColumns：用到的列（含金额列）；accountColumns：账户列；currencyColumns、isCurrency：币种列与认币种；
 * isAmountText(text)：拼回去的写法是不是金额；keepRows：finish 时给出全部可疑行的行号（线下调拨单逐行提示用）。
 * add(texts, quotedColumns, rowIndex, width)：逐行调用；texts 为各格原文，quotedColumns 为加了引号的列下标（可空），width 为表头列数。
 * finish()：{ everyExtraRowSplit, suspected: { rowCount, rowIndex, rows, firmRows } }。everyExtraRowSplit：比表头多出列的行（至少一行）全都像被拆开；
 *   suspected：其余像被拆开的行数、第一行，keepRows 时还有全部行号 rows 与其中有把握的 firmRows（没把握的只是千分位拼法碰巧对得上）。
 */
function createSplitNumberCheck({
  amountColumns, relevantColumns = amountColumns, accountColumns = [], currencyColumns = [], isAmountText, isCurrency = () => false, keepRows = false
}) {
  const amounts = new Set(amountColumns);
  const states = STYLES.map(() => ({ extraRows: 0, extraSplit: 0, extraNonZero: false, refs: 0, amountRefs: 0, seen: [], nonZero: false }));
  const groups = new Map();
  // 超出分组上限的行一律按有把握算。
  const overflow = { rowCount: 0, rowIndex: 0, rows: keepRows ? [] : null };
  let quotedCommaNumber = false;
  let quotedUnneeded = false;
  let decimalCommaQuoted = false;

  const textOf = (cells, column) => (cells[column] === undefined ? '' : cells[column].text);
  // 拼回去说不说得通；reading.evidence 为上面说的更有把握的情形。
  const fits = (reading, plain, style) => {
    for (const column of amountColumns) {
      const cell = reading.cells[column];
      if (!cell || cell.text === '' || PLACEHOLDER.test(cell.text)) continue;
      // 小数逗号的读法里，加了引号的小数逗号数字（"4,43"）与这种写法一致，就算本模块认不出也照样算金额。
      if (!isAmountText(cell.text) && !(style === DECIMAL && !cell.joined && DECIMAL_COMMA_NUMBER.test(cell.text))) return false;
      if (!cell.joined && (/^0\d{3,}$/.test(cell.text) || (style === DECIMAL && !reading.evidence && /\.\d{1,2}(?!\d)/.test(cell.text)))) return false;
    }
    if (accountColumns.some((column) => reading.cells[column] && reading.cells[column].joined)) return false;
    return !currencyColumns.some((column) => isCurrency(textOf(plain, column)) && !isCurrency(textOf(reading.cells, column)));
  };
  const changes = (reading, plain) => relevantColumns.some((column) => {
    const before = textOf(plain, column);
    const after = textOf(reading, column);
    return before !== after && (!amounts.has(column) || isAmountText(before) || isAmountText(after));
  });
  const kindsOf = (cells, width) => {
    let kinds = '';
    for (let column = 0; column < width; column += 1) kinds += KIND_CHARS[kindBitOf(textOf(cells, column))];
    return kinds;
  };
  // 不像被拆开的行做参照：各列出现过的内容种类。
  const noteReference = (texts, width, styles) => {
    const hasAmount = amountColumns.some((column) => texts[column] !== undefined && texts[column] !== '');
    const bits = [];
    for (let column = 0; column < width; column += 1) bits.push(kindBitOf(texts[column] === undefined ? '' : texts[column]));
    for (const style of styles) {
      const state = states[style];
      state.refs += 1;
      if (hasAmount) state.amountRefs += 1;
      for (let column = 0; column < width; column += 1) state.seen[column] = (state.seen[column] || 0) | bits[column];
    }
  };

  // 一行在某种写法下所有拼法：[{ cells, reduction, tails }]，cells 为拼回去以后的各格（拼出来的格带 joined），tails 为并进前一格的原列。
  //   joins：各列起能拼成的数（joinsAt 的结果，没有的为空）。
  function readingsOf(cells, joins) {
    const readings = [];
    const out = [];
    const tails = [];
    const walk = (index) => {
      if (readings.length >= MAX_READINGS) return;
      if (index >= cells.length) {
        if (tails.length) readings.push({ cells: [...out], reduction: cells.length - out.length, tails: [...tails] });
        return;
      }
      out.push(cells[index]);
      walk(index + 1);
      out.pop();
      for (const { parts, text } of joins[index] || []) {
        out.push({ text, joined: true });
        for (let part = 1; part < parts; part += 1) tails.push(index + part);
        walk(index + parts);
        tails.length -= parts - 1;
        out.pop();
      }
    };
    walk(0);
    return readings;
  }

  function add(rawTexts, quotedColumns, rowIndex, width) {
    const texts = rawTexts.map(normalizeCell);
    const anyQuoted = Boolean(quotedColumns && quotedColumns.length);
    const quoted = anyQuoted ? (column) => quotedColumns.includes(column) : NEVER;
    if (anyQuoted) {
      for (const column of quotedColumns) {
        const text = texts[column] || '';
        if (!quotedCommaNumber && text.includes(',') && isAmountText(text)) quotedCommaNumber = true;
        if (!decimalCommaQuoted && DECIMAL_COMMA_NUMBER.test(text)) decimalCommaQuoted = true;
        if (!quotedUnneeded && !/[,"\r\n]/.test(text)) quotedUnneeded = true;
      }
    }
    const extra = texts.length - width;
    // 先找能拼的地方（前一格以数字结尾、后一格以数字开头、都没加引号）：多数行一处都没有，只做参照。
    const joinsByStyle = [null, null];
    for (let column = 0; column + 1 < texts.length; column += 1) {
      const head = texts[column];
      const next = texts[column + 1];
      if (!head || !next || !isDigit(head.charCodeAt(head.length - 1)) || !isDigit(next.charCodeAt(0)) || quoted(column) || quoted(column + 1)) continue;
      for (const style of STYLES) {
        const found = joinsAt(texts, quoted, column, style, isAmountText);
        if (!found.length) continue;
        if (!joinsByStyle[style]) joinsByStyle[style] = [];
        joinsByStyle[style][column] = found;
      }
    }
    if (extra > 0) {
      states[THOUSANDS].extraRows += 1;
      states[DECIMAL].extraRows += 1;
    }
    if (!joinsByStyle[THOUSANDS] && !joinsByStyle[DECIMAL]) {
      noteReference(texts, width, STYLES);
      return;
    }
    const cells = texts.map((text) => ({ text, joined: false }));
    let plainKinds = null;
    const parts = [];
    const references = [];
    STYLES.forEach((style) => {
      const state = states[style];
      const readings = (joinsByStyle[style] ? readingsOf(cells, joinsByStyle[style]) : []).filter((reading) => {
        reading.evidence = reading.tails.some((column) => amounts.has(column) && /^0\d/.test(texts[column]))
          || currencyColumns.some((column) => !isCurrency(textOf(cells, column)) && isCurrency(textOf(reading.cells, column)));
        return fits(reading, cells, style);
      });
      const joinedAmount = (reading) => amountColumns.some((column) => reading.cells[column] && reading.cells[column].joined);
      const nonZero = (reading) => reading.cells.some((cell) => cell.joined && /[1-9]/.test(cell.text));
      if (extra > 0) {
        const covering = readings.filter((reading) => reading.reduction >= extra
          && (style === THOUSANDS || decimalCommaQuoted || joinedAmount(reading) || reading.evidence));
        if (covering.length) state.extraSplit += 1;
        if (covering.some(nonZero)) state.extraNonZero = true;
      }
      const relevant = readings.filter((reading) => changes(reading.cells, cells));
      if (!relevant.length) {
        references.push(style);
        return;
      }
      plainKinds = plainKinds || kindsOf(cells, width);
      if (style === DECIMAL && relevant.some(nonZero)) state.nonZero = true;
      // 读法的标记：+ 拼在金额列自己身上，! 更有把握的情形。
      parts.push(`${style}:${relevant.map((reading) => `${kindsOf(reading.cells, width)}${joinedAmount(reading) ? '+' : ''}${reading.evidence ? '!' : ''}`).join('/')}`);
    });
    if (references.length) noteReference(texts, width, references);
    if (!parts.length) return;
    const key = `${plainKinds}|${parts.join('|')}`;
    let group = groups.get(key);
    if (!group) {
      if (groups.size >= MAX_GROUPS) {
        if (!overflow.rowCount) overflow.rowIndex = rowIndex;
        overflow.rowCount += 1;
        if (overflow.rows) overflow.rows.push(rowIndex);
        return;
      }
      group = { key, rowCount: 0, rowIndex, rows: keepRows ? [] : null };
      groups.set(key, group);
    }
    group.rowCount += 1;
    if (group.rows) group.rows.push(rowIndex);
  }

  // 各列的内容种类与参照不一致的数目：[种类不同, 空白与否不同]。没有参照的列不算。
  const conflicts = (kinds, seen) => {
    let type = 0;
    let blank = 0;
    for (let column = 0; column < kinds.length; column += 1) {
      const mask = seen[column] || 0;
      const bit = KIND_BITS[kinds[column]];
      if (!mask || (mask & bit)) continue;
      if (bit === BLANK_BIT || mask === BLANK_BIT) blank += 1;
      else type += 1;
    }
    return [type, blank];
  };
  const fewer = (left, right) => left[0] < right[0] || (left[0] === right[0] && left[1] < right[1]);

  // 一组行像不像被拆开：0 不像，1 像但没把握，2 有把握。
  function suspicionOf(group) {
    const [plainKinds, ...parts] = group.key.split('|');
    return Math.max(...parts.map((part) => {
      const style = Number(part[0]);
      const state = states[style];
      const readings = part.slice(2).split('/');
      if (readings.some((reading) => reading.endsWith('!'))) return 2;
      const plain = conflicts(plainKinds, state.seen);
      const best = readings.map((reading) => conflicts(reading.replace(/[+!]+$/, ''), state.seen)).reduce((left, right) => (fewer(right, left) ? right : left));
      if (style === THOUSANDS) {
        if ((state.refs >= SUPPRESS_REFERENCE_ROWS && fewer(plain, best)) || (quotedCommaNumber && !quotedUnneeded && !fewer(best, plain))) return 0;
        return fewer(plain, best) ? 1 : 2;
      }
      return fewer(best, plain) || (state.amountRefs === 0 && state.nonZero && (decimalCommaQuoted || readings.some((reading) => reading.endsWith('+')))) ? 2 : 0;
    }));
  }

  function finish() {
    const everyExtraRowSplit = STYLES.some((style) => {
      const state = states[style];
      return state.extraRows > 0 && state.extraSplit === state.extraRows && (style === THOUSANDS || state.extraNonZero);
    });
    const suspected = {
      rowCount: overflow.rowCount, rowIndex: overflow.rowCount ? overflow.rowIndex : 0,
      rows: keepRows ? new Set(overflow.rows) : null, firmRows: keepRows ? new Set(overflow.rows) : null
    };
    for (const group of groups.values()) {
      const level = suspicionOf(group);
      if (!level) continue;
      if (!suspected.rowCount || group.rowIndex < suspected.rowIndex) suspected.rowIndex = group.rowIndex;
      suspected.rowCount += group.rowCount;
      if (group.rows) group.rows.forEach((row) => { suspected.rows.add(row); if (level === 2) suspected.firmRows.add(row); });
    }
    return { everyExtraRowSplit, suspected };
  }

  return { add, finish };
}

module.exports = { createSplitNumberCheck };
