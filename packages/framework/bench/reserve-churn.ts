/**
 * Isolates Bun.SQL reserve()/release() churn vs tagged-template queries on one connection.
 */
import { performance } from "node:perf_hooks";

process.env.DATABASE_URL ??= "mysql://root@127.0.0.1:33095/chirper_ts_test";

const { SQL } = (globalThis as { Bun: { SQL: new (o: object) => BunSql } }).Bun;
const COUNT = "SELECT COUNT(*) AS aggregate FROM `chirps`";
const PAGE =
  "SELECT * FROM `chirps` ORDER BY `id` DESC LIMIT 50 OFFSET 0";
const AUTHORS =
  "SELECT * FROM `authors` WHERE `id` IN (?,?,?,?,?,?,?,?,?,?)";

interface BunSql {
  reserve(): Promise<ReservedSql>;
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]>;
  close(): Promise<void>;
}
interface ReservedSql {
  release(): void;
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]>;
}

function prep(sql: BunSql, text: string, params: unknown[]) {
  const segments = text.split("?");
  const strings = segments.slice() as unknown as TemplateStringsArray;
  Object.defineProperty(strings, "raw", { value: segments.slice() });
  return sql(strings, ...params);
}

const sql = new SQL({
  adapter: "mysql",
  url: process.env.DATABASE_URL,
  max: 20,
});

const authorIds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

async function threePooled(): Promise<void> {
  await prep(sql, COUNT, []);
  await prep(sql, PAGE, []);
  await prep(sql, AUTHORS, authorIds);
}

async function threeReserved(): Promise<void> {
  const conn = await sql.reserve();
  try {
    await prep(conn, COUNT, []);
    await prep(conn, PAGE, []);
    await prep(conn, AUTHORS, authorIds);
  } finally {
    conn.release();
  }
}

async function threeReservedParked(): Promise<void> {
  let conn = await sql.reserve();
  await prep(conn, COUNT, []);
  // park: hold connection (no release between statements)
  await prep(conn, PAGE, []);
  await prep(conn, AUTHORS, authorIds);
  conn.release();
}

async function bench(name: string, fn: () => Promise<void>, seconds: number, concurrency: number): Promise<number> {
  const stopAt = performance.now() + seconds * 1000;
  let n = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (performance.now() < stopAt) {
        await fn();
        n++;
      }
    }),
  );
  const stmts = n * 3;
  const spd = stmts / seconds;
  console.log(JSON.stringify({ mode: name, concurrency, statementsPerSec: Math.round(spd) }));
  return spd;
}

const concurrency = Number(process.env.BENCH_CONCURRENCY ?? 32);
const seconds = Number(process.env.BENCH_SECONDS ?? 4);

await bench("pooled", threePooled, seconds, concurrency);
await bench("reserve-per-feed", threeReserved, seconds, concurrency);
await bench("reserve-parked", threeReservedParked, seconds, concurrency);
await sql.close();