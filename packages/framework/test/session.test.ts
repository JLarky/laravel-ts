// Session store, the session API, and the web-group behaviour in `tests/web.rs` and
// `tests/session_stores.rs`. Redis is not covered: `session/redis.rs` is not ported.
import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { EncryptCookies, withCookie, withoutCookie } from "../src/cookie/index.ts";
import { parseCookieHeader } from "../src/cookie/cookie.ts";
import { Application } from "../src/foundation/index.ts";
import { HttpError, json } from "../src/http/index.ts";
import type { Middleware } from "../src/http/pipeline.ts";
import { freezeTime, travel, unfreeze } from "../src/session/clock.ts";
import { Drivers, SessionBackend } from "../src/session/drivers.ts";
import { PreventRequestForgery } from "../src/session/forgery.ts";
import { StartSession } from "../src/session/middleware.ts";
import { back, currentSession, redirectTo } from "../src/session/request.ts";
import { ID_LENGTH, Session } from "../src/session/session.ts";
import { FileStore, Identity, MemoryStore, type SessionStore } from "../src/session/store.ts";
import { locked, plainCookie, rawCookie, send, withSession } from "./session-support.ts";

const HOUR = 3_600_000;

function fresh(): Session {
  return Session.start("a".repeat(ID_LENGTH), {}, "new");
}

function nextRequest(session: Session): Session {
  const saved = session.save();
  return Session.start(saved.id, saved.attributes, "existing");
}

test("dot notation, flash data, and session ids follow the Rust session", () => {
  const nested = fresh();
  nested.put("user.name", "Taylor");
  nested.put("cart.items", [1, 2]);
  assert.equal(nested.get("user.name"), "Taylor");
  assert.deepEqual(nested.get("user"), { name: "Taylor" });
  assert.equal(nested.get("cart.items.1"), 2);
  assert.equal(nested.has("cart.items.0"), true);

  const items = fresh();
  items.put("cart.items", [{ sku: "a", quantity: 1 }, { sku: "b", quantity: 1 }]);
  items.put("cart.items.1.quantity", 3);
  items.put("cart.items.2", { sku: "c", quantity: 1 });
  assert.deepEqual(items.get("cart.items"), [
    { sku: "a", quantity: 1 },
    { sku: "b", quantity: 3 },
    { sku: "c", quantity: 1 },
  ]);

  const pulled = fresh();
  pulled.put("cart.items", [1, 2, 3]);
  assert.equal(pulled.pull("cart.items.1"), 2);
  assert.equal(pulled.pull("cart.items.1"), undefined);
  assert.deepEqual(pulled.get("cart.items"), [1, null, 3]);

  const typed = fresh();
  typed.put("count", "3");
  assert.equal(typed.pull("count", (value) => typeof value === "number"), undefined);
  assert.equal(typed.get("count"), "3");

  const dropped = fresh();
  dropped.put("map", new Map([["a", 1]]));
  assert.equal(dropped.exists("map"), false);

  const flashed = fresh();
  flashed.flash("status", "Saved!");
  const afterFlash = nextRequest(flashed);
  assert.equal(afterFlash.get("status"), "Saved!");
  assert.equal(nextRequest(afterFlash).has("status"), false);

  const kept = fresh();
  kept.flash("status", "Saved!");
  const reflashed = nextRequest(kept);
  reflashed.reflash();
  assert.equal(nextRequest(reflashed).has("status"), true);

  const token = fresh();
  const previous = token.token();
  token.regenerateToken();
  assert.equal(previous.length, ID_LENGTH);
  assert.notEqual(token.token(), previous);

  const regenerated = fresh();
  regenerated.put("user", 1);
  const id = regenerated.id();
  regenerated.regenerate();
  assert.notEqual(regenerated.id(), id);
  assert.equal(regenerated.has("user"), true);
  assert.equal(regenerated.save().destroy, id);

  const flushed = fresh();
  flushed.put("a", 1);
  flushed.put("b", 2);
  flushed.forget("a");
  assert.equal(flushed.has("a"), false);
  assert.equal(flushed.has("b"), true);
  const csrf = flushed.token();
  flushed.flush();
  assert.deepEqual(flushed.all(), { _token: csrf });

  const present = fresh();
  present.put("nothing", null);
  assert.equal(present.exists("nothing"), true);
  assert.equal(present.has("nothing"), false);
  assert.equal(present.exists("missing"), false);

  const now = fresh();
  now.now("status", "Saved");
  assert.equal(now.get("status"), "Saved");
  assert.equal(nextRequest(now).has("status"), false);

  const selective = fresh();
  selective.flash("status", "Saved");
  selective.flash("other", "Gone");
  const keeping = nextRequest(selective);
  keeping.keep(["status"]);
  const afterKeep = nextRequest(keeping);
  assert.equal(afterKeep.has("status"), true);
  assert.equal(afterKeep.has("other"), false);

  const again = fresh();
  again.flash("status", "First");
  const secondFlash = nextRequest(again);
  secondFlash.flash("status", "Second");
  const third = nextRequest(secondFlash);
  assert.equal(third.get("status"), "Second");
  assert.equal(nextRequest(third).has("status"), false);

  const invalidated = fresh();
  invalidated.put("user", 1);
  const stored = invalidated.id();
  invalidated.invalidate();
  assert.notEqual(invalidated.id(), stored);
  assert.equal(invalidated.has("user"), false);
  assert.equal(invalidated.save().destroy, stored);

  const migrated = fresh();
  const original = migrated.id();
  migrated.regenerate();
  migrated.invalidate();
  migrated.invalidate();
  assert.equal(migrated.save().destroy, original);

  const shown = fresh();
  const inspect = (shown as unknown as Record<symbol, () => string>)[Symbol.for("nodejs.util.inspect.custom")];
  assert.equal(inspect?.call(shown).includes(shown.id()), false);
});

