# v3.2.27 发布记录

## 本轮信息

| 项目 | 事实 |
| --- | --- |
| 目标版本 | 3.2.27 |
| 操作范围 | 2026-12-09 用户要求：新建 `release/v3.2.27`，合入 7 个功能分支；建好后让 Codex 审查，直到没有 P1，最多五轮。2026-12-10 第 5 轮仍有 P1，用户决定追加第 6 轮、只复核第 5 轮的修复，有 P1 就修、修完不再审查。2026-12-10 用户要求继续发版流程（见「发版」） |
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
| `7cd645ab` | backlog 编号重排，新建发布记录 |
| `f71b36f7` | `release-check` 回写 `rules/integration-test-policy.md`「七」（集成用例合计 4514） |
| `677a7568` | Codex 第 1 轮修复，见下方「Codex 审查 → 第 1 轮」 |
| `9d0b96e4` | Codex 第 2 轮修复，见下方「Codex 审查 → 第 2 轮」 |
| `c8ebeae7` | Codex 第 3 轮修复，见下方「Codex 审查 → 第 3 轮」 |
| `3259b157` | Codex 第 4 轮修复，见下方「Codex 审查 → 第 4 轮」 |
| `35948ad0` | Codex 第 5 轮修复，见下方「Codex 审查 → 第 5 轮」 |
| `4057291f` | Codex 第 6 轮修复，见下方「Codex 审查 → 第 6 轮」 |

## 验证记录

| 时间点 | 命令 | 结果 |
| --- | --- | --- |
| 合入全部七个分支后（`9b0a2620`） | `npm run lint` | PASS |
| 同上 | `node scripts/check-architecture.js` | 补登前 FAIL（25 条 `ARCH-POLICY-HISTORY`），补登后 PASS（检查 680 个提交） |
| 同上 | `node scripts/check-background-execution-manifest.js` | 摘要漂移 FAIL；`--write` 后 PASS：222/222 surfaces、39 legacy pairs |
| 同上 | `npm run test:unit` | 622 个文件、10646 个用例，5 个失败，都因为 release 工作树里没有 `node_modules`：E13-G 独立 gate 的子进程报 `Cannot find module 'xlsx'`；R3.2.3 / R3.2.4 历史证据复验 stat `node_modules` 失败；Windows 构建合同读不到 `app-builder-lib` 的 NSIS 模板（2 条）。和其他工作树一样补建指向主仓库 `node_modules` 的软链接后，这 4 个测试文件重跑 18 个用例：16 通过、2 跳过（只在 Windows 上跑）、0 失败 |
| `7cd645ab` | `npm run release-check`（第一次） | 单测进行中整个进程树被中断，没有任何报错输出、也没有残留进程；推测是会话回合结束时后台任务被结束，与代码无关 |
| `7cd645ab` | `npm run release-check`（第二次，独立会话启动） | PASS：lint、架构检查（683 个提交）、smoke 通过；单测 622 个文件 10646 项，通过 10642、失败 0、跳过 4；集成脚本 103 个、4514 项全部通过，回写 `rules/integration-test-policy.md`「七」（提交 `f71b36f7`） |
| `35948ad0`（第 5 轮修复后） | `npm run release-check`（第三次，独立会话启动） | PASS：lint、架构检查、smoke 通过；单测 10665 项，通过 10661、失败 0、跳过 4；集成脚本 103 个全部通过（合计 4514 项未变：`statement-dual-template-check` 的用例数不进统计表，「七」未回写） |
| 第 6 轮修复后（提交前） | `npm run lint`、`node scripts/check-architecture.js`、`node scripts/check-background-execution-manifest.js` | PASS（架构检查 689 个提交）；执行清单摘要因 `main.js` 改动漂移，`--write` 后 PASS（222/222） |
| 同上 | 受影响的 59 个单测文件 | 1371 项全部通过 |
| 同上 | 集成脚本 24 个（`statement-*` 23 个与 `ai-assistant-pipeline`） | 全部通过；`statement-dual-template-check` 98 项 |
| `4057291f`（第 6 轮修复后） | `npm run release-check`（第四次，独立会话启动） | FAIL：lint、架构检查（690 个提交）、smoke 通过；单测 10670 项，通过 10665、失败 1、跳过 4，集成测试因此没有运行。失败的是 `tests/unit/scripts/vcc-review-performance-rss-sampler.test.js` 的「stop握手超时有界拒绝、终止线程且失败Promise幂等」：用例把超时都压到 200 ms，全量单测负载下终止线程也超时，报 `RSS_SAMPLER_CLEANUP_FAILED`（用例期望 `RSS_SAMPLER_STOP_TIMEOUT`）。该用例与被测脚本本轮没有改动，单独复跑 5 次都通过；登记 B245，在最终提交上重跑 |
| `f546de58`（第 6 轮修复与文档补记后） | `npm run release-check`（第五次，独立会话启动） | PASS：lint、架构检查（691 个提交）、smoke 通过；单测 10670 项，通过 10666、失败 0、跳过 4；集成脚本 103 个全部通过（合计 4514 项未变：`statement-dual-template-check` 的用例数不进统计表，「七」未回写） |

## 合并前须人工复核与待办（清单 C5）

以下各项的处置见「发版 → 合并前人工复核与发布前事项（用户 2026-12-10 决定）」。

