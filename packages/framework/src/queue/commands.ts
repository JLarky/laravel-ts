/**
 * `queue/commands.rs` and `commands/failed.rs`, `commands/batches.rs`, `commands/control.rs`.
 *
 * Loaded with a non-literal `import()` from `Application.runCli`, so the Worker bundle does not
 * include the worker loop (`foundation/index.ts` `loadModule`).
 */

import * as cache from "../cache/index.ts";
import type { Application } from "../foundation/index.ts";
import { datetimeFromMs, nowMillis } from "./clock.ts";
import { queueFromEnv, validateQueueConfig, type QueueConfig } from "./config.ts";
import { parseUuid } from "./uuid.ts";
import { Fakes } from "./fake.ts";
import { registeredJobs } from "./job.ts";
import { QueueManager, queueManager } from "./manager.ts";
import { decodePayload, type Payload } from "./payload.ts";
import { clean, Worker, type Processed } from "./worker.ts";
import type { JobOutcome } from "./events.ts";

const RESTART = "laravel:queue-restart";
const ALL_PAUSED = "laravel:queues-paused";
const KEPT_FOR_MS = 10 * 365 * 24 * 60 * 60 * 1000;
const NOT_KEPT = "Failed jobs aren't kept. `config.queue.failed` is `FailedJobs::Discard`.";

export interface QueueConsole {
  quiet: boolean;
  info(message: string): void;
  success(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export function consoleSink(quiet = false): QueueConsole & { lines: string[] } {
  const lines: string[] = [];
  const write = (level: string, message: string) => {
    lines.push(`${level} ${message}`);
    if (level === "error") console.error(message);
    else console.log(message);
  };
  return {
    quiet,
    lines,
    info: (message) => write("info", message),
    success: (message) => write("success", message),
    warn: (message) => write("warn", message),
    error: (message) => write("error", message),
  };
}

export interface WorkOptions {
  connection?: string;
  queues?: string[];
  concurrency?: number;
  sleepMs?: number;
  maxJobs?: number;
  maxTimeMs?: number;
  stopWhenEmpty?: boolean;
  quiet?: boolean;
  /** Stop when this returns true. `queue:work` watches Ctrl+C; tests pass a flag. */
  shouldStop?: () => boolean;
}

/**
 * `queue:work` (`commands.rs:67`). Reserves from `queues` in order, runs up to `concurrency` jobs,
 * and stops when empty, after `maxJobs`, or after `maxTimeMs`.
 */
export async function work(options: WorkOptions = {}, sink?: QueueConsole): Promise<void> {
  const console = sink ?? consoleSink(options.quiet === true);
  const manager = queueManager();
  const routed = manager.route(options.connection, undefined);
  const queues = options.queues && options.queues.length > 0 ? options.queues : [routed.queue];
  const worker = new Worker(manager, routed.connection);
  if (!console.quiet) {
    console.info(`Processing jobs from ${queues.map((queue) => `\`${routed.connection}:${queue}\``).join(", ")}. Press Ctrl+C to stop.`);
  }
  const concurrency = Math.max(1, options.concurrency ?? 1);
  const sleepMs = options.sleepMs ?? 3000;
  const deadline = options.maxTimeMs !== undefined ? Date.now() + options.maxTimeMs : undefined;
  const signals = await signalsFor(routed.connection, queues);
  let taken = 0;
  let running = 0;
  const inflight: Promise<void>[] = [];
  let errorWait: number | undefined;
  const track = (job: Promise<Processed>) => {
    running += 1;
    const done = job
      .then((processed) => reportProcessed(processed, console))
      .catch((error) => {
        console.error(`a job couldn't be settled: ${clean(error instanceof Error ? error.message : String(error))}`);
      })
      .finally(() => {
        running -= 1;
      });
    // Drop the promise once it settles. `Promise.race` resolves immediately on an
    // already-settled entry, so leaving finished jobs in the list makes the loop
    // spin instead of waiting for the job that is still running.
    let tracked: Promise<void>;
    tracked = done.finally(() => {
      const index = inflight.indexOf(tracked);
      if (index !== -1) inflight.splice(index, 1);
    });
    inflight.push(tracked);
  };
  for (;;) {
    if (options.shouldStop?.() || (options.maxJobs !== undefined && taken >= options.maxJobs) || (deadline !== undefined && Date.now() >= deadline)) {
      break;
    }
    if (running >= concurrency) {
      await Promise.race(inflight);
      continue;
    }
    const unpaused = await signals.check(console);
    if (unpaused === "restart") {
      console.info("Restart signal received.");
      break;
    }
    let reserved;
    try {
      reserved = unpaused.length === 0 ? undefined : await worker.reserve(unpaused);
    } catch (error) {
      if (options.stopWhenEmpty) throw error;
      const wait = errorWait === undefined ? Math.max(sleepMs, 1000) : Math.min(errorWait * 2, 60_000);
      errorWait = wait;
      console.error(`couldn't reserve a job, trying again in ${wait}ms: ${clean(error instanceof Error ? error.message : String(error))}`);
      await delay(wait);
      continue;
    }
    if (reserved) {
      taken += 1;
      errorWait = undefined;
      track(worker.process(reserved));
      continue;
    }
    if (options.stopWhenEmpty && running === 0) break;
    errorWait = undefined;
    if (options.stopWhenEmpty) break;
    await delay(sleepMs);
  }
  if (running > 0) console.info(`Waiting for ${running} running job${running === 1 ? "" : "s"} to finish.`);
  await Promise.all(inflight);
}

