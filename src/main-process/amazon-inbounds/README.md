# Amazon Inbounds单管理

v3.2.26 新增。把 Amazon Inbounds 原始表（`PS-xxxxxx.csv` / `.xlsx`）加工成关联表（逐行编 Batch #、置入汇率、换算 USD），再从关联表取出本批结果表用于制单。需求与决策见 [spec](../../../changes/v3.2.26/feat/amazon-inbounds-management/spec.md)。

模块 id `amazon-inbounds`，默认不启用，由用户在功能收纳里打开。不接存档中心、不起 worker、不做使用统计，也不在「设置 → 模板文件」维护表头。

## 职责

| 位置 | 职责 |
| --- | --- |
| `src/backend/amazon-inbounds/definitions.js` | 三张表的表头、状态与数字格式常量 |
| `src/backend/amazon-inbounds/values.js` | 十进制文本规整、USD 换算、汇率校验、`Approved_On` 解析与 Excel 序号互转、Batch # 与 Ref、行指纹、界面显示格式 |
| `src/backend/amazon-inbounds/table-reader.js` | 读原始表（csv / xlsx）与回导的关联表（xlsx）：表头逐列全等、逐行校验，失败时给出文件与行号。xlsx 走 `src/backend/xlsx/rich-workbook.js` 的流式读取，csv 在本文件内按 RFC 4180 严格解析；两个入口都是异步的 |
| `src/backend/amazon-inbounds/conditional-number-format.js` | 标识列出现数值时，核对它们是否落在会改变数字显示的条件格式里（判定复用 `file-service/readers.js` 的 `conditionalNumberFormatAreas`）；工作表只读 sheetData 之外的部分 |
| `src/backend/amazon-inbounds/import-plan.js` | 原始表与库内数据的比对结论：全新 / 新旧混合 / 批内重复 / 已导入未制单 / 可重新制单 |
| `src/backend/amazon-inbounds/link-import.js` | 回导关联表按 Batch # 的差异：新增 / 修改 / 删除 / 不变、USD 与公式结果不一致的行数，以及每一行的来源认定与认不清时的冲突 |
| `src/backend/database/amazon-inbounds-repository.js` | 主库 `amazon_inbounds_*` 六张表的读写；每个写操作一个事务并核对修订号 |
| `service.js` | 编排导入、制单、重新制单、导出、数据管理、回导关联表、删除原始表；持有预检令牌与本次会话最近一次制单 |
| `workbook-writer.js` | 按三份模板的列宽、字体、数字格式与公式写出 xlsx（ExcelJS） |
| `src/main.js` `registerAmazonInboundsHandlers` | 17 个 IPC；选文件与另存为的系统对话框都在主进程弹，渲染层不传文件路径 |
| `src/renderer-amazon-inbounds.js` | 主面板四个按钮、两步汇率弹窗、数据管理三栏；弹窗用通用弹窗骨架（`.modal-card` / `.dialog-header` / `.data-table` / `.dialog-actions`，观感与资金对账数据处理的「链接表管理」一致），本模块新增的样式在 `src/styles-amazon-inbounds.css` |

## 存储

主 SQLite（`ensureAmazonInboundsSupport`，`CREATE TABLE IF NOT EXISTS`，每次启动执行）。这是长期保存的台账，不是单次运行的批量数据。

| 表 | 内容 |
| --- | --- |
| `amazon_inbounds_state` | 单行修订号；任何写入都加一，预检与提交之间据此判断数据是否变过 |
| `amazon_inbounds_raw_files` | 文件名、导入时间、行数、状态（`pending` 待制单 / `linked` 已制单） |
| `amazon_inbounds_raw_rows` | 所属文件、行序、8 列原值、解析后的时间、指纹（唯一） |
| `amazon_inbounds_runs` | 类型（`run` / `remake`）、汇率、Ref、行数、Batch # 起止、时间 |
| `amazon_inbounds_link_rows` | 关联表 13 列（金额、汇率、USD 为十进制文本），Batch # 唯一；内部带来源行、来源文件、运行 id |
| `amazon_inbounds_link_history` | 被覆盖或删除的关联表行快照（重新制单、回导关联表、删除原始表），没有界面；`raw_row_id` 记着快照那一行当时挂的原始行，用来把删掉的行认回去 |

