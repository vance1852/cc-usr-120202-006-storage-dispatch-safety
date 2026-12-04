import test from "node:test";
import assert from "node:assert/strict";
import { buildSite, openAndAccept, assertCode } from "./helpers.mjs";
import { Site } from "../src/site.mjs";
import { BatteryCluster } from "../src/cluster.mjs";

function fresh(site, clusterId, at, extra = {}) {
  site.ingestTelemetry("safety", clusterId, {
    sampleId: extra.sampleId ?? `${clusterId}-${at}`,
    observedAt: at,
    receivedAt: extra.receivedAt ?? at,
    soc: extra.soc ?? 55,
    temperatureC: extra.temperatureC ?? 26,
    deviceEpoch: extra.deviceEpoch,
  });
}

test("explainCommitment 同时解释能力来源、兑现程度、已生效配置与下一窗口", () => {
  const site = buildSite();
  const id = openAndAccept(site, { windowId: "W", from: 25, to: 34, units: 8 });
  site.confirmClusterConfiguration("safety", "C1", { at: 21, targetPower: 3, note: "cap C1 at 3" });
  fresh(site, "C1", 21);
  fresh(site, "C2", 21);
  fresh(site, "C3", 21);
  // C1 now contributes only its configured 3 instead of name-plate 4.
  assert.equal(site.advertisedCapabilityAt(21), 9);
  assert.equal(site.advertisedCapabilityAt(21) - site.deliveryAt(id, 21).proven >= 0, true);

  const explain = site.explainCommitment(id, 26);
  assert.equal(explain.capability.advertised, 9);
  assert.equal(explain.delivery.effectiveUnits, 8);
  assert.equal(explain.delivery.proven, 8);
  const c1 = explain.configurations.find((item) => item.clusterId === "C1");
  assert.equal(c1.effectiveConfiguration.targetPower, 3, "只有实际确认的配置才出现");
  const next = site.nextWindowAvailability({ from: 34, to: 40, asOf: 21 });
  assert.equal(next.units, 9);
});

test("查询不依赖固定站点/簇：另一套 id 与事件资料同样可解释", () => {
  const site = new Site({ siteId: "other-park-site", capacityCeiling: 5 });
  site.registerActor({ actorId: "d2", role: "site_dispatcher" });
  site.registerActor({ actorId: "s2", role: "safety_operator" });
  site.registerActor({ actorId: "p2", role: "park_scheduler" });
  site.addCluster({ clusterId: "north-rack-7", ratedPower: 5, bmsVersion: "fw-9", epoch: "g1", limits: { allowedBmsVersions: ["fw-9"], maxTelemetryAge: 50 } });
  site.ingestTelemetry("s2", "north-rack-7", { sampleId: "n-1", observedAt: 100, receivedAt: 100, soc: 40, temperatureC: 22, deviceEpoch: "g1" });
  const id = site.openCommitment("d2", { windowId: "evening", from: 100, to: 112, units: 5, at: 100 });
  site.acceptCommitmentExternally("p2", id.id, { at: 100 });
  site.isolateCluster("s2", "north-rack-7", { at: 104, reason: "smoke" });

  const explain = site.explainCommitment(id.id, 104);
  assert.equal(explain.capability.advertised, 0);
  assert.equal(explain.delivery.proven, 0);
  assert.equal(explain.delivery.restricted, 5);
  assert.equal(explain.capability.clusters[0].causes[0].code, "safety_isolation");
  assert.equal(site.nextWindowAvailability({ from: 106, to: 110, asOf: 104 }).units, 0);
});

test("结算窗口后释放剩余预留，下一窗口恢复可用", () => {
  const site = buildSite();
  const id = openAndAccept(site, { windowId: "W", from: 25, to: 34, units: 8 });
  assert.equal(site.nextWindowAvailability({ from: 30, to: 36, asOf: 30 }).units, 2);
  const settled = site.settleWindow("disp", id, { at: 34 });
  assert.equal(settled.delivery.totals.proven >= 0, true);
  assert.equal(site.nextWindowAvailability({ from: 34, to: 40, asOf: 34 }).units, 10);
  assertCode(() => site.settleWindow("disp", id, { at: 35 }), "already_settled");
});

test("电表更换后的旧代际读数只解释原区间，不参与新窗口结算", () => {
  const site = buildSite();
  const id = openAndAccept(site, { windowId: "W", from: 25, to: 34, units: 8 });
  site.ingestMeterReading("safety", { sampleId: "m-old-1", observedAt: 26, receivedAt: 26, units: 5, deviceEpoch: site.meter.epoch });
  site.meter.replace({ epoch: "meter-epoch-2", at: 30, reason: "meter_swap" });
  // Late reading from the old generation, claimed for a time after the swap.
  const late = site.ingestMeterReading("safety", { sampleId: "m-old-2", observedAt: 33, receivedAt: 33, units: 5, deviceEpoch: "meter-epoch-1" });
  assert.equal(late.generationValid, false);
  assert.equal(late.usableForSettlement, false);
  const settlement = site.settleWindow("safety", id, { at: 34 });
  assert.equal(settlement.measurement.samples.length, 1, "只有代际有效的读数参与");
  assert.equal(settlement.measurement.excludedSamples.length, 1);
  const recent = site.meter.measureWindow(25, 34);
  assert.equal(recent.samples.length, 1);
});
