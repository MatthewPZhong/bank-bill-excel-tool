# 余额校验（网银账单生成模块的模式之一）

v3.2.24 新增。用银行给的余额账单核对「设置 → 余额管理」里的余额（`balance-seeds/<银行段>.json`），余额管理没有的记录补入。需求与决策见 [spec](../../../changes/v3.2.24/feat/balance-check/spec.md)。

## 职责

| 位置 | 职责 |
| --- | --- |
| `index.js` | 纯逻辑：余额账单行的提取与合并、与余额记录的比对、缺失记录的补入、结果汇总与结果表。不读原始账单、不弹窗 |
| `src/main.js` `registerBalanceCheckHandlers` | 三个 IPC：选文件并按余额账单模板映射、运行、另存结果；导入内容只在内存（`balanceCheckSession`），重新导入即替换，不跨重启 |
| `src/renderer/controllers/statement.js` | 模式 `balance-check`：【导出明细】【导出余额】改作【开始运行】【导出结果】，可运行 / 可导出状态与制作网银账单分开保存 |

余额账单的取值规则与明细账单相同（`buildStatementGenerationConfig` 取配置，`buildBalanceCheckMappedRows` 调 `buildMappedRows`）：账号经渠道账户映射换成 MerchantId，币种经币种映射表规范化（没有币种列时取账户映射的无币种兜底币种）；只取 Balance、BillDate、MerchantId、Currency 四个字段，模板上的发生额规则、拆分/合并、原始账单预处理不参与。读取时带 `balanceStatement: true`（见 `backend/file-service.js`）：

- 余额的源值（清洗前）记在 `rowMetas[i].sourceBalance`，由 `parseStatementBalance` 按明确的金额写法解析；
- 账单日期不回退到宽松解析，无法识别的日期原文记在 `rowMetas[i].invalidBillDateText`，该行记为无法校验（不整份拒绝）；
- 无法核对原值的长数字逐行提示（`long-number-unverified`），币种未匹配提示（`currency-unmapped`）按行号消费；
- 遇汇总标签停止读取的位置记在 `mappedRows.summaryBreak`，其后还有内容时主进程整份拒绝；
- 四个字段的源单元格是 Excel 错误值、没有结果的公式（分隔符文本按原文标记判定，不看读出的值是否以等号开头）、编码有损（含 `="…"` 还原后的文本）、在合并区域（读取库不认的写法按工作表原文补上）或数组公式结果区域里且不是首格、工作表写法不规范时读成空白（`cellPresenceUnverified`）、文本型工作簿整行原文无法核对（读取层 `markRowUnknown`，逐格标记里键 -1）时记在 `rowMetas[i].unreadableFields`（区域按列二分查找），该行记为无法校验（不当成空值、不取兜底币种）；文本型工作簿（网页表格、扩展名为 `.xls` 的分隔符文本）按单元格原文取值（读取层 `includeTextSourceMarks`），拿不到原文的推断数值同样记入 `unreadableFields`。逻辑取值只核对取值时实际查看过的候补（`collectBalanceStatementUnreadableFields`）；
- 账号单元格是数值、按数字格式显示的文本与数值不同（读取层 `markNumberDisplayTextCells`，只差千分位的不算）、数值账号在带数字格式的条件格式区域内（`markXlsxNumericCellFacts` 的 `conditionalNumberFormat`，xls 有 CF12 记录时整表按此处理）、自身没有样式而行列继承的格式无法确认原样显示（`inheritedNumberFormat`）、十进制原文被舍入或拿不到原文，账号含工作表写不进的字符，余额单元格是数值、超过 15 位有效数字时同样记入 `unreadableFields`；
- 工作表声明范围之后仍有内容的行号记在 `mappedRows.beyondRangeRowNumbers`，主进程整份拒绝（`BALANCE_CHECK_ROWS_OUTSIDE_RANGE`）；xlsx 工作表写法无法核对（`isCanonicalSheetData` 不通过）时 `mappedRows.cellPresenceUnverified`，同样整份拒绝（`BALANCE_CHECK_SHEET_UNVERIFIED`）；xlsx 文本格逐格按原文解码核对（`markXlsxTextCellFacts`）；读取侧的残留风险见 backlog B173；
- 只有错误值、公式、编码有损单元格的行不按空行略过（读取层 `keepCellMarkedRows`），汇总行之后出现时算「还有内容」；只解析第一个工作表（`onlyTargetSheet`）；
- 没有币种列时兜底币种与 MerchantId 按同一个键（去掉账号中间的空白）查账户映射；
- MerchantId 按币种取大账号时，币种没有维护大账号的行逐行提示（`currency-big-account-unmapped`），不整批阻断。

