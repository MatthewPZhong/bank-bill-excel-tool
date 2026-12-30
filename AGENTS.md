# AGENTS.md

项目事实、通用边界和资料入口维护在本文件；Codex 的条件化工作流见 `CODEX.md`。同一规则只维护一份正文，其他文件引用。

## 工作边界
- 遵守环境的指令层级和权限。实现请求持续推进已授权工作，不在首版后例行停等确认；仅要求分析、讨论或方案时不修改文件。
- 修改前检查 `git status --short` 和相关差异，保护用户及其他 Agent 的改动；遵循模块边界和现有模式，不做无关重构、加无关依赖或撤销无关工作。抽象须消除真实重复或符合已有模式。
- 未经明确要求不提交、推送、开 PR 或升版；真实数据和不可逆操作不得超出授权。不记录秘密、凭据、token 或敏感业务数据。
- 不擅改计划、业务/数据契约、回退、依赖、迁移策略或公共接口；认证、资金/计费/订单、安全/加密、兼容、并发/幂等行为变更须有明确任务或契约依据。
- 迁移须幂等且启动安全；单次运行的对账批量数据不得进入主数据库。side-DB 的路径、生命周期和清理规则须从仓库规则、实现及测试核实，不用摘要推断。
- 完成与影响相称的必要验证，如实报告结果及未验证项；专项要求和正式交付门禁按下表读取。

## 按需读取
按任务补齐相关代码和资料，不预读整套文档或 Skill。已掌握且确认未变的内容复用；上下文缺失、更新、范围扩大或发现冲突时补读。

| 触发条件 | 读取位置 |
|---|---|
| 用户提供 spec、存在重要未知项（定义见对应章节），或涉及业务语义、契约、迁移、跨模块设计变化 | `CODEX.md`「决策与 spec」及相关 spec |
| 独立并行工作、独立审查或专项 Skill 需求 | `CODEX.md`「协作与 Skill」 |
| 代码或测试变化，或需专项风险验证 | `CODEX.md`「验证与风险审查」 |
| PR-ready、正式 GUI 交付、升版、发布、合并或每周发版 | `CODEX.md`「交付门禁与完成」及相关 Skill |

`CLAUDE.md` 不作为 Codex 的独立必读来源。同层级旧文档/Skill 与本版的读取、委派或触发安排冲突时，说明并以本版为准；专项业务约束不因此免除。

## 项目与架构摘要

清结算小助手（`package.json` 的 `productName`；数据目录仍为 `Documents/网银账单生成小助手/`，见「存储位置」）：核心为网银账单——导入 Excel/CSV 账单，按模板映射列，导出标准化明细与余额 Excel；对账、清结算等其他模块见「模块资料入口」与「模块现行说明」。技术栈：Electron 36、原生 JavaScript、SQLite（`node:sqlite` 的 `DatabaseSync`）、SheetJS/XLSX；依赖版本以 `package.json` 为准。

- Renderer（`index.html`、`src/renderer.js`、`src/renderer-dialogs.js`）经 `src/preload.js` 的 `window.desktopApi` 连接 `src/main.js` 的 IPC 与业务编排。修改跨模块大文件时读相关逻辑与调用方，不强制通读全文件。
- `src/backend/database.js` 是 `AppDatabase` 门面，`database/` 下为迁移、仓储和工具；`src/backend/file-service.js` 是文件 IO 门面，`file-service/` 下为 readers、writers、normalizers、common；`src/main-process/` 管理 statement-session、statement-generation；`src/backend/*-store.js` 管理余额种子、调整和账户顺序/模式。
- 账单流程：`readers.js` 读表头/行 → 模板映射 → `normalizers.js` 规范日期/金额/币种 → 内存会话；按 MerchantId+Currency 选择大账号并写入 `lastFileImportContext` → 拆分/合并 → `writers.js` 导出。
- 主进程的 `lastGeneratedExports`、`statementImportSessions`、`lastFileImportContext` 不跨重启持久化；渲染层使用 `state`、DOM 缓存 `elements`，弹窗由 JS 动态创建，无独立 HTML 模板。
- 模板、映射、设置存 SQLite；导出、错误报告、余额种子和日志存文件系统。这里不是所有对账模块的存储清单。

## 模块资料入口

- [XLSX 公共基础设施](src/backend/xlsx/README.md)：两类 reader 能力、预算/关闭/临时资源所有权、兼容入口与代表性测试。
- [业务任务适配、prepare 资源所有权与终态路由](src/main-process/task-adapters/README.md)：registry、领域 owner、资源交接及 live/replay 收口。
- [Renderer 现行边界](src/renderer/README.md)：弹窗宿主、领域状态迁移、脚本装配及生命周期验证。

## 常用命令
以实际 `package.json.scripts` 为准；配置与文档不符时核实并说明。

