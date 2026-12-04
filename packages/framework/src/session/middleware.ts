/**
 * `StartSession` (`laravel-rust-http-0.1.4/src/session/middleware.rs`).
 *
 * The session is read before the handler and saved after it. The cookie driver requires
 * `EncryptCookies` and refuses a session cookie listed in `except` (`middleware.rs:222`). An
 * encrypted cookie over 4096 bytes fails the request when debug is on or the environment is
 * `testing` (`middleware.rs:240`).
 */

import { Cookie, attachCookie, parseCookieHeader, serializeCookie } from "../cookie/cookie.ts";
import { encryptValue, requireEncrypter } from "../cookie/encrypt.ts";
import type { Encrypter } from "../crypt/encrypter.ts";
import { Context } from "../foundation/context.ts";
import type { AppConfig } from "../foundation/config.ts";
import { HttpError } from "../http/response.ts";
import type { Middleware, Next } from "../http/pipeline.ts";
import type { RequestState } from "../http/state.ts";
import { getPath, type JsonMap } from "./attributes.ts";
import { webBag } from "./bag.ts";
import { systemNow } from "./clock.ts";
import { secureCookie, sessionOf, type SessionConfig } from "./config.ts";
import { SessionBackend } from "./drivers.ts";
import { Session, isValidId, randomId, type SavedSession } from "./session.ts";
import { Identity, USER_ID_KEY, drawLottery, type Write } from "./store.ts";

const BROWSER_COOKIE_LIMIT = 4096;

export class StartSession implements Middleware {
  readonly name = "StartSession";

  async handle(request: RequestState, next: Next): Promise<Response> {
    const context = Context.expect("StartSession");
    const config = context.config();
    const sessionConfig = sessionOf(config);
    const backend = await context.services().resolve(SessionBackend);
    const encrypter = encrypterFor(backend, request, sessionConfig);
    const session = await open(backend, readCookie(request, sessionConfig.cookie), sessionConfig, encrypter);
    webBag(request).session = session;

    const remember = request.method === "GET"
      && request.route !== undefined
      && request.fetch.headers.get("x-requested-with") !== "XMLHttpRequest"
      && !prefetch(request);
    const currentUrl = remember ? fullUrl(request) : undefined;

    const response = await next(request);
    if (currentUrl !== undefined) session.setPreviousUrl(currentUrl);
    const saved = session.save();
    const value = await persist(backend, saved, identityOf(request), config, sessionConfig, encrypter, request);
    attachCookie(response.headers, sessionCookie(config, sessionConfig, value), config);
    return response;
  }
}

function encrypterFor(backend: SessionBackend, request: RequestState, session: SessionConfig): Encrypter | undefined {
  if (backend.store === undefined) {
    const encrypts = webBag(request).encrypts;
    if (encrypts === undefined) {
      throw new HttpError(500, "the `cookie` session driver requires the EncryptCookies middleware");
    }
    if (!encrypts(session.cookie)) {
      throw new HttpError(
        500,
        `the \`cookie\` session driver requires the \`${session.cookie}\` cookie to be encrypted: remove it from EncryptCookies::except`,
      );
    }
    return requireEncrypter();
  }
  return session.encrypt ? requireEncrypter() : undefined;
}

function readCookie(request: RequestState, name: string): string | undefined {
  const cookies = parseCookieHeader(request.fetch.headers.get("cookie"));
  for (let index = cookies.length - 1; index >= 0; index--) {
    if (cookies[index]?.[0] === name) return cookies[index]?.[1];
  }
  return undefined;
}

async function open(
  backend: SessionBackend,
  incoming: string | undefined,
  config: SessionConfig,
  encrypter: Encrypter | undefined,
): Promise<Session> {
  if (backend.store === undefined) {
    const payload = incoming === undefined ? undefined : unexpired(incoming, Math.floor(systemNow() / 1000));
    const id = payload?.id !== undefined && isValidId(payload.id) ? payload.id : randomId();
    return Session.start(id, payload?.data ?? {}, "new");
  }
  const id = incoming !== undefined && isValidId(incoming) ? incoming : randomId();
  const stored = await backend.store.read(id, config.lifetime * 1000);
  const origin: Write = stored === undefined ? "new" : "existing";
  return Session.start(id, stored === undefined ? {} : decode(stored, encrypter), origin);
}

