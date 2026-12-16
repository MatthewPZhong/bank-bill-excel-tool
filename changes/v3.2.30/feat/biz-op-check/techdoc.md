# TechDoc — 业务OP校验

| 项目 | 内容 |
| --- | --- |
| 目标版本 | v3.2.30（暂定） |
| 功能分支 | `feat/biz-op-check`，基于正式标签 `v3.2.29`（`a855b3a1`） |
| 日期 | 2026-12-15 |
| 依据 | [spec.md](spec.md) |

## 1. 旧版证据（v3.2.7，macOS arm64）

| 项 | 实测 | 出处 |
| --- | --- | --- |
| 导入 10 万行流水 | 21.6 秒（100 万行 192 秒） | `changes/v3.2.7/pr2/validation.md` |
| 计算 30 万行输入 | 13.7 秒，结果文件 351 MB，说明行 50 万 | `changes/v3.2.7/pr3/validation.md` |
| 导出 10 万行 | 66 秒，其中写出 10.8 秒、回读复核 34.4 秒 | `changes/v3.2.7/pr4/validation.md` |
| 测试 | 业务OP 272 项 188 秒；`biz-op-v327.test.js` 单文件约 14 分钟 | `changes/v3.2.7/release/implementation-notes.md`、backlog「CI 耗时」 |

旧版每次计算都对原件重算 SHA-256，把全部观测复制进工作库，每条 OP 写一行来源说明，并且先写 JSONL 再复制一遍。导出时先算一遍预期值，写完再整表回读复核。本次重做把这几项都去掉。

## 2. 文件与职责

| 文件 | 职责 |
| --- | --- |
| `src/backend/biz-op-check/definitions.js` | 模块 id 与名称，OP 23 列 / 流水 28 列 / 结果 19 列表头，原因码顺序，描述字段 |
| `src/backend/biz-op-check/decimal.js` | 十进制解析为（BigInt，小数位）及加减、比较、输出；语法与 `financial-decimal.js` 的 `canonicalizeDecimal` 相同，只解析一次 |
| `src/backend/biz-op-check/row-rules.js` | 表头识别、逐行校验与取值（E01–E03 单元格规则、两道核对、出入方向） |
| `src/backend/biz-op-check/compute.js` | 按业务键分组：观察两端 OP 与流水汇总，产出 19 列、是否差异、原因码；纯函数 |
| `src/backend/biz-op-check/files.js` | 数据集 / 结果 SQLite 文件的表结构、打开方式与路径；UTF-8 字节序比较 |
| `src/backend/database/biz-op-check-repository.js` | 主库目录表（数据集、结果、版本计数器）的建表与读写 |
| `src/main-process/biz-op-check/import-task.js` | 读取所选文件、校验、写临时库、按（类型，日期，BU）生成数据集文件 |
| `src/main-process/biz-op-check/compute-task.js` | 按 BU 逐个有序归并两端 OP 与区间内各日流水汇总，写结果文件 |
| `src/main-process/biz-op-check/export-task.js` | 读结果文件，流式写出差异 / 完整结果 xlsx；写失败报告 |
| `src/main-process/biz-op-check/worker.js` | 后台线程入口：按消息分派以上三个任务，传回进度与结果 |
| `src/main-process/biz-op-check/service.js` | 编排：起线程、主库事务内切换、文件改名与清理、启动清理、IPC 返回值 |
| `src/renderer-biz-op-check.js`、`src/styles-biz-op-check.css` | 主面板与弹窗 |

## 3. 存储

根目录 `{userData}/run-data/biz-op-check/`（模块自管目录，不登记到 `run-data-store.js` 的按月侧库白名单；规则文档的例外说明见 `rules/run-scoped-data-policy.md` §三、§四）：

- `datasets/<uuid>.sqlite`：一份数据（类型 + 日期 + BU）一个文件。
  - OP：`op_rows(account, currency, seq, bu_display, entity, customer_no, account_type, end_balance)`，主键 `(account, currency, seq)`、`WITHOUT ROWID`，按主键顺序读，不另建索引。只存计算用到的列。
  - 流水：`flow_sums(account, currency, bu_display, incoming, outgoing, row_count)`，主键为 `(account, currency)`。导入时就已汇总成当日每个键的入、出合计。
