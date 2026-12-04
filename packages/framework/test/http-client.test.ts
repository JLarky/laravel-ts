/**
 * Port of `laravel-rust-0.1.4/tests/http_client.rs` (network cases use `http-client-support.ts`).
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import * as client from "../src/client/index.ts";
import { Client, DEFAULT_USER_AGENT, FRAMEWORK_VERSION } from "../src/client/index.ts";
import { ClientHttpError as Error } from "../src/client/index.ts";
import { expandUrlTemplate } from "../src/client/index.ts";
import { appWithClient, scope } from "./http-client-app.ts";
import { withServer } from "./http-client-support.ts";

test("requests send json, query and headers", async () => {
  await withServer(async (url) => {
    const app = appWithClient();
    await scope(app, async () => {
      const response = await client
        .baseUrl(`${url}/api/`)
        .token("secret")
        .acceptJson()
        .post("/users?source=test")
        .query([["page", "2"], ["name", "Taylor Otwell"]])
        .json({ name: "Taylor" });

      assert.ok(response.successful());
      assert.equal(response.header("content-type"), "application/json");
      const echoed = response.json<Record<string, unknown>>();
      assert.equal(echoed.method, "POST");
      assert.equal(echoed.path, "/api/users");
      assert.equal(echoed.query, "source=test&page=2&name=Taylor+Otwell");
      assert.equal(echoed.content_type, "application/json");
      assert.equal(echoed.accept, "application/json");
      assert.equal(echoed.authorization, "Bearer secret");
      assert.equal(echoed.user_agent, `Laravel-TS/${FRAMEWORK_VERSION}`);
      assert.equal(echoed.body, '{"name":"Taylor"}');
    });
  });
});

test("forms, raw bodies and basic auth", async () => {
  await withServer(async (url) => {
    const app = appWithClient();
    await scope(app, async () => {
      const form = (await client.put(`${url}/form`)
        .basicAuth("taylor@laravel.com", "secret")
        .userAgent("Acme/1.0")
        .form([["name", "Sara"], ["role", "Privacy Consultant"]]))
        .json<Record<string, unknown>>();
      assert.equal(form.method, "PUT");
      assert.equal(form.content_type, "application/x-www-form-urlencoded");
      assert.equal(form.body, "name=Sara&role=Privacy+Consultant");
      assert.equal(form.authorization, "Basic dGF5bG9yQGxhcmF2ZWwuY29tOnNlY3JldA==");
      assert.equal(form.user_agent, "Acme/1.0");

      const raw = (await client.patch(`${url}/photo`).body("raw bytes", "image/jpeg"))
        .json<Record<string, unknown>>();
      assert.equal(raw.content_type, "image/jpeg");
      assert.equal(raw.body, "raw bytes");
    });
  });
});

test("empty bodies send content-length 0 when expected", async () => {
  await withServer(async (url) => {
    const app = appWithClient();
    await scope(app, async () => {
      for (const method of ["POST", "PUT", "PATCH", "GET", "DELETE"]) {
        const echoed = (await client.request(method, `${url}/action`)).json<Record<string, unknown>>();
        if (["POST", "PUT", "PATCH"].includes(method)) {
          assert.ok(echoed.content_length === "0" || echoed.content_length === null, method);
        } else {
          // Some runtimes send `Content-Length: 0` on bodyless verbs (Bun does for DELETE).
          assert.ok(
            echoed.content_length === null || echoed.content_length === undefined || echoed.content_length === "0",
            method,
          );
        }
      }
    });
  });
});

test("queries and forms encode pairs structs and maps", async () => {
  const app = appWithClient();
  await scope(app, async () => {
    const http = client.fake();
    const searchUrl = "https://example.com/search?existing=1";
    const search = () => ({
      q: "rust lang",
      page: 2,
      active: true,
      sort: undefined,
      score: 1.5,
    });

    await client.get(searchUrl).query([["page", 2], ["per_page", 50]]);
    await client.get(searchUrl).query([["tag", "a"], ["tag", "b"]]);
    await client.get(searchUrl).query(search());
    await client.get(searchUrl).query(new Map([["b", "2"], ["a", "1"]]));
    await client.get(searchUrl).query({ q: "rust", page: 2 });
    await client.post(searchUrl).form(search());

    const urls = http.sent().map((r) => r.url);
    assert.deepEqual(urls.slice(0, 5), [
      "https://example.com/search?existing=1&page=2&per_page=50",
      "https://example.com/search?existing=1&tag=a&tag=b",
      "https://example.com/search?existing=1&q=rust+lang&page=2&active=true&score=1.5",
      "https://example.com/search?existing=1&a=1&b=2",
      "https://example.com/search?existing=1&q=rust&page=2",
    ]);
    assert.equal(new TextDecoder().decode(http.sent()[5]!.bodyBytes()), "q=rust+lang&page=2&active=true&score=1.5");
    assert.equal(http.sent()[5]!.data().page, "2");

    const nested = await client.get(searchUrl).query({ filter: { role: "admin" } }).then(() => null).catch((e) => e);
    assert.ok(nested instanceof Error && nested.inner.tag === "invalid");
    assert.match(String(nested), /holds a list or an object/);

    await client.get(searchUrl).query([["name", "Taylor"]]).query([["page", 2]]);
    assert.equal(http.sent().at(-1)?.url, "https://example.com/search?existing=1&name=Taylor&page=2");
  });
});

test("error statuses unless ensure_successful", async () => {
  await withServer(async (url) => {
    const app = appWithClient();
    await scope(app, async () => {
      const response = await client.get(`${url}/missing`);
      assert.equal(response.status(), 404);
      assert.ok(response.failed() && response.clientError() && !response.serverError());

      const err = await client.get(`${url}/missing?token=secret`).ensureSuccessful().catch((e) => e);
      assert.ok(err instanceof Error && err.inner.tag === "status");
      assert.equal(err.response()?.status(), 404);
      assert.match(String(err), /404/);

      await assert.rejects(async () => (await client.get(`${url}/missing`)).ensureSuccessful());

      const notModified = await client.get(`${url}/not-modified`);
      assert.ok(notModified.redirect() && !notModified.failed());
      await assert.rejects(async () => notModified.ensureSuccessful());
    });
  });
});

test("timeouts and refused connections", async () => {
  await withServer(async (url) => {
    const app = appWithClient();
    await scope(app, async () => {
      const slow = await client.get(`${url}/slow`).timeout(100).catch((e) => e);
      assert.ok(slow instanceof Error && slow.isTimeout());

      // Buffered `fetch` may read the full body before per-chunk limits apply; `/slow` covers deadlines.

      const probe = createServer();
      await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
      const addr = probe.address();
      assert.ok(addr && typeof addr === "object");
      await new Promise<void>((r) => probe.close(() => r()));
      const refused = await client.get(`http://127.0.0.1:${addr.port}/users?token=secret`).catch((e) => e);
      assert.ok(refused instanceof Error && refused.inner.tag === "connection");
      assert.ok(!String(refused).includes("secret"));
    });
  });
});

test("retries of allowed stray requests wait between attempts", async () => {
  await withServer(async (url, hits) => {
    const app = appWithClient();
    await scope(app, async () => {
      client.fake().allowStrayRequests([`${url}/*`]);
      const started = Date.now();
      const response = await client.get(`${url}/flaky`).retry(3, 100);
      assert.equal(response.text(), "finally");
      assert.equal(hits.flaky, 3);
      assert.ok(Date.now() - started >= 150);
    });
  });
});

test("exhausted retries return the last error", async () => {
  for (const times of [0, 1, 2]) {
    await withServer(async (url, hits) => {
      const app = appWithClient();
      await scope(app, async () => {
        const err = await client.get(`${url}/flaky`)
          .retry(times, client.Backoff.exponential(1))
          .catch((e) => e);
        assert.equal(err.response()?.status(), 503);
        assert.equal(hits.flaky, Math.max(times, 1));
      });
    });
  }
});

test("retry_when decides which failures are retried", async () => {
  await withServer(async (url, hits) => {
    const app = appWithClient();
    await scope(app, async () => {
      let counted = 0;
      const err = await client.get(`${url}/flaky`)
        .retry(3, 0)
        .retryWhen((error, attempt) => {
          counted += 1;
          assert.equal(attempt, 1);
          return error.inner.tag === "connection";
        })
        .catch((e) => e);
      assert.ok(err instanceof Error && err.inner.tag === "status");
      assert.equal(hits.flaky, 1);
      assert.equal(counted, 1);
    });
  });
});

test("application client defaults and hooks", async () => {
  await withServer(async (url) => {
    const app = appWithClient();
    const responses = { count: 0 };
    const httpClient = new Client(app)
      .userAgent("Acme/1.0")
      .timeout(100)
      .beforeSending((request) => request.header("x-tenant", "acme"))
      .afterResponse(() => { responses.count += 1; });
    app.services.instance(Client, httpClient);
    await scope(app, async () => {
      const echoed = (await client.get(`${url}/hooks`)).json<Record<string, unknown>>();
      assert.equal(echoed.user_agent, "Acme/1.0");
      assert.equal(echoed.tenant, "acme");

      const slow = await client.get(`${url}/slow`).catch((e) => e);
      assert.ok(slow instanceof Error && slow.isTimeout());

      await client.get(`${url}/sleepy`).timeout(0);
      await client.get(`${url}/flaky`).retry(3, 0);
      assert.equal(responses.count, 5);
    });
  });
});

test("fakes answer requests and record them", async () => {
  const app = appWithClient();
  await scope(app, async () => {
    const http = client.fake().with("api.github.com/*", { login: "taylor" });
    const user = (await client.get("https://api.github.com/users/taylor")).json<{ login: string }>();
    assert.equal(user.login, "taylor");
    http.assertSent((r) => r.url === "https://api.github.com/users/taylor");
  });
});

test("prevented stray requests unless allowed", async () => {
  const app = appWithClient();
  await scope(app, async () => {
    const http = client.fake().preventStrayRequests();
    const err = await client.get("https://example.com/none").catch((e) => e);
    assert.ok(err instanceof Error && err.inner.tag === "invalid");
    http.assertSentCount(1);

    await withServer(async (url) => {
      const allowed = client.fake().preventStrayRequests().allowStrayRequests([`${url}/*`]);
      await client.get(`${url}/`);
      allowed.assertSentCount(1);
    });
  });
});

test("fake sequences callbacks and failed connections", async () => {
  const app = appWithClient();
  await scope(app, async () => {
    const http = client.fake()
      .with("example.com/sequence", client.sequence().push("first").push({ n: 2 }).push(404))
      .with("example.com/fallback", client.sequence().push(201).whenEmpty(204))
      .with("example.com/down", client.failedConnection())
      .with("example.com/echo", (request) => String(request.data().reply ?? "none"));

    const sequence = () => client.get("https://example.com/sequence");
    assert.equal((await sequence()).text(), "first");
    assert.equal((await sequence()).json<{ n: number }>().n, 2);
    assert.equal((await sequence()).status(), 404);
    const exhausted = await sequence().catch((e) => e);
    assert.ok(exhausted instanceof Error && exhausted.inner.tag === "invalid");
    assert.match(String(exhausted), /no responses left/);

    for (const expected of [201, 204, 204]) {
      assert.equal((await client.get("https://example.com/fallback")).status(), expected);
    }

    const down = await client.get("https://example.com/down").catch((e) => e);
    assert.ok(down instanceof Error && down.inner.tag === "connection");

    const reply = await client.post("https://example.com/echo").json({ reply: "pong" });
    assert.equal(reply.text(), "pong");

    http.assertSentCount(9);
    assert.equal(http.recorded().length, 7);
  });
});

test("url parameters fill placeholders", async () => {
  const app = appWithClient();
  await scope(app, async () => {
    const http = client.fake().with("*", "ok");
    await client.get("https://api.github.com/repos/{owner}/{repo}")
      .urlParameters([["owner", "laravel"], ["repo", "framework"]]);
    http.assertSent((r) => r.url === "https://api.github.com/repos/laravel/framework");

    await client.get("https://example.com/users/{user}")
      .urlParameters([["user", "Taylor Otwell"]]);
    http.assertSent((r) => r.url === "https://example.com/users/Taylor%20Otwell");
  });
});

test("invalid requests fail without panicking", async () => {
  const app = appWithClient();
  await scope(app, async () => {
    const badHeader = await client.get("https://example.com").header("bad header", "value").catch((e) => e);
    assert.match(String(badHeader), /isn't a valid header name/);

    const relative = await client.get("/users").catch((e) => e);
    assert.match(String(relative), /no base URL/);

    const badClient = new Client(app).userAgent("Acme\n1.0");
    app.services.instance(Client, badClient);
    const badUa = await client.get("https://example.com").catch((e) => e);
    assert.match(String(badUa), /user agent isn't a valid/);
  });
});

test("urls without http scheme are invalid even when faked", async () => {
  const app = appWithClient();
  await scope(app, async () => {
    for (const pending of [
      client.get("localhost:8000/health"),
      client.get("ftp://example.com/file"),
      client.baseUrl("api.example.com").get("/users"),
    ]) {
      const err = await pending.retry(3, 5000).catch((e) => e);
      assert.match(String(err), /must start with `http:\/\/` or `https:\/\/`/);
      const http = client.fake();
      const err2 = await pending.catch((e) => e);
      assert.ok(err2 instanceof Error);
      http.assertNothingSent();
    }
  });
});

test("template expansion", () => {
  assert.equal(expandUrlTemplate("/{a}", [["a", "1"], ["a", "2"]]), "/2");
  const missing = () => expandUrlTemplate("/{a}/{b}", [["a", "1"]]);
  assert.throws(missing, /placeholder without a value/);
});

test("sending outside the application panics", async () => {
  await assert.rejects(() => client.get("https://example.com").send(), /can only be used inside the application/);
});

test("default user agent constant", () => {
  assert.equal(DEFAULT_USER_AGENT, `Laravel-TS/${FRAMEWORK_VERSION}`);
});