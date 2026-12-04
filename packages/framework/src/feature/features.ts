/**
 * Check and change features (`feature/mod.rs` `Features`, `Everyone`, and the free functions).
 */

import { Context } from "../foundation/context.ts";
import { HttpError } from "../http/response.ts";
import { AnyFlag, find, isActiveJson } from "./any.ts";
import {
  allApplicationWide,
  allFor,
  externals,
  Fakes,
  load as loadFeature,
  valueOf,
  write,
  writeEveryone,
} from "./check.ts";
import { Flag } from "./flag.ts";
import { Global, type HasFeatures, type ScopeCtor } from "./types.ts";

export type FlagLike<S extends HasFeatures = HasFeatures, V = unknown> = Flag<S, V> | AnyFlag;

function isAny(feature: FlagLike): feature is AnyFlag {
  return feature instanceof AnyFlag;
}

/**
 * The features of one scope, from `HasFeatures.features()`, or of a guest, from {@link guest}
 * (`mod.rs:901`).
 */
function ctorName(ctor: ScopeCtor): string {
  return (ctor as { scopeName?: string }).scopeName ?? ctor.name;
}

export class Features<S extends HasFeatures = HasFeatures> {
  readonly scope: S | undefined;
  readonly scopeCtor: ScopeCtor<S>;
  constructor(scope: S | undefined, scopeCtor: ScopeCtor<S>) {
    this.scope = scope;
    this.scopeCtor = scopeCtor;
  }

  async active(feature: FlagLike<S>): Promise<boolean> {
    const value = await this.value(feature);
    if (isAny(feature)) return isActiveJson(value);
    return feature.registration.isActive(value);
  }

  async inactive(feature: FlagLike<S>): Promise<boolean> {
    return !(await this.active(feature));
  }

  async someAreActive(features: readonly FlagLike<S>[]): Promise<boolean> {
    for (const feature of features) {
      if (await this.active(feature)) return true;
    }
    return false;
  }

  async allAreActive(features: readonly FlagLike<S>[]): Promise<boolean> {
    for (const feature of features) {
      if (!(await this.active(feature))) return false;
    }
    return true;
  }

  async value(feature: FlagLike<S>): Promise<unknown> {
    if (isAny(feature)) return feature.valueFor(this.scopeCtor, ctorName(this.scopeCtor), this.scope);
    if (feature.registration.scope !== this.scopeCtor) {
      throw new HttpError(
        500,
        `the \`${feature.name}\` flag is checked for \`${feature.registration.scopeName}\`, not \`${ctorName(this.scopeCtor)}\``,
      );
    }
    return valueOf(feature.registration, this.scope);
  }

  async activate(feature: FlagLike<S>): Promise<void> {
    if (isAny(feature)) {
      const json = feature.activeJson();
      await feature.writeFor(this.scopeCtor, ctorName(this.scopeCtor), this.scope, json);
      return;
    }
    if (feature.rich) {
      throw new HttpError(500, `the \`${feature.name}\` flag has a rich value, so it activates with \`activate_with\``);
    }
    await write(feature.registration, this.scope, true);
  }

  async activateWith(feature: FlagLike<S>, value: unknown): Promise<void> {
    if (isAny(feature)) {
      const json = feature.withJson(value);
      await feature.writeFor(this.scopeCtor, ctorName(this.scopeCtor), this.scope, json);
      return;
    }
    if (!feature.rich) {
      throw new HttpError(500, `the \`${feature.name}\` flag is a \`bool\`, so it activates with \`activate\``);
    }
    await write(feature.registration, this.scope, value);
  }

  async deactivate(feature: FlagLike<S>): Promise<void> {
    if (isAny(feature)) {
      await feature.writeFor(this.scopeCtor, ctorName(this.scopeCtor), this.scope, false);
      return;
    }
    await write(feature.registration, this.scope, feature.registration.inactive());
  }

  async forget(feature: FlagLike<S>): Promise<void> {
    if (isAny(feature)) {
      await feature.writeFor(this.scopeCtor, ctorName(this.scopeCtor), this.scope, undefined);
      return;
    }
    await write(feature.registration, this.scope, feature.registration.inactive(), true);
  }

  async all(): Promise<Record<string, unknown>> {
    return allFor(this.scopeCtor, this.scope);
  }

  async find(name: string): Promise<AnyFlag | undefined> {
    const defined = find(name);
    if (defined !== undefined) return defined;
    const store = await Context.expect("laravel::feature").services().resolve(
      (await import("./store.ts")).Store,
    );
    const names = await store.definedFor((await import("./check.ts")).keyOf(this.scope));
    const match = names.find((definedName) => definedName === name);
    return match === undefined ? undefined : AnyFlag.external(match);
  }
}

