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
  close(): Promise<void>;
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<BunResult>;
}

function sqlOptions(config: ConnectionConfig, max: number): object {
  return {
    adapter: "mysql",
    hostname: config.host,
    port: config.port,
    username: config.user,
    password: config.password,
    database: config.database,
    max,
  };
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
  readonly #maxConnections: number;
  readonly #sql: BunSql;
  readonly #exec: Executor;
  /**
   * One leased handle per permitted connection for `Parking` to hold between statements. Queries
   * still run on the shared `SQL` pool: tagged-template execution on `reserve()` or `SQL({ max: 1 })`
   * is ~20–25% slower than on the pool at the same `max`, with no wire or JSON difference.
   */
  #leased?: HeldConnection[];
  #idle?: HeldConnection[];

  constructor(config: ConnectionConfig) {
    const { SQL } = (globalThis as unknown as { Bun: { SQL: new (options: object) => BunSql } }).Bun;
    this.#maxConnections = config.maxConnections;
    this.#sql = new SQL(sqlOptions(config, config.maxConnections));
    this.#exec = executorOf(this.#sql);
  }

  #ensureLeasedHandles(): void {
    if (this.#leased) return;
    const exec = this.#exec;
    this.#leased = Array.from({ length: this.#maxConnections }, () => ({
      query: (sql, params) => exec.query(sql, params),
      execute: (sql, params) => exec.execute(sql, params),
      release: () => {},
    }));
    this.#idle = this.#leased.slice();
  }

  query(sql: string, params?: readonly Value[]) {
    return this.#exec.query(sql, params);
  }

  execute(sql: string, params?: readonly Value[]) {
    return this.#exec.execute(sql, params);
  }

  /** `Pool::acquire`: a handle `Parking` can park; the pool picks the MySQL connection per query. */
  checkout(): Promise<HeldConnection> {
    this.#ensureLeasedHandles();
    const slot = this.#idle!.pop();
    if (!slot) return Promise.reject(new Error("couldn't acquire a connection"));
    const exec = this.#exec;
    return Promise.resolve({
      query: (sql, params) => exec.query(sql, params),
      execute: (sql, params) => exec.execute(sql, params),
      release: () => {
        this.#idle!.push(slot);
      },
    });
  }

  transaction<T>(fn: (tx: Executor) => Promise<T>): Promise<T> {
    return this.#sql.begin((tx) => fn(executorOf(tx)));
  }

  close(): Promise<void> {
    return this.#sql.close();
  }
}
