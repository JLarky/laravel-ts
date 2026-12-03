/**
 * Value text and database expirations.
 *
 * The repository stores `serde_json::to_string` (`repository.rs:688-694`). `JSON.stringify` matches
 * that for the values that cross a process boundary: strings, finite numbers, booleans, null,
 * arrays, and objects (string keys, insertion order). An integer is its decimal digits, so a store
 * can increment it in place (`store.rs:56-58`). A `bigint` is written the same way, as Rust's `i64`.
 *
 * Expirations in the database store round up to the connection's time precision
 * (`database.rs:391-402` in laravel-rust-0.1.4) so a write that truncates doesn't expire the value early.
 */

import { CacheError, UnusableValueError } from "./error.ts";

const I64_MAX = 9223372036854775807n;
const I64_MIN = -9223372036854775808n;
const NS = 1_000_000_000n;

/** jiff `Timestamp::MAX` (`9999-12-31T23:59:59.999999999Z`), the overflow sentinel `expiration` returns. */
export const MAX_NS = 253402300799n * NS + 999_999_999n;

export function encode(value: unknown): string {
  if (typeof value === "bigint") {
    if (value > I64_MAX || value < I64_MIN) {
      throw new CacheError("the value can't be cached");
    }
    return value.toString();
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new CacheError("the value can't be cached");
  }
  const text = JSON.stringify(value);
  if (text === undefined) throw new CacheError("the value can't be cached");
  return text;
}

export function decode<T>(value: string): T {
  return JSON.parse(value) as T;
}

/** `store.rs:419` `add_to_integer`: parse `value` as an `i64` and add `by`. */
export function addToInteger(key: string, value: string, by: number): number {
  if (!Number.isSafeInteger(by)) throw overflow(key);
  if (!/^-?\d+$/.test(value)) throw notAnInteger(key);
  const current = BigInt(value);
  const next = current + BigInt(by);
  if (next > I64_MAX || next < I64_MIN) throw overflow(key);
  const asNumber = Number(next);
  if (!Number.isSafeInteger(asNumber)) throw overflow(key);
  return asNumber;
}

export function notAnInteger(key: string): UnusableValueError {
  return new UnusableValueError(`the cached value of \`${key}\` isn't an integer`);
}

export function overflow(key: string): UnusableValueError {
  return new UnusableValueError(`incrementing the cached value of \`${key}\` overflows`);
}

/**
 * `database.rs:394` `expiration`: `now + ttl`, rounded up to `precision` fractional digits
 * (0–9). A sum that doesn't fit in `Timestamp::MAX` is `Timestamp::MAX`.
 */
export function roundExpirationNs(nowNs: bigint, ttlNs: bigint, precision: number): bigint {
  if (ttlNs < 0n) ttlNs = 0n;
  if (nowNs >= MAX_NS || ttlNs > MAX_NS - nowNs) return MAX_NS;
  let expires = nowNs + ttlNs;
  const digits = Math.min(9, Math.max(0, precision));
  const step = 10n ** BigInt(9 - digits);
  const rem = expires % step;
  if (rem !== 0n) expires += step - rem;
  return expires > MAX_NS ? MAX_NS : expires;
}

/** MySQL `DATETIME(precision)` text for `ns`, UTC. Precision 6 matches the framework default. */
export function formatNs(ns: bigint, precision = 6): string {
  const digits = Math.min(6, Math.max(0, precision));
  if (ns >= MAX_NS) {
    return digits === 0 ? "9999-12-31 23:59:59" : `9999-12-31 23:59:59.${"9".repeat(digits)}`;
  }
  const sec = ns / NS;
  const frac = ns % NS;
  const date = new Date(Number(sec) * 1000);
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  const wall =
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
  if (digits === 0) return wall;
  return `${wall}.${String(frac).padStart(9, "0").slice(0, digits)}`;
}

/** When a value written now with `ttlMs` expires, as a MySQL datetime. */
export function expirationDatetime(ttlMs: number, precision = 6, nowNs = BigInt(Date.now()) * 1_000_000n): string {
  if (!Number.isFinite(ttlMs)) return formatNs(MAX_NS, precision);
  const ttlNs = BigInt(Math.trunc(ttlMs)) * 1_000_000n;
  return formatNs(roundExpirationNs(nowNs, ttlNs, precision), precision);
}

/** The application's clock as a MySQL datetime, for `expiration > now` (`database.rs:387`). */
export function nowDatetime(precision = 6): string {
  return formatNs(BigInt(Date.now()) * 1_000_000n, precision);
}