export async function clearQueue(connection: string | undefined, queue: string | undefined, sink?: QueueConsole): Promise<number> {
  const console = sink ?? consoleSink();
  const manager = queueManager();
  const routed = manager.route(connection, queue);
  const deleted = await (await manager.driver(routed.connection)).clear(routed.queue);
  if (deleted === 0) console.info(`No jobs found on \`${routed.connection}:${routed.queue}\`.`);
  else if (deleted === 1) console.success(`1 job cleared from \`${routed.connection}:${routed.queue}\`.`);
  else console.success(`${deleted} jobs cleared from \`${routed.connection}:${routed.queue}\`.`);
  return deleted;
}

export async function listFailed(sink?: QueueConsole): Promise<void> {
  const console = sink ?? consoleSink();
  const failed = queueManager().failed();
  if (!failed) {
    console.warn(NOT_KEPT);
    return;
  }
  const jobs = await failed.all();
  if (jobs.length === 0) {
    console.info("No failed jobs found.");
    return;
  }
  for (const job of jobs) {
    const payload = safePayload(job.payload);
    const name = payload?.displayName ?? payload?.job ?? "";
    console.info(`${job.id}  ${job.connection}:${job.queue}  ${name}  ${job.failedAt}`);
  }
}

/** `queue:retry`. Returns 1 when a requested id is missing. */
export async function retryFailed(ids: readonly string[], sink?: QueueConsole): Promise<number> {
  const console = sink ?? consoleSink();
  const manager = queueManager();
  const failed = manager.failed();
  if (!failed) throw new Error("failed jobs aren't kept; `config.queue.failed` is `FailedJobs::Discard`");
  const jobs = ids.includes("all") ? (await failed.all()).slice().reverse() : [];
  let failing = 0;
  if (ids.includes("all")) {
    if (jobs.length === 0) console.info("No failed jobs found.");
    for (const job of jobs) failing += await retryOne(manager, failed, job, console) ? 0 : 1;
    return failing > 0 ? 1 : 0;
  }
  for (const id of ids) {
    let parsed: string;
    try {
      parsed = parseUuid(id);
    } catch {
      console.error(`no failed job has the ID \`${id}\``);
      failing = 1;
      continue;
    }
    const job = await failed.find(parsed);
    if (!job) {
      console.error(`no failed job has the ID \`${id}\``);
      failing = 1;
      continue;
    }
    if (!(await retryOne(manager, failed, job, console))) failing = 1;
  }
  return failing;
}

async function retryOne(
  manager: QueueManager,
  failed: NonNullable<ReturnType<QueueManager["failed"]>>,
  job: { id: string; connection: string; queue: string; payload: string },
  console: QueueConsole,
): Promise<boolean> {
  try {
    const payload = decodePayload(job.payload);
    payload.dispatchedAt = (await import("./clock.ts")).unixNow();
    payload.deduplicationId = undefined;
    await manager.push(job.connection, job.queue, payload, 0);
    await failed.forget(job.id);
    console.success(`Failed job \`${job.id}\` retried.`);
    return true;
  } catch (error) {
    console.error(`failed job \`${job.id}\` couldn't be retried: ${clean(error instanceof Error ? error.message : String(error))}`);
    return false;
  }
}

