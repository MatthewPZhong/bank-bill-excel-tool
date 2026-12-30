# 网银账单：同一天的账单分次导入时先提示 技术方案

- 目标版本：v3.2.38
- 适用分支：`fix/statement-same-day-balance`
- 依据：同目录 `spec.md`

## 1. 数据流

1. `buildMappedRows`（`trackSourceFile`）给结果挂 `sourceFiles = [{ name, sha256, rowDigests }]`。不出余额的模板也记：之后改为出余额时，导出所有批次会用到先前导入的条目。
2. `cloneRowsWithMetadata`、`splitEntriesByLocation`、`applyBigAccountAssignmentsToFileEntries` 原样带过去；`mergeMappedDetailRows` 合并时在每行的 `rowMetas` 上记 `sourceFile`，说不清的记 `null`，已经记过的不改。
3. `dropSourceRows` 把处理时去掉的输出行留在 `droppedSourceRows`（重复账单过滤、单一日期过滤、已取消的 Pending 账单）；单一日期过滤的带 `uncounted`，表示当天的余额没有计入它们。
4. `deriveBalanceRecords` 收到 `importSourceFiles`（这次导入的全部文件，`collectSourceFiles`）时逐个 账户 + 日期 核对，并把来源写进 `seedRecords`。
5. `upsertBalanceSeedRecord` 存成 `sourceFiles: [{ name, sha256（前 32 位）, rowCount, rowsDigest（16 位十六进制）}]`。

以后新增会重建明细行的步骤，要把 `sourceFiles`、`droppedSourceRows` 与 `rowMetas[].sourceFile` 一起带过去。漏带时按来源不明处理：只比金额，写入的记录也没有来源。

按文件名映射时，`importSourceFiles` 要等各组的条目都定下来再收集：选定大账号后会从原文件重建条目，来源也换成重建时读的那一份，提前收集会对不上，误报缺少。

## 2. 源行指纹

`src/backend/file-service/source-row-digests.js` 的 `digestMappedSourceRows`：每个源行取 8 字节，存在一块缓冲区里，按源行号取。一行的指纹由两部分算出：

- **算出的收支**：该源行每条输出行的收入、支出（拆分成几行的依次列出）。所以指纹相同的两行收支一定相同，与方向由哪一列决定、各列怎么排、哪几列略过不比都无关。
- **全部单元格**：「过滤账单」和「跨 Sheet 回填」之后的行，去首尾空白、去掉行尾空格子；模板表头范围以外的单元格（`readers.js` 的 `includeOutsideCells`）接在后面。

两种列另作处理：

- 序号列由 `findOrdinalColumns` 按内容认，不看列名；指纹里只记有没有内容。只有后面还有真实的表头（`headerBreaks`）时才能重新从 1 起。发生额、余额取值的列和 Pending 的识别字段不当序号：只有一笔 1 元的账单看起来也像序号。
- Pending 状态列由 `compilePendingBillConfig` 的 `stateColumns` 给出，已去掉同时用作识别字段的列。

文件指纹在读取守卫内计算，导入确认后文件有变化时照旧拒绝。

## 3. 判断

`src/main-process/statement-balance-sources.js` 的 `findMissingSources`，对已有余额的每个来源：

1. sha256 在这次的文件里：算包含，一个文件只能认领一次。文件当天有明细被单一日期过滤去掉的不算（`filteredFiles`）。
2. 否则在没有被认领的文件里，找当天行数与指纹之和都相同的一段。先看计入余额的行，再加上处理时去掉的行（`uncounted` 的除外）；首尾相接着找，所以中间插进一段也能认出；和与先后无关，所以倒序也能认出。
3. 各来源的那一段不能重叠。`assignRowRuns` 从行数多的开始放，后面的放不下时退回去给前一个换一段；换来换去白费的行数累计到 200 万（`REASSIGN_ROW_LIMIT`）为止，仍放不下就按缺少处理。

