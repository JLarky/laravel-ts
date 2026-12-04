/**
 * The page a guest tried to visit (`auth/mod.rs` `INTENDED`, `auth/redirect.rs`).
 */

import { Context } from "../foundation/context.ts";
import type { RequestState } from "../http/state.ts";
import { webBag } from "../session/bag.ts";
import { redirectTo } from "../session/request.ts";
import { Session } from "../session/session.ts";

/** The session key of the page a guest tried to visit before logging in. */
export const INTENDED = "url.intended";

export function requestSession(request: RequestState): Session | undefined {
  const session = webBag(request).session;
  return session instanceof Session ? session : undefined;
}

/** Remember a GET request's URL so {@link intended} can return to it (`middleware.rs` `remember_intended`). */
export function rememberIntended(request: RequestState): void {
  if (request.method !== "GET") return;
  const session = requestSession(request);
  if (session === undefined) return;
  const query = request.query === "" ? "" : `?${request.query}`;
  session.put(INTENDED, `${request.origin}${request.pathname}${query}`);
}

/** An absolute URL for a route path. An absolute `path` is returned as it is. */
export function absolute(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const origin = (Context.current()?.origin() ?? "http://localhost").replace(/\/$/, "");
  return `${origin}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * Redirect to the page a guest tried to visit, or to `fallback` (`Redirect::intended`).
 * The session forgets the intended page once a redirect uses it.
 */
export function intended(fallback: string): Response {
  const state = Context.current()?.httpState();
  const session = state === undefined ? undefined : requestSession(state);
  const url = session?.pull(INTENDED, (value) => typeof value === "string");
  return redirectTo(typeof url === "string" ? url : absolute(fallback));
}
