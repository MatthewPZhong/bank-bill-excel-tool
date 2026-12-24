'use strict';

// 平盘对账·导入（在后台线程运行）。一次导入一张表：
//   平盘渠道分工表      读第 1 个工作表：须有「换汇渠道」列与至少一个名称带“分工”的列；结果直接返回（数据很小，存主库）
//   其余三张（系统导出） 可以一次给多个 xlsx 文件（系统按行数上限拆开导出的同一张表）：每个文件第 1 个工作表的表头须与内置表头逐列一致；
//                       逐行校验后合写成一个数据文件（staging 内），由服务改名到位。文件按调用方给的顺序接续，行号见 files.js seqOf。
// 任一行不合格整表不导入。差错中心全量表的「业务主键」不得为空或重复（调整时按它认行，spec I9）；跨文件同样查，
//   查重靠排序后比相邻两行，不把全部业务主键放进内存（一张表可以有上千万行）。
// 平盘交易对账单另生成 orders：每个业务订单号最前一行的备注、扩展信息与行数（运行时按订单号带出）。
// 只读第 1 个工作表：其余工作表里还有内容时整份不导入（避免漏读而不自知）。
// 文字里大写的 _XHHHH_ 写法（如 AC_X0041_01）读取库会解成另一个字，两个不同的单号会读成同一个，读到即不导入。
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { openRichWorkbook } = require('../../backend/xlsx/rich-workbook');
const {
  INPUT_KINDS, INPUT_LABELS, INPUT_HEADERS, AMOUNT_HEADERS, DATE_HEADERS, ASSIGNMENT_CHANNEL_HEADER, ASSIGNMENT_COLUMN_MARK, W, S, RESULT_UNPROCESSED
} = require('../../backend/position-recon/definitions');
const { rawText, encodeCell, textOf, sameDataValue } = require('../../backend/position-recon/cells');
const { DDL, SEQ_FILE_STRIDE, seqOf, locateSeq, attachScratch, createFile, writeMeta, fsyncFile } = require('../../backend/position-recon/files');
const { sha256File, stageOriginal } = require('./originals');

const MIB = 1024 * 1024;
const READER_BUDGETS = Object.freeze({ memoryBudgetBytes: 32 * MIB, directReadCacheBytes: 16 * MIB, lruMaxEntries: 8192,
  rejectUppercaseXstringEscape: true });
const COMMIT_EVERY = 20000;
const ERROR_LIMIT = 200;
const ASSIGNMENT_MAX_ROWS = 20000;
const ASSIGNMENT_MAX_COLUMNS = 200;
const MESSAGE_LIMIT = 500;
const MAX_FILES = 200;

