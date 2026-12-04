/**
 * `laravel-rust-notifications-0.1.4/src/mail/message.rs`.
 * Builder methods don't fail. Rendering checks addresses, headers, tags, and attachments.
 */

import type { View } from "../view/index.ts";
import { renderTemplate } from "../view/index.ts";
import { Context } from "../foundation/context.ts";
import { Address, checkAddress, intoAddresses, type Recipients } from "./address.ts";
import { ATTACHMENT_LIMIT, Attachment, tooLarge } from "./attachment.ts";
import { checkLine, checkToken, fail } from "./error.ts";
import { fromHtml } from "./text.ts";

/**
 * A type that builds a {@link Message}. Notifications can implement this and hand it to `mail.send`
 * (`message.rs` `Mailable`). `build` runs in the sender's context, once, when the email is sent or queued.
 */
export interface Mailable {
  build(): Message;
}

/** The display name queued jobs and the fake use. `Message` says `laravel::mail::Message`. */
export function mailableName(mailable: Mailable): string {
  const own = (mailable as { mailName?: string }).mailName;
  if (own) return own;
  const ctor = mailable.constructor as { mailName?: string; name: string };
  return ctor.mailName ?? ctor.name ?? "Mailable";
}

export interface Envelope {
  to: Address[];
  cc: Address[];
  bcc: Address[];
}

export function emptyEnvelope(): Envelope {
  return { to: [], cc: [], bcc: [] };
}

type BodyKind =
  | { kind: "view"; view: View }
  | { kind: "text"; text: string }
  | { kind: "text-version"; view: View };

class Body {
  readonly kind: BodyKind;

  constructor(kind: BodyKind) {
    this.kind = kind;
  }

  static isGenerated(body: Body | undefined): boolean {
    return body?.kind.kind === "text-version";
  }
}

export interface StoredOption {
  name: string;
  value: unknown;
}

const RESERVED_HEADERS = new Set([
  "bcc", "cc", "content-transfer-encoding", "content-type", "date", "from",
  "message-id", "mime-version", "reply-to", "sender", "subject", "to",
]);

/**
 * The sender, recipients, subject, bodies, and attachments before rendering (`message.rs` `Message`).
 * A send needs at least one recipient. The sender defaults to `MAIL_FROM_ADDRESS`.
 */
export class Message implements Mailable {
  static readonly mailName = "laravel::mail::Message";

  #from?: Address;
  #replyTo: Address[] = [];
  #to: Address[] = [];
  #cc: Address[] = [];
  #bcc: Address[] = [];
  #subject?: string;
  #html?: Body;
  #text?: Body;
  #attachments: Attachment[] = [];
  #headers: [string, string][] = [];
  #tags: [string, string][] = [];
  #options: StoredOption[] = [];

  static new(): Message {
    return new Message();
  }

  build(): Message {
    return this;
  }

  from(address: Address | string | readonly [string, string]): this {
    if (address instanceof Address) this.#from = address;
    else if (typeof address === "string") this.#from = new Address(address);
    else this.#from = new Address(address[0], address[1]);
    return this;
  }

  replyTo(recipients: Recipients): this {
    this.#replyTo.push(...intoAddresses(recipients));
    return this;
  }

  to(recipients: Recipients): this {
    this.#to.push(...intoAddresses(recipients));
    return this;
  }

  cc(recipients: Recipients): this {
    this.#cc.push(...intoAddresses(recipients));
    return this;
  }

  bcc(recipients: Recipients): this {
    this.#bcc.push(...intoAddresses(recipients));
    return this;
  }

  subject(subject: string): this {
    this.#subject = subject;
    return this;
  }

  html(body: View | string): this {
    this.#html = new Body(typeof body === "string" ? { kind: "text", text: body } : { kind: "view", view: body });
    return this;
  }

  /** A view passed here is not HTML-escaped (`message.rs` `text`). */
  text(body: View | string): this {
    this.#text = new Body(typeof body === "string" ? { kind: "text", text: body } : { kind: "view", view: body });
    return this;
  }

  /**
   * HTML from the view, and a text body generated from a second render unless `text` was set
   * (`message.rs` `view`). The second render sets `mail_text`.
   */
  view(view: View): this {
    if (this.#text === undefined || Body.isGenerated(this.#text)) {
      this.#text = new Body({ kind: "text-version", view });
    }
    this.#html = new Body({ kind: "view", view });
    return this;
  }

  attach(attachment: Attachment): this {
    this.#attachments.push(attachment);
    return this;
  }

