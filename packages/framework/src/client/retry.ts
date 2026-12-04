/** `retry.rs:26` */
export class Backoff {
  readonly #baseMs: number;
  readonly #exponential: boolean;

  private constructor(baseMs: number, exponential: boolean) {
    this.#baseMs = baseMs;
    this.#exponential = exponential;
  }

  /** Fixed wait between attempts. */
  static fixed(ms: number): Backoff {
    return new Backoff(ms, false);
  }

  /** `retry.rs:33` doubles after each attempt. */
  static exponential(ms: number): Backoff {
    return new Backoff(ms, true);
  }

  /** Accept plain millisecond numbers like Rust's `From<Duration>`. */
  static from(ms: number | Backoff): Backoff {
    return ms instanceof Backoff ? ms : Backoff.fixed(ms);
  }

  /** `retry.rs:40` */
  delay(attempt: number): number {
    if (!this.#exponential) return this.#baseMs;
    const factor = 2 ** Math.max(0, attempt - 1);
    const wait = this.#baseMs * factor;
    return Math.min(wait, this.#baseMs * 0xffffffff);
  }
}

export interface RetryConfig {
  times: number;
  backoff: Backoff;
}

export type RetryWhen = (error: import("./error.ts").ClientHttpError, attempt: number) => boolean;

/** `retry.rs:70` Retry-After header parsing (seconds or HTTP date). */
export function retryAfterMs(response: import("./response.ts").Response, nowMs: number): number | undefined {
  const status = response.status();
  if (status !== 429 && status !== 503) return undefined;
  const value = response.header("retry-after")?.trim();
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - nowMs);
  return undefined;
}