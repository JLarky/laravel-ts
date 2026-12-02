// The radix route table (`src/http/matchit.ts`), which replaces the loop over
// every route: matchit's semantics for static and `{param}` segments, its
// priority (static before param), its backtracking, and the 404/405 answers
// the dispatch through it gives.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PathTrie } from "../src/http/matchit.ts";
import { requestContext } from "../src/http/context.ts";
import { currentRoute, json } from "../src/http/index.ts";
import { Router } from "../src/http/router.ts";
import { NO_INPUT, type RequestState } from "../src/http/state.ts";

function stateFor(request: Request): RequestState {
  const url = new URL(request.url);
  return {
    fetch: request,
    method: request.method,
    pathname: url.pathname.replace(/\/+$/, "") || "/",
    origin: `http://${url.host}`,
    query: url.search.slice(1),
    requestId: "req",
    input: NO_INPUT,
    env: "production",
    appUrl: "http://localhost",
    debug: false,
  };
}

test("a static segment wins over a parameter at the same position", () => {
  const table = new PathTrie<string>();
  table.insert("/chirps/latest", "static");
  table.insert("/chirps/{chirp}", "param");
  assert.deepEqual(table.at("/chirps/latest"), { value: "static", params: [] });
  assert.deepEqual(table.at("/chirps/7"), { value: "param", params: ["7"] });
  assert.equal(table.at("/chirps"), undefined);
  assert.equal(table.at("/chirps/latest/extra"), undefined);
});

test("a static branch that dead-ends backtracks into the parameter branch", () => {
  const table = new PathTrie<string>();
  table.insert("/a/{rest}/x", "param-then-x");
  table.insert("/a/b/c", "static-c");
  assert.deepEqual(table.at("/a/b/x"), { value: "param-then-x", params: ["b"] });
  assert.deepEqual(table.at("/a/b/c"), { value: "static-c", params: [] });
  assert.deepEqual(table.at("/a/other/x"), { value: "param-then-x", params: ["other"] });
  assert.equal(table.at("/a/b/y"), undefined);
});

test("several parameters collect in path order", () => {
  const table = new PathTrie<string>();
  table.insert("/users/{user}/posts/{post}", "post");
  assert.deepEqual(table.at("/users/7/posts/abc"), { value: "post", params: ["7", "abc"] });
});

test("a second registration of a path, or a conflicting parameter name, throws", () => {
  const table = new PathTrie<string>();
  table.insert("/up", "first");
  assert.throws(() => table.insert("/up", "second"), /registered twice/);
  table.insert("/users/{id}", "id");
  assert.throws(() => table.insert("/users/{user}", "other"), /conflicts with the parameter/);
  // The same name at the same position is the same slot, not a conflict.
  table.insert("/users/{id}/roles", "roles");
  assert.equal(table.at("/users/9/roles")!.value, "roles");
});

test("the root path matches a route registered at the root", () => {
  const table = new PathTrie<string>();
  table.insert("/", "root");
  assert.deepEqual(table.at("/"), { value: "root", params: [] });
  assert.equal(table.at("/up"), undefined);
});

test("an unmatched path is 404 and a wrong method is 405 with Allow, neither recording a route", async () => {
  const router = new Router();
  router.get("/chirps/{chirp}", () => json({ ok: true }));
  const request = new Request("http://localhost/chirps/1", { method: "POST", headers: { accept: "application/json" } });

  const state = stateFor(request);
  const response = await requestContext.run(state, () => router.dispatch(request, false));
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET,HEAD");
  assert.deepEqual(await response.json(), { message: "Method Not Allowed" });
  assert.equal(state.route, undefined, "a 405 is chosen before the route's own layer runs");

  const missing = new Request("http://localhost/nope");
  const missingState = stateFor(missing);
  const notFound = await requestContext.run(missingState, () => router.dispatch(missing, false));
  assert.equal(notFound.status, 404);
  assert.equal(missingState.route, undefined);
  assert.equal(currentRoute(), undefined);

  // A matched path with OPTIONS is the 200 + Allow, as axum's method router answers it.
  const options = new Request("http://localhost/chirps/1", { method: "OPTIONS" });
  const optionsState = stateFor(options);
  const plain = await requestContext.run(optionsState, () => router.dispatch(options, false));
  assert.equal(plain.status, 200);
  assert.equal(plain.headers.get("allow"), "GET,HEAD");
  assert.equal(optionsState.route, undefined);
});

test("HEAD uses the GET handler and a matched route is recorded", async () => {
  const router = new Router();
  router.get("/chirps/{chirp}", () => json({ ok: true }));
  const request = new Request("http://localhost/chirps/7", { method: "HEAD" });
  const state = stateFor(request);
  const response = await requestContext.run(state, () => router.dispatch(request, false));
  assert.equal(response.status, 200);
  assert.deepEqual(state.route?.params, [["chirp", "7"]]);
});
