'use strict';

// v3.2.33：表格文件数据处理的模块服务。
//   流程配置与执行记录在主库；已选文件、当前任务与进度只在内存里。读表头与执行流程都在后台线程里做，
//   同一时间只运行一个任务。活动日志只写流程名称与文件数、行数、计数，不写字段值。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const ExcelJS = require('exceljs');
const { tableFileRunAction } = require('../execution-descriptors/table-file-memory-profiles');
const { memoryCarrierAdmission, releaseCurrentMemoryActivity, runMemoryActivity } = require('../memory-activity');
const {
  CHAINS,
  CHAIN_LABELS,
  FlowConfigError,
  PENDING_DIR_SUFFIX,
  SPLIT_MODES,
  describeHeaderDifference,
  headersMatch,
  nameKey,
  normalizeFlow
} = require('../../backend/table-file-processing/flow-config');
const { sortFilePathsNaturally } = require('../../backend/table-file-processing/natural-sort');
const { assertExcelCellTextLength, encodeExcelStXstring } = require('../../backend/xlsx/excel-text');
const { inputVersionsOf } = require('./input-version');
const { restoreWorkerError, startParallelRun } = require('./parallel-run');
const { PARALLEL_FALLBACK } = require('./thread-pool');
const { writeWorkbookFile } = require('./workbook-file');

const WORKER_PATH = path.join(__dirname, 'worker.js');
const WORKER_HEAP_MB = 1024;
// 输入合计小于这么大时，用一个线程几秒就做完，不必去申请内存、起几个线程。
const MIN_PARALLEL_BYTES = 20 * 1024 ** 2;
// 申请不到内存额度的原因（thread-budget-admission.js 的 reason）。
const ADMISSION_REASONS = Object.freeze({
  unqualified: '这台电脑上没有启用多线程',
  'budget-unavailable': '内存总量不够',
  'sample-unavailable': '读不到系统的可用内存',
  'wait-timeout': '等了 1 分钟，可用内存仍不够，或一直有其他任务在运行',
  'admission-failed': '申请内存时出错'
});
const MAX_INPUT_FILES = 500;
const TASK_LABELS = Object.freeze({ inspect: '读取表头', run: '运行流程' });
const STATUS_LABELS = Object.freeze({ success: '成功', error: '失败', cancelled: '已取消' });
const KIND_LABELS = Object.freeze({ merged: '合并文件', group: '分组文件', chunk: '按行数拆分', summary: '汇总文件' });
const SECTIONS = Object.freeze(['runs', 'inputs', 'outputs']);
const LOG_LABELS = Object.freeze({
  flowName: '流程', chain: '处理链路', inputFileCount: '输入文件数', inputRowCount: '输入行数', outputFileCount: '输出文件数',
  outputRowCount: '输出行数', unmatchedRowCount: '未命中行数', durationMs: '耗时（毫秒）', code: '错误代码', count: '条数', section: '栏目',
  threads: '线程数', rowsPerSecond: '每秒行数', reason: '只用一个线程的原因'
});

