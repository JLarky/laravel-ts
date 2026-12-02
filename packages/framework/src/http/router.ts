import { requestContext } from "./context.ts";
import { apiMiddleware, webMiddleware } from "./middleware/groups.ts";
import { contentLengthOverLimit, LimitBody, LimitUploads, Timeout, DEFAULT_TIMEOUT_MS } from "./middleware/limits.ts";
import { compileMiddleware, type Middleware, type Next } from "./pipeline.ts";
import { HttpError, renderError } from "./response.ts";
import type { RequestState } from "./state.ts";

export interface RouteModel<T = unknown> {
  resolveRouteBinding(value: string): Promise<T | null>;
}

type Handler<Params> = (params: Params, request: Request) => Response | Promise<Response>;

type GroupName = "api" | "web" | undefined;

interface Route {
  path: string;
  pattern: RegExp;
  parameterNames: string[];
  specificity: number[];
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
  readonly #routes: Route[];
  readonly #prefix: string;
  readonly #api: boolean;
  readonly #group: GroupName;

  constructor(prefix = "", api = false, parent?: Router, group?: GroupName) {
    this.#routes = parent ? parent.#routes : [];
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
    const specificity: number[] = [];
    const segments = fullPath.split("/").map((segment) => {
      const parameter = /^\{([a-zA-Z_][a-zA-Z0-9_]*)\}$/.exec(segment);
      specificity.push(parameter ? 0 : 1);
      if (!parameter) return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (parameterNames.includes(parameter[1])) {
        throw new Error(`Duplicate route parameter {${parameter[1]}} in ${fullPath}`);
      }
      parameterNames.push(parameter[1]);
      return "([^/]+)";
    });
    const pattern = new RegExp(`^${segments.join("/")}$`);
    if (this.#routes.some((route) => route.pattern.source === pattern.source)) {
      throw new Error(`Duplicate GET route ${fullPath}`);
    }

    const route: Route = {
      path: fullPath,
      pattern,
      parameterNames,
      specificity,
      api: this.#api,
      group: this.#group,
      handler: handler as Handler<Record<string, unknown>>,
      bindings: new Map(),
      routeMiddleware: [],
      bodyLimit: undefined,
      uploadLimit: undefined,
      timeoutMs: undefined,
    };
    this.#routes.push(route);
    this.#routes.sort((left, right) => {
      for (let index = 0; index < Math.min(left.specificity.length, right.specificity.length); index++) {
        const difference = right.specificity[index] - left.specificity[index];
        if (difference) return difference;
      }
      return 0;
    });
    compileRoute(route);
    return new RouteRegistration<Params>(route);
  }

  /**
   * `routing/dispatch.rs`, then `WithCurrentRoute` in `table.rs`.
   * The first matching pattern wins (routes are ordered static-segment first, as matchit is).
   * `HEAD` uses the `GET` handler. A path match with the wrong method is 405 and does not record
   * a current route. A matched route records `http.route` before the body limit, route middleware,
   * and the handler.
   */
  async dispatch(request: Request, debug = false): Promise<Response> {
    const state = requestContext.getStore();
    const path = state?.pathname ?? new URL(request.url).pathname;
    const method = state?.method ?? request.method;
    for (const route of this.#routes) {
      const match = route.pattern.exec(path);
      if (!match) continue;
      if (!allows(method)) return methodNotAllowed(method, request, debug);
      return dispatchMatched(route, match, request, debug);
    }
    return renderError(new HttpError(404), request, false, debug);
  }
}

function allows(method: string): boolean {
  return method === "GET" || method === "HEAD";
}

function methodNotAllowed(method: string, request: Request, debug: boolean): Response {
  // `GET,HEAD` has no space. Rust joins with `", "`; the golden fixtures use the unspaced form.
  const response = method === "OPTIONS"
    ? new Response(null)
    : renderError(new HttpError(405), request, false, debug);
  response.headers.set("allow", "GET,HEAD");
  return response;
}

function dispatchMatched(route: Route, match: RegExpExecArray, request: Request, debug: boolean): Promise<Response> {
  const params: Array<readonly [string, string]> = [];
  for (const [index, name] of route.parameterNames.entries()) {
    try {
      params.push([name, decodeURIComponent(match[index + 1].replace(/%(?![\da-f]{2})/gi, "%25"))]);
    } catch {
      return Promise.resolve(renderError(new HttpError(404), request, false, debug));
    }
  }

  const state = requestContext.getStore();
  if (state) state.route = { pattern: route.path, params };

  if (contentLengthOverLimit(request.headers, route.bodyLimit, route.uploadLimit)) {
    // Negotiated like Rust's `check_length` error, not forced to JSON by the API handler.
    return Promise.resolve(renderError(new HttpError(413, "The POST data is too large."), request, false, debug));
  }

  const run = route.compiled ?? ((current: RequestState) => invoke(route, current));
  if (state) return run(state);
  return run(detachedState(request, debug));
}

function detachedState(request: Request, debug: boolean): RequestState {
  return {
    fetch: request,
    method: request.method,
    pathname: new URL(request.url).pathname,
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
  const timeoutMs = stateTimeout(route);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = runHandler(route, state);
    if (timeoutMs === null) return await work;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new HttpError(503, state.debug
        ? `the request took longer than ${timeoutMs / 1000}s to handle`
        : "Server Error")), timeoutMs);
    });
    return await Promise.race([work, timeout]);
  } catch (error) {
    return renderError(error, state.fetch, route.api, state.debug);
  } finally {
    clearTimeout(timer);
  }
}

function stateTimeout(route: Route): number | null {
  return route.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : route.timeoutMs;
}

async function runHandler(route: Route, state: RequestState): Promise<Response> {
  const params: Record<string, unknown> = Object.create(null);
  for (const [name, value] of state.route?.params ?? []) params[name] = value;
  for (const [name, model] of route.bindings) {
    const bound = await model.resolveRouteBinding(params[name] as string);
    if (bound === null) throw new HttpError(404);
    params[name] = bound;
  }
  return route.handler(params, state.fetch);
}
