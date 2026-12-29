# VCC 纯 hash 与映射血缘合同

本页前半部分记录已经落地的纯合同入口，末节记录原表预检与正式导入的读取、线程和内存准入；VCC 文件读取、数据存储、行映射和导出仍由各自模块负责。设计与阶段证据分别见 [G6 Spec](../../../changes/v3.2.10/codex/v3.2.10-storage-execution-separation/spec.md)、[TechDoc](../../../changes/v3.2.10/codex/v3.2.10-storage-execution-separation/techdoc.md) 和[实施记录](../../../changes/v3.2.10/codex/v3.2.10-storage-execution-separation/implementation-notes.md)。

## 当前入口与边界

| 入口 | 唯一职责与允许依赖 | 副作用与限制 |
| --- | --- | --- |
| [content-hash-contract.js](content-hash-contract.js) | 导出 `HASH_VERSION`、`PENDING_HASH_VERSION`、`contentHash`、`pendingCanonicalValues`、`pendingContentHash`；只依赖 `node:crypto` 与 [definitions.js](definitions.js)。 | 输入值计算与复制；不得依赖 row-mapper、文件系统、数据库、worker、Electron、Excel 库。 |
| [mapped-lineage-contract.js](mapped-lineage-contract.js) | 导出 `assertMappedLineage(expected, mapped)` 与 `mappedContentHashForStoredVersion(expected, mapped)`；只依赖 content-hash-contract 与 definitions。 | 不写入状态、不重算或更新存储中的 hash；不读取原文件，不打开数据库，不执行导出。 |
| [row-mapper.js](row-mapper.js) | 保留日期、币种、金额映射及业务行构造，使用并直接重导出 hash 合同函数和常量。 | 此模块仍可能通过日期规范化加载 Excel 库；只需纯 hash 的新调用方应直接引用 content-hash-contract。 |
| [dataset writer](../../main-process/vcc-financial-op-dataset-writer.js) | 原路径负责读取/重建及导出编排，直接调用 assertMappedLineage。 | IO/DB 权限仍属于原编排模块；纯校验不获得读取、发布、存储或资源关闭权限。 |
| [review-export-plan.js](review-export-plan.js) / [review-export-contract.js](review-export-contract.js) | 生成待确认表的数据清单与版本信息；请求带 `includeDifferenceDetails: true` 时清单另记差异明细每组行数（v3.2.32）。 | 不读取存档原件。主进程只用 `assertReviewCurrent` 比对版本；整月行数统计的 `assertReviewFresh` 只在后台线程执行，避免卡住界面。 |
| [review-difference-details.js](review-difference-details.js) | 待确认表「差异明细」（v3.2.32）：差异组、每组行数与生效发生额、逐行单元格（含人工调整行）、每页筛选范围；写出与回读校验共用同一取数函数。 | 只读已入库的明细，不读原件。每组行数与清单不符时报 `state-changed`，「计入本币种金额」合计与确认页生效发生额不符时报 `vcc-review-detail-mismatch`；Pending 按流水币种、Pending 币种分别计入，CNY 与旧数据的 CNH 按 id 归并。 |

## 保持的行为与兼容

普通 hash 版本仍为 `2`，Pending hash 版本仍为 `3`。普通旧版本 `1` 与 Pending 旧版本 `2` 按原算法重建；Pending 原始合同 `1`/`2` 保留各自字段数量与映射顺序。CHANNEL 主体仍以原有空值转空串、`String`、`trim` 规则进入 JSON payload；原值、金额和币种规范化顺序未调整。

`assertMappedLineage` 成功返回 `undefined`；失败保留 `archive-row-integrity-failure` 及原中文信息。存在 `disposition` 时先报告不一致；无 disposition 时先识别 hash 版本/重建旧 hash，再比较幂等键与内容，保留原错误优先级。

row-mapper 的旧导出及 dataset writer 的 `assertMappedLineage` 直接引用新模块函数对象，保留现有生产、测试和脚本调用兼容。迁移前先清点这些消费者；没有完成调用方迁移与兼容评估时不能删除。纯合同没有第二份兼容函数正文，也不会通过兼容导出重复校验。

