/** `storage/web.rs` */

import { Context } from "../foundation/context.ts";
import type { AppConfig } from "../foundation/config.ts";
import { signPath, verify } from "../http/signed.ts";
import { HttpError } from "../http/response.ts";
import type { RequestState } from "../http/state.ts";
import { DEFAULT_UPLOAD_BYTES } from "../http/middleware/limits.ts";
import { systemNow } from "../session/clock.ts";
import type { FilesystemsConfig } from "./config.ts";
import { mountedDisk } from "./mounts.ts";
import { Disk } from "./disk.ts";
import { invalidPath, unsupported } from "./error.ts";
import { normalize } from "./normalize.ts";
import { storageManager } from "./manager.ts";
import { byteRange as parseByteRange } from "./range.ts";
import { AppError } from "./app-error.ts";
import { NotFound } from "./error.ts";
import { defaultFilesystems } from "./config.ts";
import { sliceStream } from "./types.ts";
import { PENDING_STORAGE } from "../http/response.ts";

export interface SignedRequest {
  url: string;
  method: "GET" | "PUT" | "HEAD";
  headers: Headers;
}

export class FileResponse {
  readonly #disk: Disk;
  readonly #path: string;
  #name: string;
  #attachment: boolean;
  #contentType?: string;

  constructor(disk: Disk, path: string, name: string, attachment: boolean, contentType?: string) {
    this.#disk = disk;
    this.#path = path;
    this.#name = name;
    this.#attachment = attachment;
    this.#contentType = contentType;
  }

