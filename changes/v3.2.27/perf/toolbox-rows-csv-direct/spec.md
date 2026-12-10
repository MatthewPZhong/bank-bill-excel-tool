# Spec — v3.2.27 工具箱按行拆分：CSV 不经中间缓存，边读边分份写出

> status: review
> owner: pzhong1212
> created: 2026-12-09
> updated: 2026-12-09
> 目标版本：v3.2.27（暂定，发版时按 weekly-release 调整）
> 适用分支：`perf/toolbox-rows-csv-direct`
> 分支基线：正式标签 `v3.2.26`（`5b810633`）
> 依据：2026-12-09 用户转述同事反馈（工具箱拆分约 400 MB 的 CSV，慢、卡、闪退），本会话的复现与剖析，以及用户的决定「另开分支做。改法采用：CSV 不经缓存、直接边读边分份写」与随后批准的实施计划
> 格式来源：`changes/templates/spec.md`（只保留用到的章节）

## 1. 背景

- 闪退：v3.2.25 及更早版本把 CSV 整份读入，400 MiB 的样本在「选文件后读取表头与行数」一步让后台线程内存耗尽，整个应用异常终止（本机复现）。v3.2.26 改为分块读取后不再闪退。
- 仍然慢：v3.2.26 上同一份样本（400 MiB、133 万行 × 30 列，UTF-8 带 BOM，macOS 16 GB 开发版）按行拆分成 14 份要 160 秒；同样行数的多文件拆分 45 秒，按字段值拆分 26 秒。
- 剖析（独立 Node 进程直接调用 `executeRowsGeneration`、生产 normal 内存档、开 CPU 剖析共 189 秒）：
  - CSV 先被转存成 5.2 GiB 的中间缓存 `rows.sqlite`（约 13 倍：每个单元格存 16 个字段，同一段文本最多存 4 份）。
  - 分阶段：建缓存 82 秒（含整份回读校验约 28 秒）、重新打开缓存约 15 秒、逐份写出 74 秒、每份写完后的产物校验合计 18.5 秒。
  - 其中 `PRAGMA integrity_check` 两次共 23 秒；逐单元格查样式引用 25 秒（CSV 没有样式）；10,391 次 `synchronous=FULL` 的提交约 10 秒；记录的序列化与反序列化约 18 秒。解析 CSV 本身不到 2 秒。
- 结论：对 CSV 来说，耗时几乎都花在中间缓存及其自检上。

## 2. 代码现状（必须有出处）

行号为基线 `5b810633` 的位置。

- `src/main-process/toolbox-row-split/executor.js` 的 `executeRowsGeneration`（:10）：`createSealedCache`（:25）把源文件全部行写入任务私有目录的 `rows.sqlite` 并封存，`openSealedCache`（:27）重新打开，再按 `plan.parts` 逐份 `readRange` → `createToolboxOutputWriter`（`boundedOutput: true`）→ 逐行 `await emitRowAsync` → `commitAndValidate` → `release`，最后写清单 `outputs.json`。
- `src/main-process/toolbox-row-split/cache.js`：`createSealedCache`（:36）经 `streamToolboxTables` 读取，读取前后 `assertSourcesFresh` 并比对源文件 SHA-256；`openCache`（:137）每次打开都做 `PRAGMA integrity_check`（:146）。
- `src/main-process/toolbox-row-split/service.js` 的 `validateRowsManifest`：核对清单与各份产物；:109 无条件 `fs.statSync(rows.sqlite)`，把缓存大小计入临时空间预算。
- CSV 读取：`src/backend/toolbox-format/csv-pass.js` 的 `_streamRows` 分块读取，行回调必须同步；带批边界钩子 `afterBatch` 时每解析 16 Ki 字符调用一次，钩子返回 Promise 时读取等待（:356–372）。`streamToolboxTables`（`src/main-process/toolbox-format-io.js`:162–166）把钩子原样透传。
- 是否分块读取：`willStreamToolboxCsv(filePath)`（`csv-pass.js`:459）看开关、扩展名与文件头；低内存档经 `toolboxReaderOptions` 带上 `csvMaxSourceBytes`（256 KiB），此时不分块、整份读入（`src/main-process/background-execution/execution-memory-options.js`:8–20）。
- 清理：任务私有目录由 `src/main.js` 整目录删除，不按文件名；没有启动恢复或残留扫描涉及 `rows.sqlite` / `cache-sealed.json`。清单里的 `metrics` 没有生产消费者。

