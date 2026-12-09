# 应用后台、托盘与开机自启动（现行说明）

v3.2.26 起，「设置 → 通用设置」提供两个勾选框：「开机自启动」（默认不勾选）、「开启应用后台」（默认勾选）。后台开启时有托盘图标，点主窗口 × 是隐藏到托盘而不是退出。需求与决策见 [spec](../../../changes/v3.2.26/feat/ai-assistant-floating-window/spec.md) §4.1、§4.2；本文只说明现行结构与维护入口。

## 行为

- **开启应用后台**：主库设置 `general_background_enabled`，缺省视为开启，只有存了 `'0'` 才是关闭（升级后的老用户默认即为开启）。勾选即建托盘，取消即销毁托盘。取消时 [AI助手](../ai-assistant/README.md) 的启用开关与后台开关在同一事务里写入（`AppDatabase.setSettings`），写不进去则两个开关、浮窗、托盘都保持原状；提交成功后才收起浮窗、撤掉托盘，撤托盘前把正隐藏在后台的主窗口显示出来（否则没有任何入口）。
- **托盘**：应用自身图标（`src/main.js` 的 `loadTrayIcon` 逐个候选文件取第一个能读出图像的：Windows 用 `.ico`，macOS 读不了 `.ico` 落到 `.png` 并缩到 18px）；双击弹出主窗口；右键菜单「打开主窗口」「AI助手」（勾选项，与 AI设置 里的启用开关是同一个状态）「退出」。【退出】就是 `app.quit()`，走现有退出清理全流程；被升级安装等过渡期拦下时显示主窗口。
- **点 × 是否隐藏**：只看托盘是否存活、是否已在退出流程（`close-policy.js` 的纯函数），不看设置值——托盘没建出来时不会把窗口藏到找不回来。不隐藏时原样交给 `src/main.js` 的 `handleMainWindowClose`。
- **开机自启动**：状态以系统登记为准（`getLoginItemSettings`），不存数据库；只在用户勾选时写入。安装版登记当前可执行文件，便携版登记 `PORTABLE_EXECUTABLE_FILE`，开发版不支持（勾选框禁用并说明）。登记时带启动参数 `--background-launch`：由它拉起且后台已开启时，主窗口不显示，直接进托盘。
- **不启用的运行方式**：打包 canary、界面预览截图（`APP_CAPTURE_PATH`）、启动测量（`APP_STARTUP_MEASURE_AUTO_QUIT=1`、`APP_STARTUP_METRICS_PATH`）下不建托盘、不建浮窗、不登记自启动——否则这些流程里的关窗会变成隐藏而等不到退出。

## 文件与职责

| 文件 | 职责 |
| --- | --- |
| `index.js` | `createAppBackground`：读写设置、建 / 销托盘、自启动读写、启动时是否显示主窗口、点 × 是否隐藏 |
| `close-policy.js` | 纯函数：`shouldHideMainWindowOnClose`、`isBackgroundRuntimeAllowed` |
| `tray-controller.js` | 托盘与右键菜单；菜单装配失败时销毁托盘并按创建失败处理（不留没有「退出」入口的托盘） |
| `login-item.js` | 开机自启动的登记与查询、是否由自启动拉起 |

Electron 的 `Tray`、`Menu`、`app` 都由 `src/main.js` 注入，模块本身不 `require('electron')`，构造时不调用 Electron。

## 与 `src/main.js` 的接缝

- 主窗口 `close` 挂的是 `handleMainWindowCloseRequest`（先问 `appBackground.shouldHideOnClose`，否则委托给未改动的 `handleMainWindowClose`）。后者有沙箱测试执行其源码，不要往里加新标识符。
- 托盘与浮窗在 `whenReady` 里 Billflow 启动之后创建；主窗口 `closed`、`will-quit`、`handleStartupFailure` 都调用 `disposeBackgroundPresence()` 销毁，保持「窗口全关即退出」的含义。
- IPC：`general-settings:get`、`general-settings:set-background-enabled`、`general-settings:set-launch-at-login`，登记在两张策略登记表里（读取为只读查询，其余为界面设置类）。

## 验证入口

- 单测：`tests/unit/main-process/app-background/*.test.js`（关窗决策全部状态组合、总闸各条件、三种分发类型的自启动、托盘菜单、联动）。
- 渲染生命周期：`node scripts/test-renderer-lifecycle.js general-settings`。
- 集成：`node scripts/integration/ai-assistant-pipeline.js`（真实主库上的默认值、联动与读回）。
- Windows 实机验收未做，见 `knowledge/backlog.md` B215。
