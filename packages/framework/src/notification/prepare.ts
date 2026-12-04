/**
 * Send and queue (`notification.rs` `PendingSend`, `PendingQueue`, `prepare`).
 *
 * Every notifiable's channels are chosen and every message is built before anything is sent or
 * queued. A message that fails to build — a missing view, a channel `check`, an invalid number —
 * sends nothing. Queueing then dispatches one job per notifiable and channel.
 */

import { afterCommit } from "../db/after-commit.ts";
import { Context } from "../foundation/context.ts";
import { ensureMailQueue, mailQueuePlacement, renderAddressed } from "../mail/pending.ts";
import type { Mailable } from "../mail/message.ts";
import { queueManager } from "../queue/manager.ts";
import { sendRendered } from "../sms/deliver.ts";
import { Message as SmsMessage } from "../sms/message.ts";
import { to as smsTo } from "../sms/index.ts";
import { Placement, queueRendered, smsQueuePlacement } from "../sms/pending.ts";
import { queuePackage, Selected, type ChannelToken, type PackageChannel } from "./channel.ts";
import { activeRecording } from "./fake.ts";
import type { Prepared, PreparedDelivery } from "./prepared.ts";
import {
  declaredChannels,
  notificationName,
  readMail,
  readPackage,
  readSlack,
  readSms,
  routeSnapshot,
} from "./routes.ts";

interface NotifiableNotification {
  channels?(notifiable: object, selected: Selected): void;
  mail?(notifiable: object): Mailable | Promise<Mailable>;
  sms?(notifiable: object): string | SmsMessage | Promise<string | SmsMessage>;
  slack?(notifiable: object): unknown;
  message?(notifiable: object): unknown;
  toChannel?(channel: PackageChannel, notifiable: object): unknown;
}

export class PendingNotification<N extends object> {
  readonly #notifiables: readonly N[];

  constructor(notifiables: readonly N[]) {
    this.#notifiables = notifiables;
  }

