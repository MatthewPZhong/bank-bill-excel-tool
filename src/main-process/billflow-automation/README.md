# Billflow 自动化对接（现行说明）

v3.2.25 起，本软件可以无人值守地为 Billflow（AI 团队的账单自动下载软件）制作网银明细、余额账单：Billflow 把任务投到交换目录的 `inbox`，本模块读取后生成账单，把成品与回执写到 `outbox`。需求、决策与资金口径见 [spec](../../../changes/v3.2.25/feat/billflow-automation/spec.md)；本文只说明现行结构与维护入口。

给 Billflow 一方看的对接说明（取件、回执、投递要求与待确认问题）：[docs/BILLFLOW_INTEGRATION.md](../../../docs/BILLFLOW_INTEGRATION.md)。对外行为变化时一并更新。

## 开关与配置

- 入口在「设置 → AI设置 → 自动化」：`启用` 勾选框（主库设置 `automation_enabled`，缺省关闭）、`活动日志`【打开日志】、`银行对照`【维护】、`单批次多渠道分开导出明细/余额账单`（主库设置 `automation_split_channels`，缺省关闭，v3.2.31）。未勾选启用时不扫描交换目录。
- 交换目录固定为 `C:\BillFlow\exchange`。只有未打包的开发 / 测试运行可用环境变量 `BILLFLOW_EXCHANGE_ROOT` 覆盖；目录不存在时空转，出现后自动开始处理。
- 银行对照表：主库表 `automation_institution_bindings`（银行代码 → 渠道 / 不属于渠道的普通模板，一个银行代码可对多行）。任务范围＝该银行代码对应的全部渠道；渠道被删除后对应行读取时失效。仓储见 `src/backend/database/automation-binding-repository.js`。

## 文件与职责

| 文件 | 职责 |
| --- | --- |
| `index.js` | 服务入口：启用开关、监听启停、打开日志、银行对照读写；任务处理期间登记为一次业务操作（安装升级、退出会等它） |
| `exchange-protocol.js` | 文件契约（纯函数）：`request.json` 校验、投递指纹、幂等判定、回执内容、`AutomationTaskError` |
| `exchange-io.js` | 交换目录读写：只读 inbox；输入复制到暂存目录并按副本核对大小与 SHA-256；outbox 的清理、产物、回执写入顺序 |
| `exchange-watcher.js` | 每 2 秒扫描一次，任务逐个串行；停止时等当前任务结束 |
| `job-runner.js` | 单个任务文件夹：幂等判断 → 让上一次的回执失效 → 暂存输入 → 生成管线（提交前写产物、记账本）→ 写回执、写日志；失败时只留 `result.json`（error） |
| `statement-pipeline.js` | 生成管线：定范围 → 识别文件 → 明细预检 → 生成前结转 → 生成 → 明细逐行自检 → 按生成后的余额重新结转 → A 类余额校验 → 合成余额账单 → 自检 → 交付 |
| `balance-carry-forward.js` | 无交易结转的计算（纯函数） |
| `task-ledger.js` | 任务账本 `automation/ledger.json`；被任务覆盖的原余额记录 `automation/restore/` |
| `automation-log.js` | 自动化日志与脱敏 |

本机文件都在 `Documents/网银账单生成小助手/automation/` 下：`automation_activity_log.txt`（日志）、`ledger.json`（账本）、`restore/`（被任务覆盖的原余额记录，一个任务一份，含账号与余额，与余额文件同等敏感）、`staging/`（任务暂存目录，任务结束即清理，启用时清掉上次异常退出的残留）。

## 与界面的关系

- 映射、生成、余额口径复用界面同一套函数。`src/main.js` 只提供接缝：`identifyAutomationInputFile`（表头识别）、`previewAutomationStatementImport`（走「按文件名映射模板」的预检路径）、`generateAutomationStatementFiles`（`generateMultiTemplateGroupFiles` 传入外部写出记录）、`buildBalanceCheckSession`（银行余额账单读取）。
- 自动化不读写 `statementImportSessions`、`lastGeneratedExports`、`lastFileImportContext` 与各类待确认上下文；产物写到任务暂存目录，不写 `exports/{date}/`。生成期间由 `withStatementAutomationRunContext` 把输出目录指向暂存目录，并让断档等确认集合为空（不沿用界面会话里的确认）。
- 从生成开始到写完 outbox 产物之间同步执行，界面的操作不会穿插进来。界面正在导入网银账单、或正在准备安装升级时，本轮不处理任务。
- 退出与安装升级不需要单独停止监听：任务登记为业务操作，过渡闸门生效后不再接受新任务，进行中的任务由闸门等待结束。

