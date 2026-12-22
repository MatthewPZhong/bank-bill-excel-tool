# 线下调拨单制作：调拨策略表 TechDoc

口径以同目录 [spec.md](spec.md) 为准，本文只写实现与 [v3.2.33 TechDoc](../../../v3.2.33/feat/offline-allocation/techdoc.md) 的差异。基线：正式标签 `v3.2.33`（`367b66e8`）。

## 1. 改动位置

| 文件 | 改动 |
| --- | --- |
| `src/backend/offline-allocation/definitions.js` | 取值方式 `strategy`（「取调拨策略表」）；`STRATEGY_SIDES`：两侧账户列与策略表字段的对应；`TEMPLATE_FILE_VERSION` 1 → 2 |
| `src/backend/offline-allocation/mappings.js` | `strategyLookupOf`（哪一侧要查、用哪一侧查）、`normalizeAllocationStrategies`；`validateTemplateSettings` 多返回 `strategyLookup`；`normalizeImportedTemplate` 按文件版本处理策略表 |
| `src/backend/offline-allocation/row-builder.js` | 策略表为空时整份不读；一行里其余各列算完后再查策略表 |
| `src/backend/database/migrations.js`、`offline-allocation-repository.js` | 新表 `offline_allocation_strategies`；模板的读取、新增、更新、删除都带上策略表 |
| `src/main-process/offline-allocation/service.js` | `saveAllocationStrategies`；提示 `strategy-missing`；模板配置导出、导入带策略表，文案改名 |
| `src/main.js`、`src/preload.js`、`task-policy-registry.js` | channel `offlineAllocation:template:save-strategies`（support-action），preload 方法 `saveAllocationStrategies` |
| `src/renderer/dialogs/offline-allocation.js`、`src/styles-offline-allocation.css` | 模板管理去掉「更新时间」、底栏两端对齐；账户映射与策略表共用 `openTemplatePairDialog`，`templateInHeader` 决定「模板」下拉放在标题右侧（策略表，复用余额管理「渠道」的 `account-mapping-template-select-wrapper`）还是正文上方（账户映射）；映射下拉只给两个账户列加新选项 |
| `architecture/boundaries.json` | 两个 renderer 边界的 `allowedApiFields` 加 `saveAllocationStrategies`，并补登 `policyChanges` |

## 2. 查表

1. `validateTemplateSettings` 由映射得出查法 `{ target, source }`，并把策略表整理成「去掉空格的已知账户 → 对应账户」。保存映射与导入账单都走这里，规则只有一份。
2. `buildRow` 先算其余 19 列。已知一侧取的是最终写出的值，也就是账户映射换算之后的，再去掉空格查表；查到的值按策略表原文写出，同样核对 Excel 能否存下。
3. 对方账户为空记 `blank`，查不到记 `strategy-missing`，两者只出现一个。查不到的账户另记在 `missingAccounts`（`{ account, count, rowNumbers }`，按去掉空格后的账号归并），`service.js` 的 `missingAccountsText` 写成「账户（第 2、3 行）」。已知一侧有整批不生成的问题时，整份账单本来就不生成，不受这里影响。

行号的含义：保存策略表时报的「第 N 行」按界面上的行算，空行也占号；空行不写库。

## 3. 核对重复的时机

| 时机 | 核对什么 |
| --- | --- |
| 保存策略表 | 两列必填、整行重复。已保存的映射正在用策略表时，再核对用来查的一列 |
| 保存映射 | 查法是否成立（两侧不能都选、另一侧要有映射），用来查的一列是否重复。策略表为空放行 |
| 导入账单 | 同「保存映射」，另外策略表不能为空 |
| 导入模板配置 | 只核对结构、必填与整行重复；能不能查留到保存映射与导入账单 |

## 4. 存储与版本

`offline_allocation_strategies(template_id, ordinal, payer_account, payee_account)`，主键 `(template_id, ordinal)`，随模板删除。`CREATE TABLE IF NOT EXISTS`，每次启动执行，已有的表不改。回退到 v3.2.33：旧版不读这张表，其余数据照常可用；但映射里已选「取调拨策略表」的模板，旧版不认识这个取值方式，要在旧版里改成别的取值方式才能生成。

模板配置文件：

