import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { Application, Routing, type AppConfig } from "../foundation/index.ts";
import { currentRequest, HttpError, json } from "./index.ts";

class FakeModel {
  static readonly lookups: string[] = [];
  readonly id: number;

  constructor(id: number) {
    this.id = id;
  }

  static async resolveRouteBinding(value: string): Promise<FakeModel | null> {
    this.lookups.push(value);
    await delay(0);
    assert.ok(currentRequest());
    if (value === "broken") throw new Error("database credentials should stay private");
    return value === "1" ? new this(1) : null;
  }

  toJSON() {
    return { id: this.id, text: "hello 🐦" };
  }
}

function fixture(env = "production", url = "http://localhost") {
  const routing = new Routing()
    .api((route) => {
      route.get("/chirps/{chirp}", ({ chirp }: { chirp: FakeModel }) => json(chirp)).bind("chirp", FakeModel);
      route.get("/chirps/latest", () => json({ latest: true }));
      route.get("/abort", () => { throw new HttpError(503, "Try again later"); });
      route.get("/page", async (_, request) => {
        const page = new URL(request.url).searchParams.get("page");
        await delay(page === "1" ? 15 : 0);
        return json({ page, current: currentRequest()?.url });
      });
    })
    .apiPrefix("/api/v1")
    .routes((route) => {
      route.get("/up", () => new Response(null, { headers: { "x-frame-options": "DENY" } }));
    });
  const config: AppConfig = { env, url, debug: false, key: undefined, database: {}, host: "0.0.0.0", port: 8000 };
  return new Application(config, routing.build()).handle;
}

const request = (path: string, init?: RequestInit) => new Request(`http://localhost${path}`, init);

