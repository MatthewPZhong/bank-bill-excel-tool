'use strict';

// 运行中的总进度、速度与预计剩余时间。把读完全部输入算作 1 份工作，写完后的回读核对按 VERIFY_WORK 份算，再按到目前为止的平均快慢推算。

// 输出 xlsx 时，回读核对的耗时约为读取与写出的 0.35～0.66 倍（只拆分时较少，同时输出合并文件时较多）；csv 不回读。
const VERIFY_WORK = 0.5;
// 开头几秒的快慢不作准，先不估。
const MIN_SAMPLE_MS = 5000;

function createProgressMeter({ verifiesOutput, now = Date.now }) {
  const totalWork = verifiesOutput ? 1 + VERIFY_WORK : 1;
  let first = null;
  let done = 0;
  /**
   * rowCount：已处理的行数；readShare：输入已读的比例；verifiedShare：输出已核对的比例（0～1）。
   * 返回总进度 share（0～1，只增不减），估得出来时还有每秒行数 rowsPerSecond 与剩余毫秒数 remainingMs。
   *   快慢从处理到第一批数据算起，不含打开文件、载入共享字符串。
   */
  return function measure({ rowCount, readShare, verifiedShare }) {
    done = Math.max(done, readShare + verifiedShare * (totalWork - 1));
    const share = done / totalWork;
    if (rowCount === 0) return { share };
    const at = now();
    first ||= { at, rowCount, done };
    const elapsedMs = at - first.at;
    if (elapsedMs < MIN_SAMPLE_MS || done <= first.done) return { share };
    return {
      share,
      rowsPerSecond: Math.round((rowCount - first.rowCount) * 1000 / elapsedMs),
      remainingMs: Math.max(0, Math.round((totalWork - done) * elapsedMs / (done - first.done)))
    };
  };
}

module.exports = { createProgressMeter };
