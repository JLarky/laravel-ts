import { currentRequestSpan } from "../foundation/telemetry.ts";
import { HttpError, renderError } from "./response.ts";

export interface RouteModel<T = unknown> {
  resolveRouteBinding(value: string): Promise<T | null>;
}

type Handler<Params> = (params: Params, request: Request) => Response | Promise<Response>;

interface Route {
  path: string;
  pattern: RegExp;
  parameterNames: string[];
  specificity: number[];
  api: boolean;
  handler: Handler<Record<string, unknown>>;
  bindings: Map<string, RouteModel>;
}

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
}

export class Router {
  readonly #routes: Route[];
  readonly #prefix: string;
  readonly #api: boolean;

  constructor(prefix = "", api = false, parent?: Router) {
    this.#routes = parent ? parent.#routes : [];
    this.#prefix = prefix;
    this.#api = api;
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
      handler: handler as Handler<Record<string, unknown>>,
      bindings: new Map(),
    };
    this.#routes.push(route);
    this.#routes.sort((left, right) => {
      for (let index = 0; index < Math.min(left.specificity.length, right.specificity.length); index++) {
        const difference = right.specificity[index] - left.specificity[index];
        if (difference) return difference;
      }
      return 0;
    });
    return new RouteRegistration<Params>(route);
  }

  async dispatch(request: Request, debug = false): Promise<Response> {
    const path = new URL(request.url).pathname;
    for (const route of this.#routes) {
      const match = route.pattern.exec(path);
      if (!match) continue;

      // `routing/table.rs` records the matched route on the request's span before the
      // route's middleware and handler run, so the route reaches every later log line.
      const span = currentRequestSpan();
      if (span) {
        span.record("route", route.path);
        span.record("http.route", route.path);
      }

      if (request.method !== "GET" && request.method !== "HEAD") {
        const response = request.method === "OPTIONS"
          ? new Response(null)
          : renderError(new HttpError(405), request, false, debug);
        response.headers.set("allow", "GET,HEAD");
        return response;
      }

      const params: Record<string, unknown> = Object.create(null);
      for (const [index, name] of route.parameterNames.entries()) {
        try {
          params[name] = decodeURIComponent(match[index + 1].replace(/%(?![\da-f]{2})/gi, "%25"));
        } catch {
          return renderError(new HttpError(404), request, false, debug);
        }
      }
      const multipart = request.headers.get("content-type")?.toLowerCase().startsWith("multipart/form-data");
      const maxBody = (multipart ? 16 : 2) * 1024 ** 2;
      const length = request.headers.get("content-length");
      if (length && /^\d+$/.test(length) && Number(length) > maxBody) {
        return renderError(new HttpError(413, "The POST data is too large."), request, false, debug);
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new HttpError(503, debug
            ? "the request took longer than 30s to handle"
            : "Server Error")), 30_000);
        });
        return await Promise.race([invoke(route, params, request), timeout]);
      } catch (error) {
        return renderError(error, request, route.api, debug);
      } finally {
        clearTimeout(timer);
      }
    }
    return renderError(new HttpError(404), request, false, debug);
  }
}

async function invoke(route: Route, params: Record<string, unknown>, request: Request): Promise<Response> {
  for (const [name, model] of route.bindings) {
    const bound = await model.resolveRouteBinding(params[name] as string);
    if (bound === null) throw new HttpError(404);
    params[name] = bound;
  }
  return route.handler(params, request);
}
