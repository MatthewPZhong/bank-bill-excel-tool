# XLSX 公共基础设施

本目录持有 XLSX 解析机制；业务 adapter 选择 reader、sheet/row 策略、资源预算与业务错误映射。调用方取得 workbook 后负责在 `finally` 中 `await close()`。当前实现来自 v3.2.9 的机制提取，未改变格式容忍规则，也未改善 legacy 的全量内存问题。

## 入口与能力

| 实际入口 | 能力与限制 | 调用责任 |
| --- | --- | --- |
| `legacy/streaming-xlsx-reader.js` | `readXlsxStreamed`、行/cell/XML helper；完整 ZIP Buffer、JSZip 和 SST 全量加载，worksheet 行扫描流式（缺省 sheet1.xml，`sheetEntryName` 可指定路径；`singleSheetFallback` 在包内只有一个 worksheet 时改读它）；正整数 maxRows 才截断，返回 `{rowCount,truncated}` | 业务保留 colCount、maxRows、手写投影；onRow 同步调用且忽略 Promise 返回值 |
| `legacy/entry-size-preflight.js` | 对实际读取 worksheet 和 SST 做 2^31 字节预检；确定超限报 XLSX_ENTRY_TOO_LARGE，预检自身失败保持旧放行分支 | 调用方传入真实 sheetEntryNames；不扩大到未读取页 |
| `xlsx-sheet-scanner.js` 的 `rowCallbackLimit` | 只把前 N 行交给 `onRow`；之后的行照常严格解析、解码、校验样式并计数，在无 `onCellLexical` 与行字节预算时不构造冻结行 / 单元格对象 | 只看前几行的调用方使用（写后复核只取表头）；需要逐行模型的调用方不得设置 |
| `xlsx-sheet-scanner.js` 的 `afterBatch` | 提供时把解压块分成 1024 字节的小段喂给解析器，每段之后调用一次（不提供时整块一次写入）；返回 Promise 时暂停解压流到它完成（拒绝或同步抛错使扫描以该错误失败），返回空值时不暂停；钩子未完成时流的 `end` 等它，扫描不会先于钩子结束。`onRow` 仍必须同步 | 写出端需要让读取等待落盘时使用（工具箱导出 / 合并的写出反压）；不提供时行为不变 |
| `xlsx-sheet-scanner.js` 的 `onSourceBytes` | 提供时把解压出来的每一段原文在解析之前交出一次，按先后、不重不漏；必须同步 | 需要核对读到的内容时使用（表格文件数据处理用几个线程时算校验值）；不提供时行为不变 |
| `rich-workbook.js` | `openRichWorkbook` 支持声明页（含隐藏页），默认 maxSheets=4096；`openSingleSheetRichWorkbook` 在 styles/SST 前拒绝非单声明页 | 保留 date1904、styles 与 lexical；onRow/onCellLexical 必须同步，thenable 拒绝；禁止并发 scan 和关闭后 scan。`allowStyleCountMismatch: true`（缺省不开启）：样式表各段登记的 `count` 与实际条目数不同时不拒绝，按实际条目认（WPS 另存的文件 `cellXfs` 会少登记 1 个）；越界的样式号、不成立的 `count` 仍拒绝。目前只有平盘对账的导入使用 |
| `shared-strings-provider.js` | Memory/Adaptive provider；公共缺省 64 MiB、LRU 8192；缺 entry 返回空内存 provider。可选 `directReadCacheBytes`：落盘后只缓存随机读到的值（见下文），不传时行为不变。可选 `keepLeadingBom`：落盘后取回的文字保留开头的 U+FEFF，缺省时会去掉（只有表格文件数据处理打开，其余见 backlog B402） | 业务显式传入有效预算与 tempRoot，null/undefined 差异保持原合同；`directReadCacheBytes` 与 `cacheMaxBytes` 不能同时指定 |
| `zip-reader.js`、`workbook-parts.js` | ZIP entry、workbook/relationships/metadata/SST 解析及原有限额；`openZipEntryReadStream` 复刻 yauzl 3.x 的 deflate 读取管线（错误转发、解压字节数断言及其报错数值），只把解压输出分块调到 64KB，供工作表扫描与 SST 流式读取 | Toolbox 任务装配保留在 `../toolbox-format/xlsx-pass.js`；升级 yauzl 时须重跑 `tests/unit/backend/xlsx/zip-entry-stream.test.js` 的对照 |
| `excel-text.js`、`ooxml-namespaces.js`、`number-date.js`、`model.js`、`style-registry.js`、`xlsx-sheet-scanner.js` | 文本、OOXML、日期/数字、模型、样式与 worksheet 扫描；Source/OutputStyleRegistry 均保留 | 不包含业务列映射、数据库、归档或发布策略 |
| `sheet-chunker.js`、`row-xml-renderer.js`、`segmented-zip-writer.js` | 把工作表按行切成块供几个线程分头解析；由行模型直接写出一行的 XML；把分别压好的片段拼成一个 ZIP 条目（合并 CRC-32、支持 ZIP64） | 只有表格文件数据处理使用。`sheet-chunker.js` 只认常见写法，其余抛 `XLSX_SHEET_NOT_SPLITTABLE`，由调用方改用顺序读取；工作表的开头用 `strict-xml-tokenizer.js` 核对过才切；读过的内容累计 CRC-32（`checksum`），由调用方与 ZIP 目录里记的比对；要与 `strict-xml-tokenizer.js` 的长度限制保持一致（超过 65,536 个字符的属性必须认得出来） |
| `strict-xml-tokenizer.js` | worksheet 扫描与 `loadToolboxSharedStrings` 的 XML 词法层；事件、命名空间、实体表与严格错误文案对齐 `sax.createStream(true, { xmlns: true })`（v3.2.16 起替换 sax 以提速），差异见文件头。可选快路径钩子让调用方整段接管能证明与逐事件处理等价的标记（工作表的 `<row …>`、简单 `<c>`，含 `<is><t>文本</t></is>` 这种内联文字；共享字符串的简单 `<si><t>`），其余一律回退逐事件路径 | 仅供上述两处热路径；改动须通过 `tests/unit/backend/xlsx/strict-xml-tokenizer.test.js` 的 sax 对照；扩大快路径接管范围须同步 `xlsx-sheet-scanner-fast-path.test.js` 的开 / 关对照（`scanXlsxSheet` 内部选项 `fastPath: false` 仅供该测试） |

