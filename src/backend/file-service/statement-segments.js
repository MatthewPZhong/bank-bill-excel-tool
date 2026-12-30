'use strict';

// v3.2.38（B386、B388 ⚠️ 资金口径）：网银账单分几段、其中一段读不准时整份拒绝
//   （spec：changes/v3.2.38/fix/statement-multi-segment-misread/spec.md）。纯函数，不读写文件与数据库。
//
// 读取只认与模板完全一致的表头，各段都按第一段的列取数，读到汇总行（总收入笔数等）就停止。另有一段表头换了起始列、少了列、
//   改了列名，或排在汇总行以后时，那一段会漏读，或把支出读成收入。这里把工作表按表头分成几块，逐块看有没有读不到、读不准的
//   交易，由制作网银账单的读取（file-service.js buildMappedRows）调用。按表头识别模板时不调用，免得改用另一个列数更少的模板。
//
// 不能误拦的：表头上方的账户信息与汇总表、每日余额表、小计合计、双行表头、汇总行以后的说明。所以只有像表头的一行不算，它下面
//   还要有带日期和发生额的行；没有读到的那些行，另要列名与模板差得不多，并且不是汇总表。
const { FileValidationError, isStandaloneSummaryLabel, normalizeCell } = require('./common');
const { hasEffectiveAmount, parseDateValue, splitSignedAmountValue } = require('./normalizers');
const { VARIABLE_HEADER_LABEL, isDateText, matchesExpectedHeadersAt } = require('./variable-headers');

const LISTED_NAME_LIMIT = 3;
const LISTED_PROBLEM_LIMIT = 5;
// 没有列名可依据的数值单元格：2000 年至 2049 年之间的 Excel 日期序号才当作日期
const DATE_SERIAL_FROM = 36526;
const DATE_SERIAL_UNTIL = 54789;
// 14 位的年月日时分秒存成数值时，从这么大起
const COMPACT_DATE_TIME_FROM = 1e13;
// 合计与各笔之和相差不到这么多算相等
const AMOUNT_TOLERANCE = 0.005;
const AMOUNT_TEXT_PATTERN = /^(?:[A-Z]{3}\s*|[A-Z]{2}(?=\$))?[-+－−(（$¥￥€£₩\s]*(?:\d[\d,，]*(?:\.\d*)?|\.\d+)[-+)）\s]*(?:[A-Z]{3}|[CD]R|[元円圓圆원€£])?$/;
// 列名缺了或改了时，下面两种列里的数字不当成发生额：编号、账号（0 开头，或 10 位以上的整数）；余额、笔数
const IDENTIFIER_PATTERN = /^(?:0\d|\d{10,}$)/;
const NOT_AMOUNT_NAME_PATTERN = /余额|结余|笔数|balance/i;
// 列名全换了（如整段英文）时，看日期列、发生额列上的文字像不像这类列名，免得把「制表人 张三 复核人 李四」当成表头。
//   「收款人」「付款账号」不算发生额的列名
const DATE_NAME_PATTERN = /日|时间|date|time/i;
const AMOUNT_NAME_PATTERN = /额|[收付借贷支](?![款方]?[人户账帐行单])|存入|取出|[转汇][入出]|[入出][账帐金]|amount|amt|debit|credit|withdraw|deposit|payment|paid|receipt|money|\b(?:dr|cr|in|out)\b/i;
// 写成「无」「N/A」的格没有内容，不当成列名
const PLACEHOLDER_PATTERN = /^(?:无|暂无|空|n\/?a|nil|none|null)$/i;
// 汇总行以后，带着这种标签的一行是余额或合计，不是交易
const TOTALS_LABEL_PATTERN = /^(?:\S{0,4}(?:余额|结余|合计|小计|总计|累计)|(?:[a-z]+ )?(?:balance|total))\s*[:：]?$/i;

