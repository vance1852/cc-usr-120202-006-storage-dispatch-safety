import { DomainError, fail } from "./errors.mjs";
import { toTime } from "./time.mjs";
import { BatteryCluster } from "./cluster.mjs";
import { EnergyMeter } from "./meter.mjs";
import { SiteController } from "./controller.mjs";
import { ActorDirectory } from "./roles.mjs";
import { CapacityBook } from "./capacity.mjs";
import { Commitment } from "./commitment.mjs";

const CAPACITY_GRANULARITY = 1e-9;

/**
 * The site: the aggregate that the park sees.
 *
 * It owns the clusters, meter and controller, and answers three questions that
 * must stay consistent with each other:
 *
 *   1. How much may the site advertise as adjustable at time t?   -> capability
 *   2. How much of an already-effective commitment can actually be delivered? -> delivery
 *   3. How much can the next window promise?                       -> nextWindow
 *
 * The answers are derived from the same timeline, so a cluster that is isolated,
 * offline, unreleased, un-self-checked or has no fresh telemetry can never be
 * counted twice.
 */
export class Site {
  constructor({ siteId = "site", capacityCeiling = null, dailyMax = null } = {}) {
    this.siteId = siteId;
    // Two different ceilings:
    //  - `dailyMax` bounds the total external promises the site may hold at
    //    once, whether or not station conditions currently prove them.
    //  - `capacityCeiling` bounds what the station may advertise as *confirmed*.
    this.capacityCeiling = capacityCeiling;
    this.dailyMax = dailyMax ?? capacityCeiling;
    this.actors = new ActorDirectory();
    this.clusters = new Map();
    this.meter = new EnergyMeter({ meterId: `${siteId}-meter` });
    this.controller = new SiteController({ controllerId: `${siteId}-controller` });
    this.capacity = new CapacityBook({
      capacityOf: (resourceId, at) => this.promisableCeilingAt(at),
      boundaryProvider: (resourceId, from, to) => this._capacityChangePoints(from, to),
    });
    this.commitments = new Map();
  }

  /* ------------------------------------------------------------------ *
   * Registration / admission
   * ------------------------------------------------------------------ */

  registerActor(actor) {
    return this.actors.register(actor);
  }

  /** Admit a cluster device; returns the cluster object (further intake goes through it). */
  admitCluster(actorRef, spec) {
    this.actors.authorize(actorRef, "device.admit");
    return this.addCluster(spec);
  }

  addCluster(spec) {
    const cluster = spec instanceof BatteryCluster ? spec : new BatteryCluster(spec);
    if (this.clusters.has(cluster.clusterId)) fail("cluster_duplicate", `电池簇重复：${cluster.clusterId}`);
    this.clusters.set(cluster.clusterId, cluster);
    return cluster;
  }

  getCluster(clusterId) {
    const cluster = this.clusters.get(clusterId);
    if (!cluster) fail("unknown_cluster", `未知电池簇：${clusterId}`, { clusterId });
    return cluster;
  }

  /* ------------------------------------------------------------------ *
   * Capability
   * ------------------------------------------------------------------ */

  /**
   * The confirmed capability the station may advertise at an instant.
   *
   * This is NOT the sum of name-plate ratings.  It is the sum of confirmed
   * cluster power.  A cluster that is offline is already excluded from the
   * confirmed sum; its unverified autonomy is reported separately by
   * `autonomyExposureAt` and never added back here.
   */
  autonomyExposureAt(at, { asOf = at } = {}) {
    const when = toTime(at, "autonomyExposure.at");
    const decision = toTime(asOf, "autonomyExposure.asOf");
    const unverified = this.controller.unverifiedPowerAt(Math.min(when, decision));
    if (!unverified.boundary) {
      return { units: 0, boundary: null, boundaryConfirmed: 0, overlap: 0, exposed: 0 };
    }
    let boundaryConfirmed = 0;
    for (const clusterId of unverified.boundary.clusters) {
      const cluster = this.clusters.get(clusterId);
      if (cluster) boundaryConfirmed += cluster.confirmedPowerAt(when, { asOf: decision });
    }
    // `overlap` is autonomy that could be running on clusters the station still
    // confirms (for example a locally simulated offline controller); `exposed`
    // is autonomy on clusters the station cannot confirm at all.
    const overlap = Math.min(unverified.units, boundaryConfirmed);
    const exposed = Math.max(0, unverified.units - boundaryConfirmed);
    return { units: unverified.units, boundary: unverified.boundary, boundaryConfirmed, overlap, exposed };
  }

