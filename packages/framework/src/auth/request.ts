/**
 * Request helpers (`laravel-rust-http-0.1.4/src/auth/request.rs`).
 *
 * Fetch's `Request` is not extended. These read the active request from the context, which is
 * what `Auth::of` does.
 */

import { Context } from "../foundation/context.ts";
import { HttpError } from "../http/response.ts";
import type { RequestState } from "../http/state.ts";
import { webBag } from "../session/bag.ts";
import { Session } from "../session/session.ts";
import { Auth, requestUser } from "./guard.ts";
import type { Ability } from "./policy.ts";
import { AuthRegistry } from "./registry.ts";
import type { Authenticatable, UserType } from "./types.ts";

function state(): RequestState {
  const current = Context.expect("auth").httpState();
  if (current === undefined) throw new HttpError(500, "authentication needs the application's services");
  return current;
}

/** The logged-in user, or `undefined` for a guest (`Request::user`). */
export function user<U extends Authenticatable>(type: UserType<U>, request?: RequestState): Promise<U | undefined> {
  return Auth.of(type, request).then((auth) => auth.user());
}

/**
 * Whether anyone is logged in, through a request guard or the session guard
 * (`Request::authenticated`). It does not need the user type.
 */
export async function authenticated(request?: RequestState): Promise<boolean> {
  const current = request ?? Context.current()?.httpState();
  if (current === undefined) return false;
  const registry = Context.current()?.services().built(AuthRegistry);
  const type = registry?.guard()?.type;
  if (type !== undefined && requestUser(current, type) !== undefined) return true;
  const session = webBag(current).session;
  if (!(session instanceof Session) || type === undefined) return false;
  return (await Auth.of(type, current)).check();
}

/** `Request::can`. A guest is denied unless the method accepts guests. */
export async function can<U extends Authenticatable, Args extends readonly unknown[]>(
  type: UserType<U>,
  method: Ability<U, Args>,
  ...args: Args
): Promise<boolean> {
  return (await Auth.of(type, state())).can(method, ...args);
}

/** `Request::authorize`. */
export async function authorize<U extends Authenticatable, Args extends readonly unknown[]>(
  type: UserType<U>,
  method: Ability<U, Args>,
  ...args: Args
): Promise<void> {
  await (await Auth.of(type, state())).authorize(method, ...args);
}
