/**
 * The `database` session driver (`laravel-rust-0.1.4/src/session/database.rs`).
 *
 * Rows live in `sessions` (`tables.rs:87`): `id`, nullable `user_id`, `ip_address`, `user_agent`,
 * `payload`, `last_activity`. Reads and writes use the application's one MySQL connection. A guest's
 * `user_id` is SQL NULL. `Write::Existing` updates; `Write::New` upserts so a regenerated id replaces
 * an expired row (`database.rs:92-98`).
 */

import { quote } from "../db/builder.ts";
import { isIdentifierPath } from "../cache/database.ts";
import type { Database } from "../db/connection.ts";
import type { Value } from "../db/driver.ts";
import type { Json } from "./attributes.ts";
import { systemNow } from "./clock.ts";
import type { Identity, SessionStore, Write } from "./store.ts";

type Sql = Pick<Database, "query" | "execute">;

export function assertSessionTable(table: string): void {
  if (!isIdentifierPath(table)) {
    throw new Error(
      `the session table \`${table}\` must be letters, digits and underscores, optionally schema-qualified`,
    );
  }
}

/** `session::table!()` compiled for MySQL (`tables.rs:87-96`). */
export async function createSessionsTable(database: Sql, table = "sessions"): Promise<void> {
  assertSessionTable(table);
  const index = table.replaceAll(".", "_");
  await database.execute(
    `create table if not exists ${quote(table)} (`
    + "`id` varchar(255) not null, "
    + "`user_id` bigint null, "
    + "`ip_address` varchar(45) null, "
    + "`user_agent` text null, "
    + "`payload` mediumtext not null, "
    + "`last_activity` datetime(6) not null, "
    + "primary key (`id`), "
    + `index \`${index}_user_id_index\` (\`user_id\`), `
    + `index \`${index}_last_activity_index\` (\`last_activity\`)`
    + ")",
  );
}

export class DatabaseStore implements SessionStore {
  readonly table: string;
  readonly #database: Sql;

  constructor(database: Sql, table = "sessions") {
    assertSessionTable(table);
    this.table = table;
    this.#database = database;
  }

  async read(id: string, lifetimeMs: number): Promise<string | undefined> {
    const rows = await this.#database.query(
      `select \`payload\` from ${quote(this.table)} where \`id\` = ? and \`last_activity\` >= from_unixtime(?)`,
      [id, idleSince(lifetimeMs)],
    );
    const payload = rows[0]?.payload;
    return typeof payload === "string" ? payload : payload === undefined || payload === null ? undefined : String(payload);
  }

  async write(id: string, payload: string, _lifetimeMs: number, identity: Identity, write: Write): Promise<void> {
    const userId = bindUserId(identity.userId);
    const now = Math.floor(systemNow() / 1000);
    if (write === "existing") {
      await this.#database.execute(
        `update ${quote(this.table)} set \`user_id\` = ?, \`ip_address\` = ?, \`user_agent\` = ?, \`payload\` = ?, \`last_activity\` = from_unixtime(?) where \`id\` = ?`,
        [userId, identity.ipAddress ?? null, identity.userAgent ?? null, payload, now, id],
      );
      return;
    }
    await this.#database.execute(
      `insert into ${quote(this.table)} (\`id\`, \`user_id\`, \`ip_address\`, \`user_agent\`, \`payload\`, \`last_activity\`) `
      + "values (?, ?, ?, ?, ?, from_unixtime(?)) as `new` on duplicate key update "
      + "`user_id` = `new`.`user_id`, `ip_address` = `new`.`ip_address`, `user_agent` = `new`.`user_agent`, "
      + "`payload` = `new`.`payload`, `last_activity` = `new`.`last_activity`",
      [id, userId, identity.ipAddress ?? null, identity.userAgent ?? null, payload, now],
    );
  }

  async destroy(id: string): Promise<void> {
    await this.#database.execute(`delete from ${quote(this.table)} where \`id\` = ?`, [id]);
  }

  async destroyOthers(userId: Json, except: string): Promise<void> {
    const bound = bindUserId(userId);
    if (bound === null) return;
    await this.#database.execute(
      `delete from ${quote(this.table)} where \`user_id\` = ? and \`id\` <> ?`,
      [bound, except],
    );
  }

  async collectGarbage(lifetimeMs: number): Promise<void> {
    await this.#database.execute(
      `delete from ${quote(this.table)} where \`last_activity\` < from_unixtime(?)`,
      [idleSince(lifetimeMs)],
    );
  }
}

function idleSince(lifetimeMs: number): number {
  return Math.floor((systemNow() - lifetimeMs) / 1000);
}

/** Integers bind as integers. Everything else that isn't a finite number is NULL or text. */
function bindUserId(userId: Json | undefined): Value {
  if (typeof userId === "number" && Number.isInteger(userId)) return userId;
  if (typeof userId === "string" && /^-?\d+$/.test(userId)) return Number(userId);
  if (userId === undefined || userId === null) return null;
  return JSON.stringify(userId);
}
