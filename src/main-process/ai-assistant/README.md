# AI助手浮窗（现行说明）

v3.2.26 起，「设置 → AI设置 → AI助手」可启用一个常驻桌面的小圆点：点开是胶囊状输入框，回车后先显示等待条，出字后弹出固定高度的对话框，按 Markdown 流式显示模型回复。需求、决策与假设见 [v3.2.26 spec](../../../changes/v3.2.26/feat/ai-assistant-floating-window/spec.md) 与 [v3.2.27 spec](../../../changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md)（定高对话框、Markdown、浮窗颜色、右键菜单与聊天记录；与前者的对照见其 §3.4）；本文只说明现行结构与维护入口。

## 边界（改动前先看）

- **仅聊天**。不给模型任何工具，不读取、不发送本应用的账单数据和文件。发出去的只有用户在浮窗里输入的文字；直连接入时另含本次展开期间的问答。
- **WorkBuddy 命令行的参数固定**：`-p --output-format stream-json --include-partial-messages --tools "" --strict-mcp-config --settings '{"disableAllHooks":true}' --model <id> [--resume <id>]`。不得加入任何放权参数（`-y`、`--permission-mode`、`--allowedTools`、`--dangerously-skip-permissions` 等）；单测与集成测试逐个断言。
- **API Key 只写不读**：用系统加密（Electron `safeStorage`）加密后存主库，不回传界面、不进日志、不出现在错误信息里；系统加密不可用时拒绝保存。`models.json` 只读取模型的 id 与名称。
- **日志只记事件与错误类别**（如 `MODEL_REQUIRED`、`TIMEOUT`），不记对话内容、密钥、会话 ID。
- **发给模型的上下文缩回即清**：缩回圆点即清空界面与主进程里发给模型的历史（直连接入用），主库里没有任何对话内容。
- **聊天记录只在主进程内存**（v3.2.27）：本次运行内的问答另留一份（`chat-log.js`），只给右键【聊天记录】窗口显示——不写主库、不写文件、不进日志、不发给任何模型服务，退出应用即清；与发给模型的历史互不相干。
- **页面不解析 HTML、不加载外部资源**：回复按 Markdown 安全子集显示（`src/assistant/markdown.js`），一律用 `createElement` / `textContent` 建节点；HTML 按文字显示（只认 `<br>`），链接不可点击，图片只显示替代文字。浮窗与聊天记录窗口都拦截导航、拒绝打开新窗口。
- 以「开启应用后台」为前提（见 [应用后台](../app-background/README.md)）：后台未开启时拒绝启用；取消后台时同步关闭并收起浮窗。

## 设置

主库 `app_settings` 的 `ai_assistant_*` 键（`settings.js` 的 `KEYS`）：

| 项 | 键 | 取值 |
| --- | --- | --- |
| 启用 | `ai_assistant_enabled` | 缺省关闭；托盘「AI助手」勾选项是同一个状态 |
| 缩回时间（s）| `ai_assistant_idle_seconds` | 5–600，默认 5（v3.2.28 及以前为 20；保存过的保持原值）|
| 圆点直径（px）| `ai_assistant_dot_diameter` | 32–96，默认 48 |
| 胶囊宽度（px）| `ai_assistant_capsule_width` | 280–720，默认 280（v3.2.26 为 420）|
| 对话框高度（px）| `ai_assistant_reply_height` | 160–960，默认 320；实际高度再收进所在屏幕的工作区（工作区高 − 圆点 − 间隔）|
| 浮窗颜色 | `ai_assistant_color` | `#rrggbb` 小写；空串为默认白色（【恢复默认】存空串）。只认字符串，其余写法拒绝。文字与图标颜色由 `appearance.js` 按底色推出 |
| 接入方式 | `ai_assistant_provider` | `workbuddy`（默认）/ `gateway` |
| WorkBuddy：默认模型 / 指定会话 / 命令行路径 | `ai_assistant_workbuddy_model` / `_session_id` / `_cli_path` | 模型与会话 ID 按严格字符集校验后才进命令行参数；会话留空时首次对话自动创建并回填（只在库里为空时回填；写库失败时留在内存，下一次读取或发送时补写） |
| 直连：接口地址 / 默认模型 / API Key | `ai_assistant_gateway_base_url` / `_model` / `_api_key` | 地址须为 https，只有回环地址可用 http；Key 为密文，接口地址换到另一个 origin 时清除 |
| 浮窗位置 | `ai_assistant_window_position` | 圆点左上角的屏幕坐标，拖动结束时保存 |

