/** Shared local driver surface (`storage/local.rs`), without Node imports. */

import type { Metadata, ReadFile } from "./types.ts";

export interface LocalFake {
  name: string;
  directory: string;
  cleanup: () => void;
}

export interface LocalDriverOptions {
  root: string;
  mount?: string;
  public?: boolean;
  fake?: LocalFake;
}

export interface LocalDriver {
  readonly root: string;
  readonly mount?: string;
  readonly public: boolean;
  readonly fake?: LocalFake;
  init(): Promise<void>;
  readRange(path: string, range?: string): Promise<ReadFile>;
  write(path: string, stream: AsyncIterable<Uint8Array>): Promise<void>;
  metadata(path: string): Promise<Metadata>;
  delete(path: string): Promise<void>;
  makeDirectory(path: string): Promise<void>;
  directoryExists(path: string): Promise<boolean>;
  deleteDirectory(path: string): Promise<void>;
  list(path: string, recursive: boolean, directories: boolean): AsyncGenerator<string>;
  rename(path: string, destination: string): Promise<boolean>;
  sameRoot(other: LocalDriver): Promise<boolean>;
  sameFile(path: string, other: LocalDriver, destination: string): Promise<boolean>;
}