/**
 * `laravel-rust-notifications-0.1.4/src/sms/pending.rs`.
 */

import { afterCommit } from "../db/after-commit.ts";
import { Encrypter } from "../crypt/encrypter.ts";
import { Context } from "../foundation/context.ts";
import { queueManager } from "../queue/manager.ts";
import { dispatch as dispatchJob } from "../queue/dispatch.ts";
import type { TelnyxSender } from "./config.ts";
import { senderConfig } from "./config.ts";
import type { SmsConfig } from "./config.ts";
import { activeFake, QueuedSms } from "./fake.ts";
import { deliverJob, sendRendered } from "./deliver.ts";
import { Message, PhoneNumber, phoneNumber, SentSms, type Sms } from "./message.ts";

export class PendingSms {
  readonly #to: PhoneNumber;
  #sender?: string;

  constructor(to: PhoneNumber) {
    this.#to = to;
  }

  sender(name: string): this {
    this.#sender = name;
    return this;
  }

  send(message: string | Message): PendingSend {
    return new PendingSend(this, message instanceof Message ? message : Message.fromText(message));
  }

  queue(message: string | Message): PendingQueue {
    return new PendingQueue(this, message instanceof Message ? message : Message.fromText(message));
  }

  render(message: Message): Rendered {
    const context = Context.expect("laravel::sms::render()");
    const config = context.app().config.sms!;
    const sender = this.#sender ?? config.default;
    const senderFrom = senderFromConfig(config, sender);
    const defaultFrom = config.from;
    return {
      sender,
      sms: message.render(this.#to, senderFrom ?? defaultFrom),
    };
  }
}

function senderFromConfig(config: SmsConfig, sender: string): string | undefined {
  const entry = senderConfig(config, sender);
  if (entry.kind === "telnyx") return (entry as TelnyxSender).from;
  return undefined;
}

export interface Rendered {
  sender: string;
  sms: Sms;
}

export class PendingSend implements PromiseLike<SentSms> {
  readonly #pending: PendingSms;
  readonly #message: Message;

  constructor(pending: PendingSms, message: Message) {
    this.#pending = pending;
    this.#message = message;
  }

  then<TResult1 = SentSms, TResult2 = never>(
    onfulfilled?: ((value: SentSms) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.#run().then(onfulfilled, onrejected);
  }

  async #run(): Promise<SentSms> {
    const rendered = this.#pending.render(this.#message);
    return sendRendered(rendered.sender, rendered.sms);
  }
}

export class Placement {
  connection?: string;
  queue?: string;
  delayMs?: number;
}

export class PendingQueue implements PromiseLike<void> {
  readonly #pending: PendingSms;
  readonly #message: Message;
  readonly #placement: Placement;

  constructor(pending: PendingSms, message: Message) {
    this.#pending = pending;
    this.#message = message;
    this.#placement = new Placement();
  }

  onConnection(connection: string): this {
    this.#placement.connection = connection;
    return this;
  }

  onQueue(queue: string): this {
    this.#placement.queue = queue;
    return this;
  }

  delay(delayMs: number): this {
    this.#placement.delayMs = delayMs;
    return this;
  }

  then<TResult1 = void, TResult2 = never>(
    onfulfilled?: ((value: void) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.#run().then(onfulfilled, onrejected);
  }

  async #run(): Promise<void> {
    const rendered = this.#pending.render(this.#message);
    return queueRendered(rendered, this.#placement);
  }
}

/** Connection and queue a notification's SMS channel would use (`sms.rs` `queue_placement`). */
export function smsQueuePlacement(placement: Placement): { connection: string; queue: string } {
  return queuePlacement(placement);
}

function queuePlacement(placement: Placement): { connection: string; queue: string } {
  const context = Context.expect("laravel::sms::queue()");
  const config = context.app().config.sms!;
  const manager = queueManager();
  return manager.route(
    placement.connection ?? config.queueConnection,
    placement.queue ?? config.queue,
  );
}

export async function queueRendered(rendered: Rendered, placement: Placement, displayName?: string): Promise<void> {
  const { connection, queue } = queuePlacement(placement);
  const recording = activeFake();
  if (recording !== undefined) {
    const delayMs = placement.delayMs ?? 0;
    await afterCommit(async () => {
      recording.record(rendered.sender, {
        kind: "queued",
        queued: new QueuedSms(rendered.sms, connection, queue, delayMs),
      });
    });
    return;
  }
  const context = Context.expect("laravel::sms::queue()");
  const encrypter = context.app().encrypter;
  if (!(encrypter instanceof Encrypter)) throw new Error("the application has no key");
  const job = new deliverJob.ctor();
  job.sender = rendered.sender;
  job.sms = rendered.sms.encrypt(encrypter);
  const pending = dispatchJob(job)
    .onConnection(connection)
    .onQueue(queue)
    .delay(placement.delayMs ?? 0);
  if (displayName !== undefined) pending.displayName(displayName);
  await pending.send();
}