# TechDoc — 网银账单打通账户管理

> 对应 `spec.md`；目标版本 v3.2.31；适用分支 `feat/statement-account-table`；基线 `v3.2.30`

## T1 数据层

- `account_mappings`、`statement_channel_account_mappings` 加列 `bill_currency TEXT NOT NULL DEFAULT ''`，唯一键改为（归属, `bank_account_id`, `bill_currency`）。SQLite 不能改唯一约束，按“新表 → 复制 → 换名”在一个事务内重建；判断依据是列是否存在，重复启动为空操作。有数据时先备份（`pre-account-mapping-currency`），备份失败则不迁移、下次启动重试。
- 迁移未完成时读取以空币种代替，写入带币种的映射会报错，存量行为不受影响。
- 共用地区存 `templates.shared_locations_json`、`statement_channels.shared_locations_json`（方案写的是新表；一个归属只有一份、随归属删除，用列更简单，不需要外键与清理）。值为地区名数组，空为未勾选。
- 曾经作为共用地区输出过的名称（「银行-地区」）另存 `app_settings` 的 `statement_shared_output_names`，只增不减：写入共用地区、归属改名时由 `rememberSharedOutputNames` 在同一事务里记下，取消勾选、删除模板后仍在。用来区分「取消勾选的地区」与「模板改过名」的旧余额。
- 冲突处理：`mergeAccountMappingSources` 与冲突表仍按账户号（`bank_account_id`）判断。一个账户号的设置是它的全部行（币种 → 账号、缺币种时填），两个来源的整组设置不同才算冲突，候选为整组行；旧候选（单行）照常读取。

## T2 账户来源

- `src/backend/database/statement-account-source.js`：从 `bank_account_snapshot` / `bank_account_rows` 建索引（按 `snapshot_no` 缓存），给出：按输出身份（银行 + 地区集合）列可用账户、按账号查渠道、银行与地区下拉选项、没有可用账户时的原因。
- `AppDatabase.getTemplateMappings` / `getTemplateBigAccounts` 对 MerchantId 为 `__FIXED__:__MULTI_BIG_ACCOUNT__` 的模板返回账户表里的账户，识别、确认页、行币种核对、月度余额、余额附加值因此同一来源；仓储层函数与模板包导出仍读 `template_big_accounts`。保存这类模板的映射不改动已存的大账号。
- 月度余额另传 `includeInactive`，停用账户带 `inactive: true`；去重键为银行、地区、账号、币种（`monthly-balance.js`）。
- 放在数据层而不是方案里的 `src/main-process/statement-accounts/`：调用方都经 `AppDatabase` 取大账号，在门面替换只有一处。

## T3 按 ID + 币种取账号

- 生成配置里的 `accountMappingByBankId[bankId]` 增加 `byCurrency: { USD: { clearingAccountId } }`；没有留空行时 `clearingAccountId` 为空。
- 账单账号列（`file-service.js`）：取 MerchantId 时带上该行币种查映射；已按币种维护但取不到时 MerchantId 留空，并在 `rowMetas[].unmappedAccount = { bankId, currency }` 记下，由生成前核对拦下。
- 账户号带 `byCurrency` 或模板勾选共用地区（`sharesLocations`）时 `resolveCurrencyValue` 关闭模糊匹配；勾选共用地区时另关闭「缺币种时填」兜底。
- 「币种取自账单内容」模板：已按币种维护的网银账单账户号作为一个候选账号进入名称识别与确认页，带 `currencyMerchantIds` 与 `defaultMerchantId`；分配时逐行换成清结算账号，换不出的行同样记 `unmappedAccount`。
- 只要映射里有 `byCurrency`，生成配置就加载币种映射表，拆分行的币种名称先认成代码再换账号。行的币种来自账单还是「缺币种时填」记在 `rowsWithFilledCurrency`，后者取留空行的账号。
- 合并组在求净额之前核对各子行「币种 + 账号」，不同则报 `ROW_ACCOUNT_MERGE_UNRESOLVED`。
- 账号取自账单列的条目带 `accountFromSource`，确认页跳过、分配时原样保留；只标 MerchantId 映射到账单列的模板，固定值单账号模板行为不变。要选大账号的文件都只有表头时报 `BIG_ACCOUNT_FILES_HEADER_ONLY`。
- `assertSourceRowAccounts`（`statement-account-check.js`）在识别 / 选择大账号之前拦下账单自带账号的问题：单模板入口在 `buildPendingBigAccountFileEntries` 映射后，按文件名映射在算出候选大账号后（候选多于一个时另核对 `accountFromSource` 条目的空账号）。放在这里是因为选定大账号会整块改写 MerchantId 并清掉 `unmappedAccount`，之后的核对看不到。
- 名称识别的映射命中带 `byCurrency`，换出的账号与按币种维护的账户号同名时返回 `ambiguous / account-id-collision`。