## 通道主体与空值回填（v3.2.29）

设计与口径见 [spec](../../../changes/v3.2.29/feat/vcc-dispute-backfill/spec.md)、[TechDoc](../../../changes/v3.2.29/feat/vcc-dispute-backfill/techdoc.md)。

| 入口 | 职责 | 限制 |
| --- | --- | --- |
| [dispute-rows.js](dispute-rows.js) | 拒付明细逐行校验与规范化、内容哈希；预检、导入、导出复核共用。 | 纯函数；比对内容只含主对账ID、主体、BillDate、结算币种、结算金额、实际到账金额。 |
| [channel-dispute-match.js](channel-dispute-match.js) | 通道行定主体、补空值；匹配与取值规则只在这里。 | 纯函数；读库由调用方注入。有值但不合规的字段不改。 |
| [dispute-importer.js](dispute-importer.js) | 拒付明细整组入库或整组不入库。 | 不写 `effective_rows` 与 `datasets`。 |
| [dispute-repository.js](../vcc-financial-op-db/dispute-repository.js) | 拒付行、匹配关系、导入状态（none / stale / ready）与删除证据。 | 写入须经受保护连接；导入状态按跳过的主对账ID 是否还在库中判断，不改写其他账期的记录。 |
| [storage-completion.js](../vcc-financial-op-db/storage-completion.js) | 把 v3 存储补齐到当前表集合。 | 幂等、单事务；不动百万级的有效行表。 |

回填记录写入 `vcc_fin_op_channel_corrections`，`origin` 为 `auto`；v3.2.17 至 v3.2.28 的人工补录为 `manual`，入口已移除，数据继续可读可导出。

## v3.2.32：缺币种按 0、差异明细、重设首月

设计与口径见 [spec](../../../changes/v3.2.32/feat/vcc-finop-feedback-v3232/spec.md)。

| 改动 | 入口 | 要点 |
| --- | --- | --- |
| 系统财务OP 缺币种按 0 | [system-op-importer.js](system-op-importer.js) `buildSubjectSnapshot` | 补零的主体在 `raw_json` 记 `zeroFilledCurrencies`，完整主体不变；哈希只按余额，补零与明写 0 相同。审计行由 [repository.js](../vcc-financial-op-db/repository.js) `iterateSystemZeroFillAuditRows` 从 accepted 尝试生成，分类 `system_zero_fill`。数据管理导出的校验原表只出真实行、校验表补齐九行（[dataset writer](../../main-process/vcc-financial-op-dataset-writer.js) `systemSnapshotRows`）。账单日期是 Excel 日期时按单元格实际日期定账期（`systemRowMonth`）：显示文字只是格式，`mm/dd/yyyy` 显示的 `06/11/2026` 按默认读法会被读成 11 月；显示文字按「月/日」「日/月」两种读法都对不上实际日期的月份时拒绝该主体（release 审查）。已有快照时同批拆成两份、余额又与已有不同，冲突审计同时记「币种」「财务余额」，两份互相关联。 |
| 待确认表差异明细 | [review-difference-details.js](review-difference-details.js)、[review writer](../../main-process/vcc-financial-op-review-writer.js)、[review validator](../../main-process/vcc-financial-op-review-validator.js) | 准备阶段只数行；写出、回读各开只读事务现取，并先核对结果与数据集版本。不勾选或没有差异时产出与 v3.2.31 相同。 |
| 删除首月期初重设首月 | [read-snapshot.js](read-snapshot.js) `openingDeleteResetsFirstMonth`、[destructive-write.js](destructive-write.js)、[mutation-policy.js](mutation-policy.js) `delete.reset-first-month` | 全模块没有归档、其他月份没有结果时，首月随期初清空；条件随删除证据进入预览 token，执行时在锁内重算。 |

## 验证与后续维护

- [匹配规则](../../../tests/unit/backend/vcc-financial-op/channel-dispute-match.test.js)、[拒付导入](../../../tests/unit/backend/vcc-financial-op/dispute-import.test.js)、[拒付删除](../../../tests/unit/backend/vcc-financial-op/dispute-delete.test.js)、[新主体期初](../../../tests/unit/backend/vcc-financial-op/subject-opening.test.js)、[存储补齐](../../../tests/unit/backend/vcc-financial-op/storage-completion.test.js)单测，以及[端到端集成](../../../scripts/integration/vcc-financial-op-dispute-backfill.js)、[历史人工补录](../../../scripts/integration/vcc-financial-op-channel-correction.js)。

