/**
 * `cache/repository.rs`: a named store that reads and writes typed values. Values are JSON
 * (`repository.rs:688`). Keys get the cache prefix (`repository.rs:684`). A zero TTL removes the
 * key (`repository.rs:208`). `None` is stored like any other value, so `remember` doesn't run again
 * for a callback that returned it (`repository.rs:28-29`).
 *
 * // R6-events seam: laravel-rust-cache-0.1.4 dispatches no cache events (the crate has no `event`
 * // use). Hits, misses, writes, and flushes are `tracing` debug lines on `laravel::cache`
 * // (`repository.rs:34-37`, `repository.rs:810-847`). This port does not emit those lines; the
 * // events worker owns `src/events/`, and nothing here subscribes.
 */

import { Context } from "../foundation/context.ts";
import { CacheError } from "./error.ts";
import { decode, encode } from "./encode.ts";
import { Lock } from "./lock.ts";
import type { Store } from "./store.ts";

/** `cache/memo.rs`: values a memoized repository already read, including misses. */
export class CacheMemos {
  readonly #stores = new Map<number, Map<string, { value: string | undefined }>>();

  get(store: number, key: string): { value: string | undefined } | undefined {
    return this.#stores.get(store)?.get(key);
  }

  remember(store: number, key: string, value: string | undefined): void {
    let bucket = this.#stores.get(store);
    if (bucket === undefined) {
      bucket = new Map();
      this.#stores.set(store, bucket);
    }
    bucket.set(key, { value });
  }

  forget(store: number, keys: Iterable<string>): void {
    const bucket = this.#stores.get(store);
    if (bucket === undefined) return;
    for (const key of keys) bucket.delete(key);
  }

  clear(store: number): void {
    this.#stores.delete(store);
  }
}

function context(): Context {
  return Context.expect("laravel::cache");
}

/** `repository.rs::Repository`. */
export class Repository {
  readonly name: string;
  readonly prefix: string;
  readonly store: Store;
  /** Identity of the resolved store. Memos are keyed by it (`repository.rs:60`). */
  readonly id: number;
  readonly memoized: boolean;

  constructor(name: string, prefix: string, store: Store, id: number, memoized = false) {
    this.name = name;
    this.prefix = prefix;
    this.store = store;
    this.id = id;
    this.memoized = memoized;
  }

  /** `repository.rs:101`. Reads for the rest of this context come from {@link CacheMemos}. */
  memo(): Repository {
    return new Repository(this.name, this.prefix, this.store, this.id, true);
  }

  /** `repository.rs:117`. */
  async get<T>(key: string): Promise<T | undefined> {
    const value = await this.#read(key);
    if (value === undefined) return undefined;
    return this.#decode(key, value);
  }