币种须是币种映射表里的英文代码（`extractBalanceStatementRows` 的 `currencyCodes`，主进程总是读取映射表）：只由字母组成的写法在行映射里不查表，这里不放行；中文名称只认精确名称，不做模糊匹配（`buildMappedRows` 的 `balanceStatement`，第 7 轮）；命中的按大写代码查重、比对；补入沿用余额文件里该账号已有的币种写法（按写入前重读到的文件确定，制作网银账单按写法区分账户），没有已有记录时写大写代码，已有多种写法时不补入（release/v3.2.24 Codex 审查第 4、5 轮；冲突同样只按写入前重读判定，第 7 轮）。余额文件里日期不是 `YYYY-MM-DD` 的记录（`irregularSeedDateOf`）：换算后是同一天的不比对也不再补一条，换算不了的不补入，提示改正（第 7 轮）。

表头核对（release/v3.2.24 Codex 审查第 2–7 轮）：表头行有无法确认原值的格（`headerUnverifiedRowNumbers`，含疑似另一段表头、但有读不出原值的格的行，见读取层 `suspectHeaderRowNumbers`）、与模板表头不完全相同却含多个模板列名的行（`headerLayoutRowNumbers`：命中的表头之后含两个以上即算，含汇总行之后只在其他列出现的表头；之前的至少含 max(2, 模板列名数 − 1) 个，表头上方的账户摘要不算）、取值引用的列名在各段表头整行里不止一列（`duplicateHeaderColumns`，报错上下文只留列号）时整份拒绝；命中的表头之前的疑似表头只在与命中的表头之间还有内容时才算。csv 里恰好等于 Excel 标准错误值的格按错误值标记（读取层 `markTextSource`）。

模板识别：明细账单模板与余额账单模板（`templates.template_type = 'balance'`，必须是渠道子模板）放在一起按表头识别，取最精确的命中后按模式取用（`matchFileToTemplatesByType`）；最精确的命中属于另一类时不读入、提示切换模式。制作网银账单的导入同样处理。

【开始运行】前按当前的模板、账户映射和文件重读一遍，指纹与导入时不同即返回 `BALANCE_CHECK_SESSION_STALE`，不比对、不写入。

## 比对与写入口径（资金相关）

- 来源：同一批里文件名相同的余额账单带上所在目录（`balanceCheckSourceNames`），结果里能区分原件。
- 键：余额文件（渠道名银行段对应的磁盘文件名，见 `balanceSeedFileNameOf` / `balanceSeedFileKeyOf`）+ 账号 + 币种 + 日期。同键多行余额数值完全相同才合并，否则都记为无法校验；同键里有一行本身无法校验、且其账号币种日期都已确认（`keyConfirmed`，长数字账号无法核对原值时不算确认）时其余行也不补入；同键出现在共用余额文件的多个渠道时都记为无法校验（归属与附加值都随渠道不同）。同一批里两个渠道的文件名只有大小写或字符写法不同时都记为无法校验（区分大小写的文件系统上是两个文件，不按同一个读写）。
- 余额按数值保存：`parseStatementBalance` 只取十进制写法与原文相同的数值（`isLosslessDecimalText`，很小的数不按指数写法比较），存不下全部位数的记为无法校验；直接给出数值时超过 15 位有效数字的同样不取；xlsx 数值单元格（省略坐标时按行内顺推；拿不到原文时 `numberLiteralUnverified`，按无法确认）与 SpreadsheetML `Number` 单元格（`scanXlmlNumberLiterals`）的十进制原文按数值保存时被舍入的，由读取层按原文判定（`file-service/readers.js` 的 `numberLiteral` 标记，十进制规整见 `file-service/decimal-text.js`）。
- 余额文件里同键有多条记录时该条记为无法校验，不取其中一条（与余额管理的 `BALANCE_SEED_DUPLICATE` 同一种数据）；补入时重读到的同键多条（`existing[].recordCount`）同样处理。
- 可比余额：记录的生成方式为「账单里的余额」「通过发生额计算」时先扣回截至该日的余额附加值（生成结果已含附加值；「通过发生额计算」生成时附加值按分取整逐日叠加，截至该日有超过两位小数的附加值时无法还原，记为无法校验）；「人工录入」「余额账单」按原值。附加值文件按记录的归属名（`templateName`）取（`adjustmentBankNameOf`）：余额文件按银行段规整空白后命名、余额附加值文件不规整，同一个余额文件里的记录可能来自附加值文件不同的渠道；没有归属名的旧记录按导入的渠道。其余与 `statement-generation-business.js` 的 `statementSeedOriginalBalance` 同口径（该函数按当前渠道取附加值，见 backlog B171）。
- 差额 = 余额账单余额 − 可比余额，按十进制精确计算（`addDecimals`，不经浮点误差）后原样写进结果，不能无损写成 Excel 数值时写十进制文本（`exactDifferenceValue`）；绝对值小于 0.005 为一致，与 `verifyStatementEndingBalance` 相同。
- 读取：余额文件用 `readBalanceSeedRecordsStrict`、余额附加值用 `readBalanceAdjustmentsStrict`，文件损坏、有读不出来或写不回去的记录（账号、币种、日期写成按原样写回会变的 JSON 数字，余额不是有限数值，或余额原文的位数存不下——JSON 数字按 `JSON.parse` 的 `context.source` 核对；附加值不是有限数值或原文位数存不下、生效日期不是有效的 `YYYY-MM-DD`）即报错；两种文件都按严格 UTF-8 解码（非法字节报错）；附加值文件只有 `ENOENT` 按没有附加值，其余读取错误报错，只读一次、按同一份内容校验与解析；全部读取与比对完成后才开始写入。
- 余额附加值文件带 UTF-8 BOM 时不比对（制作网银账单的 `readBalanceAdjustments` 按没有附加值读取，两边理解不同）；账号、币种、生效日期写成按原样读出会变的 JSON 数字时报错（页面同样）。
- 写入只补缺失：`appendMissingBalanceSeedRecords`，每个余额文件读一次、写一次，只追加文件里没有的记录，归属名为渠道名，生成方式「余额账单」。写入时发现记录已存在则按现有记录比对，不覆盖。重复运行幂等。本模块不调用会覆盖的写入。
- 落盘（`commitBalanceSeedRecords`）：先把原文件写进 `<余额文件>.补入前备份` 并落盘，再原地改写，成功后删除备份；改写失败时写回原内容。不用「写临时文件再改名」：改名会换掉文件编号，生成链按 `getBalanceSeedFileIdentity` 记着的人工补录保护会失效。备份残留（写回也失败或进程中途退出）时无损读取报错，由用户核对后处理。落盘前确认文件与合并时读到的是同一版本（`expectedContent`），变了就不写（`BALANCE_SEED_FILE_CHANGED`）：备份落盘后用待写文件的句柄再核对一次再截断，改写后核对路径仍指向该文件；文件原本不存在时先取得同一把「写入中」互斥（标记内容写明首次补入，中断后据此提示）再排他创建（`wx`），持有到落盘或清理结束，标记删不掉时随 `backupLeftPath` 带出；文件系统不提供文件编号（ino 为 0）时开始前就停止；余额种子文件带 UTF-8 BOM 时无损读取报错；被抢先创建时同样按被改动报错，写完核对路径仍指向本次创建的文件，只清理路径仍指向本次所开文件的；备份先排他写成 `.补入前备份.写入中`、落盘后用硬链接排他发布为正式备份（`publishBackupExclusively`），两者之一已存在即另一次补入正在进行，发布后「写入中」副本删不掉时撤回正式备份、不改写；生成、补录、余额管理的写入（`writeBalanceSeedRecords`）不经过这一互斥（backlog B172）；文件身份按 bigint 的 dev + ino 比较；新内容已写完、只是备份删不掉时照常返回写入的记录，备份路径随 `backupLeftPaths` 带出并提示用户。
- 「余额账单」记录与「人工录入」同口径（银行原值，可作断档锚点，同日生成结果与之不一致时须确认替换），见 `backend/balance-seed-store.js` 的 `ORIGINAL_VALUE_SEED_GENERATION_METHODS`。

