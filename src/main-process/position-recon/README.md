# 平盘对账数据处理 · 平盘订单销账处理

总流程：销账处理 → 资金性质校验 → 对账数据匹配 → 差异确认，最后一步尚未开放。本页写「平盘订单销账处理」与各功能共用的部分；「平盘资金性质校验」（v3.2.37 新增）见 [fund-nature/README.md](fund-nature/README.md)，「平盘对账数据匹配」（v3.2.38 新增）见 [data-matching/README.md](data-matching/README.md)。

## 各功能怎么接在一起

- `index.js` 建好三个服务，`of(feature)` 取其中一个：`writeoff`（销账，不给时的默认值）、`fund-nature`（资金性质）、`data-matching`（数据匹配）。IPC 仍是同一组通道，请求里带 `feature`；三个服务的方法名相同。
- 共用一条任务通道 `task-lane.js`：同一时间只做一件事，其他请求返回忙碌；`missedImport`（没能显示的导入结果）也只有一份，只在发起它的那个功能里显示。
- 共用平盘渠道分工表、账单修复表（`definitions.js` `SHARED_INPUT_KINDS`），以及渠道分工、账期、是否存储原始文件三项设置。它们都登记在销账这一边；另两个功能要改时交给销账的服务改。换掉、删掉、丢失其中任何一张表，或改了分工、账期，两边未确认的结果在同一个主库事务里一起作废（仓储的 `peer`），各删各目录下的文件。
- 目录表各一套、结构相同（`position_recon_*`、`position_fund_*`；v3.2.38 起另有「平盘对账数据匹配」的 `position_match_*`），由同一份仓储按前缀读写。数据目录、批次号、配置各自独立。
- 各服务的 `getState()` 带 `peerRuns`：别的功能里还没确认的结果，和换掉哪几张共用表会让它作废。界面改分工、账期、换共用表之前据此提示。
- 「平盘对账数据匹配」没有自己的输入表，也不在 `peer` 里：依据变了靠它自己的输入指纹判断过期，换表、改分工时不作废它的结果。它从销账这边的 `shared` 取已确认批次的清单（`confirmedBatches()`，按确认先后、新的在前，只看目录、不看文件在不在）与批次文件路径（`batchPath(batch)`）。

## 平盘订单销账处理

v3.2.34 新增，是平盘对账重做的第一阶段。导入四张表，按所选渠道分工筛出差错中心全量表里的待销账行，两两配对并回填销账类型与关联ID，导出待确认表供人工核对，确认后生成批次并导出平盘订单销账表。需求与决策见 [spec](../../../changes/v3.2.34/feat/position-order-writeoff/spec.md)，技术方案见 [TechDoc](../../../changes/v3.2.34/feat/position-order-writeoff/techdoc.md)；v3.2.36 起的存储原始文件、删除与整批确认状态见 [spec](../../../changes/v3.2.36/feat/position-writeoff-feedback/spec.md)、[TechDoc](../../../changes/v3.2.36/feat/position-writeoff-feedback/techdoc.md)。

模块 id 仍是 `position-reconciliation-process`。旧平盘后端已在 v3.2.26 清空且不恢复：`position-legacy/data-purge.js` 仍在每次启动清理旧目录 `run-data/position-reconciliation/` 与旧设置键，本模块使用新目录、新设置键、新代码目录，互不相干。不接存档中心、Task Run、恢复参与者；模块仍在 `BACKEND_RESET_MODULE_IDS`（旧存档批次继续隐藏）。

## 职责