## 写入与回滚

- 一个任务的全部写入（暂存目录里的明细、余额管理的余额文件：生成、结转、校验补入）记在同一份写出记录（`createStatementOutputJournal`）里；任一步失败整体还原，余额管理回到任务开始前的内容。产物写进 outbox 之后才提交。
- 还原不完整（余额文件被其他程序改动等）时任务标记为 `fatal`：自动化自行停用并在日志里给出恢复清单的位置，处理后需重新勾选启用。任务账本读不出来（损坏、版本不认识）或结论写不进账本时同样 `fatal`：读不出来时不处理任务、不动 outbox——按空账本继续会覆盖原账本，丢掉重新投递时撤回余额所需的标记。
- 需人工确认的环节一律判失败：需手动选择大账号（v3.2.25：模板勾选「优先识读文件名/sheet名」且整批都按文件名 / Sheet 名唯一识别出大账号时采用识别结果，见 `src/main.js` `resolveAutomationRecognizedBigAccounts`；此时 `files[].name` 会决定明细的账户与币种，对接说明「账户怎样确定」一节已告知投递方；模板另勾选「币种取自账单内容」时名称只定账户、币种按每行取值，各行币种须在该账户维护的币种里，名称写了币种时各行须都是它，否则同样判失败，spec 见 `changes/v3.2.31/feat/statement-filename-account-row-currency/spec.md`；v3.2.37：模板勾选「只识读文件名」时只看 `files[].name`、不与账单内容核对，文件名识别不出或文件里有多个表头才判失败，spec 见 `changes/v3.2.37/feat/statement-variable-header-filename-only/spec.md`；v3.2.37：候选只因模板勾选「需要生成自有及其他账户账单」才变成多个时，账单表头上方的账号能唯一确定的照常制作，见 `changes/v3.2.37/feat/statement-range-all-accounts/spec.md` §4）、缺上一日余额、断档、账单余额与推算不一致、人工补录的余额需确认替换、当天已有余额而这次的账单没有包含当时用到的全部交易（v3.2.38，`AUTOMATION_BALANCE_SOURCE_CONFLICT`，多半是同一天的账单分在了几个任务里，spec 见 `changes/v3.2.38/fix/statement-same-day-balance/spec.md` §4；同一任务换内容重投时上次写入的余额先撤回，不会命中）、批内内容相同的文件。模板启用了「重复账单过滤」时按规则自动去重，去除的行号写进日志。
- 模板勾选「模板表头字段不固定」、文件的固定字段都对得上而列数或变动列对不上时，任务判失败，回执的 `message` 写明第几行差在哪里，不归为系统异常（`classifyInputFiles`；错误码 `VARIABLE_HEADER_LAYOUT_MISMATCH` 记在任务账本里）。最匹配的模板因此不能用时，不改用列数更少的模板（v3.2.38，见 `src/main.js` `matchFileToTemplate`）。
- 账单分几段，有一段的表头与模板不同、或汇总行以后还有交易时（v3.2.38），生成时整份拒绝，任务判失败，回执的 `message` 写明第几行差在哪里（错误码 `STATEMENT_SEGMENT_MISREAD`，见 `changes/v3.2.38/fix/statement-multi-segment-misread/spec.md`）。
- 模板勾选「原始账单为CP932 编码」（v3.2.38）时按 CP932 读取 csv。有一个字读不出（`SOURCE_TEXT_UNDECODABLE`）、列名还是乱码（`TEMPLATE_HEADERS_ENCODING_STALE`）、启用中的条件值是乱码（`TEMPLATE_RULE_VALUE_GARBLED`，单看分不出来的对着账单核对）都判失败，另有列数更少的模板对得上时也不改用它；没有勾选的旧乱码模板与已勾选的模板对上同一段表头时，按命中多个模板判失败（`AUTOMATION_FILE_TEMPLATE_AMBIGUOUS`）；没有勾选而表头要按 CP932 才对得上时也判失败，提示去勾选（`SOURCE_TEXT_ENCODING_HINT`）；回执的 `message` 都写明原因。没有勾选、表头仍对得上（列名是英文，或模板也是按乱码建的）时照常交付，只在日志里记「有读不出的文字的文件」条数。spec 见 `changes/v3.2.38/feat/statement-cp932-source/spec.md`。
- 界面上只作提示的两类情况也判失败（`findBlockingImportWarning`）：币种没有匹配到唯一币种、账号列是无法核对原值的长数字。其余提示只记日志。
- 明细逐行自检按最终交付的明细账单读回（`readDetailTransactions`、`assertDetailTransactions`）：没有一行交易、有交易的行没有账单日期、日期不在任务区间内、币种不是币种映射表里的英文代码（生成流程对 `ZZZ`、小写 `usd` 这类纯字母写法不查表、也没有提示）都判失败。勾选「币种取自账单内容」的模板例外：`usd`、`Eur` 这类与英文代码只差大小写的写法在生成时转成大写代码，照常交付。
- 币种为空判失败：明细里有交易的行币种为空（`AUTOMATION_CURRENCY_INVALID`），或合成的余额账单里有币种为空的余额（`AUTOMATION_BALANCE_CURRENCY_EMPTY`，余额管理里历史上留下的空币种记录会被逐日结转）。
- 有交易的 账号 + 币种 + 日期 必须有按交易生成的余额（`assertTransactionsHaveBalance`，只认本次任务写入的记录，当天原本就有的人工余额不算）：模板的 Balance 为「无」时生成流程只写明细，不能把上一日余额当成当天的余额结转出去。不出余额的模板不能用于自动化。

