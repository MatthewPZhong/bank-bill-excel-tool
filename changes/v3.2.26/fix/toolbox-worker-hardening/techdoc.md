# TechDoc — v3.2.26 工具箱拆分 / 合并：主进程减负、崩溃留痕与大 CSV 支持

| 项目 | 内容 |
|------|------|
| 版本 | v3.2.26（暂定） |
| 日期 | 2026-12-03 |
| 作者 | pzhong1212 |
| 状态 | 已实现；未合入 release，Windows 打包版未验证 |
| 关联 spec | `changes/v3.2.26/fix/toolbox-worker-hardening/spec.md` |
| 分支 / 基线 | `fix/toolbox-worker-hardening` / `v3.2.25`（`35cba8c6`） |
| 取代 | `changes/v3.2.11/v3.2.11-bizop-rows-low-memory/techdoc.md` 中按行拆分 64 MiB 上限对 CSV 的部分 |

格式来源：`docs/templates/TechDoc-template.md`，只保留用到的章节。

---

## 一、涉及的文件

| 文件 | 改动 |
|---|---|
| `src/main-process/crash-observability.js`（新增） | 主进程异常旁听、渲染 / 子进程退出记录、本地崩溃转储、会话标记 |
| `src/main.js` | 安装崩溃留痕；工具箱「开始 / 失败 / 后台任务资源记录」日志；合并与四处拆分生成改为 `dispatchLargeSplit` 派发 |
| `src/main-process/toolbox-large-split-dispatch.js` | 新增 `filePaths`、`sheetBaseName`、`onStats`；异常退出与内存超限文案按作业区分 |
| `src/backend/toolbox-xlsx-stream/large-split-worker.js` | 新增 `mergeFiles` 作业；导出与合并开启写出反压；完成消息带资源统计 |
| `src/backend/toolbox-xlsx-stream/merge-files.js`（新增） | worker 内执行合并，回传固定字段 |
| `src/backend/file-service/csv-row-parser.js`（新增） | 增量 CSV 解析器 |
| `src/backend/file-service/readers.js` | 只追加导出 `parseCsvText`（函数体未改） |
| `src/backend/toolbox-format/csv-pass.js` | 普通档分块读取；批边界钩子 |
| `src/backend/toolbox-format/biff8-pass.js`、`src/backend/xlsx/xlsx-sheet-scanner.js`、`src/main-process/toolbox-format-io.js` | 批边界钩子 `afterBatch` |
| `src/main-process/bounded-workbook-streams.js`、`src/main-process/toolbox-output-writer.js` | 输出流只计量模式、等待回落、合并写入；写出器 `outputBackpressure` |
| `src/main-process/toolbox-format-operations.js`、`src/main-process/toolbox-merge-io.js` | 导出与合并的可选 `outputBackpressure` |
| `src/main-process/toolbox-row-split/contracts.js` | 64 MiB 上限只对 XLS |
| `src/renderer/dialogs/toolbox.js`、`src/renderer-dialogs.js` | 工具箱失败弹窗不再把文案与明细自动上报日志；`createAlertDialog` 新增 `logMessage` 选项 |

## 二、崩溃留痕与操作日志

