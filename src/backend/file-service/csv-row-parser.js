'use strict';

// CSV 增量解析：把文本分多次喂入，逐行回调，不要求整份文本同时在内存里。
//
// 解析规则与 readers.js 的 parseCsvText 相同（宽松引号：引号可出现在字段任意位置，引号内 "" 表示一个引号；
//   逗号分隔；\r\n、\n、单独的 \r 都结束一行；文本结束时最后一格非空或该行已有其他格才成行）。
//   tests/unit/backend/csv-row-parser.test.js 对同一文本在任意切分下与 parseCsvText 逐行比对。
//
// 与 parseCsvText 的差别只有两处需要跨块等待的判断：
//   - 引号内遇到块尾的 "：要看下一个字符才知道是 "" 还是引号结束；
//   - 引号外遇到块尾的 \r：要看下一个字符才知道是不是 \r\n。
//   这两种情况把该字符留到下一块（或 end()）再处理。
//
// 不提供 parseCsvText 的 withSources / withDisplayText（重复账单过滤、网银账单生成专用），那些路径仍用整文件解析。

const { FileValidationError, isRowMeaningful } = require('./common');

const CSV_DELIMITER_OR_BREAK = /[,\r\n]/;
// 引号前允许的内容：空白与一个 =（="00123" 是让 Excel 按文本显示的写法）。
const CSV_QUOTE_LEAD = /^\s*=?\s*$/;

// onRow(cells, quotedColumns)：每行同步回调一次，cells 为字符串数组；quotedColumns 为写了引号的列下标（升序），只在提供 onQuoteError
//   时才有，这一行一个引号都没有时为 null。blankrows 为 false 时不回调没有有效内容的行（与 parseCsvText 一致）。
// maxRecordChars / onRecordTooLong：一条记录的原文（不含行尾换行）超过这么多字符时调用 onRecordTooLong(字符数)，
//   由它抛错中止；不提供时不限制。两处核对：每行交付之前（结果不随分块位置变化——超限的行与它的换行落在
//   同一块里也会被拒绝），以及每次 push 结束时对尚未结束的记录（未闭合的引号会把其后的全部内容并进一个字段，
//   不等到行尾就拒绝，文件的剩余部分不会累积在内存里）。
// onQuoteError({ recordNumber, reason })：不提供时引号照旧宽松处理；提供时，遇到会把逗号或换行并进一格、读法又有歧义的
//   引号就调用，由它抛错中止（否则后面的列、整行会悄悄并进这一格，行数与列数都看不出来）：
//   - unclosed：文本结束时引号还没关闭；
//   - stray：引号里有逗号或换行，但它不是从字段开头打开的，或关闭后同一格里还有别的文字。Excel 把文字中间的引号当普通字符，
//     分出来的列、行与这里不同。没有夹着逗号与换行的引号（SALE 2" X"）不影响分列，不算。
//   recordNumber：第几条记录（含空行，从 1 起），与用 Excel 打开时的行号一致。
function createCsvRowParser({ onRow, blankrows = false, maxRecordChars = Infinity, onRecordTooLong, onQuoteError } = {}) {
  if (typeof onRow !== 'function') throw new TypeError('createCsvRowParser 需要 onRow 回调');
  if (maxRecordChars !== Infinity && (!Number.isSafeInteger(maxRecordChars) || maxRecordChars < 1 || typeof onRecordTooLong !== 'function')) {
    throw new TypeError('createCsvRowParser 的记录长度上限需要正整数与 onRecordTooLong 回调');
  }
  // 当前未结束的记录在之前各次 push 里已经消耗的字符数（不含留到下一块的 pending：它在下一块里计数）。
  let carriedChars = 0;
  let pending = '';
  let current = [];
  let parts = [];
  let inQuotes = false;
  let ended = false;
  const strictQuotes = typeof onQuoteError === 'function';
  let recordCount = 0;
  // 以下只在 strictQuotes 时使用，都是当前字段的情况：已打开过几段引号、最近一段的引号前是否干净、里面有没有逗号或换行，
  //   夹着逗号或换行的那一段关闭后内容从 parts 的第几段起（-1 为没有这样的一段），以及是否已确定有歧义。
  let quoteCount = 0;
  let quoteLeadClean = true;
  let quoteHasBreak = false;
  let quoteTailFrom = -1;
  let quoteAmbiguous = false;
  // 当前记录里写了引号的列。
  let quotedColumns = null;

  const emit = (row) => {
    recordCount += 1;
    const quoted = quotedColumns;
    quotedColumns = null;
    if (blankrows || isRowMeaningful(row)) onRow(row, quoted);
  };
  const noteQuoteOpen = () => {
    if (quoteTailFrom >= 0) quoteAmbiguous = true;
    quoteLeadClean = quoteCount === 0 && CSV_QUOTE_LEAD.test(parts.join(''));
    quoteCount += 1;
    quoteHasBreak = false;
  };
  const noteQuotedText = (text) => {
    if (!quoteHasBreak && CSV_DELIMITER_OR_BREAK.test(text)) quoteHasBreak = true;
  };
  const noteQuoteClose = () => {
    if (!quoteHasBreak) return;
    if (!quoteLeadClean) quoteAmbiguous = true;
    quoteTailFrom = parts.length;
  };
  const checkFieldQuotes = () => {
    if (quoteCount === 0) return;
    if (!quotedColumns) quotedColumns = [];
    quotedColumns.push(current.length);
    if (quoteAmbiguous || (quoteTailFrom >= 0 && parts.slice(quoteTailFrom).join('').trim() !== '')) {
      onQuoteError({ recordNumber: recordCount + 1, reason: 'stray' });
    }
    quoteCount = 0;
    quoteTailFrom = -1;
    quoteAmbiguous = false;
  };

  function consume(content, final) {
    let i = 0;
    let start = 0;
    // 本次内容里当前记录的起点；本次还没有结束过任何一行时为 -1（当前记录从之前的 push 延续而来）。
    let recordStart = -1;
    const finishCell = () => {
      parts.push(content.slice(start, i));
      if (strictQuotes) checkFieldQuotes();
      const value = parts.join('');
      parts = [];
      return value;
    };
    // end：当前记录在本次内容里的结束位置（不含行尾换行）。
    const assertRecordWithinLimit = (end) => {
      const chars = recordStart < 0 ? carriedChars + end : end - recordStart;
      if (chars > maxRecordChars) onRecordTooLong(chars);
    };
    const length = content.length;
    while (i < length) {
      const ch = content[i];
      if (inQuotes) {
        if (ch === '"') {
          if (i + 1 >= length && !final) break;
          if (strictQuotes) noteQuotedText(content.slice(start, i));
          if (content[i + 1] === '"') {
            parts.push(content.slice(start, i), '"');
            i += 2;
            start = i;
          } else {
            parts.push(content.slice(start, i));
            if (strictQuotes) noteQuoteClose();
            inQuotes = false;
            i++;
            start = i;
          }
        } else {
          i++;
        }
      } else if (ch === '"') {
        parts.push(content.slice(start, i));
        if (strictQuotes) noteQuoteOpen();
        inQuotes = true;
        i++;
        start = i;
      } else if (ch === ',') {
        current.push(finishCell());
        i++;
        start = i;
      } else if (ch === '\r') {
        if (i + 1 >= length && !final) break;
        assertRecordWithinLimit(i);
        current.push(finishCell());
        const row = current;
        current = [];
        i += content[i + 1] === '\n' ? 2 : 1;
        start = i;
        recordStart = i;
        emit(row);
      } else if (ch === '\n') {
        assertRecordWithinLimit(i);
        current.push(finishCell());
        const row = current;
        current = [];
        i++;
        start = i;
        recordStart = i;
        emit(row);
      } else {
        i++;
      }
    }
    if (final) {
      assertRecordWithinLimit(length);
      if (strictQuotes && inQuotes) onQuoteError({ recordNumber: recordCount + 1, reason: 'unclosed' });
      const cell = finishCell();
      if (cell || current.length) {
        current.push(cell);
        const row = current;
        current = [];
        emit(row);
      }
      return;
    }
    // 未结束的字段：已扫过的部分先收进 parts，留到下一块的只有需要向后看一个字符的 " 或 \r（至多一个字符）。
    if (strictQuotes && inQuotes) noteQuotedText(content.slice(start, i));
    parts.push(content.slice(start, i));
    pending = content.slice(i);
    carriedChars = recordStart < 0 ? carriedChars + i : i - recordStart;
    if (carriedChars > maxRecordChars) onRecordTooLong(carriedChars);
  }

  return {
    push(text) {
      if (ended) throw new Error('CSV 解析已结束，不能继续写入');
      if (typeof text !== 'string') throw new TypeError('CSV 解析只接受字符串');
      if (text.length === 0) return;
      const content = pending.length > 0 ? pending + text : text;
      pending = '';
      consume(content, false);
    },
    end() {
      if (ended) return;
      ended = true;
      const content = pending;
      pending = '';
      consume(content, true);
    }
  };
}

