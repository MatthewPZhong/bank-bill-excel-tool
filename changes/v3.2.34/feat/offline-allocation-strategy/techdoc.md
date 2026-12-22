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
3. 对方账户为空记 `blank`，查不到记 `strategy-missing`，两者只出现一个。已知一侧有整批不生成的问题时，整份账单本来就不生成，不受这里影响。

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
| 1 | v3.2.33 | 没有策略表。覆盖同名模板时沿用现有的，返回 `strategyKeptNames` 供确认弹窗说明；新增的模板为空表。版本写 1 却带策略表的拒绝 |
| 2 | v3.2.34 起 | 必须带策略表，按文件覆盖；写成数字、编码损坏、缺内容、规整后与原样不同的，整份拒绝。v3.2.33 导入时提示升级 |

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

行数、金额、币种、日期的处理没有改；集成用例核对了用策略表时行数与两侧金额合计不变。
