# TechDoc — 平盘对账数据处理：清空后端、保留前端主面板

| 项目 | 内容 |
| --- | --- |
| 目标版本 | v3.2.26（暂定） |
| 功能分支 | `feat/position-backend-reset`，基于 `v3.2.25` 标签提交 `35cba8c6` |
| 日期 | 2026-12-03 |
| 依据 | [spec.md](spec.md) |
| 先例 | [v3.2.20 下线四个对账模块](../../../v3.2.20/feat/retire-recon-modules/techdoc.md) |

## 一、范围

| 类别 | 处理 |
| --- | --- |
| 模块专属后端 | 删除 `src/main-process/position-reconciliation/`、`src/backend/position-reconciliation-import/`、`src/main-process/read-only-exports/position/`、`src/main-process/archive-center/position-owned-delete-sources.js`、`src/main-process/background-execution/adapters/position-import-adapter.js`、`src/main-process/background-execution/position-import-adapter-policy.js` |
| 主进程与桥接 | `src/main.js` 删除平盘 IPC（23 个 channel 与进度推送）、服务与侧库装配、只读导出、任务 owner、恢复参与者、退出收尾；`src/preload.js` 删除 `positionReconciliation` 命名空间 |
| 前端 | `src/renderer-position-reconciliation.js` 瘦身为占位工厂；删除弹窗、弹窗样式与弹窗预览 |
| 保留 | 模块 id、模块菜单、主面板 DOM、模板资源、用量统计条目、终态路由 `position-reconciliation` 的识别、平盘导出发布记录的识别 |

## 二、解耦（保留模块对被删代码的依赖）

| 保留方 | 原依赖 | 处理 |
| --- | --- | --- |
| 设置 → 模板文件、设置 → 账户管理 | `position-reconciliation/constants` 的 `SOURCE_TYPES`、`SOURCE_DEFINITIONS`、`SOURCE_REQUIRED_FIELDS`、`BANK_SHEET_NAME`、`POSITION_BANK_HEADERS`；`excel-io.validateResultTemplateWorkbook` | 逐字迁入 `src/main-process/template-resources/position-structures.js`，错误码不变；迁移时以深比较核对新旧导出全等 |
| 网银账单、前置资金对账、重复入金匹配的银行对账单模板预检 | `position-reconciliation-import/xlsx-reader` 的 `openPositionWorkbook`、`readPhysicalHeader` | 逐字迁入 `src/main-process/template-resources/xlsx-header-reader.js` |
| VCC财务OP校验数据管理弹窗 | CSS 类 `.position-manager-layout`、`.position-manager-nav`、`.position-manager-pane`、`.position-nav-item` | 保留这些选择器 |

## 三、存档隐藏与遗留现场（spec D3、D6）

`src/backend/database/retired-modules.js` 拆为三份清单：

| 清单 | 内容 | 语义 |
| --- | --- | --- |
| `RETIRED_MODULE_IDS` | v3.2.20 下线的四个模块 | 模块已下线；存档现场原样保留、只读跳过（不变） |
| `BACKEND_RESET_MODULE_IDS` | `position-reconciliation-process` | 模块仍在、后端清空；存档现场按通用路径收口 |
| `ARCHIVE_HIDDEN_MODULE_IDS` | 前两者并集 | 存档中心不展示，参与到期清理 |

POSITIONLINK 是同一存档 `module_id` 下的别名范围，按 `module_id` 排除即覆盖。

各消费点使用的清单、遗留记录的处理与实现位置在实施后补记于第七节。

## 四、启动清理（spec D2）

`src/main-process/position-legacy/data-purge.js`，纯函数，注入 fs、设置读写与日志。分两段调用：

1. 主库初始化之后：清空三个设置键，删除侧库文件及 `-wal`、`-shm`、`-journal`。先清键后删文件，中途退出时下次启动重做一遍即可。
2. 存档中心初始化与应用恢复成功之后：删除 `import-staging` 目录（终态通知重放可能读取其中文件，顺序不能反）。

不打开侧库、不判断结构版本：本版没有平盘后端，该路径下的文件都是旧数据。两段都只在数据目录内的真实目录里删除：删侧库前确认 `run-data/position-reconciliation` 是真实目录、真实路径仍在数据目录下（它或上级 `run-data` 是符号链接、联接点时不删，记 `dir=position-reconciliation code=not-a-plain-directory`，设置键照常清空）；删暂存目录前同样核对。任何异常只记日志，不抛出。