| 位置 | 职责 |
| --- | --- |
| `src/backend/position-recon/definitions.js` | 销账表 24 列、对账单 31 列、修复表 27 列表头与列下标；枚举；待确认表 sheet 名与辅助列；匹配表新增 8 列；批次号 |
| `src/backend/position-recon/cells.js` | 单元格的存放格式与取值：文本、规范十进制金额、日序号、写回 xlsx 的值 |
| `src/backend/position-recon/match-rules.js` | 销账配置的校验与规整（通用 + 按换汇渠道）；编译成配对用的形式；特征值取值与比较 |
| `src/backend/position-recon/pairing.js` | 配对：筛参与行、轧平、四层命中、回填值与关联ID；纯函数 |
| `src/backend/position-recon/adjustments.js` | 「调整销账订单」的解析、校验与摘要 |
| `src/backend/position-recon/result-tables.js` | 由配对结果与调整重算最终销账行、匹配表行与统计 |
| `src/backend/position-recon/files.js` | 输入、运行结果、批次 SQLite 文件的 DDL（唯一真相）、打开方式、元数据核对 |
| `src/backend/database/position-recon-repository.js` | 主库四张目录表与原始文件归属表的读写；替换、保存、确认、删除各在一个事务内。各功能共用，按前缀取表名 |
| `index.js`、`task-lane.js`、`feature-runtime.js`、`data-store.js` | 各功能共用：接在一起、同一时间只做一件事、导入 / 导出 / 保存设置 / 删除的编排、数据目录与启动清理 |
| `import-task.js`、`table-file.js` | 各功能共用：后台线程里读 xlsx 与逐格校验、落盘与查重。每张表一份说明（约定写在 `table-specs.js` 开头） |
| `adjust-sheet.js`、`workbook-export.js` | 各功能共用：读回待确认表里供人填写的工作表；写格、拆分、发布 |
| `table-specs.js` / `run-task.js` / `export-task.js` | 销账三张系统导出表的导入说明、运行 / 回导调整 / 确认、写出 |
| `originals.js` | 后台线程里存原始导入文件（边复制边核对摘要）、导出存下的原始文件 |
| `publish.js` | 发布导出文件：临时文件 → 核对目标身份 → 改名（导出结果与原始文件共用） |
| `worker.js` | 后台线程入口：按任务分派（`fund-`、`match-` 开头的是后两个功能的），共享内存标记取消 |
| `service.js` | 销账的编排：阶段判定、运行、调整、确认、IPC 返回值，以及共用的分工、账期、存储原始文件三项设置 |
| `src/main.js` `registerPositionReconHandlers` | 18 个 IPC，按请求里的 `feature` 取服务；选文件与另存为的系统对话框都在主进程弹，渲染层不传文件路径 |
| `src/renderer-position-reconciliation.js`、`src/styles-position-recon.css` | 主面板五个入口与各弹窗（导入文件、选择渠道分工、对账账期设置、结果确认、导出文件、配置/数据管理）。每个功能一份描述，外壳共用 |
| `src/renderer-position-config-form.js` | 「通用 / 渠道专属」配置骨架与特征值表单，销账与数据匹配共用 |

## 存储

批量数据不进主库。根目录 `{userData}/run-data/position-recon/`，由 `data-store.js` 自管（不经 `run-data-store.js` 的按月侧库，见 `rules/run-scoped-data-policy.md` §四）：

| 位置 | 内容 |
| --- | --- |
| `inputs/<uuid>.sqlite` | 账单修复表、平盘交易对账单、全量表当前各一份（重新导入即替换；一份可由多个 xlsx 文件合成，行号 = 文件序号 × 2097152 + 文件内行号）；整行按存放格式保存，不丢列。对账单另有 `orders`：每个业务订单号最前一行的备注、扩展信息与行数 |
| `runs/<uuid>.sqlite` | 当前待确认的运行结果，最多一份：所选渠道的全量表行与配对结果、对账单行、最近一次调整、最终销账行、匹配表行 |
| `batches/<uuid>.sqlite` | 一个已确认批次一个文件，确认时定稿，之后不改 |
| `originals/<sha256>.xlsx` | 原始导入文件（四张输入表与回导的待确认表），内容相同只存一份。只保留当前输入、待确认结果与已确认批次用到的 |
| `staging/` | 临时目录（含配对用的中间库 `*.scratch`，用完即删）；每次启动清空 |

主库（`ensurePositionReconSupport`，每次启动幂等执行）只存目录：`position_recon_inputs`（每类一行；分工表很小，解析出的列与取值直接存在 `data_json`；表里有「平盘对账方式」列时 `hasMethod` 为 true、每行另存 `method`，没有这一列为 false，v3.2.38 之前导入的没有 `hasMethod`）、`position_recon_runs`（固定一行）、`position_recon_batches`、`position_recon_versions`（每个账期的批次序号只增不减，删批次也不回退）、`position_recon_original_refs`（每个原始文件归谁用：当前输入按导入时间，运行结果与批次按数据文件路径）。设置键：`position_recon_assignment_selection_v1`、`position_recon_period_v1`、`position_recon_writeoff_config_v1`、`position_recon_keep_original_v1`（是否存储原始导入文件，没存过按勾选算）。

