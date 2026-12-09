# v3.2.26 发布记录

## 本轮信息

| 项目 | 事实 |
| --- | --- |
| 目标版本 | 3.2.26 |
| 操作范围 | 2026-12-08 用户要求：把本地所有功能分支合入本地 release 分支，让 Codex 审查三轮，最后自审。未授权推送、开 PR、升版与发布 |
| 基线 | 正式标签 `v3.2.25` → `35cba8c6` |
| release 分支 | `release/v3.2.26`（工作树 `.claude/worktrees/release-v3.2.26`），从基线新建 |
| 远端 main | `b5d49722`：基线之后只多了 v3.2.25 发布记录（PR #266），尚未合入 release，留到清单 B6 |

## 纳入范围（清单 B5）

| 内容 | 源分支 | 选定 SHA | 处置 | 合并提交 |
| --- | --- | --- | --- | --- |
| 平盘对账数据处理：清空后端、保留前端主面板 | `feat/position-backend-reset` | `3a2530ab` | 纳入 | `4aae38e5` |
| 工具箱拆分 / 合并：主进程减负、崩溃留痕与大 CSV 支持 | `fix/toolbox-worker-hardening` | `48706510` | 纳入 | `5bd132d0` |
| 网银账单「单一日期文件过滤原始账单」 | `feat/single-date-statement-filter` | `e0a4a1eb` | 纳入 | `877bf647` |
| 外观设置「动态背景特效」 | `feat/dynamic-background-effect` | `144bc25a` | 纳入 | `a7cd950e` |
| 新模块「Amazon Inbounds单管理」 | `feat/amazon-inbounds-management` | `54164c89` | 纳入 | `8833019b` |
| 「通用设置」（托盘 / 开机自启动）与 AI助手浮窗 | `feat/ai-assistant-floating-window` | `9e7885b2` | 纳入 | `f8e49786` |
| 测试夹具与预览样例改用海外银行 | `chore/test-fixture-overseas-banks` | `f1140853` | 不纳入：不是功能分支；基于 v3.2.22（`ba4e8fb9`），提交说明写明未跑测试 | — |
| v3.2.23 发布记录补记 | `docs/v3.2.23-release-record`（PR #262） | — | 不纳入：直接对 main 的文档 PR | — |

六个分支都以 `v3.2.25` 为起点，按开始时间先后以 `--no-ff` 合入。

合入处理：

- `knowledge/backlog.md`：各分支都在「未实施」顶部追加条目，按两边都保留合并，编号冲突见下节。
- `rules/integration-test-policy.md`：冲突只在「七」的自动同步表，合并时取 release 侧，由 `npm run test:integration` 重新生成。
- `src/main.js`：平盘清空删掉了 `INPUT_STRUCTURES` 的引用与用法，Amazon 在同一处新增 `createAmazonInboundsService`，只保留后者；`electron` 的导入取并集（工具箱的 `crashReporter`、AI助手的 `Menu` / `safeStorage` / `Tray`）。
- `src/main-process/archive-center/task-policy-registry.js`：「取消进行中任务」清单去掉平盘的 3 个通道，保留 AI助手的 `assistant-window:cancel`。
- 设置弹窗（`src/renderer/dialogs/app-settings.js`）的存档模块筛选：在平盘的 `listArchiveVisibleModules()` 之上再排除 Amazon（它不接存档中心）；`tests/unit/archive-center-ui-contract.test.js` 改按 `...listArchiveVisibleModules()` 的展开调用点计数。
- IPC 与登记数量的断言按合并后的实际数量重算：`archive-task-policy-registry.test.js`（reserve 36、no-file 47、exclude 138、support 27，共 248）、`execution-descriptor-archive-baseline.test.js`（registry 共 221 项，新增准备期策略按通道名排序合并）、`release-renderer-policy.test.js`（Renderer 登记 28 项、active 23 项）。
- `AGENTS.md`、`src/renderer/README.md`：两边新增的说明都保留。
- `architecture/boundaries.json`：按 base / 两侧做结构化三方合并，没有同一字段两边都改的情况；`policyChanges` 保留两边新增的记录。

架构策略历史补登（`policyChanges`，做法同 v3.2.24 合入 `feat/billflow-automation`）：架构检查要求历史上每个提交里的保护字段，到当前都有一条从该提交出发的登记链。平盘清空放宽的 3 个字段（`shared-xlsx.requiredConsumers`、`business-task-adapters.requiredConsumers`、`business-task-adapters.activationEvidence`）只登记在 `v3.2.25` 上，其余五个分支的提交都是 `v3.2.25` 的后代，仍持有清空前的值，按各分支头提交（`48706510`、`e0a4a1eb`、`144bc25a`、`54164c89`、`9e7885b2`）各补登 3 条。AI助手放宽的 2 个字段（`renderer-dialog-app-settings.allowedApiFields`、`renderer-dialog-ai-settings.allowedApiFields`）按 release 侧合入前的提交 `8833019b`（已含其余五个分支）各补登 1 条。共 17 条，`from` / `to` 与原登记逐项相同，只换来源提交。

