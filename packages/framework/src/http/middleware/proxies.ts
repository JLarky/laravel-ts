import { rebuildRequest } from "../state.ts";

/**
 * Headers the kernel strips when the peer is not a trusted proxy (`proxies.rs` `FORWARDED_HEADERS`).
 * The default is `TrustProxies::Unset`: nothing is trusted, so the headers are removed before any
 * middleware runs. The Fetch request has no TCP peer address, so the configurable networks and the
 * Laravel Cloud "trust everyone" mode are outside this slice — the same direct-serving behavior
 * the benchmark uses.
 */
export const FORWARDED_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-forwarded-prefix",
  "x-forwarded-proto",
] as const;

export class TrustProxies {
  readonly name = "TrustProxies";

  /** Remove the forwarded headers. Returns the same request when none of them are present.
   * The kernel passes its single parsed URL, as Rust mutates the request in place. */
  apply(request: Request, url: URL = new URL(request.url)): Request {
    if (!FORWARDED_HEADERS.some((name) => request.headers.has(name))) return request;
    const headers = new Headers(request.headers);
    for (const name of FORWARDED_HEADERS) headers.delete(name);
    return rebuildRequest(request, url, headers);
  }
}