## T4 生成前核对

核对逻辑独立为 `src/main-process/statement-account-check.js`（`createStatementAccountCheck`），取代 `assertRowCurrenciesFromContent` 的实现，核对三类行：带 `unmappedAccount` 的行（所有模板）；MerchantId 取账户表的模板；勾选共用地区的模板。账号 + 币种须在账户表可用，且渠道属于模板输出身份或共用地区。错误码沿用 `ROW_CURRENCY_NOT_MAINTAINED`，多组汇总与脱敏机制不变。

## T5 按地区输出

- `groupStatementEntriesForGeneration` 对勾选共用地区的归属，先把每个条目按行的账号拆成各地区的条目，再以 `channel:<id>@<地区>` / `template:<id>@<地区>` 分组；组配置的模板带 `outputNameOverride`，`resolveStatementOutputName` 优先取它，文件名、余额银行名与所在地、种子、余额调整、补录提示由此都按地区。
- 模板自己的地区用输出名称原样（可能带第三段），共用地区用「银行段-地区」（`createLocationOutputNameResolver`）；同批拆出的全部名称与拆分前整组的源文件路径 `locationBatch = { outputNames, sourceFilePaths }` 随组配置带到生成，供双模板核对读整组文件、排除别组的账户；不属于任何一组的账户归第一组报告。
- 各地区的组配置取该地区条目命中的第一个仍存在的模板，不沿用整组的。
- 「导出全部」的核对在任何一组写出之前做完。
- 账号未确定或查不到地区的行留在模板自己的地区，由 T4 拦下。
- 会话里保存拆分前的条目，重新生成时再拆。
- 拆分为纯函数 `src/main-process/statement-location-split.js`。收支都为空或 0 的行跟随同一文件里前一笔交易，不单独成组；文件级提示与统计只留在第一份，按行的提示随行；同一源行拆到几个地区时留在其中第一个（`resolveIssueLocations`）。
- 指定勾选共用地区的模板导入时走多组生成流程（匹配范围固定为该模板），不新增第二套输出代码；只有一个文件、一个模板时也分组（`entriesShareLocations`）。

## T6 余额归属

一个归属（模板 / 渠道）可对应多个输出名称：`ZXC-US` 加各共用地区。余额管理的可见性、归属判断、导入与导出按名称集合判断；写入时记录的 `templateName` 用该行地区的名称。一条余额属于哪个地区先按账户表，账户已停用或不在表里的按写入时的名称，都定不出时按归属自己的名称（`outputNameOf`）。属于没有勾选的地区的余额不适用这条回退：`misplacedChannelsOf` 按 spec §3.2 的三条给出它所属的渠道（账户表取 `listStatementBankAccountLocations`，只看同一银行、含停用；曾经共用过的名称取 `listRememberedSharedOutputNames`），Billflow 在撤回上次投递之后、结转之前拦下（`AUTOMATION_BALANCE_LOCATION_NOT_SHARED`）。

余额校验与双模板核对：余额账单的行按账号定地区，定不出的按「无法校验」处理，不默认归到模板自己的地区；同一份银行文件含多个地区时，各组只核对本组账户（`excludeBankAccount`）。

