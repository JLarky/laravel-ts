/**
 * `#[flag]` becomes {@link flag}: a registration API (`feature/mod.rs:33`,
 * `laravel-rust-macros-0.1.4/src/feature.rs`).
 */

import type { ServiceKey } from "../foundation/container.ts";
import { Context } from "../foundation/context.ts";
import { HttpError } from "../http/response.ts";
import { submit, type Registration } from "./registry.ts";
import { Global, type HasFeatures, type ScopeCtor } from "./types.ts";

/** Guest input for `Option<&S>` and application-wide `()` (`macros/feature.rs:191`). */
export const GUEST_NONE: unique symbol = Symbol("feature.guest");

export interface FlagSpec<S extends HasFeatures, V> {
  /** Stored name. Defaults to the name passed to {@link flag}. */
  name?: string;
  /** Type path in duplicate-name errors. Defaults to the stored name. */
  typeName?: string;
  /** Omit for an application-wide feature (`Global`). */
  scope?: ScopeCtor<S>;
  /** The function takes `Option<&S>` and runs for guests. */
  guest?: boolean;
  /** `Option<T>`: `undefined` is inactive, stored as JSON `false`. */
  rich?: boolean;
  /** Skip the global inventory (the feature-names test). */
  register?: boolean;
  before?: (scope: S | undefined) => V | undefined;
  inject?: readonly ServiceKey<unknown>[];
  resolve: (scope: S | undefined, ...injected: unknown[]) => V | Promise<V>;
  /**
   * Decode a stored JSON value as the inner rich `T`. Return `undefined` if it doesn't fit,
   * so the feature resolves again (`mod.rs:222`).
   */
  decode?: (json: unknown) => unknown | undefined;
}

/** A feature flag, which `#[flag]` implements as a unit struct (`mod.rs:166`). */
export class Flag<S extends HasFeatures = HasFeatures, V = unknown> {
  readonly name: string;
  readonly registration: Registration;
  constructor(name: string, registration: Registration) {
    this.name = name;
    this.registration = registration;
  }

  get rich(): boolean {
    return this.registration.rich;
  }

  get typeName(): string {
    return this.registration.typeName;
  }

  isFor<T extends HasFeatures>(ctor: ScopeCtor<T>): boolean {
    return this.registration.scope === ctor;
  }
}

function wrapInject(name: string, error: unknown): never {
  if (error instanceof HttpError) throw error;
  const detail = error instanceof Error ? error.message : String(error);
  throw new Error(`injecting \`${name}\` failed: ${detail}`, { cause: error });
}

async function injected(name: string, keys: readonly ServiceKey<unknown>[]): Promise<unknown[]> {
  const services = Context.expect("laravel::feature").services();
  const values: unknown[] = [];
  for (const key of keys) {
    try {
      values.push(await services.resolve(key));
    } catch (error) {
      wrapInject(name, error);
    }
  }
  return values;
}

function boolFromJson(json: unknown): boolean {
  return json !== false;
}

function richToJson(value: unknown): unknown {
  if (value === undefined || value === null) return false;
  if (value === false) {
    throw new HttpError(500, "a rich feature value can't serialize to `false`, which is stored as inactive");
  }
  return value;
}

export function flag<S extends HasFeatures, V>(name: string, spec: FlagSpec<S, V>): Flag<S, V> {
  const stored = spec.name ?? name;
  const scope = (spec.scope ?? Global) as ScopeCtor;
  const guest = spec.guest === true;
  const rich = spec.rich === true;
  const inject = spec.inject ?? [];
  const decode = spec.decode;

  const registration: Registration = {
    name: stored,
    typeName: spec.typeName ?? stored,
    scope,
    scopeName: (scope as { scopeName?: string }).scopeName ?? scope.name,
    rich,
    guest,
    isActive(value: unknown) {
      return rich ? value !== undefined && value !== null : value === true;
    },
    inactive() {
      return rich ? undefined : false;
    },
    toJson(value: unknown) {
      return rich ? richToJson(value) : value === true;
    },
    fromJson(json: unknown) {
      if (!rich) return { value: boolFromJson(json) };
      if (json === false) return { value: undefined };
      if (decode !== undefined) {
        const inner = decode(json);
        return inner === undefined ? undefined : { value: inner };
      }
      return { value: json };
    },
    decodeWrite(json: unknown) {
      if (!rich) {
        if (typeof json !== "boolean") {
          throw new HttpError(422, `The value doesn't fit the \`${stored}\` flag: invalid type`);
        }
        return json;
      }
      if (json === false) return undefined;
      if (decode !== undefined) {
        const inner = decode(json);
        if (inner === undefined) {
          throw new HttpError(422, `The value doesn't fit the \`${stored}\` flag: unknown variant`);
        }
        return inner;
      }
      return json;
    },
    input(scopeValue) {
      if (scope === Global) return GUEST_NONE;
      if (guest) return scopeValue === undefined ? GUEST_NONE : scopeValue;
      return scopeValue;
    },
    before(scopeValue) {
      if (spec.before === undefined) return undefined;
      if (scope === Global) return spec.before(undefined);
      if (!guest && scopeValue === undefined) return undefined;
      return spec.before(scopeValue as S | undefined);
    },
    runsFor(scopeValue) {
      return scope === Global || guest || scopeValue !== undefined;
    },
    resolve(scopeValue) {
      return Promise.resolve().then(async () => {
        const services = inject.length === 0 ? [] : await injected(stored, inject);
        if (scope === Global) return spec.resolve(undefined, ...services);
        return spec.resolve(scopeValue as S | undefined, ...services);
      });
    },
  };

  if (spec.register !== false) submit(registration);
  return new Flag(stored, registration);
}

/**
 * `job.rs:439` `duplicate_names`, for features (`provider.rs:19`).
 * Type names are joined with ` and `.
 */
export function duplicateFeatureNames(flags: Iterable<[string, string]>): void {
  const named = new Map<string, string[]>();
  for (const [name, typeName] of flags) {
    const list = named.get(name);
    if (list === undefined) named.set(name, [typeName]);
    else list.push(typeName);
  }
  const duplicates = [...named.entries()].filter(([, list]) => list.length > 1).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const first = duplicates[0];
  if (first === undefined) return;
  const [name, typeNames] = first;
  throw new Error(
    `the features ${typeNames.map((type) => `\`${type}\``).join(" and ")} are all named \`${name}\`: give each its own \`#[flag(name = "..")]\``,
  );
}
