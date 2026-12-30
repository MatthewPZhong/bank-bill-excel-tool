# 表格文件数据处理

v3.2.33 新增：把固定的合并 / 拆分处理方式存成「流程」，每次选流程 → 导入文件 → 运行，结果直接写到用户选的目录，并留一条执行记录。面向千万行级的做账表格，全程流式、只读一遍。需求与决策见 [spec](../../../changes/v3.2.33/feat/table-file-processing/spec.md)，实现细节见 [TechDoc](../../../changes/v3.2.33/feat/table-file-processing/techdoc.md)；多线程处理见 [提速 spec](../../../changes/v3.2.38/perf/table-file-processing-speed/spec.md) 与 [TechDoc](../../../changes/v3.2.38/perf/table-file-processing-speed/techdoc.md)。

模块 id `table-file-processing`，默认不启用，由用户在功能收纳里打开。不接存档中心、Task Run 与恢复参与者。

## 职责

| 位置 | 职责 |
| --- | --- |
| `src/backend/table-file-processing/flow-config.js` | 流程配置的规整与校验（唯一入口）：链路、分组与重叠判定、字段唯一、文件名与 sheet 名规则、各项上限；表头比对 |
| `src/backend/table-file-processing/cell-text.js` | 单元格文本值（分组匹配、数透、csv 共用）、日期序列号转文字、转数字判定、求和取值 |
| `src/backend/table-file-processing/pivot.js` | 数透表累加器与结果表；精确十进制求和；上限与额度；各线程分别累计的部分按先后合并 |
| `src/backend/table-file-processing/csv-writer.js`、`natural-sort.js` | csv 流式写出；文件名自然排序 |
| `src/backend/table-file-processing/csv-chunker.js`、`src/backend/xlsx/sheet-chunker.js` | 把 csv、工作表切成块，切在行与行之间；判断一张工作表能不能切 |
| `src/backend/xlsx/row-xml-renderer.js`、`segmented-zip-writer.js` | 由行模型直接写出行的 XML；把各线程压好的片段拼成 xlsx |
| `src/backend/database/table-file-processing-repository.js` | 主库四张台账表的读写 |
| `run-common.js`、`progress-meter.js` | 两种引擎共用的部分：流程编译、逐行检查、报错说明、写出与收尾核对、清理；总进度、速度与剩余时间 |
| `engine.js` | 单线程引擎 `runFlow` 与只读表头的 `inspectFileHeader` |
| `parallel-engine.js`、`chunk-worker.js`、`thread-pool.js` | 多线程引擎：协调线程、处理线程、线程分派 |
| `worker.js` | 后台线程入口：`inspect`（读表头）、`run`（一个线程执行流程）、`run-parallel`（协调线程）、`chunks`（处理线程）；共享内存标记取消 |
| `service.js`、`parallel-run.js`、`run-admission.js` | 编排：同一时间只做一件事、选线程数、已选文件与进度（只在内存）、写执行记录、IPC 返回值与提示文案；起停多个线程；按可用内存申请额度 |
| `input-version.js` | 输入文件此刻是哪一个版本（文件编号、大小、修改时间）；点运行时记下来，据此认出中途被换掉、改动过的文件 |
| `run-directory.js` | 输出文件夹的建立、改名与删除；多线程时由主进程（`parallel-run.js`）调用，收到完整结果之前不会出现正式名称 |
| `src/main.js` `registerTableFileProcessingHandlers` | 12 个 IPC；选文件、选输出目录与另存为的系统对话框都在主进程弹，渲染层不传路径 |
| `src/renderer-table-file-processing.js`、`src/styles-table-file-processing.css` | 主面板与流程设置、新增 / 修改流程、数据管理、查看执行记录各弹窗 |
| `src/main-process/toolbox-output-writer.js` 的 `auxiliarySheets`、`rowProjector`、`segmentedOutput`、`scanSheet`、`onSheetVerified` | 可选入参：收尾时追加不带样式的附加 sheet 并排到明细之前；数据行直接写出文字；数据行由别的线程写出并压缩；写后核对分给别的线程、逐张通知。不传时行为不变 |

## 存储

