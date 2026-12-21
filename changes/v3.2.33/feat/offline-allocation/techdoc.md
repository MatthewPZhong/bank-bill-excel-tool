# 线下调拨单制作 TechDoc

口径以同目录 [spec.md](spec.md) 为准，本文只写实现。基线：正式标签 `v3.2.32`（`336c0e8f`）。

## 1. 总体做法

独立模块，不在网银账单代码里加分支：网银的 `buildMappedRows` 与映射弹窗和余额、大账号、拆分合并绑得很深。只复用其中的纯函数与子弹窗。

| 层 | 文件 | 职责 |
|---|---|---|
| 定义 | `src/backend/offline-allocation/definitions.js` | 20 列、列分类、固定选项、取值方式、模板文件标识 |
| 取值 | `src/backend/offline-allocation/values.js` | 日期、金额规整（十进制文本，不经浮点运算） |
| 单元格 | `src/backend/offline-allocation/source-cell.js` | 读取值与读取器的逐格标记 → 取值状态（数值、显示文本、读不出、账号无法确认），过滤与映射共用 |
| 版面 | `src/backend/offline-allocation/header-layout.js` | 账单里有没有另一段与模板不同的表头、有没有没读取的内容、csv 有没有多出来的列 |
| 设置校验 | `src/backend/offline-allocation/mappings.js` | 映射、特征值、过滤规则、账户映射的规整与校验；保存、导入模板文件、生成前共用 |
| 生成 | `src/backend/offline-allocation/row-builder.js` | 一份账单 → 调拨单行、阻断问题、提示；不落库不写文件 |
| 仓储 | `src/backend/database/offline-allocation-repository.js` | 六张表与修订号 |
| 服务 | `src/main-process/offline-allocation/service.js` | 模板、导入预检与提交、导出、数据管理、原始账单文件 |
| 写出 | `src/main-process/offline-allocation/workbook-writer.js` | 按模板列宽写 xlsx，写后读回核对 |
| 界面 | `src/renderer-offline-allocation.js`、`src/renderer/dialogs/offline-allocation.js`、`src/styles-offline-allocation.css` | 主面板与数据管理；模板、命名、映射、账户映射弹窗；样式 |

## 2. 存储

主 SQLite，`ensureOfflineAllocationSupport` 幂等建表：

| 表 | 内容 |
|---|---|
| `offline_allocation_state` | 单行，`revision`。模板、映射、数据的每次写入都加 1；账单提交、模板文件导入、模板【更新】、删除原始账单带着预检（读取）时的修订号，不一致报 `state-changed`；改名、保存映射等直接写入，只有一个窗口，靠弹窗互斥 |
| `offline_allocation_templates` | 名称（不分大小写唯一）、表头、表头标识（唯一）、特征值、过滤规则、日期格式 |
| `offline_allocation_mappings` | 每个模板每个字段一行：取值方式、来源（JSON）、固定值 |
| `offline_allocation_account_mappings` | 每个模板的「网银账单账户号 → 中台账户号」 |
| `offline_allocation_source_files` | 原始账单元数据：文件名、SHA-256（唯一）、大小、模板名快照、导入时间、行数、批次 |
| `offline_allocation_rows` | 20 列文本、来源文件、来源行号、批次内序号、行内容键 |

账单正文在 `{userData}/offline-allocation/source-files/<sha256>.<扩展名>`，导入中的文件在同级 `staging/`。删除模板不影响已生成的数据（来源文件只记模板名快照）。

对账批量数据不进主库的规则不受影响：这里存的是用户要长期查看的调拨单成品（每周几十到几千行），性质同 Amazon Inbounds 单据。

## 3. 导入

1. 每个文件限大小读入，写到 `staging/`，后续解析与入库用的都是这一份，读取期间原文件变化不影响结果。
2. 按表头识别模板（`matchFileToTemplate`，与网银同一函数）。识别不到、命中多个、同一次选了两份相同内容：整批失败，逐个列出。
3. 逐行取值；有阻断问题整批失败，列出文件、行号、列名、原因（明细有上限，总数照实写）。
4. 与库里比对：相同 SHA-256 → 需要确认替换；相同行内容键（20 列完全一致，含同批文件之间）→ 只提示。
5. 返回 `importToken`。没有要替换的由界面直接提交，有则先弹确认。
6. 提交：核对修订号 → 逐个核对暂存文件并把核对过的内容存入 `source-files/` → 一个事务写库（先删被替换文件的行）→ 清理无引用文件。取消、过期（30 分钟）、首次使用时清理暂存。

读取用余额校验同一套核对信息（`readers.js`）：`keepCellMarkedRows` 保留只有错误值的行，并给出有单元格读不出的表头（`suspectHeaderRowNumbers`）；`includeHeaderRows` 给出整行表头查重名；`onWorkbookRows` 给出整张表的行，用来找另一段表头、核对 csv 列数。

