# TechDoc — v3.2.29 VCC 拒付预处理与自动回填等

> 适用分支：`feat/vcc-dispute-backfill`；依据：同目录 `spec.md`
> 路径缩写：VB = `src/backend/vcc-financial-op/`，DB = `src/backend/vcc-financial-op-db/`，MP = `src/main-process/`

## 1. VCC：常量与识别

- `VB/definitions.js`：`SOURCE_TYPES.DISPUTE = 'dispute'`（追加在末尾，保持成员摘要里旧类型的相对顺序）；标签 `VCC拒付明细`；`DISPUTE_HEADERS` 37 列；`FALLBACK_CHANNEL_SUBJECT = 'PPHK'`。
- `REQUIRED_HEADERS[DISPUTE]` = 主对账ID、公司主体、BillDate、结算币种、结算金额、实际到账金额；`REQUIRED_HEADERS[CHANNEL]` 加「主对账id」。
- `SOURCE_DEFINITIONS[DISPUTE]`：`keyHeader '主对账ID'`、`monthHeader null`、`subjectHeader '公司主体'`、`requiresFileSubject false`。
- 随包空模板 `assets/VCC财务OP校验/VCC拒付明细.xlsx`（只含表头）；catalog id `vcc-dispute`。

拒付明细不写 `effective_rows`（会被计入发生额）和 `datasets`（归档合同要求恰好五类）。

## 2. VCC：存储

合同版本保持 3。新增受保护表（每表 3 个写保护触发器，登记 `VCC_TABLE_POLICY_REGISTRY`）：

| 表 | 主键 / 唯一 | 主要列 |
|---|---|---|
| `vcc_fin_op_dispute_rows` | id；UNIQUE(main_recon_id) | target_month、subject、bill_date（YYYY-MM-DD）、settlement_currency、settlement_amount、received_amount、content_hash、hash_version、import_record_id、import_source_id、sheet_name、source_row、first_imported_at |
| `vcc_fin_op_channel_dispute_matches` | id；UNIQUE(channel_order_no) | target_month（通道账期）、main_recon_id、dispute_row_id、import_record_id、import_source_id、sheet_name、source_row、created_at |
| `vcc_fin_op_subject_openings` | (target_month, subject) | balances_json、content_hash、initialization_note、initialized_at、created_app_version、created_build_sha |

- `vcc_fin_op_channel_corrections` 加 `origin TEXT NOT NULL DEFAULT 'manual'`（manual / auto）、`value_source TEXT`。
- `vcc_fin_op_import_records` 加 `preprocess_json TEXT`，`source_type` CHECK 加 `dispute`；`vcc_fin_op_dataset_deletions.source_type` CHECK 加 `dispute`。
- 放宽 CHECK 用整表重建：取 `sqlite_master` 原 SQL 替换枚举 → 建新表 → `INSERT … SELECT *` → 双向 EXCEPT 核对 → DROP → RENAME → 重建索引、触发器、自增序号。须关外键并在单事务内完成；`effective_rows` 不动。
- `ensureVccStorageCompletion(db)` 统一完成“缺任一就补齐全部”；由 `storage-upgrade.js`（专用连接、断言前）、`migrations.js`、`MP/vcc-financial-op-storage-rebuild.js`（v1 候选库）调用，幂等。

`preprocess_json`：
- 通道记录 `{version:1, noDisputeDeclared, matchedRowCount, fallbackRowCount, backfilledRowCount, unmatchedDisputeCount}`
- 拒付记录 `{version:1, crossMonthIds:{"YYYY-MM": [主对账ID…]}}`：因其他账期已有而跳过的行；对外（界面、提示）只给各账期行数 `crossMonthSkips`

某月拒付的导入状态（`dispute-repository.js` `getDisputeImportState`）由未删除的成功导入记录（success / success_with_skips / all_skipped）推导，不另存字段：

| 状态 | 条件 | 通道明细 |
|---|---|---|
| `none` | 没有未删除的成功导入 | 须声明「本月无拒付明细」 |
| `stale` | 有跳过的主对账ID 现在已不在库中（随所属账期的拒付一起删除） | 拒绝；须重新导入本账期拒付，不能声明无拒付 |
| `ready` | 其余 | 放行 |

删除某账期不改写其他账期的导入记录：删除计划精确核对改动行数，且对方可能已归档。对方重新导入后这些行又在库中，状态自动恢复。

## 3. VCC：导入

