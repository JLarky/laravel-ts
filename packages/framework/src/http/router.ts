import { currentRequestSpan } from "../foundation/telemetry.ts";
import { requestContext } from "./context.ts";
import { PathTrie } from "./matchit.ts";
import { apiMiddleware, webMiddleware } from "./middleware/groups.ts";
import { contentLengthOverLimit, LimitBody, LimitUploads, Timeout, DEFAULT_TIMEOUT_MS } from "./middleware/limits.ts";
import { compileMiddleware, type Middleware, type Next } from "./pipeline.ts";
import { requestOrigin } from "./context.ts";
import { extractArguments, intoHttp, responseBoundary } from "./handler.ts";
import { HttpError, pendingError, renderError } from "./response.ts";
import type { RequestState } from "./state.ts";

export interface RouteModel<T = unknown> {
  resolveRouteBinding(value: string): Promise<T | null>;
}

type Handler<Params> = (params: Params, request: Request) => Response | Promise<Response>;

type GroupName = "api" | "web" | undefined;

interface Route {
  path: string;
  parameterNames: string[];
  api: boolean;
  group: GroupName;
  handler: Handler<Record<string, unknown>>;
  bindings: Map<string, RouteModel>;
  /** Route middleware only. The group is prepended when the chain is compiled. */
  routeMiddleware: Middleware[];
  bodyLimit: number | null | undefined;
  uploadLimit: number | null | undefined;
  timeoutMs: number | null | undefined;
  /** Built at registration, reused for every request. `undefined` until the first compile. */
  compiled?: Next;
}

export type RouteLayer = Middleware | LimitBody | LimitUploads | Timeout;

export class RouteRegistration<Params> {
  readonly #route: Route;

  constructor(route: Route) {
    this.#route = route;
  }

  bind<Key extends Extract<keyof Params, string>>(name: Key, model: RouteModel): this {
    if (!this.#route.parameterNames.includes(name)) {
      throw new Error(`Route ${this.#route.path} has no {${name}} parameter`);
    }
    this.#route.bindings.set(name, model);
    return this;
  }

  /**
   * Route middleware, outside the handler and inside the group (`Route::middleware`).
   * `LimitBody`, `LimitUploads`, and `Timeout` are recorded for routing instead of running
   * as middleware, which is what Rust does with `IntoMiddleware` for those types.
   */
  middleware(layer: RouteLayer): this {
    if (layer instanceof LimitBody) this.#route.bodyLimit = layer.bytes;
    else if (layer instanceof LimitUploads) this.#route.uploadLimit = layer.bytes;
    else if (layer instanceof Timeout) this.#route.timeoutMs = layer.ms;
    else this.#route.routeMiddleware.push(layer);
    compileRoute(this.#route);
    return this;
  }
}

export class Router {
  /** The route table, as `routing/dispatch.rs` walks matchit's tree instead of a list. A nested
   * `Router` shares its parent's table, as `Router::merge` folds routes into one tree. */
  readonly #table: PathTrie<Route>;
  readonly #prefix: string;
  readonly #api: boolean;
  readonly #group: GroupName;

  constructor(prefix = "", api = false, parent?: Router, group?: GroupName) {
    this.#table = parent ? parent.#table : new PathTrie<Route>();
    this.#prefix = prefix;
    this.#api = api;
    this.#group = group === undefined ? (api ? "api" : undefined) : group;
  }