- **B238（资金口径）**：明细+余额账单的自动核对还没用真实账单验证。条目的目标写的是「v3.2.27（合入 release 前）」，本轮按用户要求先合入；复核结论出来之前不宜发版。三位小数币种的容差、Billflow 下核对不一致时任务照常交付，这两点要人工决定。
- **B236（对账匹配）**：退款回填的 S4 日期差额边界调大之前，要用真实脱敏退款样本，逐笔核对新增的模糊命中。默认值和老库仍为 21 天，行为不变。
- **B235**：明细+余额账单分支自己的 Codex 审查跑了五轮没有收敛，第 5 轮余下 6 条（P2）未处理，修后也没有再审查。
- **集成审查的资金口径 P1**：release 集成审查六轮的 P1 依次为 1、1、1、2、2、3 条（第 6 轮只复核第 5 轮的修复），都出在明细+余额账单的银行侧取证（跨账户、跨币种归户或漏记一笔后仍报一致），均已修复并补回归用例；第 6 轮修复后没有再审查（用户决定）。合并前请人工复核这批取证口径，以及三项保守权衡（都是宁可不核对，不会把有问题的行算进核对）：第 4 轮，没有 UTF-8 BOM 的文本型银行文件里，账号、币种含中文等非英文字符的行整行不核对；第 5 轮，按字段区分发生额的多条规则映射到不同金额列时，各规则的金额列都算实际查看的源格；第 6 轮，决定收支的条件格显示的文字与读到的值判断结果不同（如显示 `01`、读到 `1`）就整行不核对，规则按读到的值配也一样，须让该列显示的与读到的一致后重新导入。
- Windows 实机与界面手工验收：B240（明细+余额账单），以及沿用上一轮的 B208、B215、B218、B224。

## Codex 审查

用 `codex review -` 读入审查说明（基线 `5b810633`，即 v3.2.26 正式标签对应的提交）。评级：P1 为普通文件或正常操作就会触发的资金错误、数据丢失、崩溃、安全问题或主流程不可用；只在刻意构造的文件、外部并发或多重读写故障下出现的，最高记 P3。已登记的 B208–B241 与已拍板的决定不重报。

### 第 1 轮（基于 `f71b36f7`）：P1 1 条、P2 5 条、P3 2 条

| 级别 | 模块 | 问题 | 核实 | 处理 |
| --- | --- | --- | --- | --- |
| P1 ⚠️ 资金口径 | 明细+余额账单 | 银行文件按校验余额列另读逐格标记时，没有把账号、币种源单元格上的「编码无法识别」计入无法确认的行：Windows 西欧编码的 `ACC-é`、`ACC-è` 都读成 `ACC-�`，同币种、同日、同金额时跨账户报「一致」 | 成立：新单测在修复前得到 `[]`，确认读取层已把账号读成替换字符 | `file-service.js` 银行文件读取：映射到 MerchantId、Currency 的源列（含逻辑取值的候补列、拆分行的币种列）有这种标记时整行记无法确认，所在 账号 + 币种 + 日期 整天记「无法核对」，与余额校验模式同一口径；附言等核对不用的列不连累整行。报错文件的说明补上这一原因。单测 `tests/unit/backend/file-service/dual-template-bank-identity-marks.test.js` |
| P2 | 明细+余额账单 | 按文件名映射同批两个渠道、另一渠道要补录余额时，补录后只重算余额（不写明细），本渠道不出余额即被提前返回跳过；首次生成的结论又随待补录的结果暂缓，最终提示里丢失 | 成立：集成脚本新增 ⑪ 的两渠道场景，撤掉修复时只剩补录渠道的结论 | 生成回调另收到 `includeDetail` / `includeBalance`，只重算余额的路径本组不出余额也照常核对。集成 `statement-dual-template-check.js` ⑪ |
| P2 | 明细+余额账单 | 银行文件里账号、币种、日期都有，但收支都为 0、余额为空的行在登记账户之前就被跳过：只有这种行的账户被报成「不在银行文件中，未核对」，而不是「银行当天无交易，不一致」 | 成立：新单测修复前失败 | 这种行照样登记账户，不计笔数、不单独成为核对日；缺日期的照旧不登记。单测 `dual-template-check.test.js` |
| P2 | 存档【变更地址】 | 发出 `done` 之后还要异步收尾（关联删除），期间迁移 promise 仍在，`getMigrationState` 按「首个进度未发出」改报为准备中；成功收尾不再发进度事件，迁移中刷新后重开的弹窗按钮一直禁用 | 成立：新单测在 `after-migration-done` 注入点读到 `running/prepared` | 改为记下本次迁移是否已发出进度事件（迁移开始时清零），不按快照状态推断。单测 `archive-storage-root-migration.test.js`（含上一次 `done` 快照还在时，下一次迁移等待期间仍报准备中） |
| P2 | 明细+余额账单（性能） | 大账号确认后，普通模板的明细也逐源行建改写索引（10 万行约 54 MiB），没有核对者会用 | 成立 | 只为登记过的银行文件建索引。单测 `statement-balance-template.test.js` 补「不是银行文件不记下」 |
| P2 | AI助手浮窗 | 尖括号写法的图片地址 `![图](<地址>)`：流式未到 `>`、或尖括号里是超长内嵌地址时，地址当正文显示 | 成立：新单测修复前失败 | 未完成图片的识别补上尖括号写法（`>` 到了、右括号还没到同样按图片）；扫描在下一个 `<` 处停下，仍是线性的。单测 `markdown.test.js` |
| P3 | 存档【变更地址】 | 所选路径的上级是符号链接、且外部程序在等待期间改指时，首次写入前的复核看的是旧真实目录 | 外部并发才会出现 | 不修，登记 backlog B242 |
| P3 | 退款回填 | 场景 JSON 里 `s4ToleranceDays: 1e400` 解析为 Infinity，快照的 canonical JSON 校验整批中止（需手改数据库） | 成立：新单测修复前报 `CANONICAL_JSON_VALUE_INVALID` | 非有限值同样改写为原值文本，交引擎按无效配置回退 21 天并写报告。单测 `fund-recon-worker-evidence.test.js` |

