// Ports of Laravel Rust's own kernel and logging tests for this slice
// (`laravel-rust-0.1.4/src/foundation/logging.rs`, `foundation/kernel.rs`):
// the request span's field set, the channel level filtering that retains work
// spans while dropping the request line, and the request line's status and
// duration recording.
//
// Run on every runtime:  node --test test/ | bun test test/ | deno test -A --no-check test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { Application, Routing, type AppConfig } from "../src/foundation/index.ts";
import { json } from "../src/http/index.ts";
import { buildSubscriber, loggingFromEnv, type LineWriter } from "../src/foundation/logging.ts";
import {
  addContextValue,
  currentRequestSpan,
  DisplayValue,
  emitEvent,
  httpMethod,
  setSubscriber,
  type Span,
} from "../src/foundation/telemetry.ts";

const config: AppConfig = {
  env: "production",
  url: "http://localhost",
  debug: false,
  key: undefined,
  database: {},
  host: "0.0.0.0",
  port: 8000,
};

const seen: Span[] = [];

/** A route model that resolves nothing, so binding misses the way `FakeModel`'s does. */
class MissingChirp {
  static async resolveRouteBinding(): Promise<MissingChirp | null> {
    return null;
  }
}

/** An application whose handlers capture the request span and can emit events. */
function fixture(env = "production") {
  const routing = new Routing()
    .api((route) => {
      route.get("/chirps/{chirp}", () => {
        seen.push(currentRequestSpan()!);
        return Response.json({ ok: true });
      });
      route.get("/missing/{chirp}", () => Response.json({ ok: true })).bind("chirp", MissingChirp);
      route.get("/warns", () => {
        emitEvent("warn", "app::tests", [], "the card was declined");
        return Response.json({ ok: true });
      });
      route.get("/slow-body", () => new Response(new Uint8Array(1024)));
    })
    .apiPrefix("/api/v1")
    .routes((route) => {
      route.get("/up", () => {
        seen.push(currentRequestSpan()!);
        return new Response(null, { status: 200 });
      });
    });
  return new Application({ ...config, env }, routing.build()).handle;
}

const request = (path: string, init?: RequestInit) => new Request(`http://localhost${path}`, init);

/** Install a logger whose channels write into `lines`, as Rust's tests install a `Lines` writer. */
function captureLogs(env: Record<string, string | undefined>, lines: string[]): () => void {
  const subscriber = buildSubscriber(loggingFromEnv(env), (): LineWriter => (line) => lines.push(line.trimEnd()));
  setSubscriber(subscriber);
  return () => setSubscriber(undefined);
}

test("LOG_LEVEL parsing: aliases, RUST_LOG precedence, and filters that aren't levels are invalid", () => {
  assert.equal(loggingFromEnv({ LOG_LEVEL: "warning" }).level, "warn");
  assert.equal(loggingFromEnv({ LOG_LEVEL: "notice" }).level, "info");
  assert.equal(loggingFromEnv({ RUST_LOG: "debug", LOG_LEVEL: "warn" }).level, "debug");
  assert.equal(loggingFromEnv({ LOG_LEVEL: "info ,my_app=debug" }).level, "info,my_app=debug");
  assert.throws(() => loggingFromEnv({ LOG_LEVEL: "verbose" }));
  assert.throws(() => loggingFromEnv({ LOG_CHANNEL: "daily, slack" }));
  assert.deepEqual(loggingFromEnv({ LOG_CHANNEL: "daily, stderr," }).channels.map((c) => c.destination), ["daily", "stderr"]);
  assert.deepEqual(
    loggingFromEnv({ LOG_CHANNEL: "stderr,daily", LOG_LEVEL: "debug", LOG_DAILY_LEVEL: "warn" }).channels
      .map((channel) => ({ destination: channel.destination, level: channel.level })),
    [{ destination: "stderr", level: undefined }, { destination: "daily", level: "warn" }],
  );
});

test("http_method maps standard methods and names non-standard ones HTTP", () => {
  assert.deepEqual(httpMethod("GET"), { attribute: "GET", original: null, name: "GET" });
  assert.deepEqual(httpMethod("PURGE"), { attribute: "_OTHER", original: "PURGE", name: "HTTP" });
});

