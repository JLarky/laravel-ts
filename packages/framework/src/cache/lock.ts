/**
 * `cache/lock.rs`: a named lock in a store. Creating it does no I/O. Only one owner holds it,
 * until `release` or until its TTL passes. Dropping a lock does not release it (there is no
 * destructor); `get` releases in a `finally`, which is the request-timeout path `lock.rs:113-149`.
 */

import { CacheError } from "./error.ts";
import type { Store } from "./store.ts";

const ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** `lock.rs:490` `owner_token`, via `str::random(32)` (`random.rs:33-36` skips bytes ≥ 248). */
export function ownerToken(): string {
  let out = "";
  while (out.length < 32) {
    const bytes = new Uint8Array(64);
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte >= 248) continue;
      out += ALPHABET[byte % 62];
      if (out.length === 32) return out;
    }
  }
  return out;
}

/** `lock.rs:461` `LockTimeout`. The message is the type's `Display`. */
export class LockTimeout extends CacheError {
  readonly lockName: string;
  readonly waitMs: number;

  constructor(lockName: string, waitMs: number) {
    super("This resource is busy. Please try again.");
    this.name = "LockTimeout";
    this.lockName = lockName;
    this.waitMs = waitMs;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** `lock.rs::Lock`. */
export class Lock {
  readonly store: Store;
  readonly name: string;
  /** The key, with the cache prefix already applied (`lock.rs:51`). */
  readonly key: string;
  readonly owner: string;
  readonly ttlMs: number;
  /** `lock.rs:71`: 250 milliseconds between `block` attempts. */
  betweenMs = 250;

  constructor(store: Store, name: string, key: string, ttlMs: number, owner?: string) {
    this.store = store;
    this.name = name;
    this.key = key;
    this.owner = owner ?? ownerToken();
    this.ttlMs = ttlMs;
  }

  betweenAttempts(waitMs: number): this {
    this.betweenMs = waitMs;
    return this;
  }

  /** `lock.rs:107`. A lock this owner already holds is not taken again. */
  async acquire(): Promise<boolean> {
    return this.store.acquireLock(this.key, this.owner, this.positive(this.ttlMs));
  }

  /**
   * `lock.rs:139`: take the lock, run `callback`, and release it. `undefined` when someone else
   * holds it and the callback did not run.
   */
  async get<T>(callback: () => Promise<T> | T): Promise<T | undefined> {
    if (!(await this.acquire())) return undefined;
    try {
      return await callback();
    } finally {
      await this.release();
    }
  }

  /** `lock.rs:178`: wait up to `waitMs`, then hold the lock or throw `LockTimeout`. */
  block(waitMs: number): Block {
    return new Block(this, waitMs);
  }

  /** `lock.rs:194`. */
  release(): Promise<boolean> {
    return this.store.releaseLock(this.key, this.owner);
  }

  /** `lock.rs:207`. */
  forceRelease(): Promise<void> {
    return this.store.forceReleaseLock(this.key);
  }

  /** `lock.rs:222`. */
  refresh(): Promise<boolean> {
    return this.refreshFor(this.ttlMs);
  }

  /** `lock.rs:236`. */
  async refreshFor(ttlMs: number): Promise<boolean> {
    return this.store.refreshLock(this.key, this.owner, this.positive(ttlMs));
  }

  /** `lock.rs:251`. */
  async isLocked(): Promise<boolean> {
    return (await this.store.lockOwner(this.key)) !== undefined;
  }

  /** `lock.rs:264`. */
  async isOwned(): Promise<boolean> {
    return (await this.store.lockOwner(this.key)) === this.owner;
  }

  private positive(ttlMs: number): number {
    if (!(ttlMs > 0)) {
      throw new CacheError(`the cache lock \`${this.name}\` needs a duration longer than zero`);
    }
    return ttlMs;
  }
}

/** `lock.rs::Block`: the wait `Lock.block` returns. */
export class Block {
  readonly lock: Lock;
  readonly waitMs: number;

  constructor(lock: Lock, waitMs: number) {
    this.lock = lock;
    this.waitMs = waitMs;
  }

  /** Await to take the lock, or throw `LockTimeout`. */
  async acquire(): Promise<void> {
    const deadline = Date.now() + this.waitMs;
    for (;;) {
      if (await this.lock.acquire()) return;
      const left = deadline - Date.now();
      if (left <= 0) throw new LockTimeout(this.lock.name, this.waitMs);
      await sleep(Math.min(this.lock.betweenMs, left));
    }
  }

  /** `Block::get`: wait, run the callback, and release. */
  async get<T>(callback: () => Promise<T> | T): Promise<T> {
    await this.acquire();
    try {
      return await callback();
    } finally {
      await this.lock.release();
    }
  }
}
