/**
 * The queue's clock. Rust reads `crate::clock::system_now` (`payload.rs:385` `unix_now`) and
 * `system_timestamp` for row times. Tests pin it with `travelTo`, the way `Application::travel_to` does.
 */

import { formatNs } from "../cache/encode.ts";

let nowMs: () => number = () => Date.now();

/** Unix seconds, saturating at the jiff range the database driver stores (`payload.rs:385`). */
export function unixNow(): number {
  const seconds = Math.floor(nowMs() / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return 0;
  return Math.min(seconds, 253_402_300_799);
}

export function nowMillis(): number {
  return nowMs();
}

/** Pin the clock to a unix instant, or pass `null` to follow the system clock again. */
export function travelTo(unixSeconds: number | null): void {
  nowMs = unixSeconds === null ? () => Date.now() : () => unixSeconds * 1000;
}

/** MySQL `DATETIME(6)` for an instant in milliseconds, UTC (`cache/encode.ts` `formatNs`). */
export function datetimeFromMs(ms: number): string {
  if (!Number.isFinite(ms)) return formatNs(253_402_300_799n * 1_000_000_000n, 6);
  const clamped = Math.min(Math.max(Math.trunc(ms), 0), 253_402_300_799_000);
  return formatNs(BigInt(clamped) * 1_000_000n, 6);
}

export function datetimeNow(): string {
  return datetimeFromMs(nowMillis());
}

/** `checked_add` of a delay onto `fromMs`, saturating at the timestamp maximum. */
export function addDelay(fromMs: number, delayMs: number): number {
  if (!(delayMs > 0)) return fromMs;
  const sum = fromMs + delayMs;
  if (!Number.isFinite(sum)) return 253_402_300_799_000;
  return Math.min(sum, 253_402_300_799_000);
}

/**
 * jiff's unsigned friendly duration (`time/exact.rs:71`), for timeout messages: `1m`, `90s`, `1h 2m`.
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const total = Math.trunc(ms);
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  const millis = total % 1000;
  const parts: string[] = [];
  if (hours) parts.push(`${hours}h`);
  if (minutes) parts.push(`${minutes}m`);
  if (seconds) parts.push(`${seconds}s`);
  if (millis) parts.push(`${millis}ms`);
  return parts.join(" ") || "0s";
}
