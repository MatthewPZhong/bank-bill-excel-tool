# Spec — v3.2.26 新增模块「Amazon Inbounds单管理」

> status: apply（已实现并提交到功能分支，未推送；Codex 审查与处理见 §11，资金口径待人工复核见 §10.3，实现记录见 §9）
> owner: pzhong1212
> created: 2026-12-08
> updated: 2026-12-08
> 目标版本：v3.2.26（暂定，发版时按 weekly-release 调整）
> 适用分支：`feat/amazon-inbounds-management`
> 分支基线：正式标签 `v3.2.25`（`35cba8c6`）
> 依据：2026-12-08 用户需求原文、三份模板（原始表 / 关联表 / 结果表）与两份样例 csv、对话中的决策
> 格式来源：`changes/templates/spec.md`

## 1. 背景

- 为什么要做：Payment 同事用 Excel 手工把 Amazon Inbounds 原始表（`PS-xxxxxx.csv`）加工成「关联表」（逐行编 Batch #、置入汇率、换算 USD），再抽出「结果表」用于制单。
- 用户 / 业务价值：导入原始表 → 置入并确认汇率 → 生成关联表与本批结果表 → 导出，一次完成；历史数据在软件里可查、可导出、可修订。
- 当前问题：软件里没有这个流程。

需求原文（用户，2026-12-08）：

> 新增功能模块：Amazon Inbounds单管理
> 前端页面同VCC财务OP校验，不同点：【导出校验结果表】->【导出文件】。
> 整体流程：
> 导入文件（校验文件表头）->开始运行（弹出页面“置入汇率“，IDR/USD=输入框，页面右下角存在【完成】和【取消】按钮，点击【完成】后弹出页面置换成请确认汇率页面，页面右下角存在【确认】和【返回】按钮）->（制作关联表，然后制作本批次的结果表，结果表的数据从关联表里取）->导出文件（仅导出本次运行批次的结果文件）
> 导入文件后检查是否同时存在与之前导入的原始表一致和不一致的行数据，即报错阻断导入。如全为一致的行数据，则弹出框是否需要重新制单，确认后弹出“重新置入汇率”框，流程同主流程。
>
> 数据管理前端结构同VCC财务OP校验，不同点：
> 1、左侧存在俩栏「结果表」、「原始表」、「关联表」（从上到下），
> 「结果表」前端结构同VCC财务OP校验，不同点：1、月份账期置换成胶囊状的查询输入框，显示全量表，可上下拖动条来查看。2、列的字段值和排序同Amazon Inbounds单结果表的表结构。
> 「原始表」前端结构同VCC财务OP校验，不同点：1、月份账期置换成胶囊状的查询输入框。2、列字段修改成（从左到右）：文件名、导入时间、处理状态、操作；操作列存在文字按钮【查看】【另存为】【删除】。
> 「关联表」前端结构同VCC财务OP校验，不同点：1、月份账期置换成胶囊状的查询输入框，显示全量表，可上下拖动条来查看。2、列的字段值和排序同Amazon Inbounds单结果表的表结构。
> 2、左下角【解归档】删除。
> 3、右下角【删除】->【导入】，【导入】的功能为修改关联表，可以通过导入新增、删减、修改过后的关联表经过确认后同步修改结果表，校验条件为所有字段的值不为空；导入后需有确认页面弹出，页面右下角存在【确认】和【取消】按钮。选择其他栏时【导入】禁用。
> 4、【导出】按钮的功能为导出选中栏的数据；选择「结果表」或「关联表」时为导出全量数据，点击后弹出另存为框。选择「原始表」时弹出日期选择页面，可以选择日期区间，点击页面右下角的【确认】后弹出文件另存为的框。
>
> Batch # 的值为6位数字，初次导入时置为000001。
> 导入文件需支持多选文件，仅支持csv和xlsx文件的导入。
>
> 导入文件模板：Amazon Inbounds单原始表.xlsx
> 导出文件模板：Amazon Inbounds单结果表.xlsx
> 关联表：Amazon Inbounds单关联表.xlsx

## 2. 代码现状（必须有出处）

行号为基线 `v3.2.25` 附近的位置。

