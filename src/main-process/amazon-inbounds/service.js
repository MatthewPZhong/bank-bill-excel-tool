'use strict';

// Amazon Inbounds单管理：导入原始表、置入汇率制单（生成关联表行）、导出本批结果表，以及数据管理。
//   口径见 changes/v3.2.26/feat/amazon-inbounds-management/spec.md；数据在主库 amazon_inbounds_* 表，
//   结果表不单独存，始终由关联表派生（payment_id = Ref-Batch #）。
//   预检结果放在内存令牌里并记下当时的修订号，写入时带回；期间数据变过则整体拒绝，不做部分写入。
//   活动日志只写文件数、行数与 Batch # 起止，不写店铺、卖家 ID 与金额。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  BATCH_NUMBER_MAX,
  HISTORY_OPERATION,
  LINK_HEADERS,
  LINK_MAX_CONTENT_UNITS,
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
const { diffLinkRows } = require('../../backend/amazon-inbounds/link-import');
const { parseLinkFile, parseRawFile } = require('../../backend/amazon-inbounds/table-reader');
const {
  allocateBatchNumbers,
  buildPaymentId,
  formatApprovedOnDisplay,
  formatBatchNumber,
  formatDecimalDisplay,
  isExcelExactDecimal,
  refFromDate,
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
const BATCH_OVERFLOW_MESSAGE = `Batch # 已超过 ${BATCH_NUMBER_MAX}，无法继续制单`;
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
    row.batchNo,
    formatDecimalDisplay(row.fxRate, 8),
    formatDecimalDisplay(row.usd, 2, { grouping: true }),
    row.sellerId,
    row.ref
  ];
}

function resultDisplayRow(row) {
  return [buildPaymentId(row.ref, row.batchNo), row.sellerId, formatDecimalDisplay(row.usd, 2), RESULT_CURRENCY];
}

