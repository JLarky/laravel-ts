import mysql from "mysql2";
import type { Connection, ConnectionOptions, ExecuteValues, Pool, PoolConnection } from "mysql2";
import { onWorkers } from "../../runtime/host.ts";
import type { ConnectionConfig, Driver, ExecResult, Executor, HeldConnection, Row, Value } from "../driver.ts";
import { timestampFromDatetime } from "../timestamp.ts";

// mysql2 column type codes for DATETIME / TIMESTAMP.
const TIMESTAMP = 7;
const DATETIME = 12;

interface FieldPacket {
  name: string;
  columnType?: number;
}

/** DATETIME/TIMESTAMP columns come back as `YYYY-MM-DD HH:MM:SS` text (dateStrings); make them Timestamps. */
function normalize(rows: Row[], fields: FieldPacket[] | undefined): Row[] {
  if (!fields || rows.length === 0) return rows;
  let dates: string[] | undefined;
  for (const field of fields) {
    if (field.columnType === DATETIME || field.columnType === TIMESTAMP) (dates ??= []).push(field.name);
  }
  if (!dates) return rows;
  for (const row of rows) {
    for (const name of dates) {
      const value = row[name];
      if (typeof value === "string") row[name] = timestampFromDatetime(value);
    }
  }
  return rows;
}

type Queryable = Pick<Pool, "execute"> | Pick<PoolConnection, "execute"> | Pick<Connection, "execute">;

/** A pooled connection or a single Workers session. Both speak the callback API `executorOf` uses. */
type Session = Queryable & {
  beginTransaction(callback: (error: Error | null) => void): void;
  commit(callback: (error: Error | null) => void): void;
  rollback(callback: (error: Error | null) => void): void;
};

/**
 * mysql2 3.13.0 added `disableEval` so the driver can parse rows without `eval`, which workerd
 * does not provide. Hyperdrive's mysql2 guide requires that option and a connection per request.
 * https://developers.cloudflare.com/hyperdrive/examples/connect-to-mysql/mysql-drivers-and-libraries/mysql2/
 */
function sessionOptions(config: ConnectionConfig): ConnectionOptions {
  return {
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    dateStrings: ["DATETIME", "TIMESTAMP", "DATE"],
    timezone: "Z",
    charset: "utf8mb4",
    disableEval: true,
    // A keep-alive timer would outlive the request and touch the socket from another turn.
    enableKeepAlive: false,
    // Local MySQL 8.4 speaks caching_sha2_password and the Hyperdrive local socket is not TLS, so
    // mysql2 needs this to fetch the server's public key. Opt-in (`.dev.vars`), never on by default.
    allowPublicKeyRetrieval: config.allowPublicKeyRetrieval ?? false,
  };
}

function openSession(options: ConnectionOptions): Promise<Connection> {
  const connection = mysql.createConnection(options);
  return new Promise((resolve, reject) => {
    connection.query("SET time_zone = '+00:00'", (error) => {
      if (!error) {
        resolve(connection);
        return;
      }
      connection.end(() => reject(error));
    });
  });
}

function endSession(connection: Connection): Promise<void> {
  return new Promise((resolve) => {
    connection.end(() => resolve());
  });
}

async function transact<T>(connection: Session, done: () => void | Promise<void>, fn: (tx: Executor) => Promise<T>): Promise<T> {
  const call = (method: "beginTransaction" | "commit" | "rollback") =>
    new Promise<void>((resolve, reject) => connection[method]((error) => (error ? reject(error) : resolve())));
  try {
    await call("beginTransaction");
    const result = await fn(executorOf(connection));
    await call("commit");
    return result;
  } catch (error) {
    await call("rollback").catch(() => {});
    throw error;
  } finally {
    await done();
  }
}

