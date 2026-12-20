# TechDoc — 表格文件数据处理

- 版本线：v3.2.33，分支 `feat/table-file-processing`（基线 `v3.2.32`）
- 需求依据：同目录 `spec.md`（D1–D19、R1–R20）
- 范围：新模块 `table-file-processing`；工具箱写出器只加一个可选入口（不传时行为不变）

## 1. 摸底结论（v3.2.32 代码与本机小实验）

| 项 | 结论 |
|---|---|
| 读取 | `streamMergeInputFile`（`src/main-process/toolbox-merge-io.js:202`）按 MERGE 策略流式读 xlsx / xls / csv：跳过隐藏 sheet，每个可见非空 sheet 的首个有内容行是表头；回调给出 `row.cells[]` 与 `rowInfo.matchValues`。批边界钩子 `afterBatch` 可返回 Promise 让读取等待 |
| 单元格取值 | `cell.matchProjectionValue`：文本原样；数字是源文件里的写法（如 `1234.5`、`0.30000000000000004`）；**日期格式的数字是 Excel 序列号**（如 `46027`）。csv 来源全部是文本 |
| xlsx 写出 | `createToolboxOutputWriter`：自动分 sheet（1,048,575 行）、沿用来源样式、`cell.outputValue` / `cell.outputNumFmt` 可覆盖单元格输出；`commitAndValidate` 写完后整文件回读，逐 sheet 核对表头与数据行数，并算 sha256 |
| 数透 sheet 位置（U3） | ExcelJS 4.4.0 的流式写出按 `_worksheets` 数组顺序生成 `workbook.xml` 与关系；收尾时追加 sheet 再把数组重排，数透 sheet 即排在明细之前，sheet 文件名与 id 不变。写出器已固定 ExcelJS 版本并使用其私有接口，这里沿用同一前提 |
| 内存准入（U4） | 与业务OP校验相同：`memoryCarrierAdmission(null).observe(new Worker(...))`，低内存任务占用期间拒绝启动并提示稍后重试；不引入新的准入规则 |
| csv 写出 | 仓库内没有批量 csv 写出器，新写 |
| 十进制 | `src/backend/biz-op-check/decimal.js` 的 `DecimalSum`（BigInt 定点）可直接用于求和 |

## 2. 文件与职责

| 文件 | 职责 |
|---|---|
| `src/backend/table-file-processing/flow-config.js` | 流程配置的规整与校验（纯函数）：名称、链路、预期表头、分组与重叠判定、文件名、字段格式、数透表 |
| `src/backend/table-file-processing/cell-text.js` | 单元格的文本值、日期序列号转日期文字、转数字的判定（R7） |
| `src/backend/table-file-processing/pivot.js` | 数透表累加器与结果表 |
| `src/backend/table-file-processing/csv-writer.js` | 带 BOM 的 UTF-8 csv 流式写出，带未落盘量计量 |
| `src/backend/table-file-processing/natural-sort.js` | 文件名自然排序（R2） |
| `src/backend/database/table-file-processing-repository.js` | 流程、执行记录、输入文件、输出文件四张表的读写 |
| `src/main-process/table-file-processing/engine.js` | 单遍分流引擎（在后台线程里跑） |
| `src/main-process/table-file-processing/worker.js` | 后台线程入口：`inspect`（读表头）、`run`（执行流程） |
| `src/main-process/table-file-processing/service.js` | 模块服务：流程增删改、已选文件、运行 / 取消 / 进度、执行记录 |
| `src/renderer-table-file-processing.js`、`src/styles-table-file-processing.css` | 主面板与四个弹窗（流程设置、新增 / 修改流程、数据管理、查看记录） |
| `src/main-process/toolbox-output-writer.js` | 新增可选入参 `auxiliarySheets`（见 §5.4） |

公共接入点按业务OP校验上线时的清单：`index.html`、`src/renderer.js`、`src/preload.js`、`src/main.js`、`src/backend/database.js`、`migrations.js`、`settings-repository.js`、`app-settings.js`、任务策略登记两处、`architecture/boundaries.json`、生命周期夹具与主面板对齐脚本。

## 3. 存储（主 SQLite，只存台账，不含明细行）

