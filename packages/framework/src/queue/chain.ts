/**
 * `queue/chain.rs`. A chain keeps the jobs still to run inside each job's payload. The worker that
 * finishes a job dispatches the next one (`chain.rs:256` `dispatch_next`). A failure stops the
 * chain and runs its `catch` callbacks.
 *
 * `Link` is `#[serde(untagged)]` (`chain.rs:78`): a job is its encoded object, a batch is
 * `{ "batch": <spec> }`.
 */

import { Context } from "../foundation/context.ts";
import type { BatchSpec } from "./batch.ts";
import { decodeCallback, encodeCallback, type EncodedCallback } from "./callback.ts";
import { newJobId, registrationFor, type ModelRows } from "./job.ts";
import { ModelRows as Rows } from "./job.ts";
import { Undecodable } from "./job.ts";

export interface EncodedJob {
  id: string;
  job: string;
  data: unknown;
  debounceId?: string;
  rows: ModelRows;
}

export type ChainLink = { kind: "job"; job: EncodedJob } | { kind: "batch"; batch: BatchSpec };

export interface ChainState {
  jobs: ChainLink[];
  connection?: string;
  queue?: string;
  catch: EncodedCallback[];
}

export function emptyChain(): ChainState {
  return { jobs: [], catch: [] };
}

/** `Chain::is_empty` (`chain.rs:196`): equal to `Default`, so a connection alone is not empty. */
export function chainIsEmpty(chain: ChainState): boolean {
  return chain.jobs.length === 0 && chain.connection === undefined && chain.queue === undefined && chain.catch.length === 0;
}

export function encodeJob(job: EncodedJob): Record<string, unknown> {
  const encoded: Record<string, unknown> = { id: job.id, job: job.job, data: job.data };
  if (job.debounceId !== undefined) encoded.debounce_id = job.debounceId;
  return encoded;
}

export function encodeLink(link: ChainLink): unknown {
  if (link.kind === "job") return encodeJob(link.job);
  return { batch: encodeBatchSpec(link.batch) };
}

export function encodeChain(chain: ChainState): Record<string, unknown> | undefined {
  if (chainIsEmpty(chain)) return undefined;
  const encoded: Record<string, unknown> = {};
  if (chain.jobs.length > 0) encoded.jobs = chain.jobs.map(encodeLink);
  if (chain.connection !== undefined) encoded.connection = chain.connection;
  if (chain.queue !== undefined) encoded.queue = chain.queue;
  if (chain.catch.length > 0) encoded.catch = chain.catch.map(encodeCallback);
  return encoded;
}

export function decodeJob(value: unknown): EncodedJob {
  if (value === null || typeof value !== "object") throw new Undecodable("a chained job must be an object");
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || typeof record.job !== "string") {
    throw new Undecodable("a chained job needs an id and a name");
  }
  return {
    id: record.id,
    job: record.job,
    data: record.data,
    debounceId: typeof record.debounce_id === "string" ? record.debounce_id : undefined,
    rows: new Rows(),
  };
}

export function decodeChain(value: unknown): ChainState {
  if (value === undefined || value === null) return emptyChain();
  if (typeof value !== "object") throw new Undecodable("a chain must be an object");
  const record = value as Record<string, unknown>;
  const jobs = Array.isArray(record.jobs) ? record.jobs.map(decodeLink) : [];
  const caught = Array.isArray(record.catch) ? record.catch.map(decodeCallback) : [];
  return {
    jobs,
    connection: typeof record.connection === "string" ? record.connection : undefined,
    queue: typeof record.queue === "string" ? record.queue : undefined,
    catch: caught,
  };
}

export function decodeLink(value: unknown): ChainLink {
  if (value !== null && typeof value === "object" && "batch" in (value as object)) {
    return { kind: "batch", batch: decodeBatchSpec((value as { batch: unknown }).batch) };
  }
  return { kind: "job", job: decodeJob(value) };
}

export function memberIds(chain: ChainState): string[] {
  return chain.jobs.map((link) => (link.kind === "job" ? link.job.id : link.batch.id));
}