- `results/<uuid>.sqlite`：一个结果版本一个文件：`result_rows(seq, is_diff, c01…c19)`。
- `staging/`：导入、计算的临时目录。启动时整体清空。

主库表（`ensureBizOpCheckSupport`，`CREATE TABLE IF NOT EXISTS`，每次启动幂等执行）：

| 表 | 内容 |
| --- | --- |
| `biz_op_check_datasets` | id（AUTOINCREMENT，不复用）、kind、data_date、bu_key、bu_display、row_count、key_count、source_digest、sources_json（文件名、SHA-256、行数）、file_rel_path、imported_at；`UNIQUE(kind, data_date, bu_key)`，只保留当前数据 |
| `biz_op_check_results` | id、start_date、end_date、version、input_fingerprint、inputs_json（所用数据的 id、类型、日期、BU、行数、来源摘要，以及各来源原件的文件名、SHA-256、行数）、bu_count、full_rows、diff_rows、reason_counts_json、file_rel_path、created_at |
| `biz_op_check_versions` | (start_date, end_date) → last_version，版本号只增不减 |

**写入顺序**：
1. 后台线程把文件写进 `staging/`，写完 fsync。
2. 主进程把文件改名到 `datasets/` 或 `results/`。
3. 在一个主库事务内删掉被替换的旧行、插入新行。
4. 提交后删除旧文件。

任何一步失败都会删除已改名的新文件，旧数据保持不变。

**启动清理**：清空 `staging/`；删除没有目录行、且是本模块命名（小写 UUID v4 加 `.sqlite`）的文件，其他文件保留并写警告日志；删除文件已丢失的目录行，并写警告日志。

**输入指纹**：把区间所需输入（S 的全部 OP、E 的全部 OP、(S,E] 每天的全部流水）的数据集 id 排序后求 SHA-256。
- 运行时，如果已有同区间、同指纹的结果，直接复用。
- 结果的指纹与当前不同，就标「输入已变更」。数据集 id 不复用，所以重新导入一定会改变指纹。

## 4. 数据流

### 4.1 导入（后台线程）
1. 逐个文件：计算 SHA-256，用 `openSingleSheetRichWorkbook` 读取（共享字符串在内存最多 64 MiB，超出落盘，随机读缓存 16 MiB）。
2. 第 1 行识别类型：OP 23 列，或流水当前模板版本（`resolveFlowStatementStructure`），用户版本经 `canonicalHeaderMapping` 对应回内置 28 列。
3. 逐行用 `row-rules` 校验：
   - 有错误时继续扫描，以便报告完整（报告最多 10,000 行，总数照计），但不再写入。
   - 合格行写入临时库：OP 写 `op_raw`，流水写 `flow_raw`。每 20,000 行提交一次事务；临时库 `journal_mode=OFF`、`synchronous=OFF`。
4. 全部合格后，按（日期，BU）分组：
   - OP 组：`ATTACH` 新文件，`INSERT … SELECT … ORDER BY account, currency` 一次写入并建索引。
   - 流水组：按 `(account, currency)` 有序扫描，用 BigInt 累加入、出合计，每个键写一行。
5. 返回各组元数据（类型、日期、BU、行数、键数、来源文件），由主进程提交。

### 4.2 运行（后台线程）
1. 输入按 BU 分组，BU 按 UTF-8 字节序排列。
2. 每个 BU 只读打开：S 的 OP、E 的 OP、区间内各日流水汇总，最多「天数 + 2」个游标。
3. 各游标都按 `(account, currency)` 有序，逐键归并，每个键调用一次 `compute.js`。内存只与单个键的行数有关。
4. 结果直接写入结果文件。

### 4.3 导出（后台线程）
1. 用 `withBoundedWorkbook` 流式写出：先写到目标目录下的临时文件，完成后改名为目标文件。另存为对话框返回后，主进程立即调用导出；忙碌时直接返回、不碰保存位置，拿到执行权后立即记下目标的身份（`target-identity.js`：不存在，或用 `lstat` 按 bigint 取 dev、ino、大小、修改时间、变更时间），后台线程开始写之前、改名之前各核对一次：其间目标位置新出现了同名文件、或要替换的文件被改动或删除时不覆盖，报「请重新导出」；已有的同名项不是普通文件（文件夹、链接）时不导出。目标不能在 `run-data/biz-op-check/` 之内（按目标所在目录的真实路径与平台大小写规则判断，复用 `toolbox-target-identity`；只看所在目录，新文件名本身不做大小写推断）。
2. 单元格写法：
   - 金额列（8、10–15）能无损写成 Excel 数值时写数值，否则写文本（`classifyNumericOutput`）。
   - 日期列写文本；其余文本按 `encodeExcelStXstring` 转义。
