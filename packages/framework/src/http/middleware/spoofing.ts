import { bodyKind, withinGlobalBodyLimit } from "./limits.ts";
import type { Middleware, Next } from "../pipeline.ts";
import { rebuildRequest, type JsonMap } from "../state.ts";
import type { RequestState } from "../state.ts";

const PEEKED = 64 * 1024;

/**
 * `SpoofMethods`. Only a `POST` can change method, and only into `PUT`, `PATCH`, or `DELETE`.
 * On any other method, including a GET with no body, the only work is the method comparison:
 * the content type is not inspected and the body is not read.
 *
 * When it is a `POST`, the `X-HTTP-Method-Override` header wins, then a multipart `_method` text
 * field that appears before the first file, then a urlencoded body that has a `Content-Length`
 * within the global 2 MiB limit, then the `_method` query parameter.
 *
 * A multipart body is peeked only when `Content-Length` is present and at most 64 KiB, then
 * replayed. Rust streams that prefix without requiring a length; this slice has no multipart
 * uploads on the benchmark path.
 */
export class SpoofMethods implements Middleware {
  readonly name = "SpoofMethods";

  async handle(request: RequestState, next: Next): Promise<Response> {
    if (request.method === "POST") {
      const method = await spoofed(request);
      if (method !== undefined) applyMethod(request, method);
    }
    return next(request);
  }
}

function spoofable(method: string): string | undefined {
  const upper = method.toUpperCase();
  return upper === "PUT" || upper === "PATCH" || upper === "DELETE" ? upper : undefined;
}

async function spoofed(request: RequestState): Promise<string | undefined> {
  const override = request.fetch.headers.get("x-http-method-override");
  if (override !== null) return spoofable(override);

  if (bodyKind(request.fetch.headers) === "multipart") {
    const peeked = await peekMethod(request);
    if (peeked !== undefined) return spoofable(peeked);
  }

  if (bodyKind(request.fetch.headers) === "form" && withinGlobalBodyLimit(request.fetch.headers)) {
    await loadForm(request);
  }

  const fromBody = request.input._method;
  const method = typeof fromBody === "string" ? fromBody : queryParam(request.fetch.url, "_method");
  return method === undefined ? undefined : spoofable(method);
}

function queryParam(url: string, name: string): string | undefined {
  const values = new URL(url).searchParams.getAll(name);
  return values.length === 0 ? undefined : values[values.length - 1];
}

async function loadForm(request: RequestState): Promise<void> {
  const bytes = new Uint8Array(await request.fetch.arrayBuffer());
  const params = new URLSearchParams(new TextDecoder().decode(bytes));
  const input: JsonMap = Object.create(null);
  for (const [key, value] of params) input[key] = value;
  for (const transform of request.transforms ?? []) transform(input);
  request.input = input;
  request.fetch = new Request(request.fetch.url, {
    method: request.method,
    headers: request.fetch.headers,
    body: bytes,
    signal: request.fetch.signal,
  });
}

async function peekMethod(request: RequestState): Promise<string | undefined> {
  const header = request.fetch.headers.get("content-type") ?? "";
  const length = request.fetch.headers.get("content-length");
  if (length === null || !/^\d+$/.test(length) || Number(length) > PEEKED) return undefined;
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(header);
  const marker = boundary?.[1] ?? boundary?.[2]?.trim();
  if (!marker) return undefined;

  const bytes = new Uint8Array(await request.fetch.arrayBuffer());
  request.fetch = new Request(request.fetch.url, {
    method: request.method,
    headers: request.fetch.headers,
    body: bytes,
    signal: request.fetch.signal,
  });

  const text = new TextDecoder().decode(bytes);
  const parts = text.split(`--${marker}`);
  for (const part of parts) {
    const split = part.indexOf("\r\n\r\n");
    if (split === -1) continue;
    const headers = part.slice(0, split);
    if (/filename=/i.test(headers)) return undefined;
    const name = /name="([^"]*)"/i.exec(headers);
    if (name?.[1] === "_method") {
      const value = part.slice(split + 4).replace(/\r\n$/, "");
      return value;
    }
  }
  return undefined;
}

function applyMethod(request: RequestState, method: string): void {
  request.method = method;
  if (request.fetch.bodyUsed || request.fetch.body) {
    if (request.fetch.bodyUsed) return;
    request.fetch = rebuildRequest(request.fetch, new URL(request.fetch.url), request.fetch.headers, method);
    return;
  }
  request.fetch = new Request(request.fetch.url, {
    method,
    headers: request.fetch.headers,
    signal: request.fetch.signal,
  });
}