// 一格写的是什么：'data' 数字、日期、金额；'text' 文字（列名、说明）；'' 空白、只有标点（金额为 0 时常写成 -）或「无」「N/A」
function kindOf(cell, text) {
  if (text === '' || PLACEHOLDER_PATTERN.test(text)) return '';
  if (typeof cell !== 'string') return 'data';
  const hasLetter = /\p{L}/u.test(text);
  if (!/\p{N}/u.test(text)) return hasLetter ? 'text' : '';
  return !hasLetter || AMOUNT_TEXT_PATTERN.test(text) || parseDateValue(text, { excelDateSystem: 'unknown' }) ? 'data' : 'text';
}

// 比较列名时不计币种、空格与大小写：「收入(USD)」「收入（美元）」与「收入」是同一列。去掉以后什么都不剩的保持原样
function comparableNameOf(text) {
  const plain = text.replace(/\s/g, '').toLowerCase();
  return text.replace(/(?<![A-Za-z])[A-Z]{3}(?![A-Za-z])|\p{L}*[元圆币镑](?=[)）\]】])/gu, '')
    .replace(/[\s()（）[\]【】]/g, '').toLowerCase() || plain;
}

function isAmount(cell) {
  return AMOUNT_TEXT_PATTERN.test(normalizeCell(cell)) && hasEffectiveAmount(cell);
}

// dateParseOrder：模板的日期顺序。选了「年月日时分秒」时 14 位数字也是日期，时、月超出范围的同样算：那一段读到时会按无效日期
//   拒绝，这里不认就会整段漏读、不提示（⚠️ 资金口径，B395）
function isLikelyDate(cell, dateParseOrder) {
  if (typeof cell === 'number' && cell < COMPACT_DATE_TIME_FROM) return cell >= DATE_SERIAL_FROM && cell < DATE_SERIAL_UNTIL;
  const text = normalizeCell(cell);
  return text !== '' && isDateText(text, dateParseOrder);
}

// 带正负号的金额，认不出时为 0
function amountOf(cell) {
  const { creditAmount, debitAmount } = splitSignedAmountValue(cell);
  return Number(creditAmount || 0) - Number(debitAmount || 0);
}

function listNames(names) {
  const shown = `「${names.slice(0, LISTED_NAME_LIMIT).join('」「')}」`;
  return names.length > LISTED_NAME_LIMIT ? `${shown}等 ${names.length} 列` : shown;
}

