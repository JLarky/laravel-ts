/**
 * Package notification channels (`notification.rs` `Channel`, `notification/slack.rs`).
 *
 * `defineChannel` is `#[notification::channel]`: it registers a delivery job named `name`,
 * with three tries (10s, then 60s, `queue/delivery.rs` `options`). The job stores the route
 * and the message encrypted with the application key. Two channels or jobs that share a name
 * fail at registration, the way a duplicate `#[job]` fails at boot.
 */

import { ClientHttpError } from "../client/error.ts";
import { Encrypter } from "../crypt/encrypter.ts";
import { Context } from "../foundation/context.ts";
import type { Attempt } from "../queue/attempt.ts";
import { dispatch } from "../queue/dispatch.ts";
import { job } from "../queue/job.ts";
import { SlackRefused } from "../slack/channel.ts";

export interface BuiltinChannel {
  readonly kind: "mail" | "sms";
  readonly name: string;
  readonly id: symbol;
}

/** The email channel (`notification.rs` `Mail`). Name `"mail"` is not the delivery job's name. */
export const Mail: BuiltinChannel = { kind: "mail", name: "mail", id: Symbol("notification.mail") };

/** The text-message channel (`notification.rs` `Sms`). */
export const Sms: BuiltinChannel = { kind: "sms", name: "sms", id: Symbol("notification.sms") };

export interface DeliveryJob {
  payload: string;
}

/**
 * A package channel. `send` and `check` see the channel's message type; the fields here are
 * erased so `Mail` and a package channel can sit in one selected list (`notification.rs` `Selected`).
 */
export interface PackageChannel {
  readonly kind: "package";
  readonly name: string;
  readonly id: symbol;
  /** Built-in Slack reads `slackRoute()` instead of `route()` (`notification.rs` `ReceivesSlack`). */
  readonly builtin?: "slack";
  readonly ctor: new () => DeliveryJob;
  send(route: unknown, message: unknown): Promise<void>;
  check?(message: unknown): void;
  intoMessage?(value: unknown): unknown;
  store?(route: unknown, message: unknown): unknown;
  /** How fake assertion errors show a route. Defaults to its JSON. */
  describe?(route: unknown): string;
  load?(stored: unknown): { route: unknown; message: unknown };
}

export type ChannelToken = BuiltinChannel | PackageChannel;

export interface ChannelSpec<R, M> {
  name: string;
  builtin?: "slack";
  send(route: R, message: M): Promise<void>;
  check?(message: M): void;
  /** `Into<Message>` (`notification.rs` `ToChannel::message`). */
  intoMessage?(value: unknown): M;
  store?(route: R, message: M): unknown;
  /** How fake assertion errors show a route, e.g. with its secrets redacted. Defaults to its JSON. */
  describe?(route: R): string;
  load?(stored: unknown): { route: R; message: M };
}

/** `#[notification::channel]` (`queue-macros` `notification_channel`). */
export function defineChannel<R, M>(spec: ChannelSpec<R, M>): PackageChannel {
  class DeliverNotification implements DeliveryJob {
    payload = "";
  }

  const binding = job(DeliverNotification, {
    name: spec.name,
    tries: 3,
    backoffMs: [10_000, 60_000],
    async handle(instance, attempt) {
      await deliver(spec, instance.payload, attempt);
    },
  });

  return {
    kind: "package",
    name: spec.name,
    id: Symbol(spec.name),
    builtin: spec.builtin,
    ctor: binding.ctor as new () => DeliveryJob,
    send: (route, message) => spec.send(route as R, message as M),
    check: spec.check === undefined ? undefined : (message) => spec.check!(message as M),
    intoMessage: spec.intoMessage === undefined ? undefined : (value) => spec.intoMessage!(value),
    store: spec.store === undefined ? undefined : (route, message) => spec.store!(route as R, message as M),
    describe: spec.describe === undefined ? undefined : (route) => spec.describe!(route as R),
    load: spec.load === undefined
      ? undefined
      : (stored) => spec.load!(stored) as { route: unknown; message: unknown },
  };
}

/** The channels one notifiable receives (`notification.rs` `Selected`). Adding a channel twice sends it once. */
export class Selected {
  readonly #channels: ChannelToken[] = [];

  add(channel: ChannelToken): this {
    if (!this.#channels.some((added) => added.id === channel.id)) this.#channels.push(channel);
    return this;
  }

  list(): readonly ChannelToken[] {
    return this.#channels;
  }
}

export async function queuePackage(
  channel: PackageChannel,
  route: unknown,
  message: unknown,
  placement: { connection: string; queue: string; delayMs?: number },
  displayName: string,
): Promise<void> {
  const stored = channel.store ? channel.store(route, message) : { route, message };
  const instance = new channel.ctor();
  instance.payload = encryptPayload(stored);
  const pending = dispatch(instance)
    .onConnection(placement.connection)
    .onQueue(placement.queue)
    .displayName(displayName);
  if (placement.delayMs !== undefined && placement.delayMs > 0) pending.delay(placement.delayMs);
  await pending.send();
}

async function deliver<R, M>(spec: ChannelSpec<R, M>, payload: string, attempt: Attempt): Promise<void> {
  const stored = JSON.parse(decryptPayload(payload)) as unknown;
  const loaded = spec.load ? spec.load(stored) : stored as { route: R; message: M };
  try {
    await spec.send(loaded.route, loaded.message);
  } catch (error) {
    const wrapped = error instanceof Error ? error : new Error(String(error));
    // `queue/delivery.rs` `settle`: a refusal or a permanent 4xx fails the job. Anything else retries.
    if (refused(wrapped)) {
      attempt.fail(wrapped);
      return;
    }
    throw wrapped;
  }
}

function refused(error: unknown): boolean {
  if (error instanceof SlackRefused) return true;
  if (error instanceof ClientHttpError && error.isPermanent()) return true;
  if (error instanceof Error && error.cause !== undefined) return refused(error.cause);
  return false;
}

function encryptPayload(value: unknown): string {
  const encrypter = Context.expect("laravel::notification::queue()").app().encrypter;
  if (!(encrypter instanceof Encrypter)) throw new Error("the application has no key");
  return encrypter.encryptString(JSON.stringify(value));
}

function decryptPayload(payload: string): string {
  const encrypter = Context.expect("laravel::notification").app().encrypter;
  if (!(encrypter instanceof Encrypter)) throw new Error("the application has no key");
  return encrypter.decryptString(payload);
}
