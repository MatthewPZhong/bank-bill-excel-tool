# TechDoc — 平盘对账数据处理重做 · 第一阶段：平盘订单销账处理

| 项目 | 内容 |
| --- | --- |
| 目标版本 | v3.2.34（暂定） |
| 功能分支 | `feat/position-order-writeoff`，基于正式标签 `v3.2.33`（`367b66e8`） |
| 日期 | 2026-12-21 |
| 依据 | [spec.md](spec.md)（D = 用户确认口径，I = 实施判断） |

## 1. 文件与职责

| 文件 | 职责 |
| --- | --- |
| `src/backend/position-recon/definitions.js` | 模块 id 与名称；销账表 24 列、对账单 31 列、修复表 27 列表头与列下标（`W`、`S`）；订单类型、销账类型、关联ID 字段、命中类型与规则名；待确认表 sheet 名与辅助列；匹配表新增 8 列与默认值；`batchNo` |
| `src/backend/position-recon/cells.js` | 单元格的存放格式（保留类型：文本、数值的规范十进制文本、日期）与取值：`textOf`、`amountOf`（规范十进制文本，不经浮点）、`dayOf`（日序号）、`outputOf`（写回 xlsx 的值） |
| `src/backend/position-recon/match-rules.js` | 销账配置的校验与规整（`normalizeConfig`：通用 + 按换汇渠道的专属配置）；`compileProfile` 把一个渠道的配置编译成配对用的下标形式；特征值取值与等于 / 包含比较 |
| `src/backend/position-recon/pairing.js` | 配对（纯函数，资金口径）：筛参与行、轧平、四层命中、回填值与关联ID |
| `src/backend/position-recon/adjustments.js` | 「调整销账订单」的解析、校验（I10）与摘要 |
| `src/backend/position-recon/result-tables.js` | 由自动配对结果 + 调整重算最终销账行与匹配表行，返回统计 |
| `src/backend/position-recon/files.js` | 输入 / 运行结果 / 批次 SQLite 文件的表结构（唯一真相）、打开方式、元数据核对 |
| `src/backend/database/position-recon-repository.js` | 主库目录表的读写（建表在 `migrations.ensurePositionReconSupport`） |
| `src/main-process/position-recon/import-task.js` | 读所选 xlsx、逐列校验表头、逐格校验、写输入文件；分工表解析为列与取值 |
| `src/main-process/position-recon/run-task.js` | 运行（筛渠道、带出备注与扩展信息、配对、写运行结果）、回导调整、确认（生成批次文件） |
| `src/main-process/position-recon/export-task.js` | 待确认表、销账表、匹配表的流式写出 |
| `src/main-process/position-recon/worker.js` | 后台线程入口：分派 import / run / adjust / confirm / export，取消码 `POSITION_RECON_CANCELLED` |
| `src/main-process/position-recon/service.js` | 编排：阶段判定、起线程、文件改名与主库事务切换、作废规则、启动清理、IPC 返回值 |
| `src/renderer-position-reconciliation.js`、`src/styles-position-recon.css` | 主面板五个入口与各弹窗 |

## 2. 存储

根目录 `{userData}/run-data/position-recon/`，模块自管（不登记到 `run-data-store.js` 的按月侧库；例外说明见 `rules/run-scoped-data-policy.md` §三、§四）：

- `inputs/<uuid>.sqlite`：一类输入表当前一份（账单修复表、平盘交易对账单、全量表各一个；分工表很小，解析后存主库）。`rows(seq, k1, k2, cells)`：`cells` 是整行单元格的 JSON（存放格式），`k1` / `k2` 是该表的检索键（全量表：换汇渠道、业务主键；对账单：换汇渠道、业务订单号）。
- `runs/<uuid>.sqlite`：当前待确认的运行结果，最多一个。`writeoff_rows`（所选渠道的全量表行 + 自动配对结果 + 带出的备注、扩展信息、对账单行数）、`statement_rows`（所选渠道的对账单行）、`adjustments`（最近一次回导的调整）、`final_rows`（最终销账行）、`matching_rows`（匹配表行）。
- `batches/<uuid>.sqlite`：一个已确认批次一个文件，结构同运行结果，内容在确认时定稿。
- `staging/`：导入、运行、确认、导出的临时目录，启动时整体清空。