一次保存里任一字段不合法则整次不写。启用时不检查接入配置是否完整，缺什么在发送时由浮窗回复区说明。

## 不把内容发错地方

- **只接自定义模型**：WorkBuddy 接入每次发送前核对默认模型在本机 `models.json` 的自定义模型清单里；不在清单里、或读不到清单，都不启动命令行（宁可拒绝）；`CODEBUDDY_CONFIG_DIR` 是相对路径时同样拒绝（本进程与命令行的当前目录不同，证明不了是同一份清单）。放行只认命令行实际会用的那一份清单：设置了 `CODEBUDDY_CONFIG_DIR` 就只看该目录，否则按 `.codebuddy` → `.workbuddy` 取第一份读得到内容的（建议项仍多来源合并）。清单的位置与结构属未实测项（B214）。
- **API Key 只发给它所属的服务**：非回环地址强制 https（保存时与发送前各拦一次）；请求不跟随跳转；接口地址换到另一个 origin 时清除已存的 Key（与写入新地址在同一个事务里，要么都成要么都不变），并清空内存里的对话历史。还没保存接口地址时不存 Key——没有归属的 Key 会被之后填的任何地址拿到；库里若留着这样的 Key，填地址时一并清除。
- **命令行的报错不原样上屏**：WorkBuddy 接入里模型服务的报错与命令行的 stderr 显示前先过一遍（`describeCliError`）——鉴权类错误一律换成固定说法（401 / 403 要带着上下文才算，行号、端口里的数字不算）；其余错误先脱敏再截短到 300 字：常见密钥前缀（`sk-` 等）、`key=…` 这类赋值写法、像密钥 / 令牌的长串都抹成 `***`，地址保留协议、主机和端口、查询参数整体抹掉，整串恰好等于所用模型名称的保留。这里不知道密钥是什么，也不去读 `models.json` 里的——回显形态无法穷举，宁可多抹。**不覆盖回复正文**：命令行若把报错当作一条普通回复输出，原文会按正文显示（真实命令行是否如此属未实测项，B214）。
- **服务端回显的 Key 不上屏**：401 / 403 用固定提示，不展示服务端原文；其余错误说明与流内错误在显示前把提交的 Key 抹成 `***`。错误正文最多读 2048 字节。
- **API Key 存到用户眼前的地址名下**：Key 属于用户开始填写它那一刻页面上的接口地址。设置页保存 Key 时等排队中的接口地址先落定，填写之后地址保存失败过就不保存；并把开始填写时的地址一并交给主进程，它与已保存的地址不是同一个 origin 时拒绝保存。
- **续接的必须是指定的那个会话**：带 `--resume` 时命令行返回的会话 ID 与指定的不同，即停止本轮、不显示这次的回复、不改已配置的会话，提示重新填写或新建。同一轮回复里后面的消息标着另一个会话时同样停止（那条消息的正文不显示）。真实命令行续接时是否沿用原 ID 属未实测项（B214）。
- **同一个会话不同时跑两个进程**：上一轮已对界面停止、底层进程还没收尾时，下一问先受理（界面进入等待回复），等它收尾后才启动。例外：命令行自己先退出、派生的进程还占着输出管道又结束不掉时，本轮在 1 秒宽限后对界面收尾，下一问随之放行（这一类「启动器」场景是否真实存在待 B214 联调确认）。
- **界面上看不到的问答不再发送**：浮窗页面重新加载后是空白对话，主进程同时终止当前轮、清空历史、把窗口收回圆点。接入方式、接口地址、指定会话的生效值（规范化之后）变了才清空对话，填回等价的值不打断；【新建会话】与设置保存都是先写库、写成之后才清空，写不进去时对话与原会话保持原样。
- **被停止的轮次不留痕**：停止、缩回、【新建会话】之后迟到的会话 ID 不回填。
- **命令行的工作目录必须是真实的空目录**：每轮启动前核对（符号链接、同名文件、目录里有任何内容都拒绝启动并给出目录位置），不替用户清理。命令行是否会自己往工作目录写文件属未实测项（B214）。
- **连同派生的进程一起结束**：命令行可能只是启动器。POSIX 上以独立进程组启动，停止 / 超时 / 退出时对整个组发信号；Windows 上用系统目录下的 `taskkill /T /F`（退出时同步执行）。硬超时与退出直接强制结束；已要求结束、直接进程也已退出但输出管道还被占着时，最多再等 1 秒收尾（由停止 / 超时本身的重试定时器负责，不依赖直接进程退出的时机）。被要求结束的轮次在收尾时对整个进程组再强制结束一次——直接进程的管道关了不代表它派生的进程都退出了。对界面提前收尾时不销毁输出管道：管道真正关闭（那些进程确实退出）时内存登记才释放。Windows 上直接进程退出后不再按它的 PID 结束进程树（PID 可能已被复用），它派生的进程也没有可靠的办法认领（父进程号同样可能被复用）——不去结束，宁可留着也不误关别的程序；内存登记保留到它们自己退出。硬超时强制结束但不同步等待，只有应用退出时才同步执行结束命令。Windows 一侧未实机验证（B215）。
- **总量上限**：单轮回复 100000 字、内存里的对话历史 300000 字（另有 40 条的条数上限），到上限时停止读取并在回复区说明。直连接入的单个流式事件另有 1 MiB（UTF-8 字节）/ 2000 行的上限（服务端一直发 `data:` 行却不发事件分隔时），单行超过 4 MiB 同样算溢出，超限即终止请求并报数据格式不正确（最后一行没有换行符时在收尾处再查一次）。SSE 的分行认 CR、LF、CRLF 三种。浮窗页面对话框保留的文字另有 300000 字上限（按每轮原文计），超过从最早一轮开始丢、当前一轮不丢；没被受理的提问（含首问）不留在对话框，内容放回输入框，原因只保留最近一条、下次发送时撤掉。聊天记录另有 1,000,000 字 / 500 条的上限（见 `chat-log.js`）。

