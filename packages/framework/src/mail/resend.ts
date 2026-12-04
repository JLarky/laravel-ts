/**
 * Resend `POST /emails` (`mail/resend.rs`). Uses the application HTTP client, so `client.fake()` applies.
 * An empty key fails the send, not startup. A template replaces `html` and `text`.
 */

import { post } from "../client/pending.ts";
import { isPermanentStatus } from "../client/error.ts";
import type { Email, SentMessage } from "./email.ts";
import { MailError, fail } from "./error.ts";
import type { Transport } from "./transport.ts";
import type { ResendConfig } from "./config.ts";

/** `resend.rs` `Template`. `NAME` is `resend.template`. */
export class Template {
  readonly optionName = "resend.template";

  readonly id: string;
  readonly variables: Record<string, unknown>;

  constructor(id: string, variables: Record<string, unknown> = {}) {
    this.id = id;
    this.variables = variables;
  }

  static new(id: string): Template {
    return new Template(id);
  }

  variable(key: string, value: unknown): Template {
    return new Template(this.id, { ...this.variables, [key]: value });
  }

  toJSON(): { id: string; variables?: Record<string, unknown> } {
    if (Object.keys(this.variables).length === 0) return { id: this.id };
    return { id: this.id, variables: this.variables };
  }
}

/** `resend.rs` `Topic`. `NAME` is `resend.topic`. */
export class Topic {
  readonly optionName = "resend.topic";

  readonly id: string;

  constructor(id: string) {
    this.id = id;
  }

  static new(id: string): Topic {
    return new Topic(id);
  }

  toJSON(): { id: string } {
    return { id: this.id };
  }
}

export class ResendTransport implements Transport {
  readonly settings: ResendConfig;

  constructor(settings: ResendConfig) {
    this.settings = settings;
  }

  async send(email: Email): Promise<SentMessage> {
    if (this.settings.key === "") {
      throw fail("the Resend mailer has no API key; set `RESEND_API_KEY`");
    }
    const body = await payload(email);
    const endpoint = this.settings.endpoint.replace(/\/+$/, "");
    const response = await post(`${endpoint}/emails`)
      .token(this.settings.key)
      .header("Idempotency-Key", email.id)
      .json(body)
      .timeout(this.settings.timeoutMs)
      .send();
    if (!response.successful()) {
      throw rejection(response.status(), response.text());
    }
    const created = response.json<{ id?: string }>();
    const { SentMessage } = await import("./email.ts");
    return created.id ? new SentMessage(created.id) : new SentMessage();
  }
}

/** Field order follows serde's insertion order (`resend.rs` `payload`). */
export async function payload(email: Email): Promise<Record<string, unknown>> {
  const addresses = (list: { toString(): string }[]) => list.map((address) => address.toString());
  const body: Record<string, unknown> = {
    from: email.from.toString(),
    to: addresses(email.to),
  };
  if (email.cc.length > 0) body.cc = addresses(email.cc);
  if (email.bcc.length > 0) body.bcc = addresses(email.bcc);
  if (email.replyTo.length > 0) body.reply_to = addresses(email.replyTo);
  if (email.subject !== "") body.subject = email.subject;
  if (email.html !== undefined) body.html = email.html;
  if (email.text !== undefined) body.text = email.text;
  if (email.headers.length > 0) {
    const headers: Record<string, string> = {};
    for (const [name, value] of email.headers) headers[name] = value;
    body.headers = headers;
  }
  if (email.tags.length > 0) {
    body.tags = email.tags.map(([name, value]) => ({ name, value }));
  }
  if (email.attachments.length > 0) {
    const attachments = [];
    for (const attachment of email.attachments) {
      const entry: Record<string, unknown> = {
        filename: attachment.fileName(),
        content_type: attachment.mimeType(),
      };
      const url = attachment.url();
      if (url !== undefined) entry.path = url;
      else entry.content = bytesToBase64(await attachment.bytes());
      const contentId = attachment.contentId();
      if (contentId !== undefined) entry.content_id = contentId;
      attachments.push(entry);
    }
    body.attachments = attachments;
  }
  const template = email.option<Template>("resend.template");
  if (template !== undefined) {
    if (email.html !== undefined || email.text !== undefined) {
      throw fail("a Resend template supplies the email's body, so the message can't set `html` or `text`");
    }
    body.template = template.toJSON();
  }
  const topic = email.option<Topic>("resend.topic");
  if (topic !== undefined) body.topic_id = topic.id;
  return body;
}

/** `Resend rejected the email with HTTP 422: ...` (`delivery.rs` `Rejection`). */
export function rejection(status: number, text: string): MailError {
  let message = text;
  try {
    const parsed = JSON.parse(text) as { message?: unknown };
    if (typeof parsed.message === "string") message = parsed.message;
  } catch {
    // The body is not JSON; quote it as text.
  }
  return new MailError(500, `Resend rejected the email with HTTP ${status}: ${message}`, isPermanentStatus(status));
}

function bytesToBase64(data: Uint8Array): string {
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary);
}
