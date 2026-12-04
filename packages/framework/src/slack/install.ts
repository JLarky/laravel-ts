/**
 * `laravel-rust-notifications-0.1.4/src/slack/install.rs`.
 */

import { post } from "../client/pending.ts";
import { Context } from "../foundation/context.ts";

export interface Webhook {
  channelId: string;
  channel: string;
  url: string;
}

export interface Installation {
  botToken: string;
  botUserId: string;
  teamId: string;
  teamName: string;
  scopes: string[];
  webhook?: Webhook;
}

const AUTHORIZE_URL = "https://slack.com/oauth/v2/authorize";
const ACCESS_URL = "https://slack.com/api/oauth.v2.access";

export function authorizeUrl(state: string, scopes: string[]): string {
  const config = Context.expect("slack::authorize_url()").app().config.slack!;
  const clientId = config.clientId?.trim();
  if (clientId === undefined || clientId.length === 0) {
    throw new Error("slack::authorize_url needs your Slack app's client ID; set `SLACK_CLIENT_ID`");
  }
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("scope", scopes.join(","));
  url.searchParams.set("state", state);
  return url.toString();
}

export async function install(code: string): Promise<Installation> {
  const config = Context.expect("slack::install()").app().config.slack!;
  const clientId = config.clientId?.trim();
  const clientSecret = config.clientSecret?.trim();
  if (clientId === undefined || clientId.length === 0 || clientSecret === undefined || clientSecret.length === 0) {
    throw new Error(
      "slack::install needs your Slack app's credentials; set `SLACK_CLIENT_ID` and `SLACK_CLIENT_SECRET`",
    );
  }
  let response;
  try {
    response = await post(ACCESS_URL)
      .form([
        ["code", code],
        ["client_id", clientId],
        ["client_secret", clientSecret],
      ])
      .timeout(config.timeoutMs)
      .send();
  } catch (error) {
    throw new Error("couldn't reach Slack to install the app", { cause: error });
  }
  if (!response.successful()) {
    throw new Error(`Slack refused the installation with HTTP ${response.status()}`);
  }
  let answer: {
    ok: boolean;
    error?: string;
    access_token?: string;
    scope?: string;
    bot_user_id?: string;
    team?: { id?: string; name?: string };
    incoming_webhook?: { channel_id?: string; channel?: string; url?: string };
  };
  try {
    answer = response.json();
  } catch (error) {
    throw new Error("Slack's answer doesn't decode", { cause: error });
  }
  if (!answer.ok) {
    const reason =
      answer.error && answer.error.length > 0
        ? `Slack refused the installation: ${answer.error}`
        : "Slack refused the installation";
    throw new Error(reason);
  }
  if (!answer.access_token) throw new Error("Slack's answer had no `access_token`");
  const scopes = (answer.scope ?? "").split(",").filter((scope) => scope.length > 0);
  const webhook = answer.incoming_webhook
    ? {
        channelId: answer.incoming_webhook.channel_id ?? "",
        channel: answer.incoming_webhook.channel ?? "",
        url: answer.incoming_webhook.url ?? "",
      }
    : undefined;
  return {
    botToken: answer.access_token,
    botUserId: answer.bot_user_id ?? "",
    teamId: answer.team?.id ?? "",
    teamName: answer.team?.name ?? "",
    scopes,
    webhook,
  };
}