## 余额口径

- 结转记录＝上一日银行原值＋截至该日的余额附加值；生成方式持久化为「通过发生额计算」并带 `carryForward` 标记（余额管理显示「自动结转」）。使用时照常扣回附加值，不作断档后的锚点。不新增持久化的生成方式取值。
- 账号范围：范围内各渠道在余额管理里看得到的记录所涉及的账号 + 币种（`readOwnerSeedRecords`，与余额管理页同一归属口径）。上一条记录与缺失日之间还缺日期即断档，任务失败。
- 结转做两遍：**生成前**先结转一遍——余额管理里各账号到任务日期之间缺日期（漏跑了某天）在这里报出，不靠本次生成的记录证明余额链连续（「明细账单里的余额」方式在收支相符时自己不报断档）；任务区间内前几天没有交易时也先补上，有交易的那天才能按上一日余额接着算。**生成后**删掉其中没有被生成覆盖的结转记录（`removeTaskCarryForwards`），按生成后的余额重新结转。A 类余额校验补入了新账号的余额时再结转一次，把区间内余下的日期补上。
- 生成前的那一遍同时核对任务首日（`planCarryForward` 的 `checkStartDate`）：首日已有的记录是生成的（含自动结转）而上一条记录早于前一天时算断档；人工录入、余额账单的记录是人确认过的起点，不算。
- 生成后重新结转时，本次有交易的账号在交易日之后、任务区间内的结转记录一并删掉重算（包括此前的任务补的），不把旧余额写进本次的余额账单；删掉后没有被新的结转接上的（账号最新的余额属于共用余额文件的其他渠道）放回（`restoreUnreplacedCarryForwards`）：放回的记录与现在的上一日余额相符才交付，对不上（上一日余额这次变了）时任务失败（`AUTOMATION_CARRY_FORWARD_STALE`）；交易日之后原本就有的其他记录不重算，日志提示。
- A 类校验按整份余额文件找记录、余额账单按渠道归属取记录：计为一致或首次补入的余额不在交付的余额账单里时（记录属于范围外的渠道）任务失败（`AUTOMATION_BALANCE_CHECK_NOT_DELIVERED`）。银行余额账单里读到的账号并入已知账号，日志与回执一次完成脱敏。
- 同一个任务里某个「通过发生额计算」的账号隔天才有交易（中间有无交易日）：生成流程在两个交易日之间报断档，目前判失败（`AUTOMATION_BALANCE_GAP_IN_TASK`，提示按天投递），见 backlog。
- 首次接入前要把各账号的余额补到首个任务日的前一天：可在「设置 → 余额管理」用【导入余额】从「银行原始日终余额信息」整批导入（spec §10，`balance-seed-management.js` 的 `previewOwnerSeedImport` / `applyOwnerSeedImport`）。导入的账号有了余额记录即纳入结转范围。
- 多个渠道共用一份余额文件时，一个账号在文件里只有一条余额链：“当天有没有记录”“上一日余额是哪条”按整份文件判断；账号截至任务结束日最新的一条记录属于其他渠道时，本渠道不结转它。
- 余额账单由范围内各渠道在任务区间内的全部余额记录合成（本次生成、结转、补入，以及此前已有的记录），多个渠道合并为一份。各行都是输出值：银行原值口径的记录（人工录入、余额账单）写出时叠加截至当日的余额附加值（`outputBalanceOf`）。
- A 类：银行余额账单只用于校验。任务区间内的行与余额管理比对（口径同「余额校验」模式），不一致即失败并回滚；余额管理没有的记录按「余额账单」补入——按日期逐日核对，新账号只在它出现的第一天补入，补入后立即结转区间内余下的日期，之后各天按结转出的余额核对（余额变了而没有交易即不一致）；「无法校验」的行不阻断；没有一行能用于校验时判失败。
- 「通过发生额计算」方式的账号跨导入时余额附加值重复叠加的既有问题（backlog B32）在自动化的逐日导入下同样存在，本模块未改变该口径。

