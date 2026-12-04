/**
 * `laravel-rust-core-0.1.4/src/config/features.rs`: `FEATURE_STORE`, `DB_FEATURE_CONNECTION`,
 * `DB_FEATURE_TABLE`. The default store is `database` (the crate's default when the database
 * driver is on).
 */

export type FeatureStoreKind =
  | { readonly kind: "memory" }
  | { readonly kind: "database" }
  | { readonly kind: "custom"; readonly name: string };

export interface FeatureConfig {
  store: FeatureStoreKind;
  connection?: string;
  table: string;
}

export function featuresFromEnv(env: Record<string, string | undefined> = {}): FeatureConfig {
  return {
    store: parseStore(env.FEATURE_STORE),
    connection: env.DB_FEATURE_CONNECTION || undefined,
    table: env.DB_FEATURE_TABLE ?? "features",
  };
}

/** `features.rs:52` `FromStr` for `Store`. Names are case-insensitive. */
export function parseStore(value: string | undefined): FeatureStoreKind {
  if (value === undefined) return { kind: "database" };
  if (value === "") throw new Error("FEATURE_STORE must be a feature store name");
  const name = value.toLowerCase();
  if (name === "memory") return { kind: "memory" };
  if (name === "database") return { kind: "database" };
  return { kind: "custom", name };
}

export function driverName(config: FeatureConfig): string {
  switch (config.store.kind) {
    case "memory":
      return "memory";
    case "database":
      return "database";
    case "custom":
      return config.store.name.toLowerCase();
  }
}

export function defaultFeatureConfig(): FeatureConfig {
  return { store: { kind: "database" }, table: "features" };
}

/** Held on the container so the database factory can read the selected table (`store.rs:289`). */
export class FeatureOptions {
  readonly config: FeatureConfig;
  constructor(config: FeatureConfig) {
    this.config = config;
  }
}
