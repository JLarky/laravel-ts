import { currentRequestId } from "../foundation/telemetry.ts";
import { requestContext } from "./context.ts";
import { HttpError, renderError } from "./response.ts";
import { requestIdOf } from "./request-id.ts";

export interface HttpOptions {
  env?: string;
  debug?: boolean;
  url?: string;
}

const forwardedHeaders = [
  "forwarded", "x-forwarded-for", "x-forwarded-host",
  "x-forwarded-port", "x-forwarded-prefix", "x-forwarded-proto",
];
const corsVary = "access-control-request-method, access-control-request-headers";

export function httpHandler(
  dispatch: (request: Request) => Promise<Response>,
  { env = "production", debug = false, url = "http://localhost" }: HttpOptions,
): (request: Request) => Promise<Response> {
  const appHost = new URL(url).hostname.toLowerCase();
  return async (incoming) => {
    const url = new URL(incoming.url);
    const request = normalize(incoming, url);
    const headers = request.headers;
    // The kernel computed the request's ID, as Rust's kernel inserts `RequestId` into the
    // request's extensions; the middleware falls back when no kernel is installed.
    const id = currentRequestId() ?? requestIdOf(headers);
    const host = url.hostname.toLowerCase();
    const trusted = env === "local" || env === "testing" || host === appHost || host.endsWith(`.${appHost}`);
    const cors = trusted && /^\/+api\//.test(url.pathname);
    const requestedMethod = headers.get("access-control-request-method");
    const preflight = cors && request.method === "OPTIONS" && requestedMethod !== null;

    const response = await requestContext.run(request, async () => {
      if (!trusted) {
        return renderError(new HttpError(400, "Bad request."), request, false, debug);
      }
      if (preflight) return new Response(null);
      try {
        return await dispatch(request);
      } catch (error) {
        return renderError(error, request, false, debug);
      }
    });

    const outgoing = new Headers(response.headers);
    if (cors) {
      outgoing.append("vary", corsVary);
      outgoing.set("access-control-allow-origin", "*");
    }
    if (preflight) {
      outgoing.set("access-control-allow-methods", requestedMethod);
      const requestedHeaders = headers.get("access-control-request-headers");
      if (requestedHeaders !== null) outgoing.set("access-control-allow-headers", requestedHeaders);
    }
    if (!outgoing.has("x-frame-options")) outgoing.set("x-frame-options", "SAMEORIGIN");
    if (!outgoing.has("x-content-type-options")) outgoing.set("x-content-type-options", "nosniff");
    if (!outgoing.has("x-request-id")) outgoing.set("x-request-id", id);

    if (!response.body && !outgoing.has("content-length") && response.status !== 204 && response.status !== 304) {
      outgoing.set("content-length", "0");
    }
    if (request.method === "HEAD") void response.body?.cancel().catch(() => {});
    return new Response(request.method === "HEAD" ? null : response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: outgoing,
    });
  };
}

function normalize(request: Request, url: URL): Request {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (path === url.pathname && !forwardedHeaders.some((name) => request.headers.has(name))) {
    return request;
  }

  url.pathname = path;
  const headers = new Headers(request.headers);
  for (const name of forwardedHeaders) headers.delete(name);
  const init = {
    method: request.method,
    body: request.body,
    signal: request.signal,
    headers,
    duplex: "half",
  };
  return new Request(url, init);
}
