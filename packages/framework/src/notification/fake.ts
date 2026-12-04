/**
 * `notification/fake.rs`. Records notifications instead of sending them.
 * While it is active, mail and SMS fakes see nothing. Dropping it (Symbol.dispose) restores
 * the previous fake. A queued notification is recorded when the current transaction commits.
 */

import { Context } from "../foundation/context.ts";
import type { App } from "../foundation/context.ts";
import { FakeGuard, FakeStack } from "../events/fake-stack.ts";
import type { Email } from "../mail/email.ts";
import type { Mailable } from "../mail/message.ts";
import type { Sms } from "../sms/message.ts";
import type { PackageChannel } from "./channel.ts";
import type { PreparedDelivery } from "./prepared.ts";
import { routesOf } from "./routes.ts";

const stacks = new WeakMap<App, FakeStack<Recording>>();

export interface RecordedChannel {
  id: symbol;
  name: string;
  message: unknown;
  summary: string;
}

export interface RecordedMessages {
  mail?: { email: Email; mailable: Mailable };
  sms?: Sms;
  channels: RecordedChannel[];
  queued: boolean;
  routes: unknown[];
}

interface Record {
  notification: object;
  name: string;
  messages: RecordedMessages;
}

export class Recording {
  readonly #records: Record[] = [];

  record(notification: object, deliveries: PreparedDelivery[], queued: boolean): void {
    for (const delivery of deliveries) {
      const messages: RecordedMessages = {
        channels: [],
        queued,
        routes: delivery.routes,
      };
      for (const prepared of delivery.messages) {
        if (prepared.kind === "mail") {
          messages.mail = { email: prepared.rendered.email, mailable: prepared.rendered.mailable };
        } else if (prepared.kind === "sms") {
          messages.sms = prepared.rendered.sms;
        } else {
          const summary = `${prepared.channel.name} to ${prepared.channel.describe?.(prepared.route) ?? JSON.stringify(prepared.route)}: ${JSON.stringify(prepared.message)}`;
          messages.channels.push({
            id: prepared.channel.id,
            name: prepared.channel.name,
            message: prepared.message,
            summary,
          });
        }
      }
      this.#records.push({ notification, name: notification.constructor.name || "Notification", messages });
    }
  }

  records(): readonly Record[] {
    return this.#records;
  }
}

export function activeRecording(): Recording | undefined {
  const context = Context.current();
  if (context === undefined) return undefined;
  return stacks.get(context.app())?.active();
}

/** A notification the fake kept for one notifiable (`fake.rs` `SentNotification`). */
export class SentNotification<T> {
  readonly #notification: T;
  readonly #messages: RecordedMessages;

  constructor(notification: T, messages: RecordedMessages) {
    this.#notification = notification;
    this.#messages = messages;
  }

  notification(): T {
    return this.#notification;
  }

  mail(): Email | undefined {
    return this.#messages.mail?.email;
  }

  mailable<M extends Mailable>(ctor: new (...args: never[]) => M): M | undefined {
    const mailable = this.#messages.mail?.mailable;
    if (mailable instanceof ctor) return mailable;
    return undefined;
  }

  sms(): Sms | undefined {
    return this.#messages.sms;
  }

  /** The package-channel message, as in `sent.message(Slack)` (`fake.rs` `message`). */
  message<M>(channel: PackageChannel): M | undefined {
    const found = this.#messages.channels.find((sent) => sent.id === channel.id);
    return found === undefined ? undefined : found.message as M;
  }

  queued(): boolean {
    return this.#messages.queued;
  }

  routes(): unknown[] {
    return this.#messages.routes;
  }
}

export class NotificationFake {
  readonly #guard: FakeGuard<Recording>;

  constructor(guard: FakeGuard<Recording>) {
    this.#guard = guard;
  }

  [Symbol.dispose](): void {
    this.#guard[Symbol.dispose]();
  }

  sent<T extends object>(ctor: new (...args: never[]) => T): SentNotification<T>[] {
    return this.#guard.recording.records()
      .filter((record) => record.notification.constructor === ctor)
      .map((record) => new SentNotification(record.notification as T, record.messages));
  }

  assertSent<T extends object>(ctor: new (...args: never[]) => T): this {
    return this.assertSentWhere(ctor, () => true);
  }

  assertSentWhere<T extends object>(ctor: new (...args: never[]) => T, predicate: (sent: SentNotification<T>) => boolean): this {
    if (!this.sent(ctor).some(predicate)) {
      throw new Error(`no matching \`${ctor.name}\` was sent; recorded notifications: ${this.#describe()}`);
    }
    return this;
  }

  assertSentTo<T extends object>(ctor: new (...args: never[]) => T, notifiable: object): this {
    return this.assertSentToWhere(ctor, notifiable, () => true);
  }

  assertSentToWhere<T extends object>(
    ctor: new (...args: never[]) => T,
    notifiable: object,
    predicate: (sent: SentNotification<T>) => boolean,
  ): this {
    const routes = routesOf(ctor, notifiable);
    if (!this.sent(ctor).some((sent) => sameRoutes(sent.routes(), routes) && predicate(sent))) {
      throw new Error(`no matching \`${ctor.name}\` was sent to the notifiable; recorded notifications: ${this.#describe()}`);
    }
    return this;
  }

  assertNotSentTo<T extends object>(ctor: new (...args: never[]) => T, notifiable: object): this {
    const routes = routesOf(ctor, notifiable);
    if (this.sent(ctor).some((sent) => sameRoutes(sent.routes(), routes))) {
      throw new Error(`a \`${ctor.name}\` was sent to the notifiable; recorded notifications: ${this.#describe()}`);
    }
    return this;
  }

  assertSentTimes<T extends object>(ctor: new (...args: never[]) => T, expected: number): this {
    if (this.sent(ctor).length !== expected) {
      throw new Error(`unexpected number of \`${ctor.name}\` sent; recorded notifications: ${this.#describe()}`);
    }
    return this;
  }

  assertNotSent<T extends object>(ctor: new (...args: never[]) => T): this {
    return this.assertSentTimes(ctor, 0);
  }

  assertNothingSent(): this {
    const recorded = this.#describe();
    if (this.#guard.recording.records().length !== 0) {
      throw new Error(`unexpected notifications were recorded: ${recorded}`);
    }
    return this;
  }

  #describe(): string {
    const lines = this.#guard.recording.records().map((record) => {
      const delivery = record.messages.queued ? "queued" : "sent";
      const channels: string[] = [];
      if (record.messages.mail) {
        const email = record.messages.mail.email;
        const to = email.to.map((address) => address.toString()).join(", ");
        channels.push(`mail to [${to}]: ${JSON.stringify(email.subject)}`);
      }
      if (record.messages.sms) {
        channels.push(`sms to ${record.messages.sms.to().asStr()}: ${JSON.stringify(record.messages.sms.text())}`);
      }
      for (const sent of record.messages.channels) channels.push(sent.summary);
      return `${record.name} ${delivery} by ${channels.join(" and ")}`;
    });
    return lines.length === 0 ? "(nothing)" : lines.join("; ");
  }
}

export function fake(): NotificationFake {
  const app = Context.expect("laravel::notification::fake()").app();
  let stack = stacks.get(app);
  if (stack === undefined) {
    stack = new FakeStack<Recording>();
    stacks.set(app, stack);
  }
  return new NotificationFake(stack.push(new Recording()));
}

function sameRoutes(left: unknown[], right: unknown[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
