# 余额校验（网银账单生成模块的模式之一）

v3.2.24 新增。用银行给的余额账单核对「设置 → 余额管理」里的余额（`balance-seeds/<银行段>.json`），余额管理没有的记录补入。需求与决策见 [spec](../../../changes/v3.2.24/feat/balance-check/spec.md)。

## 职责

| 位置 | 职责 |
| --- | --- |
| `index.js` | 纯逻辑：余额账单行的提取与合并、与余额记录的比对、缺失记录的补入、结果汇总与结果表。不读原始账单、不弹窗 |
| `src/main.js` `registerBalanceCheckHandlers` | 三个 IPC：选文件并按余额账单模板映射、运行、另存结果；导入内容只在内存（`balanceCheckSession`），重新导入即替换，不跨重启 |
| `src/renderer/controllers/statement.js` | 模式 `balance-check`：【导出明细】【导出余额】改作【开始运行】【导出结果】，可运行 / 可导出状态与制作网银账单分开保存 |

余额账单的读取与明细账单走同一条行映射（`buildStatementGenerationConfig` → `buildMappedRowsForFile`）：账号经渠道账户映射换成 MerchantId，币种经币种映射表规范化；只取 Balance、BillDate、MerchantId、Currency 四个字段。文件按表头只在余额账单模板（`templates.template_type = 'balance'`，必须是渠道子模板）里识别；制作网银账单的导入只在明细账单模板里识别。

## 比对与写入口径（资金相关）

- 键：渠道名的银行段（决定读写哪个余额文件）+ 账号 + 币种 + 日期。同键多行余额相同合并，不同则都记为无法校验。
- 可比余额：记录的生成方式为「账单里的余额」「通过发生额计算」时先扣回截至该日的余额附加值（生成结果已含附加值）；「人工录入」「余额账单」按原值。与 `statement-generation-business.js` 的 `statementSeedOriginalBalance` 同口径。
- 容差 0.005，与 `verifyStatementEndingBalance` 相同。差额 = 余额账单余额 − 可比余额。
- 写入只补缺失：`upsertBalanceSeedRecord(..., { generationMethod: '余额账单', overwrite: false })`，归属名为渠道名。写入时发现记录已存在则按现有记录比对，不覆盖。重复运行幂等。
- 「余额账单」记录与「人工录入」同口径（银行原值，可作断档锚点，同日生成结果与之不一致时须确认替换），见 `backend/balance-seed-store.js` 的 `ORIGINAL_VALUE_SEED_GENERATION_METHODS`。

## IPC

| 通道 | 登记 |
| --- | --- |
| `balance-check:import` | exclude · staging-preflight-only（选择框 scope `statement-generator`） |
| `balance-check:run` | support-action · balance-seed |
| `balance-check:export` | support-action · user-document-export |

与余额管理、账户管理一致，不进冻结的任务清单，不登记存档中心：导入只读，运行只写余额文件，结果由用户另存。补入的每条记录写活动日志。

## 验证入口

- 单测：`tests/unit/main-process/balance-check.test.js`、`tests/unit/main-process/statement-balance-template.test.js`、`tests/unit/backend/database/template-type.test.js`
- 生成层口径：`tests/unit/main-process/statement-balance-verify.test.js`（「余额账单种子按银行原值」「红线-回写7b」）、`tests/unit/main-process/statement-balance-gap.test.js`（「断档内的余额账单种子」）
- 集成：`node scripts/integration/statement-balance-check.js`
- 界面：`node scripts/test-renderer-lifecycle.js statement-controller balance-management configuration-dialogs`
