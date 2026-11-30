# v3.2.24 发布记录

## 本轮信息

| 项目 | 事实 |
| --- | --- |
| 目标版本 | 3.2.24 |
| 操作范围 | 2026-11-29 用户要求：新开 release 分支，纳入功能分支（有包含关系的只纳入母分支）；Codex 审查本地 release 到无 P1 后开始发版流程（升版、文档、推送、PR、merge commit 合并、附注标签、发布核验）。合并与打标签前先请用户确认资金红线人工复核项。第 7 轮审查期间用户追加：`feat/billflow-automation` 也纳入本轮、随本版发布。第 7 轮修复后用户决定直接发版，不跑第 8 轮 |
| 基线 | 正式标签 `v3.2.23` → `7f45481e`（= 建分支时的 `origin/main`） |
| release 分支 | `release/v3.2.24`（工作树 `.claude/worktrees/release-v3.2.24`），从基线新建 |
| 远端 main | 建分支时与发版前复核（清单 B6）均为 `7f45481e`，已在 release 历史中；推送后复核见「合并、标签与发布」 |

## 纳入范围（清单 B5）

| 内容 | 源分支 | 选定 SHA | 处置 | 合并提交 |
| --- | --- | --- | --- | --- |
| 余额管理迁入设置、余额账单模板、网银账单「余额校验」模式 | `feat/balance-check` | `f1b9d000` | 纳入 | `dab7f5c5`（`--no-ff`） |
| 链接表落库列转义拒绝、表头按读取口径复核等（第十九至二十一轮审查修复） | `fix/statement-xlsx-io-boundary` | `51169562` | 纳入 | `34160c05`（`--no-ff`） |
| Billflow 自动化对接（设置 → AI设置）、余额管理【导入余额】 | `feat/billflow-automation` | `c10ef836` | 纳入：该分支包含 `feat/balance-check`，起初按「有包含关系的分支仅包入母分支」不纳入；第 7 轮审查期间用户 2026-11-29 决定也纳入、随本版发布（其提交、注释与 spec 目录仍标为 v3.2.25） | `78b7775e`（取到 `ed136bc8`）、`6389a190`（补合该分支第 3、4 轮审查修复共 6 个提交），均 `--no-ff` |
| v3.2.23 发布记录补记 | `docs/v3.2.23-release-record`（PR #262） | — | 不纳入本轮 | — |

合入处理：

- `fix/statement-xlsx-io-boundary` 基于较旧的提交，合入时 `src/backend/file-service/readers.js` 的 `readRowsWithMetadata` 有冲突，把 `maxRows` 选项并入 release 侧的参数列表并透传给 `readWorkbookRows`。合入后 `7a6e3c38` 补登架构策略历史，`10b18cd0` 调整网关集成用例。
- `feat/billflow-automation` 第一次合入（`78b7775e`）：`balance-seed-store.js` 批量补入增加 `exactCurrency` 选项，无交易结转按币种原文查重（`usd` 与 `USD` 是两个账户，保留该分支原行为），余额校验仍按大写查重并沿用已有写法；`architecture/boundaries.json` 三方合并，之后按头提交补登 3 条策略历史（`b9f57a2a`，B193 关闭）；backlog 中该分支的 B174–B183 顺延为 B189–B198，spec 同步改号。合入后 `release-check` 通过，集成清单回写 `47b73ff2`。
- 第二次合入（`6389a190`）：该分支新登记的 B184、B185 顺延为 B199、B200，spec 同步改号；只有 `knowledge/backlog.md` 冲突。

## Codex 审查（本地 release，相对 `origin/main`）

| 轮次 | P1 | P2 | P3 | 修复提交 | 改动 |
| --- | --- | --- | --- | --- | --- |
| 1 | 12 | 4 | 0 | `5eed3953` | 22 个文件 +632/−61 |
| 2 | 7 | 5 | 1 | `2013f3c8` | 26 个文件 +458/−68 |
| 3 | 14 | 7 | 0 | `5b1aa298` | 15 个文件 +482/−37 |
| 4 | 7 | 10 | 0 | `6e00168f` | 13 个文件 +258/−99 |
| 5 | 4 | 6 | 1 | `3b416ebc` | 13 个文件 +318/−30 |
| 6 | 3 | 5 | 1 | `7342dc06` | 13 个文件 +256/−43 |
| 7 | 3 | 9 | 1 | `6e501e3c` | 14 个文件 +325/−87（13 项全修） |