- 相关文件：
  - 参照模块「VCC财务OP校验」：面板 `index.html`（`#vccFinancialOpModulePanel`）、控制器与数据管理弹窗 `src/renderer-vcc-financial-op.js`（`mountDialog`、`openDataManager`）、样式 `src/styles-vcc-financial-op.css`。
  - 模块注册：`src/renderer.js` `MODULES`、`initializeDomainControllers`、`getModuleRouter`；`src/backend/database/settings-repository.js` `ALL_MODULE_IDS`。
  - 轻量先例（主库建表 + `support-action` / `exclude`）：`src/main.js` `registerBankAccountHandlers`、`src/main-process/bank-accounts/`、`src/main-process/balance-check/README.md`。
  - IPC 登记：`src/main-process/archive-center/task-policy-registry.js`、`src/main-process/execution-descriptors/legacy-task-policies.js`。
  - 架构门禁：`architecture/boundaries.json`（`renderer-vcc-financial-op` 边界为先例）。
- 当前行为：没有 Amazon Inbounds 相关功能。
- 已知限制：VCC 的实现依赖存档中心、worker 与存储合同，数据量和复杂度远大于本模块；本模块不照搬。
- 事实依据：三份模板的结构——
  - 原始表（8 列）：`0`（序号）、`StoreName`、`Amazon SellerID`、`StatementNumber`、`ShipmentNumber`、`[PayableToMerchant (INR)]`、`ApprovedBy`、`Approved_On`（文本，如 `Sep  5 2026  5:32AM`）。
  - 关联表（13 列）：`File Name` + 原始表 7 个业务列（`Approved_On` 为日期）+ `Batch #`（文本）、`FX Rate`、`USD`（`=ROUND(F/J,2)`）、`Seller ID`（`=C`）、`Ref`（数值，如 `20260910`）。
  - 结果表（4 列）：`payment_id`（`Ref-Batch #`）、`shop/merchant/seller_id`、`amount`、`currency`（`USD`）。

## 3. 目标

### 3.1 已确认决策（用户，2026-12-08）

| 编号 | 决策 |
| --- | --- |
| D1 | 汇率标签显示 `INR/USD`（需求里的 IDR 是笔误）；USD = `ROUND(INR ÷ 汇率, 2)` |
| D2 | Ref = 点【确认】汇率那一刻的本机日期 `YYYYMMDD`，同一次运行整批相同 |
| D3 | 重新制单：沿用原 Batch #，只覆盖 FX Rate、USD、Ref |
| D4 | 数据管理里删除原始表文件：级联删除该文件制单生成的关联表行（结果表随之消失） |
| D5 | 按最新正式标签建功能分支 |

### 3.2 实现采用的规则（用户 2026-12-08 批准计划时一并确认）

| 编号 | 规则 |
| --- | --- |
| R1 | 「关联表」栏的列按关联表模板（13 列）；需求里写的“同结果表”按笔误处理 |
| R2 | 表头校验：原始表须与模板逐列全等（首列表头为 `0`）；只读第一个工作表；整行为空的行跳过。模板列之外有内容的数据行不当成空行，整份拒绝并指出行号（审查后追加，见 §11） |
| R3 | 原始表数据行：7 个业务列不得为空，金额须是数字，`Approved_On` 须能解析（`Mon D YYYY h:mmAM` 文本或 Excel 日期），否则阻断并指出文件与行号。金额为 0 或负数不拦截，照常换算。csv 须是 UTF-8 编码（带不带 BOM 均可）、引号成对，否则整份拒绝；金额最多 15 位有效数字；标识列是带数字格式的数值且显示值与数值不同时拒绝（实现与审查中追加，见 §10、§11） |
| R4 | “一致”的判定：7 个业务列全部相同（去首尾空格、金额按数值、时间按解析结果比较），不看首列序号和文件名。同一次导入里出现两行完全相同的数据也阻断 |
| R5 | 导入即入库，状态「待制单」；【开始运行】处理全部待制单文件，完成后为「已制单」。全部一致但都还没制单时只提示“已导入，请直接开始运行” |
| R6 | 下一个 Batch # = 关联表现有最大 Batch # + 1，库里没有数据时为 `000001`；超过 `999999` 阻断 |
| R7 | 重新制单时关联表里已不存在的行按新数据处理，分配新 Batch # |
| R8 | 【导出文件】只在本次打开软件后成功运行过才可用，再次导入新文件后置灰，直到下一次运行 |
| R9 | 关联表【导入】是整表替换（仅 `.xlsx`），按 Batch # 对比新增 / 修改 / 删除 / 不变并在确认页展示。除“所有字段不为空”外另校验：金额 / 汇率 / USD 是数字、`Approved_On` 是日期、Batch # 为 6 位数字且文件内不重复、Ref 为 8 位数字、USD 最多 2 位小数（实现中追加，见 §10）、金额 / 汇率 / USD 最多 15 位有效数字（审查后追加，见 §11）。USD 与 `ROUND(INR ÷ FX Rate, 2)` 不一致的行只提示条数，不阻断。行数上限与单个原始表分开：最多 999,999 行（Batch # 的容量）、200 MB |
| R10 | 关联表导出按模板带公式（`USD`、`Seller ID`）；某行存量值与公式结果不一致时该格写静态值 |
| R11 | 原始表的【另存为】与按日期区间【导出】都按原始表模板重新生成 `.xlsx`；日期区间按导入时间的本机日期，含首尾；多个文件的行顺序拼接 |
| R12 | 结果表、关联表每次取 500 行，滚到底续载；搜索在主进程按界面上显示的文本模糊匹配（不分大小写；结果表只看它显示的 4 列，含补零的金额与 `USD`）；导出始终全量 |
| R13 | 变更留痕（无界面）：重新制单、关联表导入、删除原始表时，被覆盖或删除的关联表行写快照到历史表 |
| R14 | 回导关联表时，每行的来源（原始行、原始文件、制单批次）跟着 7 个业务列走，不跟着 Batch # 走：改号、删行后重新排号的行仍挂在原来的原始行上；同一个 Batch # 下只更正了业务列的行保留来源；手工新增的行没有来源（实现中追加，见 §10）。来源只在唯一时自动沿用：业务列相同的行有多个候选时整份拒绝；之前从关联表删掉、原始表还在的行加回来时，按原始表的业务列或它离开关联表时的业务列认回原来的原始行（审查后追加，见 §11） |

