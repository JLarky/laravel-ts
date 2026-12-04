/**
 * Local disk driver (`storage/local.rs`). Loaded only on Node-style runtimes via dynamic import.
 */

import { mkdir, open, readdir, readFile, rename, rm, lstat, stat, writeFile } from "node:fs/promises";
import { createReadStream as createSyncReadStream } from "node:fs";
import path from "node:path";
import { constants as fsConstants } from "node:fs";
import { Context } from "../foundation/context.ts";
import { AppError } from "./app-error.ts";
import { io, notFound, invalidPath } from "./error.ts";
import { normalize } from "./normalize.ts";
import type { LocalDriver as ILocalDriver, LocalDriverOptions, LocalFake } from "./local-driver.ts";
import { mimeFromPath } from "./mime.ts";
import { TEMPORARY_PREFIX } from "./normalize.ts";
import { randomString } from "./random.ts";
import { byteRange } from "./range.ts";
import type { ByteStream, Metadata, ReadFile } from "./types.ts";

export type { LocalFake, LocalDriverOptions };

async function ensureRoot(root: string): Promise<void> {
  await mkdir(root, { recursive: true });
}

/**
 * Resolve a relative path under `root`, rejecting `..`, absolute paths, and symlink escapes
 * (`cap_std::Dir`, `storage.rs` confinement tests).
 */
async function confinedAbsolute(root: string, relative: string): Promise<string> {
  const normalized = normalize(relative, false);
  const segments = normalized === "" ? [] : normalized.split("/");
  const rootResolved = path.resolve(root);
  let current = rootResolved;
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!;
    const next = path.join(current, segment);
    try {
      const st = await lstat(next);
      if (st.isSymbolicLink()) throw invalidPath(normalized, "path escapes the disk root");
      current = next;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return path.join(current, ...segments.slice(index));
      }
      throw io(normalized, error as NodeJS.ErrnoException);
    }
  }
  if (current !== rootResolved && !current.startsWith(rootResolved + path.sep)) {
    throw invalidPath(relative, "path escapes the disk root");
  }
  return current;
}

async function fileMetadata(root: string, relative: string): Promise<Metadata> {
  const absolute = await confinedAbsolute(root, relative);
  let st;
  try {
    st = await stat(absolute);
  } catch (error) {
    throw io(relative, error as NodeJS.ErrnoException);
  }
  if (!st.isFile()) throw notFound(relative);
  return {
    size: st.size,
    contentType: mimeFromPath(relative),
    lastModified: st.mtime,
  };
}

async function* readFileStream(handle: import("node:fs").ReadStream): ByteStream {
  for await (const chunk of handle) yield chunk as Uint8Array;
}

export class LocalDriverImpl implements ILocalDriver {
  readonly root: string;
  readonly mount?: string;
  readonly public: boolean;
  readonly fake?: LocalFake;
  #ready: Promise<void> | undefined;

  constructor(options: LocalDriverOptions) {
    this.root = options.root;
    this.mount = options.mount;
    this.public = options.public ?? false;
    this.fake = options.fake;
  }

  init(): Promise<void> {
    this.#ready ??= ensureRoot(this.root);
    return this.#ready;
  }

  async readRange(relative: string, range?: string): Promise<ReadFile> {
    await this.init();
    const metadata = await fileMetadata(this.root, relative);
    const absolute = await confinedAbsolute(this.root, relative);
    let skip = 0;
    if (range !== undefined) {
      const parsed = byteRange(range, metadata.size);
      if (parsed) skip = parsed.start;
    }
    const stream = createSyncReadStream(absolute, { start: skip });
    return { metadata, stream: readFileStream(stream) };
  }

