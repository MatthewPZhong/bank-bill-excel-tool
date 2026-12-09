# Spec — AI助手浮窗迭代：定高对话框、Markdown、浮窗颜色、右键菜单与聊天记录

> status: implemented（未合入 release；验证结果与未验证项见 §9.3）
> owner: pzhong1212
> created: 2026-12-09
> updated: 2026-12-09
> 目标版本：v3.2.27（暂定，发版时按 weekly-release 调整）
> 适用分支：feat/ai-assistant-chat-enhancements
> 分支基线：标签 `v3.2.26`（`5b810633`）
> 依据：用户 2026-12-09 的 8 条需求与逐条确认；前序 spec `changes/v3.2.26/feat/ai-assistant-floating-window/spec.md`
> 格式来源：`changes/v3.2.26/feat/ai-assistant-floating-window/spec.md`（其格式来自 `changes/templates/spec.md`）

## 1. 背景

- v3.2.26 上线的 AI助手浮窗用下来，用户提出 8 项调整：
  1. 默认宽度改窄；
  2. 颜色可自定义；
  3. 对话框高度固定且可设置；
  4. 右键菜单与本次运行的聊天记录；
  5. 鼠标停 1 秒显示关闭键；
  6. 首问也显示在对话框里；
  7. 回复按 Markdown 显示；
  8. 等待圆点缩小一半。
- 其中三项推翻了 v3.2.26 的既定决策（A4、A7、§3.3「Markdown 渲染」），一项放宽了「对话不保留」的边界（见 §3.4）。

## 2. 代码现状（必须有出处）

- 设置读写：`src/main-process/ai-assistant/settings.js`。
  - `LIMITS`、`KEYS`、`createAssistantSettings`；`app_settings` 是自由键值表，新增键不需要迁移。
- 窗口矩形：`src/main-process/ai-assistant/float-geometry.js`。
  - `computeBounds`、`maxReplyHeight`。v3.2.26 中回复区上限为工作区高度的 60%（`MAX_REPLY_HEIGHT_RATIO`）。
- 浮窗页面：`src/assistant/assistant.js`。
  - v3.2.26 的回复区按内容量请求窗口高度；首问不进回复区；回复用 `textContent` 按纯文本写入。
  - 关闭键：鼠标停在回车键上 2 秒变 ×（`hoverCloseMs`）。
  - 等待圆点直径为胶囊高度的 1/2（`assistant.css`）。
- 对话状态机：`src/main-process/ai-assistant/conversation.js`。发给模型的历史只在内存，缩回即清（`reset`）。
- 浮窗窗口：`src/main-process/ai-assistant/float-window.js`。没有右键菜单，也没有拦截导航。
- IPC 闭合清单：`tests/unit/main-process/archive-task-policy-registry.test.js`。
  - 要求 `src/main.js` 的通道与策略登记、各 preload 的通道精确一致。
- 设置页：`src/renderer/dialogs/ai-settings.js`。
  - `assistantFieldRow`、`ASSISTANT_NUMBER_FIELDS`、按字段合并的保存队列。
  - 架构登记（`architecture/boundaries.json` 的 `renderer-dialog-ai-settings`）只允许调用现有的 `saveSettings` 等接口。

## 3. 目标

### 3.1 用户需求（2026-12-09 原文要点）

1. 边框宽度默认值变更为 280px。
2. 支持自定义颜色，用调色盘调节。
3. 弹出的对话框固定上下宽度，可自定义上下宽度。
4. 右键浮窗显示「聊天记录」「关闭」两项；「聊天记录」弹框显示本次运行内所有聊天的对话内容。
5. 鼠标在浮窗上停止 1s 后显示关闭键。
6. 首次的问题也显示在对话框内。
7. 返回内容疑似 .md 格式，需要做显示转换。
8. 等待期间浮动的「……」图标过大，直径缩小到当前的一半。

### 3.2 已确认决策（用户，2026-12-09）

| # | 问题 | 决定 |
| --- | --- | --- |
| D1 | 对话框形态 | 回车后仍先显示与胶囊等大的等待条（浮动圆点）。**开始出字时**弹出固定高度的对话框，首问（浅色）与回复一起显示；追问直接显示在框内。 |
| D2 | 关闭键 | 展开后鼠标在浮窗上**静止 1 秒**，回车键的位置显示 ×（没有输入时也显示）；鼠标一动或继续打字即恢复。取消 v3.2.26「停在回车键上 2 秒变关闭键」。 |
| D3 | 右键【关闭】 | 关掉 AI助手，与托盘取消勾选相同：写库为未启用、收起浮窗、刷新托盘；设置页回到窗口时重读。 |
| D4 | 颜色范围 | 调色盘改浮窗底色（圆点、胶囊、对话框共用），保留玻璃质感；文字与图标按底色深浅自动切换深色 / 浅色；默认白色，附【恢复默认】。 |

