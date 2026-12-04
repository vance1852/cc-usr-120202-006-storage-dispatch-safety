# 储能站调度与安全模型

本文说明 `src/` 中各模块如何把"铭牌容量"与"可调能力"分开，以及承诺、改约、隔离和迟到数据在模型中的处理方式。

## 核心原则

1. **铭牌 ≠ 可调。** `BatteryCluster.ratedPower` 只是 BMS 报出的额定值。对外可调能力只来自 `qualificationAt(t).confirmedPower`，它要求温度、SOC、维护标记、BMS 版本、安全隔离、运行就绪门以及新鲜遥测全部通过。
2. **安全隔离归安全岗。** 只有 `safety_operator` 能隔离或释放簇；`site_dispatcher` 调用会被 `actor_not_allowed` 拒绝。隔离是簇事件时间线上的一个状态，普通调度目标无法写入。
3. **风险解除 ≠ 立即可用。** 安全释放、维护解除或设备更换都会重新武装"就绪门"：必须有一次通过的自检和一次确认的控制配置，且二者都发生在门之后，簇的功率才会计入可调能力。控制配置的 `targetPower` 可以进一步压低该簇的贡献，但不会超过铭牌。
4. **未确认的功率不能重复承诺。** 控制器离线时可在**已确认的站级边界**内自治。边界的 `units` 在控制器重连并确认之前是 "unverified"：它不会进入 `advertised`，并在承诺兑现分解中表现为 `unknown`。
5. **计量代际。** BMS 或电表更换产生新的 `epoch`。旧代际的样本会被拒绝成为"当前值"，但按其原始 `observedAt` 归档，能解释原时间区间（`telemetryCovering` / `EnergyMeter.readingsBetween`）。
6. **承诺只能由外部接受来变更。** 已对外生效的承诺没有"取消"入口；缩减或扩大必须 `requestRevision` → 外部 `park_scheduler` `decideCommitmentRevision`。待决期间旧承诺保持有效。

## 容量与时间线

`CapacityBook` 把容量视为时间的函数。每次预留都会按所有已存在的预留和各簇状态变化点切段，逐段检查 `capacity - used - requested >= 0`。因此：

- 同一个未释放功率无法同时落入两个窗口（第二笔会以 `capacity_conflict` 失败）；
- 簇在窗口中途被隔离，其容量只从该段之后消失，之前的段保留为已承诺历史；
- `allowOverpromise` 只用于**缩减**已生效承诺：站内条件再差也不能阻止对方少要功率。

站级有两个不同的量：

| 名称 | 含义 | 方法 |
| --- | --- | --- |
| `dailyMax` | 允许同时对外承诺的总量（合同包络） | `promisableCeilingAt` |
| `advertised` | 当前站内已证实的能力 | `advertisedCapabilityAt` |

预留在合同包络内进行；`nextWindowAvailability` 取二者与已占用量的较小值，因此既不会超过合同，也不会把站内未证实的功率再卖一次。

## 兑现三分解

`deliveryAt` / `deliveryOver` 把一个有效承诺拆成：

- `proven`：当前站内确认能力真正支撑的部分；
- `restricted`：外部有效但站内条件无法兑现、需要外部改约的部分；
- `unknown`：控制器离线自治等站内尚无法确认的部分。

三者之和等于该时刻的 `effectiveUnits`。`handoverBoard` 把这些与"外部是否实际接受改约"、"下一窗口还能承诺多少"合并为一次查询。

## 角色权限

见 `src/roles.mjs`：

| 角色 | 可办理 |
| --- | --- |
| `site_dispatcher` | 开承诺、请求改约、下发目标、收遥测、结算窗口 |
| `safety_operator` | 隔离/释放簇、自检、配置确认、站级边界、自治报告与重连、电表读数、结算 |
| `park_scheduler` | 请求目标、接受/拒绝外部承诺与改约、查询 |

所有写操作都经过 `ActorDirectory.authorize`。查询方法（`capabilityReport`、`deliveryAt`、`explainCommitment`、`handoverBoard` 等）开放给任意调用方，因此用其他站点、簇和事件资料构造的 Site 也能解释结论。

## 示例与命令

```bash
npm test                                  # 全部单元与手交场景测试
npm run demo                              # 端到端合成演示
node src/cli.mjs capability handover-scenario.json 30
node src/cli.mjs delivery   handover-scenario.json A 30
node src/cli.mjs next       handover-scenario.json 31 34 30
node src/cli.mjs handover   handover-scenario.json 30 34 40
node src/cli.mjs risk       handover-scenario.json 31
```

`handover-scenario.json` 的两个 branch 在 `test/handover.test.mjs` 中分别落地，验证"缩减外部承诺"和"等现场释放后重排"两条路径，以及 7 在线 + 3 离线自治不能同时卖出的约束。
