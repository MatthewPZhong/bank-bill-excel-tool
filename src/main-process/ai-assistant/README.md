# AI助手浮窗（现行说明）

v3.2.26 起，「设置 → AI设置 → AI助手」可启用一个常驻桌面的小圆点：点开是胶囊状输入框，回车后下方流式显示模型回复。需求、决策与假设见 [spec](../../../changes/v3.2.26/feat/ai-assistant-floating-window/spec.md)；本文只说明现行结构与维护入口。

## 边界（改动前先看）

- **仅聊天**。不给模型任何工具，不读取、不发送本应用的账单数据和文件。发出去的只有用户在浮窗里输入的文字；直连接入时另含本次展开期间的问答。
- **WorkBuddy 命令行的参数固定**：`-p --output-format stream-json --include-partial-messages --tools "" --strict-mcp-config --settings '{"disableAllHooks":true}' --model <id> [--resume <id>]`。不得加入任何放权参数（`-y`、`--permission-mode`、`--allowedTools`、`--dangerously-skip-permissions` 等）；单测与集成测试逐个断言。
- **API Key 只写不读**：用系统加密（Electron `safeStorage`）加密后存主库，不回传界面、不进日志、不出现在错误信息里；系统加密不可用时拒绝保存。`models.json` 只读取模型的 id 与名称。
- **日志只记事件与错误类别**（如 `MODEL_REQUIRED`、`TIMEOUT`），不记对话内容、密钥、会话 ID。
- **对话不保留**：缩回圆点即清空界面与内存中的历史，主库里没有任何对话内容。
- 以「开启应用后台」为前提（见 [应用后台](../app-background/README.md)）：后台未开启时拒绝启用；取消后台时同步关闭并收起浮窗。

## 设置

主库 `app_settings` 的 `ai_assistant_*` 键（`settings.js` 的 `KEYS`）：

| 项 | 键 | 取值 |
| --- | --- | --- |
| 启用 | `ai_assistant_enabled` | 缺省关闭；托盘「AI助手」勾选项是同一个状态 |
| 缩回时间（s）| `ai_assistant_idle_seconds` | 5–600，默认 20 |
| 圆点直径（px）| `ai_assistant_dot_diameter` | 32–96，默认 48 |
| 胶囊宽度（px）| `ai_assistant_capsule_width` | 280–720，默认 420 |
| 接入方式 | `ai_assistant_provider` | `workbuddy`（默认）/ `gateway` |
| WorkBuddy：默认模型 / 指定会话 / 命令行路径 | `ai_assistant_workbuddy_model` / `_session_id` / `_cli_path` | 模型与会话 ID 按严格字符集校验后才进命令行参数；会话留空时首次对话自动创建并回填 |
| 直连：接口地址 / 默认模型 / API Key | `ai_assistant_gateway_base_url` / `_model` / `_api_key` | Key 为密文 |
| 浮窗位置 | `ai_assistant_window_position` | 圆点左上角的屏幕坐标，拖动结束时保存 |

一次保存里任一字段不合法则整次不写。启用时不检查接入配置是否完整，缺什么在发送时由浮窗回复区说明。

## 文件与职责

| 文件 | 职责 |
| --- | --- |
| `index.js` | `createAiAssistant`：设置读写、启用与联动、浮窗显示、对话入口 |
| `settings.js` | 设置的读取、校验与落库；`createSafeStorageSecretStore` |
| `conversation.js` | 一轮对话的状态机：一次只进行一轮；停止保留已出的字，缩回另外清空历史；事件带递增的轮次号，迟到的增量丢弃 |
| `float-window.js` | 透明、无边框、置顶、不进任务栏的窗口；屏蔽本实例的 `setBackgroundColor`（深色模式调度会给所有窗口刷底色） |
| `float-geometry.js` | 纯函数：由圆点位置、形态、尺寸、工作区算窗口矩形与展开方向；位置失效回主屏右下角；回复区上限为工作区高度的 60%，下方不够时整体上移 |
| `stream-parsers.js` | 行分割、NDJSON、WorkBuddy 流解释（增量 → 整条消息 → 最终结果三级回退）、SSE |
| `providers/workbuddy-cli.js` | 每轮起一个 `codebuddy -p` 子进程，提示词走 stdin，工作目录为 `{userData}/ai-assistant/workdir`（专用空目录）；单轮硬超时 120 秒 |
| `providers/openai-gateway.js` | `POST {接口地址}/chat/completions`，`stream: true`，按 SSE 读取 |
| `model-suggestions.js` | 读本机 WorkBuddy 的 `models.json`，给「默认模型」提供建议项 |

浮窗页面在 `src/assistant/`（`assistant.html`、`assistant.css`、`assistant.js`、`preload.js`）：严格 CSP，回复一律按纯文本写入；界面上不出现任何操作提示。交互：点圆点展开；输入后出现回车键，鼠标停 2 秒变关闭键；Esc 在生成中先停止、再按才缩回；空闲计时只有一个，生成中不计时。

## 与其他机制的关系

- **内存准入**：WorkBuddy 子进程按仓库规则登记为一次重活动（`memoryCarrierAdmission`，登记在 `carrier-inventory.json`）。一轮对话期间，低内存模式的任务与带内存画像的任务会排队；有低内存任务在跑时发起对话会被拒，浮窗提示稍后再试。直连接入不起子进程，没有这个影响。
- **退出与升级**：对话不登记为业务操作，不进入退出 / 升级的排空；`will-quit` 与主窗口 `closed` 时由 `disposeBackgroundPresence()` 终止对话并销毁浮窗。
- **IPC**：设置侧 `ai-assistant:*` 六个通道走主窗口的 preload；浮窗侧 `assistant-window:get-config / send / cancel`（应答）与 `layout / drag / collapse`（单向）、推送 `assistant-window:event` 走浮窗自己的 preload，主进程对每个入口校验消息确实来自浮窗。`send` 立即返回受理结果，回复经推送到达。两个 preload 的通道并集等于主进程清单（`archive-task-policy-registry.test.js`）。

## 验证入口

- 单测：`tests/unit/main-process/ai-assistant/*.test.js`、`providers/*.test.js`（其中 `workbuddy-cli.test.js` 用 `tests/fixtures/fake-codebuddy.js` 走真实子进程）。
- 渲染生命周期：`node scripts/test-renderer-lifecycle.js ai-settings`、`node scripts/test-renderer-lifecycle.js assistant-window`。
- 集成：`node scripts/integration/ai-assistant-pipeline.js`（真实主库 + 真实子进程 + 本机 HTTP 流式服务）。
- 未做：WorkBuddy 真实联调（`knowledge/backlog.md` B214）、Windows 实机验收（B215）。流式事件格式、`.cmd` 垫片启动方式以实测为准。