- `sourceFiles: []` 表示当天只有「存在Pending账单」补进来的行，与没有这一项（来源未知）不同。
- 确认键含已有余额的来源（旧记录为金额）与这次的来源，不含这次的余额：确认之后才补录上一日余额的，不重复询问。
- 「账单里的余额」遇到 `unresolved`（多个候选都不符）时，先抛来源确认，再走原来的「核对上一账单日余额」。

## 4. 确认

沿用断档、不一致、替换人工补录的同一条链路：`BALANCE_SOURCE_CONFIRM_REQUIRED` → warning `balance-source-confirm` → `buildBalanceSourceConfirmResult`（prompt 的 `reason` 为 `source`）→ 弹窗 → `file:save-balance-seed` 带 `confirmBalanceSourceKeys` → 会话的确认集合 → 重算，结果带 `balance-source-confirmed`。

- `balance-source-confirmed` 在余额文件与余额记录都写成之后才加。
- 按文件名映射时各组分别写入，连续确认几处的，先写入的那处重算时不再是冲突，所以记在 `importContext.writtenBalanceOverwrites` 上，处理完一并提示。
- 等待确认的结果带 `allBalanceReady`（会话里已有两批及以上），渲染层据此保持【导出余额】可点。范围弹窗里的「当前批次」没有停用：选了只会提示没有可导出的余额账单，确认入口保留。
- 新增一种待确认类型时，要同步 `generateMultiTemplateGroupFiles` 的 `balancePending`、`DUAL_TEMPLATE_CHECK_PENDING_WARNING_TYPES`、`withAcceptedBalanceRiskWarnings`、`planVirtualTemplateBalanceRegeneration` 一侧的返回，以及渲染层六处 `reason` 判断（`configuration.js` 四处、`controllers/statement.js` 两处）。
- 断档「不补录」与三种确认弹窗的按钮行为收成 `bindBalanceConfirmActions`，行为没有变。
- 确认只在这次打开软件期间有效。覆盖之后来源改为这次的文件，重启后再导同一份不再提示。

## 5. 没有接来源核对的路径

- 未启用的后台线程（`statement-worker`）：多组的 `prepareBalanceGroup` 不写余额记录，没有接；启用前要补。
- 无交易结转、余额校验补入、余额导入、人工补录：不来自明细账单，记录不带来源。

## 6. 耗时与大小

按 CPU 时间在 macOS 上测，虚构数据。

| 项目 | 结果 |
| --- | --- |
| 读取并映射一份 csv，20 列 | 10 万行 0.6 → 0.95 秒，30 万行 1.8 → 2.7 秒 |
| 同一天 10 万行核对来源 | 0.02 秒 |
| 内容全同的 2 万行分给 10 个来源（要换位重试） | 0.04 秒 |
| 余额文件，50 个账号一年 | 3.0 MB → 5.6 MB；一次导入写 50 条，约 0.9 秒 → 1.6 秒 |
| 余额文件，50 个账号两年 | 8.8 MB → 16.4 MB；写 50 条，约 2.6 秒 → 6.7 秒 |

写入慢的主因是每写一条都整份重读、重写，本来就如此。多模板与 Billflow 的逐条写入是写出记录的设计（`changes/v3.2.22/fix/statement-multi-template-rollback/spec.md` D5），这次不改，登记 B409。

## 7. 对账专项审查（2026-12-29，`reconciliation-blindspot-pass`）

### [Important] 两笔分不出来的交易分在两份账单里 ⚠️ 资金红线，请人工复核

- 场景：第 1 份只有一笔手续费 5.00，第 2 份有一笔完全一样的手续费，账单没有流水号、余额列，分两次导入。两笔只有像序号的那一列不同时也一样。
- 事实：比较的是内容，第 2 份里那一笔会被认作第 1 份的那一笔，不提示，余额少算 5.00。
- 未知：哪些银行的账单没有每笔都不同的列。
- 处置：ASSUME。它与“重新下载同一天的账单”分不开，后者按 D1 不提示；「重复账单过滤」对这两行也认作重复。手册第 54 条写明一起导入，登记 B408。