### 3.3 范围

- 必做：主面板模块、主流程、数据管理三栏、三种导出、关联表回导、原始表查看 / 另存为 / 删除。
- 明确不做：接入存档中心；使用统计；“设置 → 模板文件”里维护本模块表头；`preview:*` 截图脚本；发版文档（发版时同步）。

## 4. 功能点

### 4.1 主面板

- 四个按钮：【导入文件】【开始运行】【导出文件】【数据管理】，加状态框；布局同 VCC财务OP校验。
- 验收标准：模块出现在功能收纳里（默认不启用），启用后可切换进入。

### 4.2 导入文件

- 输入：多选 `.csv` / `.xlsx`。
- 处理：逐个校验表头（R2）与数据行（R3）；与库内原始表按 R4 比对。
  - 全部是新数据：入库为「待制单」。
  - 新旧混合，或批内有重复行：报错阻断，不入库，明细列出各文件的一致 / 不一致行数。
  - 全部一致：已制单的弹“是否需要重新制单”；都还没制单的只提示。
- 验收标准：三种结果各自符合上面的行为；阻断时库内数据不变。

### 4.3 开始运行 / 重新制单

- 弹窗一个、两步：
  1. 「置入汇率」（重新制单时为「重新置入汇率」）：`INR/USD = [输入框]`，右下【完成】【取消】。
  2. 「请确认汇率」：展示汇率，右下【确认】【返回】；【返回】回到第一步并保留输入。
- 汇率：正数，最多 8 位小数。
- 处理（同一事务）：
  - 运行：待制单行按文件导入顺序、文件内行序逐行分配 Batch #（R6），写入关联表；文件状态改为「已制单」。
  - 重新制单：对应的关联表行沿用 Batch #，覆盖 FX Rate、USD、Ref（D3）；已不存在的行补新 Batch #（R7）。
- 输出：本次运行的行数、Batch # 起止、Ref；【导出文件】可用。
- 验收标准：USD 与模板公式结果一致；运行期间数据被改动时拒绝执行并提示重试。

### 4.4 导出文件

- 只导出最近一次运行（本次打开软件期间）写入的关联表行对应的结果表（4 列）。
- 验收标准：文件结构与结果表模板一致。

### 4.5 数据管理

- 左栏「结果表」「原始表」「关联表」；工具栏为胶囊搜索框；左下无按钮；右下【导入】【导出】【返回】。
- 结果表、关联表：全量、可滚动（R12）。
- 原始表：列为文件名、导入时间、处理状态、操作（【查看】【另存为】【删除】）；删除按 D4 级联，确认框写明一并删除的关联表行数。
- 【导入】（仅关联表栏可用）：R9；确认页右下【确认】【取消】。
- 【导出】：结果表 / 关联表直接另存全量；原始表先选日期区间（R11）。
- 验收标准：各栏的列与模板一致；回导确认后结果表同步变化。

## 5. 影响范围

