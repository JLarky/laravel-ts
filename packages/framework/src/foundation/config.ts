import { readFileSync } from "node:fs";
import process from "node:process";
import { parseEnv } from "node:util";

export type DatabaseEnv = Readonly<Record<string, string>>;

export interface AppConfig {
  readonly env: string;
  readonly debug: boolean;
  readonly key: string | undefined;
  readonly url: string;
  readonly database: DatabaseEnv;
  readonly host: string;
  readonly port: number;
}

export function loadConfig(): AppConfig {
  let file: NodeJS.Dict<string>;
  try {
    file = parseEnv(readFileSync(".env", "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    file = {};
  }
  const env = { ...file, ...process.env };
  const debug = env.APP_DEBUG ?? "false";
  if (debug !== "true" && debug !== "false") {
    throw new Error("APP_DEBUG must be true or false");
  }
  const port = env.PORT || "8000";
  if (!/^\d+$/.test(port) || Number(port) > 65535) {
    throw new Error("PORT must be an integer from 0 to 65535");
  }
  const database = Object.fromEntries(Object.entries(env).filter(
    (entry): entry is [string, string] => (entry[0].startsWith("DB_") || entry[0] === "DATABASE_URL") && entry[1] !== undefined,
  ));
  return {
    env: env.APP_ENV ?? "production",
    debug: debug === "true",
    key: env.APP_KEY,
    url: env.APP_URL ?? "http://localhost",
    database,
    host: env.HOST || "0.0.0.0",
    port: Number(port),
  };
}
