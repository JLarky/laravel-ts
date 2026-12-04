/**
 * Scopes, keys, and the `HasFeatures` surface (`feature/mod.rs`).
 */

/** How the store identifies a scope, by its kind and ID, as `User|42` (`mod.rs:573`). */
export class ScopeKey {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }

  static new(kind: string, id: string | number | bigint): ScopeKey {
    return new ScopeKey(`${kind}|${id}`);
  }

  /** `mod.rs:591` `__laravel_null`. */
  static guest(): ScopeKey {
    return new ScopeKey("__laravel_null");
  }

  /** `mod.rs:548` `__laravel_global`. */
  static global(): ScopeKey {
    return new ScopeKey("__laravel_global");
  }

  asStr(): string {
    return this.value;
  }

  toString(): string {
    return this.value;
  }

  equals(other: ScopeKey): boolean {
    return this.value === other.value;
  }
}

/** A type that features are checked for (`mod.rs:451`). */
export interface HasFeatures {
  featureKey(): ScopeKey;
}

/** Constructor identity for a scope type, used by `isFor` the way Rust uses `TypeId`. */
export type ScopeCtor<S extends HasFeatures = HasFeatures> = {
  readonly name: string;
  readonly scopeName?: string;
  readonly prototype?: S;
};

/** `mod.rs:552` `User` for `app::models::User`. */
export function shortTypeName(path: string): string {
  const beforeGeneric = path.split("<")[0] ?? path;
  const parts = beforeGeneric.split(".");
  return parts[parts.length - 1] ?? beforeGeneric;
}

/** A user's key is its type's name and ID, as `User|42` (`mod.rs:511`). */
export function authenticatableKey(typeName: string, id: string | number | bigint): ScopeKey {
  return ScopeKey.new(shortTypeName(typeName), id);
}

/** The scope of application-wide features (`mod.rs:533`). */
export class Global implements HasFeatures {
  static readonly instance = new Global();
  static readonly scopeName = "laravel::feature::Global";

  featureKey(): ScopeKey {
    return ScopeKey.global();
  }
}
