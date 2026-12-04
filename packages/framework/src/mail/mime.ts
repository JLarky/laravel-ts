/**
 * RFC 5322 for `Email.toMime` (`email.rs`, built there with `mail_builder`).
 * No `Bcc` header. Inline images sit in `multipart/related` with the HTML. Without HTML they are
 * ordinary attachments. ASCII text is 7bit so the body stays readable. A non-ASCII subject is
 * `=?utf-8?B?...?=`. Display names are quoted (`From: "Acme" <orders@acme.test>`).
 */

import type { Address } from "./address.ts";
import type { Attachment } from "./attachment.ts";
import type { Email } from "./email.ts";

const encoder = new TextEncoder();

export function toMime(email: Email, loaded: { attachment: Attachment; bytes: Uint8Array }[]): Uint8Array {
  const domain = email.from.email.split("@").at(-1) || "localhost";
  const lines: string[] = [];
  lines.push(`Message-ID: <${email.id}@${domain}>`);
  lines.push(`Date: ${new Date().toUTCString()}`);
  lines.push(`From: ${mimeAddress(email.from, true)}`);
  if (email.to.length > 0) lines.push(`To: ${email.to.map((address) => mimeAddress(address, false)).join(", ")}`);
  if (email.cc.length > 0) lines.push(`Cc: ${email.cc.map((address) => mimeAddress(address, false)).join(", ")}`);
  if (email.replyTo.length > 0) lines.push(`Reply-To: ${email.replyTo.map((address) => mimeAddress(address, false)).join(", ")}`);
  lines.push(`Subject: ${encodeSubject(email.subject)}`);
  lines.push("MIME-Version: 1.0");
  for (const [name, value] of email.headers) lines.push(`${name}: ${value}`);

  const inline = email.html !== undefined
    ? loaded.filter((part) => part.attachment.contentId() !== undefined)
    : [];
  const attached = loaded.filter((part) => !inline.includes(part));
  const body = mimeBody(email, inline);
  const root = attached.length === 0 ? body : mixed(body, attached);
  lines.push(`Content-Type: ${root.type}`);
  if (root.encoding) lines.push(`Content-Transfer-Encoding: ${root.encoding}`);
  lines.push("");
  lines.push(root.body);
  return encoder.encode(lines.join("\r\n"));
}

function mimeAddress(address: Address, quoteName: boolean): string {
  if (address.name === undefined || address.name === "") return `<${address.email}>`;
  // Non-ASCII display names go out as RFC 2047 encoded words, as mail-builder writes them.
  if (!isAscii(address.name)) return `${encodedWord(address.name)} <${address.email}>`;
  const escaped = address.name.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  if (quoteName) return `"${escaped}" <${address.email}>`;
  const plain = [...address.name].every((char) => /[A-Za-z0-9 !#$%&'*+\-/=?^_`{|}~]/.test(char));
  return plain ? `${address.name} <${address.email}>` : `"${escaped}" <${address.email}>`;
}

function isAscii(value: string): boolean {
  return [...value].every((char) => char.charCodeAt(0) < 128);
}

function encodedWord(value: string): string {
  return `=?utf-8?B?${bytesToBase64(encoder.encode(value))}?=`;
}

/** A `filename` parameter: a quoted string when ASCII, RFC 2231 `filename*` otherwise. */
function filenameParameter(name: string): string {
  if (!isAscii(name)) {
    const encoded = [...encoder.encode(name)].map((byte) =>
      /[A-Za-z0-9!#$&+\-.^_`|~]/.test(String.fromCharCode(byte)) ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`,
    ).join("");
    return `filename*=utf-8''${encoded}`;
  }
  return `filename="${name.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function encodeSubject(subject: string): string {
  return isAscii(subject) ? subject : encodedWord(subject);
}

interface Part {
  type: string;
  encoding?: string;
  body: string;
}

function mimeBody(email: Email, inline: { attachment: Attachment; bytes: Uint8Array }[]): Part {
  const html = email.html === undefined ? undefined : inline.length === 0
    ? textPart("text/html; charset=utf-8", email.html)
    : related(textPart("text/html; charset=utf-8", email.html), inline);
  const text = email.text === undefined ? undefined : textPart("text/plain; charset=utf-8", email.text);
  if (text && html) return alternative(text, html);
  if (text) return text;
  if (html) return html;
  return textPart("text/plain; charset=utf-8", "");
}

function textPart(type: string, text: string): Part {
  const ascii = [...text].every((char) => char.charCodeAt(0) < 128);
  if (ascii) return { type, encoding: "7bit", body: text };
  return { type, encoding: "base64", body: wrap(bytesToBase64(encoder.encode(text))) };
}

function alternative(text: Part, html: Part): Part {
  const boundary = boundaryOf();
  return {
    type: `multipart/alternative; boundary="${boundary}"`,
    body: [partBlock(boundary, text), partBlock(boundary, html), `--${boundary}--`].join("\r\n"),
  };
}

function related(html: Part, inline: { attachment: Attachment; bytes: Uint8Array }[]): Part {
  const boundary = boundaryOf();
  const blocks = [partBlock(boundary, html)];
  for (const image of inline) {
    blocks.push(partBlock(boundary, binaryPart(image, true)));
  }
  blocks.push(`--${boundary}--`);
  return { type: `multipart/related; boundary="${boundary}"`, body: blocks.join("\r\n") };
}

function mixed(body: Part, attached: { attachment: Attachment; bytes: Uint8Array }[]): Part {
  const boundary = boundaryOf();
  const blocks = [partBlock(boundary, body)];
  for (const file of attached) blocks.push(partBlock(boundary, binaryPart(file, false)));
  blocks.push(`--${boundary}--`);
  return { type: `multipart/mixed; boundary="${boundary}"`, body: blocks.join("\r\n") };
}

function binaryPart(file: { attachment: Attachment; bytes: Uint8Array }, inline: boolean): Part {
  const id = file.attachment.contentId();
  const disposition = inline
    ? `inline; ${filenameParameter(file.attachment.fileName())}`
    : `attachment; ${filenameParameter(file.attachment.fileName())}`;
  const headers = [
    `Content-Type: ${file.attachment.mimeType()}`,
    "Content-Transfer-Encoding: base64",
    `Content-Disposition: ${disposition}`,
  ];
  if (id !== undefined) headers.push(`Content-ID: <${id}>`);
  return { type: headers[0]!.slice("Content-Type: ".length), encoding: "base64", body: `${headers.slice(1).join("\r\n")}\r\n\r\n${wrap(bytesToBase64(file.bytes))}` };
}

function partBlock(boundary: string, part: Part): string {
  const headers = [`--${boundary}`, `Content-Type: ${part.type}`];
  if (part.encoding && !part.body.startsWith("Content-")) headers.push(`Content-Transfer-Encoding: ${part.encoding}`);
  return `${headers.join("\r\n")}\r\n\r\n${part.body}`;
}

function boundaryOf(): string {
  return `laravel_${crypto.randomUUID().replaceAll("-", "")}`;
}

function wrap(value: string): string {
  return value.replace(/(.{76})/g, "$1\r\n").replace(/\r\n$/, "");
}

function bytesToBase64(data: Uint8Array): string {
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary);
}
