# TechDoc — v3.2.29 VCC财务OP 导入预检与正式导入提速

| 项目 | 内容 |
|------|------|
| 目标版本 | v3.2.29（暂定） |
| 适用分支 | `perf/vcc-finop-import-speed`（基线标签 `v3.2.28`，`55aa9b0e`） |
| 日期 | 2026-12-13 |
| 状态 | 实施中 |
| 依据 | [spec.md](spec.md) |
| 格式参考 | `docs/templates/TechDoc-template.md` |

## 一、风险与处理

| 编号 | 风险 | 处理 |
|---|---|---|
| R1 | 读出的字符串变化会改动内容哈希、去重与对账结果 | 只改「从哪里读」，不改解码；新旧逐值对照，正式导入比较中转行与各结果表的摘要 |
| R2 | 两个扫描器对多段富文本、布尔、越界索引、`_xHHHH_` 的取值不同 | 保持预检两遍扫描，各用原来的扫描器，不合并 |
| R3 | 共享字符串读取器被工具箱、导出等多处使用 | 新能力由新选项开启，缺省行为逐字节不变 |
| R4 | 工具箱内存档位的摘要变化会失去 Windows 验收资格 | VCC 档位放在独立的表里，用单测锁定工具箱 8 档摘要 |
| R5 | 等待内存时堵住其他模块的任务 | 每次申请只等极短时间，不成功就撤回，隔 1 秒再试 |
| R6 | 多线程时内存检查按整档额度比较会失效 | 每个线程按「整档额度 ÷ 线程数」检查 |

## 二、文件清单

| 文件 | 改动 | 概要 |
|---|---|---|
| `src/backend/xlsx/shared-strings-provider.js` | 修改 | 随机读到的值单独缓存；读盘次数统计 |
| `src/backend/xlsx/workbook-parts.js` | 修改 | 执行期中止原样透出（B231） |
| `src/backend/xlsx/rich-workbook.js` | 修改 | 透传新选项 |
| `src/backend/xlsx/xlsx-sheet-scanner.js` | 修改 | 内联文字快速解析 |
| `src/backend/vcc-financial-op/workbook-import-plan.js` | 修改 | 表头预筛、补录检查复用共享字符串与列裁剪、取消、合并函数 |
| `src/backend/vcc-financial-op/workbook-reader.js` | 修改 | 读取选项、可传入已打开的共享字符串、数据列裁剪 |
| `src/backend/vcc-financial-op/row-mapper.js` | 修改 | 补录判定走不算哈希的映射 |
| `src/backend/vcc-financial-op/{detail-importer,system-op-importer,import-service,worker-entry}.js` | 修改 | 传递读取选项与内存检查；新增单文件预检动作 |
| `src/main-process/vcc-financial-op-import-pool.js` | 新增 | 预检线程池 |
| `src/main-process/vcc-financial-op-import-admission.js` | 新增 | 申请内存、等待、超时转单线程 |
| `src/main-process/execution-descriptors/vcc-memory-profiles.js` | 新增 | VCC 档位表 |
| `src/main-process/vcc-financial-op-service.js` | 修改 | 预检与导入接入准入；等待中与多线程的取消 |
| `src/main-process/memory-activity.js`、`src/main.js` | 修改 | 两个通道自行准入、诊断日志、退出关闭 |
| `src/renderer-vcc-financial-op.js` | 修改 | 等待提示与文件进度 |

## 三、实现方案

### 3.1 共享字符串读取（步骤 1）

- 现状：落盘后 `get` 未命中就读盘，读到的值都进同一个 LRU（8192 条）。共享字符串按首次出现的顺序排列，每行都有新值顺序读出，很快把反复出现的旧值挤掉，于是旧值每次都要重新随机读盘（每次 2 次 `readSync`）。
- 做法：新增选项 `directReadCacheBytes`。开启时，只有**随机读到**的值进缓存；顺序预读窗口里的值不进缓存。容量按 `_charge`（UTF-16 字节数 + 64）计费。
- 淘汰用两代缓存：新值进当前代，当前代满一半预算就整代变成上一代、原上一代整体丢弃；在上一代命中时搬回当前代。命中不需要重排，淘汰没有逐条开销。
- 落盘时机、文件格式、窗口大小、返回值与报错都不变；不传这个选项时走原来的 LRU。
- 统计：`diskReads`（`readSync` 次数）、`cacheHits`、`cacheMisses`，供诊断日志使用。
- 若实测仍比全部留内存慢 10% 以上，再做 1b（内容放在 Buffer 中常驻，超出预算的部分仍落盘），且只在获批的内存档位下启用。

### 3.2 B231：执行期中止原样透出

`loadToolboxSharedStrings` 的 `finish(error)` 把未知错误都包装成「不是完整有效的 XML」。内存检查与取消类错误按错误码原样返回，其余仍按原来的方式包装。