3. 每张工作表最多 1,048,575 行数据，超出时续页。

### 4.4 并发与取消
- 同一时间只运行一个任务，其他请求返回忙碌。
- 取消通过共享内存标记，后台线程读取与汇总时每 1,024 行检查一次，写完每份数据后再查一次。从受理导入起就接受取消（含读取流水模板期间）；线程已返回成功但期间点了取消的，主进程不提交。取消、出错或线程退出时清理 staging；清理失败只记警告，不改变已提交的结果。
- 线程堆上限 384 MiB；超出报「内存不足」，不影响主进程。

## 5. IPC（前缀 `bizOpCheck:`，preload 命名空间 `bizOpCheck`）

| 登记 | channel |
| --- | --- |
| exclude · read-only-query | `state`、`data:list` |
| exclude · preview-only | `run:preflight` |
| exclude · cancel-active-task | `cancel`（只设置取消标记） |
| support-action · biz-op-check-data | `import`、`run`、`data:delete` |
| support-action · user-document-export | `export` |

选择文件与另存为的系统对话框都在主进程弹出，渲染层不传路径。选择框的目录记忆 scope 为 `biz-op-check`。

## 6. 性能目标与基准

`scripts/perf/biz-op-check-bench.js`：合成 OP 16.7 万行 × 2 天、流水 5.5 万行 × 30 天，分别记录导入、计算（相邻两天 / 整月）、导出 10 万行的耗时与后台线程 RSS。

| 环节 | 目标 |
| --- | --- |
| 导入 OP 16.7 万行 | ≤ 8 秒 |
| 计算：相邻两天 / 整月 | ≤ 3 秒 / ≤ 10 秒 |
| 导出 10 万行 | ≤ 12 秒 |
| 后台线程内存 | ≤ 256 MB |

## 7. 测试

- 单测：`tests/unit/backend/biz-op-check/compute.test.js`（17 组样例、精确金额、键序与归并、区间）、`row-rules.test.js`（表头与行规则用例表）、`tests/unit/main-process/biz-op-check-service.test.js`（真实后台线程；替换、复用、输入已变更、整批拒绝、启动清理、忙碌）、`tests/unit/renderer-biz-op-check.test.js`（接线合同）。
- 渲染行为：`scripts/renderer-lifecycle/fixtures/biz-op-check.js`（导入 / 取消、运行前检查、输入已变更二次确认、数据管理对齐与换行）。
- smoke：`scripts/smoke/biz-op-check.js`；集成：`scripts/integration/biz-op-check-pipeline.js`（真实 AppDatabase、真实 xlsx，SheetJS 独立回读）。

## 8. 兼容与回滚

- `biz-op-recon` 继续在 `retired-modules.js` 中，旧数据、旧存档与升级兼容逻辑不动。新模块使用新的 id 和新目录，与旧数据互不读写。
- 回滚：删除本模块代码即可。主库的 `biz_op_check_*` 三张表与 `run-data/biz-op-check/` 目录会遗留，但不影响其他模块。

## 9. 实施补记

与方案（plan）或本文初稿不同的地方：

