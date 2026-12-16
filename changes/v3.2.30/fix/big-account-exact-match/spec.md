# Spec — v3.2.30 网银账单：提取大账号默认只认完全相同，新增「采用双向子串识别账户号」

> status: apply（实现与本地验证完成，未提交；验证结果见 §9，人工复核项见 §7.3）
> created: 2026-12-14
> updated: 2026-12-15
> 目标版本：v3.2.30（暂定，发版时按 weekly-release 调整）
> 适用分支：`fix/big-account-exact-match`
> 分支基线：标签 `v3.2.29`（`a855b3a1`）
> 依据：2026-12-14 对话中用户的排查请求与决策（含审批计划时两次调整取值顺序）
> 格式来源：`changes/v3.2.28/feat/statement-negative-amount-template-export/spec.md`

## 1. 背景

用户 2026-12-14 反馈：用网银账单生成模块导入 Verto 的 `NGN Wallet 1` 账单（CSV），在「网银账单解析大账号确认」页点【提取大账号顺序】，识别出的是 `413469 / USD`，正确应为 `0791530292 / NGN`。模板的账户映射里已维护 `NGN Wallet 1 → 0791530292`。

用附件隔离复现（只读）得到的原因：

1. 大账号匹配是双向子串。表头上方的「交易笔数」单元格 `1` 是 `413469` 的一段，算模糊命中；多个模糊命中时取最后一个，结果随大账号维护顺序变化。
2. 直接匹配只要有结果（哪怕是模糊的），账户映射的精确结果就不再生效。

## 2. 代码现状（必须有出处，行号为 `v3.2.29`）

- **匹配函数**：`matchMerchantIds`（`src/main-process/big-account-recognition.js:17-28`）。完全相同返回 `exact`；去掉空格、横线、下划线、括号后相同，或一方包含另一方，返回 `fuzzy`；`requireFullMerchantId` 只保留「单元格包含完整账号」一个方向。
- **直接匹配**：`findBigAccountMatchInRows`（`src/main.js:18591-18615`）从表头向上逐行扫描，`exact` 立即返回，`fuzzy` 持续覆盖。
- **账户映射候选**：`buildBigAccountRecognitionBasis`（`src/main.js:3199-3326`）按精确、模糊、没有完整写出三组排列候选；v3.2.29 起带空格的网银账单账户号须完整出现在单元格里，整格只差空格算精确，不带空格的仍是双向子串（3227、3292-3295）。`finalizeBigAccountRecognitionBasis`（3328-3430）取本段内第一个候选的清结算账号。
- **取值顺序**：`buildBigAccountOrderEvidence`（`src/main.js:18808-18817`）先用直接匹配，没有结果才用账户映射。
- **只有这一处用宽松匹配**：`identifyAccountsFromRecognitionBasis` 的调用方只有 `buildBigAccountOrderEvidence`（18698）一处保留子串；自动放行路径 `resolveDirectBigAccountRecognition`（3617、3655）传 `allowSubstringMatch: false`。
- **提取入口**：IPC `file:extract-big-account-order`（21177）→ `extractBigAccountOrderFromEvidence`（18863），结果在「确认大账号顺序」弹窗里由用户确认，可逐行【编辑】。
- **开关映射行先例**：v3.2.28「发生额存在负数」（`main.js:1557-1558`、`isNegativeAmountConversionEnabled` 4947、保存规范 9849、生成配置 13214、模板包 v15 4412；渲染端 `configuration.js:5226`、`5532`）。

## 3. 目标

### 3.1 范围

- 必做：§4 的两个功能点。
- 明确不做：
  - 不改不经确认自动放行的路径（`resolveDirectBigAccountRecognition`）。
  - 不改 `matchMerchantIds` 的缺省行为，不改账户映射换出的清结算账号与维护列表之间的比对（`findSelfInputBigAccountBridge` 里的配置对配置）。
  - 不改按文件名 / Sheet 名识别的规则（`big-account-name-recognition.js`）。
  - 不升版，不改 `CHANGELOG.md`、`docs/USER_GUIDE.md`、升级弹窗说明（发版时按本 spec 写）。

### 3.2 已确认决策