function clip(message) {
  const text = String(message);
  return text.length <= MESSAGE_LIMIT ? text : `${Array.from(text).slice(0, MESSAGE_LIMIT).join('')}…`;
}
// names：各文件的名称；不止一个文件时每条说明带上是哪个文件。fileIndex 为 null 表示不针对某个文件。
// 说明按（文件，行）排列：读表时本来就是这个顺序；查重在全部读完之后才做，补进来的说明按行号归位。
function createErrors(names = []) {
  const errors = [];
  let count = 0;
  const orderOf = (fileIndex, row) => (fileIndex === null ? Infinity : seqOf(fileIndex, row === null ? SEQ_FILE_STRIDE - 1 : row));
  const entry = (row, message, fileIndex) => ({ row, message: clip(message),
    ...(names.length > 1 && fileIndex !== null ? { file: names[fileIndex] } : {}), order: orderOf(fileIndex, row) });
  let current = 0;
  return {
    // 之后 add 的说明默认属于这个文件。
    useFile(fileIndex) { current = fileIndex; },
    add(row, message, fileIndex = current) { count += 1; if (errors.length < ERROR_LIMIT) errors.push(entry(row, message, fileIndex)); },
    // 一批事后才知道的说明（已按行号取了最靠前的若干条）：total 是这类问题的总数。
    merge(total, items) {
      count += total;
      errors.push(...items.map((item) => entry(item.row, item.message, item.fileIndex)));
      errors.sort((left, right) => left.order - right.order);
      errors.length = Math.min(errors.length, ERROR_LIMIT);
    },
    get count() { return count; },
    get list() { return errors.map(({ order: _order, ...rest }) => rest); }
  };
}
// 读取失败的说明：{ row, message }。
function describeReadFailure(error) {
  const context = error && error.context;
  const fragment = context && typeof context.ambiguousEscape === 'string' ? context.ambiguousEscape : '';
  if (fragment) {
    return { row: Number.isInteger(context.rowIndex) ? context.rowIndex : null,
      message: `文字里有「${fragment}」这样的写法，无法确定它就是这几个字符还是代表另一个字（读错会把不同的单号当成同一个），这份文件不导入。请在 Excel 里查找「${fragment}」（勾选区分大小写）改掉后重新导入` };
  }
  return { row: null, message: `无法读取 Excel 文件（仅支持 .xlsx）：${error && error.message ? error.message : String(error)}` };
}
const hasContent = (cell) => Boolean(cell) && (cell.hasFormula || cell.cellType === 'error' || rawText(cell) !== '');
// 第 1 个工作表之外还有内容的工作表名称。
async function otherSheetsWithContent(workbook, primaryIndex) {
  const names = [];
  for (let index = 0; index < workbook.sheets.length; index += 1) {
    if (index === primaryIndex) continue;
    let found = false;
    await workbook.scanSheet(index, (row) => { if (!found && row.cells.some(hasContent)) found = true; });
    if (found) names.push(String(workbook.sheets[index].name || `第 ${index + 1} 个工作表`));
  }
  return names;
}
// 工作表里有合并单元格时的说明（scanned：scanSheet 的返回值）；没有则返回 ''。
// 被合并盖住的格子读出来是空的：分工表里会漏掉渠道，调整页里会被当成“两项留空 = 取消销账”，所以一律不采用，不替用户向下填。
function mergedCellsProblem(scanned) {
  if (!scanned || !scanned.mergedRangeCount) return '';
  const sample = scanned.mergedRanges.slice(0, 5).join('、');
  return `工作表里有 ${scanned.mergedRangeCount} 处合并单元格${sample ? `（如 ${sample}）` : ''}，被合并的格子读出来是空的。请取消合并、逐行填写后再导入`;
}
// 单元格不能直接取值的原因；可以取值时返回 ''。
function cellProblem(cell) {
  if (!cell) return '';
  if (cell.hasFormula) return '含公式，请粘贴为数值后再导入';
  if (cell.cellType === 'error') return '含 Excel 错误值';
  return '';
}

function rowCells(row, width) {
  const cells = new Array(width).fill(undefined);
  const overflow = [];
  for (const cell of row.cells) {
    if (cell.columnIndex < width) cells[cell.columnIndex] = cell;
    else if (cell.hasFormula || rawText(cell) !== '') overflow.push(cell.columnIndex + 1);
  }
  return { cells, overflow };
}

function describeHeaderMismatch(actual, expected) {
  const lines = [];
  const width = Math.max(actual.length, expected.length);
  for (let index = 0; index < width && lines.length < 6; index += 1) {
    const want = expected[index];
    const got = actual[index] ?? '';
    if (want === got) continue;
    if (want === undefined) lines.push(`第 ${index + 1} 列「${got}」多出`);
    else lines.push(`第 ${index + 1} 列应为「${want}」，实际为「${got || '（空）'}」`);
  }
  return lines.join('；');
}