export async function forgetFailed(id: string, sink?: QueueConsole): Promise<number> {
  const console = sink ?? consoleSink();
  const failed = queueManager().failed();
  if (!failed) throw new Error("failed jobs aren't kept; `config.queue.failed` is `FailedJobs::Discard`");
  let forgotten = false;
  try {
    forgotten = await failed.forget(parseUuid(id));
  } catch {
    forgotten = false;
  }
  if (!forgotten) {
    console.error(`no failed job has the ID \`${id}\``);
    return 1;
  }
  console.success(`Failed job \`${id}\` deleted.`);
  return 0;
}

export async function flushFailed(hours: number | undefined, sink?: QueueConsole): Promise<void> {
  const console = sink ?? consoleSink();
  const failed = queueManager().failed();
  if (!failed) {
    console.warn(NOT_KEPT);
    return;
  }
  const before = hours === undefined ? undefined : datetimeFromMs(nowMillis() - hours * 3_600_000);
  const deleted = await failed.flush(before);
  if (deleted === 0) console.info("No failed jobs found.");
  else if (deleted === 1) console.success("1 failed job deleted.");
  else console.success(`${deleted} failed jobs deleted.`);
}

export async function restartWorkers(sink?: QueueConsole): Promise<void> {
  const console = sink ?? consoleSink();
  await sharedStore(console).put(RESTART, (await import("./uuid.ts")).uuid7(), KEPT_FOR_MS);
  console.success("Restart signal sent.");
}

export async function pauseQueue(queue: string | undefined, all: boolean, sink?: QueueConsole): Promise<void> {
  const console = sink ?? consoleSink();
  const paused = parsePaused(queue, all);
  await sharedStore(console).put(paused.key, true, KEPT_FOR_MS);
  console.success(`${paused.label} paused.`);
}

export async function continueQueue(queue: string | undefined, all: boolean, sink?: QueueConsole): Promise<void> {
  const console = sink ?? consoleSink();
  const paused = parsePaused(queue, all);
  const store = sharedStore(console);
  const resumed = await store.forget(paused.key);
  if (all) {
    console.success("All queues resumed.");
    return;
  }
  console[resumed ? "success" : "info"](resumed ? `${paused.label} resumed.` : `${paused.label} isn't paused.`);
  if (await store.has(ALL_PAUSED)) console.warn("All queues are still paused. Continue them with `queue:continue --all`.");
}

export async function retryBatch(ids: readonly string[], sink?: QueueConsole): Promise<number> {
  const { findBatch } = await import("./batch.ts");
  const console = sink ?? consoleSink();
  const manager = queueManager();
  const failed = manager.failed();
  if (!failed) throw new Error("failed jobs aren't kept; `config.queue.failed` is `FailedJobs::Discard`");
  const { openBatchStore } = await import("./batch.ts");
  const store = openBatchStore();
  let failing = 0;
  for (const id of ids) {
    let batch;
    try {
      parseUuid(id);
      batch = await findBatch(id);
    } catch {
      batch = undefined;
    }
    if (!batch) {
      console.error(`no batch has the ID \`${id}\``);
      failing = 1;
      continue;
    }
    if (batch.cancelled()) {
      console.error(`batch \`${id}\` was cancelled, so its failed jobs can't be retried`);
      failing = 1;
      continue;
    }
    const jobs = await store.failedJobIds(id);
    if (jobs.length === 0) {
      console.info(`Batch \`${id}\` has no failed jobs.`);
      continue;
    }
    let retried = 0;
    for (const jobId of jobs) {
      const job = await failed.find(jobId);
      if (!job) {
        console.error(`no failed job has the ID \`${jobId}\``);
        failing = 1;
        continue;
      }
      if (await retryOne(manager, failed, job, console)) retried += 1;
      else failing = 1;
    }
    if (retried === 1) console.success(`1 failed job of batch \`${id}\` retried.`);
    else if (retried > 1) console.success(`${retried} failed jobs of batch \`${id}\` retried.`);
  }
  return failing;
}

