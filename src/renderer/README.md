# Renderer 现行边界

从根 [AGENTS.md](../../AGENTS.md) 进入本页。设计合同见 [G3 Spec](../../changes/v3.2.10/codex/v3.2.10-renderer-boundaries/spec.md) / [TechDoc](../../changes/v3.2.10/codex/v3.2.10-renderer-boundaries/techdoc.md)，实现、验证及集成分别以 [实施记录](../../changes/v3.2.10/codex/v3.2.10-renderer-boundaries/implementation-notes.md) 为准。本页描述功能分支当前代码，不代表已经发布。

## 应用壳与领域控制器

[renderer.js](../renderer.js) 只装配依赖并持有应用窗口、模块菜单、背景与更新状态。[module-router.js](module-router.js) 冻结 10 个模块注册项，统一导航、面板显示和设置持久化；导航自身不读领域状态。所有生产控制器接收自己的 panel、窄 API 及命名 UI 服务，不能接收或反向读取应用总 state/elements/API。

| 所属模块 | 领域事实与实际入口 |
| --- | --- |
| 网银账单 | [controllers/statement.js](controllers/statement.js)：模式、导出就绪、手工余额提示、导入/导出反馈；配置通过只读快照及订阅获取 |
| 新开账户 | [controllers/new-account.js](controllers/new-account.js)：行 WeakMap、币种选择、表单与生成/导出状态 |
| 资金对账 | [controllers/bank-statement.js](controllers/bank-statement.js)：银行/网关模式、进度、批量导入摘要及结果展示 |
| 对账单修复 | [controllers/recon-id-fix.js](controllers/recon-id-fix.js)：场景选择、类别、结果与导出反馈 |
| 前置资金 / 重复入金 / VCC 业务计算 | [pre-fund](controllers/pre-fund.js)、[duplicate-inbound](controllers/duplicate-inbound.js)、[vcc-op-calc](controllers/vcc-op-calc.js)：各自会话摘要、月份、busy 与领域命令 |
| Position / VCC 财务 OP | [renderer-position-reconciliation.js](../renderer-position-reconciliation.js)、[renderer-vcc-financial-op.js](../renderer-vcc-financial-op.js) 接入同一 host 与 enter/leave/dispose；Position 自 v3.2.34 起承载「平盘订单销账处理」：工厂只用传入的 `positionRecon` api，主面板五个入口，弹窗有导入文件、选择渠道分工、对账账期设置、结果确认、配置/数据管理（标题旁两个页签），特征值与自定义规则在弹窗内就地编辑。v3.2.37 起另有「平盘资金性质校验」：主文件里每个功能一份描述（文案、接口、确认框内容、配置页、数据管理栏目），外壳共用，`state.feature` 记着当前状态属于哪个功能，换功能时清空重读；它的描述在 [renderer-position-fund-nature.js](../renderer-position-fund-nature.js)，不读 `desktopApi`，由主文件把取数与弹窗函数传进去。v3.2.38 起另有「平盘对账数据匹配」，描述在 [renderer-position-data-matching.js](../renderer-position-data-matching.js)，接法相同；它与销账共用的配置骨架、特征值表单在 [renderer-position-config-form.js](../renderer-position-config-form.js)，已确认后【导出文件】由外壳弹出文件清单（描述里的 `exportNotes`）。功能下拉最后一项只提示后续开放 |
| Amazon Inbounds单管理 | [renderer-amazon-inbounds.js](../renderer-amazon-inbounds.js)：主面板四个按钮、两步汇率弹窗与数据管理三栏，接入同一 host 与 enter/leave/dispose |
| 线下调拨单制作 | [renderer-offline-allocation.js](../renderer-offline-allocation.js)：主面板、导入确认与数据管理两栏；模板管理、映射、账户映射弹窗在 [dialogs/offline-allocation.js](dialogs/offline-allocation.js)，复用网银映射弹窗的四个子弹窗，函数由 `renderer.js` 逐个注入 |

