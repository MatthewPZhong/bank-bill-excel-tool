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
