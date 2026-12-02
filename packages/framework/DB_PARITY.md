# DB parity: laravel-ts vs Laravel Rust (chirper slice)

Scope: the `GET /api/v1/chirps` feed and `GET /api/v1/chirps/{chirp}` detail JSON, and the DB behaviour
behind them. Everything below was derived from the Laravel Rust 0.1.4 sources in `~/laravel-rust-src/`
(`laravel-rust-database-0.1.4/src/pagination/mod.rs`, `…/model/loaded.rs`, `…/db/schema/*`,
`…/db/migrations.rs`, `laravel-rust-model-macros-0.1.4`, `laravel-rust-http-0.1.4/src/http/request.rs`) and is
locked in by tests (`test/paginator.test.ts` uses Rust's own expectations from
`laravel-rust-0.1.4/tests/pagination.rs`; `test/db.test.ts` snapshots against `test/fixtures/*.json`).

## Detail: `GET /api/v1/chirps/7`

```json
{
  "id": 7,
  "text": "Chirp 7",
  "author_id": 7,
  "created_at": "2026-01-01T00:00:00Z",
  "updated_at": "2026-01-01T00:00:00Z",
  "author": {
    "id": 7,
    "username": "author7",
    "created_at": "2026-01-01T00:00:00Z",
    "updated_at": "2026-01-01T00:00:00Z"
  }
}
```

* **Field order** is the struct's declaration order (`id, text, author_id, created_at, updated_at`); the
  relation field comes last (`#[belongs_to] author` is `#[serde(flatten)]`ed into the model's map, see
  `model-macros/src/relation.rs` and `model/loaded.rs::serialize_entries`). In TS the order is the table's column
  order (`SELECT *`), which the migration makes identical, followed by loaded relations in load order.
