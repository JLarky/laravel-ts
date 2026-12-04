import type { LocalDriver, LocalDriverOptions } from "./local-driver.ts";
import { openLocal } from "./local.ts";

/** Opens the Node driver on first use; safe to hold from sync `disk()` resolution. */
export class LazyLocalDriver implements LocalDriver {
  readonly #promise: Promise<LocalDriver>;
  #driver: LocalDriver | undefined;
  readonly root: string;
  readonly mount?: string;
  readonly public: boolean;
  readonly fake: LocalDriver["fake"];

  constructor(options: LocalDriverOptions) {
    this.root = options.root;
    this.mount = options.mount;
    this.public = options.public ?? false;
    this.fake = options.fake;
    this.#promise = openLocal(options).then((driver) => {
      this.#driver = driver;
      return driver;
    });
  }

  async #d(): Promise<LocalDriver> {
    return this.#driver ?? this.#promise;
  }

  init(): Promise<void> {
    return this.#d().then((d) => d.init());
  }

  readRange(path: string, range?: string) {
    return this.#d().then((d) => d.readRange(path, range));
  }

  write(path: string, stream: AsyncIterable<Uint8Array>) {
    return this.#d().then((d) => d.write(path, stream));
  }

  metadata(path: string) {
    return this.#d().then((d) => d.metadata(path));
  }

  delete(path: string) {
    return this.#d().then((d) => d.delete(path));
  }

  makeDirectory(path: string) {
    return this.#d().then((d) => d.makeDirectory(path));
  }

  directoryExists(path: string) {
    return this.#d().then((d) => d.directoryExists(path));
  }

  deleteDirectory(path: string) {
    return this.#d().then((d) => d.deleteDirectory(path));
  }

  list(path: string, recursive: boolean, directories: boolean): AsyncGenerator<string> {
    const self = this;
    return (async function* () {
      const d = await self.#d();
      yield* d.list(path, recursive, directories);
    })();
  }

  rename(path: string, destination: string) {
    return this.#d().then((d) => d.rename(path, destination));
  }

  sameRoot(other: LocalDriver) {
    return this.#d().then((d) => d.sameRoot(other));
  }

  sameFile(path: string, other: LocalDriver, destination: string) {
    return this.#d().then((d) => d.sameFile(path, other, destination));
  }
}