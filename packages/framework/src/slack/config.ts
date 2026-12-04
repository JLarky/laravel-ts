/**
 * `laravel-rust-core-0.1.4/src/config/slack.rs`.
 */

export interface SlackConfig {
  botToken?: string;
  signingSecret?: string;
  clientId?: string;
  clientSecret?: string;
  timeoutMs: number;
}

export function defaultSlackConfig(): SlackConfig {
  return { timeoutMs: 10_000 };
}

export function slackFromEnv(env: Record<string, string | undefined>): SlackConfig {
  return {
    botToken: env.SLACK_BOT_TOKEN ?? env.SLACK_BOT_USER_OAUTH_TOKEN,
    signingSecret: env.SLACK_SIGNING_SECRET,
    clientId: env.SLACK_CLIENT_ID,
    clientSecret: env.SLACK_CLIENT_SECRET,
    timeoutMs: 10_000,
  };
}