# Spec — v3.2.26 工具箱拆分 / 合并：主进程减负、崩溃留痕与大 CSV 支持

> status: apply（已实现并通过本机 `npm run release-check`；未合入 release，Windows 打包版未验证）
> owner: pzhong1212
> created: 2026-12-03
> updated: 2026-12-04
> 目标版本：v3.2.26（暂定，发版时按 weekly-release 调整）
> 适用分支：`fix/toolbox-worker-hardening`
> 分支基线：正式标签 `v3.2.25`（`35cba8c6`）
> 依据：2026-12-03 用户转述的同事闪退反馈、用户对修复范围的三次确认（拆分导出全部进 worker、崩溃留痕、合并表格进 worker、CSV 改流式读取）与批准的实施计划
> 取代：`changes/v3.2.11/v3.2.11-bizop-rows-low-memory/spec.md`、`techdoc.md` 中「按行模式的 CSV／XLS 源文件上限为 64 MiB」对 **CSV** 的部分；XLS 的上限不变
> 格式来源：`changes/templates/spec.md`（只保留用到的章节）

## 1. 背景

- 当前问题：同事用工具箱拆分约 150 MB 的 CSV 时软件直接闪退，没有报错弹窗，日志里也找不到对应记录。
- 根因状态：**未在同事机器上实证**。同事描述为「按行拆分 + 150 MB CSV + 点完成之后闪退」，但 v3.2.11 以后这条路径会在选目录前被 64 MiB 上限拒绝，描述里至少有一项与实际不符。本机（macOS 16 GB、开发版）用 153 MB / 86 万行 CSV 把三种拆分方式各跑一遍，都没有崩溃；其中多文件拆分（8 组全命中）把进程内存推到约 4.0 GB、主线程连续无响应约 38 秒，是唯一达到这个量级的路径，且要先点「完成」再选目录，与描述的时点吻合。
- 因此本次做两件事：先让下一次闪退留得下证据；再做不依赖根因的结构性加固。

## 2. 代码现状（必须有出处）

行号为基线 `35cba8c6` 的位置。

- worker 只覆盖一部分：选文件后的读取、按行拆分、多 sheet / 超大 xlsx 的按字段值拆分在 worker；普通单 sheet xlsx 与全部 csv / xls 的按字段值拆分、多文件拆分（`src/main.js` 直接调用 `exportToolboxFilter` / `exportToolboxMultiFilters`）以及合并表格（`toolboxMergeFilesToXlsx`）在主进程执行。`shouldUseLargeChannel`（`src/main-process/toolbox-large-split-router.js`）对 csv / xls 一律返回 false；三条 managed 后台策略 `production.enabled: false`（`src/main-process/toolbox-background/policies.js`）。
- CSV 整文件读入：`openToolboxCsvPass`（`src/backend/toolbox-format/csv-pass.js`）→ `readRows` → `fs.readFileSync` + `toString('utf-8')` + `parseCsvText`（`src/backend/file-service/readers.js:33`），整表以二维数组驻留内存。
- 按行拆分对 CSV / XLS 有 64 MiB 上限：`assertSourceBudget`（`src/main-process/toolbox-row-split/contracts.js:93`），错误码 `TOOLBOX_ROWS_SOURCE_BUDGET`。
- 闪退不留痕：主进程没有异常监听、没有崩溃转储；工具箱只在成功时写活动日志。
- worker 是 `worker_threads`，与主进程同属一个操作系统进程；`resourceLimits` 只限 JS 堆。

## 3. 目标

- 必做：
  1. 程序异常退出后，下次启动能在日志里看到「上次运行未正常结束」，并能对上出事的操作。
  2. 按字段值拆分、多文件拆分、合并表格的生成不在主线程执行，界面不因大文件卡死。
  3. CSV 读取内存与文件大小无关；超过 64 MiB 的 CSV 可以按行拆分。
  4. 拆分导出的内存有界：写出跟不上读取时读取等待，而不是把输出堆在内存里。
- 明确不做（登记 `knowledge/backlog.md`）：
  - 工具箱改为独立进程隔离（worker 堆外内存仍与主进程共用）。
  - XLS 流式读取；XLS 按行拆分的 64 MiB 上限保留。
  - XLSX 共享字符串超预算落盘读取（见 D11）；导出 worker 堆上限下调（见 D12）。
  - 低内存档 CSV 上限（`LOW_MEMORY_CSV_MAX_BYTES`，256 KiB）放开。
  - 导出进度条与取消。
  - 启用 managed 后台策略（不改 `production.enabled`、执行基线与架构策略历史）。

## 4. 决策

