// The cache crate's own tests, plus the repository, locks, config, and failover the inline tests
// don't reach. Database rows are covered in cache-database.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import {
  addToInteger,
  attempt,
  CacheError,
  CacheManager,
  cacheFromEnv,
  Drivers,
  encode,
  FailoverStore,
  get,
  Limit,
  LockTimeout,
  MAX_NS,
  MemoryStore,
  put,
  Rate,
  Repository,
  roundExpirationNs,
  registerCache,
  slug,
  Store,
  UnusableValueError,
} from "../src/cache/index.ts";
import { App, Context, type AppConfig } from "../src/foundation/context.ts";
import { Services } from "../src/foundation/container.ts";
import { Application } from "../src/foundation/index.ts";
import { json } from "../src/http/index.ts";

const MINUTE = 60_000;
const SECOND_NS = 1_000_000_000n;

const config: AppConfig = {
  env: "testing",
  debug: false,
  key: undefined,
  url: "http://localhost",
  database: {},
  host: "0.0.0.0",
  port: 8000,
};

function withContext<T>(fn: () => Promise<T>): Promise<T> {
  return Context.create(new App(config), undefined).scope(fn);
}

function withCache<T>(fn: () => Promise<T>): Promise<T> {
  const app = new App(config);
  registerCache(app.services, {});
  return Context.create(app, undefined).scope(fn);
}

/** `rate_limit.rs:448` `burst`. */
function burst(rate: Rate, stored: bigint | undefined, now: bigint): { allowed: number; stored: bigint | undefined; wait: bigint } {
  let allowed = 0;
  let current = stored;
  for (;;) {
    const decision = rate.decide(current, now);
    if (!decision.ok) return { allowed, stored: current, wait: decision.wait };
    current = rate.afterTaking(current, now);
    allowed += 1;
  }
}

