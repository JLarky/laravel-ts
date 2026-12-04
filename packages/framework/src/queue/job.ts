/**
 * `queue/job.rs` and the `#[job]` / `#[derive(Queueable)]` macros (`laravel-rust-queue-macros`
 * `job.rs`, `queueable.rs`).
 *
 * Rust registers a job with `#[job]` on the `impl` that holds `handle`. TypeScript registers the
 * class and its name with {@link job}. The class's fields are the payload. A `fields` list stores
 * models as keys (`queueable.rs:130`) and accepts the same `rename`, `alias`, and `default`
 * attributes the derive does. Every other field is JSON, in the order the class assigns it, which
 * is serde's field order for a struct written the same way.
 */

import type { Model, ModelClass } from "../db/model.ts";
import { formatDuration } from "./clock.ts";
import { duplicateNames } from "./config.ts";
import type { Attempt } from "./attempt.ts";
import { groupOf, type MiddlewareInput } from "./middleware.ts";
import { uuid7 } from "./uuid.ts";

/** `job.rs:93` `JobOptions`. Durations are milliseconds. */
export interface JobOptions {
  queue?: string;
  /** At least 1. The worker ignores this when `retryForMs` is set (`job.rs:97`). */
  tries?: number;
  /** At least 1. Counted in the default cache for a day (`job.rs:99`). */
  maxErrors?: number;
  /** Wait before each retry, in order. The last delay repeats (`job.rs:107`). */
  backoffMs?: readonly number[];
  timeoutMs?: number;
  /** How long after dispatch the job may still be retried. Replaces `tries` (`job.rs:109`). */
  retryForMs?: number;
  debounceForMs?: number;
  maxWaitMs?: number;
  failWhenMissingModels?: boolean;
}

export function normalizeOptions(options: JobOptions | undefined): JobOptions {
  if (options === undefined) return {};
  const next: JobOptions = { ...options };
  if (next.tries !== undefined) next.tries = Math.max(1, next.tries);
  if (next.maxErrors !== undefined) next.maxErrors = Math.max(1, next.maxErrors);
  return next;
}

/** A model field, an `Option` of a model, or a `Vec` of models (`queueable.rs:130`). */
export interface JobField {
  name: string;
  /** `#[serde(rename)]`. */
  as?: string;
  /** `#[serde(alias)]`, repeated. */
  alias?: readonly string[];
  /** `#[serde(default)]`. A model field must be `optional` or `many`. */
  default?: unknown | (() => unknown);
  model?: ModelClass;
  /** `Option<Model>`: stored as the key or `null`. */
  optional?: boolean;
  /** `Vec<Model>`: stored as an array of keys. Missing rows are left out. */
  many?: boolean;
}

export interface JobSpec<T> {
  /** `#[job(name)]`. Defaults to the class name (`syntax::registered_name` uses the type path). */
  name?: string;
  queue?: string;
  tries?: number;
  maxErrors?: number;
  backoffMs?: readonly number[];
  timeoutMs?: number;
  retryForMs?: number;
  debounceForMs?: number;
  maxWaitMs?: number;
  failWhenMissingModels?: boolean;
  /** Field order and model keys. Without it, enumerable own fields are stored as JSON. */
  fields?: readonly JobField[];
  store?: (instance: T) => unknown;
  restore?: (data: unknown) => T | Promise<T>;
  /** Assemble from the dispatched snapshots, without a query (`queueable.rs:34` `__assemble`). */
  assemble?: (data: unknown, rows: ModelRows) => T;
  middleware?: (instance: T) => MiddlewareInput;
  debounceId?: (instance: T) => string;
  handle: (instance: T, attempt: Attempt) => Promise<void> | void;
  failed?: (instance: T, error: Error, attempt: Attempt) => Promise<void> | void;
}

/** Rows captured at dispatch so a fake can rebuild models without the database (`queueable.rs:34`). */
export class ModelRows {
  readonly byType = new Map<string, Map<string, Record<string, unknown>>>();

  remember(model: Model): void {
    const type = model.constructor as ModelClass;
    const key = String((model as unknown as Record<string, unknown>)[type.primaryKey]);
    const bucket = this.byType.get(type.name) ?? new Map<string, Record<string, unknown>>();
    const snapshot = model.toJSON();
    bucket.set(key, snapshot);
    this.byType.set(type.name, bucket);
  }

  get(type: ModelClass, key: string): Record<string, unknown> | undefined {
    return this.byType.get(type.name)?.get(key);
  }
}

