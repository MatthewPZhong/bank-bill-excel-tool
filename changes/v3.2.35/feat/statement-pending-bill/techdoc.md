# 网银账单：存在Pending账单 技术方案

- 目标版本：v3.2.35
- 适用分支：`feat/statement-pending-bill`
- 依据：同目录 `spec.md`
- 格式来源：`changes/v3.2.34/feat/offline-allocation-strategy/techdoc.md`

## 1. 模块

| 文件 | 职责 |
| --- | --- |
| `src/backend/file-service/pending-bill.js` | 纯函数：设置的规范化 / 校验 / 编译、行状态判定、Pending 列推导 |
| `src/backend/file-service/pending-bill-plan.js` | 纯函数：处理计划（去旧日期、与记录比对、反向明细）与按计划改条目 |
| `src/main-process/statement-pending-bill.js` | 编排：查余额与记录、应用计划、写入与撤回、弹窗 / 日志 / Billflow 文案 |
| `src/backend/database/statement-pending-bill-repository.js` | `statement_pending_bills` 读写、分页查询、撤回 |
| `src/main-process/statement-pending-bill-records.js` | 记录页的查询、查看、导出、标记已处理 |
| `src/renderer/dialogs/pending-bill.js` | 【设置】页、【Pending账单记录】页与详情页；由 `configuration.js` 以 `pendingBillKit`（共用的规则编辑器、拼接选择、Tips）与 `pendingBillApi` 装配 |

`src/main.js` 只接线。记录页 4 个 IPC：`template:pending-bills:list / get / export / mark-handled`（`preload.js` 的 `statementPendingBills`）。

## 2. 数据流

1. `buildStatementGenerationConfig`：勾选时下发 `pendingBill`（设置）；用到的特征值并入 `featureFilters`。未勾选不下发，配置戳不变。
2. `buildMappedRows`：逐行判定状态，写在 `rowMetas[i].pendingBill = { state, parts, unverified, source, unreadable, targets, … }`，`mappedRows.pendingBill = { headers, templateId }`。勾选时主读取带 `includeCellMarks`，识别字段是公式（写死的文本除外）、错误值的标 `unverified`。`targets` 为来源用到 Pending字段的输出列，主映射、拆分行、费用账单行各算一份；`source` 为单元格原文（文本型工作簿取逐格标记里的 `sourceText`），`unreadable` 为原文无法核对、不存进记录的列；拆分账单里属于拆分设置第一行（含与它合并的行）的输出行标 `lead`，它没有金额、不输出时补一条占位行（全部归零的只在状态命中规则时补；`placeholder`，账户与币种同它有金额时一样取值），只供认定是哪一笔，处理计划写回时去掉；还有其他行输出时占位行的收入写 `0`，避免按表头分段认账号时被当成段尾空行裁掉；拆地区（`statement-location-split.js`）按占位行自己的账户归地区，那个地区在文件里没有交易时不带上；指定模板导入的条目不带模板编号，所以 `templateId` 随标记带上。
3. `buildMappedRowsForFile`：标 `singleDateFilter`（`batchOnly: true` 表示只按本批最晚日期的口径，不走逐文件口径）。
4. `applyPreGenerationFilters`（main.js，替代原来直接调 `applySingleDateFilter` 的三处）：逐文件口径（若勾选）→ `statementPendingBills.plan`。预检与执行同一口径；执行时在 `applyConfirmedDuplicateRowFilter` 里 `commit`（先写日志、再写记录）。Billflow 撤回余额后只调一次，之后的 `previewDuplicateRows`、`applyConfirmedDuplicateRowFilter` 传 `filtered: true`：再过滤一次时，同一笔已从其中一份文件去掉，那份文件的最晚日期变早，会被当成那天的完整账单。
5. 处理后的条目去掉 `rowMetas[].pendingBill`，只留 `detailRows.pendingBill = { processed: true, batch, decided, keptInFilePaths? }`（条目序列化进会话，不带源行；再调用不会重复处理）。
   - `keptInFilePaths`：须与本文件一起覆盖的其他文件（含同一笔、带上存下的明细、写同一账户同一天），接入既有的覆盖冲突检查，提示里补「或一起生成了含Pending账单的同一天明细」。没有勾选的条目原样返回、记不了关联，所以记在勾选了的文件上（检查是双向的）。
   - 输出行与追加行带 `pendingBillToken = [uid, original / reversal, 账户, 币种]`；`decided` 列出本批重做了哪些 token，含因取消、作废而没有输出的（这些另记在 `withdrawn`）。`mergeMappedDetailRows` 对每个 token 只取最后一个 `decided` 含它的批次。`uid` 是记录的固定编号，改识别字段后不变。
   - 覆盖旧记录时 `removeStatementSessionEntriesByFilePath` 先调 `settlePendingBillRowsBeforeRemoval`：被移除的条目是最后一次重做某个 token 的，`withdrawn` 的在更早导入里标 `pendingBillWithdrawn`（隐藏、不删，之后重做又计入时仍要换到这里）；照常写出的，把它的行换到其余条目里最后一个持有同一 token 的条目，并从那之后、不同批次的 `decided` 里去掉该 token，否则同批无关文件的 `decided` 会继续压住它。原条目不改，返回新条目。
   - `getStatementSessionEntries(session, 'all')` 先在整个会话里去掉已被取代的行（`dropSupersededPendingBillRows`），再由调用方分组；行全部去掉的条目标 `pendingBillEmptied`，`groupStatementEntriesForGeneration` 据此略过一行不剩的组。按地区拆开前 `splitEntriesByLocation` 同样先在整组里去掉。会话仍保存原条目。
   - `plan` 应用计划后调 `assertDuplicateRowsConsistent`（写记录之前，界面与 Billflow 共用）：与「重复账单过滤」用同一个 `scanDuplicateSourceRows` 查重，同一重复组里勾选了本功能的有两行以上、其中有带 token 的即拒绝。
