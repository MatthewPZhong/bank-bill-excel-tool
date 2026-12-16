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
| `6853a301` | 同一测试文件的另一处计时：「硬超时仍在限时内收尾」的上限 1.9 秒没算上强制结束的重试间隔（500ms），启动器退出稍晚时收尾落到下一次检查，单独跑也会到 1.9 秒（第 3 轮修复后的完整门禁里超出 3ms）。放宽到 3.4 秒，仍能发现一直等派生进程退出的回归；只改测试。同样需要同步到 AI助手分支 |

## 验证记录

| 时间点 | 命令 | 结果 |
| --- | --- | --- |
| 合入全部六个分支后 | `npx eslint src/` | PASS |
| 同上 | `node scripts/check-architecture.js` | 补登前 FAIL（176 条 `ARCH-POLICY-HISTORY`），补登后 PASS（检查 625 个提交） |
| 同上 | `node scripts/check-background-execution-manifest.js` | `--write` 后 PASS：222/222 surfaces、39 legacy pairs |
| 同上 | `npm run test:unit` | 615 个文件，3 个失败，均已在 `1b4d4f93`、`c9edaf2a` 修正，相关测试文件复跑通过 |
| 集成修正提交后（`1b00b664`） | `npm run release-check` | PASS：lint、架构检查、smoke 通过；单测 10466 个用例 0 失败；集成 101 个脚本、4452 个用例全部通过，回写清单（`dc5a3975`） |
| 三轮审查修复后（`6bcf5450`） | `npm run release-check` | FAIL：单测 10476 个用例 1 个失败，为 AI助手命令行硬超时用例的计时上限（见上节 `6853a301`），其余通过 |
| 计时用例修正后（`6853a301`） | `npm run release-check` | PASS：lint、架构检查（634 个提交）、smoke 通过；单测 10476 个用例 0 失败（4 个跳过）；集成 101 个脚本、4452 个用例全部通过（用例数不变，清单不需要回写） |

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
| P1 | 单一日期过滤 | 原生 xlsx / xls 的账号是数值、带 `00000` 这类补零格式时（`123` 显示为 `00123`），没有被标为读不准，余额管理里有 `123` 那天的余额时会去掉旧日期明细 | 成立 | **不修，登记；用户决定顺延（不在 v3.2.26 修）**。要修须按余额校验对数值账号的那套原文核对（行列继承的格式、条件格式、显示文本、十进制原文），xlsx 需多读一遍，超出本轮集成范围；照搬文本型 .xls 的口径（数值一律算读不准）又会让 xlsx 的数值账号永远不去掉。实际误删须同一银行同时有 `00123` 与 `123` 两个账户，而这种情况下两个账户的交易本来就会合在一起（B221）。已更正 B221 里「不会误删」的说法、补上这种情况，列入人工复核；spec §3.1 记一句 |
| P2 | AI助手 | 直连接入的流以 UTF-8 BOM 开头时，第一行不以 `data:` 开头，第一段回复被整段跳过 | 成立：新用例在修复前失败 | 只对整条流的第一行去掉 BOM（按字节攒成整行后才解码，BOM 跨分片也覆盖）；补用例 |
| P2 | AI助手 | `finish_reason` 为 `length`（达到长度上限）、`content_filter`（被内容审核中断）时当成正常答完，用户不知道回复没写完 | 成立：新用例在修复前失败 | 解析器记下最后一个非空的结束原因；这两种以错误结束并说明原因，已显示的文字保留（浮窗在回复下面追加提示），这段回复照常作为上一轮带进追问；没出一个字就被内容审核拦下的单独提示。补用例，spec §9.2.6 记一句 |
| P2 | AI助手 / 通用设置 | macOS 上开机自启动静默启动期间点程序坞图标（`activate`），启动完成后主窗口仍隐藏 | 成立 | **不修**，降为 P3：产品只发布 Windows 版（`package.json` 只有 `dist:win*`）；macOS 首次启动也会触发 `activate`，不能照搬第 1 轮第二个实例的做法一律记下 |
| P3 | Amazon | 第 1 轮补的拦截借用金额的范围判断，连小数部分超过 15 位的也拒绝，`1E-16` 这样的数值标识读不进来 | 成立：新用例在第 1 轮的写法下失败 | 只看整数部分的位数；成对用例（`1E-16` 照常读、`1234567890123450` 仍拒绝），B223 第 8 项同步 |

自审另登记 B230（P3 · 已知问题）：开启应用后台加开机自启动后，Windows 关机 / 注销时 Electron 不发 `quit`，会话标记几乎每次残留，开机在 error 日志里记一条「上次运行未正常结束」。只写日志、不影响业务数据。

