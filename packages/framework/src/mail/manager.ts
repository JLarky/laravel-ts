/**
 * One mail manager per application (`mail.rs` `MailManager`). Built at startup. `extend()` is
 * recorded before this runs, so a custom driver is visible to startup checks.
 */

import type { App } from "../foundation/context.ts";
import { Context } from "../foundation/context.ts";
import type { Services } from "../foundation/container.ts";
import { queueFromEnv } from "../queue/config.ts";
import { Address } from "./address.ts";
import { mailerDriver, mailFromEnv, validateMailers, type MailConfig, type MailerConfig } from "./config.ts";
import { MailDrivers, MailerDefinition, type MailFactory } from "./drivers.ts";
import { fail } from "./error.ts";
import { ResendTransport } from "./resend.ts";
import { SesTransport } from "./ses.ts";
import { FailoverTransport, LazyTransport, LogTransport, Mailer, type Transport } from "./transport.ts";

interface Recording {
  items: FakeItem[];
}

export interface FakeItem {
  mailable: import("./message.ts").Mailable;
  mailer: string;
  email: import("./email.ts").Email;
  delivery: { kind: "sent" } | { kind: "queued"; connection: string; queue: string; delayMs: number };
}

export class MailManager {
  readonly #mailers = new Map<string, Mailer>();
  readonly #fakes: Recording[] = [];

  readonly config: MailConfig;
  readonly services: Services;
  readonly #factories: MailDrivers;

  constructor(config: MailConfig, services: Services, factories: MailDrivers) {
    this.config = config;
    this.services = services;
    this.#factories = factories;
  }

  defaultName(): string {
    return this.config.default;
  }

  from(): Address {
    return new Address(this.config.from.email, this.config.from.name);
  }

  mailer(name?: string): Mailer {
    const wanted = name ?? this.config.default;
    const cached = this.#mailers.get(wanted);
    if (cached !== undefined) return cached;
    const config = this.config.mailers[wanted];
    if (config === undefined) throw fail(`mailer \`${wanted}\` isn't defined`);
    const built = this.#build(wanted, config);
    this.#mailers.set(wanted, built);
    return built;
  }

  pushFake(): Recording {
    const recording: Recording = { items: [] };
    this.#fakes.push(recording);
    return recording;
  }

  activeFake(): Recording | undefined {
    return this.#fakes.at(-1);
  }

  #build(name: string, config: MailerConfig): Mailer {
    const driver = mailerDriver(config);
    const custom = this.#factories.factory(driver);
    if (custom !== undefined && (config.driver === "custom" || this.#factories.factory(config.driver) !== undefined)) {
      const factory: MailFactory = custom;
      return new Mailer(name, driver, new LazyTransport(() => Promise.resolve(factory(this.services, new MailerDefinition(name, config)))));
    }
    return new Mailer(name, driver, this.#builtin(name, config));
  }

  #builtin(name: string, config: MailerConfig): Transport {
    switch (config.driver) {
      case "resend":
        return new ResendTransport(config);
      case "ses":
        return new SesTransport(config);
      case "log":
        return new LogTransport();
      case "failover":
        return new FailoverTransport(name, config.mailers.map((member) => this.mailer(member)));
      case "custom":
        return new LazyTransport(() => Promise.reject(fail(`mailer \`${name}\` uses driver \`${config.name}\`, which isn't registered`)));
    }
  }

  static of(context = Context.expect("laravel::mail")): MailManager {
    const found = context.services().built(MailManager);
    if (found === undefined) throw new Error("`laravel::mail` needs `MailManager` registered with the container");
    return found;
  }
}

/** Create the driver registry before service hooks, so `extend` runs first. */
export function prepareMail(services: Services): MailDrivers {
  const drivers = new MailDrivers();
  services.instance(MailDrivers, drivers);
  return drivers;
}

/**
 * Check mailers and build the manager. Throws the startup message (`drivers.rs` `register`):
 * a missing default, an unregistered driver, a failover cycle, or a missing queue connection.
 */
export function bootMail(app: App): MailManager {
  const drivers = app.services.built(MailDrivers) ?? prepareMail(app.services);
  const mail = app.config.mail ?? mailFromEnv();
  const queue = app.config.queue ?? queueFromEnv();
  try {
    validateMailers(mail, drivers.names(), queue);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const startup = new Error(message);
    startup.name = "MailStartupError";
    throw startup;
  }
  const manager = new MailManager(mail, app.services, drivers);
  app.services.instance(MailManager, manager);
  return manager;
}
