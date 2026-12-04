import { errorPage, htmlEscape, reasonPhrase } from "./error-page.ts";
import { AppError } from "../storage/app-error.ts";

export { htmlEscape };

function reason(status: number): string {
  return reasonPhrase(status);
}

export class HttpError extends Error {
  readonly status: number;
  readonly headers = new Headers();

  constructor(status: number, message = reason(status)) {
    super(message);
    this.status = status;
  }

  withHeader(name: string, value: string): this {
    this.headers.set(name, value);
    return this;
  }
}

/**
 * Marks a response whose body is one complete in-memory buffer. The kernel wraps every response
 * body, as `kernel.rs:183` does; a body the runtime already owns whole ends as soon as it is
 * handed over, so the kernel records the request line's status on the spot instead of adapting
 * the stream (`InContext` has nothing left to poll: Rust's `Full` body only ever yields the
 * buffer it already holds). Set by {@link textResponse}; read with the `in` operator.
 */
export const COMPLETE_BODY = Symbol("laravel.completeBody");

/**
 * `Error::into_response` (`errors/report.rs:169`): a status and an empty body, with the
 * error stashed for the response boundary to render. The boundary removes it.
 */
export const PENDING_ERROR = Symbol("laravel.pendingError");

/**
 * `errors/boundary.rs` hands an error to the renderers registered for it before the generic
 * rendering. An error that carries this method renders itself: it returns the response, or
 * `undefined` to fall through to the usual negotiated error page. `InvalidInput` is one
 * (`validation/invalid_input.rs:render`), which is how a validation failure becomes a `422`.
 */
export const RENDER_ERROR = Symbol("laravel.renderError");

export interface RendersItself {
  [RENDER_ERROR](request: Request, api: boolean, status: number): Response | undefined;
}

/** `file.rs` `PendingFile`. The boundary removes it; this slice never sets it. */
export const PENDING_FILE = Symbol("laravel.pendingFile");

/** `storage/web.rs` `PendingStorage`. The boundary removes it; this slice never sets it. */
export const PENDING_STORAGE = Symbol("laravel.pendingStorage");

/**
 * Only the framework's own error types choose a status (`errors/mod.rs`); anything else, such as an
 * HTTP-client response error or a driver error that happens to carry `status`, is a 500.
 */
function errorStatus(error: unknown): number {
  if (error instanceof HttpError) return error.status;
  if (error instanceof AppError && Number.isInteger(error.status) && error.status >= 400 && error.status <= 599) {
    return error.status;
  }
  return 500;
}

export function pendingError(error: unknown): Response {
  const status = errorStatus(error);
  const response = new Response(null, { status });
  Object.defineProperty(response, PENDING_ERROR, { value: error });
  return response;
}

export function json(value: unknown, status = 200): Response {
  // `Json::into_response` (`http/json.rs:58`) is `serde_json::to_vec` on the typed
  // value — the paginator's `Page` struct (`pagination/mod.rs:552`) and the model's
  // derived `Serialize` — not a `serde_json::Value`. `JSON.stringify` is that write:
  // it calls `toJSON` (`Serialize`) and emits the same compact bytes.
  let body: string;
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new TypeError("the value could not be serialized");
    body = encoded;
  } catch (error) {
    // `json.rs:64`: a value that cannot be serialized becomes a 500 the boundary renders.
    return pendingError(error);
  }
  // `Vec<u8>::into_response` sets `application/octet-stream`, then the
  // `([(CONTENT_TYPE, application/json)], body)` tuple (`json.rs:60`,
  // `into_response.rs:263`) replaces that type. `content-length` is not set here;
  // hyper frames a `Full` body from its length, and `textResponse` does that so the
  // bytes match.
  const response = textResponse(body, "application/octet-stream", status);
  response.headers.set("content-type", "application/json");
  return response;
}

function textResponse(body: string, contentType: string, status: number): Response {
  const bytes = new TextEncoder().encode(body);
  const response = new Response(bytes, {
    status,
    headers: {
      "content-type": contentType,
      "content-length": String(bytes.length),
    },
  });
  Object.defineProperty(response, COMPLETE_BODY, { value: true });
  return response;
}

function preferredType(request: Request): string | undefined {
  const types = request.headers.get("accept")?.split(",") ?? [];
  let preferred: string | undefined;
  let highestQuality = 0;
  for (const type of types) {
    const [kind, ...parameters] = type.toLowerCase().split(";");
    const quality = parameters
      .map((parameter) => parameter.trim().split("="))
      .filter(([name, value]) => name === "q" && value?.trim())
      .map(([, value]) => Number(value))
      .find((value) => !Number.isNaN(value)) ?? 1;
    if (kind.trim() && quality > highestQuality) {
      preferred = kind.trim();
      highestQuality = quality;
    }
  }
  return preferred;
}

/**
 * `Request::expects_json` (`routing/request.rs:13`): the route is in the `api` group, the client
 * prefers JSON, or it made an `XMLHttpRequest` that prefers no type in particular.
 */
export function expectsJson(request: Request, api: boolean): boolean {
  const preferred = api ? undefined : preferredType(request);
  const ajax = request.headers.get("x-requested-with") === "XMLHttpRequest"
    && !request.headers.has("x-inertia");
  return api || !!(preferred?.includes("/json") || preferred?.includes("+json"))
    || (ajax && (!preferred || preferred === "*/*" || preferred === "*"));
}

export function renderError(error: unknown, request: Request, api: boolean, debug: boolean): Response {
  const status = errorStatus(error);
  const message = error instanceof HttpError || (debug && error instanceof Error)
    ? error.message
    : "Server Error";
  if (typeof error === "object" && error !== null && RENDER_ERROR in error) {
    const rendered = (error as RendersItself)[RENDER_ERROR](request, api, status);
    if (rendered !== undefined) return rendered;
  }
  const response = expectsJson(request, api)
    ? json({ message }, status)
    : textResponse(errorPage(status, message), "text/html; charset=utf-8", status);
  if (error instanceof HttpError) {
    error.headers.forEach((value, name) => response.headers.set(name, value));
  }
  return response;
}
