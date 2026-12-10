# Spec — v3.2.27 存档中心：⚙ 改为【变更地址】弹窗

> status: implemented（功能分支本地提交；未推送、未合入 release）
> created: 2026-12-09
> 目标版本：v3.2.27（暂定，发版时按 weekly-release 调整）
> 适用分支：`feat/archive-storage-change-dialog`
> 分支基线：标签 `v3.2.26`（`5b810633`）
> 依据：2026-12-09 对话中用户的需求与决策
> 格式来源：`changes/v3.2.26/feat/single-date-statement-filter/spec.md`

## 1. 背景

存档中心标题右侧的 ⚙ 进入「存档设置」子页。v3.2.18 把保留期限移到「数据管理」后，子页只剩“存档位置【变更】+ 完整路径 + 迁移进度”。点【变更】就弹系统选文件夹框，选完立即开始迁移，没有确认步骤。

## 2. 已确认决策

| 编号 | 决策 | 来源 |
| --- | --- | --- |
| D1 | 移除 ⚙；文本“文件总大小”左侧新增按钮【变更地址】 | 用户，2026-12-09 |
| D2 | 点【变更地址】弹出框，两行地址栏：上为现存地址，下为变更地址；变更地址栏最右侧有按钮【变更】 | 用户，2026-12-09 |
| D3 | 置入地址后点框右下角【保存】才正式变更；点【取消】返回存档中心 | 用户，2026-12-09 |
| D4 | 变更地址栏只读，只能通过【变更】打开系统选文件夹框填入 | 用户，2026-12-09 |
| D5 | 【保存】后弹窗内显示迁移阶段与进度，迁移中不能取消或关闭；成功后自动关闭并在存档中心顶部提示结果，失败留在弹窗内显示原因 | 用户，2026-12-09 |

推论（随 D1 一并处理）：「存档设置」子页没有别的入口和内容，整页删除；存档位置与迁移状态只在新弹窗里显示。

## 3. 界面

- 存档中心标题栏：左侧只有标题“存档中心”；右侧依次为【变更地址】、“文件总大小”、大小数值。
- 弹窗「变更存档地址」：
  - 第 1 行「现存地址」：只读地址栏，显示当前存档根目录（打开时向 Main 读取）。
  - 第 2 行「变更地址」：只读地址栏，初始为空；行末【变更】。
  - 地址栏是只读文本块（不用单行输入框），原样显示路径（目录名里的换行也保留），长路径折行，可选中复制；悬停显示完整路径。正文可纵向滚动，路径折成多行时【取消】【保存】仍留在卡片可见范围内。
  - 右下角依次【取消】【保存】。未选择，或 Main 判断所选与现存地址为同一位置时，【保存】不可用。
  - 迁移进行中或“旧位置清理待重试”时，【变更】【保存】不可用，并显示阶段说明（沿用原文案：正在准备迁移 / 正在复制存档内容（x/y）/ … / 新位置已启用，旧位置清理待重试）。
  - 本弹窗正在保存，或打开时 Main 报告迁移正在进行（如迁移中刷新页面后重开），【取消】、× 和关闭设置页都不可用；“旧位置清理待重试”不算正在迁移，可以关闭。
  - 【取消】或 × 关闭弹窗时，撤销 Main 中本窗口尚未提交的选择；选目录尚未返回时就关闭的，回包到达后按其凭证撤销。
  - 旁观的迁移（如迁移中刷新后重开）切换或结束时，按 Main 重读现存地址；位置变了则清空已选的变更地址。
- 结果：
  - 成功或位置未变化：关闭弹窗，顶部提示 Main 返回的说明，刷新文件总大小。
  - 新位置已启用但旧位置清理待重试（`partial` + `ARCHIVE_STORAGE_CLEANUP_PENDING`）：同样关闭，提示用错误色（与原行为一致）。
  - 其他失败或忙碌：留在弹窗内显示原因，并向 Main 重新读取当前生效的位置。位置未变时可再次保存（所选已失效或文件夹已变化时清空变更地址，需重新选择）；位置已切换（如已切到新位置但收尾记录写入失败）时，现存地址改为新位置，清空变更地址，提示“已切换到新位置……请重启软件完成恢复”。

## 4. 接口

