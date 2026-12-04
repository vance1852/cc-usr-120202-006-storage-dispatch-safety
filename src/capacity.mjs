import { fail } from "./errors.mjs";

let reservationCounter = 0;

function number(value, field) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail("invalid_number", `${field} 必须是有限数值`, { field, value });
  }
  return value;
}

/**
 * Interval reservations over time-varying capacity.
 *
 * Capacity is a function of time because clusters are isolated, released,
 * reconfigured or replaced.  A reservation is grantable only if, on every
 * segment of the requested interval, the provider still confirms enough units
 * after all existing overlapping reservations are counted.  That is what
 * prevents the same unreleased power from being promised to two windows.
 *
 * `capacityOf(resourceId, at, asOf)` returns the confirmed capability at
 * instant `at`, judged from decision time `asOf` (which may be later than `at`
 * for a retrospective query or earlier for a projection).
 */
export class CapacityBook {
  /**
   * @param {object} options
   * @param {(resourceId: string, at: number, asOf: number) => number} options.capacityOf
   * @param {(resourceId: string, from: number, to: number) => number[]} [options.boundaryProvider]
   */
  constructor({ capacityOf, boundaryProvider } = {}) {
    if (typeof capacityOf !== "function") fail("invalid_capacity_book", "capacityOf 必须是函数");
    this._capacityOf = capacityOf;
    this._boundaryProvider = boundaryProvider ?? (() => []);
    /** @type {Map<string, object>} */
    this._reservations = new Map();
  }

  get reservations() {
    return [...this._reservations.values()].map((item) => ({ ...item, meta: { ...item.meta } }));
  }

  reserve({ resourceId = "site", from, to, units, id, meta = {}, at, asOf, allowOverpromise = false } = {}) {
    const start = number(from, "reserve.from");
    const end = number(to, "reserve.to");
    if (end <= start) fail("invalid_interval", "预留区间必须非空", { from: start, to: end });
    const amount = number(units, "reserve.units");
    if (amount < 0) fail("invalid_reservation", "预留数量不能为负", { units: amount });
    if (amount === 0) return { id: null, resourceId, from: start, to: end, units: 0, meta: { ...meta } };

    const reservationId = id ?? `${resourceId}-reservation-${++reservationCounter}`;
    if (this._reservations.has(reservationId)) fail("reservation_duplicate", `预留标识重复：${reservationId}`);

    const decision = asOf === undefined ? start : number(asOf, "reserve.asOf");
    // `allowOverpromise` is for an *already-effective* promise: station
    // conditions may lower confirmed capability below it, which is reported as
    // restricted delivery, not as a booking conflict.
    if (!allowOverpromise) {
      const check = this._evaluate(resourceId, start, end, amount, decision);
      if (!check.ok) {
        fail("capacity_conflict", "确认容量不足以预留", {
          resourceId,
          from: start,
          to: end,
          units: amount,
          segments: check.segments,
          conflicts: check.conflicts,
        });
      }
    }

    const reservation = {
      id: reservationId,
      resourceId,
      from: start,
      to: end,
      units: amount,
      createdAt: at === undefined ? null : number(at, "reserve.at"),
      meta: { ...meta },
    };
    this._reservations.set(reservationId, reservation);
    return { ...reservation, meta: { ...reservation.meta } };
  }

  release(id) {
    const reservation = this._reservations.get(id);
    if (!reservation) return null;
    this._reservations.delete(id);
    return { ...reservation, meta: { ...reservation.meta } };
  }

  /** Reservations carrying a given commitment identifier in their metadata. */
  forCommitment(commitmentId) {
    return this.reservations.filter((item) => item.meta?.commitmentId === commitmentId);
  }

  /**
   * Shorten a reservation so it ends at `at`.  Shrinking never needs a capacity
   * re-check: giving power back cannot create a conflict.
   */
  trimEnd(id, at) {
    const reservation = this._reservations.get(id);
    if (!reservation) return null;
    const when = number(at, "trimEnd.at");
    if (when <= reservation.from) {
      this._reservations.delete(id);
      return null;
    }
    if (when < reservation.to) reservation.to = when;
    return this.get(id);
  }