- 前端：`index.html`、`src/renderer.js`、新增 `src/renderer-amazon-inbounds.js`、`src/styles-amazon-inbounds.css`、`src/preload.js`。
- 后端 / 主进程：新增 `src/backend/amazon-inbounds/`、`src/backend/database/amazon-inbounds-repository.js`、`src/main-process/amazon-inbounds/`；`src/main.js` 注册 IPC。
- 数据：主 SQLite 新增 6 张表（见 §7）。
- 配置与登记：`ALL_MODULE_IDS`、TaskPolicy 清单、`architecture/boundaries.json`。
- 对外接口影响：无。兼容性：纯新增，旧版本数据库多出的表不被旧版读取。

## 6. 技术决策

- 方案：走账户管理 / 余额校验的轻量先例——主库建表，读取类 IPC 登记为 `exclude`，写入与导出登记为 `support-action`；主进程同步处理（读取前限制 20 MB / 10 万行）。
- 为什么不用其他方案：VCC 的存档中心 + worker 方案面向单次几十万行的明细，本模块单个文件几十到几百行，照搬只增加登记面和维护成本。
- 金额：INR、汇率、USD 以十进制文本保存；USD 用整数运算精确求商后四舍五入（远离 0），不经浮点。
- 结果表不单独存：由关联表查询得到，回导关联表后自动同步。
- 可能风险：见 §7 资金口径。

## 7. 数据 / 状态 / 安全影响

- 数据结构（主 SQLite，`CREATE TABLE IF NOT EXISTS`，幂等）：
  - `amazon_inbounds_state`：单行修订号，任何写入加一；预检与提交之间据此判断数据是否变过（实现中追加）。
  - `amazon_inbounds_raw_files`：文件名、导入时间、行数、状态（`pending` / `linked`）。
  - `amazon_inbounds_raw_rows`：所属文件、行序、8 列原值、解析后的时间、指纹（唯一）。
  - `amazon_inbounds_runs`：类型（`run` / `remake`）、汇率、Ref、行数、Batch # 起止、时间。
  - `amazon_inbounds_link_rows`：关联表 13 列，Batch # 唯一；内部带来源行、来源文件、运行 id。
  - `amazon_inbounds_link_history`：R13 的快照。
- 状态流转：原始表文件 `pending` →（运行）→ `linked`；删除文件时连同其原始行、由它生成的关联表行一起删除。
- 权限 / 安全：不涉及凭据；活动日志只写文件数、行数、Batch # 起止，不写店铺、卖家 ID 与金额。
- 回滚策略：纯新增表与新增模块；回退旧版后这些表保留、不被读取。

### 资金口径（须人工复核）

- `payment_id = Ref-Batch #`。Batch # 取现有最大值 + 1：删掉末尾若干行后再运行，会复用被删掉的号码；同一天内 `payment_id` 可能与已导出的旧文件相同。
- 重新制单跨天时 Ref 改变，`payment_id` 随之改变；旧值只留在历史表里。
- 已知缺口（本次不拦截）：
  - 同一 `StatementNumber` 但金额等字段不同的新文件按 R4 算“不一致”，会正常导入并得到新的 Batch #。
  - 先用【导入】灌入历史关联表，之后再导入对应的历史原始表，会被当成新数据。
  - 两种情况都可能让同一笔在关联表里出现两次。

## 8. 待澄清问题

- 无阻塞项。上面“资金口径”各条待 Payment 同事使用后确认是否需要加拦截。

## 9. 实现记录（2026-12-08）

### 9.1 改动范围

职责划分、存储、口径与 IPC 登记的现行说明见 [README](../../../../src/main-process/amazon-inbounds/README.md)，这里只记本次改了哪些地方。

- 新增
  - 纯逻辑 `src/backend/amazon-inbounds/`：`definitions.js`、`values.js`、`table-reader.js`、`import-plan.js`、`link-import.js`。
  - 仓储 `src/backend/database/amazon-inbounds-repository.js`；迁移 `ensureAmazonInboundsSupport`（`src/backend/database/migrations.js`）。
  - 主进程 `src/main-process/amazon-inbounds/`：`service.js`、`workbook-writer.js`、`README.md`。
  - 渲染层 `src/renderer-amazon-inbounds.js`、`src/styles-amazon-inbounds.css`。
  - 验证 `scripts/smoke/amazon-inbounds.js`、`scripts/integration/amazon-inbounds-pipeline.js`、`scripts/renderer-lifecycle/fixtures/amazon-inbounds.js`、`tests/unit/backend/amazon-inbounds/`、`tests/unit/backend/database/amazon-inbounds-repository.test.js`、`tests/unit/main-process/amazon-inbounds-service.test.js`、`tests/unit/renderer-amazon-inbounds.test.js`。
