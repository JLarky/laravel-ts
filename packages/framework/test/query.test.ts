// Rust's own test vectors for the per-query span pieces (`sanitize.rs:132-188`,
// `query.rs:1526-1623`), plus the `db_query` span's callsite behavior. No database needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DB_TARGET, setSubscriber, Span, type Subscriber } from "../src/foundation/telemetry.ts";
import { buildSubscriber, loggingFromEnv } from "../src/foundation/logging.ts";
import { querySpan, sanitize, statementTarget } from "../src/db/query.ts";
import type { SqlDriver } from "../src/db/diagnostics.ts";

test("sanitize replaces literals with ? and leaves placeholders (sanitize.rs)", () => {
  const cases: Array<[SqlDriver, string, string | undefined]> = [
    [
      "postgresql",
      'select "id" from "users" where "email" = \'a@b.test\' and "age" > 41 and "id" = $1',
      'select "id" from "users" where "email" = ? and "age" > ? and "id" = $1',
    ],
    ["postgresql", "select 'it''s'::text, 1.5e3, .5, -7", "select ?::text, ?, ?, -?"],
    ["postgresql", "select $$secret$$, $tag$a $$ b$tag$, E'a\\'b'", "select ?, ?, ?"],
    ["postgresql", "select x'ff', b'01', table2.col1 from t1", "select ?, ?, table2.col1 from t1"],
    ["sqlite", "select * from t -- token 'abc'\nwhere a = ? /* 42 */", "select * from t \nwhere a = ?  "],
    [
      "mysql",
      'select `t1`.`id` from `t1` where a = "secret" and b = \'it\\\'s\' and c = 0xFF',
      "select `t1`.`id` from `t1` where a = ? and b = ? and c = ?",
    ],
    ["mysql", "select ? # 99\n", "select ? \n"],
    // Unparsable text is left out, so the span omits `db.query.text`.
    ["postgresql", "select 'secret", undefined],
    ["postgresql", "select $$secret", undefined],
    ["sqlite", "select /* secret", undefined],
    // PostgreSQL's standard strings don't escape with backslashes, so this one ends after `\`...
    ["postgresql", "select 'a\\', 'secret'", "select ?, ?"],
    // ...while MySQL's do, so the quote never closes.
    ["mysql", "select 'a\\'", undefined],
  ];
  for (const [driver, sql, expected] of cases) {
    assert.equal(sanitize(sql, driver), expected, sql);
  }
});