允许依赖本目录、Node 标准库、既有 yauzl/sax/jszip；legacy 预检额外允许 `../file-service/common.js` 的错误类。不允许依赖 Toolbox、VCC 等业务目录、main-process、数据库或业务 writer/session。不要在本目录增加业务聚合 index。

## 预算、关闭和临时资源

模板文件表头读取（`main-process/template-resources/xlsx-header-reader.js`，v3.2.26 从已删的平盘导入逐字迁入）的 adaptive 由该文件常量显式传 64 MiB/8192，保留 preserveSstOnClose，strictClose=false；VCC workbook adaptive 64 MiB/8192、strictClose=false。它们未设置 cacheMaxBytes，不继承 rich 的严格关闭。

workbook-import-plan、system-op-importer、dataset-writer、review-validator 四点为 64 MiB/8192，未提供 cacheMaxBytes；均由 rich 固定 strictClose=true。VCC 导入的三处读取（workbook-import-plan、system-op-importer、workbook-reader 的明细读取）另开 32 MiB 随机读缓存，数值集中在 `../vcc-financial-op/reader-budgets.js`。覆盖参数及 tempRoot 沿用各业务 adapter，精确配置合同见 [G4 Spec §4](../../../changes/v3.2.10/codex/v3.2.10-shared-xlsx-infrastructure/spec.md)。

未跨预算不创建 spill。需要 spill 时必须提供非空目录，目录以独占 mkdir 创建，文件以 wx+ 创建并保存 dev/inode；不能接管既存目录、符号链接或其他任务目录。close 先关句柄，再核对登记文件和目录身份，仅 unlink 自有文件、rmdir 空目录；不递归删除。preserveOnClose 和 strictClose 保持不同语义。严格关闭失败保留资源和错误；重复关闭仍返回原错误。rich close 缓存 Promise，按 SST → ZIP 尝试全部关闭并汇总失败，构建失败也沿原链收口。

spill 读写按固定缓冲批量进行（v3.2.27 起，文件格式不变；[spec](../../../changes/v3.2.27/perf/xlsx-sst-spill-batch-io/spec.md)）：追加先进写缓冲，缓冲满或首次读盘前才写出，所以写盘错误在写出的时点报出；经 loadSharedStringsProvider 载入时，载入结束前写出全部缓冲（经 loadToolboxSharedStrings 的 onComplete，错误映射与 onValue 相同），打开成功即已全部落盘。顺序读取按块预读，随机读取只读一条；已预读的记录按预读时的内容返回，预读本身读不出来时退回只读被请求的那一条。每个落盘实例另占约 0.6 MiB 固定缓冲，不计入 memoryBudgetBytes 与 cacheMaxBytes。不保留的 close 直接丢弃未写出的缓冲；preserveOnClose 的 close 先写出，写不出时报错。