修复后验证：`npm run lint` PASS；`node scripts/check-architecture.js` PASS；`node scripts/check-background-execution-manifest.js` 摘要漂移，`--write` 后 PASS（222/222）；受影响的 85 个单测文件 1928 项全部通过；集成脚本 `statement-dual-template-check`（87 项）、`statement-balance-check`、`statement-balance-gap`、`statement-balance-review-fixes`、`statement-currency-big-account`、`refund-backfill-s4-tolerance`、`ai-assistant-pipeline`、`archive-center-default-retention`、`archive-center-module-retention` 全部通过。spec `changes/v3.2.27/feat/statement-dual-template-check/spec.md` 同步第 5 条与账户口径，偏离表加 V22。

### 第 2 轮（基于 `677a7568`）：P1 1 条、P2 3 条、P3 2 条

第 1 轮的只重算余额时核对、零发生额行登记账户、迁移进度标志清零，本轮复核没有发现新问题。

| 级别 | 模块 | 问题 | 核实 | 处理 |
| --- | --- | --- | --- | --- |
| P1 ⚠️ 资金口径 | 明细+余额账单 | 第 1 轮的修复只认「编码无法识别」这一种标记：分隔符文本里用 `="…"` 写的账号（读取层标为已解包的文本常量）解包后同样是 `ACC-�`，仍跨账户报一致 | 成立：新单测修复前得到 `[]` | 改为逐行检查账号、币种实际取用的源单元格：有「编码无法识别」标记、或取到的值里有替换字符，都整行记无法确认。单测 `dual-template-bank-identity-marks.test.js` |
| P2 | 明细+余额账单 | 逻辑取值的全部候补列都算进账号列：首选列有值、没用到的候补有损时，这个账户当天的正常交易整天无法核对 | 成立：新单测修复前多出一行 | 按余额校验模式的口径只看本行实际取用的候补（取到值即采用，其后不再查看；特征值候补看不出是否被采用，继续查看其后的候补）。同一单测 |
| P2 | 明细+余额账单（性能） | 银行按交易列出余额时，每比一笔余额都重新累计一次截至当日的余额附加值 | 成立：3 万笔、365 条附加值的定向测量约 555 ms | `balance-check/index.js` 新增 `createSeedBalanceMatcher`，每条记录只算一次可比余额（`bankBalanceMatchesSeed` 改用它，口径不变）；同一测量降到约 125 ms（余下是汇总 6 万行） |
| P2 | AI助手浮窗 | 流式回复里图片地址写完、可选的标题还没写完（或右括号还没到）时，地址当正文或链接显示 | 成立：新单测修复前失败 | 地址之后只有空白、标题未写完或写完后右括号未到时同样按图片算；两种地址写法共用这段判定。单测 `markdown.test.js` |
| P3 | 明细+余额账单（性能） | 每个生成组核对时都查询全部模板（含映射、大账号统计）再按渠道过滤 | 成立 | 改用 `listStatementChannelTemplates(channelId)` 只取本渠道的子模板 |
| P3 | 退款回填 | `s4ToleranceDays: [1e400]` 这类非数字类型里含无法签名的值，快照校验整批中止（需手改数据库） | 成立：新单测修复前报 `CANONICAL_JSON_VALUE_INVALID` | 先用快照同一套 `canonicalizeJson` 校验这个字段，通不过才改写为可签名的说明文本（这类数字写成原值、未配对的代理项换成替换字符）；能签名的值原样保留，缺键不补键。单测 `fund-recon-worker-evidence.test.js` |

修复后验证：`npm run lint` PASS；`node scripts/check-architecture.js` PASS（685 个提交）；`node scripts/check-background-execution-manifest.js` 摘要漂移，`--write` 后 PASS（222/222）；受影响的单测文件 2087 项全部通过；集成脚本 `statement-dual-template-check`（87 项）、`statement-balance-check`、`statement-balance-file-import`、`balance-seed-management-import`、`balance-seed-management`、`statement-currency-big-account`、`refund-backfill-s4-tolerance`、`ai-assistant-pipeline` 全部通过。spec 第 5 条与偏离表 V22 同步。

### 第 3 轮（基于 `9d0b96e4`）：P1 1 条、P2 2 条、P3 2 条

第 2 轮的文本常量与实际取用的候补、余额比较复用、按渠道取模板、退款配置签名，本轮复核没有发现原问题复现。