## 3. 目标

- 必做：实际分块读取的 CSV 做按行拆分时不再建 `rows.sqlite`，读一遍源文件、按顺序写出各份。
- 不变项：
  - 各份输出文件的内容、分份边界、文件名；对外结果结构与用户可见文案。
  - 清单 `outputs.json` 的结构，以及主进程对清单与产物的全部核对。
  - 源文件变化的检测（读取前后的新鲜度检查与 SHA-256 比对）、行数与计划不符时的报错码、取消、资源检查。
  - 任意时刻只有一个写出器；每份写完后的产物校验。
  - XLSX、XLS、没有分块读取的 CSV（低内存档、开关关闭、内容其实是 Excel 容器）仍走缓存路径，代码不动。
- 明确不做：
  - 不改写出器、读取器、缓存编码、发布与归档、内存准入（按行拆分仍需应用启动时约 3 GiB 可用内存）。
  - 不把直通做法扩到 XLSX。
  - 不改 `policy.js` 的描述文字（被执行描述符基线快照引用）。

## 4. 技术决策

| 编号 | 决策 | 依据 |
|---|---|---|
| D1 | 路径判定放在 `executeRowsGeneration` 开头：输入类型为 csv、`willStreamToolboxCsv` 为真、本次读取选项不带 `csvMaxSourceBytes` 时走直通，否则走缓存 | 与读取器实际选择分块读取的条件一致；低内存档整份读入的 CSV 上限 256 KiB，没有提速的必要 |
| D2 | 判定只决定走哪条路；读取时仍传 `csvMaterializedBudget`（64 MiB） | 两次探测之间文件可能变化；读取器实际没有分块读取时照旧按上限拒绝，不会整份读入大文件 |
| D3 | 衔接用「行队列 + 批边界钩子」：同步的 `onDataRow` 只入队，`afterBatch` 里把队列排空——逐行 `await emitRowAsync`，满一份就 `commitAndValidate`、`release`、登记清单项，再建下一份；读取结束后再排空一次 | 行回调必须同步，而换份与 `boundedOutput` 写出器的逐行写入都要等待。队列以一个批（16 Ki 字符加一条记录）为界。读取器没有分块读取时钩子每行调用一次，同一套逻辑仍然正确 |
| D4 | 写出器沿用 `boundedOutput: true` 与现有参数，表头取自 `onHeader`，样式解析用读取器的 `sourceRegistryResolver` | 输出与缓存路径一致；在途数据仍按预算拒绝 |
| D5 | 检查项及其先后顺序与缓存路径逐条对应：创建任何文件之前、首次摘要算完到打开读取器之间、读取之后各一次 `assertSourcesFresh`；读取前后源文件 SHA-256 相同；行数多于计划立即报 `TOOLBOX_ROWS_COUNT_CHANGED`，少于计划在读完后报；每份行数与汇总行数核对；表头与每行按缓存编码后的字节数核对单条记录预算（`TOOLBOX_ROWS_BUDGET_EXCEEDED`，先用字节数上界筛掉绝大多数行，接近上限的才真的编码一次）；每 128 行或记录累计满 1 MiB 做一次资源检查（按同一字节数上界累计）；最后一次摘要之后、写清单之前取出并处理取消命令 | 失败语义不变；「排队期间源文件变大」时私有目录仍只有 `plan.json` |
| D6 | 清单结构不变，`metrics.cacheBytes` 为 0 | 没有消费者要求大于 0 |
| D7 | `validateRowsManifest` 里缓存文件不存在时按 0 计入临时空间预算，存在时照旧 | 唯一依赖 `rows.sqlite` 存在的地方 |
| D8 | 代码级回退开关 `setRowsCsvDirectEnabled(false)`（生产代码不调用），关闭后回到缓存路径 | 与 `setToolboxCsvStreamingEnabled` 同一做法；出问题时可单独回退，测试用它继续覆盖「CSV 走缓存」 |

