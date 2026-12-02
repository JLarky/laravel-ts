import { defineMigrations } from "@laravel-ts/framework/db";
import * as create_chirper_tables from "./2026_11_17_000000_create_chirper_tables.ts";
import * as seed_chirper_data from "./2026_11_17_000001_seed_chirper_data.ts";

// Mirrors `laravel::db::migrations!("database/migrations")`: every migration file, keyed by file name.
export const migrations = defineMigrations({
  "2026_11_17_000000_create_chirper_tables": create_chirper_tables,
  "2026_11_17_000001_seed_chirper_data": seed_chirper_data,
});
