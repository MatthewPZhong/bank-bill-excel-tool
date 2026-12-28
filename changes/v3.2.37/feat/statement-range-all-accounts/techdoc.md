# 网银账单：声明范围偏小时漏读（B161）与「需要生成自有及其他账户账单」技术方案

- 目标版本：v3.2.37
- 适用分支：`feat/statement-range-all-accounts`
- 依据：同目录 `spec.md`

## 1. 声明范围

- `src/backend/file-service/sheet-range.js`：`expandSheetRangeToContent(sheet)` 把 `!ref` 改成声明范围与有内容单元格的并集，返回 `{ declared, actual }` 或 `null`；兼容 dense 与普通结构。
- `readers.js` 的 `readWorkbookRowsUnchecked` 在算 `sheetRange` 之前调用，只对 zip 容器（xlsx / xlsm / xlsb / ods）。XLS 与文本容器的范围由读取库按单元格推算。后面的行号、首列、各类标记都由 `sheetRange` 推出，不用逐个改。
- 结果带不可枚举的 `rangeExpansion`，`main.js` 的 `logStatementRangeExpansion` 据此记日志，同一文件同一范围只记一次。
- 原来的 `collectOutOfRangeContentRows` 去掉：有内容的单元格不会再落在范围外。`beyondRangeContentRows` 只剩没有缓存结果的公式一种来源。
- 另外两处自己读 `!ref` 的一并调用：`cross-sheet-backfill-writer.js`（回填后写出留档）、`offline-allocation/source-preview.js`（预览）。
- 自己读工作表的入口用 `expandWorkbookRanges(workbook)`：读取库打开后逐张表扩展，返回同一个工作簿。调用处：`bank-statement-io.js`、`recon-id-fix-io.js`（两个文件各收成一个 `readWorkbook`）、`bank-accounts/workbook.js`、`system-op-importer.js` 的整表读取（正式导入不走这条，为两种读法一致而改）。
- `constants/sheetjs-sparse-cells.js` 的 `declaredRange` 改名 `usedRange`，先扩展再取范围，供 FundType 枚举与网关账单表头使用。
- 没有改的 `sheet_to_json`：读软件自己写出的文件、只读 XLS 的 `biff8-pass.js`、没有调用方的 `streamLegacyWorkbookSheetTables`、`writers.js` 写余额模板时的后备表头（各调用方都传表头，用不到）。ExcelJS 与 `src/backend/xlsx` 的流式读取不看声明的范围，已实测。
- 用例：`sheet-range-direct-readers.test.js` 逐个入口比较声明正确与偏小的同一份内容；集成 `bank-statement-input-template-version.js`、`bank-accounts-import-export.js` 各加一例；改写声明范围的夹具在 `tests/helpers/xlsx-declared-range.js`。
- 耗时：200 万单元格普通结构约 0.4 秒，dense 约 20 毫秒。

## 2. 账户数据层

- 开关存为映射行，模板摘要查询带出两个标记（`template-repository.js`、`utils.js`）：`allAccountsEnabled` 是模板自己的勾选；`scopeAllAccountsEnabled` 是自己或同渠道任一子模板的勾选。
- `statement-account-source.js` 的 `listScopeAccountRows`、`resolveAccountLocation`、`describeScopeAvailability` 加 `allAccounts` 选项。`resolveAccountLocation` 新增状态 `nature-unsupported`、`account-inactive`；放开时每一步都只看客资、自有的行，否则一条性质不能用的行会先定出地区，盖住真正能用的那一行。
- `AppDatabase.resolveStatementAccountLocation` 缺省按 `scopeAllAccountsEnabled` 判断地区，并带 `keepsOriginal`：都定不出时再按没有放开的口径。核对账户能不能用时，由 `statement-account-check.js` 显式传模板自己的 `allAccounts`。
- `getTemplateMappings` 在勾选时另给 `standardBigAccounts`（未勾选时的候选），`main.js` 的 `standardBigAccountsOf(config)` 统一读取。
- `balance-seed-management.js` 的归属带 `scopeAllAccountsEnabled`。

