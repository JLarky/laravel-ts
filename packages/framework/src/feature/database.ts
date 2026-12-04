/**
 * The `database` feature store (`feature/store.rs:425`) and `laravel::feature::table!()`
 * (`laravel-rust-database-macros-0.1.4/src/tables.rs:100`).
 */

import { quote } from "../db/builder.ts";
import type { Database } from "../db/connection.ts";
import { DatabaseManager } from "../db/manager.ts";
import type { Migration } from "../db/migrations.ts";
import type { Services } from "../foundation/container.ts";
import { Context } from "../foundation/context.ts";
import { isIdentifierPath } from "../cache/database.ts";
import { FeatureOptions, type FeatureConfig } from "./config.ts";
import { StoredValues, type FeatureStore } from "./store.ts";
import { ScopeKey } from "./types.ts";

/**
 * `laravel::feature::table!()`: the `features` table. Run it through `runMigrations`.
 * `id` bigint unsigned, unique `(name, scope)`, nullable datetime timestamps.
 */
export function featureTable(): Migration {
  return {
    name: "2026_01_04_000000_create_features_table",
    async migrate(tx) {
      await tx.schema().create("features", (table) => {
        table.id();
        table.string("name");
        table.string("scope");
        table.text("value");
        table.timestamps();
        table.unique(["name", "scope"]);
      });
    },
  };
}

function tableSql(table: string): string {
  if (!isIdentifierPath(table)) {
    throw new Error(
      `the feature store uses the table \`${table}\`, which must be letters, digits and underscores, optionally schema-qualified`,
    );
  }
  return quote(table);
}

function nowDatetime(): string {
  return new Date().toISOString().slice(0, 19).replace("T", " ");
}

/** The `features` table, on a connection or the default one (`store.rs:427`). */
export class DatabaseStore implements FeatureStore {
  readonly connection?: string;
  readonly table: string;

  constructor(config: Pick<FeatureConfig, "connection" | "table">) {
    this.connection = config.connection;
    this.table = config.table;
  }

  static fromServices(services: Services): DatabaseStore {
    const options = services.built(FeatureOptions);
    return new DatabaseStore(options?.config ?? { table: "features" });
  }

  #db(): Database {
    const manager = Context.expect("laravel::feature").services().built(DatabaseManager);
    if (manager === undefined) {
      throw new Error("the database feature store needs the database manager");
    }
    return this.connection === undefined ? manager.defaultConnection() : manager.connection(this.connection);
  }

  async getMany(features: readonly string[], scopes: readonly ScopeKey[]): Promise<StoredValues> {
    const found = new StoredValues();
    if (features.length === 0 || scopes.length === 0) return found;
    const sql = `select ${quote("name")}, ${quote("scope")}, ${quote("value")} from ${tableSql(this.table)} where ${quote("name")} in (${features.map(() => "?").join(", ")}) and ${quote("scope")} in (${scopes.map(() => "?").join(", ")})`;
    const rows = await this.#db().query(sql, [...features, ...scopes.map((scope) => scope.asStr())]);
    for (const row of rows) {
      found.set(String(row.name), new ScopeKey(String(row.scope)), String(row.value));
    }
    return found;
  }

  async add(feature: string, scope: ScopeKey, value: string): Promise<string | undefined> {
    // The row that won can be deleted before it's read, so try the insert again, a few times
    // (`store.rs:457`).
    for (let attempt = 0; attempt < 3; attempt++) {
      const now = nowDatetime();
      const inserted = await this.#db().execute(
        `insert ignore into ${tableSql(this.table)} (${quote("name")}, ${quote("scope")}, ${quote("value")}, ${quote("created_at")}, ${quote("updated_at")}) values (?, ?, ?, ?, ?)`,
        [feature, scope.asStr(), value, now, now],
      );
      if (inserted.affectedRows > 0) return undefined;

      const earlier = await this.#db().query(
        `select ${quote("value")} from ${tableSql(this.table)} where ${quote("name")} = ? and ${quote("scope")} = ? for share`,
        [feature, scope.asStr()],
      );
      if (earlier[0]?.value !== undefined && earlier[0].value !== null) {
        return String(earlier[0].value);
      }
    }
    throw new Error(
      `can't store the \`${feature}\` feature's value for \`${scope.asStr()}\`: another process keeps deleting it`,
    );
  }

  async set(feature: string, scope: ScopeKey, value: string): Promise<void> {
    const now = nowDatetime();
    await this.#db().execute(
      `insert into ${tableSql(this.table)} (${quote("name")}, ${quote("scope")}, ${quote("value")}, ${quote("created_at")}, ${quote("updated_at")}) values (?, ?, ?, ?, ?) on duplicate key update ${quote("value")} = ?, ${quote("updated_at")} = ?`,
      [feature, scope.asStr(), value, now, now, value, now],
    );
  }

  async updateAll(feature: string, value: string): Promise<void> {
    await this.#db().execute(
      `update ${tableSql(this.table)} set ${quote("value")} = ?, ${quote("updated_at")} = ? where ${quote("name")} = ?`,
      [value, nowDatetime(), feature],
    );
  }

  async forget(feature: string, scope: ScopeKey): Promise<void> {
    await this.#db().execute(
      `delete from ${tableSql(this.table)} where ${quote("name")} = ? and ${quote("scope")} = ?`,
      [feature, scope.asStr()],
    );
  }

  async purge(features: readonly string[]): Promise<void> {
    if (features.length === 0) return;
    await this.#db().execute(
      `delete from ${tableSql(this.table)} where ${quote("name")} in (${features.map(() => "?").join(", ")})`,
      [...features],
    );
  }

  async storedNames(): Promise<string[]> {
    const rows = await this.#db().query(`select distinct ${quote("name")} from ${tableSql(this.table)}`);
    return rows.map((row) => String(row.name));
  }
}
