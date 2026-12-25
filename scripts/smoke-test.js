const { createSmokeContext } = require('./smoke/support');
const { runSmokeScenarios } = require('./smoke/scenarios');
const { runScenarioEngineSmokeTests } = require('./smoke/scenario-engines');
const {
  runScenarioDispatcherSmokeTests,
  runExceljsWriterSmokeTests
} = require('./smoke/scenario-dispatcher');
const { runBankStatementIoSmokeTests } = require('./smoke/bank-statement-io');
const { runScenariosRepositorySmokeTests } = require('./smoke/scenarios-repository');
const { runScenarioEndToEndSmokeTests } = require('./smoke/scenario-end-to-end');
const { runErrorCausesSmokeTests } = require('./smoke/error-causes');
const { runUsageStatsSmokeTests } = require('./smoke/usage-stats');
// v2.1.0-beta.1 PR-A：单据对账 ReconID 修复模块 — CHECK 约束迁移
const { runMigrationsReconIdFixSmokeTests } = require('./smoke/migrations-recon-id-fix');
// v2.1.0-beta.1 PR-A：scenarios:* IPC 的 C4 增删改查
const { runReconIdFixScenarioIpcSmokeTests } = require('./smoke/recon-id-fix-scenario-ipc');
// v2.1.0-beta.1 PR-B：4 sheet IO + 7+5 规则 + IPC handler 仿真 + 端到端
const { runReconIdFixIoSmokeTests } = require('./smoke/recon-id-fix-io');
const { runReconIdFixEngineSmokeTests } = require('./smoke/recon-id-fix-engine');
const { runReconIdFixIpcHandlersSmokeTests } = require('./smoke/recon-id-fix-ipc-handlers');
const { runReconIdFixEndToEndSmokeTests } = require('./smoke/recon-id-fix-end-to-end');
// v2.1.0-beta.3 T10：网关对账子模式引擎 smoke（基线 6 用例 + PR #39 review 扩展 3 用例 + constants sanity = 10/10）
const { runReconIdFixEngineGatewaySmokeTests } = require('./smoke/recon-id-fix-engine-gateway');
// v2.1.7 round 2 R3：状态框「：」换行全局规则
const { runRenderStatusBoxSmokeTests } = require('./smoke/render-status-box');
// v2.1.7 round 2 R5：F1 默认 AND（仅新建）+ 资金红线三层护栏
const { runScenarioC1DefaultsSmokeTests } = require('./smoke/scenario-c1-defaults');
// v3.2.26：Amazon Inbounds单管理 — 资金口径与最短主链路
const { runAmazonInboundsSmokeTests } = require('./smoke/amazon-inbounds');
// v3.2.30：业务OP校验 — 容差边界、区间端点、精确金额与替换粒度
const { runBizOpCheckSmokeTests } = require('./smoke/biz-op-check');
const { runPositionReconSmokeTests } = require('./smoke/position-recon');
const { runPositionFundNatureSmokeTests } = require('./smoke/position-fund-nature');
const { runPositionDataMatchingSmokeTests } = require('./smoke/position-data-matching');
// v3.2.33：线下调拨单制作 — 表头合同、取值口径与最短主链路
const { runOfflineAllocationSmokeTests } = require('./smoke/offline-allocation');

async function run() {
  const context = createSmokeContext();
  runSmokeScenarios(context);
  runScenarioEngineSmokeTests();
  runScenariosRepositorySmokeTests();
  runMigrationsReconIdFixSmokeTests();
  runReconIdFixScenarioIpcSmokeTests();
  // PR-B：单据对账 ReconID 修复模块新增 smoke
  runReconIdFixEngineSmokeTests();
  // v2.1.0-beta.3 T10：网关对账子模式引擎 smoke（基线 6 用例 + PR #39 review 扩展 3 用例 + constants sanity = 10/10）
  runReconIdFixEngineGatewaySmokeTests();
  await runReconIdFixIoSmokeTests();
  await runReconIdFixIpcHandlersSmokeTests();
  await runReconIdFixEndToEndSmokeTests();
  await runScenarioDispatcherSmokeTests();
  await runExceljsWriterSmokeTests();
  await runBankStatementIoSmokeTests();
  await runScenarioEndToEndSmokeTests();
  runErrorCausesSmokeTests();
  runUsageStatsSmokeTests();
  // v2.1.7 round 2 R3：updateStatusBox 中文「：」换行规则 + CSS pre-wrap
  runRenderStatusBoxSmokeTests();
  // v2.1.7 round 2 R5：F1 默认 AND（仅新建）+ pickConditionsLogicChecked + 资金红线三层护栏 + 引擎 fallback OR 回归
  runScenarioC1DefaultsSmokeTests();
  // v3.2.26：Amazon Inbounds单管理 USD 舍入、汇率校验、当天序号续号与导入 → 制单 → 结果表
  await runAmazonInboundsSmokeTests();
  // v3.2.30：业务OP校验容差边界、区间 (S,E]、精确金额与按（类型，日期，BU）替换
  runBizOpCheckSmokeTests();
  runPositionReconSmokeTests();
  // 平盘资金性质校验渠道归属、调拨单核对、订单与账户判换汇、去向与要写的值
  runPositionFundNatureSmokeTests();
  await runPositionDataMatchingSmokeTests();
  // v3.2.33：线下调拨单制作表头合同、取值口径与建模板 → 导入 → 导出
  await runOfflineAllocationSmokeTests();
  console.log('smoke test passed');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