```
table_file_flows(id PK AUTOINCREMENT, name UNIQUE, chain, config_json, sort_order, last_output_dir, created_at, updated_at)
table_file_runs(id PK AUTOINCREMENT, flow_id, flow_name, chain, status, started_at, finished_at, duration_ms,
                input_file_count, input_row_count, output_file_count, output_row_count, unmatched_row_count,
                output_dir, message, config_json, detail_json)
table_file_run_inputs(id PK, run_id, seq, file_name, byte_size, sheet_count, row_count)
table_file_run_outputs(id PK, run_id, seq, file_name, kind, byte_size, sheet_count, row_count)
```

- `flow_id` 不设外键：删除流程不影响已有记录，记录里存流程名称与配置快照（`config_json`）。
- `status`：`success` / `error` / `cancelled`。`detail_json`：行数守恒、未命中的值组合（前 20）、未转成数字的计数、数透表提示、其他提醒。
- 输入文件只记文件名（不记所在目录）；`output_dir` 记输出子文件夹的完整路径，方便用户找回文件。
- 迁移 `ensureTableFileProcessingSupport` 只用 `CREATE TABLE / INDEX IF NOT EXISTS`，每次启动执行，可重复。
- 明细不进任何数据库。已选文件、运行进度只在主进程内存里，重启即清空。

## 4. 流程配置

```
{ chain: 'merge' | 'split' | 'merge-split',
  expectedHeaders: [..], sampleFileName,
  alsoOutputMerged: bool,                                  // 仅 merge-split
  split: { mode: 'field' | 'rows',
           groups: [{ fileName, conditions: [{ field, values: [..] }] }],
           rowsPerFile },
  output: { format: 'xlsx' | 'csv', fieldFormats: [{ field, type: 'text' | 'number' }] },
  pivots: [{ sheetName, rowFields: [..], columnField, valueFields: [{ field, agg: 'sum' | 'count' }],
             filters: [{ field, op: 'eq' | 'ne' | 'in' | 'empty' | 'notEmpty', values: [..] }], totalRow }] }
```

校验（保存时，全部在 `flow-config.js`）：

- 名称必填、不重名（忽略大小写与首尾空格）、能当文件夹名（沿用工具箱的文件名规则：非法字符、保留名、首尾空格与点）。
- 必须先读取样例文件；被用到的字段必须在预期表头里且只出现一次（R4）。
- 值清单：每行一个值，去首尾空格、去空行、去重；比较区分大小写（与运行时匹配同一口径，R5）。
- 分组重叠（D6）：两组存在共同字段且在其中至少一个上值清单不相交才算不重叠；没有共同字段、或共同字段上都有交集的，不让保存并指出是哪两组。
- 输出文件名不重复（忽略大小写）；不带扩展名保存，运行时按输出格式加。
- 上限：分组 30、每组条件 5、每个值清单 2000；数透表 10、行字段 5、值字段 10、筛选条件 10；按行数拆分每份 100 行起。
- 数透 sheet 名：1–31 字、不含 `/ \ * ? [ ] :`、不重复、不与明细 sheet 名（`COMMON`、`COMMON(n)`）相同。
- csv 输出时字段格式保留在配置里但不生效（R8）。

## 5. 运行

### 5.1 单元格文本值（匹配、汇总、csv 共用）

- 文本：原样。数字：源文件里的写法。布尔：`TRUE` / `FALSE`。错误值：原文。
- **日期格式的数字：转成 `yyyy-mm-dd`，带时间部分时 `yyyy-mm-dd hh:mm:ss`**（1904 日期系统先换算）。工具箱拆分对这类单元格是拿序列号去比的，本模块不沿用：分组条件、数透行标签与 csv 里都要能读。
- 匹配与分组键用「文本值去首尾空格」；csv 输出用未去空格的文本值。

### 5.2 引擎（单遍）

1. 输入文件按文件名自然排序，同名按完整路径（R2）。
2. 在所选目录下建 `{流程名称}_{yyyyMMdd_HHmmss}.处理中`，所有输出先写在里面。
3. 逐文件 `streamMergeInputFile`：每个 sheet 的表头必须与流程的预期表头完全一致（R3），否则整次失败。
4. 每一行：计入输入行数 → 按字段格式改写单元格（仅 xlsx）→ 送合并输出（及其数透累加器）→ 送分组 / 按行数输出（及其数透累加器），未命中的计数并累计值组合。
5. 批边界：等待落盘追上（各输出未落盘量超过 8MB 时暂停读取）、检查取消、上报进度（至多每 500ms 一次）。
6. 全部读完：逐个输出收尾（xlsx 回读核对；csv 关闭并核对已写行数），核对行数守恒，再把文件夹改名为 `{流程名称}_{yyyyMMdd_HHmmss}`（改名失败时保留输出并提示，见 §11）。
7. 任一步失败或取消：中止全部输出并删除 `.处理中` 文件夹。

