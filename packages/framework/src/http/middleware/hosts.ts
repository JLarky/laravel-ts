import { HttpError } from "../response.ts";
import type { Middleware, Next } from "../pipeline.ts";
import type { RequestState } from "../state.ts";

/**
 * Host of a URL or origin, without scheme or port. `https://example.com:8443/path` is `example.com`,
 * and `http://[::1]:8000` is `[::1]` (`hosts.rs` `host_of`).
 */
export function hostOf(url: string): string {
  const scheme = url.indexOf("://");
  let authority = scheme === -1 ? url : url.slice(scheme + 3);
  const cut = authority.search(/[/?#]/);
  if (cut !== -1) authority = authority.slice(0, cut);
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    return end === -1 ? authority : authority.slice(0, end + 1);
  }
  const colon = authority.indexOf(":");
  return colon === -1 ? authority : authority.slice(0, colon);
}

function isSubdomain(host: string, parent: string): boolean {
  return host.length > parent.length + 1 && host.endsWith(`.${parent}`);
}

/**
 * `TrustHosts`. Outside `local` and `testing`, the host of the request origin must be the `APP_URL`
 * host or one of its subdomains. The check runs on every request; the host is still derived when
 * the environment skips the rejection, as Rust does — from the origin the kernel computed once,
 * as Rust's `Request::origin` reads the request's already-parsed `Uri`. Rejection is 400 `"Bad request."`.
 */
export class TrustHosts implements Middleware {
  readonly name = "TrustHosts";

  async handle(request: RequestState, next: Next): Promise<Response> {
    const checks = request.env !== "local" && request.env !== "testing";
    const host = hostOf(request.origin).toLowerCase();
    const appHost = hostOf(request.appUrl).toLowerCase();
    if (checks && host !== appHost && !isSubdomain(host, appHost)) {
      throw new HttpError(400, "Bad request.");
    }
    return next(request);
  }
}