- 修改
  - 接线：`index.html`（面板、样式、脚本）、`src/renderer.js`（`MODULES`、面板缓存、控制器装配、路由）、`src/preload.js`（`amazonInbounds` 命名空间 17 个方法）、`src/main.js`（服务单例、`registerAmazonInboundsHandlers`）、`src/backend/database.js`（迁移调用与 16 个门面方法）。
  - 登记：`settings-repository.js` 的 `ALL_MODULE_IDS`（不进默认启用）、`archive-center/task-policy-registry.js` 与 `execution-descriptors/legacy-task-policies.js`（exclude 10、support-action 7）、`architecture/boundaries.json`（新边界 `renderer-amazon-inbounds`）。
  - `src/renderer/dialogs/app-settings.js`：存档中心的模块筛选不列本模块（见 9.2 第 6 条）。
  - 随模块数变化的断言与桩：`scripts/smoke-test.js`、`scripts/verify-main-panel-alignment.js`、`scripts/renderer-lifecycle/fixtures/application-shell.js`，以及 `tests/unit/` 下 `architecture/release-renderer-policy`、`archive-center-ui-contract`、`backend/database/settings-repository`、`main-process/archive-task-policy-registry`、`main-process/execution-descriptor-archive-baseline`、`renderer-main-panel-alignment` 六个文件。
  - 文档：`AGENTS.md`「模块现行说明」、`src/renderer/README.md`。

### 9.2 与批准计划的出入

1. **多一张表 `amazon_inbounds_state`**（单行修订号）。计划里写的是“状态指纹”，实现改为修订号：任何写入加一，预检与提交之间据此整体拒绝，比拼接指纹更便宜也更不容易漏。
2. **R14（新增）**：回导关联表时来源跟 7 个业务列走，不跟 Batch # 走。原因见 §10.1。
3. **R9 比批准时更严的两处**：USD 超过 2 位小数整份拒绝（§10.1）；Batch # 接受不足 6 位的数字并补前导零（Excel 把这一列当数字保存时前导零会丢，不补零则同事在 Excel 里改过的文件一律导不回来）。
4. **文件读取**（审查后重写，见 §11）：xlsx 不再用 SheetJS 读，改用仓库的流式读取器 `src/backend/xlsx/rich-workbook.js`（`src/backend/xlsx/README.md` 要求新的生产消费者走该目录）——按实际单元格读，不看文件声明的使用范围；数值、日期取文件里的原文，不经浮点与本机时区；读取有预算。SheetJS 只用来按数字格式算显示文本。csv 在本模块内按 RFC 4180 严格解析（不改共享的 `readers.js`）：必须是 UTF-8，引号不成对或内容其实是工作簿的整份拒绝。
5. **【开始运行】常亮**：没有待制单文件时点击提示“没有待制单的原始表，请先导入文件”，不置灰（与 VCC 面板一致）。
6. **存档中心的模块筛选不列本模块**：本模块不接存档中心，列出来是一个永远为空的选项。
7. **【导出文件】取的是现值**：导出最近一次制单写入的关联表行在导出那一刻的内容；制单之后、导出之前如果回导过关联表，导出的是修改后的值。
8. 主面板用自己的 `amazon-inbounds-board` 类排四个按钮。**弹窗不沿用 VCC 的 `.vcc-fin-op-*`**：用户 2026-12-08 看过截图后要求参考资金对账数据处理的「链接表管理」重做，并指出文本溢出。现用通用弹窗骨架（`.modal-card` / `.dialog-header` / `.table-wrapper` / `.data-table` / `.dialog-actions`）：大圆角卡片、通栏底栏、正文与标题同为 28px 左右内边距；结论与明细分开，明细在圆角框内滚动；长文件名与长文本可换行；表头按模板列名显示，不转大写。数据管理的结构（左侧三栏、工具栏、表格、底栏）与按钮文案不变，【导入】按链接表管理做成主按钮。需求原文“前端页面同 VCC财务OP校验”的视觉部分以这次要求为准。同日用户再提三处版式调整，已照做：数据管理三栏左上角的栏目名与下方表格第一列的文字左对齐；原始表「处理状态」的表头与状态胶囊都在列内居中、中心对齐；原始表【导出】的日期区间弹窗去掉说明文字，只留开始日期与结束日期（区间仍按导入时间的本机日期、含首尾，口径不变）。
9. `architecture/boundaries.json` 没有补 `policyChanges`：`npm run check:architecture` 实跑通过，新建边界不属于放宽既有策略。

