# v3.2.27 发布记录

## 本轮信息

| 项目 | 事实 |
| --- | --- |
| 目标版本 | 3.2.27 |
| 操作范围 | 2026-12-09 用户要求：新建 `release/v3.2.27`，合入 7 个功能分支；建好后让 Codex 审查，直到没有 P1，最多五轮。未授权推送、开 PR、升版与发布 |
| 基线 | 正式标签 `v3.2.26` → `5b810633`（附注标签；GitHub Release 2026-12-09 已发布，非 draft / prerelease） |
| release 分支 | `release/v3.2.27`（工作树 `.claude/worktrees/release-v3.2.27`），2026-12-09 22:00（America/Los_Angeles）从基线新建 |
| 远端 main | `5b810633`，即基线，没有需要合入的新提交（清单 B6） |
| 此前的同名分支 | 当晚 21:41 另一会话从基线建过 `release/v3.2.27`，合入了 xlsx-sst 与 toolbox 两个分支；用户撤回后，分支连同工作树一起删除。本分支重新从基线建立，没有沿用其提交 |

## 纳入范围（清单 B5）

| 内容 | 源分支 | 选定 SHA | 处置 | 合并提交 |
| --- | --- | --- | --- | --- |
| 渠道子模板新增「明细+余额账单」类型，制作网银账单时自动核对发生额与余额 | `feat/statement-dual-template-check` | `e5872365` | 纳入 | `125a67ef` |
| AI助手浮窗迭代：定高对话框与首问、Markdown 显示、浮窗颜色、右键菜单与聊天记录等 | `feat/ai-assistant-chat-enhancements` | `f5be309a` | 纳入 | `52cbbd35` |
| 存档中心移除 ⚙ 与「存档设置」子页，新增【变更地址】弹窗 | `feat/archive-storage-change-dialog` | `fb1aec5c` | 纳入 | `674bc95e` |
| 动态背景特效贴近鼠标（逐帧跟随的光晕、涟漪改短改小），开关默认不启用 | `feat/dynamic-background-follow` | `3f8493e5` | 纳入 | `e0e625a8` |
| XLSX 共享字符串落盘改批量读写 | `perf/xlsx-sst-spill-batch-io` | `86458ce5` | 纳入 | `44db16cf` |
| 中台退款订单回填可设置 S4 日期差额边界，管理页更名「退款订单回填设置」 | `feat/refund-backfill-s4-tolerance` | `97e0c9b2` | 纳入 | `c2491a25` |
| 工具箱按行拆分的 CSV 不经中间缓存，边读边分份写出 | `perf/toolbox-rows-csv-direct` | `d7e1d0a4` | 纳入 | `9b0a2620` |
| 测试夹具与预览样例改用海外银行 | `chore/test-fixture-overseas-banks` | `f1140853` | 不纳入：同 v3.2.26，不是功能分支；基于 v3.2.22（`ba4e8fb9`），提交说明写明未跑测试 | — |
| v3.2.23 发布记录补记 | `docs/v3.2.23-release-record`（PR #262）、`fix/v3.2.23-record-replay` | — | 不纳入：直接对 main 的文档 PR | — |
| v3.2.26 发布记录补记 | `docs/v3.2.26-release-record`（PR #268） | — | 不纳入：直接对 main 的文档 PR | — |

七个分支都以 `v3.2.26` 为起点，按分支创建时间先后（08:08、08:31、08:38、08:53、09:14、18:13、19:33）以 `--no-ff` 合入。合入前核对过：各分支头提交等于选定 SHA，所在工作树没有未提交的改动；按 SHA 合入，避免合入过程中分支前进。各分支的 spec 在 `changes/v3.2.27/<分支>/spec.md`。

合入处理：

- `knowledge/backlog.md`：各分支都在「未实施」顶部追加条目，按两边都保留合并；xlsx-sst 与 toolbox 都在 B208「影响」下追加了 2026-12-09 的补测说明，两段都保留（先放 xlsx-sst 的剖析，再放 toolbox 的改法与结果）。编号冲突见下节。
- `rules/integration-test-policy.md`：各分支的改动都只在「七」的自动同步表，冲突时取 release 侧，由 `npm run test:integration` 重新生成。
- `changes/v3.2.10/codex/v3.2.10-execution-descriptors/evidence/manifest-current/e13-g-coverage-report.json`：ai-assistant 与 archive-storage 都改了 `src/main.js` 与 `task-policy-registry.js`，两处文件摘要冲突。合并时取 release 侧，全部合入后按 `--write` 重新生成（`578ac5cd`）。
- 其余共享文件自动合并，没有冲突：`src/main.js`（statement-dual、ai-assistant、archive-storage）、`src/styles-gemini-extra.css`（statement-dual、ai-assistant、archive-storage、refund-backfill）、`docs/USER_GUIDE.md`（toolbox、statement-dual、dynamic-background）、`tests/unit/main-process/archive-task-policy-registry.test.js`（ai-assistant、archive-storage）、`src/backend/database/migrations.js`（statement-dual 新增带 `hasColumn` 判断的 `ensureTemplateBalanceCheckFieldSupport`，可重复执行，已接入 `database.js` 的启动迁移；refund-backfill 只给内置场景加默认键 `s4ToleranceDays: 21`，已有库缺这个键时引擎按 21 处理，不需要迁移）。合入后，全量单测里登记数量类的断言都通过，不需要重算。
- 自查：`src/main.js` 没有重复注册的 IPC 通道；`src/main.js`、`src/preload.js`、`src/backend/database/migrations.js` 的对象字面量里没有重复键（按语法树扫描，lint 只开了 `no-undef`，查不出这一类）。

