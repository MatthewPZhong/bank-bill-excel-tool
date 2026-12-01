# Spec — v3.2.25 余额文件导入：接受 WPS 自动筛选的重复命名空间声明

> status: apply（已实现并通过本分支的单测、lint 与集成脚本，未提交）
> owner: pzhong1212
> created: 2026-12-01
> updated: 2026-12-01
> 目标版本：v3.2.25（暂定，发版时按 weekly-release 调整）
> 适用分支：`fix/balance-import-wps-autofilter`
> 分支基线：正式标签 `v3.2.24`（`b5684724`）
> 依据：2026-12-01 用户转述的同事报错与其 Codex 结论、用户批准的修复方案；v3.2.22 `changes/v3.2.22/feat/balance-eod-file-import/spec.md` D8 与 §3.1「文件」
> 格式来源：`changes/templates/spec.md`（只保留用到的章节）

## 1. 背景

- 当前问题：同事在「设置 → 余额管理」导入余额文件时报「无法核对余额文件的工作表内容，请在 Excel 中打开并另存为 xlsx 后重新导入」。文件由 WPS 保存、开着自动筛选。
- 影响：只装 WPS 的同事按提示另存仍然报错（WPS 另存后写法不变），只能关掉筛选或改用 Excel 另存。报错发生在预览之前，不写任何余额。
- 范围：走 `readBalanceSeedImportFile` 的两个入口——「设置 → 余额管理」【导入余额】、补录 / 核对弹窗的【导入余额文件】。其他导入入口不走这份白名单。

## 2. 代码现状（必须有出处）

行号为基线 `b5684724` 的位置。

- `src/backend/file-service/readers.js` `whitelistXmlPart`（3742）第 3815 行：`if (declares && !inExt && !inAlternate) return false;`——除根元素、主命名空间 `<extLst>/<ext>` 子树、`mc:AlternateContent` 子树外，任何元素带命名空间声明即整份文件不导入（v3.2.22 D8，规则说明在 3650 行）。
- WPS 保存自动筛选的写法（仓库内真实样本：`assets/单据对账导出不平-对平例子.xlsx` 第 2、3 张表，`scripts/fixtures/v2.1.8/F5-TEST.xlsx`）：
  - 根元素：`<worksheet … xmlns:etc="http://www.wps.cn/officeDocument/2017/etCustomData">`
  - 筛选：`<autoFilter ref="A1:W5" xmlns:etc="http://www.wps.cn/officeDocument/2017/etCustomData" etc:filterBottomFollowUsedRange="0"><extLst/></autoFilter>`
  - 即在根元素的直接子元素上把根元素已有的 `xmlns:etc` 原样再声明一次。
- 实测（v3.2.24 源码，构造样本）：无筛选、Excel 筛选（含 `xr:uid`、含已筛掉部分行）均通过；WPS 写法被拒；根元素声明 `xmlns:etc`、`<autoFilter>` 不重复声明时通过。
- 现有单测「结构白名单（W2）不误拒：assets 下…」只核对各文件的第一张表，带筛选的真实样本在第 2、3 张表，没有被覆盖到。

## 3. 目标

- 必做：WPS 开着自动筛选保存的余额文件能通过结构白名单，照常预览与导入。
- 明确不做：
  - 不改提示文案。
  - 只在 `<autoFilter>` 上声明、根元素没有声明的新前缀不接受（没有真实样本，见 backlog B202）。
  - 被筛选隐藏的行照常导入（按原表全部行读取），本次不改。

## 4. 决策

| 编号 | 决策 | 依据 |
|---|---|---|
| F1 | `<ext>`、`mc:AlternateContent` 以外的元素带命名空间声明时，同时满足三条才接受，否则维持 D8 的拒绝：① 元素是根元素的直接子元素；② 不是读取用到的元素（不在该部件规则的 `parents`、不在 `WHITELIST_EXT_NAMES`）；③ 每个声明都带前缀，且与根元素的绑定完全相同 | 用户 2026-12-01 批准的方案 |
| F2 | 规则对结构白名单这一层核对的所有部件一致生效（工作表、工作簿、样式表、共享字符串、关系），不按元素名单独放行 `autoFilter`。只放宽白名单这一层：其后的核对各自照旧，不随之放宽（如 `parseSharedStringsStrict` 仍拒绝共享字符串表里非根元素上的任何命名空间声明，这类文件通过白名单后仍整份不导入） | 判定只依赖「绑定不变」，与元素名无关；按名放行会漏掉 WPS 在其他非读取元素上的同类写法 |