// sheet：{ rows, headerIndex, columnIndex }，rows 为有内容的行 [{ rowNumber, cells, displayCells? }]，后两项为第一段表头的下标与起始列；
// headers：模板表头（含空白占位）；headerRowNumbers：认出的各段表头行号；summaryBreak：读到哪个汇总行停止（见 readers.js）；
// dateColumns、amountColumns：账单日期、发生额取自模板的第几列 [{ index, isText }]，isText 为从说明文字里筛出来的（特征值）；
// amountSides：收入、支出分别取自哪几列 [[index], [index]]，这样的模板一行只会有一侧有数；按正负号、按字段区分或拆分的不传；
// hasReadAmount(row)、hasReadDate(row)：按第一段的列截出来的一行，按模板的全部取值规则读不读得出发生额、账单日期；
// dateParseOrder：模板的日期顺序，与正式读取一致。
// 返回 [{ rowNumber, isAfterSummary, isRenamedOnly, reason }]，都读得准时为空数组。
function findMisreadSegments({
  sheet, headers, headerRowNumbers, summaryBreak = null, dateColumns, amountColumns, amountSides = null, hasReadAmount, hasReadDate, excelDateSystem = '1900',
  dateParseOrder = 'auto'
}) {
  // 发生额不从账单的列取时，看不出哪一行是交易
  if (!amountColumns.length) return [];
  const { rows, headerIndex, columnIndex } = sheet;
  const firstHeader = rows[headerIndex];
  const headerTexts = headers.map((header) => normalizeCell(header));
  const headerTextSet = new Set(headerTexts.filter(Boolean));
  const templateNames = headerTexts.map((text) => (text === '' ? '' : comparableNameOf(text)));
  const namedColumns = templateNames.flatMap((name, index) => (name === '' ? [] : [index]));
  const templateNameSet = new Set(templateNames.filter(Boolean));
  // 模板只取表头中间一段时，其余的列名不算多出来的
  const outsideNames = new Set(firstHeader.cells.map((cell) => normalizeCell(cell)).filter(Boolean).map(comparableNameOf)
    .filter((name) => !templateNameSet.has(name)));
  // 认出的一段，表头在模板的列以外多写了哪些列名：Map<列, 列名>（spec D3：末尾多一列也不导入）。第一段就有模板不取的列时不看：
  //   这样的模板本来只取其中一段连续的列，各段其余的列不同也照常导入
  const outerTextsOf = (cells) => new Map(cells.map((cell, column) => [column, normalizeCell(cell)])
    .filter(([column, text]) => (column < columnIndex || column >= columnIndex + headers.length) && kindOf(cells[column], text) === 'text'));
  const isWholeHeader = outerTextsOf(firstHeader.cells).size === 0;
  const addedColumnsOf = (cells) => (isWholeHeader ? outerTextsOf(cells) : new Map());
  const namesOf = (indexes) => new Set(indexes.map((index) => templateNames[index]).filter(Boolean));
  const indexesOf = (columns) => [...new Set(columns.filter(({ isText }) => !isText).map(({ index }) => index))];
  const dateNames = namesOf(dateColumns.map(({ index }) => index));
  const amountNames = namesOf(amountColumns.map(({ index }) => index));
  const keyDates = indexesOf(dateColumns);
  const keyAmounts = indexesOf(amountColumns);
  const sideNames = (amountSides || []).map(namesOf);
  const hasTwoSides = sideNames.length === 2 && sideNames.every((names) => names.size) && ![...sideNames[0]].some((name) => sideNames[1].has(name));

  const cellAt = (cells, index) => cells[columnIndex + index];
  const readCells = (cells) => headers.map((_header, index) => cellAt(cells, index) ?? '');
  // 汇总行以后没有读的行，另要按第一段的列看，日期、金额都是完整的写法（「共 1 页」不算）；日期不从账单的列取时看不出来
  const isUnreadTransaction = (cells) => keyDates.some((index) => isLikelyDate(cellAt(cells, index), dateParseOrder))
    && amountColumns.some(({ index, isText }) => (isText ? hasEffectiveAmount : isAmount)(cellAt(cells, index)))
    && !cells.some((cell) => TOTALS_LABEL_PATTERN.test(normalizeCell(cell)))
    && hasReadAmount(readCells(cells)) && hasReadDate(readCells(cells));
  // 一格写的是哪一天（当天零点的时间值），不是日期时为 null。日期列里的数值不论大小都当成日期序号，与正式读取相同
  const dayOf = (cell) => {
    const date = normalizeCell(cell) === '' ? null : parseDateValue(typeof cell === 'number' ? Math.floor(cell) : cell, { excelDateSystem, dateParseOrder });
    return date ? date.getTime() : null;
  };

  // 一行里的文字格 { texts: Map<列, 文字>, dataCount }。第一个数字、日期之前没有模板列名的是数据行，返回 null；一半以上的模板列名都在
  //   这一行的不会是数据行，列名前面的数字是页码之类（「2/2,日期,…」），不算
  const textCellsOf = (cells) => {
    const texts = new Map();
    let dataCount = 0;
    let hasTemplateName = false;
    const isHeaderNames = () => {
      const names = new Set(cells.map((cell) => normalizeCell(cell)).filter((text) => headerTextSet.has(text)));
      return names.size > 1 && names.size > headerTextSet.size / 2;
    };
    for (let column = 0; column < cells.length; column += 1) {
      const text = normalizeCell(cells[column]);
      const isTemplateName = headerTextSet.has(text);
      const kind = isTemplateName ? 'text' : kindOf(cells[column], text);
      if (kind === 'text') texts.set(column, text);
      if (isTemplateName) hasTemplateName = true;
      if (kind === 'data') {
        if (hasTemplateName) dataCount += 1;
        else if (!isHeaderNames()) return null;
      }
    }
    return texts.size > 1 ? { texts, dataCount } : null;
  };

  // 与模板表头比，这一行像不像另一段表头。行里的数字、日期算作多出来的列
  const compareHeader = ({ texts, dataCount }) => {
    const names = new Map([...texts].map(([column, text]) => [column, comparableNameOf(text)]));
    const present = new Set([...names.values()].filter((name) => templateNameSet.has(name)));
    const extraCount = dataCount + [...names.values()].filter((name) => !templateNameSet.has(name) && !outsideNames.has(name)).length;
    const missingCount = templateNameSet.size - present.size;
    const textAt = (index) => texts.get(columnIndex + index);
    const inPlace = namedColumns.filter((index) => names.get(columnIndex + index) === templateNames[index]);
    const hasSameLayout = dataCount === 0 && texts.size === namedColumns.length && namedColumns.every((index) => textAt(index) !== undefined);
    const isMostlyNamed = present.size > 1 && present.size > texts.size / 2 && [...dateNames, ...amountNames].some((name) => present.has(name));
    // 日期列与发生额列（从说明文字里取的不看）都写着文字，几个发生额列写得不一样，并且其中有列名没变，或像日期、发生额的列名
    const dateTexts = keyDates.map(textAt).filter(Boolean);
    const amountTexts = keyAmounts.map(textAt).filter(Boolean);
    const isHeaderByPosition = (!keyDates.length || dateTexts.length > 0) && (!keyAmounts.length || amountTexts.length > 0)
      && new Set(amountTexts).size === amountTexts.length
      && ([...keyDates, ...keyAmounts].some((index) => inPlace.includes(index))
        || dateTexts.some((text) => DATE_NAME_PATTERN.test(text)) || amountTexts.some((text) => AMOUNT_NAME_PATTERN.test(text)));
    return {
      names,
      present,
      hasSameLayout,
      inPlace,
      // 紧跟在表头下面时是另一张表，不是双行表头的第二行：日期的列名又写了一遍，或发生额列上写的是余额（如「日期 币种 余额」）
      isOwnTable: keyDates.some((index) => inPlace.includes(index)) || amountTexts.some((text) => NOT_AMOUNT_NAME_PATTERN.test(text)),
      // 列名一个不少；与模板相差不到一半；或列数、位置都一样，一半以上的列名没变
      isSimilar: present.size > 1 && ((missingCount === 0 && dataCount === 0)
        || Math.max(missingCount, extraCount) < templateNameSet.size / 2
        || (hasSameLayout && inPlace.length >= namedColumns.length / 2)),
      // 只用于第一段表头以后（读取会按第一段的列取它下面的行）：多半的格是模板列名（含日期或发生额的列名），或看位置像表头
      isOther: dataCount === 0 && (isMostlyNamed || isHeaderByPosition)
    };
  };

  // 按这一段自己的表头看一行：有日期和发生额时返回 { day, isBothSided }，否则返回 null。日期或发生额的列名缺了的，从没有列名或
  //   改了名的列里找；没有这样的列就是没有（如只有日期、余额的每日余额表）
  const createOwnReader = ({ texts }, { names, present }) => {
    const columnsOf = (wanted) => [...names].filter(([, name]) => wanted.has(name)).map(([column]) => column);
    const isUnknown = (column) => !templateNameSet.has(names.get(column)) && !outsideNames.has(names.get(column));
    const ownDates = columnsOf(dateNames);
    const ownAmounts = columnsOf(amountNames);
    const ownSides = hasTwoSides ? sideNames.map(columnsOf) : [];
    const lacksAmountName = [...amountNames].some((name) => !present.has(name));
    return (cells) => {
      const dateColumn = ownDates.length
        ? ownDates.find((column) => dayOf(cells[column]) !== null || isLikelyDate(cells[column], dateParseOrder))
        : cells.findIndex((cell, column) => (dateNames.size ? isUnknown(column) : !amountNames.has(names.get(column))) && isLikelyDate(cell, dateParseOrder));
      if (dateColumn === undefined || dateColumn < 0) return null;
      const hasAmount = ownAmounts.some((column) => hasEffectiveAmount(cells[column])) || (lacksAmountName && cells.some((cell, column) => (
        column !== dateColumn && isUnknown(column) && !NOT_AMOUNT_NAME_PATTERN.test(texts.get(column) || '')
        && isAmount(cell) && !IDENTIFIER_PATTERN.test(normalizeCell(cell))
      )));
      return hasAmount ? {
        day: dayOf(cells[dateColumn]),
        isBothSided: ownSides.length > 0 && ownSides.every((columns) => columns.some((column) => hasEffectiveAmount(cells[column])))
      } : null;
    };
  };

  // 逐行分块，每遇到一行表头换一块，start、end 为它下面各行的下标范围：isExact 为认出的各段（照常读取，只看 addedColumns：
  //   模板以外多出来的列，下面的交易在这些列里写着内容才算，旁边写的页码、「（续）」不算）；readRow、ownRow 为
  //   按第一段的列、按自己的表头看到的第一笔交易的行号
  const exactRows = new Set(headerRowNumbers);
  const blocks = [];
  let block = null;
  let isAfterSummary = false;
  let lastHeaderIndex = -1; // 上一行是表头时，紧跟着的一行文字是双行表头的第二行（如英文列名）
  const startBlock = (index, fields = {}) => {
    if (block) block.end = index;
    block = {
      row: null, start: index + 1, end: rows.length, isExact: false, isAfterSummary, readRow: 0, ownRow: 0, oneSidedCount: 0, bothSidedCount: 0, days: new Set(), ...fields
    };
    blocks.push(block);
  };
  rows.forEach((row, index) => {
    if (exactRows.has(row.rowNumber)) {
      startBlock(index, { isExact: true, addedColumns: addedColumnsOf(row.cells) });
      lastHeaderIndex = index;
      return;
    }
    const cells = row.displayCells || row.cells;
    if (summaryBreak && row.rowNumber === summaryBreak.rowNumber) {
      isAfterSummary = true;
      startBlock(index);
      // 第一列只是带汇总标签字样（如摘要「总收入金额调整」）的，这一行自己就是一笔交易
      if (!isStandaloneSummaryLabel(summaryBreak.labelText) && isUnreadTransaction(cells)) block.readRow = row.rowNumber;
      return;
    }
    const found = textCellsOf(row.cells);
    if (found) {
      const compared = compareHeader(found);
      const isSecondLine = lastHeaderIndex >= 0 && lastHeaderIndex === index - 1 && !compared.isOwnTable;
      if (compared.isSimilar || (compared.isOther && index > headerIndex && !isSecondLine)) {
        startBlock(index, { row, texts: found.texts, compared, readOwn: compared.isSimilar ? createOwnReader(found, compared) : null });
        lastHeaderIndex = index;
        return;
      }
      if (found.dataCount === 0) {
        if (isSecondLine) lastHeaderIndex = index;
        // 汇总行以后别的表的表头，它下面的行不是这份账单的交易
        else if (block && block.isAfterSummary && !block.row) block.otherTexts = found.texts;
        return;
      }
    }
    if (!block) return;
    if (block.isExact) {
      const hasAddedContent = () => [...block.addedColumns.keys()].some((column) => normalizeCell(cells[column]) !== '');
      if (!block.readRow && hasAddedContent() && hasReadAmount(readCells(cells))) block.readRow = row.rowNumber;
      return;
    }
    if (block.readOwn) {
      const own = block.readOwn(cells);
      if (own) {
        block.days.add(own.day);
        if (own.isBothSided) block.bothSidedCount += 1;
        else {
          block.oneSidedCount += 1;
          block.ownRow = block.ownRow || row.rowNumber;
        }
      }
    }
    if (block.readRow || index < headerIndex) return;
    // 改过的表头下面：读得出发生额就算，没有日期的也会进明细
    if (!block.isAfterSummary) {
      if (hasReadAmount(readCells(cells))) block.readRow = row.rowNumber;
      return;
    }
    // 汇总行以后、没有表头的行：在别的表的列里的、收支同时有数的（合计）不算
    if (block.row || !isUnreadTransaction(cells)) return;
    if (block.otherTexts && cells.every((cell, column) => normalizeCell(cell) === '' || block.otherTexts.has(column))) return;
    if (hasTwoSides && amountSides.every((indexes) => indexes.some((side) => hasEffectiveAmount(cellAt(cells, side))))) return;
    block.readRow = row.rowNumber;
  });

  // 汇总表：有收、支同时有数的行，并且一个日期一行（每日合计），或这样的行不少于一半（分币种合计）
  const isTotalsTable = ({ bothSidedCount, oneSidedCount, days }) => (
    bothSidedCount > 0 && (days.size === bothSidedCount + oneSidedCount || bothSidedCount >= oneSidedCount)
  );
  // 认出的各段里读到的交易，按日期分组
  const groupReadRows = () => {
    const rowsByDay = new Map();
    blocks.filter(({ isExact }) => isExact).forEach(({ start, end }) => rows.slice(start, end).forEach((row) => {
      const cells = row.displayCells || row.cells;
      const day = keyDates.map((index) => dayOf(cellAt(cells, index))).find((value) => value !== null);
      if (day === undefined || !keyAmounts.some((index) => hasEffectiveAmount(cellAt(cells, index)))) return;
      if (!rowsByDay.has(day)) rowsByDay.set(day, []);
      rowsByDay.get(day).push(cells);
    }));
    return rowsByDay;
  };
  // 每天都只有一侧有数的合计表，看列名和漏读的一段分不开，看金额：它比模板少列（摘要、流水号之类），每一行都等于日期（和币种等共有的
  //   列）相同的、读到的交易之和，读到的交易也正好各算一次。全是一行对一笔的，还要余额相同才算：两个账户同一天可能扣了同样的费用
  let readRowsByDay = null;
  const isSumOfReadRows = ({ start, end, compared, readOwn }) => {
    const shared = [...compared.names].filter(([, name]) => templateNameSet.has(name) && !dateNames.has(name))
      .map(([column, name]) => ({ column, index: templateNames.indexOf(name), isBalance: NOT_AMOUNT_NAME_PATTERN.test(name) }));
    if (compared.present.size === templateNameSet.size || !keyAmounts.every((index) => shared.some((item) => item.index === index))) return false;
    readRowsByDay = readRowsByDay || groupReadRows();
    const counted = new Set();
    let isProven = false;
    const isEverySum = rows.slice(start, end).every((row) => {
      const cells = row.displayCells || row.cells;
      const own = readOwn(cells);
      if (!own) return true;
      const added = (readRowsByDay.get(own.day) || []).filter((read) => !counted.has(read) && shared.every(({ column, index, isBalance }) => (
        isBalance || keyAmounts.includes(index) || normalizeCell(cells[column]) === '' || normalizeCell(cells[column]) === normalizeCell(cellAt(read, index))
      )));
      added.forEach((read) => counted.add(read));
      if (added.length > 1) isProven = true;
      return added.length > 0 && shared.every(({ column, index, isBalance }) => {
        const amount = amountOf(cells[column]);
        const isSame = (value) => Math.abs(value - amount) < AMOUNT_TOLERANCE;
        if (keyAmounts.includes(index)) return isSame(added.reduce((sum, read) => sum + amountOf(cellAt(read, index)), 0));
        if (!isBalance || normalizeCell(cells[column]) === '') return true;
        const isMatched = added.some((read) => isSame(amountOf(cellAt(read, index))));
        if (isMatched && amount !== 0) isProven = true;
        return isMatched;
      });
    });
    return isEverySum && isProven && counted.size === [...readRowsByDay.values()].reduce((count, list) => count + list.length, 0);
  };
  // 提示会写进日志与 Billflow 回执：那一行夹着账号时，长数字只留末四位
  const maskNumbers = (text) => text.replace(/\d(?=\d{4})/g, '*');
  const describeDifference = ({ row, texts, compared }) => {
    const start = row.cells.findIndex((_cell, column) => matchesExpectedHeadersAt(row.cells, column, headerTexts));
    if (start >= 0) return '不从同一列开始';
    const written = new Set(texts.values());
    const missing = [...headerTextSet].filter((text) => !written.has(text));
    const extra = [...texts].filter(([column, text]) => !headerTextSet.has(text) && !outsideNames.has(compared.names.get(column)))
      .map(([, text]) => maskNumbers(text));
    if (!missing.length && !extra.length) return '列的顺序或位置不同';
    return [missing.length ? `没有${listNames(missing)}` : '', extra.length ? `多了${listNames(extra)}` : ''].filter(Boolean).join('，');
  };
  return blocks
    .filter((item) => item.readRow || (!item.isExact && item.ownRow && !isTotalsTable(item) && !isSumOfReadRows(item)))
    .map((item) => {
      if (item.isExact) {
        const headerRow = rows[item.start - 1].rowNumber;
        const added = listNames([...item.addedColumns.values()].map(maskNumbers));
        return { rowNumber: headerRow, isAfterSummary: false, isRenamedOnly: false, reason: `第 ${headerRow} 行的表头比第 ${firstHeader.rowNumber} 行的多了${added}，下面还有交易` };
      }
      const rowNumber = item.row ? item.row.rowNumber : item.readRow;
      const problem = { rowNumber, isAfterSummary: item.isAfterSummary, isRenamedOnly: false };
      if (!item.isAfterSummary) {
        // 列数、位置都一样，日期与发生额的列名也没变，只是别的列改了名
        problem.isRenamedOnly = item.compared.hasSameLayout && [...keyDates, ...keyAmounts].every((index) => item.compared.inPlace.includes(index));
        problem.reason = `第 ${rowNumber} 行像另一段表头、下面还有交易，与第 ${firstHeader.rowNumber} 行的表头比，${describeDifference(item)}`;
      } else if (rowNumber === summaryBreak.rowNumber) {
        problem.reason = `第 ${rowNumber} 行第一列「${summaryBreak.labelText}」带有汇总行的字样，软件读到这里就停止，这一行和后面的交易都没有读`;
      } else {
        problem.reason = `第 ${summaryBreak.rowNumber} 行是汇总行「${summaryBreak.labelText}」，软件读到这里就停止，其下第 ${rowNumber} 行还有${item.row ? '表头和' : ''}交易`;
      }
      return problem;
    });
}

