/**
 * CSRF protection (`laravel-rust-http-0.1.4/src/session/forgery.rs`).
 *
 * `GET`, `HEAD`, and `OPTIONS` pass. Any other request passes on `Sec-Fetch-Site: same-origin`
 * (and `same-site` when that's allowed), or when it carries the session token in `_token`, then
 * `X-CSRF-TOKEN`, then `X-XSRF-TOKEN`. The last of those is the encrypted `XSRF-TOKEN` cookie.
 * A mismatch is `419`. `originOnly` is `403` and sets no cookie (`forgery.rs:71`).
 */

import { timingSafeEqual } from "node:crypto";
import { decryptValue, requireEncrypter } from "../cookie/encrypt.ts";
import { attachCookie, Cookie } from "../cookie/cookie.ts";
import { Context } from "../foundation/context.ts";
import { HttpError } from "../http/response.ts";
import type { Middleware, Next } from "../http/pipeline.ts";
import { bodyKind, DEFAULT_BODY_BYTES, DEFAULT_UPLOAD_BYTES } from "../http/middleware/limits.ts";
import { NO_INPUT, type JsonMap, type RequestState } from "../http/state.ts";
import { webBag } from "./bag.ts";
import { sessionOf } from "./config.ts";
import { Session } from "./session.ts";

const XSRF_COOKIE = "XSRF-TOKEN";

export class PreventRequestForgery implements Middleware {
  readonly name = "PreventRequestForgery";
  readonly #except: readonly string[];
  readonly #originOnly: boolean;
  readonly #allowSameSite: boolean;

  constructor(options: { except?: readonly string[]; originOnly?: boolean; allowSameSite?: boolean } = {}) {
    this.#except = options.except ?? [];
    this.#originOnly = options.originOnly ?? false;
    this.#allowSameSite = options.allowSameSite ?? false;
  }

  static new(): PreventRequestForgery {
    return new PreventRequestForgery();
  }

