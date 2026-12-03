/**
 * Micro-benchmark: feed page (COUNT + 50 rows + authors IN) through the framework DB path.
 * Compare lease on (parking + driver checkout) vs off (direct pool executor, pre-parity style).
 *
 *   DATABASE_URL=mysql://root@127.0.0.1:33095/chirper_ts_test
 *   DB_MAX_CONNECTIONS=20 BENCH_LEASE=1|0 BENCH_CONCURRENCY=32 BENCH_SECONDS=8
 *   taskset -c 0 bun|node run bench/lease-feed.ts
 */
import { performance } from "node:perf_hooks";
import { db, runMigrations, runWithRequestContext, type RequestContext } from "../src/db/index.ts";
import type { ConnectionLease } from "../src/db/pools.ts";
import type { RoutingState } from "../src/db/routing.ts";
import { Chirp } from "../../../app/models/index.ts";
import { migrations } from "../../../app/database/migrations/index.ts";

const leaseOn = process.env.BENCH_LEASE !== "0";
const concurrency = Number(process.env.BENCH_CONCURRENCY ?? 32);
const seconds = Number(process.env.BENCH_SECONDS ?? 8);
const warmup = Number(process.env.BENCH_WARMUP_SECONDS ?? 2);

process.env.DATABASE_URL ??= "mysql://root@127.0.0.1:33095/chirper_ts_test";
process.env.DB_MAX_CONNECTIONS ??= "20";

const request: RequestContext = { origin: "http://127.0.0.1", path: "/api/v1/chirps", query: "" };

function installDirectPoolBypass(): void {
  const database = db as unknown as {
    lease(read: boolean, state: RoutingState | undefined): Promise<ConnectionLease>;
    driver(): Promise<{ query: ConnectionLease["connection"]["query"]; execute: ConnectionLease["connection"]["execute"] }>;
  };
  let pool: ConnectionLease["connection"] | undefined;
  database.lease = async () => {
    pool ??= await database.driver();
    return {
      connection: pool,
      finish() {},
    };
  };
}

async function oneFeed(): Promise<void> {
  await runWithRequestContext(request, () =>
    Chirp.query().with(Chirp.author).orderBy("id", "desc").paginate(50),
  );
}

async function runPhase(durationSec: number): Promise<{ iterations: number; statements: number }> {
  let iterations = 0;
  let running = true;
  const stopAt = performance.now() + durationSec * 1000;
  const workers = Array.from({ length: concurrency }, async () => {
    while (running && performance.now() < stopAt) {
      await oneFeed();
      iterations += 1;
    }
  });
  await Promise.all(workers);
  running = false;
  return { iterations, statements: iterations * 3 };
}

async function main(): Promise<void> {
  const runtime = "Bun" in globalThis ? "bun" : "node";
  if (!leaseOn) installDirectPoolBypass();

  await runMigrations(migrations);
  await oneFeed();

  await runPhase(warmup);
  const { iterations, statements } = await runPhase(seconds);
  const stmtPerSec = statements / seconds;

  const payload = {
    runtime,
    driver: process.env.DB_DRIVER ?? (runtime === "bun" ? "bun" : "mysql2"),
    lease: leaseOn ? "on" : "off",
    concurrency,
    seconds,
    iterations,
    statements,
    statementsPerSec: Math.round(stmtPerSec),
  };
  console.log(JSON.stringify(payload));
}

await main();
await db.close();