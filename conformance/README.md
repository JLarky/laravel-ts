# Conformance Suite

Golden HTTP fixtures captured from `laravel-rust/` (and, for comparison, `laravel-php/`) running in production mode (`APP_ENV=production`, `APP_DEBUG=false`) against MySQL 8.4 seeded with the standard Chirper migrations (10 authors, 200 chirps).

## Contents

- `fixtures/` — 26 golden fixtures captured from `laravel-rust/` (13 requests × with/without `Accept: application/json`).
- `fixtures-php/` — 26 comparison fixtures captured from `laravel-php/` (Laravel 13.42 / PHP 8.5).
- `volatile.json` — response headers ignored during comparison (`date`, `x-request-id`, `content-length`, and hop-by-hop framing headers).
- `run.ts` — zero-dependency diff runner runnable under Node 24, Bun, or Deno.
- `capture.ts` — fixture capture script used to record responses verbatim (status, raw header pairs, exact UTF-8 + base64 body bytes).
- `docker-compose.yml` — MySQL 8.4 container (`127.0.0.1:33063`, database `chirper_rust`).

## Running

Start MySQL if needed:

```bash
sudo -n docker compose -p ltsw3 -f laravel-ts/conformance/docker-compose.yml up -d --wait
```

Run the conformance suite against any running server (`BASE_URL` can be passed as an argument or environment variable):

```bash
# Node 24
node laravel-ts/conformance/run.ts http://127.0.0.1:18003

# Bun
bun laravel-ts/conformance/run.ts http://127.0.0.1:18003

# Deno
deno run --allow-net --allow-read --allow-env laravel-ts/conformance/run.ts http://127.0.0.1:18003

# Or using BASE_URL and custom fixture directory
BASE_URL=http://127.0.0.1:18004 node laravel-ts/conformance/run.ts --fixtures laravel-ts/conformance/fixtures-php
```

`run.ts` sends raw HTTP requests via `node:http` / `node:https` so no hidden `Accept` or `Accept-Encoding` headers are injected. Paginator URLs are normalized by replacing the fixture origin and target `BASE_URL` origin with a placeholder before exact byte-for-byte comparison.

## Notable Laravel Rust Behaviours (Golden Truth)

### Header Set

- **Every response** includes:
  - `x-frame-options: SAMEORIGIN`
  - `x-content-type-options: nosniff`
  - `x-request-id: <32-char lowercase hex>` (volatile)
  - `date: <IMF-fixdate>` (volatile)
  - `content-length: <bytes>` (volatile across origins of different length)
- **`/api/v1/*` routes** (including `404` on `/api/v1/chirps/{chirp}` and `405` on `POST /api/v1/chirps`) also include CORS headers:
  - `vary: access-control-request-method, access-control-request-headers`
  - `access-control-allow-origin: *`
- **`GET /up`** returns `200` with an empty body (`0` bytes) and **no `content-type` header**. It does not include CORS headers.
- **`POST /api/v1/chirps` (405)** includes `allow: GET,HEAD` (no space after the comma).
- **Compression**: `laravel-rust` does not gzip responses natively even when `Accept-Encoding: gzip` is sent.
- **Trusted Host enforcement**: In `APP_ENV=production`, requests whose `Host` header does not match `APP_URL` are rejected with `400 {"message":"Bad request."}`.

### 404 & 405 Body Shape and `Accept` Handling

- **JSON error bodies** are compact (single-line, no spaces) with generic HTTP reason phrases:
  - `404`: `{"message":"Not Found"}` (`content-type: application/json`)
  - `405`: `{"message":"Method Not Allowed"}` (`content-type: application/json`)
- **Route-model binding 404s** (`GET /api/v1/chirps/201` and `GET /api/v1/chirps/abc`) **always return JSON** (`{"message":"Not Found"}`), even when no `Accept` header is sent.
- **Unknown route (`GET /nope`)**:
  - With `Accept: application/json`: `404`, `content-type: application/json`, `{"message":"Not Found"}`.
  - Without `Accept`: `404`, `content-type: text/html; charset=utf-8`, 3983-byte Laravel Rust HTML error page (`<title>404 Not Found</title>`).
