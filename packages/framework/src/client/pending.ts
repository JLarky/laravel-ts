import { Context } from "../foundation/context.ts";
import type { App } from "../foundation/context.ts";
import { Client } from "./client.ts";
import { sendPending } from "./sending.ts";
import type { Payload } from "./body.ts";
import type { FilePart } from "./attachment.ts";
import { encodeQueryComponent, textPairs } from "./encode.ts";
import { InvalidRequest } from "./error.ts";
import { resolveUrl } from "./url.ts";
import { Backoff, type RetryConfig, type RetryWhen } from "./retry.ts";
import type { Response } from "./response.ts";
import type { StreamedResponse } from "./stream.ts";
import { TransportBuilder, freshTransportKey } from "./transport.ts";
import type { ConfigureTransport } from "./client.ts";
import { redact } from "./error.ts";

export interface PendingState {
  client?: Client;
  method: string;
  baseUrl?: string;
  url?: string;
  query: string[];
  urlParameters?: [string, string][];
  headers: Map<string, string>;
  payload: Payload;
  attachments: FilePart[];
  timeoutMs?: number;
  totalTimeoutMs: number;
  retry?: RetryConfig;
  retryWhen?: RetryWhen;
  ensureSuccessful: boolean;
  invalid?: InvalidRequest;
  clientInvalid?: InvalidRequest;
  transportBuilders: ConfigureTransport[];
  transportKey: object;
}

function freshState(client?: Client): PendingState {
  return {
    client,
    method: "GET",
    query: [],
    headers: new Map(),
    payload: { tag: "empty" },
    attachments: [],
    totalTimeoutMs: 0,
    ensureSuccessful: false,
    transportBuilders: [],
    transportKey: client?.transportKey() ?? freshTransportKey(),
  };
}

function cloneState(state: PendingState): PendingState {
  return {
    ...state,
    headers: new Map(state.headers),
    query: [...state.query],
    urlParameters: state.urlParameters ? [...state.urlParameters] : undefined,
    attachments: [...state.attachments],
    transportBuilders: [...state.transportBuilders],
    payload: state.payload.tag === "form"
      ? { tag: "form", fields: [...state.payload.fields] }
      : state.payload.tag === "bytes"
      ? { tag: "bytes", body: state.payload.body, contentType: state.payload.contentType }
      : { ...state.payload },
  };
}

