// Port of `laravel-rust-0.1.4/tests/cookies.rs` and the cookie encryption vectors in
// `laravel-rust-http-0.1.4/src/cookie/mod.rs`.
import assert from "node:assert/strict";
import test from "node:test";
import { Cookie, decryptValue, encryptValue, withCookie, withoutCookie } from "../src/cookie/index.ts";
import { Encrypter } from "../src/crypt/encrypter.ts";
import { Application } from "../src/foundation/index.ts";
import { json } from "../src/http/index.ts";
import { redirectTo } from "../src/session/request.ts";
import { parseCookieHeader } from "../src/cookie/cookie.ts";
import { plainCookie, send, withSession } from "./session-support.ts";

function cookieApp(): Application {
  return Application.configure()
    .withConfig((config) => withSession({ ...config, url: "https://example.com" }, {
      path: "/api",
      domain: "example.com",
      sameSite: "strict",
    }))
    .withRouting((routing) => {
      routing.api((route) => {
        route.get("/defaults", () => withCookie(new Response("saved"), ["theme", "dark"]));
        route.get("/attributes", () => {
          let response = new Response("saved");
          response = withCookie(response, new Cookie("theme", "dark").setPath("/").setDomain("other.com").setSecure(false).setHttpOnly(false).setSameSite("none"));
          response = withCookie(response, new Cookie("remember", "1").maxAgeSeconds(30 * 24 * 60 * 60));
          response = withCookie(response, new Cookie("forever", "1").forever());
          response = withCookie(response, new Cookie("promo", "1").setExpires(new Date("2030-01-01T00:00:00Z")));
          return response;
        });
        route.get("/replace", () => {
          let response = new Response("saved", { headers: { "set-cookie": "other=kept; Path=/" } });
          response = withCookie(response, ["theme", "light"]);
          response = withCookie(response, new Cookie("theme", "admin").setPath("/admin"));
          response = withCookie(response, new Cookie("theme", "other-domain").setDomain("other.com"));
          response = withCookie(response, ["theme", "dark"]);
          return response;
        });
        route.get("/delete", () => {
          let response = withCookie(new Response("deleted"), ["theme", "dark"]);
          response = withoutCookie(response, "theme");
          response = withoutCookie(response, new Cookie("tour", "ignored").setPath("/admin").setDomain("other.com"));
          return response;
        });
        route.get("/read", (_params, request) => {
          const cookies = new Map(parseCookieHeader(request.headers.get("cookie")));
          assert.equal(cookies.get("theme"), "light");
          assert.equal(cookies.get("tour"), "seen");
          let response = withCookie(new Response("saved"), ["theme", "dark"]);
          return withoutCookie(response, "tour");
        });
        route.get("/redirect", () => withoutCookie(withCookie(redirectTo("/"), ["theme", "dark"]), "tour"));
        route.get("/json", () => withoutCookie(withCookie(json({ saved: true }), ["theme", "dark"]), "tour"));
        route.get("/error", () => withCookie(new Response("invalid", { status: 422 }), ["theme", "dark"]));
        route.get("/invalid", () => withCookie(redirectTo("/"), new Cookie("theme", "dark").setPath("/\n")));
      });
    })
    .create();
}

test("cookies use application defaults and explicit attributes", async () => {
  const app = cookieApp();
  const defaults = await send(app, "/api/defaults");
  assert.equal(defaults.status, 200);
  assert.equal(
    defaults.headers.get("set-cookie"),
    "theme=dark; HttpOnly; SameSite=Strict; Secure; Path=/api; Domain=example.com",
  );

  const response = await send(app, "/api/attributes");
  const headers = response.headers.getSetCookie();
  assert.equal(headers[0], "theme=dark; SameSite=None; Path=/; Domain=other.com");
  assert.ok(headers[1]?.includes("Max-Age=2592000"));
  assert.ok(headers[2]?.includes("Max-Age=34560000"));
  assert.ok(headers[3]?.includes("Expires=Tue, 01 Jan 2030 00:00:00 GMT"));
});