| 编号 | 决策 | 依据 |
|---|---|---|
| D1 | 主进程异常只用 `uncaughtExceptionMonitor` 旁听，不注册 `uncaughtException`；记录错误类型、错误代码、消息长度与去掉消息的调用帧，不写异常消息与拒绝原因的原文 | 注册后者会让 Electron 不再弹默认报错框，改变现有行为；旁听覆盖整个主进程，消息里可能带导入记录或账号，完整内容仍在默认报错框里显示给用户 |
| D2 | 用会话标记（`{userData}/session-marker.json`）发现异常退出：启动写、退出码为 0 的退出删（非零退出保留并记下退出码），下次启动发现残留即记 error；记录没写进日志时带到下一次补记 | 主进程内存耗尽或原生崩溃时没有任何 JS 钩子可用 |
| D3 | 启用本地崩溃转储（`crashReporter.start({ uploadToServer: false })`），不上传，启动时只保留最近 5 个；只在转储目录确实位于本应用数据目录内（不是链接到别处）时清理与统计 | 转储含进程内存片段，不出本机；数量受控；转储位置被指到别处时不能删到其他程序的文件 |
| D4 | 合并、拆分 execute 开头各记一条「开始」（规模与内存，不含路径、字段名、取值），失败与 0 命中记「失败」（只含固定分类：调用方给出的固定原因、错误类型与代码、后台任务退出码、耗时；界面上的失败文案与明细行不写入日志，只记行数）；界面的失败弹窗不再把文案与明细自动上报日志，只上报固定原因与错误代码；开始记录的输入类型只记固定类别 | 闪退后「有开始、没有成功或失败」的那条就是出事的操作；日志不记业务数据——合并表头不一致的明细是整行表头，没有表头的文件即交易数据；失败文案本身也可能带来源单元格的内容，所以不做脱敏后再写 |
| D5 | 普通文件的拆分导出与合并表格走现有 legacy worker 通道（`dispatchLargeSplit`），不启用 managed 入口 | managed 入口要改执行基线、生产门禁与策略自述，超出本次范围 |
| D6 | 只换生成位置：`shouldUseLargeChannel` 三段结构、发布 kind、临时目录位置与清理、0 命中文案、IPC 返回契约都不变 | 把行为变化限制在「谁来执行生成」 |
| D7 | 普通档 CSV 改为分块读取 + 增量解析；`readers.js` 的 `parseCsvText` 函数体不改，新增独立的增量解析器并用差分测试保证同一文本结果相同 | 网银账单等资金流程仍用整文件解析，零行为变化 |
| D8 | 按行拆分的 64 MiB 上限只对 XLS 与没能分块读取的 CSV 生效（错误码不变）；分块读取的 CSV 仍受缓存、输出份数与内存等其余预算约束，并新增单行读取预算（沿用读取选项里的 `maxRowBytes`，拆分导出与合并用默认的 16 Mi 字符，超出报 `EXECUTION_ROW_MEMORY_LIMIT`） | CSV 不再整份读入，该上限的前提已不成立；但未闭合的引号会让一条记录吞掉文件的剩余部分，需要在累积过程中拒绝 |
| D9 | 分块读取期间文件长度或修改时间变化即报错，不把两个版本拼成结果 | 分块读取跨越多次事件循环，整文件一次读入时没有这个窗口 |
| D10 | worker 内的拆分导出与合并开启写出反压：某个输出尚未压缩落盘的数据超过 8 MiB 时，读取在批边界等待它回落到 2 MiB；单行文本总量超过 4 Mi 字符的行拒绝写出（`TOOLBOX_OUTPUT_ROW_LIMIT`） | worker 的堆上限管不到堆外的写缓冲；实测多文件拆分的进程内存由约 3.3 GB 降到约 460 MB，耗时不增 |
| D11 | 不启用 XLSX 共享字符串超预算落盘（与计划不同） | 实测落盘读取使导出慢约 3.7 倍；共享字符串在堆内，超限时已有中文提示而不是进程退出 |
| D12 | 导出 worker 的堆上限保持 4096 MB，只增加每次作业的内存峰值记录 | 下调需要 Windows 打包版的数据；先让日志积累证据 |

## 5. 用户可见的变化

- 超过 64 MiB 的 CSV 可以按行拆分；超过 64 MiB 的 XLS 仍提示先转换为 XLSX，文案由「CSV/XLS 文件超过…」改为「XLS 文件超过…」。
- 普通文件的按字段值拆分、多文件拆分、合并表格新增两类失败提示（此前只有多 sheet / 超大 xlsx 的拆分会出现）：
  - 数据量超出后台任务内存上限：「文件数据量过大，超出处理能力」及处理建议；
  - 低内存任务正在处理：「低内存任务正在处理，请等待当前阶段结束后重试。」（`RESOURCE_MEMORY_ACTIVITY_BUSY`）。