**重做约束**：新后端接入前必须先删除本清理模块，或改用新的文件名与设置键，否则新数据会在启动时被删除。单测设有绊线：清理模块存在时 `src/main-process/position-reconciliation/` 不得存在。

## 五、架构检查

`renderer-position` 边界保持 active（入口文件与工厂仍在，注入面收紧）。`shared-xlsx`、`business-task-adapters` 的保护集变化以 `policyChanges` 登记，绑定基线提交 `35cba8c679ef675fa99889dd0db982e91e018cc6` 及其 `architecture/boundaries.json` blob `6972ba1acb7a7fe7471b669c7d524bac923ec746`。合入 release 时若基线变化，按历史检查要求改绑到新基线提交的原 blob。具体条目见第七节。

## 六、回滚

回滚代码即可恢复功能，但 D2 删除的用户数据不可恢复。

## 七、实施补记

实施中发现、与计划不同或计划未写明的事项，随实施补充。

- **工作目录**：实施在独立工作树 `.claude/worktrees/position-backend-reset` 中进行。开工时主检出目录里有其他进行中的未提交改动（网银账单相关），为避免互相覆盖未在主检出切换分支。
- **preload 命名空间**：在前端瘦身阶段即移除（计划写在主进程切换阶段），渲染层自此不再引用任何平盘接口。

### 7.1 三份清单的消费点

| 位置 | 使用的清单 | 效果 |
| --- | --- | --- |
| `archive-repository.js` `VISIBLE_BATCH_PREDICATE_SQL` | `ARCHIVE_HIDDEN_MODULE_IDS` | 列表、搜索、按号取批次、统计、最新批次不含平盘 |
| `controller.js` `_retiredArtifactFailure` | `ARCHIVE_HIDDEN_MODULE_IDS` | 按附件编号打开 / 另存按“存档文件不存在”处理 |
| `retention-policy.js` `RETIRED_SCOPE_IDS`、`module-scope-registry.js` | `ARCHIVE_HIDDEN_MODULE_IDS`；POSITION 范围与 POSITIONLINK 别名移除 | 保留期设置不列出、不可改；库中原有的平盘覆盖值原样保留 |
| `controller.js` `isBackendResetOutboxRecord`、`_deleteOwnerInventory` | `BACKEND_RESET_MODULE_IDS` | 见 7.2 |
| `settings-repository.js`、`archive-service.js`、`archive-repository.js` 其余跳过点（扫尾、待存档附件、流程绑定意图、到期候选）、`controller.js` `isRetiredOutboxRecord` | 仍只用 `RETIRED_MODULE_IDS` | 平盘不被跳过，走保留模块的通用路径 |

### 7.2 遗留现场的处理（spec D6，🔴 需人工复核）

