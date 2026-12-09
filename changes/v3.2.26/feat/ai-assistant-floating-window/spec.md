# Spec — 通用设置（托盘 / 开机自启动）与 AI助手浮窗

> status: apply
> owner: pzhong1212
> created: 2026-12-08
> updated: 2026-12-08
> 目标版本：v3.2.26（暂定，发版时按 weekly-release 调整）
> 适用分支：feat/ai-assistant-floating-window
> 分支基线：v3.2.25（`35cba8c6`）
> 依据：用户 2026-12-08 的需求描述与逐条确认
> 格式来源：changes/templates/spec.md

## 1. 背景

- 为什么要做：公司的模型可通过 WorkBuddy 的自定义模型或 OpenAI 兼容网关接入；希望在清结算小助手里随手可用，不必切换应用。
- 用户 / 业务价值：桌面常驻一个小圆点，点开即问，回复流式显示。
- 当前问题：应用没有后台常驻能力（窗口全关即退出），也没有任何对话入口。

## 2. 代码现状（必须有出处）

- 窗口全关即退出：`src/main.js` 的 `app.on('window-all-closed')`；点 × 经 `window:close` → `mainWindow.close()` → `handleMainWindowClose`。
- 退出清理：`app.on('before-quit')` → `prepareApplicationForQuit()`；升级安装经 `src/main-process/app-updater.js` 的 `_restartAndInstall`。
- 设置为自由键值：`app_settings` 表，`src/backend/database/settings-repository.js` 的 `getSetting / setSetting`，新增键无需迁移。
- 设置弹窗：`src/renderer/dialogs/app-settings.js`（导航 `data-tab`、`setSettingsTab`、`canCloseSettingsDialog`）；AI设置 页：`src/renderer/dialogs/ai-settings.js`（v3.2.25，仅「自动化」一节）。
- IPC 清单闭合：`tests/unit/main-process/archive-task-policy-registry.test.js` 要求 `src/main.js` 的通道与 `task-policy-registry.js`、`legacy-task-policies.js`、`src/preload.js` 精确一致。
- 子进程准入：`tests/unit/architecture/memory-carriers.test.js` 要求 `src` 内每个 `spawn / fork` 包在 `memoryCarrierAdmission(...).observe(...)` 中并登记 `carrier-inventory.json`。
- 分发类型：`detectDistribution`（`src/main-process/app-updater.js`）返回 development / darwin / portable / nsis。

## 3. 目标

### 3.1 已确认决策（用户，2026-12-08）

1. 设置新增「通用设置」栏，位于「版本管理」下方：勾选框「开机自启动」（默认不勾选）、「开启应用后台」（默认勾选）。
2. 「开启应用后台」勾选时：显示托盘图标（应用自身图标）；双击托盘图标弹出主窗口；点主窗口 × 隐藏到托盘；托盘右键菜单为「打开主窗口」「AI助手」（勾选项）「退出」。
3. AI设置 新增「AI助手」节，启用勾选框默认不勾选；勾选的前提是「开启应用后台」已勾选；取消「开启应用后台」时同步取消「AI助手」并关闭浮窗。
4. 浮窗为白色、玻璃质感的小圆点；点击后向左或向右展开为胶囊状输入框；圆点直径与胶囊宽度可自定义（直径 32–96，默认 48；宽度 280–720，默认 420）。
5. 输入内容后显示圆形回车键（淡灰色回车图形）；回车后下方出现等大胶囊显示动态「……」（圆点直径为胶囊高度的 1/2）；开始回复后同步流式显示，超出时向下延伸为圆角矩形。
6. 追问：空一行显示追问内容，再空一行显示回复。
7. 鼠标停在回车键 2s 变为关闭键（淡灰色 ×），点击后缩回圆点。Esc：生成中第一次停止生成并保留已出内容，再按缩回；未生成时按一次缩回。界面不加任何提示。
8. 空闲缩回：一个计时（默认 20s，5–600，可在 AI设置 中设置）；每次按键或收到回复后重新计时；生成中不计时。「长时间不输入」与「会话静止」是同一个计时。
9. 缩回后不保留对话，未发送的输入一并清空。
10. 缩回时间输入框右侧为文本「s」；点击框外即保存；非数字或越界时清空输入并弹出红色圆角矩形提醒，鼠标不在提醒上时自动消失；保留上一次有效值。
11. 浮窗可拖动，位置记忆，首次显示在主屏右下角；记忆位置所在屏幕不存在时回主屏右下角。
12. 仅聊天：不给任何工具权限，不接触本应用的账单数据和文件。
13. 接入方式两种：WorkBuddy 命令行（只用其中的自定义模型）与直连 OpenAI 兼容网关；可设置默认模型。
14. 指定会话：输入框留空时首次对话自动创建并回填会话 ID；可手动粘贴；提供【新建会话】。接入 WorkBuddy 后所有对话都在该会话里进行。
15. WorkBuddy 部分按官方命令行协议实现，自动化测试用假命令行；真实联调由用户在装有 WorkBuddy 的机器上完成。

