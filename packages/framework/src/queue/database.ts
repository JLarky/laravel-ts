/**
 * `queue/database.rs`: the database driver, failed jobs, and the jobs / failed_jobs / batch tables
 * (`laravel-rust-database-macros` `tables.rs:29-80`, MySQL types).
 *
 * A worker claims a row by moving `attempts` forward (`database.rs:161`). A renewal or release that
 * finds a different `attempts` value lost the reservation (`database.rs:218`, the renewal-after-release test).
 */

import { quote } from "../db/builder.ts";
import type { Database } from "../db/connection.ts";
import { defaultConnection } from "../db/manager.ts";
import type { Migration } from "../db/migrations.ts";
import type { Value } from "../db/driver.ts";
import { isIdentifierPath } from "../cache/database.ts";
import { addDelay, datetimeFromMs, datetimeNow, nowMillis } from "./clock.ts";
import { LEASE_MS, type QueueDriver, type QueueSizes, type Reservation, type ReservedJob } from "./driver.ts";
import { parseUuid } from "./uuid.ts";

const BULK_ROWS = 500;
const CANDIDATES = 5;

export function queueTables(): Migration {
  return {
    name: "0001_01_01_000002_create_jobs_table",
    async migrate(tx) {
      await tx.execute(
        `create table \`jobs\` (
          \`id\` bigint unsigned not null auto_increment primary key,
          \`queue\` varchar(255) not null,
          \`payload\` longtext not null,
          \`attempts\` int not null default 0,
          \`reserved_at\` datetime(6) null,
          \`available_at\` datetime(6) not null,
          \`created_at\` datetime(6) not null
        )`,
      );
      await tx.execute("alter table `jobs` add index `jobs_queue_index` (`queue`)");
      await tx.execute(
        `create table \`failed_jobs\` (
          \`id\` bigint unsigned not null auto_increment primary key,
          \`job_id\` varchar(36) not null,
          \`connection\` varchar(255) not null,
          \`queue\` varchar(255) not null,
          \`payload\` longtext not null,
          \`error\` longtext not null,
          \`failed_at\` datetime(6) not null,
          unique key \`failed_jobs_job_id_unique\` (\`job_id\`)
        )`,
      );
      await tx.execute(
        "alter table `failed_jobs` add index `failed_jobs_connection_queue_failed_at_index` (`connection`, `queue`, `failed_at`)",
      );
      await tx.execute(
        `create table \`job_batches\` (
          \`id\` varchar(36) not null,
          \`name\` varchar(255) null,
          \`total_jobs\` int not null,
          \`pending_jobs\` int not null,
          \`failed_jobs\` int not null,
          \`options\` longtext not null,
          \`created_at\` datetime(6) not null,
          \`cancelled_at\` datetime(6) null,
          \`finished_at\` datetime(6) null,
          primary key (\`id\`)
        )`,
      );
      await tx.execute(
        `create table \`job_batch_jobs\` (
          \`batch_id\` varchar(36) not null,
          \`job_id\` varchar(36) not null,
          \`status\` varchar(16) not null,
          primary key (\`batch_id\`, \`job_id\`)
        )`,
      );
    },
  };
}

export interface DatabaseQueueConfig {
  connection?: string;
  table: string;
  queue: string;
}

export class DatabaseQueueDriver implements QueueDriver {
  readonly table: string;

  constructor(config: DatabaseQueueConfig) {
    assertTable(config.table);
    this.table = config.table;
  }

  async push(queue: string, payload: string, delayMs: number): Promise<void> {
    const now = nowMillis();
    await defaultConnection().table(this.table).insert({
      queue,
      payload,
      attempts: 0,
      available_at: datetimeFromMs(addDelay(now, delayMs)),
      created_at: datetimeFromMs(now),
    });
  }

  async bulk(queue: string, payloads: readonly string[]): Promise<void> {
    const now = datetimeNow();
    for (let index = 0; index < payloads.length; index += BULK_ROWS) {
      const rows = payloads.slice(index, index + BULK_ROWS).map((payload) => ({
        queue,
        payload,
        attempts: 0,
        available_at: now,
        created_at: now,
      }));
      if (rows.length > 0) await defaultConnection().table(this.table).insert(rows);
    }
  }

