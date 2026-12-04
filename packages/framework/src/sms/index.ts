/**
 * `laravel-rust-notifications-0.1.4/src/sms.rs` and `laravel-rust-0.1.4/src/sms.rs`.
 */

import type { AppConfig } from "../foundation/config.ts";
import type { QueueConfig } from "../queue/config.ts";
import { defaultSmsConfig, smsFromEnv, type SmsConfig } from "./config.ts";
export { defaultSmsConfig, smsFromEnv, telnyxSender, senderConfig, type SmsConfig, type TelnyxSender } from "./config.ts";
export { PhoneNumber, Message, Sms, SentSms, phoneNumber } from "./message.ts";
export { fake, SmsFake, QueuedSms, type Delivery } from "./fake.ts";
export { PendingSms, PendingSend, PendingQueue, Placement } from "./pending.ts";
export { deliverJob } from "./deliver.ts";
import "./deliver.ts";
import { phoneNumber, type PhoneNumber } from "./message.ts";
import { PendingSms } from "./pending.ts";

export function to(number: string | PhoneNumber): PendingSms {
  return new PendingSms(phoneNumber(number));
}

/** `sms.rs:43` startup validation. */
export function validateSms(config: AppConfig, queue?: QueueConfig): string | undefined {
  const sms = config.sms ?? defaultSmsConfig();
  if (sms.senders[sms.default] === undefined) {
    return `default SMS sender \`${sms.default}\` isn't defined`;
  }
  const connection = sms.queueConnection;
  if (connection !== undefined && queue !== undefined && queue.connections[connection] === undefined) {
    return `SMS queue connection \`${connection}\` isn't configured`;
  }
  return undefined;
}

export function smsConfigFromApp(config: AppConfig): SmsConfig {
  return config.sms ?? defaultSmsConfig();
}