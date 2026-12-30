# 网银账单：14 位日期、银行内部户、币种映射 技术方案

- 目标版本：v3.2.38（暂定）
- 适用分支：`feat/statement-date-account-currency`
- 依据：同目录 `spec.md`
- 格式来源：`changes/v3.2.37/feat/statement-variable-header-filename-only/techdoc.md`

## 1. 模块

| 文件 | 职责 |
| --- | --- |
| `src/backend/file-service/currency-value-mapping.js`（新增） | 纯函数：设置的规范化、校验、查找与单格取值。保存、模板包导入、生成三处共用 |
| `src/backend/file-service/currency-big-account.js` | 原「币种没有维护大账号」的归组、跨文件汇总与报错；没有配置的写法走同一套，用 `kind: 'currency-value'` 区分 |
| `src/backend/file-service/merge-currency.js`（新增） | 纯函数：合并组的币种核对与报错；读取时还没有选定大账号的，写入账号时补做 |
| `src/backend/file-service.js` | `buildMappedRows` 的取值与拦截 |
| `src/backend/file-service/{normalizers,readers,variable-headers,cross-sheet-backfill-writer}.js` | 14 位日期的解析，变动表头核对、回填写出时的日期顺序；文本型 `.xls` 的单元格原文 |
| `src/backend/database/statement-account-source.js`、`src/backend/database.js` | 银行内部户归入可用账户，另带只含客资账户的候选 |
| `src/backend/database/{migrations,utils,template-repository}.js` | `templates.currency_value_mapping_json` 的迁移、读写、模板包条目 |
| `src/main-process/statement-account-check.js`、`opened-big-account-recognition.js` | 账户不能用时的提示；多个候选时按内容识别的规则（只改注释） |
| `src/main-process/balance-check/{index,dual-template-check}.js` | 余额校验与自动核对里没有配置的写法 |
| `src/main-process/statement-session.js` | 复制明细行时带上待核对的合并组 |
| `src/main.js` | 接线：日期选项、两条导入路径的候选数量、生成配置、保存校验、日志、模板包 v20；自动选模板时被拦下的模板也参加比较；写入所选大账号时核对合并组 |
| `src/renderer/dialogs/configuration.js`、`src/renderer/controllers/statement.js`、`src/styles-gemini-extra.css` | 勾选行、【映射设置】弹窗、日期选项、报错弹窗列出明细 |

没有新增 IPC：设置随 `template:save-mappings` 的 `currencyValueMappingConfig` 提交，随模板摘要返回。

## 2. 日期顺序「年月日时分秒」

1. `normalizeDateExportValue` 在 `dateParseOrder === 'YMDHMS'` 时先试 `parseCompactDateTime`：整格 14 位数字，年月日经 `buildDateObject` 核对，时 0～23，分、秒 0～59。不满足的落到原有分支，与 auto 相同，最后按无效日期处理。数值单元格里的 14 位数字同样认得。
2. 读出后就是 ISO 日期，之后的日期筛选、重复判断、余额、Pending 判定都不用改。
3. `readRowsWithMetadata` 新增 `dateParseOrder` 选项，只传给 `assertVariableHeaderLayout`，读出的值不变。`isTransactionLike` 按它认日期，不传时等同 auto。`isAccountNumber` 不传：在标签和值相间的行里，14 位的年月日时分秒同样是值。
   - v3.2.37 的条件（有日期、另有不是日期的数字）不变，只多认一种行：数字全都读得成日期，其中有 6 位或 8 位纯数字（`isDateOrAmount`），第一个日期的前一格又不是日期、期间的标签（`DATE_LABEL`）。其他写法（`2026-12-28`、14 位）只会是日期，不算金额。带着固定列名的行（`isHeaderLike`）不多认：变动列的列名本身可以是日期。
   - `isDateText`：选了 `YMDHMS` 时，19、20 开头的 14 位数字即使月、时超出范围也算日期。
   - `isCertainHeader`：两个固定列名紧挨着，或三个以上固定列里只有一个换了名字、其余各列都在原位（换成的名字要有文字、不是日期）。这样的行一定是表头，不按长数字排除，也不当成交易。只有两个固定列的模板不适用，见 B380。
   - 数据行按 `row.displayCells`（CSV 的 Excel 显示值、长数字原文）判断，与正式取数一致；表头仍按读取值比。只在带 `exactSourceText` 读取时有 `displayCells`：生成账单时一直带；`matchFileToTemplate`、`matchesTemplateHeaders`、`probeSourceFilesHeaderOnly` 在模板有变动列时也带，预检与正式取数的判断相同。没有变动列的模板照旧不带。
   - 被拦下时错误的 `context.headerRowNumbers` 带出完整对得上的各段表头行号。`matchFileToTemplate` 把其中不为空的模板放进 `pickMostPreciseTemplates` 一起比：结果里有能用的模板时全部返回（可能多个，由调用方按命中多个模板处理），只剩被拦下的时抛出它的错误。为空的（只差列数等）不参加比较，与 v3.2.37 相同。
