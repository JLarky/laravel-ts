/**
 * Body and time limits. In Rust these are middleware values that do not run as middleware:
 * routing reads the limit closest to the route (`limits.rs`). Defaults apply when neither the
 * route nor its group sets one: 2 MiB in memory, 16 MiB for multipart, 30 seconds.
 * Streaming reads and multipart parsing are not done here; a declared `Content-Length` over the
 * limit is rejected once the route has matched, before route middleware.
 */

export const DEFAULT_BODY_BYTES = 2 * 1024 * 1024;
export const DEFAULT_UPLOAD_BYTES = 16 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 30_000;

export type BodyKind = "json" | "form" | "multipart" | "other";

/** `request.rs` `BodyKind::of`: the media type before `;`, lowercased. */
export function bodyKind(headers: Headers): BodyKind {
  const header = headers.get("content-type");
  if (header === null) return "other";
  const semi = header.indexOf(";");
  const media = (semi === -1 ? header : header.slice(0, semi)).trim().toLowerCase();
  if (media === "application/json" || media.endsWith("+json")) return "json";
  if (media === "application/x-www-form-urlencoded") return "form";
  if (media === "multipart/form-data") return "multipart";
  return "other";
}

export class LimitBody {
  readonly name = "LimitBody";
  /** `null` means no limit (`LimitBody::none`). */
  readonly bytes: number | null;

  constructor(bytes: number | null) {
    this.bytes = bytes;
  }

  static bytes(bytes: number): LimitBody {
    return new LimitBody(bytes);
  }

  static megabytes(megabytes: number): LimitBody {
    return new LimitBody(megabytes * 1024 * 1024);
  }

  static none(): LimitBody {
    return new LimitBody(null);
  }
}

export class LimitUploads {
  readonly name = "LimitUploads";
  readonly bytes: number | null;

  constructor(bytes: number | null) {
    this.bytes = bytes;
  }

  static bytes(bytes: number): LimitUploads {
    return new LimitUploads(bytes);
  }

  static megabytes(megabytes: number): LimitUploads {
    return new LimitUploads(megabytes * 1024 * 1024);
  }

  static none(): LimitUploads {
    return new LimitUploads(null);
  }
}

export class Timeout {
  readonly name = "Timeout";
  /** `null` means never time out (`Timeout::none`). */
  readonly ms: number | null;

  constructor(ms: number | null) {
    this.ms = ms;
  }

  static after(ms: number): Timeout {
    return new Timeout(ms);
  }

  static none(): Timeout {
    return new Timeout(null);
  }
}

/**
 * `limits.rs` `check_length` / `max_body`. `undefined` override means the default; `null` means
 * unlimited. A missing or non-numeric `Content-Length` is not rejected here.
 */
export function contentLengthOverLimit(
  headers: Headers,
  bodyLimit: number | null | undefined,
  uploadLimit: number | null | undefined,
): boolean {
  const length = headers.get("content-length");
  if (length === null || !/^\d+$/.test(length)) return false;
  const kind = bodyKind(headers);
  const override = kind === "multipart" ? uploadLimit : bodyLimit;
  const max = override === undefined ? (kind === "multipart" ? DEFAULT_UPLOAD_BYTES : DEFAULT_BODY_BYTES) : override;
  return max !== null && Number(length) > max;
}

/** Global `LimitBody` used by `SpoofMethods` before routing has chosen a route limit. */
export function withinGlobalBodyLimit(headers: Headers): boolean {
  const length = headers.get("content-length");
  if (length === null || !/^\d+$/.test(length)) return false;
  return Number(length) <= DEFAULT_BODY_BYTES;
}
