# v3.2.25 发布记录

## 本轮信息

| 项目 | 事实 |
| --- | --- |
| 目标版本 | 3.2.25 |
| 操作范围 | 2026-12-01 用户要求：建 `release/v3.2.25`（基线 `v3.2.24` 标签）并合入两个分支；推送并开 draft PR；处置遗留项、升版与发布文档；`release-check` 通过后推送。B202、B205 复核通过后转为可合并。合并 PR、打标签、对外发布尚未授权 |
| 基线 | 正式标签 `v3.2.24` → `b5684724` |
| release 分支 | `release/v3.2.25`（工作树 `.claude/worktrees/release-v3.2.25`），从基线新建 |
| 远端 main | 建分支时为 `772a2644`（标签之后的 v3.2.24 发布记录与 B201，只改文档），已合入 release（`9e65d095`） |
| PR | [#265](https://github.com/MatthewPZhong/bank-bill-excel-tool/pull/265)（draft，`release/v3.2.25` → `main`） |

## 纳入范围（清单 B5）

| 内容 | 源分支 | 选定 SHA | 处置 | 合并提交 |
| --- | --- | --- | --- | --- |
| 网银账单按文件名 / Sheet 名识别大账号（「优先识读文件名/sheet名」） | `feat/statement-filename-account-recognition` | `731699f5` | 纳入 | `9ad971e8`（`--no-ff`） |
| 余额文件导入接受 WPS 自动筛选的重复命名空间声明 | `fix/balance-import-wps-autofilter` | `dc3499ee` | 纳入 | `742498d6`（`--no-ff`） |
| v3.2.24 发布记录补记、登记 B201 | `origin/main` | `772a2644` | 纳入（清单 B6） | `9e65d095` |
| v3.2.23 发布记录补记 | `docs/v3.2.23-release-record`（PR #262 → `main`） | — | 不纳入本轮（直接合 `main` 的文档 PR） | — |

两个分支均以 `v3.2.24` 标签为基线。其余本地 / 远端分支在建分支时已全部包含在 `origin/main` 中。

合入处理：

- `knowledge/backlog.md` 冲突：两个分支都登记了 B202。`fix/balance-import-wps-autofilter` 的 B202 顺延为 B205，spec 同步改号（该分支提交说明里的「B202」即 B205）；`feat/statement-filename-account-recognition` 的 B202–B204 不变。
- `src/backend/file-service/readers.js` 两侧改动位置不相交，自动合并。
- 合入 `origin/main` 时 backlog 只是新增条目位置冲突，按编号排为 B205、B203、B202、B201。
- `feat/statement-filename-account-recognition` 另带文档提交 `c8d668ec`（`AGENTS.md` 存储位置表的活动日志路径改为按日分级日志），随分支纳入。

## 审查

- `feat/statement-filename-account-recognition` 在其分支上做了 5 轮外部代码审查（P1 / P2 依次为 4/1、3/2、3/2、4/1、2/5），逐条修复并补回归测试；第 5 轮修复未再审。用户 2026-12-01 决定不收窄、不再复审，按现状收尾（B204 关闭）。见 spec `changes/v3.2.25/feat/statement-filename-account-recognition/spec.md` §5、§7。
- `fix/balance-import-wps-autofilter` 做了对账盲区审查（spec §7）。
- 本轮未对 release 另做审查。

## 遗留项处置（清单 B4）

- **顺延到 v3.2.26**：B47、B48、B52、B53、B54、B55、B56、B70、B75、B77、B79、B86、B92、B105、B120（本轮未纳入修复或验收）。
- **本轮登记、合并前复核**：B202（按名称识别不经确认直接生成，资金口径人工复核，由用户负责）、B205（WPS 余额文件用同事原附件逐行复核），用户 2026-12-01 确认均复核通过（见下）。
- **本轮关闭**：B205。
- **发布后进行**：B202 剩余的上线初期 `info.log` 抽查；B203（Windows 实机验收）。本机为 macOS，用户 2026-12-01 决定由「v3.2.25 发布验收」改为发布后在 Windows 安装包上进行。
- **本轮关闭**：B204（在分支上关闭，见上）。
- **保持原状**：B169、B190、B192、B194（目标「v3.2.24 发布后」）、B147（「v3.2.23 发布后」），目前没有完成证据；B201（Billflow 联调前）。目标为「未定」或按触发条件实施的条目本轮未触发：B161 建议随网银账单读取改动一并处理，本轮只给读取结果加了 `ooxmlWorkbook` 属性并采集表头之前的内容，未改读取范围，不处理；B163 的触发条件是升级读取库，本轮只放宽余额文件结构白名单的一条规则，未升级。

## 版本与文档（清单 C1、C2）

- `package.json` / `package-lock.json` 升为 3.2.25。
- `CHANGELOG.md`、`docs/VERSION_FEATURE_HISTORY.md` 新增 3.2.25 条目；`docs/USER_GUIDE.md` 版本改为 v3.2.25，新增版本说明，余额文件导入补一句 WPS 筛选已支持（第 39 条已随 feat 分支写好）；`release-notes.json` 新增 3.2.25 条目（3 条要点）。

## 验证

- 合并提交 `742498d6`（本地）：`npm run lint`、`npm run check:architecture`（683/683）通过；`npm run test:unit` 10099 项，10095 通过、4 跳过、0 失败；集成 `statement-filename-account-recognition` 21/21、`statement-channel` 322/322、`balance-seed-management-import` 39/39。
- 远端 CI：PR #265 head `9e65d095`，[run 46779454737](https://github.com/MatthewPZhong/bank-bill-excel-tool/actions/runs/46779454737) 全部 11 项通过（build、smoke、static、unit 1–6、integration 1–2）。
- 本地 `npm run release-check`：在 `235d17f1`（升版与发布文档提交）上通过：lint；架构检查 683/683；smoke；单测 10099 项（10095 通过、4 跳过、0 失败）；集成 97 个脚本全部通过。`rules/integration-test-policy.md`「七」回写，用例数变化只有 `balance-seed-management-import.js` 37 → 39（`fix/balance-import-wps-autofilter` 新增），其余为耗时与时间戳。之后的提交只改 B203 的目标版本、补记本节与集成清单回写。
- 未做：本轮未打包（`npm run dist:win`），未在 Windows 上安装验证（B203）。

## 人工复核（合并前确认）

用户 2026-12-01 确认以下各项复核通过，PR #265 随后转为可合并：

- B202：按名称识别的资金口径（投递方确认 `files[].name` 保留银行导出的原文件名；真实渠道命名规则核对）。上线初期对着 `info.log` 抽查在发布后进行，B202 保持未关闭。
- B205：用同事的原 WPS 余额文件导入，逐行核对预览的账期、账户号、币种、期末余额，B205 关闭。

## 合并、标签与发布（清单 E–F）

时间均为 PST。

| 项目 | 结果 |
| --- | --- |
| PR CI | `e379079f`（run 46788278313，2026-12-01 17:34–17:51）通过，11 项（静态、单测 6 片、集成 2 片、`smoke-test`、`build`） |
| 评审对话 | 转为可合并后 PR 仍为 `BLOCKED`：`main` 要求评审对话全部解决，Codex 自动审查在 `e379079f` 上留有 1 条 P2（[讨论](https://github.com/MatthewPZhong/bank-bill-excel-tool/pull/265#discussion_r4763557353)：按名称识别的识别记录写不进日志时，界面清掉上一批的导出与补录入口）。对照代码核实机制成立；只在日志目录不可写时触发，不生成账单、不写余额。用户 2026-12-01 决定登记 backlog 后发版：登记为 B206，不改已通过 CI 的合并候选；回复说明后对话标为已解决，PR 变为 `CLEAN` |
| 合并 | PR #265 以 merge commit 合并（2026-12-01 18:14），`M` = `35cba8c679ef675fa99889dd0db982e91e018cc6`，父提交 `772a2644`、`e379079f`；合并时指定 PR 头为 `e379079f`，合并前核对远端 main 仍为 `772a2644`、已在 release 历史中；合并后 `origin/main` = `M`，`M` 中版本号为 3.2.25，代码树与 `e379079f` 相同 |
| main CI | `M`（main push，run 46793518788）第 1 次（18:14–18:24）失败：`release-check-unit (1/6)` 中 `vcc-review-performance-disk-baseline.test.js`「Windows PowerShell 采集器使用原始 CIM 枚举并完整遍历真实文件祖先」报 `spawnSync powershell.exe ETIMEDOUT`（25 秒），`smoke-test` 汇总随之失败、`build` 跳过。该用例在 PR 的 3 次 CI 中各用 4.8–6.1 秒通过，与本轮改动无关，判为 runner 偶发（B207）；不改源码，只重跑失败 job，第 2 次（18:28–18:42）11 项全部通过 |
| 正式标签 | 附注标签 `v3.2.25`（对象 `0b18a13e466645911278d6a22202c0219f7b26d2`）→ `35cba8c6`，2026-12-01 18:43 推送；推送前核对远端 main 仍为 `M`、本地与远端均无该标签，只推该标签；推送后远端标签解引用为 `M` |
| 发布流程 | run 46797222430，推送后触发；`production-release` 审批：第一次由 Claude Code 代为审批时被工具权限检查拦下，用户随后明确要求后经 `gh` 审批通过；21 个步骤全部成功（18:43–19:37，含审批等待）。Windows 上 `release-check`：架构检查 683/683；单测 10099 项（10089 通过、0 失败，其余跳过）；集成 97 个脚本全部通过 |
| Release | [v3.2.25](https://github.com/MatthewPZhong/bank-bill-excel-tool/releases/tag/v3.2.25)，2026-12-01 19:37 发布，非 draft、非 prerelease，为 Latest |
| 产物 | `bank-bill-excel-tool-setup-3.2.25.exe`（107033297 字节）、`bank-bill-excel-tool-setup-3.2.25.exe.blockmap`（111359）、`bank-bill-excel-tool-portable-3.2.25.exe`（106536432）、`latest.yml`（372） |
| `latest.yml` | `version: 3.2.25`，`path` 与 `files[0].url` 均为安装包，`size` 与安装包附件一致；本机下载安装包重算 SHA512（base64）与 `latest.yml` 一致，sha256 与 GitHub 附件摘要一致（`837eae65…e7d3ec`） |
| 未做 | Windows 实机安装、升级与「优先识读文件名/sheet名」验收（B203）；B202 的上线初期 `info.log` 抽查；均在发布后进行 |

## 结论

v3.2.25 已发布并完成自动核验：网银账单按文件名 / Sheet 名识别大账号（「优先识读文件名/sheet名」，默认不勾选）、余额文件导入兼容 WPS 自动筛选随本版发出。发布后待补 B202（上线初期抽查）、B203；合并前新登记 B206（识别记录写入失败时的界面状态，目标 v3.2.26）；main CI 偶发超时登记为 B207。

`release/v3.2.25`（本地与远端）、`feat/statement-filename-account-recognition`、`fix/balance-import-wps-autofilter`（后两个只有本地分支）均已被 `v3.2.25` 标签包含，按 `AGENTS.md`「约定与分支」可在授权后删除。`docs/v3.2.23-release-record`（PR #262）尚未合并，不受本版影响。