### 9.3 验证

- 单测（`node --test`）：`tests/unit/backend/amazon-inbounds/*.test.js`、`tests/unit/backend/database/amazon-inbounds-repository.test.js`、`tests/unit/main-process/amazon-inbounds-service.test.js` 共 65 条通过；`tests/unit/renderer-amazon-inbounds.test.js`（接线合同）6 条通过。
- smoke：`npm run smoke` 通过，其中 `[amazon-inbounds] 22/22`。
- 集成：`node scripts/integration/amazon-inbounds-pipeline.js` 9/9（真实 `AppDatabase`、重启、csv 与 xlsx 混合导入 → 制单 → 导出回读 → 新旧混合阻断 → 重新制单 → 回导关联表 → 删除原始表）。
- 生命周期：`node scripts/test-renderer-lifecycle.js` 全量 575/575，其中 `amazon-inbounds` 7 条（两步汇率弹窗的置换与返回、忙碌时离开被拒、迟到响应不覆盖新页面等）。
- 真实样例对照（本机，不入库）：两份样例 csv 共 21 行，汇率、起始 Batch # 与 Ref 取同事样例的值，生成的关联表 286 格、结果表 88 格与同事给的文件逐格一致（值、公式有无、数字格式）；把同事的关联表原样回导，结论为 21 行不变、USD 不一致 0 行。
- 界面实测（开发版真实主进程 + preload + 渲染层，临时数据目录，合成数据，系统对话框替换为固定路径）：浅色、深色各走一遍，无失败项；弹窗重做后重跑并逐张看过截图，另加一条 60 多个字符的文件名 + 14 行明细的导入失败用例，标题、结论与明细都在弹窗内换行或滚动。覆盖无待制单提示、表头不符、csv + xlsx 多选导入、两步汇率弹窗（非法汇率拦截、【返回】保留输入）、制单、导出文件、新旧混合阻断、重新制单、数据管理三栏、原始表查看 / 按日期导出 / 删除确认、关联表导出 → 修改 → 回导确认 → 结果表同步。
- 完整门禁 `npm run release-check`（2026-12-08，弹窗重做与三处版式调整之后的最终内容）：PASS。lint 通过；架构检查通过（解析 692/692 文件）；smoke 全部通过（含 `[amazon-inbounds] 22/22`）；单测 616 个文件 10171 条，通过 10167、失败 0、跳过 4；集成 98 个脚本全部通过（含 `amazon-inbounds-pipeline` 9/9、`renderer-lifecycle` 575/575），`rules/integration-test-policy.md`「七」随之回写。
- 版式实测：界面实测脚本量取栏目名与首列文字的左边缘、「处理状态」表头文字与状态胶囊的中心，浅色、深色下偏差均为 0px。
- 未做：Windows 打包版实机；Payment 同事用真实文件的人工验收；125% / 150% 缩放下的版式检查（backlog B207）。

## 10. 对账盲区审查（2026-12-08，`reconciliation-blindspot-pass`）

> 本节是审查当时的记录；之后按 Codex 审查做的修改见 §11，两处说法不同时以 §11 为准。

范围：原始表 → 关联表 → 结果表的金额、Batch #、来源、幂等与行数守恒。结论按风险排序。

### 10.1 已修复

- **[Important] 回导关联表改了 Batch # 后，同一笔可能被再编一个号**。原实现按 Batch # 认行：把某行的 Batch # 改掉（或删掉中间一行后把后面的号往前挪）再回导，旧号对应“删除”、新号对应“新增”，新增的行没有来源。之后对同一份原始表重新制单时，这些原始行在关联表里找不到自己的行，按 R7 当新数据分配 Batch #——同一笔在关联表和结果表里出现两次；删除原始表时也带不走它。删行后重排号更糟：来源整体错位一行，重新制单会把 A 的汇率结果写到 B 的行上。
  - 修复：R14，来源按 7 个业务列认（`src/backend/amazon-inbounds/link-import.js` `resolveLineage`）；仓储在同一事务里先清掉被修改行的来源再写回，避免来源互换时撞唯一索引。
  - 证据：`tests/unit/backend/amazon-inbounds/import-plan.test.js`（4 条来源用例）、`tests/unit/backend/database/amazon-inbounds-repository.test.js`（来源互换、新增行接手被删行的来源）、`tests/unit/main-process/amazon-inbounds-service.test.js`（改号后重新制单不多出一行、删除原始表带得走）。
