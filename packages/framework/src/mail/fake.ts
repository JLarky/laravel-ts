/**
 * `laravel-rust-notifications-0.1.4/src/mail/fake.ts`.
 * Records the mailable that was sent, not a rebuilt message. `send` and `sendBackground` count as
 * sent. `queue` counts as queued. There is no destructor: the latest fake stays active for this
 * application until another `fake()` is pushed on top of it.
 */

import { Context } from "../foundation/context.ts";
import type { Email } from "./email.ts";
import { MailManager, type FakeItem } from "./manager.ts";
import type { Mailable } from "./message.ts";

export class SentEmail {
  readonly mailable: Mailable;
  readonly email: Email;

  constructor(mailable: Mailable, email: Email) {
    this.mailable = mailable;
    this.email = email;
  }

  hasTo(email: string): boolean {
    return this.email.hasTo(email);
  }

  hasCc(email: string): boolean {
    return this.email.hasCc(email);
  }

  hasBcc(email: string): boolean {
    return this.email.hasBcc(email);
  }

  subject(): string {
    return this.email.subject;
  }

  html(): string | undefined {
    return this.email.html;
  }

  text(): string | undefined {
    return this.email.text;
  }

  from(): Email["from"] {
    return this.email.from;
  }

  to(): Email["to"] {
    return this.email.to;
  }

  id(): string {
    return this.email.id;
  }
}

export class QueuedEmail extends SentEmail {
  readonly connection: string;
  readonly queue: string;
  readonly delayMs: number;

  constructor(mailable: Mailable, email: Email, connection: string, queue: string, delayMs: number) {
    super(mailable, email);
    this.connection = connection;
    this.queue = queue;
    this.delayMs = delayMs;
  }
}

export class MailFake {
  readonly #items: FakeItem[];

  constructor(items: FakeItem[]) {
    this.#items = items;
  }

  sent<T extends Mailable>(ctor: new (...args: never[]) => T): SentEmail[] {
    return this.#of(ctor).flatMap((item) => item.delivery.kind === "sent" ? [new SentEmail(item.mailable, item.email)] : []);
  }

  queued<T extends Mailable>(ctor: new (...args: never[]) => T): QueuedEmail[] {
    return this.#of(ctor).flatMap((item) => item.delivery.kind === "queued"
      ? [new QueuedEmail(item.mailable, item.email, item.delivery.connection, item.delivery.queue, item.delivery.delayMs)]
      : []);
  }

  assertSent<T extends Mailable>(ctor: new (...args: never[]) => T): this {
    return this.assertSentWhere(ctor, () => true);
  }

  assertSentWhere<T extends Mailable>(ctor: new (...args: never[]) => T, predicate: (sent: SentEmail) => boolean): this {
    if (!this.sent(ctor).some(predicate)) {
      throw new Error(`no matching \`${ctor.name}\` was sent; recorded email: ${this.#describe()}`);
    }
    return this;
  }

  assertSentTimes<T extends Mailable>(ctor: new (...args: never[]) => T, times: number): this {
    const count = this.sent(ctor).length;
    if (count !== times) throw new Error(`expected \`${ctor.name}\` to be sent ${times} time(s), but it was sent ${count}`);
    return this;
  }

  assertQueued<T extends Mailable>(ctor: new (...args: never[]) => T): this {
    return this.assertQueuedWhere(ctor, () => true);
  }

  assertQueuedWhere<T extends Mailable>(ctor: new (...args: never[]) => T, predicate: (queued: QueuedEmail) => boolean): this {
    if (!this.queued(ctor).some(predicate)) {
      throw new Error(`no matching \`${ctor.name}\` was queued; recorded email: ${this.#describe()}`);
    }
    return this;
  }

  assertQueuedTimes<T extends Mailable>(ctor: new (...args: never[]) => T, times: number): this {
    const count = this.queued(ctor).length;
    if (count !== times) throw new Error(`expected \`${ctor.name}\` to be queued ${times} time(s), but it was queued ${count}`);
    return this;
  }

  assertNotSent<T extends Mailable>(ctor: new (...args: never[]) => T): this {
    const count = this.sent(ctor).length;
    if (count !== 0) throw new Error(`expected \`${ctor.name}\` not to be sent, but it was sent ${count} time(s)`);
    return this;
  }

  assertNothingSent(): this {
    if (this.#items.length !== 0) throw new Error(`expected nothing to be sent or queued; recorded email: ${this.#describe()}`);
    return this;
  }

  #of(ctor: new (...args: never[]) => Mailable): FakeItem[] {
    return this.#items.filter((item) => item.mailable.constructor === ctor);
  }

  #describe(): string {
    if (this.#items.length === 0) return "(nothing)";
    return this.#items.map((item) => `${item.mailable.constructor.name} ${item.delivery.kind}`).join(", ");
  }
}

/** Record email instead of sending it (`fake.rs` `fake`). */
export function fake(): MailFake {
  const recording = MailManager.of(Context.expect("laravel::mail::fake()")).pushFake();
  return new MailFake(recording.items);
}
