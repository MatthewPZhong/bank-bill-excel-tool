// v3.0.9 子任务 T4：工具箱「按字段值拆分」大文件隔离 worker —— 主侧 dispatch。
//
// 职责（TechDoc v3.0.9 §六 T4 + §四 4.3 + §七接缝契约）：
//   把「new Worker(large-split-worker) + jobId + run/cancel ↔ progress/log/done/error 协议
//   + deserializeError 还原 + terminate + .on('exit') 兜底」抽成一个 Promise 接口，供
//   main.js 的 toolbox:split:read / toolbox:split:export 大通道调用。范式照搬
//   big-table-import-dispatch.js:34-127（new Worker / resourceLimits / jobId / terminate /
//   deserializeError / exit 兜底）。
//
// 与 big-table-import-dispatch 的差异：
//   - worker 入口换成 toolbox 大文件拆分 worker（large-split-worker.js）。
//   - payload 扁平化为 { op, filePath, field?, values?, savePath?, groups? }（拆分作业无 dbPath / 契约模块）。
//   - resourceLimits 固定 maxOldGenerationSizeMb=4096（与 pending dispatch 同口径，TechDoc §8.3 / R-5）。
//   - 返回 dispatch 的 result：scanFields / 单文件过滤 / 多文件过滤各自的结果对象。
//
// 约束：纯 Node，不访问 Electron API；只 require worker_threads + serialize-error（通用工具）。

'use strict';
const { memoryCarrierAdmission } = require('./memory-activity');

const { Worker } = require('node:worker_threads');
const { validateExecutionMemoryConfig } = require('./background-execution/execution-memory-config');

// 工具箱大文件拆分薄 worker 入口（new Worker 拉起 → 内部跑三种拆分作业）。
//   解析方式与 big-table-import-dispatch.js 一致（require.resolve 相对本文件定位 backend 下 worker entry）。
const DEFAULT_WORKER_ENTRY = require.resolve('../backend/toolbox-xlsx-stream/large-split-worker');

// 当前生效的 worker 脚本路径（默认 = 生产 worker entry）。
//   单测可通过 __test_only_set_worker_script__ 注入桩 worker（照搬 run-check-multiworker 的测试注入范式），
//   验证 done→resolve / error→reject(还原) / exit 非零→reject 兜底 / jobId 过滤，而不必跑真 backend。
let workerScriptPath = DEFAULT_WORKER_ENTRY;

// worker 堆上限（TechDoc §8.3 / R-5）：sharedStrings 全量 + 写批缓冲需显式放大 V8 老生代堆上限。
const WORKER_MAX_OLD_GEN_MB = 4096;

// V8 强杀（堆到达 resourceLimits）时 Node 只给英文 ERR_WORKER_OUT_OF_MEMORY；Worker 内监控来不及
//   停下时在此归一为与 ToolboxWorkerMemoryLimitError 相同的中文提示。保留原 code 与 cause 供定位。
function explainWorkerError(err, resourceLimits, op) {
  if (!err || err.code !== 'ERR_WORKER_OUT_OF_MEMORY') return err;
  const limitMb = resourceLimits && resourceLimits.maxOldGenerationSizeMb;
  const explained = new Error('文件数据量过大，超出处理能力', { cause: err });
  explained.code = err.code;
  explained.detailLines = [
    `处理过程中超出后台任务${limitMb ? `约 ${limitMb} MB 的` : '的'}内存上限，任务已停止，源文件未被修改。`,
    op === 'mergeFiles' ? '请减少一次合并的文件数，或拆分文件后分批重试。' : '请拆分文件后分批重试。'
  ];
  return explained;
}