验证：`single-date-filter.test.js` 22/22；文件读取、生成账单、拆分相关单测 1424 个，除误纳入的 `tests/unit/README.md` 外全部通过；AI助手解析、直连、对话单测 86/86；Amazon 读取单测 35/35；拆分、生成账单、单一日期、Amazon、AI助手、工具箱相关集成脚本 40 个全部通过（`statement-single-date-filter.js` 100/100、`statement-bill-split-fee-bill.js` 134/134、`ai-assistant-pipeline.js` 10/10、`amazon-inbounds-pipeline.js` 11/11）；`npx eslint src/` 通过。

### 第 3 轮

结果：P1 1 条、P2 1 条、P3 1 条，全部核实成立，全部修复。

| 级别 | 模块 | 问题 | 核实 | 处理 |
| --- | --- | --- | --- | --- |
| P1 | Amazon | 条件格式能给标识列的数值换数字格式（大于 0 时按 `000000` 显示，表里看到 `000123`），公共读取器只给出单元格自身的格式，原始表读入 `123` 并写进结果表的收款标识 | 成立：新用例在修复前失败 | 标识列（按 `readIdentifier` 读的列）出现数值单元格时，扫描完再按工作表的条件格式核对：判定复用 `file-service/readers.js` 的 `conditionalNumberFormatAreas`（与查重、余额校验同一口径，本轮新增导出），工作表只读 sheetData 之外的部分；落在会改数字格式的条件格式里、或条件格式核对不了的，整份拒绝并提示改成文本。原始表导入与关联表回导都核对；只改底色、或只覆盖金额列的条件格式不受影响。新文件 `src/backend/amazon-inbounds/conditional-number-format.js`。资金口径，B223 第 8 项补记、列入人工复核；spec R3、模块说明同步 |
| P2 | Amazon | 确认令牌到期后只在签发下一枚时才清理：停在确认页不再操作（如主窗口隐藏到托盘），整批待写入的明细一直留在内存里 | 成立 | 每枚令牌签发时挂一个到期定时器（不让进程为它留着），到期即删；提交、放弃、被挤掉时撤掉定时器。定时器可注入，补用例；模块说明同步 |
| P3 | 单一日期过滤 | 合并成净额的拆分行只带代表行的长数字标记：手续费子行的币种是读不准的长数字（如映射到 USD 的 19 位数值别名）时，合并前保留并提示，合并后同一行被去掉、没有提示 | 成立：按审查给的条件复现；新用例在修复前失败 | 合并时把各子行币种列的标记记到净额行的 Currency 上（与发生额来源的汇总方式相同），提示与保留结果和不合并时一致；spec §3.1 记一句 |

验证：Amazon 读取单测 37/37、服务单测 34/34；`single-date-filter.test.js` 23/23；文件读取、生成账单、拆分、单一日期、Amazon 相关单测 1670 个全部通过；集成脚本 `amazon-inbounds-pipeline.js` 11/11、`statement-single-date-filter.js` 100/100、`statement-bill-split-fee-bill.js` 134/134、`statement-bill-split-row-filter.js` 25/25、`statement-long-number-precision.js` 32/32、`statement-balance-check.js` 86/86、`statement-duplicate-row-filter.js` 30/30、`statement-generation-pipeline.js` 45/45；`npx eslint src/`、`node scripts/check-architecture.js` 通过。条件格式核对另用临时文件实测：sheetData 之后 15MB 照常判断、超过 16MB 与找不到 sheetData 时按无法确认处理，均不卡住。

## 最终自审

范围：六次合并的冲突处理（`git show --remerge-diff` 逐个复核）、两个以上模块同时改动的共享文件、模块之间的相互影响，以及三轮集成审查的修复本身。

结论：除下面登记的 B230 外，没有发现需要修改的问题。

