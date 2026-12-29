# 模板配置改名、数据管理整批删除、调拨单过滤纯文字行 技术方案

- 目标版本：v3.2.37
- 适用分支：`feat/template-config-data-delete`
- 依据：同目录 `spec.md`

## 1. 默认文件名

`src/main-process/template-config-file-name.js` 的 `templateConfigFileName(模块名, 日期)`，三处共用：`template:export-bundle`、`scenarios:export-bundle`（`src/main.js`）与线下调拨单的 `resolveTemplateFileExport`。IPC 名称、JSON 结构与版本号不变。

## 2. 整批删除

### 2.1 接口

| IPC（`supportIpcHandle`） | preload | 参数 |
| --- | --- | --- |
| `amazonInbounds:data:delete` | `amazonInbounds.deleteData` | `section`、`date`、`query`、`expectedCount`、`expectedRevision` |
| `offlineAllocation:data:delete` | `offlineAllocation.deleteData` | `section`、`date`、`query`、`expectedCount`、`revision` |

`expectedCount` 是确认框里写的条数，修订号是读取列表时的。主进程按同样的条件重新取一遍范围，两者有一个对不上就返回 `state-changed`。`date`、`query` 必须是字符串，空串才表示不限。

### 2.2 Inbounds单

- 结果表、关联表：范围用列表查询同一个 `matchedLinkRowIds`（两栏各按自己显示的文本匹配），删除用 `replaceLinkRows` 只传 `removedIds`，留痕 `HISTORY_OPERATION.LINK_DELETE`。
- 原始表：范围用 `listRawFiles`；仓储把单个文件的删除步骤抽成 `removeRawFile`，`deleteRawFile` 与新增的 `deleteRawFiles` 共用，后者整批在一个事务里。
- `listResults`、`listLinks` 增加 `revision`；续页时修订号变了就重新读取，不把两个版本拼在一起。
- 关联表升级未完成时照旧拒绝（`migration-pending`）。

### 2.3 线下调拨单

- 仓储 `deleteRows`、`deleteSourceFiles` 用列表同样的 `rowFilter`、`fileFilter`，在事务里核对条数，不一致即回滚。
- 删调拨单行后按剩下的行重算涉及文件的 `row_count`。
- 删原始账单后调用 `sweepStored` 清理存档；清不掉的份数用 `remainingFiles` 返回，下次首次使用时再清。
- `listSourceFiles` 增加 `rowTotal`：全部符合条件的账单（不只当前页）生成的行数。

### 2.4 界面

`filtersApplied()` 比较日期框、查询框与已生效的条件，不一致时【删除】不可用；续载后面的数据时（`loadingMore`）也不可用，读完或读失败后恢复。`confirmDialog` 增加 `initialAction`，整批删除传 `cancel`；原有的确认框不变。

## 3. 纯文字行

- 判断在 `header-layout.js` 的 `textRowKindOf`，条件与 spec §4.1 对应：可以过滤的返回 `note`，文字填满半行以上的返回 `header`，金额列、特征值的来源列写着文字的，看按特征值（`hasFeatureValue`）取不取得出金额或日期，取得出的是交易行，返回空。后者在 csv 列数核对与「过滤账单」之后仍在的，按「表头」报问题，整批不生成；`row-builder.js` 在 `assertSingleLayout`（另一段表头）之后、取值之前找出这些行。
- `cellStatesOf` 从取值循环里抽出，判断与取值看的是同一份单元格事实（错误值、读不出、空白公式）。
- 纯文字行不传给 `inspectCsvColumns`；主循环里计入 `sourceRowCount`、记 `text-only` 提示后跳过。
- 提示文字在 `service.js` 的 `NOTICE_TEXT`。

## 4. 登记

- `task-policy-registry.js` 两条 `support-action`；`architecture/boundaries.json` 的 `renderer-amazon-inbounds`、`renderer-offline-allocation`、`renderer-dialog-offline-allocation` 的 `allowedApiFields.api` 增加 `deleteData`，按既有办法补 `policyChanges`。

## 5. 兼容与回滚

- 没有表结构变化。`amazon_inbounds_link_history.operation` 多一种取值 `link-delete`，旧版本只按 `raw_row_id` 与快照使用这张表，不受影响。
- 退回旧版本后已删除的数据不会恢复。

## 6. 测试

- 单测：`template-config-file-name.test.js`、`amazon-inbounds-service.test.js`、`offline-allocation/service.test.js`（整批删除）、`offline-allocation/row-builder.test.js`（纯文字行）。
- 集成：`amazon-inbounds-pipeline.js`、`offline-allocation-pipeline.js`、`statement-template-bundle-export-selection.js`。
- 界面：`node scripts/test-renderer-lifecycle.js amazon-inbounds offline-allocation configuration-dialogs scenarios`。

## 7. 对账专项审查（2026-12-28）

| 检查 | 结论 |
| --- | --- |
| 行数守恒 | 读取行数 = 生成 + 「过滤账单」去掉 + 纯文字行 + 其他提示行；纯文字行仍计入 `sourceRowCount`，提示里给总数与行号 |
| 零输出 | 所有行都被过滤时提示「账单的行全部被过滤掉，没有生成调拨单」，不静默成功 |
| 收付方向 | 另一段表头的检查在前且未放宽；换列序的表头、金额列有文字的行仍整份拒绝 |
| 漏掉交易 | 行内任何一格有日期、数字或金额（含没有映射的列）都不过滤；剩下的风险是金额写成带文字的内容、又在没有映射的列里，这样的行会被过滤，但会列在提示里 |
| 删除后重跑 | 调拨单：重新导入按原始账单整份替换，不会与剩下的行重复。Inbounds：重新制单只补缺的行，留下的行沿用原号 |
| 审计 | 删除的关联表行写历史表；调拨单行没有历史表，原始账单保留时可以重新生成 |

⚠️ 资金红线，请人工复核：真实账单的行数、金额、收付账户；删除当天数据后 payment_id 复用（`knowledge/backlog.md` B378）。
