import type { Timestamp } from "./timestamp.ts";

export type Row = Record<string, unknown>;
export type Value = string | number | bigint | boolean | null | Date | Uint8Array;

export interface ExecResult {
  affectedRows: number;
  /** AUTO_INCREMENT id of the (first) inserted row; 0 if none. */
  insertId: number;
}

/** Something that runs SQL: a pool or a transaction. Rows come back already normalized (see Driver). */
export interface Executor {
  /** Run a statement that returns rows. `?` placeholders. */
  query(sql: string, params?: readonly Value[]): Promise<Row[]>;
  /** Run a statement that doesn't return rows (INSERT/UPDATE/DDL). */
  execute(sql: string, params?: readonly Value[]): Promise<ExecResult>;
}

/**
 * One physical connection checked out of the driver pool (`Pool::acquire`), which the framework's
 * parking holds onto between queries. `release` returns it to the driver.
 */
export interface HeldConnection extends Executor {
  release(): void;
}

/**
 * A database driver. Implementations must normalise results so models are runtime independent:
 *  - integer columns (incl. BIGINT within the safe range) are `number`
 *  - DATETIME/TIMESTAMP columns are {@link Timestamp} strings (`2026-01-01T00:00:00Z`)
 *  - NULL is `null`
 * The MySQL session time zone is `+00:00`.
 */
export interface Driver extends Executor {
  readonly name: "mysql2" | "bun";
  /** Check out one connection (`sqlx::Pool::acquire`). The caller releases it. */
  checkout(): Promise<HeldConnection>;
  transaction<T>(fn: (tx: Executor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface ConnectionConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  /** Pool size, `DB_MAX_CONNECTIONS` (default 20). */
  maxConnections: number;
  /** The SQL dialect (`config::database::Source::is_mariadb`): MariaDB when the URL names it. */
  dialect?: "mysql" | "mariadb";
  /**
   * `DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true`: let mysql2 fetch the server's RSA key for
   * caching_sha2_password over a cleartext socket. Only for local `wrangler dev` (set in `.dev.vars`).
   */
  allowPublicKeyRetrieval?: boolean;
}

export type { Timestamp };