test("API prefix, static route priority, decoded model binding, and JSON serialization", async () => {
  const handle = fixture();
  const response = await handle(request("/api/v1/chirps/%31/?page=3"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json");
  const payload = await response.text();
  assert.equal(response.headers.get("content-length"), String(new TextEncoder().encode(payload).length));
  assert.deepEqual(JSON.parse(payload), { id: 1, text: "hello 🐦" });
  assert.equal(FakeModel.lookups.at(-1), "1");
  assert.deepEqual(await (await handle(request("/api/v1/chirps/latest"))).json(), { latest: true });
});

test("a route model is extracted once per request and the handler receives a clone", async () => {
  let lookups = 0;
  class Once {
    id: number;
    constructor(id: number) {
      this.id = id;
    }
    static async resolveRouteBinding(value: string): Promise<Once | null> {
      lookups += 1;
      return value === "4" ? new this(4) : null;
    }
    toJSON() {
      return { id: this.id };
    }
  }
  const routing = new Routing()
    .api((route) => {
      route.get("/chirps/{chirp}", ({ chirp }: { chirp: Once }) => {
        chirp.id = 0;
        return json(chirp);
      }).bind("chirp", Once);
    })
    .apiPrefix("/api/v1");
  const handle = new Application(
    { env: "production", url: "http://localhost", debug: false, key: undefined, database: {}, host: "0.0.0.0", port: 8000 },
    routing.build(),
  ).handle;
  const response = await handle(request("/api/v1/chirps/4"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.deepEqual(await response.json(), { id: 0 });
  assert.equal(lookups, 1);
  assert.equal((await handle(request("/api/v1/chirps/4"))).status, 200);
  assert.equal(lookups, 2);
});

test("concurrent bindings keep each request's model", async () => {
  class Item {
    readonly id: number;
    constructor(id: number) {
      this.id = id;
    }
    static async resolveRouteBinding(value: string): Promise<Item | null> {
      await delay(1);
      return new this(Number(value));
    }
    toJSON() {
      return { id: this.id };
    }
  }
  const routing = new Routing()
    .api((route) => {
      route.get("/items/{item}", ({ item }: { item: Item }) => json(item)).bind("item", Item);
    })
    .apiPrefix("/api/v1");
  const handle = new Application(
    { env: "production", url: "http://localhost", debug: false, key: undefined, database: {}, host: "0.0.0.0", port: 8000 },
    routing.build(),
  ).handle;
  const responses = await Promise.all([1, 2, 3, 4].map((id) => handle(request(`/api/v1/items/${id}`))));
  const bodies = await Promise.all(responses.map((response) => response.json()));
  assert.deepEqual(bodies, [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
});

test("binding misses and failures render JSON on a matched API route in production", async () => {
  const handle = fixture();
  const missing = await handle(request("/api/v1/chirps/999", { headers: { accept: "text/html" } }));
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { message: "Not Found" });
  assert.equal(missing.headers.get("x-content-type-options"), "nosniff");
  assert.equal(missing.headers.get("access-control-allow-origin"), "*");

  const broken = await handle(request("/api/v1/chirps/broken"));
  assert.equal(broken.status, 500);
  assert.deepEqual(await broken.json(), { message: "Server Error" });

  const intentional = await handle(request("/api/v1/abort"));
  assert.equal(intentional.status, 503);
  assert.deepEqual(await intentional.json(), { message: "Try again later" });
});

test("unmatched paths, malformed parameters, and method errors negotiate their response", async () => {
  const handle = fixture();
  const headers = { accept: "text/html;q=0.1, application/vnd.api+json" };
  for (const path of ["/api/chirps/1", "/api/v1/chirps/1/extra", "/api/v1/chirps/%FF"]) {
    const response = await handle(request(path, { headers }));
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { message: "Not Found" });
  }

  const html = await handle(request("/api/v1/unknown", { headers: { accept: "text/html" } }));
  assert.equal(html.status, 404);
  assert.equal(html.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(await html.text(), /Not Found/);

  const mismatch = await handle(request("/up", { method: "POST", headers }));
  assert.equal(mismatch.status, 405);
  assert.equal(mismatch.headers.get("allow"), "GET,HEAD");
  assert.deepEqual(await mismatch.json(), { message: "Method Not Allowed" });
});

test("security headers, request IDs, trusted hosts, and HEAD responses", async () => {
  const handle = fixture();
  const up = await handle(request("/up", { headers: { "x-request-id": "load-balancer:123" } }));
  assert.equal(up.status, 200);
  assert.equal(up.headers.get("x-request-id"), "load-balancer:123");
  assert.equal(up.headers.get("x-frame-options"), "DENY");
  assert.equal(up.headers.get("x-content-type-options"), "nosniff");
  assert.equal(up.headers.get("access-control-allow-origin"), null);

  const head = await handle(request("/api/v1/chirps/1", {
    method: "HEAD",
    headers: { "x-request-id": "bad id" },
  }));
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), "application/json");
  assert.equal(head.headers.get("x-frame-options"), "SAMEORIGIN");
  assert.match(head.headers.get("x-request-id") ?? "", /^[0-9a-f]{32}$/);
  assert.equal(await head.text(), "");

  const rejected = await handle(new Request("http://example.test/api/v1/chirps/1", {
    headers: { accept: "application/json", "x-forwarded-host": "localhost" },
  }));
  assert.equal(rejected.status, 400);
  assert.equal(rejected.headers.get("access-control-allow-origin"), null);
  assert.deepEqual(await rejected.json(), { message: "Bad request." });
  assert.equal((await handle(new Request("http://sub.localhost/up"))).status, 200);
  assert.equal((await fixture("testing")(new Request("http://example.test/up"))).status, 200);
});

test("CORS preflights bypass routing and plain OPTIONS returns Allow", async () => {
  const handle = fixture();
  const preflight = await handle(request("/api/v1/unknown", {
    method: "OPTIONS",
    headers: {
      "origin": "https://client.test",
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization, x-example",
    },
  }));
  assert.equal(preflight.status, 200);
  assert.equal(await preflight.text(), "");
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  assert.equal(preflight.headers.get("access-control-allow-methods"), "POST");
  assert.equal(preflight.headers.get("access-control-allow-headers"), "authorization, x-example");
  // tower-http's vary for mirrored methods/headers; `AllowOrigin::any()` is constant, so no `origin`.
  assert.equal(preflight.headers.get("vary"), "access-control-request-method, access-control-request-headers");

  const plain = await handle(request("/api/v1/chirps/1", { method: "OPTIONS" }));
  assert.equal(plain.status, 200);
  assert.equal(plain.headers.get("allow"), "GET,HEAD");
  assert.equal(plain.headers.get("access-control-allow-methods"), null);
});

test("declared body limits run before binding", async () => {
  const handle = fixture();
  const headers = { "content-length": "2097153", "accept": "application/json" };
  const response = await handle(request("/api/v1/chirps/1", { headers }));
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { message: "The POST data is too large." });

  const multipart = await handle(request("/api/v1/chirps/1", {
    headers: { ...headers, "content-type": "multipart/form-data; boundary=test" },
  }));
  assert.equal(multipart.status, 200);
});

test("request context keeps concurrent pagination URLs separate", async () => {
  const handle = fixture();
  const [first, second] = await Promise.all(["1", "2"].map(async (page) => {
    const response = await handle(request(`/api/v1/page/?page=${page}`, {
      headers: { "x-forwarded-host": "ignored.test" },
    }));
    return response.json();
  }));
  assert.deepEqual(first, { page: "1", current: "http://localhost/api/v1/page?page=1" });
  assert.deepEqual(second, { page: "2", current: "http://localhost/api/v1/page?page=2" });
  assert.equal(currentRequest(), undefined);
});

test("only framework errors choose the response status", async () => {
  const { renderError } = await import("./response.ts");
  const { AppError } = await import("../storage/app-error.ts");
  const request = new Request("http://localhost/x", { headers: { accept: "application/json" } });
  const foreign = Object.assign(new Error("upstream said 404"), { status: 404 });
  assert.equal(renderError(foreign, request, true, false).status, 500);
  assert.equal(renderError(new AppError(403, undefined, "nope"), request, true, false).status, 403);
});
