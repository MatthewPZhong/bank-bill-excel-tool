# 网银账单：原始账单为CP932 编码 技术方案

- 目标版本：v3.2.38（暂定）
- 适用分支：`feat/statement-cp932-source`
- 依据：同目录 `spec.md`
- 格式来源：`changes/v3.2.37/feat/statement-variable-header-filename-only/techdoc.md`

## 1. 模块

| 文件 | 职责 |
| --- | --- |
| `src/backend/file-service/csv-encoding.js`（新增） | 纯函数：csv 字节按编码解成文字、是否有读不出的字节、读不出的行号 |
| `src/backend/file-service/readers.js` | `readWorkbookRows`、`readRows`、`readRowsWithMetadata`、`extractHeaders` 增加可选参数 `textEncoding` |
| `src/backend/file-service.js` | `buildMappedRows` 把读不出的行记成一条文件级 `issues` |
| `src/main-process/statement-source-encoding.js`（新增） | 纯函数：模板用哪种编码、列名是否还是乱码、按位置对出「乱码列名 → 正确列名」 |
| `src/backend/database/template-header-rename.js`（新增） | 一个事务里改完模板列名和全部引用 |
| `src/backend/database/{utils,template-repository}.js`、`src/backend/database.js` | 模板摘要带 `sourceCp932Enabled`；门面暴露改名函数 |
| `src/main-process/template-header-update.js` | 勾选框登记为不引用源字段的映射行；收集条件值里的乱码；生成前拦截 |
| `src/main-process/billflow-automation/statement-pipeline.js` | 新提示的中文名；表头识别阶段的编码错误写进回执 |
| `src/main.js` | 接线：读取入口带编码、表头识别、列名改正的预览与写入、导入模板的提示与查重、模板包 v20 |
| `src/renderer/dialogs/configuration.js`、`src/renderer.js` | 勾选行与 Tips、保存后的提示、更新弹窗的「列名改正」一栏 |

没有新增 IPC：勾选随 `template:save-mappings` 的映射行提交；列名改正走 `template:preview-header-update` 与 `template:update-headers`。

## 2. 读取

1. `decodeCsvBytes(raw, textEncoding)` 返回 `{ text, encoding, lossy }`；`encoding` 是实际用的编码，读不出时据此写提示。
   - 不传或传 `'utf-8'`：与 v3.2.37 相同的 `toString('utf-8')`，`lossy` 由 `buffer.isUtf8` 判断。
   - `'cp932'`：带 BOM，或 `isUtf8` 且有 `0xE0` 以上的字节时按 UTF-8；其余用 `TextDecoder('shift_jis', { fatal: true })`。WHATWG 的 `shift_jis` 就是 Windows-31J，运行环境不认 `cp932` 这个标签。
   - 只把 `ERR_ENCODING_INVALID_ENCODED_DATA` 当成读不出；内存、长度类错误照旧上抛，由读取器报「文件为空或不可读」。
2. `textEncoding: 'cp932'` 时只要 `lossy` 就抛 `SOURCE_TEXT_UNDECODABLE`，带文件名和第一个读不出的行号。带 BOM 却含非法字节的文件也在内。行号取自替换字符所在的记录，按保留空行计，与 Excel 行号一致。
3. 传了 `textEncoding` 才附 `undecodableTextRows`（不可枚举、取用时才计算），`readRowsWithMetadata` 原样带出。不传的调用方（其他模块）行为与返回结构不变。
4. `lossyText: true` 只给表头识别用：文件里有读不出的字时，仍要判断它是不是这个模板的账单。

CP932 的第二个字节可能是 `0x40`～`0x7E`，但不会是引号、逗号、回车换行；UTF-8 有损解码也不会吞掉 ASCII 字节。所以两种读法的分行、分列一致，列名可以按行列位置对应。

## 3. 网银账单的读取入口

