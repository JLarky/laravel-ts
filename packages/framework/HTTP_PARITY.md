# Chirper HTTP parity with Laravel Rust 0.1.4

The default `api` group is empty in `laravel-rust-http/src/defaults.rs`.
`routing/files.rs` prefixes API routes and tags them as API routes. The
benchmark sets `/api/v1` for the two chirp routes and registers `/up` as a
regular GET. `/up` therefore runs the globals, including host validation.

## Middleware and kernel

Rust builds the stack once at boot and runs it on every request (`MiddlewareConfig` in `defaults.rs`, applied by `kernel.rs` and `MiddlewareGroup::apply_to_router`). `httpHandler` does the same: `TrustProxies` and the global group are constructed once, and each request only walks `handle(request, next)`.

Kernel, before the global group (outermost):

| Rust layer | TS | Result | Behavior for this slice |
| --- | --- | --- | --- |
| `TrustProxies` | `TrustProxies` | Ported for direct serving | The default outside Laravel Cloud strips `Forwarded` and the five `X-Forwarded-*` headers. The Fetch request has no TCP peer, so networks and the Laravel Cloud "trust everyone" mode are outside the slice. |
| Trailing-slash trim | `trimTrailingSlashes` in `httpHandler` | Ported | Trims the path before matching and keeps the query string. Rust's `public/` directory exception is skipped with static file serving. |
| `RequestId` | `requestIdOf` | Ported | `X-Request-Id` on every response. Keeps valid incoming IDs of 1–128 ASCII letters, digits, or `-_.:`. Otherwise 32 lowercase hex digits from 16 random bytes. An explicit response ID wins. |

Global middleware, in Rust's order (first wraps the rest):

