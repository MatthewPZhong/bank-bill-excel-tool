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
| `src/backend/file-service.js` | `buildMappedRows` 的取值与拦截 |
| `src/backend/file-service/{normalizers,readers,variable-headers,cross-sheet-backfill-writer}.js` | 14 位日期的解析，以及变动表头核对、回填写出时的日期顺序 |
| `src/backend/database/statement-account-source.js`、`src/backend/database.js` | 银行内部户归入可用账户，另带只含客资账户的候选 |
| `src/backend/database/{migrations,utils,template-repository}.js` | `templates.currency_value_mapping_json` 的迁移、读写、模板包条目 |
| `src/main-process/statement-account-check.js`、`opened-big-account-recognition.js` | 账户不能用时的提示；多个候选时按内容识别的规则（只改注释） |
| `src/main-process/balance-check/{index,dual-template-check}.js` | 余额校验与自动核对里没有配置的写法 |
| `src/main.js` | 接线：日期选项、两条导入路径的候选数量、生成配置、保存校验、日志、模板包 v20 |
| `src/renderer/dialogs/configuration.js`、`src/renderer/controllers/statement.js`、`src/styles-gemini-extra.css` | 勾选行、【映射设置】弹窗、日期选项、报错弹窗列出明细 |

没有新增 IPC：设置随 `template:save-mappings` 的 `currencyValueMappingConfig` 提交，随模板摘要返回。

## 2. 日期顺序「年月日时分秒」

1. `normalizeDateExportValue` 在 `dateParseOrder === 'YMDHMS'` 时先试 `parseCompactDateTime`：整格 14 位数字，年月日经 `buildDateObject` 核对，时 0～23，分、秒 0～59。不满足的落到原有分支，与 auto 相同，最后按无效日期处理。数值单元格里的 14 位数字同样认得。
2. 读出后就是 ISO 日期，之后的日期筛选、重复判断、余额、Pending 判定都不用改。
3. `readRowsWithMetadata` 新增 `dateParseOrder` 选项，只传给 `assertVariableHeaderLayout`，读出的值不变。`isTransactionLike` 按它认日期，不传时等同 auto。`isAccountNumber` 不传：14 位的年月日时分秒是值，不会是列名。
4. 跨 Sheet 回填写出日期时 `YMDHMS` 用 `yyyy-mm-dd`，不按 14 位写回。回填自己的“来源日期格式”没有这一项。
5. 弹窗 `createDateFormatDialog` 的选项与说明改为参数，缺省仍是原来两项，线下调拨单不受影响。

## 3. 银行内部户

1. `NATURES` 把「银行内部户」归入 `client`，账户行另带 `bankInternal`。是否可用仍由 `usable`（正常、参与对账、账号与币种不为空）决定，与客资是同一个判断。
2. `listScopeAccountRows` 把内部户排在同样可用的其他账户之后；`includeBankInternal: false` 时不列。
3. 渠道有可用的内部户时，`getTemplateMappings` 另带 `clientBigAccounts`（只含客资账户）。没有内部户时不带，生成配置与 v3.2.37 相同。
4. 两条导入路径（按文件名映射、指定模板）原来用未勾选时的候选数量，判断多个候选是不是只因放开账户才出现；现在用 `clientBigAccountsOf` 的数量。识别与核对沿用 `recognizeOpenedBigAccount`、`confirmsOpenedBigAccount`，规则不变。
5. 同渠道其他子模板的候选范围包含内部户，来源仍是 `standardBigAccounts`。

## 4. 需要币种映射

### 4.1 设置

- 结构 `{ enabled, pairs: [{ source, currency }] }`。规范化时去掉两列都为空的行；没有勾选、也没有任何一行时为 `null`。
- 保存时勾选了才校验，未勾选保留草稿。`payload` 没有带这个键时库里的值不变。
- 生成前按当前的币种映射表再校验一次：映射表换过、代码没了时拒绝生成，不输出一个不存在的币种。

### 4.2 取值

`buildMappedRows` 有三处读账单的币种，都经过 `readCurrencyValue`：主映射、`normalizeSplitRowCurrency`（拆分行）、跨 Sheet 回填核对账号币种的 `resolveAccountCurrencyStatus`。勾选时走 `resolveMappedCurrencyValue`：先查映射，再认币种代码与完全一致的名称，`allowFuzzy` 固定为 `false`。没有勾选时参数原样传给 `resolveCurrencyValue`。

拆分行平时不查币种表就返回，映射放在这个提前返回之前。写死的币种以固定值前缀开头，不换。

### 4.3 拦截

读完整份之后、`applyCurrencyBigAccountMapping` 之前核对。放在它后面，会先报“没有维护大账号”，让人去【映射管理】补。