function pad(value) {
  return String(value).padStart(2, '0');
}
function localDate(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
function localDateTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso || '');
  return `${localDate(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
function runStamp(date) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}
function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} B`;
}
function formatCount(value) {
  return Number(value || 0).toLocaleString('en-US');
}
function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(Number(ms || 0) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

function failure(error) {
  if (error instanceof FlowConfigError) return { status: 'error', message: error.message, detailLines: error.detailLines };
  if (error && error.code === 'TABLE_FILE_CANCELLED') return { status: 'cancelled', message: '已取消' };
  if (error && error.code === 'ERR_WORKER_OUT_OF_MEMORY') return { status: 'error', message: '内存不足，请关闭其他程序后重试' };
  return {
    status: 'error',
    message: error && error.message ? error.message : String(error),
    detailLines: Array.isArray(error && error.detailLines) ? error.detailLines : []
  };
}

// 原因末尾的括号里是文件名或系统的报错，只写进执行记录，不写进活动日志。
const reasonForLog = (reason) => reason.replace(/（[\s\S]*$/, '');

// 这次运行用多个线程时要申请的动作；不适合用多个线程时说明原因。
function planThreads({ config }, filePaths, { totalBytes, minBytes, parallelism }) {
  if (config.split && config.split.mode === SPLIT_MODES.ROWS) return { reason: '按行数拆分' };
  if (filePaths.some((filePath) => /\.xls$/i.test(filePath))) return { reason: '输入里有 .xls 文件' };
  if (totalBytes < minBytes) return { reason: '输入合计不到 20 MB' };
  const actionKey = tableFileRunAction(parallelism);
  return actionKey ? { actionKey } : { reason: '处理器核心不够' };
}

async function defaultFreeBytes(directory) {
  const stat = await fs.promises.statfs(directory);
  return Number(stat.bavail) * Number(stat.bsize);
}

// 运行结果的摘要与提醒：行数核对、未命中、未转成数字、csv 可能错位、数透表、没有数据的分组。
function summarizeRun(result) {
  const detail = result.detail;
  const notes = [];
  const lines = [];
  if (result.inputRowCount === 0) notes.push('输入文件里没有数据行，输出只有表头');
  if (detail.pendingNameKept) {
    notes.push('输出文件夹未能改成正式名称，文件已全部写完');
    lines.push(`文件夹仍叫「${path.basename(result.outputDir)}」，可能被其他程序占用；关闭占用它的程序后，可手动去掉名称末尾的「${PENDING_DIR_SUFFIX}」`);
  }
  if (result.unmatchedRowCount > 0) {
    // 只写行数与去向；未命中的取值是字段值，只在数据管理【查看】里显示（spec R6、§6）。
    const inMerged = detail.conservation && detail.conservation.mergedRowCount != null;
    notes.push(`未命中任何分组 ${formatCount(result.unmatchedRowCount)} 行（${inMerged ? '没有写进分组文件，仍在合并文件里' : '未输出'}）`);
    lines.push('未命中的取值可在「数据管理」的执行记录里点【查看】。');
  }
  const nonNumericTotal = detail.nonNumeric.reduce((sum, item) => sum + item.count, 0);
  if (nonNumericTotal > 0) {
    notes.push(`未转成数字 ${formatCount(nonNumericTotal)} 个（保留原文本）`);
    for (const item of detail.nonNumeric) lines.push(`未转成数字：${item.field} — ${formatCount(item.count)} 个`);
  }
  const suspectedRows = detail.suspectedSplits.reduce((sum, item) => sum + item.rowCount, 0);
  if (suspectedRows > 0) {
    notes.push(`csv 里有 ${formatCount(suspectedRows)} 行的金额可能被逗号拆成了几列，请核对`);
    for (const item of detail.suspectedSplits.slice(0, 5)) {
      lines.push(`「${item.fileName}」有 ${formatCount(item.rowCount)} 行的数字紧挨着一列短数字（第一处是第 ${item.rowIndex} 行，不算空行）：`
        + '可能是数字里的逗号（千分位或小数）没有加引号，后面的列会错位；本来就是两列数字的可以忽略。');
    }
  }
  const trailing = detail.csvTrailingColumns || [];
  if (trailing.length > 0) {
    notes.push(`${trailing.length} 个 csv 文件每行末尾都比表头多出空列，请核对各列有没有错位`);
    for (const item of trailing.slice(0, 5)) {
      lines.push(`「${item.fileName}」每行末尾都比表头多 ${formatCount(item.extra)} 个空列，已按多余的逗号处理；`
        + '如果是数字里的逗号没有加引号、每一行都被拆开了，各列会错位。');
    }
  }
  const dropped = detail.pivots.filter((pivot) => pivot.status !== 'ok');
  if (dropped.length > 0) {
    notes.push(`${dropped.length} 个数透表未输出`);
    for (const pivot of dropped.slice(0, 5)) lines.push(`数透表「${pivot.sheetName}」（${pivot.fileName}）未输出：${pivot.reason}`);
  }
  const pivotNonNumeric = new Map();
  let longSums = 0;
  for (const pivot of detail.pivots) {
    longSums += pivot.longSums || 0;
    for (const item of pivot.nonNumeric) {
      const key = JSON.stringify([pivot.sheetName, item.field]);
      pivotNonNumeric.set(key, Math.max(pivotNonNumeric.get(key) || 0, item.count));
    }
  }
  if (pivotNonNumeric.size > 0) {
    notes.push('数透表求和时有转不成数字的值（未计入）');
    for (const [key, count] of [...pivotNonNumeric].slice(0, 5)) {
      const [sheetName, field] = JSON.parse(key);
      lines.push(`数透表「${sheetName}」求和字段 ${field}：单个文件里最多 ${formatCount(count)} 个值未计入`);
    }
  }
  if (longSums > 0) notes.push('数透表有超过 15 位有效数字的合计，已写成文本');
  if (detail.emptyOutputs.length > 0) {
    notes.push(`${detail.emptyOutputs.length} 个分组没有数据（只有表头）`);
    lines.push(`没有数据的分组：${detail.emptyOutputs.slice(0, 8).join('、')}${detail.emptyOutputs.length > 8 ? ' 等' : ''}`);
  }
  // 同时输出合并文件时，合并文件与拆分文件的行数分开写：两者各自对应全部输入行，加在一起没有意义。
  const summaryCount = result.outputs.filter((output) => output.kind === 'summary').length;
  const conservation = detail.conservation || {};
  const both = conservation.mergedRowCount != null && conservation.splitRowCount != null;
  const outputText = both
    ? `输出 ${result.outputs.length} 个文件（合并文件 ${formatCount(conservation.mergedRowCount)} 行，拆分文件合计 ${formatCount(conservation.splitRowCount)} 行${summaryCount ? `，汇总文件 ${summaryCount} 个` : ''}）`
    : `输出 ${result.outputs.length} 个文件${summaryCount ? `（其中汇总文件 ${summaryCount} 个）` : ''} ${formatCount(result.outputRowCount)} 行`;
  const head = `运行完成：输入 ${result.inputs.length} 个文件 ${formatCount(result.inputRowCount)} 行，${outputText}，行数核对一致。`;
  return {
    tone: notes.length > 0 ? 'warning' : 'success',
    message: `${head}${notes.length > 0 ? `${notes.join('；')}。` : ''}`,
    detailLines: lines
  };
}

function createTableFileProcessingService({
  catalog,
  log = () => {},
  now = () => new Date(),
  freeBytes = defaultFreeBytes,
  workerFactory = (_filename, options) => memoryCarrierAdmission(null).observe(new Worker(WORKER_PATH, options)),
  // 取得按可用内存选线程数的准入对象（run-admission.js）；不传时一律用一个线程。
  admissionProvider = null,
  availableParallelism = os.availableParallelism,
  minParallelBytes = MIN_PARALLEL_BYTES
}) {
  let active = null;
  // 已导入的文件属于导入时所选的流程：换流程或删掉该流程即清空（spec §4.1）。
  let selection = { flowId: null, files: [] };
  let pendingRun = null;
  let lastOutcome = null;

  const clearSelection = () => {
    selection = { flowId: null, files: [] };
    pendingRun = null;
  };

  // 活动日志的 details 是字符串数组：只写流程名称与各类计数，不写字段值与路径。
  const safeLog = (level, message, details = {}) => {
    const lines = Object.entries(details)
      .filter(([, value]) => value !== '' && value != null)
      .map(([key, value]) => `${LOG_LABELS[key] || key}：${value}`);
    try { log({ level, message, details: lines }); } catch (_error) { /* 日志失败不影响业务结果 */ }
  };

  async function exclusive(kind, work) {
    if (active) return { status: 'busy', message: `正在${TASK_LABELS[active.kind]}，请稍候` };
    // threads：正在用几个线程；threadReason：原本要用几个线程、改成一个的原因。
    //   restarted：几个线程已经处理了一部分，没做完，正在用一个线程从头做。
    active = { kind, cancel: null, cancelRequested: false, progress: null, threads: 1, threadReason: '', restarted: false, startedAt: now().toISOString() };
    try {
      return await work();
    } catch (error) {
      return failure(error);
    } finally {
      active = null;
    }
  }

  // onStarted：线程建起来之后调用。
  function runWorker(task, payload, onStarted = () => {}) {
    const cancelBuffer = new SharedArrayBuffer(4);
    active.cancel = () => Atomics.store(new Int32Array(cancelBuffer), 0, 1);
    if (active.cancelRequested) active.cancel();
    const owner = active;
    return new Promise((resolve, reject) => {
      let outcome = null;
      const worker = workerFactory(WORKER_PATH, {
        workerData: { task, payload, cancelBuffer },
        resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB }
      });
      onStarted();
      worker.on('message', (message) => {
        if (message.type === 'progress') owner.progress = message.value;
        else if (message.type === 'done') outcome ||= { result: message.result };
        else if (message.type === 'error') outcome ||= { error: restoreWorkerError(message.error) };
      });
      worker.on('error', (error) => { outcome ||= { error }; });
      worker.on('exit', (code) => {
        if (outcome && outcome.error) reject(outcome.error);
        else if (outcome) resolve(outcome.result);
        else reject(new Error(`后台线程意外退出（${code}）`));
      });
    });
  }

  function threadAdmission(actionKey) {
    if (typeof admissionProvider !== 'function') return { reason: ADMISSION_REASONS.unqualified };
    try {
      const admission = admissionProvider();
      return admission.isAvailable(actionKey) ? { admission } : { reason: ADMISSION_REASONS.unqualified };
    } catch (_error) {
      // 后台 runtime 正在关闭或没能建立：不影响运行本身。
      return { reason: ADMISSION_REASONS['admission-failed'] };
    }
  }

  // 本次运行的登记已经撤下，用一个线程运行时要重新登记。低内存档的拆分是独占的，正在运行时先等它结束，等待时可以取消。
  //   assertNotCancelled：已经取消时抛错；onStarted：线程建起来之后调用。
  async function runOnOneThread(request, assertNotCancelled, onStarted) {
    const owner = active;
    for (;;) {
      assertNotCancelled();
      let admitted = false;
      try {
        // eslint-disable-next-line no-await-in-loop
        return await runMemoryActivity(() => {
          assertNotCancelled(); // 可能是在等的时候取消的
          admitted = true;
          owner.progress = null;
          return runWorker('run', request, onStarted);
        }, { timeoutMs: 1000 });
      } catch (error) {
        if (admitted || error.code !== 'RESOURCE_MEMORY_ACTIVITY_BUSY') throw error;
        owner.progress = { phase: 'waiting' };
      }
    }
  }

  /**
   * 执行一次流程：合适时按可用内存用几个线程，否则（或几个线程做不了时）用一个线程从头做，两种方式的输出相同。
   * usage 记下实际怎么做的：threads 线程数（多线程时为处理线程数，一个线程都没启动过时为 0）；reason 为什么只用一个线程；
   *   leftover 换成一个线程之前没能删掉的输出文件夹；tempLeftover 没能删掉的临时文件夹，里面有原表的文字。
   */
  async function execute(task, totalBytes, usage) {
    const owner = active;
    const plan = planThreads(task.flow, task.filePaths, { totalBytes, minBytes: minParallelBytes, parallelism: availableParallelism() });
    const { admission, reason } = plan.actionKey ? threadAdmission(plan.actionKey) : plan;
    let attempted = null; // 用几个线程没做完时，各输入文件读到了哪里
    const cancelledError = () => Object.assign(new Error('已取消'), { code: 'TABLE_FILE_CANCELLED', runContext: attempted });
    const assertNotCancelled = () => { if (owner.cancelRequested) throw cancelledError(); };
    // 先记下此刻各文件是哪一个版本：之后等内存、处理、重做的途中都可能被换掉。有读不到的，照原来的办法用一个线程，读到它时自会报出原因。
    const inputVersions = admission ? await inputVersionsOf(task.filePaths, assertNotCancelled) : null;
    usage.reason = reason || (inputVersions ? '' : '有的文件读不到大小和修改时间');
    const onOneThread = () => { usage.threads = 1; };
    const request = { ...task, inputVersions };
    if (!inputVersions) return runWorker('run', request, onOneThread);

    const controller = new AbortController();
    owner.cancel = () => controller.abort();
    if (owner.cancelRequested) controller.abort();
    // 本次 IPC 已登记为“增长未知”的活动，不先撤下会挡住自己的申请。
    releaseCurrentMemoryActivity();
    let outcome;
    try {
      outcome = await admission.run({
        actionKey: plan.actionKey,
        signal: controller.signal,
        onWaiting: ({ waitedMs, maxWaitMs }) => { owner.progress = { phase: 'waiting', waitedMs, maxWaitMs }; },
        start: ({ budget }) => {
          owner.threads = budget.threads;
          owner.progress = null; // 不再是等待
          return startParallelRun({
            payload: request,
            budget,
            // 真的建起来几个处理线程就算几个：输出文件夹建不了、建文件夹时取消的都不算。
            createWorker: (filename, options) => {
              const worker = workerFactory(filename, options);
              if (options.workerData.task === 'chunks') usage.threads += 1;
              return worker;
            },
            onProgress: (value) => { owner.progress = value; },
            onLeftover: (directory) => { usage.tempLeftover = directory; }
          });
        }
      });
    } catch (error) {
      if (error.code !== PARALLEL_FALLBACK) throw error;
      outcome = { status: 'fallback', reason: error.reason, code: PARALLEL_FALLBACK };
      attempted = { inputs: error.runContext.inputs };
      if (error.runContext.pendingDir) usage.leftover = error.runContext.pendingDir;
    }
    if (outcome.status === 'completed') return outcome.value;
    if (outcome.status === 'cancelled' || owner.cancelRequested) throw cancelledError();
    usage.reason = outcome.code === PARALLEL_FALLBACK ? outcome.reason : (ADMISSION_REASONS[outcome.reason] || ADMISSION_REASONS['admission-failed']);
    owner.threads = 1;
    owner.threadReason = usage.reason;
    owner.restarted = Boolean(owner.progress && owner.progress.rowCount > 0);
    safeLog('warning', '表格文件数据处理：改用一个线程处理', { flowName: request.flow.name, reason: reasonForLog(usage.reason) });
    let started = false;
    try {
      return await runOnOneThread(request, assertNotCancelled, () => { started = true; onOneThread(); });
    } catch (error) {
      // 用一个线程的那一次没能开始（取消了、线程建不起来）：执行记录里的线程数与行数照用几个线程时的记。
      throw started ? error : Object.assign(error, { runContext: attempted });
    }
  }

  function flowSummary(flow) {
    return {
      id: flow.id,
      name: flow.name,
      chain: flow.chain,
      chainLabel: CHAIN_LABELS[flow.chain] || flow.chain,
      format: flow.config.output.format
    };
  }

  // 已选文件对照某个流程：逐个核对表头，并检查「拆分」只接受 1 个文件。
  function evaluateSelection(flow) {
    const selected = !flow || selection.flowId === flow.id ? selection.files : [];
    const files = selected.map((file) => {
      let problem = '';
      let detailLines = [];
      if (file.error) {
        problem = `读不了：${file.error}`;
        detailLines = Array.isArray(file.errorDetailLines) ? file.errorDetailLines : [];
      } else if (flow && !headersMatch(flow.config.expectedHeaders, file.headers)) {
        problem = '表头与流程不一致';
        detailLines = [
          ...(file.sheetName ? [`核对的是 sheet「${file.sheetName}」（第一个可见的非空 sheet）`] : []),
          ...describeHeaderDifference(flow.config.expectedHeaders, file.headers)
        ];
      }
      return { fileName: file.fileName, byteSize: file.byteSize, problem, detailLines };
    });
    const totalBytes = files.reduce((sum, file) => sum + file.byteSize, 0);
    const base = { fileCount: files.length, totalBytes, files };
    if (files.length === 0) return { ...base, ok: false, tone: '', message: '', detailLines: [] };
    const sizeText = `已选 ${files.length} 个文件（共 ${formatBytes(totalBytes)}）`;
    if (!flow) return { ...base, ok: false, tone: 'warning', message: `${sizeText}，请先选择流程`, detailLines: [] };
    const bad = files.filter((file) => file.problem);
    if (bad.length > 0) {
      return {
        ...base,
        ok: false,
        tone: 'error',
        message: `${sizeText}，其中 ${bad.length} 个不能用：${bad.slice(0, 3).map((file) => `${file.fileName}（${file.problem}）`).join('、')}${bad.length > 3 ? ' 等' : ''}`,
        detailLines: bad.slice(0, 5).flatMap((file) => [`${file.fileName}：${file.problem}`, ...file.detailLines.map((line) => `　${line}`)])
      };
    }
    if (flow.chain === CHAINS.SPLIT && files.length > 1) {
      return {
        ...base,
        ok: false,
        tone: 'error',
        message: `「拆分」流程一次只处理 1 个文件，现在选了 ${files.length} 个；要处理多个文件请改用「合并 → 拆分」流程`,
        detailLines: []
      };
    }
    return { ...base, ok: true, tone: 'success', message: `${sizeText}，表头与流程一致`, detailLines: [] };
  }

  function state({ flowId = null } = {}) {
    const flows = catalog.listFlows();
    const flow = flows.find((item) => item.id === Number(flowId)) || null;
    // 界面换到了另一个流程：清掉为原流程导入的文件。任务进行中不动（界面此时也换不了流程）。
    if (flow && !active && selection.files.length > 0 && selection.flowId !== flow.id) clearSelection();
    return {
      status: 'success',
      flows: flows.map(flowSummary),
      selection: evaluateSelection(flow),
      active: active ? {
        kind: active.kind, label: TASK_LABELS[active.kind], progress: active.progress, cancelRequested: active.cancelRequested,
        threads: active.threads, threadReason: active.threadReason, restarted: active.restarted
      } : null,
      // 上一次的运行结果只在它所属的流程下显示，换到别的流程不拿来当这个流程的结果。
      lastOutcome: lastOutcome && flow && lastOutcome.flowId != null && lastOutcome.flowId !== flow.id ? null : lastOutcome
    };
  }

  function getFlow(id) {
    const flow = catalog.getFlow(Number(id));
    if (!flow) return { status: 'error', message: '流程不存在，可能已被删除' };
    return { status: 'success', flow: { id: flow.id, name: flow.name, chain: flow.chain, config: flow.config } };
  }

  function saveFlow(payload) {
    try {
      const id = payload && payload.id != null ? Number(payload.id) : null;
      const flows = catalog.listFlows();
      if (id !== null && !flows.some((flow) => flow.id === id)) return { status: 'error', message: '流程不存在，可能已被删除' };
      const normalized = normalizeFlow(payload, { existingNames: flows.filter((flow) => flow.id !== id).map((flow) => flow.name) });
      const record = { name: normalized.name, nameKey: nameKey(normalized.name), chain: normalized.chain, config: normalized.config };
      const stamp = now().toISOString();
      const savedId = id === null ? catalog.insertFlow(record, stamp) : (catalog.updateFlow(id, record, stamp), id);
      safeLog('info', id === null ? '表格文件数据处理：新增流程' : '表格文件数据处理：修改流程', { flowName: normalized.name, chain: normalized.chain });
      return { status: 'success', id: savedId, message: id === null ? `已新增流程「${normalized.name}」` : `已保存流程「${normalized.name}」` };
    } catch (error) {
      return failure(error);
    }
  }

  function deleteFlow(id) {
    if (active && active.kind === 'run') return { status: 'busy', message: '正在运行流程，请等它结束后再删除' };
    const flow = catalog.getFlow(Number(id));
    if (!flow) return { status: 'error', message: '流程不存在，可能已被删除' };
    catalog.deleteFlow(flow.id);
    if (selection.flowId === flow.id || (pendingRun && pendingRun.flowId === flow.id)) clearSelection();
    safeLog('info', '表格文件数据处理：删除流程', { flowName: flow.name });
    return { status: 'success', message: `已删除流程「${flow.name}」，已有的执行记录不受影响` };
  }

  function readSampleHeaders(filePath) {
    return exclusive('inspect', async () => {
      const { files } = await runWorker('inspect', { filePaths: [filePath] });
      const file = files[0];
      if (file.error) return { status: 'error', message: `样例文件读不了：${file.error}`, detailLines: Array.isArray(file.errorDetailLines) ? file.errorDetailLines : [] };
      return { status: 'success', fileName: file.fileName, sheetName: file.sheetName, headers: file.headers };
    });
  }

  function importFiles(filePaths, { flowId } = {}) {
    const list = [...new Set((Array.isArray(filePaths) ? filePaths : []).filter(Boolean))];
    const flow = catalog.getFlow(Number(flowId));
    if (!flow) return Promise.resolve({ status: 'error', message: '请先选择流程' });
    if (list.length === 0) return Promise.resolve({ status: 'error', message: '没有选择文件' });
    if (active) return Promise.resolve({ status: 'busy', message: `正在${TASK_LABELS[active.kind]}，请稍候` });
    // 用户已经选出新一批文件：上一批就此作废。这一批读表头失败、被取消或数量超限时，不留着上一批让人误当成刚导入的去运行。
    clearSelection();
    lastOutcome = null;
    if (list.length > MAX_INPUT_FILES) {
      return Promise.resolve({ status: 'error', message: `一次最多选 ${MAX_INPUT_FILES} 个文件，现在选了 ${list.length} 个` });
    }
    return exclusive('inspect', async () => {
      const { files } = await runWorker('inspect', { filePaths: sortFilePathsNaturally(list) });
      selection = { flowId: flow.id, files };
      pendingRun = null;
      lastOutcome = null;
      return { status: 'success', fileCount: files.length };
    });
  }

  // 运行前的同步检查：流程在、文件可用。通过后由调用方弹出选目录。
  function checkRunnable({ flowId } = {}) {
    if (active) return { status: 'busy', message: `正在${TASK_LABELS[active.kind]}，请稍候` };
    const flow = catalog.getFlow(Number(flowId));
    if (!flow) return { status: 'error', message: '请先选择流程' };
    if (selection.files.length === 0 || selection.flowId !== flow.id) return { status: 'error', message: '请先导入文件' };
    const evaluation = evaluateSelection(flow);
    if (!evaluation.ok) return { status: 'error', message: evaluation.message, detailLines: evaluation.detailLines };
    return { status: 'ready', flowName: flow.name, defaultDir: flow.lastOutputDir || '' };
  }

  function takePendingRun(flowId) {
    const pending = pendingRun && pendingRun.flowId === Number(flowId) ? pendingRun : null;
    pendingRun = null;
    return pending ? pending.outputDir : '';
  }

  const rowCountOf = (inputs) => inputs.reduce((sum, file) => sum + (file.rowCount || 0), 0);

  function recordRun({ flow, status, startedAt, finishedAt, result, message, outputDir, inputs, detail }) {
    return catalog.insertRun({
      flowId: flow.id,
      flowName: flow.name,
      chain: flow.chain,
      status,
      runDate: localDate(startedAt),
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      inputRowCount: result ? result.inputRowCount : rowCountOf(inputs),
      outputRowCount: result ? result.outputRowCount : 0,
      unmatchedRowCount: result ? result.unmatchedRowCount : 0,
      outputDir,
      message,
      config: flow.config,
      detail
    }, inputs, result ? result.outputs : []);
  }

  // 执行记录写不进主库（主库所在磁盘满、只读等）时不抛：文件处理的结果照常返回，另行提示。
  function tryRecordRun(entry) {
    try {
      return { runId: recordRun(entry), error: '' };
    } catch (error) {
      return { runId: null, error: error && error.message ? error.message : String(error) };
    }
  }

  function run({ flowId, outputDir, confirmLowSpace = false } = {}) {
    return exclusive('run', async () => {
      const flow = catalog.getFlow(Number(flowId));
      if (!flow) return { status: 'error', message: '流程不存在，可能已被删除' };
      const evaluation = evaluateSelection(flow);
      if (!evaluation.ok) return { status: 'error', message: evaluation.message || '请先导入文件', detailLines: evaluation.detailLines };
      if (!outputDir || !fs.existsSync(outputDir) || !fs.statSync(outputDir).isDirectory()) {
        return { status: 'error', message: '输出目录不存在，请重新选择' };
      }
      // 磁盘空间：按「输入总大小 × 份数」粗估，不足时先提醒，可继续。
      if (!confirmLowSpace) {
        const copies = flow.chain === CHAINS.MERGE_SPLIT && flow.config.alsoOutputMerged ? 2 : 1;
        const required = evaluation.totalBytes * copies;
        let free = null;
        try { free = await freeBytes(outputDir); } catch (_error) { free = null; }
        if (free !== null && free < required) {
          pendingRun = { flowId: flow.id, outputDir };
          return {
            status: 'confirm',
            message: '目标磁盘的剩余空间可能不够',
            detailLines: [`输出目录：${outputDir}`, `剩余空间：${formatBytes(free)}`, `预计需要：约 ${formatBytes(required)}（按输入文件总大小估算）`],
            warning: '空间不足时运行会中途失败，已写的文件会被清理。'
          };
        }
      }
      pendingRun = null;
      const startedAt = now();
      const filePaths = selection.files.map((file) => file.filePath);
      safeLog('info', '表格文件数据处理：开始运行', { flowName: flow.name, chain: flow.chain, inputFileCount: filePaths.length });
      let result = null;
      let error = null;
      const usage = { threads: 0, reason: '', leftover: '', tempLeftover: '' };
      try {
        result = await execute({
          flow: { name: flow.name, chain: flow.chain, config: flow.config },
          filePaths,
          outputDir,
          runStamp: runStamp(startedAt)
        }, evaluation.totalBytes, usage);
      } catch (caught) {
        error = caught;
      }
      const finishedAt = now();
      const durationMs = finishedAt.getTime() - startedAt.getTime();
      // 执行记录里注明用了几个线程、平均速度，只用一个线程时注明原因。没做完的，速度按已经处理的行数算。
      const performanceOf = (rowCount) => {
        const speed = rowCount / Math.max(durationMs / 1000, 0.001);
        // 不足 1 行的保留小数，与一行也没处理的分得开。
        return { threads: usage.threads, reason: usage.reason, rowsPerSecond: speed < 1 ? Math.ceil(speed * 100) / 100 : Math.round(speed) };
      };
      const leftoverLines = [
        ...(usage.leftover ? [`用多个线程处理时留下的文件不完整，请手动删除这个文件夹：${usage.leftover}`] : []),
        ...(usage.tempLeftover ? [`临时文件夹没能删除，里面有原表的文字，请手动删除：${usage.tempLeftover}`] : [])
      ];
      // 有东西没删掉时，主消息里也要写明；unfinished：留下的是没写完的输出文件，不只是临时文件。
      const leftoverNote = (unfinished) => {
        if (unfinished) return '有未写完的文件没能删除，请手动清理';
        return usage.tempLeftover ? '有临时文件没能删除，请手动清理' : '';
      };

      if (result) {
        const summary = summarizeRun(result);
        const performance = performanceOf(result.inputRowCount);
        const leftoverText = leftoverNote(Boolean(usage.leftover));
        const message = `${summary.message}${leftoverText ? `${leftoverText}。` : ''}耗时 ${formatDuration(durationMs)}。`;
        const notes = [...leftoverLines, ...summary.detailLines];
        const recorded = tryRecordRun({ flow, status: 'success', startedAt, finishedAt, result, message, outputDir: result.outputDir, inputs: result.inputs, detail: { ...result.detail, notes, performance } });
        const runId = recorded.runId;
        try { catalog.setFlowLastOutputDir(flow.id, outputDir); } catch (_error) { /* 只影响下次的默认目录 */ }
        safeLog('info', '表格文件数据处理：运行完成', {
          flowName: flow.name, chain: flow.chain, inputFileCount: result.inputs.length, inputRowCount: result.inputRowCount,
          outputFileCount: result.outputs.length, outputRowCount: result.outputRowCount, unmatchedRowCount: result.unmatchedRowCount, durationMs,
          ...performance, reason: reasonForLog(performance.reason)
        });
        clearSelection();
        // 状态框里只写输出文件夹的名字（完整路径太长会把面板撑高），完整位置放在详情第一行。
        //   文件已经写好而执行记录没存上时：照常报完成并清空已选文件（不要因此重跑一遍），另行提醒。
        lastOutcome = {
          status: 'success', tone: recorded.error || leftoverLines.length > 0 ? 'warning' : summary.tone, runId, flowId: flow.id,
          message: `${message}输出文件夹：${path.basename(result.outputDir)}${recorded.error ? '。这次的执行记录没有保存成功，输出文件不受影响' : ''}`,
          detailLines: [
            `输出位置：${result.outputDir}`,
            ...(recorded.error ? [`执行记录未保存：${recorded.error}`] : []),
            ...notes
          ]
        };
        return { ...lastOutcome, outputDir: result.outputDir };
      }

      const failed = failure(error);
      const context = error && error.runContext ? error.runContext : { inputs: [], cleanupErrors: [] };
      const inputs = context.inputs && context.inputs.length > 0
        ? context.inputs
        : selection.files.map((file) => ({ fileName: file.fileName, byteSize: file.byteSize, sheetCount: 0, rowCount: 0 }));
      const cleanupLines = (context.cleanupErrors || []).map((line) => `清理未完成：${line}`);
      // 没清干净时不能说「没有输出任何文件」：留下的是不完整的文件，要让用户知道去哪里删。
      if (cleanupLines.length > 0 && context.pendingDir) {
        cleanupLines.push(`留下的文件不完整，请手动删除这个文件夹：${context.pendingDir}`);
      }
      const unfinished = cleanupLines.length > 0 || Boolean(usage.leftover);
      const leftoverText = leftoverNote(unfinished);
      let message = `运行失败：${failed.message}${leftoverText ? `；${leftoverText}` : ''}`;
      if (failed.status === 'cancelled') {
        message = unfinished ? `已取消运行，但${leftoverText}` : `已取消运行，没有输出任何文件${leftoverText ? `；${leftoverText}` : ''}`;
      }
      const detailLines = [...(failed.detailLines || []), ...cleanupLines, ...leftoverLines];
      const recorded = tryRecordRun({
        flow, status: failed.status === 'cancelled' ? 'cancelled' : 'error', startedAt, finishedAt, result: null,
        message, outputDir: context.pendingDir || '', inputs, detail: { notes: detailLines, performance: performanceOf(rowCountOf(inputs)) }
      });
      const runId = recorded.runId;
      if (recorded.error) detailLines.push(`执行记录未保存：${recorded.error}`);
      safeLog(failed.status === 'cancelled' ? 'info' : 'error', failed.status === 'cancelled' ? '表格文件数据处理：已取消运行' : '表格文件数据处理：运行失败', {
        flowName: flow.name, chain: flow.chain, inputFileCount: inputs.length, durationMs, threads: usage.threads, code: error && error.code ? String(error.code) : ''
      });
      lastOutcome = { status: failed.status, tone: failed.status === 'cancelled' ? 'warning' : 'error', message, detailLines, runId, flowId: flow.id };
      return lastOutcome;
    });
  }

  function cancel() {
    if (!active) return { status: 'success', message: '当前没有正在进行的任务' };
    active.cancelRequested = true;
    if (active.cancel) active.cancel();
    return { status: 'success', message: '正在取消…' };
  }

  function decorateRun(row) {
    return {
      ...row,
      chainLabel: CHAIN_LABELS[row.chain] || row.chain,
      statusLabel: STATUS_LABELS[row.status] || row.status,
      startedAtText: localDateTime(row.startedAt),
      durationText: formatDuration(row.durationMs)
    };
  }
  function decorateFile(row) {
    return {
      ...row,
      statusLabel: STATUS_LABELS[row.status] || row.status,
      startedAtText: localDateTime(row.startedAt),
      byteSizeText: formatBytes(row.byteSize),
      ...(row.kind ? { kindLabel: KIND_LABELS[row.kind] || row.kind } : {})
    };
  }

  // 日期筛选：空串是全部日期，否则须是存在的 YYYY-MM-DD；其他写法拒绝，不当成「没选日期」去列出、导出全部记录。
  function readDateFilter(value) {
    if (value === undefined || value === null || value === '') return '';
    const [year, month, day] = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value.split('-').map(Number) : [];
    if (year === undefined || localDate(new Date(year, month - 1, day)) !== value) throw new Error('日期无效，请重新选择');
    return value;
  }

  function loadRecords({ section = 'runs', date = '', search = '' } = {}) {
    const key = SECTIONS.includes(section) ? section : 'runs';
    const filterDate = readDateFilter(date);
    const rows = key === 'runs'
      ? catalog.listRuns({ date: filterDate }).map(decorateRun)
      : (key === 'inputs' ? catalog.listRunInputs({ date: filterDate }) : catalog.listRunOutputs({ date: filterDate })).map(decorateFile);
    const needle = String(search || '').trim().toLowerCase();
    if (!needle) return { section: key, rows };
    const fields = key === 'runs'
      ? ['flowName', 'chainLabel', 'statusLabel', 'message', 'outputDir']
      : ['fileName', 'flowName', 'statusLabel', 'kindLabel', 'outputDir'];
    return { section: key, rows: rows.filter((row) => fields.some((field) => String(row[field] || '').toLowerCase().includes(needle))) };
  }

  function listRecords(query) {
    try {
      return { status: 'success', today: localDate(now()), ...loadRecords(query) };
    } catch (error) {
      return failure(error);
    }
  }

  function getRun(id) {
    const run = catalog.getRun(Number(id));
    if (!run) return { status: 'error', message: '这条记录不存在，可能已被删除' };
    return {
      status: 'success',
      run: {
        ...decorateRun(run),
        finishedAtText: localDateTime(run.finishedAt),
        inputs: run.inputs.map((file) => ({ ...file, byteSizeText: formatBytes(file.byteSize) })),
        outputs: run.outputs.map((file) => ({ ...file, byteSizeText: formatBytes(file.byteSize), kindLabel: KIND_LABELS[file.kind] || file.kind }))
      }
    };
  }

  function deleteRuns(ids) {
    const deleted = catalog.deleteRuns(ids);
    if (deleted === 0) return { status: 'error', message: '没有可删除的记录' };
    if (lastOutcome && Array.isArray(ids) && ids.map(Number).includes(lastOutcome.runId)) lastOutcome = null;
    safeLog('info', '表格文件数据处理：删除执行记录', { count: deleted });
    return { status: 'success', deleted, message: `已删除 ${deleted} 条执行记录（没有动输出目录里的文件）` };
  }

  const EXPORT_COLUMNS = Object.freeze({
    runs: [['运行时间', 'startedAtText'], ['流程名称', 'flowName'], ['处理链路', 'chainLabel'], ['结果', 'statusLabel'],
      ['输入文件数', 'inputFileCount'], ['输入行数', 'inputRowCount'], ['输出文件数', 'outputFileCount'], ['输出行数', 'outputRowCount'],
      ['未命中行数', 'unmatchedRowCount'], ['耗时', 'durationText'], ['输出位置', 'outputDir'], ['说明', 'message']],
    inputs: [['运行时间', 'startedAtText'], ['流程名称', 'flowName'], ['结果', 'statusLabel'], ['顺序', 'seq'], ['文件名', 'fileName'],
      ['大小（字节）', 'byteSize'], ['sheet 数', 'sheetCount'], ['行数', 'rowCount']],
    outputs: [['运行时间', 'startedAtText'], ['流程名称', 'flowName'], ['顺序', 'seq'], ['文件名', 'fileName'], ['类型', 'kindLabel'],
      ['大小（字节）', 'byteSize'], ['sheet 数', 'sheetCount'], ['行数', 'rowCount'], ['输出位置', 'outputDir']]
  });
  const SECTION_LABELS = Object.freeze({ runs: '执行记录', inputs: '输入文件', outputs: '输出文件' });

  function exportFileName(query) {
    const { section } = loadRecords({ ...query, date: '', search: '' });
    return `表格文件数据处理_${SECTION_LABELS[section]}_${runStamp(now())}.xlsx`;
  }

  async function exportRecords(query, savePath) {
    try {
      const { section, rows } = loadRecords(query);
      if (rows.length === 0) return { status: 'error', message: '当前没有可导出的记录' };
      const columns = EXPORT_COLUMNS[section];
      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet(SECTION_LABELS[section]);
      worksheet.addRow(columns.map(([title]) => title));
      // 文本按 Excel 的写法编码：文件名、流程名里形如「_x0041_」的字面量否则会被读成另一个字。
      const exportValue = (value) => {
        if (value == null) return '';
        return typeof value === 'string' ? encodeExcelStXstring(assertExcelCellTextLength(value)) : value;
      };
      for (const row of rows) worksheet.addRow(columns.map(([, field]) => exportValue(row[field])));
      // 用户在保存框里已确认过覆盖；等到文件句柄关闭再报成功。
      await writeWorkbookFile(workbook, savePath, { overwrite: true });
      safeLog('info', '表格文件数据处理：导出记录', { section, count: rows.length });
      return { status: 'success', message: `已导出 ${rows.length} 条${SECTION_LABELS[section]}：${savePath}`, filePath: savePath };
    } catch (error) {
      return failure(error);
    }
  }

  return Object.freeze({
    state,
    getFlow,
    saveFlow,
    deleteFlow,
    readSampleHeaders,
    importFiles,
    checkRunnable,
    takePendingRun,
    run,
    cancel,
    listRecords,
    getRun,
    deleteRuns,
    exportFileName,
    exportRecords
  });
}

module.exports = { MAX_INPUT_FILES, createTableFileProcessingService, summarizeRun };