- **预检**（`workbook-import-plan.js`）：拒付 Sheet 用 `streamDetailRows` + `mapDisputeRow` 逐行校验，问题写入 `diagnostics` 并置 `invalid`（`vcc-dispute-rows-invalid`）；不再做通道补录检测。`resolveImportPlan` 请求为 `{planId, targetMonth, excludedSheetIds, noDisputeDeclared}`；收到非空的 `subjectBySourceId` / `channelCorrections` 一律拒绝。
- **选文件返回**：计划附 `disputeStatus`（拒付导入状态、行数、是否已有通道明细、是否已归档）。
- **交接**：通道成员可不带 `subject`；旧清单带 `subject` 的摘要不变。
- **编排**（`import-service.js`）：拒付组排第一。`dispute-importer.js` 在内存里映射整组（月约 2 万行），单事务全部写入或全部不写。
- **通道门禁**：同批拒付失败、同批拒付没有给本月带来任何行且本月没有自己的拒付行、状态为 `none` 且未声明、状态为 `stale` → 通道记录直接 `failed_validation`，不读原表。
- **预处理**（`channel-dispute-match.js`，纯函数）：`createChannelPreprocessor({targetMonth, findDispute, findMatchedOrder}).process(values, matchCellType)` → `{values, subject, dispute, backfills, problem}`。一条拒付只认一条通道行：行映射通过后由 `confirm` 占用，库中已有的匹配关系按 `dispute_row_id` 索引查。`detail-importer.js` 在 `mapDetailRow` 前调用；`problem` 使该行成为 `format_error`。
- **匹配键类型**：通道定义的 `matchHeader`（主对账id）与幂等键一起进入 `cellTypeColumnWhitelist`，读取时取单元格类型。
- **拒付金额**（`dispute-rows.js` `amountText`）：有效数字超过 15 位、且 15 位写法与原值是同一个双精度数时按 15 位取值。
- **留痕**：匹配与回填先写 TEMP 表（按暂存行 id），提升事务内只把 `accepted` 的行写入正式表，再清暂存。回填行数不受内存限制。
- **冲突说明**（`detail-importer.js` `onlySubjectChanged`）：有效行不留原始列值，主体不同时把本次的行按旧主体重算哈希，与库中一致才说明只有主体变了；否则差异字段加「业务内容」，说明写明其他内容也有变化。
- **哈希**：通道 `content_hash` 仍为 `{raw（回填后）, assignedSubject（匹配主体）}`，算法不变。

## 4. VCC：计算、期初、删除

- `classifyOpeningState` 非首月缺主体时：上月归档为空 → 仍 `missing-previous-archive`；全部为从未归档过的主体 → `subject-opening-required`（preflight.ok 为真，`calculateMonth` 返回 `missing-opening-balance` 且 `canInitializeOpening`）；其余仍阻断。
- 同一主体同时有上月归档与新主体期初 → `subject-opening-conflict`。
- `inputFingerprint` 仅在有新主体期初时多一项 `subjectOpenings`。
- 归档（`calculator.archiveRun`、`result-write.js`）：下月新主体期初与本次归档主体有交集才阻断。
- 删除目标新增 `dispute`（原表）、`subject_opening`（新主体期初）；删除通道明细同时删除该月匹配关系。
- 删除拒付的预览与审计带 `reimportMonths`（删除后须重导拒付的账期）；删除期初（首月、新主体）的审计带 `deletedOpenings`（主体、九币种余额、说明、录入时间与版本）。
- 预检已确定缺期初时 `calculateMonth` 直接返回，不先聚合全月发生额；期初录入在 `worker-entry.js` 执行（动作 `initialize-opening`），不占用主进程。

## 5. VCC：导出与血缘

- 明细重建：`channel_corrections`（含自动回填）由 `channel-correction-lineage.js` 重放，主体取有效行；按（来源、Sheet、行号）逐行走唯一索引查询，不整份读进内存。
- `review-export-plan.js`：成员带 `subject` 时才核对与行主体一致。
- `vcc-financial-op-archive-lineage.js`、`storage-rebuild.js`：原件引用判断加入 `dispute_rows`；重建候选库时先补齐新表再核对原件引用。
- 审计导出分类 `channel_backfill` → 「自动回填」；在主进程写出，每 2000 行让出一次事件循环。

## 6. 工具箱

- `toolbox-split-read-owner.js` `read({scanKind:'resume', splitReadToken})`：核对 token、窗口与源文件身份后返回已有表头，不重扫；失败返回明确错误码，由界面转为重新选文件。
- `src/renderer/dialogs/toolbox.js`：模块内保留上次的文件、表头与选择（深拷贝）；导出成功、选定新文件或源文件已变化时才释放；关闭工具箱后再打开仍可续接，重启后不保留。
- `architecture/boundaries.json`：`renderer-dialog-toolbox` 允许 `createConfirmDialog`，登记 `policyChanges`。

## 7. AI助手

- 默认值 20 → 5：`MP/ai-assistant/settings.js`、`src/assistant/assistant.js`。

## 8. 网银账户号

- `src/main-process/account-mapping-validation.js`（从 `src/main.js` 抽出）`validateAccountMappings`：网银大账号ID空白归一后校验、查重；清结算账号只去首尾空白。
- `src/backend/file-service/account-mapping-lookup.js`：带空格的映射键另建忽略空格的索引，`file-service.js` 的 MerchantId、无币种兜底、跨 Sheet 回填共用；只差空格而设置不同的两条在账单用到时报错。
- `matchMerchantIds`：带空格的键要求单元格包含完整键。

## 9. 测试

- 单测：拒付映射与预检、预处理规则、门禁与幂等、存储升级（v3.2.28、v3.2.16、故障回滚）、新主体期初、删除、导出、界面；工具箱、AI、账户映射各自回归。
- 集成：`scripts/integration/vcc-financial-op-dispute-backfill.js`。
- 性能：100 万行通道 + 2 万行拒付，同机与 v3.2.28 交替各 3 轮，取第 2、3 轮（第 1 轮受并行任务干扰）：

| 项目 | v3.2.28 | 本分支 |
|---|---|---|
| 预检 | 22.5 秒 | 11.6 秒 |
| 导入 | 19.8 秒 | 21.7 秒 |
| 合计 | 42.3 秒 | 33.2 秒 |
| 峰值内存 | 317 MB | 336 MB |

- 本机门禁（2026-12-13）：`npm run release-check` 通过，单测 11007 通过、4 跳过（仅 Windows），集成 107 个脚本 4667 通过。Windows 未验证。