## 幂等

账本按 `taskId + 文件夹名` 记录最近一次投递的指纹（`request.json` 与各输入文件的 SHA-256）、`READY` 的修改时间与结论：

- 同一次投递（`READY` 未变）只处理一次，失败后不重试，等 Billflow 重新投递；
- 重新投递且指纹相同、上次成功、outbox 产物仍在：只重写 `result.json` 与 `DONE`；
- 其余情况清掉 outbox 旧内容后重新处理。
- `request.json` 在却读不出来（系统错误，不是内容无效）时不记结论、下一轮重试；取不到任务标识时先按「文件夹名 + 这次的 READY」在账本里找这次投递的条目。outbox 路径本身不对（`AUTOMATION_OUTBOX_UNSAFE`）按任务失败记下，不当成暂时占用。
- 回执待补写（账本条目的 `resultPending`）的同一次投递：成功的直接按账本里的产物补写（`reissueResult`，不重新读取输入）；失败的再清一次 outbox、写一次失败回执（`retryFailureResult`），写成才算结束。`request.json` 某一轮读不出来时按文件夹名在账本里找这次投递的条目，不当成新任务。
- 新投递到来而上一次的 `DONE` / `result.json` 删不掉（被占用）时这一轮不处理也不记结论，下一轮重试，日志只提示一次。
- 让上一次的回执失效排在“`request.json` 暂时读不出来”的等待之前：等待期间 outbox 里不留上一次的成功回执。两类等待各按文件夹只记一条（等到了或换了新的投递就清掉）。
- 启用 / 停用（`setEnabled`）逐个执行；停用先停监听再保存设置，保存不了时返回 `status: 'error'` 并说明“本次已停止、重启后会再次开始”。
- 发现新的投递（`READY` 变了）时先删掉上一次的 `DONE` 与 `result.json`（`invalidateResult`，产物留着供内容相同时复用），再复制、核对输入：这段时间 Billflow 不会把上一次的结果当成这一次的验收。
- 写入顺序：产物写进 outbox → 账本记「已生成、回执待写」→ 余额提交 → 写 `result.json` 与 `DONE` → 账本记「已完成」。前两步在余额提交之前，任何一步失败余额整体还原；回执写不成（文件被占用等）只保持待补写，下一轮按相同产物补写，不删除产物、不把已成功的任务改记成失败。
- 内容不同的重新投递：账本记着上一次成功投递写入的余额记录的哈希标记（`seedMarks`，不含账号与余额）。其中覆盖过原记录的另记在 `seedRestoreMarks`：撤回时原记录的备份（`automation/restore/`）读不到即失败（`AUTOMATION_RESTORE_MISSING`），不当成“原来没有记录”删掉。重新处理时先在同一份写出记录里撤回这些记录中没有被改动过的，再按新内容生成与结转；失败则连同撤回一起还原。上一次覆盖了原有记录的（如人工录入的余额被同值的生成记录替换），原记录另存在 `automation/restore/`，撤回时放回去而不是删掉——否则这一次生成时看不到原来的人工余额，绕过了替换确认。