4. 跨 Sheet 回填写出日期时 `YMDHMS` 用 `yyyy-mm-dd`，不按 14 位写回。回填自己的“来源日期格式”没有这一项。
5. 弹窗 `createDateFormatDialog` 的选项与说明改为参数，缺省仍是原来两项，线下调拨单不受影响。

## 3. 银行内部户

1. `NATURES` 把「银行内部户」归入 `client`，账户行另带 `bankInternal`。是否可用仍由 `usable`（正常、参与对账、账号与币种不为空）决定，与客资是同一个判断。
2. `listScopeAccountRows` 把内部户排在同样可用的其他账户之后；`includeBankInternal: false` 时不列。
3. 渠道有可用的内部户时，`getTemplateMappings` 另带 `clientBigAccounts`（只含客资账户）。没有内部户时不带，生成配置与 v3.2.37 相同。
4. 两条导入路径（按文件名映射、指定模板）原来用未勾选时的候选数量，判断多个候选是不是只因放开账户才出现；现在用 `clientBigAccountsOf` 的数量。识别与核对沿用 `recognizeOpenedBigAccount`、`confirmsOpenedBigAccount`，规则不变。
5. 同渠道其他子模板的候选范围包含内部户，来源仍是 `standardBigAccounts`。
6. 月度余额（`includeInactive`，只有它在用）：`isListedElsewhere` 为真的内部户不列，避免同一笔余额列两次。「别处」只算月度余额会列到的地区：`listMonthlyScopes` 给出不属于渠道、大账号取账户表的各模板的归属范围（含共用地区），开户地为空的账户不在任何范围里。范围在第一次用到时才计算，没有内部户时不算。没有改 `monthly-balance.js`，客资、自有账户之间的同类重复仍是 B315（用户 2026-12-16 确认不改）。

## 4. 需要币种映射

### 4.1 设置

- 结构 `{ enabled, pairs: [{ source, currency }] }`。规范化时去掉两列都为空的行；没有勾选、也没有任何一行时为 `null`。
- 保存时勾选了才校验，未勾选保留草稿。`payload` 没有带这个键时库里的值不变。
- 生成前按当前的币种映射表再校验一次：映射表换过、代码没了时拒绝生成，不输出一个不存在的币种。
- 比对用的键（`keyOf`）：去首尾空白、转大写、整格数字去掉前面的 0。网页表格、分隔符文本的 `.xls` 把 `01` 读成 1，而余额校验按原文读到 `01`；xlsx 可以存 1、按数字格式显示成 `01`。算同一种写法后，几条读取路径的结果相同。前导 0 以外的改写按单元格原文取，见 §4.2。界面的重复校验用同一规则。

### 4.2 取值

`buildMappedRows` 有三处读账单的币种，都经过 `readCurrencyValue`：主映射、`normalizeSplitRowCurrency`（拆分行）、跨 Sheet 回填核对账号币种的 `resolveAccountCurrencyStatus`。勾选时查 `buildCurrencyValueLookup` 建的表：【映射设置】优先，其次是币种映射表的代码、简体与繁体名称。没有勾选时参数原样传给 `resolveCurrencyValue`。