- 没有数据的分组照常输出只有表头的文件，执行记录里行数为 0，状态框提示。
- 按行数拆分：一份写满后在批边界收尾，同时已开始写下一份；文件数超过 1000 时失败。
- 行数守恒（硬校验，不守恒按失败处理）：合并输出行数 = 输入行数；分组输出行数之和 + 未命中行数 = 输入行数；每个 xlsx 回读到的数据行数 = 引擎计数。
- 程序在运行中被强行结束时，`.处理中` 文件夹会留在用户目录里，名称本身说明它不完整；下次启动不代为删除。

### 5.3 字段格式（仅 xlsx，R7）

- 指定为数字：只处理文本单元格。去首尾空格 → 英式千分位（逗号严格三位一组）去逗号、括号负数改负号 → `classifyNumericLexical` 判定为数字才转（`outputNumFmt` 用 `General`）。转不成或超过 15 位有效数字的保留原文本并按字段计数；空白不计。源文件里本来就是数字的单元格不动。
- 指定为文本：数字、日期、布尔单元格改写成文本值（数字格式 `@`）。

### 5.4 数透表

- 每个输出文件各有一组累加器；合并文件的累加器吃全部行（D15）。
- 筛选：多个条件同时满足（R14）。行 / 列字段取文本值，空的归「（空白）」。
- 求和：数字判定与 5.3 同一套；xlsx 里的数字单元格按 15 位有效数字取值（与 Excel 显示一致，避免 `0.30000000000000004` 这类浮点尾数进入合计）；文本单元格按原文精确解析。累加用 `DecimalSum`。转不成的不计入并计数。计数 = 该字段非空的行数（R15）。
- 输出：行按行字段文本排序，列按列字段文本排序；列字段存在时每个「列值 × 值字段」一列，末尾加各值字段的合计列；可选总计行。合计写成数字，超过 15 位有效数字时写成文本并提示。
- 上限（R16，保守值）：单个数透表行键 50,000、列值 100、单元格 300,000；一次运行全部累加器合计 1,000,000 个单元格。超限的那个数透表停止累加、不输出，其余照常，状态框与执行记录提示。
- xlsx：写出器新增可选入参 `auxiliarySheets`（函数，收尾时调用，返回 `[{ name, rows }]`）。收尾时追加这些 sheet、排到明细之前，回读核对时按名称跳过它们的表头与行数核对。附加 sheet 不带样式，不影响样式数核对。
- csv：每个 csv 旁边写 `{同名}_汇总.xlsx`，里面是该文件的各个数透表（D16、R18）；没有可输出的数透表时不生成。

### 5.5 后台线程、取消与进度

- 与业务OP校验同构：`SharedArrayBuffer` 取消标记、`resourceLimits.maxOldGenerationSizeMb = 1024`、线程退出后才返回结果。
- 同一时间只运行一个任务（读表头或执行流程）；忙时返回 `busy`。
- 进度：线程发 `progress` 消息，服务存入当前任务；界面在运行期间每秒读一次 `state`。不另开事件通道。
- 导入文件时只读每个文件第一个可见非空 sheet 的表头：读到表头即置取消标记让读取器停下，不扫全文件。其余 sheet 的表头在运行时核对。

## 6. IPC（前缀 `tableFileProcessing:`，preload 命名空间 `tableFileProcessing`）

| 通道 | 类型 | 说明 |
|---|---|---|
| `state` | 只读 | 流程清单、已选文件与表头核对结果、当前任务与进度 |
| `getFlow` | 只读 | 取一个流程的完整配置 |
| `readSampleHeaders` | 预览 | 选一个样例文件并读出表头 |
| `importFiles` | 暂存预检 | 选文件、读表头，结果只放内存 |
| `saveFlow`、`deleteFlow` | 支持操作（`table-file-processing-data`） | 写主库 |
| `run` | 支持操作（`user-document-export`） | 选目录、查磁盘空间、执行 |
| `cancel` | 取消当前任务 | |
| `listRecords`、`getRun` | 只读 | 数据管理三栏与查看 |
| `deleteRuns` | 支持操作（`table-file-processing-data`） | 只删记录 |
| `exportRecords` | 支持操作（`user-document-export`） | 当前栏导出 xlsx |

