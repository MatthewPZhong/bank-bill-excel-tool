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

const { isRowMeaningful } = require('./common');

// onRow(cells)：每行同步回调一次，cells 为字符串数组。blankrows 为 false 时不回调没有有效内容的行（与 parseCsvText 一致）。
// maxRecordChars / onRecordTooLong：一条记录的原文（不含行尾换行）超过这么多字符时调用 onRecordTooLong(字符数)，
//   由它抛错中止；不提供时不限制。两处核对：每行交付之前（结果不随分块位置变化——超限的行与它的换行落在
//   同一块里也会被拒绝），以及每次 push 结束时对尚未结束的记录（未闭合的引号会把其后的全部内容并进一个字段，
//   不等到行尾就拒绝，文件的剩余部分不会累积在内存里）。
function createCsvRowParser({ onRow, blankrows = false, maxRecordChars = Infinity, onRecordTooLong } = {}) {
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

  const emit = (row) => {
    if (blankrows || isRowMeaningful(row)) onRow(row);
  };

  function consume(content, final) {
    let i = 0;
    let start = 0;
    // 本次内容里当前记录的起点；本次还没有结束过任何一行时为 -1（当前记录从之前的 push 延续而来）。
    let recordStart = -1;
    const finishCell = () => {
      parts.push(content.slice(start, i));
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
          if (content[i + 1] === '"') {
            parts.push(content.slice(start, i), '"');
            i += 2;
            start = i;
          } else {
            parts.push(content.slice(start, i));
            inQuotes = false;
            i++;
            start = i;
          }
        } else {
          i++;
        }
      } else if (ch === '"') {
        parts.push(content.slice(start, i));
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

// UTF-8 分块解码的切分点：返回 buffer 中最后一个 ASCII 字节之后的位置（没有 ASCII 字节时为 0）。
//   ASCII 字节自身是完整字符，并且会终止它之前任何不完整的多字节序列，所以在其后切开、两段分别
//   toString('utf8') 的结果拼起来，与整段一次解码完全相同（含无法解码的字节被替换成 U+FFFD 的位置与个数）。
// floor：缓冲开头已知不含 ASCII 字节的长度，不再重复扫描（超长的无 ASCII 字段跨很多块时避免平方级开销）。
function lastAsciiBoundary(buffer, end = buffer.length, floor = 0) {
  for (let index = end - 1; index >= floor; index -= 1) {
    if (buffer[index] < 0x80) return index + 1;
  }
  return 0;
}

module.exports = { createCsvRowParser, lastAsciiBoundary };