test("statement_target extracts the operation and table (query.rs)", () => {
  const cases: Array<[string, { operation: string; collection?: string } | undefined]> = [
    ['select "orders".* from "orders" where "orders"."id" = $1 limit 1', { operation: "SELECT", collection: "orders" }],
    ["SELECT * FROM `app`.`orders` WHERE `id` = ?", { operation: "SELECT", collection: "app.orders" }],
    ['select * from "public"."orders"', { operation: "SELECT", collection: "public.orders" }],
    [
      'SELECT \'from fake\', EXTRACT(YEAR FROM created_at), (SELECT count(*) FROM "items") FROM "orders"',
      { operation: "SELECT", collection: "orders" },
    ],
    ['SELECT * FROM ONLY "orders"', { operation: "SELECT", collection: "orders" }],
    ["select 1", { operation: "SELECT" }],
    ['select * from (select * from "orders") as sub', { operation: "SELECT" }],
    ["select * from generate_series(1, 10)", { operation: "SELECT" }],
    ['insert into "jobs" ("queue", "payload") values ($1, $2)', { operation: "INSERT", collection: "jobs" }],
    ['insert or replace into "cache" ("key", "value") values (?, ?)', { operation: "INSERT", collection: "cache" }],
    ["INSERT IGNORE INTO `jobs` (`queue`) VALUES (?)", { operation: "INSERT", collection: "jobs" }],
    ['REPLACE INTO "sessions" ("id") VALUES (?)', { operation: "REPLACE", collection: "sessions" }],
    ['update "workflow_runs" set "status" = $1 where "id" = $2', { operation: "UPDATE", collection: "workflow_runs" }],
    ['UPDATE ONLY "orders" SET status = $1', { operation: "UPDATE", collection: "orders" }],
    ['delete from "workflow_waits" where "run_id" in ($1)', { operation: "DELETE", collection: "workflow_waits" }],
    ['TRUNCATE TABLE "sessions"', { operation: "TRUNCATE", collection: "sessions" }],
    ['MERGE INTO "orders" USING "staging" ON orders.id = staging.id', { operation: "MERGE", collection: "orders" }],
    ['CREATE TABLE IF NOT EXISTS "users" ("id" integer primary key)', { operation: "CREATE", collection: "users" }],
    ['CREATE INDEX "orders_tenant_idx" ON "orders" ("tenant")', { operation: "CREATE" }],
    ['ALTER TABLE "users" ADD COLUMN "bio" text', { operation: "ALTER", collection: "users" }],
    ['DROP TABLE IF EXISTS "temp_imports"', { operation: "DROP", collection: "temp_imports" }],
    [
      'WITH stale AS (SELECT id FROM "jobs" WHERE attempts > 3) DELETE FROM "jobs" WHERE id IN (SELECT id FROM stale)',
      { operation: "DELETE", collection: "jobs" },
    ],
    ['/* load orders */\n-- primary lookup\n(SELECT * FROM "orders")', { operation: "SELECT", collection: "orders" }],
    ["COMMIT", { operation: "COMMIT" }],
    ["   ", undefined],
  ];
  for (const [sql, expected] of cases) {
    const actual = statementTarget(sql);
    const normalized =
      actual === undefined || actual.collection === undefined
        ? actual === undefined ? undefined : { operation: actual.operation }
        : { operation: actual.operation, collection: actual.collection };
    assert.deepEqual(normalized, expected, sql);
  }
});

test("the db span's callsite is never interested: a disabled span with no fields", () => {
  // The benchmark's logging config: a warning-level stderr channel. The channel filter rejects
  // operation spans at every level (`logging.rs:287`), so the callsite's interest is never.
  const restore = capture(buildSubscriber(loggingFromEnv({ LOG_LEVEL: "warning" }), () => () => {}));
  try {
    for (const level of ["trace", "debug", "info", "warning", "error"] as const) {
      const span = querySpan("mysql", "select 1");
      assert.ok(span.disabled, level);
      assert.equal(span.fields.size, 0, "a disabled callsite evaluates no fields");
    }
  } finally {
    restore();
  }
});

test("an interested callsite builds the span's fields, sanitizing and naming the statement", () => {
  const created: Span[] = [];
  const subscriber: Subscriber = {
    onSpanCreated: (span) => created.push(span),
    onSpanRecord: () => {},
    onEvent: () => {},
    eventEnabled: () => false,
    spanEnabled: () => true,
  };
  const restore = capture(subscriber);
  try {
    const span = querySpan("mysql", "select `authors`.* from `authors` where `id` in (?, ?)");
    assert.equal(created.length, 1);
    assert.equal(span, created[0]);
    assert.equal(span.target, DB_TARGET);
    assert.equal(span.name, "db_query");
    assert.deepEqual([...span.fields], [
      ["otel.name", "SELECT authors"],
      ["otel.kind", "client"],
      ["otel.status_code", undefined],
      ["db.system.name", "mysql"],
      ["db.operation.name", "SELECT"],
      ["db.collection.name", "authors"],
      ["db.query.text", "select `authors`.* from `authors` where `id` in (?, ?)"],
    ]);
  } finally {
    restore();
  }
});

/** Install a subscriber, returning how to uninstall it. */
function capture(subscriber: Subscriber): () => void {
  setSubscriber(subscriber);
  return () => setSubscriber(undefined);
}
