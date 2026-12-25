# 平盘资金性质校验 技术方案

- 目标版本：v3.2.37（暂定）
- 适用分支：`feat/position-fund-nature-check`
- 依据：同目录 `spec.md`

## 1. 结构

平盘对账两个功能的服务由 `position-recon/index.js` 建好并接在一起，`of(feature)` 取其中一个。资金性质的代码都在两处 `fund-nature/` 目录下，销账的留在原处，两边共用的在 `position-recon/` 顶层。

| 位置 | 内容 |
| --- | --- |
| `src/backend/position-recon/fund-nature/` | 判定规则（纯函数）：`definitions`（表头、枚举、工作表名）、`values`（币种、金额、方向）、`fund-types`（FundType 两套写法）、`channels`（渠道归属）、`transfers`（调拨单规整与找流水）、`orders`（网关、中台出金）、`accounts`（账户）、`config`（配置与自定义规则）、`decide`（每行的去向）、`adjustments`（回导） |
| 同上 | 数据文件：`files`（DDL）、`result-tables`（统计）、`result-rows`（按行读结果与原值） |
| `src/main-process/position-recon/fund-nature/` | `service`（编排）、`table-specs`（七类新表的导入）、`run-task`、`adjust-task`（回导与确认）、`export-task` |
| `src/main-process/position-recon/`，两个功能共用 | `task-lane`（同一时间只做一件事、后台线程）、`feature-runtime`（导入一张表、导出、原始文件、保存设置、删除、作废说明）、`data-store`（数据目录、staging、启动清理）、`import-task`（读 xlsx 与逐格校验）、`table-file`（落盘与查重）、`adjust-sheet`（读回调整）、`workbook-export`（写格、拆分、发布）、`originals`、`publish`、`worker` |
| 同上，销账自己的 | `service`、`table-specs`、`run-task`、`export-task` |
| `src/renderer-position-fund-nature.js`、`src/renderer/multi-select.js` | 界面与多选下拉 |

销账的行为不变：`import-task.js` 里按表写死的部分改成“每张表一份说明”（约定写在 `table-specs.js` 开头），原三张表原样迁过去；目录仓储 `position-recon-repository.js` 的表名按前缀取，默认仍是 `position_recon_*`。

## 2. 接口

沿用现有 18 个 `positionRecon:*` 通道，请求里带 `feature: 'fund-nature'`；不带就是销账。两个服务的方法名相同。

| 方法 | 新增的参数或返回 |
| --- | --- |
| `getState` | `inputs[]` 多 `required`、`shared`、`neededRows` 与 `neededTypes`（按需的表影响多少行、哪些 FundType）、`skippedRows`（设为不校验、因此用不到它的行数）；`accounts`；`staleRun`（运行后换过输入或账户表）；`peerRun`（另一个功能有没有未确认的结果）。销账的 `inputs[]` 也多了 `shared` 与 `peerRun` |
| `resolveImport` | 选文件之前先问：没有银行对账单时不能补导买入方的 |
| `run` | `skipMissingBuyers`。返回 `missing-orders`（缺按需的表，各影响几行）、`missing-buyers`（按渠道、情况、币种列笔数与金额；`present` 表示单号对得上的流水已经在对账单里，再导入也没有用）。统计里另有 `skipped`：按设置没有校验的 FundType 与行数 |
| `confirm` | `revision`、`force`；有待确认的行而没带 `force` 时返回 `unresolved` 与按原因的行数 |
| `getConfig` / `saveConfig` | 本功能自己的配置，设置键 `position_fund_config_v1` |
| `listRows` | `section` 为 `result`（48 列）、`unresolved`（50 列）、`transfers`（26 列）。`note`：这一栏翻不到、导出文件里才有的（缺买入方流水的调拨单） |

渠道分工、账期、是否存储原始文件三项设置，与分工表、账单修复表一样登记在销账那边；资金性质的服务读取它们，要改时交给销账的服务改。

## 3. 存储