活动日志只写流程名称、文件数、行数、计数与耗时，不写字段值（R20）。

## 7. 界面

- 主面板沿用对账单修复的两行结构与类名：第一行 `流程 [下拉]【导入文件】` ｜ `【开始运行】`；第二行 `【流程设置】【数据管理】` ｜ 状态框。运行中【开始运行】变【取消运行】。
- 弹窗用通用圆角骨架（`.modal-card` / `.dialog-header` / `.table-wrapper` / `.data-table` / `.dialog-actions`），数据管理布局照 Inbounds单 数据管理：左侧三栏导航，右侧标题、条数、日期框（默认当天）、【清空】、查询框、表格；底部【导出】【返回】。
- 流程设置：序号按列表位次（D19）。新增 / 修改流程：名称、处理链路、样例文件、拆分设置、输出设置、数透表，底部【取消】【保存】。

## 8. 测试

- 单测：`flow-config`（重叠判定、字段唯一、文件名、上限）、`cell-text`（R7 各写法、日期转换）、`pivot`（筛选、求和、计数、空白、上限）、`csv-writer`（转义、BOM）、`natural-sort`、仓储、引擎（三种链路、xlsx / csv、行数守恒、失败与取消不留文件、数透 sheet 位置）、服务（忙、取消、记录）、渲染层生命周期。
- 集成脚本：`scripts/integration/table-file-processing-flow.js`，覆盖建流程 → 运行 → 记录 → 删除的整条链路。
- 同步既有核对数字：模块总数、IPC 策略总数、架构边界总数。

## 9. 兼容与回滚

- 新增表与新模块，默认不启用；不改任何已有模块的行为。回滚即去掉模块入口，四张表留在库里无影响。
- 写出器的 `auxiliarySheets` 不传时走原路径，工具箱现有用例须全部照常通过。

## 10. 遗留

- U1：2500 万行在 Windows 上的耗时与内存未实测，用户决定发版后自测，已登记 `knowledge/backlog.md` B326（发布后核对）。§5.4 的上限、进度频率与改名重试时长按保守值定，实测后再调。
- 数字单元格的文本值取文件里存的写法：超过 15 位有效数字或以科学计数法存的数字，分组条件要按文件里的写法填，csv 里也照原样输出。做账表里的编号类字段一般是文本，暂不处理。
- 带数透 sheet 的输出文件再当输入会因表头不符被拒（数透 sheet 的表头不是流程的预期表头）。需要时可让输入只核对明细 sheet，本版不做。

## 11. 实施记录（2026-12-19）

实现中定下、spec 与前文没有写到的口径：

