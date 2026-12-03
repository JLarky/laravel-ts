import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseManager, defaultConnection, manager } from "../src/db/manager.ts";
import { db } from "../src/db/index.ts";
import { usingDefault } from "../src/db/scope.ts";
import { routingState } from "../src/db/routing.ts";
import { Application, Routing } from "../src/foundation/index.ts";
import { App, Context, addContextValue } from "../src/foundation/context.ts";
import { Services } from "../src/foundation/container.ts";
import type { AppConfig } from "../src/foundation/config.ts";

const config: AppConfig = {
  env: "production",
  url: "http://localhost",
  debug: false,
  key: undefined,
  database: {},
  host: "0.0.0.0",
  port: 8000,
};

test("Context.current is a new handle on one shared state, and undefined outside a scope", () => {
  assert.equal(Context.current(), undefined);
  const context = Context.create(new App(config), undefined);
  context.scope(() => {
    const a = Context.current()!;
    const b = Context.current()!;
    assert.notEqual(a, b, "each call is its own handle, as a clone of Rust's Context is");
    assert.equal(a.databaseRouting(1), b.databaseRouting(1), "clones share the routing states");
    assert.equal(a.values(), b.values());
    assert.equal(a.isRequest(), false);
    assert.equal(a.origin(), "http://localhost", "outside a request the origin is app.url");
  });
});

test("services: instances and singletons are built, transients are not", async () => {
  class Instance {}
  class Single {}
  class Transient {}
  const services = new Services();
  const instance = new Instance();
  let builds = 0;
  services.instance(Instance, instance);
  services.singleton(Single, () => (builds++, new Single()));
  services.transient(Transient, () => new Transient());

  assert.equal(services.built(Instance), instance);
  assert.equal(services.built(Single), undefined, "a singleton isn't built until something resolves it");
  const first = await services.resolve(Single);
  assert.equal(services.built(Single), first);
  assert.equal(await services.resolve(Single), first);
  assert.equal(builds, 1);
  assert.equal(services.built(Transient), undefined, "`built` never builds a transient");
  assert.notEqual(await services.resolve(Transient), await services.resolve(Transient));
  assert.equal(services.isRegistered(Transient), true);
  await assert.rejects(services.resolve(class Missing {}), /no `Missing` service/);
});

test("a request gets its context: the request's head, the booted manager, and context values", async () => {
  const seen: Record<string, unknown> = {};
  const routing = new Routing().routes((route) => {
    route.get("/probe", () => {
      const context = Context.expect("probe");
      const request = context.request()!;
      addContextValue("tenant", "acme");
      seen.isRequest = context.isRequest();
      seen.path = request.path;
      seen.query = request.query;
      seen.origin = request.origin;
      seen.referer = request.referer;
      seen.socket = request.broadcastSocket;
      seen.cloud = request.cloudRequestId;
      seen.inertia = request.inertiaVisit;
      seen.manager = manager();
      seen.connection = defaultConnection();
      seen.routing = routingState(db.id);
      seen.value = Context.current()!.values().logged.get("tenant");
      return new Response("ok");
    });
  });
  const app = new Application(config, routing.build());
  const response = await app.handle(
    new Request("http://localhost/probe/?page=2", {
      headers: { referer: "http://r", "x-socket-id": "s1", "cloud-request-id": "c1", "x-inertia": "true" },
    }),
  );
  assert.equal(await response.text(), "ok");
  assert.equal(seen.isRequest, true);
  assert.equal(seen.path, "/probe", "the path is the trimmed one");
  assert.equal(seen.query, "page=2");
  assert.equal(seen.origin, "http://localhost");
  assert.equal(seen.referer, "http://r");
  assert.equal(seen.socket, "s1");
  assert.equal(seen.cloud, "c1");
  assert.equal(seen.inertia, true);
  assert.ok(seen.manager instanceof DatabaseManager, "boot built the manager the db layer resolves");
  assert.equal(seen.connection, db, "`db::default_connection()` goes through the manager");
  assert.ok(seen.routing, "a request has routing state");
  assert.equal(seen.value, "acme");
  assert.equal(Context.current(), undefined, "the context ends with the request");
});

test("using_connection changes the default name inside its scope and an unknown name fails the lookup", () => {
  const context = Context.create(new App(config), undefined);
  context.app().services.instance(DatabaseManager, new DatabaseManager([db], db.name));
  context.scope(() => {
    assert.equal(defaultConnection(), db);
    usingDefault(1, "reporting", () => {
      assert.throws(() => defaultConnection(), /database connection `reporting` isn't defined/);
    });
    assert.equal(defaultConnection(), db);
  });
});