主库表（`CREATE TABLE IF NOT EXISTS`，每次启动幂等执行）：

| 表 | 内容 |
| --- | --- |
| `position_recon_inputs` | kind（主键）、file_name、sha256、row_count、file_rel_path、data_json（仅分工表：列名与各渠道取值）、imported_at |
| `position_recon_runs` | 固定 id = 1：period、channels_json、stats_json、input_fingerprint、adjustments_json、file_rel_path、created_at |
| `position_recon_batches` | id、period、version、batch_no、channels_json、stats_json、input_fingerprint、inputs_json（四张输入表的文件名、SHA-256、行数）、file_rel_path、confirmed_at |
| `position_recon_versions` | period → last_version，批次序号只增不减 |

设置键：`position_recon_assignment_selection_v1`（所选分工字段与取值）、`position_recon_period_v1`、`position_recon_writeoff_config_v1`。

**写入顺序**（导入、运行、确认相同）：后台线程把文件写进 `staging/` 并 fsync → 主进程改名到目标目录 → 一个主库事务内切换目录行（同时取出被替换 / 作废的旧文件路径）→ 提交后删除旧文件。主库事务失败时删掉刚改名的新文件。中途崩溃留下的未登记文件由启动清理删除；目录里有、文件已丢失的行在启动时移除（输入表丢失同时作废运行结果）。数据目录里不是本模块生成的文件（不是 `<uuid>.sqlite` 及其附属文件）保留并记一条日志。

**生命周期键** = 单份输入 / 单次运行 / 单个批次：重导整份替换，重跑整份覆盖，确认新增一份独立快照。

## 3. 阶段与作废

输入指纹 = SHA-256（四张输入表的 sha256 与导入时间、所选分工、对应渠道、账期、规整后的配置）。

| 阶段 | 条件 |
| --- | --- |
| `missing-inputs` | 四张表未齐 |
| `need-assignment` | 未选分工，或所选分工在当前分工表里已不存在 |
| `need-period` | 未设账期 |
| `pending-confirm` | 有运行结果且其指纹等于当前指纹 |
| `confirmed` | 无待确认结果，最近确认的批次指纹等于当前指纹 |
| `ready` | 其余 |

导入任一输入表、保存分工、账期或配置都会作废未确认的运行结果（主库行与文件一并删除，返回 `runDiscarded`）；已确认批次不受影响。运行结果的指纹与当前不一致时视为不存在。

## 4. 运行

1. 读全量表输入文件：取换汇渠道 ∈ 所选分工的行，写入 `writeoff_rows`，同时收集这些行的订单号。
2. 流式扫对账单输入文件：换汇渠道 ∈ 所选分工的行写入 `statement_rows`；业务订单号在第 1 步集合内的，记下行序最靠前一行的备注、扩展信息与行数（I6）。整张对账单不进内存。
3. `pairing.pairRows`：只有「处理结果」= 未处理的行参与；按（换汇渠道，订单类型）分组，组内依次做通用精准（关联原单号）→ 特征值 → 自定义规则 → 模糊，每层按原表行序逐行发起，前一层全部做完才进下一层。轧平按（币种，规范十进制金额）的键相等判断。模糊层多候选取账单日期差最小、再取行序最靠前；设了日期差额边界时，两行日期都有效且天数差不超过边界才算。
4. 回填：销账类型取该订单类型的配置值；关联ID 取这一对里原表行序靠前那行的业务主键或订单号（I1），该值为空的候选不配对。
5. `rebuildResultTables(confirmed: false)` 生成 `final_rows`、`matching_rows` 与统计（含 `sharedLinkIds`：被两行以上共用的关联ID 个数，界面与返回消息据此提示，I19）。

