import { fail } from "./errors.mjs";
import { toTime } from "./time.mjs";

const DEFAULT_MAX_TELEMETRY_AGE = 10 * 60 * 1000;

let clusterSequence = 0;

function finiteNumber(value, field) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail("invalid_number", `${field} 必须是有限数值`, { field, value });
  }
  return value;
}

/**
 * One battery cluster.
 *
 * The cluster is an event-sourced view of itself: every state change is stored
 * in an ordered timeline together with the time at which it took effect.  This
 * lets the site ask "how much of this cluster was confirmed at t?" for any
 * instant, including instants in a dispatch window that straddles an isolation
 * release or a device replacement.
 *
 * Two things are deliberately kept apart:
 *   - `ratedPower` is the name-plate value reported by the BMS;
 *   - `qualificationAt(t).confirmedPower` is what the station may advertise.
 * The name-plate value is never returned as dispatchable by itself.
 */
export class BatteryCluster {
  /**
   * @param {object} spec
   * @param {string} spec.clusterId
   * @param {number} spec.ratedPower
   * @param {string} spec.bmsVersion
   * @param {string} [spec.deviceId]
   * @param {number|string|Date} [spec.epoch]
   * @param {object} [spec.limits]
   *        minSoc, maxSoc, minTemperatureC, maxTemperatureC, allowedBmsVersions,
   *        maxTelemetryAge, initialOnline (default true)
   * @param {boolean} [spec.maintenance]
   * @param {boolean} [spec.requireReadiness] pre-arm the self-check/config gate
   */
  constructor(spec) {
    if (!spec || typeof spec.clusterId !== "string") fail("invalid_cluster", "电池簇缺少 clusterId");
    this.clusterId = spec.clusterId;
    this.deviceId = spec.deviceId ?? spec.clusterId;
    this.ratedPower = finiteNumber(spec.ratedPower, "ratedPower");
    if (this.ratedPower < 0) fail("invalid_cluster", "ratedPower 不能为负");

    this.bmsVersion = spec.bmsVersion;
    this.epoch = String(spec.epoch ?? "epoch-1");
    this.limits = { ...(spec.limits ?? {}) };
    this._maxTelemetryAge = this.limits.maxTelemetryAge ?? DEFAULT_MAX_TELEMETRY_AGE;

    this._initial = {
      isolated: false,
      maintenance: Boolean(spec.maintenance?.active ?? spec.maintenance),
      maintenanceReason: spec.maintenance?.reason ?? null,
      online: spec.limits?.initialOnline ?? spec.initialOnline ?? true,
      epoch: this.epoch,
      bmsVersion: this.bmsVersion,
      gateAt: spec.requireReadiness ? toTime(spec.readinessSince ?? 0, "readinessSince") : null,
    };

    this._seq = 0;
    /** @type {Array<{seq:number, at:number, type:string, ...}>} */
    this._events = [];

    /** @type {Array<object>} accepted telemetry, sorted by observedAt */
    this._samples = [];
    this._sampleIds = new Set();
    /** current reading for the *current* generation; late reads never replace it */
    this._current = null;

    this._index = clusterSequence++;
  }

  /* ------------------------------------------------------------------ *
   * State changes
   * ------------------------------------------------------------------ */

  _record(at, type, detail = {}) {
    const event = { seq: this._seq++, at: toTime(at, `${type}.at`), type, ...detail };
    this._events.push(event);
    return event;
  }

  setConnection(online, at, reason = null) {
    const value = Boolean(online);
    this._record(at, value ? "online" : "offline", { reason });
    return this.stateAt(at);
  }

  isolate(at, reason = "safety_isolation") {
    return this.stateAt(this._record(at, "isolate", { reason }).at);
  }

