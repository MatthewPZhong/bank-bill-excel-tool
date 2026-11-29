# Billflow 自动化对接（现行说明）

v3.2.25 起，本软件可以无人值守地为 Billflow（AI 团队的账单自动下载软件）制作网银明细、余额账单：Billflow 把任务投到交换目录的 `inbox`，本模块读取后生成账单，把成品与回执写到 `outbox`。需求、决策与资金口径见 [spec](../../../changes/v3.2.25/feat/billflow-automation/spec.md)；本文只说明现行结构与维护入口。

## 开关与配置

- 入口在「设置 → AI设置 → 自动化」：`启用` 勾选框（主库设置 `automation_enabled`，缺省关闭）、`活动日志`【打开日志】、`银行对照`【维护】。未勾选时不扫描交换目录。
- 交换目录固定为 `C:\BillFlow\exchange`。只有未打包的开发 / 测试运行可用环境变量 `BILLFLOW_EXCHANGE_ROOT` 覆盖；目录不存在时空转，出现后自动开始处理。
- 银行对照表：主库表 `automation_institution_bindings`（银行代码 → 渠道 / 不属于渠道的普通模板，一个银行代码可对多行）。任务范围＝该银行代码对应的全部渠道；渠道被删除后对应行读取时失效。仓储见 `src/backend/database/automation-binding-repository.js`。

## 文件与职责

| 文件 | 职责 |
| --- | --- |
| `index.js` | 服务入口：启用开关、监听启停、打开日志、银行对照读写；任务处理期间登记为一次业务操作（安装升级、退出会等它） |
| `exchange-protocol.js` | 文件契约（纯函数）：`request.json` 校验、投递指纹、幂等判定、回执内容、`AutomationTaskError` |
| `exchange-io.js` | 交换目录读写：只读 inbox；输入复制到暂存目录并按副本核对大小与 SHA-256；outbox 的清理、产物、回执写入顺序 |
| `exchange-watcher.js` | 每 2 秒扫描一次，任务逐个串行；停止时等当前任务结束 |
| `job-runner.js` | 单个任务文件夹：幂等判断 → 暂存输入 → 生成管线 → 写 outbox → 记账本、写日志；失败时只留 `result.json`（error） |
| `statement-pipeline.js` | 生成管线：定范围 → 识别文件 → 明细预检 → 生成 → 无交易结转 → A 类余额校验 → 合成余额账单 → 自检 → 交付 |
| `balance-carry-forward.js` | 无交易结转的计算（纯函数） |
| `task-ledger.js` | 任务账本 `automation/ledger.json` |
| `automation-log.js` | 自动化日志与脱敏 |

本机文件都在 `Documents/网银账单生成小助手/automation/` 下：`automation_activity_log.txt`（日志）、`ledger.json`（账本）、`staging/`（任务暂存目录，任务结束即清理，启用时清掉上次异常退出的残留）。

## 与界面的关系

- 映射、生成、余额口径复用界面同一套函数。`src/main.js` 只提供接缝：`identifyAutomationInputFile`（表头识别）、`previewAutomationStatementImport`（走「按文件名映射模板」的预检路径）、`generateAutomationStatementFiles`（`generateMultiTemplateGroupFiles` 传入外部写出记录）、`buildBalanceCheckSession`（银行余额账单读取）。
- 自动化不读写 `statementImportSessions`、`lastGeneratedExports`、`lastFileImportContext` 与各类待确认上下文；产物写到任务暂存目录，不写 `exports/{date}/`。生成期间由 `withStatementAutomationRunContext` 把输出目录指向暂存目录，并让断档等确认集合为空（不沿用界面会话里的确认）。
- 从生成开始到写完 outbox 产物之间同步执行，界面的操作不会穿插进来。界面正在导入网银账单、或正在准备安装升级时，本轮不处理任务。
- 退出与安装升级不需要单独停止监听：任务登记为业务操作，过渡闸门生效后不再接受新任务，进行中的任务由闸门等待结束。

## 写入与回滚

- 一个任务的全部写入（暂存目录里的明细、余额管理的余额文件：生成、结转、校验补入）记在同一份写出记录（`createStatementOutputJournal`）里；任一步失败整体还原，余额管理回到任务开始前的内容。产物写进 outbox 之后才提交。
- 还原不完整（余额文件被其他程序改动等）时任务标记为 `fatal`：自动化自行停用并在日志里给出恢复清单的位置，处理后需重新勾选启用。
- 需人工确认的环节一律判失败：需手动选择大账号、缺上一日余额、断档、账单余额与推算不一致、人工补录的余额需确认替换、批内内容相同的文件。模板启用了「重复账单过滤」时按规则自动去重，去除的行号写进日志。
- 界面上只作提示的两类情况也判失败（`findBlockingImportWarning`）：币种没有匹配到唯一币种、账号列是无法核对原值的长数字。明细没有一行可输出的交易同样判失败。其余提示只记日志。