const describeQuoteProblem = ({ recordNumber, reason }) => `第 ${recordNumber} 行有引号${
  reason === 'unclosed' ? '没有关闭，后面的内容会被并进同一格' : '写在文字中间、又夹着逗号或换行，无法确定各列在哪里断开'}`;

function createCsvQuoteError(fileName, info) {
  return new FileValidationError('CSV_QUOTE_AMBIGUOUS', `文件「${fileName}」${describeQuoteProblem(info)}`, {
    detailLines: [
      '照这样读，后面的列甚至整行会并进一格、悄悄丢失，所以这份文件不处理。',
      '请重新导出这份文件；只有个别行这样时，也可以用记事本打开，把该行的引号改成成对的（整格内容用一对引号包住）后重新导入。'
    ]
  });
}

// 整份文本已在内存里、由 parseCsvText 解析的调用方：先用同一套判断核对一遍引号，有歧义就抛错；返回每一行里写了引号的列下标
//   （没有引号的行为 null），与 parseCsvText 取同样 blankrows 时返回的行一一对应。
//   这里拿到的可能是暂存文件，提示里不写文件名，由调用方加上使用者选的那个名字。
function inspectCsvQuotes(content, { blankrows = false } = {}) {
  const rejectQuote = (info) => {
    throw new FileValidationError('CSV_QUOTE_AMBIGUOUS',
      `${describeQuoteProblem(info)}；请重新导出这份文件，或用记事本打开，把该行的引号改成成对的后重新导入`);
  };
  const quotedColumns = [];
  const parser = createCsvRowParser({ blankrows, onRow: (_row, columns) => quotedColumns.push(columns), onQuoteError: rejectQuote });
  parser.push(content);
  parser.end();
  return quotedColumns;
}

module.exports = { createCsvQuoteError, createCsvRowParser, inspectCsvQuotes };
