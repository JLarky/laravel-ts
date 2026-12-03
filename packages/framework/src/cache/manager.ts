/**
 * `cache.rs::CacheManager` and `cache/drivers.rs`: named stores, created on first use. A custom
 * driver's factory runs on the first operation (`drivers.rs:71`, `cache/lazy.rs`).
 *
 * Redis (`cache/redis.rs`) is not ported. It talks to `laravel_redis::RedisManager` (the `redis`
 * crate on tokio, with TLS and cluster). No Redis service is part of this repo's test compose, and
 * there is no one pure-TS client that speaks the same protocol on Node, Bun, and Deno. A configured
 * `redis` store fails every operation the way the crate does without the `redis` feature
 * (`cache.rs:252-254`), so a failover store moves on.
 */

import type { Database } from "../db/connection.ts";
import { DatabaseManager } from "../db/manager.ts";
import { Context } from "../foundation/context.ts";
import { Services } from "../foundation/container.ts";
import {
  cacheFromEnv,
  driverOf,
  type CacheConfig,
  type DatabaseStoreConfig,
  type Env,
  type StoreConfig,
} from "./config.ts";
import { DatabaseStore } from "./database.ts";
import { CacheError } from "./error.ts";
import { FailoverStore } from "./failover.ts";
import { MemoryStore } from "./memory.ts";
import { Repository } from "./repository.ts";
import { DiscardStore, Store, UnavailableStore } from "./store.ts";

/** `drivers.rs::StoreDefinition`. */
export class StoreDefinition {
  readonly name: string;
  readonly config: StoreConfig;

  constructor(name: string, config: StoreConfig) {
    this.name = name;
    this.config = config;
  }
}

export type StoreFactory = (services: Services, definition: StoreDefinition) => Store | Promise<Store>;

/** `drivers.rs::Drivers`. Names are matched without regard to case. */
export class Drivers {
  readonly #factories = new Map<string, StoreFactory>();

  extend(name: string, factory: StoreFactory): this {
    this.#factories.set(name.toLowerCase(), factory);
    return this;
  }

  get(name: string): StoreFactory | undefined {
    return this.#factories.get(name.toLowerCase());
  }
}

let nextId = 1;

type Slot = { tag: "defined"; config: StoreConfig } | { tag: "created"; id: number; store: Store };

/** `cache.rs::CacheManager`. */
export class CacheManager {
  /** `config.cache.default`. */
  readonly defaultName: string;
  readonly prefix: string;
  readonly #stores = new Map<string, Slot>();
  readonly #drivers: Drivers;
  readonly #services: Services;
  readonly #creating = new Set<string>();

  constructor(config: CacheConfig, services: Services, drivers = new Drivers()) {
    this.defaultName = config.default;
    this.prefix = config.prefix;
    this.#drivers = drivers;
    this.#services = services;
    for (const [name, store] of config.stores) this.#stores.set(name, { tag: "defined", config: store });
  }

  /** `cache.rs:149`. The first lookup creates the store; later lookups share it. */
  store(name: string): Repository {
    const { id, store } = this.#resolve(name);
    return new Repository(name, this.prefix, store, id);
  }

  /** `cache.rs:185`. */
  defaultStore(): Repository {
    return this.store(this.defaultName);
  }

