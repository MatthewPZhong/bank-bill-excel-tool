# 存在Pending账单（网银账单）

v3.2.35 新增。明细带过渡态（如 pending）时照常出账并记录，之后变成终态再消除，或自动生成一笔反向明细。需求与决策见 [spec](../../../changes/v3.2.35/feat/statement-pending-bill/spec.md)，实现见 [techdoc](../../../changes/v3.2.35/feat/statement-pending-bill/techdoc.md)。本目录只放说明，代码在下表的文件里。

## 职责

| 位置 | 职责 |
| --- | --- |
| `src/backend/file-service/pending-bill.js` | 设置的规范化、校验、编译，逐行判定状态。纯函数 |
| `src/backend/file-service/pending-bill-plan.js` | 处理计划：去掉做过的旧日期、与记录比对、反向明细、记录变更。纯函数，不写数据 |
| `src/main-process/statement-pending-bill.js` | 取余额与记录算计划，写日志与记录、失败撤回，弹窗 / 日志 / Billflow 文案，改识别字段后重算 |
| `src/main-process/statement-pending-bill-records.js` | 【Pending账单记录】页的查询、查看、导出、标记已处理 |
| `src/backend/database/statement-pending-bill-repository.js` | 主 SQLite `statement_pending_bills` 的读写与撤回 |
| `src/renderer/dialogs/pending-bill.js` | 设置、记录、详情三个弹窗 |

处理位置：过滤账单 → 映射 → 确定大账号 → **Pending 处理** → 重复账单过滤 → 生成。

## 不能破坏的约定（资金相关）

- 识别字段（认定同一笔）与 Pending字段（判断状态）不能用到同一个源字段。幂等键 = 模板 + 识别值 + 账户 + 币种，数据库唯一索引。
- 只有收支金额、账户、币种与记录一致时才自动冲销；其余一律提示人工核对，不静默去掉。
- 反向明细计入发现变化的那次导入里最晚的账单日期，不改已交付的日期；整行存进记录，重做当天时原样带上。
- 先写日志，写不进就不生成；再写记录；生成失败撤回到生成前。
- 去掉的每一行都要有说明（`notices`，或只写日志的 `traces`）。日志只写文件序号、行号与账号末 4 位，不写文件名、识别值与金额。
- 记录的账单日期是否重新生成，以最终有没有明细写出为准（`planScope` 反复计算到不变），不以文件里有没有那天的行为准；余额不在但文件里没有那天的明细，界面导入时不算重做。
- 会话里分几次导入重做同一天时，靠输出行的 `pendingBillToken` 与每批的 `decided` 取最后一次重做的；改输出行或追加行时两边要一起改，否则【导出全部】会多记或漏记。
- 作废的（重新生成的账单里没有这一笔）另记在 `pendingBill.voided` 与 `rowMetas[].pendingBillVoided`（v3.2.38）：更早那次导入的文件里仍有它，【导出全部】却不计入，核对当天余额的来源时据此提示，不能当成已包含。
- 识别值与存下的明细取单元格原文；读不准的拒绝生成，不跳过。
- 重做冲销日时，同一渠道里没有参与本批的子模板，它的反向明细也要带上，且同一渠道只带一次。
- 只支持 Balance 选「通过发生额计算」的模板。

## 验证入口

- 单测：`tests/unit/backend/file-service/pending-bill.test.js`、`pending-bill-plan.test.js`、`tests/unit/backend/database/statement-pending-bill-repository.test.js`、`tests/unit/main-process/statement-pending-bill.test.js`
- 集成：`scripts/integration/statement-pending-bill.js`、`scripts/integration/billflow-automation.js`
- 界面：lifecycle 夹具 `configuration-dialogs`、`statement-controller`