  async write(relative: string, stream: AsyncIterable<Uint8Array>): Promise<void> {
    Context.expect("local storage write");
    await this.init();
    const normalized = normalize(relative.replace(/\\/g, "/"), false);
    const parent = path.posix.dirname(normalized);
    const fileName = path.posix.basename(normalized);
    if (!fileName || fileName === ".") {
      throw invalidPath(relative, "the path has no file name");
    }
    const parentAbs = parent === "."
      ? path.resolve(this.root)
      : await confinedAbsolute(this.root, parent);
    await mkdir(parentAbs, { recursive: true });
    const tempName = `${TEMPORARY_PREFIX}${randomString(26)}`;
    const tempAbs = path.join(parentAbs, tempName);
    const destAbs = path.join(parentAbs, fileName);
    const tempHandle = await open(tempAbs, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
    try {
      for await (const chunk of stream) {
        await tempHandle.write(chunk);
      }
      await tempHandle.sync();
      await tempHandle.close();
      if (this.public) await writeFile(tempAbs, await readFile(tempAbs), { mode: 0o644 });
      await rename(tempAbs, destAbs);
    } catch (error) {
      await tempHandle.close().catch(() => {});
      await rm(tempAbs, { force: true }).catch(() => {});
      throw error;
    }
  }

  async metadata(relative: string): Promise<Metadata> {
    await this.init();
    return fileMetadata(this.root, relative);
  }

  async delete(relative: string): Promise<void> {
    await this.init();
    const absolute = await confinedAbsolute(this.root, relative);
    try {
      await rm(absolute, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  async makeDirectory(relative: string): Promise<void> {
    await this.init();
    const absolute = await confinedAbsolute(this.root, relative);
    await mkdir(absolute, { recursive: true });
  }

  async directoryExists(relative: string): Promise<boolean> {
    await this.init();
    try {
      const st = await stat(await confinedAbsolute(this.root, relative));
      return st.isDirectory();
    } catch (error) {
      if (error instanceof AppError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async deleteDirectory(relative: string): Promise<void> {
    await this.init();
    if (relative === "") throw invalidPath(relative, "can't delete the disk root");
    const absolute = await confinedAbsolute(this.root, relative);
    try {
      await rm(absolute, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  async *list(prefix: string, recursive: boolean, directories: boolean): AsyncGenerator<string> {
    await this.init();
    const normalized = normalize(prefix, true);
    const queue: Array<{ prefix: string; entries?: Promise<import("node:fs").Dirent[]> }> = [
      {
        prefix: normalized,
        entries: readdir(
          normalized === "" ? path.resolve(this.root) : await confinedAbsolute(this.root, normalized),
          { withFileTypes: true },
        ).catch((e) => {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw e;
        }),
      },
    ];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const entries = await current.entries!;
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const name = entry.name;
        if (name.startsWith(TEMPORARY_PREFIX)) continue;
        const child = current.prefix === "" ? name : `${current.prefix}/${name}`;
        if (entry.isDirectory()) {
          if (recursive) {
            queue.push({
              prefix: child,
              entries: readdir(await confinedAbsolute(this.root, child), { withFileTypes: true }),
            });
          }
          if (directories) yield child;
        } else if (entry.isFile() && !directories) {
          yield child;
        }
      }
    }
  }

  async rename(relative: string, destination: string): Promise<boolean> {
    await this.init();
    const from = await confinedAbsolute(this.root, relative);
    const to = await confinedAbsolute(this.root, destination);
    try {
      const st = await stat(from);
      if (!st.isFile()) return false;
    } catch {
      return false;
    }
    await mkdir(path.dirname(to), { recursive: true });
    try {
      await rename(from, to);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EXDEV") return false;
      throw error;
    }
  }

  async sameRoot(other: ILocalDriver): Promise<boolean> {
    if (path.resolve(this.root) === path.resolve(other.root)) return true;
    try {
      const { realpath } = await import("node:fs/promises");
      const [a, b] = await Promise.all([realpath(this.root), realpath(other.root)]);
      return a === b;
    } catch {
      return false;
    }
  }

  async sameFile(relative: string, other: ILocalDriver, destination: string): Promise<boolean> {
    try {
      const a = await stat(await confinedAbsolute(this.root, relative));
      const b = await stat(await confinedAbsolute(other.root, destination));
      if (process.platform === "win32") {
        return (await this.sameRoot(other)) && relative === destination;
      }
      return (a as import("node:fs").Stats & { ino: number; dev: number }).ino
        === (b as import("node:fs").Stats & { ino: number; dev: number }).ino
        && (a as import("node:fs").Stats & { dev: number }).dev
        === (b as import("node:fs").Stats & { dev: number }).dev;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
}

export async function createLocalDriver(options: LocalDriverOptions): Promise<ILocalDriver> {
  const driver = new LocalDriverImpl(options);
  await driver.init();
  return driver;
}

export async function createFakeDirectory(name: string): Promise<LocalFake> {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const directory = await mkdtemp(path.join(tmpdir(), "laravel-storage-"));
  let removed = false;
  return {
    name,
    directory,
    cleanup: () => {
      if (!removed) {
        removed = true;
        void rm(directory, { recursive: true, force: true });
      }
    },
  };
}