- **[Important] 回导的 USD 带一长串小数会原样进结果表的 `amount`**。同事在 Excel 里把 `ROUND` 去掉或手填时会出现。修复：USD 超过 2 位小数整份拒绝并指出行号（`table-reader.js` `parseLinkFile`）。
- **[Minor] 不是 UTF-8 的 csv（如 Excel 另存的 GBK）里的中文会读成替换符并原样入库**。金额不受影响，但店铺名等文字无法还原，且之后与正确编码的同一份文件比对会被判为“不一致”。修复：csv 按严格 UTF-8 解码，解不出来整份拒绝并提示另存为 UTF-8 的 csv 或 xlsx；文件里本来就写着替换符的行也拒绝并指出行与列（`table-reader.js`）。样例 csv 全是 ASCII，不受影响。

### 10.2 已覆盖（有测试或实测证据）

- 金额格里的 Excel 错误值、没有缓存结果的公式、文本公式、千分位写法、科学计数法、只有金额的合计行：都被拦下并指出文件与行号，不会按 0 或截断值入库。
- 1904 日期系统的工作簿拒绝导入（日期会差 1462 天）。
- 预检与提交之间数据变过：整体拒绝（`state-changed`），不做部分写入；令牌用后即废，重复点击不会写两次。
- 导入的幂等：行指纹唯一，同一份文件重复导入不入库；一次导入里只要有一个文件不合格整批不入库。
- 行数守恒：制单行数 = 待制单原始行数；导出行数 = 本批关联表行数（集成用例核对行数与金额合计）；回导确认页的“新增 + 修改 + 不变 = 文件行数”“删除 + 修改 + 不变 = 库内行数”。
- 留痕：重新制单、回导、删除原始表时被覆盖或删除的关联表行都写历史表。
- 日志不含店铺、卖家 ID 与金额；旧版本读到未知模块 id 时回默认设置。

### 10.3 ⚠️ 资金红线，请人工复核

以下都按已批准的规则实现，没有擅自改动；是否加拦截请业务决定。

1. **Batch # 复用（R6）**：下一个号取关联表现有最大值 + 1。删掉末尾的行（删除原始表或回导删行）之后再制单，会用到被删掉的号码；同一天内 `payment_id` 可能与已经导出、已经发出去的旧文件相同。便宜的拦截办法：下一个号改为取关联表、制单记录、历史表三者里的最大值 + 1（号码只增不回头）。
2. **重新制单跨天**：Ref 变成当天日期，`payment_id` 随之改变，旧值只在历史表里，界面查不到。
3. **重复入账的两个入口（已知缺口，本次不拦截）**：同一 `StatementNumber` 但其他字段不同的新文件会正常导入并得到新的 Batch #；先回导灌入历史关联表、之后再导入对应的历史原始表，会被当成新数据再编一次号。同事现有的编号已在 0418xx 一带，首次使用很可能就是先灌历史关联表，这条值得在上线前讲清楚。
4. **R14 认不出的情形**：回导时同时改了 Batch # 和业务列的行按手工新增处理（没有来源），之后重新制单会给对应的原始行再编号。业务列相同的行有多个来源候选时不猜，整份拒绝（§11）。
5. **半分边界**：本工具用十进制精确计算 `ROUND(INR ÷ 汇率, 2)`；Excel 用浮点，在恰好半分的极少数情况下可能差一分。回导时这类行只计入“USD 不一致”的条数，以文件里的值为准。
6. **重新制单的 USD 按关联表行当前的 INR 重算**，不是原始表的 INR：回导时改过金额的行，重新制单后保持改后的金额。

### 10.4 低风险备注

- 样例里的 Seller ID、StatementNumber、ShipmentNumber 是字母数字混合，不会被 Excel 当数字改写；纯数字且超过 15 位的标识经 Excel 往返会丢精度，回导时表现为“修改”。
- 金额、汇率、USD 超过 15 位有效数字的不收（导入、制单、导出三处都拦），不会再出现“经 Excel 往返后变了”的情况。
- 标识列的前导零：csv 里的 `000123` 是文本，原样保存；把这份 csv 用 Excel 打开再另存，Excel 会把它变成数值 123，此后与原 csv 是两条不同的数据（7 个业务列不一致）。带“000000”这类数字格式的数值单元格会被拒绝并提示改成文本；常规格式下已经丢掉的零无从知道，按 123 读入。
- Ref 只校验是 8 位数字，不校验是否为真实日期；回导至少要有一行数据。

