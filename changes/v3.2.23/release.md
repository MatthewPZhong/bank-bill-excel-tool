# v3.2.23 发布记录

本版只补发 v3.2.22：v3.2.22 的标签推送没有触发发布流程，没有发出安装包（经过见 [v3.2.22 记录](../v3.2.22/release.md)「合并、标签与发布」）。本版代码与 v3.2.22 相同，只改版本号与发布文档。

## 本轮信息

| 项目 | 事实 |
| --- | --- |
| 目标版本 | 3.2.23 |
| 操作范围 | 2026-11-25 用户在「发 v3.2.23 补丁 / 再等等」中选择「发 v3.2.23 补丁」：从 v3.2.22 的合并提交建 `release/v3.2.23`，只升版本号并同步发布文档，经 PR（merge commit）合入 main，打 `v3.2.23` 标签，审批 `production-release` 并核验产物 |
| 基线 | `ba4e8fb9598f16f98636b09b9aa11dd28852821a`（PR #260 合并提交，`v3.2.22` 标签指向此提交，未发布）；上一正式发布为 `v3.2.21` → `0e996340` |
| release 分支 | `release/v3.2.23`（工作树 `.claude/worktrees/release-v3.2.23`），从基线新建 |
| 远端 main | 建分支时 `origin/main` = `ba4e8fb9` |

## 纳入范围（清单 B5）

| 内容 | 来源 | 说明 |
| --- | --- | --- |
| v3.2.22 全部内容 | `ba4e8fb9` | 见 [v3.2.22 记录](../v3.2.22/release.md)「纳入范围」，本版不改代码 |
| 升版与发布文档 | 本分支 | `package.json` / `package-lock.json` 升为 3.2.23（只改版本行）；`CHANGELOG.md`、`docs/VERSION_FEATURE_HISTORY.md`、`docs/USER_GUIDE.md`、`release-notes.json` 新增 3.2.23 说明；补全 v3.2.22 记录的 CI、合并、标签与结论 |

## 遗留项处置（清单 B4）

- **改目标**：B147 由「v3.2.22 发布后」改为「v3.2.23 发布后」（平盘单遍导入随本版首次发布）。
- **顺延到 v3.2.24（暂定）**：B47、B48、B52、B53、B54、B55、B56、B70、B75、B77、B79、B86、B92、B105、B120。本版只补发 v3.2.22，没有纳入修复，已在原条目注明。
- 其余未实施条目的目标版本不受本版影响。

## 升级说明

- `release-notes.json` 新增 3.2.23 一条要点。升级弹窗显示「上次版本之后到当前版本」的全部条目，从 3.2.21 升级时会同时显示 3.2.22 与 3.2.23 的要点。

## 待人工复核

- 与 v3.2.22 相同：资金红线人工复核已由用户 2026-11-24 确认通过，`production-release` 审批已获授权（v3.2.22 记录「待人工复核」）；用户 2026-11-25 选择的补发方案包含按原流程审批与核验产物。
- B147 在本版发布后进行；其余发布后复核项见 v3.2.22 记录。

## 验证（清单 C4）

- **本地门禁**：`npm run release-check` 在候选 `8689a0b7` 上 PASS（2026-11-25 23:07–23:15 PST，运行前后 HEAD 一致）：lint；架构检查 668/668 文件；smoke（含 `render-status-box` 23/23）；单测 9784 项（9780 通过、4 跳过、0 失败）；集成 93 个脚本全部通过，无回写。之后的提交只改本记录，不含代码。
- **远端 CI**：PR #261 head `7f43a7c8`（run 45774066728）11 项全部通过，Codex 云端审查无意见。

## 合并、标签与发布（清单 E–F）

| 项目 | 结果 |
| --- | --- |
| 合并 | PR #261 以 merge commit 合并（2026-11-28 19:13 PST），`M` = `7f45481e6b3fc573e01ef96201e36a9cf7a08590`，父提交 `ba4e8fb9`、`7f43a7c8`，tree 与 `7f43a7c8` 相同；合并前核对远端 main 仍为 `ba4e8fb9`、GitHub 状态正常 |
| main CI | `7f45481e`（run 46219372939）通过，11 项 |
| 推迟推送标签 | main CI 结束时 GitHub 又出现 Actions 故障（「Incident with Actions」，19:22–19:48 PST，任务可能延迟或失败）。为避免像 v3.2.22 那样丢失发布事件，等故障解决、Actions / Webhooks / Git 操作都恢复正常后才推送 |
| 正式标签 | 附注标签 `v3.2.23`（对象 `8a3f3d4b28dc55d40564c4d38bc033f85a03615f`）→ `7f45481e`，2026-11-28 19:50 PST 推送；推送前核对远端 main 仍为 `M`、本地与远端均无该标签，只推该标签 |
| 发布流程 | run 46222121684，推送后 1 秒触发；`production-release` 由用户授权经 `gh` 审批；21 个步骤全部成功（19:50–20:42 PST）。Windows 上 `release-check`：架构检查 668/668；单测 9784 项（9776 通过、8 跳过、0 失败）；集成 93 个脚本全部通过，其中 `renderer-lifecycle` 528/528 用时 137.6 秒 |
| Release | [v3.2.23](https://github.com/MatthewPZhong/bank-bill-excel-tool/releases/tag/v3.2.23)，2026-11-28 20:41 PST 发布，非 draft、非 prerelease，为 Latest |
| 产物 | `bank-bill-excel-tool-setup-3.2.23.exe`（106905594 字节）、`bank-bill-excel-tool-setup-3.2.23.exe.blockmap`（111457）、`bank-bill-excel-tool-portable-3.2.23.exe`（106408730）、`latest.yml`（372） |
| `latest.yml` | `version: 3.2.23`，`path` 与 `files[0].url` 均为安装包，`size` 与安装包附件一致；本机下载安装包重算 SHA512（base64）与 `latest.yml` 一致，sha256 与 GitHub 附件摘要一致 |
| 未做 | Windows 实机安装、升级与业务抽查未做（B105、B120）；平盘单遍导入发布后验收未做（B147） |

- `CHANGELOG.md` 与 `release-notes.json` 中 3.2.23 的日期写的是备版日 2026-11-25，实际发布为 2026-11-28（PST）；为不再追加提交、重跑 CI，未改日期。

## 结论

v3.2.23 已发布并完成自动核验，v3.2.22 的全部功能随本版首次发出安装包。Windows 实机验收待补（B105、B120），平盘单遍导入发布后验收待补（B147）。`release/v3.2.22`、`release/v3.2.23` 与 8 个模块分支（`fix/backlog-low-risk-batch`、`feat/feature-value-settings`、`feat/fund-recon-gateway-account-mapping`、`feat/position-single-pass-import`、`fix/toolbox-publication-freshness`、`fix/statement-multi-template-rollback`、`feat/cross-sheet-backfill`、`feat/balance-eod-file-import`）的末端已被 `v3.2.23` 标签包含，按 `AGENTS.md`「约定与分支」可在授权后删除。`fix/statement-xlsx-io-boundary` 只有合入 v3.2.22 的 `4bfe28a0` 被包含；该分支此后另有 3 个提交（`d8e90de7`、`05a555c5`、`51169562`，2026-11-25 第十九至二十一轮审查修复）未进入本版，保留，去向待该分支下次合入时确定。
