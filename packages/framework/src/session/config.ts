/**
 * `laravel-rust-core-0.1.4/src/config/session.rs`. The `cookie` driver is the default. Redis is
 * not a driver this port registers.
 */

import { slug } from "../cache/config.ts";

/** The bits of application config the session reads. Kept off `AppConfig`'s module so the two don't cycle. */
export interface SessionApp {
  readonly name?: string;
  readonly url: string;
  readonly session?: Partial<SessionConfig>;
}

export type SessionDriver = "file" | "database" | "cookie" | "memory" | "redis" | "array" | string;

export type SameSite = "lax" | "strict" | "none";

export interface Lottery {
  readonly wins: number;
  readonly outOf: number;
}

export interface SessionConfig {
  readonly driver: SessionDriver;
  /** Idle lifetime in seconds. `SESSION_LIFETIME` is minutes (`session.rs:22`). */
  readonly lifetime: number;
  readonly expireOnClose: boolean;
  readonly encrypt: boolean;
  /** Directory for the `file` driver, relative paths resolved from the process cwd. */
  readonly files: string;
  readonly connection: string | undefined;
  readonly table: string;
  readonly lottery: Lottery;
  readonly cookie: string;
  readonly path: string;
  readonly domain: string | undefined;
  /** `undefined` follows `APP_URL`: secure when the URL is `https`. */
  readonly secure: boolean | undefined;
  readonly httpOnly: boolean;
  readonly sameSite: SameSite;
}

export interface SessionEnv {
  readonly [name: string]: string | undefined;
}

/** `session.rs:75` and `config/app.rs:160`: `{slug(APP_NAME)}_session`. */
export function cookieName(appName: string): string {
  return `${slug(appName)}_session`;
}

function flag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return value === "true" || value === "1";
}

function sameSite(value: string | undefined): SameSite {
  switch (value?.toLowerCase()) {
    case "strict":
      return "strict";
    case "none":
      return "none";
    default:
      return "lax";
  }
}

/** `Driver::from_str` (`session.rs:119`). Empty is rejected by the caller. */
export function parseDriver(value: string | undefined): SessionDriver {
  const name = (value ?? "cookie").toLowerCase();
  return name === "" ? "cookie" : name;
}

export function sessionFromEnv(env: SessionEnv = {}, appName = "Laravel"): SessionConfig {
  const lifetimeMinutes = Number(env.SESSION_LIFETIME ?? "120");
  const lifetime = Number.isFinite(lifetimeMinutes) && lifetimeMinutes >= 0 ? lifetimeMinutes * 60 : 120 * 60;
  const secure = env.SESSION_SECURE_COOKIE;
  return {
    driver: parseDriver(env.SESSION_DRIVER),
    lifetime,
    expireOnClose: flag(env.SESSION_EXPIRE_ON_CLOSE, false),
    encrypt: flag(env.SESSION_ENCRYPT, false),
    files: env.SESSION_FILES ?? "storage/framework/sessions",
    connection: env.SESSION_CONNECTION || undefined,
    table: env.SESSION_TABLE || "sessions",
    lottery: { wins: 2, outOf: 100 },
    cookie: env.SESSION_COOKIE || cookieName(appName),
    path: env.SESSION_PATH || "/",
    domain: env.SESSION_DOMAIN || undefined,
    secure: secure === undefined || secure === "" ? undefined : flag(secure, false),
    httpOnly: flag(env.SESSION_HTTP_ONLY, true),
    sameSite: sameSite(env.SESSION_SAME_SITE),
  };
}

/** The session section on `config`, or the defaults when a hand-built config omits it. */
export function sessionOf(config: SessionApp): SessionConfig {
  const base = sessionFromEnv({}, config.name ?? "Laravel");
  if (config.session === undefined) return base;
  return { ...base, ...config.session };
}

/** Whether a cookie is `Secure`, unless the cookie sets it (`cookie/mod.rs:14`). */
export function secureCookie(config: SessionApp): boolean {
  const session = sessionOf(config);
  return session.secure ?? config.url.startsWith("https://");
}