| 项 | 决定 | 依据 |
| --- | --- | --- |
| 文件夹改名失败 | 文件全部写完、行数核对一致后，`.处理中` 文件夹改名遇 `EBUSY` / `EPERM` / `EACCES` 重试约 20 秒；仍失败时保留输出，结果 `detail.pendingNameKept = true`，提示手动改名，执行记录的 `output_dir` 记实际路径 | Windows 上刚写完的文件常被杀毒或同步盘占用；长时间运行的结果不应因改名失败整批删掉 |
| 未转成数字的计数 | 只统计实际写出的行；同一行进合并文件与分组文件只记一次；未命中且不进合并文件的行不计 | 计数要能对应到输出文件里看得到的文本值 |
| 输入没有数据行 | 照常输出只有表头的文件，结果标为需留意并写明「输入文件里没有数据行」 | 输入有文件而输出为空须可见 |
| 结果里的行数 | 同时输出合并文件时分开写「合并文件 N 行，拆分文件合计 M 行」；`output_row_count` 记拆分文件行数合计（纯合并链路为合并文件行数）；数据管理执行记录表加「未命中」列 | 两类文件各自对应全部输入行，加在一起没有意义 |
| 状态框 | 只写「输出文件夹：<文件夹名>」，完整路径放在详情第一行 | 长路径会把主面板撑高 |
| 按行数拆分的文件名 | `{流程名称}_{三位序号}`；最多 1000 个文件 | — |
| 上限 | 分组 30、每组条件 5、值清单 2000、数透表 10、行字段 5、值字段 10、筛选 10、按行数每份 ≥ 100、输入文件 ≤ 500 | 保守值，见 `flow-config.js` 的 `LIMITS` |
| 数透表 | 行字段、值字段各至少 1 个；「等于」「不等于」只能填 1 个值；sheet 名不得与 `COMMON` / `COMMON(n)` 相同 | — |
| 运行后的已选文件 | 成功后清空，失败后保留以便重试 | — |
| 后台线程 | `workerFactory` 默认用常量 `WORKER_PATH` 起线程并经 `memoryCarrierAdmission(null).observe`；已登记内存载体清单 | `ARCH-STATIC-COVERAGE`、`memory-carriers.test.js` |
| 主面板【开始运行】 | 宽 200px，在右栏居中，与状态框中心对齐（用户 2026-12-19 看实际界面后定，spec R19 已同步） | — |
| 系统对话框 | 选文件、选输出目录都走 `showImportOpenDialog`，用途登记在 `import-dialog-state.js`：`table-file-processing`（要处理的文件）、`table-file-processing-sample`（样例文件）、`table-file-processing-export-directory`（输出目录）。输出目录默认打开该流程上次的位置，没有或已不存在时用本模块上次选的目录 | `import-dialog-scope-scan.test.js` 禁止主进程新增裸的 `dialog.showOpenDialog` |
| 清理 | 失败清理时每个输出只中止一次（按行数拆分时同一个输出可能同时在「已打开」与「待收尾」两个集合里） | 专项审查 |
| 新增 / 修改流程弹窗 | 挂载时即带编辑区内容，光标落在「流程名称」 | 渲染生命周期夹具发现原先落在底部按钮 |

对账专项审查（行数守恒、金额求和、未命中处置、重跑、失败清理、审计记录）结论：

- 行数：每行只进一个分组（保存时保证分组互斥，运行时取第一个命中的分组）；三道守恒校验任一不成立即失败并清理。未命中的行有行数与取值记录，全部未命中时分组文件只有表头并提示。
- 金额：明细不做任何算术，只在用户指定为「数字」时把文本改成数值，超过 15 位有效数字或转不成的保留原文本并计数；数透求和用 `DecimalSum`，不经浮点累加。
- 重跑：每次运行写到新的带时间文件夹，不覆盖、不追加；同一时间只运行一个任务。
- 审计：执行记录存当时的流程配置、输入 / 输出文件清单与行数、未命中取值、各项计数；删除记录不动文件。活动日志不含字段值与路径。
- 没有改动任何已有模块的金额、匹配或回填逻辑；写出器只多了可选的附加 sheet 入口。未发现需人工复核的资金红线项。真实量级数据下的表现见 B326。

验证记录：

| 命令 | 结果 |
| --- | --- |
| `node --test` 本模块各单测（配置、取值、数透与 csv、仓储、引擎、服务、接线合同）与 `toolbox-output-writer.test.js` | 通过 |
| `node scripts/test-renderer-lifecycle.js table-file-processing` / `application-shell` | 5/5、13/13 |
| `node scripts/integration/table-file-processing-flow.js` | 8/8 |
| `npm run lint`、`npm run check:architecture`、`npm run verify:main-panel-alignment` | 通过（对齐 6/6） |
| 全量单测（`UNIT_TEST_SHARD=1/4` … `4/4`） | 四片均通过（第 4 片首轮 2 个失败为目录记忆入口未登记，修正后 2917/2917） |
| `npm run smoke` | 通过 |
| `npm run test:integration` | 跑了三次，115 个脚本里每次有 1–3 个工具箱内存准入脚本因本机可用内存不足失败（`toolbox-biff8-admission`、`toolbox-csv-admission`、`toolbox-rows-csv-admission`，已知问题 B267，当时另一个会话在同时跑集成测试），其余全部通过，失败的脚本单独重跑均通过。没有一次全量通过，所以 `rules/integration-test-policy.md`「七」尚未回写，合入 release 前跑 `release-check` 时补 |
| 真实应用界面实测（临时数据目录，替换系统对话框） | 新增 / 修改 / 删除流程、导入、运行、表头不符、数据管理三栏、导出、删除、深浅色均走通 |