`statementSourceReadOptions(template, filePath)` 统一返回 `{ readGuard, textEncoding }`，用在明细映射、大账号识别、仅表头探测、按表头识别模板、指定模板的表头预检、明细+余额核对。余额校验、线下调拨单、其他模块不传编码。

`matchFileToTemplate` 逐个模板读取，新增三种情形，都只在没有任何模板命中时才报：

| 情形 | 判断 | 报错 |
| --- | --- | --- |
| 已勾选、列名还是乱码 | 按 UTF-8 有损读，列名能对上 | `TEMPLATE_HEADERS_ENCODING_STALE`，提示去【更新】 |
| 已勾选、有读不出的字 | 按 CP932 有损读，列名能对上 | `SOURCE_TEXT_UNDECODABLE`，写明第几行 |
| 没勾选、文件不是 UTF-8 | 按 CP932 读，列名能对上 | `SOURCE_TEXT_ENCODING_HINT`，提示去勾选 |

「不是 CP932」按不匹配处理、继续比较下一个模板；否则勾选一个日文模板后，别的银行的 csv 会全部导不进来。余额账单模板，以及没有 `sourceCp932Enabled` 字段的模板（线下调拨单）没有这个勾选框，三种都不判断。

指定模板导入时，第一种在生成配置阶段就拦下（见 5），第三种由 `buildMappedRowsForFile` 换成同样的提示。

## 4. 列名改正

1. **预览**：模板已勾选、列名含替换字符时，把所选文件按两种编码各读一次。在按 UTF-8 读出的行里用 `matchesExpectedHeadersAt` 找到与模板列名一致的位置，取按 CP932 读出的同一行、同一段列。找不到时走原来的【更新】流程，返回 `encodingFixMissingNote`，界面提示重选。纯英文数字的列名保留模板原来的写法，正确列名是空白的列不改名。
2. **写入**：主进程不信任界面传来的对照，按 `expectedHeaders` 与 `headers` 的位置重算；要求模板已勾选、列数相同、纯英文数字的列名不变、新列名里没有替换字符。
3. **`renameTemplateHeaders`**：在一个事务里改 spec 3.3 列出的位置，再调用 `updateTemplateHeaders` 核对旧表头、写列名，任何一步出错整笔还原。乱码相同的几列取最左一列。
4. ⚠️ **只换确实是列名的位置，不按文字整份替换。**日文乱码后常常相同（「取引日」「取消済」都是 5 个替换字符），条件值、Pending 记录里的原始取值可能恰好等于某个乱码列名；换错的条件值不再是乱码，第 5 节的拦截也发现不了。存列名的位置登记在 `COLUMN_NAME_STORAGE`，分三类：整格是列名、设置的 JSON（按键判断，见 `COLUMN_NAME_KEYS`、`isColumnNameKey`）、原始明细（键是列名）。单测核对这些表的每一列都已归类：以后给它们加列而没有归类，单测失败。
5. Pending 记录只改原始明细的列名，识别值（`identity_key`、`identity_label`）只含取值，不改。
6. 预览与结果都带「需要核对」（`describeHeaderEncodingFixNotes`）：乱码相同的列、乱码的条件值、按位置或长度取值的特征值、识别值是乱码的 Pending 记录条数。账户映射不用看：账户号只允许字母、数字、下划线和中划线。

## 5. 生成前拦截

`assertTemplateFieldReferencesAvailable` 对已勾选的模板多核对两项：列名还是乱码（`TEMPLATE_HEADERS_ENCODING_STALE`）；启用中的条件值含替换字符（`TEMPLATE_RULE_VALUE_GARBLED`）。严格按 CP932 解出的文字不会有替换字符，这种条件永远对不上。

## 6. 存储与兼容

