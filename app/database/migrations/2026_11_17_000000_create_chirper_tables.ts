import type { Transaction } from "@laravel-ts/framework/db";

// Mirrors laravel-rust/database/migrations/2026_11_17_000000_create_chirper_tables.rs
export async function migrate(tx: Transaction): Promise<void> {
  await tx.schema().create("authors", (table) => {
    table.id();
    table.string("username");
    table.timestamps();
  });

  await tx.schema().create("chirps", (table) => {
    table.id();
    table.string("text");
    table.foreignId("author_id").constrained();
    table.timestamps();
  });
}
