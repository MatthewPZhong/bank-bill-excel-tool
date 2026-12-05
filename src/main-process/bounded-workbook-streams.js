'use strict';

const { PassThrough } = require('node:stream');

// ExcelJS 4.4 的默认 StreamBuf 不等待下游 callback。只替换本 writer 的 worksheet
// stream，保持 OOXML 生成与 ZIP 完全不变；调用方每行等待 drain 才能取得有界保证。
// rejectOverBudget=false 时超过预算不抛错、只计量：供同步逐行写入的调用方在批边界用 waitBelow 等待回落
//   （同步批内无法等待，按预算拒绝会把正常的大批次判成失败）。
// coalesceChars>0 时把连续的文本写入攒到这个长度再交给下游：ExcelJS 每行写一次，逐行转交会让压缩线程
//   每行往返一次（实测 86 万行的导出因此慢约四成）。攒着的文本不计入 pendingBytes，量不超过 coalesceChars。
function installBoundedWorkbookStreams(writer, {
  maxInFlightBytes, maxSingleRecordBytes, highWaterMark = 64 * 1024, rejectOverBudget = true, coalesceChars = 0
}) {
  if (!Number.isSafeInteger(coalesceChars) || coalesceChars < 0) throw new TypeError('输出流合并长度无效');
  if (![maxInFlightBytes, maxSingleRecordBytes, highWaterMark].every((value) => Number.isSafeInteger(value) && value > 0) ||
      maxSingleRecordBytes > maxInFlightBytes || typeof writer?._openStream !== 'function') {
    throw new TypeError('输出流预算或 ExcelJS 写入接口无效');
  }
  const pending = new Set();
  const streams = new Set();
  const flushers = new Set();
  let pendingBytes = 0;
  let peakPendingBytes = 0;
  let failed = null;
  let signalFailure;
  const failure = new Promise((resolve) => { signalFailure = resolve; });
  const waiters = new Set();
  const settleWaiters = () => {
    for (const waiter of waiters) {
      if (failed || pendingBytes <= waiter.limitBytes) { waiters.delete(waiter); waiter.resolve(); }
    }
  };
  const fail = (error) => { if (!failed) { failed = error; signalFailure(); settleWaiters(); } };
  writer.stream.on('error', fail);
  writer.zip.on('error', fail);
  writer._openStream = function openBoundedStream(entryPath) {
    const stream = new PassThrough({ highWaterMark });
    streams.add(stream);
    stream.on('error', fail);
    stream.once('finish', () => stream.emit('zipped'));
    stream.once('close', () => {
      streams.delete(stream);
      if (!stream.writableFinished || !stream.readableEnded) {
        fail(Object.assign(new Error('输出工作表流提前关闭'), { code: 'XLSX_STREAM_CLOSED' }));
      }
    });
    writer.zip.append(stream, { name: entryPath });
    const write = stream.write.bind(stream);
    let coalesced = '';
    const flushCoalesced = () => {
      if (!coalesced) return;
      const text = coalesced;
      coalesced = '';
      stream.write(Buffer.from(text, 'utf8'));
    };
    if (coalesceChars > 0) {
      flushers.add(flushCoalesced);
      stream.once('close', () => flushers.delete(flushCoalesced));
      const end = stream.end.bind(stream);
      stream.end = (...args) => { flushCoalesced(); return end(...args); };
    }
    stream.write = (value, encoding, callback) => {
      if (failed) throw failed;
      if (coalesceChars > 0) {
        // 只合并不带回调的 UTF-8 文本；其余写入先把攒着的文本交出去，保持字节顺序。
        if (typeof value === 'string' && callback === undefined && (encoding === undefined || encoding === 'utf8')) {
          coalesced += value;
          if (coalesced.length >= coalesceChars) flushCoalesced();
          return true;
        }
        flushCoalesced();
      }
      const chunk = typeof value === 'string' || Buffer.isBuffer(value) ? value : value.toBuffer();
      const bytes = typeof chunk === 'string' ? Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : 'utf8') : chunk.length;
      if (rejectOverBudget && (bytes > maxSingleRecordBytes || bytes > maxInFlightBytes - pendingBytes)) {
        throw Object.assign(new Error('输出单条记录或未写入数据超过获批预算'), { code: 'EXECUTION_OUTPUT_BUFFER_LIMIT' });
      }
      pendingBytes += bytes;
      peakPendingBytes = Math.max(peakPendingBytes, pendingBytes);
      let done;
      const completion = new Promise((resolve) => { done = resolve; });
      pending.add(completion);
      return write(chunk, typeof encoding === 'string' ? encoding : undefined, (error) => {
        pendingBytes -= bytes;
        pending.delete(completion);
        if (error) fail(error);
        done();
        if (waiters.size > 0) settleWaiters();
        const cb = typeof encoding === 'function' ? encoding : callback;
        if (typeof cb === 'function') cb(error);
      });
    };
    return stream;
  };
  return Object.freeze({
    async drain() {
      if (failed) throw failed;
      for (const flush of flushers) flush();
      await Promise.race([Promise.all([...pending]), failure]);
      if (failed) throw failed;
    },
    // 等到尚未被下游（压缩与落盘）取走的字节数不超过 limitBytes；下游出错时抛出该错误。
    async waitBelow(limitBytes) {
      if (failed) throw failed;
      if (pendingBytes > limitBytes) await new Promise((resolve) => { waiters.add({ limitBytes, resolve }); });
      if (failed) throw failed;
    },
    snapshot() { return { pendingBytes, peakPendingBytes, streamCount: streams.size }; },
    abort(error) {
      for (const stream of streams) stream.destroy(error);
    }
  });
}

module.exports = { installBoundedWorkbookStreams };