| 级别 | 模块 | 问题 | 核实 | 处理 |
| --- | --- | --- | --- | --- |
| P1 ⚠️ 资金口径 | 明细+余额账单 | 原生 xlsx 的账号单元格是数值 `123`、数字格式 `00000`（显示为 `00123`）时，银行文件按 `123` 归户且不记读不准，与另一个文本账号 `123` 的明细核对时发生额、余额都报一致（B221 是制作／过滤的问题，B239 ④ 只登记了文本文件） | 成立：新单测修复前得到 `[]` | 银行文件的取证读取改为与余额校验模式同一读取口径（`includeTextSourceMarks`），账号实际取用的单元格按余额校验模式同一判定（数字格式改变显示、继承或条件格式、数值原文超出精度、带小数）核对，无法确认的整行记无法确认；判定抽成 `numericAccountUnverifiedReason` 两处共用，余额校验模式行为不变。不改导出写法。单测 `dual-template-bank-identity-marks.test.js` |
| P2 | AI助手浮窗 | 完整的图片标题里有转义引号（`"名称含\"引号\""`）时，`matchLink` 按第一个转义引号结束标题、整张图片当正文显示（流式时却只显示替代文字） | 成立：新单测修复前失败 | 标题扫描抽成 `scanLinkTitle`（认反斜杠转义），完整解析与流式后备解析共用；链接标题同样受益。单测 `markdown.test.js` |
| P2 | AI助手浮窗 | 超长地址（如内嵌 `data:` 图片）后面带标题时，只在紧跟右括号时略过，标题与右括号 `"说明")` 当正文显示 | 成立：定向复现修复前多出 `"说明")后文` | 地址太长时可选的标题与右括号一并略过，图片之后的正文照常；标题之后不是右括号时图片停在地址之后。同一单测 |
| P3 | AI助手浮窗 | 尖括号地址恰好 2047、2048 个字符时，完整解析连尖括号一起计长而拒绝，后备解析只接管超过 2048 的，整条地址当正文显示 | 成立：定向复现修复前整段为文字 | 尖括号地址扫描抽成 `scanAngleDestination`，两处都按尖括号之间的内容计长并认转义；用例覆盖上限前、上限处、上限后 |
| P3 | 明细+余额账单（性能） | 正常生成余额时同一批明细在主进程里汇总两遍 | 成立 | `balanceDetailRows` 与 `detailRows` 是同一数组时直接用发生额核对的汇总 |

修复后验证：`npm run lint` PASS；`node scripts/check-architecture.js` PASS（686 个提交）；`node scripts/check-background-execution-manifest.js` PASS（222/222，本轮 `main.js` 未改）；受影响的 56 个单测文件 1336 项全部通过（含余额校验模式）；集成脚本 `statement-dual-template-check`（87 项）、`statement-balance-check`、`statement-balance-file-import`、`statement-balance-gap`、`statement-balance-review-fixes`、`statement-balance-verify`、`statement-currency-big-account`、`statement-single-date-filter`、`ai-assistant-pipeline` 全部通过。新用例都确认修复前失败。spec 第 5 条与偏离表 V22 同步。

### 第 4 轮（基于 `c8ebeae7`）：P1 2 条、P2 1 条、P3 7 条

第 3 轮的数值账号显示、转义引号、超长地址带标题、尖括号计长，本轮复核没有发现原问题复现；共用判定函数的抽取与同批汇总复用没有行为回退。

| 级别 | 模块 | 问题 | 核实 | 处理 |
| --- | --- | --- | --- | --- |
| P1 ⚠️ 资金口径 | 明细+余额账单 | 没有 UTF-8 BOM 的 `.xls` 分隔符文本里 `café` 逐字节读成 `cafÃ©`（不含替换字符），读取层已标「编码无法确认」，身份判定只认一条文案和替换字符 | 成立：新单测修复前得到 `[]`。注：逐字节读是一一对应的，同一文件里不同账号不会读成同一串，碰撞要靠另一份文件里字面写着 `cafÃ©`；按资金口径从严处理 | 账号、币种实际取用的源格按标记语义判断：有任何原文无法确认的标记（已可靠解包的 `="…"` 文本常量除外）即整行无法确认；文本型工作簿整行原文无法核对时同样。单测 `dual-template-bank-identity-marks.test.js` |
| P1 ⚠️ 资金口径 | 明细+余额账单 | 两笔交易共用纵向合并的币种格，第二行读成空白后落到账户映射的兜底币种，两边都这样归户后报一致 | 成立：新单测修复前得到 `[]` | 取证读取已有的合并区域、数组公式区域与工作表写法证据用于身份判定：账号、币种在合并单元格里（非首格），或在没有缓存结果的数组公式区域里、工作表写法无法核对时读成空白，整行无法确认（区域查找 `createRangeAnchorLookup` 加开关，余额校验模式不变）。同一单测；集成脚本 ㉑ |
| P2 | 明细+余额账单 | 数值账号显示等无法确认的行，报错文件只说错误值、空公式和乱码，逐日说明还写「有金额无法读成数字」 | 成立 | file-service 另给出按类别分组的行号（`rawSourceTextUnreadableRowReasons`：错误值与公式、原文无法确认、数值账号的显示、合并单元格），报错文件分条写原因与处置，只写行号；逐日说明与摘要对这类天写「银行文件里有单元格的值无法确认」（`unverifiedDays`），金额读不成数字的照旧。单测 `dual-template-check.test.js`、集成脚本 ⑳ ㉑ |
| P3 | 明细+余额账单 | 原生 xlsx 余额文本 `_x0031_10` 读成 `110` 且有原文无法确认的标记，仍拿来比余额 | 成立：修复前读到 `110` | 非文本推断的容器里，余额格有原文无法确认的标记即记余额原文无法确认（与文本型工作簿同一口径） |
| P3 | 明细+余额账单 | 收入文本 `_x0031_0` 读成 `10` 且有标记，逐格循环不看这类标记，当天报发生额一致 | 成立 | 发生额（生成时实际参与计算的源字段）、日期（主映射与拆分映射）取用的源格有原文无法确认的标记时整行无法确认；附言等不连累 |
| P3 | 明细+余额账单 | 命中模板的表头单元格原文无法确认（构造的 `_xHHHH_` 表头）时照常核对 | 成立 | 未修，登记 B243：照搬余额校验模式的整份拒绝口径会让没有 BOM、表头含中文的文本型银行文件整份不核对，须用真实文件评估 |
| P3 | AI助手浮窗 | 短地址、标题超过 2048 个字符的图片写完整后当正文显示 | 成立：定向复现 | 后备解析在地址或写完的标题之后紧跟右括号时，整张图片一并略过（不再只限地址太长） |
| P3 | AI助手浮窗 | 普通地址扫到上限时括号没配平，上限处的内层右括号被当成图片结束符，余下的 `ABC)` 当正文显示 | 成立：定向复现 | 扫到上限且括号未配平时完整解析不认，交给后备解析扫到真正的右括号 |
| P3 | AI助手浮窗（性能） | 标题收尾井号的正则遇到很长的连续空白时不是线性的 | 成立：10 万个空白 3.6 秒量级（3 万个 329 ms） | 改为从行尾往前扫一次（`stripClosingHashes`），收尾井号的口径不变 |
| P3 | AI助手浮窗（性能） | 不同长度、都没有配对的反引号，每种长度各扫到段尾 | 成立：1500 段 752 ms | 第一次用到时一次记下各段反引号按长度分组，二分查找结束符（同一段 6 ms） |

