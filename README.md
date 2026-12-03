# laravel-ts

A TypeScript port of the slice of **Laravel for Rust** (MIT) that Laravel's 2026 chirper benchmark exercises. The same code runs on **Node 24, Bun and Deno**. AI coding agents (Codex, Claude, Cursor and OpenCode models) wrote it, cross-reviewing each other's work against the Rust source.

The benchmark lives in a separate repo, which includes this one as a submodule: **[JLarky/laravel-framework-benchmarking-2026](https://github.com/JLarky/laravel-framework-benchmarking-2026)** (see its `LARAVEL-TS.md` for results and how to reproduce them).

## What's here

| Path | What |
|---|---|
| `app/` | The chirper app. It mirrors `laravel-rust/src` file by file and is the API contract. |
| `packages/framework/` | `@laravel-ts/framework`: `/http` (router, route-model binding, middleware, JSON and HTML error pages), `/foundation` (Application builder, env config, `serve` / `migrate` CLI) `/db` (MySQL pool, query builder, Model, `belongsTo` eager loading, paginator, schema and migrations) and `/validation` (rules, `input()` validated types, request integration and the 422 response). |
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

## Parity highlights

- The JSON is byte-identical to Laravel Rust's, including paginator links and meta, timestamp format and eager-loaded author nesting.
- Each feed page runs 3 queries (count, page, one batched `authors WHERE id IN (...)`), and each detail page 2, the same as Rust.
- Queries use binary-protocol prepared statements: mysql2 `execute()` on Node and Deno, `Bun.SQL` on Bun.
- Production error responses match Rust: the JSON 404/405 bodies, and Rust's HTML error pages byte for byte.