test("replacing a cookie preserves other names, paths, and domains", async () => {
  const response = await send(cookieApp(), "/api/replace");
  const values = response.headers.getSetCookie();
  assert.equal(values.length, 4);
  assert.equal(values[0], "other=kept; Path=/");
  assert.ok(values[1]?.startsWith("theme=admin;"));
  assert.ok(values[1]?.includes("Path=/admin"));
  assert.ok(values[2]?.startsWith("theme=other-domain;"));
  assert.ok(values[2]?.includes("Domain=other.com"));
  assert.ok(values[3]?.startsWith("theme=dark;"));
});

test("deletion replaces a set-cookie and matches its scope", async () => {
  const values = (await send(cookieApp(), "/api/delete")).headers.getSetCookie();
  assert.equal(values.length, 2);
  assert.ok(values[0]?.startsWith("theme=;"));
  assert.ok(values[0]?.includes("Path=/api; Domain=example.com; Max-Age=0; Expires="));
  assert.ok(values[1]?.startsWith("tour=;"));
  assert.ok(values[1]?.includes("Path=/admin; Domain=other.com; Max-Age=0; Expires="));
});

test("response cookies do not change incoming request values", async () => {
  const response = await send(cookieApp(), "/api/read", { headers: { cookie: "theme=light; tour=seen" } });
  assert.equal(response.status, 200);
});

test("redirects, json, and error responses carry their cookies", async () => {
  const app = cookieApp();
  for (const path of ["/api/redirect", "/api/json", "/api/error"]) {
    assert.equal(plainCookie(await send(app, path), "theme"), "dark");
  }
  assert.equal((await send(app, "/api/redirect")).headers.get("location"), "/");
  assert.deepEqual(await (await send(app, "/api/json")).json(), { saved: true });
  assert.equal((await send(app, "/api/error")).status, 422);
});

test("invalid cookie attributes fail the response", async () => {
  assert.equal((await send(cookieApp(), "/api/invalid")).status, 500);
});

test("cookies can be attached without an application context", () => {
  const saved = withCookie(new Response("saved"), ["theme", "dark"]);
  assert.equal(saved.headers.get("set-cookie"), "theme=dark; HttpOnly; SameSite=Lax; Path=/");
  const remember = withCookie(new Response("saved"), new Cookie("remember", "1").maxAgeSeconds(3600));
  assert.ok(remember.headers.get("set-cookie")?.includes("Max-Age=3600"));
});

const LARAVEL_COOKIE = "eyJpdiI6InFmNWt0T1ArMnBpRDdmQjZ4eVdzWFE9PSIsInZhbHVlIjoiQzJ1VkMwSmNQSFlvYldrdU1hd1RuVW9ZMTI2S1FGN2JEUlhKaXZxaXBMaEJkOUpnYWg5ZTUxd3VTcDFoS0lrYiIsIm1hYyI6IjQ1OWUzNmM2ZDBkMDFhYWU3YzM5ODAzMjZhYjc2MWY4OGFlODMyMWQyNTU5YTE5Y2Q2MmExZWEwZTQ4ZTQ4NzYiLCJ0YWciOiIifQ==";

test("a cookie is bound to its name and a Laravel ciphertext decrypts", () => {
  const key = Buffer.alloc(32, 1);
  const encrypter = new Encrypter("aes-256-cbc", ["raw"], [key]);
  const value = encryptValue("theme", "hello", encrypter);
  assert.equal(decryptValue("theme", value, encrypter), "hello");
  assert.equal(decryptValue("other", value, encrypter), undefined);

  const laravel = new Encrypter("aes-256-cbc", ["raw"], [Buffer.alloc(32, 7)]);
  assert.equal(decryptValue("theme", LARAVEL_COOKIE, laravel), "dark");
});