**偏离计划**：计划写余额归属“预计不用改”。实测同一账号在别的地区另有参与对账的行时，刚生成的余额会被判成别的渠道的，Billflow 不能结转，所以改为与生成时同一口径。

## 3. 大账号确定

- `src/main-process/opened-big-account-recognition.js` 的 `confirmsOpenedBigAccount`：纯函数，核对一个条目能否只归到识别出的账号，复用 `findNameRecognitionContentConflict`。识别只看每个表头上方 9 行；核对看 `main.js` `buildBigAccountRecognitionBasis` 收集的 `rowsAboveHeader`：每个表头以上、上一段表头以下有内容的全部行，由近及远，超过 5,000 个单元格停下并标 `unverifiable`，按无法确认处理。每行自带读成数字的整数（`numericCells`，取回了原文的长数字也在内）与有没有无法核对原值的长数字（`unverifiable`），第二个及以后的表头由 `finalizeBigAccountRecognitionBasis` 截到上一段最后一笔交易之后时，这两样随行一起去掉。窗口没有这个列表的一律不采用。
- `rowsAboveHeader` 对所有模板都收集，不看有没有勾选：30 万行的账单只有一段表头时多花不到 1 毫秒，分成 3000 段时多花约 0.1 秒，内存没有增加；按勾选决定要不要收集的话，哪条导入路径漏传配置就会悄悄少核对一段。只有放开账户的判断用它，其他模板的识别结果不变。
- `main.js` 的 `recognizeOpenedBigAccount` 先调 `resolveDirectBigAccountRecognition`，再逐条目核对；返回账号或 `null`。
- 按文件名映射：`aggregatedBigAccounts` 供确认页，命中的模板放开、没有命中的兄弟子模板只给原口径候选；`bigAccountsByTemplateId` 是各模板自己的范围。只有放开后候选多于一个、原口径候选不多于一个时才走新规则。
- 指定模板导入：同一判断，预检的临时条目复用，不重复读文件。
- `assertSourceRowAccounts` 的 `requireSourceAccount` 仍按原口径候选数。

计划里“没有账号的账单会从自动生成变成判失败”说法不准：v3.2.36 只有一个候选、账单里认不出账号时，本来就报 `BIG_ACCOUNT_NOT_RECOGNIZED`。变化以 spec §4 为准。

- `getAutomationAccountTableBlockingMessage`（Billflow 识别文件之前的渠道级拦截）：子模板逐个看，全都没有可用的账户才拦。命中的子模板没有可用的账户时，由导入时的 `describeUnavailableAccounts` 拦下。

## 4. 界面与模板包

- 字段清单同步四处：`main.js` 与 `renderer.js` 的 `ADVANCED_MAPPING_FIELDS`、`template-header-update.js`、`database/utils.js`。界面在 `configuration.js` 的 `renderMappingToggleRow`。
- `SUPPORTED_BUNDLE_VERSION = 19`，`resolveTemplateBundleVersion` 最先判断本开关。并行分支 `feat/statement-variable-header-filename-only` 也用 v19，两者须同版发布。

## 5. 验证

- 单测：`sheet-range.test.js`、`readers-physical-row-numbers.test.js`、`statement-account-table.test.js`、`statement-account-check.test.js`、`opened-big-account-recognition.test.js`、`statement-big-account-preview.test.js`、`statement-big-account-name-evidence.test.js`。
- 集成：`scripts/integration/statement-all-accounts.js`（真实应用，含 Billflow）、`statement-balance-check.js` Step12。
- 界面：`node scripts/test-renderer-lifecycle.js configuration-dialogs`。

## 6. 回退

代码回退后，已勾选的映射行留在库里，旧版不识别、按未勾选处理；自有账户已生成的余额仍在余额管理里，可手动删除。没有表结构变更。