  /** `repository.rs:135`. */
  async has(key: string): Promise<boolean> {
    return (await this.#read(key)) !== undefined;
  }

  /** `repository.rs:156`. */
  async many<T>(keys: readonly string[]): Promise<(T | undefined)[]> {
    const values = await this.#readMany(keys);
    return values.map((value, index) => (value === undefined ? undefined : this.#decode(keys[index]!, value)));
  }

  /** `repository.rs:180`. */
  async pull<T>(key: string): Promise<T | undefined> {
    const value = await this.get<T>(key);
    await this.forget(key);
    return value;
  }

  /** `repository.rs:205`. `ttlMs` of zero removes the key. */
  async put(key: string, value: unknown, ttlMs: number): Promise<void> {
    const current = context();
    if (!(ttlMs > 0)) {
      await this.forget(key);
      return;
    }
    const encoded = this.#encode(key, value);
    const prefixed = this.#key(key);
    await this.store.put(prefixed, encoded, ttlMs);
    current.local(CacheMemos).forget(this.id, [prefixed]);
  }

  /**
   * Store a value with no expiry. Rust has no `forever` method; a TTL that doesn't fit on the
   * clock never expires (`memory.rs:34-37`, `memory.rs:279`). The database column is `NOT NULL`,
   * so that driver stores `9999-12-31 23:59:59.999999` (`Timestamp::MAX`).
   */
  forever(key: string, value: unknown): Promise<void> {
    return this.put(key, value, Number.POSITIVE_INFINITY);
  }

  /** `repository.rs:243`. */
  async putMany(values: readonly (readonly [string, unknown])[], ttlMs: number): Promise<void> {
    const current = context();
    const encoded = values.map(([key, value]) => [key, this.#encode(key, value)] as const);
    if (!(ttlMs > 0)) {
      for (const [key] of encoded) await this.forget(key);
      return;
    }
    const prefixed = encoded.map(([key, value]) => [this.#key(key), value] as const);
    await this.store.putMany(prefixed, ttlMs);
    current.local(CacheMemos).forget(this.id, prefixed.map(([key]) => key));
  }

  /** `repository.rs:296`. Checking and storing are one operation. A zero TTL stores nothing. */
  async add(key: string, value: unknown, ttlMs: number): Promise<boolean> {
    const current = context();
    if (!(ttlMs > 0)) return false;
    const encoded = this.#encode(key, value);
    const prefixed = this.#key(key);
    const added = await this.store.add(prefixed, encoded, ttlMs);
    current.local(CacheMemos).forget(this.id, [prefixed]);
    return added;
  }

  /** `repository.rs:338`. A missing key stays missing. */
  async increment(key: string, by: number): Promise<number | undefined> {
    const current = context();
    const prefixed = this.#key(key);
    try {
      return await this.store.increment(prefixed, by);
    } finally {
      current.local(CacheMemos).forget(this.id, [prefixed]);
    }
  }

  /** `repository.rs:370`. With a zero TTL, only an existing value changes. */
  async incrementOrAdd(key: string, by: number, ttlMs: number): Promise<number> {
    const current = context();
    if (!(ttlMs > 0)) return (await this.increment(key, by)) ?? by;
    const prefixed = this.#key(key);
    try {
      return await this.store.incrementOrAdd(prefixed, by, ttlMs);
    } finally {
      current.local(CacheMemos).forget(this.id, [prefixed]);
    }
  }

  /**
   * `repository.rs:387`. `next` is stored as given, not encoded again: rate limiting passes the
   * integer's decimal digits (`rate_limit.rs:340-344`).
   */
  async compareAndSwap(key: string, current: string | undefined, next: string, ttlMs: number): Promise<boolean> {
    const scope = context();
    const prefixed = this.#key(key);
    try {
      return await this.store.compareAndSwap(prefixed, current, next, ttlMs);
    } finally {
      scope.local(CacheMemos).forget(this.id, [prefixed]);
    }
  }

  /** `repository.rs:414`. */
  async decrement(key: string, by: number): Promise<number | undefined> {
    if (!Number.isSafeInteger(by) || !Number.isSafeInteger(-by)) {
      throw new CacheError(`decrementing \`${key}\` by ${by} overflows`);
    }
    return this.increment(key, -by);
  }

  /** `repository.rs:431`. */
  async forget(key: string): Promise<boolean> {
    const current = context();
    const prefixed = this.#key(key);
    const removed = await this.store.forget(prefixed);
    current.local(CacheMemos).forget(this.id, [prefixed]);
    return removed;
  }

  /** `repository.rs:470`. A zero TTL removes the key. */
  async touch(key: string, ttlMs: number): Promise<boolean> {
    const current = context();
    if (!(ttlMs > 0)) return this.forget(key);
    const prefixed = this.#key(key);
    const touched = await this.store.touch(prefixed, ttlMs);
    current.local(CacheMemos).forget(this.id, [prefixed]);
    return touched;
  }

  /** `repository.rs:510`. A value that isn't JSON is a miss, and the callback replaces it. */
  async remember<T>(key: string, ttlMs: number, callback: () => Promise<T> | T): Promise<T> {
    const found = await this.#read(key);
    if (found !== undefined) {
      try {
        return JSON.parse(found) as T;
      } catch {
        // repository.rs:488 — a value that can't be read as T counts as a miss.
      }
    }
    const value = await callback();
    await this.put(key, value, ttlMs);
    return value;
  }

  /**
   * `repository.rs:568`. Fresh values are returned. Stale values are returned while a background
   * task refreshes them under a lock. Once `staleMs` has passed the value is gone and the callback
   * runs before this returns.
   */
  async flexible<T>(key: string, freshMs: number, staleMs: number, callback: () => Promise<T> | T): Promise<T> {
    const createdKey = flexibleCreatedKey(key);
    const [value, created] = await this.#readMany([key, createdKey]);
    if (value !== undefined && created !== undefined && canParse(value)) {
      const decoded = JSON.parse(value) as T;
      let createdAt: unknown;
      try {
        createdAt = JSON.parse(created);
      } catch (error) {
        throw new CacheError(
          `the cached value of \`${createdKey}\` in cache store \`${this.name}\` can't be read`,
          { cause: error },
        );
      }
      if (typeof createdAt !== "number") {
        throw new CacheError(`the cached value of \`${createdKey}\` in cache store \`${this.name}\` can't be read`);
      }
      if (Date.now() < createdAt + freshMs) return decoded;
      // A failed refresh is reported in Rust and not returned (`repository.rs:556`). Don't reject
      // the caller's promise for work that already returned the stale value.
      void this.#refreshFlexible(key, createdAt, staleMs, callback).catch(() => undefined);
      return decoded;
    }
    const computed = await callback();
    await this.#putFlexible(key, this.#encode(key, computed), staleMs);
    return computed;
  }

  /** `repository.rs:611`. */
  prune(): Promise<boolean> {
    context();
    return this.store.prune();
  }

  /** `repository.rs:625`. Does not release locks. */
  async flush(): Promise<void> {
    const current = context();
    await this.store.flush();
    current.local(CacheMemos).clear(this.id);
  }

  /** `repository.rs:660`. Creating the lock does no I/O. */
  lock(name: string, ttlMs: number): Lock {
    return new Lock(this.store, name, this.#key(name), ttlMs);
  }

  /** `repository.rs:674`. The restored lock's TTL is zero, so `acquire` fails until `refreshFor`. */
  restoreLock(name: string, owner: string): Lock {
    return new Lock(this.store, name, this.#key(name), 0, owner);
  }

  /** The stored JSON text, still encoded (`repository.rs:720`). Rate limiting parses it as digits. */
  readEncoded(key: string): Promise<string | undefined> {
    return this.#read(key);
  }

  #key(key: string): string {
    return `${this.prefix}${key}`;
  }

  #encode(key: string, value: unknown): string {
    try {
      return encode(value);
    } catch (error) {
      throw new CacheError(
        `the value for \`${key}\` in cache store \`${this.name}\` can't be cached`,
        { cause: error },
      );
    }
  }

  #decode<T>(key: string, value: string): T {
    try {
      return decode<T>(value);
    } catch (error) {
      throw new CacheError(
        `the cached value of \`${key}\` in cache store \`${this.name}\` can't be read`,
        { cause: error },
      );
    }
  }

  async #read(key: string): Promise<string | undefined> {
    const current = context();
    const prefixed = this.#key(key);
    const memos = this.memoized ? current.local(CacheMemos) : undefined;
    const remembered = memos?.get(this.id, prefixed);
    if (remembered !== undefined) return remembered.value;
    const value = await this.store.get(prefixed);
    memos?.remember(this.id, prefixed, value);
    return value;
  }

  async #readMany(keys: readonly string[]): Promise<(string | undefined)[]> {
    const current = context();
    const prefixed = keys.map((key) => this.#key(key));
    const memos = this.memoized ? current.local(CacheMemos) : undefined;
    const values: ({ value: string | undefined } | undefined)[] = prefixed.map((key) => memos?.get(this.id, key));
    const missing: number[] = [];
    for (let index = 0; index < keys.length; index++) if (values[index] === undefined) missing.push(index);
    if (missing.length > 0) {
      const read = await this.store.many(missing.map((index) => prefixed[index]!));
      for (let i = 0; i < missing.length; i++) {
        const index = missing[i]!;
        const value = read[i];
        memos?.remember(this.id, prefixed[index]!, value);
        values[index] = { value };
      }
    }
    return values.map((value) => value?.value);
  }

  async #putFlexible(key: string, value: string, staleMs: number): Promise<void> {
    const current = context();
    const createdKey = this.#key(flexibleCreatedKey(key));
    if (!(staleMs > 0)) {
      await this.store.forget(createdKey);
      current.local(CacheMemos).forget(this.id, [createdKey]);
      await this.forget(key);
      return;
    }
    const valueKey = this.#key(key);
    await this.store.putMany(
      [
        [valueKey, value],
        [createdKey, String(Date.now())],
      ],
      staleMs,
    );
    current.local(CacheMemos).forget(this.id, [valueKey, createdKey]);
  }

  async #refreshFlexible<T>(key: string, created: number, staleMs: number, callback: () => Promise<T> | T): Promise<void> {
    const lock = this.lock(`laravel:flexible:lock:${key}`, Math.max(staleMs, 1000));
    await lock.get(async () => {
      const current = await this.store.get(this.#key(flexibleCreatedKey(key)));
      if (current === undefined || Number(current) !== created) return;
      const value = this.#encode(key, await callback());
      await this.#putFlexible(key, value, staleMs);
    });
  }
}

function flexibleCreatedKey(key: string): string {
  return `laravel:flexible:created:${key}`;
}

function canParse(value: string): boolean {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}