  embed(contentId: string, image: Attachment): this {
    this.#attachments.push(image.inline(contentId));
    return this;
  }

  header(name: string, value: string): this {
    this.#headers.push([name, value]);
    return this;
  }

  tag(name: string, value: string): this {
    this.#tags.push([name, value]);
    return this;
  }

  /** A transport option, stored under its name (`message.rs` `with`). A Resend template passes itself. */
  with(option: StoredOption | { optionName: string }): this {
    if ("optionName" in option) this.#options.push({ name: option.optionName, value: option });
    else this.#options.push(option);
    return this;
  }

  /** Render and check, producing the email transports receive (`message.rs` `render`). */
  render(envelope: Envelope, id: string, defaultFrom: Address): import("./email.ts").Email {
    const to = [...this.#to, ...envelope.to];
    const cc = [...this.#cc, ...envelope.cc];
    const bcc = [...this.#bcc, ...envelope.bcc];
    const from = (this.#from ?? defaultFrom).intoAscii();
    const subject = this.#subject ?? "";
    checkAddress(from, "sender");
    for (const address of this.#replyTo) checkAddress(address, "reply-to");
    for (const address of [...to, ...cc, ...bcc]) checkAddress(address, "recipient");
    checkLine(subject, "the subject");
    checkHeaders(this.#headers);
    for (const [name, value] of this.#tags) {
      checkToken(name, "a tag name");
      checkToken(value, `the \`${name}\` tag's value`);
    }
    checkAttachments(this.#attachments);
    const { Email } = requireEmail();
    return new Email({
      id,
      from,
      replyTo: this.#replyTo.map((address) => address.intoAscii()),
      to: to.map((address) => address.intoAscii()),
      cc: cc.map((address) => address.intoAscii()),
      bcc: bcc.map((address) => address.intoAscii()),
      subject,
      html: this.#html === undefined ? undefined : renderBody(this.#html, false),
      text: this.#text === undefined ? undefined : renderBody(this.#text, true),
      attachments: this.#attachments,
      headers: this.#headers,
      tags: this.#tags,
      options: this.#options,
    });
  }

  /** Preview as an HTTP response (`message.rs` `IntoResponse`). */
  toResponse(): Response {
    try {
      const { render } = requirePending();
      return render(this).toResponse();
    } catch (error) {
      const status = error instanceof Error && "status" in error && typeof error.status === "number" ? error.status : 500;
      const message = error instanceof Error ? error.message : String(error);
      return new Response(message, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
  }
}

function renderBody(body: Body, text: boolean): string {
  if (body.kind.kind === "text") return body.kind.text;
  const context = Context.expect("laravel::mail view");
  const config = context.config();
  const rendered = renderTemplate(body.kind.view.name, body.kind.view.data, {
    autoescape: text ? body.kind.kind !== "view" : true,
    mailText: body.kind.kind === "text-version",
    basePath: config.basePath ?? ".",
    appName: config.name ?? config.mail?.from.name ?? "Laravel",
    appUrl: config.url,
    logo: config.mail?.logo,
  });
  if (body.kind.kind === "text-version") return fromHtml(rendered);
  return rendered;
}

function checkHeaders(headers: [string, string][]): void {
  for (const [name, value] of headers) {
    const valid = name.length > 0 && [...name].every((char) => {
      const code = char.charCodeAt(0);
      return code > 0x20 && code < 0x7f && char !== ":";
    });
    if (!valid) {
      throw fail(`the header name \`${name}\` must be printable ASCII without spaces or colons`);
    }
    if (RESERVED_HEADERS.has(name.toLowerCase())) {
      throw fail(`the \`${name}\` header comes from the message's own fields, so it can't be set as a header`);
    }
    checkLine(value, `the \`${name}\` header`);
  }
}

function checkAttachments(attachments: readonly Attachment[]): void {
  const ids = new Set<string>();
  let held = 0;
  for (const attachment of attachments) {
    attachment.check();
    held += attachment.heldSize();
    if (held > ATTACHMENT_LIMIT) throw tooLarge(attachment.fileName());
    const id = attachment.contentId();
    if (id !== undefined) {
      if (ids.has(id)) throw fail(`the content ID \`${id}\` is used by more than one inline image`);
      ids.add(id);
    }
  }
}

function requireEmail(): typeof import("./email.ts") {
  return importEmail;
}

function requirePending(): typeof import("./pending.ts") {
  return importPending;
}

import * as importEmail from "./email.ts";
import * as importPending from "./pending.ts";