架构策略历史补登（`aa00b3a5`，做法同 v3.2.26 的 `fb2ab762`）：`feat/archive-storage-change-dialog` 放宽的 `renderer-dialog-app-settings.allowedApiFields` 只登记在 `5b810633`、`65020bc6` 上。release 侧合入它之前的提交 `52cbbd35`，以及之后合入的四个分支头（`3f8493e5`、`86458ce5`、`97e0c9b2`、`d7e1d0a4`），都从 v3.2.26 出发，仍持有原值，按这五个提交各补登一条：`from` 为 v3.2.26 的值，`to` 为合入后的当前值（即两条原登记的终值）。补登前架构检查报 25 条 `ARCH-POLICY-HISTORY`，即持有原值、又没有登记链的 25 个提交（其他 6 个分支的 23 个提交，加上 `125a67ef`、`52cbbd35`）；补登后通过。

## backlog 编号重排

statement-dual 与 xlsx-sst（B231–B233）、toolbox（B234）撞号：toolbox 登记时已注明跳过 xlsx-sst 占用的 B231–B233，ai-assistant 从 B237 起编（把 B231–B236 视为已占用），只有 statement-dual 没有避开。保留 xlsx-sst、toolbox、refund-backfill（B236）、ai-assistant（B237）的编号，以及 statement-dual 未撞号的 B235；statement-dual 撞号的四条按下表改号，spec 里的引用同步修改（8 处）。各分支提交说明里的旧编号不改，按本表对照。合并拼接时有两处条目之间缺空行，一并补上。

| 分支 | 原编号 | 新编号 |
| --- | --- | --- |
| `feat/statement-dual-template-check` | B231、B232、B233、B234 | B238、B239、B240、B241 |

## 集成后修正

| 提交 | 内容 |
| --- | --- |
| `578ac5cd` | E13-G 覆盖报告按 `check-background-execution-manifest.js --write` 更新 `src/main.js`、`task-policy-registry.js` 的文件摘要 |
| `aa00b3a5` | 架构策略历史补登 5 条（见上） |
| 本记录所在提交 | backlog 编号重排，新建发布记录 |

## 验证记录

| 时间点 | 命令 | 结果 |
| --- | --- | --- |
| 合入全部七个分支后（`9b0a2620`） | `npm run lint` | PASS |
| 同上 | `node scripts/check-architecture.js` | 补登前 FAIL（25 条 `ARCH-POLICY-HISTORY`），补登后 PASS（检查 680 个提交） |
| 同上 | `node scripts/check-background-execution-manifest.js` | 摘要漂移 FAIL；`--write` 后 PASS：222/222 surfaces、39 legacy pairs |
| 同上 | `npm run test:unit` | 622 个文件、10646 个用例，5 个失败，都因为 release 工作树里没有 `node_modules`：E13-G 独立 gate 的子进程报 `Cannot find module 'xlsx'`；R3.2.3 / R3.2.4 历史证据复验 stat `node_modules` 失败；Windows 构建合同读不到 `app-builder-lib` 的 NSIS 模板（2 条）。和其他工作树一样补建指向主仓库 `node_modules` 的软链接后，这 4 个测试文件重跑 18 个用例：16 通过、2 跳过（只在 Windows 上跑）、0 失败 |

## 合并前须人工复核与待办（清单 C5）

- **B238（资金口径）**：明细+余额账单的自动核对还没用真实账单验证。条目的目标写的是「v3.2.27（合入 release 前）」，本轮按用户要求先合入；复核结论出来之前不宜发版。三位小数币种的容差、Billflow 下核对不一致时任务照常交付，这两点要人工决定。
- **B236（对账匹配）**：退款回填的 S4 日期差额边界调大之前，要用真实脱敏退款样本，逐笔核对新增的模糊命中。默认值和老库仍为 21 天，行为不变。
- **B235**：明细+余额账单分支自己的 Codex 审查跑了五轮没有收敛，第 5 轮余下 6 条（P2）未处理，修后也没有再审查。
- Windows 实机与界面手工验收：B240（明细+余额账单），以及沿用上一轮的 B208、B215、B218、B224。

## Codex 审查

（进行中）
