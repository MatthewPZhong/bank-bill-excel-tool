'use strict';

// 平盘对账·导入时一张表的落盘（在后台线程运行）：数据文件在 staging 里新建、边写边分批提交，中途不合格随 staging 一起删除。
// 每张表存成什么样见各自的说明（table-specs.js、fund-nature/table-specs.js）。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { locateSeq, attachScratch, createFile, fsyncFile } = require('../../backend/position-recon/files');

const COMMIT_EVERY = 20000;
const ERROR_LIMIT = 200;

// scratchDdl 不为空时另挂一个用完即删的中间库 scratch（排序、分组用）。open：打开数据文件的方式，默认新建。
function openTableFile({ stagingDir, ddl, scratchDdl = '', open = createFile }) {
  const fileName = `${randomUUID()}.sqlite`;
  const filePath = path.join(stagingDir, fileName);
  const scratchPath = scratchDdl ? path.join(stagingDir, `${randomUUID()}.scratch`) : null;
  const db = open(filePath);
  if (scratchPath) attachScratch(db, 'scratch', scratchPath);
  db.exec(`${[ddl, scratchDdl].filter(Boolean).join('; ')}; BEGIN`);
  let pending = 0;
  let done = false;
  return {
    db,
    fileName,
    // 写一行之后调用：每 COMMIT_EVERY 行提交一次。
    tick() { if (++pending >= COMMIT_EVERY) { db.exec('COMMIT; BEGIN'); pending = 0; } },
    commit() { db.exec('COMMIT'); done = true; },
    close() {
      try { if (scratchPath) { try { db.exec('DETACH DATABASE scratch'); } catch (_error) { /* 事务未结束时关库即可 */ } } } finally { db.close(); }
      if (scratchPath) fs.rmSync(scratchPath, { force: true });
      if (done) fsyncFile(filePath);
    }
  };
}

// 一列的值不得重复：按值排好序后比相邻两行，不把全部值放进内存（一张表可以有上千万行）。说明里指向同一个值最靠前的那一行。
//   rows：按（key，seq）排好序的 { key, seq }；name：这一列的名称。
function reportDuplicateKeys(rows, { name, fileNames, errors, checkCancel }) {
  const found = [];
  let total = 0;
  let previous = null;
  let first = 0;
  let scanned = 0;
  for (const row of rows) {
    if (++scanned % 8192 === 0) checkCancel();
    if (row.key !== previous) { previous = row.key; first = row.seq; continue; }
    total += 1;
    found.push({ seq: row.seq, first, key: row.key });
    if (found.length >= ERROR_LIMIT * 2) { found.sort((left, right) => left.seq - right.seq); found.length = ERROR_LIMIT; }
  }
  if (!total) return;
  found.sort((left, right) => left.seq - right.seq);
  errors.merge(total, found.slice(0, ERROR_LIMIT).map((item) => {
    const at = locateSeq(item.seq);
    const origin = locateSeq(item.first);
    return { fileIndex: at.fileIndex, row: at.row,
      message: `${name}「${item.key}」与${fileNames.length > 1 ? `「${fileNames[origin.fileIndex]}」` : ''}第 ${origin.row} 行重复` };
  }));
}

module.exports = { ERROR_LIMIT, openTableFile, reportDuplicateKeys };
