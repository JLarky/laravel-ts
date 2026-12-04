import { Context } from "../foundation/context.ts";
// serveStorage is imported dynamically in dispatch to keep local-node out of the default graph
import { currentRequestSpan } from "../foundation/telemetry.ts";
import { webBag } from "../session/bag.ts";
import { PathTrie } from "./matchit.ts";
import { apiMiddleware, webMiddleware } from "./middleware/groups.ts";
import { contentLengthOverLimit, LimitBody, LimitUploads, Timeout, DEFAULT_TIMEOUT_MS } from "./middleware/limits.ts";
import { compileMiddleware, type Middleware, type Next } from "./pipeline.ts";
import { extractArguments, intoHttp, responseBoundary } from "./handler.ts";
import { HttpError, pendingError, renderError } from "./response.ts";
import type { RequestState } from "./state.ts";
import { hasStorageMounts } from "../storage/mounts.ts";

export interface RouteModel<T = unknown> {
  resolveRouteBinding(value: string): Promise<T | null>;
}

type Handler<Params> = (params: Params, request: Request) => Response | Promise<Response>;

type GroupName = "api" | "web" | undefined;

interface Route {
  path: string;
  /** The method this route answers. `HEAD` uses the `GET` route. */
  method: string;
  /**
   * Routes for the other methods of the same path. The path table holds the first route
   * registered for a path; `Router::route` merges method routers for one path the same way.
   */
  alternates?: Map<string, Route>;
  parameterNames: string[];
  api: boolean;
  group: GroupName;
  handler: Handler<Record<string, unknown>>;
  bindings: Map<string, RouteModel>;
  /** Route middleware only. The group is prepended when the chain is compiled. */
  routeMiddleware: Middleware[];
  /** Set when this route's file replaced the group. Otherwise the process-wide group is used. */
  groupMiddleware?: readonly Middleware[];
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
  readonly #paths: string[];
  readonly #prefix: string;
  readonly #api: boolean;
  readonly #group: GroupName;
  readonly #groupMiddleware?: readonly Middleware[];

  constructor(prefix = "", api = false, parent?: Router, group?: GroupName, groupMiddleware?: readonly Middleware[]) {
    this.#table = parent ? parent.#table : new PathTrie<Route>();
    this.#paths = parent ? parent.#paths : [];
    this.#prefix = prefix;
    this.#api = api;
    this.#group = group === undefined ? (api ? "api" : undefined) : group;
    this.#groupMiddleware = groupMiddleware;
  }

  /** Patterns registered on this table. Auth page checks read this at startup, not per request. */
  paths(): readonly string[] {
    return this.#paths;
  }

  get<Params extends object = Record<string, string>>(path: string, handler: Handler<Params>): RouteRegistration<Params> {
    return this.#add("GET", path, handler);
  }

  /** `Router::post`: the method that carries a body, which `request.validate` reads. */
  post<Params extends object = Record<string, string>>(path: string, handler: Handler<Params>): RouteRegistration<Params> {
    return this.#add("POST", path, handler);
  }

  put<Params extends object = Record<string, string>>(path: string, handler: Handler<Params>): RouteRegistration<Params> {
    return this.#add("PUT", path, handler);
  }

  patch<Params extends object = Record<string, string>>(path: string, handler: Handler<Params>): RouteRegistration<Params> {
    return this.#add("PATCH", path, handler);
  }

  delete<Params extends object = Record<string, string>>(path: string, handler: Handler<Params>): RouteRegistration<Params> {
    return this.#add("DELETE", path, handler);
  }

  #add<Params extends object>(method: string, path: string, handler: Handler<Params>): RouteRegistration<Params> {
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
      method,
      parameterNames,
      api: this.#api,
      group: this.#group,
      handler: handler as Handler<Record<string, unknown>>,
      bindings: new Map(),
      routeMiddleware: [],
      groupMiddleware: this.#groupMiddleware,
      bodyLimit: undefined,
      uploadLimit: undefined,
      timeoutMs: undefined,
    };
    // A second method for a path joins the route already there; the same method again reaches
    // `insert`, which throws as it does for any second registration of a path.
    const existing = this.#table.at(fullPath)?.value;
    if (existing?.path === fullPath && existing.method !== method && !existing.alternates?.has(method)) {
      (existing.alternates ??= new Map()).set(method, route);
    } else {
      this.#table.insert(fullPath, route);
    }
    this.#paths.push(fullPath);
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
  async dispatch(state: RequestState): Promise<Response> {
    // The request arrives as the service argument, as axum's router is called with it.
    // Path and method are the kernel's, including a method `SpoofMethods` rewrote.
    const path = state.pathname;
    const method = state.method;
    const request = state.fetch;
    const matched = this.#table.at(path);
    if (matched === undefined) {
      const config = Context.current()?.config();
      if (config && hasStorageMounts(config)) {
        const { serveStorage } = await import("../storage/web.ts");
        const served = await serveStorage(request, state, config);
        if (served) return served;
      }
      return renderError(new HttpError(404), request, false, state.debug);
    }
    const route = routeFor(matched.value, method);
    if (route === undefined) return methodNotAllowed(method, request, state.debug, allowedMethods(matched.value));
    return dispatchMatched(route, matched.params, state);
  }
}

