import { readFileSync } from "node:fs";
import process from "node:process";
import { parseEnv } from "node:util";
import { onWorkers } from "../runtime/host.ts";
import { hashingFromEnv } from "../hash/index.ts";
import { featuresFromEnv, type FeatureConfig } from "../feature/config.ts";
import { mailFromEnv, type MailConfig, type MailEnv } from "../mail/config.ts";
import { queueFromEnv, type QueueConfig } from "../queue/config.ts";
import { sessionFromEnv, type SessionConfig } from "../session/config.ts";
import type { FilesystemsConfig } from "../storage/config.ts";
import { smsFromEnv, type SmsConfig } from "../sms/config.ts";
import { slackFromEnv, type SlackConfig } from "../slack/config.ts";

export type DatabaseEnv = Readonly<Record<string, string>>;

export interface AppConfig {
  readonly env: string;
  readonly debug: boolean;
  readonly key: string | undefined;
  /** `APP_NAME`. The session cookie is `{slug(name)}_session`. */
  readonly name?: string;
  /** `APP_CIPHER`. A missing or unknown cipher stays `aes-256-cbc`. */
  readonly cipher?: string;
  readonly previousKeys?: readonly string[];
  readonly session?: Partial<SessionConfig>;
  readonly url: string;
  readonly database: DatabaseEnv;
  readonly host: string;
  readonly port: number;
  /** Application base path for relative `body_file` / `attach` paths (`config.app.base_path`). */
  readonly basePath?: string;
  /**
   * Bcrypt cost (`config/hashing.rs`). Missing means 12. `envError` is set when `BCRYPT_ROUNDS`
   * is present but not a cost bcrypt accepts; the application then refuses to start.
   */
  readonly hashing?: { readonly rounds: number; readonly envError?: string };
  /** `config.filesystems` (`config/filesystems.rs`). */
  readonly filesystems?: FilesystemsConfig;
  /** `config.app.signed_url_ignore` — extra query params ignored when checking signatures. */
  readonly signedUrlIgnore?: readonly string[];
  /** `FEATURE_STORE` / `DB_FEATURE_*` (`config/features.rs`). */
  readonly features?: FeatureConfig;
  /** `config/sms.rs`. */
  readonly sms?: SmsConfig;
  /** `config/slack.rs`. */
  readonly slack?: SlackConfig;
  /** `config.mail` (`config/mail.rs`). Missing means the env defaults, whose mailer is `log`. */
  mail?: MailConfig;
  /** `config.queue` (`config/queue.rs`). Mail and SMS check their queue connections against it at startup. */
  queue?: QueueConfig;
}

/** Hyperdrive's binding: the fields Cloudflare's mysql2 example passes to `createConnection`. */
interface HyperdriveBinding {
  connectionString?: string;
  host?: string;
  port?: number | string;
  user?: string;
  password?: string;
  database?: string;
}

/**
 * `bindings` is the Worker's `env` argument. On Node, Bun, and Deno, omit it and the
 * process reads `.env` under `process.env`, as before.
 */
export function loadConfig(bindings?: object): AppConfig {
  if (bindings === undefined) {
    if (onWorkers()) throw new Error("Workers config is read from env bindings, not .env or process.env");
    return configFrom(envFromFileAndProcess());
  }
  return configFrom(envFromBindings(bindings));
}

/** String vars from a Worker `env`, with `HYPERDRIVE` mapped onto `DB_*` (or `DATABASE_URL`). */
export function envFromBindings(bindings: object): Record<string, string | undefined> {
  const source = bindings as Record<string, unknown>;
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string") env[key] = value;
  }
  const hyperdrive = source.HYPERDRIVE;
  if (hyperdrive && typeof hyperdrive === "object") {
    const binding = hyperdrive as HyperdriveBinding;
    // The structured fields are what the Worker connects with. A string `DATABASE_URL` from
    // `vars` would point at the origin and skip Hyperdrive's local proxy.
    if (binding.host) {
      delete env.DATABASE_URL;
      env.DB_HOST = binding.host;
      if (binding.port !== undefined && String(binding.port) !== "") env.DB_PORT = String(binding.port);
      if (binding.user !== undefined) env.DB_USERNAME = binding.user;
      if (binding.password !== undefined) env.DB_PASSWORD = binding.password;
      if (binding.database !== undefined) env.DB_DATABASE = binding.database;
    } else if (binding.connectionString) {
      env.DATABASE_URL = binding.connectionString;
    }
  }
  if (!env.DATABASE_URL && !env.DB_HOST && !env.DB_DATABASE && !env.DB_USERNAME) {
    throw new Error("Worker env needs a HYPERDRIVE binding or DATABASE_URL");
  }
  return env;
}

function envFromFileAndProcess(): Record<string, string | undefined> {
  let file: NodeJS.Dict<string>;
  try {
    file = parseEnv(readFileSync(".env", "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    file = {};
  }
  return { ...file, ...process.env };
}

function configFrom(env: Record<string, string | undefined>): AppConfig {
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
  const name = env.APP_NAME;
  return {
    env: env.APP_ENV ?? "production",
    debug: debug === "true",
    key: env.APP_KEY,
    name,
    cipher: env.APP_CIPHER,
    previousKeys: (env.APP_PREVIOUS_KEYS ?? "").split(",").map((key) => key.trim()).filter((key) => key !== ""),
    session: sessionFromEnv(env, name ?? "Laravel"),
    features: featuresFromEnv(env),
    sms: smsFromEnv(env),
    slack: slackFromEnv(env),
    url: env.APP_URL ?? "http://localhost",
    hashing: hashingFromEnv(env.BCRYPT_ROUNDS),
    database,
    host: env.HOST || "0.0.0.0",
    port: Number(port),
    basePath: env.APP_BASE_PATH,
    mail: mailFromEnv(env as MailEnv),
    queue: queueFromEnv(env),
  };
}