function readAssignment(scan, errors) {
  let header = null;
  let channelIndex = -1;
  let columns = [];
  let headerBad = false;
  const rows = [];
  const seenChannels = new Map();
  return scan((row) => {
    if (!header) {
      if (row.rowIndex !== 1) { errors.add(row.rowIndex, '表头必须位于第一行'); header = []; headerBad = true; return; }
      header = [];
      for (const cell of row.cells) {
        // 超出列数上限的表头不能悄悄略过：那里可能还有一个「换汇渠道」列或新的分工列。
        if (cell.columnIndex >= ASSIGNMENT_MAX_COLUMNS) {
          if (hasContent(cell)) errors.add(1, `分工表最多 ${ASSIGNMENT_MAX_COLUMNS} 列，第 ${cell.columnIndex + 1} 列还有内容`);
          continue;
        }
        if (cellProblem(cell)) errors.add(1, `表头第 ${cell.columnIndex + 1} 列${cellProblem(cell)}`);
        header[cell.columnIndex] = rawText(cell);
      }
      channelIndex = header.indexOf(ASSIGNMENT_CHANNEL_HEADER);
      if (channelIndex >= 0 && header.indexOf(ASSIGNMENT_CHANNEL_HEADER, channelIndex + 1) >= 0) errors.add(1, `表头有不止一个「${ASSIGNMENT_CHANNEL_HEADER}」列`);
      columns = header.map((name, index) => ({ name: name || '', index })).filter((item) => item.name.includes(ASSIGNMENT_COLUMN_MARK));
      if (channelIndex < 0) errors.add(1, `表头缺少「${ASSIGNMENT_CHANNEL_HEADER}」列`);
      if (!columns.length) errors.add(1, `表头没有名称带“${ASSIGNMENT_COLUMN_MARK}”的列`);
      const names = columns.map((item) => item.name);
      const repeated = names.find((name, index) => names.indexOf(name) !== index);
      if (repeated) errors.add(1, `表头有重复的分工列「${repeated}」`);
      headerBad = errors.count > 0;
      return;
    }
    if (headerBad || channelIndex < 0) return;
    const values = [];
    const used = new Map([[channelIndex, ASSIGNMENT_CHANNEL_HEADER], ...columns.map((item) => [item.index, item.name])]);
    let bad = false;
    for (const cell of row.cells) {
      // 换汇渠道与各分工列决定哪些渠道归谁处理：公式的缓存值可能是旧的，错误值会变成一个可选的“分工”，都不采用。
      // 公式在哪一列都不行：数组公式只在起始格留有公式，算出的结果可以铺到右边的换汇渠道、分工列，那些格子看起来只是普通的值。
      if (cell.hasFormula) { bad = true; errors.add(row.rowIndex, `${used.has(cell.columnIndex) ? `「${used.get(cell.columnIndex)}」` : `第 ${cell.columnIndex + 1} 列`}含公式，请把整张分工表粘贴为数值后再导入`); }
      else if (used.has(cell.columnIndex) && cellProblem(cell)) { bad = true; errors.add(row.rowIndex, `「${used.get(cell.columnIndex)}」${cellProblem(cell)}`); }
      // 取值与全量表、对账单的换汇渠道同一口径（数值取规范十进制写法、首尾空白不计），两边才对得上。
      if (cell.columnIndex < ASSIGNMENT_MAX_COLUMNS) values[cell.columnIndex] = textOf(encodeCell(cell));
      else if (hasContent(cell)) { bad = true; errors.add(row.rowIndex, `分工表最多 ${ASSIGNMENT_MAX_COLUMNS} 列，第 ${cell.columnIndex + 1} 列还有内容`); }
    }
    const channel = values[channelIndex] || '';
    if (bad || !channel) return;
    if (channel === '__proto__') { errors.add(row.rowIndex, '换汇渠道名称不能是「__proto__」'); return; }
    if (seenChannels.has(channel)) { errors.add(row.rowIndex, `换汇渠道「${channel}」与第 ${seenChannels.get(channel)} 行重复，一个渠道只能有一行`); return; }
    seenChannels.set(channel, row.rowIndex);
    if (rows.length >= ASSIGNMENT_MAX_ROWS) { errors.add(row.rowIndex, `分工表行数超过 ${ASSIGNMENT_MAX_ROWS} 行`); return; }
    rows.push({ channel, values: columns.map((item) => values[item.index] || '') });
  }).then(() => {
    if (!header) errors.add(null, '文件是空的，没有表头');
    else if (!errors.count && !rows.length) errors.add(null, '没有换汇渠道不为空的数据行');
    // 所有分工列都没填：导进来也选不出任何分工。
    else if (!errors.count && !rows.some((row) => row.values.some(Boolean))) errors.add(null, '各分工列都没有填写内容，无法选择渠道分工');
    return { columns: columns.map((item) => item.name), rows };
  });
}

