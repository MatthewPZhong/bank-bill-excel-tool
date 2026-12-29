# TechDoc — 表格文件数据处理提速

- 版本线：暂按 v3.2.38，分支 `perf/table-file-processing-speed`（基线 `v3.2.37`，`231b808b`）
- 需求依据：同目录 `spec.md`（R1–R7、U1–U5、A1–A6）；业务口径以 `changes/v3.2.33/feat/table-file-processing/spec.md` 为准
- 范围：`src/main-process/table-file-processing/`、`src/backend/table-file-processing/`、`src/backend/xlsx/` 的新增文件；共享写出器只加默认关闭的选项；VCC 导入的内存准入与临时目录改成可传参数，VCC 行为不变

## 1. 摸底结论（v3.2.37 代码）

| 项 | 结论 |
|---|---|
| 行 XML | ExcelJS 4.4.0 流式写出的一行由固定的属性顺序拼成：`<row r [ht customHeight] [hidden] [spans] [s customFormat] x14ac:dyDescent [outlineLevel collapsed]>`；单元格属性顺序是 `r`、`s`、`t`。直接拼出来的文字与它逐字符相同（10 万行 × 20 列已核对） |
| 行号 | 行号写在每个 `<row r>` 和 `<c r>` 里，所以必须先知道一块数据从第几行开始，才能生成它的文字 |
| 样式编号 | `writer.styles.addStyleModel` 按首次使用的先后分配：表头列样式、表头行，然后逐行「行样式 → 按列顺序的单元格」。编号只取决于输出样式对象，与单元格类型无关 |
| 工作表压缩 | 一个 deflate 流可以由多段拼成：每段各自压缩、以 sync flush 结束（不带结束标记），最后一段正常结束。整段的 CRC32 可由各段的 CRC32 与长度合并算出 |
| 依赖行序的步骤 | csv 错位核对（`csv-shape.js`）、数透上限、未命中组合与「未转成数字」的首次出现顺序、样式编号、分页 |
| 不依赖行序的步骤 | 单元格解析、公式检查、分组匹配、字段格式、单元格取值、行 XML、压缩、回读核对 |
| 线程创建点 | `tests/unit/architecture/memory-carriers.test.js` 按清单核对 `new Worker` 的位置，所以处理线程也由 `service.js` 的同一个工厂创建，用 MessageChannel 与协调线程相连 |

## 2. 文件与职责

| 文件 | 职责 |
|---|---|
| `src/backend/xlsx/row-xml-renderer.js`（新） | 由行模型直接拼出一行的 XML |
| `src/backend/xlsx/segmented-zip-writer.js`（新） | 按顺序写 ZIP；一个条目由多段压缩好的片段拼成，合并 CRC32，支持 ZIP64 |
| `src/backend/xlsx/sheet-chunker.js`（新） | 解压工作表、切在行与行之间，判断能不能安全切块 |
| `src/backend/table-file-processing/csv-chunker.js`（新） | 按字节数引号，切在引号成对之后的换行处 |
| `src/main-process/table-file-processing/run-common.js`（新） | 单线程与多线程共用的部分：流程编译、逐行处理、报错文字、收尾核对与清理（从 `engine.js` 移出，内容不变） |
| `src/main-process/table-file-processing/parallel-engine.js`（新） | 协调线程：切块、分配行号与样式编号、按序写出、合并统计、安排回读 |
| `src/main-process/table-file-processing/chunk-worker.js`（新） | 处理线程：解析、逐行处理、生成与压缩、回读 |
| `src/main-process/table-file-processing/thread-pool.js`（新） | 协调线程与处理线程之间的一问一答，挑手头最空的线程 |
| `src/main-process/table-file-processing/parallel-run.js`（新） | 主进程一侧：建线程、接端口、转达取消与进度，线程全部退出后收拾 |
| `src/main-process/table-file-processing/progress-meter.js`（新） | 总进度、速度与剩余时间 |
| `src/main-process/thread-budget-admission.js`（新）、`table-file-processing/run-admission.js`（新） | 按可用内存选档的公共实现（从 `vcc-financial-op-import-admission.js` 移出）；本模块的额度与名称 |
| `src/main-process/execution-descriptors/table-file-memory-profiles.js`（新） | 三个档位的额度 |
| `src/main-process/segmented-workbook-streams.js`（新） | 让 ExcelJS 的工作簿写出器写进分段 ZIP |
| `src/main-process/toolbox-output-writer.js` | 可选入参 `rowProjector`、`segmentedOutput`、`scanSheet`、`onSheetVerified`，不传时行为不变 |
| `src/main-process/table-file-processing/{worker,service}.js` | 按任务分派；选线程数、退回单线程、写执行记录 |

