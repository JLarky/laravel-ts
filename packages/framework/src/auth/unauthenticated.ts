/**
 * A guest where a logged-in user is needed (`auth/middleware.rs` `Unauthenticated`).
 * A browser is redirected to the login page. A request that expects JSON, or an application
 * without a login page, gets a 401 with "Unauthenticated."
 */

import { Context } from "../foundation/context.ts";
import { expectsJson, HttpError, RENDER_ERROR, type RendersItself } from "../http/response.ts";
import { redirectTo } from "../session/request.ts";
import { absolute, rememberIntended } from "./intended.ts";
import { AuthRegistry } from "./registry.ts";

export class UnauthenticatedError extends HttpError implements RendersItself {
  constructor() {
    super(401, "Unauthenticated.");
    this.name = "Unauthenticated";
  }

  [RENDER_ERROR](request: Request, api: boolean, status: number): Response | undefined {
    if (status >= 500 || expectsJson(request, api)) return undefined;
    const context = Context.current();
    const login = context?.services().built(AuthRegistry)?.pages.path("login");
    const state = context?.httpState();
    if (login === undefined || state === undefined) return undefined;
    rememberIntended(state);
    return redirectTo(absolute(login));
  }
}
