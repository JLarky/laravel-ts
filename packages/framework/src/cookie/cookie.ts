/**
 * Cookies as values (`laravel-rust-core-0.1.4/src/cookie/`). Attribute order matches the `cookie`
 * 0.18 `Display` the Rust tests assert: HttpOnly, SameSite, Secure, Path, Domain, Max-Age, Expires.
 * `encoded()` percent-encodes the name and value so a JSON session can sit in a header.
 */

import { Context } from "../foundation/context.ts";
import type { AppConfig } from "../foundation/config.ts";
import { HttpError, PENDING_ERROR, pendingError } from "../http/response.ts";
import { secureCookie, sessionOf, type SameSite } from "../session/config.ts";

export type { SameSite };

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export interface CookieOptions {
  path?: string;
  domain?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: SameSite;
  /** `Max-Age` in seconds. */
  maxAge?: number;
  /** `Expires`, as a UTC instant. */
  expires?: Date;
}

/** A cookie that lasts until the browser closes until an attribute says otherwise (`builder.rs:29`). */
export class Cookie {
  name: string;
  value: string;
  path?: string;
  domain?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: SameSite;
  maxAge?: number;
  expires?: Date;

  constructor(name: string, value: string, options: CookieOptions = {}) {
    this.name = name;
    this.value = value;
    this.path = options.path;
    this.domain = options.domain;
    this.secure = options.secure;
    this.httpOnly = options.httpOnly;
    this.sameSite = options.sameSite;
    this.maxAge = options.maxAge;
    this.expires = options.expires;
  }

  static new(name: string, value: string): Cookie {
    return new Cookie(name, value);
  }

  maxAgeSeconds(seconds: number): this {
    this.maxAge = seconds;
    return this;
  }

  /** 400 days, the longest browsers keep (`builder.rs:55`). */
  forever(): this {
    this.maxAge = 400 * 24 * 60 * 60;
    return this;
  }

  setPath(path: string): this {
    this.path = path;
    return this;
  }

  setDomain(domain: string): this {
    this.domain = domain;
    return this;
  }

  setSecure(secure: boolean): this {
    this.secure = secure;
    return this;
  }

  setHttpOnly(httpOnly: boolean): this {
    this.httpOnly = httpOnly;
    return this;
  }

  setSameSite(sameSite: SameSite): this {
    this.sameSite = sameSite;
    return this;
  }

  setExpires(at: Date): this {
    this.expires = at;
    return this;
  }

  /** `Cookie::make_removal` (`cookie` crate): empty value, `Max-Age=0`, expired at the epoch. */
  removal(): this {
    this.value = "";
    this.maxAge = 0;
    this.expires = new Date(0);
    return this;
  }

  clone(): Cookie {
    return new Cookie(this.name, this.value, {
      path: this.path,
      domain: this.domain,
      secure: this.secure,
      httpOnly: this.httpOnly,
      sameSite: this.sameSite,
      maxAge: this.maxAge,
      expires: this.expires,
    });
  }
}

export type CookieInput = Cookie | readonly [string, string];

export function asCookie(cookie: CookieInput): Cookie {
  if (!(cookie instanceof Cookie)) return Cookie.new(cookie[0], cookie[1]);
  return cookie.clone();
}

/**
 * Fill attributes the cookie leaves unset (`cookie/mod.rs:22`). Outside an application the
 * defaults are `Path=/`, `SameSite=Lax`, and `HttpOnly` (`builder.rs:24`).
 */
export function applyDefaults(cookie: Cookie, config?: AppConfig): void {
  const session = config === undefined ? undefined : sessionOf(config);
  if (cookie.path === undefined) cookie.path = session?.path ?? "/";
  if (cookie.domain === undefined && session?.domain !== undefined) cookie.domain = session.domain;
  if (cookie.secure === undefined) cookie.secure = config === undefined ? false : secureCookie(config);
  if (cookie.httpOnly === undefined) cookie.httpOnly = session?.httpOnly ?? true;
  if (cookie.sameSite === undefined) cookie.sameSite = session?.sameSite ?? "lax";
}

/** `name=value` as `Cookie::encoded()` writes a request cookie, without attributes. */
export function cookiePair(name: string, value: string): string {
  return `${encodeComponent(name)}=${encodeComponent(value)}`;
}