| 情形 | 处理 |
| --- | --- |
| 收入、支出都为空或 0 的行 | 不拦，不进明细 |
| 「存在Pending账单」的占位行（拆分第一行没有金额、其他行照常输出，收入写 0） | 拦。Pending 记录的键含币种，CA 写进键里，补上映射后认不出是同一笔，取消时不冲销 |
| 主映射、拆分行写死的币种，所选大账号的币种，账户映射「缺币种时填」补上的 | 不算账单里的写法，不拦 |
| MerchantId 取账户表、还没有选定大账号（`currencyDecidedByBigAccount`） | 不核对，币种随后换成所选大账号的币种 |
| 合并组里各行写法不同、其中有没有配置的 | 记下写法与源行号，整份读完后一起报；净额为 0 的组也报，不当作 0 丢弃 |
| 余额账单、明细+余额账单的自动核对 | 不整份拒绝：记 `currency-value-unmapped` 提示与 `rowMetas[].currencyValueUnmapped` |

- 同一份文件里还有“没有维护大账号”的行时合并成一个错误，明细逐条写明去哪一处补。多个文件沿用 `mapEachCollectingCurrencyBigAccountIssues`，先全部处理完再报。
- 错误码 `CURRENCY_VALUE_UNMAPPED`，`isDetailedImportErrorCode` 与界面两处同名判断都登记，弹窗列出明细。
- 币种列映射错时，写法可能是账号或户名。`logDetailLines` 只写 4 个以内的英文字母，其余写字数。

### 4.4 界面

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
| Minor | MerchantId 取账户表时映射不起作用 | 币种由所选大账号覆盖整段 | Tips、手册写明须同时勾选「币种取自账单内容」 |

核实没有问题：费用行的「字段映射特殊处理」不能覆盖 Currency；跨 Sheet 回填遇到没有配置的写法按冲突跳过或整份拦下；按文件名识别用换算后的币种核对，账单写 US、文件名写 USD 不冲突。

有意设计：勾选后不做近似匹配（spec §5.2）；净额为 0、写法相同的合并组不输出也不拦；余额校验与自动核对逐行标出，不整份拒绝。

## 7. 验证

- 差分（与 v3.2.37 的代码对比，随机账单，交易的真相已知）：
  - 没用新设置：21,500 组逐字相同（16,277 组生成，5,223 组拒绝）。
  - 14 位日期与写成 `yyyy-mm-dd` 相比：6,667 组一致。US、MX 换算与直接写 USD、MXN 相比：10,750 组一致。
  - 勾选后生成的 14,245 组里，没有一组输出了没有配置的写法。
  - 账户口径：没有内部户时 320,000 次比较与 v3.2.37 相同；有内部户时 320,000 次等于 v3.2.37 把它当作客资。
- 单测：`currency-value-mapping.test.js`、`statement-currency-value-mapping-repository.test.js`、`statement-currency-value-mapping-main.test.js`，以及 `normalizers`、`variable-headers`、`pending-bill`、`statement-account-table`、`balance-check`、`dual-template-check` 等的追加用例。
- 集成：新增 `scripts/integration/statement-currency-value-mapping.js`，扩展 `statement-template-date-format.js`、`statement-all-accounts.js`，都含 Billflow。
- 界面夹具：新增 `scripts/renderer-lifecycle/fixtures/currency-value-mapping-dialog.js`；`configuration-dialogs.js` 的行顺序与日期选项同步更新。
- 真实应用（临时数据目录、虚构账户与账单，浅色、深色各走一遍，深色用应用自己的深色时段）：
  - 在界面上勾选「需要币种映射」、填【映射设置】、选「年月日时分秒」并保存，重新打开后设置都在；填错的行列出行号与原因。
  - 含 CA 的账单整份不生成，弹出写法与行号；US、MX 的账单导出明细为 USD、MXN，日期为 2026-12-28。
  - 内部户：账单没写账号时进大账号确认页，客资与内部户都在候选里；写了内部户账号的直接记到内部户。
- 全量单测（2026-12-29，分 4 片）：12,587 条通过，0 失败，跳过的 3 条只在 Windows 上运行。
- 全量集成（2026-12-29，并发 4）：123 个脚本全部通过，其中界面夹具 861 条、新脚本 74 条；`rules/integration-test-policy.md` 第七节已回写。
- `npm run lint`、`npm run smoke`、`npm run check:architecture` 通过（2026-12-29）。
- 未验证：真实账单、真实账户表、Windows（B393）。

## 8. 合入 release/v3.2.38 时的接缝（B395）

- `fix/statement-multi-segment-misread` 新增的 `statement-segments.js` 用 `parseDateValue` 判断交易行，没有带日期顺序。合入后要传模板的 `dateParseOrder`，否则 14 位日期的多段账单漏读一段时看不出来。⚠️ 资金口径
- `feat/statement-cp932-source` 同样把模板包升到 v20。两个分支在同一版本发布时共用 v20，`resolveTemplateBundleVersion` 与注释合并即可；不在同一版本发布时，后发的要改用下一个版本号。它改正乱码列名时不处理币种映射：设置里存的是单元格的写法，不是列名；照着乱码填过的写法会被整份拦下，不会记错。它的 `template-header-rename.test.js` 要求每个模板列都归类，合并后把本分支新增的 `currency_value_mapping_json` 登记到 `OTHER_COLUMNS`，否则该单测失败（对方 B399 已记）。
- 手册第 51、53 条和 backlog B390～B392、B396～B399 由其他分支占用，本分支用第 52 条、B393～B395。