test("the request span carries kernel.rs's fields, with Empty recorded later", async () => {
  const handle = fixture();
  const response = await handle(request("/api/v1/chirps/7"));
  await response.text();

  const span = seen.at(-1)!;
  assert.deepEqual([...span.fields.keys()], [
    "id", "method", "path", "route",
    "otel.name", "otel.kind", "otel.status_code",
    "http.request.method", "http.request.method_original",
    "http.route", "http.response.status_code",
    "url.path", "url.scheme",
  ]);
  const id = span.fields.get("id");
  assert.ok(id instanceof DisplayValue, "the request's ID is a Display value, as `%id` records it");
  assert.match(id.text, /^[0-9a-f]{32}$/);
  assert.equal((span.fields.get("method") as DisplayValue).text, "GET");
  assert.equal((span.fields.get("path") as DisplayValue).text, "/api/v1/chirps/7");
  assert.equal(span.fields.get("route"), "/api/v1/chirps/{chirp}");
  assert.equal(span.fields.get("http.route"), "/api/v1/chirps/{chirp}");
  assert.equal(span.fields.get("otel.name"), "GET");
  assert.equal(span.fields.get("otel.kind"), "server");
  assert.equal(span.fields.get("otel.status_code"), undefined);
  assert.equal(span.fields.get("http.request.method"), "GET");
  assert.equal(span.fields.get("http.request.method_original"), undefined);
  assert.equal((span.fields.get("url.path") as DisplayValue).text, "/api/v1/chirps/7");
  assert.equal(span.fields.get("url.scheme"), "http");
  // The status is recorded after the response, once the handler has answered.
  assert.equal(span.fields.get("http.response.status_code"), 200);
});

test("an incoming request ID is kept, as RequestId::of keeps a reasonable one", async () => {
  const handle = fixture();
  const response = await handle(request("/up", { headers: { "x-request-id": "load-balancer:123" } }));
  await response.text();
  assert.equal((seen.at(-1)!.fields.get("id") as DisplayValue).text, "load-balancer:123");
  assert.equal(response.headers.get("x-request-id"), "load-balancer:123");
});

test("a warning channel retains the work span but drops the info request line", async () => {
  const lines: string[] = [];
  const restore = captureLogs({ LOG_CHANNEL: "stderr", LOG_LEVEL: "warning" }, lines);
  try {
    const handle = fixture();

    // A normal 200: the request line is debug in production, so nothing is written.
    await (await handle(request("/api/v1/chirps/1"))).text();
    assert.equal(lines.length, 0);

    // A warning inside the request: the span was retained at creation, so the line
    // carries the request's fields, including the route recorded after routing.
    await (await handle(request("/api/v1/warns"))).text();
    assert.equal(lines.length, 1);
    assert.match(
      lines[0],
      /^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z  WARN request\{id=[0-9a-f]{32} method=GET path=\/api\/v1\/warns route="\/api\/v1\/warns"\}: app::tests: the card was declined$/,
    );
  } finally {
    restore();
  }
});

test("nothing is written at info level in production either, matching Rust's access-log choice", async () => {
  const lines: string[] = [];
  const restore = captureLogs({ LOG_LEVEL: "info" }, lines);
  try {
    const handle = fixture();
    await (await handle(request("/api/v1/chirps/1"))).text();
    await (await handle(request("/nope"))).text();
    assert.equal(lines.length, 0);
  } finally {
    restore();
  }
});

test("a local request writes its line at info level", async () => {
  const lines: string[] = [];
  const restore = captureLogs({ LOG_LEVEL: "info" }, lines);
  try {
    const handle = fixture("local");
    await (await handle(request("/up"))).text();
    assert.equal(lines.length, 1);
    assert.match(
      lines[0],
      / INFO request\{id=[0-9a-f]{32} method=GET path=\/up route="\/up"\}: laravel::request: status=200 duration_ms=[\d.]+ GET \/up 200 [\d.]+ms$/,
    );
  } finally {
    restore();
  }
});

test("the request line records the response's status and the request's duration", async () => {
  const lines: string[] = [];
  const restore = captureLogs({ LOG_LEVEL: "debug" }, lines);
  try {
    const handle = fixture();
    await (await handle(request("/up"))).text();
    await (await handle(request("/nope"))).text();
    await (await handle(request("/api/v1/missing/999"))).text();
    assert.equal(lines.length, 3);

    const up = lines.find((line) => line.includes("GET /up 200"))!;
    assert.match(up, / DEBUG request\{id=[0-9a-f]{32} method=GET path=\/up route="\/up"\}: laravel::request: status=200 duration_ms=[\d.]+ GET \/up 200 [\d.]+ms$/);
    assert.equal(Number(/duration_ms=([\d.]+)/.exec(up)![1]) >= 0, true);

    // An unmatched path never records a route, as the route is recorded only after a match.
    const missing = lines.find((line) => line.includes("GET /nope 404"))!;
    assert.match(missing, / DEBUG request\{id=[0-9a-f]{32} method=GET path=\/nope\}: laravel::request: status=404 duration_ms=[\d.]+ GET \/nope 404 [\d.]+ms$/);

    // A binding miss still records the matched route, as Rust's route layer does before the handler.
    const bound = lines.find((line) => line.includes("GET /api/v1/missing/999 404"))!;
    assert.match(bound, / request\{id=[0-9a-f]{32} method=GET path=\/api\/v1\/missing\/999 route="\/api\/v1\/missing\/\{chirp\}"\}: laravel::request: status=404 /);
  } finally {
    restore();
  }
});

