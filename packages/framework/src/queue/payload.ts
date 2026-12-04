/**
 * `queue/payload.rs`. Payload format version 1 (`payload.rs:20`). Field order matches serde's
 * struct order, and `skip_serializing_if` drops empty context maps, absent options, and an empty
 * chain (`payload.rs:22-53`). The bytes are what the database and fake store.
 */

import { Context, type Values } from "../foundation/context.ts";
import { Attempt, type BatchChanges, type Effects } from "./attempt.ts";
import { callChainCatch, chainIsEmpty, decodeChain, dispatchNext, emptyChain, encodeChain, type ChainState, type EncodedJob } from "./chain.ts";
import { unixNow } from "./clock.ts";
import { markRunning, superseded } from "./debounce.ts";
import { report } from "./events.ts";
import {
  MissingModels,
  ModelRows,
  Undecodable,
  findRegistration,
  middlewareOf,
  type Registration,
} from "./job.ts";

export const VERSION = 1;

export interface Place {
  connection: string;
  queue: string;
  number: number;
}

export interface Payload {
  version: number;
  id: string;
  job: string;
  displayName?: string;
  data: unknown;
  context: Record<string, unknown>;
  hiddenContext: Record<string, unknown>;
  dispatchedAt: number;
  group?: string;
  deduplicationId?: string;
  debounceId?: string;
  chain: ChainState;
  batch?: string;
  /** Models as dispatched. Not serialized (`payload.rs:52` `#[serde(skip)]`). */
  rows: EncodedJob["rows"];
}

export interface ContextValues {
  logged: Record<string, unknown>;
  hidden: Record<string, unknown>;
}

export type Outcome =
  | { kind: "succeeded" }
  | { kind: "released"; delayMs: number }
  | { kind: "deleted" }
  | { kind: "debounced" }
  | { kind: "skipped" }
  | { kind: "missing-models" }
  | { kind: "failed"; error: Error; retry: boolean }
  | { kind: "settled"; error: Error };

export interface Ran {
  outcome: Outcome;
  chain: ChainState;
  batch: BatchChanges;
  context?: ContextValues;
}

export function payloadFrom(job: EncodedJob, values: Values): Payload {
  return {
    version: VERSION,
    id: job.id,
    job: job.job,
    data: job.data,
    context: mapObject(values.logged),
    hiddenContext: mapObject(values.hidden),
    dispatchedAt: unixNow(),
    debounceId: job.debounceId,
    chain: emptyChain(),
    rows: job.rows,
  };
}

/** `Payload::encode` (`payload.rs:110`). */
export function encodePayload(payload: Payload): string {
  const encoded: Record<string, unknown> = {
    version: payload.version,
    id: payload.id,
    job: payload.job,
  };
  if (payload.displayName !== undefined) encoded.display_name = payload.displayName;
  encoded.data = payload.data;
  if (!isEmptyObject(payload.context)) encoded.context = payload.context;
  if (!isEmptyObject(payload.hiddenContext)) encoded.hidden_context = payload.hiddenContext;
  encoded.dispatched_at = payload.dispatchedAt;
  if (payload.group !== undefined) encoded.group = payload.group;
  if (payload.deduplicationId !== undefined) encoded.deduplication_id = payload.deduplicationId;
  if (payload.debounceId !== undefined) encoded.debounce_id = payload.debounceId;
  const chain = encodeChain(payload.chain);
  if (chain !== undefined) encoded.chain = chain;
  if (payload.batch !== undefined) encoded.batch = payload.batch;
  try {
    return JSON.stringify(encoded);
  } catch (error) {
    throw new Error(`a job couldn't be encoded: ${error instanceof Error ? error.message : error}`);
  }
}

/** `Payload::decode` (`payload.rs:114`). */
export function decodePayload(text: string): Payload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`a queued job couldn't be read: ${error instanceof Error ? error.message : error}`);
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new Error("a queued job couldn't be read: expected an object");
  }
  const record = parsed as Record<string, unknown>;
  const version = typeof record.version === "number" ? record.version : Number.NaN;
  return {
    version,
    id: typeof record.id === "string" ? record.id : "",
    job: typeof record.job === "string" ? record.job : "",
    displayName: typeof record.display_name === "string" ? record.display_name : undefined,
    data: record.data,
    context: objectOf(record.context),
    hiddenContext: objectOf(record.hidden_context),
    dispatchedAt: typeof record.dispatched_at === "number" ? record.dispatched_at : 0,
    group: typeof record.group === "string" ? record.group : undefined,
    deduplicationId: typeof record.deduplication_id === "string" ? record.deduplication_id : undefined,
    debounceId: typeof record.debounce_id === "string" ? record.debounce_id : undefined,
    chain: decodeChain(record.chain),
    batch: typeof record.batch === "string" ? record.batch : undefined,
    rows: new ModelRows(),
  };
}