  name(name: string): FileResponse {
    return new FileResponse(this.#disk, this.#path, name, this.#attachment, this.#contentType);
  }

  contentType(contentType: string): FileResponse {
    return new FileResponse(this.#disk, this.#path, this.#name, this.#attachment, contentType);
  }

  async serve(method: string, headers: Headers): Promise<Response> {
    const mapNotFound = (error: unknown): never => {
      if (error instanceof AppError && error.is(NotFound)) throw new HttpError(404);
      throw error;
    };
    const isHead = method === "HEAD";
    const isGet = method === "GET";
    const rangeHeader = isGet && !headers.has("if-range") ? headers.get("range") ?? undefined : undefined;
    let metadata;
    let stream: AsyncIterable<Uint8Array> | undefined;
    let positioned = false;
    try {
      if (isHead) {
        metadata = await this.#disk.metadata(this.#path);
      } else {
        const read = await this.#disk.readForServe(this.#path, rangeHeader);
        metadata = read.metadata;
        stream = read.stream;
        positioned = read.positioned;
      }
    } catch (error) {
      mapNotFound(error);
    }
    const size = metadata!.size;
    const contentType = this.#contentType ?? metadata!.contentType ?? "application/octet-stream";
    const headersOut = new Headers({
      "content-type": contentType,
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
      "accept-ranges": "bytes",
      "content-disposition": contentDisposition(this.#attachment ? "attachment" : "inline", this.#name),
    });
    const parsed = rangeHeader ? parseByteRange(rangeHeader, size) : null;
    let start = 0;
    let length = size;
    let status = 200;
    if (parsed === undefined) {
      status = 416;
      headersOut.set("content-range", `bytes */${size}`);
    } else if (parsed) {
      status = 206;
      start = parsed.start;
      length = parsed.length;
      headersOut.set("content-range", `bytes ${start}-${start + length - 1}/${size}`);
    }
    headersOut.set("content-length", String(length));
    if (isHead || !stream) return new Response(null, { status, headers: headersOut });
    const body = sliceStream(stream, positioned ? 0 : start, length);
    return new Response(readableFromAsync(body), { status, headers: headersOut });
  }

  toResponse(): Response {
    const response = new Response(null);
    Object.defineProperty(response, PENDING_STORAGE, { value: this });
    return response;
  }
}

export function diskDownload(disk: Disk, path: string): FileResponse {
  const normalized = normalize(path, false);
  const name = normalized.split("/").pop() ?? normalized;
  const file = new FileResponse(disk, normalized, name, true);
  return file;
}

export function diskResponse(disk: Disk, path: string): FileResponse {
  const normalized = normalize(path, false);
  const name = normalized.split("/").pop() ?? normalized;
  return new FileResponse(disk, normalized, name, false);
}

export async function diskUrl(disk: Disk, path: string): Promise<string> {
  const normalized = normalize(path, false);
  const store = disk.writeStore();
  const fake = disk.fakeWithoutMount();
  if (fake) return appOriginUrl(`${encodeSegment(fake)}/${encodePath(normalized)}`);
  const base = disk.publicUrl();
  if (!base) throw unsupported("this disk has no public URL");
  const trimmed = base.replace(/\/$/, "");
  const url = `${trimmed}/${encodePath(normalized)}`;
  if (trimmed.startsWith("/")) {
    requireRegisteredMount(store, url);
    return `${Context.expect("storage::Disk::url()").origin()}${url}`;
  }
  return url;
}

export async function diskTemporaryUrl(disk: Disk, path: string, expiresSeconds: number): Promise<string> {
  const signed = await signedRequest(disk.writeStore(), path, expiresSeconds, false);
  return signed.url;
}

export async function diskTemporaryUploadUrl(disk: Disk, path: string, expiresSeconds: number): Promise<SignedRequest> {
  return signedRequest(disk.writeStore(), path, expiresSeconds, true);
}

async function signedRequest(
  store: ReturnType<Disk["writeStore"]> extends infer S ? S : never,
  path: string,
  expiresSeconds: number,
  upload: boolean,
): Promise<SignedRequest> {
  const normalized = normalize(path, false);
  const operation = upload ? "upload" : "download";
  const expires = Math.floor(systemNow() / 1000) + expiresSeconds;
  const query = `expires=${expires}&operation=${operation}`;
  const mount = store.kind === "local" ? store.driver.mount : undefined;
  const fake = store.kind === "local" && !store.driver.mount && store.driver.fake ? store.driver.fake.name : undefined;
  let url: string;
  if (mount) {
    const p = `${mount.replace(/\/$/, "")}/${encodePath(normalized)}`;
    requireRegisteredMount(store, p);
    const ctx = Context.expect("storage temporary URLs");
    const app: import("../http/signed.ts").SigningApp = {
      key: ctx.config().key,
      previousKeys: ctx.config().previousKeys,
      signedUrlIgnore: [],
    };
    url = signPath(app, ctx.origin(), `${p}?${query}`);
  } else if (fake) {
    url = appOriginUrl(`${encodeSegment(fake)}/${encodePath(normalized)}?${query}`);
  } else {
    throw unsupported("local disks use application-signed URLs");
  }
  return { url, method: upload ? "PUT" : "GET", headers: new Headers() };
}

function requireRegisteredMount(store: ReturnType<Disk["writeStore"]>, path: string): void {
  if (!storageManager().ownsMount(store, path)) {
    throw unsupported("local URLs require a configured, named disk mount that serves the requested path");
  }
}

function appOriginUrl(pathAndQuery: string): string {
  return `${Context.expect("storage URL").origin()}/${pathAndQuery.replace(/^\//, "")}`;
}

export function validateFilesystemMounts(config: FilesystemsConfig): string[] {
  const mounts = new Set<string>();
  const errors: string[] = [];
  for (const [name, disk] of config.disks) {
    if (disk.driver !== "local") continue;
    const mount = disk.config.mount;
    if (!mount) continue;
    const bad = !mount.startsWith("/") || mount.endsWith("/")
      || /[?#%{}\\]/.test(mount)
      || mount.split("/").slice(1).some((p) => p === "" || p === "." || p === "..");
    if (bad) errors.push(`storage disk \`${name}\` needs a non-root URL mount with plain path segments`);
    if (mounts.has(mount)) errors.push(`storage URL mount \`${mount}\` is configured more than once`);
    mounts.add(mount);
  }
  return errors;
}

export async function serveStorage(
  request: Request,
  state: RequestState,
  config: AppConfig,
): Promise<Response | undefined> {
  const filesystems = config.filesystems ?? defaultFilesystems();
  const match = mountedDisk(filesystems, new URL(request.url).pathname);
  if (!match) return undefined;
  const [diskName, local] = match;
  const tail = new URL(request.url).pathname.slice(match[1].mount!.length + 1);
  try {
    return await serveFile(request, state, diskName, Boolean(local.public), tail, config);
  } catch (error) {
    if (error instanceof HttpError) return new Response(null, { status: error.status });
    throw error;
  }
}

function uploadLimitFor(state: RequestState): number | null {
  const limit = state.uploadLimit === undefined ? DEFAULT_UPLOAD_BYTES : state.uploadLimit;
  return limit;
}

async function serveFile(
  request: Request,
  state: RequestState,
  diskName: string,
  isPublic: boolean,
  tail: string,
  config: AppConfig,
): Promise<Response> {
  const method = request.method;
  if (method !== "GET" && method !== "HEAD" && method !== "PUT") {
    return new Response(null, { status: 405, headers: { allow: "GET, HEAD, PUT" } });
  }
  const upload = method === "PUT";
  const url = new URL(request.url);
  const params = [...url.searchParams.entries()];
  const operations = params.filter(([k]) => k === "operation").map(([, v]) => v);
  if (!isPublic || upload || operations.length > 0) {
    const expected = upload ? "upload" : "download";
    const expires = params.filter(([k]) => k === "expires");
    if (operations.length !== 1 || operations[0] !== expected || expires.length !== 1) {
      throw new HttpError(404);
    }
    const ctx = Context.expect("storage serving");
    const invalid = verify(
      { key: config.key, previousKeys: config.previousKeys, signedUrlIgnore: [] },
      ctx.origin(),
      url.pathname,
      url.search?.slice(1),
      [],
      Math.floor(systemNow() / 1000),
    );
    if (invalid) throw new HttpError(404);
  }
  let key: string;
  try {
    key = normalize(decodeURIComponent(tail), false);
  } catch {
    throw new HttpError(404);
  }
  const disk = storageManager().disk(diskName);
  if (upload) {
    const body = request.body;
    if (!body) throw new HttpError(413);
    const maxUpload = uploadLimitFor(state);
    const contentLength = request.headers.get("content-length");
    if (maxUpload !== null && contentLength !== null && /^\d+$/.test(contentLength)
      && Number(contentLength) > maxUpload) {
      throw new HttpError(413, "The POST data is too large.");
    }
    await disk.writeStream(key, readWebStreamLimited(body, maxUpload));
    return new Response(null, { status: 204 });
  }
  const file = diskResponse(disk, key);
  const response = await file.serve(method, request.headers);
  if (!isPublic) response.headers.set("cache-control", "private, no-store");
  return response;
}

async function* readWebStreamLimited(
  body: ReadableStream<Uint8Array>,
  maxBytes: number | null,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (maxBytes !== null && total > maxBytes) throw new HttpError(413, "The POST data is too large.");
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

function readableFromAsync(gen: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const iterator = gen[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await iterator.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
  });
}

function encodePath(path: string): string {
  return path.split("/").map(encodeSegment).join("/");
}

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment);
}

function contentDisposition(kind: string, name: string): string {
  const escaped = name.replace(/"/g, '\\"');
  return `${kind}; filename="${escaped}"`;
}

export async function resolvePendingStorage(
  pending: FileResponse,
  method: string,
  headers: Headers,
): Promise<Response> {
  try {
    return await pending.serve(method, headers);
  } catch (error) {
    const { AppError } = await import("./app-error.ts");
    const { NotFound } = await import("./error.ts");
    if (error instanceof AppError && error.is(NotFound)) return new Response(null, { status: 404 });
    throw error;
  }
}