- 第 3 轮 P1 不收敛后，用户 2026-11-29 选择「收窄格式并放宽标准」：余额校验只收 xlsx 与带 UTF-8 BOM 的 csv（其他格式提示另存为 xlsx，B173 关闭）；之后 P1 只给普通文件或正常操作能触发的缺陷，需刻意构造的最高 P2 并登记 backlog。
- 第 3 轮曾让制作网银账单不区分币种大小写取余额，第 4 轮查出由此引出的 6 个 P1（同日覆盖、附加值漏扣、月末取错日等），已撤回；改为余额校验补入时沿用账号已有的币种写法（B184 为剩余边界）。
- 第 5 轮后按约定向用户汇报，用户选择「修完跑第 6 轮」；其中附加值删除后按当前配置扣回（B185）属数据契约变更，本版不改，记为已知边界。第 6 轮修复后用户选择「跑第 7 轮」。
- 第 7 轮的 3 个 P1：离岸人民币按相近名称匹配成 CNY；后一段表头改了列名或是错误值时读错余额列。改为余额账单的币种只认代码与精确名称；命中的表头之后含两个以上模板列名、又与模板表头不同的行整份拒绝。
- 第 7 轮修复后用户 2026-11-29 决定直接发版，未跑第 8 轮。`feat/billflow-automation` 在其分支上另做了 4 轮审查，其中未修的 Finding 登记为 B195、B197、B199、B200（共 14 个 P1），用户决定不阻塞本版。
- 只能手改 XLSX 内部 XML 触发的问题（如工作表 `dimension` 声明范围从第二段表头开始）按用户先例不修、不登记。
- 本轮新登记 B174–B188；`feat/billflow-automation` 带入 B189–B200。本轮关闭 B173、B186、B193、B198。

## 用户决定（2026-11-29）

- 余额校验收窄输入格式并放宽评级标准（见上）。
- `feat/billflow-automation` 纳入本轮并随 v3.2.24 发布；对接说明 `docs/BILLFLOW_INTEGRATION.md` 的版本改为 v3.2.24（`4e84561d`）。
- B192（Billflow 资金口径人工复核）、B194（【导入余额】真实文件验收）改到发布后做（`14d5da7b`）。
- spec §8 第 10、14–26 条按现有口径确认（`be7412d9`、`2d08b519`），spec 不再有待确认项。
- Billflow 已登记的 P1 不阻塞本版（`64dab890`）。
- 不跑第 8 轮，直接发版。

## 遗留项处置（清单 B4）

- **顺延到 v3.2.25**：B47、B48、B52、B53、B54、B55、B56、B70、B75、B77、B79、B86、B92、B105、B120（本轮未纳入修复）。
- **发布后进行**：B190（Billflow Windows 实机验证与联调，由「v3.2.25 发布验收」改）、B192、B194（用户决定）；B169（Windows 实机与缩放验收，本机为 macOS）用户 2026-11-29 合并前确认改为发布后在 Windows 安装包上进行。
- **B189**（Billflow 对接契约未决问题）：目标改为「Billflow 联调前」。
- **B170**（真实余额账单人工复核，资金口径）：用户 2026-11-29 合并前确认通过，关闭。
- **B147**：目标仍为 v3.2.23 发布后，不受本版影响。

## 待人工复核（资金红线）

- B170：用一家真实渠道的余额账单（脱敏）走一遍导入、开始运行、导出结果，并用下一日明细生成核对余额。
- 第 1 轮 #1 行为变更：「导入文件」里同时作为入金表落库的 ADM/BOC/JPM-US 银行单，入金表内容被拒时该文件整份不并入对账。
- 链接表落库列含 Excel 文本转义时整批拒绝。
- B185：余额附加值删除或改小后，余额校验与制作网银账单仍按当前附加值扣回历史余额（本版不改）。
- Billflow 自动化（默认不启用）与【导入余额】的资金口径：B192、B194，发布后进行。

用户 2026-11-29 在 PR #263 合并前确认以上资金红线人工复核通过（B170 关闭），并授权批准 `production-release` 环境审批。

## 验证（清单 C4）

- **本地门禁**：
  - 第二次合入 billflow 后（`6389a190`）`npm run release-check` 通过：lint、架构检查 682/682、smoke 通过；单测 10062（失败 0、跳过 4）；集成 96 个脚本全部通过，其中 `billflow-automation` 95/95、`renderer-lifecycle` 568/568；集成清单未回写。
  - 最终候选 `eff237f2`（升版与发布文档提交后）`npm run release-check` 通过：lint、架构检查 682/682、smoke 通过；单测 10062（失败 0、跳过 4）；集成 96 个脚本全部通过，其中 `billflow-automation` 95/95、`renderer-lifecycle` 568/568；集成清单未回写。
- **本机 Windows 打包**（`64dab890`，版本号尚为 3.2.23）：`npm run dist:win` 产出安装版与免安装版，`check-dist-size` 通过（asar 68.42MB，上限 70MB）；未在 Windows 上安装验证。
- **远端 CI**：PR #263 在 `e6bc9830` 上的首次运行，Windows 单测第 2 片失败 3 个用例，另两片汇总检查随之失败：① 附加值文件所在文件夹的位置是普通文件时，Windows 读取报 `ENOENT`（不是 `ENOTDIR`），被当成没有附加值——代码改为向上核对，第一个存在的上级不是文件夹时按 `ENOTDIR` 报错，并补模拟 Windows 报错方式的用例；② 两个在补入改写期间用 `rename` 替换余额文件的用例：Windows 不允许替换已打开的文件（`EPERM`），别的程序也做不到，改为只在 POSIX 上运行。修复后的本地门禁与 CI 结果见「合并、标签与发布」。

