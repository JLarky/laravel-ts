import type { FilesystemsConfig, LocalDiskConfig } from "./config.ts";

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