不复用 `resolveCurrencyValue` 的精确匹配：它比较前会去掉括号和中间的空格，`人 民 币` 会认成 CNY。

拆分行平时不查币种表就返回，映射放在这个提前返回之前。写死的币种以固定值前缀开头，不换；勾选时经 `toKnownCurrencyCode` 把已知代码统一成大写，否则与换算后的 `USD` 在同一份明细里有两种写法，原有的合并检查也会误报不一致。

文本型 `.xls`（网页表格、分隔符文本）的数值由读取库从显示文字推断，`1E3` 读成 1000。勾选时读取带 `inferredCellText`，按 raw 另读一遍，返回 `inferredTextOf(行下标, 列下标)`（物理坐标，从 0 起），取不到时抛 `FILE_READ`。`currencyRowOf` 把源行里不是文字的格换回原文，只用来取币种：主映射（含逻辑取值、特征值）、拆分行、Pending 占位行。日期、金额和其他列仍按读取值。CSV 的单元格都是文字，xlsx、二进制 `.xls`、SpreadsheetML、FODS 的数值由文件写明，不受影响；跨 Sheet 回填不支持网页表格，分隔符文本只有一张表，遇不到这种值。

### 4.3 拦截

读完整份之后、`applyCurrencyBigAccountMapping` 之前核对。放在它后面，会先报“没有维护大账号”，让人去【映射管理】补。

| 情形 | 处理 |
| --- | --- |
| 收入、支出都为空或 0 的行 | 不拦，不进明细 |
| 「存在Pending账单」没有发生额、但命中判定规则的行（`pendingBill.matched`） | 拦。处理计划按币种分组，认不出的写法自成一组，与同批另一个状态对不上，不报终态冲突 |
| 「存在Pending账单」的占位行（拆分第一行没有金额、其他行照常输出，收入写 0） | 拦。Pending 记录的键含币种，CA 写进键里，补上映射后认不出是同一笔，取消时不冲销 |
| 主映射、拆分行写死的币种，所选大账号的币种，账户映射「缺币种时填」补上的 | 不算账单里的写法，不拦。来源按行标记（`rowsWithPresetCurrency`、`rowsWithFilledCurrency`），随底稿传给拆分行、合并行、占位行；不按文字豁免，同名的写法可能来自账单 |
| MerchantId 取账户表、还没有选定大账号（`currencyDecidedByBigAccount`） | 不核对，币种随后换成所选大账号的币种。合并明细例外：没有读到币种的子行要等选定以后才补上，先记下来再核对（§4.4） |
| 合并组里各行写法不同、其中有没有配置的 | 记下写法与源行号，整份读完后一起报；净额为 0 的组也报，不当作 0 丢弃 |
| 合并组里各行实际输出的币种不同 | `BILL_MERGE_CURRENCY_MISMATCH`，写明行号与币种。原有检查只看拆分行读到的币种，看不到底稿或「缺币种时填」补上的 |
| 余额账单、明细+余额账单的自动核对 | 不整份拒绝：记 `currency-value-unmapped` 提示与 `rowMetas[].currencyValueUnmapped`。自动核对里只有余额的这类行，按账号 + 日期记在 `unconfiguredBalanceDays`，只影响当天这个账号 |

- 同一份文件里还有“没有维护大账号”的行时合并成一个错误，明细逐条写明去哪一处补。多个文件沿用 `mapEachCollectingCurrencyBigAccountIssues`，先全部处理完再报。
- 错误码 `CURRENCY_VALUE_UNMAPPED`、`BILL_MERGE_CURRENCY_MISMATCH` 在 `isDetailedImportErrorCode` 与界面两处（`hasAlertableErrorDetails`、`statementErrorDetailsAlerted`）都登记，弹窗列出明细。
- 币种列映射错时，写法可能是账号或户名。`logDetailLines` 只写 4 个以内的英文字母，其余写字数。错误摘要会进活动日志与 Billflow 回执，同样不写原文。

### 4.4 没有勾选时的合并核对（B403、B413）

