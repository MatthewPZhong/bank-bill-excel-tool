# Spec — v3.2.32 Amazon Inbounds单：Batch # 每日重置、Ref / payment_id 新取数、数据管理按日期查看与导出

> status: apply（已实现，未提交；实现记录见 §9，对账专项审查见 §10，验证见 §11）
> owner: pzhong1212
> created: 2026-12-17
> updated: 2026-12-17
> 目标版本：v3.2.32（暂定，发版时按 weekly-release 调整）
> 适用分支：`feat/amazon-inbounds-daily-batch`
> 分支基线：正式标签 `v3.2.31`（`907df0e6`）
> 依据：2026-12-17 用户需求原文、对话中确认的四项决定；在 [v3.2.26 spec](../../../v3.2.26/feat/amazon-inbounds-management/spec.md) 的基础上修改
> 格式来源：`changes/v3.2.26/feat/amazon-inbounds-management/spec.md`（同模块上一版 spec）

## 1. 背景

- 为什么要做：Payment 同事要求 Batch # 每天从头编号，Ref 与 payment_id 换成新的取数方式；数据管理里按天查看、按天导出。
- 当前问题（v3.2.31）：Batch # 是 6 位全局流水；Ref 是 8 位制单日期，`payment_id = Ref-Batch #`；数据管理三栏显示全量，结果表、关联表【导出】导全量，原始表【导出】另弹日期区间。

需求原文（用户，2026-12-17）：

> Inbound单功能模块：
> 1、Batch改为每日重置。
> 2、取数逻辑变更：Ref=YYYYMMDD+四位数Batch+“-”+制单File的File Name后六位数；payment_id=YYYYMMDD+“-”+四位数Batch；
> 3、结果表、原始表、关联表页面新增日期选择框。日期选择默认值为运行设备当时的系统日期。日期选择框需有清空按钮，空值时显示全量数据。
> 4、【导出】按钮触发时，导出数据为页面选择的日期的数据。

## 2. 代码现状（基线 `v3.2.31`，必须有出处）

- 取值：`src/backend/amazon-inbounds/values.js:348` `refFromDate`（Ref = 本机日期 `YYYYMMDD`）、`:352` `normalizeRef`（8 位数字）、`:357` `buildPaymentId(ref, batchNo)`；`definitions.js` `BATCH_NUMBER_DIGITS = 6`、`BATCH_NUMBER_MAX = 999999`，`LINK_MAX_DATA_ROWS` 跟 Batch 容量挂钩。
- 存储：`src/backend/database/migrations.js:3766` `amazon_inbounds_link_rows`——`batch_no` 全表 `UNIQUE` 且 `CHECK` 为 6 位数字，`ref` `CHECK` 为 8 位数字；没有单独的制单日期列。
- 仓储：`amazon-inbounds-repository.js:129` `getMaxBatchNumber(db)` 取全表最大号；`:331` `listRawFiles({ query })`、`:355` / `:365` 按导入日期区间汇总 / 取行。
- 服务：`service.js:339` `preflightRun`、`:396` `run` 按全表最大号续编、整批 Ref 相同，重新制单覆盖 FX Rate、USD、Ref；`:689` `dataExportPlan({ section, startDate, endDate })`；`:753` `prepareLinkImport({ filePath })` 整表替换。
- 回导：`table-reader.js:658` `parseLinkFile` 要求 Batch # 6 位、Ref 8 位数字，按 Batch # 查重；`link-import.js:200` `diffLinkRows` 按 Batch # 比对。
- 界面：`src/renderer-amazon-inbounds.js:478` `chooseDateRange`（原始表【导出】的日期区间弹窗）；三栏只有查询框。

## 3. 目标

### 3.1 已确认决策（用户，2026-12-17）

