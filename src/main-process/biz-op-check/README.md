# 业务OP校验

v3.2.30 新增，由 v3.2.20 下线的「业务OP数据核对」（`biz-op-recon`）精简重做：导入业务 OP 账单与流水对账单，按区间 (S,E] 核对每个账户的余额变动是否等于流水净额，导出差异结果或完整结果。需求与决策见 [spec](../../../changes/v3.2.30/feat/biz-op-check/spec.md)，实现细节见 [TechDoc](../../../changes/v3.2.30/feat/biz-op-check/techdoc.md)。

模块 id `biz-op-check`，默认不启用，由用户在功能收纳里打开。旧模块 `biz-op-recon` 仍按已下线处理（`src/backend/database/retired-modules.js`），旧数据、旧存档不读不写；新模块从零导入。不接存档中心、Task Run、恢复参与者与内存档位。

## 职责

| 位置 | 职责 |
| --- | --- |
| `src/backend/biz-op-check/definitions.js` | 模块 id 与名称；OP 23 列、流水 28 列（引自 `vcc-op-calc-db/columns.js`）、结果 19 列表头；原因码顺序；容差 0.01 |
| `src/backend/biz-op-check/decimal.js` | 规范十进制文本上的 BigInt 定点加减与比较 |
| `src/backend/biz-op-check/row-rules.js` | 表头识别（OP / 流水当前模板版本）与逐行校验取值（E01–E03 单元格规则、两道核对、出入方向） |
| `src/backend/biz-op-check/compute.js` | 区间日期、按业务键有序归并、单键 19 列与原因码；纯函数 |
| `src/backend/biz-op-check/files.js` | 数据集与结果 SQLite 文件的 DDL（唯一真相）、打开方式、元数据核对 |
| `src/backend/database/biz-op-check-repository.js` | 主库三张目录表的读写；替换、删除各在一个事务内 |
| `import-task.js` / `compute-task.js` / `export-task.js` | 后台线程里的导入、运行、写出（含失败报告） |
| `worker.js` | 后台线程入口：按消息分派三个任务，传回结果；共享内存标记取消 |
| `service.js` | 编排：同一时间只做一件事、起线程、文件改名与目录表切换、启动清理、IPC 返回值 |
| `src/main.js` `registerBizOpCheckHandlers` | 8 个 IPC；选文件与另存为的系统对话框都在主进程弹，渲染层不传文件路径 |
| `src/renderer-biz-op-check.js`、`src/styles-biz-op-check.css` | 主面板四个按钮与各弹窗；弹窗用通用弹窗骨架，观感与资金对账数据处理的「链接表管理」一致 |

## 存储

批量数据不进主库。根目录 `{userData}/run-data/biz-op-check/`，由 `service.js` 自管（不经 `run-data-store.js` 的按月侧库，见 `rules/run-scoped-data-policy.md` §四）：

| 位置 | 内容 |
| --- | --- |
| `datasets/<uuid>.sqlite` | 一份数据（类型 + 日期 + BU）一个文件。OP 只存计算用到的列；流水在导入时就汇总成当日每个（账户，币种）的入、出合计 |
| `results/<uuid>.sqlite` | 一个结果版本一个文件：19 列与是否差异、原因位 |
| `staging/` | 导入、运行的临时目录；每次启动清空 |

主库（`ensureBizOpCheckSupport`，每次启动幂等执行）只存目录：`biz_op_check_datasets`（`UNIQUE(kind, data_date, bu_key)`，只保留当前数据）、`biz_op_check_results`（区间、版本、所用数据、输入指纹、统计）、`biz_op_check_versions`（每个区间的版本号只增不减）。id 不复用，重新导入一定得到新 id。

写入顺序：后台线程写到 `staging/` → 改名到 `datasets/` 或 `results/` → 主库事务内切换 → 提交后删除被替换的旧文件；中途失败删除新文件，旧数据不变。启动时删除没有目录行的文件；目录行对应的文件确实不存在时删掉该行并记警告日志，暂时读不到（权限、IO 异常）的保留。

## 口径（资金相关）

- **区间**：起始日 S 与终止日 E 各取 OP 期末余额，加上 S 之后到 E（含 E）每天的流水。业务键为（规范化 BU，文本账户号，大写币种）。第 13 列 = 入 − 出；第 14 列 = 终止期末 − 合计流水；第 15 列 = 起始期末 − 第 14 列；绝对值大于 0.01 才算金额不平。其余原因的判定与顺序同 v3.2.7，验收基准是 17 组批准样例（`tests/fixtures/biz-op-check-*.json`）。第 19 列只列原因，不再有核对说明页。
- **金额**：全程规范十进制文本与 BigInt，不经浮点；导出时能无损写成 Excel 数值的写数值，否则写文本。
- **导入**：任一行不合格整批不导入，失败报告写到 `error-reports/{本机日期}/业务OP校验失败报告_*.xlsx`（最多列 10,000 处，总数照计）。每个文件只能有一个 BU，OP 文件只能有一个日期。按（类型，日期，BU）整体替换；同一批内同组多个文件合并；所选文件与当前数据的原件 SHA-256 完全相同时不建新数据。同批两个文件内容完全相同时拒绝。
- **运行**：S 或 E 没有任何 OP、区间内某天没有任何流水时不能运行；个别 BU 缺数据只提示。所用数据（按数据集 id）与已有结果完全相同时沿用该结果，不建新版本。
- **结果版本**：每个结果是独立快照，删除或重新导入数据不影响它；所用数据之后变过的标「输入已变更」，导出时先二次确认（默认按钮为取消）。
- **并发与取消**：同一时间只做一件事，其他请求返回忙碌；导入从受理起即可取消（每 1,024 行检查一次，提交前再查一次，取消后不提交）。后台线程堆上限 384 MiB。
- **日志**：只写文件数、行数、日期区间与版本（`details` 为「键=值」字符串数组），不写账户号、BU 与金额。

## IPC

channel 前缀 `bizOpCheck:`，preload 命名空间 `window.desktopApi.bizOpCheck`。

| 登记 | channel |
| --- | --- |
| exclude · read-only-query | `state`、`data:list` |
| exclude · preview-only | `run:preflight` |
| exclude · cancel-active-task | `cancel` |
| support-action · biz-op-check-data | `import`、`run`、`data:delete` |
| support-action · user-document-export | `export`（所用数据变过且未带 `confirmStale` 时先返回 `confirm-stale`，不弹另存为） |

## 验证入口

- 单测：`tests/unit/backend/biz-op-check/`（17 组样例、精确金额、行规则）、`tests/unit/main-process/biz-op-check-service.test.js`（真实后台线程）、`tests/unit/renderer-biz-op-check.test.js`（接线合同）。
- 渲染行为：`node scripts/test-renderer-lifecycle.js biz-op-check`。
- smoke：`scripts/smoke/biz-op-check.js`；集成：`node scripts/integration/biz-op-check-pipeline.js`。
- 性能（只在本地跑）：`node scripts/perf/biz-op-check-bench.js [--days 30 --op-rows 167000 --flow-rows 55000]`。
