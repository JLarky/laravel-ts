import type { ConnectionConfig } from "./driver.ts";

export const DEFAULT_MAX_CONNECTIONS = 20;
const DEFAULT_URL = "mysql://root@127.0.0.1:3306/chirper_ts";

type Env = Record<string, string | undefined>;

function processEnv(): Env {
  return (globalThis as { process?: { env?: Env } }).process?.env ?? {};
}

/**
 * Connection settings from `DATABASE_URL` (`mysql://user:pass@host:3306/db`) or, when that's unset,
 * Laravel's `DB_HOST` / `DB_PORT` / `DB_DATABASE` / `DB_USERNAME` / `DB_PASSWORD`. `DB_MAX_CONNECTIONS`
 * sizes the pool (default 20) and wins over anything in the URL.
 */
export function configFromEnv(env: Env = processEnv()): ConnectionConfig {
  const max = env.DB_MAX_CONNECTIONS;
  const maxConnections = max === undefined || max === "" ? DEFAULT_MAX_CONNECTIONS : Number(max);
  if (!Number.isInteger(maxConnections) || maxConnections < 1) {
    throw new Error("database `max_connections` must be greater than zero");
  }

  let base: Omit<ConnectionConfig, "maxConnections">;
  const dsn = env.DATABASE_URL;
  if (dsn) {
    base = parseUrl(dsn);
  } else if (env.DB_HOST || env.DB_DATABASE || env.DB_USERNAME || env.DB_PORT || env.DB_PASSWORD) {
    const fallback = parseUrl(DEFAULT_URL);
    base = {
      host: env.DB_HOST ?? fallback.host,
      port: env.DB_PORT ? Number(env.DB_PORT) : fallback.port,
      user: env.DB_USERNAME ?? fallback.user,
      password: env.DB_PASSWORD ?? fallback.password,
      database: env.DB_DATABASE ?? fallback.database,
    };
  } else {
    base = parseUrl(DEFAULT_URL);
  }
  const allowPublicKeyRetrieval = env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL === "true";
  return { ...base, maxConnections, ...(allowPublicKeyRetrieval ? { allowPublicKeyRetrieval } : {}) };
}

export function parseUrl(dsn: string): Omit<ConnectionConfig, "maxConnections"> {
  const url = new URL(dsn);
  if (url.protocol !== "mysql:" && url.protocol !== "mariadb:") {
    throw new Error(`unsupported database URL scheme \`${url.protocol.replace(":", "")}\`; laravel-ts supports mysql`);
  }
  return {
    host: decodeURIComponent(url.hostname) || "127.0.0.1",
    port: url.port ? Number(url.port) : 3306,
    user: decodeURIComponent(url.username) || "root",
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.replace(/^\//, "")),
    dialect: url.protocol === "mariadb:" ? "mariadb" : "mysql",
  };
}
