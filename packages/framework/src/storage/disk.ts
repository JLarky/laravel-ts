/** `storage/disk.rs` */

import { AppError } from "./app-error.ts";
import type { Promotion } from "./config.ts";
import { NotFound, invalidPath, notFound, tooLarge, unsupported } from "./error.ts";
import type { LocalDriver } from "./local-driver.ts";
import { normalize } from "./normalize.ts";
import { randomString } from "./random.ts";
import type { Contents, Metadata, ReadFile } from "./types.ts";
import { collectStream, toBytes } from "./types.ts";

export type { Metadata, ReadFile, Contents };

export type Store =
  | { kind: "local"; driver: LocalDriver }
  | { kind: "unavailable"; label: string };

type Backend =
  | { kind: "store"; store: Store }
  | { kind: "read_through"; primary: Disk; fallback: Disk; promotion: Promotion };

export class Disk {
  readonly #backend: Backend;

  constructor(backend: Backend) {
    this.#backend = backend;
  }

  backend(): Backend {
    return this.#backend;
  }

  async put(path: string, contents: Contents): Promise<void> {
    const data = toBytes(contents);
    await this.writeStream(path, (async function* () { yield data; })());
  }

  async writeStream(path: string, stream: AsyncIterable<Uint8Array>): Promise<void> {
    const normalized = normalize(path, false);
    await storeWrite(this.writeStore(), normalized, stream);
  }

  async putFile(directory: string, file: { path(): string; extension(): string | undefined }): Promise<string> {
    let name = randomString(40);
    const ext = file.extension();
    if (ext) name += `.${ext}`;
    return this.putFileAs(directory, file, name);
  }

  async putFileAs(directory: string, file: { path(): string }, name: string): Promise<string> {
    const dir = normalize(directory, true);
    const base = normalize(name, false);
    const full = dir === "" ? base : `${dir}/${base}`;
    const { createReadStream } = await import("node:fs");
    const nodeStream = createReadStream(file.path());
    async function* gen(): AsyncGenerator<Uint8Array> {
      for await (const chunk of nodeStream) yield chunk as Uint8Array;
    }
    await this.writeStream(full, gen());
    return full;
  }

  async readStream(path: string): Promise<ReadFile> {
    return this.#read(normalize(path, false));
  }

