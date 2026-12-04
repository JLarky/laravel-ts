/**
 * `queue/worker.rs`. One reserved job: check it is still allowed to run, run it under its timeout,
 * then delete, release, or fail it. A lost reservation is left alone (`worker.rs:186`).
 *
 * The default is one try and a 60s timeout (`worker.rs:21-23`). `retry_for` replaces `tries`
 * (`worker.rs:337`). A `TooManyAttempts` error releases the job until the limit allows it
 * (`worker.rs:275`). `max_errors` counts failed runs in the cache for a day (`worker.rs:460`).
 */

import * as cache from "../cache/index.ts";
import { TooManyAttempts } from "../cache/rate-limit.ts";
import { datetimeNow, unixNow } from "./clock.ts";
import { HEARTBEAT_MS, failDefault, type Reservation, type ReservedJob } from "./driver.ts";
import { JobFailed, JobProcessed, emitJobEvent, report, type JobInfo, type JobOutcome } from "./events.ts";
import { backoffMs, findRegistration, type JobOptions, JobTimedOut } from "./job.ts";
import type { QueueManager } from "./manager.ts";
import {
  attemptPayload,
  decodePayload,
  finishPayload,
  runFailedHook,
  type ContextValues,
  type Outcome,
  type Payload,
  type Place,
} from "./payload.ts";

const DEFAULT_TRIES = 1;
const DEFAULT_TIMEOUT_MS = 60_000;
const ERRORS_TTL_MS = 24 * 60 * 60 * 1000;

export interface Processed {
  name: string;
  outcome: JobOutcome;
  durationMs: number;
  error?: string;
}

export class Worker {
  readonly connection: string;
  readonly #manager: QueueManager;

  constructor(manager: QueueManager, connection: string) {
    this.#manager = manager;
    this.connection = connection;
  }

  async reserve(queues: readonly string[]): Promise<ReservedJob | undefined> {
    return (await this.#manager.driver(this.connection)).reserve(queues);
  }

  /** `worker.rs:66` `process`. */
  async process(job: ReservedJob): Promise<Processed> {
    const started = Date.now();
    let payload: Payload;
    try {
      payload = decodePayload(job.payload());
    } catch (error) {
      return this.#unreadable(job, asError(error), started);
    }
    let options: JobOptions = {};
    try {
      options = findRegistration(payload.job).options();
    } catch {
      options = {};
    }
    const place: Place = { connection: this.connection, queue: job.queue(), number: job.attempts() };
    const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const errors = options.maxErrors !== undefined ? new Errors(payload.id, options.maxErrors) : undefined;
    const run = { job, payload, place, options, timeout, errors };
    const { outcome, context, thrown } = await this.#attempt(run);
    const settled = await this.#settle(run, outcome, context);
    if (!isAgain(settled) && errors) await errors.forget();
    const durationMs = Date.now() - started;
    const info = jobInfo(payload, place);
    await payloadIn(payload, context, async () => {
      await emitJobEvent(new JobProcessed(info, settled, durationMs));
    });
    return {
      name: payload.displayName ?? payload.job,
      outcome: settled,
      durationMs,
      error: thrown ? clean(thrown.message) : undefined,
    };
  }

  async #attempt(run: RunState): Promise<{ outcome: Outcome; context?: ContextValues; thrown?: Error }> {
    const exhaustedError = await exhausted(run);
    if (exhaustedError) return { outcome: { kind: "failed", error: exhaustedError, retry: false }, thrown: exhaustedError };
    const heartbeat = startHeartbeat(run.job);
    let outcome: Outcome;
    let context: ContextValues | undefined;
    try {
      const ran = await withTimeout(run.timeout, attemptPayload(run.payload, run.place));
      try {
        await finishPayload(run.payload, ran.outcome, ran.chain, ran.batch, ran.context);
        outcome = ran.outcome;
      } catch (error) {
        if (ran.outcome.kind === "failed") {
          await payloadIn(run.payload, ran.context, async () => report(error));
          outcome = ran.outcome;
        } else {
          outcome = { kind: "failed", error: asError(error), retry: true };
        }
      }
      context = ran.context;
    } catch (error) {
      if (error instanceof JobTimedOut) outcome = { kind: "failed", error, retry: true };
      else outcome = { kind: "failed", error: asError(error), retry: true };
    } finally {
      heartbeat.stop();
    }
    if (run.errors) await run.errors.finished();
    const thrown = outcome.kind === "failed" || outcome.kind === "settled" ? outcome.error : undefined;
    return { outcome, context, thrown };
  }

