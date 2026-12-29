# 网银账单：模板表头字段不固定、只识读文件名 技术方案

- 目标版本：v3.2.37（暂定）
- 适用分支：`feat/statement-variable-header-filename-only`
- 依据：同目录 `spec.md`
- 格式来源：`changes/v3.2.35/feat/statement-pending-bill/techdoc.md`

## 1. 模块

| 文件 | 职责 |
| --- | --- |
| `src/backend/file-service/variable-headers.js`（新增） | 纯函数：设置的规范化 / 校验、期望表头、逐行匹配、列数检查、换回模板列名、命中几个模板时留下哪几个、更新表头时的对齐与保留 |
| `src/backend/file-service/readers.js` | `findHeaderMatchPosition` 改用 `matchesExpectedHeadersAt`；`readRowsWithMetadata` 命中后检查列数、换回列名，结果带 `variableHeaderSegments` |
| `src/backend/database/{migrations,utils,template-repository}.js`、`src/backend/database.js` | `templates.variable_header_config_json` 的迁移、读写、更新表头时改写、模板包条目 |
| `src/main-process/big-account-name-recognition.js` | `fileNameOnly`：只取文件名；内容不一致只记 `contentConflict` |
| `src/main-process/billflow-automation/statement-pipeline.js` | 列数或变动列对不上时，回执写明原因 |
| `src/main-process/template-header-update.js` | 「只识读文件名」登记为不引用源字段的映射行 |
| `src/main.js` | 接线：期望表头、保存校验、模板包 v19、互斥、单账户渠道转选择流程、日志 |
| `src/renderer/dialogs/configuration.js`、`src/renderer.js`、`src/renderer/dialogs/pending-bill.js`、`src/styles-gemini-extra.css` | 两个勾选行、【字段配置】弹窗、变动字段的显示名、互斥 |

没有新增 IPC：设置随 `template:save-mappings` 的 `variableHeaderConfig` 提交，随 `getMappings` 的模板摘要返回。

## 2. 模板表头字段不固定

1. **期望表头**：`buildExpectedSourceHeaders(template)` 把变动列换成 `\u0000__VARIABLE_HEADER__:<列名>`，其余列原样。没有生效的设置（未勾选、余额账单模板）时**原样返回 `template.headers`**，所以其他模板走的仍是原来的逐格全等。main.js 里凡是把模板表头当期望表头传出去的地方都经过它：明细映射、大账号识别依据、按表头识别模板、指定模板的表头预检、仅表头探测、条目的 `matchedHeaders`、明细+余额核对、余额校验。按列名取值、校验引用、判断失效映射的地方仍用 `template.headers`。
2. **匹配**：`matchesExpectedHeadersAt` 逐格比较；含变动列时，这一段以外不能再有内容。`buildExpectedHeaderCandidates`（`common.js`）在有变动列时只给保留空白列的一种候选，不再试去掉空白列的旧口径；变动列的前缀因此放在 `common.js`。
3. **列数检查**：`assertVariableHeaderLayout` 逐行检查，固定列名都在、却对不上的行抛 `VARIABLE_HEADER_LAYOUT_MISMATCH`；这一行有错误值（`collectErrorValueRows` 按物理位置收集）、或与第一段表头（`firstHeader`）不从同一列开始的同样抛出。错误值正好在固定列名上时，固定列名不全，另由 `isHeaderWithErrorCells` 认：把错误值当成任意文字，其余各格都对得上（至少一个固定列名），或固定列名至少有两个、缺的不多于错误值的格数。固定列名是没有计算结果的公式时读出来只是空白，与普通行分不开，这一种不处理。命中与未命中都检查，未命中时用它代替「未匹配到表头」。错误文案含「表头」，按表头识别模板时仍算不匹配、继续比较下一个模板；一个都没匹配上时才由 `matchFileToTemplate` 抛出。
   少了固定列、或固定列改了名的另一段由 `findHeadersWithoutFixedColumns` 找，只在命中了至少一段（有 `firstHeader`）时查，不然别的渠道的账单都会报它。认法见 spec §3.2；“像交易的行”是 `isTransactionLike`：一格能按账单日期读出来、另一格带数字，数值单元格落在 2000–2049 年的日期序列号里的两样都算。带着 7 位以上、不是日期的数字（`isAccountNumber`）的行不当成表头。模板只有两个固定列时，少了这一列、这一列换了名字、这一列的列名是空白三种写法都比（`nearHeaders`）。从后往前看一遍，每一行记住下面有没有交易。没有可疑的行时不判断交易行：20 万行多花不到 0.1 秒，有可疑的行时约 0.5 秒。普通模板的同类情形照旧（B386）。
   `assertNoHeaderAfterSummary` 在取行之后核对：汇总行以下还有已经认出来的表头时，用同一个错误码拒绝。普通模板后面几段照旧不读、不提示，汇总行以后没有表头的交易行也是（v3.2.36 就如此，`knowledge/backlog.md` B388）。
