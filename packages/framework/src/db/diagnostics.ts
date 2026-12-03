/**
 * Ports `laravel-rust-database-0.1.4/src/db/diagnostics.rs`: the `QueryInfo` a query builds on
 * every run, the bound values as listeners see them, and the hooks the manager (`db::listen`,
 * `DatabaseManager::before_executing`) and a connection (`Connection::listen`,
 * `Connection::before_executing`) register.
 *
 * Rust runs both dispatches on every query even when no hook is registered:
 * `Entry::before_query` (`diagnostics.rs:184`) before the query acquires a connection, and
 * `Entry::record_query` (`diagnostics.rs:191`) after it succeeds. Each call locks the manager's
 * and the entry's `Diagnostics`, clones the (usually empty) hook lists, and iterates them; this
 * port walks the same two lists (the manager's first, as `Entry::hooks` orders them,
 * `diagnostics.rs:197-202`).
 */

/** The SQL dialect of the connection a query ran on (`diagnostics.rs::Driver`). */
export type SqlDriver = "mysql" | "mariadb" | "postgresql" | "sqlite";

/**
 * A bound value as query listeners see it (`diagnostics.rs::Binding`): the value's type, and the
 * value itself only when the query bound it with `bind_visible` (never on this slice's paths).
 * Rust reports `std::any::type_name::<T>()`; this reports the ECMAScript type of the bound value.
 */
export interface Binding {
  typeName: string;
  value?: string;
}

/**
 * Details about a query that ran (`diagnostics.rs::QueryInfo`), built by every query before it
 * acquires a connection (`query.rs::start`) and handed to listeners after it succeeds
 * (`query.rs::767`, `entry.record_query(&info)`).
 */
export interface QueryInfo {
  /** The name of the connection the query ran on. */
  connection: string;
  /** The connection's SQL dialect. */
  driver: SqlDriver;
  /** The SQL as sent, with placeholders. */
  sql: string;
  /** The bound values, in placeholder order. */
  bindings: Binding[];
  /** Whether a read method ran the query. */
  read: boolean;
  /** Whether the query joined a transaction open on its connection. */
  joinedTransaction: boolean;
  /** How long the database took to run the query, in milliseconds (Rust: `ExactDuration`). */
  elapsed: number;
  /** Where the framework built the query. */
  location: string;
}

/** `db::listen`'s callback (`diagnostics.rs::Listener`). */
export type QueryListener = (info: QueryInfo) => void;

/** `DatabaseManager::before_executing`'s callback (`diagnostics.rs::Before`). */
export type BeforeQuery = (info: QueryInfo) => void;

/** The hooks of one `Diagnostics` (`diagnostics.rs::Hooks`). */
export class Hooks {
  readonly listeners: QueryListener[] = [];
  readonly before: BeforeQuery[] = [];
}

/** `db::listen(callback)` (`db.rs:1039`): called after each successful query on every connection. */
export function listen(callback: QueryListener): void {
  managerHooks.listeners.push(callback);
}

/** `DatabaseManager::before_executing(callback)`: called before every query acquires a connection. */
export function beforeExecuting(callback: BeforeQuery): void {
  managerHooks.before.push(callback);
}

/** The manager's hooks (`DatabaseManager.diagnostics`), consulted before the connection's own. */
const managerHooks = new Hooks();

/**
 * `Entry::hooks` (`diagnostics.rs:197`): clone each diagnostics list, the manager's first, then
 * the connection's. The clones are the dispatch even when both lists are empty.
 */
function cloneHooks<T>(select: (hooks: Hooks) => T[], connection: Hooks): T[] {
  return select(managerHooks).slice().concat(select(connection).slice());
}

/**
 * `Entry::before_query` (`diagnostics.rs:184`): every manager hook, then every connection hook.
 * A hook that throws stops the query, as a `Result::Err` return does in Rust.
 */
export function beforeQuery(connection: Hooks, info: QueryInfo): void {
  for (const callback of cloneHooks((hooks) => hooks.before, connection)) callback(info);
}

/** `Entry::record_query` (`diagnostics.rs:191`): every manager listener, then the connection's. */
export function recordQuery(connection: Hooks, info: QueryInfo): void {
  for (const listener of cloneHooks((hooks) => hooks.listeners, connection)) listener(info);
}

/** The bound value as a `Binding` (`query.rs::push`): its type, never its value. */
export function bindingOf(value: unknown): Binding {
  const typeName =
    typeof value === "bigint" ? "bigint"
    : value instanceof Uint8Array ? "Uint8Array"
    : typeof value;
  return { typeName };
}
