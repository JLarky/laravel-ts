/**
 * AWS Signature Version 4 for SES `SendEmail` (`ses.rs` uses the AWS SDK; this is the same
 * `POST /v2/email/outbound-emails` call, signed with `crypto.subtle`). Service name `ses`.
 */

export interface SigV4Request {
  method: string;
  url: string;
  region: string;
  service: string;
  body: string;
  key: string;
  secret: string;
  token?: string;
  now?: Date;
}

export async function sign(request: SigV4Request): Promise<Headers> {
  const url = new URL(request.url);
  const now = request.now ?? new Date();
  const amzDate = stamp(now);
  const date = amzDate.slice(0, 8);
  const payloadHash = await sha256Hex(request.body);
  const host = url.port === "" ? url.hostname : `${url.hostname}:${url.port}`;
  const headers = new Map<string, string>([
    ["content-type", "application/json"],
    ["host", host],
    ["x-amz-date", amzDate],
  ]);
  if (request.token) headers.set("x-amz-security-token", request.token);
  const names = [...headers.keys()].sort();
  const canonicalHeaders = names.map((name) => `${name}:${headers.get(name)}\n`).join("");
  const signedHeaders = names.join(";");
  const canonical = [
    request.method,
    encodePath(url.pathname),
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const scope = `${date}/${request.region}/${request.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonical)].join("\n");
  const signingKey = await hmac(
    await hmac(await hmac(await hmac(`AWS4${request.secret}`, date), request.region), request.service),
    "aws4_request",
  );
  const signature = hex(await hmac(signingKey, toSign));
  const out = new Headers();
  out.set("content-type", "application/json");
  out.set("x-amz-date", amzDate);
  if (request.token) out.set("x-amz-security-token", request.token);
  out.set(
    "authorization",
    `AWS4-HMAC-SHA256 Credential=${request.key}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  );
  return out;
}

function stamp(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
}

function encodePath(path: string): string {
  return path.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return hex(new Uint8Array(digest));
}

async function hmac(key: Uint8Array | string, data: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey("raw", arrayBuffer(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signed = await crypto.subtle.sign("HMAC", cryptoKey, arrayBuffer(data));
  return new Uint8Array(signed);
}

function arrayBuffer(value: Uint8Array | string): ArrayBuffer {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
