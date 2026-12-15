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
- 缺表的 v2 库（v3.2.16 及更早）：补齐与 v2 → v3 在 `storage-upgrade.js` 的同一事务内完成，任一步失败，结构、数据与合同标记都回到升级前。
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

- **预检**（`workbook-import-plan.js`）：拒付 Sheet 用 `streamDetailRows` + `mapDisputeRow` 逐行校验，问题写入 `diagnostics` 并置 `invalid`（`vcc-dispute-rows-invalid`）；不再做通道补录检测。`resolveImportPlan` 请求为 `{planId, targetMonth, excludedSheetIds, noDisputeDeclared}`；`subjectBySourceId` / `channelCorrections` 只允许不传或为空（null、[]、{}），其余一律拒绝。
- **选文件返回**：计划附 `disputeStatus`（拒付导入状态、行数、是否已有通道明细、是否已归档）。
- **交接**：通道成员可不带 `subject`；旧清单带 `subject` 的摘要不变。
- **编排**（`import-service.js`）：拒付组排第一。`dispute-importer.js` 在内存里映射整组（月约 2 万行），单事务全部写入或全部不写；读取中途取消或失败时不逐行判定，已读取的行全部计为回滚；读完后先用 `saveRawCount` 记下行数再写入，写入失败时由失败收口按它计为回滚。
- **通道门禁**：同批拒付失败、同批拒付没有给本月带来任何行且本月没有自己的拒付行、状态为 `none` 且未声明、状态为 `stale` → 通道记录直接 `failed_validation`，不读原表；本次返回的记录带 `heldByDispute: true`，完成提示只看这个标记归因，通道因自身原因失败时不算。
- **预处理**（`channel-dispute-match.js`，纯函数）：`createChannelPreprocessor({targetMonth, findDispute, hasDisputeNumber}).process(values, cellTypeOf)` → `{values, subject, dispute, backfills, problem}`。`detail-importer.js` 在 `mapDetailRow` 前调用；`problem` 使该行成为 `format_error`。`dispute` 只用其 `subject` 定主体，再交给匹配记录；补值一律取本行，取值来源只有「本行·账单日期 / 清算币种 / 清算金额」三种（spec D5，2026-12-14）。主对账id 是数值单元格时不调 `findDispute`，按十进制原文确认是 15 位以内的非负整数后（`intactInteger`），只用 `hasDisputeNumber` 查有没有数字部分相同的编号；这份数字集合第一次用到才整理，拒付编号的数字由 `decimalDigitsOf` 逐个字符取 `\p{Nd}` 的数值（不对整段编号做 NFKC，`㎡` 不会展开出 2）。`CITI` 防误认去掉与 `hasInnerControlChar` 同一范围的字符（`\p{Cc}\p{Zl}\p{Zp}`）后再去首尾空白。
- **一条拒付只认一条通道行**（`dispute-repository.js` `rejectDuplicateDisputeClaims`）：在提升事务内、幂等判定（`markRowsAgainstEffective`、`markMixedBatchKeys`）之后用一条 SQL 定归属，其余行改判 `format_error`。逐行处理时还不知道哪些行最终入库，不能在那时占用。只从本批匹配行出发按主键取暂存行，2 万匹配行、400 万暂存行约 0.03–0.8 秒。
- **单元格类型**：通道、拒付定义的 `typedHeaders`（通道为主对账id、通道名称，参与计算或作为回填来源的日期、币种、金额，以及结算金额（2026-12-14 起不再回填，读取范围本版不改），共 11 列；拒付为 6 个必填列）进入 `cellTypeColumnWhitelist`，读取时按内置列名取类型，用户模板改名换序后仍然对应。`row-scanner.js` 对取类型的列，把有公式、没有缓存值的单元格标为 `formula-uncached`；公式算出空文本（`t="str"` 带空 `<v>`，写成 `<v></v>` 或 `<v/>` 都算）仍是空值。内联文本分成多段（含注音）时标为 `inlineStr-partial`：取值仍是最后一段，因为已入库明细的内容哈希按它计算，不能改；由 `channel-dispute-match.js`、`dispute-rows.js` 对实际用到的列拒绝。业务键不在 `typedHeaders` 里的原表把它还原为 `inlineStr`，判重不变。整行无文字，但有未计算公式或末段为空的分段文字时 `hasUnreadableCell` 为真，通道、拒付不当空行略过；各段都没有文字的仍是空单元格。
- **看得见的文字**（`row-mapper.js` `cellText(value, cellType)`）：还原 `_xHHHH_` 转义，去掉看不见的字符（`\p{Cf}` 与 `\p{Default_Ignorable_Code_Point}`，如零宽空格、变体选择符），再去首尾空白。共享字符串（类型 `s`）在 `workbook-parts.js` 已还原过，不再还原。中间仍有控制字符的由 `hasInnerControlChar` 查出并拒绝。只用于拒付取值、匹配键、判空和通道名称判断；原始列值与内容哈希不变。
- **日期**：拒付 BillDate、通道由账单日期补 billdate 用 `normalizeDate(value, {strict: true})`，不存在的日期、不是 2000～2099 年的日期返回空，不滚入次月；写了年、月、日却不是「2026年6月12日」写法的也返回空（`isUnsupportedChineseDate`），公共解析器不改；时间与时区之间有空格时先去掉时区。通道 billdate、账期等原有列仍按宽松规则（登记 backlog B287）。月/日/年判断在 `workbook-import-plan.js` `createDisputeChecker` 按整张 Sheet 做；同一主对账ID 在别的 Sheet、别的文件里是否重复，由 `settleDisputeSources` 在全部 Sheet 核对后统一比对。
- **拒付金额**（`dispute-rows.js` `amountText`）：只还原 Excel 另存写出的浮点尾数——小数超过 2 位、恰好等于该双精度数按自身位数写出的结果，且 15 位写法是同一个双精度数；其余交给金额校验拒绝。
- **留痕**：匹配与回填先写 TEMP 表（按暂存行 id），提升事务内先判定重复、冲突与一条拒付多条通道行，再只把没有处置标记（`disposition IS NULL`）的行写入正式表，最后清暂存。要写入的行不再标 `accepted`。回填行数不受内存限制。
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
- `review-export-plan.js`：成员带 `subject` 时才核对与行主体一致；回填字段在导入时的用户结构里没有对应列、且不是必需列时不写该格（2026-12-14 起只回填必需列，这里只作防御）。
- `definitions.js` `EXPORT_ONLY_STRUCTURES`：软件自己导出的通道校验原表、拒付校验表的表头；预检返回 `vcc-exported-structure`，模板文件按识别冲突拒绝。导出与识别共用同一份常量。
- `vcc-financial-op-archive-lineage.js`、`storage-rebuild.js`：原件引用判断加入 `dispute_rows`；重建候选库时先补齐新表再核对原件引用。
- 审计导出分类 `channel_backfill` → 「自动回填」；在主进程写出，每 2000 行让出一次事件循环。
- 拒付校验表（`emitReconstructedDisputeRows`）逐行重新映射存档原件并核对内容哈希，直接输出映射后的规范值；校验原表输出原值。

