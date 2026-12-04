import { Site } from "../src/site.mjs";
import { BatteryCluster } from "../src/cluster.mjs";
import assert from "node:assert/strict";

/**
 * Synthetic test bed.  Clock values are small integers so assertions read
 * directly.  Telemetry is refreshed at `at 20` for every cluster unless a test
 * overrides it.
 */
export function buildSite(overrides = {}) {
  const site = new Site({ siteId: "site-1", capacityCeiling: overrides.capacityCeiling ?? 10 });
  site.registerActor({ actorId: "disp", role: "site_dispatcher" });
  site.registerActor({ actorId: "safety", role: "safety_operator" });
  site.registerActor({ actorId: "park", role: "park_scheduler" });

  const clusters = overrides.clusters ?? [
    { clusterId: "C1", ratedPower: 4, bmsVersion: "v2", limits: defaultLimits("C1") },
    { clusterId: "C2", ratedPower: 4, bmsVersion: "v2", limits: defaultLimits("C2") },
    { clusterId: "C3", ratedPower: 2, bmsVersion: "v2", limits: defaultLimits("C3") },
  ];
  for (const spec of clusters) site.addCluster(spec);
  for (const spec of clusters) {
    site.ingestTelemetry("safety", spec.clusterId, {
      sampleId: `${spec.clusterId}-fresh-20`,
      observedAt: 20,
      receivedAt: 20,
      soc: 55,
      temperatureC: 28,
      deviceEpoch: spec.epoch ?? "epoch-1",
    });
  }
  return site;
}

export function defaultLimits(clusterId) {
  return {
    minSoc: 10,
    maxSoc: 90,
    minTemperatureC: -10,
    maxTemperatureC: 45,
    allowedBmsVersions: ["v2"],
    maxTelemetryAge: 200,
  };
}

export function openAndAccept(site, { windowId, from, to, units, minUnits = 0 }) {
  const commitment = site.openCommitment("disp", { windowId, from, to, units, minUnits, at: from, asOf: from });
  site.acceptCommitmentExternally("park", commitment.id, { at: from });
  return commitment.id;
}

/** Assert that an action throws a DomainError with the given code. */
export function assertCode(fn, code) {
  assert.throws(fn, (error) => error.code === code);
}

export function getCode(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error.code ?? "unknown";
  }
}

export { Site, BatteryCluster };