| 编号 | 决策 |
| --- | --- |
| D1 | **重新制单沿用原日期和号**：已在关联表里的行保留原制单日期与 Batch #，只覆盖 FX Rate、USD；Ref 和 payment_id 都不变。关联表里已不存在的行按今天的序号新编 |
| D2 | **回导范围跟随页面日期**：选了日期时只比对、替换这一天的行，文件里每行都须属于这一天，否则整份拒绝；日期清空时整表替换 |
| D3 | **文件名后 6 位须为数字**：去掉扩展名后取最后 6 个字符，必须是 6 位数字（`PS-123456.csv` → `123456`）。不符合的原始表在导入时拒绝；升级前已导入但未制单的，在【开始运行】预检时拦下 |
| D4 | **已有数据保留原样并兼容**：旧行的 6 位 Batch #、8 位 Ref、payment_id 不变，按 Ref 里的日期归日；升级后新制单用新规则；回导时新旧两种写法都认 |

### 3.2 默认口径（随计划批准，未单独确认）

| 编号 | 规则 |
| --- | --- |
| R1 | “YYYYMMDD”与“每日”都指**制单日期**：点【确认】汇率那一刻的本机日期（与原 Ref 的取法相同） |
| R2 | Batch # 为 4 位数字文本，每个制单日期从 `0001` 起，下一个 = 这一天现有最大的 4 位号 + 1；当天超过 `9999` 时拒绝制单。同一天删掉末尾的行后再制单仍会复用号码（沿用 v3.2.26 已登记的口径，backlog B223） |
| R3 | `Ref = 制单日期 + Batch # + "-" + 文件名后 6 位`；`payment_id = 制单日期-Batch #`。旧行的制单日期取 8 位 Ref，同一个公式，结果与升级前相同 |
| R4 | 结果表、关联表按制单日期筛选；原始表按导入时间的本机日期筛选。日期与查询词同时生效（取交集）。三栏各记各的日期，打开数据管理时都默认本机当天 |
| R5 | 数据管理【导出】导出当前栏所选日期的数据；日期清空时导出全量；查询词不影响导出。默认文件名带日期（`<表名>_YYYYMMDD.xlsx`），全量时为 `<表名>_全量_<今天>.xlsx`。原始表不再弹日期区间 |
| R6 | 回导时 Ref 认两种写法：新写法 `YYYYMMDD`（真实日期）+ 4 位数字（须等于 Batch # 列）+ `-` + 6 位数字；旧写法 8 位数字，Batch # 补足 6 位。Batch # 的补零位数跟着 Ref 的写法走。Ref 的后 6 位不要求等于 File Name 的后 6 位（允许手工更正）。文件内按（制单日期, Batch #）查重 |
| R7 | 主面板【导出文件】（最近一次制单）不变；默认文件名改为 `…_<制单日期>_<起>-<止>.xlsx` |
| R8 | 制单记录 `amazon_inbounds_runs` 不改结构：`ref` 列存制单日期，`batch_from` / `batch_to` 存 payment_id 写法；只在本次会话的最近一次制单里使用，不涉及旧记录 |
| R9 | 活动日志写 payment_id 起止，仍不写店铺、卖家 ID 与金额 |

### 3.3 对 v3.2.26 spec 的变更

| v3.2.26 条目 | 原口径 | 本版 |
| --- | --- | --- |
| D2 | Ref = 制单日期 `YYYYMMDD`，整批相同 | R3：每行不同，带 Batch # 与文件名后 6 位 |
| D3 | 重新制单覆盖 FX Rate、USD、Ref | D1：只覆盖 FX Rate、USD，Ref 与 payment_id 不变 |
| R6 | 全局最大 Batch # + 1，`000001` 起，`999999` 封顶 | R2：每天从 `0001` 起，`9999` 封顶 |
| R9 | 整表替换；Batch # 6 位、Ref 8 位；按 Batch # 对比；行数上限为 Batch # 的容量 999,999 | D2、R6：范围跟随日期；新旧两种写法；按（制单日期, Batch #）对比；行数上限仍为 999,999，不再与 Batch # 容量挂钩 |
| R11 | 原始表按日期区间导出 | R4、R5：按单个导入日期，清空为全量 |
| R12 | 导出始终全量 | R5：导出所选日期的数据 |
| §7 资金口径 | 跨天重新制单时 Ref 与 payment_id 改变 | 不再改变（D1） |

