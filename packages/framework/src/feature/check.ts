/**
 * The one read path and the one write path that every feature function uses (`feature/check.rs`).
 */

import { Context } from "../foundation/context.ts";
import { HttpError } from "../http/response.ts";
import { GUEST_NONE } from "./flag.ts";
import { FeatureRegistry, findRegistration, registrations, type Registration } from "./registry.ts";
import { Store } from "./store.ts";
import { Global, ScopeKey, type HasFeatures } from "./types.ts";

/** The values one context read or resolved, by feature and scope (`check.rs:22`). */
export class Memos {
  readonly #values = new Map<string, Map<string, unknown>>();

  get(feature: string, scope: ScopeKey): unknown | undefined {
    return this.#values.get(feature)?.get(scope.asStr());
  }

  /** Keep the value unless the context already has one, and return the one it had (`check.rs:34`). */
  remember(feature: string, scope: ScopeKey, value: unknown): unknown | undefined {
    let scopes = this.#values.get(feature);
    if (scopes === undefined) {
      scopes = new Map();
      this.#values.set(feature, scopes);
    }
    const key = scope.asStr();
    if (scopes.has(key)) return scopes.get(key);
    scopes.set(key, value);
    return undefined;
  }

  put(feature: string, scope: ScopeKey, value: unknown): void {
    let scopes = this.#values.get(feature);
    if (scopes === undefined) {
      scopes = new Map();
      this.#values.set(feature, scopes);
    }
    scopes.set(scope.asStr(), value);
  }

  forget(feature: string, scope: ScopeKey): void {
    this.#values.get(feature)?.delete(scope.asStr());
  }

  forgetFeature(feature: string): void {
    this.#values.delete(feature);
  }
}

export type Fake =
  | { readonly tag: "value"; readonly json: unknown }
  | { readonly tag: "using"; readonly using: (input: unknown) => unknown };

/** `feature::fake` and `feature::fake_using` fakes, by feature (`check.rs:62`). */
export class Fakes {
  readonly #values = new Map<string, Fake>();

  insert(feature: string, fake: Fake): void {
    const earlier = this.#values.get(feature);
    this.#values.set(feature, fake);
    void earlier;
  }

  get(feature: string): Fake | undefined {
    return this.#values.get(feature);
  }
}

export type Lookup<V> =
  | { readonly tag: "decided"; readonly value: V }
  | { readonly tag: "missing"; readonly key: ScopeKey };

function currentFlags(): readonly Registration[] {
  const context = Context.current();
  if (context !== undefined) {
    try {
      return context.part(FeatureRegistry).flags;
    } catch {
      return registrations();
    }
  }
  return registrations();
}

export function currentRegistration(name: string): Registration | undefined {
  return findRegistration(name, currentFlags());
}

