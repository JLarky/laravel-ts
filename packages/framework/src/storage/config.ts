/** `config/filesystems.rs` */

export type Promotion = "disabled" | "best_effort" | "required";

export interface LocalDiskConfig {
  /** Relative path from the application base path. */
  root: string;
  mount?: string;
  public?: boolean;
}

export interface S3DiskConfig {
  bucket: string;
  region: string;
  endpoint?: string;
  pathStyle?: boolean;
  credentials?: { accessKey: string; secretKey: string; sessionToken?: string };
  publicUrl?: string;
}

export interface LaravelCloudDiskConfig {
  bucket: string;
  endpoint: string;
  region?: string;
  credentials: { accessKey: string; secretKey: string };
  publicUrl?: string;
}

export interface ReadThroughDiskConfig {
  primary: string;
  fallback: string;
  promotion?: Promotion;
}

export type DiskConfig =
  | { driver: "local"; config: LocalDiskConfig }
  | { driver: "s3"; config: S3DiskConfig }
  | { driver: "laravel_cloud"; config: LaravelCloudDiskConfig }
  | { driver: "read_through"; config: ReadThroughDiskConfig };

export interface FilesystemsConfig {
  default: string;
  disks: Map<string, DiskConfig>;
}

export function localDisk(root: string, options?: { mount?: string; public?: boolean }): DiskConfig {
  return {
    driver: "local",
    config: { root, mount: options?.mount, public: options?.public },
  };
}

export function readThroughDisk(
  primary: string,
  fallback: string,
  promotion: Promotion = "best_effort",
): DiskConfig {
  return { driver: "read_through", config: { primary, fallback, promotion } };
}

export function defaultFilesystems(): FilesystemsConfig {
  const disks = new Map<string, DiskConfig>();
  disks.set("local", localDisk("storage/app/private", { mount: "/storage/private/local" }));
  disks.set("public", localDisk("storage/app/public", { mount: "/storage", public: true }));
  return { default: "local", disks };
}

export function filesystemsFromEnv(env: Record<string, string | undefined>): FilesystemsConfig {
  const filesystems = defaultFilesystems();
  filesystems.default = env.FILESYSTEM_DISK ?? filesystems.default;
  return filesystems;
}

export class LocalDiskBuilder {
  readonly #root: string;
  #mount?: string;
  #public = false;
  constructor(root: string) {
    this.#root = root;
  }
  mount(mount: string): this {
    this.#mount = mount;
    return this;
  }
  public(): this {
    this.#public = true;
    return this;
  }
  build(): DiskConfig {
    return localDisk(this.#root, { mount: this.#mount, public: this.#public });
  }
}

export function localDiskBuilder(root: string): LocalDiskBuilder {
  return new LocalDiskBuilder(root);
}