### 3.2 实现采用的假设

| # | 假设 |
|---|---|
| A1 | 开机自启动拉起时，若「开启应用后台」已勾选则静默启动到托盘；未勾选则正常显示主窗口。 |
| A2 | 托盘「AI助手」勾选项与 AI设置 的启用开关是同一个状态。 |
| A3 | 升级后「开启应用后台」对老用户默认生效：点 × 变为隐藏到托盘。发版时在更新说明中明示。 |
| A4 | 首个问题不进回复区；追问文字用稍浅的颜色。 |
| A5 | 回复区最大高度为主屏工作区高度的 60%，超出后内部滚动；下方空间不足时整体上移，缩回后圆点回到原位置。 |
| A6 | 生成中按回车不发送；输入法组字期间的回车不发送。 |
| A7 | 回复按纯文本显示，不渲染 Markdown / HTML。 |
| A8 | 默认模型为可输入的下拉，建议项来自本机 models.json（只读取 id 与名称）；WorkBuddy 接入时默认模型必填，每次调用显式指定模型。 |
| A9 | 续接指定会话失败时在浮窗报错并提示去 AI设置 新建会话，不静默换新会话。 |
| A10 | 直连网关的 API Key 用 Electron `safeStorage` 加密后存 `app_settings`；界面只显示「已设置」，不回显；系统加密不可用时拒绝保存。 |
| A11 | 玻璃质感用半透明白 + 高光描边 + 阴影模拟，不做真实背景模糊。 |
| A12 | 「开机自启动」状态以系统登记为准（`getLoginItemSettings`），不另存数据库；只在用户勾选时写入。 |
| A13 | 持有退出 / 安装过渡期间点托盘【退出】会被现有逻辑拦下，此时弹出主窗口。 |
| A14 | 展开方向：圆点在所在屏幕右半边向左展开，在左半边向右展开。 |

### 3.3 范围

- 必做：3.1 全部。
- 明确不做：Agent 工具调用；读取或发送本应用业务数据；Markdown 渲染；对话历史持久化；真实背景模糊；WorkBuddy 桌面端网关（逆向接口）对接。

## 4. 功能点

### 4.1 通用设置
- 说明：设置弹窗新栏 `general`；两个勾选框；保存未返回前禁用，失败恢复并在本栏提示；保存中设置弹窗不可关闭。
- 「开机自启动」：安装版登记当前可执行文件；便携版登记 `PORTABLE_EXECUTABLE_FILE`；开发版不可用（勾选框禁用并说明）。登记参数含 `--background-launch`。
- 「开启应用后台」：`general_background_enabled`，缺省视为开启。切换即时生效（建 / 销托盘）。
- 验收标准：勾选状态以主进程返回为准；后台关闭时 AI助手 同步关闭。