- `installProcessMonitors`：`process.on('uncaughtExceptionMonitor')` 与 `process.on('warning')`。不注册 `uncaughtException`——Electron 自带的监听负责弹默认报错框，监听数保持为 1。未处理的 Promise 拒绝在 Electron 主进程是 warn 模式，Node 连发两条 `UnhandledPromiseRejectionWarning`：第二条是固定说明文字，按前缀跳过。旁听的是整个主进程，异常消息与拒绝原因可能带导入记录、账号等业务数据，**一律不写原文**：只记错误类型、错误代码（都只接受标识符形态的短文本）、消息长度，以及去掉消息的调用帧（`errorFrameLines`：先按 `error.message` 的原文把正文从 `stack` 开头切掉，再取紧随其后的连续调用帧——函数名 + 仓库内相对位置，去掉安装目录，最多 12 帧；在 `stack` 开头找不到消息原文时分不清正文与调用帧，一帧都不取）。未处理的 Promise 拒绝只能从告警里拿到拒绝原因转成的文本，同样分不清，只记长度、不记调用帧。回调整体在 try 内，抛出值没有原型或取属性会抛错时只记固定摘要，不打断 Node / Electron 对原异常的默认处理。
- `installProcessGoneMonitors`：`render-process-gone`、`child-process-gone` 记 reason、exitCode、type。
- `startLocalCrashReporter`：`uploadToServer: false`；启动时 `pruneCrashDumps` 只保留最近 5 个。清理与「期间新增的转储」统计都只在能确认转储目录属于本应用时进行（`isOwnedCrashDumpDirectory`：目录自身不是符号链接 / 目录联接，解析掉路径上的链接后仍在 `userData` 之内）；转储位置被指到别处时那里可能有其他程序的 `.dmp`，不删除、不统计、文件名不进日志。
- 会话标记 `{userData}/session-marker.json`：`whenReady` 内、活动日志初始化之前写入（只依赖 `userData`；存储根目录不可用导致启动失败时这次非零退出仍留有标记，转储目录取不到时单独降级），`app.on('quit')` 与 `process.on('exit')` 调 `finish(exitCode)`，以先到的退出码为准：退出码为 0（或拿不到退出码）才按正常结束删除；非零退出（如启动失败后 `app.exit(1)`）保留标记并写入 `exitCode`。下次启动发现残留即记 error「上次运行未正常结束」并列出新增转储，标记带退出码时明细改为「上次退出码」。这条记录没能写进日志时（如日志目录暂不可写），那次会话记入本次标记的 `unreported`，正常结束时文件改写为 `{ cleanExit, unreported }` 而不删除，之后的启动补记，最多保留最近 5 次；从标记读回的字段只取进程号、版本、启动时间、退出码与转储摘要。「期间新增的转储」在首次发现那次异常退出时统计并随会话保存，补记时用保存的摘要，不按时间重新筛选（否则后面会话产生的转储会重复算到前面的会话头上）；标记损坏、不知道上次启动时间时不归属任何转储。标记文件的每次写入（启动、正常结束时的改写、非零退出时补退出码）都先写同目录的 `session-marker.json.tmp` 再替换：直接改写会先截断原文件，写入失败或中途被结束时还没补记的 `unreported` 就丢了；替换失败时原文件保持不变。主进程内存耗尽或原生崩溃时没有 JS 钩子，这是唯一能留下的证据。
- 截图预览、启动测量、打包 canary 模式下不安装。release/v3.2.26 集成时改为与托盘等后台常驻能力共用 `isBackgroundRuntimeAllowed`（`src/main-process/app-background/close-policy.js`），补上只设 `APP_STARTUP_METRICS_PATH` 的打包版启动测量。
- 工具箱日志：`logToolboxOperationStart`（输入文件数、类型、总字节数、拆分方式、行数、分组数、主进程与系统内存）、`reportToolboxFailure`。开始记录不含路径、字段名、取值、分组文件名；输入类型只记固定类别（`csv` / `xls` / `xlsx`，其余记「其他」或「无扩展名」）——扩展名是文件名的一部分，合并在类型校验之前就记开始日志。失败记录只含固定分类：调用方给出的固定原因 `logReason`（只能是代码里的字面量，如「所选值无匹配行」）、错误类型与错误代码（只接受标识符形态的短文本）、后台任务退出码（`workerExitCode`）、耗时，以及未写入的明细行数；界面上的失败文案与明细行（可能带字段名、取值、表头、文件与工作表名，样式预算超限时还带来源单元格的内容）一律不写入日志，也不做「脱敏后再写」，界面收到的内容不变。准备阶段直接拒绝的情形（未选字段、未选取值、目标路径不是普通文件）同样记一条 warning 级失败。日志函数自身抛错不影响操作结果。
- 界面的失败弹窗（`src/renderer/dialogs/toolbox.js` 的 `showToolboxAlert`）此前把整段失败文案与明细经 `createAlertDialog` 的自动上报写进同一份 error 日志，现改为：所有失败提示都经 `createAlertDialog` 新增的 `logMessage` 选项只上报固定原因、标识符形态的错误代码与明细行数。合并与拆分导出的失败多数已由主进程记录，但执行前就被任务框架拒绝的失败（如冻结的源文件已变化、任务登记失败）不经过 `reportToolboxFailure`，界面分不清这两类，所以一律补这一条（主进程已记录时日志里会有主进程与渲染层各一条）。界面显示的内容不变。
- 这几个函数所在的 `src/main.js` 片段被多份测试夹具按文本切片后执行，只能依赖 `process`、`path` 与 `appendActivityLogEntry`。

## 三、生成位置：全部进 worker

