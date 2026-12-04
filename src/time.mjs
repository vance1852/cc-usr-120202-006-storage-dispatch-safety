import { fail } from "./errors.mjs";

/**
 * The project deliberately accepts either ISO-8601 strings, `Date` objects or
 * finite numeric clock values.  Synthetic exercises often use small relative
 * ticks (25, 34, ...), while production data uses epoch milliseconds.  We
 * normalise both to a finite number so comparisons inside the domain never mix
 * string and numeric ordering.
 */
export function toTime(value, field = "time") {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) {
    const ms = value.getTime();
    if (Number.isFinite(ms)) return ms;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return fail("invalid_time", `${field} 不是有效时间`, { field, value });
}

export function optionalTime(value, field = "time") {
  return value === undefined || value === null ? null : toTime(value, field);
}

export function isTime(value) {
  try {
    toTime(value);
    return true;
  } catch {
    return false;
  }
}
