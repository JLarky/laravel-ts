/**
 * `@laravel-ts/framework/cache` — the cache repository, stores, locks, and rate limiting.
 *
 * Port of `laravel-rust-cache-0.1.4` (`src/cache.rs`, `src/cache/*`, `src/rate_limit.rs`) and the
 * database driver in `laravel-rust-0.1.4/src/cache/database.rs`. TTLs are milliseconds. There are
 * no cache tags in the Rust crate. Redis is skipped; see `manager.ts`.
 */

import { cacheManager } from "./manager.ts";
import type { Repository } from "./repository.ts";
import { Lock } from "./lock.ts";

export { CacheError, UnusableValueError } from "./error.ts";
export { encode, decode, addToInteger, roundExpirationNs, expirationDatetime, MAX_NS } from "./encode.ts";
export { Store, DiscardStore, UnavailableStore } from "./store.ts";
export { MemoryStore } from "./memory.ts";
export { Repository, CacheMemos } from "./repository.ts";
export { Lock, LockTimeout, ownerToken } from "./lock.ts";
export { cacheFromEnv, slug, databaseStore, databaseStoreFromEnv, driverOf } from "./config.ts";
export type { CacheConfig, StoreConfig, DatabaseStoreConfig, RedisStoreConfig, Env } from "./config.ts";
export { FailoverStore } from "./failover.ts";
export { DatabaseStore, cacheTables, isIdentifierPath } from "./database.ts";
export { CacheManager, Drivers, StoreDefinition, registerCache, cacheManager } from "./manager.ts";
export type { StoreFactory } from "./manager.ts";
export { Limit, Rate, TooManyAttempts, attempt, check, hit, clear, cacheKey } from "./rate-limit.ts";
export type { AttemptResult, Quota } from "./rate-limit.ts";

/** `cache.rs:319` `store`. */
export function store(name: string): Repository {
  return cacheManager().store(name);
}

/** `cache.rs:334` `memo`. */
export function memo(): Repository {
  return cacheManager().defaultStore().memo();
}

/** `cache.rs:347` `get`. */
export function get<T>(key: string): Promise<T | undefined> {
  return cacheManager().defaultStore().get<T>(key);
}

/** `cache.rs:360` `has`. */
export function has(key: string): Promise<boolean> {
  return cacheManager().defaultStore().has(key);
}

/** `cache.rs:373` `many`. */
export function many<T>(keys: readonly string[]): Promise<(T | undefined)[]> {
  return cacheManager().defaultStore().many<T>(keys);
}

/** `cache.rs:386` `pull`. */
export function pull<T>(key: string): Promise<T | undefined> {
  return cacheManager().defaultStore().pull<T>(key);
}

/** `cache.rs:399` `put`. */
export function put(key: string, value: unknown, ttlMs: number): Promise<void> {
  return cacheManager().defaultStore().put(key, value, ttlMs);
}

/** No expiry. See {@link Repository.forever}. */
export function forever(key: string, value: unknown): Promise<void> {
  return cacheManager().defaultStore().forever(key, value);
}

/** `cache.rs:412` `put_many`. */
export function putMany(values: readonly (readonly [string, unknown])[], ttlMs: number): Promise<void> {
  return cacheManager().defaultStore().putMany(values, ttlMs);
}

/** `cache.rs:428` `add`. */
export function add(key: string, value: unknown, ttlMs: number): Promise<boolean> {
  return cacheManager().defaultStore().add(key, value, ttlMs);
}

/** `cache.rs:441` `increment`. */
export function increment(key: string, by: number): Promise<number | undefined> {
  return cacheManager().defaultStore().increment(key, by);
}

/** `cache.rs:455` `increment_or_add`. */
export function incrementOrAdd(key: string, by: number, ttlMs: number): Promise<number> {
  return cacheManager().defaultStore().incrementOrAdd(key, by, ttlMs);
}

/** `cache.rs:468` `decrement`. */
export function decrement(key: string, by: number): Promise<number | undefined> {
  return cacheManager().defaultStore().decrement(key, by);
}

/** `cache.rs:481` `forget`. */
export function forget(key: string): Promise<boolean> {
  return cacheManager().defaultStore().forget(key);
}

/** `cache.rs:494` `touch`. */
export function touch(key: string, ttlMs: number): Promise<boolean> {
  return cacheManager().defaultStore().touch(key, ttlMs);
}

/** `cache.rs:508` `remember`. */
export function remember<T>(key: string, ttlMs: number, callback: () => Promise<T> | T): Promise<T> {
  return cacheManager().defaultStore().remember(key, ttlMs, callback);
}

/** `cache.rs:528` `flexible`. */
export function flexible<T>(
  key: string,
  freshMs: number,
  staleMs: number,
  callback: () => Promise<T> | T,
): Promise<T> {
  return cacheManager().defaultStore().flexible(key, freshMs, staleMs, callback);
}

/** `cache.rs:552` `lock`. */
export function lock(name: string, ttlMs: number): Lock {
  return cacheManager().defaultStore().lock(name, ttlMs);
}

/** `cache.rs:566` `restore_lock`. */
export function restoreLock(name: string, owner: string): Lock {
  return cacheManager().defaultStore().restoreLock(name, owner);
}

/** `cache.rs:579` `flush`. */
export function flush(): Promise<void> {
  return cacheManager().defaultStore().flush();
}
