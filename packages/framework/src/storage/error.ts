/** `storage/error.rs` */

import { AppError } from "./app-error.ts";

/** `error.rs:22` — a file that doesn't exist on its disk. */
export class NotFound {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
  path_(): string {
    return this.path;
  }
}

/** `error.rs:46` */
export class InvalidPath {
  readonly path: string;
  readonly reason: string;
  constructor(path: string, reason: string) {
    this.path = path;
    this.reason = reason;
  }
}

/** `error.rs:82` */
export class TooLarge {
  readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }
  limit_(): number {
    return this.limit;
  }
}

export function notFound(path: string): AppError {
  return new AppError(500, new NotFound(path), `the file \`${path}\` doesn't exist`);
}

export function invalidPath(path: string, reason: string): AppError {
  return new AppError(
    500,
    new InvalidPath(path, reason),
    `the storage path \`${path}\` is invalid: ${reason}`,
  );
}

export function tooLarge(limit: number): AppError {
  return new AppError(500, new TooLarge(limit), `the stored file is larger than the ${limit}-byte read limit`);
}

export function unknownDisk(name: string): AppError {
  return new AppError(500, `disk \`${name}\` isn't defined`);
}

export function configError(reason: string): AppError {
  return new AppError(500, `the disk configuration is invalid: ${reason}`);
}

export function unsupported(operation: string): AppError {
  return new AppError(500, `unsupported storage operation: ${operation}`);
}

/** `error.rs:141` */
export function io(path: string, error: NodeJS.ErrnoException): AppError {
  if (error.code === "ENOENT") return notFound(path);
  return new AppError(500, error);
}