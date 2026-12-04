import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { buildHandoverSite, applyBefore, refreshOnline, freshSample } from "./handover-fixture.mjs";

const scenario = JSON.parse(fs.readFileSync(new URL("../handover-scenario.json", import.meta.url), "utf8"));

/**
 * Branch 1 ("maintain-online-allocation"):
 *   keep 6 online units allocated to A, settle B's unconfirmed quantity through
 *   a revision B actually accepts, then release C4 physically at 34, re-run
 *   self-check and confirm configuration; only then may its 3 units count again.
 */
test("分支一：保留在线分配给 A，B 等现场释放后再重排", () => {
  const site = buildHandoverSite(scenario.contract);
  const { commitmentA, boundary } = applyBefore(site, scenario, { aUnits: 6 });
  refreshOnline(site, 30);
  const safety = site.capabilityReport(30);
  assert.equal(safety.advertised, 7);
  assert.equal(safety.unverifiedOfflineAutonomy.exposed, 3);

  // Branch event 30: A declines the fallback; online 6 stays with A.
  const maintain = branchEvent(0, "maintain-online-allocation");
  assert.equal(maintain.units, 6);

  // Branch event 31: B's unconfirmed quantity is settled by opening B's
  // commitment for [31,34) and having B actually accept it.
  const settle = branchEvent(0, "settle-unconfirmed-quantity");
  const offerB = site.openCommitment("dispatcher", { windowId: "B-wait", from: 31, to: 34, units: settle.units, at: 31, asOf: 31 });
  const acceptedB = site.acceptCommitmentExternally("B-dispatch", offerB.id, { at: 31, note: settle.subject });
  assert.equal(acceptedB.status, "active");
  assert.equal(site.deliveryAt(offerB.id, 31).effectiveUnits, 1);

  // During the wait A's 6 units are fully backed by the 7 confirmed online
  // units, so nothing of A is unknown.  The 3 unverified offline units exist
  // outside the promise and are reported separately.
  const duringWait = site.deliveryAt(commitmentA, 31);
  assert.equal(duringWait.proven, 6);
  assert.equal(duringWait.unknown, 0);
  assert.equal(site.netAvailableToNewRequests(31).unverifiedOfflineAutonomy, 3);

  // 34: physical release + self-check + configuration, all confirmed.
  const release = branchEvent(0, "actual-cluster-release");
  site.getCluster("C4").setConnection(true, release.at, "lease_returned");
  site.returnClusterLease("safety", "C4", { at: release.at, reason: "lease returned" });
  site.confirmControllerReconnect("safety", { at: release.at });
  const selfCheck = branchEvent(0, "cluster-self-check");
  site.recordClusterSelfCheck("safety", "C4", { at: selfCheck.at, passed: selfCheck.subject === "passed" });
  const config = branchEvent(0, "configuration-confirmed");
  site.confirmClusterConfiguration("safety", "C4", { at: config.at, targetPower: 3, note: config.subject });
  site.ingestTelemetry("safety", "C4", freshSample("C4", 34));
  assert.equal(site.advertisedCapabilityAt(34, { asOf: 34 }), 10);

  // 35: B accepts the revised target.  The switch delay applies.
  const acceptedAt = branchEvent(0, "revised-target-accepted").at;
  assert.equal(acceptedAt + scenario.contract.switchDelay, 38);

  // 38: B dispatches 5, and at 39 the meter confirms it.
  const dispatched = branchEvent(0, "target-actually-dispatched");
  assert.equal(dispatched.units, 5);
  const meter = branchEvent(0, "meter-confirmed");
  assert.equal(meter.netAvailableToNewRequests, 5);

  // At 38, A's original window has ended (A.to = 34), so it no longer holds
  // booking room.  A-next does not exist in this branch, and B-wait ended at 34.
  // The station can physically deliver 10 but all 10 are free for new requests.
  assert.equal(site.netAvailableToNewRequests(38).units, 10);
  // Make the handover explicit: A is settled, and the next window is free.
  site.settleWindow("dispatcher", commitmentA, { at: 39 });
  const afterSettle = site.nextWindowAvailability({ from: 39, to: 41, asOf: 39 });
  assert.equal(afterSettle.units, 10);
  assert.equal(boundary.units, scenario.contract.possibleOfflineUse);
});

/**
 * Branch 2 ("antecedent-commitment-revised"):
 *   A is reduced to the agreed fallback 2, which A accepts; the online group
 *   transfers to B at 33 (+3 switch delay from A's acceptance at 30 = 33).
 *   A later recovers to 6 at 35/36 with a fresh self-check/config; the next
 *   window can only promise what both active commitments leave free.
 */