// dispatch 一次工具箱 worker 作业（scanFields / exportFilter / exportMultiFilters / mergeFiles 通用）。
//   名称沿用「大文件拆分」：v3.2.26 起普通文件的拆分导出与合并表格（mergeFiles）也经此派发。
//   入参（对象）：
//     op           string                            作业类型（worker 内分派到对应 T3 纯逻辑）
//     filePath     string                           源 .xlsx 绝对路径
//     field        string?                          exportFilter 的拆分字段（scanFields 不需要）
//     values       string[]?                        exportFilter 的选中值集合
//     savePath     string?                          exportFilter 的输出临时 .xlsx 路径
//     groups       Object[]?                        exportMultiFilters 的 1-8 个输出分组
//     filePaths    string[]?                        mergeFiles 的输入文件（按合并顺序）
//     sheetBaseName string?                         mergeFiles 的输出 sheet 基名
//     onProgress   ((payload) => void)?             进度回调（v1 无 UI，最终接 activity log；OPEN-3）
//     onLog        ((entry) => void)?               日志条目透传（调用方决定落库 domain）
//   返回：{ promise, closed, cancel }
//     promise  Promise<result>   保留业务结果；真实 exit 后才结算，避免调用方提前释放资源。
//     closed   Promise<object>   仅真实 exit／未创建载体时结算，独立于业务成功或失败。
//     cancel   () => void        v1 无前端触发，仅保留进程退出兜底能力（postMessage cancel + 兜底 terminate）
//
//   错误：worker postMessage 'error' → deserializeError 还原 → reject；未 settled 的非零 exit → reject（兜底）。
//   清理：done / error / exit 任一 settle 后 postMessage close + terminate worker（不泄漏 worker）。
function dispatchLargeSplit({
  op,
  filePath,
  field,
  values,
  savePath,
  groups,
  filePaths,
  sheetBaseName,
  privateDirectory,
  maxValues,
  maxValueBytes,
  executionMemoryConfig,
  sourceSnapshot,
  inputKind,
  batchContext,
  onProgress,
  onLog,
  // 作业成功时收到 worker 回传的资源统计（内存峰值、堆上限、耗时）；回调抛错不影响结果。
  onStats
}) {
  let worker = null;
  let settled = false;
  let jobId = null;
  let resolveClosed;
  let cancelTimer = null;
  let cancelAfterDeadline = null;
  // 创建后立即记下堆上限：Worker 退出后 worker.resourceLimits 为空对象，OOM 提示无法事后读取。
  let resourceLimits = null;
  const closed = new Promise(function captureClosed(resolve) { resolveClosed = resolve; });

  const promise = new Promise((resolve, reject) => {
    try {
      const config = executionMemoryConfig ? validateExecutionMemoryConfig(executionMemoryConfig) : null;
      worker = memoryCarrierAdmission(executionMemoryConfig).observe(new Worker(workerScriptPath, {
        resourceLimits: config ? config.workerLimits : (['scanMetadata', 'scanValues'].includes(op)
          ? { maxOldGenerationSizeMb: 640, maxYoungGenerationSizeMb: 32 }
          : { maxOldGenerationSizeMb: WORKER_MAX_OLD_GEN_MB })
      }));
      resourceLimits = worker.resourceLimits;
    } catch (spawnErr) {
      settled = true;
      resolveClosed(Object.freeze({ spawned: false, exitCode: null }));
      reject(spawnErr);
      return;
    }

    jobId = `tbx-split-${Date.now()}-${Math.floor(Math.random() * 1e6).toString(36)}`;

    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      if (cancelTimer) clearTimeout(cancelTimer);
      try { worker.postMessage({ type: 'close' }); } catch (_e) { /* swallow */ }
      try { Promise.resolve(worker.terminate()).catch(() => {}); } catch (_e) { /* exit 仍是关闭事实 */ }
      closed.then(() => fn(arg));
    };
    cancelAfterDeadline = () => finish(reject, Object.assign(new Error('拆分读取已取消'), { code: 'ADMISSION_CANCELLED' }));

    const forwardLog = (entry) => {
      if (typeof onLog !== 'function' || !entry) return;
      try { onLog(entry); } catch (_e) { /* swallow */ }
    };

    worker.on('message', (msg) => {
      if (settled) return;
      if (!msg || typeof msg !== 'object') return;
      // log 消息（带 jobId）也透传；jobId 不匹配的非 log 消息忽略（照搬 big-table-import-dispatch.js:81）。
      if (msg.jobId !== jobId) {
        if (msg.type === 'log' && msg.entry) forwardLog(msg.entry);
        return;
      }
      if (msg.type === 'progress') {
        if (typeof onProgress === 'function') {
          try { onProgress(msg.payload || {}); } catch (_e) { /* swallow */ }
        }
        return;
      }
      if (msg.type === 'log' && msg.entry) {
        forwardLog(msg.entry);
        return;
      }
      if (msg.type === 'done') {
        if (typeof onStats === 'function' && msg.stats && typeof msg.stats === 'object') {
          try { onStats(msg.stats); } catch (_e) { /* swallow */ }
        }
        finish(resolve, msg.result);
        return;
      }
      if (msg.type === 'error') {
        const { deserializeError } = require('./serialize-error');
        finish(reject, deserializeError(msg.error));
        return;
      }
    });

    worker.on('error', (err) => finish(reject, explainWorkerError(err, resourceLimits, op)));
    worker.on('exit', (code) => {
      resolveClosed(Object.freeze({ spawned: true, exitCode: code }));
      if (cancelTimer) clearTimeout(cancelTimer);
      if (settled) return;
      // 未 settled 的非零退出 → 失败（settle 后的 terminate 退出忽略）。
      settled = true;
      // workerExitCode 供失败日志使用（日志不写文案）。
      reject(Object.assign(new Error(`工具箱${op === 'mergeFiles' ? '合并' : '大文件拆分'} worker 异常退出（code=${code}）`),
        { workerExitCode: code }));
    });

    try {
      worker.postMessage({
        type: 'run',
        jobId,
        op,
        filePath,
        field,
        values,
        savePath,
        groups,
        filePaths,
        sheetBaseName,
        privateDirectory,
        maxValues,
        maxValueBytes,
        executionMemoryConfig,
        sourceSnapshot,
        inputKind,
        batchContext
      });
    } catch (error) {
      finish(reject, error);
    }
  });

  // cancel 能力（v1 无前端触发；保留作进程退出兜底）：发 cancel message（worker 置 cancelToken）。
  //   若 worker 已起且未 settle，发 cancel 让 worker 内 T1 reader 早退；不强杀（让 worker 走 error/done 正常 settle）。
  const cancel = () => {
    if (!worker || settled || !jobId) return;
    try { worker.postMessage({ type: 'cancel', jobId }); } catch (_e) { /* swallow */ }
    if (!cancelTimer) {
      cancelTimer = setTimeout(() => cancelAfterDeadline(), 2000);
      cancelTimer.unref();
    }
  };

  return { promise, closed, cancel };
}

// 单测注入桩 worker 脚本（传 null 还原默认生产 worker entry）。
function __test_only_set_worker_script__(scriptPath) {
  workerScriptPath = scriptPath || DEFAULT_WORKER_ENTRY;
}

function createToolboxLargeSplitMatureBinding(options = {}) {
  const dispatch = options.dispatch || dispatchLargeSplit;
  return Object.freeze({
    dispatch(request = {}) {
      return dispatch({
        ...(request.input || {}),
        onProgress: request.onProgress
      });
    }
  });
}

module.exports = {
  createToolboxLargeSplitMatureBinding,
  dispatchLargeSplit,
  DEFAULT_WORKER_ENTRY,
  WORKER_MAX_OLD_GEN_MB,
  __test_only_set_worker_script__
};
