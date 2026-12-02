// Ports `laravel-rust-0.1.4/src/foundation/kernel.rs`: the request span, the
// request's context scope, the request line written when the response's body
// ends, and the route and status fields recorded on the span. The kernel wraps
// the whole request — here around the existing `httpHandler`, there around the
// router — so everything a request does runs inside it.
//
// Skipped, with the reason recorded in `HTTP_PARITY.md`: the health-check and
// reload-stream spans (`Span::none()`), the shutdown cut-off, and `RecordRoot`,
// which only the testing layer and Laravel Cloud use.

import { STATUS_CODES } from "node:http";
import { requestOrigin } from "../http/context.ts";
import { requestIdOf } from "../http/request-id.ts";
import {
  createSpan,
  DisplayValue,
  durationMs,
  emitEvent,
  endNow,
  fail,
  httpMethod,
  requestScope,
  type RequestScope,
  Summary,
  type Span,
  REQUEST_TARGET,
} from "./telemetry.ts";

/** `kernel.rs::CLIENT_CLOSED_REQUEST`: `499`, nginx's status for a client that left first. */
const CLIENT_CLOSED_REQUEST = 499;

export interface KernelOptions {
  /** `config.app.env`: outside local development the request line stays at debug level. */
  env: string;
  debug: boolean;
}

/** The kernel's layer around the handler, as `kernel.rs::wrap`'s `Handle` is the outermost layer. */
export function kernelHandler(
  handle: (request: Request) => Promise<Response>,
  { env }: KernelOptions,
): (request: Request) => Promise<Response> {
  return (incoming) => {
    const url = new URL(incoming.url);
    const method = incoming.method;
    const path = url.pathname;
    const id = requestIdOf(incoming.headers);
    const origin = requestOrigin(incoming, url);

    const span = requestSpan(id, method, path, origin);
    const scope: RequestScope = {
      span,
      requestId: id,
      cloudRequestId: incoming.headers.get("cloud-request-id") ?? undefined,
      logged: new Map(),
    };

    // Outside local development, the platform's access logs already record each request,
    // so the line is written at debug level there (`kernel.rs`, `RequestLine.quiet`).
    const line: RequestLine = {
      span,
      method,
      path,
      started: performance.now(),
      quiet: env !== "local",
      status: CLIENT_CLOSED_REQUEST,
    };

    // The request's span, context, and log line, around everything else.
    return requestScope.run(scope, async () => {
      const response = await handle(incoming);
      const status = response.status;
      span.record("http.response.status_code", status);
      if (status >= 500) {
        // A response that fails the request's span, described by its reason phrase. Rust reads
        // the error the boundary handled, which this port's boundary doesn't expose.
        fail(span, Summary.serverStatus(status, STATUS_CODES[status] ?? "Unknown Status"));
      }
      // The server drops the body of a response that can't have one unread, so the line
      // keeps its status.
      if ((status >= 100 && status < 200) || status === 204 || status === 304) {
        line.status = status;
      }
      return logged(response, line, scope);
    });
  };
}

/** A request's summary line, written when the request ends (`kernel.rs::RequestLine`). */
interface RequestLine {
  span: Span;
  method: string;
  path: string;
  started: number;
  quiet: boolean;
  status: number;
}

/**
 * `kernel.rs::request_span`: the request's span, which its handler, its log
 * lines, and its OpenTelemetry trace run in. `route`, `otel.status_code`,
 * `http.route`, and `http.response.status_code` start as `field::Empty` and are
 * recorded after routing and after the response.
 */
function requestSpan(id: string, method: string, path: string, origin: string): Span {
  const otel = httpMethod(method);
  return createSpan("info", REQUEST_TARGET, "request", [
    // `%` records a Display value, formatted bare, as `id=…` rather than `id="…"`.
    ["id", new DisplayValue(id)],
    ["method", new DisplayValue(method)],
    ["path", new DisplayValue(path)],
    ["route", undefined],
    ["otel.name", otel.name],
    ["otel.kind", "server"],
    ["otel.status_code", undefined],
    ["http.request.method", otel.attribute],
    ["http.request.method_original", otel.original ?? undefined],
    ["http.route", undefined],
    ["http.response.status_code", undefined],
    ["url.path", new DisplayValue(path)],
    ["url.scheme", origin.split("://")[0]],
  ]);
}

/** `kernel.rs`'s `RequestLine::drop`: the request's summary line, written once the request ends. */
function dropRequestLine(line: RequestLine): void {
  const elapsed = (performance.now() - line.started) / 1000;
  const duration = durationMs(elapsed);
  emitEvent(
    line.quiet ? "debug" : "info",
    REQUEST_TARGET,
    [
      ["status", line.status],
      ["duration_ms", duration],
    ],
    `${line.method} ${line.path} ${line.status} ${elapsedLabel(elapsed)}`,
  );
  // End the OpenTelemetry span now, so detached background work doesn't inflate its
  // duration. No-op in the benchmark build, which has no `opentelemetry` feature.
  endNow(line.span);
}

/**
 * `console/theme.rs::elapsed`: how long something took, as `12.3ms` or `1.25s`,
 * and from a minute up as its two largest whole units, as `1m 5s` or `4d 6h`.
 */
function elapsedLabel(seconds: number): string {
  if (seconds < 1) return `${(seconds * 1000).toFixed(1)}ms`;
  if (seconds < 60) return `${seconds.toFixed(2)}s`;

  const total = Math.floor(seconds);
  const units: Array<[number, string]> = [
    [Math.floor(total / 86_400), "d"],
    [Math.floor(total / 3_600) % 24, "h"],
    [Math.floor(total / 60) % 60, "m"],
    [total % 60, "s"],
  ];
  const largest = units.findIndex(([count]) => count > 0);
  const [count, unit] = units[largest]!;
  const [next, nextUnit] = units[largest + 1]!;
  return next === 0 ? `${count}${unit}` : `${count}${unit} ${next}${nextUnit}`;
}

/**
 * `kernel.rs::Logged`: a response's body that writes the request's line once the
 * body ends. A body that ends or fails records the response's status first; a
 * body the server drops unread keeps the line's status, since the client left
 * first. Reading the body runs inside the request's scope, as `InContext::wrap`
 * reads it inside the request's context and span.
 */
function logged(response: Response, line: RequestLine, scope: RequestScope): Response {
  const status = response.status;
  const body = response.body;
  if (body === null) {
    line.status = status;
    dropRequestLine(line);
    return response;
  }

  const reader = body.getReader();
  let dropped = false;
  const dropOnce = () => {
    if (dropped) return;
    dropped = true;
    dropRequestLine(line);
  };

  const stream = new ReadableStream<Uint8Array>({
    pull: (controller) =>
      requestScope.run(scope, async () => {
        let frame: ReadableStreamReadResult<Uint8Array>;
        try {
          frame = await reader.read();
        } catch (error) {
          line.status = status;
          dropOnce();
          controller.error(error);
          return;
        }
        if (frame.done) {
          line.status = status;
          controller.close();
          dropOnce();
          return;
        }
        controller.enqueue(frame.value);
      }),
    cancel: (reason) =>
      requestScope.run(scope, async () => {
        dropOnce();
        await reader.cancel(reason).catch(() => {});
      }),
  });
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
