import { AsyncLocalStorage } from "node:async_hooks";
import { onWorkers } from "../runtime/host.ts";
import { configFromEnv } from "./config.ts";
import type { ConnectionConfig, Driver, ExecResult, Executor, HeldConnection, Row, Value } from "./driver.ts";
import { Builder } from "./builder.ts";
import { Hooks, type SqlDriver } from "./diagnostics.ts";
import { Parking, type ConnectionLease } from "./pools.ts";
import { CONNECTION_ID, type RoutingState } from "./routing.ts";
import { runRead, runWrite } from "./query.ts";
import { captureAfterCommit, flushAfterCommit } from "./after-commit.ts";
import { transactions } from "./scope.ts";
import { Schema } from "./schema.ts";

/**
 * The connection checked out for the Worker request in progress. workerd rejects I/O objects
 * reused from another request, so the pool in {@link Parking} is not used on Workers: Hyperdrive
 * pools, and this scope holds one connection until the request's response is ready.
 */
const workerConnection = new AsyncLocalStorage<{ held?: Promise<HeldConnection> }>();

export type DriverName = "mysql2" | "bun";

function processEnv(): Record<string, string | undefined> {
  return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
}

/** `DB_DRIVER` (`mysql2` | `bun`), else `bun` on Bun and `mysql2` on Node, Deno, and Workers. */
export function detectDriver(env = processEnv()): DriverName {
  const requested = env.DB_DRIVER?.toLowerCase();
  if (requested) {
    if (requested === "bun") return "bun";
    if (requested === "mysql2" || requested === "mysql" || requested === "node" || requested === "deno") return "mysql2";
    throw new Error(`unknown DB_DRIVER \`${env.DB_DRIVER}\`; expected \`mysql2\` or \`bun\``);
  }
  return "Bun" in globalThis ? "bun" : "mysql2";
}

export async function createDriver(config: ConnectionConfig, name: DriverName = detectDriver()): Promise<Driver> {
  if (name === "bun") {
    if (!("Bun" in globalThis)) throw new Error("DB_DRIVER=bun needs the Bun runtime");
    return new (await import("./drivers/bun.ts")).BunDriver(config);
  }
  return new (await import("./drivers/mysql2.ts")).Mysql2Driver(config);
}

/** The database facade: one lazily created connection pool per process. */
export class Database {
  /** `db.rs::Entry::name`: the name the connection is registered under. */
  readonly name = processEnv().DB_CONNECTION ?? "mysql";
  /** `db.rs::Entry::id`: the identity a request's routing state is keyed by. */
  readonly id = CONNECTION_ID;
  /** `db.rs::Entry::diagnostics`: this connection's query hooks. */
  readonly hooks = new Hooks();

  #driver?: Promise<Driver>;
  #config?: ConnectionConfig;
  #name?: DriverName;
  #parking?: Parking;
  /** `Entry::pools`: the writer group. `reader` stays absent — this slice configures no read hosts. */
  #pools?: { reader: undefined; writer: Parking; sticky: false };