## 余额口径

- 结转记录＝上一日银行原值＋截至该日的余额附加值；生成方式持久化为「通过发生额计算」并带 `carryForward` 标记（余额管理显示「自动结转」）。使用时照常扣回附加值，不作断档后的锚点。不新增持久化的生成方式取值。
- 账号范围：范围内各渠道在余额管理里看得到的记录所涉及的账号 + 币种（`readOwnerSeedRecords`，与余额管理页同一归属口径）。上一条记录与缺失日之间还缺日期即断档，任务失败。
- 首次接入前要把各账号的余额补到首个任务日的前一天：可在「设置 → 余额管理」用【导入余额】从「银行原始日终余额信息」整批导入（spec §10，`balance-seed-management.js` 的 `previewOwnerSeedImport` / `applyOwnerSeedImport`）。导入的账号有了余额记录即纳入结转范围。
- 多个渠道共用一份余额文件时，一个账号在文件里只有一条余额链：“当天有没有记录”“上一日余额是哪条”按整份文件判断；账号截至任务结束日最新的一条记录属于其他渠道时，本渠道不结转它。
- 余额账单由范围内各渠道在任务区间内的全部余额记录合成（本次生成、结转、补入，以及此前已有的记录），多个渠道合并为一份。各行都是输出值：银行原值口径的记录（人工录入、余额账单）写出时叠加截至当日的余额附加值（`outputBalanceOf`）。
- A 类：银行余额账单只用于校验。任务区间内的行与余额管理比对（口径同「余额校验」模式），不一致即失败并回滚；余额管理没有的记录按「余额账单」补入；「无法校验」的行不阻断；没有一行能用于校验时判失败。
- 「通过发生额计算」方式的账号跨导入时余额附加值重复叠加的既有问题（backlog B32）在自动化的逐日导入下同样存在，本模块未改变该口径。

## 幂等

账本按 `taskId + 文件夹名` 记录最近一次投递的指纹（`request.json` 与各输入文件的 SHA-256）、`READY` 的修改时间与结论：

- 同一次投递（`READY` 未变）只处理一次，失败后不重试，等 Billflow 重新投递；
- 重新投递且指纹相同、上次成功、outbox 产物仍在：只重写 `result.json` 与 `DONE`；
- 其余情况清掉 outbox 旧内容后重新处理。余额已提交但回执没写成时记为待补写，下一轮补写回执。
- 内容不同的重新投递：账本记着上一次成功投递写入的余额记录的哈希标记（`seedMarks`，不含账号与余额）。重新处理时先在同一份写出记录里撤回这些记录中没有被改动过的，再按新内容生成与结转；失败则连同撤回一起还原。

## 日志与敏感信息

自动化日志、现有活动日志（domain `automation`）、`result.json` 与账本都不写完整账号与余额：账号只留末 4 位，来自生成流程的说明文字里连续 4 位以上的数字只写位数（日期保留）。A 类校验不一致时日志写差额。完整明细写进 `error-reports/` 的报错文件。

## IPC

`automation:get-settings`、`automation:list-bindings`（只读查询）、`automation:set-enabled`、`automation:open-log`（界面操作）、`automation:save-bindings`（support action，只写主库）。登记见 `archive-center/task-policy-registry.js` 与 `execution-descriptors/legacy-task-policies.js`；渲染层边界为 `renderer-dialog-ai-settings`（`architecture/boundaries.json`）。自动化任务不进存档中心。

## 验证入口

- 单测：`tests/unit/main-process/billflow-automation/`（协议、交换目录读写、监听、任务执行器、账本、结转、日志脱敏、管线判定）、`tests/unit/backend/database/automation-binding-repository.test.js`、`tests/unit/backend/balance-seed-store.test.js`（结转标记）。
- 集成：`node scripts/integration/billflow-automation.js`——在真实应用里投递 B / D / A 类与各类失败任务，核对 outbox、余额文件、日志、幂等与界面状态不变。
- 界面：`node scripts/test-renderer-lifecycle.js ai-settings`。

## 尚未验证

Windows 打包版在真实 `C:\BillFlow\exchange` 上的运行、与 Billflow 的实际联调（验收、`PROCESSED`、超时）未在本机验证，见 `knowledge/backlog.md`。