### 3.3 实现采用的默认值与假设（低影响，可改）

| # | 内容 |
| --- | --- |
| B1 | 「边框宽度」即胶囊宽度：默认 420 改为 **280**，范围仍为 280–720。已保存过宽度的用户不受影响。 |
| B2 | 「上下宽度」即对话框高度：新设置项「对话框高度（px）」，**160–960，默认 320**。实际高度还要收进所在屏幕的工作区（工作区高 − 圆点 − 间隔），取消 v3.2.26 的「工作区高度 60%」上限。 |
| B3 | 等待圆点直径由胶囊高度的 1/2 改为 **1/4**，间距同比缩小（dot × 0.07）。 |
| B4 | Markdown 只做常见写法的安全子集，一律用 `createElement` / `textContent` 建节点、不用 `innerHTML`。<br>回复里的 HTML 按文字原样显示，只有 `<br>` 转为换行。<br>链接不可点击，显示文字加浅色地址；图片只显示「[图片：替代文字]」。<br>不加载任何外部资源。 |
| B5 | 【聊天记录】是独立的普通窗口（有标题栏，可缩放，默认 560×640，最小 360×320），在浮窗所在屏幕居中；只读。<br>按「每次展开到缩回」分组，组头标「M月D日 HH:mm」，每条标「HH:mm」。<br>生成中的一条先显示问题与「……」，结束后补上回答；停止的标「（已停止）」，出错的显示原因。 |
| B6 | 聊天记录总量上限 **1,000,000 字 / 500 条**，超出从最早的一条丢起（正在生成的最新一条总是保留），顶部说明「更早的记录超出上限，已不保留」。 |
| B7 | 右键菜单固定两项，不附加复制 / 粘贴（键盘快捷键照常可用）。右键菜单在圆点、胶囊、对话框上都可弹出。 |
| B8 | 静止判定：鼠标抖动 4 px 以内不算移动。打字解除 × 之后，鼠标再动过、停下才重新计时（只停下打字不出现 ×）；滚轮解除 × 并重新计时。点开圆点时鼠标就停在浮窗上，从展开起计时。 |
| B9 | 没被受理的提问（被拒、忙）：对话框不留这一问，只显示原因，内容放回输入框；下次发送时把原因撤掉（每次只保留最近一条）。<br>撤掉后框里没有内容时，下一问回到等待条。这条把 v3.2.26 中「没被受理的追问不留在回复区」扩展到首问。 |
| B10 | 配色可读性：正文与底色对比度至少 4.5:1，次要文字至少 3:1，图标至少 1.8:1，错误文字至少 3:1。<br>常规文字色达不到时（饱和的中间色）改用纯黑 / 纯白；次要文字等不够时逐步向正文颜色收拢。<br>默认白色时配色与 v3.2.26 逐项相同。 |
| B11 | 调色盘拖动时即时保存，浮窗随之变色。<br>保存按字段排队合并：保存中再拖动，只保留最新的颜色；与排队中、保存中、已保存的颜色相同时不提交，关闭调色盘不会重复保存。<br>恢复默认保存空串，读出为 `#ffffff`。 |

### 3.4 与 v3.2.26 决策的对照

| v3.2.26 | 本次 |
| --- | --- |
| 3.1 第 4 条：胶囊宽度默认 420 | 默认 280（B1） |
| 3.1 第 5 条：等待圆点直径为胶囊高度的 1/2；回复超出时向下延伸为圆角矩形 | 圆点 1/4（B3）；出字后直接弹出定高的对话框，内容多了在框内滚动，不再随内容增高（D1、B2） |
| 3.1 第 6 条：追问空一行显示 | 每轮之间用间距分隔，不再按原样保留空行（回复由 Markdown 分段） |
| 3.1 第 7 条：鼠标停在回车键 2 秒变关闭键 | 鼠标在浮窗上静止 1 秒，回车键位置显示 ×（D2、B8）；Esc 行为不变 |
| A4：首个问题不进回复区 | 首问与回复一起显示（D1） |
| A5：回复区最大高度为工作区的 60% | 对话框高度由设置决定，只受工作区可用高度限制（B2）；下方不够时整体上移的规则不变 |
| A7：回复按纯文本显示，不渲染 Markdown / HTML | 按 Markdown 安全子集显示，HTML 仍不解析（B4） |
| A11：玻璃质感为半透明白 | 半透明的用户底色（D4），默认白色时不变 |
| §3.3「明确不做 Markdown 渲染」 | 撤销 |
| §3.3「明确不做对话历史持久化」、README「对话不保留」 | **放宽**：本次运行内的问答另留一份在**主进程内存**，只给【聊天记录】窗口显示；不落盘、不进日志、不发给模型，退出应用即清。发给模型的上下文仍是缩回即清（直连接入），与 v3.2.26 相同 |

