import { requestContext } from "./context.ts";
import { compileMiddleware } from "./pipeline.ts";
import { renderError } from "./response.ts";
import { requestIdOf } from "./request-id.ts";
import { globalMiddleware } from "./middleware/groups.ts";
import { TrustProxies } from "./middleware/proxies.ts";
import { NO_INPUT, rebuildRequest, type RequestState } from "./state.ts";

export interface HttpOptions {
  env?: string;
  debug?: boolean;
  url?: string;
}

/**
 * Kernel work that runs before global middleware (`foundation/kernel.rs` `handle`), then the
 * global stack from `defaults.rs`. Both are built once here and reused for every request.
 *
 * Order, outer to inner:
 * 1. `TrustProxies` strips `Forwarded` and `X-Forwarded-*` (default: trust nobody).
 * 2. Trailing slashes are trimmed so routing sees `/users` for `/users/`. The public-directory
 *    exception is skipped with static file serving.
 * 3. `RequestId` is chosen and, after the stack returns, set on the response when the response
 *    doesn't already have one.
 * 4. Global middleware: `SecurityHeaders`, `TrustHosts`, `HandleCors`, `SpoofMethods`,
 *    `TrimStrings`, `ConvertEmptyStringsToNull`.
 * 5. `dispatch` (the route table). Route groups and route middleware run inside it.
 *
 * `HEAD` responses drop their body here. Rust's server does that below the kernel; Fetch leaves
 * the GET body attached, so this adapter removes it without changing status or headers.
 */
export function httpHandler(
  dispatch: (request: Request) => Promise<Response>,
  { env = "production", debug = false, url = "http://localhost" }: HttpOptions,
): (request: Request) => Promise<Response> {
  const proxies = new TrustProxies();
  const stack = globalMiddleware();
  const run = compileMiddleware(stack.entries, async (state) => {
    try {
      return await dispatch(state.fetch);
    } catch (error) {
      return renderError(error, state.fetch, false, state.debug);
    }
  });

  return async (incoming) => {
    const state = prepare(incoming, proxies, env, url, debug);
    const clientMethod = state.method;
    const response = await requestContext.run(state, () => run(state));
    return finalize(clientMethod, state.requestId, response);
  };
}

function prepare(
  incoming: Request,
  proxies: TrustProxies,
  env: string,
  appUrl: string,
  debug: boolean,
): RequestState {
  const stripped = proxies.apply(incoming);
  const url = new URL(stripped.url);
  const pathname = trimTrailingSlashes(url.pathname);
  let fetch = stripped;
  if (pathname !== url.pathname) {
    url.pathname = pathname;
    fetch = rebuildRequest(stripped, url, stripped.headers);
  }
  return {
    fetch,
    method: fetch.method,
    pathname,
    requestId: requestIdOf(fetch.headers),
    input: NO_INPUT,
    env,
    appUrl,
    debug,
  };
}

/** `kernel.rs` `trim_trailing_slashes`, without the `public/` directory exception. */
function trimTrailingSlashes(pathname: string): string {
  if (pathname.length <= 1 || !pathname.endsWith("/")) return pathname;
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

function finalize(clientMethod: string, requestId: string, response: Response): Response {
  if (!response.headers.has("x-request-id")) response.headers.set("x-request-id", requestId);
  if (!response.body && !response.headers.has("content-length") && response.status !== 204 && response.status !== 304) {
    response.headers.set("content-length", "0");
  }
  if (clientMethod !== "HEAD") return response;
  void response.body?.cancel().catch(() => {});
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
