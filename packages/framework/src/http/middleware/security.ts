import type { Middleware, Next } from "../pipeline.ts";
import type { RequestState } from "../state.ts";

/**
 * `SecurityHeaders`. Adds `X-Frame-Options: SAMEORIGIN` and `X-Content-Type-Options: nosniff`
 * after the rest of the stack. A value the response already has wins (`entry().or_insert`).
 * Global, so it also covers errors raised by later middleware.
 */
export class SecurityHeaders implements Middleware {
  readonly name = "SecurityHeaders";

  async handle(request: RequestState, next: Next): Promise<Response> {
    const response = await next(request);
    if (!response.headers.has("x-frame-options")) response.headers.set("x-frame-options", "SAMEORIGIN");
    if (!response.headers.has("x-content-type-options")) response.headers.set("x-content-type-options", "nosniff");
    return response;
  }
}