## backlog 编号重排

各分支从同一基线各自接续编号，B206–B213 被多个分支同时占用（main 上 v3.2.25 发布记录也已用掉 B206、B207）。保留已在 main 上的 B206、B207，以及工具箱的 B208–B213、AI助手的 B214–B215，其余按下表改号，spec、TechDoc、模块说明、注释与测试里的引用同步修改。各分支提交说明里的旧编号不改，按本表对照。

| 分支 | 原编号 | 新编号 |
| --- | --- | --- |
| `feat/position-backend-reset` | B210、B211、B212、B213 | B216、B217、B218、B219 |
| `feat/single-date-statement-filter` | B208、B209、B210 | B220、B221、B222 |
| `feat/amazon-inbounds-management` | B206、B207、B208、B209、B210、B211、B212 | B223、B224、B225、B226、B227、B228、B229 |

## 集成后修正

| 提交 | 内容 |
| --- | --- |
| `1b4d4f93` | 合并后全量单测发现的登记断言：`execution-descriptor-composition.test.js` 的存档策略总数改为 221（平盘清空后 198，加动态背景 1、Amazon 10、通用设置与 AI助手 12）；`renderer-amazon-inbounds.test.js` 按 `listArchiveVisibleModules()` 的新写法核对 Amazon 的排除。E13-G 覆盖报告按 `--write` 更新 `task-policy-registry.js`、`legacy-task-policies.js` 的文件摘要 |
| `fb2ab762` | 架构策略历史补登 17 条（见上节） |
| `c9edaf2a` | AI助手分支原有的测试竞态：整套单测并发时假命令行启动超过 400ms，超时先到、记录未写出，两个超时用例偶发 ENOENT。改为 1500ms，判定口径不变。`feat/ai-assistant-floating-window` 上同一文件未改，该分支继续开发时需同步 |

## 验证记录

| 时间点 | 命令 | 结果 |
| --- | --- | --- |
| 合入全部六个分支后 | `npx eslint src/` | PASS |
| 同上 | `node scripts/check-architecture.js` | 补登前 FAIL（176 条 `ARCH-POLICY-HISTORY`），补登后 PASS（检查 625 个提交） |
| 同上 | `node scripts/check-background-execution-manifest.js` | `--write` 后 PASS：222/222 surfaces、39 legacy pairs |
| 同上 | `npm run test:unit` | 615 个文件，3 个失败，均已在 `1b4d4f93`、`c9edaf2a` 修正，相关测试文件复跑通过 |
| 集成修正提交后（`1b00b664`） | `npm run release-check` | PASS：lint、架构检查、smoke 通过；单测 10466 个用例 0 失败；集成 101 个脚本、4452 个用例全部通过，回写清单（`dc5a3975`） |

## Codex 审查

审查口径：`codex review`，基线 `35cba8c6`（`git diff 35cba8c6`，含未提交修改），只读；评级按「普通文件 / 正常操作可触发才评 P1，需刻意构造或外部故障叠加的最高 P3」；各分支已拍板或已登记 backlog 的不重报。提示词重点是集成冲突处理与模块之间的相互影响。

### 第 1 轮

结果：P1 1 条、P2 2 条、P3 2 条，全部核实成立，均为各分支原有的问题，不是合入冲突处理引入的。全部修复。

| 级别 | 模块 | 问题 | 核实 | 处理 |
| --- | --- | --- | --- | --- |
| P1 | Amazon | 16 位编号粘进常规格式单元格，Excel 存成末位 0（`1234567890123450`），在 15 位有效数字以内，照常读入；卖家 ID 可能错、同一笔可能换个指纹再制单 | 成立：与 spec §11.8「16 位以上的整数编号拒绝」不符，新用例在修复前失败 | `readIdentifier` 对数值标识再按金额的范围口径（整数部分不超过 15 位）拒绝，提示改成文本；原始表、关联表回导各补用例。资金口径，列入 B223 第 8 项人工复核 |
| P2 | 单一日期过滤 | 补录余额后重新生成在合并后的明细上重算依据，源行号在文件之间重复，别的文件同一行号上读不准的标记会连累，误报「依据的余额已被删除」 | 成立：按三文件样例复现。只会多拦，不会少拦 | 第一次生成时按文件算好留下的依据（`singleDateKeptDays`）随合并结果保存，重新生成时沿用；会话副本一并复制。补用例，spec §3.9 记一句 |
| P2 | AI助手 / 通用设置 | 开机自启动静默启动期间，用户双击打开应用（第二个实例）被启动屏障直接丢弃，启动完成后主窗口仍隐藏 | 成立 | 启动完成前收到的打开请求先记下，启动成功后显示主窗口；失败路径仍不显示。启动契约测试同步，spec 假设 A1 记一句 |
| P3 | 工具箱崩溃留痕 | 打包版启动测量只设 `APP_STARTUP_METRICS_PATH`，崩溃留痕仍会安装，与 TechDoc「启动测量下不安装」不符 | 成立 | 改与托盘等后台常驻能力共用 `isBackgroundRuntimeAllowed`（已有用例覆盖该变量）；启动契约测试加断言，TechDoc 记一句 |
| P3 | 设置预览 | 存档设置预览的期限模块清单列出 Amazon，正式后端没有 | 成立（自审也注意到） | 预览清单同样排除 Amazon，`renderer-amazon-inbounds.test.js` 补断言 |