| 项 | 实际做法 | 原因 |
| --- | --- | --- |
| 侧库入口 | 不扩展 `run-data-store.js`，由 `service.js` 自管 `run-data/biz-op-check/`；DDL 唯一真相在 `src/backend/biz-op-check/files.js` | run-data-store 的文件名、白名单与孤儿扫描都按 `month-{key}` 设计；本模块生命周期键是单份数据 / 单个结果版本（uuid），硬塞进去要改它的公共约定。已在规则文档登记为例外 |
| OP 数据文件 | `op_rows` 用 `WITHOUT ROWID` 与 `seq` 主键，按主键顺序读 | 少建一个索引，导入更快；归并本来就按 `(account, currency)` 顺序读 |
| 同批重复文件 | 同一批里两个文件内容完全相同（SHA-256 相同）时整批拒绝 | 否则同一份 OP 会被合并两次，产生「多个OP」或流水翻倍 |
| 未变化的数据 | 来源摘要与当前数据相同的组保持原 id、不重建文件，提示「与已有数据相同」 | 避免无意义地让已有结果变成「输入已变更」 |
| BU 级缺口 | 运行前检查只提示、不阻止运行；整日缺 OP 或缺流水才阻止 | 与 v3.2.7 一致：缺端的账户在结果里标原因 |
| `store.test.js` | 不单独建，场景并入 `biz-op-check-service.test.js` | 目录表与文件的替换、清理只有在 service 编排下才有意义 |
| 取消 | 只给导入提供【取消导入】；运行（秒级）与导出不提供 | 相邻两天运行 < 1 秒，整月 < 2 秒；导出 10 万行 < 3 秒 |
| 后台线程创建 | `memoryCarrierAdmission(null).observe(new Worker(WORKER_PATH, …))`，路径为模块常量 | 架构检查要求 worker 目标可静态解析，不新增动态加载登记 |
| 存档中心 | 本模块不出现在存档中心的模块筛选与期限清单；与 Amazon Inbounds单管理共用 `ARCHIVE_UNUSED_MODULE_IDS` | 不接存档中心（D2、D10） |
| 模板文件 | 恢复 `assets/业务OP账单.xlsx`（与 `71b7cc24^` 逐字节相同，readMode `sample`）；「流水对账单」增加本模块的导入绑定 | OP 23 列固定，模板只作结构参考；流水按当前模板版本识别 |
| 结果栏「输入状态」 | 胶囊文字为「当前」/「输入已变更」 | spec §4.5 |

### 9.1 验证记录（macOS arm64，本机）

- 基准 `node scripts/perf/biz-op-check-bench.js`（30 天；OP 每天 16.7 万行、流水每天 5.5 万行；约 2/3 账户差 5 分）：导入 OP 16.7 万行 1.53 秒（RSS 增量 90 MB）、流水 5.5 万行 0.60 秒；运行相邻两天 0.84 秒、30 天 1.90 秒（全部 167,000 行、差异 111,333 行，RSS 增量 28 MB）；导出差异 111,333 行 2.96 秒、完整 167,000 行 4.33 秒。全部达到 §6 目标。
- 未在 Windows 上实测，也未用真实数据与 v3.2.7 结果对照（B297）；导出续页没有在 1,048,575 行边界上实测（B298）。

### 9.2 Codex 审查第 1 轮的修复（P0=0 P1=1 P2=9 P3=4）

| 发现 | 处理 |
| --- | --- |
| P1 取消导入被接受后仍可能完成替换 | 见 §4.4：受理即可取消，汇总与写数据期间检查，主进程提交前再查；回归用例覆盖「线程收尾时取消」与「读取流水模板期间取消」 |
| P2 单元格含空字符（U+0000）能通过校验，落库读回截断 | 任一单元格含空字符整行不合格（失败报告写列号） |
| P2 原件摘要与解析两次打开文件 | 读完后重算 SHA-256，与读前不同则该文件记错、整批不导入 |
| P2 另存为对话框期间输入变化，可绕过「输入已变更」确认 | 导出拿到执行权后再判一次，变了且未带 `confirmStale` 返回 `confirm-stale`，不写文件 |
| P2 模板用户版本与内置 28 列相同却产生不同来源摘要 | 表头与内置完全相同时按内置处理 |
| P2 纯时间、累计时长格式被当作日期 | 只认 `date` / `datetime` 类格式 |
| P2 暂存目录清理失败把已提交结果报成失败 | 清理失败只记警告，下次启动清 staging |
| P2 启动清理把暂时读不到的文件当作丢失 | 只有 `ENOENT` 才删目录行，其他错误保留并记警告 |
| P3 日志 details 传对象被正式日志丢弃 | service 统一转成「键=值」字符串数组 |
| P3 重新检查所需数据时未作废上次结论 | 每次发起检查先禁用【运行】，只有本次成功才放开 |
| P3 失败原因过长写不出失败报告 | 每条原因截到 2,000 字并注明原长度 |
| P2 导出文本转义组合边界（`_xHHHH` 后接控制字符） | 未改，见下 |
| P2 远期日期使运行前检查逐日展开 | 未改，见下 |
| P3 启动清理推迟到首次访问模块 | 未改，见下 |