- 冲突处理：`src/main.js` 的 `electron` 导入取并集；平盘专用的 `INPUT_STRUCTURES` 导入随平盘清空去掉，当前代码没有残留引用（Amazon 分支里的 3 处与 v3.2.25 相同，都属平盘）。存档「取消进行中任务」清单、设置弹窗的存档模块筛选、`AGENTS.md`、`src/renderer/README.md` 的合并结果正确。
- 共享文件：`preload.js`、`main.js`、`renderer.js`、`app-settings.js`、`task-policy-registry.js`、`database.js` 里没有重复的对象键（lint 只开 `no-undef`，查不出这一类，另用脚本按语法树扫过）。两个新迁移（模板的单一日期过滤列、Amazon 台账表）都已接入启动迁移，且可重复执行。主模块清单（`settings-repository.js` 的 `ALL_MODULE_IDS` 与 `renderer.js` 的 `MODULES`）一致。
- 模块之间：
  - 深色模式调度会给所有窗口刷背景色，AI助手浮窗已在自身屏蔽，透明窗口不会被刷成不透明。
  - 平盘旧库清理在主库初始化之后、任何存档与恢复入口之前；平盘导入暂存目录在存档中心初始化（含遗留终态通知重放）之后才删。
  - 单一日期过滤在 Billflow 自动化里有单独的审计记录，任务失败时也写明去掉了哪些行。
  - Amazon 的样式取深色模式的颜色变量，深色模式与动态背景下不会出现整块白底。
  - 托盘常驻加开机自启动后的关机日志噪音，登记 B230。
- 三轮修复本身：逐段复读了差异。第 1 轮的数值标识拦截在第 2 轮收窄过一次；第 3 轮的条件格式核对另实测了读取上限与缺 sheetData 的分支，提前停止读取时底层 zip 读取流随之销毁，关闭不会卡住。
- 发布说明需写明：Amazon Inbounds单管理默认不启用（新老用户相同，与其他非默认模块一致），要在设置的模块启用列表里勾选。

## 发版（2026-12-08 用户要求执行 v3.2.26 发版流程）

操作范围更新：用户 2026-12-08 要求执行 v3.2.26 的发版流程，授权推送 release、开 PR、升版、合并、打正式标签与发布。

### 合入最新 main（清单 B6）

`origin/main` 为 `b5d49722`（基线之后只有 v3.2.25 发布记录，PR #266），以 `02fa0d3f` 合入。冲突只在 `knowledge/backlog.md`「未实施」顶部的新增位置，两边都保留，按编号排为 B230 … B208、B207、B206。

### 遗留项处置（清单 B4）

- **顺延到 v3.2.27**：B47、B48、B52、B55、B70、B75、B77、B79、B86、B92、B105、B120（本轮未纳入修复或验收）；B206（main 上登记、目标 v3.2.26 的 P2，只在日志目录不可写时触发、与资金无关；release 已完成集成审查，不在发版阶段追加未经审查的代码改动）。
- **已随本轮移入「已废弃」**：B53、B54、B56（平盘后端清空，`feat/position-backend-reset`，用户 2026-12-04 确认）。
- **保持原状**：B147、B169、B190、B192、B194、B202、B203（目标为之前版本「发布后」，目前没有完成证据）；B189、B201（Billflow 联调前）。目标「未定」或按触发条件实施的条目本轮未触发：B161、B162、B163 的触发条件是网银账单读取或读取库改动，本轮单一日期过滤只在读取结果之后判断、Amazon 复用了 `readers.js` 的条件格式判定（新增导出，未改读取范围），不处理。

### 版本与文档（清单 C1、C2）

- `package.json` / `package-lock.json` 升为 3.2.26（`npm version --no-git-tag-version` 把 `build.files` 里的单元素数组展开成多行，已还原为原写法）。
- `CHANGELOG.md`、`docs/VERSION_FEATURE_HISTORY.md` 新增 3.2.26 条目。
- `docs/USER_GUIDE.md`：版本改为 v3.2.26，新增版本说明；新增第 42 条「单一日期文件过滤原始账单」、§1.15「Amazon Inbounds单管理」、§1.4「⭐ v3.2.26：平盘对账数据处理暂停使用，等待重做」，模块列表补 Amazon、平盘标注暂停（第 40、41 条与工具箱、动态背景的说明已随各分支写好）。
- `release-notes.json` 新增 3.2.26 条目（5 条要点）：「开启应用后台」默认勾选后点 × 不再退出、Amazon 新模块、单一日期过滤、平盘暂停与历史数据删除、AI助手 / 动态背景 / 工具箱大 CSV。

### 合并前人工复核与发布前事项（用户 2026-12-08 决定）

- **资金口径人工复核，全部通过**：Amazon Inbounds单管理 B223 第 1–8 项（关闭）与 B227 第 1 项（接受现状，②③ 仍未定）；单一日期过滤 spec §5 R1–R8 与 B221、B222（接受现状，仍为已知问题）；平盘启动清理 spec §6。
- **B213 关闭**：release 集成 3 轮审查按收窄口径（见上「Codex 审查」）没有再报工具箱的 P2，用户确认按此关闭。
- **改到发布后**：B214（WorkBuddy 真实联调）；B208、B215、B218、B224（Windows 实机验收，本机为 macOS，在 Windows 安装包上进行）。