* **Unloaded relation** → the `author` key is omitted entirely (not `null`). `with_count`-style `author_count`
  keys are not implemented (the app doesn't use them).
* **Timestamps** are `jiff::Timestamp`'s serde form: RFC 3339, UTC, `Z` suffix, **no fractional part when it is
  zero**, otherwise the fraction with trailing zeros trimmed (`2026-02-03T04:05:06.12Z`). **Not** Laravel PHP's
  `2026-01-01T00:00:00.000000Z`. `Option<Timestamp>` `None` → `null`. TS: models carry the string
  (`type Timestamp = string`); drivers turn `DATETIME`/`TIMESTAMP` into it (`src/db/timestamp.ts`).
* **Integers** are JSON numbers (`BIGINT UNSIGNED` ids come back as JS numbers; fine below 2^53).
* Output is compact JSON (`serde_json::to_string`); `JSON.stringify` produces the same bytes, including
  `&laquo;`/`&raquo;` left unescaped in link labels.

## Feed: `GET /api/v1/chirps` (page 1; `data` cut to 2 of 50 items)

```json
{
  "current_page": 1,
  "data": [
    {
      "id": 200,
      "text": "Chirp 200",
      "author_id": 10,
      "created_at": "2026-01-01T00:00:00Z",
      "updated_at": "2026-01-01T00:00:00Z",
      "author": {
        "id": 10,
        "username": "author10",
        "created_at": "2026-01-01T00:00:00Z",
        "updated_at": "2026-01-01T00:00:00Z"
      }
    },
    {
      "id": 199,
      "text": "Chirp 199",
      "author_id": 9,
      "created_at": "2026-01-01T00:00:00Z",
      "updated_at": "2026-01-01T00:00:00Z",
      "author": {
        "id": 9,
        "username": "author9",
        "created_at": "2026-01-01T00:00:00Z",
        "updated_at": "2026-01-01T00:00:00Z"
      }
    }
  ],
  "first_page_url": "http://localhost/api/v1/chirps?page=1",
  "from": 1,
  "last_page": 4,
  "last_page_url": "http://localhost/api/v1/chirps?page=4",
  "links": [
    {
      "url": null,
      "label": "&laquo; Previous",
      "page": null,
      "active": false
    },
    {
      "url": "http://localhost/api/v1/chirps?page=1",
      "label": "1",
      "page": 1,
      "active": true
    },
    {
      "url": "http://localhost/api/v1/chirps?page=2",
      "label": "2",
      "page": 2,
      "active": false
    },
    {
      "url": "http://localhost/api/v1/chirps?page=3",
      "label": "3",
      "page": 3,
      "active": false
    },
    {
      "url": "http://localhost/api/v1/chirps?page=4",
      "label": "4",
      "page": 4,
      "active": false
    },
    {
      "url": "http://localhost/api/v1/chirps?page=2",
      "label": "Next &raquo;",
      "page": 2,
      "active": false
    }
  ],
  "next_page_url": "http://localhost/api/v1/chirps?page=2",
  "path": "http://localhost/api/v1/chirps",
  "per_page": 50,
  "prev_page_url": null,
  "to": 50,
  "total": 200
}
```

`paginate(50)` ⇒ `ORDER BY id DESC` over 200 seeded rows ⇒ 4 pages of exactly 50 (what `k6/benchmark.js`
`validPage` requires: `rows.length === 50`, every row has `id`, `text`, `author.id`).

Paginator serialisation (`pagination/mod.rs`, `impl Serialize for Paginator`):

* Top-level keys, in this order: `current_page, data, first_page_url, from, last_page, last_page_url, links,
  next_page_url, path, per_page, prev_page_url, to, total`. (Alphabetical, because the Rust serializer struct
  declares them so. Laravel PHP's order differs.)
* `from`/`to` are the 1-based positions of the first/last item on the page, or `null` for an empty page.
  `last_page = max(ceil(total / per_page), 1)`. `per_page` is at least 1.
* **URLs are absolute**: `path` = request origin + request path (`laravel_core::http::url::join`: path trimmed of
  `/`, query dropped), e.g. `http://localhost/api/v1/chirps`; page URLs are `{path}?page={n}`. Other query
  parameters of the request (e.g. `?sort=x`) are **not** carried (`with_query_string()` is not called by
  `Model::paginate`). `k6/benchmark.js` (`pageUrl`) accepts a link only if it is exactly `/api/v1/chirps?page=N`
  or `BASE_URL + /api/v1/chirps?page=N` (page 1 may also be bare), then follows `next_page_url` of page 1 and
  `prev_page_url` of page 2; Laravel Rust's absolute `http://host/api/v1/chirps?page=N` satisfies that.
  The origin is `scheme://host[:port]` from `X-Forwarded-Proto`/`X-Forwarded-Host`, else `Host`, else
  `localhost` (`request.rs::origin`) — the HTTP layer computes it and hands it over in `RequestContext`.
* `prev_page_url` is `null` on page 1, `next_page_url` is `null` on the last page.
* `links`: `[prev, …page windows…, next]`. Page entries are `{url, label, page, active}` (that key order);
  prev/next labels are the literal strings `&laquo; Previous` / `Next &raquo;` with `page: null, url: null` when
  there is no such page. A gap is `{"url": null, "label": "...", "active": false}` (no `page` key). Windows: if
  `last < 2*side+8` (side = 3) every page is listed; otherwise first two / current±3 / last two with `...`
  between (see `Paginator::windows`; ported verbatim, tested with Rust's vectors).
* **Page parsing**: `page.parse::<u64>()` clamped to `1..=u32::MAX`; missing, `0`, negative, `2.5`, `abc`,
  empty, or > u64 → page 1; `+3` → 3; huge-but-valid → `4294967295`. Page beyond the end → `data: []`,
  `from/to: null`, links still built, `current_page` echoes the request.
* Queries: `SELECT COUNT(*) …`, then (only if `offset < total`) `SELECT * … ORDER BY id DESC LIMIT 50 OFFSET n`,
  then **one** `SELECT * FROM authors WHERE id IN (…distinct author ids…)` for the eager load.

Last page (`?page=4`): `{
  "current_page": 4,
  "from": 151,
  "to": 200,
  "next_page_url": null,
  "prev_page_url": "http://localhost/api/v1/chirps?page=3"
}`.

## Route binding

`resolveRouteBinding("7")` → `SELECT * FROM chirps WHERE id = 7 LIMIT 1`, `null` if absent (W1 turns that
into Laravel's 404). Non-integer segments (`abc`, `1abc`, `-1`, `1.5`, empty, > 18 digits) are `null` without
querying: the Rust route key is a typed integer, whereas MySQL would coerce `'1abc'` to `1`.

## Schema / migrations

* `id()` → `bigint unsigned not null auto_increment primary key`; `string()` → `varchar(255) not null`;
  `foreignId()` → `bigint unsigned not null`; `.constrained()` → `constraint chirps_author_id_foreign foreign key
  (author_id) references authors (id)` (table = pluralised column name without `_id`); `timestamps()` → nullable
  `created_at`/`updated_at` `datetime(6)` (Rust's `time_precision` default is 6; `DB_TIME_PRECISION=0` → `datetime`).
* `migrations` table: `id` (`int unsigned` auto-increment), `migration` varchar(255), `batch` int. Pending
  migrations run in **name order** as one new batch, each in its own transaction together with its `migrations`
  insert; a failure rolls that migration back and aborts (`migration \`name\` failed: …`). Duplicate names are
  rejected. (MySQL DDL implicitly commits, as in Rust, so a half-run `create` can't be rolled back; seeds can.)
* The seed migration ports `values!{…}` inserts 1:1 (10 authors, 200 chirps, `author_id = (id-1)%10+1`,
  timestamps `2026-01-01 00:00:00`); it uses `db.table()`, which joins the migration's transaction.

## Connections

* `DATABASE_URL` (`mysql://user:pass@host:port/db`) or `DB_HOST/DB_PORT/DB_DATABASE/DB_USERNAME/DB_PASSWORD`;
  default `mysql://root@127.0.0.1:3306/chirper_ts`. `DB_MAX_CONNECTIONS` (default 20, must be ≥ 1) is the pool
  size (`mysql2` `connectionLimit` / `Bun.SQL` `max`), as Laravel Rust's `max_connections`.
* Driver: `DB_DRIVER=mysql2|bun`, else Bun → `Bun.SQL`, Node/Deno → `mysql2`.
* mysql2 sessions get `SET time_zone = '+00:00'` (sqlx runs UTC too) and `dateStrings` so no JS `Date` is created.

## Statement protocol

sqlx prepares every statement and caches it per connection (`HasStatementCache` on the backend;
`query.rs` fetches through that statement). Both TS drivers do the same for `query` and `execute`.
`LIMIT`/`OFFSET` stay inlined as integer literals (`builder.ts`, matching `compile.rs`'s `limit_offset`),
so a page's SQL text is stable and is one cached statement per connection, as in Rust.

* **mysql2** (`drivers/mysql2.ts`): `execute()` sends `COM_STMT_PREPARE` / `COM_STMT_EXECUTE` and caches
  the statement on the connection (`maxPreparedStatements`, default 16000). A repeated statement
  increments `Com_stmt_execute` and not `Com_stmt_prepare`. mysql2 3.26 (the locked version) binds a
  JavaScript number as `DOUBLE` unless the prepare response types that placeholder as an integer.
  MySQL 8.4 types `WHERE id = ?` on a bigint column as `LONGLONG`, and mysql2's `integerHint` then
  sends an integer. A `DOUBLE` in `LIMIT ?` is the case MySQL rejects, which is why limits stay
  literals. `dateStrings` applies to the binary protocol, so `datetime(6)` still arrives as text
  (`2026-02-03 04:05:06.120000`) and serialises the same way.
* **Bun** (`drivers/bun.ts`): the tagged-template form is the binary prepared path, and Bun caches it
  per connection (a repeated query increments `Com_stmt_execute` only). `SQL.unsafe()` with no
  parameters is `COM_QUERY`, so the driver splits the builder's `?` placeholders and calls the tagged
  form for every statement, including inside `begin()`. Insert results still carry `count` and
  `lastInsertRowid`. `SET`, `CREATE TABLE`, and `DROP TABLE` prepare on MySQL 8.4.

## Deviations (none change the JSON of the two endpoints)

1. **Bun session time zone** is not forced to `+00:00` (Bun.SQL has no per-connection init hook). It only matters
   for `NOW()`/`CURRENT_TIMESTAMP`; `DATETIME` values are decoded as UTC by Bun regardless of the host `TZ`
   (verified with `TZ=America/New_York`).
2. **Missing `belongs_to` row** throws (Rust: `BelongsTo<T>` load fails); a NULL FK also throws (no `Option` variant).
3. Not ported (unused by the app): `simple_paginate`, `cursor_paginate`, `with_query_string`/`appends`/`with_path`,
   `with_count`/aggregates, has-many & friends, soft deletes, read replicas, sticky connections.
4. The time precision/`DB_TIME_PRECISION`, `DB_READ_HOSTS`, `DB_WRITE_URL`, `DB_STICKY` env vars: only
   `DB_TIME_PRECISION` is honoured (schema only).
5. Rust app migrations take `&mut AnyTransaction`; TS ones take a `Transaction` (`tx.schema()`, `tx.table()`,
   `tx.query()`, `tx.execute()`) and `index.ts` exports `migrations` built by `defineMigrations({name: module})`
   instead of the `migrations!` macro scanning the directory.

## Seams for the other workers

* **W1 → db (request context)**: call once at boot
  `setRequestContextResolver(() => ({ origin, path, query }))` from `@laravel-ts/framework/db`, returning the
  context of the request being handled (`undefined` outside one). Interface:
  `interface RequestContext { origin: string; path: string; query: string }` where `origin` = `scheme://host[:port]`
  (forwarded headers honoured), `path` = URL path, `query` = raw query string without `?`. Without a resolver the
  db layer falls back to its own `AsyncLocalStorage` (`runWithRequestContext(ctx, fn)`).
* **W1 → db (binding)**: `static resolveRouteBinding(value: string): Promise<Model | null>` on every `Model`.
* **W1 → db (responses)**: `Model.toJSON()` and `Paginator.toJSON()`.
* **W1 → db (migrate command)**: `runMigrations(migrations, { starting?(name) })` returns the number that ran;
  `db.close()` ends the pool.
