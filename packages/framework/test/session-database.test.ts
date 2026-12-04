// MySQL session driver. Port of the non-auth parts of `tests/session_database.rs`.
// Auth login, password reset, read replicas, and Postgres are not in this slice.
import assert from "node:assert/strict";
import test from "node:test";
import { Database } from "../src/db/connection.ts";
import { configFromEnv, detectDriver } from "../src/db/index.ts";
import { Application } from "../src/foundation/index.ts";
import { json } from "../src/http/index.ts";
import { exclusive, freezeTime, travel, unfreeze } from "../src/session/clock.ts";
import { createSessionsTable } from "../src/session/database.ts";
import { closeSessionPools } from "../src/session/drivers.ts";
import { currentSession } from "../src/session/request.ts";
import { USER_ID_KEY } from "../src/session/store.ts";
import { send, withSession } from "./session-support.ts";

const URL = "mysql://root@127.0.0.1:33062/chirper_ts_r8_sessions";
const TABLE = "laravel_sessions";

function database(): Database {
  const db = new Database();
  db.configure({ ...configFromEnv({ DATABASE_URL: URL }), driver: detectDriver({ DATABASE_URL: URL }) });
  return db;
}

async function reset(db: Database): Promise<void> {
  await db.execute(`drop table if exists \`${TABLE}\``);
  await createSessionsTable(db, TABLE);
}

function app(lottery: { wins: number; outOf: number }): Application {
  return Application.configure()
    .withConfig((config) => ({
      ...withSession(config, { driver: "database", table: TABLE, lottery }),
      database: { DATABASE_URL: URL },
    }))
    .withRouting((routing) => {
      routing.web((route) => {
        route.post("/remember", async (_params, request) => {
          const body = await request.json() as { name?: string };
          const session = currentSession();
          session.put("name", body.name ?? "");
          return new Response(session.id());
        });
        route.get("/show", () => json({
          id: currentSession().id(),
          name: currentSession().get("name") ?? null,
        }));
        route.post("/login", () => {
          const session = currentSession();
          session.regenerate();
          return new Response(session.id());
        });
        route.post("/logout", () => {
          const session = currentSession();
          session.invalidate();
          return new Response(session.id());
        });
        route.post("/auth/login", () => {
          const session = currentSession();
          session.regenerate();
          session.put(USER_ID_KEY, 7);
          return new Response(session.id());
        });
        route.post("/auth/password", () => {
          const session = currentSession();
          const userId = session.get(USER_ID_KEY);
          session.regenerate();
          if (userId !== undefined) session.put(USER_ID_KEY, userId);
          if (typeof userId === "number") session.destroyOtherSessions(userId);
          return new Response(session.id());
        });
        route.get("/slow", async () => {
          const id = currentSession().id();
          markStarted();
          await gate;
          return new Response(id);
        });
      });
    })
    .create();
}

let markStarted: () => void = () => undefined;
let releaseGate: () => void = () => undefined;
let gate: Promise<void> = Promise.resolve();

let started: Promise<void> = Promise.resolve();

function arm(): void {
  started = new Promise((resolve) => {
    markStarted = resolve;
  });
  gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
}

async function ids(db: Database): Promise<string[]> {
  const rows = await db.query(`select id from \`${TABLE}\` order by id`);
  return rows.map((row) => String(row.id));
}

