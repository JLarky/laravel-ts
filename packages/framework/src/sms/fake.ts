/**
 * `laravel-rust-notifications-0.1.4/src/sms/fake.rs`.
 */

import { Context } from "../foundation/context.ts";
import type { App } from "../foundation/context.ts";
import { FakeGuard, FakeStack } from "../events/fake-stack.ts";
import type { Sms } from "./message.ts";

const stacks = new WeakMap<App, FakeStack<Recording>>();

export type Delivery = { kind: "sent"; sms: Sms } | { kind: "queued"; queued: QueuedSms };

export class QueuedSms {
  readonly #sms: Sms;
  readonly #connection: string;
  readonly #queue: string;
  readonly #delayMs: number;

  constructor(sms: Sms, connection: string, queue: string, delayMs: number) {
    this.#sms = sms;
    this.#connection = connection;
    this.#queue = queue;
    this.#delayMs = delayMs;
  }

  connection(): string {
    return this.#connection;
  }

  queue(): string {
    return this.#queue;
  }

  delayMs(): number {
    return this.#delayMs;
  }

  id(): string {
    return this.#sms.id();
  }

  from(): string | undefined {
    return this.#sms.from();
  }

  to(): string {
    return this.#sms.to().asStr();
  }

  text(): string {
    return this.#sms.text();
  }
}

class Recording {
  readonly #records: { sender: string; delivery: Delivery }[] = [];

  record(sender: string, delivery: Delivery): void {
    this.#records.push({ sender, delivery });
  }

  records(): readonly { sender: string; delivery: Delivery }[] {
    return this.#records;
  }
}

export class SmsFakes {
  stackFor(app: App): FakeStack<Recording> {
    let stack = stacks.get(app);
    if (stack === undefined) {
      stack = new FakeStack<Recording>();
      stacks.set(app, stack);
    }
    return stack;
  }
}

export const smsFakes = new SmsFakes();

export class SmsFake {
  readonly #guard: FakeGuard<Recording>;

  constructor(guard: FakeGuard<Recording>) {
    this.#guard = guard;
  }

  [Symbol.dispose](): void {
    this.#guard[Symbol.dispose]();
  }

  sent(): Sms[] {
    return this.#guard.recording.records()
      .filter((record) => record.delivery.kind === "sent")
      .map((record) => (record.delivery as { kind: "sent"; sms: Sms }).sms);
  }

  queued(): QueuedSms[] {
    return this.#guard.recording.records()
      .filter((record) => record.delivery.kind === "queued")
      .map((record) => (record.delivery as { kind: "queued"; queued: QueuedSms }).queued);
  }

  assertSentWhere(predicate: (sms: Sms) => boolean): this {
    if (!this.sent().some(predicate)) {
      throw new Error(`no matching SMS was sent; recorded SMS: ${JSON.stringify(this.#describe())}`);
    }
    return this;
  }

  assertSentTimes(expected: number): this {
    if (this.sent().length !== expected) {
      throw new Error(`unexpected number of SMS sent; recorded SMS: ${JSON.stringify(this.#describe())}`);
    }
    return this;
  }

  assertQueuedWhere(predicate: (sms: QueuedSms) => boolean): this {
    if (!this.queued().some(predicate)) {
      throw new Error(`no matching SMS was queued; recorded SMS: ${JSON.stringify(this.#describe())}`);
    }
    return this;
  }

  assertQueuedTimes(expected: number): this {
    if (this.queued().length !== expected) {
      throw new Error(`unexpected number of SMS queued; recorded SMS: ${JSON.stringify(this.#describe())}`);
    }
    return this;
  }

  assertNothingSent(): this {
    if (this.#guard.recording.records().length > 0) {
      throw new Error(`unexpected SMS was recorded: ${JSON.stringify(this.#describe())}`);
    }
    return this;
  }

  #describe(): string[] {
    return this.#guard.recording.records().map((record) => {
      const delivery = record.delivery.kind;
      if (record.delivery.kind === "sent") {
        const sms = record.delivery.sms;
        return `${delivery} via \`${record.sender}\` to ${sms.to().asStr()}: ${JSON.stringify(sms.text())}`;
      }
      const queued = record.delivery.queued;
      return `${delivery} via \`${record.sender}\` to ${queued.to()}: ${JSON.stringify(queued.text())}`;
    });
  }
}

export function activeFake(): Recording | undefined {
  const context = Context.current();
  if (context === undefined) return undefined;
  return smsFakes.stackFor(context.app()).active();
}

export function fake(): SmsFake {
  const app = Context.expect("laravel::sms::fake()").app();
  const stack = smsFakes.stackFor(app);
  return new SmsFake(stack.push(new Recording()));
}