主库新增五张 `position_fund_*` 目录表（`ensurePositionFundSupport`，与 `position_recon_*` 同结构，纯新增、幂等）。数据在 `run-data/position-fund-nature/{inputs,runs,batches,originals,staging}/`，写法同销账：staging 里写好、fsync 后改名到位、主库事务里切换。数据文件的格式标识是 `fund-1`。

共用的两张表：

- 换表、删表、改分工或账期、启动时发现文件丢失：在一个主库事务里同时取走两边未确认的结果（仓储的 `peer`），再按各自目录删文件。
- 确认批次时把它们的原始文件复制到新目录并记到批次名下，之后换表不影响旧批次。

换掉或删除银行对账单时，同一事务里清空买入方对账单（仓储的 `clears`）。

指纹 = 各输入的摘要与导入时间 + 渠道分工 + 账期 + 配置 + 账户表版本；不同即作废。换账户表不经过本模块，靠指纹认出来：结果留着不删，但不能再确认、回导或导出，界面提示重新运行。

| 数据文件 | 表 |
| --- | --- |
| 银行对账单、买入方对账单 | `bank`（检索列：渠道与 FundType 的编号、方向、币种、金额、加手续费后的金额、三个单号、大账号、`BizId`、`fxChannel`）、`bank_cells`（46 列原值）、`bank_channels`、`bank_types`（两个小字典）、`bank_counts`（各渠道各 FundType 的行数） |
| 网关原始调拨订单 | `transfers`：订单号、内容摘要、检索列（JSON）、21 列原值 |
| 网关入账、出账、中台出金 | `order_rows`：按（单号, 行号）聚簇，只存判定用得到的列；单号为空的不存 |
| 运行结果 | `results`（有结论要写或要列出来的行；已核对、不判定的只计数）、`adjustments`、视图 `final_rows`（两者叠加）、`claims`（流水归属，只登记由我处理的，spec I16）、`transfer_rows`、`missing_buyers`（`candidates`：还缺的每一笔有哪些单号对得上的流水；`filled`：回导后已人工填好）、`channels` |
| 批次 | 同运行结果，另有 `final_cells`（改动行与未处理行的 46 列），不再依赖输入文件 |

映射配置很小，只留“清结算渠道映射 + 启用”的行，存在目录行的 `data_json`（同分工表）。

## 4. 导入

- 银行对账单：`BizId` 建索引后按索引顺序比相邻两行查重，不把全部 `BizId` 放进内存。表头接受内置 46 列与模板文件当前版本，后者按 `canonicalHeaderMapping` 对回内置列；缺判定用得到的列时认得但不导入。
- 买入方对账单：复制已有文件，新行逐行按 `BizId` 查已有的：46 列按值比（`comparableValue`：金额取 15 位，日期按日历日）都相同的跳过，有不同的整次不导入、一次列全。目录行里记着合进去的每个文件。
- 三张订单表：先写中间表，再按单号排序写成聚簇表。运行时两边都按单号有序，关联是顺序读。
- 比较用的金额是规范十进制文本，不经浮点；数值单元格超过 15 位有效数字的先取 15 位。
- Excel 存盘把小数按 17 位有效数字写（8.2 写成 8.1999999999999993）。`cells.js` 的 `encodeCell(cell, { excelDecimals })` 认出这种写法，仍按数值存、比较用最短的写法；只认“有小数点、且正好等于 17 位写法”的，长编号不受影响。默认关闭，只有本功能的各表打开，销账的读取不变（B337）。
- WPS 另存过的文件，样式表登记的条目数比实际少 1，原来会被读取库拒收。`rich-workbook.js` 加了默认关闭的 `allowStyleCountMismatch`，只有平盘这几处读取打开；行里引用的样式超出实际条目时仍然拒收。

## 5. 运行（`run-task.js`，后台线程）

内存里不放整表，中间结果放 staging 里的中间库，用完即删。