随机读缓存（`directReadCacheBytes`，缺省不开启）：共享字符串按首次出现的顺序存放，逐行读表时新值总是顺序出现，回头取的才是反复使用的旧值。开启后只有随机读到的值进缓存，预读窗口里的值不进，所以旧值不会被每行只出现一次的新值挤掉；跳过不多于 64 条仍按向前读处理，只读部分列时也能预读。容量按内容字节计费，分两代各占一半：当前代满了就整代变成上一代，上一代里命中的搬回当前代。取值、报错、落盘时机与文件格式都与缺省模式相同，`diskReads` / `cacheHits` / `cacheMisses` 供诊断使用。

几个线程一起读同一个文件时，共享字符串只载入一次：载入的线程在打开成功后用 `describeSpill()`（经 rich 打开的用 `describeSharedStringsSpill()`）取得临时文件的位置，其他线程用 `openSpilledSharedStrings` 或 `openRichWorkbook` 的 `spilledSharedStrings` 选项只读打开。各线程有自己的句柄、预读窗口和缓存，不能写入，关闭时不删除文件；文件仍归载入的实例所有，它必须等其他线程全部关闭后再关闭（Windows 上打开着的文件删不掉）。仍留在内存里时返回 null，由其他线程自行载入。

载入共享字符串途中，取消标记的读取（`cancelToken.cancelled`）可以抛错来中止，例如执行期内存检查；这类错误原样透出，不包装成「不是完整有效的 XML」。

公共 provider 只拥有自己登记的资源。强制 worker terminate 后的任务级回收仍归原任务所有者；不能扫描删除缺少任务归属证明的目录。资源收口不改变既有业务取消重检或真实退出屏障。

## 兼容入口与迁移

以下旧路径仅单向转发新实现：

- `xlsx-rich-reader.js`。平盘的 `position-reconciliation-import/shared-strings-provider.js` 已随 v3.2.26 平盘后端清空删除，架构配置中标为 retired。
- `big-table-import/zip-reader.js` 与前述六个 `toolbox-format` 叶子文件。

`toolbox-format/xlsx-pass.js` 仍是 Toolbox 装配，转发既有 workbook/relationship/SST helpers；不能整体退役。`toolbox-format/index.js` 的旧聚合导出保持兼容，生产机制消费者直接引用本目录，Toolbox 业务装配消费者仍引用本域。

旧函数、导出对象与错误 constructor 指向同一实现；PositionSharedStringsError、BigTableImportError、ToolboxXlsxFormatError 名称与 code 是历史兼容合同，不代表公共目录可以反向加载相应业务。

生产调用方按 L1/L2/S1/R1–R4/T1 及全仓搜索扩展清单迁移。测试和历史 scripts 可暂留旧入口；删除任何 shim 前须全仓（含 tests/scripts）引用归零、保留兼容证据并同步 G8 退役登记。新生产消费者必须走本目录，不得为图方便新增旧入口依赖。

`pending-import/streaming-xlsx-reader.js`、`pending-import/xlsx-size-preflight.js` 已在 v3.2.20 随「月度Pending数据核对」下线删除，G8 登记为 retired；全仓引用清点见 `tests/unit/backend/xlsx/legacy-compatibility.test.js`。

## 验证与当前规则

- reader 差异、非法关系、同步 callback、close/错误：`tests/unit/backend/xlsx/*-contract.test.js`、`legacy-compatibility.test.js`。
- 预算和调用链：`tests/unit/backend/xlsx/consumer-options.test.js`。
- 旧新 identity 与叶子闭包：`tests/unit/backend/xlsx/infrastructure-compatibility.test.js`。
- 资源归属：`tests/unit/backend/shared-strings-ownership.test.js`。
- 跨业务真实 XLSX / 私有临时目录 / 生产依赖方向：`scripts/integration/shared-xlsx-boundary.js`。

本分支没有 G8 正式检查器/配置，以上行为和边界检查独立执行；`ARCH-XLSX-INFRA` 和旧 API 新生产入边禁令的 G8 激活归后续集成负责。当前证据、兼容清点、G6 函数职责合并点、未执行平台验收及回退见 [G4 实施记录](../../../changes/v3.2.10/codex/v3.2.10-shared-xlsx-infrastructure/implementation-notes.md)。