### 4.2 托盘与隐藏
- 关窗决策为纯函数：托盘存活且不在退出流程（`quitPreparationComplete`、`normalQuitContinuation` 均为假）→ 隐藏；否则走原 `handleMainWindowClose`。
- 以托盘是否存活为准，托盘创建失败时不隐藏窗口。
- 预览截图（`APP_CAPTURE_PATH`）、启动测量（`APP_STARTUP_MEASURE_AUTO_QUIT=1`、`APP_STARTUP_METRICS_PATH`）、打包 canary 模式下不建托盘、不建浮窗、不写自启动项。
- 托盘【退出】= `app.quit()`，走现有退出清理。被过渡期拦下时显示主窗口。
- 主窗口 `closed`、`will-quit`、启动失败时销毁托盘与浮窗。
- 验收标准：后台关闭时关窗与退出行为与 v3.2.25 一致；升级重启、空闲整理中关窗、过渡期关窗均不产生隐藏的僵尸进程。

### 4.3 AI助手设置
- 字段：启用、缩回时间（s）、圆点直径（px）、胶囊宽度（px）、接入方式（WorkBuddy / 直连网关）、默认模型、指定会话 +【新建会话】、命令行路径（可选）、网关地址、API Key。
- 输入框点框外即保存；数字框填的不是范围内的整数时清空并在框左侧显示红色圆角提醒，鼠标停在该输入框上时不消失，不在框上时约 3 秒后自动消失；已保存的值不变，清空后的占位文字是当前生效值。文本项被主进程拒绝时同样提醒，并恢复已保存的值。
- 各项修改排成一条队列逐个保存，保存未完成时设置弹窗不可关闭。
- 启用前置：只要求后台已开启（托盘存活）。接入配置是否完整不在启用时检查，改在发送时由浮窗回复区说明缺什么（见 §9 偏离 2）。
- API Key 只写不读：保存后输入框清空，页面只显示「已设置 / 未设置」，可【清除】；系统加密不可用时输入框禁用。

### 4.4 浮窗
- 独立窗口：透明、无边框、置顶、不进任务栏；页面 `src/assistant/assistant.html`，独立 preload。
- 三态：圆点 / 胶囊 / 胶囊 + 回复区。窗口矩形由主进程按纯函数计算，动画在页面内完成。
- 窗口四周留 12px 给阴影；收进工作区的是画出来的部分，阴影边距可以探出屏幕（圆点贴边时展开位置不跳）。
- 交互见 3.1 第 4–11 条。

### 4.5 对话与接入
- 一次只进行一轮；停止、缩回、退出即终止当前轮。
- WorkBuddy：每轮一个子进程 `codebuddy -p --output-format stream-json --include-partial-messages --tools "" --strict-mcp-config --settings '{"disableAllHooks":true}' --model <id> [--resume <id>]`，提示词走 stdin，工作目录为 `{userData}/ai-assistant/workdir`；不传任何放权参数；单轮硬超时 120s。
- 直连网关：`POST {baseUrl}/chat/completions`，`stream: true`，历史只在内存，缩回即清。
- 错误以纯文本显示在回复区。

## 5. 影响范围

- 主进程：新模块 `src/main-process/app-background/`、`src/main-process/ai-assistant/`；`src/main.js` 关窗包装、启动 / 退出挂接、IPC 登记；`src/main-process/startup-window.js` 增 `show` 选项。
- 渲染层：新 `src/renderer/dialogs/general-settings.js`；改 `app-settings.js`、`ai-settings.js`、`renderer.js`、`index.html`、样式。
- 新页面：`src/assistant/`。
- 登记：两个策略登记表、`architecture/boundaries.json`（含 `policyChanges`）、`carrier-inventory.json`。
- 兼容性：A3（默认行为变化）。无数据迁移。

## 6. 技术决策