未改的三项：转义边界需要账户号里同时出现字面 `_xHHHH` 和控制字符，问题在共享的 `encodeExcelStXstring`（8 处写出共用），应在共享层单独修；远期日期需要先导入一份日期为 9999 年之类的 OP 并选中它作区间端点；启动清理延后只影响磁盘占用，不影响结果。三项都登记在 `knowledge/backlog.md`（B300）。

### 9.3 Codex 审查第 2 轮（P0=0 P1=0 P2=10 P3=2）

已无 P1，审查到此为止。其中三条是第 1 轮修复没有做完整，当轮补上：

| 发现 | 处理 |
| --- | --- |
| P2 Excel 内置 `h:mm AM/PM`、`h:mm:ss AM/PM` 仍被当作日期（共享分类器把 AM/PM 的 M 当月份） | 行规则先去掉 AM/PM 标记再分类；共享分类器的问题登记 B301 |
| P2 初始化清空 staging 失败会让整个模块不可用 | 只记警告，照常初始化 |
| P2 主进程受理导入前点【取消导入】被静默忽略 | `cancel()` 返回 `idle` 时恢复按钮并提示「选好文件后可再取消」 |

其余七条 P2 与两条 P3 未改，登记在 `knowledge/backlog.md`（B301）。

### 9.4 release/v3.2.30 合入后的 Codex 审查（第 1 轮 P0=0 P1=1 P2=3 P3=5，P1 在大账号模块）

本模块的三条 P2 在 release 上修复，回归用例在 `tests/unit/main-process/biz-op-check-service.test.js`：

| 发现 | 处理 |
| --- | --- |
| P2 导出在整个写出期间不保护目标，写出时别的程序新建或改动的同名文件会被覆盖 | 见 §4.3：以选择保存位置时的目标身份为准，写出前、改名前核对，不一致不覆盖；只剩核对与改名之间的瞬间（同 B304） |
| P2 同名修订文件替换后，历史结果查不到当时用的是哪一份原件 | `inputs_json` 另记各来源原件的 SHA-256 与行数、数据集的行数与来源摘要 |
| P2 启动清理会删除数据目录里不是本模块生成的文件（如另存到这里的结果表） | 只删小写 UUID v4 命名的 `.sqlite`；导出目标不能选在模块数据目录内（按真实路径判断） |

五条 P3（导入期间移入闲置区、历史列表重复计算、提示框样式未统一、失败报告截断文案、用户指南的模板影响范围）未在本轮处理。

第 2 轮（审查上述修复，P0=0 P1=1 P2=4 P3=1；P1 在大账号模块）指出本模块的修复不完整，当轮补上：目标身份改在主进程选完保存位置时就记下（原先后台线程开始时才记，之间出现的同名文件会被当作已确认）；身份比较补上设备号、变更时间并按 bigint 取值（大小与修改时间都不变的改动、64 位文件标识精度）；用 `lstat`，写出期间出现的链接不当作「仍不存在」；数据目录按真实路径判断（目录链接、大小写不同的写法）；清理只认 UUID v4 文件名。回归用例同在 `biz-op-check-service.test.js`。

第 3 轮（审查上述修复，P0=0 P1=1 P2=3 P3=2；P1 在大账号模块）：本模块两条 P3 当轮修复——导出在忙碌时先返回「忙碌」，不再先检查保存位置（原先位置有问题时报位置错误、并在无法受理时同步访问网络盘）；数据目录判断改为只看目标所在目录，Windows 上含 ß 等大写会变成多个字符的新文件名不再被拒。三条 P2 都需刻意构造（选位置后父目录链接被改指、Windows 扩展路径混用、无独立变更时间的卷上等长保时改写），经用户确认登记 B310，本轮不修。

第 4 轮（P0=0 P1=4 P2=1 P3=0；P1 都在大账号模块）：确认第 3 轮两条 P3 已修好。本模块另报一条 P2：macOS 上经 `/System/Volumes/Data/…` 写法访问同一目录时，数据目录判断按路径字符串比较会漏判（需保存对话框原样返回这种写法），登记 B310。

第 5 轮（合入 `feat/statement-filename-account-row-currency` 后，P0=0 P1=1 P2=1 P3=0；两项都不在本模块）：本模块无 Finding，第 3 轮两条 P3 的修复无回归（忙碌时先返回「忙碌」；Windows 路径规则下 `Straße.xlsx` 在数据目录外允许、目录内拒绝）。