回导调整（`adjust`）：校验通过后把当前结果文件复制到 `staging/`，在副本的一个事务内整份替换 `adjustments` 并重算 `final_rows`、`matching_rows`（I17）；主进程把副本改名进 `runs/`，在一个主库事务里把目录行切到新文件并写入调整摘要与统计（`replaceRunFile`，须仍是读到的那份结果），提交后删旧文件。任何一步失败都删掉副本，原结果与原调整原样保留。已登记的运行结果文件自生成后不再原地改写。

确认（`confirm`）：把运行结果文件复制为批次文件，以 `confirmed: true` 重算（匹配表：命中 → 已销账 + 已确认，带批次号），写入批次元数据；主库在同一事务内登记批次、推进账期序号、移除运行结果行，序号不是下一个时整体不登记。

## 5. 导入校验

- 分工表：第一行表头须含恰好一个「换汇渠道」列与至少一个名称带“分工”的列（分工列不得重名）；换汇渠道为空的行忽略；同一渠道出现两次、表头或「换汇渠道」与各分工列的单元格是公式或错误值时不导入（公式的缓存值可能是旧的，错误值会变成一个可选的“分工”）。
- 其余三张表：表头与程序内置表头逐列一致（I15；内置表头与随包模板一致由 `template-resources-service.test.js` 与集成脚本核对）；表头或任一单元格含公式、错误值或空字符即不合格（先查公式再判断空行：没有保存计算结果的公式读出来是空的，不当成空行略过）；全量表业务主键不得为空或重复（I9）。
- 四张表都只读第 1 个工作表；其余工作表（含隐藏的）里还有内容时整份不导入，避免漏读（I20）。
- 文字里大写的 `_XHHHH_` 写法（如 `AC_X0041_01`）读取库会解成另一个字，两个不同的单号会读成同一个：共享 rich reader 增加可选的 `rejectUppercaseXstringEscape`（默认关闭，其他模块行为不变），本模块导入与回导调整都打开，读到即不导入并指出那段写法（I20）。
- 数值单元格的比较文本取规范十进制写法（`123`、`123.0`、`1.23E2` 是同一个值），与写出后再读回的一致；用于单号、业务主键、关联原单号、八位数值日期（I21）。日期类型的单元格取所写的年月日，去掉小数秒与时区后缀，不做时区换算。
- 任一处不合格整表不导入，返回前若干处的行号与原因，原数据保留。读取前后各算一次 SHA-256，不一致（读取期间文件被改）时不导入。

## 6. 导出

`withBoundedWorkbook` 流式写到目标目录下的临时文件，写完核对目标路径的身份后改名；目标在模块数据目录内时拒绝。文本一律按文本写，全量表里原本是数值的单元格（如金额）按数值写回并沿用原数字格式；超过 15 位有效数字的数值按文本写出以保住每一位（共享写出口径）。

| 文件 | 内容 |
| --- | --- |
| 待确认表 | 精准命中 / 模糊命中 / 未命中（24 列 + 命中类型、命中规则、配对序号、备注、扩展信息、对账单匹配行数）、调整销账订单（只有 24 列表头）。导出自动配对结果，不含已读入的调整 |
| 平盘订单销账表 | 最终销账行，24 列；除销账类型、关联ID 外逐格等于原表 |
| 平盘对账单匹配表 | 所选渠道的对账单行 31 列 + 8 列 |

主面板【导出文件】：待确认阶段导出待确认表，已确认阶段导出最近批次的销账表。数据管理【一键导出】按当前栏目、批次、渠道导出。

## 7. 界面