## 合并、标签与发布（清单 E–F）

| 项目 | 结果 |
| --- | --- |
| 修复后本地门禁 | `da5802ce` 上 `npm run release-check` 第一次有 1 个单测失败：`toolbox-row-split.test.js` 报 `EXECUTION_SYSTEM_MEMORY_PRESSURE`（本机内存不足）。空闲内存恢复到 61% 后单独重跑 20/20 通过，完整重跑通过：lint、架构检查 682/682、smoke 通过；单测 10063（10059 通过、4 跳过、0 失败）；集成 96 个脚本全部通过，其中 `billflow-automation` 95/95、`renderer-lifecycle` 568/568；集成清单未回写 |
| PR CI | `da5802ce`（run 46351990380，2026-11-29 20:14–20:31 PST）通过，11 项（静态、单测 6 片、集成 2 片、`smoke-test`、`build`） |
| 评审对话 | CI 通过后 PR 仍为 `BLOCKED`：`main` 要求评审对话全部解决，Codex 自动审查在 `e6bc9830` 上留有 1 条 P2（[讨论](https://github.com/MatthewPZhong/bank-bill-excel-tool/pull/263#discussion_r4734789171)：Billflow A 类任务交付核对按币种原文比较）。对照代码核实机制成立；只会误拦、不会交付错误余额，Billflow 默认不启用、尚未联调。按用户 2026-11-29 的口径（P2 登记 backlog；Billflow 的问题不阻塞本版）登记为 B201，不改已通过 CI 的合并候选；对话标为已解决（未回复评论）后 PR 变为 `CLEAN` |
| 合并 | PR #263 以 merge commit 合并（2026-11-29 20:34 PST），`M` = `b56847243eb2931da6ea0da3bba2ffd85dc71b1b`，父提交 `7f45481e`、`da5802ce`；合并时指定 PR 头为 `da5802ce`，合并前核对远端 main 仍为 `7f45481e`；合并后 `origin/main` = `M`，`M` 中版本号为 3.2.24 |
| main CI | `b5684724`（main push，run 46354067673，2026-11-29 20:34–20:51 PST）通过，11 项 |
| 正式标签 | 附注标签 `v3.2.24`（对象 `9fed531a2cf030ed73ad652f0d583982b1a3b542`）→ `b5684724`，2026-11-29 21:39 PST 推送；推送前核对远端 main 仍为 `M`、本地与远端均无该标签、GitHub 状态全部正常，只推该标签；推送后远端标签解引用为 `M` |
| 发布流程 | run 46361109136，推送后 2 秒触发；`production-release` 由用户授权经 `gh` 审批（21:40 PST）；21 个步骤全部成功（21:40–22:34 PST）。Windows 上 `release-check`：lint、架构检查 682/682、smoke 通过；单测 10063 项（10053 通过、10 跳过、0 失败）；集成 96 个脚本全部通过，其中 `billflow-automation` 95/95、`renderer-lifecycle` 568/568 用时 143.9 秒 |
| Release | [v3.2.24](https://github.com/MatthewPZhong/bank-bill-excel-tool/releases/tag/v3.2.24)，2026-11-29 22:34 PST 发布，非 draft、非 prerelease，为 Latest |
| 产物 | `bank-bill-excel-tool-setup-3.2.24.exe`（107021570 字节）、`bank-bill-excel-tool-setup-3.2.24.exe.blockmap`（111869）、`bank-bill-excel-tool-portable-3.2.24.exe`（106524692）、`latest.yml`（372） |
| `latest.yml` | `version: 3.2.24`，`path` 与 `files[0].url` 均为安装包，`size` 与安装包附件一致；本机下载安装包重算 SHA512（base64）与 `latest.yml` 一致，sha256 与 GitHub 附件摘要一致（`83d740d6…e512dd`） |
| 未做 | Windows 实机安装、升级、缩放与业务抽查未做（B169；顺延的 B105、B120）；Billflow 的 Windows 实机验证与联调（B190）、资金口径人工复核（B192）、【导入余额】真实文件验收（B194）在发布后进行 |

## 结论

v3.2.24 已发布并完成自动核验：余额校验模式、余额账单模板、余额管理迁入设置、Billflow 自动化对接（默认不启用）、余额管理【导入余额】、链接表落库列转义拒绝随本版发出。发布后待补 B169、B190、B192、B194；合并前新登记 B201（Billflow 交付核对的币种大小写，目标「Billflow 联调前」）。

`release/v3.2.24` 与本轮纳入的 `feat/balance-check`、`fix/statement-xlsx-io-boundary`、`feat/billflow-automation` 的本地末端，以及 `release/v3.2.24`、`feat/balance-check` 的远端末端，均已被 `v3.2.24` 标签包含（后两个模块分支没有远端分支；`fix/statement-xlsx-io-boundary` 在 v3.2.23 未包含的 3 个提交随本版发出），按 `AGENTS.md`「约定与分支」可在授权后删除。`docs/v3.2.23-release-record`（PR #262，只改 `changes/v3.2.23/release.md`）尚未合并，不受本版影响。
