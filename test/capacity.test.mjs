import test from "node:test";
import assert from "node:assert/strict";
import { CapacityBook } from "../src/capacity.mjs";

function book(capacity = 10) {
  return new CapacityBook({ capacityOf: (resourceId, at) => capacity });
}

test("区间预留按段检查，重叠超限会失败", () => {
  const b = book(10);
  b.reserve({ from: 10, to: 20, units: 6 });
  assert.throws(() => b.reserve({ from: 10, to: 20, units: 5 }), (error) => error.code === "capacity_conflict");
  const ok = b.reserve({ from: 15, to: 20, units: 4 });
  assert.equal(ok.units, 4);
});

test("能力随时间变化的段边界被正确切分", () => {
  const b = new CapacityBook({
    capacityOf: (resourceId, at) => (at < 15 ? 10 : 4),
    boundaryProvider: () => [15],
  });
  const result = b.availableOver("site", 10, 20);
  assert.deepEqual(result.segments.map((segment) => [segment.from, segment.to, segment.available]), [[10, 15, 10], [15, 20, 4]]);
  // The interval promise is bounded by its tightest segment.
  assert.equal(result.units, 4);
});

test("缩减预留不需要容量重检，扩大预留需要", () => {
  const b = book(10);
  const reserved = b.reserve({ id: "r1", from: 10, to: 20, units: 10 });
  // Trim r1 so [15,20) is free again; trimming never re-checks capacity.
  const trimmed = b.trimEnd(reserved.id, 15);
  assert.equal(trimmed.to, 15);
  assert.equal(b.availableAt("site", 16), 10);

  // A new reservation can take the freed tail, but not more than 10.
  b.reserve({ from: 15, to: 20, units: 5, id: "r2" });
  assert.equal(b.availableAt("site", 16), 5);
  assert.throws(() => b.reserve({ from: 15, to: 20, units: 6, id: "r3" }), (error) => error.code === "capacity_conflict");
});

test("allowOverpromise 只用于已生效承诺，不检查站内确认量", () => {
  const b = book(2);
  // A normal reservation cannot exceed the confirmed 2 units...
  assert.throws(() => b.reserve({ from: 10, to: 20, units: 6 }), (error) => error.code === "capacity_conflict");
  // ...but an already-effective promise may be booked even if station power is
  // currently lower, because it will be reported as restricted delivery.
  const promise = b.reserve({ from: 10, to: 20, units: 6, allowOverpromise: true });
  assert.equal(promise.units, 6);
});
