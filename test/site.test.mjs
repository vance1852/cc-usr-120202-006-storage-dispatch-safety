import test from "node:test";
import assert from "node:assert/strict";
import { buildSite, openAndAccept, assertCode } from "./helpers.mjs";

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

test("站点对外可调能力不等于铭牌之和", () => {
  const site = buildSite();
  // 4+4+2 name-plate, but only 10 may be advertised.
  assert.equal(site.capabilityReport(20).confirmedSum, 10);
  assert.equal(site.capabilityReport(20).advertised, 10);

  site.isolateCluster("safety", "C2", { at: 21, reason: "thermal" });
  fresh(site, "C1", 21);
  fresh(site, "C3", 21);
  assert.equal(site.advertisedCapabilityAt(21), 6);
});

test("调度角色不能隔离或释放电池簇，安全角色不能改承诺", () => {
  const site = buildSite();
  assertCode(() => site.isolateCluster("disp", "C1", { at: 21 }), "actor_not_allowed");
  assertCode(() => site.releaseCluster("disp", "C1", { at: 21 }), "actor_not_allowed");
  const c = site.openCommitment("disp", { windowId: "W", from: 25, to: 30, units: 5, at: 25 });
  assertCode(() => site.acceptCommitmentExternally("safety", c.id, { at: 25 }), "actor_not_allowed");
});

test("未对外的承诺不会生效，且不能改约", () => {
  const site = buildSite();
  const opened = site.openCommitment("disp", { windowId: "W", from: 25, to: 30, units: 5, at: 25 });
  assert.equal(opened.status, "pending_external");
  assertCode(() => site.requestCommitmentRevision("disp", opened.id, { units: 3, effectiveFrom: 26, at: 26 }), "commitment_not_active");
});

test("已生效承诺不能靠更新数据库直接消失：改约需外部实际接受", () => {
  const site = buildSite();
  const id = openAndAccept(site, { windowId: "W", from: 25, to: 34, units: 8 });
  const revision = site.requestCommitmentRevision("disp", id, { units: 4, effectiveFrom: 30, at: 30 });
  assert.equal(revision.status, "pending");

  // While pending, the externally effective units are unchanged.
  assert.equal(site.deliveryAt(id, 30).effectiveUnits, 8);
  const pending = site.explainCommitment(id, 30).pendingRevision;
  assert.equal(pending.status, "pending");

  // Rejection leaves the old commitment untouched.
  site.decideCommitmentRevision("park", id, revision.id, { accepted: false, at: 31 });
  assert.equal(site.deliveryAt(id, 31).effectiveUnits, 8);

  // A new request that the park accepts actually changes it from the point.
  const accepted = site.requestCommitmentRevision("disp", id, { units: 4, effectiveFrom: 31, at: 31 });
  const result = site.decideCommitmentRevision("park", id, accepted.id, { accepted: true, at: 32 });
  assert.equal(result.commitment.units, 4);
  assert.deepEqual(result.commitment.segments.map((s) => [s.from, s.to, s.units]), [[25, 31, 8], [31, 34, 4]]);
  assert.equal(site.deliveryAt(id, 29).effectiveUnits, 8);
  assert.equal(site.deliveryAt(id, 33).effectiveUnits, 4);
});

test("改约只能由外部调度端接受或拒绝", () => {
  const site = buildSite();
  const id = openAndAccept(site, { windowId: "W", from: 25, to: 34, units: 8 });
  const revision = site.requestCommitmentRevision("disp", id, { units: 4, effectiveFrom: 30, at: 30 });
  assertCode(() => site.decideCommitmentRevision("safety", id, revision.id, { accepted: true, at: 31 }), "actor_not_allowed");
  assertCode(() => site.decideCommitmentRevision("disp", id, revision.id, { accepted: true, at: 31 }), "actor_not_allowed");
});

test("风险使承诺无法完全兑现时给出已证实、受限与未知", () => {
  const site = buildSite();
  const id = openAndAccept(site, { windowId: "W", from: 25, to: 34, units: 8 });
  site.isolateCluster("safety", "C2", { at: 26, reason: "thermal" });
  site.getCluster("C1").setConnection(false, 27, "comms_lost");
  site.isolateCluster("safety", "C1", { at: 27, reason: "comms_lost" });
  site.setControllerConnection("safety", { online: false, at: 27, reason: "link_lost" });
  site.confirmControllerBoundary("safety", { at: 30, clusters: ["C1"], units: 3, note: "autonomy" });
  site.reportControllerAutonomy("safety", { at: 30, unitsUsed: 3, boundaryId: site.controller.boundaries.at(-1).id });
  fresh(site, "C3", 30);

  const delivery = site.deliveryAt(id, 30);
  assert.equal(delivery.effectiveUnits, 8);
  // Only C3 (2 units) is confirmed; the 3-unit offline autonomy is unknown.
  assert.equal(delivery.proven, 2);
  assert.equal(delivery.unknown, 3);
  assert.equal(delivery.restricted, 3);
  assert.ok(delivery.proven + delivery.restricted + delivery.unknown === delivery.effectiveUnits);
});