test("memory and file stores expire, destroy, and keep a whole payload", async () => {
  const memory = new MemoryStore();
  await memory.write("abc", "payload", HOUR, new Identity(), "new");
  assert.equal(await memory.read("abc", HOUR), "payload");
  freezeTime();
  try {
    await memory.write("later", "payload", HOUR, new Identity(), "new");
    travel(1);
    assert.equal(await memory.read("later", 0), undefined);
  } finally {
    unfreeze();
  }

  const expiring = new MemoryStore();
  freezeTime();
  try {
    await expiring.write("kept", "{}", HOUR, new Identity(), "new");
    await expiring.write("destroyed", "{}", HOUR, new Identity(), "new");
    await expiring.destroy("destroyed");
    assert.equal(await expiring.read("destroyed", HOUR), undefined);
    travel(1);
    await expiring.collectGarbage!(0);
    assert.equal(expiring.rows.size, 0);
  } finally {
    unfreeze();
  }

  const users = new MemoryStore();
  const user = (id: number) => new Identity(undefined, undefined, id);
  for (const [id, identity] of [
    ["current", user(7)],
    ["other", user(7)],
    ["someone", user(8)],
    ["guest", new Identity()],
  ] as const) {
    await users.write(id, "{}", HOUR, identity, "new");
  }
  await users.destroyOthers!(7, "current");
  assert.deepEqual([...users.rows.keys()].sort(), ["current", "guest", "someone"]);

  const directory = await mkdtemp(path.join(tmpdir(), "laravel-store-"));
  try {
    const files = new FileStore(directory);
    await files.write("abc", "payload", HOUR, new Identity(), "new");
    assert.equal(await files.read("abc", HOUR), "payload");
    await files.destroy("abc");
    await files.destroy("abc");
    assert.equal(await files.read("abc", HOUR), undefined);

    const payloads = ["one-whole-payload", "two-whole-payload"];
    await Promise.all(payloads.map((payload) => files.write("abc", payload, HOUR, new Identity(), "new")));
    const stored = await files.read("abc", HOUR);
    assert.ok(stored !== undefined && payloads.includes(stored));

    const past = new Date(Date.now() - 60_000);
    await writeFile(path.join(directory, ".gitignore"), "");
    await writeFile(path.join(directory, "expired"), "");
    await writeFile(path.join(directory, ".expired.1.2.tmp"), "");
    await utimes(path.join(directory, "expired"), past, past);
    await utimes(path.join(directory, ".expired.1.2.tmp"), past, past);
    await files.collectGarbage!(0);
    const names = await import("node:fs/promises").then((fs) => fs.readdir(directory));
    assert.ok(names.includes(".gitignore"));
    assert.equal(names.includes("expired"), false);
    assert.equal(names.includes(".expired.1.2.tmp"), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function web(driver: string, options: { files?: string; env?: string } = {}): Application {
  return Application.configure()
    .withConfig((config) => ({
      ...withSession(config, { driver, files: options.files, lottery: { wins: 0, outOf: 1 } }),
      env: options.env ?? config.env,
    }))
    .withRouting((routing) => {
      routing.web((route) => {
        route.post("/remember", async (_params, request) => {
          const body = await request.json() as { name?: string };
          const session = currentSession();
          session.put("name", body.name);
          session.flash("status", "Saved!");
          return redirectTo("/show");
        });
        route.get("/show", () => json({
          name: currentSession().get("name") ?? null,
          status: currentSession().get("status") ?? null,
        }));
        route.get("/id", () => new Response(currentSession().id()));
        route.post("/login", () => {
          const session = currentSession();
          session.regenerate();
          return new Response(session.id());
        });
        route.post("/logout-twice", () => {
          const session = currentSession();
          session.invalidate();
          session.invalidate();
          return new Response(null, { status: 200 });
        });
        route.post("/regenerate-then-logout", () => {
          const session = currentSession();
          session.regenerate();
          session.invalidate();
          return new Response(null, { status: 200 });
        });
        route.get("/previous", () => new Response(currentSession().previousUrl() ?? ""));
        route.post("/go-back", () => back());
        route.get("/has-session", () => new Response(String(true)));
        route.get("/cookie", () => new Response("set", { headers: { "set-cookie": "theme=dark; Path=/" } }));
        route.get("/theme", (_params, request) => {
          const theme = new Map(parseCookieHeader(request.headers.get("cookie"))).get("theme");
          return new Response(theme ?? "none");
        });
        route.get("/response-cookie", () => withCookie(new Response("set"), ["theme", "dark"]));
        route.get("/cookie-unusual", () => withCookie(new Response("set"), ["theme", "dark; café+"]));
        route.get("/forget", () => withoutCookie(new Response("deleted"), "theme"));
        route.get("/cookie-then-fail", () => {
          withCookie(new Response("discarded"), ["theme", "dark"]);
          throw new HttpError(422, "invalid");
        });
        route.post("/notes", (_params, request) => {
          const length = Number(new URL(request.url).searchParams.get("length") ?? "0");
          currentSession().flash("_old_input", { body: "x".repeat(length) });
          return new Response("saved");
        });
      });
      routing.api((route) => {
        route.get("/has-session", () => {
          try {
            currentSession();
            return new Response("true");
          } catch {
            return new Response("false");
          }
        });
        route.get("/remember", () => {
          currentSession().put("name", "Taylor");
          return new Response("remembered");
        });
      });
    })
    .create();
}

test("sessions persist, flash, expire, and stay inside the web group", locked(async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "laravel-sessions-"));
  try {
    for (const driver of ["memory", "file", "cookie"]) {
      const app = web(driver, { files: directory });
      const first = await send(app, "/remember", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Taylor" }),
      });
      const second = await send(app, "/show", { cookiesFrom: first });
      assert.deepEqual(await second.json(), { name: "Taylor", status: "Saved!" });
      const third = await send(app, "/show", { cookiesFrom: second });
      assert.deepEqual(await third.json(), { name: "Taylor", status: null });

      const unusual = await send(app, "/remember", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Café; ¿qué?" }),
      });
      assert.deepEqual(await (await send(app, "/show", { cookiesFrom: unusual })).json(), {
        name: "Café; ¿qué?",
        status: "Saved!",
      });

      const id = await send(app, "/id");
      const idText = await id.text();
      const same = await send(app, "/id", { cookiesFrom: id });
      assert.equal(await same.text(), idText);
      const login = await send(app, "/login", { method: "POST", cookiesFrom: same });
      const loginText = await login.text();
      assert.notEqual(loginText, idText);
      assert.equal(await (await send(app, "/id", { cookiesFrom: login })).text(), loginText);
    }

    const files = web("file", { files: directory });
    const login = await send(files, "/remember", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Taylor" }),
    });
    for (const path of ["/logout-twice", "/regenerate-then-logout"]) {
      await send(files, path, { method: "POST", cookiesFrom: login });
      assert.deepEqual(await (await send(files, "/show", { cookiesFrom: login })).json(), { name: null, status: null });
    }

    freezeTime();
    try {
      const expiring = web("memory");
      const saved = await send(expiring, "/remember", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Taylor" }),
      });
      travel(121 * 60 * 1000);
      const expired = await send(expiring, "/show", { cookiesFrom: saved });
      assert.equal((await expired.json() as { name: unknown }).name, null);
    } finally {
      unfreeze();
    }

    const memory = web("memory");
    assert.equal(await (await send(memory, "/has-session")).text(), "true");
    assert.equal(await (await send(memory, "/api/has-session")).text(), "false");
    const missing = await send(memory, "/api/remember");
    assert.equal(missing.status, 500);
    assert.match(await missing.text(), /only routes in the `web` group have one/);

    const firstPage = await send(memory, "/show");
    const previous = await send(memory, "/previous", { cookiesFrom: firstPage });
    assert.equal(await previous.text(), "http://localhost/show");
    const back = await send(memory, "/go-back", { method: "POST", cookiesFrom: previous });
    assert.equal(back.status, 302);
    assert.equal(back.headers.get("location"), "http://localhost/previous");

    for (const headers of [
      [["x-requested-with", "XMLHttpRequest"]],
      [["purpose", "prefetch"]],
      [["sec-purpose", "prefetch;prerender"]],
    ] as const) {
      const start = await send(memory, "/show");
      await send(memory, "/theme", { headers, cookiesFrom: start });
      assert.equal(await (await send(memory, "/previous", { cookiesFrom: start })).text(), "http://localhost/show");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}));

