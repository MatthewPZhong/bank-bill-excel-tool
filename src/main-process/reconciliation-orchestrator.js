// v2.1.16-beta.2：5 轮对账编排器（🔴 资金红线集成核心）
// TECH_DESIGN §1（架构）/ §2（数据流）/ §3（5 轮模型与轮间状态）/ §5（各引擎）
//
// 性质：把 5 个已就绪并通过单测的引擎串成「R1 → R2 → R3 → R4 → R5」一条流水线。
//   - R1 reconid 1v1 匹配      → 得 matchedGwRows（不改字段、不标黄、不参与 first-match-wins 锁）
//   - R2 现有 dispatcher       → C1/C2/C3 + 现有「提取调拨ID」builtin-fixed，first-match-wins
//   - R3 占位 no-op            → 透传全量银行行（r3BankRows = 全量 bankRows）
//   - R4 资金性质校验（🔴）     → exactRows × 全量 bank 按固定四要素、金额和方向严格 1:1，改写 FundType
//   - R5 场景2（FundTransfer）  → 同日/±1day 金额绝对值匹配 → 回填 ReconciliationId
//   - R5 场景3（Inbound-VA）    → reconid 1v1 → FundType≠Inbound 生成剔除行
//   - R5 场景4（退款订单回填）   → Ach Return（未改写）行 × 退款订单 SUBMITTED 行唯一值分组 + 4基数×4策略匹配
//                                 → 产出独立双 sheet 回填模板（refundBackfillRows / refundUnmatchedRows，不改银行行）
//
// ⚠️ 跨轮状态与不变量（TECH_DESIGN §3）：
//   - bankRows 同一组对象引用贯穿 R1→R5：各引擎原地改字段，编排器**不**克隆 bankRows。
//   - modColsByRowId: Map<rowId, Set<column>> —— 跨 5 轮累积每行被改的列（标黄来源）。
//   - 行数守恒：modifiedRows.length + unmatchedRows.length === bankRows.length（filter 条件互否 + 全覆盖）。
//
// ⚠️ 与 prompt 伪代码的一处必要修正（资金红线 / 标黄正确性）：
//   重建 modifiedRows 时 out._modifiedColumns 必须是 **Set**（非 Array）。
//   依据：exceljs-writer.js writeBankStatementOutput 标黄走 `modifiedColumns.size` / `modifiedColumns.has(header)`
//        （src/main-process/exceljs-writer.js:91,93），Array 无 `.has` → 标黄会全部失效；
//        dispatcher 原生产出的 _modifiedColumns 同样是 Set（scenario-dispatcher.js:248）。
//        故此处保持 Set，与 writer 契约 + dispatcher 行为一致（见结尾报告说明）。
//
// R2 取值约定（TECH_DESIGN §3）：R2 仅取 dispatcher 的 modifications / errorReport / stats + modifiedRows 的
//   `_` 前缀命中元数据；其 modifiedRows 数据列是 R2 当时浅拷贝，R4/R5 之后已过时 → 不直接用，
//   改从「当前最新 bankRows」重建（见 buildOutputRows）。

const { runRound1ReconIdMatch } = require('./scenario-engines/r1-recon-id-match');
const { runRound4FundNatureCheck } = require('./scenario-engines/r4-fund-nature-check');
const { runRound5FundTransferBackfill } = require('./scenario-engines/r5-fund-transfer-backfill');
// v3.0.6 需求2：R5s2 数据来源二选一 —— 勾选「对账数据来源为中台调拨单表」时改走本引擎（对手方=调拨对账单）。
const { runRound5FundTransferReconBackfill } = require('./scenario-engines/r5-fund-transfer-recon-backfill');
const { runRound5PlatformInboundCleanup } = require('./scenario-engines/r5-platform-inbound-cleanup');
const { runRound5RefundOrderBackfill } = require('./scenario-engines/r5-refund-order-backfill');
// v3.1.7：Payment线下调拨订单回填改为 R5 场景2b 先执行，并与 R5s2-recon 共享派生行消费状态。
const {
  runRound5PaymentOfflineAllocationBackfill,
  resetFundTransferReconUsage
} = require('./scenario-engines/r5-payment-offline-allocation-backfill');
// v3.0.6 需求3：DBS-Charge 资金校验（R3.5，R3 后 R4 前；🔴 改 ReconciliationId + FundType；替换原全渠道 charge→outbound）
const { runDbsChargeFundCheck } = require('./scenario-engines/dbs-charge-fund-check');
// v3.0.12 功能1：多对多异常说明检测器（🔴 资金红线·纯只读 —— 不改回填/字段/行数守恒）
const { detectFundTransferManyToMany } = require('./scenario-engines/many-to-many-detector');
const { scenarioWritesDecodedValues } = require('./scenario-engines');
const {
  buildRowMatchedChannelMap,
  filterRowsByApplicableChannels,
  runAllScenarios
} = require('./scenario-dispatcher');

// 重建 modifiedRows 时需嫁接 R2 命中元数据，但要排除这两个（_rowId 是行键、_modifiedColumns 由编排器跨轮合并重算）
const META_EXCLUDE_KEYS = new Set(['_rowId', '_modifiedColumns']);

// v3.0.7 需求1a：_round（allMods 轮次标记）→ 中文轮次场景标签（钉死，禁臆造）。
//   仅用于 R4/R5 改写行——这些行无 R2 命中元数据（stats.hitScenarios / _hitScenarioName 仅由 R2 dispatcher 产出），
//   状态框「已处理」按 渠道-地区 分组展示场景名时，需用稳定的轮次中文标签兜底（来源 = allMods 该 rowId 的 _round）。
//   R2 不走此表（用 _hitScenarioName）；R5s3 cleanupRows / R5s4 backfillRows 不进 modifiedRows（mergeMods 恒空 / 不 mergeMods），
//   故几乎不会出现在 channelRegionHits（保留 R5s3 标签仅为完备，R5s4 永不出现无需标签）。
//   标签语义与各引擎对齐：R3.5=DBS-Charge 资金校验、R4=fund-nature-check 资金性质校验、
//   R5s2-recon=调拨对账单回填、R5s2=资金划转回填、R5s2b=Payment线下调拨回填、R5s3=平台Inbound剔除。
const ROUND_LABELS = {
  'R3.5': 'DBS-Charge资金校验',
  R4: '资金性质校验',
  'R5s2-recon': '调拨对账单回填',
  R5s2: '资金划转回填',
  R5s2b: 'Payment线下调拨回填',
  R5s3: '平台Inbound剔除'
};