- 位置：`applyBillSplitMergeForRow` 里原有的“拆分行读到的币种要一致”之后。`mergeMembersOf` 取有发生额的子行与实际输出的币种，`assertSameMergeCurrency` 发现非空的写法（转大写后）有两种以上，就抛 `BILL_MERGE_CURRENCY_MISMATCH`。判断与报错都在 `merge-currency.js`。勾选时的核对用同一个函数，规则相同，只是提示里没有“去勾选”那一句。
- 原有检查的判断不变：只比读到的，区分大小写，`usd` 与 `USD` 仍拒绝，还没有选定大账号时也核对。报错改用同一个 `createMergeCurrencyMismatchError`，补上了行号与处理办法。
- 放在后面，是让「币种取自账单内容」（`ROW_CURRENCY_MERGE_UNRESOLVED`）、`mapsAccountByCurrency`（`ROW_ACCOUNT_MERGE_UNRESOLVED`）各自的核对先判断，报错不变。它们都通过时，这里不会再拦。
- 不查币种映射表：是不是币种代码不影响判断。B403 最初只在两边都是代码时拒绝，要随拆分设置另外下发代码清单；B413 改成写法不同就拒绝以后不再需要，已去掉，`buildStatementGenerationConfig` 加载币种映射表的条件与 v3.2.37 相同。
- 还没有选定大账号时（`currencyDecidedByBigAccount`），没有读到的币种要等选定以后才补上，读取时核对不了。勾选与否都分两步：
  - 读取：`deferMergeCurrencyCheck` 把“有的子行读到币种、有的没有读到”的合并组记在明细行的 `mergeCurrencyChecks`，净额为 0 的也记。所选币种最多与一种写法相同，所以每段表头只记两种写法各自的第一组；币种列选错时每行写法都不同，不会越记越多。
  - 选定以后：自动确定唯一账户的，拆分账单会带着大账号重新读取，读取时就核对。其余的只改写已经合并好的行，不重新读取，由 `applyBigAccountAssignmentsToFileEntries` 按段调用 `assertMergeCurrencyWithBigAccount`：确认页手动选，一次导入多份或一份有几段，按文件名 / Sheet 名识别，Billflow。拆分账单不重新读取就写入账号的，只有这一个入口。
  - 开了「重复账单过滤」时，写入账号在开始生成之前，`completeBigAccountSelectionHandler` 的报错与 `createNotStartedImportAlert` 因此也带上明细。
  - 有几段表头、其中一段没有明细可输出时，确认页不列这一段，没有账户可补，不核对。
  - 休眠的 `statement-worker/session-state.js` 里有一份旧的写入逻辑，没有接入主进程，不含这项核对，也不含 v3.2.31 以来按币种换账号等口径。启用之前要整体对齐（B158）。
- 合计行在合并之前已经剔除，不会误拦。
- 一边没有币种、也没有补上的不比：没有写法可比，手续费行不选币种列的模板很常见（spec §7 第 6 条）。

### 4.5 界面

- 【映射设置】与 MerchantId 的【映射管理】结构相同，抽成 `createCurrencyPairDialog`，两个入口只传标题、两列的定义与提示文字。【映射管理】的界面和校验不变。
- 勾选行不是映射字段，行上标 `data-role="currency-value-mapping"`，不进 `mappings`。余额账单模板也显示这一行（`BALANCE_TEMPLATE_SETTING_ROLES`）。

## 5. 存储与兼容

- `templates.currency_value_mapping_json TEXT NOT NULL DEFAULT ''`，迁移幂等。日期顺序沿用 `date_format`，不加列。
- 模板包 v20：有条目带 `currencyValueMappingConfig`，或 `dateFormat` 为 `YMDHMS`。都没有时按原规则写 v5～v19。覆盖导入以包为准，包里没有设置时清空。
- 回滚：换回 v3.2.37 时数据不用处理。旧版忽略新列，US 照原样输出；不认识 `YMDHMS`，按 auto 读，这种日期整份拒绝；银行内部户不可用。

## 6. 对账专项审查（2026-12-29）

按 `reconciliation-blindspot-pass` 核对账户归属、币种、Pending 幂等键与行数守恒。