  /** Override the env-derived configuration (call before the first query). */
  configure(config: Partial<ConnectionConfig> & { driver?: DriverName }): this {
    if (this.#driver) throw new Error("database already connected; configure before the first query");
    const { driver, ...rest } = config;
    // A Worker passes Hyperdrive's endpoint in `rest`. Merging `process.env` first would read the
    // host's `DATABASE_URL`, which this isolate does not use.
    if (onWorkers()) this.#config = rest as ConnectionConfig;
    else this.#config = { ...configFromEnv(), ...rest };
    this.#name = driver;
    return this;
  }

  get config(): ConnectionConfig {
    return (this.#config ??= configFromEnv());
  }

  /** The pool's driver (created on first use). */
  driver(): Promise<Driver> {
    return (this.#driver ??= createDriver(this.config, this.#name ?? detectDriver()));
  }

  /** The executor queries should use: the ambient transaction (inside {@link transaction}) or the pool. */
  async executor(): Promise<Executor> {
    return transactions.getStore() ?? (await this.driver());
  }

  /** `db.rs::Entry::driver`: MySQL, or MariaDB when the source names MariaDB. */
  sqlDriver(): SqlDriver {
    return this.config.dialect === "mariadb" ? "mariadb" : "mysql";
  }

  /**
   * Run a read, as `Query::run` does per query (`query.rs:682-770`): the `laravel::db` span, the
   * `QueryInfo` with one `Binding` per bound value, the before-query guards, the request's
   * routing state, the statement's elapsed time, and the listener dispatch.
   */
  async query(sql: string, params?: readonly Value[]): Promise<Row[]> {
    return runRead(this, sql, params ?? []);
  }

  /** Run a statement on the writer, with the same per-query flow as {@link query}. */
  async execute(sql: string, params?: readonly Value[]): Promise<ExecResult> {
    return runWrite(this, sql, params ?? []);
  }

  /** `Connection::joined` (`connection.rs:223`): the transaction this task's queries join. */
  joinedTransaction(): Executor | undefined {
    return transactions.getStore();
  }

  /**
   * `Source::acquire` (`query.rs:102`) for a pooled query. `acquire_read` (`connection.rs:259`)
   * leases the writer when the connection has no reader group, without evaluating `uses_writer`.
   * `lease` (`connection.rs:186`) locks the pools again and checks out of the writer.
   */
  lease(read: boolean, state: RoutingState | undefined): Promise<ConnectionLease> {
    if (onWorkers()) return workerLease();
    const pools = this.#poolGroup();
    if (read && pools.reader !== undefined && !(state?.usesWriter(pools.sticky) ?? true)) {
      return pools.reader;
    }
    return this.#poolGroup().writer.lease();
  }

  /** `Entry::pools` (`db.rs:431`): the connection's pool group, created on first use. */
  #poolGroup(): { reader: undefined; writer: Parking; sticky: false } {
    return (this.#pools ??= { reader: undefined, writer: this.#parkingLot(), sticky: false });
  }

  #parkingLot(): Parking {
    return (this.#parking ??= new Parking(this.config.maxConnections, async () => {
      const driver = await this.driver();
      return driver.checkout();
    }));
  }

  /** A query builder on `name` that returns plain rows. */
  table(name: string): Builder<Row> {
    return new Builder<Row>(name);
  }

  schema(): Schema {
    return new Schema(this);
  }

  /**
   * Run `fn` in a transaction. Queries made inside it (through this facade, models or builders) use
   * the transaction. Commits when `fn` resolves, rolls back when it throws.
   */
  async transaction<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
    const driver = await this.driver();
    // Held until after COMMIT (`db/callbacks.rs`). A throw rolls back and drops the work.
    const pending: Array<() => Promise<void>> = [];
    const result = await driver.transaction((executor) =>
      transactions.run(executor, () => captureAfterCommit(pending, () => fn(new Transaction(this)))),
    );
    await flushAfterCommit(pending);
    return result;
  }

  async close(): Promise<void> {
    const parking = this.#parking;
    const driver = this.#driver;
    this.#parking = undefined;
    this.#pools = undefined;
    this.#driver = undefined;
    parking?.close();
    if (driver) await (await driver).close();
  }
}

/** What a migration receives: `tx.schema()` and `tx.table()` run inside the migration's transaction. */
export class Transaction {
  private readonly database: Database;
  constructor(database: Database) {
    this.database = database;
  }
  schema(): Schema {
    return this.database.schema();
  }
  table(name: string): Builder<Row> {
    return this.database.table(name);
  }
  query(sql: string, params?: readonly Value[]): Promise<Row[]> {
    return this.database.query(sql, params);
  }
  execute(sql: string, params?: readonly Value[]): Promise<ExecResult> {
    return this.database.execute(sql, params);
  }
}

export const db = new Database();

/**
 * Run `fn` with a Worker request scope. The connection is opened on the first query only, so
 * requests that never touch the database (`/up`, 404s) don't pay a Hyperdrive round trip, and it
 * is closed when `fn` settles.
 */
export async function withWorkerConnection<T>(fn: () => Promise<T>): Promise<T> {
  const slot: { held?: Promise<HeldConnection> } = {};
  try {
    return await workerConnection.run(slot, fn);
  } finally {
    const held = await slot.held?.catch(() => undefined);
    if (held) await Promise.resolve(held.release());
  }
}

/** The request's connection, opened on first use. `finish` does not release it. */
function workerLease(): Promise<ConnectionLease> {
  const slot = workerConnection.getStore();
  if (!slot) return Promise.reject(new Error("couldn't acquire a connection"));
  slot.held ??= db.driver().then((driver) => driver.checkout());
  return slot.held.then((connection) => ({ connection, finish() {} }));
}
