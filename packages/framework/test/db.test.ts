// Integration tests against MySQL 8.4 (docker compose -p ltsw2, host port 33062).
// Run on every runtime:  node --test test/ | bun test test/ | deno test -A --no-check test/
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import {
  db,
  runWithRequestContext,
  runMigrations,
  setRequestContextResolver,
  Model,
  beforeExecuting,
  listen,
  type QueryInfo,
  type RequestContext,
} from "../src/db/index.ts";
import { cloneModel } from "../src/db/model.ts";
import { RoutingState, routingState } from "../src/db/routing.ts";
import { App, Context } from "../src/foundation/context.ts";
import { Author, Chirp } from "../../../app/models/index.ts";
import { migrations } from "../../../app/database/migrations/index.ts";

process.env.DATABASE_URL ??= "mysql://root@127.0.0.1:33062/chirper_ts_test";
const fixture = (name: string) => new URL(`./fixtures/${name}`, import.meta.url);

/** Compare JSON text with a checked-in fixture (UPDATE_FIXTURES=1 rewrites them). */
function snapshot(name: string, value: unknown) {
  const actual = JSON.stringify(value);
  if (process.env.UPDATE_FIXTURES) writeFileSync(fixture(name), JSON.stringify(JSON.parse(actual), null, 2) + "\n");
  const expected = JSON.stringify(JSON.parse(readFileSync(fixture(name), "utf8")));
  assert.equal(actual, expected, `${name}: JSON text differs`);
}

const feed = (query: string) => {
  const request: RequestContext = { origin: "http://localhost", path: "/api/v1/chirps", query };
  return runWithRequestContext(request, () =>
    Chirp.query().with(Chirp.author).orderBy("id", "desc").paginate(50), // as http/handlers/chirps.ts index()
  );
};

before(async () => {
  await db.query("SET FOREIGN_KEY_CHECKS = 0");
  await db.execute("DROP TABLE IF EXISTS chirps, authors, migrations");
});

after(async () => {
  await db.close();
});

test("driver and pool size come from the environment", async () => {
  const driver = await db.driver();
  assert.equal(driver.name, process.env.DB_DRIVER ?? ("Bun" in globalThis ? "bun" : "mysql2"));
  assert.equal(db.config.maxConnections, Number(process.env.DB_MAX_CONNECTIONS ?? 20));
  assert.equal(db.config.port, Number(new URL(process.env.DATABASE_URL!).port));
});

test("migrate creates the schema, seeds, records a batch and is idempotent", async () => {
  const started: string[] = [];
  assert.equal(await runMigrations(migrations, { starting: (name) => started.push(name) }), 2);
  assert.deepEqual(started, ["2026_11_17_000000_create_chirper_tables", "2026_11_17_000001_seed_chirper_data"]);
  assert.equal(await runMigrations(migrations), 0);

  const ran = await db.table("migrations").orderBy("id").get();
  assert.deepEqual(
    ran.map((r) => [r.id, r.migration, r.batch]),
    [
      [1, "2026_11_17_000000_create_chirper_tables", 1],
      [2, "2026_11_17_000001_seed_chirper_data", 1],
    ],
  );
  assert.equal(await db.table("authors").count(), 10);
  assert.equal(await db.table("chirps").count(), 200);

  // DDL: bigint unsigned ids, nullable datetimes, constraint named {table}_{column}_foreign
  const [fk] = await db.query(
    "select constraint_name as n, referenced_table_name as t from information_schema.key_column_usage where table_schema = database() and table_name = 'chirps' and referenced_table_name is not null",
  );
  assert.deepEqual({ ...fk }, { n: "chirps_author_id_foreign", t: "authors" });
  const columns = await db.query(
    "select column_name as c, column_type as t, is_nullable as nullable from information_schema.columns where table_schema = database() and table_name = 'chirps' order by ordinal_position",
  );
  assert.deepEqual(
    columns.map((c) => [c.c, c.t, c.nullable]),
    [
      ["id", "bigint unsigned", "NO"],
      ["text", "varchar(255)", "NO"],
      ["author_id", "bigint unsigned", "NO"],
      ["created_at", "datetime(6)", "YES"],
      ["updated_at", "datetime(6)", "YES"],
    ],
  );
});

