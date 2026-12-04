/**
 * Where a listed channel reaches a notifiable. The fake compares these, not object identity
 * (`notification.rs` `sealed::Route`, `NotifiedBy::__routes`).
 *
 * The list is the notification's declared channels, including ones `channels()` did not select.
 */

import { Address } from "../mail/address.ts";
import { PhoneNumber } from "../sms/message.ts";
import { Route } from "../slack/channel.ts";
import type { ChannelToken, PackageChannel } from "./channel.ts";
import { wireRoute } from "./slack.ts";

export interface ReceivesMail {
  mailAddress(): Address | string | undefined;
}

export interface ReceivesSms {
  smsNumber(): PhoneNumber | string | undefined;
}

export interface ReceivesSlack {
  slackRoute(): Route | string | undefined;
}

export interface ReceivesChannel {
  route(channel?: PackageChannel): unknown;
}

export function notificationName(notification: object): string {
  const name = notification.constructor?.name;
  return name && name !== "Object" ? name : "Notification";
}

export function declaredChannels(notification: object): ChannelToken[] {
  return channelsOn(notification.constructor);
}

/** Routes for `assertSentTo` (`fake.rs` `NotifiedBy`). */
export function routesOf(ctor: Function, notifiable: object): unknown[] {
  return channelsOn(ctor).map((channel) => routeSnapshot(channel, notifiable));
}

export function routeSnapshot(channel: ChannelToken, notifiable: object): unknown {
  if (channel.kind === "mail") {
    const address = readMail(notifiable);
    return { kind: "mail", address: address ? { email: address.email, name: address.name ?? null } : null };
  }
  if (channel.kind === "sms") {
    const number = readSms(notifiable);
    return { kind: "sms", number: number ? number.asStr() : null };
  }
  if (channel.kind !== "package") throw new Error(`unknown notification channel \`${channel.name}\``);
  if (channel.builtin === "slack") {
    const route = readSlack(notifiable);
    return { kind: "package", name: channel.name, route: route ? wireRoute(route) : null };
  }
  const route = readPackage(notifiable, channel);
  return { kind: "package", name: channel.name, route: route === undefined ? null : plain(route) };
}

export function readMail(notifiable: object): Address | undefined {
  const value = (notifiable as Partial<ReceivesMail>).mailAddress?.call(notifiable);
  if (value === undefined || value === null || value === "") return undefined;
  return value instanceof Address ? value : new Address(value);
}

export function readSms(notifiable: object): PhoneNumber | undefined {
  const value = (notifiable as Partial<ReceivesSms>).smsNumber?.call(notifiable);
  if (value === undefined || value === null || value === "") return undefined;
  return value instanceof PhoneNumber ? value : new PhoneNumber(value);
}

export function readSlack(notifiable: object): Route | undefined {
  const value = (notifiable as Partial<ReceivesSlack>).slackRoute?.call(notifiable);
  if (value === undefined || value === null || value === "") return undefined;
  return typeof value === "string" ? Route.fromString(value) : value;
}

export function readPackage(notifiable: object, channel: PackageChannel): unknown {
  const route = (notifiable as Partial<ReceivesChannel>).route;
  if (typeof route !== "function") return undefined;
  const value = route.length > 0 ? route.call(notifiable, channel) : route.call(notifiable);
  if (value === undefined || value === null) return undefined;
  return value;
}

function channelsOn(ctor: Function): ChannelToken[] {
  const listed = (ctor as { channels?: readonly ChannelToken[] }).channels;
  if (listed === undefined || listed.length === 0) {
    throw new Error(`${ctor.name || "Notification"} lists no channels`);
  }
  return [...listed];
}

function plain(value: unknown): unknown {
  if (typeof value !== "object") return value;
  return JSON.parse(JSON.stringify(value)) as unknown;
}
