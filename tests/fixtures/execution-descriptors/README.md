# Execution Descriptor 迁移基线

本目录的两份 JSON 保存 G7-T1a 冻结的测试期望，不提供生产装配或授权。固定来源为 `main/v3.2.9@11086a3cbf632a30adbcfa796e4cd81810c5aef9`；当前依赖与实施状态见 [实施记录](../../../changes/v3.2.10/codex/v3.2.10-execution-descriptors/implementation-notes.md)。

| 文件 | 保存内容 | 行为验证入口 |
| --- | --- | --- |
| [runtime-baseline.json](runtime-baseline.json) | 49 runtime policies 的完整策略、载体与取消码、14 个 bucket 引用、Main binder 清点、资源 phase 和 estimator 有无 | [资源与 runtime 测试](../../unit/main-process/execution-descriptor-resource-profiles.test.js) |
| [archive-baseline.json](archive-baseline.json) | 268 个 channel（71 file / 63 no-file / 134 exclude）、独立 action/task authority、领域 hook 的固定输入和预期 | [Archive 基线测试](../../unit/main-process/execution-descriptor-archive-baseline.test.js) |

在当前 worktree 根目录运行：

```sh
node --test tests/unit/main-process/execution-descriptor-resource-profiles.test.js tests/unit/main-process/execution-descriptor-archive-baseline.test.js
```

测试读取固定 JSON 后调用真实现有 registry/runtime；不会在测试时重建预期或自动更新 fixture。正式迁移测试已将新冻结 policy registry 交给 [runtime helper](../../helpers/execution-descriptor-runtime-baseline.js)，将聚合后的 Archive policies 交给 [Archive helper](../../helpers/execution-descriptor-archive-baseline.js) 做同一基线对照。固定依赖获批改变行为时，先记录 release SHA 和逐项差量，再有依据地更新期望；不能仅因测试失败重采样。

v3.2.20 下线业务OP数据核对、月度Pending数据核对、收单单据币种校验、月度银行对账单BU回填校验时，两份 JSON 保持逐字不变；测试在读取后按 runtime helper 与 Archive 测试中显式列出的已下线 action / channel 前缀扣除对应条目（runtime 49 → 25 action，Archive 268 → 194 channel），并断言扣除数量，其余条目仍与固定期望逐项比较。原 `pending-import-contract.js` 只服务已下线的 Pending 导入，一并删除。

v3.2.22 去掉网银账单「账号顺序固定」，删除 `big-account-mode:{load,save}`、`big-account-order:{load,save}` 四个入口（均未绑定 action）：两份 JSON 仍逐字不变，Archive 测试按显式列出的 channel 扣除（194 → 190 channel；可恢复 TaskPolicy 100 → 98），`action-task-binding-registry` 合同只重算 TaskPolicy 清单计数与摘要。

v3.2.26 平盘对账后端清空（模块不下线，等待重做）：两份 JSON 仍逐字不变，测试按显式列出的 `position-reconciliation` channel 前缀与 `position` action 前缀扣除（runtime 25 → 23 action，Archive 190 → 167 channel，其中平盘 10 file / 5 no-file / 8 exclude；可恢复 TaskPolicy 98 → 83），并断言扣除数量与整组移出的行为样例；`action-task-binding-registry` 合同按现有注册表重算（37 action / 39 pair / 32 bound / 51 unbound）。重做平盘时新增的 channel 与 action 属于基线之后的新增项，不把这些前缀从扣除清单里拿掉来“恢复”旧期望。

Runtime 的五 registry 重建是测试准备，并非 production descriptor 转换器：它从已冻结 binding 反查已有值，不验证 descriptor exact shape、重复定义或 G1/G2 registrations。Main binding 清单由代码清点得到；[等价测试](../../unit/main-process/execution-descriptor-equivalence.test.js) 补充了正常注入、跨 generation 隔离与 passthrough，不能单靠本 fixture 的 callable 标记推断这些行为。

函数的 callable/API 标记只证明注册形状。Archive 已执行固定领域行为样例，仍不等于真实文件/DB proof 或全部业务输入等价。资源测试走真实 Supervisor 但在载体创建前停止，不能作为实际 worker exit、取消、恢复、service/adapter 或 Windows 打包验收证据。