### [Important] 升级之前分次导入留下的错误余额 ⚠️ 资金红线，请人工复核

- 事实：旧记录没有来源，软件查不出哪几天是分次导入的，也不会改正；后面几天的余额接着它算，同样是错的。
- 处置：手册第 54 条给出重做办法（从最早的一天起，按日期先后，每天的几份一起选），登记 B411。

### [Important] 确认覆盖、返回重选后改正了某一天，后面几天不重算

- 事实：与现状一致，spec §6 列为不做。
- 处置：已由 spec 明确；手册写明按日期先后重做。

### [Minor] 同一份文件在这次导入里，但交易记到了别的账户

- 场景：两份账单一起选，其中一份在大账号确认页选成了别的账号，或模板改过、日期映射变了。
- 事实：文件在这次导入里即算包含，不提示，当天余额只剩另一份的交易。
- 处置：ASSUME。D1 明确“几份一起选、模板改过不提示”；大账号由用户在确认页选定，结果里看得到账号。

### [Minor] 会多提示的情形

- 重新下载的账单改写了单元格、换了排序方式，或在两处以上插进新行；更早已取消的行夹在中间、另有一笔新取消。
- 发生额映射改过，又换了另一份文件；旧账单只有一笔，其中有“1/01”这类每行都一样的列，看起来像序号。
- 银行更正过的账单先提示；Billflow 要先删除当天余额再投递。
- 「账单里的余额」核对通过、但来自别的文件时仍提示。
- 处置：方向是多提示，不会漏。

### 已覆盖，未发现问题

| 检查点 | 证据 |
| --- | --- |
| 重启之后、导出所有批次、只重导其中一份 | 集成 ①、⑧ |
| 上一日余额改过、模板改过、人工改过的余额 | 集成 ②、单测 |
| 带上前一天、倒序、序号重排、金额更正、同名不同内容 | 集成 ③、单测 |
| 旧记录、自动结转、人工录入、余额账单补入 | 集成 ④、单测 |
| 渠道子模板、按文件名映射、选大账号、重复账单过滤、Pending | 集成 ⑥、单测 |
| 收支列先后相反、模板表头以外的流水号、单一日期过滤、模板改为出余额、连续确认 | 集成 ⑨、单测 |
| 多模板时一组等待确认、其他组已写入：返回重选后重做结果相同，确认后全部重算 | 既有行为，代码核对 |
| Billflow：失败时余额与产物不动；合进一个任务正确；重投先撤回；放回的原记录仍带来源 | 集成 ⑦ |
| 币种、金额精度：键按 账户 + 币种原文 + 日期，金额按分比较，两边都含附加值 | 单测、代码核对 |
| 真缺了交易却当成“已包含”：随机造 6 万组账单（大量完全相同的行、处理时去掉的行）与逐笔计数比较，0 组；同一份、接在前后、倒序、中间插入、少一笔 14 万组，判断都对。只验证匹配，不验证指纹取哪些内容 | 开发时的一次性脚本；单测保留 4,000 组 |
| 等待确认时不跑「明细+余额账单」的自动核对，不会拿旧余额去比 | 代码核对 |
| 来源提示写进活动日志与回执的内容：账号只写末 4 位，没有金额与文件名 | 集成 ⑦、⑧ |
| 旧版本读到新字段会忽略 | 单测、代码核对 |

## 8. Codex 审查（2026-12-29，一轮，只读）

对第一次提交审查，P0 3 条、P1 3 条、P2 6 条、P3 1 条，都已改并补了用例，修复之后没有再审。

