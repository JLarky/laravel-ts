// Database cache store against MySQL 8.4. The bytes in `cache.value` are serde_json text.
// Same MySQL as db.test.ts (docker compose -p ltsw2, host port 33062); override with DATABASE_URL.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { databaseStore } from "../src/cache/config.ts";
import { DatabaseStore, cacheTables } from "../src/cache/database.ts";
import { CacheError } from "../src/cache/error.ts";
import { Repository } from "../src/cache/repository.ts";
import { Database } from "../src/db/connection.ts";
import { configFromEnv } from "../src/db/config.ts";
import { App, Context, type AppConfig } from "../src/foundation/context.ts";

process.env.DATABASE_URL ??= "mysql://root@127.0.0.1:33062/chirper_ts_test";

const database = new Database();
database.configure({ ...configFromEnv(), maxConnections: 4 });

const config: AppConfig = {
  env: "testing",
  debug: false,
  key: undefined,
  url: "http://localhost",
  database: {},
  host: "0.0.0.0",
  port: 0,
};

function withContext<T>(fn: () => Promise<T>): Promise<T> {
  return Context.create(new App(config), undefined).scope(fn);
}

const storeConfig = { ...databaseStore(), pruneEveryMs: null };
let repo: Repository;

before(async () => {
  await database.execute("drop table if exists cache_locks, cache");
  await database.transaction(async (tx) => {
    await cacheTables().migrate(tx);
  });
  repo = new Repository("database", "laravel_cache_", new DatabaseStore(storeConfig, () => database), 1);
});

after(async () => {
  await database.execute("drop table if exists cache_locks, cache");
  await database.close();
});

test("the cache tables match the Rust migration", async () => {
  const columns = await database.query(
    "select column_name as c, column_type as t, is_nullable as n from information_schema.columns where table_schema = database() and table_name = ? order by ordinal_position",
    ["cache"],
  );
  assert.deepEqual(columns.map((row) => ({ ...row })), [
    { c: "key", t: "varchar(255)", n: "NO" },
    { c: "value", t: "mediumtext", n: "NO" },
    { c: "expiration", t: "datetime(6)", n: "NO" },
  ]);
  const indexes = await database.query(
    "select index_name as n, column_name as c from information_schema.statistics where table_schema = database() and table_name = 'cache' order by index_name, seq_in_index",
  );
  assert.deepEqual(indexes.map((row) => ({ ...row })), [
    { n: "cache_expiration_index", c: "expiration" },
    { n: "PRIMARY", c: "key" },
  ]);
});

test("stored rows are serde_json text and a Rust-shaped row decodes", async () => {
  await withContext(async () => {
    await repo.put("greeting", "Hello", 60_000);
    await repo.put("visits", 41, 60_000);
    await repo.put("user", { id: 7, name: "Ada" }, 60_000);
    await repo.put("quoted", 'a"b', 60_000);
    await repo.forever("kept", true);
  });

  const rows = await database.query("select `key`, `value` from cache order by `key`");
  const byKey = new Map(rows.map((row) => [String(row.key), String(row.value)]));
  assert.equal(byKey.get("laravel_cache_greeting"), '"Hello"');
  assert.equal(byKey.get("laravel_cache_visits"), "41");
  assert.equal(byKey.get("laravel_cache_user"), '{"id":7,"name":"Ada"}');
  assert.equal(byKey.get("laravel_cache_quoted"), '"a\\"b"');
  assert.equal(byKey.get("laravel_cache_kept"), "true");

  const kept = await database.query("select `expiration` from cache where `key` = ?", ["laravel_cache_kept"]);
  assert.match(String(kept[0]?.expiration), /^9999-/);

  await database.execute(
    "insert into cache (`key`, `value`, `expiration`) values (?, ?, ?)",
    ["laravel_cache_from_rust", '"from-rust"', "9999-12-31 23:59:59.000000"],
  );
  await withContext(async () => {
    assert.equal(await repo.get("from_rust"), "from-rust");
    assert.equal(await repo.increment("visits", 1), 42);
    assert.equal(await repo.add("greeting", "nope", 60_000), false);
    assert.deepEqual(await repo.many(["greeting", "missing", "user"]), ["Hello", undefined, { id: 7, name: "Ada" }]);
  });
  const visits = await database.query("select `value` from cache where `key` = ?", ["laravel_cache_visits"]);
  assert.equal(String(visits[0]?.value), "42");
});

test("locks exclude a second owner and an expired value is a miss", async () => {
  await withContext(async () => {
    const lock = repo.lock("reports", 60_000);
    assert.equal(await lock.acquire(), true);
    assert.equal(await repo.lock("reports", 60_000).acquire(), false);
    assert.equal(await lock.release(), true);
    assert.equal(await repo.lock("reports", 60_000).acquire(), true);
  });

  await database.execute(
    "insert into cache (`key`, `value`, `expiration`) values (?, ?, ?) on duplicate key update `value` = values(`value`), `expiration` = values(`expiration`)",
    ["laravel_cache_stale", '"old"', "2000-01-01 00:00:00.000000"],
  );
  await withContext(async () => {
    assert.equal(await repo.get("stale"), undefined);
  });
  const left = await database.query("select count(*) as n from cache where `key` = ?", ["laravel_cache_stale"]);
  assert.equal(Number(left[0]?.n), 0);
});

test("a table name that isn't an identifier is rejected", () => {
  assert.throws(
    () => new DatabaseStore({ ...storeConfig, table: "cache entries" }, () => database),
    CacheError,
  );
});