## IPC

| 通道 | 登记 |
| --- | --- |
| `balance-check:import` | exclude · staging-preflight-only（选择框 scope `statement-generator`） |
| `balance-check:run` | support-action · balance-seed |
| `balance-check:export` | support-action · user-document-export |

与余额管理、账户管理一致，不进冻结的任务清单，不登记存档中心：导入只读，运行只写余额文件，结果由用户另存。补入的记录逐条写活动日志（最多 200 条），只写渠道、账号位数、币种和日期，不写完整账号与余额。脱敏用的账号含映射前的源账号（行的 `sourceMerchantId`）；读取中途抛出的异常带 `balanceCheckAccountValues`（不可枚举）供脱敏。失败路径经 `createBalanceCheckFailureResult` / `createBalanceCheckErrorResult`：界面显示原文（处理明细直接弹窗），写进活动日志与报错文件的摘要、明细、上下文中已知账号整体替换、其余连续 4 位以上的数字只写位数。结果表里引用的原文与每个单元格都有长度上限，Excel 写不进的字符写成 `[U+FFFF]`，金额超过 15 位有效数字时写精确文本（`buildBalanceCheckSheetRows`）；条数超过单表上限（`BALANCE_CHECK_RESULT_ROW_LIMIT`）时 `runBalanceCheck` 在读写前拒绝。

## 验证入口

- 单测：`tests/unit/main-process/balance-check.test.js`、`tests/unit/main-process/statement-balance-template.test.js`、`tests/unit/backend/database/template-type.test.js`、`tests/unit/backend/balance-seed-store.test.js`（无损读取、批量补入与落盘、余额附加值两级读取）
- 生成层口径：`tests/unit/main-process/statement-balance-verify.test.js`（「余额账单种子按银行原值」「红线-回写7b」）、`tests/unit/main-process/statement-balance-gap.test.js`（「断档内的余额账单种子」）
- 集成：`node scripts/integration/statement-balance-check.js`
- 界面：`node scripts/test-renderer-lifecycle.js statement-controller balance-management configuration-dialogs`
