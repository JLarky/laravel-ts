/**
 * `@laravel-ts/framework/queue` — the queue core from `laravel-rust-queue` (`src/queue/`).
 *
 * Redis (`src/queue/redis.rs`), SQS (`src/queue/sqs.rs`), and Laravel Cloud (`src/queue/cloud.rs`)
 * are named in the default config and fail when opened, the way the crate does without those
 * features. `#[derive(Job)]` is `job(Class, spec)`.
 *
 * Importing this module installs the queued-listener pusher. The chirper app does not import it,
 * so the Worker bundle stays free of the worker loop (commands load through a non-literal import).
 */

import type { Services } from "../foundation/container.ts";
import { Context } from "../foundation/context.ts";
import { encodeInstance } from "./chain.ts";
import { Fakes } from "./fake.ts";
import { registeredJobs } from "./job.ts";
import { QueueManager } from "./manager.ts";
import { attemptPayload, payloadFrom, type Place, type Ran } from "./payload.ts";
import { validateQueueConfig, type QueueConfig } from "./config.ts";

export { Attempt } from "./attempt.ts";
export { batch, Batch, findBatch, settleBatch, openBatchStore, type BatchId, type BatchSpec } from "./batch.ts";
export { defineCallback, type EncodedCallback, type CallbackSpec } from "./callback.ts";
export { chain, PendingChain, type ChainLink, type ChainState } from "./chain.ts";
export { travelTo, unixNow, formatDuration } from "./clock.ts";
export {
  databaseQueue,
  queueFromEnv,
  validateQueueConfig,
  type ConnectionConfig,
  type QueueConfig,
} from "./config.ts";
export { queueTables, DatabaseQueueDriver, FailedJobsStore } from "./database.ts";
export {
  bulk,
  dispatch,
  dispatchSync,
  PendingDispatch,
  send,
} from "./dispatch.ts";
export { JobFailed, JobProcessed, clearReported, reportedErrors, type JobOutcome } from "./events.ts";
export { fake, QueueFake, type Pushed } from "./fake.ts";
export {
  job,
  JobTimedOut,
  MissingModels,
  Undecodable,
  backoffMs,
  type JobOptions,
  type JobSpec,
  type JobField,
} from "./job.ts";
export { queuedListener, type QueuedListenerSpec } from "./listeners.ts";
export { QueueManager, queueManager } from "./manager.ts";
export { middleware, MiddlewareGroup, type MiddlewareFn } from "./middleware.ts";
export { encodePayload, decodePayload, runOnce, type Payload } from "./payload.ts";
export { parseUuid, ParseIdError, uuid7 } from "./uuid.ts";
export { Worker, clean, type Processed } from "./worker.ts";
export {
  clearQueue,
  consoleSink,
  continueQueue,
  flushFailed,
  forgetFailed,
  listFailed,
  pauseQueue,
  pruneBatches,
  restartWorkers,
  retryBatch,
  retryFailed,
  runQueueCommand,
  work,
  type QueueConsole,
} from "./commands.ts";

import "./listeners.ts";

/** Register `QueueManager` on `services`. `testing` sends every job to the default connection. */
export function registerQueue(services: Services, config: QueueConfig, testing = false): QueueManager {
  validateQueueConfig(config, registeredJobs());
  const manager = new QueueManager(config, services, testing, new Fakes());
  services.instance(QueueManager, manager);
  return manager;
}

/**
 * `testing/queue.rs` `TestJob::run`: run the payload without `finish`, the failed hook, or the
 * next chain job. Sync dispatch and `dispatchSync` do call the failed hook.
 */
export async function testAttempt(instance: object, place?: Partial<Place>): Promise<Ran> {
  const context = Context.expect("laravel::queue::test()");
  const payload = payloadFrom(encodeInstance(instance), context.values());
  return attemptPayload(payload, {
    connection: place?.connection ?? "sync",
    queue: place?.queue ?? "default",
    number: place?.number ?? 1,
  });
}
