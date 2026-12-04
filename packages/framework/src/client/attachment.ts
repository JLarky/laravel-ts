import { readFileBytes } from "./io.ts";
import { ClientHttpError, InvalidRequest } from "./error.ts";

export type AttachmentSource =
  | { tag: "data"; bytes: Uint8Array }
  | { tag: "path"; path: string };

/** `attachment.rs:24` */
export class Attachment {
  fileName: string;
  #mime: string | undefined;
  readonly source: AttachmentSource;

  constructor(fileName: string, source: AttachmentSource, mime?: string) {
    this.fileName = fileName;
    this.source = source;
    this.#mime = mime;
  }

  static fromPath(path: string): Attachment {
    const parts = path.replace(/\\/g, "/").split("/");
    const fileName = parts[parts.length - 1] || "file";
    return new Attachment(fileName, { tag: "path", path });
  }

  static fromData(contents: string | Uint8Array, fileName: string): Attachment {
    const bytes = typeof contents === "string" ? new TextEncoder().encode(contents) : contents;
    return new Attachment(fileName, { tag: "data", bytes });
  }

  static fake(fileName: string, kilobytes: number): Attachment {
    return Attachment.fromData(new Uint8Array(kilobytes * 1024), fileName);
  }

  named(fileName: string): Attachment {
    return new Attachment(fileName, this.source, this.#mime);
  }

  mime(mime: string): Attachment {
    return new Attachment(this.fileName, this.source, mime);
  }

  contentType(): string {
    if (this.#mime) return this.#mime;
    const lower = this.fileName.toLowerCase();
    if (lower.endsWith(".png")) return "image/png";
    if (lower.endsWith(".pdf")) return "application/pdf";
    if (lower.endsWith(".csv")) return "text/csv";
    if (lower.endsWith(".webp")) return "image/webp";
    if (lower.endsWith(".json")) return "application/json";
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
    if (lower.endsWith(".txt")) return "text/plain";
    if (lower.endsWith(".zip")) return "application/zip";
    return "application/octet-stream";
  }

  async read(basePath: string): Promise<Uint8Array> {
    if (this.source.tag === "data") return this.source.bytes;
    const path = this.source.path.startsWith("/")
      ? this.source.path
      : `${basePath.replace(/\/$/, "")}/${this.source.path}`;
    try {
      return await readFileBytes(path);
    } catch (error) {
      throw ClientHttpError.invalid(new InvalidRequest(`the file \`${path}\` can't be read`, "request", error));
    }
  }
}

export interface FilePart {
  name: string;
  attachment: Attachment;
}

export function assertFileNameSafe(name: string, field: string): ClientHttpError | undefined {
  if ([...name].some((ch) => ch.charCodeAt(0) < 32)) {
    return ClientHttpError.invalid(new InvalidRequest(
      `the file name of the \`${field}\` attachment can't hold a line break or other control character`,
    ));
  }
  return undefined;
}