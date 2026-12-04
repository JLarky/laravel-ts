/**
 * `laravel-rust-notifications-0.1.4/src/mail/email.rs`.
 * A rendered email. Addresses are already checked. Transports send it as it is.
 * Queued delivery encrypts the JSON wire with the application key (`email.rs` `encrypt`).
 */

import { KeyError, Context } from "../foundation/context.ts";
import { Address } from "./address.ts";
import { Attachment, ATTACHMENT_LIMIT, remainingBox } from "./attachment.ts";
import { fail } from "./error.ts";
import { toMime } from "./mime.ts";

export interface EmailFields {
  id: string;
  from: Address;
  replyTo: Address[];
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  html?: string;
  text?: string;
  attachments: Attachment[];
  headers: [string, string][];
  tags: [string, string][];
  options: { name: string; value: unknown }[];
}

export class Email {
  readonly id: string;
  readonly from: Address;
  readonly replyTo: Address[];
  readonly to: Address[];
  readonly cc: Address[];
  readonly bcc: Address[];
  readonly subject: string;
  readonly html?: string;
  readonly text?: string;
  readonly attachments: Attachment[];
  readonly headers: [string, string][];
  readonly tags: [string, string][];
  readonly #options: Map<string, unknown>;

  constructor(fields: EmailFields) {
    this.id = fields.id;
    this.from = fields.from;
    this.replyTo = fields.replyTo;
    this.to = fields.to;
    this.cc = fields.cc;
    this.bcc = fields.bcc;
    this.subject = fields.subject;
    this.html = fields.html;
    this.text = fields.text;
    this.attachments = fields.attachments;
    this.headers = fields.headers;
    this.tags = fields.tags;
    this.#options = new Map(fields.options.map((option) => [option.name, option.value]));
  }

  option<T = unknown>(name: string): T | undefined {
    return this.#options.get(name) as T | undefined;
  }

  /** `email.rs` `has_to`. `bücher.de` matches `xn--bcher-kva.de`. */
  hasTo(email: string): boolean {
    return contains(this.to, email);
  }

  hasCc(email: string): boolean {
    return contains(this.cc, email);
  }

  hasBcc(email: string): boolean {
    return contains(this.bcc, email);
  }

  recipientCount(): number {
    return this.to.length + this.cc.length + this.bcc.length;
  }

  /** RFC 5322, with no `Bcc` header (`email.rs` `to_mime`). */
  async toMime(): Promise<Uint8Array> {
    const loaded: { attachment: Attachment; bytes: Uint8Array }[] = [];
    const remaining = remainingBox(ATTACHMENT_LIMIT);
    for (const attachment of this.attachments) {
      loaded.push({ attachment, bytes: await attachment.readWithin(remaining) });
    }
    return toMime(this, loaded);
  }

  /** HTML when there is some, otherwise plain text (`email.rs` `IntoResponse`). */
  toResponse(): Response {
    if (this.html !== undefined) {
      return new Response(this.html, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (this.text !== undefined) {
      return new Response(this.text, { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    return new Response("", { headers: { "content-type": "text/html; charset=utf-8" } });
  }

  encrypt(): string {
    const encrypter = Context.expect("laravel::mail").app().encrypter;
    if (encrypter instanceof KeyError) {
      throw fail("the application has no encryption key, so the email can't be queued");
    }
    return encrypter.encryptString(JSON.stringify(this.#wire()));
  }

  static decrypt(payload: string): Email {
    const encrypter = Context.expect("laravel::mail").app().encrypter;
    if (encrypter instanceof KeyError) {
      throw fail("the application has no encryption key, so the queued email can't be read");
    }
    const wire = JSON.parse(encrypter.decryptString(payload)) as Wire;
    return Email.#fromWire(wire);
  }

  #wire(): Wire {
    return {
      id: this.id,
      from: addressWire(this.from),
      replyTo: this.replyTo.map(addressWire),
      to: this.to.map(addressWire),
      cc: this.cc.map(addressWire),
      bcc: this.bcc.map(addressWire),
      subject: this.subject,
      html: this.html,
      text: this.text,
      attachments: this.attachments.map((attachment) => attachment.toJSON()),
      headers: this.headers,
      tags: this.tags,
      options: [...this.#options].map(([name, value]) => [name, jsonValue(value)]),
    };
  }

  static #fromWire(wire: Wire): Email {
    return new Email({
      id: wire.id,
      from: addressFrom(wire.from),
      replyTo: wire.replyTo.map(addressFrom),
      to: wire.to.map(addressFrom),
      cc: wire.cc.map(addressFrom),
      bcc: wire.bcc.map(addressFrom),
      subject: wire.subject,
      html: wire.html,
      text: wire.text,
      attachments: wire.attachments.map((attachment) => Attachment.fromJSON(attachment)),
      headers: wire.headers,
      tags: wire.tags,
      options: wire.options.map(([name, value]) => ({ name, value })),
    });
  }
}

interface Wire {
  id: string;
  from: { email: string; name?: string };
  replyTo: { email: string; name?: string }[];
  to: { email: string; name?: string }[];
  cc: { email: string; name?: string }[];
  bcc: { email: string; name?: string }[];
  subject: string;
  html?: string;
  text?: string;
  attachments: ReturnType<Attachment["toJSON"]>[];
  headers: [string, string][];
  tags: [string, string][];
  options: [string, unknown][];
}

function addressWire(address: Address): { email: string; name?: string } {
  return { email: address.email, name: address.name };
}

function addressFrom(wire: { email: string; name?: string }): Address {
  return new Address(wire.email, wire.name);
}

function contains(addresses: readonly Address[], email: string): boolean {
  const wanted = new Address(email).intoAscii().email;
  return addresses.some((address) => address.email.toLowerCase() === wanted.toLowerCase());
}

function jsonValue(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

/** What a transport reports after the provider accepts an email (`email.rs` `SentMessage`). */
export class SentMessage {
  readonly #id?: string;

  constructor(id?: string) {
    this.#id = id;
  }

  /** No provider id: the log mailer, and a send the fake recorded. */
  id(): string | undefined {
    return this.#id;
  }
}