test("mysql keeps sessions, expires them, and records the request", async () => {
  await exclusive(async () => {
    const db = database();
    await reset(db);
    const application = app({ wins: 0, outOf: 1 });
    freezeTime(Date.parse("2026-10-12T12:00:00Z"));
    try {
      const first = await send(application, "/remember", {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0 (Macintosh)", "x-forwarded-for": "203.0.113.7" },
        body: JSON.stringify({ name: "Taylor" }),
      });
      const id = await first.text();
      const identity = await db.query(
        `select user_id, ip_address, user_agent, unix_timestamp(last_activity) as activity from \`${TABLE}\` where id = ?`,
        [id],
      );
      assert.equal(identity[0]?.user_id, null);
      assert.equal(identity[0]?.ip_address, "127.0.0.1");
      assert.equal(identity[0]?.user_agent, "Mozilla/5.0 (Macintosh)");
      assert.equal(Number(identity[0]?.activity), Math.floor(Date.parse("2026-10-12T12:00:00Z") / 1000));
      assert.deepEqual(await (await send(application, "/show", { cookiesFrom: first })).json(), { id, name: "Taylor" });

      travel(100 * 60 * 1000);
      const second = await send(application, "/remember", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Abigail" }),
        cookiesFrom: first,
      });
      assert.equal(await second.text(), id);
      assert.equal((await ids(db)).length, 1);

      travel(120 * 60 * 1000);
      assert.deepEqual(await (await send(application, "/show", { cookiesFrom: second })).json(), { id, name: "Abigail" });

      travel(120 * 60 * 1000 + 1000);
      const raw = first.headers.getSetCookie().find((header) => header.startsWith("laravel_session="));
      const pair = raw?.split(";")[0] ?? "";
      const stale = await send(application, "/show", { headers: { cookie: pair } });
      assert.equal((await stale.json() as { name: unknown }).name, null);

      const third = await send(application, "/remember", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: pair },
        body: JSON.stringify({ name: "Jess" }),
      });
      const login = await send(application, "/login", { method: "POST", cookiesFrom: third });
      const loginId = await login.text();
      assert.notEqual(loginId, id);
      assert.deepEqual(await ids(db), [loginId]);

      arm();
      const slowPromise = send(application, "/slow", { cookiesFrom: login });
      await started;
      const loggedOut = await send(application, "/logout", { method: "POST", cookiesFrom: login });
      releaseGate();
      await slowPromise;
      assert.deepEqual(await ids(db), [await loggedOut.text()]);
      assert.equal((await (await send(application, "/show", { cookiesFrom: login })).json() as { name: unknown }).name, null);

      const agent = "é".repeat(600);
      await send(application, "/show", { cookiesFrom: third, headers: { "user-agent": agent } });
      const truncated = await db.query(`select user_agent from \`${TABLE}\``);
      assert.ok(truncated.some((row) => row.user_agent === "é".repeat(500)));

      const authed = await send(application, "/auth/login", { method: "POST", cookiesFrom: third });
      const other = await send(application, "/auth/login", { method: "POST" });
      const changed = await send(application, "/auth/password", { method: "POST", cookiesFrom: authed });
      const remaining = await ids(db);
      assert.equal(remaining.includes(await other.text()), false);
      assert.equal(remaining.includes(await changed.text()), true);
    } finally {
      unfreeze();
      await db.close();
      await closeSessionPools();
    }
  });
});

test("garbage collection deletes only expired rows and follows the lottery", async () => {
  await exclusive(async () => {
    const db = database();
    await reset(db);
    freezeTime();
    try {
      const always = app({ wins: 1, outOf: 1 });
      await send(always, "/remember", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Expired" }),
      });
      travel(60 * 60 * 1000);
      const kept = await send(always, "/remember", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Kept" }),
      });
      travel(60 * 60 * 1000 + 1000);
      const created = await send(always, "/remember", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "New" }),
      });
      assert.deepEqual((await ids(db)).sort(), [await kept.text(), await created.text()].sort());

      await reset(db);
      unfreeze();
      freezeTime();
      const never = app({ wins: 0, outOf: 1 });
      await send(never, "/remember", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Expired" }),
      });
      travel(3 * 60 * 60 * 1000);
      const { forceLottery } = await import("../src/session/store.ts");
      forceLottery(true);
      const fresh = await send(never, "/remember", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "New" }),
      });
      forceLottery(undefined);
      assert.deepEqual(await ids(db), [await fresh.text()]);
    } finally {
      unfreeze();
      const { forceLottery } = await import("../src/session/store.ts");
      forceLottery(undefined);
      await db.close();
      await closeSessionPools();
    }
  });
});

test("an invalid session table stops startup and a missing table fails the request", async () => {
  assert.throws(
    () => Application.configure().withConfig((config) => withSession(config, {
      driver: "database",
      table: "sessions; DROP TABLE users",
    })).create(),
    /letters, digits and underscores/,
  );

  const application = Application.configure()
    .withConfig((config) => ({
      ...withSession(config, { driver: "database", table: "missing_sessions" }),
      database: { DATABASE_URL: URL },
      debug: true,
    }))
    .withRouting((routing) => {
      routing.web((route) => {
        route.get("/", () => new Response("home"));
      });
    })
    .create();
  const db = database();
  try {
    await db.execute("drop table if exists `missing_sessions`");
    const response = await send(application, "/");
    assert.equal(response.status, 500);
  } finally {
    await db.close();
    await closeSessionPools();
  }
});