  advertisedCapabilityAt(at, { asOf = at } = {}) {
    const when = toTime(at, "capability.at");
    const decision = toTime(asOf, "capability.asOf");
    let confirmed = 0;
    for (const cluster of this.clusters.values()) {
      confirmed += cluster.confirmedPowerAt(when, { asOf: decision });
    }

    // Subtract autonomy that overlaps otherwise-confirmed clusters, so the same
    // units are not advertised as adjustable while the controller may already
    // be using them.  Autonomy on clusters that are not confirmed is not added
    // anywhere, so it needs no second subtraction.
    const autonomy = this.autonomyExposureAt(when, { asOf: decision });
    let capability = Math.max(0, confirmed - autonomy.overlap);
    if (this.capacityCeiling !== undefined && this.capacityCeiling !== null) {
      capability = Math.min(capability, this.capacityCeiling);
    }
    if (capability < CAPACITY_GRANULARITY) capability = 0;
    return capability;
  }

  /**
   * The contractual envelope for *booking* external promises.  Unlike
   * `advertisedCapabilityAt`, this does not shrink with station conditions:
   * a promise already made must remain externally effective even when the
   * station cannot currently back it (it is then reported as restricted).
   * What must never happen is booking more than `dailyMax` in total.
   */
  promisableCeilingAt(at) {
    toTime(at, "promisableCeiling.at");
    if (this.dailyMax !== undefined && this.dailyMax !== null) return this.dailyMax;
    return this.advertisedCapabilityAt(at, { asOf: at });
  }

  /** Detailed decomposition of advertised capability, used for reports. */
  capabilityReport(at, { asOf = at } = {}) {
    const when = toTime(at, "capabilityReport.at");
    const decision = toTime(asOf, "capabilityReport.asOf");
    const clusters = [...this.clusters.values()].map((cluster) => {
      const q = cluster.qualificationAt(when, { asOf: decision });
      return {
        clusterId: cluster.clusterId,
        nominalPower: q.nominalPower,
        confirmedPower: q.confirmedPower,
        causes: q.causes,
        online: q.online,
        isolated: q.isolated,
        readiness: q.readiness,
      };
    });
    const autonomy = this.autonomyExposureAt(when, { asOf: decision });
    const advertised = this.advertisedCapabilityAt(when, { asOf: decision });
    return {
      siteId: this.siteId,
      at: when,
      asOf: decision,
      clusters,
      confirmedSum: clusters.reduce((sum, item) => sum + item.confirmedPower, 0),
      unverifiedOfflineAutonomy: {
        units: autonomy.units,
        overlap: autonomy.overlap,
        exposed: autonomy.exposed,
        boundary: autonomy.boundary,
      },
      advertised,
    };
  }

  _capacityChangePoints(from, to) {
    const points = [];
    for (const cluster of this.clusters.values()) {
      for (const point of cluster.changePoints()) {
        if (point > from && point < to) points.push(point);
      }
    }
    for (const point of this.controller.changePoints()) {
      if (point > from && point < to) points.push(point);
    }
    // Sample-level freshness changes are not modelled as capacity boundaries;
    // the freshness horizon is checked at each existing segment start.
    return points;
  }

  /* ------------------------------------------------------------------ *
   * Commitments
   * ------------------------------------------------------------------ */

  /**
   * Open a new external commitment.  A commitment is only *effective* after the
   * park scheduler accepts it.  Opening reserves the promised units on the
   * capacity book so the same power cannot be offered to another window.
   */
  openCommitment(actorRef, { windowId, from, to, units, minUnits = 0, fallback = null, at = from, asOf = at } = {}) {
    this.actors.authorize(actorRef, "commitment.open");
    const start = toTime(from, "commitment.from");
    const end = toTime(to, "commitment.to");
    if (end <= start) fail("invalid_interval", "承诺区间必须非空");
    const amount = units;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
      fail("invalid_commitment", "承诺 units 必须是非负数值", { units });
    }