  /** `cache.rs:195`. Sorted, including stores that haven't been used. */
  storeNames(): string[] {
    return [...this.#stores.keys()].sort();
  }

  /** `cache.rs:215`. Repositories already handed out keep the store they had. */
  addStore(name: string, store: Store): void {
    this.#stores.set(name, { tag: "created", id: nextId++, store });
  }

  /** `cache.rs:116`. Fails when `CACHE_STORE` names nothing. `array` gets its own hint. */
  checkDefaultStore(): void {
    if (this.#stores.has(this.defaultName)) return;
    if (this.defaultName === "array") {
      throw new CacheError("default cache store `array` isn't defined; use `memory` for the in-memory store");
    }
    throw new CacheError(`default cache store \`${this.defaultName}\` isn't defined`);
  }

  #resolve(name: string): { id: number; store: Store } {
    const slot = this.#stores.get(name);
    if (slot === undefined) throw new CacheError(`cache store \`${name}\` isn't defined`);
    if (slot.tag === "created") return slot;
    if (this.#creating.has(name)) throw new CacheError(`cache store \`${name}\` refers to itself`);
    this.#creating.add(name);
    try {
      const created = { tag: "created" as const, id: nextId++, store: this.#create(name, slot.config) };
      this.#stores.set(name, created);
      return created;
    } finally {
      this.#creating.delete(name);
    }
  }

  #create(name: string, config: StoreConfig): Store {
    const factory = this.#drivers.get(driverOf(config));
    if (factory !== undefined) {
      const services = this.#services;
      return new LazyStore(() => Promise.resolve(factory(services, new StoreDefinition(name, config))));
    }
    switch (config.driver) {
      case "memory":
        return new MemoryStore();
      case "discard":
        return new DiscardStore();
      case "database":
        return openDatabase(this.#services, config);
      case "redis":
        // cache.rs:252. See the file comment: no Redis client in this port.
        return new UnavailableStore("the redis cache store needs the `redis` feature");
      case "failover":
        return new FailoverStore(
          name,
          config.stores.map((store) => [store, this.#resolve(store).store] as const),
        );
      case "custom":
        throw new CacheError(`cache store \`${name}\` uses driver \`${config.name}\` which isn't registered`);
      default:
        throw new CacheError(`cache store \`${name}\` isn't defined`);
    }
  }
}

function openDatabase(services: Services, config: DatabaseStoreConfig): DatabaseStore {
  if (services.built(DatabaseManager) === undefined) {
    throw new CacheError("the database cache store needs the database manager");
  }
  const connect = (name: string | undefined): Database => {
    const manager = services.built(DatabaseManager);
    if (manager === undefined) throw new CacheError("the database cache store needs the database manager");
    return name === undefined ? manager.defaultConnection() : manager.connection(name);
  };
  return new DatabaseStore(
    config,
    () => connect(config.connection),
    () => connect(config.lockConnection ?? config.connection),
  );
}

/** `cache/lazy.rs`: the factory runs on the first operation, and again if that operation failed. */
class LazyStore extends Store {
  #pending: Promise<Store> | undefined;
  #store: Store | undefined;
  readonly #open: () => Promise<Store>;

  constructor(open: () => Promise<Store>) {
    super();
    this.#open = open;
  }

  async #ready(): Promise<Store> {
    if (this.#store !== undefined) return this.#store;
    this.#pending ??= this.#open().then(
      (store) => {
        this.#store = store;
        this.#pending = undefined;
        return store;
      },
      (error: unknown) => {
        this.#pending = undefined;
        throw error;
      },
    );
    return this.#pending;
  }

  override get(key: string): Promise<string | undefined> {
    return this.#ready().then((store) => store.get(key));
  }
  override put(key: string, value: string, ttlMs: number): Promise<void> {
    return this.#ready().then((store) => store.put(key, value, ttlMs));
  }
  override add(key: string, value: string, ttlMs: number): Promise<boolean> {
    return this.#ready().then((store) => store.add(key, value, ttlMs));
  }
  override increment(key: string, by: number): Promise<number | undefined> {
    return this.#ready().then((store) => store.increment(key, by));
  }
  override forget(key: string): Promise<boolean> {
    return this.#ready().then((store) => store.forget(key));
  }
  override flush(): Promise<void> {
    return this.#ready().then((store) => store.flush());
  }
  override incrementOrAdd(key: string, by: number, ttlMs: number): Promise<number> {
    return this.#ready().then((store) => store.incrementOrAdd(key, by, ttlMs));
  }
  override compareAndSwap(key: string, current: string | undefined, next: string, ttlMs: number): Promise<boolean> {
    return this.#ready().then((store) => store.compareAndSwap(key, current, next, ttlMs));
  }
  override touch(key: string, ttlMs: number): Promise<boolean> {
    return this.#ready().then((store) => store.touch(key, ttlMs));
  }
  override many(keys: readonly string[]): Promise<(string | undefined)[]> {
    return this.#ready().then((store) => store.many(keys));
  }
  override putMany(values: readonly (readonly [string, string])[], ttlMs: number): Promise<void> {
    return this.#ready().then((store) => store.putMany(values, ttlMs));
  }
  override prune(): Promise<boolean> {
    return this.#ready().then((store) => store.prune());
  }
  override acquireLock(name: string, owner: string, ttlMs: number): Promise<boolean> {
    return this.#ready().then((store) => store.acquireLock(name, owner, ttlMs));
  }
  override releaseLock(name: string, owner: string): Promise<boolean> {
    return this.#ready().then((store) => store.releaseLock(name, owner));
  }
  override forceReleaseLock(name: string): Promise<void> {
    return this.#ready().then((store) => store.forceReleaseLock(name));
  }
  override refreshLock(name: string, owner: string, ttlMs: number): Promise<boolean> {
    return this.#ready().then((store) => store.refreshLock(name, owner, ttlMs));
  }
  override lockOwner(name: string): Promise<string | undefined> {
    return this.#ready().then((store) => store.lockOwner(name));
  }
}

/**
 * `foundation/mod.rs:1235`: the application inserts one `CacheManager` built from `config.cache`.
 * `boot.rs:60` checks the default store while booting.
 */
export function registerCache(services: Services, env?: Env): CacheManager {
  const manager = new CacheManager(cacheFromEnv(env), services);
  services.instance(CacheManager, manager);
  return manager;
}

/** `cache.rs:305` `manager`. Panics outside an application, as `Context::expect` does. */
export function cacheManager(): CacheManager {
  const found = Context.expect("laravel::cache::manager()").services().built(CacheManager);
  if (found === undefined) {
    throw new CacheError("`laravel::cache::manager()` needs `CacheManager` registered with the container");
  }
  return found;
}
