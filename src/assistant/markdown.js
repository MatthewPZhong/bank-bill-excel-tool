'use strict';

// AI助手回复的 Markdown 显示（v3.2.27，spec：changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md）。
//   浮窗与【聊天记录】窗口共用。只做常见写法的安全子集：
//   - 块：# 标题、段落（单个换行即换行）、``` / ~~~ 代码块（流式中没闭合时按代码显示到末尾）、> 引用、
//     有序 / 无序 / 嵌套 / 任务列表、分隔线、表格（| 分隔，可对齐）。
//   - 行内：`代码`、**粗体**、*斜体*、~~删除线~~、[链接](地址)、![图片](地址)、\ 转义、<br>。
//   - 一律用 createElement / textContent 建节点，不用 innerHTML：回复里的 HTML 按文字原样显示（只认 <br> 换行）。
//   - 链接不可点击（显示文字与浅色地址），图片只显示替代文字，不加载任何外部资源。
//   - 代码块里的制表符原样保留（复制出去的 Makefile 等照样能用）；行首制表符只在判断缩进时按 4 列算。
//   render() 按块的源文本复用没变的节点：流式回复每次只重建最后变化的那几块（重建的表格 / 代码块保持原来的横向滚动位置）。
//   浏览器里挂在 window.__assistantMarkdown；Node 里经 module.exports 供单测。
(function installAssistantMarkdown(root) {
  // 嵌套深度上限：引用 / 列表套得再深按普通文字处理，避免递归过深
  const MAX_BLOCK_DEPTH = 12;
  const MAX_INLINE_DEPTH = 16;
  // 链接文字与地址的扫描长度上限：超长的方括号不当作链接（防止病态输入反复长距离扫描）
  const MAX_LINK_LABEL = 512;
  const MAX_LINK_DESTINATION = 2048;

  const BLANK = /^[ \t]*$/;
  const HEADING = /^ {0,3}(#{1,6})(?=[ \t]|$)(.*)$/;
  const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
  const QUOTE = /^ {0,3}>/;
  const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/;
  const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
  const LIST_ITEM = /^( {0,3})([-+*]|\d{1,9}[.)])(?:([ \t]+)(.*)|[ \t]*$)/;
  const TASK = /^\[([ xX])\](?:[ \t]+|$)/;
  const DELIMITER_CELL = /^:?-+:?$/;
  const PUNCTUATION = /[!-/:-@[-`{-~]/;
  // 粘性匹配（从指定位置开始）：不必为每个 < 切出子串
  const BR_TAG = /<br[ \t]*\/?>/iy;
  const AUTOLINK = /<((?:https?:\/\/|mailto:)[^\s<>]{1,2048})>/iy;

  // ---- 行处理 ----
  //   每行有两份：lines 是行首制表符按 4 列展开后的样子，只用来判断结构（缩进、列表、引用……）；
  //   raws 是原文，只用来取代码块的内容——代码里的制表符不能变成空格。两份始终一一对应、同步去掉前缀。

  // 行首的制表符按 4 列展开，缩进只按空格算
  function expandLeadingTabs(line) {
    const match = /^[ \t]+/.exec(line);
    if (!match || !match[0].includes('\t')) return line;
    let column = 0;
    for (const char of match[0]) column = char === '\t' ? column + 4 - (column % 4) : column + 1;
    return ' '.repeat(column) + line.slice(match[0].length);
  }

  function splitLines(text) {
    const raws = String(text === null || text === undefined ? '' : text)
      .replace(/\r\n?/g, '\n')
      .split('\n');
    return { lines: raws.map(expandLeadingTabs), raws };
  }

  const isBlank = (line) => BLANK.test(line);
  const indentOf = (line) => line.length - line.replace(/^ +/, '').length;

  function stripIndent(line, columns) {
    let index = 0;
    while (index < columns && line[index] === ' ') index += 1;
    return line.slice(index);
  }

  // 原文去掉行首 columns 列（制表符按 4 列算）：跨过边界的制表符剩下的列补成空格，其余字符（含之后的制表符）原样保留
  function stripRawIndent(line, columns) {
    let column = 0;
    let index = 0;
    while (column < columns && index < line.length) {
      if (line[index] === ' ') {
        column += 1;
      } else if (line[index] === '\t') {
        const next = column + 4 - (column % 4);
        if (next > columns) return ' '.repeat(next - columns) + line.slice(index + 1);
        column = next;
      } else {
        break;
      }
      index += 1;
    }
    return line.slice(index);
  }

  function listMarker(line) {
    const match = LIST_ITEM.exec(line);
    if (!match) return null;
    const indent = match[1].length;
    const marker = match[2];
    const ordered = marker[0] >= '0' && marker[0] <= '9';
    const spaces = match[3] ? match[3].length : 0;
    // 标记后空 5 格以上时，内容从标记后第 1 格算起（其余空格属于内容，与 CommonMark 一致）
    const contentIndent = indent + marker.length + (spaces >= 1 && spaces <= 4 ? spaces : 1);
    const content = match[3] && spaces > 4 ? ' '.repeat(spaces - 1) + match[4] : (match[4] || '');
    return {
      indent,
      ordered,
      // 同一个列表：无序看符号，有序看 . 或 )
      kind: ordered ? `ol${marker.slice(-1)}` : `ul${marker}`,
      start: ordered ? Number.parseInt(marker, 10) : 1,
      content,
      contentIndent
    };
  }

  function fenceOpen(line) {
    const match = FENCE_OPEN.exec(line);
    if (!match) return null;
    // ``` 后面的说明里再出现 ` 时是行内代码，不是代码块
    if (match[2][0] === '`' && match[3].includes('`')) return null;
    return { indent: match[1].length, char: match[2][0], length: match[2].length, info: match[3].trim() };
  }

  // ---- 表格 ----

  function splitCells(line) {
    let text = line.trim();
    if (text.startsWith('|')) text = text.slice(1);
    if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1);
    const cells = [];
    let current = '';
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];
      if (char === '\\' && text[index + 1] === '|') {
        current += '|';
        index += 1;
      } else if (char === '|') {
        cells.push(current.trim());
        current = '';
      } else {
        current += char;
      }
    }
    cells.push(current.trim());
    return cells;
  }

  function hasPipe(line) {
    return /(^|[^\\])\|/.test(line);
  }

  function delimiterAlignments(line) {
    if (!hasPipe(line) || isBlank(line)) return null;
    const cells = splitCells(line);
    if (!cells.length || !cells.every((cell) => DELIMITER_CELL.test(cell))) return null;
    return cells.map((cell) => {
      const left = cell.startsWith(':');
      const right = cell.endsWith(':');
      if (left && right) return 'center';
      if (right) return 'right';
      if (left) return 'left';
      return '';
    });
  }

  function tableStartAt(lines, index, end) {
    if (index + 1 >= end || !hasPipe(lines[index]) || isBlank(lines[index])) return null;
    const align = delimiterAlignments(lines[index + 1]);
    if (!align) return null;
    const header = splitCells(lines[index]);
    return header.length === align.length ? { header, align } : null;
  }

  // 能打断段落的块：代码块、标题、分隔线、引用、列表（有序只认从 1 开始的，免得「2024. 年」被当成列表）
  function interruptsParagraph(line) {
    if (fenceOpen(line) || HEADING.test(line) || HR.test(line) || QUOTE.test(line)) return true;
    const marker = listMarker(line);
    return Boolean(marker) && marker.content.trim() !== '' && (!marker.ordered || marker.start === 1);
  }

  // 能在表格之后开始的块：表格不是段落，除能打断段落的块外，任何列表项都能开始（「2. 」起的有序列表也算，与 GFM 一致）
  function startsBlockAfterTable(line) {
    return interruptsParagraph(line) || Boolean(listMarker(line));
  }

  // ---- 块级解析 ----

  function parseBlockLines(lines, raws, start, end, depth) {
    const blocks = [];
    let index = start;
    const sourceOf = (from, to) => raws.slice(from, to).join('\n');
    while (index < end) {
      const line = lines[index];
      if (isBlank(line)) {
        index += 1;
        continue;
      }

      const fence = fenceOpen(line);
      if (fence) {
        const content = [];
        let cursor = index + 1;
        let closed = false;
        while (cursor < end) {
          const close = FENCE_CLOSE.exec(lines[cursor]);
          if (close && close[1][0] === fence.char && close[1].length >= fence.length) {
            closed = true;
            break;
          }
          // 内容取原文：只去掉围栏的缩进，代码里的制表符原样保留
          content.push(stripRawIndent(raws[cursor], fence.indent));
          cursor += 1;
        }
        const next = closed ? cursor + 1 : cursor;
        blocks.push({ type: 'code', lang: fence.info.split(/\s+/)[0] || '', text: content.join('\n'), closed, source: sourceOf(index, next) });
        index = next;
        continue;
      }

      const heading = HEADING.exec(line);
      if (heading) {
        const text = stripClosingHashes(heading[2].trim()).trim();
        blocks.push({ type: 'heading', level: heading[1].length, text, source: raws[index] });
        index += 1;
        continue;
      }

      if (HR.test(line)) {
        blocks.push({ type: 'hr', source: raws[index] });
        index += 1;
        continue;
      }

      if (QUOTE.test(line) && depth < MAX_BLOCK_DEPTH) {
        const inner = [];
        const innerRaws = [];
        let cursor = index;
        while (cursor < end && QUOTE.test(lines[cursor])) {
          // 两份只在行首空白上不同：去掉各自的行首空白与「> 」后完全相同。
          //   「> 」之后新露出的行首制表符同样按 4 列展开，引用里的列表 / 代码块才能按缩进判断
          inner.push(expandLeadingTabs(lines[cursor].replace(/^ {0,3}> ?/, '')));
          innerRaws.push(raws[cursor].replace(/^[ \t]*> ?/, ''));
          cursor += 1;
        }
        blocks.push({ type: 'quote', children: parseBlockLines(inner, innerRaws, 0, inner.length, depth + 1), source: sourceOf(index, cursor) });
        index = cursor;
        continue;
      }

      const table = tableStartAt(lines, index, end);
      if (table) {
        const columns = table.header.length;
        const rows = [];
        // 单元格数与表头对齐：多的丢掉，少的补空（与 GFM 一致）。补出的空格总数不超过表格原文的字数：
        //   表头很宽、各行几乎为空的病态表格不会把节点数放大成「列数 × 行数」；预算不够时只补到预算为止（原文一字不丢）
        let padBudget = raws[index].length + raws[index + 1].length;
        let cursor = index + 2;
        // 到空行、不含 | 的行、或能开始新块的行（代码块、标题、分隔线、引用、列表）为止：紧跟表格的列表项不会被吞成表格行
        while (cursor < end && !isBlank(lines[cursor]) && hasPipe(lines[cursor]) && !startsBlockAfterTable(lines[cursor])) {
          const cells = splitCells(lines[cursor]).slice(0, columns);
          padBudget += raws[cursor].length + 1;
          const pad = Math.min(columns - cells.length, padBudget);
          for (let count = 0; count < pad; count += 1) cells.push('');
          padBudget -= pad;
          rows.push(cells);
          cursor += 1;
        }
        blocks.push({ type: 'table', header: table.header, align: table.align, rows, source: sourceOf(index, cursor) });
        index = cursor;
        continue;
      }

      const first = listMarker(line);
      if (first && depth < MAX_BLOCK_DEPTH) {
        const items = [];
        let cursor = index;
        let lastContent = index;
        while (cursor < end) {
          const marker = listMarker(lines[cursor]);
          if (!marker || marker.kind !== first.kind) break;
          // 两份只在行首空白上不同：标记之后的内容相同
          const itemLines = [marker.content];
          const itemRaws = [marker.content];
          let paragraphOpen = marker.content.trim() !== '';
          let blankRun = 0;
          let next = cursor + 1;
          lastContent = cursor;
          while (next < end) {
            const candidate = lines[next];
            if (isBlank(candidate)) {
              blankRun += 1;
              next += 1;
              continue;
            }
            const candidateIndent = indentOf(candidate);
            // 缩进够的行属于本项；比本项标记缩进更深的列表项也算嵌套（模型常用两格缩进嵌套在有序列表下）
            const nested = candidateIndent >= marker.contentIndent
              || (blankRun === 0 && candidateIndent > marker.indent && Boolean(listMarker(candidate)));
            if (nested) {
              // 中间的空行：判断结构时是空行；原文只去掉本项的缩进，余下的空白（如代码里只有制表符的行）原样保留
              for (let blank = next - blankRun; blank < next; blank += 1) {
                itemLines.push('');
                itemRaws.push(stripRawIndent(raws[blank], marker.contentIndent));
              }
              blankRun = 0;
              const strip = Math.min(candidateIndent, marker.contentIndent);
              itemLines.push(stripIndent(candidate, strip));
              itemRaws.push(stripRawIndent(raws[next], strip));
              paragraphOpen = true;
              lastContent = next;
              next += 1;
              continue;
            }
            // 缩进不够：空行之后、或是新的列表项 / 其他块，本项结束；否则是段落的延续行
            if (blankRun > 0 || listMarker(candidate) || interruptsParagraph(candidate) || !paragraphOpen) break;
            itemLines.push(candidate.trim());
            itemRaws.push(raws[next].trim());
            lastContent = next;
            next += 1;
          }
          let task = null;
          const taskMatch = TASK.exec(itemLines[0]);
          if (taskMatch) {
            task = taskMatch[1] !== ' ';
            itemLines[0] = itemLines[0].slice(taskMatch[0].length);
            itemRaws[0] = itemRaws[0].slice(taskMatch[0].length);
          }
          items.push({ task, children: parseBlockLines(itemLines, itemRaws, 0, itemLines.length, depth + 1) });
          // 空行之后不是同一个列表的项：列表到此结束（空行不算进列表）
          cursor = next;
          if (blankRun > 0) {
            const following = cursor < end ? listMarker(lines[cursor]) : null;
            if (!following || following.kind !== first.kind) break;
          }
        }
        blocks.push({ type: 'list', ordered: first.ordered, start: first.start, items, source: sourceOf(index, lastContent + 1) });
        index = lastContent + 1;
        continue;
      }

      // 段落：到空行或能打断段落的块为止；下一行起是表格时也到此为止
      const paragraph = [line.trim()];
      let cursor = index + 1;
      while (cursor < end) {
        const candidate = lines[cursor];
        if (isBlank(candidate) || interruptsParagraph(candidate) || tableStartAt(lines, cursor, end)) break;
        paragraph.push(candidate.trim());
        cursor += 1;
      }
      blocks.push({ type: 'paragraph', text: paragraph.join('\n'), source: sourceOf(index, cursor) });
      index = cursor;
    }
    return blocks;
  }

  // 标题的收尾井号（# 标题 ##）：行尾连续的 #，前面是空格、制表符或就是整段时去掉；从行尾往前扫一次。原先的正则
  //   (^|[ \t]+)#+$ 遇到中间很长的连续空白时从空白段里的每个起点反复扫描，不是线性的（release/v3.2.27 集成审查第 4 轮 P3）
  function stripClosingHashes(text) {
    let start = text.length;
    while (start > 0 && text[start - 1] === '#') start -= 1;
    if (start === text.length) return text;
    if (start === 0) return '';
    return text[start - 1] === ' ' || text[start - 1] === '\t' ? text.slice(0, start) : text;
  }

  function parseBlocks(text) {
    const { lines, raws } = splitLines(text);
    return parseBlockLines(lines, raws, 0, lines.length, 0);
  }

  // ---- 行内解析 ----

  function runLength(source, index, char) {
    let end = index;
    while (end < source.length && source[end] === char) end += 1;
    return end - index;
  }

  function pushText(tokens, text) {
    if (!text) return;
    const last = tokens[tokens.length - 1];
    if (last && last.type === 'text') last.text += text;
    else tokens.push({ type: 'text', text });
  }

  const isSpace = (char) => char === undefined || /\s/.test(char);
  const isWordChar = (char) => char !== undefined && /[\p{L}\p{N}]/u.test(char);

  function createInlineParser(source, end) {
    // 强调的某种结束符在某位置之后、某个范围的末尾之前已确认不存在：之后在同一范围里再找同一种直接返回，保证整体线性
    const noEmphasisCloserFrom = new Map();
    // 行内代码的结束符：第一次用到时一次记下范围内各段反引号（整段）的起点，按长度分组（升序）；找结束符时二分查找下一段
    //   同长度的反引号。不同长度的未配对反引号不再各自扫到段尾，整体线性（release/v3.2.27 集成审查第 4 轮 P3）
    let backtickRunsByLength = null;
    function nextBacktickRun(length, from) {
      if (!backtickRunsByLength) {
        backtickRunsByLength = new Map();
        let cursor = 0;
        while (cursor < end) {
          if (source[cursor] !== '`') {
            cursor += 1;
            continue;
          }
          const run = runLength(source, cursor, '`');
          if (!backtickRunsByLength.has(run)) backtickRunsByLength.set(run, []);
          backtickRunsByLength.get(run).push(cursor);
          cursor += run;
        }
      }
      const starts = backtickRunsByLength.get(length);
      if (!starts) return -1;
      let low = 0;
      let high = starts.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (starts[middle] < from) low = middle + 1;
        else high = middle;
      }
      return low < starts.length ? starts[low] : -1;
    }

    function matchCodeSpan(index) {
      const length = runLength(source, index, '`');
      const close = nextBacktickRun(length, index + length);
      if (close < 0) return null;
      let text = source.slice(index + length, close).replace(/\n/g, ' ');
      if (text.length >= 2 && text.startsWith(' ') && text.endsWith(' ') && text.trim()) text = text.slice(1, -1);
      return { text, end: close + length };
    }

    // [文字]( 的文字部分：返回 ] 的位置，配不上为 -1
    function matchLabel(index) {
      let depth = 0;
      let cursor = index;
      const limit = Math.min(end, index + MAX_LINK_LABEL);
      while (cursor < limit) {
        const char = source[cursor];
        if (char === '\\') {
          cursor += 2;
          continue;
        }
        if (char === '`') {
          const span = matchCodeSpan(cursor);
          cursor = span ? span.end : cursor + runLength(source, cursor, '`');
          continue;
        }
        if (char === '[') depth += 1;
        else if (char === ']') {
          depth -= 1;
          if (depth === 0) return cursor;
        } else if (char === '\n' && source[cursor + 1] === '\n') {
          return -1;
        }
        cursor += 1;
      }
      return -1;
    }

    // 链接、图片的左括号之后、地址与标题前后的空白：空格、制表符与段内换行（CommonMark 允许至多一个换行，段落里不会有空行）。
    //   matchLink 与 matchUnfinishedImage 共用（release/v3.2.27 集成审查第 5 轮 P2：地址另起一行时整张图片当正文显示、露出地址）
    function skipLinkSpace(from, limit) {
      let cursor = from;
      while (cursor < limit && (source[cursor] === ' ' || source[cursor] === '\t' || source[cursor] === '\n')) cursor += 1;
      return cursor;
    }

    // 尖括号地址 <…>（start 指向 < 之后）：返回 > 的位置；反斜杠转义的标点跳过；遇到换行或又出现 < 不是合法地址，返回 -1；
    //   到 limit 还没遇到 > 返回 limit（调用方按太长或还没写完处理）。matchLink 与 matchUnfinishedImage 共用，地址按尖括号之间
    //   的内容计长（release/v3.2.27 集成审查第 3 轮 P3）
    function scanAngleDestination(start, limit) {
      let cursor = start;
      while (cursor < limit) {
        const char = source[cursor];
        if (char === '\\' && PUNCTUATION.test(source[cursor + 1] || '')) {
          cursor += 2;
          continue;
        }
        if (char === '>') return cursor;
        if (char === '<' || char === '\n' || char === '\r') return -1;
        cursor += 1;
      }
      return limit;
    }

    // 链接、图片的可选标题（opener 指向开头的 "、' 或 (）：返回配对的结束符位置；反斜杠转义的标点跳过（"名称含\"引号\""）；
    //   圆括号标题里又出现 ( 不算标题，返回 -1；到 limit 还没遇到结束符返回 limit。matchLink 与 matchUnfinishedImageTail 共用
    //   （release/v3.2.27 集成审查第 3 轮 P2：完整的标题按第一个转义引号结束、整张图片当正文显示）
    function scanLinkTitle(opener, limit) {
      const closer = source[opener] === '(' ? ')' : source[opener];
      let cursor = opener + 1;
      while (cursor < limit) {
        const char = source[cursor];
        if (char === '\\' && PUNCTUATION.test(source[cursor + 1] || '')) {
          cursor += 2;
          continue;
        }
        if (char === closer) return cursor;
        if (closer === ')' && char === '(') return -1;
        cursor += 1;
      }
      return limit;
    }

    // 图片的地址太长（超过扫描上限，如内嵌的 data: 图片）或在范围末尾还没写完（流式出字时右括号还没到）：
    //   替代文字完整、地址已经开始就按图片算，地址整段略过，不当正文显示。地址中途遇到空白等其他情况照旧不算图片。
    //   index 指向 [；只在 matchLink 配不上时调用，略过的部分都被消耗掉，整体仍是线性的
    function matchUnfinishedImage(index, stop) {
      const labelEnd = matchLabel(index);
      if (labelEnd < 0 || labelEnd + 1 >= stop || source[labelEnd + 1] !== '(') return null;
      let cursor = skipLinkSpace(labelEnd + 2, stop);
      if (cursor >= stop) return { labelStart: index + 1, labelEnd, end: stop };
      // 尖括号写法 ![图](<地址>)：地址到 > 为止，中间不能换行或再出现 <（CommonMark；release/v3.2.27 集成审查第 1 轮 P2）。
      //   扫描在下一个 < 处停下，整体仍是线性的
      if (source[cursor] === '<') {
        const close = scanAngleDestination(cursor + 1, stop);
        if (close < 0) return null;
        if (close >= stop) return { labelStart: index + 1, labelEnd, end: stop };
        return matchUnfinishedImageTail(index, labelEnd, close + 1, stop, close - cursor - 1);
      }
      const startHref = cursor;
      let parens = 0;
      while (cursor < stop) {
        const char = source[cursor];
        if (char === '\\' && PUNCTUATION.test(source[cursor + 1] || '')) {
          cursor += 2;
          continue;
        }
        if (/\s/.test(char)) break;
        if (char === '(') parens += 1;
        else if (char === ')') {
          if (parens === 0) break;
          parens -= 1;
        }
        cursor += 1;
      }
      if (cursor >= stop) return { labelStart: index + 1, labelEnd, end: stop };
      return matchUnfinishedImageTail(index, labelEnd, cursor, stop, cursor - startHref);
    }

    // 图片地址之后（cursor 指向地址后的第一个字符）：其后只有空白，或可选的标题（"…"、'…'、(…)）还没写完、写完了右括号还没到
    //   （流式出字）时按图片算（release/v3.2.27 集成审查第 2 轮 P2）。地址或标题太长（matchLink 因扫描上限不认整张图片）时，
    //   可选的标题与右括号一并略过，图片之后的正文照常显示（第 3、4 轮）；地址太长、其后不是标题或右括号时图片停在地址之后。
    //   其他写法照旧不算图片。
    //   标题与 matchLink 同一扫描（scanLinkTitle），在配对的结束符处停下，整体仍是线性的
    function matchUnfinishedImageTail(index, labelEnd, cursor, stop, hrefLength) {
      const image = (end) => ({ labelStart: index + 1, labelEnd, end });
      const tooLong = hrefLength > MAX_LINK_DESTINATION;
      const skipBlank = (from) => skipLinkSpace(from, stop);
      const next = skipBlank(cursor);
      if (next >= stop) return image(stop);
      if (source[next] === ')') return image(next + 1);
      const opener = source[next];
      const close = opener === '"' || opener === "'" || opener === '(' ? scanLinkTitle(next, stop) : -1;
      if (close >= stop) return image(stop);
      if (close >= 0) {
        const after = skipBlank(close + 1);
        if (after >= stop) return image(stop);
        if (source[after] === ')') return image(after + 1);
      }
      return tooLong ? image(next) : null;
    }

    // [文字](地址 "标题")：返回文字的范围、地址与整体结束位置
    function matchLink(index) {
      const labelEnd = matchLabel(index);
      if (labelEnd < 0 || source[labelEnd + 1] !== '(') return null;
      let cursor = skipLinkSpace(labelEnd + 2, end);
      let href = '';
      const destinationLimit = Math.min(end, cursor + MAX_LINK_DESTINATION);
      if (source[cursor] === '<') {
        // 地址按尖括号之间的内容计长、认反斜杠转义，与 matchUnfinishedImage 同一扫描（release/v3.2.27 集成审查第 3 轮 P3）
        const angleLimit = Math.min(end, cursor + 2 + MAX_LINK_DESTINATION);
        const close = scanAngleDestination(cursor + 1, angleLimit);
        if (close < 0 || close >= angleLimit) return null;
        href = source.slice(cursor + 1, close).replace(/\\([!-/:-@[-`{-~])/g, '$1');
        cursor = close + 1;
      } else {
        let parens = 0;
        const startHref = cursor;
        while (cursor < destinationLimit) {
          const char = source[cursor];
          if (char === '\\' && PUNCTUATION.test(source[cursor + 1] || '')) {
            cursor += 2;
            continue;
          }
          if (/\s/.test(char)) break;
          if (char === '(') parens += 1;
          else if (char === ')') {
            if (parens === 0) break;
            parens -= 1;
          }
          cursor += 1;
        }
        // 扫到上限时括号还没配平：上限处的右括号是地址里的，地址没读完，交给后备解析（release/v3.2.27 集成审查第 4 轮 P3）
        if (parens > 0 && cursor >= destinationLimit) return null;
        href = source.slice(startHref, cursor).replace(/\\([!-/:-@[-`{-~])/g, '$1');
      }
      cursor = skipLinkSpace(cursor, end);
      const quote = source[cursor];
      if (quote === '"' || quote === "'" || quote === '(') {
        // 标题里反斜杠转义的引号不算结束（第 3 轮 P2），与 matchUnfinishedImageTail 同一扫描
        const titleLimit = Math.min(end, cursor + MAX_LINK_DESTINATION);
        const close = scanLinkTitle(cursor, titleLimit);
        if (close < 0 || close >= titleLimit) return null;
        cursor = skipLinkSpace(close + 1, end);
      }
      if (source[cursor] !== ')') return null;
      return { labelStart: index + 1, labelEnd, href, end: cursor + 1 };
    }

    // 找强调的结束符：同一种符号、长度够、前面不是空白；_ 还要求后面不是字母数字（词中的下划线不算）。
    //   结束符比需要的长、且里面最后一段同种符号是没闭合的内层开头时（如 **粗体 *斜体*** 、*斜体 **粗体***），
    //   靠前的几个留给内层收尾，外层用最后 size 个。
    //   只在当前解析范围（limit，即 parseRange 的 stop）内找：范围之外的结束符调用方本来也不用；链接文字里很多没闭合的 *word、
    //   只在段尾有一个结束符时，不再每次扫到整段末尾（release/v3.2.27 集成审查第 5 轮 P3）
    function findEmphasisCloser(char, size, from, limit) {
      const key = `${char}${size}:${limit}`;
      const known = noEmphasisCloserFrom.get(key);
      if (known !== undefined && from >= known) return -1;
      let cursor = from;
      // 最近一段同种符号作为内层开头时的长度（后面紧跟文字才算开头；_ 还要求前面不是字母数字）
      let innerOpener = 0;
      while (cursor < limit) {
        const current = source[cursor];
        if (current === '\\') {
          cursor += 2;
          continue;
        }
        if (current === '`') {
          const span = matchCodeSpan(cursor);
          cursor = span ? span.end : cursor + runLength(source, cursor, '`');
          continue;
        }
        if (current !== char) {
          cursor += 1;
          continue;
        }
        // 只算范围内的符号：越过范围末尾的结束符调用方不会用，按找到算会让未找到的记录失效（内外层共用末尾 *** 时反复找到
        //   同一个越界的结束符，release/v3.2.27 集成审查第 6 轮 P3）
        const run = Math.min(runLength(source, cursor, char), limit - cursor);
        const fits = size === 1 ? run === 1 || run >= 3 : run >= size;
        if (fits && cursor > from && !isSpace(source[cursor - 1])
          && (char !== '_' || !isWordChar(source[cursor + run]))) {
          return run > size && innerOpener > 0 && innerOpener <= run - size ? cursor + innerOpener : cursor;
        }
        innerOpener = !isSpace(source[cursor + run]) && (char !== '_' || !isWordChar(source[cursor - 1])) ? run : 0;
        cursor += run;
      }
      noEmphasisCloserFrom.set(key, from);
      return -1;
    }

    // from 起（跳过转义与行内代码）第一个 char 的位置，只找到 limit 为止；没有为 -1
    function nextRunOf(char, from, limit) {
      let cursor = from;
      while (cursor < limit) {
        const current = source[cursor];
        if (current === '\\') {
          cursor += 2;
          continue;
        }
        if (current === '`') {
          const span = matchCodeSpan(cursor);
          cursor = span ? span.end : cursor + runLength(source, cursor, '`');
          continue;
        }
        if (current === char) return cursor;
        cursor += 1;
      }
      return -1;
    }

    function matchEmphasis(index, stop) {
      const char = source[index];
      const run = runLength(source, index, char);
      const next = source[index + run];
      if (isSpace(next)) return null;
      if (char === '~') {
        if (run !== 2) return null;
        const close = findEmphasisCloser('~', 2, index + 2, stop);
        return close < 0 ? null : { type: 'del', innerStart: index + 2, innerEnd: close, end: close + 2 };
      }
      // 词中的 _ 不当强调（如 snake_case）
      if (char === '_' && isWordChar(source[index - 1])) return null;
      if (run >= 3) {
        const close = findEmphasisCloser(char, 3, index + 3, stop);
        if (close >= 0) return { type: 'strong-em', innerStart: index + 3, innerEnd: close, end: close + 3 };
        // 没有三个一起的结束符：开头的三个拆给内外两层，紧挨文字的符号给先收尾的内层。
        //   ***重点* 后续说明** 是粗体套斜体（下面按粗体找即可）；***重点** 后续说明* 是斜体套粗体：
        //   粗体收尾后、下一段同种符号就是斜体的结束符时外层是斜体（中间还有同种符号时不猜，照旧按粗体）
        const strongClose = findEmphasisCloser(char, 2, index + 2, stop);
        if (strongClose < 0) return null;
        // 只看下一段同种符号（不往后找）：每次至多扫到下一个同种符号为止，整体仍是线性的
        const emClose = nextRunOf(char, strongClose + 2, stop);
        if (emClose > strongClose + 2 && emClose < stop && runLength(source, emClose, char) === 1
          && !isSpace(source[emClose - 1]) && (char !== '_' || !isWordChar(source[emClose + 1]))) {
          return { type: 'em', innerStart: index + 1, innerEnd: emClose, end: emClose + 1 };
        }
        return { type: 'strong', innerStart: index + 2, innerEnd: strongClose, end: strongClose + 2 };
      }
      if (run >= 2) {
        const close = findEmphasisCloser(char, 2, index + 2, stop);
        if (close >= 0) return { type: 'strong', innerStart: index + 2, innerEnd: close, end: close + 2 };
      }
      if (run === 1) {
        const close = findEmphasisCloser(char, 1, index + 1, stop);
        if (close >= 0) return { type: 'em', innerStart: index + 1, innerEnd: close, end: close + 1 };
      }
      return null;
    }

    function parseRange(start, stop, depth) {
      const tokens = [];
      let text = '';
      const flush = () => {
        pushText(tokens, text);
        text = '';
      };
      let index = start;
      while (index < stop) {
        const char = source[index];
        if (char === '\\') {
          const next = source[index + 1];
          if (index + 1 < stop && next !== undefined && PUNCTUATION.test(next)) {
            text += next;
            index += 2;
            continue;
          }
          text += char;
          index += 1;
          continue;
        }
        if (char === '\n') {
          flush();
          tokens.push({ type: 'br' });
          index += 1;
          continue;
        }
        if (char === '`') {
          const span = matchCodeSpan(index);
          if (span && span.end <= stop) {
            flush();
            tokens.push({ type: 'code', text: span.text });
            index = span.end;
            continue;
          }
          const run = runLength(source, index, '`');
          text += source.slice(index, index + run);
          index += run;
          continue;
        }
        if (char === '<') {
          BR_TAG.lastIndex = index;
          const br = BR_TAG.exec(source);
          if (br && index + br[0].length <= stop) {
            flush();
            tokens.push({ type: 'br' });
            index += br[0].length;
            continue;
          }
          AUTOLINK.lastIndex = index;
          const auto = AUTOLINK.exec(source);
          if (auto && index + auto[0].length <= stop) {
            flush();
            tokens.push({ type: 'link', href: auto[1], children: [{ type: 'text', text: auto[1] }] });
            index += auto[0].length;
            continue;
          }
        }
        if (char === '!' && source[index + 1] === '[') {
          const matched = matchLink(index + 1);
          const image = matched && matched.end <= stop ? matched : matchUnfinishedImage(index + 1, stop);
          if (image) {
            flush();
            tokens.push({ type: 'image', alt: plainText(parseRange(image.labelStart, image.labelEnd, depth + 1)), href: image.href || '' });
            index = image.end;
            continue;
          }
        }
        if (char === '[' && depth < MAX_INLINE_DEPTH) {
          const link = matchLink(index);
          if (link && link.end <= stop) {
            flush();
            tokens.push({ type: 'link', href: link.href, children: parseRange(link.labelStart, link.labelEnd, depth + 1) });
            index = link.end;
            continue;
          }
        }
        if ((char === '*' || char === '_' || char === '~') && depth < MAX_INLINE_DEPTH) {
          const emphasis = matchEmphasis(index, stop);
          if (emphasis && emphasis.end <= stop) {
            flush();
            const children = parseRange(emphasis.innerStart, emphasis.innerEnd, depth + 1);
            tokens.push(emphasis.type === 'strong-em'
              ? { type: 'strong', children: [{ type: 'em', children }] }
              : { type: emphasis.type, children });
            index = emphasis.end;
            continue;
          }
          // 范围可能止于一段符号的中间（内外层共用结束符时）：只取范围内的部分
          const run = Math.min(runLength(source, index, char), stop - index);
          text += source.slice(index, index + run);
          index += run;
          continue;
        }
        text += char;
        index += 1;
      }
      flush();
      return tokens;
    }

    return { parseRange };
  }

  function parseInline(text) {
    const source = String(text === null || text === undefined ? '' : text);
    return createInlineParser(source, source.length).parseRange(0, source.length, 0);
  }

  function plainText(tokens) {
    return tokens.map((token) => {
      if (token.type === 'text' || token.type === 'code') return token.text;
      if (token.type === 'br') return '\n';
      if (token.type === 'image') return token.alt;
      return plainText(token.children || []);
    }).join('');
  }

  // ---- 建节点 ----

  function appendInline(doc, parent, tokens) {
    for (const token of tokens) {
      if (token.type === 'text') {
        parent.appendChild(doc.createTextNode(token.text));
      } else if (token.type === 'br') {
        parent.appendChild(doc.createElement('br'));
      } else if (token.type === 'code') {
        const code = doc.createElement('code');
        code.className = 'md-code';
        code.textContent = token.text;
        parent.appendChild(code);
      } else if (token.type === 'strong' || token.type === 'em' || token.type === 'del') {
        const element = doc.createElement(token.type);
        appendInline(doc, element, token.children);
        parent.appendChild(element);
      } else if (token.type === 'link') {
        // 不可点击：显示文字；地址与文字不同时在后面用浅色附上
        const label = doc.createElement('span');
        label.className = 'md-link';
        appendInline(doc, label, token.children);
        parent.appendChild(label);
        if (token.href && token.href !== plainText(token.children)) {
          const url = doc.createElement('span');
          url.className = 'md-url';
          url.textContent = `（${token.href}）`;
          parent.appendChild(url);
        }
      } else if (token.type === 'image') {
        // 只显示替代文字，不附地址（spec B4）
        const image = doc.createElement('span');
        image.className = 'md-image';
        image.textContent = `[图片${token.alt ? `：${token.alt}` : ''}]`;
        parent.appendChild(image);
      }
    }
  }

  function buildInlineElement(doc, tagName, text) {
    const element = doc.createElement(tagName);
    appendInline(doc, element, parseInline(text));
    return element;
  }

  function buildBlock(doc, block) {
    if (block.type === 'paragraph') return buildInlineElement(doc, 'p', block.text);
    if (block.type === 'heading') return buildInlineElement(doc, `h${block.level}`, block.text);
    if (block.type === 'hr') return doc.createElement('hr');
    if (block.type === 'code') {
      const pre = doc.createElement('pre');
      pre.className = 'md-pre';
      const code = doc.createElement('code');
      code.textContent = block.text;
      pre.appendChild(code);
      return pre;
    }
    if (block.type === 'quote') {
      const quote = doc.createElement('blockquote');
      block.children.forEach((child) => quote.appendChild(buildBlock(doc, child)));
      return quote;
    }
    if (block.type === 'list') {
      const list = doc.createElement(block.ordered ? 'ol' : 'ul');
      if (block.ordered && block.start !== 1) list.start = block.start;
      for (const item of block.items) {
        const li = doc.createElement('li');
        item.children.forEach((child) => li.appendChild(buildBlock(doc, child)));
        if (item.task !== null) {
          li.className = 'md-task';
          const box = doc.createElement('span');
          box.className = 'md-task-box';
          box.textContent = item.task ? '☑ ' : '☐ ';
          // 勾选框放在第一段文字的开头，与文字同一行
          const firstChild = li.firstChild;
          if (firstChild && firstChild.nodeName === 'P') firstChild.insertBefore(box, firstChild.firstChild);
          else li.insertBefore(box, firstChild);
        }
        list.appendChild(li);
      }
      return list;
    }
    if (block.type === 'table') {
      const wrap = doc.createElement('div');
      wrap.className = 'md-table-wrap';
      const table = doc.createElement('table');
      const alignClass = (column) => (block.align[column] ? `md-align-${block.align[column]}` : '');
      const head = doc.createElement('thead');
      const headRow = doc.createElement('tr');
      block.header.forEach((cell, column) => {
        const th = buildInlineElement(doc, 'th', cell);
        if (alignClass(column)) th.className = alignClass(column);
        headRow.appendChild(th);
      });
      head.appendChild(headRow);
      table.appendChild(head);
      if (block.rows.length) {
        const body = doc.createElement('tbody');
        block.rows.forEach((row) => {
          const tr = doc.createElement('tr');
          row.forEach((cell, column) => {
            const td = buildInlineElement(doc, 'td', cell);
            if (alignClass(column)) td.className = alignClass(column);
            tr.appendChild(td);
          });
          body.appendChild(tr);
        });
        table.appendChild(body);
      }
      wrap.appendChild(table);
      return wrap;
    }
    // 不认识的块按文字显示
    const fallback = doc.createElement('p');
    fallback.textContent = block.source || '';
    return fallback;
  }

  // 块里能横向滚动的表格 / 代码块（含块本身），按文档顺序
  const SCROLLER_SELECTOR = '.md-table-wrap, pre.md-pre';
  function scrollersIn(node) {
    if (typeof node.querySelectorAll !== 'function') return [];
    const own = typeof node.matches === 'function' && node.matches(SCROLLER_SELECTOR) ? [node] : [];
    return own.concat([...node.querySelectorAll(SCROLLER_SELECTOR)]);
  }

  // 把 text 渲染进 container（替换其中内容）。cache 为上一次的返回值：源文本相同的块原样保留，只重建之后的块。
  //   重建的块里横向滚动过的表格 / 代码块按先后顺序恢复原来的位置：流式出字时用户看后几列不会每次被拉回最左。
  function render(container, text, cache) {
    const doc = container.ownerDocument;
    const blocks = parseBlocks(text);
    const previous = cache && cache.container === container ? cache : null;
    if (!previous) container.textContent = '';
    const oldSources = previous ? previous.sources : [];
    const oldNodes = previous ? previous.nodes : [];
    let same = 0;
    while (same < blocks.length && same < oldSources.length
      && oldSources[same] === blocks[same].source && oldNodes[same].parentNode === container) {
      same += 1;
    }
    const offsets = [];
    for (let index = same; index < oldNodes.length; index += 1) {
      if (oldNodes[index].parentNode !== container) continue;
      for (const scroller of scrollersIn(oldNodes[index])) offsets.push(scroller.scrollLeft || 0);
      container.removeChild(oldNodes[index]);
    }
    const nodes = oldNodes.slice(0, same);
    for (let index = same; index < blocks.length; index += 1) {
      const node = buildBlock(doc, blocks[index]);
      container.appendChild(node);
      nodes.push(node);
    }
    if (offsets.some((offset) => offset > 0)) {
      const scrollers = nodes.slice(same).flatMap(scrollersIn);
      scrollers.forEach((scroller, index) => {
        if (offsets[index] > 0) scroller.scrollLeft = offsets[index];
      });
    }
    return { container, sources: blocks.map((block) => block.source), nodes };
  }

  const exported = Object.freeze({
    MAX_BLOCK_DEPTH,
    MAX_INLINE_DEPTH,
    parseBlocks,
    parseInline,
    plainText,
    render
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  if (root) root.__assistantMarkdown = exported;
})(typeof window !== 'undefined' ? window : null);