/**
 * v3.0.7 需求1a：按「渠道-地区」聚合 modifiedRows，产出状态框「已处理」分支所需的命中明细。
 *
 * 🔴 红线：纯只读聚合——只对已产出的 modifiedRows 计行数 + 收集场景名，不改任何 bankRow 字段 /
 *   modifications / modColsByRowId / 行数守恒。属审计/展示增强，与 R1-R5 对账匹配值/派生口径完全解耦。
 *
 * channelRegion 单行口径【与 channel-enum-repository.js extractChannelRegionCombos 单行逻辑逐字一致（钉死同源）】：
 *   - Channel（trim 后）为空 → 跳过整行（不计入任何组合，与枚举/前缀口径一致）。
 *   - 地区（trim 后）为空 → channelRegion = Channel（不拼 'JPM-' 脏值）。
 *   - 地区非空 → channelRegion = `Channel-地区`。
 *   列键严格用 'Channel' 与中文 '地区' 字面量（与枚举仓储同源；内联实现以避免 main-process→backend 反向依赖，
 *   且 extractChannelRegionCombos 是「整批→去重数组」，无法直接复用于「单行→串 + 关联场景」）。
 *
 * 场景名来源（每行）：
 *   - R2 命中行：r._hitScenarioName（buildOutputRows 嫁接自 r2HitByRowId，源自 dispatcher）。
 *   - R4/R5-only 行（无 _hitScenarioName）：按 r._rowId 在 allMods 反查该行命中的 _round 集合，
 *     经 ROUND_LABELS 映射成稳定中文标签兜底（allMods 是 rowId→轮次的唯一可靠映射）。
 *
 * @param {Array<Object>} modifiedRows buildOutputRows 产出的命中行（已去重，每行只计一次）
 * @param {Array<Object>} allMods 汇总 modifications（每条带 _round 标记；行键 rowId）
 * @returns {Array<{ channelRegion: string, rowCount: number, scenarioNames: string[] }>}
 *   按 channelRegion 升序排序；scenarioNames 去重 + 升序排序；空集（无命中行 / 全部行 Channel 空）→ []。
 */
function buildChannelRegionHits(modifiedRows, allMods) {
  const rows = Array.isArray(modifiedRows) ? modifiedRows : [];
  // rowId → 该行命中的 _round 集合（O(allMods) 预构，供 R4/R5 行兜底反查轮次标签）
  const roundsByRowId = new Map();
  for (const m of Array.isArray(allMods) ? allMods : []) {
    if (!m || m.rowId === undefined || m.rowId === null || !m._round) continue;
    if (!roundsByRowId.has(m.rowId)) roundsByRowId.set(m.rowId, new Set());
    roundsByRowId.get(m.rowId).add(m._round);
  }

  // channelRegion → { rowCount, scenarioNameSet }
  const byCombo = new Map();
  for (const r of rows) {
    const obj = r && typeof r === 'object' ? r : {};
    const ch = obj.Channel === null || obj.Channel === undefined ? '' : String(obj.Channel).trim();
    if (ch === '') continue; // Channel 空 → 跳过整行（与枚举口径一致）
    const region = obj['地区'] === null || obj['地区'] === undefined ? '' : String(obj['地区']).trim();
    const channelRegion = region !== '' ? `${ch}-${region}` : ch;

    if (!byCombo.has(channelRegion)) {
      byCombo.set(channelRegion, { rowCount: 0, scenarioNameSet: new Set() });
    }
    const bucket = byCombo.get(channelRegion);
    bucket.rowCount += 1; // modifiedRows 已去重 → 每行只计一次

    // 场景名：R2 命中行用 _hitScenarioName；R4/R5-only 行用 allMods 轮次标签兜底。
    const hitName = obj._hitScenarioName;
    if (hitName !== null && hitName !== undefined && String(hitName) !== '') {
      bucket.scenarioNameSet.add(String(hitName));
    } else {
      const rounds = roundsByRowId.get(obj._rowId);
      if (rounds) {
        for (const rd of rounds) {
          const label = ROUND_LABELS[rd];
          if (label) bucket.scenarioNameSet.add(label);
        }
      }
    }
  }

  return Array.from(byCombo.entries())
    .map(([channelRegion, v]) => ({
      channelRegion,
      rowCount: v.rowCount,
      scenarioNames: Array.from(v.scenarioNameSet).sort()
    }))
    .sort((a, b) => (a.channelRegion < b.channelRegion ? -1 : a.channelRegion > b.channelRegion ? 1 : 0));
}

/**
 * 把 enabled 过的 scenarios 按轮次分桶。
 *
 * 分桶规则（TECH_DESIGN §1：funcCategory 入 config_json，不扩 scenarios.category 枚举）：
 *   - builtin-fixed + funcCategory==='dbs-charge-fund-check'                   → R3.5（v3.0.6 需求3）
 *   - builtin-fixed + funcCategory==='fund-nature-check'                       → R4
 *   - builtin-fixed + funcCategory==='platform-order' + subCategory==='fund-transfer-backfill'  → R5 场景2
 *   - builtin-fixed + funcCategory==='platform-order' + subCategory==='platform-inbound-cleanup' → R5 场景3
 *   - builtin-fixed + funcCategory==='platform-order' + subCategory==='refund-order-backfill'    → R5 场景4
 *   - 其余（含无 funcCategory 的 builtin-fixed=现有「提取调拨ID」+ 所有 C1/C2/C3）→ R2
 *
 * ⚠️ if/else 顺序：dbsChargeFundCheck 分支必须在最终 else（r2 兜底）之前命中，否则会漏进 R2 桶。
 *
 * 入参 scenarios 已是 caller 过滤后的「启用(enabled)」集合 → 某 bucket 为空 = 该功能未启用/未 seed → 该轮跳过（no-op）。
 *
 * @param {Array<Object>} scenarios 已 enabled 过的场景数组
 * @returns {{ dbsChargeFundCheck: Array, r2: Array, r4: Array, r5s2: Array, r5s3: Array, r5s4: Array }}
 */
