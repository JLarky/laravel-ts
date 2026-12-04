/**
 * Route middleware (`feature/middleware.rs`): `RequireFeature` and `ShareFeatures`.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { Context } from "../foundation/context.ts";
import { HttpError } from "../http/response.ts";
import type { Middleware, Next } from "../http/pipeline.ts";
import type { RequestState } from "../http/state.ts";
import { find, similar } from "./any.ts";
import { externals, keyOf, registeredFor, values } from "./check.ts";
import type { Flag } from "./flag.ts";
import { Global, type HasFeatures, type ScopeCtor } from "./types.ts";

const ACTING = new AsyncLocalStorage<HasFeatures>();

/** Test helper standing in for `acting_as` / `request.user()` while auth is unported. */
export function actingAs<T>(user: HasFeatures, fn: () => T): T {
  return ACTING.run(user, fn);
}

export function currentUser<T extends HasFeatures>(): T | undefined {
  return ACTING.getStore() as T | undefined;
}

type Otherwise = (state: RequestState) => Response | Promise<Response>;

/**
 * Route middleware that responds with `400 Bad Request` unless the feature is active
 * (`middleware.rs:52`).
 */
export class RequireFeature<S extends HasFeatures = HasFeatures, V = unknown> implements Middleware {
  readonly name: string;
  readonly #flag: Flag<S, V>;
  #otherwise: Otherwise | undefined;

  constructor(flag: Flag<S, V>) {
    this.#flag = flag;
    this.name = `RequireFeature:${flag.name}`;
  }

  otherwise(handler: Otherwise): this {
    this.#otherwise = handler;
    return this;
  }

  async handle(state: RequestState, next: Next): Promise<Response> {
    const { Features } = await import("./features.ts");
    const scope = this.#flag.registration.scope === Global ? Global.instance : currentUser();
    const active = await new Features(scope as S | undefined, this.#flag.registration.scope).active(this.#flag);
    if (active) return next(state);
    if (this.#otherwise !== undefined) return this.#otherwise(state);
    if (state.debug) throw new HttpError(400, `The \`${this.#flag.name}\` feature isn't active.`);
    throw new HttpError(400);
  }
}

/** The features `ShareFeatures` shared with one context's templates (`middleware.rs:219`). */
export class Shared {
  value: Record<string, unknown> | undefined;

  publish(features: Record<string, unknown>): void {
    this.value = features;
  }

  get(): Record<string, unknown> | undefined {
    return this.value;
  }
}

/**
 * Middleware that shares the request's user's features with templates (`middleware.rs:178`).
 * On every request it loads every feature whose scope is `U`, and every application-wide feature.
 */
export class ShareFeatures<U extends HasFeatures = HasFeatures> implements Middleware {
  readonly name = "ShareFeatures";
  readonly #userScope: ScopeCtor<U>;

  constructor(userScope: ScopeCtor<U>) {
    this.#userScope = userScope;
  }

  async handle(state: RequestState, next: Next): Promise<Response> {
    const user = currentUser<U>();
    const extra = await externals([keyOf(user), Global.instance.featureKey()]);
    const features = await values(
      [...registeredFor(this.#userScope, user), ...registeredFor(Global, Global.instance)],
      extra,
    );
    Context.expect("laravel::feature::ShareFeatures").local(Shared).publish(features);
    return next(state);
  }
}

/**
 * The value `ShareFeatures` shared for the feature with this stored name (`middleware.rs:254`).
 * Templates call this as `feature(name)`.
 */
export function sharedValue(name: string): unknown {
  const features = Context.current()?.local(Shared).get();
  if (features === undefined) {
    throw new Error(
      "`feature()` reads the features `ShareFeatures` shares: add `ShareFeatures::<User>::new()` to the `web` group",
    );
  }
  if (Object.hasOwn(features, name)) return features[name];
  if (find(name) !== undefined) {
    throw new Error(
      `the \`${name}\` flag isn't shared, since \`ShareFeatures\` shares the user's flags and application-wide ones`,
    );
  }
  const close = similar(name);
  if (close !== undefined) throw new Error(`unknown flag \`${name}\`, did you mean \`${close}\`?`);
  throw new Error(`unknown flag \`${name}\``);
}
