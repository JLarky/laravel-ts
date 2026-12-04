/** `storage.rs` `StorageManager` */

import path from "node:path";
import process from "node:process";
import { Context } from "../foundation/context.ts";
import type { AppConfig } from "../foundation/config.ts";
import { Services } from "../foundation/container.ts";
import { AppError } from "./app-error.ts";
import type { DiskConfig, FilesystemsConfig, Promotion } from "./config.ts";
import { defaultFilesystems, filesystemsFromEnv } from "./config.ts";
import { Disk, wrapReadThrough, wrapStore, type Store } from "./disk.ts";
import { configError, unknownDisk, unsupported } from "./error.ts";
import { LazyLocalDriver } from "./lazy-local.ts";
import { newFake } from "./local.ts";
import { mountedDisk } from "./mounts.ts";

export class StorageManager {
  readonly #config: FilesystemsConfig;
  readonly #basePath: string;
  readonly #disks = new Map<string, Disk>();
  #resolved = false;

  constructor(config: FilesystemsConfig, basePath: string) {
    this.#config = config;
    this.#basePath = basePath;
  }

  disk(name: string): Disk {
    this.#resolved = true;
    return this.#resolve(name, new Set());
  }

  defaultDisk(): Disk {
    return this.disk(this.#config.default);
  }

  async build(config: DiskConfig): Promise<Disk> {
    return this.#open(config, (name) => Promise.resolve(this.disk(name)));
  }

  async fake(name: string): Promise<import("./testing.ts").FakeDisk> {
    if (this.#resolved) throw unsupported("install storage fakes before resolving disks");
    const diskConfig = this.#config.disks.get(name);
    if (!diskConfig) throw unknownDisk(name);
    const localConfig = diskConfig.driver === "local" ? diskConfig.config : undefined;
    const fake = await newFake(name);
    const driver = new LazyLocalDriver({
      root: fake.directory,
      mount: localConfig?.mount,
      public: localConfig?.public,
      fake,
    });
    const disk = wrapStore({ kind: "local", driver });
    this.#disks.set(name, disk);
    const { FakeDisk: FD } = await import("./testing.ts");
    return new FD(disk);
  }

  ownsMount(store: Store, urlPath: string): boolean {
    const match = mountedDisk(this.#config, urlPath);
    if (!match) return false;
    const registered = this.#disks.get(match[0]);
    if (!registered) return false;
    const local = registered.writeStoreLocal();
    const other = store.kind === "local" ? store : undefined;
    return Boolean(local && other && local.driver.root === other.driver.root);
  }

  #resolve(name: string, visiting: Set<string>): Disk {
    const cached = this.#disks.get(name);
    if (cached) return cached;
    if (visiting.has(name)) {
      throw configError(`read-through disk \`${name}\` reads through itself`);
    }
    const config = this.#config.disks.get(name);
    if (!config) throw unknownDisk(name);
    visiting.add(name);
    const disk = this.#openSync(config, (n) => this.#resolve(n, visiting));
    visiting.delete(name);
    this.#disks.set(name, disk);
    return disk;
  }

  #openSync(config: DiskConfig, named: (name: string) => Disk): Disk {
    switch (config.driver) {
      case "local": {
        if (!config.config.root) throw configError("the local disk's root is empty");
        const root = path.isAbsolute(config.config.root)
          ? config.config.root
          : path.join(this.#basePath, config.config.root);
        // Driver opens lazily on first I/O.
        const driver = new LazyLocalDriver({
          root,
          mount: config.config.mount,
          public: config.config.public,
        });
        return wrapStore({ kind: "local", driver });
      }
      case "s3": {
        const { bucket, region, endpoint, publicUrl } = config.config;
        if (!bucket || !region) throw configError("S3 disks need a bucket and a region");
        for (const url of [endpoint, publicUrl].filter(Boolean)) {
          validateHttpUrl("S3", url!);
        }
        throw unsupported("enable the `s3` feature to use S3 disks");
      }
      case "laravel_cloud":
        throw unsupported("Laravel Cloud storage is not ported in this slice");
      case "read_through": {
        const promotion = (config.config.promotion ?? "best_effort") as Promotion;
        const primary = named(config.config.primary);
        const fallback = named(config.config.fallback);
        return wrapReadThrough(primary, fallback, promotion);
      }
    }
  }

  async #open(config: DiskConfig, named: (name: string) => Promise<Disk>): Promise<Disk> {
    switch (config.driver) {
      case "read_through": {
        const promotion = (config.config.promotion ?? "best_effort") as Promotion;
        const primary = await named(config.config.primary);
        const fallback = await named(config.config.fallback);
        return wrapReadThrough(primary, fallback, promotion);
      }
      default:
        return this.#openSync(config, (name) => {
          const disk = this.#resolve(name, new Set());
          return disk;
        });
    }
  }
}

function validateHttpUrl(driver: string, url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (error) {
    throw configError(`the ${driver} URL \`${url}\` isn't valid: ${error}`);
  }
  if (!["http:", "https:"].includes(parsed.protocol) || !parsed.host) {
    throw configError(`the ${driver} URL \`${url}\` isn't an HTTP or HTTPS URL`);
  }
}

export function registerStorage(services: Services, config: AppConfig, env?: Record<string, string | undefined>): StorageManager {
  const filesystems = config.filesystems ?? filesystemsFromEnv(env ?? {});
  const basePath = config.basePath ?? process.cwd();
  const manager = new StorageManager(filesystems, basePath);
  services.instance(StorageManager, manager);
  return manager;
}

export function storageManager(): StorageManager {
  const manager = Context.expect("laravel::storage::manager()").services().built(StorageManager);
  if (!manager) throw new AppError(500, "`laravel::storage::manager()` needs StorageManager registered");
  return manager;
}