### 3.4 范围

- 必做：上面的 D1–D4、R1–R9；旧库升级（备份 + 重建关联表）；单测、集成、smoke、界面生命周期验证。
- 明确不做：Batch # 只增不回头（B223 推荐项）；主面板【导出文件】的行为；原始表数据结构。

## 4. 功能点

### 4.1 制单 / 重新制单
- 预检：先核对待制单文件（重新制单只看需要新编号的行）的文件名后 6 位，不合规时列出文件名，提示在数据管理删除后改名重新导入（`ref-file-name`），不进入汇率弹窗。然后给出制单日期与将分配的 Batch # 起止。
- 制单：按文件导入顺序、文件内行序接着当天的最大号编号；超过 9999 拒绝。确认汇率时带上预检的制单日期，要编新号而日期已变（过了零点）时拒绝，提示重新开始运行（§9.2 第 2 条）。
- 重新制单：D1。
- 验收：两天各制单一次，两天都从 `0001` 起；跨天重新制单不改日期、号码与 Ref，新编行用当天序号且不撞号。

### 4.2 导入原始表
- 文件名后 6 位不合规时，在读内容之前整份拒绝，所选文件整批不入库。

### 4.3 数据管理
- 三栏工具栏在查询框左侧加日期框（`<input type="date">`）与【清空】按钮；默认本机当天；改日期或清空后重新加载，续页、空表提示、计数都带日期；忙时禁用。
- 【导出】：R5。
- 关联表【导入】：带上当前日期；选了日期时，新增或改了业务列的行与其他日期现有的行业务内容相同则整份拒绝（§9.2 第 1 条）；确认页写明替换范围（“用「<文件名>」替换 2026-12-17 的关联表（其他日期不变）”或“用「<文件名>」替换整张关联表（全部日期）”）。
- 验收：按日期 / 清空查看三栏；按日期 / 清空导出三栏；按日期回导时其他日期不动，文件里有别的日期的行整份拒绝。

### 4.4 升级
- 关联表增加 `batch_date`，唯一键改为（制单日期, Batch #）；旧行 `batch_date = ref`，id 与自增序号保留。
- 验收：旧结构的库升级后行数、id、各列不变，序号不回退；再次启动不重复迁移、不再备份。

## 5. 影响范围

- 前端：`src/renderer-amazon-inbounds.js`、`src/styles-amazon-inbounds.css`、`src/preload.js`（`prepareLinkImport(payload)`）。
- 主进程：`src/main.js`（`data:export` 只透传 `{ section, date }`，`data:link-import:prepare` 把 `date` 传给服务）、`src/main-process/amazon-inbounds/service.js`、`workbook-writer.js`。
- 后端：`src/backend/amazon-inbounds/{definitions,values,table-reader,link-import}.js`、`src/backend/database/{migrations,amazon-inbounds-repository}.js`、`src/backend/database.js`。
- 数据：主 SQLite `amazon_inbounds_link_rows` 重建（见 §6）。
- 对外接口：IPC channel 不增减；`data:export` 的入参由 `{ section, startDate, endDate }` 改为 `{ section, date }`，`data:link-import:prepare` 新增入参 `{ date }`。
- 兼容：旧行原样保留（D4）；旧版本打开升级后的库时，关联表多出 `batch_date` 列（`NOT NULL`），旧版制单、回导写关联表时不带这一列会被拒绝——回退旧版不在支持范围内（与其他重建式迁移相同）。

## 6. 技术决策

