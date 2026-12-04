/**
 * `queue/dispatch.rs`. Awaiting a pending dispatch pushes the job. Inside a transaction the push
 * waits for commit (`dispatch.rs:145` `send` → `after_commit`). The sync connection runs the job
 * immediately and ignores its delay (`dispatch.rs:158`).
 */

import { afterCommit } from "../db/after-commit.ts";
import { Context } from "../foundation/context.ts";
import { asThenable, encodeInstance, type ChainState, type EncodedJob, type Thenable } from "./chain.ts";
import { claim } from "./debounce.ts";
import { bindDispatch, findRegistration, registrationFor } from "./job.ts";
import { queueManager, type QueueManager } from "./manager.ts";
import { payloadFrom, runOnce, type Payload } from "./payload.ts";

export class PendingDispatch {
  readonly #instance: object;
  #connection?: string;
  #queue?: string;
  #delayMs?: number;
  #group?: string;
  #deduplicationId?: string;
  #displayName?: string;
  #sending?: Promise<string>;

  constructor(instance: object) {
    this.#instance = instance;
  }

  onConnection(connection: string): this {
    this.#connection = connection;
    return this;
  }

  onQueue(queue: string): this {
    this.#queue = queue;
    return this;
  }

  /** Delay by `delayMs` milliseconds. The sync connection ignores it (`dispatch.rs:89`). */
  delay(delayMs: number): this {
    this.#delayMs = delayMs;
    return this;
  }

  /** Wait until a unix timestamp. A time in the past is no delay. */
  delayUntil(unixSeconds: number): this {
    const { unixNow } = requireClock();
    this.#delayMs = Math.max(0, (unixSeconds - unixNow()) * 1000);
    return this;
  }

  onGroup(group: string): this {
    this.#group = group;
    return this;
  }

  deduplicationId(id: string): this {
    this.#deduplicationId = id;
    return this;
  }

  displayName(name: string): this {
    this.#displayName = name;
    return this;
  }

