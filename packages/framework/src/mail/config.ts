/**
 * `laravel-rust-core-0.1.4/src/config/mail.rs`.
 * Reading this does not contact a provider. A missing Resend key fails on send, not at startup.
 */

import type { QueueConfig } from "../queue/config.ts";

export interface MailFrom {
  email: string;
  name?: string;
}

export interface ResendConfig {
  readonly driver: "resend";
  key: string;
  endpoint: string;
  timeoutMs: number;
}

export interface SesCredentials {
  key: string;
  secret: string;
  token?: string;
}

export interface SesConfig {
  readonly driver: "ses";
  region?: string;
  endpoint?: string;
  credentials?: SesCredentials;
  configurationSet?: string;
}

export interface LogConfig {
  readonly driver: "log";
}

export interface FailoverConfig {
  readonly driver: "failover";
  mailers: string[];
}

export interface CustomMailerConfig {
  readonly driver: "custom";
  /** Matched case-insensitively (`MailerConfig::driver`). */
  name: string;
  settings?: unknown;
}

export type MailerConfig = ResendConfig | SesConfig | LogConfig | FailoverConfig | CustomMailerConfig;

export interface MailConfig {
  default: string;
  from: MailFrom;
  queueConnection?: string;
  queue?: string;
  logo?: string;
  mailers: Record<string, MailerConfig>;
}

export interface MailEnv {
  MAIL_MAILER?: string;
  MAIL_FROM_ADDRESS?: string;
  MAIL_FROM_NAME?: string;
  MAIL_QUEUE_CONNECTION?: string;
  MAIL_QUEUE?: string;
  MAIL_LOGO_URL?: string;
  APP_NAME?: string;
  RESEND_API_KEY?: string;
  AWS_DEFAULT_REGION?: string;
  AWS_ENDPOINT_URL_SESV2?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  AWS_SESSION_TOKEN?: string;
  SES_CONFIGURATION_SET?: string;
}

/** `Mail::default` then `from_env` (`config/mail.rs:61-103`). */
export function mailFromEnv(env: MailEnv = {}): MailConfig {
  const name = env.MAIL_FROM_NAME ?? env.APP_NAME ?? "Laravel";
  const credentials = env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY
    ? { key: env.AWS_ACCESS_KEY_ID, secret: env.AWS_SECRET_ACCESS_KEY, token: env.AWS_SESSION_TOKEN }
    : undefined;
  return {
    default: env.MAIL_MAILER ?? "log",
    from: { email: env.MAIL_FROM_ADDRESS ?? "hello@example.com", name },
    queueConnection: env.MAIL_QUEUE_CONNECTION,
    queue: env.MAIL_QUEUE,
    logo: env.MAIL_LOGO_URL,
    mailers: {
      resend: resend(env.RESEND_API_KEY ?? ""),
      ses: {
        driver: "ses",
        region: env.AWS_DEFAULT_REGION,
        endpoint: env.AWS_ENDPOINT_URL_SESV2,
        credentials,
        configurationSet: env.SES_CONFIGURATION_SET,
      },
      log: { driver: "log" },
      failover: { driver: "failover", mailers: ["resend", "ses"] },
    },
  };
}

export function resend(key: string, endpoint = "https://api.resend.com", timeoutMs = 10_000): ResendConfig {
  return { driver: "resend", key, endpoint, timeoutMs };
}

export function ses(partial: Omit<SesConfig, "driver"> = {}): SesConfig {
  return { driver: "ses", ...partial };
}

export function failover(mailers: readonly string[]): FailoverConfig {
  return { driver: "failover", mailers: [...mailers] };
}

export function customMailer(name: string, settings?: unknown): CustomMailerConfig {
  return { driver: "custom", name, settings };
}

export function mailerDriver(config: MailerConfig): string {
  return config.driver === "custom" ? config.name : config.driver;
}

/** `Drivers::register` (`drivers.rs:98`). */
export function validateMailers(mail: MailConfig, drivers: ReadonlySet<string>, queue?: QueueConfig): void {
  if (mail.mailers[mail.default] === undefined) {
    throw new Error(`default mailer \`${mail.default}\` isn't defined`);
  }
  for (const [name, mailer] of Object.entries(mail.mailers)) {
    if (mailer.driver === "custom" && !drivers.has(mailer.name.toLowerCase())) {
      throw new Error(`mailer \`${name}\` uses driver \`${mailer.name}\`, which isn't registered`);
    }
  }
  checkFailovers(mail.mailers);
  if (mail.queueConnection !== undefined && queue !== undefined && queue.connections[mail.queueConnection] === undefined) {
    throw new Error(`mail queue connection \`${mail.queueConnection}\` isn't configured`);
  }
}

function checkFailovers(mailers: Record<string, MailerConfig>): void {
  const visit = (name: string, path: string[]): void => {
    const mailer = mailers[name];
    if (mailer === undefined || mailer.driver !== "failover") return;
    if (path.includes(name)) throw new Error(`mailer \`${name}\` fails over to itself`);
    if (mailer.mailers.length === 0) throw new Error(`failover mailer \`${name}\` has no mailers`);
    path.push(name);
    for (const member of mailer.mailers) {
      if (mailers[member] === undefined) {
        throw new Error(`failover mailer \`${name}\` uses mailer \`${member}\`, which isn't defined`);
      }
      visit(member, path);
    }
    path.pop();
  };
  for (const name of Object.keys(mailers)) visit(name, []);
}