| 通道 | 变化 |
| --- | --- |
| `archive-center:select-storage-location`（新增） | 只打开系统选文件夹框。返回 `{status:'success', storageRoot, sameAsCurrent, selectionToken}`；取消返回 `{status:'cancelled'}`；迁移中、维护中或清理待重试时返回 busy；上一次迁移记录未收口时，不弹框直接返回 busy + `ARCHIVE_STORAGE_MIGRATION_PENDING`。文件夹名以空格或换行结尾的，返回 `ARCHIVE_STORAGE_ROOT_UNSUPPORTED`（规范化会去掉首尾空白而改指另一个目录，故明确拒绝）；所在磁盘不提供有效 dev/ino 的，返回 `ARCHIVE_STORAGE_IDENTITY_UNAVAILABLE`（与迁移发布文件的身份要求一致）。Main 记下原始路径、realpath、目录身份（dev/ino）、发起窗口和一次性凭证（新的选择替换旧的）；`sameAsCurrent` 由 Main 按目录身份（realpath，Windows 忽略大小写）判断。不做迁移，不写设置和目录记忆。任务策略：exclude / `archive-center-maintenance`（同 `select-retry-sources`） |
| `archive-center:discard-storage-selection`（新增） | 接收 `selectionToken`，凭证与发起窗口都匹配时撤销 Main 中尚未提交的选择；只清内存，不写设置或目录记忆，始终返回 `{status:'success'}`。用于【取消】或关闭弹窗。任务策略：exclude / `archive-center-maintenance` |
| `archive-center:change-storage-location` | 改为接收 `selectionToken`，不再自行弹框，也不接受渲染层传来的路径。凭证缺失、不是最近一次选择、或发起窗口不同，返回 `ARCHIVE_STORAGE_SELECTION_INVALID`，不申请维护。通过后先核对所选目录的 realpath 与目录身份未变；变了（如移动盘卸载后挂载点变成本机空目录）或已不可用，返回 `ARCHIVE_STORAGE_SELECTION_CHANGED` 并作废凭证，不迁移。核对通过后按 Main 记下的原始路径迁移，并把 realpath 与身份带进迁移：等待在途存档操作、校验源文件之后，首次写目标目录（探测写入、journal）之前再核对一次，不符同样返回 `ARCHIVE_STORAGE_SELECTION_CHANGED`、作废凭证，不写 journal、不切换；目标目录的全部校验（真实目录、非符号链接、与当前位置不互相包含、不在程序/数据库/临时目录、探测写入）与迁移流程不变。迁移成功（含旧位置清理待重试）后凭证作废，并把所选目录写入本入口的目录记忆；失败时凭证保留，可直接重试 |

设置快照 `getSettings().storageMigration`：迁移已开始但首个进度事件未发出时报告 `{status:'running', phase:'prepared'}`，不再沿用上次的 idle/done；清理待重试不受影响。

Main 内部：`ArchiveStorageRootManager.changeStorageLocation(targetRoot, { expectedTarget })` 仍是迁移入口（单测与集成夹具直接调用）；生产路径只经 `commitStorageSelection(selectionToken, caller)` 进入。`archive-center-storage-location` 登记为“先选后确认”的目录记忆入口：系统框返回时只读记忆，确认后由 `rememberImportDialogSelectedDirectory` 写入。

登记点：`legacy-task-policies.js`、`task-policy-registry.js`；`architecture/boundaries.json` 为 `renderer-dialog-app-settings` 授权 `archiveCenter.selectStorageLocation`（附 policyChanges，sourceCommit `5b810633`）与 `archiveCenter.discardStorageSelection`（追加 policyChanges，sourceCommit `65020bc6`）。固定基线 `tests/fixtures/execution-descriptors/archive-baseline.json` 按其 README 不改，新通道登记在基线测试的“基线后新增”清单。

## 5. 不变项

- 迁移流程、journal、启动恢复、清理与进度事件 `archive-center:storage-migration-progress` 不变。
- 数据管理页的保留期限读取与保存不变。

## 6. Codex 审查