v3.2.20 起业务OP数据核对、月度Pending数据核对、收单单据币种校验、月度银行对账单BU回填校验已下线，对应控制器、面板与 Preload 命名空间均已删除。`.pending-board`、`.acquiring-bill-currency-board`、`pending-import-month-picker` 等类名仍被重复入金匹配、VCC 业务计算与 VCC 财务 OP 共用，保留不改名。

各控制器实现 `enter/leave/invalidate/dispose`。同域重复导航不重绑事件；leave 先检查自己拥有的弹窗，blocked 时不改变当前模块、面板或持久化。通过后推进页面代次，旧读取不能覆盖新访问。离页不等于取消 Main 写入；已提交动作按 Main 结算并按域重读。尚未提交的 Position 导入 token 仍按原取消合同释放。

现有 Preload 的窗口最大化订阅现返回只移除自身监听的清理函数，和其他订阅一致；保持原频道/参数/payload及旧忽略返回值的调用兼容。控制器/壳在 dispose 退订；旧回调还保留 disposed 屏障。

VCC OP 每次实际 scan 前撤销旧保存资格，以独立扫描对象及跨导航操作锁绑定F1、统计与F2。未确认的后台扫描不能恢复旧F2；已确认来源在重入、打开F2及save前通过既有computeAmounts探测漂移，保存仍只传beginOp。月份/金额/逐文件核对值不充当不可变文件身份；该IPC还会产生Main Task/活动日志，真实产品验收单独记录。F2将本地提交锁与域关闭资格合并，已销毁视图不接纳迟到DOM更新。

Statement 没有既有的公开 `sessionStatus` IPC。本次保留本窗口已确认的 Main 命令结果；后台成功恢复按钮/反馈，等待选择的结果只保存原 context，用户再次点击原按钮继续，不自动复活旧弹窗、不再发一次导入。未新增恢复 IPC 或猜测磁盘结果。

## 提示框

只解释「这一项是什么、怎么用」的说明收进标签或标题旁的 Tips（见「弹窗入口与权限」），不占页面；确认前必须看到的后果、资金与余额核对、随状态变化的内容、错误与空列表仍直接显示。

弹窗与设置页里直接显示的成段提示统一用 [styles-gemini-extra.css](../styles-gemini-extra.css) 末尾的「公用提示框」：`.notice-box` 默认浅蓝（说明），`data-tone="warning"` 浅黄（需留意），`error` / `success` 同形状换色，`is-inline` 为与开关同一行的紧凑版。间距由使用处自己写，不再单独写边框、底色或文字颜色；深色模式随语义变量切换。

## 公用表单控件

单选下拉框与单行文本框的外观只写在 [styles-gemini.css](../styles-gemini.css) 的「公用表单控件」：36px 高、全圆角、14px 字，聚焦、禁用、失效（`is-stale`）各一套，以设置 → 余额管理「渠道」为准。弹窗里的下拉框直接用 `<select>`；文本框用 `.mapping-text-input`、`.scenario-config-input` 等已有类，没有合适的用 `.form-text-input`。各弹窗与模块只写宽度和排版，不再写高度、圆角、边线、底色或箭头。固定宽度要放得下最长的选项：下拉框左右内边距与边线共占 52px。一次选多项的用 [multi-select.js](multi-select.js)（`window.__multiSelect.createMultiSelect`，样式 `.multi-select*`）：外观与单选下拉框一致，选项列放在弹窗遮罩里、不受内容区裁切；打开时 Esc、点别处、Tab、滚动都只收起选项，再按一次 Esc 才关弹窗。例外：主面板下拉框（`.main-panel-select-control`，48px 高）、多行文本框、下拉面板里的搜索框。例外的下拉框与多选下拉按钮（`.new-account-currency-dropdown-btn`），箭头位置仍与公用外观一致：12px 占位、距右边 12px、垂直居中。