test("a failing migration rolls back its writes and isn't recorded", async () => {
  await assert.rejects(
    runMigrations([
      {
        name: "9999_bad",
        async migrate(tx) {
          await tx.table("authors").insert({ id: 999, username: "ghost", created_at: null, updated_at: null });
          throw new Error("boom");
        },
      },
    ]),
    /migration `9999_bad` failed: boom/,
  );
  assert.equal(await db.table("authors").where("id", 999).count(), 0);
  assert.equal(await db.table("migrations").where("migration", "9999_bad").count(), 0);
});

test("models hydrate from rows; timestamps are RFC 3339 UTC strings", async () => {
  const author = await Author.find(3);
  assert.ok(author instanceof Author);
  assert.equal(author.username, "author3");
  assert.equal(author.created_at, "2026-01-01T00:00:00Z");
  assert.equal(typeof author.id, "number");
  assert.equal(await Author.find(404), null);
  assert.equal(JSON.stringify(author), '{"id":3,"username":"author3","created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z"}');
});

test("null timestamps serialise as null; fractional seconds keep jiff's trimmed form", async () => {
  await db.table("authors").insert({ id: 501, username: "nulls", created_at: null, updated_at: "2026-02-03 04:05:06.120000" });
  const author = await Author.find(501);
  assert.equal(JSON.stringify(author), '{"id":501,"username":"nulls","created_at":null,"updated_at":"2026-02-03T04:05:06.12Z"}');
  await db.execute("DELETE FROM authors WHERE id = 501");
});

test("the session time zone is UTC regardless of the host", async () => {
  const [row] = await db.query("select @@session.time_zone as tz, cast(now() as char) as n, cast(utc_timestamp() as char) as u");
  assert.equal(row!.tz, "+00:00");
  assert.equal(String(row!.n).slice(0, 16), String(row!.u).slice(0, 16));
});

test("detail: chirp.load(author) nests the author after the columns", async () => {
  const chirp = await Chirp.find(7);
  assert.ok(chirp);
  assert.equal(JSON.stringify(chirp).includes("author"), true); // author_id
  assert.equal("author" in chirp, false); // not loaded yet
  await chirp.load(Chirp.author);
  assert.ok(chirp.toJSON().author instanceof Author);
  snapshot("chirp-detail.json", chirp);
  assert.equal(
    JSON.stringify(chirp),
    '{"id":7,"text":"Chirp 7","author_id":7,"created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z","author":{"id":7,"username":"author7","created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z"}}',
  );
});

test("route binding resolves numeric keys and returns null otherwise", async () => {
  const chirp = await Chirp.resolveRouteBinding("42");
  assert.ok(chirp instanceof Chirp);
  assert.equal(chirp.id, 42);
  for (const bad of ["201", "0", "abc", "1abc", "-1", "1.5", "", " 1", "999999999999999999999"]) {
    assert.equal(await Chirp.resolveRouteBinding(bad), null, JSON.stringify(bad));
  }
});

test("feed page 1: 50 chirps newest first, authors eager loaded", async () => {
  const page = await feed("");
  const json = page.toJSON();
  assert.equal(json.data.length, 50);
  assert.deepEqual([json.data[0]!.id, json.data[49]!.id], [200, 151]);
  assert.equal(json.data[0]!.toJSON().author instanceof Author, true);
  assert.equal(json.data[0]!.toJSON().author_id, 10);
  assert.equal(json.next_page_url, "http://localhost/api/v1/chirps?page=2");
  assert.equal(json.prev_page_url, null);
  assert.equal(json.current_page, 1);
  snapshot("feed-page-1.json", page);
});

test("feed page 2 links to pages 1 and 3 (what k6/benchmark.js follows)", async () => {
  const page = await feed("page=2");
  const json = page.toJSON();
  assert.deepEqual([json.data[0]!.id, json.data[49]!.id], [150, 101]);
  assert.equal(json.prev_page_url, "http://localhost/api/v1/chirps?page=1");
  assert.equal(json.next_page_url, "http://localhost/api/v1/chirps?page=3");
  assert.equal(json.data.length, 50);
  snapshot("feed-page-2.json", page);
});