### 3.5 范围

- 必做：3.1 全部。
- 明确不做：
  - 聊天记录持久化、导出、搜索、复制按钮；
  - 右键菜单其他项；
  - Markdown 的 HTML 块、脚注、数学公式、语法高亮；
  - 可点击的链接、加载图片；
  - 文字颜色、透明度单独设置。

## 4. 功能点

### 4.1 设置（设置 → AI设置 → AI助手）

- 「胶囊宽度」下新增两行：
  - 「对话框高度（px）」：数字框，规则同其他数字框，越界时提醒「请输入 160–960 的整数」；
  - 「浮窗颜色」：调色盘 +【恢复默认】，默认色时隐藏【恢复默认】。
- 颜色一行的单位位置留空，色块与数字框右缘对齐。
- 新键：
  - `ai_assistant_reply_height`：160–960，默认 320；
  - `ai_assistant_color`：`#rrggbb` 小写；空串表示默认白色。
- 主进程校验颜色：只认字符串；`null`、`undefined`、空白串表示恢复默认；其余写法拒绝，提示「颜色无效」。
- 调色盘与【恢复默认】都只用现有的 `saveSettings`，`allowedApiFields` 不变。
- 验收标准：
  - 新键写入真实主库，重开后读回；
  - 默认值为 280 / 320 / `#ffffff`；
  - 拖动调色盘时浮窗即时变色，设置弹窗在保存未完成时不能关闭。

### 4.2 浮窗

- **等待条**：回车后显示与胶囊等大的等待条，六个圆点直径为胶囊高度的 1/4；这时不显示问题。
- **定高对话框**：
  - 首个增量到达时弹出，高度为 `max(圆点, min(设置的高度, 屏幕放得下的高度))`。
  - 首问以浅色显示在回复上方；追问直接排在框内，等待时显示「……」。
  - 内容超出时在框内滚动并跟到底部；用户往上翻看时不拉回。
  - 框已弹出后不再请求调整窗口，同样的布局请求只发一次。
