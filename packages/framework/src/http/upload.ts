/** `http/upload.rs` — multipart uploads persisted to temp files. */

import { readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { returnedHere } from "../storage/app-error.ts";
import { storageManager } from "../storage/manager.ts";

function sniffExtension(filePath: string): string | undefined {
  try {
    const bytes = readFileSync(filePath).subarray(0, 12);
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "png";
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
    if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return "pdf";
    return undefined;
  } catch {
    return undefined;
  }
}

export class UploadedFile {
  readonly #path: string;
  readonly #clientName: string;
  readonly #size: number;
  readonly #contentType?: string;

  private constructor(filePath: string, clientName: string, size: number, contentType?: string) {
    this.#path = filePath;
    this.#clientName = clientName;
    this.#size = size;
    this.#contentType = contentType;
  }

  static async fromFile(file: File): Promise<UploadedFile> {
    const dir = await mkdtemp(path.join(tmpdir(), "laravel-upload-"));
    const stored = path.join(dir, "upload");
    const buffer = Buffer.from(await file.arrayBuffer());
    await writeFile(stored, buffer);
    const clientName = file.name.split(/[/\\]/).pop() ?? file.name;
    return new UploadedFile(stored, clientName, buffer.byteLength, file.type || undefined);
  }

  path(): string {
    return this.#path;
  }

  clientName(): string {
    return this.#clientName;
  }

  size(): number {
    return this.#size;
  }

  contentType(): string | undefined {
    return this.#contentType;
  }

  extension(): string | undefined {
    const detected = sniffExtension(this.#path);
    if (detected) return detected;
    const dot = this.#clientName.lastIndexOf(".");
    if (dot <= 0) return undefined;
    return this.#clientName.slice(dot + 1).toLowerCase();
  }

  store(directory: string): PendingStore {
    return new PendingStore(this, directory);
  }

  storeAs(directory: string, name: string): PendingStore {
    return new PendingStore(this, directory, name);
  }
}

/** `http/upload.rs` `PendingStore` */
export class PendingStore {
  readonly #file: UploadedFile;
  readonly #directory: string;
  readonly #name?: string;
  #disk?: string;

  constructor(file: UploadedFile, directory: string, name?: string) {
    this.#file = file;
    this.#directory = directory;
    this.#name = name;
  }

  disk(name: string): PendingStore {
    const copy = new PendingStore(this.#file, this.#directory, this.#name);
    copy.#disk = name;
    return copy;
  }

  then<TResult1 = string, TResult2 = never>(
    onfulfilled?: ((value: string) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    const stack = new Error().stack?.split("\n")[2] ?? "";
    const match = /([^:(]+):(\d+)/.exec(stack);
    const file = match?.[1] ?? "upload.ts";
    const line = Number(match?.[2] ?? 0);
    const work = Promise.resolve(returnedHere(file, line, async () => {
      const manager = storageManager();
      const target = this.#disk ? manager.disk(this.#disk) : manager.defaultDisk();
      if (this.#name) return target.putFileAs(this.#directory, this.#file, this.#name);
      return target.putFile(this.#directory, this.#file);
    }));
    return work.then(onfulfilled, onrejected);
  }

  catch<TResult = never>(
    onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
  ): Promise<string | TResult> {
    return this.then(undefined, onrejected);
  }
}

export async function uploadedFileFromValue(value: unknown): Promise<UploadedFile | undefined> {
  if (value instanceof UploadedFile) return value;
  if (value instanceof File) return UploadedFile.fromFile(value);
  return undefined;
}