1. 主进程先核对必需的表、分工、账期、配置与按需的表；后台线程里再核对一次按需的表。
2. 调拨单按订单号归并，挂上账单修复表的行。同时写出调拨平盘对账单。
3. 对账单（含补导的买入方对账单）扫一遍，取出单号对得上调拨单的流水；共用这些单号的几张单用并查集分到同一批。没有流水的单号不参与分批，否则一个占位的主对账Id 会把上万张单连成一批。
4. 逐个打开以前的批次，按 `BizId` 取归属，新的批次优先。
5. 逐批找流水（`transfers.js`）。我的渠道里的结论先存着；范围外由我回填的、单号像是由我回填而没对上的（`owed`）在这里定下来。归属只登记由我处理的流水。有缺买入方流水、又没有选择跳过时到此结束，只返回清单。
6. 网关、中台出金：流水的三个单号写进中间表并排序，与订单聚簇表归并关联，逐对判定；同一张单对到多行时记下行数与结论是否一致。
7. 我的渠道按行号扫一遍，与第 5、6 步的结论并行推进，逐行定去向（`decide.js`）；账户类与自定义规则在这时读原值计算。
8. 逐行核对“FundType 是换汇值而换汇渠道为空的只能在待确认、由发起方回填里”，不符时不出结果。总行数取导入时数好的，与各去向之和核对。

一个有流水的单号被（订单数 × 流水数）超过 500 万对（`MAX_SHARED_PAIRS`）共用，或单是一边就超过 2 万（`MAX_SHARED_ROWS`）时停下，指出是哪张表的哪个单号（spec I25）。同一 Reference 的合计与差额每组只算一次。

找流水（`matchTransfers`）的先后：

| 步骤 | 做法 |
| --- | --- |
| Reference | 按（方向、币种、Reference）分组比合计，先只看本次对账单，入账再连同补导的看一遍 |
| 主对账Id | 渠道与订单一致的先找一遍，再看其余的调拨流水。各单先各自找好再一起认领，同一行被几张单找到时都算；对上不止一行的，那几行不再给别的单用 |
| 跨批次 | 认领之后核对以前批次里的归属，归了别的单的，这张单两边都待确认 |
| 没对上的 | 按 调拨单有问题 → 对上不止一行 → 已对上别的流水 → 轧差合并 → 修复表用不上 → 金额等不符 的先后写原因 |
| 买入方检查 | 付款流水在、收款没找到的单；几张单共用一行流水的，这一行只算到齐一张 |

FundType 不是调拨、渠道又与订单不同的流水不参与认领（`isTransfer`，spec I14）。没对上、像是由我作为发起方回填的收款由 `decideOwed` 给出建议值，范围内外共用。

## 6. 回导、确认与导出

- 回导、确认都在运行结果的副本上改，完成后由主库事务切换（同销账）。
- 回导按 `BizId` 认行：我的范围内的到对账单里逐行查（多数不在 `results` 里），范围外由我回填的到 `results` 里查。各去向的行数按调整后的重算。
- 回导之后，单号对得上的流水已人工填好换汇的调拨单不再算缺买入方流水（`markFilled`）。待确认表里照样列全，批次的未处理清单只列还没填好的。
- 确认时把改动行与未处理行的 46 列写进批次；仍是待确认的、待确认而定为保持原值的，从 `claims` 里去掉。
- 导出按表原样取值，`FundType`、`fxChannel` 改过的格子标黄。命中明细用 `buildHitDetail`，标黄用 `YELLOW_FILL`（与资金对账一致）。超过 100 万行拆文件；待确认表拆成几个文件时，每个都带齐各工作表。

## 7. 界面