- 工厂 `createPositionReconciliationUI({ api, panel, modalHost })`，返回 `enter / leave / invalidate / dispose / commands`；写入或导出进行中 `leave` 返回 `blocked`。
- 状态框文案与按钮可用性由 `positionRecon:state` 的阶段推导；功能下拉其余三项时五个入口都只提示后续开放，不访问主进程。
- 【配置/数据管理】一个弹窗、标题旁两个页签，各自左侧栏目与底部按钮；配置有未保存改动时切换页签、栏目或关闭先确认。特征值与自定义规则在弹窗内就地编辑（未改造网银账单与场景的既有弹窗）。
- 关闭确认框在宿主处理完本次关闭后再打开（宿主的 `canClose` 必须同步返回，且关闭过程中不能压入子弹窗）。

## 8. 登记

- IPC：只读 `positionRecon:state / assignment:get / config:get / data:list / data:rows`（read-only-query）与 `positionRecon:cancel`（cancel-active-task）走 `ipcMain.handle`；写入 `import / assignment:save / period:save / config:save / run / adjustments:import / confirm`（support-action，`position-recon-data`）与 `export`（`user-document-export`）走 `supportIpcHandle`。登记数：IPC 297 → 311，exclude 164 → 170，support 50 → 58，policies 247 → 253。
- 模板：新增 `position-channel-assignment`（配置表）与 `position-error-center-full`（输入原表）；`position-fx-trade-statement`、`position-bill-repair`、`position-error-center-full`、`position-channel-assignment` 为「仅作导入结构参考」，`position-order-writeoff` 为「输出由程序生成」。模板总数 40 → 42。
- 架构：`renderer-position` 的 `allowedApiFields.api` 由空集合放宽为 14 个方法；`policyChanges` 登记基线 `367b66e8` 一条，另为 v3.2.26 平盘后端清空前仍持有旧 24 个方法的六条历史分支线末端各补一条。
- 不接存档中心、Task Run、恢复参与者（I14）；模块仍在 `BACKEND_RESET_MODULE_IDS`；`position-legacy/data-purge.js` 与其绊线单测不动。

## 9. 验证

| 范围 | 入口 |
| --- | --- |
| 配对、配置、单元格、调整、目录仓储 | `tests/unit/backend/position-recon/*.test.js`（32 例） |
| 服务：阶段、运行、调整、确认、作废、导入校验、启动清理、导出 | `tests/unit/main-process/position-recon-service.test.js`（8 例） |
| 主面板静态接线与生命周期 | `tests/unit/renderer-position-reconciliation.test.js`（10 例） |
| 真实 DOM 中的弹窗与流程 | `scripts/renderer-lifecycle/fixtures/position-recon.js`（5 例） |
| 真实主库 + 真实 xlsx + 真实后台线程，另一套读取器回读 | `scripts/integration/position-recon-pipeline.js`（11 例） |
| 资金口径冒烟 | `scripts/smoke/position-recon.js`（20 项） |
| 真实 Main + Preload + Renderer | 2026-12-21 macOS arm64：临时数据目录启动开发版，走通导入 → 选分工 → 设账期 → 运行 → 导出待确认表 → 回导调整 → 确认 → 导出销账表与匹配表，逐张核对各弹窗截图（浅色与深色），截图在 [evidence/](evidence/) |

完整门禁：2026-12-21 `npm run release-check` 通过（单测 11460 通过、3 跳过；117 个集成脚本 5026 例，含界面生命周期 709 例）。

未验证：Windows 实机、真实业务数据（backlog B337）。

## 10. 需人工复核（资金口径）

见 spec §8；另加 I17（回导调整读入即重算）与「取消一对中的一行后另一行仍按原值销账，只给提示不拦截」。

## 11. 对账专项审查（2026-12-21）