// 查询按界面上看得到的文本匹配（不分大小写）；金额另加一份不带千分位的写法，输入 1234 也能找到 1,234.50。
function linkSearchTexts(row) {
  return [
    ...linkDisplayRow(row),
    formatDecimalDisplay(row.payableInr, 2),
    formatDecimalDisplay(row.usd, 2),
    buildPaymentId(row.ref, row.batchNo)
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
      nextBatchNo: formatBatchNumber(overview.maxBatchNumber + 1),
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
    const revision = store.amazonInboundsOverview().revision;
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
      default:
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

  // 重新制单的行：已有关联表行的沿用原 Batch #，只覆盖汇率、USD、Ref；关联表里已不存在的按新数据分配 Batch #。
  function remakeItems(pending) {
    const items = store.amazonInboundsListRemakeItems(pending.rawRowIds);
    if (items.length !== new Set(pending.rawRowIds).size) return null;
    return { kept: items.filter((item) => item.linkRow), fresh: items.filter((item) => !item.linkRow) };
  }

  // 置入汇率之前的概况，只读：本次制单的行数与将分配的 Batch # 起止。
  function preflightRun({ remakeToken } = {}) {
    const overview = store.amazonInboundsOverview();
    if (remakeToken) {
      const pending = peekToken(remakeToken, TOKEN_TYPE.REMAKE);
      if (!pending) return failed('重新制单已失效，请重新导入文件');
      const items = pending.revision === overview.revision ? remakeItems(pending) : null;
      if (!items) return failed('数据在预检之后发生了变化，请重新导入文件', [], STATE_CHANGED_CODE);
      const numbers = allocateBatchNumbers(overview.maxBatchNumber, items.fresh.length);
      if (!numbers) return failed(BATCH_OVERFLOW_MESSAGE);
      return {
        status: 'success',
        kind: RUN_KIND.REMAKE,
        rowCount: items.kept.length + items.fresh.length,
        keptRows: items.kept.length,
        newRows: items.fresh.length,
        batchFrom: numbers[0] || '',
        batchTo: numbers[numbers.length - 1] || '',
        revision: overview.revision
      };
    }
    if (!overview.pendingRowCount) return failed('没有待制单的原始表，请先导入文件', [], 'nothing-pending');
    const numbers = allocateBatchNumbers(overview.maxBatchNumber, overview.pendingRowCount);
    if (!numbers) return failed(BATCH_OVERFLOW_MESSAGE);
    return {
      status: 'success',
      kind: RUN_KIND.RUN,
      fileCount: overview.pendingFileCount,
      rowCount: overview.pendingRowCount,
      keptRows: 0,
      newRows: overview.pendingRowCount,
      batchFrom: numbers[0],
      batchTo: numbers[numbers.length - 1],
      revision: overview.revision
    };
  }

  function newLinkRow(rawRow, batchNo, fxRate, ref) {
    return {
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
      ref,
      rawRowId: rawRow.id,
      rawFileId: rawRow.fileId
    };
  }

  // 点【确认】汇率后执行。Ref 取此刻的本机日期，整批相同；USD = ROUND(INR ÷ 汇率, 2)。
  function run({ fxRate, expectedRevision, remakeToken } = {}) {
    const fx = validateFxRate(fxRate);
    if (!fx.ok) return failed(fx.message, [], 'invalid-fx-rate');
    const at = now();
    const ref = refFromDate(at);
    const overview = store.amazonInboundsOverview();
    let payload;
    if (remakeToken) {
      const pending = takeToken(remakeToken, TOKEN_TYPE.REMAKE);
      if (!pending) return failed('重新制单已失效，请重新导入文件');
      const items = pending.revision === overview.revision ? remakeItems(pending) : null;
      if (!items) return failed('数据在预检之后发生了变化，请重新导入文件', [], STATE_CHANGED_CODE);
      const numbers = allocateBatchNumbers(overview.maxBatchNumber, items.fresh.length);
      if (!numbers) return failed(BATCH_OVERFLOW_MESSAGE);
      payload = {
        kind: RUN_KIND.REMAKE,
        expectedRevision: pending.revision,
        updates: items.kept.map(({ linkRow }) => ({
          id: linkRow.id,
          fxRate: fx.fxRate,
          usd: usdFromInr(linkRow.payableInr, fx.fxRate),
          ref
        })),
        inserts: items.fresh.map(({ rawRow }, index) => newLinkRow(rawRow, numbers[index], fx.fxRate, ref)),
        linkedFileIds: items.fresh.map(({ rawRow }) => rawRow.fileId)
      };
    } else {
      if (!Number.isInteger(expectedRevision) || expectedRevision !== overview.revision) {
        return failed('数据在确认汇率之前发生了变化，请重新点击【开始运行】', [], STATE_CHANGED_CODE);
      }
      const rawRows = store.amazonInboundsListPendingRawRows();
      if (!rawRows.length) return failed('没有待制单的原始表，请先导入文件', [], 'nothing-pending');
      const numbers = allocateBatchNumbers(overview.maxBatchNumber, rawRows.length);
      if (!numbers) return failed(BATCH_OVERFLOW_MESSAGE);
      payload = {
        kind: RUN_KIND.RUN,
        expectedRevision,
        updates: [],
        inserts: rawRows.map((rawRow, index) => newLinkRow(rawRow, numbers[index], fx.fxRate, ref)),
        linkedFileIds: rawRows.map((rawRow) => rawRow.fileId)
      };
    }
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
        ref,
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
        `Batch #：${applied.run.batchFrom} - ${applied.run.batchTo}`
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
  function resolveResultExport() {
    // 只读运行记录和行数；明细留到用户选好保存位置之后读一次。
    const lastRun = lastRunId === null ? null : store.amazonInboundsGetRun(lastRunId);
    if (!lastRun) return failed('请先完成【开始运行】，再导出文件');
    const rowCount = store.amazonInboundsCountLinkRowsByRun(lastRunId);
    if (!rowCount) return failed('本次运行生成的数据已不在关联表中，无法导出');
    return {
      status: 'success',
      rowCount,
      defaultFileName: `${RESULT_TABLE_NAME}_${lastRun.ref}_${lastRun.batchFrom}-${lastRun.batchTo}.xlsx`
    };
  }

  async function exportResult({ targetPath } = {}) {
    const { run: lastRun, rows } = lastRunRows();
    if (!lastRun) return failed('请先完成【开始运行】，再导出文件');
    if (!rows.length) return failed('本次运行生成的数据已不在关联表中，无法导出');
    return exportRows({ targetPath, build: buildResultWorkbook, rows, label: '本批结果表' });
  }

  // —— 数据管理 ——

  // 最近一次查询命中的行 id。同一栏、同一个查询词、数据没有变过（修订号相同）时，滚动续页直接取这份结果，
  //   不必每取一页都把整张关联表读出来再格式化一遍。
  let searchCache = null;

  function matchedLinkRowIds(section, query, searchTexts) {
    const needle = query.trim().toLowerCase();
    const { revision } = store.amazonInboundsOverview();
    if (!searchCache || searchCache.section !== section || searchCache.needle !== needle || searchCache.revision !== revision) {
      const ids = searchRows(store.amazonInboundsListAllLinkRows(), needle, searchTexts).map((row) => row.id);
      searchCache = { section, needle, revision, ids };
    }
    return searchCache.ids;
  }

  // 没有查询词时由数据库分页；有查询词时在显示文本上匹配，命中的行再按页取。
  function listSection(options, { section, headers, displayRow, searchTexts }) {
    const hasQuery = typeof options.query === 'string' && options.query.trim() !== '';
    let page;
    if (hasQuery) {
      const ids = matchedLinkRowIds(section, options.query, searchTexts);
      const { offset, limit } = pageWindow(options);
      page = { total: ids.length, offset, rows: store.amazonInboundsListLinkRowsByIds(ids.slice(offset, offset + limit)) };
    } else {
      searchCache = null;
      page = store.amazonInboundsListLinkRows(options);
    }
    return { status: 'success', headers: [...headers], total: page.total, offset: page.offset, rows: page.rows.map(displayRow) };
  }

  function listResults(options = {}) {
    return listSection(options || {}, {
      section: SECTION.RESULTS, headers: RESULT_HEADERS, displayRow: resultDisplayRow, searchTexts: resultDisplayRow
    });
  }

  function listLinks(options = {}) {
    return listSection(options || {}, {
      section: SECTION.LINKS, headers: LINK_HEADERS, displayRow: linkDisplayRow, searchTexts: linkSearchTexts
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

  function listRawFiles({ query } = {}) {
    return {
      status: 'success',
      revision: store.amazonInboundsOverview().revision,
      rows: store.amazonInboundsListRawFiles({ query }).map(rawFileSummary)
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

  function dateStamp(date) {
    return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`;
  }

  // 数据管理【导出】的取数：结果表、关联表导出全量；原始表按导入时间的本机日期区间（含首尾）。
  //   这里只看行数（查计数，不读明细）：弹另存为之前、以及超出上限要拒绝时，都不用把数据读进内存。
  //   明细由 loadRows 在真正写文件时读。
  function dataExportPlan({ section, startDate, endDate } = {}) {
    if (section === SECTION.RESULTS || section === SECTION.LINKS) {
      const isResult = section === SECTION.RESULTS;
      const rowCount = store.amazonInboundsOverview().linkRowCount;
      if (!rowCount) return failed(`${isResult ? '结果表' : '关联表'}没有数据`);
      const stamp = dateStamp(now());
      return {
        status: 'success',
        rowCount,
        loadRows: () => store.amazonInboundsListAllLinkRows(),
        build: isResult ? buildResultWorkbook : buildLinkWorkbook,
        label: isResult ? '结果表全量' : '关联表全量',
        importLimit: isResult ? null : linkImportLimit,
        contentLimit: isResult ? null : linkContentLimit,
        tooLargeLines: [],
        defaultFileName: isResult ? `${RESULT_TABLE_NAME}_全量_${stamp}.xlsx` : `${LINK_TABLE_NAME}_${stamp}.xlsx`
      };
    }
    if (section === SECTION.RAW) {
      if (!isCalendarDate(startDate) || !isCalendarDate(endDate)) return failed('请选择开始日期和结束日期');
      if (startDate > endDate) return failed('开始日期不能晚于结束日期');
      const { rowCount } = store.amazonInboundsSummarizeRawFilesByImportedDate({ startDate, endDate });
      if (!rowCount) return failed('所选日期区间内没有导入的原始表');
      const narrowLines = ['请缩小日期区间，或在列表里对单个文件点【另存为】'];
      // 导出的原始表要能再导入：合计行数超过单个原始表的上限时不出文件。
      if (rowCount > MAX_DATA_ROWS) {
        return failed(`所选日期区间内共 ${rowCount} 行，超过单个原始表 ${MAX_DATA_ROWS} 行的上限，导出的文件将无法再导入`, narrowLines);
      }
      return {
        status: 'success',
        rowCount,
        loadRows: () => store.amazonInboundsListRawFilesByImportedDate({ startDate, endDate }).flatMap((item) => item.rows),
        build: buildRawWorkbook,
        label: '原始表',
        importLimit: rawImportLimit,
        contentLimit: rawContentLimit,
        tooLargeLines: narrowLines,
        defaultFileName: `${RAW_TABLE_NAME}_${startDate.replace(/-/g, '')}_${endDate.replace(/-/g, '')}.xlsx`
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

  // 解析并与库内关联表按 Batch # 比对，只读。有变化时返回确认令牌，确认页展示新增 / 修改 / 删除 / 不变的行数。
  async function prepareLinkImport({ filePath } = {}) {
    if (typeof filePath !== 'string' || !filePath) return failed('请选择要导入的关联表文件');
    const parsed = await parseLinkFile(filePath, { fileName: path.basename(filePath) });
    if (!parsed.ok) return failed(parsed.message, parsed.detailLines);
    // 读文件是异步的；下面的比对和发令牌之间没有等待，读到的是同一时刻的数据。
    const revision = store.amazonInboundsOverview().revision;
    const diff = diffLinkRows(
      store.amazonInboundsListAllLinkRows(), parsed.rows,
      store.amazonInboundsListDetachedRawRows(), store.amazonInboundsListFormerLinkWritings()
    );
    if (diff.conflicts.length) {
      return failed(
        '关联表里有 7 个业务列完全相同的行，无法确定它们各自的来源，未导入',
        [...diff.conflictLines.slice(0, 50), '请保留这些行原来的 Batch #，或把它们分几次导入（每次只动其中一行）'],
        'lineage-ambiguous'
      );
    }
    const base = {
      status: 'success',
      fileName: parsed.fileName,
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
      details: [`新增：${replaced.added}`, `修改：${replaced.modified}`, `删除：${replaced.removed}`]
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
