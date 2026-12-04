/** Laravel-style errors with HTTP status and typed causes (`laravel-rust-core` `error.rs`). */

export type ErrorLocation = { file: string; line: number };

export class AppError extends Error {
  readonly status: number;
  readonly cause: unknown;
  #location?: ErrorLocation;

  constructor(status: number, cause: unknown, message?: string) {
    super(message ?? (cause instanceof Error ? cause.message : String(cause)));
    this.status = status;
    this.cause = cause;
  }

  returnedAt(file: string, line: number): this {
    this.#location = { file, line };
    return this;
  }

  location(): ErrorLocation | undefined {
    return this.#location;
  }

  is<T>(type: abstract new (...args: never[]) => T): boolean {
    return this.cause instanceof type;
  }

  downcast<T>(type: abstract new (...args: never[]) => T): T | undefined {
    return this.cause instanceof type ? this.cause : undefined;
  }
}

export function fail(message: string, file?: string, line?: number): AppError {
  const error = new AppError(500, message, message);
  if (file !== undefined && line !== undefined) error.returnedAt(file, line);
  return error;
}

export function returnedHere<T>(file: string, line: number, work: () => T | Promise<T>): T | Promise<T> {
  try {
    const result = work();
    if (result instanceof Promise) {
      return result.catch((error) => {
        if (error instanceof AppError && error.location() === undefined) throw error.returnedAt(file, line);
        throw error;
      });
    }
    return result;
  } catch (error) {
    if (error instanceof AppError && error.location() === undefined) throw error.returnedAt(file, line);
    throw error;
  }
}