## 3. 直接生成行文字（R1）

- `createToolboxOutputWriter({ rowProjector })` 只由本模块传入，值是 `createRowProjector()` 的结果。表头、列宽、分页命名、工作簿骨架、附加的数透 sheet 仍由 ExcelJS 生成。
- `rowProjector` 算出一行的取值、长度检查与各格的文字，与写进哪个文件无关；同一行要写进合并文件和分组文件时只算一次。
- 样式登记的顺序与原来相同，只把「建 ExcelJS 行 → 提交」换成「拼文字 → 写进同一个工作表流」。
- 单元格样式不完整、不能共享编号，或列号不是递增的行，走原来的 ExcelJS 路径。

## 4. 多线程的数据流（R2）

```
协调线程                                   处理线程（2～6 个）
打开文件、核对表头
解压 / 读文件，切成约 1 MB 的块  ──块──▶  解析、公式检查、分组、字段格式、数透部分累计
按块的先后分配行号与样式编号    ◀─行数──  报每个输出的行数、新出现的样式
                                ─起始行号▶ 生成行文字并压缩
按块的先后写进各输出文件        ◀─片段──
```

- 每个处理线程最多同时拿 2 块，读入方按此暂停解压，内存有上限。
- 分配与写出都按块的编号进行，所以行的顺序、行号、样式编号与单线程一致。
- 一块跨过每表行数上限时，按起始行号切成两段，分别写进两张表。

### 4.1 xlsx 切块

- 每块的内容 = 该 sheet 真实的 `<sheetData>` 之前的部分（含 `<cols>` 与命名空间声明）+ 若干整行 + `</sheetData></worksheet>`。处理线程用同一个 `scanXlsxSheet` 解析，严格检查不变。
- 行以外的部分（开头接上真实的结尾）由协调线程另外扫描一遍，结构检查不减少。
- 不能安全切块、退回单线程的情形：`<sheetData>` 之前或行之间出现 `<!`（注释、CDATA）、处理指令，标签带前缀，不是 UTF-8，块的第一行没有行号，`<sheetData>` 之前超过 512 KB，很长一段里没有可以切开的行。
- 开始之前先把每个文件每张工作表的开头试切一次，免得处理到一半才发现、前面都白做。
- 表头由协调线程用现有扫描器找到（读到表头即停）；处理线程忽略行号不大于表头行的行。
- 协调线程核对跨块行号严格递增；不递增时退回单线程，由原代码给出准确的报错。
- 共享字符串由协调线程载入一次（同时做大写 `_XHHHH_` 的检查）：不超过 8 MB 时直接交给各处理线程一份，更大的写到临时文件，处理线程只读打开。

### 4.2 csv 切块

- `"` 出现次数为偶数处的换行一定在引号外，切在那里与整份解析的结果相同。直接在字节上数 `0x22` 与 `0x0A`。
- 错位核对、编码与引号的报错依赖行的先后，由一个处理线程按原代码把整份文件顺序读一遍（不写出）。它的结论与各块的报错按行号比先后，只报最靠前的一处。

### 4.3 样式编号

处理线程按「输出文件 + 来源样式 + 数字格式」记样式，遇到没见过的就连同首次出现的位置报给协调线程；协调线程按块的先后、用原来的登记函数分配编号。样式数量超限时在登记那一刻报错，出错的行与单线程相同。

### 4.4 数透与统计

- 每块各自累计，协调线程按块的先后合并，行键、列键保留首次出现的顺序。
- 合并后会触发上限的那一块，改用现有代码逐行累加，上限判断与提示不变。
- 未命中组合、「未转成数字」按块的先后合并。

### 4.5 报错、取消与异常

- 只报最靠前的一处：处理线程把一块里出错之前的行照常处理完，协调线程按块的先后处理结果，先遇到的就是最靠前的。
- 与单个单元格有关的读取错误直接报出。文件结构上的错误，用原来的读法把这一份单独读一遍：读不了就照它的说明报，读得了才说明只是不能分块，整批退回单线程。
- 取消用共享标记，各线程在批与批之间检查；回读核对时每核对完一张工作表也检查一次。
- 处理线程异常退出（如内存不足）、写出的内容核对不上、行数不守恒：清掉已写的内容，退回单线程重跑，避免原来能处理的文件变得不能处理。
- 协调线程自己异常退出时，由主进程（`parallel-run.js`）删掉它报过的「.处理中」文件夹。
- 退回单线程之前，先等全部线程退出、归还内存额度。
- 任何失败都删除整个「.处理中」文件夹。