给下拉框定宽度时，要放得下最长的固定选项：左右共占 52px，另按 Windows 字体（Courier New，14px 字每个英文字符约 8.4px、汉字 14px）留文字宽度，只在 Mac 上看会偏窄。界面夹具里用 `layout.useWindowsFont()` 切换字体、`layout.unfitOptions(选择器)` 列出放不下的选项。

## 弹窗入口与权限

- 根创建窗口内唯一 [modal-host.js](modal-host.js) 与 [modal-bridge.js](modal-bridge.js)。host 独占 `#modalRoot` 栈、挂载/移除、owner、关闭资格、焦点与释放；业务不得清空 modalRoot 或直接移除 overlay。
- `openRoot/push/replace/closeOwner` 操作 handle。`push` 指定当前父句柄，子层继承 owner。`canClose` 是同步只读检查，任一 busy 拒绝使普通关闭/替换整次不发生，后继工厂不执行。
- DOM 工厂兼容层用 WeakMap 保存 descriptor；`openModal` 使用延迟工厂，`onMount(handle, scope)` 启动资源，scope 收口监听/计时器及清理。`returnToModal` 只返回仍存活父层，closed 节点不可重挂。
- `handle.closed` 恰好一次结算 submitted/cancelled；disposer 不保存、导出或确认业务。强制 dispose 只用于最终卸载/初始化失败，不能拿来绕过业务 busy。
- [dialogs/app-settings.js](dialogs/app-settings.js) 拥有期限保存队列、批次读取代次及父设置会话。删除子层只持有原 batchId/token，期限保存未结算不得预检/确认，删除提交中祖先不可关闭。v3.2.18 起输入/输出文件保留期限显示在「数据管理」页，队列与保护不变。v3.2.27 起存档设置子页移除，存档位置在存档中心【变更地址】子层：【变更】只选目录，【保存】才迁移，迁移中子层不可关闭。
- [dialogs/linked-table-retention.js](dialogs/linked-table-retention.js) 是「数据管理」页的链接表保留期限区块，由 `renderer.js` 以窄 API `linkedTable.getRetentionSettings/setRetentionDays` 经 `ui.mountLinkedTableRetention` 挂入；自持读取代次与最新意图保存队列，保存未结算时设置弹窗不可关闭。
- [dialogs/ai-settings.js](dialogs/ai-settings.js) 是设置「AI设置」页（v3.2.25，Billflow 自动化），由 `renderer.js` 以窄 API `automation.getSettings/setEnabled/openLog/listBindings/saveBindings` 与 `templates.list`、`statementChannels.list` 装配，经 `ui.mountAiSettings` 挂入设置弹窗。启用状态以 Main 返回为准：每次进入本页重新读取，保存未结算时勾选框不可用、设置弹窗不可关闭，失败时恢复原状态。「银行对照」子层压在设置句柄上，整表提交，提交中拒绝关闭，【返回】放弃未保存的修改。v3.2.26 在同页「自动化」下方增加「AI助手」一节（窄 API `aiAssistant.getSettings/setEnabled/saveSettings/setGatewayKey/newSession/listModels`，未装配时不显示）：输入框点框外即保存，各项排成一条队列逐个提交；数字框填的不是范围内的整数时清空并在框旁显示红色提醒（鼠标不在该输入框上时自动消失），已保存的值不变；API Key 只写不读。
- 「AI设置」页的 AI助手 一节另有两条先后约定：API Key 归属于开始填写时页面上的接口地址（填写之后地址保存失败过就不保存）；【新建会话】排在已发出的指定会话保存之后，进行中不能再改指定会话；已发出、还没返回的那一项在返回前不被重绘回填旧值。
- [dialogs/general-settings.js](dialogs/general-settings.js) 是设置「通用设置」栏（v3.2.26，位于「版本管理」下方），由 `renderer.js` 以窄 API `generalSettings.get/setBackgroundEnabled/setLaunchAtLogin` 装配，经 `ui.mountGeneralSettings` 挂入设置弹窗。两个勾选框共用一条保存通路，保存未返回前都不可用、设置弹窗不可关闭；失败时按 Main 返回的实际状态恢复。开机自启动不支持时勾选框禁用并显示原因。
- `src/assistant/` 是 AI助手浮窗自己的页面（独立窗口、独立 preload，不加载 `renderer.js`，不属于设置弹窗体系），说明见 [main-process/ai-assistant/README.md](../main-process/ai-assistant/README.md)；行为由 `scripts/renderer-lifecycle/fixtures/assistant-window.js` 覆盖。
- [dialogs/release-notes.js](dialogs/release-notes.js) 是升级后首次启动的「更新说明」，由 `renderer.js` 以窄 API `settings.acknowledgeReleaseNotes` 装配。启动弹窗以 `owner: 'application'` 打开，已有弹窗时等 `modalRoot` 清空；只有用户主动关闭（知道了/×/Esc）才确认，被替换或卸载时下次启动再弹。设置「版本管理」经 `ui.openReleaseNotes` 叠层查看本版说明，不确认。
- [dialogs/template-files.js](dialogs/template-files.js) 是设置「模板文件」页，由 `renderer.js` 以窄 API `templateResources` 装配，经 `ui.mountTemplateFiles` 挂入设置弹窗；自持列表/详情/变更记录读取代次，按 Main 返回的 capabilities 启用操作。导入与确认子层压在设置句柄上，提交中拒绝关闭，关闭时放弃未提交的暂存。
- [dialogs/toolbox.js](dialogs/toolbox.js) 持有本次 splitReadToken/来源/草稿，选择层只拥有控件。单项/行数/多文件转换保留父会话；同步冻结 payload 并锁定提交后只发送一次原 splitExport。取消不导出、不添加 Main 清理 IPC。v3.2.29 起字段页关闭、保存取消或导出失败后，工厂保留来源、token 与已填选择（独立副本，关闭工具箱后仍在）：再次点【导入文件】先询问【继续拆分】/【重新选择文件】/【取消】，继续时经 splitRead 的 `scanKind:'resume'` 由 Main 核对 token 与源文件后恢复选择；导出成功、选定新文件或源文件已变化时清除。
- [dialogs/configuration.js](dialogs/configuration.js) 拥有模板、映射、大账号、余额及迁移草稿。数据读取校验视图及请求代次；写入期间沿用对应 busy/确认语义；旧窗口不能接管新窗口。
- [dialogs/pending-bill.js](dialogs/pending-bill.js) 是映射页「存在Pending账单」的设置、记录、详情三个弹窗（v3.2.35），由 `configuration.js` 传入共用的规则编辑器与窄 API `statementPendingBills.list/get/export/markHandled` 装配。设置只改映射页的草稿，随映射【保存】提交；记录页自持读取代次，换栏、换日期或查询后晚到的结果不接纳。
- 标签、表头、标题旁的悬停说明统一用 Tips 图案，不用 ⓘ、?、! 等符号，公共实现是 [tips.js](tips.js)（`window.__rendererTips`，不读业务状态，各弹窗直接取用）：标题旁用 `titleTipsHtml(text)`（原位气泡）；标签、表头旁用 `labelTipsHtml(text)`，并在该弹窗调用一次 `bindFloatingTips({ overlay, root, scroller })`，弹窗关闭时执行返回的 `hide`。标签本身是 flex 容器时，把文字与图案包在同一个 `span` 里。版式与说明用 `scripts/renderer-lifecycle/tips-check.js` 在各模块夹具里核对。
- 功能收纳的 `onCommit` 保存并接纳 Main 返回的启用列表；同步 busy 阻止导航，原 handle 正常提交关闭后才执行 `onCommitted` 导航。强制销毁不取消已提交写，也不授予旧窗新的导航权限。账单拆分配置的行编辑、单行删除、份数、合并组、金额元数据及规则子层共享父会话提交锁与关闭资格；写入开始使旧删除预检失效。预检失败不删除，原窗口关闭或行重绘后的迟到预检不能续发删除；已提交的配套写继续结算，旧视图不能接管新窗口。父映射窗口每次打开拆分子层前重读配置，父会话、请求和父写代次均有效才挂载，失败不使用旧缓存。按钮返回在异步onClose期间保持原拆分子层并锁定关闭；onClose可选资格上下文只允许原层仍有效的回调更新父缓存，随后精确结束原拆分子层。
- 拆分金额规则与元数据各自提交；`saveAmountConfiguration`在同一父会话提交锁内处理signed／byField清规则链。失败时重读已保存的金额配置，保留原失败提示及未提交的行草稿；不把failed／reject当回滚，不自动重试业务写。重读失败仅接纳已明确成功阶段，暂停本窗口配置写入并提示关闭重开；关闭仍可用。恢复读取和结算均受原handle资格约束。v3.2.19 费用账单配置（费用行标记、特殊取值、公式子层）经`saveFeeConfiguration`走同一父会话提交锁与同样的失败重读／暂停规则，只接纳费用标记与特殊取值／公式。「根据字段值过滤账单」的【过滤规则设置】与「原始账单预处理 → 过滤账单」的【规则设置】共用规则子层（`createRowFilterRulesDialog`），均不写库，【保存】校验后把规则暂存在父映射窗口，随父窗口【保存】提交；父窗口【返回】放弃暂存。映射字段「逻辑取值」的【设置】子层（`createLogicValueDialog`）同样只把有序候补字段暂存在映射行上，随父窗口【保存】提交。「重复账单过滤」发现重复时的提醒（`createDuplicateRowsReviewDialog`）由主面板控制器或大账号选择窗口打开：【确认】用原导入通道（`files.importFile` / `files.completeBigAccountSelection` 带 `duplicateReviewContextId`）续跑，【确认】提交中经 `createDialogWriteScope` 锁定关闭、导航与替换，结果只由仍在顶层的原窗口续接；【取消】/ × 经 `files.cancelBigAccountSelection` 清除待确认状态，不改状态框、不调用 `applyStatementResult`（上一批的导出与补录入口保持可用）；被导航或根弹窗替换关闭时经 `onDispose` 同样清除，【确认】已提交后不清除。控制器在离页期间收到等待确认时另存此前反馈并保留补录入口，继续时恢复。
- [dialogs/scenarios.js](dialogs/scenarios.js) 拥有场景草稿、筛选与渠道选项。临时确认用子层，返回保持父草稿；视图订阅在自己的 scope 中释放。

