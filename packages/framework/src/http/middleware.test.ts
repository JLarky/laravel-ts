import assert from "node:assert/strict";
import { test } from "node:test";
import { App, Context } from "../foundation/context.ts";
import type { AppConfig } from "../foundation/config.ts";
import { currentRoute, json } from "./index.ts";
import { httpHandler } from "./middleware.ts";
import { resembles } from "./middleware/cors.ts";
import { apiMiddleware, globalMiddleware, webMiddleware } from "./middleware/groups.ts";
import { hostOf } from "./middleware/hosts.ts";
import { ConvertEmptyStringsToNull, TrimStrings } from "./middleware/input.ts";
import { LimitBody } from "./middleware/limits.ts";
import { SpoofMethods } from "./middleware/spoofing.ts";
import { compileMiddleware, type Middleware, type Next } from "./pipeline.ts";
import { HttpError } from "./response.ts";
import { Router } from "./router.ts";
import { NO_INPUT, type RequestState } from "./state.ts";

const requestApp = new App({
  env: "production",
  url: "http://localhost",
  debug: false,
  key: undefined,
  database: {},
  host: "0.0.0.0",
  port: 8000,
} satisfies AppConfig);

/** The kernel binds the request on the context; these tests do the same so `currentRoute` can see it. */
function inRequest<T>(state: RequestState, fn: () => T): T {
  const context = Context.create(requestApp, undefined);
  context.setHttpState(state);
  return context.scope(fn);
}

function stateFor(request: Request, env = "production"): RequestState {
  const url = new URL(request.url);
  return {
    fetch: request,
    method: request.method,
    pathname: url.pathname.replace(/\/+$/, "") || "/",
    origin: `http://${url.host}`,
    query: url.search.slice(1),
    requestId: "req",
    input: NO_INPUT,
    env,
    appUrl: "http://localhost",
    debug: false,
  };
}

test("global, api, and web groups match Rust's default middleware config", () => {
  assert.deepEqual(globalMiddleware().names(), [
    "SecurityHeaders",
    "TrustHosts",
    "HandleCors",
    "SpoofMethods",
    "TrimStrings",
    "ConvertEmptyStringsToNull",
  ]);
  assert.equal(apiMiddleware.isEmpty, true);
  assert.deepEqual(apiMiddleware.names(), []);
  assert.deepEqual(webMiddleware.names(), ["EncryptCookies", "StartSession", "PreventRequestForgery"]);
});

test("a compiled pipeline runs outer middleware first and is reused", async () => {
  const seen: string[] = [];
  const layer = (name: string): Middleware => ({
    name,
    async handle(_request, next) {
      seen.push(`${name}:in`);
      const response = await next(_request);
      seen.push(`${name}:out`);
      return response;
    },
  });
  const run = compileMiddleware([layer("SecurityHeaders"), layer("TrustHosts")], async () => new Response("ok"));
  const state = stateFor(new Request("http://localhost/up"));
  assert.equal(await (await run(state)).text(), "ok");
  assert.equal(await (await run(state)).text(), "ok");
  assert.deepEqual(seen, [
    "SecurityHeaders:in", "TrustHosts:in", "TrustHosts:out", "SecurityHeaders:out",
    "SecurityHeaders:in", "TrustHosts:in", "TrustHosts:out", "SecurityHeaders:out",
  ]);
});

test("middleware errors are rendered for the middleware that threw, then outer layers still run", async () => {
  const layer: Middleware = {
    name: "TrustHosts",
    async handle() {
      throw new HttpError(400, "Bad request.");
    },
  };
  const outer: Middleware = {
    name: "SecurityHeaders",
    async handle(request, next) {
      const response = await next(request);
      response.headers.set("x-frame-options", "SAMEORIGIN");
      return response;
    },
  };
  const run = compileMiddleware([outer, layer], async () => new Response("nope"));
  const response = await run(stateFor(new Request("http://localhost/up", {
    headers: { accept: "application/json" },
  })));
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("x-frame-options"), "SAMEORIGIN");
  assert.deepEqual(await response.json(), { message: "Bad request." });
});

