/**
 * `@laravel-ts/framework/notification` — `laravel-rust-notifications` `notification.rs`,
 * `notification/fake.rs`, and `notification/slack.rs`.
 *
 * `to(notifiables).send(notification)` and `.queue(notification)` deliver on the channels the
 * notification selects. Mail, SMS, and Slack use the existing modules. `defineChannel` adds a
 * package channel and its encrypted delivery job. `fake()` records notifications instead of
 * sending them.
 *
 * Not ported: `#[notification]` (a class lists `static channels` and implements `mail` / `sms` /
 * `slack` / `message`), `Notifiables` for `Authenticated` and `HasMany`, and relationship rows
 * as notifiables (`tests/notifications.rs` `loaded_relationships_work_directly_as_notifiables`).
 */

export { Mail, Sms, Selected, defineChannel, type BuiltinChannel, type ChannelToken, type PackageChannel, type ChannelSpec } from "./channel.ts";
export { Slack } from "./slack.ts";
export { fake, NotificationFake, SentNotification } from "./fake.ts";
export { to, PendingNotification, PendingSend, PendingQueue } from "./prepare.ts";
export type { ReceivesMail, ReceivesSms, ReceivesSlack, ReceivesChannel } from "./routes.ts";

import { fake } from "./fake.ts";
import { to } from "./prepare.ts";
import { Mail, Sms } from "./channel.ts";
import { Slack } from "./slack.ts";

/** `Notification::fake` and `notification::to`, grouped the way the Rust facade reads. */
export const Notification = { fake, to, Mail, Sms, Slack };
