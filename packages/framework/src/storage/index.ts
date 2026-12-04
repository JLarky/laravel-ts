/**
 * `@laravel-ts/framework/storage` — disks, local driver, uploads, and public mounts.
 *
 * Port of `laravel-rust-http-0.1.4/src/storage.rs` and `src/storage/*`.
 * S3 (`s3.rs`) and Laravel Cloud (`laravel_cloud.rs`) are not ported.
 */

import type { DiskConfig } from "./config.ts";
import { Disk } from "./disk.ts";
import { StorageManager, storageManager } from "./manager.ts";
import {
  diskDownload,
  diskResponse,
  diskTemporaryUploadUrl,
  diskTemporaryUrl,
  diskUrl,
  type FileResponse,
  type SignedRequest,
  serveStorage,
} from "./web.ts";

export { AppError } from "./app-error.ts";
export { NotFound, InvalidPath, TooLarge } from "./error.ts";
export type { Metadata, ReadFile, Contents } from "./disk.ts";
export { Disk } from "./disk.ts";
export {
  type FilesystemsConfig,
  type DiskConfig,
  type LocalDiskConfig,
  defaultFilesystems,
  filesystemsFromEnv,
  localDisk,
  localDiskBuilder,
  readThroughDisk,
} from "./config.ts";
export { StorageManager, registerStorage, storageManager } from "./manager.ts";
export { FakeDisk, fake } from "./testing.ts";
export { FileResponse, serveStorage } from "./web.ts";
export type { SignedRequest } from "./web.ts";
export { byteRange } from "./range.ts";
export {
  diskDownload,
  diskResponse,
  diskUrl,
  diskTemporaryUrl,
  diskTemporaryUploadUrl,
};

export function manager(): StorageManager {
  return storageManager();
}

export function disk(name: string): Disk {
  return storageManager().disk(name);
}

export function defaultDisk(): Disk {
  return storageManager().defaultDisk();
}

export function build(config: DiskConfig): Promise<Disk> {
  return storageManager().build(config);
}

export function put(path: string, contents: import("./types.ts").Contents): Promise<void> {
  return defaultDisk().put(path, contents);
}

export function get(path: string): Promise<Uint8Array> {
  return defaultDisk().get(path);
}

export function exists(path: string): Promise<boolean> {
  return defaultDisk().exists(path);
}

export function missing(path: string): Promise<boolean> {
  return defaultDisk().missing(path);
}

export function del(path: string): Promise<void> {
  return defaultDisk().delete(path);
}

export function writeStream(path: string, stream: AsyncIterable<Uint8Array>): Promise<void> {
  return defaultDisk().writeStream(path, stream);
}

export function files(path: string): AsyncGenerator<string> {
  return defaultDisk().files(path);
}

export function allFiles(path: string): AsyncGenerator<string> {
  return defaultDisk().allFiles(path);
}

export function directories(path: string): AsyncGenerator<string> {
  return defaultDisk().directories(path);
}

export function allDirectories(path: string): AsyncGenerator<string> {
  return defaultDisk().allDirectories(path);
}

export async function directoryExists(path: string): Promise<boolean> {
  return defaultDisk().directoryExists(path);
}

export function url(path: string): Promise<string> {
  return diskUrl(defaultDisk(), path);
}

export function temporaryUrl(path: string, ttlSeconds: number): Promise<string> {
  return diskTemporaryUrl(defaultDisk(), path, ttlSeconds);
}

export function temporaryUploadUrl(path: string, ttlSeconds: number): Promise<SignedRequest> {
  return diskTemporaryUploadUrl(defaultDisk(), path, ttlSeconds);
}

export function download(path: string): FileResponse {
  return diskDownload(defaultDisk(), path);
}

export function response(path: string): FileResponse {
  return diskResponse(defaultDisk(), path);
}