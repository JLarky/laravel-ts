/**
 * `rate_limit.rs`: a generic cell-rate limiter. The cache stores the time the bucket is full again,
 * in nanoseconds, as decimal digits (`rate_limit.rs:327-344`). The three `#[cfg(test)]` tests cover
 * `Rate` (`rate_limit.rs:441-493`).
 */

import { createHash } from "node:crypto";
import { CacheError } from "./error.ts";
import { cacheManager } from "./manager.ts";

/** `rate_limit.rs::Limit`. */
export class Limit {
  readonly max: number;
  readonly millis: number;

  private constructor(max: number, millis: number) {
    if (!(max > 0)) throw new Error("a rate limit must allow at least one attempt");
    if (!(millis > 0)) throw new Error("a rate limit's span must be at least a millisecond");
    this.max = max;
    this.millis = millis;
  }

  /** `rate_limit.rs:38`. */
  static perSecond(max: number): Limit {
    return new Limit(max, 1_000);
  }
  /** `rate_limit.rs:49`. */
  static perMinute(max: number): Limit {
    return new Limit(max, 60_000);
  }
  /** `rate_limit.rs:60`. */
  static perHour(max: number): Limit {
    return new Limit(max, 3_600_000);
  }
  /** `rate_limit.rs:71`. */
  static perDay(max: number): Limit {
    return new Limit(max, 86_400_000);
  }
  /** `rate_limit.rs:81`. `spanMs` is the span in milliseconds. */
  static per(max: number, spanMs: number): Limit {
    return new Limit(max, spanMs);
  }
}

/** `rate_limit.rs:128` `TooManyAttempts`. */
export class TooManyAttempts extends CacheError {
  readonly limit: number;
  readonly retryAfterMs: number;

  constructor(limit: number, retryAfterNs: bigint) {
    super("Too Many Attempts.");
    this.name = "TooManyAttempts";
    this.limit = limit;
    const ms = Number((retryAfterNs + 999_999n) / 1_000_000n);
    this.retryAfterMs = Math.max(1, ms);
  }
}

export interface Quota {
  readonly limit: number;
  readonly remaining: number;
}

export type AttemptResult = { ok: true; quota: Quota } | { ok: false; error: TooManyAttempts };

/** `rate_limit.rs:367` `Rate`. Nanoseconds, so a real clock fits. */
export class Rate {
  readonly max: number;
  /** How long the bucket takes to get one attempt back. */
  readonly interval: bigint;
  /** How long an empty bucket takes to fill. */
  readonly span: bigint;

  private constructor(max: number, interval: bigint, span: bigint) {
    this.max = max;
    this.interval = interval;
    this.span = span;
  }

  static of(limit: Limit): Rate {
    const span = BigInt(limit.millis) * 1_000_000n;
    const interval = span / BigInt(limit.max);
    return new Rate(limit.max, interval > 0n ? interval : 1n, span);
  }

  /** `rate_limit.rs:387`. */
  afterTaking(stored: bigint | undefined, now: bigint): bigint {
    const base = stored === undefined ? 0n : stored;
    return (base > now ? base : now) + this.interval;
  }

  /** `rate_limit.rs:392`. `wait` is nanoseconds until an attempt is allowed. */
  decide(stored: bigint | undefined, now: bigint): { ok: true } | { ok: false; wait: bigint } {
    const fullAt = this.afterTaking(stored, now);
    const latest = now + this.span;
    if (fullAt <= latest) return { ok: true };
    return { ok: false, wait: fullAt - latest };
  }

  /** `rate_limit.rs:404`. */
  quota(stored: bigint | undefined, now: bigint): Quota {
    const base = stored === undefined ? 0n : stored;
    const used = base > now ? base - now : 0n;
    const left = this.span > used ? (this.span - used) / this.interval : 0n;
    const remaining = Math.min(this.max, Number(left));
    return { limit: this.max, remaining };
  }
}

type Take = "ifAllowed" | "never" | "always";

/** `rate_limit.rs:194`. */
export function attempt(key: string, limit: Limit): Promise<AttemptResult> {
  return take(key, limit, "ifAllowed");
}

/** `rate_limit.rs:210`. */
export function check(key: string, limit: Limit): Promise<AttemptResult> {
  return take(key, limit, "never");
}

/** `rate_limit.rs:220`. */
export async function hit(key: string, limit: Limit): Promise<void> {
  await take(key, limit, "always");
}

/** `rate_limit.rs:239`. */
export function clear(key: string): Promise<boolean> {
  return cacheManager().defaultStore().forget(cacheKey(key));
}

/** `rate_limit.rs:247`: the first 16 bytes of SHA-256, hex encoded. */
export function cacheKey(key: string): string {
  return `rate_limit:${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
}

async function take(key: string, limit: Limit, mode: Take): Promise<AttemptResult> {
  const rate = Rate.of(limit);
  const repo = cacheManager().defaultStore();
  const storedKey = cacheKey(key);
  for (let lost = 0; lost < 100; lost++) {
    const now = BigInt(Date.now()) * 1_000_000n;
    const raw = await repo.readEncoded(storedKey);
    if (raw !== undefined && !/^\d+$/.test(raw)) {
      throw new CacheError(`the cached value of \`${storedKey}\` isn't an integer`);
    }
    const stored = raw === undefined ? undefined : BigInt(raw);
    const decision = rate.decide(stored, now);
    const taken = mode === "always" || (mode === "ifAllowed" && decision.ok);
    const fullAt = taken ? rate.afterTaking(stored, now) : undefined;
    const outcome: AttemptResult = decision.ok
      ? { ok: true, quota: rate.quota(fullAt ?? stored, now) }
      : { ok: false, error: new TooManyAttempts(rate.max, decision.wait) };
    if (fullAt === undefined) return outcome;
    const ttlMs = Math.max(1, Math.ceil(Number(fullAt - now) / 1_000_000));
    if (await repo.compareAndSwap(storedKey, raw, fullAt.toString(), ttlMs)) return outcome;
    await backoff(lost);
  }
  throw new CacheError(`the rate limit \`${storedKey}\` kept changing while it was counted`);
}

/** `rate_limit.rs:427`. Up to 64ms, doubling with each lost swap. */
function backoff(lost: number): Promise<void> {
  const cap = 1 << Math.min(lost, 6);
  const bytes = new Uint8Array(1);
  crypto.getRandomValues(bytes);
  const wait = (bytes[0] ?? 0) % cap;
  return new Promise((resolve) => setTimeout(resolve, wait));
}
