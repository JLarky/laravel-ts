/**
 * `cache/failover.rs`: each operation uses the first store that doesn't fail. A store that failed
 * is skipped for 10 seconds (`failover.rs:10`). The last store is never skipped. An
 * {@link UnusableValueError} does not fail over (`failover.rs:59`). Locks always use the first
 * store (`failover.rs:86-88`).
 */

import { UnusableValueError } from "./error.ts";
import { Store } from "./store.ts";

const COOLDOWN_MS = 10_000;

interface Member {
  readonly name: string;
  readonly store: Store;
  /** When an operation may try the store again, after it failed. */
  retryAt: number | undefined;
}

/** `failover.rs::FailoverStore`. */
export class FailoverStore extends Store {
  readonly name: string;
  readonly #members: readonly Member[];

  constructor(name: string, stores: readonly (readonly [string, Store])[]) {
    super();
    this.name = name;
    this.#members = stores.map(([member, store]) => ({ name: member, store, retryAt: undefined }));
  }

  override get(key: string): Promise<string | undefined> {
    return this.#attempt((store) => store.get(key));
  }
  override put(key: string, value: string, ttlMs: number): Promise<void> {
    return this.#attempt((store) => store.put(key, value, ttlMs));
  }
  override add(key: string, value: string, ttlMs: number): Promise<boolean> {
    return this.#attempt((store) => store.add(key, value, ttlMs));
  }
  override increment(key: string, by: number): Promise<number | undefined> {
    return this.#attempt((store) => store.increment(key, by));
  }
  override forget(key: string): Promise<boolean> {
    return this.#attempt((store) => store.forget(key));
  }
  override flush(): Promise<void> {
    return this.#attempt((store) => store.flush());
  }
  override incrementOrAdd(key: string, by: number, ttlMs: number): Promise<number> {
    return this.#attempt((store) => store.incrementOrAdd(key, by, ttlMs));
  }
  override compareAndSwap(key: string, current: string | undefined, next: string, ttlMs: number): Promise<boolean> {
    return this.#attempt((store) => store.compareAndSwap(key, current, next, ttlMs));
  }
  override touch(key: string, ttlMs: number): Promise<boolean> {
    return this.#attempt((store) => store.touch(key, ttlMs));
  }
  override many(keys: readonly string[]): Promise<(string | undefined)[]> {
    return this.#attempt((store) => store.many(keys));
  }
  override putMany(values: readonly (readonly [string, string])[], ttlMs: number): Promise<void> {
    return this.#attempt((store) => store.putMany(values, ttlMs));
  }
  override prune(): Promise<boolean> {
    return this.#attempt((store) => store.prune());
  }
  override acquireLock(name: string, owner: string, ttlMs: number): Promise<boolean> {
    return this.#lock().acquireLock(name, owner, ttlMs);
  }
  override releaseLock(name: string, owner: string): Promise<boolean> {
    return this.#lock().releaseLock(name, owner);
  }
  override forceReleaseLock(name: string): Promise<void> {
    return this.#lock().forceReleaseLock(name);
  }
  override refreshLock(name: string, owner: string, ttlMs: number): Promise<boolean> {
    return this.#lock().refreshLock(name, owner, ttlMs);
  }
  override lockOwner(name: string): Promise<string | undefined> {
    return this.#lock().lockOwner(name);
  }

  async #attempt<T>(operation: (store: Store) => Promise<T>): Promise<T> {
    let last: unknown;
    const lastIndex = this.#members.length - 1;
    for (let index = 0; index < this.#members.length; index++) {
      const member = this.#members[index]!;
      if (index < lastIndex && this.#shouldSkip(member)) continue;
      try {
        const value = await operation(member.store);
        member.retryAt = undefined;
        return value;
      } catch (error) {
        if (error instanceof UnusableValueError) {
          member.retryAt = undefined;
          throw error;
        }
        if (member.retryAt === undefined) member.retryAt = Date.now() + COOLDOWN_MS;
        last = error;
      }
    }
    throw last;
  }

  /** `failover.rs:96`. Once the cooldown passes, the next ask tries the store and the others wait again. */
  #shouldSkip(member: Member): boolean {
    const now = Date.now();
    if (member.retryAt === undefined) return false;
    if (now < member.retryAt) return true;
    member.retryAt = now + COOLDOWN_MS;
    return false;
  }

  #lock(): Store {
    const first = this.#members[0];
    if (first === undefined) throw new Error(`cache store \`${this.name}\` has no stores to lock`);
    return first.store;
  }
}
