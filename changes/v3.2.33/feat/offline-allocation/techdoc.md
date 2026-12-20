# 线下调拨单制作 TechDoc

口径以同目录 [spec.md](spec.md) 为准，本文只写实现。基线：正式标签 `v3.2.32`（`336c0e8f`）。

## 1. 总体做法

独立模块，不在网银账单代码里加分支：网银的 `buildMappedRows` 与映射弹窗和余额、大账号、拆分合并绑得很深。只复用其中的纯函数与子弹窗。

| 层 | 文件 | 职责 |
|---|---|---|
| 定义 | `src/backend/offline-allocation/definitions.js` | 20 列、列分类、固定选项、取值方式、模板文件标识 |
| 取值 | `src/backend/offline-allocation/values.js` | 日期、金额规整（十进制文本，不经浮点运算） |
| 设置校验 | `src/backend/offline-allocation/mappings.js` | 映射、特征值、过滤规则、账户映射的规整与校验；保存、导入模板文件、生成前共用 |
| 生成 | `src/backend/offline-allocation/row-builder.js` | 一份账单 → 调拨单行、阻断问题、提示；不落库不写文件 |
| 仓储 | `src/backend/database/offline-allocation-repository.js` | 六张表与修订号 |
| 服务 | `src/main-process/offline-allocation/service.js` | 模板、导入预检与提交、导出、数据管理、原始账单文件 |
| 写出 | `src/main-process/offline-allocation/workbook-writer.js` | 按模板列宽写 xlsx，写后读回核对 |
| 界面 | `src/renderer-offline-allocation.js`、`src/renderer/dialogs/offline-allocation.js`、`src/styles-offline-allocation.css` | 主面板与数据管理；模板、命名、映射、账户映射弹窗；样式 |

## 2. 存储

主 SQLite，`ensureOfflineAllocationSupport` 幂等建表：

| 表 | 内容 |
|---|---|
| `offline_allocation_state` | 单行，`revision`。模板、映射、数据的每次写入都加 1；写入方带着读取时的修订号，不一致报 `state-changed` |
| `offline_allocation_templates` | 名称（不分大小写唯一）、表头、表头标识（唯一）、特征值、过滤规则、日期格式 |
| `offline_allocation_mappings` | 每个模板每个字段一行：取值方式、来源（JSON）、固定值 |
| `offline_allocation_account_mappings` | 每个模板的「网银账单账户号 → 中台账户号」 |
| `offline_allocation_source_files` | 原始账单元数据：文件名、SHA-256（唯一）、大小、模板名快照、导入时间、行数、批次 |
| `offline_allocation_rows` | 20 列文本、来源文件、来源行号、批次内序号、行内容键 |

账单正文在 `{userData}/offline-allocation/source-files/<sha256>.<扩展名>`，导入中的文件在同级 `staging/`。删除模板不影响已生成的数据（来源文件只记模板名快照）。

对账批量数据不进主库的规则不受影响：这里存的是用户要长期查看的调拨单成品（每周几十到几千行），性质同 Amazon Inbounds 单据。

## 3. 导入

1. 每个文件限大小读入，写到 `staging/`，后续解析与入库用的都是这一份，读取期间原文件变化不影响结果。
2. 按表头识别模板（`matchFileToTemplate`，与网银同一函数）。识别不到、命中多个、同一次选了两份相同内容：整批失败，逐个列出。
3. 逐行取值；有阻断问题整批失败，列出文件、行号、列名、原因（明细有上限，总数照实写）。
4. 与库里比对：相同 SHA-256 → 需要确认替换；相同行内容键（20 列完全一致，含同批文件之间）→ 只提示。
5. 返回 `importToken`。没有要替换的由界面直接提交，有则先弹确认。
6. 提交：核对修订号 → 暂存文件改名入 `source-files/` → 一个事务写库（先删被替换文件的行）→ 清理无引用文件。取消、过期（30 分钟）、首次使用时清理暂存。

只读第一个工作表；工作簿有多个工作表时再读一次其余各表，有内容的列进提示（`source-preview.js` `listUnreadSheets`）。日期按列记录「只能按相反先后读」与「两种都读得通」的行，两者同时出现才提示（`values.js` `dateOrderOf`）。

模板表头不能与已有模板完全相同（首尾空列不计），否则导入时分不开。

## 4. 导出

金额写数值，其余写文本；写前核对数值能被 Excel 原样保存，写后读回逐格核对，不一致就报错、不留文件。先写临时文件再改名。

## 5. 界面与共用子弹窗

`configuration.js` 的规则设置、日期格式、特征值管理、逻辑取值四个子弹窗加入工厂导出；特征值保存改为可传入的函数，默认仍走网银接口，网银行为不变。

弹窗工厂由 `renderer.js` 组装后以 `createDialogs(kit)` 交给控制器；`configuration.js` 的函数逐个放进 `ui` 注入，不打包成一个对象——打包后 `scripts/architecture/renderer-contracts.js` 解析入参时会无限递归，也核对不了用了哪些函数。两个边界登记在 `architecture/boundaries.json`：`renderer-offline-allocation`、`renderer-dialog-offline-allocation`。

选文件记住的位置：模板与账单共用 `offline-allocation`，模板文件（JSON）用 `offline-allocation-template-file`。币种映射表缺失时导入直接报「未找到币种映射表」，不按「文件为空」提示。

数据管理沿用 Amazon Inbounds 单的结构；滚动续载先核对页面仍是当前这一版，避免切换分栏后旧页面继续加载。

## 6. 验证

- 单测：`tests/unit/backend/offline-allocation/`、`tests/unit/main-process/offline-allocation/`、仓储与迁移。
- 集成：`scripts/integration/offline-allocation-pipeline.js`。
- 界面：renderer lifecycle、面板对齐、临时数据目录实测截图。
- `npm run release-check`。
