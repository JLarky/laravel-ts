/**
 * A point in time as Laravel Rust serializes it: jiff's `Timestamp` Display, i.e. RFC 3339 in UTC with
 * a `Z` suffix and fractional seconds only when non-zero, e.g. `2026-01-01T00:00:00Z`.
 */
export type Timestamp = string;

const DATETIME = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?$/;

/** Format a MySQL DATETIME text (`2026-01-01 00:00:00[.ffffff]`, stored as UTC) as a jiff timestamp. */
export function timestampFromDatetime(text: string): Timestamp {
  const m = DATETIME.exec(text);
  if (!m) return text;
  const fraction = m[3] ? m[3].replace(/0+$/, "") : "";
  return `${m[1]}T${m[2]}${fraction ? "." + fraction : ""}Z`;
}

/** Format a Date (an instant) as a jiff timestamp. */
export function timestampFromDate(date: Date): Timestamp {
  // toISOString is always `YYYY-MM-DDTHH:MM:SS.mmmZ`.
  const iso = date.toISOString();
  const fraction = iso.slice(20, 23).replace(/0+$/, "");
  return `${iso.slice(0, 19)}${fraction ? "." + fraction : ""}Z`;
}
