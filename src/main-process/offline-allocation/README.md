# 线下调拨单制作

v3.2.33 新增，给 Payment 同事用：导入银行渠道账单，按模板映射生成固定 20 列的线下调拨单，导出后上传中台。需求、决定与口径见 [spec](../../../changes/v3.2.33/feat/offline-allocation/spec.md)，实现细节见 [TechDoc](../../../changes/v3.2.33/feat/offline-allocation/techdoc.md)。v3.2.34 加了调拨策略表，见 [spec](../../../changes/v3.2.34/feat/offline-allocation-strategy/spec.md) 与 [TechDoc](../../../changes/v3.2.34/feat/offline-allocation-strategy/techdoc.md)。

模块 id `offline-allocation`，默认不启用，由用户在功能收纳里打开。模板、账户映射、调拨策略表、模板配置与网银账单各存各的。不接存档中心、Task Run 与恢复参与者。

## 职责

| 位置 | 职责 |
| --- | --- |
| `src/backend/offline-allocation/definitions.js` | 20 列表头、列分类、固定选项、取值方式的唯一定义。给某列加固定选项只改这里 |
| `src/backend/offline-allocation/values.js` | 金额（十进制文本）、日期取值，日、月先后的判断 |
| `src/backend/offline-allocation/source-cell.js` | 单元格的取值状态：数值、按格式显示的账号、读不出、账号无法确认；过滤与映射共用 |
| `src/backend/offline-allocation/header-layout.js` | 找出与模板不同的另一段表头、没有读取的内容、csv 多出来的列 |
| `src/backend/offline-allocation/mappings.js` | 映射、特征值、过滤规则、账户映射、调拨策略表的规整与校验；保存、导入模板配置、生成前共用 |
| `src/backend/offline-allocation/row-builder.js` | 一份账单 → 调拨单行、整批不生成的问题、提示；不落库不写文件 |
| `src/backend/offline-allocation/source-preview.js` | 【查看】原始账单；找出没有读取但有内容的工作表 |
| `src/backend/database/offline-allocation-repository.js` | 主库七张表的读写，一次写入一个事务，带修订号核对 |
| `file-store.js` | 原始账单的暂存、核对 SHA-256 后入库与取回、清理 |
| `workbook-writer.js` | 按 `assets/线下调拨单.xlsx` 的列宽与样式写出，写后读回逐格核对。模板文件在「设置 → 模板文件」登记为由程序生成，可查看、不可替换 |
| `service.js` | 编排：模板、导入预检与提交、导出、数据管理 |
| `src/main.js` `registerOfflineAllocationHandlers` | 27 个 IPC；选文件与另存为的系统对话框都在主进程弹，渲染层不传文件路径 |
| `src/renderer-offline-allocation.js`、`src/renderer/dialogs/offline-allocation.js`、`src/styles-offline-allocation.css` | 主面板与数据管理；模板管理、命名、映射、账户映射、调拨策略表弹窗；样式 |

## 存储

- 主 SQLite `offline_allocation_*` 七张表：修订号、模板、映射、账户映射、调拨策略表、原始账单元数据、调拨单行。
- 原始账单整份存 `{userData}/offline-allocation/source-files/<sha256>.<扩展名>`，导入中的文件在同级 `staging/`。没有元数据的文件在每次导入、删除后清理；删不掉（被占用）的留到下次打开软件首次使用时再清，删除时会告知。
- 全模块共用一个修订号，模板改动也会加 1。预检后有任何写入，提交时整体拒绝并要求重新导入。

## 口径（资金相关）

