/**
 * `laravel-rust-notifications-0.1.4/src/slack/channel.rs`.
 */

import { post } from "../client/pending.ts";
import { isPermanentStatus } from "../client/error.ts";
import { Context } from "../foundation/context.ts";
import { Message } from "./message.ts";

export type Route =
  | { kind: "channel"; channel: string; token?: string }
  | { kind: "webhook"; url: string };

/**
 * A route for logs and assertion messages: the token and webhook URL are secrets, so
 * they show as `[redacted]` (`slack/channel.rs:90` `Debug for Route`).
 */
export function describeRoute(route: Route): string {
  if (route.kind === "webhook") return `Route { webhook: "[redacted]" }`;
  const token = route.token === undefined ? "None" : `Some("[redacted]")`;
  return `Route { channel: ${JSON.stringify(route.channel)}, token: ${token} }`;
}

export const Route = {
  channel(channel: string): Route {
    return { kind: "channel", channel };
  },
  webhook(url: string): Route {
    return { kind: "webhook", url };
  },
  token(route: Route, token: string): Route {
    if (route.kind === "webhook") return route;
    return { kind: "channel", channel: route.channel, token };
  },
  fromString(route: string): Route {
    if (route.startsWith("https://")) return Route.webhook(route);
    return Route.channel(route);
  },
};

export class SlackRefused extends Error {
  constructor(message: string) {
    super(message);
  }
}

export async function send(route: Route, message: Message): Promise<void> {
  const body = message.checked();
  if (route.kind === "webhook") return postWebhook(route.url, body);
  return postMessage(route.channel, route.token, body);
}

async function postMessage(channel: string, token: string | undefined, body: Record<string, unknown>): Promise<void> {
  const config = Context.expect("laravel::slack::send()").app().config.slack!;
  const bot = token ?? config.botToken;
  if (bot === undefined || bot.length === 0) {
    throw new Error("the Slack route has no bot token; set `SLACK_BOT_TOKEN` or give the route a token");
  }
  const payload = { ...body, channel };
  let response;
  try {
    response = await post("https://slack.com/api/chat.postMessage")
      .token(bot)
      .json(payload)
      .timeout(config.timeoutMs)
      .send();
  } catch (error) {
    throw new Error("couldn't send the message to Slack", { cause: error });
  }
  if (!response.successful()) {
    throw new Error(`Slack refused the message with HTTP ${response.status()}`);
  }
  const reply = response.json<{ ok: boolean; error?: string }>();
  if (!reply.ok && reply.error) {
    const reason = `Slack refused the message: ${reply.error}`;
    if (transient(reply.error)) throw new Error(`Slack couldn't post the message: ${reply.error}`);
    throw new SlackRefused(reason);
  }
}

async function postWebhook(url: string, body: Record<string, unknown>): Promise<void> {
  const config = Context.expect("laravel::slack::send()").app().config.slack!;
  let response;
  try {
    response = await post(url).json(body).timeout(config.timeoutMs).send();
  } catch {
    throw new Error("couldn't send the message to Slack's webhook: no response arrived");
  }
  if (response.successful()) return;
  const status = response.status();
  const reason = `Slack's webhook refused the message with HTTP ${status}: ${response.text()}`;
  if (isPermanentStatus(status)) throw new SlackRefused(reason);
  throw new Error(reason);
}

function transient(error: string): boolean {
  return ["ratelimited", "rate_limited", "internal_error", "fatal_error", "service_unavailable", "request_timeout"]
    .includes(error);
}