写入顺序：后台线程写到 `staging/` → 改名到目标目录（不在的先补建）→ 主库事务内切换 → 提交后删除被替换或作废的旧文件；中途失败删除新文件，旧数据不变。启动时删除没有目录行的 `<uuid>.sqlite`，目录行对应的文件确实不存在、或是 0 字节的空文件时移除该行（输入表丢失同时作废运行结果；已确认批次的行留着，查看、导出时写明是哪个批次丢了，由用户自己删，主面板不会退回上一个批次——销账这边是 v3.2.38 起）；运行中打开数据文件前也先看在不在，丢了的写明是哪一份；不是本模块生成的文件保留。

原始文件：后台线程校验通过后复制到 `staging/`，服务改名到 `originals/` 后与切换输入表 / 运行结果在同一个主库事务里登记归属；存不下来时整次导入不生效。几个文件合成的一份在目录的 `data_json` 里逐个记着，丢了哪几个「原始文件」一栏都列得出来。每次写操作之后与启动时删掉没有归属的原始文件。

## 口径（资金相关）

- **参与行**：换汇渠道在所选分工对应的渠道内，且「处理结果」= 未处理。账期只作批次标记，不筛行。
- **轧平**：买卖方向相反互抵——一行的卖出币种与金额等于另一行的买入币种与金额，反向同理。金额按规范十进制文本比较，不经浮点；币种忽略首尾空格与大小写；金额或币种缺失、无法解析的行不配对。
- **配对范围**：同一换汇渠道、同一订单类型（平盘交易单 ↔ 平盘交易单，渠道账单 ↔ 渠道账单）；其他订单类型不配对；一行只命中一次。
- **层序**：关联原单号指向对方订单号（精准）→ 特征值（精准）→ 自定义规则（精准）→ 只凭轧平（模糊）。前一层整组做完才进下一层；每层按原表行序逐行发起。精准层多候选取行序最靠前，模糊层取账单日期差最小、再取行序最靠前；设了日期差额边界时只约束模糊层。
- **回填**：只改「销账类型」「关联ID」。销账类型按订单类型取配置值；一对两行填同一个关联ID，取这一对里原表行序靠前那行的业务主键或订单号。
- **关联ID 共用**：关联ID 取订单号而订单号重复、或人工调整填了已用过的值时，同一个关联ID 会落在两行以上；统计里记 `sharedLinkIds`，界面提示核对，不拦截。
- **调整后的复核**：有调整时按最终的关联ID 看每一组，只剩一行的、或两行不是同一渠道同一订单类型里买卖相反互抵的，记 `unbalancedLinkIds` 并在调整结果、确认框、确认提示里说明，不拦截（`result-tables.js`）。自动配出来、两行都没动过的一对不重算。
- **没能显示的导入结果**：导入做完时发起它的窗口已经关掉（macOS 可以关窗再开），结果留在任务通道的 `missedImport`，由下一个窗口在发起它的那个功能里显示一次；开始做别的事时清掉。
- **待确认表的运行标识**：「调整销账订单」表头行第 31 列写 `运行标识：<runId>`（`definitions.js` `RUN_MARK_PREFIX`）。回导时与当前结果比对，得到 `source`：`same` / `other` / `unknown`，连同文件名、行数、替换行数记在运行结果的 `stats.adjustFile`（文件里没有调整也记）；后两种在确认框说明，`other` 确认前再问一次，不拦截。
- **数据量**：一张表按上千万行设计，整表不进内存——导入逐行写盘、业务主键查重靠排序后比相邻行；运行把待销账行按“分区”（同渠道、同订单类型、买卖两腿相同或正好相反）排序落盘后逐个分区配对（`pairing.js` `pairBucket`），结果表用整表 SQL 生成（`result-tables.js`）。分区只是实现方式，结果须与整组配对逐行相同（对照实现在 `tests/helpers/position-recon-reference-pairing.js`）。一个分区一边超过 20 万行且对方有行时不出结果并说明。
- **多个文件**：全量表、对账单、修复表可一次选多个 xlsx 合成一份，按文件名（数字按大小）接续；数据完全相同的两个文件（含同一份表重复导出、只换了写法的，按列的类型比较，`cells.js` `sameDataValue`）不导入；对账单只有部分行在不止一个文件里出现的照常导入，行数存进目录的 `data_json`，状态里一直提示；业务主键跨文件查重。导出超过 100 万行时拆成 `_01`、`_02`… 多个文件，文件名被占用时整次不导出；待确认表每个文件带齐四个工作表。
- **按渠道配置**：每个渠道用自己的专属配置，没有时用“通用”。
- **自定义规则的比较**：两边都是币种字段、或两边都是金额字段的「等于」与轧平同一口径（不分大小写、按规范十进制）；其余字段与「包含」按文本比（`match-rules.js` `conditionMode`）。
- **调整**：只读待确认表的「调整销账订单」sheet，按业务主键认行；两项都填 = 新增或改值，两项都空 = 取消销账。业务主键不在本次参与行内、sheet 内重复、只填一项、销账类型不是该行订单类型可用的（订单类型取原表的；清单同配置页）、整行内容落在第 24 列之后的，整份不采用。原样粘回的行不标“已调整”。「调整销账订单」的业务主键、销账类型、关联ID 三列预设为文本格式。读入即重算，再次回导整份替换。只调整一对中的一行时给出提示，不拦截。 调整另起一份结果文件、在主库事务里切换，失败时原结果与原调整不变；名为「调整销账订单」的工作表不止一个（前后空格不算）时不采用。
- **销账表**：只含最终销账的行，24 列；除销账类型、关联ID 外逐格等于原表（原本是数值的仍写数值并沿用原格式；超过 15 位有效数字的按文本写出以保住每一位）。
- **匹配表**：所选渠道的对账单行 + 8 列。按业务订单号 = 订单号关联销账结果：确认前命中为「已处理」，确认后为「已销账」并带批次号，未命中为「未处理」；全量表里「处理结果」本来就不是未处理的，写「以前已处理」、命中类型留空（v3.2.38 起，此前写成未处理；已有批次文件不改写）。看哪几行：这个订单号里有业务主键与平盘单 `BizId` 相同的只看那几行，没有的看这个订单号的全部行；其中有这次销掉的、或还有没处理的，照命中、未命中写。统计里 `matchingHit` 只数这次命中的，以前已处理的记在 `matchingProcessed`；结果确认状态按整批算，确认前全部「未确认」、确认后全部「已确认」（v3.2.36 前确认的批次里未命中行仍为「未确认」，不改写）；修复、匹配相关四列本阶段填默认值。
- **作废**：导入任一输入表、改分工、账期或配置，未确认的运行结果即作废（换共用的表、改分工或账期时，资金性质那边的也作废，操作前提示）；已确认批次保留，可在数据管理查看与导出；主面板指向确认时输入与设置和现在完全相同的最近一个批次（`latestBatchFor`），没有则回到可运行。再次运行并确认得到同账期的下一个批次（v2、v3…）。
- **删除**：可删已确认批次、待确认结果、已导入的输入表（同时作废待确认结果）。请求带着界面上那一份的标识（批次 id、`revision`、导入时间），已经变了就不删；批次号不重复使用；没有别处用到的原始文件一起删。
- **存储原始文件的勾选**：单独保存，不作废运行结果、不进输入指纹，只影响之后的导入。
- **导入**：只读第 1 个工作表，其余工作表（含隐藏的）有内容时不导入；读取的工作表里有合并单元格时不导入（回导调整同样）；表头与程序内置表头逐列一致（与随包模板相同；模板页替换模板不改变校验）；表头或单元格含公式、错误值、文字里有大写的 `_XHHHH_` 写法（会被读成另一个字）、全量表业务主键为空或重复时整表不导入，原数据保留。账单修复表可以只有表头，对账单与全量表须有数据行。分工表另要求「换汇渠道」列只有一个、「平盘对账方式」列至多一个、同一渠道只出现一次、整张表没有公式、200 列之外没有内容。
- **取值**：数值单元格按规范十进制文本比较（`123`、`123.0`、`1.23E2` 相同），文本保留前导零、首尾空白不计；日期类型取所写的年月日，不做时区换算；只有日历日期（格式是日期、数值也落在日期范围内）才按日期处理（1904 工作簿里的金额、时刻、时长不换算）；文本日期可带时间与时区后缀（偏移须成立，至多 ±14:00），取所写的年月日；待销账行里账单日期认不出来的行数记在 `stats.undated` 并在运行结果里说明。分工表、全量表、对账单的换汇渠道同一口径。比较用的文本由实际写出的值推出，导出的文件再读回来仍是同一个文本（`cells.js` `encodeCell`；写出的数值最后由 `roundTripSafe` 核对一次，读回文本不一致的按文本写出）。
- **设置与确认**：保存分工、账期、配置与作废运行结果在同一个主库事务里；已保存的配置读不出来或结构不完整时不能运行，此前的结果也不能调整或确认；确认时带上确认框里显示的那份结果的标识（`revision`，即结果文件名），不是当前这一份则不确认。
- **并发与取消**：同一时间只做一件事，其他请求返回忙碌；后台线程堆上限 384 MiB。
- **日志**：只写行数、渠道数、账期、批次号与统计，不写单号、业务主键与金额。