修复后验证：`npm run lint` PASS；`node scripts/check-architecture.js` PASS（687 个提交）；`node scripts/check-background-execution-manifest.js` 摘要漂移（`main.js` 改动），`--write` 后 PASS（222/222）；受影响的 56 个单测文件 1340 项全部通过；集成脚本 `statement-dual-template-check`（91 项，新增 ㉑ 并调整 ⑳ 的摘要文字）、`statement-balance-check`、`statement-balance-file-import`、`statement-balance-gap`、`statement-balance-review-fixes`、`statement-balance-verify`、`statement-currency-big-account`、`statement-single-date-filter`、`ai-assistant-pipeline` 全部通过。新用例都确认修复前失败。spec 第 5 条与偏离表 V22 同步。

### 第 5 轮（基于 `3259b157`）：P1 2 条、P2 5 条、P3 1 条

本轮原定为最后一轮（约定最多五轮）。第 4 轮的身份判定、合并单元格、分类说明与 markdown 修复，复核没有发现原问题复现。8 条全部修复，没有登记新的 backlog。

| 级别 | 模块 | 问题 | 核实 | 处理 |
| --- | --- | --- | --- | --- |
| P1 ⚠️ 资金口径 | 明细+余额账单 | 按字段区分发生额时，决定计入哪一方的条件格（类型 `Débit`）解码有损、规则不命中，这笔支出读出来没有发生额，以缺这笔的明细核对仍报发生额、余额一致 | 成立：西欧编码 CSV 复现，修复前没有列入无法确认的行 | 按字段区分发生额的条件字段、拆分的「根据字段值过滤账单」字段，与发生额字段一起按逐行实际查看的源格判断：原文无法确认时整行无法确认。条件字段只用于这项判断，不改变「参与计算的源字段」的既有口径。单测 `dual-template-bank-identity-marks.test.js` |
| P1 ⚠️ 资金口径 | 明细+余额账单 | `="10,50 £"` 解包成文本常量（读取层不再记编码问题），清洗成 `1050` 后仍可报发生额一致 | 成立：修复前没有列入无法确认的行 | 发生额、日期与条件格取到的值里有替换字符时整行无法确认；余额取到的值有替换字符时记余额原文无法确认。明细的金额清洗口径不变。同一单测 |
| P2 | 明细+余额账单 | 逻辑取值账号的首个候补是特征值且已取到时，仍继续查看其后没用到的备用列，备用列合并就整天无法核对 | 成立：修复前第 3 行记合并单元格 | 特征值候补按本行筛出的特征值判断是否取到，取到即停，与生成时同一口径；真正用到合并格时照样拦截。同一单测 |
| P2 | 明细+余额账单 | 日期、发生额的逻辑取值把所有候补压成全文件共用的列集合，首选有效、只有没用到的备用列有损时整天无法核对 | 成立：修复前第 2 行记原文无法确认 | 改为逐行按取值顺序判断实际查看的候补（发生额取值的映射另记一份，按映射还原取值顺序）。同一单测。按字段区分发生额的多条规则映射到不同列时，各规则的金额列都算（保守） |
| P2 | 明细+余额账单 | 文本型工作簿整行原文无法核对时一律归到文字编码，网页表格里只有附言带 `x:fmla` 公式的行，报错文件却让用户排查编码 | 成立 | 按读取层给出的原因归类：编码类照旧，其余（网页表格里的公式、行原文无法逐格核对等）另列一类，报错文件写「含网页表格里的公式，或单元格的原文无法逐格核对」，处置为用 Excel 打开后另存为 xlsx；仍只写行号。单测、集成脚本 ㉒ |
| P2 | 明细+余额账单 | 只有余额、账号和日期都有、只缺币种的行，提示写成「账号或账单日期为空」 | 成立 | 提示改为「只有余额，且账号、币种或账单日期为空（或日期无效）」。单测 `dual-template-check.test.js` |
| P2 | AI助手浮窗 | 图片地址写在左括号的下一行、右括号再另起一行时当正文显示，露出地址 | 成立：定向复现 | 左括号之后、地址与标题前后的空白，两条解析路径共用同一扫描（空格、制表符与段内换行，CommonMark 允许至多一个换行） |
| P3 | AI助手浮窗（性能） | 链接文字里很多没闭合的 `*word`、只在段尾有一个结束符时，每个链接文字都扫到整段末尾 | 成立：1.4 万个链接 3354 ms（修复后 6 ms） | 强调的结束符只在当前解析范围内找，未找到的记录按范围区分 |