| # | 评级 | 问题 | 处理 |
| --- | --- | --- | --- |
| 1 | P0 | 收支方向码 `[1, 0]`、流水号 `[1, T100]` 被当成序号略过，支出 100 认作收入 100 | 有收支的行里出现别的内容就不算序号列；序号列改为只看有没有内容；收支算进指纹 |
| 2 | P0 | 模板表头以外的流水号没有比较 | 读取时带出表头范围以外的单元格，一起算进指纹 |
| 3 | P0 | 两个子模板的收支列先后相反，收入、支出认作同一笔 | 收支算进指纹 |
| 4 | P1 | 等待确认时【导出余额】点不了，走不到「所有批次」 | 结果另带 `allBalanceReady` |
| 5 | P1 | 活动日志写了完整账号、金额，有一处还写了文件名 | 日志另用一套格式。其他余额提示的同类日志是既有问题，补进 B117 |
| 6 | P1 | 按文件名映射连续确认时，先写入的覆盖从最后的提示里消失 | 记在这次操作上，最后一并提示 |
| 7 | P2 | Pending 用更正后的内容换过的行，来源仍指向旧文件 | 记为说不清来源 |
| 8 | P2 | 模板从不出余额改为出余额，先前导入的条目没有来源，再次合并后挂到别的文件上 | 不出余额的模板也记；说不清的记 `null`，不再改 |
| 9 | P2 | 几个来源的行内容相同时误报缺少 | 换位重试，有上限 |
| 10 | P2 | 选定大账号后重建的条目与事先收集的文件不是同一份，误报缺少 | 各组条目定下来再收集 |
| 11 | P2 | 确认后没写成，仍提示“已覆盖” | 写成之后才加提示 |
| 12 | P2 | Pending 判定规则引用金额列时，金额变了不提示 | 收支算进指纹；同时用作识别字段的列照常比较 |
| 13 | P3 | 算不出本次余额时，弹窗没写本次的文件名 | 照常写出 |
| 自查 | — | 单一日期过滤去掉的明细没有计入，却算作已包含 | 标 `uncounted`，提示写明是哪个文件 |

两处没有照建议的做法改：

- 第 3 条建议把列名算进指纹。同一渠道有几个只差表头文字的子模板时，这样会多提示、Billflow 会失败；收支算进指纹已能区分。
- 第 7 条建议保留更正内容的真实来源。那份文件已不在会话的文件集合里，记下来也核对不了。

## 9. 验证

- 单测：`source-row-digests.test.js`、`statement-balance-sources.test.js`（真实 csv → 映射 → 推导 → 余额文件）、`balance-seed-store.test.js`、`balance-seed-import.test.js`、`pending-bill.test.js`、`pending-bill-plan.test.js`、`statement-pipeline.test.js`、`statement-balance-gap.test.js`、`statement-balance-verify.test.js`、`statement-big-account-maintenance.test.js`。
- 集成：`scripts/integration/statement-same-day-balance.js`（启动真实应用两次，含 Billflow）；`statement-single-date-filter.js`、`statement-pending-bill.js`、`statement-balance-verify.js` 按新口径同步。
- 界面：`node scripts/test-renderer-lifecycle.js configuration-dialogs.js statement-controller.js`；预览 `node scripts/render-modal-preview.js balance-source-confirm-dialog <文件名>`。

## 10. 合并与回退

- 2026-12-29 与三个并行分支分别试合：`feat/statement-cp932-source`（c816f882）、`feat/statement-date-account-currency`（33cc820c）、`fix/statement-multi-segment-misread`（尚未提交的工作区）。源码都能自动合并；三份合并结果的 lint、网银账单单测、本分支与对方各自的集成脚本都通过。
- 有冲突的是手册与 backlog（两边都在末尾追加）、`billflow-automation/README.md` 的「需人工确认的环节」一条、`statement-balance-gap.test.js` 一处，保留两边即可。合并时要留意的写在 B410。
- 回退代码后，旧版读余额记录时忽略来源，改写过的记录不再带来源；再升级时按“升级前生成的余额”处理。没有表结构变更。
