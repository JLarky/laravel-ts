import { ConnectionError, ClientHttpError, InvalidRequest, redact } from "./error.ts";

/** Minimal reqwest `ClientBuilder` stand-in for `configure_transport` (`service.rs:210`). */
export class TransportBuilder {
  #redirect: "follow" | "manual" | number = "follow";
  #invalid: InvalidRequest | undefined;

  redirect(policy: "none" | number | { tag: "none" }): this {
    if (policy === "none" || (typeof policy === "object" && policy.tag === "none")) {
      this.#redirect = "manual";
    } else if (typeof policy === "number") {
      this.#redirect = policy;
    }
    return this;
  }

  /** Test hook: mark transport as impossible to build (`http_client.rs:541`). */
  invalidate(message: string): this {
    this.#invalid = new InvalidRequest(message);
    return this;
  }

  build(): Transport {
    if (this.#invalid) {
      throw this.#invalid;
    }
    return new Transport(this.#redirect);
  }
}

export class Transport {
  readonly redirect: "follow" | "manual" | number;

  constructor(redirect: "follow" | "manual" | number = "follow") {
    this.redirect = redirect;
  }
}

const transportCache = new WeakMap<object, Transport>();

export function transportFor(
  owner: object,
  builders: ((b: TransportBuilder) => TransportBuilder)[],
): Transport {
  let cached = transportCache.get(owner);
  if (cached) return cached;
  let builder = new TransportBuilder();
  for (const configure of builders) {
    try {
      builder = configure(builder);
    } catch (error) {
      throw new InvalidRequest("the HTTP client couldn't be created", "request", error);
    }
  }
  try {
    cached = builder.build();
  } catch (error) {
    if (error instanceof InvalidRequest) {
      throw error;
    }
    throw new InvalidRequest("the HTTP client couldn't be created", "request", error);
  }
  transportCache.set(owner, cached);
  return cached;
}

export function freshTransportKey(): object {
  return {};
}

const MAX_REDIRECTS = 10;

async function fetchWithPolicy(
  input: string,
  init: RequestInit,
  policy: "follow" | "manual" | number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<globalThis.Response> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), timeoutMs);
  }
  signal?.addEventListener("abort", () => controller.abort(signal.reason));
  const combined = controller.signal;

  try {
    let url = input;
    let requestInit = init;
    let redirects = 0;
    const max = policy === "follow" ? MAX_REDIRECTS : policy === "manual" ? 0 : policy;

    for (;;) {
      const response = await fetch(url, { ...requestInit, redirect: "manual", signal: combined });
      if (response.status < 300 || response.status >= 400 || redirects >= max) {
        return response;
      }
      const location = response.headers.get("location");
      if (!location) return response;
      url = new URL(location, url).href;
      requestInit = { ...requestInit, body: undefined, method: "GET" };
      redirects += 1;
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function dispatchFetch(
  url: string,
  init: RequestInit,
  transport: Transport,
  timeoutMs: number,
): Promise<{ status: number; headers: Map<string, string>; body: Uint8Array; url: string }> {
  const started = performance.now();
  try {
    const response = await fetchWithPolicy(url, init, transport.redirect, timeoutMs);
    const body = new Uint8Array(await response.arrayBuffer());
    const headers = new Map<string, string>();
    response.headers.forEach((v, k) => headers.set(k, v));
    return { status: response.status, headers, body, url: response.url || url };
  } catch (error) {
    const elapsed = performance.now() - started;
    const timeout =
      (error instanceof DOMException && error.name === "TimeoutError")
      || (error instanceof Error && /timeout/i.test(error.message))
      || (timeoutMs > 0 && elapsed >= timeoutMs * 0.9);
    if (timeout) {
      throw ClientHttpError.connection(ConnectionError.timedOut(url));
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw ClientHttpError.connection(new ConnectionError(redact(url), reason, false, { cause: error }));
  }
}