### 3.3 表头预筛（步骤 2）

- `classifyHeaderRow` 返回非空只有三种情况：整行等于某规则表头；整行等于旧版 Pending 表头；某规则达到 strong 或 uncertain（重合列 ≥ 半数、或特征列 ≥ 2、或特征列 = 1 且重合列 ≥ 2）。
- 词表 = 各规则表头 ∪ 特征列 ∪ 旧版 Pending 表头。每种情况都要求该行至少有若干个不同的词表词，门槛取所有情况的最小值，由当前规则推出（内置结构为 2；用户模板列数很少时可能更小）。
- 一行的不同词数低于门槛就直接跳过 `classifyHeaderRow`；达到门槛仍走原函数。单元格先做与 `normalizeHeader` 相同的规范化，再查词表。

### 3.4 补录检查（步骤 3）

- 判定只用业务键、账单月份、方向、通道、billdate 和 6 个金额币种字段。`mapDetailRow` 拆出「计算哈希」与「校验和映射」两段，补录判定只走后一段；`mapDetailRow` 的结果不变。
- 第二遍扫描只解码判定用到的列（`valueColumnWhitelist`）。重复表头的检查需要整行：若某行中这些列都等于表头文字，就放弃裁剪、对该 Sheet 改用全列重扫，报错与原来一致。
- 第一遍与第二遍引用的是同一个 SST 条目时，第二遍直接使用第一遍已载入的共享字符串，不再重新解析。
- 取消：预检读取阶段抛出的读取器取消错误，在预检入口按 `shouldCancel()` 统一转成 `vcc-import-cancelled`。

### 3.5 内联文字快速解析（步骤 6）

`matchFastCell` 增加一种形态：`<c … t="inlineStr"><is><t>文本</t></is></c>`（`<t>` 可带 `xml:space="preserve"`），文本不含 `<`、`&`、长度不超过现有上限。命中后的处理与逐事件路径相同（解码 `_xHHHH_`、长度校验、`finalizeCell`）。其余写法走原路径。

### 3.6 预检线程池与内存准入（步骤 4）

- **档位**：`vcc-memory-profiles.js` 定义 `vcc-import-inspect` 的 ×4 / ×2 / ×1 与 `vcc-import-apply` 一档，线程数写进 profileId。资格判断与工具箱共用 `memory-qualification.json`，没有合格档位时不申请，直接走原来的单 Worker 路径。
- **申请**：复用 `createAdmissionOnlyOwner`，只占 1 个 CPU / Worker / IO 名额。每次申请只等极短时间，排不上就撤回并隔 1 秒重试，界面显示等待；满 60 秒走原来的单 Worker 路径。
- **执行**：每个文件一个任务，Worker 直接调用 `inspectWorkbook`。K = min(档位线程数, 文件数, CPU 核数 − 2)，至少 1。主进程按 `inspectWorkbookImportPlan` 的规则去重、按文件顺序合并，计划结构相同。
- **出错**：停止派发新任务，取消序号更大的任务，等序号更小的任务结束，报序号最小的错误，与逐个处理一致。
- **取消与退出**：等待中取消立即结束；运行中取消通知所有 Worker，超时后强制结束。所有 Worker 退出后才归还内存额度。
- **通道**：`vccFinancialOp:import:pick-files` 与 `vccFinancialOp:import:apply` 改为自行准入；走原路径时，以及 apply 的归档与校验阶段，显式放进 `runMemoryActivity`，等待与报忙行为与现在一致。

### 3.7 正式导入（步骤 5）

- 明细与系统财务OP 的读取传入新的读取选项；写库、去重、校验、补录应用、内容哈希不动。
- 归档与校验结束后、导入 Worker 启动前申请内存；排不上或没有合格档位时按原来的方式直接运行。
- 内存检查只在读取阶段进行，开始写正式表后不再中止。

## 四、任务分解

| 序号 | 任务 | 验证 | 状态 |
|---|---|---|---|
| 1 | 诊断日志 | 单测：不含文件名与单元格内容 | todo |
| 2 | 共享字符串随机值缓存、B231 | 新旧逐值对照、读盘次数 | todo |
| 3 | 表头预筛 | 随机对照、用户模板与旧版 Pending | todo |
| 4 | 补录检查减负、取消 | 判定逐行对照、重复表头、取消用例 | todo |
| 5 | 内联文字快速解析 | 快速解析开关对照 | todo |
| 6 | 档位、准入、线程池、界面提示 | 单测、集成脚本 | todo |
| 7 | 正式导入接入 | 新旧落库逐行对照、对账专项核对 | todo |
| 8 | Windows 验收脚本、README、backlog | 本机试跑 | todo |

## 五、实施日志

（随实施补充）