function bucketScenarios(scenarios, options = {}) {
  const dbsChargeFundCheck = []; // v3.0.6 需求3：R3.5 DBS-Charge 资金校验
  const r2 = [];
  const r4 = [];
  const r5s2 = [];
  const r5s3 = [];
  const r5s4 = [];

  const list = Array.isArray(scenarios) ? scenarios : [];
  const enforceFundTransferOwner = options.enforceFundTransferOwner === true;
  const fundTransferOwnerScenarioId = options.fundTransferOwnerScenarioId;
  for (const s of list) {
    if (!s) continue;
    const fc = s.config && s.config.funcCategory;
    const sub = s.config && s.config.subCategory;
    if (s.category === 'builtin-fixed' && fc === 'dbs-charge-fund-check') {
      dbsChargeFundCheck.push(s); // v3.0.6 需求3 → R3.5（注意：在 fund-nature-check / 兜底 else 之前命中，不漂 R4/R2）
    } else if (s.category === 'builtin-fixed' && fc === 'fund-nature-check') {
      r4.push(s);
    } else if (s.category === 'builtin-fixed' && fc === 'platform-order' && sub === 'fund-transfer-backfill') {
      // v3.1.1：R5s2 的执行身份必须与全局日期策略的 canonical owner 是同一条记录。
      // main 已对伪内置保留签名和重复 owner fail-closed；这里再防御一次，绝不把非 owner
      // 场景送入 R5s2，也不让它落入 R2 兜底。
      if (
        !enforceFundTransferOwner
        || (
          fundTransferOwnerScenarioId !== null
          && fundTransferOwnerScenarioId !== undefined
          && String(s.id) === String(fundTransferOwnerScenarioId)
        )
      ) {
        r5s2.push(s);
      }
    } else if (s.category === 'builtin-fixed' && fc === 'platform-order' && sub === 'platform-inbound-cleanup') {
      r5s3.push(s);
    } else if (s.category === 'builtin-fixed' && fc === 'platform-order' && sub === 'refund-order-backfill') {
      r5s4.push(s);
    } else {
      r2.push(s); // 其余（含无 funcCategory 的 builtin-fixed + 所有 C1/C2/C3）→ R2
    }
  }

  return { dbsChargeFundCheck, r2, r4, r5s2, r5s3, r5s4 };
}

/**
 * 从「当前最新 bankRows」重建 modifiedRows / unmatchedRows（🔴 关键：不用 dispatcher 的过时浅拷贝）。
 *
 *   - modifiedRows：bankRows 中「被任一轮实际改过至少一列」的行，数据列取当前最新值（经全部轮次）。
 *     · 若该行也被 R2 命中过：把 dispatcher 浅拷贝里的 `_` 前缀命中元数据嫁接过来（排除 _rowId/_modifiedColumns）。
 *     · R4/R5 改的非 R2 命中行：进 modifiedRows、标黄对应列，但不带 R2 命中元数据
 *       （符合「不进 N5 命中场景行报表」——N5 报表只认 R2 元数据行）。
 *     · _modifiedColumns：跨轮合并后的 Set（标黄来源；必须是 Set，见文件头说明）。
 *   - unmatchedRows：bankRows 中「未被任何轮实际改过列」的行（保留原始顺序 + 原始字段）。
 *
 * R2 dispatcher 内部仍可「锁定但不改值」（用于 first-match-wins 防止后续 R2 场景重复消费），
 * 但导出层的「命中场景」sheet 只展示实际发生字段变更的行。同值 no-op 或仅有异常说明的行不进入 modifiedRows；
 * 若同一行后续被 R4/R5 实际改写，且该行同时带 R2 命中元数据，仍会进入 modifiedRows 并继续嫁接元数据。
 *
 * 行数守恒：hasChangedColumns 与 !hasChangedColumns 互否且全覆盖 → modifiedRows.length + unmatchedRows.length === bankRows.length。
 *
 * @param {Array<Object>} bankRows 经全部轮次原地演化后的银行行
 * @param {Map<string|number, Set<string>>} modColsByRowId rowId → 被改列集合
 * @param {Map<string|number, Object>} r2HitByRowId rowId → R2 dispatcher 浅拷贝命中行（含 `_` 元数据）
 * @returns {{ modifiedRows: Array<Object>, unmatchedRows: Array<Object> }}
 */
function hasActualFieldChanges(modColsByRowId, row) {
  const columns = modColsByRowId.get(row._rowId);
  return !!(columns && columns.size > 0);
}

function buildOutputRows(bankRows, modColsByRowId, r2HitByRowId, decodedColsByRowId = new Map()) {
  // v3.0.14：导出判定只认至少一个字段实际变化；空 Set、锁定 no-op、仅异常说明均不算命中。
  const hasChangedColumns = (r) => hasActualFieldChanges(modColsByRowId, r);

  const modifiedRows = bankRows
    .filter(hasChangedColumns)
    .map((r) => {
      const out = { ...r }; // 当前最新行数据（经全部轮次）
      const r2hit = r2HitByRowId.get(r._rowId);
      if (r2hit) {
        // 把 R2 命中元数据嫁接过来（仅 `_` 前缀；排除 _rowId / _modifiedColumns）
        for (const k of Object.keys(r2hit)) {
          if (k.startsWith('_') && !META_EXCLUDE_KEYS.has(k)) {
            out[k] = r2hit[k];
          }
        }
      }
      // 跨轮合并后的标黄列：必须是 Set（exceljs-writer 标黄依赖 .size / .has；与 dispatcher 产出一致）。
      out._modifiedColumns = new Set(modColsByRowId.get(r._rowId) || []);
      // v3.2.22：改写列里当前值为已解码文本的列（见 decodedColsByRowId）；为空时不加。
      const decodedColumns = decodedColsByRowId.get(r._rowId);
      if (decodedColumns && decodedColumns.size > 0) out._decodedModifiedColumns = new Set(decodedColumns);
      return out;
    });

  const unmatchedRows = bankRows.filter((r) => !hasChangedColumns(r));

  return { modifiedRows, unmatchedRows };
}

