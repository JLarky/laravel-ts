/**
 * The `#[flag]` inventory (`mod.rs:1175` `inventory::collect!(__Registration)`).
 * TypeScript registers with {@link submit}; each application copies the list at boot.
 */

import type { HasFeatures, ScopeCtor } from "./types.ts";

export interface Registration {
  readonly name: string;
  readonly typeName: string;
  readonly scope: ScopeCtor;
  readonly scopeName: string;
  readonly rich: boolean;
  /** The function takes `Option<&S>` and runs for guests. */
  readonly guest: boolean;
  isActive(value: unknown): boolean;
  inactive(): unknown;
  toJson(value: unknown): unknown;
  /**
   * Decode stored JSON. `undefined` means it doesn't fit, so the feature resolves again
   * (`mod.rs:222`). `{ value: undefined }` is a rich flag's inactive `None`.
   */
  fromJson(json: unknown): { readonly value: unknown } | undefined;
  /** The value an `AnyFlag` writes; throws 422 when it doesn't fit (`mod.rs:1206`). */
  decodeWrite(json: unknown): unknown;
  /**
   * `None` when the function doesn't run for this scope (`mod.rs:182`).
   * Guests of a required scope return `undefined`.
   */
  input(scope: HasFeatures | undefined): unknown | undefined;
  before(scope: HasFeatures | undefined): unknown | undefined;
  /** `false` when the function doesn't run for this scope (`mod.rs:189`). */
  runsFor(scope: HasFeatures | undefined): boolean;
  resolve(scope: HasFeatures | undefined): Promise<unknown>;
}

const globalFlags: Registration[] = [];

export function submit(registration: Registration): void {
  globalFlags.push(registration);
}

export function registrations(): readonly Registration[] {
  return globalFlags;
}

export function replaceRegistrations(next: readonly Registration[]): Registration[] {
  const earlier = globalFlags.splice(0, globalFlags.length, ...next);
  return earlier;
}

export function findRegistration(name: string, flags: readonly Registration[] = globalFlags): Registration | undefined {
  return flags.find((flag) => flag.name === name);
}

/** The application's defined flags (`mod.rs:1135`). */
export class FeatureRegistry {
  readonly flags: readonly Registration[];
  constructor(flags: readonly Registration[]) {
    this.flags = flags;
  }
}
