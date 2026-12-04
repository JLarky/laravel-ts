/**
 * One channel's message for one notifiable, built before anything is sent
 * (`notification.rs` `sealed::Prepared`).
 */

import type { Rendered as RenderedMail } from "../mail/pending.ts";
import type { Rendered as RenderedSms } from "../sms/pending.ts";
import type { PackageChannel } from "./channel.ts";

export type Prepared =
  | { kind: "mail"; rendered: RenderedMail }
  | { kind: "sms"; rendered: RenderedSms }
  | { kind: "package"; channel: PackageChannel; route: unknown; message: unknown };

export interface PreparedDelivery {
  /** Where each listed channel reaches the notifiable, including channels that were not selected. */
  routes: unknown[];
  messages: Prepared[];
}
