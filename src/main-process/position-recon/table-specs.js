'use strict';

// 平盘订单销账处理的三张系统导出表：导入说明与落盘方式（读取与逐格校验见 import-task.js）。
//
// 一份说明（spec）：
//   label                        名称
//   headers                      内置表头，读进来的行一律按它的列序
//   amountHeaders / dateHeaders  查重时按数值 / 时刻比的列（见 cells.js sameDataValue）
//   allowEmpty                   可以只有表头
//   layouts(payload)             除内置表头以外还接受的表头 [{ headers, sourceIndex, problem }]：sourceIndex[i] 是内置第 i 列取文件第几列
//                                （-1 为空），problem 不为空时认得但不能导入
//   createSink(context)          落盘方式。context：{ stagingDir, fileNames, checkCancel, errors, payload }
// 落盘方式（sink）：
//   check(stored)   这一行的检索列等 { record, problem }；problem 不为空时这一行不合格
//   add(row)        存一行 { seq, fileIndex, stored, text, sameData, record, failed }。failed：已经有不合格的行，这份文件不会被采用，
//                   只需记下还要查重的键
//   verify()        全部读完之后的检查（查重），不合格的加进 errors
//   finish(files)   建检索表、写 meta、提交。返回交给服务的结果（fileName 为数据文件名；没有数据文件的表给 data）
//   close()         关库
const { createHash } = require('node:crypto');
const {
  INPUT_KINDS, INPUT_LABELS, INPUT_HEADERS, AMOUNT_HEADERS, DATE_HEADERS, W, S, RESULT_UNPROCESSED
} = require('../../backend/position-recon/definitions');
const { textOf } = require('../../backend/position-recon/cells');
const { DDL, writeMeta } = require('../../backend/position-recon/files');
const { openTableFile, reportDuplicateKeys } = require('./table-file');

const INSERT_ROW = 'INSERT INTO rows (seq, k1, k2, k3, flag, cells) VALUES (?, ?, ?, ?, ?, ?)';

// 账单修复表：只存单元格，没有检索键。
function createRepairSink({ stagingDir }) {
  const file = openTableFile({ stagingDir, ddl: `${DDL.meta}; ${DDL.inputRows}` });
  const insert = file.db.prepare(INSERT_ROW);
  return {
    check: () => ({ record: null, problem: '' }),
    add({ seq, text, failed }) { if (!failed) insert.run(seq, null, null, null, null, text); file.tick(); },
    verify() {},
    finish(files) {
      writeMeta(file.db, { kind: INPUT_KINDS.REPAIR, files: JSON.stringify(files) });
      file.commit();
      return { fileName: file.fileName, channelCount: 0, repeatedRows: 0 };
    },
    close: file.close
  };
}

// 差错中心全量表：检索键为（换汇渠道，订单号），另记业务主键（不得为空或重复，调整时按它认行）与是否待销账。
function createSourceSink({ stagingDir, fileNames, errors, checkCancel }) {
  const file = openTableFile({ stagingDir, ddl: `${DDL.meta}; ${DDL.inputRows}` });
  const insert = file.db.prepare(INSERT_ROW);
  const channels = new Set();
  return {
    check(stored) {
      const record = { channel: textOf(stored[W.channel]), orderNo: textOf(stored[W.orderNo]), bizKey: textOf(stored[W.bizKey]) || null,
        flag: textOf(stored[W.result]) === RESULT_UNPROCESSED ? 1 : 0 };
      return { record, problem: record.bizKey ? '' : '业务主键不能为空' };
    },
    // 已经有不合格的行时仍记下业务主键，好把重复的一并查出来。
    add({ seq, text, record, failed }) {
      if (failed) { if (record.bizKey) insert.run(seq, null, null, record.bizKey, null, ''); } else {
        if (record.channel) channels.add(record.channel);
        insert.run(seq, record.channel, record.orderNo, record.bizKey, record.flag, text);
      }
      file.tick();
    },
    verify() {
      reportDuplicateKeys(file.db.prepare('SELECT k3 AS key, seq FROM rows WHERE k3 IS NOT NULL ORDER BY k3, seq').iterate(),
        { name: '业务主键', fileNames, errors, checkCancel });
    },
    finish(files) {
      writeMeta(file.db, { kind: INPUT_KINDS.SOURCE, files: JSON.stringify(files) });
      file.commit();
      return { fileName: file.fileName, channelCount: channels.size, repeatedRows: 0 };
    },
    close: file.close
  };
}