export async function pruneBatches(
  options: { hours?: number; unfinished?: number; cancelled?: number },
  sink?: QueueConsole,
): Promise<void> {
  const console = sink ?? consoleSink();
  const { openBatchStore } = await import("./batch.ts");
  const store = openBatchStore();
  const kinds = [
    ["finished", options.hours ?? 24],
    ["unfinished", options.unfinished],
    ["cancelled", options.cancelled],
  ] as const;
  for (const [kind, hours] of kinds) {
    if (hours === undefined) continue;
    const before = datetimeFromMs(nowMillis() - hours * 3_600_000);
    const deleted = await store.prune(kind, before);
    if (deleted === 0) console.info(`No ${kind} batches found.`);
    else if (deleted === 1) console.success(`1 ${kind} batch deleted.`);
    else console.success(`${deleted} ${kind} batches deleted.`);
  }
}

function parsePaused(queue: string | undefined, all: boolean): { key: string; label: string } {
  if (all || queue === undefined) return { key: ALL_PAUSED, label: "All queues" };
  const manager = queueManager();
  const split = queue.split(":");
  const connection = split.length > 1 ? split[0]! : manager.defaultConnection();
  const name = split.length > 1 ? split.slice(1).join(":") : queue;
  manager.connection(connection);
  return { key: `laravel:queue-paused:${connection}:${name}`, label: `Queue \`${connection}:${name}\`` };
}

function sharedStore(console: QueueConsole) {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
  const name = env.CACHE_STORE ?? "memory";
  if (name === "discard" || name === "null") {
    throw new Error(
      `the default cache store \`${name}\` keeps nothing, so no worker would see this; set \`CACHE_STORE\` to a shared store, such as \`database\` or \`redis\``,
    );
  }
  if (name === "memory" || name === "array") {
    console.warn(`Cache store \`${name}\` only reaches this process. Set \`CACHE_STORE\` to a shared store, such as \`database\`.`);
  }
  return cache.cacheManager().defaultStore();
}

class Signals {
  readonly #queues: string[];
  readonly #keys: string[];
  #started: unknown;
  readonly #paused: boolean[];

  constructor(queues: string[], keys: string[], started: unknown) {
    this.#queues = queues;
    this.#keys = keys;
    this.#started = started;
    this.#paused = queues.map(() => false);
  }

  static async open(connection: string, queues: string[]): Promise<Signals> {
    const keys = [RESTART, ALL_PAUSED, ...queues.map((queue) => `laravel:queue-paused:${connection}:${queue}`)];
    let started: unknown;
    try {
      started = await cache.get(RESTART);
    } catch (error) {
      started = undefined;
      void error;
    }
    return new Signals(queues, keys, started);
  }

  async check(console: QueueConsole): Promise<string[] | "restart"> {
    let values: (unknown | undefined)[];
    try {
      values = await cache.many(this.#keys);
    } catch {
      return this.#queues.filter((_, index) => !this.#paused[index]);
    }
    if (values[0] !== this.#started) return "restart";
    const all = values[1] !== undefined;
    const open: string[] = [];
    this.#queues.forEach((queue, index) => {
      const paused = all || values[index + 2] !== undefined;
      if (paused !== this.#paused[index]) {
        console.info(`Queue \`${queue}\` ${paused ? "paused" : "resumed"}.`);
        this.#paused[index] = paused;
      }
      if (!paused) open.push(queue);
    });
    return open;
  }
}

async function signalsFor(connection: string, queues: string[]): Promise<Signals> {
  return Signals.open(connection, queues);
}

function reportProcessed(processed: Processed, console: QueueConsole): void {
  if (console.quiet) return;
  const duration = `${processed.durationMs}ms`;
  const line = processed.outcome === "succeeded"
    ? `${processed.name}  ${duration}`
    : `${processed.name} ${processed.outcome}  ${duration}`;
  const text = processed.error ? `${line}\n${processed.error}` : line;
  if (processed.outcome === "succeeded") console.success(text);
  else if (processed.outcome === "retrying") console.warn(text);
  else if (processed.outcome === "failed") console.error(text);
  else console.info(text);
}