## 文件与职责

| 文件 | 职责 |
| --- | --- |
| `index.js` | `createAiAssistant`：设置读写、启用与联动、浮窗显示、对话入口 |
| `settings.js` | 设置的读取、校验与落库；`createSafeStorageSecretStore` |
| `conversation.js` | 一轮对话的状态机：一次只进行一轮；停止保留已出的字，缩回另外清空历史；事件带递增的轮次号，迟到的增量丢弃。界面上已结束、底层还没收尾的轮次保留句柄到收尾为止，退出时一并强制结束 |
| `float-window.js` | 透明、无边框、置顶、不进任务栏的窗口；屏蔽本实例的 `setBackgroundColor`（深色模式调度会给所有窗口刷底色）；右键经 `webContents` 的 `context-menu` 弹出注入的菜单（`popupMenu`）；拦截 `will-navigate`、拒绝打开新窗口 |
| `float-geometry.js` | 纯函数：由圆点位置、形态、尺寸、工作区算窗口矩形与展开方向；位置失效回主屏右下角；回复区高度由页面请求，上限为工作区高 − 圆点 − 间隔，下方不够时整体上移 |
| `stream-parsers.js` | 行分割、NDJSON、WorkBuddy 流解释（增量 → 整条消息 → 最终结果三级回退）、SSE |
| `providers/workbuddy-cli.js` | 每轮起一个 `codebuddy -p` 子进程，提示词走 stdin，工作目录为 `{userData}/ai-assistant/workdir`（专用空目录）；单轮硬超时 120 秒 |
| `providers/openai-gateway.js` | `POST {接口地址}/chat/completions`，`stream: true`，按 SSE 读取 |
| `model-suggestions.js` | 读本机 WorkBuddy 的 `models.json`：给「默认模型」提供建议项（最多 200 条）；发送前按完整清单核对默认模型（`findCustomModel`，不受 200 条上限影响） |
| `appearance.js` | 纯函数：浮窗底色 → 13 个 CSS 变量（玻璃、文字、图标、错误、代码底、分隔线等）。玻璃半透明，文字按叠在纯黑 / 纯白桌面上更不利的合成色算 WCAG 对比度（正文 ≥ 4.5、次要与错误文字 ≥ 3；图标按底色本身 ≥ 1.8）：常规文字色不够时用纯黑 / 纯白，仍不够（中间色）时把玻璃逐级调得更不透明；次要文字等不够时向正文色收拢。代码与表头的底色平常朝正文颜色叠，会让正文不够清楚时反向叠。默认白色时与 v3.2.26 配色逐项相同 |
| `chat-log.js` | 【聊天记录】的内存记录：每轮开始 / 结束各记一次（`conversation.js` 的 `onTurnStarted / onTurnFinished`），按「每次展开到缩回」分段，每条带这一段第一问的时间（组头）；上限 1,000,000 字 / 500 条，超出从最早丢起并标明；变化以 `upsert / trim` 事件通知订阅方 |
| `history-window.js` | 【聊天记录】窗口：有标题栏、可缩放（默认 560×640，最小 360×320），在浮窗所在屏幕居中；再次打开复用并置前；页面加载完成推一次快照，之后逐条推送；AI助手销毁时一并销毁 |