/** The route of a path that answers `method`; `HEAD` selects the `GET` route. */
function routeFor(primary: Route, method: string): Route | undefined {
  const wanted = method === "HEAD" ? "GET" : method;
  if (primary.method === wanted) return primary;
  return primary.alternates?.get(wanted);
}

function allowedMethods(primary: Route): string {
  const methods = [primary.method, ...(primary.alternates?.keys() ?? [])];
  return methods.flatMap((method) => (method === "GET" ? ["GET", "HEAD"] : [method])).join(",");
}

function methodNotAllowed(method: string, request: Request, debug: boolean, allow = "GET,HEAD"): Response {
  // `GET,HEAD` has no space: the golden fixtures captured from the real app use
  // axum's spelling, which joins the methods with a bare comma.
  const response = method === "OPTIONS"
    ? new Response(null)
    : renderError(new HttpError(405), request, false, debug);
  response.headers.set("allow", allow);
  return response;
}

/**
 * `routing/table.rs` `with_current_route`: the route is current from here on.
 * Its parameters decode first — invalid encoding is 404 before the route is
 * recorded — then the route reaches the request's span and its state before
 * the route's middleware, its limits, and its handler run.
 */
function dispatchMatched(route: Route, rawParams: string[], state: RequestState): Promise<Response> {
  const request = state.fetch;
  const params: Array<readonly [string, string]> = [];
  for (const [index, name] of route.parameterNames.entries()) {
    try {
      params.push([name, decodeURIComponent(rawParams[index]!.replace(/%(?![\da-f]{2})/gi, "%25"))]);
    } catch {
      return Promise.resolve(renderError(new HttpError(404), request, false, state.debug));
    }
  }

  state.route = { pattern: route.path, params };
  state.api = route.api;

  // `routing/table.rs:797` records the matched route on the request's span before
  // the route's middleware and handler run, so the route reaches every later log line.
  const span = currentRequestSpan();
  if (span) {
    span.record("route", route.path);
    span.record("http.route", route.path);
  }

  // `table.rs:805`: `(&route.head, Context::current())` evaluates `Context::current()` on every
  // matched request, after the span records and before the route's limits. These routes have no
  // head metadata, so `head::change` does not run; the clone and the task-local reads still do.
  void Context.current();

  if (contentLengthOverLimit(request.headers, route.bodyLimit, route.uploadLimit)) {
    // Negotiated like Rust's `check_length` error, not forced to JSON by the API handler.
    return Promise.resolve(renderError(new HttpError(413, "The POST data is too large."), request, false, state.debug));
  }

  const run = route.compiled ?? ((current: RequestState) => invoke(route, current));
  return run(state);
}

function groupEntries(group: GroupName): readonly Middleware[] {
  if (group === "web") return webMiddleware.entries;
  if (group === "api") return apiMiddleware.entries;
  return [];
}

/** Group middleware wraps route middleware, which wraps the handler. Compiled once per route. */
function compileRoute(route: Route): void {
  const group = route.groupMiddleware ?? groupEntries(route.group);
  const chain = [...group, ...route.routeMiddleware];
  const tail: Next = (state) => invoke(route, state);
  const run = chain.length === 0 ? tail : compileMiddleware(chain, tail, route.api);
  if (route.group !== "web") {
    route.compiled = run;
    return;
  }
  const bodyLimit = route.bodyLimit;
  const uploadLimit = route.uploadLimit;
  route.compiled = (state) => {
    const bag = webBag(state);
    bag.bodyLimit = bodyLimit;
    bag.uploadLimit = uploadLimit;
    return run(state);
  };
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