- 浮窗通道登记在 `src/main.js` 并纳入策略清单，不做模块内私有登记；preload 等值测试扩展为两个 preload 的并集。理由：保持「主进程 IPC 闭合清单」这一既有不变量。
- 设置写入用裸 `ipcMain.handle` + `ui-navigation` 排除类（同 `automation:set-enabled`），不用 `supportIpcHandle`：后者在任何过渡租约期间返回忙。
- 对话不登记为业务操作，不进入退出 / 升级排空；退出时主动终止。
- 子进程按仓库规则走内存准入；一轮对话期间计为重活动，低内存模式任务与带内存画像的任务会排队。
- `handleMainWindowClose` 原样保留（有沙箱测试执行其源码），新增包装函数 `handleMainWindowCloseRequest`。

## 7. 数据 / 状态 / 安全影响

- 新设置键：`general_background_enabled`、`ai_assistant_*`（见 4.3）。
- 密钥：只以 `safeStorage` 密文落库；不进日志、不回传渲染层。models.json 只读取 id 与名称。
- 日志：只记事件与错误类别；不记对话内容、密钥、会话 ID 全文。
- 发送范围：只有用户在浮窗里输入的文字（及直连模式下本次展开期间的对话历史）会发往所配置的模型服务。
- 回滚：取消「AI助手」与「开启应用后台」即恢复 v3.2.25 的行为。

## 8. 待澄清问题

- [ ] WorkBuddy 真实联调（需装有 WorkBuddy 的机器）：命令行可用性与路径、`--model` 指定自定义模型、仅自定义模型是否需登录、`--tools ""` 是否彻底禁用工具、流式事件格式、命令行会话与桌面端会话是否互通。
- [ ] Windows 实机：托盘溢出区与双击、安装版 / 便携版自启动、浮窗观感与动画、DPI 缩放、`.cmd` 垫片启动方式。

## 9. 实现记录

### 9.1 偏离

1. **退出时终止对话的挂接点**：原计划在 `prepareApplicationForQuit` 首行调用 `aiAssistant.stopAllTurns('quit')`，未采用。`tests/unit/main-quit-lifecycle.test.js` 在固定的 vm 上下文里执行该函数源码，新增标识符会抛 ReferenceError。改为由 `will-quit` 与主窗口 `closed` 里的 `disposeBackgroundPresence()` 终止对话并销毁浮窗与托盘；`handleStartupFailure` 同样调用。
2. **启用前置放宽**：启用 AI助手 只要求后台开启。原因：托盘勾选项没有地方显示「缺默认模型」之类的拒绝原因，会表现为勾选无反应；改为发送时在浮窗回复区直接说明缺什么。
3. **开发版的静默启动**：`--background-launch` 是显式启动参数，开发版手动带上时同样静默启动到托盘（便于本机验证）；开发版仍不登记开机自启动。

### 9.2 实现中查出并修正的问题

- 直连接入读不到回复：`fetch` 的响应流分片是 `Uint8Array`，行分割器按字符串处理导致内容全错。已改为按字节视图接入（`stream-parsers.js`）。
- 托盘建出后菜单装配失败时会留下没有「退出」入口的托盘，点 × 后窗口隐藏且无处找回。已改为销毁并按创建失败处理（`tray-controller.js`）。
- 后台本来就开启时，重复开启若写库失败会把原有托盘销毁。已改为只收回本次新建的托盘。
- 命令行进程没能启动（如无执行权限）时只有 `error` 没有 `exit`，内存准入登记不释放，之后低内存任务会一直被挡。已在确认进程从未存在时补发一次 `exit`（`workbuddy-cli.js`）。
- Windows 上手填的脚本入口路径（非 `.exe`）原先被直接启动，实际起不来。已改为交给 node 运行。
- 浮窗位置校验把 `null` / 空串当成坐标 0。已改为只认数值。
- 浮窗刚出现时圆点会从默认大小过渡到设置的大小；圆点贴着屏幕边缘时展开会被推开 12px。均已修正。
- 真实应用实测查出：macOS 上读不了 `.ico`，托盘按「第一个存在的图标文件」取到空图像而建不出来（Windows 上 `.ico` 可读，不受影响）。托盘改为逐个候选取第一个能读出图像的（`src/main.js` `loadTrayIcon`），读不到时留一条警告日志。
- 真实应用实测查出：回复只有一行时回复区右侧多出滚动条（内容实际高 46.4px，按取整后的 `scrollHeight` 少算了不到 1px）。改为按精确高度向上取整，生命周期用例补了断言。