/** `job.rs:314` `__Registration`, looked up by the name stored in the payload. */
export interface Registration<T = unknown> {
  readonly name: string;
  readonly typeName: string;
  readonly ctor: new (...args: never[]) => T;
  options(): JobOptions;
  store(instance: T, rows: ModelRows): unknown;
  restore(data: unknown): Promise<T>;
  assemble(data: unknown, rows: ModelRows): T;
  middleware(instance: T): MiddlewareInput;
  debounceId(instance: T): string;
  handle(instance: T, attempt: Attempt): Promise<void>;
  failed(instance: T, error: Error, attempt: Attempt): Promise<void>;
}

const byName = new Map<string, Registration>();
const byCtor = new WeakMap<object, Registration>();

export function registrationFor(instance: object): Registration | undefined {
  return byCtor.get(instance.constructor);
}

export function findRegistration(name: string): Registration {
  const found = byName.get(name);
  if (found === undefined) {
    throw new Error(
      `no job named \`${name}\` is registered: was it renamed, or removed, after it was dispatched?`,
    );
  }
  return found;
}

export function registeredJobs(): Iterable<[string, string]> {
  return [...byName.values()].map((registration) => [registration.name, registration.typeName]);
}

/**
 * `#[job]` (`queue.rs:91`, macro `job.rs:158`). Registers `ctor` under `spec.name` or the class
 * name and returns dispatch helpers. A second job with the same name fails with `duplicate_names`
 * (`job.rs:424`).
 */
export function job<T extends object>(ctor: new (...args: never[]) => T, spec: JobSpec<T>): JobBinding<T> {
  const name = spec.name ?? ctor.name;
  if (name === "") throw new Error("a job needs a name: pass `name` or use a named class");
  checkOptions(spec);
  const options = normalizeOptions({
    queue: spec.queue,
    tries: spec.tries,
    maxErrors: spec.maxErrors,
    backoffMs: spec.backoffMs,
    timeoutMs: spec.timeoutMs,
    retryForMs: spec.retryForMs,
    debounceForMs: spec.debounceForMs,
    maxWaitMs: spec.maxWaitMs,
    failWhenMissingModels: spec.failWhenMissingModels,
  });
  const registration: Registration<T> = {
    name,
    typeName: ctor.name || name,
    ctor: ctor as new (...args: never[]) => T,
    options: () => options,
    store: (instance, rows) => (spec.store ? spec.store(instance) : storeInstance(instance, spec.fields, rows)),
    restore: (data) => restoreInstance(ctor, data, spec),
    assemble: (data, rows) => (spec.assemble ? spec.assemble(data, rows) : assembleInstance(ctor, data, spec.fields, rows)),
    middleware: (instance) => spec.middleware?.(instance) ?? [],
    debounceId: (instance) => spec.debounceId?.(instance) ?? "",
    handle: async (instance, attempt) => {
      await spec.handle(instance, attempt);
    },
    failed: async (instance, error, attempt) => {
      await spec.failed?.(instance, error, attempt);
    },
  };
  const existing = byName.get(name);
  if (existing !== undefined && existing.ctor !== ctor) {
    duplicateNames("jobs", '#[job(name = "..")]', [
      ...registeredJobs(),
      [name, registration.typeName],
    ]);
  }
  byName.set(name, registration as Registration);
  byCtor.set(ctor, registration as Registration);
  return {
    name,
    options,
    ctor,
    dispatch(instance: T) {
      return dispatchOf(instance);
    },
    dispatchSync(instance: T) {
      return dispatchSyncOf(instance);
    },
  };
}

export interface JobBinding<T> {
  readonly name: string;
  readonly options: JobOptions;
  readonly ctor: new (...args: never[]) => T;
  dispatch(instance: T): Promise<string>;
  dispatchSync(instance: T): Promise<void>;
}

/** Bound lazily so `job.ts` does not import `dispatch.ts` while that module imports registrations. */
let dispatchOf: <T extends object>(instance: T) => Promise<string> = () => {
  throw new Error("the queue dispatcher is not loaded");
};
let dispatchSyncOf: <T extends object>(instance: T) => Promise<void> = () => {
  throw new Error("the queue dispatcher is not loaded");
};

export function bindDispatch(
  dispatch: <T extends object>(instance: T) => Promise<string>,
  dispatchSync: <T extends object>(instance: T) => Promise<void>,
): void {
  dispatchOf = dispatch;
  dispatchSyncOf = dispatchSync;
}