  get<Params extends object = Record<string, string>>(path: string, handler: Handler<Params>): RouteRegistration<Params> {
    const fullPath = "/" + [this.#prefix, path]
      .map((part) => part.replace(/^\/+|\/+$/g, ""))
      .filter(Boolean)
      .join("/");
    const parameterNames: string[] = [];
    for (const segment of fullPath.split("/").slice(1)) {
      const parameter = /^\{([a-zA-Z_][a-zA-Z0-9_]*)\}$/.exec(segment);
      if (parameter === null) continue;
      if (parameterNames.includes(parameter[1])) {
        throw new Error(`Duplicate route parameter {${parameter[1]}} in ${fullPath}`);
      }
      parameterNames.push(parameter[1]);
    }

    const route: Route = {
      path: fullPath,
      parameterNames,
      api: this.#api,
      group: this.#group,
      handler: handler as Handler<Record<string, unknown>>,
      bindings: new Map(),
      routeMiddleware: [],
      bodyLimit: undefined,
      uploadLimit: undefined,
      timeoutMs: undefined,
    };
    this.#table.insert(fullPath, route);
    compileRoute(route);
    return new RouteRegistration<Params>(route);
  }

  /**
   * `routing/dispatch.rs`, then `WithCurrentRoute` in `table.rs`. The tree
   * picks the route — static segments before parameters, the same priority
   * matchit gives them. `HEAD` uses the `GET` handler. A path match with the
   * wrong method is 405 (or a plain `OPTIONS`'s 200) and does not record a
   * current route, as those answers come before the route's own layer. A
   * matched route records `http.route` before the body limit, route middleware,
   * and the handler.
   */
  async dispatch(request: Request, debug = false): Promise<Response> {
    const state = requestContext.getStore();
    const path = state?.pathname ?? new URL(request.url).pathname;
    const method = state?.method ?? request.method;
    const matched = this.#table.at(path);
    if (matched === undefined) {
      return renderError(new HttpError(404), request, false, debug);
    }
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed(method, request, debug);
    return dispatchMatched(matched.value, matched.params, request, debug);
  }
}

function methodNotAllowed(method: string, request: Request, debug: boolean): Response {
  // `GET,HEAD` has no space: the golden fixtures captured from the real app use
  // axum's spelling, which joins the methods with a bare comma.
  const response = method === "OPTIONS"
    ? new Response(null)
    : renderError(new HttpError(405), request, false, debug);
  response.headers.set("allow", "GET,HEAD");
  return response;
}

/**
 * `routing/table.rs` `with_current_route`: the route is current from here on.
 * Its parameters decode first — invalid encoding is 404 before the route is
 * recorded — then the route reaches the request's span and its state before
 * the route's middleware, its limits, and its handler run.
 */
function dispatchMatched(route: Route, rawParams: string[], request: Request, debug: boolean): Promise<Response> {
  const params: Array<readonly [string, string]> = [];
  for (const [index, name] of route.parameterNames.entries()) {
    try {
      params.push([name, decodeURIComponent(rawParams[index]!.replace(/%(?![\da-f]{2})/gi, "%25"))]);
    } catch {
      return Promise.resolve(renderError(new HttpError(404), request, false, debug));
    }
  }

  const state = requestContext.getStore();
  if (state) state.route = { pattern: route.path, params };

  // `routing/table.rs:797` records the matched route on the request's span before
  // the route's middleware and handler run, so the route reaches every later log line.
  const span = currentRequestSpan();
  if (span) {
    span.record("route", route.path);
    span.record("http.route", route.path);
  }

  if (contentLengthOverLimit(request.headers, route.bodyLimit, route.uploadLimit)) {
    // Negotiated like Rust's `check_length` error, not forced to JSON by the API handler.
    return Promise.resolve(renderError(new HttpError(413, "The POST data is too large."), request, false, debug));
  }

  const run = route.compiled ?? ((current: RequestState) => invoke(route, current));
  if (state) return run(state);
  return run(detachedState(request, debug));
}

function detachedState(request: Request, debug: boolean): RequestState {
  const url = new URL(request.url);
  return {
    fetch: request,
    method: request.method,
    pathname: url.pathname,
    origin: requestOrigin(request, url),
    query: url.search.slice(1),
    requestId: "",
    input: Object.create(null),
    env: "production",
    appUrl: "http://localhost",
    debug,
  };
}

function groupEntries(group: GroupName): readonly Middleware[] {
  if (group === "web") return webMiddleware.entries;
  if (group === "api") return apiMiddleware.entries;
  return [];
}

/** Group middleware wraps route middleware, which wraps the handler. Compiled once per route. */
function compileRoute(route: Route): void {
  const chain = [...groupEntries(route.group), ...route.routeMiddleware];
  const tail: Next = (state) => invoke(route, state);
  route.compiled = chain.length === 0 ? tail : compileMiddleware(chain, tail, route.api);
}

async function invoke(route: Route, state: RequestState): Promise<Response> {
  // `table.rs:731-734`: the boundary wraps the timeout, which wraps the handler.
  return responseBoundary(state, route.api, () => enforceTimeout(route, state));
}

/**
 * `limits.rs:339` `enforce`. A timeout becomes `Error::into_response()` (`:353`), a
 * pending error the boundary renders, not a rendered body of its own. A handler or
 * extractor that throws propagates to the boundary's `catch_unwind`.
 */
async function enforceTimeout(route: Route, state: RequestState): Promise<Response> {
  const timeoutMs = stateTimeout(route);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = runHandler(route, state);
    if (timeoutMs === null) return await work;
    const timeout = new Promise<Response>((resolve) => {
      timer = setTimeout(() => resolve(pendingTimeout(state, timeoutMs)), timeoutMs);
    });
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function pendingTimeout(state: RequestState, timeoutMs: number): Response {
  return pendingError(new HttpError(503, state.debug
    ? `the request took longer than ${timeoutMs / 1000}s to handle`
    : "Server Error"));
}

function stateTimeout(route: Route): number | null {
  return route.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : route.timeoutMs;
}

async function runHandler(route: Route, state: RequestState): Promise<Response> {
  const params = await extractArguments(state, route.parameterNames, route.bindings);
  return intoHttp(await route.handler(params, state.fetch));
}
