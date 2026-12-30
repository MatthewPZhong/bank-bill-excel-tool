'use strict';

// 让 ExcelJS 4.4.0 的流式工作簿写进分段 ZIP（backend/xlsx/segmented-zip-writer.js）：表头、列宽、样式与固定条目照旧由 ExcelJS 生成，
//   工作表里的一段行可以先占位，之后再填入别的线程生成并压缩好的内容。
//   依赖的私有字段（zip、stream、promise、_openStream）与 toolbox-output-writer.js 一样以 ExcelJS 4.4.0 为准，版本由写出器核对。

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { PassThrough } = require('node:stream');
const { SegmentedZipWriter } = require('../backend/xlsx/segmented-zip-writer');

// 工作表写出时用到的流接口；内容立即交给 ZIP 条目，不另外缓存。
class SegmentedEntryStream extends EventEmitter {
  constructor(entry) {
    super();
    this.entry = entry;
  }

  // ExcelJS 给的可能是文字、Buffer，或会被反复使用的 StringBuf（toBuffer 给出一份拷贝）。
  write(content) {
    this.entry.write(typeof content === 'string' || Buffer.isBuffer(content) ? content : content.toBuffer());
    return true;
  }

  // 占一段位置，内容之后再填（见 SegmentedZipWriter）。
  reserve() { return this.entry.reserve(); }

  pause() { return this; }

  end() {
    this.entry.end();
    this.emit('zipped');
  }
}

/**
 * 返回 { writer, flow }：writer 用法同 ExcelJS 的 WorkbookWriter；flow 的接口同 installBoundedWorkbookStreams。
 */
function createSegmentedWorkbookWriter(WorkbookWriter, { filename, onWriteFailure, ...options }) {
  // ExcelJS 在构造时就建好自己的压缩包、放进两个固定条目。让它写到一个没有人用的流里再整个作废，不去碰真正的输出文件。
  const writer = new WorkbookWriter({ ...options, stream: new PassThrough() });
  writer.zip.abort();
  const stream = fs.createWriteStream(filename);
  const zip = new SegmentedZipWriter({ stream, onFailure: onWriteFailure });
  writer.stream = stream;
  writer.zip = zip;
  writer._openStream = (entryPath) => new SegmentedEntryStream(zip.openEntry(entryPath));
  writer.promise = Promise.all([writer.addThemes(), writer.addOfficeRels()]);
  return {
    writer,
    flow: Object.freeze({
      // 写盘失败的原因，没有失败时为 null。
      get failure() { return zip.failure; },
      drain: () => zip.waitBelow(0),
      waitBelow: (limitBytes) => zip.waitBelow(limitBytes),
      snapshot: () => ({ pendingBytes: zip.pendingBytes, heldBytes: zip.heldBytes }),
      abort: () => zip.abort()
    })
  };
}

module.exports = { createSegmentedWorkbookWriter };
