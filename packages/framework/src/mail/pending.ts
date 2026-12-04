/**
 * `laravel-rust-notifications-0.1.4/src/mail/pending.rs`.
 * `send` waits for the provider. `queue` renders now and dispatches `DeliverMail`, waiting for the
 * current transaction to commit. `sendBackground` renders before it returns; the provider runs later.
 * A fake records a background send immediately, and a queued send when the commit happens.
 */

import { holdingAfterCommit, afterCommit } from "../db/after-commit.ts";
import { Context } from "../foundation/context.ts";
import { queueFromEnv, validateQueueConfig } from "../queue/config.ts";
import { dispatch } from "../queue/dispatch.ts";
import { Fakes } from "../queue/fake.ts";
import { registeredJobs } from "../queue/job.ts";
import { QueueManager } from "../queue/manager.ts";
import { uuid7 } from "../queue/uuid.ts";
import { intoAddresses, type Recipients } from "./address.ts";
import { readFiles } from "./attachment.ts";
import { DeliverMail } from "./deliver.ts";
import { fail } from "./error.ts";
import type { Email, SentMessage } from "./email.ts";
import { MailManager } from "./manager.ts";
import { emptyEnvelope, mailableName, type Envelope, type Mailable } from "./message.ts";

export class PendingMail {
  #mailer?: string;
  readonly #envelope: Envelope = emptyEnvelope();

  to(recipients: Recipients): this {
    this.#envelope.to.push(...intoAddresses(recipients));
    return this;
  }

  cc(recipients: Recipients): this {
    this.#envelope.cc.push(...intoAddresses(recipients));
    return this;
  }

  bcc(recipients: Recipients): this {
    this.#envelope.bcc.push(...intoAddresses(recipients));
    return this;
  }

  mailer(name: string): this {
    this.#mailer = name;
    return this;
  }

  send(mailable: Mailable): Promise<SentMessage> {
    try {
      return this.#render(mailable).send();
    } catch (error) {
      return Promise.reject(error);
    }
  }

  queue(mailable: Mailable): PendingQueue {
    return new PendingQueue(this, mailable);
  }

  /**
   * Render now, then send after this call returns. Inside a transaction the send waits for commit
   * (`pending.rs` `send_background`). A fake records the send before this returns, or on commit.
   */
  sendBackground(mailable: Mailable): void {
    const context = Context.expect("laravel::mail::send_background()");
    const rendered = this.#render(mailable);
    // A fake records before this returns. A real send starts on a later turn (`pending.rs` `send_background`).
    const start = (): Promise<SentMessage> | undefined => {
      const recording = MailManager.of(context).activeFake();
      if (recording) {
        recording.items.push({
          mailable: rendered.mailable,
          mailer: rendered.mailerName,
          email: rendered.email,
          delivery: { kind: "sent" },
        });
        return undefined;
      }
      return rendered.send();
    };
    if (holdingAfterCommit()) {
      void afterCommit(() => {
        void start();
      });
      return;
    }
    if (MailManager.of(context).activeFake()) {
      start();
      return;
    }
    void Promise.resolve().then(() => context.scope(() => start()));
  }