  /** `FileResponse::serve` — store disks honor a single byte range; read-through streams whole files. */
  async readForServe(path: string, range?: string): Promise<ReadFile & { positioned: boolean }> {
    const normalized = normalize(path, false);
    if (this.#backend.kind === "store") {
      const read = await storeReadRange(this.#backend.store, normalized, range);
      return { ...read, positioned: true };
    }
    const read = await this.#read(normalized);
    return { ...read, positioned: false };
  }

  async #read(path: string): Promise<ReadFile> {
    if (this.#backend.kind === "store") {
      return storeReadRange(this.#backend.store, path);
    }
    const { primary, fallback, promotion } = this.#backend;
    try {
      return await primary.#read(path);
    } catch (error) {
      if (!(error instanceof AppError && error.is(NotFound))) throw error;
    }
    const read = await fallback.#read(path);
    if (promotion === "disabled") return read;
    const spooled = await collectStream(read.stream);
    try {
      await primary.#read(path);
    } catch (error) {
      if (error instanceof AppError && error.is(NotFound)) {
        try {
          await primary.writeStream(path, (async function* () { yield spooled; })());
        } catch (promoteError) {
          if (promotion === "required") throw promoteError;
        }
      } else throw error;
    }
    return {
      metadata: read.metadata,
      stream: (async function* () { yield spooled; })(),
    };
  }

  async get(path: string): Promise<Uint8Array> {
    return this.getWithLimit(path, 8 * 1024 * 1024);
  }

  async getWithLimit(path: string, limit: number): Promise<Uint8Array> {
    const read = await this.readStream(path);
    if (read.metadata.size > limit) throw tooLarge(limit);
    const data = await collectStream(read.stream, limit);
    if (data.byteLength > limit) throw tooLarge(limit);
    return data;
  }

  async json<T>(path: string): Promise<T> {
    return JSON.parse(new TextDecoder().decode(await this.get(path))) as T;
  }

  async metadata(path: string): Promise<Metadata> {
    return this.#metadataInner(normalize(path, false));
  }

  async #metadataInner(path: string): Promise<Metadata> {
    if (this.#backend.kind === "store") return storeMetadata(this.#backend.store, path);
    try {
      return await this.#backend.primary.#metadataInner(path);
    } catch (error) {
      if (error instanceof AppError && error.is(NotFound)) {
        return this.#backend.fallback.#metadataInner(path);
      }
      throw error;
    }
  }

  async exists(path: string): Promise<boolean> {
    try {
      await this.metadata(path);
      return true;
    } catch (error) {
      if (error instanceof AppError && error.is(NotFound)) return false;
      throw error;
    }
  }

  async missing(path: string): Promise<boolean> {
    return !(await this.exists(path));
  }

  async size(path: string): Promise<number> {
    return (await this.metadata(path)).size;
  }

  async lastModified(path: string): Promise<Date | undefined> {
    return (await this.metadata(path)).lastModified;
  }

  async mimeType(path: string): Promise<string | undefined> {
    return (await this.metadata(path)).contentType;
  }

  async delete(path: string): Promise<void> {
    const normalized = normalize(path, false);
    if (this.#backend.kind === "read_through") {
      if (await this.#backend.fallback.exists(normalized)) await this.#backend.fallback.delete(normalized);
      await this.#backend.primary.delete(normalized);
      return;
    }
    await storeDelete(this.#backend.store, normalized);
  }

  async copy(path: string, destination: string): Promise<void> {
    if (this.#backend.kind === "read_through") {
      if (await this.#backend.primary.exists(path)) return this.#backend.primary.copy(path, destination);
      return this.#backend.fallback.copyToDiskAs(this.#backend.primary, path, destination);
    }
    return this.copyToDiskAs(this, path, destination);
  }

  async moveTo(path: string, destination: string): Promise<void> {
    if (this.#backend.kind === "read_through") {
      const from = normalize(path, false);
      const to = normalize(destination, false);
      const primary = this.#backend.primary;
      if (await primary.exists(from)) {
        await primary.moveTo(from, to);
      } else {
        await this.#backend.fallback.copyToDiskAs(primary, from, to);
      }
      if (await this.#backend.fallback.exists(from)) await this.#backend.fallback.delete(from);
      return;
    }
    return this.moveToDiskAs(this, path, destination);
  }

  async copyToDisk(destination: Disk, path: string): Promise<void> {
    return this.copyToDiskAs(destination, path, path);
  }

  async copyToDiskAs(destination: Disk, path: string, destinationPath: string): Promise<void> {
    return this.#transfer(destination, path, destinationPath, false);
  }

  async moveToDisk(destination: Disk, path: string): Promise<void> {
    return this.moveToDiskAs(destination, path, path);
  }

  async moveToDiskAs(destination: Disk, path: string, destinationPath: string): Promise<void> {
    return this.#transfer(destination, path, destinationPath, true);
  }

  async #transfer(destination: Disk, path: string, destinationPath: string, del: boolean): Promise<void> {
    const from = normalize(path, false);
    const to = normalize(destinationPath, false);
    const src = this.writeStoreLocal();
    const dest = destination.writeStoreLocal();
    if (src && dest && (await src.driver.sameRoot(dest.driver))) {
      if (await sameObject(src, from, dest, to)) {
        throw invalidPath(to, "can't transfer a file onto itself");
      }
      if (del) {
        const renamed = await src.driver.rename(from, to);
        if (renamed) return;
      }
    }
    const read = await this.readStream(from);
    await destination.writeStream(to, read.stream);
    if (del) await this.delete(from);
  }

  files(path: string): AsyncGenerator<string> {
    return this.#list(path, false, false);
  }

  allFiles(path: string): AsyncGenerator<string> {
    return this.#list(path, true, false);
  }

  directories(path: string): AsyncGenerator<string> {
    return this.#list(path, false, true);
  }

  allDirectories(path: string): AsyncGenerator<string> {
    return this.#list(path, true, true);
  }

  async *#list(path: string, recursive: boolean, directories: boolean): AsyncGenerator<string> {
    const normalized = normalize(path, true);
    yield* storeList(this.writeStore(), normalized, recursive, directories);
  }

  async makeDirectory(path: string): Promise<void> {
    await storeMakeDirectory(this.writeStore(), normalize(path, false));
  }

  async directoryExists(path: string): Promise<boolean> {
    const normalized = normalize(path, false);
    if (this.#backend.kind === "read_through") {
      return (await this.#backend.primary.directoryExists(normalized))
        || (await this.#backend.fallback.directoryExists(normalized));
    }
    return storeDirectoryExists(this.#backend.store, normalized);
  }

  async deleteDirectory(path: string): Promise<void> {
    const normalized = normalize(path, false);
    if (this.#backend.kind === "read_through") {
      if (await this.#backend.fallback.directoryExists(normalized)) {
        await this.#backend.fallback.deleteDirectory(normalized);
      }
      await this.#backend.primary.deleteDirectory(normalized);
      return;
    }
    await storeDeleteDirectory(this.#backend.store, normalized);
  }

  writeStore(): Store {
    if (this.#backend.kind === "store") return this.#backend.store;
    return this.#backend.primary.writeStore();
  }

  writeStoreLocal(): { kind: "local"; driver: LocalDriver } | undefined {
    const store = this.writeStore();
    return store.kind === "local" ? store : undefined;
  }

  localMount(): string | undefined {
    const store = this.writeStore();
    return store.kind === "local" ? store.driver.mount : undefined;
  }

  fakeWithoutMount(): string | undefined {
    const store = this.writeStore();
    if (store.kind === "local" && !store.driver.mount && store.driver.fake) return store.driver.fake.name;
    return undefined;
  }

  publicUrl(): string | undefined {
    const store = this.writeStore();
    if (store.kind === "local" && store.driver.public) return store.driver.mount;
    return undefined;
  }

  url(path: string): Promise<string> {
    return import("./web.ts").then(({ diskUrl }) => diskUrl(this, path));
  }

  temporaryUrl(path: string, ttlSeconds: number): Promise<string> {
    return import("./web.ts").then(({ diskTemporaryUrl }) => diskTemporaryUrl(this, path, ttlSeconds));
  }

  temporaryUploadUrl(path: string, ttlSeconds: number): Promise<import("./web.ts").SignedRequest> {
    return import("./web.ts").then(({ diskTemporaryUploadUrl }) => diskTemporaryUploadUrl(this, path, ttlSeconds));
  }
}

async function storeReadRange(store: Store, path: string, range?: string): Promise<ReadFile> {
  if (store.kind !== "local") throw unavailable(store);
  try {
    return await store.driver.readRange(path, range);
  } catch (error) {
    throw failed(store, "read", path, error);
  }
}

async function storeWrite(store: Store, path: string, stream: AsyncIterable<Uint8Array>): Promise<void> {
  if (store.kind !== "local") throw unavailable(store);
  try {
    await store.driver.write(path, stream);
  } catch (error) {
    throw failed(store, "write", path, error);
  }
}

async function storeMetadata(store: Store, path: string): Promise<Metadata> {
  if (store.kind !== "local") throw unavailable(store);
  try {
    return await store.driver.metadata(path);
  } catch (error) {
    throw failed(store, "read", path, error);
  }
}

async function storeDelete(store: Store, path: string): Promise<void> {
  if (store.kind !== "local") throw unavailable(store);
  try {
    await store.driver.delete(path);
  } catch (error) {
    throw failed(store, "delete", path, error);
  }
}

async function storeMakeDirectory(store: Store, path: string): Promise<void> {
  if (store.kind !== "local") throw unavailable(store);
  try {
    await store.driver.makeDirectory(path);
  } catch (error) {
    throw failed(store, "create", path, error);
  }
}

async function storeDirectoryExists(store: Store, path: string): Promise<boolean> {
  if (store.kind !== "local") throw unavailable(store);
  return store.driver.directoryExists(path);
}

async function storeDeleteDirectory(store: Store, path: string): Promise<void> {
  if (store.kind !== "local") throw unavailable(store);
  try {
    await store.driver.deleteDirectory(path);
  } catch (error) {
    throw failed(store, "delete", path, error);
  }
}

async function* storeList(
  store: Store,
  path: string,
  recursive: boolean,
  directories: boolean,
): AsyncGenerator<string> {
  if (store.kind !== "local") throw unavailable(store);
  yield* store.driver.list(path, recursive, directories);
}

function unavailable(store: Store): AppError {
  return unsupported(store.kind === "unavailable" ? store.label : `driver \`${store.kind}\``);
}

function failed(store: Store, operation: string, path: string, error: unknown): AppError {
  if (error instanceof AppError && error.is(NotFound)) return error;
  const location = store.kind === "local" ? `${store.driver.root}/${path}` : path;
  if (error instanceof AppError) return error;
  return new AppError(500, error, `can't ${operation} \`${location}\``);
}

async function sameObject(a: { kind: "local"; driver: LocalDriver }, path: string, b: { kind: "local"; driver: LocalDriver }, destination: string): Promise<boolean> {
  return a.driver.sameFile(path, b.driver, destination);
}

export function wrapReadThrough(primary: Disk, fallback: Disk, promotion: Promotion): Disk {
  return new Disk({ kind: "read_through", primary, fallback, promotion });
}

export function wrapStore(store: Store): Disk {
  return new Disk({ kind: "store", store });
}