修复后验证：`npm run lint` PASS；`node scripts/check-architecture.js` PASS（688 个提交）；`node scripts/check-background-execution-manifest.js` 摘要漂移（`main.js` 改动），`--write` 后 PASS（222/222）；受影响的 59 个单测文件 1366 项全部通过；集成脚本 24 个（`statement-*` 23 个与 `ai-assistant-pipeline`）全部通过，其中 `statement-dual-template-check` 新增 ㉒（95 项）。新用例都确认修复前失败。spec 第 5 条、只有余额的行的提示与偏离表 V22 同步。本轮仍有 P1，用户决定追加第 6 轮、只复核本轮修复的差异。

### 第 6 轮（只复核 `3259b157..35948ad0`）：P1 3 条、P2 1 条、P3 2 条

第 5 轮仍有 P1，用户决定追加一轮，只复核第 5 轮的修复（有 P1 就修，修完不再审查）。Codex 复核了第 5 轮的 8 处改法，报出的 6 条都是这批改法没有覆盖到的情形；修 5 条，1 条登记 B244。

| 级别 | 模块 | 问题 | 核实 | 处理 |
| --- | --- | --- | --- | --- |
| P1 ⚠️ 资金口径 | 明细+余额账单 | 「Balance（余额校验）」选中的列同时用作发生额的候补或条件时，逐格判断无条件跳过这一列，取到的 `="10,50 £"`（清洗成 `1050`）没有列入无法确认的行 | 成立：修复前没有列入 | 不再跳过：这一列用作发生额、日期或条件时与其他列同样逐格判断（含 Excel 错误值）；只作余额时不在这些取值计划里，判断不变。单测 `dual-template-bank-identity-marks.test.js` |
| P1 ⚠️ 资金口径 | 明细+余额账单 | 两笔支出共用纵向合并的交易类型格，第二行读成空白、规则不命中，这笔支出被当成没有 | 成立：修复前没有列入 | 账号、币种与发生额、日期、条件格共用一个逐格判断（`sourceCellReason`）：在合并单元格里（非首格）、没有缓存结果的数组公式区域里读成空白时整行无法确认；发生额为空是常态，「工作表写法无法核对时读成空白」只对账号、币种判断。同一单测 |
| P1 ⚠️ 资金口径 | 明细+余额账单 | 交易类型 `01` 表示支出：xlsx 里是按 `00` 显示的数值 `1`、网页表格里的文本 `01` 推断成数值 `1`，按显示的 `01` 配的规则不命中，漏记支出 | 成立：两种文件都复现 | 条件格按银行显示的文字再判断一次：xlsx 取按数字格式显示的文本，文本型工作簿取推断前的单元格原文（xlsx 的 `sourceText` 是查重用的格式摘要，不用）；与按读到的值判断规则是否命中（拆分的过滤是否命中）的结果不同，或所在行列、条件格式的数字格式可能改变显示时，整行无法确认，报错文件另列一类并写处置。普通制单仍按读到的值取值。规则按读到的值 `1` 配、显示为 `01` 时同样记无法确认（保守：两种写法判断结果不同就不核对）。同一单测；集成脚本 ㉓ |
| P2 | 明细+余额账单 | 条件格「单元格内换行无法核对」等不是编码问题的标记，报错文件说成文字编码 | 成立：修复前归到 encoding | 原文无法确认的标记按原因归类：编码、解码、字符引用、`_xHHHH_` 转义归文字编码；单元格内换行、原文读不到等归「单元格的原文无法逐格核对」一类（与网页表格里的公式同一类），文案同步写到换行。同一单测 |
| P3 | 明细+余额账单 | 跨 Sheet 回填的日期按主表空格的标记判断，来源 Sheet 那一格原文无法确认（构造的转义文本）时看不到 | 成立（构造文件） | 未修，登记 B244：需要回填把来源格的核对结果随值带过来；回填不能补发生额、余额、币种、账户，只影响日期 |
| P3 | AI助手浮窗（性能） | 强调结束符只限制了扫描范围的起点，越过范围末尾的结束符仍按找到算，内外层共用末尾 `***` 时反复找到同一个越界的结束符，未找到的记录不生效 | 成立：1.6 万段 2815 ms | 只算范围内的符号（同一段 3 ms）；20 万个随机串修复前后解析结果相同 |

修复后验证见上方「验证记录」；集成脚本 `statement-dual-template-check` 新增 ㉓（按字段区分发生额的全量模板，类型格按 `00` 显示），共 98 项；新用例都确认修复前失败（修复前 ㉓ 报「1 天发生额不一致」）。spec 第 5 条与偏离表 V22 同步，登记 B244。**修后没有再审查**（用户决定）。

