/**
 * `laravel-rust-notifications-0.1.4/src/mail/attachment.rs`.
 * In-memory bytes count toward 25 MiB at render. Paths, storage, and URLs are read at send
 * (or by `Email.toMime`) and share that same limit. URL errors name the file, never the URL.
 */

import { createRequire } from "node:module";
import { get } from "../client/pending.ts";
import { AppError } from "../storage/app-error.ts";
import { TooLarge } from "../storage/error.ts";
import { disk, defaultDisk } from "../storage/index.ts";
import { mimeFromPath } from "../storage/mime.ts";
import { Context } from "../foundation/context.ts";
import { checkLine, checkToken, escapeDebug, fail, MailError } from "./error.ts";

/** `attachment.rs` `LIMIT`. */
export const ATTACHMENT_LIMIT = 25 * 1024 * 1024;

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  csv: "text/csv",
  txt: "text/plain",
  html: "text/html",
  json: "application/json",
};

type Source =
  | { kind: "bytes"; data: Uint8Array }
  | { kind: "path"; path: string }
  | { kind: "storage"; disk?: string; path: string }
  | { kind: "url"; url: string };

/** A file on an email (`attachment.rs` `Attachment`). */
export class Attachment {
  #source: Source;
  #name?: string;
  #contentType?: string;
  #contentId?: string;

  private constructor(source: Source) {
    this.#source = source;
  }

  static fromBytes(contents: Uint8Array | string, name: string): Attachment {
    const data = typeof contents === "string" ? new TextEncoder().encode(contents) : contents;
    const attachment = new Attachment({ kind: "bytes", data });
    attachment.#name = name;
    return attachment;
  }

  static fromPath(path: string): Attachment {
    return new Attachment({ kind: "path", path });
  }

  static fromStorage(path: string): Attachment {
    return new Attachment({ kind: "storage", path });
  }

  static fromStorageDisk(diskName: string, path: string): Attachment {
    return new Attachment({ kind: "storage", disk: diskName, path });
  }

  static fromUrl(url: string): Attachment {
    return new Attachment({ kind: "url", url });
  }

  /**
   * Read an upload now. The content type comes from the bytes (via `extension()`, which sniffs),
   * not from the type the browser reported (`attachment.rs` `from_upload`).
   */
  static async fromUpload(file: UploadSource): Promise<Attachment> {
    const name = file.clientName() === "" ? "attachment" : file.clientName();
    if (file.size() > ATTACHMENT_LIMIT) throw tooLarge(name);
    const data = readFileBytes(file.path(), ATTACHMENT_LIMIT, name);
    const attachment = Attachment.fromBytes(data, name);
    const sniffed = mimeForExtension(file.extension());
    return sniffed === undefined ? attachment : attachment.contentType(sniffed);
  }

  name(name: string): this {
    this.#name = name;
    return this;
  }

  contentType(contentType: string): this {
    this.#contentType = contentType;
    return this;
  }

  /** `Message.embed` (`message.rs`). */
  inline(contentId: string): this {
    this.#contentId = contentId;
    return this;
  }

