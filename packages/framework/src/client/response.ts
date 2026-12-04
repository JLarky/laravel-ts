import { ClientHttpError, DecodeError, redact, summarize } from "./error.ts";

/** `response.rs:29` */
export class Response {
  readonly #status: number;
  readonly #headers: Map<string, string>;
  readonly #body: Uint8Array;
  readonly #url: string;

  constructor(status: number, headers: Map<string, string>, body: Uint8Array, url: string) {
    this.#status = status;
    this.#headers = headers;
    this.#body = body;
    this.#url = url;
  }

  status(): number {
    return this.#status;
  }

  successful(): boolean {
    return this.#status >= 200 && this.#status < 300;
  }

  redirect(): boolean {
    return this.#status >= 300 && this.#status < 400;
  }

  failed(): boolean {
    return this.clientError() || this.serverError();
  }

  clientError(): boolean {
    return this.#status >= 400 && this.#status < 500;
  }

  serverError(): boolean {
    return this.#status >= 500;
  }

  header(name: string): string | undefined {
    const lower = name.toLowerCase();
    for (const [k, v] of this.#headers) {
      if (k.toLowerCase() === lower) return v;
    }
    return undefined;
  }

  headers(): Map<string, string> {
    return this.#headers;
  }

  url(): string {
    return this.#url;
  }

  bytes(): Uint8Array {
    return this.#body;
  }

  text(): string {
    return new TextDecoder().decode(this.#body);
  }

  json<T>(typeName = "JSON"): T {
    try {
      return JSON.parse(this.text()) as T;
    } catch (cause) {
      throw ClientHttpError.decode(
        new DecodeError(redact(this.#url), this.#status, typeName, cause, summarize(this.#body)),
      );
    }
  }

  ensureSuccessful(): Response {
    if (!this.successful()) throw ClientHttpError.status(this);
    return this;
  }

  redactedUrl(): string {
    return redact(this.#url);
  }

  toDebug(): { status: number; url: string; headers: Map<string, string>; body: string } {
    return {
      status: this.#status,
      url: this.redactedUrl(),
      headers: this.#headers,
      body: summarize(this.#body) ?? "",
    };
  }
}