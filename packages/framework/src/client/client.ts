import type { App } from "../foundation/context.ts";
import type { PendingState } from "./pending.ts";
import { PendingRequest } from "./pending.ts";
import type { Response } from "./response.ts";
import { InvalidRequest } from "./error.ts";
import { TransportBuilder, freshTransportKey } from "./transport.ts";

export const FRAMEWORK_VERSION = "0.0.0";
export const DEFAULT_USER_AGENT = `Laravel-TS/${FRAMEWORK_VERSION}`;

export type BeforeSending = (request: PendingRequest) => PendingRequest;
export type AfterResponse = (response: Response) => void;
export type ConfigureTransport = (transport: TransportBuilder) => TransportBuilder;

/** `service.rs:63` */
export class Client {
  readonly app: App;
  timeoutMs = 30_000;
  #userAgent = DEFAULT_USER_AGENT;
  #userAgentInvalid: InvalidRequest | undefined;
  readonly beforeSendingHooks: BeforeSending[] = [];
  readonly afterResponseHooks: AfterResponse[] = [];
  readonly transportBuilders: ConfigureTransport[] = [];
  constructor(app: App) {
    this.app = app;
  }

  clone(): Client {
    const copy = new Client(this.app);
    copy.timeoutMs = this.timeoutMs;
    copy.userAgent(this.#userAgent);
    if (this.#userAgentInvalid) copy.#userAgentInvalid = this.#userAgentInvalid;
    copy.beforeSendingHooks.push(...this.beforeSendingHooks);
    copy.afterResponseHooks.push(...this.afterResponseHooks);
    copy.transportBuilders.push(...this.transportBuilders);
    copy.#sharedTransportKey = this.#sharedTransportKey ?? this.#transportKey;
    return copy;
  }

  #transportKey = freshTransportKey();
  #sharedTransportKey: object | undefined;

  transportKey(): object {
    return this.#sharedTransportKey ?? this.#transportKey;
  }

  getUserAgent(): { ok: true; value: string } | { ok: false; error: InvalidRequest } {
    if (this.#userAgentInvalid) return { ok: false, error: this.#userAgentInvalid };
    return { ok: true, value: this.#userAgent };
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
    return PendingRequest.fromClient(this).request(method, url);
  }

  baseUrl(url: string): PendingRequest {
    return PendingRequest.fromClient(this).baseUrl(url);
  }

  timeout(ms: number): this {
    this.timeoutMs = ms;
    return this;
  }

  connectTimeout(_ms: number): this {
    return this;
  }

  configureTransport(configure: ConfigureTransport): this {
    this.transportBuilders.push(configure);
    return this;
  }

  userAgent(ua: string): this {
    if (/[\r\n]/.test(ua)) {
      this.#userAgentInvalid = new InvalidRequest("the client's user agent isn't a valid header value");
    } else {
      this.#userAgent = ua;
      this.#userAgentInvalid = undefined;
    }
    return this;
  }

  beforeSending(hook: BeforeSending): this {
    this.beforeSendingHooks.push(hook);
    return this;
  }

  afterResponse(hook: AfterResponse): this {
    this.afterResponseHooks.push(hook);
    return this;
  }
}