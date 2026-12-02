import { AsyncLocalStorage } from "node:async_hooks";
import { configFromEnv } from "./config.ts";
import type { ConnectionConfig, Driver, ExecResult, Executor, Row, Value } from "./driver.ts";
import { Builder } from "./builder.ts";
import { Schema } from "./schema.ts";

export type DriverName = "mysql2" | "bun";

function processEnv(): Record<string, string | undefined> {
  return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
}

/** `DB_DRIVER` (`mysql2` | `bun`), else `bun` when running on Bun and `mysql2` on Node and Deno. */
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

const transactions = new AsyncLocalStorage<Executor>();

/** The database facade: one lazily created connection pool per process. */
export class Database {
  #driver?: Promise<Driver>;
  #config?: ConnectionConfig;
  #name?: DriverName;

  /** Override the env-derived configuration (call before the first query). */
  configure(config: Partial<ConnectionConfig> & { driver?: DriverName }): this {
    if (this.#driver) throw new Error("database already connected; configure before the first query");
    const { driver, ...rest } = config;
    this.#config = { ...configFromEnv(), ...rest };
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

  async query(sql: string, params?: readonly Value[]): Promise<Row[]> {
    return (await this.executor()).query(sql, params);
  }

  async execute(sql: string, params?: readonly Value[]): Promise<ExecResult> {
    return (await this.executor()).execute(sql, params);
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
    return driver.transaction((executor) => transactions.run(executor, () => fn(new Transaction(this))));
  }

  async close(): Promise<void> {
    const driver = this.#driver;
    this.#driver = undefined;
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
