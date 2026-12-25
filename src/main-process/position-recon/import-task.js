'use strict';

// 平盘对账·导入（在后台线程运行）。一次导入一张表：
//   平盘渠道分工表      读第 1 个工作表：须有「换汇渠道」列与至少一个名称带“分工”的列；结果直接返回（数据很小，存主库）。
//                       「平盘对账方式」列可有可无：hasMethod 记有没有这一列，有的话每行另存 method（v3.2.38 之前导入、存在主库里的没有这两项）
//   其余各表（系统导出） 可以一次给多个 xlsx 文件（系统按行数上限拆开导出的同一张表）：每个文件第 1 个工作表的表头须与内置表头逐列一致
//                       （银行对账单另接受模板文件当前版本的表头）；逐行校验后合写成一个数据文件（staging 内），由服务改名到位。
//                       文件按调用方给的顺序接续，行号见 files.js seqOf。每张表存成什么样见各自的说明（table-specs.js、fund-nature/table-specs.js）。
// 任一行不合格整表不导入。要按键认行的表（业务主键、BizId），键不得为空或重复；跨文件同样查，
//   查重靠排序后比相邻两行，不把全部键放进内存（一张表可以有上千万行）。
// 只读第 1 个工作表：其余工作表里还有内容时整份不导入（避免漏读而不自知）。
// 文字里大写的 _XHHHH_ 写法（如 AC_X0041_01）读取库会解成另一个字，两个不同的单号会读成同一个，读到即不导入。
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { openRichWorkbook } = require('../../backend/xlsx/rich-workbook');
const { INPUT_KINDS, ASSIGNMENT_CHANNEL_HEADER, ASSIGNMENT_METHOD_HEADER, ASSIGNMENT_COLUMN_MARK } = require('../../backend/position-recon/definitions');
const { rawText, encodeCell, textOf, sameDataValue } = require('../../backend/position-recon/cells');
const { SEQ_FILE_STRIDE, seqOf } = require('../../backend/position-recon/files');
const { sha256File, stageOriginal } = require('./originals');
const { ERROR_LIMIT } = require('./table-file');
const { WRITEOFF_TABLES } = require('./table-specs');
const { FUND_TABLES } = require('./fund-nature/table-specs');

const TABLES = Object.freeze({ ...WRITEOFF_TABLES, ...FUND_TABLES });
const MIB = 1024 * 1024;
// 各处读 xlsx 用的选项。allowStyleCountMismatch：WPS 另存的文件，样式表里登记的条目数会与实际差 1（Excel、WPS 都照常打开），不因此拒收。
const READER_OPTIONS = Object.freeze({ memoryBudgetBytes: 32 * MIB, directReadCacheBytes: 16 * MIB, lruMaxEntries: 8192,
  rejectUppercaseXstringEscape: true, allowStyleCountMismatch: true });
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
  let methodIndex = -1;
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
      methodIndex = header.indexOf(ASSIGNMENT_METHOD_HEADER);
      for (const [name, index] of [[ASSIGNMENT_CHANNEL_HEADER, channelIndex], [ASSIGNMENT_METHOD_HEADER, methodIndex]]) {
        if (index >= 0 && header.indexOf(name, index + 1) >= 0) errors.add(1, `表头有不止一个「${name}」列`);
      }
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
    rows.push({ channel, values: columns.map((item) => values[item.index] || ''), ...(methodIndex >= 0 ? { method: values[methodIndex] || '' } : {}) });
  }).then(() => {
    if (!header) errors.add(null, '文件是空的，没有表头');
    else if (!errors.count && !rows.length) errors.add(null, '没有换汇渠道不为空的数据行');
    // 所有分工列都没填：导进来也选不出任何分工。
    else if (!errors.count && !rows.some((row) => row.values.some(Boolean))) errors.add(null, '各分工列都没有填写内容，无法选择渠道分工');
    return { columns: columns.map((item) => item.name), rows, hasMethod: methodIndex >= 0 };
  });
}

