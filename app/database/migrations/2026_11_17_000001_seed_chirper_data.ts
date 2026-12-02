import { db, type Transaction } from "@laravel-ts/framework/db";

// Mirrors laravel-rust/database/migrations/2026_11_17_000001_seed_chirper_data.rs
// (`db.table()` runs inside the migration's transaction, as `tx` does.)
export async function migrate(_tx: Transaction): Promise<void> {
  const timestamp = "2026-01-01 00:00:00";

  for (let id = 1; id <= 10; id++) {
    await db.table("authors").insert({
      id,
      username: `author${id}`,
      created_at: timestamp,
      updated_at: timestamp,
    });
  }

  for (let id = 1; id <= 200; id++) {
    await db.table("chirps").insert({
      id,
      text: `Chirp ${id}`,
      author_id: ((id - 1) % 10) + 1,
      created_at: timestamp,
      updated_at: timestamp,
    });
  }
}