| 用途 | 命令 |
|---|---|
| 开发 / lint | `npm start` / `npm run lint` |
| 单测 / 覆盖率 | `npm run test:unit` / `npm run test:unit:coverage` |
| 单个单测 | `node --test tests/unit/<文件>.test.js`（`test:unit` 不支持过滤，会跑全部） |
| 集成 / smoke | `npm run test:integration` / `npm run smoke`；smoke 属于集成级验证 |
| 单个集成脚本 | `node scripts/integration/<模块>-<功能>.js`；新脚本放该目录即被 runner 自动纳入 |
| 完整本地门禁 | `npm run release-check` |
| 界面预览 / 启动性能 | `npm run preview`、`npm run preview:account` / `npm run startup:measure` |
| Windows 构建 | `npm run dist:win`（安装包＋便携版）、`npm run dist:win:portable`（便携版）、`npm run dist:win:setup`（NSIS 安装包） |

`npm run test:integration`（含 `release-check`）全部通过且脚本增删或用例数变化时，会回写已跟踪的 `rules/integration-test-policy.md`「七」章节，工作区因此出现改动；单独运行集成脚本不回写，单测日志写入已忽略的 `logs/unit-tests/`。

## 存储位置
除数据库外，以下相对路径均以 `Documents/网银账单生成小助手/` 为根目录。

| 数据 | 路径 |
|---|---|
| 主 SQLite | `{userData}/tool-data.sqlite` |
| 模板文件用户版本 | `{userData}/template-resources/<模板>/<版本>.xlsx`；元数据与变更记录在主 SQLite |
| 账户管理原表 | `{userData}/bank-accounts/<sha256>.<扩展名>`；元数据与账户行在主 SQLite |
| 线下调拨单的原始账单 | `{userData}/offline-allocation/source-files/<sha256>.<扩展名>`；模板、映射与调拨单行在主 SQLite |
| 导出 / 错误报告 | `exports/{date}/` / `error-reports/{date}/` |
| 活动日志 | `logs/{YYYY-MM}/{MM-DD}/{error,warning,info}.log`（JSON Lines；`app_activity_log.txt` 自 v2.1.12 起不再写入） |
| 平盘订单销账处理的输入、运行结果、批次与原始导入文件 | `{userData}/run-data/position-recon/{inputs,runs,batches,originals}/`；目录、设置与原始文件归属在主 SQLite |
| 平盘资金性质校验的同类数据 | `{userData}/run-data/position-fund-nature/{inputs,runs,batches,originals}/`；目录与设置在主 SQLite，与销账共用的两张表仍在上一行的目录里 |
| 平盘对账数据匹配的运行结果、批次与原始文件 | `{userData}/run-data/position-data-matching/{runs,batches,originals}/`；目录与设置在主 SQLite，没有自己的输入表 |
| 余额种子 / 模板库 | `balance-seeds/` / `templates/template-library.json` |
| Billflow 自动化日志 / 任务账本 / 被任务覆盖的原余额记录 | `automation/automation_activity_log.txt` / `automation/ledger.json` / `automation/restore/` |
| AI助手 的命令行工作目录 | `{userData}/ai-assistant/workdir`（专用空目录；设置与密文 Key 在主 SQLite，对话内容不落盘）|

## 约定与分支
- 界面、用户输出、文档、错误及注释使用中文；代码、注释、文档、提交、PR 和生成产物不加 AI 署名或标识。
- 测试夹具与预览样例里的银行、地区、时区和账号写法见 `rules/coding-style.md`「测试与预览数据」。
- 自定义错误为 `src/backend/file-service/common.js` 的 `FileValidationError`（code、message、detail lines、context）；固定字段以 `__FIXED__:` 开头，如 `__FIXED__:MerchantId=NET001`。
- `src/backend/database/migrations.js` 在每次启动时执行迁移。
- `main` 始终可发布；本地 `main` 默认跟踪远端 `main`，不作为长期预发集成分支。1.5.x 旧线的维护修复仍可走 `v1.5.x`；常规每周版本使用 `release/<版本号>` 作为集成与冻结分支。
- 本轮 `release/<版本号>` 与独立模块分支以已确认的上一正式发布标签对应提交为基线，不直接沿用旧 release 分支的浮动末端；发布前核对并纳入最新 `origin/main` 的必要更新。模块分支先合入本轮 release，再通过 `release/<版本号> -> main` 的 PR 以 merge commit 正式合并（不用 squash / rebase：架构检查的策略历史要求 release 侧提交在 main 中可达）；已有集成成果直接核验复用，不重建或清空分支。
- 正式发布标签使用附注标签 `v<版本号>`，仅在 `release/<版本号>` 的 PR 合入远端 `main` 且最终检查通过后，创建到当前 `origin/main` 的提交并推送。
- 当前版本线的紧急修复不等周一窗口：从最新正式标签对应提交建 `release/<下一补丁版本>`，只纳入修复，按 weekly-release 清单 C–G 完成门禁、PR、标签与发布核验。进行中的 release 若已占用该版本号，顺延为再下一个版本号，并在其 B6 合入 main 上的修复后重验。
- 分支保留：已被正式标签包含的 release 与模块分支，在该版本发布核验完成后可删除，删除远端分支须按批列出并获授权；未被任何正式标签包含的分支不删，先确认去向（并入后续版本、登记 `knowledge/backlog.md` 顺延或注明废弃）。`main` 与旧版本维护线（如 `v1.5.x`）长期保留。
- 每次发布同步更新 `CHANGELOG.md`、`docs/VERSION_FEATURE_HISTORY.md`、`docs/USER_GUIDE.md`，以及升级后弹窗用的 `src/main-process/release-notes/release-notes.json`。