  get(id) {
    const reservation = this._reservations.get(id);
    return reservation ? { ...reservation, meta: { ...reservation.meta } } : null;
  }

  /** Units reserved on a resource at an instant (across all reservations). */
  usedAt(resourceId, at, { excludeId = null, excludeIds = [] } = {}) {
    const when = number(at, "usedAt.at");
    const excluded = new Set([...(excludeId ? [excludeId] : []), ...excludeIds]);
    return this.reservations
      .filter(
        (item) =>
          !excluded.has(item.id) &&
          item.resourceId === resourceId &&
          item.from <= when &&
          item.to > when,
      )
      .reduce((sum, item) => sum + item.units, 0);
  }

  availableAt(resourceId, at, { asOf = at, excludeId = null, excludeIds = [] } = {}) {
    const when = number(at, "availableAt.at");
    const decision = number(asOf, "availableAt.asOf");
    const capacity = this._capacityOf(resourceId, when, decision);
    return Math.max(0, capacity - this.usedAt(resourceId, when, { excludeId, excludeIds }));
  }

  /**
   * Free units over an interval, split at reservation and capacity-change
   * boundaries.  The minimum free units on any segment is what can be promised
   * for the whole interval.
   */
  availableOver(resourceId, from, to, { asOf = to, excludeId = null, excludeIds = [] } = {}) {
    const start = number(from, "availableOver.from");
    const end = number(to, "availableOver.to");
    if (end <= start) fail("invalid_interval", "区间必须非空", { from: start, to: end });
    const segments = this._segments(resourceId, start, end, number(asOf, "availableOver.asOf"), excludeId, excludeIds);
    return {
      resourceId,
      from: start,
      to: end,
      segments,
      units: segments.length ? Math.min(...segments.map((segment) => segment.available)) : 0,
    };
  }

  _times(resourceId, from, to) {
    const times = new Set([from, to]);
    for (const reservation of this._reservations.values()) {
      if (reservation.resourceId !== resourceId) continue;
      if (reservation.from > from && reservation.from < to) times.add(reservation.from);
      if (reservation.to > from && reservation.to < to) times.add(reservation.to);
    }
    for (const time of this._boundaryProvider(resourceId, from, to)) {
      if (time > from && time < to) times.add(time);
    }
    return [...times].sort((a, b) => a - b);
  }

  _segments(resourceId, from, to, asOf, excludeId = null, excludeIds = []) {
    const sorted = this._times(resourceId, from, to);
    const segments = [];
    for (let index = 0; index < sorted.length - 1; index += 1) {
      const segFrom = sorted[index];
      const segTo = sorted[index + 1];
      const capacity = this._capacityOf(resourceId, segFrom, asOf);
      const used = this.usedAt(resourceId, segFrom, { excludeId, excludeIds });
      segments.push({ from: segFrom, to: segTo, capacity, used, available: Math.max(0, capacity - used) });
    }
    return segments;
  }

  /** Throw unless the amount is grantable on every segment of the interval. */
  _evaluateOrFail(resourceId, from, to, units, asOf, id) {
    const check = this._evaluate(resourceId, from, to, units, asOf);
    if (!check.ok) {
      fail("capacity_conflict", "确认容量不足以调整预留", {
        id,
        resourceId,
        from,
        to,
        units,
        segments: check.segments,
        conflicts: check.conflicts,
      });
    }
  }

  _evaluate(resourceId, from, to, units, asOf) {
    const sorted = this._times(resourceId, from, to);
    const segments = [];
    const conflicts = [];
    let ok = true;
    for (let index = 0; index < sorted.length - 1; index += 1) {
      const segFrom = sorted[index];
      const segTo = sorted[index + 1];
      const capacity = this._capacityOf(resourceId, segFrom, asOf);
      const used = this.usedAt(resourceId, segFrom);
      const available = Math.max(0, capacity - used);
      const after = capacity - used - units;
      segments.push({ from: segFrom, to: segTo, capacity, used, available, after });
      if (after < 0) {
        ok = false;
        conflicts.push({ from: segFrom, to: segTo, capacity, used, requested: units, shortBy: -after });
      }
    }
    return { ok, segments, conflicts };
  }
}
