import type { Response } from "./response.ts";

const SUMMARY_LENGTH = 120;

/** `error.rs:85` permanent 4xx statuses. */
export function isPermanentStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429;
}

/** `error.rs:327` */
export function redact(url: string): string {
  const bare = url.slice(0, url.search(/[?#]/) === -1 ? undefined : url.search(/[?#]/));
  const schemeEnd = bare.indexOf("://");
  if (schemeEnd === -1) return bare;
  const scheme = bare.slice(0, schemeEnd + 3);
  const rest = bare.slice(schemeEnd + 3);
  const slash = rest.indexOf("/");
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  const path = slash === -1 ? "" : rest.slice(slash);
  const at = authority.lastIndexOf("@");
  const host = at === -1 ? authority : authority.slice(at + 1);
  return `${scheme}${host}${path}`;
}

/** `error.rs:365` */
export function summarize(body: Uint8Array | string): string | undefined {
  const text = (typeof body === "string" ? body : new TextDecoder().decode(body)).trim();
  if (!text) return undefined;
  const chars = [...text];
  if (chars.length <= SUMMARY_LENGTH) return text;
  return `${chars.slice(0, SUMMARY_LENGTH).join("")} (truncated...)`;
}

function statusMessage(response: Response): string {
  let message = `the HTTP request to ${response.redactedUrl()} returned ${response.status()}`;
  const summary = summarize(response.bytes());
  return summary ? `${message}: ${summary}` : message;
}

export class ConnectionError extends Error {
  readonly url: string;
  readonly reason: string;
  readonly timeout: boolean;

  constructor(url: string, reason: string, timeout: boolean, options?: { cause?: unknown }) {
    super(`the HTTP request to ${url} failed: ${reason}`, options);
    this.url = url;
    this.reason = reason;
    this.timeout = timeout;
  }

  static faked(url: string): ConnectionError {
    return new ConnectionError(redact(url), "the connection failed (faked)", false);
  }

  static timedOut(url: string): ConnectionError {
    return new ConnectionError(redact(url), "operation timed out", true);
  }

  isTimeout(): boolean {
    return this.timeout;
  }
}

export class InvalidRequest extends Error {
  readonly stray: boolean;
  override cause?: unknown;

  constructor(message: string, kind: "request" | "stray" = "request", cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.stray = kind === "stray";
    this.cause = cause;
  }

  static stray(message: string): InvalidRequest {
    return new InvalidRequest(message, "stray");
  }

  isStray(): boolean {
    return this.stray;
  }
}

export class DecodeError extends Error {
  readonly redactedUrl: string;
  readonly status: number;
  readonly typeName: string;

  constructor(
    redactedUrl: string,
    status: number,
    typeName: string,
    cause: unknown,
    summary: string | undefined,
  ) {
    let message = `the response from ${redactedUrl} (${status}) can't be decoded as \`${typeName}\``;
    message += summary ? ` (its body starts: ${summary})` : " (its body is empty)";
    super(message, { cause });
    this.redactedUrl = redactedUrl;
    this.status = status;
    this.typeName = typeName;
  }
}

export type ClientErrorKind =
  | { tag: "connection"; error: ConnectionError }
  | { tag: "status"; response: Response }
  | { tag: "decode"; error: DecodeError }
  | { tag: "invalid"; error: InvalidRequest };

/** `error.rs:37` — exported as `ClientHttpError`; tests may import it as `Error`. */
export class ClientHttpError extends globalThis.Error {
  readonly inner: ClientErrorKind;

  constructor(inner: ClientErrorKind) {
    const message =
      inner.tag === "connection" ? inner.error.message
      : inner.tag === "status" ? statusMessage(inner.response)
      : inner.tag === "decode" ? inner.error.message
      : inner.error.message;
    super(message);
    this.name = "HttpClientError";
    this.inner = inner;
  }

  static connection(error: ConnectionError): ClientHttpError {
    return new ClientHttpError({ tag: "connection", error });
  }

  static status(response: Response): ClientHttpError {
    return new ClientHttpError({ tag: "status", response });
  }

  static decode(decode: DecodeError): ClientHttpError {
    return new ClientHttpError({ tag: "decode", error: decode });
  }

  static invalid(invalid: InvalidRequest): ClientHttpError {
    return new ClientHttpError({ tag: "invalid", error: invalid });
  }

  response(): Response | undefined {
    return this.inner.tag === "status" ? this.inner.response : undefined;
  }

  isTimeout(): boolean {
    return this.inner.tag === "connection" && this.inner.error.isTimeout();
  }

  isPermanent(): boolean {
    const response = this.response();
    return response !== undefined && isPermanentStatus(response.status());
  }
}