  async reserve(queues: readonly string[]): Promise<ReservedJob | undefined> {
    for (const queue of queues) {
      const reserved = await this.#reserveQueue(queue);
      if (reserved) return reserved;
    }
    return undefined;
  }

  async clear(queue: string): Promise<number> {
    const result = await sql(`delete from ${quote(this.table)} where ${quote("queue")} = ?`, [queue]);
    return result.affectedRows;
  }

  async sizes(queue: string): Promise<QueueSizes> {
    const now = nowMillis();
    const available = availableSql();
    const lease = datetimeFromMs(now - LEASE_MS);
    const current = datetimeFromMs(now);
    const count = async (where: string, params: Value[]) => {
      const rows = await defaultConnection().query(
        `select count(*) as aggregate from ${quote(this.table)} where ${quote("queue")} = ? and (${where})`,
        [queue, ...params],
      );
      return Number(rows[0]?.aggregate ?? 0);
    };
    const pending = await count(available, [current, lease]);
    const delayed = await count(`${quote("reserved_at")} is null and ${quote("available_at")} > ?`, [current]);
    const reserved = await count(`${quote("reserved_at")} > ?`, [lease]);
    const oldest = await defaultConnection().query(
      `select ${quote("created_at")} as created_at from ${quote(this.table)} where ${quote("queue")} = ? and (${available}) order by ${quote("id")} limit 1`,
      [queue, current, lease],
    );
    const created = oldest[0]?.created_at;
    return {
      pending,
      delayed,
      reserved,
      oldestPending: created === undefined || created === null ? undefined : String(created),
      approximate: false,
    };
  }

  async #reserveQueue(queue: string): Promise<DatabaseJob | undefined> {
    for (;;) {
      const now = nowMillis();
      const current = datetimeFromMs(now);
      const lease = datetimeFromMs(now - LEASE_MS);
      const candidates = await defaultConnection().query(
        `select ${quote("id")} as id, ${quote("attempts")} as attempts from ${quote(this.table)}
         where ${quote("queue")} = ? and (${availableSql()}) order by ${quote("id")} limit ${CANDIDATES}`,
        [queue, current, lease],
      );
      if (candidates.length === 0) return undefined;
      for (const candidate of candidates) {
        const claimed = await this.#claim(Number(candidate.id), Number(candidate.attempts), now);
        if (claimed) return claimed;
      }
    }
  }

  async #claim(id: number, attempts: number, now: number): Promise<DatabaseJob | undefined> {
    const current = datetimeFromMs(now);
    const lease = datetimeFromMs(now - LEASE_MS);
    const claimed = await sql(
      `update ${quote(this.table)} set ${quote("attempts")} = ${quote("attempts")} + 1, ${quote("reserved_at")} = ?
       where ${quote("id")} = ? and ${quote("attempts")} = ? and (${availableSql()})`,
      [current, id, attempts, current, lease],
    );
    if (claimed.affectedRows === 0) return undefined;
    const rows = await defaultConnection().query(
      `select ${quote("queue")} as queue, ${quote("payload")} as payload from ${quote(this.table)}
       where ${quote("id")} = ? and ${quote("attempts")} = ? limit 1`,
      [id, attempts + 1],
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    return new DatabaseJob(this.table, id, String(row.queue), String(row.payload), attempts + 1);
  }
}

class DatabaseJob implements ReservedJob {
  readonly #table: string;
  readonly #id: number;
  readonly #queue: string;
  readonly #payload: string;
  readonly #attempts: number;

  constructor(table: string, id: number, queue: string, payload: string, attempts: number) {
    this.#table = table;
    this.#id = id;
    this.#queue = queue;
    this.#payload = payload;
    this.#attempts = attempts;
  }

  queue(): string {
    return this.#queue;
  }
  payload(): string {
    return this.#payload;
  }
  attempts(): number {
    return this.#attempts;
  }

