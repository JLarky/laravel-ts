# laravel-ts

> **Not official.** laravel-ts ports Laravel Rust as directly as we can, but it exists mainly for benchmarking. It is not affiliated with, endorsed by, or supported by Laravel or the Laravel Rust authors, and an official port may replace it at any time. "Laravel" is a trademark of its owner. MIT licensed; see [LICENSE](LICENSE). It keeps Laravel Rust's MIT notice, since the app mirrors `laravel-rust/src` file by file.

A TypeScript port of the slice of **Laravel for Rust** (MIT) that Laravel's 2026 chirper benchmark exercises. The same code runs on **Node 24, Bun, Deno, and Cloudflare Workers**. AI coding agents (Codex, Claude, Cursor and OpenCode models) wrote it, cross-reviewing each other's work against the Rust source.

The benchmark lives in a separate repo, which includes this one as a submodule: **[JLarky/laravel-framework-benchmarking-2026](https://github.com/JLarky/laravel-framework-benchmarking-2026)** (see its `LARAVEL-TS.md` for results and how to reproduce them).

## What's here

| Path | What |
|---|---|
| `app/` | The chirper app. It mirrors `laravel-rust/src` file by file and is the API contract. |
| `packages/framework/` | `@laravel-ts/framework`: `/http` (router, route-model binding, middleware, JSON and HTML error pages), `/foundation` (Application builder, env config, `serve` / `migrate` CLI), `/client` (outgoing HTTP over `fetch`: fakes, retries, uploads), `/db` (MySQL pool, query builder, Model, `belongsTo` eager loading, paginator, schema and migrations), `/validation` (rules, `input()` validated types, request integration and the 422 response), `/cache`, `/events`, `/queue`, `/feature` (Pennant-style flags), and `/cookie`, `/session` and `/crypt` (cookies, sessions and CSRF on the `Routing.web` group). |
| `packages/framework/HTTP_PARITY.md`, `DB_PARITY.md`, `VALIDATION_PARITY.md` | What was ported from Laravel Rust, what was skipped, and why. |
| `conformance/` | 26 golden HTTP fixtures captured from the real Laravel Rust app, and a byte-level diff runner. |
| `PLAN.md` | The original plan and the contract the agent workers followed. |

## Run it

```sh
npm ci
npm run typecheck
npm test                                   # HTTP tests (node --test)

# DB tests need MySQL 8.4
docker compose -p ltsw2 -f packages/framework/docker-compose.test.yml up -d --wait
(cd packages/framework && npm test)         # on node, bun and deno

# Run the app (env: DATABASE_URL or DB_*, APP_ENV, APP_DEBUG, APP_KEY, PORT)
node app/main.ts migrate --force && node app/main.ts serve
bun app/main.ts serve
deno run --no-check -A app/main.ts serve
```

Conformance: start any build of the app, then run `node conformance/run.ts http://127.0.0.1:<port>`. It passes 26/26 on Node, Bun and Deno. See `conformance/README.md`.

## Cloudflare Workers

`app/worker.ts` exports the Worker's `fetch` handler and reuses the same application as `node app/main.ts serve`. `npm run dev:worker` starts it under workerd (`wrangler dev` on `127.0.0.1:18787`).

Config is the Worker `env` (`APP_ENV`, `APP_DEBUG`, `APP_URL`, and the rest), not `.env` or `process.env`. `wrangler.jsonc` sets `compatibility_flags: ["nodejs_compat"]` and a `HYPERDRIVE` binding. MySQL goes through that binding with `mysql2` (v3.13.0 or later; this repo depends on `^3.14.0`) and `disableEval: true`, which is what [Hyperdrive's mysql2 guide](https://developers.cloudflare.com/hyperdrive/examples/connect-to-mysql/mysql-drivers-and-libraries/mysql2/) requires. Each request opens one connection and closes it before the response returns. Hyperdrive holds the pool. workerd cannot reuse a socket across requests.

For local `wrangler dev`, the binding's `localConnectionString` is `mysql://chirper:chirper@127.0.0.1:33062/chirper_ts_workers`. Miniflare rejects a Hyperdrive connection string with an empty password, and the shared MySQL's `root` account has none, so this user is only for the Worker. Create it once, then migrate with `root` the way the Node CLI expects:

```sh
mysql -h 127.0.0.1 -P 33062 -u root -e "CREATE DATABASE IF NOT EXISTS chirper_ts_workers; CREATE USER IF NOT EXISTS 'chirper'@'%' IDENTIFIED BY 'chirper'; GRANT ALL ON chirper_ts_workers.* TO 'chirper'@'%';"
```

For local dev, `.dev.vars` sets `DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true`, because this server's password login is `caching_sha2_password` and the local socket is not TLS; `mysql2` will not fetch the server public key on a cleartext connection without it. `wrangler deploy` does not read `.dev.vars`, so deployed Workers keep it off.

Create and migrate that database with the Node CLI before starting the Worker:

```sh
DATABASE_URL=mysql://root@127.0.0.1:33062/chirper_ts_workers node app/main.ts migrate --force
npm run dev:worker
```

The `serve` / `migrate` CLI and the `WEB_CONCURRENCY` supervisor are not part of the Worker. Run those on Node, Bun, or Deno. Logs from the Worker go to the console, not to `storage/logs`.

## Sessions

`Routing.web` opts routes into cookies, sessions, and CSRF. `routes()` and `api()` stay group-less, so the chirper API and the benchmark do not start a session. The cookie jar matches Laravel's encrypted cookie (HMAC-SHA1 name prefix, then the app encrypter). Session drivers are `cookie` (the default), `file`, `database` (MySQL `sessions`), and `memory`. The Redis driver (`laravel-rust-http` `session/redis.rs`) is not ported. Read replicas and Postgres session tests are not in this slice.

## Authentication

`Application.configure().withAuth(...)` registers one session guard. Nothing in auth runs unless a route opts into `Authenticate`, `AuthenticateVia`, `RedirectIfAuthenticated`, or `RequireVerifiedEmail`, or a handler asks for `Auth`. Those middleware are not part of the `web` group, so `/api/v1/chirps` and `/up` are unchanged.

Ported from `laravel-rust-http` `src/auth` and `laravel-rust` `src/auth`: session login, logout, attempt, remember-me, the guest and verified-email middleware, intended redirects, policies (`Access`, `Gate`, `before`), email-verification links (temporary signed URLs, 60 minutes, SHA-1 of the address), and password-reset tokens (cache, 60 minutes, 60-second resend window). Password hashing is bcrypt `$2y$` via `bcryptjs` (pure JavaScript, no native addon), so `make` and `check` run on workerd. `make` rewrites bcryptjs's `$2a$` prefix to `$2y$`. `check` accepts `$2a$`, `$2b$`, and `$2y$`, including the PHP hashes pinned in `laravel-rust-core` `src/hash/tests.rs`.

Not ported: `tests/tracing_policy.rs` (OpenTelemetry export policy, not authorization), Inertia's shared user, the broadcasting auth endpoint, mail views (`VerificationEmail`, `ResetPasswordEmail` — pass a `deliver` callback instead), the `#[Authenticatable]` / `#[policy]` / `#[auth::page]` macros (a `UserType`, `ability()`, and `AuthRegistry.page` take their place), and `current_password` as a validation rule (call `Auth.checkPassword`). The Redis session driver was already out.

## SMS (`@laravel-ts/framework/sms`)

Ports Laravel Rust text messaging (`laravel-rust-notifications-0.1.4/src/sms/*`): `PhoneNumber`, `Message`, `to().send()` / `queue()`, the Telnyx sender over `@laravel-ts/framework/client` (fakes included), the `log` sender, queued `laravel.sms.deliver.v1` jobs with encrypted payloads, and `sms.fake()` for tests. Config follows `config/sms.rs` (`SMS_SENDER`, `SMS_FROM`, `TELNYX_KEY`, queue env vars). Notification delivery is below.

## Slack (`@laravel-ts/framework/slack`)

Ports Slack messaging helpers (`laravel-rust-notifications-0.1.4/src/slack/*`): Block Kit builders, markdown escaping helpers, `Route` + `send()` (bot token and incoming webhooks), pre-send limit checks, `interactions` request handling with HMAC verification (`crypto.subtle` / `hmacVerify`), OAuth `authorizeUrl` / `install`, and `slackAction()` registration in place of `#[slack::action]`. Register `interactions` on an API route and set `SLACK_SIGNING_SECRET` like Rust. Not ported: the `slack_markdown!` proc-macro formatting specs (a tagged `markdown` template covers the common case) and `#[slack::action]` macro job options beyond `registerAction`. The notification Slack channel is below.

## Notifications (`@laravel-ts/framework/notification`)

Ports `laravel-rust-notifications` `notification.rs`, `notification/fake.rs`, and `notification/slack.rs`. `to(notifiable).send(notification)` and `.queue(notification)` pick channels with `channels(notifiable, selected)` (or every channel in `static channels`), build every message first, then send or queue. A message that fails to build — a missing view, `check`, or a number that is not E.164 — sends and queues nothing. Mail and SMS go through those modules (one encrypted job per notifiable and channel, mail on `MAIL_QUEUE`, SMS on `SMS_QUEUE`). Slack is the job `laravel.slack.deliver.v1`. `defineChannel({ name, send })` is `#[notification::channel]`: three tries, 10s then 60s, route and message encrypted with the app key. `fake()` records sent and queued notifications (including package-channel messages, matched by route) and does not touch the mail or SMS fakes. It still rejects a queue connection the real queue would reject.

Not ported: the `#[notification]` macro (a class lists `static channels` and implements `mail` / `sms` / `slack` / `message`), `Authenticated` and `HasMany` as notifiables, and `loaded_relationships_work_directly_as_notifiables` in `laravel-rust-0.1.4/tests/notifications.rs` (sqlite `HasMany` / `BelongsTo` / `BelongsToMany` models).

## Queue

`@laravel-ts/framework/queue` ports the Laravel Rust queue core: jobs (`job(Class, spec)` in place of `#[derive(Job)]`), the version-1 payload, dispatch and `after_commit`, the sync and database drivers, the jobs / failed_jobs / batch migrations, the worker (tries, backoff, timeouts, `max_errors`, failed jobs), middleware, callbacks, chains, batches, debounce, events, the fake, and the `queue:*` commands. The commands load lazily from `Application.runCli`, so they stay out of the Worker bundle.

Not ported: the Redis driver (`src/queue/redis.rs`), the SQS driver (`src/queue/sqs.rs`), and Laravel Cloud (`src/queue/cloud.rs`). Naming one of those connections and opening it throws the same feature error the Rust crate raises when the feature is off. A JavaScript timeout races the job; it cannot cancel the running function the way a Rust abort does.

## Feature flags (`@laravel-ts/framework/feature`)

Pennant-style flags from `laravel-rust-feature-0.1.4`. `flag(name, spec)` replaces `#[flag]`. Checks (`active`, `inactive`, `someAreActive`, `allAreActive`, `value`), writes (`activate`, `activateWith`, `deactivate`, `forget`, `purge`), `load`, the memory and database stores (including the `features` table migration), `RequireFeature` / `ShareFeatures`, and `feature:purge` are ported. `actingAs()` stands in for unported auth. `sharedValue(name)` is `feature(name)` in templates.

Not ported: minijinja templates (`tests/feature_templates.rs` uses `sharedValue` instead), Redis as a store, and Laravel PHP's `FeatureUpdated` events (they are not in the Rust crate). `FEATURE_STORE` defaults to `database`; `Application.configure().forTesting()` selects `memory`.

## HTTP client (`@laravel-ts/framework/client`)

Outgoing requests use the runtime `fetch` API (Node, Bun, Deno, Workers). The module helpers (`get`, `post`, …) use the application `Client` registered in `Application` (like Laravel Rust’s `providers.rs`). Pending requests support base URLs, query/form/JSON/multipart bodies, attachments, timeouts, retries with backoff and `retry_when`, `ensureSuccessful`, fakes (`fake`, sequences, `assert_sent`), and a buffered `stream()` helper.

Not ported from `laravel-rust-client`: reqwest transport hooks beyond redirect policy (`configureTransport` accepts a small `TransportBuilder`), per-chunk network streaming timeouts (buffered `fetch` reads the full body), connection-pool identity tests, SSE `events()`, `fake_image` PNG helpers, and OpenTelemetry client spans.

## Storage (`@laravel-ts/framework/storage`)

Ports `laravel-rust-http` `storage.rs` and `src/storage/*` for local disks, read-through pairs, signed and public URLs, multipart upload storage (`UploadedFile` / `PendingStore`), `FileResponse` serving, and storage fakes for tests. The Node driver lives in `local-node.ts` and loads dynamically so the Worker bundle does not eagerly import `node:fs`; unmatched routes can still serve mounted public disks.

Not ported: S3 (`s3.rs`) and Laravel Cloud (`laravel_cloud.rs`). Configuring an S3 disk fails with `unsupported storage operation: enable the \`s3\` feature to use S3 disks`, matching Rust without the `s3` feature. Shared bucket protocol helpers in `bucket.rs` are omitted with those drivers.

## Mail (`@laravel-ts/framework/mail`) and views (`@laravel-ts/framework/view`)

Ports Laravel Rust's mail subsystem: `Mailable` / `Message` / `Email` / `Address`, `Mail.to().send()`, `.queue()`, and `.sendBackground()`, the log, array (fake), Resend, SES, and failover transports, and a startup check for a missing default mailer, an unregistered driver, a failover cycle, and a missing mail queue connection. Resend goes through the HTTP client, so `client.fake()` applies. SES sends raw MIME to SESv2 with SigV4 (`crypto.subtle`). Queued mail is the job `laravel.mail.deliver.v1` (three tries, 10s then 60s); a permanent rejection is not retried. The displayed name is the mailable, such as `laravel::mail::Message`.

Views are the slice mail needs. `view("mail.shipped", data)` reads `resources/views/mail/shipped.html`. `laravel::mail.message` and the shipped components render from the package, and `resources/views/vendor/laravel/...` overrides them. The engine is a Jinja subset (`extends`, `block`, `import`, `macro`, `call`, `if`, `for`) with no `eval`, so a Worker can still render the shipped templates. An application view on Workers fails with a clear error: workerd has no filesystem to open it.

HTML becomes the text body the way `mail/text.rs` does. Attachments share a 25 MiB limit. URL errors name the file and omit credentials and the query string.

Not ported: the `#[derive(Mailable)]` macro (a class implements `build()`), Markdown mail beyond the shipped components, and the `ses` feature flag (SES is always built). SMS, Slack, and notifications have their own sections. `Authenticated` users and `HasMany` recipients are not converted automatically. Multipart uploads are not parsed into `UploadedFile` on the request; `Attachment.fromUpload` still sniffs bytes when you already have an upload.

## Parity highlights

- The JSON is byte-identical to Laravel Rust's, including paginator links and meta, timestamp format and eager-loaded author nesting.
- Each feed page runs 3 queries (count, page, one batched `authors WHERE id IN (...)`), and each detail page 2, the same as Rust.
- Queries use binary-protocol prepared statements: mysql2 `execute()` on Node, Deno, and Workers, `Bun.SQL` on Bun.
- Production error responses match Rust: the JSON 404/405 bodies, and Rust's HTML error pages byte for byte.
