/**
 * `Request::session`, `Request::old` (`session/request.rs`) and `Redirect::back` (`redirect.rs`).
 */

import { Context } from "../foundation/context.ts";
import { HttpError } from "../http/response.ts";
import type { RequestState } from "../http/state.ts";
import { webBag } from "./bag.ts";
import type { Json } from "./attributes.ts";
import { Session } from "./session.ts";

const MISSING = "there's no session: only routes in the `web` group have one, started by StartSession";

/** `Request::session` (`request.rs:25`). Fails with 500 outside the `web` group. */
export function currentSession(): Session {
  const session = sessionFromContext();
  if (session === undefined) throw new HttpError(500, MISSING);
  return session;
}

/** `Request::old` (`request.rs:39`). `undefined` when this request has no session. */
export function oldInput(path: string): Json | undefined {
  return sessionFromContext()?.old(path);
}

/**
 * `Redirect::back` (`redirect.rs:14`). The `Referer`, or else the session's previous URL, or else
 * the application's URL.
 */
export function back(): Response {
  const context = Context.expect("Redirect.back()");
  const request = context.httpState();
  const referer = request?.fetch.headers.get("referer") ?? undefined;
  const previous = request === undefined ? undefined : sessionOn(request)?.previousUrl();
  const origin = context.origin().replace(/\/$/, "");
  return redirectTo(referer || previous || `${origin}/`);
}

export function redirectTo(location: string, status = 302): Response {
  return new Response(null, { status, headers: { location } });
}

/** `csrf_token` (`mod.rs:486`). */
export function csrfToken(): string {
  return currentSession().token();
}

/** `csrf_field` (`mod.rs:503`). */
export function csrfField(): string {
  const token = csrfToken().replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      default: return "&#039;";
    }
  });
  return `<input type="hidden" name="_token" value="${token}" autocomplete="off">`;
}

function sessionFromContext(): Session | undefined {
  const request = Context.current()?.httpState();
  return request === undefined ? undefined : sessionOn(request);
}

function sessionOn(request: RequestState): Session | undefined {
  const session = webBag(request).session;
  return session instanceof Session ? session : undefined;
}
