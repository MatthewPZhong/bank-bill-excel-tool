# 网银账单：同一天的账单分次导入时先提示 技术方案

- 目标版本：v3.2.38
- 适用分支：`fix/statement-same-day-balance`
- 依据：同目录 `spec.md`

## 1. 数据流

1. `buildMappedRows`（`trackSourceFile`，`main.js` 只对要出余额的模板打开）给结果挂 `sourceFiles = [{ name, sha256, rowDigests }]`。
2. `cloneRowsWithMetadata`、`splitEntriesByLocation`、`applyBigAccountAssignmentsToFileEntries` 原样带过去；`mergeMappedDetailRows` 合并时在每行的 `rowMetas` 上记 `sourceFile`。
3. `dropSourceRows` 把处理时去掉的输出行留在 `droppedSourceRows`（重复账单过滤、单一日期过滤、已取消的 Pending 账单）。
4. `deriveBalanceRecords` 收到 `importSourceFiles`（这次导入的全部文件，`collectSourceFiles`）时逐个 账户 + 日期 核对，并把来源写进 `seedRecords`。
5. `upsertBalanceSeedRecord` 存成 `sourceFiles: [{ name, sha256（前 32 位）, rowCount, rowsDigest（16 位十六进制）}]`。

以后新增会重建明细行的步骤，要把 `sourceFiles`、`droppedSourceRows` 与 `rowMetas[].sourceFile` 一起带过去。漏带时按来源不明处理：只比金额，写入的记录也没有来源。

## 2. 源行指纹

`src/backend/file-service/source-row-digests.js`：每个源行取 8 字节，存在一块缓冲区里，按源行号取。内容是「过滤账单」和「跨 Sheet 回填」之后的行，单元格去首尾空白，去掉行尾空格子。

- 序号列由 `findOrdinalColumns` 按内容认，不看列名；发生额、余额取值的列不当序号，只有一笔 1 元的账单看起来也像序号。
- Pending 状态列由 `compilePendingBillConfig` 的 `stateColumns` 给出。
- 文件指纹在读取守卫内计算，导入确认后文件有变化时照旧拒绝。

## 3. 判断

`src/main-process/statement-balance-sources.js` 的 `findMissingSources`，对已有余额的每个来源：

1. sha256 在这次的文件里：算包含。一个文件只能认领一次，它当天的行随之都算被占用。
2. 否则在各文件当天的行里，找行数与指纹之和都相同、没被占用的一段。先看计入余额的行，再加上处理时去掉的行；首尾相接着找，所以中间插进一段也能认出；和与先后无关，所以倒序也能认出。
3. 剩下的来源行数多的先认。

- `sourceFiles: []` 表示当天只有「存在Pending账单」补进来的行，与没有这一项（来源未知）不同。
- 确认键含已有余额的来源（旧记录为金额）与这次的来源，不含这次的余额：确认之后才补录上一日余额的，不重复询问。
- 「账单里的余额」遇到 `unresolved`（多个候选都不符）时，先抛来源确认，再走原来的「核对上一账单日余额」。

## 4. 确认

沿用断档、不一致、替换人工补录的同一条链路：`BALANCE_SOURCE_CONFIRM_REQUIRED` → warning `balance-source-confirm` → `buildBalanceSourceConfirmResult`（prompt 的 `reason` 为 `source`）→ 弹窗 → `file:save-balance-seed` 带 `confirmBalanceSourceKeys` → 会话的确认集合 → 重算，结果带 `balance-source-confirmed`。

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
| 算指纹，每行 20 列 | 1 万行 0.04 秒，10 万行 0.3 秒，30 万行 0.7 秒 |
| 同一天 10 万行核对来源 | 0.03 秒 |
| 余额文件，50 个账号一年 | 3.0 MB → 5.6 MB；一次导入写 50 条，约 0.9 秒 → 1.6 秒 |
| 余额文件，50 个账号两年 | 8.8 MB → 16.4 MB；写 50 条，约 2.6 秒 → 6.7 秒 |

写入慢的主因是每写一条都整份重读、重写，本来就如此。多模板与 Billflow 的逐条写入是写出记录的设计（`changes/v3.2.22/fix/statement-multi-template-rollback/spec.md` D5），这次不改，登记 B409。

## 7. 对账专项审查（2026-12-29，`reconciliation-blindspot-pass`）