浮窗页面在 `src/assistant/`（`assistant.html`、`assistant.css`、`assistant.js`、`preload.js`，与聊天记录页共用 `markdown.js`、`markdown.css`）：严格 CSP；问题与错误按纯文本写入，回复按 Markdown 显示；界面上不出现任何操作提示。交互：点圆点展开；输入后出现回车键；回车后先显示与胶囊等大的等待条（圆点直径为胶囊高度的 1/4），出字后弹出定高对话框，首问与回复一起显示、追问排在框内；鼠标在浮窗上静止 1 秒（抖动 4px 内不算动）回车键位置显示 ×，鼠标一动、打字或移开即恢复（焦点在这个键上时按回车 / 空格执行当前显示的动作；按 Tab 移动焦点不算打字）；Esc 在生成中先停止、再按才缩回；空闲计时只有一个，生成中不计时。右键弹出主进程菜单【聊天记录】【关闭】，【关闭】与托盘取消勾选相同。

聊天记录页面在 `src/assistant/`（`history.html`、`history.css`、`history.js`、`history-preload.js`）：只读，按段分组；深浅色跟随应用的深色模式（`prefers-color-scheme`）。

## 与其他机制的关系

- **内存准入**：WorkBuddy 子进程按仓库规则登记为一次重活动（`memoryCarrierAdmission`，登记在 `carrier-inventory.json`）。命令行可能只是启动器、自己先退出，所以另登记本轮的生命周期，到输出管道真正关闭才释放（对界面的提前收尾不算）。一轮对话期间，低内存模式的任务与带内存画像的任务会排队；有低内存任务在跑时发起对话会被拒，浮窗提示稍后再试。直连接入不起子进程，没有这个影响。
- **退出与升级**：对话不登记为业务操作，不进入退出 / 升级的排空；退出准备一取得维护闸门、开始等其他业务排空之前就停掉全部对话（`stopAssistantTurnsForQuit`），此后到退出完成或退出失败恢复运行之间不再受理新的提问（`isQuitPending`）；`will-quit` 与主窗口 `closed` 时由 `disposeBackgroundPresence()` 终止对话并销毁浮窗。退出时对 WorkBuddy 子进程直接强制结束（Windows 连同子进程树），不依赖之后才触发的定时器。
- **系统关窗**：浮窗的 `close`（Alt+F4 等）在非退出流程中被拦下，只让页面缩回；`isQuitting` 由 `main.js` 注入，与主窗口点 × 用同一组退出标志。浮窗页面加载失败、或页面进程异常结束（`render-process-gone`，正常退出除外）时，销毁窗口、终止对话并把 AI助手 改为未启用。
- **空闲判定**：浮窗里的按键、点击、滚动经 `assistant-window:activity` 计入应用的用户活动（页面端 10 秒节流，与主窗口一致），空闲整理与链接表过期清理不会在用户正操作浮窗时启动。模型输出不算用户活动。
- **IPC**：右键菜单与【聊天记录】不新增任何应答通道——菜单走 `webContents` 事件，聊天记录页面的 preload 只订阅主进程推送的 `assistant-history:event`（`snapshot / upsert / trim`），没有 invoke / send（`archive-task-policy-registry.test.js` 断言）。设置侧 `ai-assistant:*` 六个通道走主窗口的 preload；浮窗侧 `assistant-window:get-config / send / cancel`（应答）与 `layout / drag / collapse / activity`（单向）、推送 `assistant-window:event` 走浮窗自己的 preload，主进程对每个入口校验消息确实来自浮窗。`send` 立即返回受理结果，回复经推送到达；它不走 IPC 层的低内存屏障等待（`memory-activity.js` 的 `ipcOwnsAdmission`），否则等待期间 Esc 取消不到这一轮。`collapse` 只清空主进程里的对话，窗口由页面在收回动画结束后用 `layout` 请求缩小。推送事件除每轮的 `turn-start / delta / turn-end` 外，还有 `layout`（含设置的对话框高度 `replyHeight` 与屏幕放得下的 `maxReplyHeight`）、`config`（缩回时间与配色 `theme`；页面加载完成时主进程主动各推一次，页面自己读配置失败时每 3 秒重读；页面只写入白名单内的变量）、`collapse`（系统关窗）与 `reset`（接入方式、接口地址、指定会话换了或【新建会话】：清掉回复区里的旧问答，保持展开）。两个 preload 的通道并集等于主进程清单（`archive-task-policy-registry.test.js`）。

## 验证入口

- 单测：`tests/unit/main-process/ai-assistant/*.test.js`、`providers/*.test.js`（其中 `workbuddy-cli.test.js` 用 `tests/fixtures/fake-codebuddy.js` 走真实子进程）。
- 单测（页面）：`tests/unit/assistant/markdown.test.js`（解析、恶意 HTML 只当文字、流式与整段一致、病态输入耗时）、`tests/unit/assistant/history-preload.test.js`。
- 渲染生命周期：`node scripts/test-renderer-lifecycle.js ai-settings`、`node scripts/test-renderer-lifecycle.js assistant-window`、`node scripts/test-renderer-lifecycle.js assistant-history`。
- 集成：`node scripts/integration/ai-assistant-pipeline.js`（真实主库 + 真实子进程 + 本机 HTTP 流式服务；含聊天记录不落盘、不进日志的逐字节核对）。
- 未做：WorkBuddy 真实联调（`knowledge/backlog.md` B214）、Windows 实机验收（B215，含 v3.2.27 的右键菜单、调色盘、聊天记录窗口）。流式事件格式、`.cmd` 垫片启动方式以实测为准。