- **进行中批次与 Task Run**：通用启动扫尾标为 `failed` / `ARCHIVE_TASK_INTERRUPTED`；待存档附件照常收口并计入清理闸门。原先平盘 owner 提供的“恢复批次保护”随 owner 删除，不再有批次被排除在扫尾之外。
- **outbox 通知**：口径是 spec D6 的“失败即丢弃”（用户 2026-12-07 再次确认）——平盘遗留通知只要这次重放没有成功就丢弃，不区分失败原因（含数据库被锁、存档盘离线这类可能自行恢复的故障），不留盘重试、不阻断启动。具体分四处：① 重放前预检：owner 无法解析但能从通知自身独立确认归属平盘的（顶层与 owner 里声明的 `moduleId` 至少一处、且全部是平盘），以及终态意图无法按现有 route 登记规范化的（令牌为空、route 未登记），直接丢弃，不写 Task Run；owner 无法解析且归属不明或声明冲突的不丢弃，仍由通用路径按原有方式报错。② 其余按通用路径逐条重放，业务收尾走 `legacy-position-terminal-route.js` 的空操作；重放直接抛出的当场丢弃并继续下一条（`replay-error`）。③ 对应批次已永久删除的不复活批次，按丢弃处置（`batch-deleted`）；建批次 / 追加整体失败或逐文件结果里有失败的（附件只登记了元数据、内容没有归档，平盘批次隐藏后也没有重试入口）不算重放成功，控制器不再继续重放任务终态（存档服务建批次时若附件元数据已全部落库会自行写入终态，这里不回滚，见 B219）。④ 一轮重放结束后仍留在 outbox 的平盘记录（Task Run 终态冲突、批次已不存在、建批次失败、附件未全部归档等）丢弃（`replay-incomplete`）。每条丢弃**先**写一条 `warning` 日志（“平盘对账后端已清空，丢弃遗留的存档 outbox 通知”，带 `outbox=<id> operation=<通道> taskRun=<id> batch=<批次号> reason=<owner-invalid|terminal-intent-invalid|replay-error|replay-incomplete|batch-deleted>`；无 owner 的追加通知没有批次号，改带 `batchId=<目标批次 ID>`；不写文件路径），**确认写入后再**从 outbox 移除：通知移除后无处补记，所以日志入口缺失、抛错或返回写入失败（`main.js` 的 `logWarning` 回传 `appendActivityLogEntry` 的结果）时不移除，通知留盘、不计入待重试数量（不阻断启动），下次重放再处置；日志已写但通知文件移除失败（Windows 上文件被占用等）的同样不向外抛——通知留盘、不计入已丢弃与待重试数量，另记一条“通知移除失败”日志，下次启动重做并再记一次。其他模块的记录不受影响，仍按原有规则保留待重试。
- **只追加、无终态意图的记录**（`metadata.positionOperationToken`）：`resolveOutboxTerminalIntent` 不再注入，追加完成即移除，对应批次由启动扫尾标中断。
- **到期清理的收口凭证**：`_deleteOwnerInventory` 对平盘批次在其 Task Run 已终态（`succeeded` / `failed` / `cancelled` / `interrupted`）时不再要求原 owner 收口凭证；Task Run 仍在进行中的照旧拒绝；前半段“outbox 仍引用该批次则拒绝”的检查保留。
- **到期候选**：`listExpiredBatches` 对平盘不排除进行中批次（与保留模块一致，区别于已下线模块），是否删除由上一条的删除准入把关。
- **删除计划里的受管源**（旧版把平盘导入暂存文件登记为 `owned-temp`）：受管源适配已删。`batch-delete-plan.js` 在适配不可用时调用 `ownedSourceConfirmedMissing`——计划内路径合法、且**计划登记的那个位置**确认不存在才按 `already-missing` 收口：暂存根还在时须是真实目录、真实路径与 dev / ino 同计划登记一致，根以下逐级是真实目录、且 dev / ino 与计划登记的上级目录身份（`expectedIdentity.parents`）一致，直到某一级不存在；暂存根不在时（含整个暂存目录已被启动清理删除），最近的现存上级须是目录且沿原路径解析到的仍是计划登记的真实位置。文件仍在，或任何一级是符号链接 / 联接点、非目录、身份不符（含原目录被移走后原位置另建同名目录、计划未登记该级身份），都保持 `ARCHIVE_DELETE_SOURCE_OWNER_UNKNOWN`，不删除、不收口。适配可用时仍先走原归属核验。
- **保留期**：批次的 `retention_until` 在建批时固化，到期清理按它执行；库里的平盘保留期覆盖值不再被读取，也不会被改写。spec §3 已按此修正措辞。
- **存档界面的模块清单**：平盘仍在主菜单的 `MODULES` 里，`src/renderer/dialogs/app-settings.js` 的存档模块筛选与期限模块兜底清单改由 `listArchiveVisibleModules()` 构造，排除渲染端声明的 `ARCHIVE_HIDDEN_MODULE_IDS`（须与后端 `BACKEND_RESET_MODULE_IDS` 一致，`archive-center-ui-contract.test.js` 核对）。
- **遗留发布记录**：`publication-recovery/archive-owner.js` 的两条平盘导出识别条目保留，`retired-recovery-actions.js` 把 `position:import`、`position:export-run` 加入只读过滤，避免遗留 journal / recovery hold 中止启动。

已知并接受的后果（B219）：升级后首次启动若恰好遇到数据库被锁、存档盘离线、暂存文件被占用，受影响的平盘遗留通知同样被丢弃，其对应的文件不再归档；丢弃都有处置日志可查。带 file-batch owner 的通知、以及存档服务建批次时自行写入终态的情形，附件归档失败时任务终态仍按通知原样写入（与其他模块“任务终态与附件归档状态分开记录”的口径一致），失败记在附件上而不是处置日志里。处置日志写入后未强制刷盘。平盘数据按 D2 本就在启动时无条件删除，历史批次隐藏。

### 7.3 与计划的偏离