6. `withPendingBillRun` 包住两个导入入口的执行：失败时撤回记录，成功时把 `pendingBillLines` 带回界面。执行阶段会复制 `prepared`，所以用共用的容器 `pendingBillRun` 传递，不直接记在 `prepared` 上。
7. 余额是否写入（spec §3.7）：`generateStatementFiles` 末尾的 `afterStatementFilesGenerated` 逐组调 `notePendingBillBalance` → `noteBalance`。导入期间（`startImport` 到 `settle`）记下没写入、但余额管理里已有余额的 银行 + 账户 + 日期，`settle` 时 `hold` 只撤回涉及这些天的变更；不在导入期间的写入（补录、确认后重算、【导出全部】，都不整批回滚）触发 `release` 补存，期间变过的记录（`updatedAt`、`batchId` 与撤回后不同，或同一笔已有新记录）不动。计划带上各模板的银行（`bankNames`），与 `noteBalance` 都取输出名称的银行段。新记录的 `uid` 记在内存里，撤回后又出现同一笔时沿用：会话里的明细靠它认出是同一笔。

报错明细里的文件名可能就是账号：`persistedDetailLines` 是写进日志与报错文件的版本，只写文件序号与行号。

去掉的旧日期沿用 `singleDateFilter.droppedRows` → `singleDateDroppedDays`，余额续算、提示、日志、银行变更拦截都不另写。

## 3. 处理计划

输入：条目（已分配大账号）、分组、记录、`hasBalance`、可选的任务起止日。按生成组（模板 / 渠道）分别处理：

1. 收集全部明细源行；`batchLatest` 取可读准的最晚日期或截止日。
2. 旧日期去除（闭包：同账户同日有一行去不掉则整天保留）。Billflow 里去完没有明细时改用文件最晚日期再算一次。
3. “重新生成的日期”`liveDays` 按最终输出反推：先假定留下的行所在日期都会重新生成，算完去掉实际没有明细写出的日期再算，直到不变（只减不增）。由存下的内容代替的行按实际写出的 账户 + 日期 记在 `represented`，不按整行算；“文件里有那天的明细”`keptDays` 同样只算实际写出的部分。做过的旧日期只剩被代替的行时，不能单凭它算作重新生成（否则同一份文件导入两次结果不同）。`isLive(账户, 日期)`：当天有明细写出；或该账户在本批出现、日期在本批范围内且余额管理没有当天余额。
4. 按 模板 + 识别值 + 账户 + 币种 归组：账户与币种取标 `lead` 的行（不拆分、或它拆到别的地区时取第一条输出行），所以金额归零不会换组。账户、币种或日期不全的行最后处理，与同一账户的记录、同批过渡态 / 取消类的组比对（`createHostIndex` 按 识别值 → 账户 查找，不逐个扫描）。每组取一条有代表性的行（终态优先），与记录比对，得到每个源行的 保留 / 去掉 / 替换，以及记录的变更与反向明细。
5. 已冲销的记录：原账单日重做时输出存下的原账单，冲销日重做时带上存下的反向明细；一行拆成多个账户时逐行判断，不给没有重做的账户留下残缺的一天。`siblingTemplateIds` 给出同一渠道里没有参与本批的子模板，它们的记录走同一套规则（重放已冲销的、作废重做后已不含的）。`reversal_alone_json` 记冲销日只有反向明细的 账户 + 币种，重新导入同一份文件时据此再带上；带上后那天算重新生成。
   `isRedone(账户, 日期)` 决定未冲销的记录要不要按当前文件重推：有明细写出、要带上反向明细，或没有余额且（文件里有那天的明细，或 Billflow 任务范围内 `isWithdrawn`）。`isLive` 只用于已冲销记录的重放。作废（`voidRedoneRecords`）与 `decided` 用同一个 `isRedone`。
   已取消勾选、有文件参与本批的子模板不当作缺席；要重放它已冲销的记录，或它未消除的记录所在日期 `isRedone` 时抛 `PENDING_BILL_TEMPLATE_DISABLED`；它的编号仍进 `templateIds`，供回执统计未消除的记录。金额用 `exactAmountOf` 按 12 位小数比较，不经浮点。