// 平盘交易对账单：检索键为（换汇渠道，业务订单号）；另生成 orders——每个业务订单号最前一行的备注、扩展信息与行数。
// 没有可查重的键：不止一个文件时记下每行的摘要，好说明有多少行在不止一个文件里出现（两份导出的时间范围重叠）。
function createStatementSink({ stagingDir, fileNames, checkCancel }) {
  const file = openTableFile({ stagingDir, ddl: `${DDL.meta}; ${DDL.inputRows}; ${DDL.inputOrders}`,
    scratchDdl: 'CREATE TABLE scratch.refs (order_no TEXT, seq INTEGER, remark TEXT, extension TEXT); CREATE TABLE scratch.row_hashes (hash BLOB, file INTEGER)' });
  const insert = file.db.prepare(INSERT_ROW);
  const insertRef = file.db.prepare('INSERT INTO scratch.refs (order_no, seq, remark, extension) VALUES (?, ?, ?, ?)');
  const insertHash = fileNames.length > 1 ? file.db.prepare('INSERT INTO scratch.row_hashes (hash, file) VALUES (?, ?)') : null;
  const channels = new Set();
  return {
    check: (stored) => ({ record: { channel: textOf(stored[S.channel]), orderNo: textOf(stored[S.orderNo]) }, problem: '' }),
    add({ seq, fileIndex, stored, text, sameData, record, failed }) {
      if (!failed) {
        if (record.channel) channels.add(record.channel);
        insert.run(seq, record.channel, record.orderNo, null, null, text);
        if (insertHash) insertHash.run(createHash('sha256').update(sameData).digest().subarray(0, 12), fileIndex);
        if (record.orderNo) insertRef.run(record.orderNo, seq, textOf(stored[S.remark]), textOf(stored[S.extension]));
      }
      file.tick();
    },
    verify() {},
    // repeatedRows：在不止一个文件中出现的数据行有几种（只说明、不拦截：无法断定是重复导出还是本来就有两行一样的）。
    finish(files) {
      let repeatedRows = 0;
      if (insertHash) {
        checkCancel();
        repeatedRows = file.db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM scratch.row_hashes GROUP BY hash HAVING MIN(file) <> MAX(file))`).get().n;
      }
      checkCancel();
      // 同一业务订单号取表内最前一行（MIN(seq) 所在行）的备注、扩展信息，并记行数。
      file.db.exec(`INSERT INTO orders (order_no, remark, extension, n)
        SELECT order_no, remark, extension, n FROM (SELECT order_no, MIN(seq) AS first, remark, extension, COUNT(*) AS n FROM scratch.refs GROUP BY order_no)
        ORDER BY order_no`);
      writeMeta(file.db, { kind: INPUT_KINDS.STATEMENT, files: JSON.stringify(files) });
      file.commit();
      return { fileName: file.fileName, channelCount: channels.size, repeatedRows };
    },
    close: file.close
  };
}

const spec = (kind, createSink, extra = {}) => Object.freeze({ label: INPUT_LABELS[kind], headers: INPUT_HEADERS[kind], amountHeaders: AMOUNT_HEADERS,
  dateHeaders: DATE_HEADERS, createSink, ...extra });
const WRITEOFF_TABLES = Object.freeze({
  // 账单修复表可以只有表头：当期没有要修复的账单是正常情况，本阶段也只校验与保存（spec I7）。
  [INPUT_KINDS.REPAIR]: spec(INPUT_KINDS.REPAIR, createRepairSink, { allowEmpty: true }),
  [INPUT_KINDS.STATEMENT]: spec(INPUT_KINDS.STATEMENT, createStatementSink),
  [INPUT_KINDS.SOURCE]: spec(INPUT_KINDS.SOURCE, createSourceSink)
});

module.exports = { WRITEOFF_TABLES };
