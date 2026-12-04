import test from "node:test";
import assert from "node:assert/strict";
import { BatteryCluster } from "../src/cluster.mjs";
import { getCode } from "./helpers.mjs";

function cluster(overrides = {}) {
  return new BatteryCluster({
    clusterId: "C1",
    ratedPower: 4,
    bmsVersion: "v2",
    limits: { minSoc: 10, maxSoc: 90, minTemperatureC: -10, maxTemperatureC: 45, allowedBmsVersions: ["v2"], maxTelemetryAge: 100 },
    ...overrides,
  });
}

function freshTelemetry(c, at = 10, extra = {}) {
  c.ingestTelemetry({ sampleId: extra.sampleId ?? `s-${at}`, observedAt: at, receivedAt: at, soc: 55, temperatureC: 25, ...extra });
}

test("铭牌容量不会被当作可调能力：没有遥测时确认容量为 0", () => {
  const c = cluster();
  const q = c.qualificationAt(10);
  assert.equal(q.nominalPower, 4);
  assert.equal(q.confirmedPower, 0);
  assert.ok(q.causes.some((cause) => cause.code === "no_current_telemetry"));
});

test("温度、SOC、维护标记和 BMS 版本共同限制可用范围", () => {
  const c = cluster();
  freshTelemetry(c);
  assert.equal(c.confirmedPowerAt(10), 4);

  c.ingestTelemetry({ sampleId: "hot", observedAt: 11, receivedAt: 11, soc: 55, temperatureC: 60 });
  assert.equal(c.confirmedPowerAt(11), 0);
  assert.ok(c.qualificationAt(11).causes.some((cause) => cause.code === "temperature_above_max"));

  c.ingestTelemetry({ sampleId: "low-soc", observedAt: 12, receivedAt: 12, soc: 3, temperatureC: 25 });
  assert.equal(c.confirmedPowerAt(12), 0);
  assert.ok(c.qualificationAt(12).causes.some((cause) => cause.code === "soc_below_min"));

  c.setMaintenance(true, 13, "planned");
  c.ingestTelemetry({ sampleId: "ok", observedAt: 13, receivedAt: 13, soc: 55, temperatureC: 25 });
  assert.equal(c.confirmedPowerAt(13), 0);
  assert.ok(c.qualificationAt(13).causes.some((cause) => cause.code === "maintenance"));

  const unqualified = cluster({ bmsVersion: "v1" });
  freshTelemetry(unqualified);
  assert.equal(unqualified.confirmedPowerAt(10), 0);
  assert.ok(unqualified.qualificationAt(10).causes.some((cause) => cause.code === "bms_version_not_qualified"));
});

test("安全隔离不能被普通调度命令覆盖，释放必须由安全岗显式执行", () => {
  const c = cluster();
  freshTelemetry(c);
  c.isolate(10, "thermal");
  assert.equal(c.confirmedPowerAt(10), 0);

  // There is no dispatch-facing method that clears isolation.
  assert.equal(typeof c.overrideIsolation, "undefined");

  const released = c.releaseIsolation(14, "risk cleared");
  // Being un-isolated alone is not enough: readiness gate requires self-check+config.
  assert.ok(c.qualificationAt(14).causes.some((cause) => cause.code === "not_operationally_ready"));
  assert.equal(released.isolated, false);
});

test("风险解除后必须自检和配置确认才算实际可用", () => {
  const c = cluster();
  freshTelemetry(c);
  c.isolate(10, "thermal");
  c.setConnection(true, 12);
  c.releaseIsolation(12);
  freshTelemetry(c, 12, { sampleId: "s12" });
  assert.equal(c.confirmedPowerAt(12), 0);

  c.recordSelfCheck({ at: 13, passed: true });
  freshTelemetry(c, 13, { sampleId: "s13" });
  // Self-check alone is not enough.
  assert.equal(c.confirmedPowerAt(13), 0);

  c.confirmConfiguration({ at: 14, targetPower: 3 });
  freshTelemetry(c, 14, { sampleId: "s14" });
  assert.equal(c.confirmedPowerAt(14), 3);
  assert.equal(c.qualificationAt(14).configuration.targetPower, 3);
});

