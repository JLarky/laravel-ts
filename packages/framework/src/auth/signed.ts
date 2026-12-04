/**
 * Temporary signed URLs (`laravel-rust-http-0.1.4/src/routing/signed.rs`).
 *
 * The signature is HMAC-SHA256 of the origin, path, and query, keyed with the raw `APP_KEY`
 * string (including a `base64:` prefix), not the decoded cipher key. Previous keys only verify.
 */

import { HttpError } from "../http/response.ts";
import type { AppConfig } from "../foundation/config.ts";
import { hmacSign, hmacVerify } from "../crypt/hmac.ts";
import { systemNow } from "../session/clock.ts";

const SIGNATURE = "signature";
const EXPIRES = "expires";

/** A link that was changed, never signed, or has expired (`signed.rs` `InvalidSignature`). */
export class InvalidSignature extends HttpError {
  readonly kind: "incorrect" | "expired";

  constructor(kind: "incorrect" | "expired") {
    super(403, kind === "expired" ? "This link has expired." : "Invalid signature.");
    this.name = "InvalidSignature";
    this.kind = kind;
  }
}

export function signingKeys(config: AppConfig): string[] {
  return [config.key, ...(config.previousKeys ?? [])].filter((key): key is string => key !== undefined && key !== "");
}

/**
 * Absolute URL of `pattern` with `params` filled in, expiring at `expiresAt` (unix seconds).
 * `pattern` is a route such as `/verify-email/{id}/{hash}`.
 */
export function temporarySignedUrl(
  origin: string,
  pattern: string,
  params: Readonly<Record<string, string>>,
  expiresAt: number,
  key: string,
): string {
  let path = pattern.startsWith("/") ? pattern : `/${pattern}`;
  for (const [name, value] of Object.entries(params)) {
    if (name === SIGNATURE || name === EXPIRES) {
      throw new HttpError(500, `\`${name}\` is reserved in signed URLs: give the parameter another name`);
    }
    path = path.replaceAll(`{${name}}`, encodeURIComponent(value));
  }
  const query = `${EXPIRES}=${expiresAt}`;
  const signature = hmacSign(key, [payload(origin, path, query)]);
  const base = origin.replace(/\/$/, "");
  return `${base}${path}?${query}&${SIGNATURE}=${signature}`;
}

/**
 * Check a request URL (`signed.rs` `verify`). `query` is the raw query string without `?`.
 * Throws {@link InvalidSignature}.
 */
export function verifySignature(
  config: AppConfig,
  origin: string,
  path: string,
  query: string,
  ignore: readonly string[],
  nowSeconds = Math.floor(systemNow() / 1000),
): void {
  const keys = signingKeys(config);
  if (keys.length === 0) throw new InvalidSignature("incorrect");

  const signatures: string[] = [];
  const expires: string[] = [];
  const signed: string[] = [];
  const ignored = new Set(ignore);

  for (const part of query === "" ? [] : query.split("&")) {
    const [name, value] = decodePart(part);
    if (name === SIGNATURE) signatures.push(value);
    else if (name === EXPIRES) {
      expires.push(value);
      signed.push(part);
    } else if (!ignored.has(name)) signed.push(part);
  }

  if (signatures.length !== 1 || expires.length > 1) throw new InvalidSignature("incorrect");
  const signature = signatures[0]!;
  const signedQuery = signed.join("&");
  const body = payload(origin, path, signedQuery === "" ? undefined : signedQuery);
  if (!keys.some((key) => hmacVerify(key, [body], signature))) throw new InvalidSignature("incorrect");

  if (expires.length === 0) return;
  const expiry = Number(expires[0]);
  if (!Number.isInteger(expiry)) throw new InvalidSignature("incorrect");
  if (nowSeconds > expiry) throw new InvalidSignature("expired");
}

/** `signed.rs` `payload`: lowercase origin, default ports stripped, no trailing slash. */
function payload(origin: string, path: string, query: string | undefined): string {
  let normalized = origin.toLowerCase();
  if (normalized.startsWith("http://") && normalized.endsWith(":80")) normalized = normalized.slice(0, -3);
  else if (normalized.startsWith("https://") && normalized.endsWith(":443")) normalized = normalized.slice(0, -4);
  let body = `${normalized}${path}`.replace(/\/+$/, "");
  if (query !== undefined && query !== "") body += `?${query}`;
  return body;
}

function decodePart(part: string): [string, string] {
  const eq = part.indexOf("=");
  const rawName = eq === -1 ? part : part.slice(0, eq);
  const rawValue = eq === -1 ? "" : part.slice(eq + 1);
  return [formDecode(rawName), formDecode(rawValue)];
}

function formDecode(value: string): string {
  try {
    return decodeURIComponent(value.replaceAll("+", " "));
  } catch {
    return value;
  }
}