- **迁移**：SQLite 改不了约束，照 `ensureAccountMappingBillCurrencySupport` 的做法重建：`hasColumn(batch_date)` 已有则跳过；有数据时事务外先备份（`pre-amazon-inbounds-daily-batch`，失败则不迁移、下次启动重试）；一个事务里建中间表 → 复制（`batch_date = ref`，id 原样）→ 核对行数 → 删旧表 → 改名 → 保留 `sqlite_sequence` 原值（删掉的行的 id 不复用，历史表快照里记着 id）；末尾重建 3 个索引。失败时回滚，旧表不变，写 migration 日志。
- **新表约束**：`batch_date` 8 位数字；`batch_no` 4 或 6 位数字；`ref <> ''`（写法由服务层与读取端校验）；`UNIQUE(batch_date, batch_no)`。
- **查当天最大号只看 4 位号**：同一天的旧号 `000999` 按文本比较比 `0002` 大，不能参与。
- **回导按日期限定**：`current` 只取这一天的行，删除只作用于这一天；来源认定的候选（已脱离的原始行、留过痕的写法）仍取全库，与整表替换相同。
- 不用的方案：另存 Batch 计数器（需求没有要求号码只增不回头，B223 已登记）；把 payment_id 存成列（由制单日期与 Batch # 派生，不另存，避免两处不一致）。

## 7. 数据 / 状态 / 安全影响

- 数据结构：见 §6。制单记录不改结构（R8）。
- 状态流转：不变。
- 权限 / 安全：不涉及凭据；日志口径见 R9。
- 回滚：升级前有备份（`{userData}/backups/tool-data-bak-pre-amazon-inbounds-daily-batch-<时间>.sqlite`）；代码回退需同时用备份恢复关联表。

### 资金口径（须人工复核）

- **payment_id 唯一性**：由（制单日期, Batch #）唯一键保证，新旧写法同一天并存时（`20261217-000001` 与 `20261217-0001`）是两行、两个 payment_id。
- **同一天复用号码**：删掉当天末尾的行（删除原始表或回导删行）后再制单，会复用被删掉的号码，payment_id 可能与已发出的旧文件相同（B223 第 1 条，范围从“同一天内”不变）。
- **跨天重新制单**：不再改变 Ref 与 payment_id（B223 第 2 条的风险消除）。
- **Ref 的后 6 位**来自文件名，导入时只校验是 6 位数字，不校验与单号的对应关系；回导时允许手工改成与 File Name 不同的值。

## 8. 待澄清问题

- 无阻塞项。

## 9. 实现记录（2026-12-17）

### 9.1 改动范围

- 取值与定义：`definitions.js`（Batch # 4 位、`9999` 封顶，旧数据 6 位，`REF_FILE_SUFFIX_DIGITS`，`LINK_MAX_DATA_ROWS` 显式 999,999）；`values.js`（`batchDateFromDate`、`compactDateFromIso`、`fileNameRefSuffix`、`buildRef`、`parseLinkRef`、`batchDigitsFor`，`buildPaymentId(batchDate, batchNo)`；删除 `refFromDate`、`normalizeRef`）。
- 存储：`migrations.js` `rebuildAmazonInboundsLinkRows`；`database.js` 迁移日志与三个门面方法；`amazon-inbounds-repository.js` 按日期取数、计数、当天最大号、待制单文件列表。
- 服务与写出：`service.js`（每日编号、文件名预检、重新制单沿用 Ref、按日期列表 / 导出 / 回导）；`workbook-writer.js`（payment_id 与 Ref 单元格）。
- 读取与比对：`table-reader.js`（原始表文件名、关联表 Ref 两种写法）；`link-import.js`（按（制单日期, Batch #）比对，`crossDateDuplicates`）。
- 界面与 IPC：`renderer-amazon-inbounds.js`、`styles-amazon-inbounds.css`、`preload.js`、`main.js`。
- 文档：模块 README、本 spec、backlog B318（B223 补记后续）。
- 测试：`tests/unit/backend/amazon-inbounds/{values,import-plan,table-reader}.test.js`、`tests/unit/backend/database/amazon-inbounds-repository.test.js`、`tests/unit/main-process/amazon-inbounds-service.test.js`、`tests/unit/renderer-amazon-inbounds.test.js`、`scripts/smoke/amazon-inbounds.js`、`scripts/integration/amazon-inbounds-pipeline.js`、`scripts/renderer-lifecycle/fixtures/amazon-inbounds.js`。