function checkOptions(spec: {
  tries?: number;
  maxErrors?: number;
  maxWaitMs?: number;
  debounceForMs?: number;
  fields?: readonly JobField[];
}): void {
  if (spec.tries !== undefined && (!Number.isInteger(spec.tries) || spec.tries < 1)) {
    throw new Error("`tries` is a whole number of at least 1, such as `tries = 3`");
  }
  if (spec.maxErrors !== undefined && (!Number.isInteger(spec.maxErrors) || spec.maxErrors < 1)) {
    throw new Error("`max_errors` is a whole number of at least 1, such as `max_errors = 3`");
  }
  if (spec.maxWaitMs !== undefined && spec.debounceForMs === undefined) {
    throw new Error("`max_wait` limits how long a debounced dispatch waits: add `debounce_for`");
  }
  for (const field of spec.fields ?? []) {
    if (field.model && field.default !== undefined && !field.optional && !field.many) {
      throw new Error(`model field \`${field.name}\` can't take \`default\`: it must be optional or a list`);
    }
  }
}

/** `job.rs:249` `JobTimedOut`. */
export class JobTimedOut extends Error {
  readonly afterMs: number;

  constructor(afterMs: number) {
    super(`the job ran longer than its timeout of ${formatDuration(afterMs)}`);
    this.name = "JobTimedOut";
    this.afterMs = afterMs;
  }
}

/** `queueable.rs:190` `MissingModels`. */
export class MissingModels extends Error {
  readonly model: string;
  readonly keys: readonly string[];

  constructor(model: string, keys: readonly string[]) {
    const noun = keys.length === 1 ? "key" : "keys";
    const listed = keys.map((key) => `\`${key}\``).join(", ");
    super(`no \`${model}\` has the ${noun} ${listed} any more`);
    this.name = "MissingModels";
    this.model = model;
    this.keys = keys;
  }
}

/** `queueable.rs:224` `Undecodable`: a retry can't fix the payload. */
export class Undecodable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Undecodable";
  }
}

/** `queueable.rs:537` `restore_error`. */
export function restoreError(kind: string, name: string, error: unknown): Error {
  if (error instanceof Undecodable) {
    return new Undecodable(`the ${kind} \`${name}\` couldn't be decoded: ${error.message}`);
  }
  return error instanceof Error ? error : new Error(String(error));
}

export function newJobId(): string {
  return uuid7();
}

function storeInstance(instance: object, fields: readonly JobField[] | undefined, rows: ModelRows): unknown {
  if (fields === undefined) {
    const data: Record<string, unknown> = {};
    for (const key of Object.keys(instance)) {
      const value = (instance as Record<string, unknown>)[key];
      if (value === undefined) continue;
      data[key] = jsonValue(value);
    }
    return data;
  }
  const data: Record<string, unknown> = {};
  for (const field of fields) {
    const key = field.as ?? field.name;
    const value = (instance as Record<string, unknown>)[field.name];
    data[key] = storeField(field, value, rows);
  }
  return data;
}

function storeField(field: JobField, value: unknown, rows: ModelRows): unknown {
  if (!field.model) return jsonValue(value);
  if (field.many) {
    const list = Array.isArray(value) ? value : [];
    return list.map((item) => modelKey(field.model!, item, rows));
  }
  if (value == null) {
    if (field.optional) return null;
    throw new Undecodable(`field \`${field.name}\`: expected a ${field.model.name}`);
  }
  return modelKey(field.model, value, rows);
}

function modelKey(type: ModelClass, value: unknown, rows: ModelRows): string | number {
  if (!(value instanceof type)) {
    throw new Undecodable(`field expected a ${type.name}`);
  }
  const model = value as Model;
  rows.remember(model);
  const key = (model as unknown as Record<string, unknown>)[type.primaryKey];
  return typeof key === "number" || typeof key === "string" ? key : String(key);
}

function jsonValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "bigint") return Number(value);
  return value;
}

async function restoreInstance<T>(ctor: new (...args: never[]) => T, data: unknown, spec: JobSpec<T>): Promise<T> {
  try {
    if (spec.restore) return await spec.restore(data);
    if (spec.fields) return await restoreFields(ctor, data, spec.fields, true);
    return assign(ctor, objectData(data));
  } catch (error) {
    throw restoreError("job", spec.name ?? ctor.name, error);
  }
}

function assembleInstance<T>(
  ctor: new (...args: never[]) => T,
  data: unknown,
  fields: readonly JobField[] | undefined,
  rows: ModelRows,
): T {
  try {
    if (fields) return restoreFieldsSync(ctor, data, fields, rows);
    return assign(ctor, objectData(data));
  } catch (error) {
    throw restoreError("job", ctor.name, error);
  }
}