- **Markdown**：
  - 块级：标题、段落（单个换行即换行）、``` / ~~~ 代码块（流式中没闭合时按代码显示到末尾）、引用、有序 / 无序 / 嵌套 / 任务列表、分隔线、表格（可对齐，横向滚动）。
  - 行内：代码、粗体、斜体、删除线、链接、图片、`\` 转义、`<br>`。
  - 流式时按块的源文本复用没变的节点，只重建尾部变化的块；结果与整段渲染一致。
- **关闭键**：见 D2、B8。点 × 与原关闭键相同：生成中先停止，再缩回。
- **配色**：
  - 主进程在页面加载完成、读取配置和保存颜色时下发 `theme`。
  - 页面只写入白名单内的 13 个 CSS 变量，含 `url(` 的值、超长的值一律不用。
- **裁剪**：对话框文字总量上限仍为 300000 字，按每轮原文计；超出从最早一轮丢起，当前一轮不丢。
- 验收标准：见 §9.3 生命周期用例。

### 4.3 右键菜单

- 在浮窗的 `webContents` 上监听 `context-menu`，用调用方注入的 `popupMenu(template, window)` 弹出 Electron 菜单。
  - 菜单项为【聊天记录】【关闭】。
- 菜单不经过任何 IPC 通道，页面也不能自行触发。
- 浮窗与聊天记录窗口都拦截 `will-navigate`，打开新窗口一律拒绝（防止拖入链接或文件把页面导航走）。

### 4.4 聊天记录

- **主进程**：
  - `chat-log.js` 在每轮开始、结束时（`conversation.js` 的 `onTurnStarted / onTurnFinished` 钩子，出错被隔离）记一条：`{ id, conversationId, startedAt, endedAt, question, answer, status, message }`。
  - `status` 取 `pending / completed / cancelled / error`。
  - 缩回、换会话、页面重新加载、关闭时另起一段（`resetConversation()` 收口）。
- **窗口**：`history-window.js` 创建或复用窗口，`ready-to-show` 后显示并置前。
  - 页面加载完成（含重新加载）时推一次快照，之后逐条推送 `upsert / trim`。
  - AI助手销毁时一并销毁，否则 Windows 上主窗口关闭后应用不退出。
- **页面**：`src/assistant/history.*`。
  - preload 只暴露 `assistantHistoryApi.onEvent`（`assistant-history:event`），没有 invoke / send。
  - 问题按纯文本显示，回答走 `markdown.js`。
  - 深浅色跟随 `prefers-color-scheme`（应用的定时深色模式会设置 `nativeTheme.themeSource`）。
  - 严格 CSP，与浮窗相同。

## 5. 影响范围

- **主进程**：
  - `src/main-process/ai-assistant/`：改 `settings.js`、`float-geometry.js`、`float-window.js`、`conversation.js`、`index.js`；新增 `appearance.js`、`chat-log.js`、`history-window.js`。
  - `src/main.js`：新增 `popupMenu` 与 `historyWindowOptions` 两处注入。
- **页面**：
  - `src/assistant/`：改 `assistant.html / .css / .js`；新增 `markdown.js / .css` 与 `history.html / .css / .js`、`history-preload.js`。
- **设置页**：`src/renderer/dialogs/ai-settings.js`、`src/styles-gemini-extra.css`。
- **IPC**：
  - 不新增 `ipcMain.handle` 通道，也不改策略登记。
  - 聊天记录只有主进程推送的 `assistant-history:event`。
  - IPC 清单测试新增一条断言：聊天记录页面的 preload 没有任何 invoke。
- **兼容性**：
  - 已保存过胶囊宽度的用户不变。
  - 没保存过的用户：浮窗展开后从 420 变窄为 280。
  - 回复从纯文本改为 Markdown，含 `*`、`#`、`|` 等符号的普通文字可能被当作格式显示。
- 无数据迁移。

## 6. 技术决策

- **右键菜单不走 IPC**：用 `webContents` 的 `context-menu` 事件加主进程菜单。
  - 理由：保持「主进程 IPC 闭合清单」这一不变量；页面无法伪造「关闭」。
- **聊天记录只由主进程推送**：页面没有任何调用入口。
  - 理由：记录里是对话原文，入口越少越好；窗口重新加载时由主进程重推快照。
- **聊天记录与模型历史分离**：`chat-log.js` 与 `conversation.js` 的 `history` 互不相干。
  - 缩回仍清空发给模型的上下文，聊天记录只另起一段。
- **Markdown 自写**：不引入依赖（项目约束：不加无关依赖）。
  - 块级与行内解析都做线性扫描保护（链接文字与地址的扫描长度上限、嵌套深度上限）。
  - 10 万字的病态输入约 95 毫秒。
- **配色由主进程计算**：`appearance.js` 是纯函数，页面只按白名单写入变量。
  - 理由：页面不做颜色计算，便于单测穷举。
- **对话框定高由页面请求**：主进程仍只收进工作区（`computeBounds`）；`maxReplyHeight` 随 layout 事件下发，页面取较小值。

## 7. 数据 / 状态 / 安全影响

- **新设置键**：`ai_assistant_reply_height`、`ai_assistant_color`。
- **聊天记录**：
  - 只在主进程内存，不写主库、不写文件、不进日志，不发给任何模型服务；退出应用即清。
  - 日志只记「聊天记录未能打开 / 显示」等事件与错误类别。
- **发送范围**：不变，见 v3.2.26 §7。
- **页面安全**：
  - Markdown 不产生 `a`、`img`、`script`、`iframe` 元素；
  - 两个页面均为 `default-src 'none'; script-src 'self'; style-src 'self'`；
  - 主题变量拒绝 `url(`。
- **回滚**：
  - 把对话框高度、颜色改回默认即可恢复大部分观感；
  - 首问显示、Markdown、右键菜单、聊天记录没有开关，需回退版本。

## 8. 待澄清问题

- [ ] **Windows 实机**：右键菜单的弹出位置与样式、调色盘（系统颜色对话框）与即时变色、聊天记录窗口的标题栏 / 缩放 / 深色、静止 1 秒出 × 在非活动窗口上的表现。并入 B215。

## 9. 实现记录

### 9.1 偏离

- 无。用户确认的四项与计划中的默认值均按原样实现；B8–B11 是实现中补充的细节，已列入 §3.3。

### 9.2 实现中查出并修正的问题

- `normalizeColor` 把数组 `['#ffffff']` 当成合法颜色（数组隐式转为字符串）。已改为只认字符串，设置校验同步修改并补用例。
- 饱和的中间色可读性不足：例如 `#3377ff` 上正文对比度只有 3.65，次要文字只有 2.43。
  - 已改为常规文字色不够时用纯黑 / 纯白，次要文字等向正文颜色收拢。
  - 单测按每通道步长 15（各 18 级，共 5832 种底色）穷举 RGB，各项对比度均达标。
- 调色盘关闭（`change`）时会再提交一次相同的颜色。已按「排队中 / 保存中 / 已保存」去重。
- 真实应用目测查出：一次粘贴一长段到空输入框时，末尾几个字被裁在框外，直到下一次按键。原因是回车键随输入出现、输入框变窄后，浏览器不会再把光标滚回框内。v3.2.26 已有，胶囊默认改为 280 后更常见。
  - 已改为回车键出现时、光标在末尾的话把输入框滚到末尾（`assistant.js` 的 `refreshActionKey`）。
  - 生命周期用例把胶囊限定为 280 宽后复现（修复前失败、修复后通过）；真实应用复测见 `evidence/live-02-typed.png`。

### 9.3 验证

| 类别 | 运行内容 | 结果 |
| --- | --- | --- |
| 单测 | `tests/unit/main-process/ai-assistant/` 下的 settings、appearance、float-geometry、float-window、conversation、index、chat-log、history-window | 全部通过 |
| 单测 | `tests/unit/assistant/markdown.test.js`、`history-preload.test.js` | 全部通过 |
| 单测 | `tests/unit/main-process/archive-task-policy-registry.test.js` | 全部通过 |
| 渲染生命周期 | `node scripts/test-renderer-lifecycle.js ai-settings` | 34/34 |
| 渲染生命周期 | `node scripts/test-renderer-lifecycle.js assistant-window` | 19/19 |
| 渲染生命周期 | `node scripts/test-renderer-lifecycle.js assistant-history` | 5/5，新增 |
| 集成 | `node scripts/integration/ai-assistant-pipeline.js` | 12/12，较 v3.2.26 新增 2 例 |

集成测试用真实主库读回新键与默认值；在临时目录全部文件（含主库与 WAL）中逐字节搜索问答原文，均未出现；日志同样不含；重启后聊天记录为空；右键【关闭】联动主库与托盘。

- **全量门禁**（2026-12-09，worktree 内依次执行，等同 `npm run release-check` 各段）：`npm run lint` 通过；`npm run check:architecture` 通过（解析 671/671）；`npm run smoke` 通过；`npm run test:unit` 10524/10528（4 个为原有跳过，失败 0）；`npm run test:integration` 全部 101 个脚本通过，按惯例回写 `rules/integration-test-policy.md` §七（ai-assistant-pipeline 10→12，renderer-lifecycle 611→621）。
- **真实应用目测**（2026-12-09，macOS 开发版，临时数据目录，真实 Main + Preload + Renderer + 浮窗 + 聊天记录窗口；WorkBuddy 接入走假命令行；右键菜单只把原生弹出换成记录）：19 项检查全部通过——圆点窗口 72×72；胶囊窗口宽 304（280 + 阴影边距）；粘贴长问题后末尾可见；等待圆点 12×12；出字后窗口高 400（对话框 320）；首问与 Markdown；追问的省略号；静止约 1 秒出 ×（真实输入事件，1px 抖动不算动），一动即恢复；右键两项；聊天记录窗口（标题、居中、复用、深色）；设置页默认值与调色盘即时变色；右键【关闭】写库为未启用。退出后在临时目录 49 个文件里逐字节搜索问答原文均未出现，工作目录为空。截图见 `evidence/live-*.png`。
- 目测查出的粘贴裁字问题已修复（§9.2）。修复只改了 `src/assistant/assistant.js` 一处，之后复跑：`npx eslint`（改动文件）通过；`node scripts/test-renderer-lifecycle.js assistant-window` 19/19（新断言加在已有用例里，用例数不变）；真实应用目测 19/19。全量门禁的结果是修复前的。