- 主库（`ensureTableFileProcessingSupport`，每次启动幂等执行）只存台账：`table_file_flows`（流程，名称不分大小写唯一）、`table_file_runs`（执行记录，含当时的流程配置与结果明细的 JSON）、`table_file_run_inputs`、`table_file_run_outputs`。明细行不进任何数据库。
- 输入文件只记文件名、大小、sheet 数与行数；输出位置记完整路径。删除执行记录只删台账，不动用户目录里的文件；删除流程不影响已有记录。
- 输出：在用户选的目录下建 `{流程名称}_{yyyyMMdd_HHmmss}.处理中`，全部写完、核对一致后去掉后缀。失败或取消时整个文件夹删除；同名时加 `_2`、`_3`，不覆盖已有输出。

## 口径

- **处理链路**：合并；拆分（只接受 1 个文件）；合并 → 拆分（整批按文件名自然排序后当一个整体拆，不落中间文件，可同时输出合并文件）。
- **表头**：每个文件的每个 sheet 的表头都必须与流程的预期表头完全一致（列名、列序、大小写），否则整次失败、不出任何文件。导入文件时只读第一个可见非空 sheet 的表头，其余在运行时核对。带数透 sheet 的输出文件不能直接再当输入用。已导入的文件记在导入时所选的流程名下：换流程或删掉该流程即清空，主进程运行前再核对一次归属。
- **没有计算结果的公式**：xlsx 里写了公式却没存结果的单元格（程序直接生成、没经 Excel 计算）读不到值，遇到即整次失败并指出单元格，提示用 Excel 打开保存一次后重新导入；不当空白处理，不论公式声明为哪种类型（共享读取层的 `xlsxBlankUncachedFormulas`，只有本模块打开）。表头行同样检查（导入、读取样例时就指出）。有的写表库给没算过的公式写 0，分不出来。
- **大写的 `_XHHHH_` 写法**：xlsx 文字里出现（如 `AC_X0041_01`）即整次失败并说明：读取库会把它解成另一个字，Excel 自己只写小写的，原文无从判断。共享解码的 `rejectUppercaseEscape`（读取选项 `xlsxRejectUppercaseEscape`）只有本模块打开；小写的照 Excel 的读法解开，csv / xls 没有这种转义。
- **空行**：沿用工具箱的判定（整行没有可见内容，只有空格也算空行），另把只含错误值的行算作有内容（共享读取层的 `isExtraMeaningfulRow`，只有本模块传）。
- **重新导入**：选出新一批文件后上一批立即作废，新一批有问题时不能拿上一批运行；上一次的运行结果只在它所属的流程下显示。
- **csv 输入**：须是 UTF-8（带不带 BOM 均可）。读到不是 UTF-8 的字节（如 GBK）即报错并提示另存为「CSV UTF-8」或 xlsx，不把乱码当数据处理（共享读取器的 `csvRejectInvalidUtf8`，只有本模块打开）。
- **csv 的引号与列数**：引号没有关闭、或写在文字中间又夹着逗号与换行时，后面的列或整行会并进一格，整次失败并指出行号（`csvRejectAmbiguousQuotes`，本模块与线下调拨单打开）。某一行比表头多出列（金额 `1,234.56` 没加引号）同样整次失败；各行都在末尾多写几个逗号的照常输出，运行完成后提醒核对各列有没有错位，但多出列的行都像有数字被拆开时整次失败（混着省略了行末空列的短行也一样）。列数对得上、但求和字段、「数字」字段或分组、数透用到的字段像被逗号拆开、或读到的像是前一列被拆开的后半截（前一列带货币符号或常见币种代码的也算），而且拼回去更说得通时，照常输出并提示核对；加了引号的格不算。判定见 `csv-shape.js` 与共用的 `file-service/csv-split-number.js`，已知限制见 backlog B333。
- **时间单元格**：格式只显示时间、值不足一天的给时间文字（`08:30:00`），累计时长按总时数给（`25:30:00`，负的带负号），与工作簿用 1900 还是 1904 日期系统无关；写进明细 xlsx 时值与格式不变。
- **分组匹配**：取单元格文本值、去首尾空格后按原文比较，区分大小写。日期格式的数字单元格先转成 `yyyy-mm-dd`（带时间时加 ` hh:mm:ss`；分段格式只看这个数用到的那一段，零值一段写成时间的金额照常是数字）；普通数字按文件里存的写法比较。一个分组里的条件全部满足才命中；保存时保证任意两个分组不可能同时命中同一行（至少在一个共同字段上值清单互不相交）。
- **未命中**：不输出，也不另存文件；执行记录里记行数与取值组合（只看分组用到的字段，行数最多的前 20 种）。同时输出合并文件时这些行仍在合并文件里。
- **行数守恒（硬校验）**：合并文件行数 = 输入行数；拆分文件行数之和 + 未命中行数 = 输入行数；每个文件写出的行数 = 引擎送出的行数（xlsx 回读核对）。任一不成立按失败处理并清理。
- **字段格式（仅 xlsx）**：未指定的字段跟随源文件。指定为「数字」只改文本单元格：去首尾空格、英式千分位（严格三位一组）、括号负数；转不成或超过 15 位有效数字的保留原文本并计数（只统计实际写出的行，同一行进合并文件与分组文件只记一次）。
- **数透表**：工具算好结果写成普通 sheet。每个输出文件各带各的，只汇总该文件的数据；xlsx 里排在明细 sheet 之前，csv 时另存 `{同名}_汇总.xlsx`。求和用精确十进制（xlsx 数字单元格按 15 位有效数字取值，文本按原文），转不成数字的、以及日期格式的单元格不计入并计数；单元格额度按展开后的矩阵计（行键数 × 列值数 × 值字段数）；合计超过 15 位有效数字时写成文本。超出上限（单表行键 50,000、列值 100、单元格 300,000；一次运行合计 1,000,000）的那个数透表不输出，其余照常。
- **csv 输出**：带 BOM 的 UTF-8、CRLF，不分片；没有数据格式，字段格式不生效。
- **导出执行记录**：先写同目录临时文件再替换，失败时原来的文件不动。
- **文件夹改名失败**：文件已全部写完并核对一致后，若 `.处理中` 文件夹改不了名（被其他程序占用，重试约 20 秒），保留输出并在结果里提示手动改名，执行记录的输出位置记实际路径。程序被强行结束时留下的 `.处理中` 文件夹则是不完整的，不代为删除。
- **并发与取消**：同一时间只运行一个任务（读表头或执行流程），其他请求返回忙碌；运行中可取消，取消后不留输出，执行记录照写（没清理干净时提示留下的文件夹位置）；文件已写好而执行记录存不进主库时照常报完成并提醒。运行目录排他创建，失败清理只删本次运行自己建的文件夹。只用一个线程时堆上限 1024 MiB。
- **日志**：活动日志的 `details` 是「标签：值」的字符串数组，只写流程名称与文件数、行数、计数，不写字段值、金额与文件路径。