test("host and CORS path helpers follow Rust", () => {
  assert.equal(hostOf("https://example.com:8443/path"), "example.com");
  assert.equal(hostOf("example.com"), "example.com");
  assert.equal(hostOf("http://[::1]:8000"), "[::1]");
  assert.equal(resembles("api/v1/chirps", "api/*"), true);
  assert.equal(resembles("up", "api/*"), false);
  assert.equal(resembles("api", "api/*"), false);
  assert.equal(resembles("evilexample.com", "*.example.com"), false);
});

test("TrimStrings then ConvertEmptyStringsToNull transform nested input and skip excepted fields", () => {
  const input = {
    name: "  Taylor  ",
    password: "  secret  ",
    empty: "   ",
    tags: [" a ", ""],
    user: { bio: " hi " },
    secret: " s ",
  };
  TrimStrings.except(["secret"]).transform(input);
  new ConvertEmptyStringsToNull().transform(input);
  assert.deepEqual(input, {
    name: "Taylor",
    password: "  secret  ",
    empty: null,
    tags: ["a", null],
    user: { bio: "hi" },
    secret: " s ",
  });

  const kept = { kept: "", nulled: "" };
  ConvertEmptyStringsToNull.except(["kept"]).transform(kept);
  assert.deepEqual(kept, { kept: "", nulled: null });
});

test("body transforms on a GET register and do not read the body", async () => {
  const request = new Request("http://localhost/up");
  const state = stateFor(request);
  const trim = new TrimStrings();
  const convert = new ConvertEmptyStringsToNull();
  const response = await trim.handle(state, (current) => convert.handle(current, async (after) => {
    assert.equal(after.fetch.bodyUsed, false);
    assert.equal(after.transforms?.length, 2);
    assert.deepEqual(Object.keys(after.input), []);
    const sample = { name: "  A  ", blank: " " };
    for (const transform of after.transforms ?? []) transform(sample);
    assert.deepEqual(sample, { name: "A", blank: null });
    return new Response(null);
  }));
  assert.equal(response.status, 200);
  assert.equal(request.bodyUsed, false);
});

test("SpoofMethods ignores non-POST requests and honors header, body, and query on POST", async () => {
  const spoof = new SpoofMethods();
  const get = stateFor(new Request("http://localhost/up"));
  await spoof.handle(get, async (current) => {
    assert.equal(current.method, "GET");
    assert.equal(current.fetch.bodyUsed, false);
    return new Response(null);
  });

  const header = stateFor(new Request("http://localhost/up", {
    method: "POST",
    headers: { "x-http-method-override": "patch" },
    body: "_method=DELETE",
  }));
  await spoof.handle(header, async (current) => {
    assert.equal(current.method, "PATCH");
    assert.equal(current.fetch.bodyUsed, false);
    return new Response(null);
  });

  const ignored = stateFor(new Request("http://localhost/up?_method=DELETE", {
    method: "POST",
    headers: { "x-http-method-override": "NOPE" },
  }));
  await spoof.handle(ignored, async (current) => {
    assert.equal(current.method, "POST");
    return new Response(null);
  });

  const form = "_method=DELETE&name=Ada";
  const posted = stateFor(new Request("http://localhost/up?_method=PUT", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "content-length": String(form.length),
    },
    body: form,
  }));
  await spoof.handle(posted, async (current) => {
    assert.equal(current.method, "DELETE");
    return new Response(null);
  });

  const query = stateFor(new Request("http://localhost/up?_method=put", { method: "POST" }));
  await spoof.handle(query, async (current) => {
    assert.equal(current.method, "PUT");
    return new Response(null);
  });
});