## IPC

channel 前缀 `positionRecon:`，preload 命名空间 `window.desktopApi.positionRecon`。三个功能共用这 18 个通道，请求里带 `feature`，不带就是销账。

| 登记 | channel |
| --- | --- |
| exclude · read-only-query | `state`、`assignment:get`、`config:get`、`data:list`、`data:rows`、`originals:list` |
| exclude · cancel-active-task | `cancel` |
| support-action · position-recon-data | `import`、`assignment:save`、`period:save`、`config:save`、`run`、`adjustments:import`、`confirm`、`import-options:save`、`data:delete` |
| support-action · user-document-export | `export`、`originals:export` |

## 验证入口

| 范围 | 命令 |
| --- | --- |
| 配对、配置、单元格、调整、目录仓储 | `node --test tests/unit/backend/position-recon/*.test.js` |
| 服务编排 | `node --test tests/unit/main-process/position-recon-service.test.js` |
| 原始文件的存储与清理、删除 | `node --test tests/unit/main-process/position-recon-originals.test.js` |
| 大数据量的做法：落盘配对与整表生成对照原做法、多文件导入、导出拆分 | `node --test tests/unit/main-process/position-recon-scale.test.js tests/unit/backend/position-recon/pairing-equivalence.test.js` |
| 主面板接线（各功能） | `node --test tests/unit/renderer-position-reconciliation.test.js` |
| 弹窗与流程（真实 DOM） | `node scripts/test-renderer-lifecycle.js position-recon.js vcc-position.js` |
| 真实主库、xlsx 与后台线程 | `node scripts/integration/position-recon-pipeline.js` |
| 资金口径冒烟 | `npm run smoke`（`scripts/smoke/position-recon.js`） |
| 旧数据清理绊线 | `node --test tests/unit/main-process/position-legacy-data-purge.test.js` |

改 `pairing.js`、`match-rules.js`、`result-tables.js`、`run-task.js` 的配对流程、`files.js` 的 DDL 或目录表后，至少跑前四行与集成脚本。配对口径变了，对照实现要一起改。改共用的几个文件（`task-lane`、`feature-runtime`、`data-store`、`import-task`、`table-file`、`adjust-sheet`、`workbook-export`、仓储）后，另跑资金性质、数据匹配两边的单测与集成脚本。

本机 `node` 与应用自带的 Node 版本不同（Electron 36 是 Node 22），`node:sqlite` 的行为有差别（如行迭代器取完后再取，Node 22 会从头重新执行查询；`?1` 这种带编号的占位符按位置传参时，Node 22 报 `column index out of range`，只用 `?`）。整表的语句里不要用 `db.function` 回调 JS：每次回调收到的参数要到整条语句结束才释放，100 万次约占 850 MB，超过后台线程的堆上限。改了读写数据文件的代码后再用应用的运行时跑一遍：`ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --test tests/unit/backend/position-recon/*.test.js tests/unit/main-process/position-recon-*.test.js tests/unit/main-process/position-fund-*.test.js tests/unit/main-process/position-match-*.test.js`。
