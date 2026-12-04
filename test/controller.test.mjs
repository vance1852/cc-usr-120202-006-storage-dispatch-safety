import test from "node:test";
import assert from "node:assert/strict";
import { SiteController } from "../src/controller.mjs";

function controller(overrides = {}) {
  return new SiteController({ controllerId: "ctl", ...overrides });
}

test("离线自治必须有已确认的站级边界", () => {
  const ctl = controller();
  assert.throws(() => ctl.recordOfflineAutonomy({ at: 10, unitsUsed: 3 }), (error) => error.code === "no_confirmed_boundary");
  ctl.confirmBoundary({ at: 10, clusters: ["C1"], units: 3 });
  const report = ctl.recordOfflineAutonomy({ at: 12, unitsUsed: 3 });
  assert.equal(report.verified, false);
});

test("控制器在线时未确认功率为 0；离线且有未确认报告时才成立", () => {
  const ctl = controller();
  ctl.confirmBoundary({ at: 10, clusters: ["C1"], units: 3 });
  ctl.setConnection(false, 10, "link_lost");
  ctl.recordOfflineAutonomy({ at: 12, unitsUsed: 3 });
  assert.equal(ctl.unverifiedPowerAt(12).units, 3);
  // A query before the boundary was confirmed sees nothing.
  assert.equal(ctl.unverifiedPowerAt(9).units, 0);
});

test("重连确认后，之前的自治报告不再算未确认", () => {
  const ctl = controller();
  ctl.confirmBoundary({ at: 10, clusters: ["C1"], units: 3 });
  ctl.setConnection(false, 10, "link_lost");
  ctl.recordOfflineAutonomy({ at: 12, unitsUsed: 3 });
  ctl.confirmReconnect({ at: 14 });
  assert.equal(ctl.unverifiedPowerAt(14).units, 0);
  assert.equal(ctl.autonomyReports[0].verified, true);
  assert.equal(ctl.autonomyReports[0].verifiedAt, 14);
});

test("边界扩大后自治量使用新边界，且不早于确认时点生效", () => {
  const ctl = controller();
  ctl.confirmBoundary({ at: 10, clusters: ["C1"], units: 3 });
  ctl.confirmBoundary({ at: 20, clusters: ["C1", "C2"], units: 5, note: "expanded" });
  ctl.setConnection(false, 18, "link_lost");
  ctl.recordOfflineAutonomy({ at: 21, unitsUsed: 5, boundaryId: ctl.boundaries.at(-1).id });
  assert.equal(ctl.unverifiedPowerAt(21).boundary.units, 5);
  // At 18, only the 3-unit boundary exists yet.
  assert.equal(ctl.unverifiedPowerAt(18).boundary?.units ?? 0, 3);
});

test("目标下发未确认前不计为实际接收", () => {
  const ctl = controller();
  const target = ctl.distributeTarget({ at: 10, windowId: "W", totalUnits: 5, allocations: { C1: 3, C2: 2 } });
  assert.equal(target.acknowledged, false);
  assert.equal(ctl.confirmedTargetsFor("W", 11).length, 0);
  ctl.acknowledgeTarget(target.id, 12);
  assert.equal(ctl.confirmedTargetsFor("W", 12).length, 1);
  assert.deepEqual(ctl.targetsFor("W")[0].allocations, { C1: 3, C2: 2 });
});

test("边界时间线：在边界确认之前的查询看不到它", () => {
  const ctl = controller();
  ctl.confirmBoundary({ at: 10, clusters: ["C1"], units: 3 });
  assert.equal(ctl.boundaryAt(9), null);
  assert.equal(ctl.boundaryAt(10).units, 3);
});