| 文件版本 | 来源 | 导入 |
| --- | --- | --- |
| 1 | v3.2.33 | 没有策略表。覆盖同名模板时沿用现有的，返回 `hasStrategies: false` 与 `strategyKeptNames`（现有策略表不为空的）供确认弹窗说明；新增的模板为空表。版本写 1 却带策略表的、或映射里选了「取调拨策略表」的拒绝 |
| 2 | v3.2.34 起 | 必须带策略表，按文件覆盖；写成数字、编码损坏、含空字符、缺内容、规整后与原样不同的，整份拒绝。v3.2.33 导入时提示升级 |

## 5. 验证（2026-12-21，Mac，数据全部合成）

- 单测：`tests/unit/backend/offline-allocation/row-builder.test.js`、`tests/unit/main-process/offline-allocation/service.test.js`、`tests/unit/renderer-offline-allocation.test.js`，以及 IPC 登记的两份计数测试。
- 集成：`node scripts/integration/offline-allocation-pipeline.js`，含从 v3.2.33 库结构升级、策略表取值后回读导出文件逐行核对、模板配置带到另一台电脑。
- 界面：`node scripts/test-renderer-lifecycle.js offline-allocation`；另用临时数据目录启动真实应用，按界面操作走完「改映射 → 空表被拦 → 填表 → 重复行被拦 → 导入 → 导出 → 导出与导入模板配置」，浅色、深色与 70 多位的长账号都截图看过。
- 未做：真实账单与真实策略表试传中台、Windows 实测，见 backlog B332。

## 6. 对账专项审查

⚠️ 资金红线，请人工复核：策略表直接决定付款或收款账户，下面 1–3 项自动测试证明不了业务上对不对。

| # | 级别 | 场景 | 事实与处置 |
| --- | --- | --- | --- |
| 1 | Critical | 策略表里的一对账户填错 | 软件没有依据判断对错，会照着写进每一行，也不提示。处置：人工逐行核对策略表 |
| 2 | Important | 同一个付款账户按币种、金额要对应不同的收款账户 | 按 spec 非目标不支持：用来查的账户重复时直接拦下，不会随便挑一个。要用到时得另立需求。处置：人工确认业务上没有这种情况 |
| 3 | Important | 账单里有反方向的行（本方是收款方） | 软件不判断收付方向，会把本方账户当成付款账户去查，得出反向的调拨单。v3.2.33 就要求用「过滤账单」去掉转入行，用策略表后仍要做。处置：人工核对过滤条件 |
| 4 | Important | 导入后才改策略表，不重新导入就【导出文件】 | 写出的是导入时的账户。审查时发现界面没有提示，已在保存结果与「查不到」的提示里写明要重新导入；单测固定了「不重新导入不变，重新导入整份替换」。处置：已覆盖 |
| 5 | Important | 账户映射改了，策略表没跟着改 | 换算后的账户在策略表里查不到，留空并提示，不会用旧账户。处置：已覆盖 |
| 6 | Minor | 策略表一行两侧填了同一个账户 | 不拦：同一账户不同币种之间划转时两侧相同是合理的。处置：ASSUME |
| 7 | Minor | 覆盖导入旧版模板配置，把策略表清空 | 版本 1 沿用现有策略表并在确认弹窗写明；版本 2 缺策略表的整份拒绝。处置：已覆盖 |
| 8 | Critical | 账号里夹着空字符（NUL），多半来自手工改过的配置文件 | Electron 36.9.5 自带的 Node 22.19 读 SQLite 文字列会从空字符处截断，`1001\0…` 变成 `1001`，命中别的账户或写错账户；系统 Node 24 不截断，单测看不出来。处置：账户映射、策略表、固定值在保存与导入时拒绝，不进库。账单原文里的见 backlog B347 |
| 9 | Important | 新版设好「取调拨策略表」，退回 v3.2.33 导出配置，再导入另一台电脑 | 会按那台电脑的策略表取账户，没有提示。处置：拒绝导入 |

第 8、9 项来自 Codex 只读审查，同样请人工复核。行数、金额、币种、日期的处理没有改；集成用例核对了用策略表时行数与两侧金额合计不变。

## 7. Codex 只读审查（2026-12-21，一轮，审 `eba35102`）

结果 P0 0、P1 0、P2 7、P3 3。逐条核实都属实：第 1–5、7、9 条用真实服务代码与合成数据复现，空字符一条在 Electron 自带的 Node 里复现；第 6、8、10 条对照代码与测试确认。

