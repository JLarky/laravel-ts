# Chirper HTTP parity with Laravel Rust 0.1.4

The default `api` group is empty in `laravel-rust-http/src/defaults.rs`.
`routing/files.rs` prefixes API routes and tags them as API routes. The
benchmark sets `/api/v1` for the two chirp routes and registers `/up` as a
regular GET. `/up` therefore runs the globals, including host validation.

Rust builds the stack once at boot and runs it on every request
(`MiddlewareConfig` in `defaults.rs`, applied by `kernel.rs` and
`MiddlewareGroup::apply_to_router`). The TypeScript port does the same: the
kernel and the global group are constructed once, and each request only walks
`handle` on what was built.

## The kernel, before the global group (outermost)

`foundation/kernel.ts` is the port of `foundation/kernel.rs::handle` — the
outermost layer, around the middleware stack, as Rust's kernel wraps the router
the global group was applied to. Per request, in Rust's order:

| Rust step | TS | Behavior for this slice |
| --- | --- | --- |
| `TrustProxies` (`kernel.rs:88`) | `TrustProxies.apply` | The default outside Laravel Cloud strips `Forwarded` and the five `X-Forwarded-*` headers. The Fetch request has no TCP peer, so the configurable networks and the Laravel Cloud "trust everyone" mode are outside the slice. |
| `trim_trailing_slashes` (`kernel.rs:89`) | `trimTrailingSlashes` | Trims the path before matching and keeps the query string, before the span records the path. Rust's `public/` directory exception is skipped with static file serving. |
| One URL parse (`kernel.rs:96`) | `new URL(request.url)` | Parsed once, before the middleware runs; every consumer reads the parts from the request state (`pathname`, `origin`, `query`), as Rust's `Uri` is parsed once by the transport. |
| `RequestId::of` (`kernel.rs:98`) | `requestIdOf` | Computed once here and reused: the state carries it, and the response gets `X-Request-Id` at `kernel.rs:156` unless it already has one. Keeps valid incoming IDs of 1–128 ASCII letters, digits, or `-_.:`; otherwise 32 lowercase hex digits. |
| `origin` (`kernel.rs:101`) | `requestOrigin` | `X-Forwarded-Proto`/`X-Forwarded-Host` first (first comma-separated value, validated), then the `Host` header, then the URL, then `localhost` — and since `TrustProxies` strips the forwarded headers by default, the `Host` header decides in practice, as in Rust. `TrustHosts` and the paginator read this one origin. |
| `request_span` (`kernel.rs:187`) | `requestSpan` | `info_span!("request")` on `laravel::request` with `id` (`%`), `method` (`%`), `path` (`%`), `route` (Empty), `otel.name`, `otel.kind`, `otel.status_code` (Empty), `http.request.method`, `http.request.method_original`, `http.route` (Empty), `http.response.status_code` (Empty), `url.path` (`%`), `url.scheme`. Held per request in an `AsyncLocalStorage` scope (`foundation/telemetry.ts`). |
| Request `Context` (`kernel.rs:119, 123, 137-138, 147`) | `Context` (`foundation/context.ts`) | Created per request around a `RequestState` built from the request's head, entered with the db layer's two task-locals, and re-entered on every body poll. See "Request `Context` and the service container". |
| `RequestLine` + `Drop` (`kernel.rs:223-267`) | `RequestLine` | `started`, the `quiet` flag (`!env.is_local()`), status defaulting to `499`, and the `{method} {path} {status} {elapsed}` line at debug outside local / info in local, with `status` and `duration_ms` fields, written when the request ends. A disabled callsite builds no message: `duration_ms` is computed as Rust's `Drop` does, but the elapsed label and the message exist only when a channel would take the line. |
| `Logged` body wrapper (`kernel.rs:271-307`) | `logged` | See "The response body" below. |
| Health check / reload stream spans (`kernel.rs:103-113`) | — | Skipped. The app registers `/up` as a regular route and has no reload stream, so every request gets a span. |
| Shutdown cut-off (`kernel.rs:137-153`), `RecordRoot` | `Shutdown.cuttingOff` | The receiver and the biased check before the handler are ported with the context (see "Request `Context` and the service container"). Nothing sets the `cutOff` stage — the TS runtime serves until the process stops — so the 503 never fires. `RecordRoot` is only for the testing layer and Laravel Cloud, and is skipped. |