  async renew(): Promise<Reservation> {
    const updated = await sql(
      `update ${quote(this.#table)} set ${quote("reserved_at")} = ?
       where ${quote("id")} = ? and ${quote("attempts")} = ? and ${quote("reserved_at")} is not null`,
      [datetimeNow(), this.#id, this.#attempts],
    );
    return updated.affectedRows > 0 ? "held" : "lost";
  }

  async delete(): Promise<Reservation> {
    const deleted = await sql(
      `delete from ${quote(this.#table)} where ${quote("id")} = ? and ${quote("attempts")} = ?`,
      [this.#id, this.#attempts],
    );
    return deleted.affectedRows > 0 ? "held" : "lost";
  }

  async release(delayMs: number): Promise<Reservation> {
    const released = await sql(
      `update ${quote(this.#table)} set ${quote("reserved_at")} = null, ${quote("available_at")} = ?
       where ${quote("id")} = ? and ${quote("attempts")} = ?`,
      [datetimeFromMs(addDelay(nowMillis(), delayMs)), this.#id, this.#attempts],
    );
    return released.affectedRows > 0 ? "held" : "lost";
  }
}

/** `(reserved_at is null and available_at <= ?) or reserved_at <= ?` (`database.rs:112`). */
function availableSql(): string {
  return `(${quote("reserved_at")} is null and ${quote("available_at")} <= ?) or ${quote("reserved_at")} <= ?`;
}

function assertTable(table: string): void {
  if (!isIdentifierPath(table)) {
    throw new Error(
      `the table \`${table}\` must be letters, digits and underscores, optionally schema-qualified`,
    );
  }
}

function sql(text: string, params: readonly Value[]) {
  return defaultConnection().execute(text, params);
}

export interface FailedJobRow {
  id: string;
  connection: string;
  queue: string;
  payload: string;
  error: string;
  failedAt: string;
}

/** `database.rs:259` `Failed`. */
export class FailedJobsStore {
  readonly table: string;

  constructor(table: string) {
    assertTable(table);
    this.table = table;
  }

  async record(job: FailedJobRow): Promise<void> {
    await this.forget(job.id);
    await defaultConnection().table(this.table).insert({
      job_id: job.id,
      connection: job.connection,
      queue: job.queue,
      payload: job.payload,
      error: job.error,
      failed_at: job.failedAt,
    });
  }

  async all(): Promise<FailedJobRow[]> {
    const rows = await defaultConnection().query(
      `select job_id, connection, queue, payload, error, failed_at from ${quote(this.table)} order by id desc`,
    );
    return rows.map(failedJob);
  }

  async find(id: string): Promise<FailedJobRow | undefined> {
    const rows = await defaultConnection().query(
      `select job_id, connection, queue, payload, error, failed_at from ${quote(this.table)} where job_id = ? limit 1`,
      [id],
    );
    const row = rows[0];
    return row === undefined ? undefined : failedJob(row);
  }

  async forget(id: string): Promise<boolean> {
    const result = await sql(`delete from ${quote(this.table)} where job_id = ?`, [id]);
    return result.affectedRows > 0;
  }

  async flush(before?: string): Promise<number> {
    if (before === undefined) {
      const result = await sql(`delete from ${quote(this.table)}`, []);
      return result.affectedRows;
    }
    const result = await sql(`delete from ${quote(this.table)} where failed_at < ?`, [before]);
    return result.affectedRows;
  }
}

function failedJob(row: Record<string, unknown>): FailedJobRow {
  const id = String(row.job_id);
  try {
    parseUuid(id);
  } catch (error) {
    throw new Error(`the failed job ID \`${id}\` isn't a job ID: ${error instanceof Error ? error.message : error}`);
  }
  return {
    id,
    connection: String(row.connection),
    queue: String(row.queue),
    payload: String(row.payload),
    error: String(row.error),
    failedAt: String(row.failed_at),
  };
}

/** The connection the driver uses. Named connections resolve through the database manager. */
export function queueDatabase(): Database {
  return defaultConnection();
}
