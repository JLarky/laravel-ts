/**
 * The queued delivery job (`pending.rs` `Deliver`). Name `laravel.mail.deliver.v1`.
 * Three tries: the second 10 seconds later, the third a minute after that (`queue/delivery.rs`).
 * A permanent `MailError` fails the job. Anything else is thrown so the worker retries.
 * `displayName` is the mailable, so failed-job output shows `laravel::mail::` rather than the job name.
 */

import type { Attempt } from "../queue/attempt.ts";
import { job } from "../queue/job.ts";
import { isMailError } from "./error.ts";
import { Email } from "./email.ts";
import { MailManager } from "./manager.ts";

export class DeliverMail {
  mailer: string;
  email: string;

  constructor(mailer: string, email: string) {
    this.mailer = mailer;
    this.email = email;
  }
}

export const deliverJob = job(DeliverMail, {
  name: "laravel.mail.deliver.v1",
  tries: 3,
  backoffMs: [10_000, 60_000],
  async handle(instance, attempt: Attempt) {
    const email = Email.decrypt(instance.email);
    try {
      await MailManager.of().mailer(instance.mailer).deliver(email);
    } catch (error) {
      if (isMailError(error) && error.permanent) {
        attempt.fail(error);
        return;
      }
      throw error;
    }
  },
});
