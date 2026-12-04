import { joinPath } from "./paths.ts";
import { encodeForm } from "./encode.ts";
import type { FilePart } from "./attachment.ts";
import { assertFileNameSafe } from "./attachment.ts";
import type { Request, SentBody, SentFile } from "./request.ts";
import { ClientHttpError, InvalidRequest } from "./error.ts";
import { readFileBytes } from "./io.ts";

export type Payload =
  | { tag: "empty" }
  | { tag: "bytes"; body: Uint8Array; contentType?: string }
  | { tag: "form"; fields: [string, string][] }
  | { tag: "file"; path: string; contentType?: string };

export interface PreparedBody {
  headers: Map<string, string>;
  initBody: BodyInit | undefined;
  contentLength?: number;
  snapshot: () => Promise<SentBody>;
}

export async function prepareBody(
  method: string,
  payload: Payload,
  attachments: FilePart[],
  headers: Map<string, string>,
  basePath: string,
): Promise<PreparedBody> {
  if (attachments.length === 0) {
    switch (payload.tag) {
      case "empty":
        return emptyBody(method, headers);
      case "bytes":
        if (payload.contentType) headers.set("content-type", payload.contentType);
        return {
          headers,
          initBody: payload.body.byteLength ? payload.body as BodyInit : undefined,
          contentLength: expectsBody(method) && !headers.has("content-length") ? 0 : undefined,
          snapshot: async () => ({ tag: "bytes", body: payload.body }),
        };
      case "form": {
        const encoded = encodeForm(payload.fields);
        headers.set("content-type", "application/x-www-form-urlencoded");
        const bytes = new TextEncoder().encode(encoded);
        return {
          headers,
          initBody: bytes as BodyInit,
          snapshot: async () => ({ tag: "bytes", body: bytes }),
        };
      }
      case "file": {
        const path = resolvePath(basePath, payload.path);
        const bytes = await readBytes(path);
        if (payload.contentType) headers.set("content-type", payload.contentType);
        headers.set("content-length", String(bytes.byteLength));
        return {
          headers,
          initBody: bytes as BodyInit,
          snapshot: async () => ({ tag: "bytes", body: bytes }),
        };
      }
    }
  }

  if (payload.tag === "bytes" || payload.tag === "file") {
    throw ClientHttpError.invalid(new InvalidRequest(
      "files can't be attached to a JSON or raw body: give the other fields to `form` instead",
    ));
  }

  const fields = payload.tag === "form" ? payload.fields : [];
  headers.delete("content-type");

  for (const part of attachments) {
    const bad = assertFileNameSafe(part.attachment.fileName, part.name);
    if (bad) throw bad;
  }

  const form = new FormData();
  for (const [name, value] of fields) form.append(name, value);
  const files: SentFile[] = [];
  for (const part of attachments) {
    const contents = await part.attachment.read(basePath);
    const blob = new Blob([contents as BlobPart], { type: part.attachment.contentType() });
    form.append(part.name, blob, part.attachment.fileName);
    files.push({
      name: part.name,
      fileName: part.attachment.fileName,
      contentType: part.attachment.contentType(),
      contents,
    });
  }

  return {
    headers,
    initBody: form,
    snapshot: async () => ({ tag: "multipart", fields: [...fields], files }),
  };
}

function emptyBody(method: string, headers: Map<string, string>): PreparedBody {
  const len = expectsBody(method) && !headers.has("content-length") ? 0 : undefined;
  if (len === 0) headers.set("content-length", "0");
  return {
    headers,
    initBody: undefined,
    contentLength: len,
    snapshot: async () => ({ tag: "bytes", body: new Uint8Array() }),
  };
}

function expectsBody(method: string): boolean {
  return method === "POST" || method === "PUT" || method === "PATCH";
}

function resolvePath(basePath: string, path: string): string {
  return path.startsWith("/") ? path : joinPath(basePath, path);
}

async function readBytes(path: string): Promise<Uint8Array> {
  try {
    return await readFileBytes(path);
  } catch (error) {
    throw ClientHttpError.invalid(
      new InvalidRequest(`the file \`${path}\` can't be read`, "request", error),
    );
  }
}

export function headersToRecord(headers: Map<string, string>): Headers {
  const h = new Headers();
  for (const [k, v] of headers) h.set(k, v);
  return h;
}

export async function snapshotRequest(
  request: Request,
  body: PreparedBody,
): Promise<Request> {
  const sent = await body.snapshot();
  request.body = sent;
  return request;
}