/**
 * 5 轮对账编排器：顺序 R1 → R2 → R3 → R4 → R5（bankRows 同一组引用原地演化）。
 *
 * @param {Object} params
 * @param {Array<Object>} params.bankRows 银行对账单行（含 _rowId 全局唯一键；R1→R5 原地演化）
 * @param {Array<Object>} params.gwRows   大小写敏感 Channel 预筛的网关行（供 C3 外全部轮次）
 * @param {Array<Object>} [params.c3GwRows] C3 专用网关候选；缺省回退到 gwRows
 * @param {Array<Object>} params.scenarios 已 enabled 过的场景集合（caller 过滤）
 * @param {Object} [params.deps] dispatcher 双维调度可选依赖（{ channelsRepo, db }）；不传 → R2 走单维 first-match-wins
 * @param {Object} [params.refundContext] R5 场景4 退款回填引擎入参（{ refundOrderRows, depositRows }）；
 *   本轮（Layer 1）上游恒注入空 refundOrderRows → 引擎空入参返回空，不影响 R1-R5 既有行为。
 * @param {Object} [params.fundTransferReconContext] R5s2-recon 与 Payment 共用的调拨派生工作副本
 *   （{ reconRows }）。Payment 开启时强制走本来源，并先于 R5s2-recon 消费。
 * @param {Object} [params.fundTransferAuditContext] v3.1.1：M2M 调拨侧独立只读审计入参（{ reconRows }）。
 *   只在 R1-R5 全部完成后传给检测器，绝不进入 R5 写入引擎；缺省时兼容回退 fundTransferReconContext.reconRows。
 * @param {Object} [params.dispatchReconContext] v3.0.6 需求3：R3.5「DBS-Charge 资金校验」引擎入参
 *   （{ dispatchReconRows }）；数据源同为调拨对账单派生表（linked_fund_transfer_recon），但语义独立于需求2 —
 *   DBS-Charge 总需调拨对账单，**不受**需求2 reconSourceMid 开关控制，故 bank-statement:run 单独 structuredClone
 *   注入。gating = dbsChargeFundCheck 桶非空（场景 enabled）。缺省 / 空 → R3.5 no-op（不抛、不改行）。
 * @param {Map<string,string>} [params.fundTransferAccountMappingMap] v3.2.22 账户映射（链接表账户号 → 清结算系统银行账号）。
 *   只传给 R5s2 网关来源，以及 R5s2 走网关来源时多对多检测器的网关侧补跑（调拨来源在派生 big_account 时已映射）；
 *   缺省 / 非 Map = 不映射。
 * @param {(context: { bankRows: Array<Object>, targetAccountsByTradeType: Map<string, Set<string>> }) => Array<Object>}
 *   [params.fundTransferChannelMissingDiagnosticSource] v3.2.22 读取按渠道读池时被滤掉的网关调拨行（调用方用
 *   r5-fund-transfer-backfill.readR5MappedChannelDiagnosticRows 包装）。只原样交给 R5s2 网关来源引擎，由引擎在方向配置
 *   通过校验后以当时的银行行（前序轮次可能改写银行行字段）与按方向收集的映射目标账号调用一次；结果只做缺渠道告警，
 *   不进 gwRows / c3GwRows，任何轮次都不拿它匹配或改写；缺省 = 不读。
 * @returns {{
 *   modifiedRows: Array<Object>,
 *   unmatchedRows: Array<Object>,
 *   modifications: Array<Object>,
 *   errorReport: Array<Object>,
 *   stats: Object,
 *   platformCleanupRows: Array<Object>,
 *   refundBackfillRows: Array<Object>,
 *   refundUnmatchedRows: Array<Object>,
 *   rounds: Object
 * }}
 */