找另一段表头不用读取器的 `headerLayoutRowNumbers`：它按「出现两个以上模板列名」判断，是给余额校验定的，用在这里既漏（列名全换）又误拦（类型 Debit、说明 Fee 的交易行）。改看映射到日期、金额的列里写的是不是认不出的文字；行数组从工作表有内容的第一列起算，列下标按它折算，不是从 A 列起算。`isStandaloneSummaryLabel` 从余额校验移到 `file-service/common.js` 共用，判断不变。

入库前再核对一次 SHA-256，存进去的就是核对过的那份内容，暂存文件之后再被改也不影响已有原件。重新选文件时，上一次没确认的预检随即作废；更早开始、更晚读完的预检按已过期返回。

读取器把有公式的格统一标成 `unknownFormula`，计算结果是错误值的与没有计算结果的分不开。`readers.js` `markFormulaErrorCells` 给前者另附 `formulaError`（只在 `includeTextSourceMarks` 时），原有标记不变，余额校验、网银账单不看这一项。

读取器不提供「这一格是不是公式」，所以金额的浮点尾差按固定的小数位数判断（`values.js` `NUMBER_TAILS`），不区分公式与数值。文件原文与读到的数值按 `losesDigits` 逐位比较。

csv 的列数按文件里实际的列数算（`inspectCsvColumns`）。数字被逗号拆开的识别在 `file-service/csv-split-number.js`（`createSplitNumberCheck`），与表格文件数据处理共用，第 3 轮重写：

- 千分位、小数逗号分开看。每一行先找出能拼回去的相邻几格（千分位逐格往右拼，最多 7 段，中间段全 3 位或全 2 位；小数逗号的前一格是没有多余前导零的整数），每种拼法是这一行的另一种读法。写了引号的列（`quotedColumns`，由引号核对顺带给出）不会是被拆出来的。
- 只逐种列出落在用到的列（金额、账户、币种）及以前的拼法，之后的格照原样接上，另算最多还能拼掉几格、其中能不能拼出不全为零的数（第 4 轮；原先列出整行的拼法、最多 32 种，后面几列三位数两两都能拼时名额先被用完，前面金额的拼法没看到）。超过 128 种的行只提示，不当成多出列的来历。用显式栈逐格往下走，不递归（一行上万列时栈溢出，第 4 轮）。
- 读法要说得通：金额列是金额、空白或占位符；账户列不能是拼出来的；币种列不能丢掉原来认得出的币种；小数逗号的读法里没拼的金额不带小数点（同一份文件不会两种小数写法都用）。金额列读到 `00` 这样带前导零的尾巴、或币种列由不是币种变成认得的币种时算有把握，不受最后一条限制。金额列读到没拼过、带前导零的整数（`0000100`）的读法只算没把握：最多提示，不算多出列的来历（第 4 轮；原先一票否决，补零写的金额被漏判）。拼回去以后金额、账户、币种列的值都没变的，不算。
- 比表头多出空列的行：都有一种拼法正好吃掉多出的列（小数逗号的还要拼在金额上、有把握，或文件里有加了引号的小数逗号数字；拼出来的不能全为零）时，多出的列就是这么来的，这些行都不生成。比表头少列的行不参与这一条，也不参与各行多出的列数是否一致（第 4 轮）。
- 其余的行拿没有拼法的行做参照，比较各列的内容种类（空白、数字、日期、文字）。千分位拿不准就提示；参照行 20 行以上、照原样读明显更一致，或看得出导出程序只给含逗号的格加引号而拼回去并不更一致时不提示；照原样读更一致、只是参照行不够的，算没把握。小数逗号要拼回去明显更一致、有把握，或没有参照行（每一行有金额的都像）才提示；没有参照行、拼的不是金额列自己（前一列被拆开、后移的金额是整数），而拼回去以后金额列都有数的，算没把握，也提示（第 4 轮）。多出列、又有把握的行不生成，其余提示。
- 逐行只留分组计数（同样内容种类的行归一组，最多 10000 组，超出的按有把握算），不留原文。表格处理的 60 万行流程测速 1.95 秒 → 2.08 秒（检查本身约 0.5 微秒一行）。

用知道真值的随机 csv（11 种表头、8 种数字写法、6 种加引号习惯、5 种行末空列写法，各 2 万份 × 3 组）核对：写法统一的文件里读错又没拦没提示的从每 2 万份 3–4 份降到 0；没有读错、金额认得出的文件被拦下的从 57–70 份降到 25–32 份，被提示的从约 420 份降到约 260 份。各列小数写法不同的文件仍有每 4000 份 1–2 份漏判（见 spec 第 5 节「看不出来的」）。第 4 轮后重跑三组：写法统一的文件漏判仍为 0，被拦下的与第 3 轮相同，被提示的约多 0.2%（每一行金额都是一两位整数、前面紧挨着数字列的文件，看不出真假，backlog B333）。