【导入余额】按每行的银行名 + 开户地找归属，涉及多份余额文件时用 `createStatementOutputJournal` 整体还原。账号在账户表或已有记录里属于别的地区时该行阻断：账户表用 `listStatementAccountLocations`（返回 null 表示判断不了），其次看同一账号 + 币种其他日期的写入者（`misplacedOwnerOf`）。都判断不了时核对同一文件里的开户地（`channelsByAccount`），在判断各行能否导入之前登记，找不到渠道的行也算。

双模板核对归不到账户的银行行只由第一个地区报告（`reportsUnattributed`）；账号、币种齐全只缺日期的已定位到地区，由该地区报告。

## T7 Billflow

见 spec §3.4。分渠道交付写入账本字段 `deliveryMode`（`merged` / `by-channel`，缺省为 `merged`），`decideDelivery` 在内容指纹相同但交付方式不同时判为重新生成（同一次投递只是补写回执时仍按原产物）。设置键 `automation_split_channels`，IPC `automation:set-split-by-channel`。分渠道以输出名称（银行-地区）为单位，不以银行对照里的归属为单位；自检按「渠道 + 账号 + 币种 + 日期」比较，不同银行的同号账户互不影响；没有一笔交易的组生成余额失败时告警带 `withoutTransactions`，分渠道交付且另有渠道有交易时忽略它；一行明细都没有的组在生成前核对就会报错，由 `skipsEmptyGroups` 跳过并留同样的告警；账户表是否可用由 `getAccountTableBlockingMessage` 在任务开始时核对；「有交易必有余额」按明细 Channel 列对应的余额文件分开判断。

## T8 模板包 v17

含非空共用地区或带 `billCurrency` 的账户映射时写 17；字段 `sharedLocations`（普通模板条目、渠道条目）与映射行的 `billCurrency`，没有用到时都不写，包内容与旧版一致。

导入时 `src/main-process/template-bundle-shared-locations.js` 按「本机归属 + 本包已导入的归属」逐条核对，冲突的模板、渠道跳过并写进导入结果；写入与渠道归属还原在同一事务。包里没有共用地区时保留本机的：同名普通模板归入渠道时地区移到渠道；本机属于共用渠道、包里却是不属于渠道的模板时跳过，避免丢掉地区后按模板名出账。有冲突的条目先推后、等其他条目导入后重试，一轮没有推进才跳过；写入某个条目只取代它自己与同名渠道原来的归属，同渠道其他模板等各自导入时再取代；没有导入的条目用 `skip` 记下。重试阶段的核对（`assumesPending: false`）要求还没有轮到的条目导入或跳过都没有冲突，最后一轮才按都会导入核对；v4 及更早的包由 `createLegacyBundleChannelNameResolver` 推出渠道名，被跳过的主模板不算；`upsertTemplate` 用 `sharedLocationsChecked` 跳过按当前库的核对，还原时先清掉包里写明的各归属的共用地区再逐个写入核对。`supportsAccountMappingBillCurrency()` 为假且包里有按币种的映射时，写入前整包拒绝。

## T9 界面与接口

- 银行渠道名、地区下拉取自 IPC `channel:list-account-banks`；导入模板与重命名共用 `createBankRegionPicker`。
- `template:get-mappings` 另返回 `balanceAccounts`（清结算账号，含自有），供余额附加值使用（`listTemplateBalanceAccounts`）；`bigAccounts` 仍含网银账单账户号，供大账号选择。
- 显示名 `displayName`（`ZXC-US/EU/AU`）由仓储的 `listTemplates` / `getTemplate` / 渠道列表给出，读写一律用 `name`。
- 旧「维护大账号」弹窗组件与 `big-account:*` 通道没有入口，暂未删除。

## T10 回退

降级到 v3.2.30：两张映射表多一列、唯一键更宽，旧版按列名读写，可以启动；已按币种维护的多行会被旧版当成同一账户号的多条设置（取最后一条），降级前须清掉按币种的映射。升级前的备份可直接恢复。