## 场景命令、失效与共享会话

[scenario-command-service.js](scenario-command-service.js) 是生产唯一场景/渠道写入口。根仅向它注入 raw API，其他消费者使用同一实例：场景 create/update/deleteOne/toggleEnabled/setApplicableChannels/batchDelete/transfer/applyImport，渠道 create/update/deleteOne。新增写方法必须先补 Main 副作用矩阵及回归，再接入 service。

service 私有维护 metadataEpoch、活动写集合、id/category 与 revision；读开始/返回均检查同一 service、同 epoch、无活动写及可信 writer 边界。写开始和结算均失效元数据；未知结算永久撤销该实例的信任，成功查询不能恢复。现有 IPC 无 Main 生命周期身份和旧 writer 完成证明，生产 `writerBoundaryTrusted:false`；依赖旧类别的成功写发 `scenarios-resync-required`，不谎称确定清了哪域；固定 scope 命令仍遵守 Main 原矩阵，不额外重试业务写。

[scenario-change-router.js](scenario-change-router.js) 只消费明确 scope：Bank 普通结果对应 bank-statement；ReconID 及 Bank 网关展示对应 recon-id-fix。未知范围暂禁不确定导出并重读；仅关闭场景窗口只刷新列表，不清结果或已导出反馈。渠道变更只通知配置选项订阅，不使结果失效。确定失效发生在隐藏域时记录待重绘事实，下一次成功读取 Main 状态后清除旧导出反馈；读取失败不吞掉该事实。ReconID 场景下拉每次按 busy 与当前类别的可选场景计算资格，不把旧 disabled 值当业务状态。两域单独记录当前 session 状态读取错误及其覆盖前的反馈；有效成功撤回该错误，确定失效按 Main 状态重绘。新业务、进度或其他读取反馈会使旧错误失去恢复资格，静默重入不覆盖仍有效的欢迎／导出提示。

