'use strict';

// Amazon Inbounds单管理：导入原始表、置入汇率制单（生成关联表行）、导出本批结果表，以及数据管理。
//   口径见 changes/v3.2.26/feat/amazon-inbounds-management/spec.md 与 changes/v3.2.32/feat/amazon-inbounds-daily-batch/spec.md；
//   数据在主库 amazon_inbounds_* 表，结果表不单独存，始终由关联表派生（payment_id = 制单日期-当天序号）。
//   v3.2.32 起当天序号（batchNo）按制单日期每天从 0001 起编，Ref = 制单日期 + 当天序号 + "-" + 文件名后 6 位；数据管理三栏按日期筛选与导出。
//   v3.2.33 起关联表的「Batch #」列显示文件后 6 位（displayBatchNumber），Ref 与 payment_id 的取值不变；
//   口径见 changes/v3.2.33/feat/amazon-inbounds-batch-file-suffix/spec.md。给用户看的起止与上限都说 payment_id，不说 Batch #。
//   预检结果放在内存令牌里并记下当时的修订号，写入时带回；期间数据变过则整体拒绝，不做部分写入。
//   活动日志只写文件数、行数与 payment_id 起止，不写店铺、卖家 ID 与金额。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  BATCH_NUMBER_MAX,
  HISTORY_OPERATION,
  LINK_HEADERS,
  LINK_MAX_CONTENT_UNITS,
  LINK_MAX_DATA_ROWS,
  LINK_MAX_FILE_BYTES,
  LINK_TABLE_NAME,
  MAX_DATA_ROWS,
  MAX_FILE_BYTES,
  RAW_FILE_STATUS,
  RAW_HEADERS,
  RAW_MAX_CONTENT_UNITS,
  RAW_PREVIEW_MAX_ROWS,
  RAW_TABLE_NAME,
  RESULT_CURRENCY,
  RESULT_HEADERS,
  RESULT_TABLE_NAME,
  RUN_KIND
} = require('../../backend/amazon-inbounds/definitions');
const { IMPORT_KIND, classifyImport } = require('../../backend/amazon-inbounds/import-plan');
const { crossDateDuplicates, diffLinkRows } = require('../../backend/amazon-inbounds/link-import');
const { parseLinkFile, parseRawFile } = require('../../backend/amazon-inbounds/table-reader');
const {
  allocateBatchNumbers,
  batchDateFromDate,
  buildPaymentId,
  buildRef,
  compactDateFromIso,
  displayBatchNumber,
  fileNameRefSuffix,
  formatApprovedOnDisplay,
  formatBatchNumber,
  formatDecimalDisplay,
  isExcelExactDecimal,
  usdFromInr,
  validateFxRate
} = require('../../backend/amazon-inbounds/values');
const { CONTENT_TOO_LARGE_CODE, buildLinkWorkbook, buildRawWorkbook, buildResultWorkbook } = require('./workbook-writer');

const TOKEN_TTL_MS = 30 * 60 * 1000;
const MAX_PENDING_TOKENS = 4;
const TOKEN_TYPE = Object.freeze({ IMPORT: 'import', REMAKE: 'remake', LINK_IMPORT: 'link-import' });
const SECTION = Object.freeze({ RESULTS: 'results', RAW: 'raw', LINKS: 'links' });
const RAW_STATUS_TEXT = Object.freeze({ [RAW_FILE_STATUS.PENDING]: '待制单', [RAW_FILE_STATUS.LINKED]: '已制单' });
const STATE_CHANGED_CODE = 'state-changed';
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const REF_FILE_NAME_CODE = 'ref-file-name';
const OUTSIDE_DATE_CODE = 'outside-date';
const CROSS_DATE_DUPLICATE_CODE = 'cross-date-duplicate';
const REDATED_CODE = 'lineage-redated';
const RENUMBERED_CODE = 'lineage-renumbered';
// 先加、后删：先删的话，替换范围里只有一行时文件会变成空表，导入不了。
const REPLACE_ONE_ROW_HINT = '如果是删掉一笔、另加一笔新的，也请分两次导入：先保留原来的行、加上新的一行（用没用过的序号）导入一次，再删掉原来那一行导入一次';
const DATE_CHANGED_CODE = 'date-changed';
const PENDING_OVER_CAPACITY_CODE = 'pending-over-capacity';
const INVALID_DATE_MESSAGE = '所选日期无效，请重新选择';
const MAX_LISTED_FILES = 50;
const DEFAULT_PAGE_SIZE = 500;
const MAX_PAGE_SIZE = 2000;

const DEFAULT_FILE_MODE = 0o666;
const PRIVATE_FILE_MODE = 0o600;

const pad2 = (value) => String(value).padStart(2, '0');
const megabytes = (bytes) => Number((bytes / 1024 / 1024).toFixed(1));

function errorText(error) {
  return error && error.message ? String(error.message) : '未知错误';
}

function failed(message, detailLines = [], code = '') {
  return { status: 'failed', message, detailLines, ...(code ? { code } : {}) };
}