| Rust layer | TS | Result | Behavior for this slice |
| --- | --- | --- | --- |
| `SecurityHeaders` | `SecurityHeaders` | Ported | Adds `X-Frame-Options: SAMEORIGIN` and `X-Content-Type-Options: nosniff` on the way out, including errors from later middleware. Existing response values win. |
| `TrustHosts` | `TrustHosts` | Ported | Outside `local` and `testing`, the host of `request.origin()` must be the `APP_URL` host or a subdomain. `APP_URL` defaults to `http://localhost`. The host is still derived when the environment skips the check. Rejection is 400 `Bad request.` when negotiated. |
| `HandleCors` | `HandleCors` | Ported | Default scope is `api/*` (`str::resembles`), independent of the routing prefix. Emits `Access-Control-Allow-Origin: *` and varies on `Access-Control-Request-Method` and `Access-Control-Request-Headers` (tower-http's vary for mirrored methods/headers; the wildcard origin is constant, so no `origin` vary). An OPTIONS preflight with an access-control request method is an empty 200 and mirrors the requested method and headers. Plain OPTIONS reaches routing. |
| `SpoofMethods` | `SpoofMethods` | Ported | Only `POST` is inspected. A GET does not read the body or the content type. Override order is `X-HTTP-Method-Override`, then a multipart `_method` field before the first file, then a urlencoded body with a `Content-Length` within 2 MiB, then the `_method` query. Only `PUT`, `PATCH`, and `DELETE` stick. Multipart peek buffers the body only when `Content-Length` is present and at most 64 KiB; Rust streams that prefix without a length. No benchmark route accepts the spoofed methods. |
| `TrimStrings` | `TrimStrings` | Ported | Registers an input transform and applies it to input already loaded. It does not read the body. On a GET the map is empty, so the transform is a no-op that still runs. Passwords and `except` paths are kept. `publish_form_input` (session flash) is omitted; this slice has no session. |
| `ConvertEmptyStringsToNull` | `ConvertEmptyStringsToNull` | Ported | Same shape as `TrimStrings`, after it, so whitespace-only strings become `null` once trimmed. A GET still registers the transform. |

Groups and route middleware:

| Rust layer | TS | Result | Behavior for this slice |
| --- | --- | --- | --- |
| `api` group | `apiMiddleware` | Ported | Empty, as in `defaults.rs`. API routes compile no group middleware. |
| `EncryptCookies` | `EncryptCookies` | Skipped | Registered on `webMiddleware`. Cookie encryption is outside the slice. `routes()` is group-less (Rust's `Routing::routes`), and `api()` does not use `web`, so chirper never calls it. |
| `StartSession` | `StartSession` | Skipped | Same: present on the `web` group, unused by these routes. Session storage is outside the slice. |
| `PreventRequestForgery` | `PreventRequestForgery` | Skipped | Same: present on the `web` group, unused by these routes. CSRF verification is outside the slice. |
| `ValidateSignature` | — | Skipped | Opt-in route middleware for signed URLs. The app registers none. |
| `Throttle`, `CacheHeaders`, auth middleware, `PreventStaleDatabaseReads` | — | Skipped | Opt-in. The app registers none of them. |
| `LimitBody` | `LimitBody` | Ported for declared lengths | Not a running middleware. After a route matches, a declared body over 2 MiB (or the route's own limit) is 413 `The POST data is too large.` when negotiated. Streaming reads are skipped; these handlers never read a body. |
| `LimitUploads` | `LimitUploads` | Ported for declared lengths | Multipart `Content-Length` over 16 MiB (or the route's own limit) is the same 413. Multipart parsing is skipped. |
| `Timeout` | `Timeout` | Ported for responses | Default 30s around binding and the handler, inside route middleware. A timed-out production response is 503 `{"message":"Server Error"}`. The handler promise is not cancelled. |
| Kernel boot hooks, logging and tracing, shutdown, reload, assets and file serving | — | Skipped | The benchmark runs a single process and exercises JSON handlers and a regular `/up` route. Transport headers come from the runtime. Gzip is handled by the benchmark's serving infrastructure. The request span itself is another worker's; the matched pattern is exposed for it below. |

## Routing and production errors

`routing/dispatch.rs` walks the table (static segments before parameters, the same order the router sorts). `HEAD` selects the `GET` handler. A path match with any other method is 405 with `Allow: GET,HEAD` (no space; the golden fixtures use that spelling) and does not record a route. `OPTIONS` without an access-control request method is 200 with the same `Allow`.

`routing/table.rs` `WithCurrentRoute` records the matched route before route middleware, model binding, and the handler. `currentRoute()` returns it from the request context. `pattern` is `CurrentRoute::uri` and is what the kernel span records as `http.route`. A 413 for a matched route is recorded first. Invalid parameter encoding is 404 and is not recorded.

`routing/request.rs` forces JSON for matched API handlers, including failed
model lookups. A resolver receives the decoded parameter string and returning
null yields 404 with `{"message":"Not Found"}`. Unexpected handler or database
errors yield 500 with `{"message":"Server Error"}` when `APP_DEBUG=false`.
Explicit HTTP errors can carry a public message. `json(value)` uses
`JSON.stringify`, which invokes the model or paginator's `toJSON` method.

Unmatched paths, method mismatches, and global rejections negotiate JSON from
the request headers. A bare path under `/api/v1` does not make an unmatched
request an API route. Clients can send `Accept: application/json` for the JSON
404. Wrong methods get 405 with `Allow: GET,HEAD`. HEAD uses the GET handler
and omits the body. Production JSON uses `Content-Type: application/json`.
The fallback HTML is `errors::page::simple` ported byte for byte (see
`src/http/error-page.ts`, which embeds `laravel-rust-http`'s `errors/page.css`
verbatim and escapes through `html::escape`). Rust's debug diagnostics page
is outside the slice.

## Request context and database integration

`currentRequest()` from `@laravel-ts/framework/http` returns the active Fetch
`Request` during binding and handler execution, or `undefined` outside a
request. Node, Bun and Deno use `node:async_hooks` AsyncLocalStorage. The URL
includes the request origin, normalized path, and query.

```ts
import { currentRequest, currentRoute } from "@laravel-ts/framework/http";

const request = currentRequest();
const url = request && new URL(request.url);
const page = url?.searchParams.get("page");

// `http.route` — undefined until a route has matched.
const pattern = currentRoute()?.pattern;
```

Foundation passes the origin, path and raw query to the DB paginator through
`setRequestContextResolver`, calling it once at boot. The origin comes from
`requestOrigin` (`request.rs::origin`): `X-Forwarded-Proto`/`X-Forwarded-Host`
first (first comma-separated value, validated), then the `Host` header, then
the URL, then `localhost` — and since `TrustProxies` strips the forwarded
headers by default, the `Host` header decides in practice, as in Rust. The CLI
configures W2's DB facade from the merged `DB_*` and `DATABASE_URL` values.
`migrate [--force]` invokes the DB package's `runMigrations` and closes the
pool. In production, `--force` bypasses the interactive confirmation.

## Verification

Run from `laravel-ts/` after adding `~/.local/share/mise/shims` to `PATH`.

```sh
npm ci
npm run typecheck
npm test
bun test packages/framework/src/http/http.test.ts
deno test --no-check --node-modules-dir=manual packages/framework/src/http/http.test.ts
npm run test:db   # needs MySQL: docker compose -p ltsw2 -f packages/framework/docker-compose.test.yml up -d --wait
```

The former `npm run smoke` (an in-memory chirp binding stub that bypassed the
real db layer) was removed when W2's db landed; `conformance/run.ts` against a
served app on each runtime is the replacement end-to-end check.
