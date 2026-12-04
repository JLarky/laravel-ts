/**
 * Lazy entry to the Node local driver (`local.rs`). Workers and other bundles must not
 * statically import `local-node.ts`.
 */

import type { LocalDriver, LocalDriverOptions, LocalFake } from "./local-driver.ts";

let modulePromise: Promise<typeof import("./local-node.ts")> | undefined;

function loadLocalModule(): Promise<typeof import("./local-node.ts")> {
  modulePromise ??= import("./local-node.ts");
  return modulePromise;
}

export type { LocalDriver, LocalFake, LocalDriverOptions } from "./local-driver.ts";

export async function openLocal(options: LocalDriverOptions): Promise<import("./local-driver.ts").LocalDriver> {
  const { createLocalDriver } = await loadLocalModule();
  return createLocalDriver(options);
}

export async function newFake(name: string): Promise<LocalFake> {
  const { createFakeDirectory } = await loadLocalModule();
  return createFakeDirectory(name);
}