// 一张系统导出表的写入器：各文件依次 scanFile，最后 finish。任一步有不合格，文件留在 staging 随目录删除（新建文件不写回滚日志）。
// spec：这张表的说明（见 table-specs.js）；payload：服务交来的参数，原样给说明里的 layouts、createSink。
function createTableWriter({ spec, stagingDir, checkCancel, fileNames, payload }, errors) {
  const { headers, label } = spec;
  // 接受的表头：内置的在前。
  const layouts = [{ headers, sourceIndex: null, problem: '' }, ...(spec.layouts ? spec.layouts(payload) : [])];
  const widest = Math.max(...layouts.map((layout) => layout.headers.length));
  const columnTypes = headers.map((header) => (spec.amountHeaders.includes(header) ? 'amount' : spec.dateHeaders.includes(header) ? 'date' : ''));
  const encoding = { excelDecimals: Boolean(spec.excelDecimals) };
  const sink = spec.createSink({ stagingDir, fileNames, checkCancel, errors, payload });
  let rowCount = 0;
  const contents = new Map();

  // 认出这个文件用的是哪一种表头；都不是时记下与内置表头的差异，返回 null。
  function layoutOf(row, cells, overflow) {
    if (row.rowIndex !== 1) { errors.add(row.rowIndex, '表头必须位于第一行'); return null; }
    const formula = cells.findIndex((cell) => cellProblem(cell));
    if (formula >= 0) { errors.add(1, `表头第 ${formula + 1} 列${cellProblem(cells[formula])}`); return null; }
    const actual = cells.map((cell) => rawText(cell));
    for (const column of overflow) actual[column - 1] = rawText(row.cells.find((cell) => cell.columnIndex === column - 1));
    while (actual.length && !actual[actual.length - 1]) actual.pop();
    const layout = overflow.length ? null : layouts.find((item) => actual.length === item.headers.length && item.headers.every((header, index) => actual[index] === header));
    if (layout && layout.problem) { errors.add(1, layout.problem); return null; }
    if (layout) return layout;
    errors.add(1, `表头须与「${label}」模板的 ${headers.length} 列完全一致${layouts.length > 1 ? '（或与「设置 → 模板文件」里它的当前版本一致）' : ''}：${describeHeaderMismatch(Array.from(actual, (value) => value ?? ''), headers)}`);
    return null;
  }

  // 读一个文件的第 1 个工作表。返回这个文件的数据行数。
  // 不止一个文件时另算这个文件的内容摘要（各行的查重用的值，按行的先后）：同一份表重复导出的两个文件，创建时间、单元格格式可以不同，数据相同。
  async function scanFile(scan, fileIndex) {
    const content = fileNames.length > 1 ? createHash('sha256') : null;
    let headerSeen = false;
    let layout = null;
    let fileRows = 0;
    await scan((row) => {
      const physical = rowCells(row, layout ? layout.headers.length : widest);
      if (!headerSeen) {
        headerSeen = true;
        layout = layoutOf(row, physical.cells, physical.overflow);
        return;
      }
      if (!layout) return;
      const { overflow } = physical;
      if (!overflow.length && !physical.cells.some(hasContent)) return;
      if (row.rowIndex >= SEQ_FILE_STRIDE) throw new Error('工作表的行号超出 Excel 的行数上限');
      rowCount += 1;
      fileRows += 1;
      if (rowCount % 1024 === 0) checkCancel();
      const problems = [];
      if (overflow.length) problems.push(`第 ${overflow.join('、')} 列超出模板列数`);
      // 模板当前版本比内置的多出来的列不存，也一样校验。
      physical.cells.forEach((cell, index) => {
        if (!cell) return;
        const name = layout.headers[index];
        if (cell.hasFormula) problems.push(`${name}含公式，请提供原始值`);
        else if (cell.cellType === 'error') problems.push(`${name}含 Excel 错误值`);
        else if (rawText(cell).includes('\u0000')) problems.push(`${name}含空字符（U+0000）`);
      });
      const cells = layout.sourceIndex ? layout.sourceIndex.map((index) => (index >= 0 ? physical.cells[index] : undefined)) : physical.cells;
      const stored = cells.map((cell) => encodeCell(cell, encoding));
      const { record, problem } = sink.check(stored);
      if (problem) problems.push(problem);
      if (problems.length) errors.add(row.rowIndex, problems.join('；'));
      const sameData = content ? JSON.stringify(stored.map((cell, index) => sameDataValue(cell, columnTypes[index]))) : '';
      if (content) content.update(sameData).update('\n');
      // 已经有不合格的行：这份文件不会被采用，后面的行不必存内容；要查重的键仍由 sink 记下，好把重复的一并查出来。
      const failed = errors.count > 0;
      sink.add({ seq: seqOf(fileIndex, row.rowIndex), fileIndex, stored, text: failed ? '' : JSON.stringify(stored), sameData, record, failed });
    });
    if (!headerSeen) errors.add(null, '文件是空的，没有表头');
    if (content && fileRows) {
      const digest = content.digest('hex');
      if (contents.has(digest)) errors.add(null, `与「${fileNames[contents.get(digest)]}」的数据完全相同（${fileRows} 行逐行一致），应是同一份表重复导出，请只保留一个`);
      else contents.set(digest, fileIndex);
    }
    return fileRows;
  }

  // files：[{ name, sha256, rows }]。返回 { rowCount, … }（其余见说明里的 finish）；不合格返回 null。
  function finish(files) {
    sink.verify();
    if (!errors.count && !rowCount && !spec.allowEmpty) errors.add(null, fileNames.length > 1 ? '这些文件都没有数据行' : '文件没有数据行', null);
    if (errors.count) return null;
    return { rowCount, ...sink.finish(files) };
  }
  // 没有通过时，这张表另外要说明的（见 fund-nature/table-specs.js）。
  const rejection = () => (sink.rejection ? sink.rejection() : {});
  return { scanFile, finish, rejection, close: sink.close };
}