  /**
   * Safety isolation may only be released by the safety operator; this method
   * itself is role-blind but the consoles enforce who may call it.  A release
   * re-arms the readiness gate: the cluster is not automatically usable again.
   */
  releaseIsolation(at, reason = "safety_release") {
    const when = toTime(at, "releaseIsolation.at");
    const state = this._fold(when);
    if (!state.isolated) fail("safety_not_isolated", `簇 ${this.clusterId} 在 ${at} 当前未隔离`);
    this._record(when, "release", { reason });
    this._record(when, "readiness_gate", { reason: "isolation_release" });
    return this.stateAt(when);
  }

  setMaintenance(active, at, reason = null) {
    const when = toTime(at, "setMaintenance.at");
    const state = this._fold(when);
    const changed = state.maintenance !== Boolean(active);
    this._record(when, "maintenance", { active: Boolean(active), reason });
    if (changed && !Boolean(active)) this._record(when, "readiness_gate", { reason: "maintenance_release" });
    return this.stateAt(when);
  }

  /**
   * The offline controller's autonomy lease on this cluster has actually been
   * handed back on site.  This re-arms the readiness gate: the cluster may not
   * contribute power again until a passed self-check and a confirmed control
   * configuration exist after the return.  Being reconnected is not enough.
   */
  returnAutonomyLease(at, reason = "autonomy_lease_returned") {
    const when = toTime(at, "returnAutonomyLease.at");
    // The station only records that the lease came back; the gate below makes
    // a fresh self-check and configuration mandatory regardless of prior state.
    this._record(when, "lease_return", { reason });
    this._record(when, "readiness_gate", { reason });
    return this.stateAt(when);
  }

  /** Dispatcher and safety actions must use this to add a control configuration. */
  confirmConfiguration({ at, targetPower, note = null, id } = {}) {
    const when = toTime(at, "configuration.at");
    if (typeof targetPower !== "number" || !Number.isFinite(targetPower) || targetPower < 0) {
      fail("invalid_configuration", "控制配置必须给出非负 targetPower", { targetPower });
    }
    const configuration = {
      id: id ?? `${this.clusterId}-cfg-${this._seq + 1}`,
      at: when,
      targetPower,
      note,
    };
    this._record(at, "configuration", configuration);
    return { ...configuration, clusterId: this.clusterId };
  }

  recordSelfCheck({ at, passed, detail = null } = {}) {
    const when = toTime(at, "selfCheck.at");
    this._record(at, "self_check", { passed: Boolean(passed), detail });
    return { at: when, passed: Boolean(passed), detail, clusterId: this.clusterId };
  }

  /**
   * Replacing a BMS (or the meter that feeds it) starts a new measuring
   * generation.  Telemetry from the old generation stays as historic evidence
   * but can never become the current reading again.
   */
  replaceDevice({ epoch, bmsVersion = this.bmsVersion, at, reason = "device_replacement" } = {}) {
    if (epoch === undefined || epoch === null) fail("invalid_epoch", "更换设备必须给出新代际");
    if (String(epoch) === this.epoch) fail("invalid_epoch", "新代际不能与当前代际相同");
    const from = toTime(at ?? Date.now(), "replaceDevice.at");
    const previous = { epoch: this.epoch, bmsVersion: this.bmsVersion };
    this.epoch = String(epoch);
    this.bmsVersion = bmsVersion;
    this._current = null;
    this._record(from, "generation", { previous, next: { epoch: this.epoch, bmsVersion: this.bmsVersion }, reason });
    this._record(from, "readiness_gate", { reason: "device_replacement" });
    return { at: from, previous, next: { epoch: this.epoch, bmsVersion: this.bmsVersion }, reason };
  }

  get generationEvents() {
    return this._events.filter((event) => event.type === "generation").map((event) => ({ ...event }));
  }

  /* ------------------------------------------------------------------ *
   * Timeline folding
   * ------------------------------------------------------------------ */

  /**
   * Fold all events up to `at` into a state snapshot.  Events recorded for a
   * *later* instant are ignored, so projecting a future window never assumes a
   * release that has not been recorded yet.
   */
  stateAt(at) {
    return this._fold(toTime(at, "stateAt.at"));
  }

