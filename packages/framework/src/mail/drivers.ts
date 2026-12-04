/**
 * `laravel-rust-notifications-0.1.4/src/mail/drivers.rs`.
 * A factory runs on the mailer's first send. The same name replaces a built-in, case-insensitively.
 */

import type { Services } from "../foundation/container.ts";
import type { MailerConfig } from "./config.ts";
import { fail } from "./error.ts";
import type { Transport } from "./transport.ts";

export type MailFactory = (services: Services, definition: MailerDefinition) => Promise<Transport> | Transport;

/** The mailer a factory builds a transport for (`drivers.rs` `MailerDefinition`). */
export class MailerDefinition {
  readonly name: string;
  readonly config: MailerConfig;

  constructor(name: string, config: MailerConfig) {
    this.name = name;
    this.config = config;
  }

  /** Settings stored on a custom mailer. */
  settings<T>(): T {
    if (this.config.driver !== "custom" || this.config.settings === undefined) {
      throw fail(`mailer \`${this.name}\` has no settings`);
    }
    return this.config.settings as T;
  }
}

export class MailDrivers {
  readonly #factories = new Map<string, MailFactory>();

  /** Register `factory` under a case-insensitive driver name (`drivers.rs` `extend`). */
  extend(name: string, factory: MailFactory): this {
    this.#factories.set(name.toLowerCase(), factory);
    return this;
  }

  names(): ReadonlySet<string> {
    const names = new Set(["resend", "ses", "log", "failover"]);
    for (const name of this.#factories.keys()) names.add(name);
    return names;
  }

  factory(name: string): MailFactory | undefined {
    return this.#factories.get(name.toLowerCase());
  }
}