4. **换回列名**：`restoreTemplateHeaderNames` 把命中的各段表头行里变动列换成模板列名，之后的取值、分段、筛选、特征值、跨 Sheet 回填都不需要改。`fullCells` 保留原文，「重复账单过滤」因此按原文比较（spec §3.3）。
5. **精确度**：`pickMostPreciseTemplates` 先比总列数，再比固定列数。计划写的是先比固定列数；那样会让列数少、恰好是账单前几列的模板胜过完整匹配的变动列模板，漏读后面的列，所以改为先比总列数。表头完全一致的专用模板在列数相同时仍优先，但要覆盖对方命中的每一段表头：`matchFileToTemplate` 记下各模板命中的表头行号（`headerRows`），固定列较少的模板只有在某个固定列最多的模板也命中了它的全部表头行时才去掉，不然两个都返回，由各入口按命中多个模板处理。
6. **保存**：`template:save-mappings` 勾选时调 `validateVariableHeaderConfig`；未勾选只规范化保存，保留草稿。`payload.variableHeaderConfig` 未传时库里的值不变。
7. **更新表头**：`alignVariableHeadersToTemplate` 在比较之前把只有变动列不同的新表头换回模板表头，结论为没有变化；结构真变时 `updateTemplateHeaders` 用 `reconcileVariableHeaderConfig` 改写设置，界面与日志用同一函数的结果说明。
8. **日志**：`logVariableHeaderNames` 每份文件写一条，经 `maskAccountLikeTextForLog` 脱敏（4 位以上数字写成「（4位数字）」）；同一次导入会多次读取同一份文件，当天同一内容只记一次。

## 3. 只识读文件名

1. 配置：`fileNameAccountRecognitionEnabled` 在两项任一勾选时为真，另加 `fileNameOnlyRecognitionEnabled`。只在勾选时下发，未勾选时生成配置与此前逐字相同。
2. 来源：`buildBigAccountNameSources({ fileNameOnly })` 不取 Sheet 名，并在结果上标 `fileNameOnly`。
3. 识别：`recognizeBigAccountFromNameSources` 照常算内容冲突；`fileNameOnly` 时不拦截，原因记在 `contentConflict`，一路带到识别日志。仍拦截两种：
   - `content.multipleHeaders`：读取到不止一个表头窗口。
   - 同时勾选「币种取自账单内容」时，各行币种不在该账号维护的范围内，或与文件名里写的币种不同。
4. 单账户渠道：`resolveDirectBigAccountRecognition` 原来只按内容找唯一的大账号。`fileNameOnly` 时返回 `needs-selection`，进入「名称识别 → 自动分配」，界面两个导入入口与 Billflow 共用。文件名识别不出时转人工，不套用唯一的大账号。
5. 覆盖范围：分配结果写入整份文件的行，拆分行自带的账号、行里的币种都被覆盖，与在确认页手动选择后的写入一致。行里映射不了的币种被文件名的币种覆盖后，不再影响 Billflow 交付。
6. 互斥：界面勾选一项时取消另一项；主进程 `validateTemplateConfiguration` 在两项同时提交时清空「优先识读」。
7. 【提取大账号顺序】：`buildBigAccountOrderEvidence` 对勾选本项的文件只用文件名认出的账号，认不出就返回没有认出，不再从内容里取；也不写 `maintenanceChecks`，不然账单内容里没有维护的账号会当成整批终止的错误，确认页随之关掉。

## 4. 界面

