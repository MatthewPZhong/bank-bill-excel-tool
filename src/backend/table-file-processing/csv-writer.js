'use strict';

// v3.2.33：csv 流式写出——带 BOM 的 UTF-8、CRLF 换行、单文件不分片。
//   emitRow 同步，把文本攒成块再交给文件流；pendingOutputBytes / waitOutputBelow 与 xlsx 写出器同名，
//   调用方用同一个批边界钩子让读取等落盘追上。

const fs = require('node:fs');
const path = require('node:path');

const BOM = '\ufeff';
const CHUNK_CHARS = 64 * 1024;
const NEEDS_QUOTE = /[",\r\n]|^\s|\s$/;

function escapeCsvField(value) {
  const text = value == null ? '' : String(value);
  return NEEDS_QUOTE.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// 一行的文字，含行尾换行。
function formatCsvLine(values) {
  let line = '';
  for (let index = 0; index < values.length; index += 1) {
    if (index > 0) line += ',';
    line += escapeCsvField(values[index]);
  }
  return `${line}\r\n`;
}

// onWriteFailure(error)：写盘失败时马上通知一次；之后各操作照样抛出这个错误。
function createCsvWriter({ savePath, headers, onWriteFailure = () => {} }) {
  if (!savePath) throw new Error('未提供 csv 输出路径');
  if (!Array.isArray(headers) || headers.length === 0) throw new Error('未提供 csv 表头');
  fs.mkdirSync(path.dirname(savePath), { recursive: true });
  const stream = fs.createWriteStream(savePath, { flags: 'wx', highWaterMark: 1024 * 1024 });
  let failed = null;
  // 文件确实由本写出器建出来之后才算「自己的」：打开失败（如同名文件已存在）时，中止不删别人的文件。
  let created = false;
  stream.once('open', () => { created = true; });
  let state = 'open';
  let buffered = BOM;
  let dataRowCount = 0;
  let byteSize = 0;
  const waiters = new Set();
  const settle = () => {
    for (const waiter of waiters) {
      if (failed || stream.writableLength <= waiter.limit) { waiters.delete(waiter); waiter.resolve(); }
    }
  };
  // 写盘失败时先回调，文件流关闭之后才发出 'error'；中间这段时间也不能当成已经写好。
  const onWritten = (error) => {
    if (error && !failed) { failed = error; onWriteFailure(error); }
    settle();
  };
  stream.on('error', onWritten);
  stream.on('drain', settle);

  function flush() {
    if (!buffered) return;
    const chunk = Buffer.from(buffered, 'utf8');
    buffered = '';
    byteSize += chunk.length;
    stream.write(chunk, onWritten);
  }
  function writeLine(values) {
    buffered += formatCsvLine(values);
    if (buffered.length >= CHUNK_CHARS) flush();
  }
  function assertWritable() {
    if (failed) throw failed;
    if (state !== 'open') throw new Error(`csv 输出已结束：${savePath}`);
  }
  writeLine(headers);

  return {
    // values：与表头等长的文本数组。
    emitRow(values) {
      assertWritable();
      writeLine(values);
      dataRowCount += 1;
    },
    // 别的线程已经排好的 rowCount 行（formatCsvLine 的结果首尾相接，UTF-8 字节）。
    emitBlock(bytes, rowCount) {
      assertWritable();
      flush();
      byteSize += bytes.length;
      stream.write(bytes, onWritten);
      dataRowCount += rowCount;
    },
    get dataRowCount() { return dataRowCount; },
    get pendingOutputBytes() { return stream.writableLength; },
    // 写盘失败时抛出该错误。
    async waitOutputBelow(limit) {
      flush();
      if (!failed && stream.writableLength > limit) await new Promise((resolve) => { waiters.add({ limit, resolve }); });
      if (failed) throw failed;
    },
    async commit() {
      if (state !== 'open') throw new Error(`csv 输出已结束：${savePath}`);
      state = 'committing';
      flush();
      // 等到文件句柄关闭：关闭阶段才报出的错误（磁盘、网络盘）也算写出失败。
      await new Promise((resolve) => {
        if (stream.closed) resolve();
        else { stream.once('close', resolve); stream.end(); }
      });
      if (failed) throw failed;
      const stat = await fs.promises.stat(savePath);
      if (stat.size !== byteSize) {
        throw new Error(`csv 写出后的文件大小与已写内容不一致：${path.basename(savePath)}`);
      }
      state = 'committed';
      return { filePath: savePath, dataRowCount, sheetCount: 1, byteSize };
    },
    async abort() {
      if (state === 'aborted') return;
      const wasCommitted = state === 'committed';
      state = 'aborted';
      // 等句柄真的关上再删：写盘失败之后，文件流先算作已销毁，过一会儿才关上，Windows 上还开着的文件删不掉。
      if (!wasCommitted && !stream.closed) {
        await new Promise((resolve) => { stream.once('close', resolve); stream.destroy(); });
      }
      if (created) await fs.promises.rm(savePath, { force: true });
    }
  };
}

module.exports = { createCsvWriter, escapeCsvField, formatCsvLine };
