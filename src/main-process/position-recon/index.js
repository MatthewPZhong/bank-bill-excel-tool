'use strict';

// 平盘对账（重做）的服务入口：建好各功能的服务并接在一起。
//   writeoff     平盘订单销账处理（service.js，数据在 run-data/position-recon/）
//   fund-nature  平盘资金性质校验（fund-nature/service.js，数据在 run-data/position-fund-nature/）
// 两个功能共用一条任务通道（同一时间只做一件事），以及平盘渠道分工表、账单修复表、渠道分工、账期与“是否存储原始文件”：都登记在销账那一边，
// 换掉其中任何一项，两边还没确认的结果在同一个主库事务里一起作废。
const path = require('node:path');
const { FEATURE_ID: FUND_FEATURE, FEATURE_NAME: FUND_NAME } = require('../../backend/position-recon/fund-nature/definitions');
const { createPositionReconService, FEATURE_ID: WRITEOFF_FEATURE } = require('./service');
const { createFundNatureService } = require('./fund-nature/service');

// catalogs：AppDatabase.positionReconCatalogs() 的 { writeoff, fund }；sources 见 fund-nature/service.js；其余同两个服务。
// 返回 of(feature)：取一个功能的服务，不给就是销账。
function createPositionReconFeatures({ catalogs, sources, workerFactory, ...options }) {
  const dataRoots = ['position-recon', 'position-fund-nature'].map((name) => path.join(options.userDataDir, 'run-data', name));
  const services = {};
  services[WRITEOFF_FEATURE] = createPositionReconService({ ...options, dataRoots, catalog: catalogs.writeoff, ...(workerFactory ? { workerFactory } : {}),
    peer: { id: FUND_FEATURE, label: FUND_NAME, hasRun: () => services[FUND_FEATURE].hasRun(), removeFiles: (rels) => services[FUND_FEATURE].removeFiles(rels) } });
  services[FUND_FEATURE] = createFundNatureService({ ...options, dataRoots, catalog: catalogs.fund, writeoff: services[WRITEOFF_FEATURE], sources });
  return Object.freeze({
    of(feature = WRITEOFF_FEATURE) {
      if (!Object.hasOwn(services, String(feature))) throw new TypeError('平盘对账没有这个功能');
      return services[feature];
    }
  });
}

module.exports = { WRITEOFF_FEATURE, FUND_FEATURE, createPositionReconFeatures };