  except(paths: readonly string[]): PreventRequestForgery {
    return new PreventRequestForgery({
      except: [...this.#except, ...paths],
      originOnly: this.#originOnly,
      allowSameSite: this.#allowSameSite,
    });
  }

  originOnly(): PreventRequestForgery {
    return new PreventRequestForgery({ except: this.#except, originOnly: true, allowSameSite: this.#allowSameSite });
  }

  allowSameSite(): PreventRequestForgery {
    return new PreventRequestForgery({ except: this.#except, originOnly: this.#originOnly, allowSameSite: true });
  }

  async handle(request: RequestState, next: Next): Promise<Response> {
    const session = webBag(request).session;
    if (!(session instanceof Session)) {
      throw new HttpError(500, "PreventRequestForgery needs a session: it must run after StartSession");
    }
    const reading = request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS";
    const excepted = this.#except.some((pattern) => resembles(request.pathname, pattern));
    const allowed = reading
      || excepted
      || this.originAllows(request)
      || await tokensMatch(request, session);
    if (!allowed) throw new HttpError(419, "CSRF token mismatch.");

    const response = await next(request);
    if (!this.#originOnly) {
      const config = Context.expect("PreventRequestForgery").config();
      const sessionConfig = sessionOf(config);
      attachCookie(response.headers, new Cookie(XSRF_COOKIE, session.token(), {
        path: sessionConfig.path,
        domain: sessionConfig.domain,
        secure: sessionConfig.secure,
        httpOnly: false,
        sameSite: sessionConfig.sameSite,
        maxAge: sessionConfig.expireOnClose ? undefined : sessionConfig.lifetime,
      }), config);
    }
    return response;
  }

  /** `has_valid_origin` (`forgery.rs:90`). `originOnly` throws 403 instead of falling through. */
  private originAllows(request: RequestState): boolean {
    const site = request.fetch.headers.get("sec-fetch-site");
    if (site === "same-origin") return true;
    if (site === "same-site" && this.#allowSameSite) return true;
    if (this.#originOnly) throw new HttpError(403, "Origin mismatch.");
    return false;
  }
}

async function tokensMatch(request: RequestState, session: Session): Promise<boolean> {
  const token = await readToken(request);
  if (token === undefined || token === "") return false;
  return constantTimeEquals(token, session.token());
}

async function readToken(request: RequestState): Promise<string | undefined> {
  const kind = bodyKind(request.fetch.headers);
  const mayRead = mayReadBody(request, kind);
  if (kind === "multipart") {
    const peeked = await peekField(request, "_token");
    if (peeked !== undefined && peeked !== "") return peeked;
  } else if (mayRead && kind !== "other") {
    await loadInput(request, kind);
  }
  const field = inputToken(request);
  if (field !== undefined && field !== "") return field;
  const csrf = request.fetch.headers.get("x-csrf-token");
  if (csrf !== null && csrf !== "") return csrf;
  const xsrf = xsrfToken(request);
  if (xsrf !== undefined && xsrf !== "") return xsrf;
  return undefined;
}

function inputToken(request: RequestState): string | undefined {
  if (request.input === NO_INPUT) return undefined;
  const token = request.input._token;
  return typeof token === "string" ? token : undefined;
}

function xsrfToken(request: RequestState): string | undefined {
  const header = request.fetch.headers.get("x-xsrf-token");
  if (header === null || header === "") return undefined;
  try {
    return decryptValue(XSRF_COOKIE, header, requireEncrypter());
  } catch {
    return undefined;
  }
}

function mayReadBody(request: RequestState, kind: ReturnType<typeof bodyKind>): boolean {
  const bag = webBag(request);
  const limit = kind === "multipart" ? bag.uploadLimit : bag.bodyLimit;
  return limit !== null;
}

async function loadInput(request: RequestState, kind: ReturnType<typeof bodyKind>): Promise<void> {
  // `TrimStrings` replaces `NO_INPUT` with an empty map when it registers. That is not a loaded body.
  if (request.input !== NO_INPUT && Object.keys(request.input).length > 0) return;
  const length = request.fetch.headers.get("content-length");
  const max = kind === "multipart"
    ? webBag(request).uploadLimit ?? DEFAULT_UPLOAD_BYTES
    : webBag(request).bodyLimit ?? DEFAULT_BODY_BYTES;
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > max)) return;
  const bytes = new Uint8Array(await request.fetch.arrayBuffer());
  if (bytes.byteLength > max) {
    request.fetch = replay(request, bytes);
    return;
  }
  request.fetch = new Request(request.fetch.url, {
    method: request.method,
    headers: request.fetch.headers,
    body: new Blob([bytes as BlobPart]),
    signal: request.fetch.signal,
  });
  const text = new TextDecoder().decode(bytes);
  const input: JsonMap = Object.create(null);
  if (kind === "json") {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        Object.assign(input, parsed);
      }
    } catch {
      return;
    }
  } else if (kind === "form") {
    for (const [key, value] of new URLSearchParams(text)) input[key] = value;
  } else {
    return;
  }
  for (const transform of request.transforms ?? []) transform(input);
  request.input = input;
}

/** A `_token` text field before the first file (`forgery.rs:109`). The body is replayed. */
async function peekField(request: RequestState, field: string): Promise<string | undefined> {
  const header = request.fetch.headers.get("content-type") ?? "";
  const length = request.fetch.headers.get("content-length");
  const configured = webBag(request).uploadLimit;
  const max = configured === undefined ? DEFAULT_UPLOAD_BYTES : configured;
  if (max === null || (length !== null && (!/^\d+$/.test(length) || Number(length) > max))) return undefined;
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(header);
  const marker = boundary?.[1] ?? boundary?.[2]?.trim();
  if (!marker) return undefined;
  const bytes = new Uint8Array(await request.fetch.arrayBuffer());
  request.fetch = replay(request, bytes);
  if (bytes.byteLength > max) return undefined;
  const text = new TextDecoder().decode(bytes);
  for (const part of text.split(`--${marker}`)) {
    const split = part.indexOf("\r\n\r\n");
    if (split === -1) continue;
    const headers = part.slice(0, split);
    if (/filename=/i.test(headers)) return undefined;
    const name = /name="([^"]*)"/i.exec(headers);
    if (name?.[1] === field) return part.slice(split + 4).replace(/\r\n$/, "");
  }
  return undefined;
}

function replay(request: RequestState, bytes: Uint8Array): Request {
  return new Request(request.fetch.url, {
    method: request.method,
    headers: request.fetch.headers,
    body: new Blob([bytes as BlobPart]),
    signal: request.fetch.signal,
  });
}

function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** `str/text.rs:185` `resembles`, after trimming slashes (`request.rs:524`). */
export function resembles(path: string, pattern: string): boolean {
  const value = path.replace(/^\/+|\/+$/g, "");
  const wanted = pattern.replace(/^\/+|\/+$/g, "");
  let p = 0;
  let v = 0;
  let star: [number, number] | undefined;
  while (v < value.length) {
    if (p < wanted.length && wanted[p] === "*") {
      star = [p, v];
      p += 1;
    } else if (p < wanted.length && wanted[p] === value[v]) {
      p += 1;
      v += 1;
    } else if (star !== undefined) {
      p = star[0] + 1;
      v = star[1] + 1;
      star = [star[0], star[1] + 1];
    } else {
      return false;
    }
  }
  return wanted.slice(p).split("").every((character) => character === "*");
}
