// CSRF and cookie-encryption cases from `laravel-rust-0.1.4/tests/web.rs`.
import assert from "node:assert/strict";
import test from "node:test";
import { EncryptCookies, withCookie, withoutCookie } from "../src/cookie/index.ts";
import { parseCookieHeader } from "../src/cookie/cookie.ts";
import { Application } from "../src/foundation/index.ts";
import { LimitBody } from "../src/http/index.ts";
import type { Middleware, Next } from "../src/http/pipeline.ts";
import type { RequestState } from "../src/http/state.ts";
import { PreventRequestForgery } from "../src/session/forgery.ts";
import { StartSession } from "../src/session/middleware.ts";
import { currentSession } from "../src/session/request.ts";
import { locked, rawCookie, send, withSession } from "./session-support.ts";

const group = (forgery: PreventRequestForgery = new PreventRequestForgery().except(["webhooks/*"])): Middleware[] => [
  new EncryptCookies(),
  new StartSession(),
  forgery,
];

function app(middleware = group()): Application {
  return Application.configure()
    .withConfig((config) => withSession(config, { driver: "memory" }))
    .withRouting((routing) => {
      routing.web((route) => {
        route.get("/token", () => new Response(currentSession().token()));
        route.get("/show", () => new Response("show"));
        route.post("/echo", async (_params, request) => {
          const text = await request.text();
          const type = request.headers.get("content-type") ?? "";
          if (type.includes("application/json")) return Response.json(text === "" ? {} : JSON.parse(text) as unknown);
          if (type.includes("application/x-www-form-urlencoded")) {
            return Response.json(Object.fromEntries(new URLSearchParams(text)));
          }
          return Response.json({});
        });
        route.post("/webhooks/stripe", () => new Response("received"));
        route.post("/stream", () => new Response("streamed")).middleware(LimitBody.bytes(10));
        route.post("/unlimited", () => new Response("streamed")).middleware(LimitBody.none());
        route.post("/uploads", async (_params, request) => new Response(await request.text()));
        route.get("/response-cookie", () => withCookie(new Response("set"), ["theme", "dark"]));
        route.get("/theme", (_params, request) => {
          const theme = new Map(parseCookieHeader(request.headers.get("cookie"))).get("theme");
          return new Response(theme ?? "none");
        });
        route.post("/flush", () => {
          currentSession().flush();
          return new Response(null, { status: 200 });
        });
      }, middleware);
    })
    .create();
}

const cookieAfter: Middleware = {
  name: "CookieAfterResponse",
  async handle(request: RequestState, next: Next) {
    const response = await next(request);
    return withoutCookie(withCookie(response, ["theme", "light"]), "tour");
  },
};

test("cross-site writes need a CSRF token, and the field beats the header", locked(async () => {
  const application = app();
  const page = await send(application, "/token");
  const token = await page.text();

  const rejected = await send(application, "/echo", { method: "POST", headers: { "sec-fetch-site": "cross-site" } });
  assert.equal(rejected.status, 419);
  assert.match(await rejected.text(), /Page Expired/);

  const query = await send(application, `/echo?_token=${token}`, {
    method: "POST",
    headers: { "sec-fetch-site": "cross-site" },
    cookiesFrom: page,
  });
  assert.equal(query.status, 419);

  const json = await send(application, "/echo", {
    method: "POST",
    headers: { "sec-fetch-site": "cross-site", accept: "application/json" },
  });
  assert.equal(json.status, 419);
  assert.deepEqual(await json.json(), { message: "CSRF token mismatch." });

  const shown = await send(application, "/show");
  const xsrf = rawCookie(shown, "XSRF-TOKEN");
  assert.ok(xsrf);
  const allowed = await send(application, "/echo", {
    method: "POST",
    headers: { "sec-fetch-site": "cross-site", "x-xsrf-token": xsrf },
    cookiesFrom: shown,
  });
  assert.equal(allowed.status, 200);

  const session = rawCookie(shown, "laravel_session");
  for (const forged of ["forged", session ?? ""]) {
    const response = await send(application, "/echo", {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site", "x-xsrf-token": forged },
      cookiesFrom: shown,
    });
    assert.equal(response.status, 419);
  }

  const form = await send(application, "/echo", {
    method: "POST",
    headers: { "sec-fetch-site": "cross-site", "content-type": "application/x-www-form-urlencoded", "x-csrf-token": "stale" },
    body: `_token=${encodeURIComponent(token)}`,
    cookiesFrom: page,
  });
  assert.equal(form.status, 200);

  const emptyField = await send(application, "/echo", {
    method: "POST",
    headers: { "sec-fetch-site": "cross-site", "content-type": "application/x-www-form-urlencoded", "x-csrf-token": token },
    body: "_token=",
    cookiesFrom: page,
  });
  assert.equal(emptyField.status, 200);

  assert.equal((await send(application, "/webhooks/stripe", { method: "POST", headers: { "sec-fetch-site": "cross-site" } })).status, 200);

  const flushed = await send(application, "/flush", { method: "POST" });
  const flushedToken = rawCookie(flushed, "XSRF-TOKEN");
  assert.ok(flushedToken);
  assert.equal((await send(application, "/echo", {
    method: "POST",
    headers: { "sec-fetch-site": "cross-site", "x-xsrf-token": flushedToken },
    cookiesFrom: flushed,
  })).status, 200);
}));

