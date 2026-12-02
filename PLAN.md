# laravel-ts — plan & worker contract

Goal: a TypeScript port of the *slice* of Laravel Rust that the 2026 chirper
benchmark exercises, runnable on Node, Bun and Deno, so we can benchmark
node / bun / deno vs laravel-rust vs laravel-php with the upstream k6 workload.
Not a full framework port. Behavioural parity on the benchmark path is the bar.

## Ground truth
- Rust framework source (read-only): `~/laravel-rust-src/` (laravel-rust-0.1.4,
  laravel-rust-http-0.1.4, laravel-rust-database-0.1.4, … plus app-skeleton/).
- Rust benchmark app: `laravel-rust/` in this repo. PHP app: `laravel-php/`.
- Workload: `k6/benchmark.js` (80% paginated feed incl. next/prev links, 20% detail).
- Contract: `laravel-ts/app/` is the TS mirror of `laravel-rust/src/`. The
  framework must make that code work as written. Changing the app API needs a
  note in your report explaining why.

## Layout
- `laravel-ts/packages/framework/src/http`        router, middleware, responses, errors  (W1)
- `laravel-ts/packages/framework/src/foundation`  Application builder, config/env, CLI   (W1)
- `laravel-ts/packages/framework/src/runtime`     node / bun / deno server adapters       (W1)
- `laravel-ts/packages/framework/src/db`          pool, query builder, Model, paginator, schema/migrations (W2)
- `laravel-ts/app`                                the chirper app (contract; all)
- `laravel-ts/conformance`                        golden fixtures + diff runner          (W3)
- `bench-local/`                                  local docker + k6 harness              (W4)
Seam between W1 and W2: route-model binding. A Model class exposes
`static resolveRouteBinding(value: string): Promise<Model | null>`; the router
calls it for `.bind(name, ModelClass)` and returns Laravel's 404 on null.
Responses: `json(x)` calls `x.toJSON()` (Model / Paginator implement it).

## Rules for every worker
- Work only in your slice's paths (+ package.json/lockfile edits you need).
- Commit to your own branch in your worktree. Do not push, do not open PRs.
- Toolchains: node 24, bun, deno via mise shims (`~/.local/share/mise/shims`),
  rust via `~/.cargo/bin`. Docker: use `sudo -n docker …` if the socket is denied.
- Use distinct docker project names/ports per worker (see your task) to avoid clashes.
- Finish with: branch name, head SHA, what works, what's stubbed, test command + result.
- Bounded task: stop when your done-criteria are met. No open-ended polishing.

## Scheduling policy (orchestrator)
Work is cut into bounded tasks. Before each dispatch round the orchestrator
reads Usage → Limits and gives the next task to the provider with the most
headroom relative to its window pace; reviews go to a different provider than
the author. Round 1: W1 Codex, W2 Claude, W3 Cursor, W4 Codex.
Round 2 (after merge): integration + first local benchmark run, then
cross-provider review.