6. 每一行去向都有说明（`notices`）：`omitted` 为本该输出却没有输出；`already-billed`、`merged`、`reversal-deferred`、`handled-billed` 只说明，不改记录。去掉而没有逐笔说明的行记在 `traces`，只写日志。

## 4. 表结构

`statement_pending_bills`：`template_id`、`identity_key`、`identity_label`、`merchant_id`、`currency`（前两项与后两项唯一索引）、`bill_date`、`credit_amount`、`debit_amount`、`status`（`open` / `resolved`）、`resolution`（`cleared` / `reversed` / `excluded` / `handled` / `void`）、`review_reason`、`billed`、`pending_state_text`、`final_state_text`、`pending_source_json`、`final_source_json`、`output_rows_json`、`final_batch_date`（记下终态时本批的最晚日期，用来识别之后又导入的更早下载的文件）、`reversal_date`、`reversal_rows_json`、`reversal_alone_json`、`record_uid`、`template_name`、`batch_id`、`recorded_at`、`resolved_at`、`updated_at`。

存下的 `output_rows_json`、`reversal_rows_json` 里 `BillDate` 沿用原表的写法（`20261218`、`2026/12/18`），比较日期一律用 `bill_date`、`reversal_date`。

写入在一个事务里完成并返回撤回函数（写入前的整行）；撤回同样在一个事务里。写入后、撤回函数返回前出错时就地撤回。

## 5. Billflow

- `exchange-protocol.js`：`buildOkResult({ status })` 允许 `ok` / `warning`。
- `statement-pipeline.js`：`generateDetail` 返回 `pendingBills: { automation: { status, message }, logLines, rollback }`；任务失败时与余额一起撤回。
- `generateAutomationStatementFiles` 传 `batchStartDate`、`batchEndDate`；处理后没有明细的生成组由 `plan.emptiedFileGroups`（逐组的文件下标）给出，合并交付时先去掉这些文件再生成；交易另有被跨 Sheet 回填跳过的组不去掉（`listPendingEmptiedFileIndexes`），由生成阶段按回填的口径整批失败；分渠道交付把这些条目传给 `generateMultiTemplateGroupFiles` 的 `emptiedEntries`，由 `skipsEmptyGroups` 跳过（不能只看物理行数，可能还剩期初余额说明行）。
- `job-runner.js`：账本记 `resultStatus`，补写与重投沿用；账本自身的 `status` 仍为 `ok`。

## 6. 兼容与回滚

- 旧库启动时加列、建表，幂等；开发期间已建过的表补 `record_uid`、`reversal_alone_json`。退回旧版本：新列与新表被忽略，勾选的映射行不影响旧版生成。
- 模板包 v18 由旧版整包拒绝。

## 7. 测试

- 单测：`tests/unit/backend/file-service/pending-bill.test.js`、`pending-bill-plan.test.js`、`tests/unit/main-process/statement-pending-bill.test.js`、`tests/unit/backend/database/statement-pending-bill-repository.test.js`，Billflow 回执相关用例。
- 集成：`scripts/integration/statement-pending-bill.js`；扩充 `billflow-automation.js`。
- 界面：lifecycle 夹具与开发版实测。