### 9.2 与批准计划的出入

1. **按日期回导拦下跨日期重复**（对账审查追加，§10 第 1 条）：新增或改了 7 个业务列的行与其他日期现有的行业务内容相同时整份拒绝（`cross-date-duplicate`），提示跨日期挪行要清空日期整表回导。
2. **过了零点再确认汇率时拒绝**（对账审查追加，§10 第 2 条）：`run` 新增入参 `expectedBatchDate`（预检时的制单日期），要编新号而日期已变时返回 `date-changed`；不带时不核对。重新制单全部沿用原号时不核对。
3. **回导关联表的活动日志记下替换范围**（`范围：2026-12-17` / `范围：全部日期`），预检令牌带上范围。
4. Ref 认不出时 Batch # 的报错写成“须为 4 位数字（v3.2.32 之前制单的为 6 位）”，与此时按宽口径（最多 6 位）校验一致。
5. 未改：同一个制单日期里新旧号混排时按文本排序（`0001, 0002, 000200, 0003`）。只在升级当天新旧行同一个日期时出现，只影响显示顺序；要改须按号码长度排序，用不上（制单日期, Batch #）唯一索引，最多约 100 万行的关联表每次翻页都要全表排序。

6. Codex 审查三轮后追加的拦截与提示（1900 年前与非字符串日期、跨日期按更正前写法查重、迁移未完成拒绝读写、导入与导出的行数上限、日期框填一半、旧文件名重新制单的提示）见 §12。

### 9.3 验证

见 §11。

## 10. 对账盲区审查（2026-12-17，`reconciliation-blindspot-pass`）

数据流：原始表文件（文件名 → Ref 后 6 位）→ 原始行 → 制单（制单日期、当天 Batch #、Ref、USD）→ 关联表行（唯一键（制单日期, Batch #））→ 结果表 payment_id；回导关联表按（制单日期, Batch #）比对、按 7 个业务列认来源；升级迁移按 Ref 回填制单日期。

### [Important] 1. 按日期回导把一行挪到另一天会让同一笔出现两次 —— 已修
- 场景：选 9/11 回导时把 9/10 的一行抄进来（改成 9/11 的号）。替换范围只有 9/11，9/10 那一行不会被删；新行认不到来源（它的原始行还挂在 9/10 那一行上），被当成手工新增。之后再按 9/10 删掉原行、重新导入原始表，会给这一笔再编一个号。
- 证据：服务单测子 Agent 复现；整表回导做同样的挪动时来源会跟过去（删除与新增在同一次比对里）。
- 处置：已修（§9.2 第 1 条），回归用例 `按日期回导不能把一行挪到另一天…`（去掉拦截后该用例失败），集成脚本同步断言。整表回导“保留原行再加一份副本”照收为手工行是 v3.2.26 起的既有行为，登记在 B318 第 4 条。

### [Important] 2. 预检之后过了零点再确认，号码与弹窗里确认的不同 —— 已修
- 场景：23:59 预检显示“制单日期 D，Batch # 0005 - 0008”，00:01 确认，实际按 D+1 从 0001 编。
- 证据：v3.2.31 的号码是全局流水，跨零点不变；每日重置后预览与实际可能不同。
- 处置：已修（§9.2 第 2 条），单测 `预检之后过了零点再确认汇率…`。