| 项 | 结论 |
| --- | --- |
| 行数去向 | 所选渠道的行 = 不参与（处理结果不是未处理）+ 精准 + 模糊 + 人工调整 + 未命中；原先只显示后四项，已补上总行数与不参与行数（I19）。其他渠道的行不进运行结果，分工里没有数据的渠道单独列出 |
| 关联ID 共用 | 关联ID 取订单号且全量表里订单号重复时，多对会得到同一个关联ID；原先无提示，已加统计与提示（I19），不拦截 |
| 调整覆盖 | 再次回导整份替换上一次的调整；原先消息不提，已写明替换了几行（I19） |
| 重跑与确认 | 运行结果只有一份、确认在一个主库事务内登记批次并推进序号、序号不符整体不登记；崩溃留下的未登记文件启动时清理。重复确认返回「没有待确认的运行结果」 |
| 金额 | 规范十进制文本比较，不经浮点、不舍入；带括号、全角数字、夹带币种代码的金额按无法解析处理，该行进未命中 |
| 待真实数据确认 | 浮点尾差、零金额、同方向一正一负的冲正、订单号跨渠道重复、渠道名写法：见 backlog B337 |
| 隐私 | 日志只有行数、渠道数、账期、批次号与统计；导入与调整的错误提示含行号与业务主键，只显示在界面，不写日志 |

## 12. Codex 只读审查

### 12.1 第 1 轮（2026-12-21，审 `1f6739c9`）：P0=0 P1=6 P2=13 P3=3

| 级别 | 意见 | 处理 |
| --- | --- | --- |
| P1 | 数值单号、业务主键按文件里的写法比较（`123.0` ≠ `123`），去重、关联原单号、回导调整会认错行 | 已修：数值取规范十进制文本（I21），单元格、调整摘要与服务级往返用例 |
| P1 | 大写 `_XHHHH_` 被解成另一个字，不同单号合并 | 已修：导入与回导调整启用严格解码，读到即不导入（I20） |
| P1 | 八位数值日期写成 `20261201.0`、日期类型带时区后缀时不认，模糊层选错候选 | 已修 |
| P1 | 分工表不拒绝重复渠道、重复的「换汇渠道」列 | 已修 |
| P1 | 分工表采用公式缓存值与错误值 | 已修 |
| P1 | 多工作表只读第一页，其余数据静默漏掉 | 已修：其余工作表有内容时不导入（I20） |
| P2 | 调整先提交到结果文件、主库更新失败后摘要与实际不符；中断留下回滚日志时确认直接复制主文件 | 已修：调整另起一份结果文件，主库事务内切换 |
| P2 | 调整成功后状态刷新失败，确认框仍显示调整前的数字 | 已修：确认框按返回结果立即重画 |
| P2 | 整对粘回只改一行时漏掉“只调整了一对中的一行”提醒 | 已修：按实际变化判断 |
| P2 | 调整页按去空格后的名称取第一个 | 已修：重名时不采用 |
| P2 | 已保存的配置损坏时静默改用默认值 | 已修：视为配置无效，不能运行 |
| P2 | 登记为只读的查询会作废与当前设置不符的运行结果 | 已修查询不再删除；首次查询触发启动清理仍在，登记 B339 |
| P2 | 表头是公式、整行只有无缓存公式时跳过校验 | 已修 |
| P2 | 日期类型单元格已有日期格式时导出成裸序号 | 已修 |
| P2 | 取消系统选文件框后状态框停在“正在导入” | 已修 |
| P2 | 最新批次文件丢失后主面板回退到同指纹的旧批次；数据文件身份校验不足；启动清理未核对目录是否被符号链接改指 | 未修，登记 B339（均需文件丢失、错放或特殊目录结构） |
| P3 | 空调整页清空时不说明清掉几行 | 已修 |
| P3 | 超过 15 位有效数字的数值按文本写出，与“仍写数值”的说明不符 | 说明已改（§6） |
| P3 | 同币种金额高度集中时模糊层逐行扫描候选，配对期间不能取消 | 未修，登记 B339 |
