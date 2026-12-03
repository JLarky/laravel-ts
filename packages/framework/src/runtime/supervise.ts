import process from "node:process";

/**
 * Opt-in Bun multi-process server. `WEB_CONCURRENCY` defaults to 1, which does not spawn and does
 * not pass `reusePort`, so a normal `serve` is the single process it was before.
 *
 * Above 1, and only on Bun on Linux, the supervisor (`Bun.spawn`) runs that many children on one
 * address with `Bun.serve({ reusePort: true })`. Linux `SO_REUSEPORT` load-balances accepts.
 * Each child gets an equal share of `DB_MAX_CONNECTIONS` (at least one), so the processes together
 * stay at the configured pool unless there are more processes than connections.
 */

const CHILD = "LTS_WEB_CHILD";

export function isWebChild(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[CHILD] === "1";
}

/** `WEB_CONCURRENCY`; empty or unset is 1. Anything else must be an integer ≥ 1. */
export function webConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.WEB_CONCURRENCY;
  if (raw === undefined || raw === "") return 1;
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new Error("WEB_CONCURRENCY must be an integer >= 1");
  }
  return Number(raw);
}

/**
 * Split `max` pool connections across `processes`. The shares sum to `max`, and the first
 * `max % processes` children take the extra one. When there are more processes than connections,
 * each child still gets one, so the total is the process count.
 */
export function connectionQuotas(max: number, processes: number): number[] {
  if (processes <= 1) return [max];
  if (processes >= max) return Array.from({ length: processes }, () => 1);
  const base = Math.floor(max / processes);
  const extra = max % processes;
  return Array.from({ length: processes }, (_, index) => base + (index < extra ? 1 : 0));
}

/** A child sets this; the single-process server omits `reusePort` entirely. */
export function reusePortEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isWebChild(env);
}

interface WebChild {
  readonly exited: Promise<number>;
  kill(signal?: NodeJS.Signals | number): void;
}

interface BunSpawn {
  spawn(options: {
    cmd: string[];
    env: Record<string, string>;
    stdout: "inherit";
    stderr: "inherit";
    stdin: "ignore";
  }): WebChild;
}

function bunSpawn(): BunSpawn["spawn"] | undefined {
  return (globalThis as { Bun?: { spawn?: BunSpawn["spawn"] } }).Bun?.spawn;
}

function childEnvironment(quota: number): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env[CHILD] = "1";
  // The child serves. It must not start another supervisor.
  env.WEB_CONCURRENCY = "1";
  env.DB_MAX_CONNECTIONS = String(quota);
  return env;
}

/**
 * Spawn `concurrency` servers and wait until the supervisor is signalled to stop. Returns false
 * when this process should serve itself (not Bun, already a child, or `WEB_CONCURRENCY` 1).
 */
export async function superviseIfRequested(maxConnections: number): Promise<boolean> {
  if (bunSpawn() === undefined) return false;
  if (isWebChild()) return false;
  const concurrency = webConcurrency();
  if (concurrency === 1) return false;
  if (process.platform !== "linux") {
    throw new Error("WEB_CONCURRENCY greater than 1 needs Linux SO_REUSEPORT (Bun.serve reusePort)");
  }
  await supervise(concurrency, maxConnections);
  return true;
}

async function supervise(concurrency: number, maxConnections: number): Promise<void> {
  const spawn = bunSpawn();
  if (spawn === undefined) throw new Error("WEB_CONCURRENCY greater than 1 needs Bun");
  const quotas = connectionQuotas(maxConnections, concurrency);
  const cmd = [process.execPath, ...process.argv.slice(1)];
  const children: Array<WebChild | undefined> = [];
  let stopping = false;
  let rapidFailures = 0;
  let failureWindow = Date.now();

  function start(index: number): void {
    if (stopping) return;
    const child = spawn!({
      cmd,
      env: childEnvironment(quotas[index] ?? 1),
      stdout: "inherit",
      stderr: "inherit",
      stdin: "ignore",
    });
    children[index] = child;
    void child.exited.then((code) => {
      if (stopping || children[index] !== child) return;
      const now = Date.now();
      if (now - failureWindow > 10_000) {
        rapidFailures = 0;
        failureWindow = now;
      }
      rapidFailures += 1;
      if (rapidFailures > concurrency * 3) {
        console.error("web processes are crash-looping; shutting down");
        shutdown();
        return;
      }
      console.error(`web process ${index} exited (${code}); restarting`);
      const timer = setTimeout(() => start(index), 200);
      if (typeof timer === "object" && timer !== null && "unref" in timer) timer.unref();
    });
  }

  function shutdown(): void {
    if (stopping) return;
    stopping = true;
    for (const child of children) child?.kill("SIGTERM");
    const kill = setTimeout(() => {
      for (const child of children) child?.kill("SIGKILL");
    }, 2_000);
    if (typeof kill === "object" && kill !== null && "unref" in kill) kill.unref();
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGHUP", () => {
    for (const child of children) child?.kill("SIGHUP");
  });

  for (let index = 0; index < concurrency; index += 1) start(index);
  console.error(
    `supervising ${concurrency} web processes, ${quotas.join("+")} database connections`,
  );

  // A pending promise does not keep the process alive. The interval does, until shutdown.
  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (!stopping) return;
      clearInterval(timer);
      void Promise.all(children.map((child) => child?.exited ?? Promise.resolve(0))).then(() => resolve());
    }, 100);
  });
}