function localDateTime(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

// 汇率弹窗里给用户看的是预检时的制单日期与 payment_id 起止；过了零点再确认，号码会按新的一天重新编，与看到的不同。
//   重新制单的令牌在这之前已经用掉，要从【导入文件】重新选原始表。
function dateChangedProblem(expectedBatchDate, batchDate, { remake = false } = {}) {
  if (!expectedBatchDate || expectedBatchDate === batchDate) return null;
  return failed(
    `制单日期已从 ${expectedBatchDate} 变为 ${batchDate}，payment_id 要按新的日期重新编号，未制单`,
    [remake ? '请重新点击【导入文件】选择这些原始表，再重新制单' : '请重新点击【开始运行】'],
    DATE_CHANGED_CODE
  );
}

// 待制单的行合计超过一天能编的号：【开始运行】一次全部制单，哪天都制不了（升级前一次导入了上万行时会这样）。
//   与“当天剩下的号不够、第二天能制单”分开提示，给出能做下去的办法。
function pendingOverCapacityProblem(pendingRowCount) {
  return failed(
    `待制单的原始表共 ${pendingRowCount} 行，超过一天最多制单 ${BATCH_NUMBER_MAX} 行的上限，【开始运行】一次制不完，未制单`,
    [
      '请在【数据管理】→「原始表」里对待制单的文件点【另存为】留一份，再删除其中一部分',
      `把删掉的文件拆成每份不超过 ${BATCH_NUMBER_MAX} 行（文件名仍以 6 位数字结尾），之后分几天导入、制单`
    ],
    PENDING_OVER_CAPACITY_CODE
  );
}

function batchOverflowMessage(batchDate) {
  return `制单日期 ${batchDate} 的 payment_id 编号将超过 ${BATCH_NUMBER_MAX}，无法继续制单`;
}

// 文件名去掉扩展名后不以 6 位数字结尾的，生成不了 Ref（v3.2.32 起导入时就拒绝，之前导入的文件在这里拦下）。
//   待制单的文件删了改名重新导入即可；重新制单时这些文件已制单，删除原始表会连同它其余仍在关联表里的行一起删掉
//   （payment_id、手工更正都没了），所以不提示删除，只提示把缺的行手工补回关联表。
function refFileNameProblem(fileNames, { remake = false } = {}) {
  const bad = [...new Set(fileNames)].filter((name) => !fileNameRefSuffix(name));
  if (!bad.length) return null;
  const listed = [...bad.slice(0, MAX_LISTED_FILES), ...(bad.length > MAX_LISTED_FILES ? [`等 ${bad.length} 个文件`] : [])];
  if (remake) {
    return failed(
      `${bad.length} 个已制单的原始表文件名不以 6 位数字结尾（不含扩展名），其中已不在关联表里的行无法生成新的 Ref，未重新制单`,
      [
        ...listed,
        '这些文件还有行在关联表里，删除原始表会连同这些行一起删除，请不要删除',
        '需要补回的行请在【数据管理】→「关联表」导出后手工加回（Ref 写成 日期 + 4 位当天序号 + - + 6 位数字，Batch # 写这 6 位数字；当天序号不能与当天已有的重复），再导入'
      ],
      REF_FILE_NAME_CODE
    );
  }
  return failed(
    `${bad.length} 个原始表的文件名不以 6 位数字结尾（不含扩展名），无法生成 Ref，未制单`,
    [...listed, '请在【数据管理】→「原始表」里删除这些文件，改名（如 PS-123456.csv）后重新导入'],
    REF_FILE_NAME_CODE
  );
}

// 本次运行涉及的行的 payment_id 起止（运行记录里存的就是这个写法）。同一天时写成“日期_起-止”，用作默认文件名。
function runRangeLabel(run) {
  const [fromDate, fromBatch] = String(run.batchFrom || '').split('-');
  const [toDate, toBatch] = String(run.batchTo || '').split('-');
  return fromDate === toDate ? `${fromDate}_${fromBatch}-${toBatch}` : `${run.batchFrom}_${run.batchTo}`;
}

function isStateChanged(error) {
  return Boolean(error && error.code === STATE_CHANGED_CODE);
}

function isCalendarDate(text) {
  if (typeof text !== 'string' || !DATE_PATTERN.test(text)) return false;
  const [year, month, day] = text.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

function linkDisplayRow(row) {
  return [
    row.fileName,
    row.storeName,
    row.amazonSellerId,
    row.statementNumber,
    row.shipmentNumber,
    formatDecimalDisplay(row.payableInr, 2, { grouping: true }),
    row.approvedBy,
    formatApprovedOnDisplay(row.approvedOn) || row.approvedOn,
    displayBatchNumber(row),
    formatDecimalDisplay(row.fxRate, 8),
    formatDecimalDisplay(row.usd, 2, { grouping: true }),
    row.sellerId,
    row.ref
  ];
}

function resultDisplayRow(row) {
  return [buildPaymentId(row.batchDate, row.batchNo), row.sellerId, formatDecimalDisplay(row.usd, 2), RESULT_CURRENCY];
}

// 查询按界面上看得到的文本匹配（不分大小写）；金额另加一份不带千分位的写法，输入 1234 也能找到 1,234.50。
function linkSearchTexts(row) {
  return [
    ...linkDisplayRow(row),
    formatDecimalDisplay(row.payableInr, 2),
    formatDecimalDisplay(row.usd, 2),
    buildPaymentId(row.batchDate, row.batchNo)
  ];
}

function searchRows(rows, query, textsOf) {
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!needle) return rows;
  return rows.filter((row) => textsOf(row).some((text) => String(text).toLowerCase().includes(needle)));
}

function pageWindow({ offset, limit } = {}) {
  return {
    offset: Number.isInteger(offset) && offset > 0 ? offset : 0,
    limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_PAGE_SIZE) : DEFAULT_PAGE_SIZE
  };
}

// 界面日期框的值（YYYY-MM-DD，空串表示不限日期）。不是有效日期时 ok 为 false。
//   制单日期只认 1900–9999 年：日期框能填的更早的年份（如 0201-09-10）转不成制单日期，也按无效拒绝，
//   不能当成“没选日期”去取全量、整表替换。
//   只有缺省、null 与空串表示全部日期；数值、Date 之类不是约定写法的值同样按无效拒绝，不降级成全量。
//   只有空白的字符串、前后带空白的日期也不是约定写法，按无效拒绝（v3.2.32 release 审查：以前先去空白，'   ' 会变成全量）。
function readDateFilter(value) {
  if (value === undefined || value === null || value === '') return { ok: true, date: '', batchDate: '' };
  if (typeof value !== 'string') return { ok: false };
  const batchDate = isCalendarDate(value) ? compactDateFromIso(value) : '';
  if (!batchDate) return { ok: false };
  return { ok: true, date: value, batchDate };
}

function rawDisplayRow(row) {
  return [
    row.seqText, row.storeName, row.amazonSellerId, row.statementNumber, row.shipmentNumber,
    row.payableInr, row.approvedBy, row.approvedOnText
  ];
}