[shared-recon-session.js](shared-recon-session.js) 仅透传原 ReconID `import/run/clearSession/export/sessionStatus` 并通知结算；保留参数与 `originModuleId`，不复制会话明细或引擎。Bank 与 ReconID 依赖同一实例。

## 配置、经典脚本与兼容入口

[configuration-services.js](configuration-services.js) 私有持有模板/币种/映射数量，返回复制快照；刷新请求代次防止旧读取回写。配置弹窗操作对应窄 API，完成后通知服务刷新，控制器订阅自己的视图。

[index.html](../../index.html) 明确加载顺序：纯模块 → 宿主/服务/控制器定义 → dialogs 领域工厂 → 公共 Dialogs/Previews 与已有独立控制器 → 应用壳。定义阶段不发业务 IPC。[renderer-dialogs.js](../renderer-dialogs.js) 保留公共提示、部分领域选择工厂及命名转发；不存在第二份配置或场景状态。`legacy-controller-adapter.js` 和生产临时 host 全局已移除。

[dynamic-background.js](dynamic-background.js) 是深色模式下的主页面动态背景（v3.2.26）：不读 `desktopApi`、不发 IPC，只导出纯函数与 `create({ host, document, window, modalRoot, signal })`。是否启用由应用壳在深色模式控制器的 `onChange` 里决定（已勾选、当前为深色、非预览截图），随 `shellAbort` 释放；停用时移除画布与全部监听。

