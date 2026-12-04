/**
 * `laravel-rust-core` `config/queue.rs`: named connections, failed jobs, and batches.
 *
 * Redis, SQS, and Laravel Cloud connections can be *named* (the defaults include them) but their
 * drivers are not ported. Using one fails the way the crate does without that feature
 * (`queue.rs:570-585`).
 */

import { isIdentifierPath } from "../cache/database.ts";

export interface DatabaseQueue {
  readonly driver: "database";
  readonly connection?: string;
  readonly table: string;
  readonly queue: string;
}

export interface RedisQueue {
  readonly driver: "redis";
  readonly connection: string;
  readonly queue: string;
}

export interface SqsQueue {
  readonly driver: "sqs";
  readonly queue: string;
}

export interface CloudQueue {
  readonly driver: "cloud";
  readonly queue: string;
}

export interface CustomQueue {
  readonly driver: "custom";
  /** The factory name, matched case-insensitively (`config/queue.rs:228`). */
  readonly name: string;
  readonly queue: string;
  readonly settings?: unknown;
}

export type ConnectionConfig =
  | DatabaseQueue
  | RedisQueue
  | SqsQueue
  | CloudQueue
  | { readonly driver: "sync" }
  | { readonly driver: "discard" }
  | CustomQueue;

export interface FailedDatabase {
  readonly driver: "database";
  readonly connection?: string;
  readonly table: string;
}

export type FailedJobs = FailedDatabase | { readonly driver: "discard" };

export interface BatchConfig {
  readonly connection?: string;
  readonly table: string;
  readonly jobsTable: string;
}

export interface QueueConfig {
  default: string;
  connections: Record<string, ConnectionConfig>;
  failed: FailedJobs;
  batches: BatchConfig;
}

export function databaseQueue(partial: Partial<Omit<DatabaseQueue, "driver">> = {}): DatabaseQueue {
  return { driver: "database", table: "jobs", queue: "default", ...partial };
}

/** `Queue::default` plus `from_env` (`config/queue.rs:58-96`), without opening a connection. */
export function queueFromEnv(env: Record<string, string | undefined> = processEnv()): QueueConfig {
  const database = databaseQueue({
    connection: env.DB_QUEUE_CONNECTION,
    table: env.DB_QUEUE_TABLE ?? "jobs",
    queue: env.DB_QUEUE ?? "default",
  });
  return {
    default: env.QUEUE_CONNECTION ?? "database",
    connections: {
      database,
      redis: { driver: "redis", connection: env.REDIS_QUEUE_CONNECTION ?? "default", queue: env.REDIS_QUEUE ?? "default" },
      sqs: { driver: "sqs", queue: env.SQS_QUEUE ?? "default" },
      sync: { driver: "sync" },
      discard: { driver: "discard" },
    },
    failed: {
      driver: "database",
      connection: env.DB_QUEUE_FAILED_CONNECTION,
      table: env.DB_QUEUE_FAILED_TABLE ?? "failed_jobs",
    },
    batches: { table: "job_batches", jobsTable: "job_batch_jobs" },
  };
}

/** `ConnectionConfig::driver` (`config/queue.rs:166`). */
export function driverName(config: ConnectionConfig): string {
  if (config.driver === "custom") return config.name;
  return config.driver;
}

/** `ConnectionConfig::queue` (`config/queue.rs:181`). */
export function connectionQueue(config: ConnectionConfig): string {
  if (config.driver === "sync" || config.driver === "discard") return "default";
  return config.queue;
}

/**
 * `queue::validate` (`queue.rs:613`). Throws the startup message. Redis, SQS, and Cloud are
 * allowed as names; their drivers fail later, when a connection is opened.
 */
export function validateQueueConfig(config: QueueConfig, names: Iterable<[string, string]>): void {
  if (config.connections[config.default] === undefined) {
    throw new Error(`the default queue connection \`${config.default}\` isn't defined`);
  }
  const tables: [string, string][] = [];
  for (const [name, connection] of Object.entries(config.connections)) {
    if (connection.driver === "database") tables.push([`queue connection \`${name}\` uses`, connection.table]);
  }
  tables.push(["batches use", config.batches.table], ["batches use", config.batches.jobsTable]);
  if (config.failed.driver === "database") tables.push(["failed jobs use", config.failed.table]);
  for (const [user, table] of tables) {
    if (!isIdentifierPath(table)) {
      throw new Error(
        `${user} the table \`${table}\`, which must be letters, digits and underscores, optionally schema-qualified`,
      );
    }
  }
  duplicateNames("jobs", '#[job(name = "..")]', names);
}

/**
 * `job.rs:439` `duplicate_names`. Reports the alphabetically first shared name.
 * Type names are joined with ` and `, matching the Rust `join(" and ")`.
 */
export function duplicateNames(kind: string, rename: string, types: Iterable<[string, string]>): void {
  const named = new Map<string, string[]>();
  for (const [name, typeName] of types) {
    const list = named.get(name);
    if (list === undefined) named.set(name, [typeName]);
    else list.push(typeName);
  }
  const duplicates = [...named.entries()].filter(([, list]) => list.length > 1).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const first = duplicates[0];
  if (first === undefined) return;
  const [name, typeNames] = first;
  throw new Error(
    `the ${kind} ${typeNames.map((type) => `\`${type}\``).join(" and ")} are all named \`${name}\`: give each its own \`${rename}\``,
  );
}

function processEnv(): Record<string, string | undefined> {
  return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
}