### [Important] 3. 升级当天同一个制单日期新旧号并存 —— ⚠️ 资金红线，请人工复核
- 事实：旧行 payment_id `20261217-000001`，新行 `20261217-0001`；库内（制单日期, Batch #）唯一，字符串不重复。
- 未知：下游系统是否把号码按数值解析（去前导零）。若是，两者会撞成同一个 payment_id。
- 最便宜验证：问 Payment 同事下游对 payment_id 是否按文本整体比对。登记 B318 第 2 条。

### [Important] 4. 同一天删掉末尾的行后再制单复用号码 —— ⚠️ 资金红线，请人工复核（沿用已接受口径）
- 事实：当天最大号 + 1，不另存计数器（R2）。v3.2.26 已登记并接受（B223 第 1 条），本版范围变为“同一天内”。登记 B318 第 1 条。

### [Minor] 5. Ref 后 6 位来自文件名
- 事实：只校验是 6 位数字（D3）；回导允许与 File Name 不一致（R6）。同名后缀的两个文件，Ref 靠日期与 Batch # 仍唯一。登记 B318 第 3 条。

### 已覆盖（有测试）
- 唯一键：同一天同号拒绝、不同日期同号允许、旧 6 位号与新 4 位号并存（仓储单测）；当天最大号只看 4 位号。
- 迁移：备份、行数核对、id 与自增序号保留、失败回滚与重试、空表不备份、二次启动跳过（仓储单测、集成脚本）。
- 跨天重新制单：payment_id、Ref 不变，新编行用当天序号且不撞号（服务单测、集成脚本）。
- 按日期回导：其他日期不动、文件里有别的日期整份拒绝、日期清空整表替换（服务单测、集成脚本、界面生命周期、真实应用实测）。
- 守恒：制单导出的结果表与关联表逐行一致、金额合计相等（集成脚本）；日志不含店铺、卖家 ID 与金额，含 payment_id 起止与回导范围。

### 结论
1. 资金红线人工复核：第 3、4 条（B318）。
2. 建议新增的自动化测试：已随修复补齐。
3. 须真实数据或人工确认：下游对 payment_id 的比对方式；真实原始表的文件名是否都以 6 位数字结尾。
4. 已被 spec 明确为有意设计：Ref 后 6 位不与 File Name 核对（R6）；同一天复用号码（R2）。

## 11. 验证（2026-12-17，本机 macOS；Codex 三轮审查修复后复跑）

| 命令 / 方式 | 结果 |
| --- | --- |
| `npm run lint` | PASS |
| `node --test tests/unit/backend/amazon-inbounds/values.test.js` | 25/25 PASS |
| `node --test tests/unit/backend/amazon-inbounds/import-plan.test.js` | 24/24 PASS |
| `node --test tests/unit/backend/amazon-inbounds/table-reader.test.js` | 40/40 PASS |
| `node --test tests/unit/backend/database/amazon-inbounds-repository.test.js` | 26/26 PASS（含迁移成功、备份失败、空表、复制失败回滚、建索引失败回滚、迁移未完成时拒绝读写） |
| `node --test tests/unit/main-process/amazon-inbounds-service.test.js` | 46/46 PASS |
| `node --test tests/unit/renderer-amazon-inbounds.test.js` | 6/6 PASS |
| 全量单测 `UNIT_TEST_SHARD=i/4 npm run test:unit`（i = 1–4） | PASS：11,157 项，0 失败，3 项按平台跳过（2,588 + 3,080 + 2,561 + 2,928；Codex 第 3 轮修复之后的最终代码） |
| `node scripts/integration/amazon-inbounds-pipeline.js` | 13/13 PASS（含旧结构库升级、按日期回导、跨日期抄行拒绝） |
| `npm run smoke` | PASS（amazon-inbounds 27/27） |
| `node scripts/test-renderer-lifecycle.js amazon-inbounds application-shell` | 20/20 PASS |
| 真实应用实测（开发版、临时数据目录、合成数据，浅色 / 深色各一遍） | 三栏默认当天、清空为全量、改选日期、按日期导出（默认文件名 `Amazon Inbounds单结果表_<日期>.xlsx`）、按日期回导的确认页（“替换 <日期> 的关联表（其他日期不变）”）均符合预期，渲染端无报错；截图逐张核对 |