与缓存路径的一处行为差别：缓存路径在写第一份之前就已读完并核对整个源文件；直通路径边读边写，源文件中途被改时，已写出的若干份留在任务私有目录里，随后整体失败并随目录一起清理。两条路径都不会发布任何文件——发布只发生在主进程核对清单之后。

另有一处已知的边界差别（未修，backlog B234）：单条记录预算两条路径都按缓存编码后的字节数核对，但这个字节数随读取器的切片方式略有出入（直通路径带批边界钩子，按 16 Ki 字符切片解析，跨切片的字段编码后可能更短）。只有单条记录恰好落在上限（普通档 2 MiB）附近几十到几百字节内时，两条路径才会一边放行、一边拒绝。

## 5. 影响范围

- 代码：新增 `src/main-process/toolbox-row-split/direct-csv.js`；改 `executor.js`（路径判定）与 `service.js`（D7）。`cache.js` 不动。
- 受益：工具箱按行拆分的 CSV 输入（普通档）。
- 数据：不改数据库、归档、发布与对账口径。
- 临时空间：CSV 按行拆分不再在输出目录下写约 13 倍于源文件的缓存。
- 兼容：回滚即关闭 D8 的开关或还原上述文件。

## 6. 验收

- 同一份 CSV 走直通与走缓存，各份文件读回的表头、单元格内容、行数与分份边界一致；直通时任务目录里没有 `rows.sqlite`。
- 边界：每份 1 行、最后一份不满、最后一行没有换行、带引号与换行的单元格、一批里跨多份。
- 行数与计划不符、读取途中源文件被改、取消：报错码与缓存路径相同，不产出清单。
- 低内存档与关闭 CSV 分块读取时仍走缓存路径。
- 相关现有单测与集成脚本通过；`npm run release-check` 通过。
- 400 MiB 样本的按行拆分明显快于 160 秒，14 份行数之和为 1,330,000。

## 7. 结果

实现与 §4 一致，没有偏离。

样本与环境：合成 CSV，400.4 MiB、133 万行 × 30 列、UTF-8 带 BOM；macOS 16 GB 开发版；每份 10 万行，共 14 份。各跑一次。

| 场景 | 改动前（缓存路径） | 改动后（直通） |
|---|---|---|
| 独立 Node 进程直接调用执行器，生产 normal 内存档（同一分支，用回退开关切换路径） | 144.2 秒：建缓存 62.8、逐份写出 57.7、产物校验 15.8，其余为重新打开缓存；`rows.sqlite` 5208 MiB；堆峰值 441 MiB | 52.8 秒：逐份读写 36.6、产物校验 15.8；没有缓存文件；堆峰值 329 MiB |
| 真实应用内按行拆分（注入 8192 MiB 空闲内存） | 160.2 秒，主进程常驻内存峰值 466 MiB | 69.5 秒，峰值 499 MiB；14 份、行数之和 1,330,000；渲染层最长卡顿 2 ms |

- 应用内比单独执行器多出的约 17 秒是主进程对 14 份产物的核对与发布，本次未动。
- 产物一致性：同一份样本分别走两条路径，14 份逐份解开比较包内 9 个条目，只有带生成时间的 `docProps/core.xml` 不同，工作表、样式等其余条目字节相同（20 MiB 样本 4 份同样如此）。
- 改动后剩余耗时：每份约 2.7 秒写出 + 1.2 秒写完后的产物校验；再往下要动写出器或校验口径，不在本次范围。