### 10.5 需要真实数据或人工确认的口径

- 用一批真实原始表走完导入 → 制单 → 导出，并与手工结果核对（backlog B207）。
- 10.3 各条是否需要拦截（backlog B206）。

## 11. Codex 审查记录（2026-12-08，`codex review --base v3.2.25`）

用户要求审到没有 P2 及以上的意见，最多五轮。每条意见都对照代码核实后处理；“只有手工构造的文件能触发”一栏是处理人的判断。

### 11.1 第 1 轮：6 条 P1、6 条 P2、3 条 P3，全部成立，全部已改

| 级别 | 意见 | 处理 | 只有手工构造的文件能触发 |
|---|---|---|---|
| P1 | 从关联表删掉的行原样导回去之后没有来源，重新制单会给同一笔再编一个 Batch # | 留痕表加 `raw_row_id` 列；回导时把“已制单、关联表里已没有对应行”的原始行按原始表业务列或离开时的快照一对一认回（R14） | 否：删行后反悔是正常操作 |
| P1 | 原始表另存为把带秒的 `Approved_On` 抹成整分钟，再导入被当成新数据重复制单 | 日期单元格存下来的文本在秒不为 0 时带秒；另存为写出前核对文本读回是否等于存下来的时间，不等就按时间重写 | 否：xlsx 的日期单元格带秒即可 |
| P1 | 工作表声明的使用范围比实际小时，范围外的付款行被静默丢掉 | 改用流式读取器按实际单元格读 | 是：Excel 自己写的文件范围是准的，第三方工具导出的才可能不准 |
| P1 | 回导时改号的行有多个业务列相同的候选，按行序认领来源 | 只在一对一时沿用，否则整份拒绝并列出相关 Batch # | 是：需要两行 7 个业务列完全相同且都有来源，只有回导时把它们改成一样才会出现 |
| P1 | ISO 日期单元格（`t="d"`）经本机时区换算后偏移 | 按原文的年月日时分秒取，不经 `Date` | 是：Excel 不写这种单元格，部分第三方库会写 |
| P1 | 卖家标识是数值 123、数字格式 `000000` 时，显示的前导零被静默去掉 | 显示值与数值不同时拒绝并提示改成文本 | 否：在 Excel 里给标识列设自定义格式即可 |
| P2 | 金额超过 15 位有效数字时写成 Excel 数值会变 | 读取、汇率、制单出的 USD 都限 15 位有效数字；写出前逐格核对，写不准就报错不出文件 | 是：金额要到百万亿量级 |
| P2 | 整个工作簿先解压解析再检查上限，且解析了所有工作表 | 流式读取器只读第一个工作表，单元格总量、单行大小、共享字符串都有预算 | 是 |
| P2 | 把 xlsx 改名成 csv 能绕过日期校验 | csv 先看文件头，是工作簿就拒绝；csv 自行严格解析，不再交给会识别工作簿的读取函数 | 是 |
| P2 | 整行贴到模板列右边时被当成空行跳过 | 模板列之外有内容的行报错（R2） | 否：粘贴错位即可 |
| P2 | 关联表累计行数超过单个原始表上限后无法整表回导 | 回导上限单独定为 999,999 行 / 200 MB | 否：台账超过 10 万行后必现 |
| P2 | 结果表查询搜不到界面上显示的 `USD` 和补零的金额 | 查询改为在服务层按显示文本匹配（R12） | 否 |
| P3 | 本批关联表行全部删掉后【导出文件】仍然可点 | 按本批现存行数判断 | 否 |
| P3 | 导出关联表时以 0 开头的 Ref 丢前导零 | 以 0 开头的 Ref 写成文本 | 是：Ref 是日期，正常不以 0 开头 |
| P3 | 回导“没有变化”时不提示 USD 不一致的行数 | 提示里带上 | 否 |

顺带改掉的两处：写出器的报错原先带金额与 StatementNumber，会进活动日志，改为只带位置；读文件失败的明细原先带本机完整路径，改为只带文件名。

第 1 轮修改后的实测：10 万行的关联表导出约 7 MB，回导读取约 1 秒；本机真实样例（两份 csv、一份原始表 xlsx、一份关联表 xlsx）新旧读取器逐行结果一致。关联表导出用 ExcelJS 整表在内存里生成，4 万到 10 万行时进程占用约 1 GB，行数再大之前需要换成流式写出（backlog B207）。