- 回归用例的有效性：服务单测的跨日期抄行用例在去掉 `crossDateDuplicates` 后失败；子 Agent 对“当天最大号”“按日期取行”“按日期计数”三处分别去掉日期做过变异检查，对应用例失败；比对模块把 `rowKey` 改回只看 Batch # 时新用例失败。
- 审查修复的回归同样做过变异检查：跨日期查重不带 `formerWritings`、改日期时不带上查询词，对应用例均失败。
- 真实应用实测是在 Codex 审查之前做的；之后界面上的改动（日期框限 1900–9999 年、填一半时拦下导出与导入、【清空】清掉控件）由界面生命周期用例在 Electron 里覆盖，没有再截图实测。
- 未执行：`npm run test:integration` 全量与 `npm run release-check`（合入 release 时执行；集成脚本用例数由 11 变为 13，届时会回写 `rules/integration-test-policy.md`「七」）；Windows 实机。

## 12. Codex 审查（`codex review --uncommitted`，目标：无 P1，最多 3 轮）

| 轮次 | P1 | P2 | P3 | 处置 |
| --- | --- | --- | --- | --- |
| 1 | 2 | 5 | 2 | P1 全修；P2 修 4 条、1 条登记 B319；P3 全修 |
| 2 | 0 | 3 | 1 | 达到停止条件；P2 修 2 条、1 条登记 B320（README 写明）；P3 修 |
| 3 | 0 | 2 | 1 | 轮数用满；P2、P3 全修（修复未再送审，由本地测试验证） |

### 第 1 轮

- **P1 · 1900 年之前的日期被当成“没选日期”**：日期框能填 `0201-09-10`，日历校验通过但转不成制单日期，列表、导出取了全量，回导按整表替换会删掉其他日期的行。改为按无效日期拒绝（`readDateFilter`），日期框限 1900–9999 年。回归：列表、导出、回导三个入口的 `0201-09-10`、`1899-12-31`。
- **P1 · 跨日期查重只比其他日期的现值**：更正过金额、删掉、同一天号被复用、第二天重新制单之后，按日期导回较早导出的文件，更正前的写法认不出，按号码把它挂到这一天别的行的来源上，同一笔出现两次。`crossDateDuplicates` 改为也按其他日期那一行的原始行留过痕的每一份写法比（与 `diffLinkRows` 同一份 `formerWritings`）。回归：`按日期回导较早导出的文件…`（去掉这一比对后失败）。
- **P2 · 重建后才建索引**：换表事务提交后才建索引，建不成时新表已生效、唯一索引缺失，异常还直接抛出启动。索引移进同一个事务；失败整体回滚，不向启动抛错。回归：`旧库关联表重建时建索引失败也整体回滚…`。
- **P2 · 迁移失败后仍能写入原始表**：旧表上导入原始表能提交，随后读取状态才报错。仓储加 `assertLinkRowsMigrated`，概览与写事务先核对（`migration-pending`，提示重启），写不进去。
- **P2 · 全量导出关联表 / 结果表不查行数**：超过 999,999 行时拒绝，提示按天导出。
- **P2 · 一次导入超过一天容量的原始表**：入库后待制单合计超过 9999 行时整批不入库（`pending-over-capacity`）。
- **P2 · 按日期回导读全表**：登记 B319。
- **P3**：重新制单跨零点被拒时提示从【导入文件】重来；改日期时带上防抖还没生效的查询词（界面用例，去掉修复后失败）。

### 第 2 轮