### 9.2.1 Codex 审查第 1 轮（2026-12-08）后的调整

审查提出 4 个 P1、13 个 P2，逐条核实后均作了修改。其中三项改变了对用户可见的行为，属实现方判断，可由用户否决：

- **直连接口地址强制 https**：非回环地址用 `http://` 时不保存、不发送。原因：API Key 与对话内容会明文经过网络。影响：公司内网只提供 http 的网关接不上。
- **换接口地址清除 API Key**：地址换到另一个 origin 时清除已存的 Key 并提示重新填写，同时清空内存里的对话历史。原因：否则给原服务的 Key 与对话会发给新地址。
- **WorkBuddy 只接清单里的自定义模型**：发送前核对默认模型在本机 `models.json` 的自定义模型清单里，读不到清单即拒绝。原因：需求是「仅能接其中的自定义模型」。风险：清单的位置与结构未实测（B214），不符时 WorkBuddy 接入不可用。

其余调整：401 / 403 用固定提示、其他错误里回显的 Key 抹掉；错误正文按流读取至多 2048 字节；请求不跟随跳转；浮窗里的用户操作计入应用空闲判定（新增单向通道 `assistant-window:activity`）；`assistant-window:send` 不等 IPC 层的低内存屏障（Esc 才取消得到）；缩回时立即清空主进程对话，窗口在动画后才缩小；被停止的轮次不回填会话 ID；会话 ID 回填遇写库失败时留在内存并补写；退出时对子进程直接强制结束；系统关窗（Alt+F4）只缩回不销毁；浮窗页面加载失败时回退为未启用；设置页在窗口重新获得焦点时重读（托盘改的启用状态、自动回填的会话 ID）；发送未被受理时把内容放回输入框；设置页文本框不再限长（原先会静默截断过长的 Key）；圆点直径与胶囊宽度做了缓存，拖动与流式布局不再逐帧读库。

### 9.3 验证

- 单测：`tests/unit/main-process/app-background/`（4 个文件）、`tests/unit/main-process/ai-assistant/`（9 个文件，含真实起子进程跑 `tests/fixtures/fake-codebuddy.js`）。
- 渲染生命周期：`general-settings`、`ai-settings`（含 AI助手 一节）、`assistant-window`。
- 集成：`scripts/integration/ai-assistant-pipeline.js`（真实主库 + 真实子进程 + 本机 HTTP 流式服务）。
- 真实应用实测（2026-12-08，macOS 开发版，临时数据目录，真实 Main + Preload + Renderer + 浮窗窗口；系统加密用替身，不写系统钥匙串）：默认值与托盘建立；设置两栏；设置页勾选启用后浮窗出现在主屏右下角；点击展开（右端不动）、输入后出现回车键、回车后流式回复、追问、生成中 Esc 只停止、再按缩回且对话清空、空闲自动缩回、拖动并记忆位置、悬停 2 秒变关闭键；直连接口走本机流式服务（第二轮带上一轮历史）；WorkBuddy 走假命令行并回填会话 ID；点 × 隐藏不退出、再次激活显示；取消后台同步关闭 AI助手 并拒绝单独启用；带 `--background-launch` 启动时主窗口不显示、浮窗照常出现；退出时窗口全部销毁。退出后核对：主库里 Key 只有密文，日志不含问题、回复与 Key，命令行工作目录为空。托盘图标的双击与右键菜单无法用脚本点击，未实测（单测覆盖菜单内容与回调）。
- 未验证项登记在 `knowledge/backlog.md`（B214、B215），对应 §8。