test("writes sweep expired values", async () => {
  // memory.rs:260
  const store = new MemoryStore();
  for (let key = 0; key < 10; key++) await store.put(String(key), "1", 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  for (let key = 10; key < 80; key++) await store.put(String(key), "1", MINUTE);
  assert.ok(store.entries.values.size < 80, "expired values were swept");
  assert.equal(await store.get("79"), "1");
});

test("ttls too long to represent never expire", async () => {
  // memory.rs:279 — Duration::MAX overflows the clock, so the entry has no expiry.
  const store = new MemoryStore();
  await store.put("long", "1", Number.POSITIVE_INFINITY);
  assert.equal(await store.get("long"), "1");
  await store.put("also", "1", Number.MAX_VALUE);
  assert.equal(await store.get("also"), "1");
});

test("integers are incremented without overflowing", () => {
  // store.rs:561
  assert.equal(addToInteger("visits", "41", 1), 42);
  assert.equal(addToInteger("visits", "-1", -1), -2);
  assert.throws(() => addToInteger("visits", '"41"', 1), UnusableValueError);
  assert.throws(() => addToInteger("visits", "4.1", 1), UnusableValueError);
  assert.throws(() => addToInteger("visits", "9223372036854775807", 1), UnusableValueError);
});

test("a full bucket allows a burst of the limit then one attempt each interval", () => {
  // rate_limit.rs:462
  const rate = Rate.of(Limit.perMinute(60));
  const first = burst(rate, undefined, 0n);
  assert.deepEqual([first.allowed, first.wait], [60, SECOND_NS]);
  assert.equal(rate.quota(first.stored, 0n).remaining, 0);

  const second = burst(rate, first.stored, SECOND_NS);
  assert.deepEqual([second.allowed, second.wait], [1, SECOND_NS]);
  assert.equal(rate.quota(second.stored, 62n * SECOND_NS).remaining, 60);
});

test("a limit of one waits exactly its span", () => {
  // rate_limit.rs:477
  const rate = Rate.of(Limit.perHour(1));
  const first = burst(rate, undefined, 0n);
  assert.deepEqual([first.allowed, first.wait], [1, 3_600n * SECOND_NS]);
  assert.equal(rate.decide(first.stored, 3_600n * SECOND_NS - 1n).ok, false);
  assert.equal(rate.decide(first.stored, 3_600n * SECOND_NS).ok, true);
});

test("limits that don't divide their span still allow exactly the limit", () => {
  // rate_limit.rs:487
  for (const max of [3, 7, 1_000]) {
    const rate = Rate.of(Limit.perSecond(max));
    assert.equal(burst(rate, undefined, 0n).allowed, max, `perSecond(${max})`);
  }
});

test("encoded values match serde_json::to_string", () => {
  // repository.rs:688. These are the bytes a database or Redis row would hold.
  assert.equal(encode("Hello"), '"Hello"');
  assert.equal(encode('a"b'), '"a\\"b"');
  assert.equal(encode(41), "41");
  assert.equal(encode(-2), "-2");
  assert.equal(encode(true), "true");
  assert.equal(encode(null), "null");
  assert.equal(encode({ id: 7, name: "Ada" }), '{"id":7,"name":"Ada"}');
  assert.equal(encode(["a", 1]), '["a",1]');
  assert.equal(encode(41n), "41");
});

test("the repository stores, remembers, counts, and locks", async () => {
  const store = new MemoryStore();
  const repo = new Repository("memory", "laravel_cache_", store, 1);
  await withContext(async () => {
    await repo.put("greeting", "Hello", MINUTE);
    assert.equal(await repo.get("greeting"), "Hello");
    assert.equal(await repo.has("greeting"), true);
    assert.equal(await repo.add("greeting", "other", MINUTE), false);
    assert.equal(await repo.add("fresh", "yes", MINUTE), true);

    await repo.put("visits", 41, MINUTE);
    assert.equal(await repo.increment("visits", 1), 42);
    assert.equal(await repo.decrement("visits", 1), 41);
    await repo.put("text", "41", MINUTE);
    await assert.rejects(() => repo.increment("text", 1), UnusableValueError);

    await repo.putMany([["a", "x"], ["b", { n: 1 }]], MINUTE);
    assert.deepEqual(await repo.many(["a", "missing", "b"]), ["x", undefined, { n: 1 }]);

    assert.equal(await repo.pull("fresh"), "yes");
    assert.equal(await repo.has("fresh"), false);

    await repo.put("gone", "x", MINUTE);
    await repo.put("gone", "x", 0);
    assert.equal(await repo.has("gone"), false);
    assert.equal(await repo.add("zero", "x", 0), false);

    await repo.forever("kept", "always");
    assert.equal(await repo.get("kept"), "always");

    let calls = 0;
    assert.equal(await repo.remember("report", MINUTE, () => ++calls), 1);
    assert.equal(await repo.remember("report", MINUTE, () => ++calls), 1);

    assert.equal(await repo.touch("greeting", MINUTE), true);
    assert.equal(await repo.touch("missing", MINUTE), false);
    assert.equal(await repo.forget("greeting"), true);
    assert.equal(await repo.forget("greeting"), false);

    const held = repo.lock("reports", 10_000);
    assert.equal(await held.acquire(), true);
    assert.equal(await held.acquire(), false, "the owner doesn't take its own lock twice");
    assert.equal(await repo.lock("reports", 10_000).acquire(), false);
    assert.equal(await held.isOwned(), true);
    assert.equal(await held.release(), true);
    assert.equal(await repo.lock("reports", 10_000).get(async () => "done"), "done");
    assert.equal(await held.isLocked(), false);

    const blocker = repo.lock("busy", 5_000);
    await blocker.acquire();
    await assert.rejects(() => repo.lock("busy", 5_000).betweenAttempts(1).block(20).acquire(), LockTimeout);
    await blocker.forceRelease();

    const restored = repo.restoreLock("reports", held.owner);
    await assert.rejects(() => restored.acquire(), /longer than zero/);
  });
  assert.equal(await store.get("laravel_cache_kept"), '"always"');
  assert.equal(await store.get("laravel_cache_visits"), "41");
});

test("a memo keeps a value after the store forgets it, until a write", async () => {
  const store = new MemoryStore();
  const repo = new Repository("memory", "p_", store, 3);
  await withContext(async () => {
    await repo.put("m", "one", MINUTE);
    const memo = repo.memo();
    assert.equal(await memo.get("m"), "one");
    await store.forget("p_m");
    assert.equal(await memo.get("m"), "one");
    await repo.put("m", "two", MINUTE);
    assert.equal(await memo.get("m"), "two");
  });
});

test("flexible serves a fresh value without running the callback again", async () => {
  const repo = new Repository("memory", "", new MemoryStore(), 4);
  await withContext(async () => {
    let calls = 0;
    assert.equal(await repo.flexible("stats", 5_000, 10_000, () => ++calls && "v"), "v");
    assert.equal(await repo.flexible("stats", 5_000, 10_000, () => ++calls && "other"), "v");
    assert.equal(calls, 1);
  });
});

test("failover uses the next store, and an unusable value does not", async () => {
  const memory = new MemoryStore();
  class Down extends Store {
    override get(): Promise<string | undefined> {
      return Promise.reject(new CacheError("down"));
    }
    override put(): Promise<void> {
      return Promise.reject(new CacheError("down"));
    }
  }
  const failover = new FailoverStore("resilient", [["remote", new Down()], ["memory", memory]]);
  await failover.put("k", '"v"', MINUTE);
  assert.equal(await failover.get("k"), '"v"');
  assert.equal(await memory.get("k"), '"v"');

  const second = new MemoryStore();
  class NotInteger extends Store {
    override increment(): Promise<number | undefined> {
      return Promise.reject(new UnusableValueError("the cached value of `k` isn't an integer"));
    }
  }
  const strict = new FailoverStore("strict", [["bad", new NotInteger()], ["memory", second]]);
  await assert.rejects(() => strict.increment("k", 1), UnusableValueError);
  assert.equal(await second.get("k"), undefined);
});

test("a redis store fails closed and the default manager boots on memory", async () => {
  const cache = new CacheManager(cacheFromEnv({}), new Services());
  assert.equal(cache.defaultName, "memory");
  assert.doesNotThrow(() => cache.checkDefaultStore());
  await withContext(async () => {
    await assert.rejects(cache.store("redis").get("k"), /redis` feature/);
    await cache.store("memory").put("k", "v", MINUTE);
    assert.equal(await cache.store("memory").get("k"), "v");
  });

  const missing = new CacheManager({ default: "array", prefix: "p_", stores: new Map() }, new Services());
  assert.throws(() => missing.checkDefaultStore(), /use `memory`/);
});

test("the environment selects the store, the table, and the prefix", () => {
  // config/cache.rs:459 and :478 and :520, the configuration this crate reads.
  const cache = cacheFromEnv({});
  assert.equal(cache.default, "memory");
  assert.equal(cache.prefix, "laravel_cache_");
  assert.deepEqual([...cache.stores.keys()].sort(), ["database", "discard", "failover", "memory", "redis"]);
  assert.deepEqual(cache.stores.get("failover"), { driver: "failover", stores: ["database", "memory"] });

  const selected = cacheFromEnv({
    CACHE_STORE: "database",
    DB_CACHE_CONNECTION: "cache",
    DB_CACHE_TABLE: "cache_entries",
    DB_CACHE_LOCK_CONNECTION: "locks",
    DB_CACHE_LOCK_TABLE: "cache_entry_locks",
    REDIS_CACHE_CONNECTION: "values",
    REDIS_CACHE_LOCK_CONNECTION: "locks",
  });
  assert.equal(selected.default, "database");
  assert.deepEqual(selected.stores.get("database"), {
    driver: "database",
    connection: "cache",
    table: "cache_entries",
    lockConnection: "locks",
    lockTable: "cache_entry_locks",
    pruneEveryMs: 3_600_000,
  });
  assert.deepEqual(selected.stores.get("redis"), {
    driver: "redis",
    connection: "values",
    lockConnection: "locks",
  });
  assert.equal(cacheFromEnv({ APP_NAME: "My App" }).prefix, "my_app_cache_");
  assert.equal(cacheFromEnv({ APP_NAME: "My App", CACHE_PREFIX: "shared:" }).prefix, "shared:");
  assert.equal(slug("Café"), "caf");
});

test("expirations round up to the connection's precision", () => {
  // laravel-rust-0.1.4/src/cache/database.rs:410
  const now = 1_700_000_000_123_456_789n;
  const whole = roundExpirationNs(now, 1_500_000_000n, 0);
  assert.ok(whole >= now + 1_500_000_000n);
  assert.equal(whole % 1_000_000_000n, 0n);
  const micros = roundExpirationNs(now, 1n, 6);
  assert.ok(micros > now);
  assert.equal(micros % 1000n, 0n);
  assert.equal(roundExpirationNs(now, MAX_NS, 6), MAX_NS);
});

test("a custom driver is created on first use", async () => {
  const backing = new MemoryStore();
  let built = 0;
  const drivers = new Drivers().extend("shared", () => {
    built += 1;
    return backing;
  });
  const config = cacheFromEnv({});
  config.stores.set("shared", { driver: "custom", name: "shared" });
  const cache = new CacheManager(config, new Services(), drivers);
  await withContext(async () => {
    assert.equal(built, 0);
    await cache.store("shared").put("k", "v", MINUTE);
    await cache.store("shared").get("k");
    assert.equal(built, 1);
  });
  assert.equal(await backing.get("laravel_cache_k"), '"v"');
});

test("attempt allows the limit and then refuses", async () => {
  await withCache(async () => {
    const first = await attempt("imports", Limit.perMinute(2));
    const second = await attempt("imports", Limit.perMinute(2));
    const third = await attempt("imports", Limit.perMinute(2));
    assert.equal(first.ok && first.quota.remaining, 1);
    assert.equal(second.ok && second.quota.remaining, 0);
    assert.equal(third.ok, false);
    if (!third.ok) assert.equal(third.error.message, "Too Many Attempts.");
  });
});

test("the application registers the cache and a request can use it", async () => {
  const application = Application.configure().withRouting((routing) => {
    routing.routes((router) => {
      router.get("/cached", async () => {
        await put("greeting", "Hello", MINUTE);
        return json({ value: await get("greeting") });
      });
    });
  }).create();
  const response = await application.handle(new Request(new URL("/cached", application.config.url)));
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), { value: "Hello" });
});

test("cache helpers refuse to run outside an application", async () => {
  await assert.rejects(async () => get("k"), /inside the application/);
});