| 级别 | 情形 | 事实与影响 | 处置 |
| --- | --- | --- | --- |
| Important | 映射币种填错 | ⚠️ 资金红线，请人工复核。直接记错币种，软件看不出来 | Tips、手册写明；保存时记活动日志；B393 |
| Important | 内部户加入候选 | ⚠️ 资金红线，请人工复核。原来自动记到唯一客资账户的渠道，账单写着账号时改按账号确定，没写的进确认页 | 口径由用户确认；差分证明与把它当作客资相同；B393 |
| Important | 勾选前已按 US 做过账单 | USD 从头建立余额，不多记不少记。旧的 US 余额留在原处，自动制作会逐日结转并交付；只删最近几天会断档失败。旧的 Pending 记录认不出是同一笔，取消时不冲销 | 手册写明处理办法，不加代码；B394 |
| Minor | Pending 占位行漏拦 | 没有配置的写法写进记录的键 | 已修，有单测 |
| Minor | 「缺币种时填」填了币种表以外的写法 | 合并组误报没有配置，补映射也解决不了 | 已修，有单测 |
| Important | 自动选模板：最匹配的模板被拦下后改用列数更少的模板 | ⚠️ 资金红线，请人工复核。v3.2.37 就有：漏读缺列的一段，可能记到另一个渠道的账号，没有提示 | 已修，有单测与差分。原来能选上较窄模板的这类文件，现在整份拒绝 |
| Important | 变动表头：日期与金额同为 8 位数字、列名是一串数字、时分秒写错 | ⚠️ 资金红线，请人工复核。缺列的一段整段漏读，没有提示。第一种普通文本写法 v3.2.37 就有 | 已修，有单测与差分；剩余局限见 B380 |
| Important | 文本型 `.xls` 的 `1E3` 读成 1000 | ⚠️ 资金红线，请人工复核。正好另配了 1000 时记到别的币种和大账号 | 已修，有单测 |
| Important | 月度余额不列内部户，而另一个地区也列不到它 | ⚠️ 资金红线，请人工复核。余额整个漏掉，不进“缺失” | 已修，有单测与差分 |
| Minor | MerchantId 取账户表时映射不起作用 | 币种由所选大账号覆盖整段 | Tips、手册写明须同时勾选「币种取自账单内容」 |
| Important | 合并明细账单选定大账号以后才补上的币种，读取时核对不了，选定以后又不重新读取 | ⚠️ 资金红线，请人工复核。勾选与否都漏：收入的币种为空、手续费写 US，在确认页选 MXN 账户后抵成 95 MXN，没有提示 | 修 B413 时发现并修好（§4.4），有单测、集成与随机对比 |
| Important | 没有勾选映射的合并明细账单，不看「缺币种时填」补上的币种 | ⚠️ 资金红线，请人工复核。v3.2.37 就有：USD 100 与补成 MXN 的 5 抵成 95 USD，没有提示 | 用户确认口径后已修（§4.4），一边不是币种代码、写法不同的同样拒绝，有单测、集成与差分。补上的币种与另一行不同、原来能生成的账单，现在整份拒绝；以前生成的须人工核对 |

核实没有问题：费用行的「字段映射特殊处理」不能覆盖 Currency；跨 Sheet 回填遇到没有配置的写法按冲突跳过或整份拦下；按文件名识别用换算后的币种核对，账单写 US、文件名写 USD 不冲突。

有意设计：勾选后不做近似匹配（spec §5.2）；净额为 0、写法相同的合并组不输出也不拦；余额校验与自动核对逐行标出，不整份拒绝。

## 7. 验证

- Codex 只读审查（2026-12-29，对照 v3.2.37，用户定最多两轮）：
  - 第 1 轮：8 条 P1、2 条 P2、1 条 P3。逐条复现后处理；其中「直接识别到大账号时，拆分行没有配置的写法会被拦下」是有意保留的现有行为，只补说明。
  - 第 2 轮：6 条 P1、2 条 P2、1 条 P3，全部复现并修复，新增的单测在修复前的代码上都失败。
  - v3.2.37 就有、本次没有加重的 4 条：两种变动表头漏读一并修好，另两条登记 B403（其后按用户确认的口径修好，§4.4）、B406。
  - **第 2 轮的修复、其后 B403 与 B413 的修复都没有再审**，合入 release 前的集成审查要覆盖：变动表头、自动选模板、文本型 `.xls` 的币种、月度余额内部户、合并明细账单的币种核对。