## 6. 工具箱

- `toolbox-split-read-owner.js` `read({scanKind:'resume', splitReadToken})`：核对 token、窗口与源文件身份后返回已有表头，不重扫；失败返回明确错误码，由界面转为重新选文件。
- `src/renderer/dialogs/toolbox.js`：模块内保留上次的文件、表头与选择（深拷贝）；导出成功、选定新文件或源文件已变化时才释放；关闭工具箱后再打开仍可续接，重启后不保留。
- `architecture/boundaries.json`：`renderer-dialog-toolbox` 允许 `createConfirmDialog`，登记 `policyChanges`。

## 7. AI助手

- 默认值 20 → 5：`MP/ai-assistant/settings.js`、`src/assistant/assistant.js`。

## 8. 网银账户号

- `src/main-process/account-mapping-validation.js`（从 `src/main.js` 抽出）`validateAccountMappings`：网银大账号ID空白归一后校验、查重；清结算账号只去首尾空白。
- `src/backend/file-service/account-mapping-lookup.js`：带空格的映射键另建忽略空格的索引，`file-service.js` 的 MerchantId、无币种兜底、跨 Sheet 回填共用；只差空格而设置不同的两条在账单用到时报错。
- `src/main.js` `buildBigAccountRecognitionBasis`：有带空格的映射时，按单元格里完整写着的最长账户号取（`isWrittenInFull`），单元格完整写着某个带空格账户号时，不带空格的账户号之间也这样比较；候选按“整格一致 → 完整写出 → 只写着一段”拼接，去重键带上是否完整写出。`matchMerchantIds` 加 `requireFullMerchantId`。
- `big-account-name-recognition.js` `findAccountIdHitsIgnoringSpaces`：带空格的账户号在文件名、Sheet 名里忽略空格匹配。命中末位是数字、后面像日期、期间或期数时（`isDateTail`，见 spec §3.7；先统一全角半角并去掉看不见的字符，再按类判断；连接符号在 NFKC 前后各认一次，哪一次像日期都算）带 `dateTail`，`dropCoveredHits` 不让它盖掉较短的账号，于是得到 `multiple-accounts`。较短的账号不带空格、按原文找不到时，由 `findHitsInsideDatedHits` 只在这种命中里面忽略空格补查；大账号库直接命中同一段文字时沿用 `dateTail`。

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

- Codex 只读审查（gpt-6.3-astra）共 3 轮：P1 依次为 3、3、1 条，均已修复并补回归。第 2 轮修复后另做独立核查（随机对照：导入链路 2000 + 1600 + 400 组、账号识别约 7 万组），没有 P1；本分支引入的问题已修，原有问题登记 backlog B281–B287。第 3 轮的 P2 7 条、P3 1 条也已修复；这一轮的修复没有再经 Codex 复审，由新增用例（在修复前的代码上确认会失败）和随机对照验证：通道金额 3600 行静默错入账 0、误过滤 0，纯不带空格映射 3 万组与 v3.2.28 差异 0。
- 门禁（2026-12-13）：三轮审查修复后的代码 `npm run release-check` 通过，单测 11035 通过、4 跳过，集成 107 个脚本 4668 通过。此前两次未完成：一次 `renderer-lifecycle` 673/676（偶发，见 backlog B264），一次运行中进程被终止、没有失败用例，原因未查明。Windows 未验证。
