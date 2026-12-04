/**
 * `laravel-rust-notifications-0.1.4/src/slack.rs`.
 */

export { defaultSlackConfig, slackFromEnv, type SlackConfig } from "./config.ts";
export { Markdown, escape, intoMarkdown, mention, link, date, markdown } from "./text.ts";
export {
  Button,
  Confirm,
  Image,
  Section,
  Select,
  UsersSelect,
  blockToJson,
  type Block,
  type Element,
  type ContextElement,
} from "./blocks.ts";
export { Message } from "./message.ts";
export { checkMessageBlocks } from "./check.ts";
export { Route, describeRoute, send, SlackRefused } from "./channel.ts";
export { Interaction, interactions, verifySlackSignature } from "./interaction.ts";
export { authorizeUrl, install, type Installation, type Webhook } from "./install.ts";
export { registerAction, slackAction, actionId, Encoded } from "./action.ts";
import "./interaction.ts";