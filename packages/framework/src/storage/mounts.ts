import type { FilesystemsConfig, LocalDiskConfig } from "./config.ts";
import type { AppConfig } from "../foundation/config.ts";
import { defaultFilesystems } from "./config.ts";

/** Whether the app config declares at least one local disk URL mount (`web.rs:validate`). */
export function hasStorageMounts(config: AppConfig): boolean {
  const filesystems = config.filesystems ?? defaultFilesystems();
  for (const disk of filesystems.disks.values()) {
    if (disk.driver === "local" && disk.config.mount) return true;
  }
  return false;
}

/** `web.rs:359` `mounted_disk` */
export function mountedDisk(
  config: FilesystemsConfig,
  urlPath: string,
): readonly [string, LocalDiskConfig] | undefined {
  let best: [string, LocalDiskConfig, number] | undefined;
  for (const [name, disk] of config.disks) {
    if (disk.driver !== "local") continue;
    const mount = disk.config.mount;
    if (!mount || !urlPath.startsWith(mount)) continue;
    const tail = urlPath.slice(mount.length);
    if (tail !== "" && !tail.startsWith("/")) continue;
    if (!best || mount.length > best[2]) best = [name, disk.config, mount.length];
  }
  return best ? [best[0], best[1]] : undefined;
}