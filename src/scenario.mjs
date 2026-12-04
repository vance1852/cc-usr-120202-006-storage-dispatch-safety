import { Site } from "./site.mjs";

/**
 * Builds the synthetic handover scenario from `handover-scenario.json`.
 *
 * The `contract` block in the scenario document is the source of truth for the
 * synthetic numbers:
 *   - `onlineAvailable` (7) units are confirmed online after isolation;
 *   - `possibleOfflineUse` (3) units are offline autonomy, not adjustable while unverified;
 *   - windows A and B compete for the same transferable control group;
 *   - `switchDelay` (3) ticks start at the external acceptance of a change.
 *
 * Cluster layout (synthetic, matches the 7 + 3 split):
 *   C1 4 online, C2 3 online (isolated at 28), C3 3 online -> 10 confirmed before
 *   isolation, 7 confirmed online after C2 is isolated;
 *   C4 3 offline under the autonomy lease.  `dailyMax` is 10, so while the full
 *   online group is confirmed the offline 3 are not counted at all; after the
 *   isolation, 7 confirmed online + 3 unverified offline = the 10 ceiling.
 */
export function buildHandoverSite(contract) {
  // `dailyMax` bounds both the total external promises and the advertised
  // capability ceiling.  `onlineAvailable` is what remains confirmed online
  // *while* C2 is isolated; it is an observation, not a cap, because after the
  // released lease returns the site may confirm up to 10 again.
  const site = new Site({
    siteId: "handover-site",
    dailyMax: contract.dailyMax,
    capacityCeiling: contract.dailyMax,
  });
  site.registerActor({ actorId: "dispatcher", role: "site_dispatcher" });
  site.registerActor({ actorId: "safety", role: "safety_operator" });
  site.registerActor({ actorId: "A-dispatch", role: "park_scheduler" });
  site.registerActor({ actorId: "B-dispatch", role: "park_scheduler" });

  const online = [
    ["C1", 4],
    ["C2", 3],
    ["C3", 3],
  ];
  for (const [clusterId, ratedPower] of online) {
    site.addCluster(clusterLayout(clusterId, ratedPower));
  }
  site.addCluster(clusterLayout("C4", contract.possibleOfflineUse));

  for (const [clusterId] of online) {
    site.ingestTelemetry("safety", clusterId, freshSample(clusterId, 25));
  }
  return site;
}

function clusterLayout(clusterId, ratedPower) {
  return {
    clusterId,
    ratedPower,
    bmsVersion: "v2",
    epoch: `${clusterId}-epoch-1`,
    limits: {
      minSoc: 10,
      maxSoc: 90,
      minTemperatureC: -10,
      maxTemperatureC: 45,
      allowedBmsVersions: ["v2"],
      maxTelemetryAge: 1000,
    },
  };
}

export function freshSample(clusterId, at, extra = {}) {
  return {
    sampleId: extra.sampleId ?? `${clusterId}-at-${at}`,
    observedAt: at,
    receivedAt: extra.receivedAt ?? at,
    soc: extra.soc ?? 55,
    temperatureC: extra.temperatureC ?? 26,
    deviceEpoch: extra.deviceEpoch ?? `${clusterId}-epoch-1`,
  };
}

/**
 * Apply the shared `before` timeline:
 *   - 25 A commitment active for window A;
 *   - 27 C4 (the offline lease holder) loses comms;
 *   - 28 C2 isolated for thermal risk (acknowledged by safety);
 *   - 29 a new target for window B arrives;
 *   - 30 the station boundary for C4's remaining autonomy is confirmed.
 *
 * Returns the open commitment id for A and the confirmed boundary.
 */
export function applyBefore(site, scenario, { aUnits = 6 } = {}) {
  const contract = scenario.contract;
  const [aFrom, aTo] = contract.A.window;
  const [bFrom, bTo] = contract.B.window;

  // 25: A's external commitment is already effective.
  const commitmentA = site.openCommitment("dispatcher", { windowId: "A", from: aFrom, to: aTo, units: aUnits, at: aFrom, asOf: aFrom });
  site.acceptCommitmentExternally("A-dispatch", commitmentA.id, { at: aFrom, note: "effective before handover" });

  // 27: C4 (the autonomy lease holder) loses communication.  It is NOT safety
  // isolated: it keeps a leased autonomy quota inside a later confirmed station
  // boundary, but its power is not "confirmed" while the station cannot see it.
  site.getCluster("C4").setConnection(false, 27, "comms_lost");

  // 28: C2 enters thermal-risk isolation.  Only the safety operator may do this.
  site.isolateCluster("safety", "C2", { at: 28, reason: "thermal_risk" });

  // 29: a new target for window B arrives.  It is only a request at this point:
  // it reserves nothing, and it cannot be booked for 6 while A still holds 6
  // over the overlapping [29,34) segment.  Each branch resolves it differently.
  site.requestTarget("B-dispatch", { windowId: "B", from: bFrom, to: bTo, units: aUnits, at: bFrom });

  // 30: the station boundary for C4 is confirmed at 3 units of remaining
  // autonomy.  The controller is offline, so those units are unverified until
  // it reports back.
  site.setControllerConnection("safety", { online: false, at: 27, reason: "controller_link_lost" });
  const boundary = site.confirmControllerBoundary("safety", { at: 30, clusters: ["C4"], units: contract.possibleOfflineUse, note: "remaining autonomy" });
  site.reportControllerAutonomy("safety", { at: 30, unitsUsed: contract.possibleOfflineUse, boundaryId: boundary.id });

  return { commitmentA: commitmentA.id, boundary, targetB: site.targetRequests.at(-1) };
}

/** Refresh every online cluster's telemetry at `at`. */
export function refreshOnline(site, at) {
  for (const clusterId of ["C1", "C2", "C3"]) {
    const cluster = site.getCluster(clusterId);
    const state = cluster.stateAt(at);
    site.ingestTelemetry("safety", clusterId, freshSample(clusterId, at, { deviceEpoch: state.epoch }));
  }
}
