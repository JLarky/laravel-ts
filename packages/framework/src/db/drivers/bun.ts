import type { ConnectionConfig, Driver, ExecResult, Executor, Row, Value } from "../driver.ts";
import { timestampFromDate } from "../timestamp.ts";

// Bun's SQL client; only available (and only imported) on the Bun runtime.
interface BunSql {
  unsafe(sql: string, params?: unknown[]): Promise<Row[] & { count?: number; lastInsertRowid?: number | bigint }>;
  begin<T>(fn: (tx: BunSql) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  // The tagged-template form (`sql\`...\``, `sql\`... ${value} ...\``) runs through the binary
  // protocol and prepares the statement, which Bun caches per connection.
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<Row[]>;
}

function normalize(rows: Row[]): Row[] {
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    for (const key in row) {
      const value = row[key];
      if (value instanceof Date) row[key] = timestampFromDate(value);
      else if (typeof value === "bigint") row[key] = Number(value);
    }
  }
  return rows;
}

/**
 * Run `text` through Bun's binary-protocol prepared path. The builder's SQL uses `?` only as
 * placeholders, so splitting on `?` yields the tagged-template string segments and the bound values
 * become the interpolations. Bun prepares each distinct text once and caches it per connection —
 * matching Rust's sqlx `HasStatementCache` — so LIMIT/OFFSET stay inlined as literals for a stable
 * statement text per page.
 */
function prepared(sql: BunSql, text: string, params: readonly Value[]): Promise<Row[]> {
  const segments = text.split("?");
  const strings = segments.slice();
  Object.defineProperty(strings, "raw", { value: segments.slice(), enumerable: false });
  return sql(strings as unknown as TemplateStringsArray, ...(params as unknown[]));
}

function executorOf(sql: BunSql): Executor {
  return {
    async query(text, params = []) {
      const result = await prepared(sql, text, params);
      return normalize(Array.from(result));
    },
    async execute(text, params = []): Promise<ExecResult> {
      const result = await sql.unsafe(text, params as unknown[]);
      return { affectedRows: Number(result.count ?? 0), insertId: Number(result.lastInsertRowid ?? 0) };
    },
  };
}

export class BunDriver implements Driver {
  readonly name = "bun" as const;
  readonly #sql: BunSql;
  readonly #exec: Executor;

  constructor(config: ConnectionConfig) {
    const { SQL } = (globalThis as unknown as { Bun: { SQL: new (options: object) => BunSql } }).Bun;
    this.#sql = new SQL({
      adapter: "mysql",
      hostname: config.host,
      port: config.port,
      username: config.user,
      password: config.password,
      database: config.database,
      max: config.maxConnections,
    });
    this.#exec = executorOf(this.#sql);
  }

  query(sql: string, params?: readonly Value[]) {
    return this.#exec.query(sql, params);
  }

  execute(sql: string, params?: readonly Value[]) {
    return this.#exec.execute(sql, params);
  }

  transaction<T>(fn: (tx: Executor) => Promise<T>): Promise<T> {
    return this.#sql.begin((tx) => fn(executorOf(tx)));
  }

  close(): Promise<void> {
    return this.#sql.close();
  }
}