test("未确认的离线功率不能同时计入对外可调能力", () => {
  const site = buildSite();
  const id = openAndAccept(site, { windowId: "W", from: 25, to: 34, units: 8 });
  // C1 is healthy and online so its power is confirmed by telemetry...
  fresh(site, "C1", 29);
  // ...but the controller is offline and may use 3 units of C1's 4.
  site.setControllerConnection("safety", { online: false, at: 28, reason: "link_lost" });
  site.confirmControllerBoundary("safety", { at: 28, clusters: ["C1"], units: 3, note: "autonomy" });
  site.reportControllerAutonomy("safety", { at: 28, unitsUsed: 3, boundaryId: site.controller.boundaries.at(-1).id });

  // Advertised capability subtracts the overlap so the 3 units are not
  // advertised as adjustable and promised again.
  const report = site.capabilityReport(30);
  assert.equal(report.clusters.find((c) => c.clusterId === "C1").confirmedPower, 4);
  assert.equal(report.unverifiedOfflineAutonomy.overlap, 3);
  // 10 confirmed - 3 overlap = 7 advertised; the 3 autonomous units are not
  // counted as adjustable because the station cannot confirm their state.
  assert.equal(report.advertised, 7);
  const delivery = site.deliveryAt(id, 30);
  assert.equal(delivery.proven, 7);
  assert.equal(delivery.unknown, 1);
  assert.equal(delivery.restricted, 0);
});

test("控制器重连确认后，未确认功率重新计入并可用于下一窗口", () => {
  const site = buildSite();
  site.setControllerConnection("safety", { online: false, at: 28, reason: "link_lost" });
  site.confirmControllerBoundary("safety", { at: 28, clusters: ["C1"], units: 3, note: "autonomy" });
  site.reportControllerAutonomy("safety", { at: 28, unitsUsed: 3, boundaryId: site.controller.boundaries.at(-1).id });
  assert.equal(site.advertisedCapabilityAt(30), 7);

  site.confirmControllerReconnect("safety", { at: 32 });
  fresh(site, "C1", 32);
  assert.equal(site.advertisedCapabilityAt(32), 10);
});

test("同一未释放功率不能被两个窗口同时承诺", () => {
  const site = buildSite();
  const first = openAndAccept(site, { windowId: "A", from: 25, to: 34, units: 6 });
  // Only 4 units remain free over [29,34).
  const second = site.openCommitment("disp", { windowId: "B", from: 29, to: 34, units: 4, at: 29 });
  assert.equal(second.status, "pending_external");
  assertCode(() => site.openCommitment("disp", { windowId: "B2", from: 29, to: 34, units: 5, at: 29 }), "capacity_conflict");

  // The remaining free units are what the next window may promise: 10 capacity
  // minus A's 6 reserved over [29,34) and B's 4 = 0.
  assert.equal(site.nextWindowAvailability({ from: 29, to: 34, asOf: 29 }).units, 0);
  // Excluding A's own reservation shows the 6 units A had reserved, but B's
  // 4 units are still held, so the free amount is 10 - 4 = 6.
  assert.equal(site.nextWindowAvailability({ from: 29, to: 34, asOf: 29, excludeCommitmentIds: ["A"] }).units, 6);
});

test("簇被隔离后其容量从窗口后续段落中移除，不会被再次承诺", () => {
  const site = buildSite();
  const id = openAndAccept(site, { windowId: "A", from: 25, to: 34, units: 6 });
  site.isolateCluster("safety", "C2", { at: 28, reason: "thermal" });
  fresh(site, "C1", 28);
  fresh(site, "C3", 28);
  // C1 4 + C3 2 = 6; C2 gone.
  const d = site.deliveryOver(id, { asOf: 28 });
  const segment = d.segments.find((s) => s.from === 28);
  assert.equal(segment.proven, 6);
  assert.equal(segment.restricted, 0);
});

test("下一窗口还能承诺的容量会扣除在途未结清承诺", () => {
  const site = buildSite();
  const id = openAndAccept(site, { windowId: "A", from: 25, to: 34, units: 8 });
  assert.equal(site.nextWindowAvailability({ from: 30, to: 36, asOf: 30 }).units, 2);
  // Once A is accepted as reduced to 4, 6 units free up from 30 onward.
  const revision = site.requestCommitmentRevision("disp", id, { units: 4, effectiveFrom: 30, at: 30 });
  site.decideCommitmentRevision("park", id, revision.id, { accepted: true, at: 31 });
  assert.equal(site.nextWindowAvailability({ from: 30, to: 34, asOf: 31 }).units, 6);
});
