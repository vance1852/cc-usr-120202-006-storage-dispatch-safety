import { fail } from "./errors.mjs";

let commitmentCounter = 0;

/**
 * An externally effective dispatch commitment.
 *
 * Key rule: a commitment that has been accepted by the park may only change
 * through a revision that the park itself accepts.  There is no "cancel" or
 * "update" that silently removes it.  Until acceptance, the old units remain
 * effective, and any station shortfall is reported as `restricted`.
 *
 * `segments` are the externally effective units over time.  Reservations in the
 * capacity book mirror these segments, so future capacity is not double-sold
 * while a revision is still pending.
 */
export class Commitment {
  constructor({ siteId, windowId, from, to, units, minUnits = 0, fallback = null, id } = {}) {
    if (!windowId) fail("invalid_commitment", "承诺缺少 windowId");
    if (typeof units !== "number" || !Number.isFinite(units) || units < 0) {
      fail("invalid_commitment", "承诺 units 必须是非负数值", { units });
    }
    this.id = id ?? `${siteId ?? "site"}:${windowId}:commitment-${++commitmentCounter}`;
    this.siteId = siteId ?? "site";
    this.windowId = windowId;
    this.from = from;
    this.to = to;
    this.minUnits = minUnits;
    this.fallback = fallback;
    this.status = "pending_external";
    this.external = null;
    this.revisions = [];
    this.segments = [{ from, to, units, reservationId: `${this.id}:segment-0` }];
    this.openedBy = null;
    this.openedAt = null;
    this.createdAt = null;
  }

  get units() {
    // The externally effective amount at the end of the window.  A full release
    // leaves only a prefix, so the tail amount is 0 even though earlier segments
    // remain as history.
    const tail = this.segments.findLast((segment) => segment.to >= this.to - 1e-9);
    if (tail) return tail.units;
    return this.segments.at(-1)?.units ?? 0;
  }

  /** Externally effective units at an instant. */
  unitsAt(at) {
    if (at < this.from || at >= this.to) return 0;
    const segment = this.segments.find((item) => item.from <= at && item.to > at);
    return segment?.units ?? 0;
  }

  get active() {
    return this.status === "active" || this.status === "active_restricted";
  }

  get pendingRevision() {
    return this.revisions.find((revision) => revision.status === "pending") ?? null;
  }

  externalAccept({ by, at, note = null } = {}) {
    if (this.status !== "pending_external") fail("commitment_not_pending", `承诺 ${this.id} 不处于待外部确认状态`);
    this.external = { acceptedBy: by, at, note };
    this.status = "active";
    return { ...this.external };
  }

  externalReject({ by, at, note = null } = {}) {
    if (this.status !== "pending_external") fail("commitment_not_pending", `承诺 ${this.id} 不处于待外部确认状态`);
    this.external = { rejectedBy: by, at, note };
    this.status = "rejected";
    return { ...this.external };
  }

  requestRevision({ units, effectiveFrom, by, at, reason = null } = {}) {
    if (!this.active) fail("commitment_not_active", `承诺 ${this.id} 尚未对外生效，不能改约`);
    if (typeof units !== "number" || !Number.isFinite(units) || units < 0) {
      fail("invalid_commitment", "改约 units 必须是非负数值", { units });
    }
    if (!(effectiveFrom >= this.from && effectiveFrom < this.to)) {
      fail("invalid_revision", "改约生效点必须位于原承诺区间内", { effectiveFrom, from: this.from, to: this.to });
    }
    if (this.pendingRevision) fail("revision_pending", `承诺 ${this.id} 已有待外部确认的改约`);
    const revision = {
      id: `${this.id}:revision-${this.revisions.length + 1}`,
      units,
      effectiveFrom,
      requestedBy: by,
      requestedAt: at,
      reason,
      status: "pending",
      decidedBy: null,
      decidedAt: null,
      note: null,
    };
    this.revisions.push(revision);
    return { ...revision };
  }

  decideRevision(revisionId, { accepted, by, at, note = null } = {}) {
    const revision = this.revisions.find((item) => item.id === revisionId);
    if (!revision) fail("revision_not_found", `改约不存在：${revisionId}`);
    if (revision.status !== "pending") fail("revision_decided", `改约 ${revisionId} 已有结论`);
    revision.status = accepted ? "accepted" : "rejected";
    revision.decidedBy = by;
    revision.decidedAt = at;
    revision.note = note;
    return { ...revision };
  }

  /** Effective units during [from, to) per segment, including zero gaps. */
  unitsOver(from, to) {
    const start = Math.max(from, this.from);
    const end = Math.min(to, this.to);
    if (end <= start) return [];
    const points = new Set([start, end]);
    for (const segment of this.segments) {
      if (segment.from > start && segment.from < end) points.add(segment.from);
      if (segment.to > start && segment.to < end) points.add(segment.to);
    }
    const sorted = [...points].sort((a, b) => a - b);
    const result = [];
    for (let index = 0; index < sorted.length - 1; index += 1) {
      const segFrom = sorted[index];
      const segTo = sorted[index + 1];
      const segment = this.segments.find((item) => item.from <= segFrom && item.to > segFrom);
      result.push({ from: segFrom, to: segTo, units: segment?.units ?? 0, segmentId: segment?.reservationId ?? null });
    }
    return result;
  }

  plain() {
    return {
      id: this.id,
      siteId: this.siteId,
      windowId: this.windowId,
      from: this.from,
      to: this.to,
      minUnits: this.minUnits,
      fallback: this.fallback,
      status: this.status,
      external: this.external ? { ...this.external } : null,
      units: this.units,
      segments: this.segments.map((segment) => ({ ...segment })),
      revisions: this.revisions.map((revision) => ({ ...revision })),
      openedBy: this.openedBy,
      openedAt: this.openedAt,
      settled: Boolean(this.settled),
      settledAt: this.settledAt ?? null,
    };
  }
}