- 勾选存成一条映射行（`template_field` 为「原始账单为CP932 编码」，值「是」），不加表、不加列，不需要迁移。
- 模板摘要用 SQL 子查询带出 `sourceCp932Enabled`，与「需要生成自有及其他账户账单」相同；它在配置戳里，确认导入期间改了勾选会被原有检查拦下。
- 模板包 v20：映射里勾选本项时写 20，否则按原规则。
- 模板包遇到已有的 Pending 记录：在 A 电脑改正过列名的包，导入到列名仍是乱码、又有 Pending 记录的 B 电脑时，识别值算不出（`PENDING_BILL_IDENTITY_CONFLICT`），跳过该模板并写明原因。先在 B 电脑勾选并改正列名，再导入。
- 改正列名时，若有一批导入的 Pending 变更正在等余额写入，补存的明细仍用旧列名。只影响以后改识别字段时的重算，不影响账单。
- 并行分支 `feat/statement-date-account-currency` 也把模板包升到 v20。两个分支同版本发布时共用 20；只发其中一个时，另一个改用下一个版本号。该分支给 `templates` 新增的 `currency_value_mapping_json` 不存列名，合并时在本分支的归类单测里登记。
- 回滚：换回旧版后，旧版不认识这一映射行，按 UTF-8 读取，已改正列名的模板报表头不匹配，不会生成错误的账单。

## 7. 对账专项审查

审查范围：csv 字节 → 文字 → 表头匹配 → 映射与过滤 → 明细 → 逐日余额；列名改正改写的全部存储；Pending 记录；模板包；Billflow 回执。没有发现需要改代码的问题，下面几项要靠真实数据或人工决定。

### [Critical] 以前按乱码做过的账单与余额要重做 ⚠️ 资金红线，请人工复核

- 场景：模板的规则里填了正常日文，勾选以前已经做过账单。
- 事实与证据：规则对不上，汇总记录没有过滤掉，余额算错。`scripts/integration/statement-cp932-source.js` 里两天的期末余额先是 5,000、5,000，勾选、改正列名并重新导入后是 124,800、404,600。
- 推断 / 未知：哪些日期受影响，软件判断不出来。
- 影响：错的期末余额是下一天的起点，会一直带下去。
- 最便宜验证：从最早受影响的日期起，按日期顺序重新导入，同一天的几份一起选，核对笔数与余额。生成的余额会覆盖旧的，不用先删。
- 处置：PROBE，登记 B396；手册第 53 条写明。

### [Critical] 旧的 Pending 记录与之后的账单对不上 ⚠️ 资金红线，请人工复核

- 场景：模板勾选了「存在Pending账单」，识别字段的取值含日文，过渡态已经按乱码记录并入账。
- 事实与证据：识别值由取值算出，乱码与日文算出的不同；原文字丢了，不能换算。
- 影响：终态的交易找不到对应的过渡态，会再记一次。
- 最便宜验证：改正列名后，在【Pending账单记录】里逐条核对预览列出的条数。
- 处置：PROBE，登记 B396。预览写明条数；列名全是英文的模板没有预览，写进手册。

### [Important] 日式负号读成收入 ⚠️ 资金红线，请人工复核

- 场景：模板用「按正负号拆分的发生额」，金额写成 `▲1,234`、`△1,234`、`－1,234`。
- 事实与证据：`splitSignedAmountValue` 只认半角 `-` 开头，这几种都输出为收入 1,234，没有提示。v3.2.37 就是如此，与编码无关。
- 推断 / 未知：乐天的账单有没有这种写法。
- 影响：收支方向记反，余额随之算错。
- 最便宜验证：打开原文件看支出的写法。
- 处置：本次不改，登记 B397；手册写明这种账单先不要用这一项。

### [Important] 几列的乱码相同，旧映射取的可能不是想要的列

- 场景：「取引日」「相手先」乱码后都是 5 个替换字符。
- 事实与证据：生成账单按列名取最左一列，所以选了右边那列的映射，以前取的也是最左一列。改正时同样改到最左一列，前后一致。
- 影响：以前选错的不会自动变对。
- 最便宜验证：预览的「需要核对」列出每一组，逐条看映射。
- 处置：PROBE，登记 B396。

### [Important] 不是 CP932 的账单误勾选