  async #settle(run: RunState, outcome: Outcome, context: ContextValues | undefined): Promise<JobOutcome> {
    switch (outcome.kind) {
      case "succeeded":
        return this.#delete(run, "succeeded");
      case "deleted":
      case "skipped":
        return this.#delete(run, "deleted");
      case "missing-models":
        return this.#delete(run, "missing models");
      case "debounced":
        return this.#delete(run, "debounced");
      case "settled":
        return this.#delete(run, "failed");
      case "released":
        return this.#release(run, outcome.delayMs, "released");
      case "failed":
        return this.#retryOrFail(run, outcome.error, outcome.retry, context);
    }
  }

  /** `worker.rs:277`. */
  async #retryOrFail(run: RunState, error: Error, retry: boolean, context: ContextValues | undefined): Promise<JobOutcome> {
    if (retry && error instanceof TooManyAttempts) {
      if (expiresWithin(run.payload, run.options, error.retryAfterMs)) return this.#fail(run, error, context);
      return this.#release(run, error.retryAfterMs, "released");
    }
    const delay = backoffMs(run.options.backoffMs, run.job.attempts());
    if (retry && expiresWithin(run.payload, run.options, delay)) {
      const wrapped = new Error(`\`${run.payload.job}\` has run out of its \`retry_for\`, so it won't be retried`);
      wrapped.cause = error;
      return this.#fail(run, wrapped, context);
    }
    if (!retry || (await this.#outOfRetries(run))) return this.#fail(run, error, context);
    return this.#release(run, delay, "retrying");
  }

  async #outOfRetries(run: RunState): Promise<boolean> {
    const out =
      run.options.retryForMs !== undefined
        ? expired(run.payload, run.options)
        : run.job.attempts() >= (run.options.tries ?? DEFAULT_TRIES);
    if (out) return true;
    return run.errors ? run.errors.exceeded() : false;
  }

  async #delete(run: RunState, outcome: JobOutcome): Promise<JobOutcome> {
    await run.job.delete();
    return outcome;
  }

  async #release(run: RunState, delayMs: number, outcome: JobOutcome): Promise<JobOutcome> {
    await run.job.release(delayMs);
    return outcome;
  }

  /** `worker.rs:352` `fail`. */
  async #fail(run: RunState, error: Error, context: ContextValues | undefined): Promise<JobOutcome> {
    const disposition = run.job.fail ? await run.job.fail(error) : await failDefault(run.job);
    if (disposition === "lost") return "failed";
    if (disposition === "removed") await this.#record(run.job, run.payload.id, error);
    try {
      await withTimeout(run.timeout, runFailedHook(run.payload, run.place, error, context));
    } catch (hookError) {
      if (hookError instanceof JobTimedOut) await payloadIn(run.payload, context, async () => report(hookError));
    }
    await payloadIn(run.payload, context, async () => {
      await emitJobEvent(new JobFailed(jobInfo(run.payload, run.place), error));
      report(error);
    });
    return "failed";
  }

  async #record(job: ReservedJob, id: string, error: Error): Promise<void> {
    const failed = this.#manager.failed();
    if (!failed) return;
    try {
      await failed.record({
        id,
        connection: this.connection,
        queue: job.queue(),
        payload: job.payload(),
        error: clean(error.message),
        failedAt: datetimeNow(),
      });
    } catch (storeError) {
      report(storeError);
    }
  }

  async #unreadable(job: ReservedJob, error: Error, started: number): Promise<Processed> {
    let stored: Record<string, unknown> | undefined;
    try {
      stored = JSON.parse(job.payload()) as Record<string, unknown>;
    } catch {
      stored = undefined;
    }
    const field = (name: string) => (typeof stored?.[name] === "string" ? String(stored[name]) : undefined);
    const name = field("display_name") ?? field("job") ?? "an unreadable job";
    const disposition = job.fail ? await job.fail(error) : await failDefault(job);
    if (disposition === "removed") {
      const id = field("id") ?? (await import("./uuid.ts")).uuid7();
      await this.#record(job, id, error);
    }
    if (disposition !== "lost") report(error);
    return { name, outcome: "failed", durationMs: Date.now() - started, error: clean(error.message) };
  }
}