csv 的引号由 `file-service/csv-row-parser.js` 的 `inspectCsvQuotes` 在解析前核对（读取选项 `rejectAmbiguousCsvQuotes`，默认关闭，只有本模块打开；网银账单等其他调用方读法不变）。只拒绝会吞掉逗号或换行的引号，判定写在该文件的 `onQuoteError` 注释里。查不出的一种：没关闭的引号恰好在后面某一格的末尾「关上」，按 csv 语法完全合法，行数会少。

xlsx 的数值原文核对不了时，读取器给 `numberLiteralUnverified`（工作表的写法异常，逐格对不上坐标或原文不是数字），`source-cell.js` 据此按「读不出原文」处理。实测 SheetJS、ExcelJS 写出的文件（含公式、共享与数组公式、条件格式、批注、合并单元格、带前缀的命名空间、Strict 格式）都没有这个标记。扩展名是 .xls 的逗号分隔文本由 SheetJS 补成一样宽，列数不可用，直接拒绝（`isCommaSeparatedText`，分隔符的判断与 SheetJS 相同）。原生日期格（`t="d"`）的原文不是数字，同样会带上这个标记，按读取层换算出的序号（`isoDateCells`）认出来后去掉这个标记、改附 `nativeDate`：只能当日期用，映射到金额、账户时不论数字格式是什么都按「是日期」拒绝（第 3 轮；第 2 轮放宽时常规格式的原生日期被当成金额写出）。

日期格式的数值由 `markNumberDisplayTextCells` 附 `dateNumberFormat`，`source-cell.js` 据此不当成金额、账号；显示的文字恰好等于数值（`d` 格式的 18）时同样附上，只是不附 `numberFormatText`，余额校验看不到变化。分段格式只看这个数值实际用到的那一段（`xlsx/number-date.js` `numberFormatSectionsFor`：正数、负数、零各一段，前两段可带条件；带条件又有段没写条件时两种取法都算），会计格式只有零值一段写成时间的，正数金额照常（第 3 轮）。读取库有两处给不出显示文本或格式代码，另附 `numberFormatUnrendered`：年月日用点分隔的格式（`dd.mm.yyyy`）与 `000,000`，它格式化时报错；中文版 Excel 的「12月1日」等内置格式在文件里只有编号（27–36、50–58），它用 `12/1/26` 代替，按这个样子认。xls 里 32–36 号（「12时30分」等）它当成常规格式，认不出来。这些都是附加的标记，余额校验、网银账单不看。

模板文件：导入按 UTF-8 严格解码，坏字节直接报错；`assertIntactText` 要求名称、表头、来源、固定值、账号都是字符串。导出的都是规整过的设置，导入时再规整一遍应原样不变：名称、表头、映射、特征值、过滤规则、账户映射任一项规整后与文件里的不完全相同（缺了特征长度等字段、多了空格、空条件、空账户映射行），整份拒绝、要求重新导出（第 3 轮；原来缺了特征长度时按默认值补齐，「12 001234」的账号会变成 12）。上限 `MAX_TEMPLATE_FILE_BYTES`（50 MB）导出与导入共用；账户映射的条数没有限制，50 MB 约合 50 万条（20 位账号实测 10 万条 9.8 MB）。

只读第一个工作表；工作簿有多个工作表时再读一次其余各表，有内容的列进提示（`source-preview.js` `listUnreadSheets`）。日期按列记录「只能按相反先后读」与「两种都读得通」的行，两者同时出现才提示（`values.js` `dateOrderOf`）。

模板表头不能与已有模板完全相同（首尾空列不计），否则导入时分不开。

## 4. 导出

金额写数值，其余写文本；写前核对数值能被 Excel 原样保存，写后读回逐格核对，不一致就报错、不留文件。先写临时文件再改名。

## 5. 界面与共用子弹窗

`configuration.js` 的规则设置、日期格式、特征值管理、逻辑取值四个子弹窗加入工厂导出；特征值保存改为可传入的函数，默认仍走网银接口，网银行为不变。

弹窗工厂由 `renderer.js` 组装后以 `createDialogs(kit)` 交给控制器；`configuration.js` 的函数逐个放进 `ui` 注入，不打包成一个对象——打包后 `scripts/architecture/renderer-contracts.js` 解析入参时会无限递归，也核对不了用了哪些函数。两个边界登记在 `architecture/boundaries.json`：`renderer-offline-allocation`、`renderer-dialog-offline-allocation`。

选文件记住的位置：模板与账单共用 `offline-allocation`，模板文件（JSON）用 `offline-allocation-template-file`。币种映射表缺失时导入直接报「未找到币种映射表」，不按「文件为空」提示。

数据管理沿用 Amazon Inbounds 单的结构；滚动续载先核对页面仍是当前这一版，避免切换分栏后旧页面继续加载。

## 6. 验证

- 单测：`tests/unit/backend/offline-allocation/`、`tests/unit/main-process/offline-allocation/`、仓储与迁移。
- 集成：`scripts/integration/offline-allocation-pipeline.js`。
- 界面：renderer lifecycle、面板对齐、临时数据目录实测截图。
- `npm run release-check`。