- 按字段值拆分、多文件拆分的普通分支，由直接调用 `exportToolboxFilter` / `exportToolboxMultiFilters` 改为 `dispatchLargeSplit({ op: 'exportFilter' | 'exportMultiFilters', …, batchContext })`；合并改为 `op: 'mergeFiles'`。worker 内执行的仍是同一组函数。
- `shouldUseLargeChannel` 的三段结构保留，只决定临时目录位置与发布 kind（`split-single` / `split-single-large` / `split-multi`）。managed 分支与 `production.enabled` 未动。
- 派发必须带 `batchContext`（worker 入口 `freezeWorkerBatchContext(…, { required: true })`）。
- 合并作业回传固定字段投影（`outputId`、`savePath`、`byteSize`、`sha256`、行数与 sheet 数、`warningSummary`、`styleStats`、计数、`baseHeaders`），不带含逐文件路径的 `fileSummaries`。合并作业跳过 sharedStrings 护栏（合并此前在主进程执行时没有这项限制）。
- 新增的可见失败（此前只有大通道会出现）：worker 内存超限的中文提示（合并文案为「请减少一次合并的文件数，或拆分文件后分批重试」）；存在低内存租约时 `RESOURCE_MEMORY_ACTIVITY_BUSY`。
- **限制**：worker 是 `worker_threads`，与主进程同属一个操作系统进程；`resourceLimits` 只限 JS 堆。堆外内存（Buffer、zlib、写缓冲）仍与主进程共用，所以另有第五节的写出反压。

## 四、CSV 分块读取

- 触发条件（全部满足）：普通档（`csvMaxSourceBytes === undefined`）、模块开关开启、扩展名 `.csv`、探测通过（能打开、普通文件、非空、头部不是 ZIP / OLE 魔数）。其余情形（低内存档、空文件、打不开、伪装成 csv 的 Excel 文件、开关关闭）沿用整文件读取，结果与报错同旧版。
- 读取：每块 1 MiB，交给流式 UTF-8 解码器（`TextDecoder`，`stream` 模式，`ignoreBOM`）——块尾不完整的字节序列（至多 3 字节）由解码器留到下一块，结果与整段 `toString('utf8')` 逐字符相同（含非法字节、GBK 内容；30 万组随机字节任意切分对拍一致，单测另有随机字节 × 多种块长与整文件读取的比对）。读取缓冲固定为一块，不随字段长度增长（此前按「最后一个 ASCII 字节」切分，没有 ASCII 字节的长内容会让缓冲一直倍增）。BOM 只去一次。
- 解析：`createCsvRowParser({ onRow })` 的规则与 `parseCsvText` 相同，只在两处把一个字符留到下一块——引号内块尾的 `"`、引号外块尾的 `\r`。单测用小样本穷举切分点、随机文本随机块长与 `parseCsvText` 差分。
- 读取范围固定为打开时的文件长度；结束时 `fstat` 的长度或修改时间与打开时不同、或读不满，即报 `FILE_READ`「文件在读取过程中发生变化，请重新选择文件后重试」。上层 `generateToolboxCheckingInputs` 的源文件快照核对仍在。
- 每块之后让出事件循环：worker 内的取消消息、内存监控定时器、写出端的落盘因此能执行。
- 解析出的字段是对块字符串的子串：V8 对 13 个字符及以上的子串只建视图，长期保留一个取值会连带留住它所在的整块（32 MiB、每块都有新取值的 CSV 扫描后实测留下约 27 MB）。长期保留取值的四处去重集合（`toolbox-split-scan.js` 的预取与单字段扫描、`bounded-values-accumulator.js`、`toolbox.js` 的 `createValuesByFieldAccumulator`）在取值首次进入时用 `detachString`（`file-service/common.js`）换成独立副本；不在解析器里逐格复制（逐格复制使读取慢约一成）。
- 单行读取预算：分块读取在记录累积过程中核对——未结束的记录超过预算字符数（`createCsvRowParser` 的 `maxRecordChars`）即报 `EXECUTION_ROW_MEMORY_LIMIT`「当前 CSV 单行内容超过本次读取预算…」，不再把整条记录读完。每行交付之前也按同一上限核对一次（记录原文的字符数，不含行尾换行），所以结果不随分块位置变化：超限的行与它的换行落在同一块里同样被拒绝。未闭合的引号会把其后的全部内容并进一个字段，没有这道检查时文件的剩余部分都会累积在内存里。预算取调用方传入的 `maxRowBytes`（按行拆分的缓存生成、拆分读取的元数据与取值扫描）；不传的调用方（拆分导出、合并）用默认上限 16 Mi 字符（`CSV_STREAM_DEFAULT_RECORD_CHARS`）——它高于任何写得出去的行（写出端单行上限 4 Mi 字符，原文里的引号转义至多使它翻倍），所以只拒绝本来也写不出去的内容。
- 按行拆分：`assertSourceBudget` 对 `detectToolboxInputKind` 判为 `xls` 的文件生效，对 CSV 只在本次不会分块读取时生效（`willStreamToolboxCsv`，与 `openToolboxCsvPass` 共用同一个判定：开关关闭、探测失败、文件头前 4 字节像 Excel 容器的 `.csv` 都会整份读入）；分块读取的 CSV 仍受缓存容量、输出份数与内存准入约束。`assertSourceBudget` 只是提前拒绝：缓存生成时把同一上限作为 `csvMaterializedBudget` 交给 `openToolboxCsvPass`，由它在实际选定整读时执行，不依赖先前的探测结果。这个上限作用于实际读取的字节数（`readMaterializedCsvRowsWithinBudget`）：从同一个句柄限额读取、多读一个字节判定超限，纯文本直接用读到的字节解析（同一个 `parseCsvText`，结果与旧读取相同），不再「先取大小、再另行打开无限制读取」，也不在任何情况下回退到按路径、没有上限的旧读取：打不开或不是普通文件时直接报 `FILE_READ`「文件为空或不可读…」（与旧读取对这类路径的报错相同）；文件头是 Excel 容器魔数时报 `FILE_READ`「文件内容与扩展名不一致或文件已损坏…」——真正的 Excel 文件在此之前已按魔数路由到 XLS / XLSX 读取，走到这里的只有文件头残缺或中途被替换的文件（旧读取会把它交给读取库按路径另读一遍）。
- 回退开关：`setToolboxCsvStreamingEnabled(false)`，仅供测试与代码级回退，生产代码不调用；模块级状态每个线程各一份。关闭后 `assertSourceBudget` 对 CSV 恢复 64 MiB 上限。