- **P2 · 日期框只删了一段（值为空、`badInput`）被当成【清空】**：会按全部日期导出、整表替换回导。改为不生效，导出与导入先提示“日期未填完整”（界面用例）。
- **P2 · 升级前积压超过 9999 行的待制单**：预检单独提示另存、删除一部分、拆小后分几天导入（`pending-over-capacity`），不说成当天的号不够。
- **P2 · 原始表合并导出超过 9999 行不能整份作为新数据入库**：登记 B320，README 写明。
- **P3 · 数据管理读关联表的入口没核对迁移**：`listLinkRows`、`countLinkRows`、`listAllLinkRows` 同样先核对。

### 第 3 轮

- **P2 · 重新制单时提示删除仍有关联行的旧原始表**：v3.2.32 之前导入、文件名不合规的已制单文件，其中一行从关联表删掉后重新制单，预检提示“删除后改名重新导入”，照做会连同这个文件其余仍在关联表里的行一起删掉（payment_id 与手工更正都没了）。重新制单的提示改为不要删除、把缺的行手工补回关联表；待制单文件的提示不变。
- **P2 · 非字符串日期降级为整表替换**：服务层把非字符串的日期当成空串，主进程回导入口也先转成空串。改为只有缺省、null 与空串表示全部日期，数值、Date 等按无效日期拒绝；主进程把日期原样交给服务。
- **P3 · 日期填了一半时【清空】不起作用**（第 2 轮修复带出）：提示让用户点【清空】，但控件里那一半没被清掉、按钮也可能不可用。【清空】在有未完成输入时可用，并显式清掉控件；换栏重取时同样清掉。界面用例按“填一半 → 被拦 → 点清空”“从已清空开始填一半 → 点清空”两种顺序覆盖。

### 结论

- 第 2、3 轮均无 P1，按“无 P1、最多 3 轮”收尾。
- 审查中标注资金红线的发现均已修复或登记：第 1 轮两条 P1、第 2 轮日期填一半、第 3 轮两条 P2 已修；B319（回导内存）、B320（原始表合并导出超过 9999 行不能整份作为新数据入库）不涉及金额与归属。资金口径的人工复核项仍是 §10 第 3、4 条（B318）。
- 第 3 轮的修复没有再送 Codex 审查。

## 12. release 集成审查修正（2026-12-17，`release/v3.2.32` Codex 第 1 轮，用户同意按建议修）

- **Finding 1（P1，资金红线）· 同时改制单日期与业务列会丢来源**：号码改为（制单日期, Batch #）后，整表回导时同一行既改了 Ref 里的日期、又改了 7 个业务列，三层来源认定都认不回原来那一笔，照收会让它变成没有来源的手工行、原始行脱离关联表，之后重新制单再编一个号（v3.2.31 号码只有 Batch #，按号码兜底能认回）。改为：新增的行没有来源、而删掉的行里有一行 Batch # 相同、日期不同、来源没被别的行接走时，整份拒绝（`lineage-redated`），提示分两次导入（先只改日期，再改业务列；删一笔加一笔也分两次）。只改日期、只改业务列照旧认回来源。PR #280 的 Codex 审查（P1）补充：原来那一行的号码仍在文件里、换成了别的内容时同样拒绝——两天各有一行 `0001`，互换 Ref 里的日期、同时改其中一行的业务列，两行都算修改，原来只看新增与删除的行会漏掉。
- **Finding 3 · 主面板导出默认文件名与文件内 payment_id 不一致**：默认文件名改按本次运行的行现在的 payment_id 起止取（`linkRowRangeByRun`），不用运行记录里存的起止。
- **Finding 5 · 单日新旧号码合计超过 999,999 行时按天也导不出**：实际碰不到，不修，登记 backlog B324。
- **Finding 6 · 用户手册 §1.15 仍是 v3.2.31 口径**：随本轮发布文档（weekly-release C2）一起更新。
- **Finding 7 · 只有空白的日期参数降级成全量**：服务层不再先去空白，只有缺省、null 与空串表示全部日期。