- [固定 hash/lineage 合同测试](../../../tests/unit/backend/vcc-financial-op/mapped-lineage-contract.test.js)：固定基线输出、所有旧新版本、Pending 字段错误、异常优先级、兼容对象 identity、纯依赖冷加载，以及 review plan 不加载 writer。
- [row mapper 测试](../../../tests/unit/backend/vcc-financial-op/row-mapper.test.js)、[Pending 历史迁移测试](../../../tests/unit/backend/vcc-financial-op/pending-contract-migration.test.js)：验证既有映射及历史兼容路径。
- [dataset writer 测试](../../../tests/unit/main-process/vcc-financial-op-dataset-writer.test.js)：真实临时 SQLite/XLSX 的导出、原件血缘、旧版本和异常路径。
- [review export 测试](../../../tests/unit/main-process/vcc-financial-op-review-export.test.js)：待确认表确认页、差异明细（计入金额合计等于当月发生额、人工调整行、分页与筛选范围、CNH 按入库顺序归并、合计不符与篡改、数据变化失败关闭）、原件缺失不影响导出、结果过期与取消。
- v3.2.32：[系统财务OP 导入](../../../tests/unit/backend/vcc-financial-op/system-op-importer.test.js)（按 0 补齐）、[删除写入](../../../tests/unit/backend/vcc-financial-op/destructive-write.test.js)与[新主体期初](../../../tests/unit/backend/vcc-financial-op/subject-opening.test.js)（重设首月及用户场景）。
- [调整及归档链集成测试](../../../scripts/integration/vcc-financial-op-adjustment-archive-chain.js)：保留真实导入、归档和 dataset 导出管线；实际执行结果见实施记录。

本分支尚未集成 G8，`architecture/boundaries.json` 与 `legacy-allowlist.json` 尚不存在；当前冷加载检查已经约束纯模块的实际依赖。G8 集成时由其维护者登记已落地的两纯模块及传递依赖，不将本页作为机器规则已激活的证据。

G4 并行改动由 XLSX 公共入口负责读取机制及资源/预算；G6 负责 hash/lineage 函数及其 imports。合并两个分支时同时保留上述改动，并针对合并内容重跑相关管线；本分支没有预先合入 G4。

## 原表预检与正式导入（v3.2.29 暂定）

设计、实测与验收见 [spec](../../../changes/v3.2.29/perf/vcc-finop-import-speed/spec.md)、[TechDoc](../../../changes/v3.2.29/perf/vcc-finop-import-speed/techdoc.md)、[Windows 验收说明](../../../changes/v3.2.29/perf/vcc-finop-import-speed/windows-acceptance.md)。