## 多线程

一个协调线程加 2、4 或 6 个处理线程。协调线程把输入切成块（xlsx 约 1 MB，csv 约 0.5 MB）分给处理线程解析、检查、分组、累计；取决于先后的事（表头、行号、样式编号、行数与数透合计、报哪一处错）都由协调线程按块的先后做，所以每个输出文件的内容与只用一个线程时逐字节相同。写完后各张工作表分给处理线程同时回读核对。

- **线程数**：不超过「逻辑核心数 − 2」，再按可用内存选 6、4、2 个（额度 1472、1088、704 MiB，`execution-descriptors/table-file-memory-profiles.js`）。只有写进 `memory-qualification.json` 的档位会使用，且只在 Windows x64 生效；改动额度会改变摘要，清单里的条目随之失效，须重新确认后登记。
- **只用一个线程的情形**：按行数拆分、有 `.xls` 输入、输入合计不到 20 MB、核心不够、没有合格的档位；有的文件读不到大小和修改时间；等 1 分钟仍申请不到内存；文件不能切块（工作表里有注释、CDATA，标签带前缀或写法不常见，行没写行号，不是 UTF-8 的 xlsx，工作表内容与 ZIP 里记的校验值对不上，xlsx 里连续 65,536 个字节没有双引号、或一对单引号里的内容超过这么长，csv 里一行超过 8 MB）；会用完线程内存的内容（很多单元格的文字特别长、数透表的行合计很多、样式表超过 4 MB）；处理线程出错或写出的内容核对不上。已经处理了一部分的，清理干净后从头用一个线程做。原因写进执行记录；活动日志不写其中的文件名与系统报错。
- **数据本身的问题**（表头不一致、csv 错位、公式没有结果等）照单线程的说明直接报出，不重跑。文件结构有问题或已经损坏时，用原来的读法把那一份重读一遍得到说明，各项检查的先后同单线程。
- **输入文件中途被换掉或改动**：可以用几个线程的批次，点运行时（申请内存之前）就记下每份文件的编号、大小与修改时间，每份开始读时、读完之后都核对，读不下去、内容有错时也先核对，中途改用一个线程的照样；不同就报错、不输出，请用户重新导入。只改了文件属性的不算。核对要紧挨着打开文件，不能排到前面的文件处理完之后。xlsx 的表头与数据取自同一次读取，工作表另与文件里记的校验值核对；csv 要读三遍，各遍读到的表头、整份内容必须相同。
- **没能删掉的文件**：没写完的输出文件夹只由主进程在线程全部退出之后删一次（几台电脑可能共用一个输出目录，删掉之后名字会被别人用上）。这个文件夹，或处理时用的临时文件夹（里面有原表的文字）删不掉时，主消息、详情和执行记录都写明位置。
- **线程的堆**：处理线程 160 MiB、协调线程 256 MiB。Node 的线程在加载代码时被强行结束，或把堆用完，极少数时候会让整个程序中止，所以会突然变大的几处各有上限、提前改用一个线程；停止线程时先设取消标记、关端口，10 秒后仍不退出才强行结束。改动这几处的写法时要保留这个次序。
- **进度**：读完全部输入算 1 份工作，xlsx 的回读核对另算半份，据此给出总进度与预计剩余时间；速度从处理到第一批数据算起，满 5 秒才显示。处理了一部分才改用一个线程的，进度重新算，状态框写明是从头重做。执行记录里的平均速度按整个运行时间算，含等待内存与改用一个线程之前的时间；没做完的按已经处理的行数算。