| 轮次 | 发现 | 处置 |
| --- | --- | --- |
| 第 1 轮 | P1 Main 无法确认迁移目标来自本次选择 | 改为 Main 持有原始路径，【保存】只传一次性凭证并核对发起窗口 |
| | P1 永久删除集成夹具仍无参调用迁移 | `tests/fixtures/archive-permanent-delete-migration.js` 两处改为传入各自 targetRoot，`archive-center-permanent-delete.js` 41/41 PASS |
| | P2 从单行文本框读回路径（换行会被去掉） | 同 P1 的凭证方案：地址栏只显示，提交不读它 |
| | P2 选后取消也写入目录记忆 | 选择阶段只读记忆，迁移成功后才写 |
| | P3 按显示文本判断“与现存地址相同” | 由 Main 返回 `sameAsCurrent` |
| 第 2 轮 | P1 凭证只绑定路径，保存前目录可能被换掉 | 选择时记下 realpath 与 dev/ino，保存前核对，不符返回 `ARCHIVE_STORAGE_SELECTION_CHANGED` 并作废凭证 |
| | P2 【取消】后 Main 中的凭证仍有效 | 新增 `discard-storage-selection`，关闭弹窗时撤销 |
| | P2 保存失败后仍把旧位置当现存地址 | 失败后向 Main 重读生效位置，区分“未切换可重试”与“已切换需重启收尾” |
| | P2 迁移记录未收口时仍先弹选目录框 | 选目录前先查未收口记录，直接返回 `ARCHIVE_STORAGE_MIGRATION_PENDING` |
| | P2 迁移中刷新后重开弹窗仍可关闭 | 关闭条件同时看本窗口保存中与 Main 迁移状态；清理待重试可关闭 |
| | P2 地址栏显示和复制的路径会丢换行 | 地址栏改为只读文本块，`textContent` 原样显示 |
| | P3 用源码正则断言【保存】可用条件 | 删除该断言，改由 renderer-lifecycle 用例按交互验证 |
| 第 3 轮 | P1 保存时核对过的身份没带进迁移，等待期间仍可能被换目录 | 身份传入迁移，首次写目标前复核；单测在等待在途操作期间替换目录，确认不写 journal、不写目标、不切换 |
| | P2 dev/ino 不可用时两次缺失被当作相同 | 任一分量无效即不签发凭证，复核也视为不符 |
| | P2 规范化去掉文件夹名末尾空白会改指另一个目录 | 选择时发现首尾空白即明确拒绝 |
| | P2 选目录未返回时关闭弹窗，迟到的凭证未撤销 | 丢弃迟到回包时按其凭证撤销 |
| | P2 迁移刚开始时快照仍是 idle/done，重开弹窗可关闭 | 迁移开始到结束，快照都报告进行中 |
| | P2 旁观迁移结束后仍显示旧的现存地址 | 收到切换或终态事件时按 Main 重读 |
| | P2 长路径把底部按钮挤出卡片 | 正文可收缩并纵向滚动；交互用例检查按钮可见区域（去掉样式时该用例失败） |
| | P3 UI 契约里仍有检查实现写法的正则 | 删除 canClose/onDispose/撤销调用的正则，由交互用例覆盖 |

第 3 轮为约定的最后一轮，修复后未再送审。

## 7. 验证（2026-12-09）

| 检查 | 结果 |
| --- | --- |
| `npm run lint` | PASS |
| `npm run check:architecture` | PASS |
| `npm run smoke` | PASS |
| `npm run test:unit` | 第 1 轮审查修复后 10478/10482，0 失败（4 skipped 为既有）。第 2 轮修复后 10474/10484：6 个失败都在 `archive-delete-dialog-lifecycle.test.js`（截取源码运行，缺新函数的桩）；补桩后该文件 19/19 PASS。第 3 轮修复后 10482/10486，0 失败 |
| `node scripts/check-background-execution-manifest.js` | PASS（`--write` 同步 E13-G 摘要） |
| `node scripts/integration/archive-center-permanent-delete.js` | 41/41 PASS |
| `node scripts/test-renderer-lifecycle.js app-settings` | 41/41 PASS（第 3 轮再增 2 例：迟到的选择回包被撤销；长路径时按钮仍可见。另在“Main 迁移中重开”用例补断言结束后刷新现存地址）。此前 39/39（共新增 7 例：取消不写、选择后保存与关闭；保存中不可关闭、失败留在弹窗；取消撤销凭证；同一位置不可保存；含换行路径原样显示；Main 迁移中重开不可关闭；失败但已切换时刷新现存地址） |
| 界面预览 `archive-center-browser`、`archive-center-settings`（输出到临时目录，未覆盖 `docs/previews`） | 目视：【变更地址】在“文件总大小”左侧；弹窗两行地址栏、【变更】在行末、【取消】【保存】在右下 |

未执行：
- 完整 `npm run test:integration` / `release-check`：留到合入 release 时执行。`renderer-lifecycle` 用例数 +9，届时会回写 `rules/integration-test-policy.md`「七」。
- 深色模式截图与 Windows 原生选文件夹框：未人工检查。
- `scripts/verify-app-settings-layout.js`：不在 `release-check` 内，已登记为 backlog B28（自 v3.2.12 起无法运行），本次只在 B28 补充说明，不扩修。

## 8. 发版时同步

CHANGELOG、`docs/VERSION_FEATURE_HISTORY.md`、`docs/USER_GUIDE.md`（§存档中心关于 ⚙ 与存档设置页的描述）、`release-notes.json`。