// v3.0.8 需求3（运行不阻塞，🔴 资金红线·只改控制流）：runReconciliation 改 async + 在「轮次边界」插
//   `await yieldTick(round)` 让出事件循环 + 上报进度。**轮次顺序、各引擎入参、数据匹配/派生逻辑零改动**——
//   仅在 R1→R2(dispatcher)→R3.5→R4→R5(s2/s2b/s3/s4) 各轮 *执行之后* 让出一次（结果 golden 字节不变）。
//   onProgress 为可选回调（main.js handler 注入 forwarder；测试/脚本不传 → yieldTick 仅 setImmediate 让出、不上报）。
async function runReconciliation({
  bankRows,
  gwRows,
  c3GwRows,
  scenarios,
  deps,
  refundContext,
  fundTransferReconContext,
  fundTransferAuditContext,
  dispatchReconContext,
  fundTransferAccountMappingMap,
  fundTransferChannelMissingDiagnosticSource,
  fundTransferDatePolicy,
  initialWarnings,
  onProgress
} = {}) {
  if (!Array.isArray(bankRows)) {
    throw new Error('runReconciliation: bankRows 必须是数组');
  }
  const safeGwRows = Array.isArray(gwRows) ? gwRows : [];
  // v3.2.22：账户映射缺省 / 非 Map → 空 Map（不映射，与改动前口径一致）。
  const safeAccountMappingMap = fundTransferAccountMappingMap instanceof Map
    ? fundTransferAccountMappingMap
    : new Map();
  // v3.0.23：仅 R2/C3 使用 trim+NOCASE 的候选预筛池；旧调用缺省时保持原 gwRows 行为。
  const safeC3GwRows = Array.isArray(c3GwRows) ? c3GwRows : safeGwRows;
  // v3.0.8 需求3：轮次边界让出 + 进度上报。onProgress 异常吞掉（绝不影响对账结果）；
  //   只 await setImmediate（事件循环让出，使渲染进程消息循环得以处理 → 窗口不再「未响应」）。
  //   🔴 不在引擎内部调用、不在数据准备中途调用——只在「整轮完成」的安全点让出，无并发改写 bankRows 风险。
  const yieldTick = async (round) => {
    if (typeof onProgress === 'function') {
      try { onProgress({ round }); } catch (_e) { /* swallow — 进度上报失败不影响对账 */ }
    }
    await new Promise((r) => setImmediate(r));
  };
  const hasResolvedFundTransferPolicy = !!(
    fundTransferDatePolicy
    && typeof fundTransferDatePolicy === 'object'
    && !Array.isArray(fundTransferDatePolicy)
  );
  const resolvedFundTransferDatePolicy = hasResolvedFundTransferPolicy
    ? Object.freeze({
      // 只有显式 boolean false 才能关闭日期门禁；缺失/非法值按安全默认“启用”处理。
      // 正常生产路径由 main resolver 保证类型，这里是编排器防御边界，避免部分对象意外放宽候选。
      enabled: typeof fundTransferDatePolicy.enabled === 'boolean'
        ? fundTransferDatePolicy.enabled
        : true,
      toleranceDays: Number.isInteger(fundTransferDatePolicy.toleranceDays)
        && fundTransferDatePolicy.toleranceDays >= 1
        && fundTransferDatePolicy.toleranceDays <= 999
        ? fundTransferDatePolicy.toleranceDays
        : 1,
      ownerScenarioId: fundTransferDatePolicy.ownerScenarioId ?? null,
      signature: fundTransferDatePolicy.signature || ''
    })
    : Object.freeze({
      enabled: true,
      toleranceDays: 1,
      ownerScenarioId: null,
      signature: ''
    });
  const {
    dbsChargeFundCheck: dbsChargeBucket,
    r2: r2Bucket, r4: r4Bucket, r5s2: r5s2Bucket, r5s3: r5s3Bucket, r5s4: r5s4Bucket
  } = bucketScenarios(scenarios, {
    enforceFundTransferOwner: hasResolvedFundTransferPolicy,
    fundTransferOwnerScenarioId: resolvedFundTransferDatePolicy.ownerScenarioId
  });

  // ===== 跨轮累积器 =====
  const modColsByRowId = new Map(); // rowId -> Set<column>（标黄来源，跨 5 轮合并）
  // v3.2.22（🔴 资金红线·导出保真）：rowId -> 当前值为已解码文本的改写列（场景写入的值来自银行行字段或用户配置，见
  //   scenario-engines.scenarioWritesDecodedValues），按同一行同一列最后一次改写判断。改写过、不在其中的列，当前值来自
  //   链接表单元格（v3.2.22 之前经流式导入落库的旧记录可能保留 `_xHHHH_` 转义原文）：R5s2 映射回填据此判断银行账号能否
  //   确认。导出不再按来源区分，一律按已解码文本编码（链接表各导入路径自 v3.2.22 起都落库已解码文本，见 exceljs-writer
  //   encodeBankRowCellValue）。
  const decodedColsByRowId = new Map();
  const mergeMods = (mods, isDecoded = null) => {
    for (const m of mods || []) {
      if (!m || m.rowId === undefined || m.rowId === null) continue;
      if (!modColsByRowId.has(m.rowId)) modColsByRowId.set(m.rowId, new Set());
      modColsByRowId.get(m.rowId).add(m.column);
      if (typeof isDecoded === 'function' && isDecoded(m)) {
        if (!decodedColsByRowId.has(m.rowId)) decodedColsByRowId.set(m.rowId, new Set());
        decodedColsByRowId.get(m.rowId).add(m.column);
      } else if (decodedColsByRowId.has(m.rowId)) {
        decodedColsByRowId.get(m.rowId).delete(m.column);
      }
    }
  };
  // 银行行该列当前值是否被前序场景改写过（不论是否已解码，退款特征值匹配用：C1 复制数值单元格时转成文本并记为已解码）
  const isRewrittenBankValue = (row, column) => {
    const columns = modColsByRowId.get(row && row._rowId);
    return Boolean(columns && columns.has(column));
  };
  const isRawRewrittenBankValue = (row, column) => {
    const rowId = row && row._rowId;
    const columns = modColsByRowId.get(rowId);
    if (!(columns && columns.has(column))) return false;
    const decoded = decodedColsByRowId.get(rowId);
    return !(decoded && decoded.has(column));
  };
  const warningIdentity = (warning) => [
    warning && warning.scenarioId,
    warning && warning.rowId,
    warning && warning.code,
    warning && warning.message
  ].map((value) => (value === null || value === undefined ? '' : String(value))).join('\u0000');
  const initialWarningKeys = new Set();
  const normalizedInitialWarnings = [];
  for (const warning of Array.isArray(initialWarnings) ? initialWarnings : []) {
    if (!warning || typeof warning !== 'object') continue;
    const key = warningIdentity(warning);
    if (initialWarningKeys.has(key)) continue;
    initialWarningKeys.add(key);
    normalizedInitialWarnings.push({ ...warning });
  }
  // 汇总 errorReport；配置 resolver 告警必须排在各引擎告警之前。只去除配置告警自身及其与
  // 引擎结果的精确重复，不改变既有引擎之间的 warning 数量/顺序（R4 golden 契约）。
  const allWarnings = [...normalizedInitialWarnings];
  // 逐条追加（不用展开运算符）：各轮告警可能随行数线性增长（如逐行的转义同值告警），大批量时展开会超出函数参数上限。
  const appendWarnings = (warnings) => {
    for (const warning of warnings || []) allWarnings.push(warning);
  };
  const allMods = [];     // 汇总 modifications（带 _round 标记便于审计）

  // v3.2.15：自带写死场景的「适用银行渠道」对独立分桶的 R4、退款回填同样生效，与 R2 dispatcher 同口径
  //   （v2.1.13 D-3：空列表 = 全部）。返回 null 表示不限定；与 R2 一致，仅双维调度（有渠道仓储）时按渠道过滤。
  //   行 → 渠道映射在首次需要时建一次。
  let rowMatchedChannelMap = null;
  const applicableBankRowsOf = (scenario) => {
    const applicableChannelIds = scenario && scenario._applicableChannelIds;
    if (!Array.isArray(applicableChannelIds) || applicableChannelIds.length === 0) return null;
    if (!(deps && deps.channelsRepo && deps.db)) return null;
    if (!rowMatchedChannelMap) rowMatchedChannelMap = buildRowMatchedChannelMap(bankRows, deps);
    return filterRowsByApplicableChannels(bankRows, applicableChannelIds, rowMatchedChannelMap);
  };

  // ===== R1：reconid 1v1 匹配（不改字段，仅得 matchedGwRows）=====
  const r1 = runRound1ReconIdMatch(bankRows, safeGwRows);
  appendWarnings(r1.warnings); // r1.modifications 恒空，不并入 allMods
  await yieldTick('R1'); // 轮次边界让出（R1 已完成，进 R2 前）

  // ===== R2：现有 dispatcher（原地改 bankRows）=====
  //   只取它的 modifications / errorReport / stats + modifiedRows 的命中元数据；忽略其数据列浅拷贝（R4/R5 后会过时）。
  let r2 = { modifiedRows: [], unmatchedRows: [], modifications: [], errorReport: [], stats: {} };
  if (r2Bucket.length) {
    r2 = runAllScenarios(bankRows, safeC3GwRows, r2Bucket, deps);
  }
  const decodedR2ScenarioIds = new Set(r2Bucket.filter(scenarioWritesDecodedValues).map((scenario) => scenario.id));
  const isDecodedR2Modification = (m) => decodedR2ScenarioIds.has(m.scenarioId);
  mergeMods(r2.modifications, isDecodedR2Modification);
  appendWarnings(r2.errorReport);
  // v3.2.22：值为已解码文本的改写标 _valueDecoded（随改写记录留痕；导出一律按已解码文本编码）。
  for (const m of r2.modifications || []) {
    allMods.push(isDecodedR2Modification(m) ? { ...m, _round: 'R2', _valueDecoded: true } : { ...m, _round: 'R2' });
  }
  // 留 R2 命中元数据：rowId -> dispatcher 浅拷贝行（含 _hitScenarioId / _hitScenarioName / _modifiedColumns 等）
  const r2HitByRowId = new Map((r2.modifiedRows || []).map((r) => [r._rowId, r]));
  await yieldTick('R2'); // 轮次边界让出（R2 dispatcher 已完成，进 R3.5 前）

  // ===== R3：占位 no-op（透传全量银行行）=====
  //   r3BankRows = bankRows（同一组引用）；R4/R5 直接对全量行操作。

  // ===== R3.5：DBS-Charge 资金校验（🔴 v3.0.6 需求3；R3 后 R4 前；改 ReconciliationId + FundType）=====
  //   先用调拨对账单给 DBS 银行行赋 ReconciliationId 并归并同组 FundType=Charge（步骤1），再用网关 amount/currency
  //   精确判定哪些转 outbound（步骤2）。落 R4 前的理由：DBS 行的 ReconciliationId/FundType 在进 R4 时已定稿，
  //   bankRows 同一引用原地演化 → R3.5 改完 R4 接着用（先改 ReconciliationId/FundType 再进 R4，叠加链跨轮保留：
  //   R3.5 置 outbound 的 DBS 行进 R4 后 hx-out 可续改 outbound→HX-out）。dispatchReconContext 不受需求2 开关控制。
  let dbsChargeChangedCount = 0;
  if (dbsChargeBucket.length) {
    const cfg = dbsChargeBucket[0].config || {};
    const dispRows = (dispatchReconContext && dispatchReconContext.dispatchReconRows) || [];
    const r35 = runDbsChargeFundCheck(safeGwRows, bankRows, dispRows, {
      config: cfg,
      fundTransferDatePolicy: resolvedFundTransferDatePolicy
    });
    mergeMods(r35.modifications);
    appendWarnings(r35.warnings);
    for (const m of r35.modifications || []) allMods.push({ ...m, _round: 'R3.5' });
    dbsChargeChangedCount = (r35.modifications || []).length;
  }
  await yieldTick('R3.5'); // 轮次边界让出（R3.5 DBS-Charge 已完成，进 R4 前）

  // ===== R4：资金性质校验（🔴，完整 exactRows × 全量 bank 严格 1:1，改 FundType）=====
  let r4ChangedCount = 0;
  // v3.0.23 增补：保留全部严格匹配关系（含 FundType 同值 no-op），供 R5 精确识别已由 R4
  // AchReturn 网关确认的具体银行行；与 modifications 分离，避免伪造改值和标黄。
  let r4MatchedPairs = [];
  if (r4Bucket.length) {
    // v3.2.15：各 R4 子场景只处理其「适用银行渠道」内的银行行（同名子场景以最后一条为准，与 enabledR4Rules 一致）。
    const applicableBankRowsBySubCategory = new Map();
    for (const scenario of r4Bucket) {
      const subCategory = String((scenario.config && scenario.config.subCategory) ?? '').trim();
      const applicableRows = applicableBankRowsOf(scenario);
      if (applicableRows) applicableBankRowsBySubCategory.set(subCategory, new Set(applicableRows));
      else applicableBankRowsBySubCategory.delete(subCategory);
    }
    // v3.0.23：R4 自己按固定 TradeType + 账号/币种/金额/方向筛选，不再受 R1 仅 ReconID 预配对结果限制。
    const r4 = runRound4FundNatureCheck(safeGwRows, bankRows, r4Bucket, { applicableBankRowsBySubCategory });
    mergeMods(r4.modifications);
    appendWarnings(r4.warnings);
    for (const m of r4.modifications || []) allMods.push({ ...m, _round: 'R4' });
    r4ChangedCount = (r4.modifications || []).length;
    r4MatchedPairs = Array.isArray(r4.matchedPairs) ? r4.matchedPairs : [];
  }
  await yieldTick('R4'); // 轮次边界让出（R4 资金性质校验已完成，进 R5 前）

  // ===== R5 场景2b：Payment 先跑（v3.1.7，资金红线）=====
  const r5s2Options = r5s2Bucket.length ? (r5s2Bucket[0].config || {}) : {};
  const paymentOptions = r5s2Options.paymentOfflineBackfill;
  const paymentOfflineEnabled = !!(paymentOptions && paymentOptions.enabled === true);
  const sharedReconRows = (fundTransferReconContext && fundTransferReconContext.reconRows) || [];
  // “是否被使用”只属于单次 run 工作副本。无论数据库 raw_json 中是否残留旧值，
  // Payment 与后续 R5s2-recon 开始前都统一恢复为空，运行态不写回持久表。
  resetFundTransferReconUsage(sharedReconRows);
  let r5s2bBackfilledCount = 0;
  let r5s2bMatchedCount = 0;
  let paymentOfflineMatchedPairs = [];
  const paymentConsumedBankRowIds = new Set();
  if (r5s2Bucket.length && paymentOfflineEnabled) {
    if (r5s2Options.reconSourceMid === false) {
      allWarnings.push({
        rowId: null,
        engine: 'r5-payment-offline-allocation-backfill',
        scenario: 'Payment线下调拨订单回填处理',
        code: 'payment-offline-forced-recon-source',
        message: 'Payment已开启，R5数据来源已强制切换为中台调拨派生表'
      });
    }
    const paymentResult = runRound5PaymentOfflineAllocationBackfill(
      bankRows,
      sharedReconRows,
      {
        bigAccount: paymentOptions.bigAccount,
        bankChannel: paymentOptions.bankChannel,
        region: paymentOptions.region
      }
    );
    // v3.2.22：在并入 Payment 自己的改写前，为每个配对记下其银行行此前已被改写的列（列名数组，可序列化），随配对留痕。
    //   核对页「银行行-原始」与原对账ID 是 Payment 写入前的快照，导出一律按已解码文本编码（见 exceljs-writer.js
    //   appendPaymentOfflineSheets）。
    for (const pair of paymentResult.matchedPairs || []) {
      const rowId = pair && pair.bankRow ? pair.bankRow._rowId : undefined;
      pair.modifiedColumnsBeforePayment = Array.from(modColsByRowId.get(rowId) || []);
      // 其中当前值为已解码文本的列（C1 / C2 / C3 自定义值等写入），同样按银行原值口径编码。
      pair.decodedColumnsBeforePayment = Array.from(decodedColsByRowId.get(rowId) || []);
    }
    mergeMods(paymentResult.modifications);
    appendWarnings(paymentResult.warnings);
    for (const modification of paymentResult.modifications || []) {
      allMods.push({ ...modification, _round: 'R5s2b' });
    }
    for (const rowId of paymentResult.usedBankRowIds || []) {
      if (rowId !== undefined && rowId !== null) paymentConsumedBankRowIds.add(rowId);
    }
    paymentOfflineMatchedPairs = paymentResult.matchedPairs || [];
    r5s2bMatchedCount = paymentOfflineMatchedPairs.length;
    r5s2bBackfilledCount = (paymentResult.modifications || []).length;
  }
  await yieldTick('R5s2b');

  // ===== R5 场景2：Payment 之后运行普通调拨回填 =====
  let r5s2BackfilledCount = 0;
  // v3.2.22：仅 R5s2 实际走网关来源且方向配置有效时，多对多检测器才按映射后账号补跑网关侧（其余轮次按原 merchantid，不受映射影响）。
  let detectorGatewayAccountMappingMap = null;
  if (r5s2Bucket.length) {
    const useMidReconTable = paymentOfflineEnabled || r5s2Options.reconSourceMid !== false;
    if (useMidReconTable) {
      const r5ReconResult = runRound5FundTransferReconBackfill(sharedReconRows, bankRows, {
        directions: r5s2Options.directions,
        fundTransferDatePolicy: resolvedFundTransferDatePolicy,
        excludeBankRowIds: paymentConsumedBankRowIds
      });
      mergeMods(r5ReconResult.modifications);
      appendWarnings(r5ReconResult.warnings);
      for (const modification of r5ReconResult.modifications || []) {
        allMods.push({ ...modification, _round: 'R5s2-recon' });
      }
      r5s2BackfilledCount = (r5ReconResult.modifications || []).length;
    } else {
      const r5GatewayResult = runRound5FundTransferBackfill(safeGwRows, bankRows, {
        directions: r5s2Options.directions,
        fundTransferDatePolicy: resolvedFundTransferDatePolicy,
        // v3.2.22（🔴 资金红线）：网关来源与调拨来源共用账户映射，网关 merchantid 先映射再匹配。
        accountMappingMap: safeAccountMappingMap,
        // 只读诊断：池外网关调拨行由引擎在方向配置通过校验后按 R5 当时的银行行惰性读取，只产生缺渠道告警，不参与匹配。
        channelMissingDiagnosticSource: typeof fundTransferChannelMissingDiagnosticSource === 'function'
          ? fundTransferChannelMissingDiagnosticSource
          : undefined,
        // 前序场景按链接表原文改写的银行账号含 `_xHHHH_` 写法时无法确认真实账号，不按映射目标匹配（见引擎）。
        isRawRewrittenBankValue
      });
      // 方向配置非法时引擎整轮跳过（未建池），检测器不按映射补跑；原账号审计照常。
      if (r5GatewayResult.directionsValid === true) detectorGatewayAccountMappingMap = safeAccountMappingMap;
      mergeMods(r5GatewayResult.modifications);
      appendWarnings(r5GatewayResult.warnings);
      for (const modification of r5GatewayResult.modifications || []) {
        allMods.push({ ...modification, _round: 'R5s2' });
      }
      r5s2BackfilledCount = (r5GatewayResult.modifications || []).length;
    }
  }
  await yieldTick('R5s2');

  // ===== R5 场景3：生成剔除行（一般不改银行行）=====
  let platformCleanupRows = [];
  if (r5s3Bucket.length) {
    const opt = r5s3Bucket[0].config || {};
    const r5b = runRound5PlatformInboundCleanup(safeGwRows, bankRows, {
      gwTradeType: opt.gwTradeType,
      excludeFundType: opt.excludeFundType
    });
    mergeMods(r5b.modifications); // 恒空，保留对称性
    appendWarnings(r5b.warnings);
    for (const m of r5b.modifications || []) allMods.push({ ...m, _round: 'R5s3' });
    platformCleanupRows = r5b.cleanupRows || [];
  }
  await yieldTick('R5s3'); // 轮次边界让出（R5 场景3 剔除已完成，进 R5s4 前）

  // ===== R5 场景4：中台退款订单回填（🔴 数据隔离 —— 只读 bankRows，不改任何字段、不产 modifications）=====
  //   独立产出双 sheet 模板行集合（backfillRows / unmatchedRows），引擎内部维护独立的
  //   usedBankRowId / usedRefundId（与场景2/3 不串池）；本轮不并入 modColsByRowId、不 mergeMods
  //   → 行数守恒 modifiedRows + unmatchedRows === bankRows.length 不受影响。
  //   isFundTypeChanged：判定某银行行 FundType 是否已被 R4 改写（✅PRD Q2，被改写的 Ach Return 不再入回填池）。
  //     来源是跨轮累积的 modColsByRowId（R4 record('FundType') 后该行 rowId 的列集合含 'FundType'）。
  //   r1Pairs：R1 真实 1v1 配对；退款引擎只移出 TradeType=AchReturn 的具体 pair.bankRow，不按 reconid 扩散。
  //   r4MatchedPairs：R4 完整严格配对（含同值 no-op）；退款引擎只移出 subCategory=ach-return 的
  //     具体 pair.bankRow，关闭“R4 已匹配但未改值，R5 不知情”的血缘缺口。
  let refundBackfillRows = [];
  let refundUnmatchedRows = [];
  // OPEN-7（T5b-1）：R5 退款引擎冒泡的「以入金表为来源、回填成功」命中 BizId 去重数组（T5b-2 export 阶段消费）。
  let refundHitDepositBizIds = [];
  if (r5s4Bucket.length) {
    const refundScenarioConfig = r5s4Bucket[0].config || {};
    const isFundTypeChanged = (rowId) => {
      const cols = modColsByRowId.get(rowId);
      return !!(cols && cols.has('FundType'));
    };
    const r5d = runRound5RefundOrderBackfill(
      // v3.2.15：退款回填只处理其「适用银行渠道」内的银行行。
      applicableBankRowsOf(r5s4Bucket[0]) || bankRows,
      (refundContext && refundContext.refundOrderRows) || [],
      (refundContext && refundContext.depositRows) || [],
      {
        isFundTypeChanged,
        r1Pairs: r1.pairs,
        r4MatchedPairs,
        bankPaymentSerialFuzzyMatchEnabled: refundScenarioConfig.bankPaymentSerialFuzzyMatchEnabled === true,
        // v3.2.27：S4 日期窗上限（原样透传，引擎负责缺省 21 / 无效回退 21 并提示）。
        s4ToleranceDays: refundScenarioConfig.s4ToleranceDays,
        // v3.2.28：「根据特征值匹配」——开关按 === true（老库缺键 = 关闭）；特征值与规则原样透传，引擎负责校验与无效提示。
        featureValueMatchEnabled: refundScenarioConfig.featureValueMatchEnabled === true,
        featureValues: refundScenarioConfig.featureValues,
        featureValueMatchRule: refundScenarioConfig.featureValueMatchRule,
        // 前序场景改写的银行取值是数值的标准写法时，显示原文无从确认，特征值匹配按数值单元格处理（见引擎）
        isRewrittenBankValue
      }
    );
    appendWarnings(r5d.warnings); // 不 mergeMods（场景4 不改 bankRows，modifications 恒空）
    refundBackfillRows = r5d.backfillRows || [];
    refundUnmatchedRows = r5d.unmatchedRows || [];
    refundHitDepositBizIds = r5d.hitDepositBizIds || []; // OPEN-7（T5b-1）透传
  }
  await yieldTick('R5s4'); // 轮次边界让出（R5 场景4 退款回填已完成，进 M2M 异常说明检测前）

  // ===== v3.0.12 功能1 / v3.0.14 收窄：多对多异常说明检测（🔴 资金红线·纯只读）=====
  //   R5 全部跑完、bankRows 定稿后，只对「至少一个字段实际变化」的银行行检测「银行 ↔ 网关 / 调拨」多对多
  //   （现有引擎遇多对多
  //   只发 multi-bank-match-backfill 警告就静默取 cand[0] 回填，人工无从感知）→ 汇总进「命中场景」异常说明列。
  //   锁定 no-op / 未改值行不进入检测器，不能因异常说明被提升为命中；实际改值行的异常说明仍保留。
  //   🔴 检测器不 mergeMods、不进 modColsByRowId、不改任何 bankRow 字段 → modifiedRows + unmatchedRows
  //   === bankRows.length 行数守恒不受影响（属只读审计增强，与 R1-R5 回填值/派生口径完全解耦）。
  //   actuallyModifiedBankRows = 最终态实际改值行；gwRows = safeGwRows（恒可用）；调拨审计优先读取独立
  //   fundTransferAuditContext.reconRows。该 context 只在此处读取，绝不进入上方 R5 写入引擎；
  //   旧调用未提供 audit context 时才兼容回退 fundTransferReconContext.reconRows。
  const hasDedicatedAuditReconRows = !!(
    fundTransferAuditContext
    && Object.prototype.hasOwnProperty.call(fundTransferAuditContext, 'reconRows')
  );
  const detectorReconRows = hasDedicatedAuditReconRows
    ? fundTransferAuditContext.reconRows
    : ((fundTransferReconContext && fundTransferReconContext.reconRows) || []);
  // v3.1.1：审计时间窗口与写入引擎共享 main 已解析的不可变 policy，不再依赖 R5s2
  // 是否启用。日期关闭时检测器完全跳过日期；方向仍保持既有宽口径，只读不写。
  const actuallyModifiedBankRows = bankRows.filter((row) => hasActualFieldChanges(modColsByRowId, row));
  const manyToManyReviewRows = detectFundTransferManyToMany(actuallyModifiedBankRows, safeGwRows, detectorReconRows, {
    dateMatchEnabled: resolvedFundTransferDatePolicy.enabled,
    dateToleranceDays: resolvedFundTransferDatePolicy.toleranceDays,
    fundTransferDatePolicy: resolvedFundTransferDatePolicy,
    // v3.2.22：网关侧先按原 merchantid 检测；R5s2 走网关来源时再按映射后账号补跑 R5s2 网关池（调拨侧 big_account 派生时已映射）。
    accountMappingMap: detectorGatewayAccountMappingMap,
    isRawRewrittenBankValue
  }).reviewRows;
  await yieldTick('M2M'); // 轮次边界让出（M2M 异常说明检测已完成，进 buildOutputRows 前；上游 R5s4+detector 不再挤成同步块）

  // ===== 构造输出：从「当前最新 bankRows」重建（不用 dispatcher 过时浅拷贝）=====
  const { modifiedRows, unmatchedRows } = buildOutputRows(
    bankRows,
    modColsByRowId,
    r2HitByRowId,
    decodedColsByRowId
  );

  // v3.0.7 需求1a：按「渠道-地区」聚合命中行（行数 + 去重场景名），供 renderer 状态框「已处理」分支展示。
  //   纯只读聚合（不改任何匹配/派生），口径与 channel-enum-repository.extractChannelRegionCombos 单行逻辑同源。
  const channelRegionHits = buildChannelRegionHits(modifiedRows, allMods);

  const finalWarnings = allWarnings.filter((warning, index) => (
    index < normalizedInitialWarnings.length
    || !initialWarningKeys.has(warningIdentity(warning))
  ));

  return {
    modifiedRows,
    unmatchedRows,
    modifications: allMods,
    errorReport: finalWarnings,
    stats: {
      ...(r2.stats || {}),
      // self-review B：用最终分区计数覆盖 r2.stats 的 R2 作用域值（hitRowCount/unmatchedRowCount/warningCount/
      //   totalRows 原为 R2-only，不含 R4/R5）。状态框「已处理 N 行命中」(renderer pr.hitRowCount) 据此显示，
      //   须反映全部 5 轮的最终结果，否则会少计 R4/R5 改写行、多计 unmatched。
      totalRows: bankRows.length,
      hitRowCount: modifiedRows.length,
      // v3.0.7 需求1a：状态框「已处理」分支按 渠道-地区 分组展示命中行数与场景名（空集 → []，renderer 据此回退旧格式）
      channelRegionHits,
      unmatchedRowCount: unmatchedRows.length,
      warningCount: finalWarnings.length,
      r1Matched: r1.matchedGwRows.length,
      // v3.0.6 需求3：R3.5 DBS-Charge 改写行数（ReconciliationId + FundType modifications 总数）
      dbsChargeChangedCount,
      r4ChangedCount,
      r5s2BackfilledCount,
      // Payment 同值命中也会消费双方，但不会产生 modification；匹配数与实际改写数必须分开统计。
      r5s2bMatchedCount,
      r5s2bBackfilledCount,
      r5s3CleanupCount: platformCleanupRows.length,
      r5s4BackfilledCount: refundBackfillRows.length,
      // v3.0.7 需求A：供 renderer 状态框判断是否显示该行（启用即显示，含 0 条）。
      //   bucket 非空 ⟺ 对应 builtin 场景启用（bucketScenarios 仅收已启用的 builtin-fixed 场景）。
      //   🔴 纯只读标志位，不参与任何对账/匹配/派生/金额判定。
      r5s3Enabled: r5s3Bucket.length > 0,
      r5s4Enabled: r5s4Bucket.length > 0,
      // v3.0.12 功能1 / v3.0.14 收窄：实际改值行中的多对多异常说明数（🔴 只读统计，不参与对账/匹配/派生）
      manyToManyReviewCount: manyToManyReviewRows.length
    },
    platformCleanupRows,
    refundBackfillRows,
    refundUnmatchedRows,
    // OPEN-7（T5b-1）：退款回填命中 BizId 去重数组（T5b-2 在 main.js export 阶段查命中标记 + 注入跨期提醒；无 R5s4 / 无桥接命中 → []）
    refundHitDepositBizIds,
    // v3.0.4 块 F 修订 R2 Q14：Payment线下调拨匹配对（导出 3 核对 sheet 数据源；未勾选/无命中时 []）
    paymentOfflineMatchedPairs,
    // v3.0.12 功能1 / v3.0.14 收窄：实际改值行中的多对多异常说明（{ row, note }；导出阶段并入「命中场景」；空 → []）
    manyToManyReviewRows,
    rounds: {
      r1: { matched: r1.matchedGwRows.length },
      r2: {
        hitRowCount: (r2.stats && r2.stats.hitRowCount) || 0,
        scenarioHitCount: (r2.stats && r2.stats.scenarioHitCount) || 0
      },
      // v3.0.6 需求3：R3.5 DBS-Charge 资金校验轮次统计
      r35: { changed: dbsChargeChangedCount },
      r4: { changed: r4ChangedCount },
      r5s2: { backfilled: r5s2BackfilledCount },
      // v3.1.7：matched 含同值消费，backfilled 仅实际改写。
      r5s2b: { matched: r5s2bMatchedCount, backfilled: r5s2bBackfilledCount },
      r5s3: { cleanup: platformCleanupRows.length },
      r5s4: { backfilled: refundBackfillRows.length }
    }
  };
}

module.exports = {
  runReconciliation,
  bucketScenarios,
  buildOutputRows,
  // v3.0.7 需求1a：渠道-地区 命中聚合（供单测直接断言；状态框「已处理」分支数据源）
  buildChannelRegionHits
};