- 差分（随机账单，交易的真相已知；第 2 轮修复定稿后）：
  - 没用新设置，与 v3.2.37 对比：18,000 组逐字相同（15,996 组生成，2,004 组拒绝）。这是修 B403 之前的结果，合并明细账单之后的变化见下一条。
  - 没有勾选时的合并核对（B403、B413）：拆分合并账单 418,747 组。让 v3.2.37 逐条单独输出每个拆分行，以它实际输出的币种为准，组内写法不同就必须拒绝，否则须与 v3.2.37 逐字相同。没有不符：
    - 223,206 组两版逐字相同，41,483 组两版的拒绝原因相同，77,388 组两版都因币种不同拒绝、现在另写明行号。
    - 76,670 组 v3.2.37 直接相抵，现在整份拒绝；其中 36,461 组只因一边不是币种代码而拒绝，781 组净额为 0、原来整份没有明细。
    - 另有 140,004 组勾选「需要币种映射」的，与修 B413 之前的代码结果相同。
    - 币种列混入户名、中文名称时，摘要与活动日志里都没有原文。故意改成漏拦、误拦、摘要带出原文的三份代码，脚本都能发现。
  - 选定大账号以后的核对：594,359 份随机账单（1～3 段表头，勾选与否都有）。先读取再写入所选账户、带着该账户重新读取、按规则独立推算，拒绝结论都相同，写入后的明细与推算的净额相同。没有勾选的 369,473 份，读取这一步与 v3.2.37 逐行相同。逐处撤掉这次的六处改动，单测、集成或界面夹具都会失败。
  - US、MX 等写法换算，与直接写代码对比：12,000 组没有不符，没有一组输出了没有配置的写法。
  - 文本型 `.xls` 与同样内容的 CSV 对比（币种含 `1E3`、`01`、`50%`、`12/28` 等，表头位置随机）：20,000 组的明细、拦下的写法与行号相同。只有 16 位以上的数字在提示里写成位数（v3.2.21 的脱敏规则）。
  - 变动表头分段：24,000 组没有误拦。v3.2.37 漏读的 365 组现在都拒绝；另有 168 组两个版本都漏读，都是 B380 登记的情形（少的是日期列 140 组，14 位日期没有选选项 28 组）。
  - 自动选模板：15,889 组，与 v3.2.37 结果不同的 1,053 组都确有一段缺列。
  - 月度余额内部户：90,000 组账户表、163,168 个内部户，有模板列得到的都列出，没有与别的地区重复。
  - 提交 2dc0a07f 时做过、相关代码其后没有改的：14 位日期与写成 `yyyy-mm-dd` 对比 6,667 组一致；账单候选账户没有内部户时 320,000 次与 v3.2.37 相同，有内部户时 320,000 次等于把它当作客资。
- 单测：`currency-value-mapping.test.js`、`statement-currency-value-mapping-repository.test.js`、`statement-currency-value-mapping-main.test.js`，以及 `normalizers`、`variable-headers`、`statement-variable-header-main`、`pending-bill`、`statement-account-table`、`balance-check`、`dual-template-check` 等的追加用例。
- 集成：新增 `scripts/integration/statement-currency-value-mapping.js`，扩展 `statement-template-date-format.js`、`statement-all-accounts.js`、`statement-variable-header.js`，都含 Billflow。`statement-variable-header.js` 新增的“最匹配的模板不能用”在 v3.2.37 上失败：账单被套用到另一个渠道的模板，按那个渠道的账号生成。
- 界面夹具：新增 `scripts/renderer-lifecycle/fixtures/currency-value-mapping-dialog.js`；`configuration-dialogs.js` 的行顺序与日期选项同步更新。
- 真实应用（提交 2dc0a07f 时；临时数据目录、虚构账户与账单，浅色、深色各走一遍，深色用应用自己的深色时段）：
  - 在界面上勾选「需要币种映射」、填【映射设置】、选「年月日时分秒」并保存，重新打开后设置都在；填错的行列出行号与原因。
  - 含 CA 的账单整份不生成，弹出写法与行号；US、MX 的账单导出明细为 USD、MXN，日期为 2026-12-28。
  - 内部户：账单没写账号时进大账号确认页，客资与内部户都在候选里；写了内部户账号的直接记到内部户。