## 发版（2026-12-10 用户要求继续 v3.2.27 发版流程）

操作范围更新：用户 2026-12-10 要求继续 v3.2.27 的发版流程（推送 release、开 PR、升版、合并、打正式标签与发布）。发布流程的 `production-release` 环境审批须用户当轮明确授权。

### 基线与远端（清单 B2、B6）

2026-12-10 fetch：`origin/main` 仍为基线 `5b810633`，已在 release 历史中，不需要合入；远端没有 `release/v3.2.27`。直接对 main 的文档 PR #262、#268 仍开着，不纳入本轮；本轮合并到发布核验结束前不合入它们（清单 E1）。

### 遗留项处置（清单 B4）

- **本轮决定**（用户 2026-12-10，见下文）：B235 顺延至 v3.2.28；B236 改为首次调大天数前复核；B238 改为发布后用真实账单走一遍；B240 改为发布后。
- **顺延至 v3.2.28**：B47、B48、B52、B55、B70、B75、B77、B79、B86、B92、B105、B120（本轮未纳入修复或验收）；B206（理由同 v3.2.26：release 已完成集成审查，不在发版阶段追加未经审查的代码改动）。
- **保持原状**：B169、B190、B192、B194、B202、B203、B208、B214、B215、B218、B224（目标为之前版本「发布后」，目前没有完成证据）；B189、B201（Billflow 联调前）；B32（未写目标版本）。
- **按触发条件**：B161（建议下一轮网银账单读取改动时一并处理）、B162（建议下一轮 xlsx 公共基础设施改动时一并处理）本轮已到时机（明细+余额账单的读取取证、共享字符串落盘），但修复不在本轮范围：release 已完成六轮集成审查，不在发版阶段追加未经审查的代码改动，保持「未定」，下一轮改到对应读取代码时处理。B163 未触发（没有升级 `xlsx`）；其余「未定」条目的触发条件本轮未满足。

### 版本与文档（清单 C1、C2）

- `package.json` / `package-lock.json` 升为 3.2.27（`npm version --no-git-tag-version` 同样把 `build.files` 里的单元素数组展开成多行，已还原为原写法）。
- `CHANGELOG.md`、`docs/VERSION_FEATURE_HISTORY.md` 新增 3.2.27 条目。
- `docs/USER_GUIDE.md`：版本改为 v3.2.27，新增版本说明；第 14 条补上集成审查新增的三条核对提示（单元格的值无法确认、金额读不成数字、只有余额的行）；第 41 条 AI助手改为定高对话框、Markdown、聊天记录与两项新设置；§1.4 新增「⭐ v3.2.27：中台退款订单回填——可设置 S4 日期差额边界」；§1.11.9 存档中心改为【变更地址】弹窗。明细+余额账单、工具箱 CSV 与动态背景的说明已随各分支写好。
- `release-notes.json` 新增 3.2.27 条目（5 条要点）。

### 合并前人工复核与发布前事项（用户 2026-12-10 决定）

- **明细+余额账单资金口径（B238）**：复核通过，按现状发版；⑤ 三位小数币种按 0.005 容差、⑥ Billflow 下核对不一致照常交付，按现状接受（spec §5）；release 集成审查六轮的取证口径与三项保守处理一并接受。用脱敏真实账单走一遍改到发布后。
- **退款 S4（B236）**：默认与老库仍为 21 天，结果不变，不挡本版；首次调大天数前用真实脱敏退款样本复核。
- **B235**：顺延至 v3.2.28。
- **Windows 实机验收**：B240 与 B208、B215、B218、B224 在发布后的 Windows 安装包上进行。

### 验证（发版候选）

| 时间点 | 命令 / 检查 | 结果 |
| --- | --- | --- |
| 升版与发布文档后（提交前） | 发布文档相关的 10 个单测文件 | 第一次 1 项失败：`tests/unit/vcc-financial-op-release-docs.test.js` 要求用户手册保留 v3.1.13 的原文「不再显示“存储统计”、文件总大小、运行次数和最新批次」，改写存档中心段落时删掉了；补一句 v3.1.13 至 v3.2.26 的「存档设置」页说明后 107/107 通过，随 `d1b2c495` 提交 |
| `d1b2c495` | `npm run release-check`（第六次，独立会话启动） | FAIL：lint、架构检查（693 个提交）、smoke 通过；单测 10670 项，通过 10665、失败 1、跳过 4，集成测试因此没有运行。失败的是 `tests/unit/main-process/toolbox-row-split.test.js` 的「样式 LRU 多次淘汰后从 SQLite 重载保持一致，缓存始终受获批字节限制」，报 `EXECUTION_SYSTEM_MEMORY_PRESSURE`（系统空闲内存低于安全余量）。该用例本轮未改，单独复跑该文件 3 次都通过（23/23），登记 B246 |
| `d1b2c495` | `npm run release-check`（第七次，独立会话启动） | PASS：lint、架构检查（693 个提交）、smoke 通过；单测 10670 项，通过 10666、失败 0、跳过 4；集成脚本 103 个、4514 项全部通过（「七」未回写） |
| PR #269 首次推送（`d1b2c495`） | Windows CI [run 48574179658](https://github.com/MatthewPZhong/bank-bill-excel-tool/actions/runs/48574179658) | PASS：11 项全部通过（release-check-static、release-check-unit 6 片、release-check-integration 2 片、smoke-test、build） |
| 同上 | Codex 自动审查（PR 创建时触发） | 完成，没有发现问题 |