test("自检未通过时即使有配置也不可用", () => {
  const c = cluster();
  freshTelemetry(c);
  c.isolate(10, "thermal");
  c.releaseIsolation(12);
  c.recordSelfCheck({ at: 13, passed: false });
  c.confirmConfiguration({ at: 14, targetPower: 4 });
  freshTelemetry(c, 14, { sampleId: "s14" });
  assert.equal(c.confirmedPowerAt(14), 0);
  assert.ok(c.qualificationAt(14).causes.some((cause) => cause.code === "not_operationally_ready"));
});

test("遥测去重：同一 messageId 不产生第二份设备事实", () => {
  const c = cluster();
  const first = c.ingestTelemetry({ sampleId: "m1", observedAt: 10, receivedAt: 10, soc: 50, temperatureC: 25 });
  assert.equal(first.accepted, true);
  const second = c.ingestTelemetry({ sampleId: "m1", observedAt: 10, receivedAt: 20, soc: 10, temperatureC: 50 });
  assert.equal(second.accepted, false);
  assert.equal(second.reason, "duplicate");
  assert.equal(c.samples.length, 1);
});

test("迟到遥测只解释原时间区间，不会成为当前值", () => {
  const c = cluster();
  c.ingestTelemetry({ sampleId: "new", observedAt: 20, receivedAt: 20, soc: 50, temperatureC: 25 });
  const late = c.ingestTelemetry({ sampleId: "old", observedAt: 10, receivedAt: 25, soc: 80, temperatureC: 25 });
  assert.equal(late.accepted, true);
  assert.equal(late.status, "archived_late");
  assert.equal(late.usedAsCurrent, false);
  assert.equal(c.currentTelemetry.sampleId, "new");
  // The decision at 26 uses the newer reading, not the late old one.
  assert.equal(c.qualificationAt(26).telemetry.sampleId, "new");
  // But the old sample can explain its own interval.
  assert.deepEqual(c.telemetryCovering(10, 10).map((s) => s.sampleId), ["old"]);
});

test("设备更换产生新计量代际，旧代际样本不能成为当前值", () => {
  const c = cluster();
  c.ingestTelemetry({ sampleId: "old-gen", observedAt: 10, receivedAt: 10, soc: 50, temperatureC: 25, deviceEpoch: "epoch-1" });
  c.replaceDevice({ epoch: "epoch-2", bmsVersion: "v2", at: 16 });
  const late = c.ingestTelemetry({ sampleId: "late-old", observedAt: 12, receivedAt: 18, soc: 50, temperatureC: 25, deviceEpoch: "epoch-1" });
  assert.equal(late.accepted, false);
  assert.equal(late.reason, "stale_generation");
  assert.equal(c.currentTelemetry, null);
  assert.equal(c.confirmedPowerAt(18), 0);

  c.ingestTelemetry({ sampleId: "new-gen", observedAt: 19, receivedAt: 19, soc: 50, temperatureC: 25, deviceEpoch: "epoch-2" });
  assert.equal(c.confirmedPowerAt(19), 0, "更换后需要重新配置和自检");
  c.recordSelfCheck({ at: 20, passed: true });
  c.confirmConfiguration({ at: 20, targetPower: 4 });
  freshTelemetry(c, 20, { sampleId: "s20", deviceEpoch: "epoch-2" });
  assert.equal(c.confirmedPowerAt(20), 4);
});

test("更换设备后旧配置与自检不再有效", () => {
  const c = new BatteryCluster({ clusterId: "C1", ratedPower: 4, bmsVersion: "v2", epoch: "epoch-1", requireReadiness: true, limits: { allowedBmsVersions: ["v2"], maxTelemetryAge: 100 } });
  c.recordSelfCheck({ at: 5, passed: true });
  c.confirmConfiguration({ at: 5, targetPower: 4 });
  freshTelemetry(c, 5, { deviceEpoch: "epoch-1" });
  assert.equal(c.confirmedPowerAt(5), 4);
  c.replaceDevice({ epoch: "epoch-2", at: 8 });
  freshTelemetry(c, 8, { sampleId: "s8", deviceEpoch: "epoch-2" });
  assert.equal(c.confirmedPowerAt(8), 0);
});
