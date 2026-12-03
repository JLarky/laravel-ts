/**
 * Per-request state, the TypeScript stand-in for Rust's `http::Request`.
 *
 * Rust moves one `Request` through the middleware chain. Fetch `Request` objects are immutable, so
 * method spoofing, input transforms, and the matched route live here beside the `Request` that
 * handlers and {@link currentRequest} see. The kernel builds one of these per request; the
 * middleware stack built at boot only calls `handle` on it.
 */

/** JSON-shaped input. Transforms from `TrimStrings` and `ConvertEmptyStringsToNull` mutate this. */
export type JsonValue = null | string | number | boolean | JsonValue[] | { [key: string]: JsonValue };

export type JsonMap = { [key: string]: JsonValue };

export type InputTransform = (input: JsonMap) => void;

/**
 * The route `routing/table.rs` `WithCurrentRoute` records before route middleware runs.
 * `pattern` is the URI pattern (`CurrentRoute::uri`), which the kernel request span records as
 * `http.route` — for example `/api/v1/chirps/{chirp}`.
 */
export interface MatchedRoute {
  /** URI pattern. This is the `http.route` value. */
  readonly pattern: string;
  /** Decoded path parameters in URI order. Domain parameters are outside this slice. */
  readonly params: ReadonlyArray<readonly [string, string]>;
}

/**
 * Shared empty body input. Rust keeps `NO_INPUT` behind an `Arc` until `transform_input`'s
 * `Arc::make_mut` clones it. The first transform replaces this sentinel with a fresh map.
 */
export const NO_INPUT: JsonMap = Object.freeze(Object.create(null));

export interface RequestState {
  /** Fetch request handed to handlers. Its URL is the normalized path; forwarded headers are already stripped. */
  fetch: Request;
  /** Method routing sees. `SpoofMethods` may change a `POST` into `PUT`, `PATCH`, or `DELETE`. */
  method: string;
  /** Path routing matches, after trailing-slash trimming. */
  pathname: string;
  /**
   * `request.rs::origin`, derived once by the kernel from the single URL parse
   * (`kernel.rs:101`), as Rust's `Request::origin` reads the already-parsed `Uri`.
   * `TrustHosts` and the paginator read it instead of re-deriving the origin.
   */
  origin: string;
  /** The raw query string without the leading `?`, from the same parse. */
  query: string;
  /** `RequestId` chosen by the kernel before middleware runs. */
  requestId: string;
  /** Body input. `NO_INPUT` until a transform or a body read clones it. */
  input: JsonMap;
  /** Transforms registered so far, in middleware order. Absent until the first `transformInput`. */
  transforms?: InputTransform[];
  /**
   * Matched route. Set by the router before route middleware, including when a matched route then
   * rejects the body with 413. Unset for 404 and 405, which are decided before `WithCurrentRoute`.
   * Read it with {@link currentRoute}. `route.pattern` is `http.route`.
   */
  route?: MatchedRoute;
  env: string;
  appUrl: string;
  debug: boolean;
  /**
   * `Context::memos`, the map `once_for` uses while binding a route model
   * (`context/once.rs`). Absent until the first lookup.
   *
   * R5-context seam: this map belongs on the request `Context`. The request state is
   * the context this slice has; a `Context` that owns `memos()` should take it over.
   */
  memos?: Map<object, Map<string, Promise<unknown>>>;
}

/** `Request::transform_input`: apply `transform` to input already loaded, and to body input read later. */
export function transformInput(state: RequestState, transform: InputTransform): void {
  if (state.input === NO_INPUT) state.input = Object.create(null);
  transform(state.input);
  (state.transforms ??= []).push(transform);
}

export function rebuildRequest(request: Request, url: URL, headers: Headers, method = request.method): Request {
  const init: RequestInit & { duplex?: "half" } = {
    method,
    headers,
    signal: request.signal,
    duplex: "half",
  };
  if (request.body) init.body = request.body;
  return new Request(url, init);
}
