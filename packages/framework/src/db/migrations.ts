import { db, type Database, type Transaction } from "./connection.ts";

/**
 * A migration: a `migrate` function run once inside a transaction, recorded in the `migrations` table.
 * Migrations only run forward. Mirrors a Laravel Rust migration file (`pub async fn migrate(tx)`).
 */
export interface Migration {
  /** The file name without extension, e.g. `2026_11_17_000000_create_chirper_tables`. */
  name: string;
  migrate(tx: Transaction): Promise<void>;
}

export type Migrations = readonly Migration[];

/** Build a {@link Migrations} list from `{ name: moduleWithMigrate }` (e.g. `import * as create from "./…ts"`). */
export function defineMigrations(modules: Record<string, { migrate: Migration["migrate"] }>): Migrations {
  return Object.entries(modules).map(([name, { migrate }]) => ({ name, migrate }));
}

export interface MigrateOptions {
  /** Called with each migration's name before it runs. */
  starting?: (name: string) => void;
  database?: Database;
}

/**
 * Run the migrations that haven't run yet, in name order, as one batch. Creates the `migrations`
 * table (`id`, `migration`, `batch`) on first use. Returns how many ran.
 */
export async function runMigrations(migrations: Migrations, options: MigrateOptions = {}): Promise<number> {
  const database = options.database ?? db;
  const names = new Set<string>();
  for (const { name } of migrations) {
    if (names.has(name)) throw new Error(`migrations are registered more than once: \`${name}\``);
    names.add(name);
  }

  if (!(await database.schema().hasTable("migrations"))) {
    await database.schema().create("migrations", (table) => {
      table.increments("id");
      table.string("migration");
      table.integer("batch");
    });
  }

  const ran = await database.query("SELECT migration, batch FROM migrations ORDER BY batch, migration");
  const done = new Set(ran.map((row) => String(row.migration)));
  const batch = ran.reduce((max, row) => Math.max(max, Number(row.batch)), 0) + 1;
  const pending = [...migrations].filter((m) => !done.has(m.name)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const migration of pending) {
    options.starting?.(migration.name);
    try {
      await database.transaction(async (tx) => {
        await migration.migrate(tx);
        await tx.execute("INSERT INTO migrations (migration, batch) VALUES (?, ?)", [migration.name, batch]);
      });
    } catch (error) {
      throw new Error(`migration \`${migration.name}\` failed: ${error instanceof Error ? error.message : error}`, { cause: error });
    }
  }
  return pending.length;
}