function isValidHeaderName(name: string): boolean {
  return /^[!#$%&'*+.^_\`|~0-9A-Za-z-]+$/.test(name);
}

function isValidHeaderValue(value: string): boolean {
  return !/[\r\n]/.test(value);
}

/** `pending.rs:40` */
export class PendingRequest {
  readonly state: PendingState;

  constructor(state: PendingState) {
    this.state = state;
  }

  static new(): PendingRequest {
    return new PendingRequest(freshState());
  }

  static fromClient(client: Client): PendingRequest {
    return new PendingRequest(freshState(client));
  }

  private next(patch: Partial<PendingState>): PendingRequest {
    return new PendingRequest({ ...cloneState(this.state), ...patch });
  }

  private invalidate(error: InvalidRequest): PendingRequest {
    const invalid = this.state.invalid ?? error;
    return this.next({ invalid });
  }

  method(): string {
    return this.state.method;
  }

  url(): string {
    return resolveUrl(this.state.baseUrl, this.state.url, this.state.query, this.state.urlParameters);
  }

  headerValue(name: string): string | undefined {
    return this.state.headers.get(name.toLowerCase()) ?? [...this.state.headers.entries()].find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
  }

  headerMap(): Map<string, string> {
    return this.state.headers;
  }

  bodyBytes(): Uint8Array | undefined {
    if (this.state.attachments.length) return undefined;
    switch (this.state.payload.tag) {
      case "empty":
        return new Uint8Array();
      case "bytes":
        return this.state.payload.body;
      case "form":
        return new TextEncoder().encode(new URLSearchParams(this.state.payload.fields).toString());
      default:
        return undefined;
    }
  }

  get(url: string): PendingRequest {
    return this.request("GET", url);
  }

  head(url: string): PendingRequest {
    return this.request("HEAD", url);
  }

  post(url: string): PendingRequest {
    return this.request("POST", url);
  }

  put(url: string): PendingRequest {
    return this.request("PUT", url);
  }

  patch(url: string): PendingRequest {
    return this.request("PATCH", url);
  }

  delete(url: string): PendingRequest {
    return this.request("DELETE", url);
  }

  request(method: string, url: string): PendingRequest {
    return this.next({ method, url });
  }

  baseUrl(url: string): PendingRequest {
    return this.next({ baseUrl: url });
  }

  header(name: string, value: string): PendingRequest {
    if (!isValidHeaderName(name)) {
      return this.invalidate(new InvalidRequest(`\`${name}\` isn't a valid header name`));
    }
    if (!isValidHeaderValue(value)) {
      return this.invalidate(new InvalidRequest(`the \`${name}\` header's value isn't valid`));
    }
    const headers = new Map(this.state.headers);
    headers.set(name.toLowerCase(), value);
    return this.next({ headers });
  }

  headers(entries: readonly (readonly [string, string])[]): PendingRequest {
    let req: PendingRequest = this;
    for (const [name, value] of entries) req = req.header(name, value);
    return req;
  }

  accept(contentType: string): PendingRequest {
    return this.header("accept", contentType);
  }

  acceptJson(): PendingRequest {
    return this.accept("application/json");
  }

  token(token: string): PendingRequest {
    return this.header("authorization", `Bearer ${token}`);
  }

  basicAuth(username: string, password: string): PendingRequest {
    const encoded = btoa(`${username}:${password}`);
    return this.header("authorization", `Basic ${encoded}`);
  }

  userAgent(ua: string): PendingRequest {
    return this.header("user-agent", ua);
  }

  query(input: unknown): PendingRequest {
    const encoded = textPairs(input);
    if (!encoded.ok) return this.invalidate(new InvalidRequest(`the query can't be encoded: ${encoded.error}`));
    if (!encoded.pairs.length) return this;
    const part = encoded.pairs
      .map(([k, v]) => `${encodeQueryComponent(k)}=${encodeQueryComponent(v)}`)
      .join("&");
    return this.next({ query: [...this.state.query, part] });
  }

  urlParameters(input: unknown): PendingRequest {
    const encoded = textPairs(input);
    if (!encoded.ok) {
      return this.invalidate(new InvalidRequest(`the URL parameters can't be encoded: ${encoded.error}`));
    }
    const urlParameters = [...(this.state.urlParameters ?? []), ...encoded.pairs];
    return this.next({ urlParameters });
  }

  json(body: unknown): PendingRequest {
    try {
      const json = JSON.stringify(body);
      return this.body(new TextEncoder().encode(json), "application/json");
    } catch (error) {
      return this.invalidate(new InvalidRequest("the JSON body can't be serialized", "request", error));
    }
  }

  form(body: unknown): PendingRequest {
    const encoded = textPairs(body);
    if (!encoded.ok) return this.invalidate(new InvalidRequest(`the form body can't be encoded: ${encoded.error}`));
    return this.next({ payload: { tag: "form", fields: encoded.pairs } });
  }

  body(body: Uint8Array | string, contentType: string): PendingRequest {
    const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
    const headers = new Map(this.state.headers);
    headers.set("content-type", contentType);
    return this.next({ payload: { tag: "bytes", body: bytes, contentType }, headers });
  }

  bodyFile(path: string, contentType: string): PendingRequest {
    const headers = new Map(this.state.headers);
    headers.set("content-type", contentType);
    return this.next({ payload: { tag: "file", path, contentType }, headers });
  }

  attach(name: string, attachment: import("./attachment.ts").Attachment): PendingRequest {
    return this.next({
      attachments: [...this.state.attachments, { name, attachment }],
    });
  }

  timeout(ms: number): PendingRequest {
    return this.next({ timeoutMs: ms });
  }

  totalTimeout(ms: number): PendingRequest {
    return this.next({ totalTimeoutMs: ms });
  }

  configureTransport(configure: ConfigureTransport): PendingRequest {
    return this.next({
      transportBuilders: [...this.state.transportBuilders, configure],
      transportKey: freshTransportKey(),
    });
  }

  retry(times: number, backoff: number | Backoff): PendingRequest {
    return this.next({
      retry: { times, backoff: Backoff.from(backoff) },
      ensureSuccessful: true,
    });
  }

  retryWhen(when: RetryWhen): PendingRequest {
    return this.next({ retryWhen: when });
  }

  ensureSuccessful(): PendingRequest {
    return this.next({ ensureSuccessful: true });
  }

  async send(): Promise<Response> {
    const streamed = await this.open(false);
    if ("intoResponse" in streamed) return streamed.intoResponse();
    return streamed;
  }

  stream(): Promise<StreamedResponse> {
    return this.open(true) as Promise<StreamedResponse>;
  }

  then<TResult1 = Response, TResult2 = never>(
    onfulfilled?: ((value: Response) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.send().then(onfulfilled, onrejected);
  }

  catch<TResult = never>(
    onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
  ): Promise<Response | TResult> {
    return this.send().catch(onrejected);
  }

  private async open(streaming: boolean): Promise<Response | StreamedResponse> {
    const context = Context.expect("laravel::http::client");
    const client = this.state.client ?? context.services().built(Client)
      ?? (() => { throw new Error("`laravel::http::client` needs `Client` registered with `app.instance(..)`"); })();

    const ua = client.getUserAgent();
  const state = cloneState(this.state);
    if (!ua.ok) state.clientInvalid = ua.error;
    else if (!state.headers.has("user-agent")) state.headers.set("user-agent", ua.value);

    const basePath = context.config().basePath ?? ".";
    const outcome = await sendPending(client, state, basePath, { streaming });
    return outcome;
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.debugString();
  }

  debugString(): string {
    const queryNames = this.state.query.flatMap((q) => q.split("&").map((p) => p.split("=")[0]));
    const parts = [
      `PendingRequest { method: ${this.state.method}`,
      `base_url: ${this.state.baseUrl ? redact(this.state.baseUrl) : "undefined"}`,
      `url: ${this.state.url ? redact(this.state.url) : "undefined"}`,
      `query: [${queryNames.join(", ")}]`,
      `ensure_successful: ${this.state.ensureSuccessful} }`,
    ];
    return parts.join(", ");
  }
}

export function get(url: string): PendingRequest {
  return PendingRequest.new().get(url);
}

export function head(url: string): PendingRequest {
  return PendingRequest.new().head(url);
}

export function post(url: string): PendingRequest {
  return PendingRequest.new().post(url);
}

export function put(url: string): PendingRequest {
  return PendingRequest.new().put(url);
}

export function patch(url: string): PendingRequest {
  return PendingRequest.new().patch(url);
}

export function del(url: string): PendingRequest {
  return PendingRequest.new().delete(url);
}

export function request(method: string, url: string): PendingRequest {
  return PendingRequest.new().request(method, url);
}

export function baseUrl(url: string): PendingRequest {
  return PendingRequest.new().baseUrl(url);
}