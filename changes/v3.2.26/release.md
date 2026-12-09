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
