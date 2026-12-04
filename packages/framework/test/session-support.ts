import assert from "node:assert/strict";
import { generateKey, tryEncrypter, type Encrypter } from "../src/crypt/encrypter.ts";
import { cookieFromResponse, decryptValue, withPlaintextCookies } from "../src/cookie/index.ts";
import { Application, type AppConfig } from "../src/foundation/index.ts";
import { sessionOf, type SessionConfig } from "../src/session/config.ts";
import { exclusive } from "../src/session/clock.ts";

export const KEY = generateKey();

export function encrypter(): Encrypter {
  const built = tryEncrypter({ key: KEY });
  if (built === undefined) throw new Error("the test key is not a cipher key");
  return built;
}

export function withSession(config: AppConfig, session: Partial<SessionConfig>): AppConfig {
  return { ...config, key: KEY, session: { ...sessionOf(config), ...session } };
}

export function cookiesFrom(response: Response): string {
  return response.headers.getSetCookie().map((header) => header.split(";")[0] ?? "").filter((pair) => pair !== "").join("; ");
}

export function rawCookie(response: Response, name: string): string | undefined {
  return cookieFromResponse(response, name);
}

/** What Rust's `TestResponse::cookie` returns: the decrypted value when the cookie was encrypted. */
export function plainCookie(response: Response, name: string): string | undefined {
  const raw = rawCookie(response, name);
  if (raw === undefined) return undefined;
  return decryptValue(name, raw, encrypter()) ?? raw;
}

export async function send(
  app: Application,
  path: string,
  init: {
    method?: string;
    headers?: HeadersInit;
    body?: BodyInit | null;
    cookiesFrom?: Response;
    plaintext?: ReadonlyArray<readonly [string, string]>;
    duplex?: "half";
  } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  const method = init.method ?? "GET";
  if (method !== "GET" && method !== "HEAD" && !headers.has("sec-fetch-site")) {
    headers.set("sec-fetch-site", "same-origin");
  }
  if (init.cookiesFrom !== undefined) {
    const sent = cookiesFrom(init.cookiesFrom);
    const existing = headers.get("cookie");
    headers.set("cookie", existing === null ? sent : `${existing}; ${sent}`);
  }
  const requestInit: RequestInit & { duplex?: "half" } = {
    method,
    headers,
    body: init.body ?? undefined,
    duplex: init.duplex,
  };
  if (init.body !== undefined && init.body !== null && method !== "GET" && method !== "HEAD") {
    requestInit.duplex ??= "half";
  }
  const request = new Request(new URL(path, app.config.url), requestInit);
  const run = () => app.handle(request);
  if (init.plaintext !== undefined) return withPlaintextCookies(init.plaintext, run);
  return run();
}

export function locked(fn: () => Promise<void>): () => Promise<void> {
  return () => exclusive(fn);
}

export async function text(response: Response): Promise<string> {
  return response.text();
}

export function assertSee(body: string, expected: string): void {
  assert.ok(body.includes(expected), body);
}