验证：

- 新单测 `tests/unit/main-process/toolbox-rows-csv-direct.test.js` 13 条通过（与缓存路径逐份对照、每份 1 行与末行无换行、行数不符、读取途中源文件被改、取消、三种回退条件、生成前源文件已变，以及审查后补的 6 条：首次摘要期间源文件被改、单条记录预算、末次摘要期间到达的取消、多出来的行同时超预算、资源检查间隔、一份刚写完时取消的错误码）；临时去掉「读取结束后再排空一次」或审查后的任一处修复，对应用例失败。
- 现有用例调整：`toolbox-row-split.test.js` 的取消用例改为等第一份产物出现（原先等 `rows.sqlite`）；`scripts/integration/toolbox-rows-csv-admission.js` 的清理快照断言改为只有低档含 `rows.sqlite`；`scripts/integration/toolbox-csv-streaming.js` 的 70 MiB 按行拆分用例加断言任务目录只有计划、两份产物与清单。用例数不变。
- 按行拆分与 CSV 读取相关单测 74 条通过；`npm run lint`、`npm run check:architecture` 通过；相关集成脚本单独运行全部通过（toolbox-rows-csv-admission 13/13、toolbox-csv-streaming 3/3、toolbox-row-split-admission 2/2、toolbox-row-split-archive-delete 2/2、toolbox-rows-admission-diagnostics 3/3、toolbox-biff8-admission 15/15、toolbox-split-csv-scope 5/5）。
- `npm run release-check`（审查修复后的最终代码）：通过（exit 0）。smoke 通过；单测 10485/10489 通过、失败 0、跳过 4；全部 101 个集成脚本通过，合计 4452/4452；集成用例数没有变化，`rules/integration-test-policy.md` 未被回写。此前另有三次运行：审查前的版本通过一次（单测 10479/10483）；审查前第一次在单测阶段约 3 分钟处被外部中断（没有失败用例，运行器未写出日志，原因未查明）；审查修复后第一次有 1 条单测失败——`toolbox-row-split.test.js` 的「9 份真实 rows 输出、发布、归档 ready 和恢复清理；注入内存=512」在发布阶段按本机真实可用内存报 `EXECUTION_SYSTEM_MEMORY_PRESSURE`（并行跑全量单测时可用内存一度过低；该文件单独运行 23/23 通过，原样重跑整套门禁通过）。

Codex 审查（`codex review --uncommitted`，3 轮，每轮都没有 P1）：

| 轮 | P1 | P2 | P3 | 处理 |
|---|---|---|---|---|
| 1 | 0 | 3 | 0 | 全部属实已修：首次摘要算完到开读之间补回源文件核对；单条记录预算（原先要写完整份、到产物复核才失败）；末次摘要之后、写清单之前处理取消命令 |
| 2 | 0 | 2 | 1 | 全部属实已修：资源检查间隔按记录大小累计（第 1 轮修复时引入的偏差）；行数检查先于记录预算；门禁记录标明版本 |
| 3 | 0 | 1 | 1 | P2 已修：取消信号在两行之间置位时读取器抛出自己的取消码，后台任务会记成失败，统一为 `TOOLBOX_GENERATION_CANCELLED`。P3 未修（记录预算的边界差别，见 §4 末与 backlog B234） |

审查修复后同一 400 MiB 样本直接调用执行器约 54 秒（单条记录预算检查有无对照：约 54.2 对 53.9 秒）。

文档同步：`rules/important-variables.md`（CSV 分块读取一条补直通路径的约束）、`docs/USER_GUIDE.md`（按行拆分一节补一句）。

## 8. 待澄清 / 需实机

- Windows 打包版未验证（与 backlog B208 同批）。