/** A type that features are checked for, with `.features()` (`mod.rs:473`). */
export abstract class FeatureScope implements HasFeatures {
  abstract featureKey(): import("./types.ts").ScopeKey;

  features(): Features<this> {
    return new Features(this, this.constructor as ScopeCtor<this>);
  }
}

export class GlobalScope extends FeatureScope {
  static readonly instance = new GlobalScope();
  featureKey() {
    return Global.instance.featureKey();
  }
}

/** Check and change features on an `Option<S>` (`mod.rs:494`). */
export function optionalFeatures<S extends HasFeatures>(
  scope: S | undefined | null,
  ctor: ScopeCtor<S>,
): Features<S> {
  return new Features(scope ?? undefined, ctor);
}

/** Features of the scope type `S` for a visitor who isn't logged in (`mod.rs:782`). */
export function guest<S extends HasFeatures>(ctor: ScopeCtor<S>): Features<S> {
  return new Features(undefined, ctor);
}

export async function active(feature: FlagLike<Global>): Promise<boolean> {
  return new Features(Global.instance, Global).active(feature);
}

export async function inactive(feature: FlagLike<Global>): Promise<boolean> {
  return new Features(Global.instance, Global).inactive(feature);
}

export async function someAreActive(features: readonly FlagLike<Global>[]): Promise<boolean> {
  return new Features(Global.instance, Global).someAreActive(features);
}

export async function allAreActive(features: readonly FlagLike<Global>[]): Promise<boolean> {
  return new Features(Global.instance, Global).allAreActive(features);
}

export async function value(feature: FlagLike<Global>): Promise<unknown> {
  return new Features(Global.instance, Global).value(feature);
}

export async function activate(feature: FlagLike<Global>): Promise<void> {
  return new Features(Global.instance, Global).activate(feature);
}

export async function activateWith(feature: FlagLike<Global>, value: unknown): Promise<void> {
  return new Features(Global.instance, Global).activateWith(feature, value);
}

export async function deactivate(feature: FlagLike<Global>): Promise<void> {
  return new Features(Global.instance, Global).deactivate(feature);
}

export async function forget(feature: FlagLike<Global>): Promise<void> {
  return new Features(Global.instance, Global).forget(feature);
}

export async function all(): Promise<Record<string, unknown>> {
  return allApplicationWide();
}

export async function load<S extends HasFeatures, V>(feature: Flag<S, V>, scopes: Iterable<S>): Promise<void> {
  await loadFeature(feature.registration, scopes);
}

/** Changes to a feature's stored values for every scope (`mod.rs:1069`). */
export class Everyone {
  async activate(feature: FlagLike): Promise<void> {
    if (isAny(feature)) {
      await feature.writeEveryone(feature.activeJson());
      return;
    }
    if (feature.rich) {
      throw new HttpError(500, `the \`${feature.name}\` flag has a rich value, so it activates with \`activate_with\``);
    }
    await writeEveryone(feature.registration, true);
  }

  async activateWith(feature: FlagLike, value: unknown): Promise<void> {
    if (isAny(feature)) {
      await feature.writeEveryone(feature.withJson(value));
      return;
    }
    if (!feature.rich) {
      throw new HttpError(500, `the \`${feature.name}\` flag is a \`bool\`, so it activates with \`activate\``);
    }
    await writeEveryone(feature.registration, value);
  }

  async deactivate(feature: FlagLike): Promise<void> {
    if (isAny(feature)) {
      await feature.writeEveryone(false);
      return;
    }
    await writeEveryone(feature.registration, feature.registration.inactive());
  }

  async forget(feature: FlagLike): Promise<void> {
    if (isAny(feature)) {
      await feature.writeEveryone(undefined);
      return;
    }
    await writeEveryone(feature.registration, feature.registration.inactive(), true);
  }
}

export function everyone(): Everyone {
  return new Everyone();
}

/** Make every check of the feature return this value (`mod.rs:851`). */
export function fake<S extends HasFeatures, V>(feature: Flag<S, V>, value: V): void {
  let json: unknown;
  try {
    json = feature.registration.toJson(value);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`the fake value of the \`${feature.name}\` feature doesn't serialize: ${detail}`);
  }
  Context.expect("laravel::feature::fake()").part(Fakes).insert(feature.name, { tag: "value", json });
}

/** Make every check of the feature return what the closure returns (`mod.rs:887`). */
export function fakeUsing<S extends HasFeatures, V>(feature: Flag<S, V>, using: (input: unknown) => V): void {
  Context.expect("laravel::feature::fake_using()")
    .part(Fakes)
    .insert(feature.name, { tag: "using", using: using as (input: unknown) => unknown });
}

export { externals };
