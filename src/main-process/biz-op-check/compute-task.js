'use strict';

// 业务OP校验·运行（在后台线程运行）：按 BU 逐个处理，把起始 OP、终止 OP 与区间内各日的流水汇总按业务键归并，
// 每个键算一行写进结果文件。内存只与单个键的行数有关。
const { mergeKeys, computeKey, compareUtf8 } = require('../../backend/biz-op-check/compute');
const { REASONS } = require('../../backend/biz-op-check/definitions');
const { DDL, READ_SQL, RESULT_COLUMNS, createFile, openReadonly, writeMeta, assertMeta, fsyncFile } = require('../../backend/biz-op-check/files');

const COMMIT_EVERY = 50000;

// inputs：[{ role: 'start' | 'end' | 'flows', kind: 'OP' | 'FLOW', date, buKey, path }]
function runCompute({ startDate, endDate, inputs, resultPath }, { checkCancel, progress = () => {} }) {
  const byBu = new Map();
  for (const input of inputs) {
    if (!byBu.has(input.buKey)) byBu.set(input.buKey, []);
    byBu.get(input.buKey).push(input);
  }
  const bus = [...byBu.keys()].sort(compareUtf8);
  const out = createFile(resultPath);
  const reasonCounts = REASONS.map(() => 0);
  let seq = 0;
  let diffRows = 0;
  try {
    out.exec(`${DDL.meta('main')}; ${DDL.result('main')}`);
    writeMeta(out, 'main', { startDate, endDate });
    const insert = out.prepare(`INSERT INTO result_rows (seq, is_diff, reasons, ${RESULT_COLUMNS.join(', ')})
      VALUES (?, ?, ?, ${RESULT_COLUMNS.map(() => '?').join(', ')})`);
    out.exec('BEGIN');
    for (const [buIndex, bu] of bus.entries()) {
      checkCancel();
      const handles = [];
      try {
        const sources = byBu.get(bu).map((input) => {
          const db = openReadonly(input.path);
          handles.push(db);
          assertMeta(db, { kind: input.kind, date: input.date, bu });
          return { role: input.role, rows: db.prepare(READ_SQL[input.kind]).iterate() };
        });
        for (const group of mergeKeys(sources)) {
          const { values, reasonBits } = computeKey(group, { startDate, endDate });
          seq += 1;
          insert.run(seq, reasonBits ? 1 : 0, reasonBits, ...values);
          if (reasonBits) {
            diffRows += 1;
            for (let index = 0; index < reasonCounts.length; index += 1) if (reasonBits & (1 << index)) reasonCounts[index] += 1;
          }
          if (seq % 1024 === 0) checkCancel();
          if (seq % COMMIT_EVERY === 0) { out.exec('COMMIT; BEGIN'); progress({ phase: 'computing', rows: seq, bu: buIndex + 1, buCount: bus.length }); }
        }
      } finally {
        for (const db of handles) db.close();
      }
    }
    out.exec('COMMIT');
    out.exec('CREATE INDEX result_rows_diff ON result_rows (is_diff, seq)');
  } catch (error) {
    try { out.exec('ROLLBACK'); } catch (_error) { /* 已提交或未开始 */ }
    throw error;
  } finally {
    out.close();
  }
  fsyncFile(resultPath);
  return { buCount: bus.length, fullRows: seq, diffRows,
    reasonCounts: Object.fromEntries(REASONS.map(([code], index) => [code, reasonCounts[index]])) };
}

module.exports = { runCompute };