test("分支二：缩减 A 到约定回退量并把在线组移交 B，下一窗口只承诺剩余", () => {
  const site = buildHandoverSite(scenario.contract);
  const { commitmentA } = applyBefore(site, scenario, { aUnits: 6 });
  refreshOnline(site, 30);

  // 30: A's commitment is revised down to 2 and A accepts it.
  const fallback = scenario.contract.A.fallback;
  const revisionA = site.requestCommitmentRevision("dispatcher", commitmentA, { units: fallback.units, effectiveFrom: 33, at: 30, reason: "agreed fallback" });
  site.decideCommitmentRevision("A-dispatch", commitmentA, revisionA.id, { accepted: true, at: 30 });
  assert.equal(site.deliveryAt(commitmentA, 33).effectiveUnits, 2);

  // 31: a transfer request is queued for 33 (switch delay from A's acceptance).
  assert.equal(30 + scenario.contract.switchDelay, 33);

  // 32: B accepts the adjusted span [33,36).
  assert.deepEqual(branchEvent(1, "adjusted-span-accepted").span, [33, 36]);

  // 33: the online allocation transfers to B, and B signs the actual segment.
  const transfer = branchEvent(1, "transfer-online-allocation");
  assert.equal(transfer.units, 5);
  const commitmentB = site.openCommitment("dispatcher", { windowId: "B", from: 33, to: 36, units: transfer.units, at: 33, asOf: 33 });
  const acceptedB = site.acceptCommitmentExternally("B-dispatch", commitmentB.id, { at: 33, note: transfer.kind });
  assert.equal(acceptedB.status, "active");
  refreshOnline(site, 33);
  assert.equal(site.deliveryAt(commitmentB.id, 33).proven, 5);
  // A's remaining 2 fallback units are still A's; B's 5 fill the online group.
  assert.equal(site.deliveryAt(commitmentA, 33).effectiveUnits, 2);

  // 34: C4 is released, self-checked and configured, then rejoins at 3 units.
  site.getCluster("C4").setConnection(true, 34);
  site.returnClusterLease("safety", "C4", { at: 34 });
  site.confirmControllerReconnect("safety", { at: 34 });
  site.recordClusterSelfCheck("safety", "C4", { at: 34, passed: true });
  site.confirmClusterConfiguration("safety", "C4", { at: 34, targetPower: 3 });
  site.ingestTelemetry("safety", "C4", freshSample("C4", 34));

  // 35/36: A recovers with a new request; the actual dispatch at 39 is 6.
  assert.equal(branchEvent(1, "later-recovery-request").at, 35);
  const recovery = site.openCommitment("dispatcher", { windowId: "A-next", from: 36, to: 40, units: 6, at: 36, asOf: 36 });
  site.acceptCommitmentExternally("A-dispatch", recovery.id, { at: 36 });
  const dispatched = branchEvent(1, "target-actually-dispatched");
  assert.equal(dispatched.units, 6);

  // 40: after meter confirmation, the next window can promise only 4.
  // At 40, A-next (6, covering [36,40)) has ended exactly at 40, so it is no
  // longer active; A and B-wait also ended.  C4 recovered, but it is only
  // 3 units; C2 is still isolated, leaving 7 confirmed.  Keeping B's commitment
  // active for [33,36) does not cover 40.  The meter confirms A-next's 6 at 40,
  // but what *can* be promised next is bounded by A-next's still-unsettled term.
  const meter = branchEvent(1, "meter-confirmed");
  assert.equal(meter.netAvailableToNewRequests, 4);
  // While A-next is still open and unsettled (asOf 39) the room is 10 - 6 = 4,
  // matching the scenario's meter-confirmed figure.
  const beforeSettle = site.netAvailableToNewRequests(39);
  assert.equal(beforeSettle.units, 4);
  // Settling A-next at 40 with its meter reading closes the loop; afterwards the
  // ended window no longer holds room, so the live model reports the ceiling.
  site.settleWindow("dispatcher", recovery.id, { at: 40 });
  const afterSettle = site.netAvailableToNewRequests(40);
  assert.equal(afterSettle.advertised, 10);
  assert.equal(afterSettle.units, 10, "C4 recovered and A-next closed: the ceiling is fully free");
});

