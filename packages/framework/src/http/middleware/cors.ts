import type { Middleware, Next } from "../pipeline.ts";
import type { RequestState } from "../state.ts";

/**
 * Default CORS paths from `config/cors.rs`: `api/*`, independent of the routing prefix.
 * `*` is the wildcard in `str::resembles` (byte-wise; these paths are ASCII).
 */
const PATHS = ["api/*"];

const VARY = "access-control-request-method, access-control-request-headers";

/** `str::text::resembles`. A `*` consumes any byte run, including an empty one. */
export function resembles(value: string, pattern: string): boolean {
  let patternIndex = 0;
  let valueIndex = 0;
  let starPattern = -1;
  let starValue = -1;
  while (valueIndex < value.length) {
    if (patternIndex < pattern.length && pattern.charCodeAt(patternIndex) === 42) {
      starPattern = patternIndex;
      starValue = valueIndex;
      patternIndex += 1;
    } else if (patternIndex < pattern.length && pattern.charCodeAt(patternIndex) === value.charCodeAt(valueIndex)) {
      patternIndex += 1;
      valueIndex += 1;
    } else if (starPattern !== -1) {
      patternIndex = starPattern + 1;
      starValue += 1;
      valueIndex = starValue;
    } else {
      return false;
    }
  }
  for (let index = patternIndex; index < pattern.length; index++) {
    if (pattern.charCodeAt(index) !== 42) return false;
  }
  return true;
}

function trimSlashes(path: string): string {
  let start = 0;
  let end = path.length;
  while (start < end && path.charCodeAt(start) === 47) start += 1;
  while (end > start && path.charCodeAt(end - 1) === 47) end -= 1;
  return start === 0 && end === path.length ? path : path.slice(start, end);
}

function pathAllowed(pathname: string): boolean {
  const path = trimSlashes(pathname);
  for (const pattern of PATHS) {
    if (resembles(path, trimSlashes(pattern))) return true;
  }
  return false;
}

/**
 * `HandleCors`. Paths outside `api/*` are passed on untouched. A matching path gets
 * `Access-Control-Allow-Origin: *` and `Vary` for the two access-control request headers
 * (tower-http mirrors methods and headers; the wildcard origin is constant, so `Origin` is not
 * varied). An `OPTIONS` request that carries `Access-Control-Request-Method` is a preflight: empty
 * 200, and the requested method and headers are echoed. Any other `OPTIONS` reaches routing.
 */
export class HandleCors implements Middleware {
  readonly name = "HandleCors";

  async handle(request: RequestState, next: Next): Promise<Response> {
    if (!pathAllowed(request.pathname)) return next(request);

    const requestedMethod = request.fetch.headers.get("access-control-request-method");
    if (request.method === "OPTIONS" && requestedMethod !== null) {
      const headers = new Headers();
      headers.append("vary", VARY);
      headers.set("access-control-allow-origin", "*");
      headers.set("access-control-allow-methods", requestedMethod);
      const requestedHeaders = request.fetch.headers.get("access-control-request-headers");
      if (requestedHeaders !== null) headers.set("access-control-allow-headers", requestedHeaders);
      return new Response(null, { status: 200, headers });
    }

    const response = await next(request);
    response.headers.append("vary", VARY);
    response.headers.set("access-control-allow-origin", "*");
    return response;
  }
}