## 五、写出反压

问题：ExcelJS 流式写出把每行 XML 交给内部缓冲，不等压缩与落盘；读取快于写出时，未写出的数据堆在堆外内存里。153 MB CSV 的 8 组多文件拆分因此把进程内存推到 3 GB 以上（批次 4 之后仍为 3.3 GB）。

- 输出流（`installBoundedWorkbookStreams`）新增：
  - `rejectOverBudget: false`：超过预算不抛错、只计量。过滤导出的 `emitRow` 是同步的，一批之内无法等待，按预算拒绝会把正常的大批次判成失败。
  - `waitBelow(limitBytes)`：等到尚未被下游取走的字节数回落；下游出错时以该错误失败。
  - `coalesceChars`：把连续的行文本攒到 64 KiB 再交给下游。不合并时每行往返压缩线程一次，实测 86 万行的单文件导出由 11 秒变为 15 秒；合并后回到 11.4 秒。
  - 按行拆分使用的逐行等待模式（`boundedOutput`）行为不变。
- 写出器 `outputBackpressure: true`：暴露 `pendingOutputBytes`、`waitOutputBelow`。
- 批边界钩子 `afterBatch`：读取器每读完一批调用一次（CSV 每 16 Ki 字符的文本——一块解码出的文本分成小段喂给解析器，因为短行密集的文件一块就能解析出几十万行，约 400 KB 的单列 CSV 整块交付时未写出量实测达 18 MiB，分段后不超过高水位加一段，104 MiB CSV 的读取与导出耗时不变；XLSX 每 1024 字节的工作表 XML——一个解压块分成小段喂给解析器，段间调用钩子并可在块内暂停，因为很短的共享字符串引用写出时会展开成整段文本，实测 60 万行导出耗时不变；XLS 与整文件读取的 CSV 每行之后——XLS 的行宽没有上界，很多单元格可以引用同一段长文本、写出时逐格展开，按固定行数成批会在第一次检查前积压任意多的输出；钩子不需要等待时返回空值，不让出事件循环）；返回 Promise 时读取器等它完成再读下一批，返回空值时不等待。XLSX 钩子未完成时解压流可能先发出 `end`，扫描等钩子完成才结束，钩子拒绝即扫描失败。`onRow` 的同步契约不变。XLS 没有钩子时仍同步返回。
- `createOutputBackpressureHook`：某个输出的未写出量超过 8 MiB 时，等它回落到 2 MiB。水位按输出文件各自计算（多文件拆分最多 8 个输出）。
- 单行上限：一行是同步写出的最小单位，读取只能在行与行之间暂停，所以未写出量的上界是「高水位 + 一行的展开量」。一行的展开量与输入长度不成比例（256 个单元格各引用一段 12000 字的共享字符串，工作表 XML 只有几 KB，写出约 9 MiB），因此开启反压的写出器对单行文本总量设 4 Mi 字符的上限（`OUTPUT_BACKPRESSURE_MAX_ROW_CHARS`，约为 12 MiB 的中文文本），超出时在交给 ExcelJS 拼出整行之前报 `TOOLBOX_OUTPUT_ROW_LIMIT`「单行内容超过工具箱的写出上限，无法生成输出」（明细给上限与来源单元格位置，不带内容）。表头每个 Sheet 写一次，同样是同步写出的一整行，在创建输出流之前按同一上限核对。正常表格的行远低于这个量（Excel 单格上限 32767 字符），只有刻意构造的文件会达到。同线程调用方与按行拆分的逐行等待模式不受影响。
- worker 的导出与合并作业开启；同线程调用方默认关闭。