| 编号 | 决策 | 来源 |
| --- | --- | --- |
| D1 | 不勾选（默认）时的取值顺序：与大账号完全相同的单元格 → 账户映射的精确结果；都没有即未识别 | 用户，2026-12-14 |
| D2 | 勾选「采用双向子串识别账户号」时的取值顺序：与大账号完全相同的单元格 → 账户映射的精确结果 → 大账号的模糊结果 → 账户映射的模糊结果 | 用户，2026-12-14 |
| D3 | 「完全相同」指单元格去掉首尾空格后与账号一字不差。账号与别的字写在同一格（`账号：0791530292`、`NGN-0791530292`）、只差分隔符（`0791-530-292`）都不算，属于模糊结果 | 用户，2026-12-14（答复「不算，只认完全相同」） |
| D4 | 与大账号完全相同的单元格、与账户映射完全相同的单元格同时出现且指向不同账号时，取大账号（保持现状） | 用户，2026-12-14 |
| D5 | 新勾选行在映射关系管理 → 个性化映射设置，名称「采用双向子串识别账户号」，默认不勾选，按模板保存 | 用户，2026-12-14 |

### 3.3 实现假设（低影响、可回退；验收时如不符合预期再调整）

| 编号 | 假设 | 理由 |
| --- | --- | --- |
| A1 | 账户映射的「精确」沿用 v3.2.29：带空格的网银账单账户号与单元格只差空格时算精确（`NGNwallet 2` 对 `NGN wallet 2`） | 与明细取值忽略空格的口径一致；用户答复 D3 时选项说明里已写明 |
| A2 | 模糊结果沿用现有逻辑：双向子串、同一档里取最后一个、v3.2.29 对带空格账户号的规则，只是排到两档精确之后 | 勾选即「恢复原来的识别方式」，不另造第三套规则 |
| A3 | 开关存为映射行（勾选 `是`、未勾选为空），不加列、不迁移。有模板勾选时写模板包 v16，v3.2.29 及更早版本整包拒绝 | 沿用 v3.2.28「发生额存在负数」。旧版规范映射时会丢掉这一行；虽然旧版本身就是双向子串，但再导出时勾选会丢失，升级后变成默认口径 |
| A4 | 勾选只对 MerchantId 由大账号决定的模板有实际作用（其他模板不提取大账号），勾选行对所有模板都显示 | 与「优先识读文件名/sheet名」相同 |
| A5 | Tips 文案见 §4.2，由实现方拟定 | 用户未给原文 |

## 4. 功能点

### 4.1 提取大账号的取值顺序

每个账号块（表头上方最多 10 行，范围不变）按下表取第一个有结果的：

| 顺序 | 结果 | 不勾选 | 勾选 |
| --- | --- | --- | --- |
| 1 | 单元格与某个已维护大账号完全相同 | ✓ | ✓ |
| 2 | 单元格与账户映射里某个网银账单账户号完全相同（带空格的只差空格也算），换出清结算账号 | ✓ | ✓ |
| 3 | 大账号的模糊结果（去分隔符后相同、互相包含） | — | ✓ |
| 4 | 账户映射的模糊结果 | — | ✓ |

- 第 2、4 档只在模板 MerchantId 由大账号决定时使用（`selfInputMerchant`）；模板 MerchantId 为「自己输入」时不做第 1、3 档（`skipDirectMerchantLookup`），与现状相同。
- 账户映射换出的清结算账号没有在大账号库里维护时，仍按现状提示「存在未维护大账号」。
- 提取结果里的命中类型：第 1、2 档为 `exact`，第 3 档为 `fuzzy`，第 4 档沿用现状（`exact`，经账户映射）。

### 4.2 勾选行「采用双向子串识别账户号」

- 位置：映射关系管理 → 个性化映射设置的最后一行，紧跟「优先识读文件名/sheet名」（2026-12-15 用户要求；不按 v3.2.28 D7 的名称字数排，其余各行仍按字数）。只有勾选框，没有按钮，文字右上角带 Tips。
- Tips：`提取大账号时，默认只认与大账号或账户映射里的网银账单账户号完全相同的单元格。账单里账号与其他文字写在同一格、带分隔符或写不全（只显示尾号、存成数字丢了前导 0）时勾选：完全相同的仍优先，找不到时改为单元格与账号互相包含即算识别到，可能把交易笔数等短数字误认成账号，提取后请逐个核对。`
- 存储：映射行 `采用双向子串识别账户号`，勾选为 `是`，未勾选为空。
- 模板包：有模板勾选时写 v16；未勾选时版本号与此前相同。

## 5. 影响范围

- `src/main.js`：识别依据构建与定稿、直接匹配、取值顺序；映射行常量、保存规范、生成配置、模板包版本。
- `src/renderer.js`、`src/renderer/dialogs/configuration.js`：勾选行与 Tips。
- `src/main-process/template-header-update.js`：新映射行按开关处理（不引用源字段）。
- 测试：`tests/unit/main-process/statement-big-account-preview.test.js` 等；`scripts/integration/`；`scripts/renderer-lifecycle/fixtures/configuration-dialogs.js`。

## 6. 技术决策

