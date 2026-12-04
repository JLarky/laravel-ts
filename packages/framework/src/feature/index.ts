/**
 * `@laravel-ts/framework/feature` — Pennant-style feature flags from `laravel-rust-feature-0.1.4`.
 *
 * `#[flag]` is {@link flag}. Redis is not a built-in store. Template engines are not ported;
 * {@link ShareFeatures} still loads the map, and {@link sharedValue} is `feature(name)`.
 * Laravel PHP's `FeatureUpdated` events are not in the Rust crate.
 */

export { featuresFromEnv, parseStore, driverName, defaultFeatureConfig, FeatureOptions, type FeatureConfig, type FeatureStoreKind } from "./config.ts";
export {
  ScopeKey,
  Global,
  authenticatableKey,
  shortTypeName,
  type HasFeatures,
  type ScopeCtor,
} from "./types.ts";
export { Flag, flag, duplicateFeatureNames, type FlagSpec } from "./flag.ts";
export { FeatureRegistry, submit, registrations, replaceRegistrations, type Registration } from "./registry.ts";
export {
  Store,
  Drivers,
  MemoryStore,
  StoredValues,
  featureDrivers,
  registerFeatures,
  type FeatureStore,
  type StoreFactory,
} from "./store.ts";
export { DatabaseStore, featureTable } from "./database.ts";
export { Memos, Fakes, type Fake, type Lookup } from "./check.ts";
export { AnyFlag, find, similar, defined } from "./any.ts";
export {
  Features,
  FeatureScope,
  optionalFeatures,
  guest,
  active,
  inactive,
  someAreActive,
  allAreActive,
  value,
  activate,
  activateWith,
  deactivate,
  forget,
  all,
  load,
  Everyone,
  everyone,
  fake,
  fakeUsing,
} from "./features.ts";
export { RequireFeature, ShareFeatures, Shared, actingAs, currentUser, sharedValue } from "./middleware.ts";
