# Spec — v3.2.26 外观设置：动态背景特效

> status: in-progress
> created: 2026-12-08
> updated: 2026-12-08
> 目标版本：v3.2.26
> 适用分支：`feat/dynamic-background-effect`
> 分支创建基线：`v3.2.25` 正式标签 → `35cba8c679ef675fa99889dd0db982e91e018cc6`
> 格式参考：`changes/v3.2.17/feat/appearance-dark-lightness/spec.md`
> 依据：`changes/v3.2.17/feat/appearance-dark-lightness/spec.md`、`techdoc.md`（设置项沿用同一条链路）

## 1. 背景

用户需求（2026-12-08）：

> 想把这个动态背景应用在我这个软件上，在外观设置栏里新增一个勾选框“动态背景特效”，默认为勾选。仅夜间模式下生效。勾选后，鼠标移动到主页面的功能框外即可以触发这个特效。特效的字符颜色为#FF79C6。

参照对象是 Claude Desktop Code 栏新会话页曾短暂出现的动态背景：一片发光的代码字符，随鼠标泛起涟漪。

## 2. 已确认决策（用户，2026-12-08）

| 编号 | 决策 |
| --- | --- |
| D1 | 涟漪形状为圆形，与参照的原特效一致（最初选爱心形，用户实测后于同日改回圆形） |
| D2 | 鼠标不动或停在功能框内时，背景常驻一层很淡的流动字符；鼠标在功能框外移动时再叠加明亮涟漪 |
| D3 | 设置页沿用现有开关行样式（与「启用定时深色模式」一致），下方一行说明 |

## 3. 功能规则

### 3.1 设置项

- 【设置 → 外观设置】「深浅度调节」下方新增开关「动态背景特效」，说明文字「仅深色模式下生效：鼠标移到主页面功能框外时，背景字符泛起涟漪。」
- 默认勾选；升级用户未保存过该项时同样按勾选处理。切换即保存，无需另点保存；保存失败在外观设置的错误区提示原因，勾选状态恢复为已保存值。
- 其他外观设置（定时、深浅度）保存进行中时暂不可切换；连续切换只保存最后一次的值。

### 3.2 生效条件

同时满足才显示：已勾选、页面当前为深色（含深浅度调节的深色预览）、外观设置已加载。浅色模式下不显示，也不占用资源。

### 3.3 画面

- 字符颜色 `#FF79C6`，等宽代码字符按固定网格铺满窗口，垫在主页面底色之上、全部内容之下；功能框不透明，字符只在功能框之外的空隙可见。
- 常驻层：很淡（不透明度约 0.04–0.3），缓慢明暗流动，零星闪烁。
- 涟漪：以鼠标位置为圆心的圆环向外扩散并淡出，最大半径约 190px，约 1.6 秒消失；被点亮的字符带辉光并快速跳变。

### 3.4 触发口径

- 鼠标在主页面移动、且不在以下区域内时触发：模块功能框（`.control-board`）、顶部标题栏、模块切换、左下角工具按钮、任何弹窗。
- 节流：相邻两道涟漪至少间隔 140ms 且鼠标位移至少 36px；同时最多 10 个。
- 点击不额外触发。

### 3.5 暂停

窗口隐藏/最小化、窗口失焦、有弹窗打开时暂停动画并保留最后一帧，期间鼠标移动不触发；恢复后继续。只有常驻层时约 12 帧/秒，有涟漪时跟随屏幕刷新。

## 4. 数据与接口契约

| 项 | 约定 |
| --- | --- |
| 存储 | 主 SQLite `app_settings`，键 `dark_mode_dynamic_background`，值 `'1'` / `'0'`；缺失或其他取值读回 `true`，读取不改写原记录；首次保存前不写默认键。无迁移 |
| 快照 | 调度器快照新增 `dynamicBackgroundEnabled`（布尔），随 `app:get-info` 与 `settings:dark-mode-schedule-changed` 下发；变化时 `themeRevision` 递增 |
| IPC | `settings:set-dynamic-background`（入参布尔）；返回 `{ status: 'ok', ...快照 }` 或 `{ status: 'failed', message }`；先落库成功再发布 |
| Preload | `desktopApi.settings.setDynamicBackground(enabled)` |
| 任务策略 | 新通道登记为 `ui-navigation` 排除项（不进归档/批量） |

渲染层：缺少 `dynamicBackgroundEnabled` 的快照沿用当前值；携带非布尔值的快照整份拒收。

## 5. 实现要点

- 设置链路逐层对应 v3.2.17 深浅度：`src/shared/dark-mode-schedule.js` → `settings-repository.js` / `database.js` → `dark-mode-scheduler.js` → `main.js` → `preload.js` → `renderer-dark-mode.js`。
- 特效在新文件 `src/renderer/dynamic-background.js`：Canvas 2D，不读 `desktopApi`、不发 IPC；纯函数（字符取值、涟漪亮度、常驻亮度、触发判定、节流）与运行时（`create` → `setActive` / `dispose`）分开，便于单测。
- 应用壳在深色模式控制器的 `onChange` 里按 3.2 的条件调用 `setActive`；随 `shellAbort` 释放。
- 画布 `position: fixed; z-index: -1`，启用时给 `#appShell` 加 `has-dynamic-background`（`isolation: isolate`），不改现有元素的层叠次序。
- 预览截图（`previewCapture`）时不启用，截图保持静态。

## 6. 不做

- 不跟随操作系统「减少动态效果」，以应用内开关为准。
- 浅色模式不显示；不提供颜色、形状、强度的自定义。
- 不改动自定义背景颜色/图片的现有行为。

## 7. 验收

1. 全新数据目录启动，深色时段内：主页面功能框外可见淡粉色字符；鼠标在框外移动出现圆形涟漪，移入功能框后不再产生新的涟漪。
2. 取消勾选后背景立即恢复纯深色；重启后保持未勾选。重新勾选后恢复。
3. 浅色模式下无论是否勾选都不显示。
4. 打开设置等弹窗时背景静止；关闭后恢复流动。
5. 模块切换菜单、左下工具按钮、弹窗、标题栏的显示与点击不受影响。
6. `npm run lint`、`npm run check:architecture`、相关单测与 `scripts/integration/dark-mode-schedule-settings.js`、`renderer-lifecycle.js` 通过。