  /** Send now. Awaiting builds every message first (`notification.rs` `PendingNotification::send`). */
  send(notification: object): PendingSend<N> {
    return new PendingSend(this.#notifiables, notification);
  }

  /** Queue one delivery job per notifiable and channel (`notification.rs` `PendingNotification::queue`). */
  queue(notification: object): PendingQueue<N> {
    return new PendingQueue(this.#notifiables, notification);
  }
}

export class PendingSend<N extends object> implements PromiseLike<void> {
  readonly #notifiables: readonly N[];
  readonly #notification: object;
  #running?: Promise<void>;

  constructor(notifiables: readonly N[], notification: object) {
    this.#notifiables = notifiables;
    this.#notification = notification;
  }

  then<TResult1 = void, TResult2 = never>(
    onfulfilled?: ((value: void) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return (this.#running ??= this.#run()).then(onfulfilled, onrejected);
  }

  async #run(): Promise<void> {
    Context.expect("laravel::notification::send()");
    const deliveries = await prepare(this.#notification, this.#notifiables);
    const recording = activeRecording();
    if (recording) {
      recording.record(this.#notification, deliveries, false);
      return;
    }
    for (const delivery of deliveries) {
      for (const message of delivery.messages) await sendPrepared(message);
    }
  }
}

export class PendingQueue<N extends object> implements PromiseLike<void> {
  readonly #notifiables: readonly N[];
  readonly #notification: object;
  readonly #placement: { connection?: string; queue?: string; delayMs?: number } = {};
  #running?: Promise<void>;

  constructor(notifiables: readonly N[], notification: object) {
    this.#notifiables = notifiables;
    this.#notification = notification;
  }

  onConnection(connection: string): this {
    this.#placement.connection = connection;
    return this;
  }

  onQueue(queue: string): this {
    this.#placement.queue = queue;
    return this;
  }

  /** Delay in milliseconds. Five minutes is `300_000`. */
  delay(delayMs: number): this {
    this.#placement.delayMs = delayMs;
    return this;
  }

  then<TResult1 = void, TResult2 = never>(
    onfulfilled?: ((value: void) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return (this.#running ??= this.#run()).then(onfulfilled, onrejected);
  }

  async #run(): Promise<void> {
    Context.expect("laravel::notification::queue()");
    const deliveries = await prepare(this.#notification, this.#notifiables);
    const recording = activeRecording();
    if (recording) {
      for (const delivery of deliveries) {
        for (const message of delivery.messages) resolvePlacement(message, this.#placement);
      }
      const notification = this.#notification;
      // `notification.rs` `PendingQueue`: the fake records when the transaction commits.
      await afterCommit(() => {
        recording.record(notification, deliveries, true);
      });
      return;
    }
    const name = notificationName(this.#notification);
    for (const delivery of deliveries) {
      for (const message of delivery.messages) await queuePrepared(message, this.#placement, name);
    }
  }
}

/** `notification::to` (`notification.rs` `to`). One notifiable or a list. */
export function to<N extends object>(notifiables: N | readonly N[]): PendingNotification<N> {
  const list = Array.isArray(notifiables) ? notifiables : [notifiables];
  return new PendingNotification(list);
}

/**
 * Build every selected message (`notification.rs` `prepare`). Notifiables with nowhere to
 * receive a channel are left out. The first build error fails the whole send.
 */
async function prepare<N extends object>(notification: object, notifiables: readonly N[]): Promise<PreparedDelivery[]> {
  const spec = notification as NotifiableNotification;
  const declared = declaredChannels(notification);
  const deliveries: PreparedDelivery[] = [];
  for (const notifiable of notifiables) {
    const selected = new Selected();
    if (typeof spec.channels === "function") spec.channels(notifiable, selected);
    else for (const channel of declared) selected.add(channel);

    const messages: Prepared[] = [];
    for (const channel of selected.list()) {
      const prepared = await prepareChannel(spec, notifiable, channel);
      if (prepared) messages.push(prepared);
    }
    if (messages.length > 0) {
      deliveries.push({
        routes: declared.map((channel) => routeSnapshot(channel, notifiable)),
        messages,
      });
    }
  }
  return deliveries;
}

async function prepareChannel(spec: NotifiableNotification, notifiable: object, channel: ChannelToken): Promise<Prepared | undefined> {
  if (channel.kind === "mail") {
    const address = readMail(notifiable);
    if (!address) return undefined;
    if (typeof spec.mail !== "function") throw new Error("the notification has no mail message");
    const mailable = await spec.mail(notifiable);
    return { kind: "mail", rendered: renderAddressed(address, mailable) };
  }
  if (channel.kind === "sms") {
    const number = readSms(notifiable);
    if (!number) return undefined;
    if (typeof spec.sms !== "function") throw new Error("the notification has no text message");
    const built = await spec.sms(notifiable);
    const message = typeof built === "string" ? SmsMessage.fromText(built) : built;
    return { kind: "sms", rendered: smsTo(number).render(message) };
  }
  if (channel.kind !== "package") throw new Error(`unknown notification channel \`${channel.name}\``);
  const route = channel.builtin === "slack" ? readSlack(notifiable) : readPackage(notifiable, channel);
  if (route === undefined) return undefined;
  const raw = await packageRaw(spec, notifiable, channel);
  const message = channel.intoMessage ? channel.intoMessage(raw) : raw;
  channel.check?.(message);
  return { kind: "package", channel, route, message };
}

async function packageRaw(spec: NotifiableNotification, notifiable: object, channel: PackageChannel): Promise<unknown> {
  if (channel.builtin === "slack") {
    if (typeof spec.slack !== "function") throw new Error("the notification has no Slack message");
    return spec.slack(notifiable);
  }
  if (typeof spec.toChannel === "function") return spec.toChannel(channel, notifiable);
  if (typeof spec.message === "function") return spec.message(notifiable);
  throw new Error(`the notification has no message for \`${channel.name}\``);
}

async function sendPrepared(message: Prepared): Promise<void> {
  if (message.kind === "mail") {
    await message.rendered.send();
    return;
  }
  if (message.kind === "sms") {
    await sendRendered(message.rendered.sender, message.rendered.sms);
    return;
  }
  await message.channel.send(message.route, message.message);
}

async function queuePrepared(
  message: Prepared,
  placement: { connection?: string; queue?: string; delayMs?: number },
  displayName: string,
): Promise<void> {
  if (message.kind === "mail") {
    await message.rendered.queue(placement, displayName);
    return;
  }
  if (message.kind === "sms") {
    ensureMailQueue();
    await queueRendered(message.rendered, smsPlacement(placement), displayName);
    return;
  }
  const routed = resolvePackage(placement);
  await queuePackage(message.channel, message.route, message.message, {
    connection: routed.connection,
    queue: routed.queue,
    delayMs: placement.delayMs,
  }, displayName);
}

function resolvePlacement(message: Prepared, placement: { connection?: string; queue?: string; delayMs?: number }): void {
  if (message.kind === "mail") {
    mailQueuePlacement(placement);
    return;
  }
  if (message.kind === "sms") {
    ensureMailQueue();
    smsQueuePlacement(smsPlacement(placement));
    return;
  }
  resolvePackage(placement);
}

function resolvePackage(placement: { connection?: string; queue?: string }): { connection: string; queue: string } {
  ensureMailQueue();
  return queueManager().route(placement.connection, placement.queue);
}

function smsPlacement(placement: { connection?: string; queue?: string; delayMs?: number }): Placement {
  const next = new Placement();
  next.connection = placement.connection;
  next.queue = placement.queue;
  next.delayMs = placement.delayMs;
  return next;
}