function safePayload(text: string): Payload | undefined {
  try {
    return decodePayload(text);
  } catch {
    return undefined;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Register the queue manager on `services` if it isn't there yet, then run one queue command.
 * `Application.runCli` calls this for every `queue:*` argument.
 */
export async function runQueueCommand(app: Application, args: readonly string[]): Promise<void> {
  ensureManager(app);
  const [command, ...rest] = args;
  const flags = parseFlags(rest);
  const sink = consoleSink(flags.has("quiet"));
  await app.enter(async () => {
    switch (command) {
      case "queue:work":
        await work({
          connection: flags.positionals[0],
          queues: flags.get("queue")?.split(",").filter(Boolean),
          concurrency: numberFlag(flags, "concurrency"),
          sleepMs: numberFlag(flags, "sleep") !== undefined ? numberFlag(flags, "sleep")! * 1000 : undefined,
          maxJobs: numberFlag(flags, "max-jobs"),
          maxTimeMs: numberFlag(flags, "max-time") !== undefined ? numberFlag(flags, "max-time")! * 1000 : undefined,
          stopWhenEmpty: flags.has("stop-when-empty"),
          quiet: flags.has("quiet"),
        }, sink);
        return;
      case "queue:clear":
        await clearQueue(flags.positionals[0], flags.get("queue"), sink);
        return;
      case "queue:failed":
        await listFailed(sink);
        return;
      case "queue:retry": {
        const code = await retryFailed(flags.positionals, sink);
        if (code !== 0) setExit(code);
        return;
      }
      case "queue:forget": {
        const code = await forgetFailed(flags.positionals[0] ?? "", sink);
        if (code !== 0) setExit(code);
        return;
      }
      case "queue:flush":
        await flushFailed(numberFlag(flags, "hours"), sink);
        return;
      case "queue:restart":
        await restartWorkers(sink);
        return;
      case "queue:pause":
        await pauseQueue(flags.positionals[0], flags.has("all"), sink);
        return;
      case "queue:continue":
        await continueQueue(flags.positionals[0], flags.has("all"), sink);
        return;
      case "queue:retry-batch": {
        const code = await retryBatch(flags.positionals, sink);
        if (code !== 0) setExit(code);
        return;
      }
      case "queue:prune-batches":
        await pruneBatches({
          hours: numberFlag(flags, "hours"),
          unfinished: numberFlag(flags, "unfinished"),
          cancelled: numberFlag(flags, "cancelled"),
        }, sink);
        return;
      default:
        throw new Error(
          "Usage: queue:work [connection] [--queue=] [--concurrency=] [--sleep=] [--max-jobs=] [--max-time=] [--stop-when-empty] [--quiet] | queue:clear | queue:failed | queue:retry | queue:forget | queue:flush | queue:restart | queue:pause | queue:continue | queue:retry-batch | queue:prune-batches",
        );
    }
  });
}

export function ensureManager(app: Application, config?: QueueConfig): QueueManager {
  const services = app.services();
  const existing = services.built(QueueManager);
  if (existing) return existing;
  const queue = config ?? queueFromEnv();
  validateQueueConfig(queue, registeredJobs());
  const manager = new QueueManager(queue, services, app.config.env === "testing", new Fakes());
  services.instance(QueueManager, manager);
  return manager;
}

interface Flags {
  positionals: string[];
  has(name: string): boolean;
  get(name: string): string | undefined;
}

function parseFlags(args: readonly string[]): Flags {
  const positionals: string[] = [];
  const values = new Map<string, string | true>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf("=");
    if (eq >= 0) values.set(body.slice(0, eq), body.slice(eq + 1));
    else if (args[index + 1] !== undefined && !args[index + 1]!.startsWith("--")) {
      values.set(body, args[index + 1]!);
      index += 1;
    } else values.set(body, true);
  }
  return {
    positionals,
    has: (name) => values.has(name),
    get: (name) => {
      const value = values.get(name);
      return value === true || value === undefined ? undefined : value;
    },
  };
}

function numberFlag(flags: Flags, name: string): number | undefined {
  const value = flags.get(name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`--${name} must be a number`);
  return parsed;
}

function setExit(code: number): void {
  const process = (globalThis as { process?: { exitCode?: number } }).process;
  if (process) process.exitCode = code;
}

export type { JobOutcome };