## Global middleware, in Rust's order (first wraps the rest)

`http/middleware.ts` builds the stack once at boot and each request walks it
over the request state, as `MiddlewareGroup::apply_to_router` wraps the router
once.

| Rust layer | TS | Behavior for this slice |
| --- | --- | --- |
| `SecurityHeaders` | `SecurityHeaders` | Adds `X-Frame-Options: SAMEORIGIN` and `X-Content-Type-Options: nosniff` on the way out, including errors from later middleware. Existing response values win. |
| `TrustHosts` | `TrustHosts` | Outside `local` and `testing`, the host of the request origin must be the `APP_URL` host or a subdomain. `APP_URL` defaults to `http://localhost`. The host is still derived when the environment skips the check, from the origin the kernel computed. Rejection is 400 `"Bad request."` when negotiated. |
| `HandleCors` | `HandleCors` | Default scope is `api/*` (`str::resembles`), independent of the routing prefix. Emits `Access-Control-Allow-Origin: *` and varies on `Access-Control-Request-Method` and `Access-Control-Request-Headers` (tower-http's vary for mirrored methods/headers; the wildcard origin is constant, so no `origin` vary). An OPTIONS preflight with an access-control request method is an empty 200 and mirrors the requested method and headers. Plain OPTIONS reaches routing. |
| `SpoofMethods` | `SpoofMethods` | Only `POST` is inspected; a GET does not read the body or the content type. Override order is `X-HTTP-Method-Override`, then a multipart `_method` field before the first file, then a urlencoded body with a `Content-Length` within 2 MiB, then the `_method` query. Only `PUT`, `PATCH`, and `DELETE` stick. Multipart peek buffers the body only when `Content-Length` is present and at most 64 KiB; Rust streams that prefix without a length. No benchmark route accepts the spoofed methods. |
| `TrimStrings` | `TrimStrings` | Registers an input transform (one function per middleware value, built at boot, as Rust registers its fn item) and applies it to input already loaded. It does not read the body. On a GET the map is empty, so the transform is a no-op that still runs. Passwords and `except` paths are kept. `publish_form_input` (session flash) is omitted; this slice has no session. |
| `ConvertEmptyStringsToNull` | `ConvertEmptyStringsToNull` | Same shape as `TrimStrings`, after it, so whitespace-only strings become `null` once trimmed. A GET still registers the transform. |

Groups and route middleware:

| Rust layer | TS | Behavior for this slice |
| --- | --- | --- |
| `api` group | `apiMiddleware` | Empty, as in `defaults.rs`. API routes compile no group middleware. |
| `EncryptCookies`, `StartSession`, `PreventRequestForgery` | `webMiddleware` | The `web` group encrypts cookies, starts a session, and checks CSRF. `routes()` and `api()` do not use it, so chirper's routes and the benchmark do not. Opt in with `Routing.web`. Redis sessions are not ported. |
| `ValidateSignature`, `Throttle`, `CacheHeaders`, auth middleware, `PreventStaleDatabaseReads` | — | Skipped. Opt-in; the app registers none of them. |
| `LimitBody`, `LimitUploads` | `LimitBody`, `LimitUploads` | Not running middleware. After a route matches, a declared body over 2 MiB (or the route's own limit), or 16 MiB for multipart, is 413 `"The POST data is too large."` when negotiated. Streaming reads and multipart parsing are skipped; these handlers never read a body. |
| `Timeout` | `Timeout` | The default 30s wraps binding and the handler, inside route middleware, as `limits.rs::Enforce` does. A timed-out production response is 503 with `{"message":"Server Error"}`. The handler promise is not cancelled (Rust drops the future), and the JS cost is a runtime-specific one: a `setTimeout` timer plus a `Promise.race` per request, where Rust parks one `tokio::time::timeout` entry. |

## Routing

`routing/dispatch.rs` walks the table through the `matchit` radix tree
(`dispatch.rs:47`, built from the paths `routing/table.rs` records). The TS
router dispatches through a ported radix matcher (`http/matchit.ts`) with
matchit's semantics for the patterns this slice registers — static segments
and `{param}` segments — including the priority: a static segment wins over a
parameter at the same position, and a static branch that dead-ends backtracks
into the parameter branch. A second registration of a path, or a parameter
name that conflicts with one already at a position, throws at registration,
as `matchit::Router::insert` does.

`HEAD` selects the `GET` handler. A path match with any other method is 405
with `Allow: GET,HEAD` — no space: axum's method router joins with a bare
comma and the golden fixtures captured from the real Rust app show that
spelling, so the fixtures win. A plain `OPTIONS` on a matched path is 200 with
the same `Allow`. Neither runs the route's own layers, so neither records a
route — those answers come from the method router, outside
`route_layer(WithCurrentRoute)`.

`routing/table.rs` `WithCurrentRoute` records the matched route before route
middleware, model binding, and the handler — after its parameters decode
(invalid encoding is 404 and is not recorded). One place does this in the TS
port: the router sets `state.route`, which `currentRoute()` returns, and
records the same pattern on the request's span as `route` and `http.route`,
so a 405 on a matched path, which is chosen before it, carries no route. A 413
for a matched route is recorded first, as `check_length` runs inside the
route's layer. `pattern` is `CurrentRoute::uri`.

`routing/request.rs` forces JSON for matched API handlers, including failed
model lookups. A resolver receives the decoded parameter string and returning
null yields 404 with `{"message":"Not Found"}`. Unexpected handler or database
errors yield 500 with `{"message":"Server Error"}` when `APP_DEBUG=false`.
Explicit HTTP errors can carry a public message. `json(value)` uses
`JSON.stringify`, which invokes the model or paginator's `toJSON` method.

## Handler arguments and `IntoResponse`

The two handlers are `chirps.rs`. `index` (`:5`) takes no arguments and returns
`Result<Json<Paginator<Chirp>>>`. `show` (`:16`) takes `Chirp` and returns
`Result<Json<Chirp>>`. `route.get` (`routing/router.rs:384`) wraps each in
`Handler::into_method_router` (`routing/handler.rs:84` for no arguments, `:99`
for `show`'s one argument).

Per request, after `WithCurrentRoute` and the empty `api` group:

| Step | Rust | Runs on | TS |
| --- | --- | --- | --- |
| Route boundary | `errors/boundary.rs:73-96` | both routes, including a 200 | `responseBoundary`. Clones the request parts (`:80`), `catch_unwind`s the inner call (`:83`), then `serve_pending_file` (`:117`, both extension removals miss) and removes `PendingError` (`:90`). |
| Timeout | `limits.rs:339` `Enforce`, inside the boundary (`table.rs:731`) | both | `enforceTimeout`. A timeout is `Error::into_response()` (`limits.rs:353`): a pending error, which the boundary renders. |
| Argument extraction | none for `index`. For `show`, axum `handler/mod.rs:238-255` then the blanket `FromRequest` (`axum-core extract/mod.rs:98-104`) which drops the body, then `Chirp::from_request_parts` (`model-macros model.rs:994`) → `__bind` → `find` (`routing/model.rs:132`) | detail only | `extractArguments`. `index` does not build a params object. `show` drops an unread body (a GET body is null), then `locate` (`model.rs:141`) and `find_at` (`:179`). |
| `located` | copies the route params, finds `{chirp}`, and clears parents because the default `ScopedBindings::CustomKeys` (`router.rs:86`) does not scope a parameter with no field (`model.rs:163`) | detail | the same steps. No `{name:field}` route is registered, so the parent-scope search in `__find_in_route` is not reached. |
| `once_for` | `context/once.rs:108`, called from `find_at`. Stores the `Result<Option<Chirp>>` on the request `Context` (`memos()`, `mod.rs:283`) and returns a clone (`:154`). `expect_for` is `Context::current()` (`once.rs:119`) | detail | the same lookup, store, and clone. The map is `Context.memos()`. The row `show` loads is the clone, so `chirp.load` does not change the memoized row. |
| `or_abort(404)` | `error.rs:888` | detail, on a miss | `HttpError(404)`, rendered by the boundary |
| Call the handler | the axum closure awaits it | both | `route.handler(params, request)`. The params object is the existing handler contract (`{ chirp }`); Rust passes the `Chirp` by value. |
| `IntoResponse` | `handler.rs:85` / `:101`: `into_response().into_http()`, then axum's handler maps the body (`handler/mod.rs:217`). `Body::new` downcasts a body it already owns and copies no bytes | both | `intoHttp`. Identity for a `Response`, matching `into_response.rs:131` plus that downcast. |
| `Json` | `http/json.rs:56-66`: `serde_json::to_vec` on the typed value, not a `serde_json::Value`. The bytes are the paginator's `Page` struct (`pagination/mod.rs:552`) and the model's derived `Serialize` (relations go through `serialize_entries`, `loaded.rs:248`, which writes a map into that serializer). The `(content-type, bytes)` tuple (`into_response.rs:263`) replaces the `application/octet-stream` that `Vec<u8>`'s `IntoResponse` set | both | `json()`. `JSON.stringify` calls `toJSON` and writes the same compact bytes; that is the language's `to_vec`, not a second structure. The octet-stream type is set and then replaced with `application/json`. `content-length` is hyper's framing of a `Full` body, set in `textResponse` so the wire bytes match. A value that cannot be serialized is a pending 500 (`json.rs:64`). |
| `Result` | `into_response.rs:137`: `Ok` converts the `Json`, `Err` is `Error::into_response` | on failure | a thrown error or a pending error. `Error::into_response` (`errors/report.rs:169`) is an empty body plus `PendingError`. The boundary renders it with `renderError`, which is `json!({ "message" })` (`errors/mod.rs:437`) — a `Value`, unlike the success path. |
| Kernel boundary | `foundation/kernel.rs:41` wraps the whole router in a second `ResponseBoundary`. Its success path clones parts again, before middleware | every request, including unmatched | Ported. `kernel.ts` calls `responseBoundary` around boot and the middleware stack, so unmatched, method, and `413` requests clone parts too. Those responses are still rendered where they are produced, and their bytes are unchanged. |

Unmatched paths, method mismatches, and global rejections negotiate JSON from
the request headers. A bare path under `/api/v1` does not make an unmatched
request an API route. Clients can send `Accept: application/json` for the JSON
404. Production JSON uses `Content-Type: application/json`. The fallback HTML
is `errors::page::simple` ported byte for byte (see `src/http/error-page.ts`,
which embeds `laravel-rust-http`'s `errors/page.css` verbatim and escapes
through `html::escape`). Rust's debug diagnostics page is outside the slice.

## The response body

`kernel.rs:147` wraps every response body in `InContext`, and `kernel.rs:183`
wraps that in `Logged`, which writes the request's line when the body ends or
fails, recording the response's status first; a body dropped unread keeps the
line's `499`. The TS kernel wraps every body too (`foundation/kernel.ts`
`logged`), and re-enters the span and the request `Context` on every pull, as
`InContext::poll_frame` enters the span and the context (`context/body.rs:49-51`):

- A body the runtime hands over whole — `json()` and the error pages build
  theirs from one in-memory buffer, marked with `COMPLETE_BODY` — ends at
  hand-over, so the line is recorded on the spot without a stream adapter.
  Polling Rust's `Full` body only ever yields the buffer it already holds, but
  `InContext::poll_frame` still enters the span and the context for that one
  poll (`context/body.rs:64-87`), and the kernel does the same at hand-over
  (`entered`).
- Every other body is adapted with the thinnest faithful adapter: one
  `ReadableStream` per response whose pull forwards one frame of the original
  body inside the request's scopes. The read's promise is the pull's own, so
  the stream waits for its frame before pulling again — no `async` wrapper, no
  extra microtask layer, no per-pull closures.
- A `HEAD` response's wrapped body is cancelled and dropped unread, as hyper
  drops it without polling: the line keeps the `499` a dropped body keeps, and
  the response the runtime sends carries no body.
- Null bodies record the status immediately, as Rust's empty body is
  `is_end_stream` the moment it is dropped.

Two adapter gaps, both invisible on the benchmark path: a body that is neither
read nor cancelled keeps its line unwritten (JS has no `Drop` for the
response the caller abandons — the serving adapters always read or end the
body), and the `content-length: 0` on empty non-204/304 responses is framing
the Fetch adapters add, where hyper adds it below the kernel.

## Kernel and telemetry

The tracing targets and helpers (`laravel-core`'s
`foundation/telemetry.rs`) and the logging channels (`foundation/logging.rs`
+ `config/logging.rs` from `laravel-rust-core`) run on every request, inside
the kernel's scope.

| Rust piece | Result | Notes |
| --- | --- | --- |
| `request_span` (kernel.rs:187) | Ported | Field set as in the kernel table above. Held per request in an `AsyncLocalStorage` scope (`foundation/telemetry.ts`). |
| Request `Context` (kernel.rs:119, 138) | Ported | `foundation/context.ts` and `foundation/container.ts`; the span's scope (`requestScope`) keeps only the span and the request ID. See "Request `Context` and the service container". |
| `RequestLine` + `Drop` (kernel.rs:223-267) | Ported | `started`, the `quiet` flag (`!env.is_local()`), status defaulting to `499`, and the `{method} {path} {status} {elapsed}` line at debug outside local / info in local, with `status` and `duration_ms` fields, written when the request ends. |
| Route recording (routing/table.rs:795) | Ported | The router records `route` and `http.route` on the span after the path matches and its parameters decode, before route middleware, so 405s on matched paths carry no route and 413s do. |
| Status recording + 5xx failure (kernel.rs:170-177) | Ported | `http.response.status_code` after the handler; a 5xx calls `telemetry::fail` with `Summary::server_status` (the reason phrase), which without the `opentelemetry` feature records only `otel.status_code`. The error a handled 5xx reported is not visible at this layer in the TS port, so the summary is always the status's, never the error's. |
| `http_method`, `duration_ms`, `Summary`, `fail`, `server_status` (telemetry.rs) | Ported | In `foundation/telemetry.ts`. `fail` matches the no-`opentelemetry` build exactly: it records `otel.status_code = "error"` and nothing else. |
| Channel/level config (`config/logging.rs`) | Ported | `RUST_LOG` over `LOG_LEVEL` (default `info`), `LOG_FORMAT` (`text`/`json`), `LOG_CHANNEL` (default `stderr`; `stdout`, `daily` with per-channel `LOG_STDERR_LEVEL`/`LOG_STDOUT_LEVEL`/`LOG_DAILY_LEVEL`/`LOG_LARAVEL_CLOUD_SOCKET_LEVEL`), `LOG_DAILY_DAYS` (default 14), syslog aliases (`notice`/`warning`/`critical`…), validation of bare words, and the duplicate-destination check. |
| Work-span retention filter (logging.rs:275-300) | Ported | Work spans (`request`, `command`, `job`, `scheduled_task`, `tick`, `workflow`/`step`) are retained at every channel level, so a warning-only channel still formats and keeps the span's fields; operation spans (`laravel::db`, `cache`, `redis`, `mail`, `sms`, `untraced`) are never recorded; events below the level are dropped. `EnvFilter` is reduced to prefix-matched `target=level` directives plus a global level, which is exact for bare levels like the benchmark's. |
| fmt layer span-field formatting (logging.rs:417-476) | Ported | Fields are formatted per channel at span creation (DefaultVisitor semantics: `%` Display values bare, strings Rust-`{:?}`-quoted, Empty fields invisible) and fields recorded later are appended once per channel. |
| Text line format (`WithContext` over `fmt::format()`) | Ported | `{ts} {LEVEL:>5} {span}{fields}: {target}: {fields} {context values}` with the 6-digit UTC timestamp, and `context::add` values appended as `key=value` (keys quoted when not field-name characters). Byte-for-byte with Rust when stderr is not a terminal. |
| JSON line format (`JsonLine`, logging.rs:514-727) | Ported | `time`/`level`/`message`/`target`, the work span as `request` (with `cloud_request_id` from the header), other spans under `spans`, event fields under `fields`, context values under `context`, and the `laravel::errors` `error` object mapping. |
| Disabled-callsite laziness (kernel.rs:245-250, logging.rs' filter) | Ported | The request line's elapsed label and message are built only when a channel would take the event, as a disabled `tracing::debug!` callsite builds neither. `duration_ms` is still computed eagerly, as Rust's `Drop` computes it before the macro. |
| `init_logging` (logging.rs:162) | Ported | `Application.runCli` installs the logger from the environment for every command. The `LogGuard`'s only job here is uninstalling (writes are synchronous). |
| `errors::report` / Sentry / OpenTelemetry export | Skipped | The benchmark build enables only `database-mysql` (see `laravel-rust/Cargo.toml`), so `opentelemetry`, tracing propagation, and Sentry paths are compiled out of Rust too. The error reporter's `laravel::errors` lines and the console dedup check (`console_rendered`) are outside this slice. |
| ANSI colours, `use_ansi`, `NO_COLOR`/`FORCE_COLOR` | Skipped | The benchmark pipes stderr, so Rust writes plain lines too; the formatter emits exactly the non-ANSI bytes. |
| Local short request line (logging.rs:336-415) | Skipped | `lean_requests` applies only to local terminal output and needs the console theme's colours. |
| Laravel Cloud socket writer | Skipped | The channel parses and is accepted in `LOG_CHANNEL` but writes nowhere, since the slice has no Cloud socket. |
| Daily-file pruning (`max_log_files`) | Skipped | The `daily` channel writes `storage/logs/laravel.Y-M-D.log`; it doesn't prune old files. |

What Rust prints at `LOG_LEVEL=warning` (read from the code, not guessed): work
spans are retained by every channel but nothing is *written* at span creation;
the request line is a debug event in production (`!is_local()`) and is dropped
by the warning filter; no other event fires on a 200/404 path. So stderr stays
empty for normal traffic — and empty at `info` too. The TS port prints the same
nothing, and a warning inside a request prints with the same span prefix
(`request{id=… method=GET path=/api/v1/chirps route="/api/v1/chirps{…}"}`).

## Request `Context` and the service container

Laravel Rust's kernel builds a `Context` for every request and everything below it —
handlers, the db layer, the paginator — finds the application through it. Port of
`laravel-rust-core-0.1.4/src/context/` and the parts of `container/services.rs` the request path uses
(`foundation/context.ts`, `foundation/container.ts`, `foundation/boot.ts`, `db/manager.ts`,
`db/scope.ts`). Read from the code, for `APP_ENV=production`, `LOG_LEVEL=warning`, MySQL only,
the two chirp routes and `/up`. "Rust" paths are under `laravel-rust-0.1.4/src` unless prefixed.

| Per-request operation | Rust | Per request? | TS before | TS now |
| --- | --- | --- | --- | --- |
| Extensions: `Arc<Config>`, the encrypter (a clone of `Result<Encrypter, KeyError>`), an empty `AuthCache` (`Arc<Mutex<TypeMap>>`), the `RequestId` | `foundation/kernel.rs:90-92, 99` | Yes | None | `Extensions` map filled in the kernel (`kernel.ts`). A valid `APP_KEY` builds the real `Encrypter`. The benchmark sets no key, so the encrypter stays `KeyError("missing")` and no cipher is built. |
| `WithServices`: `part::<Boot>()` (a `TypeMap` lookup), `Boot::run` (a clone of a `Shared` future that is already finished), then `Services` cloned into the extensions | `kernel.rs:59-61`; `foundation/boot.rs:34-36`; `context/mod.rs:540` | Yes | None | `app.part(Boot).run()`, awaited only while the boot is pending (a finished `Shared` polls to ready without yielding), then `extensions.insert(Services, …)`. The first request runs the boot's hooks, which build the `DatabaseManager` singleton. |
| `RequestState::new`: origin, path and query copied, `Referer`, `X-Socket-ID`, `Cloud-Request-ID`, `X-Inertia`, the `RecordReports` extension, an input slot, an empty locals map | `core context/mod.rs:105-128` | Yes | The kernel read `Cloud-Request-ID` into the span scope; origin, path and query lived on the TS `RequestState` | `ContextRequest` (`context.ts`): the same five header reads and the extension lookup. |
| `Context::new`: one `Arc<State>` — memo map, database routing `States`, the `context::add` values, locals, the request — plus the transaction and database-default captures | `core context/mod.rs:395-412` | Yes | `RequestScope.logged` (a `Map`) and a `WeakMap` of routing states keyed off the span scope | `Context.create` (`context.ts`). `context::add` values and routing states now live on it. |
| `context.clone()` held by the `RequestLine`; another for the scope; another per response body (`InContext::wrap`, with its own `cutting_off()` receiver) | `kernel.rs:123, 138, 147`; `core context/body.rs:48-57` | Yes, three clones and two receivers | None | `context.clone()` ×3 and `cuttingOff()` ×2 (`kernel.ts`, `logged`). A `Shutdown` stage and `CutOff` receiver stand in for the watch channel; the biased cut-off check before the handler (`kernel.rs:140-143`) returns 503 when set. Nothing in this port sets the stage. |
| `Context::scope`: the db defaults task-local, the restored transaction, then `CURRENT`, around the handler | `core context/mod.rs:254-262`; `core db/defaults.rs:28`, `db/callbacks.rs:131` | Yes | `requestScope` and `requestContext` only | `Context.scope` enters `defaultsScope`, `restoreTransaction`, then `CURRENT`, inside the span scope. Four `AsyncLocalStorage` runs per request. The request state is a field of that context (`setHttpState`); the router receives it as its argument, and there is no second `requestContext` store. |
| `InContext::poll_frame`: span entered, `context.clone().sync_scope(…)`, cut-off polled, panic guard, inner poll | `core context/body.rs:64-87` | Yes, per poll — one for a `Full` buffer, one per frame for a stream | Stream bodies re-entered the span scope and `requestContext`; whole-buffer bodies were not re-entered | `entered` (`kernel.ts`) for every poll, including the whole-buffer hand-over: the span scope and `context.clone().scope`. The panic guard has no JS counterpart. |
| `Context::current()` for the paginator's `Urls::current`, then `request()` | `database pagination/mod.rs:151-165` | Yes, once per `paginate` | A resolver built `{origin, path, query}` from the TS request state | `Context.current()?.request()` through the existing `setRequestContextResolver` seam (no per-call object). `Context.current()` clones the handle and re-reads the transaction and defaults, as `mod.rs:208-217` does. |
| `db::manager()`: `Context::expect` then `Services::built::<DatabaseManager>` | `database db.rs:786`; `core container/mod.rs:369-379`; `services.rs:268` | Yes, once per statement (`Builder::execution`, `execute.rs:1080`) | A module-level `db` facade | `manager()` in `db/manager.ts`. Outside a context it falls back to the facade (Rust panics there); see below. |
| `default_connection_name`, `connection(name)`, `AnyConnection::new` | `database db.rs:575, 646, 658-678`; `defaults.rs:15`; `neutral.rs:152-170` | Yes, once per statement | None | `DatabaseManager.defaultConnectionName` / `connection` / `accepted`: the scope's default, then the registry lookup, then the PostgreSQL and MySQL scheme checks. |
| `Entry::routing` | `database db.rs:469`; `core context/mod.rs:534`, `db/routing.rs:9` | Yes, once per statement | `WeakMap` lookup off the span scope | `routingState` now clones a `Context` handle and reads its `States` — the same two steps. |
| `Context::current()` in route recording (evaluated in the `(&route.head, Context::current())` tuple whether or not the route has head metadata) | `http routing/table.rs:805` | Yes, once per matched request | — | Ported (`router.ts`, after the span records the route and before the body limit). These routes have no head metadata, so `head::change` does not run. `Context.current()` still clones the handle and re-reads the transaction and defaults. |

Per statement the feed runs the manager lookup and `routing` twice (3 statements → 6 context handles) plus
the paginator's one and the route-recording one. Detail runs 2 statements (4 handles) plus the
route-recording one and `once_for`'s `Context::expect`.

**Where Rust is not exercised in this config:** `Context::building` and `BuildScope` (a factory
mid-request: `DatabaseManager` is built at boot), `Context::fresh`/`of_application`, `once`, session and
flash, `context::add_hidden`, `record_status` (`errors/mod.rs:479`, error pages only), `RecordReports`,
`report`, and `Inject<T>` extraction (neither handler takes one).

**Deviations**

1. Outside a context, `db::manager()` here returns the module-level facade and queries still run;
   Rust's panics. The `migrate` command and the database tests run outside a request. A request
   always resolves through the manager.
2. The container has instance, singleton and transient slots and `built`/`resolve`; it does not track
   dependency cycles, `BuildScope`, contracts (`as = dyn Trait`), or providers.
3. `context::add` stores the JS value; Rust serializes it to `serde_json::Value` and its `add_value` is
   copy-on-write (`values.rs`).
4. The request's `Extensions` hang off the context's `ContextRequest`, not the TS `RequestState`
   (`http/state.ts`). The kernel builds that one state and the router receives it as its argument.
   The same object is stored on the context (`setHttpState`) so `currentRequest` and `currentRoute`
   can read it. Rust keeps the request as the service argument and has no such field; the field is
   not a second task-local.
5. A failed boot is a 500 `{"message":"Server Error"}` from the kernel.

## Request context and database integration

`currentRequest()` from `@laravel-ts/framework/http` returns the active Fetch
`Request` during binding and handler execution, or `undefined` outside a
request. It reads the request state on the task's `Context` (`Context.current()`),
the same task-local Rust enters; there is no second store. The kernel parses the
request's URL once and the state carries the normalized path, the origin, and
the raw query.

```ts
import { currentRequest, currentRoute } from "@laravel-ts/framework/http";

const request = currentRequest();
const url = request && new URL(request.url);
const page = url?.searchParams.get("page");

// `http.route` — undefined until a route has matched.
const pattern = currentRoute()?.pattern;
```

Foundation hands the origin, path and query to the DB paginator through
`setRequestContextResolver`, which reads them off the task's `Context`
(`Context.current()?.request()`) — the parts of the kernel's single URL parse,
as Rust's paginator reads `request.origin()` and `request.path()` off the
context's `RequestState` (`pagination/mod.rs:151`). The
origin comes from `requestOrigin` (`request.rs::origin`):
`X-Forwarded-Proto`/`X-Forwarded-Host` first (first comma-separated value,
validated), then the `Host` header, then the URL, then `localhost` — and since
`TrustProxies` strips the forwarded headers by default, the `Host` header
decides in practice, as in Rust. The CLI configures W2's DB facade from the
merged `DB_*` and `DATABASE_URL` values. `migrate [--force]` invokes the DB
package's `runMigrations` and closes the pool. In production, `--force`
bypasses the interactive confirmation.

`WEB_CONCURRENCY` (default 1) is a Bun-only serve option. At 1 the process calls
`Bun.serve` exactly as before, with no `reusePort`. Above 1, on Linux, the
parent does not open a database pool: it `Bun.spawn`s that many children, restarts
a child that exits, and forwards `SIGINT` / `SIGTERM` (shutdown) and `SIGHUP`.
Each child binds the same address with `reusePort: true`, which load-balances
only on Linux, and receives `DB_MAX_CONNECTIONS / N` connections (at least 1).
The shares sum to the configured pool unless N is greater than the pool, in
which case each child still gets one connection. Node and Deno ignore the
variable. Rust stays one process; tokio already schedules across cores.

## Verification

Run from `laravel-ts/` after adding `~/.local/share/mise/shims` to `PATH`.

```sh
npm ci
npm run typecheck
npm test
bun test packages/framework/src/http/http.test.ts packages/framework/src/http/middleware.test.ts packages/framework/test/kernel.test.ts packages/framework/test/matchit.test.ts
deno test --no-check --node-modules-dir=manual packages/framework/src/http/http.test.ts packages/framework/src/http/middleware.test.ts packages/framework/test/kernel.test.ts packages/framework/test/matchit.test.ts
npm run test:db   # needs MySQL: docker compose -p ltsr3 -f packages/framework/docker-compose.test.yml up -d --wait
```

`npm run test:db` runs every file in `packages/framework/test/` on Node, Bun
and Deno; give it `DATABASE_URL` when the database is not on the compose
file's port. `conformance/run.ts` against a served app on each runtime is the
end-to-end check; the served app needs `APP_URL` set to its own origin, as the
benchmark's apps sit behind an edge with `APP_URL=http://edge`.

## Methods and error rendering added for validation

`Router` has `post`, `put`, `patch` and `delete` besides `get`, so a route can read a body. A path takes
one route per method; `HEAD` selects the `GET` route; a path with no route for the method is 405 with
an `Allow` listing the methods it has (still `GET,HEAD` for the chirper routes, which are unchanged).
Neither answer records a current route.

`renderError` asks an error that carries `[RENDER_ERROR]` to render itself before the generic page, as
`errors/boundary.rs` consults the renderers registered for an error, and `expectsJson` is the
`Request::expects_json` check it already ran, extracted. Validation's `InvalidInputError` is the one
user (`VALIDATION_PARITY.md`). Nothing else changes: an error without the hook renders exactly as before.