test("a body the client drops keeps the 499 status, as RequestLine's default does", async () => {
  const lines: string[] = [];
  const restore = captureLogs({ LOG_LEVEL: "debug" }, lines);
  try {
    const handle = fixture();
    const response = await handle(request("/api/v1/slow-body"));
    await response.body!.cancel();
    assert.equal(lines.length, 1);
    assert.match(
      lines[0],
      / DEBUG request\{id=[0-9a-f]{32} method=GET path=\/api\/v1\/slow-body route="\/api\/v1\/slow-body"\}: laravel::request: status=499 duration_ms=[\d.]+ GET \/api\/v1\/slow-body 499 [\d.]+ms$/,
    );
  } finally {
    restore();
  }
});

test("a complete-buffer body records its line at hand-over; a streamed body when it ends", async () => {
  const lines: string[] = [];
  const restore = captureLogs({ LOG_LEVEL: "debug" }, lines);
  try {
    const routing = new Routing()
      .api((route) => {
        route.get("/tagged", () => json({ ok: true }));
        route.get("/untagged", () => new Response(new Uint8Array(64)));
      })
      .apiPrefix("/api/v1");
    const handle = new Application(config, routing.build()).handle;

    // `json()` hands the kernel a body it owns whole, so the line is recorded when the
    // response is handed over — nothing is left to read or re-enter.
    const tagged = await handle(request("/api/v1/tagged"));
    assert.match(
      lines.find((line) => line.includes("GET /api/v1/tagged 200"))!,
      /status=200 duration_ms=[\d.]+ GET \/api\/v1\/tagged 200 [\d.]+ms$/,
    );
    await tagged.text();

    // A body the kernel doesn't know to be whole is adapted: the line waits for the body.
    lines.length = 0;
    const untagged = await handle(request("/api/v1/untagged"));
    assert.equal(lines.length, 0, "the body has not ended, so the line is not written yet");
    await untagged.text();
    assert.equal(lines.length, 1);
    assert.match(lines[0], / GET \/api\/v1\/untagged 200 [\d.]+ms$/);
  } finally {
    restore();
  }
});

test("a JSON channel writes the work span as the request object", async () => {
  const lines: string[] = [];
  const restore = captureLogs({ LOG_LEVEL: "warning", LOG_FORMAT: "json" }, lines);
  try {
    const handle = fixture();
    await (await handle(request("/api/v1/warns"))).text();
    assert.equal(lines.length, 1);
    const line = JSON.parse(lines[0]);
    assert.equal(line.level, "warning");
    assert.equal(line.message, "the card was declined");
    assert.equal(line.target, "app::tests");
    assert.match(line.request.id, /^[0-9a-f]{32}$/);
    assert.deepEqual(
      { ...line.request, id: undefined },
      { id: undefined, method: "GET", path: "/api/v1/warns", route: "/api/v1/warns" },
    );
    assert.ok(!("spans" in line) && !("fields" in line) && !("context" in line) && !("error" in line));
  } finally {
    restore();
  }
});

test("context values follow the request's lines, as WithContext appends them", async () => {
  const lines: string[] = [];
  const restore = captureLogs({ LOG_LEVEL: "warning" }, lines);
  try {
    const routing = new Routing().api((route) => {
      route.get("/order", () => {
        addContextValue("order_id", 7);
        emitEvent("warn", "app::tests", [["cents", 500]], "charged");
        return Response.json({ ok: true });
      });
    }).apiPrefix("/api/v1");
    const handle = new Application(config, routing.build()).handle;
    await (await handle(request("/api/v1/order"))).text();
    assert.equal(lines.length, 1);
    assert.match(lines[0], /: app::tests: cents=500 charged order_id=7$/);
  } finally {
    restore();
  }
});