| # | 级别 | 意见 | 处理 |
| --- | --- | --- | --- |
| 1 | P2 | 账号里的空字符读回来被截断 | 已修。账户映射（v3.2.33 已有）与固定值是同一处校验，一并挡住 |
| 2 | P2 | 版本 1 文件带「取调拨策略表」，会启用本机的策略表 | 已修，拒绝导入 |
| 3 | P2 | 查不到的提示只留前 5 个行号与前 5 个账号，对不上 | 已修，按账户列行号 |
| 4 | P2 | 版本 1 覆盖的模板策略表为空时，误说会被覆盖 | 已修，按文件版本写 |
| 5 | P2 | 版本 2 覆盖后没有提醒重新导入账单 | 已修 |
| 6 | P2 | 保存策略表不核对编辑时的修订号 | 不修：只有一个窗口，弹窗互斥，不会同时开两个编辑器，与 [v3.2.33 TechDoc](../../../v3.2.33/feat/offline-allocation/techdoc.md) 的约定一致 |
| 7 | P2 | 保存策略表的 IPC 收到数字、错字段名时不拒绝 | 不修：输入框只会传文字，要绕过界面构造请求才会出现；账户映射原来就是这样 |
| 8 | P3 | 关闭弹窗不检查未保存的修改 | 已修，只加在策略表 |
| 9 | P3 | 配置里表头为空时仍说「模板文件」 | 已修，改为「缺少『表头』设置」 |
| 10 | P3 | 覆盖非空策略表、写到一半失败、保存期间的界面缺测试 | 已补单测、集成与 lifecycle 用例 |

关闭前的确认放在弹窗宿主的 `canClose` 里：只拦 `cancel`、`escape`、`backdrop`，切换模块、应用级弹窗顶替等照旧直接关。宿主检查期间不能再开弹窗，确认框在下一个微任务里打开。

## 8. release/v3.2.34 集成后的 Codex 只读审查

### 8.1 第 1 轮（2026-12-21，审 `d082cf19`）：线下调拨 P0=0 P1=0 P2=2 P3=1

| 级别 | 意见 | 处理 |
| --- | --- | --- |
| P2 | v3.2.33 已经存进库里的账户映射或固定值夹着空字符时，读回来被截断，会命中另一个账户的策略（资金红线 · 须人工复核） | 已修：制单与导出模板配置前按字节查一遍，有空字符的写明是哪个模板、哪一行，不生成、不导出；重新保存后恢复。需要手工改过配置文件才会出现 |
| P2 | 策略表已经写进库、随后重新读取列表失败时，界面说保存失败，用户以为没生效 | 已修：写入与重新读取分开，写进去了就算成功，说明没能重新读取并关闭弹窗 |
| P3 | 模板列表还在读取时点【导入模板配置】又取消，列表读完后【调拨策略表】【导出模板配置】一直不能点 | 已修：按钮状态按当前情况重算 |

账单原文里的空字符仍是 backlog B347，没有变。

### 8.2 第 2 轮（2026-12-21，审 `a3dc6238`）：线下调拨 P0=0 P1=0 P2=2 P3=0

| 级别 | 意见 | 处理 |
| --- | --- | --- |
| P2 | 库里夹着空字符的账号读到界面时已被截断，改别的内容再保存就把截断的写回去，第 1 轮加的拦截随之失效（资金红线 · 须人工复核） | 已修：账户映射与固定值按字节整段读出（`fullText`），原样带回时由保存校验拦下；制单、导出前的检查改为直接看读出的内容，去掉 `findNulSettings` |
| P2 | 特征值已保存，关闭映射关系管理时又读不到列表：模板管理留着旧的特征值，再改再存会把旧规则写回去（资金红线 · 须人工复核） | 已修：读不到时交给模板管理重新读，仍失败则停在【重试】，不能用旧列表继续改 |

用例放到修复前的代码上失败；Electron 里另验证了带空字符的内容经过输入框原样带回。

### 8.3 第 3 轮（2026-12-21，审 `271f1a0b`）：线下调拨 P0=0 P1=0 P2=1 P3=0

UTF-16 编码的主库读账户会成乱码，未修，登记 B352 第 5 条。