| 入口 | 职责与边界 |
| --- | --- |
| [workbook-import-plan.js](workbook-import-plan.js) | 逐行检查整张表，产出导入计划。`inspectWorkbook` 检查一个文件，`assembleImportPlan` 按文件顺序合并；逐个处理与线程池共用这两个函数，所以计划相同。明显不是表头的数据行先按词表筛掉，不做完整识别。拒付明细扫描后再读一遍逐行核对；同一主对账ID 在几张表、几个文件之间是否一致，线程之间看不到，只随结果带出键、内容哈希与行号，由 `assembleImportPlan` 按选择顺序统一比对，所以列出的行号和首次出现位置与线程快慢无关。 |
| [reader-budgets.js](reader-budgets.js) | 读取预算的唯一来源：共享字符串留在内存的上限和随机读缓存。预检、正式导入都从这里取。 |
| [inspect-worker-entry.js](inspect-worker-entry.js) | 预检线程池的 Worker：`inspect-file` 检查一个文件，`inspect-sheets` 协助检查另一个线程已打开的文件；不加载导入、计算和导出模块。 |
| [sheet-claims.js](sheet-claims.js) | 几个线程分着检查一个文件时，按次序领取工作表，并保证报出的错误与逐个检查相同。 |
| [import-metrics.js](import-metrics.js) | 各阶段耗时、行数、读盘次数与内存峰值，写入活动日志；不收文件名、工作表名和单元格内容。 |
| [vcc-financial-op-import-pool.js](../../main-process/vcc-financial-op-import-pool.js) | 多个线程同时预检：每个文件一个主线程，空闲线程协助剩余工作表最多的文件。出错时报选择顺序最靠前的文件；所有线程退出后才归还内存额度。 |
| [vcc-financial-op-worker-temp.js](../../main-process/vcc-financial-op-worker-temp.js) | 读取原表的线程专用的临时目录，线程退出后由主进程整个删除。新增会打开原表的任务时，要加进 `vcc-financial-op-service.js` 的 `SOURCE_READING_ACTIONS`。 |
| [vcc-financial-op-import-admission.js](../../main-process/vcc-financial-op-import-admission.js) | 按可用内存申请档位。排不上时每秒重试并可取消，满 60 秒改用原来的单线程方式。实现在与表格文件数据处理共用的 [thread-budget-admission.js](../../main-process/thread-budget-admission.js)，这里只定 VCC 的额度与名称。 |
| [vcc-memory-profiles.js](../../main-process/execution-descriptors/vcc-memory-profiles.js) | 档位额度：预检 4 / 2 / 1 线程与正式导入。改动额度会改变摘要，清单里的条目随之失效，须重新确认后登记。 |

约定：

- 只有写进 `memory-qualification.json` 的档位会使用，且只在 Windows x64 生效；其他平台与没有登记的档位不申请内存，按原来的单线程方式运行。四个 `-v2` 档位由用户决定于 2026-12-14 直接启用，没有在 Windows 上验收过（backlog B275）。档位额度或导入代码的内存用量改变后，须由用户确认才能重新登记。
- 正式导入始终是一个线程，写库、去重、校验、通道主体与空值回填、内容哈希与档位无关。内存只在读取阶段检查，开始写正式表后不因内存中止，也不设堆上限。
- 正式导入的中转行只存在导入线程自己连接的临时表里（`repository.js` 的 `prepareImportStaging`），原文另存一次性附加库；两者只能在事务外建立和丢弃。通道匹配与回填的临时表（`dispute-repository.js` 的 `PREPROCESS_SCRATCH_TABLES`）按中转行 id 关联，而 id 每个导入记录都从 1 起，所以跟中转区一起丢弃，不能单独保留。主库的 `vcc_fin_op_import_staging_rows` 只供恢复旧版本中断的导入，新导入不写它。
- 判定从「默认写入」出发：`disposition IS NULL` 的中转行就是要写入正式表的行，跳过、冲突和异常的行必须先标记。新增判定时要放在写入之前，并保证写入、跳过、冲突与异常的合计等于读取行数，否则整组回滚。匹配关系与回填记录（`promoteChannelPreprocess`）也按这个条件选行，必须在全部判定（含批内重复标记）之后写，否则会多写或一条都不写。
- 读取途中（含拒付明细）内存不足与取消的处理相同：整次导入中止，未完成的原表不进入有效数据集，已完成的原表保留。预检超额自动改用原来的方式重来；正式导入超额不自动重来，重新导入时改用原来的方式。

验证入口：[预检](../../../tests/unit/backend/vcc-financial-op/preflight-scan.test.js)、[分工作表](../../../tests/unit/backend/vcc-financial-op/sheet-threads.test.js)、[线程池](../../../tests/unit/main-process/vcc-financial-op-import-pool.test.js)、[去重与写入](../../../tests/unit/backend/vcc-financial-op/detail-importer.test.js)、[准入](../../../tests/unit/main-process/vcc-financial-op-import-admission.test.js)、[服务接入](../../../tests/unit/main-process/vcc-financial-op-inspection-admission.test.js)、[档位](../../../tests/unit/main-process/vcc-memory-profiles.test.js)、[集成](../../../scripts/integration/vcc-financial-op-import-admission.js)、[Windows 验收脚本](../../../scripts/verify-vcc-import-memory-profiles.js)。