### 架构策略历史补登（合入 main 之后）

在 `9ea56a06` 上跑 `npm run release-check`，架构检查 FAIL：10 条 `ARCH-POLICY-HISTORY`。合入的 main 提交 `c7263b40`、`b5d49722`（只改文档）仍持有 v3.2.25 的 5 个保护字段（`shared-xlsx.requiredConsumers`、`business-task-adapters.requiredConsumers`、`business-task-adapters.activationEvidence`、`renderer-dialog-app-settings.allowedApiFields`、`renderer-dialog-ai-settings.allowedApiFields`），又不是本轮各条登记来源的祖先。按头提交 `b5d49722` 各补登 1 条（`sourcePolicyBlob` `6972ba1a`，与基线相同），`from` / `to` 与原登记相同，共 5 条；补登后架构检查 PASS（640 个提交）。

### 验证（发版候选）

| 时间点 | 命令 / 检查 | 结果 |
| --- | --- | --- |
| 升版与发布文档后（`9ea56a06`） | `npm run release-check` | FAIL：架构检查 10 条 `ARCH-POLICY-HISTORY`（见上节），未跑到后续步骤 |
| 补登后（`45a57137`） | `npm run release-check` | PASS：lint；架构检查（640 个提交）；smoke；单测 10476 个用例，10472 通过、4 跳过、0 失败；集成 101 个脚本、4452 个用例全部通过（用例数不变，清单不需要回写） |
| PR #267 首次推送（`45a57137`） | Windows CI [run 48248554504](https://github.com/MatthewPZhong/bank-bill-excel-tool/actions/runs/48248554504) | FAIL：unit 1/6、unit 3/6、integration 1/2、integration 2/2 四个分片失败（static 与其余 unit 通过，build 跳过）。原因都在测试，见下表 |
| 测试修正后（`11943589`） | 本地复跑受影响的 2 个单测文件（28/28）、`position-backend-reset-upgrade-compat.js`（88/88）、`node scripts/test-renderer-lifecycle.js assistant-window`（15/15）、相关文件 eslint | PASS |

六个分支都没有推送过远端，合入 release 前没有 Windows CI，首次推送后才暴露以下问题（都只在 Windows 出现，本机 macOS 的 `release-check` 发现不了）：

| 失败位置 | 原因 | 处理（`11943589`，只改测试） |
| --- | --- | --- |
| `tests/unit/main-process/archive-delete-plan-owned-source-missing.test.js` 全部 8 条（平盘清空） | 测试用 `fs.realpathSync` 登记目录身份，Windows 上保留 8.3 短名（`RUNNER~1`）；被测代码用 `fs.promises.realpath`（原生，展开为长名），两者对不上，“已缺失”判断不成立 | 改用 `fs.realpathSync.native`（仓库已有同类先例）。生产代码登记与核对用的都是 `fs.promises.realpath`，旧版本留下的删除计划同样如此，不受影响 |
| `scripts/integration/position-backend-reset-upgrade-compat.js`（平盘清空）第 1 次启动进存档中心的维护失败（`ARCHIVE_ENTRY_MAINTENANCE_FAILED`） | 同上：脚本造的 v3.2.25 形态删除计划用 `fs.realpathSync` 登记根目录身份 | 同上 |
| `tests/unit/main-process/ai-assistant/providers/openai-gateway.test.js`「超时」一条失败，之后 6 条被连带取消 | 超时计时器按设计 `unref`（不拖住应用退出），挂起的测试流也不占事件循环；事件循环先空，测试框架取消剩余用例 | 该用例等待期间另挂一个计时器，结束后清掉 |
| `renderer-lifecycle` 的 AI助手浮窗 2 条（等待区与胶囊等宽、关闭键透明度） | 测试窗口不显示，Windows CI 上不出帧，CSS 过渡停在起始值；用例按固定 320ms 等过渡结束 | 测试页注入样式关掉 CSS 过渡（只核对结束状态；`assistant.js` 不依赖 `transitionend`；关键帧动画保留） |

`feat/position-backend-reset`、`feat/ai-assistant-floating-window` 上的同名测试文件未改，两个分支继续开发时需同步。

## 合并、标签与发布（清单 E–F）

时间均为 PST。