| 项目 | 计划 | 实际 | 原因 |
| --- | --- | --- | --- |
| `business-task-adapters.restrictedApis` | 三个已删路径换成现存文件 | 原样保留 | 架构检查不要求路径存在；保留可防同名文件复活后绕过限制，且不触发策略变更 |
| 流程绑定意图不重放的两处过滤 | 改用 `ARCHIVE_HIDDEN_MODULE_IDS` | 不改，仍只跳过已下线模块 | 平盘的流程绑定意图按通用路径重放即可收口，无需跳过 |
| 遗留终态通知的丢弃条件（spec D6“失败则丢弃”） | 重放失败即丢弃 | 同计划；丢弃前须确认处置日志已写入 | 审查期间曾改成“存储暂不可用时保留”，但准确区分需要改所有模块共用的存档服务失败结果，用户 2026-12-07 确认回到“失败即丢弃”；日志确认是在 D6 之上加的保护，不扩大丢弃范围 |
| `scripts/integration/task-adapter-recovery.js` | 去掉平盘样例 | 改写为前置资金样例：文件任务（`pre-fund-reconciliation:export`）不带终态 route，ack 相关场景放在无文件任务（`pre-fund-reconciliation:run`） | `pre-fund-run` 的收尾只接受 operation owner；“文件任务 + 领域收尾故障”的组合在平盘删除后已无生产样例 |
| `tests/unit/architecture/memory-carriers.test.js` | 按 v3.2.20 先例改 `carrier-inventory.json` | 在测试里扣除已删文件的 2 条载体登记 | 不改动历史版本目录下的清单 |
| 升级兼容脚本里的“平盘模板用户版本仍可导出” | 写进升级兼容脚本 | 由 `template-resources-versions.js` 覆盖（平盘模板可导入、启用并经 `source().acquire` 取用） | 模板版本与启动清理互不相关，分开验证更直接 |
| backlog 中原平盘条目 | 13 条全部移入「已废弃」 | 10 条纯平盘条目（B36、B37、B53、B54、B56、B143–B147）移入「已废弃」（用户 2026-12-04 确认）；B41、B55、B63 只追加补充说明、继续保留 | 这三条还包含非平盘内容（重复入账匹配 Paired Parser、共享日期规范化、维护大账号） |

### 7.4 架构配置变更

`architecture/boundaries.json`：`shared-xlsx.requiredConsumers` 62 → 60（平盘导入的 5 条改指 `template-resources/xlsx-header-reader.js`，2 条随文件删除移除）；平盘 `shared-strings-provider.js` 兼容入口标 `retired`；`business-task-adapters.requiredConsumers` 3 → 2、`activationEvidence` 中的 `position-task-adapter.test.js` 换成 `position-backend-reset-registrations.test.js`、`allowedSites` 去掉 3 处已不存在的函数位置；`descriptor-composition.compositionEntrypoints` 29 → 26；`dynamicLoads` 去掉平盘 worker 目标与 `import-dispatch.js` 的登记（剩 15）；`renderer-position.allowedApiFields` 各键收紧为空。

保护集变化登记 4 条 `policyChanges`（`shared-xlsx.requiredConsumers`、`business-task-adapters.requiredConsumers`、`business-task-adapters.activationEvidence`、`$policy.dynamicLoads`），均绑定第五节的基线提交与 blob。

后台执行：`approved-execution-baseline.json` 只删 `position:import`、`position:export-run` 两条并重算计数（action 39 → 37），`approval` 追加本次授权说明（spec D7）；绑定合同按现有注册表重算（37 action / 83 TaskPolicy / 39 pair / 32 bound / 51 unbound）。执行描述符的两份固定基线 JSON 不改，测试按平盘前缀显式扣除（见 `tests/fixtures/execution-descriptors/README.md`）。

### 7.5 验证入口

- 单测：`position-legacy-data-purge`、`position-backend-reset-registrations`、`template-resources-position-structures`、`archive-center-controller`（文末 14 个平盘用例）、`archive-delete-plan-owned-source-missing`、`backend/database/archive-repository-position-hidden`、`renderer-position-reconciliation`、`archive-center-ui-contract`（存档模块清单）；renderer lifecycle 的 `app-settings` 夹具核对两个下拉框不含平盘。
- 集成：`scripts/integration/position-backend-reset-upgrade-compat.js`（v3.2.25 形态数据目录，真实 Main 启动两次，含真实设置弹窗里的模块下拉框；已列入集成 runner 的独占清单）；`template-resources-versions.js`、`bank-statement-input-template-version.js`、`shared-xlsx-boundary.js`、`archive-center-module-retention.js`、`archive-center-permanent-delete.js`、`task-adapter-recovery.js` 去平盘后的回归。
- 遗留项：`knowledge/backlog.md` B216（重做时须处理的事项）、B217（共享代码里的平盘专属分支）、B218（Windows 实机验收）、B219（失败即丢弃下已知并接受的后果）。