结果表不单独存，由关联表查询得到：`payment_id = Ref-Batch #`、`seller_id = Seller ID`、`amount = USD`、`currency = USD`。

预检令牌（导入、重新制单、回导关联表）与最近一次制单只在服务内存里：令牌 30 分钟有效、用后即废、最多保留 4 个，到期即连同待写入的明细一起释放（不等下一次预检）；重启后【导出文件】不可用，历史数据从数据管理导出。

## 口径（资金相关）

- **USD** = `ROUND(INR ÷ 汇率, 2)`，四舍五入、远离 0，用整数运算求商，不经浮点（`usdFromInr`）。汇率须是正数、最多 8 位小数。金额为 0 或负数照常换算。
- **Batch #**：6 位数字文本的全局流水，下一个 = 关联表现有最大值 + 1，空库为 `000001`，超过 `999999` 时拒绝制单。不另存计数器，所以删掉末尾的行之后再制单会复用被删掉的号码。
- **Ref**：点【确认】汇率那一刻的本机日期 `YYYYMMDD`，同一次制单整批相同。
- **“一致”的判定**：7 个业务列全部相同（文本去首尾空格、金额按数值、时间按解析结果），不看首列序号和文件名。同一 `StatementNumber` 但其他字段不同的行算不一致。
- **导入**：所选文件里只要有一个表头不符或有一行校验不过，整批不入库。新旧混合、批内有完全相同的两行都阻断，明细列出各文件与之前导入的数据一致 / 不一致的行数（批内重复时同时列出重复的位置）。全部一致且都已制单才进入重新制单；还有没制单的只提示直接运行。
- **读文件的口径**（原始表与回导的关联表相同）：
  - xlsx 只读第一个工作表，按实际单元格读，不看文件声明的使用范围；1904 日期系统的工作簿拒绝。数值与日期取文件里的原文：金额取这个数的 15 位有效数字写法，前提是取完还是同一个浮点数（Excel 把 1.1 存成 `1.1000000000000001`，照常读成 1.1）；不是同一个数的拒绝（`numericLexicalLosesPrecision`）——可能是公式带出来的计算尾差（`=0.1+0.2`），也可能确实写着第 16 位以后的数字，两者分不开，大金额上只差一个浮点间隔就会改掉整分，提示用 `ROUND` 取整或重新输入。日期序号与 ISO 日期单元格都按文件里写的时刻取，秒以下先取到毫秒再四舍五入到秒（`millisecondsToSeconds`）：同一时刻不管用哪种写法，读出来是同一秒；都不经本机时区。数值写的标识与金额用同一个判定：是 15 位有效数字以内的数就取那个写法（Excel 存成 `1.1000000000000001` 的 1.1 与 csv 里写的 1.1 是同一个标识，指纹相同），不是的拒绝并提示把单元格改成文本——不取近似（只在第 16 位以后不同的两个标识不能读成同一个），也不照抄文件里的长写法（同一个数换个程序保存，写法就变了）。数值原文本身还得是这个浮点数的 15、16 或 17 位写法：比浮点数能表示的还长的原文（`500000000000000.01`）在转成数值时后面的数字就丢了，拒绝。
  - csv 必须是 UTF-8（带不带 BOM 均可）、按 RFC 4180 解析；不是 UTF-8、引号不成对、内容其实是工作簿的整份拒绝。
  - 模板列之外有内容的数据行不当成空行跳过，整份拒绝并指出行号。错误值、没有计算结果的公式不能用：出现在表头之外多出来的列里算多列，出现在原始表首列序号里也不当成空白；文本公式读出来是空的（结果为空，或文件里没存计算结果，读取器分不出来）同样不当成空白。读取是逐行的：先验表头，不符就当场停；每个数据行校验完就不再留着单元格，出错明细只留前 50 条。csv 每读完一条记录就处理一条，空行不占行数，超过行数上限当场停。
  - 金额、汇率、USD 最多 15 位有效数字，整数、小数部分各不超过 15 位（`values.js` `excelDecimalProblem`）：文本金额、数值单元格、制单算出的 USD 用同一个口径，保证入得了库的数写成 Excel 数值后读得回来。标识列（店铺、卖家 ID、单号等）是数值且带数字格式、显示值与数值不同（如 123 显示成 000123）时拒绝并提示改成文本；数值落在会改变数字显示的条件格式里、或条件格式核对不了时同样拒绝（release/v3.2.26 集成审查第 3 轮）。数值单元格是日期 / 时间格式的（Excel 把 `9-10` 自动变成日期，底下是日期序号）不当成金额、汇率、编号或标识，`Approved_On` 除外。
  - 文本要能原样存进 Excel 和数据库：不超过单元格的 32,767 个字符、不含 Excel 存不了的字符、不含空字符（U+0000，xlsx 里写作 `_x0000_`；数据库读回时会在这个字符处截断）、写出去再读回来还是原文（字面的 `_x0041` 后面紧跟回车这类组合不行，见 backlog B226），首列序号与文件名同样校验；不截断、不删字符。关联表的 File Name 按原样读、不去首尾空格（库里存的是原始文件的实际文件名），其余列照常去空格。
  - 上限：原始表每个文件 20 MB / 10 万行 / 单元格内容合计 64 MB；回导的关联表 200 MB / 999,999 行 / 内容合计 256 MB（压缩得很小的文件解开后可以很大，文件体积管不到）。