本节与 B246 随后单独提交，只改 `changes/v3.2.27/release.md` 与 `knowledge/backlog.md`；合并前以 PR 新 head 的 Windows CI 为准。

## 合并、标签与发布（清单 E–F）

时间均为 PST。

| 项目 | 结果 |
| --- | --- |
| PR CI | `d1b2c495`（run 48574179658，2026-12-10 06:57–07:17）与 `e207a001`（run 48579366632，07:21–07:40）各 11 项（静态、单测 6 片、集成 2 片、`smoke-test`、`build`）全部通过 |
| 评审 | PR #269 06:57 创建（非 draft），Codex 自动审查在 `d1b2c495` 上完成（07:02），没有发现问题；`e207a001` 只改发布记录与 backlog，没有再触发审查；无评审对话，PR 为 `CLEAN` |
| 合并 | PR #269 以 merge commit 合并（2026-12-10 07:41），`M` = `71c9d9ae6e1a2e87d310e1a149307bd4db3b1d97`，父提交 `5b810633`、`e207a001`；合并时指定 PR 头为 `e207a001`，合并前核对远端 main 仍为基线 `5b810633`；合并后 `origin/main` = `M`，`M` 中版本号为 3.2.27，代码树与 `e207a001` 相同（`da460c7e`） |
| main CI | `M`（main push，run 48583538459，07:41–08:02）11 项全部通过 |
| 正式标签 | 附注标签 `v3.2.27`（对象 `ec8b88fe2a9b2cee077522f47702cfeca49af07d`）→ `71c9d9ae`，08:03 推送；推送前核对远端 main 仍为 `M`、本地与远端均无该标签，只推该标签；推送后远端标签解引用为 `M` |
| 发布流程 | run 48587795557，标签推送后触发（08:03）；`production-release` 审批：用户 2026-12-10 授权后经 `gh` 批准（08:03）；21 个步骤全部成功（08:03–08:59，含审批等待）。Windows 上 `release-check`：lint、架构检查（695 个提交）、smoke 通过；单测 10670 个用例，10615 通过、55 跳过、0 失败；集成 103 个脚本、4514 项全部通过；之后的启动进程语义、打包内容、后台执行 canary、更新产物与已发布 Release 回读均通过 |
| Release | [v3.2.27](https://github.com/MatthewPZhong/bank-bill-excel-tool/releases/tag/v3.2.27)，2026-12-10 08:59 发布，非 draft、非 prerelease，为 Latest |
| 产物 | `bank-bill-excel-tool-setup-3.2.27.exe`（107101417 字节）、`bank-bill-excel-tool-setup-3.2.27.exe.blockmap`（111830）、`bank-bill-excel-tool-portable-3.2.27.exe`（106604488）、`latest.yml`（372） |
| `latest.yml` | `version: 3.2.27`，`path` 与 `files[0].url` 均为安装包，`size` 与安装包附件一致；本机下载安装包重算 SHA512（base64）与 `latest.yml` 一致，sha256 与 GitHub 附件摘要一致（`77da0d86…cb7a`）；`latest.yml` 本身的 sha256 与附件摘要一致（`484e6202…5d38`） |
| 未做 | Windows 实机安装、升级与各模块验收（B240、B208、B215、B218、B224）；明细+余额账单用脱敏真实账单走一遍（B238）；WorkBuddy 真实联调（B214）；均在发布后进行 |

## 结论

v3.2.27 已发布并完成自动核验：明细+余额账单自动核对、AI助手浮窗迭代、存档中心【变更地址】、退款回填 S4 日期差额边界、动态背景跟随（开关默认不启用）、XLSX 共享字符串落盘批量读写、工具箱按行拆分 CSV 直写随本版发出。合并前人工复核：明细+余额账单资金口径复核通过，⑤⑥ 按现状接受，余下用脱敏真实账单走一遍（B238）；退款 S4 首次调大天数前复核（B236）。发布后待补 B238、B240、B208、B214、B215、B218、B224；顺延至 v3.2.28 的见上「遗留项处置」。release 集成与发版阶段新登记 B242–B246（已知问题：审查未修的 P3 三条、本机全量单测偶发失败两条）。

分支清理：用户 2026-12-10 授权后，删除已被 `v3.2.27` 标签包含的分支：`release/v3.2.27`（本地与远端，远端删除前核对仍为 `e207a001`）；`feat/statement-dual-template-check`、`feat/ai-assistant-chat-enhancements`、`feat/archive-storage-change-dialog`、`feat/dynamic-background-follow`、`feat/refund-backfill-s4-tolerance`、`perf/toolbox-rows-csv-direct`、`perf/xlsx-sst-spill-batch-io`（只有本地分支）。删除前逐个核对分支是 `v3.2.27` 的祖先，用 `git branch -d` 删除；六个模块工作树没有未提交改动，先用 `git worktree remove` 移除；主检出没有未提交改动，按用户选择由 `feat/statement-dual-template-check` 切到 `main` 后删除该分支。本地 `main` 没有独有提交，已快进到 `M`。未被任何正式标签包含的 `chore/test-fixture-overseas-banks`、`docs/v3.2.23-release-record`、`docs/v3.2.26-release-record`、`fix/v3.2.23-record-replay` 与本记录分支保留。
