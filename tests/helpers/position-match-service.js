'use strict';

// 平盘对账数据匹配·服务级用例用：三个功能的服务一起建起来，前两步的批次不走它们的流程，直接写出文件、登记进目录。渠道、单号、金额均为虚构。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setupFeatures } = require('./position-fund-service');
const { writeSheets } = require('./position-fund-files');
const { BOTH, writeOrderBatch, writeFlowBatch } = require('./position-match-files');

const PERIOD = '2026-12';
const FUND_STATS = Object.freeze({ counts: { verified: 0, changed: 0, initiator: 0, pending: 0, missed: 0, none: 0, kept: 0 }, outside: { verified: 0, changed: 0, initiator: 0, pending: 0, missed: 0, none: 0, kept: 0 } });

function setupMatching(t) {
  const context = setupFeatures(t);
  const { catalogs, root, file, ok } = context;
  let hour = 0;
  // 登记一个批次。batchNo 不给的按账期接着编；返回登记后的批次。
  const add = (feature, write, { period = PERIOD, channels, stats, lost = false }) => {
    const catalog = catalogs[feature];
    const version = catalog.nextVersion(period);
    const batchNo = `${period}v${version}`;
    const fileRelPath = `batches/${randomUUID()}.sqlite`;
    if (!lost) {
      fs.mkdirSync(path.join(root(feature), 'batches'), { recursive: true });
      write(path.join(root(feature), fileRelPath), batchNo);
    }
    hour += 1;
    return catalog.confirmBatch({ period, version, batchNo, channels, stats, inputFingerprint: `made-${feature}-${batchNo}`, fileRelPath, originals: [], inputs: [] }, `2026-12-20T${String(hour).padStart(2, '0')}:00:00.000Z`).batch;
  };
  const addOrders = (data, options) => add('writeoff', (filePath, batchNo) => writeOrderBatch(filePath, { ...data, batchNo }), { stats: { writtenOff: 0 }, ...options });
  const addFlows = (data, options) => add('fund', (filePath, batchNo) => writeFlowBatch(filePath, { ...data, batchNo }), { stats: FUND_STATS, ...options });
  let serial = 0;
  // 分工表：rows 是 [换汇渠道, 分工, 平盘对账方式]；method 为 false 时整列不写。
  const loadAssignment = async (service, rows, { name = `分工-${serial += 1}.xlsx`, method = true } = {}) => {
    const filePath = await writeSheets(file(name), [['Sheet1', ['序号', '换汇渠道', '现有分工', ...(method ? ['平盘对账方式'] : [])], rows.map((row, index) => [index + 1, ...row.slice(0, method ? 3 : 2)])]]);
    return ok(await service.importFile({ kind: 'assignment', filePath }));
  };
  // 分工表导好、选好 Alex 的分工与账期。
  const choose = async ({ writeoff }, rows = [['FX-A', 'Alex', BOTH]], options) => {
    await loadAssignment(writeoff, rows, options);
    ok(await writeoff.saveAssignment({ column: '现有分工', value: 'Alex' }));
    ok(await writeoff.savePeriod({ period: PERIOD }));
  };
  return { ...context, addOrders, addFlows, loadAssignment, choose };
}

module.exports = { PERIOD, FUND_STATS, setupMatching };
