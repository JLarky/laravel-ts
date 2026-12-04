/** `storage/testing.rs` */

import { Disk } from "./disk.ts";
import { storageManager } from "./manager.ts";

export class FakeDisk {
  readonly disk: Disk;
  constructor(disk: Disk) {
    this.disk = disk;
  }

  async assertExists(path: string): Promise<void> {
    const exists = await this.disk.exists(path).catch((error) => {
      throw new Error(`storage existence check for \`${path}\` failed: ${error}`);
    });
    if (!exists) throw new Error(`expected storage file \`${path}\` to exist`);
  }

  async assertMissing(path: string): Promise<void> {
    const missing = await this.disk.missing(path).catch((error) => {
      throw new Error(`storage existence check for \`${path}\` failed: ${error}`);
    });
    if (!missing) throw new Error(`expected storage file \`${path}\` to be missing`);
  }

  async assertContents(path: string, expected: string | Uint8Array): Promise<void> {
    const contents = await this.disk.get(path).catch((error) => {
      throw new Error(`storage read of \`${path}\` failed: ${error}`);
    });
    const want = typeof expected === "string" ? new TextEncoder().encode(expected) : expected;
    if (contents.byteLength !== want.byteLength || !contents.every((b, i) => b === want[i])) {
      throw new Error(`unexpected storage file contents for \`${path}\``);
    }
  }

  // Delegates for ergonomics
  put(path: string, contents: Parameters<Disk["put"]>[1]) {
    return this.disk.put(path, contents);
  }
  get(path: string) {
    return this.disk.get(path);
  }
  exists(path: string) {
    return this.disk.exists(path);
  }
  missing(path: string) {
    return this.disk.missing(path);
  }
}

export function fake(name: string): Promise<FakeDisk> {
  return storageManager().fake(name);
}