## 模块现行说明
- [应用恢复与共享发布恢复](src/main-process/application-recovery/README.md)：应用阶段、平台扫描事实、participant/owner 接口、授权与调用边界。
- [VCC 纯 hash 与映射血缘合同；原表预检与正式导入](src/backend/vcc-financial-op/README.md)：纯函数依赖、旧导出兼容；导入的读取方式、预检线程、内存准入与验证入口。
- [设置 → 账户管理](src/main-process/bank-accounts/README.md)：清结算银行账户表的存放、导入/导出、对外只读接口与验证入口。
- [网银账单「余额校验」模式](src/main-process/balance-check/README.md)：余额账单与余额管理记录的比对与补入口径、明细+余额账单模板在制作网银账单时的自动核对、IPC 登记与验证入口。
- [网银账单「存在Pending账单」](src/main-process/statement-pending-bill/README.md)：过渡态 / 终态的识别字段与判定规则、反向明细与冲销日、记录与撤回、Billflow `warning` 回执、验证入口。
- [Billflow 自动化对接](src/main-process/billflow-automation/README.md)：设置 → AI设置的启用开关与银行对照、交换目录的任务处理、无交易结转与回滚口径、验证入口。
- [Amazon Inbounds单管理](src/main-process/amazon-inbounds/README.md)：原始表导入比对、置入汇率制单与重新制单、Batch # 与 USD 口径、数据管理三栏与回导关联表、IPC 登记与验证入口。
- [业务OP校验](src/main-process/biz-op-check/README.md)：由下线的业务OP数据核对重做；区间核对口径、按（类型，日期，BU）替换、结果版本与「输入已变更」、自管的 run-data 目录、IPC 登记与验证入口。
- [表格文件数据处理](src/main-process/table-file-processing/README.md)：流程（合并 / 拆分 / 合并 → 拆分）、单遍分流与行数守恒、字段格式与数透表口径、输出文件夹与执行记录、多线程与改用一个线程的情形、IPC 登记与验证入口。
- [线下调拨单制作](src/main-process/offline-allocation/README.md)：模板与 20 列映射、整批不生成与仅提示的口径、原始账单存放、数据管理两栏、IPC 登记与验证入口。
- [应用后台、托盘与开机自启动](src/main-process/app-background/README.md)：设置 → 通用设置的两个勾选框、点 × 隐藏到托盘的判定、不启用的运行方式、与 main.js 的接缝。
- [平盘对账数据处理 · 平盘订单销账处理](src/main-process/position-recon/README.md)：重做的第一阶段；四张输入表、渠道分工与账期、配对与回填口径、待确认表与调整、批次、原始导入文件与删除、自管的 run-data 目录、IPC 登记与验证入口。各功能共用的服务外壳、任务通道、输入表与作废规则也在这里。
- [平盘对账数据处理 · 平盘资金性质校验](src/main-process/position-recon/fund-nature/README.md)：重做的第二步；换汇判定与回填口径、调拨平盘对账单、买入方流水补导、待确认与强行确认、批次、自管的 run-data 目录与验证入口。
- [平盘对账数据处理 · 平盘对账数据匹配](src/main-process/position-recon/data-matching/README.md)：重做的第三步；依据前两步的哪个批次、归笔与分轮配对、主对账ID、沿用以前批次、不平表与人工归组、四个导出文件、自管的 run-data 目录与验证入口。
- [AI助手浮窗](src/main-process/ai-assistant/README.md)：仅聊天的边界与固定命令行参数、设置键、浮窗与对话的结构、两种接入、内存准入与验证入口。

- G7 执行与归档静态装配：[execution-descriptors/README.md](src/main-process/execution-descriptors/README.md)。

## 架构检查资料入口

- [架构边界检查](architecture/README.md)：配置、运行命令、历史防倒退、激活与兼容入口维护。
