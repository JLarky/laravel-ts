/**
 * `laravel-rust-notifications-0.1.4/src/mail/transport.rs`.
 * `deliver` reads storage and local files, then `send`. Failover calls `send` so it does not read them again.
 */

import { MAIL_TARGET, emitEvent } from "../foundation/telemetry.ts";
import type { Email, SentMessage } from "./email.ts";
import { ATTACHMENT_LIMIT, remainingBox } from "./attachment.ts";

export interface Transport {
  send(email: Email): Promise<SentMessage>;
}

export class Mailer {
  readonly name: string;
  readonly driver: string;
  readonly transport: Transport;

  constructor(name: string, driver: string, transport: Transport) {
    this.name = name;
    this.driver = driver;
    this.transport = transport;
  }

  /** Read local and storage attachments, then send (`transport.rs` `deliver`). */
  async deliver(email: Email): Promise<SentMessage> {
    const remaining = remainingBox(ATTACHMENT_LIMIT);
    for (const attachment of email.attachments) await attachment.load(remaining);
    const sent = await this.transport.send(email);
    emitEvent("debug", MAIL_TARGET, [
      ["mailer", this.name],
      ["id", email.id],
      ["provider_id", sent.id() ?? ""],
    ], "Mail sent");
    return sent;
  }

  /** Send an email whose attachments are already loaded (`transport.rs` `send`). */
  send(email: Email): Promise<SentMessage> {
    return this.transport.send(email);
  }
}

/** Writes the text body at info and the HTML body at debug (`transport.rs` `LogTransport`). */
export class LogTransport implements Transport {
  async send(email: Email): Promise<SentMessage> {
    const { SentMessage } = await import("./email.ts");
    const recipients = (addresses: { toString(): string }[]) => addresses.map((address) => address.toString()).join(", ");
    emitEvent("info", MAIL_TARGET, [
      ["id", email.id],
      ["from", email.from.toString()],
      ["to", recipients(email.to)],
      ["cc", recipients(email.cc)],
      ["bcc", recipients(email.bcc)],
      ["subject", email.subject],
      ["attachments", email.attachments.length],
      ["text", email.text],
    ], "Mail logged");
    if (email.html !== undefined) {
      emitEvent("debug", MAIL_TARGET, [
        ["id", email.id],
        ["html", email.html],
      ], "Mail logged HTML");
    }
    return new SentMessage();
  }
}

/** Tries each mailer and returns the first success, or the last error (`transport.rs` `FailoverTransport`). */
export class FailoverTransport implements Transport {
  readonly name: string;
  readonly mailers: Mailer[];

  constructor(name: string, mailers: Mailer[]) {
    this.name = name;
    this.mailers = mailers;
  }

  async send(email: Email): Promise<SentMessage> {
    let failure: unknown;
    for (const mailer of this.mailers) {
      try {
        return await mailer.send(email);
      } catch (error) {
        emitEvent("warn", MAIL_TARGET, [
          ["failover", this.name],
          ["mailer", mailer.name],
          ["error", error instanceof Error ? error.message : String(error)],
        ], "Mailer failed, trying the next one");
        failure = error;
      }
    }
    throw failure instanceof Error ? failure : new Error("a failover mailer has no mailers");
  }
}

/**
 * A custom transport, created on the mailer's first send. A factory that throws runs again next time
 * (`transport.rs` `LazyTransport`).
 */
export class LazyTransport implements Transport {
  #ready?: Transport;

  readonly factory: () => Promise<Transport>;

  constructor(factory: () => Promise<Transport>) {
    this.factory = factory;
  }

  async send(email: Email): Promise<SentMessage> {
    if (!this.#ready) {
      try {
        this.#ready = await this.factory();
      } catch (error) {
        this.#ready = undefined;
        throw error;
      }
    }
    return this.#ready.send(email);
  }
}