- `renderer-position-reconciliation.js` 里每个功能一份描述（文案、接口、确认框内容、配置页、数据管理栏目），主面板、导入弹窗、确认框、管理弹窗的外壳共用。`state.feature` 记着 `state.view` 属于哪个功能，换功能时清空并重读；读的时候又换了功能，旧结果作废。
- 资金性质的描述在 `renderer-position-fund-nature.js`，由主文件调用 `__positionFundNature.createFundNatureFeature(tools)` 得到；它自己不读 `desktopApi`。
- 多选下拉 `renderer/multi-select.js` 是独立组件：选项列放在弹窗遮罩里、不受内容区裁切；打开时 Esc、点别处、Tab、滚动都只收起选项，再按一次 Esc 才轮到弹窗。
- `architecture/boundaries.json` 只加了一个入口文件，没有放宽接口清单。

## 8. 兼容与回滚

- 主库只新增表与一个设置键；退回旧版本后新目录与新表原样留着，旧版本不读也不删。
- 中台出金的内置模板换成 32 列。用户自己上传过 29 列版本的，表头对不上会在导入时说明，重新上传即可。
- 退回 v3.2.36 前确认过的销账批次不受影响：销账的表、目录与数据文件格式都没有变。

## 9. 验证

都在 macOS arm64 上做，数据全部合成；五份样例只在本机核对过能否导入与取值，没有写进仓库。

| 范围 | 做法与结果 |
| --- | --- |
| 判定规则、调拨、取数 | `fund-nature-rules` 23 条、`fund-nature-transfers` 28 条、`rules-and-cells` 18 条，通过 |
| 导入、运行、回导与确认、导出、服务 | `position-fund-{import,run,adjust,export,service}` 12 + 12 + 8 + 6 + 14 条，通过 |
| 与独立写的对照实现逐行比对 | `position-fund-equivalence`：默认 40 组；最终代码另换种子跑了 720 组，一致 |
| 用例能不能发现改坏 | 逐处改坏规则（共 33 处），全部被用例或随机比对发现 |
| 应用自带的 Node | 上面各组用 `ELECTRON_RUN_AS_NODE=1 electron --test` 再跑一遍，通过（随机比对 20 组） |
| 沿用旧规则的几类 | 与旧引擎（取自 v3.2.26 之前）对照，不同的只有 spec 写明的几处；账户类另有“账号互相包含取最长”（I35） |
| 销账没有改坏 | 原有单测与 13 条集成不改预期通过；界面 55 步新旧对比，请求序列相同，文字只多了共用说明 |
| 集成、冒烟 | `position-fund-nature-pipeline` 9 条、`position-recon-pipeline` 13 条、`position-redo-templates` 2 条；冒烟 21 条 |
| 界面 | 夹具 `position-fund-nature` 17 条（三种宽度、深浅色、Windows 字体）；开发版从首次使用走到导出，导出的 13 行与期望逐行一致 |

**对账专项自查**（2026-12-24，六路审查加三路复核）：36 条发现，34 条成立，都已修并补用例；另两条是有意为之，写进 spec I14、I34。成立的里面一条 P1：同币种调拨退回的流水被当成原单的收款。

**1000 万行实测**（对账单 1000 万行分 10 个文件，另有修复表 100 万、调拨单 50 万、入账 350 万、出账 350 万、中台出金 20 万行）：

| 步骤 | 耗时 | 说明 |
| --- | --- | --- |
| 导入 | 对账单 185 秒，其余六张表合计 69 秒 | 主进程最长卡顿 32 毫秒 |
| 运行 | 182 秒 | 最终代码重跑；常驻内存峰值 262 MB。各去向行数与造数时算出的一致，结果表与修复前逐行相同 |
| 导出待确认表 | 241 秒 | 209 万行，两个文件共 426 MB |
| 回导 3000 行、强行确认 | 3 秒、40 秒 | |
| 导出校验结果 | 112 秒 | 173 万行，两个文件共 323 MB |
| 数据管理翻页 | 最慢 1.0 秒 | |

除“运行”外是修复自查发现之前测的，那几步之后的改动不影响量级。占盘：输入 7.2 GB、原始文件 1.8 GB、运行结果 0.7 GB、每个批次 1.6 GB，共用的两张表 0.3 GB。

**没有验证的**：Windows 实机、真实账期（backlog B366、B367）。