- **Wrong method (`POST /api/v1/chirps`)**:
  - With `Accept: application/json`: `405`, `content-type: application/json`, `{"message":"Method Not Allowed"}`.
  - Without `Accept`: `405`, `content-type: text/html; charset=utf-8`, 4001-byte Laravel Rust HTML error page (`<title>405 Method Not Allowed</title>`), even though the route is under `/api/v1/` and still receives the API CORS headers.

### Paginator Format

- Keys appear in alphabetical order:
  `current_page`, `data`, `first_page_url`, `from`, `last_page`, `last_page_url`, `links`, `next_page_url`, `path`, `per_page`, `prev_page_url`, `to`, `total`.
- URLs use **unescaped forward slashes** (e.g. `"http://127.0.0.1:18003/api/v1/chirps?page=1"`).
- Each entry in `links` has four keys in order: `url`, `label`, `page`, `active`:
  - First link: `label: "&laquo; Previous"`, `url: null` and `page: null` on page 1.
  - Numbered links `"1"`..`"4"` with integer `page` and boolean `active`.
  - Last link: `label: "Next &raquo;"`, `url: null` and `page: null` on page 4 and past-the-end pages.
- **Edge pages** (200 chirps, `per_page: 50`, `last_page: 4`, ordered by `id DESC`):
  - `?page=0` and `?page=abc` fall back to `current_page: 1` (identical body to `/api/v1/chirps`).
  - `?page=4` (last page): `from: 151`, `to: 200`, `next_page_url: null`, `prev_page_url: "...?page=3"`.
  - `?page=5` (past the end): `current_page: 5`, `data: []`, `from: null`, `to: null`, `last_page: 4`, `next_page_url: null`, `prev_page_url: "...?page=4"`, and the Previous link has `page: 4` and `url: "...?page=4"`.

### Timestamp Format

- `created_at` and `updated_at` serialize as RFC 3339 UTC strings **without fractional seconds**: `"2026-01-01T00:00:00Z"`.

## Differences Between `laravel-rust` and `laravel-php`

The TS port targets **`laravel-rust/` (`fixtures/`)**. Compared to `laravel-php/` (`fixtures-php/`, Laravel 13.42 / PHP 8.5):

| Area | `laravel-rust` (`fixtures/`) | `laravel-php` (`fixtures-php/`) |
| --- | --- | --- |
| Timestamps | `"2026-01-01T00:00:00Z"` | `"2026-01-01T00:00:00.000000Z"` |
| JSON slashes in URLs | Unescaped (`http://...`) | Escaped (`http:\/\/...`) |
| 404 model-binding body | Compact `{"message":"Not Found"}` | Pretty-printed `{"message": "No query results for model [App\\Models\\Chirp] 201"}` |
| 404 unknown route JSON | Compact `{"message":"Not Found"}` | Pretty-printed `{"message": "The route nope could not be found."}` |
| 405 JSON body | Compact `{"message":"Method Not Allowed"}` | Pretty-printed `{"message": "The POST method is not supported for route api/v1/chirps. Supported methods: GET, HEAD."}` |
| `POST /api/v1/chirps` without `Accept` | HTML (`text/html; charset=utf-8`, 4001 B) | JSON (`application/json`, 108 B) |
| `Allow` header on 405 | `GET,HEAD` | `GET, HEAD` |
| `GET /up` `Content-Type` | Omitted | `text/html; charset=utf-8` |
| Security & tracing headers | `x-frame-options`, `x-content-type-options`, `x-request-id` | Not sent (`cache-control: no-cache, private` sent instead) |
| CORS `Vary` on `/api/v1/*` | `vary: access-control-request-method, access-control-request-headers` + `access-control-allow-origin: *` | `access-control-allow-origin: *` only (no `vary`) |
| HTML 404 page (`/nope`) | 3983-byte Laravel Rust error template | 6586-byte Laravel Blade template |
