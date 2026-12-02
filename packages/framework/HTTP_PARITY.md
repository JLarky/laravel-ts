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
| Kernel boot hooks, shutdown, reload, assets and file serving | Skipped | The benchmark runs a single process and exercises JSON handlers and a regular `/up` route. Transport headers come from the runtime. Gzip is handled by the benchmark's serving infrastructure. The kernel's span, telemetry, and logging layer **is** ported — see "Kernel and telemetry" below. |

## Kernel and telemetry

The per-request kernel (`foundation/kernel.rs`), the tracing targets and helpers
(`laravel-core`'s `foundation/telemetry.rs`), and the logging channels
(`foundation/logging.rs` + `config/logging.rs` from `laravel-rust-core`) now run on
every request, wrapped around `httpHandler` at the outermost entry
(`foundation/index.ts`), as Rust's kernel wraps the router.

| Rust piece | Result | Notes |
| --- | --- | --- |
| `request_span` (kernel.rs:187) | Ported | `info_span!("request")` on `laravel::request` with `id` (`%`), `method` (`%`), `path` (`%`), `route` (Empty), `otel.name`, `otel.kind`, `otel.status_code` (Empty), `http.request.method`, `http.request.method_original`, `http.route` (Empty), `http.response.status_code` (Empty), `url.path` (`%`), `url.scheme`. Held per request in an `AsyncLocalStorage` scope (`foundation/telemetry.ts`). |
| Request `Context` scope (kernel.rs:119, 138) | Ported minimally | The per-request scope holds the span, the request ID, the `Cloud-Request-ID` header, and the `context::add` values that lines carry. The container/services parts of `Context` are the existing TS seams and stay as they were. |
| `RequestLine` + `Drop` (kernel.rs:223-267) | Ported | `started`, the `quiet` flag (`!env.is_local()`), status defaulting to `499`, and the `{method} {path} {status} {elapsed}` line at debug outside local / info in local, with `status` and `duration_ms` fields, written when the request ends. |
| `Logged` body wrapper (kernel.rs:271-307) | Ported | The response body is wrapped so the line is written when the body ends or fails (recording the response's status first); a dropped unread body keeps `499`. Null bodies record the status immediately. |
| `InContext::wrap` (context/body.rs) | Ported | The wrapped body re-enters the request's scope on every pull, as Rust's `poll_frame` enters the span and context. |
| Route recording (routing/table.rs:795) | Ported | The router records `route` and `http.route` on the span after a path match, before the method check, so 405s on matched paths carry the route. |
| Status recording + 5xx failure (kernel.rs:170-177) | Ported | `http.response.status_code` after the handler; a 5xx calls `telemetry::fail` with `Summary::server_status` (the reason phrase), which without the `opentelemetry` feature records only `otel.status_code`. The error a handled 5xx reported is not visible at this layer in the TS port, so the summary is always the status's, never the error's. |
| `http_method`, `duration_ms`, `Summary`, `fail`, `server_status` (telemetry.rs) | Ported | In `foundation/telemetry.ts`. `fail` matches the no-`opentelemetry` build exactly: it records `otel.status_code = "error"` and nothing else. |
| Channel/level config (`config/logging.rs`) | Ported | `RUST_LOG` over `LOG_LEVEL` (default `info`), `LOG_FORMAT` (`text`/`json`), `LOG_CHANNEL` (default `stderr`; `stdout`, `daily` with per-channel `LOG_STDERR_LEVEL`/`LOG_STDOUT_LEVEL`/`LOG_DAILY_LEVEL`/`LOG_LARAVEL_CLOUD_SOCKET_LEVEL`), `LOG_DAILY_DAYS` (default 14), syslog aliases (`notice`/`warning`/`critical`…), validation of bare words, and the duplicate-destination check. |
| Work-span retention filter (logging.rs:275-300) | Ported | Work spans (`request`, `command`, `job`, `scheduled_task`, `tick`, `workflow`/`step`) are retained at every channel level, so a warning-only channel still formats and keeps the span's fields; operation spans (`laravel::db`, `cache`, `redis`, `mail`, `sms`, `untraced`) are never recorded; events below the level are dropped. `EnvFilter` is reduced to prefix-matched `target=level` directives plus a global level, which is exact for bare levels like the benchmark's. |
| fmt layer span-field formatting (logging.rs:417-476) | Ported | Fields are formatted per channel at span creation (DefaultVisitor semantics: `%` Display values bare, strings Rust-`{:?}`-quoted, Empty fields invisible) and fields recorded later are appended once per channel. |
| Text line format (`WithContext` over `fmt::format()`) | Ported | `{ts} {LEVEL:>5} {span}{fields}: {target}: {fields} {context values}` with the 6-digit UTC timestamp, and `context::add` values appended as `key=value` (keys quoted when not field-name characters). Byte-for-byte with Rust when stderr is not a terminal. |
| JSON line format (`JsonLine`, logging.rs:514-727) | Ported | `time`/`level`/`message`/`target`, the work span as `request` (with `cloud_request_id` from the header), other spans under `spans`, event fields under `fields`, context values under `context`, and the `laravel::errors` `error` object mapping. |
| `init_logging` (logging.rs:162) | Ported | `Application.runCli` installs the logger from the environment for every command. The `LogGuard`'s only job here is uninstalling (writes are synchronous). |
| `RequestId::of` in the kernel (kernel.rs:98) | Ported | The kernel computes the ID once (`http/request-id.ts`) and the request-id middleware reuses it — the one-line hook in `http/middleware.ts` — instead of computing it twice. |
| Health check / reload stream spans (kernel.rs:103-113, 132-135) | Skipped | The app registers `/up` as a regular route and has no reload stream, so every request gets a span and the health special-case never triggers. |
| Shutdown cut-off (kernel.rs:137-153) | Skipped | The TS runtime serves until the process stops; there is no graceful-shutdown cut-off that answers 503. |
| `RecordRoot` (kernel.rs:115, 309) | Skipped | Only the testing layer and Laravel Cloud use it. |
| `errors::report` / Sentry / OpenTelemetry export | Skipped | The benchmark build enables only `database-mysql` (see `laravel-rust/Cargo.toml`), so `opentelemetry`, tracing propagation, and Sentry paths are compiled out of Rust too. The error reporter's `laravel::errors` lines and the console dedup check (`console_rendered`) are outside this slice. |
| ANSI colours, `use_ansi`, `NO_COLOR`/`FORCE_COLOR` | Skipped | The benchmark pipes stderr, so Rust writes plain lines too; the formatter emits exactly the non-ANSI bytes. |
| Local short request line (logging.rs:336-415) | Skipped | `lean_requests` applies only to local terminal output and needs the console theme's colours. |
| Laravel Cloud socket writer | Skipped | The channel parses and is accepted in `LOG_CHANNEL` but writes nowhere, since the slice has no Cloud socket. |
| Daily-file pruning (`max_log_files`) | Skipped | The `daily` channel writes `storage/logs/laravel.Y-M-D.log`; it doesn't prune old files. |

What Rust prints at `LOG_LEVEL=warning` (read from the code, not guessed): work
spans are retained by every channel but nothing is *written* at span creation;
the request line is a debug event in production (`!is_local()`) and is dropped by
the warning filter; no other event fires on a 200/404 path. So stderr stays empty
for normal traffic — and empty at `info` too. The TS port prints the same
nothing, and a warning inside a request prints with the same span prefix
(`request{id=… method=GET path=/api/v1/chirps route="/api/v1/chirps{…}"}`).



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
