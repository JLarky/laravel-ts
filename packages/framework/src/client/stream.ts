import { Response } from "./response.ts";

/** `stream.rs:42` simplified: buffered and network-started bodies share one consumer API. */
export class StreamedResponse {
  readonly #status: number;
  readonly #headers: Map<string, string>;
  readonly #url: string;
  readonly #chunks: string[];

  private constructor(status: number, headers: Map<string, string>, url: string, chunks: string[]) {
    this.#status = status;
    this.#headers = headers;
    this.#url = url;
    this.#chunks = chunks;
  }

  static fromBuffered(response: Response): StreamedResponse {
    const text = response.text();
    const lines = text.length ? text.split("\n").map((line, i, arr) => (i < arr.length - 1 ? `${line}\n` : line)) : [""];
    return new StreamedResponse(response.status(), response.headers(), response.url(), lines);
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
    return this.status() >= 400;
  }

  clientError(): boolean {
    return this.#status >= 400 && this.#status < 500;
  }

  serverError(): boolean {
    return this.#status >= 500;
  }

  header(name: string): string | undefined {
    return this.#headers.get(name.toLowerCase()) ?? [...this.#headers.entries()].find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
  }

  headers(): Map<string, string> {
    return this.#headers;
  }

  url(): string {
    return this.#url;
  }

  async *chunks(): AsyncGenerator<Uint8Array> {
    for (const chunk of this.#chunks) {
      yield new TextEncoder().encode(chunk);
    }
  }

  async intoResponse(): Promise<Response> {
    const parts: Uint8Array[] = [];
    for await (const chunk of this.chunks()) parts.push(chunk);
    const total = parts.reduce((n, p) => n + p.byteLength, 0);
    const body = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      body.set(part, offset);
      offset += part.byteLength;
    }
    return new Response(this.#status, this.#headers, body, this.#url);
  }
}