test("same-site and origin-only protection", locked(async () => {
  assert.equal((await send(app(), "/echo", { method: "POST", headers: { "sec-fetch-site": "same-site" } })).status, 419);

  const allowing = app(group(new PreventRequestForgery().allowSameSite()));
  assert.equal((await send(allowing, "/echo", { method: "POST", headers: { "sec-fetch-site": "same-site" } })).status, 200);
  assert.equal((await send(allowing, "/echo", { method: "POST", headers: { "sec-fetch-site": "cross-site" } })).status, 419);

  const origin = app(group(new PreventRequestForgery().originOnly()));
  assert.equal((await send(origin, "/echo", { method: "POST", headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await send(origin, "/echo", { method: "POST" })).status, 200);
  assert.equal(rawCookie(await send(origin, "/show"), "XSRF-TOKEN"), undefined);
}));

test("raw and unlimited bodies are not read, and a multipart token is peeked", locked(async () => {
  const application = app();
  const page = await send(application, "/token");
  const token = await page.text();
  let cancel = (): void => undefined;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("{"));
      cancel = () => controller.close();
    },
  });
  const started = Date.now();
  const streamed = await send(application, "/stream", {
    method: "POST",
    headers: {
      "sec-fetch-site": "cross-site",
      "content-type": "application/octet-stream",
      "x-csrf-token": token,
      cookie: cookies(page),
    },
    body: stream,
    duplex: "half",
  });
  assert.equal(streamed.status, 200);
  assert.ok(Date.now() - started < 2000);
  cancel();

  let cancelUnlimited = (): void => undefined;
  const unlimited = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("{"));
      cancelUnlimited = () => controller.close();
    },
  });
  const open = await send(application, "/unlimited", {
    method: "POST",
    headers: {
      "sec-fetch-site": "cross-site",
      "content-type": "application/json",
      "x-csrf-token": token,
      cookie: cookies(page),
    },
    body: unlimited,
    duplex: "half",
  });
  assert.equal(open.status, 200);
  cancelUnlimited();

  const boundary = "----laravel";
  const body = [
    `--${boundary}`,
    'Content-Disposition: form-data; name="_token"',
    "",
    token,
    `--${boundary}`,
    'Content-Disposition: form-data; name="photo"; filename="photo.png"',
    "Content-Type: application/octet-stream",
    "",
    "x".repeat(1000),
    `--${boundary}--`,
    "",
  ].join("\r\n");
  const uploaded = await send(application, "/uploads", {
    method: "POST",
    headers: { "sec-fetch-site": "cross-site", "content-type": `multipart/form-data; boundary=${boundary}` },
    body,
    cookiesFrom: page,
  });
  assert.equal(uploaded.status, 200);
  assert.match(await uploaded.text(), /_token/);

  const forged = body.replace(token, "forged");
  assert.equal((await send(application, "/uploads", {
    method: "POST",
    headers: { "sec-fetch-site": "cross-site", "content-type": `multipart/form-data; boundary=${boundary}` },
    body: forged,
    cookiesFrom: page,
  })).status, 419);
}));

test("excepted cookies stay plaintext and outer middleware is not encrypted", locked(async () => {
  const excepted = app([EncryptCookies.except(["theme"]), new StartSession(), new PreventRequestForgery()]);
  const response = await send(excepted, "/response-cookie");
  assert.equal(rawCookie(response, "theme"), "dark");
  assert.equal(await (await send(excepted, "/theme", { headers: { cookie: "theme=light" } })).text(), "light");

  const outer = Application.configure()
    .withConfig((config) => withSession(config, { driver: "memory" }))
    .withMiddleware(cookieAfter)
    .withRouting((routing) => {
      routing.web((route) => {
        route.get("/response-cookie", () => withCookie(new Response("set"), ["theme", "dark"]));
        route.get("/theme", (_params, request) => {
          const theme = new Map(parseCookieHeader(request.headers.get("cookie"))).get("theme");
          return new Response(theme ?? "none");
        });
        route.post("/remember", async (_params, request) => {
          const body = await request.json() as { name?: string };
          currentSession().put("name", body.name);
          currentSession().flash("status", "Saved!");
          return new Response("saved");
        });
        route.get("/show", () => Response.json({
          name: currentSession().get("name") ?? null,
          status: currentSession().get("status") ?? null,
        }));
      });
    })
    .create();
  const light = await send(outer, "/response-cookie");
  assert.equal(rawCookie(light, "theme"), "light");
  assert.equal(await (await send(outer, "/theme", { cookiesFrom: light })).text(), "none");
  const saved = await send(outer, "/remember", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Taylor" }),
  });
  assert.deepEqual(await (await send(outer, "/show", { cookiesFrom: saved })).json(), { name: "Taylor", status: "Saved!" });
  assert.ok(saved.headers.getSetCookie().some((header) => header.startsWith("tour=;") && header.includes("Max-Age=0")));
}));

test("web routes need an encryption key", locked(async () => {
  const application = Application.configure()
    .withConfig((config) => ({ ...config, key: undefined, session: { driver: "memory" } }))
    .withRouting((routing) => {
      routing.web((route) => {
        route.get("/", () => new Response("home"));
      });
    })
    .create();
  const response = await send(application, "/", { headers: { accept: "application/json" } });
  assert.equal(response.status, 500);
  assert.match(await response.text(), /no application encryption key has been specified/);
}));

function cookies(response: Response): string {
  return response.headers.getSetCookie().map((header) => header.split(";")[0] ?? "").join("; ");
}
