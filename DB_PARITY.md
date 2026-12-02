# Database driver parity (MySQL)

The benchmark measures the read path (paginated feed + detail), so the DB layer must issue SQL the
same way Laravel Rust's `sqlx` does: binary-protocol **prepared statements**, prepared once per
distinct statement text and cached per connection (`HasStatementCache`). This keeps the server from
re-parsing the same query on every request and matches how `laravel-rust-database`'s
`query.rs::fetch_all` and `backend.rs` operate.

Both TS drivers run the row-returning (`Executor.query`) path through prepared statements:

- **mysql2** (`drivers/mysql2.ts`): `pool.execute()` (rather than `pool.query()`), which uses MySQL's
  `COM_STMT_PREPARE`/`COM_STMT_EXECUTE` binary protocol and caches the prepared statement per
  connection (LRU, `maxPreparedStatements`, default 16000).
- **Bun** (`drivers/bun.ts`): the `SQL` tagged-template form, which Bun's MySQL adapter runs through
  the binary protocol and caches per connection. `Bun.SQL.unsafe()` sends parameterless statements
  over the text protocol, so the driver splits the generated SQL on its `?` placeholders and invokes
  the tagged form to force the prepared path for every `query`.

Statements that can't carry bind parameters still work: both drivers verify the full set of
statements the framework issues (`SET`, `SHOW`, `CREATE`/`DROP TABLE`, `INSERT`, `DELETE`) prepares
cleanly against MySQL 8.4, so the DDL/DML path (`Executor.execute`) also uses prepared statements on
mysql2. On Bun the DML/DDL path stays on `unsafe()`, which already uses the binary protocol when a
statement has parameters and the text protocol (no prepare) for parameterless DDL.

## Statement-text stability

`LIMIT`/`OFFSET` are inlined into the SQL text as literals (see `db/builder.ts`, mirroring
`laravel-rust-database`'s `compile.rs::limit_offset`), never bound as parameters. The statement cache
key is the SQL text, so a page's query text — e.g. `SELECT * FROM `chirps` ORDER BY `id` DESC LIMIT 50
OFFSET 50` — is stable and gets one cached prepared statement per connection, exactly as Rust does.

## Integer parameters

Prepared-statement parameters are bound with the binary protocol, not interpolated. mysql2 encodes a
JavaScript number using the server's parameter type hint (its `integerHint` path) when the statement's
parameter column is an integer type, so `WHERE id = ?` binds an integer rather than a `DOUBLE`. Bun
binds values the same way through the binary protocol. Both were verified byte-identical against the
text-protocol output by the DB tests and the conformance suite.