  _fold(at) {
    const state = {
      isolated: this._initial.isolated,
      isolationReason: null,
      isolationAt: null,
      maintenance: this._initial.maintenance,
      maintenanceReason: this._initial.maintenanceReason,
      online: this._initial.online,
      connectionReason: null,
      connectionAt: null,
      epoch: this._initial.epoch,
      bmsVersion: this._initial.bmsVersion,
      generationAt: -Infinity,
      gateAt: this._initial.gateAt,
      gateReason: this._initial.gateAt === null ? null : "configured",
      selfCheck: null,
      configurations: [],
    };
    const ordered = [...this._events].filter((event) => event.at <= at).sort((a, b) => a.at - b.at || a.seq - b.seq);
    for (const event of ordered) {
      switch (event.type) {
        case "isolate":
          state.isolated = true;
          state.isolationReason = event.reason ?? null;
          state.isolationAt = event.at;
          break;
        case "release":
          state.isolated = false;
          state.isolationReason = null;
          state.isolationAt = event.at;
          break;
        case "maintenance":
          state.maintenance = event.active;
          state.maintenanceReason = event.reason ?? null;
          if (!event.active) break;
          break;
        case "online":
          state.online = true;
          state.connectionReason = null;
          state.connectionAt = event.at;
          break;
        case "offline":
          state.online = false;
          state.connectionReason = event.reason ?? null;
          state.connectionAt = event.at;
          break;
        case "generation":
          state.epoch = event.next.epoch;
          state.bmsVersion = event.next.bmsVersion;
          state.generationAt = event.at;
          state.selfCheck = null;
          state.configurations = state.configurations.filter((config) => config.at >= event.at);
          break;
        case "readiness_gate":
          state.gateAt = event.at;
          state.gateReason = event.reason ?? null;
          state.selfCheck = state.selfCheck && state.selfCheck.at >= event.at ? state.selfCheck : null;
          state.configurations = state.configurations.filter((config) => config.at >= event.at);
          break;
        case "self_check":
          if (event.at >= (state.gateAt ?? -Infinity)) {
            state.selfCheck = { at: event.at, passed: event.passed, detail: event.detail };
          }
          break;
        case "configuration":
          if (event.at >= (state.gateAt ?? -Infinity)) {
            state.configurations.push({
              id: event.id,
              at: event.at,
              targetPower: event.targetPower,
              note: event.note,
            });
          }
          break;
        default:
          break;
      }
    }
    return state;
  }

  /**
   * Readiness needs a passed self-check and a confirmed control configuration,
   * both after the latest gate (safety release, maintenance exit, replacement).
   */
  _readinessOf(state) {
    if (state.gateAt === null) return { required: false, ready: true, threshold: null };
    const threshold = Math.max(state.gateAt, state.generationAt);
    const selfCheckOk = Boolean(state.selfCheck && state.selfCheck.passed && state.selfCheck.at >= threshold);
    const configuration = state.configurations.filter((config) => config.at >= threshold).at(-1) ?? null;
    return {
      required: true,
      ready: Boolean(selfCheckOk && configuration),
      threshold,
      gateReason: state.gateReason,
      selfCheck: state.selfCheck,
      configuration,
    };
  }

  /* ------------------------------------------------------------------ *
   * Telemetry
   * ------------------------------------------------------------------ */