## 日志与敏感信息

自动化日志、现有活动日志（domain `automation`）、`result.json` 与账本都不写完整账号与余额：账号只留末 4 位，来自生成流程的说明文字里连续 4 位以上的数字只写位数（日期保留）。A 类校验不一致时日志写差额。输入文件缺失或与 request.json 不一致时只写文件在 request.json 里的序号，不写文件名（可能含账号）。完整明细写进 `error-reports/` 的报错文件。A 类任务有行未参与校验时，成功回执的 `message` 写明条数（不含账号与余额）。

## 分渠道交付（v3.2.31）

规则见 [spec §3.4](../../../changes/v3.2.31/feat/statement-account-table/spec.md)，对外字段见 [BILLFLOW_INTEGRATION.md](../../../docs/BILLFLOW_INTEGRATION.md)「分渠道交付」。

- 「渠道」是输出名称（银行-地区），不是银行对照里的归属：勾选「不同地区共用该模板」的渠道按各账户的地区算多个渠道。余额账单每行的银行名称、所在地由 `outputNameOf(record)` 给出；合并交付的余额文件名按实际有余额的输出名称数取名。
- `job-runner.js` 在任务开始时读一次设置传给管线；账本条目记 `deliveryMode`（`merged` / `by-channel`，缺省 `merged`）。`decideDelivery`：新的投递内容相同但交付方式不同时重新处理，同一次投递补写回执仍按原产物。
- 管线自检：各份行数之和等于合并口径，每笔明细当天的余额须在同一渠道的余额账单里，否则整个任务失败并还原。

## 回执状态 warning（v3.2.35）

规则见 [spec](../../../changes/v3.2.35/feat/statement-pending-bill/spec.md)，对外说明见 [BILLFLOW_INTEGRATION.md](../../../docs/BILLFLOW_INTEGRATION.md)「成功，但有 pending 记录」。

- 只有勾选「存在Pending账单」的模板会出现。管线在生成后取 `generated.pendingBills.automation` 的 `status` 与 `message`（`src/main-process/statement-pending-bill.js` `buildAutomationSummary`），交给 `buildOkResult`；产物、`DONE` 与写入顺序同 `ok`。
- 账本条目的 `status` 仍是 `ok`（账本自己的成功 / 失败），回执状态另记在 `resultStatus`（只在 `warning` 时写），补写回执与内容相同的重新投递照原样写回。
- 任务失败时，本次写入的 pending 记录与余额一起撤回；处理说明写不进自动化日志时不交付。
- 没有账单文件的任务不经过 Pending 处理，回执为 `ok`。

## IPC

`automation:get-settings`、`automation:list-bindings`（只读查询）、`automation:set-enabled`、`automation:set-split-by-channel`、`automation:open-log`（界面操作）、`automation:save-bindings`（support action，只写主库）。登记见 `archive-center/task-policy-registry.js` 与 `execution-descriptors/legacy-task-policies.js`；渲染层边界为 `renderer-dialog-ai-settings`（`architecture/boundaries.json`）。自动化任务不进存档中心。

## 验证入口

- 单测：`tests/unit/main-process/billflow-automation/`（协议、交换目录读写、监听、任务执行器、账本、结转、日志脱敏、管线判定；`statement-pipeline-run.test.js` 用真实的余额文件与写出记录跑完整管线，只把映射与生成换成替身）、`tests/unit/backend/database/automation-binding-repository.test.js`、`tests/unit/backend/balance-seed-store.test.js`（结转标记）。
- 集成：`node scripts/integration/billflow-automation.js`——在真实应用里投递 B / D / A 类与各类失败任务，核对 outbox、余额文件、日志、幂等与界面状态不变。
- 界面：`node scripts/test-renderer-lifecycle.js ai-settings`。

## 尚未验证

Windows 打包版在真实 `C:\BillFlow\exchange` 上的运行、与 Billflow 的实际联调（验收、`PROCESSED`、超时）未在本机验证，见 `knowledge/backlog.md`。