- 识别依据（`bigAccountRecognitionBasis`）按文件构建，勾选状态记在依据上（`bidirectionalSubstring`），多模板同批导入时各文件按自己模板的设置识别。
- 未勾选时，账户映射候选只保留精确的；直接匹配只返回精确命中。两种设置在 `buildBigAccountOrderEvidence` 里走同一段取值代码。
- 账户映射候选记下命中类型，随 `bridgeClearingIdsByBlock` 平行带出（`bridgeMatchTypesByBlock`），取值时据此区分第 2 档与第 4 档。
- 生成配置只在勾选时下发标记，未勾选时配置与此前逐字相同（配置戳不变）。

## 7. 数据 / 状态 / 安全影响

### 7.1 数据与状态

- 不加列、不迁移。存量模板没有这一映射行，等同未勾选。
- 识别依据不落盘，只在内存会话里。

### 7.2 资金口径与人工复核 ⚠️

- **存量模板升级后默认只认完全相同**。以下账单会从自动带出变成未识别，需要给模板勾选新勾选框、补一条与账单写法一致的账户映射，或在确认页手动选：账号与文字写在同一格；账号带分隔符而维护的不带（或反过来）；账号存成数字丢了前导 0 或只显示尾号。受影响的模板数量无法从代码判断，发版说明须写明。
- **勾选后仍有误识别可能**：没有精确结果、只靠片段识别的账单，仍可能被 `0`、`1` 这类短数字带偏，且同一档取最后一个。Tips 已写明须逐个核对。
- **按文件名识别更常被采用**：勾选了「优先识读文件名/sheet名」的模板，此前会因片段命中判为内容与名称不一致、回到确认页；默认只认完全相同后这类假冲突消失。表头上方完整写着别的账号时仍判冲突（`findNameRecognitionContentConflict` 按位置检查不变）。

### 7.3 对账专项审查（2026-12-15，按 `reconciliation-blindspot-pass`）

数据流：原表表头上方的单元格 → 识别依据（`buildBigAccountRecognitionBasis` / `finalizeBigAccountRecognitionBasis`，只在主进程内存里，不跨进程、不落盘）→ 顺序证据（`buildBigAccountOrderEvidence`）→ ① 确认页【提取大账号顺序】（人工点击、人工确认）② 名称识别的自动分配（`recognizedAssignments`：界面不弹确认页，Billflow 自动制作同样采用）。不经确认的自动放行（`resolveDirectBigAccountRecognition`）不读顺序证据，也不读账户映射候选，行为未变。金额、币种取值、行数与导出不在本次改动范围内。

#### [Important] 名称识别少了一类冲突信号 ⚠️ 资金红线（2026-12-15 用户已确认接受现口径）

- 场景：模板勾选「优先识读文件名/sheet名」、未勾选「采用双向子串识别账户号」；文件名写的是账号 A，表头上方只出现另一个已维护账号 B 的一段（如只显示尾号）或另一条账户映射的网银账单账户号的一段。
- 事实与证据：v3.2.29 下按内容的模糊结果是 B，与名称不一致，不采用名称结果、回到确认页；本版默认不产生模糊结果，按名称采用 A 且不弹确认页。完整写出 B（单独一格、与文字同格、带分隔符、读成数字丢了前导 0）仍判冲突，由 `findNameRecognitionContentConflict` 按出现位置检查，未改动。单测：`statement-big-account-name-evidence.test.js`「v3.2.30 顺序证据：内容里只有另一个账号的一段时…」。
- 推断 / 未知：片段无法与笔数、页码这类短数字区分（本次问题的根因正是把它们当成账号），两者只能同进同出；现网有多少模板同时满足上述条件无法从代码判断。
- 资损或审计影响：命中时账单被无人确认地记到文件名里的账号名下；识别日志（info 级，逐文件记文件名、账号、币种、来源）仍会记录。
- 处置：按已确认口径保留（计划中已说明按文件名识别会更常被采用）。只显示尾号的账单本就需要勾选「采用双向子串识别账户号」才能提取，勾选后该冲突信号恢复为 v3.2.29 的行为。2026-12-15 用户确认接受现口径，不改为始终包含模糊结果（备选做法：名称识别的一致性判断始终包含模糊结果、不随勾选变化，改动只在 `buildBigAccountOrderEvidence` 传给名称识别的内容）。发版说明须写明这一变化。

#### [Important] 存量模板提取结果减少（可观测，不静默）

- 场景与影响见 §7.2 第一条。提取不到时确认页逐行提示未识别，由用户手动选择，不会写入错误账号；未维护的清结算账号仍以「存在未维护大账号」终止。
- 处置：已覆盖（集成脚本 ②③、单测「未勾选…」各例）；发版说明须写明。

#### [Minor] 账户映射换出的清结算账号与维护列表的比对仍是子串