/** Encode a registered job instance (`EncodedJob::from_ref`, `chain.rs:57`). */
export function encodeInstance(instance: object): EncodedJob {
  const registration = registrationFor(instance);
  if (registration === undefined) {
    throw new Error(`\`${instance.constructor.name}\` isn't a job: register it with job()`);
  }
  const rows = new Rows();
  const options = registration.options();
  const debounceId = options.debounceForMs !== undefined ? registration.debounceId(instance) : undefined;
  return {
    id: newJobId(),
    job: registration.name,
    data: registration.store(instance, rows),
    debounceId,
    rows,
  };
}

/** `queue.rs` `chain`. Each object is a registered job; a `{kind}` link is used as-is. */
export function chain(links: readonly (object | ChainLink)[]): PendingChain {
  return PendingChain.start(links.map(asLink));
}

function asLink(link: object | ChainLink): ChainLink {
  if ("kind" in link && (link.kind === "job" || link.kind === "batch")) return link as ChainLink;
  return { kind: "job", job: encodeInstance(link) };
}

export interface ChainDispatched {
  kind: "job" | "batch";
  id: string;
}

/**
 * Dispatch the next step (`chain.rs:256`). The chain on the payload is what remains *after* the
 * job that just ran, so this sends `jobs[0]`.
 */
export async function dispatchNext(chain: ChainState, batch: string | undefined): Promise<void> {
  if (chain.jobs.length === 0) return;
  const next = chain.jobs[0]!;
  const rest: ChainState = { ...chain, jobs: chain.jobs.slice(1) };
  if (next.kind === "job") {
    const { sendEncoded } = await import("./dispatch.ts");
    await sendEncoded(next.job, rest, batch);
    return;
  }
  const { dispatchBatchSpec } = await import("./batch.ts");
  await dispatchBatchSpec(next.batch, rest.jobs.length > 0 || rest.catch.length > 0 ? rest : undefined, batch);
}

export async function callChainCatch(chain: ChainState, error: Error): Promise<void> {
  const { callCallback } = await import("./callback.ts");
  for (const callback of chain.catch) {
    await callCallback(callback, { kind: "catch", error });
  }
}

/** `PendingChain` (`chain.rs:340`). Await it (it is thenable) to dispatch the first step. */
export class PendingChain {
  #chain: ChainState = emptyChain();
  #delayMs: number | undefined;
  #failed?: Error;
  #sending?: Promise<ChainDispatched>;

  static start(links: ChainLink[]): PendingChain {
    const pending = new PendingChain();
    pending.#chain.jobs.push(...links);
    return pending;
  }

