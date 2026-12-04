import { Context } from "../foundation/context.ts";
import type { FakeGuard } from "../events/fake-stack.ts";
import { patternMatches } from "./pattern.ts";
import { ConnectionError, ClientHttpError, InvalidRequest, redact } from "./error.ts";
import { Request } from "./request.ts";
import { Response } from "./response.ts";
import { fakesFor } from "./fakes-registry.ts";

/** `fake.rs:265` */
export class FakeResponse {
  #status = 200;
  readonly #headers = new Map<string, string>();
  #body: Uint8Array = new Uint8Array();

  status(code: number): this {
    this.#status = code;
    return this;
  }

  header(name: string, value: string): this {
    this.#headers.set(name.toLowerCase(), value);
    return this;
  }

  json(body: unknown): this {
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    return this.header("content-type", "application/json").body(bytes);
  }

  body(body: string | Uint8Array): this {
    this.#body = typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body);
    return this;
  }

  intoResponse(request: Request): Response {
    return new Response(this.#status, new Map(this.#headers), this.#body, request.url);
  }
}

export function response(): FakeResponse {
  return new FakeResponse();
}

/** `fake.rs:333` */
export class Sequence {
  readonly #responses: FakeHandler[] = [];
  #whenEmpty: FakeHandler | undefined;

  push(item: FakeInput): this {
    this.#responses.push(FakeHandler.from(item));
    return this;
  }

  whenEmpty(item: FakeInput): this {
    this.#whenEmpty = FakeHandler.from(item);
    return this;
  }

  next(): FakeHandler | undefined {
    return this.#responses.shift() ?? this.#whenEmpty;
  }
}

export function sequence(): Sequence {
  return new Sequence();
}

export function failedConnection(): FakeHandler {
  return FakeHandler.failedConnection();
}

type FakeInput =
  | number
  | string
  | FakeResponse
  | Sequence
  | FakeHandler
  | Record<string, unknown>
  | ((request: Request) => FakeInput);

export class FakeHandler {
  readonly #kind: "response" | "sequence" | "connection" | "callback";
  readonly #response?: FakeResponse;
  readonly #sequence?: Sequence;
  readonly #callback?: (request: Request) => FakeHandler;

  private constructor(
    kind: "response" | "sequence" | "connection" | "callback",
    data?: FakeResponse | Sequence | ((request: Request) => FakeHandler),
  ) {
    this.#kind = kind;
    if (kind === "response") this.#response = data as FakeResponse;
    if (kind === "sequence") this.#sequence = data as Sequence;
    if (kind === "callback") this.#callback = data as (request: Request) => FakeHandler;
  }

  static from(input: FakeInput): FakeHandler {
    if (input instanceof FakeHandler) return input;
    if (input instanceof FakeResponse) return new FakeHandler("response", input);
    if (input instanceof Sequence) return new FakeHandler("sequence", input);
    if (typeof input === "function") return new FakeHandler("callback", (req) => FakeHandler.from(input(req)));
    if (typeof input === "number") return FakeHandler.from(response().status(input));
    if (typeof input === "string") return FakeHandler.from(response().body(input));
    if (input !== null && typeof input === "object" && !Array.isArray(input)) {
      return FakeHandler.from(response().json(input));
    }
    return FakeHandler.from(response());
  }

  static failedConnection(): FakeHandler {
    return new FakeHandler("connection");
  }

  respond(request: Request): Response | ClientHttpError {
    switch (this.#kind) {
      case "response":
        return this.#response!.intoResponse(request);
      case "connection":
        return ClientHttpError.connection(ConnectionError.faked(request.url));
      case "callback":
        return this.#callback!(request).respond(request);
      case "sequence": {
        const next = this.#sequence!.next();
        if (!next) {
          return ClientHttpError.invalid(new InvalidRequest(
            `the fake response sequence for ${request.method} ${request.url} has no responses left: add more, or one to give \`when_empty\``,
          ));
        }
        return next.respond(request);
      }
    }
  }
}

export type Answer =
  | { tag: "faked"; outcome: Response | ClientHttpError }
  | { tag: "allowed" }
  | { tag: "stray"; error: ClientHttpError };

/** `fake.rs:471` */
export class Recording {
  handlers: [string, FakeHandler][] = [];
  preventStrayRequests = false;
  allowed: string[] = [];
  sent: [Request, Response | undefined][] = [];

  answer(request: Request): Answer {
    const handler = this.handlers.find(([pattern]) => patternMatches(pattern, request.url))?.[1];
    const allowed = this.allowed.some((pattern) => patternMatches(pattern, request.url));
    if (handler) return { tag: "faked", outcome: handler.respond(request) };
    if (allowed) return { tag: "allowed" };
    if (this.preventStrayRequests) {
      return {
        tag: "stray",
        error: ClientHttpError.invalid(InvalidRequest.stray(
          `no fake matches the request ${request.method} ${redact(request.url)}, and stray requests are prevented: fake it with \`with\`, or allow it to reach the network with \`allow_stray_requests\``,
        )),
      };
    }
    return { tag: "faked", outcome: response().intoResponse(request) };
  }

  record(request: Request, response: Response | undefined): void {
    this.sent.push([request, response]);
  }
}

function describe(requests: Request[]): string {
  if (!requests.length) return "none";
  return requests.map((r) => `${r.method} ${r.url}`).join(", ");
}

/** `fake.rs:105` */
export class HttpFake {
  readonly #guard: FakeGuard<Recording>;
  readonly #recording: Recording;

  constructor(guard: FakeGuard<Recording>) {
    this.#guard = guard;
    this.#recording = guard.recording;
  }

  with(pattern: string, fake: FakeInput): this {
    this.#recording.handlers.push([pattern, FakeHandler.from(fake)]);
    return this;
  }

  preventStrayRequests(): this {
    this.#recording.preventStrayRequests = true;
    return this;
  }

  allowStrayRequests(patterns: string[]): this {
    this.#recording.allowed.push(...patterns);
    return this;
  }

  sent(): Request[] {
    return this.#recording.sent.map(([request]) => request);
  }

  recorded(): [Request, Response][] {
    return this.#recording.sent.flatMap(([request, response]) => (response ? [[request, response]] : []));
  }

  assertSent(predicate: (request: Request) => boolean): this {
    const sent = this.sent();
    if (!sent.some(predicate)) {
      throw new Error(`expected a request matching the predicate to be sent; sent: ${describe(sent)}`);
    }
    return this;
  }

  assertNotSent(predicate: (request: Request) => boolean): this {
    const sent = this.sent();
    if (sent.some(predicate)) {
      throw new Error(`expected no request matching the predicate to be sent; sent: ${describe(sent)}`);
    }
    return this;
  }

  assertSentCount(expected: number): this {
    const sent = this.sent();
    if (sent.length !== expected) {
      throw new Error(`expected ${expected} request(s) to be sent, but ${sent.length} were: ${describe(sent)}`);
    }
    return this;
  }

  assertNothingSent(): this {
    const sent = this.sent();
    if (sent.length) {
      throw new Error(`expected no requests to be sent; sent: ${describe(sent)}`);
    }
    return this;
  }

  [Symbol.dispose](): void {
    this.#guard[Symbol.dispose]();
  }
}

/** `fake.rs:53` */
export function fake(): HttpFake {
  const context = Context.expect("laravel::http::client::fake()");
  const stack = fakesFor(context.app());
  const guard = stack.push(new Recording());
  return new HttpFake(guard);
}