  /** Render without requiring a recipient (`mail.rs` `render`). */
  render(mailable: Mailable): Email {
    return renderMailable(mailable, this.#envelope);
  }

  /** Render and require a recipient. `PendingQueue` calls this when it is awaited. */
  renderChecked(mailable: Mailable): Rendered {
    return this.#render(mailable);
  }

  #render(mailable: Mailable): Rendered {
    const context = Context.expect("laravel::mail");
    const manager = MailManager.of(context);
    const mailer = manager.mailer(this.#mailer);
    const email = renderMailable(mailable, this.#envelope);
    if (email.recipientCount() === 0) throw fail("the email has no recipients");
    return new Rendered(mailer.name, mailable, email);
  }
}

/** A rendered email that can be sent or queued (`notification.rs` prepares mail before any send). */
export class Rendered {
  readonly mailerName: string;
  readonly mailable: Mailable;
  readonly email: Email;

  constructor(mailerName: string, mailable: Mailable, email: Email) {
    this.mailerName = mailerName;
    this.mailable = mailable;
    this.email = email;
  }

  async send(): Promise<SentMessage> {
    const manager = MailManager.of();
    const recording = manager.activeFake();
    if (recording) {
      await readFiles(this.email.attachments);
      recording.items.push({ mailable: this.mailable, mailer: this.mailerName, email: this.email, delivery: { kind: "sent" } });
      const { SentMessage } = await import("./email.ts");
      return new SentMessage();
    }
    return manager.mailer(this.mailerName).deliver(this.email);
  }

  /**
   * Queue this email. `displayName` is the notification when mail is only the channel
   * (`notification.rs` `Prepared::queue`).
   */
  async queue(placement: { connection?: string; queue?: string; delayMs?: number }, displayName?: string): Promise<void> {
    const manager = MailManager.of();
    const routed = route(placement);
    const recording = manager.activeFake();
    if (recording) {
      await readFiles(this.email.attachments);
      const item = {
        mailable: this.mailable,
        mailer: this.mailerName,
        email: this.email,
        delivery: {
          kind: "queued" as const,
          connection: routed.connection,
          queue: routed.queue,
          delayMs: placement.delayMs ?? 0,
        },
      };
      await afterCommit(() => {
        recording.items.push(item);
      });
      return;
    }
    const encrypted = this.email.encrypt();
    const pending = dispatch(new DeliverMail(this.mailerName, encrypted))
      .onConnection(routed.connection)
      .onQueue(routed.queue)
      .displayName(displayName ?? mailableName(this.mailable));
    if (placement.delayMs !== undefined && placement.delayMs > 0) pending.delay(placement.delayMs);
    await pending.send();
  }
}

export class PendingQueue {
  #connection?: string;
  #queue?: string;
  #delayMs?: number;

  readonly mail: PendingMail;
  readonly mailable: Mailable;

  constructor(mail: PendingMail, mailable: Mailable) {
    this.mail = mail;
    this.mailable = mailable;
  }

  onConnection(connection: string): this {
    this.#connection = connection;
    return this;
  }

  onQueue(queue: string): this {
    this.#queue = queue;
    return this;
  }

  /** Delay in milliseconds. Ten minutes is `600_000`. */
  delay(delayMs: number): this {
    this.#delayMs = delayMs;
    return this;
  }

  then<TResult1 = void, TResult2 = never>(
    onfulfilled?: ((value: void) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.#run().then(onfulfilled, onrejected);
  }

  async #run(): Promise<void> {
    const rendered = this.mail.renderChecked(this.mailable);
    await rendered.queue({ connection: this.#connection, queue: this.#queue, delayMs: this.#delayMs });
  }
}

export function to(recipients: Recipients): PendingMail {
  return new PendingMail().to(recipients);
}

export function mailer(name: string): PendingMail {
  return new PendingMail().mailer(name);
}

export function send(mailable: Mailable): Promise<SentMessage> {
  return new PendingMail().send(mailable);
}

export function queue(mailable: Mailable): PendingQueue {
  return new PendingMail().queue(mailable);
}

export function sendBackground(mailable: Mailable): void {
  new PendingMail().sendBackground(mailable);
}

/** Render for a preview or a test. Zero recipients are allowed (`pending.rs` `render`). */
export function render(mailable: Mailable): Email {
  return renderMailable(mailable, emptyEnvelope());
}

export function renderMailable(mailable: Mailable, envelope: Envelope): Email {
  const context = Context.expect("laravel::mail::render()");
  const id = uuid7();
  return mailable.build().render(envelope, id, MailManager.of(context).from());
}

/** Render `mailable` addressed to `recipients`, without sending (`notification.rs` mail `prepare`). */
export function renderAddressed(recipients: Recipients, mailable: Mailable): Rendered {
  return new PendingMail().to(recipients).renderChecked(mailable);
}

/** Connection and queue a notification's mail channel would use (`mail.rs` `queue_placement`). */
export function mailQueuePlacement(placement: { connection?: string; queue?: string }): { connection: string; queue: string } {
  return route(placement);
}

/** Create the queue manager the way a queued email does, if nothing else has. */
export function ensureMailQueue(): QueueManager {
  return ensureQueue();
}

function route(placement: { connection?: string; queue?: string }): { connection: string; queue: string } {
  const context = Context.expect("laravel::mail");
  const mail = MailManager.of(context).config;
  return ensureQueue().route(placement.connection ?? mail.queueConnection, placement.queue ?? mail.queue);
}

function ensureQueue(): QueueManager {
  const context = Context.expect("laravel::mail");
  const existing = context.services().built(QueueManager);
  if (existing) return existing;
  const config = context.config().queue ?? queueFromEnv();
  validateQueueConfig(config, registeredJobs());
  const manager = new QueueManager(config, context.services(), context.config().env === "testing", new Fakes());
  context.services().instance(QueueManager, manager);
  return manager;
}