  /**
   * Append links, or adopt the pending chain when `await` calls `then` with a resolver.
   * An array is `PendingChain::then`; a function is the promise callback.
   */
  then(links: readonly ChainLink[]): this;
  then<TResult1 = ChainDispatched, TResult2 = never>(
    onfulfilled?: ((value: ChainDispatched) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2>;
  then(
    links?: readonly ChainLink[] | ((value: ChainDispatched) => unknown) | null,
    onrejected?: ((reason: unknown) => unknown) | null,
  ): this | Promise<unknown> {
    if (Array.isArray(links)) {
      if (!this.#failed) this.#chain.jobs.push(...links);
      return this;
    }
    const fulfill = links as ((value: ChainDispatched) => unknown) | null | undefined;
    return this.send().then(fulfill, onrejected);
  }

  onConnection(connection: string): this {
    this.#chain.connection = connection;
    return this;
  }

  onQueue(queue: string): this {
    this.#chain.queue = queue;
    return this;
  }

  delay(delayMs: number): this {
    this.#delayMs = delayMs;
    return this;
  }

  catch(callback: EncodedCallback): this {
    if (!callback.chain) {
      this.#failed = new Error(`the callback \`${callback.callback}\` takes a batch, so a chain can't call it`);
      return this;
    }
    this.#chain.catch.push(callback);
    return this;
  }

  send(): Promise<ChainDispatched> {
    return (this.#sending ??= this.#send());
  }

  async #send(): Promise<ChainDispatched> {
    if (this.#failed) throw this.#failed;
    Context.expect("laravel::queue::chain()");
    if (this.#chain.jobs.length === 0) throw new Error("the chain has no jobs to dispatch");
    const [first, ...rest] = this.#chain.jobs;
    const remainder: ChainState = { ...this.#chain, jobs: rest };
    if (first!.kind === "batch") {
      if (this.#delayMs !== undefined) throw new Error("a chain starting with a batch can't have a delay");
      const { dispatchBatchSpec } = await import("./batch.ts");
      const id = await dispatchBatchSpec(first!.batch, remainder, undefined, true);
      return { kind: "batch", id };
    }
    const { sendEncoded } = await import("./dispatch.ts");
    const id = await sendEncoded(first!.job, remainder, undefined, this.#delayMs);
    return { kind: "job", id };
  }

  thenable(): Promise<ChainDispatched> {
    return this.send();
  }
}

export interface Thenable<T> extends PromiseLike<T> {
  then<R1 = T, R2 = never>(
    onfulfilled?: ((value: T) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): PromiseLike<R1 | R2>;
}

export function asThenable<T>(send: () => Promise<T>): Thenable<T> {
  let pending: Promise<T> | undefined;
  const start = () => (pending ??= send());
  return {
    then(onfulfilled, onrejected) {
      return start().then(onfulfilled, onrejected);
    },
  };
}

/** Batch specs are encoded here so the chain payload matches serde. Implemented next to BatchSpec. */
export function encodeBatchSpec(spec: BatchSpec): Record<string, unknown> {
  const encoded: Record<string, unknown> = { id: spec.id };
  if (spec.name !== undefined) encoded.name = spec.name;
  encoded.jobs = spec.jobs.map((job) => encodeChain(job) ?? {});
  encoded.options = encodeBatchOptions(spec.options);
  return encoded;
}

export function decodeBatchSpec(value: unknown): BatchSpec {
  if (value === null || typeof value !== "object") throw new Undecodable("a batch must be an object");
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string") throw new Undecodable("a batch needs an id");
  const jobs = Array.isArray(record.jobs) ? record.jobs.map((job) => decodeChain(job)) : [];
  return {
    id: record.id,
    name: typeof record.name === "string" ? record.name : undefined,
    jobs,
    options: decodeBatchOptions(record.options),
  };
}

export interface BatchOptionsState {
  connection?: string;
  queue?: string;
  allowFailures: boolean;
  then: EncodedCallback[];
  catch: EncodedCallback[];
  finally: EncodedCallback[];
  continuation?: { chain: ChainState; memberOf?: string };
}

export function encodeBatchOptions(options: BatchOptionsState): Record<string, unknown> {
  const encoded: Record<string, unknown> = {};
  if (options.connection !== undefined) encoded.connection = options.connection;
  if (options.queue !== undefined) encoded.queue = options.queue;
  if (options.allowFailures) encoded.allow_failures = true;
  if (options.then.length > 0) encoded.then = options.then.map(encodeCallback);
  if (options.catch.length > 0) encoded.catch = options.catch.map(encodeCallback);
  if (options.finally.length > 0) encoded.finally = options.finally.map(encodeCallback);
  if (options.continuation) {
    const continuation: Record<string, unknown> = { chain: encodeChain(options.continuation.chain) ?? {} };
    if (options.continuation.memberOf !== undefined) continuation.member_of = options.continuation.memberOf;
    encoded.continuation = continuation;
  }
  return encoded;
}

export function decodeBatchOptions(value: unknown): BatchOptionsState {
  const record = value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const list = (key: string) => (Array.isArray(record[key]) ? (record[key] as unknown[]).map(decodeCallback) : []);
  let continuation: BatchOptionsState["continuation"];
  if (record.continuation !== null && typeof record.continuation === "object") {
    const inner = record.continuation as Record<string, unknown>;
    continuation = {
      chain: decodeChain(inner.chain),
      memberOf: typeof inner.member_of === "string" ? inner.member_of : undefined,
    };
  }
  return {
    connection: typeof record.connection === "string" ? record.connection : undefined,
    queue: typeof record.queue === "string" ? record.queue : undefined,
    allowFailures: record.allow_failures === true,
    then: list("then"),
    catch: list("catch"),
    finally: list("finally"),
    continuation,
  };
}
