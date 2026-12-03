/**
 * Ports `laravel-rust-database-0.1.4/src/db.rs`'s `DatabaseManager` and the free functions that
 * resolve a connection through the request's context: `manager()` (`db.rs:786`),
 * `default_connection()` (`db.rs:802`) and `On::connection` (`db/builder.rs:212-218`), which
 * `Builder::execution` (`db/builder/execute.rs:1080-1085`) calls once per statement.
 *
 * Per statement Rust does, in this order:
 *
 * 1. `manager()`: `Context::expect` (the task's context, with its captured transaction and
 *    database defaults), then `Services::built::<DatabaseManager>` — one slot lookup in the
 *    container (`container/mod.rs:369`, `services.rs:268`).
 * 2. `default_connection_name()` (`db.rs:575`): the scope's default (`defaults::name`), else the
 *    registry's, copied out under its lock.
 * 3. `connection(name)` (`db.rs:658`): the registry lookup (`Entry` clone, `db.rs:663`) and
 *    `AnyConnection::new` (`neutral.rs:152`), which asks each backend whether it accepts the
 *    connection's source — PostgreSQL first, then MySQL — before wrapping the entry.
 *
 * The registry holds the one `Database` this slice has. Outside a context the facade is used
 * directly, which Rust cannot do (`manager()` panics there): the migrate command and the
 * database tests run outside a request.
 */

import { Context } from "../foundation/context.ts";
import { db, type Database } from "./connection.ts";
import { defaultName } from "./scope.ts";

/** `db.rs::DatabaseManager::id`: the identity `defaults` keys a scope's default connection by. */
const MANAGER_ID = 1;

/** `backend.rs:63` `has_scheme`: whether the connection's URL scheme is one the backend accepts. */
function hasScheme(scheme: string, schemes: readonly string[]): boolean {
  return schemes.includes(scheme);
}

const POSTGRES_SCHEMES = ["postgres", "postgresql"] as const;
const MYSQL_SCHEMES = ["mysql", "mariadb"] as const;

/** `db.rs::DatabaseManager`: the application's registered connections and its default name. */
export class DatabaseManager {
  readonly id = MANAGER_ID;
  readonly #registry: { default: string; connections: Map<string, Database> };

  constructor(connections: readonly Database[], defaultName: string) {
    this.#registry = { default: defaultName, connections: new Map(connections.map((entry) => [entry.name, entry])) };
  }

  /** `db.rs:575`: the scope's default connection name, or the registry's. */
  defaultConnectionName(): string {
    return defaultName(this.id) ?? this.#registry.default;
  }

  /** `db.rs:646` `default_connection`. */
  defaultConnection(): Database {
    return this.connection(this.defaultConnectionName());
  }

  /** `db.rs:658` `connection`: the entry registered under `name`, wrapped by `AnyConnection::new`. */
  connection(name: string): Database {
    const entry = this.#registry.connections.get(name);
    if (entry === undefined) throw new Error(`database connection \`${name}\` isn't defined`);
    return accepted(entry);
  }
}

/** `AnyConnection::new` (`neutral.rs:152-170`): the backend whose URL schemes match the entry's source. */
function accepted(entry: Database): Database {
  const scheme = entry.sqlDriver();
  if (hasScheme(scheme, POSTGRES_SCHEMES)) throw new Error(`database connection \`${entry.name}\` uses a disabled driver`);
  if (hasScheme(scheme, MYSQL_SCHEMES)) return entry;
  throw new Error(`database connection \`${entry.name}\` uses an unsupported or disabled driver`);
}

/**
 * `db::manager()` (`db.rs:786`): the current application's manager, from the task's context.
 * `undefined` outside a context.
 */
export function manager(): DatabaseManager | undefined {
  const context = Context.current();
  if (context === undefined) return undefined;
  const found = context.services().built(DatabaseManager);
  if (found === undefined) {
    throw new Error("`laravel::db::manager()` needs `DatabaseManager` registered with `app.instance(..)`, since it can't wait for a factory");
  }
  return found;
}

/** `On::Default.connection()` (`db/builder.rs:212`): the default connection, resolved when the query runs. */
export function defaultConnection(): Database {
  const found = manager();
  return found === undefined ? db : found.defaultConnection();
}