function encodeComponent(value: string): string {
  let out = "";
  const bytes = Buffer.from(value, "utf8");
  for (const byte of bytes) {
    const safe = byte > 0x20 && byte < 0x7f && byte !== 0x22 && byte !== 0x2c && byte !== 0x3b && byte !== 0x5c;
    out += safe ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

function decodeComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** `Expires=Tue, 01 Jan 2030 00:00:00 GMT`. */
export function formatCookieDate(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${WEEKDAYS[date.getUTCDay()]}, ${pad(date.getUTCDate())} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} GMT`;
}

/** `cookie::encoded()` as a `Set-Cookie` value, or `undefined` when it isn't a valid header. */
export function serializeCookie(cookie: Cookie): string | undefined {
  const header = [
    `${encodeComponent(cookie.name)}=${encodeComponent(cookie.value)}`,
    cookie.httpOnly ? "HttpOnly" : undefined,
    cookie.sameSite === undefined ? undefined : `SameSite=${cookie.sameSite === "lax" ? "Lax" : cookie.sameSite === "strict" ? "Strict" : "None"}`,
    cookie.secure ? "Secure" : undefined,
    cookie.path === undefined ? undefined : `Path=${cookie.path}`,
    cookie.domain === undefined ? undefined : `Domain=${cookie.domain}`,
    cookie.maxAge === undefined ? undefined : `Max-Age=${Math.trunc(cookie.maxAge)}`,
    cookie.expires === undefined ? undefined : `Expires=${formatCookieDate(cookie.expires)}`,
  ].filter((part): part is string => part !== undefined).join("; ");
  if (hasControl(header)) return undefined;
  return header;
}

function hasControl(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f || code > 0x7f) return true;
  }
  return false;
}

export interface ParsedCookie {
  name: string;
  value: string;
  path?: string;
  domain?: string;
}

/** A `Set-Cookie` header, or `undefined` when it has no `=`. */
export function parseSetCookie(header: string): ParsedCookie | undefined {
  const [pair, ...attrs] = header.split(";");
  if (pair === undefined) return undefined;
  const eq = pair.indexOf("=");
  if (eq <= 0) return undefined;
  const parsed: ParsedCookie = {
    name: decodeComponent(pair.slice(0, eq).trim()),
    value: decodeComponent(pair.slice(eq + 1).trim()),
  };
  for (const attr of attrs) {
    const [rawName, ...rest] = attr.trim().split("=");
    const name = rawName?.trim().toLowerCase();
    const value = rest.join("=").trim();
    if (name === "path" && value !== "") parsed.path = value;
    if (name === "domain" && value !== "") parsed.domain = value;
  }
  return parsed;
}

/** `Cookie` request header pairs (`cookie/mod.rs:63`). */
export function parseCookieHeader(header: string | null): Array<[string, string]> {
  if (header === null || header === "") return [];
  const cookies: Array<[string, string]> = [];
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = decodeComponent(part.slice(0, eq).trim());
    const value = decodeComponent(part.slice(eq + 1).trim());
    if (name !== "") cookies.push([name, value]);
  }
  return cookies;
}

function sameScope(existing: ParsedCookie, cookie: Cookie): boolean {
  return existing.name === cookie.name && existing.path === cookie.path && existing.domain === cookie.domain;
}

/**
 * Add a cookie, replacing one with the same name, path, and domain (`response_headers.rs:98`).
 * Throws when the cookie isn't a valid header.
 */
export function attachCookie(headers: Headers, input: CookieInput, config?: AppConfig): void {
  const cookie = asCookie(input);
  applyDefaults(cookie, config ?? Context.current()?.config());
  const value = serializeCookie(cookie);
  if (value === undefined) {
    throw new HttpError(500, `the \`${cookie.name}\` cookie isn't a valid header`);
  }
  const kept = headers.getSetCookie().filter((header) => {
    const existing = parseSetCookie(header);
    return existing === undefined || !sameScope(existing, cookie);
  });
  headers.delete("set-cookie");
  for (const header of kept) headers.append("set-cookie", header);
  headers.append("set-cookie", value);
}

/** `Response::with_cookie`. An invalid cookie becomes the `500` the boundary renders. */
export function withCookie(response: Response, cookie: CookieInput): Response {
  if (PENDING_ERROR in response) return response;
  try {
    attachCookie(response.headers, cookie);
    return response;
  } catch (error) {
    return pendingError(error);
  }
}

/** `Response::without_cookie`. A name uses the default path and domain. */
export function withoutCookie(response: Response, cookie: CookieInput | string): Response {
  const removal = typeof cookie === "string" ? Cookie.new(cookie, "") : asCookie(cookie);
  removal.removal();
  return withCookie(response, removal);
}

export function cookieFromResponse(response: Response, name: string): string | undefined {
  for (const header of response.headers.getSetCookie()) {
    const parsed = parseSetCookie(header);
    if (parsed?.name === name) return parsed.value;
  }
  return undefined;
}