// 读一个 xlsx 的第 1 个工作表；read(scan) 做具体的读取。合并单元格、其余工作表有内容、读取失败都记进 errors。
async function readWorkbook(filePath, { stagingDir, checkCancel, cancelToken }, errors, read) {
  let workbook = null;
  try {
    workbook = await openRichWorkbook(filePath, { ...READER_OPTIONS, cancelToken, sstTempRoot: path.join(stagingDir, `sst-${randomUUID()}`) });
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

// payload：{ kind, filePaths, stagingDir, keepOriginals, … }（filePaths 的顺序即行的先后；也接受单个 filePath；其余参数交给这张表的说明）。
// keepOriginals：把各文件原样存进 staging（见 originals.js），返回的 originals 依次是 { name, sha256, sizeBytes, rows }；不存时为空数组。
// 返回 { status: 'success', sha256, files, originals, ... } 或 { status: 'rejected', errorCount, errors: [{ row, message, file? }] }。
// sha256：一个文件时是它的摘要；多个文件时是各文件摘要按顺序再取的摘要（换了文件、换了顺序都会变）。
async function runImport(payload, { checkCancel }) {
  const { kind, filePath, filePaths = [filePath], stagingDir, keepOriginals = false } = payload;
  if (kind !== INPUT_KINDS.ASSIGNMENT && !Object.hasOwn(TABLES, String(kind))) throw new TypeError('未知的导入类型');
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

  const writer = createTableWriter({ spec: TABLES[kind], stagingDir, checkCancel, fileNames: names, payload }, errors);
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
    if (!result) return { ...reject(), ...writer.rejection() };
    result.files = files;
    result.originals = originalsOf(files);
  } finally {
    writer.close();
  }
  return { status: 'success', kind, sha256, ...result };
}

module.exports = { READER_OPTIONS, runImport, describeHeaderMismatch, describeReadFailure, cellProblem, hasContent, mergedCellsProblem };