test("the cookie driver refuses an unencrypted session cookie and keeps a semicolon in the url", locked(async () => {
  const refused = Application.configure()
    .withConfig((config) => withSession(config, { driver: "cookie" }))
    .withRouting((routing) => {
      routing.web((route) => {
        route.get("/show", () => json({ name: currentSession().get("name") ?? null }));
      }, [EncryptCookies.except(["laravel_session"]), new StartSession(), new PreventRequestForgery()]);
    })
    .create();
  const forged = JSON.stringify({ id: "", data: { name: "Admin" }, expires: Number.MAX_SAFE_INTEGER });
  const response = await send(refused, "/show", { headers: { cookie: `laravel_session=${encodeURIComponent(forged)}` } });
  assert.equal(response.status, 500);
  assert.equal((await response.text()).includes("Admin"), false);

  const app = web("cookie");
  const first = await send(app, "/remember", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Taylor" }),
  });
  const visit = await send(app, "/show?x;y", { cookiesFrom: first });
  assert.deepEqual(await (await send(app, "/show", { cookiesFrom: visit })).json(), { name: "Taylor", status: null });
}));

test("encrypted cookies round-trip and plaintext test cookies are accepted", locked(async () => {
  const app = web("memory");
  for (const path of ["/cookie", "/response-cookie"]) {
    const response = await send(app, path);
    assert.notEqual(rawCookie(response, "theme"), "dark");
    assert.equal(plainCookie(response, "theme"), "dark");
    assert.equal(await (await send(app, "/theme", { cookiesFrom: response })).text(), "dark");
  }
  assert.equal(await (await send(app, "/theme", { headers: { cookie: "theme=dark" } })).text(), "none");

  const unusual = await send(app, "/cookie-unusual");
  assert.equal(await (await send(app, "/theme", { cookiesFrom: unusual })).text(), "dark; café+");

  const remembered = await send(app, "/remember", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Taylor" }),
  });
  const plain = plainCookie(remembered, "laravel_session");
  assert.ok(plain);
  const continued = await send(app, "/show", {
    plaintext: [["laravel_session", plain]],
    headers: { cookie: `laravel_session=${encodeURIComponent(plain)}` },
  });
  assert.deepEqual(await continued.json(), { name: "Taylor", status: "Saved!" });

  const forgotten = await send(app, "/forget");
  assert.ok(forgotten.headers.getSetCookie().some((header) => header.startsWith("theme=") && header.includes("Max-Age=0")));

  const failed = await send(app, "/cookie-then-fail");
  assert.equal(failed.status, 422);
  assert.equal(rawCookie(failed, "theme"), undefined);
}));