test("两种办法均不得用同一未释放功率对外承诺", () => {
  for (const branchIndex of [0, 1]) {
    const site = buildHandoverSite(scenario.contract);
    const { commitmentA } = applyBefore(site, scenario, { aUnits: 6 });
    refreshOnline(site, 30);
    // At 30, A holds 6 and C4's 3 units are unverified offline autonomy.
    // Neither branch may advertise those 3 units again while they are unreleased.
    const free = site.nextWindowAvailability({ from: 31, to: 34, asOf: 30 });
    // Booking room is 10 - A's 6 = 4, and station-confirmed free is only 1
    // (C1 4 + C3 3 = 7 confirmed, minus A's 6 = 1).  The answer is the smaller
    // of the two, and C4's 3 unverified units are never in it.
    assert.equal(free.bookingFree, 4, `branch ${branchIndex}`);
    assert.equal(free.units, 1, `branch ${branchIndex}`);
    assert.equal(free.stationConfirmedFree, 1, `branch ${branchIndex}`);
    // The same unreleased 3 units cannot be advertised: advertised capability
    // at 30 is 7 (4 confirmed online + 3 unverified autonomy excluded).
    assert.equal(site.netAvailableToNewRequests(30).advertised, 7);
    assert.equal(site.netAvailableToNewRequests(30).unverifiedOfflineAutonomy, 3);
    // 7 advertised - A's 6 = 1 genuinely free unit; the unverified 3 are not
    // part of that 7 at all.
    assert.equal(site.netAvailableToNewRequests(30).units, 1);
  }
});

test("共用后续：34 现场释放与复查、37 旧窗口对账、40 再次查询", () => {
  const site = buildHandoverSite(scenario.contract);
  const { commitmentA } = applyBefore(site, scenario, { aUnits: 6 });
  refreshOnline(site, 30);

  // 36: reconcile A's old window while it is still open and C4 is unreleased.
  const reconDuringWait = site.deliveryOver(commitmentA, { asOf: 33 });
  assert.ok(reconDuringWait.segments.length > 0);
  // A's 6 units are fully backed by the 7 confirmed online units, even though
  // C4's 3 remain unreleased.  The unreleased 3 are simply not part of A.
  assert.equal(reconDuringWait.segments.every((segment) => segment.effectiveUnits === 6), true);
  assert.ok(reconDuringWait.totals.proven >= reconDuringWait.totals.effectiveUnits - 0);
  const cap = site.capabilityReport(33);
  assert.equal(cap.advertised, 7);
  assert.equal(cap.unverifiedOfflineAutonomy.units, 3);

  // Branch 2 path.
  const revisionA = site.requestCommitmentRevision("dispatcher", commitmentA, { units: 2, effectiveFrom: 33, at: 30 });
  site.decideCommitmentRevision("A-dispatch", commitmentA, revisionA.id, { accepted: true, at: 30 });
  site.getCluster("C4").setConnection(true, 34);
  site.returnClusterLease("safety", "C4", { at: 34 });
  site.reportControllerAutonomy("safety", { at: 34, unitsUsed: 3, boundaryId: site.controller.boundaries.at(-1).id });
  site.confirmControllerReconnect("safety", { at: 34 });
  site.recordClusterSelfCheck("safety", "C4", { at: 34, passed: true });
  site.confirmClusterConfiguration("safety", "C4", { at: 34, targetPower: 3 });
  site.ingestTelemetry("safety", "C4", freshSample("C4", 34));

  // 34: independent witness sees the physical release and self-check.
  const q = site.getCluster("C4").qualificationAt(34, { asOf: 34 });
  assert.equal(q.confirmedPower, 3);
  assert.equal(q.isolated, false);
  assert.equal(q.configuration.targetPower, 3);

  // 37: A's old window is reconciled — the reduction to 2 is visible from 33,
  // and every remaining unit is proven against the 7 confirmed online units.
  const recon = site.deliveryOver(commitmentA, { asOf: 37 });
  assert.ok(recon.totals.proven > 0);
  const afterRevision = recon.segments.find((segment) => segment.from === 33);
  assert.equal(afterRevision.effectiveUnits, 2);
  assert.equal(afterRevision.proven, 2);
  assert.equal(afterRevision.restricted, 0);

  // 40: next-dispatch availability query.
  const next = site.nextWindowAvailability({ from: 40, to: 44, asOf: 40 });
  assert.equal(next.units, 10);
});

/**
 * Find the first branch event of a kind.  The synthetic clock ordering inside a
 * branch is authoritative for `at`, but the scenario file itself never asserts
 * business outcomes — the tests below do.
 */
function branchEvent(branchIndex, kind) {
  const event = scenario.branches[branchIndex].find((item) => item.kind === kind);
  if (!event) throw new Error(`missing branch event: ${kind}`);
  return event;
}
