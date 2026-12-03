import type { ConnectionConfig, Driver, ExecResult, Executor, HeldConnection, Row, Value } from "../driver.ts";
import { timestampFromDate } from "../timestamp.ts";

// Bun's SQL client; only available (and only imported) on the Bun runtime.
interface BunResult extends Array<Row> {
  count?: number;
  lastInsertRowid?: number | bigint;
}

interface BunSql {
  // Parameterless `unsafe()` is COM_QUERY (text protocol). Parameterized calls may prepare,
  // but not through the per-connection cache the tagged form uses, so the driver does not call it.
  unsafe(sql: string, params?: unknown[]): Promise<BunResult>;
  begin<T>(fn: (tx: BunSql) => Promise<T>): Promise<T>;
  /** Check out one pooled connection. `release` returns it. */
  reserve(): Promise<ReservedSql>;
  close(): Promise<void>;
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<BunResult>;
}

interface ReservedSql extends BunSql {
  release(): void;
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
 * Bun's MySQL adapter prepares and caches the tagged-template form (binary protocol, one statement
 * per distinct text per connection — sqlx's `HasStatementCache`). `unsafe()` does not, so split the
 * builder's `?` placeholders into template segments. LIMIT/OFFSET are already literals, which keeps
 * the cache key stable per page.
 */
function prepared(sql: BunSql, text: string, params: readonly Value[]): Promise<BunResult> {
  const segments = text.split("?");
  if (segments.length !== params.length + 1) {
    throw new Error(`SQL has ${segments.length - 1} placeholders but ${params.length} parameters`);
  }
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
      const result = await prepared(sql, text, params);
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

  /** `Pool::acquire` via `Bun.SQL.reserve`: one connection, held until `release`. */
  async checkout(): Promise<HeldConnection> {
    const reserved = await this.#sql.reserve();
    const exec = executorOf(reserved);
    return {
      query: (sql, params) => exec.query(sql, params),
      execute: (sql, params) => exec.execute(sql, params),
      release: () => reserved.release(),
    };
  }

  transaction<T>(fn: (tx: Executor) => Promise<T>): Promise<T> {
    return this.#sql.begin((tx) => fn(executorOf(tx)));
  }

  close(): Promise<void> {
    return this.#sql.close();
  }
}