- **制单**：处理全部待制单文件，按文件导入顺序、文件内行序逐行分配 Batch #；同一事务内写关联表、把文件改为已制单。
- **重新制单**：对应的关联表行沿用 Batch #，只覆盖 FX Rate、USD、Ref，USD 按关联表行当前的 INR 重算；关联表里已不存在的行按新数据分配 Batch #。被覆盖的原值写历史表。
- **导出文件**：只含最近一次制单（本次打开软件期间）写入的关联表行，取的是这些行的现值；导入新文件后置灰，直到下一次制单；这些行全部被删掉后也置灰。
- **查询**：结果表、关联表的查询在服务层按界面上显示的文本匹配（不分大小写），如补零的金额、带千分位的金额、`USD`、显示格式的时间；结果表只看它显示的 4 列。原始表按文件名查。有查询词时取全表过滤，命中的行 id 按栏目、查询词与修订号留在服务内存里，滚动续页直接按 id 取，数据变了或换词后重查。
- **回导关联表**：整表替换，仅 `.xlsx`。校验所有字段不为空、金额 / 汇率 / USD 是数字、USD 最多 2 位小数、`Approved_On` 是日期、Batch # 为数字（不足 6 位补前导零）且文件内不重复、Ref 为 8 位数字；任一行不过整份拒绝。USD 与公式结果不一致的行只提示条数（没有其他变化时也提示）。按 Batch # 判断新增 / 修改 / 删除。
- **来源跟着内容走**（`link-import.js` `resolveLineage`）：关联表行内部记着它由哪条原始行、哪个原始文件、哪次制单生成。回导时文件里每一行的来源分三层认，前一层认定了的不再往下看，一条来源只给一行：
  1. 同号同内容：Batch # 与 7 个业务列都没变，就是原来那一行，来源照旧（原来没有来源的手工行仍然没有）。
  2. 按内容：7 个业务列与某个候选相同。候选有两类——关联表里还没被第 1 层认走的行（不论有没有来源），以及已制单、但关联表里已经没有对应行的原始行（`listDetachedRawRows`）。有来源的候选按它的原始行在关联表里留过痕的每一份写法认（`listFormerLinkWritings`：历史表里这条原始行的各份快照，按 7 个业务列去重），不只现在的写法——同一笔可能更正过金额，而且不止一次，导回来的可能是较早导出的文件；已脱离的原始行另加原始表里的写法。一行只有一个候选、这个候选也只对着这一行时沿用它的来源：改号、删行后重新排号的行仍挂在原来的原始行上，之前删掉的行加回来时回到原来的原始行和那次制单里。候选全是手工行时这一行也没有来源。这一层按 7 个业务列分组来做（业务列相同的行候选也相同），不逐行逐候选配对。其余情况（一行对着多个候选，或一个候选对着多行）说不清谁是谁，整份拒绝（`lineage-ambiguous`），不按行序认领，两类候选合在一起算。
  3. 按号码：前两层都没有候选的行，如果它的 Batch # 上原来那一行有来源、且没被别的行沿用，按“同一行更正了金额等业务列”处理，保留来源。

  其余的行没有来源（手工新增）；同时改了 Batch # 和业务列的行认不出来，也按手工新增处理。第 2 层整层做完才做第 3 层：Batch # 会被复用（删掉末尾的行之后再制单），恢复回来的旧行、挪过来的手工行都可能正好占着另一笔现在用的号，按号码兜底会把那一笔的来源错给它；第 2 层认不出来的旧写法同样会落到按号码兜底，所以留过痕的写法要认全。这样之后重新制单不会给同一笔再分配一个 Batch #，删除原始表带走的也是它自己的行。