- 一行账单出一行调拨单，付款、收款两侧都从同一行取值，软件不判断收付方向，也不配对。账单里的转入行、合计行由用户用「过滤账单」去掉。
- 日期、金额认不出（日期格式的单元格、原生日期格不当成金额、账号；分段格式只看这个数用到的那一段），或单元格读不出原文：整批不生成，提示到文件、行号、列名。其余可疑情况照常生成并提示，完整列表见 spec 第 5 节。
- 金额全程按十进制文本处理，写出时核对 Excel 能精确保存；存成数值的金额按 8 位以内小数认，后面的浮点尾差去掉，说不准的不生成。账户号、流水号写文本，前导零与长数字不变。
- 过滤之前先看映射到日期、金额的列，写着认不出的文字就当成另一段表头，整份不读；csv 有的行比表头多出列（各行末尾统一多出空列、又不像有数字被拆开的除外）、引号没有关闭或写在文字中间又夹着逗号与换行、扩展名是 .xls 的逗号分隔文本同样不读。不按错位的列取值，代价是会多拦一些账单。
- 只有文字的行（如末尾的打印说明，v3.2.37，[spec](../../../changes/v3.2.37/feat/template-config-data-delete/spec.md) §4）：整行没有日期、数字、金额，金额取自的列（含特征值来源列）与按特征值取日期的来源列都是空的，没有错误值或读不出的单元格，才过滤并在提示里列出行号与文字（`header-layout.js` `textRowKindOf`）。文字填满半行以上、按特征值又取不出金额和日期的不过滤：可能是另一段表头，整批不生成。在上一条的另一段表头检查之后判断，那条检查不放宽：放过换了列序的表头会让付款、收款账户取反。
- xlsx 里数值的原文核对不了（工作表写法异常）时按读不出处理，不用读取库猜出来的数。固定值里的日期序号一律按 1900 日期系统读，不随账单变。
- 数值账号按单元格显示取值（补零、分段），显示与数值对不上、或读不出显示成什么样的不生成。
- csv 列数对得上、但有数字像被逗号拆开、拼回去以后金额、账户或币种列会变时，照常生成并提示核对；判断是把可能拆开的几格拼回去，看哪种读法与表头、与别的行更对得上（`file-service/csv-split-number.js`，与表格文件数据处理共用，已知限制见 backlog B333）。
- 导入的模板配置里账号写成数字、编码损坏、含空字符或缺内容的，整份不导入；版本 1（v3.2.33 导出）却选了「取调拨策略表」的同样不导入；文件里的设置规整一遍后与原样不完全相同的（缺字段、多了空格等）同样不导入，要求重新导出。
- 只读第一个工作表。其余工作表有内容时提示，不合并读取。
- 账户映射「网银账单账户号 → 中台账户号」按去掉空格后的整个账号匹配，查不到保留原值并提示；固定值不查映射。
- 调拨策略表「付款账户 ↔ 收款账户」每个模板一份，只有两个账户列能选「取调拨策略表」：用另一侧最终写出的账户（账户映射换算之后）去掉空格后查，查到的原样写出，查不到留空，并逐个账户列出行号。用来查的一列有重复、两侧都选、另一侧没设映射的拒绝保存；策略表为空时整份账单不生成。
- 账户映射、策略表、固定值里不收空字符（NUL）：Electron 自带的 SQLite 读回来会截断，系统 Node 不会，单测看不出来。旧版本已经存进库的，账户映射与固定值按字节整段读出（仓储 `fullText`），保存、制单与导出模板配置时拦下。账单原文里的还没有处理，见 backlog B347。
- 调拨单的账户在导入时定下来，之后改账户映射或策略表不影响已生成的行，要重新导入账单。
- 同内容（SHA-256）的文件再次导入，确认后替换上次的行；不同文件出现 20 列完全相同的行只提示。
- 数据管理整批删除（v3.2.37，同一 spec §3）：`deleteData` 删当前栏在所选日期与查询条件下的全部数据，在事务里核对修订号与条数，对不上整体拒绝；日期、查询词缺失按请求无效拒绝。删调拨单行后重算原始账单的行数，删原始账单连同它生成的行与存档文件。
- 活动日志只写文件数与行数，不写账号、金额与单元格内容。

## IPC

channel 前缀 `offlineAllocation:`，preload 命名空间 `window.desktopApi.offlineAllocation`。登记在 `task-policy-registry.js` 与 `legacy-task-policies.js`：查询类（`state`、`template:list`、`data:list-rows`、`data:list-files`、`data:preview-file`）为 read-only-query；预检与放弃类（`*:prepare-*`、`*:discard*`）为 staging-preflight-only；其余 16 个写入与导出为 support-action。

## 验证入口

- 单测：`tests/unit/backend/offline-allocation/`、`tests/unit/main-process/offline-allocation/`、`tests/unit/renderer-offline-allocation.test.js`
- 集成：`node scripts/integration/offline-allocation-pipeline.js`
- 界面：`node scripts/test-renderer-lifecycle.js offline-allocation`、`npm run verify:main-panel-alignment`、`scripts/smoke/offline-allocation.js`（随 `npm run smoke`）
- 人工：用一份真实或脱敏账单生成调拨单，核对两侧账户、金额、币种后试传中台
