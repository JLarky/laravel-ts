import { errorPage, htmlEscape, reasonPhrase } from "./error-page.ts";

export { htmlEscape };

function reason(status: number): string {
  return reasonPhrase(status);
}

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message = reason(status)) {
    super(message);
    this.status = status;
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

export function json(value: unknown, status = 200): Response {
  return textResponse(JSON.stringify(value), "application/json", status);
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

export function renderError(error: unknown, request: Request, api: boolean, debug: boolean): Response {
  const status = error instanceof HttpError ? error.status : 500;
  const message = error instanceof HttpError || (debug && error instanceof Error)
    ? error.message
    : "Server Error";
  const preferred = api ? undefined : preferredType(request);
  const ajax = request.headers.get("x-requested-with") === "XMLHttpRequest"
    && !request.headers.has("x-inertia");
  if (api || preferred?.includes("/json") || preferred?.includes("+json")
    || (ajax && (!preferred || preferred === "*/*" || preferred === "*"))) {
    return json({ message }, status);
  }

  const body = errorPage(status, message);
  return textResponse(body, "text/html; charset=utf-8", status);
}
