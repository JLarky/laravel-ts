/**
 * `cache/memory.rs`: values kept in this process. Clones would share the map; one instance is the
 * store. Expired values are removed when read, and every expired value is swept after a batch of
 * writes (`memory.rs:54-62`). Locks are kept apart from values, so flushing leaves them alone.
 */

import { addToInteger } from "./encode.ts";
import { Store } from "./store.ts";

interface Entry {
  value: string;
  /** Epoch milliseconds, or `null` when the TTL doesn't fit on the clock (`memory.rs:35`). */
  expiresAt: number | null;
}

function entry(value: string, ttlMs: number, now: number): Entry {
  if (!Number.isFinite(ttlMs)) return { value, expiresAt: null };
  const expiresAt = now + ttlMs;
  if (!Number.isFinite(expiresAt)) return { value, expiresAt: null };
  return { value, expiresAt };
}

function live(item: Entry, now: number): boolean {
  return item.expiresAt === null || item.expiresAt > now;
}

class Entries {
  readonly values = new Map<string, Entry>();
  readonly locks = new Map<string, Entry>();
  writesSinceSweep = 0;

  live(key: string, now: number): Entry | undefined {
    const found = this.values.get(key);
    if (found !== undefined && !live(found, now)) this.values.delete(key);
    return this.values.get(key);
  }

  insert(key: string, value: string, ttlMs: number, now: number): void {
    this.values.set(key, entry(value, ttlMs, now));
    this.writesSinceSweep += 1;
    const threshold = Math.max(this.values.size + this.locks.size, 64);
    if (this.writesSinceSweep >= threshold) {
      this.sweep(now);
      this.writesSinceSweep = 0;
    }
  }

  heldLock(name: string, now: number): Entry | undefined {
    const found = this.locks.get(name);
    if (found !== undefined && !live(found, now)) this.locks.delete(name);
    return this.locks.get(name);
  }

  sweep(now: number): void {
    for (const [key, item] of this.values) if (!live(item, now)) this.values.delete(key);
    for (const [key, item] of this.locks) if (!live(item, now)) this.locks.delete(key);
  }
}

/** `memory.rs::MemoryStore`, the `memory` driver. */
export class MemoryStore extends Store {
  /** Visible to the sweep test, as the Rust test reads `entries().values` (`memory.rs:274`). */
  readonly entries = new Entries();

  override async get(key: string): Promise<string | undefined> {
    this.guard();
    return this.entries.live(key, Date.now())?.value;
  }

  override async put(key: string, value: string, ttlMs: number): Promise<void> {
    this.guard();
    this.entries.insert(key, value, ttlMs, Date.now());
  }

  override async add(key: string, value: string, ttlMs: number): Promise<boolean> {
    this.guard();
    const now = Date.now();
    if (this.entries.live(key, now) !== undefined) return false;
    this.entries.insert(key, value, ttlMs, now);
    return true;
  }

  override async increment(key: string, by: number): Promise<number | undefined> {
    this.guard();
    const found = this.entries.live(key, Date.now());
    if (found === undefined) return undefined;
    const value = addToInteger(key, found.value, by);
    found.value = String(value);
    return value;
  }

  override async forget(key: string): Promise<boolean> {
    this.guard();
    const now = Date.now();
    const removed = this.entries.values.get(key);
    this.entries.values.delete(key);
    return removed !== undefined && live(removed, now);
  }

  override async flush(): Promise<void> {
    this.guard();
    this.entries.values.clear();
  }

  override async incrementOrAdd(key: string, by: number, ttlMs: number): Promise<number> {
    this.guard();
    const now = Date.now();
    const found = this.entries.live(key, now);
    if (found !== undefined) {
      const value = addToInteger(key, found.value, by);
      found.value = String(value);
      return value;
    }
    this.entries.insert(key, String(by), ttlMs, now);
    return by;
  }

  override async compareAndSwap(key: string, current: string | undefined, next: string, ttlMs: number): Promise<boolean> {
    this.guard();
    const now = Date.now();
    if (this.entries.live(key, now)?.value !== current) return false;
    this.entries.insert(key, next, ttlMs, now);
    return true;
  }

  override async touch(key: string, ttlMs: number): Promise<boolean> {
    this.guard();
    const now = Date.now();
    const found = this.entries.live(key, now);
    if (found === undefined) return false;
    const updated = entry(found.value, ttlMs, now);
    found.expiresAt = updated.expiresAt;
    return true;
  }

  override async many(keys: readonly string[]): Promise<(string | undefined)[]> {
    this.guard();
    const now = Date.now();
    return keys.map((key) => this.entries.live(key, now)?.value);
  }

  override async putMany(values: readonly (readonly [string, string])[], ttlMs: number): Promise<void> {
    this.guard();
    const now = Date.now();
    for (const [key, value] of values) this.entries.insert(key, value, ttlMs, now);
  }

  override async prune(): Promise<boolean> {
    this.guard();
    this.entries.sweep(Date.now());
    return true;
  }

  override async acquireLock(name: string, owner: string, ttlMs: number): Promise<boolean> {
    this.guard();
    const now = Date.now();
    if (this.entries.heldLock(name, now) !== undefined) return false;
    this.entries.locks.set(name, entry(owner, ttlMs, now));
    return true;
  }

  override async releaseLock(name: string, owner: string): Promise<boolean> {
    this.guard();
    const now = Date.now();
    const held = this.entries.heldLock(name, now);
    if (held === undefined || held.value !== owner) return false;
    this.entries.locks.delete(name);
    return true;
  }

  override async forceReleaseLock(name: string): Promise<void> {
    this.guard();
    this.entries.locks.delete(name);
  }

  override async refreshLock(name: string, owner: string, ttlMs: number): Promise<boolean> {
    this.guard();
    const now = Date.now();
    const held = this.entries.heldLock(name, now);
    if (held === undefined || held.value !== owner) return false;
    const updated = entry(owner, ttlMs, now);
    held.value = updated.value;
    held.expiresAt = updated.expiresAt;
    return true;
  }

  override async lockOwner(name: string): Promise<string | undefined> {
    this.guard();
    return this.entries.heldLock(name, Date.now())?.value;
  }
}
