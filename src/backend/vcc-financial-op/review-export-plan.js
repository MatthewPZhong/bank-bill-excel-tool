'use strict';

const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { setImmediate: yieldMessages } = require('node:timers/promises');
const { projectReview } = require('../../shared/vcc-review-projection');
const { assertReviewFresh, reviewError } = require('./review-export-contract');
const { planDifferenceDetails } = require('./review-difference-details');

// v3.2.30 去掉了旧的差异附页：它要重读存档原件并逐行核验、写出和回读，千万行的月份半小时都导不完。
// v3.2.32 按需附「差异明细」，只取已入库的明细（见 review-difference-details.js），不读原件。
const MAX_SHEET_ROWS = 1048576;
function safePoint(signal) { if (signal?.aborted) throw signal.reason || reviewError('vcc-review-cancelled', '已取消导出'); }

// 该月结果用到的原始输入，导出时不能覆盖。宁可多拦，来源有三处：
//   1. 本月导入记录的来源文件；
//   2. 本月通道明细匹配到的、其他账期导入的拒付明细；
//   3. 本月导入记录所在存档批次的全部输入原件——旧版数据升级时，同名多份或存档副本校验不过的记录没有建立来源记录，
//      只能从存档批次找到候选原件。这里只用来防覆盖，不据此补绑定。
// 原件被移动、改名后按路径认不出来，所以同时给出导入时记下的内容指纹。
function listKnownInputs(db, targetMonth) {
  const rows = db.prepare(`
    WITH records(id, batch_id) AS (
      SELECT id, batch_id FROM vcc_fin_op_import_records WHERE target_month=?
    ), used(id) AS (
      SELECT s.id FROM records r JOIN vcc_fin_op_import_sources s ON s.import_record_id=r.id
      UNION
      SELECT d.import_source_id FROM vcc_fin_op_channel_dispute_matches m
      JOIN vcc_fin_op_dispute_rows d ON d.id=m.dispute_row_id WHERE m.target_month=?
    ), batches(id) AS (
      SELECT f.source_batch_id FROM records r JOIN archive_flow_anchors f ON f.module_id='vcc-financial-op'
        AND f.identity_type='vcc-financial-op-import-record' AND f.identity_value=CAST(r.id AS TEXT)
      UNION
      SELECT b.id FROM records r JOIN archive_batches b ON b.module_id='vcc-financial-op' AND b.task_run_id=r.batch_id
    )
    SELECT s.source_sha256 AS sha256, a.source_path FROM used
    JOIN vcc_fin_op_import_sources s ON s.id=used.id
    LEFT JOIN archive_artifacts a ON a.id=s.archive_artifact_id
    UNION
    SELECT blob.sha256, a.source_path FROM batches
    JOIN archive_artifacts a ON a.batch_id=batches.id AND a.direction='input'
    LEFT JOIN archive_blobs blob ON blob.id=a.blob_id`).all(targetMonth, targetMonth);
  const distinct = (key) => [...new Set(rows.map((row) => row[key]).filter(Boolean))];
  return { knownInputPaths: distinct('source_path'), knownInputHashes: distinct('sha256') };
}

// 在一个只读快照里做全量检查并取出确认页，写成任务私有的清单文件；写出和回读校验都以这份清单为准。
async function prepareReviewManifest({ dbPath, manifestPath, request, appVersion, signal, onProgress }) {
  const business = new DatabaseSync(dbPath, { readOnly: true });
  let projection, knownInputPaths, knownInputHashes, detail = null;
  try {
    business.exec('PRAGMA query_only=ON; BEGIN');
    const effective = assertReviewFresh(business, request);
    projection = projectReview(effective.review);
    if (projection.rowCount > MAX_SHEET_ROWS) throw reviewError('vcc-review-result-too-large', '完整确认页超过 Excel 行容量，无法导出');
    if (request.includeDifferenceDetails === true) {
      safePoint(signal);
      onProgress?.({ phase: 'preparing-details' });
      detail = planDifferenceDetails(business, effective, projection);
    }
    ({ knownInputPaths, knownInputHashes } = listKnownInputs(business, effective.run.targetMonth));
    business.exec('COMMIT');
  } finally { business.close(); }
  await yieldMessages();
  safePoint(signal);
  const provenance = { schemaVersion: 1, runId: request.runId, resultRevision: request.expectedResultRevision,
    inputFingerprint: request.expectedInputFingerprint, exportedAt: new Date().toISOString(), appVersion: String(appVersion) };
  fs.writeFileSync(manifestPath, JSON.stringify({ projection, provenance, detail }), { flag: 'wx', mode: 0o600 });
  onProgress?.({ phase: 'preparing-result' });
  return { provenance, subjectCount: projection.blocks.length, knownInputPaths, knownInputHashes,
    detailRowCount: detail ? detail.totalRows : null };
}
function readReviewManifest(manifestPath) { return JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }

module.exports = { listKnownInputs, prepareReviewManifest, readReviewManifest, safePoint };
