/**
 * The stores that keep feature values, as JSON text keyed by feature name and scope
 * (`feature/store.rs`).
 */

import type { Services } from "../foundation/container.ts";
import { FeatureOptions, driverName, type FeatureConfig } from "./config.ts";
import type { ScopeKey } from "./types.ts";

/** Stored values, by feature name and scope (`store.rs:19`). */
export class StoredValues {
  readonly #rows = new Map<string, string>();

  static key(feature: string, scope: ScopeKey): string {
    return `${feature}\0${scope.asStr()}`;
  }

  get(feature: string, scope: ScopeKey): string | undefined {
    return this.#rows.get(StoredValues.key(feature, scope));
  }

  set(feature: string, scope: ScopeKey, value: string): void {
    this.#rows.set(StoredValues.key(feature, scope), value);
  }

  take(feature: string, scope: ScopeKey): string | undefined {
    const key = StoredValues.key(feature, scope);
    const value = this.#rows.get(key);
    this.#rows.delete(key);
    return value;
  }

  entries(): IterableIterator<[string, string]> {
    return this.#rows.entries();
  }

  get size(): number {
    return this.#rows.size;
  }
}

/**
 * A store that keeps feature values (`store.rs:94`). Each value is a feature's JSON, as text,
 * for one scope.
 */
export interface FeatureStore {
  getMany(features: readonly string[], scopes: readonly ScopeKey[]): Promise<StoredValues>;
  add(feature: string, scope: ScopeKey, value: string): Promise<string | undefined>;
  set(feature: string, scope: ScopeKey, value: string): Promise<void>;
  updateAll(feature: string, value: string): Promise<void>;
  forget(feature: string, scope: ScopeKey): Promise<void>;
  purge(features: readonly string[]): Promise<void>;
  storedNames(): Promise<string[]>;
  /** Flags this store defines that the application's code doesn't (`store.rs:173`). */
  definedFor?(scope: ScopeKey): Promise<string[]>;
}

/** The application's feature store, whichever driver it uses (`store.rs:236`). */
export class Store implements FeatureStore {
  readonly inner: FeatureStore;
  constructor(inner: FeatureStore) {
    this.inner = inner;
  }

  getMany(features: readonly string[], scopes: readonly ScopeKey[]): Promise<StoredValues> {
    return this.inner.getMany(features, scopes);
  }
  add(feature: string, scope: ScopeKey, value: string): Promise<string | undefined> {
    return this.inner.add(feature, scope, value);
  }
  set(feature: string, scope: ScopeKey, value: string): Promise<void> {
    return this.inner.set(feature, scope, value);
  }
  updateAll(feature: string, value: string): Promise<void> {
    return this.inner.updateAll(feature, value);
  }
  forget(feature: string, scope: ScopeKey): Promise<void> {
    return this.inner.forget(feature, scope);
  }
  purge(features: readonly string[]): Promise<void> {
    return this.inner.purge(features);
  }
  storedNames(): Promise<string[]> {
    return this.inner.storedNames();
  }
  definedFor(scope: ScopeKey): Promise<string[]> {
    return this.inner.definedFor?.(scope) ?? Promise.resolve([]);
  }
}

export type StoreFactory = (services: Services) => FeatureStore | Promise<FeatureStore>;

/** The registry of feature store drivers (`store.rs:278`). Names are case-insensitive. */
export class Drivers {
  readonly #factories = new Map<string, StoreFactory>();

  constructor() {
    this.extend("memory", () => new MemoryStore());
    this.extend("database", async (services) => {
      const { DatabaseStore } = await import("./database.ts");
      return DatabaseStore.fromServices(services);
    });
  }

  extend(name: string, factory: StoreFactory): this {
    this.#factories.set(name.toLowerCase(), factory);
    return this;
  }

  get(name: string): StoreFactory | undefined {
    return this.#factories.get(name.toLowerCase());
  }

  /**
   * `store.rs:333` `register`. Only the selected driver's factory runs, when the store is first
   * resolved.
   */
  register(services: Services, config: FeatureConfig): void {
    const name = driverName(config);
    const factory = this.#factories.get(name);
    if (factory === undefined) {
      throw new Error(unregisteredStore(name));
    }
    services.singleton(Store, async () => new Store(await factory(services)));
  }
}

function unregisteredStore(name: string): string {
  if (name === "database") {
    return "the `database` feature store needs a database driver feature: `database-sqlite`, `database-postgres` or `database-mysql`";
  }
  if (name === "array") {
    return "the feature store `array` isn't registered: the in-memory store is `memory`";
  }
  return `the feature store \`${name}\` isn't registered`;
}

/** Values in the application's memory, so tests never share them (`store.rs:357`). */
export class MemoryStore implements FeatureStore {
  readonly rows = new Map<string, string>();

  async getMany(features: readonly string[], scopes: readonly ScopeKey[]): Promise<StoredValues> {
    const found = new StoredValues();
    for (const feature of features) {
      for (const scope of scopes) {
        const value = this.rows.get(StoredValues.key(feature, scope));
        if (value !== undefined) found.set(feature, scope, value);
      }
    }
    return found;
  }

  async add(feature: string, scope: ScopeKey, value: string): Promise<string | undefined> {
    const key = StoredValues.key(feature, scope);
    const earlier = this.rows.get(key);
    if (earlier !== undefined) return earlier;
    this.rows.set(key, value);
    return undefined;
  }

  async set(feature: string, scope: ScopeKey, value: string): Promise<void> {
    this.rows.set(StoredValues.key(feature, scope), value);
  }

  async updateAll(feature: string, value: string): Promise<void> {
    const prefix = `${feature}\0`;
    for (const key of this.rows.keys()) {
      if (key.startsWith(prefix)) this.rows.set(key, value);
    }
  }

  async forget(feature: string, scope: ScopeKey): Promise<void> {
    this.rows.delete(StoredValues.key(feature, scope));
  }

  async purge(features: readonly string[]): Promise<void> {
    const names = new Set(features);
    for (const key of [...this.rows.keys()]) {
      const name = key.slice(0, key.indexOf("\0"));
      if (names.has(name)) this.rows.delete(key);
    }
  }

  async storedNames(): Promise<string[]> {
    return [...this.rows.keys()].map((key) => key.slice(0, key.indexOf("\0")));
  }
}

/** `app.features().extend` (`store.rs:316`). */
export function featureDrivers(services: Services): Drivers {
  let drivers = services.built(Drivers);
  if (drivers === undefined) {
    drivers = new Drivers();
    services.instance(Drivers, drivers);
  }
  return drivers;
}

export function registerFeatures(services: Services, config: FeatureConfig): void {
  try {
    services.instance(FeatureOptions, new FeatureOptions(config));
    featureDrivers(services).register(services, config);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`the application's feature store is invalid: ${message}`);
  }
}
