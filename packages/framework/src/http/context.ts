import { AsyncLocalStorage } from "node:async_hooks";

export const requestContext = new AsyncLocalStorage<Request>();

/** The active request during routing, model binding, and handler execution. */
export function currentRequest(): Request | undefined {
  return requestContext.getStore();
}

/** `request.rs::is_valid_host`: a host of `[A-Za-z0-9._-]` with an optional `:port` (or bracketed IPv6). */
function isValidHost(value: string): boolean {
  if (value.startsWith("[")) {
    const close = value.indexOf("]");
    if (close === -1) return false;
    const address = value.slice(1, close);
    if (!address.includes(":") || !/^[0-9a-fA-F:.]+$/.test(address)) return false;
    const port = value.slice(close + 1);
    return port === "" || /^:[0-9]{1,5}$/.test(port);
  }
  const colon = value.lastIndexOf(":");
  const host = colon === -1 ? value : value.slice(0, colon);
  const port = colon === -1 ? "" : value.slice(colon);
  return host !== "" && /^[A-Za-z0-9._-]+$/.test(host)
    && (port === "" || /^:[0-9]{1,5}$/.test(port));
}

/**
 * `request.rs::origin`: the scheme and host the request was made to, with any port, such as
 * `https://example.com`. Behind a trusted proxy they come from the proxy's forwarded headers;
 * with the default untrusted configuration those headers were already stripped, and the `Host`
 * header decides. The first comma-separated forwarded value wins, and an invalid host falls
 * through to the next candidate, ending at `localhost`.
 */
export function requestOrigin(request: Request): string {
  const url = new URL(request.url);
  const forwarded = (name: string): string | undefined => {
    const value = request.headers.get(name);
    if (value === null) return;
    const first = value.split(",")[0]?.trim();
    return first === "" ? undefined : first;
  };

  const forwardedScheme = forwarded("x-forwarded-proto");
  let scheme = "http";
  if (forwardedScheme && /^https?$/i.test(forwardedScheme)) scheme = forwardedScheme.toLowerCase();
  else if (url.protocol === "https:") scheme = "https";

  const forwardedHost = forwarded("x-forwarded-host");
  const host = [forwardedHost, request.headers.get("host"), `${url.hostname}${url.port ? `:${url.port}` : ""}`]
    .find((candidate): candidate is string => candidate !== null && candidate !== undefined
      && isValidHost(candidate))
    ?? "localhost";
  return `${scheme}://${host}`;
}