// 一份输入表的写入器：各文件依次 scanFile，最后 finish。任一步有不合格，文件留在 staging 随目录删除（新建文件不写回滚日志）。
function createTableWriter({ kind, stagingDir, checkCancel, fileNames }, errors) {
  const headers = INPUT_HEADERS[kind];
  const width = headers.length;
  const fileName = `${randomUUID()}.sqlite`;
  const filePath = path.join(stagingDir, fileName);
  const scratchPath = path.join(stagingDir, `${randomUUID()}.scratch`);
  const db = createFile(filePath);
  const isSource = kind === INPUT_KINDS.SOURCE;
  const isStatement = kind === INPUT_KINDS.STATEMENT;
  let rowCount = 0;
  let pending = 0;
  const channels = new Set();
  const contents = new Map();
  if (isStatement) attachScratch(db, 'scratch', scratchPath);
  db.exec(`${DDL.meta}; ${DDL.inputRows}; ${isStatement ? `${DDL.inputOrders}; CREATE TABLE scratch.refs (order_no TEXT, seq INTEGER, remark TEXT, extension TEXT); CREATE TABLE scratch.row_hashes (hash BLOB, file INTEGER);` : ''} BEGIN`);
  const columnTypes = headers.map((header) => (AMOUNT_HEADERS.includes(header) ? 'amount' : DATE_HEADERS.includes(header) ? 'date' : ''));
  const insert = db.prepare('INSERT INTO rows (seq, k1, k2, k3, flag, cells) VALUES (?, ?, ?, ?, ?, ?)');
  const insertRef = isStatement ? db.prepare('INSERT INTO scratch.refs (order_no, seq, remark, extension) VALUES (?, ?, ?, ?)') : null;
  // 对账单没有可查重的键：不止一个文件时记下每行的摘要，好说明有多少行在不止一个文件里出现（两份导出的时间范围重叠）。
  const insertHash = isStatement && fileNames.length > 1 ? db.prepare('INSERT INTO scratch.row_hashes (hash, file) VALUES (?, ?)') : null;

  // 读一个文件的第 1 个工作表。返回这个文件的数据行数。
  // 不止一个文件时另算这个文件的内容摘要（各行的查重用的值，按行的先后）：同一份表重复导出的两个文件，创建时间、单元格格式可以不同，数据相同。
  async function scanFile(scan, fileIndex) {
    const content = fileNames.length > 1 ? createHash('sha256') : null;
    let headerSeen = false;
    let headerBad = false;
    let fileRows = 0;
    await scan((row) => {
      const { cells, overflow } = rowCells(row, width);
      if (!headerSeen) {
        headerSeen = true;
        if (row.rowIndex !== 1) { headerBad = true; errors.add(row.rowIndex, '表头必须位于第一行'); return; }
        const formula = cells.findIndex((cell) => cellProblem(cell));
        if (formula >= 0) { headerBad = true; errors.add(1, `表头第 ${formula + 1} 列${cellProblem(cells[formula])}`); return; }
        const actual = cells.map((cell) => rawText(cell));
        for (const column of overflow) actual[column - 1] = rawText(row.cells.find((cell) => cell.columnIndex === column - 1));
        if (overflow.length || headers.some((header, index) => actual[index] !== header)) {
          headerBad = true;
          errors.add(1, `表头须与「${INPUT_LABELS[kind]}」模板的 ${width} 列完全一致：${describeHeaderMismatch(Array.from(actual, (value) => value ?? ''), headers)}`);
        }
        return;
      }
      if (headerBad) return;
      if (!overflow.length && !cells.some(hasContent)) return;
      if (row.rowIndex >= SEQ_FILE_STRIDE) throw new Error('工作表的行号超出 Excel 的行数上限');
      rowCount += 1;
      fileRows += 1;
      if (rowCount % 1024 === 0) checkCancel();
      const problems = [];
      if (overflow.length) problems.push(`第 ${overflow.join('、')} 列超出模板列数`);
      cells.forEach((cell, index) => {
        if (!cell) return;
        if (cell.hasFormula) problems.push(`${headers[index]}含公式，请提供原始值`);
        else if (cell.cellType === 'error') problems.push(`${headers[index]}含 Excel 错误值`);
        else if (rawText(cell).includes('\u0000')) problems.push(`${headers[index]}含空字符（U+0000）`);
      });
      const stored = cells.map((cell) => encodeCell(cell));
      const seq = seqOf(fileIndex, row.rowIndex);
      let k1 = null;
      let k2 = null;
      let k3 = null;
      let flag = null;
      if (isSource) {
        k1 = textOf(stored[W.channel]);
        k2 = textOf(stored[W.orderNo]);
        k3 = textOf(stored[W.bizKey]) || null;
        flag = textOf(stored[W.result]) === RESULT_UNPROCESSED ? 1 : 0;
        if (!k3) problems.push('业务主键不能为空');
      } else if (isStatement) {
        k1 = textOf(stored[S.channel]);
        k2 = textOf(stored[S.orderNo]);
      }
      if (problems.length) errors.add(row.rowIndex, problems.join('；'));
      const text = JSON.stringify(stored);
      const sameData = content ? JSON.stringify(stored.map((cell, index) => sameDataValue(cell, columnTypes[index]))) : '';
      if (content) content.update(sameData).update('\n');
      // 已经有不合格的行：这份文件不会被采用，后面的行不必存内容；全量表仍记下业务主键，好把重复的一并查出来。
      if (errors.count) {
        if (k3) insert.run(seq, null, null, k3, null, '');
      } else {
        if (k1) channels.add(k1);
        insert.run(seq, k1, k2, k3, flag, text);
        if (insertHash) insertHash.run(createHash('sha256').update(sameData).digest().subarray(0, 12), fileIndex);
        if (isStatement && k2) insertRef.run(k2, seq, textOf(stored[S.remark]), textOf(stored[S.extension]));
      }
      if (++pending >= COMMIT_EVERY) { db.exec('COMMIT; BEGIN'); pending = 0; }
    });
    if (!headerSeen) errors.add(null, '文件是空的，没有表头');
    if (content && fileRows) {
      const digest = content.digest('hex');
      if (contents.has(digest)) errors.add(null, `与「${fileNames[contents.get(digest)]}」的数据完全相同（${fileRows} 行逐行一致），应是同一份表重复导出，请只保留一个`);
      else contents.set(digest, fileIndex);
    }
    return fileRows;
  }

  // 全量表：业务主键不得重复。按业务主键排序后比相邻两行；说明里指向同一业务主键最靠前的那一行。
  function checkDuplicateKeys() {
    const found = [];
    let total = 0;
    let previous = null;
    let first = 0;
    let scanned = 0;
    for (const row of db.prepare('SELECT k3, seq FROM rows WHERE k3 IS NOT NULL ORDER BY k3, seq').iterate()) {
      if (++scanned % 8192 === 0) checkCancel();
      if (row.k3 !== previous) { previous = row.k3; first = row.seq; continue; }
      total += 1;
      found.push({ seq: row.seq, first, key: row.k3 });
      if (found.length >= ERROR_LIMIT * 2) { found.sort((left, right) => left.seq - right.seq); found.length = ERROR_LIMIT; }
    }
    if (!total) return;
    found.sort((left, right) => left.seq - right.seq);
    errors.merge(total, found.slice(0, ERROR_LIMIT).map((item) => {
      const at = locateSeq(item.seq);
      const origin = locateSeq(item.first);
      return { fileIndex: at.fileIndex, row: at.row,
        message: `业务主键「${item.key}」与${fileNames.length > 1 ? `「${fileNames[origin.fileIndex]}」` : ''}第 ${origin.row} 行重复` };
    }));
  }

  // files：[{ name, sha256, rows }]。返回 { fileName, rowCount, channelCount, repeatedRows }；不合格返回 null。
  // repeatedRows：对账单里在不止一个文件中出现的数据行有几种（只说明、不拦截：无法断定是重复导出还是本来就有两行一样的）。
  function finish(files) {
    if (isSource) checkDuplicateKeys();
    // 账单修复表可以只有表头：当期没有要修复的账单是正常情况，本阶段也只校验与保存（spec I7）。
    if (!errors.count && !rowCount && kind !== INPUT_KINDS.REPAIR) errors.add(null, fileNames.length > 1 ? '这些文件都没有数据行' : '文件没有数据行', null);
    if (errors.count) return null;
    let repeatedRows = 0;
    if (insertHash) {
      checkCancel();
      repeatedRows = db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM scratch.row_hashes GROUP BY hash HAVING MIN(file) <> MAX(file))`).get().n;
    }
    if (isStatement) {
      checkCancel();
      // 同一业务订单号取表内最前一行（MIN(seq) 所在行）的备注、扩展信息，并记行数。
      db.exec(`INSERT INTO orders (order_no, remark, extension, n)
        SELECT order_no, remark, extension, n FROM (SELECT order_no, MIN(seq) AS first, remark, extension, COUNT(*) AS n FROM scratch.refs GROUP BY order_no)
        ORDER BY order_no`);
    }
    writeMeta(db, { kind, files: JSON.stringify(files) });
    db.exec('COMMIT');
    return { fileName, rowCount, channelCount: channels.size, repeatedRows };
  }
  function close() {
    try { if (isStatement) { try { db.exec('DETACH DATABASE scratch'); } catch (_error) { /* 事务未结束时关库即可 */ } } } finally { db.close(); }
    fs.rmSync(scratchPath, { force: true });
  }
  return { scanFile, finish, close, filePath };
}

// 读一个 xlsx 的第 1 个工作表；read(scan) 做具体的读取。合并单元格、其余工作表有内容、读取失败都记进 errors。
async function readWorkbook(filePath, { stagingDir, checkCancel, cancelToken }, errors, read) {
  let workbook = null;
  try {
    workbook = await openRichWorkbook(filePath, { ...READER_BUDGETS, cancelToken, sstTempRoot: path.join(stagingDir, `sst-${randomUUID()}`) });
    let scanned = null;
    const before = errors.count;
    const result = await read(async (onRow) => { scanned = await workbook.scanSheet(0, onRow); return scanned; });
    if (mergedCellsProblem(scanned)) errors.add(null, mergedCellsProblem(scanned));
    if (errors.count === before && workbook.sheets.length > 1) {
      const others = await otherSheetsWithContent(workbook, 0);
      if (others.length) {
        errors.add(null, `只读取第一个工作表「${workbook.sheets[0].name}」，但工作表${others.slice(0, 5).map((name) => `「${name}」`).join('、')}${others.length > 5 ? ' 等' : ''}里也有内容（含隐藏的工作表）。为避免漏读，请把要导入的数据放在同一个工作表、删掉其余工作表后重新导入`);
      }
    }
    return result;
  } catch (error) {
    if (error && error.code === 'POSITION_RECON_CANCELLED') throw error;
    checkCancel();
    const failure = describeReadFailure(error);
    errors.add(failure.row, failure.message);
    return null;
  } finally {
    if (workbook) await workbook.close();
  }
}

// payload：{ kind, filePaths, stagingDir, keepOriginals }（filePaths 的顺序即行的先后；也接受单个 filePath）。
// keepOriginals：把各文件原样存进 staging（见 originals.js），返回的 originals 依次是 { name, sha256, sizeBytes, rows }；不存时为空数组。
// 返回 { status: 'success', sha256, files, originals, ... } 或 { status: 'rejected', errorCount, errors: [{ row, message, file? }] }。
// sha256：一个文件时是它的摘要；多个文件时是各文件摘要按顺序再取的摘要（换了文件、换了顺序都会变）。
async function runImport({ kind, filePath, filePaths = [filePath], stagingDir, keepOriginals = false }, { checkCancel }) {
  if (!Object.values(INPUT_KINDS).includes(kind)) throw new TypeError('未知的导入类型');
  if (!Array.isArray(filePaths) || !filePaths.length || filePaths.some((item) => typeof item !== 'string' || !item)) throw new TypeError('没有要导入的文件');
  const names = filePaths.map((item) => path.basename(item));
  const errors = createErrors(names);
  const reject = () => ({ status: 'rejected', kind, errorCount: errors.count, errors: errors.list });
  if (kind === INPUT_KINDS.ASSIGNMENT && filePaths.length > 1) { errors.add(null, '平盘渠道分工表一次只能导入一个文件', null); return reject(); }
  if (filePaths.length > MAX_FILES) { errors.add(null, `一次最多导入 ${MAX_FILES} 个文件，这次选了 ${filePaths.length} 个`, null); return reject(); }
  const cancelToken = { get cancelled() { try { checkCancel(); return false; } catch (_error) { return true; } } };
  // 先取各文件的摘要：选重了同一份文件（整个文件完全相同）时不导入——对账单没有可查重的键，会把每一行都算两遍。
  // 文件不同、里面的数据完全相同的（重复导出），读表时按内容摘要查（scanFile）。
  const digests = [];
  for (const item of filePaths) digests.push(await sha256File(item, checkCancel));
  const sha256 = digests.length === 1 ? digests[0] : createHash('sha256').update(JSON.stringify(digests)).digest('hex');
  const context = { stagingDir, checkCancel, cancelToken };
  // 读完一个文件之后：摘要须与开始时相同（读取期间文件被替换时不导入）。要存原始文件时，复制与核对是同一遍读取。
  const sizes = new Map();
  const confirmUnchanged = async (item, expected) => {
    if (!keepOriginals) return await sha256File(item, checkCancel) === expected;
    const staged = await stageOriginal(item, { stagingDir, expected, checkCancel });
    if (staged) sizes.set(expected, staged.sizeBytes);
    return Boolean(staged);
  };
  const originalsOf = (files) => (keepOriginals ? files.map((item) => ({ ...item, sizeBytes: sizes.get(item.sha256) })) : []);

  if (kind === INPUT_KINDS.ASSIGNMENT) {
    const assignment = await readWorkbook(filePaths[0], context, errors, (scan) => readAssignment(scan, errors));
    if (!errors.count && !await confirmUnchanged(filePaths[0], sha256)) errors.add(null, '文件在导入过程中被修改，请确认后重新导入');
    if (errors.count) return reject();
    const files = [{ name: names[0], sha256, rows: assignment.rows.length }];
    return { status: 'success', kind, sha256, rowCount: assignment.rows.length, assignment, files, originals: originalsOf(files) };
  }

  const writer = createTableWriter({ kind, stagingDir, checkCancel, fileNames: names }, errors);
  let result = null;
  try {
    const files = [];
    for (let index = 0; index < filePaths.length; index += 1) {
      errors.useFile(index);
      // 与前面某个文件完全相同：不用再读一遍。只有表头、没有数据行的不算选重（spec I24）。
      const same = digests.indexOf(digests[index]);
      if (same !== index) {
        if (files[same].rows) errors.add(null, `与「${names[same]}」的内容完全相同，请确认是不是选重了`);
        files.push({ name: names[index], sha256: digests[index], rows: 0 });
        continue;
      }
      const rows = await readWorkbook(filePaths[index], context, errors, (scan) => writer.scanFile(scan, index));
      if (!errors.count && !await confirmUnchanged(filePaths[index], digests[index])) errors.add(null, '文件在导入过程中被修改，请确认后重新导入');
      files.push({ name: names[index], sha256: digests[index], rows: rows || 0 });
    }
    result = writer.finish(files);
    if (!result) return reject();
    result.files = files;
    result.originals = originalsOf(files);
  } finally {
    writer.close();
  }
  fsyncFile(writer.filePath);
  return { status: 'success', kind, sha256, ...result };
}

module.exports = { runImport, describeHeaderMismatch, describeReadFailure, cellProblem, hasContent, mergedCellsProblem };
