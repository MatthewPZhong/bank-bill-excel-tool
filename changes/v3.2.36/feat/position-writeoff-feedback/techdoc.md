# 平盘订单销账处理：测试反馈四项 技术方案

- 目标版本：v3.2.36（暂定）
- 适用分支：`feat/position-writeoff-feedback`
- 依据：同目录 `spec.md`

## 1. 文字居中

原因：Windows 的全局字体是 `Courier New`（英文）+ `Noto Sans SC`（中文），两者的上下边距不同。只按前者排行高的控件（下拉框、勾选框旁）文字偏上，按两者合并排的（底栏按钮、文本框）偏下。截图按像素量：偏上 1.25～1.84 px，偏下 0.75～0.77 px；macOS 没有这个问题。

做法：`src/fonts.css` 末尾加一组同样的字形、用 `ascent-override` / `descent-override` / `line-gap-override` 统一边距的字体（`Courier New Centered`、`Noto Sans SC Centered`），`src/styles-position-recon.css` 只在 `body[data-platform="win32"]` 下给本模块的弹窗与主面板用。修正后都在 −0.34～+0.5 px。不必逐个控件加偏移。

特征值表里单独一格的「纯数字」勾选框原来随文字基线下移约 1.7 px，改为按整格居中。

检查：`layout-driver.cjs` 的 `inkOffsets` 把控件文字换成同一个字，截图后按画出来的像素量它与控件中线的差。几何位置（`getBoundingClientRect`）量不出这个问题。

## 2. 原始文件的存放

- 文件：`{userData}/run-data/position-recon/originals/<sha256>.xlsx`，按内容命名。
- 归属：主库新表 `position_recon_original_refs`（`ensurePositionReconSupport`，纯新增、幂等）：

| 列 | 说明 |
| --- | --- |
| `owner` / `owner_id` | `input` + 导入时间；`run`、`batch` + 各自的数据文件路径 |
| `kind` / `ordinal` | 四类输入表或 `adjustment`；一次导入多个文件时的先后 |
| `file_name`、`sha256`、`size_bytes`、`row_count`、`imported_at` | 原文件名、摘要、大小、行数、导入时间 |

`owner_id` 用的是归属者自己的唯一标识，所以引用是否有效可以直接连表判断（`LIVE_REF`）：退回旧版本换过输入表后，旧引用对不上新的导入时间，再升级时按失效清掉，不会把旧文件当成当前输入的。

写入顺序：

1. 后台线程读完一个文件后，把它复制到 `staging/<uuid>/originals/`，边写边算摘要，与读取前的摘要比对。原来就要重读一遍来确认“导入期间文件没被改动”，复制与它是同一遍读取，不多读。
2. 服务把它改名到 `originals/`，再在主库事务里切换输入表 / 运行结果并登记归属。
3. 每次写操作之后（不论成败）删掉没有归属的原始文件（`sweepOriginals`）；读不出登记时不删。

确认时，当前输入与运行结果的归属复制一份到批次名下。启动时清失效归属、已丢失文件的归属与没有归属的文件；不是本模块命名的文件保留并记日志。

设置键 `position_recon_keep_original_v1`：没存过或不是 `false` 都按勾选算；不进输入指纹。

## 3. 删除

`service.deleteData({ target, … })`，走 `exclusive`（与导入、运行等互斥）：

| target | 标识 | 主库 |
| --- | --- | --- |
| `batch` | `batchId`（自增、不重复使用） | 删批次行与它的归属；`position_recon_versions` 不动，批次号不回退 |
| `run` | `revision`（结果文件名） | 删运行结果行与它的归属 |
| `input` | `kind` + `importedAt` | 删输入表行与它的归属，同一事务作废运行结果 |

先提交主库事务，再删文件；没删掉的由启动清理处理。日志记批次号、确认时间与销账行数，不记单号与金额。

## 4. 确认状态

`result-tables.js` 生成匹配表时，`confirm_status` 整列取 `confirmed ? 已确认 : 未确认`。对照实现 `tests/helpers/position-recon-reference-pairing.js` 同步改。

## 5. 接口

| channel（前缀 `positionRecon:`） | preload | 登记 |
| --- | --- | --- |
| `import-options:save` | `saveImportOptions` | support-action · position-recon-data |
| `data:delete` | `deleteData` | support-action · position-recon-data |
| `originals:list` | `listOriginals` | exclude · read-only-query |
| `originals:export` | `exportOriginal` | support-action · user-document-export |

`architecture/boundaries.json` 的 `renderer-position.allowedApiFields.api` 增加这四项，并以基线 `v3.2.35` 补登策略历史。

`publish`（临时文件 → 核对目标身份 → 改名）从 `export-task.js` 原样移到 `publish.js`，导出结果与导出原始文件共用。

## 6. 兼容

- 新表与新目录对旧版本不可见：退回 v3.2.35 可照常使用，原始文件留在磁盘上，再升级时按归属清理。
- 升级前确认的批次「结果确认状态」不变；需要统一时可删除后重新运行确认。

## 7. 验证

| 范围 | 用例 |
| --- | --- |
| 存储、归属、存不下来、启动清理、三类删除 | `tests/unit/main-process/position-recon-originals.test.js` |
| 确认状态 | `position-recon-service.test.js`、`position-recon-scale.test.js`（与对照实现逐行比） |
| 真实主库与 xlsx：导入 → 确认 → 换表 → 导出原文件 → 重启 → 删除 | `scripts/integration/position-recon-pipeline.js` |
| 居中、勾选框、原始文件栏目、删除确认 | `scripts/renderer-lifecycle/fixtures/position-recon.js` |
