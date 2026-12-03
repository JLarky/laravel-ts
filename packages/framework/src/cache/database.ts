/**
 * The database cache store from `laravel-rust-0.1.4/src/cache/database.rs`, on the framework's
 * `Database` (`src/db`). Values live in one table and locks in another (`database.rs:84-89`).
 * Expirations are MySQL `DATETIME`s rounded up to the connection's precision (`database.rs:391`).
 *
 * Rust keeps locks outside any open transaction on MySQL (`database.rs:70-81`). This slice's
 * `Database.query` joins the task's transaction, and there is no `outside_transaction` handle, so
 * locks join it too. A rollback then releases them; Rust would keep them.
 *
 * The migration is `laravel-rust-database-macros` `tables::cache` (`tables.rs:8-25`) compiled for
 * MySQL: `varchar(255)` keys, `mediumtext` values, `datetime(p)` expirations, and
 * `{table}_{column}_index` (`blueprint.rs:697`, `compile.rs:827-857`).
 */

import { quote } from "../db/builder.ts";
import type { Database } from "../db/connection.ts";
import type { Migration } from "../db/migrations.ts";
import type { Value } from "../db/driver.ts";
import { CacheError } from "./error.ts";
import { addToInteger, expirationDatetime, nowDatetime } from "./encode.ts";
import { ownerToken } from "./lock.ts";
import { Store } from "./store.ts";
import type { DatabaseStoreConfig } from "./config.ts";

const PRUNE_BATCH = 1000;

/** `db/identifier.rs:88`. At most `schema.table`, each part letters, digits, and underscores. */
export function isIdentifierPath(table: string): boolean {
  const parts = table.split(".");
  return parts.length >= 1 && parts.length <= 2 && parts.every((part) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(part));
}

function timePrecision(): number {
  const raw = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.DB_TIME_PRECISION;
  const precision = raw ? Number(raw) : 6;
  return Number.isInteger(precision) && precision >= 0 && precision <= 6 ? precision : 6;
}

/**
 * `laravel::cache::tables!()` (`laravel-rust-0.1.4/src/cache/mod.rs:44-56`): the `cache` and
 * `cache_locks` tables. Run it through `runMigrations`.
 */
export function cacheTables(): Migration {
  const precision = timePrecision();
  const expiration = precision > 0 ? `datetime(${precision})` : "datetime";
  return {
    name: "0001_01_01_000001_create_cache_table",
    async migrate(tx) {
      await tx.execute(
        `create table \`cache\` (
          \`key\` varchar(255) not null,
          \`value\` mediumtext not null,
          \`expiration\` ${expiration} not null,
          primary key (\`key\`)
        )`,
      );
      await tx.execute("alter table `cache` add index `cache_expiration_index` (`expiration`)");
      await tx.execute(
        `create table \`cache_locks\` (
          \`key\` varchar(255) not null,
          \`owner\` varchar(255) not null,
          \`expiration\` ${expiration} not null,
          primary key (\`key\`)
        )`,
      );
      await tx.execute("alter table `cache_locks` add index `cache_locks_expiration_index` (`expiration`)");
    },
  };
}

type Connect = () => Database;

/** `database.rs::DatabaseStore`. */
export class DatabaseStore extends Store {
  readonly config: DatabaseStoreConfig;
  readonly #values: Connect;
  readonly #locks: Connect;
  readonly #valuesSql: string;
  readonly #locksSql: string;
  readonly #precision: number;
  /** Seconds on the clock when this process next checks whether a prune is due (`database.rs:22`). */
  #nextPrune = 0;

  constructor(config: DatabaseStoreConfig, values: Connect, locks: Connect = values) {
    super();
    for (const table of [config.table, config.lockTable]) {
      if (!isIdentifierPath(table)) {
        throw new CacheError(
          `the cache table \`${table}\` must be letters, digits and underscores, optionally schema-qualified`,
        );
      }
    }
    this.config = config;
    this.#values = values;
    this.#locks = locks;
    this.#valuesSql = quote(config.table);
    this.#locksSql = quote(config.lockTable);
    this.#precision = timePrecision();
  }

  override put(key: string, value: string, ttlMs: number): Promise<void> {
    return this.putMany([[key, value]], ttlMs);
  }