- 「模板表头字段不固定」不是映射字段，行上标 `data-role="variable-header"`，不进 `mappings`；按名称字数参与排序。「只识读文件名」是映射行，固定在「优先识读」正上方。
- 【字段配置】写在 `configuration.js` 的 `createVariableHeaderDialog`，没有单独建文件：另建文件要放宽架构边界策略。
- 下拉选项的 `value` 仍是模板列名，只改显示文字，所以改配置不影响已有映射、规则与拆分设置。

## 5. 存储与兼容

- `templates.variable_header_config_json TEXT`，迁移幂等；为空时等同没有设置。旧版软件读同一个库会忽略这一列，表头按全等匹配。
- 模板包 v19：条目 `variableHeaderConfig`，或映射里勾选「只识读文件名」。都没有时按原规则写 v5～v18。覆盖导入以包为准，包里没有设置时清空。
- 回滚：换回旧版即可，数据不需要处理；勾选「只识读文件名」的映射行旧版不认识，会改按内容识别大账号。

## 6. 对账专项审查（2026-12-28）

按 `reconciliation-blindspot-pass` 核对账户归属、币种覆盖、收支方向、查重与行数守恒：

| 情形 | 结论 |
| --- | --- |
| 两个变动列互换位置 | ⚠️ 资金红线，看不出来，请人工复核（spec R1，backlog B380）；日志记实际表头 |
| 文件名写错 | ⚠️ 资金红线，没有环节能拦住，请人工复核（spec R2，B379）；内容不一致写识别日志 |
| 换了表头的重复交易 | 不去重，两份都计入（spec R3，B380）；有意保留原文比较 |
| 银行增减一列 | 整份拒绝，已有单测与集成用例 |
| 中间某一段表头对不上 | 整份拒绝，不会把那一段算到上一段的账户 |
| 有一段少了固定列，或固定列改了名 | 整份拒绝。原来认不成表头：在前面的整段漏读，在后面的按上一段的列位置取数，支出读成收入（Codex 审查第 3 轮 P1，已补单测与集成用例）；仍认不出的见 spec §3.2。开 PR 后用随机多段账单自查（交易的真相已知，6 万份 CSV、6 千份 xlsx），没有改动表头的文件全部读全；改动过的要么整份拒绝、要么读全，没拦下的只有写明认不出的几种 |
| 同一银行另有表头写死的专用模板，只对上其中一段 | 不再自动选它（原来会漏掉别的几段，Codex 审查第 3 轮 P1，已补单测与集成用例），界面请用户选模板，Billflow 判失败 |
| 只识读文件名、文件名认不出时点【提取大账号顺序】 | 留空由用户选择。原来会取账单内容里的另一个账号（第 3 轮 P2，已补单测） |
| 两段之间有汇总行 | 整份拒绝。读到汇总行就停止，只按第一段生成会漏掉后面的交易（合入 release/v3.2.37 后 Codex 审查第 2 轮 P1，已补单测）；普通模板的同类情形是既有问题，登记 B388 |
| 一份文件里换了账户、但表头没有重复 | 分不出是多段，按「只识读文件名」全部记到文件名的账户；属于用户确认的「不核对内容」，日志会注明账单里另有账户号 |
| 列数对不上的文件恰好对上另一个模板（含余额账单模板） | 所有模板一起比较，按对上的模板处理，与 v3.2.36 相同；不会先被列数的报错拦下 |
| 确认导入期间改了设置 | 设置在模板摘要里，计入配置戳，原有的变更检查会拦下 |

## 7. 验证

- 单测：`tests/unit/backend/file-service/variable-headers.test.js`、`tests/unit/backend/database/statement-variable-header-repository.test.js`、`tests/unit/main-process/statement-variable-header-main.test.js`，以及 `big-account-name-recognition.test.js`、`billflow-automation/statement-pipeline.test.js` 的追加用例。
- 集成：`scripts/integration/statement-variable-header.js`，真实应用 64 项，含 Billflow 成功 2 条、失败 4 条，模板包往返与拒绝。
- 界面夹具：`scripts/renderer-lifecycle/fixtures/variable-header-dialog.js`；`configuration-dialogs.js` 的行顺序断言同步更新。
- 真实应用：临时数据目录启动，保存、重新打开回显，浅色与深色截图核对。
- 未验证：真实账单、Windows 安装包、真实 Billflow 联调（B379）。
