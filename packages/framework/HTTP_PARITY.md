# Chirper HTTP parity with Laravel Rust 0.1.4

The default `api` group is empty in `laravel-rust-http/src/defaults.rs`.
`routing/files.rs` prefixes API routes and tags them as API routes. The
benchmark sets `/api/v1` for the two chirp routes and registers `/up` as a
regular GET. `/up` therefore runs the globals, including host validation.

## Middleware and kernel

| Rust layer | Result | Behavior for this slice |
| --- | --- | --- |
| `SecurityHeaders` | Ported | Adds `X-Frame-Options: SAMEORIGIN` and `X-Content-Type-Options: nosniff` to all responses, including errors. Existing response values win. |
| `TrustHosts` | Ported | Outside `local` and `testing`, accepts the `APP_URL` host and its subdomains. `APP_URL` defaults to `http://localhost`. Rejection is a 400 with JSON message `Bad request.` when negotiated. |
| `HandleCors` | Ported | Default scope is `api/*`, independent of the routing prefix. Emits `Access-Control-Allow-Origin: *` and varies on `Access-Control-Request-Method` and `Access-Control-Request-Headers` (tower-http's vary for mirrored methods/headers; the wildcard origin is constant, so no `origin` vary). An OPTIONS preflight with an access-control request method gets an empty 200 and mirrors the requested method and headers. Plain OPTIONS reaches routing. |
| `SpoofMethods` | Skipped | The benchmark uses GET. The app has no PUT, PATCH, or DELETE targets for POST overrides. POST form parsing and validation are outside the slice. |
| `TrimStrings` | Skipped | The chirp handlers and model binding do not read the parsed body input this middleware transforms. |
| `ConvertEmptyStringsToNull` | Skipped | The chirp handlers and model binding do not read parsed body input. |
| `EncryptCookies`, `StartSession`, `PreventRequestForgery` | Skipped | These are the default `web` group. Neither the chirp routes nor `/up` use it. |
| Throttling, cache headers, auth middleware, `PreventStaleDatabaseReads` | Skipped | They are opt-in and the app registers none of them. |
| `TrustProxies` | Ported for direct serving | The default outside Laravel Cloud strips `Forwarded` and the five `X-Forwarded-*` headers recognized by Rust. Cloud and configurable trusted-proxy behavior are outside the slice. |
| Request ID | Ported | Returns `X-Request-Id` on every response. Keeps valid incoming IDs of 1–128 ASCII letters, digits, or `-_.:`. Otherwise generates 32 lowercase hex digits. An explicit response ID wins. |
| Trailing-slash normalization | Ported | Trims route path slashes before matching and keeps the query string. Rust's public-directory exception is skipped with static file serving. |
| `LimitBody`, `LimitUploads` | Ported for declared lengths | Matched routes reject a declared body over 2 MiB, or 16 MiB for multipart, with 413 and JSON message `The POST data is too large.` when negotiated. Streaming read limits and multipart parsing are skipped because these GET handlers never read a request body. |
| `Timeout` | Ported for responses | A 30-second deadline covers binding and the handler. A timed-out production API response is 503 with `{"message":"Server Error"}`. Promises may continue after the deadline unless the underlying operation stops. |
| Kernel boot hooks, logging and tracing, shutdown, reload, assets and file serving | Skipped | The benchmark runs a single process and exercises JSON handlers and a regular `/up` route. Transport headers come from the runtime. Gzip is handled by the benchmark's serving infrastructure. |

## Routing and production errors

`routing/table.rs` records the matched route before handler execution.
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
import { currentRequest } from "@laravel-ts/framework/http";

const request = currentRequest();
const url = request && new URL(request.url);
const page = url?.searchParams.get("page");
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