- **删除原始表**：连同由它制单生成的关联表行一起删除，被删的行写历史表。
- **并发**：预检只读；提交时带预检时的修订号，期间数据变过就整体拒绝（`state-changed`），不做部分写入。
- **写文件**：先写同目录临时文件再改名（临时文件名不带目标文件名，目标文件名接近长度上限时也写得出来）。临时文件从创建起只有本人可读写，覆盖已有文件时沿用它原来的权限，新文件用系统默认权限。三种工作簿都带统一的修改者元数据（`workbook-watermark.js`）。关联表按模板带公式（`USD`、`Seller ID`），某行存量值与公式结果不一致时该格写静态值，避免打开文件后被公式改回。原始表的另存为与按日期导出都按模板重新生成 xlsx，日期区间按导入时间的本机日期、含首尾；写出的文件再导入时与库内是同一批数据。写数值前逐格核对能否精确写成 Excel 数值，写不准就报错、不出文件；以 0 开头的 Ref 写成文本。文本单元格按 OOXML 的 ST_Xstring 规则转义（`src/backend/xlsx/excel-text.js`），字面的 `_x0041_`、回车符读回来不变。导出的原始表、关联表要能再导入：按导入日期导出的原始表合计超过单个原始表的行数上限时不出文件（按文件记录的行数预检，不读明细）；生成的文件超过导入时的体积上限（原始表 20 MB、关联表 200 MB）时不保存；写出器按读取端的口径边写边累计单元格内容总量（`createContentBudget`），超过导入时的内容上限（原始表 64 MB、关联表 256 MB）同样不出文件。弹另存为之前只查行数；原始表【查看】只取前 2,000 行。
- **日志**：只写文件数、行数与 Batch # 起止，不写店铺、卖家 ID 与金额。

## IPC

channel 前缀 `amazonInbounds:`，preload 命名空间 `window.desktopApi.amazonInbounds`。

| 登记 | channel |
| --- | --- |
| exclude · read-only-query | `state`、`data:list-results`、`data:list-links`、`data:list-raw-files`、`data:get-raw-file` |
| exclude · staging-preflight-only | `import:prepare`、`import:discard`、`data:link-import:prepare`、`data:link-import:discard` |
| exclude · preview-only | `run:preflight` |
| support-action · amazon-inbounds-data | `import:commit`、`run`、`data:delete-raw-file`、`data:link-import:commit` |
| support-action · user-document-export | `export:result`、`data:save-raw-file`、`data:export` |

support-action 经 `supportIpcHandle` 登记为进行中的业务操作（`business-operation-registry.js`）。登记器只追踪活动的操作，不让它们互斥：两个操作可以同时在跑，只有安装 / 退出过渡期间新来的操作才返回 `{ status: 'busy' }`。本模块写入的一致性靠事务和修订号校验（`expectedRevision`，对不上返回 `state-changed`），不靠登记器。`import:prepare` 与 `data:link-import:prepare` 选完文件之后的读取同样登记为进行中的业务（`runRegisteredBusinessOperation`）：退出应用时等它读完并关掉读取器，安装 / 退出过渡期间返回忙碌。选择框的目录记忆 scope 为 `amazon-inbounds`。

## 验证入口

- 单测：`tests/unit/backend/amazon-inbounds/`、`tests/unit/backend/database/amazon-inbounds-repository.test.js`、`tests/unit/main-process/amazon-inbounds-service.test.js`、`tests/unit/renderer-amazon-inbounds.test.js`（接线合同）
- smoke：`scripts/smoke/amazon-inbounds.js`（随 `npm run smoke`）
- 集成：`node scripts/integration/amazon-inbounds-pipeline.js`
- 界面：`node scripts/test-renderer-lifecycle.js amazon-inbounds application-shell`

测试数据全部合成，不放真实的店铺、卖家 ID 与金额。