- 全量单测（2026-12-29，第 2 轮修复定稿后，分 4 片）：12,601 条里 12,594 条通过，跳过的 3 条只在 Windows 上运行。另 4 条限时用例（`pending-bill-plan`、`paired-parser-e07-c`）在三个会话同时跑检查时超时，单独复跑都通过。
- 全量集成（2026-12-29，第 2 轮修复定稿后，并发 4）：123 个脚本、5,554 条用例全部通过，其中界面夹具 861 条、`statement-currency-value-mapping.js` 74 条、`statement-variable-header.js` 72 条；`rules/integration-test-policy.md` 第七节已回写。第一次跑时 `toolbox-csv-admission.js` 失败，当时其他会话也在跑测试；单独复跑两次与整体重跑都通过。
- `npm run lint`、`npm run smoke`、`npm run check:architecture` 通过（2026-12-29，第 2 轮修复定稿后）。
- 修 B403、B413 之后（2026-12-29，最终内容）：
  - 全量单测（分 4 片）12,605 条里 12,602 条通过，跳过的 3 条只在 Windows 上运行。
  - 全量集成（并发 6）123 个脚本、5,594 条用例全部通过，其中 `statement-currency-value-mapping.js` 113 条、界面夹具 862 条；第七节已回写。
  - `npm run lint`、`npm run smoke`、`npm run check:architecture` 通过。
  - 新增的单测与集成用例在修复前的代码上都失败，真实应用返回“明细账单可导出，余额账单可导出”。
  - 真实应用界面（临时数据目录、虚构账户与账单，自动确定账户）：写法不同时弹窗列出是哪一行、哪一份账单用的是补上的币种，不能导出；勾选并配置 US 后，补成 USD 的可以导出，补成 MXN 的仍拒绝。确认页选定账户的弹窗由界面夹具覆盖，没有在真实应用界面上点过。
- 未验证：真实账单、真实账户表、Windows（B393）。

## 8. 合入 release/v3.2.38 时的接缝（B395）

- `fix/statement-multi-segment-misread` 新增的 `statement-segments.js` 用 `parseDateValue` 判断交易行，没有带日期顺序。合入后要传模板的 `dateParseOrder`，否则 14 位日期的多段账单漏读一段时看不出来。⚠️ 资金口径
- `feat/statement-cp932-source` 与本分支都改了 `matchFileToTemplate`、`matchesTemplateHeaders`、`probeSourceFilesHeaderOnly` 里的读取选项。合并时两边都要保留：对方的 `statementSourceReadOptions(template, filePath)`，本分支的 `exactSourceText`、`dateParseOrder`，以及 `layoutMismatches` 多带的 `expectedHeaders`、`headerRows`。⚠️ 资金口径
- `feat/statement-cp932-source` 同样把模板包升到 v20。两个分支在同一版本发布时共用 v20，`resolveTemplateBundleVersion` 与注释合并即可；不在同一版本发布时，后发的要改用下一个版本号。它改正乱码列名时不处理币种映射：设置里存的是单元格的写法，不是列名；照着乱码填过的写法会被整份拦下，不会记错。它的 `template-header-rename.test.js` 要求每个模板列都归类，合并后把本分支新增的 `currency_value_mapping_json` 登记到 `OTHER_COLUMNS`，否则该单测失败（对方 B399 已记）。
- 手册第 51、53 条和 backlog B390～B392、B396～B402、B404、B405、B407～B412 由其他分支占用，本分支用第 52 条、B393～B395、B403、B406、B413。