- 事实：`findSelfInputBigAccountBridge` 未改（范围外）。单元格与网银账单账户号完全相同、但换出的清结算账号只与某个已维护账号互相包含时，提取结果是那个已维护账号，命中类型为 exact。
- 处置：已覆盖——清结算账号不在维护列表里时，提取先以「存在未维护大账号，本次导入将终止」结束（`maintenanceChecks` 按原文比较），不会落到子串结果上。

#### 结论

1. 资金红线人工复核项：上面第一项，2026-12-15 用户已确认接受。
2. 已新增的自动化测试：见 §9。
3. 必须用真实数据或人工确认的口径：现网哪些模板靠账号片段、同格文字或分隔符写法提取（决定升级后要勾选的模板清单）。
4. 有意设计：默认只认完全相同（D1–D3）；勾选后取值顺序把账户映射的精确结果排在大账号模糊结果之前；模板包 v16。

## 8. 待澄清问题

无。

## 9. 验证记录

### 9.1 与已批准计划的偏离

- `findBigAccountMatchInRows` / `identifyAccountsFromRecognitionBasis` 的 `exactOnly` 缺省为 false（计划写的是 true），只有 `buildBigAccountOrderEvidence` 显式传入。原因：`identifyAccountsFromRecognitionBasis` 也被不经确认的自动放行路径调用，缺省 true 会改变该路径（去分隔符后相等算命中）的行为，超出范围。既有的 `last-fuzzy-wins` 单测因此不用改。
- `findSelfInputBigAccountBridge` 未改（计划写的是让返回值带是否精确）：改为在 `buildBigAccountOrderEvidence` 里读 `bridgeMatchTypesByBlock`，不改变其返回形状。
- 模板包的 v16 断言放在新集成脚本里，`statement-template-bundle-export-selection.js` 只补了符号注入。
- 勾选行的位置：计划写的是按名称字数排；2026-12-15 用户要求改为排在「优先识读文件名/sheet名」之后（该组最后一行），`orderPersonalizedMappingFields` 对这一行不按字数排。改后 `configuration-dialogs.js` 界面用例 245/245 PASS，真实应用截图确认。
- 计划外补充：`statement-long-number-precision.js` 的候选断言随候选新增 `matchType` 更新，并补了未勾选时只留精确候选的对照；`statement-big-account-name-evidence.test.js` 补了 §7.3 第一项的用例。

### 9.2 执行结果（2026-12-15，worktree `fix/big-account-exact-match`，未提交）

| 检查 | 结果 |
|---|---|
| `npm run lint` | PASS |
| `node scripts/check-architecture.js` | PASS（689/689 文件） |
| 全量单测，分 4 片（`UNIT_TEST_SHARD=i/4 npm run test:unit`） | PASS：11199 通过、0 失败、4 个原有跳过（之后新增的 1 个名称识别用例单文件运行 16/16 PASS） |
| `statement-big-account-preview.test.js` | 55/55 PASS（含 4 个 v3.2.30 用例） |
| 新集成脚本 `scripts/integration/statement-big-account-exact-match.js` | 17/17 PASS |
| 其余 `scripts/integration/statement-*.js` 共 25 个，逐个运行 | 全部 PASS（`statement-long-number-precision.js` 首次 31/32，按新候选形状更新断言后 32/32） |
| 其他涉及大账号 / 模板包的集成脚本（`archive-center-deferred-generation`、`bank-statement-many-to-many-review-sheet`、`fund-transfer-recon-account-mapping`、`v2.1.9-sr-fix-1-coverage`） | PASS |
| `node scripts/test-renderer-lifecycle.js configuration-dialogs.js` | 245/245 PASS（含新勾选行用例与排序） |
| 出问题的账单与模板库（只读，不入库） | 未勾选、勾选均为账户映射的账号与币种（exact）；去掉账户映射后未勾选为未识别，勾选为原来的错误结果（fuzzy） |
| 开发版 + 临时数据目录（真实 Main / Preload / Renderer） | 勾选行默认不勾选、位置与 Tips 正确；勾选后经真实保存写入库，重新打开为勾选 |

未执行：`npm run release-check`、全量 `npm run test:integration`（会回写 `rules/integration-test-policy.md`，留到合入 release 前）；Windows 实机；`CHANGELOG.md`、`docs/USER_GUIDE.md`、`docs/VERSION_FEATURE_HISTORY.md`、`release-notes.json` 留到发版。

与本次无关的既有失败（基线 `v3.2.29` 同样失败，未处理）：`scripts/test-v1.5.3-regression.js`（P0-F12）、`scripts/verify-v3-2-6-dialogs.js`；另两个脚本需要本机没有的样例文件 / `--expose-gc`。