  override async add(key: string, value: string, ttlMs: number): Promise<boolean> {
    this.#maybePrune();
    const db = this.#values();
    const now = nowDatetime(this.#precision);
    await db.execute(`delete from ${this.#valuesSql} where \`key\` = ? and \`expiration\` <= ?`, [key, now]);
    const inserted = await db.execute(
      `insert ignore into ${this.#valuesSql} (\`key\`, \`value\`, \`expiration\`) values (?, ?, ?)`,
      [key, value, expirationDatetime(ttlMs, this.#precision)],
    );
    return inserted.affectedRows > 0;
  }

  override async get(key: string): Promise<string | undefined> {
    const db = this.#values();
    const now = nowDatetime(this.#precision);
    const rows = await db.query(
      `select \`value\` from ${this.#valuesSql} where \`key\` = ? and \`expiration\` > ?`,
      [key, now],
    );
    const value = rows[0]?.value;
    if (value !== undefined && value !== null) return String(value);
    await db.execute(`delete from ${this.#valuesSql} where \`key\` = ? and \`expiration\` <= ?`, [key, now]);
    return undefined;
  }

  override async increment(key: string, by: number): Promise<number | undefined> {
    const db = this.#values();
    const now = nowDatetime(this.#precision);
    for (;;) {
      const rows = await db.query(
        `select \`value\` from ${this.#valuesSql} where \`key\` = ? and \`expiration\` > ?`,
        [key, now],
      );
      const current = rows[0]?.value;
      if (current === undefined || current === null) return undefined;
      const text = String(current);
      const value = addToInteger(key, text, by);
      if (by === 0) return value;
      const updated = await db.execute(
        `update ${this.#valuesSql} set \`value\` = ? where \`key\` = ? and \`value\` = ?`,
        [String(value), key, text],
      );
      if (updated.affectedRows > 0) return value;
    }
  }

  override async forget(key: string): Promise<boolean> {
    const db = this.#values();
    const now = nowDatetime(this.#precision);
    const removed = await db.execute(
      `delete from ${this.#valuesSql} where \`key\` = ? and \`expiration\` > ?`,
      [key, now],
    );
    if (removed.affectedRows > 0) return true;
    await db.execute(`delete from ${this.#valuesSql} where \`key\` = ? and \`expiration\` <= ?`, [key, now]);
    return false;
  }

  override async flush(): Promise<void> {
    await this.#values().execute(`delete from ${this.#valuesSql}`);
  }

  override async compareAndSwap(key: string, current: string | undefined, next: string, ttlMs: number): Promise<boolean> {
    if (current === undefined) return this.add(key, next, ttlMs);
    const now = nowDatetime(this.#precision);
    const updated = await this.#values().execute(
      `update ${this.#valuesSql} set \`value\` = ?, \`expiration\` = ? where \`key\` = ? and \`value\` = ? and \`expiration\` > ?`,
      [next, expirationDatetime(ttlMs, this.#precision), key, current, now],
    );
    return updated.affectedRows > 0;
  }

  override async touch(key: string, ttlMs: number): Promise<boolean> {
    const now = nowDatetime(this.#precision);
    const updated = await this.#values().execute(
      `update ${this.#valuesSql} set \`expiration\` = ? where \`key\` = ? and \`expiration\` > ?`,
      [expirationDatetime(ttlMs, this.#precision), key, now],
    );
    return updated.affectedRows > 0;
  }

  override async many(keys: readonly string[]): Promise<(string | undefined)[]> {
    if (keys.length === 0) return [];
    const now = nowDatetime(this.#precision);
    const marks = keys.map(() => "?").join(", ");
    const rows = await this.#values().query(
      `select \`key\`, \`value\` from ${this.#valuesSql} where \`key\` in (${marks}) and \`expiration\` > ?`,
      [...keys, now],
    );
    const found = new Map(rows.map((row) => [String(row.key), row.value === null || row.value === undefined ? undefined : String(row.value)]));
    return keys.map((key) => found.get(key));
  }

  override async putMany(values: readonly (readonly [string, string])[], ttlMs: number): Promise<void> {
    this.#maybePrune();
    const unique = new Map<string, string>();
    for (const [key, value] of values) unique.set(key, value);
    if (unique.size === 0) return;
    const expiration = expirationDatetime(ttlMs, this.#precision);
    const rows = [...unique];
    const placeholders = rows.map(() => "(?, ?, ?)").join(", ");
    const params: Value[] = rows.flatMap(([key, value]) => [key, value, expiration]);
    await this.#values().execute(
      `insert into ${this.#valuesSql} (\`key\`, \`value\`, \`expiration\`) values ${placeholders} as incoming
       on duplicate key update \`value\` = incoming.\`value\`, \`expiration\` = incoming.\`expiration\``,
      params,
    );
  }

  override async prune(): Promise<boolean> {
    await this.#deleteExpired();
    return true;
  }

  override async acquireLock(name: string, owner: string, ttlMs: number): Promise<boolean> {
    this.#maybePrune();
    return this.#acquire(name, owner, ttlMs);
  }

  override async releaseLock(name: string, owner: string): Promise<boolean> {
    const now = nowDatetime(this.#precision);
    const released = await this.#locks().execute(
      `delete from ${this.#locksSql} where \`key\` = ? and \`owner\` = ? and \`expiration\` > ?`,
      [name, owner, now],
    );
    return released.affectedRows > 0;
  }

  override async forceReleaseLock(name: string): Promise<void> {
    await this.#locks().execute(`delete from ${this.#locksSql} where \`key\` = ?`, [name]);
  }

  override async refreshLock(name: string, owner: string, ttlMs: number): Promise<boolean> {
    const now = nowDatetime(this.#precision);
    const refreshed = await this.#locks().execute(
      `update ${this.#locksSql} set \`expiration\` = ? where \`key\` = ? and \`owner\` = ? and \`expiration\` > ?`,
      [expirationDatetime(ttlMs, this.#precision), name, owner, now],
    );
    return refreshed.affectedRows > 0;
  }

  override async lockOwner(name: string): Promise<string | undefined> {
    const now = nowDatetime(this.#precision);
    const rows = await this.#locks().query(
      `select \`owner\` from ${this.#locksSql} where \`key\` = ? and \`expiration\` > ?`,
      [name, now],
    );
    const owner = rows[0]?.owner;
    return owner === undefined || owner === null ? undefined : String(owner);
  }

  async #acquire(name: string, owner: string, ttlMs: number): Promise<boolean> {
    const db = this.#locks();
    const now = nowDatetime(this.#precision);
    const expiration = expirationDatetime(ttlMs, this.#precision);
    const inserted = await db.execute(
      `insert ignore into ${this.#locksSql} (\`key\`, \`owner\`, \`expiration\`) values (?, ?, ?)`,
      [name, owner, expiration],
    );
    if (inserted.affectedRows > 0) return true;
    const stolen = await db.execute(
      `update ${this.#locksSql} set \`owner\` = ?, \`expiration\` = ? where \`key\` = ? and \`expiration\` <= ?`,
      [owner, expiration, name, now],
    );
    return stolen.affectedRows > 0;
  }

  /** `database.rs:102`. The first write of an interval starts one background prune. */
  #maybePrune(): void {
    const interval = this.config.pruneEveryMs;
    if (interval == null || interval <= 0) return;
    const now = Math.floor(Date.now() / 1000);
    if (now < this.#nextPrune) return;
    this.#nextPrune = now + Math.max(1, Math.ceil(interval / 1000));
    void this.#pruneOnce(interval).catch(() => undefined);
  }

  /** `database.rs:135`. One process holds `laravel:cache:prune:{table}` for the interval. */
  async #pruneOnce(intervalMs: number): Promise<void> {
    const name = `laravel:cache:prune:${this.config.table}`;
    if (!(await this.#acquire(name, ownerToken(), intervalMs))) return;
    await this.#deleteExpired();
  }

  /** `database.rs:146`. Batches of 1000 so one statement doesn't hold the table. */
  async #deleteExpired(): Promise<void> {
    const now = nowDatetime(this.#precision);
    for (const [db, table] of [
      [this.#values(), this.#valuesSql],
      [this.#locks(), this.#locksSql],
    ] as const) {
      for (;;) {
        const removed = await db.execute(
          `delete from ${table} where \`expiration\` <= ? limit ${PRUNE_BATCH}`,
          [now],
        );
        if (removed.affectedRows < PRUNE_BATCH) break;
      }
    }
  }
}