| 项目 | 结果 |
| --- | --- |
| PR CI | `049ea85b`（run 48250620437，2026-12-08 23:16–23:33）通过，11 项（静态、单测 6 片、集成 2 片、`smoke-test`、`build`）。被取代的 `11943589`（run 48250565714）已取消 |
| 评审 | PR 23:16 转为可合并，Codex 自动审查在 `049ea85b` 上完成（23:21），没有发现问题；无评审对话，PR 为 `CLEAN` |
| 合并 | PR #267 以 merge commit 合并（2026-12-08 23:38），`M` = `5b810633bddaf53b58db0b16ff82a3f01b570d6e`，父提交 `b5d49722`、`049ea85b`；合并时指定 PR 头为 `049ea85b`，合并前核对远端 main 仍为 `b5d49722`、已在 release 历史中；合并后 `origin/main` = `M`，`M` 中版本号为 3.2.26，代码树与 `049ea85b` 相同（`ddb2854f`）；策略历史的来源提交（`8833019b`、`b5d49722` 等）在 main 上可达 |
| main CI | `M`（main push，run 48253716191，23:38–23:58）11 项全部通过 |
| 正式标签 | 附注标签 `v3.2.26`（对象 `bbc1ddc6754ae36386bf59505689a6d386836e96`）→ `5b810633`，2026-12-09 00:10 推送；推送前核对远端 main 仍为 `M`、本地与远端均无该标签，只推该标签；推送后远端标签解引用为 `M` |
| 发布流程 | run 48258445434，推送后触发；`production-release` 审批：用户 2026-12-09 授权后经 `gh` 批准（00:11）；21 个步骤全部成功（00:10–01:10，含审批等待）。Windows 上 `release-check`：lint、架构检查（644 个提交）、smoke 通过；单测 10476 个用例，10421 通过、55 跳过、0 失败；集成 101 个脚本全部通过；之后的启动进程语义、打包内容、后台执行 canary、更新产物与已发布 Release 回读均通过 |
| Release | [v3.2.26](https://github.com/MatthewPZhong/bank-bill-excel-tool/releases/tag/v3.2.26)，2026-12-09 01:09 发布，非 draft、非 prerelease，为 Latest |
| 产物 | `bank-bill-excel-tool-setup-3.2.26.exe`（107039972 字节）、`bank-bill-excel-tool-setup-3.2.26.exe.blockmap`（112062）、`bank-bill-excel-tool-portable-3.2.26.exe`（106543102）、`latest.yml`（372） |
| `latest.yml` | `version: 3.2.26`，`path` 与 `files[0].url` 均为安装包，`size` 与安装包附件一致；本机下载安装包重算 SHA512（base64）与 `latest.yml` 一致，sha256 与 GitHub 附件摘要一致（`a827fc6f…5e63`）；`latest.yml` 本身的 sha256 与附件摘要一致 |
| 未做 | Windows 实机安装、升级与各模块验收（B208、B215、B218、B224）；WorkBuddy 真实联调（B214）；均在发布后进行 |

## 结论

v3.2.26 已发布并完成自动核验：Amazon Inbounds单管理（默认不启用）、通用设置（托盘 / 开机自启动，「开启应用后台」升级后默认生效）与 AI助手浮窗（默认不启用）、单一日期文件过滤原始账单、平盘对账数据处理后端清空（升级后首次启动删除平盘历史数据）、工具箱加固、动态背景特效随本版发出。合并前资金口径人工复核均已通过（B223 关闭；B227 第 1 项、B221、B222 接受现状），B213 按收窄口径关闭。发布后待补 B208、B214、B215、B218、B224；顺延至 v3.2.27 的见上「遗留项处置」。本轮没有新登记 backlog 条目：首轮 Windows CI 的 4 处失败都在测试，已在 `11943589` 修正。

分支清理：用户 2026-12-09 授权后，删除已被 `v3.2.26` 标签包含的分支：`release/v3.2.26`（本地与远端，远端删除前核对仍为 `049ea85b`）；`feat/position-backend-reset`、`fix/toolbox-worker-hardening`、`feat/single-date-statement-filter`、`feat/dynamic-background-effect`、`feat/amazon-inbounds-management`、`feat/ai-assistant-floating-window`（只有本地分支）。删除前逐个核对分支是 `v3.2.26` 的祖先，用 `git branch -d` 删除；平盘、工具箱、动态背景、AI助手四个工作树没有未提交改动，先用 `git worktree remove` 移除；主检出删除时已由另一会话切到 `feat/statement-dual-template-check`，未改动。`chore/test-fixture-overseas-banks` 未被任何正式标签包含，不删，去向待定；`docs/v3.2.23-release-record`（PR #262）尚未合并，不受本版影响。
