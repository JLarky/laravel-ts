/**
 * `queue/callback.rs` and `#[callback]` (`queue.rs:221`). A batch calls `then` when every job
 * succeeded, `catch` when one fails for good, and `finally` when every job has run. A chain calls
 * `catch` only when the callback doesn't need the batch (`callback.rs:47` `ChainCatch`).
 *
 * The worker never retries a callback (`queue.rs:238`). A missing model skips it, unless
 * `failWhenMissingModels` is set.
 */

import type { Batch } from "./batch.ts";
import { MissingModels, ModelRows, Undecodable, restoreError, type JobField } from "./job.ts";
import { duplicateNames } from "./config.ts";
import { report } from "./events.ts";

export type CallbackPoint =
  | { kind: "then"; batch: Batch }
  | { kind: "catch"; batch?: Batch; error: Error }
  | { kind: "finally"; batch: Batch };

export interface EncodedCallback {
  callback: string;
  data: unknown;
  rows: ModelRows;
  /** False when `catch` requires a batch, so a chain must not call it. */
  chain: boolean;
}

export interface CallbackSpec<T> {
  name?: string;
  fields?: readonly JobField[];
  store?: (value: T) => unknown;
  restore?: (data: unknown) => T | Promise<T>;
  then?: (value: T, batch: Batch) => Promise<void> | void;
  catch?: (value: T, error: Error, batch: Batch | undefined) => Promise<void> | void;
  finally?: (value: T, batch: Batch) => Promise<void> | void;
  /**
   * A chain can call `catch` (`ChainCatch`). Set false when `catch` reads the batch and a chain
   * must reject it (`queue.rs:269`).
   */
  chain?: boolean;
  failWhenMissingModels?: boolean;
}

interface CallbackRegistration<T = unknown> {
  readonly name: string;
  readonly typeName: string;
  readonly chain: boolean;
  readonly failWhenMissingModels: boolean;
  restore(data: unknown): Promise<T>;
  call(value: T, point: CallbackPoint): Promise<void>;
}

const byName = new Map<string, CallbackRegistration>();

export function defineCallback<T>(spec: CallbackSpec<T>): (value: T) => EncodedCallback {
  const name = spec.name ?? "callback";
  const chain = spec.chain !== false;
  if (spec.catch && spec.chain === false && spec.then === undefined && spec.finally === undefined) {
    // A batch-only catch is still registered; chains check `encoded.chain`.
  }
  const registration: CallbackRegistration<T> = {
    name,
    typeName: name,
    chain,
    failWhenMissingModels: spec.failWhenMissingModels === true,
    restore: async (data) => {
      try {
        if (spec.restore) return await spec.restore(data);
        return data as T;
      } catch (error) {
        throw restoreError("callback", name, error);
      }
    },
    call: async (value, point) => {
      if (point.kind === "then") await spec.then?.(value, point.batch);
      else if (point.kind === "finally") await spec.finally?.(value, point.batch);
      else await spec.catch?.(value, point.error, point.batch);
    },
  };
  const existing = byName.get(name);
  if (existing !== undefined && existing !== (registration as CallbackRegistration)) {
    duplicateNames("callbacks", '#[callback(name = "..")]', [
      ...[...byName.values()].map((item) => [item.name, item.typeName] as [string, string]),
      [name, name],
    ]);
  }
  byName.set(name, registration as CallbackRegistration);
  return (value) => ({
    callback: name,
    data: spec.store ? spec.store(value) : value,
    rows: new ModelRows(),
    chain,
  });
}

/** `EncodedCallback::call` (`callback.rs:86`): report the error and keep the job's outcome. */
export async function callCallback(encoded: EncodedCallback, point: CallbackPoint): Promise<void> {
  try {
    await runCallback(encoded, point);
  } catch (error) {
    report(error);
  }
}

export async function runCallback(encoded: EncodedCallback, point: CallbackPoint): Promise<void> {
  const registration = byName.get(encoded.callback);
  if (registration === undefined) {
    throw new Error(
      `no callback named \`${encoded.callback}\` is registered: was it renamed, or removed, after it was dispatched?`,
    );
  }
  if (point.kind === "catch" && point.batch === undefined && !registration.chain) {
    throw new Error(`the callback \`${encoded.callback}\` takes a batch, so a chain can't call it`);
  }
  let value: unknown;
  try {
    value = await registration.restore(encoded.data);
  } catch (error) {
    if (error instanceof MissingModels && !registration.failWhenMissingModels) return;
    if (error instanceof Undecodable) throw restoreError("callback", encoded.callback, error);
    throw error;
  }
  await registration.call(value, point);
}

export function encodeCallback(callback: EncodedCallback): Record<string, unknown> {
  return { callback: callback.callback, data: callback.data };
}

export function decodeCallback(value: unknown): EncodedCallback {
  if (value === null || typeof value !== "object") throw new Undecodable("a callback must be an object");
  const record = value as Record<string, unknown>;
  if (typeof record.callback !== "string") throw new Undecodable("a callback needs a name");
  return { callback: record.callback, data: record.data, rows: new ModelRows(), chain: true };
}
