/**
 * `EncryptCookies` (`laravel-rust-http-0.1.4/src/cookie/mod.rs`).
 *
 * Each value is prefixed with an HMAC-SHA1 of its name and `v2`, so a ciphertext can't be moved
 * to another cookie (`mod.rs:194-217`). Values that fail to decrypt are dropped. Cookies queued
 * during the request are attached before encryption. A value `StartSession` already encrypted is
 * sent as-is when the response still sets that plaintext (`mod.rs:155-173`).
 */

import { createHmac } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { Encrypter } from "../crypt/encrypter.ts";
import { Context, KeyError } from "../foundation/context.ts";
import { HttpError } from "../http/response.ts";
import type { Middleware, Next } from "../http/pipeline.ts";
import type { RequestState } from "../http/state.ts";
import { webBag } from "../session/bag.ts";
import {
  Cookie,
  cookiePair,
  parseCookieHeader,
  parseSetCookie,
  serializeCookie,
  withCookie,
  type SameSite,
} from "./cookie.ts";

const MISSING_KEY = "no application encryption key has been specified; run `cargo run -- key:generate` to create one";

/** Test client cookies that are already plaintext (`testing/request.rs:737`). */
const plaintextStore = new AsyncLocalStorage<ReadonlyArray<readonly [string, string]>>();

export function withPlaintextCookies<T>(
  cookies: ReadonlyArray<readonly [string, string]>,
  fn: () => T,
): T {
  return plaintextStore.run(cookies, fn);
}

export class EncryptCookies implements Middleware {
  readonly name = "EncryptCookies";
  readonly except: readonly string[];

  constructor(except: readonly string[] = []) {
    this.except = except;
  }

  /** `EncryptCookies::except` (`mod.rs:74`). */
  static except(names: readonly string[]): EncryptCookies {
    return new EncryptCookies(names);
  }

  /** `encrypts` (`mod.rs:85`): every name that isn't listed. */
  encrypts(name: string): boolean {
    return !this.except.some((except) => except === name);
  }

  async handle(request: RequestState, next: Next): Promise<Response> {
    const encrypter = requireEncrypter();
    decryptCookies(request, this, encrypter);
    const bag = webBag(request);
    bag.queued = [];
    bag.encrypts = (name) => this.encrypts(name);
    const response = await next(request);
    for (const cookie of bag.queued ?? []) {
      withCookie(response, cookie as Cookie | readonly [string, string]);
    }
    encryptCookies(response, this, encrypter, bag.encrypted);
    bag.encrypted = undefined;
    return response;
  }
}

/** Queue a cookie for `EncryptCookies` to attach, from code that doesn't return the response. */
export function queueCookie(request: RequestState, cookie: Cookie | readonly [string, string]): void {
  (webBag(request).queued ??= []).push(cookie);
}

export function requireEncrypter(): Encrypter {
  const encrypter = Context.expect("EncryptCookies").app().encrypter;
  if (encrypter instanceof KeyError) {
    throw new HttpError(500, encrypter.reason === "missing" ? MISSING_KEY : encrypter.message);
  }
  if (!(encrypter instanceof Encrypter)) {
    throw new HttpError(500, MISSING_KEY);
  }
  return encrypter;
}

function listed(name: string, value: string): boolean {
  const cookies = plaintextStore.getStore() ?? [];
  return cookies.some(([sent, sentValue]) => sent === name && sentValue === value);
}

/** `encrypt_value` (`mod.rs:196`): MAC the name so the value is bound to it. */
export function encryptValue(name: string, value: string, encrypter: Encrypter): string {
  return encrypter.encryptString(`${prefix(name, encrypter.key())}${value}`);
}

/** `decrypt_value` (`mod.rs:202`). `undefined` when the MAC, the key, or the name prefix fails. */
export function decryptValue(name: string, value: string, encrypter: Encrypter): string | undefined {
  let decrypted: string;
  try {
    decrypted = encrypter.decryptString(value);
  } catch {
    return undefined;
  }
  for (const key of encrypter.decodedKeys()) {
    const mark = prefix(name, key);
    if (decrypted.startsWith(mark)) return decrypted.slice(mark.length);
  }
  return undefined;
}

function prefix(name: string, key: Uint8Array): string {
  const mac = createHmac("sha1", key);
  mac.update(name, "utf8");
  mac.update("v2", "utf8");
  return `${mac.digest("hex")}|`;
}

function decryptCookies(request: RequestState, middleware: EncryptCookies, encrypter: Encrypter): void {
  const cookies = parseCookieHeader(request.fetch.headers.get("cookie")).flatMap(([name, value]) => {
    const plain = !middleware.encrypts(name) || listed(name, value)
      ? value
      : decryptValue(name, value, encrypter);
    return plain === undefined ? [] : [cookiePair(name, plain)];
  });
  const headers = new Headers(request.fetch.headers);
  // Set the header even when every cookie was dropped. Bun keeps the original `Cookie` when the
  // replacement headers omit it (`new Request(request, { headers })`).
  headers.set("cookie", cookies.join("; "));
  const init: RequestInit & { duplex?: "half" } = { headers, duplex: "half" };
  if (request.fetch.body) init.body = request.fetch.body;
  request.fetch = new Request(request.fetch, init);
}

function encryptCookies(
  response: Response,
  middleware: EncryptCookies,
  encrypter: Encrypter,
  prepared: { name: string; plaintext: string; ciphertext: string } | undefined,
): void {
  const incoming = response.headers.getSetCookie();
  if (incoming.length === 0) return;
  const next: string[] = [];
  for (const header of incoming) {
    const parsed = parseSetCookie(header);
    if (parsed === undefined) continue;
    if (!middleware.encrypts(parsed.name)) {
      next.push(header);
      continue;
    }
    const ready = prepared !== undefined && prepared.name === parsed.name && prepared.plaintext === parsed.value
      ? prepared.ciphertext
      : encryptValue(parsed.name, parsed.value, encrypter);
    const cookie = cookieFromHeader(header, parsed.name, ready);
    const serialized = serializeCookie(cookie);
    if (serialized !== undefined) next.push(serialized);
  }
  response.headers.delete("set-cookie");
  for (const header of next) response.headers.append("set-cookie", header);
}

function cookieFromHeader(header: string, name: string, value: string): Cookie {
  const cookie = new Cookie(name, value);
  for (const segment of header.split(";").slice(1)) {
    const [rawName, ...rest] = segment.trim().split("=");
    const attr = rawName?.trim().toLowerCase();
    const attrValue = rest.join("=").trim();
    if (attr === "httponly") cookie.httpOnly = true;
    else if (attr === "secure") cookie.secure = true;
    else if (attr === "path") cookie.path = attrValue;
    else if (attr === "domain") cookie.domain = attrValue;
    else if (attr === "samesite") {
      const site = attrValue.toLowerCase();
      if (site === "lax" || site === "strict" || site === "none") cookie.sameSite = site as SameSite;
    } else if (attr === "max-age" && /^-?\d+$/.test(attrValue)) cookie.maxAge = Number(attrValue);
    else if (attr === "expires") {
      const parsed = Date.parse(attrValue);
      if (!Number.isNaN(parsed)) cookie.expires = new Date(parsed);
    }
  }
  return cookie;
}