async function persist(
  backend: SessionBackend,
  saved: SavedSession,
  identity: Identity,
  config: AppConfig,
  session: SessionConfig,
  encrypter: Encrypter | undefined,
  request: RequestState,
): Promise<string> {
  if (backend.store === undefined) {
    const payload = JSON.stringify({
      id: saved.id,
      data: saved.attributes,
      expires: Math.floor(systemNow() / 1000) + session.lifetime,
    });
    if (encrypter !== undefined) {
      webBag(request).encrypted = keepWithinBrowser(session.cookie, payload, encrypter, config);
    }
    return payload;
  }

  if (saved.destroy !== undefined) await backend.store.destroy(saved.destroy);
  const userId = getPath(saved.attributes, USER_ID_KEY);
  identity.userId = userId === undefined || userId === null ? undefined : userId;
  await backend.store.write(
    saved.id,
    encode(saved.attributes, encrypter),
    session.lifetime * 1000,
    identity,
    saved.write,
  );
  if (saved.destroyOthers !== undefined && backend.store.destroyOthers !== undefined) {
    try {
      await backend.store.destroyOthers(saved.destroyOthers, saved.id);
    } catch {
      // The other sessions stay stored. The request still finishes (`middleware.rs:184`).
    }
  }
  if (drawLottery(session.lottery) && backend.store.collectGarbage !== undefined) {
    try {
      await backend.store.collectGarbage(session.lifetime * 1000);
    } catch {
      // Garbage collection is best-effort (`middleware.rs:193`).
    }
  }
  return saved.id;
}

function keepWithinBrowser(name: string, value: string, encrypter: Encrypter, config: AppConfig): {
  name: string;
  plaintext: string;
  ciphertext: string;
} {
  const ciphertext = encryptValue(name, value, encrypter);
  const size = serializeCookie(new Cookie(name, ciphertext))?.length ?? name.length + ciphertext.length + 1;
  if (size > BROWSER_COOKIE_LIMIT) {
    const error = new HttpError(
      500,
      `the encrypted session cookie is ${size} bytes, and browsers ignore cookies over ${BROWSER_COOKIE_LIMIT} bytes, so they won't keep this session: store less in it, or choose another session driver`,
    );
    Context.current()?.app().report(error);
    if (config.debug || config.env === "testing") throw error;
  }
  return { name, plaintext: value, ciphertext };
}

function decode(payload: string, encrypter: Encrypter | undefined): JsonMap {
  let json = payload;
  if (encrypter !== undefined) {
    try {
      json = encrypter.decryptString(payload);
    } catch {
      return {};
    }
  }
  try {
    const parsed = JSON.parse(json) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as JsonMap;
  } catch {
    // Not a JSON object: an empty session (`middleware.rs:277`).
  }
  return {};
}

function encode(attributes: JsonMap, encrypter: Encrypter | undefined): string {
  const json = JSON.stringify(attributes);
  return encrypter === undefined ? json : encrypter.encryptString(json);
}

function unexpired(cookie: string, now: number): { id?: string; data: JsonMap } | undefined {
  try {
    const parsed = JSON.parse(cookie) as { id?: unknown; data?: unknown; expires?: unknown };
    if (typeof parsed.expires !== "number" || parsed.expires <= now) return undefined;
    if (typeof parsed.data !== "object" || parsed.data === null || Array.isArray(parsed.data)) return undefined;
    return {
      id: typeof parsed.id === "string" ? parsed.id : undefined,
      data: parsed.data as JsonMap,
    };
  } catch {
    return undefined;
  }
}

function sessionCookie(config: AppConfig, session: SessionConfig, value: string): Cookie {
  return new Cookie(session.cookie, value, {
    path: session.path,
    domain: session.domain,
    secure: secureCookie(config),
    httpOnly: session.httpOnly,
    sameSite: session.sameSite,
    maxAge: session.expireOnClose ? undefined : session.lifetime,
  });
}

function identityOf(request: RequestState): Identity {
  const agent = request.fetch.headers.get("user-agent");
  return new Identity(clientIp(request), agent === null ? undefined : [...agent].slice(0, 500).join(""));
}

/**
 * Fetch has no TCP peer. Loopback hosts are `127.0.0.1`; anything else is `0.0.0.0`, which Rust
 * uses when the server doesn't know the peer (`request.rs:560`). Forwarded headers are not
 * trusted: this slice's `TrustProxies` strips them.
 */
function clientIp(request: RequestState): string {
  try {
    const host = new URL(request.fetch.url).hostname;
    if (host === "localhost" || host === "127.0.0.1" || host === "::1") return "127.0.0.1";
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) return host;
  } catch {
    // No URL: the unspecified address.
  }
  return "0.0.0.0";
}

function fullUrl(request: RequestState): string {
  return `${request.origin}${request.pathname}${request.query === "" ? "" : `?${request.query}`}`;
}

function prefetch(request: RequestState): boolean {
  const sec = request.fetch.headers.get("sec-purpose")?.split(";")[0];
  return [sec, request.fetch.headers.get("purpose"), request.fetch.headers.get("x-moz")]
    .some((value) => value?.trim().toLowerCase() === "prefetch");
}