    const commitment = new Commitment({ siteId: this.siteId, windowId, from: start, to: end, units: amount, minUnits, fallback });
    commitment.openedBy = typeof actorRef === "string" ? actorRef : actorRef?.actorId;
    commitment.openedAt = toTime(at, "commitment.at");
    commitment.createdAt = commitment.openedAt;

    if (amount > 0) {
      const reservation = this.capacity.reserve({
        resourceId: this.siteId,
        from: start,
        to: end,
        units: amount,
        id: `${commitment.id}:initial`,
        at: commitment.openedAt,
        asOf: toTime(asOf, "commitment.asOf"),
        meta: { commitmentId: commitment.id, windowId },
      });
      commitment.segments[0].reservationId = reservation.id;
    } else {
      commitment.segments[0].reservationId = null;
    }

    this.commitments.set(commitment.id, commitment);
    return commitment.plain();
  }

  /** The external park scheduler accepts the commitment, making it effective. */
  acceptCommitmentExternally(actorRef, commitmentId, { at, note = null } = {}) {
    this.actors.authorize(actorRef, "commitment.external_accept");
    const commitment = this.getCommitment(commitmentId);
    commitment.externalAccept({ by: typeof actorRef === "string" ? actorRef : actorRef?.actorId, at: toTime(at, "externalAccept.at"), note });
    return commitment.plain();
  }

  /** The external park scheduler declines a commitment that was only offered. */
  rejectCommitmentExternally(actorRef, commitmentId, { at, note = null } = {}) {
    this.actors.authorize(actorRef, "commitment.external_reject");
    const commitment = this.getCommitment(commitmentId);
    if (commitment.status !== "pending_external") fail("commitment_not_pending", `承诺 ${commitment.id} 不处于待外部确认状态`);
    commitment.externalReject({ by: typeof actorRef === "string" ? actorRef : actorRef?.actorId, at: toTime(at, "externalReject.at"), note });
    for (const record of this.capacity.forCommitment(commitment.id)) this.capacity.release(record.id);
    return commitment.plain();
  }

  /**
   * Request a reduction of an already effective commitment.  This does not
   * change what the park sees; it reserves nothing new and releases nothing
   * until the park accepts.  Callers may then inspect `pendingRevision` and
   * `effectiveUnitsAt` to see the temporary gap.
   */
  requestCommitmentRevision(actorRef, commitmentId, { units, effectiveFrom, at, reason = null } = {}) {
    this.actors.authorize(actorRef, "commitment.request_revision");
    const commitment = this.getCommitment(commitmentId);
    return commitment.requestRevision({
      units,
      effectiveFrom: toTime(effectiveFrom, "revision.effectiveFrom"),
      by: typeof actorRef === "string" ? actorRef : actorRef?.actorId,
      at: toTime(at, "revision.at"),
      reason,
    });
  }

  /**
   * The park accepts or rejects the revision.  Acceptance rewrites the
   * externally effective units from the revision's effective point onward and
   * adjusts the capacity reservation accordingly.  Rejection leaves the old
   * commitment untouched.
   */
  decideCommitmentRevision(actorRef, commitmentId, revisionId, { accepted, at, note = null } = {}) {
    this.actors.authorize(actorRef, accepted ? "commitment.external_accept" : "commitment.external_reject");
    const commitment = this.getCommitment(commitmentId);
    const revision = commitment.decideRevision(revisionId, {
      accepted: Boolean(accepted),
      by: actorRef,
      at: toTime(at, "revision.decide.at"),
      note,
    });
    if (!accepted) return { commitment: commitment.plain(), revision };

    const effectiveFrom = revision.effectiveFrom;
    // Rewrite the externally effective segments from effectiveFrom onward.
    const kept = commitment.segments.filter((segment) => segment.to <= effectiveFrom);
    const before = commitment.segments.find((segment) => segment.from < effectiveFrom && segment.to > effectiveFrom);
    if (before) kept.push({ ...before, to: effectiveFrom });
    commitment.segments = kept;

    if (revision.units > 0) {
      const segment = {
        from: effectiveFrom,
        to: commitment.to,
        units: revision.units,
        reservationId: `${commitment.id}:${revision.id}-segment`,
      };
      commitment.segments.push(segment);
      this._applyRevisionReservation(commitment, revision, segment);
    } else {
      // Full release from effectiveFrom onward: shorten the old reservations.
      this._releaseTail(commitment, effectiveFrom);
    }
    commitment.revisionStatus = revision.status;
    return { commitment: commitment.plain(), revision };
  }

  /**
   * Re-place the commitment's capacity reservations after an accepted
   * revision.  Reservations before `effectiveFrom` are left untouched (they are
   * already-effective history); reservations that extend past it are shortened;
   * then the revised units are reserved for the remaining interval.
   */
  _applyRevisionReservation(commitment, revision, newSegment) {
    const previousUnits = commitment.unitsAt(revision.effectiveFrom - CAPACITY_GRANULARITY) || 0;
    for (const record of this.capacity.forCommitment(commitment.id)) {
      if (record.to <= revision.effectiveFrom) continue;
      this.capacity.trimEnd(record.id, revision.effectiveFrom);
    }
    const reservation = this.capacity.reserve({
      resourceId: this.siteId,
      from: revision.effectiveFrom,
      to: commitment.to,
      units: revision.units,
      id: newSegment.reservationId,
      at: revision.decidedAt,
      asOf: revision.decidedAt,
      // A reduction of an already-effective promise is always accepted; no
      // station condition may block the counterparty from taking less power.
      // An increase is a new promise and must still fit confirmed capacity.
      allowOverpromise: revision.units <= previousUnits,
      meta: { commitmentId: commitment.id, windowId: commitment.windowId, revisionId: revision.id },
    });
    newSegment.reservationId = reservation.id;
  }

  _releaseTail(commitment, from) {
    for (const record of this.capacity.forCommitment(commitment.id)) {
      if (record.to > from) this.capacity.trimEnd(record.id, from);
    }
  }

  getCommitment(commitmentId) {
    const commitment = this.commitments.get(commitmentId);
    if (!commitment) fail("unknown_commitment", `未知承诺：${commitmentId}`, { commitmentId });
    return commitment;
  }

  listCommitments() {
    return [...this.commitments.values()].map((commitment) => commitment.plain());
  }

  /* ------------------------------------------------------------------ *
   * Delivery / fulfilment
   * ------------------------------------------------------------------ */

  /**
   * How much of an effective commitment is actually deliverable at an instant.
   *
   * Returns the three-part answer the risk situation requires:
   *   - proven:    units backed by confirmed capability at that instant
   *   - restricted: externally promised units that station conditions cannot
   *                 currently back; these may still be delivered later or need
   *                 a revision, but may not be re-promised elsewhere
   *   - unknown:   units whose status cannot be determined (e.g. offline
   *                 autonomy not yet reported, or missing telemetry for the
   *                 interval)
   */
  deliveryAt(commitmentId, at, { asOf = at } = {}) {
    const commitment = this.getCommitment(commitmentId);
    const when = toTime(at, "delivery.at");
    const decision = toTime(asOf, "delivery.asOf");
    return this._delivery(commitment, when, decision);
  }

  _delivery(commitment, when, decision) {
    const applicable = !(when < commitment.from || when >= commitment.to);
    const active = commitment.active;
    const effectiveUnits = applicable && active ? commitment.unitsAt(when) : 0;
    const capability = this.advertisedCapabilityAt(when, { asOf: decision });

    // Allocate confirmed capability across *effective* promises in the order
    // they became externally effective, then by id.  This keeps the sum of
    // `proven` across commitments within the station's real capability; a later
    // promise does not get to call the same units proven as an earlier one.
    const ordered = [...this.commitments.values()]
      .filter((item) => item.active && item.from < when + 1e-9 && item.to > when)
      .sort((a, b) => (a.external?.at ?? a.openedAt ?? 0) - (b.external?.at ?? b.openedAt ?? 0) || a.id.localeCompare(b.id));

    let remaining = capability;
    let proven = 0;
    for (const item of ordered) {
      const units = item.unitsAt(when);
      const granted = Math.min(units, remaining);
      remaining -= granted;
      if (item.id === commitment.id) proven = granted;
    }

    // The shortfall is split: whatever the unverified offline controller could
    // be delivering is `unknown` (resolvable by its reconnect report); the rest
    // is `restricted` and needs an external commitment reduction.
    const autonomy = this.autonomyExposureAt(when, { asOf: decision });
    const unknown = Math.min(autonomy.units, effectiveUnits - proven);
    const restricted = Math.max(0, effectiveUnits - proven - unknown);

    return {
      commitmentId: commitment.id,
      windowId: commitment.windowId,
      at: when,
      asOf: decision,
      applicable,
      effectiveUnits,
      proven,
      restricted,
      unknown,
      capability,
      status: !applicable || !active
        ? "not_effective"
        : proven === effectiveUnits
          ? "fully_deliverable"
          : restricted === effectiveUnits
            ? "restricted"
            : "partially_deliverable",
    };
  }

  /** Delivery decomposition over the whole remaining window, split at changes. */
  deliveryOver(commitmentId, { from = null, to = null, asOf } = {}) {
    const commitment = this.getCommitment(commitmentId);
    const start = from === null ? commitment.from : toTime(from, "deliveryOver.from");
    const end = to === null ? commitment.to : toTime(to, "deliveryOver.to");
    if (end <= start) fail("invalid_interval", "区间必须非空");
    const decision = asOf === undefined ? start : toTime(asOf, "deliveryOver.asOf");
    const points = new Set([start, end]);
    for (const point of this._capacityChangePoints(start, end)) points.add(point);
    for (const segment of commitment.segments) {
      if (segment.from > start && segment.from < end) points.add(segment.from);
      if (segment.to > start && segment.to < end) points.add(segment.to);
    }
    const sorted = [...points].sort((a, b) => a - b);
    const segments = [];
    for (let index = 0; index < sorted.length - 1; index += 1) {
      const segFrom = sorted[index];
      const segTo = sorted[index + 1];
      const delivery = this._delivery(commitment, segFrom, decision);
      segments.push({
        from: segFrom,
        to: segTo,
        effectiveUnits: delivery.effectiveUnits,
        proven: delivery.proven,
        restricted: delivery.restricted,
        unknown: delivery.unknown,
        status: delivery.status,
      });
    }
    return {
      commitmentId: commitment.id,
      windowId: commitment.windowId,
      from: start,
      to: end,
      asOf: decision,
      segments,
      totals: {
        effectiveUnits: segments.reduce((sum, item) => sum + item.effectiveUnits, 0),
        proven: segments.reduce((sum, item) => sum + item.proven, 0),
        restricted: segments.reduce((sum, item) => sum + item.restricted, 0),
        unknown: segments.reduce((sum, item) => sum + item.unknown, 0),
      },
    };
  }

  /* ------------------------------------------------------------------ *
   * Next-window availability
   * ------------------------------------------------------------------ */

  /**
   * How much the site may promise in a future window [from, to), judged now.
   * All existing reservations (including commitments whose revision is only
   * pending, and offline autonomy) are subtracted before answering.
   */
  nextWindowAvailability({ from, to, asOf = from, excludeCommitmentIds = [] } = {}) {
    const start = toTime(from, "nextWindow.from");
    const end = toTime(to, "nextWindow.to");
    if (end <= start) fail("invalid_interval", "下一窗口区间必须非空");
    const decision = toTime(asOf, "nextWindow.asOf");
    const excluded = new Set(excludeCommitmentIds);
    const exclusionIds = this.capacity.reservations
      .filter((item) => excluded.has(item.meta?.commitmentId) || excluded.has(item.meta?.windowId))
      .map((item) => item.id);
    const available = this.capacity.availableOver(this.siteId, start, end, {
      asOf: decision,
      excludeIds: exclusionIds,
    });
    // Never promise more than the station can currently confirm over the whole
    // interval, even if the contractual booking envelope has room.
    const confirmedFree = this._confirmedFreeOver(start, end, decision, excluded);
    return {
      resourceId: this.siteId,
      from: start,
      to: end,
      segments: available.segments,
      units: Math.min(available.units, confirmedFree),
      bookingFree: available.units,
      stationConfirmedFree: confirmedFree,
      asOf: decision,
      maxAvailable: this.advertisedCapabilityAt(start, { asOf: decision }),
    };
  }

  /** Advertised capability over an interval minus other unsettled external promises. */
  _confirmedFreeOver(from, to, decision, excludedCommitmentIds) {
    const points = new Set([from, to]);
    for (const point of this._capacityChangePoints(from, to)) points.add(point);
    const sorted = [...points].sort((a, b) => a - b);
    let minimum = Infinity;
    for (let index = 0; index < sorted.length - 1; index += 1) {
      const at = sorted[index];
      const capability = this.advertisedCapabilityAt(at, { asOf: decision });
      const held = this.capacity.reservations
        .filter(
          (item) =>
            item.from <= at &&
            item.to > at &&
            !(item.meta?.commitmentId && excludedCommitmentIds.has(item.meta.commitmentId)) &&
            !(item.meta?.windowId && excludedCommitmentIds.has(item.meta.windowId)),
        )
        .reduce((sum, item) => sum + item.units, 0);
      minimum = Math.min(minimum, Math.max(0, capability - held));
    }
    return minimum === Infinity ? 0 : minimum;
  }

  /**
   * A target request from the park that has not become a commitment.  This is
   * only a request: it reserves nothing, and it can never be counted as
   * adjustable capability until the park and the site actually make it a
   * commitment.
   */
  requestTarget(actorRef, { windowId, from, to, units, at } = {}) {
    this.actors.authorize(actorRef, "target.request");
    const record = {
      windowId,
      from: toTime(from, "target.from"),
      to: toTime(to, "target.to"),
      units,
      requestedAt: toTime(at, "target.at"),
      status: "requested",
    };
    this._targetRequests ??= [];
    this._targetRequests.push(record);
    return { ...record };
  }

  get targetRequests() {
    return this._targetRequests?.map((item) => ({ ...item })) ?? [];
  }

  /* ------------------------------------------------------------------ *
   * Station-side operations (all authorised)
   * ------------------------------------------------------------------ */

  isolateCluster(actorRef, clusterId, { at, reason = "safety_isolation" } = {}) {
    this.actors.authorize(actorRef, "cluster.isolate");
    const cluster = this.getCluster(clusterId);
    return cluster.isolate(at, reason);
  }

  releaseCluster(actorRef, clusterId, { at, reason = "safety_release" } = {}) {
    this.actors.authorize(actorRef, "cluster.release");
    const cluster = this.getCluster(clusterId);
    return cluster.releaseIsolation(at, reason);
  }

  /**
   * The autonomy lease on a cluster has actually been returned on site.  This
   * does not mean the cluster is usable: it re-arms the self-check/config gate.
   */
  returnClusterLease(actorRef, clusterId, { at, reason = "autonomy_lease_returned" } = {}) {
    this.actors.authorize(actorRef, "cluster.release");
    return this.getCluster(clusterId).returnAutonomyLease(at, reason);
  }

  recordClusterSelfCheck(actorRef, clusterId, { at, passed, detail = null } = {}) {
    this.actors.authorize(actorRef, "cluster.self_check");
    return this.getCluster(clusterId).recordSelfCheck({ at, passed, detail });
  }

  confirmClusterConfiguration(actorRef, clusterId, { at, targetPower, note = null } = {}) {
    this.actors.authorize(actorRef, "cluster.config_confirm");
    return this.getCluster(clusterId).confirmConfiguration({ at, targetPower, note });
  }

  confirmControllerBoundary(actorRef, boundary) {
    this.actors.authorize(actorRef, "controller.boundary");
    return this.controller.confirmBoundary(boundary);
  }

  setControllerConnection(actorRef, { online, at, reason = null } = {}) {
    this.actors.authorize(actorRef, "controller.reconnect");
    return this.controller.setConnection(online, at, reason);
  }

  reportControllerAutonomy(actorRef, report) {
    this.actors.authorize(actorRef, "controller.autonomy_report");
    return this.controller.recordOfflineAutonomy(report);
  }

  confirmControllerReconnect(actorRef, reconnect) {
    this.actors.authorize(actorRef, "controller.reconnect");
    return this.controller.confirmReconnect(reconnect);
  }

  /** Ingest telemetry through the site so the role gate and dedupe are central. */
  ingestTelemetry(actorRef, clusterId, sample) {
    this.actors.authorize(actorRef, "telemetry.ingest");
    return this.getCluster(clusterId).ingestTelemetry(sample);
  }

  ingestMeterReading(actorRef, reading) {
    this.actors.authorize(actorRef, "meter.ingest");
    return this.meter.ingest(reading);
  }

  /** Dispatcher issues a target to the controller; the controller acknowledges it. */
  issueTarget(actorRef, { windowId, units, allocations = null, at } = {}) {
    this.actors.authorize(actorRef, "target.issue");
    return this.controller.distributeTarget({ at, windowId, totalUnits: units, allocations });
  }

  acknowledgeTarget(actorRef, targetId, at) {
    this.actors.authorize(actorRef, "target.acknowledge");
    return this.controller.acknowledgeTarget(targetId, at);
  }

  /**
   * Settle a window using meter evidence.  Settlement is allowed even when the
   * window was under-delivered; it records the three-part fulfilment together
   * with the meter measurement, and marks the window settled so it no longer
   * appears as an open risk.
   */
  settleWindow(actorRef, commitmentId, { at } = {}) {
    this.actors.authorize(actorRef, "window.settle");
    const commitment = this.getCommitment(commitmentId);
    const when = toTime(at, "settle.at");
    if (commitment.settled) fail("already_settled", `窗口 ${commitment.windowId} 已结算`);
    const measurement = this.meter.measureWindow(commitment.from, commitment.to);
    const delivery = this.deliveryOver(commitment.id, { asOf: when });
    commitment.settled = true;
    commitment.settledAt = when;
    commitment.settledBy = typeof actorRef === "string" ? actorRef : actorRef?.actorId;
    // A settled window no longer holds capacity for the future.  Release every
    // remaining reservation for this commitment, including any segment that a
    // late settlement still had booked past the settlement instant.
    for (const record of this.capacity.forCommitment(commitment.id)) this.capacity.release(record.id);
    return {
      commitmentId: commitment.id,
      windowId: commitment.windowId,
      from: commitment.from,
      to: commitment.to,
      settledAt: when,
      measurement,
      delivery,
      externalUnits: commitment.units,
      discrepancy: measurement.measuredUnits - commitment.units,
    };
  }

  /* ------------------------------------------------------------------ *
   * Reporting
   * ------------------------------------------------------------------ */

  /**
   * Instantly answer "how much may a brand-new request promise right now?"
   * (as opposed to `nextWindowAvailability`, which is interval-aware).
   *
   * The base is what the station can *confirm* right now.  Only promises that
   * still cover future time reduce it; a window that has ended is no longer
   * adjustable capacity even if its settlement is still open.  Offline autonomy
   * is already excluded from the advertised figure, so it is not subtracted a
   * second time; it is reported separately for transparency.
   */
  netAvailableToNewRequests(asOf) {
    const decision = toTime(asOf, "netAvailable.asOf");
    // Only promises that still cover future time reduce what a new request can
    // take.  A window that has already ended is no longer adjustable capacity,
    // even if its settlement is still open.
    const active = [...this.commitments.values()].filter(
      (commitment) => commitment.active && !commitment.settled && commitment.to > decision,
    );
    const activeUnits = active.reduce((sum, commitment) => sum + commitment.units, 0);
    // Base the answer on what the station can *confirm* right now, not on the
    // contractual booking ceiling.  Offline autonomy is already excluded from
    // the advertised figure, so it is never subtracted twice.
    const advertised = this.advertisedCapabilityAt(decision, { asOf: decision });
    const autonomy = this.autonomyExposureAt(decision, { asOf: decision });
    return {
      asOf: decision,
      advertised,
      activeUnits,
      unverifiedOfflineAutonomy: autonomy.exposed,
      units: Math.max(0, advertised - activeUnits),
      activeCommitments: active.map((commitment) => ({ id: commitment.id, windowId: commitment.windowId, units: commitment.units })),
    };
  }

  /**
   * One-call operational explain for a commitment at an instant: why the
   * station has this capability, how much of the commitment is fulfilled, and
   * which configuration is actually effective.
   */
  explainCommitment(commitmentId, at, { asOf = at } = {}) {
    const commitment = this.getCommitment(commitmentId);
    const when = toTime(at, "explain.at");
    const decision = toTime(asOf, "explain.asOf");
    const delivery = this._delivery(commitment, when, decision);
    const capability = this.capabilityReport(when, { asOf: decision });
    const configurations = [...this.clusters.values()].map((cluster) => {
      const state = cluster.stateAt(Math.min(when, decision));
      return {
        clusterId: cluster.clusterId,
        epoch: state.epoch,
        bmsVersion: state.bmsVersion,
        effectiveConfiguration: state.configurations.at(-1) ?? null,
      };
    });
    return {
      commitment: {
        id: commitment.id,
        windowId: commitment.windowId,
        from: commitment.from,
        to: commitment.to,
        effectiveUnits: commitment.unitsAt(when),
        status: commitment.status,
      },
      capability,
      delivery,
      configurations,
      pendingRevision: commitment.pendingRevision,
    };
  }

  /**
   * One call that answers the operational handover questions for a window:
   *   - which part is still deliverable while the risk is unresolved;
   *   - whether the external counterparty actually accepted a revision;
   *   - how much the next window may promise once the cluster is released.
   */
  handoverBoard({ commitmentId, at, nextFrom, nextTo } = {}) {
    const when = toTime(at, "handoverBoard.at");
    let target = null;
    if (commitmentId) target = this.getCommitment(commitmentId);
    else {
      const risk = this.findOpenRiskWindow(when);
      if (risk) target = this.getCommitment(risk.commitment.id);
    }
    if (!target) return { at: when, message: "没有处于风险且未结清的窗口" };

    const delivery = this.deliveryAt(target.id, when);
    const pending = target.pendingRevision;
    const acceptedRevisions = target.revisions.filter((revision) => revision.status === "accepted");
    const next = nextFrom !== undefined && nextTo !== undefined
      ? this.nextWindowAvailability({ from: nextFrom, to: nextTo, asOf: when })
      : null;

    return {
      at: when,
      window: { id: target.id, windowId: target.windowId, from: target.from, to: target.to, status: target.status, settled: Boolean(target.settled) },
      whileWaiting: {
        effectiveUnits: delivery.effectiveUnits,
        proven: delivery.proven,
        restricted: delivery.restricted,
        unknown: delivery.unknown,
        status: delivery.status,
      },
      externalRevision: {
        pending: pending ? { units: pending.units, effectiveFrom: pending.effectiveFrom, status: pending.status } : null,
        accepted: acceptedRevisions.map((revision) => ({
          units: revision.units,
          effectiveFrom: revision.effectiveFrom,
          acceptedBy: revision.decidedBy,
          acceptedAt: revision.decidedAt,
        })),
        stillOriginal: acceptedRevisions.length === 0,
      },
      nextWindow: next
        ? {
            from: next.from,
            to: next.to,
            units: next.units,
            bookingFree: next.bookingFree,
            stationConfirmedFree: next.stationConfirmedFree,
          }
        : null,
    };
  }

  /**
   * Find the effective, unsettled window that is currently at risk.  "Unsettled"
   * means the window has not been settled and is not fully in the past.
   */
  findOpenRiskWindow(at) {
    const when = toTime(at, "findOpenRiskWindow.at");
    const candidates = [...this.commitments.values()].filter((commitment) => {
      if (!commitment.active) return false;
      if (commitment.settled) return false;
      if (when < commitment.from || when >= commitment.to) return false;
      return true;
    });    if (candidates.length === 0) return null;
    // Most constrained first.
    const scored = candidates.map((commitment) => {
      const delivery = this._delivery(commitment, when, when);
      return { commitment, delivery, shortfall: delivery.restricted + delivery.unknown };
    });
    scored.sort((a, b) => b.shortfall - a.shortfall || a.commitment.from - b.commitment.from);
    const chosen = scored[0];
    return {
      commitment: chosen.commitment.plain(),
      delivery: chosen.delivery,
      alternatives: scored.slice(1).map((item) => ({ commitmentId: item.commitment.id, delivery: item.delivery })),
    };
  }
}

export { DomainError, toTime, fail };