export function definedRegistrations(): Registration[] {
  return [...currentFlags()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export function keyOf(scope: HasFeatures | undefined): ScopeKey {
  return scope === undefined ? ScopeKey.guest() : scope.featureKey();
}

async function resolveStore(): Promise<Store> {
  const found = await Context.expect("laravel::feature").services().resolve(Store);
  return found;
}

/** Decide the value without the store (`check.rs:227`). */
export function lookup(feature: Registration, context: Context, scope: HasFeatures | undefined): Lookup<unknown> {
  const fake = context.part(Fakes).get(feature.name);
  if (fake?.tag === "value") {
    const decoded = feature.fromJson(fake.json);
    if (decoded !== undefined) return { tag: "decided", value: decoded.value };
  } else if (fake?.tag === "using") {
    const input = feature.input(scope);
    if (input === undefined) return { tag: "decided", value: feature.inactive() };
    return { tag: "decided", value: fake.using(input === GUEST_NONE ? undefined : input) };
  }
  const before = feature.before(scope);
  if (before !== undefined) return { tag: "decided", value: before };
  if (!feature.runsFor(scope)) return { tag: "decided", value: feature.inactive() };

  const key = keyOf(scope);
  const memo = context.local(Memos).get(feature.name, key);
  if (memo !== undefined) {
    const decoded = feature.fromJson(memo);
    if (decoded !== undefined) return { tag: "decided", value: decoded.value };
  }
  return { tag: "missing", key };
}

function publish(
  feature: Registration,
  context: Context,
  name: string,
  key: ScopeKey,
  value: unknown,
  json: unknown,
): unknown {
  const earlier = context.local(Memos).remember(name, key, json);
  if (earlier === undefined) return value;
  return feature.fromJson(earlier)?.value ?? value;
}

function parseStored(feature: Registration, stored: string): { value: unknown; json: unknown } | undefined {
  let json: unknown;
  try {
    json = JSON.parse(stored) as unknown;
  } catch {
    return undefined;
  }
  const decoded = feature.fromJson(json);
  if (decoded === undefined) return undefined;
  return { value: decoded.value, json };
}

/**
 * Use the stored value when it decodes, or resolve and store a new one (`check.rs:263`).
 * When another check stores its value first, that value wins.
 */
export async function settle(
  feature: Registration,
  context: Context,
  store: Store,
  scope: HasFeatures | undefined,
  key: ScopeKey,
  stored: string | undefined,
): Promise<unknown> {
  if (stored !== undefined) {
    const decoded = parseStored(feature, stored);
    if (decoded !== undefined) return publish(feature, context, feature.name, key, decoded.value, decoded.json);
  }
  if (!feature.runsFor(scope)) return feature.inactive();

  const value = await feature.resolve(scope);
  const json = feature.toJson(value);
  const text = JSON.stringify(json);
  let replace = stored !== undefined;
  if (stored === undefined) {
    const earlier = await store.add(feature.name, key, text);
    if (earlier !== undefined) {
      const decoded = parseStored(feature, earlier);
      if (decoded !== undefined) return publish(feature, context, feature.name, key, decoded.value, decoded.json);
      replace = true;
    }
  }
  if (replace) {
    console.warn(
      `A stored feature value no longer decodes, so it was resolved again (feature=${feature.name} scope=${key.asStr()})`,
    );
    await store.set(feature.name, key, text);
  }

  return publish(feature, context, feature.name, key, value, json);
}

/** The feature's value for a scope, or for a guest when `scope` is `undefined` (`check.rs:119`). */
export async function valueOf(feature: Registration, scope: HasFeatures | undefined): Promise<unknown> {
  const context = Context.expect("laravel::feature");
  const found = lookup(feature, context, scope);
  if (found.tag === "decided") return found.value;
  const store = await resolveStore();
  const stored = (await store.getMany([feature.name], [found.key])).take(feature.name, found.key);
  return settle(feature, context, store, scope, found.key, stored);
}

function settleExternal(context: Context, name: string, key: ScopeKey, stored: string | undefined): unknown {
  let json: unknown = false;
  if (stored !== undefined) {
    try {
      json = JSON.parse(stored) as unknown;
    } catch {
      json = false;
    }
  }
  return context.local(Memos).remember(name, key, json) ?? json;
}

/** External flags the store defines for these scopes, which the code doesn't (`check.rs:369`). */
export async function externals(keys: readonly ScopeKey[]): Promise<Array<[string, ScopeKey]>> {
  const store = await resolveStore();
  const found: Array<[string, ScopeKey]> = [];
  for (const key of keys) {
    for (const name of await store.definedFor(key)) {
      if (currentRegistration(name) === undefined) found.push([name, key]);
    }
  }
  return found;
}

/**
 * The values of these features, by stored name, as JSON (`check.rs:138`).
 * Each feature checks as `valueOf` does, in order of stored name.
 */
export async function values(
  features: Iterable<readonly [Registration, HasFeatures | undefined]>,
  extra: Array<[string, ScopeKey]>,
): Promise<Record<string, unknown>> {
  const context = Context.expect("laravel::feature");
  const listed = [...features].sort((a, b) => (a[0].name < b[0].name ? -1 : a[0].name > b[0].name ? 1 : 0));
  const result: Record<string, unknown> = {};
  const missing: Array<[Registration, HasFeatures | undefined, ScopeKey]> = [];
  for (const [feature, scope] of listed) {
    const found = lookup(feature, context, scope);
    if (found.tag === "decided") {
      result[feature.name] = feature.toJson(found.value);
    } else {
      missing.push([feature, scope, found.key]);
    }
  }
  const missingExternals: Array<[string, ScopeKey]> = [];
  for (const [name, key] of extra) {
    const memo = context.local(Memos).get(name, key);
    if (memo !== undefined) result[name] = memo;
    else missingExternals.push([name, key]);
  }

  if (missing.length > 0 || missingExternals.length > 0) {
    const store = await resolveStore();
    const names = [...missing.map(([feature]) => feature.name), ...missingExternals.map(([name]) => name)];
    const keys = [...missing.map(([, , key]) => key), ...missingExternals.map(([, key]) => key)];
    const uniqueKeys: ScopeKey[] = [];
    const seen = new Set<string>();
    for (const key of keys) {
      if (seen.has(key.asStr())) continue;
      seen.add(key.asStr());
      uniqueKeys.push(key);
    }
    const stored = await store.getMany(names, uniqueKeys);
    for (const [feature, scope, key] of missing) {
      const row = stored.take(feature.name, key);
      result[feature.name] = feature.toJson(await settle(feature, context, store, scope, key, row));
    }
    for (const [name, key] of missingExternals) {
      result[name] = settleExternal(context, name, key, stored.take(name, key));
    }
  }

  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function registeredFor(scopeCtor: unknown, scope: HasFeatures | undefined): Array<[Registration, HasFeatures | undefined]> {
  return currentFlags()
    .filter((feature) => feature.scope === scopeCtor)
    .map((feature) => [feature, scope]);
}

export async function allFor(scopeCtor: unknown, scope: HasFeatures | undefined): Promise<Record<string, unknown>> {
  const extra = await externals([keyOf(scope)]);
  return values(registeredFor(scopeCtor, scope), extra);
}

/** Store and resolve the feature's values for every scope this context hasn't checked yet (`check.rs:199`). */
export async function load(feature: Registration, scopes: Iterable<HasFeatures>): Promise<void> {
  const context = Context.expect("laravel::feature::load()");
  const seen = new Set<string>();
  const missing: Array<[HasFeatures, ScopeKey]> = [];
  for (const scope of scopes) {
    const found = lookup(feature, context, scope);
    if (found.tag === "missing" && !seen.has(found.key.asStr())) {
      seen.add(found.key.asStr());
      missing.push([scope, found.key]);
    }
  }
  if (missing.length === 0) return;
  const store = await resolveStore();
  const stored = await store.getMany([feature.name], missing.map(([, key]) => key));
  for (const [scope, key] of missing) {
    await settle(feature, context, store, scope, key, stored.take(feature.name, key));
  }
}

/** Store `Some(json)`, or delete the stored value (`check.rs:325`). */
export async function writeJson(name: string, key: ScopeKey, value: unknown | undefined): Promise<void> {
  const context = Context.expect("laravel::feature");
  const store = await resolveStore();
  if (value !== undefined) {
    await store.set(name, key, JSON.stringify(value));
    context.local(Memos).put(name, key, value);
  } else {
    await store.forget(name, key);
    context.local(Memos).forget(name, key);
  }
}

export async function writeEveryoneJson(name: string, value: unknown | undefined): Promise<void> {
  const context = Context.expect("laravel::feature::everyone()");
  const store = await resolveStore();
  if (value !== undefined) await store.updateAll(name, JSON.stringify(value));
  else await store.purge([name]);
  context.local(Memos).forgetFeature(name);
}

/** Store a typed value. Pass `forget: true` to delete it (`check.rs:308`). */
export async function write(
  feature: Registration,
  scope: HasFeatures | undefined,
  value: unknown,
  forget = false,
): Promise<void> {
  if (scope === undefined && !feature.runsFor(undefined)) {
    throw new HttpError(500, `can't change the \`${feature.name}\` feature for a guest, since it doesn't run for guests`);
  }
  await writeJson(feature.name, keyOf(scope), forget ? undefined : feature.toJson(value));
}

export async function writeEveryone(feature: Registration, value: unknown, forget = false): Promise<void> {
  await writeEveryoneJson(feature.name, forget ? undefined : feature.toJson(value));
}

export async function allApplicationWide(): Promise<Record<string, unknown>> {
  return allFor(Global, Global.instance);
}