test("a custom store is used, and an unknown driver stops startup", async () => {
  const store = new MemoryStore();
  let writes = 0;
  const counting: SessionStore = {
    read: (id, lifetime) => store.read(id, lifetime),
    write: async (id, payload, lifetime, identity, write) => {
      writes += 1;
      await store.write(id, payload, lifetime, identity, write);
    },
    destroy: (id) => store.destroy(id),
  };
  const app = Application.configure()
    .withConfig((config) => withSession(config, { driver: "counting" }))
    .withServices((services) => {
      const drivers = new Drivers();
      drivers.extend("counting", async () => new SessionBackend(counting));
      services.instance(Drivers, drivers);
    })
    .withRouting((routing) => {
      routing.web((route) => {
        route.post("/remember", async (_params, request) => {
          const body = await request.json() as { name?: string };
          currentSession().put("name", body.name);
          currentSession().flash("status", "Saved!");
          return new Response("saved");
        });
        route.get("/show", () => json({
          name: currentSession().get("name") ?? null,
          status: currentSession().get("status") ?? null,
        }));
      });
    })
    .create();
  const first = await send(app, "/remember", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Taylor" }),
  });
  assert.deepEqual(await (await send(app, "/show", { cookiesFrom: first })).json(), { name: "Taylor", status: "Saved!" });
  assert.equal(writes, 2);

  assert.throws(
    () => Application.configure().withConfig((config) => withSession(config, { driver: "missing" })).create(),
    /the session driver `missing` isn't registered/,
  );
  assert.throws(
    () => Application.configure().withConfig((config) => withSession(config, { driver: "array" })).create(),
    /the in-memory driver is `memory`/,
  );
  assert.throws(
    () => Application.configure().withConfig((config) => withSession(config, { driver: "redis" })).create(),
    /redis/,
  );
});

