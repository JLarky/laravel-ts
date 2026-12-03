/**
 * `cache/store.rs`: a backend that keeps encoded values by key. Keys arrive with the cache prefix
 * already applied. Values are the repository's JSON text. An integer is decimal digits. Every TTL
 * is milliseconds and, at the repository, never zero (`store.rs:56-58`).
 *
 * Locks are optional. The five lock methods fail by default (`store.rs:232-276`).
 */

import { CacheError } from "./error.ts";
import { addToInteger } from "./encode.ts";

export abstract class Store {
  /** Overridden by a store whose every operation fails, such as Redis without its feature. */
  protected guard(): void {}

  get(key: string): Promise<string | undefined> {
    return this.missing(key);
  }
  put(key: string, value: string, ttlMs: number): Promise<void> {
    return this.missing(key, value, ttlMs);
  }
  add(key: string, value: string, ttlMs: number): Promise<boolean> {
    return this.missing(key, value, ttlMs);
  }
  increment(key: string, by: number): Promise<number | undefined> {
    return this.missing(key, by);
  }
  forget(key: string): Promise<boolean> {
    return this.missing(key);
  }
  flush(): Promise<void> {
    return this.missing();
  }

  /** `store.rs:120` `increment_or_add`: try increment, then add, three times. */
  async incrementOrAdd(key: string, by: number, ttlMs: number): Promise<number> {
    this.guard();
    for (let attempt = 0; attempt < 3; attempt++) {
      const value = await this.increment(key, by);
      if (value !== undefined) return value;
      if (await this.add(key, String(by), ttlMs)) return by;
    }
    throw new CacheError(`the cached value of \`${key}\` kept changing while it was incremented`);
  }

  /** `store.rs:148`. Fails unless a store overrides it. Rate limiting needs it. */
  compareAndSwap(key: string, _current: string | undefined, _next: string, _ttlMs: number): Promise<boolean> {
    this.guard();
    return Promise.reject(new CacheError(`the cache store can't compare and swap \`${key}\`, which rate limiting needs`));
  }

  /** `store.rs:173`: read the value and store it again. */
  async touch(key: string, ttlMs: number): Promise<boolean> {
    this.guard();
    const value = await this.get(key);
    if (value === undefined) return false;
    await this.put(key, value, ttlMs);
    return true;
  }

  /** `store.rs:189`. */
  async many(keys: readonly string[]): Promise<(string | undefined)[]> {
    this.guard();
    const values: (string | undefined)[] = [];
    for (const key of keys) values.push(await this.get(key));
    return values;
  }

  /** `store.rs:205`. */
  async putMany(values: readonly (readonly [string, string])[], ttlMs: number): Promise<void> {
    this.guard();
    for (const [key, value] of values) await this.put(key, value, ttlMs);
  }

  /** `store.rs:222`. `false` for stores that expire values themselves. */
  prune(): Promise<boolean> {
    this.guard();
    return Promise.resolve(false);
  }

  acquireLock(name: string, owner: string, ttlMs: number): Promise<boolean> {
    this.guard();
    return unsupported(name, owner, ttlMs);
  }
  releaseLock(name: string, owner: string): Promise<boolean> {
    this.guard();
    return unsupported(name, owner);
  }
  forceReleaseLock(name: string): Promise<void> {
    this.guard();
    return unsupported(name);
  }
  refreshLock(name: string, owner: string, ttlMs: number): Promise<boolean> {
    this.guard();
    return unsupported(name, owner, ttlMs);
  }
  lockOwner(name: string): Promise<string | undefined> {
    this.guard();
    return unsupported(name);
  }

  private missing(..._args: unknown[]): Promise<never> {
    this.guard();
    return Promise.reject(new CacheError("this cache store is missing a method"));
  }
}

function unsupported(..._args: unknown[]): Promise<never> {
  return Promise.reject(new CacheError("this cache store doesn't support locks"));
}

/**
 * `store.rs:349` `DiscardStore`: keeps nothing, so every read misses. Its locks exclude nothing.
 */
export class DiscardStore extends Store {
  override get(_key: string): Promise<string | undefined> {
    this.guard();
    return Promise.resolve(undefined);
  }
  override put(_key: string, _value: string, _ttlMs: number): Promise<void> {
    this.guard();
    return Promise.resolve();
  }
  override add(_key: string, _value: string, _ttlMs: number): Promise<boolean> {
    this.guard();
    return Promise.resolve(false);
  }
  override increment(_key: string, _by: number): Promise<number | undefined> {
    this.guard();
    return Promise.resolve(undefined);
  }
  override forget(_key: string): Promise<boolean> {
    this.guard();
    return Promise.resolve(false);
  }
  override flush(): Promise<void> {
    this.guard();
    return Promise.resolve();
  }
  override incrementOrAdd(_key: string, by: number, _ttlMs: number): Promise<number> {
    this.guard();
    return Promise.resolve(by);
  }
  override compareAndSwap(_key: string, current: string | undefined, _next: string, _ttlMs: number): Promise<boolean> {
    this.guard();
    return Promise.resolve(current === undefined);
  }
  override acquireLock(_name: string, _owner: string, _ttlMs: number): Promise<boolean> {
    this.guard();
    return Promise.resolve(true);
  }
  override releaseLock(_name: string, _owner: string): Promise<boolean> {
    this.guard();
    return Promise.resolve(true);
  }
  override forceReleaseLock(_name: string): Promise<void> {
    this.guard();
    return Promise.resolve();
  }
  override refreshLock(_name: string, _owner: string, _ttlMs: number): Promise<boolean> {
    this.guard();
    return Promise.resolve(true);
  }
  override lockOwner(_name: string): Promise<string | undefined> {
    this.guard();
    return Promise.resolve(undefined);
  }
}

/**
 * Every operation fails with `message`. This is the Redis store without the `redis` feature
 * (`cache.rs:252-254`, `cache.rs:278-284`) and any other backend this port does not open.
 */
export class UnavailableStore extends Store {
  readonly #message: string;

  constructor(message: string) {
    super();
    this.#message = message;
  }

  protected override guard(): void {
    throw new CacheError(this.#message);
  }
}

export { addToInteger };
