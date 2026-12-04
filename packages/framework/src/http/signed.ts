/** `routing/signed.rs` — storage temporary URLs and future route signing. */

import { createHmac, timingSafeEqual } from "node:crypto";

const SIGNATURE = "signature";
const EXPIRES = "expires";

export type InvalidSignature = "incorrect" | "expired";

export interface SigningApp {
  key?: string;
  previousKeys?: readonly string[];
  signedUrlIgnore?: readonly string[];
}

function payload(origin: string, path: string, query: string | undefined): string {
  let normalizedOrigin = origin.toLowerCase();
  if (normalizedOrigin.startsWith("http://") && normalizedOrigin.endsWith(":80")) {
    normalizedOrigin = normalizedOrigin.slice(0, -3);
  } else if (normalizedOrigin.startsWith("https://") && normalizedOrigin.endsWith(":443")) {
    normalizedOrigin = normalizedOrigin.slice(0, -4);
  }
  let out = `${normalizedOrigin}${path}`.replace(/\/$/, "");
  if (query && query.length > 0) out += `?${query}`;
  return out;
}

function sign(key: string, parts: readonly string[]): string {
  const mac = createHmac("sha256", key);
  for (const part of parts) mac.update(part, "utf8");
  return mac.digest("hex");
}

function keys(app: SigningApp): string[] {
  const all = [app.key, ...(app.previousKeys ?? [])].filter((k): k is string => Boolean(k && k.length > 0));
  return all;
}

export function signPath(app: SigningApp, origin: string, pathWithQuery: string): string {
  const key = app.key;
  if (!key) throw new Error("URLs can't be signed without an `APP_KEY`");
  const qIndex = pathWithQuery.indexOf("?");
  const path = qIndex === -1 ? pathWithQuery : pathWithQuery.slice(0, qIndex);
  const query = qIndex === -1 ? undefined : pathWithQuery.slice(qIndex + 1);
  const signature = sign(key, [payload(origin, path, query)]);
  const queryPrefix = query ? `${query}&` : "";
  return `${origin}${path}?${queryPrefix}${SIGNATURE}=${signature}`;
}

function decodePair(part: string): [string, string] {
  const eq = part.indexOf("=");
  if (eq === -1) return [decodeURIComponent(part), ""];
  return [decodeURIComponent(part.slice(0, eq)), decodeURIComponent(part.slice(eq + 1))];
}

export function verify(
  app: SigningApp,
  origin: string,
  path: string,
  query: string | undefined,
  ignore: readonly string[] = [],
  nowSeconds: number,
): InvalidSignature | undefined {
  const signatures: string[] = [];
  const expires: string[] = [];
  const signed: string[] = [];
  const ignored = new Set([...(app.signedUrlIgnore ?? []), ...ignore]);

  for (const part of (query ?? "").split("&").filter(Boolean)) {
    const [name, value] = decodePair(part);
    if (name === SIGNATURE) signatures.push(value);
    else if (name === EXPIRES) {
      expires.push(value);
      signed.push(part);
    } else if (!ignored.has(name)) signed.push(part);
  }
  if (signatures.length !== 1 || expires.length > 1) return "incorrect";
  const signedQuery = signed.join("&");
  const payloadText = payload(origin, path, signedQuery || undefined);
  const ok = keys(app).some((key) => {
    const expected = sign(key, [payloadText]);
    try {
      return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(signatures[0]!, "utf8"));
    } catch {
      return false;
    }
  });
  if (!ok) return "incorrect";
  if (expires.length === 1) {
    const exp = Number(expires[0]);
    if (!Number.isFinite(exp) || nowSeconds > exp) return "expired";
  }
  return undefined;
}