  /**
   * Accept a telemetry sample.
   *
   * - duplicate `sampleId` re-deliveries never create a second device fact;
   * - samples from another generation are refused, not retro-fitted;
   * - a late/out-of-order sample is archived for the interval it observed but
   *   never replaces a newer current reading.
   */
  ingestTelemetry(input) {
    if (!input || !input.sampleId) fail("invalid_sample", "遥测缺少 sampleId");
    const observedAt = toTime(input.observedAt, "telemetry.observedAt");
    const receivedAt = toTime(input.receivedAt ?? input.observedAt, "telemetry.receivedAt");
    if (receivedAt < observedAt) fail("invalid_sample", "receivedAt 不能早于 observedAt", { sampleId: input.sampleId });

    const epoch = String(input.deviceEpoch ?? this.epoch);
    if (epoch !== String(this.epoch)) {
      return { accepted: false, reason: "stale_generation", sampleId: input.sampleId, epoch, currentEpoch: this.epoch };
    }
    if (this._sampleIds.has(input.sampleId)) {
      return { accepted: false, reason: "duplicate", sampleId: input.sampleId, observedAt };
    }

    const sample = {
      sampleId: input.sampleId,
      deviceId: input.deviceId ?? this.deviceId,
      deviceEpoch: epoch,
      sequence: input.sequence ?? null,
      observedAt,
      receivedAt,
      soc: input.soc ?? null,
      temperatureC: input.temperatureC ?? null,
    };
    this._sampleIds.add(sample.sampleId);
    this._samples.push(sample);
    this._samples.sort((a, b) => a.observedAt - b.observedAt || a.sampleId.localeCompare(b.sampleId));

    const status = this._current && observedAt < this._current.observedAt ? "archived_late" : "current";
    if (status === "current") this._current = sample;

    return {
      accepted: true,
      status,
      sampleId: sample.sampleId,
      observedAt,
      receivedAt,
      originalInterval: { from: observedAt, to: observedAt },
      usedAsCurrent: status === "current",
    };
  }

  get samples() {
    return this._samples.map((sample) => ({ ...sample }));
  }

  get currentTelemetry() {
    return this._current ? { ...this._current } : null;
  }

  /**
   * Newest accepted sample with observedAt at or before `at` and still fresh
   * relative to the decision instant.  Late samples observed in the past do
   * not become a current reading for a later decision, because their age is
   * measured against the decision time.
   */
  telemetryAt(at, { allowStale = false } = {}) {
    const when = toTime(at, "telemetryAt.at");
    const candidate = this._samples.filter((sample) => sample.observedAt <= when).at(-1) ?? null;
    if (!candidate) return null;
    if (!allowStale && when - candidate.observedAt > this._maxTelemetryAge) return null;
    return { ...candidate };
  }

  /** Evidence only: samples that observed points inside [from, to]. */
  telemetryCovering(from, to) {
    const start = toTime(from, "telemetryCovering.from");
    const end = toTime(to, "telemetryCovering.to");
    if (end < start) fail("invalid_interval", "区间结束不能早于开始");
    return this.samples.filter((sample) => sample.observedAt >= start && sample.observedAt <= end);
  }

  /* ------------------------------------------------------------------ *
   * Qualification
   * ------------------------------------------------------------------ */

