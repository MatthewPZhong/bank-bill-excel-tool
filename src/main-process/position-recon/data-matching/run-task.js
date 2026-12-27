'use strict';

// 平盘对账数据匹配·运行（在后台线程执行，🔴 资金口径，spec §4、techdoc §5–§6）：只读第①、②步与以前③步的批次文件，写出一份运行结果。
// 次序：取数归类 → 读以前的批次 → 字段规则 → 定下沿用哪些 → 归笔配对 → 主对账ID → 没配上的原因 → 核对汇总。任一步失败整份作废，不留半份结果。
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { attachScratch, createFile, writeMeta, fsyncFile } = require('../../../backend/position-recon/files');
const { FORMAT, RULESET, DDL, attachSteps } = require('../../../backend/position-recon/data-matching/files');
const { normalizeConfig } = require('../../../backend/position-recon/data-matching/config');
const load = require('./load');
const prior = require('./prior');
const rules = require('./apply-rules');
const pairing = require('./pairing');
const mainIds = require('./main-ids');
const explain = require('./explain');
const { summarize } = require('./summary');

const SCRATCH_DDL = [load, prior, rules, pairing, mainIds, explain].map((step) => step.SCRATCH_DDL).join(';\n');

// 以前的批次、字段变化等要补进说明里的话。
function appendNotes(db) {
  const join = (table) => `CASE WHEN ${table}.note = '' THEN x.note ELSE ${table}.note || '；' || x.note END`;
  db.exec(`UPDATE pairs SET note = ${join('pairs')} FROM scratch.row_notes x WHERE x.type = 'order' AND x.ref = pairs.oseq AND x.side = pairs.side;
    UPDATE pairs SET note = ${join('pairs')} FROM scratch.row_notes x WHERE x.type = 'flow' AND x.ref = pairs.flow;
    UPDATE order_gaps SET note = ${join('order_gaps')} FROM scratch.row_notes x WHERE x.type = 'order' AND x.ref = order_gaps.oseq AND x.side = order_gaps.side;
    UPDATE flow_gaps SET note = ${join('flow_gaps')} FROM scratch.row_notes x WHERE x.type = 'flow' AND x.ref = flow_gaps.flow`);
}

// orderBatch、flowBatch：{ path, batchNo } 第①、②步的批次；channels：[{ channel, method }]；batches：以前的③批次 [{ path, batchNo }]，新的在前。
function runDataMatching(payload, { checkCancel }) {
  const { orderBatch, flowBatch, config: rawConfig, batches = [], resultPath, limits = {} } = payload;
  const channels = load.compileChannels(payload.channels, normalizeConfig(rawConfig));
  if (!channels.some(({ checked }) => checked)) throw new Error('所选渠道的平盘对账方式都不是逐笔核对，没有可以匹配的');
  const scratchPath = path.join(path.dirname(resultPath), `${randomUUID()}.scratch`);
  const db = createFile(resultPath);
  let stats;
  try {
    attachSteps(db, { orderBatch, flowBatch });
    attachScratch(db, 'scratch', scratchPath);
    db.exec(`${DDL.RESULTS}; ${SCRATCH_DDL}; BEGIN`);
    load.writeChannels(db, channels);
    const { orders, unlisted } = load.loadOrders(db, { channels, checkCancel });
    const { flows, pending } = load.loadFlows(db, { channels, checkCancel });
    load.checkCounts(db, { orders, flows, pending });
    db.exec(DDL.INDEXES);
    load.settleRepeats(db, channels);
    const missingBills = load.closeChannelBills(db, { checkCancel });
    const unreadable = load.checkDates(db, channels);
    load.findAlikes(db, { checkCancel });
    load.findSplits(db, channels, { checkCancel });
    db.exec('COMMIT');
    prior.readPrior(db, { channels, batches, checkCancel });
    rules.applyRules(db, { channels, checkCancel, ...limits });
    pairing.prepareOrders(db);
    prior.settlePrior(db, { channels, batches, checkCancel });
    pairing.pairAll(db, { channels, checkCancel, ...limits });
    db.exec(DDL.PAIR_INDEXES);
    mainIds.assignIds(db, { channels });
    explain.explainGaps(db, { channels, checkCancel });
    appendNotes(db);
    db.exec(DDL.FINAL_INDEXES);
    // 结果靠了哪些批次：沿用过的，据以判定“已配过”“取消过”的。其中有被删掉的，这份结果就不能再用了。
    const priorBatches = prior.usedBatches(db).map((batch) => batches[batch].batchNo);
    const base = { ruleset: RULESET, unlisted, missingBills, unreadable, unchecked: channels.filter(({ checked }) => !checked).map(({ name }) => name), priorBatches };
    stats = { ...base, ...summarize(db, { checkCancel, expected: { orders, flows, pending } }) };
    // runId：这一次运行的标识，回导调整、结果确认复制文件时原样带着。
    writeMeta(db, { format: FORMAT, kind: 'run', runId: randomUUID(), orderBatch: orderBatch.batchNo, flowBatch: flowBatch.batchNo, base: JSON.stringify(base) });
    db.exec('COMMIT');
  } finally {
    db.close();
    fs.rmSync(scratchPath, { force: true });
  }
  fsyncFile(resultPath);
  return { stats };
}

module.exports = { runDataMatching };
