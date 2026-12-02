import { AsyncLocalStorage } from "node:async_hooks";

/**
 * What the db layer needs to know about the request being handled, to build paginator URLs the way
 * Laravel Rust does (`request.origin()` joined with `request.path()`, and the `page` query parameter).
 *
 * The HTTP layer provides it by calling {@link setRequestContextResolver} once at boot with a function
 * that returns the context of the request being handled (e.g. read from its AsyncLocalStorage), or
 * `undefined` outside a request.
 */
export interface RequestContext {
  /** `scheme://host[:port]`, honouring X-Forwarded-Proto/-Host as Laravel Rust's `Request::origin()` does. */
  origin: string;
  /** The request path without the query string, e.g. `/api/v1/chirps`. */
  path: string;
  /** The raw query string without the leading `?`, e.g. `page=2` (may be empty). */
  query: string;
}

export type RequestContextResolver = () => RequestContext | undefined;

const fallback = new AsyncLocalStorage<RequestContext>();
let resolver: RequestContextResolver = () => fallback.getStore();

/** Called by the HTTP layer. Pass nothing to restore the default (db-owned AsyncLocalStorage). */
export function setRequestContextResolver(next?: RequestContextResolver): void {
  resolver = next ?? (() => fallback.getStore());
}

/** The current request, if any: the HTTP layer's resolver first, then one given to {@link runWithRequestContext}. */
export function currentRequest(): RequestContext | undefined {
  return resolver() ?? fallback.getStore();
}

/** Run `fn` with `context` as the current request (tests, or HTTP layers without their own storage). */
export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return fallback.run(context, fn);
}