interface RunState {
  job: ReservedJob;
  payload: Payload;
  place: Place;
  options: JobOptions;
  timeout: number;
  errors?: Errors;
}

function startHeartbeat(job: ReservedJob): { stop(): void } {
  const timer = setInterval(() => {
    void job.renew().then((reservation) => {
      if (reservation === "lost") clearInterval(timer);
    }).catch((error) => report(error));
  }, HEARTBEAT_MS);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

function withTimeout<T>(timeoutMs: number, work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new JobTimedOut(timeoutMs)), timeoutMs);
    timer.unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** `worker.rs:414`. An attempt past `tries` or `retry_for` fails before it runs. */
async function exhausted(run: RunState): Promise<Error | undefined> {
  const tries = run.options.tries ?? DEFAULT_TRIES;
  if (expired(run.payload, run.options)) {
    return new Error(`\`${run.payload.job}\` has run past its \`retry_for\``);
  }
  if (run.options.retryForMs === undefined && run.job.attempts() > tries) {
    return new Error(`\`${run.payload.job}\` has been attempted more than its ${tries} \`tries\` allow`);
  }
  if (!run.errors) return undefined;
  if (await run.errors.started()) return undefined;
  if (await run.errors.exceeded()) {
    return new Error(
      `\`${run.payload.job}\` stopped its worker, and that was the last of its ${run.errors.max} \`max_errors\``,
    );
  }
  return undefined;
}

function expired(payload: Payload, options: JobOptions): boolean {
  return expiresWithin(payload, options, 0);
}

/** `worker.rs:452`. A release that would return after `retry_for` fails the job now. */
function expiresWithin(payload: Payload, options: JobOptions, delayMs: number): boolean {
  if (options.retryForMs === undefined) return false;
  const windowSeconds = Math.floor(options.retryForMs / 1000);
  const delaySeconds = Math.floor(delayMs / 1000);
  return payload.dispatchedAt + windowSeconds <= unixNow() + delaySeconds;
}

class Errors {
  readonly max: number;
  readonly #count: string;
  readonly #running: string;

  constructor(id: string, max: number) {
    this.max = max;
    this.#count = `laravel:job-errors:${id}`;
    this.#running = `laravel:job-running:${id}`;
  }

  /** `worker.rs:475`. `add` fails closed as "this worker started it" when the cache is down. */
  async started(): Promise<boolean> {
    try {
      return await cache.add(this.#running, true, ERRORS_TTL_MS);
    } catch (error) {
      report(error);
      return true;
    }
  }

  async finished(): Promise<void> {
    try {
      await cache.forget(this.#running);
    } catch (error) {
      report(error);
    }
  }

  async exceeded(): Promise<boolean> {
    try {
      const count = await cache.incrementOrAdd(this.#count, 1, ERRORS_TTL_MS);
      return count >= this.max;
    } catch (error) {
      report(error);
      return false;
    }
  }

  async forget(): Promise<void> {
    for (const key of [this.#count, this.#running]) {
      try {
        await cache.forget(key);
      } catch (error) {
        report(error);
      }
    }
  }
}

function isAgain(outcome: JobOutcome): boolean {
  return outcome === "released" || outcome === "retrying";
}

function jobInfo(payload: Payload, place: Place): JobInfo {
  return {
    id: payload.id,
    name: payload.job,
    connection: place.connection,
    queue: place.queue,
    attempt: place.number,
  };
}

async function payloadIn(payload: Payload, values: ContextValues | undefined, fn: () => Promise<void>): Promise<void> {
  const { inContext } = await import("./payload.ts");
  await inContext(payload, values, fn);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** `console/markup.rs:99` `clean`: drop ANSI escapes and control characters other than newline and tab. */
export function clean(text: string): string {
  const stripped = text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  let out = "";
  for (const character of stripped) {
    const code = character.charCodeAt(0);
    if (code < 32 && character !== "\n" && character !== "\t") continue;
    if (code === 127) continue;
    out += character;
  }
  return out;
}
