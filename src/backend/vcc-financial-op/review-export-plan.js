'use strict';

const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { setImmediate: yieldMessages } = require('node:timers/promises');
const { projectReview } = require('../../shared/vcc-review-projection');
const { assertReviewFresh, reviewError } = require('./review-export-contract');

// v3.2.30 起待确认表只有确认页一张 Sheet，不再附差异涉及的原表明细：明细要重读存档原件并逐行核验、写出和回读，
// 千万行的月份半小时都导不完。需要明细时用数据管理的【导出】，那边有自己的血缘核验。
const MAX_SHEET_ROWS = 1048576;
function safePoint(signal) { if (signal?.aborted) throw signal.reason || reviewError('vcc-review-cancelled', '已取消导出'); }

// 在一个只读快照里做全量检查并取出确认页，写成任务私有的清单文件；写出和回读校验都以这份清单为准。
async function prepareReviewManifest({ dbPath, manifestPath, request, appVersion, signal, onProgress }) {
  const business = new DatabaseSync(dbPath, { readOnly: true });
  let projection, knownInputPaths, knownInputHashes;
  try {
    business.exec('PRAGMA query_only=ON; BEGIN');
    const effective = assertReviewFresh(business, request);
    projection = projectReview(effective.review);
    if (projection.rowCount > MAX_SHEET_ROWS) throw reviewError('vcc-review-result-too-large', '完整确认页超过 Excel 行容量，无法导出');
    knownInputPaths = business.prepare(`SELECT DISTINCT a.source_path FROM archive_artifacts a
      JOIN vcc_fin_op_import_sources s ON s.archive_artifact_id=a.id
      JOIN vcc_fin_op_import_records r ON r.id=s.import_record_id
      WHERE r.target_month=? AND a.source_path<>''`).all(effective.run.targetMonth).map((row) => row.source_path);
    // 存档关系丢失或原件被移动、改名后按路径认不出来，再按导入时记下的内容指纹认一次。
    knownInputHashes = business.prepare(`SELECT DISTINCT s.source_sha256 FROM vcc_fin_op_import_sources s
      JOIN vcc_fin_op_import_records r ON r.id=s.import_record_id WHERE r.target_month=?`)
      .all(effective.run.targetMonth).map((row) => row.source_sha256);
    business.exec('COMMIT');
  } finally { business.close(); }
  await yieldMessages();
  safePoint(signal);
  const provenance = { schemaVersion: 1, runId: request.runId, resultRevision: request.expectedResultRevision,
    inputFingerprint: request.expectedInputFingerprint, exportedAt: new Date().toISOString(), appVersion: String(appVersion) };
  fs.writeFileSync(manifestPath, JSON.stringify({ projection, provenance }), { flag: 'wx', mode: 0o600 });
  onProgress?.({ phase: 'preparing-result' });
  return { provenance, subjectCount: projection.blocks.length, knownInputPaths, knownInputHashes };
}
function readReviewManifest(manifestPath) { return JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }

module.exports = { prepareReviewManifest, readReviewManifest, safePoint };