test("route middleware runs after the route is recorded, and the web group stays off api routes", async () => {
  const seen: string[] = [];
  const originals = [webMiddleware.entries[0], webMiddleware.entries[1], webMiddleware.entries[2]];
  const restored = originals.map((entry) => entry.handle.bind(entry));
  for (const entry of originals) {
    entry.handle = async (request, next: Next) => {
      seen.push(entry.name);
      return next(request);
    };
  }

  try {
    const router = new Router();
    const web = new Router("", false, router, "web");
    const guard: Middleware = {
      name: "EnsureLocal",
      async handle(request, next) {
        seen.push("route");
        assert.equal(currentRoute()?.pattern, "/widgets/{widget}");
        assert.deepEqual(currentRoute()?.params, [["widget", "7"]]);
        return next(request);
      },
    };
    web.get("/widgets/{widget}", () => json({ ok: true })).middleware(guard);

    const api = new Router("/api/v1", true, router);
    api.get("/chirps/{chirp}", () => {
      seen.push("api-handler");
      assert.equal(currentRoute()?.pattern, "/api/v1/chirps/{chirp}");
      return json({ id: currentRoute()?.params[0]?.[1] });
    });

    const handle = httpHandler((state) => router.dispatch(state));

    const widgetState = stateFor(new Request("http://localhost/widgets/7"));
    const widget = await inRequest(widgetState, () => handle(widgetState));
    assert.equal(widget.status, 200);
    assert.deepEqual(seen, ["EncryptCookies", "StartSession", "PreventRequestForgery", "route"]);

    seen.length = 0;
    const chirpState = stateFor(new Request("http://localhost/api/v1/chirps/4"));
    const chirp = await inRequest(chirpState, () => handle(chirpState));
    assert.deepEqual(await chirp.json(), { id: "4" });
    assert.deepEqual(seen, ["api-handler"]);
    assert.equal(chirp.headers.get("x-frame-options"), "SAMEORIGIN");
    assert.equal(chirp.headers.get("access-control-allow-origin"), "*");
  } finally {
    originals.forEach((entry, index) => {
      entry.handle = restored[index];
    });
  }
});

test("a matched route is recorded before a 413, and route limits replace the default", async () => {
  const router = new Router();
  let handlerRan = false;
  router.get("/chirps/{chirp}", () => {
    handlerRan = true;
    return json({ ok: true });
  }).middleware(LimitBody.bytes(10));

  const request = new Request("http://localhost/chirps/1", {
    headers: { "content-length": "11", accept: "application/json" },
  });
  const state = stateFor(request);
  const response = await router.dispatch(state);
  assert.equal(response.status, 413);
  assert.equal(handlerRan, false);
  assert.equal(state.route?.pattern, "/chirps/{chirp}");
  assert.deepEqual(await response.json(), { message: "The POST data is too large." });
});

test("SpoofMethods runs before routing and only rewrites POST into PUT, PATCH, or DELETE", async () => {
  const seen: string[] = [];
  const stack = httpHandler(async (state) => {
    seen.push(state.method);
    return new Response(null);
  });

  const spoofedState = stateFor(new Request("http://localhost/up", {
    method: "POST",
    headers: { "x-http-method-override": "DELETE" },
  }), "testing");
  const spoofed = await stack(spoofedState);
  assert.equal(spoofed.status, 200);
  assert.deepEqual(seen, ["DELETE"]);

  // GET is not a spoofable target, so the POST still reaches dispatch as POST.
  seen.length = 0;
  const router = new Router();
  router.get("/up", () => new Response("up"));
  const routed = httpHandler((state) => router.dispatch(state));
  const notGetState = stateFor(new Request("http://localhost/up", {
    method: "POST",
    headers: { "x-http-method-override": "GET" },
  }), "testing");
  const notGet = await routed(notGetState);
  assert.equal(notGet.status, 405);
  assert.equal(notGet.headers.get("allow"), "GET,HEAD");
});
