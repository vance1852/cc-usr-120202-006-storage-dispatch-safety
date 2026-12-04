import { Site } from "../src/site.mjs";

/**
 * Synthetic demonstration of the core safety rules.  All numbers are synthetic
 * clock ticks so the output stays readable.  This script is a smoke test and
 * also the reference for the CLI; it is not wired to any real facility.
 */

function clusterAt(site, id, tick) {
  return site.getCluster(id).qualificationAt(tick);
}

const site = new Site({ siteId: "demo-site", capacityCeiling: 10 });

site.registerActor({ actorId: "disp", role: "site_dispatcher", label: "调度员" });
site.registerActor({ actorId: "safety", role: "safety_operator", label: "安全运维" });
site.registerActor({ actorId: "park", role: "park_scheduler", label: "园区调度" });

// Three 4-unit clusters; the controller can confirm at most 10 at the station.
for (const [id, power] of [["C1", 4], ["C2", 4], ["C3", 2]]) {
  site.addCluster({
    clusterId: id,
    ratedPower: power,
    bmsVersion: "v2",
    epoch: `cluster-${id}-epoch-1`,
    limits: { minSoc: 10, maxSoc: 90, minTemperatureC: -10, maxTemperatureC: 45, allowedBmsVersions: ["v2"] },
  });
}

// Fresh telemetry for every cluster at tick 20.
for (const id of ["C1", "C2", "C3"]) {
  site.ingestTelemetry("safety", id, {
    sampleId: `${id}-s1`,
    observedAt: 20,
    receivedAt: 20,
    soc: 55,
    temperatureC: 28,
    deviceEpoch: `cluster-${id}-epoch-1`,
  });
}

site.openCommitment("disp", { windowId: "W-A", from: 25, to: 34, units: 8, at: 25, asOf: 25 });
const commitmentA = site.listCommitments().at(-1).id;
site.acceptCommitmentExternally("park", commitmentA, { at: 25 });
console.log("A opened 8 units externally:", site.deliveryAt(commitmentA, 25).status);

// C1 goes offline (comms lost).  The controller drops offline too, so the
// safety operator confirms a 3-unit boundary the controller may use
// autonomously.  The controller reports it is using that power, but the amount
// is unverified.
site.getCluster("C1").setConnection(false, 27, "comms_lost");
site.isolateCluster("safety", "C1", { at: 27, reason: "comms_lost_requires_isolation" });
site.setControllerConnection("safety", { online: false, at: 27, reason: "controller_link_lost" });
site.confirmControllerBoundary("safety", { at: 30, clusters: ["C1"], units: 3, note: "剩余自治额度" });
site.reportControllerAutonomy("safety", { at: 30, unitsUsed: 3, boundaryId: site.controller.boundaries.at(-1).id });

// C2 is isolated for thermal risk; dispatcher may not override.
site.isolateCluster("safety", "C2", { at: 28, reason: "thermal_risk" });

const at30 = site.capabilityReport(30);
console.log("\ncapability at 30 (asOf 30):");
console.log("  advertised:", at30.advertised, "confirmedSum:", at30.confirmedSum);
for (const c of at30.clusters) console.log(`  ${c.clusterId}: confirmed=${c.confirmedPower}/${c.nominalPower} causes=${c.causes.map((x) => x.code).join(",") || "none"}`);
console.log("  offline autonomy:", JSON.stringify(at30.unverifiedOfflineAutonomy));

console.log("\ndelivery over A window:");
console.log(JSON.stringify((() => {
  const d = site.deliveryOver(commitmentA, { asOf: 30 });
  return { totals: d.totals, segments: d.segments.map((s) => ({ ...s, from: s.from, to: s.to })) };
})(), null, 2));

// Park asks for a reduced target while A is still active.  The reduction is
// only effective once the park accepts it.
const revision = site.requestCommitmentRevision("disp", commitmentA, { units: 6, effectiveFrom: 30, at: 30, reason: "station shortfall" });
console.log("\nrevision requested:", revision.status, "effective units unchanged until accepted:", site.deliveryAt(commitmentA, 30).effectiveUnits);

const accepted = site.decideCommitmentRevision("park", commitmentA, revision.id, { accepted: true, at: 31 });
console.log("revision accepted:", accepted.revision.status, "commitment units now:", accepted.commitment.units, "(segment from 30:", accepted.commitment.segments.map((s) => `${s.from}-${s.to}:${s.units}`).join(", "), ")");
console.log("next-window availability [31,34] after accepted revision:", site.nextWindowAvailability({ from: 31, to: 34, asOf: 31 }).units);

// C1 recovers at 34 but is not usable until self-check and configuration are confirmed.
site.getCluster("C1").setConnection(true, 34, "comms_restored");
site.releaseCluster("safety", "C1", { at: 34, reason: "risk_cleared" });
site.confirmControllerReconnect("safety", { at: 34 });
site.ingestTelemetry("safety", "C1", { sampleId: "C1-s2", observedAt: 34, receivedAt: 34, soc: 60, temperatureC: 27, deviceEpoch: "cluster-C1-epoch-1" });
console.log("\nafter release, before self-check/config:", clusterAt(site, "C1", 34).causes.map((c) => c.code).join(","));
site.recordClusterSelfCheck("safety", "C1", { at: 34, passed: true });
site.confirmClusterConfiguration("safety", "C1", { at: 34, targetPower: 4, note: "usable-4" });
const afterReady = site.capabilityReport(34);
console.log("C1 confirmed after readiness:", afterReady.clusters.find((c) => c.clusterId === "C1").confirmedPower, "; advertised:", afterReady.advertised);
console.log("next window [35,40] from 34:", site.nextWindowAvailability({ from: 35, to: 40, asOf: 34 }).units);

// Safety isolation cannot be overridden by dispatch: the attempt is rejected.
try {
  site.isolateCluster("disp", "C2", { at: 35 });
  console.log("\nERROR: dispatcher isolation should have failed");
} catch (error) {
  console.log("\ndispatcher isolation rejected:", error.code, "-", error.message);
}

// Late telemetry from the old epoch cannot become current.
site.getCluster("C2").replaceDevice({ epoch: "cluster-C2-epoch-2", at: 34, reason: "bms_replaced" });
const late = site.ingestTelemetry("safety", "C2", { sampleId: "C2-old", observedAt: 33, receivedAt: 35, soc: 50, temperatureC: 25, deviceEpoch: "cluster-C2-epoch-1" });
console.log("late old-generation sample:", JSON.stringify(late));

// Meter evidence arrives late but for its original interval; settlement uses
// only generation-valid readings.
site.ingestMeterReading("safety", { sampleId: "meter-1", observedAt: 30, receivedAt: 36, units: 4, deviceEpoch: site.meter.epoch });
const settlement = site.settleWindow("disp", commitmentA, { at: 36 });
console.log("\nsettlement:", JSON.stringify({ measurement: settlement.measurement, totals: settlement.delivery.totals, discrepancy: settlement.discrepancy }, null, 2));

// Exports for CLI consumers.
export const demoState = () => ({
  capability: site.capabilityReport(34),
  commitments: site.listCommitments(),
  next: site.nextWindowAvailability({ from: 34, to: 40, asOf: 34 }),
});
