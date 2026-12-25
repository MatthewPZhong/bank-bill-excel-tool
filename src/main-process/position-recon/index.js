'use strict';

// 平盘对账（重做）的服务入口：建好各功能的服务并接在一起。
//   writeoff     平盘订单销账处理（service.js，数据在 run-data/position-recon/）
//   fund-nature  平盘资金性质校验（fund-nature/service.js，数据在 run-data/position-fund-nature/）
//   data-matching 平盘对账数据匹配（data-matching/service.js，数据在 run-data/position-data-matching/）
// 各功能共用一条任务通道（同一时间只做一件事），以及平盘渠道分工表、账单修复表、渠道分工、账期与“是否存储原始文件”：都登记在销账那一边，
// 换掉其中任何一项，前两个功能还没确认的结果在同一个主库事务里一起作废；数据匹配只读前两个已确认的批次，靠输入指纹认出自己的结果已经过期。
const path = require('node:path');
const { FEATURE_NAME: WRITEOFF_NAME, INPUT_KINDS, SHARED_INPUT_KINDS } = require('../../backend/position-recon/definitions');
const { FEATURE_ID: FUND_FEATURE, FEATURE_NAME: FUND_NAME } = require('../../backend/position-recon/fund-nature/definitions');
const { FEATURE_ID: MATCH_FEATURE, FEATURE_NAME: MATCH_NAME } = require('../../backend/position-recon/data-matching/definitions');
const { createPositionReconService, FEATURE_ID: WRITEOFF_FEATURE } = require('./service');
const { createFundNatureService } = require('./fund-nature/service');
const { createDataMatchingService } = require('./data-matching/service');

// catalogs：AppDatabase.positionReconCatalogs() 的 { writeoff, fund, match }；sources 见 fund-nature/service.js；其余同各服务。
// 返回 of(feature)：取一个功能的服务，不给就是销账。
function createPositionReconFeatures({ catalogs, sources, workerFactory, ...options }) {
  const dataRoots = ['position-recon', 'position-fund-nature', 'position-data-matching'].map((name) => path.join(options.userDataDir, 'run-data', name));
  const services = {};
  // 别的功能里还没确认的结果，改渠道分工、账期会让它们一起作废，动手前要提示；inputs：换掉哪几张共用的输入表也会。
  const results = [{ id: WRITEOFF_FEATURE, label: WRITEOFF_NAME, inputs: SHARED_INPUT_KINDS }, { id: FUND_FEATURE, label: FUND_NAME, inputs: SHARED_INPUT_KINDS },
    { id: MATCH_FEATURE, label: MATCH_NAME, inputs: [INPUT_KINDS.ASSIGNMENT] }];
  const peerRunsOf = (feature) => () => results.filter(({ id }) => id !== feature && services[id].hasRun()).map(({ label, inputs }) => ({ label, inputs: [...inputs] }));
  services[WRITEOFF_FEATURE] = createPositionReconService({ ...options, dataRoots, catalog: catalogs.writeoff, peerRuns: peerRunsOf(WRITEOFF_FEATURE), ...(workerFactory ? { workerFactory } : {}),
    peer: { id: FUND_FEATURE, label: FUND_NAME, removeFiles: (rels) => services[FUND_FEATURE].removeFiles(rels) } });
  services[FUND_FEATURE] = createFundNatureService({ ...options, dataRoots, catalog: catalogs.fund, peerRuns: peerRunsOf(FUND_FEATURE), writeoff: services[WRITEOFF_FEATURE], sources });
  services[MATCH_FEATURE] = createDataMatchingService({ ...options, dataRoots, catalog: catalogs.match, peerRuns: peerRunsOf(MATCH_FEATURE), writeoff: services[WRITEOFF_FEATURE], fund: services[FUND_FEATURE] });
  return Object.freeze({
    of(feature = WRITEOFF_FEATURE) {
      if (!Object.hasOwn(services, String(feature))) throw new TypeError('平盘对账没有这个功能');
      return services[feature];
    }
  });
}

module.exports = { WRITEOFF_FEATURE, FUND_FEATURE, MATCH_FEATURE, createPositionReconFeatures };
