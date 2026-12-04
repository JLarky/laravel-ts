/**
 * Port of `laravel-rust-0.1.4/tests/http_client_retries.rs`.
 */

import assert from "node:assert/strict";
import test from "node:test";
import * as client from "../src/client/index.ts";
import { ClientHttpError } from "../src/client/index.ts";
import { appWithClient, scope } from "./http-client-app.ts";
import { withServer } from "./http-client-support.ts";

test("retry-after sets the shortest wait before the next attempt", async () => {
  await withServer(async (url) => {
    const app = appWithClient();
    await scope(app, async () => {
      const started = Date.now();
      const response = await client.get(`${url}/limited`).retry(2, 10);
      assert.equal(response.text(), "done");
      assert.ok(Date.now() - started >= 900);

      const started2 = Date.now();
      await client.get(`${url}/ready`).retry(2, 200);
      assert.ok(Date.now() - started2 >= 180);
    });
  });
});

test("retry-after longer than timeout returns the response", async () => {
  const app = appWithClient();
  await scope(app, async () => {
    const http = client.fake().with(
      "example.com/*",
      client.sequence()
        .push(client.response().status(429).header("retry-after", "3600"))
        .push("done"),
    );
    const err = await client.get("https://example.com/rates").retry(3, 100).timeout(10_000).catch((e) => e);
    assert.ok(err instanceof ClientHttpError);
    assert.equal(err.response()?.status(), 429);
    http.assertSentCount(1);

    const ok = await client.get("https://example.com/rates").retry(3, 100).timeout(10_000);
    assert.equal(ok.text(), "done");
    http.assertSentCount(2);
  });
});

test("retry-after without timeout returns immediately", async () => {
  const app = appWithClient();
  await scope(app, async () => {
    const _http = client.fake().with(
      "example.com/*",
      client.response().status(429).header("retry-after", "259200"),
    );
    void _http;
    const started = Date.now();
    const err = await client.get("https://example.com/rates")
      .retry(3, 100)
      .timeout(0)
      .catch((e) => e);
    assert.ok(Date.now() - started < 1000);
    assert.ok(err instanceof ClientHttpError);
    assert.equal(err.response()?.status(), 429);
  });
});

test("total_timeout cuts an attempt short", async () => {
  await withServer(async (url) => {
    const app = appWithClient();
    await scope(app, async () => {
      const started = Date.now();
      const err = await client.get(`${url}/slow`)
        .timeout(10_000)
        .retry(3, 0)
        .totalTimeout(200)
        .catch((e) => e);
      assert.ok(err instanceof ClientHttpError && err.isTimeout());
      assert.ok(Date.now() - started < 1000);
    });
  });
});

test("retries stop when the next wait would outlast total_timeout", async () => {
  await withServer(async (url, hits) => {
    const app = appWithClient();
    await scope(app, async () => {
      const started = Date.now();
      const err = await client.get(`${url}/unavailable`)
        .retry(5, client.Backoff.exponential(100))
        .totalTimeout(250)
        .catch((e) => e);
      assert.ok(err instanceof ClientHttpError);
      assert.equal(err.response()?.status(), 503);
      assert.equal(hits.unavailable, 2);
      assert.ok(Date.now() - started < 400);
    });
  });
});

test("faked retry waits count toward total_timeout", async () => {
  const app = appWithClient();
  await scope(app, async () => {
    const busy = () => client.response().status(429).header("retry-after", "4");
    const _http = client.fake().with(
      "example.com/*",
      client.sequence().push(busy()).push(busy()).push("done"),
    );
    void _http;
    const err = await client.get("https://example.com/rates")
      .retry(3, 100)
      .totalTimeout(6000)
      .catch((e) => e);
    assert.ok(err instanceof ClientHttpError);
    assert.equal(err.response()?.status(), 429);
  });
});