function createAmazonInboundsService({
  store,
  log = () => {},
  now = () => new Date(),
  fileSystem = fs.promises,
  // 导出的文件再导入时的上限（文件体积、单元格内容总量），与读取端一致；测试里换成小值。
  importLimits = {},
  // 令牌到期释放用的定时器；测试里换成可手动触发的。
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout
} = {}) {
  const rawImportLimit = importLimits.rawFileBytes ?? MAX_FILE_BYTES;
  const linkImportLimit = importLimits.linkFileBytes ?? LINK_MAX_FILE_BYTES;
  const rawContentLimit = importLimits.rawContentUnits ?? RAW_MAX_CONTENT_UNITS;
  const linkContentLimit = importLimits.linkContentUnits ?? LINK_MAX_CONTENT_UNITS;
  if (!store) throw new Error('Amazon Inbounds单管理服务缺少主库');
  const tokens = new Map();
  // 各令牌的到期定时器：到期即删掉令牌连同它带着的待写入明细（release/v3.2.26 集成审查第 3 轮）。
  //   此前只在签发下一枚令牌时清理，停在确认页不再操作（如主窗口隐藏到托盘）时整批明细一直留在内存里，直到退出。
  const tokenTimers = new Map();
  // 本次打开软件后最近一次成功制单的运行 id；导入新的原始表后清空，【导出文件】随之不可用。
  let lastRunId = null;

  function dropToken(key) {
    const timer = tokenTimers.get(key);
    if (timer !== undefined) {
      clearTimeoutFn(timer);
      tokenTimers.delete(key);
    }
    tokens.delete(key);
  }

  function pruneTokens() {
    const cutoff = now().getTime() - TOKEN_TTL_MS;
    for (const [token, entry] of tokens) {
      if (entry.createdAt < cutoff) dropToken(token);
    }
    while (tokens.size >= MAX_PENDING_TOKENS) dropToken(tokens.keys().next().value);
  }

  function issueToken(type, payload) {
    pruneTokens();
    const token = crypto.randomUUID();
    tokens.set(token, { ...payload, type, createdAt: now().getTime() });
    const timer = setTimeoutFn(() => {
      tokenTimers.delete(token);
      tokens.delete(token);
    }, TOKEN_TTL_MS);
    // 不为等令牌到期而让进程留着
    if (timer && typeof timer.unref === 'function') timer.unref();
    tokenTimers.set(token, timer);
    return token;
  }

  // 取出并作废令牌；类型不符或已过期时返回 null。
  function takeToken(token, type) {
    const key = String(token || '');
    const entry = tokens.get(key);
    if (!entry || entry.type !== type) return null;
    dropToken(key);
    return entry.createdAt < now().getTime() - TOKEN_TTL_MS ? null : entry;
  }

  function peekToken(token, type) {
    const entry = tokens.get(String(token || ''));
    if (!entry || entry.type !== type || entry.createdAt < now().getTime() - TOKEN_TTL_MS) return null;
    return entry;
  }

  function runSummary(run) {
    if (!run) return null;
    return {
      id: run.id,
      kind: run.kind,
      fxRate: run.fxRate,
      ref: run.ref,
      rowCount: run.rowCount,
      batchFrom: run.batchFrom,
      batchTo: run.batchTo,
      // 运行记录的 ref 存的是制单日期（v3.2.32 起每行的 Ref 各不相同）。
      batchDate: run.ref,
      createdAt: run.createdAt
    };
  }

  function readState() {
    const overview = store.amazonInboundsOverview();
    const lastRun = lastRunId === null ? null : runSummary(store.amazonInboundsGetRun(lastRunId));
    return {
      revision: overview.revision,
      pendingFileCount: overview.pendingFileCount,
      pendingRowCount: overview.pendingRowCount,
      rawFileCount: overview.rawFileCount,
      linkRowCount: overview.linkRowCount,
      // 今天制单时的下一个当天序号（当天已到 9999 时为空串）。
      nextBatchNo: formatBatchNumber(store.amazonInboundsMaxBatchNumber(batchDateFromDate(now())) + 1),
      lastRun,
      // 本批的关联表行被全部删掉（删原始表、回导关联表）后没有可导出的内容。
      canExport: Boolean(lastRun) && store.amazonInboundsCountLinkRowsByRun(lastRun.id) > 0
    };
  }

  function getState() {
    return { status: 'success', ...readState() };
  }

  // —— 导入原始表 ——

  // 解析所选文件并与库内原始表比对，只读。全新 → 返回入库令牌；全部一致且都已制单 → 返回重新制单令牌。
  async function prepareImport({ filePaths } = {}) {
    const paths = (Array.isArray(filePaths) ? filePaths : []).filter((item) => typeof item === 'string' && item);
    if (!paths.length) return failed('请选择要导入的文件');
    const parsedFiles = [];
    const problems = [];
    for (const filePath of paths) {
      const parsed = await parseRawFile(filePath, { fileName: path.basename(filePath) });
      if (parsed.ok) parsedFiles.push(parsed);
      else problems.push(parsed);
    }
    if (problems.length === 1) return failed(problems[0].message, problems[0].detailLines);
    if (problems.length > 1) {
      return failed(
        `${problems.length} 个文件校验未通过，未导入任何文件`,
        problems.flatMap((item) => [item.message, ...item.detailLines.map((line) => `　${line}`)])
      );
    }

    // 读文件是异步的；下面与库内数据的比对和发令牌之间没有等待，读到的是同一时刻的数据。
    const fingerprints = parsedFiles.flatMap((file) => file.rows.map((row) => row.fingerprint));
    const plan = classifyImport(parsedFiles, store.amazonInboundsFindRawRowsByFingerprints(fingerprints));
    const summary = { fileCount: parsedFiles.length, rowCount: plan.totalRows, files: plan.files };
    const overview = store.amazonInboundsOverview();
    const { revision } = overview;
    switch (plan.kind) {
      case IMPORT_KIND.BATCH_DUPLICATE:
        return failed('本次导入的文件里有完全相同的数据行，未导入任何文件', plan.detailLines, plan.kind);
      case IMPORT_KIND.MIXED:
        return failed(
          '本次导入的文件里同时有与之前导入的原始表一致和不一致的数据行，未导入任何文件',
          plan.detailLines,
          plan.kind
        );
      case IMPORT_KIND.EXISTING_PENDING:
        return { status: 'success', kind: plan.kind, ...summary, pendingRows: plan.pendingRows };
      case IMPORT_KIND.REMAKE:
        return {
          status: 'success',
          kind: plan.kind,
          ...summary,
          remakeToken: issueToken(TOKEN_TYPE.REMAKE, { revision, rawRowIds: plan.rawRowIds })
        };
      default: {
        // 【开始运行】一次把待制单的行全部制单，当天序号一天最多 9999 个（BATCH_NUMBER_MAX）：合计超过的话哪天都制不了单，
        //   还会挡住之后导入的文件。当天剩下的号不够的情况不在这里拦（第二天能制单）。
        const pendingAfter = overview.pendingRowCount + plan.totalRows;
        if (pendingAfter > BATCH_NUMBER_MAX) {
          return failed(
            `导入后待制单的原始表共 ${pendingAfter} 行，超过一天最多制单 ${BATCH_NUMBER_MAX} 行的上限，未导入`,
            [
              ...(overview.pendingRowCount ? [`已导入、尚未制单的有 ${overview.pendingRowCount} 行，本次 ${plan.totalRows} 行`] : []),
              '【开始运行】会把待制单的行一次全部制单。请先对已导入的原始表制单，或把文件拆成每份不超过上限后分几天导入制单'
            ],
            PENDING_OVER_CAPACITY_CODE
          );
        }
        return {
          status: 'success',
          kind: IMPORT_KIND.NEW,
          ...summary,
          importToken: issueToken(TOKEN_TYPE.IMPORT, {
            revision,
            files: parsedFiles.map((file) => ({ fileName: file.fileName, rows: file.rows }))
          })
        };
      }
    }
  }

  function commitImport({ importToken } = {}) {
    const pending = takeToken(importToken, TOKEN_TYPE.IMPORT);
    if (!pending) return failed('导入预检已失效，请重新导入文件');
    let inserted;
    try {
      inserted = store.amazonInboundsInsertRawFiles({
        files: pending.files,
        importedAt: localDateTime(now()),
        expectedRevision: pending.revision
      });
    } catch (error) {
      if (isStateChanged(error)) return failed('数据在预检之后发生了变化，请重新导入文件', [], STATE_CHANGED_CODE);
      log({ level: 'error', message: 'Amazon Inbounds单管理：写入原始表失败', details: [errorText(error)] });
      return failed(`写入原始表失败，未导入任何文件：${errorText(error)}`);
    }
    lastRunId = null;
    log({
      level: 'info',
      message: 'Amazon Inbounds单管理：导入原始表',
      details: [`文件数：${inserted.fileIds.length}`, `行数：${inserted.rowCount}`]
    });
    return { status: 'success', fileCount: inserted.fileIds.length, rowCount: inserted.rowCount, state: readState() };
  }

  function discardToken(token) {
    dropToken(String(token || ''));
    return { status: 'success' };
  }

  // —— 制单 / 重新制单 ——

  // 重新制单的行：已有关联表行的沿用原制单日期、当天序号与 Ref，只覆盖汇率与 USD；关联表里已不存在的按新数据编号。
  function remakeItems(pending) {
    const items = store.amazonInboundsListRemakeItems(pending.rawRowIds);
    if (items.length !== new Set(pending.rawRowIds).size) return null;
    return { kept: items.filter((item) => item.linkRow), fresh: items.filter((item) => !item.linkRow) };
  }

  // 置入汇率之前的概况，只读：本次制单的行数、制单日期与将分配的当天序号起止。文件名生成不了 Ref 的在这一步拦下。
  function preflightRun({ remakeToken } = {}) {
    const overview = store.amazonInboundsOverview();
    const batchDate = batchDateFromDate(now());
    const maxBatch = store.amazonInboundsMaxBatchNumber(batchDate);
    if (remakeToken) {
      const pending = peekToken(remakeToken, TOKEN_TYPE.REMAKE);
      if (!pending) return failed('重新制单已失效，请重新导入文件');
      const items = pending.revision === overview.revision ? remakeItems(pending) : null;
      if (!items) return failed('数据在预检之后发生了变化，请重新导入文件', [], STATE_CHANGED_CODE);
      const nameProblem = refFileNameProblem(items.fresh.map(({ rawRow }) => rawRow.fileName), { remake: true });
      if (nameProblem) return nameProblem;
      const numbers = allocateBatchNumbers(maxBatch, items.fresh.length);
      if (!numbers) return failed(batchOverflowMessage(batchDate));
      return {
        status: 'success',
        kind: RUN_KIND.REMAKE,
        rowCount: items.kept.length + items.fresh.length,
        keptRows: items.kept.length,
        newRows: items.fresh.length,
        batchDate,
        batchFrom: numbers[0] || '',
        batchTo: numbers[numbers.length - 1] || '',
        revision: overview.revision
      };
    }
    if (!overview.pendingRowCount) return failed('没有待制单的原始表，请先导入文件', [], 'nothing-pending');
    if (overview.pendingRowCount > BATCH_NUMBER_MAX) return pendingOverCapacityProblem(overview.pendingRowCount);
    const nameProblem = refFileNameProblem(store.amazonInboundsListPendingRawFiles().map((file) => file.fileName));
    if (nameProblem) return nameProblem;
    const numbers = allocateBatchNumbers(maxBatch, overview.pendingRowCount);
    if (!numbers) return failed(batchOverflowMessage(batchDate));
    return {
      status: 'success',
      kind: RUN_KIND.RUN,
      fileCount: overview.pendingFileCount,
      rowCount: overview.pendingRowCount,
      keptRows: 0,
      newRows: overview.pendingRowCount,
      batchDate,
      batchFrom: numbers[0],
      batchTo: numbers[numbers.length - 1],
      revision: overview.revision
    };
  }

  // Ref = 制单日期 + 当天序号 + "-" + 制单文件名后 6 位；「Batch #」列取 Ref 的后 6 位，不另存。
  function newLinkRow(rawRow, batchDate, batchNo, fxRate) {
    return {
      batchDate,
      batchNo,
      fileName: rawRow.fileName,
      storeName: rawRow.storeName,
      amazonSellerId: rawRow.amazonSellerId,
      statementNumber: rawRow.statementNumber,
      shipmentNumber: rawRow.shipmentNumber,
      payableInr: rawRow.payableInr,
      approvedBy: rawRow.approvedBy,
      approvedOn: rawRow.approvedOn,
      fxRate,
      usd: usdFromInr(rawRow.payableInr, fxRate),
      sellerId: rawRow.amazonSellerId,
      ref: buildRef(batchDate, batchNo, rawRow.fileName),
      rawRowId: rawRow.id,
      rawFileId: rawRow.fileId
    };
  }

  // 点【确认】汇率后执行。制单日期取此刻的本机日期，新行的当天序号接着这一天的最大号编；USD = ROUND(INR ÷ 汇率, 2)。
  //   重新制单时已在关联表里的行沿用原来的制单日期、当天序号与 Ref（payment_id 不变），只覆盖汇率与 USD。
  //   expectedBatchDate 为预检时的制单日期：要编新号、而日期已经变了时拒绝（不带时不核对）。
  function run({ fxRate, expectedRevision, remakeToken, expectedBatchDate } = {}) {
    const fx = validateFxRate(fxRate);
    if (!fx.ok) return failed(fx.message, [], 'invalid-fx-rate');
    const at = now();
    const batchDate = batchDateFromDate(at);
    const overview = store.amazonInboundsOverview();
    let payload;
    if (remakeToken) {
      const pending = takeToken(remakeToken, TOKEN_TYPE.REMAKE);
      if (!pending) return failed('重新制单已失效，请重新导入文件');
      const items = pending.revision === overview.revision ? remakeItems(pending) : null;
      if (!items) return failed('数据在预检之后发生了变化，请重新导入文件', [], STATE_CHANGED_CODE);
      const nameProblem = refFileNameProblem(items.fresh.map(({ rawRow }) => rawRow.fileName), { remake: true });
      if (nameProblem) return nameProblem;
      if (items.fresh.length) {
        const dateProblem = dateChangedProblem(expectedBatchDate, batchDate, { remake: true });
        if (dateProblem) return dateProblem;
      }
      const numbers = allocateBatchNumbers(store.amazonInboundsMaxBatchNumber(batchDate), items.fresh.length);
      if (!numbers) return failed(batchOverflowMessage(batchDate));
      payload = {
        kind: RUN_KIND.REMAKE,
        expectedRevision: pending.revision,
        updates: items.kept.map(({ linkRow }) => ({
          id: linkRow.id,
          fxRate: fx.fxRate,
          usd: usdFromInr(linkRow.payableInr, fx.fxRate),
          ref: linkRow.ref
        })),
        inserts: items.fresh.map(({ rawRow }, index) => newLinkRow(rawRow, batchDate, numbers[index], fx.fxRate)),
        linkedFileIds: items.fresh.map(({ rawRow }) => rawRow.fileId)
      };
    } else {
      if (!Number.isInteger(expectedRevision) || expectedRevision !== overview.revision) {
        return failed('数据在确认汇率之前发生了变化，请重新点击【开始运行】', [], STATE_CHANGED_CODE);
      }
      const rawRows = store.amazonInboundsListPendingRawRows();
      if (!rawRows.length) return failed('没有待制单的原始表，请先导入文件', [], 'nothing-pending');
      const nameProblem = refFileNameProblem(rawRows.map((rawRow) => rawRow.fileName));
      if (nameProblem) return nameProblem;
      const dateProblem = dateChangedProblem(expectedBatchDate, batchDate);
      if (dateProblem) return dateProblem;
      const numbers = allocateBatchNumbers(store.amazonInboundsMaxBatchNumber(batchDate), rawRows.length);
      if (!numbers) return failed(batchOverflowMessage(batchDate));
      payload = {
        kind: RUN_KIND.RUN,
        expectedRevision,
        updates: [],
        inserts: rawRows.map((rawRow, index) => newLinkRow(rawRow, batchDate, numbers[index], fx.fxRate)),
        linkedFileIds: rawRows.map((rawRow) => rawRow.fileId)
      };
    }
    // 文件名已在上面核对过，这里只防 Ref 没生成出来就入库。
    if (payload.inserts.some((row) => !row.ref)) return failed('有数据行无法生成 Ref，未制单');
    if ([...payload.updates, ...payload.inserts].some((row) => row.usd === '')) {
      return failed('有数据行的金额无法换算，未制单');
    }
    // 结果表的 amount 是数值单元格：超过 15 位有效数字写出去就不是这个数了。
    const inexact = [...payload.updates, ...payload.inserts].filter((row) => !isExcelExactDecimal(row.usd)).length;
    if (inexact) return failed(`按这个汇率换算，有 ${inexact} 行的 USD 超过 15 位有效数字或数值过大，Excel 无法精确保存，未制单`);

    let applied;
    try {
      applied = store.amazonInboundsApplyRun({
        ...payload,
        fxRate: fx.fxRate,
        ref: batchDate,
        createdAt: localDateTime(at),
        historyOperation: HISTORY_OPERATION.REMAKE
      });
    } catch (error) {
      if (isStateChanged(error)) return failed('数据在确认汇率之前发生了变化，请重新操作', [], STATE_CHANGED_CODE);
      log({ level: 'error', message: 'Amazon Inbounds单管理：制单失败', details: [errorText(error)] });
      return failed(`制单失败，关联表未改变：${errorText(error)}`);
    }
    lastRunId = applied.run.id;
    log({
      level: 'info',
      message: `Amazon Inbounds单管理：${payload.kind === RUN_KIND.REMAKE ? '重新制单' : '制单'}完成`,
      details: [
        `行数：${applied.run.rowCount}（新增 ${applied.run.insertedRows}，覆盖 ${applied.run.updatedRows}）`,
        `payment_id：${applied.run.batchFrom} - ${applied.run.batchTo}`
      ]
    });
    return {
      status: 'success',
      run: { ...runSummary(applied.run), insertedRows: applied.run.insertedRows, updatedRows: applied.run.updatedRows },
      state: readState()
    };
  }

  // —— 写文件 ——

  // 先写同目录临时文件再替换：用户确认覆盖已有文件时，写出失败不会截断原文件。
  async function writeTarget(targetPath, bytes) {
    if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath)) return failed('保存位置无效');
    const target = path.resolve(targetPath);
    // 临时文件名不带目标文件名：目标文件名已经接近文件系统的长度上限时，再接一段就写不出来。
    const temporaryPath = path.join(path.dirname(target), `amazon-inbounds-${crypto.randomUUID()}.tmp`);
    try {
      // 覆盖已有文件时沿用它原来的权限；新文件用系统默认的权限。临时文件从创建起只有本人可读写，
      //   改好权限再替换过去：原来只有本人能看的付款表不会因为覆盖而变成别人也能读。
      let mode = DEFAULT_FILE_MODE & ~process.umask();
      try {
        mode = (await fileSystem.stat(target)).mode & 0o777;
      } catch (error) {
        if (!error || error.code !== 'ENOENT') throw error;
      }
      await fileSystem.writeFile(temporaryPath, bytes, { mode: PRIVATE_FILE_MODE, flag: 'wx' });
      await fileSystem.chmod(temporaryPath, mode);
      await fileSystem.rename(temporaryPath, target);
    } catch (error) {
      try { await fileSystem.rm(temporaryPath, { force: true }); } catch (_cleanupError) { /* 保留原错误 */ }
      return failed(`保存失败：${errorText(error)}`);
    }
    return { status: 'success', filePath: target, fileName: path.basename(target) };
  }

  // importLimit、contentLimit：这种文件再导入时的体积上限、单元格内容总量上限（原始表、关联表）。
  //   导出的文件要能再导入，超过任何一个就不出文件。
  async function exportRows({ targetPath, build, rows, label, importLimit = null, contentLimit = null, tooLargeLines = [] }) {
    let bytes;
    try {
      bytes = await build(rows, contentLimit === null ? {} : { maxContentUnits: contentLimit });
    } catch (error) {
      if (error && error.code === CONTENT_TOO_LARGE_CODE) {
        return failed(
          `生成的${label}内容过多（单元格内容合计超过导入时 ${megabytes(contentLimit)} MB 的上限），导出的文件将无法再导入，未保存`,
          tooLargeLines
        );
      }
      log({ level: 'error', message: `Amazon Inbounds单管理：生成${label}失败`, details: [errorText(error)] });
      return failed(`生成文件失败：${errorText(error)}`);
    }
    if (importLimit !== null && bytes.length > importLimit) {
      return failed(
        `生成的${label}有 ${megabytes(bytes.length)} MB，超过导入时 ${megabytes(importLimit)} MB 的上限，导出的文件将无法再导入，未保存`,
        tooLargeLines
      );
    }
    const written = await writeTarget(targetPath, bytes);
    if (written.status !== 'success') return written;
    log({ level: 'info', message: `Amazon Inbounds单管理：导出${label}`, details: [`行数：${rows.length}`] });
    return { ...written, rowCount: rows.length };
  }

  // —— 导出本次运行批次的结果表 ——

  function lastRunRows() {
    if (lastRunId === null) return { run: null, rows: [] };
    return { run: store.amazonInboundsGetRun(lastRunId), rows: store.amazonInboundsListLinkRowsByRun(lastRunId) };
  }

  // 另存为对话框需要的默认文件名；本次打开软件后还没有成功制单时不可导出。
  //   只查行数与起止号，明细留到用户选好保存位置之后读一次。起止号按本次运行的行现在的 payment_id 算
  //   （v3.2.32 release 审查）：回导可能改了日期、号码或删掉边界行，运行记录里存的起止会与写进文件的对不上。
  function resolveResultExport() {
    const lastRun = lastRunId === null ? null : store.amazonInboundsGetRun(lastRunId);
    if (!lastRun) return failed('请先完成【开始运行】，再导出文件');
    const range = store.amazonInboundsLinkRowRangeByRun(lastRunId);
    if (!range.total) return failed('本次运行生成的数据已不在关联表中，无法导出');
    return {
      status: 'success',
      rowCount: range.total,
      defaultFileName: `${RESULT_TABLE_NAME}_${runRangeLabel({ batchFrom: range.first, batchTo: range.last })}.xlsx`
    };
  }

  async function exportResult({ targetPath } = {}) {
    const { run: lastRun, rows } = lastRunRows();
    if (!lastRun) return failed('请先完成【开始运行】，再导出文件');
    if (!rows.length) return failed('本次运行生成的数据已不在关联表中，无法导出');
    return exportRows({ targetPath, build: buildResultWorkbook, rows, label: '本批结果表' });
  }

  // —— 数据管理 ——

  // 最近一次查询命中的行 id。同一栏、同一个查询词、同一个日期、数据没有变过（修订号相同）时，滚动续页直接取这份结果，
  //   不必每取一页都把整张关联表读出来再格式化一遍。
  let searchCache = null;

  function matchedLinkRowIds(section, query, batchDate, searchTexts) {
    const needle = query.trim().toLowerCase();
    const { revision } = store.amazonInboundsOverview();
    if (!searchCache || searchCache.section !== section || searchCache.needle !== needle
      || searchCache.batchDate !== batchDate || searchCache.revision !== revision) {
      const ids = searchRows(store.amazonInboundsListAllLinkRows({ batchDate }), needle, searchTexts).map((row) => row.id);
      searchCache = { section, needle, batchDate, revision, ids };
    }
    return searchCache.ids;
  }

  // 结果表、关联表按制单日期筛选（date 为 YYYY-MM-DD，空串为全部日期），与查询词同时生效。
  //   没有查询词时由数据库分页；有查询词时在显示文本上匹配，命中的行再按页取。
  function listSection(options, { section, headers, displayRow, searchTexts }) {
    const filter = readDateFilter(options.date);
    if (!filter.ok) return failed(INVALID_DATE_MESSAGE, [], 'invalid-date');
    const hasQuery = typeof options.query === 'string' && options.query.trim() !== '';
    const { offset, limit } = pageWindow(options);
    let page;
    if (hasQuery) {
      const ids = matchedLinkRowIds(section, options.query, filter.batchDate, searchTexts);
      page = { total: ids.length, offset, rows: store.amazonInboundsListLinkRowsByIds(ids.slice(offset, offset + limit)) };
    } else {
      searchCache = null;
      page = store.amazonInboundsListLinkRows({ offset, limit, batchDate: filter.batchDate });
    }
    return {
      status: 'success',
      revision: store.amazonInboundsOverview().revision,
      headers: [...headers],
      total: page.total,
      offset: page.offset,
      rows: page.rows.map(displayRow)
    };
  }

  // 两栏查询时各按自己显示的内容匹配；整批删除用同一份，删的就是列表里列出的行。
  const SECTION_SEARCH_TEXTS = Object.freeze({ [SECTION.RESULTS]: resultDisplayRow, [SECTION.LINKS]: linkSearchTexts });

  function listResults(options = {}) {
    return listSection(options || {}, {
      section: SECTION.RESULTS, headers: RESULT_HEADERS, displayRow: resultDisplayRow, searchTexts: SECTION_SEARCH_TEXTS[SECTION.RESULTS]
    });
  }

  function listLinks(options = {}) {
    return listSection(options || {}, {
      section: SECTION.LINKS, headers: LINK_HEADERS, displayRow: linkDisplayRow, searchTexts: SECTION_SEARCH_TEXTS[SECTION.LINKS]
    });
  }

  function rawFileSummary(file) {
    return {
      id: file.id,
      fileName: file.fileName,
      importedAt: file.importedAt,
      rowCount: file.rowCount,
      status: file.status,
      statusText: RAW_STATUS_TEXT[file.status] || file.status,
      linkRowCount: file.linkRowCount || 0
    };
  }

  // 原始表按导入时间的本机日期筛选（date 为 YYYY-MM-DD，空串为全部），与文件名查询同时生效。
  function listRawFiles({ query, date } = {}) {
    const filter = readDateFilter(date);
    if (!filter.ok) return failed(INVALID_DATE_MESSAGE, [], 'invalid-date');
    return {
      status: 'success',
      revision: store.amazonInboundsOverview().revision,
      rows: store.amazonInboundsListRawFiles({ query, importedDate: filter.date }).map(rawFileSummary)
    };
  }

  function readRawFile(fileId) {
    return Number.isInteger(fileId) ? store.amazonInboundsGetRawFile(fileId) : null;
  }

  function getRawFile({ fileId } = {}) {
    const found = Number.isInteger(fileId) ? store.amazonInboundsGetRawFile(fileId, { limit: RAW_PREVIEW_MAX_ROWS }) : null;
    if (!found) return failed('该原始表已不存在，请刷新列表');
    return {
      status: 'success',
      file: rawFileSummary(found.file),
      headers: [...RAW_HEADERS],
      rows: found.rows.map(rawDisplayRow)
    };
  }

  function resolveRawFileSave({ fileId } = {}) {
    // 只要文件名，不读数据行。
    const found = Number.isInteger(fileId) ? store.amazonInboundsGetRawFile(fileId, { limit: 0 }) : null;
    if (!found) return failed('该原始表已不存在，请刷新列表');
    const baseName = path.basename(found.file.fileName, path.extname(found.file.fileName)) || RAW_TABLE_NAME;
    return { status: 'success', defaultFileName: `${baseName}.xlsx` };
  }

  async function saveRawFile({ fileId, targetPath } = {}) {
    const found = readRawFile(fileId);
    if (!found) return failed('该原始表已不存在，请刷新列表');
    return exportRows({
      targetPath, build: buildRawWorkbook, rows: found.rows, label: '原始表', importLimit: rawImportLimit, contentLimit: rawContentLimit
    });
  }

  // 删除原始表文件：连同由它制单生成的关联表行一起删除（结果表随之消失），被删的关联表行留痕。
  function deleteRawFile({ fileId, expectedRevision } = {}) {
    if (!Number.isInteger(fileId) || !Number.isInteger(expectedRevision)) return failed('请刷新列表后重试');
    let removed;
    try {
      removed = store.amazonInboundsDeleteRawFile({
        fileId,
        expectedRevision,
        recordedAt: localDateTime(now()),
        historyOperation: HISTORY_OPERATION.RAW_FILE_DELETE
      });
    } catch (error) {
      if (isStateChanged(error)) return failed('数据已发生变化，请刷新列表后重试', [], STATE_CHANGED_CODE);
      log({ level: 'error', message: 'Amazon Inbounds单管理：删除原始表失败', details: [errorText(error)] });
      return failed(`删除失败，数据未改变：${errorText(error)}`);
    }
    log({
      level: 'info',
      message: 'Amazon Inbounds单管理：删除原始表',
      details: [`原始行数：${removed.deletedRawRows}`, `一并删除关联表行数：${removed.deletedLinkRows}`]
    });
    return {
      status: 'success',
      fileName: removed.fileName,
      deletedRawRows: removed.deletedRawRows,
      deletedLinkRows: removed.deletedLinkRows,
      state: readState()
    };
  }

  // 数据管理【删除】（v3.2.37）：整批删除当前栏在所选日期、查询条件下的全部数据，不只是已经滚动加载出来的行。
  //   结果表、关联表是同一批行，原始表保留、仍为已制单；原始表连同由它制单生成的关联表行一起删除。被删的关联表行都留痕。
  //   expectedCount 是确认框里写的行数（原始表为文件数）、expectedRevision 是读取列表时的修订号，有一个对不上就整体拒绝。
  //   日期、查询词缺失按请求无效拒绝：不能当成“全部日期”“没有查询条件”去删更多。
  function deleteData({ section, date, query, expectedCount, expectedRevision } = {}) {
    if (!Object.values(SECTION).includes(section)) return failed('请选择要删除的数据');
    if (typeof date !== 'string' || typeof query !== 'string' || !Number.isInteger(expectedCount) || expectedCount < 1
      || !Number.isInteger(expectedRevision)) return failed('请刷新列表后重试');
    const filter = readDateFilter(date);
    if (!filter.ok) return failed(INVALID_DATE_MESSAGE, [], 'invalid-date');
    const isRaw = section === SECTION.RAW;
    const changed = () => failed('数据已发生变化，请刷新列表后重试', [], STATE_CHANGED_CODE);
    const options = { expectedRevision, recordedAt: localDateTime(now()) };
    let removed;
    try {
      if (store.amazonInboundsOverview().revision !== expectedRevision) return changed();
      const ids = isRaw
        ? store.amazonInboundsListRawFiles({ query, importedDate: filter.date }).map((file) => file.id)
        : matchedLinkRowIds(section, query, filter.batchDate, SECTION_SEARCH_TEXTS[section]);
      if (ids.length !== expectedCount) return changed();
      removed = isRaw
        ? store.amazonInboundsDeleteRawFiles({ ...options, fileIds: ids, historyOperation: HISTORY_OPERATION.RAW_FILE_DELETE })
        : {
          deletedFiles: 0,
          deletedRawRows: 0,
          deletedLinkRows: store.amazonInboundsReplaceLinkRows({ ...options, removedIds: ids, deleteOperation: HISTORY_OPERATION.LINK_DELETE }).removed
        };
    } catch (error) {
      if (isStateChanged(error)) return changed();
      log({ level: 'error', message: 'Amazon Inbounds单管理：删除数据失败', details: [errorText(error)] });
      return failed(`删除失败，数据未改变：${errorText(error)}`);
    }
    log({
      level: 'info',
      message: `Amazon Inbounds单管理：整批删除${isRaw ? '原始表' : '结果表与关联表'}`,
      details: [
        `范围：${filter.date || '全部日期'}${query.trim() ? '，按查询条件' : ''}`,
        ...(isRaw ? [`文件数：${removed.deletedFiles}`, `原始行数：${removed.deletedRawRows}`] : []),
        `关联表行数：${removed.deletedLinkRows}`
      ]
    });
    return {
      status: 'success',
      deletedFiles: removed.deletedFiles,
      deletedRawRows: removed.deletedRawRows,
      deletedLinkRows: removed.deletedLinkRows,
      state: readState()
    };
  }

  function dateStamp(date) {
    return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`;
  }

  // 数据管理【导出】的取数：导出页面上所选日期的数据（date 为 YYYY-MM-DD），日期清空时导出全部。
  //   结果表、关联表按制单日期，原始表按导入时间的本机日期。
  //   这里只看行数（查计数，不读明细）：弹另存为之前、以及超出上限要拒绝时，都不用把数据读进内存。
  //   明细由 loadRows 在真正写文件时读。
  function dataExportPlan({ section, date } = {}) {
    const filter = readDateFilter(date);
    if (!filter.ok) return failed(INVALID_DATE_MESSAGE, [], 'invalid-date');
    const stamp = dateStamp(now());
    if (section === SECTION.RESULTS || section === SECTION.LINKS) {
      const isResult = section === SECTION.RESULTS;
      const name = isResult ? '结果表' : '关联表';
      const tableName = isResult ? RESULT_TABLE_NAME : LINK_TABLE_NAME;
      const { batchDate } = filter;
      const rowCount = store.amazonInboundsCountLinkRows({ batchDate });
      if (!rowCount) return failed(batchDate ? `${filter.date} 没有${name}数据` : `${name}没有数据`);
      // 关联表导出的文件要能再导入（最多 999,999 行，LINK_MAX_DATA_ROWS）；结果表与关联表行数相同，也放不进一张工作表时同样拒绝。
      //   每天最多 9999 行，只有日期清空导全量时才会超过。
      if (rowCount > LINK_MAX_DATA_ROWS) {
        return failed(
          `${name}共 ${rowCount} 行，超过 ${LINK_MAX_DATA_ROWS} 行的上限，${isResult ? '无法导出到一张工作表' : '导出的文件将无法再导入'}`,
          ['请选择日期后按天导出']
        );
      }
      return {
        status: 'success',
        rowCount,
        loadRows: () => store.amazonInboundsListAllLinkRows({ batchDate }),
        build: isResult ? buildResultWorkbook : buildLinkWorkbook,
        label: batchDate ? `${name}（${filter.date}）` : `${name}全量`,
        importLimit: isResult ? null : linkImportLimit,
        contentLimit: isResult ? null : linkContentLimit,
        tooLargeLines: [],
        defaultFileName: batchDate ? `${tableName}_${batchDate}.xlsx` : `${tableName}_全量_${stamp}.xlsx`
      };
    }
    if (section === SECTION.RAW) {
      const importedDate = filter.date;
      const { rowCount } = store.amazonInboundsSummarizeRawFilesByImportedDate({ importedDate });
      if (!rowCount) return failed(importedDate ? `${importedDate} 没有导入的原始表` : '还没有导入过原始表');
      const narrowLines = importedDate
        ? ['请在列表里对单个文件点【另存为】']
        : ['请选择导入日期后再导出，或在列表里对单个文件点【另存为】'];
      // 导出的原始表要能再导入：合计行数超过单个原始表的上限时不出文件。
      if (rowCount > MAX_DATA_ROWS) {
        return failed(
          `${importedDate ? `${importedDate} 导入的` : '全部'}原始表共 ${rowCount} 行，超过单个原始表 ${MAX_DATA_ROWS} 行的上限，导出的文件将无法再导入`,
          narrowLines
        );
      }
      return {
        status: 'success',
        rowCount,
        loadRows: () => store.amazonInboundsListRawFilesByImportedDate({ importedDate }).flatMap((item) => item.rows),
        build: buildRawWorkbook,
        label: importedDate ? `原始表（${importedDate}）` : '原始表全量',
        importLimit: rawImportLimit,
        contentLimit: rawContentLimit,
        tooLargeLines: narrowLines,
        defaultFileName: importedDate ? `${RAW_TABLE_NAME}_${filter.batchDate}.xlsx` : `${RAW_TABLE_NAME}_全量_${stamp}.xlsx`
      };
    }
    return failed('请选择要导出的数据');
  }

  function resolveDataExport(payload = {}) {
    const plan = dataExportPlan(payload);
    if (plan.status !== 'success') return plan;
    return { status: 'success', rowCount: plan.rowCount, defaultFileName: plan.defaultFileName };
  }

  async function exportData(payload = {}) {
    const plan = dataExportPlan(payload);
    if (plan.status !== 'success') return plan;
    const rows = plan.loadRows();
    // 计数和读明细之间数据不会变（中间没有等待）；这里只防读出来是空的。
    if (!rows.length) return failed('没有可导出的数据，请刷新后重试');
    return exportRows({
      targetPath: payload.targetPath, build: plan.build, rows, label: plan.label,
      importLimit: plan.importLimit, contentLimit: plan.contentLimit, tooLargeLines: plan.tooLargeLines
    });
  }

  // —— 回导关联表（整表替换） ——

  // 解析并与库内关联表按（制单日期, 当天序号）比对，只读。有变化时返回确认令牌，确认页展示新增 / 修改 / 删除 / 不变的行数。
  //   date（YYYY-MM-DD）跟着页面上选的日期：给了日期时只比对、替换这一天的行，文件里每一行的制单日期（Ref 里的日期）
  //   都必须是这一天，否则整份拒绝——导出某一天的关联表改完导回来，不会删掉其他日期的行。日期为空时整表替换。
  async function prepareLinkImport({ filePath, date } = {}) {
    if (typeof filePath !== 'string' || !filePath) return failed('请选择要导入的关联表文件');
    const filter = readDateFilter(date);
    if (!filter.ok) return failed(INVALID_DATE_MESSAGE, [], 'invalid-date');
    const parsed = await parseLinkFile(filePath, { fileName: path.basename(filePath) });
    if (!parsed.ok) return failed(parsed.message, parsed.detailLines);
    const scope = filter.batchDate;
    if (scope) {
      const outside = parsed.rows.filter((row) => row.batchDate !== scope);
      if (outside.length) {
        return failed(
          `「${parsed.fileName}」里有 ${outside.length} 行的制单日期不是 ${filter.date}（按 Ref 里的日期），未导入`,
          [
            ...outside.slice(0, 50).map((row) => `第 ${row.rowNumber} 行：Ref ${row.ref}`),
            ...(outside.length > 50 ? [`等 ${outside.length} 行`] : []),
            '只导入这一天的数据时，文件里只保留这一天的行；要导入整张关联表，请先清空日期'
          ],
          OUTSIDE_DATE_CODE
        );
      }
    }
    // 读文件是异步的；下面的比对和发令牌之间没有等待，读到的是同一时刻的数据。
    const revision = store.amazonInboundsOverview().revision;
    const allRows = store.amazonInboundsListAllLinkRows();
    const current = scope ? allRows.filter((row) => row.batchDate === scope) : allRows;
    // 只替换这一天时，其他日期的行不动，但要拿来核对：文件里的行可能就是那一天的某一笔。
    const outside = scope ? allRows.filter((row) => row.batchDate !== scope) : [];
    const formerWritings = store.amazonInboundsListFormerLinkWritings();
    if (scope) {
      const copies = crossDateDuplicates(current, parsed.rows, outside, formerWritings);
      if (copies.length) {
        return failed(
          `「${parsed.fileName}」里有 ${copies.length} 行与其他日期现有的行业务内容相同（7 个业务列与它现在或更正前的内容一致），未导入`,
          [
            ...copies.slice(0, 50).map(({ row, other, viaFormer }) => (
              `第 ${row.rowNumber} 行（payment_id ${buildPaymentId(row.batchDate, row.batchNo)}）与 payment_id ${buildPaymentId(other.batchDate, other.batchNo)}${viaFormer ? ' 更正前的内容' : ''} 相同`
            )),
            ...(copies.length > 50 ? [`等 ${copies.length} 行`] : []),
            '只替换这一天时，其他日期的那一行不会被删，同一笔会出现两次。要把行挪到另一天，请清空日期后导入整张关联表，并在同一份文件里删掉原来那一行'
          ],
          CROSS_DATE_DUPLICATE_CODE
        );
      }
    }
    const diff = diffLinkRows(current, parsed.rows, store.amazonInboundsListDetachedRawRows(), formerWritings, outside);
    if (diff.conflicts.length) {
      return failed(
        '关联表里有 7 个业务列完全相同的行，无法确定它们各自的来源，未导入',
        [...diff.conflictLines.slice(0, 50), '请保留这些行原来的 Ref（v3.2.32 之前制单的还有 Batch #），或把它们分几次导入（每次只动其中一行）'],
        'lineage-ambiguous'
      );
    }
    if (diff.crossDate.length) {
      return failed(
        `「${parsed.fileName}」里有 ${diff.crossDate.length} 行的 Amazon SellerID、StatementNumber、ShipmentNumber 与其他日期现有的行相同，其他业务列却改过，无法确定是不是那一笔，未导入`,
        [
          ...diff.crossDateLines.slice(0, 50),
          ...(diff.crossDate.length > 50 ? [`等 ${diff.crossDate.length} 行`] : []),
          '只替换这一天时，其他日期的那一行不会被删：照收会让同一笔出现两次，或占用这一天另一笔的来源。要把行挪到另一天，请清空日期后导入整张关联表，分两次：先只改 Ref 里的日期，再改业务列',
          '不是同一笔的，也请清空日期后导入整张关联表'
        ],
        CROSS_DATE_DUPLICATE_CODE
      );
    }
    if (diff.redated.length) {
      return failed(
        `「${parsed.fileName}」里有 ${diff.redated.length} 行改了制单日期（Ref），业务列也改过，无法确定是不是原来那一笔，未导入`,
        [
          ...diff.redatedLines.slice(0, 50),
          ...(diff.redated.length > 50 ? [`等 ${diff.redated.length} 行`] : []),
          '请分两次导入：先只改 Ref 里的日期导入一次，再改业务列导入一次',
          REPLACE_ONE_ROW_HINT
        ],
        REDATED_CODE
      );
    }
    if (diff.renumbered.length) {
      return failed(
        `「${parsed.fileName}」里有 ${diff.renumbered.length} 行的当天序号和业务列都与现有关联表对不上，无法确定是不是原来那一笔，未导入`,
        [
          ...diff.renumberedLines.slice(0, 50),
          ...(diff.renumbered.length > 50 ? [`等 ${diff.renumbered.length} 行`] : []),
          '如果误改了当天序号（Ref 里日期后面的 4 位；v3.2.32 之前制单的是 Batch #），请改回原来的序号再导入。确实要改序号的，请分两次导入：先只改序号，再改业务列',
          ...(diff.renumbered.some(({ origin }) => origin && (!origin.owners.length || origin.claimed?.detached))
            ? ['要把之前从关联表删掉的行加回来又改业务列的，也请分两次导入：先按删掉前的内容加回来，再改业务列'] : []),
          REPLACE_ONE_ROW_HINT
        ],
        RENUMBERED_CODE
      );
    }
    const base = {
      status: 'success',
      fileName: parsed.fileName,
      // 替换范围：空串为整张关联表。
      scopeDate: filter.date,
      summary: diff.summary,
      resultRowsBefore: diff.summary.currentRows,
      resultRowsAfter: diff.summary.incomingRows
    };
    if (!diff.added.length && !diff.modified.length && !diff.removed.length) return { ...base, changed: false };
    return {
      ...base,
      changed: true,
      importToken: issueToken(TOKEN_TYPE.LINK_IMPORT, {
        revision,
        scopeDate: filter.date,
        added: diff.added,
        modified: diff.modified.map((item) => ({ id: item.id, row: item.after })),
        removedIds: diff.removed.map((row) => row.id)
      })
    };
  }

  function commitLinkImport({ importToken } = {}) {
    const pending = takeToken(importToken, TOKEN_TYPE.LINK_IMPORT);
    if (!pending) return failed('导入预检已失效，请重新导入关联表');
    let replaced;
    try {
      replaced = store.amazonInboundsReplaceLinkRows({
        expectedRevision: pending.revision,
        removedIds: pending.removedIds,
        modified: pending.modified,
        added: pending.added,
        recordedAt: localDateTime(now()),
        updateOperation: HISTORY_OPERATION.LINK_IMPORT_UPDATE,
        deleteOperation: HISTORY_OPERATION.LINK_IMPORT_DELETE
      });
    } catch (error) {
      if (isStateChanged(error)) return failed('数据在预检之后发生了变化，请重新导入关联表', [], STATE_CHANGED_CODE);
      log({ level: 'error', message: 'Amazon Inbounds单管理：回导关联表失败', details: [errorText(error)] });
      return failed(`导入失败，关联表未改变：${errorText(error)}`);
    }
    log({
      level: 'info',
      message: 'Amazon Inbounds单管理：回导关联表',
      details: [`范围：${pending.scopeDate || '全部日期'}`, `新增：${replaced.added}`, `修改：${replaced.modified}`, `删除：${replaced.removed}`]
    });
    return {
      status: 'success',
      added: replaced.added,
      modified: replaced.modified,
      removed: replaced.removed,
      state: readState()
    };
  }

  return Object.freeze({
    getState,
    prepareImport,
    commitImport,
    discardImport: discardToken,
    preflightRun,
    run,
    resolveResultExport,
    exportResult,
    listResults,
    listLinks,
    listRawFiles,
    getRawFile,
    resolveRawFileSave,
    saveRawFile,
    deleteRawFile,
    deleteData,
    resolveDataExport,
    exportData,
    prepareLinkImport,
    commitLinkImport,
    discardLinkImport: discardToken
  });
}

module.exports = {
  SECTION,
  createAmazonInboundsService
};