/** `payload.rs:119` `attempt`: a cancelled batch is skipped without running. */
export async function attemptPayload(payload: Payload, place: Place): Promise<Ran> {
  if (payload.batch !== undefined) {
    try {
      const { batchIsCancelled } = await import("./batch.ts");
      if (await batchIsCancelled(payload.batch)) return ended({ kind: "skipped" });
    } catch (error) {
      return ended({ kind: "failed", error: asError(error), retry: true });
    }
  }
  return runPayload(payload, place);
}

/** `payload.rs:132` `run`. */
export async function runPayload(payload: Payload, place: Place): Promise<Ran> {
  if (payload.version !== VERSION) {
    return failedRan(
      new Error(
        `the job \`${payload.job}\` was queued in payload format ${payload.version}, which this application can't read`,
      ),
    );
  }
  return inContext(payload, undefined, () => execute(payload, place));
}

async function execute(payload: Payload, place: Place): Promise<Ran> {
  let registered: Registration;
  try {
    registered = findRegistration(payload.job);
  } catch (error) {
    return failedRan(asError(error));
  }
  if (await superseded(payload)) return ended({ kind: "debounced" });
  const attempt = new Attempt({
    id: payload.id,
    name: registered.name,
    connection: place.connection,
    queue: place.queue,
    number: place.number,
    debounceId: payload.debounceId,
    batch: payload.batch,
    chain: payload.chain.jobs,
  });
  let restored: unknown;
  try {
    restored = await registered.restore(payload.data);
  } catch (error) {
    return ended(unrestorable(registered, asError(error)));
  }
  let thrown: Error | undefined;
  try {
    const middleware = middlewareOf(registered, restored);
    await middleware.run(attempt, async () => {
      const id = attempt.debounceId();
      if (id !== undefined) await markRunning(registered.name, id);
      await registered.handle(restored, attempt);
    });
  } catch (error) {
    thrown = asError(error);
  }
  const effects = attempt.takeEffects();
  const chain: ChainState = {
    jobs: effects.chain,
    connection: payload.chain.connection,
    queue: payload.chain.queue,
    catch: payload.chain.catch,
  };
  const outcome = outcomeOf(effects, thrown);
  const values = Context.expect("a queued job").values();
  return {
    outcome,
    chain,
    batch: effects.batch,
    context: { logged: mapObject(values.logged), hidden: mapObject(values.hidden) },
  };
}

function outcomeOf(effects: Effects, thrown: Error | undefined): Outcome {
  const requested = effects.requested;
  if (requested?.kind === "fail") return { kind: "failed", error: requested.error, retry: false };
  if (thrown) return { kind: "failed", error: thrown, retry: true };
  if (requested?.kind === "settle") return { kind: "settled", error: requested.error };
  if (requested?.kind === "release") return { kind: "released", delayMs: requested.delayMs };
  if (requested?.kind === "delete") return { kind: "deleted" };
  return { kind: "succeeded" };
}

/**
 * `payload.rs:185` `finish`. A succeeded or deleted job continues its chain. A batch counts
 * missing models, debounced jobs, and skips as skipped (`payload.rs:192`).
 */
export async function finishPayload(
  payload: Payload,
  outcome: Outcome,
  chain: ChainState,
  changes: BatchChanges,
  context: ContextValues | undefined,
): Promise<void> {
  const endedKind = batchEnded(outcome);
  if (payload.batch !== undefined) {
    if (endedKind === "succeeded") {
      const own = new Set(memberIdsOf(payload.chain));
      changes.chained = memberIdsOf(chain).filter((id) => !own.has(id));
    }
    await inContext(payload, context, async () => {
      const { settleBatch } = await import("./batch.ts");
      await settleBatch(payload.batch!, payload.id, endedKind, settledError(outcome), payload.chain, changes);
    });
  }
  if (endedKind !== "succeeded") return;
  await inContext(payload, context, () => dispatchNext(chain, payload.batch));
}

