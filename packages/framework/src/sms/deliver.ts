/**
 * `laravel-rust-notifications-0.1.4/src/sms.rs` (`deliver`, `log`).
 */

import { Encrypter } from "../crypt/encrypter.ts";
import { Context } from "../foundation/context.ts";
import type { SenderConfig, TelnyxSender } from "./config.ts";
import { senderConfig } from "./config.ts";
import { SentSms, Sms } from "./message.ts";
import { activeFake } from "./fake.ts";
import { sendTelnyx, SmsRejection } from "./telnyx.ts";
import { job } from "../queue/job.ts";
import type { Attempt } from "../queue/attempt.ts";

export async function deliver(senderName: string, sender: SenderConfig, sms: Sms): Promise<SentSms> {
  if (sender.kind === "log") return log(sms);
  return sendTelnyx(sender, sms);
}

function log(_sms: Sms): SentSms {
  return new SentSms();
}

export function deliveryRefused(error: unknown): boolean {
  return error instanceof SmsRejection && error.refused;
}

class DeliverJob {
  sender = "";
  sms = "";
}

export const deliverJob = job(DeliverJob, {
  name: "laravel.sms.deliver.v1",
  tries: 3,
  backoffMs: [10_000, 60_000],
  async handle(instance, attempt: Attempt) {
    const context = Context.expect("laravel.sms.deliver.v1");
    const encrypter = context.app().encrypter;
    if (!(encrypter instanceof Encrypter)) throw new Error("the application has no key");
    const sms = Sms.decrypt(instance.sms, encrypter);
    const config = context.app().config.sms!;
    const sender = senderConfig(config, instance.sender);
    try {
      await deliver(instance.sender, sender, sms);
    } catch (error) {
      if (deliveryRefused(error)) {
        attempt.fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      throw error;
    }
  },
});

export async function sendRendered(
  senderName: string,
  sms: Sms,
): Promise<SentSms> {
  const recording = activeFake();
  if (recording !== undefined) {
    recording.record(senderName, { kind: "sent", sms });
    return new SentSms();
  }
  const config = Context.expect("laravel::sms::send()").app().config.sms!;
  const sender = senderConfig(config, senderName);
  return deliver(senderName, sender, sms);
}