  send(): Promise<string> {
    return (this.#sending ??= this.#send());
  }

  then<TResult1 = string, TResult2 = never>(
    onfulfilled?: ((value: string) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.send().then(onfulfilled, onrejected);
  }

  async #send(): Promise<string> {
    const context = Context.expect("laravel::queue::dispatch()");
    const manager = queueManager();
    const registration = registrationFor(this.#instance);
    if (registration === undefined) {
      throw new Error(`\`${this.#instance.constructor.name}\` isn't a job: register it with job()`);
    }
    const routed = manager.route(this.#connection, this.#queue ?? registration.options().queue);
    const encoded = encodeInstance(this.#instance);
    const payload = payloadFrom(encoded, context.values());
    payload.group = this.#group;
    payload.deduplicationId = this.#deduplicationId;
    payload.displayName = this.#displayName;
    await send(manager, payload, routed.connection, routed.queue, this.#delayMs);
    return payload.id;
  }
}

/** `dispatch.rs:145`. */
export async function send(
  manager: QueueManager,
  payload: Payload,
  connection: string,
  queue: string,
  delayMs?: number,
): Promise<void> {
  const push = async () => {
    const claimed = await claim(payload, delayMs);
    if (manager.fakes.record(payload, connection, queue, claimed.delayMs)) return;
    if (manager.runsInline(connection)) payload.debounceId = undefined;
    try {
      await manager.push(connection, queue, payload, claimed.delayMs);
    } catch (error) {
      await claimed.claim?.release();
      throw error;
    }
  };
  await afterCommit(push);
}

/** Place an already-encoded chain step on the queue (`chain.rs:200`). */
export async function sendEncoded(
  job: EncodedJob,
  chain: ChainState,
  batch: string | undefined,
  delayMs?: number,
): Promise<string> {
  const context = Context.expect("laravel::queue::chain()");
  const manager = queueManager();
  const ownQueue = findRegistration(job.job).options().queue;
  const routed = manager.route(chain.connection, chain.queue ?? ownQueue);
  const payload = payloadFrom(job, context.values());
  payload.chain = chain;
  payload.batch = batch;
  await send(manager, payload, routed.connection, routed.queue, delayMs);
  return payload.id;
}

export function dispatch(instance: object): PendingDispatch {
  return new PendingDispatch(instance);
}

/** `queue.rs:799` `dispatch_sync`. Runs now, in a fresh context, and does not wait for a transaction. */
export async function dispatchSync(instance: object): Promise<void> {
  const context = Context.expect("laravel::queue::dispatch_sync()");
  const manager = queueManager();
  const registration = registrationFor(instance);
  if (registration === undefined) throw new Error(`\`${instance.constructor.name}\` isn't a job: register it with job()`);
  const queue = registration.options().queue ?? "default";
  const payload = payloadFrom(encodeInstance(instance), context.values());
  payload.debounceId = undefined;
  if (manager.fakes.record(payload, "sync", queue, 0)) return;
  await payloadRun(payload, queue);
}

async function payloadRun(payload: Payload, queue: string): Promise<void> {
  await runOnce(payload, "sync", queue);
}

export class PendingBulk {
  readonly #jobs: EncodedJob[];
  #connection?: string;
  #queue?: string;
  #failed?: Error;
  #sending?: Promise<string[]>;

  constructor(jobs: EncodedJob[], failed?: Error) {
    this.#jobs = jobs;
    this.#failed = failed;
  }

  onConnection(connection: string): this {
    this.#connection = connection;
    return this;
  }

  onQueue(queue: string): this {
    this.#queue = queue;
    return this;
  }

  send(): Promise<string[]> {
    return (this.#sending ??= this.#send());
  }

  then<TResult1 = string[], TResult2 = never>(
    onfulfilled?: ((value: string[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.send().then(onfulfilled, onrejected);
  }

  async #send(): Promise<string[]> {
    if (this.#failed) throw this.#failed;
    const context = Context.expect("laravel::queue::bulk()");
    const manager = queueManager();
    const values = context.values();
    const ids: string[] = [];
    const payloads: { payload: Payload; connection: string; queue: string }[] = [];
    for (const job of this.#jobs) {
      let own: string | undefined;
      try {
        own = findRegistration(job.job).options().queue;
      } catch {
        own = undefined;
      }
      const routed = manager.route(this.#connection, this.#queue ?? own);
      const payload = payloadFrom(job, values);
      ids.push(payload.id);
      payloads.push({ payload, connection: routed.connection, queue: routed.queue });
    }
    await afterCommit(() => sendBulk(manager, payloads));
    return ids;
  }
}

async function sendBulk(
  manager: QueueManager,
  payloads: { payload: Payload; connection: string; queue: string }[],
): Promise<void> {
  let target: { connection: string; queue: string } | undefined;
  let group: Payload[] = [];
  const flush = async () => {
    if (target && group.length > 0) await manager.bulk(target.connection, target.queue, group);
    group = [];
  };
  for (const item of payloads) {
    const alone = item.payload.debounceId !== undefined || manager.runsInline(item.connection);
    if (alone) {
      await flush();
      target = undefined;
      await send(manager, item.payload, item.connection, item.queue, undefined);
      continue;
    }
    if (manager.fakes.record(item.payload, item.connection, item.queue, 0)) continue;
    const next = { connection: item.connection, queue: item.queue };
    if (target === undefined || target.connection !== next.connection || target.queue !== next.queue) {
      await flush();
      target = next;
    }
    group.push(item.payload);
  }
  await flush();
}

export function bulk(instances: readonly object[]): PendingBulk {
  const jobs: EncodedJob[] = [];
  for (const instance of instances) {
    try {
      jobs.push(encodeInstance(instance));
    } catch (error) {
      return new PendingBulk([], error instanceof Error ? error : new Error(String(error)));
    }
  }
  return new PendingBulk(jobs);
}

export function chainOf(links: import("./chain.ts").ChainLink[]): Thenable<import("./chain.ts").ChainDispatched> & import("./chain.ts").PendingChain {
  const { PendingChain } = requireChain();
  const pending = PendingChain.start(links);
  return Object.assign(pending, asThenable(() => pending.send()));
}

function requireChain(): typeof import("./chain.ts") {
  return chainModule as typeof import("./chain.ts");
}

import * as chainModule from "./chain.ts";

function requireClock(): typeof import("./clock.ts") {
  return clockModule;
}

import * as clockModule from "./clock.ts";

bindDispatch(
  (instance) => dispatch(instance).send(),
  (instance) => dispatchSync(instance),
);