## IPC

channel 前缀 `tableFileProcessing:`，preload 命名空间 `window.desktopApi.tableFileProcessing`。

| 登记 | channel |
| --- | --- |
| exclude · 只读查询 | `state`、`flow:get`、`records:list`、`records:get` |
| exclude · 只读预览（读表头，结果只放内存） | `flow:read-sample`、`files:import` |
| exclude · 取消当前任务 | `cancel` |
| support-action | `flow:save`、`flow:delete`、`run`、`records:delete`、`records:export` |

`run` 在磁盘剩余空间可能不够时先返回 `confirm`，带 `confirmLowSpace` 再次调用才继续。系统对话框都走 `showImportOpenDialog`，用途为 `table-file-processing`、`table-file-processing-sample`、`table-file-processing-export-directory`（登记在 `src/main-process/import-dialog-state.js`）；输出目录默认打开该流程上次的位置。

## 验证入口

- 单测：`tests/unit/backend/table-file-processing/`（配置校验、单元格取值、数透与 csv）、`tests/unit/backend/database/table-file-processing-repository.test.js`、`tests/unit/main-process/table-file-processing-engine.test.js`、`tests/unit/main-process/table-file-processing-service.test.js`（真实后台线程）、`tests/unit/renderer-table-file-processing.test.js`（接线合同）、`tests/unit/main-process/toolbox-output-writer.test.js`（附加 sheet）。
- 多线程与新旧对照：`tests/unit/main-process/table-file-processing-direct-rows.test.js`（直接写出行文字与原来的写法）、`table-file-processing-parallel.test.js`（多线程与单线程）、`table-file-processing-threads.test.js`（选线程数、等待、退回、取消）、`table-file-memory-profiles.test.js`（档位）、`table-file-progress.test.js`（进度）；切块与拼 xlsx 见 `tests/unit/backend/xlsx/`、`tests/unit/backend/table-file-processing/`。改动任何一处写出、分组或切块的代码都要跑这几组。
- 速度与内存：`node scripts/perf/table-file-processing-speed.js`（合成数据，按几种方式各跑一次并核对内容一致）。
- 比较两次运行的输出文件夹（例如新旧版本各跑一次）：用 Edge 或 Chrome 打开 `scripts/perf/compare-table-file-outputs.html`，选两个文件夹；只在本机读取，不必安装 Node。
- 渲染行为：`node scripts/test-renderer-lifecycle.js table-file-processing`。
- 集成：`node scripts/integration/table-file-processing-flow.js`（全部用例按一个线程、几个线程各跑一遍）。
- 未实测：多线程在 Windows 上的耗时与内存（`knowledge/backlog.md` B326、B401）。