F1 不改变 D8 保护的依据（限结构白名单这一层）：原样重复的声明不改变任何前缀到命名空间的绑定，白名单里按命名空间做的判定（是否主命名空间、父子关系、属性核对、`<ext>` / `mc:AlternateContent` 范围）与去掉这段声明后的文件逐项相同，而去掉后的文件本来就通过。新前缀、改绑、默认命名空间（`xmlns=`）、读取用到的元素或更深层元素上的声明仍不接受。读取库（SheetJS）按局部名称取元素，不读非读取元素上的 `xmlns:*` 属性。

## 5. 影响范围

- 代码：`src/backend/file-service/readers.js`（新增 `isRedundantNamespaceDeclaration`，`whitelistXmlPart` 一处判定与规则说明）。
- 测试：`tests/unit/backend/balance-seed-import.test.js` 新增 1 个用例（1 份接受、9 份拒绝的写法）；`scripts/integration/balance-seed-management-import.js` 的余额文件改按 WPS 筛选写法落盘。
- 兼容：只放宽接受范围，原先能导入的文件结果不变；没有数据结构、迁移与接口变化。回滚即还原上述判定。
- 发布文档：`docs/USER_GUIDE.md`「下列情况整个文件不导入」一条随发版核对（描述不需要改动，可补一句 WPS 筛选已支持）。

## 6. 验证

- `node --test tests/unit/backend/balance-seed-import.test.js`：84 通过、0 失败（含新增用例）。
- `node scripts/integration/balance-seed-management-import.js`：39/39 PASS（余额文件为 WPS 筛选写法，走完预览、导入、再次导入）。
- `npm run lint`：通过。
- `npm run test:unit`：10060 通过、0 失败、4 跳过（607 个文件）。
- `npm run check:architecture`：通过。
- 未运行：`npm run test:integration` 全量与 `npm run release-check`（PR-ready 前执行）。

## 7. 对账盲区审查（2026-12-01）

导入余额写入的记录是之后制作网银账单的余额锚点；本次改动的是决定「文件能否导入」的保护层，不改取值、匹配与写入。

- ⚠️ 资金红线，请人工复核：结构白名单保护的是「读取库读到的账号、币种、余额与 Excel 显示的一致」。F1 放宽了它的接受范围，须人工确认 §4 的等价依据成立，并用同事的原附件逐行核对预览里 4 行的账期、账户号、币种、期末余额与原表一致（B202）。
- 已覆盖（接受范围没有引入新的读法差异）：
  - 白名单层：重复声明不改绑定，判定与去掉声明后的文件相同（单测 9 份拒绝写法覆盖新前缀、改绑、默认命名空间、读取用到的元素、更深层元素、行）。
  - 读取库：非读取元素上多出的属性名恒以 `xmlns` 开头（`parsexmltag` 把 `xmlns:etc` 记成 `xmlnsetc`），不会与 `ref` 等按局部名称取值的属性重名；属性值能写的内容与该元素上原本就不核对的其他属性相同。
  - `readSheetRelationId` 按 `workbook.xml` 全文收集 `xmlns:<前缀>` 的绑定并要求唯一：重复声明的值相同，集合不变。
  - 真实字节：把 `assets/单据对账导出不平-对平例子.xlsx` 第 2、3 张表（WPS 筛选）调到第一张后核对，v3.2.24 白名单与完整核对均不通过，本分支均通过；`scripts/fixtures/v2.1.8/F5-TEST.xlsx` 第一张表同样由不通过变为通过。
- 需人工确认的口径（既有行为，本次不改）：被筛选隐藏的行照常读取并参与预览 / 匹配。Excel 保存的筛选文件在 v3.2.24 已是如此；本次之后 WPS 保存的筛选文件也会走到这一步。「设置 → 余额管理」的确认弹窗逐行列出并可取消勾选；补录 / 核对弹窗按账号取最近一天，同日多个不同余额时须人工选择。
- 未验证：WPS 在已筛掉部分行（带 `<filterColumn>` 条件）时写出的原文没有真实样本，按 Excel 的写法构造的样本通过。

## 8. 实现记录

- 2026-12-01：按 F1、F2 实现。未拿到同事的原附件，样本按仓库内真实 WPS 文件的写法构造；待用原附件复核一次（backlog B202）。
