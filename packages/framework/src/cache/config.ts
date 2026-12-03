/**
 * `laravel-rust-core-0.1.4/src/config/cache.rs`: named stores and the key prefix, read from the
 * environment. Reading the configuration doesn't open a store (`cache.rs:23`).
 *
 * | Field | Variable | Default |
 * | --- | --- | --- |
 * | `default` | `CACHE_STORE` | `memory` |
 * | `prefix` | `CACHE_PREFIX` | `{slug(APP_NAME)}_cache_` (`laravel_cache_` when the name is `Laravel`) |
 * | database | `DB_CACHE_CONNECTION`, `DB_CACHE_TABLE`, `DB_CACHE_LOCK_CONNECTION`, `DB_CACHE_LOCK_TABLE` | |
 * | redis | `REDIS_CACHE_CONNECTION`, `REDIS_CACHE_LOCK_CONNECTION` | `cache` / `default` |
 */

export interface Env {
  readonly [name: string]: string | undefined;
}

export interface DatabaseStoreConfig {
  readonly driver: "database";
  readonly connection: string | undefined;
  readonly table: string;
  readonly lockConnection: string | undefined;
  readonly lockTable: string;
  /** Milliseconds, or `null` when pruning is off. The default is one hour (`cache.rs:507`). */
  readonly pruneEveryMs: number | null;
}

export interface RedisStoreConfig {
  readonly driver: "redis";
  readonly connection: string;
  readonly lockConnection: string;
}

export type StoreConfig =
  | { readonly driver: "memory" }
  | { readonly driver: "discard" }
  | DatabaseStoreConfig
  | RedisStoreConfig
  | { readonly driver: "failover"; readonly stores: readonly string[] }
  | { readonly driver: "custom"; readonly name: string; readonly settings?: unknown };

export interface CacheConfig {
  default: string;
  prefix: string;
  readonly stores: Map<string, StoreConfig>;
}

const HOUR_MS = 3_600_000;

/** `cache.rs:286` `DatabaseStore::new`. */
export function databaseStore(): DatabaseStoreConfig {
  return {
    driver: "database",
    connection: undefined,
    table: "cache",
    lockConnection: undefined,
    lockTable: "cache_locks",
    pruneEveryMs: HOUR_MS,
  };
}

/** `cache.rs:302` `DatabaseStore::from_env`. */
export function databaseStoreFromEnv(env: Env): DatabaseStoreConfig {
  const store = databaseStore();
  return {
    ...store,
    connection: env.DB_CACHE_CONNECTION ?? store.connection,
    table: env.DB_CACHE_TABLE ?? store.table,
    lockConnection: env.DB_CACHE_LOCK_CONNECTION ?? store.lockConnection,
    lockTable: env.DB_CACHE_LOCK_TABLE ?? store.lockTable,
  };
}

/** `cache.rs:402` `RedisStore::new`, then `from_env` (`cache.rs:415`). */
export function redisStoreFromEnv(env: Env): RedisStoreConfig {
  return {
    driver: "redis",
    connection: env.REDIS_CACHE_CONNECTION ?? "cache",
    lockConnection: env.REDIS_CACHE_LOCK_CONNECTION ?? "default",
  };
}

/** `cache.rs:55` `Cache::default`, then `from_env` (`cache.rs:74`). */
export function cacheFromEnv(env: Env = processEnv()): CacheConfig {
  const stores = new Map<string, StoreConfig>();
  stores.set("memory", { driver: "memory" });
  stores.set("database", databaseStoreFromEnv(env));
  stores.set("redis", redisStoreFromEnv(env));
  stores.set("discard", { driver: "discard" });
  stores.set("failover", { driver: "failover", stores: ["database", "memory"] });
  const name = env.APP_NAME;
  return {
    default: env.CACHE_STORE ?? "memory",
    prefix: env.CACHE_PREFIX ?? `${slug(name ?? "Laravel")}_cache_`,
    stores,
  };
}

/** `config/cache.rs:178` `StoreConfig::driver`. Custom stores use their registered name. */
export function driverOf(config: StoreConfig): string {
  return config.driver === "custom" ? config.name : config.driver;
}

/**
 * `config/app.rs:160` `slug`, then `str/case.rs:43` `slug_with("_")`.
 * `My App` becomes `my_app`. The default name `Laravel` becomes `laravel`.
 */
export function slug(name: string): string {
  const separator = "_";
  // `config/app.rs:161`: only ASCII reaches the slug. `é` is dropped, not transliterated.
  const ascii = [...name].filter((char) => char.charCodeAt(0) <= 0x7f).join("");
  const value = ascii.replaceAll("@", `${separator}at${separator}`).toLowerCase();
  let out = "";
  let separates = false;
  for (const char of value) {
    if (/[0-9a-z]/i.test(char)) {
      if (separates && out.length > 0) out += separator;
      out += char;
      separates = false;
    } else if (char === "-" || char === "_" || /\s/.test(char)) {
      separates = true;
    }
  }
  return out;
}

function processEnv(): Env {
  return (globalThis as { process?: { env?: Env } }).process?.env ?? {};
}