实测（真实 Electron 开发版，macOS 16 GB，153 MB / 86 万行 CSV）：

| | v3.2.25 | 生成进 worker 后 | 再加 CSV 分块读取 | 再加写出反压 |
|---|---|---|---|---|
| 单文件拆分：主线程最长无响应 / 进程内存峰值 / 导出耗时 | 5937 ms / 1200 MB / 11.3 s | 43 ms / 1495 MB / 11.2 s | 30 ms / 1065 MB / 10.7 s | 约 110 ms / 约 545 MB / 11.4 s |
| 多文件拆分（8 组全命中）：同上 | 38266 ms / 4020 MB / 68.9 s | 126 ms / 4183 MB / 75.9 s | 27 ms / 3304 MB / 87.0 s | 129 ms / 459 MB / 69.6 s |

主进程 JS 堆全程约 72 MB。数字来自单次或两次运行，仅作量级参考。

## 六、与计划的偏离

- **XLSX 共享字符串超预算落盘：未启用**。计划是 worker 导出读取 XLSX 时传 `sharedStringsMode: 'adaptive'`（内存预算 256 MiB）。实测 60 万行、120 万条不重复字符串的 XLSX：留在内存 3.7 秒 / 进程内存 490 MB；落盘 13.9 秒 / 263 MB——慢约 3.7 倍。现有落盘实现逐条同步读写，为低内存档设计。共享字符串在 JS 堆内，受 worker 堆上限与 1.2 GB 护栏约束，超限时有中文提示而不是进程退出；与「保证运行效率」相比不值得换。未保留未使用的 `readerOptions` 透传。
- **合并也开启写出反压**：计划只列了拆分导出；合并写出走同一个写出器，多份大 CSV 合并时有同样的堆积，一并处理。
- **导出 worker 堆上限 4096 MB 未下调**：需要 Windows 打包版的数据。本次只加测量——作业成功后 worker 回传堆峰值、进程内存峰值、堆上限与耗时，Main 记一条「工具箱…后台任务资源记录」。

## 七、未做 / 待实机（见 `knowledge/backlog.md`）

- 工具箱改独立进程隔离；XLS 流式读取；导出进度条与取消；低内存档放开大 CSV。
- Windows 打包版：闪退根因取证；各批之后的内存与耗时；本地崩溃转储是否生成；读取期间持有 CSV 句柄的影响；堆上限下调。
- 本机（macOS）空闲内存不足，开发版启动时冻结的兼容预算使按行拆分在真实应用里一律被 `RESOURCE_BUDGET_UNAVAILABLE` 拒绝（5 MB 的 CSV 也是，非本次引入）；按行拆分的端到端用 `tests/helpers/toolbox-rows-csv.js` 夹具验证。

## 八、验证

- 单测：`tests/unit/main-process/crash-observability.test.js`、`tests/unit/backend/csv-row-parser.test.js`、`tests/unit/toolbox-format-csv-pass.test.js`、`tests/unit/main-process/toolbox-output-backpressure.test.js`、`tests/unit/main-process/toolbox-large-split-dispatch.test.js`、`tests/unit/main-process/toolbox-multi-split-ipc.test.js`（含 handler 内不得直接调用导出函数的反向锁）等。
- 集成：新增 `toolbox-operation-log.js`、`toolbox-split-export-worker.js`、`toolbox-merge-worker.js`、`toolbox-csv-streaming.js`；更新 `toolbox-split-csv-scope.js`。
- 2026-12-03 本机 `npm run release-check` 通过（提交前在工作区上运行，覆盖本文全部改动）：lint、架构检查（解析 686/686）、smoke、单测 10134/10138（4 项为仅 Windows 运行的跳过，0 失败）、集成 101 个脚本全部通过；集成全通过后 `rules/integration-test-policy.md` 第七节按新增脚本回写。
- 未覆盖：Windows 打包版与同事原文件（backlog B208）；按行拆分大 CSV 在真实应用里的运行（本机被兼容预算拒绝，见第七节）。