  fileName(): string {
    if (this.#name !== undefined) return this.#name;
    if (this.#source.kind === "bytes") return "attachment";
    if (this.#source.kind === "path") return segment(this.#source.path);
    if (this.#source.kind === "storage") return segment(this.#source.path);
    return segment(this.#source.url.split(/[?#]/)[0] ?? this.#source.url);
  }

  mimeType(): string {
    if (this.#contentType !== undefined) return this.#contentType;
    return mimeFromPath(this.fileName()) ?? mimeForExtension(extensionOf(this.fileName())) ?? "application/octet-stream";
  }

  contentId(): string | undefined {
    return this.#contentId;
  }

  url(): string | undefined {
    return this.#source.kind === "url" ? this.#source.url : undefined;
  }

  heldSize(): number {
    return this.#source.kind === "bytes" ? this.#source.data.byteLength : 0;
  }

  /** `attachment.rs` `check`. */
  check(): void {
    checkLine(this.fileName(), "an attachment's file name");
    checkLine(this.mimeType(), "an attachment's content type");
    if (this.#contentId !== undefined) checkToken(this.#contentId, "an inline image's content ID");
    if (this.#source.kind === "url" && !secureUrl(this.#source.url)) {
      throw fail(`the attachment \`${escapeDebug(this.fileName())}\` must use HTTPS and can't include credentials in its URL`);
    }
  }

  async bytes(): Promise<Uint8Array> {
    let remaining = ATTACHMENT_LIMIT;
    return this.readWithin(remainingBox(remaining));
  }

  /** Read within what's left of the email's limit (`attachment.rs` `read_within`). */
  async readWithin(remaining: { value: number }): Promise<Uint8Array> {
    const data = await this.#read(remaining.value);
    if (data.byteLength > remaining.value) throw tooLarge(this.fileName());
    remaining.value -= data.byteLength;
    return data;
  }

  /** Replace a path or storage file with its bytes (`attachment.rs` `load`). URLs stay URLs. */
  async load(remaining: { value: number }): Promise<void> {
    if (this.url() !== undefined) return;
    const data = await this.readWithin(remaining);
    if (this.#name === undefined) this.#name = this.fileName();
    this.#source = { kind: "bytes", data };
  }

  toJSON(): AttachmentJson {
    return {
      name: this.#name,
      contentType: this.#contentType,
      contentId: this.#contentId,
      source: this.#source.kind === "bytes"
        ? { kind: "bytes", data: bytesToBase64(this.#source.data) }
        : this.#source,
    };
  }

  static fromJSON(json: AttachmentJson): Attachment {
    const source: Source = json.source.kind === "bytes"
      ? { kind: "bytes", data: base64ToBytes(json.source.data) }
      : json.source;
    const attachment = new Attachment(source);
    attachment.#name = json.name;
    attachment.#contentType = json.contentType;
    attachment.#contentId = json.contentId;
    return attachment;
  }

  async #read(limit: number): Promise<Uint8Array> {
    switch (this.#source.kind) {
      case "bytes":
        return this.#source.data;
      case "path":
        return readFileBytes(resolvePath(this.#source.path), limit, this.fileName());
      case "storage":
        return readStorage(this.#source.disk, this.#source.path, limit, this.fileName());
      case "url":
        return download(this.#source.url, this.fileName(), limit);
    }
  }
}

export interface UploadSource {
  size(): number;
  clientName(): string;
  path(): string;
  extension(): string | undefined;
}

interface AttachmentJson {
  name?: string;
  contentType?: string;
  contentId?: string;
  source:
    | { kind: "bytes"; data: string }
    | { kind: "path"; path: string }
    | { kind: "storage"; disk?: string; path: string }
    | { kind: "url"; url: string };
}

export function tooLarge(name: string): MailError {
  return new MailError(413, `the attachment \`${name}\` would take the email's attachments over 25 MiB`, true);
}

export function remainingBox(value: number): { value: number } {
  return { value };
}

/** The fake reads local and storage files before it records (`attachment.rs` `read_files`). */
export async function readFiles(attachments: readonly Attachment[]): Promise<void> {
  const remaining = remainingBox(ATTACHMENT_LIMIT);
  for (const attachment of attachments) {
    if (attachment.url() !== undefined) continue;
    await attachment.readWithin(remaining);
  }
}

function segment(path: string): string {
  const name = path.split("/").pop() ?? "";
  return name === "" ? "attachment" : name;
}

function extensionOf(name: string): string | undefined {
  const base = name.split("/").pop() ?? name;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return undefined;
  return base.slice(dot + 1).toLowerCase();
}

function mimeForExtension(ext: string | undefined): string | undefined {
  if (ext === undefined) return undefined;
  return MIME[ext.toLowerCase()];
}

function secureUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "" && url.hostname !== "";
  } catch {
    return false;
  }
}

function resolvePath(path: string): string {
  if (path.startsWith("/")) return path;
  const base = Context.expect("laravel::mail attachment").config().basePath ?? ".";
  return `${base.replace(/\/+$/, "")}/${path}`;
}

function readFileBytes(path: string, limit: number, name: string): Uint8Array {
  const require = createRequire(import.meta.url);
  const fs = require("node:fs") as {
    statSync(path: string): { size: number };
    readFileSync(path: string): Buffer;
  };
  let size: number;
  try {
    size = fs.statSync(path).size;
  } catch (error) {
    throw fail(`couldn't read the attachment \`${path}\`: ${(error as Error).message}`);
  }
  if (size > limit) throw tooLarge(name);
  try {
    return new Uint8Array(fs.readFileSync(path));
  } catch (error) {
    throw fail(`couldn't read the attachment \`${path}\`: ${(error as Error).message}`);
  }
}

async function readStorage(diskName: string | undefined, path: string, limit: number, name: string): Promise<Uint8Array> {
  const store = diskName === undefined ? defaultDisk() : disk(diskName);
  try {
    return await store.getWithLimit(path, limit);
  } catch (error) {
    if (error instanceof AppError && error.is(TooLarge)) throw tooLarge(name);
    throw error;
  }
}

/** `attachment.rs` `download`. The error names the file, never the URL. */
async function download(url: string, name: string, limit: number): Promise<Uint8Array> {
  const response = await get(url).timeout(30_000).send();
  if (!response.successful()) {
    throw fail(`couldn't download the attachment \`${name}\``);
  }
  const declared = Number(response.header("content-length"));
  if (Number.isFinite(declared) && declared > limit) throw tooLarge(name);
  const data = response.bytes();
  if (data.byteLength > limit) throw tooLarge(name);
  return data;
}

function bytesToBase64(data: Uint8Array): string {
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const data = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
  return data;
}
