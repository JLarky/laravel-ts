/**
 * `@laravel-ts/framework/mail` — the mail port of `laravel-rust-notifications` `mail` plus
 * `laravel-rust` `mail` and `config/mail.rs`.
 *
 * `Mail.to().send()`, `.queue()`, and `.sendBackground()` render a {@link Mailable} and hand the
 * {@link Email} to a transport. Views are the `view` export. On Workers, shipped `laravel::` mail
 * templates render; an application view file fails with a clear error (`view/loader.ts`).
 *
 * Not ported: the `Mailable` derive macro, and Markdown mail beyond the shipped components. SMS,
 * Slack, and notifications are their own modules. SES is always available (there is no `ses` feature flag).
 */

export { Address, intoAddress, intoAddresses, type AddressLike, type Recipients } from "./address.ts";
export { Attachment, ATTACHMENT_LIMIT, type UploadSource } from "./attachment.ts";
export {
  customMailer,
  failover,
  mailFromEnv,
  resend,
  ses,
  type CustomMailerConfig,
  type FailoverConfig,
  type LogConfig,
  type MailConfig,
  type MailEnv,
  type MailerConfig,
  type MailFrom,
  type ResendConfig,
  type SesConfig,
  type SesCredentials,
} from "./config.ts";
export { MailDrivers, MailerDefinition, type MailFactory } from "./drivers.ts";
export { Email, SentMessage } from "./email.ts";
export { MailError, isMailError } from "./error.ts";
export { MailFake, QueuedEmail, SentEmail, fake } from "./fake.ts";
export { MailManager, bootMail, prepareMail } from "./manager.ts";
export { Message, mailableName, type Mailable } from "./message.ts";
export { PendingMail, PendingQueue, mailer, queue, render, send, sendBackground, to } from "./pending.ts";
export { Template, Topic } from "./resend.ts";
export { fromHtml } from "./text.ts";
export type { Transport } from "./transport.ts";

import { to as toRecipients } from "./pending.ts";

/** `mail::to`. */
export const Mail = { to: toRecipients };