## 5. 分段写 ZIP

- 条目的头、数据描述、中央目录与现在使用的 `archiver` 写法一致；只在大小或偏移超过 4 GB 时写 ZIP64 字段。
- 工作表条目 = ExcelJS 写出的头（含表头行）+ 各块片段 + ExcelJS 写出的尾，按预定位置排队，前面的没到就先不写。

## 6. 并行回读（R3）

- 每个输出文件的结构检查、样式数量核对、前后两次 SHA-256 不变；各工作表的逐行核对分给处理线程，各自打开文件扫描。

## 7. 内存与线程数（R4、R5）

- 申请、等待、归还的做法从 `vcc-financial-op-import-admission.js` 移到公共的 `thread-budget-admission.js`，两边各自只定额度与名称；临时目录沿用 `vcc-financial-op-worker-temp.js`。
- 三个档位登记在 `execution-descriptors/memory-profiles.js` 与 `memory-qualification.json`，额度见 `spec.md` §6。
- 线程的堆上限：处理线程 128 + 32 MiB，协调线程 224 + 32 MiB。
- 会突然变大的几处各有上限，超出就改用一个线程，不等线程把堆用完：

| 内容 | 上限 | 位置 |
|---|---|---|
| 一块展开后的文字、数透行键 | 估算 32 MiB | `chunk-worker.js` `MAX_CHUNK_BYTES` |
| 数透表累计，加上 csv 的汇总文件 | 估算 160 MiB | `parallel-engine.js` `PIVOT_MEMORY_BYTES` |
| `styles.xml` | 4 MiB | `parallel-engine.js` `MAX_STYLES_BYTES` |

- 资源清理顺序：处理线程关闭文件并退出 → 协调线程关闭共享字符串并退出 → 主进程删除临时目录。

## 8. 进度与执行记录（R6、R7）

- 读完全部输入算 1 份工作，xlsx 的回读核对另算半份（实测回读耗时是读取与写出的 0.35～0.66 倍），csv 不回读。总进度 = 已做的份数 ÷ 总份数，剩余时间按到目前为止的平均快慢推算。
- 已读的比例：xlsx 按各张可见工作表解压后的大小，csv 按字节，再按各文件的大小加权。读取器的批回调（`afterBatch`）多带这个比例，其他调用方不用它。
- 已核对的比例按工作表推进，写出器每核对完一张通知一次。
- 快慢从处理到第一批数据算起，满 5 秒才显示，不含打开文件、载入共享字符串的时间。
- 执行记录的 `detail_json` 追加 `performance`：线程数、平均速度、只用一个线程的原因，不改表结构。平均速度按整个运行时间算，含等待内存与改用一个线程之前的时间。

## 9. 测试

- 新旧对照：v3.2.37 的写法（不开直接生成）、新单线程、2 / 4 / 6 个处理线程，逐条目比较。
- 随机对照、改坏验证、异常路径、ZIP64，见 `spec.md` §7。

## 10. 决策与偏离

| 编号 | 决定 | 依据 |
|---|---|---|
| D1 | 处理线程只计算，写文件都由协调线程做 | 每个输出文件只有一个写入方，顺序由它保证 |
| D2 | 停止线程时先设取消标记、关端口，10 秒后仍不退出才 `terminate()` | Node 22、24 实测：线程正在加载代码时被强行结束，或堆很小时用完，整个进程可能中止（SIGABRT）。只关端口让线程自己退出没有这个问题 |
| D3 | 提前按估算退回单线程，不靠线程报「内存用完」 | 同上。真的用完时多数情况能正常报错并退回，模拟 480 次都没有中止进程，但不能保证 |
| D4 | 没有压缩的 xlsx 条目先接到 `PassThrough` 再逐段读取 | yauzl 给的流读到末尾时不通知逐段取用的一方，会一直等下去 |
| D5 | csv 的错位核对由一个线程专门做，期间不分给它别的块 | 核对必须从头到尾按顺序读；和别的块轮流做会拖慢这份文件，其余线程都得等 |
| D6 | 样式预算超限的说明，多线程只写位置，不带整格内容 | 样式由协调线程登记，那里只有位置；内容照样能按位置找到 |
| D7 | 同一块 csv 里，编码错误与某一行的错误挨得很近时，报编码错误 | 编码按块检查，块内不再细分先后。两处都要用户处理，先报哪一处不影响结果 |
| D8 | 直接生成行文字后，写出器的 `warningSummary` 不再计数 | 本模块一直不显示它；工具箱不走这条路径 |

与 `spec.md` 的差别：无。
