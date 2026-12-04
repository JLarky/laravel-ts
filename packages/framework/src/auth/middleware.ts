/**
 * Authentication middleware (`laravel-rust-http-0.1.4/src/auth/middleware.rs`).
 *
 * None of these run unless a route opts in. The `web` group does not include them, so
 * `/api/v1/chirps` and `/up` are unchanged.
 */

import { Context } from "../foundation/context.ts";
import type { Middleware, Next } from "../http/pipeline.ts";
import { expectsJson, HttpError } from "../http/response.ts";
import type { RequestState } from "../http/state.ts";
import { redirectTo } from "../session/request.ts";
import { Auth } from "./guard.ts";
import { forgetAuth, insertRequestUser, requestUser } from "./guard.ts";
import { absolute, rememberIntended } from "./intended.ts";
import { AuthRegistry } from "./registry.ts";
import type { Authenticatable, RequestGuard, UserType } from "./types.ts";
import { UnauthenticatedError } from "./unauthenticated.ts";

function registry(): AuthRegistry {
  const found = Context.expect("auth").services().built(AuthRegistry);
  if (found === undefined) {
    throw new HttpError(500, "there's no session guard: register one with `withAuth`");
  }
  return found;
}

function guardType(found: AuthRegistry): UserType<Authenticatable> {
  const type = found.guard()?.type;
  if (type === undefined) {
    throw new HttpError(500, "there's no session guard: register one with `withAuth`");
  }
  return type;
}

/** Lets through only users the session guard logged in (`Authenticate`). */
export class Authenticate implements Middleware {
  readonly name = "Authenticate";

  async handle(request: RequestState, next: Next): Promise<Response> {
    const auth = await Auth.of(guardType(registry()), request);
    if (await auth.check()) return next(request);
    throw new UnauthenticatedError();
  }
}

/**
 * Lets through only requests that `guard` authenticates (`Authenticate::via`).
 * `Auth` then returns that user. A guest gets the same response as {@link Authenticate}.
 */
export class AuthenticateVia<U extends Authenticatable> implements Middleware {
  readonly name: string;
  readonly #type: UserType<U>;
  readonly #guard: RequestGuard<U>;

  constructor(type: UserType<U>, guard: RequestGuard<U>) {
    this.name = `AuthenticateVia<${type.name}>`;
    this.#type = type;
    this.#guard = guard;
  }

  async handle(request: RequestState, next: Next): Promise<Response> {
    if (requestUser(request, this.#type) === undefined) {
      const user = await this.#guard.user(request);
      if (user === undefined) throw new UnauthenticatedError();
      forgetAuth(request, this.#type);
      insertRequestUser(request, this.#type, user);
    }
    return next(request);
  }
}

/**
 * Sends a logged-in user to the home page, or to `/` when none is marked
 * (`RedirectIfAuthenticated`). Use it on pages only guests need.
 */
export class RedirectIfAuthenticated implements Middleware {
  readonly name = "RedirectIfAuthenticated";

  async handle(request: RequestState, next: Next): Promise<Response> {
    const found = registry();
    const auth = await Auth.of(guardType(found), request);
    if (!(await auth.check())) return next(request);
    const home = found.pages.path("home");
    return redirectTo(absolute(home ?? "/"));
  }
}

/**
 * Lets through only users who have verified their email (`RequireVerifiedEmail`).
 * A type that does not derive `MustVerifyEmail` always gets through. A guest gets the
 * unauthenticated response. An unverified user is sent to the notice page, or gets a 403.
 */
export class RequireVerifiedEmail implements Middleware {
  readonly name = "RequireVerifiedEmail";

  async handle(request: RequestState, next: Next): Promise<Response> {
    const found = registry();
    const slot = found.guard();
    if (slot === undefined) {
      throw new HttpError(500, "there's no session guard: register one with `withAuth`");
    }
    const auth = await Auth.of(slot.type, request);
    const user = await auth.user();
    if (user === undefined) throw new UnauthenticatedError();
    const verified = slot.verifiesEmail
      ? slot.type.hasVerifiedEmail?.(user) === true
      : true;
    if (verified) return next(request);

    const notice = found.pages.path("verificationNotice");
    const api = request.api === true;
    if (notice !== undefined && !expectsJson(request.fetch, api)) {
      rememberIntended(request);
      return redirectTo(absolute(notice));
    }
    throw new HttpError(403, "Your email address is not verified.");
  }
}
