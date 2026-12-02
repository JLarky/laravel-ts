import type { Middleware, Next } from "../pipeline.ts";
import type { RequestState } from "../state.ts";

/**
 * The default `web` group (`defaults.rs`): `EncryptCookies`, `StartSession`, `PreventRequestForgery`.
 * They are registered so the group matches Rust, and no route in this slice selects it.
 * `routes()` is group-less and `api()` uses the empty `api` group. Cookie encryption, the session,
 * and CSRF verification are outside the slice, so these handlers only pass the request on.
 */

export class EncryptCookies implements Middleware {
  readonly name = "EncryptCookies";

  async handle(request: RequestState, next: Next): Promise<Response> {
    return next(request);
  }
}

export class StartSession implements Middleware {
  readonly name = "StartSession";

  async handle(request: RequestState, next: Next): Promise<Response> {
    return next(request);
  }
}

export class PreventRequestForgery implements Middleware {
  readonly name = "PreventRequestForgery";

  async handle(request: RequestState, next: Next): Promise<Response> {
    return next(request);
  }
}