- 场景：给 GBK 编码的账单勾选。
- 事实与证据：GBK 的字节大多也能按 CP932 读通，不报错，读成半角片假名。
- 影响：列名有中文的对不上模板，不会生成；列名全是英文的照常生成，文字和规则是错的。金额、日期是英文数字，不受影响。
- 处置：ASSUME。默认不勾选，Tips 与手册写明只给 CP932 账单勾选；登记 B398。

### [Important] 没有勾选时只提示、不拦

- 场景：csv 不是 UTF-8，模板没有勾选。
- 事实与证据：账单照常生成，状态框与报错文件写明文件和行号；Billflow 只写自动化日志，回执不变。
- 影响：不看提示的话，会用规则没起作用的账单。
- 处置：ASSUME，用户选定的口径（spec 第 2 节）。

### [Minor] 其他

- 按位置、长度或英文位数取值的特征值，乱码与日文的字数不同，取值会变：预览列出，手册写明。
- 改正列名后只重新导入同一天两份文件中的一份：明细正确，余额只按这一份计算（实测）。普通 UTF-8 账单也是这样，是原有行为，与编码无关，登记 B400；手册写明同一天的几份要一起选。

### 已覆盖

- 两种读法的行、列一致，前导零、长数字、金额逐格相同（单测）。
- 没有勾选的模板，读出的内容与 v3.2.37 相同；勾选了的模板不影响别的银行的 csv 识别（单测、集成）。
- 乱码的条件值在生成前拦下；改正列名时不会误改取值恰好等于乱码列名的条件值（单测）。
- 预览之后模板被改过，拒绝写入，整笔还原（单测）。
- 重复导入时询问是否覆盖；同一家银行不会因列名不同重复建模板；勾选的模板导出为 v20，删除后能原样导入，高于支持版本的整包拒绝（集成）。旧版拒绝 v20 靠原有的版本检查，没有在旧版安装包上实测。

### 结论

1. 人工复核：前四项。
2. 自动化测试：上面「已覆盖」的都有用例；有脱敏的真实样例后再补一份。
3. 须用真实数据确认：800 / 1 / 2 / 801 与余额，支出的写法，乱码相同的列。
4. 有意设计：没勾选照常生成；一个字读不出就整份拒绝；乱码相同取最左列。

## 8. 验证

| 检查 | 结果 |
| --- | --- |
| `npm run test:unit`（分两组同时跑） | 710 个文件、12,588 个用例：通过 12,585，失败 0，跳过 3（原有） |
| 新增与受影响的 6 组单测，在应用所用的 Electron 36.9.5 里再跑一次 | 全部通过 |
| `npm run lint`、`npm run check:architecture` | 通过 |
| `npm run test:integration` | 123 个脚本、5,492 个用例全部通过；清单已回写 `rules/integration-test-policy.md` |
| `scripts/integration/statement-cp932-source.js` | 47 项。真实应用、虚构账单：没勾选 803 笔，勾选并改正列名后 801 笔、过滤 2 笔，800 笔入账逐笔相符，余额相符；含模板包往返、Billflow 成功与失败 |
| 界面夹具 `configuration-dialogs.js` | 270 项（含在集成的 `renderer-lifecycle.js` 里） |
| 解码与 Python 的 cp932 逐项比对（9,800 项，Electron） | 相同 9,608，不同 0，读不出 192：自造字区 188 个、单字节 A0、FD、FE、FF |
| 真实应用走查（浅色、深色） | 勾选、改正列名、导入、重新导入各走一遍，页面没有报错 |
| `npm run smoke`、`scripts/test-v1.5.2-backend.js` | 通过（后端脚本 17/17） |

新增单测：`tests/unit/backend/file-service/csv-encoding.test.js`、`tests/unit/backend/database/template-header-rename.test.js`、`tests/unit/main-process/statement-source-encoding.test.js`、`tests/unit/main-process/statement-source-encoding-main.test.js`。

未验证：真实账单、Windows 安装包、真实 Billflow（B396）。
