import { STATUS_CODES } from "node:http";

const reasons: Record<number, string> = {
  413: "Content Too Large",
  419: "Page Expired",
  422: "Unprocessable Content",
  500: "Server Error",
};

function reason(status: number): string {
  return reasons[status] ?? STATUS_CODES[status] ?? "Error";
}

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message = reason(status)) {
    super(message);
    this.status = status;
  }
}

export function json(value: unknown, status = 200): Response {
  return textResponse(JSON.stringify(value), "application/json", status);
}

function textResponse(body: string, contentType: string, status: number): Response {
  const bytes = new TextEncoder().encode(body);
  return new Response(bytes, {
    status,
    headers: {
      "content-type": contentType,
      "content-length": String(bytes.length),
    },
  });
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

  const title = `${status} ${reason(status)}`;
  const body = `<!DOCTYPE html><html lang="en"><meta charset="utf-8"><title>${title}</title><body><strong>${status}</strong> ${reason(status)}</body></html>`;
  return textResponse(body, "text/html; charset=utf-8", status);
}