  /**
   * How much of the name-plate power is confirmed for dispatch at `at`, judged
   * from the decision instant `asOf`.
   *
   * `at` may be in the future relative to `asOf` (projection for a window).
   * Telemetry is always judged from `asOf`: for a past instant it must have
   * been observed by that instant and be fresh then; for a future instant the
   * latest fresh reading at `asOf` is used as the forecast.
   */
  qualificationAt(at, { asOf = at } = {}) {
    const when = toTime(at, "qualification.at");
    const decision = toTime(asOf, "qualification.asOf");
    // State is judged at the decision instant when projecting a future window:
    // a recorded future event must not be assumed to have already happened.
    const state = this._fold(Math.min(when, decision));
    const readiness = this._readinessOf(state);
    const causes = [];

    if (state.isolated) causes.push({ code: "safety_isolation", detail: state.isolationReason });
    if (state.maintenance) causes.push({ code: "maintenance", detail: state.maintenanceReason });
    if (!state.online) causes.push({ code: "communication_offline", detail: state.connectionReason });
    const allowed = this.limits.allowedBmsVersions;
    if (Array.isArray(allowed) && !allowed.includes(state.bmsVersion)) {
      causes.push({ code: "bms_version_not_qualified", detail: state.bmsVersion });
    }
    if (readiness.required && !readiness.ready) {
      causes.push({
        code: "not_operationally_ready",
        detail: {
          gateAt: readiness.threshold,
          gateReason: readiness.gateReason,
          selfCheck: readiness.selfCheck,
          configuration: readiness.configuration,
        },
      });
    }

    const telemetryAt = Math.min(when, decision);
    const sample = this.telemetryAt(telemetryAt);
    if (!sample) {
      causes.push({ code: "no_current_telemetry", detail: `在 ${telemetryAt} 没有新鲜遥测` });
    } else {
      if (sample.soc === null || sample.soc === undefined) {
        causes.push({ code: "soc_unknown", detail: sample.sampleId });
      } else {
        if (this.limits.minSoc !== undefined && sample.soc < this.limits.minSoc) {
          causes.push({ code: "soc_below_min", detail: String(sample.soc) });
        }
        if (this.limits.maxSoc !== undefined && sample.soc > this.limits.maxSoc) {
          causes.push({ code: "soc_above_max", detail: String(sample.soc) });
        }
      }
      if (sample.temperatureC === null || sample.temperatureC === undefined) {
        causes.push({ code: "temperature_unknown", detail: sample.sampleId });
      } else {
        if (this.limits.minTemperatureC !== undefined && sample.temperatureC < this.limits.minTemperatureC) {
          causes.push({ code: "temperature_below_min", detail: String(sample.temperatureC) });
        }
        if (this.limits.maxTemperatureC !== undefined && sample.temperatureC > this.limits.maxTemperatureC) {
          causes.push({ code: "temperature_above_max", detail: String(sample.temperatureC) });
        }
      }
    }

    const available = causes.length === 0;
    // A confirmed control configuration can cap what this cluster is allowed to
    // contribute.  It never raises power above the name-plate value.
    const configuration = readiness.configuration ?? state.configurations.at(-1) ?? null;
    const confirmedPower = available
      ? Math.min(this.ratedPower, configuration?.targetPower ?? this.ratedPower)
      : 0;
    return {
      clusterId: this.clusterId,
      at: when,
      asOf: decision,
      state: available ? "available" : "unavailable",
      nominalPower: this.ratedPower,
      confirmedPower,
      causes,
      telemetry: sample,
      telemetryProjected: sample ? sample.observedAt > Math.min(when, decision) : false,
      bmsVersion: state.bmsVersion,
      epoch: state.epoch,
      isolated: state.isolated,
      maintenance: state.maintenance,
      online: state.online,
      configuration,
      readiness: readiness.required ? readiness : null,
    };
  }

  /** Backwards-compatible alias used by callers that only need current state. */
  qualification(at) {
    return this.qualificationAt(at);
  }

  availableAt(at, { asOf = at } = {}) {
    return this.qualificationAt(at, { asOf }).state === "available";
  }

  confirmedPowerAt(at, { asOf = at } = {}) {
    return this.qualificationAt(at, { asOf }).confirmedPower;
  }

  /** Human-readable explanation of the confirmed power at an instant. */
  explain(at, { asOf = at } = {}) {
    const q = this.qualificationAt(at, { asOf });
    if (q.state === "available") {
      const projected = q.telemetryProjected ? "（以决策时遥测外推）" : "";
      return `${this.clusterId} 在 ${q.at} 铭牌 ${q.nominalPower}，确认可用 ${q.confirmedPower}${projected}`;
    }
    const reasons = q.causes.map((cause) => cause.code).join("、");
    return `${this.clusterId} 铭牌 ${q.nominalPower}，确认可用 0：${reasons}`;
  }

  /** All interesting times for interval splitting (state changes). */
  changePoints() {
    return this._events.map((event) => event.at);
  }

  plain() {
    return {
      clusterId: this.clusterId,
      deviceId: this.deviceId,
      ratedPower: this.ratedPower,
      bmsVersion: this.bmsVersion,
      epoch: this.epoch,
      index: this._index,
    };
  }

  snapshot(at, options) {
    return { ...this.plain(), qualification: this.qualificationAt(at, options) };
  }
}
