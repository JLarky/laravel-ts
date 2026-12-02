import { compileMiddleware } from "./pipeline.ts";
import { renderError } from "./response.ts";
import { globalMiddleware } from "./middleware/groups.ts";
import type { RequestState } from "./state.ts";

/**
 * The global middleware stack from `defaults.rs`, built once and wrapped around the router,
 * as `MiddlewareGroup::apply_to_router` wraps it at boot. Every request only walks
 * `handle(state, next)`; the kernel (`foundation/kernel.rs`) has already done its work on the
 * state the stack receives.
 *
 * A middleware error is rendered with the request that middleware saw (`pipeline.rs` `Chained`),
 * negotiated like any other — the `api` group's forced JSON starts inside routing, not here.
 */
export function httpHandler(
  dispatch: (request: Request) => Promise<Response>,
): (state: RequestState) => Promise<Response> {
  const stack = globalMiddleware();
  return compileMiddleware(stack.entries, async (state) => {
    try {
      return await dispatch(state.fetch);
    } catch (error) {
      return renderError(error, state.fetch, false, state.debug);
    }
  });
}
