import { fail } from "./errors.mjs";
import { toTime } from "./time.mjs";

/**
 * The site controller distributes the station target across clusters.  It has
 * a communication state of its own: when it is offline it may keep honouring a
 * previously confirmed *site-level boundary* autonomously, but any power it has
 * not confirmed remains outside the site's advertised adjustable capability
 * until it reconnects and reports.
 */
export class SiteController {
  constructor(spec = {}) {
    this.controllerId = spec.controllerId ?? "site-controller";
    this.epoch = String(spec.epoch ?? "controller-epoch-1");
    this._initialOnline = Boolean(spec.online ?? true);
    /** @type {Array<{at:number, online:boolean, reason:string|null, seq:number}>} */
    this._connectionChanges = [];
    this._boundaries = [];
    this._reports = [];
    this._targets = [];
    this._seq = 0;
  }

  get online() {
    return this.onlineAt(Number.POSITIVE_INFINITY);
  }

  /** Connection state folded at an instant. */
  onlineAt(at) {
    const when = toTime(at, "onlineAt.at");
    const change = this._connectionChanges.filter((item) => item.at <= when).at(-1);
    return change ? change.online : this._initialOnline;
  }

  setConnection(online, at, reason = null) {
    const when = toTime(at, "setConnection.at");
    this._connectionChanges.push({ at: when, online: Boolean(online), reason, seq: ++this._seq });
    return { at: when, online: Boolean(online), reason };
  }

  stateAt(at) {
    const when = toTime(at, "stateAt.at");
    const change = this._connectionChanges.filter((item) => item.at <= when).at(-1);
    return {
      online: change ? change.online : this._initialOnline,
      at: change?.at ?? null,
      reason: change?.reason ?? null,
    };
  }

  /**
   * Confirm a station-level boundary: which clusters the controller may lean on
   * and how much while offline.  This is the *only* envelope in which offline
   * autonomy is permitted.
   */
  confirmBoundary({ at, clusters, units, note = null, id } = {}) {
    const when = toTime(at, "boundary.at");
    if (typeof units !== "number" || !Number.isFinite(units) || units < 0) {
      fail("invalid_boundary", "站级边界必须给出非负 units", { units });
    }
    if (!Array.isArray(clusters) || clusters.length === 0) fail("invalid_boundary", "站级边界必须列出参与的簇");
    const boundary = { id: id ?? `boundary-${++this._seq}`, at: when, clusters: [...clusters], units, note };
    this._boundaries.push(boundary);
    return { ...boundary };
  }

  get boundaries() {
    return this._boundaries.map((boundary) => ({ ...boundary }));
  }

  changePoints() {
    return this._connectionChanges.map((change) => change.at).concat(this._boundaries.map((boundary) => boundary.at));
  }

  boundaryAt(at) {
    const when = toTime(at, "boundaryAt.at");
    return this._boundaries.filter((boundary) => boundary.at <= when).at(-1) ?? null;
  }

  /**
   * While offline inside a confirmed boundary the controller may act on its
   * own.  The station records what the controller claims it has been doing, but
   * until the controller reconnects and the amount is confirmed, that power is
   * "unverified" and cannot be advertised as available.
   */
  recordOfflineAutonomy({ at, boundaryId, unitsUsed, note = null } = {}) {
    const when = toTime(at, "offlineAutonomy.at");
    const boundary = boundaryId ? this._boundaries.find((item) => item.id === boundaryId) : this.boundaryAt(when);
    if (!boundary) fail("no_confirmed_boundary", "控制器离线自治前没有已确认的站级边界");
    if (unitsUsed !== undefined && (typeof unitsUsed !== "number" || !Number.isFinite(unitsUsed))) {
      fail("invalid_number", "unitsUsed 必须是有限数值", { unitsUsed });
    }
    const report = {
      at: when,
      boundaryId: boundary.id,
      unitsUsed: unitsUsed ?? null,
      note,
      verified: false,
      verifiedAt: null,
    };
    this._reports.push(report);
    return { ...report };
  }

  /** The controller reconnects and confirms what it has actually done. */
  confirmReconnect({ at, note = null } = {}) {
    const when = toTime(at, "confirmReconnect.at");
    this.setConnection(true, when, note ?? "reconnected");
    const confirmed = [];
    for (const report of this._reports) {
      if (!report.verified && report.at <= when) {
        report.verified = true;
        report.verifiedAt = when;
        confirmed.push({ ...report });
      }
    }
    return { at: when, reports: confirmed };
  }

  get autonomyReports() {
    return this._reports.map((report) => ({ ...report }));
  }

  /**
   * Unverified offline power at a decision instant.  Only counts when the
   * controller is actually offline and holds an unconfirmed boundary envelope;
   * once reconnect is confirmed the power becomes verifiable instead.
   */
  unverifiedPowerAt(at) {
    const when = toTime(at, "unverifiedPowerAt.at");
    if (this.onlineAt(when)) return { units: 0, boundary: null, reports: [] };
    const boundary = this.boundaryAt(when);
    if (!boundary) return { units: 0, boundary: null, reports: [] };
    const reports = this._reports.filter((report) => report.at <= when && !report.verified);
    // Once the controller has reconnected and every report for this boundary is
    // verified, the envelope is explained and no longer counts as unknown.
    const boundaryReports = this._reports.filter((report) => report.boundaryId === boundary.id && report.at <= when);
    if (boundaryReports.length > 0 && reports.length === 0) {
      return { units: 0, boundary, reports: [] };
    }
    return { units: boundary.units, boundary, reports: reports.map((report) => ({ ...report })) };
  }

  /** Record the per-cluster target the controller is actually distributing. */
  distributeTarget({ at, windowId, totalUnits, allocations, note = null } = {}) {
    const when = toTime(at, "distributeTarget.at");
    if (typeof totalUnits !== "number" || !Number.isFinite(totalUnits) || totalUnits < 0) {
      fail("invalid_target", "目标必须是非负数值", { totalUnits });
    }
    const target = {
      id: `${windowId ?? "window"}-target-${++this._seq}`,
      at: when,
      windowId: windowId ?? null,
      totalUnits,
      allocations: { ...(allocations ?? {}) },
      note,
      acknowledged: false,
      acknowledgedAt: null,
    };
    this._targets.push(target);
    return { ...target };
  }

  get targets() {
    return this._targets.map((target) => ({ ...target }));
  }

  /** The controller acknowledges a target it actually received. */
  acknowledgeTarget(id, at) {
    const target = this._targets.find((item) => item.id === id);
    if (!target) fail("unknown_target", `未知目标：${id}`);
    target.acknowledged = true;
    target.acknowledgedAt = toTime(at, "acknowledgeTarget.at");
    return { ...target };
  }

  targetsFor(windowId) {
    return this._targets.filter((target) => target.windowId === windowId).map((target) => ({ ...target }));
  }

  confirmedTargetsFor(windowId, at = Number.POSITIVE_INFINITY) {
    return this.targetsFor(windowId).filter((target) => target.acknowledged && target.acknowledgedAt <= toTime(at, "at"));
  }

  plain() {
    return {
      controllerId: this.controllerId,
      epoch: this.epoch,
      online: this.online,
      boundary: this._boundaries.at(-1) ?? null,
    };
  }
}
