'use strict';

const { PERFORMANCE_OPERATION } = require('../backend/vcc-financial-op/import-metrics');

// VCC 财务OP诊断事件 → 活动日志条目。
//   性能记录只写数量、耗时与内存；阶段名、动作名与错误码只接受标识符形态的短文本，不写文件名、路径与单元格内容。
const MIB = 1024 * 1024;
const ADMISSION_OPERATION = 'vcc-import-admission';

const ACTION_LABELS = Object.freeze({
  'inspect-plan': '预检',
  'inspect-file': '预检（单个文件）',
  'inspect-sheets': '预检（协助线程）',
  'revalidate-plan': '提交前复核',
  import: '正式导入'
});
const STAGE_LABELS = Object.freeze({
  hash: '文件校验',
  open: '打开与共享字符串',
  scan: '识别表头',
  corrections: '补录检查',
  read: '读取与暂存',
  index: '暂存建索引',
  dedupe: '去重与冲突判定',
  write: '写入正式表',
  commit: '提交',
  cleanup: '清理暂存',
  promote: '系统财务OP写入',
  checkpoint: '日志截断'
});
const ADMISSION_REASONS = Object.freeze({
  unqualified: '没有通过验收的内存档位，按原来的单线程方式运行',
  admitted: '已按可用内存选定档位',
  'wait-timeout': '等待其他后台任务或可用内存超时，按原来的单线程方式运行',
  'budget-unavailable': '本机内存总量不足以使用任何档位，按原来的单线程方式运行',
  'sample-unavailable': '读不到系统可用内存，按原来的单线程方式运行',
  'limit-exceeded': '所需内存超过档位额度，改用原来不限内存的单线程方式',
  'admission-failed': '内存准入不可用，按原来的单线程方式运行'
});

function token(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(value) ? value : '未知';
}

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function seconds(value) {
  return (number(value) / 1000).toFixed(1);
}

function megabytes(value) {
  return String(Math.round(number(value) / MIB));
}

function describePerformance(diagnostic) {
  const rows = number(diagnostic.rows);
  const totalMs = number(diagnostic.totalMs);
  const stages = Object.entries(diagnostic.stageMs || {})
    .map(([stage, value]) => `${Object.hasOwn(STAGE_LABELS, stage) ? STAGE_LABELS[stage] : token(stage)} ${seconds(value)} 秒`);
  const strings = diagnostic.sharedStrings || {};
  const action = Object.hasOwn(ACTION_LABELS, diagnostic.action) ? ACTION_LABELS[diagnostic.action] : token(diagnostic.action);
  return {
    level: 'info',
    message: `VCC 财务OP${action}性能记录${diagnostic.completed === false ? '（未完成）' : ''}`,
    details: [
      `数据量：文件 ${number(diagnostic.files)} 个，${megabytes(diagnostic.sourceBytes)} MB；工作表 ${number(diagnostic.sheets)} 张；${rows} 行`,
      `耗时：${seconds(totalMs)} 秒${totalMs > 0 && rows > 0 ? `，约 ${Math.round(rows / (totalMs / 1000))} 行/秒` : ''}`
        + `${number(diagnostic.threads) > 0 ? `，最多同时用 ${number(diagnostic.threads)} 个线程` : ''}`,
      ...(stages.length ? [`分阶段：${stages.join('；')}`] : []),
      `共享字符串：${number(strings.strings)} 条，写到临时文件的工作簿 ${number(strings.spilledWorkbooks)}/${number(strings.workbooks)} 个；`
        + `读盘 ${number(strings.diskReads)} 次，缓存命中 ${number(strings.cacheHits)} 次，未命中 ${number(strings.cacheMisses)} 次`,
      `内存峰值：单个线程 ${megabytes(diagnostic.peakIsolateBytes)} MB，整个进程 ${megabytes(diagnostic.peakRssBytes)} MB`
    ]
  };
}

function describeAdmission(diagnostic) {
  const action = Object.hasOwn(ACTION_LABELS, diagnostic.action) ? ACTION_LABELS[diagnostic.action] : token(diagnostic.action);
  return {
    level: 'info',
    message: `VCC 财务OP${action}内存档位`,
    details: [
      Object.hasOwn(ADMISSION_REASONS, diagnostic.reason) ? ADMISSION_REASONS[diagnostic.reason] : token(diagnostic.reason),
      ...(diagnostic.profileId ? [`档位：${token(diagnostic.profileId)}`] : []),
      `线程数：${number(diagnostic.threads)}；等待 ${seconds(diagnostic.waitedMs)} 秒；当时可用内存 ${megabytes(diagnostic.availableBytes)} MB`
    ]
  };
}

function describeVccDiagnostic(diagnostic) {
  const event = diagnostic && typeof diagnostic === 'object' ? diagnostic : {};
  if (event.operation === PERFORMANCE_OPERATION) return describePerformance(event);
  if (event.operation === ADMISSION_OPERATION) return describeAdmission(event);
  return {
    level: 'warning',
    message: 'VCC 财务OP后台收尾步骤未完成（不影响已完成的业务结果）',
    details: [`步骤：${token(event.operation)}`, `代码：${token(event.code)}`]
  };
}

module.exports = { ADMISSION_OPERATION, describeVccDiagnostic };
