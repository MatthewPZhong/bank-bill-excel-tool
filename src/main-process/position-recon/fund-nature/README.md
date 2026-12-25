# 平盘对账数据处理 · 平盘资金性质校验

v3.2.37 新增，是平盘对账总流程的第二步。逐行核对自己分工渠道里的银行流水是否涉及换汇：涉及的写上换汇的 FundType 和换汇渠道，不涉及而标错的改回来，定不下来的列入待确认；确认后导出一份只含改动行、写明改了什么的银行对账单。需求与决策见 [spec](../../../../changes/v3.2.37/feat/position-fund-nature-check/spec.md)，技术方案见 [TechDoc](../../../../changes/v3.2.37/feat/position-fund-nature-check/techdoc.md)。

与「平盘订单销账处理」共用的服务外壳、分工表、账单修复表、任务通道与作废规则见 [../README.md](../README.md)「两个功能怎么接在一起」。旧实现已在 v3.2.26 删除、不恢复；本次只沿用了它对网关、中台出金、账户类的判定规则。

## 职责

| 位置 | 职责 |
| --- | --- |
| `src/backend/position-recon/fund-nature/definitions.js` | 各表表头与列下标、去向、工作表名与列、处理方式 |
| `…/values.js`、`fund-types.js` | 比较用的币种（CNH 归到 CNY）、金额（十进制，取 15 位）、借贷方向；FundType 两套写法 |
| `…/channels.js` | 映射配置 → 每个渠道地区对应哪个换汇渠道、归谁填；冲突 |
| `…/transfers.js`、`allot.js` | 调拨单规整、账单修复表带出 Reference、找流水、缺买入方流水；一次处理一批互相有关联的单与流水。`allot.js`：一行流水算到哪一笔上 |
| `…/orders.js`、`accounts.js` | 网关入账、网关出账、中台出金、账户管理的判定 |
| `…/config.js`、`decide.js`、`adjustments.js` | 不校验与自定义规则；每行的去向与要写的值；人工调整的校验 |
| `…/files.js`、`result-tables.js`、`result-rows.js` | 数据文件 DDL（唯一真相）；各去向行数的统计与守恒核对；按行读结果与 46 列原值 |
| `table-specs.js` | 七类输入表怎么校验、怎么落盘 |
| `run-task.js` / `adjust-task.js` / `export-task.js` | 后台线程里的运行、回导调整与确认、写出 |
| `service.js` | 编排：缺表与缺买入方的判断、运行、调整、确认、导出、数据管理 |
| `src/renderer-position-fund-nature.js`、`src/renderer/multi-select.js` | 本功能的主面板提示、确认框、配置页；多选下拉 |

## 存储

`{userData}/run-data/position-fund-nature/{inputs,runs,batches,originals,staging}/`，生命周期同销账（单份输入 / 单次运行 / 单个批次各一个 uuid 文件）。主库只存 `position_fund_*` 五张目录表（`ensurePositionFundSupport`）；映射配置只留“清结算渠道映射 + 启用”的行，存在目录行的 `data_json`。设置键 `position_fund_config_v1`。

- 买入方银行对账单每次补导与已有的合并，目录行里记着合进去的每个文件；换掉或删除银行对账单时一并清空。
- 批次自带改动行与未处理行的 46 列和流水归属，并复制一份共用两张表的原始文件，之后换表、删表都不影响旧批次的导出与跨批次核对。

## 口径（资金相关）