### [Important] 两笔每一列都相同的交易分在两份账单里 ⚠️ 资金红线，请人工复核

- 场景：第 1 份只有一笔手续费 5.00，第 2 份有一笔完全一样的手续费，账单没有流水号、余额列，分两次导入。
- 事实：`findRowRun` 只比内容，第 2 份里那一笔会被认作第 1 份的那一笔，不提示，余额少算 5.00。
- 未知：哪些银行的账单没有每笔都不同的列。
- 处置：ASSUME。它与“重新下载同一天的账单”分不开，后者按 D1 不提示；「重复账单过滤」对这两行也认作重复。手册第 54 条写明一起导入，登记 B408。

### [Important] 升级之前分次导入留下的错误余额 ⚠️ 资金红线，请人工复核

- 事实：旧记录没有来源，软件查不出哪几天是分次导入的，也不会改正；后面几天的余额接着它算，同样是错的。
- 处置：手册第 54 条给出重做办法（从最早的一天起，按日期先后，每天的几份一起选），登记 B407。

### [Important] 确认覆盖、返回重选后改正了某一天，后面几天不重算

- 事实：与现状一致，spec §6 列为不做。
- 处置：已由 spec 明确；手册写明按日期先后重做。

### [Minor] 同一份文件在这次导入里，但交易记到了别的账户

- 场景：两份账单一起选，其中一份在大账号确认页选成了别的账号，或模板改过、日期映射变了。
- 事实：文件在这次导入里即算包含，不提示，当天余额只剩另一份的交易。
- 处置：ASSUME。D1 明确“几份一起选、模板改过不提示”；大账号由用户在确认页选定，结果里看得到账号。

### [Minor] 会多提示的情形

- 重新下载的账单改写了单元格、换了排序方式，或在两处以上插进新行；更早已取消的行夹在中间、另有一笔新取消。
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
| 多模板时一组等待确认、其他组已写入：返回重选后重做结果相同，确认后全部重算 | 既有行为，代码核对 |
| Billflow：失败时余额与产物不动；合进一个任务正确；重投先撤回；放回的原记录仍带来源 | 集成 ⑦ |
| 币种、金额精度：键按 账户 + 币种原文 + 日期，金额按分比较，两边都含附加值 | 单测、代码核对 |
| 真缺了交易却当成“已包含”：随机造 6 万组账单（大量完全相同的行、处理时去掉的行）与逐笔计数比较，0 组；同一份、接在前后、倒序、中间插入、少一笔 14 万组，判断都对 | 开发时的一次性脚本；单测保留 3,000 组 |
| 等待确认时不跑「明细+余额账单」的自动核对，不会拿旧余额去比 | 代码核对 |
| 日志与回执：文件名脱敏、账号只写末 4 位、不写金额 | 集成 ⑦、⑧ |
| 旧版本读到新字段会忽略 | 单测、代码核对 |

## 8. 验证

- 单测：`source-row-digests.test.js`、`statement-balance-sources.test.js`（真实 csv → 映射 → 推导 → 余额文件）、`balance-seed-store.test.js`、`balance-seed-import.test.js`、`pending-bill.test.js`、`statement-pipeline.test.js`、`statement-balance-gap.test.js`、`statement-balance-verify.test.js`、`statement-big-account-maintenance.test.js`。
- 集成：`scripts/integration/statement-same-day-balance.js`（启动真实应用两次，含 Billflow）；`statement-single-date-filter.js`、`statement-pending-bill.js`、`statement-balance-verify.js` 按新口径同步。
- 界面：`node scripts/test-renderer-lifecycle.js configuration-dialogs`、`statement-controller`；预览 `node scripts/render-modal-preview.js balance-source-confirm-dialog <文件名>`。

## 9. 合并与回退

- B400 登记在 `feat/statement-cp932-source`，两个分支都合入后把它移到已完成（B410）。
- 2026-12-29 试合：代码与 `d9e4bcd8`（CP932）、`2dc0a07f`（14 位日期与币种映射）没有冲突，与 `fix/statement-multi-segment-misread` 尚未提交的 `file-service.js` 也没有冲突。
- 回退代码后，旧版读余额记录时忽略来源，改写过的记录不再带来源；再升级时按“升级前生成的余额”处理。没有表结构变更。
