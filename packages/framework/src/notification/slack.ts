/**
 * The Slack notification channel (`notification/slack.rs`).
 * Job name `laravel.slack.deliver.v1`. `check` runs before anything is sent.
 */

import { Route, describeRoute, send } from "../slack/channel.ts";
import { checkMessageBlocks } from "../slack/check.ts";
import { Message } from "../slack/message.ts";
import { defineChannel } from "./channel.ts";

export const Slack = defineChannel<Route, Message>({
  name: "laravel.slack.deliver.v1",
  builtin: "slack",
  check(message) {
    checkMessageBlocks(message);
  },
  async send(route, message) {
    await send(route, message);
  },
  describe(route) {
    return describeRoute(route);
  },
  store(route, message) {
    return { route: wireRoute(route), message: message.toJson() };
  },
  load(stored) {
    const value = stored as { route: unknown; message: Record<string, unknown> };
    return { route: unwireRoute(value.route), message: Message.fromJson(value.message) };
  },
});

/** `slack/channel.rs` `Destination` serde (`tag = "type"`, `snake_case`). */
export function wireRoute(route: Route): { type: string; channel?: string; token?: string | null; url?: string } {
  if (route.kind === "webhook") return { type: "webhook", url: route.url };
  return { type: "channel", channel: route.channel, token: route.token ?? null };
}

function unwireRoute(value: unknown): Route {
  const record = value as { type?: string; channel?: string; token?: string | null; url?: string };
  if (record.type === "webhook") return Route.webhook(record.url ?? "");
  const route = Route.channel(record.channel ?? "");
  return record.token ? Route.token(route, record.token) : route;
}