- CSV 在读取过程中被其他程序改写时，提示「文件在读取过程中发生变化，请重新选择文件后重试」。
- 拆分读取、按行拆分、拆分导出或合并遇到单行内容超过读取预算的 CSV（常见原因是未闭合的引号；拆分导出与合并的预算是 16 Mi 字符）时，提示「当前 CSV 单行内容超过本次读取预算，请检查文件中是否有未闭合的引号或缺失的换行后重试」；此前这类文件会被整份读入。
- 拆分导出或合并遇到单行文本总量超过 4 Mi 字符（约 12 MiB 中文文本）的行时，提示「单行内容超过工具箱的写出上限，无法生成输出」并给出来源单元格位置；正常表格达不到这个量，此前这类行会一次性压进写缓冲。
- 工具箱失败弹窗显示的内容不变，但不再把弹窗文案与明细写入活动日志，日志里只留固定原因与错误代码。
- 表头的文本总量超过 4 Mi 字符时同样提示「单行内容超过工具箱的写出上限，无法生成输出」。
- 按行拆分时，扩展名为 `.csv`、文件头却是 Excel 容器魔数而又不是完整 Excel 文件的输入（文件头残缺或读取途中被替换）提示「文件内容与扩展名不一致或文件已损坏，请重新导入」；此前交给读取库按文本再读一遍。
- 程序异常退出后再次启动，活动日志 error 级新增「上次运行未正常结束」；`{userData}` 下新增 `session-marker.json` 与本地崩溃转储目录（最多保留 5 个转储）。
- 合并、拆分每次成功生成后，活动日志 info 级新增一条「工具箱…后台任务资源记录」（后台任务堆峰值与上限、进程内存峰值、耗时），以及开始时的「工具箱…开始」、失败时的「工具箱…失败」。
- 导出结果、文件名、发布与覆盖确认流程不变。

## 6. 影响范围

- 代码：`src/main.js`（崩溃留痕安装、工具箱开始 / 失败日志、三处生成改为派发）、`src/main-process/crash-observability.js`（新增）、`src/main-process/toolbox-large-split-dispatch.js`、`src/backend/toolbox-xlsx-stream/large-split-worker.js`、`src/backend/toolbox-xlsx-stream/merge-files.js`（新增）、`src/backend/file-service/csv-row-parser.js`（新增）、`src/renderer/dialogs/toolbox.js` 与 `src/renderer-dialogs.js`（失败弹窗的日志上报）、`src/backend/toolbox-format/csv-pass.js`、`src/main-process/toolbox-row-split/contracts.js`，以及导出内存有界涉及的读写模块（见 TechDoc）。
- 数据：不改数据库结构与迁移；不改归档、发布与对账口径。输出文件内容与改动前逐格相同（集成脚本与同线程结果比对）。
- 兼容：回滚即还原上述文件；`session-marker.json` 与转储目录残留无害。CSV 分块读取留有模块级开关 `setToolboxCsvStreamingEnabled(false)` 可切回整文件读取（仅代码级回退与测试使用；关闭后按行拆分对 CSV 恢复 64 MiB 上限）。
- 发布文档：`docs/USER_GUIDE.md` 按行模式上限说明、`rules/important-variables.md` 拆分 / 合并执行位置。

## 7. 验收

- 人为在主进程抛错：默认报错弹窗仍出现，error.log 有「主进程出现未捕获的异常」（含错误类型与调用帧，不含消息原文）。
- 强制结束进程后再次启动：error.log 有「上次运行未正常结束」；正常退出后再次启动没有。
- 153 MB CSV 的按字段值拆分、多文件拆分：主线程无超过 1 秒的无响应；输出与改动前一致。
- 约 70 MiB CSV 的按行拆分在普通档完成，输出逐行与源一致；同样大小的 XLS 仍被拒绝。
- `npm run release-check` 通过。

## 8. 待澄清 / 需实机

- 闪退根因：需同事提供版本号、当天日志、输出目录与 `%TEMP%` 残留、Windows 事件查看器记录、机器内存、文件行列数与实际扩展名。
- 需 Windows 打包版实测（本机做不了，登记 backlog）：worker 堆上限的真实隔离效果；同事原文件在各批之后的内存与耗时；本地崩溃转储在安装版与便携版下是否生成；扫描期间持有 CSV 句柄时 Excel / WPS 与杀毒软件的影响。