- **去向**：我的渠道里每行只有一个：已核对、已改、由发起方回填、待确认、未命中、不判定；相加须等于导入时数好的行数，不等不出结果（`result-tables.js`）。渠道以外、由我作为发起方回填的另计。
- **换汇渠道必须有值**：FundType 是换汇值而换汇渠道为空的行，只能在待确认或由发起方回填里；运行时逐行核对，违反就报错，不出结果。
- **发起方**：清结算付款银行对应的换汇渠道归谁，谁就是发起方，出、入两行都由他填付款渠道的换汇渠道。自己只是买入方的标“由发起方回填”，不填、不导出。
- **调拨**：先按 Reference 比两边合计，没对上的再按主对账Id 找（方向、币种、金额相等且正好一行，渠道与订单一致的优先）；先都加 Extra Fee 比，不等再都用原金额。单号对上而金额、币种、方向或渠道不符的一律待确认，不自动改；已经对上别的流水、又多出来的一行也待确认，可能是重复付款或到账。
- **FundType 不是调拨的**：单号、渠道、方向、币种都与订单的一笔相同才算这张单的，列入待确认（`FX-buy`、`FX-sell` 也先看这一条）；渠道不同的，例如调拨退回的 Wire Return，照自己的资金性质核对。
- **不校验的**：不找调拨单、不算进合计、不登记归属；它的单号正好是缺的那笔收款时只作说明。
- **说不准是谁的单号**：调拨单本身有问题（同一订单号内容不同、金额无效等）时，它的 Reference、主对账Id 也不用来给别的单找流水，单号对得上的都待确认。
- **没对上的收款**：像是由我作为发起方回填的，不论在不在我的渠道里都列入待确认，建议值是付款渠道的换汇渠道，不是它自己渠道的；渠道、方向、币种不一致，还对得上别人的单，或是轧差后的净额，都不给建议值。
- **买入方检查**：付款流水在对账单里（还在待确认里的也算）、收款没找到的都要查，1对多一笔一笔看。一行流水只算一笔，几张单共用主对账Id 而只有一行流水时，其余的照样算缺；人工填好的也是一行抵一笔。补导只能增加流水，同一 `BizId` 内容变了就整次不导入，要先删除再重新补导。
- **一致才采用**：一行流水对到几张单、一张单对到几行流水，是否换汇与应填的换汇渠道都一致才采用，不一致待确认。
- **跨批次**：流水在最近一个登记过归属的批次里归了别的调拨单时，这次对到的那张单两边都待确认。归属只登记由我处理的流水，按人工调整后的去向登记。核对时用到的批次被删掉后，未确认的结果要重新运行。
- **账户类**：按“包含账号”找，几个账号互相包含的只算最长的，停用的账户也参与比较。与旧模块不同，旧模块把短的也算上。
- **自定义规则**：只用于订单、账户都没对上的行；对上了却判不出的，规则的结论只作建议值。
- **金额**：按十进制比，不经浮点。Excel、WPS 存盘会把小数写成 17 位（8.2 写成 8.1999999999999993），程序导出的是最短写法，各表导入时两种都认，仍按数值存、导出仍写数值（`cells.js` 的 `excelDecimals`，只有本功能的表打开）；其余超过 15 位有效数字的数值先取 15 位再比。
- **不覆盖已有的不同值**：原来的换汇渠道与算出的不同时保留原值、列入待确认；原来就是换汇值的 FundType 保持原写法。
- **待确认表**：始终按自动结果导出，不预填已导入的调整；回导按 `BizId` 认行，只读处理方式、FundType、`fxChannel` 三列，任一行不合格整份不采用。
- **强行确认**：还有待确认的行时，界面再问一次才带 `force`；没处理的行保持原样、不进导出结果，列在批次的「未处理清单」里。
- **日志**：只写行数、渠道数、批次号与耗时，不写单号、账号、BizId 与金额。

## 验证入口

| 范围 | 命令 |
| --- | --- |
| 判定规则、调拨 | `node --test tests/unit/backend/position-recon/fund-nature-*.test.js` |
| 导入、运行、调整、导出、服务 | `node --test tests/unit/main-process/position-fund-*.test.js` |
| 与独立写的对照实现随机比对 | `tests/unit/main-process/position-fund-equivalence.test.js`；`POSITION_FUND_SEEDS`、`POSITION_FUND_SEED_START` 可加大组数 |
| 弹窗与流程（真实 DOM） | `node scripts/test-renderer-lifecycle.js position-fund-nature.js` |
| 真实主库、xlsx 与后台线程 | `node scripts/integration/position-fund-nature-pipeline.js` |
| 资金口径冒烟 | `npm run smoke`（`scripts/smoke/position-fund-nature.js`） |

改 `src/backend/position-recon/fund-nature/` 的规则或 `run-task.js` 后，至少跑前三行与集成脚本；口径变了，`tests/helpers/position-fund-reference.js` 的对照实现要一起改。读写数据文件的改动还要用应用自带的 Node 再跑一遍（见 [../README.md](../README.md)「验证入口」）。