保留的兼容入口是旧 DOM 工厂返回形状、Position 工厂别名及显式预览 facade，供现有测试/预览脚本使用。移除条件是最后一个对应调用方迁移并通过原行为用例；不得仅因主页面迁出就删除这些入口。预览只接收 currentModule 只读值、复制的配置/行快照及命名方法，异步预览等待对应 route.ready、检查代次和当前句柄；不获取生产领域可变 state。

## 当前检查与证据边界

- `npm run lint` 已覆盖全部 Renderer；四个大脚本不再排除 `no-undef`。这是当前可执行基础检查，不能替代行为验收。
- [modal-host.test.js](../../tests/unit/renderer/modal-host.test.js)、[module-router.test.js](../../tests/unit/renderer/module-router.test.js) 验证事务关闭、生命周期、blocked 导航和资源释放。
- [scenario-change-routing.test.js](../../tests/unit/renderer/scenario-change-routing.test.js) 用当前 Preload 表面、实际 Main handler AST 与真实 SQLite 仓储验证 AC19/20；[scenario-write-boundary.test.js](../../tests/unit/renderer/scenario-write-boundary.test.js) 递归审计当前生产写调用及唯一 service 装配。
- [Electron 工厂入口](../../scripts/test-renderer-lifecycle.js)：`node scripts/test-renderer-lifecycle.js`，也通过 [integration/renderer-lifecycle.js](../../scripts/integration/renderer-lifecycle.js) 自动纳入 integration-runner。真实 DOM、经典脚本和工厂；API 受控，隔离 userData/Documents，不加载产品 Main。

G8 尚未合入此分支，未声明 active 机器规则或例外。当前用实际源码审计、lint 和行为测试；G8 集成后由其配置登记已实施边界。Main IPC、数据库 schema、金额/匹配/输出内容及 Archive 删除资格未改变，对应业务规则正文无需更新。完整 Main 启动、正式产品 GUI、Windows、Excel/WPS 和发布门禁状态必须单独查看实施记录。