function executorOf(target: Queryable): Executor {
  // `execute()` runs statements through MySQL's binary protocol: the server prepares each distinct
  // SQL text once and mysql2 caches the prepared statement per connection (maxPreparedStatements,
  // default 16000), matching Rust's sqlx `HasStatementCache`. LIMIT/OFFSET are inlined as literals
  // by the query builder, so the statement text — and therefore the cache key — is stable per page.
  const run = (sql: string, params: readonly Value[]) =>
    new Promise<[unknown, FieldPacket[] | undefined]>((resolve, reject) => {
      (target as Pool).execute(sql, params as unknown as ExecuteValues[], (error, result, fields) =>
        error ? reject(error) : resolve([result, fields as FieldPacket[] | undefined]),
      );
    });
  return {
    async query(sql, params = []) {
      const [result, fields] = await run(sql, params);
      return normalize(result as Row[], fields);
    },
    async execute(sql, params = []): Promise<ExecResult> {
      const [result] = await run(sql, params);
      const header = result as { affectedRows?: number; insertId?: number };
      return { affectedRows: header.affectedRows ?? 0, insertId: Number(header.insertId ?? 0) };
    },
  };
}

export class Mysql2Driver implements Driver {
  readonly name = "mysql2" as const;
  /** Absent on Workers: Hyperdrive pools, and a connection cannot outlive its request. */
  readonly #pool: Pool | undefined;
  readonly #exec: Executor | undefined;
  readonly #session: ConnectionOptions | undefined;

  constructor(config: ConnectionConfig) {
    if (onWorkers()) {
      this.#session = sessionOptions(config);
      return;
    }
    this.#pool = mysql.createPool({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      database: config.database,
      connectionLimit: config.maxConnections,
      // Times are stored and exchanged as UTC; keep them as text and format them ourselves.
      dateStrings: ["DATETIME", "TIMESTAMP", "DATE"],
      timezone: "Z",
      charset: "utf8mb4",
    });
    // Commands on a connection run in order, so this lands before the first query on it.
    this.#pool.on("connection", (connection) => {
      connection.query("SET time_zone = '+00:00'");
    });
    this.#exec = executorOf(this.#pool);
  }

  query(sql: string, params?: readonly Value[]) {
    if (this.#exec) return this.#exec.query(sql, params);
    return this.#oneshot((exec) => exec.query(sql, params));
  }

  execute(sql: string, params?: readonly Value[]) {
    if (this.#exec) return this.#exec.execute(sql, params);
    return this.#oneshot((exec) => exec.execute(sql, params));
  }

  /** `Pool::acquire`: one connection, held until `release` (the framework parks it between queries). */
  checkout(): Promise<HeldConnection> {
    const pool = this.#pool;
    if (!pool) return this.#checkoutSession();
    return new Promise((resolve, reject) => {
      pool.getConnection((error, connection) => {
        if (error || !connection) {
          reject(error ?? new Error("couldn't acquire a connection"));
          return;
        }
        const exec = executorOf(connection);
        resolve({
          query: (sql, params) => exec.query(sql, params),
          execute: (sql, params) => exec.execute(sql, params),
          release: () => connection.release(),
        });
      });
    });
  }

  async transaction<T>(fn: (tx: Executor) => Promise<T>): Promise<T> {
    const pool = this.#pool;
    if (!pool) {
      const connection = await openSession(this.#sessionOptions());
      return transact(connection, () => endSession(connection), fn);
    }
    const connection = await new Promise<PoolConnection>((resolve, reject) =>
      pool.getConnection((error, connection) => (error ? reject(error) : resolve(connection))),
    );
    return transact(connection, () => connection.release(), fn);
  }

  close(): Promise<void> {
    const pool = this.#pool;
    if (!pool) return Promise.resolve();
    return new Promise((resolve, reject) => pool.end((error) => (error ? reject(error) : resolve())));
  }

  #sessionOptions(): ConnectionOptions {
    if (!this.#session) throw new Error("couldn't acquire a connection");
    return this.#session;
  }

  async #checkoutSession(): Promise<HeldConnection> {
    const connection = await openSession(this.#sessionOptions());
    const exec = executorOf(connection);
    return {
      query: (sql, params) => exec.query(sql, params),
      execute: (sql, params) => exec.execute(sql, params),
      release: () => endSession(connection),
    };
  }

  async #oneshot<T>(run: (exec: Executor) => Promise<T>): Promise<T> {
    const held = await this.#checkoutSession();
    try {
      return await run(held);
    } finally {
      await Promise.resolve(held.release());
    }
  }
}