function assertNoMisreadSegments({ fileName, ...options }) {
  const problems = findMisreadSegments(options);
  if (!problems.length) return;
  const reasons = problems.map(({ reason }) => reason);
  const advice = [
    problems.some(({ isAfterSummary }) => !isAfterSummary)
      ? '按同一套列读会漏掉交易，或把支出读成收入，请把各段整理成同一种表头，或拆成几份文件、各用对应的模板导入；那里如果是汇总表，请删去' : '',
    problems.every(({ isRenamedOnly }) => isRenamedOnly) ? `只是这几列的名称常变的，可以在模板里勾选「${VARIABLE_HEADER_LABEL}」` : '',
    problems.some(({ isAfterSummary }) => isAfterSummary) ? '请把汇总行以后的内容拆成另一份文件，或删去中间的汇总行后再导入' : ''
  ].filter(Boolean).join('。');
  throw new FileValidationError(
    'STATEMENT_SEGMENT_MISREAD',
    `账单「${fileName}」有一段读不准，整份没有导入：${reasons.slice(0, LISTED_PROBLEM_LIMIT).join('；')}`
      + `${reasons.length > LISTED_PROBLEM_LIMIT ? `；另有 ${reasons.length - LISTED_PROBLEM_LIMIT} 处` : ''}。${advice}`,
    { detailLines: reasons }
  );
}

module.exports = { assertNoMisreadSegments, findMisreadSegments };
