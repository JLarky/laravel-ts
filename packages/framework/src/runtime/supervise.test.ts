import assert from "node:assert/strict";
import test from "node:test";
import { connectionQuotas, isWebChild, reusePortEnabled, webConcurrency } from "./supervise.ts";

test("WEB_CONCURRENCY defaults to one process and rejects anything that is not a positive integer", () => {
  assert.equal(webConcurrency({}), 1);
  assert.equal(webConcurrency({ WEB_CONCURRENCY: "" }), 1);
  assert.equal(webConcurrency({ WEB_CONCURRENCY: "1" }), 1);
  assert.equal(webConcurrency({ WEB_CONCURRENCY: "4" }), 4);
  assert.throws(() => webConcurrency({ WEB_CONCURRENCY: "0" }), /WEB_CONCURRENCY/);
  assert.throws(() => webConcurrency({ WEB_CONCURRENCY: "1.5" }), /WEB_CONCURRENCY/);
  assert.throws(() => webConcurrency({ WEB_CONCURRENCY: "-2" }), /WEB_CONCURRENCY/);
  assert.throws(() => webConcurrency({ WEB_CONCURRENCY: "no" }), /WEB_CONCURRENCY/);
});

test("pool shares sum to DB_MAX_CONNECTIONS, and every process still gets a connection", () => {
  assert.deepEqual(connectionQuotas(20, 1), [20]);
  assert.deepEqual(connectionQuotas(20, 2), [10, 10]);
  assert.deepEqual(connectionQuotas(20, 3), [7, 7, 6]);
  assert.deepEqual(connectionQuotas(20, 4), [5, 5, 5, 5]);
  assert.deepEqual(connectionQuotas(2, 4), [1, 1, 1, 1]);
});

test("reusePort is only on for a supervised child", () => {
  assert.equal(isWebChild({}), false);
  assert.equal(reusePortEnabled({}), false);
  assert.equal(reusePortEnabled({ WEB_CONCURRENCY: "4" }), false);
  assert.equal(reusePortEnabled({ LTS_WEB_CHILD: "1", WEB_CONCURRENCY: "1" }), true);
});