test("a session factory that fails is tried again on the next request", locked(async () => {
  let attempts = 0;
  const app = Application.configure()
    .withConfig((config) => ({ ...withSession(config, { driver: "broken" }), debug: true }))
    .withServices((services) => {
      const drivers = new Drivers();
      drivers.extend("broken", () => {
        attempts += 1;
        throw new Error("session connection failed");
      });
      services.instance(Drivers, drivers);
    })
    .withRouting((routing) => {
      routing.web((route) => {
        route.get("/show", () => new Response("ok"));
      });
    })
    .create();
  for (let i = 0; i < 2; i++) {
    const response = await send(app, "/show", { headers: { accept: "application/json" } });
    assert.equal(response.status, 500);
    assert.match(await response.text(), /session connection failed/);
  }
  assert.equal(attempts, 2);
}));

test("an oversized cookie session fails in testing and is reported in production", locked(async () => {
  const testing = web("cookie", { env: "testing" });
  assert.equal((await send(testing, "/notes?length=1500", { method: "POST" })).status, 200);
  const tooBig = await send(testing, "/notes?length=2000", { method: "POST" });
  assert.equal(tooBig.status, 500);
  assert.ok(testing.reports.some((error) => error.includes("browsers ignore cookies over 4096 bytes")));

  const production = web("cookie", { env: "production" });
  assert.equal((await send(production, "/notes?length=2000", { method: "POST" })).status, 200);
  assert.ok(production.reports.some((error) => error.includes("browsers ignore cookies over 4096 bytes")));
}));

test("a request in flight during logout does not store the session again", locked(async () => {
  for (const driver of ["memory", "file"]) {
    const directory = await mkdtemp(path.join(tmpdir(), "laravel-inflight-"));
    let release!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const app = Application.configure()
      .withConfig((config) => withSession(config, { driver, files: directory }))
      .withRouting((routing) => {
        routing.web((route) => {
          route.post("/login", () => {
            const session = currentSession();
            session.put("user", 7);
            session.regenerate();
            return new Response(session.id());
          });
          route.get("/show", () => json({ user: currentSession().get("user") ?? null }));
          route.get("/slow", async () => {
            const id = currentSession().id();
            markStarted();
            await gate;
            return new Response(id);
          });
          route.post("/logout", () => {
            currentSession().invalidate();
            return new Response(null, { status: 200 });
          });
        });
      })
      .create();
    try {
      const login = await send(app, "/login", { method: "POST" });
      assert.deepEqual(await (await send(app, "/show", { cookiesFrom: login })).json(), { user: 7 });
      const slowPromise = send(app, "/slow", { cookiesFrom: login });
      await started;
      await send(app, "/logout", { method: "POST", cookiesFrom: login });
      release();
      const slow = await slowPromise;
      assert.equal(await slow.text(), await login.text());
      assert.deepEqual(await (await send(app, "/show", { cookiesFrom: slow })).json(), { user: null });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}));