验证：Amazon 相关单测 137 个、生成账单相关单测 268 个、启动与设置契约测试 76 个全部通过；`statement-single-date-filter.js` 100/100、`amazon-inbounds-pipeline.js` 11/11；渲染层生命周期 `app-settings`、`general-settings` 40/40；`npx eslint src/` 通过；E13-G 摘要按 `--write` 更新后通过。

### 第 2 轮

结果：P1 2 条、P2 3 条、P3 1 条，全部核实成立。修复 4 条，2 条不修（理由见表）。

| 级别 | 模块 | 问题 | 核实 | 处理 |
| --- | --- | --- | --- | --- |
| P1 | 单一日期过滤 | 几个拆分行合并成一行（本金减手续费的净额）时，只核对代表行的币种列；手续费子行的币种列在文本型 .xls 里读变样（`036` 读成 `36`）也被当成可靠，净额照常去掉 | 成立：新用例在修复前失败 | 合并结果带上全部子行的币种列（`splitCurrencySourceFields`），逐个核对、任一读变样整行不动；补用例（读变样不去、都可靠照常去），spec §3.1 记一句 |
| P1 | 单一日期过滤 | 原生 xlsx / xls 的账号是数值、带 `00000` 这类补零格式时（`123` 显示为 `00123`），没有被标为读不准，余额管理里有 `123` 那天的余额时会去掉旧日期明细 | 成立 | **不修，登记并请用户决定**。要修须按余额校验对数值账号的那套原文核对（行列继承的格式、条件格式、显示文本、十进制原文），xlsx 需多读一遍，超出本轮集成范围；照搬文本型 .xls 的口径（数值一律算读不准）又会让 xlsx 的数值账号永远不去掉。实际误删须同一银行同时有 `00123` 与 `123` 两个账户，而这种情况下两个账户的交易本来就会合在一起（B221）。已更正 B221 里「不会误删」的说法、补上这种情况，列入人工复核；spec §3.1 记一句 |
| P2 | AI助手 | 直连接入的流以 UTF-8 BOM 开头时，第一行不以 `data:` 开头，第一段回复被整段跳过 | 成立：新用例在修复前失败 | 只对整条流的第一行去掉 BOM（按字节攒成整行后才解码，BOM 跨分片也覆盖）；补用例 |
| P2 | AI助手 | `finish_reason` 为 `length`（达到长度上限）、`content_filter`（被内容审核中断）时当成正常答完，用户不知道回复没写完 | 成立：新用例在修复前失败 | 解析器记下最后一个非空的结束原因；这两种以错误结束并说明原因，已显示的文字保留（浮窗在回复下面追加提示），这段回复照常作为上一轮带进追问；没出一个字就被内容审核拦下的单独提示。补用例，spec §9.2.6 记一句 |
| P2 | AI助手 / 通用设置 | macOS 上开机自启动静默启动期间点程序坞图标（`activate`），启动完成后主窗口仍隐藏 | 成立 | **不修**，降为 P3：产品只发布 Windows 版（`package.json` 只有 `dist:win*`）；macOS 首次启动也会触发 `activate`，不能照搬第 1 轮第二个实例的做法一律记下 |
| P3 | Amazon | 第 1 轮补的拦截借用金额的范围判断，连小数部分超过 15 位的也拒绝，`1E-16` 这样的数值标识读不进来 | 成立：新用例在第 1 轮的写法下失败 | 只看整数部分的位数；成对用例（`1E-16` 照常读、`1234567890123450` 仍拒绝），B223 第 8 项同步 |

自审另登记 B230（P3 · 已知问题）：开启应用后台加开机自启动后，Windows 关机 / 注销时 Electron 不发 `quit`，会话标记几乎每次残留，开机在 error 日志里记一条「上次运行未正常结束」。只写日志、不影响业务数据。

验证：`single-date-filter.test.js` 22/22；文件读取、生成账单、拆分相关单测 1424 个，除误纳入的 `tests/unit/README.md` 外全部通过；AI助手解析、直连、对话单测 86/86；Amazon 读取单测 35/35；拆分、生成账单、单一日期、Amazon、AI助手、工具箱相关集成脚本 40 个全部通过（`statement-single-date-filter.js` 100/100、`statement-bill-split-fee-bill.js` 134/134、`ai-assistant-pipeline.js` 10/10、`amazon-inbounds-pipeline.js` 11/11）；`npx eslint src/` 通过。