test("feed last page (4): 50 rows, no next link", async () => {
  const page = await feed("page=4");
  const json = page.toJSON();
  assert.deepEqual([json.data[0]!.id, json.data[49]!.id, json.from, json.to], [50, 1, 151, 200]);
  assert.equal(json.next_page_url, null);
  assert.equal(json.prev_page_url, "http://localhost/api/v1/chirps?page=3");
  assert.equal(json.last_page, 4);
  snapshot("feed-page-4.json", page);
});

test("a page past the end is empty; junk page numbers mean page 1", async () => {
  const past = (await feed("page=5")).toJSON();
  assert.deepEqual([past.data, past.from, past.to, past.current_page, past.last_page, past.total], [[], null, null, 5, 4, 200]);
  assert.equal(past.next_page_url, null);
  assert.equal(past.prev_page_url, "http://localhost/api/v1/chirps?page=4");
  for (const q of ["page=0", "page=-3", "page=abc", "page=", "", "other=2"]) {
    assert.equal((await feed(q)).toJSON().current_page, 1, q);
  }
  assert.equal((await feed("page=99999999999")).toJSON().current_page, 4294967295);
});

test("eager loading issues one batched IN query, not N+1", async () => {
  // Queries run on a leased connection (`pools.rs::lease`), so the count is the statements
  // `record_query` sees, not calls to the pool's `query`.
  const log: string[] = [];
  listen((info) => log.push(info.sql));
  const from = log.length;
  await feed("page=2");
  assert.deepEqual(log.slice(from), [
    "SELECT COUNT(*) AS aggregate FROM `chirps`",
    "SELECT * FROM `chirps` ORDER BY `id` DESC LIMIT 50 OFFSET 50",
    "SELECT * FROM `authors` WHERE `id` IN (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ]);
});

test("the resolver set by the HTTP layer is what paginate reads", async () => {
  setRequestContextResolver(() => ({ origin: "https://bench.example", path: "/api/v1/chirps/", query: "page=3" }));
  try {
    const json = (await Chirp.query().orderBy("id", "desc").paginate(50)).toJSON();
    assert.equal(json.path, "https://bench.example/api/v1/chirps");
    assert.equal(json.current_page, 3);
    assert.equal(json.next_page_url, "https://bench.example/api/v1/chirps?page=4");
  } finally {
    setRequestContextResolver();
  }
});

test("transactions roll back; queries inside use the transaction", async () => {
  await assert.rejects(
    db.transaction(async () => {
      await db.table("authors").insert({ id: 700, username: "tx", created_at: null, updated_at: null });
      assert.equal(await Author.query().where("id", 700).count(), 1);
      throw new Error("rollback");
    }),
    /rollback/,
  );
  assert.equal(await Author.query().where("id", 700).count(), 0);
});

test("concurrent requests don't leak request contexts into each other", async () => {
  const pages = await Promise.all(
    [1, 2, 3, 4].map((n) =>
      runWithRequestContext({ origin: "http://localhost", path: "/api/v1/chirps", query: `page=${n}` }, () =>
        Chirp.query().orderBy("id", "desc").paginate(50),
      ),
    ),
  );
  assert.deepEqual(pages.map((p) => p.toJSON().current_page), [1, 2, 3, 4]);
  assert.deepEqual(pages.map((p) => p.toJSON().data[0]!.id), [200, 150, 100, 50]);
});

test("Model is usable standalone", () => {
  class Thing extends Model {
    static override table = "things";
  }
  assert.equal(JSON.stringify(Thing.hydrate({ a: 1, b: null })), '{"a":1,"b":null}');
});

test("every query builds a QueryInfo and dispatches it, with no listener registered", async () => {
  // `query.rs::start` builds the info and `query.rs::767` records it on every query, even when
  // nothing listens; registering one makes the same dispatch observable.
  const infos: QueryInfo[] = [];
  listen((info) => infos.push(info));
  await feed("");

  assert.equal(infos.length, 3, "count, page, and eager load");
  assert.deepEqual(
    infos.map((info) => [info.read, info.connection, info.driver]),
    Array.from({ length: 3 }, () => [true, "mysql", "mysql"]),
  );
  assert.deepEqual(
    infos.map((info) => info.sql),
    [
      "SELECT COUNT(*) AS aggregate FROM `chirps`",
      "SELECT * FROM `chirps` ORDER BY `id` DESC LIMIT 50 OFFSET 0",
      "SELECT * FROM `authors` WHERE `id` IN (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ],
  );
  // One `Binding` per bound value: the page query binds none, the eager load ten
  // (`query.rs::push`, one per `bind`), each with its type and never its value.
  assert.deepEqual(infos.map((info) => info.bindings.map((binding) => binding.typeName)), [[], [], Array(10).fill("number")]);
  assert.ok(infos.every((info) => info.elapsed >= 0));
  assert.ok(infos.every((info) => info.joinedTransaction === false));

  // A query inside a transaction reports that it joined one.
  await db.transaction(async () => {
    const before = infos.length;
    await db.query("SELECT COUNT(*) AS aggregate FROM `authors`");
    assert.equal(infos.length, before + 1);
    assert.equal(infos.at(-1)!.joinedTransaction, true);
  });
});

test("before_executing guards run before the query acquires its connection", async () => {
  const seen: string[] = [];
  const seenSql: string[] = [];
  beforeExecuting((info) => {
    seen.push("before");
    seenSql.push(info.sql);
  });
  listen((info) => seen.push("record:" + info.sql));
  await db.table("authors").where("id", 3).first();
  // `query.rs::start` runs the guards before `Source::acquire`, and `run_query` records after.
  assert.deepEqual(seen, ["before", "record:SELECT * FROM `authors` WHERE `id` = ? LIMIT 1"]);
  assert.equal(seenSql[0], "SELECT * FROM `authors` WHERE `id` = ? LIMIT 1");
});

test("models carry the connection they were read from, which clones keep", async () => {
  const chirp = await Chirp.find(7);
  // `model-macros/src/model.rs:634` records the connection per model; it never serialises.
  assert.equal((chirp as unknown as { __connection?: string }).__connection, "mysql");
  assert.equal("__connection" in chirp, true);
  assert.equal(JSON.stringify(chirp).includes("__connection"), false);
  const clone = cloneModel(chirp);
  assert.equal((clone as unknown as { __connection?: string }).__connection, "mysql");
  assert.equal(JSON.stringify(clone), JSON.stringify(chirp));
});

test("eager loading gives parents sharing a key copies of the related model", async () => {
  // `relation.rs::distribute` (relation.rs:1921): the last parent holding a key takes the model
  // the query hydrated; every earlier one gets a clone.
  const page = await feed("");
  const data = page.toJSON().data as unknown as Array<{ author_id: number; author?: Author }>;
  const first = data[0]!;
  const second = data[10]!;
  assert.equal(first.author_id, second.author_id);
  assert.ok(first.author !== second.author, "parents sharing a key hold distinct models");
  assert.ok(first.author instanceof Author && second.author instanceof Author);
  // The clones keep the connection the eager-load query read from.
  assert.equal((first.author as unknown as { __connection?: string }).__connection, "mysql");
  assert.equal((second.author as unknown as { __connection?: string }).__connection, "mysql");
  // All fifty parents still hold an author, and the JSON is unchanged.
  assert.equal(data.every((chirp) => chirp.author instanceof Author), true);
});

test("a write inside a request marks the connection's routing state", async () => {
  // `query.rs::728-732`: `Access::Write` marks the state before the statement runs. Reads never
  // mark it, and outside a request scope there is no routing state to resolve.
  const app = new App({ env: "production", url: "http://localhost", debug: false, key: undefined, database: {}, host: "0.0.0.0", port: 8000 });
  const context = Context.create(app, undefined);
  await context.scope(async () => {
    const read = routingState(db.id);
    assert.ok(read instanceof RoutingState);
    assert.equal(read.modified, false);
    await db.query("SELECT COUNT(*) AS aggregate FROM `authors`");
    assert.equal(routingState(db.id)!.modified, false, "a read doesn't mark the state");
    await db.execute("DELETE FROM authors WHERE id = 999");
    assert.equal(routingState(db.id)!.modified, true, "a write marks the state before it runs");
  });
  assert.equal(routingState(db.id), undefined, "outside a request there is no routing state");
});
