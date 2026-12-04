# 储能站安全与调度资料

一套可离线运行的 Node.js 20 项目：把储能站接入的设备消息、安全资格、对外调度承诺、控制配置和执行对账建模为可测试的领域逻辑。资料不连接真实设施、企业账号或外部服务，也不含真实个人信息。

## 这个项目解决什么

工商业储能站会向园区承诺一段"可充可放"能力，簇控器再把目标分给多个电池簇。常见事故是：把 BMS 铭牌容量直接当作可调能力、簇隔离或离线后承诺照旧、迟到遥测被当成当前值、已生效承诺被静默改掉。本项目的处理方式：

- **铭牌不等于可调**：`BatteryCluster.qualificationAt(t)` 综合温度、SOC、维护、BMS 版本、安全隔离、自检/配置就绪与新泰勒测，只有全部通过才返回 `confirmedPower`。
- **隔离不可被调度覆盖**：只有 `safety_operator` 能隔离/释放；风险解除后仍需通过自检和配置确认。
- **承诺变更需外部接受**：已生效承诺只能经 `requestCommitmentRevision` → 园区 `decideCommitmentRevision` 变更；待决期间旧承诺保持有效。
- **三分解兑现**：`proven` / `restricted` / `unknown` 随窗口分段给出，`handoverBoard` 汇总等待期间可兑现部分、外部是否实际接收改约、下一窗口可承诺量。
- **容量不重复售卖**：`CapacityBook` 按时间线切段检查，同一未释放功率不能落入两个窗口；离线自治未确认前不计入 `advertised`。
- **计量代际**：BMS/电表更换生成新 `epoch`，旧代际迟到样本只解释其原时间区间，不能成为当前值。

详细模型见 [`docs/model.md`](docs/model.md)。

## 目录

| 路径 | 内容 |
| --- | --- |
| `src/cluster.mjs` | 电池簇：事件时间线、资格判定、遥测去重/迟到/代际、就绪门 |
| `src/site.mjs` | 站点编排：可调能力、承诺、改约、兑现分解、下一窗口、手交看板 |
| `src/capacity.mjs` | 区间预留账本 |
| `src/commitment.mjs` | 对外承诺与改约状态机 |
| `src/controller.mjs` | 簇控器离线自治、站级边界、重连确认 |
| `src/meter.mjs` | 电表代际与结算读数 |
| `src/roles.mjs` | 角色权限 |
| `src/scenario.mjs` | 从 `handover-scenario.json` 构造合成站点 |
| `fixtures/scenario.json` | 原始消息契约样例 |
| `docs/message-contract.md` | 消息公共字段 |

## 运行

```bash
npm test        # 单元测试 + 手交场景两个分支
npm run check   # 校验 fixtures/scenario.json 结构
npm run demo    # 端到端合成演示

# 查询示例
node src/cli.mjs capability handover-scenario.json 30
node src/cli.mjs delivery   handover-scenario.json A 30
node src/cli.mjs next       handover-scenario.json 31 34 30
node src/cli.mjs handover   handover-scenario.json 30 34 40
node src/cli.mjs risk       handover-scenario.json 31
```

项目没有第三方运行依赖，要求 Node.js ≥ 20。

## 补充合成办理示例

`handover-scenario.json` 提供两个共享 `before` 的合成回放，branches 每次单独使用。kind 对应值班岗或设备实际来件，时间以同一演练时钟记录。两个合成调度窗口争用一个实际可移交的控制组。外部已生效承诺和安全拒绝都须真实记录。保留旧组自治的容量与经现场确认交给后一个窗口的容量不能同时兑现。

7 是隔离后实际确认的在线能力，离线自治的 3 只有实际交还、通过自检和配置确认后才重新可分。改约须由外部调度端实际接受，未授权时保留原承诺并声明受限。切换延迟从调度接受变更起算，两条后续均在 34 收到同一组现场释放和复查。

`test/handover.test.mjs` 把两个分支分别落地：分支一保留在线分配、只结算 B 的未确认量；分支二把 A 缩减到约定回退量并向 B 移交在线组。两条路径都断言同一个 3 单位功率不会被两个窗口同时承诺。