/** `payload.rs:226` `run_once`: the sync connection and `dispatchSync`. One attempt, then the failed hook. */
export async function runOnce(payload: Payload, connection: string, queue: string): Promise<void> {
  const place: Place = { connection, queue, number: 1 };
  const ran = await attemptPayload(payload, place);
  let finished: Error | undefined;
  try {
    await finishPayload(payload, ran.outcome, ran.chain, ran.batch, ran.context);
  } catch (error) {
    finished = asError(error);
  }
  if (ran.outcome.kind === "failed") {
    if (finished) await reportIn(payload, ran.context, finished);
    await runFailedHook(payload, place, ran.outcome.error, ran.context);
    throw ran.outcome.error;
  }
  if (ran.outcome.kind === "settled") {
    if (finished) throw finished;
    return;
  }
  if (finished) throw finished;
}

/** `payload.rs:284` `run_failed_hook`. An unrestorable job has already reported why, so `failed` is skipped. */
export async function runFailedHook(
  payload: Payload,
  place: Place,
  error: Error,
  values: ContextValues | undefined,
): Promise<void> {
  await inContext(payload, values, async () => {
    if (payload.batch !== undefined) {
      try {
        const { settleBatch } = await import("./batch.ts");
        await settleBatch(payload.batch, payload.id, "failed", error, payload.chain, {
          added: [],
          cancel: false,
          chained: [],
        });
      } catch (settleError) {
        report(settleError);
      }
    }
    await callChainCatch(payload.chain, error);
  });
  let registered: Registration;
  try {
    registered = findRegistration(payload.job);
  } catch {
    return;
  }
  await inContext(payload, values, async () => {
    if (isUnrestorable(error)) return;
    const attempt = new Attempt({
      id: payload.id,
      name: registered.name,
      connection: place.connection,
      queue: place.queue,
      number: place.number,
      batch: payload.batch,
    });
    try {
      const instance = await registered.restore(payload.data);
      await registered.failed(instance, error, attempt);
    } catch (hookError) {
      report(hookError);
    }
  });
}

export async function inContext<T>(payload: Payload, values: ContextValues | undefined, fn: () => Promise<T>): Promise<T> {
  const current = Context.expect("a queued job");
  const fresh = current.fresh();
  const logged = values?.logged ?? payload.context;
  const hidden = values?.hidden ?? payload.hiddenContext;
  fresh.restoreValues(logged, hidden);
  return fresh.scope(fn);
}

async function reportIn(payload: Payload, values: ContextValues | undefined, error: Error): Promise<void> {
  await inContext(payload, values, async () => {
    report(error);
  });
}

function batchEnded(outcome: Outcome): "succeeded" | "skipped" | "failed" | undefined {
  switch (outcome.kind) {
    case "succeeded":
    case "deleted":
      return "succeeded";
    case "skipped":
    case "debounced":
    case "missing-models":
      return "skipped";
    case "settled":
      return "failed";
    default:
      return undefined;
  }
}

function settledError(outcome: Outcome): Error | undefined {
  return outcome.kind === "settled" ? outcome.error : undefined;
}

function unrestorable(registered: Registration, error: Error): Outcome {
  if (error instanceof MissingModels && !registered.options().failWhenMissingModels) {
    return { kind: "missing-models" };
  }
  return { kind: "failed", error, retry: !isUnrestorable(error) };
}

function isUnrestorable(error: Error): boolean {
  return error instanceof MissingModels || error instanceof Undecodable;
}

function failedRan(error: Error): Ran {
  return ended({ kind: "failed", error, retry: false });
}

function ended(outcome: Outcome): Ran {
  return { outcome, chain: emptyChain(), batch: { added: [], cancel: false, chained: [] } };
}

function memberIdsOf(chain: ChainState): string[] {
  return chain.jobs.map((link) => (link.kind === "job" ? link.job.id : link.batch.id));
}

function mapObject(map: Map<string, unknown>): Record<string, unknown> {
  const object: Record<string, unknown> = {};
  for (const [key, value] of map) {
    if (value !== undefined) object[key] = value;
  }
  return object;
}

function objectOf(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

function isEmptyObject(value: Record<string, unknown>): boolean {
  return Object.keys(value).length === 0;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function chainUnused(chain: ChainState): boolean {
  return chainIsEmpty(chain);
}