async function restoreFields<T>(
  ctor: new (...args: never[]) => T,
  data: unknown,
  fields: readonly JobField[],
  fromDatabase: boolean,
): Promise<T> {
  const object = objectData(data);
  const pending = fields.map((field) => readField(field, object));
  if (fromDatabase) await loadModels(pending);
  return assign(ctor, materialize(fields, pending, undefined));
}

function restoreFieldsSync<T>(
  ctor: new (...args: never[]) => T,
  data: unknown,
  fields: readonly JobField[],
  rows: ModelRows,
): T {
  const object = objectData(data);
  const pending = fields.map((field) => readField(field, object));
  return assign(ctor, materialize(fields, pending, rows));
}

interface PendingField {
  field: JobField;
  raw: unknown;
  keys: string[];
  loaded?: Map<string, Model>;
}

function readField(field: JobField, object: Record<string, unknown>): PendingField {
  const names = [field.as ?? field.name, ...(field.alias ?? [])];
  let raw: unknown;
  let found = false;
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(object, name)) {
      raw = object[name];
      found = true;
      break;
    }
  }
  if (!found) {
    if (field.default !== undefined) raw = typeof field.default === "function" ? (field.default as () => unknown)() : field.default;
    else if (field.many) raw = [];
    else if (field.optional) raw = null;
    else throw new Undecodable(`missing field \`${field.name}\``);
  }
  const keys: string[] = [];
  if (field.model) {
    if (field.many) {
      if (!Array.isArray(raw)) throw new Undecodable(`field \`${field.name}\`: expected a list of keys`);
      for (const key of raw) keys.push(String(key));
    } else if (raw != null) {
      keys.push(String(raw));
    }
  }
  return { field, raw, keys };
}

async function loadModels(pending: PendingField[]): Promise<void> {
  const groups = new Map<ModelClass, { keys: Set<string>; fields: PendingField[] }>();
  for (const field of pending) {
    if (!field.field.model || field.keys.length === 0) continue;
    const group = groups.get(field.field.model) ?? { keys: new Set<string>(), fields: [] };
    for (const key of field.keys) group.keys.add(key);
    group.fields.push(field);
    groups.set(field.field.model, group);
  }
  for (const [type, group] of groups) {
    const ids = [...group.keys].map((key) => numericKey(key));
    const rows = await type.query().whereIn(type.primaryKey, ids).get();
    const loaded = new Map<string, Model>();
    for (const row of rows) {
      loaded.set(String((row as unknown as Record<string, unknown>)[type.primaryKey]), row);
    }
    for (const field of group.fields) field.loaded = loaded;
  }
}

function materialize(fields: readonly JobField[], pending: PendingField[], rows: ModelRows | undefined): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]!;
    const item = pending[index]!;
    if (!field.model) {
      data[field.name] = item.raw;
      continue;
    }
    if (field.many) {
      const models = [];
      for (const key of item.keys) {
        const model = takeModel(field, key, item, rows);
        if (model) models.push(model);
      }
      data[field.name] = models;
      continue;
    }
    if (item.raw == null) {
      data[field.name] = null;
      continue;
    }
    const key = item.keys[0]!;
    const model = takeModel(field, key, item, rows);
    if (model === undefined) throw new MissingModels(field.model.name, [key]);
    data[field.name] = model;
  }
  return data;
}

function takeModel(field: JobField, key: string, item: PendingField, rows: ModelRows | undefined): Model | undefined {
  if (rows) {
    const snapshot = rows.get(field.model!, key);
    if (snapshot === undefined) return undefined;
    return field.model!.hydrate(snapshot);
  }
  return item.loaded?.get(key);
}

function objectData(data: unknown): Record<string, unknown> {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new Undecodable(`expected an object, found ${JSON.stringify(data)}`);
  }
  return data as Record<string, unknown>;
}

function assign<T>(ctor: new (...args: never[]) => T, data: Record<string, unknown>): T {
  const instance = Object.create(ctor.prototype) as T;
  Object.assign(instance as object, data);
  return instance;
}

function numericKey(key: string): number | string {
  return /^-?\d+$/.test(key) ? Number(key) : key;
}

/** `worker.rs:516` `backoff`: index is `attempt - 1`, and the last delay repeats. */
export function backoffMs(delays: readonly number[] | undefined, attempt: number): number {
  if (delays === undefined || delays.length === 0) return 0;
  const index = Math.max(0, attempt - 1);
  return delays[index] ?? delays[delays.length - 1]!;
}

export function middlewareOf(registration: Registration, instance: unknown) {
  return groupOf(registration.middleware(instance));
}
